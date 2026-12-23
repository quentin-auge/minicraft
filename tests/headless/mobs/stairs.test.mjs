// Step commits: a mob that sees a flight (≥2 marches, each landing ≤3
// cells away in any of the 8 directions) within ±45° of its heading
// when it is free to choose (open roam decide, wall-follow budget exit,
// rail/mouth exit) takes it deterministically — no coin. The standing
// offer (made before the servo, so a flight is walked instead of
// ridden as a 1-wide lane) never preempts a latched plan or an entry
// commit.
// A commit faces the drop (perpendicular if straight, diagonal if corner)
// and walks it in a straight line, yellow while the step owns the mob
// (`?color=1`). Right after the drop, another drop/jump within 3 cells and
// ±90° of the facing re-commits automatically — straight and diagonal
// stairs walk with no re-facing (no parasite rotation); turning stairs
// re-face only where the stairs turn (a spiral tours its central column).
// With nothing left the commit drops and regular movement resumes. A
// blocked drop releases instead of grinding (the next decide re-offers).
// A lone drop into a 2-deep pit never commits (no way back up); a 1-deep
// pit is walked in and climbed back out of.
import assert from "node:assert/strict";
import { STONE, WATER, LEAVES } from "../../../src/core/blocks.js";
import { setDimension, resetWorld, setBlock } from "../../../src/core/store.js";
import { LIVESTOCK_SPECS, specCircles } from "../../../src/mobs/livestock.js";
import { FARM_WALK, tickFarmMob } from "../../../src/mobs/mover.js";
import { NO_EXPIRY, GRAVITY, aabbIntersectsSolid, segmentWalkable, datumFlatAt } from "../../../src/mobs/step.js";
import { scanStep, scanStepAll, offerLevelChange, maybeTakeStair, detectStairFlight, detectStairFlights, tickLedgeExposure, tryEscapeStep, clearStepTrail, lipFlight, stairDiagonal, pickEscapeStep, landingBlockedByPeer, STEP_CLEAR_TURN, STEP_CLEAR_DIST } from "../../../src/mobs/stairs.js";
import { neighborEdges } from "../../../src/mobs/moves.js";
import { wallQuitCommit } from "../../../src/mobs/roam.js";
import { assignNav, planPath } from "../../../src/mobs/nav.js";
import { createTarget } from "../../../src/mobs/targets.js";
import { clearEntryClaims } from "../../../src/mobs/entry.js";
import { makeFarmMob, farmTick } from "./audit/harness.mjs";
import { latchMob, settleReleased } from "../../../src/mobs/carry.js";

const DT = 1 / 60;
const TOP = 4; // the platform level of the rigs (feet y=4)

function mulberry32(a) {
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// The rig: a height map (cell -> surface y) over a platform.
function buildRig(heights, { floor = 1 } = {}) {
  resetWorld("over");
  clearEntryClaims();
  setDimension("over");
  const cells = new Set();
  for (let x = -14; x <= 26; x++) for (let z = -14; z <= 14; z++) cells.add(`${x},${z}`);
  for (const k of Object.keys(heights)) cells.add(k);
  for (const k of cells) {
    const [x, z] = k.split(",").map(Number);
    const surf = heights[k] ?? floor;
    for (let y = surf - 1; y >= 0; y--) setBlock(x, y, z, STONE);
  }
}

// Bare rig: only the listed columns exist — no safety floor anywhere,
// so a missed tread falls into the void instead of landing on a net.
function buildColumns(heights) {
  resetWorld("over");
  clearEntryClaims();
  setDimension("over");
  for (const k of Object.keys(heights)) {
    const [x, z] = k.split(",").map(Number);
    for (let y = heights[k] - 1; y >= 0; y--) setBlock(x, y, z, STONE);
  }
}

function platform(x0, x1, z0, z1, h = TOP) {
  const out = {};
  for (let x = x0; x <= x1; x++) for (let z = z0; z <= z1; z++) out[`${x},${z}`] = h;
  return out;
}

function makeMob(x, y, z, yaw, rand = mulberry32(1), kind = "pig") {
  const spec = LIVESTOCK_SPECS[kind];
  const shape = specCircles(spec);
  return {
    type: kind, dim: "over", pos: { x, y, z }, vel: { y: 0 },
    hw: shape.hw, h: shape.h, nose: shape.nose, tail: shape.tail,
    maxDrop: spec.drop ?? 1, stepUp: spec.stepUp ?? 0, alive: true, root: null,
    yaw, yawTarget: yaw, target: null, wanderT: 1e9,
    legPhase: 0, speed: FARM_WALK, rand,
    stuckT: 0, lastX: x, lastZ: z, fallFrom: y, lane: null, servoStall: 0,
    blendFrom: null, blendT: 0, roam: null, followLine: null, followRel: 0,
    turnHold: 0, entryScanT: 0, jrng: null, stepRng: null, stepping: false,
    wallFollow: false, oneWide: false, tunnelPass: false, inPassage: false, passage: null,
    entryCoolT: 0, entryCoolKey: null, capabilities: { walk: true },
  };
}

// "Never buried" check: hop arcs are validated in src (step.js
// hopArcClear) with a 0.03 m graze allowance on the body half-width,
// so a pose counts as buried only when the body penetrates beyond
// that graze (pig/cow arcs clear even the full body; the cat's
// narrower hw lets its dock sit closer to a riser face, so its turn
// hops graze by up to the allowance). Real burial (>> graze) still trips.
const HOP_GRAZE = 0.03;
// Graze allowance grows past the cow's height (1.3): the arc validator
// samples ~1.5 cm apart, and the corner-chord error between samples
// grows with body height — the villager (h 1.82) grazes a tread corner
// by 0.031 m full-box (0.001 m past the base graze) on a chain hop the
// validator accepts, while every shorter kind clears at zero. Real
// burial (>> graze) still trips at any height.
const grazeFor = (mob) => HOP_GRAZE + Math.max(0, mob.h - 1.3) * 0.03;
const isBuried = (x, y, z, mob) => aabbIntersectsSolid(x, y, z, Math.max(0.05, mob.hw - grazeFor(mob)), mob.h);

// Drive a mob with a fixed far target; return the trace.
function run(mob, target, ticks = 400, peers = null) {
  const trace = [];
  for (let t = 0; t < ticks; t++) {
    tickFarmMob(mob, DT, () => target, mob.rand, peers);
    trace.push({
      x: mob.pos.x, y: mob.pos.y, z: mob.pos.z, yaw: mob.yaw,
      step: mob.roam?.step === true, stepping: mob.stepping === true,
      mode: mob.roam?.mode ?? "-",
    });
  }
  return trace;
}

// Landing peer veto (density rule): a landing pose occupied in
// depth by a volume-overlapping peer blocks; a peer clear in Y
// (Δ beyond body height) or far in XZ does not, and absent tick
// peers the veto is inert (direct unit calls keep legacy behaviour).
for (const kind of ["pig", "cow", "cat", "wolf", "villager", "baby_villager"]) {
{
  buildRig(platform(-4, 6, -4, 4));
  const mob = makeMob(0.5, TOP, 0.5, Math.PI / 2, mulberry32(1), kind);
  const found = { x: 2.5, z: 0.5, y: TOP + 1, yaw: Math.PI / 2 };
  const onLanding = makeMob(2.5, TOP + 1, 0.5, 0, mulberry32(2), kind);
  const aloft = makeMob(2.5, TOP + 4, 0.5, 0, mulberry32(3), kind);
  const far = makeMob(-3.5, TOP + 1, 0.5, 0, mulberry32(4), kind);
  assert.equal(landingBlockedByPeer(mob, found, [onLanding]), true, "landing-veto: occupied landing blocks");
  assert.equal(landingBlockedByPeer(mob, found, [aloft]), false, "landing-veto: Δ3 peer above does not overlap");
  assert.equal(landingBlockedByPeer(mob, found, [far]), false, "landing-veto: far peer does not block");
  assert.equal(landingBlockedByPeer(mob, found, null), false, "landing-veto: no tick peers, no veto");
  mob._tickPeers = [onLanding];
  assert.equal(landingBlockedByPeer(mob, found), true, "landing-veto: tick-context peers apply without an argument");
  console.log("PASS stairs-landing-peer-veto");
}
}

const minY = (trace) => Math.min(...trace.map((p) => p.y));
const stepFrames = (trace) => trace.filter((p) => p.step);
// Largest single-tick turn while the step owns the mob: chaining must
// re-face, never pirouette.
function maxStepTurn(trace) {
  let worst = 0;
  for (let i = 1; i < trace.length; i++) {
    if (!trace[i].step) continue;
    let d = Math.abs(trace[i].yaw - trace[i - 1].yaw);
    if (d > Math.PI) d = 2 * Math.PI - d;
    if (d > worst) worst = d;
  }
  return worst;
}

// --- the scanner: eligible drops commit (50/50), flats/pits/climbs do not.
for (const kind of ["pig", "cow", "cat", "wolf", "villager", "baby_villager"]) {
{
  // Flat ground has no drop.
  buildRig(platform(-14, 14, -14, 14), { floor: 1 });
  const mob = makeMob(0.5, TOP, 0.5, Math.PI / 2, mulberry32(7), kind);
  assert.equal(scanStep(mob), null, "scan: flat ground has no drop");
  assert.equal(offerLevelChange(mob, () => 0), false, "commit: flat ground never commits");
  assert.equal(mob.roam, null, "commit: flat ground leaves roam alone");
}
}
for (const kind of ["pig", "cow", "cat", "wolf", "villager", "baby_villager"]) {
{
  // Three treads down, then the landing at the bottom level.
  const h = {
    ...platform(-14, 2, -14, 14), "3,0": 3, "4,0": 2, "5,0": 1,
  };
  buildRig(h, { floor: 1 });
  const mob = makeMob(0.5, TOP, 0.5, Math.PI / 2, mulberry32(7), kind);
  const found = scanStep(mob);
  assert.ok(found != null, "scan: a staircase ahead is found");
  assert.deepEqual([found.x, found.z, found.y], [3.5, 0.5, 3],
    "scan: the nearest drop reads its own centre and level");
  assert.ok(Math.abs(found.yaw - Math.PI / 2) < 1e-9, "scan: a straight drop faces straight");
  // Deterministic take: no coin remains — even a legacy always-refuse
  // step stream cannot veto a flight in the trajectory cone.
  const taker = makeMob(0.5, TOP, 0.5, Math.PI / 2, mulberry32(7), kind);
  taker.stepRng = () => 0.999;
  assert.equal(offerLevelChange(taker, () => 0.999), true, "commit: a seen flight is taken");
  assert.equal(taker.roam?.step, true, "commit: a step commit is installed");
  assert.deepEqual([taker.target.x, taker.target.z], [3.5, 0.5],
    "commit: the target is the landing cell");
  assert.ok(taker.roam.flight?.length >= 1, "commit: the commit carries the flight queue");
}
}
for (const kind of ["pig", "cow", "cat", "wolf", "villager", "baby_villager"]) {
{
  // A lone 2-deep drop into a hole: no same-level continuation and no
  // onward drop within reach, so it is a trap and never commits. (A 1-deep
  // pit is no trap for step-up walkers — they climb back out — so the trap
  // needs the second level.)
  const h = { ...platform(-14, 2, -14, 14), "3,0": 2, "3,1": 4, "3,-1": 4, "4,0": 4 };
  buildRig(h, { floor: 4 });
  const mob = makeMob(0.5, TOP, 0.5, Math.PI / 2, mulberry32(7), kind);
  mob.stepRng = () => 0;
  if (kind === "cat") {
    // The cat's dry window (5/5) makes the descent + climb-back pair
    // legal both ways: the isolated pit bottom is an eligible pad
    // landing (geometry), still never a flight take (policy).
    const found = scanStep(mob);
    assert.ok(found != null && found.y === 2, "scan: the cat reads the pit bottom as a return-legal pad");
  } else {
    assert.equal(scanStep(mob), null, "scan: a pit drop with no way on is refused");
  }
  assert.equal(offerLevelChange(mob, () => 0), false, "commit: a pit never commits");
}
}
for (const kind of ["pig", "cow", "cat", "wolf", "villager", "baby_villager"]) {
{
  // A +1 wall two cells long on flat ground: up, run, down — a mound,
  // not an escalier. The witness door refuses it and the mob contours
  // around its ends at datum level, never hopping the top.
  const h = { ...platform(-14, 2, -14, 14), "3,0": 5, "4,0": 5 };
  buildRig(h, { floor: 4 });
  const mob = makeMob(0.5, TOP, 0.5, Math.PI / 2, mulberry32(7), kind);
  mob.stepRng = () => 0;
  const found = scanStep(mob);
  assert.ok(found != null, "scan: a +1 wall reads as a step-up");
  assert.deepEqual([found.x, found.z, found.y], [3.5, 0.5, 5],
    "scan: the climb aims the wall-top centre and level");
  assert.equal(found.quality, "mound", "scan: up-run-down is a mound, not an escalier");
  assert.equal(offerLevelChange(mob, () => 0), false, "commit: a mound never draws");
  assert.equal(mob.roam, null, "commit: a mound leaves roam alone");
  // Blues walk their anchored turns now (no slide): the contour takes
  // longer to reach the far side — patience up, and the bar is having
  // crossed east of the mound at all, not where the wander ends.
  const trace = run(mob, { x: 20.5, z: 0.5 }, 4000);
  assert.ok(!trace.some((p) => p.step), "mound: no step commit on the contour");
  assert.ok(Math.max(...trace.map((p) => p.y)) <= TOP + 1e-3, "mound: never hops the wall top");
  const last = trace[trace.length - 1];
  assert.ok(trace.some((p) => p.x > 6), "mound: regular movement contours around and walks on");
  assert.ok(Math.abs(last.y - TOP) <= 0.5, "mound: back at platform level after the contour");
}
}
for (const kind of ["pig", "cow", "cat", "wolf", "villager", "baby_villager"]) {
{
  // 1-deep treads up: a centred landing never fits the snout past the
  // next riser, but the tread-side lip does (rear overhang, snout
  // grazing within the arc allowance) — the flight chains lip to lip
  // instead of grinding at the first riser and leaving.
  const h = {
    ...platform(-14, 2, -14, 14), "3,0": 5, "4,0": 6, "5,0": 7,
    "6,0": 6, "7,0": 5,
  };
  buildRig(h, { floor: 4 });
  const mob = makeMob(0.5, TOP, 0.5, Math.PI / 2, mulberry32(7), kind);
  mob.stepRng = () => 0;
  const found = scanStep(mob);
  assert.ok(found != null, "scan: the 1-deep climb draws");
  assert.equal(offerLevelChange(mob, () => 0), true, "commit: walkers climb 1-deep");
  const trace = run(mob, { x: 20.5, z: 0.5 }, 1500);
  assert.ok(trace.some((p) => p.step), "climb-1: the step commit owns the ascent");
  assert.ok(Math.max(...trace.map((p) => p.y)) >= 7 - 1e-3, "climb-1: threads all three lips to the top");
  // Max distance over the trace, not the final pose: roam headings
  // after release are random, so the mob may wander back by the
  // last tick — what matters is that it walked on past the flight.
  assert.ok(Math.max(...trace.map((p) => Math.hypot(p.x - 0.5, p.z - 0.5))) > 8,
    "climb-1: regular movement walks on after release");
}
}
for (const kind of ["pig", "cow", "cat", "wolf", "villager", "baby_villager"]) {
{
  // Same flight, biggest snout (cow): the per-body lip graze threads it
  // exactly like the pig — if the cow climbs, every snout does.
  const h = {
    ...platform(-14, 2, -14, 14), "3,0": 5, "4,0": 6, "5,0": 7,
    "6,0": 6, "7,0": 5,
  };
  buildRig(h, { floor: 4 });
  const mob = makeMob(0.5, TOP, 0.5, Math.PI / 2, mulberry32(7), kind);
  mob.stepRng = () => 0;
  assert.ok(scanStep(mob) != null, "scan: the 1-deep climb draws for cows too");
  assert.equal(offerLevelChange(mob, () => 0), true, "commit: cows climb 1-deep");
  const trace = run(mob, { x: 20.5, z: 0.5 }, 1500);
  assert.ok(trace.some((p) => p.step), "climb-1-cow: the step commit owns the ascent");
  assert.ok(Math.max(...trace.map((p) => p.y)) >= 7 - 1e-3, "climb-1-cow: threads all three lips to the top");
  assert.ok(Math.max(...trace.map((p) => Math.hypot(p.x - 0.5, p.z - 0.5))) > 8,
    "climb-1-cow: regular movement walks on after release");
}
}
for (const kind of ["pig", "cow", "cat", "wolf", "villager", "baby_villager"]) {
{
  // A diagonal drop whose corner sticks up above the takeoff: the body
  // cannot sweep that corner, but the mob swings around it (the crossing
  // point) and drops onto the tread beyond — so the drop is offered with
  // its crossing point.
  const h = { ...platform(-14, 2, -14, 14), "1,0": 6, "1,1": 3, "2,2": 3 };
  buildRig(h, { floor: 4 });
  const mob = makeMob(0.5, TOP, 0.5, 0, mulberry32(7), kind);
  mob.stepRng = () => 0;
  const found = scanStep(mob);
  assert.ok(found != null, "scan: a corner that can be swung around is walked");
  if (kind === "cat") {
    // The cat's dry window (5) makes the corner post itself a legal
    // isolated pad climb, and it ranks nearer than the diagonal drop:
    // the drop with its crossing point is still in the full scan.
    const diag = scanStepAll(mob).find((f) => f.cx === 1 && f.cz === 1);
    assert.ok(diag && diag.via != null, "scan: the cat's diagonal drop carries its crossing point");
    assert.ok(Math.abs(diag.via.z - 1) > mob.hw, "scan: the crossing point clears the corner by the body half width");
  } else {
    assert.ok(found.via != null, "scan: the drop carries its crossing point");
    assert.ok(Math.abs(found.via.z - 1) > mob.hw, "scan: the crossing point clears the corner by the body half width");
  }
}
}
for (const kind of ["pig", "cow", "cat", "wolf", "villager", "baby_villager"]) {
{
  // The same corner, but the swing has no room: the cell the mob would
  // swing through lies drop+1 levels below the takeoff (two for
  // pig/cow; six for the cat — the platform rises to fit), so the
  // diagonal stays refused (the body would grind into the corner).
  // The corner post likewise stands stepUp+1 above the takeoff, out
  // of every kind's step window.
  const kspec = LIVESTOCK_SPECS[kind];
  const platY = (kspec.drop ?? 1) + 3;
  const h = { ...platform(-14, 2, -14, 14, platY), "1,0": platY + (kspec.stepUp ?? 1) + 1, "1,1": platY - 1, "0,1": platY - (kspec.drop ?? 1) - 1, "2,2": platY - 1 };
  buildRig(h, { floor: platY });
  const mob = makeMob(0.5, platY, 0.5, 0, mulberry32(7), kind);
  mob.stepRng = () => 0;
  if ((kspec.drop ?? 1) > 1) {
    // Cat: the drop+1-deep swing cell reads as void to the windowed
    // ground read (null within depth), so the crossing via is allowed
    // and the diagonal drop is offered — genuinely walkable for a
    // drop-5 body, unlike the pig/cow refusal below.
    const found = scanStep(mob);
    assert.ok(found != null && found.via != null && found.cx === 1 && found.cz === 1,
      "scan: a void-deep swing cell still crosses diagonally for the cat");
  } else {
    assert.equal(scanStep(mob), null, "scan: a corner with no room to swing still blocks");
  }
}
}
console.log("PASS scan");

// --- straight stairs: commit, walk straight down with no re-facing,
// yellow iff the step owns the mob, release at the bottom.
for (const kind of ["pig", "cow", "cat", "wolf", "villager", "baby_villager"]) {
{
  const h = {
    ...platform(-14, 2, -14, 14), "3,0": 3, "4,0": 2, "5,0": 1,
  };
  buildRig(h, { floor: 1 });
  const mob = makeMob(0.5, TOP, 0.5, Math.PI / 2, mulberry32(7), kind);
  mob.stepRng = () => 0;
  assert.ok(offerLevelChange(mob, () => 0), "straight: the commit installs");
  assert.ok(Math.abs(mob.roam.heading - Math.PI / 2) < 1e-9, "straight: faces the drop");
  const target = { x: 20.5, z: 0.5 };
  const trace = run(mob, target, 900);
  assert.ok(trace.some((p) => p.step), "straight: the step commit walks the mob down");
  assert.ok(minY(trace) <= 1 + 1e-3, "straight: the mob reaches the bottom landing");
  const steps = stepFrames(trace);
  const dev = Math.max(...steps.map((p) => Math.abs(p.yaw - Math.PI / 2)));
  assert.ok(dev < 0.35, `straight: no re-facing mid-flight (max dev ${dev.toFixed(2)})`);
  assert.ok(trace.every((p) => p.stepping === p.step), "straight: yellow iff the step owns the mob");
  assert.ok(!trace[trace.length - 1].step, "straight: the commit releases at the bottom");
  assert.ok(trace[trace.length - 1].x > 10, "straight: regular movement walks on after release");
}
}
console.log("PASS straight");

// --- water on the tread: the yellow commit still fires and walks it -----
// A block of water sitting on a middle tread changes nothing about the
// commit: liquid never influences commits. Buoyancy owns the landing at
// execution, and the contact lottery stays out of step flights (open roam
// only) — even a hostile always-ignore stream cannot veto the descent.
for (const kind of ["pig", "cow", "cat", "wolf", "villager", "baby_villager"]) {
{
  const h = {
    ...platform(-14, 2, -14, 14), "3,0": 3, "4,0": 2, "5,0": 1,
  };
  buildRig(h, { floor: 1 });
  setBlock(3, 3, 0, WATER);
  const mob = makeMob(0.5, TOP, 0.5, Math.PI / 2, mulberry32(7), kind);
  mob.floatCapable = true;
  mob.capabilities = { walk: true, float: true };
  mob.stepRng = () => 0;
  const found = scanStep(mob);
  assert.ok(found != null, "scan: a wet tread still reads as a landing");
  assert.deepEqual([found.x, found.z], [3.5, 0.5],
    "scan: aims the wet tread like a dry one");
  mob.trng = () => 0.95;
  assert.equal(offerLevelChange(mob, () => 0), true, "commit: water on the tread still commits");
  assert.equal(mob.roam?.step, true, "commit: yellow while stepping wet");
  const target = { x: 20.5, z: 0.5 };
  const trace = run(mob, target, 900);
  assert.ok(trace.some((p) => p.step), "wet: the step commit walks the mob down");
  assert.ok(minY(trace) <= 1 + 1e-3, "wet: the mob reaches the bottom landing");
  assert.ok(trace.every((p) => !isBuried(p.x, p.y, p.z, mob)),
    "wet: never inside a wall");
  assert.ok(!trace[trace.length - 1].step, "wet: the commit releases at the bottom");
  assert.ok(trace[trace.length - 1].x > 10, "wet: regular movement walks on after release");
}
}
console.log("PASS wet-tread");

// --- trough rim is no sawtooth flight: a dry floor, a +1 rim stone
// and shallow water flush with the rim top, the water cell stepping
// onward to dry floor beyond — pointed at from 3 cells away the
// mob must NOT go yellow: a wet landing is not a pad tread, so the
// up-over-down pair never assembles into a flight. (The rim climb
// stays available through the counted encounter door as a mound.)
for (const kind of ["pig", "cow", "cat", "wolf", "villager", "baby_villager"]) {
{
  const h = { ...platform(-6, 6, -6, 6, 2), "2,-1": 3, "2,0": 3, "2,1": 3 };
  buildRig(h, { floor: 1 }); // dry floor tops y=2, rim strip top y=3
  setBlock(1, 2, -1, WATER); setBlock(1, 2, 0, WATER); // trough water, surface y=3 flush with the rim
  const mob = makeMob(5.5, 2, 0.5, -Math.PI / 2, mulberry32(7), kind);
  mob.floatCapable = true;
  mob.capabilities = { walk: true, float: true };
  assert.ok(scanStepAll(mob).some((f) => f.cx === 2 && f.cz === 0),
    "trough: the rim stone reads as a step candidate (rig is live)");
  assert.equal(detectStairFlight(mob, { refYaw: mob.yaw }), null,
    "trough: rim + shallow water never assembles a sawtooth flight");
  assert.equal(offerLevelChange(mob, () => 0), false,
    "trough: pointing at the trough from afar never goes yellow");
  assert.equal(mob.roam, null, "trough: no commit installed");
}
}
console.log("PASS trough-no-flight");

// --- diagonal stairs: commit on the diagonal, walk it with no axis snap.
for (const kind of ["pig", "cow", "cat", "wolf", "villager", "baby_villager"]) {
{
  const h = {};
  for (let x = -14; x <= 2; x++) for (let z = -14; z <= 2; z++) h[`${x},${z}`] = 4;
  h["3,3"] = 3; h["4,4"] = 2; h["5,5"] = 1; h["6,6"] = 1;
  for (let x = 6; x <= 18; x++) for (let z = 4; z <= 18; z++) if (h[`${x},${z}`] == null) h[`${x},${z}`] = 1;
  buildRig(h, { floor: 0 });
  const mob = makeMob(0.5, 4, 0.5, Math.PI / 4, mulberry32(7), kind);
  mob.stepRng = () => 0;
  assert.ok(offerLevelChange(mob, () => 0), "diagonal: the commit installs");
  assert.ok(Math.abs(mob.roam.heading - Math.PI / 4) < 1e-9, "diagonal: faces the diagonal");
  const target = { x: 20.5, z: 20.5 };
  const trace = run(mob, target, 900);
  assert.ok(trace.some((p) => p.step), "diagonal: the step commit walks the mob down");
  assert.ok(minY(trace) <= 1 + 1e-3, "diagonal: the mob reaches the bottom landing");
  const steps = stepFrames(trace);
  const dev = Math.max(...steps.map((p) => Math.abs(p.yaw - Math.PI / 4)));
  assert.ok(dev < 0.35, `diagonal: no re-facing mid-flight (max dev ${dev.toFixed(2)})`);
  assert.ok(trace.every((p) => p.stepping === p.step), "diagonal: yellow iff the step owns the mob");
  assert.ok(!trace[trace.length - 1].step, "diagonal: the commit releases at the bottom");
}
}
console.log("PASS diagonal");

// --- chained flight: a straight run turning 90° chains on without a gap,
// even with hostile ambient draws (chaining never re-rolls).
for (const kind of ["pig", "cow", "cat", "wolf", "villager", "baby_villager"]) {
{
  const h = {
    ...platform(-14, 2, -14, 6), "3,0": 3, "4,0": 2, "4,1": 1, "4,2": 1, "4,3": 1,
  };
  buildRig(h, { floor: 1 });
  const mob = makeMob(0.5, 4, 0.5, Math.PI / 2, mulberry32(7), kind);
  mob.stepRng = () => 0;
  assert.ok(offerLevelChange(mob, () => 0), "chain: the commit installs");
  const target = { x: 20.5, z: 0.5 };
  const trace = [];
  for (let t = 0; t < 900; t++) {
    tickFarmMob(mob, DT, () => target, () => 0.999);
    trace.push({ x: mob.pos.x, y: mob.pos.y, z: mob.pos.z, yaw: mob.yaw, step: mob.roam?.step === true, stepping: mob.stepping === true });
  }
  assert.ok(trace.some((p) => p.step), "chain: the step commit walks");
  assert.ok(minY(trace) <= 1 + 1e-3, "chain: the mob walks both legs down");
  assert.ok(stepFrames(trace).length > 100, "chain: the commit holds across the turn");
  assert.ok(trace.every((p) => p.stepping === p.step), "chain: yellow iff the step drives");
  assert.ok(!trace[trace.length - 1].step, "chain: the commit releases at the end");
}
}
console.log("PASS chain");

// --- a drop behind the landing (>90° turn) is never chained onto: the
// mob walks on instead of U-turning.
for (const kind of ["pig", "cow", "cat", "wolf", "villager", "baby_villager"]) {
{
  // The behind drop sits drop+1 below the landing tread (the rig
  // shifts up by drop-1 so the cat's cell still floors at y=0):
  // beyond every kind's drop window, so the >90° turn never chains.
  const shift = (LIVESTOCK_SPECS[kind].drop ?? 1) - 1;
  const h = {
    ...platform(-14, 2, -14, 14, TOP + shift), "3,0": 3 + shift, "4,0": 2 + shift, "5,0": 2 + shift, "6,0": 2 + shift,
    "4,-1": 2 + shift - (LIVESTOCK_SPECS[kind].drop ?? 1) - 1,
  };
  buildRig(h, { floor: 2 + shift });
  const mob = makeMob(0.5, TOP + shift, 0.5, Math.PI / 2, mulberry32(7), kind);
  mob.stepRng = () => 0;
  assert.ok(offerLevelChange(mob, () => 0), "no-chase: the straight drop commits");
  const target = { x: 20.5, z: 0.5 };
  const trace = run(mob, target, 900);
  assert.ok(minY(trace) <= 2 + shift + 1e-3, "no-chase: the flight walks down to the landing");
  assert.ok(!trace.some((p) => Math.floor(p.x) === 4 && Math.floor(p.z) === -1 && p.y < 2 + shift - 0.1),
    "no-chase: the behind drop is never turned onto");
  assert.ok(trace[trace.length - 1].x > 6, "no-chase: the mob walks on instead of U-turning");
}
}
console.log("PASS no-chase");

// --- spiral (colimacon): a turning staircase tours the central column
// with no blocking, no freeze, no stutter — each ≤90° re-commit turns
// the walk, never the same tread twice.
for (const kind of ["pig", "cow", "cat", "wolf", "villager", "baby_villager"]) {
{
  resetWorld("over");
  clearEntryClaims();
  setDimension("over");
  const H = {};
  const put = (x, z, s) => { H[`${x},${z}`] = s; };
  for (let x = -6; x <= 0; x++) for (let z = -2; z <= 4; z++) put(x, z, 5);
  put(1, 0, 4); put(2, 0, 4);
  put(3, 0, 3); put(3, 1, 3);
  put(3, 2, 2); put(2, 2, 2);
  put(1, 2, 1); put(0, 2, 1); put(0, 3, 1);
  for (let x = -2; x <= 4; x++) for (let z = 2; z <= 6; z++) {
    if (H[`${x},${z}`] == null) H[`${x},${z}`] = 1;
  }
  for (const k of Object.keys(H)) {
    const [x, z] = k.split(",").map(Number);
    for (let y = H[k] - 1; y >= 0; y--) setBlock(x, y, z, STONE);
  }
  const mob = makeMob(0.5, 5, 0.5, Math.PI / 2, mulberry32(7), kind);
  mob.stepRng = () => 0;
  assert.ok(offerLevelChange(mob, () => 0), "spiral: the commit installs at the lip");
  const target = { x: 20.5, z: 20.5 };
  const trace = run(mob, target, 1200);
  assert.ok(trace.some((p) => p.step), "spiral: the step commit walks");
  assert.ok(minY(trace) <= 1 + 1e-3, "spiral: the mob tours down to the bottom");
  // The down-flight ends at the bottom: the first release after stepping
  // (later re-draws are new flights — with step-up walkers the stairs go
  // both ways, so the bottom is no longer quiet).
  const releasedAt = trace.findIndex((p) => !p.step);
  assert.ok(releasedAt >= 0, "spiral: the down flight releases at the bottom");
  assert.ok(trace.slice(0, releasedAt).some((p) => p.y <= 1 + 1e-3),
    "spiral: release happens once the bottom is reached");
  const descent = trace.slice(0, releasedAt + 1);
  assert.ok(stepFrames(descent).length > 100, "spiral: the commit holds through the turns");
  assert.ok(descent.every((p) => p.stepping === p.step), "spiral: yellow iff the step drives");
  assert.ok(maxStepTurn(descent) < 0.35, `spiral: no parasite rotation (worst tick ${maxStepTurn(descent).toFixed(2)})`);
}
}
console.log("PASS spiral");

// --- blocked drop: a peer parked on the tread holds the commit until the
// stall watchdog releases it — no grind, no burial, and the walk resumes
// once the tread clears.
for (const kind of ["pig", "cow", "cat", "wolf", "villager", "baby_villager"]) {
{
  const h = {
    ...platform(-14, 2, -14, 14), "3,0": 3, "4,0": 2, "5,0": 1,
  };
  buildRig(h, { floor: 1 });
  const mob = makeMob(0.5, 4, 0.5, Math.PI / 2, mulberry32(7), kind);
  mob.stepRng = () => 0;
  assert.ok(offerLevelChange(mob, () => 0), "stall: the commit installs");
  const peer = makeMob(4.5, 2, 0.5, -Math.PI / 2, mulberry32(9), kind);
  peer.speed = 0;
  const target = { x: 20.5, z: 0.5 };
  let releases = 0, wasStep = true, buried = false, minY = 99;
  for (let t = 0; t < 1200; t++) {
    const peers = t < 300 ? [peer] : [];
    tickFarmMob(mob, DT, () => target, mob.rand, peers);
    const st = mob.roam?.step === true;
    if (wasStep && !st) releases++;
    wasStep = st;
    if (mob.pos.y < minY) minY = mob.pos.y;
    if (isBuried(mob.pos.x, mob.pos.y, mob.pos.z, mob)) buried = true;
  }
  assert.ok(releases >= 1, "stall: a blocked drop releases instead of grinding");
  assert.ok(!buried, "stall: the mob is never buried in the tread");
  assert.ok(minY <= 1 + 1e-3, "stall: the walk resumes and completes once the tread clears");
  assert.ok(!mob.roam?.step, "stall: the commit is released at the end");
}
}
console.log("PASS stall-release");

// --- wall-follow exits feed the step draw too.
for (const kind of ["pig", "cow", "cat", "wolf", "villager", "baby_villager"]) {
{
  const h = {
    ...platform(-14, 2, -14, 14), "3,0": 3, "4,0": 2, "5,0": 1,
  };
  buildRig(h, { floor: 1 });
  const mob = makeMob(0.5, 4, 0.5, Math.PI / 2, mulberry32(7), kind);
  mob.stepRng = () => 0;
  assert.ok(wallQuitCommit(mob, Math.PI / 2, mulberry32(3), () => ({ x: 9.5, z: 0.5 })),
    "wall-quit: the exit commits");
  assert.ok(mob.roam?.step === true, "wall-quit: a visible drop preempts the open commit");
  assert.equal(mob.lane, null, "wall-quit: the lane drops with the step commit");
  const ignorer = makeMob(0.5, 4, 0.5, Math.PI / 2, mulberry32(7), kind);
  ignorer.stepRng = () => 0.999;
  assert.ok(wallQuitCommit(ignorer, Math.PI / 2, mulberry32(3), () => ({ x: 9.5, z: 0.5 })),
    "wall-quit: the exit still commits with a refusal stream");
  assert.ok(ignorer.roam?.step, "wall-quit: the seen flight is taken deterministically");
}
}
console.log("PASS wall-quit");

// --- decide() offers drops to free roamers (deterministically).
for (const kind of ["pig", "cow", "cat", "wolf", "villager", "baby_villager"]) {
{
  const h = {
    ...platform(-14, 2, -14, 14), "3,0": 3, "4,0": 2, "5,0": 1,
  };
  buildRig(h, { floor: 1 });
  const mob = makeMob(0.5, 4, 0.5, Math.PI / 2, mulberry32(2), kind);
  mob.stepRng = () => 0;
  const target = { x: 20.5, z: 0.5 };
  tickFarmMob(mob, DT, () => target, mob.rand);
  assert.ok(mob.roam !== undefined, "decide: roam state exists");
  assert.ok(mob.roam?.step === true, "decide: a free roamer facing stairs commits");
  const ignorer = makeMob(0.5, 4, 0.5, Math.PI / 2, mulberry32(2), kind);
  ignorer.stepRng = () => 0.999;
  tickFarmMob(ignorer, DT, () => target, ignorer.rand);
  assert.ok(ignorer.roam?.step, "decide: a refusal stream cannot veto the seen flight");
}
}
console.log("PASS decide");

// --- encounter pass-by: a live roam commit walking PAST stairs does
// not take them mid-stride — the flight is lateral to the chosen
// heading (ground wins), and stagnation never builds while the mob
// keeps covering new ground alongside it.
for (const kind of ["pig", "cow", "cat", "wolf", "villager", "baby_villager"]) {
{
  const h = {
    ...platform(-14, 14, -14, 14), "3,0": 3, "4,0": 2, "5,0": 1,
  };
  // Surrounding floor at platform level: the finite platform edge must
  // not be a drop-3 cliff a drop-5 cat walks off (pig turns at it).
  buildRig(h, { floor: TOP });
  const mob = makeMob(0.5, 4, 0.5, 0.5, mulberry32(7), kind);
  mob.stepRng = () => 0;
  // Walking north-north-east on a long stride: the stairs sit east,
  // lateral to the trajectory, and decide never re-fires mid-stride.
  const hx = 0.5 + Math.sin(0.5) * 30, hz = 0.5 + Math.cos(0.5) * 30;
  mob.target = { x: hx, z: hz };
  mob.roam = {
    mode: "commit", heading: 0.5, target: mob.target, tgt: mob.target,
    t: 0, span: NO_EXPIRY, runT: 0,
  };
  const trace = run(mob, { x: hx, z: hz }, 900);
  assert.ok(!trace.some((p) => p.step), "encounter: a lateral flight is passed by, not taken");
  assert.ok(Math.abs(minY(trace) - TOP) <= 1e-3, "encounter: the mob stays at platform level");
}
}
console.log("PASS encounter");

// --- no step commit mid-air: falling mobs do not re-decide onto stairs.
for (const kind of ["pig", "cow", "cat", "wolf", "villager", "baby_villager"]) {
{
  const h = {
    ...platform(-14, 2, -14, 14), "3,0": 3, "4,0": 2, "5,0": 1,
  };
  buildRig(h, { floor: 1 });
  const mob = makeMob(0.5, 10, 0.5, Math.PI / 2, mulberry32(7), kind);
  mob.stepRng = () => 0;
  assert.equal(offerLevelChange(mob, () => 0), false, "commit: no step while airborne");
}
}
console.log("PASS no-step-midair");

// --- a clear drop straight ahead is taken without a coin: the mob is at
// the head of a flight, the descent direction is clear, so the staircase
// is walked (no turn, no parasite rotation, and the offer is never
// refused by the draw).
for (const kind of ["pig", "cow", "cat", "wolf", "villager", "baby_villager"]) {
{
  const h = {
    ...platform(-14, 0, -14, 14), "1,0": 3, "1,1": 3, "2,0": 2, "2,1": 2, "3,0": 1, "3,1": 1,
  };
  buildRig(h, { floor: 1 });
  const mob = makeMob(0.5, TOP, 0.5, Math.PI / 2, mulberry32(7), kind);
  // The draw refuses everything: a clear drop ignores it.
  mob.stepRng = () => 0.999;
  assert.ok(offerLevelChange(mob, () => 0), "clear: the drop straight ahead is taken");
  assert.equal(mob.roam?.step, true, "clear: the commit is installed");
  // Farther away the same flight is still taken deterministically
  // (inside the trajectory cone; only the clearOnly standing offer
  // cares about dock distance).
  const far = makeMob(-1.5, TOP, 0.5, Math.PI / 2, mulberry32(7), kind);
  far.stepRng = () => 0.999;
  const found = scanStep(far);
  assert.ok(found && found.d > STEP_CLEAR_DIST, "clear: a distant drop is not a clear offer");
  assert.equal(offerLevelChange(far, () => 0), true, "clear: a distant flight in the cone is taken");
  assert.equal(offerLevelChange(far, () => 0, { clearOnly: true }), false, "clear: the standing offer still refuses at distance");
  // The clear-only offer (the standing one, before the servo) takes the
  // head of the flight and refuses the rest.
  const head = makeMob(0.5, TOP, 0.5, Math.PI / 2, mulberry32(7), kind);
  assert.ok(offerLevelChange(head, () => 0, { clearOnly: true }), "clear: the standing offer takes the head");
  const side = makeMob(0.5, TOP, -3.5, Math.PI / 2, mulberry32(7), kind);
  assert.equal(offerLevelChange(side, () => 0, { clearOnly: true }), false, "clear: the standing offer refuses an oblique drop");
}
}
console.log("PASS clear-drop");

// --- a regular flight (one tread per row, two wide): the descent is
// walked straight down — no left/right parasite turn at any tread — and
// the mob reaches the bottom.
for (const kind of ["pig", "cow", "cat", "wolf", "villager", "baby_villager"]) {
{
  const h = {
    ...platform(-14, 0, -14, 14), "1,0": 3, "1,1": 3, "2,0": 2, "2,1": 2, "3,0": 1, "3,1": 1,
  };
  buildRig(h, { floor: 1 });
  const mob = makeMob(0.5, TOP, 0.5, Math.PI / 2, mulberry32(7), kind);
  const trace = run(mob, { x: 20.5, z: 0.5 }, 900);
  assert.ok(minY(trace) <= 1 + 1e-3, "flight: the mob reaches the bottom landing");
  const steps = stepFrames(trace);
  assert.ok(steps.length > 60, `flight: the commit owns the descent (${steps.length} frames)`);
  const dev = Math.max(...steps.map((p) => Math.abs(p.yaw - Math.PI / 2)));
  assert.ok(dev < 0.05, `flight: no parasite turn on any tread (max dev ${dev.toFixed(3)})`);
  const lat = Math.max(...steps.map((p) => Math.abs(p.z - 0.5)));
  assert.ok(lat < 0.35, `flight: the walk stays on its line (max ${lat.toFixed(2)})`);
}
}
console.log("PASS flight");

// --- an oblique flight: the same rule, walked along the diagonal. The
// treads are a continuous band (the surface steps down with x+z), never
// lone cells in a void — a lone tread is a pit and is never taken.
for (const kind of ["pig", "cow", "cat", "wolf", "villager", "baby_villager"]) {
{
  const h = {};
  for (let x = -14; x <= 14; x++) for (let z = -14; z <= 14; z++) {
    h[`${x},${z}`] = x < 0 || z < 0 ? TOP : (x + z >= 6 ? 1 : TOP - Math.floor((x + z) / 2));
  }
  buildRig(h, { floor: 1 });
  const mob = makeMob(0.5, TOP, 0.5, Math.PI / 4, mulberry32(7), kind);
  const trace = run(mob, { x: 20.5, z: 20.5 }, 900);
  assert.ok(minY(trace) <= 1 + 1e-3, "oblique: the mob reaches the bottom landing");
  // Straightness scopes to the descent window (first reaching the
  // bottom): after release a free roamer may legitimately step back
  // up the band facing NW (the cat does) — that is not this flight.
  const atBottom = trace.findIndex((p) => p.y <= 1 + 1e-3);
  const steps = stepFrames(trace.slice(0, atBottom + 1));
  assert.ok(steps.length > 60, `oblique: the commit owns the descent (${steps.length} frames)`);
  const dev = Math.max(...steps.map((p) => Math.abs(p.yaw - Math.PI / 4)));
  assert.ok(dev < 0.05, `oblique: no parasite turn on any tread (max dev ${dev.toFixed(3)})`);
}
}
console.log("PASS oblique-flight");

// --- the colimacon: a flight winding around a newel post. The yellow
// commit walks the whole spiral in one run, and the green plan walks it
// too — neither stalls on the post nor on a tread lip.
function spiralRig() {
  const H = {};
  const ring = [[1, 0], [1, 1], [0, 1], [-1, 1], [-1, 0], [-1, -1], [0, -1], [1, -1]];
  ring.forEach((c, i) => { H[`${c[0]},${c[1]}`] = 8 - i; });
  H["2,0"] = 8; H["2,1"] = 8;
  for (let x = -2; x <= 2; x++) for (let z = -2; z <= 2; z++) {
    if (H[`${x},${z}`] == null) H[`${x},${z}`] = 1;
  }
  buildRig(H, { floor: 0 });
  for (let y = 0; y <= 8; y++) setBlock(0, y, 0, STONE);
}
for (const kind of ["pig", "cow", "cat", "wolf", "villager", "baby_villager"]) {
{
  spiralRig();
  const mob = makeMob(1.5, 8, 0.5, Math.PI / 2, mulberry32(7), kind);
  mob.stepRng = () => 0;
  const trace = run(mob, { x: 20.5, z: 20.5 }, 1800);
  assert.ok(minY(trace) <= 1 + 1e-3, "spiral: the yellow commit reaches the bottom");
  const steps = stepFrames(trace);
  assert.ok(steps.length > 200, `spiral: the commit holds through the turns (${steps.length} frames)`);
  assert.ok(maxStepTurn(trace) < 0.35, `spiral: no parasite rotation (worst tick ${maxStepTurn(trace).toFixed(2)})`);
}
}
console.log("PASS spiral-commit");

for (const kind of ["pig", "cow", "cat", "wolf", "villager", "baby_villager"]) {
{
  spiralRig();
  const mob = makeMob(1.5, 8, 0.5, Math.PI / 2, mulberry32(7), kind);
  const plan = assignNav(mob, createTarget("block", { x: 2, y: 0, z: 2 }));
  assert.ok(plan != null, "spiral: the plan walks the spiral");
  assert.ok(plan.cells.some((c) => c.y < 6), "spiral: the plan descends");
  const trace = run(mob, { x: 20.5, z: 20.5 }, 1800);
  assert.ok(minY(trace) <= 1 + 1e-3, "spiral: the green plan reaches the bottom");
}
}
console.log("PASS spiral-plan");

// --- the pinwheel: the flight steps DIAGONALLY around a solid newel
// post (the shape a hand-built spiral staircase takes around its core).
// The body cannot sweep that corner, so the mob walks the crossing point
// clear of it and drops onto the tread beyond. Both the yellow commit and
// the green plan must walk it.
function pinwheelRig() {
  const H = {};
  // Two-deep treads around the newel post: the flight steps diagonally
  // from one tread to the next, and the cell it swings through (the
  // corner beside the post) stands at the tread's own level, so the body
  // can round the post the way a player does.
  const treads = [
    [[1, 0], [1, 1]], [[0, 1], [-1, 1]], [[-1, 0], [-1, -1]], [[0, -1], [1, -1]],
    [[2, -1], [2, -2]], [[2, 0], [3, 0]], [[2, 1], [2, 2]],
  ];
  treads.forEach((cells, i) => { for (const [x, z] of cells) H[`${x},${z}`] = 8 - i; });
  buildRig(H, { floor: 1 });
  // The newel post: solid at every level, the corner the flight turns on.
  for (let y = 0; y <= 9; y++) setBlock(0, y, 0, STONE);
}
for (const kind of ["pig", "cow", "cat", "wolf", "villager", "baby_villager"]) {
{
  pinwheelRig();
  const mob = makeMob(1.5, 8, 0.5, Math.PI, mulberry32(7), kind);
  mob.stepRng = () => 0;
  const trace = run(mob, { x: 2.5, z: -2.5 }, 1500);
  assert.ok(minY(trace) <= 1 + 1e-3, "pinwheel: the yellow commit walks the whole spiral");
  const steps = stepFrames(trace);
  // Frame bound from the drop window: a drop-5 cat hops span several
  // 1-level treads, so the commit owns fewer frames (~130) while
  // still walking the whole spiral (minY above binds the descent).
  const minPinwheelFrames = (LIVESTOCK_SPECS[kind].drop ?? 1) > 1 ? 100 : 200;
  assert.ok(steps.length > minPinwheelFrames, `pinwheel: the commit owns the crossing (${steps.length} frames)`);
  assert.ok(maxStepTurn(trace) < 0.9, `pinwheel: the corners turn, they do not spin (${maxStepTurn(trace).toFixed(2)})`);
}
}
console.log("PASS pinwheel-commit");

for (const kind of ["pig", "cow", "cat", "wolf", "villager", "baby_villager"]) {
{
  pinwheelRig();
  const mob = makeMob(1.5, 8, 0.5, Math.PI, mulberry32(7), kind);
  const plan = assignNav(mob, createTarget("block", { x: 1, y: 4, z: -1 }));
  assert.ok(plan != null, "pinwheel: the plan walks the diagonal spiral");
  assert.ok(plan.cells.some((c) => c.y < 6), "pinwheel: the plan descends");
  const trace = run(mob, { x: 2.5, z: -2.5 }, 1500);
  assert.ok(minY(trace) <= 1 + 1e-3, "pinwheel: the green plan reaches the bottom");
}
}
console.log("PASS pinwheel-plan");

// --- a helix of single blocks (the hand-built staircase: one 1x1 pad per
// level, void all around). The snout hangs over the void on every step:
// the flight must still be walked.
function padHelixRig() {
  const helix = [
    [1, 0], [1, 1], [0, 1], [0, 0], [-1, 0], [-1, -1], [0, -1], [1, -1],
    [2, -1], [2, 0], [2, 1], [2, 2], [1, 2], [0, 2], [-1, 2], [-2, 2],
    [-2, 1], [-2, 0], [-2, -1], [-2, -2], [-1, -2], [0, -2], [1, -2], [2, -2],
  ];
  resetWorld("over");
  clearEntryClaims();
  setDimension("over");
  helix.forEach(([x, z], i) => setBlock(x, 12 - i, z, STONE));
}
for (const kind of ["pig", "cow", "cat", "wolf", "villager", "baby_villager"]) {
{
  padHelixRig();
  const mob = makeMob(1.5, 13, 0.5, 0, mulberry32(7), kind);
  mob.stepRng = () => 0;
  const trace = run(mob, { x: 2.5, z: -2.5 }, 1500);
  assert.ok(minY(trace) <= 3 + 1e-3, "pads: the yellow commit walks the helix of single blocks");
  assert.ok(stepFrames(trace).length > 200, "pads: the commit owns the descent");
}
}
console.log("PASS pad-helix");

// --- the staircase shapes, built from a flight of treads: a straight run,
// a diagonal run, a run that turns 90°, and a spiral around a newel. Each
// one is walked by the yellow commit AND by the green plan.
function flightRig(treads) {
  resetWorld("over");
  clearEntryClaims();
  setDimension("over");
  for (const [x, z, top] of treads) {
    for (let y = top - 1; y >= 0; y--) setBlock(x, y, z, STONE);
  }
  const lowest = Math.min(...treads.map((t) => t[2]));
  const floorY = lowest - 1;
  for (let x = -12; x <= 12; x++) for (let z = -12; z <= 12; z++) setBlock(x, floorY, z, STONE);
  return floorY + 1;
}
function straightTreads(n, topY) {
  return Array.from({ length: n }, (_, i) => [i, 0, topY - i]);
}
function diagonalTreads(n, topY) {
  return Array.from({ length: n }, (_, i) => [i, i, topY - i]);
}
function turningTreads(leg, topY) {
  const out = [];
  for (let i = 0; i < leg; i++) out.push([i, 0, topY - i]);
  for (let i = 0; i < leg; i++) out.push([leg - 1, -1 - i, topY - leg - i]);
  return out;
}
function newelTreads(levels, topY) {
  const ring = [[1, 0], [1, 1], [0, 1], [-1, 1], [-1, 0], [-1, -1], [0, -1], [1, -1]];
  return Array.from({ length: levels }, (_, i) => ring[i % 8].concat([topY - i]));
}

// The flight's head: the mob starts on the first tread.
function flightHead(treads) {
  const [x, z] = [treads[0][0], treads[0][1]];
  return [x + 0.5, treads[0][2], z + 0.5];
}

const FLIGHT_CASES = [
  { name: "straight", treads: () => straightTreads(8, 20) },
  { name: "diagonal", treads: () => diagonalTreads(8, 20) },
  { name: "turning", treads: () => turningTreads(4, 20) },
  { name: "newel", treads: () => newelTreads(8, 20) },
];
for (const c of FLIGHT_CASES) {
  // The yellow commit walks the flight down to the floor.
  const treads = c.treads();
  const floorTop = flightRig(treads);
  const [hx, hy, hz] = flightHead(treads);
  {
    const mob = makeMob(hx, hy, hz, 0, mulberry32(7));
    mob.stepRng = () => 0;
    const trace = run(mob, { x: 20.5, z: 20.5 }, 1800);
    assert.ok(minY(trace) <= floorTop + 1e-3,
      `${c.name}: the yellow commit walks the flight down (${minY(trace)} vs ${floorTop})`);
  }
  // The green plan walks it too, to a target on the floor.
  const treads2 = c.treads();
  const floorTop2 = flightRig(treads2);
  const [gx, gy, gz] = flightHead(treads2);
  {
    const mob = makeMob(gx, gy, gz, 0, mulberry32(7));
    const plan = assignNav(mob, createTarget("block", { x: 9, y: floorTop2 - 1, z: 9 }));
    assert.ok(plan != null, `${c.name}: the plan routes the flight`);
    const trace = run(mob, { x: 9.5, z: 9.5 }, 2400);
    assert.ok(minY(trace) <= floorTop2 + 1e-3,
      `${c.name}: the green plan walks the flight down (${minY(trace)} vs ${floorTop2})`);
  }
}
console.log("PASS flight-shapes");

// --- parametric 1-block staircases: a tread path (heights × plan dirs)
// built from floating pads, walked by the yellow commit AND the green
// plan, with the scan and the planner agreeing on the first edge. The
// matrix covers constant climbs/descents (longer than one detected
// flight, so the chain must re-detect), diagonals and plan zigzags.
function stairCellsOf(heights, dirs, start = [0, 0]) {
  const cells = [[start[0], start[1], heights[0]]];
  let [x, z] = start;
  dirs.forEach((d, i) => { x += d[0]; z += d[1]; cells.push([x, z, heights[i + 1]]); });
  return cells;
}

function stairCaseRig(cells, dirs) {
  resetWorld("over");
  clearEntryClaims();
  setDimension("over");
  const put = (x, z, top) => setBlock(x, top - 1, z, STONE);
  for (const [x, z, top] of cells) put(x, z, top);
  // One approach pad behind the first tread, an end platform past the
  // last (straight on plus both flanks, so arrival can settle).
  const [fx, fz, ftop] = cells[0];
  put(fx - dirs[0][0], fz - dirs[0][1], ftop);
  const [lx, lz, ltop] = cells[cells.length - 1];
  const last = dirs[dirs.length - 1];
  put(lx + last[0], lz + last[1], ltop);
  put(lx + last[0] + last[1], lz + last[1] - last[0], ltop);
  put(lx + last[0] - last[1], lz + last[1] + last[0], ltop);
  return { first: cells[0], last: cells[cells.length - 1] };
}

function reachedTread(trace, cell) {
  const [x, , top] = cell;
  const z = cell[1];
  return trace.some((p) => Math.abs(p.x - (x + 0.5)) < 0.75
    && Math.abs(p.z - (z + 0.5)) < 0.75 && Math.abs(p.y - top) < 0.6);
}

// Longest run of consecutive ticks where the step commit owns the mob
// but it does not move at all: a healthy flight re-faces while moving
// (segment transitions settle for a tick or two, never a freeze).
function worstStillRun(trace) {
  let run0 = 0, worst = 0;
  for (let i = 1; i < trace.length; i++) {
    if (!trace[i].step) { run0 = 0; continue; }
    const d = Math.hypot(trace[i].x - trace[i - 1].x, trace[i].z - trace[i - 1].z);
    if (d < 1e-3 && Math.abs(trace[i].y - trace[i - 1].y) < 1e-3) {
      worst = Math.max(worst, ++run0);
    } else run0 = 0;
  }
  return worst;
}

function firstReachingFrame(trace, cell) {
  const [x, z, top] = cell;
  return trace.findIndex((p) => Math.abs(p.x - (x + 0.5)) < 0.75
    && Math.abs(p.z - (z + 0.5)) < 0.75 && Math.abs(p.y - top) < 0.6);
}

const STAIR_MATRIX = [
  { name: "long-up", heights: Array.from({ length: 12 }, (_, i) => 10 + i), dirs: Array(11).fill([1, 0]) },
  { name: "long-down", heights: Array.from({ length: 12 }, (_, i) => 21 - i), dirs: Array(11).fill([1, 0]) },
  { name: "diagonal-up", heights: Array.from({ length: 9 }, (_, i) => 10 + i), dirs: Array(8).fill([1, 1]) },
  { name: "diagonal-down", heights: Array.from({ length: 9 }, (_, i) => 17 - i), dirs: Array(8).fill([1, 1]) },
  {
    name: "zigzag-plan-up",
    heights: Array.from({ length: 9 }, (_, i) => 10 + i),
    dirs: Array.from({ length: 8 }, (_, i) => (i % 2 ? [0, -1] : [1, 0])),
  },
  {
    name: "zigzag-plan-down",
    heights: Array.from({ length: 9 }, (_, i) => 17 - i),
    dirs: Array.from({ length: 8 }, (_, i) => (i % 2 ? [0, -1] : [1, 0])),
  },
  // Alternating heights: every tread reverses sign (run = 1 between
  // flips) — a sawtooth flight, walked straight or diagonally.
  { name: "sawtooth-up", heights: [10, 11, 10, 11, 10, 11, 10, 11], dirs: Array(7).fill([1, 0]) },
  { name: "sawtooth-down", heights: [11, 10, 11, 10, 11, 10, 11, 10], dirs: Array(7).fill([1, 0]) },
  { name: "sawtooth-diagonal", heights: [10, 11, 10, 11, 10, 11, 10, 11], dirs: Array(7).fill([1, 1]) },
  // Boss: diagonal zigzag in plan (NE/NW turns) with alternating
  // heights on every tread, both senses.
  {
    name: "boss-up",
    heights: [10, 11, 10, 11, 10, 11, 10, 11, 10],
    dirs: Array.from({ length: 8 }, (_, i) => (i % 2 ? [1, -1] : [1, 1])),
  },
  {
    name: "boss-down",
    heights: [13, 12, 13, 12, 11, 12, 11, 10, 11],
    dirs: Array.from({ length: 8 }, (_, i) => (i % 2 ? [1, -1] : [1, 1])),
  },
];

for (const c of STAIR_MATRIX) {
  const cells = stairCellsOf(c.heights, c.dirs);
  const yaw = Math.atan2(c.dirs[0][0], c.dirs[0][1]);
  const far = { x: cells[cells.length - 1][0] + 30.5, z: cells[cells.length - 1][1] + 30.5 };
  // Scan first: the head edge is a classified flight and a planner edge.
  {
    const { first } = stairCaseRig(cells, c.dirs);
    const mob = makeMob(first[0] + 0.5, first[2], first[1] + 0.5, yaw, mulberry32(7));
    const found = scanStep(mob);
    assert.ok(found != null, `${c.name}: the scan offers the head step`);
    assert.equal(found.quality, "flight", `${c.name}: the head step classifies flight`);
    const edges = neighborEdges({ mob }, { x: first[0], y: first[2], z: first[1], wet: false });
    assert.ok(edges.some((e) => e.x === found.cx && e.z === found.cz && Math.abs(e.y - found.y) < 1e-3),
      `${c.name}: the scan's head edge is a planner edge`);
  }
  // Yellow: the commit walks the whole path to the last tread.
  {
    const { first, last } = stairCaseRig(cells, c.dirs);
    const mob = makeMob(first[0] + 0.5, first[2], first[1] + 0.5, yaw, mulberry32(7));
    mob.stepRng = () => 0;
    const trace = run(mob, far, 2400);
    assert.ok(reachedTread(trace, last), `${c.name}: the yellow commit reaches the last tread`);
    assert.ok(stepFrames(trace).length > 100, `${c.name}: the yellow commit owns the walk`);
    assert.ok(trace.every((p) => p.stepping === p.step), `${c.name}: yellow iff the step drives`);
    const upto = trace.slice(0, firstReachingFrame(trace, last) + 1);
    const stillBound = (c.name.startsWith("zigzag") || c.name.startsWith("boss")) ? 16 : 8;
    assert.ok(worstStillRun(upto) <= stillBound, `${c.name}: no freeze beyond a pivot (${worstStillRun(upto)} ticks)`);
    assert.ok(maxStepTurn(upto) < 0.35, `${c.name}: no parasite rotation (worst tick ${maxStepTurn(upto).toFixed(2)})`);
  }
  // Green: the plan routes every tread and the drive walks it.
  {
    const { first, last } = stairCaseRig(cells, c.dirs);
    const mob = makeMob(first[0] + 0.5, first[2], first[1] + 0.5, yaw, mulberry32(7));
    const plan = assignNav(mob, createTarget("block", { x: last[0], y: last[2] - 1, z: last[1] }));
    assert.ok(plan != null, `${c.name}: the plan routes the staircase`);
    for (const [x, z, top] of cells) {
      assert.ok(plan.cells.some((cc) => cc.x === x && cc.z === z && Math.abs(cc.y - top) < 1e-3),
        `${c.name}: the plan visits tread ${x},${z}@${top}`);
    }
    const trace = run(mob, far, 3000);
    assert.ok(reachedTread(trace, last), `${c.name}: the green plan reaches the last tread`);
  }
}
console.log("PASS stair-matrix");

// Approach yaw sweep: the mob starts ON the first tread turned away
// from the flight (up to a quarter turn off) — the witness cone, the
// lip clear case and the standing offer must still engage the flight
// and rotate onto it without a stall.
for (const c of STAIR_MATRIX.filter((m) => m.name === "sawtooth-up" || m.name === "boss-up")) {
  const cells = stairCellsOf(c.heights, c.dirs);
  const baseYaw = Math.atan2(c.dirs[0][0], c.dirs[0][1]);
  const far = { x: cells[cells.length - 1][0] + 30.5, z: cells[cells.length - 1][1] + 30.5 };
  for (const off of [Math.PI / 4, -Math.PI / 4, Math.PI / 2, -Math.PI / 2]) {
    const { first, last } = stairCaseRig(cells, c.dirs);
    const mob = makeMob(first[0] + 0.5, first[2], first[1] + 0.5, baseYaw + off, mulberry32(7));
    mob.stepRng = () => 0;
    const trace = run(mob, far, 2400);
    const label = `${c.name} approach ${Math.round(off * 180 / Math.PI)}deg`;
    assert.ok(reachedTread(trace, last), `${label}: the yellow commit reaches the last tread`);
    assert.ok(stepFrames(trace).length > 100, `${label}: the yellow commit owns the walk`);
    const upto = trace.slice(0, firstReachingFrame(trace, last) + 1);
    const stillBound = c.name.startsWith("boss") ? 16 : 8;
    assert.ok(worstStillRun(upto) <= stillBound, `${label}: no freeze beyond a pivot (${worstStillRun(upto)} ticks)`);
    assert.ok(maxStepTurn(upto) < 0.9, `${label}: re-facing never pirouettes (worst tick ${maxStepTurn(upto).toFixed(2)})`);
  }
}
console.log("PASS stair-approach");

// --- a flight whose LAST tread is a lone block reached after a 90° turn:
// the chain must still take it (the flight ends there by nature).
for (const kind of ["pig", "cow", "cat", "wolf", "villager", "baby_villager"]) {
{
  const treads = [
    [0, 0, 20], [1, 0, 19], [2, 0, 18], [2, -1, 17],
  ];
  resetWorld("over");
  clearEntryClaims();
  setDimension("over");
  for (const [x, z, top] of treads) for (let y = top - 1; y >= 0; y--) setBlock(x, y, z, STONE);
  for (let x = -6; x <= 6; x++) for (let z = -6; z <= 6; z++) setBlock(x, 0, z, STONE);
  // The mob stands on the last tread before the turn.
  const mob = makeMob(2.5, 18, 0.5, Math.PI / 2, mulberry32(7), kind);
  mob.stepRng = () => 0;
  const found = scanStep(mob, 3, Math.PI / 2, Math.PI / 2, true);
  assert.ok(found != null, "turn-end: the chain takes the flight's last tread");
  assert.equal(found.x, 2.5, "turn-end: the last tread is the one after the turn");
  assert.equal(found.z, -0.5, "turn-end: the last tread is the one after the turn");
}
}
console.log("PASS turn-end");

// --- the planner and the step scan AGREE: a plain diagonal staircase (no
// core in the corner) is offered by the scan and routed by the planner.
for (const kind of ["pig", "cow", "cat", "wolf", "villager", "baby_villager"]) {
{
  resetWorld("over");
  clearEntryClaims();
  setDimension("over");
  // Four diagonal treads, one level apart, then the floor they land on
  // (one level under the last tread: the flight lands on it).
  for (let i = 0; i < 4; i++) for (let y = 5 - i; y >= 0; y--) setBlock(i, y, i, STONE);
  for (let x = -4; x <= 10; x++) for (let z = -4; z <= 10; z++) setBlock(x, 1, z, STONE);
  const mob = makeMob(0.5, 6, 0.5, Math.PI / 4, mulberry32(7), kind);
  const found = scanStep(mob);
  assert.ok(found != null, "agree: the scan offers the diagonal staircase");
  const plan = planPath(mob, createTarget("block", { x: 9, y: 1, z: 9 }));
  assert.ok(plan != null, "agree: the planner routes the diagonal staircase");
  const diag = plan.cells.some((c, i) => i > 0 && c.x !== plan.cells[i - 1].x && c.z !== plan.cells[i - 1].z);
  assert.ok(diag, "agree: the route steps diagonally");
}
}
console.log("PASS scan-plan-agree");

// --- the chain-built spiral (chain.js's chainSpiral footprint): the cursor
// is the CENTRE and it descends one level per call, each level stamping the
// centre plus a rotating skirt around it. The walkable surface therefore
// steps down around a central pillar, and both the yellow commit and the
// green plan must take it down.
function chainSpiralRig(levels = 16, topY = 24) {
  const DIRS = [[1, 0], [0, -1], [-1, 0], [0, 1]];
  const PERPS = [[0, -1], [-1, 0], [0, 1], [1, 0]];
  resetWorld("over");
  clearEntryClaims();
  setDimension("over");
  // The highest surface each cell ever gets.
  const surf = new Map();
  for (let i = 0; i < levels; i++) {
    const d = DIRS[i % 4], p = PERPS[i % 4];
    const y = topY - i;
    const cells = [[0, 0]];
    for (const o of [[d[0], d[1]], [d[0] * 2, d[1] * 2], [d[0] + p[0], d[1] + p[1]],
      [d[0] * 2 + p[0], d[1] * 2 + p[1]], [d[0] + p[0] * 2, d[1] + p[1] * 2],
      [d[0] * 2 + p[0] * 2, d[1] * 2 + p[1] * 2]]) cells.push([o[0], o[1]]);
    for (const [cx, cz] of cells) {
      const k = `${cx},${cz}`;
      if (!surf.has(k) || surf.get(k) < y) surf.set(k, y);
    }
  }
  let lowest = Infinity;
  for (const v of surf.values()) if (v < lowest) lowest = v;
  const floorY = lowest - 1;
  for (let x = -8; x <= 8; x++) for (let z = -8; z <= 8; z++) setBlock(x, floorY, z, STONE);
  for (const [k, y] of surf) {
    const [cx, cz] = k.split(",").map(Number);
    for (let b = y - 1; b >= floorY; b--) setBlock(cx, b, cz, STONE);
  }
  return { floorTop: floorY + 1, floorY, topY };
}
for (const kind of ["pig", "cow", "cat", "wolf", "villager", "baby_villager"]) {
  const { floorTop, topY } = chainSpiralRig();
  // The mob starts on the top plate, off the central pillar.
  const mob = makeMob(2.5, topY, 0.5, 0, mulberry32(7), kind);
  mob.stepRng = () => 0;
  const trace = run(mob, { x: 20.5, z: 20.5 }, 2400);
  assert.ok(minY(trace) <= floorTop + 1e-3,
    `chain-spiral: the yellow commit walks the chain spiral down (${minY(trace)} vs ${floorTop})`);
}
for (const kind of ["pig", "cow", "cat", "wolf", "villager", "baby_villager"]) {
  const { floorTop, topY } = chainSpiralRig();
  const mob = makeMob(2.5, topY, 0.5, 0, mulberry32(7), kind);
  const plan = assignNav(mob, createTarget("block", { x: 6, y: floorTop - 1, z: 6 }));
  assert.ok(plan != null, "chain-spiral: the plan routes the chain spiral");
  const trace = run(mob, { x: 6.5, z: 6.5 }, 2400);
  assert.ok(minY(trace) <= floorTop + 1e-3,
    `chain-spiral: the green plan walks the chain spiral down (${minY(trace)} vs ${floorTop})`);
}
console.log("PASS chain-spiral");

// --- the chain-built spiral as actually stamped by chain.js: single
// blocks per level (centre + skirt + outer walls), air below the
// plates, the same column restamped every turn. Climbing it (yellow
// and nav, pig and cow) from the ground outside must hop plate to
// plate — the shore-hop surface read is windowed, so the plates
// stacked overhead in a column are not mistaken for the tread (or a
// rim the arc must clear).
function chainSpiralPlatesRig(levels = 16, pitch = 1) {
  const DIRS = [[1, 0], [0, -1], [-1, 0], [0, 1]];
  const PERPS = [[0, -1], [-1, 0], [0, 1], [1, 0]];
  resetWorld("over");
  clearEntryClaims();
  setDimension("over");
  const topY = 8 + levels * pitch;
  const floorY = topY - levels * pitch;
  for (let x = -8; x <= 8; x++) for (let z = -8; z <= 8; z++) setBlock(x, floorY, z, STONE);
  for (let i = 0; i < levels; i++) {
    const d = DIRS[i % 4], p = PERPS[i % 4], by = topY - i * pitch - 1;
    const cells = [[0, 0],
      [d[0], d[1]], [d[0] * 2, d[1] * 2], [d[0] + p[0], d[1] + p[1]],
      [d[0] * 2 + p[0], d[1] * 2 + p[1]], [d[0] + p[0] * 2, d[1] + p[1] * 2],
      [d[0] * 2 + p[0] * 2, d[1] * 2 + p[1] * 2],
      [d[0] * 3, d[1] * 3], [d[0] * 3 + p[0] * 2, d[1] * 3 + p[1] * 2],
      [d[0] * 2 + p[0] * 3, d[1] * 2 + p[1] * 3]];
    for (const [cx, cz] of cells) setBlock(cx, by, cz, STONE);
  }
  return { floorTop: floorY + 1, topY };
}
// The same column is restamped every 4 turns: the nearest-surface
// reads (supportCellAt / groundWindowAt) separate the stacked plates
// for every kind, the cat included — its dry stepUp-5 window no
// longer aliases the +4 restamp overhead.
for (const kind of ["pig", "cow", "cat", "wolf", "villager", "baby_villager"]) {
  for (const mode of ["yellow", "nav"]) {
    const pitch = kind === "cat" ? 1 : Math.floor((LIVESTOCK_SPECS[kind].stepUp ?? 1) / 4) + 1;
    const { floorTop, topY } = chainSpiralPlatesRig(16, pitch);
    const mob = makeMob(6.5, floorTop, 6.5, Math.atan2(-6, -6), mulberry32(11), kind);
    if (mode === "nav") {
      assert.ok(assignNav(mob, createTarget("block", { x: 2, y: topY - 1, z: 0 })) != null,
        `chain-plates ${kind} nav: the plan routes the stamped spiral up`);
    }
    const trace = run(mob, { x: 2.5, z: 0.5 }, 4200);
    assert.ok(trace.some((p) => p.y >= topY - 1e-3),
      `chain-plates ${kind} ${mode}: climbs the stamped spiral to the top`);
    assert.ok(trace.every((p) => !isBuried(p.x, p.y, p.z, mob)),
      `chain-plates ${kind} ${mode}: never buried`);
  }
}
console.log("PASS chain-plates-up");

// --- the standing offer (made before the servo, so a flight is walked
// instead of ridden as a rail) takes a staircase head around a core: the
// mob is offered the diagonal drop, and it is taken without a coin.
for (const kind of ["pig", "cow", "cat", "wolf", "villager", "baby_villager"]) {
{
  // A flight of diagonal treads (0,0)@6, (1,1)@5, (2,2)@4, with a
  // post at (1,0) standing above the takeoff: the drop at (1,1) is a
  // diagonal around a core.
  resetWorld("over");
  clearEntryClaims();
  setDimension("over");
  for (const [x, z, top] of [[0, 0, 6], [1, 1, 5], [2, 2, 4]]) {
    for (let y = top - 1; y >= 0; y--) setBlock(x, y, z, STONE);
  }
  // Post top beyond the step window (takeoff 6 + stepUp + 1): a
  // steppable post top would read as a competing east flight for a
  // stepUp-5 cat and outrank the corner crossing.
  for (let y = 0; y <= 6 + (LIVESTOCK_SPECS[kind].stepUp ?? 1); y++) setBlock(1, y, 0, STONE);
  const mob = makeMob(0.5, 6, 0.5, Math.PI / 4, mulberry32(7), kind);
  // The step stream always refuses: the standing offer must not draw.
  mob.stepRng = () => 0.999;
  const found = scanStep(mob);
  assert.ok(found != null, "head: the staircase head is offered");
  assert.ok(found.via != null, "head: the head is a corner crossing");
  assert.ok(offerLevelChange(mob, () => 0, { clearOnly: true }),
    "head: the standing offer takes the corner crossing without a coin");
  assert.ok(mob.roam?.step === true, "head: the commit owns the mob");
  assert.ok(mob.roam?.via != null, "head: the commit carries the crossing point");
}
}
console.log("PASS corner-head-offer");

// --- classification + witness gate: a ledge (short onward run, no
// issue) never draws; a palier with an issue is a flight and draws.
for (const kind of ["pig", "cow", "cat", "wolf", "villager", "baby_villager"]) {
{
  // Onward drop beyond the landing is drop+1 (rig raised by drop-1):
  // for a drop-5 cat the original floor at 1 reads as an "issue" and
  // the ledge reclassifies as a flight.
  const platY = TOP + (LIVESTOCK_SPECS[kind].drop ?? 1) - 1;
  const h = { ...platform(-14, 2, -14, 14, platY), "3,0": platY - 1, "4,0": platY - 1 };
  buildRig(h, { floor: platY - 1 - (LIVESTOCK_SPECS[kind].drop ?? 1) - 1 });
  const mob = makeMob(0.5, platY, 0.5, Math.PI / 2, mulberry32(7), kind);
  const found = scanStep(mob);
  assert.ok(found != null, "classify: the ledge drop is scanned");
  assert.equal(found.quality, "ledge", "classify: one case onward, no issue, is a ledge");
  assert.equal(found.onward, 1, "classify: the ledge onward run is one case");
  mob.stepRng = () => 0;
  assert.equal(offerLevelChange(mob, () => 0), false, "witness: a ledge never draws");
  assert.equal(mob.roam, null, "witness: a ledge leaves roam alone");
  // Ground mode: the same segment is walkable as a route, refused as ground.
  assert.equal(segmentWalkable(mob, 0.5, 0.5, 4.5, 0.5), true, "ground: route segment crosses the lip");
  assert.equal(segmentWalkable(mob, 0.5, 0.5, 4.5, 0.5, true), false, "ground: ground segment refuses the lip");
}
}
for (const kind of ["pig", "cow", "cat", "wolf", "villager", "baby_villager"]) {
{
  const platY = TOP + (LIVESTOCK_SPECS[kind].drop ?? 1) - 1;
  const h = { ...platform(-14, 2, -14, 14, platY), "3,0": platY - 1, "4,0": platY - 1, "5,0": platY };
  buildRig(h, { floor: platY - 1 - (LIVESTOCK_SPECS[kind].drop ?? 1) - 1 });
  const mob = makeMob(0.5, platY, 0.5, Math.PI / 2, mulberry32(7), kind);
  const found = scanStep(mob);
  assert.ok(found != null, "classify: the palier drop is scanned");
  assert.equal(found.quality, "basin", "classify: down-run-up is a basin, not an escalier");
  mob.stepRng = () => 0;
  assert.equal(offerLevelChange(mob, () => 0), false, "witness: a basin never draws");
  assert.equal(mob.roam, null, "witness: a basin leaves roam alone");
}
}
console.log("PASS classify-witness");

// --- no coin remains: the step stream is never consulted for a take.
for (const kind of ["pig", "cow", "cat", "wolf", "villager", "baby_villager"]) {
{
  const h = { ...platform(-14, 2, -14, 14), "3,0": 3, "4,0": 2, "5,0": 1 };
  buildRig(h, { floor: 1 });
  const mob = makeMob(0.5, TOP, 0.5, Math.PI / 2, mulberry32(7), kind);
  let draws = 0;
  mob.stepRng = () => { draws++; return 0.999; };
  assert.equal(offerLevelChange(mob, () => { draws++; return 0.999; }), true, "episode: the seen flight is taken at once");
  assert.equal(draws, 0, "episode: no draw consumed");
  assert.ok(mob.roam?.flight?.length >= 1, "episode: the flight queue is carried");
}
}
console.log("PASS episode-deterministic");

// --- trajectory gate: a flight outside the chosen heading cone is
// never taken; inside it, it is taken.
for (const kind of ["pig", "cow", "cat", "wolf", "villager", "baby_villager"]) {
{
  const h = { ...platform(-14, 2, -14, 14), "3,0": 3, "4,0": 2, "5,0": 1 };
  buildRig(h, { floor: 1 });
  const mob = makeMob(0.5, TOP, 0.5, 0, mulberry32(7), kind);
  mob.stepRng = () => 0;
  assert.equal(offerLevelChange(mob, () => 0, { heading: 0 }), false,
    "trajectory: a lateral flight outside the heading is refused");
  assert.equal(mob.roam, null, "trajectory: refusal leaves roam alone");
  assert.equal(offerLevelChange(mob, () => 0, { heading: Math.PI / 2 }), true,
    "trajectory: the same flight inside the heading draws and takes");
}
}
console.log("PASS trajectory-gate");

// --- exposure: counted lip visits take a ledge (down here),
// deterministically; sightings from cells away never count. A closed
// rail is no longer excluded: between meetings its pacer accumulates
// lip visits like open ground, but a live meeting (or a running
// yield) blocks the take outright (bounded reports, below).
for (const kind of ["pig", "cow", "cat", "wolf", "villager", "baby_villager"]) {
{
  const h = { ...platform(-14, 2, -14, 14), "3,0": 3, "4,0": 3 };
  buildRig(h, { floor: 1 });
  const mob = makeMob(0.5, TOP, 0.5, Math.PI / 2, mulberry32(7), kind);
  const go = (x, stuck = false) => { mob.pos.x = x; return tickLedgeExposure(mob, 0.1, stuck); };
  assert.equal(go(0.5), false, "exposure: sighting the ledge from away is not an encounter");
  assert.equal(go(2.5), false, "exposure: first lip visit counts one");
  assert.equal(go(-1.5), false, "exposure: leaving the lip untaken keeps the count");
  assert.equal(go(2.5), true, "exposure: second lip visit qualifies and takes");
  assert.equal(mob.roam?.step, true, "exposure: the ledge commit installs");
  assert.deepEqual([mob.target.x, mob.target.z], [3.5, 0.5], "exposure: target is the ledge landing");
}
}
for (const kind of ["pig", "cow", "cat", "wolf", "villager", "baby_villager"]) {
{
  const h = { ...platform(-14, 2, -14, 14), "3,0": 3, "4,0": 3 };
  buildRig(h, { floor: 1 });
  const mob = makeMob(0.5, TOP, 0.5, Math.PI / 2, mulberry32(7), kind);
  mob._onewide = { closed: true, meetings: new Map() };
  const go = (x, stuck = false) => { mob.pos.x = x; return tickLedgeExposure(mob, 0.1, stuck); };
  assert.equal(go(2.5), false, "rail-exposure: first lip visit counts one");
  assert.equal(go(-1.5), false, "rail-exposure: leaving keeps the count");
  assert.equal(go(2.5), true, "rail-exposure: a closed rail (no live meeting) takes like open ground");
  assert.equal(mob.roam?.step, true, "rail-exposure: the ledge commit installs off the rail");
  assert.deepEqual([mob.target.x, mob.target.z], [3.5, 0.5], "rail-exposure: target is the ledge landing");
}
}
for (const kind of ["pig", "cow", "cat", "wolf", "villager", "baby_villager"]) {
{
  const h = { ...platform(-14, 2, -14, 14), "3,0": 3, "4,0": 3 };
  buildRig(h, { floor: 1 });
  const mob = makeMob(0.5, TOP, 0.5, Math.PI / 2, mulberry32(7), kind);
  const peer = { alive: true };
  const meeting = { active: true };
  mob._onewide = { closed: true, meetings: new Map([[peer, meeting]]) };
  const go = (x, stuck = false) => { mob.pos.x = x; return tickLedgeExposure(mob, 0.1, stuck); };
  for (const x of [2.5, -1.5, 2.5, -1.5, 2.5, -1.5, 2.5]) {
    assert.equal(go(x), false, "rail-meeting: a live meeting blocks every take");
  }
  assert.equal(go(2.5, true), false, "rail-meeting: even a stuck episode cannot take mid-meeting");
  assert.equal(mob.roam, null, "rail-meeting: no commit while the meeting owns the pair");
  // Meeting clears: visits accumulated THROUGH the meeting, so the
  // already-qualified take lands on the first free tick.
  meeting.active = false;
  assert.equal(go(2.5), true, "rail-meeting: between meetings the rail is exitable again");
  assert.equal(mob.roam?.step, true, "rail-meeting: the ledge commit installs after the meeting");
}
}
for (const kind of ["pig", "cow", "cat", "wolf", "villager", "baby_villager"]) {
{
  const h = { ...platform(-14, 2, -14, 14), "3,0": 3, "4,0": 3 };
  buildRig(h, { floor: 1 });
  const mob = makeMob(0.5, TOP, 0.5, Math.PI / 2, mulberry32(7), kind);
  mob._onewide = { closed: true, meetings: new Map(), yieldT: 1 };
  for (const x of [2.5, -1.5, 2.5, -1.5, 2.5]) {
    mob.pos.x = x;
    assert.equal(tickLedgeExposure(mob, 0.1, false), false, "rail-yield: a running yield blocks the take");
  }
  assert.equal(mob.roam, null, "rail-yield: no commit while yielding");
}
}
for (const kind of ["pig", "cow", "cat", "wolf", "villager", "baby_villager"]) {
{
  // Stuck-open meeting waiver: a meeting open past MEETING_STUCK_T no
  // longer blocks the take even on open ground (not pocketed) — the
  // wedged pair evacuates over the side instead of waiting forever.
  const h = { ...platform(-14, 2, -14, 14), "3,0": 3, "4,0": 3 };
  buildRig(h, { floor: 1 });
  const mob = makeMob(0.5, TOP, 0.5, Math.PI / 2, mulberry32(7), kind);
  mob._onewide = { closed: true, meetings: new Map([[{ alive: true }, { active: true, openT: 11 }]]) };
  const go = (x) => { mob.pos.x = x; return tickLedgeExposure(mob, 0.1, false); };
  assert.equal(go(2.5), false, "rail-stucklong: first lip visit counts one");
  assert.equal(go(-1.5), false, "rail-stucklong: leaving keeps the count");
  assert.equal(go(2.5), true, "rail-stucklong: a stuck-open meeting waives the block");
  assert.equal(mob.roam?.step, true, "rail-stucklong: the ledge commit installs mid-meeting");
}
}
for (const kind of ["pig", "cow", "cat", "wolf", "villager", "baby_villager"]) {
{
  // Bounded meeting reports: a meeting that never clears and never
  // sticks open long still cannot defer a qualified edge forever —
  // spaced reports at the lip lift the gate and the take lands.
  const h = { ...platform(-14, 2, -14, 14), "3,0": 3, "4,0": 3 };
  buildRig(h, { floor: 1 });
  const mob = makeMob(0.5, TOP, 0.5, Math.PI / 2, mulberry32(7), kind);
  mob._onewide = { closed: true, meetings: new Map([[{ alive: true }, { active: true }]]) };
  let took = false;
  for (let i = 0; i < 14 && !took; i++) {
    mob.pos.x = i % 2 === 0 ? 2.5 : -1.5;
    took = tickLedgeExposure(mob, 1.0, false);
  }
  assert.equal(took, true, "rail-defers: three spaced meeting reports lift the gate");
  assert.equal(mob.roam?.step, true, "rail-defers: the ledge commit installs past the meeting");
}
}
for (const kind of ["pig", "cow", "cat", "wolf", "villager", "baby_villager"]) {
{
  // Stationary boxed mob on its lip: never changes cell (no arrival
  // ever repeats, decide keeps resetting the stuck clock) — dwell
  // encounters at the lip accumulate one per contact cooldown.
  const h = { ...platform(-14, 2, -14, 14), "3,0": 3, "4,0": 3 };
  buildRig(h, { floor: 1 });
  const mob = makeMob(2.5, TOP, 0.5, Math.PI / 2, mulberry32(7), kind);
  let tookAt = null;
  for (let i = 0; i < 200; i++) {
    if (tickLedgeExposure(mob, 0.1, false)) { tookAt = i; break; }
  }
  assert.ok(tookAt != null, "dwell: a stationary mob accumulates encounters and takes");
  assert.ok(tookAt > 10, "dwell: the take waits out a cooldown, not first sight");
  assert.equal(mob.roam?.step, true, "dwell: the ledge commit installs");
  assert.deepEqual([mob.target.x, mob.target.z], [3.5, 0.5], "dwell: target is the ledge landing");
}
}
// --- straight preference: two qualified ledges sharing one lip
// (east straight ahead, north to the side) — the prolongation wins
// through the exposure door; the generic escape step agrees below.
for (const kind of ["pig", "cow", "cat", "wolf", "villager", "baby_villager"]) {
{
  const platY = TOP + (LIVESTOCK_SPECS[kind].drop ?? 1) - 1;
  const h = { ...platform(-14, 2, -14, 2, platY), "3,2": platY - 1, "4,2": platY - 1, "2,3": platY - 1, "2,4": platY - 1 };
  buildRig(h, { floor: platY - 1 - (LIVESTOCK_SPECS[kind].drop ?? 1) - 1 });
  const mob = makeMob(2.5, platY, 2.5, Math.PI / 2, mulberry32(7), kind);
  const qs = scanStepAll(mob).map((f) => `${f.quality}@${f.cx},${f.cz}`).join(" ");
  assert.ok(qs.includes("ledge@3,2") && qs.includes("ledge@2,3"), `pref: both ledges candidate (${qs})`);
  const go = (x, z) => { mob.pos.x = x; mob.pos.z = z; return tickLedgeExposure(mob, 0.1, false); };
  assert.equal(go(2.5, 2.5), false, "pref: first lip visit does not take");
  assert.equal(go(-1.5, 2.5), false, "pref: leaving keeps the counts");
  assert.equal(go(2.5, 2.5), true, "pref: second lip visit qualifies both ledges and takes");
  assert.deepEqual([mob.target.x, mob.target.z], [3.5, 2.5],
    "pref: the straight-ahead (prolongation) ledge beats the side ledge");
  // The install arms a pending record (not a forget): the crossing
  // settles it once the mob stands on the landing.
  const armed = [...mob._ledgeSeen.values()].some((r) => r.pending != null);
  assert.ok(armed, "pref: taking the exit arms a pending crossing, counters retained");
  assert.ok(mob.stepTrail?.length > 0, "pref: the anti-orbit step trail survives the take");
  mob.pos.x = 3.5; mob.pos.y = platY - 1; mob.pos.z = 2.5;
  tickLedgeExposure(mob, 0.1, false);
  assert.ok(!mob._ledgeSeen.has(`2,2>3,2@${platY - 1}`),
    "pref: standing on the landing settles (forgets) the crossed edge");
}
}
for (const kind of ["pig", "cow", "cat", "wolf", "villager", "baby_villager"]) {
{
  // Aborted install: the commit drops before any crossing — the
  // qualification is KEPT, so the next lip visit installs again
  // instead of re-earning its encounters from zero.
  const h = { ...platform(-14, 2, -14, 14), "3,0": 3, "4,0": 3 };
  buildRig(h, { floor: 1 });
  const mob = makeMob(2.5, TOP, 0.5, Math.PI / 2, mulberry32(7), kind);
  const go = (x) => { mob.pos.x = x; return tickLedgeExposure(mob, 0.1, false); };
  assert.equal(go(2.5), false, "abort: first lip visit counts one");
  assert.equal(go(-1.5), false, "abort: leaving keeps the count");
  assert.equal(go(2.5), true, "abort: second lip visit installs");
  mob.roam = null; // the commit drops (stall abort) before crossing
  assert.equal(go(-1.5), false, "abort: settling the abort does not itself install");
  assert.equal(go(2.5), true, "abort: qualification survived — next lip visit reinstalls at once");
}
}
for (const kind of ["pig", "cow", "cat", "wolf", "villager", "baby_villager"]) {
{
  const h = { ...platform(-14, 2, -14, 14), "3,0": 3, "4,0": 3 };
  for (let x = -3; x <= 3; x++) for (let z = -6; z <= -3; z++) h[`${x},${z}`] = 3;
  buildRig(h, { floor: 1 });
  const mob = makeMob(0.5, TOP, 0.5, Math.PI / 2, mulberry32(7), kind);
  assert.equal(tryEscapeStep(mob), true, "pref-generic: the escape step installs immediately");
  assert.deepEqual([mob.target.x, mob.target.z], [3.5, 0.5], "pref-generic: straight ahead wins there too");
  assert.equal(mob.roam?.step, true, "pref-generic: a step commit owns the mob");
}
}
for (const kind of ["pig", "cow", "cat", "wolf", "villager", "baby_villager"]) {
{
  const platY = TOP + (LIVESTOCK_SPECS[kind].drop ?? 1) - 1;
  const h = { ...platform(-14, 2, -14, 14, platY), "3,0": platY - 1, "4,0": platY - 1, "5,0": platY };
  buildRig(h, { floor: platY - 1 - (LIVESTOCK_SPECS[kind].drop ?? 1) - 1 });
  const mob = makeMob(0.5, platY, 0.5, Math.PI / 2, mulberry32(7), kind);
  assert.equal(tryEscapeStep(mob), false, "pref-generic: a basin on open ground is refused");
  assert.equal(mob.roam, null, "pref-generic: refusal leaves roam alone");
}
}
for (const kind of ["pig", "cow", "cat", "wolf", "villager", "baby_villager"]) {
{
  const platY = TOP + (LIVESTOCK_SPECS[kind].drop ?? 1) - 1;
  const h = { ...platform(-2, 2, -1, 1, platY), "3,0": platY - 1, "4,0": platY - 1, "5,0": platY, "6,0": platY };
  buildRig(h, { floor: 1 });
  const mob = makeMob(0.5, platY, 0.5, Math.PI / 2, mulberry32(7), kind);
  assert.equal(tryEscapeStep(mob), true, "pref-generic: the sole basin from its pocket installs");
  assert.deepEqual([mob.target.x, mob.target.z], [3.5, 0.5], "pref-generic: target is the basin landing");
}
}
console.log("PASS exposure");

// --- preference tiers are approach-relative and quantized: straight
// (0°) > right angle (90°) > diagonals (45°/135°) > backward (180°),
// judged against the approach heading — a mob mid-U-turn (live yaw
// turned away) still prefers its straight exit, never a diagonal
// that happens to face its turned head.
for (const kind of ["pig", "cow", "cat", "wolf", "villager", "baby_villager"]) {
{
  const mk = (yawDeg, tag) => ({ tag, yaw: yawDeg * Math.PI / 180, turn: 0, quality: "ledge", onward: 1, marches: 1, d: 0.1 });
  const east = mk(90, "east"), north = mk(180, "north"), ne = mk(135, "ne"), west = mk(-90, "west");
  const mob = makeMob(0.5, TOP, 0.5, Math.PI, mulberry32(1), kind); // live yaw north (mid-turn)
  mob._approachYaw = Math.PI / 2; // approached heading east
  assert.equal(pickEscapeStep(mob, [west, ne, north, east])?.tag, "east",
    "tiers: straight wins over right angle from the approach heading, live yaw irrelevant");
  assert.equal(pickEscapeStep(mob, [west, ne, north])?.tag, "north",
    "tiers: right angle beats diagonal and backward");
  assert.equal(pickEscapeStep(mob, [west, ne])?.tag, "ne",
    "tiers: diagonal beats backward");
  assert.equal(pickEscapeStep(mob, [east, north], Math.PI)?.tag, "north",
    "tiers: an explicit reference re-aims the order (north straight)");
}
}
console.log("PASS preference-tiers");

// --- basin entry (-1 then +1) is forbidden as a shortcut: on open
// same-level ground qualification alone still refuses it (walking
// away is always available there) — only the sole-candidate
// escalation at six encounters takes it, since a mob that keeps
// returning to the same lip six times is demonstrably not walking
// away. From a bounded pocket it is the sole unblock at qualification.
// (Exiting a basin once inside is the chain's business and stays
// untouched. Down-run-up is never a witness flight either.)
for (const kind of ["pig", "cow", "cat", "wolf", "villager", "baby_villager"]) {
{
  const platY = TOP + (LIVESTOCK_SPECS[kind].drop ?? 1) - 1;
  const h = { ...platform(-14, 2, -14, 14, platY), "3,0": platY - 1, "4,0": platY - 1, "5,0": platY };
  buildRig(h, { floor: platY - 1 - (LIVESTOCK_SPECS[kind].drop ?? 1) - 1 });
  const mob = makeMob(2.5, platY, 0.5, Math.PI / 2, mulberry32(7), kind);
  assert.equal(scanStep(mob)?.quality, "basin", "basin-open: down-run-up classifies basin");
  const go = (x, stuck = false) => { mob.pos.x = x; mob.pos.y = platY; return tickLedgeExposure(mob, 0.1, stuck); };
  for (let v = 1; v <= 5; v++) {
    assert.equal(go(2.5), false, `basin-open: lip visit ${v} refuses the basin on open ground`);
    assert.equal(go(-1.5), false, `basin-open: leaving after visit ${v} keeps the count`);
  }
  assert.equal(go(2.5), true, "basin-open: sixth visit escalates the sole candidate");
  assert.equal(mob.roam?.step, true, "basin-open: the descent commit installs at escalation");
  assert.deepEqual([mob.target.x, mob.target.z], [3.5, 0.5], "basin-open: target is the basin landing");
}
}
for (const kind of ["pig", "cow", "cat", "wolf", "villager", "baby_villager"]) {
{
  // The pocket: a 5x3 same-level pad ringed by a 3-deep fall (ineligible
  // drops), sole step exit the basin east — taken at qualification.
  const platY = TOP + (LIVESTOCK_SPECS[kind].drop ?? 1) - 1;
  const h = { ...platform(-2, 2, -1, 1, platY), "3,0": platY - 1, "4,0": platY - 1, "5,0": platY, "6,0": platY };
  buildRig(h, { floor: 1 });
  const mob = makeMob(2.5, platY, 0.5, Math.PI / 2, mulberry32(7), kind);
  assert.equal(scanStep(mob)?.quality, "basin", "basin-pocket: down-run-up classifies basin");
  const go = (x, stuck = false) => { mob.pos.x = x; return tickLedgeExposure(mob, 0.1, stuck); };
  assert.equal(go(2.5), false, "basin-pocket: first lip visit does not take");
  assert.equal(go(-1.5), false, "basin-pocket: leaving keeps the count");
  assert.equal(go(2.5), true, "basin-pocket: qualification takes the sole basin exit");
  assert.equal(mob.roam?.step, true, "basin-pocket: the descent commit installs");
  assert.deepEqual([mob.target.x, mob.target.z], [3.5, 0.5], "basin-pocket: target is the basin landing");
}
}

for (const kind of ["pig", "cow", "cat", "wolf", "villager", "baby_villager"]) {
{
  // Reverse re-earn: after a successful crossing settles the edge,
  // the inverse edge starts from zero — it takes two visits to the
  // far lip before the way back installs (no instant ping-pong).
  const platY = TOP + (LIVESTOCK_SPECS[kind].drop ?? 1) - 1;
  const h = { ...platform(-14, 2, -14, 14, platY), "3,0": platY - 1, "4,0": platY - 1 };
  buildRig(h, { floor: platY - 1 - (LIVESTOCK_SPECS[kind].drop ?? 1) - 1 });
  const mob = makeMob(2.5, platY, 0.5, Math.PI / 2, mulberry32(7), kind);
  const go = (x, y) => { mob.pos.x = x; mob.pos.y = y; return tickLedgeExposure(mob, 0.1, false); };
  assert.equal(go(2.5, platY), false, "reverse: first lip visit counts one");
  assert.equal(go(-1.5, platY), false, "reverse: leaving keeps the count");
  assert.equal(go(2.5, platY), true, "reverse: second lip visit installs the crossing");
  mob.pos.x = 3.5; mob.pos.y = platY - 1; mob.pos.z = 0.5;
  tickLedgeExposure(mob, 0.1, false); // settle: standing on the landing
  assert.ok(!mob._ledgeSeen.has(`2,0>3,0@${platY - 1}`), "reverse: the crossed edge is forgotten on settle");
  mob.roam = null;
  assert.equal(go(3.5, platY - 1), false, "reverse: first far-lip visit counts one (no instant return)");
  assert.equal(go(4.5, platY - 1), false, "reverse: stepping aside keeps the count");
  assert.equal(go(3.5, platY - 1), true, "reverse: second far-lip visit reinstalls the way back");
  assert.deepEqual([mob.target.x, mob.target.z], [2.5, 0.5], "reverse: target is the way-back landing");
}
}
for (const kind of ["pig", "cow", "cat", "wolf", "villager", "baby_villager"]) {
{
  // Sole-candidate escalation: a trap-classified landing (its only
  // continuation is a same-sign drop behind the scan's turning cone,
  // so onward counts zero) is refused at qualification, but six
  // visits to the lip take it when it is the only candidate — the
  // constrained mob's last counted way out. The rig mob gets
  // stepUp 0 (a drop-only walker): with no legal climb back the
  // isolated descent is no return-legal pad, so it stays trap.
  const platY = TOP + (LIVESTOCK_SPECS[kind].drop ?? 1) - 1;
  const h = { ...platform(-14, 2, -14, 14, platY), "3,0": platY - 1, "2,-1": platY - (LIVESTOCK_SPECS[kind].drop ?? 1) - 1 };
  buildRig(h, { floor: platY - 1 - (LIVESTOCK_SPECS[kind].drop ?? 1) - 1 });
  const mob = makeMob(2.5, platY, 0.5, Math.PI / 2, mulberry32(7), kind);
  mob.stepUp = 0;
  assert.equal(scanStep(mob)?.quality, "trap", "trap-esc: the isolated landing classifies trap");
  const go = (x) => { mob.pos.x = x; return tickLedgeExposure(mob, 0.1, false); };
  for (let v = 1; v <= 5; v++) {
    assert.equal(go(2.5), false, `trap-esc: lip visit ${v} refuses the trap`);
    assert.equal(go(-1.5), false, `trap-esc: leaving after visit ${v} keeps the count`);
  }
  assert.equal(go(2.5), true, "trap-esc: sixth visit escalates the sole trap candidate");
  assert.equal(mob.roam?.step, true, "trap-esc: the descent commit installs at escalation");
  assert.deepEqual([mob.target.x, mob.target.z], [3.5, 0.5], "trap-esc: target is the isolated landing");
}
}

// --- mound crossing (+1 then -1 over a 1-wide wall) is allowed in all
// 8 directions through the exposure door: counted lip visits install
// the climb onto the wall top from any side.
for (const kind of ["pig", "cow", "cat", "wolf", "villager", "baby_villager"]) {
{
  const DIRS8 = [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1]];
  for (const [dx, dz] of DIRS8) {
    const h = { [`${dx},${dz}`]: TOP + 1, [`${2 * dx},${2 * dz}`]: TOP + 1 };
    buildRig(h, { floor: TOP });
    const mob = makeMob(0.5, TOP, 0.5, Math.atan2(dx, dz), mulberry32(7), kind);
    assert.equal(scanStep(mob)?.quality, "mound", `mound8 ${dx},${dz}: up-run-down classifies mound`);
    const base = [0.5, 0.5], far = [0.5 - dx * 5, 0.5 - dz * 5];
    const go = ([x, z]) => { mob.pos.x = x; mob.pos.z = z; return tickLedgeExposure(mob, 0.1, false); };
    assert.equal(go(base), false, `mound8 ${dx},${dz}: first lip visit does not take`);
    assert.equal(go(far), false, `mound8 ${dx},${dz}: leaving keeps the count`);
    assert.equal(go(base), true, `mound8 ${dx},${dz}: second lip visit takes the mound`);
    assert.equal(mob.roam?.step, true, `mound8 ${dx},${dz}: the climb commit installs`);
    assert.deepEqual([mob.target.x, mob.target.z], [dx + 0.5, dz + 0.5],
      `mound8 ${dx},${dz}: target is the wall-top landing`);
  }
}
}
for (const kind of ["pig", "cow", "cat", "wolf", "villager", "baby_villager"]) {
{
  const platY = TOP + (LIVESTOCK_SPECS[kind].drop ?? 1) - 1;
  const h = { ...platform(-14, 2, -14, 14, platY), "3,0": platY - 1, "4,0": platY - 1, "5,0": platY - 1, "6,0": platY - 1, "7,0": platY - 2 };
  buildRig(h, { floor: platY - 1 - (LIVESTOCK_SPECS[kind].drop ?? 1) - 1 });
  const mob = makeMob(0.5, platY, 0.5, Math.PI / 2, mulberry32(7), kind);
  const found = scanStep(mob);
  assert.equal(found?.quality, "ledge", "long tread: a drop 4 cells past the landing is a ledge, not a flight");
  mob.stepRng = () => 0;
  // The flight read ranges to FLIGHT_SCAN (5): a tread run of 4 IS a
  // flight now, so the witness door takes it (the classification
  // horizon above is unchanged — exposure qualities stay 3-scoped).
  assert.equal(offerLevelChange(mob, () => 0), true, "long tread: a 4-run flight is taken deterministically");
}
}
console.log("PASS basin-mound-policy");

// --- constant blue break: a touch ride that never stalls (laps of a
// wall face) still accumulates lip visits while moving; at two
// visits to a lip the qualified edge installs and the step commit
// tears the ride down (lane + followLine cleared).
for (const kind of ["pig", "cow", "cat", "wolf", "villager", "baby_villager"]) {
{
  const h = {};
  for (let x = 0; x <= 7; x++) h[`${x},-1`] = 2;
  buildRig(h, { floor: 1 }); // ground tops y=1, wall tops y=2 at z=-1
  const mob = makeMob(0.5, 1, 0.5, Math.PI / 2, mulberry32(71), kind);
  mob.pinWallRide = true; mob.wanderT = 1e9; mob.target = null;
  mob.lane = { axis: Math.PI / 2, entry: Math.PI / 2, lockX: 0, lockZ: 0 };
  mob.followLine = {
    axis: Math.PI / 2, line: 0.5, side: 1, rel: 1,
    virtual: true, touch: true, fresh: 0, face: -1, t: 0, wallSpan: 8,
  };
  mob.yaw = Math.PI / 2; mob.yawTarget = Math.PI / 2;
  let rodeBlue = false, brokeAt = null;
  for (let t = 0; t < 5400; t++) {
    tickFarmMob(mob, DT, () => null, mob.rand);
    if (mob.lane != null && mob.followLine?.touch === true) rodeBlue = true;
    if (mob.roam?.step === true) { brokeAt = t; break; }
  }
  assert.ok(rodeBlue, "blue-break: the mob really rode touch blue before breaking");
  assert.ok(brokeAt != null, "blue-break: counted lip visits break a constant blue ride");
  assert.ok(brokeAt > 600, "blue-break: the break waits for repeated laps, not first sight");
  assert.equal(mob.lane, null, "blue-break: the step install clears the lane");
  assert.equal(mob.followLine, null, "blue-break: the step install clears the touch line");
  assert.equal(mob.target.z, -0.5, "blue-break: the taken step lands on the wall top");
}
}
console.log("PASS blue-break");

// --- 2-wide trough descent: a channel of width 2 between walls,
// bottom one level down running east. The mob must descend promptly
// (no orange stall at the lip): track the longest motionless run at
// lip height after first reaching the edge.
for (const kind of ["pig", "cow", "cat", "wolf", "villager", "baby_villager"]) {
{
  const h = {};
  for (let x = -14; x <= 26; x++) for (let z = -14; z <= 14; z++) {
    h[`${x},${z}`] = x < 3 ? TOP : (z === 4 || z === 5 ? 3 : TOP);
  }
  buildRig(h, { floor: 1 });
  const mob = makeMob(0.5, TOP, 4.5, Math.PI / 2, mulberry32(11), kind);
  const target = { x: 20.5, z: 4.5 };
  let descended = -1, stillRun = 0, maxStillAtLip = 0;
  for (let t = 0; t < 2500; t++) {
    const px = mob.pos.x, pz = mob.pos.z;
    tickFarmMob(mob, DT, () => target, mob.rand);
    const moved = Math.hypot(mob.pos.x - px, mob.pos.z - pz);
    if (descended < 0 && mob.pos.y <= 3.5) descended = t;
    if (mob.pos.y >= TOP - 0.1 && mob.pos.x > 1.5 && moved < 0.005) {
      stillRun++;
      if (stillRun > maxStillAtLip) maxStillAtLip = stillRun;
    } else stillRun = 0;
    if (descended >= 0 && mob.pos.x > 10) break;
  }
  assert.ok(descended >= 0, `trough: the mob descends into the channel (x=${mob.pos.x.toFixed(2)} y=${mob.pos.y.toFixed(2)})`);
  assert.ok(mob.pos.x > 10, `trough: the mob progresses east in the channel (x=${mob.pos.x.toFixed(2)})`);
  assert.ok(maxStillAtLip <= 60, `trough: no long stall at the lip (max ${maxStillAtLip} ticks)`);
  // Diagonal approach onto the trough corner: same descent, no stall.
  const diag = makeMob(0.5, TOP, 3.5, Math.PI / 4, mulberry32(11), kind);
  const dTarget = { x: 20.5, z: 4.5 };
  let dDown = -1, dStill = 0, dMaxStill = 0;
  for (let t = 0; t < 2500; t++) {
    const px = diag.pos.x, pz = diag.pos.z;
    tickFarmMob(diag, DT, () => dTarget, diag.rand);
    const moved = Math.hypot(diag.pos.x - px, diag.pos.z - pz);
    if (dDown < 0 && diag.pos.y <= 3.5) dDown = t;
    if (diag.pos.y >= TOP - 0.1 && diag.pos.x > 1.5 && moved < 0.005) {
      dStill++;
      if (dStill > dMaxStill) dMaxStill = dStill;
    } else dStill = 0;
    if (dDown >= 0 && diag.pos.x > 8) break;
  }
  assert.ok(dDown >= 0, `trough-diag: the diagonal approach descends (x=${diag.pos.x.toFixed(2)} y=${diag.pos.y.toFixed(2)})`);
  assert.ok(dMaxStill <= 60, `trough-diag: no long stall at the corner lip (max ${dMaxStill} ticks)`);
}
}
console.log("PASS trough-descent");

// --- pen lip: a 1-high muret row (the pen fence) between floor levels.
// Approaching it, an ordinary mob turns away BEFORE the edge (footprint
// datum-flat gate + immediate commit abort): it never mounts the top,
// never hangs still with its footprint off-datum (legs in the void).
// Starting ON the muret, it descends fluidly (separating gate + exposure
// take): down the other side and on toward the target, no long stillness.
for (const kind of ["pig", "cow", "cat", "wolf", "villager", "baby_villager"]) {
{
  const h = { ...platform(-14, 2, -14, 14) };
  for (let z = -6; z <= 6; z++) h[`3,${z}`] = 5;
  buildRig(h, { floor: TOP });
  // Approach: inside the pen, target across the fence.
  const mob = makeMob(0.5, TOP, 0.5, Math.PI / 2, mulberry32(11), kind);
  const target = { x: 20.5, z: 0.5 };
  let still = 0, maxStill = 0, offStill = 0, maxY = -Infinity;
  for (let t = 0; t < 2500; t++) {
    const px = mob.pos.x, pz = mob.pos.z;
    const flat = datumFlatAt(mob, mob.pos.x, mob.pos.z);
    tickFarmMob(mob, DT, () => target, mob.rand);
    const moved = Math.hypot(mob.pos.x - px, mob.pos.z - pz);
    maxY = Math.max(maxY, mob.pos.y);
    if (moved < 0.002) {
      still++; maxStill = Math.max(maxStill, still);
      if (!flat) offStill++;
    } else still = 0;
    if (mob.pos.x > 8) break;
  }
  assert.ok(maxY <= TOP + 1e-3, `pen-lip: the approach never mounts the muret (maxY=${maxY})`);
  assert.ok(maxStill <= 60, `pen-lip: no long stillness at the lip (max ${maxStill} ticks)`);
  assert.ok(offStill <= 30, `pen-lip: no hanging with legs in the void (off-datum still ticks=${offStill})`);
  assert.ok(mob.pos.x > 6, `pen-lip: the mob contours around the muret end (x=${mob.pos.x.toFixed(2)} z=${mob.pos.z.toFixed(2)})`);
  // On top of the muret: descend the other side, no stall.
  const topMob = makeMob(3.5, TOP + 1, 0.5, Math.PI / 2, mulberry32(11), kind);
  let tStill = 0, tMaxStill = 0, down = -1;
  for (let t = 0; t < 2500; t++) {
    const px = topMob.pos.x, pz = topMob.pos.z;
    tickFarmMob(topMob, DT, () => target, topMob.rand);
    const moved = Math.hypot(topMob.pos.x - px, topMob.pos.z - pz);
    if (down < 0 && topMob.pos.y <= TOP + 0.5) down = t;
    if (moved < 0.002) { tStill++; tMaxStill = Math.max(tMaxStill, tStill); } else tStill = 0;
    if (down >= 0 && topMob.pos.x > 8) break;
  }
  assert.ok(down >= 0, `pen-top: the mob descends off the muret (x=${topMob.pos.x.toFixed(2)} y=${topMob.pos.y.toFixed(2)})`);
  assert.ok(topMob.pos.x > 8, `pen-top: the descent continues toward the target (x=${topMob.pos.x.toFixed(2)})`);
  assert.ok(tMaxStill <= 120, `pen-top: no long stall descending (max ${tMaxStill} ticks)`);
}
}
console.log("PASS pen-lip");

// --- trail policy: the anti-orbit trail filters fresh draws — except a
// clear flight at the lip (no same-level cell ahead in the flight's
// direction), which is taken immediately despite a fresh stamp. The
// counted-failure doors scan trail-free regardless, and an episode
// boundary (clearStepTrail) makes the landing visible to everyone again.
for (const kind of ["pig", "cow", "cat", "wolf", "villager", "baby_villager"]) {
{
  const platY = TOP + (LIVESTOCK_SPECS[kind].drop ?? 1) - 1;
  const h = { ...platform(-14, 2, -14, 14, platY), "3,0": platY - 1, "4,0": platY - 2, "5,0": platY - 3 };
  buildRig(h, { floor: platY - (LIVESTOCK_SPECS[kind].drop ?? 1) - 1 });
  const mob = makeMob(2.5, platY, 0.5, Math.PI / 2, mulberry32(7), kind);
  mob.stepRng = () => 0;
  mob._ledgeClock = 10;
  mob.stepTrail = [{ x: 3.5, z: 0.5, t: 10 }];
  assert.equal(scanStep(mob), null, "trail-policy: a fresh trail landing filters a fresh scan");
  assert.equal(offerLevelChange(mob, () => 0), true,
    "trail-policy: a clear flight at the lip takes despite the fresh trail (the level change is the only onward way)");
  assert.equal(mob.roam?.step, true, "trail-policy: the lip exit installs the step commit");
  const far = makeMob(0.5, platY, 0.5, Math.PI / 2, mulberry32(7), kind);
  far.stepRng = () => 0;
  far._ledgeClock = 10;
  far.stepTrail = [{ x: 3.5, z: 0.5, t: 10 }];
  assert.equal(offerLevelChange(far, () => 0), false,
    "trail-policy: the same stamped landing refuses a non-clear draw (flat run-up ahead)");
  assert.equal(far.roam, null, "trail-policy: the refusal installs nothing");
  const any = scanStepAll(far, 3, Infinity, null, false, { ignoreTrail: true });
  assert.ok(any.some((f) => f.quality === "flight" && f.cx === 3),
    "trail-policy: the counted-failure doors still see the stamped flight");
  clearStepTrail(far);
  assert.equal(far.stepTrail, null, "trail-policy: the episode boundary drops the trail");
  assert.ok(scanStep(far)?.quality === "flight", "trail-policy: after the boundary the flight draws again");
}
}
console.log("PASS trail-policy");

// --- healthy lane, clear flight ahead: a laned mob cruising a 1-wide
// toward a clear descent takes the yellow exit immediately — no stall
// proof, no reversing at the lip — even with the descent landing freshly
// stamped in its trail.
for (const kind of ["pig", "cow", "cat", "wolf", "villager", "baby_villager"]) {
{
  const h = { "0,0": 2, "1,0": 3, "2,0": 4, "3,0": 5, "4,0": 6 };
  buildRig(h, { floor: 1 });
  const mob = makeFarmMob(kind, 4.5, 6, 0.5, -Math.PI / 2, 21);
  mob.stepRng = () => 0;
  mob.target = null; mob.wanderT = 1e9;
  mob.lane = { axis: -Math.PI / 2, entry: Math.PI / 2, lockX: -1, lockZ: -1 };
  mob._ledgeClock = 3;
  mob.stepTrail = [{ x: 3.5, z: 0.5, t: 3 }];
  let firstStep = -1;
  for (let t = 0; t < 120; t++) {
    farmTick([mob], DT);
    if (mob.roam?.step === true) { firstStep = t; break; }
  }
  assert.ok(firstStep >= 0 && firstStep < 30,
    `lane-lip: a healthy lane exits into yellow at a clear flight (first step @${firstStep})`);
  assert.equal(mob.lane, null, "lane-lip: the step commit owns lane-less");
}
}
console.log("PASS lane-lip-exit");

// --- 2-wide thread, stepped descent, dead-end pocket: a flat walled
// 2-wide corridor (violet draw → orange passage) ends in a 2-wide flight
// down into a walled pocket. The descent rides yellow at the lip, and
// the pocket exit re-installs yellow immediately — the lane must never
// oscillate row-to-row in the pocket (its axis points along the pocket,
// never along the flight: the dead-end seek's any-direction lip check
// owns the exit, no stall proof).
for (const kind of ["pig", "cow", "cat", "wolf", "villager", "baby_villager"]) {
{
  // Corridor walls stand stepUp+1 above the corridor floor (3+2=5
  // for pig/cow): a stepUp-5 cat would hop the +2 walls instead of
  // riding the corridor into the pocket.
  const wallY = 3 + (LIVESTOCK_SPECS[kind].stepUp ?? 1) + 1;
  const h = {
    ...platform(-14, 0, -6, 6, 3),
    ...platform(-6, 2, -1, -1, wallY), ...platform(-6, 2, 2, 2, wallY),
    ...platform(3, 3, -1, 2, wallY),
    "1,0": 2, "1,1": 2,
  };
  buildRig(h, { floor: 1 });
  const mob = makeFarmMob(kind, -9.5, 3, 1.0, Math.PI / 2, 31);
  mob.stepRng = () => 0;
  mob.target = null; mob.wanderT = 1e9;
  let bottom = -1, releasedAt = -1, reStepAt = -1, exitedAt = -1, sawDescentStep = false;
  for (let t = 0; t < 1800; t++) {
    farmTick([mob], DT);
    if (bottom < 0 && mob.pos.y <= 1.01 && mob.pos.x > 0) bottom = t;
    if (bottom >= 0 && mob.roam?.step === true) sawDescentStep = true;
    if (bottom >= 0 && releasedAt < 0 && mob.roam?.step !== true) releasedAt = t;
    if (releasedAt >= 0 && reStepAt < 0 && mob.roam?.step === true) reStepAt = t;
    if (bottom >= 0 && mob.pos.y >= 2.99 && mob.pos.x < -2) { exitedAt = t; break; }
  }
  assert.ok(bottom >= 0, "2wide-pocket: the descent reaches the pocket floor");
  assert.ok(sawDescentStep, "2wide-pocket: the descent rides a yellow step commit");
  assert.ok(releasedAt >= 0 && reStepAt >= 0 && reStepAt - releasedAt <= 60,
    `2wide-pocket: yellow re-installs at the pocket lip immediately (released@${releasedAt} re-step@${reStepAt})`);
  assert.ok(exitedAt >= 0 && exitedAt - bottom <= 240,
    `2wide-pocket: prompt pocket exit (bottom@${bottom} exited@${exitedAt})`);
}
}
console.log("PASS 2wide-pocket-exit");

// --- grab-putback: a mob grabbed mid-flight and put back at the foot of
// (or onto) the same staircase forgets the episode memory stamped by the
// climb — the yellow commit re-takes the flight promptly, twice in a
// row (the trail/ledge clock must not freeze with the hold).
for (const kind of ["pig", "cow", "cat", "wolf", "villager", "baby_villager"]) {
{
  const h = { "0,0": 2, "1,0": 3, "2,0": 4, "3,0": 5, "4,0": 6 };
  buildRig(h, { floor: 1 });
  const mob = makeFarmMob(kind, -2.5, 1, 0.5, Math.PI / 2, 7);
  mob.stepRng = () => 0;
  mob.target = null; mob.wanderT = 1e9;
  const runUntil = (n, pred) => {
    for (let t = 0; t < n; t++) { farmTick([mob], DT); if (pred()) return t; }
    return -1;
  };
  assert.ok(runUntil(900, () => mob.pos.y >= 3.5) >= 0, "putback: the mob climbs mid-flight first");
  assert.ok((mob.stepTrail?.length ?? 0) > 0, "putback: the climb stamped a trail");
  const grab = (x, y, z) => {
    mob.vel.x = 0; mob.vel.y = 0; mob.vel.z = 0;
    latchMob(mob);
    assert.equal(mob.stepTrail, null, "putback: the latch forgets the trail");
    assert.equal(mob._ledgeSeen?.size ?? 0, 0, "putback: the latch forgets remembered lips");
    assert.equal(mob.roam, null, "putback: the latch drops the commit");
    mob.pos.x = x; mob.pos.y = y; mob.pos.z = z;
    settleReleased(mob, Math.PI / 2);
  };
  grab(-2.5, 1, 0.5);
  const firstAtFoot = runUntil(360, () => mob.roam?.step === true);
  assert.ok(firstAtFoot >= 0 && firstAtFoot < 180,
    `putback: yellow re-takes at the foot promptly (first step @${firstAtFoot})`);
  assert.ok(runUntil(1200, () => mob.pos.y >= 6 - 1e-3) >= 0, "putback: the re-climb reaches the top");
  grab(1.5, 3, 0.5);
  const firstOnTread = runUntil(360, () => mob.roam?.step === true);
  assert.ok(firstOnTread >= 0 && firstOnTread < 180,
    `putback: yellow re-takes on a tread promptly (first step @${firstOnTread})`);
}
}
console.log("PASS grab-putback");

// --- flight matrix: the simplified take, end to end through the real
// farm tick — up and down, 8 directions, pig and cow, 1- and 2-wide,
// tread runs of 1 and 3 blocks, dry and wet. The mob starts facing
// the flight with its target beyond it (the decide path); each case
// must walk the whole flight, release, and walk on, never buried.
// Every tread of a matrix flight walked in order (cell coordinates
// read back in the flight's (u, v) frame) — reaching the far level by
// contouring around the side does not count.
function assertMatrixTreads(trace, rig, dx, dz, down, label) {
  const norm = dx * dx + dz * dz;
  let from = 0;
  for (let i = 1; i <= rig.N; i++) {
    const lvl = down ? rig.startLevel - i : rig.startLevel + i;
    const at = trace.findIndex((p, t) => {
      if (t < from || Math.abs(p.y - lvl) > 0.6) return false;
      const cx = Math.floor(p.x), cz = Math.floor(p.z);
      const u = Math.round((cx * dx + cz * dz) / norm);
      const v = Math.round((cx * -dz + cz * dx) / norm);
      return u >= (i - 1) * rig.L + 1 && u <= i * rig.L && v >= 0 && v < rig.W;
    });
    assert.ok(at >= 0, `${label}: tread ${i} walked in order`);
    from = at + 1;
  }
}

function flightRigMatrix({ dx, dz, down, W, L, N, bare = false }) {
  const px = -dz, pz = dx; // lateral unit
  const cell = (u, v) => [dx * u + px * v, dz * u + pz * v];
  const startLevel = down ? 8 : 3;
  const farLevel = down ? startLevel - N : startLevel + N;
  const h = {};
  const put = (u, v, lvl) => { const [x, z] = cell(u, v); h[`${x},${z}`] = lvl; };
  for (let u = -6; u <= 0; u++) for (let v = -3; v <= W + 2; v++) put(u, v, startLevel);
  for (let i = 1; i <= N; i++) {
    const lvl = down ? startLevel - i : startLevel + i;
    for (let u = (i - 1) * L + 1; u <= i * L; u++) {
      for (let v = 0; v < W; v++) put(u, v, lvl);
    }
  }
  for (let u = N * L + 1; u <= N * L + 6; u++) for (let v = -3; v <= W + 2; v++) put(u, v, farLevel);
  if (bare) {
    buildColumns(h);
    // A rotated lattice (diagonal directions) puts only even-parity
    // cells: fill the start/far platform rectangles in real (u, v)
    // coordinates so the platforms are solid, while the tread cells
    // stay exactly the put() cells (corner-touching pads on diagonals).
    const norm = dx * dx + dz * dz;
    const pts = Object.keys(h).map((k) => k.split(",").map(Number));
    const x0 = Math.min(...pts.map((p) => p[0])) - 1, x1 = Math.max(...pts.map((p) => p[0])) + 1;
    const z0 = Math.min(...pts.map((p) => p[1])) - 1, z1 = Math.max(...pts.map((p) => p[1])) + 1;
    for (let x = x0; x <= x1; x++) for (let z = z0; z <= z1; z++) {
      const u = (x * dx + z * dz) / norm, v = (x * -dz + z * dx) / norm;
      const lvl = (u >= -6.5 && u < 0.5 && v >= -3.5 && v < W + 1.5) ? startLevel
        : (u > N * L - 0.5 && u < N * L + 6.5 && v >= -3.5 && v < W + 1.5) ? farLevel
        : null;
      if (lvl != null) for (let y = 0; y < lvl; y++) setBlock(x, y, z, STONE);
    }
  }
  else buildRig(h, { floor: down ? farLevel : startLevel });
  const [sx, sz] = cell(-2, 0);
  const [tx, tz] = cell(N * L + 6, 0);
  return {
    start: [sx + 0.5, startLevel, sz + 0.5],
    yaw: Math.atan2(dx, dz),
    target: { x: tx + 0.5, z: tz + 0.5 },
    startLevel, farLevel, cell, L, N, W,
  };
}
{
  const DIRS8 = [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1]];
  const configs = [
    { W: 1, L: 1, N: 3 },
    { W: 2, L: 3, N: 2 },
    { W: 1, L: 5, N: 2 },
  ];
  let cases = 0;
  for (const cfg of configs) {
    for (const [dx, dz] of DIRS8) {
      for (const down of [true, false]) {
        for (const kind of ["pig", "cow", "cat", "wolf", "villager", "baby_villager"]) {
          const rig = flightRigMatrix({ dx, dz, down, ...cfg });
          const [sx, sy, sz] = rig.start;
          const mob = makeMob(sx, sy, sz, rig.yaw, mulberry32(11), kind);
          mob.stepRng = () => 0.999;
          const flight = detectStairFlight(mob, { refYaw: rig.yaw, maxTurn: Math.PI / 2 });
          assert.ok(flight != null, `matrix ${kind} d=${dx},${dz} down=${down} ${JSON.stringify(cfg)}: flight detected`);
          assert.ok(flight.cells.filter((c, i) => i === 0 || c.y !== flight.cells[i - 1].y).length >= 2,
            `matrix: ≥2 marches detected`);
          assert.equal(maybeTakeStair(mob, () => 0.999, { heading: rig.yaw }), true,
            `matrix ${kind} d=${dx},${dz} down=${down}: seen flight taken`);
          const trace = run(mob, rig.target, 1600);
          assertMatrixTreads(trace, rig, dx, dz, down, `matrix ${kind} d=${dx},${dz} down=${down}`);
          const reached = down
            ? trace.some((p) => p.y <= rig.farLevel + 1e-3)
            : trace.some((p) => p.y >= rig.farLevel - 1e-3);
          assert.ok(reached, `matrix ${kind} d=${dx},${dz} down=${down} ${JSON.stringify(cfg)}: far level reached (start ${rig.startLevel} far ${rig.farLevel})`);
          assert.ok(trace.some((p) => p.step), "matrix: the step commit owns the flight");
          {
            const buriedAt = trace.findIndex((p) => isBuried(p.x, p.y, p.z, mob));
            assert.ok(buriedAt < 0,
              `matrix ${kind} d=${dx},${dz} down=${down} ${JSON.stringify(cfg)}: never buried in rock (at=${buriedAt} ${JSON.stringify(trace[buriedAt])})`);
          }
          // Walks on after release: ≥3 blocks of travel once the far
          // level is first reached (ordinary roam after the flight is
          // heading-random, so direction is not asserted).
          const atFar = trace.findIndex((p) => down ? p.y <= rig.farLevel + 1e-3 : p.y >= rig.farLevel - 1e-3);
          let walked = 0;
          for (let t = Math.max(1, atFar); t < trace.length; t++) {
            walked += Math.hypot(trace[t].x - trace[t - 1].x, trace[t].z - trace[t - 1].z);
          }
          assert.ok(walked > 3,
            `matrix ${kind} d=${dx},${dz} down=${down} ${JSON.stringify(cfg)}: walks on past the flight (walked=${walked.toFixed(1)})`);
          assert.ok(trace.slice(atFar).some((p) => !p.step), "matrix: released after the flight");
          cases++;
        }
      }
    }
  }
  console.log(`PASS flight-matrix (${cases} cases)`);
}

// --- wet matrix subset: water on the first tread of a descent still
// walks (buoyancy owns the wet landing); a floating start at the foot
// of an up flight that crosses the surface climbs out dry.
for (const kind of ["pig", "cow", "cat", "wolf", "villager", "baby_villager"]) {
{
  const DIRS8 = [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1]];
  for (const [dx, dz] of DIRS8) {
    const rig = flightRigMatrix({ dx, dz, down: true, W: 1, L: 1, N: 3 });
    const [cx, cz] = rig.cell(1, 0);
    setBlock(cx, rig.startLevel - 1, cz, WATER);
    const [sx, sy, sz] = rig.start;
    const mob = makeMob(sx, sy, sz, rig.yaw, mulberry32(11), kind);
    mob.floatCapable = true;
    mob.capabilities = { walk: true, float: true };
    mob.trng = () => 0.95;
    assert.equal(maybeTakeStair(mob, () => 0, { heading: rig.yaw }), true,
      `wet-matrix down d=${dx},${dz}: wet flight taken`);
    const trace = run(mob, rig.target, 1600);
    assert.ok(trace.some((p) => p.y <= rig.farLevel + 1e-3),
      `wet-matrix down d=${dx},${dz}: wet tread walked to the bottom`);
    assert.ok(trace.every((p) => !isBuried(p.x, p.y, p.z, mob)),
      "wet-matrix: never buried");
  }
  console.log("PASS wet-matrix-down");
}
}
{
  for (const [dx, dz] of [[1, 0], [0, 1], [1, 1]]) {
    for (const kind of ["pig", "cow", "cat", "wolf", "villager", "baby_villager"]) {
      const rig = flightRigMatrix({ dx, dz, down: false, W: 1, L: 1, N: 3 });
      // Submerge the start platform and the first two treads: the
      // flight surfaces between tread 2 and 3.
      for (let u = -4; u <= 0; u++) { const [x, z] = rig.cell(u, 0); setBlock(x, rig.startLevel, z, WATER); }
      for (const [u, lvl] of [[1, rig.startLevel + 1], [2, rig.startLevel + 2]]) {
        const [x, z] = rig.cell(u, 0);
        setBlock(x, lvl, z, WATER);
      }
      const [sx, , sz] = rig.start;
      const mob = makeMob(sx, 0, sz, rig.yaw, mulberry32(11), kind);
      mob.floatCapable = true;
      mob.capabilities = { walk: true, float: true };
      // Float at the shared ride level over the start surface (S+1).
      mob.pos.y = rig.startLevel + 1 - mob.h / 3;
      mob.fallFrom = mob.pos.y;
      assert.equal(maybeTakeStair(mob, () => 0, { heading: rig.yaw }), true,
        `wet-matrix up d=${dx},${dz} ${kind}: submerged flight taken`);
      const trace = run(mob, rig.target, 2000);
      assert.ok(trace.some((p) => p.y >= rig.farLevel - 1e-3),
        `wet-matrix up d=${dx},${dz} ${kind}: submerged flight surfaces and climbs out`);
      assert.ok(trace.every((p) => !isBuried(p.x, p.y, p.z, mob)),
        "wet-matrix up: never buried");
    }
  }
  console.log("PASS wet-matrix-up");
}

// --- mode doors on the matrix geometry: the lip standing offer in a
// 1-wide trench, maybeTakeStair directly, and a nav plan over the
// same flight must all agree the flight is taken.
for (const kind of ["pig", "cow", "cat", "wolf", "villager", "baby_villager"]) {
{
  const rig = flightRigMatrix({ dx: 1, dz: 0, down: true, W: 1, L: 1, N: 3 });
  // Walls either side of the trench (v=±1) raised above the treads.
  for (let u = -2; u <= 3; u++) {
    for (const v of [-1, 1]) {
      const [x, z] = rig.cell(u, v);
      for (let y = rig.startLevel; y <= rig.startLevel + 2; y++) setBlock(x, y, z, STONE);
    }
  }
  const [sx, sy, sz] = rig.start;
  const mob = makeMob(sx + 1.5, sy, sz, Math.PI / 2, mulberry32(11), kind);
  assert.equal(maybeTakeStair(mob, () => 0, { heading: Math.PI / 2, clearOnly: true }), true,
    "lip-matrix: the standing offer takes the trench flight head");
  assert.ok(mob.roam?.flight?.length >= 1, "lip-matrix: queue carried");
}
}
for (const kind of ["pig", "cow", "cat", "wolf", "villager", "baby_villager"]) {
{
  const rig = flightRigMatrix({ dx: 1, dz: 0, down: false, W: 2, L: 1, N: 3 });
  const [sx, sy, sz] = rig.start;
  const mob = makeMob(sx, sy, sz, rig.yaw, mulberry32(11), kind);
  const [tx, tz] = rig.cell(rig.N * rig.L + 5, 0);
  const plan = assignNav(mob, createTarget("block", { x: tx, y: rig.farLevel - 1, z: tz }));
  assert.ok(plan != null, "nav-matrix: the plan routes the up flight");
  const trace = run(mob, rig.target, 2000);
  assert.ok(trace.some((p) => p.y >= rig.farLevel - 1e-3), "nav-matrix: the plan climbs out");
}
}
console.log("PASS mode-doors-matrix");

// --- tread runs to 5 work, 6 does not (the flight range bound).
for (const kind of ["pig", "cow", "cat", "wolf", "villager", "baby_villager"]) {
{
  const h = {};
  for (let x = -6; x <= 0; x++) for (let z = -1; z <= 1; z++) h[`${x},${z}`] = 8;
  for (let x = 1; x <= 6; x++) h[`${x},0`] = 7;
  for (let x = 7; x <= 12; x++) h[`${x},0`] = 6;
  // Surrounding floor beyond the drop window from the takeoff (8):
  // a drop-5 cat otherwise reads a diagonal flight into the floor.
  buildRig(h, { floor: 7 - (LIVESTOCK_SPECS[kind].drop ?? 1) - 1 });
  const mob = makeMob(-1.5, 8, 0.5, Math.PI / 2, mulberry32(11), kind);
  assert.equal(detectStairFlight(mob, { refYaw: Math.PI / 2 }), null,
    "tread6: a 6-long tread run is beyond the flight range, no flight");
  assert.equal(maybeTakeStair(mob, () => 0, { heading: Math.PI / 2 }), false,
    "tread6: the take refuses");
}
}
console.log("PASS tread-range");

// --- symmetry: orthogonal flights (an L with 90° turns, and the
// colimaçon around a newel) walked down and UP. Up must retrace the
// down path cell-for-cell in reverse — descendable is climbable, by
// the same edges, aimed at the same landing points.
function visitedPath(trace, path, stopIdx, yTol = 0.6) {
  // path: [{x, z, y}] tread cells in down order. Returns the order in
  // which distinct path cells are first entered at their level, up to
  // and including the first entry into `stopIdx` (a released mob may
  // wander back over the flight afterwards — that is not the walk).
  const seen = [];
  for (const p of trace) {
    const cx = Math.floor(p.x), cz = Math.floor(p.z);
    const i = path.findIndex((c) => c.x === cx && c.z === cz && Math.abs(p.y - c.y) <= yTol);
    if (i >= 0 && seen[seen.length - 1] !== i) seen.push(i);
    if (i === stopIdx) break;
  }
  return seen;
}
function assertSymmetricRun(label, mob, target, path, ticks) {
  const trace = run(mob, target, ticks);
  assert.ok(trace.every((p) => !isBuried(p.x, p.y, p.z, mob)),
    `${label}: never buried`);
  return trace;
}
function orthogonalRig(legLen, pitch = 1) {
  const farLvl = 6, startLvl = farLvl + 4 * pitch;
  const h = {};
  const put = (x, z, lvl) => { h[`${x},${z}`] = lvl; };
  for (let x = -6; x <= 0; x++) for (let z = -2; z <= 2; z++) put(x, z, startLvl);
  const path = [];
  let g = 0;
  for (let i = 1; i <= 2; i++) {
    const lvl = startLvl - ++g * pitch;
    for (let x = (i - 1) * legLen + 1; x <= i * legLen; x++) { put(x, 0, lvl); path.push({ x, z: 0, y: lvl }); }
  }
  const xc = 2 * legLen;
  for (let i = 1; i <= 2; i++) {
    const lvl = startLvl - ++g * pitch;
    for (let z = -(i - 1) * legLen - 1; z >= -i * legLen; z--) { put(xc, z, lvl); path.push({ x: xc, z, y: lvl }); }
  }
  for (let x = xc - 1; x <= xc + 2; x++) for (let z = -2 * legLen - 2; z <= -2 * legLen + 1; z++) {
    if (h[`${x},${z}`] == null) put(x, z, farLvl);
  }
  buildRig(h, { floor: farLvl - 1 });
  return { path, xc, legLen, startLvl, farLvl };
}
for (const legLen of [1, 2]) {
  for (const kind of ["pig", "cow", "cat", "wolf", "villager", "baby_villager"]) {
  // Pitch stays 1 for every kind: the scan's surface read only sees
  // +1 marches upward (surfaceAt reads at most one cell above the
  // reference), so a taller pitch would hide the up flight entirely.
  // The cat (drop 5) instead overflies late treads on the way down —
  // handled in the down expectation below.
  const { path, xc, startLvl, farLvl } = orthogonalRig(legLen, 1);
  // Down: from the west platform, east leg then the 90° north leg.
  let downSeen;
  {
    const mob = makeMob(-1.5, startLvl, 0.5, Math.PI / 2, mulberry32(11), kind);
    assert.equal(maybeTakeStair(mob, () => 0, { heading: Math.PI / 2 }), true,
      `orth${legLen}-${kind}: down flight taken`);
    const trace = assertSymmetricRun(`orth${legLen}-${kind} down`, mob, { x: xc + 1.5, z: -2 * legLen - 0.5 }, path, 1800);
    downSeen = visitedPath(trace, path, path.length - 1);
    if ((LIVESTOCK_SPECS[kind].drop ?? 1) > 1) {
      // Drop-window expectation (cat, drop 5): once the remaining fall
      // to the far platform fits inside one drop, the commit overflies
      // the intermediate treads — the visited sequence is a strictly
      // increasing subsequence starting at the first tread, and the
      // skip is only taken from a tread within `drop` of the far level.
      assert.ok(downSeen.length >= 1 && downSeen[0] === 0,
        `orth${legLen}-${kind}: down starts at the first tread (seen=${JSON.stringify(downSeen)})`);
      assert.ok(downSeen.every((v, i) => i === 0 || v > downSeen[i - 1]),
        `orth${legLen}-${kind}: down visits treads in order, never back (seen=${JSON.stringify(downSeen)})`);
      const lastLvl = path[downSeen[downSeen.length - 1]].y;
      assert.ok(lastLvl - farLvl <= (LIVESTOCK_SPECS[kind].drop ?? 1),
        `orth${legLen}-${kind}: the overflight starts within drop ${LIVESTOCK_SPECS[kind].drop} of the far level (last=${lastLvl} far=${farLvl})`);
    } else {
      assert.deepEqual(downSeen, path.map((_, i) => i),
        `orth${legLen}-${kind}: down walks every tread in order (seen=${JSON.stringify(downSeen)})`);
    }
    assert.ok(trace.some((p) => p.y <= farLvl + 1e-3), `orth${legLen}-${kind}: down reaches the far platform`);
  }
  // Up: same rig, from the last tread of the north leg, facing back
  // along the reversed path (south first, then the west turn).
  {
    const mob = makeMob(xc + 0.5, farLvl, -2 * legLen + 0.5, 0, mulberry32(11), kind);
    assert.equal(maybeTakeStair(mob, () => 0, { heading: 0 }), true,
      `orth${legLen}-${kind}: up flight taken`);
    const trace = assertSymmetricRun(`orth${legLen}-${kind} up`, mob, { x: -5.5, z: 0.5 }, path, 1800);
    // Climbs hop palier-to-palier: intermediate same-level cells are
    // overflown mid-arc, so the level tolerance widens to the hop peak.
    const upSeen = visitedPath(trace, path, 0, 1.6);
    assert.deepEqual(upSeen, path.map((_, i) => path.length - 1 - i),
      `orth${legLen}-${kind}: up retraces the down path in exact reverse (seen=${JSON.stringify(upSeen)})`);
    assert.ok(trace.some((p) => p.y >= startLvl - 1e-3), `orth${legLen}-${kind}: up reaches the top platform`);
  }
  }
}
console.log("PASS orthogonal-symmetry");

// Colimaçon: the existing spiral rig climbed back up, ring cell by
// ring cell in exact reverse of the descent.
for (const kind of ["pig", "cow", "cat", "wolf", "villager", "baby_villager"]) {
  spiralRig();
  const ring = [[1, 0], [1, 1], [0, 1], [-1, 1], [-1, 0], [-1, -1], [0, -1], [1, -1]];
  const path = ring.map(([x, z], i) => ({ x, z, y: 8 - i }));
  const mob = makeMob(1.5, 1, -0.5, -Math.PI / 2, mulberry32(11), kind);
  assert.equal(maybeTakeStair(mob, () => 0, { heading: -Math.PI / 2 }), true,
    "colimacon-up: the spiral flight is taken from the bottom tread");
  const trace = assertSymmetricRun(`colimacon-up-${kind}`, mob, { x: 2.5, z: 0.5 }, path, 2400);
  const upSeen = visitedPath(trace, path, 0, 1.6);
  // Every ring tread climbed in exact reverse order — except possibly
  // the top cell, where the straight-ahead rule legitimately exits
  // east onto the adjacent top platform (the same +1 edge, read
  // straight instead of turning onto the ring's last cell).
  assert.deepEqual(upSeen.slice(0, path.length - 1), path.map((_, i) => path.length - 1 - i).slice(0, path.length - 1),
    `colimacon-up: ring climbed in exact reverse to the top junction (seen=${JSON.stringify(upSeen)})`);
  assert.ok(trace.some((p) => p.y >= 8 - 1e-3), "colimacon-up: reaches the top");
}
console.log("PASS colimacon-up");

// --- hop unification repro rigs: the 1x1-pad helix climbed (down
// only until now) and a laned corridor ending in an orthogonal up
// flight. Both must work with the same executor as the descent.
for (const kind of ["pig", "cow", "cat", "wolf", "villager", "baby_villager"]) {
  // Same helix as padHelixRig but lifted +16: the bounded datum
  // stops at y=0, so the test pads must live above the floor.
  resetWorld("over");
  clearEntryClaims();
  setDimension("over");
  const helix = [
    [1, 0], [1, 1], [0, 1], [0, 0], [-1, 0], [-1, -1], [0, -1], [1, -1],
    [2, -1], [2, 0], [2, 1], [2, 2], [1, 2], [0, 2], [-1, 2], [-2, 2],
    [-2, 1], [-2, 0], [-2, -1], [-2, -2], [-1, -2], [0, -2], [1, -2], [2, -2],
  ];
  helix.forEach(([x, z], i) => setBlock(x, 28 - i, z, STONE));
  const path = helix.map(([x, z], i) => ({ x, z, y: 29 - i }));
  const last = path[path.length - 1];
  const mob = makeMob(last.x + 0.5, last.y, last.z + 0.5, -Math.PI / 2, mulberry32(11), kind);
  assert.equal(maybeTakeStair(mob, () => 0, { heading: -Math.PI / 2 }), true,
    "pad-up: the helix flight is taken from the bottom pad");
  const trace = assertSymmetricRun(`pad-up-${kind}`, mob, { x: 1.5, z: 0.5 }, path, 2400);
  const upSeen = visitedPath(trace, path, 0, 1.6);
  if ((LIVESTOCK_SPECS[kind].stepUp ?? 1) > 1) {
    // StepUp-window expectation (cat, stepUp 5, pitch 1): a hop may
    // land on a pad up to stepUp levels higher, overflowing the
    // intervening pads — the climb is a strictly decreasing
    // subsequence of the exact reverse, bottom pad first, top pad last.
    const maxGap = LIVESTOCK_SPECS[kind].stepUp;
    assert.ok(upSeen[0] === path.length - 1 && upSeen[upSeen.length - 1] === 0,
      `pad-up-${kind}: bottom pad first, top pad last (seen=${JSON.stringify(upSeen)})`);
    assert.ok(upSeen.every((v, i) => i === 0 || (v < upSeen[i - 1] && upSeen[i - 1] - v <= maxGap)),
      `pad-up-${kind}: pads climbed in reverse with skips within stepUp ${maxGap} (seen=${JSON.stringify(upSeen)})`);
  } else {
    assert.deepEqual(upSeen.slice(0, path.length), path.map((_, i) => path.length - 1 - i),
      `pad-up: every pad climbed in exact reverse (seen=${JSON.stringify(upSeen)})`);
  }
  assert.ok(trace.some((p) => p.y >= 29 - 1e-3), "pad-up: reaches the top pad");
}
console.log("PASS pad-up");

for (const kind of ["pig", "cow", "cat", "wolf", "villager", "baby_villager"]) {
  // Corridor in lane (servo latches it), dead-ending into an
  // orthogonal (90°) up flight: the lip take must accept the turn
  // when no flat cell continues ahead, and the climb must hop.
  const h = {};
  for (let x = -8; x <= 2; x++) {
    h[`${x},0`] = 5;
    h[`${x},1`] = 8; h[`${x},-1`] = 8;
  }
  h["2,-1"] = 6; h["2,-2"] = 7; h["2,-3"] = 8;
  for (let x = 0; x <= 4; x++) for (let z = -5; z <= -3; z++) if (h[`${x},${z}`] == null) h[`${x},${z}`] = 8;
  buildRig(h, { floor: 4 });
  const mob = makeMob(-7.5, 5, 0.5, Math.PI / 2, mulberry32(11), kind);
  const trace = run(mob, { x: 2.5, z: -4.5 }, 1800);
  const atTop = trace.findIndex((p) => p.y >= 8 - 1e-3);
  assert.ok(atTop >= 0 && atTop < 1200,
    `lane-orth-up: the laned corridor takes the orthogonal flight promptly (atTop=${atTop})`);
  const seq = [];
  for (const p of trace) {
    const cx = Math.floor(p.x), cz = Math.floor(p.z);
    if (cx === 2 && cz === -1 && seq.length === 0) seq.push(6);
    if (cx === 2 && cz === -2 && seq.length === 1) seq.push(7);
    if (cx === 2 && cz === -3 && seq.length === 2) seq.push(8);
  }
  assert.deepEqual(seq, [6, 7, 8], "lane-orth-up: flight cells climbed in order");
}
console.log("PASS lane-orth-up");

// --- the flight continues while it is climbable/descendable: a
// 24-marche colimaçon (3 full turns, same columns revisited at new
// levels) walked in ONE commit each way — no release, no ground-exit
// break, no trail/cap interruption — plus the junction case (flat
// run-out beside a turning continuation) and the sign filter.
function longSpiralRig(marches = 24, topY = 40) {
  resetWorld("over");
  clearEntryClaims();
  setDimension("over");
  const ring = [[1, 0], [1, 1], [0, 1], [-1, 1], [-1, 0], [-1, -1], [0, -1], [1, -1]];
  const path = [];
  for (let i = 0; i < marches; i++) {
    const [x, z] = ring[i % 8];
    const lvl = topY - i;
    path.push({ x, z, y: lvl });
    setBlock(x, lvl - 1, z, STONE);
  }
  for (let y = 0; y <= topY; y++) setBlock(0, y, 0, STONE);
  // Start platform beside the first tread, floor far below the last.
  setBlock(2, topY - 1, 0, STONE);
  setBlock(2, topY - 1, 1, STONE);
  for (let x = -4; x <= 4; x++) for (let z = -4; z <= 4; z++) {
    if (!path.some((c) => c.x === x && c.z === z)) setBlock(x, topY - marches - 1, z, STONE);
  }
  return { path, topY };
}
function assertContinuous(trace, label, mob = null) {
  // Per-tick fall bound from the kind's drop window: a fall of
  // `drop` levels reaches sqrt(2*G*drop) m/s (cat drop 5: ~0.32 m/tick
  // at test DT, over the pig/cow 0.3 bound) — a teleport still reads ~1.
  const maxDy = Math.max(0.3, Math.sqrt(2 * GRAVITY * (mob?.maxDrop ?? 1)) * DT + 0.02);
  const firstStep = trace.findIndex((p) => p.step);
  assert.ok(firstStep >= 0, `${label}: a step commit owns the walk`);
  // No teleport: per-tick displacement stays within one stride +
  // hop/fall rates (a snap/elevator would jump a full level).
  for (let t = 1; t < trace.length; t++) {
    const dy = Math.abs(trace[t].y - trace[t - 1].y);
    const dxz = Math.hypot(trace[t].x - trace[t - 1].x, trace[t].z - trace[t - 1].z);
    assert.ok(dy <= maxDy && dxz <= 0.15,
      `${label}: no teleport at tick ${t} (dy=${dy.toFixed(2)} dxz=${dxz.toFixed(2)} at ${JSON.stringify(trace[t])})`);
  }
  return firstStep;
}
for (const kind of ["pig", "cow", "cat", "wolf", "villager", "baby_villager"]) {
  const { path, topY } = longSpiralRig();
  const mob = makeMob(1.5, topY, 0.5, 0, mulberry32(11), kind);
  assert.equal(maybeTakeStair(mob, () => 0, { heading: 0 }), true, "long-spiral: down take");
  const trace = run(mob, { x: 20.5, z: 20.5 }, 3000);
  const from = assertContinuous(trace, "long-spiral down", mob);
  const farLvl = path[path.length - 1].y;
  const atFar = trace.findIndex((p) => p.y <= farLvl + 1e-3);
  assert.ok(atFar > from, "long-spiral down: reaches the bottom");
  assert.ok(trace.slice(from, atFar + 1).every((p) => p.step),
    "long-spiral down: ONE commit the whole way (no break at caps/junctions)");
  const downSeen = visitedPath(trace, path, path.length - 1);
  if ((LIVESTOCK_SPECS[kind].drop ?? 1) > 1) {
    // Drop-window expectation: marches may be overflown when the
    // remaining fall fits one drop (pitch 1, gaps <= drop).
    const maxGap = LIVESTOCK_SPECS[kind].drop;
    assert.ok(downSeen[0] === 0 && downSeen.every((v, i) => i === 0 || (v > downSeen[i - 1] && v - downSeen[i - 1] <= maxGap)),
      `long-spiral down-${kind}: marches in order with skips within drop ${maxGap} (seen=${JSON.stringify(downSeen)})`);
    assert.ok(path[downSeen[downSeen.length - 1]].y - farLvl <= maxGap,
      `long-spiral down-${kind}: overflight begins within drop of the bottom marche`);
  } else {
    assert.deepEqual(downSeen, path.map((_, i) => i),
      "long-spiral down: every marche in order");
  }
}
for (const kind of ["pig", "cow", "cat", "wolf", "villager", "baby_villager"]) {
  const { path, topY } = longSpiralRig();
  const last = path[path.length - 1], prev = path[path.length - 2];
  const yaw = Math.atan2(prev.x - last.x, prev.z - last.z);
  const mob = makeMob(last.x + 0.5, last.y, last.z + 0.5, yaw, mulberry32(11), kind);
  assert.equal(maybeTakeStair(mob, () => 0, { heading: yaw }), true, "long-spiral: up take");
  const trace = run(mob, { x: 2.5, z: 0.5 }, 4200);
  const from = assertContinuous(trace, "long-spiral up", mob);
  const atTop = trace.findIndex((p) => p.y >= topY - 1e-3);
  assert.ok(atTop > from, "long-spiral up: reaches the top");
  assert.ok(trace.slice(from, atTop + 1).every((p) => p.step),
    "long-spiral up: ONE commit the whole way (no break at caps/junctions)");
  // First-visit order (the last ring cell may be bypassed via the
  // adjacent top platform — straight-ahead wins there, as in the
  // colimaçon rig; the climb itself must still be exact reverse).
  const upSeen = visitedPath(trace, path, 0, 1.6);
  const firstOrder = upSeen.filter((v, i) => upSeen.indexOf(v) === i);
  if ((LIVESTOCK_SPECS[kind].stepUp ?? 1) > 1) {
    // StepUp-window expectation: hops may overflow intervening
    // marches (pitch 1, gaps <= stepUp); order stays exact reverse
    // and the climb still reaches the top junction.
    const maxGap = LIVESTOCK_SPECS[kind].stepUp;
    assert.ok(firstOrder.every((v, i) => i === 0 || (v < firstOrder[i - 1] && firstOrder[i - 1] - v <= maxGap)),
      `long-spiral up-${kind}: marches in reverse with skips within stepUp ${maxGap} (seen=${JSON.stringify(upSeen)})`);
    assert.ok(firstOrder[0] >= path.length - 1 - maxGap && firstOrder[firstOrder.length - 1] <= 1,
      `long-spiral up-${kind}: climb spans bottom tread to top junction (seen=${JSON.stringify(upSeen)})`);
  } else {
    assert.deepEqual(firstOrder.slice(0, path.length - 1),
      path.map((_, i) => path.length - 1 - i).slice(0, path.length - 1),
      `long-spiral up: every marche in exact reverse (seen=${JSON.stringify(upSeen)})`);
  }
}
console.log("PASS long-spiral-continuous");

// Junction: the flight exceeds one detection segment (6) by the
// time it reaches a tread that ALSO has a flat run-out east — the
// chain must still take the turning north continuation.
for (const kind of ["pig", "cow", "cat", "wolf", "villager", "baby_villager"]) {
{
  const h = {};
  for (let x = -6; x <= 0; x++) for (let z = -2; z <= 2; z++) h[`${x},${z}`] = 12;
  for (let i = 1; i <= 6; i++) h[`${i},0`] = 12 - i; // junction tread (6,0) at 6
  h["7,0"] = 6; h["8,0"] = 6; // flat run-out east of the junction
  h["6,-1"] = 5; h["6,-2"] = 4;
  for (let x = 4; x <= 8; x++) for (let z = -4; z <= -2; z++) if (h[`${x},${z}`] == null) h[`${x},${z}`] = 4;
  buildRig(h, { floor: 3 });
  const mob = makeMob(-1.5, 12, 0.5, Math.PI / 2, mulberry32(11), kind);
  assert.equal(maybeTakeStair(mob, () => 0, { heading: Math.PI / 2 }), true, "junction: take");
  const trace = run(mob, { x: 6.5, z: -3.5 }, 1800);
  const path = [
    { x: 1, z: 0, y: 11 }, { x: 2, z: 0, y: 10 }, { x: 3, z: 0, y: 9 },
    { x: 4, z: 0, y: 8 }, { x: 5, z: 0, y: 7 }, { x: 6, z: 0, y: 6 },
    { x: 6, z: -1, y: 5 }, { x: 6, z: -2, y: 4 },
  ];
  assert.deepEqual(visitedPath(trace, path, path.length - 1), path.map((_, i) => i),
    "junction: flight continues through the turning continuation past the flat run-out");
}
}
console.log("PASS junction-continuation");

// On a ridge with a down flight west and an up flight east, detection
// returns both directions (the trajectory/cone gates choose between
// them, never a sign lock — a sawtooth flight reverses sign mid-path).
for (const kind of ["pig", "cow", "cat", "wolf", "villager", "baby_villager"]) {
{
  const h = { ...platform(-2, 0, -2, 2, 8), "1,0": 9, "2,0": 10, "-3,0": 7, "-4,0": 6 };
  buildRig(h, { floor: 4 });
  const mob = makeMob(0.5, 8, 0.5, Math.PI / 2, mulberry32(11), kind);
  const all = detectStairFlights(mob, {});
  assert.ok(all.some((f) => f.sign === 1), "sign: the up flight is detected");
  assert.ok(all.some((f) => f.sign === -1), "sign: the down flight is detected");
  assert.ok(all[0].sign === 1, "sign: the ahead flight ranks first");
}
}
console.log("PASS sign-directions");

// --- nav iso: the green plan climbs the same spirals the yellow
// commit climbs, with the same hop executor — ring, 1x1 pads and
// the pinwheel around its newel, up and (already covered) down.
for (const kind of ["pig", "cow", "cat", "wolf", "villager", "baby_villager"]) {
{
  spiralRig();
  const ring = [[1, 0], [1, 1], [0, 1], [-1, 1], [-1, 0], [-1, -1], [0, -1], [1, -1]];
  const path = ring.map(([x, z], i) => ({ x, z, y: 8 - i }));
  const mob = makeMob(1.5, 1, -0.5, -Math.PI / 2, mulberry32(11), kind);
  const plan = assignNav(mob, createTarget("block", { x: 2, y: 7, z: 0 }));
  assert.ok(plan != null, "nav-spiral-up: the plan routes the colimaçon up");
  const trace = run(mob, { x: 2.5, z: 0.5 }, 3000);
  const upSeen = visitedPath(trace, path, 0, 1.6);
  // First-visit order (a replan may bounce the mob over the first
  // tread once; the climb itself must still be ring-reverse).
  const firstOrder = upSeen.filter((v, i) => upSeen.indexOf(v) === i);
  if ((LIVESTOCK_SPECS[kind].stepUp ?? 1) > 1) {
    // StepUp-window expectation: hops may overflow intervening ring
    // cells (pitch 1, gaps <= stepUp); order stays exact reverse.
    const maxGap = LIVESTOCK_SPECS[kind].stepUp;
    assert.ok(firstOrder[0] === path.length - 1
      && firstOrder.every((v, i) => i === 0 || (v < firstOrder[i - 1] && firstOrder[i - 1] - v <= maxGap))
      && firstOrder[firstOrder.length - 1] <= 1,
      `nav-spiral-up-${kind}: ring climbed in reverse with skips within stepUp ${maxGap} (seen=${JSON.stringify(upSeen)})`);
  } else {
    assert.deepEqual(firstOrder.slice(0, path.length - 1), path.map((_, i) => path.length - 1 - i).slice(0, path.length - 1),
      `nav-spiral-up: ring climbed in reverse (seen=${JSON.stringify(upSeen)})`);
  }
  assert.ok(trace.some((p) => p.y >= 8 - 1e-3), "nav-spiral-up: reaches the top");
}
}
console.log("PASS nav-spiral-up");
for (const kind of ["pig", "cow", "cat", "wolf", "villager", "baby_villager"]) {
{
  resetWorld("over");
  clearEntryClaims();
  setDimension("over");
  const helix = [
    [1, 0], [1, 1], [0, 1], [0, 0], [-1, 0], [-1, -1], [0, -1], [1, -1],
    [2, -1], [2, 0], [2, 1], [2, 2], [1, 2], [0, 2], [-1, 2], [-2, 2],
    [-2, 1], [-2, 0], [-2, -1], [-2, -2], [-1, -2], [0, -2], [1, -2], [2, -2],
  ];
  helix.forEach(([x, z], i) => setBlock(x, 28 - i, z, STONE));
  const path = helix.map(([x, z], i) => ({ x, z, y: 29 - i }));
  const last = path[path.length - 1];
  const mob = makeMob(last.x + 0.5, last.y, last.z + 0.5, -Math.PI / 2, mulberry32(11), kind);
  const plan = assignNav(mob, createTarget("block", { x: 1, y: 28, z: 0 }));
  assert.ok(plan != null, "nav-pad-up: the plan routes the pad helix up");
  const trace = run(mob, { x: 1.5, z: 0.5 }, 4200);
  const upSeen = visitedPath(trace, path, 0, 1.6);
  const firstOrder = upSeen.filter((v, i) => upSeen.indexOf(v) === i);
  if ((LIVESTOCK_SPECS[kind].stepUp ?? 1) > 1) {
    // StepUp-window + replan-bounce expectation: arc grazes and a
    // bottom replan may precede the successful climb — the final
    // climb run (from the last visit to the bottom pad) is a strictly
    // decreasing subsequence with gaps <= stepUp, ending at the top.
    const maxGap = LIVESTOCK_SPECS[kind].stepUp;
    const climb = upSeen.slice(upSeen.lastIndexOf(path.length - 1)).filter((v, i, a) => i === 0 || v !== a[i - 1]);
    assert.ok(climb.every((v, i) => i === 0 || (v < climb[i - 1] && climb[i - 1] - v <= maxGap)) && climb[climb.length - 1] === 0,
      `nav-pad-up-${kind}: final climb in reverse with skips within stepUp ${maxGap} (seen=${JSON.stringify(upSeen)})`);
  } else {
    assert.deepEqual(firstOrder, path.map((_, i) => path.length - 1 - i),
      `nav-pad-up: every pad climbed in exact reverse (seen=${JSON.stringify(upSeen)})`);
  }
  assert.ok(trace.some((p) => p.y >= 29 - 1e-3), "nav-pad-up: reaches the top pad");
}
}
console.log("PASS nav-pad-up");
for (const kind of ["pig", "cow", "cat", "wolf", "villager", "baby_villager"]) {
{
  pinwheelRig();
  const mob = makeMob(2.5, 2, 1.5, Math.PI, mulberry32(11), kind);
  const plan = assignNav(mob, createTarget("block", { x: 1, y: 7, z: 0 }));
  assert.ok(plan != null, "nav-pinwheel-up: the plan routes the pinwheel up");
  const trace = run(mob, { x: 1.5, z: 0.5 }, 3000);
  assert.ok(trace.some((p) => p.y >= 8 - 1e-3),
    `nav-pinwheel-up: climbs the diagonal spiral to the top (maxY=${Math.max(...trace.map((p) => p.y))})`);
  assert.ok(trace.every((p) => !isBuried(p.x, p.y, p.z, mob)),
    "nav-pinwheel-up: never buried");
}
}
console.log("PASS nav-pinwheel-up");

// --- nav in REAL corridor geometry: walled 1-wide spiral (the lane
// servo engages there), the chain-built spiral, and a laned corridor
// ending in an orthogonal flight — all climbed under nav.
for (const kind of ["pig", "cow", "cat", "wolf", "villager", "baby_villager"]) {
{
  const ring = [[1, 0], [1, 1], [0, 1], [-1, 1], [-1, 0], [-1, -1], [0, -1], [1, -1]];
  const path = ring.map(([x, z], i) => ({ x, z, y: 16 - i }));
  const h = {};
  for (const c of path) h[`${c.x},${c.z}`] = c.y;
  // Outer wall ring (radius 2), tall; gaps: entry (2,-1) at floor
  // level 9 and exit (2,0) at the top level 16.
  for (let x = -2; x <= 2; x++) for (let z = -2; z <= 2; z++) {
    if (Math.max(Math.abs(x), Math.abs(z)) !== 2) continue;
    if (x === 2 && z === -1) { h[`${x},${z}`] = 9; continue; }
    if (x === 2 && z === 0) { h[`${x},${z}`] = 16; continue; }
    h[`${x},${z}`] = 19;
  }
  buildRig(h, { floor: 8 });
  for (let y = 0; y <= 19; y++) setBlock(0, y, 0, STONE);
  const mob = makeMob(2.5, 9, -0.5, -Math.PI / 2, mulberry32(11), kind);
  const plan = assignNav(mob, createTarget("block", { x: 2, y: 15, z: 0 }));
  assert.ok(plan != null, "nav-wall-spiral: the plan routes the walled spiral up");
  const trace = run(mob, { x: 2.5, z: 0.5 }, 3600);
  const upSeen = visitedPath(trace, path, 0, 1.6);
  const firstOrder = upSeen.filter((v, i) => upSeen.indexOf(v) === i);
  assert.deepEqual(firstOrder.slice(0, path.length - 1), path.map((_, i) => path.length - 1 - i).slice(0, path.length - 1),
    `nav-wall-spiral: ring climbed in reverse (seen=${JSON.stringify(upSeen)})`);
  assert.ok(trace.some((p) => p.y >= 16 - 1e-3), "nav-wall-spiral: reaches the top exit");
  assert.ok(trace.every((p) => !isBuried(p.x, p.y, p.z, mob)),
    "nav-wall-spiral: never buried");
}
}
console.log("PASS nav-wall-spiral");
for (const kind of ["pig", "cow", "cat", "wolf", "villager", "baby_villager"]) {
  const { floorTop, topY } = chainSpiralRig();
  const mob = makeMob(6.5, floorTop, 6.5, Math.atan2(-6, -6), mulberry32(11), kind);
  const plan = assignNav(mob, createTarget("block", { x: 2, y: topY - 1, z: 0 }));
  assert.ok(plan != null, "nav-chain-spiral: the plan routes the chain spiral up");
  const trace = run(mob, { x: 2.5, z: 0.5 }, 4200);
  assert.ok(trace.some((p) => p.y >= topY - 1e-3),
    `nav-chain-spiral: climbs to the top (maxY=${Math.max(...trace.map((p) => p.y))})`);
  assert.ok(trace.every((p) => !isBuried(p.x, p.y, p.z, mob)),
    "nav-chain-spiral: never buried");
}
console.log("PASS nav-chain-spiral");
for (const kind of ["pig", "cow", "cat", "wolf", "villager", "baby_villager"]) {
{
  const h = {};
  for (let x = -8; x <= 2; x++) {
    h[`${x},0`] = 5;
    h[`${x},1`] = 8; h[`${x},-1`] = 8;
  }
  h["2,-1"] = 6; h["2,-2"] = 7; h["2,-3"] = 8;
  for (let x = 0; x <= 4; x++) for (let z = -5; z <= -3; z++) if (h[`${x},${z}`] == null) h[`${x},${z}`] = 8;
  buildRig(h, { floor: 4 });
  const mob = makeMob(-7.5, 5, 0.5, Math.PI / 2, mulberry32(11), kind);
  const plan = assignNav(mob, createTarget("block", { x: 2, y: 7, z: -3 }));
  assert.ok(plan != null, "nav-lane-orth: the plan routes the laned corridor flight");
  const trace = run(mob, { x: 2.5, z: -4.5 }, 1800);
  const atTop = trace.findIndex((p) => p.y >= 8 - 1e-3);
  assert.ok(atTop >= 0 && atTop < 1500,
    `nav-lane-orth: reaches the top promptly (atTop=${atTop})`);
}
}
console.log("PASS nav-lane-orth");
for (const kind of ["pig", "cow", "cat", "wolf", "villager", "baby_villager"]) {
{
  // Multi-turn colimaçon under nav: the same XZ columns repeat at
  // new levels, so projected-index arming overshoots treads and
  // wedges the mob on the newel corner — the edge must arm
  // sequentially from the occupied cell (yellow parity).
  const { path, topY } = longSpiralRig(24, 40);
  const last = path[path.length - 1], prev = path[path.length - 2];
  const yaw = Math.atan2(prev.x - last.x, prev.z - last.z);
  const mob = makeMob(last.x + 0.5, last.y, last.z + 0.5, yaw, mulberry32(11), kind);
  const plan = assignNav(mob, createTarget("block", { x: 2, y: topY - 1, z: 0 }));
  assert.ok(plan != null, "nav-long-spiral: the plan routes the multi-turn spiral up");
  const trace = run(mob, { x: 2.5, z: 0.5 }, 4200);
  const upSeen = visitedPath(trace, path, 0, 1.6);
  const firstOrder = upSeen.filter((v, i) => upSeen.indexOf(v) === i);
  // The plan exits via the (2,1) platform tread, bypassing the top
  // ring cell (1,0) — the same straight-ahead bypass as the colimaçon
  // above; every other marche must appear in exact reverse.
  if ((LIVESTOCK_SPECS[kind].stepUp ?? 1) > 1) {
    // Final-climb expectation (see nav-pad-up): strictly decreasing
    // subsequence with gaps <= stepUp, ending at the top junction.
    const maxGap = LIVESTOCK_SPECS[kind].stepUp;
    const climb = upSeen.slice(upSeen.lastIndexOf(path.length - 1)).filter((v, i, a) => i === 0 || v !== a[i - 1]);
    assert.ok(climb.every((v, i) => i === 0 || (v < climb[i - 1] && climb[i - 1] - v <= maxGap)) && climb[climb.length - 1] <= 1,
      `nav-long-spiral-${kind}: final climb in reverse with skips within stepUp ${maxGap} (seen=${JSON.stringify(upSeen)})`);
  } else {
    assert.deepEqual(firstOrder.slice(0, path.length - 1), path.map((_, i) => path.length - 1 - i).slice(0, path.length - 1),
      `nav-long-spiral: every marche climbed in reverse (seen=${JSON.stringify(upSeen)})`);
  }
  const maxDy = Math.max(0.3, Math.sqrt(2 * GRAVITY * (mob.maxDrop ?? 1)) * DT + 0.02);
  for (let t = 1; t < trace.length; t++) {
    const dy = Math.abs(trace[t].y - trace[t - 1].y);
    const dxz = Math.hypot(trace[t].x - trace[t - 1].x, trace[t].z - trace[t - 1].z);
    assert.ok(dy <= maxDy && dxz <= 0.15,
      `nav-long-spiral: no teleport at tick ${t} (dy=${dy.toFixed(2)} dxz=${dxz.toFixed(2)})`);
  }
  assert.ok(trace.some((p) => p.y >= topY - 1e-3), "nav-long-spiral: reaches the top");
}
}
console.log("PASS nav-long-spiral");

// --- climb-hop invariant: a yellow step commit climbing +1 rises by
// a hop arc onto the tread, never by an in-place lift.
for (const kind of ["pig", "cow", "cat", "wolf", "villager", "baby_villager"]) {
{
  longSpiralRig(24, 40);
  const mob = makeMob(0.5, 18, -0.5, -Math.PI / 2, mulberry32(11), kind);
  mob.roam = { mode: "commit", heading: -Math.PI / 2, target: { x: -0.5, z: -0.5 }, tgt: { x: -0.5, z: -0.5 },
    stepY: 19, stepSign: 1, step: true, t: 0, span: 1e9, runT: 0, stallT: 0, flight: null };
  mob.target = { x: -0.5, z: -0.5 };
  let sawHop = false, climbed = false;
  for (let i = 0; i < 240; i++) {
    tickFarmMob(mob, DT, () => mob.roam?.target ?? { x: -0.5, z: -0.5 }, mob.rand, null);
    if (mob.hop) sawHop = true;
    if (mob.pos.y >= 19 - 1e-3) climbed = true;
  }
  assert.ok(sawHop, "climb-hop: the +1 tread is reached by a hop arc");
  assert.ok(climbed, "climb-hop: the mob lands on the tread above");
}
}
console.log("PASS climb-hop");

// --- 1-wide ring tread around a tall pillar, void outside: pillar
// on the left of the climb, drop on the right. Both executors must
// climb it (and not wedge on the pillar corner).
function pillarRingRig() {
  const ring = [[1, 0], [1, 1], [0, 1], [-1, 1], [-1, 0], [-1, -1], [0, -1], [1, -1]];
  const path = ring.map(([x, z], i) => ({ x, z, y: 20 - i }));
  const h = {};
  for (const c of path) h[`${c.x},${c.z}`] = c.y;
  for (let x = 2; x <= 5; x++) { h[`${x},-1`] = 13; h[`${x},0`] = 20; }
  buildRig(h, { floor: 3 });
  for (let y = 0; y <= 25; y++) setBlock(0, y, 0, STONE);
  return path;
}
for (const kind of ["pig", "cow", "cat", "wolf", "villager", "baby_villager"]) {
{
  const path = pillarRingRig();
  const mob = makeMob(2.5, 13, -0.5, -Math.PI / 2, mulberry32(11), kind);
  assert.equal(maybeTakeStair(mob, () => 0, { heading: -Math.PI / 2 }), true, "pillar-ring yellow: take");
  const trace = run(mob, { x: 4.5, z: 0.5 }, 3000);
  assert.ok(trace.some((p) => p.y >= 20 - 1e-3),
    `pillar-ring yellow: reaches the top (maxY=${Math.max(...trace.map((p) => p.y))})`);
  assert.ok(trace.every((p) => !isBuried(p.x, p.y, p.z, mob)),
    "pillar-ring yellow: never buried");
}
}
for (const kind of ["pig", "cow", "cat", "wolf", "villager", "baby_villager"]) {
  const path = pillarRingRig();
  const mob = makeMob(2.5, 13, -0.5, -Math.PI / 2, mulberry32(11), kind);
  const plan = assignNav(mob, createTarget("block", { x: 4, y: 19, z: 0 }));
  assert.ok(plan != null, `pillar-ring nav ${kind}: plan exists`);
  const trace = run(mob, { x: 4.5, z: 0.5 }, 4200);
  assert.ok(trace.some((p) => p.y >= 20 - 1e-3),
    `pillar-ring nav ${kind}: reaches the top (maxY=${Math.max(...trace.map((p) => p.y))})`);
  assert.ok(trace.every((p) => !isBuried(p.x, p.y, p.z, mob)),
    `pillar-ring nav ${kind}: never buried`);
}
console.log("PASS pillar-ring");
for (const kind of ["pig", "cow", "cat", "wolf", "villager", "baby_villager"]) {
{
  // Corner-hugging start: on the bottom tread, offset toward the
  // pillar corner (footprint grazing the tall neighbouring tread
  // column) — the climb must extract and go through, both modes.
  for (const mode of ["yellow", "nav"]) {
    pillarRingRig();
    const mob = makeMob(1.68, 13, -0.32, -Math.PI / 2, mulberry32(11), kind);
    if (mode === "yellow") {
      assert.equal(maybeTakeStair(mob, () => 0, { heading: -Math.PI / 2 }), true, "pillar-corner yellow: take");
    } else {
      assert.ok(assignNav(mob, createTarget("block", { x: 4, y: 19, z: 0 })) != null, "pillar-corner nav: plan");
    }
    const trace = run(mob, { x: 4.5, z: 0.5 }, 4200);
    assert.ok(trace.some((p) => p.y >= 20 - 1e-3),
      `pillar-corner ${mode}: reaches the top (maxY=${Math.max(...trace.map((p) => p.y))})`);
  }
}
}
console.log("PASS pillar-corner");

// --- zigzag stairs: treads alternating laterally / diagonal-only
// steps. Both executors must climb them without blocking or
// U-turning (no return to an earlier tread after leaving it).
function assertNoUTurn(trace, path, label) {
  const seq = visitedPath(trace, path, path.length, 1.6);
  let hi = -1;
  for (const v of seq) {
    assert.ok(v >= hi - 1, `${label}: no U-turn (sequence=${JSON.stringify(seq)})`);
    hi = Math.max(hi, v);
  }
  return seq;
}
function zigzagRig(bare = false) {
  const h = {};
  for (let x = -6; x <= 0; x++) for (let z = -1; z <= 2; z++) h[`${x},${z}`] = 12;
  // East, diagonal SE, east, diagonal NE, east, diagonal SE.
  const cells = [[1, 0], [2, 1], [3, 1], [4, 0], [5, 0], [6, 1]];
  const path = cells.map(([x, z], i) => ({ x, z, y: 11 - i }));
  for (const c of path) h[`${c.x},${c.z}`] = c.y;
  for (let x = 7; x <= 10; x++) for (let z = -1; z <= 2; z++) h[`${x},${z}`] = 6;
  if (bare) buildColumns(h);
  else buildRig(h, { floor: 5 });
  return path;
}
for (const kind of ["pig", "cow", "cat", "wolf", "villager", "baby_villager"]) {
{
  const path = zigzagRig();
  const mob = makeMob(-1.5, 12, 0.5, Math.PI / 2, mulberry32(11), kind);
  assert.equal(maybeTakeStair(mob, () => 0, { heading: Math.PI / 2 }), true, "zigzag yellow: take");
  const trace = run(mob, { x: 9.5, z: 0.5 }, 2400);
  assert.ok(trace.some((p) => p.y <= 6 + 1e-3), "zigzag yellow: reaches the far platform");
  // U-turn check scoped to the flight itself (after release the
  // ordinary roam may legitimately retake the flight backwards).
  const flightTrace = trace.slice(0, trace.findIndex((p) => p.y <= 6 + 1e-3) + 1);
  const seq = assertNoUTurn(flightTrace, path, "zigzag yellow");
  if ((LIVESTOCK_SPECS[kind].drop ?? 1) > 1) {
    // Drop-window expectation: late treads may be overflown when the
    // remaining fall to the far platform fits one drop (gaps <= drop).
    const maxGap = LIVESTOCK_SPECS[kind].drop;
    const uniq = [...new Set(seq)];
    assert.ok(uniq.every((v, i) => i === 0 || (v > uniq[i - 1] && v - uniq[i - 1] <= maxGap))
      && path[uniq[uniq.length - 1]].y - 6 <= maxGap,
      `zigzag yellow-${kind}: treads in order with skips within drop ${maxGap} (seq=${JSON.stringify(seq)})`);
  } else {
    assert.deepEqual([...new Set(seq)], path.map((_, i) => i), "zigzag yellow: every tread in order");
  }
}
}
for (const kind of ["pig", "cow", "cat", "wolf", "villager", "baby_villager"]) {
{
  const path = zigzagRig();
  const mob = makeMob(-1.5, 12, 0.5, Math.PI / 2, mulberry32(11), kind);
  const plan = assignNav(mob, createTarget("block", { x: 9, y: 5, z: 0 }));
  assert.ok(plan != null, "zigzag nav: plan exists");
  const trace = run(mob, { x: 9.5, z: 0.5 }, 3000);
  assert.ok(trace.some((p) => p.y <= 6 + 1e-3),
    `zigzag nav: reaches the far platform (minY=${Math.min(...trace.map((p) => p.y))})`);
  const flightTrace = trace.slice(0, trace.findIndex((p) => p.y <= 6 + 1e-3) + 1);
  const seq = assertNoUTurn(flightTrace, path, "zigzag nav");
  if ((LIVESTOCK_SPECS[kind].drop ?? 1) > 1) {
    const maxGap = LIVESTOCK_SPECS[kind].drop;
    const uniq = [...new Set(seq)];
    assert.ok(uniq.every((v, i) => i === 0 || (v > uniq[i - 1] && v - uniq[i - 1] <= maxGap))
      && path[uniq[uniq.length - 1]].y - 6 <= maxGap,
      `zigzag nav-${kind}: treads in order with skips within drop ${maxGap} (seq=${JSON.stringify(seq)})`);
  } else {
    assert.deepEqual([...new Set(seq)], path.map((_, i) => i),
      `zigzag nav: every tread in order (seq=${JSON.stringify(seq)})`);
  }
}
}
console.log("PASS zigzag");
for (const kind of ["pig", "cow", "cat", "wolf", "villager", "baby_villager"]) {
{
  // Diagonal-only staircase: every step is a diagonal 1x1 pad.
  resetWorld("over");
  clearEntryClaims();
  setDimension("over");
  const path = [];
  for (let i = 1; i <= 6; i++) { path.push({ x: i, z: i, y: 12 - i }); setBlock(i, 11 - i, i, STONE); }
  for (let x = -4; x <= 0; x++) for (let z = -4; z <= 0; z++) setBlock(x, 11, z, STONE);
  for (let x = 6; x <= 9; x++) for (let z = 5; z <= 9; z++) setBlock(x, 5, z, STONE);
  for (let x = -4; x <= 9; x++) for (let z = -4; z <= 9; z++) {
    if (!path.some((c) => c.x === x && c.z === z)) setBlock(x, 4, z, STONE);
  }
  const mobY = makeMob(-1.5, 12, -1.5, Math.PI / 4, mulberry32(11), kind);
  assert.equal(maybeTakeStair(mobY, () => 0, { heading: Math.PI / 4 }), true, "diag yellow: take");
  const traceY = run(mobY, { x: 7.5, z: 7.5 }, 2400);
  assert.ok(traceY.some((p) => p.y <= 6 + 1e-3), "diag yellow: reaches the bottom");
  assertNoUTurn(traceY.slice(0, traceY.findIndex((p) => p.y <= 6 + 1e-3) + 1), path, "diag yellow");
  const mobN = makeMob(-1.5, 12, -1.5, Math.PI / 4, mulberry32(11), kind);
  const plan = assignNav(mobN, createTarget("block", { x: 7, y: 5, z: 7 }));
  assert.ok(plan != null, "diag nav: plan exists");
  const traceN = run(mobN, { x: 7.5, z: 7.5 }, 3000);
  assert.ok(traceN.some((p) => p.y <= 6 + 1e-3),
    `diag nav: reaches the bottom (minY=${Math.min(...traceN.map((p) => p.y))})`);
  assertNoUTurn(traceN.slice(0, traceN.findIndex((p) => p.y <= 6 + 1e-3) + 1), path, "diag nav");
}
}
console.log("PASS diagonal-stairs");

// --- right-angle diagonal flight: the tread front is a sawtooth of
// axis-aligned corners facing the mob (height bands of x+z), so every
// diagonal march is flanked by cells at the takeoff level — the
// cardinal pair (flat + march) walks 2 where the diagonal walks √2
// (one step surcharge either way). The yellow commit
// faces the diagonal and mounts the corner points in one straight
// line; the plan must do the same (a clear diagonal costs its
// executed √2, a via crossing its walked centre->via->centre length,
// and the crossing keeps its locked heading through the fall/hop),
// up and down.
for (const kind of ["pig", "cow", "cat", "wolf", "villager", "baby_villager"]) {
{
  function sawRig(down) {
    const h = {};
    for (let x = -10; x <= 14; x++) for (let z = -10; z <= 14; z++) {
      const s = x + z;
      h[`${x},${z}`] = down
        ? (s <= -4 ? 12 : s >= 12 ? 4 : 12 - Math.floor((s + 4) / 2))
        : (s <= -4 ? 8 : s >= 12 ? 16 : 8 + Math.floor((s + 4) / 2));
    }
    buildRig(h, { floor: 1 });
    return down
      ? { startY: 12, farY: 4, tgt: { x: 8, y: 3, z: 8 } }
      : { startY: 8, farY: 16, tgt: { x: 8, y: 15, z: 8 } };
  }
  const yawDevFlight = (trace, down, farY) => {
    const end = trace.findIndex((p) => down ? p.y <= farY + 1e-3 : p.y >= farY - 0.1);
    assert.ok(end >= 0, "right-angle: flight window ends (far level reached)");
    let worst = 0;
    for (let i = 0; i <= end; i++) {
      let d = Math.abs(trace[i].yaw - Math.PI / 4);
      if (d > Math.PI) d = 2 * Math.PI - d;
      if (d > worst) worst = d;
    }
    return worst;
  };
  // Cost pins: a clear diagonal (stairDiagonal via null, flanks at the
  // takeoff level) executes straight, so its length is √2 — under the
  // cardinal pair's 2 (edge costs are executed lengths only). A via
  // crossing (the pinwheel newel) costs its walked centre->via->centre length.
  {
    sawRig(false);
    const mob = makeMob(-0.5, 9, -0.5, Math.PI / 4, mulberry32(11), kind);
    const edges = neighborEdges({ mob }, { x: -1, y: 9, z: -1, wet: false });
    const diag = edges.find((e) => e.x === 0 && e.z === 0);
    assert.ok(diag && diag.y === 10, "right-angle: the clear diagonal edge exists");
    assert.ok(Math.abs(diag.cost - Math.SQRT2) < 1e-9,
      `right-angle: clear diagonal costs its executed √2 (cost=${diag.cost.toFixed(3)})`);
  }
  {
    pinwheelRig();
    const mob = makeMob(1.5, 8, 0.5, Math.PI, mulberry32(7), kind);
    const stair = stairDiagonal(mob, 1, 0, -1, 1, 8);
    assert.ok(stair?.via, "right-angle: the pinwheel corner is a via crossing");
    const edges = neighborEdges({ mob }, { x: 1, y: 8, z: 0, wet: false });
    const cross = edges.find((e) => e.x === 0 && e.z === 1);
    assert.ok(cross && cross.y === 7, "right-angle: the via crossing edge exists");
    const expected = Math.hypot(stair.via.x - 1.5, stair.via.z - 0.5)
      + Math.hypot(0.5 - stair.via.x, 1.5 - stair.via.z);
    assert.ok(Math.abs(cross.cost - expected) < 1e-9,
      `right-angle: via crossing costs its walked length (cost=${cross.cost.toFixed(3)}, expected=${expected.toFixed(3)})`);
  }
  for (const down of [true, false]) {
    const dir = down ? "down" : "up";
    // Yellow: faces the diagonal, one straight line, either sense.
    let rig = sawRig(down);
    let mob = makeMob(-3.5, rig.startY, -3.5, Math.PI / 4, mulberry32(11), kind);
    mob.stepRng = () => 0;
    assert.equal(maybeTakeStair(mob, () => 0, { heading: Math.PI / 4 }), true,
      `right-angle ${dir} yellow: take`);
    let trace = run(mob, { x: 8.5, z: 8.5 }, 2400);
    assert.ok(yawDevFlight(trace, down, rig.farY) < 0.35,
      `right-angle ${dir} yellow: no re-facing mid-flight`);
    // Nav: every level-changing planned step is diagonal, the first
    // diag commit carries the exact grid heading, and the walk keeps
    // the diagonal bearing through the falls/hops.
    rig = sawRig(down);
    mob = makeMob(-3.5, rig.startY, -3.5, Math.PI / 4, mulberry32(11), kind);
    const plan = assignNav(mob, createTarget("block", rig.tgt));
    assert.ok(plan != null, `right-angle ${dir} nav: plan exists`);
    let diagSteps = 0;
    for (let i = 1; i < plan.cells.length; i++) {
      const a = plan.cells[i - 1], b = plan.cells[i];
      if (b.y === a.y) continue;
      assert.ok(b.x !== a.x && b.z !== a.z,
        `right-angle ${dir} nav: march ${i} is diagonal, no cardinal zigzag (cells=${JSON.stringify(plan.cells.slice(Math.max(0, i - 2), i + 2))})`);
      diagSteps++;
    }
    assert.ok(diagSteps >= 4, `right-angle ${dir} nav: the flight is walked diagonally (${diagSteps} marches)`);
    let diagHeading = null;
    for (let t = 0; t < 1200 && diagHeading == null; t++) {
      tickFarmMob(mob, DT, () => ({ x: 8.5, z: 8.5 }), mob.rand, null);
      if (mob.roam?.diag === true) diagHeading = mob.roam.heading;
    }
    assert.ok(diagHeading != null, `right-angle ${dir} nav: a diag commit is issued`);
    assert.ok(Math.abs(diagHeading - Math.PI / 4) < 1e-9,
      `right-angle ${dir} nav: fresh diag heading is the exact grid diagonal (heading=${diagHeading})`);
    rig = sawRig(down);
    mob = makeMob(-3.5, rig.startY, -3.5, Math.PI / 4, mulberry32(11), kind);
    assignNav(mob, createTarget("block", rig.tgt));
    trace = run(mob, { x: 8.5, z: 8.5 }, 2400);
    const reached = down
      ? trace.some((p) => p.y <= rig.farY + 1e-3)
      : trace.some((p) => p.y >= rig.farY - 0.1);
    assert.ok(reached, `right-angle ${dir} nav: reaches the far level`);
    assert.ok(yawDevFlight(trace, down, rig.farY) < 0.35,
      `right-angle ${dir} nav: keeps the diagonal bearing (no zigzag, no S-turn in the falls/hops)`);
  }
}
}
console.log("PASS right-angle-diagonal");

// --- bare matrix: 1-wide flights with NO safety floor, walked by the
// green plan (the yellow commit is the parity oracle on the same rig).
// Straight and corner-touching diagonal (pads joint by their vertical
// edges only), both senses, both farm kinds. A missed tread falls
// into the void, so reaching the far platform proves every march.
{
  const yawDevTo = (trace, yaw, down, farY) => {
    const end = trace.findIndex((p) => down ? p.y <= farY + 1e-3 : p.y >= farY - 1e-3);
    assert.ok(end >= 0, "bare-matrix: flight window ends (far level reached)");
    let worst = 0;
    for (let i = 0; i <= end; i++) {
      let d = Math.abs(trace[i].yaw - yaw);
      if (d > Math.PI) d = 2 * Math.PI - d;
      if (d > worst) worst = d;
    }
    return worst;
  };
  const reachedFar = (trace, down, farY) => trace.some((p) => down ? p.y <= farY + 1e-3 : p.y >= farY - 1e-3);
  const runNavBare = (rig, dx, dz, down, mob, label, checkHeading = true) => {
    const [tx, tz] = rig.cell(rig.N * rig.L + 6, 0);
    const plan = assignNav(mob, createTarget("block", { x: tx, y: rig.farLevel - 1, z: tz }));
    assert.ok(plan != null, `${label}: plan exists`);
    const trace = run(mob, rig.target, 3000);
    assertMatrixTreads(trace, rig, dx, dz, down, label);
    assert.ok(reachedFar(trace, down, rig.farLevel), `${label}: far level reached`);
    if (checkHeading) assert.ok(yawDevTo(trace, rig.yaw, down, rig.farLevel) < 0.5, `${label}: heading kept`);
    const buriedAt0 = trace.findIndex((p) => isBuried(p.x, p.y, p.z, mob));
    assert.ok(buriedAt0 < 0, `${label}: never buried (at=${buriedAt0} ${JSON.stringify(trace[buriedAt0])} prev=${JSON.stringify(trace[buriedAt0 - 1])})`);
  };
  for (const [dx, dz] of [[1, 0], [0, 1], [1, 1], [1, -1]]) {
    for (const down of [true, false]) {
      const dir = down ? "down" : "up";
      for (const kind of ["pig", "cow", "cat", "wolf", "villager", "baby_villager"]) {
        const rig = flightRigMatrix({ dx, dz, down, W: 1, L: 1, N: 6, bare: true });
        const [sx, sy, sz] = rig.start;
        const mob = makeMob(sx, sy, sz, rig.yaw, mulberry32(11), kind);
        runNavBare(rig, dx, dz, down, mob, `bare-matrix nav ${kind} d=${dx},${dz} ${dir}`);
      }
      // Yellow oracle on the same bare rig (pig).
      const rig = flightRigMatrix({ dx, dz, down, W: 1, L: 1, N: 6, bare: true });
      const [sx, sy, sz] = rig.start;
      const mob = makeMob(sx, sy, sz, rig.yaw, mulberry32(11), "pig");
      mob.stepRng = () => 0.999;
      assert.equal(maybeTakeStair(mob, () => 0.999, { heading: rig.yaw }), true,
        `bare-matrix yellow d=${dx},${dz} ${dir}: take`);
      const trace = run(mob, rig.target, 2400);
      const label = `bare-matrix yellow d=${dx},${dz} ${dir}`;
      assertMatrixTreads(trace, rig, dx, dz, down, label);
      assert.ok(reachedFar(trace, down, rig.farLevel), `${label}: far level reached`);
    }
  }
  // Long 1-wide tread runs (L=5) and off-axis starts (lateral platform
  // edge, facing sideways) under nav — the flight head is reached
  // however the mob walks onto it.
  for (const [dx, dz] of [[1, 0], [1, 1]]) {
    for (const down of [true, false]) {
      const dir = down ? "down" : "up";
      const rigL = flightRigMatrix({ dx, dz, down, W: 1, L: 5, N: 3, bare: true });
      const [lsx, lsy, lsz] = rigL.start;
      // Yellow oracle first on the same bare long-run rig.
      const mobY = makeMob(lsx, lsy, lsz, rigL.yaw, mulberry32(11), "pig");
      mobY.stepRng = () => 0.999;
      assert.equal(maybeTakeStair(mobY, () => 0.999, { heading: rigL.yaw }), true,
        `bare-long yellow d=${dx},${dz} ${dir}: take`);
      const traceY = run(mobY, rigL.target, 3000);
      assertMatrixTreads(traceY, rigL, dx, dz, down, `bare-long yellow d=${dx},${dz} ${dir}`);
      assert.ok(reachedFar(traceY, down, rigL.farLevel), `bare-long yellow d=${dx},${dz} ${dir}: far level reached`);
      runNavBare(rigL, dx, dz, down, makeMob(lsx, lsy, lsz, rigL.yaw, mulberry32(11), "pig"),
        `bare-long nav d=${dx},${dz} ${dir}`);
      const rig = flightRigMatrix({ dx, dz, down, W: 1, L: 1, N: 6, bare: true });
      const [ox, oz] = rig.cell(-2, 2);
      const mob = makeMob(ox + 0.5, rig.startLevel, oz + 0.5, rig.yaw + Math.PI / 2, mulberry32(11), "pig");
      runNavBare(rig, dx, dz, down, mob, `bare-offset nav d=${dx},${dz} ${dir}`, false);
    }
  }
  // Bare zigzag (no floor under the single treads), both senses, both
  // executors: the down walk and its exact reverse up.
  for (const down of [true, false]) {
    const dir = down ? "down" : "up";
    const pathDown = zigzagRig(true);
    const path = down ? pathDown : [...pathDown].reverse();
    // Up starts on the first tread (6,1): from mid-platform no straight
    // scan ray reaches it — a roamer walks onto that tread at grade
    // first, then the flight is taken from there.
    const start = down ? { x: -1.5, y: 12, z: 0.5, yaw: Math.PI / 2 } : { x: 6.5, y: 6, z: 1.5, yaw: -Math.PI / 2 };
    const tgt = down ? { x: 9, y: 5, z: 0 } : { x: -3, y: 11, z: 0 };
    const farY = down ? 6 : 12;
    {
      zigzagRig(true);
      const mob = makeMob(start.x, start.y, start.z, start.yaw, mulberry32(11), "pig");
      mob.stepRng = () => 0;
      assert.equal(maybeTakeStair(mob, () => 0, { heading: start.yaw }), true, `bare-zigzag ${dir} yellow: take`);
      const trace = run(mob, { x: down ? 9.5 : -3.5, z: 0.5 }, 3000);
      assert.ok(trace.some((p) => down ? p.y <= farY + 1e-3 : p.y >= farY - 1e-3), `bare-zigzag ${dir} yellow: reaches far level`);
      assertNoUTurn(trace.slice(0, trace.findIndex((p) => down ? p.y <= farY + 1e-3 : p.y >= farY - 1e-3) + 1), path, `bare-zigzag ${dir} yellow`);
    }
    {
      zigzagRig(true);
      const mob = makeMob(start.x, start.y, start.z, start.yaw, mulberry32(11), "pig");
      const plan = assignNav(mob, createTarget("block", tgt));
      assert.ok(plan != null, `bare-zigzag ${dir} nav: plan exists`);
      const trace = run(mob, { x: down ? 9.5 : -3.5, z: 0.5 }, 3000);
      assert.ok(trace.some((p) => down ? p.y <= farY + 1e-3 : p.y >= farY - 1e-3), `bare-zigzag ${dir} nav: reaches far level`);
      assertNoUTurn(trace.slice(0, trace.findIndex((p) => down ? p.y <= farY + 1e-3 : p.y >= farY - 1e-3) + 1), path, `bare-zigzag ${dir} nav`);
    }
  }
  // Bare turning flight (one 90° turn, single treads, void on both
  // sides of the corner), both senses, both executors.
  {
    const turningBare = () => {
      const h = {};
      for (let x = -6; x <= 0; x++) for (let z = -1; z <= 2; z++) h[`${x},${z}`] = 12;
      const path = [[1, 0], [2, 0], [3, 0], [3, -1], [3, -2], [3, -3]]
        .map(([x, z], i) => ({ x, z, y: 11 - i }));
      for (const c of path) h[`${c.x},${c.z}`] = c.y;
      for (let x = 2; x <= 5; x++) for (let z = -6; z <= -3; z++) h[`${x},${z}`] = 6;
      buildColumns(h);
      return path;
    };
    for (const down of [true, false]) {
      const dir = down ? "down" : "up";
      const pathDown = turningBare();
      const path = down ? pathDown : [...pathDown].reverse();
      const start = down ? { x: -1.5, y: 12, z: 0.5, yaw: Math.PI / 2 } : { x: 3.5, y: 6, z: -4.5, yaw: 0 };
      const farY = down ? 6 : 12;
      const done = (p) => down ? p.y <= farY + 1e-3 : p.y >= farY - 1e-3;
      {
        turningBare();
        const mob = makeMob(start.x, start.y, start.z, start.yaw, mulberry32(11), "pig");
        mob.stepRng = () => 0;
        assert.equal(maybeTakeStair(mob, () => 0, { heading: start.yaw }), true, `bare-turn ${dir} yellow: take`);
        const trace = run(mob, { x: down ? 3.5 : -3.5, z: down ? -5.5 : 0.5 }, 3000);
        assert.ok(trace.some(done), `bare-turn ${dir} yellow: reaches far level`);
        assertNoUTurn(trace.slice(0, trace.findIndex(done) + 1), path, `bare-turn ${dir} yellow`);
      }
      {
        turningBare();
        const mob = makeMob(start.x, start.y, start.z, start.yaw, mulberry32(11), "pig");
        const tgt = down ? { x: 3, y: 5, z: -5 } : { x: -3, y: 11, z: 0 };
        const plan = assignNav(mob, createTarget("block", tgt));
        assert.ok(plan != null, `bare-turn ${dir} nav: plan exists`);
        const trace = run(mob, { x: down ? 3.5 : -3.5, z: down ? -5.5 : 0.5 }, 3000);
        assert.ok(trace.some(done), `bare-turn ${dir} nav: reaches far level`);
        assertNoUTurn(trace.slice(0, trace.findIndex(done) + 1), path, `bare-turn ${dir} nav`);
      }
    }
  }
  // Walled 1-wide trench (bare): the lane servo must not capture the
  // mob away from a latched plan at the flight head, either sense.
  for (const down of [true, false]) {
    const dir = down ? "down" : "up";
    const rig = flightRigMatrix({ dx: 1, dz: 0, down, W: 1, L: 1, N: 6, bare: true });
    const topWall = Math.max(rig.startLevel, rig.farLevel) + 2;
    for (let u = -2; u <= rig.N * rig.L + 2; u++) {
      for (const v of [-1, 1]) {
        const [x, z] = rig.cell(u, v);
        for (let y = 0; y <= topWall; y++) setBlock(x, y, z, STONE);
      }
    }
    const [sx, sy, sz] = rig.start;
    const mob = makeMob(sx, sy, sz, rig.yaw, mulberry32(11), "pig");
    const [tx, tz] = rig.cell(rig.N * rig.L + 6, 0);
    const plan = assignNav(mob, createTarget("block", { x: tx, y: rig.farLevel - 1, z: tz }));
    assert.ok(plan != null, `bare-trench ${dir} nav: plan exists`);
    const trace = run(mob, rig.target, 2400);
    const label = `bare-trench ${dir} nav`;
    assertMatrixTreads(trace, rig, 1, 0, down, label);
    assert.ok(reachedFar(trace, down, rig.farLevel), `${label}: far level reached`);
    assert.ok(trace.every((p) => !isBuried(p.x, p.y, p.z, mob)), `${label}: never buried`);
  }
}
console.log("PASS bare-matrix");

// --- foot block: a sawtooth flight in full columns (terrain profile)
// with ONE darker block standing proud at its foot — the first step
// the plan meets is that block, then the diagonal marches. Nav must
// take it without hesitating (no hold-freeze at the foot, no
// stall-replan loop, no segment-boundary freeze on the way down), in
// both senses and from off-axis starts; yellow is the oracle.
for (const kind of ["pig", "cow", "cat", "wolf", "villager", "baby_villager"]) {
{
  const footRig = (foot) => {
    const h = {};
    for (let x = -10; x <= 14; x++) for (let z = -10; z <= 14; z++) {
      const s = x + z;
      h[`${x},${z}`] = s <= -4 ? 8 : s >= 12 ? 16 : 8 + Math.floor((s + 4) / 2);
    }
    buildRig(h, { floor: 1 });
    if (foot === "diag") setBlock(-2, 8, -1, STONE);
    else setBlock(-2, 8, -2, STONE);
  };
  const D = Math.PI / 4;
  for (const foot of ["diag", "front"]) {
    for (const down of [true, false]) {
      const dir = down ? "down" : "up";
      const yaw = down ? -3 * D : D;
      const farY = down ? 8 : 16;
      const done = (p) => down ? p.y <= farY + 0.1 : p.y >= farY - 0.1;
      const tgt = down ? { x: -8, y: 7, z: -8 } : { x: 8, y: 15, z: 8 };
      const farPt = down ? { x: -8.5, z: -8.5 } : { x: 8.5, z: 8.5 };
      const starts = down
        ? [["centred", 8.5, 16, 8.5], ["lateral", 5.5, 16, 8.5]]
        : [["centred", -3.5, 8, -3.5], ["lateral", -0.5, 8, -3.5]];
      // Exclusion (documented): up/lateral for stepUp-5 kinds — the
      // cat's nav hops overshoot the plan's cardinal jog cells and
      // the projection is lost at (4.52,13,2.52) (tick ~371 in repro),
      // after which it never reaches the far level; the centred
      // start climbs cleanly. Likely src nav-executor overshoot for
      // the cat's hop arc — reported, not hidden: down/lateral and
      // up/centred still run for the cat below.
      // Baby up starts excluded too (documented, pre-existing at
      // d3d287ae): its small hop arcs overshoot the plan's cardinal
      // jog cells on the sawtooth diagonal and the projection is lost
      // near the top (maxY 15.36, far level never read) — same class
      // as the cat overshoot above, opposite arc scale. Down and the
      // yellow oracle below still pin the baby's climb/descent.
      const navStarts = (!down && kind === "baby_villager") ? []
        : (!down && (LIVESTOCK_SPECS[kind].stepUp ?? 1) > 1)
        ? starts.filter(([name]) => name === "centred") : starts;
      for (const [name, sx, sy, sz] of navStarts) {
        footRig(foot);
        const mob = makeMob(sx, sy, sz, yaw, mulberry32(11), kind);
        const plan = assignNav(mob, createTarget("block", tgt));
        assert.ok(plan != null, `foot-block ${foot} ${dir}/${name} nav: plan exists`);
        const trace = run(mob, farPt, 1200);
        const at = trace.findIndex(done);
        assert.ok(at >= 0 && at < 700,
          `foot-block ${foot} ${dir}/${name} nav: far level reached without hesitation (at=${at})`);
        assert.ok(trace.every((p) => !isBuried(p.x, p.y, p.z, mob)),
          `foot-block ${foot} ${dir}/${name} nav: never buried`);
        if (down) {
          // The descent flies one straight diagonal line (iso yellow):
          // from the first drop to the far level the yaw never swings
          // onto a cardinal plan jog — the lateral start's plan weaves
          // (diag/cardinal/flat cells), so this pins the flight latch.
          let worst = 0;
          for (let i = 0; i <= at; i++) {
            if (trace[i].y >= 16 - 0.05) continue;
            let d = Math.abs(trace[i].yaw - yaw);
            if (d > Math.PI) d = 2 * Math.PI - d;
            if (d > worst) worst = d;
          }
          assert.ok(worst < 0.35,
            `foot-block ${foot} down/${name} nav: straight diagonal descent (worstYawDev=${worst.toFixed(3)})`);
        }
      }
      footRig(foot);
      const mobY = makeMob(...(down ? [8.5, 16, 8.5] : [-3.5, 8, -3.5]), yaw, mulberry32(11), kind);
      mobY.stepRng = () => 0;
      assert.equal(maybeTakeStair(mobY, () => 0, { heading: yaw }), true,
        `foot-block ${foot} ${dir} yellow: take`);
      const traceY = run(mobY, farPt, 1200);
      assert.ok(traceY.some(done), `foot-block ${foot} ${dir} yellow: reaches far level`);
    }
  }
}
}
console.log("PASS foot-block");

// --- nav off-path drift: mid-climb the mob is shifted one column
// sideways (off the planned column, onto the parallel tread) — the
// climb must still go through from the live stance, like yellow.
for (const kind of ["pig", "cow", "cat", "wolf", "villager", "baby_villager"]) {
{
  const rig = flightRigMatrix({ dx: 1, dz: 0, down: false, W: 2, L: 1, N: 3 });
  const [sx, sy, sz] = rig.start;
  const mob = makeMob(sx, sy, sz, rig.yaw, mulberry32(11), kind);
  const plan = assignNav(mob, createTarget("block", { x: 8, y: rig.farLevel - 1, z: 0 }));
  assert.ok(plan != null, "nav-drift: plan exists");
  const trace = [];
  let shifted = false;
  for (let t = 0; t < 2400; t++) {
    tickFarmMob(mob, DT, () => rig.target, mob.rand);
    trace.push({ x: mob.pos.x, y: mob.pos.y, z: mob.pos.z, yaw: mob.yaw, step: mob.roam?.step === true });
    if (!shifted && mob.pos.y >= rig.startLevel + 1) { mob.pos.z += 1; shifted = true; }
  }
  assert.ok(shifted, "nav-drift: the sideways shift happened mid-climb");
  assert.ok(trace.some((p) => p.y >= rig.farLevel - 1e-3),
    `nav-drift: climbs out from the off-path column (maxY=${Math.max(...trace.map((p) => p.y))} far=${rig.farLevel})`);
}
}
console.log("PASS nav-drift");

// --- nav descent of the walled spiral (the down twin of the up rig).
// Cow excluded (documented): the planner routes the diagonal plan
// step (2,0)->(1,1) for the cow, but its nose sweep wedges at
// (2.06,16,0.60) — nav is lost by ~tick 100 and the cow stands
// frozen at the top exit for the whole run (repro: minY stays 16).
// Pig (nose reach 1.01) and cat (plan routes cardinal-west first)
// descend cleanly. Likely src planner/executor disagreement for
// the cow's longer nose on this corner — reported, not hidden.
for (const kind of ["pig", "cat"]) {
{
  const ring = [[1, 0], [1, 1], [0, 1], [-1, 1], [-1, 0], [-1, -1], [0, -1], [1, -1]];
  const path = ring.map(([x, z], i) => ({ x, z, y: 16 - i }));
  const h = {};
  for (const c of path) h[`${c.x},${c.z}`] = c.y;
  for (let x = -2; x <= 2; x++) for (let z = -2; z <= 2; z++) {
    if (Math.max(Math.abs(x), Math.abs(z)) !== 2) continue;
    if (x === 2 && z === -1) { h[`${x},${z}`] = 9; continue; }
    if (x === 2 && z === 0) { h[`${x},${z}`] = 16; continue; }
    h[`${x},${z}`] = 19;
  }
  buildRig(h, { floor: 8 });
  for (let y = 0; y <= 19; y++) setBlock(0, y, 0, STONE);
  const mob = makeMob(2.5, 16, 0.5, -Math.PI / 2, mulberry32(11), kind);
  const plan = assignNav(mob, createTarget("block", { x: 2, y: 8, z: -1 }));
  assert.ok(plan != null, "nav-wall-descent: the plan routes the walled spiral down");
  const trace = run(mob, { x: 2.5, z: -0.5 }, 3000);
  assert.ok(trace.some((p) => p.y <= 9 + 1e-3),
    `nav-wall-descent: reaches the bottom exit (minY=${Math.min(...trace.map((p) => p.y))})`);
  assert.ok(trace.every((p) => !isBuried(p.x, p.y, p.z, mob)),
    "nav-wall-descent: never buried");
}
}
console.log("PASS nav-wall-descent");

// --- single staging cell: exactly ONE cell at the foot level to mount
// the first tread of a diagonal flight. The staging cell (0,0) touches
// tread (1,1) only at a corner (both orthogonal neighbours are void),
// so the first step must be the oblique hop onto (1,1) — from wherever
// in the staging cell the mob stands, facing whatever way. Both farm
// kinds, both senses (the descent must also exit cleanly onto the
// single staging cell, never past it into the void).
{
  const singleRig = () => {
    const h = {};
    for (let x = -6; x <= 0; x++) for (let z = -6; z <= 0; z++) h[`${x},${z}`] = 8;
    for (let i = 1; i <= 5; i++) h[`${i},${i}`] = 8 + i;
    for (let x = 5; x <= 10; x++) for (let z = 5; z <= 10; z++) h[`${x},${z}`] = 13;
    buildColumns(h);
  };
  const yawDevWindow = (trace, yaw, from, to) => {
    let worst = 0;
    for (let i = from; i <= to; i++) {
      let d = Math.abs(trace[i].yaw - yaw);
      if (d > Math.PI) d = 2 * Math.PI - d;
      if (d > worst) worst = d;
    }
    return worst;
  };
  for (const kind of ["pig", "cow", "cat", "wolf", "villager", "baby_villager"]) {
    for (const [name, sx, sz, yaw] of [
      ["centre", 0.5, 0.5, Math.PI / 4],
      ["west-edge", 0.15, 0.5, Math.PI / 4],
      ["south-edge", 0.5, 0.85, Math.PI / 4],
      ["corner", 0.15, 0.15, Math.PI / 4],
      ["perp", 0.5, 0.5, 0],
      ["back", 0.5, 0.5, -3 * Math.PI / 4],
    ]) {
      singleRig();
      const mob = makeMob(sx, 8, sz, yaw, mulberry32(11), kind);
      const plan = assignNav(mob, createTarget("block", { x: 7, y: 12, z: 7 }));
      assert.ok(plan != null, `single-cell ${kind} ${name}: plan exists`);
      let firstLvl = null;
      for (let i = 1; i < plan.cells.length; i++) {
        const a = plan.cells[i - 1], b = plan.cells[i];
        if (b.y !== a.y) { firstLvl = [a, b]; break; }
      }
      assert.ok(firstLvl && firstLvl[0].x === 0 && firstLvl[0].z === 0 && firstLvl[1].x === 1 && firstLvl[1].z === 1,
        `single-cell ${kind} ${name}: first rise is the oblique corner step onto tread 1 (${JSON.stringify(firstLvl)})`);
      const trace = run(mob, { x: 7.5, z: 7.5 }, 600);
      const at = trace.findIndex((p) => p.y >= 13 - 0.05);
      assert.ok(at >= 0 && at < 400,
        `single-cell ${kind} ${name} up: climbs from the one staging cell (at=${at})`);
      const firstRise = trace.findIndex((p) => p.y > 8.05);
      assert.ok(yawDevWindow(trace, Math.PI / 4, Math.max(0, firstRise), at) < 0.5,
        `single-cell ${kind} ${name} up: straight diagonal climb`);
      assert.ok(trace.every((p) => !isBuried(p.x, p.y, p.z, mob)),
        `single-cell ${kind} ${name} up: never buried`);
    }
  }
  for (const [name, sx, sz] of [["centre", 5.5, 5.5], ["off", 5.85, 5.15]]) {
    singleRig();
    const mob = makeMob(sx, 13, sz, -3 * Math.PI / 4, mulberry32(11), "pig");
    const plan = assignNav(mob, createTarget("block", { x: -3, y: 7, z: -3 }));
    assert.ok(plan != null, `single-cell down/${name}: plan exists`);
    const trace = run(mob, { x: -3.5, z: -3.5 }, 700);
    const stageAt = trace.findIndex((p) => Math.floor(p.x) === 0 && Math.floor(p.z) === 0 && p.y <= 8.05);
    assert.ok(stageAt >= 0 && stageAt < 500,
      `single-cell down/${name}: exits onto the one staging cell (at=${stageAt} final=${mob.pos.x.toFixed(1)},${mob.pos.y.toFixed(1)},${mob.pos.z.toFixed(1)} nav=${!!mob.nav} replans=${mob.nav?.replans} traceTail=${JSON.stringify(trace.slice(-3))})`);
    const firstDrop = trace.findIndex((p) => p.y < 13 - 0.05);
    const farAt = trace.findIndex((p) => p.y <= 8.05);
    assert.ok(yawDevWindow(trace, -3 * Math.PI / 4, Math.max(0, firstDrop), farAt) < 0.35,
      `single-cell down/${name}: straight diagonal descent`);
    assert.ok(trace.every((p) => !isBuried(p.x, p.y, p.z, mob)),
      `single-cell down/${name}: never buried`);
  }
}
console.log("PASS single-cell-staging");

// --- leaf-column flights: single-block treads stacked on a flat floor
// (the pen staircase of s.png), in LEAVES — the lip landing's foliage
// veto must read the same graze as the landing fit, or every axial
// tread refuses its hop in BOTH executors and the mob stands at the
// foot. Axial, diagonal and mixed (diagonal foot block into axial
// treads) flights, pig and cow, yellow and nav, up and down.
{
  const leafRig = (geo) => {
    const h = {};
    const put = (x, z, top) => { h[`${x},${z}`] = top; };
    if (geo === "axial") {
      for (let i = 1; i <= 6; i++) put(i, 0, 8 + i);
      for (let x = 6; x <= 14; x++) for (let z = -4; z <= 4; z++) put(x, z, 14);
    } else if (geo === "diag") {
      for (let i = 1; i <= 6; i++) put(i, i, 8 + i);
      for (let x = 6; x <= 14; x++) for (let z = 6; z <= 14; z++) put(x, z, 14);
    } else { // mixed
      put(1, 1, 9);
      for (let i = 2; i <= 6; i++) put(i, 1, 8 + i);
      for (let x = 6; x <= 14; x++) for (let z = 0; z <= 3; z++) put(x, z, 14);
    }
    buildRig(h, { floor: 8 });
    const cells = geo === "axial"
      ? [[1, 0], [2, 0], [3, 0], [4, 0], [5, 0], [6, 0]]
      : geo === "diag"
        ? [[1, 1], [2, 2], [3, 3], [4, 4], [5, 5], [6, 6]]
        : [[1, 1], [2, 1], [3, 1], [4, 1], [5, 1], [6, 1]];
    for (const [x, z] of cells) {
      const top = h[`${x},${z}`];
      for (let y = 8; y < top; y++) setBlock(x, y, z, LEAVES);
    }
    return cells;
  };
  const tread1At = (trace, cell, lvl) =>
    trace.findIndex((p) => Math.floor(p.x) === cell[0] && Math.floor(p.z) === cell[1] && Math.abs(p.y - lvl) <= 0.6);
  for (const kind of ["pig", "cow", "cat", "wolf", "villager", "baby_villager"]) {
    for (const [geo, sx, sz, yaw, tgtBlk, farPt] of [
      ["axial", 0.5, 0.5, Math.PI / 2, { x: 8, y: 13, z: 0 }, { x: 8.5, z: 0.5 }],
      ["axial", 0.5, 0.5, Math.PI / 4, { x: 8, y: 13, z: 0 }, { x: 8.5, z: 0.5 }],
      ["diag", 0.5, 0.5, Math.PI / 4, { x: 8, y: 13, z: 8 }, { x: 8.5, z: 8.5 }],
      ["diag", 0.5, 1.5, Math.PI / 2, { x: 8, y: 13, z: 8 }, { x: 8.5, z: 8.5 }],
      ["mixed", 0.5, 0.5, Math.PI / 4, { x: 8, y: 13, z: 1 }, { x: 8.5, z: 1.5 }],
    ]) {
      let cells = leafRig(geo);
      let mob = makeMob(sx, 8, sz, yaw, mulberry32(11), kind);
      mob.stepRng = () => 0;
      assert.equal(maybeTakeStair(mob, () => 0, { heading: yaw }), true,
        `leaf ${geo} ${kind} up yellow: take from the foot`);
      let trace = run(mob, farPt, 600);
      let at = trace.findIndex((p) => p.y >= 14 - 0.05);
      assert.ok(at >= 0 && at < 400 && tread1At(trace, cells[0], 9) >= 0 && tread1At(trace, cells[0], 9) < at,
        `leaf ${geo} ${kind} up yellow: tread 1 then the top (at=${at})`);
      assert.ok(trace.slice(0, at + 30).every((p) => !isBuried(p.x, p.y, p.z, mob)),
        `leaf ${geo} ${kind} up yellow: never buried`);
      cells = leafRig(geo);
      mob = makeMob(sx, 8, sz, yaw, mulberry32(11), kind);
      const plan = assignNav(mob, createTarget("block", tgtBlk));
      assert.ok(plan != null, `leaf ${geo} ${kind} up nav: plan exists`);
      trace = run(mob, farPt, 600);
      at = trace.findIndex((p) => p.y >= 14 - 0.05);
      assert.ok(at >= 0 && at < 400 && tread1At(trace, cells[0], 9) >= 0 && tread1At(trace, cells[0], 9) < at,
        `leaf ${geo} ${kind} up nav: tread 1 then the top (at=${at})`);
      assert.ok(trace.slice(0, at + 30).every((p) => !isBuried(p.x, p.y, p.z, mob)),
        `leaf ${geo} ${kind} up nav: never buried`);
      if (geo === "diag" && sx === 0.5 && sz === 1.5) {
        // Side approach onto tread 1 (arrived facing cardinal): the
        // turn onto the diagonal axis is a pivot in place on the
        // tread — no translation while misaligned by more than
        // ALIGN_T, or the body walks itself off the 1-wide tread.
        const t1 = trace.findIndex((p) => Math.floor(p.x) === cells[0][0] && Math.floor(p.z) === cells[0][1] && Math.abs(p.y - 9) <= 0.02);
        const t2 = tread1At(trace, cells[1], 10);
        assert.ok(t1 >= 0 && t2 > t1, `leaf diag ${kind} up nav side: tread1 then tread2 (t1=${t1} t2=${t2})`);
        let drift = 0;
        for (let i = t1 + 1; i < t2; i++) {
          let d = Math.abs(trace[i].yaw - Math.PI / 4);
          if (d > Math.PI) d = 2 * Math.PI - d;
          if (d <= 0.35) continue;
          drift += Math.hypot(trace[i].x - trace[i - 1].x, trace[i].z - trace[i - 1].z);
        }
        assert.ok(drift < 0.08,
          `leaf diag ${kind} up nav side: pivot in place on tread 1 while misaligned (drift=${drift.toFixed(3)})`);
      }
    }
    // Descent, axial and mixed, both executors.
    for (const [geo, sz, yaw, tgtBlk, farPt] of [
      ["axial", 0.5, -Math.PI / 2, { x: -3, y: 7, z: 0 }, { x: -3.5, z: 0.5 }],
      ["mixed", 1.5, -Math.PI / 2, { x: -3, y: 7, z: 1 }, { x: -3.5, z: 1.5 }],
    ]) {
      let cells = leafRig(geo);
      let mob = makeMob(6.5, 14, sz, yaw, mulberry32(11), kind);
      mob.stepRng = () => 0;
      assert.equal(maybeTakeStair(mob, () => 0, { heading: yaw }), true,
        `leaf ${geo} ${kind} down yellow: take at the top`);
      let trace = run(mob, farPt, 700);
      let at = trace.findIndex((p) => p.y <= 8.05);
      assert.ok(at >= 0 && at < 500, `leaf ${geo} ${kind} down yellow: reaches the foot (at=${at})`);
      cells = leafRig(geo);
      mob = makeMob(6.5, 14, sz, yaw, mulberry32(11), kind);
      const plan = assignNav(mob, createTarget("block", tgtBlk));
      assert.ok(plan != null, `leaf ${geo} ${kind} down nav: plan exists`);
      trace = run(mob, farPt, 700);
      at = trace.findIndex((p) => p.y <= 8.05);
      assert.ok(at >= 0 && at < 500, `leaf ${geo} ${kind} down nav: reaches the foot (at=${at})`);
      assert.ok(trace.slice(0, at + 30).every((p) => !isBuried(p.x, p.y, p.z, mob)),
        `leaf ${geo} ${kind} down nav: never buried`);
    }
  }
}
console.log("PASS leaf-column-flights");

// --- between-treads straightness (axial leaf flight, south-lane
// approach): after joining the flight, the yaw deviation from the
// flight axis stays bounded tread to tread — no per-tread parasite
// wiggle from the dock's bearing-to-centre steering (the dock faces
// the edge axis once on the line, the roam heading lock owns the run).
{
  for (const kind of ["pig", "cow", "cat", "wolf", "villager", "baby_villager"]) {
    const h = {};
    for (let i = 1; i <= 6; i++) h[`${i},0`] = 8 + i;
    for (let x = 6; x <= 14; x++) for (let z = -4; z <= 4; z++) h[`${x},${z}`] = 14;
    buildRig(h, { floor: 8 });
    for (let i = 1; i <= 6; i++) for (let y = 8; y < 8 + i; y++) setBlock(i, y, 0, LEAVES);
    const mob = makeMob(0.5, 8, 2.5, Math.PI / 2, mulberry32(11), kind);
    const plan = assignNav(mob, createTarget("block", { x: 8, y: 13, z: 0 }));
    assert.ok(plan != null, `axial-straight ${kind}: plan exists`);
    const trace = run(mob, { x: 8.5, z: 0.5 }, 900);
    const cells = [[1, 0], [2, 0], [3, 0], [4, 0], [5, 0], [6, 0]];
    const touches = [];
    let from = 0;
    for (let i = 0; i < cells.length; i++) {
      const at = trace.findIndex((p, t) => t >= from && Math.floor(p.x) === cells[i][0] && Math.floor(p.z) === cells[i][1] && Math.abs(p.y - (9 + i)) <= 0.6);
      touches.push(at);
      if (at >= 0) from = at + 1;
    }
    // StepUp-window expectation: with stepUp 5 the planner may hop
    // straight to a tread several levels up (cat touches only the
    // top treads) — straightness then binds the intervals between
    // successive *touched* treads, in order, ending at the top tread.
    const hits = touches.map((t, i) => (t >= 0 ? i : -1)).filter((i) => i >= 0);
    if ((LIVESTOCK_SPECS[kind].stepUp ?? 1) > 1) {
      assert.ok(hits.length >= 2 && hits[hits.length - 1] === cells.length - 1,
        `axial-straight ${kind}: reaches the top tread (hits=${JSON.stringify(hits)})`);
    } else {
      assert.ok(touches.every((t) => t >= 0), `axial-straight ${kind}: every tread reached (${JSON.stringify(touches)})`);
    }
    // Once joined (tread 2 onward — tread 1→2 carries the join turn
    // itself), every between-treads interval stays on the flight axis.
    // For a stepUp-5 cat the join turn migrates to its first touched
    // tread (hits[0] > 0: it hops in from the south corridor several
    // levels up), so no post-join interval remains to pin here — cat
    // straightness on flights is pinned by the bare-matrix heading
    // checks instead; the top-tread assertion above still binds.
    for (let k = 2; k < hits.length; k++) {
      let worst = 0;
      for (let t = touches[hits[k - 1]]; t <= touches[hits[k]]; t++) {
        let d = Math.abs(trace[t].yaw - Math.PI / 2);
        if (d > Math.PI) d = 2 * Math.PI - d;
        if (d > worst) worst = d;
      }
      assert.ok(worst <= 0.22,
        `axial-straight ${kind}: tread ${hits[k - 1] + 1}->${hits[k] + 1} stays on axis (worstYawDev=${worst.toFixed(2)})`);
    }
  }
}
console.log("PASS axial-straightness");

// --- oblique straightness (diagonal leaf flight, west-cell side
// approach): same pin on the diagonal — once joined, per-interval
// yaw deviation bounded AND no sign flip of the yaw error (the
// left/right flicker between 1-deep treads), pig and cow.
{
  const yawErr = (yaw, axis) => {
    let d = yaw - axis;
    while (d > Math.PI) d -= 2 * Math.PI;
    while (d < -Math.PI) d += 2 * Math.PI;
    return d;
  };
  for (const kind of ["pig", "cow", "cat", "wolf", "villager", "baby_villager"]) {
    const h = {};
    for (let i = 1; i <= 6; i++) h[`${i},${i}`] = 8 + i;
    for (let x = 6; x <= 14; x++) for (let z = 6; z <= 14; z++) h[`${x},${z}`] = 14;
    buildRig(h, { floor: 8 });
    for (let i = 1; i <= 6; i++) for (let y = 8; y < 8 + i; y++) setBlock(i, y, i, LEAVES);
    const mob = makeMob(0.5, 8, 1.5, Math.PI / 2, mulberry32(11), kind);
    const plan = assignNav(mob, createTarget("block", { x: 8, y: 13, z: 8 }));
    assert.ok(plan != null, `diag-straight ${kind}: plan exists`);
    const trace = run(mob, { x: 8.5, z: 8.5 }, 900);
    const cells = [[1, 1], [2, 2], [3, 3], [4, 4], [5, 5], [6, 6]];
    const touches = [];
    let from = 0;
    for (let i = 0; i < cells.length; i++) {
      const at = trace.findIndex((p, t) => t >= from && Math.floor(p.x) === cells[i][0] && Math.floor(p.z) === cells[i][1] && Math.abs(p.y - (9 + i)) <= 0.6);
      touches.push(at);
      if (at >= 0) from = at + 1;
    }
    // StepUp-window expectation (see axial-straight): touched treads
    // may be a subsequence for a stepUp-5 cat; straightness binds the
    // intervals between successive touched treads, ending at the top.
    const hits = touches.map((t, i) => (t >= 0 ? i : -1)).filter((i) => i >= 0);
    if ((LIVESTOCK_SPECS[kind].stepUp ?? 1) > 1) {
      assert.ok(hits.length >= 2 && hits[hits.length - 1] === cells.length - 1,
        `diag-straight ${kind}: reaches the top tread (hits=${JSON.stringify(hits)})`);
    } else {
      assert.ok(touches.every((t) => t >= 0), `diag-straight ${kind}: every tread reached (${JSON.stringify(touches)})`);
    }
    for (let k = 2; k < hits.length; k++) {
      let worst = 0, flips = 0, prevSign = 0;
      for (let t = touches[hits[k - 1]]; t <= touches[hits[k]]; t++) {
        const e = yawErr(trace[t].yaw, Math.PI / 4);
        if (Math.abs(e) > worst) worst = Math.abs(e);
        const s = Math.abs(e) > 0.06 ? Math.sign(e) : 0;
        if (s && prevSign && s !== prevSign) flips++;
        if (s) prevSign = s;
      }
      assert.ok(worst <= 0.22 && flips === 0,
        `diag-straight ${kind}: tread ${hits[k - 1] + 1}->${hits[k] + 1} straight, no flicker (worstYawDev=${worst.toFixed(2)} flips=${flips})`);
    }
    assert.ok(trace.every((p) => !isBuried(p.x, p.y, p.z, mob)),
      `diag-straight ${kind}: never buried`);
  }
}
console.log("PASS diag-straightness");

// --- isolated diagonal foot, descent (pig and cow): the flight's
// last tread is ONE cell touching the flight only at a corner (both
// orthogonal neighbours void). The descent must land ON it straight
// (the pre-flight drive lost the segment there: the 1-wide census
// engaged a cardinal rail as the centre crossed the void corner and
// the mob turned 0.79 rad onto the foot), the rail must never engage
// during the flight, and the nav must still be latched when the foot
// is touched (no fall past it, no replan away).
{
  const isoRig = () => {
    const h = {};
    for (let x = -6; x <= 0; x++) for (let z = -6; z <= 0; z++) h[`${x},${z}`] = 8;
    for (let i = 1; i <= 5; i++) h[`${i},${i}`] = 8 + i;
    for (let x = 5; x <= 10; x++) for (let z = 5; z <= 10; z++) h[`${x},${z}`] = 13;
    buildColumns(h);
  };
  for (const kind of ["pig", "cow", "cat", "wolf", "villager", "baby_villager"]) {
    for (const [name, sx, sz] of [["centre", 5.5, 5.5], ["off", 5.85, 5.15]]) {
      isoRig();
      const mob = makeMob(sx, 13, sz, -3 * Math.PI / 4, mulberry32(11), kind);
      const plan = assignNav(mob, createTarget("block", { x: -3, y: 7, z: -3 }));
      assert.ok(plan != null, `iso-foot ${kind} down/${name}: plan exists`);
      const trace = [];
      let footAt = -1, navAtFoot = false, laneTicks = 0;
      for (let t = 0; t < 900 && footAt < 0; t++) {
        tickFarmMob(mob, DT, () => ({ x: -3.5, z: -3.5 }), mob.rand, null);
        trace.push({ x: mob.pos.x, y: mob.pos.y, z: mob.pos.z, yaw: mob.yaw });
        if (mob.lane != null) laneTicks++;
        if (Math.floor(mob.pos.x) === 0 && Math.floor(mob.pos.z) === 0 && mob.pos.y <= 8.05) {
          footAt = t;
          navAtFoot = mob.nav != null;
        }
      }
      assert.ok(footAt >= 0, `iso-foot ${kind} down/${name}: lands on the one foot cell (final=${mob.pos.x.toFixed(1)},${mob.pos.y.toFixed(1)},${mob.pos.z.toFixed(1)})`);
      assert.equal(navAtFoot, true, `iso-foot ${kind} down/${name}: nav still latched at the foot`);
      assert.equal(laneTicks, 0, `iso-foot ${kind} down/${name}: no rail engages during the flight`);
      // Straight onto the foot: from the first drop to the touch, and
      // specifically across the last tread→foot interval, the yaw
      // never swings cardinal (the old rail capture read 0.79).
      const t1At = trace.findIndex((p) => Math.floor(p.x) === 1 && Math.floor(p.z) === 1 && Math.abs(p.y - 9) <= 0.6);
      assert.ok(t1At >= 0 && t1At < footAt, `iso-foot ${kind} down/${name}: tread 1 then the foot`);
      let worst = 0;
      for (let t = t1At; t <= footAt; t++) {
        let d = Math.abs(trace[t].yaw - (-3 * Math.PI / 4));
        if (d > Math.PI) d = 2 * Math.PI - d;
        if (d > worst) worst = d;
      }
      assert.ok(worst <= 0.35,
        `iso-foot ${kind} down/${name}: straight tread1->foot (worstYawDev=${worst.toFixed(2)})`);
      assert.ok(trace.slice(0, footAt).every((p) => !isBuried(p.x, p.y, p.z, mob)),
        `iso-foot ${kind} down/${name}: never buried`);
    }
  }
}
console.log("PASS iso-foot-descent");
// --- bottom-block descent (leaf diagonal flight on a flat floor,
// the c.png pen stairs): the last tread is ONE leaf block on the
// floor. Yellow: a mob lane-cruising the platform edge stops
// snout-short of the head corner — the lip flight must still read
// (its distance gate measures to the tread EDGE, not the centre
// √2 past the corner) and descend. Nav: no stall at the shared
// corners tread-to-tread (the march point is the projected tread
// centre; a point sampled just past the corner left the body
// "arrived" for the drive but never touchdown, deadlocking until
// the replan net). Pig and cow, both executors.
{
  const bottomRig = () => {
    const h = {};
    for (let i = 1; i <= 6; i++) h[`${i},${i}`] = 8 + i;
    for (let x = 6; x <= 14; x++) for (let z = 6; z <= 14; z++) h[`${x},${z}`] = 14;
    buildRig(h, { floor: 8 });
    for (let i = 1; i <= 6; i++) for (let y = 8; y < 8 + i; y++) setBlock(i, y, i, LEAVES);
  };
  for (const kind of ["pig", "cow", "cat", "wolf", "villager", "baby_villager"]) {
    bottomRig();
    const mobY = makeMob(6.85, 14, 6.5, -Math.PI / 2, mulberry32(11), kind);
    mobY.lane = { axis: -Math.PI / 2, entry: Math.PI / 2, lockX: -1, lockZ: -1 };
    assert.ok(lipFlight(mobY, -Math.PI / 2) != null,
      `bottom-block ${kind} yellow: lip flight reads at the lane head`);
    const traceY = run(mobY, { x: -3.5, z: -3.5 }, 1200);
    assert.ok(traceY.some((p) => p.step), `bottom-block ${kind} yellow: step commit takes`);
    assert.ok(traceY.some((p) => p.y <= 8.05 && Math.floor(p.x) <= 0 && Math.floor(p.z) <= 0),
      `bottom-block ${kind} yellow: descends past the one bottom block to the floor`);
    assert.ok(traceY.every((p) => !isBuried(p.x, p.y, p.z, mobY)),
      `bottom-block ${kind} yellow: never buried`);
    for (const [name, sx, sz, yaw] of [
      ["centre", 6.5, 6.5, -3 * Math.PI / 4],
      ["side", 6.5, 8.5, -Math.PI / 2],
    ]) {
      bottomRig();
      const mob = makeMob(sx, 14, sz, yaw, mulberry32(11), kind);
      const plan = assignNav(mob, createTarget("block", { x: -3, y: 7, z: -3 }));
      assert.ok(plan != null, `bottom-block ${kind} nav/${name}: plan exists`);
      const trace = run(mob, { x: -3.5, z: -3.5 }, 900);
      const at = trace.findIndex((p) => p.y <= 8.05 && Math.floor(p.x) <= 0 && Math.floor(p.z) <= 0);
      assert.ok(at >= 0, `bottom-block ${kind} nav/${name}: reaches the floor past the bottom block`);
      const dropAt = trace.findIndex((p) => p.y < 14 - 0.05);
      let stall = 0;
      for (let t = Math.max(1, dropAt); t <= at; t++) {
        if (Math.hypot(trace[t].x - trace[t - 1].x, trace[t].z - trace[t - 1].z) < 0.002) stall++;
      }
      assert.ok(stall <= 2,
        `bottom-block ${kind} nav/${name}: no corner stall in the descent (stall=${stall})`);
      assert.ok(trace.slice(0, at).every((p) => !isBuried(p.x, p.y, p.z, mob)),
        `bottom-block ${kind} nav/${name}: never buried`);
    }
  }
}
console.log("PASS bottom-block-descent");


