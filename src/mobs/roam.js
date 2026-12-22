// Roam: directional locomotion for everything outside servo lanes (rooms,
// fields, pen, open ground). No positional servo anywhere here — only
// committed headings + validated stride targets. Tunnel-entry attraction
// (entry.js) steers through these same commits and primes over them.
// The wall rule also lives here: contact latches a virtual touch line
// (50/50 entry on frontal or flank graze — WALL_ENTRY_P), biasing the
// servo's lateral pull — the probes stay real, so branch visibility
// never degrades.
// A touch ride keeps the same wall end to end (same wall, inner and
// outer corners taken, true ends U-turned in place) until its roam-clock
// budget (wallSpan, 2–8 s) runs out — then it quits to roam in the roomiest
// of 45° or 90° away from the wall, or keeps riding when boxed in; only a
// genuinely continuing 1-wide corridor hands over to the rail.
// Progress is one watchdog (R6, in the mover): no per-mode counters here.
// Three-free: physics come from step.js, the gap scan from corridor.js.
import {
  dirVec, stepVec, snapCardinal, snapWind8, normYaw, yawDiff, rayDist, PROBE_DIST, ENTRY_STALL_T,
  oppositeYaw, isTwoWideMouth, ENTRY_COOL_T, mobHeadsToCooledMouth, insideCooledMouth,
} from "./corridor.js";
import {
  makeStepOk, makeCellFree, makeCellSolid, turnTo, moveClamped, moveVector, driveToward, strideTarget,
  dropLane, TURN_RATE, VIRTUAL_W, NO_EXPIRY, SPIN, descendOk, slideDeflect,
  segmentWalkable, aabbIntersectsSolid, mobFloatDrive, commitStanceCellY, datumFlatAt, groundStepOk, outerCornerPass,
  SOFT_NOSE_GRACE, lipGraze,
} from "./step.js";
import { commitOwnsLevel } from "./arbiter.js";
import { isLiquid } from "../core/blocks.js";
import { getBlock } from "../core/store.js";
import { onewidePeers, isOnewideSeamEdge, seamPoint, seamLocked } from "./onewide.js";
import { WALL_ALLOW } from "./collide.js";
import { offerLevelChange, chainStepCommit, updateStepVia, isStepCommit, driveLockedStair, noteLedgeFailure, STEP_STALL_T, VIA_LEAVE_DROP } from "./stairs.js";

// Whether the followed face is liquid: touch rides latched on a water
// edge break at the first corner instead of rounding it, so the corner
// re-decides (and can face the mob into the water) instead of parading
// around it. Solid faces keep every corner take. Any liquid in the face
// cell column over the body height counts.
export function faceIsLiquid(mob, cell) {
  if (!cell) return false;
  for (let by = Math.floor(mob.pos.y); by <= Math.floor(mob.pos.y + mob.h - 1e-4); by++) {
    if (isLiquid(getBlock(cell.x, by, cell.z))) return true;
  }
  return false;
}

// Wall face within this engages following.
// Touch rides run on a roam-clock budget (wallSpan, sampled per latch),
// then quit to roam — pinned test rigs (mob.pinWallRide) ride forever.
export const FOLLOW_RANGE = 1.2;
export const ARRIVE_D = 0.6;
export const FOLLOW_COOL = 2.0;
// Align-then-push tolerance (rad) for a violet slot push: the commit
// pivots in place until it faces the slot within this much, then walks.
// Turning while walking sweeps the long nose through the jambs beside
// the hole; the pivot itself is contact-free (rotation is never vetoed)
// and happens out of nose reach at the approach.
export const ALIGN_T = 0.35;
// Lateral tolerance (m) to a stair segment's axis line, behind the
// mover dock's axis-facing choice (mover.js). The drive itself never
// switches on it — see stairAimYaw.
export const STAIR_AXIS_TOL = 0.35;
// The yaw a stair segment drives: pure pursuit on the edge axis line
// (the line through the landing centre along the grid heading). The
// aim point is the body's projection on that line, pushed ahead by a
// bounded lookahead — so an off-axis body converges onto the line
// smoothly, an on-axis body drives the exact heading, and straight
// flight edges (collinear centres, one shared line) can never swing
// the aim between treads. The lookahead floor keeps the bearing from
// blowing up as the landing centre is approached (the bearing's
// left/right flicker this replaces), and the cap keeps a long edge's
// approach gentle. One formula behind the roam drive and nav's
// align-to-take goal, so the pivot and the walk can never disagree.
// Signed lateral offset (m) of the body from the axis line through
// `land` along `heading` — the one read behind the dock's axis-facing
// choice and nav's align goal, so the two can never disagree about
// which side of the line the body is on.
export function stairLat(mob, heading, land) {
  return (mob.pos.x - land.x) * Math.cos(heading) - (mob.pos.z - land.z) * Math.sin(heading);
}
export function stairAimYaw(mob, heading, land) {
  const dirX = Math.sin(heading), dirZ = Math.cos(heading);
  const perpX = Math.cos(heading), perpZ = -Math.sin(heading);
  const lat = (mob.pos.x - land.x) * perpX + (mob.pos.z - land.z) * perpZ;
  const along = (land.x - mob.pos.x) * dirX + (land.z - mob.pos.z) * dirZ;
  const look = Math.max(0.9, Math.min(along, 1.6));
  const aimX = mob.pos.x - perpX * lat + dirX * look;
  const aimZ = mob.pos.z - perpZ * lat + dirZ * look;
  return Math.atan2(aimX - mob.pos.x, aimZ - mob.pos.z);
}
// Wall-follow entry: half of all wall contacts (frontal or flank) latch
// a ride; the rest keep roaming. A refusal holds the next latch off for
// FOLLOW_COOL, so each wall visit is one coin flip, not a per-tick flip.
export const WALL_ENTRY_P = 0.5;
// Every latched decision (commit or wall ride) runs 2–8 s, then re-decides.
export const SPAN_MIN = 2;
export const SPAN_MAX = 8;
export function roamSpan(rand = Math.random) {
  return SPAN_MIN + rand() * (SPAN_MAX - SPAN_MIN);
}
// 8-wind compass for commit headings: cardinals plus diagonals, so roam
// walks oblique lines, not only right angles. Shuffled per decide;
// determinism comes from the injected rand.
export const WINDS8 = [
  0, Math.PI / 4, Math.PI / 2, (3 * Math.PI) / 4,
  Math.PI, (5 * Math.PI) / 4, (3 * Math.PI) / 2, (7 * Math.PI) / 4,
];

// Body fits at (x, z) in the caller's grounded dry context. The lookahead
// rule applies (a tread of an armed step run is legal ground): the ray
// that picks an open heading must see the staircase ahead as open room,
// or the mob never commits to walking down it.
function bodyFits(mob, supported, floating, yaw, x, z) {
  return makeStepOk(mob, supported, floating, 0, yaw, 0)(x, z);
}

// First candidate heading with 3+ blocks free, else the roomiest.
// blockedDir (optional peer gate) vetoes winds aimed into another mob:
// the commit routes around the scrum instead of aiming through it and
// grinding on the gate until the stuck detector fires. Null keeps the
// legacy voxel-only behavior bit-identical (no extra rand draws).
function openHeading(mob, supported, floating, cands, rand = Math.random, blockedDir = null) {
  let roomiest = null, roomiestD = -1;
  for (const h of cands) {
    if (blockedDir && blockedDir(h)) continue;
    const dx = Math.sin(h), dz = Math.cos(h);
    const fit = (x, z) => !bodyFits(mob, supported, floating, h, x, z);
    const d = rayDist(mob.pos.x, mob.pos.z, dx, dz, fit, 3.0, 0.1);
    if (d >= 2.9) return h;
    if (d > roomiestD || (d === roomiestD && rand() < 0.5)) { roomiest = h; roomiestD = d; }
  }
  // Everything open is walled or peer-blocked: fall back to the roomiest
  // wind regardless of peers (a vetoed step still stops at contact range
  // via the commit gate; standing still is never an option).
  if (roomiest != null) return roomiest;
  if (!blockedDir) return null;
  for (const h of cands) {
    const dx = Math.sin(h), dz = Math.cos(h);
    const fit = (x, z) => !bodyFits(mob, supported, floating, h, x, z);
    const d = rayDist(mob.pos.x, mob.pos.z, dx, dz, fit, 3.0, 0.1);
    if (d >= 2.9) return h;
    if (d > roomiestD || (d === roomiestD && rand() < 0.5)) { roomiest = h; roomiestD = d; }
  }
  return roomiestD > 0.5 ? roomiest : null;
}

function shuffled(arr, rand = Math.random) {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

// Exact wall-face measurement along a cardinal: cell-stepping (integer
// boundaries, never a fit), unified solid/air-wall predicate. Returns
// {face, dirSign, cell} (face in world lateral coords, dirSign = ±1 toward
// the wall, cell = first solid cell) or null when no wall runs within
// range. origin overrides the measuring point (corner lookahead); cells
// stay absolute. The cell lets touch-ride re-decisions check same-wall
// continuity (see sameWallFace/connectedTake) instead of latching whatever
// wall stands near.
// blind (continuity, exits, corners, tips): liquid-blind reads for
// float-capable mobs — water never forms a followed face, so a flooded
// hole reads as the hole it is. The one reader that keeps live reads is
// the straight-keep of a liquid-faced ride (mover.js followExit), which
// parades its own water edge. Contact latches keep the live reads
// (blind=false) so a water edge stays latchable for the ride-the-rim
// outcome.
export function measureWallTake(mob, axis, sideDir, origin = null, range = FOLLOW_RANGE + 0.05, blind = false) {
  const [ax] = dirVec(axis);
  const [sx, sz] = dirVec(sideDir);
  const latIsX = ax === 0;
  const ox = origin ? origin.x : mob.pos.x, oz = origin ? origin.z : mob.pos.z;
  const cx = Math.floor(ox), cz = Math.floor(oz);
  const cellFree = makeCellFree(mob, blind ? true : mobFloatDrive(mob));
  for (let k = 1; k < 4; k++) {
    const bx = cx + sx * k, bz = cz + sz * k;
    if (!cellFree(bx, bz)) {
      const face = sx !== 0 ? (sx > 0 ? bx : bx + 1) : (sz > 0 ? bz : bz + 1);
      const posLat = latIsX ? ox : oz;
      const dirSign = latIsX ? sx : sz;
      if ((face - posLat) * dirSign > range) return null;
      return { face, dirSign, cell: { x: bx, z: bz } };
    }
  }
  return null;
}

// Latch a virtual follow lane: {axis, line, side, rel, virtual, face,
// t, wallSpan} with the lane middle at the adjacent cell centre (0.5
// from the face) and side = ±1 toward the invisible complementary wall.
// face records the followed physical face plane (world lateral coord) so
// ride re-decisions keep the same wall (see sameWallFace/connectedTake
// below). rel records the physical side (+1 wall on the left of travel,
// -1 on the right) so junction choices keep the same wall. Only contact
// latches (frontal or flank): every line is a touch ride, and the servo
// releases it (corner, U-turn, pocket pace, 1-wide handover, or the
// roam-clock budget below). t is seconds ridden, wallSpan the sampled
// budget (game only; pinned rigs leave it unset and ride forever).
// Returns false when no wall runs near along axis, or when the mob stands
// in a true 1-wide corridor (both side mouths walled): the corridor rail
// owns it alone — latching a line there would ping-pong the lateral
// target with the real centre slide and hijack junction draws.
function latchVirtual(mob, axis, sideDir, range = FOLLOW_RANGE + 0.05) {
  // A closed 1-wide rail owns the navigation: there is no exterior wall to
  // hug inside it, and a wall-follow ride there reads blue, stealing the
  // 1-wide red for as long as it lasts.
  if (mob._onewide?.closed) return false;
  const m = measureWallTake(mob, axis, sideDir, null, range);
  if (!m) return false;
  const [lax, laz] = dirVec(axis);
  const cellFree = makeCellFree(mob, mobFloatDrive(mob));
  const lcx = Math.floor(mob.pos.x), lcz = Math.floor(mob.pos.z);
  if (!cellFree(lcx - laz, lcz + lax) && !cellFree(lcx + laz, lcz - lax)) return false;
  const rel = yawDiff(sideDir, normYaw(axis - Math.PI / 2)) < 1e-9 ? 1 : -1;
  mob.followLine = {
    axis, line: m.face - m.dirSign * (VIRTUAL_W / 2), side: -m.dirSign,
    rel, virtual: true, face: m.face, liquidFace: faceIsLiquid(mob, m.cell),
  };
  return true;
}

// Freshly latched touch lines pull the body onto the line for this many
// ticks, bypassing the slide's stale-line guard: contact latches from up
// to 1.25 away while the body is still turning in, and without the bypass
// the slide would drag toward the cell centre (away from the wall) until
// the ride starves and drops. Same window as the corner turn hold.
export const LATCH_FRESH_TICKS = 30;
// Gentle rides (2-wide passage exits) converge instead of yanking: the
// lateral slide runs at a fraction of stride, so the bypass window runs
// longer to cover the same snap distance (~0.7 m at 0.3× stride ≈ 90
// ticks). Same glue at the end, no visible sideways jump at the start.
export const GENTLE_RATE = 0.3;
export const GENTLE_FRESH_TICKS = 90;
// Intention-alignment tolerance: at or below this gap the mob counts as
// settled on its cap (going where it looks) or straight-on to a wall
// (touch symmetric, no side indicated). Past it the touch counts as
// oblique (<90°) and keeps its direction. One place to tune both gates;
// the lottery draws frontal contacts only through this same gap.
export const INTENT_ALIGN_TOL = 0.26; // ~15 degrees
// Touch latch (50/50 entry — WALL_ENTRY_P — on real contact, no random
// before the measure, so open-field and true 1-wide ticks draw nothing):
// the way ahead is blocked and the contacted wall is latched as a
// virtual corridor.
// axisProbe is the snapped facing (into the wall); the lane runs along
// one of its two parallels, on the contacted side. Straight-on touches
// (heading within INTENT_ALIGN_TOL of the wall normal) draw lots 50/50 between
// the two parallels — even with a target to one side; oblique touches
// keep their direction (target side first, else the current sense).
// A refused contact holds the next latch off (FOLLOW_COOL) and declines
// to roam. Pinned rigs (mob.pinWallRide) keep the legacy 100% latch with
// no draw, so their streams stay bit-identical. Deterministic per rand
// stream: same seed, same side. Pre-aligns the
// yaw. Returns the lane axis or null (stub end, graze past reach, or a
// refused contact — the caller declines to roam).
export function latchTouchWall(mob, dt, axisProbe, targetHeading = null, rand = Math.random, o = {}) {
  const opts = [normYaw(axisProbe + Math.PI / 2), normYaw(axisProbe - Math.PI / 2)];
  let axis;
  if (o.forcedAxis != null) {
    axis = o.forcedAxis;
  } else if (yawDiff(mob.yaw, axisProbe) <= INTENT_ALIGN_TOL) {
    axis = rand() < 0.5 ? opts[0] : opts[1];
  } else if (targetHeading != null) {
    axis = yawDiff(targetHeading, opts[1]) < yawDiff(targetHeading, opts[0]) ? opts[1] : opts[0];
  } else {
    axis = yawDiff(mob.yaw, opts[1]) < yawDiff(mob.yaw, opts[0]) - 1e-9 ? opts[1] : opts[0];
  }
  if (!latchVirtual(mob, axis, axisProbe)) {
    const other = axis === opts[0] ? opts[1] : opts[0];
    if (!latchVirtual(mob, other, axisProbe)) return null;
    axis = other;
  }
  // Probabilistic entry + ride budget (game only — pinned rigs skip both
  // with no draw; a directed entry latch skips the entry draw — already
  // paid at the mouth — but keeps the budget). The gate rolls only on real
  // contact, so refusals are the only new draw on this path. The budget
  // samples the roam clock (uniform 2–8 s): expiry quits on the same
  // distribution as a roam commit.
  mob.followLine.t = 0;
  if (mob.pinWallRide !== true && !o.skipDraw) {
    if (rand() >= WALL_ENTRY_P) { mob.followLine = null; mob.followCool = FOLLOW_COOL; return null; }
  }
  if (mob.pinWallRide !== true) {
    mob.followLine.wallSpan = roamSpan(rand);
  }
  // Touch rides (and only they) get forced junction exits + corner
  // rounding in the servo: without forced exits a ride would orbit its
  // wall instead of taking arms and rounding tips.
  // Fresh line: pull the body onto it while turning in (see above).
  mob.followLine.touch = true;
  mob.followLine.fresh = LATCH_FRESH_TICKS;
  mob.yawTarget = axis;
  turnTo(mob, dt, TURN_RATE);
  return axis;
}

// Flank touch: walking along an axis with a wall rubbing the flank
// (face within half a block) latches the same touch ride as a frontal
// hit, on the current axis — no direction choice, the mob simply keeps
// going, now glued. Same 50/50 entry gate as frontal contact (refusals
// hold the next latch off; pinned rigs keep 100% with no draw).
// o.range widens the face search (floaters hover at nose distance
// instead of touching). Returns the lane axis or null (no wall rubbing
// either flank, or a refused contact). Deterministic: the nearer flank
// wins, ties keep the current sense.
export const FLANK_TOUCH_D = 0.55;
export function latchFlankTouch(mob, dt, axis, rand = Math.random, o = {}) {
  const range = o.range ?? (FLANK_TOUCH_D + 0.05);
  const latA = normYaw(axis + Math.PI / 2), latB = normYaw(axis - Math.PI / 2);
  const ma = measureWallTake(mob, axis, latA, null, range);
  const mb = measureWallTake(mob, axis, latB, null, range);
  if (!ma && !mb) return null;
  // 2-wide mouths thread straight: a flank graze inside one is passage,
  // never contact — declining here instead of yanking the mob onto an edge
  // line. Liquid-blind so flooded mouths thread too.
  if (isTwoWideMouth(
    Math.floor(mob.pos.x), Math.floor(mob.pos.z), axis, makeCellFree(mob, true), makeCellSolid(mob))) return null;
  // Nearest face wins; ties keep the flank the mob already leans toward.
  const [ax] = dirVec(axis);
  const latIsX = ax === 0;
  const posLat = latIsX ? mob.pos.x : mob.pos.z;
  const gap = (m) => Math.abs(m.face - posLat);
  let sideDir = null;
  if (ma && mb) {
    const ga = gap(ma), gb = gap(mb);
    if (Math.abs(ga - gb) < 1e-9) {
      // Tie: keep the wall on the current sense side — the flank the mob
      // already leans toward stays the followed one.
      const leanA = yawDiff(mob.yaw, latA), leanB = yawDiff(mob.yaw, latB);
      sideDir = leanA < leanB ? latA : latB;
    } else sideDir = ga < gb ? latA : latB;
  } else sideDir = ma ? latA : latB;
  if (!latchVirtual(mob, axis, sideDir, range)) return null;
  mob.followLine.t = 0;
  if (mob.pinWallRide !== true && !o.skipDraw) {
    if (rand() >= WALL_ENTRY_P) { mob.followLine = null; mob.followCool = FOLLOW_COOL; return null; }
  }
  if (mob.pinWallRide !== true) {
    mob.followLine.wallSpan = roamSpan(rand);
  }
  mob.followLine.touch = true;
  mob.followLine.fresh = LATCH_FRESH_TICKS;
  mob.yawTarget = axis;
  turnTo(mob, dt, TURN_RATE);
  return axis;
}

// Unified mouth exit (exitMouth): 1-wide rail releases draw the five-arm
// table (25% wall-follow left, 25% right, 25% straight, 12.5% ±45° — a drawn
// side with no latchable wall takes the other side when it has one, else
// free roam); kind-2 draws go through twoStageExit below (wall intent or
// straight, never angles). Far from any wall a 1-wide exit roams free
// (straight 50% / ±45° 25% each). Wall rides hug straight out along a
// continuing wall, else turn 90° onto a validated continuing exterior face
// (pen ring) — a lone stub with nothing to hug roams, so freestanding
// mouths always roam out. An erected ride is an ordinary touch ride (roam
// clock budget, junction takes, corner rounding, blue) — it keeps following
// past the mouth like any wall contact. Every exit arms the global entry
// cooldown (ENTRY_COOL_T), so arrivals walk away instead of re-drawing the
// mouth. Returns true when a lane erected (servo owns the tick), false on a
// roam commit (roam steps). Left/right read off the exit axis (rel
// convention: +1 wall on the left of travel). opts carries the passage
// kind (kind 1/2, defaulting to the mouth read) and noSlide (erected rides
// travel parallel without converging onto their line).
export const EXIT_WALL_MARGIN = 0.25;
// Latch grace after an exit roam commit: contact latches stay off this long
// so a drawn straight/diagonal actually walks (~1 m) before anything
// converts it. Rides erecting on contact are unaffected.
export const EXIT_ROAM_GRACE = 0.5;
export function exitMouth(mob, exitAxis, dt, supported, floating, rand = Math.random, pickTarget, sense = null, opts = {}) {
  // A diagonal release heading (a seam lane leaving its corner cell)
  // keeps its 8-wind axis: snapping it cardinal would throw the exit
  // arms 45° off the travel and stall the body on the seam cell edge.
  // Diagonal exits take roam arms only (straight = the diagonal itself,
  // D± = the two cardinals) — never an erected ride, whose follow line
  // is cardinal by construction (virtualWall reads one lateral axis).
  const snapped = snapWind8(exitAxis);
  const [eax, eaz] = stepVec(snapped);
  const diagExit = eax !== 0 && eaz !== 0;
  exitAxis = diagExit ? snapped : snapCardinal(snapped);
  // Liquid-blind reads so flooded 1-wide/2-wide mouths exit like dry ones;
  // wall sensing keeps the live drive.
  const cellFree = sense?.cellFree ?? makeCellFree(mob, true);
  const kind = diagExit ? 1 : (opts.kind ?? (isTwoWideMouth(
    Math.floor(mob.pos.x), Math.floor(mob.pos.z), exitAxis, cellFree, makeCellSolid(mob)) ? 2 : 1));
  // Every exit arms the entry-cooldown timer. The key travels with it when
  // the caller keys the mouth just left (opts.key, exact cell key from the
  // thread close or the rail-release probe): timer+key together gate the
  // same-mouth re-draw. Callers mid-thread pass no key so the gate of the
  // mouth just left is never erased by the mouth underfoot.
  const done = (v) => {
    mob.entryCoolT = ENTRY_COOL_T;
    if (opts.key != null) mob.entryCoolKey = opts.key;
    return v;
  };
  // One arm draw behind every exit: kind 2 goes through the two-stage rule
  // below (never angles, cardinal axes only — diagonal exits are kind 1);
  // kind 1 draws the five-arm table, where a diagonal axis simply has no
  // wall arms to erect (its L/R draws fall through to the straight roam
  // arm): straight is the diagonal itself, D± the two cardinals.
  // 1-wide is always wall-close by construction and keeps the table.
  if (kind === 2) {
    return twoStageExit(mob, exitAxis, dt, supported, floating, rand, pickTarget, sense, cellFree, opts, done);
  }
  const r = rand();
  const arm = diagExit
    ? (r < 0.5 ? "S" : r < 0.75 ? "D+" : "D-")
    : (r < 0.25 ? "L" : r < 0.5 ? "R" : r < 0.75 ? "S" : r < 0.875 ? "D+" : "D-");
  if (arm === "L" || arm === "R") {
    // Wall arms (cardinal axes only): no wall on the drawn side falls
    // back to the other side when it has one, else free roam (a lone
    // stub never earns a ride).
    const latL = normYaw(exitAxis - Math.PI / 2), latR = normYaw(exitAxis + Math.PI / 2);
    const leftTake = exitArmTake(mob, exitAxis, latL, supported, floating, sense, cellFree);
    const rightTake = exitArmTake(mob, exitAxis, latR, supported, floating, sense, cellFree);
    let side = arm === "L" ? latL : latR;
    let take = arm === "L" ? leftTake : rightTake;
    if (take == null) {
      side = arm === "L" ? latR : latL;
      take = arm === "L" ? rightTake : leftTake;
    }
    if (take != null) {
      if (erectExitRide(mob, exitAxis, side, take, dt, kind, cellFree, supported, floating, rand, opts)) return done(true);
    }
    return done(freeRoamExit(mob, exitAxis, supported, floating, rand, pickTarget));
  }
  // Roam arms (shared table, see roamTable below).
  return roamTable(mob, exitAxis, arm, supported, floating, rand, pickTarget, done);
}

// Strictly-close flank gap behind the kind-2 wall intent: face distance
// within touch range plus the exit margin — a centered body never qualifies.
// Liquid-blind: a water flank is no wall to hug.
function closeFlankGap(mob, exitAxis, side) {
  const m = measureWallTake(mob, exitAxis, side, null, FLANK_TOUCH_D + 0.05 + EXIT_WALL_MARGIN, true);
  if (!m) return null;
  const [ax] = dirVec(exitAxis);
  return Math.abs(m.face - (ax === 0 ? mob.pos.x : mob.pos.z));
}

// Two-stage exit behind every kind-2 draw, no angles: wall-follow intent
// first (single rand below half → nearest strictly-close flank, restricted
// to that wall's side), then straight.
function twoStageExit(mob, exitAxis, dt, supported, floating, rand, pickTarget, sense, cellFree, opts, done) {
  const latL = normYaw(exitAxis - Math.PI / 2), latR = normYaw(exitAxis + Math.PI / 2);
  if (rand() < 0.5) {
    // Nearest strictly-close flank wins (exact ties, unreachable in a
    // 2-wide, flip a coin).
    const gl = closeFlankGap(mob, exitAxis, latL), gr = closeFlankGap(mob, exitAxis, latR);
    let side = null;
    if (gl != null && gr != null) side = Math.abs(gl - gr) < 1e-9 ? (rand() < 0.5 ? latL : latR) : (gl < gr ? latL : latR);
    else if (gl != null) side = latL;
    else if (gr != null) side = latR;
    if (side != null) {
      const take = exitArmTake(mob, exitAxis, side, supported, floating, sense, cellFree);
      if (take != null &&
        erectExitRide(mob, exitAxis, side, take, dt, 2, cellFree, supported, floating, rand, opts)) {
        return done(true);
      }
    }
  }
  // No close huggable wall, failed erect, or roam intent: straight, period.
  return straightSmooth(mob, exitAxis, supported, floating, rand, done);
}

// Straight-smooth: the single roam shape behind kind-2 exits. A locked
// straight commit (smooth marker, honored by roamStep and the mover: no
// stuck re-pick, no contact-latch conversion, no group-plan override), so
// the crossing reads as one line whatever the nose meets. Nose-blocked at
// the draw holds a short straight stride in place (the step gate stops at
// contact) instead of maneuvering; the span watchdog (roamStep timedOut →
// decide) owns the only release, for liveness.
function straightSmooth(mob, exitAxis, supported, floating, rand, done) {
  if (exitRoamCommit(mob, exitAxis, supported, floating, rand)) {
    if (!isStepCommit(mob)) mob.roam.smooth = true;
    return done(false);
  }
  const [dx, dz] = dirVec(exitAxis);
  if (!installExitRoam(mob, exitAxis, { x: mob.pos.x + dx, z: mob.pos.z + dz }, rand)) mob.roam.smooth = true;
  return done(false);
}

// Roam set behind one drawn arm: the arm's headings in priority order
// (diagonals try each other before straight, so a drawn diagonal stays
// diagonal whenever either fits), then the free table as a boxed safety net.
function roamTable(mob, exitAxis, arm, supported, floating, rand, pickTarget, done) {
  const diag = (s) => normYaw(exitAxis + s * Math.PI / 4);
  const seq = arm === "S" ? [exitAxis]
    : arm === "D+" ? [diag(1), diag(-1), exitAxis]
    : [diag(-1), diag(1), exitAxis];
  for (const h of seq) {
    if (exitRoamCommit(mob, h, supported, floating, rand)) return done(false);
  }
  return done(freeRoamExit(mob, exitAxis, supported, floating, rand, pickTarget));
}

// Shared turned-arm geometry behind the precheck and the erect below:
// 90° onto the exterior face when only a mouth flank reads behind but its
// wall continues sideways (pen ring). Measured once, consumed twice.
function turnedMeasure(mob, exitAxis, sideDir, supported, floating, cellFree) {
  const pickLeft = yawDiff(sideDir, normYaw(exitAxis - Math.PI / 2)) < 1e-6;
  const newAxis = sideDir;
  const wallDir = normYaw(newAxis + (pickLeft ? -Math.PI / 2 : Math.PI / 2));
  const [nax, naz] = dirVec(newAxis);
  const ox = mob.pos.x + nax * PROBE_DIST, oz = mob.pos.z + naz * PROBE_DIST;
  const m = measureWallTake(mob, newAxis, wallDir, { x: ox, z: oz }, FOLLOW_RANGE + 0.05, true);
  if (!m) return null;
  const [wx, wz] = dirVec(wallDir);
  const aheadWalled = !cellFree(Math.floor(ox + nax) + wx, Math.floor(oz + naz) + wz);
  const stepX = mob.pos.x + nax * PROBE_DIST, stepZ = mob.pos.z + naz * PROBE_DIST;
  const walkable = makeStepOk(mob, supported, floating, 0, newAxis, 0)(stepX, stepZ) &&
    descendOk(mob, stepX, stepZ);
  if (!aheadWalled || !walkable) return null;
  return { newAxis, wallDir, m, pickLeft };
}

// Pure precheck for one wall-follow arm: "straight" when the wall continues
// past the drop (the only straight ride that can persist), "turned" with
// its precomputed geometry when only a mouth flank reads behind but its
// wall continues sideways (pen ring), null when nothing huggable stands
// there. Reads only, latches nothing.
function exitArmTake(mob, exitAxis, sideDir, supported, floating, sense, cellFree) {
  if (sense) {
    const hasNow = (d) => sense.walled.some((w) => yawDiff(w, d) < 1e-6);
    if (hasNow(sideDir)) return { kind: "straight" };
  } else if (measureWallTake(mob, exitAxis, sideDir, null, FOLLOW_RANGE + 0.05, true)) {
    return { kind: "straight" };
  }
  const t = turnedMeasure(mob, exitAxis, sideDir, supported, floating, cellFree);
  return t ? { kind: "turned", ...t } : null;
}

// Erect the prechecked wall arm: straight hugs the continuing wall along the
// exit axis, turned rounds 90° onto the exterior face. Gentle glue on 2-wide
// exits (converge, no sideways yank), fresh latch otherwise. The erected
// lane is an ordinary touch ride from here on (budget, takes, rounding) —
// with opts.noSlide the ride travels parallel and never slides laterally
// onto its line (mouth exits: no sideways step while threading).
function erectExitRide(mob, exitAxis, sideDir, take, dt, kind, cellFree, supported, floating, rand, opts = {}) {
  // A closed 1-wide rail has no mouth: its ends are dead ends, not exits
  // into open ground.
  if (mob._onewide?.closed) return false;
  const gentle = kind === 2;
  const kindTake = typeof take === "string" ? take : take?.kind;
  if (kindTake === "straight") {
    if (!latchVirtual(mob, exitAxis, sideDir)) return false;
    mob.lane = { axis: exitAxis, entry: oppositeYaw(exitAxis), lockX: -1, lockZ: -1 };
  } else {
    const t = typeof take === "object" && take?.m ? take :
      turnedMeasure(mob, exitAxis, sideDir, supported, floating, cellFree);
    if (!t) return false;
    const rel = t.pickLeft ? 1 : -1;
    mob.followLine = {
      axis: t.newAxis,
      line: t.m.face - t.m.dirSign * (VIRTUAL_W / 2),
      side: -t.m.dirSign,
      rel, virtual: true, touch: true,
      fresh: gentle ? GENTLE_FRESH_TICKS : LATCH_FRESH_TICKS, face: t.m.face,
      t: 0,
    };
    mob.lane = { axis: t.newAxis, entry: oppositeYaw(t.newAxis), lockX: -1, lockZ: -1 };
  }
  mob.followLine.t = 0;
  if (mob.pinWallRide !== true) mob.followLine.wallSpan = roamSpan(rand);
  mob.followLine.touch = true;
  mob.followLine.fresh = gentle ? GENTLE_FRESH_TICKS : LATCH_FRESH_TICKS;
  if (gentle) mob.followLine.gentle = true;
  if (opts.noSlide === true) mob.followLine.noSlide = true;
  mob.yawTarget = mob.lane.axis;
  turnTo(mob, dt, TURN_RATE);
  mob.stuckT = 0;
  return true;
}

// One roam arm of the exit table: commit along the heading when ~2 blocks of
// room stand there. False when boxed (caller falls back to the free table).
function exitRoamCommit(mob, h, supported, floating, rand) {
  if (!exitRoom(mob, h, supported, floating)) return false;
  const t = strideTarget(mob, h, rand, 1.0, 2.5);
  if (!t) return false;
  installExitRoam(mob, h, t, rand);
  return true;
}

// Shared shape behind every exit roam commit: the latch grace walks with it,
// so a drawn heading expresses itself (~1 m) before contact converts it.
// Callers stamp roam.smooth for locked crossings (straight-smooth kind-2
// exits): the mover and roamStep honor the marker (no stuck re-pick, no
// contact latch, no plan override) until the span watchdog releases it.
function installExitRoam(mob, heading, target, rand) {
  // A visible flight in the exit heading preempts the exit roam (mouth
  // exits free the mob, and a staircase in the exit line is taken).
  // Returns true when a step commit took over (no exit installed, and no
  // smooth stamp on top of it).
  if (offerLevelChange(mob, rand, { heading })) return true;
  mob.target = target;
  mob.wanderT = NO_EXPIRY;
  mob.roam = {
    mode: "commit", heading, target, tgt: target,
    t: 0, span: roamSpan(rand), runT: 0,
  };
  mob.stuckT = 0;
  mob.followCool = Math.max(mob.followCool ?? 0, EXIT_ROAM_GRACE);
  return false;
}

// Free-roam table shared by every exit without a wall to hug: straight 50%
// of the time, ±45° 25% each, each requiring ~2 blocks of room (validated
// end-to-end anyway), falling back to the roomiest non-backward heading and,
// boxed, to a plain decide — never back inside. Returns false (roam steps).
function freeRoamExit(mob, exitAxis, supported, floating, rand = Math.random, pickTarget) {
  const r = rand();
  const seq = r < 0.5 ? [0, 1, -1] : r < 0.75 ? [1, 0, -1] : [-1, 0, 1];
  for (const s of seq) {
    const h = normYaw(exitAxis + s * Math.PI / 4);
    if (!exitRoom(mob, h, supported, floating)) continue;
    const t = strideTarget(mob, h, rand, 1.0, 2.5);
    if (t) {
      installExitRoam(mob, h, t, rand);
      return false;
    }
  }
  // No exit heading with room: roomiest non-backward heading, then boxed
  // escape (anything goes — no other move exists).
  const back = oppositeYaw(exitAxis);
  const fb = openHeading(mob, supported, floating, WINDS8.filter((h) => yawDiff(h, back) > 1e-9), rand);
  if (fb != null) {
    const t = strideTarget(mob, fb, rand, 1.0, 2.5);
    if (t) {
      installExitRoam(mob, fb, t, rand);
      return false;
    }
  }
  decide(mob, 0, supported, floating, rand, pickTarget);
  return false;
}

// Docking take for a guided (violet) ride: the hole sits within stride
// reach and the straight segment there walks — drop the ride and finish on
// the direct walk (stall re-armed) instead of riding past the mouth. Rides
// can never turn into a hole (no wall to hug past the jamb), so without
// this every alongside approach rides by. Returns true on release (caller
// returns false so roamStep walks this same tick).
export function guidedDock(mob) {
  const c = mob.roam;
  const gl = mob.followLine;
  if (!c?.entry || gl?.guideKey == null || gl.guideKey !== c.passageKey) return false;
  if (!c.target) return false;
  if (Math.hypot(c.target.x - mob.pos.x, c.target.z - mob.pos.z) > 1.5) return false;
  if (!segmentWalkable(mob, mob.pos.x, mob.pos.z, c.target.x, c.target.z)) return false;
  mob.followLine = null;
  dropLane(mob);
  mob.turnHold = 0;
  mob.stuckT = 0;
  mob.servoStall = 0;
  c.stallT = 0;
  c.latchTried = false;
  return true;
}

// ~2 blocks of body-fit room along a heading (margin like openHeading).
function exitRoom(mob, h, supported, floating) {
  const [dx, dz] = dirVec(h);
  const fit = (x, z) => !bodyFits(mob, supported, floating, h, x, z);
  return rayDist(mob.pos.x, mob.pos.z, dx, dz, fit, 2.5, 0.1) >= 1.9;
}

// Corner rounding at a wall end: the ride found no keeping exit but the
// way ahead is open — look one cell ahead for a perpendicular face
// starting on either side (outer corners switch sides first) and head
// into it; the usual touch/upkeep paths latch the new face once
// alongside. Returns the rounding heading plus its face measurement and
// first solid cell (so callers can carry the follow line onto it and
// check same-wall continuity) or null (plain release).
export function cornerTurn(mob, prevAxis) {
  const rel = mob.followLine?.rel ?? 1;
  const [fx, fz] = dirVec(prevAxis);
  const ax = mob.pos.x + fx * 1.0, az = mob.pos.z + fz * 1.0;
  const perps = [normYaw(prevAxis + Math.PI / 2), normYaw(prevAxis - Math.PI / 2)];
  if (rel > 0) perps.reverse(); // wall was left → new face likelier right, and vice versa
  for (const Q of perps) {
    const [qx, qz] = dirVec(Q);
    for (const s of [1, -1]) {
      const sideDir = normYaw(Q + s * Math.PI / 2);
      // Extended reach: the face only shows past the tip, just outside
      // latch range — the commit walks the mob into latch range. Blind:
      // only real walls round a ride, never water.
      const m = measureWallTake(mob, Q, sideDir, { x: ax + qx * 1.0, z: az + qz * 1.0 }, 1.75, true);
      if (m) return { axis: Q, face: m.face, dirSign: m.dirSign, sideDir, cell: m.cell };
    }
  }
  return null;
}

// Early outer-corner take: the perpendicular rounding measured from one
// cell ahead, admitted only when its cell IS the wall tip — the exact take
// the late straight-shadowed path would adopt a block later, fired while
// the body still straddles the tip instead of after fully passing it. Both
// flank sides are tried (the void edge past the tip measures first and is
// refused); anything else (straight wall, gap parade, wide arm, dead end)
// returns null and callers keep the legacy keep-then-release path unchanged.
export function tipOuterCorner(mob, travelAxis) {
  const tip = wallTip(mob, travelAxis);
  if (tip == null) return null;
  const rel = mob.followLine?.rel ?? 1;
  const [fx, fz] = dirVec(travelAxis);
  const ax = mob.pos.x + fx * 1.0, az = mob.pos.z + fz * 1.0;
  const perps = [normYaw(travelAxis + Math.PI / 2), normYaw(travelAxis - Math.PI / 2)];
  if (rel > 0) perps.reverse(); // wall was left → new face likelier right, and vice versa
  for (const Q of perps) {
    const [qx, qz] = dirVec(Q);
    for (const s of [1, -1]) {
      const sideDir = normYaw(Q + s * Math.PI / 2);
      const m = measureWallTake(mob, Q, sideDir, { x: ax + qx * 1.0, z: az + qz * 1.0 }, 1.75, true);
      if (m == null) continue;
      // The take must round the tip itself — not a void edge, not a
      // setback face, not the neighbouring plane: exact tip cell only.
      if (m.cell.x !== tip.x || m.cell.z !== tip.z) continue;
      if (!connectedTake(mob, travelAxis, m.cell)) continue;
      return { axis: Q, face: m.face, dirSign: m.dirSign, sideDir, cell: m.cell };
    }
  }
  return null;
}

// Same-wall continuity for touch rides: a ride never switches walls.
// Straights keep the same face plane (a hole shares the plane, so doors
// and holes ride through); a 1-cell step onto a neighbouring plane still
// counts when its cell starts where the old wall ends (staircase treads —
// tip-connected, see connectedTake), so chained 1-bloc jogs parade instead
// of U-turning. A parallel face further out is another wall.
// Perpendicular takes (turns, corner roundings) must start where
// the old wall ends: touching it (Chebyshev ≤ 1 — inner corners, tips,
// steps), or continuing straight past at most a 1-cell slit on the same
// travel line (setback). Anything lateral or diagonal past that is
// another wall. Refused takes fall back to the in-place U-turn, never to
// a stranger wall.
export const WALL_TAKE_DIST = 2;
export function sameWallFace(mob, m) {
  const f = mob.followLine?.face;
  if (f == null || m.face === f) return true;
  // Stepped plane (±1 cell): same wall only when the new face's cell
  // starts at the old wall's tip — a parallel face further out, or a
  // disconnected one, stays another wall.
  if (Math.abs(m.face - f) !== 1) return false;
  return connectedTake(mob, mob.followLine.axis, m.cell);
}
export function connectedTake(mob, travelAxis, cell) {
  const vw = mob.followLine;
  if (vw?.face == null || vw.side == null) return true; // un-faced line: old behaviour
  const tip = wallTip(mob, travelAxis);
  if (!tip) return false;
  const dx = Math.abs(cell.x - tip.x), dz = Math.abs(cell.z - tip.z);
  if (Math.max(dx, dz) <= 1) return true;
  const [tx] = dirVec(travelAxis);
  const axial = tx !== 0 ? dz === 0 : dx === 0;
  return axial && Math.max(dx, dz) <= WALL_TAKE_DIST;
}
// Last solid cell of the followed wall along travel: back up from the mob
// (it may stand past the tip) to the nearest wall-row cell, then forward
// to the last solid one. Null when the row shows no wall (mined away).
function wallTip(mob, travelAxis) {
  const vw = mob.followLine;
  const turn = Math.abs(normYaw(vw.axis - travelAxis));
  if (turn > 1e-6 && turn < Math.PI - 1e-6) return null; // not parallel: no tip
  // side is ±1 toward the virtual wall in world lateral coords (latch and
  // travel share the world lateral axis while parallel), so -side points
  // at the real wall's cell row.
  const s = -vw.side;
  const F = vw.face;
  const [tx] = dirVec(travelAxis);
  const travelIsX = tx !== 0;
  // Signed unit step along travel (lane axes are cardinal): backing up
  // is -k along it whatever the compass direction — an unsigned scan
  // walks forward for west/south travel and plants the tip behind the mob.
  const [ux, uz] = dirVec(travelAxis);
  const rowLat = s > 0 ? Math.floor(F) : Math.ceil(F) - 1;
  // The face must still exist at the tip cell: the neighbour on the
  // mob's side stays open. Past a corridor mouth the bank runs on but
  // the face is gone — without this the tip sails past the mouth and
  // connected takes diverge between open and walled geometries.
  // Liquid-blind like every continuity read: a flooded row is no wall.
  const mobLat = s > 0 ? F - 1 : F;
  const cellFree = makeCellFree(mob, true);
  const mcx = Math.floor(mob.pos.x), mcz = Math.floor(mob.pos.z);
  const solidAt = (k) => {
    const bx = travelIsX ? mcx + ux * k : rowLat;
    const bz = travelIsX ? rowLat : mcz + uz * k;
    if (cellFree(bx, bz)) return false;
    const mx = travelIsX ? mcx + ux * k : mobLat;
    const mz = travelIsX ? mobLat : mcz + uz * k;
    return cellFree(mx, mz);
  };
  let anchor = null;
  for (let k = 0; k >= -6; k--) {
    if (solidAt(k)) { anchor = k; break; }
  }
  if (anchor == null) return null;
  let tip = anchor;
  for (let k = anchor + 1; k <= anchor + 8; k++) {
    if (!solidAt(k)) break;
    tip = k;
  }
  return {
    x: travelIsX ? mcx + ux * tip : rowLat,
    z: travelIsX ? rowLat : mcz + uz * tip,
  };
}

// Vanished-wall check for touch rides: the followed face shows no solid
// from the current cell nor one/two cells ahead along travel (the same
// triple lookahead as the forced exits, so doors and gaps resuming within
// two cells parade instead of releasing) and no tip cell remains behind
// (a true wall end keeps its tip — only a mined/blasted row reads null).
// Callers invoke it where no corner take was found, so it is true only
// when the wall is gone: ordinary rides (tip roundings, setbacks, gaps,
// pockets) never see it.
// Guided (violet) and liquid-faced rides keep their own release paths.
export function wallGone(mob, travelAxis) {
  const vw = mob.followLine;
  if (!vw || vw.touch !== true) return false;
  if (vw.liquidFace === true) return false;
  if (vw.guideKey != null) return false;
  const rel = vw.rel ?? 1;
  const check = normYaw(travelAxis - rel * Math.PI / 2);
  const [ax, az] = dirVec(travelAxis);
  for (const k of [0, 1, 2]) {
    if (measureWallTake(mob, travelAxis, check,
      { x: mob.pos.x + ax * k, z: mob.pos.z + az * k }, FOLLOW_RANGE + 0.05, true)) return false;
  }
  if (wallTip(mob, travelAxis) != null) return false;
  return true;
}

// Follow-line upkeep: the servo owns motion while a lane holds, this
// pass only maintains the lateral bias. Latches when a wall runs near,
// drops on axis turns, hands true 1-wide corridors to the rail, and drops
// past lost walls. Touch rides persist until released: the servo owns
// their release (corner rounding, in-place U-turn, pocket pace) plus the
// roam-clock budget (the mover quits expired rides) — this pass only
// mirrors the line on U-turn flips, ticks the corner freshness and the
// ride clock down, and hands over where a corridor genuinely continues. Owned by the servo tick
// (called at its top): roam.js keeps the follow-line mechanics that decide
// shares, the servo owns the per-tick orchestration.
export function upkeepFollowLine(mob, dt) {
  mob.followCool = Math.max(0, (mob.followCool ?? 0) - dt);
  if (!mob.lane) return;
  // A guided stall slide keeps its entry commit: the ride is a means to
  // the hole, not a conversion — target, clock and claim survive until
  // arrival/timeout closes them. Anything else: servo owns motion now.
  const guided = mob.roam?.entry === true &&
    mob.followLine?.guideKey === mob.roam.passageKey;
  if (mob.roam?.mode === "commit" && !guided) mob.roam = null;
  const vw = mob.followLine;
  if (!vw) return;
  // Opposite headings share the corridor line: a U-turn flip keeps the
  // latched wall (same lateral, no re-erect churn) — realign the latch on
  // the flipped axis and mirror the relative side (the wall that was left
  // is now right). Anything else drops.
  const vwTurn = Math.abs(normYaw(vw.axis - mob.lane.axis));
  if (vwTurn > Math.PI - 1e-6) {
    vw.axis = mob.lane.axis;
    vw.rel = -(vw.rel ?? 1);
  } else if (vwTurn > 1e-6) {
    // Turned into something else (a stall dropped the lane and the
    // classifier re-engaged elsewhere): drop with a cooldown holding the
    // next latch off, so the mob walks clear instead of re-latching a
    // stranger. New walls only ever latch from open motion.
    mob.followLine = null;
    mob.followCool = FOLLOW_COOL;
    return;
  }
  // Touch rides persist until released: the servo owns their release
  // (corner rounding, pocket pace, roam-clock budget). Only mirror the
  // line on U-turn flips and tick the corner freshness down. Every line
  // is a touch line (contact is the only latch left), so no other case
  // remains below.
  // Core rule: a 1-wide tunneled cell belongs to the rail — the touch line
  // drops the tick the ride threads one, whether the tunnel continues or
  // opens ahead (a fence hole reads tunneled here and open past it). The
  // rail cruises while tunneled and releases to roam past the mouth, so a
  // wall-follower passing through a pen hole runs red, never blue.
  if ((vw.fresh ?? 0) > 0) vw.fresh--;
  if (vw.touch === true) vw.t = (vw.t ?? 0) + dt;
  const [bax, baz] = stepVec(mob.lane.axis); const cellFree = makeCellFree(mob, mobFloatDrive(mob));
  const bcx = Math.floor(mob.pos.x), bcz = Math.floor(mob.pos.z);
  if (!cellFree(bcx - baz, bcz + bax) && !cellFree(bcx + baz, bcz - bax)) {
    mob.followLine = null;
  }
}

// Axial re-approach for a stalled violet commit: the straight push wedged
// (jamb graze, peer shoulder), so walk a fresh walkable approach point on
// the corridor axis and push frontally from there — same commit, still
// violet, never a lateral slide. The slot survives in slotPend (set here
// when the commit ran direct). Forward only: the approach must bring the
// mob strictly closer to the slot — backing away would U-turn out and
// back (a full turn) where standing down hands the wedge to entryTick
// instead (centered handoff, clean-push handoff, or handoff on a
// persistent stall). One re-approach per slot: stalling again on
// the same slot means the axial line itself cannot thread it, so the
// caller detours once, then gives up with a cooldown instead of pacing
// approach and wedge until the timeout. Returns true on re-target
// (caller ticks the commit clock), false when no forward axial walk
// exists — the caller detours once, then gives up past a second stall.
function axialReapproach(mob, supported, floating) {
  const c = mob.roam;
  if (!c?.entry || c.axis == null || !c.target) return false;
  const slot = c.slotPend ?? c.target;
  const slotKey = Math.floor(slot.x) + "," + Math.floor(slot.z);
  if (c.reappr === slotKey) return false;
  const [fax, faz] = dirVec(c.axis);
  // The destination must fit the body with headroom (exact nose, like the
  // drive). Forward only, and never underfoot: an approach point already
  // underfoot walks nowhere (a sub-stride hop that burns the one-shot
  // budget for nothing), and backing away would U-turn out and back.
  const stepOk = makeStepOk(mob, supported, floating, mob.nose.along, Math.atan2(fax, faz), 0, 0, false);
  const mobD = Math.hypot(slot.x - mob.pos.x, slot.z - mob.pos.z);
  const REAPPROACH_MIN = 0.5;
  for (let k = 1; k <= 3; k++) {
    const appr = { x: slot.x - fax * k, z: slot.z - faz * k };
    if (k >= mobD) continue;
    if (Math.hypot(appr.x - mob.pos.x, appr.z - mob.pos.z) < REAPPROACH_MIN) continue;
    if (!segmentWalkable(mob, mob.pos.x, mob.pos.z, appr.x, appr.z)) continue;
    if (!stepOk(appr.x, appr.z)) continue;
    if (c.slotPend == null) c.slotPend = { x: c.target.x, z: c.target.z };
    mob.target = appr;
    c.target = appr; c.tgt = appr;
    c.heading = Math.atan2(appr.x - mob.pos.x, appr.z - mob.pos.z);
    c.detour = false; c.align = false; c.stallT = 0; c.latchTried = false; c.reappr = slotKey;
    mob.stuckT = 0;
    return true;
  }
  return false;
}

// Directed wall touch for an entry commit already riding its touch line
// (tryGuidedErect below): the nose meets the wall toward the hole, so the
// commit erects the hole-ward touch and follows it with the existing ride
// machinery (virtual line, followExit, corner turns, rail handover) instead
// of grinding. Direction is forced hole-ward and
// the entry draw is skipped (already paid at the mouth — only the ride
// budget draws, pinned rigs draw nothing, exactly like a normal latch).
// The ride stays guided: guideKey (+hole coords) stamps the line so the
// upkeep preserves the entry commit while this key matches, and followExit
// steers hole-ward with the coords below — the slide never degrades into
// a plain wall ride. Erects the lane like tryPreLane and returns true;
// null when no wall is latchable.
export function entryStallLatch(mob, dt, supported, floating, rand) {
  const c = mob.roam;
  const yawTo = Math.atan2(c.target.x - mob.pos.x, c.target.z - mob.pos.z);
  const probe = snapCardinal(yawTo);
  const [px, pz] = dirVec(probe);
  const aheadX = mob.pos.x + px * PROBE_DIST, aheadZ = mob.pos.z + pz * PROBE_DIST;
  const fitBody = makeStepOk(mob, supported, floating, 0, probe, 0);
  const fwdBlocked = !fitBody(aheadX, aheadZ) || !descendOk(mob, aheadX, aheadZ);
  let axis = null;
  if (!fwdBlocked) {
    // Nose-only wedge: the body fits ahead, the visual head does not — a
    // flank wall within reach owns the slide toward the hole.
    axis = latchFlankTouch(mob, dt, probe, rand, { skipDraw: true });
  } else {
    // Frontal block: try the parallels hole-side first, no fallback to
    // the far side (riding away from the hole is never the answer).
    const toTx = c.target.x - mob.pos.x, toTz = c.target.z - mob.pos.z;
    const cands = [normYaw(probe + Math.PI / 2), normYaw(probe - Math.PI / 2)];
    cands.sort((x, y) => {
      const dx = toTx * (Math.sin(y) - Math.sin(x)) + toTz * (Math.cos(y) - Math.cos(x));
      if (Math.abs(dx) > 1e-9) return dx > 0 ? 1 : -1;
      return yawDiff(x, mob.yaw) - yawDiff(y, mob.yaw);
    });
    axis = latchTouchWall(mob, dt, probe, null, rand, { forcedAxis: cands[0], skipDraw: true });
  }
  if (axis == null) return false;
  mob.lane = { axis, entry: oppositeYaw(axis), lockX: -1, lockZ: -1 };
  mob.stuckT = 0;
  if (mob.followLine) {
    mob.followLine.claimKey = c.passageKey;
    // Guided slide: the upkeep preserves the entry commit while this key
    // matches, and followExit steers hole-ward with the coords below.
    mob.followLine.guideKey = c.passageKey;
    mob.followLine.guideTx = c.target.x;
    mob.followLine.guideTz = c.target.z;
    // Gentle glue like passage exits: converge onto the line instead of
    // yanking — the ride still aligns (forward stride is full), only the
    // sideways jump disappears.
    mob.followLine.gentle = true;
    mob.followLine.fresh = GENTLE_FRESH_TICKS;
  }
  return true;
}

// Pending guided erect for an entry commit still riding its touch line:
// the nose meets the wall toward the hole, so erect the hole-ward touch
// now instead of dropping to a free commit that pivots toward the mouth
// first (the dip). Runs in the servo tick (roamStep never runs laned).
// True once per episode (guided flag); the ride owns the slide after.
export function tryGuidedErect(mob, dt, supported, floating, rand = Math.random) {
  const c = mob.roam;
  if (!c?.entry || c.guided) return false;
  if (!mob.lane || mob.followLine?.guideKey !== c.passageKey) return false;
  const yawTo = Math.atan2(c.target.x - mob.pos.x, c.target.z - mob.pos.z);
  const probe = snapCardinal(yawTo);
  const [px, pz] = dirVec(probe);
  const aheadX = mob.pos.x + px * PROBE_DIST, aheadZ = mob.pos.z + pz * PROBE_DIST;
  const fitBody = makeStepOk(mob, supported, floating, 0, probe, 0);
  if (fitBody(aheadX, aheadZ) && descendOk(mob, aheadX, aheadZ)) return false;
  if (!entryStallLatch(mob, dt, supported, floating, rand)) return false;
  c.guided = true;
  return true;
}

// Decision + stepping when the servo owns nothing. Returns handled.
// `latched` keeps the commit as it is: the caller owns the target (the
// navigation planner re-publishes it every tick), so the decide branch
// is skipped and the commit is never re-drawn or expired.
export function roamStep(mob, dt, supported, floating, rand = Math.random, pickTarget, blocked = null, forceHeading = null, turnGate = null, latched = false) {
  if (mob.lane) return false;
  const r = mob.roam;
  updateStepVia(mob);
  if (!latched) {
    const broken = r && r.mode && mob.target !== r.tgt;
    // A step commit arrives by proximity AND level: reaching the landing
    // cell's XZ while still standing on the takeoff lip is not an arrival
    // (the mob would chain mid-air off a scan from the wrong level).
    // A corner commit lands on its landing: it arrives when it stands on
    // the landing cell at the landing level (the crossing point is behind
    // it by then).
    const near = r && (r.land
      ? Math.hypot(r.land.x - mob.pos.x, r.land.z - mob.pos.z) < ARRIVE_D + 0.35
      : Math.hypot(r.target.x - mob.pos.x, r.target.z - mob.pos.z) < ARRIVE_D);
    // A two-phase violet's approach leg never arrives here: entryTick
    // owns the handoff and only flips onto the slot once centered and
    // facing it — a plain arrival here would decide the commit away
    // mid-approach on the same tick entryTick holds it.
    const arrived = r && r.mode === "commit" && mob.target && near && !(r.entry === true && r.slotPend != null) &&
      (!isStepCommit(mob) || commitStanceCellY(mob) === (r.stepY ?? commitStanceCellY(mob)));
    const expired = r && r.mode && mob.wanderT <= 0;
    // Entry commits never time out into a decide (that U-turns a committed
    // mob): arrival or the ENTRY_TIMEOUT backstop in entryTick closes them.
    const timedOut = r && r.mode && !r.entry && (r.t ?? 0) > (r.span ?? SPAN_MAX);
    let chained = false;
    if (isStepCommit(mob) && arrived && (supported || floating)) {
      // Step landing in datum cells: arrived means standing on the landing
      // stance (dry tread or float cell), wet or dry alike — chain onto the
      // next drop/rise within ±90° or hand back to roam. No ballistic
      // special: mid-air stance never equals the landing cell, so falls and
      // pops keep flying their locked line until touchdown.
      if (chainStepCommit(mob)) chained = true;
      else { mob.roam = null; mob.target = null; mob._hopConsumedT = 6; }
    }
    if (!chained && (!r || !r.mode || broken || arrived || expired || timedOut || !mob.target)) {
      decide(mob, dt, supported, floating, rand, pickTarget, blocked);
      if (!mob.roam?.mode) return false;
    }
  }
  // Commit step toward the latched target. Entry commits drive straight at
  // the claimed slot — no lateral pull toward the travel line (a 2-wide
  // walks through, never rabats). An entry whose straight push wedges
  // (aligned but blocked past ENTRY_STALL_T) touches the blocking wall and
  // follows it toward the hole with the existing ride machinery; when no
  // wall is latchable at all it detours via the mouth's approach cell
  // (still violet, still hole-ward — a frontal push from the approach clips
  // no corner) instead of grinding in place; only a wedged detour gives up
  // (the commit closes with a re-draw cooldown). Same rate-limited drive
  // throughout, so every turn reads natural. Arrival still reads against
  // the mouth centre itself.
  const c = mob.roam;
  if (!c || !c.mode) return false;
  // Passing grace for the commit stride: a roam that inherited a 1-wide
  // sidestep walks out through the same wall graze the rail ran (the
  // offset decays separately once the meeting is over). A body parked
  // inside the graze band keeps graze rights until it walks clear (an
  // unshrunk overlap with a free shrunk pose reads as graze, never as a
  // wall — without this a stale sidestep parks the body where no strict
  // step can ever leave). Unoffset bodies outside the band read exact, as
  // before.
  const inGrazeBand = aabbIntersectsSolid(mob.pos.x, mob.pos.y, mob.pos.z, mob.hw, mob.h) &&
    !aabbIntersectsSolid(mob.pos.x, mob.pos.y, mob.pos.z, Math.max(0.05, mob.hw - WALL_ALLOW), mob.h);
  const shrink = (mob._passT ?? 0) > 0 || (mob._passSettle ?? 0) > 0 ||
    onewidePeers(mob).length || (mob._lineOff ?? 0) !== 0 || inGrazeBand ? WALL_ALLOW : 0;
  // Datum refusal flag for this tick's drive (set by groundStepOk when
  // the base gate would allow a step the datum clause refuses).
  const groundHit = { refused: false };
  const makeCommit = () => {
    // The step commit drives with the soft nose: a staircase is walked
    // around a newel post, and a snout that grazes it must not stall the
    // flight (stairs.js). A latched plan (the green path) drives the same
    // way. A violet commit forgives a SOFT_NOSE_GRACE snout overlap: the
    // approach and the slot push walk through a jamb shave instead of
    // grinding to a halt on it — the body stays exact, so this never
    // squeezes through anything the body cannot fit. Every other commit
    // keeps the exact nose.
    // A corner crossing additionally passes over the void it steps off
    // into: that void is the way down, not a wall.
    // A planned stair segment (diag) drives in edge mode for its whole
    // run: the void corner between corner-touching treads is the way
    // down, not a wall — without it the stride gate refuses the exact
    // corner point tread-to-tread and the body stalls there until the
    // replan net fires (the bottom-block stutter). The landing fit
    // (scan/planner) already validated every tread ahead.
    const edge = c.diag === true
      || (c.via != null && mob.pos.y >= c.viaY - VIA_LEAVE_DROP);
    const base = makeStepOk(mob, supported, floating, mob.nose.along, mob.yaw, 0, shrink,
      isStepCommit(mob) || latched === true, edge, c.entry === true ? Math.max(SOFT_NOSE_GRACE, lipGraze(mob)) : null);
    const inner0 = blocked ? (nx, nz) => base(nx, nz) && !blocked(nx, nz) : base;
    // Seam-point lock (onewide.js): an ordinary commit never
    // re-crosses a corner point it just crossed within the episode
    // radius — pads touching at a corner would otherwise ping-pong
    // the mob across the seam (and up/down its faces) in a loop.
    // Step/nav/planned crossings are exempt: they own their routes.
    const inner = (isStepCommit(mob) || latched === true) ? inner0 : (nx, nz) => {
      const fx = Math.floor(mob.pos.x), fz = Math.floor(mob.pos.z);
      const dx = Math.floor(nx) - fx, dz = Math.floor(nz) - fz;
      if (dx && dz && isOnewideSeamEdge(mob, fx, fz, dx, dz)) {
        const pt = seamPoint(fx, fz, dx, dz);
        if (seamLocked(mob, pt.x, pt.z)) return false;
      }
      return inner0(nx, nz);
    };
    // Ground gate (ordinary commits only — arbiter commitOwnsLevel owns
    // the list): the footprint stays datum-flat, so the mob turns before
    // a lip instead of straddling it. A refusal aborts the commit the
    // same tick below (decide re-aims on ground-validated targets), and
    // a mob already off-datum walks out freely (separating gate).
    if (floating || commitOwnsLevel(mob, latched)) return inner;
    groundHit.refused = false;
    return groundStepOk(mob, inner, () => { groundHit.refused = true; });
  };
  // Detour arrival: reached the approach cell — drop the waypoint and push
  // frontal (re-armed, so a stall re-approaches from the new spot if still
  // wedged, else gives up with a cooldown).
  if (c.entry && c.axis != null && c.detour) {
    const [fax, faz] = dirVec(c.axis);
    if (Math.hypot(c.target.x - fax - mob.pos.x, c.target.z - faz - mob.pos.z) < ARRIVE_D) {
      c.detour = false; c.align = false; c.stallT = 0; c.latchTried = false;
    }
  }
  let yawGoal;
  if (c.detour) {
    const [fax, faz] = dirVec(c.axis);
    yawGoal = Math.atan2(c.target.x - fax - mob.pos.x, c.target.z - faz - mob.pos.z);
  } else if (mob._dockFace != null && ((isStepCommit(mob) && c.stepSign === 1) || mob.nav != null)) {
    // Dock alignment wait (mover): face the hop's axis while the
    // install gate waits on alignment — the flight-line aim below
    // would hold the yaw a few degrees off the axis forever.
    yawGoal = mob._dockFace;
  } else if (forceHeading != null && !c.smooth && !c.entry && !c.escape && !driveLockedStair(mob) && !(mob._turnAway > 0)) {
    // Group-plan override (forecast.js): the latched evasion heading wins
    // over the point re-aim for the tick. Entries never steer (slow-only):
    // a violet walks straight at its slot whatever the crowd does, the
    // hold/abort flags below owning the only exits. Smooth crossings ignore
    // it too (locked lines stay locked even in a crowd). A step commit ignores
    // it as well (the drop owns the axis — the mob walks the stairs, nobody
    // yanks it off them). An active turn-away
    // maneuver ignores it instead: the validated away heading owns the
    // tick, or the planner would yank the mob straight back into the peer
    // the maneuver is leaving.
    yawGoal = forceHeading;
  } else if ((c.diag === true && c.heading != null)
    || (isStepCommit(mob) && c.stepSign === 1 && c.stepYaw != null)) {
    // A planned stair segment — and a yellow step climb — drives pure
    // pursuit on its edge axis (stairAimYaw): the locked heading alone
    // walks parallel forever from an off-axis landing and drifts into
    // the flank wall, the bearing to the centre swings left/right as
    // it is approached — the aim point on the shared flight line does
    // neither. The yellow climb used the live bearing: pressed at a
    // diagonal riser it pivots with the bearing, grinds the corner
    // cell, and the stall release abandons a hop the dock could fly.
    yawGoal = stairAimYaw(mob, c.diag === true ? c.heading : c.stepYaw, c.target);
  } else {
    yawGoal = Math.atan2(c.target.x - mob.pos.x, c.target.z - mob.pos.z);
  }
  // Outer-corner diagonal pass (lane-less free strides only): a
  // nose-blocked diagonal past a wall tip threads the tip instead of
  // deflecting along the wall or stair-stepping into the jamb. Precision
  // commits (entries violet or smooth, steps, soaks) and forced plan
  // headings keep their own lines.
  let cornerCut = false;
  let makeCutStep = null;
  if (!c.entry && !driveLockedStair(mob) && !c.soak && forceHeading == null) {
    const stride = Math.max(1e-4, (mob.speed ?? 1) * dt);
    const peerOk = blocked ? (nx, nz) => !blocked(nx, nz) : null;
    if (outerCornerPass(mob, yawGoal, supported, floating, stride, peerOk, shrink)) {
      cornerCut = true;
      if (typeof globalThis !== "undefined") globalThis.__cutHits = (globalThis.__cutHits ?? 0) + 1;
      // Soft drive gate for the pass: same shape as the commit gate but
      // facing the diagonal with the soft nose, so the validated graze
      // actually walks instead of being vetoed by the exact snout.
      makeCutStep = () => {
        const base = makeStepOk(mob, supported, floating, mob.nose.along, yawGoal, 0, shrink, true, false);
        return blocked ? (nx, nz) => base(nx, nz) && !blocked(nx, nz) : base;
      };
    }
  }
  // A violet walks straight at its slot in every phase (approach, stall,
  // detour): no lateral deflection ever — a wedge holds facing and accrues
  // the stall (axial re-approach, then give-up) instead of sliding along
  // the jamb. A stair-owned segment never deflects — a step commit or a
  // plan's stair diagonal/crossing (driveLockedStair): the staircase owns
  // the segment (stairs.js). A soak dwell pin never deflects either: it
  // faces the block dead-on and the blocked step clamps, so the mob stops instead of
  // sliding along it. A nav commit inside the step-up dock never
  // deflects either (_climbDock, set by the mover): slideDeflect probes
  // the forced dock heading, refuses it at the riser, and re-aims along
  // the free axis — flipping the pivot bearing every tick so the mob
  // can never turn head-on for the hop.
  if (!cornerCut && !c.entry && !driveLockedStair(mob) && !c.soak
    && !(mob._climbDock && c.nav === true)) {
    yawGoal = slideDeflect(mob, dt, yawGoal, supported, floating);
  }
  // Startle turn: a turn-away maneuver snaps at quintuple rate — a
  // nose-to-nose about-face can never unwind while every partial yaw is
  // refused, so the escape would pirouette in place until the span runs
  // out. The peer gate itself carries a small give while maneuvering (see
  // makeTurnGate): bounded deepening unfreezes broad-snount deadlocks
  // without ever freeing a real sweep-through. Strides stay fully gated
  // either way. Bounded (one maneuver span), rare (peer grinds only).
  // Pigs startle-turn fast; a snap reads as startled, not as skating.
  const maneuver = mob._turnAway > 0;
  const yawBefore = mob.yaw;
  // Diagonal steps drive straight oblique (vector, never stair-stepping
  // around the corner); everything else keeps the axis-separated clamp.
  // A plan's stair diagonal drives obliquely too: the body crosses the
  // corner on the diagonal, and an axis-separated move would put its core
  // over the void corner and stall there. An outer-corner pass drives its
  // validated diagonal the same way.
  const diagonal = ((isStepCommit(mob) || c.diag === true) &&
    Math.abs(mob.target.x - mob.pos.x) > 0.3 && Math.abs(mob.target.z - mob.pos.z) > 0.3) ||
    cornerCut;
  // A diagonal step drives straight oblique (never stair-stepping around a
  // corner) — but a solid corner can block that vector while one axis
  // still walks: the mob then slides along the free axis instead of
  // grinding (the staircase corner it rounds is exactly that case).
  const move = diagonal
    ? (m, nx, nz, ok) => { if (moveVector(m, nx, nz, ok) === 0) moveClamped(m, nx, nz, ok); }
    : moveClamped;
  // Free strides (roam, plan, escape, detour, planner sidesteps) walk the
  // continuous turn curve: no halt mid-motion for a turn. Precision commits
  // keep the legacy gate (entries into mouths, staircases, locked
  // crossings, soak pins, holds, the startle snap).
  const curve = !c.entry && !driveLockedStair(mob) && !c.smooth && !c.soak && !c.hold && !maneuver;
  // Align-then-push: a violet slot push pivots in place until it faces the
  // slot (within ALIGN_T) before taking a step — turning while walking
  // sweeps the long nose through the jambs beside the hole, while the
  // pivot itself is contact-free (rotation is never vetoed) and happens
  // out of nose reach at the approach. Set on handoff when the push needs
  // a turn, cleared by any re-target or when the push lines up.
  let err, dist;
  if (c.align === true) {
    // Align-then-push pivot: turn in place (never translate) until the
    // slot bearing holds within ALIGN_T. The gated turn halves down
    // against a peer veto exactly like the drive's turn below, so the
    // pivot never sweeps the nose through a pen mate; aligning turns
    // never accrue the stall (turning is not stuck).
    mob.yawTarget = yawGoal;
    const range = TURN_RATE * dt;
    const want = normYaw(mob.yawTarget - mob.yaw);
    let step = Math.max(-range, Math.min(range, want));
    if (step !== 0 && turnGate) {
      let guard = 0;
      while (guard++ < 10 && !turnGate(normYaw(mob.yaw + step))) {
        step /= 2;
        if (Math.abs(step) <= 1e-9) { step = 0; break; }
      }
    }
    mob.yaw += step;
    err = Math.abs(normYaw(mob.yawTarget - mob.yaw));
    dist = 0;
    c.stallT = 0; c.latchTried = false;
    if (err <= ALIGN_T) c.align = false;
  } else {
    ({ err, dist } = driveToward(mob, dt, yawGoal, cornerCut ? makeCutStep : makeCommit, move,
      { turnOk: turnGate, rate: maneuver ? TURN_RATE * 5 : undefined, curve }));
  }
  // A locked nav stair DESCENT still swinging round to its heading
  // (a dead-end reversal pivots a full half-turn on one pad, and the
  // align branch above holds translation until aligned) must not
  // freeze for the whole pivot: no hop waits on a descent, so stride
  // vectorially toward the march point while the yaw catches up —
  // poses stay gated by the same commit predicate.
  if (dist <= 1e-9 && err > ALIGN_T && c.nav === true && driveLockedStair(mob)
    && c.landY != null && c.viaY != null && c.landY < c.viaY && c.target) {
    const dx = c.target.x - mob.pos.x, dz = c.target.z - mob.pos.z;
    const dl = Math.hypot(dx, dz);
    if (dl > 1e-6) {
      const stride = (mob.speed ?? 1) * dt;
      const bx = mob.pos.x, bz = mob.pos.z;
      move(mob, bx + (dx / dl) * stride, bz + (dz / dl) * stride, makeCommit());
      dist = Math.hypot(mob.pos.x - bx, mob.pos.z - bz);
    }
  }
  // Datum refusal release: an ordinary commit faced the lip and every
  // stride was refused by the datum gate (not by a peer or a wall) — the
  // descent is refused, so the commit ends NOW and decide re-aims on a
  // ground-validated heading next tick. No stall timer ever owns a lip:
  // the mob turns before the edge (footprint gate) or, when already
  // straddling, walks out (separating gate). The refusal is registered
  // as a failed ledge encounter (stairs.js) so repeated returns escalate.
  if (!commitOwnsLevel(mob, latched) && groundHit.refused &&
      dist <= 1e-9 && err < SPIN) {
    noteLedgeFailure(mob);
    mob.roam = null;
    mob.stuckT = 0;
    return true;
  }
  // Step stall release: faced but going nowhere means the drop is blocked
  // (a peer parked on the tread) — drop the commit so decide re-aims
  // (a fresh take may re-commit once the tread clears). Turning in place
  // never counts: err excludes the spin, and an actively turning yaw
  // (a 90° flight turn spent aligning for the hop) pauses the clock.
  if (isStepCommit(mob)) {
    const turning = Math.abs(normYaw(mob.yaw - yawBefore)) > 1e-9;
    const stalled = !turning && dist <= (mob.speed ?? 0) * dt * 0.5 && err < SPIN;
    c.stallT = stalled ? (c.stallT ?? 0) + dt : 0;
    if ((c.stallT ?? 0) > STEP_STALL_T) { mob.roam = null; return true; }
  }
  // Anti-orbit guard: a lane-less open commit that rotates past ~1.6 turns
  // without arriving is lost (sidewalk-dance with a peer, orbit around a
  // pushed-off line) — drop it so decide re-aims fresh instead of grinding
  // out the pirouette. Entries exempt (their stall latch owns wedges).
  // Step commits exempt (a spiral turns continuously while chaining —
  // the stall release above, not the orbit guard, owns wedges).
  if (!c.entry && !isStepCommit(mob)) {
    c.rot = (c.rot ?? 0) + Math.abs(normYaw(mob.yaw - yawBefore));
    if (c.rot > 5.0) { mob.roam = null; return true; }
  }
  if (c.entry && c.axis != null) {
    // Spin-in-place ticks are turning, not stuck: only a gated-aligned
    // refusal accrues the stall. A stall within loose reach of the approach
    // belongs to entryTick (centered handoff, or handoff on a persistent
    // stall): acting here would re-approach or detour away from a dock the
    // next handoff would finish — accrue the clock for it and stand down.
    // Past the threshold anywhere else the stall re-approaches axially
    // (same commit, still violet — a frontal push from the approach
    // clips no corner and never slides laterally); when no forward approach
    // walks the commit detours once, and a stall past that gives up instead —
    // the commit is unworkable, entryTick closes it with a cooldown.
    if (dist > 1e-6 || err >= SPIN) { c.stallT = 0; c.latchTried = false; }
    else c.stallT = (c.stallT ?? 0) + dt;
    if (c.slotPend != null && Math.hypot(c.target.x - mob.pos.x, c.target.z - mob.pos.z) < ARRIVE_D) {
      c.t = (c.t ?? 0) + dt;
      return true;
    }
    if (!c.latchTried && (c.stallT ?? 0) > ENTRY_STALL_T) {
      c.latchTried = true;
      if (axialReapproach(mob, supported, floating)) {
        c.t = (c.t ?? 0) + dt;
        return true;
      }
      // One detour per slot (keyed like the re-approach above): the arrival
      // re-arms the steering below, so without the memory a stall past a
      // cleared detour would detour again — pacing approach and wedge with
      // a full turn per cycle until the timeout instead of giving up.
      const slot = c.slotPend ?? c.target;
      const slotKey = slot != null ? Math.floor(slot.x) + "," + Math.floor(slot.z) : null;
      if (!c.detour && c.detoured !== slotKey) {
        c.detour = true; c.detoured = slotKey; c.align = false; c.stallT = 0; c.latchTried = false;
      } else {
        c.giveUp = true;
      }
    }
  }
  c.t = (c.t ?? 0) + dt;
  return true;
}

// Same-heading run budget: chained commits within RUN_ALIGN of the
// previous one accumulate their spans; past RUN_MAX the next commit turns
// for real instead of chaining straight forever in the open. One rule
// (cumulative time) subsumes count- and time-based caps alike.
export const RUN_ALIGN = Math.PI / 6;
export const RUN_MAX = 8;

function latchCommit(mob, heading, target, rand = Math.random, prev = null) {
  // A continuing run accrues the previous span; anything else (arrival,
  // break, release, forced turn) restarts the budget.
  let runT = 0;
  if (prev && prev.heading != null && yawDiff(heading, prev.heading) < RUN_ALIGN) {
    runT = (prev.runT ?? 0) + (prev.t ?? 0);
  }
  mob.target = target;
  mob.wanderT = NO_EXPIRY;
  mob.roam = { mode: "commit", heading, target, tgt: target, t: 0, span: roamSpan(rand), runT };
}

// Wall-ride budget exit: leave the wall in the roomiest of 45° or 90°
// away from the travel heading — never straight along it (rides only ever
// leave on the budget). Null when both headings are boxed
// in under a metre: the caller keeps riding and retries later.
// The wall sits toward axis−rel·π/2 (rel = +1 wall left of travel), so
// away is the +rel side. Ties keep the 45° (first max wins).
export function wallQuitHeading(mob, supported, floating) {
  const axis = mob.lane ? mob.lane.axis : snapCardinal(mob.yaw);
  const away = mob.followLine?.rel ?? 1;
  const cands = [normYaw(axis + away * Math.PI / 4), normYaw(axis + away * Math.PI / 2)];
  let best = null, bestD = 1.0;
  for (const h of cands) {
    const dx = Math.sin(h), dz = Math.cos(h);
    const blockedAt = (x, z) => !bodyFits(mob, supported, floating, h, x, z);
    const d = rayDist(mob.pos.x, mob.pos.z, dx, dz, blockedAt, 6.0, 0.1);
    if (d > bestD) { best = h; bestD = d; }
  }
  return best;
}

// Commit the budget exit to roam: drop lane + line, hold the next latch
// off, and install an open commit on the heading (same shape as decide).
// A visible drop/jump may preempt the open commit (the wall exit is a
// free-to-choose moment).
export function wallQuitCommit(mob, heading, rand = Math.random, pickTarget) {
  const target = strideTarget(mob, heading, rand) ?? (pickTarget ? pickTarget(mob, rand) : null);
  // Ground first: the flight is taken only in the quit heading (or
  // when no ground target stands).
  if (offerLevelChange(mob, rand, { heading })) return true;
  if (!target) return false;
  mob.lane = null; mob.followLine = null; mob.turnHold = 0;
  mob.followCool = FOLLOW_COOL; mob.stuckT = 0; mob.servoStall = 0;
  latchCommit(mob, heading, target, rand, mob.roam);
  return true;
}

function decide(mob, dt, supported, floating, rand = Math.random, pickTarget, blocked = null) {
  const prev = mob.roam;
  mob.roam = null;
  // Ground first: the open heading is chosen below; a staircase is
  // taken only when it lies in that heading (or when no ground
  // heading stands). Entry commits are excluded (the entry machinery
  // owns mouths, never the step).
  const yaw = snapCardinal(mob.yaw);
  // Peer-aware winds (optional): veto headings whose ray runs into another
  // body, so the commit routes around the scrum instead of aiming through
  // it. Sampled every metre out to the stride range with the comfort
  // margin — passing near peers stays legal, only blocked winds are
  // vetoed. Pure reads, no rand draws: null keeps solo replays
  // bit-identical.
  const blockedDir = blocked ? (h) => {
    for (const d of [1.0, 2.0, 3.0]) {
      if (blocked(mob.pos.x + Math.sin(h) * d, mob.pos.z + Math.cos(h) * d)) return true;
    }
    return false;
  } : null;
  // Open commit: current raw heading first (continuity bias, oblique
  // included), then the shuffled 8-wind — first with 3+ blocks free wins.
  // Walls never latch here: contact alone (frontal or flank graze) enters
  // wall-following through the servo, so open roam stays open.
  // Past the run budget the commit turns for real (near-prev winds excluded)
  // instead of chaining straight.
  // Cooled-mouth veto (only while a per-mouth cooldown runs, so idle streams
  // stay bit-identical): winds and targets running back into the mouth just
  // left are skipped — the mob waits the cooldown out instead of ping-ponging
  // straight back in (plain roam would otherwise bypass the entry-draw gate).
  // Gated on being outside the mouth geometry: the way out always crosses the
  // mouth center, so vetoing from inside would trap the exit walk itself.
  const cooled = (mob.entryCoolT ?? 0) > 0 && mob.entryCoolKey != null &&
    !insideCooledMouth(makeCellFree(mob), makeCellSolid(mob), mob.dim ?? "over",
      Math.floor(mob.pos.x), Math.floor(mob.pos.z), mob.entryCoolKey);
  const vetoDir = cooled ? (h) => mobHeadsToCooledMouth(
    mob, mob.pos.x + Math.sin(h) * 2.5, mob.pos.z + Math.cos(h) * 2.5) : null;
  const dirGate = (blockedDir || vetoDir) ? (h) =>
    (blockedDir ? blockedDir(h) : false) || (vetoDir ? vetoDir(h) : false) : blockedDir;
  const cands = [mob.yaw, ...shuffled(
    WINDS8.filter((dd) => yawDiff(dd, mob.yaw) > 1e-6), rand)];
  const heading = openHeading(mob, supported, floating, cands, rand, dirGate);
  if (heading == null) {
    // No ground heading stands: a flight in the facing cone is the
    // only walkable offer left.
    if (!prev?.entry) offerLevelChange(mob, rand, { heading: mob.yaw });
    return;
  }
  // Staircase in the chosen heading: clear flights are taken without
  // a draw, oblique ones draw once per approach episode. Past the
  // run budget the commit turns for real instead (below), so no
  // offer stands against the turn.
  const runOut = prev?.heading != null && yawDiff(heading, prev.heading) < RUN_ALIGN &&
    (prev.runT ?? 0) + (prev.t ?? 0) >= RUN_MAX;
  if (!runOut && !prev?.entry && offerLevelChange(mob, rand, { heading })) return;
  if (prev?.heading != null && yawDiff(heading, prev.heading) < RUN_ALIGN &&
      (prev.runT ?? 0) + (prev.t ?? 0) >= RUN_MAX) {
    const turned = openHeading(mob, supported, floating, shuffled(
      WINDS8.filter((dd) => yawDiff(dd, prev.heading) > RUN_ALIGN), rand), rand, dirGate);
    if (turned != null) {
      const turnTarget = strideTarget(mob, turned, rand) ?? pickTarget(mob, rand);
      if (turnTarget) {
        if (cooled && mobHeadsToCooledMouth(mob, turnTarget.x, turnTarget.z)) return;
        latchCommit(mob, turned, turnTarget, rand); return;
      }
    }
  }
  const full = strideTarget(mob, heading, rand) ?? pickTarget(mob, rand);
  const short = full ? null : shortStride(mob, supported, floating, heading, blocked);
  const target = full ?? short?.target;
  if (!target) return;
  if (cooled && mobHeadsToCooledMouth(mob, target.x, target.z)) return;
  latchCommit(mob, short ? short.heading : heading, target, rand, prev);
}

// Short-stride fallback: no 4-10 m stride walks from here (a maze corner,
// a crowded trough nook, a pond corner) — commit the longest walkable run
// instead of standing with no commit forever (nothing else would drive the
// mob: the fallback chase needs a target). Body and nose are probed at
// each heading (the commit drive uses the nose too, so the run is
// reachable), the chosen open heading first, then the facing and the
// 8 winds; peers cut a run where the step gate would refuse. Deterministic,
// no rand draw.
export const SHORT_MIN = 0.5;
const SHORT_MAX = 3.0;
function shortStride(mob, supported, floating, first, blocked = null) {
  let best = null, bestD = SHORT_MIN;
  for (const h of [first, mob.yaw, ...WINDS8]) {
    if (h == null) continue;
    // Ground-validated run: the base step gate plus the datum-flat
    // footprint (the same rule the commit drive enforces), so a short
    // stride never aims across a lip the drive would refuse at the
    // edge. One scoped exception: a NON-RAIL pose already off-datum
    // (footprint straddling a rim — void or lower tread past the edge,
    // the usual pose at a micro-platform rim) walks out on the base
    // gate alone until the first datum-flat sample, then the datum
    // clause re-engages — with the clause applied literally every run
    // measures zero from such a pose and the mob freezes at the edge
    // with no commit ever installed. Rail members (a live trench
    // cell, closed or open) keep the strict clause from the first
    // sample: their runs never cross a lip (terrace stress).
    const base = makeStepOk(mob, supported, floating, mob.nose.along, h);
    const walkOut = !floating && (!mob._onewide || mob._onewide.seamOnly);
    let flatSeen = datumFlatAt(mob, mob.pos.x, mob.pos.z);
    const ok = (x, z) => {
      if (!base(x, z)) return false;
      if (floating) return true;
      if (!walkOut) return datumFlatAt(mob, x, z);
      if (!flatSeen) {
        if (datumFlatAt(mob, x, z)) flatSeen = true;
        return true;
      }
      return datumFlatAt(mob, x, z);
    };
    const sx = Math.sin(h), sz = Math.cos(h);
    let d = rayDist(mob.pos.x, mob.pos.z, sx, sz, (x, z) => !ok(x, z), SHORT_MAX + 0.1, 0.1) - 0.1;
    if (blocked && d > 0) {
      for (let t = 0.25; t <= d + 1e-9; t += 0.25) {
        if (blocked(mob.pos.x + sx * t, mob.pos.z + sz * t)) { d = t - 0.25; break; }
      }
    }
    if (d > bestD + 1e-6) { best = h; bestD = d; }
  }
  if (best == null) return null;
  return { heading: best, target: { x: mob.pos.x + Math.sin(best) * bestD, z: mob.pos.z + Math.cos(best) * bestD } };
}
