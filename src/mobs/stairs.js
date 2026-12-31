// Step commits: a detected flight (≥2 marches, see detectStairFlight)
// taken straight, walked from its queued cells. A step commit is an
// ordinary roam commit with the `step` marker — no waypoint file, no
// flight arming, no sidestep machinery, no timeout: the mob faces the
// flight, walks it tread by tread (falling with gravity on the way
// down, hopping tread to tread on the way up), turning only where the
// flight itself turns within ±90° — straight and diagonal stairs walk
// with no repositioning, a spiral turns one ≤90° re-commit per tread.
// When the queue runs out and no further flight continues, the commit
// drops back to regular movement via decide.
//
// Trigger points (the mob is "free to choose"): the roam decide branch,
// the wall-ride budget exit, the rail/mouth exit commit, and the lip
// standing offer (a flight at a rail head is walked instead of ridden)
// — never a latched plan, never an entry commit. A flight inside the
// ±45° trajectory cone is taken deterministically.
//
// Three-free: plain cell math over the voxel store.
import {
  windowGroundAt, groundWindowAt, centerHeadroom, aabbIntersectsSolid, hasSupport, NO_EXPIRY,
  cellFitsLevel, floatLevelAt, commitStanceCellY, mobFloatDrive, effStepUp, stepWindowDepth,
  wetStepEdge, sameLevelStanceAt,
} from "./step.js";
import { DIRS8, stepEdge, stancesInto, flatCornerFree, standingCell } from "./stepedge.js";
import { isLiquid } from "../core/blocks.js";
import { getBlock, worldRevision } from "../core/store.js";
import { mobCanFloat } from "./registry.js";
import { dropAllowed } from "./livestock.js";
import { canStepDraw } from "./arbiter.js";
import { probeYOverlap, worstPairPenAt, CROSS_BUDGET } from "./collide.js";
import { onewideMeetingLive, isOnewideCell, isOnewideSeamEdge, seamPoint, lockSeamPoint, SEAM_LOCK_R } from "./onewide.js";
import { normYaw } from "./corridor.js";

// How far ahead the mob looks for an eligible drop/jump (cells).
export const STEP_SCAN = 3;
// Flight scan range (cells): a flight's tread runs — the flat walk to
// the first landing and between successive landings — may be up to
// this long. Flight detection/extension/lip reads use it; the
// incidental exposure scans stay at STEP_SCAN.
export const FLIGHT_SCAN = 5;
// Chain window (radians): a continuation lies within ±90° of the last
// walked facing — stairs turn, never reverse. Straight-ahead window:
// a flight keeps its heading while the stairs continue straight.
// Encounter window: an incidental take fires strictly ahead.
export const STEP_TURN_MAX = Math.PI / 2;
export const STEP_STRAIGHT = 0.15;
export const STEP_ENCOUNTER_TURN = Math.PI / 2 - 0.05;
// A stalled step drive (blocked target, e.g. a peer parked on the tread)
// releases instead of grinding: the next decide re-scans or walks on.
export const STEP_STALL_T = 1.0;
// A drop straight ahead (radians): the descent direction is clear, so
// the flight is walked, not turned away from (the lip/clear case).
export const STEP_CLEAR_TURN = 0.35;
// How close the landing tread's EDGE must be for a lip flight
// (metres): the mob is at the head of the flight, body at its lip —
// a diagonal landing's centre sits √2 past the shared corner, so the
// lip gate measures to the tread edge, never the centre.
export const STEP_CLEAR_DIST = 1.5;
// The surface level of a cell, searched downward from the reference level:
// the walkable top the mob would stand on.
function surfaceAt(mob, cx, cz, refY) {
  return windowGroundAt(mob, cx + 0.5, cz + 0.5, refY);
}

// A landing holds the body: dry feet on the level — or, for float-capable
// mobs, a wet cell whose float surface sits within the step window, ridden
// at the float level (buoyancy owns the level, the commit only aims).
// Rock reading stays dry-datum: only the feet rule goes wet-tolerant, so
// corners, sweeps and the planner keep reading the same rock.
function landingHolds(mob, cx, cy, cz) {
  if (cellFitsLevel(mob, cx, cy, cz)) return true;
  if (!mobCanFloat(mob)) return false;
  const fl = floatLevelAt(mob, cx + 0.5, cz + 0.5, cy);
  if (!fl) return false;
  if (aabbIntersectsSolid(cx + 0.5, fl.y, cz + 0.5, mob.hw, mob.h)) return false;
  return centerHeadroom(cx + 0.5, fl.y, cz + 0.5, mob.h);
}

// A dedicated pad tread at (cx, cz, g) — dry only, a wet landing is
// a swim, not a tread: no fitting same-level neighbour
// escapes it (the excluded cells aside — a platform landing, where the
// mob could simply walk on, is ground, not a tread) and it steps onward
// to a further holding cell in the window. Read by immediateSawtooth's
// reversal landing: what separates a zigzag stair (pads all the way) from a
// mound crossed diagonally onto its floor.
function padStepsOnward(mob, cx, cz, g, backA, backB) {
  // A pad tread is dry by definition: a wet landing (a trough's
  // shallow water flush with its rim) is a swim, not a tread, so an
  // up-over-down pair through water never assembles into a sawtooth
  // flight (the trough rim stays a counted mound climb instead).
  if (isLiquid(getBlock(cx, Math.floor(g), cz))) return false;
  let onward = false;
  for (const [dx, dz] of DIRS8) {
    const nx = cx + dx, nz = cz + dz;
    if ((backA && nx === backA[0] && nz === backA[1])
      || (backB && nx === backB[0] && nz === backB[1])) continue;
    const ng = surfaceAt(mob, nx, nz, g);
    if (ng == null) continue;
    if (Math.abs(ng - g) <= 1e-3) {
      if (landingHolds(mob, nx, ng, nz)) return false;
      continue;
    }
    const inWin = ng > g
      ? ng - g <= effStepUp(mob) + 1e-3
      : g - ng <= (mob.maxDrop ?? 1) + 1e-3;
    if (inWin && landingHolds(mob, nx, ng, nz)) onward = true;
  }
  return onward;
}

// Yaw error from a heading to an 8-wind step.
function turnToDir(yaw, dx, dz) {
  const dirYaw = Math.atan2(dx, dz);
  return Math.abs(Math.atan2(Math.sin(dirYaw - yaw), Math.cos(dirYaw - yaw)));
}

// The nearest of the eight directions to a heading: the flight's axis.
function nearestDir(yaw) {
  let best = DIRS8[0], bestTurn = Infinity;
  for (const d of DIRS8) {
    const turn = turnToDir(yaw, d[0], d[1]);
    if (turn < bestTurn) { bestTurn = turn; best = d; }
  }
  return best;
}

// The cell walks on flat: it stands at the mob's level, holds the body, and
// a diagonal into it never squeezes past a solid corner.
function walksOnFlat(mob, x, z, dx, dz, L) {
  const cx = x + dx, cz = z + dz;
  const g = surfaceAt(mob, cx, cz, L);
  return g != null && Math.abs(g - L) <= 1e-3 && landingHolds(mob, cx, L, cz) && flatCornerFree(mob, x, z, dx, dz, L);
}

// The flight's own axis: the heading the mob walks. When the flight can
// continue straight ahead (a same-level tread on), the mob walks ON
// rather than turning onto a dead-end drop: a side pocket is a hole,
// never the flight's next tread.
function flightAxisBlocked(mob, cx0, cz0, yaw, L) {
  const ahead = nearestDir(yaw);
  const aheadSurf = surfaceAt(mob, cx0 + ahead[0], cz0 + ahead[1], L);
  return !(aheadSurf != null && Math.abs(aheadSurf - L) <= 1e-3 &&
    landingHolds(mob, cx0 + ahead[0], L, cz0 + ahead[1]));
}

// One commit install behind the take and the chain: a step commit owns a
// lane-less mob and carries the rest of its detected flight (`flight`)
// so the chain walks the queue cell by cell. The step trail (takeoffs
// and landings, expiring after STEP_TRAIL_T) keeps chains and fresh
// takes from stepping back onto ground stood on lately.
export function installStepCommit(mob, found, heading, flightCells = null) {
  // Both directions aim at the landing centre — one aim, one edge.
  const target = { x: found.x, z: found.z };
  mob.target = target;
  mob.wanderT = NO_EXPIRY;
  mob.stuckT = 0;
  mob.lane = null;
  mob.followLine = null;
  mob.turnHold = 0;
  const now = mob._ledgeClock ?? 0;
  const trail = (mob.stepTrail ?? []).filter((t) => t.t != null && now - t.t < STEP_TRAIL_T);
  const here = { x: mob.pos.x, z: mob.pos.z, t: now };
  if (!trail.some((t) => Math.hypot(here.x - t.x, here.z - t.z) < 0.6)) trail.push(here);
  // Landing entry flagged when this install belongs to a flight
  // (fresh take, queued chain tread, or chain continuation — never
  // the encounter door's own installs): the door's anti-bounce
  // guard reads the trail tail's flag.
  const flightCtx = found.quality === "flight" || flightCells != null || mob.roam?.step === true;
  trail.push({ x: found.x, z: found.z, t: now, f: flightCtx ? 1 : 0 });
  // General landing watch (any install source): the tick-top settle
  // reads it to arm the corner-cycle guard on seam-corner landings.
  mob._pendingLand = { lx: found.cx, lz: found.cz, y: found.y };
  mob.stepTrail = trail.slice(-8);
  mob.roam = {
    mode: "commit", heading, target, tgt: target, stepY: found.y,
    stepSign: found.sign ?? 0, stepYaw: found.yaw ?? heading,
    stepWet: found.wet === true, via: found.via ?? null,
    t: 0, span: NO_EXPIRY, runT: 0, step: true, stallT: 0,
    flight: flightCells ? [...flightCells] : null,
  };
}

// Landing peer veto (density rule, every install source): a step
// whose landing pose already penetrates a volume-overlapping peer
// past the crossing budget is not installed into the crowd — the
// caller falls to its next candidate (tier order preserved) or
// defers the take a tick (qualification stays pinned). The probe
// pose interval is judged against each peer's full commit volume
// (probeYOverlap), so Δ is read from the step itself and a peer
// aloft on its own flight counts. Peers come from the tick context
// (`mob._tickPeers`, stamped by the mover each tick) or an explicit
// argument; absent peers (direct unit calls) the veto is off.
//
// Two exemptions keep the rules that already own those meetings in
// charge: no veto at all for a closed 1-wide rail member (R8 yields
// and the path-exiter abort own its landings) or on an ISOLATED
// tread — no supported same-level neighbour cell, so the step is
// the mob's sole issue out of a one-cell pad or a 1x1 pit (support
// is the test: a fit alone would read a void column as standing);
// and entrant (violet) peers never count as blockers — the
// path-exiter rule owns them, and an exiter must not wait on it.
function vetoExemptMob(mob) {
  if (mob._onewide?.closed) return true;
  const L = commitStanceCellY(mob);
  const cx0 = Math.floor(mob.pos.x), cz0 = Math.floor(mob.pos.z);
  for (let dx = -1; dx <= 1; dx++) for (let dz = -1; dz <= 1; dz++) {
    if ((dx || dz) && windowGroundAt(mob, cx0 + dx + 0.5, cz0 + dz + 0.5, L) === L) return false;
  }
  return true;
}
export function landingBlockedByPeer(mob, found, peers = null) {
  const list = peers ?? mob._tickPeers;
  if (!list?.length || vetoExemptMob(mob)) return false;
  const sx = Math.sin(found.yaw), sz = Math.cos(found.yaw);
  for (const o of list) {
    if (o === mob || !o.alive || o.roam?.entry === true) continue;
    if (Math.abs(o.pos.x - found.x) > 3 || Math.abs(o.pos.z - found.z) > 3) continue;
    if (!probeYOverlap(mob, found.y, o)) continue;
    const w = worstPairPenAt(found.x, found.z, sx, sz, mob.hw, mob.nose, mob.tail, o, 0, 0);
    if (w && w.pen > CROSS_BUDGET) return true;
  }
  return false;
}

// Recency ban: ground stood on lately (takeoffs and landings, expiring
// after STEP_TRAIL_T) refuses a fresh take — chains keep direction,
// a fresh take never reverses straight back into its flight.
// A queued dry step is still legal from its own lip (the world may have
// changed since the scan); wet landings re-read on arrival.
function stillLegal(mob, f) {
  return f.wet || stepEdge(mob, { x: f.lipX, y: f.fromY, z: f.lipZ }, { x: f.cx, y: f.y, z: f.cz }) != null;
}
function onStepTrail(mob, x, z) {
  const now = mob._ledgeClock ?? 0;
  return (mob.stepTrail ?? []).some((t) => t.t != null && now - t.t < STEP_TRAIL_T &&
    Math.hypot(x - t.x, z - t.z) < 0.6);
}

// The level changes into cell (cx, cz) from the flat cell `lip`: every legal
// dry step (stepedge.js, the planner's own read), else — for a
// float-capable mob — a wet landing in the same window. A drop must land
// below the feet, not merely below the datum: a rim graze lifts the float
// datum a cell over ground the mob already stands on.
function levelChangesInto(mob, lip, cx, cz, afloat) {
  const up = effStepUp(mob), drop = mob.maxDrop ?? 1;
  const below = (dy, y) => dy > 0 || y < mob.pos.y - 1e-3;
  const climbs = !afloat || (mob.stepUp ?? 0) >= 1; // dry banks need a climber
  const dry = stancesInto(mob, { ...lip, wet: afloat }, cx, cz, up, drop)
    .filter((s) => s.dy !== 0 && below(s.dy, s.y) && (s.dy < 0 || climbs));
  if (dry.length) return dry.map((s) => ({ ...s, wet: false }));
  const bed = groundWindowAt(cx + 0.5, cz + 0.5, lip.y, up, stepWindowDepth(up, drop));
  if (bed == null || bed === lip.y) return [];
  const wet = wetStepEdge(mob, lip.y, cx, cz, bed);
  return wet && below(wet.dy, bed) ? [{ y: wet.cell, dy: wet.dy, via: null, wet: true }] : [];
}

// Every level change the mob could take from here along the 8 directions,
// over flat ground at its own level L: up to the first cell that is not flat.
function scanRaw(mob, maxDist = STEP_SCAN, maxTurn = Infinity, refYaw = null, opts = {}) {
  // The step trail is an anti-orbit rule for fresh draws (witness, chain),
  // never for the scan itself: the counted-failure doors (exposure, escape
  // step) pass ignoreTrail so a sole exit stamped by the flight that
  // arrived here stays visible to the very doors built to take it.
  const ignoreTrail = opts.ignoreTrail === true;
  // Stance level from the commit datum, not the raw feet: a floating mob
  // scans from the middle of its float cell like a walker from its tread.
  const L = commitStanceCellY(mob);
  const here = standingCell(mob, L);
  const cx0 = here?.x ?? Math.floor(mob.pos.x), cz0 = here?.z ?? Math.floor(mob.pos.z);
  const yaw = refYaw ?? mob.yaw;
  const afloat = mobFloatDrive(mob);
  const list = [];
  for (const [dx, dz] of DIRS8) {
    const turn = turnToDir(yaw, dx, dz);
    if (turn > maxTurn + 1e-9) continue;
    for (let k = 1; k <= maxDist; k++) {
      const cx = cx0 + dx * k, cz = cz0 + dz * k;
      const lip = { x: cx - dx, y: L, z: cz - dz };
      const banned = !ignoreTrail && onStepTrail(mob, cx + 0.5, cz + 0.5);
      for (const [i, s] of (banned ? [] : levelChangesInto(mob, lip, cx, cz, afloat && k === 1)).entries()) {
        list.push({
          stacked: i > 0,
          x: cx + 0.5, z: cz + 0.5, y: s.y, yaw: Math.atan2(dx, dz),
          d: Math.hypot(cx + 0.5 - mob.pos.x, cz + 0.5 - mob.pos.z), turn, via: s.via,
          sign: Math.sign(s.dy), wet: s.wet, cx, cz, fromX: cx0, fromZ: cz0, fromY: L, lipX: lip.x, lipZ: lip.z,
        });
      }
      if (!walksOnFlat(mob, lip.x, lip.z, dx, dz, L)) break;
    }
  }
  return list;
}

// Same-level cells beyond the landing (takeoff excluded), capped at
// 3, plus whether the landing platform has an issue: a ±1 exit to a
// holding cell (takeoff excluded). Wet landings never continue
// sideways (flat water is a swim, below).
function onwardRun(mob, cx, cz, g, exX, exZ, fwdX = 1, fwdZ = 0) {
  if (isLiquid(getBlock(cx, Math.floor(g), cz))) return { count: 0, exit: false };
  const seen = new Set([`${cx},${cz}`]);
  const stack = [[cx, cz]];
  let count = 0, exit = false;
  while (stack.length) {
    const [x, z] = stack.pop();
    for (const [dx, dz] of DIRS8) {
      const nx = x + dx, nz = z + dz, key = `${nx},${nz}`;
      if (seen.has(key) || (nx === exX && nz === exZ)) continue;
      const ng = surfaceAt(mob, nx, nz, g);
      if (ng == null || !landingHolds(mob, nx, ng, nz)) continue;
      if (Math.abs(ng - g) <= 1e-3) {
        seen.add(key);
        stack.push([nx, nz]);
        if (++count >= 3) return { count, exit };
      } else if (Math.abs(ng - g) > 1e-3
        && dropAllowed(g, ng, mob.maxDrop ?? 1, mob.stepUp ?? 0)
        && (nx - cx) * fwdX + (nz - cz) * fwdZ >= 0) {
        // An issue leads onward (never back toward the takeoff side):
        // a step back onto the takeoff's own platform is the way back,
        // not an onward exit.
        exit = true;
      }
    }
  }
  return { count, exit };
}

// An immediate reversal (s takes off from prev's landing, lip == that
// cell) counts as a sawtooth continuation only when s's landing is a
// dedicated pad tread stepping onward (padStepsOnward, prev landing
// and takeoff excluded).
function immediateSawtooth(mob, prev, s) {
  if (s.lipX !== prev.cx || s.lipZ !== prev.cz) return false;
  return padStepsOnward(mob, s.cx, s.cz, s.y, [prev.cx, prev.cz], [prev.fromX, prev.fromZ]);
}

// Classify one raw candidate (the single vocabulary for both signs).
// An escalier continues from its landing: another same-sign step
// within the scan run (<= STEP_SCAN cells from the landing, turn
// <= 90°), or an IMMEDIATE reversal (the next step takes off from
// this very landing, tread run 0 — the sawtooth tread of a zigzag
// flight). A reversal after a flat run is NOT a flight, however wide
// its landing: basin (down, run, up) or mound (up, run, down).
// Quality: 'flight' (escalier: >= 2 marches), 'basin'/'mound' (the
// next level change in scan is a run-separated opposite-sign step,
// takeoff excluded), 'ledge' (walks on briefly, no onward change),
// 'trap' (no onward).
// A landing with no ground beside it is still worth taking when the body can
// step back the way it came (what stands under it is never asked).
function returnsAlone(mob, f) {
  const lip = { x: f.lipX, y: f.fromY, z: f.lipZ };
  return stepEdge(mob, { x: f.cx, y: f.y, z: f.cz }, lip) != null && !sameLevelStanceAt(mob, f.cx, f.cz, f.y, lip.x, lip.z);
}

function classifyStep(mob, found, opts = {}) {
  if (!found) return null;
  const { count: onward } = onwardRun(mob, found.cx, found.cz, found.y, found.fromX, found.fromZ,
    Math.round(Math.sin(found.yaw)), Math.round(Math.cos(found.yaw)));
  // Classification horizon stays STEP_SCAN; complete flights with tread
  // runs up to FLIGHT_SCAN are read by detectStairFlights.
  const second = scanRaw(ghostAt(mob, found), STEP_SCAN, STEP_TURN_MAX, found.yaw, opts);
  const immediate = (s) => immediateSawtooth(mob, found, s);
  const marches = 1 + (second.some((s) => s.sign === found.sign || immediate(s)) ? 1 : 0);
  const reversal = second.some((s) => s.sign !== found.sign && !immediate(s) &&
    !(s.cx === found.fromX && s.cz === found.fromZ));
  const quality = marches >= 2 ? "flight"
    : reversal ? (found.sign < 0 ? "basin" : "mound")
    : onward >= 1 || returnsAlone(mob, found)
      ? "ledge" : "trap";
  return { ...found, onward, marches, quality };
}

// Every eligible candidate, classified (the exposure tracker reads
// these; the best-only scan below serves the draws).
export function scanStepAll(mob, maxDist = STEP_SCAN, maxTurn = Infinity, refYaw = null, opts = {}) {
  return scanRaw(mob, maxDist, maxTurn, refYaw, opts).map((f) => classifyStep(mob, f, opts));
}

// Nearest-first order (tie-break smallest turn) behind every scan: the
// single ranking the best-candidate reads below share.
function rankCandidates(list) {
  return [...list].sort((a, b) =>
    (a.d - b.d) || (a.turn - b.turn) || (a.stacked - b.stacked));
}

// The best eligible drop/jump from (cx0, cz0, level L): nearest first,
// tie-break smallest turn from refYaw, classified (see classifyStep).
export function scanStep(mob, maxDist = STEP_SCAN, maxTurn = Infinity, refYaw = null, opts = {}) {
  const list = rankCandidates(scanRaw(mob, maxDist, maxTurn, refYaw, opts));
  if (!list.length) return null;
  return classifyStep(mob, list[0], opts);
}

// A flight is more than one marche: at least FLIGHT_MIN_CELLS level
// changes, each tread run 1..STEP_SCAN cells (the scan's flat walk to
// the next landing) capped at FLIGHT_MAX_CELLS per detection — a
// longer flight continues by deterministic re-detection on arrival
// (chainStepCommit), never by a fresh draw.
export const FLIGHT_MIN_CELLS = 2;
export const FLIGHT_MAX_CELLS = 6;

function ghostAt(mob, found) {
  return {
    ...mob,
    pos: { x: found.x, y: found.y, z: found.z },
    yaw: found.yaw, yawTarget: found.yaw,
  };
}

// Extend one candidate into its flight greedily: straight ahead first
// (a side pocket never hijacks a flight that continues straight), a
// candidate that itself continues beats a straight dead end, then
// smallest turn, then nearest. Continuation landings may be dead ends
// (the flight's own last tread); cells never repeat.
function extendFlight(mob, first, opts = {}) {
  const maxCells = opts.maxCells ?? FLIGHT_MAX_CELLS;
  const ignoreTrail = opts.ignoreTrail ?? true;
  const path = [first];
  const visited = new Set([`${first.cx},${first.cz}`, `${first.fromX},${first.fromZ}`]);
  // One continuation law (classifyStep's): same sign within the scan
  // run, or an immediate reversal taking off from the landing itself.
  // A run-separated reversal ends the path — a mound/basin crossing is
  // never assembled into a flight here.
  const continues = (prev, s) => s.sign === prev.sign
    || immediateSawtooth(mob, prev, s);
  while (path.length < maxCells) {
    const last = path[path.length - 1];
    const ghost = ghostAt(mob, last);
    const cands = scanRaw(ghost, FLIGHT_SCAN, STEP_TURN_MAX, last.yaw, { ignoreTrail })
      .filter((s) => !s.stacked && continues(last, s) && !visited.has(`${s.cx},${s.cz}`));
    if (!cands.length) break;
    const scored = cands.map((s) => {
      const ahead = scanRaw(ghostAt(mob, s), FLIGHT_SCAN, STEP_TURN_MAX, s.yaw, { ignoreTrail })
        .some((n) => continues(s, n) && !visited.has(`${n.cx},${n.cz}`));
      return { s, ahead };
    }).sort((a, b) =>
      ((a.ahead ? 0 : 1) - (b.ahead ? 0 : 1)) ||
      ((a.s.turn > STEP_STRAIGHT ? 1 : 0) - (b.s.turn > STEP_STRAIGHT ? 1 : 0)) ||
      (a.s.turn - b.s.turn) || (a.s.d - b.s.d));
    const next = scored[0].s;
    path.push(next);
    visited.add(`${next.cx},${next.cz}`);
  }
  return path;
}

// The best complete flight from here: first candidates in the shared
// ranking (nearest, then smallest turn from the reference heading),
// extended greedily; the first that reaches FLIGHT_MIN_CELLS marches
// wins. Returns the first candidate spread with its whole cell queue
// (`cells`, `flightCells` = cells after the first), or null. This is
// the one flight read behind the opportunistic take and the chain.
export function detectStairFlights(mob, opts = {}) {
  const {
    maxDist = FLIGHT_SCAN, maxTurn = Infinity, refYaw = null,
    ignoreTrail = true,
    minCells = FLIGHT_MIN_CELLS, maxCells = FLIGHT_MAX_CELLS, straightFirst = false,
  } = opts;
  const scanOpts = { ignoreTrail };
  const out = [];
  // A flight follows the nearest tread of each column; a surface stacked
  // above it is a jump of its own (the encounter door's).
  const ranked = rankCandidates(scanRaw(mob, maxDist, maxTurn, refYaw, scanOpts).filter((s) => !s.stacked));
  // A chained flight takes the step right in front before any nearer one to
  // the side (a diagonal tread stands farther than a cardinal drop beside it).
  const ahead = (f) => f.turn <= STEP_STRAIGHT && f.lipX === f.fromX && f.lipZ === f.fromZ;
  if (straightFirst) ranked.sort((a, b) => ahead(b) - ahead(a));
  for (const first of ranked) {
    const cells = extendFlight(mob, first, { maxCells, ignoreTrail });
    if (cells.length >= minCells) {
      out.push({ ...first, cells, flightCells: cells.slice(1), marches: cells.length, quality: "flight" });
    }
  }
  return out;
}

export function detectStairFlight(mob, opts = {}) {
  return detectStairFlights(mob, opts)[0] ?? null;
}

// The lip flight from here: a flight at dock distance whose continuation
// is the level change itself (no same-level cell ahead in its direction).
// One geometry read behind the witness clear case, the lane dead-end
// seek (anyDir) and the 2-wide passage yield. Scans trail-free.
export function lipFlight(mob, heading = null, anyDir = false) {
  const cx0 = Math.floor(mob.pos.x), cz0 = Math.floor(mob.pos.z);
  const L = commitStanceCellY(mob);
  // Misses memoize per cell+datum+heading+world revision. Hits are never
  // memoized — callers re-derive them through the take rules.
  const missKey = `${cx0},${cz0}@${L}|${heading ?? ""}|${anyDir ? 1 : 0}|${worldRevision}`;
  if (mob._lipMissKey === missKey) return null;
  const refs = heading == null ? [null] : [heading, mob.yaw];
  for (const ref of refs) {
    const hit = findLipOnRef(mob, cx0, cz0, L, ref, anyDir);
    if (hit) return hit;
    if (anyDir) break;
  }
  mob._lipMissKey = missKey;
  return null;
}

// One lip read on a single reference heading.
function findLipOnRef(mob, cx0, cz0, L, ref, anyDir) {
  const list = detectStairFlights(mob, {
    maxTurn: anyDir ? Infinity : STEP_TURN_MAX, refYaw: ref, ignoreTrail: true,
  });
  // Orthogonal lip: no flat cell ahead on the reference axis, so the
  // flight is the only onward way even at a 90° turn.
  const axisBlocked = flightAxisBlocked(mob, cx0, cz0, ref ?? mob.yaw, L);
  // At the lip = body near the landing tread's EDGE, not its centre:
  // a diagonal landing's centre sits √2 past the corner, and a body
  // stopped snout-short of a dead end (lane nose guard) never gets
  // within centre-distance of it — the flight was refused at every
  // lane head it was meant to exit by. The rect distance keeps the
  // gate honest (a flight across the room still misses).
  const edgeDist = (f) => {
    const dx = Math.max(f.cx - mob.pos.x, 0, mob.pos.x - (f.cx + 1));
    const dz = Math.max(f.cz - mob.pos.z, 0, mob.pos.z - (f.cz + 1));
    return Math.hypot(dx, dz);
  };
  return list.find((f) => edgeDist(f) <= STEP_CLEAR_DIST &&
    (anyDir || f.turn <= STEP_CLEAR_TURN || f.via != null ||
      (f.turn <= STEP_TURN_MAX && axisBlocked)) &&
    flightAxisBlocked(mob, cx0, cz0, f.yaw, L)) ?? null;
}

// Directed level-change edge (lip cell -> landing cell @ level). The
// lip is approach-independent: the same edge reads identically from
// any takeoff cell along its flat run, which is what makes exposure
// and per-episode draw records stable across approaches.
export function ledgeKey(found) {
  return `${found.lipX},${found.lipZ}>${found.cx},${found.cz}@${found.y}`;
}

// Encounter door bookkeeping: how many visits to an edge's lip cell
// qualify it for a take, the higher count at which a sole standing
// candidate escalates past its quality class, the meeting reports a
// qualified edge tolerates before the meeting gate lifts, and the
// spacing between encounters counted while dwelling on the lip.
export const STEP_FACE_TAKE = 2;
export const STEP_FACE_ESCALATE = 6;
export const STEP_MEETING_DEFERS = 3;
export const LEDGE_CONTACT_COOL = 2;
// A live meeting blocks an exposure take only while it is making its
// way: waived in a tiny pocket (≤32 cells — a meeting there can never
// clear, bodies cannot pass) and once a meeting has stayed open this
// long without clearing (the wedged pair evacuates over the side
// instead of waiting forever). Never a mob-count rule: one mob and
// twenty take steps by the same geometry.
export const MEETING_STUCK_T = 10;
// Step-trail entries expire on the ledge clock: the anti-orbit ban is
// a recency window, never a life sentence — a sole
// exit re-approached much later (or a mob put back on the same
// muret) can be taken again.
export const STEP_TRAIL_T = 20;
// A flight counts as "in the trajectory" when its direction lies
// within this cone of the chosen heading (clear is the tighter
// STEP_CLEAR_TURN inside it).
export const TRAJECTORY_TURN = Math.PI / 4;

// The one stair take at a free-choice point (also the lip take in
// `clearOnly` mode): a detected flight (≥2 marches) within the
// trajectory cone (±45° of the chosen heading) is taken
// deterministically. `clearOnly` restricts the take to the lip case.
export function maybeTakeStair(mob, rand = Math.random, ctx = {}) {
  const heading = ctx.heading ?? mob.yaw;
  const turnMax = ctx.turnMax ?? STEP_TURN_MAX;
  const clearOnly = ctx.clearOnly === true;
  // Yellow yields to every other commit (arbiter.js canStepDraw).
  if (!canStepDraw(mob)) return false;
  // Datum stance holds wet or dry: floating counts as supported.
  const held = hasSupport(mob.pos.x, mob.pos.y, mob.pos.z, mob.hw) || mobFloatDrive(mob);
  if (!held) return false;
  // Detection on the chosen heading, with the facing as second reference
  // (a raycast heading reads a multi-tread flight as blocked at its
  // second tread). Geometry first, trail policy after.
  const peers = ctx.peers ?? mob._tickPeers;
  // Flight pick defers whole when its landing is occupied (no
  // substitute flight): the roam decide retries next tick, and a
  // substitute side flight measurably crossed lane traffic on
  // stairs-into-1wide (part brushes 12 → 51).
  const freeFlight = (opts) => {
    const f = detectStairFlight(mob, opts);
    return f && !landingBlockedByPeer(mob, f, peers) ? f : null;
  };
  let found;
  if (clearOnly) {
    const lip = lipFlight(mob, heading);
    if (lip && !landingBlockedByPeer(mob, lip, peers)) {
      const cells = extendFlight(mob, lip, { ignoreTrail: true });
      found = { ...lip, cells, flightCells: cells.slice(1) };
    }
  } else {
    found = freeFlight({ maxTurn: turnMax, refYaw: heading, ignoreTrail: true });
    if ((!found || found.turn > TRAJECTORY_TURN + 1e-9) &&
      Math.abs(normYaw(mob.yaw - heading)) > 1e-9) {
      const alt = freeFlight({ maxTurn: turnMax, refYaw: mob.yaw, ignoreTrail: true });
      if (alt && alt.turn <= TRAJECTORY_TURN + 1e-9) found = alt;
    }
  }
  if (!found) return false;
  // Only-onward: no flat cell ahead on this axis, so the flight — even
  // at a 90° turn — is the way on, taken like the clear case.
  const L = commitStanceCellY(mob);
  const onlyOnward = flightAxisBlocked(mob, Math.floor(mob.pos.x), Math.floor(mob.pos.z), heading, L);
  if (found.turn > TRAJECTORY_TURN + 1e-9 && !(clearOnly && onlyOnward)) return false;
  // Afloat, a dry-bank jump is shore-exit business, never a take.
  if (mobFloatDrive(mob) && found.sign > 0 &&
    !isLiquid(getBlock(found.cx, Math.floor(found.y), found.cz))) return false;
  const clear = found.turn <= STEP_CLEAR_TURN && found.d <= STEP_CLEAR_DIST;
  const head = found.via != null && found.d <= STEP_CLEAR_DIST;
  if (clearOnly && !clear && !head && !onlyOnward) return false;
  // Anti-orbit trail as a taking rule, except at the lip where the level
  // change is the only onward way (no same-level cell ahead in the
  // flight's direction): the take is then immediate.
  const onTrail = onStepTrail(mob, found.x, found.z);
  if (onTrail && !((clear || head || onlyOnward) &&
    flightAxisBlocked(mob, Math.floor(mob.pos.x), Math.floor(mob.pos.z), found.yaw, L))) return false;
  if (cornerCycleBlocked(mob, found, mob._ledgeClock ?? 0)) return false;
  installStepCommit(mob, found, found.yaw, found.flightCells ?? null);
  return true;
}

// Historical name kept for every existing caller; the draw is gone —
// the take above is the one rule (rand is accepted and unused).
export function offerLevelChange(mob, rand = Math.random, ctx = {}) {
  return maybeTakeStair(mob, rand, ctx);
}

// Same-level pocket test behind the basin door: the mob's own level
// component (8-dir, corner-clean diagonals, capped) exhausts inside
// the cap — no open same-level ground to walk away on. A basin entry
// (-1 then +1 back up) is allowed only from such a pocket: crossing a
// ditch is the sole way out, never a shortcut across open ground.
function sameLevelPocket(mob, cap = 256) {
  const L = commitStanceCellY(mob);
  const sx = Math.floor(mob.pos.x), sz = Math.floor(mob.pos.z);
  if (!landingHolds(mob, sx, L, sz)) return false;
  const seen = new Set([`${sx},${sz}`]);
  const queue = [[sx, sz]];
  for (let i = 0; i < queue.length; i++) {
    const [cx, cz] = queue[i];
    for (const [dx, dz] of DIRS8) {
      const nx = cx + dx, nz = cz + dz, key = `${nx},${nz}`;
      if (seen.has(key)) continue;
      const g = surfaceAt(mob, nx, nz, L);
      if (g == null || Math.abs(g - L) > 1e-3 || !landingHolds(mob, nx, L, nz)) continue;
      if (!flatCornerFree(mob, cx, cz, dx, dz, L)) continue;
      seen.add(key);
      queue.push([nx, nz]);
      if (seen.size > cap) return false;
    }
  }
  return true;
}

// Meeting state behind the exposure install gate lives in onewide.js
// (onewideMeetingLive): live = a running yield or any active meeting;
// stuckLong = a meeting open past MEETING_STUCK_T without clearing.
// Tracking runs through meetings regardless; only the install is gated.

// Escape-step preference tiers (the generic step-up/step-down door,
// shared by the encounter door and the unstick last resort): exit
// preference by angle to the APPROACH heading (the direction the
// mob entered its lip cell — stable through in-cell U-turns, unlike
// the live yaw mid-turn): straight ahead first (0°, a dead-end exit
// over the end wall, a drop down the rail's continuation), then
// right angle (90°, the clean perpendicular flank exit), then
// diagonals (45°/135° corner sweeps), then backward (180°). The
// angle quantizes to 45° winds — [0,2,1,2,3] by wind offset — so no
// threshold tuning decides between straight and right-angle. The
// legacy score (flight/onward/marches) only breaks ties inside a
// tier. Applied solely among candidates the caller has already
// deemed eligible — preference never creates eligibility.
function escapeTier(refYaw, f) {
  const steps = Math.min(4, Math.round(Math.abs(normYaw(f.yaw - refYaw)) / (Math.PI / 4)));
  return [0, 2, 1, 2, 3][steps];
}
export function pickEscapeStep(mob, cands, refYaw = null) {
  const ref = refYaw ?? mob._approachYaw ?? mob.yaw;
  let best = null, bestTier = Infinity, bestScore = -Infinity;
  for (const f of cands) {
    if (f.quality === "trap") continue;
    const tier = escapeTier(ref, f);
    const score = (f.quality === "flight" ? 2 : 0) + f.onward * 0.5 + f.marches - f.d * 0.01;
    if (tier < bestTier || (tier === bestTier && score > bestScore)) {
      best = f; bestTier = tier; bestScore = score;
    }
  }
  return best;
}

// Full forget of the encounter memory (relocations, and the unstick
// last resort after it installs): every counted lip is dropped, so a
// mob put back into the same pocket re-earns its encounters from
// zero. The legacy visit/stagnation fields are reset alongside for
// the inventory-style tests that stamp them; nothing reads them any
// more. The step trail (anti-orbit recency, expiring on its own)
// and the ledge clock (monotone; stamps compare against it) survive.
export function clearLedgeMemory(mob) {
  mob._ledgeSeen?.clear();
  mob._lastDoorLand = null;
  mob._approachYaw = null;
  mob._visits = [];
  mob._visitDist = 0;
  mob._stagnant = false;
  mob._tinyPocket = false;
  mob._sameLevelPocket = false;
  mob._ledgeCands = null;
  mob._ledgeCell = null;
  mob._ledgeDraws?.clear();
}

// Episode boundary for the anti-orbit trail: a dead-end U-turn (the servo
// proved no flat onward exists) and any relocation end the episode the
// trail was stamped in, so stepping back onto its treads is an exit, not
// an orbit. The ledge failure memory above survives both — only the
// trail ban and the per-edge coin refusals lapse.
export function clearStepTrail(mob) {
  mob.stepTrail = null;
  mob._ledgeDraws?.clear();
}

// Full step-episode forget for relocations (grab/release, blast flight,
// teleport): the ledge failure memory above plus the trail. One list —
// clearLedgeMemory owns the ledge fields, this adds the trail, so the
// relocation reset in carry.js never re-derives the inventory.
export function clearStepMemory(mob) {
  clearLedgeMemory(mob);
  mob.stepTrail = null;
  mob._seamLock = null;
  mob._seamLastCell = null;
  mob._seamLastPos = null;
  mob._seamTravel = 0;
  mob._pendingLand = null;
}

// Corner-cycle guard: after settling on a seam-corner landing
// (two pads touching at a point), installs whose lip lies within
// 2 cells of that corner are deferred while the mob stays in the
// episode radius and the record is fresh — otherwise it circles
// the contact point climbing/descending the faces around it
// forever. Faces further round the pads stay free.
export function cornerCycleBlocked(mob, cand, now) {
  const dl = mob._lastDoorLand;
  return dl && now - dl.t < STEP_TRAIL_T &&
    Math.max(Math.abs(cand.lipX - dl.x), Math.abs(cand.lipZ - dl.z)) <= 2 &&
    Math.hypot(mob.pos.x - (dl.x + 0.5), mob.pos.z - (dl.z + 0.5)) <= SEAM_LOCK_R;
}

// Basin entry rule, shared by the encounter door and the generic
// escape step: a basin (-1 then +1) is allowed only as the sole
// candidate standing, from a bounded same-level pocket — crossing a
// ditch is then the sole way on, never a shortcut across open ground.
function basinOk(mob, cands) {
  return cands.length > 0 && cands.every((f) => f.quality === "basin") &&
    sameLevelPocket(mob);
}

// The generic escape step: install the preferred level change now,
// for callers that have already decided the mob must get out (the
// unstick ledger's last resort — its datum headings found nothing).
// Same guards as every step draw (canStepDraw: nav/entry/passage
// commitments still own the mob) plus the meeting gate (waived by
// tiny pocket or a stuck-open meeting, as exposure), and the basin
// rule (entry only as the sole candidate from a bounded pocket —
// the unstick trip itself is the hard evidence of being blocked).
export function tryEscapeStep(mob, peers = null) {
  if (!canStepDraw(mob) || isStepCommit(mob) || mob.hop || mob.liquid) return false;
  if (!hasSupport(mob.pos.x, mob.pos.y, mob.pos.z, mob.hw) && !mobFloatDrive(mob)) return false;
  const cands = scanStepAll(mob, STEP_SCAN, Infinity, null, { ignoreTrail: true }).filter((f) => f.quality !== "trap");
  if (!cands.length) return false;
  const meet = onewideMeetingLive(mob, MEETING_STUCK_T);
  if (meet.live && sameLevelPocket(mob, 32) !== true && !meet.stuckLong) return false;
  const basinAllowed = cands.some((f) => f.quality === "basin") && basinOk(mob, cands);
  const eligible = cands.filter((f) => f.quality !== "basin" || basinAllowed)
    .filter((f) => !landingBlockedByPeer(mob, f, peers));
  if (!eligible.length) return false;
  const best = pickEscapeStep(mob, eligible);
  if (!best) return false;
  // Corner-cycle guard, as in the encounter door: the unstick
  // ledger must not re-install the faces around a seam corner the
  // mob just settled on — it falls through to its escape heading
  // around the pads instead.
  if (cornerCycleBlocked(mob, best, mob._ledgeClock ?? 0)) return false;
  installStepCommit(mob, best, best.yaw);
  clearLedgeMemory(mob);
  return true;
}

// Encounter counting for the escape door: ONE helper behind every
// encounter source (lip arrival, dwell on the lip, datum refusal), so
// the three can never drift into separate counters. A record is
// pinned once qualified (`n >= STEP_FACE_TAKE`) or while an install
// is pending — eviction only ever drops unqualified records.
function countFace(mob, found, now, kind = "own") {
  const seen = mob._ledgeSeen ??= new Map();
  const key = ledgeKey(found);
  let rec = seen.get(key);
  if (!rec) {
    rec = { n: 0, lipY: commitStanceCellY(mob), lipX: found.lipX, lipZ: found.lipZ, lastT: -1e9, defers: 0, lastDeferT: -1e9, pending: null };
    seen.set(key, rec);
  }
  rec.n++;
  rec.lastT = now;
  rec.lastKind = kind;
  rec.lastCellKey = `${Math.floor(mob.pos.x)},${Math.floor(mob.pos.z)}`;
  rec.lipY = commitStanceCellY(mob);
  rec.lipX = found.lipX;
  rec.lipZ = found.lipZ;
  rec.yaw = found.yaw;
  rec.quality = found.quality;
  return rec;
}

// Edges remembered at once: a lap around a small structure passes up to
// three (straight and both diagonals) per cell.
const LEDGE_MEMORY = 96;
function pruneSeen(seen) {
  while (seen.size > LEDGE_MEMORY) {
    let dropped = false;
    for (const [key, rec] of seen) {
      if (rec.n >= STEP_FACE_TAKE || rec.pending) continue;
      seen.delete(key);
      dropped = true;
      break;
    }
    if (!dropped) break;
  }
}

// Settle installs armed by this door: a pending record whose landing
// the mob now stands on has crossed — the episode is over, forget
// every counted lip (the inverse edge included, so the way back
// re-earns its encounters from zero; a put-back mob likewise starts
// fresh). A commit that ended elsewhere aborted: forget only the
// pending mark and keep the qualification, so the next lip visit
// retries at once.
function resolvePendingFaces(mob, seen) {
  if (!seen?.size) return;
  const cx = Math.floor(mob.pos.x), cz = Math.floor(mob.pos.z);
  const level = commitStanceCellY(mob);
  for (const rec of seen.values()) {
    const p = rec.pending;
    if (!p) continue;
    if (cx === p.lx && cz === p.lz && Math.abs(level - p.y) < 0.01) {
      seen.clear();
      return;
    }
    if (!isStepCommit(mob)) rec.pending = null;
  }
}

// Encounter door (the generic step-up/step-down take for isolated
// marches): a directed edge earns a take by being confronted
// STEP_FACE_TAKE times — one encounter per visit to its lip cell, at
// any heading — and installs the preferred qualified edge present at
// the lip. Qualification is never lost before a successful crossing
// (pinned records, survival across blocked modes, kept after an
// aborted install), and a sole standing candidate escalates past its
// quality class at STEP_FACE_ESCALATE, so a constrained mob always
// has a counted way out. Closed rails are NOT excluded (a pacer
// accumulates lip visits like open ground, meetings included); a
// live meeting/yield only defers the install, bounded by
// STEP_MEETING_DEFERS reports. Violet/nav/commit passages never
// reach here (canStepDraw + the mover's fairGame gate); their pause
// neither counts nor clears. Scans run only on cell changes; dwell
// encounters on the lip run on the ledge clock. Exit preference
// (pickEscapeStep, shared with the unstick last resort): straight
// ahead of the approach heading first, then right angle, then
// diagonals, then backward — a lesser exit defers while a better
// edge stands ahead (recently visited, or in wide scan reach), and
// a straight edge may count/take from the penultimate cell when
// its lip is 1-wide (below).
export function tickLedgeExposure(mob, dt = 0, _stuck = false, fairGame = true, peers = null) {
  // The clock always advances (encounter spacing reads it, including
  // ticks where no offer stands); pending installs settle on it too,
  // before any gate — a crossing completes or aborts whatever mode
  // owns the mob meanwhile.
  mob._ledgeClock = (mob._ledgeClock ?? 0) + dt;
  const now = mob._ledgeClock;
  // Seam-crossing tracker: a diagonal cell transition over a gated
  // seam edge locks that corner point (onewide.js) however the
  // crossing was driven — lane, ordinary roam, or ride — so the
  // pads-touching-at-a-corner ping-pong cannot re-cross it within
  // the episode radius.
  {
    const scx = Math.floor(mob.pos.x), scz = Math.floor(mob.pos.z);
    if (mob._seamLastPos) {
      mob._seamTravel = (mob._seamTravel ?? 0) +
        Math.hypot(mob.pos.x - mob._seamLastPos[0], mob.pos.z - mob._seamLastPos[1]);
    }
    mob._seamLastPos = [mob.pos.x, mob.pos.z];
    const prevSc = mob._seamLastCell;
    if (prevSc && (prevSc[0] !== scx || prevSc[1] !== scz)) {
      const dx = scx - prevSc[0], dz = scz - prevSc[1];
      if (dx && dz && Math.abs(dx) === 1 && Math.abs(dz) === 1 &&
        isOnewideSeamEdge(mob, prevSc[0], prevSc[1], dx, dz)) {
        const pt = seamPoint(prevSc[0], prevSc[1], dx, dz);
        lockSeamPoint(mob, pt.x, pt.z);
      }
    }
    mob._seamLastCell = [scx, scz];
  }
  // General landing watch (any install source): settling on a
  // seam-corner cell arms the corner-cycle guard below.
  {
    const pl = mob._pendingLand;
    if (pl) {
      const pcx = Math.floor(mob.pos.x), pcz = Math.floor(mob.pos.z);
      if (pcx === pl.lx && pcz === pl.lz && Math.abs(commitStanceCellY(mob) - pl.y) < 0.01) {
        // Seam-corner landing, read geometrically (not via the
        // datum-relative seam topology): a diagonal neighbour at
        // the SAME level whose two lateral cells sit at other
        // levels — two pads touching at a point. Stair treads
        // (diagonal neighbours at other levels) never qualify.
        const topAt = (x, z) => surfaceAt(mob, x, z, pl.y);
        const isCorner = [[1, 1], [1, -1], [-1, 1], [-1, -1]].some(([dx, dz]) =>
          topAt(pl.lx + dx, pl.lz + dz) === pl.y &&
          topAt(pl.lx + dx, pl.lz) !== pl.y && topAt(pl.lx, pl.lz + dz) !== pl.y);
        if (isCorner) mob._lastDoorLand = { x: pl.lx, z: pl.lz, t: now };
        mob._pendingLand = null;
      } else if (!isStepCommit(mob)) mob._pendingLand = null;
    }
  }
  const seen = mob._ledgeSeen ??= new Map();
  resolvePendingFaces(mob, seen);
  if (!fairGame || !canStepDraw(mob) || isStepCommit(mob) || mob.hop || mob.liquid) {
    return false;
  }
  const held = hasSupport(mob.pos.x, mob.pos.y, mob.pos.z, mob.hw) || mobFloatDrive(mob);
  if (!held) return false;
  const cellX = Math.floor(mob.pos.x), cellZ = Math.floor(mob.pos.z);
  const cellKey = `${cellX},${cellZ}`;
  const scanNow = mob._ledgeCell !== cellKey;
  let cands = mob._ledgeCands;
  // Usable lip: the mob's own cell, or — for a straight-ahead edge
  // only — the next cell in the approach direction. A long-nosed
  // body turning at a lane head stops in the penultimate cell and
  // would otherwise never confront (count or take) the end edge it
  // keeps turning in front of; the straight edge takes from here
  // instead, the commit drive walking the extra cell. Virtual
  // encounters count on arrival like own-lip ones, but one pass
  // never counts the same edge twice (the own-lip arrival right
  // after a virtual count from the previous cell is skipped).
  const atOwnLip = (f) => f.lipX === cellX && f.lipZ === cellZ;
  const atVirtualLip = (f) => {
    const ay = mob._approachYaw ?? mob.yaw;
    return f.lipX === cellX + Math.round(Math.sin(ay)) &&
      f.lipZ === cellZ + Math.round(Math.cos(ay)) && escapeTier(ay, f) === 0;
  };
  const atUsableLip = (f) => atOwnLip(f) || atVirtualLip(f);
  if (scanNow) {
    cands = scanStepAll(mob, STEP_SCAN, Infinity, null, { ignoreTrail: true });
    mob._ledgeCands = cands;
    // Approach heading: direction of entry into this cell, the
    // stable reference for exit preference (immune to in-cell turns).
    if (mob._ledgeCell == null) mob._approachYaw = mob.yaw;
    else {
      const [px, pz] = mob._ledgeCell.split(",").map(Number);
      if (px !== cellX || pz !== cellZ) mob._approachYaw = Math.atan2(cellX - px, cellZ - pz);
    }
    const prevCellKey = mob._ledgeCell;
    mob._ledgeCell = cellKey;
    mob._cellSince = now;
    // Lip arrivals: entering the takeoff cell of a standing edge is
    // one encounter, whatever the heading — a pacer crossing the lip
    // mid-lane, a U-turn on it, and a loop passing it backwards all
    // confront the edge the same number of times. A straight edge
    // also counts (virtual) from the penultimate cell — but the
    // same pass must not count it twice: arriving at its lip cell
    // right after the virtual count skips the own count.
    for (const f of cands) {
      if (atOwnLip(f)) {
        const rec = seen.get(ledgeKey(f));
        if (rec?.lastKind === "virtual" && rec.lastCellKey === prevCellKey) continue;
        countFace(mob, f, now, "own");
      } else if (atVirtualLip(f)) countFace(mob, f, now, "virtual");
    }
  } else {
    // Dwell encounters: a mob boxed on its lip (a 1x1 pit — no cell
    // change ever arrives, and the stuck clock keeps resetting)
    // still confronts the edge once per contact cooldown of presence.
    // Virtual-lip edges join only after that same presence has
    // lasted a full cooldown in the penultimate cell (the head turn).
    for (const f of cands ?? []) {
      const own = atOwnLip(f);
      if (!own && !atVirtualLip(f)) continue;
      if (!own && (mob._cellSince == null || now - mob._cellSince < LEDGE_CONTACT_COOL)) continue;
      const rec = seen.get(ledgeKey(f));
      if (!rec || now - rec.lastT >= LEDGE_CONTACT_COOL) countFace(mob, f, now, own ? "own" : "virtual");
    }
  }
  if (!cands?.length) return false;
  // Only edges at a usable lip can install (above): a qualified
  // edge seen cells ahead does not preempt the walk to it (or past
  // it), and a conclusion latched elsewhere never fires here.
  const lipCands = cands.filter((f) => atUsableLip(f));
  if (!lipCands.length) { pruneSeen(seen); return false; }
  const soleLip = lipCands.length === 1;
  // Mound exits (+1 then -1 over a 1-wide obstacle) are last-class:
  // taken only when no flight or ledge candidate stands present.
  const hasPlainExit = cands.some((f) => f.quality === "flight" || f.quality === "ledge");
  // Basin entries (-1 then +1) are stricter still: never a shortcut —
  // the sole non-trap exit standing, from a bounded pocket.
  const hasOtherExit = cands.some((f) =>
    f.quality === "flight" || f.quality === "ledge" || f.quality === "mound");
  // First pass: encounter-qualified edges (meeting aside).
  const pre = [];
  let basinAllowed = null;
  for (const f of lipCands) {
    const key = ledgeKey(f);
    const rec = seen.get(key);
    if (!rec) continue;
    const escalated = soleLip && rec.n >= STEP_FACE_ESCALATE;
    // Virtual-lip (penultimate) installs fire only into a 1-wide
    // lip (a lane head the long nose turns in front of: there the
    // penultimate cell IS the dock). In open ground a pass-through
    // must not take from the penultimate cell — it drives to the
    // lip itself and installs aligned.
    if (!atOwnLip(f) && !isOnewideCell(mob, f.lipX, f.lipZ)) continue;
    if (!escalated) {
      if (rec.n < STEP_FACE_TAKE) continue;
      if (f.quality === "trap") continue;
      if (f.quality === "basin") {
        basinAllowed ??= basinOk(mob, cands.filter((g) => g.quality !== "trap"));
        if (!basinAllowed || hasOtherExit) continue;
      } else if (f.quality === "mound" && hasPlainExit) continue;
    }
    pre.push({ f, rec });
  }
  if (!pre.length) { pruneSeen(seen); return false; }
  // Meeting install gate: a live meeting/yield blocks the take while
  // it is making its way — waived in a tiny pocket (a meeting there
  // can never clear: bodies cannot pass, computed only when an
  // eligible edge is actually blocked) and once a meeting has stuck
  // open past MEETING_STUCK_T. Past STEP_MEETING_DEFERS spaced
  // reports at the lip the gate lifts for that edge: qualification
  // cannot be deferred forever by meetings that keep reforming.
  // Geometry and meeting age decide, never the mob count.
  const meet = onewideMeetingLive(mob, MEETING_STUCK_T);
  let meetingWaived = meet.stuckLong === true;
  if (meet.live && !meetingWaived && sameLevelPocket(mob, 32) === true) meetingWaived = true;
  const eligible = [];
  for (const { f, rec } of pre) {
    if (meet.live && !meetingWaived) {
      if (now - (rec.lastDeferT ?? -1e9) >= LEDGE_CONTACT_COOL) {
        rec.defers = (rec.defers ?? 0) + 1;
        rec.lastDeferT = now;
      }
      if (rec.defers < STEP_MEETING_DEFERS) continue;
    }
    eligible.push(f);
  }
  pruneSeen(seen);
  // Landing peer veto: an occupied landing keeps its qualification
  // pinned but installs nothing this tick — the next best free edge
  // (tier order unchanged) takes instead, and if none stands free
  // the mob simply waits at the lip for the landing to clear.
  const freeEligible = eligible.filter((f) => !landingBlockedByPeer(mob, f, peers));
  let chosen = pickEscapeStep(mob, freeEligible);
  if (!chosen) {
    // The picker refuses traps by design; an escalated sole trap is
    // the one case this door takes it deliberately.
    chosen = freeEligible.find((f) => f.quality === "trap" && soleLip &&
      (seen.get(ledgeKey(f))?.n ?? 0) >= STEP_FACE_ESCALATE) ?? null;
  }
  if (!chosen) return false;
  // Straight-first deferral: a better-tier edge visited recently
  // (even once, not yet qualified) outranks installing a lesser exit
  // here — keep walking toward it; it qualifies on arrival. Only
  // recent visits defer (STEP_TRAIL_T window): a straight edge seen
  // long ago across the grounds does not block a side exit forever.
  {
    const refYaw = mob._approachYaw ?? mob.yaw;
    const chosenTier = escapeTier(refYaw, chosen);
    if (chosenTier > 0) {
      for (const [key, rec] of seen) {
        if (key === ledgeKey(chosen) || rec.n < 1 || rec.yaw == null || rec.quality === "trap") continue;
        if (rec.lipX === cellX && rec.lipZ === cellZ) continue;
        if (now - rec.lastT >= STEP_TRAIL_T) continue;
        // Only a better edge still AHEAD defers: one behind (just
        // passed on a lap circuit) would defer forever as laps keep
        // refreshing its recency.
        const ahead = (rec.lipX + 0.5 - mob.pos.x) * Math.sin(refYaw) +
          (rec.lipZ + 0.5 - mob.pos.z) * Math.cos(refYaw);
        if (ahead <= 0) continue;
        if (escapeTier(refYaw, rec) < chosenTier) return false;
      }
      // Geometry ahead defers too, visited or not: a better-tier
      // edge within scan reach straight ahead (a trench end the
      // mob spawned mid-way toward, or never counted because its
      // lip is the next cell) outranks this lesser exit. Wide
      // scan only at install moments — rare and cheap.
      const wide = scanStepAll(mob, 8, Infinity, null, { ignoreTrail: true });
      for (const f of wide) {
        if (f.quality === "trap" || ledgeKey(f) === ledgeKey(chosen)) continue;
        if (escapeTier(refYaw, f) >= chosenTier) continue;
        const aheadF = (f.lipX + 0.5 - mob.pos.x) * Math.sin(refYaw) +
          (f.lipZ + 0.5 - mob.pos.z) * Math.cos(refYaw);
        if (aheadF > 0) return false;
      }
    }
  }
  // Revalidate on a fresh scan if this install comes from a cached
  // candidate (world edits since the cell scan).
  let cand = chosen;
  if (!scanNow) {
    cand = scanStepAll(mob, STEP_SCAN, Infinity, null, { ignoreTrail: true }).find((s) => ledgeKey(s) === ledgeKey(chosen));
    if (!cand) return false;
    const rec0 = seen.get(ledgeKey(chosen));
    if (cand.quality === "trap" && !(soleLip && (rec0?.n ?? 0) >= STEP_FACE_ESCALATE)) return false;
  }
  // Anti-bounce: never install back down the flight/step the mob
  // just landed from while its trail is fresh — at two-visit
  // qualification the counts accrued on the approach would
  // otherwise re-install the tread just climbed, and the mob dances
  // up/down instead of leaving. (A tread that merely belongs to
  // some detected flight is NOT blocked: the flight door may refuse
  // it on heading while this door is the only way out.)
  const tail = mob.stepTrail?.[mob.stepTrail.length - 1];
  if (tail?.f && cand.lipX === Math.floor(tail.x) && cand.lipZ === Math.floor(tail.z) &&
    now - tail.t < STEP_TRAIL_T) return false;
  // Corner-cycle guard (cornerCycleBlocked above): installs near
  // a just-settled seam corner defer while in its episode radius.
  if (cornerCycleBlocked(mob, cand, now)) return false;
  const rec = seen.get(ledgeKey(cand)) ?? countFace(mob, cand, now);
  rec.pending = { lx: cand.cx, lz: cand.cz, y: cand.y };
  installStepCommit(mob, cand, cand.yaw);
  return true;
}

// Deterministic failed encounter, registered by an ordinary drive whose
// datum gate refused the step (roamStep aborts the commit the same tick
// — see step.js groundStepOk): the front-most non-trap edge in scan
// range gains one encounter on the shared counter, so repeated returns
// to the same lip reach qualification in a counted number of
// encounters instead of waiting out cooldowns. One call per abort
// (the commit drops with it).
export function noteLedgeFailure(mob) {
  const cands = scanStepAll(mob, STEP_SCAN, Infinity, null, { ignoreTrail: true });
  mob._ledgeCands = cands;
  mob._ledgeCell = `${Math.floor(mob.pos.x)},${Math.floor(mob.pos.z)}`;
  let best = null;
  for (const f of cands) {
    if (f.quality === "trap" || f.turn > Math.PI / 2 + 1e-9) continue;
    if (!best || f.turn < best.turn - 1e-9) best = f;
  }
  if (!best) return false;
  countFace(mob, best, mob._ledgeClock ?? 0);
  return true;
}

// Chain on arrival: queued cells first, then same-sign re-detection
// (≥1 marche, ±90° of the locked heading). Ends when no same-sign
// edge continues. Straight continuations keep the heading.
export function chainStepCommit(mob, peers = null) {
  // Same priority as the take: a violet, commit-bearing crossing or plan
  // that arrived mid-flight aborts the flight instead of chaining it.
  if (!canStepDraw(mob)) return false;
  // Locked heading, not the live yaw: a hop approach can leave the yaw
  // a few degrees behind, killing orthogonal continuations.
  const refYaw = mob.roam?.heading ?? mob.yaw;
  const queue = mob.roam?.flight;
  if (Array.isArray(queue) && queue.length) {
    const next = queue[0];
    // Queued treads ride peer-unvetoed: a peer standing on the next tread is
    // a meeting the gates and the stall release own, and vetoing here
    // deadlocks two flights waiting on each other's treads. A step the
    // world has closed since ends the queue and re-detects below.
    if (stillLegal(mob, next)) {
      const keepQ = next.turn <= STEP_STRAIGHT;
      installStepCommit(mob, next, keepQ ? refYaw : next.yaw, queue.slice(1));
      return true;
    }
    mob.roam.flight = [];
  }
  // Queue exhausted: re-detect from this tread (≥1 marche, any sign —
  // a sawtooth flight reverses on the tread it stands on — trail-free,
  // no ground-exit veto; visited cells in the queue rule keep the
  // chain from ping-ponging back onto a tread it just left).
  const flight = detectStairFlight(mob, {
    maxTurn: STEP_TURN_MAX, refYaw, ignoreTrail: true, minCells: 1, straightFirst: true,
  });
  if (flight && !landingBlockedByPeer(mob, flight, peers)) {
    // Corner-cycle guard on chain continuations that are NOT the
    // queued treads of a detected flight (those ride unguarded
    // above): a re-detected hop is the loop engine around a seam
    // corner — each landing re-arms the guard for the next face.
    if (cornerCycleBlocked(mob, flight, mob._ledgeClock ?? 0)) return false;
    installStepCommit(mob, flight, flight.turn <= STEP_STRAIGHT ? refYaw : flight.yaw, flight.flightCells);
    return true;
  }
  // Fallback: a single continuing step (straight first, landing free).
  const cands = scanStepAll(mob, FLIGHT_SCAN, STEP_TURN_MAX, refYaw, { ignoreTrail: true })
    .filter((s) => !landingBlockedByPeer(mob, s, peers))
    .sort((a, b) =>
      ((a.turn > STEP_STRAIGHT ? 1 : 0) - (b.turn > STEP_STRAIGHT ? 1 : 0)) ||
      (a.turn - b.turn) || (a.d - b.d));
  const found = cands[0];
  if (!found) return false;
  if (cornerCycleBlocked(mob, found, mob._ledgeClock ?? 0)) return false;
  const keep = found.turn <= STEP_STRAIGHT;
  installStepCommit(mob, found, keep ? refYaw : found.yaw);
  return true;
}

// On a lone tread nothing flat leaves, so the mob takes a step at once (no
// idling, no anti-orbit ban): straight on when it can. When the way on is
// refused it does what it does at a 1-wide dead end — up to the obstacle,
// nose against it (`nose`), a turn in place, and back the way it came.
export function leaveTread(mob, peers = null) {
  if (!canStepDraw(mob) || mobFloatDrive(mob) || !hasSupport(mob.pos.x, mob.pos.y, mob.pos.z, mob.hw)) return false;
  const L = commitStanceCellY(mob), tread = standingCell(mob, L);
  if (!tread || DIRS8.some(([dx, dz]) => walksOnFlat(mob, tread.x, tread.z, dx, dz, L))) return false;
  const ahead = mob.roam?.stepYaw ?? mob.yaw;
  const step = scanStepAll(mob, 1, Infinity, ahead, { ignoreTrail: true })
    .filter((s) => !landingBlockedByPeer(mob, s, peers))
    .sort((a, b) => (a.turn - b.turn) || (a.stacked - b.stacked))[0];
  if (!step) return false;
  installStepCommit(mob, step, step.yaw);
  if (step.turn > STEP_TURN_MAX) mob.roam.nose = ahead;
  mob.roam.align = true;
  return true;
}

// One stride toward the obstacle that ended the flight, along `roam.nose`:
// false once the snout touches it, or the body's centre reaches the edge of
// its tread (an obstacle lower than the feet, or nothing at all).
export function walkToNose(mob, dt) {
  const st = (mob.speed ?? 1) * dt, ux = Math.sin(mob.roam.nose), uz = Math.cos(mob.roam.nose);
  const x = mob.pos.x + ux * st, z = mob.pos.z + uz * st, y = mob.pos.y;
  if (Math.floor(x + ux * 0.02) !== Math.floor(mob.pos.x) || Math.floor(z + uz * 0.02) !== Math.floor(mob.pos.z)) return false;
  const along = mob.nose?.along ?? 0;
  if (aabbIntersectsSolid(x, y, z, mob.hw, mob.h)
    || aabbIntersectsSolid(x + ux * along, y, z + uz * along, mob.nose?.r ?? mob.hw, mob.h)) return false;
  mob.pos.x = x; mob.pos.z = z;
  return true;
}

// A step commit owns the mob until the stairs run out.
export const isStepCommit = (mob) => mob.roam?.step === true;

// Before takeoff: the mob still stands on its takeoff tread (stance
// cell ≠ landing level) — the only phase where abandoning the step
// reads as a plain ground commit again, never a mid-flight cancel.
export function stepBeforeTakeoff(mob) {
  return isStepCommit(mob) && mob.roam.stepY != null &&
    commitStanceCellY(mob) !== mob.roam.stepY;
}

// May the mob drop its step because `o` is in the way? Only with ground to
// dodge on, and never for one going the same way: on a staircase it waits for
// the tread (crossing.js) instead of turning back.
export function mayDropStep(mob, o) {
  if (!stepBeforeTakeoff(mob) || Math.cos(normYaw(o.yaw - mob.roam.stepYaw)) > 0.5) return false;
  const L = commitStanceCellY(mob), tread = standingCell(mob, L);
  return tread != null && DIRS8.some(([dx, dz]) => walksOnFlat(mob, tread.x, tread.z, dx, dz, L));
}

// Drive lock for a stair segment already owned by a commit: a step
// commit, a plan's stair segment (`diag`) or its wait at a corner (`cross`).
// Drive only — the label, colour and chaining stay with isStepCommit,
// so a planned diagonal reads nav, never step.
export const driveLockedStair = (mob) => isStepCommit(mob)
  || mob.roam?.diag === true || mob.roam?.cross === true;
