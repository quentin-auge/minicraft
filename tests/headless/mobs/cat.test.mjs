// Cat: third farm livestock. Master's body plan (hw 0.16 / h 0.98) as
// data, three equiprobable robes, farm capabilities (walk + float) — but
// the step window splits: dry steps 5 up/down through the generalized
// hop (pig/cow stay 1), liquid entry/exit capped at the global wet rule
// WET_STEP 1 for every kind. Pins the spec, the robe draw, the dry ±5
// datum/nav/scan windows, the 6-high refusal, and the wet caps (shore
// rim above the surface refuses, entry drop into water two below the
// bank refuses, one-below entry still rides).
// Three-free, node direct, on live voxels through the real planner/mover.
import assert from "node:assert/strict";
import { STONE, WATER } from "../../../src/core/blocks.js";
import { setDimension, resetWorld, setBlock } from "../../../src/core/store.js";
import { LIVESTOCK_SPECS, specCircles, specColors, pickRobe, WET_STEP, paintRole } from "../../../src/mobs/livestock.js";
import { planPath } from "../../../src/mobs/nav.js";
import { stanceEdge } from "../../../src/mobs/moves.js";
import { shoreExitTarget, effStepUp, wetStepUpOf, wetDropOf } from "../../../src/mobs/step.js";
import { scanStep } from "../../../src/mobs/stairs.js";
import { createTarget } from "../../../src/mobs/targets.js";
import { floatTargetY } from "../../../src/core/floatability.js";

const FLOAT_CAPS = { walk: true, float: true };

function makeCat(x, y, z) {
  const spec = LIVESTOCK_SPECS.cat;
  const shape = specCircles(spec);
  return {
    type: "cat", dim: "over", pos: { x, y, z }, vel: { y: 0 },
    hw: shape.hw, h: shape.h, nose: shape.nose, tail: shape.tail,
    maxDrop: spec.drop, stepUp: spec.stepUp, robe: 0,
    alive: true, root: null, floatCapable: true, yaw: 0, yawTarget: 0,
  };
}
const dry = (x, y, z) => ({ x, y, z, wet: false, surface: null });

// --- spec: master's cat plan, robes, circles -------------------------------
{
  const spec = LIVESTOCK_SPECS.cat;
  assert.equal(spec.hw, 0.16, "cat: hw is master's baby AABB half-width");
  assert.equal(spec.h, 0.98, "cat: h is master's baby AABB height");
  assert.equal(spec.drop, 5, "cat: dry drop 5");
  assert.equal(spec.stepUp, 5, "cat: dry stepUp 5");
  assert.equal(LIVESTOCK_SPECS.pig.drop, 1, "pig: dry drop stays 1");
  assert.equal(LIVESTOCK_SPECS.cow.stepUp, 1, "cow: dry stepUp stays 1");
  assert.equal(WET_STEP, 1, "wet: the global wet window is 1");
  for (const kind of ["pig", "cow", "cat", "wolf", "villager", "baby_villager"]) {
    assert.equal(wetStepUpOf({ type: kind }), 1, `wet: ${kind} wetStepUpOf is the global 1`);
    assert.equal(wetDropOf({ type: kind }), 1, `wet: ${kind} wetDropOf is the global 1`);
  }
  assert.equal(spec.robes.length, 3, "cat: three robes");
  assert.equal(pickRobe(spec, () => 0), 0, "cat: robe draw low third");
  assert.equal(pickRobe(spec, () => 0.5), 1, "cat: robe draw mid third");
  assert.equal(pickRobe(spec, () => 0.99), 2, "cat: robe draw top third");
  assert.equal(specColors(spec, 0).body, 0xdd8a3c, "cat: ginger robe");
  assert.equal(specColors(spec, 0).eye, 0x111111, "cat: ginger robe ink eyes");
  assert.equal(specColors(spec, 1).eye, 0x3d9e63, "cat: black robe green eyes");
  assert.ok(!(spec.extras ?? []).some((e) => e.color === "dark"), "cat: no back stripes extra");
  assert.ok(spec.robes.every((r) => !("dark" in r)), "cat: robes carry no stripe color");
  assert.equal(paintRole(spec.snout.slot), "coat", "cat: snout takes the tint exactly (coat role)");
  assert.equal(paintRole(spec.extras[0].slot), "coat", "cat: belly takes the tint exactly (coat role)");
  assert.equal(paintRole(spec.tail.parts[1].slot), "coat", "cat: tail tip takes the tint exactly (coat role)");
  const shape = specCircles(spec);
  assert.equal(shape.hw, 0.16, "cat circles: hw");
  assert.ok(shape.h <= 0.99 && shape.h >= 0.98, `cat circles: h from spec/parts, got ${shape.h}`);
  assert.ok(shape.grabSide >= 0.16, `cat circles: grab side covers the flush belly shell (hw floor), got ${shape.grabSide}`);
  assert.ok(shape.grabFront > 0.5, `cat circles: muzzle reaches forward, got ${shape.grabFront}`);
  console.log("PASS cat-spec");
}

// --- dry window: +5 offered, +6 refused, −5 offered, −6 refused ------------
{
  resetWorld("over");
  setDimension("over");
  for (let x = 0; x <= 12; x++) for (let z = 0; z <= 6; z++) {
    setBlock(x, 0, z, STONE); setBlock(x, 1, z, STONE); // ground top 2
    if (x >= 5 && x <= 6) for (let y = 2; y <= 6; y++) setBlock(x, y, z, STONE); // top 7 (+5)
    if (x >= 8) for (let y = 2; y <= 7; y++) setBlock(x, y, z, STONE); // top 8 (+6 from top 2 row)
  }
  const mob = makeCat(2.5, 2, 3.5);
  const ctx = { mob, canFloat: true, maxDrop: LIVESTOCK_SPECS.cat.drop };
  const up5 = stanceEdge(ctx, dry(4, 2, 3), 5, 3);
  assert.ok(up5 && !up5.wet && up5.y === 7, `dry: +5 step offered, got ${JSON.stringify(up5)}`);
  const up6 = stanceEdge(ctx, dry(7, 2, 3), 8, 3);
  assert.equal(up6, null, "dry: +6 wall refuses (stepUp 5)");
  const down5 = stanceEdge(ctx, dry(5, 7, 3), 4, 3);
  assert.ok(down5 && !down5.wet && down5.y === 2, `dry: −5 drop offered, got ${JSON.stringify(down5)}`);
  const down6 = stanceEdge(ctx, dry(8, 8, 3), 7, 3);
  assert.equal(down6, null, "dry: −6 drop refuses (maxDrop 5) or walls");
  console.log("PASS cat-dry-window");
}

// --- free step scan: the executor offers ±2 (and beyond) both ways ----------
{
  resetWorld("over");
  setDimension("over");
  for (let x = 0; x <= 12; x++) for (let z = 0; z <= 6; z++) {
    setBlock(x, 0, z, STONE); setBlock(x, 1, z, STONE); // ground top 2
    if (x >= 5) { setBlock(x, 2, z, STONE); setBlock(x, 3, z, STONE); } // platform top 4
  }
  const upMob = makeCat(2.5, 2, 3.5);
  upMob.yaw = Math.PI / 2; upMob.yawTarget = Math.PI / 2;
  const up = scanStep(upMob);
  assert.ok(up && up.y === 4 && up.sign > 0, `scan: +2 offered to the cat (window 5), got ${JSON.stringify(up?.y)}`);
  const downMob = makeCat(5.5, 4, 3.5);
  downMob.yaw = -Math.PI / 2; downMob.yawTarget = -Math.PI / 2;
  const down = scanStep(downMob);
  assert.ok(down && down.y === 2 && down.sign < 0, `scan: −2 offered to the cat, got ${JSON.stringify(down?.y)}`);
  console.log("PASS cat-step-scan");
}

// --- nav: route over the 2-riser, refusal at the 6-riser -------------------
{
  const mob = makeCat(2.5, 2, 3.5);
  const p = planPath(mob, createTarget("block", { x: 9, y: 3, z: 3 }), { capabilities: FLOAT_CAPS });
  assert.ok(p, "nav: a route climbs the 2-riser");
  assert.deepEqual(p.goal, { x: 9, y: 4, z: 3 }, "nav: arrival on the platform top");
  console.log("PASS cat-nav-climb");
}
{
  resetWorld("over");
  setDimension("over");
  for (let x = 0; x <= 12; x++) for (let z = 0; z <= 6; z++) {
    setBlock(x, 0, z, STONE); setBlock(x, 1, z, STONE); // ground top 2
    if (x >= 6) for (let y = 2; y <= 7; y++) setBlock(x, y, z, STONE); // plateau top 8 (+6 wall)
  }
  const mob = makeCat(2.5, 2, 3.5);
  const p = planPath(mob, createTarget("block", { x: 9, y: 7, z: 3 }), { capabilities: FLOAT_CAPS });
  assert.equal(p, null, "nav: the 6-riser refuses the cat");
  console.log("PASS cat-nav-refusal");
}

// --- wet shore cap: rim above the surface refuses, flush bank hops ---------
{
  resetWorld("over");
  setDimension("over");
  for (let x = 0; x <= 8; x++) for (let z = 0; z <= 6; z++) {
    setBlock(x, 0, z, STONE);
    if (x <= 2) for (let y = 1; y <= 5; y++) setBlock(x, y, z, WATER); // surface top 6
    if (x >= 3) for (let y = 1; y <= 7; y++) setBlock(x, y, z, STONE); // bank top 8 = surface + 2
  }
  const mob = makeCat(2.5, floatTargetY(6, LIVESTOCK_SPECS.cat.h), 3.5);
  mob.yaw = Math.PI / 2; mob.yawTarget = Math.PI / 2;
  assert.equal(effStepUp(mob), 1, "wet: afloat step window caps at the global wet 1");
  assert.equal(wetStepUpOf(mob), 1, "wet: wetStepUpOf");
  assert.equal(wetDropOf(mob), 1, "wet: wetDropOf");
  assert.equal(shoreExitTarget(mob, 1, 0), null,
    "wet: the +2-above-surface rim refuses (dry stepUp 5 does not apply afloat)");
  // Flush bank (top at the surface): the shore hop rides.
  resetWorld("over");
  setDimension("over");
  for (let x = 0; x <= 8; x++) for (let z = 0; z <= 6; z++) {
    setBlock(x, 0, z, STONE);
    if (x <= 2) for (let y = 1; y <= 5; y++) setBlock(x, y, z, WATER); // surface top 6
    if (x >= 3) for (let y = 1; y <= 5; y++) setBlock(x, y, z, STONE); // bank top 6 = surface
  }
  const hop = shoreExitTarget(mob, 1, 0);
  assert.ok(hop && Math.floor(hop.toX) === 3, `wet: flush bank hops, got ${JSON.stringify(hop)}`);
  console.log("PASS cat-wet-shore-cap");
}

// --- wet entry cap: water two below the bank refuses, one below rides ------
{
  const build = (waterTopY) => {
    resetWorld("over");
    setDimension("over");
    for (let x = 0; x <= 10; x++) for (let z = 0; z <= 6; z++) {
      setBlock(x, 0, z, STONE);
      if (x <= 3) for (let y = 1; y <= 3; y++) setBlock(x, y, z, STONE); // bank top 4
      if (x >= 4) for (let y = 1; y <= waterTopY; y++) setBlock(x, y, z, WATER); // surface top waterTopY+1
    }
  };
  const mob = makeCat(2.5, 4, 3.5);
  const ctx = { mob, canFloat: true, maxDrop: LIVESTOCK_SPECS.cat.drop };
  build(1); // surface top 2: two below the bank tread — dry drop 5 would allow, wet cap refuses
  assert.equal(stanceEdge(ctx, dry(3, 4, 3), 4, 3), null,
    "wet-entry: stepping into water two below the bank refuses (wetDrop 1)");
  build(2); // surface top 3: one below the tread — rides like the pig entry
  const edge = stanceEdge(ctx, dry(3, 4, 3), 4, 3);
  assert.ok(edge && edge.wet && edge.surface === 3,
    `wet-entry: water one below the bank rides, got ${JSON.stringify(edge)}`);
  console.log("PASS cat-wet-entry-cap");
}

console.log("cat.test.mjs: ALL PASS");
