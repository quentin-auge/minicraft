// Navigation execution: the real mover (mover.js) walking a planned path
// on real voxels. The planner only chooses where; the existing
// displacement primitives (open roam, wall-follow, 1-wide, 2-wide) do
// the walking. Rigs: open field, 1-wide L corridor, 2-wide doorway, and
// the refusal (no path -> the mob keeps walking free).
import { KINDS } from "./kinds.mjs";
import assert from "node:assert/strict";
import { STONE } from "../../../src/core/blocks.js";
import { setDimension, resetWorld, setBlock } from "../../../src/core/store.js";
import { LIVESTOCK_SPECS, specCircles } from "../../../src/mobs/livestock.js";
import { FARM_WALK, tickFarmMob, aabbIntersectsSolid, separateFarmMobs } from "../../../src/mobs/mover.js";
import { NO_EXPIRY, hasSupport } from "../../../src/mobs/step.js";
import { assignNav, clearNav } from "../../../src/mobs/nav.js";
import { buildMobGrid } from "../../../src/mobs/grid.js";
import { planGroup } from "../../../src/mobs/forecast.js";
import { entryTick, clearEntryClaims } from "../../../src/mobs/entry.js";
import { createTarget } from "../../../src/mobs/targets.js";
import { normYaw } from "../../../src/mobs/corridor.js";
import { makeFarmMob, farmTick } from "./audit/harness.mjs";

function mulberry32(a) {
  return function () {
    a |= 0; a = a + 0x6D2B79F5 | 0;
    let t = Math.imul(a ^ a >>> 15, 1 | a);
    t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
    return ((t ^ t >>> 14) >>> 0) / 4294967296;
  };
}

const DT = 1 / 60;
const FEET = 1;
const CAPS = { walk: true };
// How far the real trajectory may stray from the planned line (the
// band the mover's plan veto holds: a ride that drifts further ends).
const PATH_DEV = 0.85;

let KIND = "pig";
function makeMob(x, y, z, yaw = 0, type = KIND) {
  const spec = LIVESTOCK_SPECS[type];
  const shape = specCircles(spec);
  return {
    type, dim: "over", pos: { x, y, z }, vel: { y: 0 },
    hw: shape.hw, h: shape.h, nose: shape.nose, tail: shape.tail,
    maxDrop: spec.drop ?? 1, stepUp: spec.stepUp ?? 0, alive: true, root: null,
    floatCapable: true,
    yaw, yawTarget: yaw, target: null, wanderT: NO_EXPIRY,
    legPhase: 0, speed: FARM_WALK,
    stuckT: 0, lastX: x, lastZ: z, fallFrom: y, lane: null, servoStall: 0,
    blendFrom: null, blendT: 0, roam: null, followLine: null, followCool: 0,
    turnHold: 0, entryScanT: 0, jrng: null, wallFollow: false, oneWide: false,
    tunnelPass: false, inPassage: false, passage: null,
    entryCoolT: 0, entryCoolKey: null,
  };
}

function floor(x0, z0, x1, z1, y = 0) {
  for (let x = x0; x <= x1; x++) for (let z = z0; z <= z1; z++) setBlock(x, y, z, STONE);
}

function wall(x0, z0, x1, z1, y0 = 1, y1 = 2) {
  for (let x = x0; x <= x1; x++) {
    for (let z = z0; z <= z1; z++) {
      for (let y = y0; y <= y1; y++) setBlock(x, y, z, STONE);
    }
  }
}

// 1-wide corridor: the listed cells walk, every neighbour is walled.
function buildCorridor(cells) {
  resetWorld("over");
  setDimension("over");
  const xs = cells.map((c) => c[0]), zs = cells.map((c) => c[1]);
  floor(Math.min(...xs) - 4, Math.min(...zs) - 4, Math.max(...xs) + 4, Math.max(...zs) + 4);
  const ps = new Set(cells.map(([x, z]) => `${x},${z}`));
  for (const [x, z] of cells) {
    for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      if (ps.has(`${x + dx},${z + dz}`)) continue;
      // Out of every kind's reach: the cat would hop over a lower wall.
      for (let y = 1; y <= 6; y++) setBlock(x + dx, y, z + dz, STONE);
    }
  }
}

// Run the real mover until the nav ends. Returns {ticks, picks, mob}.
// `picks` counts the random picker calls made while the nav was still
// active (the arrival tick resumes free roaming, so it is excluded).
function runNav(mob, maxTicks = 2000) {
  let picks = 0;
  let picksDuringNav = 0;
  let ticks = 0;
  for (; ticks < maxTicks; ticks++) {
    const before = picks;
    tickFarmMob(mob, DT, (m) => {
      picks++;
      return { x: m.pos.x + 10, z: m.pos.z };
    });
    if (mob.nav) picksDuringNav += picks - before;
    if (!mob.nav) break;
  }
  return { ticks, picks: picksDuringNav, mob };
}

// Path fidelity: the real trajectory against the planned path. The mob's
// distance to the planned line, measured every tick, and whether it
// arrived at all (a give-up is a failure, not an arrival).
function runFidelity(mob, plan, maxTicks = 3000, seed = 1) {
  const realRandom = Math.random;
  Math.random = mulberry32(seed);
  let maxDev = 0;
  let ticks = 0;
  let rode = 0;
  let laned = 0;
  try {
    for (; ticks < maxTicks; ticks++) {
      tickFarmMob(mob, DT, (m) => ({ x: m.pos.x + 10, z: m.pos.z }));
      const d = pathDeviation(mob, plan);
      if (d > maxDev) maxDev = d;
      if (mob.followLine?.touch === true) rode++;
      if (mob.lane) laned++;
      if (!mob.nav) break;
    }
  } finally {
    Math.random = realRandom;
  }
  return { maxDev, ticks, rode, laned, arrived: !mob.nav };
}

function scriptRand(values) {
  let i = 0;
  const f = () => { f.calls++; return values[i++ % values.length]; };
  f.calls = 0;
  return f;
}

// The 1-wide mouth rig (a hole at (0,4) with two-cell banks beside it).
function buildMouthRig() {
  resetWorld("over");
  setDimension("over");
  for (let x = -6; x <= 6; x++) for (let z = -2; z <= 10; z++) setBlock(x, 0, z, STONE);
  for (const z of [4, 5, 6]) for (const x of [-1, 1]) {
    setBlock(x, 1, z, STONE);
    setBlock(x, 2, z, STONE);
  }
}

function assertClean(mob, label) {
  const spec = LIVESTOCK_SPECS[mob.type];
  assert.ok(!aabbIntersectsSolid(mob.pos.x, mob.pos.y, mob.pos.z, spec.hw, spec.h),
    `${label}: body in wall (${mob.pos.x.toFixed(2)},${mob.pos.z.toFixed(2)})`);
}

// The mob stands on the target block: its centre is over the block, or —
// when the block sits at a corridor end, where the nose has nowhere to go
// — its body is over it and it is as close as it can get.
function onGoal(mob, goal, label) {
  const dx = mob.pos.x - (goal.x + 0.5);
  const dz = mob.pos.z - (goal.z + 0.5);
  const centred = Math.abs(dx) <= 0.5 && Math.abs(dz) <= 0.5;
  const pressed = Math.hypot(dx, dz) <= 0.82;
  assert.ok(centred || pressed,
    `${label}: stands on the target block (${mob.pos.x.toFixed(2)},${mob.pos.z.toFixed(2)})`);
}

// Distance from the mob to the planned line: how far the real trajectory
// strays from the planned path.
function pathDeviation(mob, plan) {
  let m = Infinity;
  for (const c of plan.cells) {
    const d = Math.hypot(mob.pos.x - (c.x + 0.5), mob.pos.z - (c.z + 0.5));
    if (d < m) m = d;
  }
  return m;
}

for (KIND of KINDS) {
  clearEntryClaims(); // mouth claims are module state: a fresh kind must not inherit the last kind's passage claims

// --- open field: the mob walks to the target block and stands on it ---
{
  resetWorld("over");
  setDimension("over");
  floor(-6, -6, 12, 12);
  const mob = makeMob(0.5, FEET, 0.5, Math.PI / 2);
  const target = createTarget("block", { x: 6, y: 0, z: 0 });
  const plan = assignNav(mob, target, { capabilities: CAPS });
  assert.ok(plan, "field: a path exists");
  const run = runNav(mob);
  assert.ok(run.ticks < 2000, "field: the nav ends");
  assert.equal(run.picks, 0, "field: the random picker never runs while navigating");
  assert.ok(Math.floor(mob.pos.x) === 6, `field: stands on the target block (x=${mob.pos.x.toFixed(2)})`);
  assert.ok(Math.floor(mob.pos.z) === 0, `field: stands on the target block (z=${mob.pos.z.toFixed(2)})`);
  assertClean(mob, "field");
}

// --- a block lying on the ground: the mob comes beside it ---------------
// The block cannot be climbed, so the contact happens on a lateral face:
// the mob walks to the cell next to it and stops there.
{
  resetWorld("over");
  setDimension("over");
  floor(-6, -6, 12, 12);
  setBlock(6, 1, 0, STONE);
  const mob = makeMob(0.5, FEET, 0.5, Math.PI / 2);
  mob.stepUp = 0; // rig premise: this walker cannot climb the block (pin against the spec stepUp, which would plan onto its top)
  const target = createTarget("block", { x: 6, y: 1, z: 0 });
  const plan = assignNav(mob, target, { capabilities: CAPS });
  assert.ok(plan, "lying: a path exists");
  assert.equal(plan.goal.y, 1, "lying: the goal is at the block's level");
  const run = runNav(mob, 3000);
  assert.ok(run.ticks < 3000, "lying: the nav ends");
  assert.equal(Math.floor(mob.pos.y), 1, "lying: the mob stays on the ground");
  // Beside the block, within the side-press reach (hw + 0.6 of a lateral
  // neighbour centre — nav.js pressedAtSide) of it: a short-nosed cat
  // presses from a centre still in the cell before the neighbour, where
  // pig/cow centres land inside the neighbour cell itself.
  const besideReach = mob.hw + 0.6;
  const beside = [[5, 0], [7, 0], [6, -1], [6, 1]].some(([gx, gz]) =>
    Math.hypot(mob.pos.x - (gx + 0.5), mob.pos.z - (gz + 0.5)) <= besideReach + 1e-9);
  assert.ok(beside && !(Math.floor(mob.pos.x) === 6 && Math.floor(mob.pos.z) === 0),
    `lying ${KIND}: the mob is beside the block (${mob.pos.x.toFixed(2)},${mob.pos.z.toFixed(2)})`);
  assertClean(mob, "lying");
}

// Yaw-huntmeter: ticks run until the nav ends; every tick near the target
// counts heading flips (a left-right pirouette flips the yaw delta sign)
// and total rotation. Deterministic under the seeded random.
function runPressHunt(mob, maxTicks = 3000, seed = 1) {
  const realRandom = Math.random;
  Math.random = mulberry32(seed);
  let ticks = 0, flips = 0, lastW = 0, cumRot = 0, lastYaw = mob.yaw;
  try {
    for (; ticks < maxTicks; ticks++) {
      tickFarmMob(mob, DT, (m) => ({ x: m.pos.x + 10, z: m.pos.z }));
      const dy = normYaw(mob.yaw - lastYaw);
      lastYaw = mob.yaw;
      if (!mob.nav) break;
      cumRot += Math.abs(dy);
      const w = Math.sign(dy) || 0;
      if (w !== 0 && lastW !== 0 && w !== lastW) flips++;
      if (w !== 0) lastW = w;
    }
  } finally {
    Math.random = realRandom;
  }
  return { ticks, flips, cumRot, arrived: !mob.nav };
}

// --- long-nosed press at a ground block: no pirouette ---------------
// A cow's nose (0.81 + 0.28 reach) presses the block while its centre
// stands a hair outside the arrival square: the deflect used to flip
// sides every tick (181 flips, never arriving), the steady slide holds
// one side and walks into contact instead.
{
  resetWorld("over");
  setDimension("over");
  floor(-8, -8, 12, 12);
  setBlock(5, 1, 0, STONE);
  const mob = makeMob(0.5, FEET, 0.5, Math.PI / 2, KIND);
  mob.stepUp = 0; // press premise: contact happens beside the block, never on top of it
  const target = createTarget("block", { x: 5, y: 1, z: 0 });
  const plan = assignNav(mob, target, { capabilities: CAPS });
  assert.ok(plan, "press-side: a path exists");
  assert.equal(plan.tier, 1, "press-side: the block is reached from the side");
  const run = runPressHunt(mob);
  assert.ok(run.arrived, `press-side: the mob touches the block (${run.ticks} ticks)`);
  assert.ok(run.ticks < 600, `press-side: no stalled press (${run.ticks} ticks)`);
  assert.ok(run.flips <= 8, `press-side: no left-right hunt (${run.flips} flips)`);
  onGoal(mob, { x: 4, y: 1, z: 0 }, "press-side");
  assertClean(mob, "press-side");
}

// --- press at a corridor end: contact without room to slide ----------
// The same long nose in a 1-wide dead end facing the block: no sideways
// room exists, so no slide can walk the last hair — the nose pressed on
// the block with the body at the side goal counts as contact instead of
// stalling (or giving up) in front of it.
{
  resetWorld("over");
  setDimension("over");
  for (let x = -2; x <= 8; x++) for (let z = -2; z <= 2; z++) setBlock(x, 0, z, STONE);
  for (let x = 0; x <= 5; x++) for (const z of [-1, 1]) {
    setBlock(x, 1, z, STONE);
    setBlock(x, 2, z, STONE);
  }
  setBlock(6, 1, 0, STONE);
  setBlock(6, 2, 0, STONE);
  const mob = makeMob(0.5, FEET, 0.5, Math.PI / 2, KIND);
  mob.stepUp = 0; // press premise: contact happens beside the block, never on top of it
  const target = createTarget("block", { x: 6, y: 1, z: 0 });
  const plan = assignNav(mob, target, { capabilities: CAPS });
  assert.ok(plan, "press-deadend: a path exists");
  assert.equal(plan.tier, 1, "press-deadend: the block is reached from the side");
  const run = runPressHunt(mob);
  assert.ok(run.arrived, `press-deadend: the mob touches the block (${run.ticks} ticks)`);
  assert.ok(run.ticks < 600, `press-deadend: no stalled press (${run.ticks} ticks)`);
  assert.ok(run.flips <= 8, `press-deadend: no left-right hunt (${run.flips} flips)`);
  onGoal(mob, { x: 5, y: 1, z: 0 }, "press-deadend");
  assertClean(mob, "press-deadend");
}

// --- diagonal dead-end pad: arrival releases on support, no freeze ---
// The goal is a lone pad reached by a diagonal step. The body can
// stand supported on it (footprint over the pad) while its centre is
// still outside the goal square; the centre-only arrival then waited
// out the press clock (0.3 s) before letting the mob leave, unlike a
// free step commit which releases on touchdown. Arrival must fire on
// support at route end, and the return leg must start moving at once.
{
  resetWorld("over");
  setDimension("over");
  setBlock(0, 1, 0, STONE); // start pad, top 2
  setBlock(1, 2, 1, STONE); // dead-end pad, top 3 (diagonal step up)
  const mob = makeMob(0.5, 2, 0.5, Math.PI / 4);
  const target = createTarget("block", { x: 1, y: 2, z: 1 });
  const plan = assignNav(mob, target, { capabilities: { walk: true, float: true } });
  assert.ok(plan, "diag-deadend: a path exists");
  const onPadSupport = () => Math.abs(mob.pos.y - 3) < 0.6
    && Math.hypot(mob.pos.x - 1.5, mob.pos.z - 1.5) < 1.3
    && hasSupport(mob.pos.x, mob.pos.y, mob.pos.z, mob.hw);
  let supportTick = -1, clearTick = -1;
  for (let t = 0; t < 1200; t++) {
    tickFarmMob(mob, DT, (m) => ({ x: m.pos.x + 10, z: m.pos.z + 10 }));
    if (supportTick < 0 && onPadSupport()) supportTick = t;
    if (!mob.nav) { clearTick = t; break; }
  }
  assert.ok(supportTick >= 0, "diag-deadend: the mob stands supported on the pad");
  assert.ok(clearTick >= 0, "diag-deadend: the nav arrives");
  const gap = clearTick - supportTick;
  assert.ok(gap <= 2, `diag-deadend: arrival releases on support, no freeze (gap ${gap} ticks)`);
  // Departure: a fresh target back on the start pad, movement at once.
  const back = assignNav(mob, createTarget("block", { x: 0, y: 1, z: 0 }), { capabilities: { walk: true, float: true } });
  assert.ok(back, "diag-deadend: the return plan exists");
  let departTick = -1;
  for (let t = 0; t < 600; t++) {
    const px = mob.pos.x, pz = mob.pos.z, py = mob.pos.y;
    tickFarmMob(mob, DT, (m) => ({ x: m.pos.x - 10, z: m.pos.z - 10 }));
    if (Math.hypot(mob.pos.x - px, mob.pos.z - pz) > 0.01 || Math.abs(mob.pos.y - py) > 0.01) { departTick = t; break; }
  }
  assert.ok(departTick >= 0 && departTick <= 2, `diag-deadend: the return starts at once (${departTick} ticks)`);
}

// --- a volume target: the mob walks into the volume --------------------
// The volume is a box of cells (the ground patch and the air above it);
// the mob lands on one of the ground cells inside it.
{
  resetWorld("over");
  setDimension("over");
  floor(-6, -6, 12, 12);
  const cells = [];
  for (let x = 6; x <= 7; x++) {
    for (let z = 0; z <= 1; z++) {
      cells.push({ x, y: 0, z });
      cells.push({ x, y: 1, z });
    }
  }
  const mob = makeMob(0.5, FEET, 0.5, Math.PI / 2);
  const target = createTarget("volume", { cells });
  const plan = assignNav(mob, target, { capabilities: CAPS });
  assert.ok(plan, "volume: a path exists");
  const run = runNav(mob, 3000);
  assert.ok(run.ticks < 3000, "volume: the nav ends");
  assert.ok(mob.pos.x >= 6 && mob.pos.x < 8 && mob.pos.z >= 0 && mob.pos.z < 2,
    `volume: the mob is inside the volume (${mob.pos.x.toFixed(2)},${mob.pos.z.toFixed(2)})`);
  assertClean(mob, "volume");
}

// --- 1-wide L corridor: the servo threads the corridor and turns ------
{
  const cells = [];
  for (let z = 0; z <= 6; z++) cells.push([0, z]);
  for (let x = 1; x <= 6; x++) cells.push([x, 6]);
  buildCorridor(cells);
  const mob = makeMob(0.5, FEET, 0.5);
  const target = createTarget("block", { x: 6, y: 0, z: 6 });
  assert.ok(assignNav(mob, target, { capabilities: CAPS }), "corridor: a path exists");
  const run = runNav(mob, 3000);
  assert.ok(run.ticks < 3000, "corridor: the nav ends");
  assert.equal(run.picks, 0, "corridor: the random picker never runs while navigating");
  onGoal(mob, { x: 6, y: 0, z: 6 }, "corridor");
  assertClean(mob, "corridor");
}

// --- 2-wide doorway: the mob threads the gap without an entry commit --
{
  resetWorld("over");
  setDimension("over");
  floor(-6, -6, 12, 12);
  wall(4, -4, 4, 4);
  setBlock(4, 1, 0, 0);
  setBlock(4, 2, 0, 0);
  setBlock(4, 1, 1, 0);
  setBlock(4, 2, 1, 0);
  const mob = makeMob(0.5, FEET, 0.5, Math.PI / 2);
  const target = createTarget("block", { x: 7, y: 0, z: 0 });
  assert.ok(assignNav(mob, target, { capabilities: CAPS }), "doorway: a path exists");
  const run = runNav(mob, 3000);
  assert.ok(run.ticks < 3000, "doorway: the nav ends");
  assert.equal(run.picks, 0, "doorway: the random picker never runs while navigating");
  onGoal(mob, { x: 7, y: 0, z: 7 - 7 }, "doorway");
  assertClean(mob, "doorway");
}

// --- path fidelity: the real trajectory stays on the planned path -----
// The mob walks the planned line with the existing primitives (open
// roam, wall-follow, 1-wide, 2-wide), but the plan has the last word:
// the real path never strays further than PATH_DEV cells from it, and
// the mob always arrives.

// 1-wide corridor, the mob facing the WRONG way: the corridor servo must
// take the planned branch, not the one it faces.
{
  const cells = [];
  for (let z = 0; z <= 8; z++) cells.push([0, z]);
  buildCorridor(cells);
  const mob = makeMob(0.5, FEET, 4.5, Math.PI);
  const target = createTarget("block", { x: 0, y: 0, z: 8 });
  const plan = assignNav(mob, target, { capabilities: CAPS });
  assert.ok(plan, "wrong-yaw: a path exists");
  const run = runFidelity(mob, plan, 3000);
  assert.ok(run.arrived, `wrong-yaw: the mob arrives (${run.ticks} ticks)`);
  onGoal(mob, { x: 0, y: 0, z: 8 }, "wrong-yaw");
  assert.ok(run.maxDev <= PATH_DEV, `wrong-yaw: stays on the path (${run.maxDev.toFixed(2)})`);
  assertClean(mob, "wrong-yaw");
}

// The path runs beside a wall: the wall-follow ride must never capture
// the mob and carry it off the plan (every seed — the latch is a draw).
{
  for (const seed of [1, 2, 3, 4, 5, 6, 7, 8]) {
    resetWorld("over");
    setDimension("over");
    floor(-6, -8, 10, 10);
    wall(1, 0, 6, 0);
    const mob = makeMob(2.5, FEET, -3.5, 0);
    const target = createTarget("block", { x: 2, y: 0, z: 5 });
    const plan = assignNav(mob, target, { capabilities: CAPS });
    assert.ok(plan, `beside-wall seed${seed}: a path exists`);
    const run = runFidelity(mob, plan, 2000, seed);
    assert.ok(run.arrived, `beside-wall seed${seed}: the mob arrives (${run.ticks} ticks)`);
    onGoal(mob, { x: 2, y: 0, z: 5 }, `beside-wall seed${seed}`);
    assert.ok(run.maxDev <= PATH_DEV, `beside-wall seed${seed}: stays on the path (${run.maxDev.toFixed(2)})`);
    assertClean(mob, `beside-wall seed${seed}`);
  }
}

// The open field and the 1-wide L corridor: the primitives follow the
// plan there too (the corridor ride hugs the wall, half a cell off the
// line — inside the tolerance).
{
  const cells = [];
  for (let z = 0; z <= 6; z++) cells.push([0, z]);
  for (let x = 1; x <= 6; x++) cells.push([x, 6]);
  buildCorridor(cells);
  const mob = makeMob(0.5, FEET, 0.5);
  const target = createTarget("block", { x: 6, y: 0, z: 6 });
  const plan = assignNav(mob, target, { capabilities: CAPS });
  const run = runFidelity(mob, plan, 3000);
  assert.ok(run.arrived, "corridor-fidelity: the mob arrives");
  assert.ok(run.maxDev <= PATH_DEV, `corridor-fidelity: stays on the path (${run.maxDev.toFixed(2)})`);
}
{
  resetWorld("over");
  setDimension("over");
  floor(-6, -6, 12, 12);
  const mob = makeMob(0.5, FEET, 0.5, Math.PI / 2);
  const target = createTarget("block", { x: 6, y: 0, z: 0 });
  const plan = assignNav(mob, target, { capabilities: CAPS });
  const run = runFidelity(mob, plan, 2000);
  assert.ok(run.arrived, "field-fidelity: the mob arrives");
  assert.ok(run.maxDev <= PATH_DEV, `field-fidelity: stays on the path (${run.maxDev.toFixed(2)})`);
}

// The path runs straight along a wall: the wall-follow ride serves the
// plan there and is kept — the primitives still do the walking, the plan
// only vetoes them when they run against it.
{
  let rode = 0;
  for (const seed of [1, 2, 3, 4]) {
    resetWorld("over");
    setDimension("over");
    floor(-6, -8, 10, 10);
    wall(1, -6, 1, 6);
    const mob = makeMob(2.5, FEET, -3.5, 0);
    const target = createTarget("block", { x: 2, y: 0, z: 5 });
    const plan = assignNav(mob, target, { capabilities: CAPS });
    assert.ok(plan, `along-wall seed${seed}: a path exists`);
    const run = runFidelity(mob, plan, 2000, seed);
    assert.ok(run.arrived, `along-wall seed${seed}: the mob arrives (${run.ticks} ticks)`);
    assert.ok(run.maxDev <= PATH_DEV, `along-wall seed${seed}: stays on the path (${run.maxDev.toFixed(2)})`);
    rode += run.rode;
  }
  assert.ok(rode > 0, "along-wall: the wall-follow ride serves the plan");
}

// --- the mouth machinery serves the plan only --------------------------
// A mouth that lies on the planned path may be threaded (the 1-wide and
// 2-wide machinery drives it through); a mouth beside the plan never
// draws — the plan owns the goal.
{
  buildMouthRig();
  const mob = makeMob(0.5, FEET, 1.5, 0);
  const plan = assignNav(mob, createTarget("block", { x: 5, y: 0, z: 1 }), { capabilities: CAPS });
  assert.ok(plan, "gate: a path exists");
  mob.entryScanT = 0;
  const drew = entryTick(mob, DT, scriptRand([0.0]));
  assert.equal(drew, false, "gate: an off-path mouth never draws");
  assert.notEqual(mob.roam?.entry, true, "gate: no entry commit");
}
{
  buildMouthRig();
  const mob = makeMob(0.5, FEET, 1.5, 0);
  const plan = assignNav(mob, createTarget("block", { x: 0, y: 0, z: 8 }), { capabilities: CAPS });
  assert.ok(plan, "gate: a path exists");
  mob.entryScanT = 0;
  const drew = entryTick(mob, DT, scriptRand([0.0]));
  assert.ok(drew, "gate: an on-path mouth draws");
  assert.equal(mob.roam?.entry, true, "gate: the entry commit latches");
}

// --- the wall-follow ride serves the plan, and never carries it away ---
// The mob rides a wall the planned line runs beside; where the plan turns
// off the wall the ride ends there (the plan vetoes a rail that runs
// against it), and the mob keeps to the planned path the whole way.
{
  let rode = 0;
  for (const seed of [1, 2, 3, 4, 5, 6, 7, 8]) {
    resetWorld("over");
    setDimension("over");
    floor(-4, -6, 12, 8);
    // The wall stays unclimbable for this kind (top beyond feet + stepUp):
    // a 2-high wall is inside the cat's dry window, and its plan would
    // hop over the wall instead of running beside it.
    const wallTop = Math.max(3, FEET + (LIVESTOCK_SPECS[KIND].stepUp ?? 0) + 1);
    for (let x = 1; x <= 8; x++) for (let y = 1; y < wallTop; y++) setBlock(x, y, 0, STONE);
    const mob = makeMob(2.5, FEET, 1.4, Math.PI / 2);
    const target = createTarget("block", { x: 9, y: 0, z: -3 });
    const plan = assignNav(mob, target, { capabilities: CAPS });
    assert.ok(plan, `ride seed${seed}: a path exists`);
    const realRandom = Math.random;
    Math.random = mulberry32(seed);
    let maxDev = 0;
    let rodeTicks = 0;
    let maxRideX = 0;
    let ticks = 0;
    try {
      for (; ticks < 2000; ticks++) {
        tickFarmMob(mob, DT, (m) => ({ x: m.pos.x + 10, z: m.pos.z }));
        if (mob.followLine?.touch === true) {
          rodeTicks++;
          maxRideX = Math.max(maxRideX, mob.pos.x);
        }
        const d = pathDeviation(mob, plan);
        if (d > maxDev) maxDev = d;
        if (!mob.nav) break;
      }
    } finally {
      Math.random = realRandom;
    }
    assert.ok(ticks < 2000, `ride seed${seed}: the mob arrives (${ticks} ticks)`);
    // The ride ends by nose reach past the wall end (asserted just
    // below), so the deviation around the turn grows by the snout's
    // excess reach over the cow reference (1.09) — pig/cow/cat keep
    // the plain PATH_DEV bound.
    const rideDevBound = PATH_DEV + Math.max(0, mob.nose.along + mob.nose.r - 1.09);
    assert.ok(maxDev <= rideDevBound, `ride seed${seed}: stays on the path (${maxDev.toFixed(2)}, bound ${rideDevBound.toFixed(2)})`);
    // The ride ends at the turn: the centre may overshoot the wall end
    // face (x=9) by at most nose reach + tail reach (+1 stride) while
    // rounding it (the baby's short discs read the turn late: centre
    // 9.55 against nose reach alone 0.35).
    const noseReach = mob.nose.along + mob.nose.r;
    const tailReach = -mob.tail.along + mob.tail.r;
    assert.ok(maxRideX <= 9 + noseReach + tailReach + FARM_WALK * DT,
      `ride ${KIND} seed${seed}: the ride ends at the turn (centre max x=${maxRideX.toFixed(2)}, nose reach ${noseReach.toFixed(2)}, tail reach ${tailReach.toFixed(2)})`);
    onGoal(mob, { x: 9, y: 0, z: -3 }, `ride seed${seed}`);
    rode += rodeTicks;
  }
  assert.ok(rode > 0, "ride: the wall-follow ride was offered (and kept only where it serves the plan)");
}

// --- another mob in the path gives way ---------------------------------
// The planned mob holds its line; the peer meets it head-on and
// dodges aside (the plan is the top rank, so the peer yields).
{
  resetWorld("over");
  setDimension("over");
  floor(-6, -6, 12, 12);
  const lead = makeMob(0.5, FEET, 0.5, Math.PI / 2);
  const peer = makeMob(3.5, FEET, 0.5, Math.PI);
  const plan = assignNav(lead, createTarget("block", { x: 8, y: 0, z: 0 }), { capabilities: CAPS });
  assert.ok(plan, "peer: a path exists");
  const pick = (m) => (m === lead
    ? { x: lead.pos.x + 10, z: lead.pos.z }
    : { x: peer.pos.x - 10, z: peer.pos.z });
  const mobs = [lead, peer];
  const grid = buildMobGrid(mobs, 3);
  let maxDev = 0;
  let peerLateral = 0;
  let minDist = Infinity;
  for (let t = 0; t < 2000; t++) {
    planGroup(mobs, DT, grid);
    for (const m of mobs) tickFarmMob(m, DT, pick, Math.random, mobs, grid);
    separateFarmMobs(mobs, grid);
    let d = Infinity;
    for (const c of plan.cells) d = Math.min(d, Math.hypot(lead.pos.x - (c.x + 0.5), lead.pos.z - (c.z + 0.5)));
    if (d < Infinity) maxDev = Math.max(maxDev, d);
    // The peer gives way: it leaves the lead mob's line entirely.
    peerLateral = Math.max(peerLateral, Math.abs(peer.pos.z - 0.5));
    minDist = Math.min(minDist, Math.hypot(lead.pos.x - peer.pos.x, lead.pos.z - peer.pos.z));
    if (!lead.nav) break;
  }
  assert.equal(lead.nav, null, "peer: the lead mob arrives");
  onGoal(lead, { x: 8, y: 0, z: 0 }, "peer");
  assert.ok(maxDev <= PATH_DEV, `peer: stays on the path (${maxDev.toFixed(2)})`);
  assert.ok(peerLateral > 1.0, `peer: the peer gives way (off the line by ${peerLateral.toFixed(2)})`);
  assert.ok(minDist > 0.8, `peer: they never touch (closest ${minDist.toFixed(2)})`);
  assertClean(lead, "peer");
}

// --- an unanticipated block: the mob replans and arrives ---------------
{
  resetWorld("over");
  setDimension("over");
  floor(-6, -6, 12, 12);
  const mob = makeMob(0.5, FEET, 0.5, Math.PI / 2);
  const target = createTarget("block", { x: 10, y: 0, z: 0 });
  assert.ok(assignNav(mob, target, { capabilities: CAPS }), "added: a path exists");
  let added = false;
  for (let t = 0; t < 3000; t++) {
    tickFarmMob(mob, DT, (m) => ({ x: m.pos.x + 10, z: m.pos.z }));
    if (!added && mob.pos.x > 3) {
      added = true;
      // Unclimbable for this kind (top beyond feet + stepUp).
      const addedTop = Math.max(3, FEET + (LIVESTOCK_SPECS[KIND].stepUp ?? 0) + 1);
      for (let z = -3; z <= 3; z++) for (let y = 1; y < addedTop; y++) setBlock(5, y, z, STONE);
    }
    if (!mob.nav) break;
  }
  assert.ok(added, "added: the block landed in front of the mob");
  assert.equal(mob.nav, null, "added: the nav ends");
  onGoal(mob, { x: 10, y: 0, z: 0 }, "added");
  assertClean(mob, "added");
}

// --- the blocked decision is fast ---------------------------------------
// A wall appears in front of the mob: the route stops advancing, and the
// mob decides (replans around it, or gives up) within a fraction of a
// second — it does not press against the wall for seconds.
{
  resetWorld("over");
  setDimension("over");
  floor(-6, -6, 12, 12);
  const mob = makeMob(0.5, FEET, 0.5, Math.PI / 2);
  const target = createTarget("block", { x: 10, y: 0, z: 0 });
  assert.ok(assignNav(mob, target, { capabilities: CAPS }), "fast: a path exists");
  let added = false;
  let addedTick = -1;
  let pressed = -1;
  let decided = -1;
  let lastReplans = 0;
  let lastX = mob.pos.x;
  let still = 0;
  for (let t = 0; t < 3000; t++) {
    tickFarmMob(mob, DT, (m) => ({ x: m.pos.x + 10, z: m.pos.z }));
    if (mob.nav && mob.nav.replans !== lastReplans) {
      lastReplans = mob.nav.replans;
      if (added && decided < 0) decided = t;
    }
    if (!added && mob.pos.x > 3) {
      added = true;
      addedTick = t;
      // Unclimbable for this kind (top beyond feet + stepUp).
      const addedTop = Math.max(3, FEET + (LIVESTOCK_SPECS[KIND].stepUp ?? 0) + 1);
      for (let z = -3; z <= 3; z++) for (let y = 1; y < addedTop; y++) setBlock(5, y, z, STONE);
    }
    if (mob.pos.x - lastX < 1e-6) still++;
    else { still = 0; lastX = mob.pos.x; }
    if (added && pressed < 0 && still >= 5) pressed = t;
    if (!mob.nav) break;
  }
  // A small body (cat) reroutes on the spot without a stall-press: its
  // press tick reads as the wall-appearance tick, so the bound below
  // measures replan latency for it and stall-to-decision for the rest.
  if (pressed < 0 && decided >= 0) pressed = addedTick;
  assert.ok(pressed >= 0, "fast: the mob reached the wall");
  assert.ok(decided >= 0, "fast: the mob decided");
  assert.ok(decided - pressed <= 40,
    `fast: the decision comes fast (${((decided - pressed) / 60).toFixed(2)}s)`);
  onGoal(mob, { x: 10, y: 0, z: 0 }, "fast");
}

// --- no path anymore: the mob gives up ---------------------------------
{
  resetWorld("over");
  setDimension("over");
  floor(-6, -6, 12, 12);
  const mob = makeMob(0.5, FEET, 0.5, Math.PI / 2);
  const target = createTarget("block", { x: 10, y: 0, z: 0 });
  assert.ok(assignNav(mob, target, { capabilities: CAPS }), "sealed: a path exists");
  let sealed = false;
  let sealAt = -1;
  let gaveUp = -1;
  for (let t = 0; t < 3000; t++) {
    tickFarmMob(mob, DT, (m) => ({ x: m.pos.x + 10, z: m.pos.z }));
    if (!sealed && mob.pos.x > 3) {
      sealed = true;
      sealAt = t;
      // Box the target in: the goal cell is walled off, no route remains.
      // Walls unclimbable for this kind (top beyond feet + stepUp).
      const boxTop = Math.max(3, FEET + (LIVESTOCK_SPECS[KIND].stepUp ?? 0) + 1);
      for (const [bx, bz] of [[9, 0], [11, 0], [10, -1], [10, 1]]) {
        for (let y = 1; y < boxTop; y++) setBlock(bx, y, bz, STONE);
      }
    }
    if (!mob.nav) { gaveUp = t; break; }
  }
  assert.ok(sealed, "sealed: the target was boxed in");
  assert.equal(mob.nav, null, "sealed: the mob gives up");
  assert.ok(gaveUp - sealAt <= 200, `sealed: the give-up comes fast (${((gaveUp - sealAt) / 60).toFixed(2)}s)`);
}

// --- refusal: no path leaves the mob walking free ---------------------
{
  resetWorld("over");
  setDimension("over");
  floor(-6, -6, 12, 12);
  const mob = makeMob(0.5, FEET, 0.5);
  const target = createTarget("block", { x: 6, y: 40, z: 0 });
  assert.equal(assignNav(mob, target, { capabilities: CAPS }), null, "refusal: no path");
  assert.equal(mob.nav, null, "refusal: no nav state");
  let picks = 0;
  for (let t = 0; t < 30; t++) {
    tickFarmMob(mob, DT, (m) => { picks++; return { x: m.pos.x + 10, z: m.pos.z }; });
  }
  assert.ok(picks > 0, "refusal: the mob keeps walking free");
}

// --- clearing: an explicit clear drops the nav ------------------------
{
  resetWorld("over");
  setDimension("over");
  floor(-6, -6, 12, 12);
  const mob = makeMob(0.5, FEET, 0.5);
  const target = createTarget("block", { x: 6, y: 0, z: 0 });
  assert.ok(assignNav(mob, target, { capabilities: CAPS }));
  clearNav(mob);
  assert.equal(mob.nav, null);
}

// --- step up/down parity (execution): the nav climbs what a yellow flight walks ---
// Same geometries as the plan matrix, driven through the real mover: the
// nav must arrive wherever the step scan draws (1/2/3-long straight
// flights both ways, the void-flank diagonal both ways).
function buildHillExec(L) {
  resetWorld("over");
  setDimension("over");
  for (let x = -8; x <= 14 + 3 * L; x++) for (let z = -8; z <= 8; z++) {
    let s = 4;
    for (let i = 0; i < 3; i++) if (x >= 3 + i * L && x < 3 + (i + 1) * L) s = 5 + i;
    for (let y = 0; y < s; y++) setBlock(x, y, z, STONE);
  }
}
function runStair(mob, tx, tz, maxTicks = 3000) {
  let maxY = mob.pos.y, minY = mob.pos.y, ticks = 0;
  for (; ticks < maxTicks; ticks++) {
    tickFarmMob(mob, DT, () => ({ x: tx, z: tz }), mob.rand, null);
    maxY = Math.max(maxY, mob.pos.y);
    minY = Math.min(minY, mob.pos.y);
    if (!mob.nav) break;
  }
  return { ticks, maxY, minY, arrived: !mob.nav };
}
function climbMob(x, y, z, yaw, kind = KIND) {
  const mob = makeMob(x, y, z, yaw, kind);
  mob.rand = mulberry32(7);
  return mob;
}
{
  // 1-long treads up: the lip-scramble chains tread to tread.
  // Biggest snout first (cow): if it threads the lips, every mob does.
  buildHillExec(1);
  for (const kind of KINDS) {
    const up = climbMob(0.5, 4, 0.5, Math.PI / 2, kind);
    assert.ok(assignNav(up, createTarget("block", { x: 5, y: 6, z: 0 }), { capabilities: CAPS }), `exec L1 up (${kind}): a path exists`);
    const r = runStair(up, 18.5, 0.5);
    assert.ok(r.arrived, `exec L1 up (${kind}): the nav arrives (${r.ticks} ticks)`);
    assert.ok(r.maxY >= 7 - 1e-3, `exec L1 up (${kind}): climbs all three lips to the top (${r.maxY.toFixed(2)})`);
    assertClean(up, `exec L1 up (${kind})`);
  }
}
{
  // Misaligned starts: the mob faces the rise before hopping instead of
  // grinding into it — the drive steers to the dock bearing (not the
  // plan heading) while a climb waits on alignment, so dock and drive
  // agree and the first hop fires instead of tripping the stall clocks.
  buildHillExec(2);
  const starts = [
    [0.5, 0.5, 0, "90off"],
    [0.5, 0.5, -Math.PI / 2, "180off"],
    [0.5, 1.3, Math.PI / 2, "offset"],
  ];
  for (const [sx, sz, syaw, label] of starts) {
    const mob = climbMob(sx, 4, sz, syaw);
    assert.ok(assignNav(mob, createTarget("block", { x: 7, y: 6, z: 0 }), { capabilities: CAPS }), `exec face-up (${label}): a path exists`);
    const r = runStair(mob, 18.5, 0.5);
    assert.ok(r.arrived, `exec face-up (${label}): the nav arrives (${r.ticks} ticks)`);
    assert.ok(r.maxY >= 7 - 1e-3, `exec face-up (${label}): climbs to the top (${r.maxY.toFixed(2)})`);
    assertClean(mob, `exec face-up (${label})`);
  }
}
{
  // 2-long treads, up then down the same hill.
  buildHillExec(2);
  const up = climbMob(0.5, 4, 0.5, Math.PI / 2);
  assert.ok(assignNav(up, createTarget("block", { x: 7, y: 6, z: 0 }), { capabilities: CAPS }), "exec L2 up: a path exists");
  const rUp = runStair(up, 18.5, 0.5);
  assert.ok(rUp.arrived, `exec L2 up: the nav arrives (${rUp.ticks} ticks)`);
  assert.ok(rUp.maxY >= 7 - 1e-3, `exec L2 up: climbs to the top (${rUp.maxY.toFixed(2)})`);
  assertClean(up, "exec L2 up");
  const down = climbMob(8.5, 7, 0.5, -Math.PI / 2);
  assert.ok(assignNav(down, createTarget("block", { x: 0, y: 3, z: 0 }), { capabilities: CAPS }), "exec L2 down: a path exists");
  const rDown = runStair(down, 0.5, 0.5);
  assert.ok(rDown.arrived, `exec L2 down: the nav arrives (${rDown.ticks} ticks)`);
  assert.ok(Math.abs(down.pos.y - 4) <= 0.5, `exec L2 down: ends at the foot (${down.pos.y.toFixed(2)})`);
  assertClean(down, "exec L2 down");
}
{
  // 3-long treads up: the dock range still catches the next riser.
  buildHillExec(3);
  const up = climbMob(0.5, 4, 0.5, Math.PI / 2);
  assert.ok(assignNav(up, createTarget("block", { x: 11, y: 6, z: 0 }), { capabilities: CAPS }), "exec L3 up: a path exists");
  const r = runStair(up, 18.5, 0.5);
  assert.ok(r.arrived, `exec L3 up: the nav arrives (${r.ticks} ticks)`);
  assert.ok(r.maxY >= 7 - 1e-3, `exec L3 up: climbs to the top (${r.maxY.toFixed(2)})`);
  assertClean(up, "exec L3 up");
}
{
  // Void-flank diagonal, up and back down the same way.
  resetWorld("over");
  setDimension("over");
  for (let y = 0; y < 4; y++) setBlock(0, y, 0, STONE);
  for (let y = 0; y < 5; y++) { setBlock(1, y, 1, STONE); setBlock(2, y, 1, STONE); }
  const up = climbMob(0.5, 4, 0.5, Math.PI / 4);
  assert.ok(assignNav(up, createTarget("block", { x: 2, y: 4, z: 1 }), { capabilities: CAPS }), "exec diag up: a path exists");
  const rUp = runStair(up, 2.5, 1.5);
  assert.ok(rUp.arrived, `exec diag up: the nav arrives (${rUp.ticks} ticks)`);
  assert.ok(rUp.maxY >= 5 - 1e-3, `exec diag up: climbs the corner (${rUp.maxY.toFixed(2)})`);
  assertClean(up, "exec diag up");
  const down = climbMob(2.5, 5, 1.5, -3 * Math.PI / 4);
  assert.ok(assignNav(down, createTarget("block", { x: 0, y: 3, z: 0 }), { capabilities: CAPS }), "exec diag down: a path exists");
  const rDown = runStair(down, 0.5, 0.5);
  assert.ok(rDown.arrived, `exec diag down: the nav arrives (${rDown.ticks} ticks)`);
  assertClean(down, "exec diag down");
}

// --- step up with peers crowding the stair head (parity execution) ---
// Three peers mill around the first riser and hold the climber back; the
// pursuit carrot then parks against the riser face (no fitting stance,
// null datum) while the mob grinds. The dock reads the next planned rise
// instead, so the mob hops out of the scrum rather than grinding until
// unstick drops the plan. Deterministic seeds: the same rig releases the
// nav at the riser without the dock-aim read.
{
  resetWorld("over");
  setDimension("over");
  const prof = (x) => x === 3 || x === 4 ? 5 : x === 5 || x === 6 ? 6
    : x === 7 || x === 8 ? 7 : x === 9 || x === 10 ? 6 : x === 11 || x === 12 ? 5 : 4;
  for (let x = -6; x <= 20; x++) for (let z = 0; z <= 1; z++) {
    for (let y = 0; y < prof(x); y++) setBlock(x, y, z, STONE);
  }
  for (let x = -6; x <= 20; x++) for (const z of [-1, 2]) for (let y = 0; y <= 10; y++) setBlock(x, y, z, STONE);
  const mob = climbMob(0.5, 4, 0.5, Math.PI / 2);
  mob._peerIdx = 0;
  const peers = [[1.5, 0.2, 0, 101], [2.0, 1.3, 2, 102], [0.0, 1.0, 1, 103]].map(([x, z, yaw, seed], i) => {
    const p = climbMob(x, 4, z, yaw);
    p.rand = mulberry32(seed);
    p._peerIdx = i + 1;
    return p;
  });
  const all = [mob, ...peers];
  assert.ok(assignNav(mob, createTarget("block", { x: 16, y: 3, z: 0 }), { capabilities: CAPS }), "exec peers up: a path exists");
  let maxY = 4, ticks = 0;
  for (; ticks < 2500 && mob.nav; ticks++) {
    const grid = buildMobGrid(all);
    for (const m of all) {
      const ps = all.filter((o) => o !== m);
      if (m === mob) tickFarmMob(m, DT, () => ({ x: 16.5, z: 0.5 }), m.rand, ps, grid);
      else tickFarmMob(m, DT, () => ({
        x: 1.5 + Math.sin(ticks / 37 + m._peerIdx) * 1.5,
        z: 0.5 + Math.cos(ticks / 29 + m._peerIdx) * 0.8,
      }), m.rand, ps, grid);
    }
    maxY = Math.max(maxY, mob.pos.y);
  }
  assert.ok(!mob.nav, `exec peers up: the nav arrives (${ticks} ticks)`);
  assert.ok(maxY >= 7 - 1e-3, `exec peers up: climbs out of the scrum (${maxY.toFixed(2)})`);
  assertClean(mob, "exec peers up");
}

// --- checkerboard flat (top 2): every planned step is a gated flat
// diagonal (both corner cells void). The mob must take the nav path
// itself: every visited cell is a planned cell, deviation stays inside
// the band, and it arrives — under the full farm tick (planGroup
// first, so 1-wide lane membership engages on the lattice).
for (const [gx, gz, label] of [[8, 8, "diag"], [8, 0, "zigzag"]]) {
  resetWorld("over");
  setDimension("over");
  for (let x = 0; x <= 8; x++) for (let z = 0; z <= 8; z++) {
    if (((x + z) % 2 + 2) % 2 === 0) { setBlock(x, 0, z, STONE); setBlock(x, 1, z, STONE); }
  }
  const mob = makeMob(0.5, 2, 0.5, Math.atan2(gx - 0.5 + 0.5, gz - 0.5 + 0.5));
  mob.rand = mulberry32(label === "diag" ? 71 : 72);
  const plan = assignNav(mob, createTarget("block", { x: gx, y: 1, z: gz }), { capabilities: CAPS });
  assert.ok(plan, `checker-${label}: a path exists`);
  const plannedCells = new Set(plan.cells.map((c) => `${c.x},${c.z}`));
  const visited = new Set();
  let maxDev = 0, ticks = 0;
  for (; ticks < 6000 && mob.nav; ticks++) {
    mob._peerIdx = 0;
    const grid = buildMobGrid([mob], 3);
    planGroup([mob], DT, grid);
    tickFarmMob(mob, DT, () => ({ x: gx + 0.5, z: gz + 0.5 }), mob.rand, [mob], grid);
    // A cell counts as visited only when the centre is well inside it:
    // at a lattice corner the centre passes within a stride of the
    // corner point shared with the two void flank cells, and a
    // boundary graze is not a path choice.
    const fx = mob.pos.x - Math.floor(mob.pos.x), fz = mob.pos.z - Math.floor(mob.pos.z);
    if (fx > 0.18 && fx < 0.82 && fz > 0.18 && fz < 0.82) {
      visited.add(`${Math.floor(mob.pos.x)},${Math.floor(mob.pos.z)}`);
    }
    const d = pathDeviation(mob, plan);
    if (d > maxDev) maxDev = d;
  }
  const arrived = Math.floor(mob.pos.x) === gx && Math.floor(mob.pos.z) === gz && Math.abs(mob.pos.y - 2) < 0.5;
  assert.ok(arrived, `checker-${label}: arrives at the far corner (${mob.pos.x.toFixed(2)},${mob.pos.y.toFixed(2)},${mob.pos.z.toFixed(2)} after ${ticks} ticks)`);
  const offPlan = [...visited].filter((k) => !plannedCells.has(k));
  assert.deepEqual(offPlan, [], `checker-${label}: every visited cell is on the plan (off-plan: ${offPlan.join(" ") || "none"})`);
  assert.ok(maxDev <= PATH_DEV, `checker-${label}: stays on the path (dev ${maxDev.toFixed(2)} > ${PATH_DEV})`);
  assertClean(mob, `checker-${label}`);
  console.log(`PASS checker-${label} fidelity (dev ${maxDev.toFixed(2)}, ${ticks} ticks)`);
}

// A spiral over the void, three shapes, both rotations, up and down: the plan
// may cut across by any drop the kind may take, and lands on its cells only.
for (const [shape, ring] of Object.entries({
  tight: [[0, 0], [1, 0], [1, 1], [0, 1]],
  post: [[0, 0], [1, 0], [2, 0], [2, 1], [2, 2], [1, 2], [0, 2], [0, 1]],
  wide: [[0, 0], [1, 0], [2, 0], [3, 0], [3, 1], [3, 2], [3, 3], [2, 3], [1, 3], [0, 3], [0, 2], [0, 1]],
})) for (const down of [true, false]) {
  for (let rot = 0; rot < 4; rot++) for (const n of [12, 16]) for (const mirror of [false, true]) for (const seed of [1, 2]) {
    const tag = `spiral-${shape} ${KIND} ${down ? "down" : "up"} rot ${rot} n ${n} ${mirror} #${seed}`;
    resetWorld("over"); setDimension("over");
    const treads = Array.from({ length: n }, (_, i) => {
      const [a, b] = ring[(i + rot * 2) % ring.length], [x, z] = mirror ? [b, a] : [a, b];
      setBlock(x, 40 + i, z, STONE);
      return { x, y: 41 + i, z };
    });
    if (down) treads.reverse();
    const from = treads[0], to = treads[n - 1];
    const m = makeFarmMob(KIND, from.x + 0.5, from.y, from.z + 0.5, seed, seed * 7);
    const plan = assignNav(m, createTarget("block", { x: to.x, y: to.y - 1, z: to.z }));
    assert.ok(plan, `${tag}: plannable`);
    let level = from.y, t = 0;
    for (; m.nav && t < 30 * 60; t++) {
      farmTick([m], DT);
      assert.ok(m.pos.y > 40.5, `${tag}: never falls off`);
      const y = Math.round(m.pos.y);
      if (y === level || m.hop || !hasSupport(m.pos.x, m.pos.y, m.pos.z, m.hw)) continue;
      assert.ok(level - y <= m.maxDrop, `${tag}: a legal drop (${level} to ${y})`);
      level = y;
    }
    assert.ok(!m.nav, `${tag}: ends its plan`);
    // The plan may end above the last tread, mid-drop: let it land.
    for (let k = 0; k < 60 && !hasSupport(m.pos.x, m.pos.y, m.pos.z, m.hw); k++) farmTick([m], DT);
    assert.ok(Math.abs(m.pos.y - to.y) < 0.5, `${tag}: arrives (${m.pos.y.toFixed(1)}, ${t} ticks)`);
  }
  console.log(`PASS spiral-${shape} ${down ? "down" : "up"}`);
}

console.log("nav-exec.test.mjs: ALL PASS");

} // KINDS
