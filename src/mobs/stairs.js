// Step commits: single drops (or registry-gated jumps) taken straight,
// chained while the stairs continue. A step commit is an ordinary roam
// commit with the `step` marker — no waypoint file, no flight arming, no
// sidestep machinery, no timeout: the mob faces the drop, walks straight
// at it, falls it with gravity, and on landing re-scans for a continuation
// within ±90° of its facing. Chained straight/diagonal stairs therefore
// walk with no repositioning and no parasite rotation (the heading only
// changes where the stairs turn); a spiral turns continuously, one ≤90°
// re-commit per tread. When nothing continues, the commit drops and the
// mob is back to regular movement (roam / wall follow / rails) via decide.
//
// Trigger points (the mob is "free to choose"): the roam decide branch,
// the wall-ride budget exit, and the rail/mouth exit commit — never a
// latched plan, never an entry commit. The draw is 50/50 per scan, off
// the mob's own rand stream (deterministic in headless rigs) — except
// for a drop straight ahead: the descent direction is clear, so the mob
// walks it without a coin (the standing offer, made before the servo,
// takes over a 1-wide rail so the flight is walked instead of ridden).
//
// Three-free: plain cell math over the voxel store.
import {
  groundBelow, groundWindowAt, centerHeadroom, aabbIntersectsSolid, hasSupport, NO_EXPIRY,
  cellFitsLevel, floatLevelAt, commitStanceCellY, mobFloatDrive, effStepUp, stepWindowDepth,
} from "./step.js";
import { isLiquid } from "../core/blocks.js";
import { getBlock, worldRevision } from "../core/store.js";
import { mobCanFloat } from "./registry.js";
import { dropAllowed } from "./livestock.js";
import { canStepDraw } from "./arbiter.js";
import { onewideMeetingLive } from "./onewide.js";
import { mobStream } from "./rng.js";
import { normYaw } from "./corridor.js";

// The 8 directions a step may take: cardinals first, then diagonals, so
// ties prefer the straight walk.
export const STEP_DIRS = [
  [1, 0], [-1, 0], [0, 1], [0, -1],
  [1, 1], [1, -1], [-1, 1], [-1, -1],
];
// How far ahead the mob looks for an eligible drop/jump (cells).
export const STEP_SCAN = 3;
// Chain window (radians): a continuation must lie within ±90° of the
// facing the last step was walked with — stairs turn, never reverse.
// Straight-ahead window: a flight keeps its heading while the stairs
// continue straight — a nearer side pocket never hijacks it mid-flight.
// Encounter window: an incidental draw only fires strictly ahead — a
// side pocket at exactly ±90° sits beside the mob, not ahead of it,
// and stays the decide's business (a fresh draw on arrival, never a
// mid-stride hijack).
export const STEP_TURN_MAX = Math.PI / 2;
export const STEP_STRAIGHT = 0.15;
export const STEP_ENCOUNTER_TURN = Math.PI / 2 - 0.05;
// A stalled step drive (blocked target, e.g. a peer parked on the tread)
// releases instead of grinding: the next decide re-scans (maybe a fresh
// 50/50 commit) or walks on.
export const STEP_STALL_T = 1.0;
// A drop straight ahead (radians): the descent direction is clear, so the
// mob takes it without a coin flip — the staircase is walked, not turned
// away from. An oblique drop keeps the 50/50 draw (the mob may prefer to
// walk on).
export const STEP_CLEAR_TURN = 0.35;
// How close the landing of a clear drop must be (metres): the mob is at
// the head of the flight, not merely somewhere down the room.
export const STEP_CLEAR_DIST = 1.5;
// How far below the takeoff level the mob must have fallen to count as
// having left the tread: the shared threshold behind the corner-crossing
// switch (updateStepVia), the roam drive's void-edge flag, and the plan's
// crossing keep — one rule, three readers.
export const VIA_LEAVE_DROP = 0.05;
// How close the mob must walk to the crossing point to count it reached.
export const VIA_REACH_DIST = 0.4;
// How far past a solid corner the body passes when it takes the corner
// wide (metres): the body's own half width plus this hair.
export const CORNER_MARGIN = 0.02;

// The surface level of a cell, searched downward from the reference level:
// the walkable top the mob would stand on.
function surfaceAt(cx, cz, refY) {
  return groundBelow(cx + 0.5, refY + 1, cz + 0.5);
}

// The two cells flanking a diagonal step, with their surface levels: the
// single read behind every corner rule, so the scan and the planner agree.
function flankTops(mob, cx0, cz0, dx, dz, level) {
  const cells = [[cx0 + dx, cz0], [cx0, cz0 + dz]];
  return cells.map(([cx, cz]) => ({ x: cx, z: cz, g: surfaceAt(cx, cz, level) }));
}

// A diagonal step squeezes between its corner cells: the mob walks the
// diagonal straight over the corner, so only a corner sticking up above
// the takeoff blocks the move (the body would grind into it). Void corners
// never block. One rule with cornerCore below: a free diagonal is exactly
// a diagonal with no core.
function cornerFree(mob, ax, az, fromLevel, bx, bz) {
  const dx = bx - ax, dz = bz - az;
  if (!dx || !dz) return true;
  return cornerCore(mob, ax, az, dx, dz, fromLevel) == null;
}

// The crossing point of a diagonal step: the corner the two cells share.
function crossingPoint(cx0, cz0, dx, dz) {
  return { x: cx0 + (dx > 0 ? 1 : 0), z: cz0 + (dz > 0 ? 1 : 0) };
}

// The corner cell that stands above the takeoff: the core the mob has to
// walk around (a newel post, a solid column in the middle of a spiral).
function cornerCore(mob, cx0, cz0, dx, dz, level) {
  return flankTops(mob, cx0, cz0, dx, dz, level).find((c) => c.g != null && c.g > level + 1e-3) ?? null;
}

// The wide crossing point of a diagonal around a core: the crossing corner
// itself, pushed clear of the core by the body's own half width (plus a
// hair). The mob walks there — its body never touches the core — and drops
// onto the tread beyond, exactly as it would walk a stair corner. Null
// when the core leaves no room for the body to pass.
export function cornerVia(mob, cx0, cz0, dx, dz, level) {
  const core = cornerCore(mob, cx0, cz0, dx, dz, level);
  if (!core) return null;
  const p = crossingPoint(cx0, cz0, dx, dz);
  const off = (mob.hw ?? 0.3) + CORNER_MARGIN;
  // Away from the core: the crossing point sits on one of the core's edges.
  const vx = p.x === core.x ? -1 : 1;
  const vz = p.z === core.z ? -1 : 1;
  const via = { x: p.x + vx * off, z: p.z + vz * off };
  // The body must fit the crossing point, and the leg from there to the
  // landing must stay clear of the core too.
  if (aabbIntersectsSolid(via.x, level, via.z, mob.hw, mob.h)) return null;
  if (!centerHeadroom(via.x, level, via.z, mob.h)) return null;
  // The swing cell must be reachable: the mob steps onto it (it stands
  // at the takeoff level) before it drops. A cell two levels down is a
  // hole, not a swing — the diagonal stays refused.
  const g = groundBelow(via.x, level + 1, via.z);
  if (g != null && !dropAllowed(level, g, mob.maxDrop, mob.stepUp ?? 0)) return null;
  return via;
}

// The landing must be clear of the core on the way in: the leg from the
// crossing point to the landing centre may not sweep the core. The leg
// runs at the TAKEOFF level: the mob walks the swing cell (which stands
// at its own level) and drops onto the landing from there.
export function cornerLegFree(mob, via, cx, cz, g) {
  const lx = cx + 0.5, lz = cz + 0.5;
  for (const t of [0.25, 0.5, 0.75]) {
    const px = via.x + (lx - via.x) * t, pz = via.z + (lz - via.z) * t;
    if (aabbIntersectsSolid(px, g, pz, mob.hw, mob.h)) return false;
  }
  return true;
}

// Can this diagonal be taken around a solid corner? The mob walks the
// crossing point clear of the core and drops onto the landing beyond.
// Shared by the step scan and the planner: a staircase that turns around
// a newel post is walkable, and both must agree on it.
export function cornerCrossing(mob, cx0, cz0, dx, dz, level, lcx, lcz) {
  const via = cornerVia(mob, cx0, cz0, dx, dz, level);
  if (!via) return null;
  if (!cornerLegFree(mob, via, lcx, lcz, level)) return null;
  return via;
}

// A diagonal DROP: the body leaves the takeoff cell on the diagonal and
// lands one level down. The two cells flanking the diagonal are its
// corners: a corner sticking up above the takeoff blocks the sweep (the
// body would grind into its flank), and the mob then walks the crossing
// point clear of that core instead.
//
// One rule, shared by the step scan and the planner, so both walk the
// same staircase: `{via}` — `via` is the crossing point to walk (null
// when the body sweeps the diagonal directly) — or null when the
// diagonal cannot be walked at all.
export function stairDiagonal(mob, cx0, cz0, dx, dz, fromLevel) {
  if (!dx || !dz) return null;
  const lcx = cx0 + dx, lcz = cz0 + dz;
  if (!cornerFree(mob, cx0, cz0, fromLevel, lcx, lcz)) {
    // The corner blocks the sweep: the mob walks the crossing point clear
    // of it and drops onto the tread beyond.
    const via = cornerCrossing(mob, cx0, cz0, dx, dz, fromLevel, lcx, lcz);
    return via ? { via } : null;
  }
  return { via: null };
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

// Eligibility of one landing cell: the body fits it standing on its own
// level with headroom — feet dry, or wet-but-floatable (see
// landingHolds) — and it is not a trap: a
// same-level fitting neighbour walks on, or another eligible drop/jump
// lies within scan range of the landing (the staircase continues). The
// level change itself is checked by the caller.
//
// `allowEnd` releases the trap rule: the bottom of a flight is a dead end
// by nature (nothing continues below it), and a mob already walking the
// flight must be able to step onto it. The caller only allows it for a
// continuation straight ahead, so a mob never turns onto a side pocket.
// Whether the landing continues the flight: a fitting same-level neighbour
// walks on, or another eligible drop/jump lies within scan range of it.
// The level change itself is checked by the caller. The takeoff cell never
// counts (walking back out is not a flight going on): a lone drop stays a
// dead end and never draws, even though the mob could climb back out. A +1
// step counts as continuation only for a flight that arrived climbing (an
// ascending flight keeps climbing; a drop landing with a +1 way out is a
// pit, not a staircase — the mob walks on instead of turning into it).
function flightContinues(mob, cx, cz, g, climbs, exX = null, exZ = null, dlArrival = -1) {
  // A wet landing continues only downward (a real submerged flight), never
  // sideways: flat water is a swim, not a stair — the pool entry stays a
  // roam/lottery affair, never a yellow commit.
  const landingWet = isLiquid(getBlock(cx, Math.floor(g), cz));
  for (const [dx, dz] of STEP_DIRS) {
    const nx = cx + dx, nz = cz + dz;
    if (nx === exX && nz === exZ) continue;
    const ng = surfaceAt(nx, nz, g);
    if (ng == null) continue;
    if (Math.abs(ng - g) <= 1e-3) {
      if (!landingWet && landingHolds(mob, nx, ng, nz)) return true;
      continue;
    }
    if (ng < g - 1e-3 && g - ng <= (mob.maxDrop ?? 1) + 1e-3) {
      if (landingHolds(mob, nx, ng, nz)) return true;
      continue;
    }
    if (climbs && dlArrival > -1e-3 && ng > g + 1e-3
      && ng - g <= effStepUp(mob) + 1e-3) {
      if (landingHolds(mob, nx, ng, nz)) return true;
    }
  }
  return false;
}

function landingOk(mob, cx, cz, g, climbs, allowEnd = false, exX = null, exZ = null, dlArrival = -1) {
  if (!landingHolds(mob, cx, g, cz)) return false;
  if (flightContinues(mob, cx, cz, g, climbs, exX, exZ, dlArrival)) return true;
  return allowEnd;
}

// Yaw error from a heading to an 8-wind step.
function turnToDir(yaw, dx, dz) {
  const dirYaw = Math.atan2(dx, dz);
  return Math.abs(Math.atan2(Math.sin(dirYaw - yaw), Math.cos(dirYaw - yaw)));
}

// The nearest of the eight directions to a heading: the flight's axis.
function nearestDir(yaw) {
  let best = STEP_DIRS[0], bestTurn = Infinity;
  for (const d of STEP_DIRS) {
    const turn = turnToDir(yaw, d[0], d[1]);
    if (turn < bestTurn) { bestTurn = turn; best = d; }
  }
  return best;
}

// The walk to the lip stays flat: every intermediate cell stands at the
// mob's level and fits the body, and every intermediate diagonal never
// squeezes through a sticking-up corner.
function walkFlatTo(mob, cx0, cz0, dx, dz, k, L) {
  for (let j = 1; j < k; j++) {
    const ix = cx0 + dx * j, iz = cz0 + dz * j;
    const jx = cx0 + dx * (j - 1), jz = cz0 + dz * (j - 1);
    const ig = surfaceAt(ix, iz, L);
    if (ig == null || Math.abs(ig - L) > 1e-3 || !landingHolds(mob, ix, L, iz)) return false;
    if (!cornerFree(mob, jx, jz, L, ix, iz)) return false;
  }
  return true;
}

// The flight's own axis: the heading the mob walks. When the flight can
// continue straight ahead (a same-level tread on), the mob walks ON
// rather than turning onto a dead-end drop: a side pocket is a hole,
// never the flight's next tread.
function flightAxisBlocked(mob, cx0, cz0, yaw, L) {
  const ahead = nearestDir(yaw);
  const aheadSurf = surfaceAt(cx0 + ahead[0], cz0 + ahead[1], L);
  return !(aheadSurf != null && Math.abs(aheadSurf - L) <= 1e-3 &&
    landingHolds(mob, cx0 + ahead[0], L, cz0 + ahead[1]));
}

// The flight may end on a dead-end landing: the bottom of a flight is a
// dead end by nature, and a mob already walking the flight must be able
// to step onto its last tread — even where the flight TURNED to reach it
// (a spiral's last tread is a lone block). Only when the flight cannot
// continue straight ahead, so a side pocket off the flight stays refused.
function mayEndFlight(turn, via, aheadBlocked, allowEnd) {
  if (!allowEnd) return false;
  return turn <= STEP_CLEAR_TURN || via != null || (turn <= STEP_TURN_MAX && aheadBlocked);
}

// One commit install behind the opportunistic draw and the chain: a step
// commit owns a lane-less mob (a rail would otherwise keep the servo
// driving and starve the commit). The mob-level trail remembers where it
// stepped lately (takeoffs and landings, flight after flight, stamped
// on the ledge clock and expiring after STEP_TRAIL_T): neither a
// chain nor a fresh draw steps back onto it while fresh, so a wall top
// surrounded by drops walks through instead of orbiting them, and a
// fresh draw right after a flight never reverses straight back into
// it — but the ban lapses, so a sole exit can be re-taken later.
function installStepCommit(mob, found, heading) {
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
  trail.push({ x: found.x, z: found.z, t: now });
  mob.stepTrail = trail.slice(-8);
  mob.roam = {
    mode: "commit", heading, target, tgt: target, stepY: found.y,
    t: 0, span: NO_EXPIRY, runT: 0, step: true, stallT: 0,
  };
  applyVia(mob, found);
}

// The best eligible drop/jump from (cx0, cz0, level L): nearest first,
// tie-break smallest turn from refYaw. A diagonal target refuses a corner
// sticking up above the takeoff — unless the corner is a core the mob can
// walk around (the crossing point), which the candidate then carries as
// its `via`. Intermediate cells walk flat at L.
function scanRaw(mob, maxDist = STEP_SCAN, maxTurn = Infinity, refYaw = null, allowEnd = false, opts = {}) {
  // The step trail is an anti-orbit rule for fresh draws (witness, chain),
  // never for the scan itself: the counted-failure doors (exposure, escape
  // step) pass ignoreTrail so a sole exit stamped by the flight that
  // arrived here stays visible to the very doors built to take it.
  const ignoreTrail = opts?.ignoreTrail === true;
  const cx0 = Math.floor(mob.pos.x), cz0 = Math.floor(mob.pos.z);
  // Stance level from the commit datum, not the raw feet: a floating mob
  // scans from the middle of its float cell like a walker scans from its
  // tread, so step down -1 and step up +1 read identically wet or dry.
  const L = commitStanceCellY(mob);
  const yaw = refYaw ?? mob.yaw;
  // Step up (ex-climb): registry climbers (stepUp >= 1) climb solid ground
  // wet or dry; a floating mob without registry climb steps up through the
  // datum onto wet landings only (buoyancy executes the rise), while dry
  // banks stay violet/hop business for it.
  const afloat = mobFloatDrive(mob);
  const climbs = (mob.stepUp ?? 0) >= 1 || afloat;
  const aheadBlocked = flightAxisBlocked(mob, cx0, cz0, yaw, L);
  const list = [];
  for (const [dx, dz] of STEP_DIRS) {
    const dirYaw = Math.atan2(dx, dz);
    const turn = turnToDir(yaw, dx, dz);
    if (turn > maxTurn + 1e-9) continue;
    for (let k = 1; k <= maxDist; k++) {
      const cx = cx0 + dx * k, cz = cz0 + dz * k;
      if (k > 1 && !walkFlatTo(mob, cx0, cz0, dx, dz, k, L)) break;
      // Windowed level read: a riser up to stepUp reads its true top and
      // a drop to maxDrop stays visible at any height (the plain read
      // caps both at what fits under L + 1).
      const g = groundWindowAt(cx + 0.5, cz + 0.5, L, mob.stepUp ?? 0,
        stepWindowDepth(mob.stepUp ?? 0, mob.maxDrop ?? 1));
      if (g == null) break;
      if (Math.abs(g - L) <= 1e-3) continue;
      const dl = g - L;
      const inWindow = dropAllowed(L, g, mob.maxDrop ?? 1, mob.stepUp ?? 0);
      // A drop must land below the feet, never just below the datum: a rim
      // graze lifts the float datum a cell over ground the mob already
      // stands on, and the flat field around it would read as -1 drops —
      // no-op commits that own the mob and steer it off its line (e.g. past
      // a liquid mouth instead of grazing into it). Real descents land
      // below the feet wet or dry.
      const isDrop = dl < -1e-3 && inWindow && g < mob.pos.y - 1e-3;
      // A floating step up without registry climb only rises onto wet
      // (dry banks stay violet + hop business for such a mob).
      const wetTarget = isLiquid(getBlock(cx, Math.floor(g), cz));
      const solidClimbs = (mob.stepUp ?? 0) >= 1;
      const isJump = dl > 1e-3 && inWindow
        && (solidClimbs || (afloat && wetTarget));
      if (!isDrop && !isJump) break;
      // Step trail: never step back onto ground stood on lately — chains
      // keep their direction instead of orbiting, and a fresh draw right
      // after a flight never reverses straight back into it. Entries
      // expire (STEP_TRAIL_T on the ledge clock): recency, not a ban.
      const trailNow = mob._ledgeClock ?? 0;
      const stepped = mob.stepTrail ?? [];
      if (!ignoreTrail && stepped.some((t) => t.t != null && trailNow - t.t < STEP_TRAIL_T &&
        Math.hypot(cx + 0.5 - t.x, cz + 0.5 - t.z) < 0.6)) break;
      // A diagonal around a core: the body cannot sweep the corner, so the
      // mob takes it wide (the crossing point clear of the core) and drops
      // onto the tread beyond. The planner reads the same rule.
      let via = null;
      if (dx !== 0 && dz !== 0) {
        const stair = stairDiagonal(mob, cx0, cz0, dx, dz, L);
        if (!stair) break;
        via = stair.via;
      }
      const endOk = mayEndFlight(turn, via, aheadBlocked, allowEnd);
      // First draws never walk back out: the takeoff cell is not a
      // continuation (a chain owns onward flight, with allowEnd for bottoms).
      const ex = allowEnd ? null : { x: cx0, z: cz0 };
      if (!landingOk(mob, cx, cz, g, climbs, endOk, ex?.x ?? null, ex?.z ?? null, dl)) break;
      if (via && !cornerLegFree(mob, via, cx, cz, L)) break;
      const d = Math.hypot(cx + 0.5 - mob.pos.x, cz + 0.5 - mob.pos.z);
      list.push({
        x: cx + 0.5, z: cz + 0.5, y: g, yaw: dirYaw, d, turn, via,
        sign: dl > 0 ? 1 : -1, cx, cz, fromX: cx0, fromZ: cz0,
        lipX: cx0 + dx * (k - 1), lipZ: cz0 + dz * (k - 1),
      });
      break;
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
    for (const [dx, dz] of STEP_DIRS) {
      const nx = x + dx, nz = z + dz, key = `${nx},${nz}`;
      if (seen.has(key) || (nx === exX && nz === exZ)) continue;
      const ng = surfaceAt(nx, nz, g);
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

// Classify one raw candidate (the single vocabulary for both signs).
// An escalier is marches in the same direction: this step plus
// another same-sign step within the scan run (<= STEP_SCAN cells from
// the landing, turn <= 90°) — a basin (down, run, up) or a mound (up,
// run, down) is NOT one, however wide its landing. Quality:
// 'flight' (escalier: >= 2 marches same sign), 'basin'/'mound' (the
// next level change in scan is opposite-sign, takeoff excluded),
// 'ledge' (walks on briefly, no onward change), 'trap' (no onward).
function classifyStep(mob, found, opts = {}) {
  if (!found) return null;
  const { count: onward } = onwardRun(mob, found.cx, found.cz, found.y, found.fromX, found.fromZ,
    Math.round(Math.sin(found.yaw)), Math.round(Math.cos(found.yaw)));
  const ghost = {
    ...mob, pos: { x: found.x, y: found.y, z: found.z },
    yaw: found.yaw, yawTarget: found.yaw,
  };
  const second = scanRaw(ghost, STEP_SCAN, STEP_TURN_MAX, found.yaw, true, opts);
  const marches = 1 + (second.some((s) => s.sign === found.sign) ? 1 : 0);
  const reversal = second.some((s) => s.sign !== found.sign &&
    !(s.cx === found.fromX && s.cz === found.fromZ));
  const quality = marches >= 2 ? "flight"
    : reversal ? (found.sign < 0 ? "basin" : "mound")
    : onward >= 1 ? "ledge" : "trap";
  return { ...found, onward, marches, quality };
}

// Every eligible candidate, classified (the exposure tracker reads
// these; the best-only scan below serves the draws).
export function scanStepAll(mob, maxDist = STEP_SCAN, maxTurn = Infinity, refYaw = null, allowEnd = false, opts = {}) {
  return scanRaw(mob, maxDist, maxTurn, refYaw, allowEnd, opts).map((f) => classifyStep(mob, f, opts));
}

// Nearest-first order (tie-break smallest turn) behind every scan: the
// single ranking the best-candidate reads below share.
function rankCandidates(list) {
  return [...list].sort((a, b) =>
    (a.d - b.d) || (a.turn - b.turn));
}

// The best eligible drop/jump from (cx0, cz0, level L): nearest first,
// tie-break smallest turn from refYaw, classified (see classifyStep).
export function scanStep(mob, maxDist = STEP_SCAN, maxTurn = Infinity, refYaw = null, allowEnd = false, opts = {}) {
  const list = rankCandidates(scanRaw(mob, maxDist, maxTurn, refYaw, allowEnd, opts));
  if (!list.length) return null;
  return classifyStep(mob, list[0], opts);
}

// The best classified FLIGHT (escalier) in the same ranking: candidates
// classify nearest-first and the first flight wins, so a nearer ledge or
// mound never masks a flight behind it (the witness door's question is
// "is any flight on offer", never "is the nearest edge a flight").
export function scanFlight(mob, maxDist = STEP_SCAN, maxTurn = Infinity, refYaw = null, allowEnd = false, opts = {}) {
  for (const f of rankCandidates(scanRaw(mob, maxDist, maxTurn, refYaw, allowEnd, opts))) {
    const c = classifyStep(mob, f, opts);
    if (c.quality === "flight") return c;
  }
  return null;
}

// The lip flight from here: a classified flight that is CLEAR (within
// the clear cone of the reference heading — or, with anyDir, in any
// direction) at dock distance whose continuation is the level change
// itself (no same-level cell ahead in the flight's direction). ONE
// geometry read behind every lip exit: the witness clear case
// (offerLevelChange clearOnly below — all flights ranked, so a nearer
// diagonal never masks the cardinal flight along the intended heading),
// the lane dead-end seek (anyDir: the lane axis may point along a pocket
// while the only way out is the flight sideways), and the 2-wide
// passage yield (entry.js). Scans trail-free; the trail rule itself
// lives at the install in offerLevelChange.
export function lipFlight(mob, heading = null, anyDir = false) {
  const cx0 = Math.floor(mob.pos.x), cz0 = Math.floor(mob.pos.z);
  const L = commitStanceCellY(mob);
  // Misses memoize per cell+datum+heading+world revision: the classified
  // scan is the expensive part and the geometry cannot change inside one
  // cell without an edit bumping the revision. Hits are never memoized —
  // callers re-derive them through offerLevelChange's own install rules.
  const missKey = `${cx0},${cz0}@${L}|${heading ?? ""}|${anyDir ? 1 : 0}|${worldRevision}`;
  if (mob._lipMissKey === missKey) return null;
  const refs = heading == null ? [null] : [heading, mob.yaw];
  for (const ref of refs) {
    const list = scanStepAll(mob, STEP_SCAN, anyDir ? Infinity : STEP_TURN_MAX, ref, false, { ignoreTrail: true })
      .filter((f) => f.quality === "flight");
    const hit = list.find((f) => f.d <= STEP_CLEAR_DIST &&
      (anyDir || f.turn <= STEP_CLEAR_TURN || f.via != null) &&
      flightAxisBlocked(mob, cx0, cz0, f.yaw, L));
    if (hit) return hit;
    if (anyDir) break;
  }
  mob._lipMissKey = missKey;
  return null;
}

// Directed level-change edge (lip cell -> landing cell @ level). The
// lip is approach-independent: the same edge reads identically from
// any takeoff cell along its flat run, which is what makes exposure
// and per-episode draw records stable across approaches.
export function ledgeKey(found) {
  return `${found.lipX},${found.lipZ}>${found.cx},${found.cz}@${found.y}`;
}

// How long a refused oblique draw holds for the same edge (one draw per
// approach episode, never per tick), and the stagnation bookkeeping:
// failed encounters with one edge, cell revisits in the window.
export const LEDGE_DRAW_COOL = 6;
export const LEDGE_FAIL_TAKE = 3;
export const LEDGE_CONTACT_COOL = 2;
export const LEDGE_TTL = 60;
export const VISIT_WINDOW = 20;
export const VISIT_REPEAT = 3;
// A live meeting blocks an exposure take only while it is making its
// way: waived in a tiny pocket (≤32 cells — a meeting there can never
// clear, bodies cannot pass) and once a meeting has stayed open this
// long without clearing (the wedged pair evacuates over the side
// instead of waiting forever). Never a mob-count rule: one mob and
// twenty take steps by the same geometry.
export const MEETING_STUCK_T = 10;
// Step-trail entries expire on the ledge clock: the anti-orbit ban is
// a recency window (~VISIT_WINDOW), never a life sentence — a sole
// exit re-approached much later (or a mob put back on the same
// muret) can be taken again.
export const STEP_TRAIL_T = 20;
// A flight counts as "in the trajectory" when its direction lies
// within this cone of the chosen heading (clear is the tighter
// STEP_CLEAR_TURN inside it).
export const TRAJECTORY_TURN = Math.PI / 4;

// Opportunistic draw at a free-choice point (the witness door): only a
// classified *flight* (escalier) qualifies — ledges and traps are taken
// only through the exposure door below or a route commit. A flight
// straight ahead within dock range is clear: taken with no draw (the
// general law — a mob headed straight at a continuation takes it
// rather than turning away in front of it). An oblique flight draws
// 50/50 off the mob's own step stream, ONCE per approach episode
// (per directed edge, LEDGE_DRAW_COOL window): a refusal is cached so
// repeated offers in the same approach never re-roll. `clearOnly`
// restricts the offer to the clear case (frontal contact). Installing
// drops any held lane/line: a step commit owns a lane-less mob. The step
// trail filters takes below (geometry scanned trail-free), except a
// clear flight at the lip with no same-level cell ahead — the only
// onward way, taken immediately (see the trail rule at the install).
export function offerLevelChange(mob, rand = Math.random, ctx = {}) {
  const heading = ctx.heading ?? mob.yaw;
  const turnMax = ctx.turnMax ?? STEP_TURN_MAX;
  const clearOnly = ctx.clearOnly === true;
  // Yellow yields to every other commit: violet entries, commit-bearing
  // 2-wide crossings and latched plans own the mob — a step only draws
  // with no other reason to walk somewhere (arbiter.js canStepDraw; a
  // systematic geometry note owns nothing and never blocks the draw).
  if (!canStepDraw(mob)) return false;
  // Datum stance holds wet or dry: floating counts as supported, so a mob
  // at the surface draws the same yellow steps as a walker (drops, wet
  // rises, sunken descents) instead of staying step-blind afloat.
  const held = hasSupport(mob.pos.x, mob.pos.y, mob.pos.z, mob.hw) || mobFloatDrive(mob);
  if (!held) return false;
  // Trajectory door: the scan is referenced on the chosen heading, and
  // the flight must lie within the trajectory cone of it. A staircase
  // merely visible to the side is remembered (exposure below), never
  // taken opportunistically — ground travel wins by default. The
  // facing is a second reference: a flight straight ahead of the body
  // is taken even when the ground heading had to turn away around it
  // (a raycast heading reads a multi-tread flight as blocked at the
  // second tread, so the chosen heading alone would never see it).
  // Geometry first, trail policy after: the scan sees every flight, and
  // the fresh-trail ban is applied below as a taking rule — with one
  // geometric exception (the lip exit) that needs no stall proof.
  const scanOpts = { ignoreTrail: true };
  let found;
  if (clearOnly) {
    // Clear case = the lip flight (lipFlight above): every flight
    // ranked, so a nearer diagonal landing never masks the cardinal
    // flight along the intended heading.
    found = lipFlight(mob, heading);
  } else {
    found = scanFlight(mob, STEP_SCAN, turnMax, heading, false, scanOpts);
    if ((!found || found.turn > TRAJECTORY_TURN + 1e-9) &&
      Math.abs(normYaw(mob.yaw - heading)) > 1e-9) {
      const alt = scanFlight(mob, STEP_SCAN, turnMax, mob.yaw, false, scanOpts);
      if (alt && alt.turn <= TRAJECTORY_TURN + 1e-9) found = alt;
    }
  }
  if (!found) return false;
  if (found.turn > TRAJECTORY_TURN + 1e-9) return false;
  // Afloat, a dry-bank jump is shore-exit business (lottery/entry
  // dock), never a witness take: the water exit owns its hops.
  if (mobFloatDrive(mob) && found.sign > 0 &&
    !isLiquid(getBlock(found.cx, Math.floor(found.y), found.cz))) return false;
  const clear = found.turn <= STEP_CLEAR_TURN && found.d <= STEP_CLEAR_DIST;
  const head = found.via != null && found.d <= STEP_CLEAR_DIST;
  if (clearOnly && !clear && !head) return false;
  // Anti-orbit trail, as a taking rule: a landing stamped by a flight
  // taken this episode refuses a fresh draw — EXCEPT at the lip, where
  // the way ahead is the level change itself (no same-level cell ahead
  // in the flight's direction): there the flight is the only onward
  // way, so the take is immediate, stall or no stall. A flat run-up to
  // the same flight (the cell ahead still walks on at this level) keeps
  // the ban, so approaching a just-climbed flight never reverses onto it.
  const trailNow = mob._ledgeClock ?? 0;
  const onTrail = (mob.stepTrail ?? []).some((t) => t.t != null && trailNow - t.t < STEP_TRAIL_T &&
    Math.hypot(found.x - t.x, found.z - t.z) < 0.6);
  if (onTrail && !((clear || head) &&
    flightAxisBlocked(mob, Math.floor(mob.pos.x), Math.floor(mob.pos.z), found.yaw, commitStanceCellY(mob)))) return false;
  if (!clear && !head) {
    const draws = mob._ledgeDraws ??= new Map();
    const key = ledgeKey(found);
    const rec = draws.get(key);
    if (rec != null && (mob._ledgeClock ?? 0) - rec.t < LEDGE_DRAW_COOL) return false;
    const srng = mobStream(mob, "stepRng", rand);
    if (srng() >= 0.5) {
      draws.set(key, { t: mob._ledgeClock ?? 0 });
      return false;
    }
  }
  installStepCommit(mob, found, found.yaw);
  return true;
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
    for (const [dx, dz] of STEP_DIRS) {
      const nx = cx + dx, nz = cz + dz, key = `${nx},${nz}`;
      if (seen.has(key)) continue;
      const g = surfaceAt(nx, nz, L);
      if (g == null || Math.abs(g - L) > 1e-3 || !landingHolds(mob, nx, L, nz)) continue;
      if (dx && dz && !cornerFree(mob, cx, cz, nx, nz, L)) continue;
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

// Escape-step preference tiers (the generic step-up/step-down door):
// straight ahead in the prolongation of travel first (a dead-end
// exit straight over the end wall, a drop straight down the rail's
// continuation), then a clean perpendicular cardinal (flank exit),
// then diagonals (corner sweeps), then backward. The legacy score
// (flight/onward/marches) only breaks ties inside a tier. Applied
// solely among candidates the caller has already deemed eligible —
// preference never creates eligibility.
function escapeTier(f) {
  if (f.turn <= STEP_CLEAR_TURN) return 0;
  if (f.turn > Math.PI - STEP_CLEAR_TURN) return 3;
  const cardinal = Math.abs(Math.sin(f.yaw)) < 1e-9 || Math.abs(Math.cos(f.yaw)) < 1e-9;
  return cardinal ? 1 : 2;
}
export function pickEscapeStep(mob, cands) {
  let best = null, bestTier = Infinity, bestScore = -Infinity;
  for (const f of cands) {
    if (f.quality === "trap") continue;
    const tier = escapeTier(f);
    const score = (f.quality === "flight" ? 2 : 0) + f.onward * 0.5 + f.marches - f.d * 0.01;
    if (tier < bestTier || (tier === bestTier && score > bestScore)) {
      best = f; bestTier = tier; bestScore = score;
    }
  }
  return best;
}

// Once an escape door takes a step out, the exploration episode is
// over: forget every remembered lip, visit and draw, so a mob put
// back into the same pocket (or simply returning to it) re-proves
// stagnation like a fresh arrival instead of exiting again on stale
// failures. The step trail (anti-orbit recency, expiring on its own)
// and the ledge clock (monotone; stamps compare against it) survive.
export function clearLedgeMemory(mob) {
  mob._ledgeSeen?.clear();
  mob._visits = [];
  mob._visitDist = 0;
  mob._stagnant = false;
  mob._tinyPocket = false;
  mob._sameLevelPocket = false;
  mob._ledgeCands = null;
  mob._ledgeCell = null;
  mob._ledgeCellSince = mob._ledgeClock ?? 0;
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
}

// The generic escape step: install the preferred level change now,
// for callers that have already decided the mob must get out (the
// unstick ledger's last resort — its datum headings found nothing).
// Same guards as every step draw (canStepDraw: nav/entry/passage
// commitments still own the mob) plus the meeting gate (waived by
// tiny pocket or a stuck-open meeting, as exposure), and the basin
// rule (entry only as the sole candidate from a bounded pocket —
// the unstick trip itself is the hard evidence of being blocked).
export function tryEscapeStep(mob) {
  if (!canStepDraw(mob) || isStepCommit(mob) || mob.hop || mob.liquid) return false;
  if (!hasSupport(mob.pos.x, mob.pos.y, mob.pos.z, mob.hw) && !mobFloatDrive(mob)) return false;
  const cands = scanStepAll(mob, STEP_SCAN, Infinity, null, false, { ignoreTrail: true }).filter((f) => f.quality !== "trap");
  if (!cands.length) return false;
  const meet = onewideMeetingLive(mob, MEETING_STUCK_T);
  if (meet.live && sameLevelPocket(mob, 32) !== true && !meet.stuckLong) return false;
  const eligible = cands.filter((f) => f.quality !== "basin" ||
    (cands.every((g) => g.quality === "basin") && sameLevelPocket(mob)));
  const best = pickEscapeStep(mob, eligible);
  if (!best) return false;
  installStepCommit(mob, best, best.yaw);
  clearLedgeMemory(mob);
  return true;
}

// Stagnation tracker (the escape door): remembers validated edges
// seen nearby and watches whether exploration actually stalls — cell
// revisits inside VISIT_WINDOW while covering distance, or repeated
// FAILED encounters with one edge (leaving its scan disc without
// taking it, or a stuck episode at its lip). Mere transit alongside an
// edge never counts: progress along the ground is not stagnation.
// When stagnation is established, the best remembered present edge
// (any quality but trap) is taken deterministically — except basin
// entries (-1 then +1), which need the hard unblock trigger below.
// Closed rails are NOT excluded (a pacer there accumulates encounters
// like open ground, meetings included); a live meeting/yield blocks
// only the install, waived by tiny pocket or a stuck-open meeting
// (gate below); violet/nav/commit passages never reach here
// (canStepDraw). Scans run only on cell changes.
export function tickLedgeExposure(mob, dt = 0, stuck = false, fairGame = true) {
  // The clock always advances (episode windows and draw cooldowns read
  // it, including ticks where no offer stands); the tracker itself only
  // runs where a step draw could stand (fairGame, computed by the mover
  // beside the standing offer — same guards, one gate).
  mob._ledgeClock = (mob._ledgeClock ?? 0) + dt;
  if (!fairGame || !canStepDraw(mob) || isStepCommit(mob) || mob.hop || mob.liquid) {
    return false;
  }
  const held = hasSupport(mob.pos.x, mob.pos.y, mob.pos.z, mob.hw) || mobFloatDrive(mob);
  if (!held) return false;
  const now = mob._ledgeClock;
  const cellKey = `${Math.floor(mob.pos.x)},${Math.floor(mob.pos.z)}`;
  const seen = mob._ledgeSeen ??= new Map();
  const scanNow = mob._ledgeCell !== cellKey;
  let cands = mob._ledgeCands;
  if (scanNow) {
    cands = scanStepAll(mob, STEP_SCAN, Infinity, null, false, { ignoreTrail: true });
    mob._ledgeCands = cands;
    mob._ledgeCell = cellKey;
    // Visit log: cell entries with timestamps, window-pruned.
    const visits = mob._visits ??= [];
    const prevCell = visits.length ? visits[visits.length - 1] : null;
    if (prevCell) {
      const [px, pz] = prevCell.cell.split(",").map(Number);
      mob._visitDist = (mob._visitDist ?? 0) +
        Math.hypot(Math.floor(mob.pos.x) - px, Math.floor(mob.pos.z) - pz);
    }
    visits.push({ cell: cellKey, t: now, dist: mob._visitDist ?? 0 });
    while (visits.length && now - visits[0].t > VISIT_WINDOW) visits.shift();
    while (visits.length > 256) visits.shift();
    const counts = new Map();
    for (const v of visits) counts.set(v.cell, (counts.get(v.cell) ?? 0) + 1);
    const maxRepeat = counts.size ? Math.max(...counts.values()) : 0;
    const windowDist = visits.length > 1
      ? visits[visits.length - 1].dist - visits[0].dist : 0;
    mob._stagnant = maxRepeat >= VISIT_REPEAT && windowDist >= 4;
    // Pocket read for the basin door, refreshed with the scan (only
    // worth its flood when a basin candidate actually stands here).
    mob._sameLevelPocket = cands.some((f) => f.quality === "basin")
      ? sameLevelPocket(mob) : false;
    // Tiny-pocket read for the stagnation waiver below: revisiting a
    // component of a few cells in a loop is itself the blocked proof
    // (no disc-exit failure can ever register inside it). The small
    // cap keeps ordinary ground (pen interiors included) out.
    mob._tinyPocket = cands.length > 0 && mob._stagnant === true
      ? sameLevelPocket(mob, 32) : false;
    mob._ledgeCellSince = now;
  }
  // Stationary boxed proof: a mob that never leaves its cell (a 1x1
  // pit — no revisit, no disc exit, and decide keeps resetting the
  // stuck clock) still accumulates stuck failures at its lip, one per
  // contact cooldown of dwell. Walking mobs change cells well inside
  // the cooldown; holders never reach here (fairGame gate above).
  let dwellStuck = false;
  if (!scanNow && (cands?.length ?? 0) > 0 &&
    now - (mob._ledgeCellSince ?? now) > LEDGE_CONTACT_COOL) {
    dwellStuck = true;
    mob._ledgeCellSince = now;
  }
  const present = new Set((cands ?? []).map(ledgeKey));
  // Failed encounters: an edge that leaves the scan disc untaken, a
  // stuck episode at its lip, or a full cooldown spent dwelling in one
  // cell with the edge standing (front hemisphere, spaced by cooldown).
  for (const [key, rec] of seen) {
    if (rec.present && !present.has(key)) rec.fails++;
    rec.present = present.has(key);
    if (now - rec.lastT > LEDGE_TTL) seen.delete(key);
  }
  if (!cands?.length) return false;
  const eligible = [];
  // Mound exits (+1 then -1 over a 1-wide obstacle) are last-class:
  // taken only when no flight or ledge candidate stands present.
  const hasPlainExit = cands.some((f) => f.quality === "flight" || f.quality === "ledge");
  // Basin entries (-1 then +1) are stricter still: never a shortcut.
  // The sole unblock below requires no other step exit of any quality
  // standing present (mound included) on top of the pocket read.
  const hasOtherExit = cands.some((f) =>
    f.quality === "flight" || f.quality === "ledge" || f.quality === "mound");
  // Meeting install gate: a live meeting/yield blocks the take while
  // it is making its way — waived in a tiny pocket (a meeting there
  // can never clear: bodies cannot pass) and once a meeting has
  // stuck open past MEETING_STUCK_T. Geometry and meeting age decide,
  // never the mob count: one mob and twenty take steps alike.
  const meet = onewideMeetingLive(mob, MEETING_STUCK_T);
  const meetingWaived = mob._tinyPocket === true || meet.stuckLong;
  for (const f of cands) {
    const key = ledgeKey(f);
    let rec = seen.get(key);
    if (!rec) {
      rec = { fails: 0, stuckFails: 0, lastIncT: -1e9, lastT: now, present: true };
      seen.set(key, rec);
    }
    rec.present = true;
    rec.lastT = now;
    // Turn against the LIVE yaw, not the scan-time one cached on the
    // candidate: a mob that turned in place since its cell scan (a
    // dead-end U-turn at a stair head) faces the edge now — failures
    // counted against the stale facing would never accumulate.
    if ((stuck || dwellStuck) && Math.abs(normYaw(f.yaw - mob.yaw)) <= Math.PI / 2 && now - rec.lastIncT >= LEDGE_CONTACT_COOL) {
      rec.fails++;
      rec.stuckFails = (rec.stuckFails ?? 0) + 1;
      rec.lastIncT = now;
    }
    if (f.quality === "trap") continue;
    if (f.quality === "basin") {
      // Hard unblock only: sole step exit standing, bounded pocket, and
      // the hard trigger (repeated failures incl. a stuck episode at
      // the lip) — stagnation alone never enters a basin. Exiting one
      // (chainStepCommit from the bottom) is untouched.
      const hardTrigger = rec.fails >= LEDGE_FAIL_TAKE && (rec.stuckFails ?? 0) >= 1;
      if (!hardTrigger || hasOtherExit || mob._sameLevelPocket !== true) continue;
    } else {
      const triggered = (mob._stagnant && rec.fails >= 1) || rec.fails >= LEDGE_FAIL_TAKE ||
        (mob._stagnant && mob._tinyPocket === true);
      if (!triggered) continue;
      if (f.quality === "mound" && hasPlainExit) continue;
    }
    if (meet.live && !meetingWaived) continue;
    eligible.push(f);
  }
  while (seen.size > 16) seen.delete(seen.keys().next().value);
  const chosen = pickEscapeStep(mob, eligible);
  if (!chosen) return false;
  const best = { f: chosen, rec: seen.get(ledgeKey(chosen)) ?? { fails: 0, stuckFails: 0, present: false } };
  // Revalidate on a fresh scan if this install comes from a cached
  // candidate (world edits since the cell scan).
  let cand = best.f;
  if (!scanNow) {
    cand = scanStepAll(mob, STEP_SCAN, Infinity, null, false, { ignoreTrail: true }).find((s) => ledgeKey(s) === ledgeKey(best.f));
    if (!cand || cand.quality === "trap") return false;
  }
  installStepCommit(mob, cand, cand.yaw);
  clearLedgeMemory(mob);
  return true;
}

// Deterministic failed encounter, registered by an ordinary drive whose
// datum gate refused the step (roamStep aborts the commit the same tick
// — see step.js groundStepOk): the front-most non-trap edge in scan
// range gains one failure, so repeated returns to the same lip escalate
// to the exposure take in a counted number of encounters instead of
// waiting out cooldowns. One call per abort (the commit drops with it).
export function noteLedgeFailure(mob) {
  const cands = scanStepAll(mob, STEP_SCAN, Infinity, null, false, { ignoreTrail: true });
  mob._ledgeCands = cands;
  mob._ledgeCell = `${Math.floor(mob.pos.x)},${Math.floor(mob.pos.z)}`;
  let best = null;
  for (const f of cands) {
    if (f.quality === "trap" || f.turn > Math.PI / 2 + 1e-9) continue;
    if (!best || f.turn < best.turn - 1e-9) best = f;
  }
  if (!best) return false;
  const now = mob._ledgeClock ?? 0;
  const seen = mob._ledgeSeen ??= new Map();
  const key = ledgeKey(best);
  let rec = seen.get(key);
  if (!rec) {
    rec = { fails: 0, stuckFails: 0, lastIncT: -1e9, lastT: now, present: true };
    seen.set(key, rec);
  }
  // A datum refusal is a failed encounter, not a stuck episode: it
  // counts toward the total, never toward the basin hard trigger.
  rec.fails++;
  rec.lastIncT = now;
  rec.lastT = now;
  rec.present = true;
  return true;
}

// Chain on arrival: another eligible drop/jump within scan range and the
// ±90° window re-commits (deterministic — the stairs own the walk until
// they run out). Straight first: a flight keeps its heading while the
// stairs continue straight ahead, and only turns where the flight itself
// turns (nothing straight to walk on) — a side pocket off the flight
// never hijacks the chain, exactly like the nav plan never leaves its
// line for one. A continuation straight ahead keeps the heading: no
// re-facing, no parasite rotation — straight and diagonal stairs walk
// without ever turning. Returns false when nothing continues (the caller
// drops the commit back to regular movement).
export function chainStepCommit(mob) {
  // Same priority as the draw: a violet, commit-bearing crossing or plan
  // that arrived mid-flight aborts the flight instead of chaining it.
  if (!canStepDraw(mob)) return false;
  const straight = scanStep(mob, STEP_SCAN, STEP_STRAIGHT, mob.yaw, true);
  const found = straight ?? scanStep(mob, STEP_SCAN, STEP_TURN_MAX, mob.yaw, true);
  if (!found) return false;
  // Ground exit: a tread that already walks on at this level leaves
  // the flight to ordinary ground travel — the chain keeps only the
  // straight continuation (the flight's own axis) and turns where the
  // flight itself turns with nothing straight to walk on.
  if (!straight) {
    const cx0 = Math.floor(mob.pos.x), cz0 = Math.floor(mob.pos.z);
    const lvl = commitStanceCellY(mob);
    const run = onwardRun(mob, cx0, cz0, lvl, found.cx, found.cz,
      Math.round(Math.sin(found.yaw)), Math.round(Math.cos(found.yaw)));
    if (run.count >= 2) return false;
  }
  // Same profile straight ahead: keep walking the line we are on. A face
  // change here would read as a stutter step mid-flight. (Back-tracks are
  // already filtered by the step trail inside the scan.)
  const keep = found.turn <= STEP_STRAIGHT;
  installStepCommit(mob, found, keep ? mob.yaw : found.yaw);
  return true;
}

// One predicate behind every step guard (mover, roam): a step commit owns
// the mob until the stairs run out, and nobody yanks it off them.
export const isStepCommit = (mob) => mob.roam?.step === true;

// A corner crossing walks the crossing point clear of the core, then the
// mob leaves the tread and drops onto the landing beyond — from there it
// aims at the landing, so the fall carries it onto the tread. Read by the
// roam drive every tick; the mover fallback (airborne only) aims at the
// landing directly instead.
export function updateStepVia(mob) {
  const r = mob.roam;
  if (!r?.via) return false;
  if (!(mob.pos.y < r.viaY - VIA_LEAVE_DROP ||
      Math.hypot(r.via.x - mob.pos.x, r.via.z - mob.pos.z) < VIA_REACH_DIST)) return false;
  // The crossing point is reached (or the mob has left the tread): it
  // aims at the tread beyond and steps down onto it.
  r.target = r.land;
  r.tgt = r.land;
  mob.target = r.land;
  return true;
}

// A corner crossing: the drop is diagonal around a solid corner, so the
// body cannot sweep it — the mob walks the crossing point clear of the
// core instead and drops onto the tread beyond. The commit then carries
// the crossing point (`via`), the landing it must end on (`land`) and the
// level it leaves from (`viaY`): the drive walks the crossing point, and
// once the mob has left the tread it aims at the landing.
export function applyVia(mob, found) {
  const c = mob.roam;
  if (!c) return;
  if (!found.via) {
    c.via = null; c.land = null; c.viaY = null;
    return;
  }
  c.via = { x: found.via.x, z: found.via.z };
  c.land = { x: found.x, z: found.z };
  c.viaY = mob.pos.y;
  c.target = c.via;
  c.tgt = c.via;
  c.heading = Math.atan2(c.via.x - mob.pos.x, c.via.z - mob.pos.z);
  mob.target = c.via;
}
