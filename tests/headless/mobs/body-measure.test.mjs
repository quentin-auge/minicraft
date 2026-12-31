// Body measurement = drawn body, for EVERY farm kind: specCircles must
// report the bounds of the mesh farm.js actually builds (tail and tilted
// parts included), never an estimate. The whole-cell box every step
// eligibility reads derives from it, so a mismeasured kind fails here.
import assert from "node:assert/strict";
import { register } from "node:module";
await import("../dom-stub.mjs");
register(new URL("../three-resolve-hook.mjs", import.meta.url));
const { quadGeometryFor } = await import("../../../src/mobs/farm.js");
const { LIVESTOCK_SPECS, specCircles } = await import("../../../src/mobs/livestock.js");

const near = (a, b, msg) => assert.ok(Math.abs(a - b) < 1e-4, `${msg}: measured ${a}, drawn ${b}`);

for (const [kind, spec] of Object.entries(LIVESTOCK_SPECS)) {
  const drawn = { front: -Infinity, back: Infinity, side: 0, top: -Infinity };
  const grow = (x, y, z) => {
    drawn.front = Math.max(drawn.front, z);
    drawn.back = Math.min(drawn.back, z);
    drawn.side = Math.max(drawn.side, Math.abs(x));
    drawn.top = Math.max(drawn.top, y);
  };
  const growMesh = (which, [ox, oy, oz]) => {
    const p = quadGeometryFor(kind, which).attributes.position.array;
    assert.ok(p.length > 0, `${kind}: ${which} mesh drawn`);
    for (let i = 0; i < p.length; i += 3) grow(p[i] + ox, p[i + 1] + oy, p[i + 2] + oz);
  };
  growMesh("static", [0, 0, 0]);
  if (spec.tail) growMesh("tail", spec.tail.at);
  for (const [x, y, z] of spec.legs.at) {
    const [w, h, d] = spec.legs.size;
    grow(x + Math.sign(x) * w / 2, y + h / 2, z + d / 2);
    grow(x, y, z - d / 2);
  }
  const shape = specCircles(spec);
  // The physics half-width is the floor of every horizontal extent.
  const front = Math.max(spec.hw, drawn.front), back = Math.max(spec.hw, -drawn.back);
  near(shape.grabFront, front, `${kind} front`);
  near(shape.grabBack, back, `${kind} back`);
  near(shape.grabSide, Math.max(spec.hw, drawn.side), `${kind} side`);
  near(shape.length, front + back, `${kind} length`);
  // The physics height never undercuts the drawing, and any slack over it
  // is the spec's own declared AABB.
  assert.ok(shape.h >= drawn.top - 1e-4, `${kind}: the height covers the drawn top`);
  near(shape.h, Math.max(spec.h, drawn.top), `${kind} height`);
  assert.deepEqual(shape.box, [Math.ceil(shape.length - 1e-6), Math.ceil(shape.h - 1e-6)], `${kind}: box is the whole cells of the measure`);
}
console.log("PASS body-measure");

// The boxes the player sees.
const BOXES = {
  pig: [2, 2], cow: [2, 2], wolf: [2, 1], cat: [1, 1], villager: [1, 2], baby_villager: [1, 1],
};
for (const [kind, box] of Object.entries(BOXES)) {
  assert.deepEqual(specCircles(LIVESTOCK_SPECS[kind]).box, box, `${kind}: whole-cell box`);
}
console.log("PASS body-boxes");
