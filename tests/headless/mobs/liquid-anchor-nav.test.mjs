// Liquid-anchor nav gate: a bed-anchored target under water is refused
// to float-only mobs (they ride the surface and cannot honestly reach
// the bottom), allowed again with the swim capability, and untouched
// when unanchored (legacy) or when the goal stance is dry. A
// surface-anchored target floats as always. Node direct, three-free.
import assert from "node:assert/strict";
import { STONE, WATER } from "../../../src/core/blocks.js";
import { setDimension, resetWorld, setBlock } from "../../../src/core/store.js";
import { planPath } from "../../../src/mobs/nav.js";
import { createTarget } from "../../../src/mobs/targets.js";
import { LIVESTOCK_SPECS, specCircles } from "../../../src/mobs/livestock.js";

const KINDS = ["pig", "cow", "cat", "wolf", "villager", "baby_villager"];

setDimension("over");
// Bed top y=2 (block y1), water y2..5, surface 6, over x5..8.
for (let x = 0; x <= 12; x++) for (let z = 0; z <= 6; z++) {
  setBlock(x, 0, z, STONE);
  setBlock(x, 1, z, STONE);
  if (x >= 5 && x <= 8) for (let y = 2; y <= 5; y++) setBlock(x, y, z, WATER);
}
// Anchor gating is capability law, not kind law: every farm kind (same
// walk+float caps) refuses the bed anchor, floats to the surface anchor,
// and keeps dry/legacy goals — dims and dry windows from the kind spec.
for (const kind of KINDS) {
const spec = LIVESTOCK_SPECS[kind];
const shape = specCircles(spec);
const mob = {
  type: kind, dim: "over", pos: { x: 2.5, y: 2, z: 3.5 },
  hw: shape.hw, h: shape.h, nose: shape.nose, tail: shape.tail,
  stepUp: spec.stepUp ?? 1, maxDrop: spec.drop ?? 1, alive: true,
};
const FLOAT = { walk: true, float: true };
const SWIM = { walk: true, float: true, swim: true };
const WALK = { walk: true };

// Bed target under 4-deep water + float-only: refused (was: silently
// satisfied at the surface by the wet XZ match).
assert.equal(
  planPath(mob, createTarget("block", { x: 6, y: 1, z: 3, anchor: "bed" }), { capabilities: FLOAT }),
  null, "bed + float-only: no path");
console.log("PASS anchor bed refused for floater");

// Surface target (top water cell) + float: plans, wet up to surface 6.
{
  const plan = planPath(mob, createTarget("block", { x: 6, y: 5, z: 3, anchor: "surface" }), { capabilities: FLOAT });
  assert.ok(plan, "surface + float: a route exists");
  const last = plan.cells[plan.cells.length - 1];
  assert.equal(last.wet, true, "surface arrival is wet");
  assert.equal(last.surface, 6, "arrival rides the column surface");
  console.log("PASS anchor surface floats");
}

// Same bed target with swim: the gate opens (the swim traversal itself
// registers later; the anchor rule no longer refuses the goals).
assert.ok(
  planPath(mob, createTarget("block", { x: 6, y: 1, z: 3, anchor: "bed" }), { capabilities: SWIM }),
  "bed + swim: goals kept");
console.log("PASS anchor bed open to swim");

// Legacy unanchored bed target: behaviour preserved (floats to surface).
assert.ok(
  planPath(mob, createTarget("block", { x: 6, y: 1, z: 3 }), { capabilities: FLOAT }),
  "unanchored: legacy plan");
console.log("PASS anchor legacy untouched");

// Bed anchor on dry land: dry goals kept, plans as always.
assert.ok(
  planPath(mob, createTarget("block", { x: 3, y: 1, z: 3, anchor: "bed" }), { capabilities: FLOAT }),
  "dry bed anchor: plans");
console.log("PASS anchor dry bed plans");

// No float at all under water: refused with or without anchor.
assert.equal(
  planPath(mob, createTarget("block", { x: 6, y: 5, z: 3, anchor: "surface" }), { capabilities: WALK }),
  null, "surface + walker: no path");
console.log("PASS anchor surface refused to walker");
}

console.log("liquid-anchor-nav.test.mjs: ALL PASS");
