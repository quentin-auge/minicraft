// Post-growth shove (mobs/step.js) on real voxels: bodies a pine writes
// embed get pushed out — trunk lifts up, foliage shoves out sideways to
// fall — and never stay stuck. Unit exits plus the reported ride: a mob
// standing on the soil rides the trunk, gets shoved off by the crown,
// falls back to the ground.
import assert from "node:assert/strict";
import { DIRT, STONE, LOG, LEAVES } from "../../../src/core/blocks.js";
import { setDimension, resetWorld, setBlock, getBlock } from "../../../src/core/store.js";
import { LIVESTOCK_SPECS, specCircles } from "../../../src/mobs/livestock.js";
import { FARM_WALK, tickFarmMob } from "../../../src/mobs/mover.js";
import { NO_EXPIRY } from "../../../src/mobs/step.js";
import {
  aabbIntersectsSolid, embeddingExitFor, shoveBodiesOutOfCells,
} from "../../../src/mobs/step.js";
import {
  pineEligible, pineStartGrowth, tickPineGrowths,
  pineGrowthsPending, resetPines,
} from "../../../src/world/pines.js";

function mulberry32(a) {
  return function () {
    a |= 0; a = a + 0x6D2B79F5 | 0;
    let t = Math.imul(a ^ a >>> 15, 1 | a);
    t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
    return ((t ^ t >>> 14) >>> 0) / 4294967296;
  };
}

function fresh() {
  resetWorld("over");
  setDimension("over");
  resetPines();
}

const KINDS = ["pig", "cow", "cat", "wolf", "villager", "baby_villager"];
function makeMob(x, y, z, seed = 1, kind = "pig") {
  const spec = LIVESTOCK_SPECS[kind];
  const shape = specCircles(spec);
  return {
    type: kind, dim: "over", pos: { x, y, z }, vel: { x: 0, y: 0, z: 0 },
    hw: shape.hw, h: shape.h, nose: shape.nose, tail: shape.tail,
    maxDrop: spec.drop ?? 1, stepUp: spec.stepUp ?? 0, alive: true, root: null,
    capabilities: { walk: true, float: true },
    yaw: 0, yawTarget: 0, target: null, wanderT: NO_EXPIRY,
    legPhase: 0, speed: FARM_WALK, rand: mulberry32(seed),
    stuckT: 0, lastX: x, lastZ: z, fallFrom: y, lane: null, servoStall: 0,
    blendFrom: null, blendT: 0, roam: null, followLine: null, followCool: 0,
    turnHold: 0, entryScanT: 0, jrng: null, stepRng: null, stepping: false,
    wallFollow: false, oneWide: false, tunnelPass: false, inPassage: false, passage: null,
    entryCoolT: 0, entryCoolKey: null,
  };
}

function floor(x0, z0, x1, z1, y = 0) {
  for (let x = x0; x <= x1; x++) for (let z = z0; z <= z1; z++) setBlock(x, y, z, STONE);
}

const DT = 1 / 60;
const stay = (m) => ({ x: m.pos.x, z: m.pos.z });

for (const KIND of KINDS) {
  const HW = specCircles(LIVESTOCK_SPECS[KIND]).hw;
  const H = specCircles(LIVESTOCK_SPECS[KIND]).h;

// --- unit: trunk embed lifts up ---
fresh();
floor(-10, -10, 10, 10);
setBlock(0, 1, 0, LOG);
setBlock(0, 2, 0, LOG);
assert.ok(aabbIntersectsSolid(0.5, 1, 0.5, HW, H), "unit: trunk embeds the body");
{
  const e = embeddingExitFor(0.5, 1, 0.5, HW, H, true);
  assert.ok(e && e.y > 1, `unit: trunk lifts up (got ${JSON.stringify(e)})`);
  assert.ok(!aabbIntersectsSolid(e.x, e.y, e.z, HW, H), "unit: the exit is free");
}
console.log("PASS trunk lifts");

// --- unit: foliage embed shoves out sideways onto support ---
fresh();
floor(-10, -10, 10, 10);
setBlock(0, 1, 0, LEAVES);
{
  const e = embeddingExitFor(0.5, 1, 0.5, HW, H, false);
  assert.ok(e && Math.abs(e.y - 1) < 1e-9, `unit: foliage shoves sideways (got ${JSON.stringify(e)})`);
  assert.ok(Math.hypot(e.x - 0.5, e.z - 0.5) > 0.5, "unit: a full cell out");
  assert.ok(!aabbIntersectsSolid(e.x, e.y, e.z, HW, H), "unit: the exit is free");
}
console.log("PASS foliage shoves sideways");

// --- unit: no lateral room falls back to up ---
fresh();
floor(-10, -10, 10, 10);
setBlock(0, 1, 0, LEAVES);
for (const [sx, sz] of [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1]])
  setBlock(sx, 1, sz, STONE);
{
  const e = embeddingExitFor(0.5, 1, 0.5, HW, H, false);
  assert.ok(e && e.y > 1, `unit: walled foliage goes up (got ${JSON.stringify(e)})`);
}
console.log("PASS walled fallback up");

// --- unit: free bodies and skipped states ---
fresh();
floor(-10, -10, 10, 10);
assert.equal(embeddingExitFor(0.5, 1, 0.5, HW, H, true), null, "unit: free body reads null");
assert.equal(embeddingExitFor(0.5, 1, 0.5, HW, H, false), null, "unit: free body reads null either way");
{
  const dead = makeMob(0.5, 1, 0.5, 11, KIND);
  dead.alive = false;
  setBlock(0, 1, 0, LOG);
  assert.equal(shoveBodiesOutOfCells([[0, 1, 0]], [dead]), 0, "unit: dead bodies skipped");
  const stuck = makeMob(0.5, 1, 0.5, 12, KIND);
  stuck.stuckT = 5;
  assert.equal(shoveBodiesOutOfCells([[0, 1, 0]], [stuck]), 1, "unit: embedded body moved");
  assert.equal(stuck.stuckT, 0, "unit: a shove is real movement");
  assert.ok(!aabbIntersectsSolid(stuck.pos.x, stuck.pos.y, stuck.pos.z, stuck.hw, stuck.h), "unit: freed");
}
console.log("PASS skips and stuck reset");

// --- integration: mob standing on the soil rides the trunk, gets shoved
// off by the crown, falls back — never embedded after a shove pass ---
fresh();
floor(-20, -20, 20, 20);
setBlock(0, 1, 0, STONE); // pillar: soil at height 2, like the report
setBlock(0, 2, 0, DIRT);
const elig = pineEligible("over", 0, 2, 0, mulberry32(7));
assert.ok(elig.ok, "ride: eligible before growth");
const rider = makeMob(0.5, 3, 0.5, 13, KIND);
const g = pineStartGrowth("over", 0, 2, 0, elig.dims);
assert.ok(g, "ride: growth starts");
assert.equal(getBlock(0, 2, 0), LOG, "ride: soil is the stump");
let everMoved = 0, maxY = 3, embeddedAfterShove = false;
// Game-rate ticks (dt = 1/60 ≈ two trunk cells per 3 ticks): the shove
// interleaves with the growth segment by segment, like the main loop.
for (let t = 0; t < 3000 && pineGrowthsPending("over"); t++) {
  tickFarmMob(rider, DT, stay, rider.rand, null, null);
  const touched = [];
  const idx0 = g.idx;
  tickPineGrowths(DT, "over");
  for (let i = idx0; i < g.idx; i++) {
    const c = g.cells[i];
    if (c) touched.push([c.x, c.y, c.z]);
  }
  everMoved += shoveBodiesOutOfCells(touched, [rider]);
  maxY = Math.max(maxY, rider.pos.y);
  if (aabbIntersectsSolid(rider.pos.x, rider.pos.y, rider.pos.z, rider.hw, rider.h)) {
    embeddedAfterShove = true;
    break;
  }
}
assert.equal(pineGrowthsPending("over"), 0, "ride: growth completes");
assert.ok(!embeddedAfterShove, "ride: never embedded after a shove pass");
assert.ok(everMoved > 0, `ride: the growth shoved the mob (${everMoved} shoves)`);
assert.ok(maxY > 3.5, `ride: the trunk lifted the mob (maxY ${maxY})`);
// Crown leaves only embed a body taller than one cell (pig/cow h > 1):
// the sideways shove carries them off and they fall back. A sub-1-high
// body (cat h 0.98) rides the trunk into the crown top without ever
// embedding, and ends standing on it, free and supported.
if (rider.h > 1) {
  assert.ok(rider.pos.y < maxY, `ride: the mob fell back down (y ${rider.pos.y} < max ${maxY})`);
} else {
  assert.ok(rider.pos.y >= maxY - 1e-9, `ride: sub-1-high mob stays on the crown top (y ${rider.pos.y}, max ${maxY})`);
}
assert.ok(!aabbIntersectsSolid(rider.pos.x, rider.pos.y, rider.pos.z, rider.hw, rider.h), "ride: finally free");
console.log(`PASS trunk ride and crown shove (maxY ${maxY.toFixed(2)}, final y ${rider.pos.y.toFixed(2)})`);

} // KINDS
