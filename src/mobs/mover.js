// Farm-mob kinematics: the 1-wide corridor servo, stepping, falling, and
// separation. Three-free and headless-testable: positions are plain
// {x, y, z} writes, visuals are guarded behind `mob.root` (null headless).
// Shared step physics live in step.js (R0), the directional policy and
// the gap scan in corridor.js; farm.js owns the meshes, spawning,
// and lifecycle. Headless rigs drive this module on live voxels.
import { SEP_GAP, CROSS_BUDGET, PASS_OFF, PASS_BUDGET, WALL_ALLOW, worstPairPenAt, peerYOverlap, probeYOverlap } from "./collide.js";
import { dampFloatEntryVelY } from "../core/floatability.js";
import { mobXZLimit } from "../world/level.js";
import { progressTick, holdProgress, unstick } from "./unstick.js";
import {
  onewidePoseOk, onewideSide, onewideSense, onewidePeers, isOnewidePeer, onewideMeeting,
  onewideCrossingPeer, onewideOwns, onewideGhost, onewideRailAxis, onewideMeetingLive,
  seamPoint, seamLocked, lockSeamPoint,
} from "./onewide.js";
import { FARM_WALK_DIVISOR } from "./livestock.js";
import {
  PROBE_DIST, normYaw, yawDiff, stepVec, cellCenter, oppositeWind, snapCardinal, snapWind8, snap8,
  CARDINALS, WINDS8, classifyExits, updateLane, junctionOptions, laneTunneled, segmentTunneled, isTwoWideMouth, mouthKey,
  ENTRY_COOL_T, LEAVE_FRESH_T, mobHeadsToCooledMouth, insideCooledMouth,
} from "./corridor.js";
import { entryTick, passageTick, ENTRY_DOCK_R } from "./entry.js";
import { rankOf, passageCommit, holdsProgress, commitOwnsLevel } from "./arbiter.js";
import { mobStream } from "./rng.js";
export { separateFarmMobs, sepSpotFree, worstPairPen, PUSH_T, PUSH_CAP } from "./separation.js";
export { passingActive, passSlideActive } from "./separation.js";
import { passingActive, passSlideActive, sweepingOffLane } from "./separation.js";
import { launchMobBlast, tickBlastFlight } from "./blastflight.js";
export { launchMobBlast, BLAST_FLIGHT_TIMEOUT, BLAST_SUBSTEP } from "./blastflight.js";
import { mobCanFloat } from "./registry.js";
import { targetKind } from "./targets.js";
import { SOAK_HURRY, soakHurrying } from "./soak.js";
import { STAR_SPIN, starRidePin, starRevolve } from "../world/dress.js";
import { navTick, navShadow, navCommit, navPlanAllows, navPathDistance, navCellOnPath, NAV_BAND, NAV_PLAN_DOT, navUnstick, plannedFallLanding, navAheadCell, navEntryCell, navGoalPoint, navCurrentCell } from "./nav.js";
import { offerLevelChange, isStepCommit, installStepCommit, stepBeforeTakeoff, driveLockedStair, updateStepVia, tickLedgeExposure, tryEscapeStep, clearStepTrail, lipFlight, cornerCycleBlocked, scanStepAll, STEP_ENCOUNTER_TURN } from "./stairs.js";
import { queryMobGrid, buildMobGrid } from "./grid.js";
import {
  aabbIntersectsSolid, noseHitsSolid, noseOverDrop, hasSupport,
  liquidSurface, footingOk, footingOkAt, groundBelow, headroomOk,
  makeCellFree, makeCellSolid, makeStepOk, descendOk, turnTo,
  moveClamped, moveVector, driveToward, dropLane, stepVertical,
  mobFloatDrive, shoreExitTarget, shoreHopFromCell, stepShoreHop, frontPointDist, frontReachOf, PRESSED_FRONT_EPS, rigidGateApplies, floatLevelAt, floatEntryOkAt, waterSurfaceTopAt, centerHeadroom, commitStanceCellY, datumCellAt, effStepUp, resolveSupport,
  SERVO_STEP, VIRTUAL_W, NO_EXPIRY, slideDeflect, segmentWalkable, groundStepOk, TURN_RATE, governStride,
  outerCornerPass, lipGraze,
} from "./step.js";
import {
  upkeepFollowLine, roamStep, roamSpan, ARRIVE_D, FOLLOW_COOL, ALIGN_T, STAIR_AXIS_TOL, stairLat,
  latchTouchWall, latchFlankTouch, measureWallTake, cornerTurn,
  sameWallFace, connectedTake, tipOuterCorner, wallGone, wallQuitHeading, wallQuitCommit,
  exitMouth, tryGuidedErect, guidedDock, entryStallLatch, faceIsLiquid,
  GENTLE_RATE, GENTLE_FRESH_TICKS, INTENT_ALIGN_TOL, FOLLOW_RANGE,
} from "./roam.js";
import {
  liquidEntryProbe, liquidAimCell, liquidRideTargetY, liquidSolidAhead,
  liquidPeerCapY, liquidDriftLevelAt, liquidShouldRelease, liquidCapsAnyone,
  liquidExitClear,
  liquidOverlapAt, LIQUID_REARM_T, LIQUID_YIELD_T,
  liquidHigh, liquidRayVerdict, planLiquidExit, EXIT_AVOID_T, EXIT_AVOID_HALF, liquidLidded,
  liquidSpanAt, liquidShaftLoad, liquidShaftCapacity,
  LIQUID_TIMEOUT, liquidGrazeHeight, liquidSurfaceTopAt, liquidRideLevelFor,
} from "./liquidcolumn.js";
// Re-exports: the headless rigs read shared physics through this module.
export { aabbIntersectsSolid, segmentWalkable } from "./step.js";

// Base stride speed straight from master's pig/cow walk; the divisor slows
// it to a farm amble.
const MASTER_WALK = 4.3;
export const FARM_WALK = MASTER_WALK / FARM_WALK_DIVISOR;
// 1-wide servo tuning: tighter yaw for clean corner arcs. The servo drive
// senses with the body box + body column only (nose 0, footNose 0): the
// body (hw 0.32) is already the widest lateral part, and any forward nose
// reach rakes the inner corner of every chicane into micro-stops. Core
// footing + body box keep every drop illegal exactly as elsewhere.
// Yaw tracks the corner blend fast (tight arcs at full stride: a 90° swing
// covers ~0.4 m, inside one cell) — slowing down is never how a turn fits.
export const SERVO_TURN = 7;
// Rotate-in-place past this yaw error (U-turn starts, corner entries); below
// it forward speed scales with cos(error) for arc-while-moving fluidity.
export const SERVO_SPIN = 1.2;
// Corner swing duration: the junction blend turns entry→exit over this
// time, tracked by the fast servo yaw above so the drive never stops.
// Short enough that the swinging head clears the corner fast (less
// nose-overlap per turn), long enough that the drive never spins in
// place: at farm stride ~0.4 m of travel per swing, inside one cell.
export const BLEND_T = 0.2;
// Engagement anchor ahead offset: the point on the fresh line the
// turn-in is built around, measured along the new axis from the mob.
export const ENGAGE_ANCHOR_AHEAD = 0.4;
// Blue turn anchors are approached to this tolerance before the swing:
// the turn lands on the follow line, so no lateral slide is ever needed
// to converge (pure blues never take centerPull — see blueSlideAllowed).
export const TURN_ANCHOR_TOL = 0.06;
// Anchor approach time-box (s): an anchor the probes refuse to reach
// (a corner-touching pinch) must not hold the turn open forever — time
// converges regardless of position, so the swing starts anyway.
export const TURN_ANCHOR_TIMEOUT = 0.35;
// Anchor approach stop offset: blue anchors sit this far *behind* the
// line intersection along the old travel axis — the swing's forward
// drift lands the mob on the line instead of past it. Anchored swings
// run at the same BLEND_T as 1-wide junctions (a walked arc, never a
// pivot — a fast target would tank-turn the rear train sideways).
export const TURN_ANCHOR_BACK = 0.2;
// Fresh-turn hold: after a touch-ride turn the router holds the new lane
// this many ticks while the blend arc completes (~0.5 s ≈ 1 m of travel
// onto the new line), so it never re-decides mid-arc.
export const TURN_HOLD_TICKS = 30;
// Pushing against a wall toward an unreachable target re-picks this fast
// instead of waiting out wanderT, so a hole gets used instead of missed.
export const STUCK_T = 0.5;
// Push threshold (m): the backstop only corrects penetrations deeper
// Separation gap added to every circle-pair need. Vertical peer
// conflicts read 3D volumes (collide.js mobVolumeY/peerYOverlap) —
// a step commit's volume spans stance to landing at any Δ, so a
// violet sees a red rail exiting a lane one step up exactly as it
// sees one at its own level.
export { SEP_GAP, worstPairPenAt };
// Progress watchdog: a mob shuffling without closing on its target is
// stuck even when its feet move — slides and separation shoves reset the
// stillness clock below while the dance goes nowhere. Sample the target
// distance twice a second: two consecutive samples without meaningful
// closing escalate exactly like stillness. Suppressed while a maneuver
// flies (sidesteps legitimately open distance) and without a target.
export const PROG_T = 0.5;
export const PROG_MIN = 0.15;
export const PROG_STRIKES = 4;
// A committed detour never runs longer than this: long enough to sidestep
// one blocker — and to hold it instead of re-deciding every half second —
// but short enough that a stale heading can't drag a mob across the map.
export const DETOUR_SPAN = 1.5;
// Step-gate overlap allowance (m): a step whose worst circle-pair
// penetration stays within this brushes through instead of being refused.
// Mobs hold committed headings through shallow contact instead of
// stopping at nose range and re-picking every tick; the separation
// backstop clears the residue every tick, so nothing ever wedges.
// Picks, block detection, and pushes stay exact (see below).
export const GATE_ALLOW = 0.05;
// Crossing budget (m): how deep two bodies may overlap in passing before
// the step gate refuses like a wall — read everywhere a meeting asks "can
// we cross": the step gate, the detour probe, and the planner's cross test
// (forecast.js). Shipped at 0.15: shoulders brush past, the backstop
// clearing every residue. Turn maneuvers tolerate a small give past it
// (see TURN_GIVE) — bounded, never a walk-through.
export { CROSS_BUDGET };
export const TURN_GIVE = 0.05;
// 1-wide passing: two opposed red rails offset lane-relative just before
// contact (same rotational side each, so opposite world sides) and brush
// past at full stride, re-centering the moment the peer is behind. PASS_OFF
// (0.26) exceeds the wall-free slack (corridor half 0.5 − hw 0.32 = 0.18),
// so the offset shoulder may graze the wall up to WALL_ALLOW deep —
// accepted, never a walk-through (voxel probes only shrink by that bound,
// peer math and pits stay exact). The transient core-core overlap fits
// inside PASS_BUDGET; the drives own the meeting (the backstop skips a
// mutually passing pair — its tangential slide would push both back apart
// and read as a crawl), then clears the residue once the window drops.
export { PASS_OFF, PASS_BUDGET };
// Engage range (signed along-track): first nose touch reads ~2.1 m on
// centers, so the window must open just before that — the offset lands
// right at contact, never metres early. Hold while abreast, drop past
// −PASS_BACK (peer behind), with a budget-only tail hold below while
// circle residue (tails) still brushes.
export const PASS_HIT = 2.5;
export const PASS_BACK = 0.4;
export const PASS_SLIDE = 2.5;
export const PASS_SETTLE_T = 0.15;
export const PASS_AGE_MAX = 3.0;
export { WALL_ALLOW };
// Anticipation: a predicted meeting arms a pre-window before any yaw
// reads opposed — around corners the yaws never oppose, so geometry
// (closing courses on the same flood-connected 1-wide stretch, see
// anticipateConnected) predicts instead of the instant pose. The
// pre-window only places the body laterally (the offset ramps below);
// no budget relaxes until the window itself holds, so a false positive
// costs a sidle, never a walk-through. PRE_HIT is the crowd census
// horizon (a converging crowd blocks anticipation before anyone
// commits); ARM_HIT is deliberately short: the offset ramps fully only
// once the meeting is committed, keeping the approach choreography (and
// the junction dance) on legacy rails — an earlier arm would steer
// bodies into poses the escape machinery was never tuned for. PRE_FULL
// lands the full offset with room to spare; PRE_LAT stays wide because
// corner meetings converge far off-axis (the flood fill still gates
// through-wall pairs, and the lonely-pair census gates crowds).
export const PRE_HIT = 4.0;
export const ARM_HIT = 2.5;
export const PRE_FULL = 1.2;
export const PRE_LAT = 2.0;
export const PRE_CREEP = 0.5;
export const PASS_MIN = 0.12;
// Wall-hug offset at turns: the reachable wall stop (corridor half −
// body + voxel grace), held early through junctions instead of a
// mid-corridor hover — the meeting rounds the bend already separated.
export const PASS_HUG = 0.28;
// Maneuver turn give (m): how far past the brush budget a turn-away
// escape may sweep while unwinding nose-to-nose contact. Broad snouts
// veto every partial yaw under the strict rule, freezing the escape in
// place; this much deepening unfreezes it. Transient, backstop-cleared,
// an order below body-body overlap.
// Comfort margin (m) added to the picker's blocked check: aim with room
// to spare since bodies keep moving after the pick. The step gate itself
// stays exact — it refuses only true overlaps.
export const PICK_COMFORT = 0.3;
// Peer-grind trip (s): sustained static contact trips this fast — the
// pair-distance leash (see grindAccrue) restamps every passing brush, so
// only grinding in place counts, and a quarter second already separates
// meetings from mayhem. Past the ~0.25 s passing brushes, so brushes
// never trip even at this speed.
export const GRIND_T = 0.25;
// Peer-hold fuse (s): a quiet hold re-polls the escape this often —
// geometry shifts as the peer maneuvers, so a hold that never re-checks
// would freeze a meeting the next sidestep could have resolved.
export const HOLD_FUSE = 0.15;
// A wedged mob is freed within a tenth of a second: the lane is released
// and the mob takes another way out. The counter only accrues on an ALIGNED
// mob that does not advance (a rotation in place is not a wedge), and the
// trip stays muted while a passing window holds (the squeeze of a crossing
// is not a wedge either).
export const SERVO_STALL_T = 0.1;
// Stall-release gate, shared by the cruise and dead-end-seek guards: a held
// passing window and a U-turn yield hold their rail, and the 1-wide rule
// set frees its own (onewide.js: a jam opens the meeting in a tenth of a
// second, R8 resolves a deadlock) — releasing the lane there would drop the
// mob out of the one-cell corridor (and churn the rail on the spot).
function stallReleaseArmed(mob) {
  return mob.servoStall > SERVO_STALL_T && !passSlideActive(mob) && !mob._yieldHold && !onewideOwns(mob);
}
// Nav rise lookup: one rise edge per tick, in path order from the
// occupied cell. Sequential first (the next tread after the cell the
// mob stands on; a straight palier may span one extra cell), live
// stance (datum cell ahead of the nose) only when drifted off-path.
function occupiedPathIndex(mob) {
  const path = mob.nav?.path ?? [];
  const mcx = Math.floor(mob.pos.x), mcz = Math.floor(mob.pos.z);
  let mi = -1, best = Infinity;
  for (let i = 0; i < path.length; i++) {
    const c = path[i];
    if (c.x !== mcx || c.z !== mcz || !Number.isInteger(c.y)) continue;
    const d = Math.abs(c.y - mob.pos.y);
    if (d < best) { best = d; mi = i; }
  }
  return mi;
}
function sequentialRiseCell(mob, mi) {
  const path = mob.nav?.path ?? [];
  if (mi < 0) return null;
  const isRise = (c) => c != null && Number.isInteger(c.y)
    && c.y > path[mi].y && c.y - path[mi].y <= effStepUp(mob);
  const c1 = path[mi + 1];
  if (isRise(c1)) return c1;
  if (c1 != null && c1.y === path[mi].y) {
    const c2 = path[mi + 2];
    if (isRise(c2) && (c2.x - c1.x) === (c1.x - path[mi].x) && (c2.z - c1.z) === (c1.z - path[mi].z)) return c2;
  }
  return null;
}
// How long a dead-end seek may turn the mob in place against a rail end it
// cannot pass (sim-seconds). After that the rail is released: the seek is
// a way out, not a prison.
export const DEAD_END_STALL_T = 1.5;
// A planner heading this far off a plan commit is a bend (a dodge), not
// the line held.
const NAV_BEND_MIN = 0.2;
// Grind-episode window (s): re-grinding the same peer inside this counts
// the next episode (escalating yield); past it the slate is clean.
export const GRIND_WINDOW = 4;
// Turn-away leave: first-episode hop and repeat-episode long yield
// (distance m, span s). The long yield also doubles the latch cooldown so
// the yielder does not re-latch straight back into the same meeting.
export const LEAVE_DIST = 1.6;
export const LEAVE_SPAN = 0.5;
export const YIELD_DIST = 2.4;
export const YIELD_SPAN = 0.9;
// Prediction horizon: ~3 s at farm stride (~6 m). Long enough to
// sequence a pen crossing early, short enough that a latched roam heading
// stays roughly valid.
export const PREDICT_T = 3.0;
// Scratch buffers for grid queries (single-threaded, never reentrant:
// each call fully consumes its buffer before the next begins).

// Intended heading: the latched roam commit when there is one (2–8 s of
// known direction), else the current yaw. Peers expose the same fields,
// so both sides predict off committed intent, not just nose direction.
function intentHeading(mob) {
  return mob.roam?.mode === "commit" && mob.roam.heading != null ? mob.roam.heading : mob.yaw;
}

// Closest point of approach between two mobs on intended headings at
// current speeds: {t, miss} or null when diverging, near-static, or past
// the horizon. Pure and headless-testable (kept for the unit rigs and as
// the documented intent math; the tick no longer yields off it — speed
// only ever takes the planner's two levels, never a continuous factor).
export function predictCPA(a, b) {
  const ah = intentHeading(a), bh = intentHeading(b);
  const avx = a.speed * Math.sin(ah), avz = a.speed * Math.cos(ah);
  const bvx = (b.speed ?? a.speed) * Math.sin(bh), bvz = (b.speed ?? a.speed) * Math.cos(bh);
  const px = b.pos.x - a.pos.x, pz = b.pos.z - a.pos.z;
  const vx = bvx - avx, vz = bvz - avz;
  const vv = vx * vx + vz * vz;
  if (vv < 1e-6) return null;
  const t = -((px * vx + pz * vz) / vv);
  if (t < 0 || t > PREDICT_T) return null;
  const mx = px + vx * t, mz = pz + vz * t;
  return { t, miss: Math.hypot(mx, mz) };
}

// File-following: a peer ahead in the corridor on the same heading sets
// the pace — match its speed instead of tailgating into it, so files walk
// parallel at constant spacing instead of grinding. Only slows (never
// speeds up), lane-less only, same Y only. Asymmetric by geometry: the
// leader sees the follower behind (outside its cone) and keeps full
// stride. Deterministic, no rand stream. Internal to the tick (lane-less
// slow factor only); no external callers.
const _followNear = [];
// Whether mob paces behind o (the file-following relation): o ahead-close
// on the same heading. The paced peer is exempt from the laned peer gate
// below (pacing owns tailgating; the gate owns meetings) — except an acute
// catch-up at a slight angle (see acuteSameDir in forecast.js): the gate
// still stops the step, the planner still steers, so a follower never walks
// through its leader. The exemption stays for settled files at constant
// spacing; only the closing-angle case re-arms the gate.
const ACUTE_PACE_COS = 0.5;
function followsPace(mob, o) {
  if (o === mob || !o.alive) return false;
  // Volume overlap only: a peer directly overhead/underfoot (pass-
  // under stack) has disjoint volumes and never reads as a leader.
  if (!peerYOverlap(mob, o)) return false;
  const fx = Math.sin(mob.yaw), fz = Math.cos(mob.yaw);
  const rx = -Math.cos(mob.yaw), rz = Math.sin(mob.yaw);
  const ox = o.pos.x - mob.pos.x, oz = o.pos.z - mob.pos.z;
  const d2 = ox * ox + oz * oz;
  if (d2 > 3.0 * 3.0) return false;
  const sameDir = Math.sin(mob.yaw) * Math.sin(o.yaw) + Math.cos(mob.yaw) * Math.cos(o.yaw);
  // Pace catch-ups up to ~60° off the leader's heading; settled files
  // (≈0°) pace exactly as before.
  if (sameDir < ACUTE_PACE_COS) return false;
  if (d2 < 1e-8) {
    // Coincident same-direction pileup (no measurable ahead): the follower
    // yields instead of marching lockstep — the gap term stops it on the
    // overlap while the leader walks clear, and the wedged tangential
    // unpeel separates a mutually stalled pair. Without this the drives
    // reconverge every tick faster than the capped backstop separates.
    return true;
  }
  const d = Math.sqrt(d2);
  if ((ox * fx + oz * fz) / d < 0.9) return false;
  if (Math.abs(ox * rx + oz * rz) > mob.hw + o.hw + SEP_GAP + 0.3) return false;
  if (mob.speed <= 1e-9) return false;
  return true;
}
// Whether a live peer already rides mob's latched line overlapping the
// mob's body: a second latch there erects two rides on one body — the
// lateral slide converges both onto the same middle and the pair grinds as
// one (nose/tail discs overlap out to ~1.35 m, far past the core gap, so no
// fixed distance separates cleanly — read the circles themselves). Pure
// reads; grid optional (latches are rare, peer sets small).
export function lineClaimedByPeer(mob, peers, grid = null) {
  const vw = mob.followLine;
  if (!vw || !mob.lane) return false;
  const list = grid ? queryMobGrid(grid, mob.pos.x, mob.pos.z, 3.0, _penNear) : peers;
  for (const o of list) {
    if (o === mob || !o.alive) continue;
    if (!peerYOverlap(mob, o)) continue;
    if (o.followLine?.touch !== true || o.lane == null) continue;
    const w = worstPairPenAt(mob.pos.x, mob.pos.z, Math.sin(mob.yaw), Math.cos(mob.yaw),
      mob.hw, mob.nose, mob.tail, o, 0, 0);
    if (w != null && w.pen > 0) return true;
  }
  return false;
}
// Exported for headless units (merge rigs pin the file discipline alone).
export function followSlow(mob, peers, grid = null) {
  let slow = 1;
  const list = grid ? queryMobGrid(grid, mob.pos.x, mob.pos.z, 3.0, _followNear) : peers;
  const fx = Math.sin(mob.yaw), fz = Math.cos(mob.yaw);
  for (let k = 0; k < list.length; k++) {
    const o = list[k];
    // R6: a file follower paces its leader; only a crossing partner is exempt.
    const ow = onewideMeeting(mob, o);
    if ((ow?.active && (ow.crossing || ow.ghost)) || !followsPace(mob, o)) continue;
    // Pace the leader's real advance, not its speed field: a leader stalled
    // mid-U-turn (full stride on paper, zero underfoot) must stop its
    // gate-exempt follower — the file exemption hands tailgating to this
    // discipline alone. Falls back to the speed ratio while either advance
    // is unknown (first tick); a standing follower paces a standing leader
    // at zero (never resumes into it) and a walking one at the legacy ratio.
    const oa = o._adv, ma = mob._adv;
    const pace = (oa != null && ma != null)
      ? (ma > 1e-9 ? oa / ma : (oa > 1e-9 ? (o.speed ?? mob.speed) / mob.speed : 0))
      : (o.speed ?? mob.speed) / mob.speed;
    // Gap keeping: pacing alone tailgates into the leader and grinds at
    // contact range — ease off proportionally with live overlap (all body
    // circles, not just core distance: nose/tail discs overlap far past
    // the core gap), so files settle parallel with a gap instead of fused.
    // Smooth (no bang-bang): clear reads full pace, deep reads stop.
    const w = worstPairPenAt(mob.pos.x, mob.pos.z, fx, fz, mob.hw, mob.nose, mob.tail, o, 0, 0);
    slow = Math.min(slow, pace, w == null ? 1 : Math.max(0, 1 - w.pen / 0.3));
  }
  return Math.min(slow, 1);
}

// Max circle-pair penetration between a body posed at (x, z) with the
// given yaw-oriented circles and any live same-level peer: 0 when clear.
// One rule behind the step gate, the laned gate, and the turn gate (same
// budget, same math — only the pose and the verdict differ). extra inflates
// the core half-width (comfort margin for picks); exempt skips peers whose
// spacing another discipline owns (paced file peers, same-direction pairs).
// Pure: reads positions only.
const _penNear = [];
export function peerPenAt(mob, x, z, sx, sz, y, peers, grid = null, extra = 0, exempt = null) {
  // 3.5 m query covers the 3 m skip below (steps move cm per tick), so the
  // same peers are examined. Null grid = legacy scan.
  const list = grid ? queryMobGrid(grid, x, z, 3.5, _penNear) : peers;
  let worst = 0;
  for (const o of list) {
    if (o === mob || !o.alive) continue;
    if (!probeYOverlap(mob, y, o)) continue;
    if (exempt != null && exempt(o)) continue;
    // R9: a ghosting 1-wide partner is passed through, not collided with.
    if (onewideGhost(mob, o)) continue;
    const ox = o.pos.x - x, oz = o.pos.z - z;
    if (ox * ox + oz * oz > 3 * 3) continue;
    const w = worstPairPenAt(x, z, sx, sz, mob.hw + extra, mob.nose, mob.tail, o, 0, 0);
    if (w != null && w.pen > worst) worst = w.pen;
  }
  return worst;
}

// Core-aware twin of peerPenAt for floaters confined from above (a lid or
// a peer cap): the deepest core-core penetration and the deepest of any
// part pair over the same peers. Pinned bodies cannot rise out of a
// contact, so heads and tails may slide past each other (the squeeze,
// bounded by PASS_BUDGET like a 1-wide crossing) while cores still block —
// under the max-of-pairs reading a snout lying across a peer's neck
// deepens SOME pair whichever way it moves, and the pair froze.
const _sqParts = new Float64Array(9);
const _capOut = { over: false };

// A peer cap is a wait only while it binds: the ride held at (or within
// the rise-first margin of) the body's level. A peer floating meters above
// a body still busy at the bottom bounds nothing yet — reading it as a
// queue froze that body's stall clocks while it was wedged.
const CAP_BIND_MARGIN = 0.3;
function liquidCapBinds(mob) {
  return mob._liquidCapY != null && mob._liquidCapY <= mob.pos.y + CAP_BIND_MARGIN;
}
export function peerSqueezeAt(mob, x, z, sx, sz, y, peers, grid = null, exempt = null) {
  const list = grid ? queryMobGrid(grid, x, z, 3.5, _penNear) : peers;
  let core = 0, any = 0;
  for (const o of list) {
    if (o === mob || !o.alive) continue;
    if (!probeYOverlap(mob, y, o)) continue;
    if (exempt != null && exempt(o)) continue;
    const ox = o.pos.x - x, oz = o.pos.z - z;
    if (ox * ox + oz * oz > 3 * 3) continue;
    _sqParts.fill(0);
    const w = worstPairPenAt(x, z, sx, sz, mob.hw, mob.nose, mob.tail, o, 0, 0, _sqParts);
    if (w == null) continue;
    if (_sqParts[0] > core) core = _sqParts[0];
    if (w.pen > any) any = w.pen;
  }
  return { core, any };
}

// Squeeze verdict: a move (or turn) passes while it keeps cores within the
// crossing budget and parts within the passing budget — or improves on the
// current pose for whichever it exceeds.
function squeezeOk(cur, next) {
  if (next.core > CROSS_BUDGET && next.core > cur.core + 1e-9) return false;
  if (next.any > PASS_BUDGET && next.any > cur.any + 1e-9) return false;
  return true;
}

// Would mob m occupying (x, z) overlap any peer's body circles past the
// allowance? allow is the step-gate brush budget (GATE_ALLOW on real steps,
// 0 for exact detection); skipFollowed exempts paced file peers (their
// spacing is the follow discipline's job, not the gate's). Absolute gate:
// separating steps still read blocked past the budget — unstacking owns
// the backstop, which converges every overlap on its own (escape hatches
// here fight the planner's holds: a drive walking through contact the
// planner sequenced around re-latches holds that never drop).
export function mobBlockedAt(mob, x, z, y, peers, extra = 0, grid = null, allow = 0, skipFollowed = false) {
  const exempt = skipFollowed ? (o) => followsPace(mob, o) : null;
  // allow = 0 keeps the exact gate (any touch blocks); a brush budget only
  // ever lets shallower penetrations through.
  return peerPenAt(mob, x, z, Math.sin(mob.yaw), Math.cos(mob.yaw), y, peers, grid, extra, exempt) > allow;
}

// Separating-aware motion gate (drives only — detection above stays
// exact): a step is refused only if it lands past the budget WITHOUT
// improving on the current pose. Approaching contact reads exactly like
// before (a clear pose refuses anything past the budget); walking out of
// an overlap is always allowed. Freezing inside contact is never the
// gate's job — the stall/grind paths own true wedges — and where the
// backstop is vetoed (wall sandwiches) its tangential slide would
// otherwise fight the walk-out stride for stride. Same circles, same
// budget, same exemptions; only the verdict gains the separating
// direction. Pure: reads positions only.
export function peerStepOk(mob, nx, nz, y, peers, grid, exempt, budget) {
  const sx = Math.sin(mob.yaw), sz = Math.cos(mob.yaw);
  if (onewidePeers(mob).length) {
    if (!onewidePoseOk(mob, nx, nz, mob.yaw, true, true)) return false;
    const original = exempt;
    exempt = o => isOnewidePeer(mob, o) || original?.(o);
  }
  const cand = peerPenAt(mob, nx, nz, sx, sz, y, peers, grid, 0, exempt);
  if (cand <= budget) return true;
  const cur = peerPenAt(mob, mob.pos.x, mob.pos.z, sx, sz, y, peers, grid, 0, exempt);
  return cand <= cur + 1e-9;
}

// Turn gate factory (see tickFarmMob): poses the body at a candidate yaw
// through the same circle math as the step gate. A turn landing past the
// brush budget is refused; an already-deep pose stays free so escape turns
// and the stuck path keep working. Same-direction pairs (files, formation
// flight) are exempt — pacing and drift own their spacing — EXCEPT a turn
// that would deepen same-direction contact past the brush budget: the nose
// lever outruns the stride, so a sweep the planner never predicted must not
// grind into a file mate. Settling turns at constant spacing stay frank.
// give relaxes every refusal by that much (maneuver turns only): a
// broad-snount nose-to-nose deadlock vetoes every partial yaw under the
// strict rule, so the escape would freeze in place — bounded deepening
// unfreezes it without ever freeing a real sweep-through.
export function makeTurnGate(mob, peers, grid = null, give = 0) {
  const meetingOnly = (o) => Math.cos(normYaw(o.yaw - mob.yaw)) >= 0.5;
  return (yaw) => {
    // The crossing allowance (the relaxed overlap) belongs to the STEP:
    // the pair squeezes THROUGH each other. A turn does not get it — a turn
    // must never sweep the head deep into the peer.
    if (!onewidePoseOk(mob, mob.pos.x, mob.pos.z, yaw, true, false)) return false;
    const skipPartner = o => isOnewidePeer(mob, o);
    const skipFile = o => isOnewidePeer(mob, o) || meetingOnly(o);
    const curAll = peerPenAt(mob, mob.pos.x, mob.pos.z,
      Math.sin(mob.yaw), Math.cos(mob.yaw), mob.pos.y, peers, grid, 0, skipPartner);
    if (curAll > CROSS_BUDGET) return true;
    const nextAll = peerPenAt(mob, mob.pos.x, mob.pos.z,
      Math.sin(yaw), Math.cos(yaw), mob.pos.y, peers, grid, 0, skipPartner);
    if (nextAll > CROSS_BUDGET + give) return false;
    const cur = peerPenAt(mob, mob.pos.x, mob.pos.z,
      Math.sin(mob.yaw), Math.cos(mob.yaw), mob.pos.y, peers, grid, 0, skipFile);
    if (cur > CROSS_BUDGET) return true;
    const next = peerPenAt(mob, mob.pos.x, mob.pos.z,
      Math.sin(yaw), Math.cos(yaw), mob.pos.y, peers, grid, 0, skipFile);
    // Middle band (brush already engaged): rotate out, never in — a sweep
    // the planner never predicted (nose lever outruns the stride) must not
    // deepen contact, while clear-air turns keep the landing budget.
    if (cur > GATE_ALLOW) return next <= cur + give;
    return next <= CROSS_BUDGET + give;
  };
}

// Whether voxel walls stand within snout-sweep range in any direction:
// nose-aware occupancy at the current spot, faced around the compass —
// a wall the snout could sweep while turning in place. Near such walls
// the classic stillness path owns escalation: a progress maneuver fired
// here only rotates the snout along the rock. Open-field shuffles (peer
// scrums) read clear and escalate frank pushes.
function wallNear(mob, supported, floating) {
  for (let k = 0; k < 8; k++) {
    const yaw = (k * Math.PI) / 4;
    if (!makeStepOk(mob, supported, floating, mob.nose.along, yaw)(mob.pos.x, mob.pos.z)) return true;
  }
  return false;
}

// Whether a live peer (not a wall) blocks the nose right now: probe two
// short steps ahead along the current facing with the crossing budget (a
// brush that would pass the gate must not count as blocked). Pure: reads
// positions only.
export function mobBlocksAhead(mob, peers, grid = null) {
  const hx = Math.sin(mob.yaw), hz = Math.cos(mob.yaw);
  for (const d of [0.25, 0.5]) {
    if (mobBlockedAt(mob, mob.pos.x + hx * d, mob.pos.z + hz * d, mob.pos.y, peers, 0, grid, CROSS_BUDGET)) return true;
  }
  return false;
}

// Detour target that routes around a blocking peer: short goal-relative
// sidesteps (1–2.4 m) on the 8-wind, narrow first, each validated
// end-to-end against walls AND other mobs. Short on purpose: a detour only
// needs to clear one body width — a full 4–10 m stride would drag the mob
// metres off its line before the next decision. The first valid one wins.
// Returns {target, heading} or null (caller falls back to a plain re-pick).
export function pickDetourTarget(mob, rand, peers, grid = null) {
  if (!peers || !mob.target) return null;
  const base = snap8(Math.atan2(mob.target.x - mob.pos.x, mob.target.z - mob.pos.z));
  const blocked = (x, z) => mobBlockedAt(mob, x, z, mob.pos.y, peers, PICK_COMFORT, grid);
  const P = Math.PI;
  for (const dh of [0, P / 4, -P / 4, P / 2, -P / 2, (3 * P) / 4, -(3 * P) / 4, P]) {
    const heading = base + dh;
    const sx = Math.sin(heading), cz = Math.cos(heading);
    for (const dist of [1.0, 1.6, 2.4]) {
      const tx = mob.pos.x + sx * dist, tz = mob.pos.z + cz * dist;
      let bad = false;
      const n = Math.max(1, Math.ceil(dist / 0.5));
      for (let i = 1; i <= n; i++) {
        const f = i / n;
        if (blocked(mob.pos.x + (tx - mob.pos.x) * f, mob.pos.z + (tz - mob.pos.z) * f)) {
          bad = true;
          break;
        }
      }
      if (bad) continue;
      // Route validation on purpose: the installed detour sets mob._detour,
      // and commitOwnsLevel exempts it from the ground gate — the picker
      // and its drive read the same regime, so a validated detour line
      // is never refused mid-stride at a lip.
      if (!segmentWalkable(mob, mob.pos.x, mob.pos.z, tx, tz, false)) continue;
      // Nose-tip endpoint (see above): no doomed commits the drive
      // would refuse to finish.
      const nx = tx + sx * mob.nose.along, nz = tz + cz * mob.nose.along;
      if (aabbIntersectsSolid(nx, mob.pos.y, nz, mob.nose.r, mob.h)) continue;
      return { target: { x: tx, z: tz }, heading };
    }
  }
  return null;
}

// Stride validation (imported from step.js): destination rules plus the
// whole segment, so fences, house walls, and troughs bound targets
// emergently — no pen fork.
// True 1-wide rail (red): laned without a touch follow line. Passing below
// only ever engages these — touch rides keep their own sidestep discipline.
function isRedRail(mob) {
  return mob.lane != null && mob.followLine?.touch !== true;
}
// Meeting candidate: a live red rail whose volume overlaps the
// mob's (its body height, or the span of a step it is executing)
// and that can move.
// Every passing scan (engage, anticipate, brush-hold) filters peers
// through this one rule; mobility and course reads stay per-call.
// Pure: reads flags and positions only.
function redPeer(mob, o) {
  if (o === mob || !o.alive) return false;
  if (!peerYOverlap(mob, o)) return false;
  if (!isRedRail(o)) return false;
  return (o.speed ?? 0) > 0;
}
// In-place turn: laned with the yaw far off the lane axis and no real
// advance (dead-end seek rotation, flip in place, nose-turn expression).
// Junction blends are excluded — they advance while they swing — so this
// only reads genuine rotations sur place, whatever the ride kind. Pure:
// yaw, lane axis and last measured advance only.
function inPlaceTurn(mob) {
  if (mob.lane == null) return false;
  if (Math.abs(normYaw(mob.yaw - mob.lane.axis)) <= 0.6) return false;
  return (mob._adv ?? 1) < (mob.speed ?? 1) * SERVO_STEP * 0.3;
}
// Mid-sweep junction turn: laned, blending through the corner, yaw far
// off the exit axis. Unlike in-place turns these advance — but the nose
// still sweeps a metre-wide arc through whoever waits ahead, so waiters
// yield to them exactly like a rotation sur place (see yieldTurnPeer).
// Pure: yaw, lane axis and blend state only.
function midSweepTurn(mob) {
  if (mob.lane == null) return false;
  if (!(turnState(mob).t > 0 && turnState(mob).t < 1)) return false;
  return Math.abs(normYaw(mob.yaw - mob.lane.axis)) > 0.6;
}
// Peers a waiter yields to: in-place turners always; mid-sweep blenders
// only across corridor lines (same-line pairs — files pacing a turning
// leader, head-on straights — keep their pace/pass discipline instead of
// accordion-stopping every junction). Pure: reads lanes and yaws only.
function yieldTurnPeer(mob, o) {
  if (inPlaceTurn(o)) return true;
  if (!midSweepTurn(o)) return false;
  if (mob.lane == null || o.lane == null) return true;
  const d = yawDiff(mob.lane.axis, o.lane.axis);
  return d >= 0.3 && d <= Math.PI - 0.3;
}
// Sweep-disc hold radius (center to center): the nose sweep reaches about
// a body length, plus the waiter's own body and a margin — a waiter held
// here never constrains the rotation, so the turn always completes.
export const TURN_HOLD_R = 1.5;
// U-turn yield gate (drives only — detection stays exact): never step
// into a turning peer's sweep disc while the pair is still clean; inside
// the disc only separating moves walk (same spirit as peerStepOk). Lets
// any waiter — railed or lane-less — hold outside the rotation instead
// of stopping nose-to-brush inside it, where the turn gate would veto
// the turner forever. Junction blends count like rotations sur place
// (their nose sweeps the same arc); same-line pairs never trigger (see
// yieldTurnPeer). Once the pair brushes, the legacy machinery
// (separating gates + grind escape + stall release) owns the meeting —
// a 1.5 m exclusion zone per grinder would paralyse a scrum. The
// turner's own leave/detour paths stay ungated (departure always walks).
// Pure: reads positions only.
const _sweepNear = [];
export function sweepDiscOk(mob, nx, nz, peers, grid = null) {
  const R2 = TURN_HOLD_R * TURN_HOLD_R;
  const msx = Math.sin(mob.yaw), msz = Math.cos(mob.yaw);
  const list = grid ? queryMobGrid(grid, nx, nz, 3.5, _sweepNear) : peers;
  if (!list) return true;
  for (const o of list) {
    if (o === mob || !o.alive) continue;
    if (!peerYOverlap(mob, o)) continue;
    // A 1-wide partner is held for only while it sweeps (yaw far off its
    // lane: a U-turn or a lock-turn, advancing or not) — every other
    // partner move is the crossing itself, which never accordion-stops.
    if (onewideGhost(mob, o)) continue;
    if (isOnewidePeer(mob, o) ? !sweepingOffLane(o) : !yieldTurnPeer(mob, o)) continue;
    const w = worstPairPenAt(nx, nz, msx, msz, mob.hw, mob.nose, mob.tail, o, 0, 0);
    if (w != null && w.pen > CROSS_BUDGET) continue;
    const cdx = nx - o.pos.x, cdz = nz - o.pos.z;
    if (cdx * cdx + cdz * cdz >= R2) continue;
    const odx = mob.pos.x - o.pos.x, odz = mob.pos.z - o.pos.z;
    // Inside the disc only separating moves walk; entering it never does.
    if (odx * odx + odz * odz < R2 &&
      cdx * cdx + cdz * cdz >= odx * odx + odz * odz - 1e-9) return false;
    if (odx * odx + odz * odz >= R2) return false;
  }
  return true;
}
// Yield hold for a turn ahead: a rotating peer in the waiter's track
// (signed along, narrow lateral) while the pair is still clean — any
// ride kind on either side. While held the waiter keeps its rail (no
// stall release) and the turner rotates unconstrained; the post-turn
// handoff is the ordinary passing (or file) that follows. Junction
// blends count like rotations sur place; same-line pairs never trigger.
// Once brushing, the legacy machinery owns the meeting instead. Pure:
// reads positions only.
export function turnYieldHold(mob, peers) {
  if (!peers) return false;
  const yaw = mob.lane ? mob.lane.axis : mob.yaw;
  const [ax, az] = stepVec(yaw);
  const msx = Math.sin(mob.yaw), msz = Math.cos(mob.yaw);
  for (const o of peers) {
    if (o === mob || !o.alive) continue;
    if (!peerYOverlap(mob, o)) continue;
    // A 1-wide partner is held for only while it sweeps (yaw far off its
    // lane: a U-turn or a lock-turn, advancing or not) — every other
    // partner move is the crossing itself, which never accordion-stops.
    if (onewideGhost(mob, o)) continue;
    if (isOnewidePeer(mob, o) ? !sweepingOffLane(o) : !yieldTurnPeer(mob, o)) continue;
    const w = worstPairPenAt(mob.pos.x, mob.pos.z, msx, msz,
      mob.hw, mob.nose, mob.tail, o, 0, 0);
    if (w != null && w.pen > CROSS_BUDGET) continue;
    const dx = o.pos.x - mob.pos.x, dz = o.pos.z - mob.pos.z;
    const along = dx * ax + dz * az;
    if (along <= 0 || along > TURN_HOLD_R + 0.5) continue;
    if (Math.abs(dx * -az + dz * ax) > 0.8) continue;
    return true;
  }
  return false;
}
function peerBudget(mob) {
  return passSlideActive(mob) ? PASS_BUDGET : CROSS_BUDGET;
}
// Voxel grace for passing slides and strides: the offset shoulder may
// graze the wall face up to WALL_ALLOW deep. Everywhere else the probes
// stay exact. A 1-wide meeting holds it too: a one-cell corridor is exactly
// where the body grazes the wall by nature, and without the grace a wide
// body wedges against the side wall and stops the whole pair (and a mob
// that has just slid back to the centre can still be a centimetre into
// the wall, which the exact probe would refuse to move).
function wallShrink(mob) {
  // An offset body reads its probes shrunk, whatever erected the offset:
  // the window, a 1-wide meeting — or a stale offset outliving both. A
  // sidestepped shoulder grazes the wall face by design (up to WALL_ALLOW
  // deep); reading the unshrunk body would fake a dead end and flip the
  // lane under the crossing (or wedge a lane-less roam that inherited a
  // stale parallel).
  if (passSlideActive(mob) || onewidePeers(mob).length || (mob._lineOff ?? 0) !== 0) return WALL_ALLOW;
  // The graze band itself is ground truth: the ramp can outrun the slide,
  // so the number may clear while the body still grazes — without grace
  // here no probe could ever approve the step out. A body overlapping
  // past the shrink reads exact, so walls are never walked through.
  if (aabbIntersectsSolid(mob.pos.x, mob.pos.y, mob.pos.z, mob.hw, mob.h) &&
      !aabbIntersectsSolid(mob.pos.x, mob.pos.y, mob.pos.z, Math.max(0.05, mob.hw - WALL_ALLOW), mob.h))
    return WALL_ALLOW;
  return 0;
}
// Lonely-pair guard for passing windows (engage and hold): no third red
// rail near the pair's midpoint that converges with BOTH members. File
// mates share one member's course, so files never count; scrum
// bystanders cross both. Yaw-based (not lane-based): lanes flip at
// junctions while yaws read the live course — and a same-frame read
// cannot flicker open, since all three yaws are sampled on the same
// tick. Crowds keep legacy dynamics, lonely pairs own the window.
// Pure: reads positions and yaws only.
function lonelyMeeting(mob, o, peers) {
  const midX = (mob.pos.x + o.pos.x) / 2, midZ = (mob.pos.z + o.pos.z) / 2;
  for (const q of peers) {
    if (q === mob || q === o || !q.alive) continue;
    if (!peerYOverlap(mob, q)) continue;
    if (!isRedRail(q)) continue;
    const qdx = q.pos.x - midX, qdz = q.pos.z - midZ;
    if (qdx * qdx + qdz * qdz > 1.5 * 1.5) continue;
    if (Math.cos(normYaw(q.yaw - mob.yaw)) >= 0.3) continue;
    if (Math.cos(normYaw(q.yaw - o.yaw)) >= 0.3) continue;
    return false;
  }
  return true;
}
// Head-on scan in the same 1-wide: both on red rails (both sides commit to
// opposite laterals — blue rides, violet commits, holders and lane-less
// roamers keep their legacy matrix behavior), both mobile, the peer
// actually advancing and opposed in yaw (a stalled or parked waiter is
// paced/held around, never passed through — see the courtesy hold and
// M5/M8/M9; a mid-blend turner counts as advancing so junctions never
// flicker the engagement). Engage just before contact (PASS_HIT ahead on
// the signed along-track), hold while abreast, drop the moment the peer
// is behind (past −PASS_BACK) — the offset then clears immediately
// instead of parading a stale parallel. A second brush-band clause
// engages lonely nose-kiss meetings whose yaws never oppose (T-bones,
// tight corners): same gates, contact-proven instead of yaw-proven, with
// the lonely-pair guard above keeping scrums on legacy.
function passScan(mob, peers) {
  if (!isRedRail(mob) || !peers) return null;
  if ((mob.speed ?? 0) <= 0) return null;
  const [ax, az] = stepVec(mob.lane.axis);
  let best = null;
  for (const o of peers) {
    if (!redPeer(mob, o)) continue;
    const dx = o.pos.x - mob.pos.x, dz = o.pos.z - mob.pos.z;
    const d2 = dx * dx + dz * dz;
    const along = dx * ax + dz * az;
    if (along > PASS_HIT || along < -PASS_BACK) continue;
    const lat = Math.abs(dx * -az + dz * ax);
    const oa = o._adv;
    const blending = turnState(o).t > 0 && turnState(o).t < 1;
    const inTurn = inPlaceTurn(o);
    const advancing = oa == null || oa >= (o.speed ?? mob.speed) * SERVO_STEP * 0.1;
    const mobile = blending || inTurn || advancing;
    const course = Math.cos(normYaw(o.yaw - mob.yaw));
    if (course <= -0.5) {
      if (!mobile || lat > 0.6) continue;
    } else {
      // Brush band: crossing courses (never files) already in nose
      // contact, mobile, lonely, and connected — the T-bone meeting the
      // opposed clause can never see. Same window, same budget, same
      // drops; the contact is the proof of meeting.
      if (course >= 0.3 || !mobile || lat > PRE_LAT) continue;
      const w = worstPairPenAt(mob.pos.x, mob.pos.z,
        Math.sin(mob.yaw), Math.cos(mob.yaw), mob.hw, mob.nose, mob.tail, o, 0, 0);
      if (w == null || w.pen <= GATE_ALLOW || w.pen > CROSS_BUDGET) continue;
      if (!anticipateConnected(mob, o)) continue;
    }
    // Lonely pairs only — a meeting with a converging bystander belongs
    // to legacy, not to the window.
    if (!lonelyMeeting(mob, o, peers)) continue;
    if (best != null && d2 >= best.d2) continue;
    best = { peer: o, d2 };
  }
  return best?.peer ?? null;
}
// Passing upkeep: hold the window while the meeting lasts, erect the
// lateral on first sight (lane-relative + side first, so opposed lanes
// land on opposite world sides with no negotiation; − side fallback,
// voxel-validated with the passing grace). Deep wedges past the budget or
// a window older than PASS_AGE_MAX clear it so the legacy stall/grind
// escape still owns true blockages. A meeting that ends (peer behind or
// gone) drops the offset immediately and settles back to centre — never a
// stale parallel. Idempotent per tick.
// 1-wide sidestep gate (onewide.js R5/R6): the offset belongs to a crossing
// alone (a file never sidesteps). It rides the approach: up while the pair
// close, down once swapped and the bodies clear (the meeting itself stays
// open as the relaxed budget the pair needs).
function onewideSidestepPeer(mob) {
  return isRedRail(mob) ? onewideCrossingPeer(mob) : null;
}
function upkeepPassing(mob, dt, supported, floating, peers) {
  if (onewideOwns(mob)) {
    // R5: the crossing sidestep, one shared lane-relative side.
    const crossing = onewideSidestepPeer(mob);
    if (crossing) {
      mob._passT = 0.3; mob._passPeer = crossing; mob._passAge = 0;
      mob._passSide = onewideSide(mob);
      mob._lineOffAxis = mob.lane.axis;
      return;
    }
    if (onewidePeers(mob).length) {
      mob._passT = 0; mob._passPeer = null; mob._passAge = 0; mob._passPreT = 0;
    } else {
      if (mob._passT > 0) dropPassing(mob);
      mob._passPreT = 0;
    }
    return;
  }
  if (!isRedRail(mob) || !peers) return;
  // Anticipation first: a predicted meeting ramps the offset into place
  // before the scan below ever fires.
  passAnticipate(mob, dt, peers);
  const peer = passScan(mob, peers);
  if (peer) {
    mob._passT = 0.5;
    mob._passAge = (mob._passAge ?? 0) + dt;
    mob._passPeer = peer;
    if (mob._passAge > PASS_AGE_MAX) { dropPassing(mob, true); return; }
    const msx = Math.sin(mob.yaw), msz = Math.cos(mob.yaw);
    const w = worstPairPenAt(mob.pos.x, mob.pos.z, msx, msz,
      mob.hw, mob.nose, mob.tail, peer, 0, 0);
    // Over-budget hysteresis: a single simultaneous-step overshoot past
    // the budget is transient (both drives step the same tick) — only a
    // sustained wedge drops the window, so a passing brush never snaps
    // the offset home mid-crossing.
    if (w != null && w.pen > PASS_BUDGET) mob._passOver = (mob._passOver ?? 0) + 1;
    else mob._passOver = 0;
    if ((mob._passOver ?? 0) >= 3) { dropPassing(mob, true); return; }
    if (!mob._lineOff && !mob._passSide) erectPassOffset(mob, supported, floating);
    return;
  }
  // Meeting held open: the peer left the geometric window (crossed
  // behind, turn yaw flicker) but circles still brush — keep window AND
  // offset, never re-erect. Window-born only (`_passT`, never a bare
  // pre-ramped `_lineOff`): a pre-placed offset plus a brush must not
  // self-ignite a window the scan never engaged — that drags bystanders
  // into mutual-window equilibria. No yaw read here: bends sweep it, and
  // files never reach the pen threshold by design, so only real meetings
  // hold. A held-but-motionless meeting drops fast so the legacy stall
  // owns true wedges; a lone null tick (circle-pair alternation flicker)
  // bridges on the fuse instead of ending the meeting.
  if (mob._passT > 0) {
    const br = passBrush(mob, peers);
    if (br) {
      // A held window that stops moving inside a crowd is a scrum
      // forming, not a crossing: drop it at once so legacy owns the
      // wedge. Flowing meetings (and lonely gated creeps like T-bone
      // mills) keep the window — the drop below only fires on true
      // stillness inside a crowd, never on a moving crossing.
      const crowded = !lonelyMeeting(mob, br, peers);
      const stalled = (mob._adv ?? 1) < (mob.speed ?? 1) * SERVO_STEP * 0.5;
      if (crowded && stalled) { dropPassing(mob, true); return; }
      mob._passT = Math.max(mob._passT, 0.2);
      mob._passNull = 0;
      mob._passAge = (mob._passAge ?? 0) + dt;
      mob._passPeer = br;
      const adv = mob._adv ?? 1;
      mob._passStill = adv < (mob.speed ?? 1) * SERVO_STEP * 0.1 ? (mob._passStill ?? 0) + dt : 0;
      // A held-but-motionless meeting drops so the legacy stall owns true
      // wedges — softly (the offset glides home instead of snapping: the
      // stall below already holds the drive, so there is no geometry that
      // needs clearing in one tick).
      if ((mob._passStill ?? 0) > 0.5) dropPassing(mob);
      if ((mob._passAge ?? 0) > PASS_AGE_MAX) dropPassing(mob, true);
      return;
    }
    mob._passNull = (mob._passNull ?? 0) + dt;
    if (mob._passNull > 0.1) dropPassing(mob);
    else mob._passT = Math.max(mob._passT, 0.2);
  }
}
// Brush hold (window AND offset, never an erection): a red mobile peer
// within 2.5 m whose circles still overlap past CROSS_BUDGET. No yaw
// read — bends sweep it mid-blend; files never reach the pen threshold
// by design, so only real meetings hold. Covers turn flicker and the
// crossing's tail residue alike.
function passBrush(mob, peers) {
  if (!isRedRail(mob) || !peers) return null;
  if ((mob.speed ?? 0) <= 0) return null;
  const msx = Math.sin(mob.yaw), msz = Math.cos(mob.yaw);
  for (const o of peers) {
    if (!redPeer(mob, o)) continue;
    const dx = o.pos.x - mob.pos.x, dz = o.pos.z - mob.pos.z;
    if (dx * dx + dz * dz > 2.5 * 2.5) continue;
    const w = worstPairPenAt(mob.pos.x, mob.pos.z, msx, msz,
      mob.hw, mob.nose, mob.tail, o, 0, 0);
    if (w != null && w.pen > CROSS_BUDGET) return o;
  }
  return null;
}
// The centre every 1-wide lateral read anchors on: a member's
// membership cell centre — mid diagonal crossing the body centre rides
// in a lateral corner cell, whose centre is off the rail line, while
// the membership centre lies on the same rail line either side of the
// corner point, so the lateral error reads identically — else the
// centre of the cell the body stands in.
function memberCentreOf(mob) {
  const mc = mob._onewide?.cell;
  return mc ? [mc[0] + 0.5, mc[1] + 0.5] : [cellCenter(mob.pos.x), cellCenter(mob.pos.z)];
}

// Diagonal sidestep validation: the offset LINE between consecutive
// rail centres must itself walk, not just the offset pose at this
// centre. Over void corner cells (checkerboard) every offset line
// crosses a footing-null corner cell mid-segment, and a body carried
// onto it wedges on the far cell edge — forward drive and yield-back
// both refuse from there. Magnitudes validate to 0 and the meeting
// resolves along the centre line instead (yield/ghost). Over drop
// corners footing passes (legal drop) and the sidestep stands.
// Cardinal axes keep the single-pose read exactly as before.
function passSegmentOk(base, cx0, cz0, latX, latZ, side, mag, ax, az) {
  if (!ax || !az) return true;
  for (const t of [0, 0.25, 0.5, 0.75, 1]) {
    if (!base(cx0 + ax * t + latX * side * mag, cz0 + az * t + latZ * side * mag)) return false;
  }
  return true;
}

// Offset erection for a fresh engagement (the hold path above never
// erects — it only keeps an existing offset alive). Selects the agreed
// side (voxel-validated at full reach) and places the first quarter
// step; the ramp below completes it the same tick when anticipation
// missed the meeting (the offset must outrun the pile-up), and skips
// ahead harmlessly when anticipation pre-placed the body.
function erectPassOffset(mob, supported, floating) {
  const [ax, az] = stepVec(mob.lane.axis);
  const latX = -az, latZ = ax;
  const [cx0, cz0] = memberCentreOf(mob);
  const base = makeStepOk(mob, supported, floating, 0, mob.lane.axis, 0, WALL_ALLOW);
  for (const s of [1, -1]) {
    const off = s * PASS_OFF;
    const px = cx0 + latX * off, pz = cz0 + latZ * off;
    if (!base(px, pz)) continue;
    if (!descendOk(mob, px, pz)) continue;
    mob._passSide = s;
  mob._lineOff = off * 0.25;
  mob._lineOffAxis = mob.lane.axis;
  return;
  }
}

// Voxel validation for a ramp target: the agreed side at the wanted
// magnitude, stepping down (never into the wall) on refusal.
function validPassMag(mob, supported, floating, side, want) {
  if (want <= 0) return 0;
  const own = onewideOwns(mob);
  const cap = own ? Math.min(want, 0.5 - mob.hw + WALL_ALLOW - 0.001) : want;
  const cands = [...new Set([cap, PASS_OFF, PASS_MIN])].filter(mag => !own || mag <= cap).sort((a, b) => b - a);
  const [ax, az] = stepVec(mob.lane.axis);
  const latX = -az, latZ = ax;
  const [cx0, cz0] = memberCentreOf(mob);
  const base = makeStepOk(mob, supported, floating, 0, mob.lane.axis, 0, WALL_ALLOW);
  for (const mag of cands) {
    const px = cx0 + latX * side * mag, pz = cz0 + latZ * side * mag;
    if (!base(px, pz)) continue;
    if (!passSegmentOk(base, cx0, cz0, latX, latZ, side, mag, ax, az)) continue;
    if (!descendOk(mob, px, pz)) continue;
    return mag;
  }
  return 0;
}

// Progressive offset: the agreed side ramps to its wanted magnitude —
// creep while anticipating, fast once the window holds, gliding home on
// the settle tail. The body slides (see centerPull); the value never
// jumps.
function applyPassRamp(mob, dt, supported, floating) {
  // No per-tick clamp against the erection step: when anticipation
  // missed, the window engages onto a centered body and the offset must
  // outrun the pile-up (a single gradual step knots — see the melee rig
  // history). When anticipation placed the body first, the erection is
  // skipped entirely and every step is gradual.
  const side = mob._passSide ?? 0;
  const windowHeld = (mob._passT ?? 0) > 0;
  const settling = (mob._passSettle ?? 0) > 0;
  const pre = (mob._passPreT ?? 0) > 0;
  if (!side) {
    if (mob._lineOff) { mob._lineOff = 0; mob._passSettle = PASS_SETTLE_T; }
    return;
  }
  // A lapsed pre-window (or a dead window past its settle) decays below
  // at creep rate with NO settle tail: no budget was ever relaxed, so
  // there is nothing to settle — arming one here would suppress the
  // grind escape on every flap in a scrum. The side persists through the
  // decay so the stale guard below reads it as a live offset lifecycle.
  let want = 0;
  if (windowHeld) want = PASS_OFF;
  else if (pre) {
    const d = mob._passPreD ?? ARM_HIT;
    want = PASS_OFF * Math.min(1, Math.max(0, (ARM_HIT - d) / (ARM_HIT - PRE_FULL)));
    if (mob._passHug === true && d <= PRE_FULL + 0.5) want = Math.max(want, PASS_HUG);
  }
  const mag = validPassMag(mob, supported, floating, side, want);
  const target = side * mag;
  const rate = (windowHeld || settling ? PASS_SLIDE : PRE_CREEP) * (mob.speed ?? 1) * dt;
  const cur = mob._lineOff ?? 0;
  const next = cur + Math.max(-rate, Math.min(rate, target - cur));
  mob._lineOff = (want === 0 && Math.abs(next) < 1e-4) ? 0 : next;
  if (!mob._lineOff) mob._passSide = 0;
}

// Same-stretch check: flood-fill of walkable cells from the mob's feet
// (depth-limited, body-scale walkability). A peer around an inner corner
// reads connected even though the straight line between them clips the
// corner block; a peer behind a wall never does. Pure: reads voxels only.
function anticipateConnected(mob, o) {
  const free = makeCellFree(mob);
  const sx = Math.floor(mob.pos.x), sz = Math.floor(mob.pos.z);
  const tx = Math.floor(o.pos.x), tz = Math.floor(o.pos.z);
  if (sx === tx && sz === tz) return true;
  let frontier = [[sx, sz]];
  const seen = new Set([sx + "," + sz]);
  for (let depth = 0; depth < 6 && frontier.length; depth++) {
    const next = [];
    for (const [cx, cz] of frontier) {
      for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        const nx = cx + dx, nz = cz + dz, k = nx + "," + nz;
        if (seen.has(k)) continue;
        seen.add(k);
        if (nx === tx && nz === tz) return true;
        if (free(nx, nz)) next.push([nx, nz]);
      }
    }
    frontier = next;
  }
  return false;
}

// Meeting anticipation: a converging red pair on the same 1-wide stretch
// arms a pre-window before contact — the offset ramps into place early,
// so the contact itself only brushes. Pure closing-course geometry, no
// yaw opposition required: corner meetings never oppose. Parked/stalled
// peers never anticipate (paced/held around, never passed through);
// blending and in-place-turning peers count as converging (transient
// rotations). Crowded pairs stay legacy: scrums own their machinery.
// Idempotent per tick.
function passAnticipate(mob, dt, peers) {
  mob._passPreT = Math.max(0, (mob._passPreT ?? 0) - dt);
  if (!isRedRail(mob) || !peers) return;
  if ((mob.speed ?? 0) <= 0) return;
  // Yield sustain: while holding for a still-turning peer ahead, keep
  // the placed offset instead of letting it decay — the post-turn
  // handoff (scan engage) then finds the body already separated. The
  // waiter stopped advancing, so without this the closing read lapses
  // the pre-window mid-yield and the meeting restarts from zero.
  if ((mob._yieldHold === true) && mob._passSide && mob._passPrePeer != null) {
    const o = mob._passPrePeer;
    if (o.alive !== false && peerYOverlap(mob, o) && yieldTurnPeer(mob, o)) {
      mob._passPreT = 0.5;
      mob._passPreD = Math.hypot(o.pos.x - mob.pos.x, o.pos.z - mob.pos.z);
      return;
    }
  }
  const [ax, az] = stepVec(mob.lane.axis);
  const stride = (mob.speed ?? 1) * SERVO_STEP;
  const armed = (mob._passPreT ?? 0) > 0 ? mob._passPrePeer : null;
  // Single peer pass: the lonely-pair census and the candidate pick read
  // each peer once. The census counts converging courses inside the full
  // prediction range (no mobility/closing read — over-counting merely
  // defers to legacy); with two or more convergers anticipation is a
  // crowd, so the pre-window lapses and legacy owns it. File mates never
  // count (same direction is pacing, not a meeting), so files and
  // dead-end followers stay anticipatable.
  let convergers = 0;
  let best = null, armedEntry = null;
  for (const o of peers) {
    if (!redPeer(mob, o)) continue;
    const dx = o.pos.x - mob.pos.x, dz = o.pos.z - mob.pos.z;
    const d2 = dx * dx + dz * dz;
    // Converging course by yaw OR by lane: yaws sweep through
    // same-direction readings mid-turn, so a yaw-only census flickers
    // open in the middle of a scrum; lanes (where held) do not sweep.
    const yawConv = Math.cos(normYaw(o.yaw - mob.yaw)) < 0.3;
    const laneConv = mob.lane != null && o.lane != null &&
      Math.cos(normYaw(o.lane.axis - mob.lane.axis)) < 0.3;
    if ((yawConv || laneConv) && d2 <= PRE_HIT * PRE_HIT && ++convergers >= 2) return;
    // Files and formations never anticipate: same-direction courses own
    // their pacing, not a passing offset.
    if (!yawConv && !laneConv) continue;
    // Arm range is the commit range: the offset ramps fully inside it.
    if (d2 > ARM_HIT * ARM_HIT) continue;
    const along = dx * ax + dz * az;
    if (along < -0.5) continue;
    // Wide lateral gate: corner meetings converge far off-axis (the
    // flood-fill connectivity below still gates through-wall pairs).
    if (Math.abs(dx * -az + dz * ax) > PRE_LAT) continue;
    const blending = turnState(o).t > 0 && turnState(o).t < 1;
    const oa = o._adv;
    if (!blending && !inPlaceTurn(o) && oa != null && oa < (o.speed ?? mob.speed) * SERVO_STEP * 0.1) continue;
    // Closing courses: each approach projected on its own heading, so a
    // waiter closing on a rotating turner still reads as converging.
    const d = Math.sqrt(d2) || 1e-6;
    const myAppr = (mob._adv ?? 0) * Math.cos(normYaw(Math.atan2(dx, dz) - mob.yaw));
    const peerAppr = (oa ?? 0) * Math.cos(normYaw(Math.atan2(-dx, -dz) - o.yaw));
    if (myAppr + peerAppr < stride * 0.15) continue;
    if (o === armed) armedEntry = { peer: o, d2, d };
    else if (best == null || d2 < best.d2) best = { peer: o, d2, d };
  }
  // Sticky peer: an armed meeting that still holds refreshes instead of
  // re-picking every tick, so two alternating candidates never flap the
  // offset side to side. A lapsed arm (candidate gone) simply decays: the
  // loop above re-arms only onto a fresh candidate below.
  if (armedEntry) best = armedEntry;
  if (best == null) return;
  // Same stretch only: a peer sideways behind a wall is parallel
  // traffic, never a meeting.
  if (!anticipateConnected(mob, best.peer)) return;
  mob._passPreT = 0.5;
  mob._passPreD = best.d;
  mob._passPrePeer = best.peer;
  if (!mob._passSide) mob._passSide = 1;
  // Turn meeting: hug the wall early; open corridor: hover mid. Blends,
  // dead-end tips, corners ahead, or a rotating peer all read as turn.
  const peerBlending = turnState(best.peer).t > 0 && turnState(best.peer).t < 1;
  mob._passHug = (turnState(mob).t > 0 && turnState(mob).t < 1) || peerBlending ||
    inPlaceTurn(best.peer) || mob.noseTurn != null || hasTurnAhead(mob, mob.lane.axis);
}
// Meeting over: drop the window (the settle tail below glides the body
// home); the next legacy tick owns whatever is left. Hard drops (true
// blockages — over-budget wedges, age cap, motionless holds) zero the
// offset at once so the legacy escape owns clean geometry; soft drops
// (meeting ended) keep it and let the ramp below glide it home.
function dropPassing(mob, hard = false) {
  mob._passT = 0; mob._passAge = 0; mob._passPeer = null;
  mob._passNull = 0; mob._passStill = 0; mob._passOver = 0;
  mob._passPreT = 0; mob._passPrePeer = null; mob._passHug = false;
  if (mob._lineOff) {
    if (hard) { mob._lineOff = 0; mob._passSide = 0; }
    mob._passSettle = PASS_SETTLE_T;
  } else mob._passSide = 0;
}
// Permanent 1-path centering: the single lateral pull behind every lane
// event (engage/junction/lock-turn, dead-end seek) and every cruise tick —
// so blend arcs exit centered and turns never slide sideways. Same target
// in both cases (follow-line middle while wall-following, with opposite
// headings sharing the line, else the cell centre); the axisOk probe below
// refuses any slide into a wall, so junction mouths stay honest.
// holdLine selects the stale-line guard: turns and seeks ignore a virtual
// line far from the body (following it would drag the turn into the wall
// it was latched against); cruise holds the latched line unconditionally.
// Returns the applied slide (0 when refused) so the stall guard can credit
// it as progress.
function centerPull(mob, dt, supported, floating, holdLine, peers = null) {
  const [ax, az] = stepVec(mob.lane.axis);
  // Parallel rides (mouth exits) never slide laterally onto their line: the
  // body keeps its threading offset while the ride turns and quits on the
  // real geometry. Probes and takes are unaffected, only the slide is.
  if (mob.followLine?.noSlide === true) return 0;
  // Members centre on their membership cell (memberCentreOf).
  let [ccx, ccz] = memberCentreOf(mob);
  const vw = mob.followLine;
  // Passing red rails aim at the offset parallel (cell centre + lateral
  // offset), exactly like sidestepped touch rides aim off their line.
  if (!vw && mob._lineOff) {
    const [lax, laz] = stepVec(mob.lane.axis);
    if ((mob._lineOffAxis ?? mob.lane.axis) === mob.lane.axis) {
      ccx += -laz * mob._lineOff; ccz += lax * mob._lineOff;
    }
  }
  // Sidestepped rides aim at the offset parallel, not the measured line.
  const lineT = vw ? vw.line + (mob._lineOff ?? 0) : 0;
  if (vw) {
    const dd = Math.abs(normYaw(vw.axis - mob.lane.axis));
    if (dd < 1e-6 || dd > Math.PI - 1e-6) {
      const near = (ax === 0 && Math.abs(mob.pos.x - lineT) <= Math.abs(mob.pos.x - ccx)) ||
        (ax !== 0 && Math.abs(mob.pos.z - lineT) <= Math.abs(mob.pos.z - ccz));
      // Same corridor line reads the same middle from either direction.
      // Freshly carried lines (touch latches, corner turns) bypass the
      // stale-line guard: the line is new and measured walkable, the body
      // just hasn't slid onto it yet — upkeep ticks the freshness down.
      if (!holdLine || near || (vw.fresh ?? 0) > 0) {
        if (ax === 0) ccx = lineT; else ccz = lineT;
      }
    }
  }
  const e = (ccx - mob.pos.x) * -az + (ccz - mob.pos.z) * ax;
  // File discipline on touch rides: a follower pacing a leader on the same
  // wall holds its lateral offset instead of converging onto the leader's
  // line (both pulls targeting the same middle is what glued files into one
  // body). Same voxel probe below, just a smaller slide — the leader keeps
  // the full pull, so the file walks parallel instead of merging.
  // Pull-up: a touch ride crabbing far off its line (diagonal placement
  // latch, spawn drop) with open room ahead converges at double rate, so
  // the drive never outruns the pull into a wide arc — the ride re-glues
  // before the corner instead of sliding past it. Only with a real gap:
  // glued takes, threading (noSlide) and hole-ward (guided) lines keep
  // their exact legacy pull, and anything with a wall soon ahead stays
  // untouched. The axisOk probe below still gates every slide, so no pull
  // ever enters a wall.
  let rate = vw?.gentle === true ? GENTLE_RATE : 0.9;
  if (peers && vw?.touch === true && mob.followLine?.touch === true) {
    for (let k = 0; k < peers.length; k++) {
      const o = peers[k];
      if (o !== mob && o.alive && followsPace(mob, o)) { rate *= 0.3; break; }
    }
  }
  let pullScale = 1;
  if (vw?.touch === true && vw.noSlide !== true && vw.guideKey == null && mob.lane) {
    const [tax2] = stepVec(mob.lane.axis);
    const gap = Math.abs(vw.line - (tax2 !== 0 ? mob.pos.z : mob.pos.x));
    if (gap > 0.3) {
      const [lax, laz] = stepVec(mob.lane.axis);
      if (segmentWalkable(mob, mob.pos.x, mob.pos.z,
        mob.pos.x + lax * 2.0, mob.pos.z + laz * 2.0)) pullScale = 2;
    }
  }
  const cap = mob.speed * dt * rate * pullScale;
  let c = Math.max(-cap, Math.min(cap, e));
  if (Math.abs(c) <= 1e-4) return 0;
  const centerBase = makeStepOk(mob, supported, floating, 0, mob.lane.axis, 0, wallShrink(mob));
  const axisOk = wrapStepOk(mob, (nx, nz) => centerBase(nx, nz) && descendOk(mob, nx, nz));
  // Peer-aware slide: the lateral pull converges every ride onto its line —
  // two abreast rides would grind onto one body. Halve the slide down to the
  // largest peer-free lateral (same budget as the step gates), refusing it
  // when even a hair stays overlapped: the file keeps its lateral offset
  // instead of merging. Null grid (legacy scan): slides are rare per tick
  // and the peer set is small; the math matches the gated drives exactly.
  if (peers) {
    const budget = peerBudget(mob);
    let guard = 0;
    while (guard++ < 10) {
      const tx = mob.pos.x + -az * c, tz = mob.pos.z + ax * c;
      const clear = onewideOwns(mob)
        ? peerStepOk(mob, tx, tz, mob.pos.y, peers, null, null, budget)
        : !mobBlockedAt(mob, tx, tz, mob.pos.y, peers, 0, null, budget);
      if (clear) break;
      c /= 2;
      if (Math.abs(c) <= 1e-4) return 0;
    }
  }
  const tx = mob.pos.x + -az * c, tz = mob.pos.z + ax * c;
  if (!axisOk(tx, tz)) return 0;
  mob.pos.x = tx; mob.pos.z = tz;
  return Math.abs(c);
}

// Active guidance: an entry commit riding its own hole-ward line (guide
// key stamped). Pending entries (commit waiting under a plain ride for the
// nose to meet the wall) keep the legacy ride behavior — blue held until
// the guided erect — so only active guides take the never-U-turn paths.
function guidedActive(mob) {
  return mob.roam?.entry === true &&
    (mob.followLine?.guideKey ?? null) === mob.roam.passageKey;
}

// Fresh out of a 1-wide mouth only (keyed `|1:` leave window): the exit
// holder ranks above violet commits (they abort for an exiter coming out)
// and above blue rides and free roam (both yield). 2-wide freshness stays
// a JAUNE holder (see mobRank) with untouched 2-wide steering. Exported
// for headless units.
export function exitFresh1(mob) {
  return (mob.entryCoolT ?? 0) > ENTRY_COOL_T - LEAVE_FRESH_T &&
    (mob.entryCoolKey ?? "").includes("|1:");
}

// Avoidance rank behind the group planner (forecast.js): the total
// order lives in arbiter.js (rankOf) beside the label and the guards,
// so the tiers can never drift apart again — RED rails -1 obstacle
// only, JAUNE 2-wide threads 4 hold, SORTIE-1 exits and staircase
// flights 3 hold, BLUE laned touch rides 1 (guided entries included),
// VIOLET the unlaned entry commit 2, FREE roam 0, planned mobs 5.
export function mobRank(mob) {
  return rankOf(mob);
}

// Fresh from a 2-wide: threading one now (held passage) or out of one
// within the fresh window (same-mouth cooldown just armed) — the commit
// through still stands, so a wall loss with open front holds straight
// instead of U-turning back into the mouth. Exported for headless units.
export function freshFromMouth(mob) {
  if (mob.passage?.kind === 2) return true;
  return (mob.entryCoolT ?? 0) > ENTRY_COOL_T - LEAVE_FRESH_T &&
    (mob.entryCoolKey ?? "").includes("|2:");
}

// True when walking toward E would run back into the cooled mouth
// (per-mouth cooldown still armed). Inside the mouth geometry itself this
// reads false — the way out always crosses the mouth center, so vetoing
// from inside would trap the exit walk. Covers the stale window past
// LEAVE_FRESH_T, where the fresh hold lapses but re-draws stay gated: a
// servo flip would stroll straight back in with no draw.
function exitIsCooled(mob, axis) {
  if ((mob.entryCoolT ?? 0) <= 0 || mob.entryCoolKey == null) return false;
  if (insideCooledMouth(makeCellFree(mob), makeCellSolid(mob), mob.dim ?? "over",
    Math.floor(mob.pos.x), Math.floor(mob.pos.z), mob.entryCoolKey)) return false;
  const [ex, ez] = stepVec(axis);
  return mobHeadsToCooledMouth(mob, mob.pos.x + ex * 1.5, mob.pos.z + ez * 1.5);
}

// True when flipping onto the opposite of the travel axis would run back
// into the cooled mouth.
function backIsCooled(mob, prevAxis) {
  return exitIsCooled(mob, oppositeWind(prevAxis));
}

// Mouth key for a rail release: the mouth underfoot or one cell behind along
// travel (the tunnel just left reads from the cell behind once the mob steps
// out). Probes both travel directions and both widths; null in the open, so
// widenings keep the old timer-only exit. Pure reads, no draws.
export function releaseMouthKey(mob, travelAxis) {
  const dim = mob.dim ?? "over";
  const cellFree = makeCellFree(mob), cellSolid = makeCellSolid(mob);
  const cx = Math.floor(mob.pos.x), cz = Math.floor(mob.pos.z);
  const [fx, fz] = stepVec(travelAxis);
  for (const [bx, bz] of [[cx, cz], [cx - fx, cz - fz]]) {
    for (const ax of [travelAxis, oppositeWind(travelAxis)]) {
      for (const kind of [2, 1]) {
        const k = mouthKey(dim, bx, bz, ax, kind, cellFree, cellSolid);
        if (k != null) return k;
      }
    }
  }
  return null;
}

// Invisible complementary wall: while a virtual follow line rides a real
// lane AND the body stands strictly inside its own corridor (between the
// virtual face and the real face), the far side of the lane reads solid —
// probes see a true 1-wide corridor (one real wall, one virtual), so the
// unchanged servo walks it parallel and glued: yaw locked on the cardinal
// lane axis (no diagonal), lateral slide toward the adjacent cell centre
// (0.5 from the face). Outside its corridor (latch transient from
// mid-space: the virtual face lands on or past the body), the wall stays
// down and real probes rule until the slide pulls the body in — a blind
// mob could neither engage nor drive.
function virtualWall(mob) {
  const vw = mob.followLine;
  if (!vw?.virtual || !mob.lane) return null;
  const dd = Math.abs(normYaw(vw.axis - mob.lane.axis));
  if (dd > 1e-6 && dd < Math.PI - 1e-6) return null;
  const [ax] = stepVec(vw.axis);
  const latIsX = ax === 0;
  const V = vw.line + vw.side * (VIRTUAL_W / 2);
  const face = vw.line - vw.side * (VIRTUAL_W / 2);
  const lat = latIsX ? mob.pos.x : mob.pos.z;
  // Boundary-inclusive on the virtual side (<= with an epsilon): the latch
  // tick erects the corridor while the body still stands on the virtual
  // face, so the very first sense along the lane already reads 1-wide.
  // Own-position probes still read free (the wrap below only blocks
  // strictly past the face), so the lane never blinds its own drive.
  if (!(vw.side * (lat - V) < 1e-9 && vw.side * (lat - face) > 1e-9)) return null;
  return { latIsX, V, side: vw.side };
}

// Wrap a body-fit point probe with the virtual wall: a body centre strictly
// past the virtual face reads blocked, exactly like a real wall face.
// Strictly-past only (no body margin): the wrap applies solely while the
// mob stands inside its own corridor, so the probes at its own lateral
// always read free — a margin would blind the forward probe from inside
// the lane. Lane discipline comes from the pull toward the middle
// (0.5 from the face, past body reach), never from the probes.
function wrapStepOk(mob, stepOk) {
  const v = virtualWall(mob);
  if (!v) return stepOk;
  return (nx, nz) => (v.side * ((v.latIsX ? nx : nz) - v.V) > 1e-9 ? false : stepOk(nx, nz));
}

// Servo tick body. Follow-line state (mob.followLine = {axis, line,
// side, rel, virtual} | null) synthesizes the complementary wall into the
// probes below; motion itself is the unchanged 1-wide servo (engage,
// cruise, junction blend, dead-end seek). Sense, engage, and the lane
// drives run in order; each drive owns its motion.
export function servoTick(mob, dt, supported, floating, rand = Math.random, pickTarget = null, peerGate = null, peers = null, turnGate = null) {
  mob._hopLandT = Math.max(0, (mob._hopLandT ?? 0) - dt);
  mob._hopDirT = Math.max(0, (mob._hopDirT ?? 0) - dt);
  mob._hopConsumedT = Math.max(0, (mob._hopConsumedT ?? 0) - dt);
  if (!supported || (floating && !mobCanFloat(mob))) { mob.lane = null; return false; }
  // R2 upkeep first: the latched line below biases this very tick's pull.
  if (mob._onewide?.closed) mob.followLine = null;
  upkeepFollowLine(mob, dt);
  // A turn-away leave flies lane-less open-loop for its span: re-engaging
  // a rail mid-maneuver would kill the away commit the very next tick and
  // ram the peer again at full stride the tick after.
  if (mob._turnAway > 0 && !mob.lane) return false;
  // An unstick escape flies lane-less for its span too (unstick.js): a
  // rail or touch latch would re-capture the mob into the trap it leaves.
  if (mob._escapeT > 0 && !mob.lane) return false;
  // The step commit (stairs.js) owns a lane-less mob that walks a drop,
  // and so does a planned stair flight (driveLockedStair): the stairs
  // read as a 1-wide passage (the drop edges are walls), so a rail
  // would engage there — cardinally, around the void corner — and take
  // the drive over the locked segment.
  // Fresh touchdown on a true 1-wide cell under a locked stair commit
  // whose next hop the shore validator refuses from this cell (a
  // casquette over the takeoff strip blocks the arc the cell-level
  // scan/planner believed in): the rail owns the landing, not the
  // stale commit — skip the deferral below this once so the sense
  // engages the corridor lane; the commit itself is left in place and
  // resumes the moment the lane releases. Without the handover the
  // deferral keeps the servo out entirely and the commit drive grinds
  // the wall until its stall release / nav watchdog gives up. A
  // validating hop (the ordinary chain) keeps the deferral untouched.
  let stairDefer = !mob.lane && driveLockedStair(mob);
  if (stairDefer && (mob._hopLandT ?? 0) > 0 && mob._onewide && !mob._onewide.seamOnly) {
    const c = mob.roam;
    const cYaw = c.stepYaw ?? c.heading ?? mob.yaw;
    const ocx = mob._onewide.cell?.[0] ?? Math.floor(mob.pos.x);
    const ocz = mob._onewide.cell?.[1] ?? Math.floor(mob.pos.z);
    const corridor = [[1, 0], [-1, 0], [0, 1], [0, -1]].some(([dx, dz]) => mob._onewide.cells.flatAt(ocx + dx, ocz + dz));
    // A consumed landing target (the commit's own slot, within a
    // metre) hands over unconditionally: the chain past this tread
    // may or may not validate, but the corridor handover must win
    // the first tick — after the arrival decides, the wander target
    // erases the consumed tell and the lane follows the wander.
    const tgtNear = false;
    if (corridor && !shoreHopFromCell(mob, Math.sin(cYaw), Math.cos(cYaw), Math.floor(mob.pos.x), Math.floor(mob.pos.z))) {
      stairDefer = false;
    }
  }
  if (stairDefer) return false;
  // Pending guided slide: an entry commit riding its touch line erects the
  // hole-ward touch as soon as the nose meets the wall — no drop to a free
  // commit, no pivot toward the mouth.
  if (mob.lane && mob.roam?.entry) tryGuidedErect(mob, dt, supported, floating, rand);
  let sense = senseLane(mob, supported, floating);
  // The open nearest the facing, computed once for the seam-latency read
  // below and the pre-engage further down. Under an active nav plan the
  // reference is the plan direction, not the live yaw: a body still
  // turning toward its planned heading must pre-engage the planned
  // axis, not whichever wind its transient yaw happens to favour
  // (the diagonal zigzag failure: yaw mid-turn reads NE nearest and
  // re-engages against the plan, the veto cycles, the nav is lost).
  // Fresh hop touchdown inside a 1-wide member: pre-engage toward the
  // target bearing, not the landing yaw — a hop into a lateral tunnel
  // mouth lands facing the hop direction, and the way on is the tunnel
  // axis toward the target (turn and go 1-wide), never back out along
  // the facing. Scoped to the touchdown window (step.js stamps it).
  let landBearing = null;
  let landTargetNear = false;
  if ((mob._hopLandT ?? 0) > 0 && mob._onewide && mob.target) {
    const bdx = mob.target.x - mob.pos.x, bdz = mob.target.z - mob.pos.z;
    const bd2 = bdx * bdx + bdz * bdz;
    if (bd2 > 0.09) landBearing = Math.atan2(bdx, bdz);
  }
  // Target-near read for the junction preference below: scoped to
  // the hop direction's own (longer) window so a slow pivot to the
  // junction cell still counts, without extending landBearing's
  // pre-engage window (rugged ridges hop too often for that).
  if ((mob._hopDirT ?? 0) > 0 && mob._onewide) {
    if (!mob.target) landTargetNear = true;
    else {
      const bdx2 = mob.target.x - mob.pos.x, bdz2 = mob.target.z - mob.pos.z;
      landTargetNear = bdx2 * bdx2 + bdz2 * bdz2 < 1.0;
    }
  }
  // Plan-perpendicular corridor: the plan wants a move this cell cannot
  // execute (no open aligned with it, and the shore validator refuses
  // the plan hop from the cell's canonical takeoff pose — a roof
  // casquette over the takeoff strip blocks the arc the planner's cell
  // graph believes in). Every lane the corridor offers is then
  // perpendicular to the plan, so the plan veto below would drop each
  // engage the tick it forms and reset the stall clocks — the mob
  // grinds the wall until the nav watchdog gives up (~3 s). Instead
  // the corridor owns the mob until the plan move validates again
  // (the uncovered strip end): the reference heading and the junction
  // preference follow the corridor run toward the end whose plan hop
  // validates, and the veto stands down for this member lane. Scoped
  // to true 1-wide members (never seam-latent traffic, never touches).
  let planCorridor = false;
  let planCorrYaw = null;
  // Corridor run scoring, shared by the plan-perpendicular corridor
  // below and the fresh-touchdown handover: among flat opens, the run
  // whose end cell validates a hop toward `dir` (the uncovered strip
  // end) outranks a longer blind run; fresh engages measure the full
  // strip, cruising lanes only the junction horizon.
  const corridorRunYaw = (candOpens, dir, fresh) => {
    const pcx2 = Math.floor(mob.pos.x), pcz2 = Math.floor(mob.pos.z);
    const cands = [];
    for (const o of candOpens) {
      const [odx, odz] = stepVec(o);
      if (!sense.cellFree(pcx2 + odx, pcz2 + odz)) continue;
      let run = 0;
      const cap = fresh ? 40 : 8;
      for (let s = 1; s <= cap; s++) { if (!sense.cellFree(pcx2 + odx * s, pcz2 + odz * s)) break; run++; }
      cands.push({ o, run, ex: pcx2 + odx * run, ez: pcz2 + odz * run });
    }
    let pool = cands;
    if (fresh && cands.length > 1) {
      // dir null (touchdown scoring): the exit hop at a run end is
      // PERPENDICULAR to the run (off the strip side), not along the
      // landing hop's direction — a diagonal continuation clips the
      // casquette corner the pure sideways hop clears. An end counts
      // only if a perpendicular hop climbs from it.
      const valid = cands.filter((c) => {
        if (dir) return shoreHopFromCell(mob, dir.x, dir.z, c.ex, c.ez);
        const here = commitStanceCellY(mob);
        return [c.o + Math.PI / 2, c.o - Math.PI / 2].some((py) => {
          const [px, pz] = stepVec(py);
          const lvl = datumCellAt(mob, c.ex + px + 0.5, c.ez + pz + 0.5);
          return lvl != null && here != null && lvl > here
            && shoreHopFromCell(mob, px, pz, c.ex, c.ez);
        });
      });
      if (valid.length) pool = valid;
    }
    let best = null, bestRun = -1;
    for (const c of pool) {
      if (c.run > bestRun) { bestRun = c.run; best = c.o; }
    }
    return best;
  };
  if (mob.nav?.plan && mob._onewide && !mob._onewide.seamOnly && sense.opens.length) {
    const plan = mob.nav.plan;
    const aligned = sense.opens.some((o) => {
      const [ox, oz] = stepVec(o);
      const l = Math.hypot(ox, oz) || 1;
      return (ox * plan.x + oz * plan.z) / l >= NAV_PLAN_DOT;
    });
    const pcx = Math.floor(mob.pos.x), pcz = Math.floor(mob.pos.z);
    if (!aligned && !shoreHopFromCell(mob, plan.x, plan.z, pcx, pcz)) {
      planCorridor = true;
      const candOpens = mob.lane ? junctionOptions(sense.opens, mob.lane.entry) : sense.opens;
      planCorrYaw = corridorRunYaw(candOpens, plan, !mob.lane);
    }
  }
  const landRefYaw = (mob._hopLandT ?? 0) > 0 && mob._hopDirYaw != null ? mob._hopDirYaw : null;
  // Fresh touchdown with its target already consumed (the landing
  // cell was the goal): the way on is the corridor run whose end
  // validates the hop direction — scoring by proximity to the hop
  // yaw picks whichever end the landing drift leaned toward (a
  // covered dead end) over the open end one cell further. Iso the
  // plan-perpendicular corridor above, without a plan.
  let touchRunYaw = null;
  // Scoped to walled corridors (a raised flank cell beside the
  // landing cell): on open rugged ridges every hop touchdown is a
  // member-cell landing and this scoring would re-aim the mob along
  // the ridge for the whole hop window (the landBearing pacing trap).
  const flankRaised = (() => {
    const hereY = commitStanceCellY(mob);
    if (hereY == null) return false;
    const fcx = Math.floor(mob.pos.x), fcz = Math.floor(mob.pos.z);
    return [[1, 0], [-1, 0], [0, 1], [0, -1]].some(([dx, dz]) => {
      const lvl = datumCellAt(mob, fcx + dx + 0.5, fcz + dz + 0.5);
      return lvl != null && lvl > hereY;
    });
  })();
  if (!mob.nav?.plan && !mob.lane && supported && flankRaised && (mob._hopDirT ?? 0) > 0 && mob._hopDirYaw != null
    && mob._onewide && !mob._onewide.seamOnly && (landTargetNear || (mob._hopConsumedT ?? 0) > 0) && sense.opens.length) {
    touchRunYaw = corridorRunYaw(sense.opens, null, true);
    // Walled-corridor scope: the scored run must itself read tunneled
    // (neither flank fully open) — rugged ridge touchdowns are member
    // landings too, and scoring them re-aims the mob along the ridge
    // for the whole hop window (the pacing trap).
    if (touchRunYaw != null && !segmentTunneled(mob.pos.x, mob.pos.z, touchRunYaw, sense.cellFree)) touchRunYaw = null;
    // Persist for junction re-picks while the touchdown window is
    // fresh: once the lane engages, the fresh-only scoring above
    // stops, and a random draw could still flip the axis at the
    // landing cell's lock expiry.
    if (touchRunYaw != null) { mob._touchRunYaw = touchRunYaw; mob._touchRunCell = [Math.floor(mob.pos.x), Math.floor(mob.pos.z)]; }
  }
  if ((mob._hopDirT ?? 0) <= 0) { mob._touchRunYaw = null; mob._touchRunCell = null; }
  const touchStamp = mob._touchRunYaw != null && mob._touchRunCell && mob._touchRunCell[0] === Math.floor(mob.pos.x) && mob._touchRunCell[1] === Math.floor(mob.pos.z) ? mob._touchRunYaw : null;
  const refYaw = mob.nav?.plan ? (planCorridor && planCorrYaw != null ? planCorrYaw : Math.atan2(mob.nav.plan.x, mob.nav.plan.z)) : (touchRunYaw ?? touchStamp ?? landBearing ?? landRefYaw ?? mob.yaw);
  const nearestOpenOf = (s, ref = refYaw) => s.opens.length
    ? s.opens.reduce((a, b) => yawDiff(a, ref) < yawDiff(b, ref) ? a : b) : null;
  // Seam membership is LATENT for cardinal traffic: a seam-only member
  // (wide corner cell) whose nearest open is cardinal is plain platform
  // traffic, not rail traffic — it keeps tryPreLane (latches, shore hops)
  // and the roam drive exactly like a non-member, instead of engaging a
  // cardinal lane only to tunnel-drop it at the seam cell and re-decide
  // through exitMouth with a randomized heading. Only a diagonal-aligned
  // heading (or a stall on the seam cell, below) activates the seam lane.
  const preAxis0 = nearestOpenOf(sense);
  const [pax0, paz0] = preAxis0 != null ? stepVec(preAxis0) : [0, 0];
  const seamLatent = !!mob._onewide?.seamOnly && preAxis0 != null && !(pax0 && paz0);
  // 1-wide membership outranks the wall-follow lottery at engagement: a
  // (non-latent) member is lane-engaged below from its own sense, never
  // erected as a touch ride. Non-members — and latent seam traffic —
  // keep tryPreLane (shore hops, frontal/flank latches, guided handoffs).
  const pre = (mob._onewide && !seamLatent) ? undefined : tryPreLane(mob, dt, supported, floating, sense, rand);
  let engagedNow = false;
  if (pre === "touch") {
    // Contact latch erected the lane: sense again along it, virtual wall up.
    sense = senseLane(mob, supported, floating);
    // Plan priority: a ride latched across the planned line is dropped
    // at once — the plan's steering owns the mob.
    if (planVetoesRail(mob, mob.lane?.axis)) {
      dropRail(mob);
      return false;
    }
    // A peer already rides this exact line close by (abreast latch onto one
    // body): declining the latch routes around instead of grinding onto the
    // peer — the peer-aware slide below would only refuse the convergence,
    // leaving two rides erected on one line. Entry commits never decline
    // (the claim system serializes mouths; see entry.js).
    if (peers && mob.roam?.entry !== true && lineClaimedByPeer(mob, peers)) {
      dropFollowLine(mob);
      dropLane(mob);
      mob.followCool = FOLLOW_COOL;
      return false;
    }
    engagedNow = true;
  } else if (pre !== undefined) return pre;
  // Junction draws come from the mob's own stream (seeded once below), not
  // the ambient rand: roam refactors can never reshuffle junction outcomes.
  const jrng = mobStream(mob, "jrng", rand);
  const cx = Math.floor(mob.pos.x), cz = Math.floor(mob.pos.z);
  const prevAxis = mob.lane ? mob.lane.axis : null;
  // Seam-only engagement (ctx.seamOnly — wide seam cell): only a
  // diagonal-aligned heading engages the seam lane (chained seams never
  // stall between crossings); cardinal traffic stays latent (above).
  // One exception: a body stalled on the seam cell (the corner point,
  // where the axis-separated roam drive is refused on both axes into
  // the lateral void corners) takes the nearest diagonal seam open
  // once the stillness clock trips — the stall itself is the commit to
  // cross, bounded by STUCK_T instead of a re-decide lottery.
  const seamOnly = !!mob._onewide?.seamOnly;
  if (mob._onewide && !mob.lane && sense.opens.length > 0) {
    let axis = nearestOpenOf(sense);
    let [sx, sz] = stepVec(axis);
    if (seamOnly && !(sx && sz)) {
      const stalled = (mob.stuckT ?? 0) > STUCK_T;
      const diagOpens = sense.opens.filter((o) => { const [dx, dz] = stepVec(o); return dx && dz; });
      const diag = stalled && diagOpens.length
        ? diagOpens.reduce((a, b) => yawDiff(a, refYaw) < yawDiff(b, refYaw) ? a : b) : null;
      if (diag != null) { axis = diag; [sx, sz] = stepVec(axis); }
    }
    if (!(seamOnly && !(sx && sz))) {
      const pt = (sx && sz) ? seamPoint(cx, cz, sx, sz) : null;
      if (!pt || !seamLocked(mob, pt.x, pt.z)) {
        mob.lane = {axis, entry: oppositeWind(axis), lockX: null, lockZ: null};
        if (pt) lockSeamPoint(mob, pt.x, pt.z);
      }
    }
  }
  // A one-cell jog can enter its next corner before the old lock expires.
  // Null cannot collide with a real negative-coordinate junction cell.
  if (mob._onewide?.closed && mob.lane && !sense.opens.some(d => yawDiff(d, mob.lane.axis) < 1e-6)) {
    mob.lane.lockX = null; mob.lane.lockZ = null;
  }
  // R8: a yielding mob turns around once, in place, and walks back along
  // the rail (the reversal rides the same lock-turn as a dead-end U-turn).
  const ow = mob._onewide;
  if (ow?.yieldFlip) {
    ow.yieldFlip = false;
    const ahead = mob.lane?.axis ?? ow.axis;
    const back = ow.yieldAxis ?? oppositeWind(ahead);
    mob.lane = { axis: back, entry: ahead, lockX: cx, lockZ: cz };
    mob.noseTurn = { axis: back, lockX: cx, lockZ: cz, x: mob.pos.x, z: mob.pos.z };
    { const turn = turnState(mob); turn.from = null; turn.t = 0; }
  }
  const reversing = mob._onewide?.closed || (ow?.yieldT ?? 0) > 0;
  const turning = reversing && mob.noseTurn && mob.lane && yawDiff(mob.yaw, mob.noseTurn.axis) > 0.1;
  // Junction preference, one computation: a nav plan outranks; else at
  // a seam-incident cell the draw is heading-aligned — the axis the
  // lane carries into the cell (just pre-engaged, incoming, or a yield
  // flip's back axis, all read off the live lane after the flip above)
  // — so a seam crossing chains like a corridor segment (continuation
  // diagonal or the forward cardinal into the next surface) instead of
  // randomizing against the heading and dropping at the tunnel gate,
  // and cardinal traffic across a surface corner never randomizes onto
  // the seam. Elsewhere (plain rail cells) the ordinary draw stands.
  let junctionPref = mob.nav?.plan ?? null;
  if (planCorridor && planCorrYaw != null) {
    const [cpx, cpz] = stepVec(planCorrYaw);
    const cl = Math.hypot(cpx, cpz) || 1;
    junctionPref = { x: cpx / cl, z: cpz / cl };
  }
  if (!junctionPref && (touchRunYaw ?? touchStamp) != null) {
    const [tpx, tpz] = stepVec(touchRunYaw ?? touchStamp);
    const tl = Math.hypot(tpx, tpz) || 1;
    junctionPref = { x: tpx / tl, z: tpz / tl };
  }
  // Fresh touchdown with its target already consumed (the landing
  // cell was the goal): the way on is the tunnel continuation, not
  // the hop direction ground into by the lock — pick the junction
  // open with the longest datum run (the through-tunnel over the
  // dead-end stub back past the mouth) instead of the random draw
  // that strands a perpendicular landing facing the tunnel wall.
  if (!junctionPref && (mob._hopDirT ?? 0) > 0 && mob._hopDirYaw != null && mob.lane && (landTargetNear || (mob._hopConsumedT ?? 0) > 0)) {
    const opts = junctionOptions(sense.opens, mob.lane.entry);
    let best = null, bestRun = -1;
    for (const o of opts) {
      const [odx, odz] = stepVec(o);
      let run = 0;
      for (let s = 1; s <= 40; s++) { if (!sense.cellFree(cx + odx * s, cz + odz * s)) break; run++; }
      if (run > bestRun) { bestRun = run; best = o; }
    }
    if (best != null && bestRun > 0) {
      const [bx2, bz2] = stepVec(best);
      const l2 = Math.hypot(bx2, bz2) || 1;
      junctionPref = { x: bx2 / l2, z: bz2 / l2 };
    }
  }
  if (!junctionPref && landBearing != null) {
    junctionPref = { x: Math.sin(landBearing), z: Math.cos(landBearing) };
  }
  if (!junctionPref && mob._onewide?.atSeam && mob.lane) {
    const [px2, pz2] = stepVec(mob.lane.axis);
    // A diagonal lane at a seam cell with a live target turns toward
    // the target (the bearing recomputes every tick, so a zigzag route
    // turns at every interior cell); only without a target does the
    // lane axis itself carry the preference (straight-through).
    if (px2 && pz2 && mob.target) {
      const bdx = mob.target.x - mob.pos.x, bdz = mob.target.z - mob.pos.z;
      const bl = Math.hypot(bdx, bdz);
      if (bl > 0.1) junctionPref = { x: bdx / bl, z: bdz / bl };
    }
    if (!junctionPref) {
      const l = Math.hypot(px2, pz2) || 1;
      junctionPref = { x: px2 / l, z: pz2 / l };
    }
  }
  // Corridor-end exit, iso the plan-hop yield above: at the last flat
  // cell of the lane's run, a perpendicular climb that validates from
  // here (shoreHopFromCell toward a higher datum cell) is the way on —
  // the lane yields instead of dead-end U-turning back up the strip,
  // and the scan/dock owns the hop next tick (yellow installs it,
  // nav docks it). Mid-run the forward cell reads flat and nothing
  // yields; true tunnel dead ends offer no validating perpendicular.
  if (mob.lane && mob._onewide && !mob._onewide.seamOnly && mob.followLine?.touch !== true) {
    const [lax2, laz2] = stepVec(mob.lane.axis);
    // Scoped to drop-off ends (the forward read opens over the edge
    // while no flat cell continues): a walled dead end keeps its
    // ordinary U-turn — the perpendicular hop there is a shortcut
    // that delays the pocket/gridlock exits the lane already owns.
    if (!sense.cellFree(cx + lax2, cz + laz2) && sense.opens.some((o) => yawDiff(o, mob.lane.axis) < 1e-6)) {
      const hereY = commitStanceCellY(mob);
      let perp = null;
      for (const py of [mob.lane.axis + Math.PI / 2, mob.lane.axis - Math.PI / 2]) {
        const [px2, pz2] = stepVec(py);
        const lvl = datumCellAt(mob, cx + px2 + 0.5, cz + pz2 + 0.5);
        if (lvl != null && hereY != null && lvl > hereY
          && shoreHopFromCell(mob, px2, pz2, cx, cz)) { perp = { py, px: px2, pz: pz2, lvl }; break; }
      }
      if (perp) {
        // No plan: hand the hop to the yellow dock as a fabricated step
        // commit on the landing cell — alignment, stance shuffle/probe
        // and install are the ordinary step machinery, iso a scan take.
        // With a plan the lane simply yields and the nav dock owns it.
        if (!mob.nav?.plan) {
          installStepCommit(mob, { x: cx + perp.px + 0.5, z: cz + perp.pz + 0.5, y: perp.lvl, cx: cx + perp.px, cz: cz + perp.pz, yaw: perp.py, sign: 1 }, perp.py);
        } else {
          dropLane(mob);
        }
        return false;
      }
    }
  }
  const res = turning
    ? { lane: { ...mob.lane, axis: mob.noseTurn.axis, entry: oppositeWind(mob.noseTurn.axis) }, event: "lock-turn" }
    : updateLane(mob.lane, cx, cz, mob.yaw, sense.opens, sense.walled, jrng, junctionPref);
  if (!res.lane) { dropLane(mob); return false; }
  mob.lane = res.lane;
  // Engagement needs true flanks: both adjacent lateral cells blocked.
  // Fat body probes clipping opposite corners (door-jamb corners, terrain
  // slopes, junction mouths) read walled without any flanking wall — an
  // engage there erects a false rail that drops a tick later into an
  // exit-tunnel parade. True 1-wide cells (solid or drop both sides) and
  // dead-end mouths pass unchanged; lone walls and open corners never did.
  if (res.event === "engage") {
    const [gax, gaz] = stepVec(res.lane.axis);
    // Diagonal engage: the flanks are the two corner cells of the 2x2
    // (the lateral offsets below would read the diagonal continuation
    // cells, flat on a checkerboard lattice — a false open flank).
    const flankOpen = (gax && gaz)
      ? (sense.cellFree(cx + gax, cz) || sense.cellFree(cx, cz + gaz))
      : (sense.cellFree(cx + gaz, cz - gax) || sense.cellFree(cx - gaz, cz + gax));
    if (flankOpen) {
      dropLane(mob);
      return false;
    }
  }
  // A committed (violet) mob never engages backward: a nose wedged on a
  // hole edge can read forward-blocked with walled flanks, and the raw
  // engage would point the lane back out — a demi-tour while violet. The
  // direct walk (stall → hole-ward ride) owns the mouth instead. Locked
  // smooth threads keep the same veto (a backward rail would unwind the
  // thread the arrival just opened — the commit, not the rail, owns the
  // line until arrival closes it).
  if (res.event === "engage" && (mob.roam?.entry || mob.roam?.smooth) && mob.target) {
    const [gax, gaz] = stepVec(res.lane.axis);
    if (gax * (mob.target.x - mob.pos.x) + gaz * (mob.target.z - mob.pos.z) <= 0) {
      dropLane(mob);
      return false;
    }
  }
  // A rail engage running back into the cooled mouth is refused the same
  // way: the mob just threaded it, and the cooldown gates re-draws but no
  // raw engage — without this an obstacle U-turn re-rails straight back in
  // with no draw at all.
  if (res.event === "engage" && exitIsCooled(mob, res.lane.axis)) {
    dropLane(mob);
    return false;
  }
  const touchRide = mob.followLine?.virtual === true && mob.followLine.touch === true && prevAxis != null;
  // Pinned rigs (tests) ride forever: always latch, never expire. The game
  // budget below only runs unpinned.
  const rideExits = touchRide && mob.pinWallRide !== true;
  // Floating blocked-exit hold: a touch ride latched because the exit
  // bearing is solid-blocked keeps riding while the bearing stays blocked
  // (quitting on the roam clock mid-rounding hands the re-latch roulette
  // a wander instead of the way around) — the budget below resumes once
  // the bearing walks free or a hop validates. Capped, so a fully boxed
  // float still hands back through the normal release.
  if (rideExits && floating && mob.target != null && !mob.hop
    && (mob.followLine.holdT ?? 0) < 15) {
    const hbx = mob.target.x - mob.pos.x, hbz = mob.target.z - mob.pos.z;
    if (hbx * hbx + hbz * hbz > 1e-8) {
      const hb = Math.atan2(hbx, hbz);
      const hs = Math.max(1e-4, (mob.speed ?? 1) * dt);
      const hBlocked = !makeStepOk(mob, supported, floating, mob.nose.along, mob.yaw)(
        mob.pos.x + Math.sin(hb) * hs, mob.pos.z + Math.cos(hb) * hs);
      if (hBlocked && shoreExitTarget(mob, Math.sin(hb), Math.cos(hb)) == null) {
        mob.followLine.t = 0;
        mob.followLine.holdT = (mob.followLine.holdT ?? 0) + dt;
      }
    }
  }
  // Ride budget expiry (game only; pinned rigs ride forever): the
  // roam-clock span ran out — leave 45° away from the wall, or keep
  // riding with a short extension when boxed in (never quit into a wall).
  // A guided (violet) ride never quits away from its hole: release to the
  // direct entry walk (re-armed) and re-approach instead.
  if (rideExits && (mob.followLine.t ?? 0) >= (mob.followLine.wallSpan ?? Infinity)) {
    if (guidedActive(mob)) {
      dropFollowLine(mob);
      dropLane(mob);
      mob.followCool = FOLLOW_COOL;
      mob.roam.stallT = 0;
      mob.roam.latchTried = false;
      return false;
    }
    // Plan priority: the budget's away-quit (45°/90° off the wall) would
    // leave the planned line — the ride ends here instead and the plan's
    // steering takes over.
    if (mob.nav) {
      dropRail(mob);
      return false;
    }
    let h = wallQuitHeading(mob, supported, floating);
    if (h != null && wallQuitCommit(mob, h, rand, pickTarget)) return false;
    mob.followLine.t = 0; mob.followLine.wallSpan = 2;
  }
  // Single tunnel rule behind every non-touch lane (see laneTunneled):
  // a draw into a room, widening, or field releases to roam instead of
  // locking a red lane into the open. Dead-end seeks and touch rides keep
  // their own hold rules below.
  const tunneledFor = (event, axis) =>
    laneTunneled(event, axis, sense.walled, mob.pos.x, mob.pos.z, sense.cellFree);
  if (!touchRide && (res.event === "engage" || res.event === "cruise" || res.event === "junction" || res.event === "lock-turn")) {
    // Strict 1-wide hold (see above): a lane cruising where neither flank
    // reads blocked (single-wall walks, widenings, room crossings) drops
    // to roam instead of persisting.
    // A closed 1-wide rail has no mouth: its ends are dead ends, not exits
    // into open ground. Releasing it there would drop the mob out of the
    // corridor (and take the 1-wide red with it), so the rail stays and
    // the dead-end seek turns the mob around inside it. A live 1-wide
    // meeting holds the rail the same way: the window (or its settle
    // tail, or a 1-wide meeting) owns the crossing, and releasing
    // mid-brush would strand the sidestepped body where no roam step can
    // leave — the offset clears through the ordinary ramp once the pair
    // parts, and the next tick's hold re-polls the release.
    if (!tunneledFor(res.event, res.lane.axis) && !mob._onewide?.closed &&
        !passSlideActive(mob) && !(mob._passSide ?? 0)) {
      dropLane(mob);
      mob.followLine = null;
      // Hold the next latch off so the exit walks clear of the wall
      // ends instead of flank-grazing straight back (mouth oscillation).
      mob.followCool = FOLLOW_COOL;
      // Rail released at a tunnel mouth: the unified mouth exit (wall-follow
      // arms vs free roam, 1-wide and 2-wide alike) — never back inside —
      // unless an entry commit owns the mob (its goal-directed walk survives
      // over the exit draw). The exit runs along the incoming travel (a
      // junction arm points back into the mouth complex — straightening it
      // exits the tunnel instead of shuttling its arms); engages with no
      // incoming lane keep the arm.
      if (mob.roam?.entry) {
        // The stall may re-accrue from the new spot (the hole can be
        // re-approachable from there), so re-arm the stall path.
        mob.roam.stallT = 0;
        mob.roam.latchTried = false;
        return false;
      }
      const relAxis = prevAxis ?? res.lane.axis;
      // Refresh the existing gate only: a release never introduces a new
      // mouth key (a mob spawned or railed inside a tunnel never threaded
      // its exit — keying it would veto the way out itself). Threaded
      // mouths already carry their key from the passage close above.
      const relKey = releaseMouthKey(mob, relAxis);
      const keepKey = relKey != null &&
        (relKey === mob.entryCoolKey || relKey === mob.passage?.key) ? relKey : null;
      return exitMouth(mob, relAxis, dt, supported, floating, rand, pickTarget, sense,
        keepKey != null ? { key: keepKey } : undefined);
    }
  }
  // Anchored turn approach in progress: hold the lane and let
  // blendTurn walk the approach bearing — take re-decisions frozen
  // so the approach cannot cross a decision boundary mid-turn (on
  // corner-touching geometry that flip picks the wrong arm). The same
  // freeze covers the tick a swing lands off-line: re-anchor there
  // first, or the follow-exit re-decide below drops the ride before
  // the straight-line stamp further down ever runs.
  const approaching = anchorApproaching(mob);
  const swinging = !!turnState(mob).anchor && turnState(mob).t < 1 && turnState(mob).from != null &&
    Math.abs(normYaw(mob.lane.axis - turnState(mob).from)) > 1e-6;
  const landedOffLine = !approaching && !swinging && pureBlue(mob, floating) && turnState(mob).anchor &&
    turnState(mob).t >= 1 && blueLineOffset(mob) > TURN_ANCHOR_TOL * 2 &&
    !blueSlideAllowed(mob, peers, floating);
  if (approaching || swinging || landedOffLine) {
    if (landedOffLine) {
      if (steppedFaceAhead(mob) ||
          !wallContinuesAhead(mob, mob.lane.axis, normYaw(mob.lane.axis - (mob.followLine.rel ?? 1) * Math.PI / 2), mob.followLine.face)) {
        { const turn = turnState(mob); turn.anchor = null; turn.pinch = true; }
      } else {
        const [rax, raz] = stepVec(mob.lane.axis);
        beginTurn(mob, reanchorPoint(mob), mob.lane.axis, rax, raz, { floating, clearTol: 0.02 });
      }
    }
    res.event = "lock-turn";
    res.lane = mob.lane;
  } else if (res.event === "uturn") {
    // A committed mob never flips 180°: convert to a hole-ward guided
    // ride (violet survives on the guide key), else release to the direct
    // walk and keep pushing — the stall path converts it next, the
    // backstop exits forward. Only a boxed mob with no latchable wall
    // falls through to the seek below.
    if (guidedActive(mob)) {
      if (entryStallLatch(mob, dt, supported, floating, rand)) {
        res.lane = mob.lane;
        res.event = "lock-turn";
      } else {
        dropFollowLine(mob);
        dropLane(mob);
        mob.followCool = FOLLOW_COOL;
        mob.roam.stallT = 0;
        mob.roam.latchTried = false;
        return false;
      }
    } else {
    // Inner corner: the nose met the perpendicular arm of
    // the same wall — the phantom-masked side mouth reads shut, so the
    // classifier reports a dead end. Turn into the arm (same wall, same
    // relative side, blue stays on) instead of flipping; true dead ends
    // and pocket backs have no walkable arm and keep the seek below. A
    // liquid-faced ride never turns: drop and re-decide instead.
    if (touchRide && mob.followLine?.liquidFace === true) return releaseLiquidRide(mob);
    const inner = touchRide ? innerTurn(mob, prevAxis, supported, floating) : null;
    // The dead-end flip is a lane take like any other: the plan veto
    // (and its corridor stand-down) judges it here, since seekDeadEnd
    // returns before the last-word veto below — at a strip end whose
    // plan hop now validates, the flip would otherwise bounce the mob
    // back up the corridor forever instead of handing over to the plan.
    if (inner == null && !planCorridor && planVetoesRail(mob, mob.lane?.axis)) {
      dropRail(mob);
      return false;
    }
    if (inner == null) return seekDeadEnd(mob, dt, supported, floating, peers, rand);
    mob.lane = { axis: inner.axis, entry: oppositeWind(inner.axis), lockX: cx, lockZ: cz };
    if (inner.anchorPt) {
      const [pdx, pdz] = stepVec(prevAxis);
      beginTurn(mob, inner.anchorPt, inner.axis, pdx, pdz, { continues: !inner.pinchTurn, floating });
    }
    mob.followLine = inner.followLine;
    mob.stuckT = 0;
    mob.turnHold = TURN_HOLD_TICKS;
    res.event = "junction";
    res.lane = mob.lane;
    }
  } else if (mob.turnHold > 0 && mob.followLine?.virtual === true && mob.followLine.touch === true) {
    // Fresh touch-ride turn: hold the new lane while the blend arc
    // completes — the router would otherwise re-decide mid-arc and flip
    // back onto the old wall. U-turns still decide fresh above.
    mob.turnHold--;
    mob.lane = { axis: mob.followLine.axis, entry: oppositeWind(mob.followLine.axis), lockX: cx, lockZ: cz };
    res.event = "lock-turn";
    res.lane = mob.lane;
  } else if (touchRide && (res.event === "junction" || res.event === "cruise" || res.event === "lock-turn")) {
    // Wall ride through a junction, along a straight, or holding a locked
    // cell: keep the same physical wall instead of the random draw (a
    // locked touch lane re-measures too — holding it blind would grind a
    // blocked nose until the stall guard trips; the measure below decides
    // every tick and is deterministic, so steady geometry holds steady).
    // Every exit is measured on the real wall — the phantom-masked classifier
    // votes never gate the decision, so tips and inner arms resolve the
    // tick the geometry changes under the mob. Wall truly ended: round the
    // corner onto a carried line (same hold as inner corners) and keep
    // following — dropping to a blind roam commit here arcs away from the
    // face and wedges the nose on the tip instead of hugging it. Blocked
    // nose means a corridor situation (jog, notch), so a tunneled lane
    // keeps driving; anything else releases to roam now. A liquid-faced
    // ride that turned (the followExit take left the entry axis) drops
    // here instead of adopting the corner: same re-decide as every other
    // liquid corner.
    const keep = followExit(mob, prevAxis, supported, floating);
    if (keep && keep.axis !== prevAxis && mob.followLine?.liquidFace === true) {
      return releaseLiquidRide(mob);
    }
    // Seam take (see seamExitAxis): the gated diagonal at ±45° is a
    // valid wall-follow exit when no straight keep into a flat ahead
    // cell holds — convert to a locked seam lane here.
    const seamAxis = seamExitAxis(mob, prevAxis, keep);
    if (seamAxis != null) {
      const [ssx, ssz] = stepVec(seamAxis);
      const tcell = { x: mob._onewide.cell[0] + ssx, z: mob._onewide.cell[1] + ssz };
      if (planVetoesRail(mob, seamAxis) || (mob.nav && !navCellOnPath(mob, tcell.x, tcell.z))) {
        dropRail(mob);
        return false;
      }
      dropFollowLine(mob);
      mob.lane = { axis: seamAxis, entry: oppositeWind(seamAxis), lockX: cx, lockZ: cz };
      { const pt = seamPoint(cx, cz, ssx, ssz); lockSeamPoint(mob, pt.x, pt.z); }
      res.event = "lock-turn";
      res.lane = mob.lane;
    } else if (!keep) {
    let corner = sense.fwdOpen && mob.followLine?.liquidFace !== true ? cornerTurn(mob, prevAxis) : null;
    // Same wall only: corner rounding onto a disconnected wall (past
    // the tip, across open field) is a switch — refuse it and let the
    // in-place U-turn below keep the ride on its own wall instead.
    if (corner != null && !connectedTake(mob, prevAxis, corner.cell)) corner = null;
    // Fresh out of a 2-wide: refuse an unwalkable take (same rule as the
    // early tip take and the forced exits below — the wall measurement
    // alone can admit a take the body cannot round, like a door-jamb
    // corner the arc clips, wedging the ride instead of turning it). The
    // take falls through to the fresh hold-straight below, which walks
    // clear of the jamb and re-measures the turn with clearance instead
    // of grinding in place. Walkable takes still turn at once; outside
    // the fresh window nothing changes.
    if (corner != null && freshFromMouth(mob) && !takeWalkable(mob, corner.axis, supported, floating)) corner = null;
    if (corner != null) {
      // Plan priority: a corner that leaves the planned line is not
      // taken — the ride ends and the plan's steering owns the mob.
      if (planVetoesRail(mob, corner.axis) ||
        (mob.nav && !navCellOnPath(mob, corner.cell.x, corner.cell.z))) {
        dropRail(mob);
        return false;
      }
      adoptCornerTurn(mob, corner, cx, cz, res, floating);
    } else if (sense.fwdOpen) {
        // A liquid-faced ride never U-turns or holds straight here: drop
        // and re-decide, so the corner can face the mob into the water.
        if (mob.followLine?.liquidFace === true) return releaseLiquidRide(mob);
        // A guided (violet) ride that lost its wall never U-turns in
        // place. Rides can never turn into a hole (no wall to hug past the
        // jamb), so a hole within stride reach on a walkable segment docks:
        // drop the ride and finish on the direct walk. Otherwise the hole
        // is still a walk off the line — hold straight along it (the stale
        // face only biases the pull, the virtual wall only applies inside
        // the corridor) until the segment walks or the wall resumes. The
        // direct walk stays out of it until then: releasing early would
        // wedge the nose on the jamb the ride is still aligning past.
        if (guidedActive(mob)) {
          if (guidedDock(mob)) return false;
          mob.lane = { axis: prevAxis, entry: oppositeWind(prevAxis), lockX: cx, lockZ: cz };
          mob.stuckT = 0;
          res.event = "lock-turn";
          res.lane = mob.lane;
        } else if (freshFromMouth(mob) || backIsCooled(mob, prevAxis)) {
          // Just threaded a 2-wide (committed through it), or the way back
          // runs into the cooled mouth: never U-turn back into it — hold
          // straight along the exit line until the next wall takes over or
          // the budget owns the release (the stale face only biases the
          // pull, like the guided hold above). The per-mouth cooldown still
          // gates re-draws after the fresh window lapses.
          mob.lane = { axis: prevAxis, entry: oppositeWind(prevAxis), lockX: cx, lockZ: cz };
          mob.stuckT = 0;
          res.event = "lock-turn";
          res.lane = mob.lane;
        } else if (wallGone(mob, prevAxis)) {
          // The followed wall vanished mid-ride (mined block, blasted wall
          // block): no face alongside nor ahead, no tip behind, no corner
          // to round — abandon to free roam instead of U-turning on a ghost
          // line (which shakes and crawls). Doors/gaps resuming within two
          // cells, tip ends and corners never reach here.
          dropRail(mob);
          return false;
        } else {
          // No solution with the way ahead open: U-turn in place and keep
          // the line (never drop) — the way back re-measures every tick, so
          // a face back in range turns the ride around again instead of
          // pacing or leaving.
          // The cell lock forces at least one cell of travel before the next
          // decision (no same-tick flip-flop).
          mob.lane = { axis: oppositeWind(prevAxis), entry: prevAxis, lockX: cx, lockZ: cz };
          mob.stuckT = 0;
          res.event = "uturn";
          res.lane = mob.lane;
        }
      } else {
        dropFollowLine(mob);
        // Handing the corridor back to the rail: the kept lane must itself
        // satisfy the tunnel rule this same tick — otherwise a red lane
        // cruises one tick in the wide before the next tick's hold drops
        // it. Blocked nose means a corridor situation (jog, notch), so a
        // tunneled lane keeps driving; anything else releases to roam now.
        if (!tunneledFor(res.event, mob.lane.axis)) {
          dropLane(mob);
          mob.followCool = FOLLOW_COOL;
          return false;
        }
      }
    } else {
      // Wall ends within lookahead while still alongside: round the tip
      // now (body straddling it) instead of parading to the walkability
      // edge — the straight-keep would otherwise hold until the wall
      // physically ends beside the mob. tipOuterCorner only admits the
      // exact take the late path would adopt (same line, same continuity
      // gates) plus a walkability probe; anything else keeps the legacy
      // straight.
      let corner = null;
      // Liquid-faced rides never take the early tip: the straight keep
      // below parades to the wall end and the wall-ended branch releases.
      if (keep.axis === prevAxis && wallEndsAhead(mob, prevAxis) && sense.fwdOpen
        && keep.followLine?.liquidFace !== true) {
        const early = tipOuterCorner(mob, prevAxis);
        if (early != null && takeWalkable(mob, early.axis, supported, floating)) corner = early;
      }
      if (corner != null) {
        // Plan priority: the tip take must serve the planned line too.
        if (planVetoesRail(mob, corner.axis) ||
          (mob.nav && !navCellOnPath(mob, corner.cell.x, corner.cell.z))) {
          dropRail(mob);
          return false;
        }
        adoptCornerTurn(mob, corner, cx, cz, res, floating);
      } else {
        // Plan priority: the wall's own exit must serve the planned line
        // — a ride that would walk off the plan ends here instead.
        if (planVetoesRail(mob, keep.axis)) {
          dropRail(mob);
          return false;
        }
        mob.lane = { axis: keep.axis, entry: oppositeWind(keep.axis), lockX: cx, lockZ: cz };
        if (keep.anchorPt) {
          const [pdx, pdz] = stepVec(prevAxis);
          beginTurn(mob, keep.anchorPt, keep.axis, pdx, pdz, { continues: !keep.pinchTurn, floating });
        }
        mob.followLine = keep.followLine;
      }
    }
  }
  // Plan priority (last word): a rail that runs against the planned line
  // is dropped — the plan's steering owns the mob. A rail that agrees
  // with the plan stays: in a 1-wide corridor, riding the wall IS the
  // path. The plan-perpendicular corridor above is the one stand-down:
  // the plan move itself does not validate from this cell, so dropping
  // the corridor lane only re-forms it next tick.
  if (planVetoesRail(mob, mob.lane?.axis) && !(planCorridor && mob.followLine?.touch !== true)) {
    dropRail(mob);
    return false;
  }
  // Fresh engagement (a lane erected this tick from lane-less): build
  // the turn-in as a junction-style anchored turn onto the new line
  // (see blendTurn/beginTurn) — the anchor sits on the line a short
  // stride ahead of the mob's projection, backed off along the exact
  // heading so the arc's lateral drift lands on the line, not past
  // it. Stepped face ahead (teeth/diagonal steps within a few cells):
  // the anchored approach lands off-line there and the straight keep
  // collapses — pinch mode (marker swing + legacy slide) instead.
  if (engagedNow && mob.lane && mob.followLine?.touch === true && !turnState(mob).anchor) {
    const [ax, az] = stepVec(mob.lane.axis);
    const line = mob.followLine.line + (mob._lineOff ?? 0);
    const pt = ax !== 0
      ? { x: mob.pos.x + ax * ENGAGE_ANCHOR_AHEAD, z: line }
      : { x: line, z: mob.pos.z + az * ENGAGE_ANCHOR_AHEAD };
    const hx = Math.sin(mob.yaw), hz = Math.cos(mob.yaw);
    beginTurn(mob, pt, mob.lane.axis, hx, hz, { continues: !steppedFaceAhead(mob), floating });
  } else if (pureBlue(mob, floating) && mob.lane && mob.followLine?.touch === true && !turnState(mob).anchor &&
             !blueSlideAllowed(mob, peers, floating)) {
    // Straight-line re-anchor: a pure ride never slides back onto its
    // line, so an offset past twice the anchor tolerance (swing drift,
    // a shove) is walked off as a small anchored S-curve instead — an
    // approach to a point on the line ahead, then the swing back onto
    // the axis there. Displacement stays along the yaw throughout.
    if (blueLineOffset(mob) > TURN_ANCHOR_TOL * 2) {
      if (steppedFaceAhead(mob) ||
          !wallContinuesAhead(mob, mob.lane.axis, normYaw(mob.lane.axis - (mob.followLine.rel ?? 1) * Math.PI / 2), mob.followLine.face)) {
        turnState(mob).pinch = true;
      } else {
        const [rax, raz] = stepVec(mob.lane.axis);
        beginTurn(mob, reanchorPoint(mob), mob.lane.axis, rax, raz, { floating, clearTol: 0.02 });
      }
    }
  }
  blendTurn(mob, dt, res);
  return cruiseLane(mob, dt, supported, floating, res, rand, peerGate, peers, turnGate);
}

// Lane sensing: body-only direction probes (footNose 0, no nose disc — the
// classifier asks which cells fit the body, so 1-cell arms ending in a wall
// still read open), the width-aware exit set, and the forward opening.
// The virtual wall (when a line rides along) synthesizes the far side, so
// an open wall reads exactly like a 1-wide corridor.
// descendOk gates pit mouths: a legal drop into a local minimum reads as a
// wall (the drives below refuse it too), so the lane U-turns at the lip
// instead of cruising in. The drives keep the real nose reach.
function senseLane(mob, supported, floating) {
  // A 1-wide member probes on the 8-wind grid (its lane may run diagonal);
  // everyone else keeps the cardinal probe exactly as before.
  const axisProbe = mob.lane ? mob.lane.axis
    : (mob._onewide ? snapWind8(mob.yaw) : snapCardinal(mob.yaw));
  const fitBody = (yaw) => {
    // Same passing grace as the drives: an offset shoulder grazes the
    // wall, so the classifier must read the shrunk body too — otherwise
    // the grazed forward probe fakes a dead end and the lane U-turns
    // mid-crossing (rail flip-flop). Window/settle state comes from the
    // last tick, which is exactly the pose being sensed.
    const base = makeStepOk(mob, supported, floating, 0, yaw, 0, wallShrink(mob));
    return wrapStepOk(mob, (nx, nz) => base(nx, nz) && descendOk(mob, nx, nz));
  };
  const pointFree = (nx, nz, dirYaw) => fitBody(dirYaw)(nx, nz);
  // A 1-wide member senses flat: opens are exact-datum neighbours
  // only, so drop flanks (muret tops, ledge strips, terraces) read
  // walled and the lane engages there like in a tunnel. Non-members
  // keep the legacy legal-drop reading.
  const cellFreeReal = mob._onewide
    ? makeCellFree(mob, mobFloatDrive(mob, floating), false, true)
    : makeCellFree(mob, mobFloatDrive(mob, floating));
  const v = virtualWall(mob);
  const cellFree = v
    ? (bx, bz) => (v.side * ((v.latIsX ? bx : bz) + 0.5 - v.V) > 0 ? false : cellFreeReal(bx, bz))
    : cellFreeReal;
  const closed = onewideSense(mob);
  const opens = closed ? [...closed.opens] : classifyExits(mob.pos.x, mob.pos.z, axisProbe, pointFree, cellFree);
  // Diagonal rail edges (open rails; closed rails sense them in
  // onewideSense): a gated diagonal neighbour the body fits onto joins
  // the opens alongside the cardinal classification above.
  if (!closed && mob._onewide) {
    // Topology reads from the membership cell: a crossing body's centre
    // may sit in a lateral corner cell while its rail cell is the strip
    // cell under its footprint.
    const cx = mob._onewide.cell?.[0] ?? Math.floor(mob.pos.x);
    const cz = mob._onewide.cell?.[1] ?? Math.floor(mob.pos.z);
    for (const d of WINDS8) {
      const [dx, dz] = stepVec(d);
      if (!dx || !dz) continue;
      if (opens.some(o => yawDiff(o, d) < 1e-6)) continue;
      // diagFreeAt (not diagAt): a diagonal mouth onto flat non-1-wide
      // ground is an exit, exactly like a cardinal flat neighbour.
      // The fit probe reads from the membership centre to the target
      // centre: a body entering the seam cell from its edge would
      // otherwise probe from its live pose into the lateral corner cell
      // (void) and miss the seam entirely.
      if (!mob._onewide.cells.diagFreeAt(cx, cz, dx, dz)) continue;
      if (pointFree(cx + 0.5 + dx, cz + 0.5 + dz, d)) opens.push(d);
    }
  }
  if (closed && mob.lane && yawDiff(mob.yaw, mob.lane.axis) < 0.1 && !hasTurnAhead(mob, axisProbe)) {
    const [fx, fz] = stepVec(axisProbe);
    if (noseBlockedAt(mob, mob.pos.x + fx * mob.speed * SERVO_STEP, mob.pos.z + fz * mob.speed * SERVO_STEP, axisProbe)) {
      const i = opens.findIndex(d => yawDiff(d, axisProbe) < 1e-6);
      if (i >= 0) opens.splice(i, 1);
    }
  }
  if (mob.noseTurn) {
    const turn = mob.noseTurn;
    const sameCell = Math.floor(mob.pos.x) === turn.lockX && Math.floor(mob.pos.z) === turn.lockZ;
    // A short corridor can put both nose stops in the same cell. Hold the
    // actual reversal, then release on travel rather than requiring a cell
    // that the animal's nose cannot reach. Entering a corner releases early.
    // Open members release on alignment too: holding the turn axis in
    // `opens` for the whole lock cell suppresses the far-end flip in a
    // short trench (the mob cruises through the stop clearance to the
    // opposite wall before the seek ever runs).
    const hold = (mob._onewide?.closed || (mob._onewide?.yieldT ?? 0) > 0)
      ? yawDiff(mob.yaw, turn.axis) > 0.1 || (sameCell && Math.hypot(mob.pos.x - turn.x, mob.pos.z - turn.z) < 0.2)
      : sameCell && yawDiff(mob.yaw, turn.axis) > 0.1;
    if (mob.lane && hold) {
      if (!opens.some(d => yawDiff(d, turn.axis) < 1e-6)) opens.push(turn.axis);
    } else mob.noseTurn = null;
  }
  const [pax, paz] = stepVec(axisProbe);
  const fwdOpen = pointFree(mob.pos.x + pax * PROBE_DIST, mob.pos.z + paz * PROBE_DIST, axisProbe);
  // Blocked cardinals: the tunnel gate behind lane engagement, and
  // the strict hold below. Members read the UNION of topology and
  // body-fit: a flank is walled when its cell is not flat (wall,
  // step or any drop — the legacy probes alone read a legal drop-1
  // as passable and refused engagement on every muret top / lone
  // strip) OR when the wrapped point probe itself is blocked (the
  // junction-centre nose geometry that historically held lanes
  // through junction cells, where every arm cell reads flat-free).
  const walled = [];
  if (mob._onewide) {
    const cx = mob._onewide.cell?.[0] ?? Math.floor(mob.pos.x);
    const cz = mob._onewide.cell?.[1] ?? Math.floor(mob.pos.z);
    // Members probe all 8 winds: the tunnel gate of a diagonal lane reads
    // its two lateral diagonal winds (the 2x2 corner cells) as flanks.
    // A diagonal wind is walled when the gated edge does not exist or the
    // body-fit probe onto the diagonal neighbour is blocked.
    for (const d of WINDS8) {
      const [dx, dz] = stepVec(d);
      const blocked = (dx && dz)
        ? (!mob._onewide.cells.diagFreeAt(cx, cz, dx, dz) ||
          !pointFree(cx + 0.5 + dx, cz + 0.5 + dz, d))
        : (!cellFree(cx + dx, cz + dz) ||
          !pointFree(mob.pos.x + dx * PROBE_DIST, mob.pos.z + dz * PROBE_DIST, d));
      if (blocked) walled.push(d);
    }
  } else {
    for (const d of CARDINALS) {
      const [dx, dz] = stepVec(d);
      if (!pointFree(mob.pos.x + dx * PROBE_DIST, mob.pos.z + dz * PROBE_DIST, d)) walled.push(d);
    }
  }
  return { axisProbe, cellFree, opens, fwdOpen, walled: closed ? closed.walled : walled };
}

// Lane-less outer-corner check for the floating shore block: the goal
// bearing's diagonal threads a wall tip (swims free) instead of drawing
// the contact lottery. Pure reads; the drive below owns the motion.
function tipSwimsFree(mob, supported, floating, dt, peers, grid) {
  if (mob.target == null || mob.roam?.entry === true) return false;
  const gb = Math.atan2(mob.target.x - mob.pos.x, mob.target.z - mob.pos.z);
  const stride = Math.max(1e-4, (mob.speed ?? 1) * dt);
  const peerOk = peers ? (nx, nz) => !mobBlockedAt(mob, nx, nz, mob.pos.y, peers, 0, grid, CROSS_BUDGET) : null;
  return outerCornerPass(mob, gb, supported, floating, stride, peerOk, 0);
}

// Floating shore-exit trigger for the closed-forward latch: the step
// already refuses at the shore, or the shore hop validates along the
// heading as a CLIMB (landing above the float feet — a rim riser the
// stride cannot mount). The nose probe alone made the trigger distance
// body-dependent (a long snout refuses a step far from the bank, a
// short one only at contact), so short-nosed floaters latched into a
// flank wall-ride along the rim before their probe ever fired and
// circled the pool indefinitely. Descending hops stay excluded: a
// landing at/below the feet is a walk-out air exit, never a hop.
function shoreExitAhead(mob, hx, hz) {
  const blocked = !makeStepOk(mob, true, true, mob.nose.along, mob.yaw)(
    mob.pos.x + hx * (mob.hw + 0.15), mob.pos.z + hz * (mob.hw + 0.15));
  if (blocked) return true;
  const hop = shoreExitTarget(mob, hx, hz, { requireWayOn: false });
  return hop != null && hop.toY > mob.pos.y + 1e-3;
}

// Install a floating shore-hop arc along (dx, dz) when the exact height
// rule admits it. The validator solves the ballistic arc, so installing
// is just latching it. Returns true when the hop latched.
// A violet (entry) commit honours its hole: the hop must land in the
// current phase target cell (approach or slot) — a neighbouring wall top
// is refused, never hopped onto. Step flights and nav climbs keep their
// own landings.
function installShoreHop(mob, dx, dz, targetY = null, exactTarget = false, requireWayOn = true) {
  const hop = shoreExitTarget(mob, dx, dz, { targetY, exactTarget, requireWayOn });
  if (!hop) return false;
  // Nav takes a real travelling arc only (the yellow dock's jump):
  // a descriptor with no horizontal travel reads as a wall to the
  // planner — the edge is refused and the plan re-decides instead of
  // riding a vertical column. The one exception is the through-door
  // rise (throughRise: lidded door, floor beyond — gain tread level
  // at the lip, walk in level); pocket entries ride the horizontal
  // profile arc like every other climb.
  if (mob.nav && hop.toX === hop.fromX && hop.toZ === hop.fromZ && !hop.throughRise) return false;
  const et = mob.roam?.entry === true && mob.nav == null && !isStepCommit(mob) ? mob.roam.target : null;
  if (et != null && (Math.floor(hop.toX) !== Math.floor(et.x) || Math.floor(hop.toZ) !== Math.floor(et.z))) return false;
  // A hop never lands on the mob's own target when the kind keeps bodies
  // off it: soak-side serves against the block, never onto it, so the mob
  // stops in front of the block instead of mounting it to activate it.
  // Kinds without no-enter discs (a lure to stand on) hop unchanged.
  const kind = targetKind(mob.nav?.target?.key);
  const avoid = kind?.avoid?.(mob.nav.target) ?? [];
  if (avoid.some((a) => Math.hypot(hop.toX - a.x, hop.toZ - a.z) < (a.r ?? 0.5))) return false;
  mob.hop = hop;
  // Landing watch (stairs.js tick top): settling on a seam-corner
  // landing arms the corner-cycle guard for every install source.
  mob._pendingLand = { lx: Math.floor(hop.toX), lz: Math.floor(hop.toZ), y: Math.floor(hop.toY) };
  return true;
}

// Release helper: drops the regime and holds the next draw off briefly,
// so an exit fall or a hop landing doesn't instantly re-arm on the water
// just left (which would brake the fall back into a hover instead of
// letting it land like the dry step branch).
function clearLiquid(mob) {
  mob.liquid = null;
  mob._liquidRearmT = LIQUID_REARM_T;
}

// Liquid-escape primitives, one stride-capped glide (no snap): a stalled
// body records a 1 m bail point behind the nose and the glide handler below
// walks there instead of teleporting. Two policies share the state: a
// pocket stall backs out but KEEPS the regime (the climb holds its queue
// place), a longer stall or a starving ceiling RELEASES (clear + stuck
// reset, hand back to the legacy regime). A refused step holds and counts:
// 30 refused ticks hand back anyway (rock-boxed wedge — the old immediate
// hand-back, half a second later and without the snap). State lives on the
// regime and dies with it (a fresh arm starts clean).
function liquidEscape(mob, release) {
  const liq = mob.liquid;
  if (liq == null) return;
  if (liq.glide == null) {
    liq.glide = {
      x: mob.pos.x - Math.sin(mob.yaw), z: mob.pos.z - Math.cos(mob.yaw),
      release, peer: !release,
    };
  } else if (release) {
    liq.glide.release = true;
  }
}

// Stall escalation. Low bodies and entries keep the bail glide above (the
// legacy pocket escape). High in a column a float body never backs out
// blind nor drops the regime — the bail point is usually the opposite rim,
// where the body would hang with nothing to carry it out. It re-plans its
// exit with the failed heading shut instead, a targetless ceiling leaves by
// the nearest exit, and the third failure in a row walks through level
// peers (ghost), like the unstick ladder.
const LIQUID_GHOST_FAILS = 3;
const LIQUID_GHOST_T = 2.0;
// Regime stillness (s): a float body with an exit in reach that has not
// moved for this long counts one failure — the outer stillness clock stays
// frozen for peer-blocked bodies (no solid ahead), and the 2 s progress
// window alone would put the ghost ~6 s out.
const LIQUID_STILL_T = 1.0;
const LIQUID_STILL_R = 0.25;
function liquidStall(mob, release) {
  const liq = mob.liquid;
  if (liq == null) return;
  if (liq.phase === "float" && liquidHigh(mob)) {
    const yaw = liq.plan?.yaw ?? liq.exitYaw ?? mob.yaw;
    (liq.avoid ??= []).push({ yaw, until: liq.t + EXIT_AVOID_T });
    liq.plan = null;
    liq.fails = (liq.fails ?? 0) + 1;
    if (liq.fails >= LIQUID_GHOST_FAILS) liq.ghostT = LIQUID_GHOST_T;
    // Sealed pocket: no exit heading is known at all (the goal ray is
    // shut and the planner found nothing) — holding the regime forever
    // is exempt from LIQUID_TIMEOUT by the high branch above, so a
    // body whose drift level crosses liquidHigh by a hair would hang
    // in float phase indefinitely. Release to the legacy float plane
    // (same ride level, re-arms on any geometry change) instead.
    if (liq.fails >= LIQUID_GHOST_FAILS && !liq.exitOpen) {
      clearLiquid(mob);
      mob.stuckT = 0;
      return;
    }
    if (release && mob.target == null) {
      liq.yield = true;
      liq.exitYaw ??= mob.yaw;
    }
    mob.stuckT = 0;
    return;
  }
  liquidEscape(mob, release);
}

// Committed exit heading for a float body (liquidcolumn.js planner): the
// goal bearing itself while no wall or lid shuts it (legacy steering, the
// solid-ahead deflection included), else a planned exit kept while its own
// march still leads out — re-validated every EXIT_CHECK_T, re-planned when
// it shuts, when a stall shuts it, or when the goal swings away. Null when
// no exit exists in reach (the legacy deflection keeps the bearing).
const EXIT_CHECK_T = 0.2;
const EXIT_REPLAN_GOAL = Math.PI / 4;
function liquidExitHeading(mob, goalYaw, angleW) {
  const liq = mob.liquid;
  const now = liq.t;
  liq.avoid = (liq.avoid ?? []).filter((a) => a.until > now);
  const avoided = (yaw) => liq.avoid.some((a) => Math.abs(normYaw(yaw - a.yaw)) <= EXIT_AVOID_HALF);
  if (!liq.yield && !avoided(goalYaw) && liquidRayVerdict(mob, goalYaw).kind !== "blocked") {
    liq.plan = null;
    liq.exitOpen = true;
    return null;
  }
  let plan = liq.plan;
  if (plan && Math.abs(normYaw(goalYaw - plan.goal)) > EXIT_REPLAN_GOAL) plan = null;
  if (plan && now - (plan.checkT ?? -1) >= EXIT_CHECK_T) {
    plan.checkT = now;
    const ok = plan.shore ? shoreHopDist(mob, plan.yaw) != null
      : liquidRayVerdict(mob, plan.yaw).kind !== "blocked";
    if (!ok) plan = null;
  }
  if (!plan && now >= (liq.noPlanUntil ?? -1)) {
    plan = planLiquidExit(mob, goalYaw, {
      avoid: liq.avoid, now, angleW, shore: (yaw) => shoreHopDist(mob, yaw),
    });
    if (plan) plan.checkT = now;
    else liq.noPlanUntil = now + 0.5;
  }
  liq.plan = plan;
  liq.exitOpen = plan != null;
  return plan;
}

// Hop distance toward yaw when a validated shore stands there, else null.
function shoreHopDist(mob, yaw) {
  // Regime exit planning: the perch opt-out applies (a pillar top under a
  // lid is never a planned exit — see shoreExitTarget opts).
  const hop = shoreExitTarget(mob, Math.sin(yaw), Math.cos(yaw), { requireWayOn: true });
  return hop ? Math.hypot(hop.toX - mob.pos.x, hop.toZ - mob.pos.z) : null;
}

// One stride-capped step toward a bail point: "arrived", "moved", or
// "blocked". Shared by pocket back-outs and release escapes.
function liquidGlideStep(mob, tx, tz, stepOk, stride) {
  const dx = tx - mob.pos.x, dz = tz - mob.pos.z;
  const dist = Math.hypot(dx, dz);
  if (dist <= stride) {
    if (stepOk(tx, tz)) { mob.pos.x = tx; mob.pos.z = tz; return "arrived"; }
    return "blocked";
  }
  const s = Math.min(2 * stride, dist);
  const bx = mob.pos.x, bz = mob.pos.z;
  moveVector(mob, mob.pos.x + (dx / dist) * s, mob.pos.z + (dz / dist) * s, stepOk);
  return Math.hypot(mob.pos.x - bx, mob.pos.z - bz) > 1e-9 ? "moved" : "blocked";
}

function liquidTickDrive(mob, dt, supported, floating, peers, grid, turnGate) {
  const liq = mob.liquid;
  liq.t = (liq.t ?? 0) + dt;
  liq.ghostT = Math.max(0, (liq.ghostT ?? 0) - dt);
  // Stale commit backstop: an entry that never floats, or a low float.
  // High float bodies are the stall ladder's (liquidStall) — dropping the
  // regime up there leaves the body hovering mid-shaft or on a rim.
  if (liq.t > LIQUID_TIMEOUT && !(liq.phase === "float" && liquidHigh(mob))) { clearLiquid(mob); return; }
  // Embedded body (spawn overlap, corner crush against a jamb): no stepper
  // can walk out of rock with exact probes — every reachable destination
  // still overlaps the wall. Depenetrate first, facing-first out to a full
  // cell, else hold still for the pocket escape below. Only ever runs while
  // the body intersects solid, so free bodies never see it.
  if (aabbIntersectsSolid(mob.pos.x, mob.pos.y, mob.pos.z, mob.hw, liquidGrazeHeight(mob.h))
    && !unwedgeLiquidBody(mob)) {
    return;
  }
  // Pass-under step gate (shared by the pocket glide and the float drive
  // below): a peer vertically disjoint from the body (fully above the head
  // or below the feet, like the peer cap the climber slides under) never
  // blocks the slide — the XZ-only circle gate over-reports stacked
  // meetings, so the 3D read owns them. Level peers keep the exact gate
  // plus the separating walk-out below.
  const makeLiquidStepNose = (yaw = mob.yaw, noseAlong = mob.nose.along, soft = false) => {
    const base = makeStepOk(mob, true, true, noseAlong, yaw, 0, 0, soft);
    // Ghost (third failed exit in a row): walls only, level peers yield.
    if (!peers || mob.lane || liq.ghostT > 0) return base;
    const disjoint = (o) => o.pos.y >= mob.pos.y + mob.h - 0.05
      || (o.pos.y + (o.h ?? mob.h)) <= mob.pos.y + 0.05;
    if (mob._liquidConfined) {
      const sx = Math.sin(mob.yaw), sz = Math.cos(mob.yaw);
      const cur = peerSqueezeAt(mob, mob.pos.x, mob.pos.z, sx, sz, mob.pos.y, peers, grid, disjoint);
      return (nx, nz) => base(nx, nz)
        && squeezeOk(cur, peerSqueezeAt(mob, nx, nz, sx, sz, mob.pos.y, peers, grid, disjoint));
    }
    return (nx, nz) => {
      if (!base(nx, nz)) return false;
      const sx = Math.sin(mob.yaw), sz = Math.cos(mob.yaw);
      if (peerPenAt(mob, nx, nz, sx, sz, mob.pos.y, peers, grid, 0, disjoint) <= CROSS_BUDGET) return true;
      const cur = peerPenAt(mob, mob.pos.x, mob.pos.z, sx, sz, mob.pos.y, peers, grid, 0, disjoint);
      return peerPenAt(mob, nx, nz, sx, sz, mob.pos.y, peers, grid, 0, disjoint) <= cur + 1e-9;
    };
  };
  const makeLiquidStep = (yaw = mob.yaw, soft = false) => makeLiquidStepNose(yaw, mob.nose.along, soft);
  // Column-centring step: body-box fit only (noseAlong 0), the turned
  // twin of makeLiquidStep. Facing the centre, the body translates to
  // it while the snout disc may graze the far wall — the same nose
  // tolerance the straddle rise already has in the vertical plane.
  // Displacement stays in the facing direction: the mob turns to the
  // centre and steps toward it, never strafing sideways.
  const makeBodyStep = (yaw = mob.yaw) => makeLiquidStepNose(yaw, 0, false);
  // True pocket: no XYZ progress for a full second — no advance, no rise,
  // no peer-cap wait (the outer stillness clock freezes on holds, rises,
  // and queued waits, so this only ever reads a genuine stall). Never
  // grind: back out through the shared glide, keeping the regime. A violet
  // holds its bearing instead (the progress ledger below gives up, like
  // the dry detour path — backing out would leave the hole).
  if ((mob.stuckT ?? 0) > 1.0 && mob.roam?.entry !== true) {
    liquidStall(mob, false);
    if (mob.liquid == null) return; // sealed-pocket release cleared the regime
  }
  // Single progress ledger: one anchor, role-dependent window. A capped
  // wait (the peer cap holds the ride) and goalless bobbing (no ceiling, no
  // target) are legit holds — the ledger resets. A driven stall releases;
  // an uncapped ceiling that caps someone yields so the chain below drains
  // instead of capping everyone until the timeout. LIQUID_TIMEOUT stays
  // the ultimate backstop.
  const capped = liquidCapBinds(mob);
  const ceiling = !capped && liquidCapsAnyone(mob, peers);
  if (capped || (mob.target == null && !mob.nav && !ceiling)) {
    liq.prog = null;
  } else {
    liq.prog ??= { x: mob.pos.x, y: mob.pos.y, z: mob.pos.z, t: 0 };
    liq.prog.t += dt;
    // Progress bar: the driven window matches the outer stillness rate
    // (0.2 m over 2 s); a yielding ceiling walks meters while a bobbing one
    // barely breathes (0.5 m over 5 s).
    const bar = ceiling ? 0.5 : 0.2;
    if (liq.prog.t >= (ceiling ? LIQUID_YIELD_T : 2.0)) {
      const moved = Math.hypot(mob.pos.x - liq.prog.x,
        mob.pos.y - liq.prog.y, mob.pos.z - liq.prog.z);
      liq.prog = null;
      // A violet never replans away from its hole: the stall closes the
      // commit with a re-draw cooldown (dry give-up parity) instead of
      // backing out or turning into another exit. The sealed-hole timeout
      // in entryTick stays the ultimate backstop.
      if (moved < bar && mob.roam?.entry === true) { if (mob.roam) mob.roam.giveUp = true; }
      else if (moved < bar) liquidStall(mob, true);
      else liq.fails = 0;
    }
  }
  if (mob.liquid == null) return; // sealed-pocket release cleared the regime
  // Sustained glide (see liquidEscape): arrival releases or holds per the
  // recorded policy; a refused step holds and counts. Runs before the
  // setters below so a recorded glide always progresses instead of
  // re-arming every tick.
  if (liq.glide != null) {
    const stepOk = liq.glide.peer ? makeLiquidStep()
      : makeStepOk(mob, supported, floating, 0, mob.yaw);
    const stride = Math.max(1e-4, (mob.speed ?? 1) * dt);
    const res = liquidGlideStep(mob, liq.glide.x, liq.glide.z, stepOk, stride);
    if (res === "arrived") {
      const release = liq.glide.release;
      liq.glide = null;
      mob.stuckT = 0;
      if (release) clearLiquid(mob);
    } else if (res === "moved") {
      mob.stuckT = 0;
      liq.glide.blocked = 0;
    } else {
      liq.glide.blocked = (liq.glide.blocked ?? 0) + 1;
    }
    if (liq.glide != null && (liq.glide.blocked ?? 0) >= 30) {
      liq.glide = null;
      clearLiquid(mob);
      mob.stuckT = 0;
    }
    return;
  }
  if (liq.phase === "enter") {
    // Face the water cell center, walk in, let buoyancy lift the body. The
    // ride is reached once floating near the (possibly lidded or
    // peer-capped) target level.
    // Under a latched plan the entry aims at the planned water cell (the
    // shadow steer / ahead wet cell), not the first liquid along the
    // current heading — an oblique approach must rise in the column the
    // green route entered, not a neighbour the cone happened to touch.
    const aheadCellIn = navAheadCell(mob);
    const entryCellIn = mob.nav ? navEntryCell(mob) : null;
    const planAim = aheadCellIn?.wet === true ? navGoalPoint(mob)
      : entryCellIn ? { x: entryCellIn.x + 0.5, z: entryCellIn.z + 0.5 } : null;
    const aim = planAim ?? liquidAimCell(mob, mob.yaw)
      ?? (liq.qx != null ? { x: liq.qx, z: liq.qz } : null);
    const tx = aim?.x
      ?? (mob.target ? mob.target.x : mob.pos.x + Math.sin(mob.yaw));
    const tz = aim?.z
      ?? (mob.target ? mob.target.z : mob.pos.z + Math.cos(mob.yaw));
    const yawGoal = Math.atan2(tx - mob.pos.x, tz - mob.pos.z);
    const ride = liquidRideTargetY(mob, yawGoal, mob._liquidCapY);
    // A latched plan owns its entry: the liquid step gate (the dry datum
    // gate refuses the tall-water cell, the peer gate would refuse the
    // committed column step) and curve walks while turning — no
    // stop-turn-stop hesitation at the column face. A free entry keeps
    // the dry gate + gated turn: shaft metering orders the crowd.
    const planned = !!mob.nav;
    driveToward(mob, dt, yawGoal,
      planned ? () => makeLiquidStep()
        : () => makeStepOk(mob, supported, floating, mob.nose.along, mob.yaw),
      moveVector, { turnOk: turnGate, curve: planned });
    if (floating && ride != null && mob.pos.y >= ride - 0.15) {
      liq.phase = "float";
      // The exit bearing only ever comes from a live goal: targetless
      // floaters bob in place (the float branch below holds without one),
      // exactly like legacy targetless floaters never march.
      if (mob.target) {
        liq.exitYaw = Math.atan2(mob.target.x - mob.pos.x, mob.target.z - mob.pos.z);
        liq.exitTgt = mob.target;
      }
    }
    return;
  }
  // Float/cruise: hold the exit bearing, hop onto a validated shore at the
  // liquid level when the nose is refused, otherwise walk out over air
  // with a real landing below (the stepper admits those steps; gravity
  // takes over once dry). The peer cap and the lid dip live in the
  // vertical plane — the horizontal only ever steps where the body fits at
  // its current level. Without a goal the body just bobs: legacy
  // targetless floaters never march. Fully dry bodies hold still: a pop
  // apex (or an exit fall) is vertical business — driving mid-air would
  // carry the mob beside the column so it can never fall back in. The
  // release below owns fully-dry bodies (on landing); straddles (rear
  // still wet) keep driving out.
  // Locked exit bearing: one commitment, one cap. The bearing locks when
  // a target first appears (or changes identity — arrival, crossing,
  // detour and rebase all allocate a fresh target) and never re-aims
  // after that: re-aiming every tick swung the nose at every sidestep and
  // read as dithering. Homing is unnecessary — the slot never moves.
  // Under a latched plan the bearing is pure pursuit of the shadow
  // steer point, recomputed every tick: it advances monotonically along
  // the polyline (no dither), and the mob follows the green route
  // through bends inside the liquid instead of cutting to a frozen
  // target — the lock below remains for non-nav goals only.
  const aheadCell = navAheadCell(mob);
  const goalPt = navGoalPoint(mob);
  if (mob.nav && goalPt) {
    liq.exitYaw = Math.atan2(goalPt.x - mob.pos.x, goalPt.z - mob.pos.z);
    liq.exitTgt = aheadCell;
  } else if (mob.target) {
    if (liq.exitYaw == null || mob.target !== liq.exitTgt) {
      liq.exitYaw = Math.atan2(mob.target.x - mob.pos.x, mob.target.z - mob.pos.z);
      liq.exitTgt = mob.target;
    }
  }
  if (liq.exitYaw == null) return;
  // Planned fall leg (nav): the route's next wet-to-landing transition —
  // a dry landing below the surface or a lower wet surface. One owner
  // (nav.js plannedFallLanding, latched on the nav): the shadow index
  // flips to the landing cell mid-straddle (before the tail clears),
  // so detection from the live index alone would lose the leg exactly
  // while the fall needs centring. Active only from the transition's
  // own wet cell (or once latched), never during the cruise toward it.
  const fallLand = mob.nav ? plannedFallLanding(mob, supported) : null;
  const fallTarget = fallLand ? { x: fallLand.x + 0.5, z: fallLand.z + 0.5 } : null;
  // After two failed exits the stall planner may override the fall line
  // (a truly blocked centre is an escape problem, not a centring one).
  const fallSuppressed = !!fallTarget && (liq.fails ?? 0) < 2;
  // Confined bodies turn under the squeeze too (a rotation never moves
  // the core, so only the parts read): the snout swings toward the exit
  // over a pinned neighbour instead of freezing mid-turn.
  const turnGateLiq = liq.ghostT > 0 ? null
    : mob._liquidConfined && peers ? (() => {
      const lvl = (o) => o.pos.y >= mob.pos.y + mob.h - 0.05 || (o.pos.y + (o.h ?? mob.h)) <= mob.pos.y + 0.05;
      const cur = peerSqueezeAt(mob, mob.pos.x, mob.pos.z, Math.sin(mob.yaw), Math.cos(mob.yaw), mob.pos.y, peers, grid, lvl);
      return (yaw) => squeezeOk(cur, peerSqueezeAt(mob, mob.pos.x, mob.pos.z, Math.sin(yaw), Math.cos(yaw), mob.pos.y, peers, grid, lvl));
    })() : turnGate;
  // Fully dry bodies hold still: a pop apex or an exit fall is vertical
  // business — driving mid-air would carry the mob beside the column so it
  // can never fall back in. The release below owns fully-dry bodies (on
  // landing); straddles (rear still wet past the overlap) keep driving out.
  // A rim-only touch (discs dry, hw rim still grazing) keeps driving too:
  // the vertical straddle holds the level while the horizontal walks the
  // body clear, then the fall starts — cutting here stranded bodies
  // sideways on the column rim with no drive and no fall.
  if (liquidExitClear(mob) && !liquidOverlapAt(mob.pos.x, mob.pos.y, mob.pos.z, mob.hw, mob.h)) {
    // Planned fall, still airborne and off-centre: keep steering to the
    // landing centre in the air (gravity owns the vertical; the fall
    // column is the green one, so borrow it centred, at any height).
    if (fallTarget && !supported) {
      const fdx = fallTarget.x - mob.pos.x, fdz = fallTarget.z - mob.pos.z;
      if (Math.hypot(fdx, fdz) > 0.25) {
        driveToward(mob, dt, Math.atan2(fdx, fdz), makeLiquidStep, moveVector, { turnOk: turnGateLiq });
      }
    }
    return;
  }
  const yawGoal = liq.exitYaw;
  const hx = Math.sin(mob.yaw), hz = Math.cos(mob.yaw);
  const noseBlocked = !makeStepOk(mob, true, true, mob.nose.along, mob.yaw)(
    mob.pos.x + hx * (mob.hw + 0.15), mob.pos.z + hz * (mob.hw + 0.15));
  // Under a plan the hop scans toward the planned exit (the goal
  // bearing), so the landing is the planned bank cell, not whatever rim
  // the current heading happens to face.
  const hopDx = mob.nav ? Math.sin(yawGoal) : hx;
  const hopDz = mob.nav ? Math.cos(yawGoal) : hz;
  // A planned fall walks out and drops — a shore hop toward the steer
  // bearing could land it on a rim beside the fall column instead.
  // Regime exit: the perch opt-out applies (no hop onto a pillar top).
  if (noseBlocked && Math.abs(normYaw(mob.yawTarget - mob.yaw)) <= INTENT_ALIGN_TOL
    && !fallSuppressed
    && installShoreHop(mob, hopDx, hopDz, null, false, true)) {
    mob._transPrev = null;
    mob._transDecision = null;
    return;
  }
  // Rise first: below the (possibly lidded or peer-capped) ride level the
  // body holds the column instead of advancing — the climb completes
  // before the crossing starts. The gate reads the lowest of the forward
  // ride and the drift level at the current cell: at a lidded edge the
  // forward surface reads unlidded while the body is capped by the lintel,
  // and waiting on the forward level would hover forever.
  // Only a body whose core still stands in the liquid rises first: a
  // straddle (core already out over the rim, flank still under a lid) is
  // leaving — its own cell is air, so "centre and rise" would steer it at
  // the open side's wall instead of letting the exit carry it out.
  // A body already pressed under solid (the lid within a hair above the
  // whole footprint) cannot rise any further either: the centre-read ride
  // levels miss a lid that only covers the flank, and waiting for that
  // rise would steer it at the centre of an air cell forever.
  const coreWet = liquidOverlapAt(mob.pos.x, mob.pos.y, mob.pos.z, 0.05, mob.h)
    && !aabbIntersectsSolid(mob.pos.x, mob.pos.y + 0.1, mob.pos.z, mob.hw, mob.h);
  const hereRide = floating && coreWet ? liquidDriftLevelAt(mob, mob.pos.x, mob.pos.z, mob.pos.y) : null;
  const rideNow = coreWet ? liquidRideTargetY(mob, liq.plan?.yaw ?? yawGoal, mob._liquidCapY) : null;
  const gate = Math.min(rideNow ?? Infinity, hereRide?.y ?? Infinity);
  if (gate !== Infinity && mob.pos.y < gate - 0.3) {
    // Centre on the planned column cell under a latched plan (the cell
    // the shadow projects onto, when wet), else the mob's own cell.
    // At a lid end the rising column is the NEXT wet cell (its surface
    // stands above the drift segment's): centring on the current slab
    // cell would drive the body back under the lid — centre on the
    // ahead column instead and let the horizontal carry the footprint
    // clear of the lid before the rise.
    const planCell = navCurrentCell(mob);
    const riseAhead = aheadCell?.wet === true && aheadCell.surface !== planCell?.surface;
    const riseCell = riseAhead ? aheadCell : planCell;
    const ccx = riseCell?.wet === true ? riseCell.x + 0.5 : Math.floor(mob.pos.x) + 0.5;
    const ccz = riseCell?.wet === true ? riseCell.z + 0.5 : Math.floor(mob.pos.z) + 0.5;
    // Centring is a turned step: face the column centre and step to
    // it with the body-box fit (makeBodyStep) — nose-first with the
    // snout disc read against the bank beyond a 1-wide column would
    // refuse every step in, while the body itself fits the centre.
    // Displacement stays in the facing direction throughout.
    driveToward(mob, dt, Math.atan2(ccx - mob.pos.x, ccz - mob.pos.z),
      makeBodyStep, moveVector, { turnOk: turnGateLiq });
    liq.still = null;
    return;
  }
  // Locked exit, straight line: one commitment, one cap — no per-tick
  // re-plan, no re-face, no deflection, so the thread reads as one line
  // whatever the nose meets. The planner below runs only on a genuine
  // stall (escape, never choreography): a stuck drive re-plans, the stall
  // plan takes over the lock, and the lock resumes the new line once it
  // moves again. Peer blocks keep their bearing below (separating strafe),
  // which never turns into the meeting. A violet never replans or
  // deflects away from its hole: it holds the locked bearing (the hop
  // gate above only admits the slot cell, the ledger gives up when the
  // hole is truly unworkable).
  const stalled = (liq.fails ?? 0) > 0 || (mob.stuckT ?? 0) > 0.5 || liq.yield === true;
  const violetLiq = mob.roam?.entry === true;
  let plan = null;
  if (stalled && !violetLiq && !fallSuppressed) {
    plan = liquidExitHeading(mob, yawGoal, liq.yield && mob.target == null && !mob.nav ? 0.3 : undefined);
    if (plan) {
      liq.exitYaw = plan.yaw;
      liq.exitTgt = mob.target;
    }
  } else {
    liq.plan = null;
  }
  // The stillness ledger needs an exit-in-reach read: the nose probe owns
  // it (a step the nose can take means a way out; a refusal means none).
  // No ray march — nothing here turns on it.
  if (!stalled) liq.exitOpen = !noseBlocked;
  // Outer-corner diagonal pass: a nose-blocked diagonal past a wall tip
  // threads the tip instead of deflecting along the wall. Violet holds
  // its bearing (never deflects, never cuts); lanes keep their own line.
  let cornerCut = false;
  let cutPeerOk = null;
  if (stalled && !violetLiq && !fallSuppressed && mob.lane == null && mob.roam?.entry !== true && mob.roam?.smooth !== true) {
    const stride = Math.max(1e-4, (mob.speed ?? 1) * dt);
    // Peer-only gate for the validation (the nose reads come from the
    // soft stride check below): refuse past the brush budget.
    cutPeerOk = (!peers || mob.lane || liq.ghostT > 0) ? null : (nx, nz) => {
      const sx = Math.sin(yawGoal), sz = Math.cos(yawGoal);
      return peerPenAt(mob, nx, nz, sx, sz, mob.pos.y, peers, grid) <= CROSS_BUDGET;
    };
    cornerCut = outerCornerPass(mob, yawGoal, supported, floating, stride, cutPeerOk, 0);
  }
  // While still touching the liquid (the straddle holds the level), a
  // planned fall steers at the landing centre itself: the tail clears
  // the water with the body already centred on the fall column.
  const fallYaw = fallTarget ? Math.atan2(fallTarget.x - mob.pos.x, fallTarget.z - mob.pos.z) : null;
  const driveYaw = plan ? plan.yaw
    : fallYaw != null ? fallYaw
    : stalled && !violetLiq && liquidSolidAhead(mob) && !cornerCut ? slideDeflect(mob, dt, yawGoal, supported, floating)
    : yawGoal;
  // Blocked by another mob (never by a wall here — walls refuse through
  // the lid gate instead): collision sidesteps below keep the nose on
  // the exit bearing while the body slides under/around the blocker —
  // collision resolution, not travel (travel always faces its
  // displacement). The pass-under cap in the vertical plane keeps the
  // slide below the peer.
  let res = driveToward(mob, dt, driveYaw, cornerCut ? () => makeLiquidStep(driveYaw, true) : makeLiquidStep, moveVector, { turnOk: turnGateLiq });
  if (res.dist <= 1e-9) {
    const bx0 = mob.pos.x, bz0 = mob.pos.z;
    const stride = mob.speed * dt;
    // Turned centring on a rising column ahead (route cell under nav,
    // scanned segment in free roam): tried BEFORE the collision
    // sidesteps below — a sidestep out of the slab side is a fall,
    // not a way on, when a rising column stands ahead.
    const curCell = navCurrentCell(mob);
    let armCell = null;
    const route = mob.nav?.path;
    const ci = route && curCell ? route.indexOf(curCell) : -1;
    if (ci >= 0) {
      for (let i = ci; i < route.length; i++) {
        if (route[i].wet === true && route[i].surface !== curCell?.surface) { armCell = route[i]; break; }
      }
    }
    if (!armCell && curCell?.wet === true && mob.pos.y < curCell.y - 0.3) armCell = curCell;
    if (!armCell) {
      // Free roam (no latched route to name the column): scan ahead
      // along the drive heading for a liquid segment standing above
      // the centre column's segment — the rising column past a lid
      // end is the free swimmer's way on, exactly as under nav.
      const tsHere = liquidSurfaceTopAt(Math.floor(mob.pos.x) + 0.5, Math.floor(mob.pos.z) + 0.5, 0.05, mob.pos.y);
      if (tsHere != null) {
        for (let d = 0.4; d <= 1.6 && !armCell; d += 0.2) {
          const px = mob.pos.x + Math.sin(driveYaw) * d, pz = mob.pos.z + Math.cos(driveYaw) * d;
          const tsA = liquidSurfaceTopAt(px, pz, 0.05, mob.pos.y);
          if (tsA == null || tsA <= tsHere) continue;
          const cx = Math.floor(px), cz = Math.floor(pz);
          const rideA = liquidRideLevelFor(mob, cx + 0.5, cz + 0.5, tsA);
          if (rideA && rideA.y > mob.pos.y + 0.3) armCell = { x: cx, z: cz };
        }
      }
    }
    if (armCell) {
      // Turned centring on the rising column (body fit, facing the
      // centre): repeated each refused tick until the centre is
      // reached and buoyancy owns the rise.
      const ccx = armCell.x + 0.5, ccz = armCell.z + 0.5;
      driveToward(mob, dt, Math.atan2(ccx - mob.pos.x, ccz - mob.pos.z),
        makeBodyStep, moveVector, { turnOk: turnGateLiq });
    }
    // Collision resolution only (peer ahead / true pocket): lateral
    // sidesteps and the back-out glide below translate without turning
    // — they are not travel: the intended displacement stays the
    // forward bearing, exactly like a separation shove. Travel itself
    // (nav, centring, cruise) always faces its displacement.
    if (Math.hypot(mob.pos.x - bx0, mob.pos.z - bz0) <= 1e-9) {
      for (const sd of [1, -1]) {
        const tx = mob.pos.x - Math.cos(driveYaw) * sd * stride;
        const tz = mob.pos.z + Math.sin(driveYaw) * sd * stride;
        const bx = mob.pos.x, bz = mob.pos.z;
        moveVector(mob, tx, tz, makeLiquidStep());
        if (Math.hypot(mob.pos.x - bx, mob.pos.z - bz) > 1e-9) break;
      }
    }
    if (Math.hypot(mob.pos.x - bx0, mob.pos.z - bz0) <= 1e-9) {
      const back = Math.min(1.0, 2 * Math.max(0, (mob.speed ?? 1) * dt));
      const bxx = mob.pos.x, bzz = mob.pos.z;
      moveVector(mob, mob.pos.x - Math.sin(mob.yaw) * back, mob.pos.z - Math.cos(mob.yaw) * back, makeLiquidStep());
      if (Math.hypot(mob.pos.x - bxx, mob.pos.z - bzz) > 1e-9) { mob.stuckT = 0; }
    }
  }
  // Regime stillness (see LIQUID_STILL_T): only while an exit is in reach —
  // a capped body with no way out at its level is queued, not stuck. Read
  // on a small anchor disc, not per tick: a body rocking back and forth in
  // a contact (back-out step, forward step) moves every tick and goes
  // nowhere.
  const a = liq.still;
  const left = a != null && Math.hypot(mob.pos.x - a.x, mob.pos.z - a.z) > LIQUID_STILL_R;
  if (left) liq.fails = 0;
  // A blocked exit bearing only disarms the ladder while a peer above
  // actually caps the rise (queued behind traffic, not stuck): nose
  // against a jamb with no cap overhead is a wall problem the stall
  // re-plan exists to solve — letting it reset the anchor every tick
  // deadlocks the pair (capped below, blocked ahead).
  if ((!liq.exitOpen && mob._liquidCapY != null) || a == null || left) {
    liq.still = { x: mob.pos.x, z: mob.pos.z, t: liq.t };
  } else if (liq.t - a.t >= LIQUID_STILL_T) {
    liq.still = null;
    // High bodies only: low ones keep the legacy pocket clock untouched.
    if (liquidHigh(mob)) liquidStall(mob, false);
  }
}

// Embedded column body: facing-first depenetration out to a full cell.
// The ground is read per candidate: from inside the wall the scan would
// read the wall itself as ground. Dry spots need a free body with support
// and legal footing; wet spots ride the buoyancy and only need headroom
// at the current level. Returns true when the body no longer overlaps
// solid (moved or already free).
function unwedgeLiquidBody(mob) {
  const fx = Math.sin(mob.yaw), fz = Math.cos(mob.yaw);
  const dirs = [
    [fx, fz],
    [fx * 0.7 + fz * 0.7, fz * 0.7 - fx * 0.7], [fx * 0.7 - fz * 0.7, fz * 0.7 + fx * 0.7],
    [fz, -fx], [-fz, fx], [-fx, -fz],
  ];
  const wet = liquidSurface(mob.pos.x, mob.pos.y, mob.pos.z, mob.hw, mob.h) != null;
  // Exact depenetration (no glide): this only ever runs while the body
  // intersects solid, and no stride-capped walk can cross rock — the free
  // spot lands at once, facing-first out to a full cell. Free bodies never
  // see it, so the no-snap rule for free-body writes (drives, separation,
  // landing corrections) is unaffected.
  for (const [dx, dz] of dirs) {
    for (const d of [0.15, 0.3, 0.45, 0.6, 0.8, 1.0]) {
      const cx = mob.pos.x + dx * d, cz = mob.pos.z + dz * d;
      if (wet) {
        const hEff = liquidGrazeHeight(mob.h);
        if (aabbIntersectsSolid(cx, mob.pos.y, cz, mob.hw, hEff)) continue;
        if (!centerHeadroom(cx, mob.pos.y, cz, hEff)) continue;
        mob.pos.x = cx; mob.pos.z = cz;
        return true;
      }
      // Raw read, deliberately NOT windowGroundAt: the candidate pose's
      // ground is the first surface below eye level at that spot (a roof
      // slab top qualifies as a depenetration perch). The windowed read
      // returns the floor UNDER the slab, rejects every slab-top pose,
      // and strands the exit search on disconnected wall tops.
      const g = groundBelow(cx, mob.pos.y + 1, cz) ?? mob.pos.y;
      if (aabbIntersectsSolid(cx, g, cz, mob.hw, mob.h)) continue;
      // Core-only footing here: the drive's own nose probe owns walls
      // ahead every tick, so a nose overhang must not veto the escape —
      // in a 1-wide slot the nose always clears a jamb the body fits
      // between, and requiring its own legal ground would refuse every
      // way out.
      if (!hasSupport(cx, g, cz, mob.hw) || !footingOkAt(mob, cx, cz, g, mob.yaw, 0)) continue;
      mob.pos.x = cx; mob.pos.z = cz; mob.pos.y = g;
      return true;
    }
  }
  return false;
}

// Pre-lane flow: a 50/50 touch latch on a plain wall when the way ahead is
// blocked (contact may stick or keep roaming — straight-on draws lots 50/50,
// oblique keeps its direction; refusals hold the next latch off), else a
// 50/50 flank-touch latch when a wall rubs the side while the way ahead
// runs free (parallel graze, diagonal contact: contact is contact, whatever
// the angle). Entry commits walk undisturbed (no latch steals them) until
// they stall: a wedged entry touches the blocking wall through the directed
// latch in roamStep instead, reusing this same machinery hole-ward. Smooth
// crossing commits likewise walk undisturbed (locked straight lines never
// convert, whatever the nose meets).
// Blocked exit bearing for floating movers: the goal bearing itself when
// a nose step along it refuses, else null. The deflected yaw points away
// from the wall to follow, so latch decisions keyed on the yaw miss the
// contact — this reads the exit the mob still needs. Pure probe, no state.
function floatingBlockedBearing(mob, supported, floating) {
  if (!floating || mob.target == null || mob.hop != null) return null;
  const bx = mob.target.x - mob.pos.x, bz = mob.target.z - mob.pos.z;
  if (bx * bx + bz * bz < 1e-8) return null;
  const bearing = Math.atan2(bx, bz);
  const blocked = !makeStepOk(mob, supported, floating, mob.nose.along, mob.yaw)(
    mob.pos.x + Math.sin(bearing) * (mob.hw + 0.15),
    mob.pos.z + Math.cos(bearing) * (mob.hw + 0.15));
  return blocked ? bearing : null;
}
// Shared touch-ride erection behind floating contacts: latch a wall the
// nose touches and follow it instead of grinding — the ride rounds the
// solid toward the goal side and the hop validator still owns every
// exit. Clears the contact so the post-ride redraw is fresh
// (cooldown-gated). Returns "touch" when erected, null otherwise.
function erectTouchRide(mob, axis) {
  mob._transPrev = null;
  mob._transDecision = null;
  mob.lane = { axis, entry: oppositeWind(axis), lockX: -1, lockZ: -1 };
  mob.stuckT = 0;
  return "touch";
}
// Blocked exit bearing for floating movers (see floatingBlockedBearing):
// latch along the goal when it is nose-blocked, else the legacy yaw-based
// axis. Dry movers keep the exact legacy axis.
function floatingLatchAxis(mob, supported, floating, fallback) {
  const bb = floatingBlockedBearing(mob, supported, floating);
  return bb == null ? fallback : snapCardinal(bb);
}
// Returns true/false when it handles the tick, "touch" when a contact latch
// erected the lane (sense again along it), undefined when a lane update
// is due.
function tryPreLane(mob, dt, supported, floating, sense, rand = Math.random) {
  // Open-roam flow only: a soak leave stride quits its block instead of
  // rounding it (a ride around the quit block is not a quit), and entries,
  // crossings, smooth lines, stair flights and the liquid regime own their
  // motion outright. The lottery and the contact latches below only fire on
  // incidental contact — a mob going somewhere with no other intention.
  if (mob.roam?.entry || mob.roam?.smooth || mob.roam?.noRide || mob.liquid ||
    mob.passage != null || driveLockedStair(mob)) return undefined;
  if (!mob.lane && (mob.followCool ?? 0) <= 0) {
    // Frontal gate (going where it looks): a head-on contact draws, an
    // oblique graze keeps the legacy line with no draw.
    const headon = mob.yawTarget == null || Math.abs(normYaw(mob.yawTarget - mob.yaw)) <= INTENT_ALIGN_TOL;
    // A latched plan or maneuver outranks the lottery: the planner already
    // validated the water route (float-walk only plans surface-level
    // exits), so planned contacts walk the legacy line with no draw.
    const planned = mob.nav != null || mob._detour === true || (mob._turnAway ?? 0) > 0;
    // Deterministic water entry: reachable surface-level water ahead of
    // a dry float-capable mob is walked into (buoyancy is support in
    // step.js); tall walls/columns above the shared window skip this —
    // the column regime (liquidcolumn.js) owns them. Planned contacts
    // walk the legacy line either way.
    if (!floating && mobCanFloat(mob) && headon && !planned) {
      if (liquidEntryProbe(mob, false)) return undefined;
      const qx = mob.pos.x + Math.sin(mob.yaw) * (mob.hw + 0.15);
      const qz = mob.pos.z + Math.cos(mob.yaw) * (mob.hw + 0.15);
      if (waterSurfaceTopAt(qx, qz, 0, mob.pos.y + mob.h + 1) != null
        && floatEntryOkAt(mob, qx, qz, mob.pos.y, mob.yaw, mob.nose.along)) {
        return undefined;
      }
    }
    if (!sense.fwdOpen) {
      // Floating blocked exit, deterministic: a validated shore hop
      // owns the exit (planned or not — the hop validator owns the exact
      // height rule); with no hop, the latch below rounds the wall along
      // the blocked bearing instead of grinding nose-first.
      if (mobFloatDrive(mob, floating) && headon) {
        const chx = Math.sin(mob.yaw), chz = Math.cos(mob.yaw);
        if (shoreExitAhead(mob, chx, chz) && installShoreHop(mob, chx, chz, null, false, false)) {
          mob.lane = null;
          mob.stuckT = 0;
          return true;
        }
      }
      // A clear flight straight ahead never reaches this latch: the
      // pre-servo flight check in tickFarmMob (stairs.js clear-at-the-lip
      // rule) has already taken it this tick.
      const th = mob.target ? Math.atan2(mob.target.x - mob.pos.x, mob.target.z - mob.pos.z) : null;
      const latchAxis = floatingLatchAxis(mob, supported, floating, sense.axisProbe);
      // Floating blocked exits latch deterministically: a coin-flip
      // refusal here grinds nose-first instead of rounding, and the dry
      // wall-follow variety the draw protects does not apply afloat.
      // Dry movers keep the exact legacy draw.
      const axis = latchTouchWall(mob, dt, latchAxis, th, rand, floating ? { skipDraw: true } : undefined);
      if (axis != null) {
        mob.lane = { axis, entry: oppositeWind(axis), lockX: -1, lockZ: -1 };
        mob.stuckT = 0;
        return "touch";
      }
    } else {
      // Flank graze keeps the legacy 50/50 latch (no lottery draw) — and
      // re-arms the lottery edge only when no decision is held (a stored
      // exit/ride/ignore belongs to the nose probe below, which replays
      // or clears it on its own range). Floaters with a blocked exit
      // bearing latch deterministically at nose distance instead of
      // grinding past: same rounding as the frontal contact, one step
      // laterally.
      const bb = floatingBlockedBearing(mob, supported, floating);
      const axis = bb != null
        ? latchFlankTouch(mob, dt, sense.axisProbe, rand, { skipDraw: true, range: 0.8 })
        : latchFlankTouch(mob, dt, sense.axisProbe, rand);
      if (axis != null) {
        mob.lane = { axis, entry: oppositeWind(axis), lockX: -1, lockZ: -1 };
        mob.stuckT = 0;
        return "touch";
      }
    }
  }
  return undefined;
}

// Inner-corner turn on a touch ride: the nose is stopped by the
// perpendicular arm of the same wall (a phantom-masked side mouth fakes a
// dead end). Probe both perpendiculars for a continuing face on the same
// relative side — inner corners keep the wall on the same side, so the
// away-from-wall perpendicular comes first — from the current cell and one
// cell ahead along the arm (a 1-bloc jog only shows past the step), and
// turn into the first walkable arm, carrying the line so the ride (and the
// blue) continues uninterrupted. Returns null for true dead ends and
// pocket backs (faces without a walkable arm), which keep the dead-end
// seek.
function innerTurn(mob, prevAxis, supported, floating) {
  const rel = mob.followLine.rel ?? 1;
  const order = [normYaw(prevAxis + rel * Math.PI / 2), normYaw(prevAxis - rel * Math.PI / 2)];
  for (const Q of order) {
    const check = normYaw(Q - rel * Math.PI / 2);
    const [qx, qz] = stepVec(Q);
    // A 1-bloc jog blinds the scan from the current cell (the stepped arm
    // only shows past the step): retry one cell ahead along the arm, like
    // the exit takes below.
    const m = measureWallTake(mob, Q, check, null, FOLLOW_RANGE + 0.05, true)
      ?? measureWallTake(mob, Q, check, { x: mob.pos.x + qx * 1.0, z: mob.pos.z + qz * 1.0 }, FOLLOW_RANGE + 0.05, true);
    if (!m) continue;
    // Same wall only: the arm must start at the old wall's tip — a nose
    // blocked by a stranger wall keeps the seek (U-turn) instead.
    if (!connectedTake(mob, prevAxis, m.cell)) continue;
    const nx = mob.pos.x + qx * 1.0, nz = mob.pos.z + qz * 1.0;
    if (!makeStepOk(mob, supported, floating, 0, Q, 0)(nx, nz) || !descendOk(mob, nx, nz)) continue;
    // Hole-ward lines round gently like exit rides (see followExit below).
    // Parallel rides keep their offset across the rounding, never sliding.
    const gentle = mob.followLine.gentle === true || mob.followLine.guideKey != null;
    const noSlide = mob.followLine.noSlide === true;
    const newLine = m.face - m.dirSign * (VIRTUAL_W / 2);
    const continues = wallContinuesAhead(mob, Q, check, m.face);
    return {
      axis: Q,
      // Anchor point for beginTurn (eligibility there decides
      // approach vs pinch vs legacy).
      anchorPt: lineIntersectionPt(prevAxis, mob.followLine.line, newLine),
      pinchTurn: !continues,
      followLine: {
        axis: Q, line: newLine, side: -m.dirSign,
        rel, virtual: true, touch: true,
        fresh: gentle ? GENTLE_FRESH_TICKS : TURN_HOLD_TICKS, face: m.face,
        t: mob.followLine.t ?? 0, wallSpan: mob.followLine.wallSpan,
        gentle, noSlide,
      },
    };
  }
  return null;
}

// Corner-rounding adoption shared by the late tip release and the early
// tip take: carry the line onto the perpendicular and hold the new lane
// while the blend arc completes (the router would otherwise re-decide
// mid-arc and flip back onto the old wall).
function adoptCornerTurn(mob, corner, cx, cz, res, floating = false) {
  const { axis, face, dirSign, sideDir } = corner;
  const rel = yawDiff(sideDir, normYaw(axis - Math.PI / 2)) < 1e-9 ? 1 : -1;
  // Anchored turn (approach + swing, takes frozen meanwhile — see
  // anchorApproaching): the rounding lands on the new line, so pure
  // blues never slide onto it after. Guided and parallel (noSlide)
  // rides keep their legacy swing + slide.
  const continues = wallContinuesAhead(mob, axis, normYaw(axis - rel * Math.PI / 2), face);
  const pt = lineIntersectionPt(mob.lane.axis, mob.followLine.line, face - dirSign * (VIRTUAL_W / 2));
  const [odx, odz] = stepVec(mob.lane.axis);
  mob.lane = { axis, entry: oppositeWind(axis), lockX: cx, lockZ: cz };
  beginTurn(mob, pt, axis, odx, odz, { continues, floating, clearTol: 0.04 });
  // Gentle rides stay gentle across the rounding (a full fresh here
  // would reintroduce mid-ride the yank the latch softened), and so do
  // hole-ward (guide-carrying) lines mid-commit.
  const cornerGentle = mob.followLine.gentle === true || mob.followLine.guideKey != null;
  mob.followLine = {
    axis, line: face - dirSign * (VIRTUAL_W / 2), side: -dirSign,
    rel, virtual: true, touch: true,
    fresh: cornerGentle ? GENTLE_FRESH_TICKS : TURN_HOLD_TICKS, face,
    ...carriedRide(mob),
    gentle: cornerGentle,
  };
  mob.stuckT = 0;
  mob.turnHold = TURN_HOLD_TICKS;
  res.event = "junction";
  res.lane = mob.lane;
}

// Take walkability behind every touch-ride exit (also the early tip take
// below): the body fits a step ahead with no pit drop — the wall
// measurement alone can keep a straight the nose is already grinding into,
// wedging the ride instead of turning.
function takeWalkable(mob, E, supported, floating) {
  const [ex, ez] = stepVec(E);
  const nx = mob.pos.x + ex * PROBE_DIST, nz = mob.pos.z + ez * PROBE_DIST;
  return makeStepOk(mob, supported, floating, 0, E, 0)(nx, nz) && descendOk(mob, nx, nz);
}

// The followed wall ends within lookahead: the straight reads nothing from
// the current cell nor one cell ahead. A wall resuming two cells ahead is
// a door or gap to parade, not a true end — but only when it is a real
// wall: a void or pit lip reads as a wall for the lateral scan while
// nothing stands there to hug past the tip.
function wallEndsAhead(mob, axis) {
  const rel = mob.followLine?.rel ?? 1;
  const check = normYaw(axis - rel * Math.PI / 2);
  const [ax, az] = stepVec(axis);
  const m0 = measureWallTake(mob, axis, check,
    { x: mob.pos.x, z: mob.pos.z }, FOLLOW_RANGE + 0.05, true);
  if (m0 != null) return false;
  const m1 = measureWallTake(mob, axis, check,
    { x: mob.pos.x + ax * 1.0, z: mob.pos.z + az * 1.0 }, FOLLOW_RANGE + 0.05, true);
  if (m1 != null) return false;
  const m2 = measureWallTake(mob, axis, check,
    { x: mob.pos.x + ax * 2.0, z: mob.pos.z + az * 2.0 }, FOLLOW_RANGE + 0.05, true);
  if (m2 == null) return true;
  const solidAt = makeCellSolid(mob);
  return !solidAt(m2.cell.x, m2.cell.z);
}

// Forced exit choice on a touch ride: keep the same physical wall.
// Every open direction but the entry way is measured on the real wall
// (never the phantom-masked classifier votes) — straights first for
// smooth parades, then the away-from-wall perpendicular (inner arms keep
// the wall on the same side), then the toward-wall one. Each exit is
// measured from the current cell and from one and two cells ahead along
// it (an L-arm wall only shows past the corner, a 1-bloc jog past the
// step). A kept exit must also be
// walkable (body fits a step ahead, no pit drop): the wall measurement
// alone can keep a straight the nose is already grinding into, wedging
// the ride instead of turning. Same-wall continuity gates every take:
// straights keep the same face plane (holes share it; a parallel face
// further out is another wall), perpendiculars must start at the old
// wall's tip (see connectedTake). A true wall end returns null
// (release, corner rounding, or cruise out).
// Seam take for a touch ride arriving at a corner seam cell: the gated
// diagonal (±45° from the ride heading, wall side first) at the
// membership cell. Returns the seam axis only when the take should
// fire: no straight keep, only a perpendicular-turn keep, or a straight
// keep that parades through the seam's void corner cell straight ahead
// (the ahead cell is one of the seam's two lateral corners) — a
// straight keep into a flat ahead cell keeps priority (the wall truly
// continues on this surface). Liquid faces never take it. The caller
// drops the follow line and locks a seam lane on the returned axis.
function seamExitAxis(mob, rideAxis, keep) {
  if (mob.followLine?.liquidFace === true) return null;
  const ctx = mob._onewide;
  if (!ctx?.cell) return null;
  const rel = mob.followLine?.rel ?? 1;
  const straightKeep = keep != null && keep.axis === rideAxis;
  const [asx, asz] = stepVec(rideAxis);
  const aheadX = ctx.cell[0] + asx, aheadZ = ctx.cell[1] + asz;
  for (const d of [normYaw(rideAxis - rel * Math.PI / 4), normYaw(rideAxis + rel * Math.PI / 4)]) {
    const wd = snapWind8(d);
    const [sx, sz] = stepVec(wd);
    if (!ctx.cells.seamAt(ctx.cell[0], ctx.cell[1], sx, sz)) continue;
    const spt = seamPoint(ctx.cell[0], ctx.cell[1], sx, sz);
    if (seamLocked(mob, spt.x, spt.z)) continue;
    if (!straightKeep) return wd;
    if ((aheadX === ctx.cell[0] + sx && aheadZ === ctx.cell[1])
      || (aheadX === ctx.cell[0] && aheadZ === ctx.cell[1] + sz)) return wd;
  }
  return null;
}

function followExit(mob, prevAxis, supported, floating) {
  const rel = mob.followLine.rel ?? 1;
  const entry = oppositeWind(prevAxis);
  const options = [prevAxis,
    normYaw(prevAxis + rel * Math.PI / 2), normYaw(prevAxis - rel * Math.PI / 2)]
    .filter((d) => yawDiff(d, entry) > 1e-6);
  // A liquid-faced ride parades its own water edge: it keeps reading that
  // edge live (a blind read would drop the straight every tick). Every
  // other ride reads blind — water never forms a followed face.
  const blind = mob.followLine?.liquidFace !== true;
  const measure = (E, origin) => {
    const check = normYaw(E - rel * Math.PI / 2);
    const m = measureWallTake(mob, E, check, origin, FOLLOW_RANGE + 0.05, blind);
    return m ? { E, check, m } : null;
  };
  const ahead = (E) => {
    const [ex, ez] = stepVec(E);
    return { x: mob.pos.x + ex * 1.0, z: mob.pos.z + ez * 1.0 };
  };
  // Two cells ahead: a 2-wide gap blinds the lateral scan (no wall within
  // reach from the current cell or one ahead), but the wall resumes past
  // it — exits look through so doors parade like setbacks instead of
  // U-turning. sameWallFace / connectedTake below still verify the
  // plane and the tip, so true ends and rooms keep releasing.
  const ahead2 = (E) => {
    const [ex, ez] = stepVec(E);
    return { x: mob.pos.x + ex * 2.0, z: mob.pos.z + ez * 2.0 };
  };
  const straight = [], turns = [];
  for (const E of options) (E === prevAxis ? straight : turns).push(E);
  // A guided stall slide prefers the hole-ward take among the legal ones
  // (same-wall/connected gates still apply — it never jumps walls, it
  // just picks the side the hole is on). Plain rides keep straight-first.
  const gl0 = mob.followLine;
  const ggx = gl0?.guideTx, ggz = gl0?.guideTz;
  const guidedTake = gl0?.guideKey != null && ggx != null && ggz != null;
  const takes = [];
  for (const E of [...straight, ...turns]) {
    // Every exit looks from the current cell, one cell ahead, and two
    // cells ahead along it (a 1-cell jog or gap blinds the nearer scans,
    // but the stepped wall resumes on a neighbouring plane past it —
    // chained 1-bloc zigzags turn instead of U-turning). sameWallFace /
    // connectedTake below still verify the plane and the tip, so true ends
    // and rooms keep releasing.
    const win = measure(E, null) ?? measure(E, ahead(E)) ?? measure(E, ahead2(E));
    if (!win || !takeWalkable(mob, E, supported, floating)) continue;
    // Cooled mouth: never TURN back into it (the entry-draw gate alone would
    // let a servo turn stroll straight back in). Straight continuations stay
    // exempt: the arrival's own exit threads through on the same line, and a
    // return always requires a turn, a flip, or a fresh commit — all gated
    // elsewhere.
    if (E !== prevAxis && exitIsCooled(mob, E)) continue;
    if (E === prevAxis) {
      if (!sameWallFace(mob, win.m)) continue;
    } else if (!connectedTake(mob, prevAxis, win.m.cell)) continue;
    takes.push({ E, win });
  }
  if (guidedTake && takes.length > 1) {
    const gx = ggx - mob.pos.x, gz = ggz - mob.pos.z;
    const gh = Math.hypot(gx, gz) || 1;
    takes.sort((a, b) => {
      const [aax, aaz] = stepVec(a.E), [bbx, bbz] = stepVec(b.E);
      return ((bbx * gx + bbz * gz) - (aax * gx + aaz * gz)) / gh;
    });
  }
  for (const { E, win } of takes) {
    // Gentle exit rides stay gentle across takes (a full fresh window here
    // would reintroduce the yank mid-ride the exit softened at the latch).
    // Hole-ward (guide-carrying) lines converge gently too: a take mid-commit
    // must never yank the mob sideways off its hole-ward slide.
    const gentle = mob.followLine.gentle === true || mob.followLine.guideKey != null;
    const newLine = win.m.face - win.m.dirSign * (VIRTUAL_W / 2);
    const continues = E !== prevAxis && wallContinuesAhead(mob, E, normYaw(E - rel * Math.PI / 2), win.m.face);
    return {
      axis: E,
      pinchTurn: !continues,
      // Turn takes carry an anchor point for beginTurn (eligibility
      // and approach-vs-pinch decided there).
      anchorPt: E !== prevAxis ? lineIntersectionPt(prevAxis, mob.followLine.line, newLine) : null,
      followLine: {
        axis: E,
        line: newLine,
        side: -win.m.dirSign,
        rel, virtual: true,
        touch: mob.followLine.touch === true,
        fresh: gentle ? GENTLE_FRESH_TICKS : TURN_HOLD_TICKS,
        face: win.m.face,
        liquidFace: faceIsLiquid(mob, win.m.cell),
        ...carriedRide(mob),
        gentle,
      },
    };
  }
  return null;
}

// Fields a rebuilt touch line carries over: ride clock, budgets, claims,
// guides, and the parallel flag. Freshness and geometry are re-measured per
// take.
function carriedRide(mob) {
  const vw = mob.followLine ?? {};
  return {
    t: vw.t ?? 0, wallSpan: vw.wallSpan,
    claimKey: vw.claimKey,
    guideKey: vw.guideKey, guideTx: vw.guideTx, guideTz: vw.guideTz,
    noSlide: vw.noSlide,
  };
}

// Release the virtual wall, keep the real lane: the ride is over (wall
// truly ended), the corridor — if any — continues on real probes.
function dropFollowLine(mob) {
  mob.followLine = null;
  mob.turnHold = 0;
  const turn = turnState(mob);
  turn.anchor = null;
  turn.pinch = false;
}

// Liquid-faced touch rides never round corners: at the first inner or
// outer corner the ride drops and the mob re-decides from scratch, so a
// corner can face it into the water instead of parading around it. Solid
// faces keep every corner take. The latch hold-off keeps the very next
// tick from re-grabbing the same edge.
function releaseLiquidRide(mob) {
  dropFollowLine(mob);
  dropLane(mob);
  mob.followCool = FOLLOW_COOL;
  mob.stuckT = 0;
  mob.servoStall = 0;
  return false;
}

// The plan vetoes a rail that runs against it: the plan chooses the
// route, the primitives only walk it. Two ways to run against it —
// the rail turns the wrong way (the direction test), or it drifts off
// the band around the planned cells (the distance test: a wall-follow
// that keeps riding, or switches to another wall, while the planned path
// walks away). An entry commit is exempt — its mouth lies on the path,
// so its approach serves the plan by construction.
function planVetoesRail(mob, axis) {
  if (!mob.nav || axis == null) return false;
  if (mob.roam?.entry === true) return false;
  if (!navPlanAllows(mob, axis)) return true;
  return navPathDistance(mob) > NAV_BAND;
}

// Drop a rail (a 1-wide lane and its touch line) as one: the plan's
// steering takes over from here, and the next latch is held off so the
// mob does not re-grab the same wall on the following tick.
function dropRail(mob) {
  dropFollowLine(mob);
  dropLane(mob);
  mob.followCool = FOLLOW_COOL;
  mob.stuckT = 0;
  mob.servoStall = 0;
}

function noseBlockedAt(mob, x, z, yaw) {
  const dx = Math.sin(yaw), dz = Math.cos(yaw);
  // A nose over a drop must not turn the air-wall guard into a solid wall.
  // Tolerance 0.05: standing feet ride at cellTop+0.01 (or +0.001 at
  // spawn), never exactly on the integer top groundBelow returns —
  // the exact compare read every standing nose as over a drop and
  // disarmed this guard (dead-end nose gate) in the real game.
  if (noseOverDrop(mob, x, z, yaw, 0.05)) return false;
  const nx = x + dx * mob.nose.along, nz = z + dz * mob.nose.along;
  // The passing grace, on the SIDE walls only: the offset shoulder already
  // grazes the wall face up to WALL_ALLOW deep, and the offset carries the
  // nose with it. Without the same grace here, a legal passing pose reads
  // as a wall ahead — the lane flips (a dead end) and the pair's sidestep
  // side inverts with it: the mob trembles sideways, and the flipped axis
  // latched into the nose turn spins it 180° at the crossing. The wall
  // ahead stays exact: the head still stops before it enters it.
  // Leave a small clearance so bounded move subdivision cannot end in a
  // barely-intersecting pose.
  const box = mob.nose.r + 0.03;
  return noseHitsSolid(nx, mob.pos.y, nz, box, mob.h, dx, dz, wallShrink(mob));
}

// A nearby corner is not a dead end: its body turn arc owns clearance, not
// the straight-ahead nose guard below. Only counts corners ahead of the
// travel axis: from inside a stub the corridor behind would otherwise read
// as a "turn ahead" and switch the nose guard off while the snout faces
// the end wall (nose buried to the body stop).
function hasTurnAhead(mob, forward) {
  // Members read FLAT cells: a rim/step-up cell beside the lane is
  // standable (legacy free) but is no turn to walk into at datum level —
  // counting it disarmed the dead-end nose gate in trenches, so the seek
  // walked the mob body-first into the end wall (nose disc buried).
  // No membership cache (a lane preset before any classifier tick):
  // read the same flat topology directly — a step-up side wall is no
  // turn to walk into, member or not.
  const cellFree = mob._onewide ? (x, z) => mob._onewide.cells.flatAt(x, z) : makeCellFree(mob);
  const cx = Math.floor(mob.pos.x), cz = Math.floor(mob.pos.z);
  for (let i = 0; i < CARDINALS.length; i++) {
    const [ax, az] = stepVec(CARDINALS[i]);
    for (let j = i + 1; j < CARDINALS.length; j++) {
      if (yawDiff(CARDINALS[i], CARDINALS[j]) !== Math.PI / 2) continue;
      const [bx, bz] = stepVec(CARDINALS[j]);
      if (cellFree(cx + ax, cz + az) && cellFree(cx + bx, cz + bz)) return true;
    }
  }
  for (const d of CARDINALS) {
    // Behind the snout there is no turn to walk into — only the corridor
    // already travelled. Counting it would disarm the guard exactly when
    // the nose meets a wall (stub ends, pocket backs).
    if (Math.abs(normYaw(d - forward)) > Math.PI / 2 + 1e-6) continue;
    const [fx, fz] = stepVec(d);
    if (!cellFree(cx + fx, cz + fz) || cellFree(cx + 2 * fx, cz + 2 * fz)) continue;
    for (const side of CARDINALS) {
      if (yawDiff(side, d) < 1e-6 || yawDiff(side, oppositeWind(d)) < 1e-6) continue;
      const [sx, sz] = stepVec(side);
      if (cellFree(cx + fx + sx, cz + fz + sz)) return true;
    }
  }
  return false;
}

// Dead-end seek: the classifier reads a wall 1.3 m out, but corridor may
// remain. A forward-facing nose guard stops at the actual wall and begins
// the U-turn before the head can clip through it; body-only probes still own
// turns and any angle away from a true dead end.
function seekDeadEnd(mob, dt, supported, floating, peers = null, rand = Math.random) {
  const forward = mob.lane.entry; // pre-flip axis: updateLane already swapped
  // Episode boundary: reaching a dead end and turning back ends the
  // approach episode the step trail was stamped in (stairs.js) — the way
  // back down a flight just climbed is an exit, never an orbit. Idempotent
  // per seek tick: the trail only repopulates on a step install, which
  // drops the lane and so never coincides with a seek.
  clearStepTrail(mob);
  // Dead-end lip exit, any direction: a lane dead end whose only onward
  // way is a level change (a pocket row, a stair head) takes the flight
  // now instead of seeking back and forth — offerLevelChange re-checks
  // every guard (nav/entry/passage ownership, trail rule) before installing.
  const lip = lipFlight(mob, null, true);
  if (lip && offerLevelChange(mob, rand, { clearOnly: true, heading: lip.yaw })) return false;
  // Recentre first (no corridor gate: a corner wedge is never a true
  // 1-wide cell, and that is exactly when the seek needs centring —
  // the axisOk probe below refuses any slide into a wall, and a stale
  // flipped follow line still pins the lateral via modulo-π).
  // A meeting at the dead-end tip still passes: hold the offset window so
  // the seek brushes past instead of releasing straight into a roam.
  // The ramp runs once per tick per drive (never in the grind-escape
  // refresh below, which shares upkeepPassing — a second step per tick
  // would double the slide speed).
  upkeepPassing(mob, dt, supported, floating, peers);
  applyPassRamp(mob, dt, supported, floating);
  mob._yieldHold = peers != null && turnYieldHold(mob, peers);
  const recentered = blueSlideAllowed(mob, peers, floating) ? centerPull(mob, dt, supported, floating, true, peers) : 0;
  // Dead-end seek refuses pit descents (see descendOk): the pit lip is
  // the end of the line — touch it, turn, leave. Peer-gated like every
  // other drive: the seek walks nose-to-the-end, so without the gate it
  // walks nose-through-the-peer standing there.
  let noseStopped = false;
  const makeSeek = () => {
    const sdriveBase = makeStepOk(mob, supported, floating, 0, mob.yaw, 0, wallShrink(mob));
    const wrapped = wrapStepOk(mob, sdriveBase);
    const noseGate = !hasTurnAhead(mob, forward) && yawDiff(mob.yaw, forward) < 0.1;
    // Stop clearance on straight dead ends (a 1-wide cell behind the
    // mob): probe the nose block 0.09 m ahead of the candidate so the
    // seek trips the turn with the snout short of the end face — the
    // pivot then starts from a pose whose disc/corner arc clears the
    // face, where the exact-touch stop dug the snout corners into it
    // on turn-out (spawned-at-the-end pacers included, settle target
    // and all). Pockets and jog corners keep the exact-touch stop.
    const [sgix, sgiz] = stepVec(forward);
    const sgl = Math.hypot(sgix, sgiz) || 1;
    const sgx = sgix / sgl, sgz = sgiz / sgl;
    const scells = mob._onewide?.cells;
    const scx = Math.floor(mob.pos.x), scz = Math.floor(mob.pos.z);
    const stopClear = scells && scells.oneAt(scx - sgix, scz - sgiz) ? 0.09 : 0;
    return (nx, nz) => {
      const voxelOk = wrapped(nx, nz) && descendOk(mob, nx, nz);
      if (!voxelOk) return false;
      if (peers && (!peerStepOk(mob, nx, nz, mob.pos.y, peers, null, null, peerBudget(mob)) ||
        !sweepDiscOk(mob, nx, nz, peers, null))) return false;
      const noseBlocked = noseGate && noseBlockedAt(mob, nx + sgx * stopClear, nz + sgz * stopClear, forward);
      if (noseBlocked) noseStopped = true;
      // Open lip reads as a dead end through the same nose liquid: past the
      // floor edge the head would hang over the void, so the step refuses
      // AND trips the turn — descendOk alone would stop the core at the lip
      // with the head dangling and no turn to leave on (a bare footNose
      // refusal without the trip would stall the same way). noseGate keeps
      // it to straight approaches, so corner blend arcs (which swing the
      // nose transiently, like the roof straddle) never trip it; floating
      // and falling mobs keep legacy reads.
      const lipBlocked = noseGate && supported && !floating &&
        !footingOkAt(mob, nx, nz, mob.pos.y, forward, mob.nose.along);
      if (lipBlocked) noseStopped = true;
      return !noseBlocked && !lipBlocked;
    };
  };
  const seek = driveToward(mob, dt, forward, makeSeek, moveVector, { rate: SERVO_TURN });
  if (seek.dist > 0) {
    // Still advancing: keep seeking with the forward axis restored.
    mob.lane = { axis: forward, entry: oppositeWind(forward), lockX: -1, lockZ: -1 };
    mob.stuckT = 0;
    mob._seekStall = 0;
    return true;
  }
  // A rail whose end the mob cannot pass (the head of a staircase, a newel
  // post): the dead-end seek would turn it in place forever, and the rail
  // would hold it against the corner forever. Bounded: after a stretch of
  // no progress the rail is released and the mob decides again (it walks
  // away, or takes the stairs).
  mob._seekStall = (mob._seekStall ?? 0) + dt;
  if ((mob._seekStall ?? 0) > DEAD_END_STALL_T) {
    mob._seekStall = 0;
    dropFollowLine(mob);
    dropLane(mob);
    mob.followCool = FOLLOW_COOL;
    mob.stuckT = 0;
    return false;
  }
  // Wedged seek (a peer hard-blocks the nose): release like a stalled
  // cruise instead of grinding in place — the roam routes around the
  // blocker where the rail never could. Strictly additive: without a peer
  // ahead servoStall passes through untouched (legacy voxel dynamics).
  if (recentered === 0 && seek.err < SERVO_SPIN && peers && mobBlocksAhead(mob, peers, null)) {
    mob.servoStall = (mob.servoStall ?? 0) + dt;
  }
  if (stallReleaseArmed(mob)) return releaseStalledLane(mob);
  // Nose contact: keep the flipped lane, rotate in place below (gated: the
  // flip must not sweep the nose discs through an adjacent peer).
  if (noseStopped) {
    mob.lane.lockX = Math.floor(mob.pos.x);
    mob.lane.lockZ = Math.floor(mob.pos.z);
    mob.noseTurn = { axis: mob.lane.axis, lockX: mob.lane.lockX, lockZ: mob.lane.lockZ, x: mob.pos.x, z: mob.pos.z };
  }
  mob.yawTarget = mob.lane.axis;
  driveToward(mob, dt, mob.lane.axis, () => () => false, moveVector, {
    rate: SERVO_TURN, turnOk: peers ? makeTurnGate(mob, peers, null) : null,
  });
  mob.stuckT = 0;
  return true;
}

// The one turn driver for every laned turn — 1-wide junctions, wall-
// follow engagements and corner roundings alike: an optional approach
// to the turn anchor along the yaw, then a timed swing onto the lane
// axis. The drive (cruiseLane) only ever walks along the live yaw, so
// no turn displaces laterally to the facing while it swings.
// Anchor sources, in precedence order:
// - a diagonal seam junction: the membership cell centre, approached
//   to its legacy 0.22 tolerance (void corner cells, no wall face to
//   clear, and the bit-identical seam traces depend on it);
// - `mob.turn.anchor`, stamped by the blue takes (inner-corner and
//   outer-rounding line intersections, fresh engagements' line point):
//   approached to TURN_ANCHOR_TOL before the swing, with take decisions
//   frozen meanwhile (anchorApproaching in servoTick) and a time-boxed
//   latch for probe-refused pinches — the turn lands on the line, so
//   pure blues never need the cruise slide. It rides on the mob, not
//   the lane object (lane objects are rebuilt per tick by the takes).
// The one turn state: swing progress (`from`/`t`), the approach latch
// (`key`), the stamped anchor and the pinch flag. Lazily created so
// lane-less mobs and bare test factories carry none of it.
function turnState(mob) {
  return mob.turn ??= { from: null, t: 0, key: null, anchor: null, pinch: false };
}
function laneAnchorOf(mob) {
  const cell = mob._onewide?.atSeam ? mob._onewide?.cell : null;
  if (cell && mob.lane) {
    const [oax, oaz] = stepVec(mob.lane.axis);
    if (oax && oaz) {
      return { x: cell[0] + 0.5, z: cell[1] + 0.5, tol: 0.22, key: `${cell[0]},${cell[1]}:${mob.lane.axis}` };
    }
  }
  return turnState(mob).anchor;
}
function makeTurnAnchor(x, z, axis, dx = 0, dz = 0, tol = TURN_ANCHOR_TOL) {
  return { x, z, tol, key: `${x.toFixed(2)},${z.toFixed(2)}:${axis}`, dx, dz };
}
// Stamp a turn anchor, or flag the pinch turn when the anchor is not
// approachable from here (corner-touching geometry: approaching it
// crosses take-decision boundaries mid-turn and the ride unravels).
// Pinch turns swing by time from the take position like the legacy
// rounds, with the slide allowed until the next anchored turn.
function stampAnchor(mob, anchor, forcePinch = false, clearTol = 0.15) {
  const turn = turnState(mob);
  if (anchor && !forcePinch && anchorReachable(mob, anchor, clearTol)) {
    turn.anchor = anchor;
    turn.pinch = false;
  } else {
    turn.anchor = anchor;
    turn.pinch = anchor != null;
  }
}
// Is the mob still short of its stored anchor along the direction it
// was travelling when the anchor was stamped? Past it, the approach
// would walk backwards — latch and swing by time instead.
function anchorAhead(mob, a) {
  return (a.x - mob.pos.x) * a.dx + (a.z - mob.pos.z) * a.dz > a.tol;
}
// Intersection of the old and new follow lines — the bend point a corner
// turn is built around. Old/new axes are perpendicular, so each line
// supplies one coordinate of the point.
function lineIntersectionPt(oldAxis, oldLine, newLine) {
  const [oax] = stepVec(oldAxis);
  return oax !== 0 ? { x: newLine, z: oldLine } : { x: oldLine, z: newLine };
}
// The one stamp entry for every blue turn (engagement, inner/outer
// corners, follow-exit turns, straight-line re-anchors): eligibility
// and the approach-vs-pinch decision live here, nowhere else. Sites
// only construct the anchor point; `continues` (the new face runs on)
// and `clearTol` (approach clearance) are the caller-supplied geometry.
function beginTurn(mob, pt, axis, dx, dz, { continues = true, floating = false, clearTol = 0.15 } = {}) {
  const fl = mob.followLine;
  const eligible = pt && mob.lane && fl?.touch === true && fl.guideKey == null &&
    fl.gentle !== true && fl.noSlide !== true && fl.liquidFace !== true &&
    !liquidGated(mob, floating);
  if (!eligible) { const turn = turnState(mob); turn.anchor = null; turn.pinch = false; return; }
  const anchor = makeTurnAnchor(pt.x - dx * TURN_ANCHOR_BACK, pt.z - dz * TURN_ANCHOR_BACK, axis, dx, dz,
    continues ? TURN_ANCHOR_TOL : Infinity);
  stampAnchor(mob, anchor, !continues, clearTol);
}
// Pure wall-follows never slide laterally — not in cruise, not in a
// seek, not in a hold. Their turns land them on the line by geometry
// (anchored approach + swing in blendTurn, like 1-wide junctions
// landing on the cell centre), and any residual offset from a
// disturbance simply persists in parallel until the next anchored
// turn re-centres it. Two sanctioned exceptions keep the legacy slide:
// entry-owned rides (guided hole-ward slide, pending erect — the entry
// machinery rides its line) and live peer meetings (the sidestep is a
// lateral maneuver by design; there is no forward room to walk out of
// a nose-to-nose pair). Red rails are not touch rides and keep their
// centering slide untouched.
// Liquid gate for the zero-slide regime: only water the mob is about
// to ENTER keeps the legacy slide (and never stamps anchors) —
// floating in it, already in the liquid regime, or an accessible tall
// column straight ahead (the entry probe: surface above the step-up
// window, pools and shallow troughs never arm it). A walled column —
// solid face between mob and water — probes null and rides as the
// plain wall it is; liquid drives own their graze allowances and
// deterministic exit latches around rims and pillars, and the walked
// convergence reshuffles column metering past what those absorb
// (liquidcolumn crowd/stress rigs).
function liquidGated(mob, floating = false) {
  if (floating || mob.liquid != null || liquidEntryProbe(mob, floating) != null) return true;
  // Tall water nearby (a column beside a solid face, which the frontal
  // probe cannot see): dry approaches to its mouth still reshape
  // column metering, so the legacy regime covers the neighbourhood —
  // shallow water (troughs, pools) never gates.
  if (!liquidOverlapAt(mob.pos.x, mob.pos.y, mob.pos.z, mob.hw + 3.0, mob.h + 1)) return false;
  for (const [ox, oz] of [[0, 0], [2.5, 0], [-2.5, 0], [0, 2.5], [0, -2.5], [2.5, 2.5], [2.5, -2.5], [-2.5, 2.5], [-2.5, -2.5]]) {
    const span = liquidSpanAt(mob.pos.x + ox, mob.pos.z + oz, mob.pos.y, mob.h);
    if (span && span.top - span.bottom >= 3) return true;
  }
  return false;
}
function pureBlue(mob, floating = false) {
  // Gentle rides (2-wide mouth exits) converge by their soft slide by
  // design — passage threading machinery, like guided rides.
  return !liquidGated(mob, floating) && mob.followLine?.touch === true && mob.followLine.guideKey == null &&
    mob.roam?.entry !== true && mob.followLine.liquidFace !== true &&
    mob.followLine.gentle !== true;
}
function meetingAhead(mob, peers) {
  if (!peers || !mob.lane) return false;
  const [ax, az] = stepVec(mob.lane.axis);
  for (const o of peers) {
    if (o === mob || !o.alive || !peerYOverlap(mob, o)) continue;
    const dx = o.pos.x - mob.pos.x, dz = o.pos.z - mob.pos.z;
    const along = dx * ax + dz * az, lat = dx * -az + dz * ax;
    if (along > -1.0 && along < 2.2 && Math.abs(lat) < 1.2) return true;
  }
  return false;
}
function blueSlideAllowed(mob, peers, floating = false) {
  if (!pureBlue(mob, floating)) return true;
  if (turnState(mob).pinch) return true;
  if (mob._lineOff) return true;
  return meetingAhead(mob, peers);
}
// Lateral distance from the follow line (pure rides carry no sidestep
// offset here — _lineOff rides are slide-exempt and never re-anchor).
function blueLineOffset(mob) {
  if (!mob.lane || !mob.followLine) return 0;
  const [ax] = stepVec(mob.lane.axis);
  return ax !== 0 ? Math.abs(mob.followLine.line - mob.pos.z) : Math.abs(mob.followLine.line - mob.pos.x);
}
// Fresh re-anchor point on the line ahead of the mob (straight-line
// S-curve stamp, dir = current lane axis).
function reanchorPoint(mob) {
  const [ax, az] = stepVec(mob.lane.axis);
  const line = mob.followLine.line;
  return ax !== 0
    ? { x: mob.pos.x + ax * ENGAGE_ANCHOR_AHEAD, z: line }
    : { x: line, z: mob.pos.z + az * ENGAGE_ANCHOR_AHEAD };
}
// Stepped face ahead: the wall face measured 2–3 cells ahead along
// the lane differs from the followed face plane (teeth, diagonal
// steps). Anchored approaches/S-curves there land off-line and the
// straight keep collapses into seam/red drops — those corners ride
// the pinch mode (marker swing + legacy slide) instead.
function steppedFaceAhead(mob) {
  if (!mob.lane || !mob.followLine || mob.followLine.face == null) return false;
  const [ax, az] = stepVec(mob.lane.axis);
  const check = normYaw(mob.lane.axis - (mob.followLine.rel ?? 1) * Math.PI / 2);
  for (const ahead of [2.0, 3.0]) {
    const m = measureWallTake(mob, mob.lane.axis, check,
      { x: mob.pos.x + ax * ahead, z: mob.pos.z + az * ahead }, 2.2, true);
    if (m && Math.abs(m.face - mob.followLine.face) > 1e-9) return true;
  }
  return false;
}
// Does the wall face continue on the same plane two cells ahead
// along the new axis? Anchored approaches settle only on continuing
// faces; at a 1-cell face (corner-touching steps) the turn rides the
// pinch mode instead (marker swing + legacy slide).
function wallContinuesAhead(mob, axis, checkYaw, face) {
  const [ax, az] = stepVec(axis);
  const m = measureWallTake(mob, axis, checkYaw,
    { x: mob.pos.x + ax * 2.0, z: mob.pos.z + az * 2.0 }, 2.2, true);
  return m != null && Math.abs(m.face - face) < 1e-9;
}
// Is a stored anchor approach still walking to its point (unlatched,
// yaw far from the lane axis)? While true, servoTick freezes take
// re-decisions — the approach path must not cross a take-decision
// boundary mid-turn (the corner-touching failure of the naive
// approach). The lane holds; blendTurn drives the bearing.
function anchorApproaching(mob) {
  const a = turnState(mob).anchor;
  return !!a && !!mob.lane && turnState(mob).key !== a.key && anchorAhead(mob, a) &&
    anchorReachable(mob, a) &&
    (Math.abs(normYaw(mob.lane.axis - mob.yaw)) > Math.PI / 8 ||
     Math.hypot(a.x - mob.pos.x, a.z - mob.pos.z) > a.tol);
}
// Can the body actually walk the straight segment to the anchor? At a
// corner-touching pinch the anchor sits across the inflated corner
// square — approaching it stalls against the diagonal cells and the
// take decisions flip; there the turn latches and swings by time from
// the take position instead (the baseline corner behaviour).
function anchorReachable(mob, a, clearTol = 0.15) {
  if (Math.hypot(a.x - mob.pos.x, a.z - mob.pos.z) <= a.tol) return true;
  if (!segmentWalkable(mob, mob.pos.x, mob.pos.z, a.x, a.z)) return false;
  // Inflated-clearance samples along the segment: a bare-walkable
  // segment can still thread a corner-touching pinch, where
  // approaching changes which takes measure valid mid-turn — swing
  // by time there instead. Only a substantial overlap on BOTH axes
  // counts (the pinch corner); a shallow graze along one face
  // (correction toward a pressed wall) still approaches.
  const hw2 = mob.hw + 0.12;
  const solidAt = makeCellSolid(mob);
  for (const t of [0.25, 0.5, 0.75]) {
    const mx = mob.pos.x + (a.x - mob.pos.x) * t, mz = mob.pos.z + (a.z - mob.pos.z) * t;
    for (let bx = Math.floor(mx - hw2); bx <= Math.floor(mx + hw2); bx++) {
      for (let bz = Math.floor(mz - hw2); bz <= Math.floor(mz + hw2); bz++) {
        if (!solidAt(bx, bz)) continue;
        const ox = Math.min(mx + hw2, bx + 1) - Math.max(mx - hw2, bx);
        const oz = Math.min(mz + hw2, bz + 1) - Math.max(mz - hw2, bz);
        if (ox > clearTol && oz > clearTol) return false;
      }
    }
  }
  return true;
}
// Junction turning: timed blend swinging from the entry heading toward the
// exit axis over BLEND_T, starting exactly at the current yaw — never a
// snap, so the drive never spins in place. Distance-based blending
// deadlocks (the target converges only as the mob nears the cell centre,
// but the nose-footing probe can refuse that very approach); time
// converges regardless of position, and the drive probes keep every arc
// honest. Seam turns carrying an approach anchor first walk to it along
// the yaw (the approach bearing) — a blend starting off-anchor swings the body over
// the lateral corner cells (poses there refuse on footing, the lane
// stalls at the corner point and drops). Every other tick holds the
// lane axis directly.
function blendTurn(mob, dt, res) {
  const turn = turnState(mob);
  let anchor = mob.lane ? laneAnchorOf(mob) : null;
  // A stored anchor is consumed the tick *after* its swing completes,
  // so the final swing tick still reads as turning in cruiseLane.
  if (anchor && anchor === turn.anchor && turn.key === anchor.key &&
      turn.t >= 1 && turn.from != null) {
    turn.anchor = null;
    anchor = null;
  }
  if (res.event === "junction" || res.event === "lock-turn" || turn.anchor) {
    // Latched per turn: once centred, the blend owns the turn —
    // re-seeking on overshoot would ping-pong around the anchor and
    // never finish the swing. Straight-through junctions (no real
    // turn) never seek at all: the lane already runs through centre.
    // Stored anchors approach regardless of yaw error (a straight-line
    // re-anchor starts yaw-aligned); derived seam anchors keep the
    // legacy far-yaw gate.
    if (anchor?.tol != null && turn.key !== anchor.key &&
        (anchor === turn.anchor ||
         Math.abs(normYaw(mob.lane.axis - mob.yaw)) > Math.PI / 8)) {
      const dcx = anchor.x - mob.pos.x, dcz = anchor.z - mob.pos.z;
      // Stored anchors carry the approach clock (derived seam anchors
      // are rebuilt per tick and keep the pure distance rule).
      const stored = anchor === turn.anchor;
      if (stored) anchor.t = (anchor.t ?? 0) + dt;
      if (Math.hypot(dcx, dcz) > anchor.tol && anchorAhead(mob, anchor) &&
          (!stored || anchorReachable(mob, anchor)) &&
          !(stored && anchor.t > TURN_ANCHOR_TIMEOUT)) {
        mob.yawTarget = Math.atan2(dcx, dcz);
        turn.from = null; turn.t = 0;
        return;
      }
      turn.key = anchor.key;
    }
    // Restart the swing only for a fresh junction (blend finished or never
    // started): re-resetting from the live yaw every tick turns the 0.3 s
    // ease into a permanent creep, so the drive marches diagonally instead
    // of turning — open-field wall rides would parade instead of rounding.
    // A persistent junction rides out one single blend, like a one-tick one.
    // Anchor turns restart on the fresh anchor alone (turn.from cleared
    // by the approach phase or the lane-less drop before it).
    if ((res.event === "junction" && (turn.t >= 1 || turn.from == null)) ||
        (anchor && turn.anchor && turn.from == null)) {
      turn.from = mob.yaw; turn.t = 0;
    }
    const from = turn.from ?? mob.yaw;
    const t = Math.min(1, turn.t + dt / BLEND_T);
    turn.t = t;
    const s = t * t * (3 - 2 * t);
    mob.yawTarget = from + normYaw(mob.lane.axis - from) * s;
  } else {
    turn.from = null;
    turn.t = 0;
    mob.yawTarget = mob.lane.axis;
  }
}


// In-place lane flip (shared by the stall release and the turn-away
// escape): reverse the lane axis keeping the line, reset the stall
// clocks. The turn below expresses it (gated); the escape arms its
// maneuver flag on top.
// R10 (onewide.js): the unstick answer for a 1-wide member. A member
// pacing or circling on its own rail is the rail at work (a tight network
// has no stride elsewhere); a stuck one turns its lane around in place; a
// laneless one takes back the open cardinal nearest its facing. Floaters
// and non-members fall through to the ordinary escape.
function railEscape(mob, kind, floating) {
  if (!mob._onewide || floating || mob.roam?.entry || mob.nav) return false;
  if (mob.lane && kind !== "stuck") return true;
  if (mob.lane) {
    railFlip(mob);
    return true;
  }
  const axis = onewideRailAxis(mob);
  if (axis == null) return false;
  mob.roam = null; mob.followLine = null;
  mob.lane = { axis, entry: oppositeWind(axis), lockX: null, lockZ: null };
  mob.servoStall = 0; mob.stuckT = 0;
  return true;
}
// One in-place rail flip per RAIL_FLIP_COOL: a member stalled again right
// after turning holds (stall clock reset) instead of pirouetting. A U-turn
// passes through a perpendicular pose on one side or the other: when either
// digs deeper into a nearby body (a ghost partner aside), the member holds
// its rail instead — the head would sweep through that body.
const RAIL_FLIP_COOL = 1.0;
let _flipPeers = null;
function flipSweepClear(mob) {
  for (const o of _flipPeers ?? []) {
    if (o === mob || !o.alive || !peerYOverlap(mob, o)) continue;
    if (onewideGhost(mob, o)) continue;
    const dx = o.pos.x - mob.pos.x, dz = o.pos.z - mob.pos.z;
    if (dx * dx + dz * dz > 9) continue;
    // A body close by and off the lane axis (beside a mouth, in a junction
    // arm) is inside the swing whatever its current overlap.
    if (mob.lane && dx * dx + dz * dz < 1.44) {
      const [lx, lz] = stepVec(mob.lane.axis);
      if (Math.abs(dx * -lz + dz * lx) > 0.25) return false;
    }
    const pen = (yaw) => worstPairPenAt(mob.pos.x, mob.pos.z, Math.sin(yaw), Math.cos(yaw),
      mob.hw, mob.nose, mob.tail, o, 0, 0)?.pen ?? 0;
    const cur = pen(mob.yaw);
    if (pen(mob.yaw + Math.PI / 2) > cur + 1e-6 || pen(mob.yaw - Math.PI / 2) > cur + 1e-6) return false;
  }
  return true;
}
function railFlip(mob) {
  mob.servoStall = 0; mob.stuckT = 0;
  if ((mob._railFlipT ?? 0) > 0 || !flipSweepClear(mob)) return;
  mob._railFlipT = RAIL_FLIP_COOL;
  flipLaneInPlace(mob);
}
function flipLaneInPlace(mob) {
  mob.lane = { axis: oppositeWind(mob.lane.axis), entry: mob.lane.axis, lockX: -1, lockZ: -1 };
  mob.servoStall = 0;
  mob.stuckT = 0;
}

// Lane release to roam (shared by the stall release branches): drop the
// virtual wall and the lane, arm the latch cooldown. Entry commits re-arm
// their directed touch from the new spot (see callers).
function releaseLaneToRoam(mob) {
  mob.servoStall = 0;
  dropFollowLine(mob);
  dropLane(mob);
  mob.followCool = FOLLOW_COOL;
}

// Stalled-lane release (shared by the cruise and dead-end-seek stall
// guards): a lane that cannot advance, slide, or turn releases instead of
// grinding peers forever — touch rides U-turn in place keeping the line
// (guided violet rides release to the direct entry walk, cooled-mouth flips
// release to roam), red rails release to roam. Returns the servo verdict.
function releaseStalledLane(mob) {
  // A fully stalled lane (wedged nose, refused slide, aligned yaw) always
  // releases — touch rides included: nose contact leads body contact by a
  // few ticks, so genuine dead ends and inner corners U-turn long before
  // the 0.75 s trip, while a peer grind trips the mutual turn-away first
  // (see grindWatchTick) instead of freezing in place. The in-place
  // U-turn pace keeps moving, so it never trips it.
  {
    if (mob.followLine?.touch === true && mob.lane) {
      // A guided (violet) ride never U-turns in place: release to the
      // direct entry walk (re-armed — dock, stall latch, or hold take it
      // from the new spot).
      if (guidedActive(mob)) {
        mob.roam.stallT = 0;
        mob.roam.latchTried = false;
        releaseLaneToRoam(mob);
        return false;
      }
      // Stalled touch ride: U-turn in place and keep the line (never
      // drop) — same rule as the no-solution U-turn above — unless the flip
      // runs back into the cooled mouth: release to roam instead (the roam
      // veto walks the cooldown out rather than strolling back in).
      if (backIsCooled(mob, mob.lane.axis)) {
        releaseLaneToRoam(mob);
        return false;
      }
      flipLaneInPlace(mob);
      return true;
    }
    // R10: a 1-wide member never leaves its rail on a stall — it turns
    // around in place and walks the other way (a dead end, a wedge); a
    // flip already turned within RAIL_FLIP_COOL holds instead of spinning
    // back (the ghost pass opens the knot meanwhile).
    if (mob._onewide && mob.lane && !mob.roam?.entry) {
      railFlip(mob);
      return true;
    }
    mob.lane = null; mob.servoStall = 0; mob.followCool = FOLLOW_COOL;
    mob.turnHold = 0;
    // A released entry re-arms its directed touch from the new spot.
    if (mob.roam?.entry) { mob.roam.stallT = 0; mob.roam.latchTried = false; }
    return false;
  }
}

// Sidestep offset for a peer-stalled wall ride: hold a validated parallel
// instead of grinding nose-to-nose on one line. The offset lives beside
// the follow line (never in it: takes re-erect the measured line every
// tick and would wipe a rebased one) and biases only the lateral slide
// target — probes, takes, and the virtual wall keep reading the real
// corridor. The slide converges gradually (no hop); gates let the pair
// walk past each other abreast. Roles break the mirror grind
// deterministically: the higher peer index sidesteps, the lower holds its
// line — no rand, no negotiation, no line-swapping loop (live-peer
// validation refuses a sidestep back onto the holder). Guided entries keep
// their claimed slots and mouth exits keep their threading offset; red
// rails recentre instead. Cleared once no peer holds the line nearby.
function tryLaneSidestep(mob, supported, floating, peers) {
  const vw = mob.followLine;
  if (!vw || vw.touch !== true || vw.noSlide === true) return false;
  if (guidedActive(mob) || mob.roam?.entry === true) return false;
  if ((mob._peerIdx ?? 0) % 2 === 0) return false;
  const [ax, az] = stepVec(mob.lane.axis);
  const msx = Math.sin(mob.yaw), msz = Math.cos(mob.yaw);
  for (const s of [1, -1]) {
    const px = mob.pos.x + -az * s * 0.8, pz = mob.pos.z + ax * s * 0.8;
    // Unwrapped voxel probe: the sidestep leaves the virtual corridor on
    // purpose, so the complementary wall must not veto it — only real
    // walls, pits, and live peers gate the escape.
    const base = makeStepOk(mob, supported, floating, 0, mob.lane.axis, 0, wallShrink(mob));
    if (!base(px, pz)) continue;
    if (!descendOk(mob, px, pz)) continue;
    const pen = peerPenAt(mob, px, pz, msx, msz, mob.pos.y, peers, null);
    if (pen > CROSS_BUDGET) continue;
    mob._lineOff = (mob._lineOff ?? 0) + (ax === 0 ? -az : ax) * s * 0.8;
    mob._lineOffAxis = mob.lane.axis;
    return true;
  }
  return false;
}

// Grinding-peer scan (shared by the courtesy hold, the grind watch, and
// the escape): one pass reads the live same-level peers — the deepest
// current circle-pair penetration (who grinds, how deep) and the closest
// center distance (the grind-window leash). Never three separate scans.
const _grindNear = [];
function grindScan(mob, peers, grid = null) {
  let best = null, worst = 0, nearest = Infinity;
  const msx = Math.sin(mob.yaw), msz = Math.cos(mob.yaw);
  const list = grid ? queryMobGrid(grid, mob.pos.x, mob.pos.z, 3.5, _grindNear) : (peers ?? []);
  for (const o of list) {
    if (o === mob || !o.alive) continue;
    if (!peerYOverlap(mob, o)) continue;
    // A live 1-wide partner is the rules' business (meeting, R9 ghost, R8
    // yield): no grind escape or courtesy hold drops a member's rail over it.
    if (isOnewidePeer(mob, o)) continue;
    const dx = o.pos.x - mob.pos.x, dz = o.pos.z - mob.pos.z;
    const d2 = dx * dx + dz * dz;
    const d = Math.sqrt(d2);
    if (d < nearest) nearest = d;
    if (d2 > 3 * 3) continue;
    const w = worstPairPenAt(mob.pos.x, mob.pos.z, msx, msz,
      mob.hw, mob.nose, mob.tail, o, 0, 0);
    if (w != null && w.pen > worst) { worst = w.pen; best = o; }
  }
  return { peer: best, pen: worst, dist: nearest };
}

// A validated heading away from the grinder: 8 winds ordered by turn
// cost from the current yaw (narrowest first), each probed end-to-end
// against voxels (segment) and live peers — the same strictness as the
// stuck detour, so a leave never walks into a wall, a pit, or the next
// mob. The endpoint must gain separation from the grinder, so every
// validating wind actually leaves. Cheapest turn wins: a lateral sidestep
// out of nose contact sweeps shallow (the nose moves off the peer instead
// of orbiting through it); the full about-face only deals when boxed in.
// Null when boxed in (the caller holds instead). No nose-tip endpoint
// probe: a committed detour drives nose-first into its endpoint, but a
// leave turns en route and the per-tick drive probes own wall clearance —
// grazing the snout disc on a jamb must not veto the only way out.
function pickAwayHeading(mob, peer, supported, floating, peers, grid, dist) {
  const nowD = Math.hypot(mob.pos.x - peer.pos.x, mob.pos.z - peer.pos.z);
  const P = Math.PI;
  const winds = [0, P / 4, -P / 4, P / 2, -P / 2, (3 * P) / 4, -(3 * P) / 4, P];
  for (const dh of winds) {
    const h = normYaw(mob.yaw + dh);
    const sx = Math.sin(h), cz = Math.cos(h);
    const tx = mob.pos.x + sx * dist, tz = mob.pos.z + cz * dist;
    if (Math.hypot(tx - peer.pos.x, tz - peer.pos.z) < nowD - 1e-6) continue;
    if (mobBlockedAt(mob, tx, tz, mob.pos.y, peers, PICK_COMFORT, grid)) continue;
    // Route validation paired with the turn-away ownership (leaveAndYield
    // sets _turnAway/_detour, both level owners — see pickDetourTarget).
    if (!segmentWalkable(mob, mob.pos.x, mob.pos.z, tx, tz, false)) continue;
    return h;
  }
  return null;
}

// Directed leave: drop any rail, commit a validated away heading open-loop
// (the roam ignore-plan flag below keeps the planner from yanking it back
// into the peer for the span), and — on repeats — double the latch
// cooldown so the yielder does not re-latch straight back in. Returns
// false when no away heading validates (boxed: the caller holds).
function leaveAndYield(mob, dt, supported, floating, peers, grid, peer, extended) {
  const dist = extended ? YIELD_DIST : LEAVE_DIST;
  const span = extended ? YIELD_SPAN : LEAVE_SPAN;
  const away = pickAwayHeading(mob, peer, supported, floating, peers, grid, dist);
  if (away == null) return false;
  mob.lane = null; mob.followLine = null; mob.turnHold = 0;
  mob.servoStall = 0; mob.stuckT = 0;
  mob.followCool = extended ? FOLLOW_COOL * 2 : Math.max(mob.followCool ?? 0, FOLLOW_COOL);
  const t = { x: mob.pos.x + Math.sin(away) * dist, z: mob.pos.z + Math.cos(away) * dist };
  mob.target = t; mob.wanderT = span;
  mob.roam = { mode: "commit", heading: away, target: t, tgt: t, t: 0, span };
  mob._detour = true; mob._planHold = null; mob._prevForce = null; mob._rebase = false;
  mob._turnAway = span;
  mob._progTgt = null; mob._progBad = 0; mob._progAge = 0;
  return true;
}

// Mutual turn-away escape for a sustained peer grind: both parties turn
// and leave in appropriate directions instead of parking in contact, so
// every episode breaks within the stuck budget. Roles are generic
// (committed line vs free seek), never one-off kinds:
// - touch ride: sidestep onto a validated parallel when one opens (a pass,
//   not a retreat); else flip in place keeping the line — the follower
//   keeps its line — unless the way back runs into a cooled mouth, which
//   releases to a directed leave instead;
// - red rail: release to a directed leave (no line to keep);
// - lane-less: directed away leave, long with latch cooldown on repeats;
// - both touch on a repeat: the higher peer index yields fully (drop + long
//   leave) while the lower holds its line — deterministic, no negotiation;
// - priority: against a free peer the touch ride holds its line (the peer's
//   own episode yields it); against a peer that cannot maneuver (parked,
//   guided, holder) the touch ride yields by flipping again.
// Guided entries, holders, smooth crossings, and stationary mobs never
// maneuver (caller gates them); their peers' episodes yield instead.
// Returns true when a maneuver or hold started (the tick is done),
// false on a clean sidestep (the drive below resumes) or when boxed.
function peerGrindEscape(mob, dt, supported, floating, peers, grid, knownGrinder = null) {
  const grinder = knownGrinder ?? grindScan(mob, peers, grid).peer;
  if (!grinder) { mob._peerStall = 0; return false; }
  // A live 1-wide crossing owns the meeting: the grind escape would fight
  // the sidestep (dropping the rail the crossing rides on), so it never
  // runs while the crossing holds — 1-wide meetings sort themselves out
  // through the rule set (R8 owns deadlocks). Re-arm and keep driving.
  if (onewideSidestepPeer(mob)) {
    mob._peerStall = 0; mob.servoStall = 0;
    upkeepPassing(mob, dt, supported, floating, peers);
    return false;
  }
  // R10: a 1-wide member never leaves its rail over a grind (a body that is
  // not its rail neighbour: parked, or standing in the open beyond a mouth).
  // A body ahead on the lane: turn around on the rail and walk away. Beside
  // or behind: hold the rail and let it leave — a flip in place would sweep
  // the head through it. The progress ledger owns a hold that never ends.
  if (mob._onewide && mob.lane && !mob.roam?.entry) {
    mob._peerStall = 0; mob.servoStall = 0;
    const [lx, lz] = stepVec(mob.lane.axis);
    const gx = grinder.pos.x - mob.pos.x, gz = grinder.pos.z - mob.pos.z;
    if ((gx * lx + gz * lz) / (Math.hypot(gx, gz) || 1) > 0.7) railFlip(mob);
    return false;
  }
  // Held 1-wide passing (or its settle tail) never escalates: brushes
  // inside the passing budget are the crossing working, not a grind —
  // keep driving instead of flipping or leaving. Past the budget the
  // upkeep already dropped the window, so reaching here means a true
  // wedge: fall through to legacy.
  if (passSlideActive(mob)) {
    const msx = Math.sin(mob.yaw), msz = Math.cos(mob.yaw);
    const w = worstPairPenAt(mob.pos.x, mob.pos.z, msx, msz,
      mob.hw, mob.nose, mob.tail, grinder, 0, 0);
    if (w == null || w.pen <= PASS_BUDGET) {
      mob._peerStall = 0; mob.servoStall = 0;
      upkeepPassing(mob, dt, supported, floating, peers);
      return false;
    }
    // Over the budget: true wedge, not a crossing — close the window so
    // no stale parallel survives the handoff to the legacy escape below.
    // Soft close (the offset glides home instead of snapping): the escape
    // below runs open-loop and never steers off the offset number, so a
    // snap would only teleport the slide target for no reason.
    dropPassing(mob);
  }
  const touch = mob.followLine?.touch === true && mob.lane != null;
  if (touch && tryLaneSidestep(mob, supported, floating, peers)) {
    mob._peerStall = 0; mob.servoStall = 0;
    return false;
  }
  // Episode memory: re-grinding the same peer inside the window escalates;
  // past it the slate is clean. Sidestep passes (above) never count.
  let ep = 1;
  if (mob._grindPeer === grinder && (mob._grindCool ?? 0) > 0) ep = (mob._grindEp ?? 1) + 1;
  mob._grindPeer = grinder; mob._grindEp = ep; mob._grindCool = GRIND_WINDOW;
  mob._peerStall = 0; mob.servoStall = 0; mob._peerHold = false; mob._holdTurn = false;
  mob._planHold = null; mob._prevForce = null;
  const peerTouch = grinder.followLine?.touch === true;
  const peerMovable = (grinder.speed ?? 0) > 0 && !guidedActive(grinder) &&
    grinder.roam?.entry !== true && mobRank(grinder) < 3;
  const extended = ep >= 2;
  if (!touch) {
    // Red rail or lane-less: the free party yields, long on repeats.
    if (leaveAndYield(mob, dt, supported, floating, peers, grid, grinder, extended)) return true;
    return false;
  }
  // Turn away: flip in place keeping the line — unless the previous flip
  // has not expressed yet (yaw still off the lane axis): flipping again
  // reverses a turn in progress and ping-pongs in place, so hold and let
  // the turn finish instead. A piled-up episode count yields fully instead
  // of holding forever: drop the line and leave like the free party.
  const yawErr = Math.abs(normYaw(mob.yaw - mob.lane.axis));
  if (ep >= 3) {
    if (leaveAndYield(mob, dt, supported, floating, peers, grid, grinder, true)) return true;
  }
  if (yawErr > 0.5) {
    mob._peerHold = true; mob._peerHoldAxis = mob.lane.axis; mob._peerHoldT = 0;
    mob._holdTurn = true;
    mob.stuckT = 0;
    return true;
  }
  if (extended && peerTouch && peerMovable) {
    if ((mob._peerIdx ?? 0) > (grinder._peerIdx ?? 0)) {
      if (leaveAndYield(mob, dt, supported, floating, peers, grid, grinder, true)) return true;
    }
    // Lower index holds its line: the higher peer yields fully instead.
    mob._peerHold = true; mob._peerHoldAxis = mob.lane.axis; mob._peerHoldT = 0;
    mob.stuckT = 0;
    return true;
  }
  if (extended && !peerTouch) {
    // Priority: the line holder keeps its line, the free peer yields via
    // its own episode — unless the peer cannot maneuver at all (parked,
    // guided, holder), in which case flip again rather than hold forever.
    if (peerMovable) {
      mob._peerHold = true; mob._peerHoldAxis = mob.lane.axis; mob._peerHoldT = 0;
      mob.stuckT = 0;
      return true;
    }
  }
  // Turn away: flip in place keeping the line; a cooled way back releases
  // to a directed leave instead of flipping into the mouth. The flip arms
  // the maneuver flag too: the turn below is the resolution (bounded,
  // open-loop), not a new grind.
  if (backIsCooled(mob, mob.lane.axis)) {
    if (leaveAndYield(mob, dt, supported, floating, peers, grid, grinder, extended)) return true;
    return false;
  }
  flipLaneInPlace(mob);
  mob._turnAway = Math.max(mob._turnAway ?? 0, 0.5);
  return true;
}

// Grind-window accrual (shared by the laned and lane-less watches):
// contact — or a backstop-confirmed overlap — opens a window keyed on the
// closest peer distance; closing by more than the leash restamps it (an
// approach walks through), while grinding in place accrues to the trip.
// Self displacement lies here (the push-apart/walk-back sawtooth moves
// every tick, shared shoves move both), the snout reads far, but the pair
// distance only closes on a real approach.
function grindAccrue(mob, dt, penPeak, pushed, minD) {
  if (penPeak > 0.03 || pushed) {
    if (mob._grindD == null) { mob._grindD = minD; }
    else if (mob._grindD - minD > 0.2) {
      mob._grindD = minD; mob._peerStall = 0;
      return;
    }
    mob._peerStall = (mob._peerStall ?? 0) + dt;
  } else if (penPeak <= 0.01) {
    mob._grindD = null;
    mob._peerStall = Math.max(0, (mob._peerStall ?? 0) - dt * 4);
  } else {
    mob._peerStall = Math.max(0, (mob._peerStall ?? 0) - dt);
  }
}

// Grind watch (shared by the laned cruise and the lane-less tick): accrue
// live contact over the pair-distance leash, trip the mutual turn-away
// escape past GRIND_T. Returns the escape verdict (true = the tick is
// done). The caller gates eligibility — the lane-less path skips holders,
// smooth crossings, entries, and active maneuvers; the laned path always
// watches (holders never maneuver — their peers' episodes yield instead,
// enforced inside the escape).
function grindWatchTick(mob, dt, supported, floating, peers, grid) {
  const pushed = mob._pushed === true;
  mob._pushed = false;
  if (peers == null) { mob._peerStall = 0; return false; }
  const s = grindScan(mob, peers, grid);
  grindAccrue(mob, dt, s.pen, pushed, s.dist);
  if ((mob._peerStall ?? 0) > GRIND_T) {
    mob._peerStall = 0;
    return peerGrindEscape(mob, dt, supported, floating, peers, grid, s.peer);
  }
  return false;
}

// A passive peer blocking the nose: real body contact now, the peer
// roughly ahead and close, and advancing nowhere itself (parked, wedged,
// waiting its own turn). Pushing it shoves it down the corridor (the
// backstop clears every overlap), so the drive holds at brush range
// instead — the grind pipeline below owns the escape, the waiter stops
// travelling. Movers (displacing peers) and side brushes never hold:
// files pace, crossers pass. Measured at the current pose, never on
// forward probes: the metre-long snout reads brushes two metres out,
// while only established contact may freeze the drive.
function passiveAhead(mob, peers, dt, except = null) {
  const msx = Math.sin(mob.yaw), msz = Math.cos(mob.yaw);
  const s = grindScan(mob, peers, null);
  if (s.pen <= 0.03 || s.dist >= 1.0) { mob._courtesyPeer = null; return false; }
  const g = s.peer;
  if (!g || g === except) { mob._courtesyPeer = null; return false; }
  const dx = g.pos.x - mob.pos.x, dz = g.pos.z - mob.pos.z;
  const d = Math.hypot(dx, dz) || 1;
  if ((dx * msx + dz * msz) / d < 0.3) { mob._courtesyPeer = null; return false; }
  const osp = g.speed ?? mob.speed;
  const passive = osp <= 0 || (g._adv ?? 0) < osp * dt * 0.1;
  mob._courtesyPeer = passive ? g : null;
  return passive;
}

// Corridor cruise: locked-yaw drive with the lateral centre slide, plus
// the stall guard (a latched lane that cannot advance — nose wedged where
// the body fits — releases to the wander instead of freezing in place; a
// successful 1-wide recentre counts as progress, not a stall).
function cruiseLane(mob, dt, supported, floating, res, rand = Math.random, peerGate = null, peers = null, turnGate = null) {
  // Cruise never descends into a pit (see descendOk): ramps with a
  // walkable continuation pass through, local minima read as walls. The
  // probe below captures the pre-turn facing exactly like the inline drive
  // did; the move itself runs post-turn.
  // 1-wide passing first: the window and the pass partner below must read
  // this tick's meeting (the courtesy hold behind ignores that peer — it
  // advances by construction, so holding for it would be a full stop).
  // The offset ramp runs here, once per tick (see seekDeadEnd).
  upkeepPassing(mob, dt, supported, floating, peers);
  applyPassRamp(mob, dt, supported, floating);
  // U-turn yield: hold the rail (no stall release below) while a turner
  // rotates ahead — the waiter keeps its line so the post-turn handoff is
  // the ordinary passing instead of a re-rail lottery.
  mob._yieldHold = peers != null && turnYieldHold(mob, peers);
  // Pure wall-follows never slide (see blueSlideAllowed): their turns
  // land them on the line by geometry, any residual offset persists.
  const slideOK = blueSlideAllowed(mob, peers, floating);
  const cruiseBase = makeStepOk(mob, supported, floating, 0, mob.yaw, 0, wallShrink(mob));
  const cruiseOk = wrapStepOk(mob, cruiseBase);
  // Peer-stall discipline: a sustained grind breaks into the mutual
  // turn-away below instead of parking in contact (see peerGrindEscape);
  // the stall below owns the state after the maneuver. Measured on the
  // post-drive pose (the contact peak: the pre-drive pose reads the
  // backstop's trough and flickers the signal).
  // Courtesy hold first: never push a passive peer down the corridor —
  // skip the forward drive (slide only) while one blocks the nose. The
  // stall below still accrues (dist reads 0) and trips the escape, so a
  // wait never parks forever, and the waiter stops travelling. No state:
  // the quiet hold below owns persistence, this only refuses the push.
  // The passing partner is exempt (it advances — holding for it would be a
  // full stop); two polite mobs meeting head-on hold each other nose-to-nose,
  // nobody would ever move — the lower index proceeds (strict gates still
  // refuse true overlaps) while the higher keeps holding. One-sided holds
  // (a truly parked peer) never break.
  const courtesyPeer = peers != null && passiveAhead(mob, peers, dt, mob._passPeer ?? null)
    ? mob._courtesyPeer : null;
  const mutualHold = courtesyPeer != null && courtesyPeer._courtesyPeer === mob &&
    (mob._peerIdx ?? 0) < (courtesyPeer._peerIdx ?? 0);
  const held = courtesyPeer != null && !mutualHold;
  // Quiet hold from a previous trip: skip the forward drive while a peer
  // still touches the body, keep sliding laterally. Clears the tick the
  // body reads free or the lane axis changes (flip/release). A turn still
  // expressing (held mid-flip below) clears once the yaw lands on the lane
  // instead — the drive below then walks out of the meeting. Fused: past
  // the fuse the escape re-polls instead of holding forever — geometry
  // shifts as the peer maneuvers, and a hold that never re-checks would
  // freeze a meeting the next sidestep could have resolved.
  if (mob._peerHold === true) {
    if ((mob._peerHoldAxis ?? mob.lane.axis) !== mob.lane.axis ||
      peerPenAt(mob, mob.pos.x, mob.pos.z, Math.sin(mob.yaw), Math.cos(mob.yaw), mob.pos.y, peers ?? [], null) <= 0 ||
      (mob._holdTurn === true && Math.abs(normYaw(mob.yaw - mob.lane.axis)) < 0.3)) {
      mob._peerHold = false; mob._holdTurn = false;
    } else {
      mob._peerHoldT = (mob._peerHoldT ?? 0) + dt;
      if (mob._peerHoldT > HOLD_FUSE && peers) {
        mob._peerHold = false; mob._peerStall = 0;
        if (peerGrindEscape(mob, dt, supported, floating, peers, null)) return true;
      } else {
        if (slideOK) centerPull(mob, dt, supported, floating, false, peers);
        mob.stuckT = 0;
        return true;
      }
    }
  }
  // Sidestep offset expiry: a turn onto a new axis drops it outright; once
  // no peer holds the line nearby the ride re-converges onto its measured
  // line instead of parading a stale parallel. A live 1-wide passing
  // meeting (window, pre-window, or settle glide) re-bases instead — road
  // discipline survives junctions, which is exactly where the offset
  // matters most; blue sidesteps never hold meetings, so their expiry is
  // unchanged.
  if (mob._lineOff) {
    const [lax, laz] = stepVec(mob.lane.axis);
    if ((mob._lineOffAxis ?? mob.lane.axis) !== mob.lane.axis) {
      if (passSlideActive(mob) || (mob._passPreT ?? 0) > 0 || (mob._passSide ?? 0) !== 0) mob._lineOffAxis = mob.lane.axis;
      else mob._lineOff = 0;
    } else {
      let near = false;
      for (const o of peers ?? []) {
        if (o === mob || !o.alive || !peerYOverlap(mob, o)) continue;
        const ox = o.pos.x - mob.pos.x, oz = o.pos.z - mob.pos.z;
        if (Math.abs(ox * lax + oz * laz) < 2.5 && Math.abs(ox * -laz + oz * lax) < 1.5) { near = true; break; }
      }
      if (!near && !(passSlideActive(mob) || (mob._passPreT ?? 0) > 0 || (mob._passSide ?? 0) !== 0)) mob._lineOff = 0;
      else mob._lineOffAxis = mob.lane.axis;
    }
  }
  const driveRes = held ? null : driveToward(mob, dt, mob.yawTarget, () => {
    // Peer gate (same budget as the lane-less step gate): laned drives
    // stop at deep peer contact instead of grinding through — brushes walk
    // through, paced files are exempt (followSlow paces them), and the
    // stall path owns the escape (U-turn/release), exactly like the
    // lane-less stuck path. No freeze: the drive only ever refuses, never
    // reverses by itself.
    return (nx, nz) => cruiseOk(nx, nz) && descendOk(mob, nx, nz) &&
      (peerGate == null || !peerGate(nx, nz));
  }, moveVector, { rate: SERVO_TURN, turnOk: turnGate });
  const err = driveRes ? driveRes.err : Math.abs(normYaw(mob.yawTarget - mob.yaw));
  const dist = driveRes ? driveRes.dist : 0;
  // Lateral centering on straights: yaw stays locked on the corridor
  // axis (no hunting), the body slides toward the lane middle when free —
  // the cell centre in a true 1-wide corridor, the virtual-lane middle
  // while wall-following. Turns and seeks centre through centerPull above,
  // except pure blues (see slideOK above): their anchored turns already
  // land them on the line, so there is nothing to slide.
  const recentered = !slideOK || res.event === "cruise"
    ? 0
    : centerPull(mob, dt, supported, floating, true, peers);
  // An anchored turn in progress (approach or swing) legitimately
  // pivots with dist 0 for stretches — never read that as a stall.
  if (dist === 0 && recentered === 0 && err < SERVO_SPIN && !turnState(mob).anchor) mob.servoStall = (mob.servoStall ?? 0) + dt;
  else mob.servoStall = 0;
  // A held passing meeting (or its settle tail) never trips the stall
  // release: refusing a brush inside the passing budget is the crossing
  // working, not a wedge — the upkeep above already drops the window past
  // the budget (or the age cap), re-arming this. Same for a U-turn yield:
  // the waiter holds its rail until the rotation finishes.
  // A stall owned by a live peer contact never releases either (see
  // stallReleaseArmed): the grind pipeline below owns peer wedges.
  if (stallReleaseArmed(mob)) return releaseStalledLane(mob);
  // Peer grind past the trip (see grindWatchTick): both parties turn away
  // and leave in appropriate directions instead of parking in contact —
  // the shared escape owns the maneuver, the stall below owns the state
  // after it.
  if (grindWatchTick(mob, dt, supported, floating, peers, null)) return true;
  if (res.event === "cruise" && slideOK) centerPull(mob, dt, supported, floating, false, peers);
  mob.stuckT = 0;
  return true;
}

// Cosmetic gait pose (scene only): alternating leg swing + tail sway from
// legPhase, mirrored onto the root yaw. Shared by the full tick and the
// farm.js lite LOD so distant walkers animate identically; neutral=true
// parks the limbs (idle/blocked lite mobs never stand mid-stride).
export function applyLegPose(mob, neutral = false) {
  if (!mob.root) return;
  const legs = mob.root.userData.legs ?? [];
  for (let i = 0; i < legs.length; i++) {
    legs[i].pivot.rotation.x = neutral ? 0
      : Math.sin(mob.legPhase + (i % 2 ? Math.PI : 0) + (i > 1 ? 0.6 : 0)) * 0.5;
  }
  if (mob.root.userData.tailGroup) {
    mob.root.userData.tailGroup.rotation.y = neutral ? 0 : Math.sin(mob.legPhase * 0.5) * 0.3;
  }
  mob.root.rotation.y = mob.yaw;
}

// Full per-mob tick: entry attraction, stuck detection, target refresh,
// servo/roam/wander planes, gravity/float vertical, cosmetic gait (scene
// only). pickTarget is injected (farm.js) so this stays world-free; it now
// validates whole strides, so pen fence and house walls bound it emergently
// (no pen fork).
export function tickFarmMob(mob, dt, pickTarget, rand = mob.rand ?? Math.random, peers = null, grid = null, _top = true) {
  // Fixed-step integration: tall frames (V speed) run exact SERVO_STEP
  // slices plus one tail below 1.5 steps, so probes, arcs, holds and
  // random draws read identically per sim-second at any speed. Plain
  // recursion, no body re-indent (keeps later diffs clean). Sub-slices
  // share the one-tick group plan; only the outer tick clears it.
  const clearTick = () => { mob._plan = null; mob._tickPeers = null; };
  if (dt > SERVO_STEP * 1.5) {
    tickFarmMob(mob, SERVO_STEP, pickTarget, rand, peers, grid, false);
    tickFarmMob(mob, dt - SERVO_STEP, pickTarget, rand, peers, grid, false);
    if (_top) clearTick();
    return;
  }
  // Tick peers: the one peers channel for install paths deep in the
  // cascade (the stairs.js landing veto reads them off the mob),
  // stamped before any drive in the slice can install a step and
  // cleared with the one-tick plan.
  mob._tickPeers = peers;
  // Blast flight owns the whole tick (no ground machinery, no plan): the
  // fixed-step split above already sliced dt, so each slice flies its share.
  if (mob._blast) {
    clearLiquid(mob);
    tickBlastFlight(mob, dt, pickTarget, rand);
    if (_top) clearTick();
    return;
  }
  // Support state first (step.js resolveSupport: the one wet/dry/solid
  // read of the tick — floating implies supported, and under the liquid
  // regime floating reads tail-inclusive so buoyancy holds until the
  // rear is free).
  let { surface, floating, floatDrive, supported } = resolveSupport(mob);
  // Pre-entry contour: under a latched plan, before its wet entry cell
  // and while the planned cell under the mob is dry, incidental water
  // contact (a footprint corner-graze while rounding a pool on the
  // bank) is not support — floatDrive would admit walking on the
  // wrong column's surface and let it capture the mob. The dry gates
  // keep it on the bank cells until the planned entry arms it.
  if (mob.nav && !mob.liquid && navCurrentCell(mob)?.wet !== true) {
    const preEntry = navEntryCell(mob);
    if (preEntry && !(Math.floor(mob.pos.x) === preEntry.x && Math.floor(mob.pos.z) === preEntry.z)) {
      floating = false;
      floatDrive = false;
    }
  }
  // Water-entry damping, mirrored from the player controller: a falling
  // body entering liquid keeps 30% of its downward velocity. _wasFloating
  // tracks the previous slice so fixed-step sub-slices damp exactly once.
  if (floating && !(mob._wasFloating ?? floating) && (mob.vel.y ?? 0) < 0) {
    mob.vel.y = dampFloatEntryVelY(mob.vel.y);
  }
  mob._wasFloating = floating;
  mob.hopCd = Math.max(0, (mob.hopCd ?? 0) - dt);
  mob._liquidRearmT = Math.max(0, (mob._liquidRearmT ?? 0) - dt);
  if (supported && !floating) mob.fallFrom = mob.pos.y;
  // Embedded body (spawn overlap, growth/blast crush): no stepper can
  // walk out of rock with exact probes — every destination still
  // overlaps the wall. Depenetrate facing-first before any drive arms,
  // liquid regime or not (the liquid drive re-checks inside its tick);
  // the gate reads the graze-shrunk body, so poses the drives legally
  // graze through never trigger it. Still embedded after the attempt:
  // hold this tick instead of grinding every drive into the wall.
  if (!mob.liquid && aabbIntersectsSolid(mob.pos.x, mob.pos.y, mob.pos.z,
    Math.max(0.05, mob.hw - WALL_ALLOW), liquidGrazeHeight(mob.h))) {
    if (!unwedgeLiquidBody(mob)) {
      if (_top) clearTick();
      return;
    }
    ({ surface, floating, floatDrive, supported } = resolveSupport(mob));
    mob._wasFloating = floating;
    if (supported && !floating) mob.fallFrom = mob.pos.y;
  }
  // Liquid-column regime (liquidcolumn.js): armed only when a float-capable
  // mob intersects liquid on its path — body overlap, or the nose probe
  // ahead facing it. Dry commits never arm it and never see it; while
  // armed it preempts entry/nav/lottery/touch/grind until the whole body
  // (rear included) leaves the liquid. No drop limit on the way out: the
  // column always drains.
  mob._liquidCapY = floating ? liquidPeerCapY(mob, peers, _capOut) : null;
  const capOver = floating && _capOut.over;
  // One release predicate (liquidcolumn.js): the regime holds exactly
  // while the body is committed and clears the tick it is free — the
  // support read stays lazy so unarmed mobs pay no scan.
  if (liquidShouldRelease(mob, floating,
    () => hasSupport(mob.pos.x, mob.pos.y, mob.pos.z, mob.hw))) {
    clearLiquid(mob);
  }
  if (!mob.liquid && !mob.hop && !mob._blast && !(mob._liquidRearmT > 0)) {
    // Entry metering: the probe counts the live shaft load around each ray
    // (peers in scope) — a full neighborhood refuses, and the mob waits
    // outside on full ground behavior instead of piling in. The peers-free
    // probe runs first: it tells a committable approach (tall liquid on
    // the way in) from dry land without paying the shaft load scan twice.
    const openProbe = liquidEntryProbe(mob, floating, null);
    const probe = openProbe != null && peers != null
      ? liquidEntryProbe(mob, floating, peers) : openProbe;
    // Under a latched plan the entry belongs to the planned column
    // (navEntryCell): a cone probe touching a neighbouring column must
    // not arm — the mob keeps walking the route to its own entry. The
    // wet-body arm (qx-less probe) obeys the same gate by centre cell:
    // a footprint graze of a neighbour column on a corner cut is not
    // the planned entry (the plan-arm below fires on proximity).
    const entryCell = mob.nav ? navEntryCell(mob) : null;
    // Perpendicular lane: when the route enters the column through a
    // cardinal face (predecessor beside the entry cell), the mob arms
    // only aligned with the column centre axis — an offset centre
    // walks in diagonally and clips the corner. Unaligned, it keeps
    // dry-walking; the pursuit steers it onto the lane (the entry
    // point sits at the column centre). A diagonal predecessor (the
    // plan's own oblique entry) carries no lane constraint.
    const eIdxPre = entryCell && mob.nav ? mob.nav.path.indexOf(entryCell) : -1;
    const entryPred = eIdxPre > 0 ? mob.nav.path[eIdxPre - 1] : null;
    const ENTRY_LANE_TOL = 0.35;
    let laneOk = true;
    if (entryCell && entryPred) {
      if (entryPred.x === entryCell.x && entryPred.z !== entryCell.z) {
        laneOk = Math.abs(mob.pos.x - (entryCell.x + 0.5)) <= ENTRY_LANE_TOL;
      } else if (entryPred.z === entryCell.z && entryPred.x !== entryCell.x) {
        laneOk = Math.abs(mob.pos.z - (entryCell.z + 0.5)) <= ENTRY_LANE_TOL;
      }
    }
    // Wet-arm planned check by footprint overlap (not centre cell):
    // a body straddling the entry cell's edge is already entering
    // the planned column — centre-cell equality would never arm a
    // long body whose centre stops short of the cell while its
    // footprint wets inside it, leaving it to rise unarmed beside
    // the column.
    const footInEntry = entryCell && mob.pos.x + mob.hw > entryCell.x && mob.pos.x - mob.hw < entryCell.x + 1
      && mob.pos.z + mob.hw > entryCell.z && mob.pos.z - mob.hw < entryCell.z + 1;
    const probePlanned = probe == null || entryCell == null
      || (probe.qx != null
        ? (Math.floor(probe.qx) === entryCell.x && Math.floor(probe.qz) === entryCell.z && laneOk)
        : footInEntry);
    if (probe && probePlanned) mob.liquid = { phase: "enter", t: 0, qx: probe.qx, qz: probe.qz };
    // Plan-arm: the planned entry cell arms on proximity, not on
    // heading-cone luck — the dry primitives read the column face as a
    // wall and turn along it while the cone waits for a facing that
    // may never come. Shaft metering still applies (a full shaft
    // queues the same way below).
    let planFull = false;
    if (!mob.liquid && entryCell && mobCanFloat(mob)) {
      // Cardinal adjacency only: arming from a diagonal bank cell makes
      // the enter drive clip the neighbour column's corner on the way
      // in; standing on the entry cell's own bank face walks straight
      // in. The route's own predecessor cell is exempt — when the plan
      // itself enters diagonally, arming there is the planned approach.
      // (A purely diagonal approach still arms through the probe
      // gate above — probe point in the entry column.)
      const pcx = Math.floor(mob.pos.x), pcz = Math.floor(mob.pos.z);
      // Same row/column as the entry (the approach axis — the lane
      // gate above already aligned the centre on it), or the route's
      // own predecessor cell. The centre need not reach the
      // predecessor cell: the nose disc touches the lid face while
      // the centre is still a cell short, and the servo will not
      // stride closer — arming from the axis here is what lets the
      // enter drive take it from there.
      const cardinal = pcx === entryCell.x || pcz === entryCell.z
        || (entryPred !== null && pcx === entryPred.x && pcz === entryPred.z);
      if (cardinal && laneOk && Math.hypot(entryCell.x + 0.5 - mob.pos.x, entryCell.z + 0.5 - mob.pos.z) < 1.6) {
        const span = liquidSpanAt(entryCell.x + 0.5, entryCell.z + 0.5, mob.pos.y, mob.h);
        planFull = peers != null && span != null
          && liquidShaftLoad(mob, entryCell.x + 0.5, entryCell.z + 0.5, peers) >= liquidShaftCapacity(mob, span);
        if (!planFull) mob.liquid = { phase: "enter", t: 0, qx: entryCell.x + 0.5, qz: entryCell.z + 0.5 };
      }
    }
    // Queue hold: the approach is committable but the shaft is full — keep
    // the goal and keep pressing instead of re-picking away on the stillness
    // clock (the trip below reads this hold). The shaft drains through the
    // regime releases (or the 20 s timeout), so the hold always ends.
    mob._liquidQueued = !mob.liquid && ((openProbe != null && probe == null) || planFull);
  } else {
    mob._liquidQueued = false;
  }
  // Confined from above (lid or peer cap): the squeeze owner flag, read by
  // the liquid step/turn gates and by the separation backstop.
  mob._liquidConfined = mob.liquid != null && floating
    && (capOver || liquidLidded(mob));
  // An active shore hop owns the whole slice: steering, buoyancy, and
  // navigation all yield until touchdown.
  if (mob.hop) {
    const landed = stepShoreHop(mob, dt);
    if (landed) clearLiquid(mob);
    mob.lastX = mob.pos.x;
    mob.lastZ = mob.pos.z;
    mob.legPhase += dt * mob.speed * 4;
    if (mob.root) mob.root.rotation.y = mob.yaw;
    if (_top) clearTick();
    return;
  }
  // Navigation (a latched target): the planner owns the goal, so the
  // tick below runs with the entry draw, the passage state, and the
  // random re-picks paused — the planned commit drives the mob instead.
  // The column regime preempts it (the plan survives underneath and
  // resumes at release).
  // While the column regime owns the drive, navTick stays parked
  // (stalls, replans, commits) but its shadow projection keeps running:
  // index/steer follow the mob through the liquid so the regime steers
  // along the green route instead of a frozen target.
  let navHold = false;
  if (mob.liquid) {
    if (mob.nav) navShadow(mob);
  } else if (mob.nav) {
    navHold = navTick(mob, dt, supported, floating, peers);
  }
  // Soak freeze (face + dwell + about-face pivot): the mob stands beside
  // its handled block (soak.js owns the yaw). The hold pauses entry,
  // re-picks and refresh exactly like a latched plan so nothing steals
  // the freeze, and every translation below is revoked afterwards — a held
  // mob never moves, it only turns.
  const soakHold = (mob._soakDwell ?? 0) > 0;
  const frozen = soakHold || mob._soakFace === true || mob._soakPivot === true;
  const fx0 = mob.pos.x, fz0 = mob.pos.z, leg0 = mob.legPhase;
  // Tunnel-entry attraction primes over everything (open roam, wall rides,
  // wander picks): draws repeat every scan until one accepts, steered as a
  // plain roam commit. While one runs, the picks below pause (stuck/refresh
  // would steal its target); peer avoidance stays live (the tiered planner
  // slows, sidesteps hole-ward, or aborts entries — only the backstop ran
  // before, which shoved precise maneuvers).
  // A plan does not switch the mouth machinery off: the entry draw is
  // gated on the path instead (entry.js), so a mouth that serves the plan
  // is threaded and one that does not never draws.
  mob.entryScanT = Math.max(0, (mob.entryScanT ?? 0) - dt);
  mob.entryCoolT = Math.max(0, (mob.entryCoolT ?? 0) - dt);
  mob._grindCool = Math.max(0, (mob._grindCool ?? 0) - dt);
  mob._turnAway = Math.max(0, (mob._turnAway ?? 0) - dt);
  mob._railFlipT = Math.max(0, (mob._railFlipT ?? 0) - dt);
  // 1-wide passing window: decays unless a cruise/seek tick re-arms it
  // above; the settle tail re-centers fast after the crossing. Losing
  // the lane drops the window but glides a live offset home instead of
  // snapping it (junction cells have no lane — a mid-corner snap would
  // teleport the slide target every crossing); the offset decays through
  // the ramp below on re-rail, never parading stale.
  mob._passT = Math.max(0, (mob._passT ?? 0) - dt);
  mob._passSettle = Math.max(0, (mob._passSettle ?? 0) - dt);
  if (!mob.lane) {
    const hadWindow = (mob._passT ?? 0) > 0;
    mob._passT = 0; mob._passAge = 0; mob._passPeer = null;
    mob._passNull = 0; mob._passStill = 0; mob._passOver = 0;
    mob._passPreT = 0; mob._passPreD = 0; mob._passPrePeer = null;
    mob._passHug = false; mob._yieldHold = false; mob._courtesyPeer = null;
    if (mob._lineOff && hadWindow) mob._passSettle = PASS_SETTLE_T;
    else if (!mob._lineOff) mob._passSide = 0;
    // Stale parallel with no lane, no window, no settle, and no live
    // meeting decays instead of parading forever: a roam that inherited
    // a sidestep walks out through the same grace the rail ran (see
    // wallShrink) and re-centers, instead of wedging on the wall its
    // offset grazes. Junction re-rails keep a held window, so their offset
    // glide is untouched. The side clears with the offset (never alone —
    // a one-sided zero offset reads as centered).
    if (!hadWindow && !(mob._passSettle > 0) &&
        !onewidePeers(mob).length && mob._lineOff) {
      const step = PASS_SLIDE * (mob.speed ?? 1) * dt;
      const next = mob._lineOff > 0 ? Math.max(0, mob._lineOff - step) : Math.min(0, mob._lineOff + step);
      mob._lineOff = Math.abs(next) < 1e-4 ? 0 : next;
      if (!mob._lineOff) mob._passSide = 0;
    }
  }
  // Unified mouth machinery: dry and floating alike (supported covers both —
  // floating implies supported). Liquid-regime bodies keep their regime.
  // An unstick escape mutes the mouth machinery (no draw, no capture, no
  // crossing note) until its commit lands.
  const escaping = (mob._escapeT ?? 0) > 0;
  // Unified mouth machinery: dry and floating alike (supported covers both —
  // floating implies supported). In-flight entry commits keep ticking under
  // the liquid regime (arrival hands off to rail/passage from the water
  // instead of freezing mid-column); fresh draws stay dry-only, the regime
  // owns first contact with tall water. Liquid-regime bodies without an
  // entry keep the regime.
  const entryHold = supported && (!mob.liquid || mob.roam?.entry === true) && !frozen && !escaping ? entryTick(mob, dt, rand, { supported, floating, pickTarget }) : false;
  // 2-wide crossing state: maintained while the mouth holds, draws the exit
  // at the first hold tick and closes with cooldown at the leave
  // (passageTick owns it; lane owners and entry commits are exempt).
  if (!frozen && !escaping && (supported || mob.passage)) passageTick(mob, dt, supported, floating, rand, pickTarget);
  // Step-up dock: any commit (violet entry, yellow step, green nav)
  // whose slot sits above the datum (bank top, stair tread, up to
  // stepUp) docks head-on inside dock range and hops the arc onto it
  // (the commit survives the hop and arrival hands off as usual, one
  // rule 1-wide and 2-wide alike, wet or dry, bank +0.5 or stair +1).
  // Level and step-down slots walk or fall in with no hop.
  // A held exit veto still blocks the hop until stuck re-picks
  // the mob away (an entry veto never blocks a dry landing).
  // Face the slot first: a ride parading past it must turn in before the
  // hop reads valid (the hop validator checks the nose along the facing —
  // a sideways hop would land nose-first in a jamb). The dock steals the
  // mob from any ride first (short latch cool, no instant re-capture),
  // then hops once head-on; the commit itself never drops.
  const stepUp = isStepCommit(mob) && mob.roam?.stepSign === 1;
  const soakLeave = mob.roam?.soakLeave === true;
  const dockCommit = mob.roam?.entry === true || stepUp || soakLeave
    || (mob.nav != null && mob.roam?.mode === "commit");
  // Dock facing for nav climbs: while a stepped slot waits on alignment,
  // the drive below steers to this bearing instead of the plan heading,
  // so the dock and the drive cannot disagree — the mob turns in place
  // (the stride governor holds the walk) instead of grinding into the
  // riser, then hops once head-on. Crossings and holds keep their own
  // facing; entries and steps already face their slots.
  let dockFace = null;
  const navClimb = mob.nav != null && mob.roam?.entry !== true && !isStepCommit(mob);
  mob._climbDock = false;
  mob._dockFace = null;
  updateStepVia(mob);
  if (dockCommit && mob.roam?.target && !mob.hop && (navClimb || stepUp || (mob.hopCd ?? 0) <= 0)
    && !frozen && !escaping && (mob.liquid == null || stepUp)) {
    const curCell = commitStanceCellY(mob);
    // Entry and step commits aim at their slot (a real stance); nav
    // commits aim at the next planned rise instead of the carrot.
    let sx = mob.roam.target.x, sz = mob.roam.target.z, tgtCell = null;
    let riseBase = curCell;
    let dockReady = true;
    // Fixed edge axis for step/nav climbs: the hop only fires once the
    // mob is laterally on the axis line through the landing centre, so
    // the arc never cuts the corner beside the tread (the drive keeps
    // correcting toward the centre while the riser blocks the advance).
    let axisYaw = stepUp ? (mob.roam.stepYaw ?? null) : null;
    if (navClimb) {
      // Sequential edge by OCCUPIED cell, then the first rise after it.
      // The projected index alone can overshoot whole treads.
      const path = mob.nav.path ?? [];
      const mi = occupiedPathIndex(mob);
      const seqCell = sequentialRiseCell(mob, mi);
      if (seqCell != null) {
        sx = seqCell.x + 0.5; sz = seqCell.z + 0.5; tgtCell = seqCell.y; riseBase = path[mi].y;
        if (mob.roam?.cross !== true) axisYaw = Math.atan2(seqCell.x - path[mi].x, seqCell.z - path[mi].z);
      } else if (mi < 0) {
        // Drifted off-path: hop the live datum rise ahead of the nose.
        const dl = Math.hypot(sx - mob.pos.x, sz - mob.pos.z) || 1;
        const reach = (mob.nose?.along ?? 0.8) + (mob.nose?.r ?? 0.2) + 0.25;
        const acx = Math.floor(mob.pos.x + ((sx - mob.pos.x) / dl) * reach);
        const acz = Math.floor(mob.pos.z + ((sz - mob.pos.z) / dl) * reach);
        const dc = datumCellAt(mob, acx + 0.5, acz + 0.5);
        // Forward cone only: off-path between diagonal treads the
        // long reach can read a flank tread BEHIND the heading as a
        // rise (the tread just descended) — the dock would hop the
        // mob backwards onto it and break the descent segment.
        const fwd = Math.abs(normYaw(Math.atan2(acx + 0.5 - mob.pos.x, acz + 0.5 - mob.pos.z) - mob.yaw)) <= Math.PI / 2;
        if (fwd && dc != null && dc > curCell && dc - curCell <= effStepUp(mob)) {
          sx = acx + 0.5; sz = acz + 0.5; tgtCell = dc;
        }
      } else {
        // No imminent sequential rise (the next rise bends away past a
        // flat palier): the plan drive walks the mob to the edge first,
        // the dock only engages on the sequential/off-path rise. One
        // exception, the yellow scan as slot source: a step candidate
        // the scan already sees from here whose cell sits on the next
        // few planned cells (a diagonal rise past the palier bend the
        // sequential read cannot name) docks now, on the scan's own
        // axis — the same candidate the free commit would take, gated
        // to planned cells so the plan still owns the route.
        const upcoming = path.slice(mi + 1, mi + 5);
        const cand = scanStepAll(mob, 3, Infinity, null, false, { ignoreTrail: true })
          .find((c) => c.sign > 0 && upcoming.some((p) =>
            (p.x === c.cx && p.z === c.cz && p.y === c.y)
            // Adjacent rim cell at the rise level (the scan reads the
            // edge cell beside the planned rise cell — e.g. (7,2)
            // beside planned (7,3) — where the diagonal intermediate
            // cell datum-shadows the rise cell itself): docking onto
            // the rim chains onward at slot level.
            || (p.y === c.y && Math.abs(p.x - c.cx) + Math.abs(p.z - c.cz) === 1 && p.y > path[mi].y)));
        if (cand) {
          sx = cand.x; sz = cand.z; tgtCell = cand.y; riseBase = path[mi].y;
          if (mob.roam?.cross !== true) axisYaw = cand.yaw;
        } else {
          dockReady = false;
        }
      }
    } else if (soakLeave) {
      // Leave commits aim at a point metres away, not a stance cell: the
      // rise to hop is the datum step ahead of the nose (the step back
      // the mob climbed/descended to reach its stance), exactly the nav
      // off-path read — the commit itself stays the soak quit walk.
      const dl = Math.hypot(sx - mob.pos.x, sz - mob.pos.z) || 1;
      const reach = (mob.nose?.along ?? 0.8) + (mob.nose?.r ?? 0.2) + 0.25;
      const acx = Math.floor(mob.pos.x + ((sx - mob.pos.x) / dl) * reach);
      const acz = Math.floor(mob.pos.z + ((sz - mob.pos.z) / dl) * reach);
      const dc = datumCellAt(mob, acx + 0.5, acz + 0.5);
      const fwd = Math.abs(normYaw(Math.atan2(acx + 0.5 - mob.pos.x, acz + 0.5 - mob.pos.z) - mob.yaw)) <= Math.PI / 2;
      if (fwd && dc != null && dc > curCell && dc - curCell <= effStepUp(mob)) {
        sx = acx + 0.5; sz = acz + 0.5; tgtCell = dc;
      }
    } else {
      // A step commit carries its tread level (stepY): the datum read
      // at the slot XZ can be the floor under a slab tread (roof edge
      // over void), where the rise to hop is the commit's own level —
      // the datum made such slots read level and the dock never fired.
      tgtCell = stepUp && mob.roam?.stepY != null ? mob.roam.stepY : datumCellAt(mob, sx, sz);
    }
    if (dockReady && tgtCell != null && tgtCell > riseBase && tgtCell - riseBase <= effStepUp(mob)) {
      const dx = sx - mob.pos.x, dz = sz - mob.pos.z;
      const dist = Math.hypot(dx, dz);
      if (dist >= ENTRY_DOCK_R) mob._dockStallT = 0;
      // dy>=2 slots also engage on the front-to-plane distance (the
      // install window's own measure): centre-to-slot range opens the
      // dock at different front distances per approach angle (the
      // slot centre sits 0.5 m past its entry plane cardinally, 0.707
      // diagonally), so a perpendicular arrival only engaged already
      // pressed while a diagonal one engaged in-window. Engagement
      // (alignment/shuffle) now starts at the same front distance in
      // both geometries; the install itself still waits for the
      // canonical window in shoreExitTarget.
      let frontEngaged = false;
      if ((tgtCell - riseBase >= 2 || (stepUp && tgtCell - riseBase >= 1)) && dist > 1e-6) {
        const ux = dx / dist, uz = dz / dist;
        // Against the RIM cell (one cell back from the slot along the
        // approach axis — the edge cell the scan/dock actually hops
        // onto first), not the slot cell: measured to the slot, a
        // perpendicular arrival only engages already pressed while a
        // diagonal one engages in-window.
        const rimX = Math.floor(sx - ux), rimZ = Math.floor(sz - uz);
        const fd = frontPointDist(mob, mob.pos.x, mob.pos.z, ux, uz, rimX, rimZ);
        // dy>=2 keeps the 0.55 window; dy1 slots engage on the same
        // rim read with a wider margin — centre range alone never
        // opens a diagonal dy1 dock (the slot centre sits √2 farther
        // at the same front distance, and the drive is nose-refused
        // at the corner before centre range ever shrinks to 2 m).
        frontEngaged = fd <= (tgtCell - riseBase >= 2 ? 0.55 : 0.85);
      }
      if ((dist < ENTRY_DOCK_R || frontEngaged) && dist > 1e-6) {
        mob._climbDock = true;
        const want = Math.atan2(dx / dist, dz / dist);
        // A nav climb faces its edge AXIS once on the axis line or
        // already facing it (the roam heading lock's own condition,
        // shared tolerances): the bearing to the slot centre pivots
        // left/right per tread as lip landings alternate sides — the
        // between-treads parasite wiggle. Off-axis and facing off-axis
        // the bearing still converges the approach (a side pass must
        // not walk parallel past the slot). The hop aims at the centre.
        const latAxis0 = axisYaw == null ? 0 : stairLat(mob, axisYaw, { x: sx, z: sz });
        const face = (navClimb || stepUp) && axisYaw != null &&
          (Math.abs(latAxis0) <= STAIR_AXIS_TOL || Math.abs(normYaw(axisYaw - mob.yaw)) <= ALIGN_T)
          ? axisYaw : want;
        mob.yawTarget = face;
        if (mob.lane != null || mob.followLine != null) {
          mob.lane = null; mob.followLine = null;
          mob.followCool = Math.max(mob.followCool ?? 0, 0.5);
        }
        // Cardinal axes only: on a diagonal the riser face slide moves
        // the mob away from the axis line, so gating there stalls the
        // climb (the arc validator owns diagonal clearance).
        const cardinalAxis = axisYaw != null
          && (Math.abs(Math.sin(axisYaw)) < 1e-6 || Math.abs(Math.cos(axisYaw)) < 1e-6);
        const lat = axisYaw == null ? 0
          : (mob.pos.x - sx) * Math.cos(axisYaw) - (mob.pos.z - sz) * Math.sin(axisYaw);
        const latOk = !cardinalAxis || Math.abs(lat) <= 0.15;
        // A corner crossing hops only once the walk to the crossing
        // point is done (the target has switched from via to land).
        const viaPending = mob.roam?.via
          && mob.roam.target?.x === mob.roam.via.x && mob.roam.target?.z === mob.roam.via.z;
        // Direct XZ shuffle under a graze fit check at the current
        // level: with the nose already at the riser the ordinary drives
        // refuse every stride (nose probe) or fight over the heading,
        // so the dock positions the mob itself — toward the crossing
        // point on a via approach, sideways onto the axis line on a
        // cardinal climb.
        const shuffleXZ = (nx, nz) => {
          if (!aabbIntersectsSolid(nx, mob.pos.y, nz, Math.max(0.05, mob.hw - WALL_ALLOW), mob.h)) {
            mob.pos.x = nx; mob.pos.z = nz;
          }
        };
        const instYaw = stepUp && axisYaw != null ? axisYaw : want;
        // Stance probe (throttled, step climbs): some risers admit a
        // hop only from a pose no directed shuffle reaches (the
        // validating stance sits off the pressed corner, sideways or
        // even slightly back). Every 0.15 s of failed installs, test
        // a bounded ring of graze-checked neighbouring poses with the
        // hop validator itself and move to the first pose whose hop
        // the slot acceptance would take — the dock positioning the
        // mob, like landUnwedged's facing-first search. Returns true
        // when placed (the install re-offers next tick from there).
        const tryStanceProbe = () => {
          mob._stanceProbeT = (mob._stanceProbeT ?? 0) + dt;
          if (mob._stanceProbeT <= 0.15) return false;
          mob._stanceProbeT = 0;
          const ox0 = mob.pos.x, oz0 = mob.pos.z;
          // Back-off first: candidates are tried from the straight
          // backward offset (against the hop axis) outward. A
          // sideways validating pose is useless here — the drive
          // walks the mob back to the riser face (and off the axis
          // line, failing the install gate) before the hop can fire,
          // so the probe would place-and-lose every cycle.
          const backWi = Math.round((((instYaw + Math.PI) % (Math.PI * 2)) + Math.PI * 2) % (Math.PI * 2) / (Math.PI * 2) * 16) % 16;
          for (const rad of [0.08, 0.14, 0.2, 0.3, 0.42]) {
            for (let k = 0; k < 16; k++) {
              const wi = (backWi + (k % 2 ? (k + 1) / 2 : -(k / 2)) + 16) % 16;
              const wa = (wi / 16) * Math.PI * 2;
              const cxp = ox0 + Math.sin(wa) * rad, czp = oz0 + Math.cos(wa) * rad;
              if (aabbIntersectsSolid(cxp, mob.pos.y, czp, mob.hw, mob.h)) continue;
              mob.pos.x = cxp; mob.pos.z = czp;
              const cand = shoreExitTarget(mob, Math.sin(instYaw), Math.cos(instYaw), { targetY: tgtCell, exactTarget: true });
              const dNow = Math.hypot(sx - cxp, sz - czp);
              const hopD = cand ? Math.hypot(cand.toX - cxp, cand.toZ - czp) : 0;
              let okHop = cand && ((Math.floor(cand.toX) === Math.floor(sx) && Math.floor(cand.toZ) === Math.floor(sz))
                || (Math.floor(cand.toY) === tgtCell && hopD > 0.3 && hopD < dNow));
              if (okHop) {
                // A candidate whose front point is already past the
                // slot entry plane validates only by the baseline
                // exemption (snout already inside the target block)
                // — placing there would install the very traversal
                // the rigid gate refuses at the pressed pose. Keep
                // searching for a pose with the front clear.
                const ux2 = Math.sin(instYaw), uz2 = Math.cos(instYaw);
                const fdCand = frontPointDist(mob, cxp, czp, ux2, uz2, Math.floor(sx), Math.floor(sz));
                if (fdCand < -PRESSED_FRONT_EPS && rigidGateApplies(mob, { fromX: cxp, fromY: mob.pos.y, fromZ: czp, toX: sx, toY: tgtCell + 0.01, toZ: sz })) okHop = false;
              }
              if (okHop) {
                // Install right here, at the placed pose: deferring
                // to next tick's re-offer loses the stance — the
                // same tick's drive walks the mob back to the riser
                // face (or off-axis) and the validating pose is gone.
                // On-axis candidates only: a sideways stance (the
                // mouth-corner poses) keeps the legacy place-only
                // return — the shuffle converges it onto the axis
                // and the dock installs from there, while firing
                // from off-axis would land the hop beside the slot.
                const latCand = cardinalAxis
                  ? (cxp - sx) * Math.cos(axisYaw) - (czp - sz) * Math.sin(axisYaw) : 0;
                if (!cardinalAxis || Math.abs(latCand) <= 0.15) {
                  if (installShoreHop(mob, Math.sin(instYaw), Math.cos(instYaw), tgtCell, true)) {
                    mob.hop.stepClimb = true;
                    mob._dockStallT = 0;
                    mob._transPrev = null; mob._transDecision = null;
                    return true;
                  }
                } else return true;
              }
              mob.pos.x = ox0; mob.pos.z = oz0;
            }
          }
          return false;
        };
        if (viaPending) {
          const vx = mob.roam.via.x - mob.pos.x, vz = mob.roam.via.z - mob.pos.z;
          const vl = Math.hypot(vx, vz);
          if (vl > 1e-6) {
            const st = Math.min(vl, (mob.speed ?? 1) * dt);
            shuffleXZ(mob.pos.x + (vx / vl) * st, mob.pos.z + (vz / vl) * st);
          }
        }
        if (cardinalAxis && Math.abs(lat) > 0.15) {
          const perpX = Math.cos(axisYaw), perpZ = -Math.sin(axisYaw);
          const st = Math.min(Math.abs(lat), (mob.speed ?? 1) * dt * 0.6) * Math.sign(lat);
          shuffleXZ(mob.pos.x - perpX * st, mob.pos.z - perpZ * st);
        }
        // Pressed back-off (outside the alignment gate below): a
        // rigid-gated climb whose front point is already past the
        // slot entry plane validates nothing until the mob backs
        // off — and the alignment gate would never let the stance
        // shuffle inside the install block reach it while the mob
        // pivots through the axis. Shuffle toward the canonical
        // pose (front just outside the entry plane, on the slot
        // axis line) by at most 0.1 m a tick: a per-tick stride
        // loses against the drive re-advancing the same tick, and
        // a back-off along the bearing alone walks the mob off
        // the axis line past the install gate. With no room
        // behind, the gate stays open and the install block reads
        // the pose as before.
        let pressedGate = false;
        if ((stepUp || navClimb) && !viaPending) {
          const backYaw = axisYaw ?? instYaw;
          const ux = Math.sin(backYaw), uz = Math.cos(backYaw);
          const aFr = frontReachOf(mob);
          const fd = frontPointDist(mob, mob.pos.x, mob.pos.z, ux, uz, Math.floor(sx), Math.floor(sz));
          if (fd < -PRESSED_FRONT_EPS && rigidGateApplies(mob, { fromX: mob.pos.x, fromY: mob.pos.y, fromZ: mob.pos.z, toX: sx, toY: tgtCell + 0.01, toZ: sz })) {
            const dEntry = 0.5 / Math.max(Math.abs(ux), Math.abs(uz), 1e-9);
            const nx = sx - ux * (dEntry + aFr + 0.06), nz = sz - uz * (dEntry + aFr + 0.06);
            if (!aabbIntersectsSolid(nx, mob.pos.y, nz, Math.max(0.05, mob.hw - WALL_ALLOW), mob.h)) {
              // Gate stays closed for the whole approach (not just
              // on arrival): a partial step still leaves the front
              // past the plane, and installing from there is the
              // pressed traversal this back-off exists to avoid.
              pressedGate = true;
              const stepX = Math.max(-0.1, Math.min(0.1, nx - mob.pos.x));
              const stepZ = Math.max(-0.1, Math.min(0.1, nz - mob.pos.z));
              shuffleXZ(mob.pos.x + stepX, mob.pos.z);
              shuffleXZ(mob.pos.x, mob.pos.z + stepZ);
              if (mob.pos.x === nx && mob.pos.z === nz) {
                // Fire from the canonical pose right now if aligned:
                // deferring to next tick's install gate loses the
                // pose — the same tick's lane cruise re-advances
                // and re-aims the mob before the gate re-opens.
                if (Math.abs(normYaw(face - mob.yaw)) <= INTENT_ALIGN_TOL) {
                  const cand = shoreExitTarget(mob, Math.sin(instYaw), Math.cos(instYaw), { targetY: tgtCell, exactTarget: stepUp });
                  const hopD = cand ? Math.hypot(cand.toX - nx, cand.toZ - nz) : 0;
                  const okHop = cand && ((Math.floor(cand.toX) === Math.floor(sx) && Math.floor(cand.toZ) === Math.floor(sz))
                    || (Math.floor(cand.toY) === tgtCell && (cand.throughRise === true || (hopD > 0.3 && hopD < dist))));
                  if (okHop && installShoreHop(mob, Math.sin(instYaw), Math.cos(instYaw), tgtCell, stepUp)) {
                    mob.hop.stepClimb = true;
                    mob._dockStallT = 0;
                    mob._transPrev = null; mob._transDecision = null;
                  }
                }
              }
            }
          }
        }
        const aligned = Math.abs(normYaw(face - mob.yaw)) <= INTENT_ALIGN_TOL;
        // A nav climb not yet hop-aligned steers the drive to this
        // bearing instead of the plan heading so both agree — no grind
        // while turning, and no oscillation at the tolerance edge where
        // the plan heading would pull the mob back off the bearing.
        // Crossings and holds keep their own facing.
        if (mob.nav != null && mob.roam?.entry !== true && !isStepCommit(mob)
          && mob.roam?.cross !== true && mob.roam?.hold !== true
          && !(aligned && latOk)) { dockFace = face; mob._dockFace = face; }
        // A yellow climb waiting on alignment steers by the dock face
        // too (stamped for roamStep): the flight-line aim and the axis
        // face otherwise fight over the yaw a few degrees apart and
        // the hop never sees an aligned tick.
        if (stepUp && mob.roam?.cross !== true && mob.roam?.hold !== true
          && !(aligned && latOk)) mob._dockFace = face;
        // The hop attempts when aligned on-axis (the classic dock),
        // or — for a long snout only, the same trigger as the lip
        // pullback — once the alignment error has stagnated in the
        // dock zone (heading lock holding a stale bearing while the
        // lat shuffle fights the drive; a mob still pivoting toward
        // the face keeps resetting the clock, so a legitimate turn
        // never triggers it): the arc validator + slot-cell check
        // below own safety, and a failed attempt leaves the shuffle
        // working on the next ticks.
        const faceErr = Math.abs(normYaw(face - mob.yaw));
        if (aligned || (mob._dockFaceErr != null && faceErr < mob._dockFaceErr - 1e-6)) mob._dockStallT = 0;
        else mob._dockStallT = (mob._dockStallT ?? 0) + dt;
        mob._dockFaceErr = faceErr;
        const longSnout = mob.nose.along + Math.max(0.05, mob.nose.r - lipGraze(mob)) > 0.99;
        if (((aligned && latOk) || (longSnout && faceErr <= 1.35 && (mob._dockStallT ?? 0) > 0.4)) && !viaPending && !pressedGate) {
          // A yellow climb installs along its step axis, not the live
          // bearing to the slot centre: pressed at a diagonal riser
          // the bearing ray crosses the flanking wall top/corner
          // first and returns hops the slot acceptance rejects every
          // tick (the grind-then-abandon); the axis ray walks the
          // flight line the scan validated.
          if (installShoreHop(mob, Math.sin(instYaw), Math.cos(instYaw), tgtCell, stepUp)) {
            mob._dockStallT = 0;
            // Slot acceptance: the slot cell itself, or an intermediate
            // cell at the slot level strictly between the mob and the
            // slot — a roof edge / wall-top rim cell the scan reaches
            // first, where the plan's rise cell sits one deeper and
            // every descriptor to it is vacuum from under the rim.
            // Chaining onto the rim at slot level is the same
            // tread-to-tread climb the yellow commit walks — nav and
            // yellow alike (a yellow rim hop rejected here re-grinds
            // the riser until the stall release abandons it).
            const hopDist = Math.hypot(mob.hop.toX - mob.pos.x, mob.hop.toZ - mob.pos.z);
            const chained = (navClimb || stepUp) && Math.floor(mob.hop.toY) === tgtCell
              && (mob.hop.throughRise === true || (hopDist > 0.3 && hopDist < dist));
            if (!chained && (Math.floor(mob.hop.toX) !== Math.floor(sx) || Math.floor(mob.hop.toZ) !== Math.floor(sz))) {
              mob.hop = null; mob.pitch = 0;
              // Rejected hop (the ray corner-sampled a neighbouring
              // tread): re-stance by probe instead of re-offering the
              // same install every tick until the stall release.
              if (stepUp) tryStanceProbe();
            }
            else {
              mob._transPrev = null; mob._transDecision = null;
              // Climb hop (this dock only fires step-up slots): the
              // landing skips the re-arm cool so flights chain tread to
              // tread — one hop rule for every stepped commit.
              mob.hop.stepClimb = true;
            }
          } else if (aabbIntersectsSolid(mob.pos.x, mob.pos.y, mob.pos.z, mob.hw, mob.h)) {
            // Pressed into the riser face (a peer shove parked the body
            // inside the step cell): no arc validates from an
            // intersecting pose — and a gradual
            // retreat loses to the drive every tick (the datum gate
            // disarms itself off-datum), so step straight back to the
            // first legal pose (bounded, graze-checked by the shuffle)
            // and let the hop fire next tick.
            let bx = mob.pos.x, bz = mob.pos.z;
            for (let i = 0; i < 10 && aabbIntersectsSolid(bx, mob.pos.y, bz, mob.hw, mob.h); i++) {
              bx -= (dx / dist) * 0.05;
              bz -= (dz / dist) * 0.05;
            }
            if (bx !== mob.pos.x || bz !== mob.pos.z) shuffleXZ(bx, bz);
          } else if (stepUp || navClimb) {
            // Stance shuffle: no descriptor validates from this pose
            // (profile range, the ray corner-sampling the rim cell
            // past, the front window unmet) and the ordinary drive is
            // nose-refused at the riser, so the dock walks the mob
            // itself a graze-checked stride along the step axis —
            // each tick re-offers the install from the new stance
            // instead of grinding until the stall release abandons
            // the commit. Blocked by the riser itself it simply stays.
            const st = Math.min(0.25, (mob.speed ?? 1) * dt * 0.6);
            // Axis-separated toward the slot centre: a diagonal step
            // into the riser corner is refused whole, while one axis
            // still slides along the face to the stance the profile
            // range admits (the mouth-corner stance east of the
            // pressed corner, never reachable on the diagonal).
            // Full-body fit only (not the graze band): this shuffle
            // runs every tick against the riser, and pushing the body
            // into the graze band leaves it overlapping cells the
            // ordinary gates would never enter (a growing trunk
            // segment then embeds it past the shove exit).
            const shuffleFit = (nx, nz) => {
              if (!aabbIntersectsSolid(nx, mob.pos.y, nz, mob.hw, mob.h)) shuffleXZ(nx, nz);
            };
            const bx0 = mob.pos.x, bz0 = mob.pos.z;
            // Pressed past the slot entry plane (front point inside
            // the landing footprint beyond the graze): no descriptor
            // validates from here (the rigid read owns the landing
            // column), and shuffling further in only presses harder
            // — back off along the hop axis instead, re-offering the
            // install each tick until the front clears the plane.
            // The stance probe below is the last resort for geometry
            // with no back-off room (a wall in the back), where the
            // shuffle cannot move at all.
            const ux = Math.sin(instYaw), uz = Math.cos(instYaw);
            const fd = frontPointDist(mob, mob.pos.x, mob.pos.z, ux, uz, Math.floor(sx), Math.floor(sz));
            if (fd < -PRESSED_FRONT_EPS) {
              // Full stride back: the ordinary drive re-advances the
              // same tick's remainder toward the slot, so a partial
              // shuffle stride merely oscillates against it at the
              // face — the back-off must out-stride the drive for
              // the front to ever clear the entry plane.
              const stBack = Math.min(0.25, (mob.speed ?? 1) * dt);
              shuffleFit(mob.pos.x - ux * stBack, mob.pos.z);
              shuffleFit(mob.pos.x, mob.pos.z - uz * stBack);
            } else {
              shuffleFit(mob.pos.x + Math.sign(dx) * Math.min(Math.abs(dx), st), mob.pos.z);
              shuffleFit(mob.pos.x, mob.pos.z + Math.sign(dz) * Math.min(Math.abs(dz), st));
            }
            if (stepUp && mob.pos.x === bx0 && mob.pos.z === bz0) tryStanceProbe();
          }
        }
      }
    }
  }
  const peersEff = peers;
  // The rail flip (R10) checks its half-turn against this tick's peers.
  _flipPeers = peersEff;
  stallTick(mob, dt, { rand, pickTarget, peers, peersEff, grid, supported, floating, active: !entryHold && !navHold && !frozen });
  // Roam stepping owns lane-less ticks the servo declines (the R2 upkeep
  // above already ran inside the servo tick). Speed only ever takes the
  // planner's two levels (full or PLAN_SLOW) — no continuous yield factor,
  // so meets never judder. Tiers plan every mode now (slow for laned wall
  // rides, steer/abort for entries); red rails stay unplanned.
  // Mob bodies count as obstacles for lane-less stepping (same Y level
  // only): a refused step stops at contact range instead of overlapping
  // past the brush budget, and the stuck re-pick below routes around true
  // blockers. Picks and detection stay exact; only real steps may brush.
  // A ghost escape (unstick.js, gridlock) walks through peers: no peer
  // step or turn gate for its span.
  const ghost = mob.roam?.ghost === true;
  const blockedByMob = peersEff && !mob.lane && !ghost
    ? (nx, nz) => {
        if (!mobBlockedAt(mob, nx, nz, mob.pos.y, peersEff, 0, grid, CROSS_BUDGET)) return false;
        // Already overlapped: a step that separates (or holds depth) walks —
        // refusing every step of a brushed body freezes it inside the peer
        // until the peer clears, instead of sliding out of the contact.
        // Steps that deepen the overlap stay refused, so nothing walks
        // through a peer — same separating rule as the laned step gate.
        const msx = Math.sin(mob.yaw), msz = Math.cos(mob.yaw);
        const cur = peerPenAt(mob, mob.pos.x, mob.pos.z, msx, msz, mob.pos.y, peersEff, grid);
        const cand = peerPenAt(mob, nx, nz, msx, msz, mob.pos.y, peersEff, grid);
        return cand > cur + 1e-9;
      }
    : null;
  // Laned peer gate (passing budget while a 1-wide meeting holds, strict
  // budget otherwise): a rail never overlaps a peer past the budget either —
  // the drive stops at contact range and the stall path owns the escape
  // (U-turn/release), exactly like the lane-less stuck path. Settled files
  // are exempt (followSlow paces them); acute catch-ups at a yaw angle
  // re-arm the gate (same circles, same budget — only the exemption
  // narrows), so a follower arriving at ~20° stops at contact range instead
  // of walking through its leader.
  const lanePeerGate = peersEff && mob.lane
    ? (nx, nz) => !(peerStepOk(mob, nx, nz, mob.pos.y, peersEff, grid,
      (o) => followsPace(mob, o) && Math.abs(normYaw(o.yaw - mob.yaw)) < 0.3, peerBudget(mob)) &&
      sweepDiscOk(mob, nx, nz, peersEff, grid))
    : null;
  // Turn gate (same budget as the step gates): a yaw step that would swing
  // the nose/tail discs into a peer past the brush budget is refused —
  // translation gates only test positions, so a pure rotation deepens
  // contact for free (outer-tip grind: the dodger turns in place into the
  // holder). Already-deep contact stays free (escape turns and the stuck
  // path own it); shallow turns walk through like shallow steps.
  // Lane-less maneuver turns carry a small give (see makeTurnGate): bounded
  // deepening unfreezes broad-snount deadlocks without freeing sweeps.
  // Laned flip turns stay strict — the line re-measures every tick, so a
  // strict turn converges instead of freezing, and the sweep stays clean.
  const turnGate = peersEff && !ghost
    ? makeTurnGate(mob, peersEff, grid, 0)
    : null;
  const turnGiveGate = peersEff && mob._turnAway > 0
    ? makeTurnGate(mob, peersEff, grid, TURN_GIVE)
    : turnGate;
  // Group plan (forecast.js, latched): slow applies to every planned mob
  // (laned wall rides pace on their servo line, never re-aimed); a forced
  // heading overrides the commit target only lane-less — except locked
  // smooth crossings, which slow but never steer — and never on a committed
  // detour, which flies its own validated line open-loop instead: re-aiming
  // the point every tick would wobble the escape. Null plan (or lane
  // motion) keeps legacy behavior. Detach (blue → free roam) and abort
  // (wedged 1-wide committer → giveUp path) flags land here, the tick the
  // plan deals them, so the drive below already flies the new mode.
  // Every blue ride detaches — including entry-carrying guided rides: the
  // claimed slot survives (stall re-armed), so the commit re-approaches
  // after the dodge expresses itself instead of losing the hole.
  const slowPlan = peersEff && mob._plan?.forced ? mob._plan : null;
  // Detach (blue → free roam) lands the tick the plan deals it, so the drive
  // below already flies the new mode. Guided entry rides keep their claimed
  // slot (stall re-armed) and re-approach after the dodge; pure blues open
  // a free-roam commit along the dodge wind.
  if (mob._plan?.detach && mob.lane) {
    const h = slowPlan ? slowPlan.heading : mob.yaw;
    mob.lane = null; mob.followLine = null; mob.turnHold = 0;
    mob.followCool = FOLLOW_COOL; mob.stuckT = 0; mob.servoStall = 0;
    mob._detour = false; mob._rebase = false;
    if (mob.roam?.entry === true) {
      mob.roam.stallT = 0; mob.roam.latchTried = false;
    } else {
      // Dodge commit past the meeting, not just off the line: a short hop
      // expires right back inside the crowd (arrival → blind wander →
      // re-meeting), so walk the dodge wind until voxel-clear (2.4 m when
      // the whole segment walks, 1.6 m otherwise).
      // Ground validation: the dodge commit that follows is an ordinary
      // ground commit (no level owner), so its reach validates ground-flat
      // like every ordinary pick — never a route segment its own drive
      // would refuse at the lip.
      const reach = segmentWalkable(mob, mob.pos.x, mob.pos.z,
        mob.pos.x + Math.sin(h) * 2.4, mob.pos.z + Math.cos(h) * 2.4, true) ? 2.4 : 1.6;
      const t = { x: mob.pos.x + Math.sin(h) * reach, z: mob.pos.z + Math.cos(h) * reach };
      mob.target = t;
      mob.wanderT = NO_EXPIRY;
      mob.roam = { mode: "commit", heading: h, target: t, tgt: t, t: 0, span: roamSpan(rand), runT: 0 };
    }
  }
  if (mob._plan) mob._plan.detach = false;
  // A violet never steers (slow-only): the commit walks straight at its
  // slot whatever the crowd does — the hold/abort flags own the only
  // exits, and the separation backstop owns contact. The slow factor
  // below still paces files.
  const plan = !mob.lane && slowPlan && mob.roam?.smooth !== true && mob.roam?.entry !== true ? slowPlan : null;
  if (mob._plan?.abort && mob.roam?.entry === true) mob.roam.giveUp = true;
  // Step abort (place rule): a step commit still on its takeoff tread
  // cancels into an ordinary ground commit along the dealt dodge
  // wind — same validated reach as the blue detach above. Mid-step
  // commits never reach here (the planner only aborts pre-takeoff).
  // Roam abort (path-exiter rule): an ordinary commit heading into
  // an occupied corridor drops its target — the roam decide re-picks
  // ground on the far side of the dealt away heading this same tick.
  if (mob._plan?.abort && !mob.nav && !mob.lane && mob.roam?.mode === "commit" &&
    mob.roam?.entry !== true && !isStepCommit(mob)) {
    mob.target = null;
    mob.wanderT = 0;
    mob.stuckT = 0;
  }
  if (mob._plan?.abort && stepBeforeTakeoff(mob) && !mob.nav) {
    const h = slowPlan ? slowPlan.heading : mob.yaw;
    const reach = segmentWalkable(mob, mob.pos.x, mob.pos.z,
      mob.pos.x + Math.sin(h) * 2.4, mob.pos.z + Math.cos(h) * 2.4, true) ? 2.4 : 1.6;
    const t = { x: mob.pos.x + Math.sin(h) * reach, z: mob.pos.z + Math.cos(h) * reach };
    mob.target = t;
    mob.wanderT = NO_EXPIRY;
    mob.stuckT = 0;
    mob.roam = { mode: "commit", heading: h, target: t, tgt: t, t: 0, span: roamSpan(rand), runT: 0 };
  }
  if (mob._plan) mob._plan.abort = false;
  const cruise = mob._detour && !plan && mob.roam?.heading != null ? mob.roam.heading : null;
  // Line rebase (forecast.js flagged the stand-down): the sidestep episode
  // adopted a parallel line — move the goal onto it instead of swinging
  // back onto the old line. Validated end-to-end (falls back to the old
  // goal if the new parallel doesn't walk); commit identity kept so the
  // stride survives (tgt follows target). Free roam commits only: entries
  // fly claimed slots, smooth crossings fly locked lines, detours fly
  // validated lines, step commits fly their waypoint file, lanes fly
  // rails.
  if (mob._rebase && !mob.lane && !mob._detour && mob.roam && !mob.roam.entry && !mob.roam.smooth && !isStepCommit(mob) && mob.target) {
    mob._rebase = false;
    const dx = mob.target.x - mob.pos.x, dz = mob.target.z - mob.pos.z;
    const d = Math.hypot(dx, dz);
    if (d > 0.5) {
      const gx = mob.pos.x + Math.sin(mob.yaw) * d, gz = mob.pos.z + Math.cos(mob.yaw) * d;
      // Validate the new parallel against voxels AND peers: rebasing onto
      // another mob just moves the meeting. Falls back to the old goal
      // (the resume logic re-aims at it) when the parallel doesn't walk.
      // Strict contact rule here (not the separating drive gate): a goal
      // sitting on another body is never adopted, even when the mob
      // itself currently brushes someone.
      const voxOk = segmentWalkable(mob, mob.pos.x, mob.pos.z, gx, gz);
      const strictBlocked = peersEff && !mob.lane
        ? (qx, qz) => mobBlockedAt(mob, qx, qz, mob.pos.y, peersEff, 0, grid, CROSS_BUDGET)
        : null;
      const peerOk = !strictBlocked || (!strictBlocked((mob.pos.x + gx) / 2, (mob.pos.z + gz) / 2) && !strictBlocked(gx, gz));
      if (voxOk && peerOk) {
        const g = { x: gx, z: gz };
        mob.target = g;
        mob.roam.tgt = g;
        mob.roam.target = g;
      }
    }
  }
  let slow = slowPlan ? slowPlan.slow : 1;
  // File discipline: match a same-direction peer's pace ahead in the
  // corridor instead of tailgating into it — the file walks parallel at
  // constant spacing instead of grinding. Slow-only, any mode (laned wall
  // rides pace on their servo line).
  if (peersEff) slow = Math.min(slow, followSlow(mob, peersEff, grid));
  let savedSpeed = 0;
  if (slow !== 1) { savedSpeed = mob.speed; mob.speed *= slow; }
  // Soak hurry: twice the feet while navigating to a soaked block (face,
  // dwell, pivot and the quit walk run without nav, so they keep the base
  // pace). Same save/restore as slow above — every drive below reads it.
  if (soakHurrying(mob)) { if (!savedSpeed) savedSpeed = mob.speed; mob.speed *= SOAK_HURRY; }
  // The standing step offer: a flight ahead within scan range is drawn
  // every tick, so stairs that present themselves are taken instead of
  // ridden or walked past. It is offered BEFORE the servo, because the
  // flight reads as a 1-wide passage — the drop edges are walls — and a
  // rail latched there would keep the drive and starve the commit (the
  // mob then alternates wall-follow / 1-wide and never walks the stairs).
  // One exception owns every lane state: a CLEAR flight ahead of the
  // intended heading whose continuation is the level change itself (no
  // same-level cell ahead — stairs.js lip rule) is taken the same tick,
  // healthy rail or touch ride or not — the lane would only reverse at
  // that lip forever. Everything else here never steals a rail or a
  // healthy ride: only a lane-less mob draws, except a touch ride that
  // is not making progress.
  // Never a latched plan, an entry commit or a 2-wide crossing. Only an
  // ordinary open-roam stride draws mid-stride (purpose-driven commits —
  // exits, quits, escapes, detours, holds, crossings, soak pins — finish
  // their job instead of being hijacked). A floating body never takes it:
  // the float plane owns the straight-ahead swim, and a per-tick yellow
  // install would fight it in a crowd (the soak gate regresses); the
  // column regime owns its own slice anyway. Floating steps still draw at
  // free-choice points (decide, exits).
  // Exposure door (stairs.js): a ledge passed 3 times is taken
  // deterministically — the repetition is the necessity proof. It runs
  // under the SAME free-to-choose guards as the standing offer below
  // (one gate, computed once): a healthy rail or touch ride is never
  // yanked mid-ride, and purpose commits (detour/escape/hold/soak)
  // finish their job. The ledge clock advances either way (inside).
  // A laned touch ride draws the ordinary flight offer only when it
  // is not making progress (stillness clock or servo stall past the
  // release trip's arming threshold) — never a guided entry ride, a
  // 1-wide meeting, or a passing window. The exposure door below
  // additionally tracks pure touch rides while moving (blueCase):
  // constant blue must be breakable by counted lip visits. The
  // ordinary lane-less case draws as before.
  const rideStalled = mob.followLine?.touch === true && mob.lane != null &&
    !guidedActive(mob) && !onewideOwns(mob) && !passSlideActive(mob) &&
    ((mob.stuckT ?? 0) >= STUCK_T || (mob.servoStall ?? 0) > SERVO_STALL_T);
  const laneFreeCase = mob.lane == null &&
    (mob.followLine == null ||
      (mob.followLine?.touch === true && (mob.stuckT ?? 0) >= STUCK_T));
  // A 1-wide member mob is laned by construction (closed rail or an
  // open/lone lane — a lone trench pacer is demoted from `closed` yet
  // still servo-laned): its encounters must still accumulate. The
  // exposure door itself refuses while a live meeting/yield owns the
  // pair (stairs.js), so cruise ticks between meetings track and may
  // take the step out — the ordinary witness offer below stays closed to
  // members, while the clear-flight check owns the lip exit for everyone.
  const railCase = mob._onewide != null && mob.lane != null;
  // A pure touch ride that keeps making progress (the constant blue:
  // a loop around a block, lap after lap) is fair game while moving —
  // its lip visits accumulate and a qualified edge breaks the ride
  // (the step install clears lane + followLine). Guided entry rides
  // and 1-wide meetings stay excluded exactly as for a stalled ride.
  const blueCase = mob.followLine?.touch === true && mob.lane != null &&
    !guidedActive(mob) && !onewideOwns(mob) && !passSlideActive(mob);
  const ordinaryStride = mob.roam?.mode === "commit" && mob.roam?.smooth !== true &&
    mob.roam?.noRide !== true && mob.roam?.escape !== true && !mob.roam?.ghost &&
    !mob.roam?.hold && !mob.roam?.detour && !mob.roam?.soak && !mob.roam?.cross &&
    !mob.roam?.diag;
  // The shared free-to-choose guards, computed once: stepFairGame adds
  // the lane cases the exposure/ordinary doors need; the clear-flight
  // check below needs only the base guards (a lip exit is never a stall
  // proof — geometry decides, stairs.js).
  // A float drive counts as held exactly like decide's offer: a mob at
  // the surface takes the same lip flight as a walker (wet rises and
  // sunken descents alike; a dry-bank jump afloat stays shore-exit
  // business, refused inside maybeTakeStair itself).
  const baseStepGuards = supported && (!floating || floatDrive) && !frozen && !escaping &&
    !mob.liquid && !mob.hop &&
    mob.roam?.entry !== true && !passageCommit(mob) && !mob._detour &&
    (mob._turnAway ?? 0) <= 0 && mob.roam?.escape !== true && mob.roam?.hold !== true &&
    mob.roam?.soak !== true && mob.roam?.smooth !== true && mob.roam?.ghost !== true;
  const stepFairGame = baseStepGuards && (laneFreeCase || rideStalled || railCase || blueCase);
  if (supported && !floating && !frozen && !escaping) {
    tickLedgeExposure(mob, dt, (mob.stuckT ?? 0) >= STUCK_T, stepFairGame && !isStepCommit(mob));
  }
  // Clear flight ahead of the intended heading (lane axis first — the
  // direction the body is being driven along, exact even mid-turn): taken
  // this tick in every lane state, no stall proof, provided no live
  // 1-wide meeting/yield or passing window owns the body. The ordinary
  // witness offer behind it keeps its lane-less stride rule.
  if (baseStepGuards && !mob.nav && !isStepCommit(mob) && !onewideMeetingLive(mob).live &&
    !passSlideActive(mob) && !(mob._passSide ?? 0)) {
    const flightHeading = mob.lane?.axis ?? mob.roam?.heading ?? mob.yaw;
    // Datum pre-check: a lip flight starts with a level change in the
    // cell ahead along the heading — flat ground never pays the scan.
    const [fhx, fhz] = stepVec(snapCardinal(flightHeading));
    const lipAhead = datumCellAt(mob, mob.pos.x + fhx, mob.pos.z + fhz) !== commitStanceCellY(mob);
    const tookLip = lipAhead && offerLevelChange(mob, rand, { clearOnly: true, heading: flightHeading });
    if (!tookLip && stepFairGame && (rideStalled || ordinaryStride)
      && (!mob._onewide || mob._onewide.seamOnly)) {
      offerLevelChange(mob, rand, {
        turnMax: STEP_ENCOUNTER_TURN, heading: mob.roam?.heading ?? mob.yaw,
      });
    }
  }
  // The column regime drives itself (enter + cruise + exit, see
  // liquidTickDrive): the servo, roam, and wander planes below stay off
  // while it holds, exactly like a latched hop owns its slice.
  // The corridor servo stays off while frozen on a soaked block too: it
  // would re-latch a lane and steer the yaw away from the soak pin (a
  // dead-end U-turn blend fighting pinFace forever, dwell never starting)
  // while translation is revoked anyway — the frozen turn below is the
  // only yaw writer.
  let servoed = false;
  let roamed = false;
  if (mob.liquid && !frozen) {
    liquidTickDrive(mob, dt, supported, floating, peersEff, grid, turnGate);
  } else if (!mob.liquid && !frozen) {
    servoed = servoTick(mob, dt, supported, floating, rand, pickTarget, lanePeerGate, peersEff, turnGate);
  // A lane release hands the mob an exit commit of its own; the plan
  // wins, so the nav commit is re-published before the step below.
  // Frozen on a soaked block, the roam drives stay off too: the commit
  // drive would re-aim (wall-touch latch, stall recovery) and fight the
  // frozen turn exactly like the servo did — the pin owns the heading.
  if (navHold) navCommit(mob);
  if (!frozen && !servoed && supported && (!floating || floatDrive)) {
    // Latched while navigating (or frozen on a soaked block): the plan —
    // or the soak pin — owns the commit, so the decide branch stays off
    // and the peer dodge never re-aims the mob away from its path. Face
    // and pivot hold no commit at all: latched keeps decide off them too,
    // so the frozen turn below is the only yaw writer.
    const latched = navHold || frozen;
    // A planned mob takes a planner bend (two plans meeting: the later one
    // dodges) over its plan commit; a plan that only holds the line is
    // not a bend, the plan's own steer stays exact. While a nav climb
    // waits on alignment the dock bearing wins over both, so the drive
    // faces the slot the hop needs.
    const navBend = navHold && !frozen && plan && mob.roam?.heading != null &&
      Math.abs(normYaw(plan.heading - mob.roam.heading)) > NAV_BEND_MIN ? plan.heading : null;
    roamed = roamStep(mob, dt, supported, floating, rand, pickTarget, blockedByMob,
      latched ? (dockFace ?? navBend) : (plan ? plan.heading : cruise), turnGiveGate, latched);
  }
  }
  // Lane-less peer-grind watch (same discipline as the laned cruise,
  // see grindWatchTick): sustained body contact with no escape breaks into
  // the mutual turn-away instead of churning release/re-pick forever.
  // Stationary mobs, holders, smooth crossings, entry commits, and column
  // bodies never maneuver — their peers' episodes yield instead (the
  // column passes under peers by rule).
  if (!frozen && !mob.lane && peersEff && supported && (!floating || floatDrive) && (mob.speed ?? 0) > 0 &&
      mobRank(mob) < 3 && mob.roam?.smooth !== true && mob.roam?.entry !== true
      && !isStepCommit(mob) && mob.liquid == null && !(mob._turnAway > 0)) {
    grindWatchTick(mob, dt, supported, floating, peersEff, grid);
  } else if (!mob.lane) mob._peerStall = 0;
  // While airborne roamStep is skipped and this fallback is the only
  // drive — and it aims at mob.target, which a step commit keeps on the
  // landing cell (down the drop, never away from it). Grounded, roamStep
  // drives (roamed) so this never runs. A committed liquid body never
  // takes it: the regime owns its own slice.
  if (!frozen && mob.liquid == null && mob.target && !servoed && !roamed && (!floating || floatDrive)) {
    // Legal-step gate (non-jumping walkers): never up, down at most
    // maxDrop. A deeper drop is a vertical air wall — rejected exactly
    // like solid, so the stuck detector re-picks instead of cliff walking.
    // The destination test is passage-at-current-height plus headroom on
    // the center liquid: a full body box posed at the lower level would
    // overlap the very step being descended and reject every descent.
    // Plus a nose-circle probe ahead along the facing: the visual head
    // sticks out past hw, so the body test alone would let it grind
    // into walls. Unlike every other drive this one never gates on the
    // yaw error (last-resort chase keeps full stride while turning).
    // Clamp by halving: a refused step retries at half distance, so the
    // mob slides up against the blocker (wall or nose contact) instead
    // of stopping a full step away or grinding from afar.
    // The gate refuses any step that would overlap another mob's body past
    // the brush budget — walls stay exact, bodies may graze: mobs walk
    // through shallow contact on the committed heading (the backstop clears
    // the residue), and only true blockers earn a stuck re-pick below.
    let chaseGroundHit = null;
    const makeWander = () => {
      // A corner crossing falls over the void it stepped off into: the
      // void is the way down, not a wall. A stair drive (a step commit, a
      // plan on a narrow flight) uses the soft nose as well: rounding a
      // corner grazes the wall it passes, and the snout must not veto
      // the crossing.
      const edge = mob.roam?.land != null;
      const soft = isStepCommit(mob) || mob.roam?.nav === true || edge;
      const base = makeStepOk(mob, supported, floating, mob.nose.along, mob.yaw, 0, wallShrink(mob), soft, edge);
      const inner = blockedByMob ? (nx, nz) => base(nx, nz) && !blockedByMob(nx, nz) : base;
      // Ground gate, same law as the roam commit gate (one predicate,
      // one owner list — arbiter commitOwnsLevel): the last-resort chase
      // stays datum-flat unless a route commit owns its crossing. A
      // datum refusal with zero progress clears the target below, so the
      // refresh picks a ground-validated one instead of grinding here.
      if (!supported || floating || soft || commitOwnsLevel(mob)) return inner;
      chaseGroundHit = { refused: false };
      return groundStepOk(mob, inner, () => { chaseGroundHit.refused = true; });
    };
    // Forced headings cruise open-loop (plan or detour alike); free
    // wander keeps the raw heading. Last-resort chase slides along walls
    // instead of grinding into them (same deflection as roam commits,
    // full stride while turning). A stair-owned segment falling between
    // treads keeps its locked heading instead of homing the landing
    // centre — homing would S-turn the fall; a corner crossing (land
    // with a via) is the exception: it aims at its landing and drifts
    // onto the tread while it falls.
    const goal = mob.roam?.land && mob.roam?.via ? Math.atan2(mob.roam.land.x - mob.pos.x, mob.roam.land.z - mob.pos.z) :
      driveLockedStair(mob) ? mob.roam.heading :
      plan ? plan.heading : cruise ?? Math.atan2(mob.target.x - mob.pos.x, mob.target.z - mob.pos.z);
    // Outer-corner diagonal pass: a nose-blocked diagonal past a wall tip
    // threads the tip instead of deflecting along the wall. Precision
    // commits (violet, smooth, steps) keep their own lines.
    let chaseGoal = goal, chaseMove = moveClamped, chaseStep = makeWander;
    if (mob.roam?.entry !== true && mob.roam?.smooth !== true && !driveLockedStair(mob)) {
      const stride = Math.max(1e-4, (mob.speed ?? 1) * dt);
      const peerOk = blockedByMob ? (nx, nz) => !blockedByMob(nx, nz) : null;
      if (outerCornerPass(mob, goal, supported, floating, stride, peerOk, wallShrink(mob))) {
        chaseMove = (m, nx, nz, ok) => { if (moveVector(m, nx, nz, ok) === 0) moveClamped(m, nx, nz, ok); };
        // Soft drive gate for the pass: same shape as the wander gate but
        // facing the diagonal with the soft nose, so the validated graze
        // actually walks instead of being vetoed by the exact snout.
        chaseStep = () => {
          const b = makeStepOk(mob, supported, floating, mob.nose.along, goal, 0, wallShrink(mob), true, false);
          return blockedByMob ? (nx, nz) => b(nx, nz) && !blockedByMob(nx, nz) : b;
        };
      } else {
        chaseGoal = slideDeflect(mob, dt, goal, supported, floating);
      }
    } else if (!driveLockedStair(mob)) {
      // Entries/smooth keep the deflection; precision commits keep
      // their locked heading (above).
      chaseGoal = slideDeflect(mob, dt, goal, supported, floating);
    }
    // Airborne on a planned fall leg: gate the chase stride (cos fade,
    // zero past the spin threshold) so the body settles over the landing
    // centre instead of sailing through it at full stride while falling.
    // A step commit gets the same gate while unsupported (a falling
    // descent between treads): the roam drive it
    // replaces pivots in place past the spin threshold, and striding
    // at full pace mid-pivot — especially through a 90° flight turn —
    // walks the body sideways into the corner beside the tread.
    const fallAir = !!mob.nav && plannedFallLanding(mob, supported) != null && !supported && !floating;
    const chaseRes = driveToward(mob, dt, chaseGoal,
      chaseStep, chaseMove, { gated: fallAir || isStepCommit(mob) || mob.roam?.nav === true, turnOk: turnGiveGate });
    if (chaseGroundHit?.refused && chaseRes.dist <= 1e-9) mob.target = null;
  }
  // Floating shore exit: a float-capable mob facing straight into a
  // legal low shore hops out instead of grinding the rim. The forward
  // step must already refuse; the hop validator owns the exact height
  // rule. (The closed-forward latch in tryPreLane owns the earlier
  // shore-valid trigger — shoreExitAhead — so short-nosed floaters hop
  // before a flank ride can take them; this late gate keeps the exact
  // refused-step trigger.) Entry commits skip it (the violet
  // dock-and-hop above owns bank slots) and stair flights skip it
  // (their stall path owns wedges).
  // Column bodies own their exit (liquidTickDrive above). An outer-corner
  // tip diagonal that swims free threads through the drive below instead
  // of hopping around it (lane-less only: a ride owns its corners).
  if (!frozen && mob.liquid == null && floatDrive && !mob.hop && (mob.hopCd ?? 0) <= 0
    && mob.roam?.entry !== true && !isStepCommit(mob)
    && Math.abs(normYaw(mob.yawTarget - mob.yaw)) <= INTENT_ALIGN_TOL) {
    const hx = Math.sin(mob.yaw), hz = Math.cos(mob.yaw);
    const blocked = !makeStepOk(mob, true, true, mob.nose.along, mob.yaw)(
      mob.pos.x + hx * (mob.hw + 0.15), mob.pos.z + hz * (mob.hw + 0.15));
    if (blocked && mob.lane == null && tipSwimsFree(mob, supported, floating, dt, peersEff, grid)) {
      // Tip diagonal swims free — the drive below threads it.
    } else if (blocked) {
      // Open-water exit (not the column regime): admit perch landings
      // explicitly — solo-block parity with the planner graph.
      installShoreHop(mob, hx, hz, null, false, false);
    }
  }
  // Soak freeze (dwell + pivot): every drive above ran on live state on
  // purpose — clocks, latches and the group plan stay warm — then the
  // translation is revoked: the body stands exactly still and only turns
  // toward the yaw the dispatch owns.
  if (frozen) {
    mob.pos.x = fx0; mob.pos.z = fz0;
    if (mob.vel) { mob.vel.x = 0; mob.vel.z = 0; }
    mob.legPhase = leg0;
    turnTo(mob, dt, TURN_RATE * 2);
  }
  // Speed governor (step.js): whatever the drives stacked this tick, the
  // body never moves faster than GOVERNOR strides — no sideways skid.
  if (!frozen) governStride(mob, fx0, fz0, dt);
  // Escape window bookkeeping: the mute lasts while the escape commit
  // itself drives (arrival, expiry or any replacement ends it).
  if (escaping) {
    mob._escapeT -= dt;
    if (mob.roam?.escape !== true) mob._escapeT = 0;
  }
  // Universal progress guarantee (unstick.js): whatever mode drove this
  // tick, a body that stopped making progress is unstuck. Legitimate holds
  // re-anchor the ledger instead (soak freeze, shaft queue, a parked body
  // with no speed); the liquid-column regime keeps its own ledger (a body
  // waiting under a peer cap is queued, not stuck).
  if (holdsProgress(mob) || mob._liquidQueued || !((mob.speed ?? 0) > 0)) {
    // A 1-wide meeting (R8) owns its wedge until its yields fail.
    holdProgress(mob);
  } else {
    const trip = progressTick(mob, dt);
    if (trip) {
      unstick(mob, trip, {
        supported, floating,
        peerBlocked: peersEff ? (x, z) => mobBlockedAt(mob, x, z, mob.pos.y, peersEff, 0, grid, CROSS_BUDGET) : null,
        navUnstick: (m) => navUnstick(m, peersEff),
        railEscape: (m, kind) => railEscape(m, kind, floating),
        stepEscape: (m) => tryEscapeStep(m),
        hop: (m, dx, dz) => !m.hop &&
          !cornerCycleBlocked(m, { lipX: Math.floor(m.pos.x), lipZ: Math.floor(m.pos.z) }, m._ledgeClock ?? 0) &&
          installShoreHop(m, dx, dz),
      });
    }
  }
  // One-tick plan: consumed above (roam or wander) or ignored (servo) —
  // never carried over, the planner re-runs (and re-latches holds) every
  // tick off live positions. Sub-slices share it; only the outer tick
  // clears it.
  if (_top) clearTick();
  if (savedSpeed) mob.speed = savedSpeed;
  // Displacement-mode flags for the ?color=1 tint (farm.js paints,
  // headless rigs assert): derived every tick, never branched on by
  // steering. An entry commit approaches a mouth (purple); a touch ride on
  // a lane follows a wall (blue); a lane alone runs a true 1-wide corridor
  // (red); threading a 2-wide reads orange — with a live crossing, or
  // wall-following inside 2-wide geometry with none (nose-blocked or
  // timed-out close, same-mouth-cooldown re-entry: the lifecycle is gone
  // but the body is still in the mouth). Paint ranks orange over any ride,
  // so the thread shows orange until the leave — geometry-only evidence
  // never outranks a step commit (arbiter.js), which keeps its yellow.
  mob.wallFollow = mob.followLine?.touch === true && mob.lane != null;
  mob.oneWide = mob.lane != null && mob.followLine?.touch !== true;
  const cellFree = makeCellFree(mob), cellSolid = makeCellSolid(mob);
  const heldInside = mob.passage?.kind === 2 && isTwoWideMouth(
    Math.floor(mob.pos.x), Math.floor(mob.pos.z),
    snapCardinal(mob.passage.axis), cellFree, cellSolid);
  const ridingInside = mob.wallFollow === true && CARDINALS.some((a) => isTwoWideMouth(
    Math.floor(mob.pos.x), Math.floor(mob.pos.z), a, cellFree, cellSolid));
  mob.inPassage = !mob.oneWide && (heldInside || ridingInside);
  mob.tunnelPass = mob.roam?.entry === true;
  // Step commit tint (stairs.js): yellow iff the step commit owns the mob.
  mob.stepping = isStepCommit(mob);
  // Vertical plane (support state computed above, pre-move).
  stepVertical(mob, dt, surface, floating, supported);
  // Tree-top star ride (world/dress.js): dry, non-blast bodies falling
  // onto a dressed pine's star land on it and co-rotate until they walk
  // off — master parity, every state included.
  if ((mob.dim ?? "over") === "over" && !mob._blast && !floating) {
    const p = starRidePin(mob.dim ?? "over", mob.pos.x, mob.pos.y, mob.pos.z, mob.vel?.y ?? 0, mob._starRide != null);
    if (p) {
      const [nx, nz] = starRevolve(mob.pos.x, mob.pos.z, p.x, p.z, dt);
      mob.pos.x = nx; mob.pos.z = nz;
      mob.pos.y = p.top;
      if (mob.vel) mob.vel.y = 0;
      mob.yaw = (mob.yaw ?? 0) + STAR_SPIN * dt;
      mob._starRide = p;
      mob.stuckT = 0;
    } else mob._starRide = null;
  } else mob._starRide = null;
  // Cosmetic: alternating leg swing + tail sway while walking (scene only).
  // Frozen mobs keep their restored phase: no moonwalking in place.
  if (!frozen) mob.legPhase += dt * mob.speed * 4;
  applyLegPose(mob);
}

// Local stall gate (extracted from tickFarmMob): the fast path for
// lane-less commits — stillness clock (relative to a normal step) plus
// the twice-a-second progress sampler. Solo mobs re-pick on stillness
// only (pinned draw streams); peer-path mobs escalate to a validated
// detour commit when a live peer hard-blocks the nose, else a plain
// re-pick. This is NOT the universal guarantee: unstick.js (progress
// ledger, runs after the drives) owns every mode, laned or not — this
// gate only refreshes lane-less targets early so they rarely reach it.
// Held modes never re-pick here: smooth crossings (span watchdog),
// step flights (waypoint file), liquid-column bodies (regime ledger),
// noRide quit walks and escape commits own their release.
function stallTick(mob, dt, ctx) {
  const { rand, pickTarget, peers, peersEff, grid, supported, floating, active } = ctx;
  if (!active) {
    mob.lastX = mob.pos.x;
    mob.lastZ = mob.pos.z;
    mob.stuckT = 0;
    return;
  }
  mob.wanderT -= dt;
  const dx = mob.target ? mob.target.x - mob.pos.x : 0;
  const dz = mob.target ? mob.target.z - mob.pos.z : 0;
  // Stuck pushing a wall (e.g. fence between us and an outside target)
  // or blocked by another mob (the gate below refuses the step): re-pick
  // instead of grinding until wanderT runs out. Stillness is relative to
  // a normal step (speed*dt), not an absolute distance — and shuffling
  // without closing trips the progress watchdog below, since slides and
  // shoves move the feet while the dance goes nowhere. The re-pick
  // commits to a full roam stride, so a detour around a mob (or wall)
  // survives next tick's decide instead of dying after one step.
  if (mob.target) {
    const stepped = Math.hypot(mob.pos.x - mob.lastX, mob.pos.z - mob.lastZ);
    // Real advance this slice (drives only — the separation backstop runs
    // after the tick): the file discipline paces it, not the speed field.
    // Committed column bodies hold unless a solid bank owns the level
    // ahead (the hold law: no re-pick over water, a rise, or a lip). The
    // stillness clock also reads the vertical: a body rising (or
    // settling) inside water is advancing — the climb counts as progress
    // exactly like a step — and a floater waiting under a live ceiling
    // is queued, not stuck, so the clock stays frozen while the peer cap
    // holds the ride.
    const liquidHold = mob.liquid != null && !liquidSolidAhead(mob);
    const liquidRose = mob.liquid != null
      && Math.abs(mob.pos.y - (mob._liqLastY ?? mob.pos.y)) > (mob.speed ?? 1) * dt * 0.2;
    const liquidQueued = mob.liquid != null && liquidCapBinds(mob);
    mob._adv = stepped;
    if (liquidHold || liquidRose || liquidQueued) mob.stuckT = 0;
    else if (stepped < mob.speed * dt * 0.2) mob.stuckT += dt;
    else { mob.stuckT = 0; }
    mob._liqLastY = mob.pos.y;
    // Progress sampling (both paths run it, peer path reads it): target
    // distance twice a second; four samples without meaningful closing
    // reads as stuck even when sub-stride jitter keeps the stillness
    // clock reset — shuffling that still advances is not stuck, but a
    // body going nowhere trips. The peer maneuvers below escalate on it;
    // the solo re-pick stays stillness-only (see below).
    const distT = Math.hypot(dx, dz);
    mob._progAge = (mob._progAge ?? 0) + dt;
    if (mob.target !== mob._progTgt || mob._detour) {
      mob._progTgt = mob.target; mob._progD = distT; mob._progAge = 0; mob._progBad = 0;
    } else if (!liquidHold && mob._progAge >= PROG_T) {
      if (mob._progD - distT < PROG_MIN) mob._progBad = (mob._progBad ?? 0) + 1;
      else mob._progBad = 0;
      mob._progD = distT; mob._progAge = 0;
    }
    const progStuck = (mob._progBad ?? 0) >= (mob._liquidQueued ? PROG_STRIKES * 4 : PROG_STRIKES);
    const stuckNeed = mob._liquidQueued ? STUCK_T * 10 : STUCK_T;
    // Solo legacy path (peers == null: headless rigs, registry ticks):
    // stillness-only re-pick, bit-identical draw stream to before the
    // cooperation port. The watchdog + maneuvers below own the peer
    // path only, so existing pinned seeds never shift. A queued-out mob
    // (shaft full, goal beyond tall liquid) holds its goal instead of
    // re-picking away every half second: the shaft drains through regime
    // releases, so the hold always ends (solo never meters, hence never
    // holds — draw-identical).
    if (peers == null) {
      // Smooth crossings hold in place instead of re-picking: the span
      // watchdog (roamStep timedOut → decide) owns the only release.
      // Step commits hold too: mounting a tread slows the walk past the
      // stillness gate, and the flight never abandons while treads
      // remain — re-picking would yank the mob off the stairs mid-flight.
      // Committed liquid bodies never re-pick here either: the regime's
      // own pocket escape owns wedges instead of stealing its exit
      // bearing. Stillness-only on purpose: the shared progress sampler
      // above runs for code unity, but tripping on it here would consume
      // rand draws (roamSpan) in slow-but-steady solo walkers and shift
      // pinned seeds — the peer path owns progress escalation, where
      // herds move fast enough to tell dawdling from wedging.
      // A noRide leave stride owns its target past stuck: the commit
    // persists (the soak timeout bounds a truly blocked stride), so the
    // quit walk is never re-picked into a wall ride.
    if (mob.stuckT >= stuckNeed && mob.roam?.smooth !== true && !isStepCommit(mob)
        && mob.roam?.noRide !== true && mob.roam?.escape !== true && mob.liquid == null && !liquidHold) {
        mob.target = pickTarget(mob, rand);
        mob.wanderT = roamSpan(rand);
        mob.stuckT = 0;
      }
    } else {
    // Peer path: the shared progress sampling above feeds the maneuver
    // escalation below (slow herds need patience — shuffling that still
    // advances is not stuck).
    // Smooth crossings never maneuver (same single release as solo).
    // Holders never maneuver either (rank >= 3: exiting or threading —
    // walls forbid sidesteps, so a frank detour would shove the hold —
    // keep the slowed line and let the backstop clear residue instead).
    // Step commits never maneuver either (same first-tick reason as
    // below: the mode owns its axis until the stairs run out), and
    // committed liquid bodies never maneuver here either: the regime's
    // own pocket escape owns wedges instead of stealing its exit bearing.
    if ((mob.stuckT >= stuckNeed || progStuck) && mob.roam?.smooth !== true
      && !isStepCommit(mob) && mob.roam?.noRide !== true && mob.roam?.escape !== true
      && mobRank(mob) < 3 && mob.liquid == null && !liquidHold) {
      // Shuffle within snout-sweep range of walls: no forced maneuver —
      // its turn would sweep the snout along the rock — hand decide a
      // fresh wall-aware commit instead (open headings read clearance),
      // like an early arrival. Open-field shuffles commit frank pushes.
      // Queued-out mobs never give up here: the shaft drains, so holding
      // the goal beats re-picking away from it.
      if (progStuck && mob.stuckT < stuckNeed && wallNear(mob, supported, floating) && !mob._liquidQueued) {
        mob.target = null;
        mob.stuckT = 0; mob._progBad = 0;
      } else {
        // Fallback detour (tard + franc): only when a live peer
        // hard-blocks the nose right now (a wall never reads here) —
        // otherwise a plain re-pick, no forced maneuver: slow herds
        // that still advance must never earn sidesteps. The detour
        // commits a short validated line that survives next tick's
        // decide; plain re-picks hand decide a fresh commit instead.
        // Lane mobs never commit maneuvers (the servo owns their
        // heading): they fall through to a plain re-pick instead.
        let t = null, heading = null;
        const hardBlocked = !mob.lane && peersEff && mobBlocksAhead(mob, peersEff, grid);
        const detour = hardBlocked ? pickDetourTarget(mob, rand, peersEff, grid) : null;
        t = detour ? detour.target : pickTarget(mob, rand, peersEff, grid);
        // The detour heading stays 8-wind so meetings read off a
        // discrete set; a plain re-pick keeps the free-roam raw
        // heading. t can still be null (wedged: nothing validates) —
        // the else below then just waits out a fresh span instead of
        // crashing on t.x.
        if (t) {
          heading = detour ? detour.heading
            : Math.atan2(t.x - mob.pos.x, t.z - mob.pos.z);
        }
        // Identical re-pick: the picker returned the very target we are
        // stuck on (pinned rig picker or repeated cell) — re-latching it
        // spins forever, since the same step refusal re-fires. Drop it so
        // the refresh below hands decide a fresh commit instead.
        if (t && mob.target && t.x === mob.target.x && t.z === mob.target.z) t = null;
        mob.target = t;
        if (t && !mob.lane && detour) {
          // Commit the detour like a roam stride: decide would otherwise
          // overwrite the fresh heading on the very next tick. Spans stay
          // short — a detour clears one blocker — and a stale heading is
          // how mobs wander off instead of passing. A fresh maneuver
          // voids any latched plan: the planner re-reads the new commit
          // next tick instead of fighting it.
          mob.roam = { mode: "commit", heading, target: t, tgt: t, t: 0, span: Math.min(roamSpan(rand), DETOUR_SPAN) };
          mob.wanderT = mob.roam.span;
          mob._detour = true;
          mob._planHold = null;
          mob._rebase = false;
        } else {
          // Plain re-pick: no commit, decide owns the next heading. The
          // drive keeps the current line instead of jerking onto a fresh
          // one mid-stride.
          mob.wanderT = roamSpan(rand);
        }
        mob.stuckT = 0;
      } // end maneuver branch (wall-near soft refresh above skips it)
    }
    } // end peer path (solo legacy above keeps the old draw stream)
  } else {
    // No target: stillness is position-based, target or not — a
    // lane-less body frozen at an edge (no valid stride ever installed
    // a commit) must accrue the same clock, or it stands forever
    // invisible to every stall reader (exposure door, unstick inputs).
    // Laned bodies never reach here (!active early return above).
    const stepped = Math.hypot(mob.pos.x - mob.lastX, mob.pos.z - mob.lastZ);
    if (stepped < (mob.speed ?? 1) * dt * 0.2) mob.stuckT = (mob.stuckT ?? 0) + dt;
    else mob.stuckT = 0;
    mob._adv = 0;
    mob._progTgt = null; mob._progBad = 0; mob._progAge = 0;
  }
  mob.lastX = mob.pos.x;
  mob.lastZ = mob.pos.z;
  // Target refresh on arrival or span expiry — wanderT never doubles as
  // another signal. Step commits exempt: the waypoint file owns their
  // arrival (roamStep advances it cell by cell), and a refresh here
  // would re-arm a finite wanderT — the expiry below would then decide
  // mid-flight, yanking the mob off the stairs.
  if (!isStepCommit(mob) && (!mob.target || Math.hypot(dx, dz) < ARRIVE_D || mob.wanderT <= 0)) {
    mob._detour = false;
    mob._planHold = null;
    mob._rebase = false;
    mob.target = pickTarget(mob, rand, peersEff, grid);
    mob.wanderT = roamSpan(rand);
  }
}
