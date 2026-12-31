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
import { badStepInto } from "./stepedge.js";
import { BLOCK_INFO, LOG, isLiquid, isSolidId } from "../core/blocks.js";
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
// Turn rate on a rail and at a dead end, 1-wide corridor or lone tread alike.
export const SERVO_TURN = 7;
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
// top), the gate lets the mob walk out of the straddle, back or down a
// step it fits (stepedge.js), so it either finishes the descent or
// retreats fluidly instead of freezing with its legs in the void. `onRefuse` fires when the base predicate would
// have allowed a step the datum clause refuses (the caller aborts the
// commit the same tick — a lip refusal is a decision, never a stall).
export function groundStepOk(mob, stepOk, onRefuse = null) {
  const lvl = commitStanceCellY(mob);
  if (!datumFlatAt(mob, mob.pos.x, mob.pos.z, lvl)) {
    return (nx, nz) => stepOk(nx, nz) && !badStepInto(mob, lvl, mob.pos.x, mob.pos.z, nx, nz);
  }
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

// Clearance the hop keeps above the level it passes (m), lighter under a
// ceiling: scales with body height so tall mobs read as clearing the edge.
function hopClearance(mob) {
  return 0.25 + (mob.h ?? 1) * 0.1;
}
const HOP_CLEARANCE_MIN = 0.05;

// Free height above the head for a body standing at `y` in column (x, z),
// up to one extra block: what the hop may use as clearance.
function headRoom(mob, x, y, z) {
  const bx = Math.floor(x), bz = Math.floor(z), top = Math.floor(y + 1e-3);
  let free = Math.floor(mob.h - 1e-4) + 1;
  if (!isSolidCell(bx, top + free, bz)) free++;
  return top + free - y - mob.h - 1e-3;
}

// The one hop: a ballistic arc from where the body stands to the pose `to`
// ({x, y, z}), horizontally straight or bent through `via` (a corner walked
// around). It never judges the step — eligibility is stepEdge's (dry) or the
// shore scan's (water) — it only flies it, and always solves:
// - vertical: a parabola peaking one clearance above the higher level;
// - horizontal: constant speed, held back (`hold`) just long enough for the
//   feet to clear the edge before the body reaches it, so an eligible step
//   is clean by construction, pressed against the riser or not.
// A hop down is the same arc flown backwards: across first, then down.
export function solveHop(mob, to, via = null) {
  const from = { x: mob.pos.x, y: mob.pos.y, z: mob.pos.z };
  const down = to.y < from.y;
  const lo = down ? to : from, hi = down ? from : to;
  const legs = via ? [lo, via, hi] : [lo, hi];
  const len = [];
  for (let i = 1; i < legs.length; i++) len.push(Math.hypot(legs[i].x - legs[i - 1].x, legs[i].z - legs[i - 1].z));
  const dist = len.reduce((a, b) => a + b, 0);
  const dy = hi.y - lo.y;
  const room = Math.min(headRoom(mob, lo.x, hi.y, lo.z), headRoom(mob, hi.x, hi.y, hi.z));
  const clear = Math.max(HOP_CLEARANCE_MIN, Math.min(hopClearance(mob), room));
  const up = Math.sqrt(2 * GRAVITY * (dy + clear)), over = Math.sqrt(2 * GRAVITY * clear);
  const dur = (up + over) / GRAVITY, clearT = (up - over) / GRAVITY;
  // How far along the path the body goes before touching the edge while
  // still below it; past the start only when the way is open so far.
  const at = (d) => {
    let i = 0;
    while (i < len.length - 1 && d > len[i]) d -= len[i++];
    const f = len[i] > 1e-9 ? Math.min(1, d / len[i]) : 1;
    return { x: legs[i].x + (legs[i + 1].x - legs[i].x) * f, z: legs[i].z + (legs[i + 1].z - legs[i].z) * f };
  };
  let gap = 0;
  for (let d = 0.02; d <= dist; d += 0.02) {
    const p = at(d);
    if (aabbIntersectsSolid(p.x, lo.y, p.z, mob.hw, Math.max(0.05, dy - 0.02))) break;
    gap = d;
  }
  const hold = dist - gap > 1e-6 ? Math.max(0, Math.min(clearT, (dist * clearT - gap * dur) / (dist - gap))) : 0;
  const run = dur - hold, speed = dist / run;
  const dir = dist > 1e-6 ? { x: (to.x - from.x) / dist, z: (to.z - from.z) / dist } : { x: 0, z: 0 };
  return {
    fromX: from.x, fromY: from.y, fromZ: from.z, toX: to.x, toY: to.y, toZ: to.z,
    t: 0, dur, hold, down, at, speed, vx: dir.x * speed, vz: dir.z * speed,
    vy0: down ? over : up, peak: down ? clear : dy + clear,
  };
}

// Pose of a hop at time t (see solveHop).
function hopPose(hp, t) {
  const run = Math.max(0, Math.min(hp.dur - hp.hold, hp.down ? hp.dur - hp.hold - t : t - hp.hold));
  const p = hp.at(run * hp.speed);
  return { x: p.x, y: hp.fromY + hp.vy0 * t - 0.5 * GRAVITY * t * t, z: p.z };
}

// Where the body stands on a landing cell (feet level y) reached along the
// unit direction (ux, uz): the centre, or — when a riser right behind the
// tread would swallow the snout — pulled back until the nose rests against
// it. The feet never leave the cell, so support and stance hold. `side` moves
// the whole line aside (a crossing, crossing.js).
export function landingPose(mob, cx, y, cz, ux, uz, side = null) {
  const sx = side?.x ?? 0, sz = side?.z ?? 0, x = cx + 0.5 + sx, z = cz + 0.5 + sz;
  const reach = Math.min(...[[ux, sx], [uz, sz]].map(([u, s]) => (Math.abs(u) > 1e-9 ? (0.49 + s * Math.sign(u)) / Math.abs(u) : Infinity)));
  const along = mob.nose?.along ?? 0, r = Math.max(0.05, (mob.nose?.r ?? mob.hw) - HOP_GRAZE);
  for (let back = 0; back < reach; back += 0.05) {
    const px = x - ux * back, pz = z - uz * back;
    if (!aabbIntersectsSolid(px + ux * along, y + 0.01, pz + uz * along, r, mob.h)
      && !aabbIntersectsSolid(px, y + 0.01, pz, mob.hw, mob.h)) return { x: px, y: y + 0.01, z: pz };
  }
  const back = aabbIntersectsSolid(x - ux * reach, y + 0.01, z - uz * reach, mob.hw, mob.h) ? 0 : reach;
  return { x: x - ux * back, y: y + 0.01, z: z - uz * back };
}

// Shore hop out of the water along (dx, dz): the first bank ahead within the
// wet window, or null. A higher rim is a wall — the scan ends there instead
// of looking past it — and the bank needs the takeoff and landing columns
// clear up to the head, like any step. A submerged tread above the float
// feet counts (its riser is one the draft cannot cross; buoyancy owns the
// rise after). `requireWayOn: false` admits a perch with no dry way on.
// Dry steps never come here: stepedge.js judges them.
export function shoreExitTarget(mob, dx, dz, opts = {}) {
  if (!mobFloatDrive(mob)) return null;
  const surface = liquidSurface(mob.pos.x, mob.pos.y, mob.pos.z, mob.hw, mob.h)
    ?? waterSurfaceTopAt(mob.pos.x, mob.pos.z, mob.hw, mob.pos.y + mob.h + 1);
  if (surface == null) return null;
  const len = Math.hypot(dx, dz) || 1, ux = dx / len, uz = dz / len;
  const feet = mob.pos.y, height = Math.floor(mob.h - 1e-4) + 1;
  const hi = Math.floor(surface - 1 + effStepUp(mob) + SHORE_EXIT_EPS), lo = Math.ceil(feet - wetDropOf(mob) - 1e-3);
  const cx0 = Math.floor(mob.pos.x), cz0 = Math.floor(mob.pos.z);
  const free = (x, z, y0, y1) => {
    for (let y = y0; y < y1; y++) if (isSolidCell(x, y, z)) return false;
    return true;
  };
  for (let t = mob.hw + 0.05; t <= mob.hw + 1.5; t += 0.15) {
    const cx = Math.floor(mob.pos.x + ux * t), cz = Math.floor(mob.pos.z + uz * t);
    if (cx === cx0 && cz === cz0) continue; // a hop changes cells
    let top = null;
    for (let g = hi; g >= lo; g--) if (isSolidCell(cx, g - 1, cz) && !isSolidCell(cx, g, cz)) { top = g; break; }
    if (top == null) {
      if (!free(cx, cz, Math.floor(feet), hi + 1)) return null; // a wall ends the scan
      continue;
    }
    const wet = isLiquid(getBlock(cx, top, cz));
    if (wet && top <= feet + 1e-3) continue; // already under the ride
    if (!free(cx, cz, top, top + height) || !free(cx0, cz0, Math.floor(feet), top + height)) continue;
    const to = landingPose(mob, cx, top, cz, ux, uz);
    if (!wet && liquidSurface(to.x, to.y, to.z, mob.hw, mob.h) != null) continue;
    if (opts.requireWayOn !== false && !landingHasWayOn(mob, to.x, to.y, to.z)) continue;
    // Nothing centres a swimmer on its way out: under the rim of a lid, or
    // off the line of a narrow exit, the body would clip what stands beside
    // it — so it swims on instead of hopping from here.
    const hw = mob.hw - HOP_GRAZE;
    if (aabbIntersectsSolid(mob.pos.x, feet, mob.pos.z, hw, Math.max(0, to.y - feet) + mob.h)) return null;
    for (let f = 0.1; f < 1; f += 0.1) {
      if (aabbIntersectsSolid(mob.pos.x + (to.x - mob.pos.x) * f, to.y, mob.pos.z + (to.z - mob.pos.z) * f, hw, mob.h)) return null;
    }
    return solveHop(mob, to);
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

// A step onto a wet landing: from stance cell `fromCell` into cell (cx, cz)
// whose bed stands at `g`, ridden at the float level of its surface. Same
// window as a dry step (stepedge.js owns those). Returns the float cell the
// commit stands on and the bed's level change, or null.
export function wetStepEdge(mob, fromCell, cx, cz, g) {
  const dy = g - fromCell;
  if (!mobCanFloat(mob) || dy < -(mob.maxDrop ?? 1) - 1e-3 || dy > effStepUp(mob) + 1e-3) return null;
  const fl = floatLevelAt(mob, cx + 0.5, cz + 0.5, g);
  if (!fl || aabbIntersectsSolid(cx + 0.5, fl.y, cz + 0.5, mob.hw, mob.h)) return null;
  if (!centerHeadroom(cx + 0.5, fl.y, cz + 0.5, mob.h)) return null;
  return { cell: fl.surface - 1, dy };
}

// Sub-cell graze forgiven to a body against a wall face (m).
export const HOP_GRAZE = 0.03;

// Visual pitch of a hop: only a jump of 2 blocks or more leans, along its own
// trajectory (nose up rising, nose down falling), level at both ends. A
// one-block step stays flat.
const HOP_PITCH_CAP = 0.52, HOP_PITCH_CAP_DOWN = 0.3;
function hopPitch(hp, t) {
  if (Math.abs(hp.toY - hp.fromY) < 1.5) return 0;
  const s = Math.min(1, Math.max(0, t / hp.dur));
  const ease = (x) => { const c = Math.min(1, Math.max(0, x)); return c * c * (3 - 2 * c); };
  const vy = hp.vy0 - GRAVITY * t;
  const pitch = Math.atan2(vy, Math.max(0.35, hp.speed));
  return Math.max(-HOP_PITCH_CAP_DOWN, Math.min(HOP_PITCH_CAP, pitch)) * ease(s / 0.12) * (1 - ease((s - 0.7) / 0.3));
}

// Advance a hop; touchdown lands exactly on the target pose. Returns true
// on touchdown.
export function stepShoreHop(mob, dt) {
  const hp = mob.hop;
  hp.t += dt;
  const t = Math.min(hp.t, hp.dur);
  const p = hopPose(hp, t);
  mob.pos.x = p.x; mob.pos.y = p.y; mob.pos.z = p.z;
  const moving = hp.down ? t <= hp.dur - hp.hold : t >= hp.hold;
  mob.vel.x = moving ? hp.vx : 0;
  mob.vel.z = moving ? hp.vz : 0;
  mob.vel.y = hp.vy0 - GRAVITY * t;
  mob.pitch = hopPitch(hp, t);
  if (hp.t < hp.dur) return false;
  mob.hop = null;
  mob.pitch = 0;
  // Fresh touchdown: the servo reads this for a short window to hand the mob
  // onto the 1-wide axis it landed in (mover.js servoTick) — a hop into a
  // lateral mouth lands facing the hop direction, and the way on is the
  // tunnel axis toward the target, not the yaw.
  mob._hopLandT = 2;
  mob._hopDirYaw = Math.atan2(hp.toX - hp.fromX, hp.toZ - hp.fromZ);
  mob._hopDirT = 6;
  mob._touchRunYaw = null;
  // Step hops chain tread to tread with no re-arm cool (yellow, violet and
  // nav alike: the dock marks them); every other hop keeps the 1 s cool.
  mob.hopCd = hp.stepClimb === true ? 0 : 1.0;
  mob.pos.x = hp.toX; mob.pos.y = hp.toY; mob.pos.z = hp.toZ;
  mob.vel.y = 0;
  mob.fallFrom = hp.toY;
  return true;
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
// exactly the shared corner). Flat diagonals only: a diagonal step has its
// own corner rule (stepedge.js). Body only, like walkable; the nose stays
// out the same way. Pure, fixed sample order: plans stay deterministic.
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
