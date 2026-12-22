// Cat meshes + lite traversal: the three robes instance as separate
// per-(kind, robe) quad meshes (counts, coat replacement under paint
// tints), legs ride the shared leg instancing, and a far
// (lite-tick) cat climbs a dry 2-riser end to end — the lite hop/datum
// window generalized from ±1 to the cat's dry ±2. Three-stub-bootstrapped
// (farm.js owns meshes), real store voxels: plain `node` direct.
import assert from "node:assert/strict";
import { register } from "node:module";
await import("../dom-stub.mjs");
register(new URL("../three-resolve-hook.mjs", import.meta.url));

const { STONE } = await import("../../../src/core/blocks.js");
const { setDimension, resetWorld, setBlock } = await import("../../../src/core/store.js");
const { spawnQuadrupedAt, tickFarmMobs, syncLegInstances, listFarmMobs, quadInstanceCount, quadBucketCount, legInstanceCount, quadGeometryFor, liteBlockedState } = await import("../../../src/mobs/farm.js");
const { LIVESTOCK_SPECS, specColors, resolveCoatColor, coatShadeFactor } = await import("../../../src/mobs/livestock.js");
// (liteBlockedState asserted below: the climber must be born lite.)
const { mobType } = await import("../../../src/mobs/registry.js");
const { spawnCatalog } = await import("../../../src/mobs/spawn.js");

resetWorld("over");
setDimension("over");
for (let x = -30; x <= 30; x++)
  for (let z = -10; z <= 10; z++) { setBlock(x, 0, z, STONE); setBlock(x, 1, z, STONE); } // ground top 2
// Dry 2-riser plateau east of x=10 (top 4), open sky above.
for (let x = 10; x <= 20; x++)
  for (let z = -6; z <= 6; z++) { setBlock(x, 2, z, STONE); setBlock(x, 3, z, STONE); }

const scene = { add() {}, remove() {} };
const FAR = { x: -25, y: 2, z: 0 }; // every cat ticks lite

// Registry parity with pig/cow + a B-menu hook.
const catSpec = mobType("cat");
assert.ok(catSpec, "registry: cat registered");
assert.deepEqual(
  { walk: catSpec.capabilities.walk, float: catSpec.capabilities.float, grabbable: catSpec.capabilities.grabbable },
  { walk: true, float: true, grabbable: true },
  "registry: cat carries the farm capabilities",
);
assert.ok(catSpec.spawn && catSpec.footprint, "registry: cat has spawn hook + footprint");
assert.deepEqual(catSpec.footprint(), { hw: 0.16, h: 0.98 }, "registry: cat footprint is master's AABB");
assert.ok(spawnCatalog().some((e) => e.key === "cat" && e.label === "Cat"), "menu B: Cat is catalogued");

// Three cats, one forced robe each (mesh sync reads mob.robe per tick).
const cats = [];
for (let robe = 0; robe < 3; robe++) {
  const mob = spawnQuadrupedAt("cat", scene, -8 + robe * 4, 0.5, 2, () => 0.5, "over");
  assert.ok(mob, `spawn: robe-${robe} cat placed`);
  mob.robe = robe;
  cats.push(mob);
}
for (let i = 0; i < 5; i++) tickFarmMobs(1 / 60, "over", FAR);
// Instances sync late (main.js drives syncLegInstances after hold/hull pin).
syncLegInstances("over");
assert.equal(quadInstanceCount("cat"), 3, "meshes: one body instance per cat across the robe meshes");
assert.ok(legInstanceCount() >= 12, `meshes: shared leg instancing carries cats, got ${legInstanceCount()}`);

// Coat replacement (?color=1): EVERY robe's coat renders the tint hex
// exactly (the regression: multiplication by the average coat left the
// black robe near-black under blue), shade roles scale down from it,
// fixed roles keep the natural color.
for (let robe = 0; robe < 3; robe++) {
  const col = specColors(LIVESTOCK_SPECS.cat, robe);
  for (const hex of [0x2255ff, 0xff3333]) {
    assert.equal(resolveCoatColor(hex, "coat", col.body, col.body), hex, `coat: robe ${robe} coat is the tint hex`);
    const shaded = resolveCoatColor(hex, "shade", 0x555555, 0xffffff);
    assert.ok(shaded !== hex && coatShadeFactor(0x555555, 0xffffff) < 1, `coat: robe ${robe} shade role scales the tint down`);
    assert.equal(resolveCoatColor(hex, "fixed", col.nose, col.body), col.nose, `coat: robe ${robe} fixed parts (nose) stay natural`);
    // Belly, snout and tail tip are coat-role parts: tinted they bake the
    // tint hex exactly, natural their robe light/snout colors (asserted on
    // the baked ranges below, once the geometries exist).
  }
  // Baked geometry: the first part is the body box (24 verts) — its
  // vertex color is the pure tint under blue, the robe color naturally.
  const chan = (hex) => [((hex >> 16) & 255) / 255, ((hex >> 8) & 255) / 255, (hex & 255) / 255];
  const tinted = quadGeometryFor("cat", "static", robe, 0x2255ff).attributes.color.array;
  const natural = quadGeometryFor("cat", "static", robe).attributes.color.array;
  for (let c = 0; c < 3; c++) {
    assert.ok(Math.abs(tinted[c] - chan(0x2255ff)[c]) < 1e-6, `coat: robe ${robe} baked body vertex ${c} is pure blue`);
    assert.ok(Math.abs(natural[c] - chan(col.body)[c]) < 1e-6, `coat: robe ${robe} natural body vertex ${c} is the robe color`);
  }
  const rangeEq = (arr, v0, hexWanted, label) => {
    const want = chan(hexWanted);
    for (let v = v0; v < v0 + 24; v++) for (let c = 0; c < 3; c++) {
      assert.ok(Math.abs(arr[v * 3 + c] - want[c]) < 1e-6, `coat: robe ${robe} ${label} vertex ${v} channel ${c}`);
    }
  };
  // Static part order (24 verts/box): body 0, head 24, snout 48, ears
  // 72/96, eyes 120/144, belly extra 168, nose 192. Tail: shaft 0,
  // tip shell 24.
  rangeEq(tinted, 48, 0x2255ff, "snout tinted");
  rangeEq(natural, 48, col.snout, "snout natural");
  rangeEq(tinted, 168, 0x2255ff, "belly tinted");
  rangeEq(natural, 168, col.light, "belly natural");
  rangeEq(tinted, 192, col.nose, "nose stays fixed");
  rangeEq(quadGeometryFor("cat", "tail", robe, 0x2255ff).attributes.color.array, 24, 0x2255ff, "tail tip tinted");
  rangeEq(quadGeometryFor("cat", "tail", robe).attributes.color.array, 24, col.light, "tail tip natural");
}
// Bucket routing: a tinted cat instances in its tint bucket, untinted
// cats stay natural; clearing the tint routes it back.
cats[1].root.userData.setPaintTint(0x2255ff);
syncLegInstances("over");
assert.equal(quadBucketCount("cat", 1, 0x2255ff), 1, "coat: black cat instances in the blue bucket");
assert.equal(quadBucketCount("cat", 1, null), 0, "coat: no natural black cat while tinted");
assert.equal(quadInstanceCount("cat"), 3, "coat: tint routing keeps every cat instanced");
cats[1].root.userData.setPaintTint(null);
syncLegInstances("over");
assert.equal(quadBucketCount("cat", 1, null), 1, "coat: tint off returns the black cat to its natural bucket");

// Lite traversal: a cat born far (lite from its first tick — no engaged
// near-tick state) walks its forced target over the 2-riser.
const climber = spawnQuadrupedAt("cat", scene, 8.5, 0.5, 2, () => 0.5, "over");
assert.ok(climber, "spawn: climber placed");
assert.equal(liteBlockedState(climber), false, "lite: climber carries no engaged owner");
climber.yaw = Math.PI / 2; climber.yawTarget = Math.PI / 2;
climber.target = { x: 14.5, z: 0.5 };
for (let i = 0; i < 60 * 30 && climber.pos.x < 11; i++) tickFarmMobs(1 / 60, "over", FAR);
assert.ok(climber.pos.x >= 10 && climber.pos.y > 3.5,
  `lite: cat crossed onto the plateau (x=${climber.pos.x.toFixed(2)} y=${climber.pos.y.toFixed(2)})`);
assert.ok(listFarmMobs().some((m) => m === climber && m.alive), "lite: climber still alive and farmed");

console.log("cat-mesh: all PASS");
