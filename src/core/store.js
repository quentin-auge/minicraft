// Voxel storage, one Map per dimension so Nether/End plug in later.
// The active dimension is selected via setDimension(); the overworld
// generator pins it while filling.
// Columns are unbounded above (any y >= 0, no ceiling): key packing stays
// exact to 2^53 with the strides below (practical limit y ~ 2M, far past
// view distance), and per-column indexes keep tall builds cheap.
import { AIR, BLOCK_INFO, isLiquid } from "./blocks.js";

export const WORLD_RADIUS = 96;
export const WATER_LEVEL = 10;
export const CHUNK = 16;
export const RENDER_DIST = 8;
// TNT mesh horizon (192): covers the 150 fog far + margin, so looking down
// a dive always has geometry to show. Bounded dims keep 8; the fog guard
// derives its unload distance from renderDist(), never the constant.
export const TNT_RENDER_DIST = 12;
// Per-dimension mesh-horizon overrides (Nether 14: open lava sea with two
// volcanoes readable from spawn); bounded dims without an entry keep 8.
const renderDists = new Map();
export function registerRenderDist(name, dist) {
  renderDists.set(name, dist);
}
export function renderDist(name = dim) {
  return renderDists.get(name) ?? (dimInfinite(name) ? TNT_RENDER_DIST : RENDER_DIST);
}

// Adaptive frame budgets: drains size their millisecond slices by the
// measured display refresh (EMA of rAF deltas, fed by main.js), so 120 Hz+
// screens hold their rate instead of paying desktop-sized slices per frame.
// 1 at 60 Hz, ~0.5 at 120 Hz, floored so slow machines never starve further.
// The same EMA also load-sheds: below 30 FPS the scale keeps falling
// (floor 0.25 at 15 FPS) instead of bottoming out at 0.5, and frameEmaMs
// lets big consumers (the mesher stream total, the DPR governor in
// main.js) see the sustained frame time, not just the refresh-scaled slice.
let budgetScale = 1;
let frameEma = 0;
export function frameBudgetScale() {
  return budgetScale;
}
export function frameEmaMs() {
  return frameEma;
}
export function noteFrameBudget(frameMs) {
  if (!(frameMs > 0) || frameMs > 250) return; // tab-switch spike: ignore
  frameEma = frameEma > 0 ? frameEma + (frameMs - frameEma) * 0.05 : frameMs;
  const target = Math.min(Math.max(frameMs, 1000 / 240), 1000 / 20);
  const want = Math.min(1, Math.max(0.25, (1000 / 60) / target));
  budgetScale += (want - budgetScale) * 0.05;
}

// Lazy chunk sources: dimensions whose world is materialized chunk-by-chunk
// register a generator here. The mesher asks for a column's chunk before
// reading it, so generation and rendering share one streaming path.
const chunkSources = new Map();
export function registerChunkSource(name, fn) {
  chunkSources.set(name, fn);
}
export function ensureChunkSource(cx, cz, name = dim) {
  const fn = chunkSources.get(name);
  return fn ? fn(cx, cz) : false;
}

// Lazy-area ensure for streaming dimensions: materialize the whole (2r+1)^2
// square around (cx, cz) before a chunk build reads across its borders.
// Returns the keys freshly generated (empty when nothing was new) — the
// caller (mesher rebuildChunk) requeues only built neighbours adjacent to
// those, whose border faces may have been emitted against default AIR.
// Dimensions without a source stay a no-op ([]) — in practice only the
// Nether registers one, so every other dimension pays nothing here and
// needs no gate: the early return below is the proof.
// Surgical rim refresh (three-free, pure): built chunks adjacent to freshly
// generated ones, excluding the chunk under build (exact already: it reads
// the final voxels). A fresh self still stales its older built neighbours —
// only itself is skipped from the output, never from the cause set.
// Rebuilding anything else replays an identical mesh at full cost.
export function ensureChunkArea(cx, cz, radius = 1, name = dim) {
  const fresh = [];
  const fn = chunkSources.get(name);
  if (!fn) return fresh;
  for (let dz = -radius; dz <= radius; dz++) {
    for (let dx = -radius; dx <= radius; dx++) {
      if (fn(cx + dx, cz + dz)) fresh.push((cx + dx) + "_" + (cz + dz));
    }
  }
  return fresh;
}
export function rimRefreshKeys(freshKeys, selfCk, hasBuilt) {
  const out = new Set();
  for (const fk of freshKeys) {
    const sep = fk.lastIndexOf("_");
    const fx = +fk.slice(0, sep), fz = +fk.slice(sep + 1);
    for (let dz = -1; dz <= 1; dz++) {
      for (let dx = -1; dx <= 1; dx++) {
        if (dx === 0 && dz === 0) continue;
        const nk = fx + dx + "_" + (fz + dz);
        if (nk !== selfCk && hasBuilt(nk)) out.add(nk);
      }
    }
  }
  return [...out];
}

// Coordinate packing: symmetric ±100000 on every axis X, Y, Z (base 200001,
// 200001^3 = 8.00012e15 < 2^53 - 1 = 9.007199e15, so every in-range key is
// an exact integer with identical latitude on X, Y, and Z).
const KEY_OFF = 100000;
const KEY_BASE = 200001; // 2 * KEY_OFF + 1
const KEY_MZ = KEY_BASE;
const KEY_YSTRIDE = KEY_BASE;
const KEY_XSTRIDE = KEY_BASE * KEY_BASE; // 40000400001
const KEY_YMOD = KEY_BASE;

export function key(x, y, z) {
  return (x + KEY_OFF) * KEY_XSTRIDE + (y + KEY_OFF) * KEY_YSTRIDE + (z + KEY_OFF);
}

// Inverse of key(), kept beside the encoder so the strides never drift.
// Exact for every in-range coordinate: the key never goes negative.
export function keyXYZ(k) {
  const z = (k % KEY_YSTRIDE) - KEY_OFF;
  const t = Math.floor(k / KEY_YSTRIDE);
  const y = (t % KEY_YMOD) - KEY_OFF;
  const x = Math.floor(t / KEY_YMOD) - KEY_OFF;
  return [x, y, z];
}

export const colTopIdx = (x, z) => (x + KEY_OFF) * KEY_MZ + (z + KEY_OFF);
// Column-index strides: colTopIdx(x±1, z) = colTopIdx(x, z) ± COL_STRIDE_X,
// colTopIdx(x, z±1) = colTopIdx(x, z) ± 1 — neighbor column sets in the
// mesher walk read by offset instead of re-encoding four indexes per column.
export const COL_STRIDE_X = KEY_MZ;

// Neighbor-key strides for hot loops (mesher walk, exposure tests): adding
// these to a block key reaches the neighbor without re-encoding x/y/z
// (two multiplies + call overhead saved per read). Exact: keys stay well
// under 2^53, so small-offset addition never loses integer precision.
export const KEY_STRIDE_X = KEY_XSTRIDE;
export const KEY_STRIDE_Y = KEY_YSTRIDE;
export const KEY_STRIDE_Z = 1;
// Read by precomputed key: same result as getBlock(x, y, z), without the
// key() call. Pair with the strides above for neighbor scans. The active
// dimension's shard array is cached (refreshed by setDimension), so the
// hot read is one mask + one Map.get — no ShardMap dispatch layer.
export function getBlockByKey(k) {
  return activeShards[k & (WORLD_SHARDS - 1)].get(k) || AIR;
}

function makeColTops() {
  // Sparse: infinite dimensions roam far past any fixed array, and even the
  // overworld only fills 37k of 16M typed-array slots. Missing entry = 0.
  return new Map();
}

// Column-top reads (missing entry reads 0, matching the old filled arrays).
export function topAt(name, x, z) {
  return colTops[name].get(colTopIdx(x, z)) ?? 0;
}
// Voxel store sharding: one V8 Map caps at 2^24 entries, and a 50-planet
// sky holds ~20M solid voxels — a single Map throws "maximum size exceeded"
// around the 35th body. Sharding by low key bits keeps every accessor API
// identical (get/set/has/delete/clear/size/values) while lifting the cap to
// shards × 2^24. Keys are non-negative integers well below 2^53, so the low
// bits shard uniformly.
const WORLD_SHARDS = 64;
class ShardMap {
  constructor() {
    this.shards = [];
    for (let i = 0; i < WORLD_SHARDS; i++) this.shards.push(new Map());
    this._size = 0;
  }
  _shard(k) {
    return this.shards[k & (WORLD_SHARDS - 1)];
  }
  get(k) {
    return this.shards[k & (WORLD_SHARDS - 1)].get(k);
  }
  set(k, v) {
    const m = this._shard(k);
    if (!m.has(k)) this._size++;
    m.set(k, v);
    return this;
  }
  has(k) {
    return this._shard(k).has(k);
  }
  delete(k) {
    if (this._shard(k).delete(k)) {
      this._size--;
      return true;
    }
    return false;
  }
  clear() {
    for (const m of this.shards) m.clear();
    this._size = 0;
  }
  get size() {
    return this._size;
  }
  *keys() {
    for (const m of this.shards) yield* m.keys();
  }
  *values() {
    for (const m of this.shards) yield* m.values();
  }
  *entries() {
    for (const m of this.shards) yield* m.entries();
  }
  [Symbol.iterator]() {
    return this.entries();
  }
}
// First-class dimensions: every dimension key owns one entry in each map.
// New dimensions add a key here and a spec in world/dimensions.js, never a fork.
export const DIMENSION_KEYS = ["over", "tnt", "nether", "end"];
const fromKeys = (make) => Object.fromEntries(DIMENSION_KEYS.map((k) => [k, make()]));
export const worlds = fromKeys(() => new ShardMap());
export const colTops = fromKeys(() => makeColTops());
// Sparse column occupancy: colTopIdx -> Set of occupied y. Meshing iterates
// blocks instead of scanning 0..top, so tall builds cost by blocks, not
// height. colLiqTop (colTopIdx -> highest liquid y) answers swim queries in
// O(1) for the same reason. Both are maintained by setBlock, the only
// writer, so generation, edits, and blasts stay consistent with no
// call-site changes.
function makeColOcc() {
  return new Map();
}
export const colOcc = fromKeys(() => makeColOcc());
// Transparent occupancy: colTopIdx -> Set of y whose cell is NOT a known
// opaque block (glass, liquids, leaves, unknown ids). The mesher walk skips
// cells whose six neighbors are all occupied and opaque — exposure needs an
// air or transparent neighbor, so those cells draw nothing (exact, no
// visual change). Maintained beside colOcc by every writer below.
export const colTransp = fromKeys(() => new Map());
function isTranspCell(id) {
  const info = BLOCK_INFO[id];
  return !info || !info.opaque;
}
export const colLiqTop = fromKeys(() => new Map());
const protectedCells = fromKeys(() => new Set());

export let dim = "over";
export let world = worlds.over;
let activeShards = world.shards; // fast-path shard array for getBlockByKey
// Invalidates read-only geometry caches after writes, resets and dimension switches.
export let worldRevision = 0;
// Bulk-write guard: inside a begin/endBulkWrite pair, per-cell revision
// bumps collapse into a single bump at the end (consumers only test
// revision equality, never the delta, so one bump per tick reads exactly
// like N bumps from the same tick). Tick loops that write dozens of cells
// per frame (pine growths) use it to stop invalidating every revision-keyed
// cache on every cell.
let revHold = 0;
let revDirty = false;
function noteWrite() {
  if (revHold > 0) { revDirty = true; return; }
  worldRevision++;
}
export function beginBulkWrite() {
  revHold++;
}
export function endBulkWrite() {
  if (revHold <= 0) return;
  revHold--;
  if (revHold === 0 && revDirty) { revDirty = false; worldRevision++; }
}

// Dirty-cell tracking for the dynamic nav layer (mobs/nav.js): while at
// least one nav is latched, every successful write records its packed key
// in a coalescing set (a chain stroke or a blast tick lands as one batch),
// drained once per tick by the consumer. Off by default so worldgen and
// plain edits pay nothing; dimension switches and resets drop the batch
// (keys carry no dimension).
let dirtyTracking = false;
const dirtyCells = new Set();
export function setDirtyTracking(on) {
  dirtyTracking = !!on;
  if (!dirtyTracking) dirtyCells.clear();
}
export function takeDirtyKeys() {
  if (!dirtyCells.size) return [];
  const out = [...dirtyCells];
  dirtyCells.clear();
  return out;
}
function noteDirty(x, y, z) {
  if (dirtyTracking) dirtyCells.add(key(x, y, z));
}

export function setDimension(name) {
  worldRevision++;
  dirtyCells.clear();
  dim = name;
  world = worlds[name];
  activeShards = world.shards;
}

export function resetWorld(name) {
  worldRevision++;
  dirtyCells.clear();
  worlds[name].clear();
  colTops[name].clear();
  colOcc[name].clear();
  colTransp[name].clear();
  colLiqTop[name].clear();
  protectedCells[name].clear();
  if (dim === name) world = worlds[name];
}

export function protectCell(x, y, z, name = dim) {
  protectedCells[name].add(key(x, y, z));
}

export function unprotectCell(x, y, z, name = dim) {
  protectedCells[name].delete(key(x, y, z));
}

export function isCellProtected(x, y, z, name = dim) {
  return protectedCells[name].has(key(x, y, z));
}

// Infinite dimensions (TNT sky first): no XZ walls, no floor — voxels roam
// the full key range. Bounded dimensions keep the ±96 cube and y >= 0.
// Registered by world/dimensions.js so store never imports the registry.
const infiniteDims = new Set();
export function registerInfiniteDim(name) {
  infiniteDims.add(name);
}
export function dimInfinite(name = dim) {
  return infiniteDims.has(name);
}
// Half-extent of the walkable/voxel range for a dimension (all dims roam the
// full ±100000 key range in XZ; terrain generation and mob ground confinement
// read WORLD_RADIUS directly where appropriate).
export function dimBound(name = dim) {
  return KEY_OFF;
}
// Free-sky altitude: registered by world/planets.js for compat; the whole
// key range is open at every altitude.
let _skyFreeY = 0;
export function registerSkyFreeY(y) {
  _skyFreeY = y;
}
export function skyFreeY() {
  return _skyFreeY;
}
export function dimBoundAt(y, name = dim) {
  return KEY_OFF;
}
// Out-of-world test for raycasts and floods: XZ roams the full ±100000 key
// range everywhere; floorless infinite dims allow y >= -100000, floored dims
// keep y >= 0.
export function outOfWorld(x, y, z, name = dim) {
  const B = dimBoundAt(y, name);
  return x < -B || x > B || z < -B || z > B || (dimInfinite(name) ? y < -KEY_OFF : y < 0) || y > KEY_OFF;
}

export function getBlock(x, y, z) {
  return world.get(key(x, y, z)) || AIR;
}

export function getBlockIn(name, x, y, z) {
  return worlds[name].get(key(x, y, z)) || AIR;
}

// Tracks the highest non-air block per column for meshing and spawn,
// plus the occupancy and liquid-top indexes (see above).
export function setBlock(x, y, z, id) {
  const k = key(x, y, z);
  if (id === AIR && protectedCells[dim].has(k)) return false;
  noteWrite();
  const ci = colTopIdx(x, z);
  const tops = colTops[dim];
  const occ = colOcc[dim];
  const transp = colTransp[dim];
  if (id !== AIR) {
    noteDirty(x, y, z);
    world.set(k, id);
    let set = occ.get(ci);
    if (!set) { set = new Set(); occ.set(ci, set); }
    set.add(y);
    if (isTranspCell(id)) {
      let tset = transp.get(ci);
      if (!tset) { tset = new Set(); transp.set(ci, tset); }
      tset.add(y);
    } else {
      const tset = transp.get(ci);
      if (tset) {
        tset.delete(y);
        if (!tset.size) transp.delete(ci);
      }
    }
    if (y > (tops.get(ci) ?? 0)) tops.set(ci, y);
    if (isLiquid(id)) {
      const lt = colLiqTop[dim];
      if (y > (lt.get(ci) ?? -1)) lt.set(ci, y);
    }
    return true;
  }
  if (!world.has(k)) return false;
  noteDirty(x, y, z);
  world.delete(k);
  const set = occ.get(ci);
  if (set) {
    set.delete(y);
    if (!set.size) occ.delete(ci);
  }
  const tset = transp.get(ci);
  if (tset) {
    tset.delete(y);
    if (!tset.size) transp.delete(ci);
  }
  if (y >= (tops.get(ci) ?? 0)) {
    let m = -KEY_OFF - 1;
    if (set) for (const yy of set) if (yy > m) m = yy;
    if (m <= -KEY_OFF - 1) tops.delete(ci);
    else tops.set(ci, m);
  }
  const lt = colLiqTop[dim];
  if (y === lt.get(ci)) {
    let m = -1;
    if (set) {
      for (const yy of set) {
        if (yy > m && isLiquid(world.get(key(x, yy, z)) || AIR)) m = yy;
      }
    }
    if (m < 0) lt.delete(ci);
    else lt.set(ci, m);
  }
  return true;
}

// Bulk column fill: identical voxels and indexes to the equivalent setBlock
// loop, but the per-column bookkeeping (occ set, tops, liquid top)
// runs once instead of per block. Only for fresh solid runs during worldgen
// (never AIR, never overwrites mid-game edits); edits, trees, structures,
// and blasts keep setBlock.
export function fillColumn(x, z, y0, y1, id) {
  if (y0 > y1) return;
  worldRevision++;
  const ci = colTopIdx(x, z);
  const occ = colOcc[dim];
  let set = occ.get(ci);
  if (!set) { set = new Set(); occ.set(ci, set); }
  const base = (x + KEY_OFF) * KEY_XSTRIDE + (z + KEY_OFF);
  const transp = colTransp[dim];
  const tc = isTranspCell(id);
  let tset = transp.get(ci);
  if (tc && !tset) { tset = new Set(); transp.set(ci, tset); }
  for (let y = y0; y <= y1; y++) {
    noteDirty(x, y, z);
    world.set(base + (y + KEY_OFF) * KEY_YSTRIDE, id);
    set.add(y);
    if (tc) tset.add(y);
    else if (tset) tset.delete(y);
  }
  if (tset && !tset.size) transp.delete(ci);
  const tops = colTops[dim];
  if (y1 > (tops.get(ci) ?? 0)) tops.set(ci, y1);
  if (isLiquid(id)) {
    const lt = colLiqTop[dim];
    if (y1 > (lt.get(ci) ?? -1)) lt.set(ci, y1);
  }
}

export function isSolid(x, y, z) {
  const id = world.get(key(x, y, z)) || AIR;
  const info = BLOCK_INFO[id];
  return !!info && info.solid;
}

export function chunkOf(v) {
  return Math.floor(v / CHUNK);
}

export function chunkHasVoxels(cx, cz) {
  const occ = colOcc[dim];
  const x1 = cx * CHUNK, z1 = cz * CHUNK;
  for (let x = x1; x < x1 + CHUNK; x++) {
    for (let z = z1; z < z1 + CHUNK; z++) {
      if (occ.get(colTopIdx(x, z))) return true;
    }
  }
  return false;
}
