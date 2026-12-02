// Dressed-pine render: garland bulb ropes + spinning tree-top stars.
// One global InstancedMesh per family (bulb 0.14 cubes, star 0.07 cubes,
// both unlit fog-free like master), rebuilt only when world/dress.js
// reports dirty, spun/pulsed every sim tick. Platforms ride along: the
// rebuild notes them back into world/dress.js for the physics pins.
import * as THREE from "three";
import {
  GARLAND_PER_PINE, STAR_CY, STAR_TOP, STAR_SPIN,
  dressEntries, garlandPathFor, trimDress, countUpperVisible,
  noteStarPlatforms,
} from "../world/dress.js";
import { pineSoilKey } from "../world/pines.js";

export const GARLAND_MAX = 40000;
export const STAR_MAX = 40000;

const STAR_STYLE = { cube: 0.07, grid: 8, R: 8.4, r: 3.5, relief: "diamond" };
const STAR_YELLOW = [
  [0.7, 0.48, 0.04], [1, 0.95, 0], [0.95, 0.76, 0],
  [1, 0.97, 0.5], [1, 0.98, 0.85], [0.55, 0.38, 0.05],
];

let sceneRef = null;
let garlandMesh = null;
let starMesh = null;
let garlandCount = 0;
let starCount = 0;
// Star recs for the spin: {x,y,z,phase,base}. Cubes rotate around the
// star centre by (angle + phase); base colors cached for the pulse.
let starRecs = [];
let starBase = null;
let starPhase = null;
let starAngle = 0;
let starPulseT = 0;
let starPulseClock = 0;

const dummy = new THREE.Object3D();
const tmpColor = new THREE.Color();

export function initDress(scene) {
  sceneRef = scene;
  // Preallocate both families at boot: the first dressed pine then pays
  // only its path+trim plus instance writes, never the ~15 MB buffer
  // and geometry build on its creation frame.
  ensureGarlandMesh();
  ensureStarMesh();
}

function ensureGarlandMesh() {
  if (garlandMesh) return;
  garlandMesh = new THREE.InstancedMesh(
    new THREE.BoxGeometry(0.14, 0.14, 0.14),
    new THREE.MeshBasicMaterial({ fog: false, toneMapped: false }),
    GARLAND_MAX);
  garlandMesh.frustumCulled = false;
  garlandMesh.visible = false;
  garlandMesh.count = 0;
  sceneRef.add(garlandMesh);
}

function ensureStarMesh() {
  if (starMesh) return;
  starMesh = new THREE.InstancedMesh(
    new THREE.BoxGeometry(STAR_STYLE.cube, STAR_STYLE.cube, STAR_STYLE.cube),
    new THREE.MeshBasicMaterial({ fog: false, toneMapped: false }),
    STAR_MAX);
  starMesh.frustumCulled = false;
  starMesh.visible = false;
  starMesh.count = 0;
  sceneRef.add(starMesh);
}

// Boot warmup: both meshes exist from initDress but stay hidden until the
// first dressed pine. Show one far-below instance for renderer.compile so
// the first garland/star pays no shader build; restore the empty state after.
let dressPrewarm = false;
export function prewarmDress() {
  ensureGarlandMesh();
  ensureStarMesh();
  dummy.position.set(0, -10000, 0);
  dummy.updateMatrix();
  for (const mesh of [garlandMesh, starMesh]) {
    mesh.visible = true;
    mesh.count = 1;
    mesh.setMatrixAt(0, dummy.matrix);
    mesh.instanceMatrix.needsUpdate = true;
    if (!mesh.instanceColor) {
      mesh.setColorAt(0, tmpColor.setRGB(1, 1, 1));
      mesh.instanceColor.needsUpdate = true;
    }
  }
  dressPrewarm = true;
}
export function clearDressPrewarm() {
  if (!dressPrewarm) return;
  for (const mesh of [garlandMesh, starMesh]) {
    mesh.visible = false;
    mesh.count = 0;
  }
  dressPrewarm = false;
}

function shadeColor(shade, out) {
  const t = STAR_YELLOW[shade] || STAR_YELLOW[0];
  return out.setRGB(t[0], t[1], t[2]);
}

// 5-branch diamond relief, master's buildStarShape on the single Diamant
// style: flat shaded plate plus a raised diamond boss.
function buildStarShape() {
  const st = STAR_STYLE;
  const seg = (Math.PI * 2) / 5;
  const G = st.grid, c = st.cube;
  const R2 = st.R * 0.72, r2 = st.r * 0.72;
  const relOf = (x, y) => {
    let rel = (Math.atan2(y, x) - Math.PI / 2) % seg;
    if (rel < 0) rel += seg;
    return rel;
  };
  const inside = (x, y, R, r) => {
    const d = Math.hypot(x, y);
    if (d > R) return false;
    const rel = relOf(x, y);
    const tri = 1 - Math.abs(rel - seg / 2) / (seg / 2);
    return d <= r + (R - r) * (1 - tri);
  };
  const cells = [];
  const put = (i, j, h, shade) => {
    for (let k = 1; k <= h; k++) {
      const s = k >= 3 ? 4 : k === 2 ? 3 : shade;
      cells.push({ dx: i * c, dy: j * c, dz: k * c, shade: s });
      cells.push({ dx: i * c, dy: j * c, dz: -k * c, shade: s });
    }
  };
  for (let i = -G; i <= G; i++) for (let j = -G; j <= G; j++) {
    if (!inside(i, j, st.R, st.r)) continue;
    const d = Math.hypot(i, j);
    const rel = relOf(i, j);
    const tri = 1 - Math.abs(rel - seg / 2) / (seg / 2);
    const axis = Math.min(rel, seg - rel);
    const side = rel < seg / 2 ? 1 : 2;
    const border = !inside(i + 1, j, st.R, st.r) || !inside(i - 1, j, st.R, st.r) ||
      !inside(i, j + 1, st.R, st.r) || !inside(i, j - 1, st.R, st.r);
    const mid = inside(i, j, R2, r2);
    const ctr = i === 0 && j === 0;
    cells.push({ dx: i * c, dy: j * c, dz: 0, shade: ctr ? 4 : border ? 0 : side });
    if (d <= 1.6) put(i, j, 3, 4);
    else if (d <= 2.6) put(i, j, 2, side);
    else if (mid && axis < seg * 0.1) put(i, j, 2, 3);
    else if (mid) put(i, j, 1, side);
  }
  return cells;
}

let starShape = null;

// Per-entry computed dress data (dimName -> soilKey -> {pts, hide, upper}):
// paths and trims only change on structural edits, so counting entries
// reuse them across reveal frames while the buffer rewrite and the star
// gates still run every dirty frame — pixels match the full recompute
// exactly. Newcomers and structural soils recompute (see the `changed`
// sets), stale soils drop on reconcile.
const dressCache = new Map(); // dimName -> Map<soil, data>

// Rebuild both meshes for one dimension. Birth reveal wraps bottom-up over
// the first second; the star spawns once the wrap lands (starT) and only
// while at least one top spire chunk still shows (upper). changed is the
// drained {all, soils, progress} set from world/dress.js (null/undefined =
// recompute everything, e.g. dimension travel). The star presence cache
// (refreshDressStars' gate) fuses into this pass off the same per-entry
// data, so paths and trims compute once instead of twice.
export function rebuildDressMeshes(dimName, changed) {
  ensureGarlandMesh();
  ensureStarMesh();
  const entries = [...dressEntries(dimName)];
  const live = new Set();
  for (const e of entries) live.add(pineSoilKey(dimName, e.x, e.y, e.z));
  let cache = dressCache.get(dimName);
  if (!cache) { cache = new Map(); dressCache.set(dimName, cache); }
  for (const k of [...cache.keys()]) if (!live.has(k)) cache.delete(k);
  const full = !changed || changed.all === true;
  const wanted = full || !changed ? null : new Set(changed.soils);
  const dataOf = (entry) => {
    const soil = pineSoilKey(dimName, entry.x, entry.y, entry.z);
    let d = cache.get(soil);
    if (!d || (wanted && wanted.has(soil))) {
      const grown = garlandPathFor(entry);
      const pts = grown.length > GARLAND_PER_PINE ? grown.slice(0, GARLAND_PER_PINE) : grown;
      const hide = trimDress(entry, pts);
      const upper = countUpperVisible(entry, pts, hide);
      d = { pts, hide, upper };
      cache.set(soil, d);
    }
    return d;
  };
  let n = 0;
  let starTotal = 0;
  const platforms = [];
  starRecs = [];
  const starCells = starShape ?? (starShape = buildStarShape());
  // Flicker guard: 0.5-unit grid hash, skip bulbs within 0.13 of an
  // accepted one (bulb is 0.14) — deterministic, no z-fight.
  const grid = new Map();
  const gridKey = (x, y, z) => Math.floor(x / 0.5) + "," + Math.floor(y / 0.5) + "," + Math.floor(z / 0.5);
  for (const entry of dressEntries(dimName)) {
    const { pts, hide, upper } = dataOf(entry);
    // Star presence cache, same gate as the render below (countdown
    // elapsed + at least one top spire chunk visible) — read by the
    // moon-snow gate. Countdown/break transitions always run a rebuild,
    // so the fused flag never goes stale.
    entry.star = entry.starT <= 0 && upper.some((cc) => cc > 0);
    const elapsed = 1.15 - entry.reveal;
    const rt = elapsed / 1;
    const revealY = rt >= 1 ? Infinity : (entry.y + entry.e + 1) + (entry.summit + 4.5 - (entry.y + entry.e + 1)) * Math.max(0, rt);
    for (let i = 0; i < pts.length; i++) {
      if (hide && hide.has(i)) continue;
      const b = pts[i];
      if (b.y > revealY) continue;
      const gk = gridKey(b.x, b.y, b.z);
      let clash = false;
      const cell = grid.get(gk);
      if (cell) {
        for (const q of cell) {
          if (Math.abs(q[0] - b.x) < 0.13 && Math.abs(q[1] - b.y) < 0.13 && Math.abs(q[2] - b.z) < 0.13) { clash = true; break; }
        }
      }
      if (clash) continue;
      if (!grid.get(gk)) grid.set(gk, []);
      grid.get(gk).push([b.x, b.y, b.z]);
      if (n >= GARLAND_MAX) break;
      dummy.position.set(b.x, b.y, b.z);
      dummy.rotation.set(0, 0, 0);
      dummy.updateMatrix();
      garlandMesh.setMatrixAt(n, dummy.matrix);
      garlandMesh.setColorAt(n, tmpColor.setRGB(b.r, b.g, b.b));
      n++;
    }
    if (n >= GARLAND_MAX) break;
    if (entry.starT > 0) continue;
    if (!upper.some((cc) => cc > 0)) continue;
    const cx = entry.x + 0.5, cy = entry.summit + STAR_CY, cz = entry.z + 0.5;
    platforms.push({ x: cx, top: cy + STAR_TOP, z: cz });
    const rec = { x: cx, y: cy, z: cz, phase: (entry.seed / 255) * Math.PI * 2, base: starTotal };
    for (const cc of starCells) {
      const idx = starTotal++;
      if (idx >= STAR_MAX) { starTotal = STAR_MAX; break; }
      dummy.position.set(cx + cc.dx, cy + cc.dy, cz + cc.dz);
      dummy.rotation.set(0, 0, 0);
      dummy.updateMatrix();
      starMesh.setMatrixAt(idx, dummy.matrix);
      starMesh.setColorAt(idx, shadeColor(cc.shade, tmpColor));
    }
    rec.count = starTotal - rec.base;
    starRecs.push(rec);
    if (starTotal >= STAR_MAX) break;
  }
  garlandCount = n;
  garlandMesh.count = n;
  garlandMesh.instanceMatrix.needsUpdate = true;
  if (garlandMesh.instanceColor) garlandMesh.instanceColor.needsUpdate = true;
  starCount = starTotal;
  starMesh.count = starCount;
  starMesh.instanceMatrix.needsUpdate = true;
  if (starMesh.instanceColor) starMesh.instanceColor.needsUpdate = true;
  // Base colors for the pulse (master's starBase/starPhase), preallocated
  // once: a rebuild formerly reallocated both arrays every dirty frame.
  if (!starBase || starBase.length < STAR_MAX * 3) {
    starBase = new Float32Array(STAR_MAX * 3);
    starPhase = new Float32Array(STAR_MAX);
  }
  for (let i = 0; i < starRecs.length; i++) {
    const rec = starRecs[i];
    let k = 0;
    for (const cc of starCells) {
      if (k >= rec.count) break;
      const idx = rec.base + k;
      shadeColor(cc.shade, tmpColor);
      starBase[idx * 3] = tmpColor.r;
      starBase[idx * 3 + 1] = tmpColor.g;
      starBase[idx * 3 + 2] = tmpColor.b;
      starPhase[idx] = rec.phase;
      k++;
    }
  }
  noteStarPlatforms(dimName, platforms);
  starPulseT = 0;
}

// World reset / dimension travel: drop the meshes with the state (the
// dirty flags clear with it, so nothing would rebuild them away) plus the
// per-entry computed cache, which the next rebuild reconciles anyway.
export function clearDressMeshes() {
  starRecs = [];
  garlandCount = 0;
  starCount = 0;
  dressCache.clear();
  if (garlandMesh) { garlandMesh.count = 0; garlandMesh.visible = false; }
  if (starMesh) { starMesh.count = 0; starMesh.visible = false; }
}

// Per-tick star motion: slow spin plus the glow pulse in sync with the
// garlands. Visibility follows the platform list (no platforms, no star).
export function tickDressStars(dt, active, dimName) {
  if (!starMesh || !garlandMesh) return;
  const show = dimName === "over" && starRecs.length > 0;
  starMesh.visible = show && starCount > 0;
  garlandMesh.visible = dimName === "over" && garlandCount > 0;
  if (!show || !active) return;
  starAngle += STAR_SPIN * dt;
  const starCells = starShape ?? (starShape = buildStarShape());
  for (const rec of starRecs) {
    const a = starAngle + rec.phase;
    const c = Math.cos(a), s = Math.sin(a);
    let k = 0;
    for (const cell of starCells) {
      if (k >= rec.count) break;
      const idx = rec.base + k;
      dummy.position.set(
        rec.x + cell.dx * c + cell.dz * s,
        rec.y + cell.dy,
        rec.z - cell.dx * s + cell.dz * c);
      dummy.rotation.set(0, 0, 0);
      dummy.updateMatrix();
      starMesh.setMatrixAt(idx, dummy.matrix);
      k++;
    }
  }
  starMesh.instanceMatrix.needsUpdate = true;
  // Glow pulse, decoupled at ~0.15 s like master.
  starPulseClock += dt;
  if (starPulseClock >= 0.15) {
    starPulseClock = 0;
    starPulseT += 0.15;
    for (let i = 0; i < starCount; i++) {
      const kk = 1 + 0.25 * Math.sin(starPulseT * 3.0 - starPhase[i] * 0.55);
      starMesh.setColorAt(i, tmpColor.setRGB(
        starBase[i * 3] * kk, starBase[i * 3 + 1] * kk, starBase[i * 3 + 2] * kk));
    }
    if (starMesh.instanceColor) starMesh.instanceColor.needsUpdate = true;
  }
}
