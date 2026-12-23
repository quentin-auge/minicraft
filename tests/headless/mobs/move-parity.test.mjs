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
import { shoreExitTarget, segmentWalkable } from "../../../src/mobs/step.js";
import { scanStep } from "../../../src/mobs/stairs.js";
import { createTarget } from "../../../src/mobs/targets.js";
import { liquidColumnSurfaceAt } from "../../../src/mobs/liquidcolumn.js";
import { navCellPose } from "../../../src/mobs/nav-debug.js";

const FLOAT_CAPS = { walk: true, float: true };
const KINDS = ["pig", "cow", "cat", "wolf", "villager", "baby_villager"];
let KIND = "pig";

function makeMob(x, y, z, kind = KIND) {
  const spec = LIVESTOCK_SPECS[kind];
  const shape = specCircles(spec);
  return {
    type: kind, dim: "over", pos: { x, y, z }, vel: { y: 0 },
    hw: shape.hw, h: shape.h, nose: shape.nose, tail: shape.tail,
    maxDrop: spec.drop ?? 1, stepUp: spec.stepUp ?? 0, alive: true, root: null,
    floatCapable: true, yaw: 0, yawTarget: 0,
  };
}

for (KIND of KINDS) {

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
  const edge = stanceEdge({ mob, canFloat: true, maxDrop: mob.maxDrop }, from, 5, 3);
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
  const edge = stanceEdge({ mob, canFloat: true, maxDrop: mob.maxDrop }, from, 6, 3);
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
  const mob = makeMob(2.5, 2, 3.5);
  const wallTop = 2 + mob.stepUp + 1; // one above the kind's dry step-up window
  setBlock(4, 2, 3, STONE); // +1 step at x4 (top 3)
  for (let y = 2; y < wallTop; y++) setBlock(6, y, 3, STONE); // beyond-window wall at x6
  const ctx = { mob, canFloat: false, maxDrop: mob.maxDrop };
  const up1 = stanceEdge(ctx, { x: 3, y: 2, z: 3, wet: false, surface: null }, 4, 3);
  assert.ok(up1 && !up1.wet && up1.y === 3, `datum: +1 step edge exists, got ${JSON.stringify(up1)}`);
  const up2 = stanceEdge(ctx, { x: 5, y: 2, z: 3, wet: false, surface: null }, 6, 3);
  assert.equal(up2, null, `datum ${KIND}: +${mob.stepUp + 1} wall refuses (stepUp window)`);
  assert.equal(wallTop - 2, mob.maxDrop + 1, "datum: the wall-top drop is exactly maxDrop+1 for every farm kind (stepUp == drop)");
  const drop2 = stanceEdge(ctx, { x: 6, y: wallTop, z: 3, wet: false, surface: null }, 5, 3);
  assert.equal(drop2, null, `datum ${KIND}: −${mob.maxDrop + 1} drop refuses (maxDrop window)`);
  const edges = neighborEdges(ctx, { x: 3, y: 2, z: 3, wet: false, surface: null });
  assert.ok(edges.some((e) => e.x === 4 && e.y === 3), "datum: neighborEdges offers the +1 step");
  console.log("PASS datum-window");
}

// --- tall datum window: stepUp 3 / maxDrop 4, any height in-window ------
{
  resetWorld("over");
  setDimension("over");
  for (let x = 0; x <= 12; x++) for (let z = 0; z <= 6; z++) {
    setBlock(x, 0, z, STONE); setBlock(x, 1, z, STONE); // ground top 2
  }
  const riser = (x, top) => { for (let y = 2; y < top; y++) for (let z = 0; z <= 6; z++) setBlock(x, y, z, STONE); };
  riser(4, 3); riser(5, 4); riser(6, 5); riser(7, 6); riser(8, 7);
  const mob = makeMob(2.5, 2, 3.5);
  mob.stepUp = 3; mob.maxDrop = 4;
  const ctx = { mob, canFloat: false, maxDrop: 4 };
  const from = (x, y) => ({ x, y, z: 3, wet: false, surface: null });
  assert.equal(stanceEdge(ctx, from(3, 2), 4, 3)?.y, 3, "tall-window: +1 offered");
  assert.equal(stanceEdge(ctx, from(3, 2), 5, 3)?.y, 4, "tall-window: +2 offered");
  assert.equal(stanceEdge(ctx, from(3, 2), 6, 3)?.y, 5, "tall-window: +3 offered");
  assert.equal(stanceEdge(ctx, from(3, 2), 7, 3), null, "tall-window: +4 refused (stepUp 3)");
  assert.equal(stanceEdge(ctx, from(8, 7), 3, 3), null, "tall-window: −5 refused (maxDrop 4)");
  assert.equal(stanceEdge(ctx, from(7, 6), 3, 3)?.y, 2, "tall-window: −4 offered");
  assert.ok(neighborEdges(ctx, from(5, 4)).some((e) => e.x === 6 && e.y === 5),
    "tall-window: neighborEdges offers the +1 on the riser run");
  console.log("PASS tall-datum-window");
}

// --- floating top: wet exit is capped by the global WET_STEP (1) --------
// A bank a full block above the surface (top = surface + 1) is outside
// the wet window for EVERY kind — the cat's dry stepUp 5 buys nothing
// afloat. A bank flush with the surface (top = surface) is the legal
// wet step and hops.
{
  const buildShore = (bankTop) => {
    resetWorld("over");
    setDimension("over");
    for (let x = 0; x <= 8; x++) for (let z = 0; z <= 6; z++) {
      setBlock(x, 0, z, STONE);
      if (x <= 2) for (let y = 1; y <= 5; y++) setBlock(x, y, z, WATER); // surface top 6
      if (x >= 3) for (let y = 1; y < bankTop; y++) setBlock(x, y, z, STONE); // bank top = bankTop
    }
  };
  buildShore(7);
  const mob = makeMob(2.5, floatTargetY(6, makeMob(0, 0, 0).h), 3.5);
  mob.yaw = Math.PI / 2; mob.yawTarget = Math.PI / 2;
  assert.equal(shoreExitTarget(mob, 1, 0), null,
    `float-jump ${KIND}: a surface+1 bank refuses under the global wet cap (dry stepUp ${mob.stepUp} ignored afloat)`);
  buildShore(6);
  const mob2 = makeMob(2.5, floatTargetY(6, makeMob(0, 0, 0).h), 3.5);
  mob2.yaw = Math.PI / 2; mob2.yawTarget = Math.PI / 2;
  const hop = shoreExitTarget(mob2, 1, 0);
  assert.ok(hop && Math.abs(hop.toY - 6.01) < 1e-6 && Math.floor(hop.toX) === 3,
    `float-jump ${KIND}: the flush bank hops under WET_STEP 1, got ${JSON.stringify(hop)}`);
  console.log("PASS float-top-jump");
}

// --- free step scan at ±2 (no longer exactly ±1) -------------------------
{
  resetWorld("over");
  setDimension("over");
  for (let x = 0; x <= 12; x++) for (let z = 0; z <= 6; z++) {
    setBlock(x, 0, z, STONE); setBlock(x, 1, z, STONE); // ground top 2
    if (x >= 5) { setBlock(x, 2, z, STONE); setBlock(x, 3, z, STONE); } // platform top 4
  }
  const mob = makeMob(2.5, 2, 3.5);
  mob.stepUp = 2; mob.maxDrop = 3;
  mob.yaw = Math.PI / 2; mob.yawTarget = Math.PI / 2;
  const up = scanStep(mob);
  assert.ok(up && up.y === 4 && up.sign > 0, `scan: +2 jump offered to a stepUp-2 mob, got ${JSON.stringify(up?.y)}`);
  const mob2 = makeMob(5.5, 4, 3.5);
  mob2.stepUp = 2; mob2.maxDrop = 3;
  mob2.yaw = -Math.PI / 2; mob2.yawTarget = -Math.PI / 2;
  const down = scanStep(mob2);
  assert.ok(down && down.y === 2 && down.sign < 0, `scan: −2 drop offered within maxDrop 3, got ${JSON.stringify(down?.y)}`);
  console.log("PASS tall-step-scan");
}

// --- column eligibility: every block in a column, and at its surface ------
// The movements are the shipped ones (bank entry, rise, cruise, exit);
// the rule under test is only which blocks nav may target wet: a goal in
// the column segment (any depth) or at its surface matches a wet node of
// that same surface, never a different segment's surface.
function buildTallColumn() {
  resetWorld("over");
  setDimension("over");
  for (let x = 0; x <= 12; x++) for (let z = 0; z <= 6; z++) {
    setBlock(x, 0, z, STONE);
    if (x <= 4) setBlock(x, 1, z, STONE); // west bank, top at 2
    if (x === 5) for (let y = 1; y <= 5; y++) setBlock(x, y, z, WATER); // column, surface top 6
    if (x >= 6) for (let y = 1; y <= 5; y++) setBlock(x, y, z, STONE); // east bank, top at 6
  }
}
for (const by of [1, 3, 4]) {
  buildTallColumn();
  setBlock(5, by, 3, STONE); // submerged block at this height of the column
  assert.equal(liquidColumnSurfaceAt(5, by + 1, 3), 6,
    `column-eligibility: on-top cell of the y${by} block lies in the surface-6 segment`);
  const mob = makeMob(2.5, 2, 3.5);
  const p = planPath(mob, createTarget("block", { x: 5, y: by, z: 3 }), { capabilities: FLOAT_CAPS });
  assert.ok(p && p.cells.some((c) => c.wet && c.surface === 6),
    `column-eligibility: the y${by} block in the column is targetable at surface 6`);
  assert.ok(p.cells.filter((c) => c.wet).every((c) => c.lidded !== true),
    `column-eligibility: open-column wet cells are never stamped lidded (y${by})`);
}
{
  // Surface block: top face exactly at the column surface (water beside it).
  buildTallColumn();
  setBlock(5, 5, 3, STONE); // block top at 6 == surface, water cells beside it
  assert.equal(liquidColumnSurfaceAt(5, 6, 3), 6,
    "surface-eligibility: the air cell over a surface block reads surface 6");
  const mob = makeMob(2.5, 2, 3.5);
  const p = planPath(mob, createTarget("block", { x: 5, y: 5, z: 3 }), { capabilities: FLOAT_CAPS });
  assert.ok(p && p.goal.x === 5 && p.goal.y === 6 && p.goal.z === 3,
    `surface-eligibility: the surface block is targetable on its top, got ${JSON.stringify(p?.goal)}`);
  // A non-floater targets none of the column blocks wet.
  buildTallColumn();
  setBlock(5, 3, 3, STONE);
  const walker = makeMob(2.5, 2, 3.5);
  walker.floatCapable = false;
  assert.equal(planPath(walker, createTarget("block", { x: 5, y: 3, z: 3 }), { capabilities: { walk: true } }), null,
    "column-eligibility: a non-floater cannot target a mid-column block");
  console.log("PASS column-eligibility");
}

// --- slab-sealed segment: the surface above never claims the goal below ---
{
  resetWorld("over");
  setDimension("over");
  for (let x = 0; x <= 12; x++) for (let z = 0; z <= 6; z++) {
    setBlock(x, 0, z, STONE);
    if (x === 5) {
      for (let y = 1; y <= 6; y++) setBlock(x, y, z, WATER); // lower segment, surface 7 under the slab
      setBlock(x, 7, z, STONE); // slab sealing the segment
      for (let y = 8; y <= 11; y++) setBlock(x, y, z, WATER); // upper segment, surface 12
    } else {
      for (let y = 1; y <= 11; y++) setBlock(x, y, z, STONE); // banks/walls, tops at 12
    }
  }
  setBlock(5, 3, 3, STONE); // target below the slab
  assert.equal(liquidColumnSurfaceAt(5, 4, 3), 7,
    "slab-segment: the goal's segment surface is 7 (under the slab), not 12");
  const mob = makeMob(8.5, 12, 3.5);
  assert.equal(planPath(mob, createTarget("block", { x: 5, y: 3, z: 3 }), { capabilities: FLOAT_CAPS }), null,
    "slab-segment: the upper surface never claims a goal sealed below the slab");
  console.log("PASS slab-segment-refusal");
}

// --- lidded column: a block under the lid targets at the drift surface ----
// The lid top must sit beyond the kind's DRY step-up window from the bank
// (the original scene's +5 over the bank assumed stepUp 1): inside the
// window the planner rightly prefers the dry lid-top stance and the wet
// under-lid entry is a different stance to a different surface. Surface
// S keeps the pig/cow geometry (5) and lifts the cat's lid out of reach.
{
  const mob = makeMob(3.5, 1, 6.5);
  const S = Math.max(5, 1 + mob.stepUp + 1);
  resetWorld("over");
  setDimension("over");
  for (let x = 0; x <= 14; x++) for (let z = 0; z <= 12; z++) setBlock(x, 0, z, STONE); // ground top 1
  for (let y = 1; y < S; y++) for (let x = 5; x <= 7; x++) setBlock(x, y, 6, WATER); // surface top S
  for (let x = 5; x <= 7; x++) setBlock(x, S, 6, STONE); // lid flush over the surface
  setBlock(6, 2, 6, STONE); // submerged block under the lid
  assert.equal(liquidColumnSurfaceAt(6, 3, 6), S,
    `lid-eligibility ${KIND}: the under-lid segment surface is ${S}`);
  const p = planPath(mob, createTarget("block", { x: 6, y: 2, z: 6 }), { capabilities: FLOAT_CAPS });
  assert.ok(p, "lid-eligibility: the under-lid block is targetable");
  const wet = p.cells.find((c) => c.wet && c.x === 6 && c.z === 6);
  assert.ok(wet && wet.surface === S && wet.y < floatTargetY(S, mob.h),
    `lid-eligibility: the route rides the drift under the lid, got ${JSON.stringify(wet)}`);
  assert.equal(wet.lidded, true, "lid-eligibility: the drift cell is stamped lidded for the volumetric draw");
  assert.equal(navCellPose(wet, "cube").py, S - 0.5,
    `lid-eligibility: the volumetric draw glues to the ceiling cell (surface ${S}), not the feet cell`);
  console.log("PASS lid-eligibility");
}

// --- seam edges: flat diagonal between wide surfaces over void/drop -----
// Two 2x2 platforms touching at one corner point: the planner offers the
// seam step (1,1)->(2,2) with NO orthogonal stances (void corners) or
// with drop corners, refuses it over solid corners (the sweep), and
// segmentWalkable accepts the exact corner-point sample (footprint
// carried by the diagonal quadrants) while still refusing solid corners.
{
  const build = (mode) => {
    resetWorld("over");
    setDimension("over");
    for (let x = 0; x <= 1; x++) for (let z = 0; z <= 1; z++) { setBlock(x, 0, z, STONE); setBlock(x, 1, z, STONE); }
    for (let x = 2; x <= 3; x++) for (let z = 2; z <= 3; z++) { setBlock(x, 0, z, STONE); setBlock(x, 1, z, STONE); }
    if (mode === "drop") { setBlock(2, 0, 1, STONE); setBlock(1, 0, 2, STONE); }
    if (mode === "solid") { for (const [x, z] of [[2, 1], [1, 2]]) { setBlock(x, 1, z, STONE); setBlock(x, 2, z, STONE); } }
  };
  const from = { x: 1, y: 2, z: 1, wet: false, surface: null };
  build("void");
  const mobV = makeMob(1.5, 2, 1.5);
  const ctxV = { mob: mobV, canFloat: false, maxDrop: mobV.maxDrop };
  assert.ok(neighborEdges(ctxV, from).some((e) => e.x === 2 && e.z === 2 && e.y === 2),
    "seam: neighborEdges offers the corner step over void corners");
  const pV = planPath(mobV, createTarget("block", { x: 3, y: 1, z: 3 }), { capabilities: FLOAT_CAPS });
  assert.ok(pV && pV.cells.some((c, i) => i > 0 && pV.cells[i - 1].x === 1 && pV.cells[i - 1].z === 1 && c.x === 2 && c.z === 2),
    `seam: the plan crosses (1,1)->(2,2), got ${JSON.stringify(pV?.cells)}`);
  build("drop");
  const mobD = makeMob(1.5, 2, 1.5);
  assert.ok(neighborEdges({ mob: mobD, canFloat: false, maxDrop: mobD.maxDrop }, from).some((e) => e.x === 2 && e.z === 2 && e.y === 2),
    "seam: neighborEdges offers the corner step over drop corners");
  build("solid");
  const mobS = makeMob(1.5, 2, 1.5);
  assert.ok(!neighborEdges({ mob: mobS, canFloat: false, maxDrop: mobS.maxDrop }, from).some((e) => e.x === 2 && e.z === 2),
    "seam: solid corners pinch the step shut");
  // segmentWalkable: exact corner-point sample on a SE seam (0.5m steps
  // land on (2,1), the void corner cell) is carried by the quadrants.
  resetWorld("over");
  setDimension("over");
  for (const [x, z] of [[1, 1], [2, 0]]) { setBlock(x, 0, z, STONE); setBlock(x, 1, z, STONE); }
  const mobW = makeMob(1.8, 2, 1.2);
  assert.ok(segmentWalkable(mobW, 1.8, 1.2, 2.2, 0.8), "seam: segmentWalkable accepts the corner-point sample");
  setBlock(2, 2, 1, STONE); setBlock(2, 1, 1, STONE);
  assert.ok(!segmentWalkable(mobW, 1.8, 1.2, 2.2, 0.8), "seam: segmentWalkable refuses a solid corner cell");
  console.log("PASS seam-edges");
}

console.log("move-parity.test.mjs: ALL PASS");

} // KINDS
