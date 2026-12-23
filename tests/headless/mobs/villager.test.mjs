// Villagers as farm kinds: master's biped as two LIVESTOCK_SPECS
// entries (adult + uniformly scaled baby) on the generic builder —
// registry parity with pig/cow (walk + float + grabbable, dry ±1),
// the master's AABB heights authored as the visual top (adult 1.82
// fits a 2-high opening, baby 0.98 a 1-high one), six master robe
// palettes with robe+skin coat-exact and nose/trim shaded under ?color=1
// tints, and lite traversal (1-riser climb, baby under a 1-high
// slab). Three-stub-bootstrapped (farm.js owns meshes), real store
// voxels: plain `node` direct.
import assert from "node:assert/strict";
import { register } from "node:module";
await import("../dom-stub.mjs");
register(new URL("../three-resolve-hook.mjs", import.meta.url));

const { STONE } = await import("../../../src/core/blocks.js");
const { setDimension, resetWorld, setBlock } = await import("../../../src/core/store.js");
const { spawnQuadrupedAt, tickFarmMobs, syncLegInstances, listFarmMobs, quadInstanceCount, quadBucketCount, legInstanceCount, quadGeometryFor, liteBlockedState } = await import("../../../src/mobs/farm.js");
const { LIVESTOCK_SPECS, specCircles, specColors, resolveCoatColor, paintRole } = await import("../../../src/mobs/livestock.js");
const { mobType } = await import("../../../src/mobs/registry.js");
const { spawnCatalog, createSpawnSelection } = await import("../../../src/mobs/spawn.js");
const { aabbIntersectsSolid, centerHeadroom, windowGroundAt, footingOkAt } = await import("../../../src/mobs/step.js");

resetWorld("over");
setDimension("over");
for (let x = -30; x <= 30; x++)
  for (let z = -10; z <= 10; z++) { setBlock(x, 0, z, STONE); setBlock(x, 1, z, STONE); } // ground top 2
// Dry 1-riser plateau east of x=10 (top 3), open sky above.
for (let x = 10; x <= 20; x++)
  for (let z = -6; z <= 6; z++) setBlock(x, 2, z, STONE);
// 1-high slab at feet+1 (y=3) over x 23..26 (base ground, feet 2):
// a baby (h 0.98) fits underneath, an adult (h 1.82) does not.
for (let x = 23; x <= 26; x++)
  for (let z = -1; z <= 1; z++) setBlock(x, 3, z, STONE);
// 2-high ceiling at y=4 over x -12..-9: both fit under it.
for (let x = -12; x <= -9; x++)
  for (let z = -2; z <= 2; z++) setBlock(x, 4, z, STONE);

const scene = { add() {}, remove() {} };
const FAR = { x: -25, y: 2, z: 0 }; // every villager ticks lite

// Registry parity with pig/cow + B-menu hooks, both ages.
for (const [key, label, hw, h] of [["villager", "Villager", 0.27, 1.82], ["baby_villager", "Villager Baby", 0.16, 0.98]]) {
  const spec = mobType(key);
  assert.ok(spec, `registry: ${key} registered`);
  assert.deepEqual(
    { walk: spec.capabilities.walk, float: spec.capabilities.float, grabbable: spec.capabilities.grabbable, jump: spec.capabilities.jump },
    { walk: true, float: true, grabbable: true, jump: false },
    `registry: ${key} carries the farm capabilities, no jump`,
  );
  assert.ok(spec.spawn && spec.footprint, `registry: ${key} has spawn hook + footprint`);
  assert.deepEqual(spec.footprint(), { hw, h }, `registry: ${key} footprint is master's hw/h`);
  assert.equal(specCircles(LIVESTOCK_SPECS[key]).h, h, `spec: ${key} visual top equals its physics h`);
  assert.ok(spawnCatalog().some((e) => e.key === key && e.label === label), `menu B: ${label} is catalogued`);
}
assert.ok([...createSpawnSelection().keys].includes("villager"), "menu B: villager joins the default selection");
assert.ok([...createSpawnSelection().keys].includes("baby_villager"), "menu B: baby villager joins the default selection");

// Spec: pig/cow dry windows, blue/green/red/yellow robes, no apron.
for (const key of ["villager", "baby_villager"]) {
  const s = LIVESTOCK_SPECS[key];
  assert.deepEqual({ drop: s.drop, stepUp: s.stepUp }, { drop: 1, stepUp: 1 }, `spec: ${key} steps like pig/cow`);
  assert.equal(s.robes.length, 4, `spec: ${key} carries blue/green/red/yellow robes`);
  assert.equal(specColors(s, 0).body, 0x003ea1, `spec: ${key} robe 0 is blue`);
  assert.equal(specColors(s, 2).body, 0xac1229, `spec: ${key} robe 2 is red`);
  assert.equal(specColors(s, 3).body, 0xb58900, `spec: ${key} robe 3 is yellow`);
  assert.equal(specColors(s, 3).apron, undefined, `spec: ${key} robe 3 carries no apron color`);
  assert.equal((s.extras ?? []).some((e) => e.color === "apron"), false, `spec: ${key} has no apron plate part`);
  assert.equal(specColors(s, 2).skin, 0xc19a78, `spec: ${key} skin tone is master's`);
}

// Headroom: the adult fits 2-high but not 1-high; the baby fits 1-high.
assert.equal(aabbIntersectsSolid(-10.5, 2, 0.5, 0.27, 1.82), false, "fit: adult under a 2-high ceiling");
assert.equal(centerHeadroom(-10.5, 2, 0.5, 1.82), true, "fit: adult headroom 2-high");
assert.equal(aabbIntersectsSolid(24.5, 2, 0.5, 0.27, 1.82), true, "fit: adult refused by a 1-high slab");
assert.equal(centerHeadroom(24.5, 2, 0.5, 1.82), false, "fit: adult headroom fails 1-high");
assert.equal(aabbIntersectsSolid(24.5, 2, 0.5, 0.16, 0.98), false, "fit: baby under a 1-high slab");
assert.equal(centerHeadroom(24.5, 2, 0.5, 0.98), true, "fit: baby headroom 1-high");

// Windowed ground read under the 1-high slab (y=3 over x23..26, floor
// top 2): every kind reads the FLOOR (2), never the slab top (4) —
// the raw scan aliases ceilings as ground, which refused the baby
// (stepUp 1) every tunnel cell while the cat's stepUp-5 window waved
// it through. Footing stays legal for the baby at the same spot.
for (const kind of ["pig", "cow", "cat", "wolf", "villager", "baby_villager"]) {
  const s = LIVESTOCK_SPECS[kind];
  const probe = { h: s.h, hw: s.hw, stepUp: s.stepUp ?? 0, maxDrop: s.drop ?? 1, nose: specCircles(s).nose };
  assert.equal(windowGroundAt(probe, 24.5, 0.5, 2), 2, `window: ${kind} reads the tunnel floor, not the slab top`);
}
assert.equal(footingOkAt({ h: 0.98, hw: 0.16, stepUp: 1, maxDrop: 1, nose: specCircles(LIVESTOCK_SPECS.baby_villager).nose }, 24.5, 0.5, 2, Math.PI / 2), true,
  "window: baby footing legal inside the 1-high slab");
assert.equal(footingOkAt({ h: 0.98, hw: 0.16, stepUp: 1, maxDrop: 1, nose: specCircles(LIVESTOCK_SPECS.baby_villager).nose }, 24.5, 0.5, 2, 0), true,
  "window: baby footing legal facing the slab flank");

const adults = [], babies = [];
for (let i = 0; i < 2; i++) {
  const a = spawnQuadrupedAt("villager", scene, -20 + i * 4, 0.5, 2, () => 0.5, "over");
  assert.ok(a, `spawn: adult ${i} placed`);
  assert.equal(a.robe, 2, "spawn: rand 0.5 draws robe 2 (red)");
  assert.equal(a.root.userData.legs.length, 2, "spawn: biped carries two leg pivots");
  assert.equal(a.root.userData.tailGroup, null, "spawn: biped carries no tail anchor");
  adults.push(a);
  const b = spawnQuadrupedAt("baby_villager", scene, -19 + i * 4, 0.5, 2, () => 0.5, "over");
  assert.ok(b, `spawn: baby ${i} placed`);
  babies.push(b);
}
for (let i = 0; i < 5; i++) tickFarmMobs(1 / 60, "over", FAR);
syncLegInstances("over");
assert.equal(quadInstanceCount("villager"), 2, "meshes: one body instance per adult");
assert.equal(quadInstanceCount("baby_villager"), 2, "meshes: one body instance per baby");
assert.ok(legInstanceCount() >= 8, `meshes: shared leg instancing carries 2 legs × 4 villagers, got ${legInstanceCount()}`);

// Coat replacement (?color=1), iso quadrupeds: robe body and skin
// head/neck = coat exact, the big nose rides the snout slot (shade,
// like pig/cow/wolf snouts), robe-dark trim (collar/arms) shaded.
assert.equal(paintRole("skin"), "coat", "coat: skin slot is coat (head/neck tint exact like quadruped heads)");
assert.equal(paintRole("snout"), "shade", "coat: snout slot is shade (the villager nose rides it)");
assert.equal(paintRole("trim"), "shade", "coat: trim slot is shade");
const chan = (hex) => [((hex >> 16) & 255) / 255, ((hex >> 8) & 255) / 255, (hex & 255) / 255];
const hasColor = (arr, hex) => {
  const [r, g, b] = chan(hex);
  for (let i = 0; i + 2 < arr.length; i += 3)
    if (Math.abs(arr[i] - r) < 1e-6 && Math.abs(arr[i + 1] - g) < 1e-6 && Math.abs(arr[i + 2] - b) < 1e-6) return true;
  return false;
};
for (const key of ["villager", "baby_villager"]) {
  const col = specColors(LIVESTOCK_SPECS[key], 3);
  const tinted = quadGeometryFor(key, "static", 3, 0x2255ff).attributes.color.array;
  const natural = quadGeometryFor(key, "static", 3).attributes.color.array;
  for (let c = 0; c < 3; c++)
    assert.ok(Math.abs(tinted[c] - chan(0x2255ff)[c]) < 1e-6, `coat: ${key} baked body vertex ${c} is pure blue`);
  const darkShade = resolveCoatColor(0x2255ff, "shade", col.dark, col.body);
  const noseShade = resolveCoatColor(0x2255ff, "shade", col.nose, col.body);
  assert.ok(hasColor(natural, col.body) && hasColor(natural, col.skin) && hasColor(natural, col.dark), `coat: ${key} natural bake carries robe/skin/trim`);
  assert.ok(hasColor(tinted, 0x2255ff), `coat: ${key} tinted bake carries pure robe tint (head/neck skin coat-exact too)`);
  assert.ok(!hasColor(tinted, col.skin), `coat: ${key} tinted bake drops the natural skin (coat role)`);
  assert.ok(hasColor(tinted, noseShade), `coat: ${key} tinted bake shades the nose (snout role)`);
  assert.ok(!hasColor(tinted, col.nose), `coat: ${key} tinted bake drops the natural nose`);
  assert.ok(hasColor(tinted, darkShade), `coat: ${key} tinted bake shades the trim`);
  assert.ok(!hasColor(tinted, col.dark), `coat: ${key} tinted bake drops the natural trim`);
  assert.equal(resolveCoatColor(0x2255ff, "coat", col.body, col.body), 0x2255ff, `coat: ${key} robe is the tint hex`);
}
// No tail geometry is instanced for either age (null tail mesh).
assert.equal(quadGeometryFor("villager", "tail", 0).attributes.position?.count ?? 0, 0, "meshes: villager tail bake is empty");

// Bucket routing: tint one baby, it instances in its tint bucket.
const baby = babies[0];
baby.root.userData.setPaintTint(0x2255ff);
syncLegInstances("over");
assert.equal(quadBucketCount("baby_villager", baby.robe, 0x2255ff), 1, "coat: tinted baby instances in the blue bucket");
baby.root.userData.setPaintTint(null);
syncLegInstances("over");
assert.equal(quadBucketCount("baby_villager", baby.robe, 0x2255ff), 0, "coat: tint off empties the blue baby bucket");

// Lite traversal: an adult born far climbs the dry 1-riser like pig/cow.
const climber = spawnQuadrupedAt("villager", scene, 8.5, 0.5, 2, () => 0.5, "over");
assert.ok(climber, "spawn: climber placed");
assert.equal(liteBlockedState(climber), false, "lite: climber carries no engaged owner");
climber.yaw = Math.PI / 2; climber.yawTarget = Math.PI / 2;
climber.target = { x: 14.5, z: 0.5 };
for (let i = 0; i < 60 * 30 && climber.pos.x < 11; i++) tickFarmMobs(1 / 60, "over", FAR);
assert.ok(climber.pos.x >= 10 && climber.pos.y > 2.5,
  `lite: adult crossed onto the plateau (x=${climber.pos.x.toFixed(2)} y=${climber.pos.y.toFixed(2)})`);

// Lite traversal: a baby walks the straight line UNDER the 1-high slab.
const crawler = spawnQuadrupedAt("baby_villager", scene, 21.5, 0.5, 2, () => 0.5, "over");
assert.ok(crawler, "spawn: crawler placed");
crawler.yaw = Math.PI / 2; crawler.yawTarget = Math.PI / 2;
crawler.target = { x: 28.5, z: 0.5 };
for (let i = 0; i < 60 * 30 && crawler.pos.x < 27.5; i++) tickFarmMobs(1 / 60, "over", FAR);
assert.ok(crawler.pos.x >= 26.5 && Math.abs(crawler.pos.y - 2) < 0.1,
  `lite: baby passed under the 1-high slab (x=${crawler.pos.x.toFixed(2)} y=${crawler.pos.y.toFixed(2)})`);
assert.ok(listFarmMobs().some((m) => m === crawler && m.alive), "lite: crawler still alive and farmed");

console.log("villager: all PASS");
