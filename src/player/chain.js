// Chained editing: hold-to-paint, hold-to-dig, and hold-still bridge stairs.
// Hold-chain rules: paint, dig, and hold-still bridge share one registry.
// This file owns the rules, main.js owns the wiring. Timers run on the sim
// dt passed into tickChain, so pause freezes the chain mid-hold.
// Three-free: directions are plain {x,y,z} vectors (duck-typed for the real
// camera), so the headless harness drives the real sweep with node direct.
import { AIR, isLiquid, effectiveLiquidAnchor } from "../core/blocks.js";
import { lineStep } from "../core/gridwalk.js";
import { planetBodyAtPlaced, bodyReady, activeBodySeed, rayBodyHit, bodyContainsPoint, CELESTIAL_FADE_Y, MOON_R } from "../world/planets.js";
import { isBodyLakeCol, bodyCellSolid, projectSurfaceTarget, MOON_THICK, MOON_SURFACE_Y } from "../world/moon.js";

// Minimal direction vector (camera-compatible: getWorldDirection only needs
// set + normalize; tests pass plain {x,y,z} through the same path).
class V3 {
  constructor(x = 0, y = 0, z = 0) { this.x = x; this.y = y; this.z = z; }
  set(x, y, z) { this.x = x; this.y = y; this.z = z; return this; }
  copy(v) { this.x = v.x; this.y = v.y; this.z = v.z; return this; }
  clone() { return new V3(this.x, this.y, this.z); }
  lerp(v, t) { this.x += (v.x - this.x) * t; this.y += (v.y - this.y) * t; this.z += (v.z - this.z) * t; return this; }
  negate() { this.x = -this.x; this.y = -this.y; this.z = -this.z; return this; }
  normalize() { const l = Math.hypot(this.x, this.y, this.z) || 1; this.x /= l; this.y /= l; this.z /= l; return this; }
  angleTo(v) {
    const a = Math.hypot(this.x, this.y, this.z) || 1, b = Math.hypot(v.x, v.y, v.z) || 1;
    const d = (this.x * v.x + this.y * v.y + this.z * v.z) / (a * b);
    return Math.acos(Math.max(-1, Math.min(1, d)));
  }
}

// Single spec object: every threshold lives here, never scattered.
export const CHAIN_SPEC = {
  hold: 1.0, // dead time before repeats start (both buttons)
  rate: 10, // repeat rate at hold end (per second)
  accel: 10, // rate gain per extra held second
  maxRate: 60, // repeat cap
  range: 4, // anchor radius: chained cells sit near the hold's history
  chordCells: 2, // one aim sample per this many surface cells along the arc:
  // every sample lands ~2 cells from the previous, so the walk only bridges
  // micro-gaps and the chord never sags through curved relief — no arc
  // follower, shell router, or exit repave needed. Capped by sampleMax.
  sampleMax: 256, // sweep sample cap: 512 arc cells per tick, paced over ticks
  voxelSteps: 384, // capped DDA guard: covers every streamed occluder plus margin
  movePx: 15, // deliberate-travel gate (unscaled px): right-hold skips the dead time past this
  bridgeStillPx: 15, // stillness tolerance (unscaled px): left-hold ignores summed travel below this
  stillCells: 0.5, // distance-scaled gates: surface cells of travel that count as
  moveCells: 0.5, // deliberate movement at any aim range (a far disc crosses in
  // a few px: pixel thresholds would span ~1000 cells at 30k and either latch
  // bridge stairs mid-paint or stall the sweep until the aim leaves the disc)
  maxStepsPerTick: 2, // bound repeater iterations per frame; surplus is dropped
  sweepWalkPerTick: 128, // placements per tick, shared by paint and dig
  sweepWalkSteps: 512, // hard cap on walk attempts per tick (handled ground passes free)
  jumpCells: 6, // base pen motion (L1): fresh re-seeds and own-paint
  // teleports must land within this of the tip, and each paint sample may
  // travel at most this plus a quarter of the tick's swept arc — nudges stay
  // on their surface while violent sweeps bridge grazing jumps.
  jumpHard: 2, // hard-ceiling multiple of the per-sample travel allowance:
  // a teleport pick jumps far beyond what the sweep's own interpolation can
  // bridge (samples sit ~2 arc-cells apart), so past twice the allowance the
  // pen lifts instead of carpeting the gap — even tangentially on the same
  // surface with no void in between. Unfinished walks replay free of it
  // (they walk far by design).
  surfaceTurnDot: 0.55, // surface-turn gate: rounded corners (45°, dot 0.71)
  // read as the same surface, orthogonal turns (wall-to-floor, dot 0) end the
  // stroke — a trunk-to-soil jump lifts the pen instead of auto-joining, and
  // soil never re-seeds ahead of an unfinished trunk stroke, so the line
  // cannot grow a hole.
  anchorCap: 64, // per-bucket anchor cap: near() scans at most 27 buckets
};

// Anchors: every placed/removed cell of this hold (failed attempts count, so
// a paused stroke resumes across refused cells). Cleared on press/release
// only, never mid-hold. Bucketed by floor(c/range) cells, 27-cell lookup.
export class AnchorStore {
  constructor() {
    this.buckets = new Map();
  }
  clear() {
    this.buckets.clear();
  }
  get size() {
    return this.buckets.size;
  }
  push(x, y, z) {
    const r = CHAIN_SPEC.range;
    const k = Math.floor(x / r) + "," + Math.floor(y / r) + "," + Math.floor(z / r);
    let b = this.buckets.get(k);
    if (!b) {
      b = [];
      this.buckets.set(k, b);
    }
    b.push([x, y, z]);
    // Sliding window per bucket: only the newest anchorCap cells answer
    // near(). Old history ages out harmlessly: the walk creeps one adjacent
    // cell at a time from the frontier, and every step re-gates near.
    if (b.length > CHAIN_SPEC.anchorCap) b.splice(0, b.length - CHAIN_SPEC.anchorCap);
  }
  near(x, y, z) {
    return this.nearWithin(x, y, z, CHAIN_SPEC.range);
  }
  // Same bucket scan at any radius (dig fresh-segment resume scales with the
  // sample spacing; the fixed range-4 gate is sub-pixel at celestial range).
  nearWithin(x, y, z, r) {
    if (this.buckets.size === 0) return true;
    const R = CHAIN_SPEC.range;
    const r2 = r * r;
    const bx = Math.floor(x / R), by = Math.floor(y / R), bz = Math.floor(z / R);
    const span = Math.max(1, Math.ceil(r / R));
    for (let dx = -span; dx <= span; dx++)
      for (let dy = -span; dy <= span; dy++)
        for (let dz = -span; dz <= span; dz++) {
          const b = this.buckets.get((bx + dx) + "," + (by + dy) + "," + (bz + dz));
          if (!b) continue;
          for (const [ax, ay, az] of b) {
            if ((x - ax) ** 2 + (y - ay) ** 2 + (z - az) ** 2 <= r2) return true;
          }
        }
    return false;
  }
}

// Hold state: one per game (both buttons share the anchor store).
export function createChainState() {
  return {
    hold: { 0: { down: false, t: 0, acc: 0 }, 2: { down: false, t: 0, acc: 0 } },
    anchors: new AnchorStore(),
    chainId: null, // block id latched at left press; mid-hold slot switches are no-ops
    chainHome: null, // bridge cursor: where the stroke/press stopped, resumed while held
    chainPlat: null, // plateau running average (flat blocks per 1 rise/fall)
    chainSpin: 0, // spiral turn counter
    leftMoved: false, // mouse moved since last paint tick (one stroke per event)
    leftEverMoved: false, // deliberate travel since press (kills bridge path)
    leftMoveAcc: 0, // summed raw travel since press; gates leftMoved/leftEverMoved
    leftTimer: 0, // stillness accumulator before bridge latches
    leftStairs: false, // bridge mode latched
    leftNoPlace: false, // extension guard (master: TNT-locked aim); never set here
    rightMoved: false, // deliberate travel past movePx (skips the dead time past this)
    rightMoveAcc: 0,
    moveScaled: false, // move accumulators hold surface cells (aim-scaled) once
    // the caller passes a range; unscaled px before that
    paintHasPrev: false,
    paintPrevDir: new V3(0, 0, -1),
    paintPrevEye: new V3(),
    paintPlacedCells: new Set(), // prevents a paint stroke from stacking off its own blocks
    paintSwept: false, // a sweep placed this hold: stillness no longer latches bridge stairs
    paintLast: null, // persistent walk cursor across ticks (progressive strokes)
    paintDist: 0, // last measured eye-to-target distance (resume without a live pick)
    paintSawTarget: true, // whether the last sweep resolved at least one sample (gates prev-ray advance)
    chainTip: null, // last placed (or traversed own-paint) cell of the current
    // chain segment: every new paint placement must touch it by face or
    // edge (18-connectivity, corners excluded), else the segment stops
    digLast: null,
    digDist: 0,
    digSawTarget: true,
    paintDone: true, // false when the walk budget ran out: re-sweep next tick
    digDone: true,
    finishPaint: null, // post-release arc snapshot, drained by finish ticks
    finishDig: null,
    bodyAnchors: new Set(), // celestial body keys the stroke touches (sub-reveal guard only)
    walkBudget: 0, // refilled by tickChain every tick, shared by both sweeps
    walkSteps: 0, // hard work cap per tick, shared by both sweeps
    digHasPrev: false,
    digPrevDir: new V3(0, 0, -1),
    digPrevEye: new V3(),
    eye: null, // the shared sweep eye (_sEye scratch, lerped per sample by
    // the sweeps): the one eye-side read for skin gates and dig hugs, so
    // internals read s.eye instead of threading an eye parameter
  };
}

// Chain adjacency: two cells belong to the same painted chain only when
// they share exactly one face (L1 == 1) or exactly one edge (planar
// diagonal, L1 == 2) — corner-only contact (1,1,1) or any gap breaks the
// chain and stops the stroke instead of bridging it.
export function chainAdjacent(a, b) {
  const dx = Math.abs(a[0] - b[0]), dy = Math.abs(a[1] - b[1]), dz = Math.abs(a[2] - b[2]);
  const m = Math.max(dx, dy, dz), s = dx + dy + dz;
  return m <= 1 && s >= 1 && s <= 2;
}

export function chainAnchorPush(s, x, y, z) {
  pushAnchor(s, x, y, z);
}

// Anchor push that also records the celestial body (if any) the cell sits
// on, for the sub-reveal finish guard.
function pushAnchor(s, x, y, z) {
  s.anchors.push(x, y, z);
  const b = planetBodyAtPlaced(x, y, z);
  if (b) s.bodyAnchors.add(b.key);
}

// Paint support for one cell. Real voxel support counts, ignoring this
// hold's fresh paint entirely (a sweep never stacks on itself: no neighbour
// may be owned — towers stay a discrete-tap gesture, strokes stay
// single-layer ground chains). A column that already holds fresh paint is
// ineligible outright (no second layer above it, no repaint of the cell
// itself). On an unbuilt body
// the voxels are still air, so support also reads procedurally (solid cap or
// shell neighbour, lake water at/below the cap). Procedurally solid interior
// chords are never painted: the hug climbs them or the stroke stops.
const _supDirs = [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]];
function sweepPaintable(s, ctx, x, y, z) {
  if (s.paintPlacedCells.has(x + "," + y + "," + z)) return false;
  const b = planetBodyAtPlaced(x, y, z);
  const unbuilt = b && !bodyReady(activeBodySeed(), b.key);
  if (unbuilt && bodyCellSolid(b, x, y, z)) return false;
  const get = ctx.getBlock;
  const owned = (ax, ay, az) => s.paintPlacedCells.has(ax + "," + ay + "," + az);
  // One support rule, two sources: real voxels, plus procedural cap/shell
  // neighbours on unbuilt bodies (lake water at/below the cap counts).
  for (const [dx, dy, dz] of _supDirs) {
    const nx = x + dx, ny = y + dy, nz = z + dz;
    const sid = get(nx, ny, nz);
    if (sid !== AIR && !isLiquid(sid) && !owned(nx, ny, nz)) return true;
    if (unbuilt) {
      if (bodyCellSolid(b, nx, ny, nz)) return true;
      if (ny <= b.top && isBodyLakeCol(b, activeBodySeed(), nx, nz)) return true;
    }
  }
  return false;
}

// Lake wells never sweep (neither above nor inside): the stroke stands on
// them and walks on, painting both shores end to end instead of bridging.
function lakeBlocked(x, y, z) {
  const b = planetBodyAtPlaced(x, y, z);
  if (!b) return false;
  return isBodyLakeCol(b, activeBodySeed(), x, z);
}

// Region-hidden strokes lift the pen: while the eye sits below the reveal
// band the body meshes stay hidden, so painting would land invisible voxels.
function blindLift(eyeY) {
  return eyeY < CELESTIAL_FADE_Y;
}

// A walk cell is actable only near the stroke history (range-4 buckets;
// empty history passes, so a fresh press seeds anywhere). No same-body
// waiver: the walk's own contiguity plus per-cell eligibility carry the
// stroke, and anything far from the laid line lifts the pen instead of
// teleporting — at any distance, on every surface.
function walkCellPass(s, x, y, z) {
  return s.anchors.near(x, y, z);
}
export function chainAnchorNear(s, x, y, z) {
  return s.anchors.near(x, y, z);
}
export function chainAnchorClear(s) {
  s.anchors.clear();
  s.bodyAnchors.clear();
}

// Landing cell for the bridge: one grid step ahead of the player at feet
// level. Over a cliff this prolongs the terrain straight out at foot level;
// solid cells build nothing, liquids are free cells (builds through water).
export function feetDest(px, py, pz, yaw, getBlock, isOob) {
  const cx = Math.round(px - Math.sin(yaw));
  const cz = Math.round(pz - Math.cos(yaw));
  const fy = Math.floor(py);
  if (isOob(cx, fy, cz)) return null;
  const c = getBlock(cx, fy, cz);
  if (c !== AIR && !isLiquid(c)) return null;
  return [cx, fy - 1, cz];
}

// Next grid cell along the straight ray from (fx,fy,fz) toward (dx,dy,dz).
// (Moved to core/gridwalk.js as the generic; re-exported here for compat.)
export { lineStep };

const _dir = new V3();
const _eye = new V3();
const _sDir = new V3();
const _sEye = new V3();

export function chainSavePaintRay(s, camera) {
  camera.getWorldDirection(s.paintPrevDir);
  s.paintPrevEye.copy(camera.position);
  s.paintHasPrev = true;
}
export function chainSaveDigRay(s, camera) {
  camera.getWorldDirection(s.digPrevDir);
  s.digPrevEye.copy(camera.position);
  s.digHasPrev = true;
}

// Samples per surface cells along the arc, not per angle: a far pixel spans
// tens of voxels, so distance-scaled steps would starve curved strokes and
// cut the dome between sparse samples. Arc length in cells over the chord
// budget keeps the sag sub-cell at any range — including violent close-range
// flicks past 90°: the lerped-ray arc still spans the dome, so sampling
// stays dense instead of collapsing to one chord that tunnels the shell.
function sweepCount(prevDir, liveDir, prevEye, liveEye, dist) {
  const arc = sweepArc(prevDir, liveDir, dist);
  return Math.min(CHAIN_SPEC.sampleMax, Math.max(1, Math.ceil(arc / CHAIN_SPEC.chordCells)));
}

// Arc length in surface cells between two aim rays at the working distance:
// drives both the sample density above and the per-sample travel allowance
// below (a nudge sweeps ~no arc and may barely travel; a violent flick
// sweeps hundreds of cells and may bridge grazing discontinuities).
function sweepArc(prevDir, liveDir, dist) {
  return Math.max(1, dist * prevDir.angleTo(liveDir));
}

// Fresh-segment resume allowance shared by paint and dig: two sample
// spacings along this tick's arc (the absolute jumpCells floor covers nudge
// ticks). At celestial range one sample spacing is tens of cells, so an
// absolute gate is sub-pixel there: resumes either never fire (stroke dies
// at the tap) or seed islands. One rule — every resume walks from the tip.
function sweepResumeAllowance(arcCells, n) {
  return Math.max(CHAIN_SPEC.jumpCells, Math.ceil((arcCells / n) * 2));
}

// One aim sample's target cell at any distance. Analytic first: the exact
// procedural surface for an unbuilt body straight from the ray (no DDA
// walk), so a 30000-deep sweep costs slabs plus one capped DDA instead of
// thousands of voxel steps per sample. Voxels win whenever they must: a
// nearer local hit, or any built body (which needs the full voxel re-pick).
// Returns {hit} (voxel pick), {x,y,z} (analytic surface), or {lift:true}
// (void, lake well, off-body — the caller strands the pen and re-gates).
function sweepRayTarget(ctx, eye, dir, skip) {
  const seed = activeBodySeed();
  const bh = rayBodyHit(eye, dir);
  if (!bh) {
    // No body on the ray: fall back to the full local pick (same 1024-step
    // DDA the base sweep always used). The capped voxel guard below exists
    // only to rule out near occluders before projecting an unbuilt body —
    // it must never strand distant body-less terrain the full pick reaches.
    const hit = ctx.pick(eye, dir, skip);
    return hit ? { hit } : { lift: true };
  }
  const dv = ctx.pickVoxel ? ctx.pickVoxel(eye, dir, skip) : null;
  if (bodyReady(seed, bh.spec.key)) {
    const hit = ctx.pick(eye, dir, skip);
    return hit ? { hit } : { lift: true };
  }
  if (dv && dv.t < bh.t) return { hit: dv };
  const p = projectSurfaceTarget(bh, seed);
  return p ? { x: p.x, y: p.y, z: p.z } : { lift: true };
}

// Safety net for full-pick hits on unbuilt bodies: project geometric AIR
// picks onto the procedural surface (same gates downstream, no far branch).
function sweepTarget(hit) {
  if (!hit || !hit.face) return null;
  const spec = hit.body ?? hit.spec;
  if (spec && hit.id === AIR && !bodyReady(activeBodySeed(), spec.key)) {
    return projectSurfaceTarget(hit, activeBodySeed());
  }
  return null;
}

// One aim sample's paint cell: voxel face-adjacent placement, or the exact
// analytic surface (same gates downstream either way). Geometric AIR picks
// (a far ray that missed every voxel but struck a body's volume) always
// project: the raw cell sits under the shell or off-disc, and walking at it
// dives the stroke into the void behind the surface. An unprojectable graze
// (off-disc, lake well) lifts the pen instead of dotting the void. A
// descending ray onto a side face paints beside the block (exactly where
// a punctual click lands) — unless the stroke already stands above the
// hit block (tipY > hit.y: a top surface in progress, rim/terrain-top
// grazing), where the cell above is the same surface's continuation and
// the lift keeps the walk on it. Without the tip gate the lift painted
// both faces of a placed row swept laterally (tip level with the row).
// Corner-clipped voxel picks lift along the face normal to the first open
// cell: a grazing ray can enter a stair column below its top, leaving the
// face cell inside the same skin, and the walk would then aim back into rock
// it already stands on. The lift stops at this hold's own paint instead of
// climbing past it: a ray re-hitting the fresh stroke must traverse the own
// cell (handled below), never stack a new block on top of it.
// The top-lift rule above, as one predicate.
function topLiftApplies(s, hit, dir) {
  return (hit.face[0] || hit.face[2]) && dir && dir.y < 0 && s && s.chainTip && s.chainTip[1] > hit.y;
}
function paintCellOf(r, ctx, s, dir) {
  if (r.hit !== undefined) {
    if (r.hit.id === AIR) {
      const proj = projectSurfaceTarget(r.hit, activeBodySeed());
      if (proj) return { x: proj.x, y: proj.y, z: proj.z, hit: r.hit };
      return { lift: true };
    }
    const f = r.hit.face;
    if (ctx && topLiftApplies(s, r.hit, dir)) {
      const ax = r.hit.x, ay = r.hit.y + 1, az = r.hit.z;
      const aid = ctx.getBlock(ax, ay, az);
      if (aid === AIR || isLiquid(aid)) return { x: ax, y: ay, z: az, hit: r.hit };
    }
    let x = r.hit.x + f[0], y = r.hit.y + f[1], z = r.hit.z + f[2];
    if (ctx) {
      for (let i = 1; i <= 4; i++) {
        if (s && s.paintPlacedCells.has(x + "," + y + "," + z)) break;
        const id = ctx.getBlock(x, y, z);
        if (id === AIR || isLiquid(id)) break;
        x += f[0];
        y += f[1];
        z += f[2];
      }
    }
    return { x, y, z, hit: r.hit };
  }
  return { x: r.x, y: r.y, z: r.z, hit: null };
}

// One aim sample's dig cell: the voxel itself, or the exact analytic
// surface (same gates downstream either way).
function digCellOf(r) {
  if (r.hit !== undefined) {
    const proj = sweepTarget(r.hit);
    if (proj) return { x: proj.x, y: proj.y, z: proj.z };
    return { x: r.hit.x, y: r.hit.y, z: r.hit.z };
  }
  return { x: r.x, y: r.y, z: r.z };
}

// One-cell corner repair: the straight step is blocked, unpaintable, or
// inside procedural rock, so search the frontier's face/edge neighbourhood
// (18-connectivity, never corners) for a single detour cell that holds its
// distance or converges on the target. Fresh paintable ground or this hold's
// own paint qualify — eligibility is the discrete-click rule (support, never
// solid rock): liquid cells take paint exactly where a punctual click would
// put it, and strand only for lack of support like any other cell. The repair
// rounds a trunk corner, a 1-cell bump or dip, or a wall-ring chord, and
// nothing else. Anything bigger strands the segment instead of bridging it,
// and the far side re-gates as a new segment near the tip.
function repairStep(s, ctx, cur, to) {
  const l1cur = Math.abs(cur[0] - to[0]) + Math.abs(cur[1] - to[1]) + Math.abs(cur[2] - to[2]);
  const dx = to[0] - cur[0], dy = to[1] - cur[1], dz = to[2] - cur[2];
  const len2 = dx * dx + dy * dy + dz * dz;
  let best = null, bestL1 = Infinity, bestPerp = Infinity;
  for (let ox = -1; ox <= 1; ox++) {
    for (let oy = -1; oy <= 1; oy++) {
      for (let oz = -1; oz <= 1; oz++) {
        if (ox === 0 && oy === 0 && oz === 0) continue;
        if (ox !== 0 && oy !== 0 && oz !== 0) continue;
        if (Math.abs(ox) + Math.abs(oy) + Math.abs(oz) > 2) continue;
        const cx = cur[0] + ox, cy = cur[1] + oy, cz = cur[2] + oz;
        if (!chainAdjacent(cur, [cx, cy, cz])) continue;
        if (s.chainTip && !chainAdjacent(s.chainTip, [cx, cy, cz])) continue;
        const k = cx + "," + cy + "," + cz;
        // This hold's own paint traverses free (it was gated at paint time):
        // the walk replays its own detours instead of stranding behind them
        // when a later ray re-aims through them.
        const ownedHere = s.paintPlacedCells.has(k);
        const l1 = Math.abs(cx - to[0]) + Math.abs(cy - to[1]) + Math.abs(cz - to[2]);
        // Hold level or converge — never step away. Fresh ground may hold
        // its distance for one cell (a 1-deep dip the straight chord skips);
        // already-laid ground must strictly converge (no wandering back over
        // old paint, no sideways rim drift).
        if (ownedHere ? l1 >= l1cur : l1 > l1cur) continue;
        if (!walkCellPass(s, cx, cy, cz)) continue;
        const id = ctx.getBlock(cx, cy, cz);
        if (id !== AIR && !isLiquid(id) && !ownedHere) continue; // solid rock: no standing inside it
        if (!ownedHere) {
          if (!sweepPaintable(s, ctx, cx, cy, cz)) continue;
          const pb = planetBodyAtPlaced(cx, cy, cz);
          if (pb && cy < pb.top - (pb.thick ?? MOON_THICK) && !touchesSkin(s, ctx, pb, cx, cy, cz)) continue;
        }
        let perp = 0;
        if (len2 > 1e-9) {
          const vx = ox, vy = oy, vz = oz;
          const qx = vy * dz - vz * dy, qy = vz * dx - vx * dz, qz = vx * dy - vy * dx;
          perp = Math.sqrt(qx * qx + qy * qy + qz * qz) / Math.sqrt(len2);
        }
        if (l1 < bestL1 || (l1 === bestL1 && perp < bestPerp)) {
          best = [cx, cy, cz];
          bestL1 = l1;
          bestPerp = perp;
        }
      }
    }
  }
  return best;
}

// Interpolation between sweep samples: consecutive aim samples at distance
// land several cells apart — walk every cell from the frontier to the new
// target instead, bounded by the per-tick budget. Already-handled cells
// (this tick's seen set, earlier ticks' placements, dug-out air) pass free
// so a resumed stroke fast-forwards to its frontier; leftovers resume next
// tick (progressive growth). One lazy step from `cur` toward `to`.
function walkNext(cur, to) {
  if (cur[0] === to[0] && cur[1] === to[1] && cur[2] === to[2]) return null;
  return lineStep(cur[0], cur[1], cur[2], to[0] - cur[0], to[1] - cur[1], to[2] - cur[2]);
}
// Open-side normal at a cell: summed direction away from solid
// neighbours, unit length, up by default on neighbourless ground. The one
// normal source — paint exempts this hold's own paint, dig exempts
// nothing. Single source for the stay-on-surface gates and the dig
// skin-facing read, so every consumer shares one orientation.
function cellNormal(ctx, x, y, z, exempt) {
  let nx = 0, ny = 0, nz = 0;
  for (const [dx, dy, dz] of _supDirs) {
    const ax = x + dx, ay = y + dy, az = z + dz;
    const id = ctx.getBlock(ax, ay, az);
    if (id !== AIR && !isLiquid(id) && !(exempt && exempt.has(ax + "," + ay + "," + az))) {
      nx -= dx; ny -= dy; nz -= dz;
    }
  }
  const len = Math.hypot(nx, ny, nz);
  if (len > 1e-9) { nx /= len; ny /= len; nz /= len; } else ny = 1;
  return [nx, ny, nz];
}
// Signed dominant axis from a cell toward the eye — the one "eye side"
// rule: hugs run along it, the dig skin-facing read tests the neighbour
// through it. Up when no eye is known (exterior-top default).
function eyeAxis(eye, x, y, z) {
  if (!eye) return [0, 1, 0];
  const ex = eye.x - (x + 0.5), ey = eye.y - (y + 0.5), ez = eye.z - (z + 0.5);
  const ax = Math.abs(ex), ay = Math.abs(ey), az = Math.abs(ez);
  if (ay >= ax && ay >= az) return [0, ey >= 0 ? 1 : -1, 0];
  if (ax >= az) return [ex >= 0 ? 1 : -1, 0, 0];
  return [0, 0, ez >= 0 ? 1 : -1];
}
// Dig hug along one axis (bounded: gaps and sheer walls past the bound
// stop the stroke instead of bridging them). Rock-start (throughAir
// false): first air cell, or the first rock whose far side along the axis
// is open — capped rock is interior even when a dug neighbour makes it
// "surface", so keep hugging to the true skin that way instead of
// breaking rock under an intact cap. Air-start (throughAir true): dive
// through air to the first surface rock; pure void returns null and the
// walk traverses the air toward the target instead.
function hugAlong(ctx, x, y, z, dx, dy, dz, throughAir) {
  for (let i = 1; i <= 4; i++) {
    const c = [x + dx * i, y + dy * i, z + dz * i];
    if (throughAir && ctx.isOob && ctx.isOob(c[0], c[1], c[2])) return null;
    const id = ctx.getBlock(c[0], c[1], c[2]);
    if (throughAir) {
      if (id === AIR) continue;
      return walkIsSurface(ctx, c[0], c[1], c[2]) ? c : null;
    }
    if (id === AIR) return c;
    const cap = ctx.getBlock(c[0] + dx, c[1] + dy, c[2] + dz);
    if (cap !== AIR && !isLiquid(cap)) continue;
    if (walkIsSurface(ctx, c[0], c[1], c[2])) return c;
  }
  return null;
}
// True when the cell's open side faces the eye: the neighbour toward the
// eye along the dominant eye axis is open and the normal points eye-side
// at all. An interior ceiling/wall skin (open side toward the cavity)
// reads capped under the +y rule below, but it IS the skin from in here —
// break it directly instead of hugging through the shell. Exterior
// capped rock under an intact cap keeps the hug: the neighbour toward an
// eye overhead is the cap rock itself, never open. (No dot threshold:
// staircase skin normals tilt with already-broken tangent neighbours.)
function skinFacesEye(ctx, eye, x, y, z) {
  if (!eye || !walkIsSurface(ctx, x, y, z)) return false;
  const a = eyeAxis(eye, x, y, z);
  const open = ctx.getBlock(x + a[0], y + a[1], z + a[2]);
  if (open !== AIR && !isLiquid(open)) return false;
  const n = cellNormal(ctx, x, y, z, null);
  const ex = eye.x - (x + 0.5), ey = eye.y - (y + 0.5), ez = eye.z - (z + 0.5);
  const len = Math.hypot(ex, ey, ez) || 1;
  return (n[0] * ex + n[1] * ey + n[2] * ez) / len > 0;
}
// A dig-walk cell must be a surface cell (open neighbour): the straight walk
// between two surface samples can cross the body interior, and breaking
// those would tunnel instead of sweeping the skin.
function walkIsSurface(ctx, x, y, z) {
  if (ctx.isOob(x, y, z)) return false;
  const g = ctx.getBlock;
  const open = (id) => id === AIR || isLiquid(id);
  return (
    open(g(x + 1, y, z)) || open(g(x - 1, y, z)) ||
    open(g(x, y + 1, z)) || open(g(x, y - 1, z)) ||
    open(g(x, y, z + 1)) || open(g(x, y, z - 1))
  );
}
function cellKey(x, y, z) {
  return x + "," + y + "," + z;
}
// One paint walk from the frontier `cur` toward `to`, cell by cell, under
// the tick's shared budgets (touched cells append to the caller's list).
// Returns the advanced cursor and whether the walk stranded on ineligible
// ground (lake, open liquid, void past the anchors). Running out of budget
// instead keeps the frontier and flags paintDone false so the stroke
// Shared per-tick walk budget: paint and dig call the same rule.
function spendWalkBudget(s, doneKey) {
  if (s.walkSteps >= CHAIN_SPEC.sweepWalkSteps) {
    s[doneKey] = false;
    return false;
  }
  s.walkSteps++;
  if ((s.walkBudget ?? 0) <= 0) {
    s[doneKey] = false;
    return false;
  }
  s.walkBudget--;
  return true;
}
// One paint walk from the frontier `cur` toward `to`, one adjacent cell at
// a time, under the tick's shared budgets (touched cells append to the
// caller's list). Returns the advanced cursor and whether the walk stranded
// on ineligible ground (no support, void past the anchors). Running
// out of budget instead keeps the frontier and flags paintDone false so the
// stroke resumes next tick. No repair beyond a 1-cell corner step, no shell
// routing: a step the walk cannot stand on strands the segment instead of
// bridging it. Liquids follow the discrete-click rule: a liquid cell takes
// paint exactly where a punctual click would put it (bottom water over a
// bed has support and paves; mid-water with no solid neighbour strands for
// lack of support like any other unsupported cell).
function walkPaintTo(s, ctx, id, seen, touched, cur, to) {
  // Hard iteration backstop: budgets bound the spending paths, but the
  // free-pass paths spend nothing — a pass mapping back onto the frontier
  // would otherwise spin this loop forever (tab freeze, no error).
  let guard = 4096;
  for (;;) {
    if (--guard <= 0) {
      s.paintDone = false;
      return { cur, stranded: false };
    }
    let nx = walkNext(cur, to);
    if (!nx) break;
    let k = nx[0] + "," + nx[1] + "," + nx[2];
    // This hold's fresh paint traverses free and advances the tip.
    if (s.paintPlacedCells.has(k)) {
      if (nx[0] === cur[0] && nx[1] === cur[1] && nx[2] === cur[2]) break;
      cur = nx;
      s.chainTip = [nx[0], nx[1], nx[2]];
      continue;
    }
    // Decided ground re-strands without burning budget.
    if (seen.has(k)) return { cur, stranded: true };
    // Far from the laid line the pen lifts — no teleport walks.
    if (!walkCellPass(s, nx[0], nx[1], nx[2])) return { cur, stranded: true };
    // Solid or procedural rock in the way: one converging corner step
    // around it, or stop. Procedural rock with air voxels (future cap/shell
    // on an unbuilt body) counts as blocked too — the repair stays outside
    // it instead of tunnelling silently through, so the tip never advances
    // over unpainted ground and the chain cannot strand behind its own gap.
    // Real rock no repair can round stops the segment instead of tunnelling
    // through it.
    const wb = planetBodyAtPlaced(nx[0], nx[1], nx[2]);
    const nid = ctx.getBlock(nx[0], nx[1], nx[2]);
    const inRock = nid !== AIR && !isLiquid(nid);
    const inPhantom = nid === AIR && wb && !bodyReady(activeBodySeed(), wb.key) &&
      bodyCellSolid(wb, nx[0], nx[1], nx[2]);
    if (inRock || inPhantom) {
      const rep = repairStep(s, ctx, cur, to);
      if (!rep) {
        seen.add(k);
        return { cur, stranded: true };
      }
      nx = rep;
      k = nx[0] + "," + nx[1] + "," + nx[2];
      if (s.paintPlacedCells.has(k)) {
        cur = nx;
        s.chainTip = [nx[0], nx[1], nx[2]];
        continue;
      }
      if (seen.has(k)) return { cur, stranded: true };
    }
    if (!spendWalkBudget(s, "paintDone")) return { cur, stranded: false };
    if (!sweepPaintable(s, ctx, nx[0], nx[1], nx[2])) {
      const rep = repairStep(s, ctx, cur, to);
      if (!rep) {
        seen.add(k);
        return { cur, stranded: true };
      }
      nx = rep;
      k = nx[0] + "," + nx[1] + "," + nx[2];
      if (s.paintPlacedCells.has(k)) {
        cur = nx;
        s.chainTip = [nx[0], nx[1], nx[2]];
        continue;
      }
      if (seen.has(k) ||
          !sweepPaintable(s, ctx, nx[0], nx[1], nx[2])) {
        seen.add(k);
        return { cur, stranded: true };
      }
    }
    // Below the cap floor the skin must touch the stroke's side (outside,
    // or the inner shell from inside the cavity): chords dipping under
    // the shell reach interior hollows, and painting them would leave
    // blocks inside the body.
    {
      const pb = planetBodyAtPlaced(nx[0], nx[1], nx[2]);
      if (pb && nx[1] < pb.top - (pb.thick ?? MOON_THICK) && !touchesSkin(s, ctx, pb, nx[0], nx[1], nx[2])) {
        seen.add(k);
        return { cur, stranded: true };
      }
    }
    // Chain continuity: every placed block touches the previous one by face
    // or edge — a placement past a gap would break the line, so stop.
    if (s.chainTip && !chainAdjacent(s.chainTip, nx)) return { cur, stranded: true };
    const got = ctx.place(id, nx[0], nx[1], nx[2]);
    for (const c of got) touched.push(c);
    // Refused cells (protections): the walk stops instead of tunnelling past.
    if (!got.length) {
      seen.add(k);
      return { cur, stranded: true };
    }
    s.paintPlacedCells.add(k);
    seen.add(k);
    s.paintSwept = true;
    if (!s.chainHome) s.chainHome = [nx[0], nx[1], nx[2]];
    s.chainTip = [nx[0], nx[1], nx[2]];
    cur = nx;
    pushAnchor(s, nx[0], nx[1], nx[2]);
  }
  return { cur, stranded: false };
}

// Skin touch, side-aware: the below-cap veto must read the surface the
// stroke actually stands on. An eye outside the body reads the exterior
// (touchesExterior below); an eye inside the hollow cavity reads the inner
// skin band instead — every cardinal ray from an inner-skin cell dies in
// the shell, so the exterior test vetoed the whole concave interior. The
// band is pure spec geometry (sphere centre at the cap plane, as in the
// generators): the cap-underside strip, or a radial distance within a few
// cells of the inner shell — cavity chords sagging deeper still strand.
// Slack of the inner band in cells: the cap-underside strip below the
// slab and the radial margin inside the inner shell read as one band.
const INNER_SLACK = 3;
function touchesSkin(s, ctx, b, x, y, z) {
  const eye = s.eye;
  if (!eye || !bodyContainsPoint(b, eye.x, eye.y, eye.z)) return touchesExterior(ctx, b, x, y, z);
  const R = b.r ?? MOON_R, thick = b.thick ?? MOON_THICK, top = b.top;
  if (y > top - thick - INNER_SLACK && y <= top - thick) return true;
  const dx = x - b.cx, dy = top - y, dz = z - b.cz;
  const inner = R - thick - INNER_SLACK;
  return dx * dx + dy * dy + dz * dz >= inner * inner;
}

// Exterior touch: does an air pocket around (x,y,z) reach outside the body?
// Interior hollows (chords dipping under the shell, lake-shaft neighbours)
// never paint from outside: only skin touching the outside does. Six axis rays through
// air or liquid (up to 128 each, solids block): liquids are transparent like
// air, so a lake bottom reaches the outside up its water column while sealed
// hollows exhaust every ray. Dome/wall paint and quarry shafts exit straight
// out in a few steps. Six axis rays only, no flood fill.
// Top-side paint skips this (real support already decides there); below the
// cap floor every placement goes through it.
function touchesExterior(ctx, b, x, y, z) {
  const R = b.r ?? MOON_R, top = b.top, bottom = b.bottom ?? top;
  const outside = (ax, ay, az) =>
    ay < bottom - 2 || ay > top + 2 || Math.hypot(ax - b.cx, az - b.cz) > R + 2;
  if (outside(x, y, z)) return true;
  const dirs = [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]];
  for (const [dx, dy, dz] of dirs) {
    for (let i = 1; i <= 128; i++) {
      const ax = x + dx * i, ay = y + dy * i, az = z + dz * i;
      const bid = ctx.getBlock(ax, ay, az);
      if (bid !== AIR && !isLiquid(bid)) break;
      if (outside(ax, ay, az)) return true;
    }
  }
  return false;
}

// Stroke seeding: one rule places the first cell of a segment (fresh start
// or far-rim resume) under the same interior veto and budget as the walk.
function seedStrokeCell(s, ctx, id, seen, touched, cx, cy, cz) {
  const k = cx + "," + cy + "," + cz;
  if (seen.has(k) || s.paintPlacedCells.has(k)) return true;
  seen.add(k);
  const fb = planetBodyAtPlaced(cx, cy, cz);
  if (fb && cy < fb.top - (fb.thick ?? MOON_THICK) && !touchesSkin(s, ctx, fb, cx, cy, cz)) return true;
  if ((s.walkBudget ?? 0) <= 0) {
    s.paintDone = false;
    return false;
  }
  s.walkBudget--;
  const got = ctx.place(id, cx, cy, cz);
  for (const c of got) touched.push(c);
  if (!got.length) {
    s.walkBudget++;
  } else {
    s.paintPlacedCells.add(k);
    s.paintSwept = true;
    if (!s.chainHome) s.chainHome = [cx, cy, cz];
    s.chainTip = [cx, cy, cz];
  }
  pushAnchor(s, cx, cy, cz);
  return true;
}

// Arc-scaled jump: same L1 rule with this tick's travel allowance instead of
// the base pen motion (fresh-segment resume uses its own two-spacing cap).
function frontierJumped(a, b, cap) {
  return Math.abs(a[0] - b[0]) + Math.abs(a[1] - b[1]) + Math.abs(a[2] - b[2]) > cap;
}

// Surface turn between two paint cells: true once their support normals
// open past surfaceTurnDot. Rounded corners (wall-to-corner-to-floor, 45°
// steps) stay on the surface; an orthogonal wall-to-floor jump (trunk flank
// to soil) leaves it. Supportless cells read up, so voxel-built turns are
// the only ones that ever fire — analytic celestial cells never turn.
function surfaceTurned(s, ctx, from, to) {
  const a = cellNormal(ctx, from[0], from[1], from[2], s.paintPlacedCells);
  const b = cellNormal(ctx, to[0], to[1], to[2], s.paintPlacedCells);
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2] < CHAIN_SPEC.surfaceTurnDot;
}

// Off-surface dive: the sample target's distance from the frontier ALONG THE
// SURFACE NORMAL at the frontier. Sweeping stays tangential — even grazing
// jumps land along the skin — while leaving the surface dives along its
// normal (canopy→ground, rim→wall below), no matter how small the mouse
// motion was.
function normalJumped(s, ctx, from, to, cap) {
  const n = cellNormal(ctx, from[0], from[1], from[2], s.paintPlacedCells);
  const comp = Math.abs((to[0] - from[0]) * n[0] + (to[1] - from[1]) * n[1] + (to[2] - from[2]) * n[2]);
  return comp > cap;
}

export function paintSweep(s, id, ctx) {
  s.eye = _sEye;
  const touched = [];
  ctx.camera.getWorldDirection(_dir);
  _eye.copy(ctx.camera.position);
  // The shared liquid-aim rule (core/blocks.js): same anchor/eye reading
  // as the discrete tap, never a chain-local fork.
  const anchor = effectiveLiquidAnchor(id, ctx.getBlock
    ? isLiquid(ctx.getBlock(Math.floor(_eye.x), Math.floor(_eye.y), Math.floor(_eye.z)))
    : false);
  const skipLiquid = anchor !== "surface";
  // One path for every tick: the sample loop walks from the frontier to the
  // live aim whether the mouse crawled one cell or flicked across the sky
  // (n = 1 is the degenerate single-sample arc). Samples sit ~2 surface
  // cells apart, so the walk only ever bridges micro-gaps — anything further
  // strands on its own eligibility instead of interpolating.
  let n = 1;
  // Per-sample travel allowance: the base pen motion plus a quarter of this
  // tick's swept arc. A nudge (arc ~0) may barely leave its cell — the pick
  // jumping deep (canopy→ground, disc→wall, shore→far-shore over water)
  // lifts the pen instead of auto-joining the new surface. A real sweep (arc
  // of tens to hundreds of cells) may bridge the grazing discontinuities its
  // own rays produce (close-range bowl, rugged relief), which land many
  // cells apart along the same skin.
  let capJump = CHAIN_SPEC.jumpCells;
  let arcCells = 0;
  if (s.paintHasPrev) {
    // Resume without a live pick still replays the arc: current block, else
    // the live frontier-to-eye distance, else the stored range.
    const cb = ctx.currentBlock;
    const fp = s.paintLast;
    const d = cb
      ? Math.hypot(
          cb.x + 0.5 - _eye.x,
          cb.y + 0.5 - _eye.y,
          cb.z + 0.5 - _eye.z
        )
      : fp
        ? Math.hypot(fp[0] + 0.5 - _eye.x, fp[1] + 0.5 - _eye.y, fp[2] + 0.5 - _eye.z)
        : (s.paintDist ?? 0);
    if (d > 0) {
      if (cb) s.paintDist = d;
      n = sweepCount(s.paintPrevDir, _dir, s.paintPrevEye, _eye, d);
      arcCells = sweepArc(s.paintPrevDir, _dir, d);
      capJump = CHAIN_SPEC.jumpCells + arcCells / 4;
    }
  }
  const resumeAllowance = sweepResumeAllowance(arcCells, n);
  const seen = new Set();
  let lastOk = s.paintLast ?? null;
  // Tick-entry frontier: a tick that paints nothing and doesn't lift leaves
  // the stroke where it found it. A stale ray clipping older own paint (the
  // void-edge silhouette) yanks the frontier backward through the free own
  // traverse; with no forward replay in the same tick the regression would
  // persist and the stroke would reflow instead of ending clean at the edge.
  const entryOk = lastOk;
  const entryTip = s.chainTip ? [...s.chainTip] : null;
  // A fresh arc (previous tick completed) must never start with a teleport
  // jump; an unfinished walk (budget ran out mid-walk) replays free of the
  // hard ceiling below. Captured before the per-tick reset.
  const entryUnfinished = !s.paintDone;
  // Lifting the pen: the stroke stops at the frontier. Nothing restarts
  // elsewhere until the tip is recrossed (fresh segment gates on the tip,
  // not the whole history) or the button is pressed again.
  const liftPen = () => { lastOk = null; };
  // Void-sight memory: set when a sample ray resolves nothing (off-surface),
  // cleared whenever the frontier advances. A far target past aimed void is
  // across a gap (far shore over water, far side of a hole) — the stroke
  // stops instead of auto-joining it, even along the surface plane.
  let sawVoid = false;
  // Last two reached targets: a void sample past the surface edge keeps the
  // pen's straight motion for a few cells (run-out below).
  let prevTo = null, lastTo = null;
  const reached = (x, y, z) => { prevTo = lastTo; lastTo = [x, y, z]; sawVoid = false; };
  s.paintDone = true;
  s.paintSawTarget = false;
  // i = 0 samples the held ray itself: the arc always starts exactly where
  // the previous tick ended (or where the tap landed), so a fast flick off
  // a far body still covers the tap neighborhood instead of jumping past it.
  for (let i = 0; i <= n && s.paintDone; i++) {
    const tt = i / n;
    _sDir.copy(s.paintPrevDir).lerp(_dir, tt).normalize();
    _sEye.copy(s.paintPrevEye).lerp(_eye, tt);
    const r = sweepRayTarget(ctx, _sEye, _sDir, skipLiquid);
    if (r.lift) {
      sawVoid = true;
      // Straight run-out: the aim left the surface, but the pen finishes its
      // straight motion while ground holds it — a flick off the disc still
      // runs to the actual rim instead of stopping an interval short.
      // Bounded to a few cells past the frontier; the walk strands at the
      // first ineligible cell, so nothing ever leaves the worked surface.
      // Forward only: at a void silhouette consecutive samples can resolve
      // out of order (newer own paint, then older), and marching that
      // backward pair would paint the stroke back over itself while the user
      // aims at nothing — a pair that doesn't advance away from the
      // tick-entry frontier skips the march and the pen simply stands.
      if (lastOk && prevTo && lastTo) {
        const dPrev = entryOk ? Math.abs(prevTo[0] - entryOk[0]) + Math.abs(prevTo[1] - entryOk[1]) + Math.abs(prevTo[2] - entryOk[2]) : 0;
        const dLast = entryOk ? Math.abs(lastTo[0] - entryOk[0]) + Math.abs(lastTo[1] - entryOk[1]) + Math.abs(lastTo[2] - entryOk[2]) : 1;
        if (!entryOk || dLast > dPrev) {
          const dx = lastTo[0] - prevTo[0], dy = lastTo[1] - prevTo[1], dz = lastTo[2] - prevTo[2];
          const dl = Math.abs(dx) + Math.abs(dy) + Math.abs(dz);
          if (dl > 0) {
            const kk = 4 / dl;
            const to = [
              lastOk[0] + Math.round(dx * kk),
              lastOk[1] + Math.round(dy * kk),
              lastOk[2] + Math.round(dz * kk),
            ];
            if (to[0] !== lastOk[0] || to[1] !== lastOk[1] || to[2] !== lastOk[2]) {
              const from = lastOk;
              const w = walkPaintTo(s, ctx, id, seen, touched, lastOk, to);
              lastOk = w.cur;
              if (w.cur[0] === from[0] && w.cur[1] === from[1] && w.cur[2] === from[2]) liftPen();
              if (!s.paintDone) break;
            }
          }
        }
      }
      continue; // void ray: the frontier otherwise stands for the next sample
    }
    s.paintSawTarget = true;
    const pc = paintCellOf(r, ctx, s, _sDir);
    if (pc.lift) continue;
    const cx = pc.x, cy = pc.y, cz = pc.z;
    const hit = pc.hit;
    // Region-hidden analytic cells stop the stroke instead of painting
    // blind: invisible voxels are not eligible ground.
    if (blindLift(_sEye.y)) {
      const b0 = planetBodyAtPlaced(cx, cy, cz);
      if (b0 && !bodyReady(activeBodySeed(), b0.key)) {
        liftPen();
        continue;
      }
    }
    // Own paint re-aimed, any frontier state: traverse the voxel itself so
    // the tip stays connected — a stroke resumes this way when it recrosses
    // its own line (including the first replay sample after a budgeted tick,
    // which re-aims the tap far behind the frontier).
    if (hit && hit.id === id && s.paintPlacedCells.has(hit.x + "," + hit.y + "," + hit.z)) {
      // With a live frontier, a far own-paint hit must not teleport the tip
      // across the stroke (continuous far sweeps re-aim their own lagging
      // line constantly, and each teleport branches the chain from wherever
      // the ray lands). The frontier stands; later samples walk on from it.
      // A lifted pen (no frontier) still recrosses this way, by design.
      if (lastOk && frontierJumped(lastOk, [hit.x, hit.y, hit.z], resumeAllowance)) continue;
      lastOk = [hit.x, hit.y, hit.z];
      s.chainTip = [hit.x, hit.y, hit.z];
      pushAnchor(s, hit.x, hit.y, hit.z);
      reached(hit.x, hit.y, hit.z);
      continue;
    }
    if (!lastOk) {
      // Fresh segment: only near the tip, never elsewhere. The whole-history
      // gate let a small exit re-seed on a far old anchor and auto-join a
      // huge old→new chain; the tip gate keeps the stroke on the worked
      // surface (first tap has no tip yet and seeds freely). Across a surface
      // turn the resume must touch the tip itself — soil never seeds ahead of
      // an unfinished trunk stroke, so the line cannot grow a hole.
      if (s.chainTip) {
        if (frontierJumped(s.chainTip, [cx, cy, cz], resumeAllowance)) continue;
        if (!chainAdjacent(s.chainTip, [cx, cy, cz]) &&
            surfaceTurned(s, ctx, s.chainTip, [cx, cy, cz])) continue;
        if (!chainAdjacent(s.chainTip, [cx, cy, cz])) {
          // Resume by walking the gap from the tip, never by seeding the
          // target directly: supported ground bridges into the same chain,
          // unsupported ground (void, far shore) strands and the pen stays
          // lifted — one chain at any range, no islands.
          const tipBefore = [...s.chainTip];
          const w = walkPaintTo(s, ctx, id, seen, touched, tipBefore, [cx, cy, cz]);
          if (w.cur[0] !== tipBefore[0] || w.cur[1] !== tipBefore[1] || w.cur[2] !== tipBefore[2]) {
            lastOk = w.cur;
            if (w.cur[0] === cx && w.cur[1] === cy && w.cur[2] === cz) reached(cx, cy, cz);
          }
          if (!s.paintDone) break;
          continue;
        }
      } else if (!s.anchors.near(cx, cy, cz)) continue;
      // Re-aimed own cell (the analytic path has no voxel to catch it):
      // walk through it instead of stacking on top of it.
      if (s.paintPlacedCells.has(cx + "," + cy + "," + cz)) {
        lastOk = [cx, cy, cz];
        s.chainTip = [cx, cy, cz];
        pushAnchor(s, cx, cy, cz);
        reached(cx, cy, cz);
        continue;
      }
      const fb = planetBodyAtPlaced(cx, cy, cz);
      const fUnbuilt = fb && !bodyReady(activeBodySeed(), fb.key);
      const fid = ctx.getBlock(cx, cy, cz);
      // Procedural rock with air voxels (a bad analytic sample inside future
      // rock): skip it — the walk below stays outside rock the same way, so
      // seeding inside would only strand.
      if (fid === AIR && fUnbuilt && bodyCellSolid(fb, cx, cy, cz)) continue;
      // No liquid veto: a liquid cell takes paint exactly where a punctual
      // click would put it — bottom water over a bed is supported and paves,
      // mid-water strands below on support like any other cell.
      if (!sweepPaintable(s, ctx, cx, cy, cz)) {
        if (fid !== AIR && !isLiquid(fid)) {
          // Solid start: seed the walk inside the rock; the corner repair
          // below climbs out of it or the segment strands.
          lastOk = [cx, cy, cz];
          pushAnchor(s, cx, cy, cz);
        }
        // Void starts skip: no mid-air beginnings, but the frontier stands
        // for the next sample's walk.
        continue;
      }
      lastOk = [cx, cy, cz];
      if (!seedStrokeCell(s, ctx, id, seen, touched, cx, cy, cz)) break;
      reached(cx, cy, cz);
      continue;
    }
    const from = lastOk;
    // Off-surface exit: the sample's pick jumped farther than this tick's
    // gesture allows AND (it dove along the surface normal, leaving the
    // worked surface — canopy→ground, rim→wall — or it turned onto another
    // surface — trunk flank to soil — or it lies past aimed void, i.e.
    // across a gap the stroke never covered — far shore over water).
    // Tangential jumps over continuously aimed skin always walk (grazing
    // close-range sweeps, stepwise rim walks). Own-paint targets are exempt:
    // the walk replays them for free (budgeted-tick replays re-aim far
    // behind the frontier), never painting anything new by itself.
    const ownTarget = s.paintPlacedCells.has(cx + "," + cy + "," + cz);
    const jumped = frontierJumped(lastOk, [cx, cy, cz], capJump);
    const gNormal = jumped && !ownTarget && normalJumped(s, ctx, lastOk, [cx, cy, cz], capJump);
    const gTurn = jumped && !ownTarget && !gNormal && surfaceTurned(s, ctx, lastOk, [cx, cy, cz]);
    const gVoid = jumped && !ownTarget && !gNormal && !gTurn && sawVoid;
    // Hard ceiling on a fresh arc: a teleport pick (silhouette flip, eye
    // jump) travels far beyond what the sweep's own interpolation can bridge,
    // so past twice the per-sample allowance the pen lifts instead of
    // carpeting the gap — even tangentially on the same surface with no void
    // in between. Unfinished walks replay free of it (they walk far by
    // design); dense sweeps stay far below it (their jumps span ~2 cells).
    const gHard = !ownTarget && !gNormal && !gTurn && !gVoid && !entryUnfinished &&
      frontierJumped(lastOk, [cx, cy, cz], CHAIN_SPEC.jumpHard * capJump);
    if ((!ownTarget && jumped && (gNormal || gTurn || gVoid)) || gHard) {
      liftPen();
      continue;
    }
    // Budgeted-arc replay: samples landing on own paint far behind the
    // frontier must not walk the frontier backward over the laid line (the
    // straight chord back cuts corners on curved strokes and lays branch
    // chords). The frontier stands; samples catch up to it and walk on.
    if (entryUnfinished && s.paintPlacedCells.has(cx + "," + cy + "," + cz) &&
        frontierJumped(lastOk, [cx, cy, cz], resumeAllowance)) continue;
    const w = walkPaintTo(s, ctx, id, seen, touched, lastOk, [cx, cy, cz]);
    lastOk = w.cur;
    if (w.stranded) {
      // A strand that advanced keeps the advanced frontier (the next sample
      // walks on from the edge); a strand going nowhere lifts the pen so a
      // nearby restart seeds fresh instead of retrying forever.
      if (w.cur[0] === from[0] && w.cur[1] === from[1] && w.cur[2] === from[2]) liftPen();
      continue;
    }
    if (!s.paintDone) break;
    reached(cx, cy, cz);
  }
  // No paint, no lift, no budget wait: hold the tick-entry frontier. Forward
  // replays over own paint cost nothing to redo next tick, and an unfinished
  // walk keeps its own resume; but a backward yank with no forward replay
  // would otherwise strand the stroke behind its own end. A lifted pen stays
  // lifted: re-aiming at own paint re-arms the frontier there by design
  // (recrossing the laid line resumes the stroke), and only the next ticks
  // decide where it goes.
  if (touched.length === 0 && s.paintDone && lastOk !== null && entryOk !== null &&
      (lastOk[0] !== entryOk[0] || lastOk[1] !== entryOk[1] || lastOk[2] !== entryOk[2])) {
    lastOk = entryOk;
    s.chainTip = entryTip;
  }
  s.paintLast = lastOk;
  return touched;
}

// Release inertia: when the button lifts mid-stroke, the remaining arc is
// NOT drained synchronously (a giant arc would hitch one frame). Instead the
// release arms a frozen snapshot of the unfinished arc, and the main loop
// replays it through bounded finish ticks — same budgets, same gates — until
// it completes. Unbounded coverage, never a hitch.
export function chainArmFinish(s, ctx) {
  armPaintFinish(s, ctx);
  armDigFinish(s, ctx);
}
function armPaintFinish(s, ctx) {
  s.finishPaint = null;
  if (s.paintLast && s.paintDone === false) {
    const liveDir = new V3();
    ctx.camera.getWorldDirection(liveDir);
    s.finishPaint = {
      id: s.chainId ?? ctx.selectedId(),
      prevDir: s.paintPrevDir.clone(),
      prevEye: s.paintPrevEye.clone(),
      liveDir,
      liveEye: new V3(ctx.camera.position.x, ctx.camera.position.y, ctx.camera.position.z),
      block: ctx.currentBlock
        ? { x: ctx.currentBlock.x, y: ctx.currentBlock.y, z: ctx.currentBlock.z }
        : { x: s.paintLast[0], y: s.paintLast[1], z: s.paintLast[2] },
    };
  }
}
function armDigFinish(s, ctx) {
  s.finishDig = null;
  if (s.digLast && s.digDone === false) {
    const liveDir = new V3();
    ctx.camera.getWorldDirection(liveDir);
    s.finishDig = {
      prevDir: s.digPrevDir.clone(),
      prevEye: s.digPrevEye.clone(),
      liveDir,
      liveEye: new V3(ctx.camera.position.x, ctx.camera.position.y, ctx.camera.position.z),
      block: ctx.currentBlock
        ? { x: ctx.currentBlock.x, y: ctx.currentBlock.y, z: ctx.currentBlock.z }
        : { x: s.digLast[0], y: s.digLast[1], z: s.digLast[2] },
    };
  }
}

// True while a released stroke still owns an unfinished arc.
export function chainFinishing(s) {
  return !!s.finishPaint || !!s.finishDig;
}

function frozenCam(snap) {
  return {
    position: snap.liveEye,
    getWorldDirection(out) { return out.copy(snap.liveDir); },
  };
}

// One bounded finish pass over the armed snapshots (paint and/or dig).
// Returns { touched, done }: done only when every armed arc completed.
export function chainFinishTick(s, ctx) {
  const touched = [];
  if (s.bodyAnchors.size && ctx.camera.position.y < CELESTIAL_FADE_Y) {
    s.finishPaint = null;
    s.finishDig = null;
    return { touched, done: true };
  }
  if (s.finishPaint) {
    const f = s.finishPaint;
    s.paintPrevDir.copy(f.prevDir);
    s.paintPrevEye.copy(f.prevEye);
    s.walkBudget = CHAIN_SPEC.sweepWalkPerTick;
    s.walkSteps = 0;
    for (const c of paintSweep(s, f.id, { ...ctx, camera: frozenCam(f), currentBlock: f.block })) touched.push(c);
    if (s.paintDone) {
      s.finishPaint = null;
    }
  }
  if (s.finishDig) {
    const f = s.finishDig;
    s.digPrevDir.copy(f.prevDir);
    s.digPrevEye.copy(f.prevEye);
    if (!s.finishPaint) {
      s.walkBudget = CHAIN_SPEC.sweepWalkPerTick;
      s.walkSteps = 0;
    }
    for (const c of digSweep(s, { ...ctx, camera: frozenCam(f), currentBlock: f.block })) touched.push(c);
    if (s.digDone) {
      s.finishDig = null;
    }
  }
  return { touched, done: !s.finishPaint && !s.finishDig };
}

// One dig walk from the frontier `cur` toward `to`, cell by cell, under the
// tick's shared budgets (broken cells append to the caller's list). Returns
// the advanced cursor and whether the walk stranded on ineligible ground.
// No downward dive, no silent tunnelling: solid rock the climb cannot clear
// strands the stroke.
function walkDigTo(s, ctx, seen, touched, cur, to) {
  let guard = 4096;
  for (;;) {
    if (--guard <= 0) {
      s.digDone = false;
      return { cur, stranded: false };
    }
    let nx = walkNext(cur, to);
    if (!nx) break;
    // Dropping relief dives for the skin so downhill breaks stay
    // continuous; pure void traverses toward the target instead.
    if (ctx.getBlock(nx[0], nx[1], nx[2]) === AIR) {
      const d = hugAlong(ctx, nx[0], nx[1], nx[2], 0, -1, 0, true);
      if (d && !(d[0] === cur[0] && d[1] === cur[1] && d[2] === cur[2])) {
        nx = d;
      }
    }
    // Rugged relief climbs straight up for the skin; sheer rock past the
    // bound strands instead of tunnelling breaks into it.
    const nid = ctx.getBlock(nx[0], nx[1], nx[2]);
    if (nid !== AIR && !isLiquid(nid)) {
      const above = ctx.getBlock(nx[0], nx[1] + 1, nx[2]);
      const capped = above !== AIR && !isLiquid(above);
      // Hug unless the skin is already eye-facing (then break it directly).
      const needsHug = (capped || !walkIsSurface(ctx, nx[0], nx[1], nx[2])) &&
        !(capped && skinFacesEye(ctx, s.eye, nx[0], nx[1], nx[2]));
      if (needsHug) {
        const ha = eyeAxis(s.eye, nx[0], nx[1], nx[2]);
        const h = hugAlong(ctx, nx[0], nx[1], nx[2], ha[0], ha[1], ha[2], false);
        if (h && !(h[0] === cur[0] && h[1] === cur[1] && h[2] === cur[2])) {
          nx = h;
        } else {
          seen.add(nx[0] + "," + nx[1] + "," + nx[2]);
          return { cur, stranded: true };
        }
      }
    }
    const k = nx[0] + "," + nx[1] + "," + nx[2];
    const dug = ctx.getBlock(nx[0], nx[1], nx[2]) === AIR;
    if (seen.has(k) || dug) {
      // A seen strand cell re-decides its stop (lake wells never carry
      // the walk past the edge they stopped at); dug-out air passes free.
      if (lakeBlocked(nx[0], nx[1], nx[2])) return { cur, stranded: true };
      if (nx[0] === cur[0] && nx[1] === cur[1] && nx[2] === cur[2]) break;
      cur = nx;
      continue; // handled ground: free pass to the frontier
    }
    // Void between bodies lifts the pen — no teleport breaks.
    if (!walkCellPass(s, nx[0], nx[1], nx[2])) {
      return { cur, stranded: true };
    }
    if (!spendWalkBudget(s, "digDone")) return { cur, stranded: false };
    cur = nx;
    seen.add(k);
    // Lake wells stop the dig: the far shore never breaks in this stroke.
    if (lakeBlocked(nx[0], nx[1], nx[2])) {
      return { cur, stranded: true };
    }
    // Only the skin breaks; sheer interiors strand instead of tunnelling.
    if (!walkIsSurface(ctx, nx[0], nx[1], nx[2])) {
      return { cur, stranded: true };
    }
    const got = ctx.breakAt(nx[0], nx[1], nx[2]);
    for (const c of got) touched.push(c);
    // Refused breaks refund the placement budget (step still spent).
    if (!got.length) {
      s.walkBudget++;
    }
    pushAnchor(s, nx[0], nx[1], nx[2]);
  }
  return { cur, stranded: false };
}

export function digSweep(s, ctx) {
  s.eye = _sEye;
  const touched = [];
  ctx.camera.getWorldDirection(_dir);
  _eye.copy(ctx.camera.position);
  // Same sampler as paint: one path for taps (n = 1 along the live ray) and
  // sweeps alike, so slow careful digs walk from the frontier too. Resume
  // without a live pick replays the dig-frontier range (see paintSweep).
  let n = 1;
  let arcCells = 0;
  if (s.digHasPrev) {
    const cb = ctx.currentBlock;
    const fp = s.digLast;
    const d = cb
      ? Math.hypot(
          cb.x + 0.5 - _eye.x,
          cb.y + 0.5 - _eye.y,
          cb.z + 0.5 - _eye.z
        )
      : fp
        ? Math.hypot(fp[0] + 0.5 - _eye.x, fp[1] + 0.5 - _eye.y, fp[2] + 0.5 - _eye.z)
        : (s.digDist ?? 0);
    if (d > 0) {
      if (cb) s.digDist = d;
      n = sweepCount(s.digPrevDir, _dir, s.digPrevEye, _eye, d);
      arcCells = sweepArc(s.digPrevDir, _dir, d);
    }
  }
  const resumeAllowance = sweepResumeAllowance(arcCells, n);
  const seen = new Set();
  let lastOk = s.digLast ?? null;
  const entryDig = s.digLast ? [...s.digLast] : null;
  s.digDone = true;
  s.digSawTarget = false;
  // i = 0 samples the held ray itself (see paintSweep).
  for (let i = 0; i <= n && s.digDone; i++) {
    const t = i / n;
    _sDir.copy(s.digPrevDir).lerp(_dir, t).normalize();
    _sEye.copy(s.digPrevEye).lerp(_eye, t);
    const r = sweepRayTarget(ctx, _sEye, _sDir, true);
    if (r.lift) {
      // Void ray: no target on this sample, but the frontier stands — see
      // the paint path above for why the walk (not the lift) stops.
      continue;
    }
    s.digSawTarget = true;
    const dc = digCellOf(r);
    let cx = dc.x, cy = dc.y, cz = dc.z;
    // Region-hidden analytic cells stop the stroke: invisible voxels are
    // not eligible ground.
    if (blindLift(_sEye.y)) {
      const b0 = planetBodyAtPlaced(cx, cy, cz);
      if (b0 && !bodyReady(activeBodySeed(), b0.key)) {
        lastOk = null;
        continue;
      }
    }
    // No lake pre-check: the walk below runs the frontier up to the water
    // first and strands there, so the near shore always completes.
    if (!lastOk) {
      // Fresh segment: only near the laid line, never elsewhere — near means
      // within this tick's scaled resume allowance, not a fixed 4 cells.
      if (!s.anchors.nearWithin(cx, cy, cz, resumeAllowance)) continue;
      if (entryDig && !chainAdjacent(entryDig, [cx, cy, cz]) &&
          !frontierJumped(entryDig, [cx, cy, cz], resumeAllowance)) {
        // Resume by walking from the tick-entry frontier (same rule as
        // paint): the walk breaks the skin cell by cell or strands, and a
        // strand that breaks nothing seeds nothing elsewhere.
        const w = walkDigTo(s, ctx, seen, touched, [...entryDig], [cx, cy, cz]);
        if (w.cur[0] !== entryDig[0] || w.cur[1] !== entryDig[1] || w.cur[2] !== entryDig[2]) lastOk = w.cur;
        if (!s.digDone) break;
        continue;
      }
      // Fresh target: break the skin itself. Interior rock climbs to the
      // skin, or seeds the walk inside it like below — never tunnels a break.
      const fid = ctx.getBlock(cx, cy, cz);
      if (fid !== AIR && !walkIsSurface(ctx, cx, cy, cz)) {
        const ha = eyeAxis(s.eye, cx, cy, cz);
        const h = hugAlong(ctx, cx, cy, cz, ha[0], ha[1], ha[2], false);
        if (h) {
          cx = h[0];
          cy = h[1];
          cz = h[2];
        } else {
          lastOk = [cx, cy, cz];
          pushAnchor(s, cx, cy, cz);
          continue;
        }
      }
      lastOk = [cx, cy, cz];
      const k = cx + "," + cy + "," + cz;
      if (seen.has(k)) continue;
      seen.add(k);
      if ((s.walkBudget ?? 0) <= 0) {
        s.digDone = false;
        break;
      }
      s.walkBudget--;
      if (walkIsSurface(ctx, cx, cy, cz)) {
        const got = ctx.breakAt(cx, cy, cz);
        for (const c of got) touched.push(c);
        if (!got.length) {
          s.walkBudget++;
        }
      }
      pushAnchor(s, cx, cy, cz);
      continue;
    }
    const from = lastOk;
    const w = walkDigTo(s, ctx, seen, touched, lastOk, [cx, cy, cz]);
    lastOk = w.cur;
    if (w.stranded) {
      // Keep an advanced frontier (the next sample walks on from the edge);
      // lift the pen only when the strand went nowhere.
      if (w.cur[0] === from[0] && w.cur[1] === from[1] && w.cur[2] === from[2]) lastOk = null;
      continue;
    }
    if (!s.digDone) break;
  }
  s.digLast = lastOk;
  if (s.digDone && s.digSawTarget !== false) chainSaveDigRay(s, ctx.camera);
  return touched;
}

// 2x2 pad: the cell plus its +x/+z neighbours, so consecutive steps overlap
// into a hole-free staircase. OOB cells are skipped (place would refuse them
// anyway in bounded dims, but must never stamp voxels outside the world).
function chainPad(s, ctx, id, nx, ny, nz) {
  const touched = [];
  const cells = [
    [nx, ny, nz],
    [nx, ny, nz + 1],
    [nx + 1, ny, nz],
    [nx + 1, ny, nz + 1],
  ];
  for (const [x, y, z] of cells) {
    if (ctx.isOob(x, y, z)) continue;
    const got = ctx.place(id, x, y, z);
    for (const c of got) touched.push(c);
    if (got.length) pushAnchor(s, x, y, z);
  }
  return touched;
}

// Steep-slope fallback: circle the cursor clockwise, one level per turn,
// until the slope to the feet flattens and plateauing resumes. Trimmed to
// one center + 6 skirt + 3 single-level walls (10 stamps/step): the ring
// still reads closed, without the double-height outer wall.
function chainSpiral(s, ctx, id, dest, nx, ny, nz) {
  const touched = [];
  const dirs = [
    [1, 0],
    [0, -1],
    [-1, 0],
    [0, 1],
  ];
  const perps = [
    [0, -1],
    [-1, 0],
    [0, 1],
    [1, 0],
  ];
  const idx = s.chainSpin % 4;
  s.chainSpin = (s.chainSpin + 1) % 4;
  const d = dirs[idx], p = perps[idx];
  if (ny > dest[1]) ny--;
  else if (ny < dest[1]) ny++;
  if (ctx.isOob(nx, ny, nz)) return touched;
  s.chainHome = [nx, ny, nz];
  {
    const got = ctx.place(id, nx, ny, nz);
    for (const c of got) touched.push(c);
    if (got.length) pushAnchor(s, nx, ny, nz);
  }
  const offs = [
    [d[0], d[1]],
    [d[0] * 2, d[1] * 2],
    [d[0] + p[0], d[1] + p[1]],
    [d[0] * 2 + p[0], d[1] * 2 + p[1]],
    [d[0] + p[0] * 2, d[1] + p[1] * 2],
    [d[0] * 2 + p[0] * 2, d[1] * 2 + p[1] * 2],
  ];
  for (const o of offs) {
    const x = nx + o[0], z = nz + o[1];
    if (ctx.isOob(x, ny, z)) continue;
    const got = ctx.place(id, x, ny, z);
    for (const c of got) touched.push(c);
    if (got.length) pushAnchor(s, x, ny, z);
  }
  const walls = [
    [d[0] * 3, d[1] * 3],
    [d[0] * 3 + p[0] * 2, d[1] * 3 + p[1] * 2],
    [d[0] * 2 + p[0] * 3, d[1] * 2 + p[1] * 3],
  ];
  for (const o of walls) {
    const x = nx + o[0], z = nz + o[1];
    if (ctx.isOob(x, ny, z)) continue;
    const got = ctx.place(id, x, ny, z);
    for (const c of got) touched.push(c);
    if (got.length) pushAnchor(s, x, ny, z);
  }
  return touched;
}

export function chainStep(s, ctx, id) {
  const touched = [];
  if (!s.chainHome) return touched;
  const dest = feetDest(ctx.pos.x, ctx.pos.y, ctx.pos.z, ctx.yaw, ctx.getBlock, ctx.isOob);
  if (!dest) return touched;
  let nx = s.chainHome[0], ny = s.chainHome[1], nz = s.chainHome[2];
  const dx = dest[0] - nx, dy = dest[1] - ny, dz = dest[2] - nz;
  const horiz = Math.hypot(dx, dz);
  const vert = Math.abs(dy);
  // Arrival: pad the anchor, the vertical column, and the feet cell.
  if (horiz <= 1 && vert <= 1) {
    for (const c of chainPad(s, ctx, id, nx, ny, nz)) touched.push(c);
    if (ny > dest[1]) for (let y = ny - 1; y >= dest[1]; y--) for (const c of chainPad(s, ctx, id, dest[0], y, dest[2])) touched.push(c);
    else if (ny < dest[1]) for (let y = ny + 1; y <= dest[1]; y++) for (const c of chainPad(s, ctx, id, dest[0], y, dest[2])) touched.push(c);
    for (const c of chainPad(s, ctx, id, dest[0], dest[1], dest[2])) touched.push(c);
    s.chainHome = [dest[0], dest[1], dest[2]];
    return touched;
  }
  // Spiral while the slope is steeper than 45 degrees.
  if (vert > 0 && horiz / vert < 1) {
    return chainSpiral(s, ctx, id, dest, nx, ny, nz);
  }
  const avg = vert > 0 ? horiz / vert : 1;
  if (s.chainPlat == null) s.chainPlat = avg;
  else s.chainPlat = Math.min(s.chainPlat, avg);
  const diag = dx !== 0 && dz !== 0;
  if (diag) {
    nx += dx > 0 ? 1 : -1;
    nz += dz > 0 ? 1 : -1;
  } else {
    const px = nx, pz = nz;
    if (dx !== 0 || dz !== 0) {
      const h = lineStep(nx, ny, nz, dx, 0, dz);
      nx = h[0];
      nz = h[2];
    }
    if (nx === px && nz === pz) return touched;
  }
  const oldY = ny;
  if (vert > 0) {
    s.chainPlat -= 1;
    if (s.chainPlat < 1) {
      if (ny > dest[1]) ny--;
      else if (ny < dest[1]) ny++;
      s.chainPlat += avg;
    }
  }
  if (ctx.isOob(nx, ny, nz)) return touched;
  s.chainHome = [nx, ny, nz];
  if (oldY !== ny) for (const c of chainPad(s, ctx, id, nx, oldY, nz)) touched.push(c);
  for (const c of chainPad(s, ctx, id, nx, ny, nz)) touched.push(c);
  if (dx !== 0 && dz !== 0 && nx === dest[0] && nz === dest[2]) {
    if (!ctx.isOob(nx - 1, ny, nz - 1)) {
      const got = ctx.place(id, nx - 1, ny, nz - 1);
      for (const c of got) touched.push(c);
      if (got.length) pushAnchor(s, nx - 1, ny, nz - 1);
    }
  }
  return touched;
}

// Mode registry: each entry names a hold phase; tickChain dispatches through
// it, never through button forks. New chain kinds register a spec here.
export const CHAIN_MODES = [
  { key: "paint", button: 0, moving: true },
  { key: "bridge", button: 0, moving: false },
  { key: "dig-sweep", button: 2, moving: true },
  { key: "dig-hold", button: 2, moving: false },
];

// Bridge stepper registry: arrival / spiral / plateau dispatch inside
// chainStep on (horiz, vert); geometric variants register here.
export const BRIDGE_STEPPERS = [{ key: "arrival" }, { key: "spiral" }, { key: "plateau" }];

function repeaterStep(chained) {
  return 1 / Math.min(CHAIN_SPEC.maxRate, CHAIN_SPEC.rate + CHAIN_SPEC.accel * chained);
}

// Stroke state shared by press/release/unlock: one rule clears every sweep
// cursor, so press and release cannot drift apart. Paint-pen cells belong
// to the left hold and the full reset only — the right hold never touches
// them.
function clearStroke(s) {
  s.paintLast = null;
  s.paintSwept = false;
  s.digLast = null;
  s.paintDist = 0;
  s.digDist = 0;
  s.paintDone = true;
  s.digDone = true;
  s.anchors.clear();
  s.bodyAnchors.clear();
  s.finishPaint = null;
  s.finishDig = null;
  s.chainTip = null;
}
function clearPaintPen(s) {
  s.paintPlacedCells.clear();
}
// Input event hooks (called from main.js listeners).
export function chainPressLeft(s, selectedId) {
  const h = s.hold[0];
  h.down = true;
  h.t = 0;
  h.acc = 0;
  s.leftMoved = false;
  s.leftMoveAcc = 0;
  s.leftTimer = 0;
  s.leftStairs = false;
  s.leftEverMoved = false;
  s.leftNoPlace = false;
  s.chainPlat = null;
  s.chainSpin = 0;
  s.chainId = selectedId;
  clearStroke(s);
  clearPaintPen(s);
}
export function chainPressRight(s) {
  const h = s.hold[2];
  h.down = true;
  h.t = 0;
  h.acc = 0;
  s.rightMoved = false;
  s.rightMoveAcc = 0;
  clearStroke(s);
}
export function chainReleaseLeft(s) {
  const h = s.hold[0];
  h.down = false;
  h.t = 0;
  h.acc = 0;
  s.chainHome = null;
  s.chainPlat = null;
  s.chainSpin = 0;
  s.chainId = null;
  s.leftStairs = false;
  s.leftTimer = 0;
  s.leftNoPlace = false;
  s.leftMoved = false;
  s.leftMoveAcc = 0;
  s.paintHasPrev = false;
  clearStroke(s);
  clearPaintPen(s);
}
export function chainReleaseRight(s) {
  const h = s.hold[2];
  h.down = false;
  h.t = 0;
  h.acc = 0;
  s.rightMoved = false;
  s.rightMoveAcc = 0;
  s.digHasPrev = false;
  clearStroke(s);
}
export function chainResetOnUnlock(s) {
  s.hold[0].down = s.hold[2].down = false;
  s.hold[0].t = s.hold[2].t = 0;
  s.hold[0].acc = s.hold[2].acc = 0;
  s.chainHome = null;
  s.chainPlat = null;
  s.chainSpin = 0;
  s.chainId = null;
  s.leftStairs = false;
  s.leftTimer = 0;
  s.leftMoveAcc = 0;
  s.rightMoved = false;
  s.rightMoveAcc = 0;
  s.paintHasPrev = false;
  s.paintSwept = false;
  s.digHasPrev = false;
  clearStroke(s);
  clearPaintPen(s);
}
// Button-up without clearing: the hold ends but an unfinished arc stays
// armed for the post-release finish ticks (see chainFinishTick). Called
// from the mouseup path; the full releases above run once finishing ends.
export function chainSuspendLeft(s, ctx) {
  const h = s.hold[0];
  h.down = false;
  h.t = 0;
  h.acc = 0;
  armPaintFinish(s, ctx);
}
export function chainSuspendRight(s, ctx) {
  const h = s.hold[2];
  h.down = false;
  h.t = 0;
  h.acc = 0;
  armDigFinish(s, ctx);
}
// arcPerPx (optional): surface cells travelled per mouse pixel at the current
// aim (aim distance × mouse sensitivity, computed by the caller who owns
// both). Scaled accumulators read in cells against stillCells/moveCells, so
// deliberate-travel detection means the same surface motion at 5 blocks and
// at 40000: a whole far disc crosses in a few pixels, and a 15 px threshold
// there would either latch bridge stairs mid-paint (1 s still timer under
// sub-threshold creep) or never fire at all. Without it (headless callers,
// no aim yet) the historical pixel thresholds apply unchanged.
export function chainNoteMouseMove(s, dx, dy, arcPerPx) {
  const scaled = arcPerPx !== undefined && arcPerPx > 0;
  if (scaled !== s.moveScaled) {
    // Unit switch mid-hold: stale accumulated travel in the old unit must not
    // trip the new threshold.
    s.moveScaled = scaled;
    s.leftMoveAcc = 0;
    s.rightMoveAcc = 0;
  }
  const k = scaled ? arcPerPx : 1;
  // Left-hold stillness tolerance: micro-travel below the threshold never
  // sets leftMoved/leftEverMoved and never resets the latch timer, so small
  // tremors don't kill the bridge path at close range — while at celestial
  // range a single pixel of creep already counts as deliberate travel.
  if (s.hold[0].down) {
    s.leftMoveAcc += (Math.abs(dx) + Math.abs(dy)) * k;
    if (s.leftMoveAcc >= (scaled ? CHAIN_SPEC.stillCells : CHAIN_SPEC.bridgeStillPx)) {
      s.leftMoved = true;
      s.leftEverMoved = true;
      s.leftTimer = 0;
    }
  }
  if (s.hold[2].down) {
    s.rightMoveAcc += (Math.abs(dx) + Math.abs(dy)) * k;
    if (s.rightMoveAcc >= (scaled ? CHAIN_SPEC.moveCells : CHAIN_SPEC.movePx)) s.rightMoved = true;
  }
}
// Press-place bookkeeping: successful discrete placements seed the bridge
// cursor, the paint walk cursor, and an anchor, so a held mouse continues
// exactly where the tap stopped (no unwalked gap before the first sample).
export function chainNotePressPlace(s, x, y, z) {
  s.chainHome = [x, y, z];
  s.paintLast = [x, y, z];
  s.chainTip = [x, y, z];
  s.chainPlat = null;
  s.chainSpin = 0;
  pushAnchor(s, x, y, z);
  s.paintPlacedCells.add(cellKey(x, y, z));
}

// True while either button is held for chaining. The caller uses the queued
// (budgeted) remesh path for held edits and keeps the synchronous path for
// discrete taps, so a held bridge never pays an inline rebuild per frame.
export function chainHoldActive(s) {
  return s.hold[0].down || s.hold[2].down;
}

// True while the left button drives bridge stairs (still-hold latched,
// arrival / spiral / plateau steppers) as opposed to a moving paint stroke.
// Paint only runs when !leftStairs, so every placement under this gate is
// bridge-type — the official bridge-vs-chain switch for effects policy.
export function chainBridgeActive(s) {
  return s.hold[0].down && s.leftStairs;
}

// Per-frame tick behind simActive. Returns the flat touched-cell list; the
// caller performs the single refresh. Dead times (1.0 s still, both buttons)
// and the 10 -> 60/s acceleration.
export function tickChain(s, dt, ctx) {
  const touched = [];
  // Remote-stroke interpolation budget: refilled every tick, shared by the
  // paint and dig sweeps below — a longer stroke resumes over frames.
  s.walkBudget = CHAIN_SPEC.sweepWalkPerTick;
  s.walkSteps = 0;
  // Dedupe across pads, steps, and buttons: one Set covers the whole tick,
  // so overlapping 2x2 pads and catch-up iterations never dirty a cell twice.
  const seen = new Set();
  const push = (got) => {
    for (const c of got) {
      const k = c[0] + "," + c[1] + "," + c[2];
      if (!seen.has(k)) {
        seen.add(k);
        touched.push(c);
      }
    }
  };
  if (s.hold[0].down) {
    const liveId = s.chainId ?? ctx.selectedId;
    if (!s.leftStairs && !s.leftEverMoved) {
      if (!s.leftMoved) {
        s.leftTimer += dt;
        // A hold that already painted never latches stairs: pausing mid-sweep
        // must not stamp 2x2 bridge pads over the painted line. Tap-only
        // holds (no sweep placement yet) still latch.
        if (s.leftTimer >= CHAIN_SPEC.hold && !s.paintSwept) {
          s.leftStairs = true;
          s.hold[0].t = CHAIN_SPEC.hold;
          s.hold[0].acc = 0;
        }
      } else {
        s.leftTimer = 0;
      }
    }
    if (s.leftStairs && !s.leftNoPlace) {
      const h = s.hold[0];
      h.t += dt;
      const chained = h.t - CHAIN_SPEC.hold;
      if (chained >= 0) {
        const step = repeaterStep(chained);
        // Clamp the banked time: surplus past the per-tick cap is dropped,
        // so a hitch yields a steady catch-up instead of a burst of steps.
        h.acc = Math.min(h.acc + dt, step * CHAIN_SPEC.maxStepsPerTick);
        let n = 0;
        while (h.acc >= step && n < CHAIN_SPEC.maxStepsPerTick) {
          h.acc -= step;
          n++;
          push(chainStep(s, ctx, liveId));
        }
      }
    } else if (
      !s.leftNoPlace &&
      // A live pick starts the stroke; a moving hold replays without one
      // (a fast flick off a 20k planet reads void the very next tick —
      // stalling on the null pick would strand the whole arc at the tap
      // cell), and an unfinished walk resumes the same way.
      (s.leftMoved || s.paintDone === false)
    ) {
      push(paintSweep(s, liveId, ctx));
      // An unfinished walk re-sweeps next tick without needing new mouse
      // travel; a finished one waits for movement as before. The previous
      // ray advances only past a resolved arc — an all-void flick leaves it
      // anchored on the last actionable aim instead of stranding the next
      // stroke in empty space.
      s.leftMoved = s.paintDone === false;
      if (s.paintDone !== false && s.paintSawTarget !== false) chainSavePaintRay(s, ctx.camera);
    } else {
      s.leftMoved = false;
    }
  }
  if (s.hold[2].down) {
    const h = s.hold[2];
    if (s.rightMoved) h.t = Math.max(h.t, CHAIN_SPEC.hold);
    h.t += dt;
    const chained = h.t - CHAIN_SPEC.hold;
    if (chained >= 0) {
      const step = repeaterStep(chained);
      h.acc = Math.min(h.acc + dt, step * CHAIN_SPEC.maxStepsPerTick);
      let n = 0;
      let swept = false;
      while (h.acc >= step && n < CHAIN_SPEC.maxStepsPerTick) {
        h.acc -= step;
        n++;
        if (ctx.currentBlock || s.digDone === false) {
          push(digSweep(s, ctx));
          swept = true;
        }
      }
      // Catch-up: an unfinished dig re-sweeps on ticks with no repeater
      // step left, even with the aim currently off the body.
      if (!swept && s.digDone === false) push(digSweep(s, ctx));
    }
  }
  return touched;
}
