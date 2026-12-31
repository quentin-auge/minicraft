// Separation backstop (three-free): positional depenetration between
// overlapping bodies after the drives ran — worst pair first, capped
// per-tick correction, wall/headroom/support vetoes, tangential slide
// for wall sandwiches. Extracted from mover.js; mover re-exports
// separateFarmMobs/sepSpotFree/worstPairPen/PUSH_* for farm and rigs.
import { worstPairPenAt, PASS_BUDGET, peerYOverlap } from "./collide.js";
import { mobXZLimit } from "../world/level.js";
import { onewideGhost, onewideOwns, onewidePoseOk } from "./onewide.js";
import { stepPassing } from "./crossing.js";
import { buildMobGrid, queryMobGrid } from "./grid.js";
import { normYaw } from "./corridor.js";
import {
  aabbIntersectsSolid, centerHeadroom, floatLevelAt, footingOk,
  hasSupport, headroomOk, mobFloatDrive,
} from "./step.js";

const _sepNear = [];
const _sqParts = new Float64Array(9);

// than this — a shallower brush is invisible at body scale and resolves
// on its own as the mobs walk past each other. Correcting every
// sub-centimetre touch is exactly what reads as shoving: the drive walks
// in, the backstop shoves back out, every tick.
export const PUSH_T = 0.07;
// Per-side per-iteration correction cap (m): no single shove may move a
// mob more than this in one tick, veto or not — deep overlaps converge
// over a few ticks instead of teleporting once. Combined with the
// threshold above, the backstop is invisible day-to-day and gentle when
// it must work (wall sandwiches, debug spawns).
export const PUSH_CAP = 0.025;

export function worstPairPen(a, b, i = 0, j = 1) {
  if (!peerYOverlap(a, b)) return null;
  return worstPairPenAt(a.pos.x, a.pos.z, Math.sin(a.yaw), Math.cos(a.yaw),
    a.hw, a.nose, a.tail, b, i, j);
}


// 1-wide sweep: a laned partner whose yaw is far off its lane axis swings
// its nose across the whole corridor width, whether it advances or not.
export function sweepingOffLane(o) {
  return o.lane != null && Math.abs(normYaw(o.yaw - o.lane.axis)) > 0.6;
}

// Passing window: a head-on meeting held open. Settle tail: the brief
// re-centering after the crossing (fast slide + wall grace, no peer
// budget needed any more — the peer is already behind).
export function passingActive(mob) {
  return (mob._passT ?? 0) > 0;
}
export function passSlideActive(mob) {
  return passingActive(mob) || (mob._passSettle ?? 0) > 0;
}

// Separation destination veto: a side moves only onto a free body with
// supported feet (nose circle included, so pushes never park a head in
// a wall), legal ground under every body circle, and headroom over
// each: drops deeper than maxDrop are air walls for pushes exactly as
// for steps, so herds never shove each other off cliffs.
export function sepSpotFree(mob, x, z) {
  // A push never drives a body deeper into a 1-wide partner than the
  // meeting allows (a sandwich would shove it core-first into the peer on
  // its other side); separating from the partner itself always passes.
  if (onewideOwns(mob) && !onewidePoseOk(mob, x, z, mob.yaw, true, true)) return false;
  const wallLim = mobXZLimit(mob.dim ?? "over", mob.pos.y);
  if (wallLim != null) {
    const lim = wallLim - mob.hw;
    if (x < -lim || x > lim || z < -lim || z > lim) return false;
  }
  if (mobFloatDrive(mob)) {
    const fl = floatLevelAt(mob, x, z, mob.pos.y);
    if (!fl) return false;
    if (aabbIntersectsSolid(x, fl.y, z, mob.hw, mob.h)) return false;
    const gx = x + Math.sin(mob.yaw) * mob.nose.along, gz = z + Math.cos(mob.yaw) * mob.nose.along;
    if (aabbIntersectsSolid(gx, fl.y, gz, mob.nose.r, mob.h)) return false;
    return centerHeadroom(x, fl.y, z, mob.h);
  }
  if (aabbIntersectsSolid(x, mob.pos.y, z, mob.hw, mob.h)) return false;
  const gx = x + Math.sin(mob.yaw) * mob.nose.along, gz = z + Math.cos(mob.yaw) * mob.nose.along;
  if (aabbIntersectsSolid(gx, mob.pos.y, gz, mob.nose.r, mob.h)) return false;
  if (!hasSupport(x, mob.pos.y, z, mob.hw)) return false;
  if (!footingOk(mob, x, z, mob.pos.y)) return false;
  return headroomOk(mob, x, z, mob.pos.y);
}

// Hard separation safety net over one dimension's mobs: positional
// depenetration on the yaw-oriented body circles (core + nose + tail),
// worst circle pair first, up to 8 iterations (dense pen pileups cascade:
// clearing one pair can press another, so 3 iterations leave residue).
// Shallow brushes at or under PUSH_T are left alone (invisible, and the
// drives walk them out on their own) — correcting those is the visible
// shove. Deeper overlaps correct fractionally, so a single tick never
// teleports a mob: the residue converges over the following ticks, and
// the veto still parks heads out of walls. Separation runs center to
// center (never along the worst pair's own axis): competing circle pairs
// would otherwise ping-pong the correction between their normals and hold
// a steady overlap forever. Coincident centers fall back to the worst
// pair's deterministic axis. A vetoed side stays put and the other side
// takes the damped correction; both vetoed slides tangentially instead of
// keeping the overlap (wall sandwiches unstack sideways, never into rock).
// Y-gated so a faller never shoves a walker below.
// Alloc-free: circle centers stay in locals, pairs share one loop.
// grid (optional, same tick's buildMobGrid) restricts each mob to neighbors
// within 2.5 m — a superset of every circle-pair reach — re-sorted to legacy
// index order with the same i/j pair indices, so results are bit-identical.
// The grid is rebuilt every iteration: depenetration moves bodies, and a
// stale grid would miss pairs formed by an earlier cascade. Null grid =
// legacy all-pairs scan.
export function separateFarmMobs(list, grid = null) {
  // Position index for legacy i/j order under the grid path (farm and rigs
  // keep _peerIdx == position, but the index map is exact regardless).
  let idx = null;
  if (grid) { idx = new Map(); for (let k = 0; k < list.length; k++) idx.set(list[k], k); }
  // Per-tick correction budget per mob: no mob ever moves more than
  // PUSH_CAP in one tick, however many pairs and iterations touch it.
  // Corrections past the budget wait for the next tick — a deep overlap
  // resolves as a short glide, never a teleport.
  const spent = new Map();
  // Iteration budget scales down at pileup density: a 30-pile moves every
  // iteration, so 8 full rebuilds cost 9 grids + ~3.5k pen tests per tick.
  // Convergence stays geometric (deep residue waits for the next ticks);
  // all existing rigs run ≤ 12 mobs and keep the full 8.
  const maxIter = list.length > 12 ? 5 : 8;
  for (let iter = 0; iter < maxIter; iter++) {
    let moved = false;
    const g = grid ? buildMobGrid(list, grid.cell) : null;
    for (let i = 0; i < list.length; i++) {
      const a = list[i];
      if (!a.alive) continue;
      let mates = null;
      if (g) {
        queryMobGrid(g, a.pos.x, a.pos.z, 2.5, _sepNear);
        mates = _sepNear.filter((b) => b !== a && b.alive && (idx.get(b) ?? -1) > i);
        mates.sort((p, q) => (idx.get(p) ?? 0) - (idx.get(q) ?? 0));
      }
      const inner = mates ?? null;
      const n = inner ? inner.length : 0;
      for (let k = 0; k < (inner ? n : list.length - i - 1); k++) {
        const b = inner ? inner[k] : list[i + 1 + k];
        if (!b.alive) continue;
        // Mutually passing pair: the drives own the meeting (gates bound it
        // to PASS_BUDGET) — the tangential wall-sandwich slide below would
        // push both back apart along the corridor and read as a crawl. The
        // backstop resumes the residue the tick the window drops.
        // A pair that no longer advances is NOT skipped: the crossing
        // budget is deliberately relaxed (the two bodies may overlap), so a
        // pair wedged inside each other would be skipped for good and
        // freeze where it stands. A stuck pair is pushed apart instead — the
        // mob backs out of the interlock and the pair re-approaches. (This
        // holds for open meetings too, not just 1-wide ones: a stalled
        // window is a wedge, not a working crossing.)
        const wedged = (a._adv ?? 1) < 1e-9 && (b._adv ?? 1) < 1e-9;
        if (!wedged && passingActive(a) && passingActive(b) && a._passPeer === b && b._passPeer === a &&
          (!onewideOwns(a) ||
            (!sweepingOffLane(a) && !sweepingOffLane(b) &&
              onewidePoseOk(a, a.pos.x, a.pos.z, a.yaw, false, true) && onewidePoseOk(b, b.pos.x, b.pos.z, b.yaw, false, true)))) continue;
        // A pair passing through each other (R9 ghost, step crossing): no
        // push either.
        if (onewideGhost(a, b) || stepPassing(a, b)) continue;
        const w = worstPairPen(a, b, i, inner ? (idx.get(b) ?? 0) : i + 1 + k);
        if (!w || w.pen <= PUSH_T) continue;
        // Vertically disjoint bodies never intersect in 3D (a climber
        // passing under a floater): the XZ-only circles over-report the
        // meeting, so the backstop holds off — same 3D read as the grind
        // scan below.
        if (a.pos.y >= b.pos.y + (b.h ?? 1) - 0.05 || b.pos.y >= a.pos.y + a.h - 0.05) continue;
        // Two floaters confined from above own their squeeze (the liquid
        // gates bound it): heads and tails sliding past each other are not
        // pushed back apart — only merging cores or parts past the passing
        // budget are.
        if (a._liquidConfined && b._liquidConfined && w.pen <= PASS_BUDGET) {
          _sqParts.fill(0);
          worstPairPenAt(a.pos.x, a.pos.z, Math.sin(a.yaw), Math.cos(a.yaw), a.hw, a.nose, a.tail, b, 0, 0, _sqParts);
          if (_sqParts[0] <= PUSH_T) continue;
        }
        // Floating-pile unpeel: two stalled swimmers slide sideways past
        // each other (validated, capped, gliding) instead of shoving along
        // the center axis — the drives own the meeting, the backstop only
        // slides. Both float here by construction, hence the halved share
        // (same glide as below). Dry wedged pairs keep the axial push.
        if (wedged && (a._wasFloating ?? false) && (b._wasFloating ?? false)) {
          let fx = w.nx, fz = w.nz;
          const fox = a.pos.x - b.pos.x, foz = a.pos.z - b.pos.z;
          const fod2 = fox * fox + foz * foz;
          if (fod2 >= 1e-8) { const fod = Math.sqrt(fod2); fx = fox / fod; fz = foz / fod; }
          let fa = Math.min(w.pen / 8, PUSH_CAP - (spent.get(a) ?? 0));
          let fb = Math.min(w.pen / 8, PUSH_CAP - (spent.get(b) ?? 0));
          if (fa < 0) fa = 0;
          if (fb < 0) fb = 0;
          const tx = -fx, tz = fz;
          let applied = false;
          if (fa > 0 && sepSpotFree(a, a.pos.x + tx * fa, a.pos.z + tz * fa) &&
            sepSpotFree(b, b.pos.x - tx * fb, b.pos.z - tz * fb)) {
            a.pos.x += tx * fa; a.pos.z += tz * fa;
            b.pos.x -= tx * fb; b.pos.z -= tz * fb;
            applied = true;
          } else if (fa > 0 && sepSpotFree(a, a.pos.x - tx * fa, a.pos.z - tz * fa) &&
            sepSpotFree(b, b.pos.x + tx * fb, b.pos.z + tz * fb)) {
            a.pos.x -= tx * fa; a.pos.z -= tz * fa;
            b.pos.x += tx * fb; b.pos.z += tz * fb;
            applied = true;
          }
          if (applied) {
            if (fa > 0) { spent.set(a, (spent.get(a) ?? 0) + fa); a._pushed = true; }
            if (fb > 0) { spent.set(b, (spent.get(b) ?? 0) + fb); b._pushed = true; }
            moved = true;
          }
          continue;
        }
        // Center-to-center axis (see header): strictly grows body distance.
        let nx = w.nx, nz = w.nz;
        const ox = a.pos.x - b.pos.x, oz = a.pos.z - b.pos.z;
        const od2 = ox * ox + oz * oz;
        if (od2 >= 1e-8) { const od = Math.sqrt(od2); nx = ox / od; nz = oz / od; }
        // Damped and capped: each side takes a quarter of the penetration
        // per iteration, never more than PUSH_CAP per tick total — deep
        // converge geometrically instead of teleporting, and a
        // vetoed side never dumps its full share onto the other side
        // (that full transfer is the visible directional shove: one mob
        // shoved in the other's direction). Two floating bodies correct
        // half as fast again when stacked (a climber passing under a
        // floater) or crossing on different bearings (open-pool meets):
        // buoyancy meetings yield through the drives (pace, strafe,
        // pass-under), the backstop only depenetrates — it never shoves
        // swimmers. Side-by-side cruisers on the same bearing separate at
        // full rate instead: the drives converge them faster than the
        // halved backstop separates, so they ride pressed flank-to-flank.
        // Dry-land convergence stays bit-identical.
        const stacked = Math.abs(a.pos.y - b.pos.y) > 0.25 * Math.min(a.h, b.h ?? a.h);
        const sameBearing = Math.sin(a.yaw) * Math.sin(b.yaw)
          + Math.cos(a.yaw) * Math.cos(b.yaw) > 0.5;
        const coCourse = sameBearing && (a._adv ?? 0) > 1e-9 && (b._adv ?? 0) > 1e-9;
        const glide = (a._wasFloating && b._wasFloating && (stacked || !coCourse)) ? 0.5 : 1;
        // Co-course cruisers share a doubled correction: the drives pull
        // them together every tick, so the standard quarter-share settles
        // below touch distance — the doubled share holds them apart at the
        // generous hitbox instead. Same per-pair ceiling, no new shove.
        const share = (a._wasFloating && b._wasFloating && !stacked && coCourse) ? w.pen / 2 : w.pen / 4;
        let da = Math.min(share * glide, PUSH_CAP - (spent.get(a) ?? 0));
        let db = Math.min(share * glide, PUSH_CAP - (spent.get(b) ?? 0));
        // A mob on a plan is never shoved: the whole correction goes to
        // the other side, so the planned line stays exact (the plan owns
        // the priority, the other mob gives way).
        if (a.nav != null && b.nav == null) {
          da = 0;
          db = Math.min((w.pen / 2) * glide, PUSH_CAP - (spent.get(b) ?? 0));
        } else if (b.nav != null && a.nav == null) {
          db = 0;
          da = Math.min((w.pen / 2) * glide, PUSH_CAP - (spent.get(a) ?? 0));
        }
        if (da < 0) da = 0;
        if (db < 0) db = 0;
        if (!sepSpotFree(a, a.pos.x + nx * da, a.pos.z + nz * da)) { da = 0; db = Math.min((w.pen / 4) * glide, PUSH_CAP - (spent.get(b) ?? 0)); if (db < 0) db = 0; }
        if (!sepSpotFree(b, b.pos.x - nx * db, b.pos.z - nz * db)) {
          db = 0;
          if (da === 0) {
            // Double veto (wall sandwich): slide tangentially instead of
            // keeping the overlap — walls veto the axis, the tangent stays
            // inside the corridor. Deterministic side order, capped share.
            let ta = Math.min((w.pen / 4) * glide, PUSH_CAP - (spent.get(a) ?? 0));
            let tb = Math.min((w.pen / 4) * glide, PUSH_CAP - (spent.get(b) ?? 0));
            if (ta < 0) ta = 0;
            if (tb < 0) tb = 0;
            const tx = -nz, tz = nx;
            if (ta > 0 && sepSpotFree(a, a.pos.x + tx * ta, a.pos.z + tz * ta) &&
              sepSpotFree(b, b.pos.x - tx * tb, b.pos.z - tz * tb)) {
              da = ta; db = tb; nx = tx; nz = tz;
            } else if (ta > 0 && sepSpotFree(a, a.pos.x - tx * ta, a.pos.z - tz * ta) &&
              sepSpotFree(b, b.pos.x + tx * tb, b.pos.z + tz * tb)) {
              da = ta; db = tb; nx = -tx; nz = -tz;
            } else continue;
          }
        }
        a.pos.x += nx * da;
        a.pos.z += nz * da;
        b.pos.x -= nx * db;
        b.pos.z -= nz * db;
        if (da > 0) { spent.set(a, (spent.get(a) ?? 0) + da); a._pushed = true; }
        if (db > 0) { spent.set(b, (spent.get(b) ?? 0) + db); b._pushed = true; }
        if (da > 0 || db > 0) moved = true;
      }
    }
    if (!moved) break;
  }
}
