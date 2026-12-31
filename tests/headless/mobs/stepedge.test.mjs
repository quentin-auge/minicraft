// Step eligibility (stepedge.js), the one rule: the user's two pictures for
// every kind, in the 8 directions, with and without the wall, up AND down —
// plus the single-step, multi-block, long-body and corner cases. Three-free.
import assert from "node:assert/strict";
import { KINDS } from "./kinds.mjs";
import { DIRS8, PICTURES, BLOCKED, buildPicture } from "./step-rig.mjs";
import { STONE } from "../../../src/core/blocks.js";
import { setDimension, resetWorld, setBlock, getBlock } from "../../../src/core/store.js";
import { LIVESTOCK_SPECS, specCircles } from "../../../src/mobs/livestock.js";
import { stepEdge } from "../../../src/mobs/stepedge.js";
import { scanStepAll } from "../../../src/mobs/stairs.js";
import { neighborEdges } from "../../../src/mobs/moves.js";
import { cellFitsLevel } from "../../../src/mobs/step.js";

const body = (kind) => {
  const spec = LIVESTOCK_SPECS[kind], c = specCircles(spec);
  return { type: kind, dim: "over", hw: c.hw, h: c.h, nose: c.nose, tail: c.tail, stepUp: spec.stepUp, maxDrop: spec.drop };
};
const both = (mob, a, b, msg) => {
  const up = stepEdge(mob, a, b), down = stepEdge(mob, b, a);
  assert.equal(up == null, down == null, `${msg}: same answer up and down`);
  if (up) assert.equal(up.dy, -down.dy, `${msg}: opposite heights`);
  return up != null;
};

for (const kind of KINDS) {
  const mob = body(kind);
  for (const pic of Object.keys(PICTURES)) for (const dir of DIRS8) for (const wall of [false, true]) {
    const s = buildPicture(pic, dir, wall);
    for (let n = 1; n < PICTURES[pic].treads; n++) {
      const tag = `${kind} ${pic} dir ${dir} wall ${wall} step ${n}-${n + 1}`;
      assert.equal(both(mob, s.tread(n), s.tread(n + 1), tag), !BLOCKED[pic][kind].includes(n), tag);
    }
  }
  // Picture 1: X is itself one above tread 4 (the cat's way on, 3 above 2).
  for (const dir of DIRS8) {
    const s = buildPicture("ex1", dir, false);
    assert.equal(both(mob, s.tread(4), s.X, `${kind} 4-X`), mob.h < 2 && !["pig", "cow", "wolf"].includes(kind), `${kind} dir ${dir}: tread 4 to X`);
    assert.equal(both(mob, s.tread(2), s.X, `${kind} 2-X`), kind === "cat", `${kind} dir ${dir}: X down to 2 is the cat's drop`);
  }
}
console.log("PASS stepedge-pictures");

// --- a single step on open ground, no staircase ---------------------------
const ground = (y = 0) => {
  resetWorld("over"); setDimension("over");
  for (let x = -4; x <= 6; x++) for (let z = -4; z <= 4; z++) setBlock(x, y, z, STONE);
};
for (const kind of KINDS) for (const [dx, dz] of DIRS8) {
  const mob = body(kind), H = specCircles(LIVESTOCK_SPECS[kind]).box[1];
  const a = { x: 0, y: 1, z: 0 };
  for (let dy = 1; dy <= 6; dy++) {
    ground();
    for (let y = 1; y <= dy; y++) setBlock(dx, y, dz, STONE);
    const b = { x: dx, y: 1 + dy, z: dz };
    assert.equal(both(mob, a, b, `${kind} +${dy}`), dy <= mob.stepUp, `${kind} dir ${dx},${dz}: a lone ${dy}-high step`);
    if (dy > mob.stepUp) continue;
    // A ceiling exactly at the swept top is free, one lower blocks, over
    // either cell.
    setBlock(0, 1 + dy + H, 0, STONE);
    assert.ok(both(mob, a, b, `${kind} lid high`), `${kind} +${dy}: a ceiling clear of the rise passes`);
    setBlock(0, dy + H, 0, STONE);
    assert.ok(!both(mob, a, b, `${kind} lid low`), `${kind} +${dy}: a ceiling in the rise blocks`);
    setBlock(0, dy + H, 0, 0); setBlock(dx, dy + H, dz, STONE);
    assert.equal(both(mob, a, b, `${kind} lintel`), false, `${kind} +${dy}: no head room on the landing blocks`);
  }
}
console.log("PASS stepedge-single");

// --- long bodies: the rest of the body needs a place, not just air --------
{
  const pig = body("pig"), cat = body("cat");
  resetWorld("over"); setDimension("over");
  // A 1x1 pit: walls one high all around.
  for (let x = -2; x <= 2; x++) for (let z = -2; z <= 2; z++) { setBlock(x, 0, z, STONE); if (x || z) setBlock(x, 1, z, STONE); }
  const pit = { x: 0, y: 1, z: 0 }, rim = { x: 1, y: 2, z: 0 };
  assert.ok(!both(pig, pit, rim, "pig pit"), "a 2-long body does not fit a 1x1 pit");
  assert.ok(both(cat, pit, rim, "cat pit"), "a 1-long body does");
  // Open one more cell: a 2-cell trench, climbed out sideways.
  setBlock(0, 1, 1, 0);
  assert.ok(both(pig, pit, rim, "pig trench"), "a trench gives the length, any side");
}
console.log("PASS stepedge-length");

// --- corners: one side solid goes around it, two refuse -------------------
for (const kind of KINDS) for (const [dx, dz] of DIRS8.slice(4)) {
  const mob = body(kind), H = specCircles(LIVESTOCK_SPECS[kind]).box[1];
  ground(); setBlock(dx, 1, dz, STONE);
  const a = { x: 0, y: 1, z: 0 }, b = { x: dx, y: 2, z: dz };
  assert.equal(stepEdge(mob, a, b).via, null, `${kind}: free corners walk straight`);
  // A side block below the body never matters; one at body height does.
  setBlock(dx, 1, 0, STONE);
  assert.equal(stepEdge(mob, a, b).via, null, `${kind}: a side cell under the feet is free`);
  for (let y = 2; y < 2 + H; y++) {
    ground(); setBlock(dx, 1, dz, STONE); setBlock(dx, y, 0, STONE);
    for (const [f, t] of [[a, b], [b, a]]) {
      const via = stepEdge(mob, f, t)?.via;
      assert.ok(via, `${kind}: a post at body height (${y}) is walked around`);
      assert.equal(Math.floor(via.x), 0, "around it, through the free side cell");
      assert.equal(Math.floor(via.z), dz, "around it, through the free side cell");
    }
    setBlock(0, y, dz, STONE);
    assert.ok(!both(mob, a, b, `${kind} pinch`), `${kind}: two posts pinch the corner shut`);
  }
}
console.log("PASS stepedge-corners");
// --- yellow = nav: on random rubble (uneven ground, floating blocks) the scan
// and the planner offer exactly the same dry steps from every stance --------
{
  let seed = 5;
  const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  let compared = 0;
  for (let round = 0; round < 12; round++) {
    resetWorld("over"); setDimension("over");
    const N = 7;
    for (let x = 0; x < N; x++) for (let z = 0; z < N; z++) {
      const top = 10 + Math.floor(rnd() * 4);
      for (let y = 8; y < top; y++) setBlock(x, y, z, STONE);
      if (rnd() < 0.3) setBlock(x, top + 1 + Math.floor(rnd() * 4), z, STONE);
    }
    for (const kind of KINDS) for (let x = 0; x < N; x++) for (let z = 0; z < N; z++) for (let y = 10; y < 19; y++) {
      const mob = { ...body(kind), pos: { x: x + 0.5, y, z: z + 0.5 }, vel: { x: 0, y: 0, z: 0 }, yaw: 0, alive: true, floatCapable: false };
      if (!getBlock(x, y - 1, z) || !cellFitsLevel(mob, x, y, z)) continue;
      const scan = scanStepAll(mob, 1, Infinity, 0, { ignoreTrail: true }).map((s) => `${s.cx},${s.y},${s.cz}`);
      const plan = neighborEdges({ mob, canFloat: false }, { x, y, z, wet: false }).filter((e) => !e.wet && e.y !== y).map((e) => `${e.x},${e.y},${e.z}`);
      assert.deepEqual(scan.sort(), plan.sort(), `${kind} at ${x},${y},${z} (round ${round}): yellow and nav agree`);
      compared++;
    }
  }
  assert.ok(compared > 1000, `parity: enough stances compared (${compared})`);
  console.log(`PASS stepedge-yellow-is-nav (${compared} stances)`);
}
console.log("stepedge.test.mjs: ALL PASS");
