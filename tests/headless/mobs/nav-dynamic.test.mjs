// Dynamic nav replanning: voxel writes wake only the latched routes they
// touch — a far blockage reroutes at once (route kept meanwhile), opening
// a shortcut is taken when it beats the remaining route by the margin, a
// proven-dead target gives up, and unrelated edits cost nothing. Three-
// free (the store only), node direct, driven through navTick.
import assert from "node:assert/strict";
import { STONE, AIR, WATER } from "../../../src/core/blocks.js";
import { setDimension, resetWorld, setBlock } from "../../../src/core/store.js";
import { LIVESTOCK_SPECS, specCircles } from "../../../src/mobs/livestock.js";
import { assignNav, clearNav, navTick } from "../../../src/mobs/nav.js";
import { createTarget } from "../../../src/mobs/targets.js";

const CAPS = { walk: true };
const DT = 1 / 60;

function makeMob(x, y, z) {
  const spec = LIVESTOCK_SPECS.pig;
  const shape = specCircles(spec);
  return {
    type: "pig", dim: "over", pos: { x, y, z }, vel: { y: 0 },
    hw: shape.hw, h: shape.h, nose: shape.nose, tail: shape.tail,
    maxDrop: spec.drop ?? 1, alive: true, root: null,
    yaw: Math.PI / 2, yawTarget: Math.PI / 2, target: null, wanderT: 0,
    speed: 1, stuckT: 0, lastX: x, lastZ: z, fallFrom: y,
    lane: null, servoStall: 0, blendFrom: null, blendT: 0,
    roam: null, followLine: null, followCool: 0, turnHold: 0,
    entryScanT: 0, jrng: null, wallFollow: false, oneWide: false,
    tunnelPass: false, inPassage: false, passage: null,
    entryCoolT: 0, entryCoolKey: null,
  };
}

function floor(x0, z0, x1, z1, y = 0) {
  for (let x = x0; x <= x1; x++) for (let z = z0; z <= z1; z++) setBlock(x, y, z, STONE);
}

function tick(mob, n = 1) {
  for (let i = 0; i < n; i++) navTick(mob, DT, true, false);
}

function routeLen(mob) {
  const c = mob.nav.cum;
  return c[c.length - 1];
}

// --- a far blockage reroutes before the mob ever reaches it --------------
{
  resetWorld("over");
  setDimension("over");
  floor(-6, -6, 14, 14);
  const mob = makeMob(0.5, 1, 0.5);
  const target = createTarget("block", { x: 10, y: 0, z: 0 });
  assert.ok(assignNav(mob, target, { capabilities: CAPS }), "far: a path exists");
  const straight = mob.nav.path.some((c) => c.x === 6 && c.z === 0);
  assert.ok(straight, "far: the latched route crosses x=6");
  for (let z = -2; z <= 2; z++) { setBlock(6, 1, z, STONE); setBlock(6, 2, z, STONE); }
  tick(mob, 3);
  assert.ok(mob.nav, "far: the nav survives behind a detour");
  assert.ok(mob.nav.replans >= 1, `far: replanned at once (replans ${mob.nav.replans})`);
  assert.ok(!mob.nav.path.some((c) => c.x === 6 && c.z === 0),
    "far: the live route no longer crosses the new wall");
  clearNav(mob);
}

// --- an unrelated edit costs no replan ------------------------------------
{
  resetWorld("over");
  setDimension("over");
  floor(-6, -6, 14, 14);
  const mob = makeMob(0.5, 1, 0.5);
  const target = createTarget("block", { x: 10, y: 0, z: 0 });
  assert.ok(assignNav(mob, target, { capabilities: CAPS }), "idle: a path exists");
  const before = mob.nav.path;
  setBlock(14, 1, 14, STONE);
  setBlock(14, 2, 14, STONE);
  tick(mob, 3);
  assert.ok(mob.nav, "idle: the nav stands");
  assert.equal(mob.nav.replans, 0, "idle: no replan for a far-corner edit");
  assert.equal(mob.nav.path, before, "idle: the route object is untouched");
  clearNav(mob);
}

// --- opening a wall: the shortcut is taken --------------------------------
{
  resetWorld("over");
  setDimension("over");
  floor(-8, -8, 16, 14);
  for (let z = -8; z <= 6; z++) { setBlock(6, 1, z, STONE); setBlock(6, 2, z, STONE); }
  const mob = makeMob(0.5, 1, 0.5);
  const target = createTarget("block", { x: 12, y: 0, z: 0 });
  assert.ok(assignNav(mob, target, { capabilities: CAPS }), "cut: a path exists");
  const beforeLen = routeLen(mob);
  assert.ok(!mob.nav.path.some((c) => c.x === 6 && c.z === 0),
    "cut: the detour does not cross the wall line at z=0");
  setBlock(6, 1, 0, AIR);
  setBlock(6, 2, 0, AIR);
  tick(mob, 3);
  assert.ok(mob.nav, "cut: the nav stands");
  assert.ok(mob.nav.path.some((c) => c.x === 6 && c.z === 0),
    "cut: the live route now crosses the opening");
  assert.ok(routeLen(mob) < beforeLen - 1,
    `cut: the route shrank (${beforeLen.toFixed(1)} -> ${routeLen(mob).toFixed(1)})`);
  clearNav(mob);
}

// --- sealing the goal: proven no-path gives up ----------------------------
{
  resetWorld("over");
  setDimension("over");
  floor(-6, -6, 14, 14);
  const mob = makeMob(0.5, 1, 0.5);
  const target = createTarget("block", { x: 10, y: 0, z: 0 });
  assert.ok(assignNav(mob, target, { capabilities: CAPS }), "seal: a path exists");
  for (let z = -6; z <= 14; z++) { setBlock(6, 1, z, STONE); setBlock(6, 2, z, STONE); }
  let ticks = 0;
  while (mob.nav && ticks < 600) { tick(mob); ticks++; }
  assert.equal(mob.nav, null, `seal: the mob gives up (after ${ticks} ticks)`);
  assert.ok(ticks < 600, "seal: the give-up is prompt, not a stall timeout");
}

// --- a chain of blocks spawning one by one across the route ---------------
{
  resetWorld("over");
  setDimension("over");
  floor(-6, -6, 14, 14);
  const mob = makeMob(0.5, 1, 0.5);
  const target = createTarget("block", { x: 10, y: 0, z: 0 });
  assert.ok(assignNav(mob, target, { capabilities: CAPS }), "chain: a path exists");
  // Spawn the sealing wall a cell at a time, ticking between cells: each
  // partial wall must be routed around or through the remaining gap, and
  // the finished seal must end in a give-up — never a stale green route.
  let replans = 0;
  for (let z = -6; z <= 14 && mob.nav; z++) {
    setBlock(6, 1, z, STONE);
    setBlock(6, 2, z, STONE);
    tick(mob, 2);
    replans = Math.max(replans, mob.nav?.replans ?? 0);
  }
  assert.ok(replans >= 1, `chain: partial walls already rerouted (replans ${replans})`);
  let ticks = 0;
  while (mob.nav && ticks < 600) { tick(mob); ticks++; }
  assert.equal(mob.nav, null, "chain: the finished seal gives up");
}

// --- imminent wall, far goal: local reconnect keeps the prefix ----------
{
  resetWorld("over");
  setDimension("over");
  floor(-6, -6, 90, 6);
  const mob = makeMob(0.5, 1, 0.5);
  const target = createTarget("block", { x: 88, y: 0, z: 0 });
  assert.ok(assignNav(mob, target, { capabilities: CAPS }), "local: a path exists");
  assert.ok(mob.nav.path.some((c) => c.x === 2 && c.z === 0), "local: the route crosses x=2");
  for (let z = -2; z <= 2; z++) { setBlock(2, 1, z, STONE); setBlock(2, 2, z, STONE); }
  // Capture the route on the splice tick itself: the queued background
  // optimization may legitimately replace the whole route from the next
  // tick on, prefix included.
  let spliceTicks = 0;
  while (mob.nav && mob.nav.replans === 0 && spliceTicks < 10) { tick(mob); spliceTicks++; }
  assert.ok(mob.nav, "local: the nav stands");
  assert.ok(mob.nav.replans >= 1, `local: reconnected within ${spliceTicks} ticks`);
  assert.ok(!mob.nav.path.some((c) => c.x === 2 && c.z === 0), "local: the spliced route skirts the wall");
  assert.deepEqual(mob.nav.path[mob.nav.path.length - 1], { x: 88, y: 1, z: 0, wet: false, surface: null },
    "local: the spliced route still ends at the goal");
  clearNav(mob);
}

// --- a wet-leg blockage is detected (fractional feet levels) --------------
{
  resetWorld("over");
  setDimension("over");
  // A long pool (z −8..20): the planned route crosses water.
  for (let x = 0; x <= 12; x++) for (let z = -12; z <= 24; z++) setBlock(x, 0, z, STONE);
  for (let x = 0; x <= 12; x++) for (let z = -12; z <= 24; z++) {
    if (x >= 4 && x <= 8 && z >= -8 && z <= 20) setBlock(x, 1, z, WATER);
    else setBlock(x, 1, z, STONE);
  }
  const mob = makeMob(2.5, 2, 6.5);
  const target = createTarget("block", { x: 10, y: 1, z: 6 });
  assert.ok(assignNav(mob, target, { capabilities: { walk: true, float: true } }), "wet: a float route exists");
  assert.ok(mob.nav.path.some((c) => c.wet), "wet: the latched route crosses water");
  for (let z = 4; z <= 8; z++) { setBlock(6, 1, z, STONE); setBlock(6, 2, z, STONE); } // dam the pool
  let ticks = 0;
  while (mob.nav && mob.nav.replans === 0 && ticks < 10) { tick(mob); ticks++; }
  assert.ok(mob.nav && mob.nav.replans >= 1, `wet: detected and replanned fast (${ticks} ticks)`);
  assert.ok(!mob.nav.path.some((c) => c.x === 6 && c.z >= 4 && c.z <= 8),
    "wet: the live route no longer crosses the dam");
  clearNav(mob);
}

// --- deep false positive: wake dropped by revalidation, no replan ---------
{
  resetWorld("over");
  setDimension("over");
  floor(-6, -6, 14, 14);
  for (let x = 0; x <= 10; x++) for (let z = 0; z <= 2; z++) {
    setBlock(x, 1, z, STONE); setBlock(x, 2, z, STONE); setBlock(x, 3, z, STONE);
  }
  const mob = makeMob(0.5, 4, 0.5);
  const target = createTarget("block", { x: 10, y: 3, z: 0 });
  assert.ok(assignNav(mob, target, { capabilities: CAPS }), "deep: a path exists on the platform");
  const before = mob.nav.path;
  setBlock(6, 1, 0, STONE); // already stone: a write deep under the route
  tick(mob, 3);
  assert.ok(mob.nav, "deep: the nav stands");
  assert.equal(mob.nav.replans, 0, "deep: revalidation dropped the wake, no replan");
  assert.equal(mob.nav.path, before, "deep: the route object is untouched");
  clearNav(mob);
}

// --- thick wall past the local window: full-replan fallback ---------------
{
  resetWorld("over");
  setDimension("over");
  floor(-6, -6, 50, 14);
  const mob = makeMob(0.5, 1, 0.5);
  const target = createTarget("block", { x: 45, y: 0, z: 0 });
  assert.ok(assignNav(mob, target, { capabilities: CAPS }), "thick: a path exists");
  for (let x = 6; x <= 40; x++) { setBlock(x, 1, 0, STONE); setBlock(x, 2, 0, STONE); }
  let ticks = 0;
  while (mob.nav && mob.nav.path.some((c) => c.x >= 6 && c.x <= 40 && c.z === 0) && ticks < 300) {
    tick(mob); ticks++;
  }
  assert.ok(mob.nav, "thick: the nav stands");
  assert.ok(mob.nav.replans >= 1, `thick: fell back and replanned (replans ${mob.nav.replans}, ${ticks} ticks)`);
  assert.ok(!mob.nav.path.some((c) => c.x >= 6 && c.x <= 40 && c.z === 0),
    "thick: the live route skirts the whole segment");
  clearNav(mob);
}

// --- background optimization: a local splice is refined to the better route
{
  resetWorld("over");
  setDimension("over");
  floor(-6, -8, 30, 8);
  // A long block the original route detours around (south side).
  for (let x = 9; x <= 16; x++) for (let z = -1; z <= 1; z++) {
    setBlock(x, 1, z, STONE); setBlock(x, 2, z, STONE);
  }
  const mob = makeMob(0.5, 1, 0.5);
  const target = createTarget("block", { x: 25, y: 0, z: 0 });
  assert.ok(assignNav(mob, target, { capabilities: CAPS }), "opt: a path exists");
  // New wall across the straight: the local reconnect rejoins just past
  // it (valid, but the suffix still detours around the long block).
  for (let z = -2; z <= 2; z++) { setBlock(5, 1, z, STONE); setBlock(5, 2, z, STONE); }
  let ticks = 0;
  while (mob.nav && mob.nav.replans === 0 && ticks < 10) { tick(mob); ticks++; }
  assert.ok(mob.nav && mob.nav.replans >= 1, "opt: the local splice landed");
  const splicedLen = routeLen(mob);
  // The queued background optimization then improves the route by more
  // than the margin, well before the stall net would fire (18 ticks).
  let optTicks = 0;
  while (mob.nav && routeLen(mob) >= splicedLen - 1 && optTicks < 10) { tick(mob); optTicks++; }
  assert.ok(mob.nav, "opt: the nav stands");
  assert.ok(routeLen(mob) < splicedLen - 1,
    `opt: background refinement adopted (${splicedLen.toFixed(1)} -> ${routeLen(mob).toFixed(1)} in ${optTicks} ticks)`);
  assert.equal(mob.nav.path[mob.nav.path.length - 1].x, 25, "opt: still bound for the goal");
  clearNav(mob);
}

console.log("nav-dynamic.test.mjs: ALL PASS");
