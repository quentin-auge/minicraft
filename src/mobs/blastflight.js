// Blast flight (three-free): the airborne arc of a launched mob — the
// shared launch rule (core/launch.js stepAir, no input), world-wall
// glissade at the level border, support-snap or liquid-contact finish,
// the 6 s timeout. Owns the whole tick while airborne: no entry/nav/
// passage ticks, no plan, no separation. Extracted from mover.js;
// mover re-exports launchMobBlast for farm/main callers.
import { stepAir, gravityAt } from "../core/launch.js";
import { dimBound, dimInfinite } from "../core/store.js";
import { mobXZLimit, mobLevelHalf } from "../world/level.js";
import { MOON_MIN_Y, moonDimHas } from "../world/moon.js";
import { anyBodyAlive } from "../world/planets.js";
import { aabbIntersectsSolid, groundBelow, hasSupport, liquidSurface } from "./step.js";
import { resetMobMotion } from "./carry.js";
import { roamSpan } from "./roam.js";

const noBodyAlive = () => !anyBodyAlive();

// Blast flight: a mega pool throws the mob through the one shared airborne
// rule (core/launch.js stepAir — the exact player trajectory), so both bodies
// fly identically. While flying the whole ground machinery is parked (no
// entry/nav/passage ticks, no plan, no separation): the arc owns the frame
// until support returns or the timeout trips. World walls confine the
// flight: a clamped axis dies on that axis only (glissade — the tangent
// survives, the fall continues), so a launch never leaves the level.
export const BLAST_FLIGHT_TIMEOUT = 6;
export const BLAST_SUBSTEP = 0.5;
export function launchMobBlast(mob, vx, vy, vz) {
  // One relocation teardown (carry.js): lane/nav/roam/passage plus every
  // episode memory (step trail, ledge, maneuvers, ledgers) — the landing
  // spot must never inherit the launch spot's frozen episode.
  resetMobMotion(mob);
  if (mob.vel) mob.vel.y = 0;
  const dimName = mob.dim ?? "over";
  // Walls captured at launch (level edge under the mob, overworld only
  // below the band mid-plane): the whole flight rebounds off them —
  // a ground-band blast never throws a mob out of its level.
  const launchLim = mobXZLimit(dimName, mob.pos.y);
  const wallLim = launchLim != null &&
    Math.abs(mob.pos.x) <= launchLim && Math.abs(mob.pos.z) <= launchLim
    ? launchLim : null;
  mob._blast = { x: vx, y: vy, z: vz, t: 0, wallLim };
}
export function tickBlastFlight(mob, dt, pickTarget, rand) {
  const b = mob._blast;
  b.t += dt;
  const finish = () => {
    mob._blast = null;
    mob.fallFrom = mob.pos.y;
    if (mob.vel) mob.vel.y = 0;
    mob.target = pickTarget(mob, rand);
    mob.wanderT = roamSpan(rand);
    mob.stuckT = 0;
    mob.lastX = mob.pos.x;
    mob.lastZ = mob.pos.z;
    mob._adv = 0;
  };
  if (b.t > BLAST_FLIGHT_TIMEOUT) { finish(); return; }
  const dimName = mob.dim ?? "over";
  const wallLim = "wallLim" in b ? b.wallLim : mobXZLimit(dimName, mob.pos.y);
  const B = wallLim ?? dimBound(dimName);
  // No false floor in the void: beyond the level's XZ extent (or in a
  // wallless dim) there are no voxels at y = 0, so a blast flight must
  // fall through instead of sticking at y = 1 forever.
  const half = mobLevelHalf(dimName);
  const outsideLevel = half != null &&
    (Math.abs(mob.pos.x) > half || Math.abs(mob.pos.z) > half);
  const floor = (dimInfinite(dimName) || half == null || outsideLevel) ? -Infinity : 1;
  // One sky, one gravity: the Moon low-g rule reads through the same shared
  // helper as the player.
  const G = gravityAt(moonDimHas(dimName), noBodyAlive, mob.pos.y, MOON_MIN_Y);
  const speed = Math.hypot(b.x, b.y, b.z);
  const n = Math.max(1, Math.min(32, Math.ceil((speed * dt) / BLAST_SUBSTEP)));
  const s = dt / n;
  for (let i = 0; i < n; i++) {
    // The one airborne rule, no input: gravity, then the exponential bleed,
    // snapped below AIR_SNAP — a bottomless fall converges to vertical.
    if (!stepAir(b, s, G)) { b.x = 0; b.z = 0; }
    let nx = mob.pos.x + b.x * s, nz = mob.pos.z + b.z * s;
    // Invisible level walls: rebound off the level border so a launch
    // never throws a mob out of the level.
    const lo = -B + mob.hw, hi = B - mob.hw;
    if (nx < lo) { nx = lo; b.x = wallLim != null ? Math.abs(b.x) : 0; }
    else if (nx > hi) { nx = hi; b.x = wallLim != null ? -Math.abs(b.x) : 0; }
    if (nz < lo) { nz = lo; b.z = wallLim != null ? Math.abs(b.z) : 0; }
    else if (nz > hi) { nz = hi; b.z = wallLim != null ? -Math.abs(b.z) : 0; }
    if (!aabbIntersectsSolid(nx, mob.pos.y, nz, mob.hw, mob.h)) {
      mob.pos.x = nx; mob.pos.z = nz;
    } else if (!aabbIntersectsSolid(nx, mob.pos.y, mob.pos.z, mob.hw, mob.h)) {
      mob.pos.x = nx; b.z = 0;
    } else if (!aabbIntersectsSolid(mob.pos.x, mob.pos.y, nz, mob.hw, mob.h)) {
      mob.pos.z = nz; b.x = 0;
    } else {
      b.x = 0; b.z = 0;
    }
    let ny = mob.pos.y + b.y * s;
    if (ny < floor) { ny = floor; b.y = 0; }
    if (!aabbIntersectsSolid(mob.pos.x, ny, mob.pos.z, mob.hw, mob.h)) {
      mob.pos.y = ny;
    } else if (b.y < 0) {
      const g = groundBelow(mob.pos.x, mob.pos.y, mob.pos.z);
      if (g != null && g <= mob.pos.y + 1e-3 &&
        !aabbIntersectsSolid(mob.pos.x, g, mob.pos.z, mob.hw, mob.h)) mob.pos.y = g;
      finish();
      return;
    } else {
      b.y = 0;
    }
    if (b.y <= 0 && hasSupport(mob.pos.x, mob.pos.y, mob.pos.z, mob.hw)) {
      finish();
      return;
    }
    // Liquid contact ends the flight — the float plane takes over next
    // tick instead of sinking through water to the floor.
    if (liquidSurface(mob.pos.x, mob.pos.y, mob.pos.z, mob.hw, mob.h) != null) {
      finish();
      return;
    }
  }
  mob.lastX = mob.pos.x;
  mob.lastZ = mob.pos.z;
  mob._adv = 0;
  if (mob.root) mob.root.rotation.y = mob.yaw;
}

