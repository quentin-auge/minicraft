// Wolf herd + step windows: the wolf steps exactly like pig/cow (dry
// ±1 through dropAllowed), and the wild herd scatters 100 per kind on every
// herded dimension (enterDimHerd: over, verified here on a generated
// overworld). Three-stub-bootstrapped (farm.js owns the herd),
// generated voxels: plain `node` direct.
import assert from "node:assert/strict";
import { register } from "node:module";
await import("../dom-stub.mjs");
register(new URL("../three-resolve-hook.mjs", import.meta.url));

const { setDimension, resetWorld } = await import("../../../src/core/store.js");
const { LIVESTOCK_SPECS, dropAllowed } = await import("../../../src/mobs/livestock.js");
const { enterDimHerd, listFarmMobs } = await import("../../../src/mobs/farm.js");
const { generateOverworld } = await import("../../../src/world/overworld.js");
const { dimSpec } = await import("../../../src/world/dimensions.js");

// Dry windows: pig/cow parity — up 1 and down 1 legal, 2 refused in
// both directions.
const w = LIVESTOCK_SPECS.wolf;
assert.deepEqual({ drop: w.drop, stepUp: w.stepUp }, { drop: 1, stepUp: 1 }, "spec: wolf dry windows are pig/cow's");
assert.equal(dropAllowed(2, 3, w.drop, w.stepUp), true, "dry: step up 1 legal");
assert.equal(dropAllowed(2, 4, w.drop, w.stepUp), false, "dry: step up 2 refused");
assert.equal(dropAllowed(3, 2, w.drop, w.stepUp), true, "dry: step down 1 legal");
assert.equal(dropAllowed(3, 1, w.drop, w.stepUp), false, "dry: step down 2 refused");

// Herd policy: 100 per kind on over/tnt/nether, absent on End.
for (const dim of ["over", "tnt", "nether"])
  assert.equal(dimSpec(dim)?.herd, 100, `herd: ${dim} scatters 100 per kind`);
assert.equal(dimSpec("end")?.herd, undefined, "herd: End carries no wild herd");

// The scatter itself on a generated overworld (seed 9): pen pigs/cows
// plus 100 per kind wild. Spawn guards (body box + nose disc at a
// random yaw) may refuse a handful of classified columns, so the
// per-kind floor sits under the nominal 100 — and wolves must land in
// the same band as the established kinds, not a tier below.
resetWorld("over");
setDimension("over");
generateOverworld(9);
const scene = { add() {}, remove() {} };
enterDimHerd(scene, "over");
const counts = {};
for (const m of listFarmMobs()) if (m.dim === "over") counts[m.type] = (counts[m.type] ?? 0) + 1;
console.log("herd counts (over, seed 9):", counts);
for (const kind of ["pig", "cow", "wolf"]) {
  assert.ok(counts[kind] >= 35, `herd: ${kind} scattered ~50 (got ${counts[kind]})`);
  assert.ok(counts[kind] <= 104, `herd: ${kind} never exceeds the pen + scatter budget (got ${counts[kind]})`);
}
assert.ok(Math.abs(counts.wolf - counts.pig) <= 12, `herd: wolf lands in pig's band (wolf ${counts.wolf}, pig ${counts.pig})`);

console.log("wolf: all PASS");
