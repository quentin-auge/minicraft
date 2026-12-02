// Pines from soaked dirt (world/pines.js) on real voxels (store.js), no
// scene: crown geometry, fit rules, spacing memory, overworld-only growth,
// and progressive stump-to-crown completion.
import assert from "node:assert/strict";
import { AIR, DIRT, STONE, LOG, LEAVES, GLOWSTONE, FLOWER, TNT, WATER } from "../../../src/core/blocks.js";
import { setDimension, resetWorld, setBlock, getBlock, protectCell } from "../../../src/core/store.js";
import {
  PINE_MIN_M, PINE_MAX_M,
  pineLayerWidths, pineTrunkE0, pineSpiralOrder, pineSummit, pineCellsFor,
  pineFits, pickPineDims, pineEligible, pineRefit, pineStartGrowth, tickPineGrowths,
  pineGrowthsPending, clearPinesDim, resetPines, pineSoilKey,
} from "../../../src/world/pines.js";
import { setCellClearTntHook } from "../../../src/world/clearcell.js";
import { noteGlowstonePlace, glowstoneBlocks, resetGlowstoneMemory } from "../../../src/world/glowstone.js";
import { noteFlowerPlace, flowerVariantAt, resetFlowerMemory } from "../../../src/world/flowers.js";
import { armReaction, tickReactions, variantAt, resetReactionMemory } from "../../../src/world/reactions.js";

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

function floor(x0, z0, x1, z1, y = 0) {
  for (let x = x0; x <= x1; x++) for (let z = z0; z <= z1; z++) setBlock(x, y, z, STONE);
}

// --- geometry: layer widths grow with m, spiral covers the level, cells
// order trunk-first then crown ---
assert.deepEqual(pineLayerWidths(1), [1, 3, 3]);
assert.ok(pineLayerWidths(3).length > pineLayerWidths(2).length);
assert.equal(pineTrunkE0(1), 2);
assert.equal(pineSpiralOrder(2).length, 25);
const cells = pineCellsFor(0, 1, 0, 3, 2);
assert.ok(cells.length > 0, "cells grown");
assert.equal(cells[0].id, LOG, "trunk first");
assert.equal(cells[cells.length - 1].id, LEAVES, "crown last");
assert.ok(cells.every((c) => c.s === 0 || c.s >= 3), "phases tagged");
console.log(`PASS geometry (${cells.length} cells for m=3 e=2)`);

// --- open dirt fits: some crown draws at natural trunk ---
fresh();
floor(-20, -20, 20, 20);
setBlock(0, 1, 0, DIRT);
{
  const owner = pineSoilKey("over", 0, 1, 0);
  const dims = pickPineDims(0, 1, 0, owner, "over", mulberry32(7));
  assert.ok(dims && dims.m >= PINE_MIN_M && dims.m <= PINE_MAX_M, `draws dims, got ${JSON.stringify(dims)}`);
  assert.ok(pineFits(0, 1, 0, dims.m, dims.e, owner, "over"), "drawn dims fit");
}
console.log("PASS open dirt fits");

// --- a stone block inside the crown refuses that exact fit ---
fresh();
floor(-20, -20, 20, 20);
setBlock(0, 1, 0, DIRT);
{
  const owner = pineSoilKey("over", 0, 1, 0);
  const target = pineCellsFor(0, 1, 0, 3, 2).find((c) => c.id === LEAVES);
  setBlock(target.x, target.y, target.z, STONE);
  assert.equal(pineFits(0, 1, 0, 3, 2, owner, "over"), false, "stone in crown refuses");
}
console.log("PASS crown collision refuses");

// --- buried dirt draws nothing ---
fresh();
for (let x = -10; x <= 10; x++) for (let z = -10; z <= 10; z++) {
  setBlock(x, 0, z, STONE);
  for (let y = 2; y <= 120; y++) setBlock(x, y, z, STONE);
}
setBlock(0, 1, 0, DIRT);
{
  const owner = pineSoilKey("over", 0, 1, 0);
  assert.equal(pickPineDims(0, 1, 0, owner, "over", mulberry32(7)), null, "buried dirt draws null");
  assert.deepEqual(pineEligible("over", 0, 1, 0, mulberry32(7)), { ok: false });
}
console.log("PASS buried dirt ineligible");

// --- pines are overworld only ---
fresh();
floor(-20, -20, 20, 20);
setBlock(0, 1, 0, DIRT);
assert.deepEqual(pineEligible("nether", 0, 1, 0), { ok: false });
assert.deepEqual(pineEligible("end", 0, 1, 0), { ok: false });
assert.deepEqual(pineEligible("tnt", 0, 1, 0), { ok: false });
assert.ok(pineEligible("over", 0, 1, 0, mulberry32(7)).ok, "over eligible");
console.log("PASS overworld only");

// --- full growth: stump at once, crown files out, planting recorded ---
fresh();
floor(-20, -20, 20, 20);
setBlock(0, 1, 0, DIRT);
{
  const elig = pineEligible("over", 0, 1, 0, mulberry32(7));
  assert.ok(elig.ok, "eligible before growth");
  const g = pineStartGrowth("over", 0, 1, 0, elig.dims);
  assert.ok(g, "growth starts");
  assert.equal(getBlock(0, 1, 0), LOG, "soil becomes the stump at once");
  assert.equal(pineGrowthsPending("over"), 1);
  for (let t = 0; t < 400 && pineGrowthsPending("over"); t++) tickPineGrowths(0.5, "over");
  assert.equal(pineGrowthsPending("over"), 0, "growth completes");
  let leaves = 0;
  for (let y = 1; y <= pineSummit(1, elig.dims.m, elig.dims.e); y++) {
    for (let x = -10; x <= 10; x++) for (let z = -10; z <= 10; z++) {
      if (getBlock(x, y, z) === LEAVES) leaves++;
    }
  }
  assert.ok(leaves > 10, `crown grown (${leaves} leaves)`);
  // Spacing memory: a neighbour soil is now ineligible while the stump stands.
  setBlock(1, 1, 0, DIRT);
  assert.deepEqual(pineEligible("over", 1, 1, 0, mulberry32(7)), { ok: false }, "planted neighbour blocked");
}
console.log("PASS growth completes with spacing memory");

// --- second pine far away still grows (no global lock) ---
{
  setBlock(30, 1, 0, DIRT);
  const elig = pineEligible("over", 30, 1, 0, mulberry32(7));
  assert.ok(elig.ok, "far soil eligible");
  pineStartGrowth("over", 30, 1, 0, elig.dims);
  for (let t = 0; t < 400 && pineGrowthsPending("over"); t++) tickPineGrowths(0.5, "over");
  assert.equal(getBlock(30, 1, 0), LOG, "far stump stands");
}
console.log("PASS far soil grows");

// --- reset clears every dimension's pine state ---
resetPines();
setBlock(60, 1, 0, DIRT);
assert.ok(pineEligible("over", 60, 1, 0, mulberry32(7)).ok, "eligible after reset");
clearPinesDim("over");
console.log("PASS reset clears");

// --- overwrite cleanup: the trunk clears the replaced block's state ---
// Glowstone (variant + index), soaked dirt (soak mark), flower (look) and
// TNT (hooked index) vanish with the voxel; a protected cell persists with
// the trunk continuing above it; foliage crushes a mid-growth placement.
{
  const clean = () => {
    resetGlowstoneMemory();
    resetFlowerMemory();
    resetReactionMemory();
    setCellClearTntHook(null);
  };
  // Trunk through glowstone + soaked dirt + flower + TNT.
  fresh(); clean();
  floor(-20, -20, 20, 20);
  setBlock(0, 1, 0, DIRT);
  const elig = pineEligible("over", 0, 1, 0, mulberry32(7));
  assert.ok(elig.ok, "overwrite: eligible before growth");
  const trunkYs = pineCellsFor(0, 1, 0, elig.dims.m, elig.dims.e)
    .filter((c) => c.id === LOG && c.x === 0 && c.z === 0)
    .map((c) => c.y)
    .sort((a, b) => a - b);
  assert.ok(trunkYs.length >= 4, `overwrite: trunk covers 4+ cells (got ${trunkYs.length})`);
  const [gy, dy, fy, ty] = trunkYs;
  setBlock(0, gy, 0, GLOWSTONE); noteGlowstonePlace(0, gy, 0);
  setBlock(0, dy, 0, DIRT);
  assert.ok(armReaction(0, dy, 0, WATER)?.armed, "overwrite: soak arms");
  tickReactions(0.5);
  assert.equal(variantAt(0, dy, 0), "wet_water", "overwrite: soaked before growth");
  setBlock(0, fy, 0, FLOWER); noteFlowerPlace(0, fy, 0);
  setBlock(0, ty, 0, TNT);
  const tntCalls = [];
  setCellClearTntHook((x, y, z, old) => tntCalls.push([x, y, z, old]));
  // A foliage cell the growth will reach later: simulate a mid-growth
  // player placement over it.
  const fol = pineCellsFor(0, 1, 0, elig.dims.m, elig.dims.e).find((c) => c.id === LEAVES && !(c.x === 0 && c.z === 0));
  assert.ok(fol, "overwrite: a crown cell exists");
  const g = pineStartGrowth("over", 0, 1, 0, elig.dims);
  assert.ok(g, "overwrite: growth starts");
  setBlock(fol.x, fol.y, fol.z, GLOWSTONE); noteGlowstonePlace(fol.x, fol.y, fol.z);
  for (let t = 0; t < 400 && pineGrowthsPending("over"); t++) tickPineGrowths(0.5, "over");
  assert.equal(pineGrowthsPending("over"), 0, "overwrite: growth completes");
  assert.equal(getBlock(0, gy, 0), LOG, "overwrite: glowstone trunk cell is LOG");
  assert.equal(glowstoneBlocks("over").size, 0, "overwrite: glowstone index empty");
  assert.equal(getBlock(0, dy, 0), LOG, "overwrite: soaked trunk cell is LOG");
  assert.equal(variantAt(0, dy, 0), null, "overwrite: soak mark gone");
  assert.equal(getBlock(0, fy, 0), LOG, "overwrite: flower trunk cell is LOG");
  assert.equal(flowerVariantAt(0, fy, 0), 0, "overwrite: flower look cleared");
  assert.equal(getBlock(0, ty, 0), LOG, "overwrite: TNT trunk cell is LOG");
  assert.ok(tntCalls.some((c) => c[0] === 0 && c[1] === ty && c[2] === 0 && c[3] === TNT), "overwrite: TNT hook fired");
  assert.equal(getBlock(fol.x, fol.y, fol.z), LEAVES, "overwrite: foliage crushes the placement");
  assert.equal(glowstoneBlocks("over").size, 0, "overwrite: foliage glow cleared too");
  clean();
  console.log("PASS overwrite clears state");
}
// --- protected cells persist under a growing pine ---
{
  fresh();
  floor(-20, -20, 20, 20);
  setBlock(0, 1, 0, DIRT);
  const elig = pineEligible("over", 0, 1, 0, mulberry32(7));
  assert.ok(elig.ok, "protected: eligible before growth");
  const trunkYs = pineCellsFor(0, 1, 0, elig.dims.m, elig.dims.e)
    .filter((c) => c.id === LOG && c.x === 0 && c.z === 0)
    .map((c) => c.y)
    .sort((a, b) => a - b);
  const py = trunkYs[1];
  setBlock(0, py, 0, STONE);
  protectCell(0, py, 0, "over");
  const g = pineStartGrowth("over", 0, 1, 0, elig.dims);
  assert.ok(g, "protected: growth starts");
  for (let t = 0; t < 400 && pineGrowthsPending("over"); t++) tickPineGrowths(0.5, "over");
  assert.equal(pineGrowthsPending("over"), 0, "protected: growth completes");
  assert.equal(getBlock(0, py, 0), STONE, "protected: the cell persists");
  assert.equal(getBlock(0, trunkYs[0], 0), LOG, "protected: below still grows");
  assert.equal(getBlock(0, trunkYs[trunkYs.length - 1], 0), LOG, "protected: above still grows");
  console.log("PASS protected persists");
}
// --- dry-tick refit: stored draw revalidates with a single fit ---
{
  fresh();
  floor(-20, -20, 20, 20);
  setBlock(0, 1, 0, DIRT);
  const elig = pineEligible("over", 0, 1, 0, mulberry32(7));
  assert.ok(elig.ok, "refit: eligible before growth");
  assert.deepEqual(pineRefit("over", 0, 1, 0, elig.dims), elig.dims, "refit: open soil keeps its draw");
  // A stone block inside the stored crown refuses the refit.
  const target = pineCellsFor(0, 1, 0, elig.dims.m, elig.dims.e).find((c) => c.id === LEAVES);
  setBlock(target.x, target.y, target.z, STONE);
  assert.equal(pineRefit("over", 0, 1, 0, elig.dims), null, "refit: filled crown refuses");
  setBlock(target.x, target.y, target.z, AIR);
  assert.deepEqual(pineRefit("over", 0, 1, 0, elig.dims), elig.dims, "refit: healed crown fits again");
  // Spacing memory (a second growth in flight) refuses the refit too.
  setBlock(1, 1, 0, DIRT);
  assert.ok(pineStartGrowth("over", 1, 1, 0, elig.dims), "refit: neighbour growth starts");
  assert.equal(pineRefit("over", 0, 1, 0, elig.dims), null, "refit: neighbour growth blocks");
  // Non-dirt and other dimensions refuse.
  assert.equal(pineRefit("over", 0, 1, 0, null), null, "refit: no dims refuses");
  assert.equal(pineRefit("end", 0, 1, 0, elig.dims), null, "refit: other dims refuse");
  console.log("PASS refit keeps its draw");
}
