// Wolf meshes + lite traversal: master's wolf as a farm-kind spec —
// registry parity with pig/cow (walk + float + grabbable, no jump),
// one grey fur instanced as a single natural bucket, coat replacement
// under paint tints with shaded roles (ears/tail/belly/snout shade,
// nose fixed),
// and a far (lite-tick) wolf climbing a dry 1-riser — the pig/cow dry
// window, not the cat's 5. Three-stub-bootstrapped (farm.js owns
// meshes), real store voxels: plain `node` direct.
import assert from "node:assert/strict";
import { register } from "node:module";
await import("../dom-stub.mjs");
register(new URL("../three-resolve-hook.mjs", import.meta.url));

const { STONE } = await import("../../../src/core/blocks.js");
const { setDimension, resetWorld, setBlock } = await import("../../../src/core/store.js");
const { spawnQuadrupedAt, tickFarmMobs, syncLegInstances, listFarmMobs, quadInstanceCount, quadBucketCount, legInstanceCount, quadGeometryFor, liteBlockedState } = await import("../../../src/mobs/farm.js");
const { LIVESTOCK_SPECS, specCircles, specColors, resolveCoatColor, coatShadeFactor, scaledHex } = await import("../../../src/mobs/livestock.js");
const { mobType } = await import("../../../src/mobs/registry.js");
const { spawnCatalog, createSpawnSelection } = await import("../../../src/mobs/spawn.js");

resetWorld("over");
setDimension("over");
for (let x = -30; x <= 30; x++)
  for (let z = -10; z <= 10; z++) { setBlock(x, 0, z, STONE); setBlock(x, 1, z, STONE); } // ground top 2
// Dry 1-riser plateau east of x=10 (top 3), open sky above.
for (let x = 10; x <= 20; x++)
  for (let z = -6; z <= 6; z++) setBlock(x, 2, z, STONE);

const scene = { add() {}, remove() {} };
const FAR = { x: -25, y: 2, z: 0 }; // every wolf ticks lite

// Registry parity with pig/cow + a B-menu hook.
const wolfSpec = mobType("wolf");
assert.ok(wolfSpec, "registry: wolf registered");
assert.deepEqual(
  { walk: wolfSpec.capabilities.walk, float: wolfSpec.capabilities.float, grabbable: wolfSpec.capabilities.grabbable, jump: wolfSpec.capabilities.jump },
  { walk: true, float: true, grabbable: true, jump: false },
  "registry: wolf carries the farm capabilities, no jump",
);
assert.ok(wolfSpec.spawn && wolfSpec.footprint, "registry: wolf has spawn hook + footprint");
// Footprint height is the visual top (specCircles), as for every farm
// kind: master's plan (ears crown 1.24, hw 0.30) scaled so the crown
// fits under one block, like the cat.
const WOLF_S = 0.98 / 1.24;
const foot = wolfSpec.footprint();
assert.ok(Math.abs(foot.h - 0.98) < 1e-9 && Math.abs(foot.hw - 0.30 * WOLF_S) < 1e-9, `registry: wolf footprint is the scaled plan (${JSON.stringify(foot)})`);
assert.deepEqual(specCircles(LIVESTOCK_SPECS.wolf).box, [2, 1], "spec: the wolf is a 2x1 body");
assert.ok(spawnCatalog().some((e) => e.key === "wolf" && e.label === "Wolf"), "menu B: Wolf is catalogued");
assert.deepEqual([...createSpawnSelection().keys].sort(), ["baby_villager", "cat", "cow", "pig", "villager", "wolf"], "menu B: wolf joins the default selection");

// Spec parity with pig/cow dry windows (not the cat's 5, not master's jump).
assert.deepEqual(
  { drop: LIVESTOCK_SPECS.wolf.drop, stepUp: LIVESTOCK_SPECS.wolf.stepUp },
  { drop: 1, stepUp: 1 },
  "spec: wolf steps like pig/cow",
);
assert.equal(LIVESTOCK_SPECS.wolf.colors.body, 0xc8cdd2, "spec: master's grey fur");

const wolves = [];
for (let i = 0; i < 3; i++) {
  const mob = spawnQuadrupedAt("wolf", scene, -8 + i * 4, 0.5, 2, () => 0.5, "over");
  assert.ok(mob, `spawn: wolf ${i} placed`);
  assert.equal(mob.robe, 0, "spawn: single fur, robe 0");
  wolves.push(mob);
}
for (let i = 0; i < 5; i++) tickFarmMobs(1 / 60, "over", FAR);
// Instances sync late (main.js drives syncLegInstances after hold/hull pin).
syncLegInstances("over");
assert.equal(quadInstanceCount("wolf"), 3, "meshes: one body instance per wolf");
assert.ok(legInstanceCount() >= 12, `meshes: shared leg instancing carries wolves, got ${legInstanceCount()}`);

// Coat replacement (?color=1, shaded table): coat slots (body, head)
// render the tint hex exactly, shade slots (snout, belly, ears, tail)
// scale it by relative luminance, fixed slots (nose ink) keep the
// natural colour.
const col = specColors(LIVESTOCK_SPECS.wolf);
const chan = (hex) => [((hex >> 16) & 255) / 255, ((hex >> 8) & 255) / 255, (hex & 255) / 255];
const shadeOf = (hex, part) => resolveCoatColor(hex, "shade", part, col.body);
for (const hex of [0x2255ff, 0xff3333]) {
  assert.equal(resolveCoatColor(hex, "coat", col.body, col.body), hex, "coat: body is the tint hex");
  assert.equal(resolveCoatColor(hex, "fixed", col.nose, col.body), col.nose, "coat: nose stays natural ink");
  for (const [name, part] of [["ear", col.ear], ["belly", col.belly], ["snout", col.snout], ["tail", col.tail]]) {
    const shaded = shadeOf(hex, part);
    assert.equal(shaded, scaledHex(hex, coatShadeFactor(part, col.body)), `coat: ${name} shade is the tint scaled by its luminance`);
    assert.ok(shaded !== hex, `coat: ${name} shade scales the tint`);
  }
}
// Baked geometry: the first part is the body box (24 verts) — its
// vertex color is the pure tint under blue, the fur colour naturally;
// slot roles show in the bake: ears, belly and snout drop their
// natural colour for their shade, the nose stays natural ink.
const tinted = quadGeometryFor("wolf", "static", 0, 0x2255ff).attributes.color.array;
const natural = quadGeometryFor("wolf", "static", 0).attributes.color.array;
for (let c = 0; c < 3; c++) {
  assert.ok(Math.abs(tinted[c] - chan(0x2255ff)[c]) < 1e-6, `coat: baked body vertex ${c} is pure blue`);
  assert.ok(Math.abs(natural[c] - chan(col.body)[c]) < 1e-6, `coat: natural body vertex ${c} is the fur colour`);
}
const hasColor = (arr, hex) => {
  const [r, g, b] = chan(hex);
  for (let i = 0; i + 2 < arr.length; i += 3)
    if (Math.abs(arr[i] - r) < 1e-6 && Math.abs(arr[i + 1] - g) < 1e-6 && Math.abs(arr[i + 2] - b) < 1e-6) return true;
  return false;
};
for (const [name, part] of [["ear", col.ear], ["belly", col.belly], ["snout", col.snout]]) {
  assert.ok(hasColor(natural, part), `coat: natural bake carries the ${name} colour`);
  assert.ok(hasColor(tinted, shadeOf(0x2255ff, part)), `coat: tinted bake carries the shaded ${name}`);
  assert.ok(!hasColor(tinted, part), `coat: tinted bake drops the natural ${name} colour`);
}
assert.ok(hasColor(tinted, col.nose), "coat: tinted bake keeps the natural nose ink");
// The tail bakes as its own geometry: same shade contract there.
const tintedTail = quadGeometryFor("wolf", "tail", 0, 0x2255ff).attributes.color.array;
const naturalTail = quadGeometryFor("wolf", "tail", 0).attributes.color.array;
assert.ok(hasColor(naturalTail, col.tail), "coat: natural tail bake carries the tail colour");
assert.ok(hasColor(tintedTail, shadeOf(0x2255ff, col.tail)), "coat: tinted tail bake carries the shaded tail");
assert.ok(!hasColor(tintedTail, col.tail), "coat: tinted tail bake drops the natural tail colour");
assert.ok(!hasColor(tintedTail, 0x2255ff), "coat: tinted tail bake is never the pure tint (tail is shade)");

// Bucket routing: a tinted wolf instances in its tint bucket, untinted
// wolves stay natural; clearing the tint routes it back.
wolves[1].root.userData.setPaintTint(0x2255ff);
syncLegInstances("over");
assert.equal(quadBucketCount("wolf", 0, 0x2255ff), 1, "coat: tinted wolf instances in the blue bucket");
assert.equal(quadBucketCount("wolf", 0, null), 2, "coat: untinted wolves stay natural");
wolves[1].root.userData.setPaintTint(null);
syncLegInstances("over");
assert.equal(quadBucketCount("wolf", 0, 0x2255ff), 0, "coat: tint off empties the blue bucket");
assert.equal(quadBucketCount("wolf", 0, null), 3, "coat: tint off returns the wolf to natural");

// Lite traversal: a wolf born far (lite from its first tick — no engaged
// near-tick state) walks its forced target up the 1-riser.
const climber = spawnQuadrupedAt("wolf", scene, 8.5, 0.5, 2, () => 0.5, "over");
assert.ok(climber, "spawn: climber placed");
assert.equal(liteBlockedState(climber), false, "lite: climber carries no engaged owner");
climber.yaw = Math.PI / 2; climber.yawTarget = Math.PI / 2;
climber.target = { x: 14.5, z: 0.5 };
for (let i = 0; i < 60 * 30 && climber.pos.x < 11; i++) tickFarmMobs(1 / 60, "over", FAR);
assert.ok(climber.pos.x >= 10 && climber.pos.y > 2.5,
  `lite: wolf crossed onto the plateau (x=${climber.pos.x.toFixed(2)} y=${climber.pos.y.toFixed(2)})`);
assert.ok(listFarmMobs().some((m) => m === climber && m.alive), "lite: climber still alive and farmed");

console.log("wolf-mesh: all PASS");
