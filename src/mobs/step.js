// Shared step physics (R0): the single ground truth behind every mover,
// probe, and push. Collision probes, the unified blocked predicate
// (makeStepOk: solid overlap OR illegal ground under the core+nose columns
// OR missing headroom — air walls and physical walls read identically), the
// pit guard (descendOk: a descent with no same-level continuation is a wall),
// stride validation, the two gated moves (vector for the servo, axis-
// separated for the wander), the unified drive (driveToward) behind entry
// commits, the roam commit, and the wander fallback, the vertical plane
// (stepVertical), and the shared lane teardown (dropLane). Three-free;
// positions are plain {x, y, z}.
import { BLOCK_INFO, LOG, LEAVES, isLiquid, isSolidId } from "../core/blocks.js";
import { getBlock, dimInfinite, worldRevision, colTopIdx } from "../core/store.js";
import { dropAllowed, floatTargetY, WET_STEP } from "./livestock.js";
export { WET_STEP };
import { mobCanFloat } from "./registry.js";
import { normYaw } from "./corridor.js";
import { GRAVITY, TERMINAL_VELOCITY, applyGravity, clampFall, gravityAt } from "../core/launch.js";
import { MOON_MIN_Y, moonDimHas } from "../world/moon.js";
import { anyBodyAlive } from "../world/planets.js";
const noBodyAlive = () => !anyBodyAlive();
import { mobXZLimit } from "../world/level.js";
import { floatVelY } from "../core/floatability.js";
import { WALL_ALLOW } from "./collide.js";
import {
  liquidDriftLevelAt, liquidLandingBelow, liquidLiddedRideAt,
  liquidSurfaceTopAt, floatRideTargetY, liquidOverlapAt, bodyClearOfLiquid, liquidExitClear,
  liquidRideTargetY, liquidLidTargetAt, liquidGrazeHeight, liquidFootprintLidded, liquidBodyFitsAt,
  liquidRideLevelFor,
} from "./liquidcolumn.js";

// Base stride speed straight from master's pig/cow walk; the divisor slows
// it to a farm amble (FARM_WALK lives in mover.js beside its tuning).
export const TURN_RATE = 3;
// Rotate-in-place past this yaw error; below it forward speed scales with
// cos(error) for arc-while-moving fluidity. Shared by the servo and roam.
export const SPIN = 1.2;
// Virtual-lane width: wall-following frames a lane exactly one cell wide
// against the real wall — the lane middle is the adjacent cell centre,
// 0.5 from the face — with an invisible complementary wall on the far
// side, so the servo walks it like a true 1-wide corridor (parallel and
// glued, never diagonal, never drifting off).
export const VIRTUAL_W = 1.0;
// Free wander stride: heading + distance from the current position, never
// anchored anywhere. The pen holds mobs by physics (fence collision), not
// by steering — there is no wander center.
export const WANDER_MIN = 4;
export const WANDER_MAX = 10;
// Latched targets never expire on their own (refresh comes from arrival,
// stuck, re-decide, or span timeout — never from this clock).
export const NO_EXPIRY = 1e9;
// One sky, one gravity: the vertical plane falls at the same shared rate
// as the player and every thrown body (core/launch.js) — no mob-specific
// tuning. Mobs steer nothing airborne, so every descent converges to a pure
// vertical drop.
export { GRAVITY, TERMINAL_VELOCITY } from "../core/launch.js";
// Support-scan depth in infinite dimensions (bounded dims scan to the y = 0
// floor instead): outcomes stay identical — the touch rule only reads the
// layer touching the feet, and the first solid below decides the break — at
// bounded cost instead of walking the whole key range in a void.
export const SUPPORT_SCAN = 8;
// Straddle pop gate (m/s): only a fast rise crossing the surface line
// carries ballistically out of the water; spring noise around the ride
// level holds instead (see stepVertical).
export const STRADDLE_POP_VY = 1.0;
// Base sim step: the mob tick integrates in exact SERVO_STEP slices, so
// behaviour never depends on the frame's dt (V speed scales dt, never the
// step count) — probes, corner arcs and tick-counted holds read the same
// at any speed. Tall frames recurse (bounded by the 0.05 s dt clamp).
export const SERVO_STEP = 1 / 60;
// How deep a side wall may cut into the soft nose before it reads as a
// block: the snout scrapes the newel post it rounds, it never buries in it.
export const SOFT_NOSE_GRACE = 0.05;

const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);

// One gated drive behind entry commits, the roam commit, and the wander
// fallback: face yawTarget at rate, then advance speed·cos(err) through
// the given clamped move (moveVector for the servo — it never stair-steps
// around L corners — moveClamped elsewhere, which slides along walls).
// makeStep is a factory, called after the turn: probes that capture the
// facing read the post-turn yaw exactly like the inline drives did, while
// probes closing over a pre-turn predicate keep it. Returns {err, dist} —
// dist 0 covers refused steps and spin-in-place ticks alike.
// Continuous turn-walk profile (opt-in, `curve: true`): the legacy cos(err)
// stride below SPIN, then a quadratic fade to zero at TURN_FADE_END instead
// of the hard cut at SPIN. The cut made every turn past ~70° a halt (36% of
// the stride to nothing in one tick) and a turn vetoed right at the
// threshold flickered move/stop every tick; the fade walks a tightening arc
// into the turn and out of it, and a reversal past ~126° still pivots.
export const TURN_FADE_END = 2.0;
export function turnWalk(err) {
  if (err < SPIN) return Math.cos(err);
  if (err >= TURN_FADE_END) return 0;
  const k = (TURN_FADE_END - err) / (TURN_FADE_END - SPIN);
  return Math.cos(SPIN) * k * k;
}

// Speed governor: one tick never moves a body further than this many
// strides horizontally, whatever the drives stacked (a forward stride plus
// a lateral re-centre plus a wall slide read as a sideways skid at twice
// the walk). Blast flights, shore hops and the star ride own their own
// motion and are never governed.
export const GOVERNOR = 1.35;
export function governStride(mob, x0, z0, dt) {
  const cap = GOVERNOR * (mob.speed ?? 0) * dt;
  const dx = mob.pos.x - x0, dz = mob.pos.z - z0;
  const d = Math.hypot(dx, dz);
  if (!(cap > 0) || d <= cap) return false;
  const k = cap / d;
  const nx = x0 + dx * k, nz = z0 + dz * k;
  // The clamped point lies on the segment between two legal poses; it
  // must still clear rock (graze allowance included), else keep the move.
  if (aabbIntersectsSolid(nx, mob.pos.y, nz, Math.max(0.05, mob.hw - WALL_ALLOW), mob.h)) return false;
  mob.pos.x = nx; mob.pos.z = nz;
  return true;
}

export function driveToward(mob, dt, yawTarget, makeStep, move, opts = {}) {
  const { rate = TURN_RATE, gated = true, turnOk = null, curve = false } = opts;
  mob.yawTarget = yawTarget;
  if (turnOk) {
    // Peer-gated turn: a yaw step that would swing the nose/tail discs
    // into a peer past the brush budget is halved down (translation gates
    // only test positions — a pure rotation deepens contact for free).
    // Partial turns still express, so the dodge never freezes mid-sweep.
    // Bit-identical to turnTo whenever the gate approves (no floor), so
    // the only divergence from legacy is an actual veto.
    let step = clamp(normYaw(yawTarget - mob.yaw), -rate * dt, rate * dt);
    if (step !== 0) {
      let guard = 0;
      while (guard++ < 10 && !turnOk(normYaw(mob.yaw + step))) {
        step /= 2;
        if (Math.abs(step) <= 1e-9) { step = 0; break; }
      }
    }
    mob.yaw += step;
  } else turnTo(mob, dt, rate);
  const err = Math.abs(normYaw(mob.yawTarget - mob.yaw));
  if (curve && gated) {
    const stride = mob.speed * dt * turnWalk(err);
    if (stride <= 1e-6) return { err, dist: 0 };
    const stepOk = makeStep();
    const bx = mob.pos.x, bz = mob.pos.z;
    move(mob, bx + Math.sin(mob.yaw) * stride, bz + Math.cos(mob.yaw) * stride, stepOk);
    return { err, dist: Math.hypot(mob.pos.x - bx, mob.pos.z - bz) };
  }
  const stride = mob.speed * dt * (gated ? Math.max(0, Math.cos(Math.min(err, Math.PI / 2))) : 1);
  if ((gated && (err >= SPIN || stride <= 1e-6)) || stride <= 0) return { err, dist: 0 };
  const stepOk = makeStep();
  const bx = mob.pos.x, bz = mob.pos.z;
  move(mob, bx + Math.sin(mob.yaw) * stride, bz + Math.cos(mob.yaw) * stride, stepOk);
  return { err, dist: Math.hypot(mob.pos.x - bx, mob.pos.z - bz) };
}

// Wall-slide deflection for lanelless drives: a direct heading whose full
// stride is nose-blocked but whose single-axis projection walks is re-faced
// along the free axis instead of grinding nose-first with halving
// micro-steps (the 45° scrape stutter: the nose disc vetoes the slide the
// body could take). Both-free (diagonal clip) and both-blocked keep the
// direct goal — moveClamped slides the former, the stall path owns the
// latter. Entry commits skip it (they wedge, stall, and convert to a
// hole-ward guided ride instead). Returns the goal to drive.
// A projection shorter than this share of the stride carries no
// direction: near head-on its sign is float noise, and deriving the slide
// facing from it flips the mob every tick (pirouette against the wall).
const PROJ_SHARE = 0.25;

export function slideDeflect(mob, dt, yawGoal, supported, floating) {
  const stride = mob.speed * dt;
  if (!(stride > 1e-9)) return yawGoal;
  const dx = Math.sin(yawGoal) * stride, dz = Math.cos(yawGoal) * stride;
  const probeAs = (yaw) => makeStepOk(mob, supported, floating, mob.nose.along, yaw);
  if (probeAs(yawGoal)(mob.pos.x + dx, mob.pos.z + dz)) return yawGoal;
  // Each projection is probed facing along its own axis: the slide turns
  // the head out of the wall, so the diagonal nose reach must not veto the
  // axis the body walks. The facing follows the projection's own sign —
  // except near head-on, where the sign is noise: there the current yaw
  // breaks the tie (hysteresis), so the slide holds one side instead of
  // flipping between both every tick.
  const xYaw = Math.abs(dx) >= stride * PROJ_SHARE ? Math.atan2(dx, 0)
    : Math.abs(normYaw(Math.PI / 2 - mob.yaw)) <= Math.abs(normYaw(-Math.PI / 2 - mob.yaw)) ? Math.PI / 2 : -Math.PI / 2;
  const zYaw = Math.abs(dz) >= stride * PROJ_SHARE ? Math.atan2(0, dz)
    : Math.abs(normYaw(0 - mob.yaw)) <= Math.abs(normYaw(Math.PI - mob.yaw)) ? 0 : Math.PI;
  const xOk = probeAs(xYaw)(mob.pos.x + dx, mob.pos.z);
  const zOk = probeAs(zYaw)(mob.pos.x, mob.pos.z + dz);
  if (xOk && !zOk) return xYaw;
  if (zOk && !xOk) return zYaw;
  return yawGoal;
}

// Diagonal share for an outer-corner pass (rad): below it the heading
// reads axial and the ordinary probes own it.
const CUT_SHARE = 0.35;
// Outer-corner diagonal pass: a nose-blocked diagonal whose single-axis
// projections read exactly one free (the other runs into the wall) while
// the body itself fits the diagonal stride (exact box, headroom, support,
// plus the caller's peer gate) with the nose grazing at most the soft
// allowance (a diagonal clip is never nose-first through rock) and the
// swept band between stance cells clear of solid (a staircase diagonal
// still refuses: solid inside the band, and no stance past it refuses the
// void). The pattern probes read exact (same facing rule as the slide
// above); only the stride itself gets the soft nose — without it a graze
// could never validate, since a blocked nose and a fitting body are the
// same probe. Both-free keeps the clamp slide, both blocked keep the stall
// path: this owns only the tip graze. Pure reads, fixed order; the drive
// re-validates every tick.
export function outerCornerPass(mob, yawGoal, supported, floating, step, peerOk, shrink = 0) {
  const dx = Math.sin(yawGoal), dz = Math.cos(yawGoal);
  if (Math.abs(dx) < CUT_SHARE || Math.abs(dz) < CUT_SHARE) return false;
  const dist = Math.max(step, 0.3);
  const sx = mob.pos.x, sz = mob.pos.z;
  const probeAs = (yaw) => makeStepOk(mob, supported, floating, mob.nose.along, yaw, 0, shrink, false);
  if (probeAs(yawGoal)(sx + dx * dist, sz + dz * dist)) return false;
  const xYaw = Math.abs(dx) >= PROJ_SHARE ? Math.atan2(dx, 0)
    : Math.abs(normYaw(Math.PI / 2 - mob.yaw)) <= Math.abs(normYaw(-Math.PI / 2 - mob.yaw)) ? Math.PI / 2 : -Math.PI / 2;
  const zYaw = Math.abs(dz) >= PROJ_SHARE ? Math.atan2(0, dz)
    : Math.abs(normYaw(0 - mob.yaw)) <= Math.abs(normYaw(Math.PI - mob.yaw)) ? 0 : Math.PI;
  const xOk = probeAs(xYaw)(sx + dx * dist, sz);
  const zOk = probeAs(zYaw)(sx, sz + dz * dist);
  if ((xOk && zOk) || (!xOk && !zOk)) return false;
  // Tip-only: the blocking wall must end nearby. March the exact nose
  // disc along the heading to its first graze, then require walkable
  // ground past it (a body length beyond the graze). A continuing face
  // reads solid all the way and refuses — the clamp slide owns faces;
  // a tip opens up past the corner, and the existing checks below own
  // the thread. Pure reads, fixed order like the rest.
  let hitD = -1;
  for (let d = 0.05; d <= 1.5; d += 0.05) {
    const gx = sx + dx * d + Math.sin(yawGoal) * mob.nose.along;
    const gz = sz + dz * d + Math.cos(yawGoal) * mob.nose.along;
    if (aabbIntersectsSolid(gx, mob.pos.y, gz, mob.nose.r, mob.h)) { hitD = d; break; }
  }
  if (hitD < 0) return false;
  {
    const bx = sx + dx * (hitD + 0.9), bz = sz + dz * (hitD + 0.9);
    const lv = commitStanceCellY(mob);
    if (!levelFreeAt(mob, Math.floor(bx), Math.floor(bz), lv)) return false;
  }
  // The stride itself: body exact, nose within the soft graze, headroom
  // and support through the drive's own soft probe, peers through the
  // caller's gate — destination and midpoint alike.
  const softOk = makeStepOk(mob, supported, floating, mob.nose.along, yawGoal, 0, shrink, true);
  const ex = sx + dx * dist, ez = sz + dz * dist;
  const mx = sx + dx * dist * 0.5, mz = sz + dz * dist * 0.5;
  if (!softOk(ex, ez) || (peerOk && !peerOk(ex, ez))) return false;
  if (!softOk(mx, mz) || (peerOk && !peerOk(mx, mz))) return false;
  // Swept band between stance cells, plus a stance past it.
  const lvA = commitStanceCellY(mob);
  const lvB = datumCellAt(mob, ex, ez);
  if (lvB == null) return false;
  return diagonalSweepFree(mob, Math.floor(sx), Math.floor(sz), lvA, Math.floor(ex), Math.floor(ez), lvB);
}

// Tiny deterministic PRNG (mulberry32): junction randomness gets its own
// stream per mob, seeded once from the ambient rand, so roam refactors
// never reshuffle junction outcomes. Trial seeds still drive variation
// (each trial seeds a different stream); the stream itself is then stable.
export function spawnRng(rand = Math.random) {
  let a = (rand() * 4294967296) >>> 0;
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export const isSolidCell = (x, y, z) => !!BLOCK_INFO[getBlock(x, y, z)]?.solid;

// Extra solid for mob movement: a live out-of-store hull (the hovering
// rocket, wired by main.js to rocketSolidAt) reads as rock to every body
// probe below, so no mob ever walks into it. Null headless (legacy voxel
// reads) unless a rig sets a stub. Only the overlap probes consult it —
// support scans keep using voxels, so the hull is a wall, never a floor.
let mobExtraSolid = null;
export function setMobExtraSolid(fn) { mobExtraSolid = fn; }

// Lane teardown shared by the servo releases: clears the lane and its
// blend state (blend is only ever read under a lane, so resetting it here
// is invisible everywhere else).
export function dropLane(mob) {
  mob.lane = null;
  if (mob.turn) { mob.turn.from = null; mob.turn.t = 0; mob.turn.anchor = null; mob.turn.pinch = false; }
}

export function aabbIntersectsSolid(px, py, pz, hw, h) {
  const x0 = Math.floor(px - hw), x1 = Math.floor(px + hw);
  const z0 = Math.floor(pz - hw), z1 = Math.floor(pz + hw);
  const y0 = Math.floor(py), y1 = Math.floor(py + h - 1e-4);
  for (let by = y0; by <= y1; by++)
    for (let bx = x0; bx <= x1; bx++)
      for (let bz = z0; bz <= z1; bz++) {
      if (bx + 1 <= px - hw || bx >= px + hw) continue;
      if (bz + 1 <= pz - hw || bz >= pz + hw) continue;
      if (by + 1 <= py || by >= py + h) continue;
      if (isSolidCell(bx, by, bz)) return true;
      if (mobExtraSolid && mobExtraSolid(bx, by, bz)) return true;
      }
  return false;
}

// A pose that is legal only under the lid graze: it intersects rock at
// full height but clears at the graze height — a drift ride pressed
// against a ceiling cell by construction. The straddle at a lid end
// (footprint still spanning the lid cell while the nose already reads
// the open column beyond it) is exactly this pose, and every surface
// based lid read misses it (the footprint scan finds the taller
// neighbouring segment). Fits keyed on this read the graze height for
// such a pose instead of refusing every stride out from under the lid.
export function lidGrazeLegalAt(px, py, pz, hw, h) {
  return aabbIntersectsSolid(px, py, pz, hw, h)
    && !aabbIntersectsSolid(px, py, pz, hw, liquidGrazeHeight(h));
}

// Worst body-vs-rock overlap depth (max intersection volume over the
// overlapped solid cells), or 0 for a free pose. Lets an already-touching
// floating hull hold or ease off a contact without ever deepening it.
// In-place spin sweep kernel: the body stands centred on (px, pz) at feet
// level py and turns — the frozen soak face/dwell/pivot owns the yaw alone.
// The body box is yaw-independent (one check); the nose/tail discs sweep a
// circle (sampled headings). `ignore` names one voxel cell skipped by every
// solid test (the handled block itself: the nose overlaps it by design when
// the mob faces it); omit its `y` to skip the whole column (a soaked dirt
// stack handled from its base block). Tail included: it stays out of the step probes (mobs
// turn, never reverse) but it sweeps in place. Vertical headroom reads the
// centre column like the step probes.
//
// The raw sweep ({bodyFree, headFree, free per heading}) lets callers rank
// stances instead of just vetoing them; `spinFacingClear` is the one-pose
// case (the dwell facing toward the block).
function sweepBoxHits(py, h, ign, cx, cz, r) {
  const x0 = Math.floor(cx - r), x1 = Math.floor(cx + r);
  const z0 = Math.floor(cz - r), z1 = Math.floor(cz + r);
  const y0 = Math.floor(py), y1 = Math.floor(py + h - 1e-4);
  for (let by = y0; by <= y1; by++)
    for (let bx = x0; bx <= x1; bx++)
      for (let bz = z0; bz <= z1; bz++) {
        if (bx + 1 <= cx - r || bx >= cx + r) continue;
        if (bz + 1 <= cz - r || bz >= cz + r) continue;
        if (by + 1 <= py || by >= py + h) continue;
        if (ign(bx, by, bz)) continue;
        if (isSolidCell(bx, by, bz)) return true;
        if (mobExtraSolid && mobExtraSolid(bx, by, bz)) return true;
      }
  return false;
}

export function spinSweep(px, py, pz, hw, h, nose, tail, ignore = null, samples = 12) {
  const ign = (bx, by, bz) => ignore != null && bx === ignore.x && bz === ignore.z && (ignore.y == null || by === ignore.y);
  const n = Math.max(4, samples | 0);
  const free = [];
  for (let i = 0; i < n; i++) {
    const yaw = (i * Math.PI * 2) / n;
    const sx = Math.sin(yaw), cz = Math.cos(yaw);
    let blocked = false;
    if (nose && (nose.along || nose.r)) {
      blocked = sweepBoxHits(py, h, ign, px + sx * (nose.along ?? 0), pz + cz * (nose.along ?? 0), nose.r ?? 0.2);
    }
    if (!blocked && tail && (tail.along || tail.r)) {
      blocked = sweepBoxHits(py, h, ign, px + sx * (tail.along ?? 0), pz + cz * (tail.along ?? 0), tail.r ?? 0.2);
    }
    free.push(!blocked);
  }
  return {
    bodyFree: !sweepBoxHits(py, h, ign, px, pz, hw),
    headFree: centerHeadroom(px, py, pz, h),
    free,
  };
}

// One-pose check along a single yaw (the dwell facing toward the block):
// body box plus nose and tail discs at that heading. Same ignore rule.
export function spinFacingClear(px, py, pz, hw, h, nose, tail, yaw, ignore = null) {
  const ign = (bx, by, bz) => ignore != null && bx === ignore.x && bz === ignore.z && (ignore.y == null || by === ignore.y);
  if (sweepBoxHits(py, h, ign, px, pz, hw)) return false;
  if (!centerHeadroom(px, py, pz, h)) return false;
  const sx = Math.sin(yaw), cz = Math.cos(yaw);
  if (nose && (nose.along || nose.r)) {
    if (sweepBoxHits(py, h, ign, px + sx * (nose.along ?? 0), pz + cz * (nose.along ?? 0), nose.r ?? 0.2)) return false;
  }
  if (tail && (tail.along || tail.r)) {
    if (sweepBoxHits(py, h, ign, px + sx * (tail.along ?? 0), pz + cz * (tail.along ?? 0), tail.r ?? 0.2)) return false;
  }
  return true;
}

export function bodyOverlapDepth(px, py, pz, hw, h) {
  const x0 = Math.floor(px - hw), x1 = Math.floor(px + hw);
  const z0 = Math.floor(pz - hw), z1 = Math.floor(pz + hw);
  const y0 = Math.floor(py), y1 = Math.floor(py + h - 1e-4);
  let worst = 0;
  for (let by = y0; by <= y1; by++)
    for (let bx = x0; bx <= x1; bx++)
      for (let bz = z0; bz <= z1; bz++) {
        const ox = Math.min(px + hw, bx + 1) - Math.max(px - hw, bx);
        if (ox <= 0) continue;
        const oz = Math.min(pz + hw, bz + 1) - Math.max(pz - hw, bz);
        if (oz <= 0) continue;
        const oy = Math.min(py + h, by + 1) - Math.max(py, by);
        if (oy <= 0) continue;
        if (isSolidCell(bx, by, bz)) worst = Math.max(worst, ox * oy * oz);
        else if (mobExtraSolid && mobExtraSolid(bx, by, bz)) worst = Math.max(worst, ox * oy * oz);
      }
  return worst;
}

// Nose box against the voxels, with the passing grace on the SIDE walls
// only. A wall in front of the nose blocks it exactly as before — the head
// must stop before it enters the wall ahead, dead ends included. A wall
// BESIDE the nose is a graze: the passing offset pushes the nose against
// the corridor wall the same way it pushes the shoulder, so it is
// tolerated up to `grace` deep. Without that, a legal passing pose reads
// as a dead end and the lane flips under it.
export function noseHitsSolid(px, py, pz, box, h, dx, dz, grace) {
  const x0 = Math.floor(px - box), x1 = Math.floor(px + box);
  const z0 = Math.floor(pz - box), z1 = Math.floor(pz + box);
  const y0 = Math.floor(py), y1 = Math.floor(py + h - 1e-4);
  for (let by = y0; by <= y1; by++)
    for (let bx = x0; bx <= x1; bx++)
      for (let bz = z0; bz <= z1; bz++) {
        const ox = Math.min(px + box, bx + 1) - Math.max(px - box, bx);
        if (ox <= 0) continue;
        const oz = Math.min(pz + box, bz + 1) - Math.max(pz - box, bz);
        if (oz <= 0) continue;
        if (by + 1 <= py || by >= py + h) continue;
        if (!isSolidCell(bx, by, bz)) continue;
        // Lateral offset of the cell from the nose's line: beside the nose
        // means a graze, in front of it means a block.
        const lat = Math.abs(-(bz + 0.5 - pz) * dx + (bx + 0.5 - px) * dz);
        if (lat > box) {
          if (Math.min(ox, oz) > grace) return true;
          continue;
        }
        return true;
      }
  return false;
}

// Destination headroom on the center column only: catches a wall standing
// on the lower ground ahead without overlapping the step being descended
// (a full body box at the lower level always would, rejecting all drops).
export function centerHeadroom(px, feetY, pz, h) {
  const bx = Math.floor(px), bz = Math.floor(pz);
  for (let by = Math.floor(feetY); by <= Math.floor(feetY + h - 1e-4); by++) {
    if (isSolidCell(bx, by, bz)) return false;
  }
  return true;
}

export function hasSupport(px, py, pz, hw) {
  // Touch rule: support counts only when a solid top touches the feet.
  // Reading a single layer below would report support while hovering up
  // to a full block above it (floor(py) - 1 is still the ground block),
  // freezing falls mid-air and poisoning every later drop read.
  // Footprint rule (any touching column holds): the mob walks clear of
  // a descent lip while still held, then falls it with gravity instead
  // of dropping straight onto the step's flank.
  // Vertical datum (see ARCHITECTURE.md): bounded dims stop at the y = 0
  // floor; infinite dims scan SUPPORT_SCAN below the feet, so platforms
  // under y = 0 hold exactly like ground-level ones.
  const x0 = Math.floor(px - hw), x1 = Math.floor(px + hw);
  const z0 = Math.floor(pz - hw), z1 = Math.floor(pz + hw);
  const top = Math.floor(py + 1e-3);
  const stop = dimInfinite() ? top - SUPPORT_SCAN : 0;
  for (let bx = x0; bx <= x1; bx++)
    for (let bz = z0; bz <= z1; bz++) {
      if (bx + 1 <= px - hw || bx >= px + hw) continue;
      if (bz + 1 <= pz - hw || bz >= pz + hw) continue;
      for (let by = top; by >= stop; by--) {
        if (isSolidCell(bx, by, bz)) {
          if (by + 1 >= py - 1e-3) return true;
          break;
        }
      }
    }
  return false;
}

// Highest liquid surface overlapping the body, or null when dry.
export function liquidSurface(px, py, pz, hw, h) {
  let top = null;
  const x0 = Math.floor(px - hw), x1 = Math.floor(px + hw);
  const z0 = Math.floor(pz - hw), z1 = Math.floor(pz + hw);
  const y0 = Math.floor(py), y1 = Math.floor(py + h);
  for (let by = y0; by <= y1; by++)
    for (let bx = x0; bx <= x1; bx++)
      for (let bz = z0; bz <= z1; bz++)
        if (isLiquid(getBlock(bx, by, bz))) top = top == null ? by + 1 : Math.max(top, by + 1);
  return top;
}

// The one support read for a whole mob tick: floating implies supported
// (buoyancy is support), and floating locomotion is gated by the float
// capability while vertical buoyancy stays universal. Under the
// liquid-column regime the floating flag reads tail-inclusive (any of
// the core/hw/tail discs wet, via bodyClearOfLiquid): the core-box read
// would go dry while the rear still drags the surface, dropping the mob
// mid-exit — the regime only releases once the whole rear is free, so
// buoyancy must hold that long. Pools keep the exact core-box read.
// Every consumer (entry, rails, crossings, drives, vertical plane)
// reads this one result instead of re-deriving its own wet/dry line.
export function resolveSupport(mob) {
  const surface = liquidSurface(mob.pos.x, mob.pos.y, mob.pos.z, mob.hw, mob.h);
  const floating = surface != null || (mob.liquid != null && !bodyClearOfLiquid(mob));
  const supported = floating || hasSupport(mob.pos.x, mob.pos.y, mob.pos.z, mob.hw);
  return { surface, floating, supported, floatDrive: floating && mobCanFloat(mob) };
}

// Highest liquid surface top under a footprint, scanning down from topY.
// Unlike liquidSurface (which only reads liquid overlapping the body),
// this finds the surface a move would float on, including water beside or
// just below the current feet level.
export function waterSurfaceTopAt(px, pz, hw, topY, depth = 8) {
  let top = null;
  const x0 = Math.floor(px - hw), x1 = Math.floor(px + hw);
  const z0 = Math.floor(pz - hw), z1 = Math.floor(pz + hw);
  const start = Math.floor(topY);
  for (let by = start; by > start - depth; by--)
    for (let bx = x0; bx <= x1; bx++)
      for (let bz = z0; bz <= z1; bz++) {
        if (bx + 1 <= px - hw || bx >= px + hw) continue;
        if (bz + 1 <= pz - hw || bz >= pz + hw) continue;
        if (isLiquid(getBlock(bx, by, bz))) top = top == null ? by + 1 : Math.max(top, by + 1);
      }
  return top;
}

// True liquid surface above a footprint: scans upward from the feet through
// the continuous liquid column to its top (tall Nether lava columns
// included). Unlike liquidSurface (body overlap only) or waterSurfaceTopAt
// (downward scan from a guess), this is the surface the shared buoyancy law
// rises toward — the same surface the player reads through colLiqTop.
export function trueLiquidSurfaceTopAt(px, pz, hw, py, maxScan = 96) {
  const x0 = Math.floor(px - hw), x1 = Math.floor(px + hw);
  const z0 = Math.floor(pz - hw), z1 = Math.floor(pz + hw);
  const layerWet = (by) => {
    for (let bx = x0; bx <= x1; bx++)
      for (let bz = z0; bz <= z1; bz++) {
        if (bx + 1 <= px - hw || bx >= px + hw) continue;
        if (bz + 1 <= pz - hw || bz >= pz + hw) continue;
        if (isLiquid(getBlock(bx, by, bz))) return true;
      }
    return false;
  };
  const start = Math.floor(py);
  if (!layerWet(start)) return null;
  let top = start + 1;
  for (let by = start + 1; by <= start + maxScan; by++) {
    if (!layerWet(by)) break;
    top = by + 1;
  }
  return top;
}

// Floating locomotion is active when the body overlaps liquid and the mob
// has the float capability. Callers may pass the precomputed floating
// state; otherwise it is read from the current pose.
export function mobFloatDrive(mob, floating = null) {
  const wet = floating ?? (liquidSurface(mob.pos.x, mob.pos.y, mob.pos.z, mob.hw, mob.h) != null);
  return wet && mobCanFloat(mob);
}

// Commit datum (normative): a floating mob decides as if walking at the
// middle of its float cell. Dry stance cell L = feet cell, float stance
// cell C = water cell (surface S - 1), mid = cell + 0.5. Deltas measure
// mid-to-mid: dry target g gives dy = g - L, wet target S2 gives
// dy = S2 - S afloat (S2 - L - 1 from dry). Step down -maxDrop <= dy < 0,
// flat dy == 0, step up 0 < dy <= effStepUp. Floating grants virtual
// stepUp 1 (the hop executes it); walkers keep their registry stepUp.
export function commitStanceCellY(mob) {
  if (mobFloatDrive(mob)) {
    const s = liquidSurface(mob.pos.x, mob.pos.y, mob.pos.z, mob.hw, mob.h);
    if (s != null) return s - 1;
  }
  return Math.floor(mob.pos.y + 1e-3);
}
// Wet step window (normative, global): liquid entry/exit steps cap at
// 1 for EVERY mob — banks only, never a wet multi-hop, whatever the
// kind's dry window. The per-kind custom stepUp/drop is dry-only;
// wet reads go through these two helpers and nothing else (no spec
// field, no per-mob override — one rule, one owner).
export function wetStepUpOf(mob) {
  return WET_STEP;
}
export function wetDropOf(mob) {
  return WET_STEP;
}
export function effStepUp(mob) {
  // Afloat the global wet window decides; dry walkers keep their
  // registry stepUp.
  if (mobFloatDrive(mob)) return wetStepUpOf(mob);
  return mob.stepUp ?? 0;
}
// Scan depth for a windowed ground read spanning `up` above and
// `maxDrop` below the stance cell (one rule, floor of 8): the window
// ceiling-to-floor distance plus the historical fallback headroom.
export function stepWindowDepth(up, maxDrop) {
  return Math.max(8, up + maxDrop + 2);
}
// Every fitting dry surface in the window, datum-first then by distance
// (+1, −1, +2, −2, …) — the candidate list behind supportCellAt (which
// reads the first: the datum surface is the continuous stance) and the
// planner's multi-surface edges (a floating block over a datum-fitting
// floor is a second stance in the same column: the goal on its top is
// only reachable through the higher surface's edge).
export function drySurfacesList(mob, x, z, fromCell, up, downWin) {
  const bx = Math.floor(x), bz = Math.floor(z);
  const fits = (g) => {
    if (!isSolidCell(bx, g - 1, bz) || isSolidCell(bx, g, bz)) return false;
    // A higher dry surface reached THROUGH a liquid layer (a flooded
    // tunnel cell under its roof) is not a dry stance: the wet volume
    // owns that cell, and shadowing it with the roof would make the
    // flooded interior unreachable in the graph.
    for (let cy = Math.min(fromCell, g); cy < Math.max(fromCell, g); cy++) {
      if (isLiquid(getBlock(bx, cy, bz))) return false;
    }
    return !isLiquid(getBlock(bx, g, bz))
      && liquidSurface(x, g + 0.01, z, mob.hw, mob.h) == null
      // Liquid immediately above the head: the wet volume owns this
      // cell (a body-sized air pocket under a slab is a wet stance,
      // not a dry one — the dry read would shadow the wet edge and
      // strand wet goals in the slab).
      && !isLiquid(getBlock(bx, Math.floor(g + mob.h) + 1, bz))
      && !aabbIntersectsSolid(x, g + 0.01, z, mob.hw, mob.h)
      && centerHeadroom(x, g + 0.01, z, mob.h);
  };
  const out = [];
  if (fits(fromCell)) out.push(fromCell);
  const maxDy = Math.max(Math.ceil(up - 1e-3), Math.ceil(downWin - 1e-3));
  for (let d = 1; d <= maxDy; d++) {
    if (d <= up + 1e-3 && fits(fromCell + d)) out.push(fromCell + d);
    if (d <= downWin + 1e-3 && fits(fromCell - d)) out.push(fromCell - d);
  }
  return out;
}
// Memoized sameLevelStanceAt for the hop validators: the gate reads
// below consult it per descriptor attempt (ladder x profile tries),
// and the answer depends only on the cells + body dims — stamped by
// worldRevision like the ground cache.
const isoCache = new Map();
let isoCacheRev = -1;
function sameLevelStanceCached(mob, cx, cz, g, exX = null, exZ = null) {
  if (worldRevision !== isoCacheRev) { isoCacheRev = worldRevision; isoCache.clear(); }
  const key = `${mob.dim}|${mob.hw},${mob.h},${mob.stepUp},${mob.maxDrop}|${cx},${cz},${g},${exX},${exZ}`;
  let v = isoCache.get(key);
  if (v === undefined) { v = sameLevelStanceAt(mob, cx, cz, g, exX, exZ); isoCache.set(key, v); }
  return v;
}
export function supportSurfacesAt(mob, x, z, fromCell, upMax = null, downMax = null) {
  const maxDrop = mob.maxDrop ?? 1, up = upMax ?? effStepUp(mob);
  const downWin = downMax ?? (mobFloatDrive(mob) ? wetDropOf(mob) : maxDrop);
  return drySurfacesList(mob, x, z, fromCell, up, downWin);
}

// The one isolation read behind every "isolated top" rule (the planner's
// extra-surface edges in moves.js, the step scan's isolated extra
// surfaces and pad tread in stairs.js): does any neighbour column hold
// a fitting dry stance at exactly level g (the excluded cell aside)?
// A surface with such a neighbour continues sideways — it is a tread
// of a run, reached by walking, never by a direct hop onto it.
export function sameLevelStanceAt(mob, cx, cz, g, exX = null, exZ = null) {
  for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1]]) {
    const nx = cx + dx, nz = cz + dz;
    if (nx === exX && nz === exZ) continue;
    if (supportSurfacesAt(mob, nx + 0.5, nz + 0.5, g, 0, 0).includes(g)) return true;
  }
  return false;
}

// Stance support at (x, z) measured from an explicit stance cell: dry
// ground within [-maxDrop, +up] with fit + headroom, or a float surface in
// the same mid-to-mid window ridden at the float level. One rule wet or dry:
// a bank top at the surface reads as step up +1, sunken water as step
// down -1, a rise entry as flat. Tall water above the window is not
// support (the volume rule still reads it traversable).
// up defaults to the datum step-up (virtual +1 afloat); lateral wall reads
// pass up = 0 so a bank stays a wall face to parade while staying steppable
// for commits.
export function supportCellAt(mob, x, z, fromCell, upMax = null, downMax = null) {
  const maxDrop = mob.maxDrop ?? 1, up = upMax ?? effStepUp(mob);
  // Drop window: an explicit downMax (planner wet edges) wins; a mob
  // afloat right now decides from its wet stance, so the shore drop
  // caps at the wet window; dry walkers keep maxDrop (the dry window).
  const downWin = downMax ?? (mobFloatDrive(mob) ? wetDropOf(mob) : maxDrop);
  // Datum surface first: a fitting dry stance exactly at fromCell is
  // the continuous one — a higher surface inside the window (a tunnel
  // roof, a stacked plate overhead) must never shadow the floor the
  // mob would actually walk on at this level. Beyond the datum, the
  // surfaces inside the window are tried by distance from it (+1, −1,
  // +2, −2, …): a stair tread under its ceiling slab is dy+1, the slab
  // top dy+3 — the tread is the stance, the slab top only when nothing
  // nearer fits. A dry stance is a dry body: liquid overlapping the
  // body over a dry feet cell (a thin layer over a bed pocket) reads
  // floating in execution, so those candidates never shadow the wet
  // volume branch below.
  const surfaces = drySurfacesList(mob, x, z, fromCell, up, downWin);
  if (surfaces.length) return { cell: surfaces[0], y: surfaces[0] + 0.01, dry: true };
  if (!mobCanFloat(mob)) return null;
  const topY = fromCell + 1 + up;
  const s2 = waterSurfaceTopAt(x, z, mob.hw, topY, maxDrop + up + 4);
  if (s2 == null) return null;
  // Wet window runs one deeper than dry: a surface one below the feet rides
  // mid-to-mid at dy = -2 (the float cell sits a full cell below the dry
  // tread), so step down onto water one below needs dy >= -(wetDrop + 1).
  // Rise entries read flat (dy = 0 from dry, +1 afloat) like before. Both
  // bounds cap at the wet window (entry is a liquid move even from dry:
  // a walker enters/descends water only within 1, never its dry window).
  const dy = s2 - fromCell - 1;
  const wUp = Math.min(up, wetStepUpOf(mob)), wDown = Math.min(downWin, wetDropOf(mob));
  if (dy < -wDown - 1 - 1e-3 || dy > wUp + 1e-3) return null;
  // The ride is the drift-aware level the executor actually rides
  // (liquidRideLevelFor: natural float level, else the highest lower
  // pose fitting under a lid at graze height) — reading only the
  // natural level here refused every lidded stance whose drift fits.
  const ride = liquidRideLevelFor(mob, x, z, s2);
  if (!ride) return null;
  if (!liquidBodyFitsAt(x, ride.y, z, mob.hw, mob.h)) return null;
  if (!centerHeadroom(x, ride.y, z, liquidGrazeHeight(mob.h))) return null;
  // Lidded stamp: a ride below the natural float level is a lid drift
  // (the same read moves.js rideLidded stamps on volume stances).
  return { cell: s2 - 1, y: ride.y, wet: true, surface: s2, lidded: ride.y < floatTargetY(s2, mob.h) - 1e-3 };
}
export function datumSupportAt(mob, x, z, upMax = null) {
  return supportCellAt(mob, x, z, commitStanceCellY(mob), upMax);
}
// Dry bank top exactly at feetLv: standable dry ground (no liquid under
// the feet), body fit, headroom clear. The shore read behind pool exits:
// a floater's mouth row reads wet at its float cell while the far side
// already stands a bank top one above — dry ground only, never water, so
// staircases and open shores never match through it.
export function levelBankAt(mob, bx, bz, feetLv) {
  const x = bx + 0.5, z = bz + 0.5;
  const g = windowGroundAt(mob, x, z, feetLv);
  if (g == null || Math.abs(g - feetLv) > 1e-3) return false;
  if (isLiquid(getBlock(bx, Math.floor(feetLv), bz))) return false;
  if (aabbIntersectsSolid(x, feetLv + 0.01, z, mob.hw, mob.h)) return false;
  if (!centerHeadroom(x, feetLv + 0.01, z, mob.h)) return false;
  return true;
}
// A whole cell walkable by a body standing at feet level feetLv (integer
// stance cell): standable exactly there (support cell == feetLv, wet or
// dry), laterally passable (no solid overlap over the body column,
// headroom clear) — or plain water volume with fit at feetLv (tall water
// threads like dry geometry; the rise owns the height). Feeds the
// level-aware mouth scan: every pattern row reads at the candidate floor.
export function levelFreeAt(mob, bx, bz, feetLv) {
  const x = bx + 0.5, z = bz + 0.5;
  if (supportCellAt(mob, x, z, feetLv)?.cell === feetLv) {
    for (let by = feetLv; by <= Math.floor(feetLv + mob.h - 1e-4); by++) {
      if (isSolidCell(bx, by, bz)) return false;
    }
    return centerHeadroom(x, feetLv, z, mob.h);
  }
  if (mobCanFloat(mob) && isLiquid(getBlock(bx, feetLv, bz))
    && !aabbIntersectsSolid(x, feetLv, z, mob.hw, mob.h)
    && centerHeadroom(x, feetLv, z, mob.h)) return true;
  return false;
}
// Solid-only wall test over the body column standing at feetLv (no
// liquid/ground clauses): feeds the level-aware mouth scan, so flanks read
// at the candidate floor and bank doors (+1, deck plus wall) count while
// open shores and lone stones never do. Dry scans keep the mob-level read.
export function levelSolidAt(mob, bx, bz, feetLv) {
  for (let by = feetLv; by <= Math.floor(feetLv + mob.h - 1e-4); by++) {
    if (isSolidCell(bx, by, bz)) return true;
  }
  return false;
}
// Datum cell at (x, z): the stance cell the commit would stand on there,
// or null when neither dry ground nor float surface holds in the window.
export function datumCellAt(mob, x, z) {
  return datumSupportAt(mob, x, z)?.cell ?? null;
}

// Datum-flat pose: every column under the whole footprint (`hw` box, the
// same zero-overlap column skip as hasSupport) stands at the datum —
// dry ground exactly at the datum (wet poses exempt wholesale, below).
// This is the ONE level rule for ordinary (ground) travel: a mob
// whose footprint is datum-flat never has legs over a drop or against a
// riser, so it turns before the lip instead of straddling it. Level-
// owning commits (arbiter.js commitOwnsLevel) never consult it.
export function datumFlatAt(mob, x, z, lvl = null) {
  const datum = lvl ?? commitStanceCellY(mob);
  // Wet poses are exempt as a whole (the legacy lock's rule): a flush
  // pool reads one float cell below the dry datum mid-to-mid, and the
  // base gate's float validation owns every wet step — the datum gate
  // only ever polices dry level changes. The wet read is the datum wet
  // window itself (supportCellAt: a surface at most one below the datum
  // rides datum −1 mid-to-mid): a pool one below the bank exempts the
  // same as a flush one, a surface two below stays a dry level change.
  const wetSurf = waterSurfaceTopAt(x, z, mob.hw, datum + 1);
  if (wetSurf != null && wetSurf >= datum - 1 - SWIM_LEVEL_EPS) return true;
  const x0 = Math.floor(x - mob.hw), x1 = Math.floor(x + mob.hw);
  const z0 = Math.floor(z - mob.hw), z1 = Math.floor(z + mob.hw);
  for (let bx = x0; bx <= x1; bx++) {
    if (bx + 1 <= x - mob.hw || bx >= x + mob.hw) continue;
    for (let bz = z0; bz <= z1; bz++) {
      if (bz + 1 <= z - mob.hw || bz >= z + mob.hw) continue;
      const g = windowGroundAt(mob, bx + 0.5, bz + 0.5, datum);
      if (g == null || Math.abs(g - datum) > 1e-3) return false;
    }
  }
  return true;
}

// Ground gate for ordinary drives (separating-aware, like peerStepOk):
// wraps a step predicate so a pose is legal only while the footprint
// stays datum-flat. When the CURRENT pose is already off-datum (a
// straddle from a spawn, a separation push, or standing on a muret
// top), the gate passes everything the base predicate allows — walking
// out of the straddle, down or back, is always legal, so the mob either
// finishes the descent or retreats fluidly instead of freezing with
// its legs in the void. `onRefuse` fires when the base predicate would
// have allowed a step the datum clause refuses (the caller aborts the
// commit the same tick — a lip refusal is a decision, never a stall).
export function groundStepOk(mob, stepOk, onRefuse = null) {
  const lvl = commitStanceCellY(mob);
  if (!datumFlatAt(mob, mob.pos.x, mob.pos.z, lvl)) return stepOk;
  return (nx, nz) => {
    if (!stepOk(nx, nz)) return false;
    if (!datumFlatAt(mob, nx, nz, lvl)) { onRefuse?.(); return false; }
    return true;
  };
}

// Tolerance when comparing a liquid surface against ground level: feet and
// surfaces are integer tops, this only absorbs float dust — never a drop.
export const SWIM_LEVEL_EPS = 0.05;

// Expected floating feet level over a cell, or null when there is no
// swimmable surface there. One rule everywhere: the surface must sit at the
// reference level or at most a block above it — never below. No floor is
// ever read: buoyancy is the support, for every liquid alike.
export function floatLevelAt(mob, x, z, refY) {
  const surface = waterSurfaceTopAt(x, z, mob.hw, refY + mob.h + 1);
  if (surface == null) return null;
  if (surface < refY - SWIM_LEVEL_EPS || surface > refY + 1 + SWIM_LEVEL_EPS) return null;
  return { surface, y: floatTargetY(surface, mob.h) };
}

// Exact shore-height tolerance for floating exits: the shore top may touch
// the water surface level, but never stand above it.
export const SHORE_EXIT_EPS = 1e-3;

// Peak clearance above the highest rim on the arc (m): the arc must carry
// the feet past the obstacle with room to spare. Scales lightly with body
// height so tall mobs read as clearing, never grazing — the arc validator
// below owns the exact fit. A leap is a burst, not a cruise: the duration
// is solved from the required launch velocity, so longer or higher exits
// leap faster, never moon-jump.
function hopClearance(mob) {
  return 0.25 + (mob.h ?? 1) * 0.1;
}

// Generalized step-up hop: the ballistic executor behind every +1 (bank
// +0.5 out of water, stair +1 dry, future +2/+3 jumpers). The first solid
// column ahead within the step window decides: above it is a wall, never
// an exit — the scan ends instead of looking past it. Dry takeoffs hop
// from the feet, floating takeoffs from the water (top at most at the
// surface — a higher rim is a wall). The arc is solved for a clearance
// peak above the highest rim on the way (mob-height adjusted), landing
// exactly on the target top; a pressed start re-poses (the dock) or
// refuses (the planner ghost) — never a delayed-horizontal arc.
// Returns a hop descriptor or null. opts.targetY (the dock's slot level)
// prefers that exact surface in the window over the nearest-to-feet read:
// a floating block over a datum-fitting floor otherwise reads as the floor
// underneath and the dock hops under its own goal.
// Signed distance along (ux, uz) from point (px, pz) to the entry plane
// of cell (cx, cz): positive ahead of the cell, negative once inside
// its footprint (distance past the entry face). The canonical takeoff
// measure for climb hops: the body's FRONT point against this plane
// is angle-independent (perpendicular and diagonal arrivals install
// at the same front distance, so the straddle — and the pitch that
// rides it — lands at the same hop fraction), unlike centre-to-slot
// distance, whose plane crossing shifts with the approach angle.
export function distToCellEntry(px, pz, ux, uz, cx, cz) {
  let t0 = -Infinity, t1 = Infinity;
  if (Math.abs(ux) < 1e-9) {
    if (px < cx || px > cx + 1) return Infinity;
  } else {
    let a = (cx - px) / ux, b = (cx + 1 - px) / ux;
    if (a > b) { const t = a; a = b; b = t; }
    t0 = Math.max(t0, a); t1 = Math.min(t1, b);
  }
  if (Math.abs(uz) < 1e-9) {
    if (pz < cz || pz > cz + 1) return Infinity;
  } else {
    let a = (cz - pz) / uz, b = (cz + 1 - pz) / uz;
    if (a > b) { const t = a; a = b; b = t; }
    t0 = Math.max(t0, a); t1 = Math.min(t1, b);
  }
  return t0 <= t1 ? t0 : Infinity;
}

// Canonical front-to-plane window for dy>=2 climb takeoffs (metres):
// any descriptor installs only once the front point is within this
// distance of the landing cell's entry plane (negative = already
// past it, the pressed dock). Farther out the mob walks closer first
// — the same window perpendicular and diagonal, so the wall-climb
// animation starts at the same hop fraction in both, and the takeoff
// happens at the wall, not a cell out.
const CLIMB_FRONT_WINDOW = 0.10;

// The body's front reach (nose along + radius, hw fallback) and the
// front point's signed distance to a cell's entry plane along (ux,uz):
// the one front measure every climb read shares (the generator's
// canonical window, the rigid gate's pressed test, the mover dock's
// pressed/back-off tests) — positive ahead of the plane, negative
// once inside the cell footprint.
export function frontReachOf(mob) {
  return (mob.nose?.along ?? mob.hw) + (mob.nose?.r ?? mob.hw);
}
export function frontPointDist(mob, x, z, ux, uz, cx, cz) {
  const fa = frontReachOf(mob);
  return distToCellEntry(x + ux * fa, z + uz * fa, ux, uz, cx, cz);
}
// A front point this far past the entry plane reads pressed (the
// dock's back-off trigger; inside the graze the lip pose is normal).
export const PRESSED_FRONT_EPS = 0.03;

// Does the shore validator accept a hop toward (dx,dz) from cell (cx,cz)'s
// canonical takeoff pose — centred in the cell, front inside the climb
// window at the cell's dir-side edge? The live pose refuses far poses
// by construction (the front-window canonicalization), so executability
// of a plan/commit move from a cell is judged at the pose the dock
// would actually take off from, never at wherever the body happens to
// stand mid-crossing. Pure read (ghost pose).
// opts.targetY: judge the hop onto that exact surface (the planner's
// extra-surface edge, the roam scan's found tread) — a validating hop
// onto any other surface (an intermediate tread under the goal) does
// not make the edge executable. opts.fromY/fromX/fromZ: the takeoff
// cell's stance level/line when the caller plans from a node the mob
// does not currently stand on (planner expansion).
export function shoreHopFromCell(mob, dx, dz, cx, cz, opts = {}) {
  const len = Math.hypot(dx, dz) || 1;
  const ux = dx / len, uz = dz / len;
  const fa = frontReachOf(mob);
  // Canonical pose: the body's actual line clamped into the cell
  // (a diagonal approach hugs its corner — a centred ghost there
  // stands in the flank wall), shifted along the ray until the front
  // point sits just outside the adjacent landing cell's entry plane
  // (the dock's own window, measured the dock's own way).
  const clampIn = (v, c) => Math.min(c + 0.85, Math.max(c + 0.15, v));
  let gx = clampIn(opts.fromX ?? mob.pos.x, cx), gz = clampIn(opts.fromZ ?? mob.pos.z, cz);
  const lx = cx + Math.round(ux), lz = cz + Math.round(uz);
  const t0 = distToCellEntry(gx + ux * fa, gz + uz * fa, ux, uz, lx, lz);
  if (Number.isFinite(t0)) {
    const d = t0 - 0.05;
    gx += ux * d; gz += uz * d;
  }
  const yaw = Math.atan2(ux, uz);
  const ghost = { ...mob, pos: { x: gx, y: opts.fromY ?? mob.pos.y, z: gz }, yaw, yawTarget: yaw };
  // The canonical pose must be a pose a body can stand in: the
  // front-window shift can push a long-snouted body back into the
  // wall behind the takeoff cell (a 1-cell trench cell is shallower
  // than the snout reach) — such a pose is unreachable, and the
  // baseline-relative centre rule must not legitimise it.
  if (aabbIntersectsSolid(gx, ghost.pos.y, gz, Math.max(0.05, mob.hw - HOP_GRAZE), mob.h)) return false;
  const hop = shoreExitTarget(ghost, ux, uz, opts.targetY != null ? { targetY: opts.targetY } : {});
  if (!hop) return false;
  return opts.targetY == null || Math.floor(hop.toY) === opts.targetY;
}

export function shoreExitTarget(mob, dx, dz, opts = {}) {
  const targetY = opts.targetY ?? null;
  const len = Math.hypot(dx, dz) || 1;
  const nx = dx / len, nz = dz / len;
  const afloat = mobFloatDrive(mob);
  const surface = afloat
    ? liquidSurface(mob.pos.x, mob.pos.y, mob.pos.z, mob.hw, mob.h)
      ?? waterSurfaceTopAt(mob.pos.x, mob.pos.z, mob.hw, mob.pos.y + mob.h + 1)
    : null;
  if (afloat && surface == null) return null;
  const feetY = mob.pos.y;
  const maxDrop = mob.maxDrop ?? 1, up = mob.stepUp ?? 0;
  // Window ceiling, datum mid-to-mid: a floater decides from its float
  // cell (surface − 1) with the floating virtual step-up, so the rim may
  // stand up to `surface − 1 + effStepUp` — the surface itself for a
  // plain swimmer, higher for a jumper (float on top + jump). A rim
  // above that ceiling is a wall; a walker reads feet + stepUp.
  const effUp = effStepUp(mob);
  const hi = afloat ? surface - 1 + effUp + SHORE_EXIT_EPS : feetY + up;
  const lo = feetY - (afloat ? wetDropOf(mob) : maxDrop);
  // Walking surface in the step window: the solid top NEAREST the feet
  // inside [lo, hi]. Stacked plates (a chain spiral stamps the same
  // column every turn) put future treads overhead in the column — the
  // highest top in a wide window aliases them (the hop would aim
  // through the tread below at the restamp above); the nearest top is
  // the surface the body actually steps onto. A solid wall through
  // the window still reads its in-window top here (it is the only
  // surface) and the arc clearance below refuses the crossing instead.
  // Rim reads (rim=true) keep the obstacle semantics — but only a WALL
  // is a rim: a surface with air under it (a lintel over a door, a
  // ceiling slab over a tread) is passed UNDER, and the arc clearance
  // sampling owns that collision. A wall is solid contiguously from
  // the window floor to its top.
  const windowTop = (cx, cz, rim = false) => {
    let best = null, bestKey = null;
    for (let g = Math.ceil(lo - 1e-3); g <= Math.floor(hi + 1e-3); g++) {
      if (!isSolidCell(cx, g - 1, cz) || isSolidCell(cx, g, cz)) continue;
      if (rim) {
        let wall = true;
        for (let by = dimInfinite() ? Math.floor(lo) : Math.max(0, Math.floor(lo)); by < g; by++) {
          if (!isSolidCell(cx, by, cz)) { wall = false; break; }
        }
        if (wall) best = g;
        continue;
      }
      // Rank: an explicit target level first, then nearest to it, then
      // nearest the feet (ties keep the higher surface, loop order).
      const key = targetY != null
        ? [g === targetY ? 0 : 1, Math.abs(g - targetY), Math.abs(g - feetY)]
        : [Math.abs(g - feetY)];
      const better = bestKey == null
        || key[0] < bestKey[0]
        || (key[0] === bestKey[0] && (key.length < 2 || key[1] < bestKey[1]
          || (key[1] === bestKey[1] && key[2] <= bestKey[2])));
      if (better) { best = g; bestKey = key; }
    }
    return best;
  };
  for (let t = mob.hw + 0.05; t <= mob.hw + 1.5; t += 0.15) {
    const px = mob.pos.x + nx * t, pz = mob.pos.z + nz * t;
    const top = windowTop(Math.floor(px), Math.floor(pz));
    if (top == null) continue;
    if (top < lo - 1e-3) continue;
    // Two named target modes: `targetY` alone is a bias (windowTop's
    // scoring — nav installs keep it: stacked-plate rays legitimately
    // validate intermediate candidates); `exactTarget` makes it a
    // filter (the dock owns a slot: only candidates landing at that
    // level validate, so a ray crossing a taller wall top first never
    // returns that wall's hop for the dock to reject forever — the
    // yellow diagonal grind: install, reject, stall, abandon — and
    // the scan keeps walking to the slot-level column beyond).
    if (opts.exactTarget && targetY != null && top !== targetY) continue;
    const tx = Math.floor(px) + 0.5, tz = Math.floor(pz) + 0.5, ty = top + 0.01;
    // A hop must change cells: hopping onto the stance cell's own centre
    // walks in place (the old 1 s re-arm cool used to mask it by forcing
    // a walk between attempts — now the scan skips it outright, so the
    // first dock attempt already threads the wall top instead of
    // stuttering on the spot).
    if (Math.floor(tx) === Math.floor(mob.pos.x) && Math.floor(tz) === Math.floor(mob.pos.z)) continue;
    // Hop target: the cell centre, exact — or, when the centre fails, the
    // lip-scramble fallback below (climbs only: flat hops walk, they are
    // never hopped). A floater may land on a submerged tread (liquid
    // cell sitting on the ground top): the hop carries it over the
    // riser its draft could never cross, buoyancy owns the rise after.
    const wetLanding = afloat && isLiquid(getBlock(Math.floor(px), top, Math.floor(pz)));
    // A wet landing only buys height — a riser the draft cannot cross,
    // with buoyancy owning the rise after touchdown. A submerged tread
    // at or below the float feet is already under the ride: hopping down
    // onto it gains nothing (and pops the body up to the arc peak first).
    if (wetLanding && top <= feetY + 1e-3) continue;
    let hx = tx, hz = tz;
    if (!landingFitsAt(mob, tx, ty, tz, 0, wetLanding)) {
      if (!(top > feetY + 1e-3)) continue;
      // A 1-deep tread never fits a centred landing (the snout reaches
      // past the next riser), but the tread's mob-side lip does: feet
      // just inside, body in rear overhang over the lower tread, snout
      // grazing the riser within the per-body lip allowance (arc graze,
      // or just enough for that snout to clear a 1-deep tread — pigs read
      // exactly the old allowance, longer snouts the extra they need).
      // Feet still touch the tread, so support, stance, chain and dock
      // all follow with no other change. Never into living foliage,
      // which the shove cannot free a mob from.
      const ex = Math.floor(px), ez = Math.floor(pz);
      const qx = Math.min(Math.max(mob.pos.x, ex + 0.01), ex + 0.99);
      const qz = Math.min(Math.max(mob.pos.z, ez + 0.01), ez + 0.99);
      // The mob-side lip is only the first candidate: under a ceiling
      // over the takeoff tread (a 1-high tunnel flight) the lip's rear
      // overhang sits inside that ceiling slab while the centre's nose
      // sits inside the next riser — the fitting window lies between.
      // Sweep lip -> centre for the first pose that fits.
      let lipOk = false;
      if (qx !== tx || qz !== tz) {
        for (let sIdx = 0; sIdx <= 12 && !lipOk; sIdx++) {
          const f = sIdx / 12;
          const cxp = qx + (tx - qx) * f, czp = qz + (tz - qz) * f;
          if (!noseTouchesFoliage(mob, cxp, ty, czp)
            && landingFitsAt(mob, cxp, ty, czp, lipGraze(mob), wetLanding)) {
            hx = cxp; hz = czp; lipOk = true;
          }
        }
      }
      if (!lipOk) continue;
    }
    // Perch rule: a landing with no dry way on is refused by default
    // (a dock hop onto a roof edge strands the tread-to-tread climb);
    // open-water exits admit it explicitly (`requireWayOn: false` —
    // solo-block shore parity with the planner graph, float rig).
    // The liquid-column regime always passes true.
    if (opts.requireWayOn !== false && !landingHasWayOn(mob, hx, ty, hz)) continue;
    // Highest rim on the way out: the arc must peak past it with clearance.
    // Windowed like the surface read above — an overhead plate in the
    // takeoff column is not a rim the arc must clear.
    let rim = top;
    for (const s of [0.25, 0.5, 0.75]) {
      const qx = mob.pos.x + (hx - mob.pos.x) * s, qz = mob.pos.z + (hz - mob.pos.z) * s;
      const qt = windowTop(Math.floor(qx), Math.floor(qz), true);
      if (qt != null && qt > rim) rim = qt;
    }
    // Ballistic solve for a clearance peak above the rim (mob-height
    // adjusted), landing exactly on the target: duration follows from the
    // required launch velocity, so +1 stairs arc higher and longer than a
    // +0.5 bank without ever moon-jumping.
    const dist = Math.hypot(hx - mob.pos.x, hz - mob.pos.z);
    const dy = ty - feetY;
    // Canonical front window for dy>=2 dry climbs (CLIMB_FRONT_WINDOW
    // above): any descriptor that validates while the front point is
    // still farther than the window from the landing cell's entry
    // plane is refused — the drive walks closer and the same
    // descriptor revalidates inside the window. One takeoff window
    // for every descriptor kind and approach angle, so the straddle
    // (and the pitch riding it) lands at the same hop fraction
    // perpendicular or diagonal. Descriptor order is flat ladder →
    // profile: the exact ballistic arc owns every climb it flies
    // clean (horizontal from tick 0, smallest validated clearance),
    // and the sliced profile exists only for the pockets no rigid
    // arc can thread (lidded landings, 1-high niches).
    const climbUx = dist > 1e-3 ? (hx - mob.pos.x) / dist : 0;
    const climbUz = dist > 1e-3 ? (hz - mob.pos.z) / dist : 0;
    const climbFront = frontReachOf(mob);
    const climbFrontDist = !afloat && dy >= 2 && dist > 1e-3
      ? frontPointDist(mob, mob.pos.x, mob.pos.z, climbUx, climbUz, Math.floor(hx), Math.floor(hz))
      : -Infinity;
    const tooEarly = climbFrontDist > CLIMB_FRONT_WINDOW;
    // Profile candidate builder (the pocket block after the flat
    // ladder): duration
    // bounds the centre kernel slope (lerp + ±35% moving-average
    // transition ≈ 2.43·dy/dur) by the gravity rate for the drop
    // window — the bound the continuity traces assert per tick.
    const tryProfile = () => {
      const aBack = -(mob.tail?.along ?? -mob.hw) + (mob.tail?.r ?? mob.hw);
      const dur = Math.max(0.45, dist / 2.2, Math.abs(dy) / 8,
        (Math.abs(dy) * 2.43) / Math.sqrt(2 * GRAVITY * Math.max(1, maxDrop)));
      for (const liftMax of [0.15, 0.05, 0.02, 0]) {
        const cand = { fromX: mob.pos.x, fromY: feetY, fromZ: mob.pos.z, toX: hx, toY: ty, toZ: hz, t: 0, dur,
          vx: (hx - mob.pos.x) / dur, vz: (hz - mob.pos.z) / dur, vy0: 0, peak: 0, delay: 0,
          profile: true, liftMax, aFront: climbFront, aBack, profUp: up, profDn: maxDrop, hw: mob.hw,
          frontDist: dy >= 2 ? climbFrontDist : (dist > 1e-3
            ? frontPointDist(mob, mob.pos.x, mob.pos.z, climbUx, climbUz, Math.floor(hx), Math.floor(hz))
            : -Infinity) };
        if (profileArcClear(mob, cand)) return cand;
      }
      return null;
    };
    // One clearance ladder, smallest first: the lightest arc the
    // validator accepts is the jump (a normal hop barely clears the
    // rim, and a descent launch adds nothing past the fall). Larger
    // clearances stay as retries for rims the low arc grazes. Under a
    // low ceiling (a tread pocket with one cell of headroom) the low
    // arc is also the only one that fits at all — the dense sampling
    // still refuses any true clip at every rung.
    const clearLadder = dy < 0 ? [0.03, 0.1, 0.3, 0.6, 1, 1.7, 2.6, 4] : [1, 1.7, 2.6, 4, 6, 9];
    // Continuity cap on launch velocity: the per-tick vertical step
    // of a hop (vy0/60) must stay inside the kind's fall-rate bound
    // (the drop window's gravity rate) — a rung that needs more
    // than that reads as a teleport however clean its arc is, so
    // the ladder stops there and other descriptors/routes own it.
    const vyCap = Math.max(18, Math.sqrt(2 * GRAVITY * Math.max(1, maxDrop)) + 1.2);
    for (const clearK of clearLadder) {
      const peakNeed = Math.max(dy, rim - feetY, 0) + hopClearance(mob) * clearK;
      // The rim/window read is capped at `hi`: an arc may not peak
      // past the window ceiling + one clearance to leap over a wall
      // standing above the window toward a landing beyond it (a rim
      // above the surface never admits an exit that way).
      if (peakNeed > (hi - feetY) + hopClearance(mob) + 0.02) continue;
      const vy0 = Math.sqrt(Math.max(1e-6, 2 * GRAVITY * peakNeed));
      if (vy0 > vyCap) continue;
      const disc0 = vy0 * vy0 - 2 * GRAVITY * dy;
      if (disc0 < 0) continue;
      // No duration cap: a +5 cat leap solves to ~0.67 s, and clipping it
      // to 0.6 s would snap the touchdown early (the pose never reaches
      // the tread inside the arc). Duration follows the physics solve.
      const dur = Math.max(0.25, (vy0 + Math.sqrt(disc0)) / GRAVITY);
      const peak = (vy0 * vy0) / (2 * GRAVITY);
      const vx = (hx - mob.pos.x) / Math.max(1e-3, dur);
      const vz = (hz - mob.pos.z) / Math.max(1e-3, dur);
      // Ballistic clearance along the whole arc, densely sampled from the
      // first instants: a hop starting pressed against the rim must not
      // graze the rim's top corner on the way up (the old four samples from
      // 15% of the arc missed exactly that, the body cut into the rim).
      const base = { fromX: mob.pos.x, fromY: feetY, fromZ: mob.pos.z, toX: hx, toY: ty, toZ: hz, t: 0, dur, vx, vz, vy0, peak, delay: 0 };
      if (hopArcClear(mob, base)) return tooEarly ? null : base;
    }
    // Through-door rise (the one vertical-gain case): the landing
    // tread is lidded (a solid directly over the landing cell — a
    // 1-high door in a wall face) AND the tread continues at the
    // same level beyond the landing cell along the hop direction
    // (floor on the far side). No travelling arc can gain the tread
    // level before the body's front reaches the door plane (the
    // front would cross the wall below the opening), so the body
    // rises in the open column at the lip to tread level and the
    // ordinary drive walks in level next tick. A dead-end pocket
    // (a niche backed by wall, no same-level stance beyond) never
    // qualifies: its entry is the horizontal profile below. An
    // open climb never qualifies either (nothing lidded over it).
    const tryThroughRise = () => {
      if (afloat || dy <= 0 || tooEarly) return null;
      const lx = Math.floor(hx), lz = Math.floor(hz);
      const lidded = isSolidCell(lx, Math.floor(ty) + 1, lz);
      const sx = lx + Math.sign(hx - mob.pos.x), sz = lz + Math.sign(hz - mob.pos.z);
      const beyond = (sx !== lx || sz !== lz)
        && supportSurfacesAt(mob, sx + 0.5, sz + 0.5, top, 0, 0).includes(top)
        && landingFitsAt(mob, sx + 0.5, ty, sz + 0.5, 0, false);
      if (lidded && beyond && landingFitsAt(mob, mob.pos.x, ty, mob.pos.z, lipGraze(mob), wetLanding)) {
        let clear = true;
        for (let ry = feetY + 0.1; ry < ty && clear; ry += 0.1) {
          if (aabbIntersectsSolid(mob.pos.x, ry, mob.pos.z, Math.max(0.05, mob.hw - HOP_GRAZE), mob.h)) clear = false;
        }
        // The walk-in after the rise must actually reach the tread:
        // no intermediate cell between takeoff and landing may stand
        // above tread level (a rim wall in between makes the rise a
        // pop-in-place that can never walk in — ported from the
        // villagers rise guard; adjacent treads pass trivially).
        if (clear) {
          const mcx = Math.floor(mob.pos.x), mcz = Math.floor(mob.pos.z);
          const ccx = Math.floor(hx), ccz = Math.floor(hz);
          const csteps = Math.max(Math.abs(ccx - mcx), Math.abs(ccz - mcz));
          for (let si = 1; si < csteps && clear; si++) {
            const ix = mcx + Math.round((ccx - mcx) * si / csteps);
            const iz = mcz + Math.round((ccz - mcz) * si / csteps);
            if (ix === ccx && iz === ccz) continue;
            const it = windowTop(ix, iz);
            if (it == null || it > ty + 1e-3) clear = false;
          }
        }
        const vy0R = Math.sqrt(Math.max(1e-6, 2 * GRAVITY * dy));
        const riseDesc = { fromX: mob.pos.x, fromY: feetY, fromZ: mob.pos.z, toX: mob.pos.x, toY: ty, toZ: mob.pos.z, t: 0, dur: vy0R / GRAVITY, vx: 0, vz: 0, vy0: vy0R, peak: dy, throughRise: true };
        if (clear) {
          const checkHp = { ...riseDesc, toX: hx, toZ: hz };
          for (let i = 1; i <= 24 && clear; i++) {
            const t = (i / 24) * riseDesc.dur;
            if (!rigidClimbClear(mob, checkHp, t, hopPose(checkHp, t))) clear = false;
          }
        }
        if (clear) return riseDesc;
      }
      return null;
    };
    // Profile arc (1-high stepped pockets and tunnels): when every flat
    // arc clips, the body bridges the riser slice by slice — each slice
    // along the travel axis rides the tread under it (front slices on
    // the high tread, rear slices still on the low one) plus a small
    // shared lift. No rigid pitch can cross a corridor whose clearance
    // equals its step (the front-top/rear-bottom corners contradict for
    // every angle); the sliced profile is the two-sub-box model taken
    // to N slices, and the visual pitch follows the front/rear tread
    // slope. Multi-block profile leaps additionally require the centre
    // box itself to stay clear (profileArcClear): threading stacked
    // plates slice-by-slice while the centre buries into the plate
    // overhead is refused there. Close range only: from a pressed dock
    // the profile bridges the riser; from far out the flat arc (or the
    // walk closer) owns the hop, and a long profile hop landing
    // dead-centre in a 1-wide doorway pins the lane that forms on
    // touchdown. Climbs only: descents keep the flat arc (its landing
    // speed is the gravity rate the continuity traces bound; a profile
    // descent's centre kernel runs hotter). Never onto living foliage:
    // the centre point grazes the crown cells beside the tread while
    // the slices ride their tops, and the shove cannot free a mob
    // grown into a crown (the noseTouchesFoliage rule for lip landings)
    // — flat arcs own those hops. Dry
    // only: wet banks hop into open air.
    // This is also the pocket-entry arc: a 1-high niche in a wall
    // face is entered horizontally slice by slice (front slices
    // ride the niche floor while rear slices are still low), never
    // by rising in place at the takeoff.
    // Close range only (centre dist <= 1.35, as before): the canonical
    // front window refuses too-early installs above, but a profile
    // leap from farther out lets the sliced model thread restamped
    // plates while the centre kernel buries into them (the chain-plates
    // shortcut). dy>=2 additionally needs the front inside 0.45.
    // A through-door (lidded landing, floor beyond) takes the rise
    // before the profile whenever it gains a whole tread level
    // (dy>=1): gaining tread level at the lip and walking in level
    // draws clean, where the sliced profile buries the rendered
    // body in the wall below the door. Below one level the rise is
    // degenerate (the body already rides at the tread level — the
    // profile/flat travel owns the entry, and a rise would loop in
    // place under the door).
    if (dy >= 1) { const rise = tryThroughRise(); if (rise) return rise; }
    if (!afloat && dy > 0 && dist <= 1.35 && (dy < 2 || climbFrontDist <= 0.45) && getBlock(Math.floor(hx), top - 1, Math.floor(hz)) !== LEAVES) {
      const cand = tryProfile();
      if (cand) return tooEarly ? null : cand;
    }
    // Lift-then-go (last resort, any height): from a lip stance the
    // body's centre box already overlaps the riser corner, and on
    // corner geometries (a post top beside the takeoff tread) every
    // travelling arc centre-clips the corner while the profile
    // kernel lags into it. Rise in place until the feet clear the
    // rim top (the box overlap never grows past its standing
    // baseline), then travel the same parabola. Reached only when
    // flat, through-rise and profile all refuse — open climbs from
    // canonical poses never see it.
    if (dy > 0 && !tooEarly) {
      for (const clearK of [1, 0.6, 0.3]) {
        const peakNeed = Math.max(dy, rim - feetY, 0) + hopClearance(mob) * clearK;
        const vy0L = Math.sqrt(Math.max(1e-6, 2 * GRAVITY * peakNeed));
        const disc0L = vy0L * vy0L - 2 * GRAVITY * dy;
        if (disc0L < 0) continue;
        const durL = Math.max(0.25, (vy0L + Math.sqrt(disc0L)) / GRAVITY);
        const discL = vy0L * vy0L - 2 * GRAVITY * (rim + 0.02 - feetY);
        if (discL < 0) continue;
        const delayL = (vy0L - Math.sqrt(discL)) / GRAVITY;
        if (!(delayL > 0) || delayL > durL * 0.7) continue;
        const lift = { fromX: mob.pos.x, fromY: feetY, fromZ: mob.pos.z, toX: hx, toY: ty, toZ: hz, t: 0, dur: durL, vx: (hx - mob.pos.x) / Math.max(1e-3, durL - delayL), vz: (hz - mob.pos.z) / Math.max(1e-3, durL - delayL), vy0: vy0L, peak: peakNeed, delay: delayL };
        if (hopArcClear(mob, lift)) return lift;
      }
    }
  }
  return null;
}

// Dry way on from a hop landing: at least one of the 8 one-cell strides
// from the landing reaches dry ground within the legal drop, with room for
// the body. The water just left never counts — a landing whose only way on
// is back into it is a perch.
export function landingHasWayOn(mob, tx, ty, tz) {
  // Strides land on neighbouring cell CENTRES (√2 out on diagonals):
  // a 1.0 m diagonal point still sits inside the landing pad's own
  // footprint — the body there overlaps the pad block corner and
  // every diagonal pad landing reads as a perch.
  for (let k = 0; k < 8; k++) {
    const a = (k * Math.PI) / 4;
    const px = tx + Math.round(Math.sin(a));
    const pz = tz + Math.round(Math.cos(a));
    // Raw read, deliberately NOT windowGroundAt: this perch gate feeds
    // shoreExitTarget acceptance, which chainStepCommit's flight choice
    // at a lateral mouth reads — the windowed floor read lets the chain
    // re-detect a descent back out of the mouth and steal the rail
    // handover (cat dy1 lateral rig). A landing at a tunnel mouth still
    // finds its way-on stride on the approach side (raw tops of the
    // lower neighbours sit inside the step window).
    const g = groundBelow(px, ty + 1, pz);
    if (g == null || !dropAllowed(ty, g, mob.maxDrop ?? 1, mob.stepUp ?? 0)) continue;
    if (isLiquid(getBlock(Math.floor(px), Math.floor(g), Math.floor(pz)))) continue;
    if (aabbIntersectsSolid(px, g + 0.01, pz, mob.hw, mob.h)) continue;
    return true;
  }
  return false;
}

// Landing fit at a hop target: the body fits exactly, the nose fits
// within an allowance (0 keeps the legacy exact read), no liquid under
// the feet, headroom clear. One rule behind the centre read and the lip
// fallback below.
// Effective nose disc under a landing allowance: the allowance first
// shrinks the radius (the lipGraze reach rule) — but when the disc
// CENTRE itself already sits past the front cap (a long snout on a
// 1-deep tread: centre ahead of the tread's far edge), shrinking the
// radius cannot clear the riser ahead, so the centre pulls back by
// the excess: the disc front caps at 0.99 ahead of the probe point,
// i.e. the snout's penetration into the riser cell is the allowance.
// Short snouts (front already ≤ cap) read bit-identical to the legacy
// radius-only shrink.
function noseDiscForAllow(mob, noseAllow) {
  const r = Math.max(0.05, (mob.nose?.r ?? 0) - noseAllow);
  let along = mob.nose?.along ?? 0;
  if (noseAllow > 0) {
    const over = along + r - 0.99;
    if (over > 0) along = Math.max(0, along - over);
  }
  return { along, r };
}
function landingFitsAt(mob, tx, ty, tz, noseAllow, allowLiquid = false) {
  if (aabbIntersectsSolid(tx, ty, tz, mob.hw, mob.h)) return false;
  const disc = noseDiscForAllow(mob, noseAllow);
  const gx = tx + Math.sin(mob.yaw) * disc.along;
  const gz = tz + Math.cos(mob.yaw) * disc.along;
  if (aabbIntersectsSolid(gx, ty, gz, disc.r, mob.h)) return false;
  // A wet landing is only ever read for a floater hopping onto a
  // submerged tread: buoyancy takes the feet from the tread top to
  // the ride level on touchdown, so liquid at the feet is the way on,
  // never a veto (a walker keeps the dry read).
  if (!allowLiquid && liquidSurface(tx, ty, tz, mob.hw, mob.h) != null) return false;
  if (!centerHeadroom(tx, ty, tz, mob.h)) return false;
  return true;
}

// Lip-scramble never grazes living crowns PAST the graze: a snout
// buried past the lip graze in foliage strands the mob where the shove
// machinery cannot free it (growth only pushes frontier cells, and a
// grown crown never lets go) — but the graze the landing fit just
// applied is the same graze here: one contract, not two. A nose disc
// reaching a crown cell only within that graze reads clear on leaves
// exactly like on stone; deeper burial still refuses.
function noseTouchesFoliage(mob, tx, ty, tz) {
  const disc = noseDiscForAllow(mob, lipGraze(mob));
  const gx = tx + Math.sin(mob.yaw) * disc.along;
  const gz = tz + Math.cos(mob.yaw) * disc.along;
  const r = disc.r;
  // Strict box overlap per cell (ox/oz > 0), like noseHitsSolid: a
  // disc front resting exactly on a cell boundary touches nothing —
  // the floor-inclusive range alone would veto the lip landing of a
  // long snout whose capped front lands flush on the next tread's edge.
  for (let bx = Math.floor(gx - r); bx <= Math.floor(gx + r); bx++) {
    const ox = Math.min(gx + r, bx + 1) - Math.max(gx - r, bx);
    if (ox <= 0) continue;
    for (let bz = Math.floor(gz - r); bz <= Math.floor(gz + r); bz++) {
      const oz = Math.min(gz + r, bz + 1) - Math.max(gz - r, bz);
      if (oz <= 0) continue;
      for (let by = Math.floor(ty); by <= Math.floor(ty + mob.h); by++)
        if (getBlock(bx, by, bz) === LEAVES) return true;
    }
  }
  return false;
}

// Lip-scramble allowance, per body: the arc graze, or just enough for
// the body's own snout to clear a 1-deep tread lip — whichever is
// bigger. Pigs land exactly on the old allowance (bit-identical
// behaviour); longer snouts (cows) get the extra they need to thread
// the same lips instead of grinding below them. The arc keeps the
// shared graze; only the lip landing reads this.
export function lipGraze(mob) {
  const reach = (mob.nose?.along ?? 0) + (mob.nose?.r ?? 0);
  return Math.max(HOP_GRAZE, reach - 1 + 0.02);
}

// One stair edge, the single level-change rule behind the step scan
// (stairs.js) and the planner's dry edges (moves.js stanceEdge): from
// stance cell `fromCell` onto cell (cx, cz) whose dry ground top is
// `g` — the change must sit in the datum window ([-maxDrop, +up],
// up defaulting to the mob's effective step-up) and the landing must
// hold the body standing at its own stance level, dry feet or a wet
// float surface in the same window. Returns {cell (the stance level
// the commit stands on — dry top, or float cell when wet), dy (dry
// change, for sign), wet} or null. Direction-agnostic by
// construction: the same edge reads identically up and down, and
// both directions aim at the landing cell centre (a climb's hop may
// touch down on its lip fallback internally, but the slot aim is
// the centre in both directions).
// Ceiling-band law for a climb edge (planner graph and step scan share
// it): rising from (fromX,fromY,fromZ) to (toX,toY,toZ), any solid in
// the takeoff column across the swept band [fromY+1, toY+1] is a lid
// the body passes through while still over the takeoff column —
// unless the landing column carries a lid over its own swept band
// [toY+1, toY+1+dy] (stepped tunnels: the ceiling follows every tread
// and the profile hop rides both). A casquette segment ending at the
// landing column blocks every rise through it at any clearance.
export function ceilingBandBlocked(fromX, fromZ, fromY, toX, toZ, toY, h = 1) {
  if (toY <= fromY) return false;
  const dy = toY - fromY;
  // A lid over the takeoff column only blocks if the body actually
  // reaches it while still over that column: the centre kernel crosses
  // the column boundary near mid-rise, top at fromY + dy/2 + h. A
  // floating slab four levels over a dy5 takeoff (a house overhang
  // cell) never meets the kernel — the profile hop rides under it.
  const kernelTop = fromY + dy / 2 + h;
  let covered = false;
  for (let y = fromY + 1; y <= toY + 1 && !covered; y++) covered = isSolidCell(fromX, y, fromZ) && y < kernelTop;
  if (!covered) return false;
  for (let y = toY + 1; y <= toY + 1 + dy; y++) {
    if (isSolidCell(toX, y, toZ)) return false;
  }
  return true;
}

export function stairStepEdge(mob, fromCell, cx, cz, g, opts = {}) {
  const up = opts.up ?? effStepUp(mob);
  const maxDrop = mob.maxDrop ?? 1;
  const dy = g - fromCell;
  if (dy < -maxDrop - 1e-3 || dy > up + 1e-3) return null;
  if (cellFitsLevel(mob, cx, g, cz)) return { cell: g, dy, wet: false };
  if (!mobCanFloat(mob)) return null;
  const fl = floatLevelAt(mob, cx + 0.5, cz + 0.5, g);
  if (!fl) return null;
  if (aabbIntersectsSolid(cx + 0.5, fl.y, cz + 0.5, mob.hw, mob.h)) return null;
  if (!centerHeadroom(cx + 0.5, fl.y, cz + 0.5, mob.h)) return null;
  return { cell: fl.surface - 1, dy, wet: true };
}

// Raw tread top under a profile hop's centre at fraction c of the travel.
// Centre reads stay inside the ±1.6 window (hopProfileTop centreOnly):
// the pose kernel's offset must stay bounded — a column whose nearest
// tread sits a full window away (a restamped column mid-leap) would
// otherwise step the offset by the whole window distance and spike
// the centre slope past the gravity bound the traces assert. The
// slices keep the full-window read (their collision model).
function profileRawAt(hp, c) {
  const cc = Math.min(1, Math.max(0, c));
  return hopProfileTop(hp, hp.fromX + hp.vx * (cc * hp.dur), hp.fromZ + hp.vz * (cc * hp.dur),
    hp.fromY + (hp.toY - hp.fromY) * cc, true);
}
const PROF_INT_N = 200;
// Cumulative integral of the profile offset (raw tread − lerp reference)
// over hop fraction, sampled once per hop descriptor (200 trapezoid
// steps): the moving average in profilePoseY then reads exact window
// integrals — discrete samples would reintroduce the very steps being
// smoothed (each sample crossing a riser jumps the average by Δ/K).
function profileOffsetIntegral(hp) {
  if (hp._offInt) return hp._offInt;
  const F = new Float64Array(PROF_INT_N + 1);
  const off = (c) => profileRawAt(hp, c) - (hp.fromY + (hp.toY - hp.fromY) * c);
  let prev = off(0), acc = 0;
  for (let i = 1; i <= PROF_INT_N; i++) {
    const v = off(i / PROF_INT_N);
    acc += (prev + v) * 0.5 / PROF_INT_N;
    F[i] = acc;
    prev = v;
  }
  hp._offInt = F;
  return F;
}
function profileOffsetSmooth(hp, s) {
  const F = profileOffsetIntegral(hp);
  const at = (x) => {
    const c = Math.min(1, Math.max(0, x)) * PROF_INT_N;
    const i0 = Math.min(PROF_INT_N - 1, Math.floor(c));
    const f = c - i0;
    return F[i0] * (1 - f) + F[i0 + 1] * f;
  };
  const a = Math.max(0, s - 0.35), b = Math.min(1, s + 0.35);
  return (at(b) - at(a)) / Math.max(1e-9, b - a);
}
// Centre height of a profile hop at fraction s: the lerp reference plus
// the moving-averaged profile offset (±35% of the hop), anchored to the
// true endpoints (the raw offset steps a full riser the moment the
// centre crosses a column boundary — a teleport read — while the slices
// the validator tests step at their own crossings regardless; this only
// shapes the centre point the executor writes).
function profilePoseY(hp, s) {
  const refY = hp.fromY + (hp.toY - hp.fromY) * s;
  const end0 = hp.fromY + profileOffsetSmooth(hp, 0);
  const end1 = hp.toY + profileOffsetSmooth(hp, 1);
  return refY + profileOffsetSmooth(hp, s)
    + (hp.fromY - end0) * (1 - s) + (hp.toY - end1) * s
    + (hp.liftMax ?? 0) * Math.sin(Math.PI * s);
}

// Hop pose at time t (horizontal motion starts after `delay`). A profile
// hop replaces the parabola's height with the tread profile under the
// centre plus its lift bump (see profileArcClear).
function hopPose(hp, t) {
  const th = Math.max(0, t - (hp.delay ?? 0));
  const x = hp.fromX + hp.vx * th, z = hp.fromZ + hp.vz * th;
  if (hp.profile) {
    const s = hp.dur > 0 ? Math.min(1, Math.max(0, th / hp.dur)) : 0;
    return { x, y: profilePoseY(hp, s), z };
  }
  return {
    x,
    y: hp.fromY + hp.vy0 * t - 0.5 * GRAVITY * t * t,
    z,
  };
}
// The pitch the executor writes at time t (stepShoreHop): tread-slope
// base for profile hops, arc tangent for flat hops — one law below.
function hopPitchOf(mob, hp, t, p) {
  return hp.profile
    ? hopArcPitch(mob, hp, t, profilePitchAt(hp, p) * profilePitchRamp(hp, t))
    : hopArcPitch(mob, hp, t, 0);
}
// Rigid rendered-body clearance for climbs: the executor draws ONE
// rigid pitched body (farm.js writeMobInstances rotates about the
// grounded edge), but the centre-box and slice validators model other
// shapes — a profile hop's slices ride their treads while the written
// centre pose lags the smoothing, so the nose/bottom edge can cut
// through the target block while every slice reads clear. Sample the
// same silhouette edges (same pivot transform, same pitch law) and
// refuse when a front point penetrates deeper than its takeoff-pose
// baseline plus its allowance (the landing column never exempt
// from a pressed takeoff). Descents keep their reads (falls walk
// off lips).
function rigidClimbClear(mob, hp, t, p) {
  if (hp.toY - hp.fromY <= 0) return true;
  const dist = Math.hypot(hp.toX - hp.fromX, hp.toZ - hp.fromZ);
  const ux = dist > 1e-6 ? (hp.toX - hp.fromX) / dist : Math.sin(mob.yaw), uz = dist > 1e-6 ? (hp.toZ - hp.fromZ) / dist : Math.cos(mob.yaw);
  const aFront = hp.aFront ?? frontReachOf(mob);
  const aBack = hp.aBack ?? (-(mob.tail?.along ?? -mob.hw) + (mob.tail?.r ?? mob.hw));
  // Full body half-width, not the graze-shrunk one: the rendered
  // mesh is mob.hw wide, so a flank block at the body's lateral edge
  // (a block touching the landing edge on the path) is judged at
  // the width the drawing actually occupies.
  const hwLat = Math.max(0.05, mob.hw);
  // Gate: nothing solid within nose/tail reach of the centre pose.
  if (!aabbIntersectsSolid(p.x, p.y, p.z, Math.max(aFront, aBack) + hwLat, mob.h)) return true;
  const hgt = mob.h ?? 1;
  // Silhouette sample set (the rendered parts, not the physics
  // discs): feet ends short both ways (front/rear feet reach
  // ~1.6·hw on every farm spec — the tail tip and snout tip at feet
  // level are empty air behind/below the parts), the snout/head
  // front reaches aFront only at snout height and above, the top
  // line runs from the rear feet to the head front. A bottom edge
  // stretched to the snout tip would condemn every dy1 step-up
  // (the empty air under the head crosses the riser below its top).
  const feetFront = Math.max(hwLat, mob.hw * 1.6);
  const pts = [];
  // Front hemisphere only (lz >= 0): rear points (tail, rear feet)
  // graze whatever stands behind the takeoff under leap pitch —
  // the centre-box world's accepted tail graze, not a cut through
  // the target block ahead this gate exists to refuse.
  const segsB = Math.max(2, Math.ceil(feetFront / 0.12));
  for (let i = 0; i <= segsB; i++) {
    const lz = feetFront * (i / segsB);
    pts.push([-hwLat, 0.01, lz], [0, 0.01, lz], [hwLat, 0.01, lz]);
  }
  // Head-top front extent: the head box front, not the snout tip
  // (the disc front at top height is empty air above the snout —
  // judging it condemns arcs whose real head clears by centimetres).
  const aTop = Math.min(aFront, (mob.nose?.along ?? mob.hw) + (mob.nose?.r ?? mob.hw) * 0.5);
  for (const lx of [-hwLat, 0, hwLat]) pts.push([lx, hgt * 0.58, aFront], [lx, hgt * 0.85, aTop]);
  const segsT = Math.max(2, Math.ceil(aTop / 0.12));
  for (let i = 0; i <= segsT; i++) pts.push([0, hgt - 0.01, aTop * (i / segsT)]);
  const worldOf = (pitch, q, lx, ly, lz) => {
    const cpX = Math.cos(pitch), spX = Math.sin(pitch);
    const pzP = (pitch >= 0 ? -1 : 1) * (mob.hw ?? 0.16);
    const wx0 = q.x + pzP * (1 - cpX) * ux, wy0 = q.y - pzP * spX, wz0 = q.z + pzP * (1 - cpX) * uz;
    const ry = ly * cpX + lz * spX, rz = -ly * spX + lz * cpX;
    return [wx0 + lx * uz + rz * ux, wy0 + ry, wz0 - lx * ux + rz * uz];
  };
  const cellAt = (w) => {
    const bx = Math.floor(w[0]), by = Math.floor(w[1]), bz = Math.floor(w[2]);
    if (!isSolidCell(bx, by, bz)) return null;
    return { key: bx + "," + bz,
      depth: Math.min(w[0] - bx, bx + 1 - w[0], w[1] - by, by + 1 - w[1], w[2] - bz, bz + 1 - w[2]) };
  };
  // Baseline: the takeoff pose itself may already sit a point inside
  // a neighbouring column (the dock's lip pose, feet/snout grazing
  // the riser face — landingFitsAt's allowance world, and the mover
  // only ever collides the centre disc). A point still inside its
  // baseline COLUMN is that standing overlap leaving (rising
  // through the column's stacked cells grows any nearest-face
  // distance while exiting — judged against a fixed allowance it
  // would condemn every departure); entering any OTHER column's
  // solid deeper than the graze is the cut this gate exists to
  // refuse. The LANDING column follows the same baseline rule —
  // EXCEPT from a pressed takeoff (centre disc already at the
  // landing face): there the snout/feet start inside the target
  // block and every exemption lets the arc rise straight through
  // it (a wall-mounted block jumped from the wall face), so a
  // pressed takeoff loses the landing-column exemption entirely
  // and the dock backs off to a pose where the arc is clean.
  let base = rigidBaseCache.get(hp);
  if (!base) {
    const p0 = hopPose(hp, 0), pitch0 = hopPitchOf(mob, hp, 0, p0);
    base = pts.map(([lx, ly, lz]) => {
      const c = cellAt(worldOf(pitch0, p0, lx, ly, lz));
      return c ? { key: c.key, depth: c.depth } : null;
    });
    // Pressed in the front-point measure (the centre reading shifted
    // by the front reach: entryDist(front) = entryDist(centre) − reach).
    base.pressed = frontPointDist(mob, p0.x, p0.z, ux, uz, Math.floor(hp.toX), Math.floor(hp.toZ))
      <= hwLat + HOP_GRAZE - frontReachOf(mob);
    rigidBaseCache.set(hp, base);
  }
  const landKey = Math.floor(hp.toX) + "," + Math.floor(hp.toZ);
  const pitch = hopPitchOf(mob, hp, t, p);
  for (let i = 0; i < pts.length; i++) {
    const [lx, ly, lz] = pts[i];
    // Front points (snout/head front) read under the lip allowance
    // the landing fit already grants (landingFitsAt's one graze
    // contract): a long snout's corner passing centimetres past
    // the next riser's top corner at touchdown is that allowance,
    // not a cut through the target. Feet/top points keep the arc
    // graze.
    let allow = lz >= aTop - 1e-6 ? lipGraze(mob) : HOP_GRAZE;
    // Feet-row points (ly ~ 0) starting on the riser face (a lip pose
    // on a floating pad) exit through the landing column's entry
    // face: their sampled depth peaks between samples by up to half
    // a sample step of point travel. Grant exactly that sampling
    // slack (≤1 cm) to feet points only — snout/head points keep the
    // exact graze, so a flank block on the path is still refused.
    if (ly <= 0.05) {
      let slack;
      if (hp.profile) {
        const nn = Math.min(80, Math.max(40, Math.ceil(dist / 0.03)));
        slack = (dist + Math.abs(hp.toY - hp.fromY)) / nn * 0.5;
      } else {
        const vp = Math.hypot(dist, Math.abs(hp.vy0 ?? 0) * hp.dur * 0.5);
        const nn = Math.min(260, Math.max(20, vp / 0.015));
        slack = vp / nn * 0.5;
      }
      allow += Math.min(0.01, slack);
    }
    const c = cellAt(worldOf(pitch, p, lx, ly, lz));
    if (!c || c.depth <= allow) continue;
    if (c.key === landKey) {
      if (base.pressed || c.depth > (base[i]?.depth ?? 0) + allow) return false;
    } else if (c.key !== base[i]?.key) return false;
  }
  return true;
}
const rigidBaseCache = new WeakMap();
// The one rigid-gate rule, shared by the flat and profile validators
// (and the mover dock's pressed tests): when the rendered-body read
// owns a climb at all.
// - dy<1: never (descents keep the centre read).
// - Profile hops onto a lidded landing: never — the sliced model is
//   the clearance there by construction (a 1-high pocket straddle
//   buries silhouette points by design); flat arcs get no pocket
//   exemption.
// - dy>=2: always, EXCEPT pad-to-pad diagonals (both surfaces
//   isolated, diagonal travel — corner threading over void corners
//   is the seam model used across the mover; gating it off would
//   strand the mob at the pad edge).
// - dy=1: only onto an ISOLATED landing from non-isolated ground
//   with a same-level cell behind the takeoff — the wall-mounted
//   block case (a single top on a face, jumped from open floor,
//   where a back-off stance exists). Ordinary dy1 stairs are
//   exempt: their lip poses put snout/feet inside the next tread's
//   column by construction (the landingFitsAt graze world), and
//   judging that exit condemns every step-up; pad-to-pad dy1 hops
//   are exempt the same way (the takeoff pad is already isolated).
export function rigidGateApplies(mob, hp) {
  const dy = hp.toY - hp.fromY;
  if (dy < 1) return false;
  if (hp.profile && isSolidCell(Math.floor(hp.toX), Math.floor(hp.toY) + 1, Math.floor(hp.toZ))) return false;
  const diagonal = Math.abs(hp.toX - hp.fromX) > 1e-6 && Math.abs(hp.toZ - hp.fromZ) > 1e-6;
  const padToPad = diagonal
    && !sameLevelStanceCached(mob, Math.floor(hp.fromX), Math.floor(hp.fromZ), Math.floor(hp.fromY + 1e-3))
    && !sameLevelStanceCached(mob, Math.floor(hp.toX), Math.floor(hp.toZ), Math.floor(hp.toY + 1e-3));
  if (dy >= 2) return !padToPad;
  const landIso = !sameLevelStanceCached(mob, Math.floor(hp.toX), Math.floor(hp.toZ), Math.floor(hp.toY + 1e-3));
  if (!landIso || padToPad) return false;
  if (!sameLevelStanceCached(mob, Math.floor(hp.fromX), Math.floor(hp.fromZ), Math.floor(hp.fromY + 1e-3))) return false;
  // Only where a back-off exists: the cell directly behind the
  // takeoff (against the hop direction) must hold the takeoff
  // level. A lane dead-end turn has a wall in its back — the lip
  // pose there is the only stance the geometry offers, and the
  // ordinary arc reads it as before.
  const bx = Math.floor(hp.fromX) - Math.sign(hp.toX - hp.fromX);
  const bz = Math.floor(hp.fromZ) - Math.sign(hp.toZ - hp.fromZ);
  const g = Math.floor(hp.fromY + 1e-3);
  return supportSurfacesAt(mob, bx + 0.5, bz + 0.5, g, 0, 0).includes(g);
}
const HOP_SAMPLES = 20;
// Mid-flight graze allowance (m): the arc is a fast ballistic sweep, so a
// sub-cell graze of a jamb face reads as clear — like the nose and passing
// graces elsewhere. Real intersections (deep overlap) still refuse, and the
// landing fit below stays exact.
export const HOP_GRAZE = 0.03;
// Worst penetration depth of the centre box (half-width hw, height
// mob.h) into any solid cell at pose p: per cell the min overlap on
// the three axes, maximised over cells (0 = clear). The centre read
// below is baseline-relative: a lip stance already overlaps the
// riser corner by construction (the standing overhang), so a hop
// may exit that overlap but never deepen it past the graze — the
// same departure rule the rigid silhouette applies per point.
function boxPenDepth(mob, p, hw) {
  let worst = 0;
  const x0 = Math.floor(p.x - hw), x1 = Math.floor(p.x + hw);
  const z0 = Math.floor(p.z - hw), z1 = Math.floor(p.z + hw);
  const y0 = Math.floor(p.y), y1 = Math.floor(p.y + mob.h - 1e-4);
  for (let by = y0; by <= y1; by++) {
    const oy = Math.min(p.y + mob.h, by + 1) - Math.max(p.y, by);
    if (oy <= 0) continue;
    for (let bx = x0; bx <= x1; bx++) {
      const ox = Math.min(p.x + hw, bx + 1) - Math.max(p.x - hw, bx);
      if (ox <= 0) continue;
      for (let bz = z0; bz <= z1; bz++) {
        const oz = Math.min(p.z + hw, bz + 1) - Math.max(p.z - hw, bz);
        if (oz <= 0 || !isSolidCell(bx, by, bz)) continue;
        const d = Math.min(ox, oy, oz);
        if (d > worst) worst = d;
      }
    }
  }
  return worst;
}
function hopArcClear(mob, hp) {
  const hw = Math.max(0.05, mob.hw - HOP_GRAZE);
  // Sample at most ~1.5 cm of travel apart along the BODY's path
  // (vertical travel included — a steep arc's points move mostly
  // vertically, and horizontal-only spacing strides several cm in y
  // per sample, straddling the few-cm window where a silhouette
  // point crosses a tread corner diagonally: depth peaks between
  // samples while every sampled depth reads inside the graze).
  const dist = Math.hypot(hp.toX - hp.fromX, hp.toZ - hp.fromZ);
  const rigidGate = rigidGateApplies(mob, hp);
  const vPath = Math.hypot(dist, Math.abs(hp.vy0 ?? 0) * hp.dur * 0.5);
  const n = Math.min(260, Math.max(HOP_SAMPLES, Math.ceil(vPath / 0.015)));
  // Centre-box departure rule, judged at the exact poses the
  // executor writes (one per 1/60 s tick): penetration may never
  // exceed the takeoff pose's own overlap (the standing lip
  // overhang, baseline) — a clean takeoff (baseline 0) keeps every
  // written pose fully clear, a lip takeoff may only exit its
  // standing overlap. (The dense path sampling below belongs to
  // the rigid silhouette read, whose points move between ticks.)
  const centreBase = boxPenDepth(mob, hopPose(hp, 0), hw);
  const nT = Math.max(1, Math.ceil(hp.dur * 60));
  for (let i = 1; i <= nT; i++) {
    const t = Math.min(hp.dur, i / 60);
    const p = hopPose(hp, t);
    if (boxPenDepth(mob, p, hw) > centreBase) { return false; }
  }
  for (let i = 1; i < n; i++) {
    const t = (i / n) * hp.dur;
    const p = hopPose(hp, t);
    // Climbs judge the rendered rigid body read when the gate
    // applies (see rigidGateApplies): nose/tail extents and pitch
    // the centre square misses — the nose cutting the target
    // riser, the feet rising through a wall-mounted block from a
    // pressed pose. Descents and ordinary dy1 lip exits keep the
    // centre box alone.
    if (rigidGate && !rigidClimbClear(mob, hp, t, p)) return false;
  }
  return true;
}

// Tread top under a point for a profile hop: the solid top nearest refY
// inside the hop's own step window (the same nearest-surface read the
// shore scan uses), refY itself when the column holds none.
function hopProfileTop(hp, x, z, refY, centreOnly = false) {
  const cx = Math.floor(x), cz = Math.floor(z);
  const scan = (lo, hi) => {
    let best = null, bestDy = Infinity;
    for (let g = lo; g <= hi; g++) {
      if (!isSolidCell(cx, g - 1, cz) || isSolidCell(cx, g, cz)) continue;
      const ady = Math.abs(g - refY);
      // Ties prefer the HIGHER surface (groundWindowAt's rule): mid-rise
      // the nearest tread above and below sit equidistant, and reading
      // the low one makes the centre-overhead check flag the high
      // tread's own slab as overhead geometry — refusing the profile
      // bridge at exactly the canonical window pose.
      if (ady <= bestDy) { bestDy = ady; best = g; }
    }
    return best;
  };
  // The tread under the slice tracks the lerp reference within a block
  // or so; a ±1.6 window keeps a ceiling slab two cells up (its top is
  // the nearer surface once the reference passes mid-riser) from being
  // read as the tread. Outside it (a +5 profile hop's long middle) the
  // full step window still answers.
  return scan(Math.ceil(refY - 1.6 - 1e-3), Math.floor(refY + 1.6 + 1e-3))
    ?? (centreOnly ? refY : scan(Math.ceil(refY - (hp.profDn ?? 1) - 1e-3), Math.floor(refY + (hp.profUp ?? 0) + 1e-3)))
    ?? refY;
}

// Visual pitch of a profile hop: the tread slope between the rear and
// front extents (nose-up climbing, nose-down descending, flat on a level
// run) — the pose the sliced validator below tests.
function profilePitchAt(hp, p) {
  const dist = Math.hypot(hp.toX - hp.fromX, hp.toZ - hp.fromZ) || 1;
  const ux = (hp.toX - hp.fromX) / dist, uz = (hp.toZ - hp.fromZ) / dist;
  const tc = (p.x - hp.fromX) * ux + (p.z - hp.fromZ) * uz;
  const refAt = (off) => hp.fromY + (hp.toY - hp.fromY) * Math.min(1, Math.max(0, (tc + off) / dist));
  const frontTop = hopProfileTop(hp, p.x + ux * hp.aFront, p.z + uz * hp.aFront, refAt(hp.aFront));
  const rearTop = hopProfileTop(hp, p.x - ux * hp.aBack, p.z - uz * hp.aBack, refAt(-hp.aBack));
  return Math.atan2(frontTop - rearTop, hp.aFront + hp.aBack);
}

// Profile-arc clearance: the body as N slices along travel, each slice
// riding the tread under it plus the shared lift — front slices on the
// high tread while rear slices are still on the low one, tops clear of
// the ceiling that follows the treads. A slice collides when its rect
// overlaps a solid cell with positive depth on both axes (touching the
// tread top or the ceiling slab reads clear, like the flat validator).
function profileArcClear(mob, hp) {
  const dist = Math.hypot(hp.toX - hp.fromX, hp.toZ - hp.fromZ);
  if (dist < 1e-6) return false;
  const ux = (hp.toX - hp.fromX) / dist, uz = (hp.toZ - hp.fromZ) / dist;
  const px = -uz, pz = ux;
  const hwLat = Math.max(0.05, mob.hw - HOP_GRAZE);
  const hgt = mob.h ?? 1;
  const SLICES = 24;
  const sliceLen = (hp.aFront + hp.aBack) / SLICES;
  const halfAlong = sliceLen / 2;
  const n = Math.min(80, Math.max(40, Math.ceil(dist / 0.03)));
  // Centre continuity: the pose the executor writes must never step a
  // riser in one sample (a hop whose centre crosses straight into the
  // landing column at takeoff reads as a teleport, however clean the
  // slices are). The bound is the gravity fall rate for the kind's drop
  // window, scaled to the sample interval — a profile kernel transition
  // over ~0.9 m of travel stays well inside it.
  const maxStep = (Math.sqrt(2 * GRAVITY * (mob.maxDrop ?? 1)) + 0.5) * (hp.dur / n) + 0.02;
  const pocketGate = isSolidCell(Math.floor(hp.toX), Math.floor(hp.toY) + 1, Math.floor(hp.toZ));
  const rigidGate = rigidGateApplies(mob, hp);
  let prevY = hp.fromY;
  for (let i = 1; i < n; i++) {
    const t = (i / n) * hp.dur;
    const p = hopPose(hp, t);
    if (Math.abs(p.y - prevY) > maxStep) { return false; }
    prevY = p.y;
    // The written rigid body must clear too on multi-block leaps:
    // slices thread treads the smoothed centre pose lags (a profile
    // leap's nose/bottom edge cuts the target riser while every
    // slice reads clear), so the ladder falls back to the lift arc.
    // Exemptions, the geometries no rigid body can cross by
    // construction: ordinary dy1 hops (the sliced model is the
    // clearance — a 1-high stepped pocket's straddle buries
    // silhouette points by design), diagonal pocket landings
    // (a lidded tunnel mouth),
    // and pad-to-pad diagonals (both surfaces isolated — corner
    // threading over void corners is the seam model used across
    // the mover, and refusing the profile there strands the mob at
    // the pad edge). A wall-mounted block landing is none of
    // these: its takeoff stands on open ground and no lid follows
    // onto it, so the rigid read owns it.
    const dyHp = hp.toY - hp.fromY;
    if (rigidGate && !rigidClimbClear(mob, hp, t, p)) return false;
    // Multi-block profile leaps must also keep the CENTRE box clear of
    // geometry ABOVE the profile it rides: the slices thread stacked
    // geometry legitimately on a single riser (the centre box grazes the
    // tread corner / ceiling slab mid-straddle by construction), but a
    // long leap whose look-ahead centre races into an overhead plate is
    // refused, not threaded. The landing tread's own block under the
    // centre is the profile, not overhead geometry.
    if (Math.abs(hp.toY - hp.fromY) > 1.5) {
      const refYC = hp.fromY + (hp.toY - hp.fromY) * Math.min(1, Math.max(0, t / hp.dur));
      for (let bx = Math.floor(p.x - hwLat); bx <= Math.floor(p.x + hwLat); bx++) {
        for (let bz = Math.floor(p.z - hwLat); bz <= Math.floor(p.z + hwLat); bz++) {
          // Per-column profile: a cell counts as overhead geometry only
          // against the tread its own column rides (the landing tread's
          // block under the front sliver is the profile, not overhead).
          const profB = hopProfileTop(hp, bx + 0.5, bz + 0.5, refYC);
          for (let by = Math.floor(p.y); by <= Math.floor(p.y + hgt); by++) {
            if (by + 1 > profB + 0.5 && isSolidCell(bx, by, bz)) { return false; }
          }
        }
      }
    } else {
      // Short profile hops keep the centre box clear of columns with
      // NO tread in the profile window (a flanking wall the slices
      // graze-thread by their corner allowance while the written
      // centre pose buries into it — the spiral ring corner). Columns
      // riding a tread are exempt: the centre grazes the tread corner
      // and the tunnel ceiling following it by construction. A column
      // with no tread in the ±1.6 centre window falls back to refY.
      const refYC = hp.fromY + (hp.toY - hp.fromY) * Math.min(1, Math.max(0, t / hp.dur));
      for (let bx = Math.floor(p.x - hwLat); bx <= Math.floor(p.x + hwLat); bx++) {
        for (let bz = Math.floor(p.z - hwLat); bz <= Math.floor(p.z + hwLat); bz++) {
          if (hopProfileTop(hp, bx + 0.5, bz + 0.5, refYC, true) !== refYC) continue;
          for (let by = Math.floor(p.y); by <= Math.floor(p.y + hgt); by++) {
            if (by < p.y + hgt && by + 1 > p.y && isSolidCell(bx, by, bz)) { return false; }
          }
        }
      }
    }
    const sFrac = Math.min(1, Math.max(0, t / hp.dur));
    const lift = (hp.liftMax ?? 0) * Math.sin(Math.PI * sFrac);
    const tc = (p.x - hp.fromX) * ux + (p.z - hp.fromZ) * uz;
    for (let k = 0; k < SLICES; k++) {
      const si = -hp.aBack + (k + 0.5) * sliceLen;
      const sx = p.x + si * ux, sz = p.z + si * uz;
      // Each slice is checked as four quarter-slices riding the tread
      // under their own centre: the pitched body's bottom edge slopes
      // between treads, so a straddle slice's front quarters rest on
      // the high tread while its rear quarters still ride the low one
      // (a single rect at either tread buries the other corner — in
      // the riser below, or in the low tread's ceiling above).
      // Centre-only reads refused every off-centre mouth hop, leaving
      // the rise-in-place fallback — refused in nav — as the only
      // descriptor there.
      for (let q = 0; q < 4; q++) {
        const soff = -halfAlong + (q + 0.5) * (halfAlong * 0.5);
        const scx = sx + soff * ux, scz = sz + soff * uz;
        const refY = hp.fromY + (hp.toY - hp.fromY) * Math.min(1, Math.max(0, (tc + si + soff) / dist));
        const bot = hopProfileTop(hp, scx, scz, refY) + lift;
        const top = bot + hgt;
        let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
        for (const so of [soff - halfAlong * 0.25, soff + halfAlong * 0.25]) for (const lo of [-hwLat, hwLat]) {
          const wx = sx + so * ux + lo * px, wz = sz + so * uz + lo * pz;
          if (wx < minX) minX = wx;
          if (wx > maxX) maxX = wx;
          if (wz < minZ) minZ = wz;
          if (wz > maxZ) maxZ = wz;
        }
        for (let bx = Math.floor(minX); bx <= Math.floor(maxX); bx++) {
          for (let bz = Math.floor(minZ); bz <= Math.floor(maxZ); bz++) {
            const clat = (bx + 0.5 - scx) * px + (bz + 0.5 - scz) * pz;
            const cellLatHalf = 0.5 * (Math.abs(px) + Math.abs(pz));
            if (Math.abs(clat) >= hwLat + cellLatHalf) continue;
            // Graze read in world axes: a quarter-slice corner poking
            // across a riser plane reads clear up to the corner's own
            // excursion past its centre (the pitched corner rides the
            // tread there; the rect bottom at the quarter centre's
            // tread understates exactly that corner). The travel-axis
            // projection overreads the poke on diagonal approaches
            // (the cell's nearest corner projects half a cell closer
            // along the axis); the world overlap depth is the poke
            // itself. Deeper overlaps still refuse.
            const overlapX = Math.min(maxX, bx + 1) - Math.max(minX, bx);
            const overlapZ = Math.min(maxZ, bz + 1) - Math.max(minZ, bz);
            if (overlapX <= 0 || overlapZ <= 0) continue;
            const graze = HOP_GRAZE + sliceLen / 8 + hwLat * Math.min(Math.abs(ux), Math.abs(uz));
            if (Math.min(overlapX, overlapZ) <= graze) continue;
            for (let by = Math.floor(bot); by <= Math.floor(top); by++) {
              if (!(by < top && by + 1 > bot)) continue;
              if (isSolidCell(bx, by, bz)) { return false; }
            }
          }
        }
      }
    }
  }
  // Executor centre read (non-pocket landings): the written centre
  // pose is the smoothed kernel, which lags the slices — the kernel
  // centre can bury its box in a tread block while every slice rides
  // clear. Judge the exact per-tick poses the executor writes, under
  // the same departure rule as the flat centre read (penetration
  // never past the takeoff baseline + graze): a lip straddle that
  // only exits its standing overlap passes, a kernel that digs a
  // fresh corner (diagonal tread corners, stacked plates) refuses
  // and the lift fallback owns the hop. Lidded pocket landings keep
  // the sliced contract (no centre box can cross a 1-high straddle).
  if (!pocketGate) {
    const centreBase = boxPenDepth(mob, hopPose(hp, 0), hwLat);
    const nT = Math.max(1, Math.ceil(hp.dur * 60));
    for (let i = 1; i <= nT; i++) {
      const t = Math.min(hp.dur, i / 60);
      const p = hopPose(hp, t);
      if (boxPenDepth(mob, p, hwLat) > centreBase) { return false; }
    }
  }
  return true;
}

// Visual pitch of a hop: the body follows its own trajectory —
// profile hops pitch by the tread slope under front/rear extents
// (the straddle pose a sliced pocket crossing is drawn with), flat
// hops pitch by the ballistic tangent atan2(vy, vh). One cap for
// every multi-block climb/descent (~30°): a normal jump reads as
// nose-up on the way up and nose-down coming down, never a rear-up
// leap pose. Single steps (|dy| <= 1) stay level on flat arcs; the
// profile tread slope is geometry, not a leap, and keeps its dy1
// read. Flat pitch ramps in over the first 12% and out over the
// last 15% so takeoff/touchdown never snap.
const HOP_PITCH_CAP = 0.52;
function hopArcPitch(mob, hp, t, base) {
  const dy = hp.toY - hp.fromY;
  if (hp.profile) return Math.max(-0.87, Math.min(0.87, base));
  const k = Math.min(1, Math.max(0, Math.abs(dy) - 1));
  if (k <= 0) return 0;
  const dur = Math.max(1e-3, hp.dur);
  const s = Math.min(1, Math.max(0, t / dur));
  const ss = (x) => { const c = Math.min(1, Math.max(0, x)); return c * c * (3 - 2 * c); };
  const win = ss(s / 0.12) * (1 - ss((s - 0.7) / 0.3));
  const vh = Math.max(0.35, Math.hypot(hp.vx ?? 0, hp.vz ?? 0));
  const vy = (hp.vy0 ?? 0) - GRAVITY * t;
  // Descent pitch is shallower than climb pitch: nose-down rotation
  // swings the head-front point forward into whatever stands behind
  // a 1-deep landing tread — the tangent there is already level by
  // the exit window, so cap the deep-descent read at ~17°.
  const cap = vy >= 0 ? HOP_PITCH_CAP : 0.3;
  const pitch = Math.max(-cap, Math.min(cap, Math.atan2(vy, vh)));
  return pitch * k * win;
}

// Entry ramp for the profile tread-slope pitch: a takeoff whose front
// point is already past the riser plane (a diagonal arrival pressed
// to the corner, aligned only at the face) reads pitch max from tick
// 0 — the rear-up fires at the very end of the approach with no ramp.
// Width grows as the front sits deeper past the plane, so the pressed
// takeoff ramps in over the first stretch of the hop while a
// from-the-window takeoff (front still before the plane, the tread
// switch supplying the ramp) keeps the minimum width and is
// unchanged. Middle ground: both geometries rear up over a similar
// opening fraction of the hop.
function profilePitchRamp(hp, t) {
  const fd = Number.isFinite(hp.frontDist) ? hp.frontDist : CLIMB_FRONT_WINDOW;
  const width = Math.min(0.5, Math.max(0.15, CLIMB_FRONT_WINDOW - fd));
  const s = Math.min(1, Math.max(0, t / Math.max(1e-3, hp.dur)));
  const x = Math.min(1, s / width);
  const entry = x * x * (3 - 2 * x);
  // Exit closure: the tread slope alone can still read max at s→1
  // (rear point not yet over the high tread) and snap to level at
  // touchdown; close the window over the last 15% so the landing is
  // level by construction.
  const y = Math.min(1, Math.max(0, (s - 0.85) / 0.15));
  const exit = 1 - y * y * (3 - 2 * y);
  return entry * exit;
}

// Advance a floating shore-hop: constant horizontal velocity plus gravity —
// a true parabolic jump solved to land exactly on the shore top (the
// horizontal motion may start after a short lift, see shoreExitTarget).
// Returns true on touchdown.
export function stepShoreHop(mob, dt) {
  const hp = mob.hop;
  hp.t += dt;
  const t = Math.min(hp.t, hp.dur);
  const p = hopPose(hp, t);
  mob.pos.x = p.x;
  mob.pos.z = p.z;
  mob.pos.y = p.y;
  const moving = t >= (hp.delay ?? 0);
  mob.vel.x = moving ? hp.vx : 0;
  mob.vel.z = moving ? hp.vz : 0;
  if (hp.profile) {
    const e = 0.002;
    const tA = Math.max(0, t - e), tB = Math.min(hp.dur, t + e);
    mob.vel.y = tB > tA ? (hopPose(hp, tB).y - hopPose(hp, tA).y) / (tB - tA) : 0;
    mob.pitch = hopArcPitch(mob, hp, t, profilePitchAt(hp, p) * profilePitchRamp(hp, t));
  } else {
    mob.vel.y = hp.vy0 - GRAVITY * t;
    mob.pitch = hopArcPitch(mob, hp, t, 0);
  }
  if (hp.t >= hp.dur) {
    mob.hop = null;
    mob.pitch = 0;
    // Fresh touchdown: the servo reads this for a short window to hand
    // the mob onto the 1-wide axis it landed in (mover.js servoTick) —
    // a hop into a lateral mouth lands facing the hop direction, and
    // the way on is the tunnel axis toward the target, not the yaw.
    mob._hopLandT = 2;
    // Travelling direction of the hop just landed: the servo's fresh-
    // touchdown handover turns the mob onto the way on from here
    // (a perpendicular landing in a tunnel must re-face along it).
    mob._hopDirYaw = Math.atan2(hp.toX - hp.fromX, hp.toZ - hp.fromZ);
    mob._hopDirT = 6;
    mob._touchRunYaw = null;
    // A dock-installed climb hop chains tread to tread with no re-arm
    // cool, so a multi-riser flight hops at once instead of grinding a
    // second per tread — yellow, violet and nav alike (the marker is set
    // where the dock installs the hop, one rule for every commit).
    // Every other hop keeps the 1 s cool.
    mob.hopCd = hp.stepClimb === true ? 0 : 1.0;
    mob.pos.x = hp.toX;
    mob.pos.z = hp.toZ;
    mob.pos.y = hp.toY;
    mob.vel.y = 0;
    mob.fallFrom = hp.toY;
    return true;
  }
  return false;
}

// groundBelow memo: the herd re-reads the same columns several times per
// tick (datum + windowed probes per mob, lite spot retries), and a column
// scan is up to `depth` Map reads. The memo is stamped by worldRevision —
// any voxel write, reset or dimension switch bumps it and the cache drops
// whole, so a hit is always the live answer (bulk-write loops bump once
// at their end, before any mob sensing reads). Bounded: full clear past
// GROUND_CACHE_MAX columns.
const GROUND_CACHE_MAX = 16384;
const groundCache = new Map(); // colTopIdx -> Map<(top+100000)*2048+depth, top|null>
let groundCacheRev = -1;
export function groundBelow(px, py, pz, depth = 8) {
  const bx = Math.floor(px), bz = Math.floor(pz);
  const top = Math.floor(py);
  if (worldRevision !== groundCacheRev) {
    groundCache.clear();
    groundCacheRev = worldRevision;
  }
  const cacheable = depth < 2048;
  let inner = null, ikey = 0, ci = 0;
  if (cacheable) {
    ci = colTopIdx(bx, bz);
    ikey = (top + 100000) * 2048 + depth;
    inner = groundCache.get(ci);
    if (inner && inner.has(ikey)) return inner.get(ikey);
  }
  // Vertical datum (see ARCHITECTURE.md): bounded dims stop at the y = 0
  // floor; infinite dims scan below it — the depth cap bounds the cost
  // either way (8 by default; windowed reads pass their own window).
  const stop = dimInfinite() ? top - depth : 0;
  let result = null;
  for (let by = top; by > top - depth && by >= stop; by--) {
    if (isSolidCell(bx, by, bz)) { result = by + 1; break; }
  }
  if (cacheable) {
    if (!inner) { inner = new Map(); groundCache.set(ci, inner); }
    inner.set(ikey, result);
    if (groundCache.size > GROUND_CACHE_MAX) {
      groundCache.clear();
      groundCacheRev = worldRevision;
    }
  }
  return result;
}

// Ground top inside a step window measured from `fromCell`: the
// surface NEAREST the datum wins (+1 tread over the +3 slab top above
// it, datum ground over a stacked plate overhead) — the highest-in-
// window read aliasing an overhead plate for a wide-window climber
// made the step scan hop at the plate through the tread below. Ties
// prefer the higher surface (a riser over a drop at equal distance).
// Callers still validate the returned dy against their own window.
export function groundWindowAt(x, z, fromCell, up, depth = 8) {
  const bx = Math.floor(x), bz = Math.floor(z);
  const lo = dimInfinite() ? fromCell - depth : Math.max(0, fromCell - depth);
  let best = null, bestAbs = Infinity;
  for (let g = Math.max(lo, 1); g <= fromCell + up; g++) {
    if (!isSolidCell(bx, g - 1, bz) || isSolidCell(bx, g, bz)) continue;
    const ady = Math.abs(g - fromCell);
    if (ady <= bestAbs) { best = g; bestAbs = ady; }
  }
  return best;
}

// Windowed ground read: the surface a body at refY stands on, never a
// ceiling overhead. groundBelow scans from refY+1 down, so under any
// lintel in the headroom cell (a 1-high tunnel above all) the first
// solid met is the ceiling and its TOP (refY+2) aliases as "the
// ground" — every windowed compare downstream then refuses a body
// that fits by datum+fit+headroom (the baby villager, stepUp 1, was
// refused every 1x1 tunnel cell the cat's stepUp-5 window waved
// through). When the raw read lands above refY+1, fall back to the
// surface NEAREST the datum inside the step window (groundWindowAt —
// the tunnel floor wins over the slab top); no in-window surface
// keeps the raw read (a riser ahead still reads its top). One rule
// for every level compare: footing, headroom, cell-free, segment,
// datum-flat, shore way-on. `depth` overrides both scans (deep
// liquid reads).
export function windowGroundAt(mob, x, z, refY, depth = null) {
  const datum = Math.floor(refY + 1e-3);
  const upWin = mob.stepUp ?? 0;
  const depthWin = depth ?? stepWindowDepth(upWin, mob.maxDrop ?? 1);
  let g = groundBelow(x, refY + 1, z, depth ?? 8);
  if (g != null && g > refY + 1 + 1e-3) g = groundWindowAt(x, z, datum, upWin, depthWin) ?? g;
  return g;
}

// Uniform void rule — the air-wall hitbox: the core + nose columns (the
// body and the leading head) must stand over legal ground (drop within
// maxDrop of refY). The decorative tail never leads a step — mobs turn,
// never reverse — so it stays out of the void probes: otherwise a tail
// overhanging a dead-end back wall would veto the very steps that walk
// out of it. yaw is injectable so corridor probes can test directions
// other than the current facing.
//
// The head reads against the level the BODY lands on, not against the
// takeoff. A staircase is one tread deep, so the snout reaches the next
// tread — one level below the tread the body steps onto — long before
// the body gets there. Bounding the head by the takeoff made every
// staircase read as a cliff two levels down: the stair walker stalled on
// the first tread, and the deflection that guards the drive slid it
// sideways instead (the left/right parasite turns). Bounding the head by
// the landing level keeps it hanging over the next tread, exactly as it
// does when a body walks down a flight. The body itself still obeys
// maxDrop from the takeoff, so a cliff, a pit and a ledge still refuse.
export function footingOkAt(mob, x, z, refY, yaw, noseAlong = null, edge = false) {
  const nose = noseAlong ?? mob.nose.along;
  const gCore = windowGroundAt(mob, x, z, refY);
  if (gCore == null) {
    // A corner crossing steps off the tread: the void under the body is
    // the way down, not a wall.
    if (!edge) return false;
    return true;
  }
  if (!dropAllowed(refY, gCore, mob.maxDrop, mob.stepUp ?? 0)) return false;
  if (!nose) return true;
  const nx = x + Math.sin(yaw) * nose, nz = z + Math.cos(yaw) * nose;
  const gNose = windowGroundAt(mob, nx, nz, refY);
  if (gNose == null) return edge;
  if (gNose > refY + (mob.stepUp ?? 0) + 1e-3) return false;
  // At most maxDrop below the level the body lands on: one tread further.
  if (refY - gNose > mob.maxDrop + (refY - gCore) + 1e-3) return false;
  return true;
}

// Does the snout hang over a drop? The servo reads the same way: a nose
// over a drop must not turn the air-wall guard into a solid wall.
export function noseOverDrop(mob, x, z, yaw, tol = 0) {
  const dx = Math.sin(yaw), dz = Math.cos(yaw);
  const reach = mob.nose.along;
  const steps = Math.max(1, Math.ceil(reach / 0.25));
  for (let i = 1; i <= steps; i++) {
    const t = reach * i / steps;
    // Tolerance is opt-in (noseBlockedAt passes 0.05): groundBelow
    // returns the integer cell top while a standing mob rides at
    // top+0.01 (support offset) or top+0.001 (spawn) — an exact compare
    // reads every standing nose as over a drop, which silently disarmed
    // the dead-end nose gate for any mob whose pos.y was fractional.
    // The soft-nose caller keeps the exact historical read.
    const g = windowGroundAt(mob, x + dx * t, z + dz * t, mob.pos.y);
    if (g == null || Math.abs(g - mob.pos.y) > tol) return true;
  }
  return false;
}

export function footingOk(mob, x, z, refY) {
  return footingOkAt(mob, x, z, refY, mob.yaw);
}

// Headroom over the core + nose columns at their own ground (tail excluded
// like above): a narrow pillar under the nose on the lower step blocks the
// descent like a wall.
export function headroomOkAt(mob, x, z, refY, yaw, noseAlong = null, edge = false) {
  const nose = noseAlong ?? mob.nose.along;
  for (let i = 0; i < 2; i++) {
    const along = i === 0 ? 0 : nose;
    const cx = x + Math.sin(yaw) * along, cz = z + Math.cos(yaw) * along;
    // Windowed read (windowGroundAt): a lintel in the headroom cell
    // must not become "the ground" whose headroom then fails.
    const g = windowGroundAt(mob, cx, cz, refY);
    // A corner crossing hangs over the void: there is no floor to clear.
    if (g == null) { if (edge) continue; return false; }
    if (!centerHeadroom(cx, g, cz, mob.h)) return false;
  }
  return true;
}

export function headroomOk(mob, x, z, refY) {
  return headroomOkAt(mob, x, z, refY, mob.yaw);
}

// Diagonal sweep clearance: a body driven straight oblique from one cell
// centre to a diagonal neighbour's crosses the shared corner point, so
// either corner square can flank the body at body height — a corner cell
// that reads walkable at its own ground level (a lower tread, a standable
// top) may still carry a solid flank inside the swept band (the spiral's
// central column beside lower treads). Refuse the diagonal when any solid
// overlaps the swept band [min(levelA, levelB), max + h] along the
// diagonal, sampled at quarter points with the body box (the midpoint is
// exactly the shared corner). Wide treads never sweep: they walk
// axis-separated, row then column at the takeoff level, so only corner
// (lone-tread, vector-driven) diagonals read this — callers gate on
// treadWide below. Body only, like walkable; the nose stays out the same
// way. Pure, fixed sample order: plans stay deterministic.
export function diagonalSweepFree(mob, ax, az, levelA, bx, bz, levelB) {
  const dx = bx - ax, dz = bz - az;
  if (!dx || !dz) return true;
  const lo = Math.min(levelA, levelB), hi = Math.max(levelA, levelB);
  for (const t of [0.25, 0.5, 0.75]) {
    const px = ax + 0.5 + dx * t, pz = az + 0.5 + dz * t;
    for (let py = Math.floor(lo); py <= Math.floor(hi); py++) {
      if (aabbIntersectsSolid(px, py, pz, mob.hw, mob.h)) return false;
    }
  }
  return true;
}

// The diagonal crossing law, one place: the body sweeps the shared corner
// clear (above) AND the footprint finds support at the segment ends and
// the corner point (the two diagonal quadrants carry it there —
// any-column rule; a corner cell over void/drop contributes nothing).
// Callers add their own datum-flat conditions (rail topology in
// onewide.js, stance levels in moves.js); a float-driving body skips the
// support samples (buoyancy is its support). segmentWalkable's seam
// exemption is the t=0.5 sample of this same read at a single point.
export function diagSweepSupportOk(mob, ax, az, level, bx, bz) {
  if (!diagonalSweepFree(mob, ax, az, level, bx, bz, level)) return false;
  if (mobFloatDrive(mob)) return true;
  const dx = bx - ax, dz = bz - az;
  for (const t of [0, 0.5, 1]) {
    if (!hasSupport(ax + 0.5 + dx * t, level, az + 0.5 + dz * t, mob.hw)) return false;
  }
  return true;
}

// Whole-step water entry for a float-capable mover still on dry land: each
// of the core and nose columns validates either dry (ground within drop,
// headroom clear) or floating (surface at most a block above the feet and
// at most one below — the datum wet window of supportCellAt, whose float
// cell sits a full cell below the dry tread mid-to-mid — with headroom fit
// at the float level). Deep water needs no floor: buoyancy is the support,
// and a dry pit beside water keeps reading as a pit since each column
// keeps its own rule. The hull itself stays checked at the current dry
// level by the caller, so walking onto the edge never clips: the descent
// below the bank top happens through the vertical plane once the body
// overlaps water.
export function floatEntryOkAt(mob, x, z, refY, yaw, noseAlong = null) {
  const nose = noseAlong ?? mob.nose.along;
  for (let i = 0; i < 2; i++) {
    const along = i === 0 ? 0 : nose;
    const cx = x + Math.sin(yaw) * along, cz = z + Math.cos(yaw) * along;
    const surface = waterSurfaceTopAt(cx, cz, 0.05, refY + mob.h + 1);
    if (surface != null && surface >= refY - 1 - SWIM_LEVEL_EPS && surface <= refY + 1 + SWIM_LEVEL_EPS) {
      if (!centerHeadroom(cx, floatTargetY(surface, mob.h), cz, mob.h)) return false;
      continue;
    }
    const g = windowGroundAt(mob, cx, cz, refY);
    if (g == null || !dropAllowed(refY, g, mob.maxDrop ?? 1)) return false;
    if (!centerHeadroom(cx, g, cz, mob.h)) return false;
  }
  return true;
}

// A whole cell walks at its own level: the body fits, the head has room,
// the feet are dry. One rule behind the step scan (stairs.js) and the
// tread-width read below, so both agree on what fits.
export function cellFitsLevel(mob, cx, cy, cz) {
  const x = cx + 0.5, z = cz + 0.5;
  if (aabbIntersectsSolid(x, cy, z, mob.hw, mob.h)) return false;
  if (!centerHeadroom(x, cy, z, mob.h)) return false;
  if (isLiquid(getBlock(cx, Math.floor(cy), cz))) return false;
  return true;
}

// Tread width across the travel axis: a tread flanked at the same level
// by at least one fitting neighbour cell is WIDE (two blocks or more) —
// the mob turns to take it perpendicularly and walks it axis-separated, so
// it never sweeps a corner. A lone tread is a corner tread — driven
// straight oblique, never blocked on the corner. Shared by the flight
// builder (stairs.js) and the planner (nav.js) so both agree on which
// diagonals sweep.
export function treadWide(mob, cx, cz, level, yaw) {
  const px = Math.cos(yaw), pz = -Math.sin(yaw);
  for (const s of [1, -1]) {
    const nx = Math.round(cx + px * s), nz = Math.round(cz + pz * s);
    if (nx === cx && nz === cz) continue;
    const g = windowGroundAt(mob, nx + 0.5, nz + 0.5, level);
    if (g == null || Math.abs(g - level) > 1e-3) continue;
    if (!cellFitsLevel(mob, nx, g, nz)) continue;
    return true;
  }
  return false;
}

// Whole-cell walkability for branch classification. One rule, wet or dry:
// commits never read liquid as an obstacle — for float-capable movers any
// water volume counts as traversable, whatever its height (wading, rising
// and sinking are execution business: stepper, float plane, liquid-column
// regime — never commit geometry). Named exceptions only:
//   (1) capability gate — non-float-capable mobs keep the dry wall rule;
//   (2) contact-lottery veto — a ride/ignore draw re-walls the water until
//       stuck re-picks;
//   (3) solid overlap — rock is rock, lids included (no headroom, no match;
//       the regime drifts under lids, commits never aim through one).
// Dry cells keep the strict legacy rule (legal drop, headroom), so a
// staircase never passes for a tunnel mouth. Floating-blind reads pass
// floating = true so flooded geometry detects like dry geometry. The step
// mode (step = true) counts datum support including step up/down, so
// bank-level mouths draw with no hop-aware special case; lateral reads
// (walls, rails, census) keep up = 0, so banks stay wall faces to parade.
// Wall sensing keeps the live float drive, so banks still latch.
export function makeCellFree(mob, floating = false, step = false, flat = false) {
  const floatDrive = floating && mobCanFloat(mob);
  const up = step ? effStepUp(mob) : 0;
  return (bx, bz) => {
    const refY = mob.pos.y;
    if (flat) {
      // Topology only (1-wide classification): free means standable at
      // EXACTLY the commit datum — dry tread at the datum, or a water
      // surface riding at the datum cell. Any level change reads
      // blocked: a wall in the body column, a step up, or a drop of ANY
      // depth (no maxDrop legality — classification is not execution).
      // So a muret top, a ledge strip and a tunnel read alike: blocked
      // on both flanks, free only along the strip.
      const fromCell = commitStanceCellY(mob);
      const s = supportCellAt(mob, bx + 0.5, bz + 0.5, fromCell, 0);
      return s != null && s.cell === fromCell && (s.dry === true || floatDrive);
    }
    if (floatDrive) {
      // Datum support first (dry bank as step up +1, flush runs, sunken
      // water as step down -1, rise entries as flat), then tall water above
      // the datum window as plain traversable volume (the mob wades or
      // rises through it — the window belongs to execution, never to
      // commit geometry): the hull must still fit at the current level,
      // exactly like the stepper's own pose gate.
      if (datumSupportAt(mob, bx + 0.5, bz + 0.5, up) != null) return true;
      if (isLiquid(getBlock(bx, Math.floor(refY), bz)) &&
        !aabbIntersectsSolid(bx + 0.5, refY, bz + 0.5, mob.hw, mob.h) &&
        centerHeadroom(bx + 0.5, refY, bz + 0.5, mob.h)) return true;
    }
    for (let by = Math.floor(refY); by <= Math.floor(refY + mob.h - 1e-4); by++) {
      if (isSolidCell(bx, by, bz)) return false;
    }
    // Feet-row water already returned above when reachable; anything wet
    // left here is out of the datum window with no volume fit — and always
    // a wall for a dry mover. Falls through to
    // the strict rule below, so stairs never read as mouths.
    if (!floatDrive && isLiquid(getBlock(bx, Math.floor(refY), bz))) return false;
    const g = windowGroundAt(mob, bx + 0.5, bz + 0.5, refY);
    if (g == null) return false;
    // The cell rule stays strict: a cell one level below the feet reads
    // as unwalkable, so a staircase never passes for a tunnel mouth (the
    // entry scan would draw the stairs as a hole to walk into).
    if (!dropAllowed(refY, g, mob.maxDrop, mob.stepUp ?? 0)) return false;
    return centerHeadroom(bx + 0.5, g, bz + 0.5, mob.h);
  };
}

// Solid-only wall test over the body column (no liquid/ground clauses): a
// 1-high fence reads as a wall, water and drops never do. Feeds the 2-wide
// mouth detector, whose flanks must be solid, never merely unwalkable.
// dy lifts the read span (entry scan from the water reads flanks at bank
// level: the wall a bank door cuts through stands above the swim body,
// while open shorelines and pool stones below it must not count).
export function makeCellSolid(mob, dy = 0) {
  return (bx, bz) => {
    const refY = mob.pos.y + dy;
    for (let by = Math.floor(refY); by <= Math.floor(refY + mob.h - 1e-4); by++) {
      if (isSolidCell(bx, by, bz)) return true;
    }
    return false;
  };
}

// Tall-flank solidity for afloat entry scans: solid over the swim span AND
// over the step-up span (a bank door cuts a wall standing two high — deck
// plus wall — while pool stones and open shores stand one high at most, so
// they never count as door flanks). Dry scans keep the single-span rule.
export function makeCellSolidTall(mob) {
  const base = makeCellSolid(mob), up = makeCellSolid(mob, 1);
  return (bx, bz) => base(bx, bz) && up(bx, bz);
}

// One unified blocked predicate: solid overlap OR illegal ground under the
// body circles OR missing headroom. Corridor probes and the stepper share
// it, so air walls (drop > maxDrop) and physical walls read identically.
// footNose overrides the circle offset for the void probes: the corridor
// classifier passes 0 (body-only direction sensing, so 1-cell arms ending
// in a wall still read open), the drive passes the real nose reach.
// soft turns the nose into a soft probe (the step commit only): a snout
// hanging over a drop never vetoes, and a wall BESIDE it is a graze, not
// a block — so a mob rounds a newel post instead of stalling on its
// snout. A wall straight ahead still stops the body.
// edge lets the body columns pass over a VOID (no ground at all) instead
// of reading it as an air wall: the corner crossing of a staircase
// (stairs.js) steps off the tread and drops onto the next one, so the
// void under the crossing is the way, not a wall. Only the void is
// relaxed — solids stay exact, and the drop limit still applies to the
// columns that do have ground.
export function makeStepOk(mob, supported, floating, noseAlong, yaw, footNose = null, hwShrink = 0, soft = false, edge = false, noseShrink = null) {
  const foot = footNose ?? noseAlong;
  const hw = hwShrink > 0 ? Math.max(0.05, mob.hw - hwShrink) : mob.hw;
  // Same shrink on the nose disc (passing only): at noseAlong 0 the disc
  // sits inside the body box, so an unshrunk nose would veto the very
  // shoulder graze the shrunk body allows. shrink 0 keeps legacy exact.
  // noseShrink relaxes only the snout (a violet walks through a
  // few-centimetre jamb shave instead of grinding to a halt on it) while
  // the body stays exact; null follows the body shrink as before.
  const nr = noseShrink != null ? Math.max(0.05, mob.nose.r - noseShrink)
    : (hwShrink > 0 ? Math.max(0.05, mob.nose.r - hwShrink) : mob.nose.r);
  const floatDrive = floating && mobCanFloat(mob);
  return (nx, nz) => {
    const wallLim = mobXZLimit(mob.dim ?? "over", mob.pos.y);
    if (wallLim != null) {
      const lim = wallLim - hw;
      if (nx < -lim || nx > lim || nz < -lim || nz > lim) return false;
    }
    // Floating movers keep every physical check: bodies and noses never
    // enter rock. Only the support rule changes from dry ground to a
    // reachable float level — or, for any floater, to a plain air exit
    // over a real landing (pools drain like columns, no drop limit).
    let y = mob.pos.y;
    let floatStep = false;
    let destLidded = false;
    if (floatDrive && mob.liquid == null) {
      const fl = floatLevelAt(mob, nx, nz, mob.pos.y);
      if (fl) {
        y = fl.y;
      } else if (liquidLandingBelow(mob, nx, nz, mob.pos.y) != null) {
        // Lateral air exit over a real landing: the pose-at-level gate
        // below owns it (the hull must fit at the current level), then
        // gravity takes over once dry — the same boundary fall as the
        // column regime instead of a refusal at the pool rim.
        floatStep = true;
      } else {
        return false;
      }
    } else if (floatDrive) {
      // Column regime: drift level under a lid, cruise tolerance at the
      // current ride (buoyancy owns the depth), or a free lateral air exit
      // over any real landing — the column always drains, no drop limit.
      const fl = liquidDriftLevelAt(mob, nx, nz, mob.pos.y);
      // Destination wet reads the nose disc too: a long snout wets
      // the column (and commits) while the footprint still stands
      // dry on the bank — centre-only reads would stall the entry
      // stride one step short of the water forever.
      const destWet = liquidOverlapAt(nx, mob.pos.y, nz, 0.05, mob.h)
        || liquidOverlapAt(nx + Math.sin(yaw) * noseAlong, mob.pos.y, nz + Math.cos(yaw) * noseAlong, mob.nose.r, mob.h);
      if (fl) {
        y = fl.y;
        floatStep = true;
        destLidded = fl.y < floatTargetY(fl.surface, mob.h) - 1e-3;
      } else if (destWet) {
        floatStep = true;
      } else if (liquidLandingBelow(mob, nx, nz, mob.pos.y) != null) {
        floatStep = true;
      } else {
        return false;
      }
    }
    // The body rides at pos.y mid-stride, so the whole-body fit at the
    // CURRENT level is the physical gate — a lid ahead (destination ride
    // below the current level) holds the stride until the vertical plane
    // dips the body, and a lid boundary (destination ride above while the
    // hull straddles the lid column) steps at the current level and rises
    // once clear. Without it the stride would clip the lid mid-move.
    // Pose-at-ride only under the regime; legacy reads the ride directly.
    // The lid graze height (liquidcolumn LID_GRAZE) applies only to an
    // actual drift pose — destination drift, or the current ride
    // already drifting under a lid: a drift top-grazes the ceiling
    // cell by construction, and full-height reads would refuse every
    // stride of a legal drift. Everywhere else the fit stays exact.
    const gx = nx + Math.sin(yaw) * noseAlong, gz = nz + Math.cos(yaw) * noseAlong;
    // Soft-probe disc centre: pulled back under the lip front cap
    // when the disc centre itself sits past it (see the soft branch
    // below) — fitAt reads this disc so the float fit and the soft
    // drive gate are one contract, not two.
    const rLip = Math.max(0.05, mob.nose.r - lipGraze(mob));
    const effAlong = soft && noseAlong + rLip > 0.99
      ? Math.max(0, 0.85 - (nr + 0.03))
      : noseAlong;
    const fgx = nx + Math.sin(yaw) * effAlong, fgz = nz + Math.cos(yaw) * effAlong;
    // The nose reaches the lid cell before the centre does: a drift
    // ride at the nose destination counts as lidded too.
    if (mob.liquid != null && !destLidded) {
      const nfl = liquidDriftLevelAt(mob, gx, gz, mob.pos.y);
      destLidded = nfl != null && nfl.y < floatTargetY(nfl.surface, mob.h) - 1e-3;
    }
    // No dest graze-legal read: the graze shaves the top band, so any
    // pose whose only overlap is a top sliver against a side wall
    // would read graze-legal too — entering a graze pose by translation
    // stays governed by the drift reads above. The graze-legal read
    // below (current pose only) lets a body already in a drift pose
    // stride out of it at the graze height instead of freezing.
    if (floatStep) {
      // Current-pose lidded read: the lid target scans body+nose discs,
      // so a nose already reaching into the lid cell counts even when
      // the centre column is still dry bank (its ride reads natural).
      // Tail overlap counts too: at a tunnel mouth the centre has
      // crossed onto dry bank while the body footprint still spans
      // the lid-capped water cell behind it.
      const nowLidded = mob.liquid != null
        && (liquidLidTargetAt(mob, yaw) != null || liquidFootprintLidded(mob)
          || lidGrazeLegalAt(mob.pos.x, mob.pos.y, mob.pos.z, mob.hw, mob.h));
      const hEff = (destLidded || nowLidded) ? liquidGrazeHeight(mob.h) : mob.h;
      const fitAt = (yy) => !aabbIntersectsSolid(nx, yy, nz, hw, hEff)
        && !aabbIntersectsSolid(fgx, yy, fgz, nr, hEff);
      if (!fitAt(mob.pos.y)) return false;
      if (!fitAt(y)) y = mob.pos.y;
      if (centerHeadroom(nx, y, nz, hEff)) return true;
      // Contact slide: an already-touching floating hull may hold its line
      // or ease off the contact, never deepen it.
      const cur = bodyOverlapDepth(mob.pos.x, y, mob.pos.z, hw, hEff);
      if (cur <= 1e-9) return false;
      const cand = bodyOverlapDepth(nx, y, nz, hw, hEff);
      if (cand > cur + 1e-9) return false;
      return centerHeadroom(nx, y, nz, hEff);
    }
    if (aabbIntersectsSolid(nx, y, nz, hw, mob.h)) return false;
    // Soft nose (the step commit): a snout hanging over a drop never vetoes
    // and a wall BESIDE it is a graze, not a block — the mob rounds a newel
    // post instead of stalling on its snout. A wall straight ahead still
    // stops the body. Probed at the step level (the float level afloat),
    // like every other disc check here.
    if (soft) {
      // The soft disc centre pulls back when the disc centre itself
      // sits past the lip front cap (noseDiscForAllow's trigger): a
      // long snout would otherwise veto the stride before the dock
      // can install the hop the landing fit already admitted — the
      // drive and the landing read one graze contract. The pulled
      // front caps at 0.85 ahead of the candidate (not 0.99): on a
      // diagonal the disc meets the next tread's corner cell well
      // before its front reaches the cap along the heading, and the
      // side overlap past the grace would stall the turn short of
      // dock range. Short snouts (front already under the cap) keep
      // the exact centre, bit-identical.
      const ex = fgx, ez = fgz;
      if (!noseOverDrop(mob, nx, nz, yaw) &&
        noseHitsSolid(ex, y, ez, nr + 0.03, mob.h, Math.sin(yaw), Math.cos(yaw), SOFT_NOSE_GRACE)) return false;
    } else if (noseShrink != null) {
      // Entry-style shrunk probe: centre pulls back under the same
      // front cap as the lip disc (noseDiscForAllow) — a long snout's
      // disc centre alone crosses the far bank before the body can
      // reach arrival radius of the slot, deadlocking the push.
      const effAlongN = Math.min(noseAlong, Math.max(0, 0.99 - nr));
      if (aabbIntersectsSolid(nx + Math.sin(yaw) * effAlongN, y, nz + Math.cos(yaw) * effAlongN, nr, mob.h)) return false;
    } else if (aabbIntersectsSolid(gx, y, gz, nr, mob.h)) return false;
    if (floatDrive) {
      if (centerHeadroom(nx, y, nz, mob.h)) return true;
      // Contact slide: an already-touching floating hull may hold its line
      // or ease off the contact, never deepen it — the swimmer walks
      // itself off a grazed bank instead of beaching there.
      const cur = bodyOverlapDepth(mob.pos.x, y, mob.pos.z, hw, mob.h);
      if (cur <= 1e-9) return false;
      const cand = bodyOverlapDepth(nx, y, nz, hw, mob.h);
      if (cand > cur + 1e-9) return false;
      return centerHeadroom(nx, y, nz, mob.h);
    }
    // Unified water-blind entry for float-capable movers still on dry land:
    // validate the whole step (core + nose columns) with buoyancy as
    // support, so water reads as free instead of a floor-depth air wall.
    // The hull itself stays checked at the current dry level above, so
    // walking onto the edge never clips: the descent below the bank top
    // happens through the vertical plane once the body overlaps water.
    // Deterministic: reachable surface-level water is simply entered
    // (tall columns/lids belong to liquidcolumn.js, armed upstream).
    if (!floating && mobCanFloat(mob)
      && floatEntryOkAt(mob, nx, nz, mob.pos.y, yaw, foot)) return true;
    // Bounded drift, gated on the takeoff level: legal descents keep
    // their glide, falls over void drop straight from the first tick.
    if (!supported) {
      return mob.fallFrom - mob.pos.y <= mob.maxDrop + 1e-3 && footingOkAt(mob, nx, nz, mob.fallFrom, yaw, foot, edge);
    }
    if (!footingOkAt(mob, nx, nz, mob.pos.y, yaw, foot, edge)) return false;
    return headroomOkAt(mob, nx, nz, mob.pos.y, yaw, foot, edge);
  };
}

export function turnTo(mob, dt, rate = TURN_RATE) {
  const d = normYaw(mob.yawTarget - mob.yaw);
  mob.yaw += clamp(d, -rate * dt, rate * dt);
}

// Facing-first search for a free landing spot at level g: forward steps
// first (the descent direction), then diagonals, sides, back. Supported
// spots win; a merely-free spot still beats hovering (the fall resumes
// next tick). Rare path — only runs when the straight snap below would
// bury the body. The horizontal shift glides (at most one stride per tick,
// vertical landing settle stays exact), never snaps: a far spot walks the
// body over instead of teleporting it.
export function landUnwedged(mob, g, dt = null) {
  const fx = Math.sin(mob.yaw), fz = Math.cos(mob.yaw);
  const dirs = [
    [fx, fz],
    [fx * 0.7 + fz * 0.7, fz * 0.7 - fx * 0.7], [fx * 0.7 - fz * 0.7, fz * 0.7 + fx * 0.7],
    [fz, -fx], [-fz, fx], [-fx, -fz],
  ];
  const stride = dt != null ? Math.max(1e-4, (mob.speed ?? 1) * dt) : Infinity;
  for (let pass = 0; pass < 2; pass++) {
    for (const [dx, dz] of dirs) {
      for (const d of [0.15, 0.3, 0.45]) {
        const cx = mob.pos.x + dx * d, cz = mob.pos.z + dz * d;
        if (aabbIntersectsSolid(cx, g, cz, mob.hw, mob.h)) continue;
        if (pass === 1 || (hasSupport(cx, g, cz, mob.hw) && footingOk(mob, cx, cz, g))) {
          const dist = Math.hypot(cx - mob.pos.x, cz - mob.pos.z);
          if (dist > stride) {
            // Glide a stride toward the spot when it holds at the current
            // height too; else hold — the next tick continues the walk.
            const ix = mob.pos.x + (dx * d * stride) / dist;
            const iz = mob.pos.z + (dz * d * stride) / dist;
            if (!aabbIntersectsSolid(ix, mob.pos.y, iz, mob.hw, mob.h)) {
              mob.pos.x = ix;
              mob.pos.z = iz;
            }
            return;
          }
          mob.pos.x = cx;
          mob.pos.z = cz;
          if (pass === 0) mob.pos.y = g;
          return;
        }
      }
    }
  }
}

// Axis-separated clamped move: each axis takes the full step when legal,
// else halves toward the blocker. Free moves cost one predicate call;
// only refused steps pay the extra probes.
export function moveClamped(mob, nx, nz, stepOk) {
  let dx = nx - mob.pos.x;
  for (let i = 0; i < 4; i++) {
    const t = mob.pos.x + dx;
    if (stepOk(t, mob.pos.z)) { mob.pos.x = t; break; }
    dx /= 2;
  }
  let dz = nz - mob.pos.z;
  for (let i = 0; i < 4; i++) {
    const t = mob.pos.z + dz;
    if (stepOk(mob.pos.x, t)) { mob.pos.z = t; break; }
    dz /= 2;
  }
}

// Vector clamped move for the corridor servo: the full step is tested as
// one vector, then halved toward the blocker. Unlike the axis-separated
// wander move this never stair-steps around L corners.
export function moveVector(mob, nx, nz, stepOk) {
  const dx = nx - mob.pos.x, dz = nz - mob.pos.z;
  for (let i = 0; i < 5; i++) {
    const s = 1 / 2 ** i;
    const tx = mob.pos.x + dx * s, tz = mob.pos.z + dz * s;
    if (stepOk(tx, tz)) { mob.pos.x = tx; mob.pos.z = tz; return s; }
  }
  return 0;
}

// Descent gate for servo steps (R0b pit guard): the unified probe allows
// legal drops, but a descent the mob can never climb back out of (no
// step-up) is a trap — refuse steps down into a local minimum (pit) while
// letting ramps (walkable continuation at the lower level) and liquid
// entries (swim/float takes over) through. Flat ground short-circuits
// untouched. A liquid-regime floater stepping out over a real landing
// (ground or water at any depth) is never a pit: the column always drains.
export function descendOk(mob, nx, nz) {
  if (mob.liquid != null && liquidLandingBelow(mob, nx, nz, mob.pos.y) != null) return true;
  const g = windowGroundAt(mob, nx, nz, mob.pos.y);
  if (g == null || g >= mob.pos.y - 1e-3) return true;
  for (let by = Math.floor(g); by <= Math.floor(mob.pos.y); by++) {
    if (isLiquid(getBlock(Math.floor(nx), by, Math.floor(nz)))) return true;
  }
  const dirs = [[1, 0], [-1, 0], [0, 1], [0, -1]];
  for (const [dx, dz] of dirs) {
    const cx = Math.floor(nx) + dx + 0.5, cz = Math.floor(nz) + dz + 0.5;
    if (aabbIntersectsSolid(cx, g, cz, mob.hw, mob.h)) continue;
    const gg = windowGroundAt(mob, cx, cz, g);
    if (gg == null || Math.abs(gg - g) > 1e-3) continue;
    if (!centerHeadroom(cx, gg, cz, mob.h)) continue;
    return true;
  }
  return false;
}

// Segment walkability: the whole heading+dist strides legal — body fits
// at 0.5 m samples (overlapping coverage: 0.5 step < 0.64 body, no blind
// spots at voxel scale) with chained legal steps (up at most stepUp,
// down at most maxDrop per sample, same dropAllowed as the stepper),
// dry feet at the destination (water en route stays swimmable for float
// walkers). The `ground` mode (ordinary picks) rejects every dry level
// change instead: level changes are taken only through a qualified
// step commit (stairs.js) or a route commit (nav/entry). One shared
// validation behind the farm picker and roam commits: picked targets
// never aim through walls, over cliffs, or uphill, so fences, house
// walls, and troughs bound targets emergently — no pen fork.
//
// Float-capable movers additionally validate mixed dry/water segments:
// water samples must hold a continuous reachable float level (drift level
// under a lid), dry-to-water entries must stay within the buoyant
// transition, water-to-dry steps must land on a shore at most at the water
// surface level, and wet-to-air samples may be plain lateral air exits
// (the same rule the stepper allows) whose landing carries the rest of
// the segment at its own level.
export function segmentWalkable(mob, x0, z0, x1, z1, ground = false) {
  const floatCapable = mobCanFloat(mob);
  const dist = Math.hypot(x1 - x0, z1 - z0);
  const steps = Math.max(1, Math.ceil(dist / 0.5));
  let prevG = windowGroundAt(mob, x0, z0, mob.pos.y);
  const startFloat = floatCapable ? liquidDriftLevelAt(mob, x0, z0, mob.pos.y) : null;
  if (prevG == null && !startFloat) return false;
  let prevWet = startFloat != null;
  let prevSurface = startFloat?.surface ?? null;
  let prevY = startFloat?.y ?? mob.pos.y;
  for (let i = 1; i <= steps; i++) {
    const t = i / steps;
    const x = x0 + (x1 - x0) * t, z = z0 + (z1 - z0) * t;
    const fl = floatCapable ? liquidDriftLevelAt(mob, x, z, prevY) : null;
    if (fl && prevWet && Math.abs(fl.surface - prevSurface) > 1e-3) return false;
    if (fl) {
      // Water en route only needs a continuous level surface with headroom:
      // the hull may graze a bank while crossing (the drive's contact slide
      // resolves it), so no body-fit veto here.
      if (!centerHeadroom(x, fl.y, z, mob.h)) return false;
      prevWet = true;
      prevSurface = fl.surface;
      prevY = fl.y;
      continue;
    }
    if (prevWet && floatCapable) {
      // Wet-to-air sample: a plain lateral air exit when the body fits the
      // sample column at the ride level and a real landing sits below —
      // but only past the step-down bound (or onto water): small drops
      // stay on the legacy shore-hop path. Shore samples whose column
      // refuses the ride-level fit fall through to the dry sample rule
      // (the shore clause below reads them).
      const landing = liquidLandingBelow(mob, x, z, prevY);
      const deep = landing != null
        && (landing.wet || landing.y < prevY - (mob.maxDrop ?? 1) - 1e-3);
      if (deep
        && !aabbIntersectsSolid(x, prevY, z, mob.hw, mob.h)
        && centerHeadroom(x, prevY, z, mob.h)) {
        prevWet = landing.wet;
        prevSurface = landing.wet ? landing.surface : null;
        prevY = landing.y;
        if (!landing.wet) prevG = landing.y;
        continue;
      }
    }
    if (aabbIntersectsSolid(x, prevY, z, mob.hw, mob.h)) return false;
    const g = windowGroundAt(mob, x, z, prevY);
    if (g == null) {
      // Seam corner sample: ONLY a sample landing (near-)exactly on the
      // corner point of a gated diagonal seam — the sample floors into
      // a lateral void corner cell there (for +x/−z headings) — passes,
      // and only when the segment runs diagonal and BOTH diagonal
      // quadrant cells stand at the datum (the footprint's support at
      // the corner point, cf. diagSweepSupportOk's mid sample). Every
      // other void sample refuses exactly as before.
      const sdx = Math.sign(x - x0), sdz = Math.sign(z - z0);
      const cxc = Math.round(x), czc = Math.round(z);
      const onCorner = Math.abs(x - cxc) < 0.01 && Math.abs(z - czc) < 0.01;
      const axq = sdx > 0 ? cxc - 1 : cxc, azq = sdz > 0 ? czc - 1 : czc;
      const bxq = sdx > 0 ? cxc : cxc - 1, bzq = sdz > 0 ? czc : czc - 1;
      if (prevWet || !sdx || !sdz || !onCorner
        || windowGroundAt(mob, axq + 0.5, azq + 0.5, prevG) !== prevG
        || windowGroundAt(mob, bxq + 0.5, bzq + 0.5, prevG) !== prevG) return false;
      continue;
    }
    if (prevWet) {
      // Water-to-dry exit: only a shore at most at the water surface level
      // is plannable; the executor performs the physical hop onto it.
      if (prevSurface == null || g > prevSurface + SHORE_EXIT_EPS) return false;
    } else if (ground && Math.abs(g - prevG) > 1e-3) {
      // Ground mode (ordinary picks): any dry level change reads as a
      // wall — level changes are taken only through a qualified step
      // commit (stairs.js) or a route commit (nav/entry), never by
      // aiming a stride across a lip.
      return false;
    } else if (g > prevG + (mob.stepUp ?? 0) + 1e-3 || prevG - g > mob.maxDrop + 1e-3) {
      return false;
    }
    prevG = g;
    prevWet = false;
    prevSurface = null;
    prevY = g;
    if (!centerHeadroom(x, g, z, mob.h)) return false;
  }
  return true;
}

// Shared stride target: random heading (or the given one) + stride length,
// first validating (destination rules plus the whole segment). Single pick
// path for the farm picker and roam commits. The range defaults to the
// wander stride (4–10 m); lane-drop follow-throughs pass a shorter one so
// a mob can commit a step or two out of a mouth instead of re-deciding.
export function strideTarget(mob, heading = null, rand = Math.random, minD = WANDER_MIN, maxD = WANDER_MAX, ground = true) {
  const floatCapable = mobCanFloat(mob);
  for (let t = 0; t < 12; t++) {
    const h = heading ?? rand() * Math.PI * 2;
    const dist = minD + rand() * (maxD - minD);
    const sx = Math.floor(mob.pos.x + Math.sin(h) * dist) + 0.5;
    const sz = Math.floor(mob.pos.z + Math.cos(h) * dist) + 0.5;
    const gy = windowGroundAt(mob, sx, sz, mob.pos.y);
    let destOk = gy != null
      && (!ground || Math.abs(gy - commitStanceCellY(mob)) <= 1e-3)
      && dropAllowed(mob.pos.y, gy, mob.maxDrop ?? 1, mob.stepUp ?? 0)
      && !isLiquid(getBlock(Math.floor(sx), gy, Math.floor(sz)))
      && centerHeadroom(sx, gy, sz, mob.h);
    if (!destOk && floatCapable) {
      // Wet destinations validate through the floating rules; dry
      // destinations that fail the dry drop rule are left to the mixed
      // segment validator, which admits only legal shore exits.
      const fl = floatLevelAt(mob, sx, sz, mob.pos.y);
      if (fl && !aabbIntersectsSolid(sx, fl.y, sz, mob.hw, mob.h)
        && centerHeadroom(sx, fl.y, sz, mob.h)) {
        destOk = true;
      } else if (gy != null && !isLiquid(getBlock(Math.floor(sx), gy, Math.floor(sz)))
        && centerHeadroom(sx, gy, sz, mob.h)) {
        destOk = true;
      }
    }
    if (!destOk) continue;
    if (!segmentWalkable(mob, mob.pos.x, mob.pos.z, sx, sz, ground)) continue;
    return { x: sx, z: sz };
  }
  return null;
}

// Vertical plane: shared buoyancy on liquids (core/floatability.js — the
// same rise acceleration, near-surface spring, and overshoot pop as the
// player swim), stand when supported, otherwise gravity — every descent
// falls, including legal 1-block steps.
// Landing snaps to the support top so feet stay exact: without it mobs
// would hover after a fall and every later drop would read too deep.
// Takes the pre-move support state (surface/floating/supported computed
// before the horizontal drives): a mob walking into water this tick floats
// next tick, exactly like the inline block did.
// Shared liquid->air handoff: restamp the fall datum exactly once at the
// boundary (like a hop touchdown), and drop the floating flag only once
// fully dry (tail included) — clearing on a mere tail graze would re-arm
// entry damping every tick and pin the fall into a slow damped hover
// instead of a step-speed drop. The tick-top assignment clears the flag
// naturally once fully dry, so a later re-entry still damps exactly once.
export function restampAirExit(mob) {
  mob.fallFrom = mob.pos.y;
  if (bodyClearOfLiquid(mob)) mob._wasFloating = false;
}

// Landing contact: refused moves hover, so settle onto the support top —
// landing only, never lifting (embedded spawns are the debug spawner's own
// guard, not the mover's). Snap only onto a free spot: snapping into the
// step's flank is exactly how mobs get buried in the block they descend
// from.
export function stepVertical(mob, dt, surface, floating, supported) {
  if (floating) {
    // One buoyancy law for every floater — pool swimmers, column climbers,
    // lidded drifts, and peer-capped bodies alike: rise toward the shared
    // ride target (true surface, lid dip, peer cap), keep the velocity so
    // a fast rise overshoots into a pop, hold level on a straddle while the
    // horizontal walks the body out, and hand over to gravity once dry.
    // Flotation reads its support like the dry step-down reads ground: the
    // whole-body footprint holds (any touching column), the core column
    // splits the straddle from the clean exit.
    const coreWet = liquidOverlapAt(mob.pos.x, mob.pos.y, mob.pos.z, 0.05, mob.h);
    let chase = coreWet;
    if (!coreWet) {
      if (!liquidOverlapAt(mob.pos.x, mob.pos.y, mob.pos.z, mob.hw, mob.h)) {
        // Unified rear exit, every regime: the center box dries before the
        // trailing tail on a 1-deep edge — hold the ride until the rear
        // clears (within the small exit overlap) instead of falling with the
        // rear still in. The horizontal keeps dragging the body out; the fall
        // starts once liquidExitClear reads true, in place. Fully dry
        // bodies (pop apex included) fall as before.
        if (!liquidExitClear(mob)) {
          mob.vel.y = 0;
          return;
        }
        // Whole body out: the shared airborne step takes over below.
        restampAirExit(mob);
      } else {
        // Straddle: the core column left the liquid but the body still
        // touches it. The liquid's side relative to the heading decides:
        // ahead of the core = an entry straddle (the rise into the liquid
        // the body is walking into proceeds); behind it = an exit straddle
        // (hold level and let the horizontal carry the body out — the
        // step-down feel, no lift at the lip). Fast vertical crossings ride
        // the momentum both ways: a genuine pop carries ballistically, and
        // a genuine fall keeps falling like the dry step branch — while
        // spring noise around the ride level holds, since handing noise to
        // gravity would restamp the fall datum and damp the re-entry every
        // tick, sagging the ride until it loses the surface.
        const pxh = Math.sin(mob.yaw), pzh = Math.cos(mob.yaw);
        const aheadWet = liquidOverlapAt(mob.pos.x + pxh * 0.3, mob.pos.y,
          mob.pos.z + pzh * 0.3, 0.05, mob.h);
        if (aheadWet) {
          chase = true;
        } else if ((mob.vel.y ?? 0) > STRADDLE_POP_VY) {
          // Ballistic pop out: hand over to gravity below. The floating
          // flag clears only once fully dry (see restampAirExit): a grazing
          // tail must not re-arm damping mid-pop.
          restampAirExit(mob);
        } else if ((mob.vel.y ?? 0) < -STRADDLE_POP_VY) {
          // Ballistic fall out: same handoff, but WITHOUT clearing the
          // floating flag — the body is still touching water, so clearing
          // would re-arm entry damping every tick and pin the fall into a
          // slow damped hover instead of a step-speed drop. The tick-top
          // assignment clears it naturally once fully dry.
          mob.fallFrom = mob.pos.y;
        } else {
          mob.vel.y = 0;
          return;
        }
      }
    }
    if (chase) {
      // Same law as the player swim: rise toward the TRUE surface (tall
      // columns included), keep the velocity so a fast rise overshoots the
      // float level — the pop — before gravity takes over once dry.
      // Per-body depth only (mobs ride h/3 under the surface).
      const ts = liquidSurfaceTopAt(mob.pos.x, mob.pos.z, mob.hw, mob.pos.y) ?? surface;
      // One ride target: the shared float level for the true surface,
      // lowered under a lid (live yaw AND intent heading) and under a peer
      // cap — so a pool floater dips under a lintel and slides under a peer
      // exactly like a column climber.
      const intentYaw = mob.target != null
        ? Math.atan2(mob.target.x - mob.pos.x, mob.target.z - mob.pos.z) : mob.yaw;
      const target = ts == null ? null : floatRideTargetY(mob, ts, intentYaw);
      if (target == null) { mob.vel.y = 0; return; }
      mob.vel.y = floatVelY(mob.vel.y ?? 0, target - mob.pos.y, dt);
      let ny = mob.pos.y + mob.vel.y * dt;
      // Peer cap (pass-under rule): a live body above caps the rise — the
      // climber slides underneath instead of intersecting. The target
      // clamp steers the spring, the position clamp stops the momentum.
      const cap = mob._liquidCapY;
      if (cap != null && ny > cap) {
        ny = cap;
        if (mob.vel.y > 0) mob.vel.y = 0;
      }
      // Anti-ram under a detected lid: never overshoot past the body's own
      // lidded ride — the shared spring would otherwise carry deep-rise
      // momentum straight into the ceiling. Open water keeps the full pop:
      // the clamp only engages below a lid the footprint itself reports.
      const bodyLid = liquidLiddedRideAt(mob, mob.pos.x, mob.pos.z, mob.hw, mob.pos.y);
      const lidded = ts != null && bodyLid != null && bodyLid.y < floatTargetY(ts, mob.h) - 1e-3;
      if (lidded && mob.vel.y > 0 && ny > bodyLid.y) {
        ny = bodyLid.y;
        mob.vel.y = 0;
      }
      // A drift pose top-grazes the lid cell by construction: the
      // spring's rock reads use the graze height when lidded, or every
      // tick reads "wedged" and landUnwedged glides the body backward
      // against the enter drive forever. Lidded for the graze reads
      // the full ride target (nose-aware lid dip included): at a
      // tunnel mouth the centre column is still dry bank while the
      // nose already rides the drift.
      const liddedTarget = ts != null && target != null && target < floatTargetY(ts, mob.h) - 1e-3;
      const hFit = (lidded || liddedTarget
        || lidGrazeLegalAt(mob.pos.x, mob.pos.y, mob.pos.z, mob.hw, mob.h)) ? liquidGrazeHeight(mob.h) : mob.h;
      // The spring never moves INTO rock: ny acceptance stays full
      // height. The graze only stops the wedged verdict (and its
      // backward glide) firing on an already-legal drift pose.
      if (!aabbIntersectsSolid(mob.pos.x, ny, mob.pos.z, mob.hw, mob.h)) {
        mob.pos.y = ny;
      } else {
        mob.vel.y = 0;
        if (aabbIntersectsSolid(mob.pos.x, mob.pos.y, mob.pos.z, mob.hw, hFit)) {
          // Wedged in place (embedded pose): the floor snap only unwedges
          // near the ground — a graze high above the floor is a lid bonk,
          // and snapping down would teleport the mob to the bottom and loop
          // the rise forever. Hold glued instead; the drift walks it out
          // sideways. The legacy floor snap never fires here: it would yank
          // a lid-pressed body straight to the bottom.
          const g = groundBelow(mob.pos.x, mob.pos.y, mob.pos.z);
          if (g != null && g <= mob.pos.y + 1e-3 && mob.pos.y - g <= (mob.maxDrop ?? 1) + 1) {
            if (!aabbIntersectsSolid(mob.pos.x, g, mob.pos.z, mob.hw, hFit)) {
              mob.pos.y = g;
            } else {
              landUnwedged(mob, g, dt);
            }
          }
        }
        // else: lid bonk — the pose is free, so the body holds glued under
        // the lid (the horizontal drift walks it out sideways).
      }
      // Buoyancy owns the whole tick: the dry handoff and gravity below only
      // run for dry movers and straddle exits, never on top of the float.
      return;
    }
  }
  // A dry handoff (floating pre-move, dry post-move) forces the airborne
  // branch: `supported` was computed pre-move (buoyancy holds a floating
  // body), and the body just left the liquid. The floating flag is cleared
  // only once fully dry (tail included): a grazing tail is still touching
  // water, and clearing it would re-arm entry damping every tick — pinning
  // the fall into a slow damped hover. The tick-top assignment clears it
  // naturally once fully dry.
  if (supported && floating) {
    mob.fallFrom = mob.pos.y;
    if (bodyClearOfLiquid(mob)) mob._wasFloating = false;
  }
  if (supported && !floating) {
    mob.vel.y = 0;
  } else {
    // One sky, one gravity: plain falls read the same lunar rule as blast
    // flights and the player — no lunar blocks left, no low-g.
    applyGravity(mob.vel, dt, gravityAt(moonDimHas(mob.dim ?? "over"), noBodyAlive, mob.pos.y, MOON_MIN_Y));
    clampFall(mob.vel);
    const ny = mob.pos.y + mob.vel.y * dt;
    if (!aabbIntersectsSolid(mob.pos.x, ny, mob.pos.z, mob.hw, mob.h)) {
      mob.pos.y = ny;
    } else {
      mob.vel.y = 0;
      const g = groundBelow(mob.pos.x, mob.pos.y, mob.pos.z);
      if (g != null && g <= mob.pos.y + 1e-3) {
        if (!aabbIntersectsSolid(mob.pos.x, g, mob.pos.z, mob.hw, mob.h)) {
          mob.pos.y = g;
        } else {
          landUnwedged(mob, g, dt);
        }
      }
    }
  }
}

// Embedding exit for a body a forced write grew into (pine stump/trunk/
// foliage — the only writer that overwrites occupied cells; placements
// refuse on overlap, blasts only remove). Trunk (LOG) lifts the body up
// with the growth, foliage shoves it out sideways so gravity drops it back
// to the ground. Pure over live voxels: returns {x, y, z} or null (free
// bodies read null — never called on them by the pass below). Passes
// mirror unwedgeLiquidBody/landUnwedged: fixed 8 winds, exact AABB plus
// center-column headroom on every candidate, supported spots preferred so
// the body keeps its footing instead of trading embedding for a fall.
const SHOVE_WINDS = [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1]];
const SHOVE_LATERAL_D = [0.6, 1.0];
const SHOVE_UP_D = [1, 2, 3];
function shoveSpotFree(px, py, pz, hw, h, wantSupport) {
  if (aabbIntersectsSolid(px, py, pz, hw, h)) return false;
  if (!centerHeadroom(px, py, pz, h)) return false;
  if (wantSupport && !hasSupport(px, py, pz, hw)) return false;
  return true;
}
export function embeddingExitFor(px, py, pz, hw, h, preferUp) {
  if (!aabbIntersectsSolid(px, py, pz, hw, h)) return null;
  const lateral = (support) => {
    for (const d of SHOVE_LATERAL_D) {
      for (const [wx, wz] of SHOVE_WINDS) {
        const cx = px + wx * d, cz = pz + wz * d;
        if (shoveSpotFree(cx, py, cz, hw, h, support)) return { x: cx, y: py, z: cz };
      }
    }
    return null;
  };
  const up = () => {
    for (const d of SHOVE_UP_D) {
      if (shoveSpotFree(px, py + d, pz, hw, h, false)) return { x: px, y: py + d, z: pz };
    }
    return null;
  };
  if (preferUp) return up() ?? lateral(true) ?? lateral(false);
  return lateral(true) ?? lateral(false) ?? up();
}

function cellOverlapsBody(cx, cy, cz, px, py, pz, hw, h) {
  return cx + 1 > px - hw && cx < px + hw &&
    cz + 1 > pz - hw && cz < pz + hw &&
    cy + 1 > py && cy < py + h;
}

// Post-growth shove pass: bodies a forced write embedded get pushed out —
// trunk lifts up, foliage shoves out sideways to fall. cells are [x, y, z]
// fresh-write triples (only still-solid ones can embed); bodies carry
// {pos, hw, h} (mobs directly, the player with PLAYER_HW/H). No state is
// skipped: owner-driven bodies (carried, blast-flying, ridden, hook, rocket)
// reconverge from the shoved spot on their next tick, so the pass never
// fights them past one frame. Resets stuckT when present (a shove is real
// movement). Returns the moved count.
export function shoveBodiesOutOfCells(cells, bodies) {
  if (!cells.length || !bodies.length) return 0;
  // Exact AABB precheck: a body outside the written box can overlap no
  // cell, so it skips the per-cell scan (same moved set, same exits).
  let minX = Infinity, minY = Infinity, minZ = Infinity;
  let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
  for (const c of cells) {
    if (c[0] < minX) minX = c[0];
    if (c[1] < minY) minY = c[1];
    if (c[2] < minZ) minZ = c[2];
    if (c[0] > maxX) maxX = c[0];
    if (c[1] > maxY) maxY = c[1];
    if (c[2] > maxZ) maxZ = c[2];
  }
  let moved = 0;
  for (const b of bodies) {
    if (!b || !b.pos || b.alive === false) continue;
    if (!Number.isFinite(b.hw) || !Number.isFinite(b.h)) continue;
    if (b.pos.x + b.hw <= minX || b.pos.x - b.hw >= maxX + 1 ||
        b.pos.y + b.h <= minY || b.pos.y >= maxY + 1 ||
        b.pos.z + b.hw <= minZ || b.pos.z - b.hw >= maxZ + 1) continue;
    let preferUp = false, embedded = false;
    for (const c of cells) {
      const id = getBlock(c[0], c[1], c[2]);
      if (!isSolidId(id)) continue;
      if (!cellOverlapsBody(c[0], c[1], c[2], b.pos.x, b.pos.y, b.pos.z, b.hw, b.h)) continue;
      embedded = true;
      if (id === LOG) { preferUp = true; break; }
    }
    if (!embedded) continue;
    const exit = embeddingExitFor(b.pos.x, b.pos.y, b.pos.z, b.hw, b.h, preferUp);
    if (!exit) continue;
    b.pos.x = exit.x; b.pos.y = exit.y; b.pos.z = exit.z;
    if (b.stuckT !== undefined) b.stuckT = 0;
    moved++;
  }
  return moved;
}
