// Chunked streaming renderer: one InstancedMesh per block id per chunk,
// only for exposed blocks. Rebuilds stay local via refreshBlocks().
import * as THREE from "three";
import { AIR, BLOCK_INFO, DIRT, FLOWER, GLOWSTONE, isLiquid } from "../core/blocks.js";
import { WORLD_RADIUS, CHUNK, renderDist, getBlock, getBlockByKey, topAt, colTopIdx, COL_STRIDE_X, colOcc, colTransp, colTops, dim, dimInfinite, chunkOf, ensureChunkArea, rimRefreshKeys, key, keyXYZ, KEY_STRIDE_X, KEY_STRIDE_Y, KEY_STRIDE_Z, frameBudgetScale, frameEmaMs } from "../core/store.js";
import { createPocketCache, isPocketAir } from "../core/airpocket.js";
import { queueCelestialKeys, takeCelestialBatch, dropQueued } from "./celestialQueue.js";
import { materialsFor, liquidSurfaceMat, glowstoneMats, ghoststoneMats, setGhostOpacity } from "../core/textures.js";
import { FLOWER_GEOS, FLOWER_MAT } from "./flowers.js";
import { haloRadius, bakeHaloTint, isHaloSuspended, takeHaloSourceChanged } from "./halobake.js";
import { flowerVariantAt, flowerAngleAt } from "../world/flowers.js";
import { glowVariantAt, isPadGhostVariant, padGhostOpacityAt, glowstoneBlocks, glowstoneVariantKey, PAD_GHOST_RED, PAD_GHOST_YELLOW } from "../world/glowstone.js";
import { variantAt, VARIANT_BLOCKS } from "../world/reactions.js";
import { variantMaterials, shellMaterial, shellGeometry, trackShellMaterial, syncShellFade, untrackShellMaterials } from "./reactions.js";
import { selectBallInstances } from "../world/ultravol.js";
import { regionOf, regionByKey } from "./regions.js";
import { ORDERS } from "./orders.js";
import { createPineQueue, PINE_LAG_CHUNKS } from "./pinequeue.js";
export { PINE_LAG_CHUNKS };

const boxGeo = new THREE.BoxGeometry(1, 1, 1);
const dummy = new THREE.Object3D();
// Liquid boundary quads: one base plane, orientation baked per instance so
// all faces of a liquid share a single merged mesh per side (no per-face
// lighting, no per-direction draw splits that re-sort by viewpoint).
const liquidGeo = new THREE.PlaneGeometry(1, 1);
// Shell meshes wrap their cells by 0.03 a side: pad the static sphere so
// the cull bound still contains them.
const SHELL_PAD = 0.05;
// Rotation (rx, ry) plus outward normal per direction; instance position is
// the cell center pushed half a block along the normal so every face lands
// exactly on the cell bound at full-block height (stacked liquid merges).
// Entry order matches LIQUID_OFF neighbour deltas: -y, +y, -x, +x, +z, -z.
const LIQUID_DIRS = [
  [Math.PI / 2, 0],
  [-Math.PI / 2, 0],
  [0, -Math.PI / 2],
  [0, Math.PI / 2],
  [0, 0],
  [0, Math.PI],
];
const LIQUID_OFF = [
  [0, -1, 0], [0, 1, 0], [-1, 0, 0], [1, 0, 0], [0, 0, 1], [0, 0, -1],
];

// A liquid face renders only against a non-opaque, different block, so
// adjacent same-liquid blocks merge into one volume and solid walls (well,
// shore) show their own faces instead of a liquid skin.
const LIQUID_KEY_OFF = LIQUID_OFF.map(([dx, dy, dz]) => dx * KEY_STRIDE_X + dy * KEY_STRIDE_Y + dz * KEY_STRIDE_Z);
function liquidFaceVisible(bk, id, d) {
  const n = getBlockByKey(bk + LIQUID_KEY_OFF[d]);
  if (n === id) return false;
  const info = BLOCK_INFO[n];
  if (!info) return true;
  return !info.opaque;
}
// Liquid rendering: every bound emits the coplanar pair — a FrontSide quad
// (ORDERS.LIQUID_OUTSIDE, always the outside color) plus a BackSide quad
// (ORDERS.LIQUID_INSIDE). Each viewpoint sees exactly one sheet per quad
// (backface culling). Both sheets write depth, so the nearest interface
// occludes block undersides and far walls instead of composing through in
// transparency — except at see-through solid boundaries, whose sheets
// are the depthless attenuated clear pair (ROLE_STYLE in textures.js),
// so a submerged window composites instead of being erased. One rule
// picks the back color (pocket also covers non-solid content neighbors):
// trapped air (airpocket.js: bubble, well, mixed liquid + solid cavity)
// reads the inside color, open air (surface, detached cubes) the outside.
// Chunks load within the dimension's render distance (RENDER_DIST overworld,
// TNT_RENDER_DIST in the infinite sky) but unload three rings later, so fog far
// stays inside the nearest evictable slab and border crossings never
// dispose a visible row before its replacement streams in. The rings clip
// to the finite world, so the extra margin costs no extra chunks.
export const UNLOAD_MARGIN = 3;
// A chunk past the loose ring still renders while its slab sits inside the
// fogged range, so eviction additionally waits until it clears fog far.
const DISPOSE_MARGIN = 10;
// Terrain reference height for 3D chunk distances: chunks are ground slabs,
// so a high camera's distance to one is horizontal offset plus vertical drop
// below the eye. Column tops refine it per chunk; this floors the estimate.
const TERRAIN_REF_Y = 20;
const chunkMeshes = new Map(); // "cx_cz" -> Map<id, InstancedMesh>
function writeLiquidQuad(mesh, i, quad) {
  const [lx, ly, lz, d] = quad;
  const [rx, ry] = LIQUID_DIRS[d];
  const [ox, oy, oz] = LIQUID_OFF[d];
  dummy.position.set(lx + 0.5 + ox * 0.5, ly + 0.5 + oy * 0.5, lz + 0.5 + oz * 0.5);
  dummy.rotation.set(rx, ry, 0);
  dummy.scale.set(1, 1, 1);
  dummy.updateMatrix();
  mesh.setMatrixAt(i, dummy.matrix);
}
// Per-chunk rebuild counter for the optimistic chain proxy (`chainproxy.js`):
// bumped on every rebuild and every dispose, cleared with the rest on
// beginDispose, so transient overlay cells know exactly when their real mesh
// has taken over. Equality-checked only — double bumps are harmless.
const chunkVersions = new Map(); // "cx_cz" -> int
export function chunkVersion(ck) {
  return chunkVersions.get(ck);
}
function bumpVersion(ck) {
  chunkVersions.set(ck, (chunkVersions.get(ck) ?? 0) + 1);
}
// Rest groups for fog culling: ck -> { group, x0, x1, z0, z1, top }, where
// top is the highest non-region cell of the chunk. Region meshes stay
// scene-level under their own fade gate.
const chunkRest = new Map();
// Celestial pin set: chunk keys the streaming dispose must never evict
// (Moon + planet discs stay meshed across visits, so returns never pop).
// Seed-independent keys (chunk coords); cleared on every teardown.
const pinnedChunks = new Set();
export function pinChunks(keys) {
  for (const k of keys) pinnedChunks.add(k);
}
export function unpinAllChunks() {
  pinnedChunks.clear();
}
let cullVersion = 0; // bumped on every rebuild/dispose; the cull caches on it
// Reveal regions: per-region mesh groups + their current fade factor, plus
// material clones the region owns (it fades their opacity; an onFade hook can
// do bespoke work). Region meshes default hidden at build so no first frame
// can flash before the first fade.
const regionMeshes = new Map(); // region.key -> Set<InstancedMesh>
const regionFade = new Map(); // region.key -> 0..1
const regionMatCache = new Map(); // region.key -> Map<handle, material | material[]>
const matCache = new Map();
let sceneRef = null;

function getMats(id) {
  if (!matCache.has(id)) matCache.set(id, materialsFor(id));
  return matCache.get(id);
}

// A region mesh shows only while its region fade is up (undefined = no region).
function refreshVisible(mesh) {
  const rv = mesh.userData.regionVisible;
  mesh.visible = rv === undefined || rv;
}

function registerRegionMesh(region, mesh) {
  mesh.userData.regionKey = region.key;
  mesh.userData.regionVisible = (regionFade.get(region.key) ?? 0) > 0;
  let set = regionMeshes.get(region.key);
  if (!set) { set = new Set(); regionMeshes.set(region.key, set); }
  set.add(mesh);
  refreshVisible(mesh);
}

// Region-owned material clones, one set per (region, handle). Cloning lets a
// region fade its own materials without touching the shared ones still in use
// by the overworld (a moon glowstone must not fade a ground glowstone).
// Celestial regions additionally render fog-free: native rock already is, so
// player-placed blocks read at 20k exactly like the body they sit on.
function regionMaterials(region, handle, factory) {
  if (!region.revealMaterials) return factory();
  let owned = regionMatCache.get(region.key);
  if (!owned) { owned = new Map(); regionMatCache.set(region.key, owned); }
  let mats = owned.get(handle);
  if (!mats) {
    const clone = (m) => {
      const c = m.clone();
      c.userData.baseOpacity = m.opacity;
      c.userData.baseDepth = m.depthWrite;
      c.userData.baseTransparent = m.transparent;
      // Fog-free on far bodies (set before first render, so no recompile):
      // placed blocks stay vivid at any range like the native rock.
      if (region.celestial) c.fog = false;
      return c;
    };
    const src = factory();
    mats = Array.isArray(src) ? src.map(clone) : clone(src);
    owned.set(handle, mats);
    // A handle first created after the region settled stays consistent with
    // the current factor instead of flashing at full opacity; the steady-state
    // early-out in setRegionFade skips re-fading, so creation applies it once.
    const o = regionFade.get(region.key) ?? 0;
    if (Array.isArray(mats)) for (const m of mats) applyMatFade(m, o);
    else applyMatFade(mats, o);
  }
  return mats;
}

function applyMatFade(m, o) {
  m.opacity = m.userData.baseOpacity * o;
  m.transparent = o < 0.99 ? true : m.userData.baseTransparent;
  m.depthWrite = o >= 0.99 ? m.userData.baseDepth : false;
}

function ctxFor(region) {
  return {
    mats: (id) => regionMaterials(region, "b:" + id, () => getMats(id)),
    glowMats: (v) => regionMaterials(region, "g:" + v, () => (isPadGhostVariant(v) ? ghoststoneMats(v) : glowstoneMats(v))),
    liquidMat: (id, role) =>
      regionMaterials(region, "l:" + id + ":" + role, () => liquidSurfaceMat(id, role)),
  };
}

// setRegionFade(key, o, skyColor): toggle the region's mesh group, fade every
// owned material's opacity toward o (so anything in the region — rock, placed
// blocks, glowstone, liquids — reveals smoothly, no micro-pop), then let the
// region's onFade override specifics (the Moon rock tints sky→texture).
const lastSkyByRegion = new Map(); // key -> packed sky color of the last fade
export function setRegionFade(key, o, skyColor) {
  o = Math.max(0, Math.min(1, o));
  const prev = regionFade.get(key);
  regionFade.set(key, o);
  const region = regionByKey(key);
  // Steady state (the common case on the Moon: o pinned at 0 or 1): skip the
  // mesh loop and the generic material fade. The bespoke onFade still runs on
  // first settle so sky-tinted materials track the background; late-created
  // handles fade at creation (regionMaterials), so skipping never leaves one
  // stale. A repeat with identical factor AND sky color is a pure no-op.
  if (prev === o) {
    const packed = (skyColor.r * 255) << 16 | (skyColor.g * 255) << 8 | (skyColor.b * 255);
    if (region && region.onFade && lastSkyByRegion.get(key) !== packed) {
      lastSkyByRegion.set(key, packed);
      region.onFade(o, skyColor, ctxFor(region));
    }
    return;
  }
  // Reaction shells breathe through the pulse tick, composed with this fade
  // — so the generic fade below skips them: one opacity, one writer.
  syncShellFade(key, o);
  const set = regionMeshes.get(key);
  if (set) for (const mesh of set) { mesh.userData.regionVisible = o > 0; refreshVisible(mesh); }
  const owned = regionMatCache.get(key);
  if (owned) {
    for (const mats of owned.values()) {
      if (Array.isArray(mats)) for (const m of mats) { if (!m.userData.shellPulse) applyMatFade(m, o); }
      else if (!mats.userData.shellPulse) applyMatFade(mats, o);
    }
  }
  if (region && region.onFade) {
    region.onFade(o, skyColor, ctxFor(region));
    lastSkyByRegion.set(key, ((skyColor.r * 255) << 16) | ((skyColor.g * 255) << 8) | (skyColor.b * 255));
  }
}

// Eye-medium fog flip: set the fog flag on a region's liquid clones in
// place (recompile once per fog variant, then cached), so the eye-medium
// driver in main.js can swap the moon-water sheets between fixed exterior
// (fog-free in air) and classic interior (fogged while submerged).
export function setRegionLiquidFog(regionKey, liquidId, on) {
  const owned = regionMatCache.get(regionKey);
  if (!owned) return;
  const prefix = "l:" + liquidId + ":";
  for (const [handle, mats] of owned) {
    if (!handle.startsWith(prefix)) continue;
    const list = Array.isArray(mats) ? mats : [mats];
    for (const m of list) if (m.fog !== on) { m.fog = on; m.needsUpdate = true; }
  }
}

// Split an instance/quad list by region membership: `rest` stays with the
// shared, always-visible materials; each group becomes a region mesh. Also
// tracks the rest interval (lowest..highest rest cell), which bounds the
// chunk's rest-group cull box (the walk skips the per-cell test, so this
// single pass is the only one). The bottom matters as much as the top:
// infinite dimensions hold geometry at any y, so a floor-based box would
// cull everything around a below-zero eye.
function partitionRegion(id, list) {
  const groups = new Map();
  const rest = [];
  let restTop = -1, restBottom = Infinity;
  for (const c of list) {
    const r = regionOf(id, c[0], c[1], c[2]);
    if (!r) {
      rest.push(c);
      if (c[1] > restTop) restTop = c[1];
      if (c[1] < restBottom) restBottom = c[1];
      continue;
    }
    let g = groups.get(r.key);
    if (!g) { g = { region: r, list: [] }; groups.set(r.key, g); }
    g.list.push(c);
  }
  if (restBottom === Infinity) restBottom = restTop + 1; // empty rest: old behavior
  return { rest, groups, restTop, restBottom };
}

export function initRenderer(scene) {
  sceneRef = scene;
}

// Hoisted neighbor offsets: isExposed runs per occupied cell, so sharing one
// table avoids allocating neighbor arrays on every call.
// Y faces first: surface cells (the majority of meshed blocks) expose upward
// and return on the first test; interior cells pay all six either way.
const EXPOSE_DIRS = [[0, 1, 0], [0, -1, 0], [1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1]];
// Key-arithmetic twin of EXPOSE_DIRS: neighbor key = center key + offset,
// no re-encoding. Same order (Y faces first), same exposure rule.
const EXPOSE_OFF = EXPOSE_DIRS.map(([dx, dy, dz]) => dx * KEY_STRIDE_X + dy * KEY_STRIDE_Y + dz * KEY_STRIDE_Z);

// Static bounds for chunk meshes: every instance sits inside its chunk
// column, so one conservative sphere replaces per-mesh computation at build
// time. Three culls against it directly; staying conservative keeps culling
// exact (never hides visible geometry). The sphere spans the true instance
// interval [bottom, top + 1] — a floor-based sphere culled everything below
// zero in unbounded dimensions, hiding the whole sky when looking down.
function stampStatic(mesh, x0, x1, z0, z1, top, bottom, pad = 0) {
  const bot = bottom === Infinity ? 0 : bottom;
  const cx = (x0 + x1 + 1) / 2, cy = (top + 1 + bot) / 2, cz = (z0 + z1 + 1) / 2;
  const r = 0.5 * Math.sqrt((x1 - x0 + 1) ** 2 + (top + 1 - bot) ** 2 + (z1 - z0 + 1) ** 2) + 0.01 + pad;
  mesh.boundingSphere = new THREE.Sphere(new THREE.Vector3(cx, cy, cz), r);
  mesh.matrixAutoUpdate = false;
}

function isExposedByKey(ck) {
  for (let i = 0; i < EXPOSE_OFF.length; i++) {
    const n = getBlockByKey(ck + EXPOSE_OFF[i]);
    if (n === AIR) return true;
    const info = BLOCK_INFO[n];
    if (!info || !info.opaque) return true;
  }
  return false;
}

export function disposeAll() {
  beginDispose();
  while (disposeSome(Infinity)) { /* drain inline: same end state, one block */ }
}

// Sliced teardown for transitions: a full ring disposed at once reads as its
// own freeze, so the traveler snapshots once and disposes ~80 chunks per
// frame behind the overlay. The build queue clears only with the last slice:
// streamChunks prunes on chunkMeshes.has, so keys for half-torn chunks must
// never drain in between. disposeAll() above keeps its all-at-once behavior
// for existing callers; end state is identical either way.
let disposeKeys = null;
export function beginDispose() {
  unpinAllChunks(); // teardown drops every world: pins never leak across dims
  disposeKeys = [...new Set([...chunkMeshes.keys(), ...chunkRest.keys()])];
  // Fast non-mesh state clears up front: nothing reads mid-teardown (sim
  // frozen, streaming gated), and every cache below repopulates on build.
  cullVersion++;
  chunkVersions.clear();
  pendingBuild.clear(); // sliced walks belong to the old world, like meshes
  pendingInvalid.clear();
  celestialPending.clear(); // queued body chunks belong to the old world
  suspendedBuilt.clear(); // geometry-only chunks are gone; nothing to re-tint
  topMaxCache.clear();
  regionMeshes.clear();
  for (const owned of regionMatCache.values()) {
    for (const mats of owned.values()) {
      if (Array.isArray(mats)) for (const m of mats) m.dispose();
      else mats.dispose();
    }
  }
  regionMatCache.clear();
  untrackShellMaterials(); // region-owned shell clones died with the cache
  for (const f of fading) for (const c of f.clones) c.m.dispose();
  fading.length = 0;
  fadingCks.clear();
  for (const e of veiled.values()) for (const it of e.items) for (const c of it.clones) c.m.dispose();
  veiled.clear();
  lastVeil.clear();
}
// Disposes up to `count` snapshotted chunks; returns true while work remains.
export function disposeSome(count) {
  if (!disposeKeys) return false;
  let n = 0;
  while (disposeKeys.length && n < count) {
    const ck = disposeKeys.pop();
    n++;
    lastRebuildAt.delete(ck);
    lastRebuildCost.delete(ck);
    clearPending(ck);
    const meshes = chunkMeshes.get(ck);
    if (meshes) {
      for (const m of meshes.values()) { sceneRef.remove(m); m.dispose(); }
      chunkMeshes.delete(ck);
    }
    const rest = chunkRest.get(ck);
    if (rest) { sceneRef.remove(rest.group); chunkRest.delete(ck); }
  }
  if (!disposeKeys.length) {
    disposeKeys = null;
    chunkQueue.length = 0;
    return false;
  }
  return true;
}

function disposeChunk(ck) {
  topMaxCache.delete(ck);
  lastRebuildAt.delete(ck);
  lastRebuildCost.delete(ck);
  clearPending(ck);
  bumpVersion(ck); // an evicted chunk drops the real mesh: proxies follow it
  // A chunk rebuilt or evicted mid-fade drops its fade entries: the clones
  // die with the meshes, steady state never holds one.
  for (let i = fading.length - 1; i >= 0; i--) {
    if (fading[i].ck !== ck) continue;
    for (const c of fading[i].clones) c.m.dispose();
    fading.splice(i, 1);
  }
  if (!fading.some((e) => e.ck === ck)) fadingCks.delete(ck);
  releaseVeil(ck, false); // meshes die below; free the veil clones too
  // Dropping the rest group removes its whole subtree at once; per-mesh
  // dispose below still frees the instance buffers.
  const rest = chunkRest.get(ck);
  if (rest) { sceneRef.remove(rest.group); chunkRest.delete(ck); }
  cullVersion++;
  const meshes = chunkMeshes.get(ck);
  if (!meshes) return;
  for (const m of meshes.values()) {
    // Region meshes are scene-level; rest meshes leave with their group.
    if (m.userData.regionKey) sceneRef.remove(m);
    m.dispose();
    const rk = m.userData.regionKey;
    if (rk) { const set = regionMeshes.get(rk); if (set) { set.delete(m); if (!set.size) regionMeshes.delete(rk); } }
  }
  chunkMeshes.delete(ck);
}

// Queue purge without disposal: the LOD uses this for wiped bodies, whose
// meshes the blast drain already left final (filtered in place or rebuilt
// from carved voxels — only the band voxels are gone). Disposing here would
// also tear out live voxels sharing the column-wide chunk key (e.g. clouds
// under a wiped moon) with no requeue while standing still.
export function purgeChunkQueues(ck) {
  const qi = chunkQueue.indexOf(ck);
  if (qi >= 0) chunkQueue.splice(qi, 1);
  pendingRefresh.delete(ck);
  pendingPineRefresh.delete(ck);
  clearPending(ck);
  celestialPending.delete(ck);
}

// LOD eviction: drop one chunk's meshes and purge it from every build queue
// so the budgeted drains never rebuild it behind the LOD's back. Voxels are
// untouched (the store owns them) — remeshing later rebuilds from the same
// voxels. Explicit disposal only; the streaming prune never calls this.
export function dropChunkMesh(ck) {
  disposeChunk(ck);
  purgeChunkQueues(ck);
}

// Frontier dispose for blast wipes: a fully-emptied chunk drops its meshes
// at the carve frontier (cheap: nothing left to bake or upload) instead of
// waiting for the budgeted rebuild, so the void reads instantly while the
// rebuild drain keeps 60 fps. Mirrors rebuildChunk's empty path exactly
// (dispose + empty registration + version bumps); callers probe emptiness
// first via store.chunkHasVoxels — never call on a chunk holding voxels.
// Queues need no purge: wiped chunks are built, and every build/refresh
// queue skips built keys.
export function clearChunkMeshes(cx, cz) {
  const ck = cx + "_" + cz;
  topMaxCache.delete(ck);
  disposeChunk(ck);
  bumpVersion(ck);
  chunkMeshes.set(ck, new Map());
}

// Rotation signatures of the liquid face dirs: instance matrices are composed
// through the same Object3D path as writeLiquidQuad, so the 9 rotation floats
// match exactly — no Euler math, no epsilon.
let liquidSigs = null;
function liquidDirOf(a, o) {
  if (!liquidSigs) {
    liquidSigs = LIQUID_DIRS.map(([rx, ry]) => {
      const m = new THREE.Matrix4().compose(
        new THREE.Vector3(),
        new THREE.Quaternion().setFromEuler(new THREE.Euler(rx, ry, 0)),
        new THREE.Vector3(1, 1, 1));
      const e = m.elements;
      return [e[0], e[1], e[2], e[4], e[5], e[6], e[8], e[9], e[10]];
    });
  }
  for (let d = 0; d < 6; d++) {
    const s = liquidSigs[d];
    if (a[o] === s[0] && a[o + 1] === s[1] && a[o + 2] === s[2] &&
        a[o + 4] === s[3] && a[o + 5] === s[4] && a[o + 6] === s[5] &&
        a[o + 8] === s[6] && a[o + 9] === s[7] && a[o + 10] === s[8]) return d;
  }
  return -1;
}

// Instance cells of one mesh, recovered from translation (every mesh kind
// writes cell+0.5 translations; liquid quads add the face offset, unwound
// through the rotation signature above). Null on unknown layout.
function readInstanceCells(mesh) {
  const a = mesh.instanceMatrix.array;
  const n = mesh.count;
  const liquid = mesh.geometry === liquidGeo;
  const cells = new Array(n);
  for (let i = 0; i < n; i++) {
    const o = i * 16;
    if (liquid) {
      const d = liquidDirOf(a, o);
      if (d < 0) return null;
      cells[i] = [
        Math.round(a[o + 12] - 0.5 - LIQUID_OFF[d][0] * 0.5),
        Math.round(a[o + 13] - 0.5 - LIQUID_OFF[d][1] * 0.5),
        Math.round(a[o + 14] - 0.5 - LIQUID_OFF[d][2] * 0.5),
      ];
    } else {
      cells[i] = [Math.round(a[o + 12] - 0.5), Math.round(a[o + 13] - 0.5), Math.round(a[o + 14] - 0.5)];
    }
  }
  return cells;
}

// In-place compaction to the kept indices (instance buffer + tint buffer).
function compactInstances(mesh, keep) {
  const a = mesh.instanceMatrix.array;
  const c = mesh.instanceColor ? mesh.instanceColor.array : null;
  for (let j = 0; j < keep.length; j++) {
    const s = keep[j] * 16, t = j * 16;
    if (s !== t) for (let k = 0; k < 16; k++) a[t + k] = a[s + k];
    if (c) {
      const ss = keep[j] * 3, tt = j * 3;
      if (ss !== tt) { c[tt] = c[ss]; c[tt + 1] = c[ss + 1]; c[tt + 2] = c[ss + 2]; }
    }
  }
  mesh.count = keep.length;
  mesh.instanceMatrix.needsUpdate = true;
  if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
}

// Celestial wipe filtering: remove a wipe ball's cells from a chunk's meshes
// in place, so the void reads the frame the carve frontier passes instead of
// waiting for a budgeted rebuild — with none of a rebuild's cost (no voxel
// walk, no halo bake, no re-allocation, one buffer upload per touched mesh).
// Exactness follows ultravol.selectBallInstances: sky-isolated balls never
// newly expose a kept face, pocket or tint; near-surface survivors fall back
// to a full rebuild (returns false, nothing mutated). Mid-fade chunks also
// fall back (their clones share the geometry under a material ramp).
// Only wipe drains call this, and only for celestial (ball) jobs — box
// wipes carve adjacent survivors and need real rebuilds.
export function filterChunkBall(cx, cz, ball) {
  const ck = cx + "_" + cz;
  dropPending(ck); // in-place compaction supersedes any walked state
  if (fadingCks.has(ck)) return false;
  const meshes = chunkMeshes.get(ck);
  if (!meshes) return true; // nothing rendered: already void
  const parts = [];
  let exact = true;
  for (const mesh of meshes.values()) {
    const cells = readInstanceCells(mesh);
    if (!cells) return false; // unknown matrix layout: rebuild instead
    const sel = selectBallInstances(cells, ball);
    if (!sel.exact) exact = false;
    parts.push({ mesh, keep: sel.keep, removed: cells.length - sel.keep.length });
  }
  if (!exact) return false;
  let keptTotal = 0, removedTotal = 0;
  for (const p of parts) { keptTotal += p.keep.length; removedTotal += p.removed; }
  if (removedTotal === 0) return true; // nothing inside the ball: already correct
  if (keptTotal === 0) {
    clearChunkMeshes(cx, cz);
    return true;
  }
  topMaxCache.delete(ck); // the top may have dropped with the wiped cells
  for (const p of parts) {
    if (!p.removed) continue;
    compactInstances(p.mesh, p.keep);
  }
  return true;
}

// Time-sliced rebuilds: walk frame N, build frame N+1. A single dense
// rebuild costs 10-15 ms (walk 4-8 + build 6-9) — past any per-drain
// budget, since one started rebuild always runs to completion. Splitting
// bounds each frame's share: the walk only reads voxels (cheap to repeat),
// the build allocates meshes and uploads buffers. Only chunks whose walk
// alone exceeds SLICE_WALK_MS (or whose last full rebuild exceeded
// SLICE_TOTAL_MS) split; everything else builds synchronously the same
// frame, so cheap edits never gain latency.
const pendingBuild = new Map(); // ck -> walk record awaiting its build frame
const pendingInvalid = new Map(); // ck -> consecutive invalidation count (starvation guard)
const PENDING_INVALID_MAX = 5; // re-walk at most this often before one sync rebuild
// A requeue supersedes a sliced walk whose voxels may have changed: drop the
// pending record so the next drain re-walks from live voxels. Counted —
// after PENDING_INVALID_MAX consecutive drops the drain builds synchronously
// once instead of re-walking forever (unbuilt chunks under continuous
// writes would otherwise never converge).
function dropPending(ck) {
  if (pendingBuild.delete(ck)) pendingInvalid.set(ck, (pendingInvalid.get(ck) || 0) + 1);
}
// Teardown / supersede paths: forget in-flight slices without counting them
// as churn (the chunk is gone, rebuilt synchronously, or fully requeued).
function clearPending(ck) {
  pendingBuild.delete(ck);
  pendingInvalid.delete(ck);
}
const SLICE_WALK_MS = 3; // walk longer than this defers the build one frame
const SLICE_TOTAL_MS = 6; // known-expensive chunks always split
function sliceThresholds() {
  const s = frameBudgetScale();
  return [SLICE_WALK_MS * s, SLICE_TOTAL_MS * s];
}
// Voxel fingerprint over the chunk: occupancy count + column tops. Compared
// between walk and build; any add/remove/reshape re-walks instead of
// building stale lists. Same-count replaces slip through — but those always
// requeue the chunk (all gameplay writers notify), which drops the pending
// record first, so the fingerprint is only a second net.
function fingerprintChunk(x0, x1, z0, z1) {
  let n = 0, t = 0;
  const occMap = colOcc[dim], topsMap = colTops[dim];
  for (let x = x0; x <= x1; x++) for (let z = z0; z <= z1; z++) {
    const ci = colTopIdx(x, z);
    const o = occMap.get(ci);
    if (o) n += o.size;
    t += topsMap.get(ci) ?? 0;
  }
  return { n, t };
}
function shouldSlice(ck, walkMs) {
  const [sw, st] = sliceThresholds();
  if (walkMs > sw) return true;
  const est = lastRebuildCost.get(ck);
  return est !== undefined && est > st;
}
// Walk phase of a rebuild: ensure voxels, walk columns, bake halo tints.
// Returns a build record, or null when the chunk is empty (registered
// inline — nothing to defer). Never touches live meshes: the old mesh stays
// visible until finishChunkBuild swaps it, so a deferred build never opens
// a hole.
function walkChunk(cx, cz, deadline = Infinity, prev = null) {
  const ck = cx + "_" + cz;
  // A completed record never resumes (the drain finishes those directly);
  // treat it as a fresh walk rather than misreading its missing cursor.
  if (prev && prev.done) prev = null;
  const tSeg0 = performance.now();
  // Resume a sliced walk: keep the accumulated lists and continue at the
  // saved column. Only fresh walks ensure voxels (resume would requeue the
  // rim pointlessly — generation already happened) — and a resumed walk is
  // always fresh by construction, since any touch drops its record first.
  let x0, x1, z0, z1;
  let perId, variantCells, flowers, glows, liquids, liquidsIn, liquidsPocket, liquidsClearOut, liquidsClearIn;
  let chunkTop, chunkBottom;
  let walkMsPrev = 0, startCol = 0;
  const occMap = colOcc[dim], transpMap = colTransp[dim];
  if (prev) {
    ({ x0, x1, z0, z1, perId, variantCells, flowers, glows, liquids, liquidsIn, liquidsPocket, liquidsClearOut, liquidsClearIn, chunkTop, chunkBottom, walkMs: walkMsPrev } = prev);
    startCol = prev.nextCol;
    topMaxCache.delete(ck);
  } else {
    // Streaming dims (Nether sea): neighbours must exist before border faces
    // are read, else a liquid-liquid boundary emits a seam against default AIR
    // and the already-built neighbour is never revisited. Ensuring the 3x3
    // keeps this build exact; only neighbours adjacent to freshly generated
    // voxels refresh (surgical: rebuilding anything else replays an identical
    // mesh at full cost while holes wait).
    const fresh = ensureChunkArea(cx, cz, 1);
    if (fresh.length) {
      for (const fk of fresh) topMaxCache.delete(fk);
      const rim = rimRefreshKeys(fresh, ck, (k) => chunkMeshes.has(k));
      for (const nk of rim) topMaxCache.delete(nk);
      if (rim.length) queueRefreshKeys(rim);
    }
    topMaxCache.delete(ck);
    const B = clipBound();
    x0 = Math.max(cx * CHUNK, -B);
    x1 = Math.min(cx * CHUNK + CHUNK - 1, B);
    z0 = Math.max(cz * CHUNK, -B);
    z1 = Math.min(cz * CHUNK + CHUNK - 1, B);
    perId = new Map();
    variantCells = new Map(); // variant key -> marked cells
    flowers = [];
    glows = [];
    liquids = new Map();
    liquidsIn = new Map();
    liquidsPocket = new Map();
    liquidsClearOut = new Map();
    liquidsClearIn = new Map();
    chunkTop = -1; chunkBottom = Infinity;
  }
  const liquidMaps = [liquids, liquidsIn, liquidsPocket, liquidsClearOut, liquidsClearIn];
  const pocketCache = createPocketCache();
  const pushQuad = (map, id, quad) => {
    let arr = map.get(id);
    if (!arr) { arr = []; map.set(id, arr); }
    arr.push(quad);
  };
  // Column tops for this build: chunkTop/chunkBottom bound every mesh
  // sphere; restTop (highest rest cell, folded up from each partition
  // below) drives the fog-cull box of the rest group.
  // Linear column order, resumable: the drain caps each visit by the clock
  // and resumes at nextCol on the next one, so no single frame pays a whole
  // dense walk.
  const nx = x1 - x0 + 1, nz = z1 - z0 + 1;
  const nCols = nx * nz;
  for (let li = startCol; li < nCols; li++) {
    // At least one column per call: the drain loop always terminates (by
    // deadline or by completion), so a sliced walk can never spin in place.
    if (li !== startCol && (li & 3) === 0 && performance.now() > deadline) {
      return { ck, wx: cx, wz: cz, x0, x1, z0, z1, perId, variantCells, flowers, glows, liquids, liquidsIn, liquidsPocket, liquidsClearOut, liquidsClearIn, chunkTop, chunkBottom, walkMs: walkMsPrev + (performance.now() - tSeg0), done: false, nextCol: li };
    }
    const x = x0 + ((li / nz) | 0), z = z0 + (li % nz);
      // Sparse column walk: only occupied cells are visited (ascending, as
      // before), so tall builds cost by blocks instead of height.
      const ci = colTopIdx(x, z);
      const occ = occMap.get(ci);
      if (!occ) continue;
      // Buried fast path: neighbor occupancy for this column, read once.
      // A cell whose six neighbors are all occupied and opaque draws
      // nothing (exposure needs an air or transparent neighbor) — skipping
      // it is exact, and interior cells are the large majority in relief.
      const t = transpMap.get(ci);
      // Neighbor column sets by index offset (COL_STRIDE_X / ±1) instead of
      // re-encoding colTopIdx four times per column.
      const oxN = occMap.get(ci + COL_STRIDE_X), txN = transpMap.get(ci + COL_STRIDE_X);
      const oxP = occMap.get(ci - COL_STRIDE_X), txP = transpMap.get(ci - COL_STRIDE_X);
      const ozN = occMap.get(ci + 1), tzN = transpMap.get(ci + 1);
      const ozP = occMap.get(ci - 1), tzP = transpMap.get(ci - 1);
      // Unsorted walk: instance order inside a mesh has no visual effect, so
      // the per-column sort was pure rebuild cost (tall Moon columns worst).
      for (const y of occ) {
        if (occ.has(y + 1) && !(t && t.has(y + 1)) &&
            occ.has(y - 1) && !(t && t.has(y - 1)) &&
            oxN && oxN.has(y) && !(txN && txN.has(y)) &&
            oxP && oxP.has(y) && !(txP && txP.has(y)) &&
            ozN && ozN.has(y) && !(tzN && tzN.has(y)) &&
            ozP && ozP.has(y) && !(tzP && tzP.has(y))) continue;
        // One key per cell: self + six exposure reads share it by offset
        // instead of re-encoding x/y/z seven times.
        const bk = key(x, y, z);
        const id = getBlockByKey(bk);
        if (!BLOCK_INFO[id]) continue;
        if (y > chunkTop) chunkTop = y;
        if (y < chunkBottom) chunkBottom = y;
        if (id === FLOWER) { flowers.push([x, y, z]); continue; }
        if (id === GLOWSTONE) {
          if (isExposedByKey(bk)) glows.push([x, y, z]);
          continue;
        }
        if (isLiquid(id)) {
          for (let d = 0; d < LIQUID_DIRS.length; d++) {
            const [dx, dy, dz] = LIQUID_OFF[d];
            if (!liquidFaceVisible(bk, id, d)) continue;
            // Static pair: the front reads the outside color; only the
            // back of trapped air reads the pocket look (airpocket.js —
            // inside color, except lava which reuses the surface motif).
            // Content neighbors reroute the pair by capability, never by
            // id (BLOCK_INFO flags, the one registry): a see-through
            // solid neighbor (solid but non-opaque — glass today, any
            // future transparent solid tomorrow) takes the depthless
            // attenuated clear pair, so the window composites instead of
            // depth-erasing; a non-solid non-liquid content neighbor
            // (flowers today, future plants) reads as a pocket alongside
            // trapped air. Air has no BLOCK_INFO entry (pocket flood
            // only); liquids are excluded from the content rule.
            const quad = [x, y, z, d];
            const nb = getBlockByKey(bk + LIQUID_KEY_OFF[d]);
            const nbInfo = BLOCK_INFO[nb];
            if (nbInfo && nbInfo.solid && !nbInfo.opaque) {
              pushQuad(liquidsClearOut, id, quad);
              pushQuad(liquidsClearIn, id, quad);
            } else {
              pushQuad(liquids, id, quad);
              if ((nbInfo && !nbInfo.solid && !nbInfo.opaque && !isLiquid(nb)) || isPocketAir(x + dx, y + dy, z + dz, pocketCache)) {
                pushQuad(liquidsPocket, id, quad);
              } else {
                pushQuad(liquidsIn, id, quad);
              }
            }
          }
          continue;
        }
        if (!isExposedByKey(bk)) continue;
        // Settled reaction variants (wet soil): drawn in their own look,
        // never in the block's plain bucket. Only marked cells pay the
        // lookup; everything else keeps the old path bit-for-bit.
        if (VARIANT_BLOCKS.has(id)) {
          const v = variantAt(x, y, z);
          if (v) {
            let arr = variantCells.get(v);
            if (!arr) { arr = []; variantCells.set(v, arr); }
            arr.push([x, y, z]);
            continue;
          }
        }
        let arr = perId.get(id);
        if (!arr) { arr = []; perId.set(id, arr); }
        arr.push([x, y, z]);
      }
  }
  if (!perId.size && !variantCells.size && !flowers.length && !glows.length && !liquidMaps.some((m) => m.size)) {
    // Keep empty chunks registered as built so deferred edits can remesh them.
    // Disposed here, not deferred: there is no build to split, and the old
    // meshes must go now so the empty registration is exact.
    disposeChunk(ck);
    bumpVersion(ck);
    chunkMeshes.set(ck, new Map());
    const nowE = performance.now();
    const totalMs = walkMsPrev + (nowE - tSeg0);
    lastRebuildAt.set(ck, nowE);
    lastRebuildCost.set(ck, totalMs);
    return null;
  }
  const tintMap = (perId.size || variantCells.size) ? bakeHaloTint(dim, x0, x1, z0, z1, chunkBottom, chunkTop) : null;
  // Halo suspended (still-hold bridge stroke): this chunk built geometry-only
  // and needs a tint pass on release. Tracked only when a bake would have run.
  if ((perId.size || variantCells.size) && isHaloSuspended()) suspendedBuilt.add(ck);
  const fp = fingerprintChunk(x0, x1, z0, z1);
  const walkMs = walkMsPrev + (performance.now() - tSeg0);
  return { ck, wx: cx, wz: cz, x0, x1, z0, z1, perId, variantCells, flowers, glows, liquids, liquidsIn, liquidsPocket, liquidsClearOut, liquidsClearIn, chunkTop, chunkBottom, tintMap, fpN: fp.n, fpT: fp.t, suspended: isHaloSuspended(), walkMs, done: true };
}
// Build phase of a rebuild: dispose the old meshes, write instance buffers,
// register the new meshes. Runs the frame after a long walk (time-sliced)
// or immediately for cheap chunks. Re-walks inline if voxels or halo state
// changed meanwhile, so a deferred build never lands stale data.
function finishChunkBuild(rec, fade) {
  const fp = fingerprintChunk(rec.x0, rec.x1, rec.z0, rec.z1);
  let r = rec;
  if (fp.n !== rec.fpN || fp.t !== rec.fpT || rec.suspended !== isHaloSuspended()) {
    const fresh = walkChunk(rec.wx, rec.wz);
    if (!fresh) return; // went empty meanwhile (walkChunk registered it)
    r = fresh;
  }
  const tBuild0 = performance.now();
  const { ck } = r;
  disposeChunk(ck);
  bumpVersion(ck); // the fresh mesh covers every proxied cell of this chunk
  const { wx: cx, wz: cz, x0, x1, z0, z1, chunkTop, chunkBottom, perId, variantCells, flowers, glows, liquids, liquidsIn, liquidsPocket, liquidsClearOut, liquidsClearIn, tintMap } = r;
  let restTop = -1, restBottom = Infinity;
  const meshes = new Map();
  // Non-region meshes share one static group per chunk so the whole ground
  // content culls as a unit when it sits past the fog (the Moon case).
  // Region meshes stay scene-level under their own fade gate.
  const restGroup = new THREE.Group();
  restGroup.matrixAutoUpdate = false;
  // Baked halo scratch: one color, reused for every tinted instance (chunk
  // builds are budgeted, so no per-instance allocation here).
  const tintScratch = new THREE.Color();
  const buildBoxes = (list, mats, tintMap, geo = boxGeo, pad = 0) => {
    const mesh = new THREE.InstancedMesh(geo, mats, list.length);
    // Presence scan first: buckets no halo source reaches skip per-instance
    // color writes AND the color buffer entirely (uncolored instances read
    // white, matching the old explicit white writes exactly). Tinted buckets
    // pay one fused matrix + color pass instead of two full passes.
    let tinted = false;
    if (tintMap && tintMap.size) {
      for (let i = 0; i < list.length; i++) {
        const c = list[i];
        if (tintMap.has(key(c[0], c[1], c[2]))) { tinted = true; break; }
      }
    }
    // Translation-only instances: write the column-major matrix directly
    // instead of composing through the shared dummy Object3D.
    const a = mesh.instanceMatrix.array;
    for (let i = 0; i < list.length; i++) {
      const o = i * 16;
      a[o] = 1; a[o + 1] = 0; a[o + 2] = 0; a[o + 3] = 0;
      a[o + 4] = 0; a[o + 5] = 1; a[o + 6] = 0; a[o + 7] = 0;
      a[o + 8] = 0; a[o + 9] = 0; a[o + 10] = 1; a[o + 11] = 0;
      a[o + 12] = list[i][0] + 0.5; a[o + 13] = list[i][1] + 0.5; a[o + 14] = list[i][2] + 0.5; a[o + 15] = 1;
    }
    mesh.instanceMatrix.needsUpdate = true;
    // Baked halo: untinted instances read white (no-op multiply), so the
    // color buffer only exists on meshes a source actually reaches. Shared
    // materials stay shared — three keys programs per object state, not per
    // material, so tinted and untinted chunks coexist on one material.
    if (tintMap && tintMap.size) {
      for (let i = 0; i < list.length; i++) {
        const t = tintMap.get(key(list[i][0], list[i][1], list[i][2]));
        if (t) mesh.setColorAt(i, tintScratch.setRGB(t[0], t[1], t[2]));
        else mesh.setColorAt(i, tintScratch.setRGB(1, 1, 1));
      }
    }
    mesh.instanceMatrix.needsUpdate = true;
    // Shared materials stay shared — three keys programs per object state,
    // not per material, so tinted and untinted chunks coexist on one
    // material. Integer store keys on both sides: the old "x,y,z" concat
    // allocated a string per instance per rebuild (hundreds of KB of
    // garbage on big relief chunks).
    if (tinted) mesh.instanceColor.needsUpdate = true;
    stampStatic(mesh, x0, x1, z0, z1, chunkTop, chunkBottom, pad);
    return mesh;
  };
  // One halo map per chunk build: sources are read R past the chunk in every
  // axis, so border cells pick up their neighbor chunk's sources too. Skipped
  // when the chunk holds no tintable blocks (glowstone-only chunks).
  for (const [id, list] of perId) {
    // See-through solids (solid but non-opaque, by capability) ride the
    // CLEAR band after the liquids, matching their liquid-boundary pair.
    const clearSolid = BLOCK_INFO[id].solid && !BLOCK_INFO[id].opaque;
    const { rest, groups, restTop: rt, restBottom: rb } = partitionRegion(id, list);
    if (rt > restTop) restTop = rt;
    if (rb < restBottom) restBottom = rb;
    if (rest.length) {
      const mesh = buildBoxes(rest, getMats(id), tintMap);
      // Clear solids draw after liquids; at liquid boundaries the
      // depthless attenuated clear sheets let them composite over the
      // tint instead of being erased by the surface depth.
      if (clearSolid) mesh.renderOrder = ORDERS.CLEAR;
      restGroup.add(mesh);
      meshes.set(id, mesh);
    }
    for (const g of groups.values()) {
      const mesh = buildBoxes(g.list, regionMaterials(g.region, "b:" + id, () => getMats(id)), tintMap);
      if (clearSolid) mesh.renderOrder = ORDERS.CLEAR;
      registerRegionMesh(g.region, mesh);
      sceneRef.add(mesh);
      meshes.set(g.region.key + ":" + id, mesh);
    }
  }
  // Settled reaction variants (wet soil): one box mesh per variant in its
  // own look, plus one translucent shell mesh wrapping the same cells (the
  // shell breathes on sim time via pulseReactionShells).
  for (const [variant, list] of variantCells) {
    const { rest, groups, restTop: rt, restBottom: rb } = partitionRegion(DIRT, list);
    if (rt > restTop) restTop = rt;
    if (rb < restBottom) restBottom = rb;
    const shellMats = (r) => r
      ? trackShellMaterial(regionMaterials(r, "v:" + variant + ":shell", () => shellMaterial(variant)), variant, r.key)
      : shellMaterial(variant);
    const buildPair = (cells, region) => [
      buildBoxes(cells,
        region ? regionMaterials(region, "v:" + variant, () => variantMaterials(variant)) : variantMaterials(variant),
        tintMap),
      buildBoxes(cells, shellMats(region), null, shellGeometry(), SHELL_PAD),
    ];
    if (rest.length) {
      const [box, shell] = buildPair(rest, null);
      restGroup.add(box);
      restGroup.add(shell);
      meshes.set("variant_" + variant, box);
      meshes.set("variant_" + variant + "_shell", shell);
    }
    for (const g of groups.values()) {
      const [box, shell] = buildPair(g.list, g.region);
      for (const mesh of [box, shell]) {
        registerRegionMesh(g.region, mesh);
        sceneRef.add(mesh);
      }
      meshes.set("variant_" + g.region.key + "_" + variant, box);
      meshes.set("variant_" + g.region.key + "_" + variant + "_shell", shell);
    }
  }
  if (flowers.length) {
    const perVariant = FLOWER_GEOS.map(() => []);
    for (const [fx, fy, fz] of flowers) perVariant[flowerVariantAt(fx, fy, fz)].push([fx, fy, fz]);
    const buildFlowers = (list, geo, mats) => {
      const mesh = new THREE.InstancedMesh(geo, mats, list.length);
      for (let i = 0; i < list.length; i++) {
        const [fx, fy, fz] = list[i];
        dummy.position.set(fx + 0.5, fy + 0.5, fz + 0.5);
        dummy.rotation.set(0, flowerAngleAt(fx, fy, fz), 0);
        dummy.scale.set(1, 1, 1);
        dummy.updateMatrix();
        mesh.setMatrixAt(i, dummy.matrix);
      }
      mesh.instanceMatrix.needsUpdate = true;
      stampStatic(mesh, x0, x1, z0, z1, chunkTop, chunkBottom);
      return mesh;
    };
    for (let v = 0; v < FLOWER_GEOS.length; v++) {
      const list = perVariant[v];
      if (!list.length) continue;
      const { rest, groups, restTop: rt, restBottom: rb } = partitionRegion(FLOWER, list);
      if (rt > restTop) restTop = rt;
    if (rb < restBottom) restBottom = rb;
      if (rest.length) {
        const mesh = buildFlowers(rest, FLOWER_GEOS[v], FLOWER_MAT);
        restGroup.add(mesh);
        meshes.set("flower_" + v, mesh);
      }
      for (const g of groups.values()) {
        const mesh = buildFlowers(g.list, FLOWER_GEOS[v], regionMaterials(g.region, "flower", () => FLOWER_MAT));
        registerRegionMesh(g.region, mesh);
        sceneRef.add(mesh);
        meshes.set("flower_" + g.region.key + "_" + v, mesh);
      }
    }
  }
  // Glowstone: one unlit InstancedMesh per color variant (unexposed stones
  // are skipped like every other cube). Overworld stones stay always visible
  // (the unlit texture shines at full strength from any distance); stones
  // inside a reveal region fade with it. Pad-corner ghosts ride the same
  // fan-out but with fogged, distance-faded materials (ghoststoneMats) and
  // no light — every ghost branch below gates on isPadGhostVariant, so the
  // 7 normal variants keep the exact path they had.
  if (glows.length) {
    const perVariant = new Map();
    for (const [gx, gy, gz] of glows) {
      const v = glowVariantAt(gx, gy, gz);
      let arr = perVariant.get(v);
      if (!arr) { arr = []; perVariant.set(v, arr); }
      arr.push([gx, gy, gz]);
    }
    for (const [v, list] of perVariant) {
      if (!list.length) continue;
      const mats = isPadGhostVariant(v) ? ghoststoneMats(v) : glowstoneMats(v);
      const { rest, groups, restTop: rt, restBottom: rb } = partitionRegion(GLOWSTONE, list);
      if (rt > restTop) restTop = rt;
    if (rb < restBottom) restBottom = rb;
      if (rest.length) {
        const mesh = buildBoxes(rest, mats);
        restGroup.add(mesh);
        meshes.set("glowstone_" + v, mesh);
      }
      for (const g of groups.values()) {
        const mesh = buildBoxes(g.list, regionMaterials(g.region, "g:" + v, () => (isPadGhostVariant(v) ? ghoststoneMats(v) : glowstoneMats(v))));
        registerRegionMesh(g.region, mesh);
        sceneRef.add(mesh);
        meshes.set("glowstone_" + g.region.key + "_" + v, mesh);
      }
    }
  }
  // Boundary faces only: every bound emits the coplanar pair — a FrontSide
  // quad (ORDERS.LIQUID_OUTSIDE, always the outside color) plus a BackSide
  // quad (ORDERS.LIQUID_INSIDE). Each viewpoint sees exactly one sheet per
  // quad (backface culling); the sheets write depth, so the nearest interface
  // occludes what sits behind it instead of composing through in
  // transparency — except the clear pair, depthless and attenuated so a
  // submerged window composites. Back color is static per quad: trapped
  // air (bubble, well, mixed cavity — non-solid content neighbors count
  // as pockets too) the inside color, open air (surface, detached cube)
  // the outside color. Clear solids draw after the liquids (ORDERS.CLEAR).
  const quadMesh = (mat, quads, order) => {
    const mesh = new THREE.InstancedMesh(liquidGeo, mat, quads.length);
    for (let i = 0; i < quads.length; i++) writeLiquidQuad(mesh, i, quads[i]);
    mesh.instanceMatrix.needsUpdate = true;
    stampStatic(mesh, x0, x1, z0, z1, chunkTop, chunkBottom);
    mesh.renderOrder = order;
    return mesh;
  };
  for (const { map, role, order, suffix } of [
    { map: liquids, role: "outside", order: ORDERS.LIQUID_OUTSIDE, suffix: "_out" },
    { map: liquidsIn, role: "inside", order: ORDERS.LIQUID_INSIDE, suffix: "_in" },
    { map: liquidsPocket, role: "pocket", order: ORDERS.LIQUID_INSIDE, suffix: "_pocket" },
    { map: liquidsClearOut, role: "outsideClear", order: ORDERS.LIQUID_OUTSIDE, suffix: "_clearout" },
    { map: liquidsClearIn, role: "insideClear", order: ORDERS.LIQUID_INSIDE, suffix: "_clearin" },
  ]) {
    for (const [lid, list] of map) {
      const { rest, groups, restTop: rt, restBottom: rb } = partitionRegion(lid, list);
      if (rt > restTop) restTop = rt;
    if (rb < restBottom) restBottom = rb;
      if (rest.length) {
        const mesh = quadMesh(liquidSurfaceMat(lid, role), rest, order);
        restGroup.add(mesh);
        meshes.set("liquid_" + lid + suffix, mesh);
      }
      for (const g of groups.values()) {
        const mesh = quadMesh(
          regionMaterials(g.region, "l:" + lid + ":" + role, () => liquidSurfaceMat(lid, role)),
          g.list, order);
        registerRegionMesh(g.region, mesh);
        sceneRef.add(mesh);
        meshes.set("liquid_" + g.region.key + "_" + lid + suffix, mesh);
      }
    }
  }
  if (restGroup.children.length) {
    sceneRef.add(restGroup);
    chunkRest.set(ck, { group: restGroup, x0, x1, z0, z1, top: restTop, bottom: restBottom });
    // Streaming builds fade in (see tickChunkFades); edit/band remeshes
    // pass fade=false and stay instant.
    if (fade) fadeChunkIn(ck, cx, cz, restGroup);
  }
  cullVersion++;
  chunkMeshes.set(ck, meshes);
  pendingInvalid.delete(ck); // built: any earlier churn is resolved
  // Explicit total: the walk ran on an earlier frame, so a wall-clock delta
  // from here would undercount — add the recorded walk time instead.
  const nowB = performance.now();
  lastRebuildAt.set(ck, nowB);
  lastRebuildCost.set(ck, r.walkMs + (nowB - tBuild0));
}
export function rebuildChunk(cx, cz, fade = false) {
  const ck = cx + "_" + cz;
  clearPending(ck);
  const rec = walkChunk(cx, cz);
  if (rec) finishChunkBuild(rec, fade);
}

// Transient per-chunk fade-in: chunks that materialize inside the visible
// range (clear-bubble sync builds, budget builds landing short of fogFar)
// would otherwise pop at full opacity. Fresh rest meshes get cloned
// materials at opacity 0, ramped to their base over FADE_T, then the shared
// materials are restored and the clones disposed — steady state keeps zero
// clones, and only a few chunks ever fade at once. Region meshes are
// excluded (their reveal owns opacity).
// Storm guard: a rebuild storm (growth + blasts + streaming in dense areas)
// would stack hundreds of transient clones whose fades restart faster than
// FADE_T — pure draw calls, uploads and program binds for zero visual
// benefit (nothing stays still long enough to read the fade). Past the cap
// chunks build opaque instead: identical steady state, bounded storm cost.
const FADE_T = 0.35;
const FADE_STORM_MAX = 8;
const fading = []; // { ck, cx, cz, mesh, shared, clones:[{m, base}], t }
const fadingCks = new Set(); // chunk keys with an active time fade
// Clone a mesh's materials for opacity blending (shared base kept for
// restore); the caller owns the initial opacity ramp.
function cloneMats(mesh) {
  const shared = mesh.material;
  const clones = [];
  const wrap = (m) => {
    const c = m.clone();
    clones.push({ m: c, base: m.opacity });
    c.transparent = true;
    return c;
  };
  mesh.material = Array.isArray(shared) ? shared.map(wrap) : wrap(shared);
  return { shared, clones };
}
function fadeChunkIn(ck, cx, cz, group) {
  if (fadingCks.size >= FADE_STORM_MAX && !fadingCks.has(ck)) return;
  for (const mesh of group.children) {
    const { shared, clones } = cloneMats(mesh);
    for (const c of clones) c.m.opacity = 0;
    fading.push({ ck, cx, cz, mesh, shared, clones, t: 0 });
    fadingCks.add(ck);
  }
}
function finishFade(i) {
  const f = fading[i];
  f.mesh.material = f.shared;
  for (const c of f.clones) c.m.dispose();
  fading.splice(i, 1);
  if (!fading.some((e) => e.ck === f.ck)) fadingCks.delete(f.ck);
  // Hand over to the distance veil only once the LAST time entry of the
  // chunk completes: handing over earlier would clone sibling meshes
  // mid-ramp, baking a mid-ramp base into their veil clones (double wrap —
  // permanently wrong opacity, no error). Siblings keep ramping meanwhile.
  // Outside the Nether lastVeil never holds the chunk, so this is a no-op.
  if (fadingCks.has(f.ck)) return;
  const v = lastVeil.get(f.ck) ?? 1;
  if (v > 0 && v < 1) {
    const rest = chunkRest.get(f.ck);
    if (rest) ensureVeiled(f.ck, rest.group, v);
  }
}
// Loader-exempt wall clock (see Pause contract): runs in every loop branch
// next to maybeStream, paused or not.
export function tickChunkFades(dt, px, eyeY, pz, fogFar) {
  tickPadGhostFade(px, eyeY, pz, fogFar);
  for (let i = fading.length - 1; i >= 0; i--) {
    const f = fading[i];
    // Beyond the fogged range the fade is invisible: snap it shut at once.
    if (chunkDist3(px, eyeY, pz, f.cx, f.cz) > fogFar) { finishFade(i); continue; }
    f.t += dt / FADE_T;
    const t = Math.min(1, f.t);
    const e = t * t * (3 - 2 * t);
    for (const c of f.clones) c.m.opacity = c.base * e;
    if (t >= 1) finishFade(i);
  }
}

// Pad-corner ghost distance fade: shared ghost materials go transparent
// with camera distance (padGhostOpacityAt against the live fog far), so the
// corners read as glowstones up close and vanish with distance/fog. Only the
// ghost variants are ever touched (gated on isPadGhostVariant through the
// variant key); normal glowstone materials keep fog:false, opacity 1. Pad
// ghosts live in rest (overworld plate); region clones keep their reveal
// fade and the fogged ghost texture.
export function tickPadGhostFade(px, eyeY, pz, fogFar) {
  const set = glowstoneBlocks(dim);
  if (!set || !set.size) return;
  const best = new Map(); // ghost variant -> min distance^2
  for (const k of set) {
    const v = glowstoneVariantKey(dim, k);
    if (!isPadGhostVariant(v)) continue;
    const [x, y, z] = keyXYZ(k);
    const dx = x + 0.5 - px, dy = y + 0.5 - eyeY, dz = z + 0.5 - pz;
    const d2 = dx * dx + dy * dy + dz * dz;
    if (best.get(v) === undefined || d2 < best.get(v)) best.set(v, d2);
  }
  for (const v of [PAD_GHOST_RED, PAD_GHOST_YELLOW]) {
    const d2 = best.get(v);
    if (d2 === undefined) continue;
    setGhostOpacity(v, padGhostOpacityAt(Math.sqrt(d2), fogFar));
  }
}

const chunkQueue = [];

// Pending celestial chunk builds (Moon + planet discs, see
// render/celestialQueue.js): far past the stream window, so the proximity
// paths never cover them. Entries survive window crossings (prune
// exemption) and drain nearest-first under a reserved per-frame cap ahead
// of the window queue — a rocket ascent converges instead of restarting at
// every crossing, while local streaming keeps the rest of the budget.
const celestialPending = new Set();
export function queueCelestialChunks(coords) {
  // Celestial owns the build: steal matching keys from the window queue so
  // the same chunk never builds twice and never gets pruned mid-convergence.
  for (const [x, , z] of coords) {
    const ck = chunkOf(x) + "_" + chunkOf(z);
    const i = chunkQueue.indexOf(ck);
    if (i >= 0) chunkQueue.splice(i, 1);
  }
  queueCelestialKeys(celestialPending, new Set(chunkQueue), (ck) => chunkMeshes.has(ck), coords);
}

// Split celestial refresh: built chunks queue through the budgeted refresh
// drain instead of remeshing synchronously (same halo mapping and same
// prune-exempt celestial queue for the unbuilt ones as
// refreshBuiltQueueCelestial below — only the built path changes pace).
export function queueBuiltRefresh(coords) {
  const unbuilt = [];
  for (const c of coords) {
    const ck = chunkOf(c[0]) + "_" + chunkOf(c[2]);
    if (chunkMeshes.has(ck)) queueRefreshBlocks([c]);
    else unbuilt.push(c);
  }
  if (unbuilt.length) queueCelestialChunks(unbuilt);
}

// Split celestial refresh: already-built chunks (the visible neighborhood —
// e.g. the Moon shell under the spawn) remesh synchronously so they read
// whole immediately, while unbuilt chunks converge through the budgeted
// celestial queue instead of the window queue (no behind-budget loan).
export function refreshBuiltQueueCelestial(coords) {
  const built = [], unbuilt = [];
  for (const c of coords) {
    const ck = chunkOf(c[0]) + "_" + chunkOf(c[2]);
    (chunkMeshes.has(ck) ? built : unbuilt).push(c);
  }
  if (built.length) refreshBlocks(built);
  if (unbuilt.length) queueCelestialChunks(unbuilt);
}

// Reserved celestial builds per frame: shell-only body chunks are cheap, but
// the first seconds must hold 60 fps while the window queue converges too —
// so a time budget (not a fixed count) bounds the drain: a 2 ms trickle at
// rest, up to 6 ms while visibly behind (fast ascents converge ~5x faster
// instead of popping late). The count cap only guards pathological tails.
export function isChunkMeshed(ck) {
  return chunkMeshes.has(ck);
}

const CELESTIAL_DRAIN_MS = 2;
const CELESTIAL_DRAIN_BEHIND_MS = 6;
export const CELESTIAL_DRAIN_MAX = 12;
// Pending celestial build count (loading-gate convergence + drain diagnostics).
export function celestialPendingSize() {
  return celestialPending.size;
}
export function drainCelestial(px, pz, budgetMs = CELESTIAL_DRAIN_MS, qx = px, qz = pz, fr = FADE_CHUNKS, max = CELESTIAL_DRAIN_MAX) {
  if (!celestialPending.size || dim !== "over") return 0;
  const t0 = performance.now();
  const deadline = t0 + budgetMs * frameBudgetScale();
  // One scored sort per drain, not per chunk: the pending set is stable
  // across the loop (nothing re-queues mid-drain), so nearest-first order
  // is identical for a fraction of the sort cost. Sorted from the lead
  // point (prefetch along the velocity); the fade gate below stays on the
  // real eye (visible pops are what it hides).
  const batch = takeCelestialBatch(celestialPending, (ck) => chunkMeshes.has(ck), qx, qz, max);
  let n = 0;
  for (; n < batch.length; n++) {
    if (performance.now() >= deadline) break;
    const ck = batch[n];
    if (chunkMeshes.has(ck)) continue;
    const [wx, wz] = parseChunkKey(ck);
    rebuildChunk(wx, wz, nearBuild(px, pz, wx, wz, fr));
  }
  // Unexpired leftovers rejoin the pending set (extraction removed them).
  for (let i = n; i < batch.length; i++) celestialPending.add(batch[i]);
  return performance.now() - t0;
}

// World clip per dimension: the Nether clamps its lazy chunk generator to the
// ±96 volcano sea; everywhere else roams free (sparse colOcc skips empty
// columns at zero cost).
let skyFree = true;
export function setSkyFree(b) {
  skyFree = !!b;
}
function clipBound() {
  return dim === "nether" ? WORLD_RADIUS : Infinity;
}

// Highest surface per chunk bounds, cached: chunkDist3 queries it once per
// candidate chunk per stream pass, and the Moon tops never change between
// edits. Entries drop on rebuild/dispose so edits never read stale heights.
const topMaxCache = new Map(); // "cx_cz" -> top y
// Highest surface in a chunk's bounds (world-clipped), for 3D distances.
function chunkTopMax(cx, cz) {
  const ck = cx + "_" + cz;
  const hit = topMaxCache.get(ck);
  if (hit !== undefined) return hit;
  let top = 0;
  const B = clipBound();
  const x0 = Math.max(cx * CHUNK, -B);
  const x1 = Math.min(cx * CHUNK + CHUNK - 1, B);
  const z0 = Math.max(cz * CHUNK, -B);
  const z1 = Math.min(cz * CHUNK + CHUNK - 1, B);
  const topsName = dim;
  for (let x = x0; x <= x1; x++)
    for (let z = z0; z <= z1; z++) {
      const t = topAt(topsName, x, z);
      if (t > top) top = t;
    }
  topMaxCache.set(ck, top);
  return top;
}

// 3D distance from the eye to a chunk's ground slab: horizontal distance to
// the chunk center, plus the drop when the eye flies above its surface.
function chunkDist3(px, eyeY, pz, wx, wz) {
  const dx = wx * CHUNK + CHUNK / 2 - px;
  const dz = wz * CHUNK + CHUNK / 2 - pz;
  const drop = Math.max(0, eyeY - Math.max(chunkTopMax(wx, wz), TERRAIN_REF_Y));
  return Math.sqrt(dx * dx + dz * dz + drop * drop);
}

function parseChunkKey(ck) {
  const sep = ck.lastIndexOf("_");
  return [+ck.slice(0, sep), +ck.slice(sep + 1)];
}

export function rebuildAll(px, pz, syncRadius = 3) {
  disposeAll();
  streamChunks(px, pz);
  // Build the neighborhood synchronously so the spawn area is solid on the
  // first frame; the rest streams in over following frames.
  const cx = chunkOf(px), cz = chunkOf(pz);
  const near = [];
  const far = [];
  for (const ck of chunkQueue) {
    const [wx, wz] = parseChunkKey(ck);
    ((Math.abs(wx - cx) <= syncRadius && Math.abs(wz - cz) <= syncRadius) ? near : far).push(ck);
  }
  chunkQueue.length = 0;
  chunkQueue.push(...far);
  for (const ck of near) {
    const [wx, wz] = parseChunkKey(ck);
    // No fade here: the spawn disc must stand complete on the first frame
    // (a cut, not a parade) — streaming fades only apply past it.
    rebuildChunk(wx, wz);
  }
  lastStream.cx = cx;
  lastStream.cz = cz;
}

export function streamChunks(px, pz, eyeY = TERRAIN_REF_Y, fogFar = Infinity) {
  const cx = chunkOf(px), cz = chunkOf(pz);
  const RD = renderDist();
  const keep = new Set();
  const keepLoose = new Set();
  for (let dx = -RD - UNLOAD_MARGIN; dx <= RD + UNLOAD_MARGIN; dx++)
    for (let dz = -RD - UNLOAD_MARGIN; dz <= RD + UNLOAD_MARGIN; dz++) {
      const wx = cx + dx, wz = cz + dz;
      if (dim === "nether") {
        if (wx * CHUNK > WORLD_RADIUS || wx * CHUNK + CHUNK - 1 < -WORLD_RADIUS) continue;
        if (wz * CHUNK > WORLD_RADIUS || wz * CHUNK + CHUNK - 1 < -WORLD_RADIUS) continue;
      }
      const ck = wx + "_" + wz;
      keepLoose.add(ck);
      if (Math.abs(dx) <= RD && Math.abs(dz) <= RD) keep.add(ck);
    }
  // Pinned planet chunks are never evicted: leaving them rebuilds the
  // whole body chunk by chunk on every return. Memory for ~1.5k
  // shell-only chunks, cleared with everything else on teardown. (The
  // Moon is deliberately unpinned — its column keys are the overworld's
  // own, so pinning it would pin every ground chunk on the map.)
  // Dispose only outside the loose ring, and only once the slab also clears
  // the fogged range: border crossings never flicker a row while its
  // replacement streams in, and high flight never exposes an eviction.
  for (const ck of [...chunkMeshes.keys()]) {
    if (keepLoose.has(ck) || pinnedChunks.has(ck)) continue;
    // A chunk the celestial queue is converging for a body must not be
    // evicted out from under the LOD decide that is covering it (the
    // dispose→cover cycle sliced face-hung layers under the old dome).
    if (celestialPending.has(ck)) continue;
    const [wx, wz] = parseChunkKey(ck);
    if (chunkDist3(px, eyeY, pz, wx, wz) <= fogFar + DISPOSE_MARGIN) continue;
    disposeChunk(ck);
  }
  for (let i = chunkQueue.length - 1; i >= 0; i--) {
    if (dropQueued(chunkQueue[i], keep, (ck) => pinnedChunks.has(ck), (ck) => chunkMeshes.has(ck))) {
      clearPending(chunkQueue[i]);
      chunkQueue.splice(i, 1);
    }
  }
  const queued = new Set(chunkQueue);
  const missing = [];
  for (const ck of keep) {
    if (chunkMeshes.has(ck) || queued.has(ck)) continue;
    const [wx, wz] = parseChunkKey(ck);
    missing.push([ck, chunkDist3(px, eyeY, pz, wx, wz)]);
  }
  missing.sort((a, b) => a[1] - b[1]);
  for (const [ck] of missing) chunkQueue.push(ck);
  lastStream.cx = cx;
  lastStream.cz = cz;
}

const lastStream = { cx: Infinity, cz: Infinity };

// Rest-group fog culling: a group whose whole box sits past fog far renders
// pure fog color (the background), so hiding it is invisible. On the Moon
// this skips the entire ground content sharing the same chunk columns; in
// transit it skips both ends. Conservative by construction: the box bounds
// every rest fragment, so a visible group always contains something closer.
// Region meshes keep their own fade gate and stay scene-level.
// Distance veil past the cull limit, Nether only: fog-free sheets (lava)
// would snap on a boolean hide, so the band fades them out instead. Gated on
// the active dimension because the band clones every chunk's materials
// (depthWrite off) — overworld water keeps the exact boolean cull it had.
// Fogged geometry stays doubly hidden at no extra cost either way.
const CULL_MARGIN = 2;
const VEIL_M = 8;
const veiled = new Map(); // ck -> { group, items: [{mesh, shared, clones}], f }
const lastVeil = new Map(); // ck -> last band factor (drives fade handover)
// Nether veil factor (pure): 1 inside the cull limit, smoothstep to 0 across
// the band beyond, so fog-free sheets dissolve instead of snapping.
function veilOpacity(dist, lim, width) {
  if (dist <= lim) return 1;
  if (width <= 0 || dist >= lim + width) return 0;
  const t = (lim + width - dist) / width;
  return t * t * (3 - 2 * t);
}
function ensureVeiled(ck, group, f) {
  let e = veiled.get(ck);
  if (!e) {
    const items = [];
    for (const mesh of group.children) {
      const { shared, clones } = cloneMats(mesh);
      // Blended sheets must not write depth: with depthWrite on, instance
      // order (never depth-sorted) discards sheets behind earlier quads and
      // whole pans vanish by viewpoint. Water already does depthWrite:false;
      // releaseVeil restores the depth-writing shared material on exit.
      for (const c of clones) { c.m.depthWrite = false; c.m.fog = shared.fog; }
      items.push({ mesh, shared, clones });
    }
    e = { group, items, f: -1 };
    veiled.set(ck, e);
  }
  if (e.f === f) return;
  for (const it of e.items) {
    for (const c of it.clones) {
      c.m.opacity = c.base * f;
      // Eye-medium fog flips land on the shared material (needsUpdate paths);
      // clones track it so a chunk veiled before the flip never sticks out.
      if (c.m.fog !== it.shared.fog) { c.m.fog = it.shared.fog; c.m.needsUpdate = true; }
    }
  }
  e.f = f;
}
function releaseVeil(ck, restore = true) {
  const e = veiled.get(ck);
  if (!e) { lastVeil.delete(ck); return; }
  if (restore) for (const it of e.items) it.mesh.material = it.shared;
  for (const it of e.items) for (const c of it.clones) c.m.dispose();
  veiled.delete(ck);
  lastVeil.delete(ck);
}
let lastCull = { v: -1, px: Infinity, eyeY: Infinity, pz: Infinity, far: Infinity };
export function updateChunkCulling(px, eyeY, pz, fogFar) {
  const L = lastCull;
  if (L.v === cullVersion && L.px === px && L.eyeY === eyeY && L.pz === pz && L.far === fogFar) return;
  lastCull = { v: cullVersion, px, eyeY, pz, far: fogFar };
  const lim = fogFar + CULL_MARGIN, lim2 = lim * lim;
  // The veil band only runs in the Nether; every other dimension keeps the
  // boolean cull below, bit-for-bit the old behavior.
  const veilOn = dim === "nether";
  for (const [ck, r] of chunkRest) {
    const dx = px < r.x0 ? r.x0 - px : px > r.x1 + 1 ? px - (r.x1 + 1) : 0;
    const dz = pz < r.z0 ? r.z0 - pz : pz > r.z1 + 1 ? pz - (r.z1 + 1) : 0;
    // Interval distance: geometry fills [bottom, top], so a surrounded eye
    // counts as near. The old floor-based form culled everything around a
    // below-zero eye in unbounded dimensions.
    const dy = eyeY > r.top + 1 ? eyeY - (r.top + 1) : eyeY < r.bottom ? r.bottom - eyeY : 0;
    if (!veilOn) {
      r.group.visible = dx * dx + dy * dy + dz * dz <= lim2;
      continue;
    }
    const d = Math.sqrt(dx * dx + dy * dy + dz * dz);
    if (d > lim + VEIL_M) {
      // Fully past the veil band: hide and free the clones.
      r.group.visible = false;
      releaseVeil(ck);
      continue;
    }
    const f = veilOpacity(d, lim, VEIL_M);
    lastVeil.set(ck, f);
    r.group.visible = f > 0;
    if (f <= 0) { releaseVeil(ck); continue; }
    if (f >= 1) { releaseVeil(ck); continue; }
    // Inside the band: blend, unless a time fade owns the opacity (it hands
    // over on completion).
    if (!fadingCks.has(ck)) ensureVeiled(ck, r.group, f);
    else if (veiled.has(ck)) {
      const e = veiled.get(ck);
      if (e.f !== f) {
        for (const it of e.items) for (const c of it.clones) c.m.opacity = c.base * f;
        e.f = f;
      }
    }
  }
}

export function maybeStream(px, pz, eyeY = TERRAIN_REF_Y, fogNear = 0, fogFar = Infinity, lx = px, lz = pz, fr = FADE_CHUNKS) {
  // Window center follows the real eye (the near field must stay solid
  // around the player); the lead point only sorts the celestial drain
  // below (prefetch along the velocity). Everything visibility-related
  // (missing cap, bubble, culling, fade gate) stays on the real eye.
  const cx = chunkOf(px), cz = chunkOf(pz);
  if (lastStream.cx !== cx || lastStream.cz !== cz) {
    lastStream.cx = cx;
    lastStream.cz = cz;
    streamChunks(px, pz, eyeY, fogFar);
  }
  // Deficit-driven drain: missing geometry inside the visible range borrows
  // frame time (falling faster than the base budget builds); anything
  // farther out waits its turn, and the fog guard still caps visibility on
  // whatever remains missing. Streaming remesh requests drain first under
  // their own sub-budget (steady frames keep the old 6 ms total).
  const missingDist = (chunkQueue.length + pendingRefresh.size + pendingPineRefresh.size) > 0 ?
    nearestMissingDist(px, eyeY, pz) : Infinity;
  const behind = missingDist <= fogFar;
  // Single-point tuning: behind splits the 16 ms total, steady the 6 ms.
  // Single-point tuning: behind splits the 16 ms total, steady the 6 ms.
  // Global rebuild cap: every drain below enforces its own budget, but one
  // max-size rebuild per drain still stacks (walk + build ≈ 10 ms each).
  // The combined spend is capped per frame — priority order pine, refresh,
  // celestial, chunk — so a growth burst spreads over frames instead of
  // spiking one. Queues only ever hold legitimately dirty chunks, so the
  // deferred work converges a few frames later under the same budgets.
  // Load-shed cap: the nominal totals above are refresh-scaled slices for
  // transient catch-up, but a continuously fed queue (exploring into new
  // terrain) would hold them every frame and eat the whole 60 FPS budget
  // on top of the sim tick. When the sustained frame EMA is already past
  // ~17 ms, the stream total shrinks toward a 2.5 ms floor (half the
  // overrun is assumed streaming's own doing, so the cap converges instead
  // of oscillating); at a healthy 60 FPS EMA it no longer binds. Sub-drains
  // below are capped by what remains of this total, pine first.
  const emaMs = frameEmaMs();
  const shedMs = emaMs > 0 ? Math.max(2.5, 1000 / 60 - emaMs * 0.5) : Infinity;
  const streamTotalMs = Math.min((behind ? CHUNK_BEHIND_BUDGET_MS : 8) * frameBudgetScale(), shedMs);
  const tDrains = performance.now();
  if (pendingPineRefresh.size) {
    drainPineRefresh(px, eyeY, pz, Math.min(behind ? CHUNK_BEHIND_BUDGET_MS / 2 : PINE_REMESH_BUDGET_MS, streamTotalMs));
  }
  // The chain boost holds until the backlog itself clears — not just while
  // the stroke is held — so a long chain's tail drains at 6 ms instead of
  // freezing voxels for seconds at the 2 ms base.
  const chainDrain = chainRemeshBoost || pendingRefresh.size > 0 ? CHAIN_REMESH_BOOST_MS : 2;
  if (pendingRefresh.size) {
    drainPendingRefresh(px, eyeY, pz, Math.min(behind ? CHUNK_BEHIND_BUDGET_MS / 2 : chainDrain, Math.max(0, streamTotalMs - (performance.now() - tDrains))));
  }
  const spentSync = performance.now() - tDrains;
  // Celestial first (slack-budgeted, cheap shell chunks), then the window
  // queue with whatever budget remains — steady frames never pay more than
  // the old total, fast ascents converge instead of popping late.
  const spentCelestial = drainCelestial(px, pz, Math.max(0, Math.min(behind ? CELESTIAL_DRAIN_BEHIND_MS : CELESTIAL_DRAIN_MS, streamTotalMs - spentSync)), lx, lz, fr);
  if (chunkQueue.length) {
    // Steady mode yields entirely once higher-priority drains spent the
    // frame (no 1 ms floor: one more rebuild would stack onto the spike).
    // Behind mode keeps the floor so fast movement always converges.
    const floor = behind ? 1 : 0;
    const remain = Math.max(floor, Math.min((behind ? CHUNK_BEHIND_BUDGET_MS / 2 : CHUNK_BUDGET_MS - 2) - spentCelestial, streamTotalMs - spentSync - spentCelestial));
    // Est-gated chunk drain (steady only): the queue is nearest-first, so the
    // front chunk is what would build now. If higher-priority drains already
    // spent the frame AND that chunk doesn't fit what's left, skip this frame
    // instead of stacking another rebuild onto the spike. Unknown chunks
    // (never built) always run — convergence never stalls on missing data.
    let skipChunk = false;
    if (!behind && remain > 0 && spentSync + spentCelestial > STEADY_SPENT_MS) {
      const est = lastRebuildCost.get(chunkQueue[0]);
      if (est !== undefined && est * REBUILD_COST_MARGIN > remain) skipChunk = true;
    }
    if (remain > 0 && !skipChunk) drainChunkQueue(false, remain, px, pz, fr);
  }
  // Clear-bubble guard: anything still queued inside the clear bubble would
  // pop in plain sight, so it builds synchronously no matter the budget.
  // Nearest first, so the closest hole always fills even if more remain.
  // Scored once up front: the old loop re-split every key on every pass.
  if (fogNear > 0 && chunkQueue.length) {
    const scored = [];
    for (const ck of chunkQueue) {
      const [wx, wz] = parseChunkKey(ck);
      scored.push([chunkDist3(px, eyeY, pz, wx, wz), ck, wx, wz]);
    }
    scored.sort((a, b) => a[0] - b[0]);
    chunkQueue.length = 0;
    let k = 0;
    while (k < scored.length && scored[k][0] < fogNear) k++;
    for (let i = 0; i < k; i++) {
      if (chunkMeshes.has(scored[i][1])) continue;
      rebuildChunk(scored[i][2], scored[i][3], true);
    }
    // The rest keeps its nearest-first order from streamChunks.
    for (let i = k; i < scored.length; i++) chunkQueue.push(scored[i][1]);
  }
  // Fog-cull the rest groups against the current visibility range; cheap
  // enough to run every frame (early-outs when nothing moved).
  updateChunkCulling(px, eyeY, pz, fogFar);
}

const CHUNK_BUDGET_MS = 6;
// Est-gated chunk drain (steady mode only): a known-expensive next chunk is
// skipped when the frame already spent past STEADY_SPENT_MS in higher-priority
// drains *and* the chunk cannot fit the remaining budget — one started
// rebuild always runs past it, and the bad-frame stacks are exactly
// drainPine + drainChunk + render landing together. The spent threshold is
// what prevents starvation: idle frames always build, so a dense chunk only
// ever waits for quieter frames (or behind mode, which bypasses the gate).
const REBUILD_COST_MARGIN = 1.25; // headroom for run-to-run variance
const STEADY_SPENT_MS = 4;
// Fade radius (chunks): streaming builds past it appear instantly. The
// 0.35 s fade hides pops up close; past ~4 chunks a pop is sub-pixel (and
// fog-covered), while fading costs a transparent see-through phase per
// chunk — at high speed a permanent trailing shadow that spreads across
// fresh surfaces even after stopping. Edit/band remeshes already build
// instant (fade=false at their call sites). At speed the pops are masked by
// motion but transparent holes are not, so the radius shrinks to 1 chunk
// past ~60 b/s (threaded from the main loop velocity).
export const FADE_CHUNKS = 4, FADE_CHUNKS_FAST = 1;
function nearBuild(px, pz, wx, wz, fr = FADE_CHUNKS) {
  if (px === undefined || pz === undefined) return true;
  const cx = chunkOf(px), cz = chunkOf(pz);
  return Math.max(Math.abs(wx - cx), Math.abs(wz - cz)) <= fr;
}
// Borrowed frame time while visibly behind: a 2x-gravity dive (80 b/s)
// needs ~1,200 chunk builds/s to hold the mesh horizon, past what 6 ms
// covers. The loan only triggers while missing geometry sits inside the
// fog range — steady movement never pays it.
export const CHUNK_BEHIND_BUDGET_MS = 16;

export function drainChunkQueue(all, budgetMs = CHUNK_BUDGET_MS, px, pz, fr = FADE_CHUNKS) {
  if (all && celestialPending.size && dim === "over") {
    for (const ck of [...celestialPending]) {
      celestialPending.delete(ck);
      if (chunkMeshes.has(ck)) continue;
      const [wx, wz] = parseChunkKey(ck);
      rebuildChunk(wx, wz, nearBuild(px, pz, wx, wz, fr));
    }
  }
  if (!chunkQueue.length) return;
  const deadline = all ? Infinity : performance.now() + budgetMs * frameBudgetScale();
  const sliceMs = sliceThresholds()[0];
  while (chunkQueue.length && (all || performance.now() < deadline)) {
    const ck = chunkQueue.shift();
    if (chunkMeshes.has(ck)) continue;
    const [wx, wz] = parseChunkKey(ck);
    // Loading/teardown path: build whole chunks synchronously, same as
    // before — the overlay hides the cost, convergence wants throughput.
    if (all) { rebuildChunk(wx, wz, nearBuild(px, pz, wx, wz, fr)); continue; }
    // Invalidated too many times in a row (voxels churn under every walk):
    // rebuild synchronously once instead of re-walking forever. Bounded and
    // rare — and always terminates with a fresh mesh.
    const inv = pendingInvalid.get(ck) || 0;
    if (inv >= PENDING_INVALID_MAX) {
      pendingInvalid.delete(ck);
      rebuildChunk(wx, wz, nearBuild(px, pz, wx, wz, fr));
      continue;
    }
    // Resume a sliced walk, or start a fresh column-budgeted one. The walk
    // itself is capped per frame; only a finished build may still overrun
    // (single meshes, bounded by the global stream cap). Deferral is capped
    // at one extra frame per chunk (rec.deferred): without the cap, a chunk
    // whose estimate never drops under the slice threshold would defer
    // forever instead of converging.
    const sliceTo = Math.min(deadline, performance.now() + sliceMs);
    let rec = pendingBuild.get(ck);
    if (rec) {
      pendingBuild.delete(ck);
      if (!rec.done) {
        rec = walkChunk(wx, wz, sliceTo, rec);
        if (!rec) continue;
        if (!rec.done) { pendingBuild.set(ck, rec); chunkQueue.unshift(ck); continue; }
      }
    } else {
      rec = walkChunk(wx, wz, sliceTo, null);
      if (!rec) continue;
      if (!rec.done) { pendingBuild.set(ck, rec); chunkQueue.unshift(ck); continue; }
    }
    if (!rec.deferred && shouldSlice(ck, rec.walkMs)) {
      rec.deferred = true;
      pendingBuild.set(ck, rec);
      chunkQueue.unshift(ck);
      continue;
    }
    finishChunkBuild(rec, nearBuild(px, pz, wx, wz, fr));
  }
}

export function hasPendingChunks() {
  return chunkQueue.length > 0;
}

// Nearest queued (missing) chunk to the eye: the fog controller caps its
// far plane on this so streaming always debuts fully fogged, however slow
// the loader is. Infinity when nothing is queued.
export function nearestMissingDist(px, eyeY, pz) {
  let best = Infinity;
  for (const ck of chunkQueue) {
    const [wx, wz] = parseChunkKey(ck);
    const d = chunkDist3(px, eyeY, pz, wx, wz);
    if (d < best) best = d;
  }
  return best;
}

// Chunk keys touched by editing column (x, z), for remesh scheduling
// outside the mesher (band-wipe frontier gating accumulates these).
export function chunkKeysForColumn(x, z) {
  return columnKeys(x, z);
}

export function isChunkBuilt(ck) {
  return chunkMeshes.has(ck);
}

function columnKeys(x, z) {
  const cx = chunkOf(x), cz = chunkOf(z);
  const out = [cx + "_" + cz];
  const rx = ((x % CHUNK) + CHUNK) % CHUNK;
  const rz = ((z % CHUNK) + CHUNK) % CHUNK;
  if (rx === 0) out.push(cx - 1 + "_" + cz);
  if (rx === CHUNK - 1) out.push(cx + 1 + "_" + cz);
  if (rz === 0) out.push(cx + "_" + (cz - 1));
  if (rz === CHUNK - 1) out.push(cx + "_" + (cz + 1));
  return out;
}

// Narrow remesh range for liquid transitions (chain water painting): a
// liquid post-state came from air-or-liquid (placement targets forbid
// solid), so neighbor chunks keep their meshes unless same-liquid water
// merges across the shared border — solid/glass faces read identically
// against air and water, and baked tint only follows halo sources, which
// liquids never are. Own chunk always rebuilds; a border neighbor rebuilds
// only on liquid adjacency. Callers pass the transition cells explicitly
// (takeLiquidCells); the post-state check keeps mixed batches (stone stamped
// over fresh water reads solid) on the full fan-out path.
function liquidKeys(x, y, z) {
  const cx = chunkOf(x), cz = chunkOf(z);
  const out = [cx + "_" + cz];
  for (const [dx, dy, dz] of LIQUID_OFF) {
    const nx = x + dx, nz = z + dz;
    if (chunkOf(nx) === cx && chunkOf(nz) === cz) continue;
    if (!isLiquid(getBlock(nx, y + dy, nz))) continue;
    const ck = chunkOf(nx) + "_" + chunkOf(nz);
    if (!out.includes(ck)) out.push(ck);
  }
  return out;
}

// Per-cell key mapping shared by both refresh paths: liquid-transition
// cells (known air/liquid→liquid, still liquid now) take the narrow range,
// everything else takes its own column (plus the border neighbours whose
// exposure the edit changed). The halo fan-out — every chunk the source
// radius reaches — is paid only when a halo source (glowstone, portal
// frame) appeared or vanished at that cell: the baked tint of those
// chunks follows the source, every other edit only moves its own
// geometry.
function editKeys(x, y, z, narrow) {
  if (narrow && narrow.has(key(x, y, z)) && isLiquid(getBlock(x, y, z))) {
    return liquidKeys(x, y, z);
  }
  if (takeHaloSourceChanged(x, y, z)) return haloKeys(x, z);
  return columnKeys(x, z);
}

// Key set behind editKeys' narrow branch: null without transition cells.
function narrowSet(liquidCells) {
  return liquidCells ? new Set(liquidCells.map(([x, y, z]) => key(x, y, z))) : null;
}

export function refreshBlocks(coords, liquidCells) {
  const keys = new Set();
  const narrow = narrowSet(liquidCells);
  for (const [x, y, z] of coords) {
    // Halo range, not just the edited column: a source add/remove re-tints
    // neighbor chunks up to haloRadius() past their border, so they rebuild
    // too. Interior edits still map to exactly their own chunk (R < CHUNK);
    // border edits fan out to at most 2x2. This superset covers the old
    // adjacent-chunk exposure rule, so columnKeys stays only for the
    // band-wipe frontier gating below. Liquid transitions (narrow set) skip
    // the fan-out via editKeys above.
    for (const ck of editKeys(x, y, z, narrow)) keys.add(ck);
  }
  for (const ck of keys) {
    if (chunkMeshes.has(ck)) {
      const [cx, cz] = parseChunkKey(ck);
      rebuildChunk(cx, cz);
      continue;
    }
    // Edit outside the built set (long-range sniping past the stream window):
    // queue it for the budgeted build instead of dropping it — the chunk
    // builds from live voxels so the placed block appears, and streamChunks
    // prunes the entry if it never enters the window.
    if (!chunkQueue.includes(ck)) chunkQueue.push(ck);
  }
}

// Budgeted remesh requests for the streaming path (tnt lattice): same
// column-key mapping as refreshBlocks, but queued instead of rebuilt inline —
// a fall plants dozens of touched columns per tick and sync-rebuilding all
// of them inside the tick is the frame-busting spiral (tall columns re-walk
// hundreds of occupancy entries each). Drained nearest-first under its own
// sub-budget in maybeStream; unbuilt keys resolve through the normal build
// queue, out-of-range keys drop when the stream window moves on.
// A live chain stroke raises the steady drain (see setChainRemeshBoost):
// hundreds of cells per tick outrun the 2 ms base and read as frozen
// voxels. The budget covers one chunk rebuild (the chain digs inside one
// chunk at a time), so the mesh keeps up with the stroke instead of
// trailing it by seconds.
const CHAIN_REMESH_BOOST_MS = 12;
let chainRemeshBoost = false;
export function setChainRemeshBoost(on) {
  chainRemeshBoost = !!on;
}
const pendingRefresh = new Set();
export function queueRefreshBlocks(coords, liquidCells) {
  const narrow = narrowSet(liquidCells);
  for (const [x, y, z] of coords) {
    // Same halo range as refreshBlocks: the budgeted drain covers the rim.
    // Liquid transitions take the narrow range via editKeys above.
    for (const ck of editKeys(x, y, z, narrow)) { dropPending(ck); pendingRefresh.add(ck); }
  }
}
// Pine growths write a few cells every sim frame for seconds, potentially
// across several dense chunks at once: their own queue with its own budget,
// drained before the shared one, so a multi-pine growth never wedges behind
// TNT/chain/rocket remeshes and pops in late. Growth pacing reads the queue
// depth (pineGrowthPace below): voxels never run ahead of meshes by more
// than a bounded lag — growth slows instead of popping.
const pendingPineRefresh = createPineQueue();
// Per-chunk rebuild stamps, shared by the drains: lastRebuildAt powers the
// same-frame dupe drop (two drains must never replay the same post-tick
// voxels twice), lastRebuildCost powers the window-queue slicing decision
// below (known-expensive initial builds split walk and build across frames).
const lastRebuildAt = new Map(); // ck -> performance.now() of last rebuild
const lastRebuildCost = new Map(); // ck -> ms of last rebuildChunk
// Steady budget for the pine drain: a dense chunk rebuild runs ~5-15 ms,
// so this covers a sparse chunk per frame and yields the rest to the sim.
export const PINE_REMESH_BUDGET_MS = 4;
// Pause growth writes past this many queued pine chunks (~2+ dense rebuild
// frames of lag): bounded pop-in, growth resumes when drained. The live
// control is pineGrowthPace below (proportional); this threshold is its
// full-stop end.
export function queuePineRefresh(coords, halo = true) {
  for (const [x, y, z] of coords) {
    // Narrow (columnKeys) unless the halo tint may have changed: pine
    // writes are LOG/LEAVES, never halo sources themselves, so neighbor
    // exposure is fully covered by the old adjacent-chunk rule and the
    // tint is identical — unless a glowstone was added or crushed this
    // tick, in which case keep the halo fan-out.
    const keys = halo ? haloKeys(x, z) : columnKeys(x, z);
    for (const ck of keys) { dropPending(ck); pendingPineRefresh.add(ck); }
  }
}
// Proportional growth pacing: full rate on a drained queue, easing to a
// standstill past the lag threshold. Same bounded pop-in as a hard gate,
// but a saturated remesher reads as a smoothly slower growth instead of
// stop-go stutter — the sim multiplies its tick by this (0..1).
export function pineGrowthPace() {
  return pendingPineRefresh.pace();
}
// Chunk keys ("cx_cz") built while the halo was suspended (still-hold bridge
// stroke): the geometry is current but the tint is missing. Drained by the
// caller on release and re-queued through the budgeted drain, which drops
// keys evicted in the meantime; cleared with everything else on teardown.
const suspendedBuilt = new Set();
export function takeSuspendedBuilt() {
  if (!suspendedBuilt.size) return [];
  const out = [...suspendedBuilt];
  suspendedBuilt.clear();
  return out;
}
export function queueRefreshKeys(keys) {
  for (const ck of keys) { dropPending(ck); pendingRefresh.add(ck); }
}// Chunk range touched by an edit's baked halo: sources up to haloRadius()
// away re-tint this chunk's border cells, so every chunk intersecting the R
// square around (x, z) rebuilds. R < CHUNK keeps this at 1..4 chunks.
// Unioned with the old adjacent-chunk exposure rule, so border edits keep
// their neighbor refresh even if no halo source is registered.
function haloKeys(x, z) {
  const R = haloRadius();
  const cx0 = chunkOf(x - R), cx1 = chunkOf(x + R);
  const cz0 = chunkOf(z - R), cz1 = chunkOf(z + R);
  const out = [];
  for (let cx = cx0; cx <= cx1; cx++) {
    for (let cz = cz0; cz <= cz1; cz++) out.push(cx + "_" + cz);
  }
  for (const ck of columnKeys(x, z)) if (!out.includes(ck)) out.push(ck);
  return out;
}
function drainPendingRefresh(px, eyeY, pz, budgetMs, queue = pendingRefresh) {
  if (!queue.size) return;
  const t0 = performance.now();
  const deadline = t0 + budgetMs * frameBudgetScale();
  const scored = [];
  for (const ck of queue) {
    const [wx, wz] = parseChunkKey(ck);
    scored.push([chunkDist3(px, eyeY, pz, wx, wz), ck, wx, wz]);
  }
  scored.sort((a, b) => a[0] - b[0]);
  queue.clear();
  for (const [, ck, wx, wz] of scored) {
    if (performance.now() > deadline) {
      queue.add(ck); // over budget: back to the queue, order be damned
      continue;
    }
    const lastBuilt = lastRebuildAt.get(ck);
    // Same-frame dupe: another drain already rebuilt this chunk from the
    // same post-tick voxels — rebuilding again replays an identical mesh.
    if (lastBuilt !== undefined && lastBuilt >= t0) continue;
    // Built → synchronous rebuild; queued → the build drain covers it;
    // unknown → drop (streamChunks re-queues if it enters the window).
    // Deliberately NOT time-sliced or throttled here: growth edits and
    // chain strokes re-touch the same chunks every tick, so a deferred or
    // coalesced build would lag whole growth stages behind the voxels and
    // the pine would pop crown-by-crown instead of growing block by block.
    // Slicing lives only in the window build queue (one-shot initial
    // builds), where nothing requeues the same chunk every frame.
    if (!chunkMeshes.has(ck)) continue;
    rebuildChunk(wx, wz);
  }
}

// Pine drain: same mechanics over the pine queue, own budget (see
// PINE_REMESH_BUDGET_MS). Runs before the shared drain — growth cells are
// the freshest voxels on screen.
export function drainPineRefresh(px, eyeY, pz, budgetMs) {
  drainPendingRefresh(px, eyeY, pz, budgetMs, pendingPineRefresh);
}

export function chunkCount() {
  return chunkMeshes.size;
}
