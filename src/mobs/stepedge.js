// Step eligibility, the ONE rule for every level change (three-free, pure
// cell math). The yellow scan (stairs.js), the planner (moves.js) and the
// lane exits all ask stepEdge; nothing else may veto a dry step — the hop
// only executes it, and wanting the step (heading, counts, trail, peers)
// is a decision made elsewhere.
//
// The body is its whole-cell box [L, H] (bodyBox: tail to snout, feet to
// crown). A step joins a low stance cell `a` (feet ya) to a neighbouring
// high stance cell `b` (feet yb), in any of the 8 directions, and reads the
// same way up and down:
//   1. yb - ya is inside the kind's window (stepUp climbing, drop descending);
//   2. column a is free from ya to yb + H: the body rises (or lands) there;
//   3. column b is free from yb to yb + H, on solid support, like a;
//   4. a 2-long body also needs one more cell beside `a`, free over the same
//      range: the cell straight behind `a` (air allowed — the rear overhangs)
//      or any other neighbour with ground inside the step window (a turning
//      staircase, a trench climbed sideways). A void beside the tread is no
//      room to stand;
//   5. a diagonal also crosses the corner its two side cells share, from yb
//      to yb + H: both free, straight over it; one solid, around it on the
//      free side (`via`, the newel of a spiral); both solid, refused.
import { isSolidCell, groundWindowAt, supportSurfacesAt, windowGroundAt } from "./step.js";
import { bodyBox } from "./livestock.js";

// The 8 directions, cardinals first: ties prefer the straight walk.
export const DIRS8 = [
  [1, 0], [-1, 0], [0, 1], [0, -1],
  [1, 1], [1, -1], [-1, 1], [-1, -1],
];
// Clearance kept from a corner the body walks around (metres).
const CORNER_MARGIN = 0.02;

// No solid cell in column (x, z) from y0 up to y1 (exclusive).
export function columnFree(x, z, y0, y1) {
  for (let y = y0; y < y1; y++) if (isSolidCell(x, y, z)) return false;
  return true;
}

// The crossing point of a diagonal whose side cell (sx, sz) is solid: the
// shared corner pushed into the free side cell by the body's half width.
function aroundCorner(mob, a, dx, dz, sx, sz) {
  const px = a.x + (dx > 0 ? 1 : 0), pz = a.z + (dz > 0 ? 1 : 0);
  const off = (mob.hw ?? 0.3) + CORNER_MARGIN;
  return { x: px + (px === sx ? -off : off), z: pz + (pz === sz ? -off : off) };
}

// Room for the rest of a long body beside the low cell (rule 4).
function lengthFits(mob, a, b, top, windows) {
  const dx = a.x - b.x, dz = a.z - b.z;
  if (columnFree(a.x + dx, a.z + dz, a.y, top)) return true;
  for (const [nx, nz] of DIRS8) {
    if ((nx === dx && nz === dz) || (nx === -dx && nz === -dz)) continue;
    const x = a.x + nx, z = a.z + nz;
    if (!columnFree(x, z, a.y, top)) continue;
    const g = groundWindowAt(x + 0.5, z + 0.5, a.y, 0, windows.drop + 1);
    if (g != null && a.y - g <= windows.drop) return true;
  }
  return false;
}

// The step from stance cell `from` to neighbouring stance cell `to` (both
// {x, y, z}, y = integer feet level): { dy, via } or null when the body
// cannot take it. `via` is the point to pass on the way around a corner.
export function stepEdge(mob, from, to, up = mob.stepUp ?? 0, drop = mob.maxDrop ?? 1) {
  const dy = to.y - from.y;
  if (dy === 0 || dy > up || -dy > drop) return null;
  const a = dy > 0 ? from : to, b = dy > 0 ? to : from;
  const [length, height] = bodyBox(mob);
  const top = b.y + height;
  if (!isSolidCell(b.x, b.y - 1, b.z) || !isSolidCell(a.x, a.y - 1, a.z)) return null;
  if (!columnFree(a.x, a.z, a.y, top) || !columnFree(b.x, b.z, b.y, top)) return null;
  if (length > 1 && !lengthFits(mob, a, b, top, { drop })) return null;
  const dx = to.x - from.x, dz = to.z - from.z;
  if (!dx || !dz) return { dy, via: null };
  const sideX = columnFree(to.x, from.z, b.y, top), sideZ = columnFree(from.x, to.z, b.y, top);
  if (sideX && sideZ) return { dy, via: null };
  if (!sideX && !sideZ) return null;
  return { dy, via: sideX ? aroundCorner(mob, from, dx, dz, from.x, to.z) : aroundCorner(mob, from, dx, dz, to.x, from.z) };
}

// Every dry stance the body can take in the neighbouring cell (x, z), nearest
// level first: { y, dy, via } — dy 0 walks on, anything else is a legal
// step. The one column read behind the yellow scan and the planner's graph.
// Stacked surfaces (a roof edge over the street) are each a step of their own.
// From the water (`from.wet`, y = the float cell) a bank above the ride needs
// the water column clear for the hop out; a level or lower one is walked
// onto, even from under a lid.
export function stancesInto(mob, from, x, z, up = mob.stepUp ?? 0, drop = mob.maxDrop ?? 1) {
  const out = [];
  for (const y of supportSurfacesAt(mob, x + 0.5, z + 0.5, from.y, up, drop)) {
    const dy = y - from.y;
    let step;
    if (from.wet) step = (dy <= 0 || columnFree(from.x, from.z, from.y, y + bodyBox(mob)[1])) && { dy, via: null };
    else step = dy === 0 ? { dy, via: null } : stepEdge(mob, from, { x, y, z }, up, drop);
    if (!step) continue;
    out.push({ y, ...step });
  }
  return out;
}

// The cell that carries a body standing at `level`: the one under its centre,
// or — hanging over an edge — the nearest one its footprint still rests on.
export function standingCell(mob, level, x0 = mob.pos.x, z0 = mob.pos.z) {
  const cx = Math.floor(x0), cz = Math.floor(z0);
  if (windowGroundAt(mob, x0, z0, level) === level) return { x: cx, y: level, z: cz };
  let best = null, bestD = Infinity;
  for (const x of [Math.floor(x0 - mob.hw), Math.floor(x0 + mob.hw)]) for (const z of [Math.floor(z0 - mob.hw), Math.floor(z0 + mob.hw)]) {
    if (windowGroundAt(mob, x + 0.5, z + 0.5, level) !== level) continue;
    const d = Math.hypot(x + 0.5 - x0, z + 0.5 - z0);
    if (d < bestD) { bestD = d; best = { x, y: level, z }; }
  }
  return best;
}

// Would a body standing at `level` around (x0, z0) take an illegal step by
// bringing its centre to (x, z)? The guard of every ordinary drive already
// hanging over an edge: it may walk back onto its tread, or down a step it
// fits, never into a gap it does not (rule 4 above all: a pig nosing over a
// one-cell hole).
export function badStepInto(mob, level, x0, z0, x, z) {
  const cx = Math.floor(x), cz = Math.floor(z);
  const g = windowGroundAt(mob, x, z, level);
  if (g === level) return false;
  const tread = standingCell(mob, level, x0, z0);
  if (!tread || Math.max(Math.abs(cx - tread.x), Math.abs(cz - tread.z)) !== 1) return false;
  if (g != null && stepEdge(mob, tread, { x: cx, y: g, z: cz })) return false;
  // Already past the edge (a shove, a snout-long lean): only back out.
  return Math.hypot(tread.x + 0.5 - x, tread.z + 0.5 - z) >= Math.hypot(tread.x + 0.5 - x0, tread.z + 0.5 - z0);
}

// A level diagonal at `level`: neither side cell holds a solid at body
// height, so the body crosses their shared corner straight.
export function flatCornerFree(mob, x, z, dx, dz, level) {
  if (!dx || !dz) return true;
  const top = level + bodyBox(mob)[1];
  return columnFree(x + dx, z, level, top) && columnFree(x, z + dz, level, top);
}

// The first level change straight ahead of cell `from` along one of the 8
// directions, at most `reach` cells out over flat ground, or null:
// { lip, cell, dy, via }. What the dock and the lane exits read.
export function stepAhead(mob, from, dx, dz, reach = 1, up = mob.stepUp ?? 0, drop = mob.maxDrop ?? 1) {
  for (let k = 1; k <= reach; k++) {
    const lip = { x: from.x + dx * (k - 1), y: from.y, z: from.z + dz * (k - 1), wet: from.wet === true && k === 1 };
    const [x, z] = [lip.x + dx, lip.z + dz];
    const all = stancesInto(mob, lip, x, z, up, drop), step = all.find((s) => s.dy !== 0);
    if (step) return { lip, cell: { x, y: step.y, z }, dy: step.dy, via: step.via };
    if (!all.length || !flatCornerFree(mob, lip.x, lip.z, dx, dz, from.y)) return null;
  }
  return null;
}
