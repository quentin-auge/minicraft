// Sweep surface geometry (moon.js pure helpers): lake veto matches the
// generator mask exactly, solid pattern mirrors the builders, projection
// lands the exact surface cell from any angle, snap rejoins chords.
// Three-free, node direct.
import assert from "node:assert/strict";
import { setDimension } from "../../../src/core/store.js";
import { bodySpecs, setPlanetSeed } from "../../../src/world/planets.js";
import {
  eachBodyLakeCol, isBodyLakeCol, bodyCellSolid,
  domeSurfaceY, wallDistAt, snapSurfaceCell, projectSurfaceTarget,
} from "../../../src/world/moon.js";

setDimension("over");
const SEED = 7;
setPlanetSeed(SEED);

for (const spec of [bodySpecs(SEED)[0], bodySpecs(SEED)[1]]) {
  const R = spec.r, base = spec.top;
  // Lake mask: single-column test matches the column iterator exactly.
  const mask = new Set();
  eachBodyLakeCol(spec, SEED, spec.cx - R, spec.cx + R + 1, (x, z) => mask.add(x + "," + z));
  for (let x = spec.cx - R - 2; x <= spec.cx + R + 2; x++) {
    for (let z = spec.cz - R - 2; z <= spec.cz + R + 2; z++) {
      assert.equal(isBodyLakeCol(spec, SEED, x, z), mask.has(x + "," + z), `${spec.key} lake mask at ${x},${z}`);
    }
  }
  // Solid pattern: cap band solid, air above, shell solid under the dome.
  assert.equal(bodyCellSolid(spec, spec.cx, base, spec.cz), true, `${spec.key} cap solid`);
  assert.equal(bodyCellSolid(spec, spec.cx, base + 1, spec.cz), false, `${spec.key} air above cap`);
  assert.equal(bodyCellSolid(spec, spec.cx + R + 1, base, spec.cz), false, `${spec.key} off-disc void`);
  assert.equal(bodyCellSolid(spec, spec.cx + R - 1, base - (spec.thick ?? 5), spec.cz), true, `${spec.key} shell solid`);
  const dy = domeSurfaceY(spec, spec.cx, spec.cz);
  assert.ok(Number.isFinite(dy), `${spec.key} dome exterior finite at center`);
  assert.equal(bodyCellSolid(spec, spec.cx, dy, spec.cz), false, `${spec.key} dome exterior air`);
  assert.equal(bodyCellSolid(spec, spec.cx, dy + 1, spec.cz), true, `${spec.key} shell above exterior`);
  // Projection: top lands above the cap, underside below the shell.
  let dry = null;
  for (let x = spec.cx; x < spec.cx + R && !dry; x++) {
    if (!isBodyLakeCol(spec, SEED, x, spec.cz)) dry = x;
  }
  assert.ok(dry !== null, `${spec.key} has a dry column`);
  assert.deepEqual(
    projectSurfaceTarget({ x: dry, y: base, z: spec.cz, face: [0, 1, 0], id: 0, body: spec }, SEED),
    { x: dry, y: base + 1, z: spec.cz }, `${spec.key} top projects above cap`);
  assert.deepEqual(
    projectSurfaceTarget({ x: dry, y: base, z: spec.cz, face: [0, -1, 0], id: 0, body: spec }, SEED),
    { x: dry, y: domeSurfaceY(spec, dry, spec.cz), z: spec.cz }, `${spec.key} underside projects on shell`);
  // Lake columns refuse instead of filling.
  let wet = null;
  for (const key of mask) {
    const [x, z] = key.split(",").map(Number);
    if (Math.hypot(x - spec.cx, z - spec.cz) < R - 2) { wet = [x, z]; break; }
  }
  if (wet) {
    assert.equal(
      projectSurfaceTarget({ x: wet[0], y: base, z: wet[1], face: [0, 1, 0], id: 0, body: spec }, SEED),
      null, `${spec.key} lake well refuses`);
  }
  // Snap: cap neighbourhood rejoins the skin, far void passes through.
  assert.deepEqual(snapSurfaceCell(spec, dry, base + 3, spec.cz), [dry, base + 1, spec.cz], `${spec.key} cap snaps`);
  assert.deepEqual(
    snapSurfaceCell(spec, spec.cx + R + 10, base, spec.cz),
    [spec.cx + R + 10, base, spec.cz], `${spec.key} far void untouched`);
  assert.ok(wallDistAt(spec, base) === R, `${spec.key} wall full radius at cap`);
  console.log(`PASS chain-surface ${spec.key}`);
}
