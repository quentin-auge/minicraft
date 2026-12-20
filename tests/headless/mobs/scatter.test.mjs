// Wild-herd scatter policy: column classification (dry / water / lava /
// tree-capped / sky-capped) and the seeded separated picker. Three-free
// (livestock only, stub cellAt) — plain `node` direct.
import assert from "node:assert/strict";
import { AIR, STONE, WATER, LAVA, LOG, LEAVES, CLOUD } from "../../../src/core/blocks.js";
import {
  classifyColumn, pickScatterSpawns, scatterRand, SCATTER_SEP,
} from "../../../src/mobs/livestock.js";

const cells = new Map();
const set = (x, y, z, id) => cells.set(`${x},${y},${z}`, id);
const cellAt = (x, y, z) => cells.get(`${x},${y},${z}`) ?? AIR;

// Dry land: solid top, feet on it. Columns sit at z=0, top = highest cell.
set(0, 5, 0, STONE);
assert.deepEqual(classifyColumn(0, 0, 5, 0, cellAt), { y: 6, wet: false });

// Water column: feet at the surface, wet.
set(1, 3, 0, STONE); set(1, 4, 0, WATER); set(1, 5, 0, WATER);
assert.deepEqual(classifyColumn(1, 0, 5, 0, cellAt), { y: 6, wet: true });

// Lava column reads the same (nether sea footing).
set(2, 3, 0, STONE); set(2, 4, 0, LAVA);
assert.deepEqual(classifyColumn(2, 0, 4, 0, cellAt), { y: 5, wet: true });

// Tree matter and clouds above ground are skipped, never footing (canopy
// high enough to leave the two headroom cells clear).
set(3, 5, 0, STONE); set(3, 9, 0, LEAVES); set(3, 20, 0, CLOUD);
assert.deepEqual(classifyColumn(3, 0, 20, 0, cellAt), { y: 6, wet: false });

// Solid matter directly over the ground kills the dry spot (no headroom):
// a log canopy one cell above the stone leaves no room for a body.
set(4, 5, 0, STONE); set(4, 6, 0, LOG);
assert.equal(classifyColumn(4, 0, 6, 0, cellAt), null);

// Empty column and below-floor top: no spot.
assert.equal(classifyColumn(9, 0, 0, 0, cellAt), null);
set(5, 2, 0, STONE);
assert.equal(classifyColumn(5, 0, 2, 3, cellAt), null);

// Ceiling caps the scan (overworld moon band): ground under the cap wins.
set(6, 5, 0, STONE); set(6, 50, 0, STONE);
assert.deepEqual(classifyColumn(6, 0, 50, 0, cellAt, 10), { y: 6, wet: false });

// --- picker: count, separation, bounds, determinism ---
function mulberry(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const probe = (bx, bz) => ((bx + bz) % 7 === 0 ? null : { y: 10, wet: false });
const spots = pickScatterSpawns(40, 20, probe, mulberry(42));
assert.equal(spots.length, 40, "picker reaches the requested total");
for (const s of spots) {
  assert.ok(Math.abs(s.x) <= 20.5 && Math.abs(s.z) <= 20.5, "spots in bounds");
  assert.equal(s.y, 10);
}
for (let i = 0; i < spots.length; i++) {
  for (let j = i + 1; j < spots.length; j++) {
    const d2 = (spots[i].x - spots[j].x) ** 2 + (spots[i].z - spots[j].z) ** 2;
    assert.ok(d2 >= SCATTER_SEP * SCATTER_SEP, `pairwise separation ${i}/${j}`);
  }
}
// Deterministic per rand seed.
const again = pickScatterSpawns(40, 20, probe, mulberry(42));
assert.deepEqual(again, spots, "same seed, same layout");
// scatterRand: same material repeats, different material diverges.
const r1 = scatterRand("nether"); const seq1 = [r1(), r1(), r1()];
const r2 = scatterRand("nether"); const seq2 = [r2(), r2(), r2()];
assert.deepEqual(seq1, seq2, "scatterRand deterministic per material");
assert.ok(seq1.every((v) => v >= 0 && v <= 1), "scatterRand in [0,1]");
const r3 = scatterRand("over");
assert.notDeepEqual([r3(), r3(), r3()], seq1, "scatterRand salts per dimension");

console.log("scatter: all PASS");
