// Audit scenes: adversarial terrain + herds for the locomotion harness.
// Each scene builds voxels in the "over" store and returns its mobs (plus an
// optional per-tick driver). Feet stand on top of the floor (floor y = 0 →
// feet y = 1 unless stated).
import { KINDS } from "../kinds.mjs";
import { STONE, GRASS, WATER, LOG, AIR, FLOWER } from "../../../../src/core/blocks.js";
import { setDimension, resetWorld, setBlock, getBlock } from "../../../../src/core/store.js";
import { aabbIntersectsSolid, hasSupport, groundBelow, NO_EXPIRY } from "../../../../src/mobs/step.js";
import { liquidOverlapAt } from "../../../../src/mobs/liquidcolumn.js";
import { worstPairPenAt, SEP_GAP } from "../../../../src/mobs/collide.js";
import { assignNav, clearNav } from "../../../../src/mobs/nav.js";
import { createTarget } from "../../../../src/mobs/targets.js";
import { makeFarmMob, mulberry32 } from "./harness.mjs";
import { LIVESTOCK_SPECS, specCircles } from "../../../../src/mobs/livestock.js";

function fresh() {
  resetWorld("over");
  setDimension("over");
}

function fill(x0, y0, z0, x1, y1, z1, id) {
  for (let x = Math.min(x0, x1); x <= Math.max(x0, x1); x++)
    for (let y = Math.min(y0, y1); y <= Math.max(y0, y1); y++)
      for (let z = Math.min(z0, z1); z <= Math.max(z0, z1); z++) setBlock(x, y, z, id);
}

// Fenced flat field: floor at y = 0, ring 2 high.
function field(x0, z0, x1, z1, floorY = 0, fence = true) {
  fill(x0, floorY, z0, x1, floorY, z1, STONE);
  if (!fence) return;
  for (let x = x0; x <= x1; x++) for (const z of [z0, z1]) fill(x, floorY + 1, z, x, floorY + 2, z, STONE);
  for (let z = z0; z <= z1; z++) for (const x of [x0, x1]) fill(x, floorY + 1, z, x, floorY + 2, z, STONE);
}

// Free standing spot for a body (box + nose along yaw), supported —
// judged at the kind's own runtime dims (specCircles), never a
// hardcoded tallest-body probe.
function spotOk(kind, x, y, z, yaw, mobs) {
  const c = specCircles(LIVESTOCK_SPECS[kind]);
  if (aabbIntersectsSolid(x, y, z, c.hw, c.h)) return false;
  const reach = (c.nose?.along ?? c.hw) + (c.nose?.r ?? c.hw);
  const nx = x + Math.sin(yaw) * reach * 0.65, nz = z + Math.cos(yaw) * reach * 0.65;
  if (aabbIntersectsSolid(nx, y, nz, c.hw, c.h)) return false;
  if (!hasSupport(x, y, z, c.hw)) return false;
  for (const m of mobs) if (Math.hypot(m.pos.x - x, m.pos.z - z) < 1.6 && Math.abs(m.pos.y - y) < 1.2) return false;
  return true;
}

// Scatter n mobs over the candidate spots (deterministic per seed).
function scatter(n, cands, seed, mobs = []) {
  const rnd = mulberry32(seed * 7919 + 1);
  let tries = 0;
  while (mobs.length < n && tries++ < 4000) {
    const c = cands[Math.floor(rnd() * cands.length)];
    const x = c[0] + 0.2 + rnd() * 0.6, z = c[2] + 0.2 + rnd() * 0.6;
    const y = c[1];
    const yaw = rnd() * Math.PI * 2;
    const kind = KINDS[mobs.length % KINDS.length];
    if (!spotOk(kind, x, y, z, yaw, mobs)) continue;
    mobs.push(makeFarmMob(kind, x, y, z, yaw, seed * 101 + mobs.length));
  }
  return mobs;
}

function standCells(x0, z0, x1, z1) {
  const out = [];
  for (let x = x0; x <= x1; x++) for (let z = z0; z <= z1; z++) {
    for (let y = 80; y >= -4; y--) {
      const b = getBlock(x, y, z);
      if (b === AIR) continue;
      if (b !== WATER && b !== FLOWER && getBlock(x, y + 1, z) === AIR && getBlock(x, y + 2, z) === AIR) out.push([x, y + 1, z]);
      break;
    }
  }
  return out;
}

// 1-wide corridor along +x at floor level fy: walls at z = cz ± 1, 2 high.
function corridorX(x0, x1, cz, fy) {
  for (let x = x0; x <= x1; x++) {
    setBlock(x, fy, cz, STONE);
    for (const z of [cz - 1, cz + 1]) fill(x, fy, z, x, fy + 2, z, STONE);
    fill(x, fy + 1, cz, x, fy + 3, cz, AIR);
  }
}

// 1-wide shapes as cell lists (x, z), carved into a solid block 2 high.
export const ONEWIDE_SHAPES = {
  straight: Array.from({ length: 14 }, (_, i) => [i, 0]),
  zigzag: Array.from({ length: 16 }, (_, i) => [i >> 1, (i + 1) >> 1]),
  turn: [...Array.from({ length: 9 }, (_, i) => [i, 0]), ...Array.from({ length: 8 }, (_, i) => [8, i + 1])],
  deadend: [...Array.from({ length: 7 }, (_, i) => [i, 0]), [6, 1], [6, 2], ...Array.from({ length: 7 }, (_, i) => [6 - i, 3])],
};

// Carve a 1-wide shape at an offset (floor y = 0, walls y = 1..2 around it).
function carveShape(cells, ox, oz) {
  const xs = cells.map((c) => c[0]), zs = cells.map((c) => c[1]);
  fill(ox + Math.min(...xs) - 1, 0, oz + Math.min(...zs) - 1, ox + Math.max(...xs) + 1, 2, oz + Math.max(...zs) + 1, STONE);
  for (const [x, z] of cells) fill(ox + x, 1, oz + z, ox + x, 2, oz + z, AIR);
}

// n mobs spread along a shape (two cells apart at least), facing along it.
export function placeOnShape(cells, ox, oz, n, seed, mobs = []) {
  const rnd = mulberry32(seed * 13 + 5);
  const used = [];
  let tries = 0;
  const start = mobs.length;
  while (mobs.length - start < n && tries++ < 4000) {
    const i = Math.floor(rnd() * cells.length);
    if (used.some((u) => Math.abs(u - i) < 2)) continue;
    used.push(i);
    const [x, z] = cells[i], nb = cells[i + 1] ?? cells[i - 1];
    const yaw = Math.atan2(nb[0] - x, nb[1] - z) + (rnd() < 0.5 ? Math.PI : 0);
    mobs.push(makeFarmMob(KINDS[mobs.length % KINDS.length], ox + x + 0.5, 1, oz + z + 0.5, yaw, seed * 101 + mobs.length));
  }
  return mobs;
}

// Tall water column crossed back and forth by a herd: 2x2 water, 10 high
// (surface top 11), an optional 1x1 pillar against one face (top level with
// the water unless stated) and an optional 2x2 lid. Every mob is pinned to
// a goal across the column and turns around on arrival, so the column is
// always loaded. Extras: crossings, pillar-top perch ticks, and rim hangs
// (a body overlapping the column above the ground with the regime off).
function liddedColumn({ lid = null, pillar = null, pillarTop = 10, n = 16 }) {
  return (seed) => {
    fresh();
    field(-14, -14, 14, 14, 0, false);
    fill(0, 1, 0, 1, 10, 1, WATER);
    if (pillar) fill(pillar[0], 1, pillar[1], pillar[0], pillarTop, pillar[1], STONE);
    if (lid != null) fill(0, lid, 0, 1, lid, 1, STONE);
    const rnd = mulberry32(seed * 31 + 7);
    const mobs = [], goals = [];
    const goalFor = (east) => ({ x: east ? 8.5 : -7.5, z: -1 + rnd() * 4 });
    for (let k = 0; k < n; k++) {
      const west = k % 2 === 0;
      const z = -2 + rnd() * 6, x = west ? -3 - rnd() * 7 : 5 + rnd() * 7;
      mobs.push(makeFarmMob(KINDS[k % KINDS.length], x, 1, z, west ? Math.PI / 2 : -Math.PI / 2, seed * 100 + k));
      goals.push(goalFor(west));
    }
    let crossings = 0, perchTicks = 0, rimHangTicks = 0, intersectTicks = 0, intersectMax = 0;
    // 3D intersection between floating bodies: vertical spans overlap and
    // the real XZ overlap (comfort gap removed) passes 0.1 — bodies stacked
    // with water between them never count.
    const wetBody = (m) => m.alive && liquidOverlapAt(m.pos.x, m.pos.y, m.pos.z, m.hw, m.h);
    const onPillar = (m) => pillar && m.pos.y >= pillarTop + 1 - 0.05
      && Math.abs(m.pos.x - (pillar[0] + 0.5)) < 0.5 + m.hw && Math.abs(m.pos.z - (pillar[1] + 0.5)) < 0.5 + m.hw
      && !liquidOverlapAt(m.pos.x, m.pos.y, m.pos.z, m.hw, m.h);
    return {
      mobs,
      beforeTick() {
        mobs.forEach((m, i) => {
          const g = goals[i];
          if (m.target === g || m._detour || m.roam?.step || m.hop) return; // a step under way ends first
          m.target = g; m.wanderT = NO_EXPIRY;
          const h = Math.atan2(g.x - m.pos.x, g.z - m.pos.z);
          m.roam = { mode: "commit", heading: h, target: g, tgt: g, t: 0, span: 99, runT: 0 };
        });
      },
      afterTick() {
        mobs.forEach((m, i) => {
          const g = goals[i];
          if (!m.liquid && m.pos.y < 1.2 && Math.hypot(m.pos.x - g.x, m.pos.z - g.z) < 1.2) {
            crossings++;
            goals[i] = goalFor(g.x < 0);
          }
          if (onPillar(m)) perchTicks++;
          if (!m.liquid && !m.hop && m.pos.y > 2 && (m.vel?.y ?? 0) > -1
            && liquidOverlapAt(m.pos.x, m.pos.y, m.pos.z, m.hw, m.h)
            && !liquidOverlapAt(m.pos.x, m.pos.y, m.pos.z, 0.05, m.h)) rimHangTicks++;
        });
        const wet = mobs.filter(wetBody);
        for (let i = 0; i < wet.length; i++) {
          const a = wet[i];
          for (let j = i + 1; j < wet.length; j++) {
            const b = wet[j];
            if (a.pos.y + a.h <= b.pos.y || b.pos.y + b.h <= a.pos.y) continue;
            const w = worstPairPenAt(a.pos.x, a.pos.z, Math.sin(a.yaw), Math.cos(a.yaw), a.hw, a.nose, a.tail, b, i, j);
            const pen = w ? w.pen - SEP_GAP : 0;
            if (pen > intersectMax) intersectMax = pen;
            if (pen > 0.1) intersectTicks += 2; // both bodies
          }
        }
      },
      report: () => ({ crossings, perchS: +(perchTicks / 60).toFixed(1), rimHangS: +(rimHangTicks / 60).toFixed(1),
        intersectS: +(intersectTicks / 60).toFixed(1), intersectMax: +intersectMax.toFixed(2) }),
    };
  };
}

// Pinned A<->B shuttle goals: a standing roam commit to the far goal,
// reinstalled whenever the mob loses its target; a crossing counts on
// arrival (+-1.2 m in XZ, any level). `swap(g)` gives the next goal.
export function shuttle(mobs, goals, swap) {
  let crossings = 0;
  return {
    mobs,
    beforeTick() {
      mobs.forEach((m, i) => {
        if (m._liquidShuttle) return;
        const g = goals[i];
        if (m.target === g || m._detour || m.roam?.step || m.hop) return; // a step under way ends first
        m.target = g; m.wanderT = NO_EXPIRY;
        const h = Math.atan2(g.x - m.pos.x, g.z - m.pos.z);
        m.roam = { mode: "commit", heading: h, target: g, tgt: g, t: 0, span: 99, runT: 0 };
      });
    },
    afterTick() {
      mobs.forEach((m, i) => {
        const g = goals[i];
        if (!m.liquid && Math.hypot(m.pos.x - g.x, m.pos.z - g.z) < 1.2 && Math.abs(m.pos.y - g.y) < 1.6) {
          crossings++;
          goals[i] = swap(g);
        }
      });
    },
    report: () => ({ crossings }),
  };
}

export const SCENES = [
  {
    name: "crowd-flat",
    note: "30 mobs in a fenced 22x22 field (density)",
    build(seed) {
      fresh();
      field(-11, -11, 11, 11);
      return { mobs: scatter(30, standCells(-10, -10, 10, 10), seed) };
    },
  },
  {
    name: "crowd-pen",
    note: "16 mobs in a 15x13 pen with a 2x2 trough and flowers",
    build(seed) {
      fresh();
      field(-7, -6, 7, 6, 0);
      for (let x = -7; x <= 7; x++) for (const z of [-6, 6]) fill(x, 1, z, x, 1, z, LOG);
      fill(-6, 0, -5, -5, 0, -4, WATER);
      const rnd = mulberry32(seed);
      for (let i = 0; i < 10; i++) setBlock(-5 + Math.floor(rnd() * 11), 1, -4 + Math.floor(rnd() * 9), FLOWER);
      return { mobs: scatter(16, standCells(-6, -5, 6, 5), seed) };
    },
  },
  {
    name: "stairs-into-1wide",
    note: "plateau (y=3) -> 2-wide stairs -> 1-wide corridor -> field, and a walled 1-wide staircase",
    build(seed) {
      fresh();
      field(-16, -12, 16, 12);
      fill(-15, 1, -11, -6, 3, 11, STONE);          // plateau top y = 3
      // 2-wide staircase (z = -3..-2) going +x: tops 2, 1 then the corridor.
      fill(-5, 1, -3, -5, 2, -2, STONE);
      fill(-4, 1, -3, -4, 1, -2, STONE);
      // Staircase flanks (walls above the treads) funnel it into the 1-wide.
      for (const z of [-4, -1]) { fill(-5, 1, z, -2, 4, z, STONE); }
      fill(-3, 1, -3, -2, 3, -3, STONE);            // narrow to the 1-wide at z = -2
      corridorX(-3, 8, -2, 0);
      // Walled 1-wide staircase at z = 4: tops 2, 1, 0 inside walls.
      for (let i = 0; i < 3; i++) {
        const x = -5 + i;
        fill(x, 1, 4, x, 2 - i, 4, STONE);
        for (const z of [3, 5]) fill(x, 1, z, x, 5 - i, z, STONE);
        fill(x, 3 - i, 4, x, 5, 4, AIR);
      }
      corridorX(-2, 6, 4, 0);
      const top = standCells(-14, -10, -7, 10);
      const low = standCells(9, -10, 15, 10);
      const mobs = scatter(8, top, seed);
      return { mobs: scatter(14, low, seed + 1, mobs) };
    },
  },
  {
    name: "1wide-into-water",
    note: "1-wide corridors ending in a 2-deep pool, and a 1-wide water channel",
    build(seed) {
      fresh();
      field(-14, -12, 14, 12);
      corridorX(-8, 0, -6, 0);
      // Pool 6x6, 2 deep, surface at ground level (y = 0).
      fill(1, -1, -9, 6, -1, -3, STONE);
      fill(1, 0, -9, 6, -1, -3, WATER);
      fill(1, 0, -9, 6, 0, -3, WATER);
      // 1-wide channel (water 1 deep at floor level) with walls, into the pool.
      for (let x = -8; x <= 0; x++) {
        setBlock(x, -1, 2, STONE);
        setBlock(x, 0, 2, WATER);
        for (const z of [1, 3]) fill(x, 0, z, x, 2, z, STONE);
      }
      fill(1, -1, 0, 6, -1, 5, STONE);
      fill(1, 0, 0, 6, 0, 5, WATER);
      const mobs = scatter(14, standCells(-13, -11, -9, 11), seed);
      return { mobs: scatter(18, standCells(8, -11, 13, 11), seed + 3, mobs) };
    },
  },
  {
    name: "1wide-steps-down",
    note: "1-wide corridor whose floor drops 1 every 3 cells (3 drops), then opens",
    build(seed) {
      fresh();
      field(-16, -10, 16, 10);
      // Raised block for the upper part: floor tops 3,2,1,0 along +x.
      fill(-15, 1, -9, -10, 3, 9, STONE);
      for (let k = 0; k < 4; k++) {
        const fy = 3 - k;
        for (let x = -9 + k * 3; x < -9 + (k + 1) * 3; x++) {
          fill(x, 0, 0, x, fy, 0, STONE);
          for (const z of [-1, 1]) fill(x, 0, z, x, fy + 2, z, STONE);
          fill(x, fy + 1, 0, x, fy + 4, 0, AIR);
        }
      }
      corridorX(3, 6, 0, 0);
      const mobs = scatter(8, standCells(-14, -8, -11, 8), seed);
      return { mobs: scatter(10, standCells(8, -9, 15, 9), seed + 5, mobs) };
    },
  },
  {
    name: "maze",
    note: "1-wide maze 21x21 with junctions and dead ends, 12 mobs",
    build(seed) {
      fresh();
      const N = 10; // cells per side
      const W = 2 * N + 1;
      fill(0, 0, 0, W - 1, 0, W - 1, STONE);
      fill(0, 1, 0, W - 1, 2, W - 1, STONE);
      const rnd = mulberry32(seed + 77);
      const seen = new Set();
      const stack = [[0, 0]];
      seen.add("0,0");
      fill(1, 1, 1, 1, 2, 1, AIR);
      while (stack.length) {
        const [cx, cz] = stack[stack.length - 1];
        const nb = [[1, 0], [-1, 0], [0, 1], [0, -1]].map(([dx, dz]) => [cx + dx, cz + dz, dx, dz])
          .filter(([x, z]) => x >= 0 && z >= 0 && x < N && z < N && !seen.has(`${x},${z}`));
        if (!nb.length) { stack.pop(); continue; }
        const [nx, nz, dx, dz] = nb[Math.floor(rnd() * nb.length)];
        seen.add(`${nx},${nz}`);
        fill(1 + 2 * cx + dx, 1, 1 + 2 * cz + dz, 1 + 2 * cx + dx, 2, 1 + 2 * cz + dz, AIR);
        fill(1 + 2 * nx, 1, 1 + 2 * nz, 1 + 2 * nx, 2, 1 + 2 * nz, AIR);
        stack.push([nx, nz]);
      }
      // A few loops so traffic can pass around.
      for (let i = 0; i < 12; i++) {
        const x = 1 + 2 * Math.floor(rnd() * N) + (rnd() < 0.5 ? 1 : 0);
        const z = 1 + 2 * Math.floor(rnd() * N);
        if (x > 0 && x < W - 1) fill(x, 1, z, x, 2, z, AIR);
      }
      const cells = [];
      for (let x = 1; x < W - 1; x++) for (let z = 1; z < W - 1; z++) if (getBlock(x, 1, z) === AIR) cells.push([x, 1, z]);
      return { mobs: scatter(12, cells, seed) };
    },
  },
  {
    name: "rugged",
    note: "40x40 terraced ground (+-1 steps, a few 2-cliffs, ponds), 20 mobs",
    build(seed) {
      fresh();
      const rnd = mulberry32(seed + 5);
      const R = 20;
      // Smooth-ish heights from summed cosines, quantized.
      const ph = Array.from({ length: 6 }, () => [rnd() * 6.28, 0.1 + rnd() * 0.25, rnd() * 6.28, 0.1 + rnd() * 0.25]);
      const hAt = (x, z) => {
        let v = 0;
        for (const [a, fa, b, fb] of ph) v += Math.cos(x * fa + a) * Math.cos(z * fb + b);
        return Math.max(0, Math.min(6, Math.round(3 + v * 1.4)));
      };
      for (let x = -R; x <= R; x++) for (let z = -R; z <= R; z++) {
        const h = hAt(x, z);
        fill(x, 0, z, x, h, z, STONE);
        if (h <= 1) setBlock(x, 2, z, WATER);
        if (h === 0) setBlock(x, 1, z, WATER);
      }
      field(-R - 1, -R - 1, R + 1, R + 1, 0);
      for (let x = -R - 1; x <= R + 1; x++) for (const z of [-R - 1, R + 1]) fill(x, 1, z, x, 9, z, STONE);
      for (let z = -R - 1; z <= R + 1; z++) for (const x of [-R - 1, R + 1]) fill(x, 1, z, x, 9, z, STONE);
      return { mobs: scatter(20, standCells(-R + 1, -R + 1, R - 1, R - 1), seed) };
    },
  },
  {
    name: "traffic-1wide",
    note: "two fields joined by a 1-wide 20-long corridor, 14 mobs both sides",
    build(seed) {
      fresh();
      field(-24, -5, -12, 5);
      field(12, -5, 24, 5);
      fill(-12, 1, 0, -12, 2, 0, AIR);
      fill(12, 1, 0, 12, 2, 0, AIR);
      corridorX(-11, 11, 0, 0);
      const mobs = scatter(7, standCells(-23, -4, -13, 4), seed);
      return { mobs: scatter(14, standCells(13, -4, 23, 4), seed + 9, mobs) };
    },
  },
  {
    name: "pool-crowd",
    note: "20 mobs around and in a central 8x8 pool (2 deep, level shores + one raised bank)",
    build(seed) {
      fresh();
      field(-12, -12, 12, 12);
      fill(-4, -2, -4, 4, -2, 4, STONE);
      fill(-4, -1, -4, 4, 0, 4, WATER);
      fill(5, 1, -4, 5, 1, 4, STONE); // raised bank on one side
      return { mobs: scatter(20, standCells(-11, -11, 11, 11), seed + 2) };
    },
  },
  {
    name: "nav-rugged",
    note: "rugged ground, 10 mobs on green plans re-targeted on arrival or give-up",
    build(seed) {
      const base = SCENES.find((s) => s.name === "rugged").build(seed);
      const mobs = base.mobs.slice(0, 10);
      const rnd = mulberry32(seed + 31);
      const cells = standCells(-19, -19, 19, 19);
      const retarget = (m) => {
        for (let k = 0; k < 8; k++) {
          const [x, g, z] = cells[Math.floor(rnd() * cells.length)];
          const t = createTarget("block", { x, y: Math.floor(g) - 1, z });
          if (assignNav(m, t)) return;
        }
      };
      return {
        mobs,
        beforeTick(i) {
          if (i % 30 !== 0) return;
          for (const m of mobs) if (!m.nav) retarget(m);
        },
      };
    },
  },
  {
    name: "lidded-column",
    note: "2x2 water column 10 high, flush 2x2 lid, 1x1 pillar on the east face, 16 mobs crossing",
    build: liddedColumn({ lid: 11, pillar: [2, 0] }),
  },
  {
    name: "lidded-column-gap",
    note: "same column, lid one block above the water, pillar up to the lid",
    build: liddedColumn({ lid: 12, pillar: [2, 0], pillarTop: 11 }),
  },
  {
    name: "lidded-column-south",
    note: "same column, flush lid, pillar on the south face",
    build: liddedColumn({ lid: 11, pillar: [0, -1] }),
  },
  {
    name: "onewide-shapes",
    note: "closed 1-wide straight / zigzag / turn / dead-end rails, 4 mobs each, plus an open corridor with 6",
    build(seed) {
      fresh();
      const mobs = [];
      const at = [["straight", 0, 0], ["zigzag", 20, 0], ["turn", 0, 10], ["deadend", 20, 10]];
      for (const [k, ox, oz] of at) {
        carveShape(ONEWIDE_SHAPES[k], ox, oz);
        placeOnShape(ONEWIDE_SHAPES[k], ox, oz, 4, seed + ox + oz, mobs);
      }
      // Open: two fenced fields joined by a 12-long corridor.
      field(-14, 24, -3, 34);
      field(16, 24, 27, 34);
      fill(-3, 1, 29, -3, 2, 29, AIR);
      fill(16, 1, 29, 16, 2, 29, AIR);
      corridorX(-2, 15, 29, 0);
      const open = Array.from({ length: 18 }, (_, i) => [i - 2, 0]);
      placeOnShape(open, 0, 29, 6, seed + 7, mobs);
      return { mobs };
    },
  },
  {
    name: "onewide-cross",
    note: "closed 1-wide crosses: 5-cell with 2 mobs, 5-cell with 4, arms of 2 with 4",
    build(seed) {
      fresh();
      const mobs = [];
      const cross = (arm) => [[0, 0], ...Array.from({ length: arm }, (_, i) => i + 1).flatMap((i) => [[i, 0], [-i, 0], [0, i], [0, -i]])];
      const arms = [[1, 0], [-1, 0], [0, 1], [0, -1]];
      for (const [arm, n, ox, oz] of [[1, 2, 0, 0], [1, 4, 12, 0], [2, 4, 24, 0]]) {
        carveShape(cross(arm), ox, oz);
        for (let k = 0; k < n; k++) {
          const [dx, dz] = arms[k];
          mobs.push(makeFarmMob(KINDS[mobs.length % KINDS.length], ox + arm * dx + 0.5, 1, oz + arm * dz + 0.5,
            Math.atan2(-dx, -dz), seed * 100 + mobs.length));
        }
      }
      return { mobs };
    },
  },
  {
    name: "onewide-diag",
    note: "diagonal 1-wide strip of corner-touching blocks over lower ground: 2 pacers face to face plus a crowd of 4",
    build(seed) {
      fresh();
      fill(-10, 0, -10, 38, 0, 26, STONE); // outer ground tops y=1 (under both strips)
      const cells = Array.from({ length: 14 }, (_, i) => [i, i]);
      for (const [x, z] of cells) fill(x, 1, z, x, 1, z, STONE); // strip tops y=2
      const a = makeFarmMob("pig", 0.5, 2, 0.5, Math.PI / 4, seed * 10 + 1); a.target = null; a.wanderT = NO_EXPIRY;
      const b = makeFarmMob("cow", 13.5, 2, 13.5, -3 * Math.PI / 4, seed * 10 + 2); b.target = null; b.wanderT = NO_EXPIRY;
      const mobs = [a, b];
      // second strip for the crowd, offset east (placeOnShape adds the offset)
      for (const [x, z] of cells) fill(x + 20, 1, z, x + 20, 1, z, STONE);
      placeOnShape(cells, 20, 0, 4, seed + 5, mobs);
      for (const m of mobs.slice(2)) { m.pos.y = 2; m.target = null; m.wanderT = NO_EXPIRY; }
      return { mobs };
    },
  },
  {
    name: "onewide-checker",
    note: "checkerboard of flat cells over void (degree-4 diagonal lattice): a pacer pair plus a crowd of 4 walking corner to corner",
    build(seed) {
      fresh();
      for (let x = -7; x <= 7; x++) for (let z = -7; z <= 7; z++) {
        if (((x + z) % 2 + 2) % 2 === 0) fill(x, 0, z, x, 1, z, STONE); // flat tops y=2, void between
      }
      const spots = [[-5.5, -5.5, Math.PI / 4], [5.5, 5.5, -3 * Math.PI / 4], [-4.5, 3.5, -Math.PI / 4], [3.5, -4.5, 3 * Math.PI / 4], [-0.5, -0.5, Math.PI / 4], [0.5, 0.5, -3 * Math.PI / 4]];
      const mobs = spots.map(([x, z, yaw], i) => {
        const m = makeFarmMob(KINDS[i % KINDS.length], x, 2, z, yaw, seed * 100 + i);
        m.target = null; m.wanderT = NO_EXPIRY;
        return m;
      });
      return { mobs };
    },
  },
  {
    name: "onewide-seam",
    note: "two 2x2 platforms touching at one corner point over the void: a shuttle pair crossing the seam plus two platform wanderers",
    build(seed) {
      fresh();
      fill(0, 0, 0, 1, 1, 1, STONE); // platform A tops y=2
      fill(2, 0, 2, 3, 1, 3, STONE); // platform B tops y=2, touches A at corner (2,2)
      const mk = (kind, x, z, yaw, s) => {
        const m = makeFarmMob(kind, x, 2, z, yaw, s);
        m.target = null; m.wanderT = NO_EXPIRY;
        return m;
      };
      const pair = [mk("pig", 0.5, 0.5, Math.PI / 4, seed * 10 + 1), mk("cow", 3.5, 3.5, -3 * Math.PI / 4, seed * 10 + 2)];
      const extra = [mk("pig", 1.5, 0.5, Math.PI / 2, seed * 10 + 3), mk("cow", 2.5, 3.5, -Math.PI / 2, seed * 10 + 4)];
      const goals = pair.map((m, i) => i % 2 ? { x: 0.5, y: 2, z: 0.5 } : { x: 3.5, y: 2, z: 3.5 });
      const sh = shuttle(pair, goals, (g) => g.x < 2 ? { x: 3.5, y: 2, z: 3.5 } : { x: 0.5, y: 2, z: 0.5 });
      const mobs = [...pair, ...extra];
      const bt = sh.beforeTick.bind(sh);
      sh.beforeTick = (i, audit) => { bt(i, audit); };
      sh.mobs = mobs;
      return sh;
    },
  },
  {
    name: "column-pillar",
    note: "same column, no lid, pillar top level with the water (a perch)",
    build: liddedColumn({ pillar: [2, 0] }),
  },
  {
    name: "deadend-jam",
    note: "closed dead-end 1-wide rail, 6 mobs shuttling end to end (yield chains)",
    build(seed) {
      fresh();
      carveShape(ONEWIDE_SHAPES.deadend, 0, 0);
      const mobs = [];
      placeOnShape(ONEWIDE_SHAPES.deadend, 0, 0, 6, seed + 3, mobs);
      const goals = mobs.map((m, i) => i % 2
        ? { x: 6.5, y: 1, z: 0.5 }
        : { x: 0.5, y: 1, z: 0.5 });
      return shuttle(mobs, goals, (g) => g.x < 3 ? { x: 6.5, y: 1, z: 0.5 } : { x: 0.5, y: 1, z: 0.5 });
    },
  },
  {
    name: "mouth-contest",
    note: "two fields joined by a walled 2-wide mouth, 12 mobs shuttling through it",
    build(seed) {
      fresh();
      field(-14, -6, 14, 6, 0, false);
      // Wall at x=0 (2 high), mouth 2 wide at z=0..1.
      for (let z = -6; z <= 6; z++) {
        if (z === 0 || z === 1) continue;
        fill(0, 1, z, 0, 3, z, STONE);
      }
      for (const x of [-14, 14]) fill(x, 1, -6, x, 2, 6, STONE);
      for (const z of [-6, 6]) fill(-14, 1, z, 14, 2, z, STONE);
      const mobs = scatter(12, standCells(-13, -5, -2, 5), seed);
      scatter(0, [], seed, mobs);
      const goals = mobs.map((m, i) => i % 2
        ? { x: -8.5, y: 1, z: 0.5 }
        : { x: 8.5, y: 1, z: 0.5 });
      // Half the herd starts east so traffic meets inside the mouth.
      for (let i = 0; i < mobs.length; i += 2) {
        const m = mobs[i];
        m.pos.x = 3 + (i % 4); m.pos.y = 1; m.pos.z = -2 + (i % 3);
      }
      return shuttle(mobs, goals, (g) => g.x < 0 ? { x: 8.5, y: 1, z: 0.5 } : { x: -8.5, y: 1, z: 0.5 });
    },
  },
  {
    name: "threshold-door",
    note: "1-wide doorway on a +1 sill between two levels, 10 mobs shuttling (step-up through a mouth)",
    build(seed) {
      fresh();
      fill(-14, 0, -5, -1, 0, 5, STONE);
      fill(-14, 1, -5, -1, 1, -5, STONE);
      fill(1, 0, -5, 14, 0, 5, STONE);
      // Wall at x=0 rising from the lower east level; sill top at y=1 cell
      // (feet 2) at z=0, i.e. +1 over the east floor, flush west.
      for (let z = -5; z <= 5; z++) {
        setBlock(0, 0, z, STONE);
        if (z !== 0) { fill(0, 1, z, 0, 3, z, STONE); }
      }
      for (const x of [-14, 14]) fill(x, 1, -5, x, 2, 5, STONE);
      for (const z of [-5, 5]) fill(-14, 1, z, 14, 2, z, STONE);
      const mobs = scatter(10, standCells(-13, -4, -2, 4), seed);
      const goals = mobs.map((m, i) => i % 2
        ? { x: -8.5, y: 2, z: 0.5 }
        : { x: 8.5, y: 1, z: 0.5 });
      for (let i = 0; i < mobs.length; i += 2) {
        const m = mobs[i];
        m.pos.x = 3 + (i % 4); m.pos.y = 1; m.pos.z = -2 + (i % 3);
      }
      return shuttle(mobs, goals, (g) => g.x < 0 ? { x: 8.5, y: 1, z: 0.5 } : { x: -8.5, y: 2, z: 0.5 });
    },
  },
  {
    name: "spiral-stairs",
    note: "3x3 spiral staircase (top y=7 to floor), 8 mobs shuttling top<->bottom",
    build(seed) {
      fresh();
      field(-8, -8, 8, 8, 0, false);
      // Spiral treads around a central newel at (0,0): heights 7..1.
      const ring = [[1, 0], [1, 1], [0, 1], [-1, 1], [-1, 0], [-1, -1], [0, -1], [1, -1], [2, -1], [2, 0], [2, 1]];
      ring.forEach(([x, z], i) => {
        const top = 7 - i;
        if (top > 0) fill(x, 0, z, x, top, z, STONE);
      });
      fill(0, 0, 0, 0, 8, 0, STONE); // newel core
      const mobs = scatter(4, [[2.5, 8, -0.5], [1.5, 7, 0.5], [2.5, 6, 1.5], [0.5, 4, 1.5]], seed);
      scatter(8, standCells(4, -6, 7, 6), seed + 5, mobs);
      const goals = mobs.map((m, i) => i % 2
        ? { x: 2.5, y: 8, z: -0.5 }
        : { x: 6.5, y: 1, z: 0.5 });
      return shuttle(mobs, goals, (g) => g.x < 4 ? { x: 6.5, y: 1, z: 0.5 } : { x: 2.5, y: 8, z: -0.5 });
    },
  },
  {
    name: "zigzag-stairs",
    note: "1-block sawtooth flights (straight + diagonal zigzag pads, heights 2/3 alternating) between west/east fields, herd shuttling across",
    build(seed) {
      fresh();
      field(-14, -10, 14, 10, 0, false);
      // Diagonal zigzag boss at z 0..1: NE/NW pads, tops alternate 2/3.
      const bossHeights = [2, 3, 2, 3, 2, 3, 2, 3, 2];
      let bx = -4, bz = 0;
      bossHeights.forEach((top, i) => {
        fill(bx, 0, bz, bx, top - 1, bz, STONE);
        if (i % 2 === 0) bz += 1; else bz -= 1;
        bx += 1;
      });
      // Straight sawtooth at z = 6: tops alternate 2/3 along +x.
      for (let i = 0; i < 8; i++) {
        const top = i % 2 ? 3 : 2;
        fill(-4 + i, 0, 6, -4 + i, top - 1, 6, STONE);
      }
      const mobs = scatter(6, standCells(-13, -9, -7, 9), seed);
      scatter(12, standCells(7, -9, 13, 9), seed + 3, mobs);
      const goals = mobs.map((m, i) => (m.pos.x < 0
        ? { x: 10.5, y: 1, z: -4 + (i % 5) * 2 }
        : { x: -10.5, y: 1, z: -4 + (i % 5) * 2 }));
      return shuttle(mobs, goals, (g) => g.x < 0
        ? { x: 10.5, y: 1, z: g.z }
        : { x: -10.5, y: 1, z: g.z });
    },
  },
];

// Real worldgen village: pen herd plus extra wanderers around the houses.
export async function villageScene(seed = 12345) {
  const { generateOverworld } = await import("../../../../src/world/overworld.js");
  const { village } = await import("../../../../src/world/village.js");
  return {
    name: "village",
    note: "real worldgen village: 8 pen mobs + 16 wanderers around houses",
    build(s) {
      fresh();
      generateOverworld(seed);
      const p = village.pen;
      const pen = standCells(p.minX + 1, p.minZ + 1, p.maxX - 1, p.maxZ - 1);
      const mobs = scatter(8, pen, s);
      const around = standCells(village.minX - 2, village.minZ - 2, village.maxX + 2, village.maxZ + 2);
      return { mobs: scatter(24, around, s + 4, mobs) };
    },
  };
}
