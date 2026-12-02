// Pines grown from soaked dirt after a mob handling.
//
// Rules (rewrite-style, three-free):
//   - Any DIRT that settles a soak_dirt reaction can grow a pine — no soil
//     shape guard. Eligibility is decided when a mob treats the block
//     (face-complete in soak.js), never at soak time, so every soaked block
//     stays assigned, walked, dwelled, then grows or blinks dry.
//   - At treatment: crowded (existing soak rule) first, then pine-eligible:
//     no other pine growth/planting within 1 block, plus a fitting crown
//     (dims draw m 3..max — 6 on the ground, 8 on celestial bodies —
//     trunk squat/lift). Failure blinks red and unsoaks like a crowded
//     block; success reserves the footprint and grows.
//   - Growth is progressive (trunk fast, one crown phase per 0.5 s) over
//     live voxels, overworld only. Every write goes through one helper:
//     protected cells persist (the growth skips them and continues above),
//     anything else is overwritten with the replaced block's associated
//     state cleared (glow, flower, soak, TNT — see world/clearcell.js).
//     Trunks still refuse live leaves and foreign foliage reservations;
//     foliage overwrites whatever stands there (own trunk cells excepted).
// Per-dimension state (growths, reservations, plantings) pauses with the
// dimension like runs/pending and survives retain-dimension portal trips.
import { AIR, DIRT, LOG, LEAVES, FLOWER } from "../core/blocks.js";
import { DIMENSION_KEYS, dim, getBlock, setBlock, key, isCellProtected, beginBulkWrite, endBulkWrite } from "../core/store.js";
import { clearCellState } from "./clearcell.js";
import { flowerPetalColors } from "./flowers.js";
import { recordBreak } from "../fx/debris.js";
import { snowZoneBodyAt } from "./planets.js";

// Trunk cells per second; each foliage phase lasts this long.
export const PINE_RATE = 40;
export const PINE_PHASE_TIME = 0.5;
export const PINE_MIN_M = 1;
export const PINE_MAX_M = 6;
// Crown levels on celestial bodies (Moon + planets): taller pines, master
// parity — the dress gate below decides, never the dimension.
export const PINE_BODY_MAX_M = 8;
// Max trunk lift above its natural height to clear a crown.
export const PINE_LIFT_MAX = 24;
// No other pine growth/planting within this Chebyshev distance.
export const PINE_SPACING = 1;

const fromKeys = (make) => Object.fromEntries(DIMENSION_KEYS.map((k) => [k, make()]));
// Cell key -> { o: owner soil key, f: foliage-only }.
const reserved = fromKeys(() => new Map());
// In-flight progressive growths per dimension.
const growths = fromKeys(() => []);
// Soils that completed a pine, per dimension (trunk-trunk spacing memory:
// live LOG scans can't tell planted trunks from builds).
const planted = fromKeys(() => new Map());
// Finished crowns awaiting dressing (drained by the caller, which owns the
// dress registry — keeps this module cycle-free).
const completed = fromKeys(() => []);

// Dress gate: one predicate for size, planting, and garlands — a soil in a
// body's snow zone (cap surface plus the air above/around it, never below
// the cap; same cylinder on the Moon and every planet). Planting itself
// stays DIRT-only on the ground (player-placed dirt included); the gate
// only dresses what grows up there.
export function pineBodyGate(x, y, z) {
  return snowZoneBodyAt(x, y, z) !== null;
}

export function pineSoilKey(dimName, x, y, z) {
  return dimName + "|" + key(x, y, z);
}

function pineCellKey(dimName, x, y, z) {
  return dimName + "|" + key(x, y, z);
}

// Crown layer widths, bottom-up without the apex: m <= 1 is apex + two 3x3
// levels, otherwise 1 plus paired runs widening from the base. Pure in m,
// so one frozen copy is shared (callers only read).
const widthsCache = new Map();
export function pineLayerWidths(m) {
  let ws = widthsCache.get(m);
  if (!ws) {
    if (m <= 1) ws = [1, 3, 3];
    else {
      ws = [1];
      for (let k = 1; k <= m; k++) {
        const w = 2 * k + 1;
        const n = 3 + Math.floor((m - k) / 2);
        for (let i = 0; i < n; i++) ws.push(w);
      }
    }
    Object.freeze(ws);
    widthsCache.set(m, ws);
  }
  return ws;
}

export function pineTrunkE0(m) {
  if (m <= 1) return 2;
  return Math.max(1, Math.round((pineLayerWidths(m).length - 1) / 4));
}

// Center-out square spiral over a (2h+1)^2 level, same rotational sense
// everywhere so the builder circles the tree level by level. Pure in h
// (h <= 8: levels, layers, and every pickPineDims attempt share them), so
// results memoize — callers only iterate.
const spiralCache = new Map();
export function pineSpiralOrder(h) {
  const hit = spiralCache.get(h);
  if (hit) return hit;
  const cells = [];
  const seen = new Set();
  const total = (2 * h + 1) * (2 * h + 1);
  let x = 0, z = 0;
  const dirs = [[1, 0], [0, 1], [-1, 0], [0, -1]];
  const take = (px, pz) => {
    if (Math.abs(px) > h || Math.abs(pz) > h) return;
    const k = px + "," + pz;
    if (seen.has(k)) return;
    seen.add(k);
    cells.push([px, pz]);
  };
  take(0, 0);
  for (let leg = 0; cells.length < total; leg++) {
    const d = dirs[leg % 4], len = (leg >> 1) + 1;
    for (let i = 0; i < len && cells.length < total; i++) { x += d[0]; z += d[1]; take(x, z); }
  }
  spiralCache.set(h, cells);
  return cells;
}

export function pineSummit(y, m, e) {
  return y + e + pineLayerWidths(m).length + 1;
}

// Full build order: trunk bottom-up, then the 1x1+3x3 core + apex, then
// alternating outer rings top-down / bottom-up. s tags the phase
// (0 = trunk, 3 = core, 5.. = rings). Pure in (x,y,z,m,e): every caller
// (fit scans, growth records, dress indexes, trims) rebuilds the same list
// independently, so one frozen copy per key is shared (bounded LRU).
// Callers only read cells — frozen to fail loudly otherwise.
const cellsCache = new Map();
const CELLS_CACHE_MAX = 64;
export function pineCellsFor(x, y, z, m, e) {
  const k = x + "," + y + "," + z + "," + m + "," + e;
  const hit = cellsCache.get(k);
  if (hit) {
    cellsCache.delete(k);
    cellsCache.set(k, hit);
    return hit;
  }
  const cells = pineCellsForUncached(x, y, z, m, e);
  for (const c of cells) Object.freeze(c);
  Object.freeze(cells);
  cellsCache.set(k, cells);
  if (cellsCache.size > CELLS_CACHE_MAX) {
    const oldest = cellsCache.keys().next();
    if (!oldest.done) cellsCache.delete(oldest.value);
  }
  return cells;
}
function pineCellsForUncached(x, y, z, m, e) {
  const cells = [];
  const ws = pineLayerWidths(m);
  const summit = pineSummit(y, m, e);
  const lMax = ws.length - 1;
  for (let cy = y + 1; cy <= y + e; cy++) cells.push({ x, y: cy, z, id: LOG, s: 0 });
  const layerCells = (l, rMin, rMax, s) => {
    const out = [];
    const h = (ws[l] - 1) / 2, ly = summit - 1 - l;
    for (const [ox, oz] of pineSpiralOrder(h)) {
      const r = Math.hypot(ox, oz);
      if (rMax <= 1) { if (r > rMax + 0.5) continue; }
      else if (r < rMin - 0.5 || r > rMax + 0.5) continue;
      if (((ox + oz) & 1) !== (l % 2)) continue;
      out.push({ x: x + ox, y: ly, z: z + oz, id: LEAVES, s });
    }
    return out;
  };
  for (let l = lMax; l >= 1; l--) cells.push(...layerCells(l, 0, 1, 3));
  cells.push({ x, y: summit - 1, z, id: LEAVES, s: 3 });
  cells.push({ x, y: summit, z, id: LEAVES, s: 3 });
  let topDown = true;
  for (let s = 5; s <= 2 * m + 1; s += 2) {
    const hs = (s - 1) / 2, ls = [];
    for (let l = 1; l <= lMax; l++) if (ws[l] >= s) ls.push(l);
    if (!topDown) ls.reverse();
    for (const l of ls) cells.push(...layerCells(l, hs, hs, s));
    topDown = !topDown;
  }
  return cells;
}

function pinePhaseCounts(cells) {
  const counts = {};
  for (const c of cells) counts[c.s] = (counts[c.s] || 0) + 1;
  return counts;
}

const DIRS6 = [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]];

function cellReserved(dimName, x, y, z, owner) {
  const rec = reserved[dimName]?.get(pineCellKey(dimName, x, y, z));
  return !!rec && rec.o !== owner;
}

function folReserved(dimName, x, y, z, owner) {
  const rec = reserved[dimName]?.get(pineCellKey(dimName, x, y, z));
  return !!rec && rec.o !== owner && rec.f;
}

function reserveCells(dimName, owner, cells) {
  const map = reserved[dimName];
  for (const c of cells) map.set(pineCellKey(dimName, c.x, c.y, c.z), { o: owner, f: c.id !== LOG });
}

function releaseOwner(dimName, owner) {
  const map = reserved[dimName];
  if (!map) return;
  for (const [k, rec] of map) if (rec.o === owner) map.delete(k);
}

// A fitting crown: every foliage cell needs free air plus a free-air shell
// (crowns never touch), trunks only refuse live leaves or foreign foliage
// reservations (trunks cross rock and foreign trunks, never a crown).
export function pineFits(x, y, z, m, e, owner, dimName = dim) {
  const cells = pineCellsFor(x, y, z, m, e);
  const own = new Set();
  for (const c of cells) own.add(key(c.x, c.y, c.z));
  for (const c of cells) {
    if (c.id === LOG) {
      if (getBlock(c.x, c.y, c.z) === LEAVES) return false;
      if (folReserved(dimName, c.x, c.y, c.z, owner)) return false;
      continue;
    }
    if (getBlock(c.x, c.y, c.z) !== AIR) return false;
    if (cellReserved(dimName, c.x, c.y, c.z, owner)) return false;
    for (const [dx, dy, dz] of DIRS6) {
      const nx = c.x + dx, ny = c.y + dy, nz = c.z + dz;
      if (own.has(key(nx, ny, nz))) continue;
      if (getBlock(nx, ny, nz) !== AIR) return false;
      if (cellReserved(dimName, nx, ny, nz, owner)) return false;
    }
  }
  return true;
}

function fitTrunkRange(x, y, z, m, eFrom, eMax, owner, dimName) {
  for (let e = eFrom; e <= eMax; e++) {
    if (!pineFits(x, y, z, m, e, owner, dimName)) continue;
    const eb = e + 2;
    if (eb <= eMax && pineFits(x, y, z, m, eb, owner, dimName)) return { m, e: eb };
    return { m, e };
  }
  return null;
}

// Crown draw: random m in 3..max at natural trunk, then squat, then lift;
// cramped fallback m = 2, last resort m = 1 with a tall trunk. max is 8 on
// celestial bodies (pineBodyGate), 6 on the ground. rand is injectable for
// headless determinism.
export function pickPineDims(x, y, z, owner, dimName = dim, rand = Math.random) {
  const maxM = pineBodyGate(x, y, z) ? PINE_BODY_MAX_M : PINE_MAX_M;
  const draw = [];
  for (let m = PINE_MIN_M + 2; m <= maxM; m++) draw.push(m);
  for (let i = draw.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    const t = draw[i]; draw[i] = draw[j]; draw[j] = t;
  }
  for (const m of draw) {
    const e0 = pineTrunkE0(m);
    if (pineFits(x, y, z, m, e0, owner, dimName)) return { m, e: e0 };
  }
  for (const m of draw) {
    const e0 = pineTrunkE0(m);
    for (let e = e0 - 1; e >= 1; e--) {
      if (pineFits(x, y, z, m, e, owner, dimName)) return { m, e };
    }
  }
  for (const m of draw) {
    const e0 = pineTrunkE0(m);
    const fit = fitTrunkRange(x, y, z, m, e0 + 1, e0 + PINE_LIFT_MAX, owner, dimName);
    if (fit) return fit;
  }
  {
    const m = PINE_MIN_M + 1;
    const e0 = pineTrunkE0(m);
    if (pineFits(x, y, z, m, e0, owner, dimName)) return { m, e: e0 };
    for (let e = e0 - 1; e >= 1; e--) {
      if (pineFits(x, y, z, m, e, owner, dimName)) return { m, e };
    }
    const fit = fitTrunkRange(x, y, z, m, e0 + 1, e0 + PINE_LIFT_MAX, owner, dimName);
    if (fit) return fit;
  }
  for (let m = PINE_MIN_M; m <= maxM; m++) {
    const e0 = pineTrunkE0(m);
    if (m === PINE_MIN_M) {
      if (pineFits(x, y, z, m, e0, owner, dimName)) return { m, e: e0 };
      for (let e = e0 - 1; e >= 1; e--) {
        if (pineFits(x, y, z, m, e, owner, dimName)) return { m, e };
      }
      const fit = fitTrunkRange(x, y, z, m, e0 + 1, e0 + PINE_LIFT_MAX + 64, owner, dimName);
      if (fit) return fit;
    } else {
      const fit = fitTrunkRange(x, y, z, m, e0 + PINE_LIFT_MAX + 1, e0 + PINE_LIFT_MAX + 64, owner, dimName);
      if (fit) return fit;
    }
  }
  return null;
}

// Spacing memory: another pine growth in flight or a completed planting
// within one block. Live soaked neighbours are covered by the soak crowded
// rule, grown voxels by the fit air shell — this only closes the sequential
// gap (a neighbour treated while this one grows, twin trunks the fit
// would perch).
function pineNearBlocked(dimName, x, y, z) {
  for (const g of growths[dimName] ?? []) {
    if (Math.abs(g.sx - x) <= PINE_SPACING && Math.abs(g.sy - y) <= PINE_SPACING && Math.abs(g.sz - z) <= PINE_SPACING) return true;
  }
  for (const p of planted[dimName]?.values() ?? []) {
    if (Math.abs(p.x - x) <= PINE_SPACING && Math.abs(p.y - y) <= PINE_SPACING && Math.abs(p.z - z) <= PINE_SPACING) return true;
  }
  return false;
}

// Treatment-time eligibility (overworld only): spacing memory plus a
// fitting crown. No soil-shape guard by design — any dirt can try.
export function pineEligible(dimName, x, y, z, rand = Math.random) {
  if (dimName !== "over") return { ok: false };
  if (getBlock(x, y, z) !== DIRT) return { ok: false };
  if (pineNearBlocked(dimName, x, y, z)) return { ok: false };
  const owner = pineSoilKey(dimName, x, y, z);
  const dims = pickPineDims(x, y, z, owner, dimName, rand);
  if (!dims) return { ok: false };
  return { ok: true, dims };
}

// Dry-tick fast path for a face-complete draw: the stored dims revalidate
// with a single fit (dirt base, spacing memory, same crown) instead of a
// full pickPineDims cascade. Returns the dims when they still fit, else
// null — the caller falls back to the full scan, so a surviving fit keeps
// its draw and every other case reads exactly like a fresh check.
export function pineRefit(dimName, x, y, z, dims) {
  if (!dims || dimName !== "over") return null;
  if (getBlock(x, y, z) !== DIRT) return null;
  if (pineNearBlocked(dimName, x, y, z)) return null;
  const owner = pineSoilKey(dimName, x, y, z);
  if (!pineFits(x, y, z, dims.m, dims.e, owner, dimName)) return null;
  return dims;
}

// One pine write (stump, trunk, foliage): protected cells persist — the
// growth skips them and continues above. Anything else is overwritten with
// the replaced block's associated state cleared (glow, flower, soak, TNT
// via the wired hook). Overwriting a non-air cell records it for the frame's
// debris flush (a crown crushing a placement reads as a break).
// Returns true when the voxel was written.
function writePineCell(dimName, x, y, z, id) {
  if (isCellProtected(x, y, z, dimName)) return false;
  const old = getBlock(x, y, z);
  // A crushed bloom carries its petal hues — read before the clear below
  // drops the variant, like every other break path.
  const bloomHues = old === FLOWER ? flowerPetalColors(x, y, z) : null;
  if (old !== id) clearCellState(x, y, z, old);
  if (old !== AIR && old !== id) recordBreak(x, y, z, old, { colors: bloomHues, cause: "pine" });
  setBlock(x, y, z, id);
  return true;
}

// Start a progressive growth: the soil becomes the stump at once, the rest
// of the cells file out in build order. Reserves the footprint until done.
export function pineStartGrowth(dimName, x, y, z, dims) {
  if (getBlock(x, y, z) !== DIRT) return null;
  const owner = pineSoilKey(dimName, x, y, z);
  const cells = pineCellsFor(x, y, z, dims.m, dims.e);
  if (!cells.length) return null;
  reserveCells(dimName, owner, cells);
  if (!writePineCell(dimName, x, y, z, LOG)) {
    releaseOwner(dimName, owner);
    return null;
  }
  const g = {
    cells, idx: 0, acc: 0, dims, sx: x, sy: y, sz: z,
    owner, phaseCounts: pinePhaseCounts(cells),
    trunkKeys: new Set(cells.filter((c) => c.id === LOG).map((c) => key(c.x, c.y, c.z))),
  };
  growths[dimName].push(g);
  return g;
}

// Advance the current dimension's growths. Returns touched voxels for the
// mesher refresh. A dug-out stump aborts its growth (reservation freed,
// no planting recorded).
export function tickPineGrowths(dt, dimName = dim) {
  const list = growths[dimName];
  if (!list?.length) return [];
  // One revision bump for the whole tick (see store.js bulk guard): a phase
  // writes several cells per frame, and per-cell bumps invalidate every
  // revision-keyed cache (soak tours, mob legs) on every cell.
  beginBulkWrite();
  try {
  const touched = [];
  for (let gi = list.length - 1; gi >= 0; gi--) {
    const g = list[gi];
    if (getBlock(g.sx, g.sy, g.sz) !== LOG) {
      releaseOwner(dimName, g.owner);
      list.splice(gi, 1);
      continue;
    }
    const cur = g.cells[g.idx];
    const rate = !cur || cur.s === 0 ? PINE_RATE : (g.phaseCounts[cur.s] || 1) / PINE_PHASE_TIME;
    g.acc += dt * rate;
    let n = Math.floor(g.acc);
    g.acc -= n;
    while (n-- > 0 && g.idx < g.cells.length) {
      const c = g.cells[g.idx++];
      if (c.y < 0) continue;
      if (c.id === LOG) {
        if (getBlock(c.x, c.y, c.z) === LEAVES) continue;
        if (folReserved(dimName, c.x, c.y, c.z, g.owner)) continue;
        if (!writePineCell(dimName, c.x, c.y, c.z, LOG)) continue;
        touched.push([c.x, c.y, c.z]);
      } else {
        if (cellReserved(dimName, c.x, c.y, c.z, g.owner)) continue;
        // Own trunk cells persist (trunk-first build order): foliage only
        // ever overwrites foreign or grown content, with cleanup.
        if (g.trunkKeys.has(key(c.x, c.y, c.z))) continue;
        if (!writePineCell(dimName, c.x, c.y, c.z, LEAVES)) continue;
        touched.push([c.x, c.y, c.z]);
      }
    }
    if (g.idx >= g.cells.length) {
      releaseOwner(dimName, g.owner);
      planted[dimName].set(g.owner, { x: g.sx, y: g.sy, z: g.sz });
      completed[dimName].push({ x: g.sx, y: g.sy, z: g.sz, m: g.dims.m, e: g.dims.e });
      list.splice(gi, 1);
    }
  }
  return touched;
  } finally {
    endBulkWrite();
  }
}

export function pineGrowthsPending(dimName = dim) {
  return growths[dimName]?.length ?? 0;
}

// Drain finished crowns (x, y, z, m, e) for dressing. The caller registers
// them; growths stay pairable with the dress registry without a cycle.
export function takeCompletedPines(dimName = dim) {
  const list = completed[dimName];
  if (!list?.length) return [];
  return list.splice(0);
}

// Drop a dimension's pine state (regenerate travel, world reset).
export function clearPinesDim(name) {
  reserved[name]?.clear();
  if (growths[name]) growths[name].length = 0;
  planted[name]?.clear();
  if (completed[name]) completed[name].length = 0;
}

export function resetPines() {
  for (const name of DIMENSION_KEYS) clearPinesDim(name);
}
