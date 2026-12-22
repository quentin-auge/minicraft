// Coat paint hooks on the mesh kinds (enderman + dragon): ?color=1
// forwards the exact coat hex through root.userData.setPaintTint
// (paint.js) — the enderman's per-mob cloned coat material takes the
// hex exactly (eyes fixed, sibling endermen unaffected), the dragon's
// palette renders the hex scaled per entry (base entry pure), and
// null restores the natural coat everywhere.
// Three-stub-bootstrapped, real store voxels: plain `node` direct.
import assert from "node:assert/strict";
import { register } from "node:module";
await import("../dom-stub.mjs");
register(new URL("../three-resolve-hook.mjs", import.meta.url));

const { STONE } = await import("../../../src/core/blocks.js");
const { setDimension, resetWorld, setBlock } = await import("../../../src/core/store.js");
const { spawnEndermanAt, enterEndMobs } = await import("../../../src/mobs/end.js");

resetWorld("over");
setDimension("over");
for (let x = -10; x <= 10; x++) for (let z = -10; z <= 10; z++) setBlock(x, 0, z, STONE);
const scene = { add() {}, remove() {} };
const chan = (hex) => [((hex >> 16) & 255) / 255, ((hex >> 8) & 255) / 255, (hex & 255) / 255];
const assertColor = (color, hex, label) => {
  const want = chan(hex);
  for (const [i, ch] of ["r", "g", "b"].entries()) {
    assert.ok(Math.abs(color[ch] - want[i]) < 1e-6, `${label}: channel ${ch} is ${hex.toString(16)}`);
  }
};

// --- enderman: per-mob coat material, exact hex, eyes fixed.
const em = spawnEndermanAt(scene, 0.5, 0.5, 1, () => 0.5, "over");
assert.ok(em, "coat: enderman spawns");
assert.equal(typeof em.root.userData.setPaintTint, "function", "coat: enderman exposes the paint hook");
const sibling = spawnEndermanAt(scene, 3.5, 0.5, 1, () => 0.5, "over");
assert.ok(sibling, "coat: sibling enderman spawns");
em.root.userData.setPaintTint(0x2255ff);
assertColor(em.bodyMat.color, 0x2255ff, "coat: enderman coat is pure blue");
assertColor(sibling.bodyMat.color, 0x0c0a12, "coat: sibling enderman keeps its natural coat (per-mob material)");
assertColor(em.eyesMat.color, 0xb44cff, "coat: enderman eyes stay fixed");
em.root.userData.setPaintTint(null);
assertColor(em.bodyMat.color, 0x0c0a12, "coat: enderman coat restores on null");

// --- dragon: palette entries render the tint scaled by relative
// luminance (base entry exact), eyes fixed, null restores the palette.
const dragon = enterEndMobs(scene);
assert.ok(dragon, "coat: dragon enters");
assert.equal(typeof dragon.root.userData.setPaintTint, "function", "coat: dragon exposes the paint hook");
dragon.root.userData.setPaintTint(0xff3333);
assertColor(dragon.materials[0].color, 0xff3333, "coat: dragon base entry is the pure tint");
const belly = dragon.materials[1].color; // lighter palette entry than the base
const want = chan(0xff3333);
assert.ok(belly.g > want[1] && belly.g < 1, "coat: dragon lighter entries render a brighter shade of the tint");
assertColor(dragon.eyeMat.color, 0x6e2a92, "coat: dragon eyes stay fixed");
dragon.root.userData.setPaintTint(null);
assertColor(dragon.materials[0].color, 0x260e33, "coat: dragon palette restores on null");

console.log("coat-paint: all PASS");
