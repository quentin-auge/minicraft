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
import { BLOCK_INFO, LOG, isLiquid, isSolidId } from "../core/blocks.js";
import { getBlock, dimInfinite } from "../core/store.js";
import { dropAllowed, floatTargetY } from "./livestock.js";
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

  mob.lane = null; mob.blendFrom = null; mob.blendT = 0;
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

// Worst body-vs-rock overlap depth (max intersection volume over the
// overlapped solid cells), or 0 for a free pose. Lets an already-touching
// floating hull hold or ease off a contact without ever deepening it.
// In-place spin sweep kernel: the body stands centred on (px, pz) at feet
// level py and turns — the frozen soak face/dwell/pivot owns the yaw alone.
// The body box is yaw-independent (one check); the nose/tail discs sweep a
// circle (sampled headings). `ignore` names one voxel cell skipped by every
// solid test (the handled block itself: the nose overlaps it by design when
// the mob faces it). Tail included: it stays out of the step probes (mobs
// turn, never reverse) but it sweeps in place. Vertical headroom reads the
// centre column like the step probes.
//
// The raw sweep ({bodyFree, headFree, free per heading}) lets callers rank
// stances instead of just vetoing them: `spinClearAt` is the all-free case,
// `spinFacingClear` the one-pose case (the dwell facing toward the block).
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
  const ign = (bx, by, bz) => ignore != null && bx === ignore.x && by === ignore.y && bz === ignore.z;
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

export function spinClearAt(px, py, pz, hw, h, nose, tail, ignore = null, samples = 12) {
  const s = spinSweep(px, py, pz, hw, h, nose, tail, ignore, samples);
  return s.bodyFree && s.headFree && s.free.every((f) => f);
}

// One-pose check along a single yaw (the dwell facing toward the block):
// body box plus nose and tail discs at that heading. Same ignore rule.
export function spinFacingClear(px, py, pz, hw, h, nose, tail, yaw, ignore = null) {
  const ign = (bx, by, bz) => ignore != null && bx === ignore.x && by === ignore.y && bz === ignore.z;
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

// Reachable float surface under a cell: the windowed read behind the
// liquid-blind detectors — a surface at/below the feet within sink reach,
// or at most a block above, with fit + headroom at the float level. Dry
// cells keep the exact legacy rule. Tall water above the window reads
// through the volume rule in makeCellFree instead (rise owns it).
export function supportLevelAt(mob, x, z, refY) {
  if (!mobCanFloat(mob)) return null;
  const maxSink = (mob.maxDrop ?? 1) + 1;
  const depth = Math.ceil(mob.h) + 2 + maxSink + 1;
  const surface = waterSurfaceTopAt(x, z, mob.hw, refY + mob.h + 1, depth);
  if (surface == null) return null;
  if (surface > refY + 1 + SWIM_LEVEL_EPS || surface < refY - maxSink - SWIM_LEVEL_EPS) return null;
  const y = floatTargetY(surface, mob.h);
  if (aabbIntersectsSolid(x, y, z, mob.hw, mob.h)) return null;
  if (!centerHeadroom(x, y, z, mob.h)) return null;
  return { y, wet: true, surface };
}

// Exact shore-height tolerance for floating exits: the shore top may touch
// the water surface level, but never stand above it.
export const SHORE_EXIT_EPS = 1e-3;

// Ballistic hop duration: a leap is a burst, not a cruise — horizontal
// speed runs well above walk pace and the arc stays short, so the peak
// clears the shore with the minimum the physics demands, never a moon
// jump. Longer exits simply leap faster, not longer.
export function shoreHopDuration(dist) {
  return Math.max(0.25, Math.min(0.5, dist / 4.0));
}

// Player-style water exit for a floating mover: the first solid column
// ahead whose top is at most the water surface level, with dry support and
// headroom for the body. Returns a ballistic hop descriptor (constant
// horizontal velocity plus gravity, solved to land exactly on the shore)
// or null.
export function shoreExitTarget(mob, dx, dz) {
  const len = Math.hypot(dx, dz) || 1;
  const nx = dx / len, nz = dz / len;
  const surface = liquidSurface(mob.pos.x, mob.pos.y, mob.pos.z, mob.hw, mob.h)
    ?? waterSurfaceTopAt(mob.pos.x, mob.pos.z, mob.hw, mob.pos.y + mob.h + 1);
  if (surface == null) return null;
  const feetY = mob.pos.y;
  const maxDrop = mob.maxDrop ?? 1;
  for (let t = mob.hw + 0.05; t <= mob.hw + 1.5; t += 0.15) {
    const px = mob.pos.x + nx * t, pz = mob.pos.z + nz * t;
    let top = null;
    for (let by = Math.ceil(surface + 0.1); by >= Math.floor(surface - 2); by--) {
      if (isSolidCell(Math.floor(px), by, Math.floor(pz))) { top = by + 1; break; }
    }
    if (top == null) continue;
    // The first solid column ahead decides: a shore standing above the
    // surface is a wall, never an exit — the scan ends here instead of
    // looking past it for land further out.
    if (top > surface + SHORE_EXIT_EPS) return null;
    if (top < feetY - maxDrop - 1e-3) continue;
    const tx = Math.floor(px) + 0.5, tz = Math.floor(pz) + 0.5, ty = top + 0.01;
    if (aabbIntersectsSolid(tx, ty, tz, mob.hw, mob.h)) continue;
    const gx = tx + Math.sin(mob.yaw) * mob.nose.along;
    const gz = tz + Math.cos(mob.yaw) * mob.nose.along;
    if (aabbIntersectsSolid(gx, ty, gz, mob.nose.r, mob.h)) continue;
    if (liquidSurface(tx, ty, tz, mob.hw, mob.h) != null) continue;
    if (!centerHeadroom(tx, ty, tz, mob.h)) continue;
    // A perch is not a shore: a landing with no dry way on (a 1x1 pillar
    // top level with the water, an islet) would strand the mob up there.
    if (!landingHasWayOn(mob, tx, ty, tz)) continue;
    // Ballistic clearance: solve the arc first, then require the body to
    // clear the mid-flight column at the arc's own predicted peak.
    const dist = Math.hypot(tx - mob.pos.x, tz - mob.pos.z);
    const dur = shoreHopDuration(dist);
    const vy0 = (ty - feetY + 0.5 * GRAVITY * dur * dur) / Math.max(1e-3, dur);
    const peak = (vy0 * vy0) / (2 * GRAVITY);
    const vx = (tx - mob.pos.x) / Math.max(1e-3, dur);
    const vz = (tz - mob.pos.z) / Math.max(1e-3, dur);
    // Ballistic clearance along the whole arc, densely sampled from the
    // first instants: a hop starting pressed against the rim must not
    // graze the rim's top corner on the way up (the old four samples from
    // 15% of the arc missed exactly that, the body cut into the rim).
    const base = { fromX: mob.pos.x, fromY: feetY, fromZ: mob.pos.z, toX: tx, toY: ty, toZ: tz, t: 0, dur, vx, vz, vy0, peak, delay: 0 };
    if (hopArcClear(mob, base)) return base;
    // Lift-then-go: rise in place until the feet clear the rim top, then
    // travel — the same parabola, horizontal motion delayed. A swimmer
    // pressed against a rim level with the water leaves this way.
    const disc = vy0 * vy0 - 2 * GRAVITY * (top + 0.02 - feetY);
    if (disc < 0) continue;
    const delay = (vy0 - Math.sqrt(disc)) / GRAVITY;
    if (!(delay > 0) || delay > dur * 0.7) continue;
    const lift = { ...base, delay, vx: (tx - mob.pos.x) / (dur - delay), vz: (tz - mob.pos.z) / (dur - delay) };
    if (hopArcClear(mob, lift)) return lift;
  }
  return null;
}

// Dry way on from a hop landing: at least one of the 8 one-cell strides
// from the landing reaches dry ground within the legal drop, with room for
// the body. The water just left never counts — a landing whose only way on
// is back into it is a perch.
export function landingHasWayOn(mob, tx, ty, tz) {
  for (let k = 0; k < 8; k++) {
    const a = (k * Math.PI) / 4;
    const px = tx + Math.sin(a), pz = tz + Math.cos(a);
    const g = groundBelow(px, ty + 1, pz);
    if (g == null || !dropAllowed(ty, g, mob.maxDrop ?? 1, mob.stepUp ?? 0)) continue;
    if (isLiquid(getBlock(Math.floor(px), Math.floor(g), Math.floor(pz)))) continue;
    if (aabbIntersectsSolid(px, g + 0.01, pz, mob.hw, mob.h)) continue;
    return true;
  }
  return false;
}

// Hop pose at time t (horizontal motion starts after `delay`).
function hopPose(hp, t) {
  const th = Math.max(0, t - (hp.delay ?? 0));
  return {
    x: hp.fromX + hp.vx * th,
    y: hp.fromY + hp.vy0 * t - 0.5 * GRAVITY * t * t,
    z: hp.fromZ + hp.vz * th,
  };
}
const HOP_SAMPLES = 20;
function hopArcClear(mob, hp) {
  for (let i = 1; i < HOP_SAMPLES; i++) {
    const p = hopPose(hp, (i / HOP_SAMPLES) * hp.dur);
    if (aabbIntersectsSolid(p.x, p.y, p.z, mob.hw, mob.h)) return false;
  }
  return true;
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
  mob.vel.y = hp.vy0 - GRAVITY * t;
  if (hp.t >= hp.dur) {
    mob.hop = null;
    mob.hopCd = 1.0;
    mob.pos.x = hp.toX;
    mob.pos.z = hp.toZ;
    mob.pos.y = hp.toY;
    mob.vel.y = 0;
    mob.fallFrom = hp.toY;
    return true;
  }
  return false;
}

export function groundBelow(px, py, pz) {
  const bx = Math.floor(px), bz = Math.floor(pz);
  const top = Math.floor(py);
  // Vertical datum (see ARCHITECTURE.md): bounded dims stop at the y = 0
  // floor; infinite dims scan below it — the 8-deep cap already bounds the
  // cost either way.
  const stop = dimInfinite() ? top - 8 : 0;
  for (let by = top; by > top - 8 && by >= stop; by--) {
    if (isSolidCell(bx, by, bz)) return by + 1;
  }
  return null;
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
  const gCore = groundBelow(x, refY + 1, z);
  if (gCore == null) {
    // A corner crossing steps off the tread: the void under the body is
    // the way down, not a wall.
    if (!edge) return false;
    return true;
  }
  if (!dropAllowed(refY, gCore, mob.maxDrop, mob.stepUp ?? 0)) return false;
  if (!nose) return true;
  const nx = x + Math.sin(yaw) * nose, nz = z + Math.cos(yaw) * nose;
  const gNose = groundBelow(nx, refY + 1, nz);
  if (gNose == null) return edge;
  if (gNose > refY + (mob.stepUp ?? 0) + 1e-3) return false;
  // At most maxDrop below the level the body lands on: one tread further.
  if (refY - gNose > mob.maxDrop + (refY - gCore) + 1e-3) return false;
  return true;
}

// Does the snout hang over a drop? The servo reads the same way: a nose
// over a drop must not turn the air-wall guard into a solid wall.
export function noseOverDrop(mob, x, z, yaw) {
  const dx = Math.sin(yaw), dz = Math.cos(yaw);
  const reach = mob.nose.along;
  const steps = Math.max(1, Math.ceil(reach / 0.25));
  for (let i = 1; i <= steps; i++) {
    const t = reach * i / steps;
    if (groundBelow(x + dx * t, mob.pos.y + 1, z + dz * t) !== mob.pos.y) return true;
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
    const g = groundBelow(cx, refY + 1, cz);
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

// Whole-step water entry for a float-capable mover still on dry land: each
// of the core and nose columns validates either dry (ground within drop,
// headroom clear) or floating (surface at the feet level or at most a block
// above — never below — with headroom fit at the float level). Deep water
// needs no floor: buoyancy is the support, and a dry pit beside water keeps
// reading as a pit since each column keeps its own rule. The hull itself
// stays checked at the current dry level by the caller, so walking onto
// the edge never clips: the descent below the bank top happens through the
// vertical plane once the body overlaps water.
export function floatEntryOkAt(mob, x, z, refY, yaw, noseAlong = null) {
  const nose = noseAlong ?? mob.nose.along;
  for (let i = 0; i < 2; i++) {
    const along = i === 0 ? 0 : nose;
    const cx = x + Math.sin(yaw) * along, cz = z + Math.cos(yaw) * along;
    const surface = waterSurfaceTopAt(cx, cz, 0.05, refY + mob.h + 1);
    if (surface != null && surface >= refY - SWIM_LEVEL_EPS && surface <= refY + 1 + SWIM_LEVEL_EPS) {
      if (!centerHeadroom(cx, floatTargetY(surface, mob.h), cz, mob.h)) return false;
      continue;
    }
    const g = groundBelow(cx, refY + 1, cz);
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
    const g = groundBelow(nx + 0.5, level + 1, nz + 0.5);
    if (g == null || Math.abs(g - level) > 1e-3) continue;
    if (!cellFitsLevel(mob, nx, g, nz)) continue;
    return true;
  }
  return false;
}

// Dry bank within hop reach for floating detectors: ground strictly above
// the feet and at most a block above it, with fit + headroom at the bank
// top. Geometry only (the shore hop owns the exact physics): a floating
// mob detects a bank-level mouth like a water-level one, then hops onto
// the bank before threading. Water cells never read here (any water volume
// reads free through the liquid-blind rule above); dry callers keep the
// exact legacy rule.
export function bankLevelAt(mob, x, z, refY) {
  if (!mobCanFloat(mob)) return null;
  const g = groundBelow(x, refY + 1 + SWIM_LEVEL_EPS, z);
  if (g == null) return null;
  if (g <= refY + 1e-3 || g > refY + 1 + SWIM_LEVEL_EPS) return null;
  if (isLiquid(getBlock(Math.floor(x), Math.floor(g), Math.floor(z)))) return null;
  if (aabbIntersectsSolid(x, g + 0.01, z, mob.hw, mob.h)) return null;
  if (!centerHeadroom(x, g + 0.01, z, mob.h)) return null;
  return { y: g + 0.01, dry: true, surface: g };
}

// A bank slot for a floating entry commit: dry ground above the swim feet
// within hop reach — not water, not level ground. Water slots swim in and
// level slots walk in with no hop; only bank slots need the dock-and-hop.
export function isBankSlot(mob, x, z) {
  const refY = mob.pos.y;
  if (liquidSurface(x, refY, z, mob.hw, mob.h) != null) return false;
  const g = groundBelow(x, refY + 1 + SWIM_LEVEL_EPS, z);
  return g != null && g > refY + 1e-3 && g <= refY + 1 + SWIM_LEVEL_EPS;
}

// Whole-cell walkability for branch classification. One rule, wet or dry:
// commits never read liquid as an obstacle — for float-capable movers any
// water volume counts as traversable, whatever its height (wading, rising
// and sinking are execution business: stepper, float plane, liquid-column
// regime — never commit geometry). Named exceptions only:
//   (1) capability gate — non-float-capable mobs keep the dry wall rule;
//   (2) contact-lottery veto — a ride/ignore draw re-walls the water until
//       stuck re-picks (transitions.js, open roam only);
//   (3) solid overlap — rock is rock, lids included (no headroom, no match;
//       the regime drifts under lids, commits never aim through one).
// Dry cells keep the strict legacy rule (legal drop, headroom), so a
// staircase never passes for a tunnel mouth. Floating-blind reads pass
// floating = true: mouth, rail and crossing detectors pass it so flooded
// geometry detects like dry geometry; the bank hop-aware mode (bank = true)
// additionally counts a dry bank within hop reach, so a floating mob draws
// a bank-level mouth it will hop onto. Wall sensing keeps the live float
// drive, so banks still latch.
export function makeCellFree(mob, floating = false, bank = false) {
  const floatDrive = floating && mobCanFloat(mob);
  const bankDrive = bank && floatDrive;
  return (bx, bz) => {
    const refY = mob.pos.y;
    if (floatDrive) {
      // Bank-level mouths read first (hop-aware, bankLevelAt): a dry bank
      // within hop reach counts even when its stone sits in the swim body
      // column (the hop clears it) — but only where the entry scan asks
      // (bank=true). Then any reachable float surface (supportLevelAt:
      // flush runs, sunken water), then tall water above the shared window
      // as plain traversable volume (the mob wades or rises through it —
      // the window belongs to execution, never to commit geometry): the
      // hull must still fit at the current level, exactly like the
      // stepper's own pose gate.
      if (bankDrive && bankLevelAt(mob, bx + 0.5, bz + 0.5, refY)?.dry) return true;
      if (supportLevelAt(mob, bx + 0.5, bz + 0.5, refY)?.wet) return true;
      if (isLiquid(getBlock(bx, Math.floor(refY), bz)) &&
        !aabbIntersectsSolid(bx + 0.5, refY, bz + 0.5, mob.hw, mob.h) &&
        centerHeadroom(bx + 0.5, refY, bz + 0.5, mob.h)) return true;
    }
    for (let by = Math.floor(refY); by <= Math.floor(refY + mob.h - 1e-4); by++) {
      if (isSolidCell(bx, by, bz)) return false;
    }
    // Feet-row water already returned above when reachable; anything wet
    // left here is unreachable for a floater (no bank, no surface, no
    // volume fit) — and always a wall for a dry mover. Falls through to
    // the strict rule below, so stairs never read as mouths.
    if (!floatDrive && isLiquid(getBlock(bx, Math.floor(refY), bz))) return false;
    const g = groundBelow(bx + 0.5, refY + 1, bz + 0.5);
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
// over the bank span (a bank door cuts a wall standing two high — deck plus
// wall — while pool stones and open shores stand one high at most, so they
// never count as door flanks). Dry scans keep the single-span rule.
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
export function makeStepOk(mob, supported, floating, noseAlong, yaw, footNose = null, hwShrink = 0, soft = false, edge = false) {
  const foot = footNose ?? noseAlong;
  const hw = hwShrink > 0 ? Math.max(0.05, mob.hw - hwShrink) : mob.hw;
  // Same shrink on the nose disc (passing only): at noseAlong 0 the disc
  // sits inside the body box, so an unshrunk nose would veto the very
  // shoulder graze the shrunk body allows. shrink 0 keeps legacy exact.
  const nr = hwShrink > 0 ? Math.max(0.05, mob.nose.r - hwShrink) : mob.nose.r;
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
      const destWet = liquidOverlapAt(nx, mob.pos.y, nz, 0.05, mob.h);
      if (fl) {
        y = fl.y;
        floatStep = true;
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
    const gx = nx + Math.sin(yaw) * noseAlong, gz = nz + Math.cos(yaw) * noseAlong;
    if (floatStep) {
      const fitAt = (yy) => !aabbIntersectsSolid(nx, yy, nz, hw, mob.h)
        && !aabbIntersectsSolid(gx, yy, gz, nr, mob.h);
      if (!fitAt(mob.pos.y)) return false;
      if (!fitAt(y)) y = mob.pos.y;
      if (centerHeadroom(nx, y, nz, mob.h)) return true;
      // Contact slide: an already-touching floating hull may hold its line
      // or ease off the contact, never deepen it.
      const cur = bodyOverlapDepth(mob.pos.x, y, mob.pos.z, hw, mob.h);
      if (cur <= 1e-9) return false;
      const cand = bodyOverlapDepth(nx, y, nz, hw, mob.h);
      if (cand > cur + 1e-9) return false;
      return centerHeadroom(nx, y, nz, mob.h);
    }
    if (aabbIntersectsSolid(nx, y, nz, hw, mob.h)) return false;
    // Soft nose (the step commit): a snout hanging over a drop never vetoes
    // and a wall BESIDE it is a graze, not a block — the mob rounds a newel
    // post instead of stalling on its snout. A wall straight ahead still
    // stops the body. Probed at the step level (the float level afloat),
    // like every other disc check here.
    if (soft) {
      if (!noseOverDrop(mob, nx, nz, yaw) &&
        noseHitsSolid(gx, y, gz, nr + 0.03, mob.h, Math.sin(yaw), Math.cos(yaw), SOFT_NOSE_GRACE)) return false;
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
    // The refusal gate lives in the contact lottery (transitions.js): a
    // ride/ignore draw arms the veto below and the veto turns the
    // same water back into a wall until stuck re-picks the mob away.
    // The hull itself stays checked at the current dry level above, so
    // walking onto the edge never clips: the descent below the bank top
    // happens through the vertical plane once the body overlaps water.
    if (!floating && mobCanFloat(mob) && ((mob._transNoEntryT ?? 0) <= 0 || mob.liquid != null)
      && floatEntryOkAt(mob, nx, nz, mob.pos.y, yaw, foot)) return true;
    // Vetoed entry (lottery refusal): the mob never steps onto liquid — the
    // vetoed bank reads as a wall until it runs out. Covers the core and
    // nose columns alike.
    if (!floating && (mob._transNoEntryT ?? 0) > 0) {
      const wetBelow = (x, z) => {
        const bx = Math.floor(x), bz = Math.floor(z);
        for (let by = Math.floor(mob.pos.y); by >= Math.floor(mob.pos.y) - (mob.maxDrop ?? 1) - 1; by--) {
          if (isLiquid(getBlock(bx, by, bz))) return true;
        }
        return false;
      };
      // Already hanging over the liquid (a bank slide left the core column
      // there, the footprint still on the bank): the core column no longer
      // vetoes, so the body can step back off it — refusing every wet core
      // destination froze it on the spot. The nose column still refuses
      // heading further in.
      if (!wetBelow(mob.pos.x, mob.pos.z) && wetBelow(nx, nz)) return false;
      const gx = nx + Math.sin(yaw) * foot, gz = nz + Math.cos(yaw) * foot;
      if (wetBelow(gx, gz)) return false;
    }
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
  const g = groundBelow(nx, mob.pos.y + 1, nz);
  if (g == null || g >= mob.pos.y - 1e-3) return true;
  for (let by = Math.floor(g); by <= Math.floor(mob.pos.y); by++) {
    if (isLiquid(getBlock(Math.floor(nx), by, Math.floor(nz)))) return true;
  }
  const dirs = [[1, 0], [-1, 0], [0, 1], [0, -1]];
  for (const [dx, dz] of dirs) {
    const cx = Math.floor(nx) + dx + 0.5, cz = Math.floor(nz) + dz + 0.5;
    if (aabbIntersectsSolid(cx, g, cz, mob.hw, mob.h)) continue;
    const gg = groundBelow(cx, g + 1, cz);
    if (gg == null || Math.abs(gg - g) > 1e-3) continue;
    if (!centerHeadroom(cx, gg, cz, mob.h)) continue;
    return true;
  }
  return false;
}

// Segment walkability: the whole heading+dist strides legal — body fits
// at 0.5 m samples (overlapping coverage: 0.5 step < 0.64 body, no blind
// spots at voxel scale) with chained legal steps (never up, down at most
// maxDrop per sample, same dropAllowed as the stepper), dry feet at the
// destination (water en route stays swimmable for float walkers). One
// shared validation behind the farm picker and roam commits: picked
// targets never aim through walls, over cliffs, or uphill, so fences,
// house walls, and troughs bound targets emergently — no pen fork.
//
// Float-capable movers additionally validate mixed dry/water segments:
// water samples must hold a continuous reachable float level (drift level
// under a lid), dry-to-water entries must stay within the buoyant
// transition, water-to-dry steps must land on a shore at most at the water
// surface level, and wet-to-air samples may be plain lateral air exits
// (the same rule the stepper allows) whose landing carries the rest of
// the segment at its own level.
export function segmentWalkable(mob, x0, z0, x1, z1) {
  const floatCapable = mobCanFloat(mob);
  const dist = Math.hypot(x1 - x0, z1 - z0);
  const steps = Math.max(1, Math.ceil(dist / 0.5));
  let prevG = groundBelow(x0, mob.pos.y + 1, z0);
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
    const g = groundBelow(x, prevY + 1, z);
    if (g == null) return false;
    if (prevWet) {
      // Water-to-dry exit: only a shore at most at the water surface level
      // is plannable; the executor performs the physical hop onto it.
      if (prevSurface == null || g > prevSurface + SHORE_EXIT_EPS) return false;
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
export function strideTarget(mob, heading = null, rand = Math.random, minD = WANDER_MIN, maxD = WANDER_MAX) {
  const floatCapable = mobCanFloat(mob);
  for (let t = 0; t < 12; t++) {
    const h = heading ?? rand() * Math.PI * 2;
    const dist = minD + rand() * (maxD - minD);
    const sx = Math.floor(mob.pos.x + Math.sin(h) * dist) + 0.5;
    const sz = Math.floor(mob.pos.z + Math.cos(h) * dist) + 0.5;
    const gy = groundBelow(sx, mob.pos.y + 1, sz);
    let destOk = gy != null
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
    if (!segmentWalkable(mob, mob.pos.x, mob.pos.z, sx, sz)) continue;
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
      if (!aabbIntersectsSolid(mob.pos.x, ny, mob.pos.z, mob.hw, mob.h)) {
        mob.pos.y = ny;
      } else {
        mob.vel.y = 0;
        if (aabbIntersectsSolid(mob.pos.x, mob.pos.y, mob.pos.z, mob.hw, mob.h)) {
          // Wedged in place (embedded pose): the floor snap only unwedges
          // near the ground — a graze high above the floor is a lid bonk,
          // and snapping down would teleport the mob to the bottom and loop
          // the rise forever. Hold glued instead; the drift walks it out
          // sideways. The legacy floor snap never fires here: it would yank
          // a lid-pressed body straight to the bottom.
          const g = groundBelow(mob.pos.x, mob.pos.y, mob.pos.z);
          if (g != null && g <= mob.pos.y + 1e-3 && mob.pos.y - g <= (mob.maxDrop ?? 1) + 1) {
            if (!aabbIntersectsSolid(mob.pos.x, g, mob.pos.z, mob.hw, mob.h)) {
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
