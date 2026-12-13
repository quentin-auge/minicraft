// Move parity: nav edges are the free locomotion edges (moves.js). A
// tall liquid column is enterable from the bank and rises to its top
// stance, stepped pool surfaces transfer wet-to-wet, a mob spawned deep
// in a column plans from the true ride level, and the datum dry window
// (+stepUp / −maxDrop) refuses beyond-window steps. Three-free, node
// direct, on live voxels through the real planner.
import assert from "node:assert/strict";
import { STONE, WATER } from "../../../src/core/blocks.js";
import { setDimension, resetWorld, setBlock } from "../../../src/core/store.js";
import { LIVESTOCK_SPECS, specCircles, floatTargetY } from "../../../src/mobs/livestock.js";
import { planPath } from "../../../src/mobs/nav.js";
import { stanceEdge, neighborEdges } from "../../../src/mobs/moves.js";
import { createTarget } from "../../../src/mobs/targets.js";

const FLOAT_CAPS = { walk: true, float: true };

function makeMob(x, y, z) {
  const spec = LIVESTOCK_SPECS.pig;
  const shape = specCircles(spec);
  return {
    type: "pig", dim: "over", pos: { x, y, z }, vel: { y: 0 },
    hw: shape.hw, h: shape.h, nose: shape.nose, tail: shape.tail,
    maxDrop: spec.drop ?? 1, stepUp: spec.stepUp ?? 0, alive: true, root: null,
    floatCapable: true, yaw: 0, yawTarget: 0,
  };
}

// --- tall column: bank entry, rise to the top stance, shore exit --------
{
  resetWorld("over");
  setDimension("over");
  for (let x = 0; x <= 12; x++) for (let z = 0; z <= 6; z++) {
    setBlock(x, 0, z, STONE);
    if (x <= 4) setBlock(x, 1, z, STONE); // west bank, top at 2
    if (x === 5) for (let y = 1; y <= 5; y++) setBlock(x, y, z, WATER); // column, surface top 6
    if (x >= 6) for (let y = 1; y <= 5; y++) setBlock(x, y, z, STONE); // east bank, top at 6
  }
  const mob = makeMob(2.5, 2, 3.5);
  const from = { x: 4, y: 2, z: 3, wet: false, surface: null };
  const edge = stanceEdge({ mob, canFloat: true, maxDrop: 1 }, from, 5, 3);
  assert.ok(edge && edge.wet && edge.surface === 6,
    `column: bank entry reaches the top stance (surface 6), got ${JSON.stringify(edge)}`);
  assert.equal(edge.kind, "columnEnter", "column: entry edge kind");
  const p = planPath(mob, createTarget("block", { x: 9, y: 5, z: 3 }), { capabilities: FLOAT_CAPS });
  assert.ok(p, "column: a route exists over the column");
  assert.ok(p.cells.some((c) => c.wet && c.surface === 6), "column: the route rides the column top");
  assert.deepEqual(p.goal, { x: 9, y: 6, z: 3 }, "column: arrival on the east bank top");
  console.log("PASS column-entry");
}

// --- deep submerged start: plans from the true ride level ---------------
{
  const mob = makeMob(5.5, 2, 3.5); // feet deep inside the same column
  const p = planPath(mob, createTarget("block", { x: 9, y: 5, z: 3 }), { capabilities: FLOAT_CAPS });
  assert.ok(p, "deep-start: a route exists out of the column");
  assert.ok(p.cells[0].wet && p.cells[0].surface === 6,
    `deep-start: starts at the column ride stance, got ${JSON.stringify(p.cells[0])}`);
  assert.deepEqual(p.goal, { x: 9, y: 6, z: 3 }, "deep-start: arrival on the east bank top");
  console.log("PASS deep-start");
}

// --- stepped surfaces: wet-to-wet transfer between pool levels ----------
{
  resetWorld("over");
  setDimension("over");
  for (let x = 0; x <= 12; x++) for (let z = 0; z <= 6; z++) {
    setBlock(x, 0, z, STONE);
    if (x <= 2) setBlock(x, 1, z, STONE); // west bank, top at 2
    if (x >= 3 && x <= 5) setBlock(x, 1, z, WATER); // pool A, surface top 2
    if (x >= 6 && x <= 8) { setBlock(x, 1, z, WATER); setBlock(x, 2, z, WATER); } // pool B, surface top 3
    if (x >= 9) { setBlock(x, 1, z, STONE); setBlock(x, 2, z, STONE); } // east bank, top at 3
  }
  const mob = makeMob(1.5, 2, 3.5);
  const ride2 = floatTargetY(2, mob.h);
  const from = { x: 5, y: ride2, z: 3, wet: true, surface: 2 };
  const edge = stanceEdge({ mob, canFloat: true, maxDrop: 1 }, from, 6, 3);
  assert.ok(edge && edge.wet && edge.surface === 3,
    `stepped: wet transfer A→B rises one surface, got ${JSON.stringify(edge)}`);
  const p = planPath(mob, createTarget("block", { x: 11, y: 2, z: 3 }), { capabilities: FLOAT_CAPS });
  assert.ok(p, "stepped: a route exists across both pools");
  const surfaces = new Set(p.cells.filter((c) => c.wet).map((c) => c.surface));
  assert.ok(surfaces.has(2) && surfaces.has(3), `stepped: route rides both surfaces (${[...surfaces]})`);
  assert.deepEqual(p.goal, { x: 11, y: 3, z: 3 }, "stepped: arrival on the east bank top");
  console.log("PASS stepped-surfaces");
}

// --- datum dry window: +stepUp and −maxDrop only -------------------------
{
  resetWorld("over");
  setDimension("over");
  for (let x = 0; x <= 10; x++) for (let z = 0; z <= 6; z++) {
    setBlock(x, 0, z, STONE);
    setBlock(x, 1, z, STONE); // ground top at 2
  }
  setBlock(4, 2, 3, STONE); // +1 step at x4 (top 3)
  setBlock(6, 2, 3, STONE); setBlock(6, 3, 3, STONE); // +2 wall at x6 (top 4)
  const mob = makeMob(2.5, 2, 3.5);
  const ctx = { mob, canFloat: false, maxDrop: 1 };
  const up1 = stanceEdge(ctx, { x: 3, y: 2, z: 3, wet: false, surface: null }, 4, 3);
  assert.ok(up1 && !up1.wet && up1.y === 3, `datum: +1 step edge exists, got ${JSON.stringify(up1)}`);
  const up2 = stanceEdge(ctx, { x: 5, y: 2, z: 3, wet: false, surface: null }, 6, 3);
  assert.equal(up2, null, "datum: +2 wall refuses (stepUp window)");
  const drop2 = stanceEdge(ctx, { x: 6, y: 4, z: 3, wet: false, surface: null }, 5, 3);
  assert.equal(drop2, null, "datum: −2 drop refuses (maxDrop window)");
  const edges = neighborEdges(ctx, { x: 3, y: 2, z: 3, wet: false, surface: null });
  assert.ok(edges.some((e) => e.x === 4 && e.y === 3), "datum: neighborEdges offers the +1 step");
  console.log("PASS datum-window");
}

console.log("move-parity.test.mjs: ALL PASS");
