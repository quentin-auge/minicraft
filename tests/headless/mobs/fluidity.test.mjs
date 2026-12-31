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
import { KINDS } from "./kinds.mjs";
import assert from "node:assert/strict";
import { STONE, WATER } from "../../../src/core/blocks.js";
import { setDimension, resetWorld, setBlock } from "../../../src/core/store.js";
import { clearEntryClaims } from "../../../src/mobs/entry.js";
import { tickFarmMob, FARM_WALK, worstPairPen, peerPenAt, mobBlockedAt } from "../../../src/mobs/mover.js";
import { peerYOverlap, mobVolumeY } from "../../../src/mobs/collide.js";
import { extrapolate } from "../../../src/mobs/forecast.js";
import {
  turnWalk, TURN_FADE_END, SPIN, governStride, GOVERNOR, aabbIntersectsSolid,
  shoreExitTarget, stepShoreHop, NO_EXPIRY,
} from "../../../src/mobs/step.js";
import { normYaw } from "../../../src/mobs/corridor.js";
import { assignNav } from "../../../src/mobs/nav.js";
import { createTarget } from "../../../src/mobs/targets.js";
import { floatTargetY, LIVESTOCK_SPECS, specCircles } from "../../../src/mobs/livestock.js";
import { registerMobType, mobType } from "../../../src/mobs/registry.js";
// The audit harness registers pig/cow only; cat joins it here (guarded).
if (!mobType("cat")) registerMobType({ key: "cat", capabilities: { walk: true, float: true, grabbable: true } });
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

for (const KIND of KINDS) {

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
  const mob = makeFarmMob(KIND, 0.5, 1, 0.5, 0, 5);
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
  const mob = makeFarmMob(KIND, 0.5, 1, 0.5, 0, 6);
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
  fill(-10, 0, -10, 30, 0, 12, STONE); // east apron sized for the cow's longer slide (below)
  fill(-6, 1, 3, 2, 2, 3, STONE); // wall along x at z = 3, ending at x = 2
  const mob = makeFarmMob(KIND, -3.5, 1, 1.2, Math.PI / 4, 7);
  pin(mob, { x: 6.5, z: 8.5 });
  // Pig/cat latch the touch ride on this draw sequence and round the end
  // on the lane (~300 ticks). The cow's sequence never latches: it slides
  // the wall's length under roam commits (re-picked headings) and rounds
  // the end under drive alone (~1000 ticks), the wolf too — same invariant (body clean,
  // end rounded), kind-sized budget.
  const maxTicks = KIND === "cow" || KIND === "wolf" ? 1800 : 600;
  let reached = false;
  for (let t = 0; t < maxTicks && !reached; t++) {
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
  const a = makeFarmMob(KIND, -9.5, 1, 0.5, Math.PI / 2, 8);
  const b = makeFarmMob(KIND, 9.5, 1, 0.5, -Math.PI / 2, 9);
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
  const shp = specCircles(LIVESTOCK_SPECS[KIND]);
  const feet = floatTargetY(1, shp.h);
  // Pressed against the east rim (rim face at x = 3).
  const mob = makeFarmMob(KIND, 3 - (shp.hw + 0.01), feet, 0.5, Math.PI / 2, 10);
  const hop = shoreExitTarget(mob, 1, 0);
  assert.ok(hop != null, "hop-lift: the pressed swimmer has an exit");
  assert.ok(hop.hold > 0, `hop-lift: pressed on the rim, it rises before it travels (hold ${hop.hold?.toFixed(3)})`);
  mob.hop = hop;
  for (let t = 0; t < 200 && mob.hop; t++) {
    stepShoreHop(mob, DT / 4);
    assert.ok(!aabbIntersectsSolid(mob.pos.x, mob.pos.y, mob.pos.z, mob.hw, mob.h), `hop-lift: arc clear @${t}`);
  }
  assert.equal(mob.hop, null, "hop-lift: landed");
  assert.ok(mob.pos.y >= 1 - 1e-6, "hop-lift: on the rim top");
  console.log(`PASS hop-lift (hold ${hop.hold.toFixed(3)} s)`);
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
// --- 3D peer volumes: conflicts read body/commit volumes, not a
// same-level point test — a step commit's volume spans stance to
// landing at any Δ, so a peer at the landing level conflicts
// during the step even though the takeoff pose is levels away.
{
  const pig = (x, y, z, seed) => makeFarmMob(KIND, x, y, z, 0, seed);
  const a = pig(0.5, 1, 0.5, 201);
  const above1 = pig(0.5, 2, 0.5, 202); // Δ1, same XZ (pig h>1: volumes overlap)
  const above2 = pig(0.5, 3, 0.5, 203); // Δ2, same XZ (disjoint)
  const sx = Math.sin(a.yaw), sz = Math.cos(a.yaw);
  const overlap1 = a.h > 1; // pig 1.02 / cow 1.3 overlap a Δ1 neighbour; cat 0.98 does not
  assert.equal(peerYOverlap(a, above1), overlap1, `volumes ${KIND}: Δ1 overlap reads h=${a.h.toFixed(2)}`);
  assert.equal(peerPenAt(a, a.pos.x, a.pos.z, sx, sz, a.pos.y, [above1]) > 0, overlap1,
    `volumes ${KIND}: Δ1 same-XZ probe ${overlap1 ? "penetrates" : "is clear"}`);
  assert.ok(!peerYOverlap(a, above2), "volumes: Δ2 bodies are disjoint");
  assert.equal(peerPenAt(a, a.pos.x, a.pos.z, sx, sz, a.pos.y, [above2]), 0,
    "volumes: Δ2 same-XZ probe is clear");
  // Synthetic Δ=2 step commit (stepY two levels up): the volume
  // bridges takeoff→landing, so the landing-level peer conflicts
  // throughout, while the takeoff-level probe pose stays clear of
  // it (approach not blocked prematurely).
  a.roam = { step: true, stepY: a.pos.y + 2, mode: "commit" };
  const land = pig(2.5, 3, 0.5, 204);
  assert.ok(peerYOverlap(a, land), "volumes: Δ2 commit volume reaches the landing level");
  assert.ok(peerPenAt(a, land.pos.x, land.pos.z, sx, sz, 3, [land]) > 0,
    "volumes: probe at landing level is blocked by the landing peer");
  assert.equal(peerPenAt(a, land.pos.x, land.pos.z, sx, sz, 1, [land]), 0,
    "volumes: probe at takeoff level is not blocked by the landing peer");
  assert.ok(mobBlockedAt(a, land.pos.x, land.pos.z, 3, [land]),
    "volumes: mobBlockedAt agrees at the landing level");
  // Symmetric step-down: volume spans down to the landing level.
  a.pos.y = 3; a.roam = { step: true, stepY: 1, mode: "commit" };
  const below = pig(2.5, 1, 0.5, 205);
  assert.ok(peerYOverlap(a, below), "volumes: Δ2 step-down volume reaches the low peer");
  assert.ok(mobVolumeY(a)[1] >= 3 + a.h - 1e-9 && mobVolumeY(a)[0] <= 1 + 1e-9,
    "volumes: step-down span covers stance..landing");
  console.log("PASS peer-volumes-3d");
}

// --- 3D predicted samples: the planner's trajectories carry the
// mob's vertical profile (step stance→landing span during the
// crossing metre, landing level after; plain stance before), and
// on flat ground every sample is the legacy body volume — the 2D
// prediction as the Δ=0 case of the same profile.
{
  const walker = makeFarmMob(KIND, 0.5, 1, 0.5, 0, 301);
  const flat = extrapolate(walker, 0, 1.9);
  assert.ok(flat.length >= 12, "samples: horizon sampled");
  for (const s of flat) {
    assert.equal(s.y, 1, "samples: flat mob holds its level");
    assert.ok(Math.abs(s.lo - 1) < 1e-9 && Math.abs(s.hi - (1 + walker.h)) < 1e-9,
      "samples: flat volume is the plain body");
  }
  const stepper = makeFarmMob(KIND, 0.5, 1, 0.5, 0, 302);
  stepper.target = { x: 0.5, z: 4.5 };
  stepper.roam = { mode: "commit", step: true, stepY: 3, heading: 0, target: stepper.target, tgt: stepper.target, t: 0, span: 30 };
  const prof = extrapolate(stepper, 0, 1.9); // landing centre 4 m ahead
  const pre = prof.find((s) => s.z < 2.5);
  assert.ok(pre && Math.abs(pre.lo - 1) < 1e-9 && Math.abs(pre.hi - (1 + stepper.h)) < 1e-9,
    "samples: approach reads stance only (no premature span)");
  const cross = prof.find((s) => s.z >= 3.4 && s.z <= 4.6);
  assert.ok(cross && cross.lo <= cross.y + 1e-9 && cross.hi >= 3 + stepper.h - 1e-9,
    `samples: crossing spans feet→landing (lo=${cross?.lo} y=${cross?.y} hi=${cross?.hi})`);
  const post = prof[prof.length - 1];
  assert.ok(Math.abs(post.y - 3) < 1e-9 && Math.abs(post.lo - 3) < 1e-9 &&
    Math.abs(post.hi - (3 + stepper.h)) < 1e-9, "samples: past the landing the mob walks at stepY");
  console.log("PASS forecast-samples-3d");
}
} // KINDS

console.log("fluidity.test.mjs: ALL PASS");
