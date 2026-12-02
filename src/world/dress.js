// Dressed pines: garland light ropes + tree-top star on celestial bodies.
// Three-free state (plain maps) like world/flowers.js; geometry and meshes
// live in render/dress.js. Master parity, unified on rewrite geometry:
//
//   - One registry per dimension: soilKey -> {x,y,z,body,m,e,summit,seed,
//     reveal, starT} plus a per-soil broken-cell set, filled at growth
//     completion (tickPineGrowths) only for soils in a body's snow zone —
//     ground pines grow bare, exactly like master.
//   - Garland paths derive from pure pine geometry (pineCellsFor widths,
//     pineSummit, the rewrite checkerboard parity), never live voxels, so
//     broken stays broken; touch tests read live LEAVES.
//   - Trim is master's garlandTrimSet atom-for-atom on rewrite cells: a
//     broken touched block drops its strictly-contained bulbs plus the two
//     incident floating chunks, closure floods both ways, growth-gap
//     orphans group by anchor adjacency (<= 5 hide), spire tails are
//     inseverable. Breaking an untouched block changes nothing.
//   - The star hangs on the 4 top spire chunks only: it drops once all 4
//     terminal chunks are broken (countUpperVisible), never from summit,
//     helix, closure or float damage.
import { AIR, LOG, LEAVES } from "../core/blocks.js";
import { DIMENSION_KEYS, getBlock, key } from "../core/store.js";
import { hash2 } from "../core/noise.js";
import { pineCellsFor, pineLayerWidths, pineSoilKey, pineSummit } from "./pines.js";
import { snowZoneBodyAt } from "./planets.js";

export const GARLAND_STEP = 0.22;
export const GARLAND_PER_PINE = 15000;
export const GARLAND_TOUCH_D = 0.43;
export const GARLAND_REVEAL_T = 1.15;
export const STAR_DELAY_T = 1.0;
export const SPIRE_H = 4.0;
export const SPIRE_TURNS = 2;

export const STRANDS = [
  { dir: 1, off: 0, rgb: [0.1, 0.35, 1] },
  { dir: 1, off: Math.PI, rgb: [1, 0.08, 0.08] },
  { dir: -1, off: Math.PI / 4, rgb: [0.05, 1, 0.25] },
  { dir: -1, off: Math.PI + Math.PI / 4, rgb: [1, 0.95, 0] },
];

let dressSeed = 1;
export function setDressSeed(s) {
  dressSeed = s | 0;
}

const fromKeys = (make) => Object.fromEntries(DIMENSION_KEYS.map((k) => [k, make()]));
// soilKey -> entry; soilKey -> Set("cx,cy,cz"); cellKey -> soilKey.
const dressed = fromKeys(() => new Map());
const dressBroken = fromKeys(() => new Map());
const dressCells = fromKeys(() => new Map());
// Per-dimension dirty state: structural changes (register/unregister)
// invalidate every entry, breaks only their own soil, reveal/star
// countdowns only mark progress. The render pass recomputes paths/trims
// solely for structural soils and reuses cached results for the rest —
// a counting pine rewrites instance matrices with a fresh reveal gate but
// never repays path+trim, so the 1.15 s reveal costs no per-frame storm.
const dressDirty = fromKeys(() => ({ all: false, soils: new Set(), prog: new Set() }));

function markDirty(dimName, soil, kind) {
  if (soil === undefined) dressDirty[dimName].all = true;
  else if (kind === "prog") dressDirty[dimName].prog.add(soil);
  else dressDirty[dimName].soils.add(soil);
}

// Drained per-soil dirty set for the incremental render rebuild: { all,
// soils, progress } — all means recompute every entry, soils recompute
// paths/trims (plus uncached newcomers), progress reuses cached paths and
// only rewrites matrices with the new reveal gate.
export function takeDressDirtySoils(dimName) {
  const d = dressDirty[dimName];
  const out = { all: !!d?.all, soils: d ? [...d.soils] : [], progress: d ? [...d.prog] : [] };
  if (d) { d.all = false; d.soils.clear(); d.prog.clear(); }
  return out;
}

export function dressEntries(dimName) {
  return dressed[dimName]?.values() ?? [][Symbol.iterator]();
}

// Register a finished pine for dressing. No-op off-body (ground pines stay
// bare). Called once at growth completion, like master's registerPlantedPine.
export function registerDress(dimName, x, y, z, m, e) {
  const zone = snowZoneBodyAt(x, y, z);
  if (!zone) return null;
  const soil = pineSoilKey(dimName, x, y, z);
  if (dressed[dimName].has(soil)) return dressed[dimName].get(soil);
  const entry = {
    dim: dimName, x, y, z, m, e,
    body: zone.key,
    summit: pineSummit(y, m, e),
    seed: Math.floor(hash2(x, z, dressSeed + 4242) * 255),
    reveal: GARLAND_REVEAL_T,
    starT: STAR_DELAY_T,
    star: false,
  };
  dressed[dimName].set(soil, entry);
  dressBroken[dimName].set(soil, new Set());
  const idx = dressCells[dimName];
  idx.set(dimName + "|" + key(x, y, z), soil);
  for (const c of pineCellsFor(x, y, z, m, e)) idx.set(dimName + "|" + key(c.x, c.y, c.z), soil);
  markDirty(dimName);
  return entry;
}

function unregisterDress(dimName, soil) {
  const entry = dressed[dimName].get(soil);
  if (!entry) return;
  dressed[dimName].delete(soil);
  dressBroken[dimName].delete(soil);
  const idx = dressCells[dimName];
  for (const [k, v] of idx) if (v === soil) idx.delete(k);
  markDirty(dimName);
}

// A LOG/LEAVES break (hand or blast, bid known before the clear): soil loss
// unregisters the whole dressing, any other dressed cell is remembered for
// the span trim. Returns true when the break touched a dressed pine.
export function dressNoteBreak(dimName, x, y, z, bid) {
  if (bid !== LOG && bid !== LEAVES) return false;
  const soil = dressCells[dimName]?.get(dimName + "|" + key(x, y, z));
  if (!soil) return false;
  const entry = dressed[dimName].get(soil);
  if (!entry) return false;
  if (x === entry.x && y === entry.y && z === entry.z) {
    unregisterDress(dimName, soil);
    return true;
  }
  dressBroken[dimName].get(soil)?.add(x + "," + y + "," + z);
  markDirty(dimName, soil);
  return true;
}

// Sim-time reveal/star countdowns (pause-safe, unlike master's wall clock).
// Render reads entry.reveal for the bottom-up wrap and entry.starT for the
// star spawn gate. Counting entries mark progress only — settled ones and
// their cached paths rebuild nothing.
export function tickDress(dt, dimName) {
  for (const entry of dressed[dimName]?.values() ?? []) {
    if (entry.reveal > 0 || entry.starT > 0) {
      if (entry.reveal > 0) entry.reveal = Math.max(0, entry.reveal - dt);
      if (entry.starT > 0) entry.starT = Math.max(0, entry.starT - dt);
      markDirty(dimName, pineSoilKey(dimName, entry.x, entry.y, entry.z), "prog");
    }
  }
}

// Crown radius at height: linear interpolation over the layer widths plus
// the helix float offset, like master's garlandRadiusAt.
function radiusAt(m, summit, Y) {
  const ws = pineLayerWidths(m);
  const f = summit - 1 - Y;
  if (f >= 1 && f < ws.length) {
    const l0 = Math.min(Math.floor(f), ws.length - 2);
    const t = f - l0;
    return (((ws[l0] - 1) / 2) * (1 - t) + ((ws[l0 + 1] - 1) / 2) * t) + 0.6;
  }
  return 1.2;
}

function anchorFor(p, m, summit, trunkTop, bx, by, bz) {
  if (by > summit + 0.5) return [p.x, summit, p.z];
  if (by <= trunkTop + 0.5) return [p.x, Math.floor(by), p.z];
  const dx = bx - (p.x + 0.5), dz = bz - (p.z + 0.5);
  const d = Math.hypot(dx, dz);
  if (d < 1e-6) return [p.x, Math.floor(by), p.z];
  const r = radiusAt(m, summit, by) - 0.4;
  return [Math.floor(p.x + 0.5 + (dx / d) * r), Math.floor(by), Math.floor(p.z + 0.5 + (dz / d) * r)];
}

// Parity snap to actually-placed leaves (rewrite checkerboard), so garlands
// are born complete and break 1:1 with the voxels.
function anchorStrict(p, m, summit, trunkTop, bx, by, bz) {
  const [ax, ay, az] = anchorFor(p, m, summit, trunkTop, bx, by, bz);
  if (ax === p.x && az === p.z) return [ax, ay, az];
  if (ay > summit + 0.5) return [ax, ay, az];
  const l = summit - 1 - ay;
  const ox = ax - p.x, oz = az - p.z;
  if (((ox + oz) & 1) === (((l % 2) + 2) % 2)) return [ax, ay, az];
  if (Math.abs(ox) >= Math.abs(oz)) return [ax - Math.sign(ox), ay, az];
  return [ax, ay, az - Math.sign(oz)];
}

function strictlyContains(bx, by, bz, cx, cy, cz) {
  return Math.abs(bx - (cx + 0.5)) <= GARLAND_TOUCH_D &&
    Math.abs(by - (cy + 0.5)) <= GARLAND_TOUCH_D &&
    Math.abs(bz - (cz + 0.5)) <= GARLAND_TOUCH_D;
}

// Full bulb path for one dressed pine: 4 counter-winding spirals (2 CW +
// 2 CCW) from a tucked-in base through the helix to the spire top.
export function garlandPathFor(entry) {
  const { x: px, y: py, z: pz, m, summit } = entry;
  const pts = [];
  const yBase = py + entry.e + 1;
  const a0 = (entry.seed / 255) * Math.PI * 2;
  const k = (Math.PI * 2) / 3;
  const at = (s, Y) => {
    const r = radiusAt(m, summit, Y);
    const a = a0 + s.off + s.dir * Y * k;
    return [px + 0.5 + Math.cos(a) * r, Y + 0.15, pz + 0.5 + Math.sin(a) * r];
  };
  const trunkTop = py + entry.e;
  for (let si = 0; si < STRANDS.length; si++) {
    const s = STRANDS[si];
    // Tuck-in: march from the floating base toward the trunk axis; the
    // first contained point seeds bulbs every step back outward.
    const base = at(s, yBase);
    let dd = -1;
    for (let step = 0; step < 18; step++) {
      const d = step * 0.11;
      const t = d / Math.max(1e-6, Math.hypot(base[0] - (px + 0.5), base[2] - (pz + 0.5)));
      const qx = base[0] + (px + 0.5 - base[0]) * Math.min(1, t);
      const qz = base[2] + (pz + 0.5 - base[2]) * Math.min(1, t);
      let inside = false;
      const cx0 = Math.floor(qx), cy0 = Math.floor(base[1]), cz0 = Math.floor(qz);
      for (let a = -1; a <= 1 && !inside; a++) for (let b = -1; b <= 1 && !inside; b++) {
        for (let c = -1; c <= 1 && !inside; c++) {
          if (getBlock(cx0 + a, cy0 + b, cz0 + c) === LEAVES &&
            strictlyContains(qx, base[1], qz, cx0 + a, cy0 + b, cz0 + c)) inside = true;
        }
      }
      if (inside) { dd = d; break; }
    }
    if (dd >= 0) {
      for (let d = dd; d > 0.05; d -= GARLAND_STEP) {
        const t = d / Math.max(1e-6, Math.hypot(base[0] - (px + 0.5), base[2] - (pz + 0.5)));
        const qx = base[0] + (px + 0.5 - base[0]) * Math.min(1, t);
        const qz = base[2] + (pz + 0.5 - base[2]) * Math.min(1, t);
        const [ax, ay, az] = anchorStrict(entry, m, summit, trunkTop, qx, base[1], qz);
        pts.push({ x: qx, y: base[1], z: qz, ax, ay, az, r: s.rgb[0], g: s.rgb[1], b: s.rgb[2], run: si });
        if (pts.length >= GARLAND_PER_PINE) return pts;
      }
    }
    // Helix: arc-length resample from the base to the spire foot.
    let prev = at(s, yBase), arc = 0, next = GARLAND_STEP;
    for (let Y = yBase + 0.1; Y <= summit + 0.2; Y += 0.1) {
      const cur = at(s, Y);
      const seg = Math.hypot(cur[0] - prev[0], cur[1] - prev[1], cur[2] - prev[2]);
      arc += seg;
      while (arc >= next && pts.length < GARLAND_PER_PINE) {
        const t = (next - (arc - seg)) / Math.max(1e-9, seg);
        const qx = prev[0] + (cur[0] - prev[0]) * t;
        const qy = prev[1] + (cur[1] - prev[1]) * t;
        const qz = prev[2] + (cur[2] - prev[2]) * t;
        const [ax, ay, az] = anchorStrict(entry, m, summit, trunkTop, qx, qy, qz);
        pts.push({ x: qx, y: qy, z: qz, ax, ay, az, r: s.rgb[0], g: s.rgb[1], b: s.rgb[2], run: si });
        next += GARLAND_STEP;
      }
      prev = cur;
      if (pts.length >= GARLAND_PER_PINE) return pts;
    }
    // Spire: two turns tapering to the axis, continuous resample.
    const Y0 = summit + 0.2;
    const r0 = radiusAt(m, summit, Y0);
    const aStart = a0 + s.off + s.dir * (summit + 0.2) * k;
    prev = at(s, summit + 0.2);
    for (let h = 0.1; h <= SPIRE_H + 1e-9; h += 0.1) {
      const a = aStart + s.dir * ((SPIRE_TURNS * Math.PI * 2) / SPIRE_H) * h;
      const r = r0 + (0.2 - r0) * (h / SPIRE_H);
      const cur = [px + 0.5 + Math.cos(a) * r, Y0 + 0.15 + h, pz + 0.5 + Math.sin(a) * r];
      const seg = Math.hypot(cur[0] - prev[0], cur[1] - prev[1], cur[2] - prev[2]);
      arc += seg;
      while (arc >= next && pts.length < GARLAND_PER_PINE) {
        const t = (next - (arc - seg)) / Math.max(1e-9, seg);
        const qx = prev[0] + (cur[0] - prev[0]) * t;
        const qy = prev[1] + (cur[1] - prev[1]) * t;
        const qz = prev[2] + (cur[2] - prev[2]) * t;
        const [ax, ay, az] = anchorStrict(entry, m, summit, trunkTop, qx, qy, qz);
        pts.push({ x: qx, y: qy, z: qz, ax, ay, az, r: s.rgb[0], g: s.rgb[1], b: s.rgb[2], run: si });
        next += GARLAND_STEP;
      }
      prev = cur;
      if (pts.length >= GARLAND_PER_PINE) return pts;
    }
  }
  return pts;
}

// Trim set, master's garlandTrimSet on rewrite cells: strict containment
// defines touch; a broken touched block drops its segment plus the two
// incident floating chunks; closure floods both ways past null-touch bulbs
// (spire tails and tip-sourced spans excluded); growth-gap orphans group by
// anchor adjacency and hide at <= 5. Returns a Set of hidden indices, or
// null when everything shows.
export function trimDress(entry, pts) {
  const dimName = entry.dim ?? "over";
  const soil = pineSoilKey(dimName, entry.x, entry.y, entry.z);
  const broken = dressBroken[dimName]?.get(soil) ?? new Set();
  // Prune healed cells: a recorded break whose block stands again forgets.
  for (const bk of [...broken]) {
    const [cx, cy, cz] = bk.split(",").map(Number);
    if (getBlock(cx, cy, cz) !== AIR) broken.delete(bk);
  }
  const live = (k) => broken.has(k);
  // Leaf cells of this crown that still stand (or are recorded broken —
  // spans keyed on the removed block still match).
  const leaves = [];
  for (const c of pineCellsFor(entry.x, entry.y, entry.z, entry.m, entry.e)) {
    if (c.id !== LEAVES) continue;
    const k = c.x + "," + c.y + "," + c.z;
    if (getBlock(c.x, c.y, c.z) === LEAVES || live(k)) leaves.push(c);
  }
  const touch = new Array(pts.length).fill(null);
  for (let i = 0; i < pts.length; i++) {
    const b = pts[i];
    for (const c of leaves) {
      if (strictlyContains(b.x, b.y, b.z, c.x, c.y, c.z)) { touch[i] = c.x + "," + c.y + "," + c.z; break; }
    }
  }
  const summit = entry.summit;
  const tipKeys = new Set();
  for (const k of broken) {
    const [cx, cy, cz] = k.split(",").map(Number);
    if (cx === entry.x && cz === entry.z && cy >= summit - 1) tipKeys.add(k);
  }
  const hide = new Set();
  const tipSourced = new Set();
  // Anchor grouping governs floating bulbs only (null touch, anchor never
  // solid, anchor not itself broken): strictly-contained bulbs live and die
  // with their block through the span rule, and bulbs floating past a
  // broken cell are left to the span/closure.
  const byAnchor = new Map();
  for (let i = 0; i < pts.length; i++) {
    const b = pts[i];
    if (b.y > summit + 0.2) continue;
    if (touch[i] !== null) continue;
    if (getBlock(b.ax, b.ay, b.az) !== AIR) continue;
    const k = b.ax + "," + b.ay + "," + b.az;
    if (live(k)) continue;
    if (!byAnchor.has(k)) byAnchor.set(k, []);
    byAnchor.get(k).push(i);
  }
  // Span rule, per run: a broken touched block drops its segment plus the
  // non-contained bulbs left and right, up to (excluding) the next
  // strictly-contained bulb. Tip-sourced spans never seed the closure.
  if (broken.size) {
    const brokenKeys = new Set(broken);
    if (brokenKeys.size) {
      let runStart = 0;
      const flushRun = (s, e) => {
        if (s > e || !pts.length) return;
        const segs = [];
        let cs = s, ck = touch[s];
        for (let i = s + 1; i <= e; i++) {
          if (touch[i] !== ck) { segs.push({ k: ck, s: cs, e: i - 1 }); cs = i; ck = touch[i]; }
        }
        segs.push({ k: ck, s: cs, e });
        for (const g of segs) {
          if (g.k === null || g.k === undefined || !brokenKeys.has(g.k)) continue;
          let lo = g.s, hi = g.e;
          while (lo - 1 >= s) {
            const tk = touch[lo - 1];
            if (tk !== null && tk !== g.k) break;
            lo--;
          }
          while (hi + 1 <= e) {
            const tk = touch[hi + 1];
            if (tk !== null && tk !== g.k) break;
            hi++;
          }
          for (let i = lo; i <= hi; i++) {
            hide.add(i);
            if (tipKeys.has(g.k)) tipSourced.add(i);
          }
        }
      };
      for (let i = 1; i <= pts.length; i++) {
        if (i === pts.length || pts[i].run !== pts[runStart].run) {
          flushRun(runStart, i - 1);
          runStart = i;
        }
      }
    }
  }
  // Closure: no removed bulb may border a surviving non-intersecting
  // neighbour on its run. Strict bulbs stop the flood; spire tails and
  // tip-sourced spans never seed it.
  if (hide.size && pts.length) {
    const isSpire = (idx) => pts[idx].y > summit + 0.2;
    const flushClose = (s, e) => {
      for (let i = s + 1; i <= e; i++) {
        if (!hide.has(i) && touch[i] === null && !isSpire(i) && !isSpire(i - 1) && hide.has(i - 1) && !tipSourced.has(i - 1)) hide.add(i);
      }
      for (let i = e - 1; i >= s; i--) {
        if (!hide.has(i) && touch[i] === null && !isSpire(i) && !isSpire(i + 1) && hide.has(i + 1) && !tipSourced.has(i + 1)) hide.add(i);
      }
    };
    let vs = 0;
    for (let i = 1; i <= pts.length; i++) {
      if (i === pts.length || pts[i].run !== pts[vs].run) { flushClose(vs, i - 1); vs = i; }
    }
  }
  // Float: growth-gap orphans grouped by 26-adjacency hide at <= 5.
  if (byAnchor.size) {
    const keyOf = (x, y, z) => x + "," + y + "," + z;
    const visited = new Set();
    for (const [ak] of byAnchor) {
      if (visited.has(ak)) continue;
      const [ax, ay, az] = ak.split(",").map(Number);
      const comp = [];
      const stack = [[ax, ay, az]];
      visited.add(ak);
      while (stack.length) {
        const [cx, cy, cz] = stack.pop();
        const members = byAnchor.get(keyOf(cx, cy, cz));
        if (members) for (const i of members) comp.push(i);
        for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) for (let dz = -1; dz <= 1; dz++) {
          if (!dx && !dy && !dz) continue;
          const nk = keyOf(cx + dx, cy + dy, cz + dz);
          if (!visited.has(nk) && byAnchor.has(nk)) { visited.add(nk); stack.push([cx + dx, cy + dy, cz + dz]); }
        }
      }
      if (comp.length && comp.length <= 5) for (const i of comp) hide.add(i);
    }
  }
  return hide.size ? hide : null;
}

export const STAR_SPIN = 0.5;
export const STAR_PLATFORM_R = 0.75;
export const STAR_CY = 5.0;
export const STAR_TOP = 0.65;

// Rideable platforms, written back by render/dress.js on every rebuild
// (world state stays three-free: the render pass owns the mesh recs).
const starPlatforms = fromKeys(() => []);
export function noteStarPlatforms(dimName, list) {
  starPlatforms[dimName] = list;
}
export function starPlatformAt(dimName, x, z, r) {
  const list = starPlatforms[dimName];
  if (!list) return null;
  for (const p of list) {
    const dx = x - p.x, dz = z - p.z;
    if (dx * dx + dz * dz <= r * r) return p;
  }
  return null;
}
// Star pin query, master-parity: falling bodies within the sticky radius
// and the [top-3, top+0.6] window (riders hold a tighter floor) land on
// the platform. Returns the platform or null; callers pin + revolve.
export function starRidePin(dimName, x, y, z, vy, riding) {
  if ((vy ?? 0) > 0.5) return null;
  const p = starPlatformAt(dimName, x, z, riding ? STAR_PLATFORM_R + 0.25 : STAR_PLATFORM_R);
  if (!p) return null;
  const lo = riding ? p.top - 0.5 : p.top - 3;
  if (y < lo || y > p.top + 0.6) return null;
  return p;
}
// Co-rotation with the visual star (same formula as the mesh spin).
export function starRevolve(x, z, cx, cz, dt) {
  const a = STAR_SPIN * dt;
  const ox = x - cx, oz = z - cz;
  const c = Math.cos(a), s = Math.sin(a);
  return [cx + ox * c + oz * s, cz - ox * s + oz * c];
}

// Visible upper-spire bulbs per run: the star hangs on these 4 terminal
// chunks and drops once all 4 are gone.
export function countUpperVisible(entry, pts, hide) {
  const n = [0, 0, 0, 0];
  for (let i = 0; i < pts.length; i++) {
    if (hide && hide.has(i)) continue;
    if (pts[i].y > entry.summit + 0.2) n[pts[i].run] = (n[pts[i].run] || 0) + 1;
  }
  return n;
}

// Star presence cache: same gate as the render (countdown elapsed + at
// least one top spire chunk still visible). Recomputed only on dress
// dirty — never per frame — and read by the moon-snow gate.
export function refreshDressStars(dimName) {
  for (const entry of dressed[dimName]?.values() ?? []) {
    if (entry.starT > 0) { entry.star = false; continue; }
    const pts = garlandPathFor(entry);
    entry.star = countUpperVisible(entry, pts, trimDress(entry, pts)).some((n) => n > 0);
  }
}

// Star presence per body: entries with a shown star, grouped by the body
// recorded at registration — the unified snow gate (>= 1 shown star on a
// body <=> snow on that body), Moon and planets through one rule.
export function starBodies(dimName) {
  const out = new Map();
  for (const entry of dressed[dimName]?.values() ?? []) {
    if (!entry.star) continue;
    out.set(entry.body, (out.get(entry.body) ?? 0) + 1);
  }
  return out;
}

// Moon snow rule: at least one shown star on a Moon-soil pine.
export function hasMoonStar(dimName) {
  return (starBodies(dimName).get("moon") ?? 0) > 0;
}

// Drop a dimension's dress state (regenerate travel, world reset).
export function clearDressDim(name) {
  dressed[name]?.clear();
  dressBroken[name]?.clear();
  dressCells[name]?.clear();
  if (dressDirty[name]) { dressDirty[name].all = false; dressDirty[name].soils.clear(); dressDirty[name].prog.clear(); }
}

export function resetDress() {
  for (const name of DIMENSION_KEYS) clearDressDim(name);
}
