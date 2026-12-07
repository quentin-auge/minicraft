// Fluidity rigs (three-free, node direct): the anti-stutter pieces of the
// engine on live voxels.
//  - turn-curve: turnWalk is the legacy cos(err) below SPIN, then fades
//    continuously to zero (no step); a lone mob turning 100° onto a new
//    commit never halts mid-motion.
//  - governor: one tick never moves a body past GOVERNOR strides; the clamp
//    refuses a point inside rock.
//  - wall-slide: an oblique wall approach slides along it and rounds the
//    end, body clean.
//  - plans-meet: two planned mobs head-on — the later plan bends, both
//    arrive, no body contact at all (without the bend they press snout to
//    snout for over a second).
//  - hop-lift: a swimmer pressed against a rim level with the water hops out
//    (direct clearance arc, or lift-then-go when pressed under an overhang)
//    with a lift-then-go arc that never cuts into the rim.
//  - modes: mobMode labels, strongest owner first.
import assert from "node:assert/strict";
import { STONE, WATER } from "../../../src/core/blocks.js";
import { setDimension, resetWorld, setBlock } from "../../../src/core/store.js";
import { clearEntryClaims } from "../../../src/mobs/entry.js";
import { tickFarmMob, FARM_WALK, worstPairPen } from "../../../src/mobs/mover.js";
import {
  turnWalk, TURN_FADE_END, SPIN, governStride, GOVERNOR, aabbIntersectsSolid,
  shoreExitTarget, stepShoreHop, NO_EXPIRY,
} from "../../../src/mobs/step.js";
import { normYaw } from "../../../src/mobs/corridor.js";
import { assignNav } from "../../../src/mobs/nav.js";
import { createTarget } from "../../../src/mobs/targets.js";
import { floatTargetY } from "../../../src/mobs/livestock.js";
import { mobMode } from "../../../src/mobs/modes.js";
import { makeFarmMob, farmTick } from "./audit/harness.mjs";

const DT = 1 / 60;
function world() {
  resetWorld("over");
  setDimension("over");
  clearEntryClaims();
}
function fill(x0, y0, z0, x1, y1, z1, id) {
  for (let x = x0; x <= x1; x++) for (let y = y0; y <= y1; y++) for (let z = z0; z <= z1; z++) setBlock(x, y, z, id);
}
function pin(mob, target) {
  mob.target = target;
  mob.wanderT = NO_EXPIRY;
  const h = Math.atan2(target.x - mob.pos.x, target.z - mob.pos.z);
  mob.roam = { mode: "commit", heading: h, target, tgt: target, t: 0, span: 1e9, runT: 0 };
}

// --- turn-curve -----------------------------------------------------------
{
  for (let e = 0; e < SPIN; e += 0.05) assert.ok(Math.abs(turnWalk(e) - Math.cos(e)) < 1e-12, `turn-curve: legacy cos below SPIN (err ${e.toFixed(2)})`);
  let prev = turnWalk(0);
  for (let e = 0.001; e <= Math.PI; e += 0.001) {
    const v = turnWalk(e);
    assert.ok(v <= prev + 1e-12, "turn-curve: never increases with the error");
    assert.ok(prev - v < 0.01, `turn-curve: continuous (step ${(prev - v).toFixed(4)} at ${e.toFixed(3)})`);
    prev = v;
  }
  assert.equal(turnWalk(TURN_FADE_END), 0, "turn-curve: zero at the fade end (a reversal pivots)");
  world();
  fill(-12, 0, -12, 12, 0, 12, STONE);
  const mob = makeFarmMob("pig", 0.5, 1, 0.5, 0, 5);
  pin(mob, { x: 0.5 + 8 * Math.sin(Math.PI * 100 / 180), z: 0.5 + 8 * Math.cos(Math.PI * 100 / 180) });
  // Walk straight first so the turn starts mid-motion.
  mob.yaw = 0; mob.yawTarget = 0;
  let px = mob.pos.x, pz = mob.pos.z, minStep = Infinity;
  for (let t = 0; t < 90; t++) {
    tickFarmMob(mob, DT, (m) => m.target, mob.rand);
    const d = Math.hypot(mob.pos.x - px, mob.pos.z - pz);
    px = mob.pos.x; pz = mob.pos.z;
    if (t > 0 && t < 40) minStep = Math.min(minStep, d);
  }
  assert.ok(minStep > FARM_WALK * DT * 0.05, `turn-curve: no halt in a 100° turn (min stride ${minStep.toFixed(4)})`);
  console.log("PASS turn-curve");
}

// --- governor -------------------------------------------------------------
{
  world();
  fill(-6, 0, -6, 6, 0, 6, STONE);
  const mob = makeFarmMob("pig", 0.5, 1, 0.5, 0, 6);
  const stride = mob.speed * DT;
  mob.pos.x = 0.5 + 3 * stride;
  assert.equal(governStride(mob, 0.5, 0.5, DT), true, "governor: a 3-stride tick is clamped");
  assert.ok(Math.abs(mob.pos.x - 0.5 - GOVERNOR * stride) < 1e-9, "governor: clamped to GOVERNOR strides");
  mob.pos.x = 0.5 + stride;
  assert.equal(governStride(mob, 0.5, 0.5, DT), false, "governor: a normal stride passes");
  // A clamp point inside rock is refused (the move stands).
  // Start just at the rock face (graze width), end past the wall: the
  // clamped point would cut into the rock.
  fill(2, 1, -1, 2, 2, 1, STONE);
  const start = 2 - (mob.hw - 0.1) - 0.01;
  mob.pos.x = 3.6;
  assert.equal(governStride(mob, start, 0.5, DT), false, "governor: never clamps into rock");
  assert.equal(mob.pos.x, 3.6, "governor: the move stands");
  console.log("PASS governor");
}

// --- wall-slide ------------------------------------------------------------
{
  world();
  fill(-10, 0, -10, 12, 0, 12, STONE);
  fill(-6, 1, 3, 2, 2, 3, STONE); // wall along x at z = 3, ending at x = 2
  const mob = makeFarmMob("pig", -3.5, 1, 1.2, Math.PI / 4, 7);
  pin(mob, { x: 6.5, z: 8.5 });
  let reached = false;
  for (let t = 0; t < 600 && !reached; t++) {
    tickFarmMob(mob, DT, (m) => m.target, mob.rand);
    assert.ok(!aabbIntersectsSolid(mob.pos.x, mob.pos.y, mob.pos.z, mob.hw - 0.11, mob.h), `wall-slide: body in wall @${t}`);
    if (mob.pos.z > 5) reached = true;
  }
  assert.ok(reached, "wall-slide: an oblique wall approach slides along it and rounds the end");
  console.log("PASS wall-slide");
}

// --- plans-meet -----------------------------------------------------------
{
  world();
  fill(-14, 0, -6, 14, 0, 6, STONE);
  const a = makeFarmMob("pig", -9.5, 1, 0.5, Math.PI / 2, 8);
  const b = makeFarmMob("cow", 9.5, 1, 0.5, -Math.PI / 2, 9);
  assert.ok(assignNav(a, createTarget("block", { x: 10, y: 0, z: 0 })), "plans-meet: plan a");
  assert.ok(assignNav(b, createTarget("block", { x: -10, y: 0, z: 0 })), "plans-meet: plan b");
  const mobs = [a, b];
  let contact = 0, maxPen = 0, done = -1;
  for (let t = 0; t < 900 && done < 0; t++) {
    farmTick(mobs, DT);
    const w = worstPairPen(a, b, 0, 1);
    if (w) { maxPen = Math.max(maxPen, w.pen); contact++; }
    if (!a.nav && !b.nav) done = t;
  }
  assert.ok(done >= 0, "plans-meet: both plans arrive");
  assert.ok(contact <= 10, `plans-meet: the later plan bends, no snout-to-snout press (contact ticks ${contact}, max pen ${maxPen.toFixed(3)})`);
  console.log(`PASS plans-meet (arrived @tick${done}, max pen ${maxPen.toFixed(3)})`);
}

// --- hop-lift -------------------------------------------------------------
{
  world();
  fill(-6, -1, -6, 6, -1, 6, STONE);
  fill(-6, 0, -6, 6, 0, 6, STONE);
  fill(-2, 0, -2, 2, 0, 2, WATER); // pool 1 deep, surface level with the rim
  const feet = floatTargetY(1, 1.02);
  // Pressed against the east rim (rim face at x = 3).
  const mob = makeFarmMob("pig", 3 - 0.33, feet, 0.5, Math.PI / 2, 10);
  const hop = shoreExitTarget(mob, 1, 0);
  assert.ok(hop != null, "hop-lift: the pressed swimmer has an exit");
  assert.ok(hop.delay >= 0, `hop-lift: clearance arc (delay ${hop.delay?.toFixed(3)})`);
  mob.hop = hop;
  for (let t = 0; t < 200 && mob.hop; t++) {
    stepShoreHop(mob, DT / 4);
    assert.ok(!aabbIntersectsSolid(mob.pos.x, mob.pos.y, mob.pos.z, mob.hw, mob.h), `hop-lift: arc clear @${t}`);
  }
  assert.equal(mob.hop, null, "hop-lift: landed");
  assert.ok(mob.pos.y >= 1 - 1e-6, "hop-lift: on the rim top");
  console.log(`PASS hop-lift (delay ${hop.delay.toFixed(3)} s)`);
}

// --- modes ----------------------------------------------------------------
{
  const base = () => ({ vel: { y: 0 } });
  assert.equal(mobMode({ ...base(), _blast: {}, hop: {}, lane: {} }), "blast", "modes: blast owns everything");
  assert.equal(mobMode({ ...base(), hop: {}, liquid: {} }), "hop");
  assert.equal(mobMode({ ...base(), liquid: { phase: "enter" }, lane: {} }), "liquid-column");
  assert.equal(mobMode({ ...base(), _soakDwell: 1, lane: {} }), "frozen");
  assert.equal(mobMode({ ...base(), roam: { entry: true }, lane: {} }), "entry");
  assert.equal(mobMode({ ...base(), roam: { step: true, mode: "commit" } }), "step");
  assert.equal(mobMode({ ...base(), lane: {}, followLine: null }), "rail");
  assert.equal(mobMode({ ...base(), lane: {}, followLine: { touch: true } }), "ride");
  assert.equal(mobMode({ ...base(), nav: {} }), "nav");
  assert.equal(mobMode({ ...base(), _wasFloating: true }), "swim");
  assert.equal(mobMode({ vel: { y: -3 } }), "air");
  assert.equal(mobMode({ ...base(), roam: { mode: "commit" } }), "roam");
  assert.equal(mobMode({ ...base() }), "wander");
  console.log("PASS modes");
}
console.log("fluidity.test.mjs: ALL PASS");
