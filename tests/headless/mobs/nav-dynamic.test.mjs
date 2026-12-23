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

const KINDS = ["pig", "cow", "cat", "wolf", "villager", "baby_villager"];
let KIND = "pig";
// Unclimbable wall top for the loop kind: beyond feet (1) + dry stepUp.
const wallTop = () => Math.max(3, 1 + (LIVESTOCK_SPECS[KIND].stepUp ?? 0) + 1);
function wallCol(x, z, top = wallTop()) {
  for (let y = 1; y < top; y++) setBlock(x, y, z, STONE);
}

function makeMob(x, y, z, kind = KIND) {
  const spec = LIVESTOCK_SPECS[kind];
  const shape = specCircles(spec);
  return {
    type: kind, dim: "over", pos: { x, y, z }, vel: { y: 0 },
    hw: shape.hw, h: shape.h, nose: shape.nose, tail: shape.tail,
    maxDrop: spec.drop ?? 1, stepUp: spec.stepUp ?? 0, alive: true, root: null,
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

for (KIND of KINDS) {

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
  for (let z = -2; z <= 2; z++) wallCol(6, z);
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
  for (let z = -8; z <= 6; z++) wallCol(6, z);
  const mob = makeMob(0.5, 1, 0.5);
  const target = createTarget("block", { x: 12, y: 0, z: 0 });
  assert.ok(assignNav(mob, target, { capabilities: CAPS }), "cut: a path exists");
  const beforeLen = routeLen(mob);
  assert.ok(!mob.nav.path.some((c) => c.x === 6 && c.z === 0),
    "cut: the detour does not cross the wall line at z=0");
  for (let y = 1; y < wallTop(); y++) setBlock(6, y, 0, AIR);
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
  for (let z = -6; z <= 14; z++) wallCol(6, z);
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
    wallCol(6, z);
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
  for (let z = -2; z <= 2; z++) wallCol(2, z);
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
  // A long pool (z −8..20): the dry detour around either end is
  // geometrically far longer than crossing, so the route crosses.
  for (let x = 0; x <= 12; x++) for (let z = -12; z <= 24; z++) setBlock(x, 0, z, STONE);
  for (let x = 0; x <= 12; x++) for (let z = -12; z <= 24; z++) {
    if (x >= 4 && x <= 8 && z >= -8 && z <= 20) setBlock(x, 1, z, WATER);
    else setBlock(x, 1, z, STONE);
  }
  const mob = makeMob(2.5, 2, 6.5);
  const target = createTarget("block", { x: 10, y: 1, z: 6 });
  assert.ok(assignNav(mob, target, { capabilities: { walk: true, float: true } }), "wet: a float route exists");
  assert.ok(mob.nav.path.some((c) => c.wet), "wet: the latched route crosses water");
  for (let z = 4; z <= 8; z++) wallCol(6, z); // dam the pool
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
  for (let x = 6; x <= 40; x++) wallCol(x, 0);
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
  for (let x = 9; x <= 16; x++) for (let z = -1; z <= 1; z++) wallCol(x, z);
  const mob = makeMob(0.5, 1, 0.5);
  const target = createTarget("block", { x: 25, y: 0, z: 0 });
  assert.ok(assignNav(mob, target, { capabilities: CAPS }), "opt: a path exists");
  // New wall across the straight: the local reconnect rejoins just past
  // it (valid, but the suffix still detours around the long block).
  for (let z = -2; z <= 2; z++) wallCol(5, z);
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

// --- adoption is geometric: a longer flat shortcut is not taken ------
// The latched route crosses two sealed 1-high murets east (up+down × 2).
// A new 2-high wall west (far ends, sill on the straight line at z=0)
// forces a local splice over the sill — geometrically the shortest
// splice, keeping the muret tail verbatim. Mining flat gaps through
// both murets then opens a route that bends out to z=4: flat, but
// geometrically LONGER than the spliced route. With purely geometric
// costs nothing beats the standing route, so the mined gaps never
// replace it (adoption compares plan.cost against the remaining
// geometric length on the same terms).
{
  resetWorld("over");
  setDimension("over");
  floor(-6, -24, 95, 24);
  for (let z = -24; z <= 24; z++) { setBlock(20, 1, z, STONE); setBlock(40, 1, z, STONE); }
  const mob = makeMob(0.5, 1, 0.5);
  mob.stepUp = 1;
  const target = createTarget("block", { x: 88, y: 0, z: 0 });
  const lvlChanges = (cells) => cells.reduce((n, c, i) => n + (i && c.y !== cells[i - 1].y ? 1 : 0), 0);
  assert.ok(assignNav(mob, target, { capabilities: CAPS, maxNodes: 60000 }), "optflat: a path exists");
  assert.ok(lvlChanges(mob.nav.path) >= 4,
    `optflat: the latched route pays the muret steps (${lvlChanges(mob.nav.path)})`);
  for (let z = -20; z <= 20; z++) { setBlock(5, 1, z, STONE); setBlock(5, 2, z, STONE); }
  setBlock(5, 2, 0, AIR); // the sill: one-high, on the straight line
  let ticks = 0;
  while (mob.nav && mob.nav.replans === 0 && ticks < 30) { tick(mob); ticks++; }
  assert.ok(mob.nav && mob.nav.replans >= 1, "optflat: the splice/replan landed");
  assert.ok(mob.nav.path.some((c) => c.x === 5 && c.y === 2 && c.z === 0),
    "optflat: the spliced route crosses the sill straight");
  assert.ok(lvlChanges(mob.nav.path) >= 6,
    `optflat: the spliced route still pays sill + muret steps (${lvlChanges(mob.nav.path)})`);
  const splicedLen = routeLen(mob);
  const splicedSteps = lvlChanges(mob.nav.path);
  // Mine flat gaps (feet level 1, no step) through both murets, out at z=4.
  setBlock(20, 1, 4, AIR);
  setBlock(40, 1, 4, AIR);
  tick(mob, 600);
  assert.ok(mob.nav, "optflat: the nav stands");
  assert.equal(lvlChanges(mob.nav.path), splicedSteps,
    "optflat: the geometrically longer flat detour never replaces the standing route");
  assert.ok(mob.nav.path.some((c) => c.x === 5 && c.y === 2 && c.z === 0), "optflat: still over the sill");
  assert.ok(mob.nav.path.some((c) => (c.x === 20 || c.x === 40) && c.y === 2),
    "optflat: still over the murets (the gaps bend longer)");
  assert.ok(Math.abs(routeLen(mob) - splicedLen) < 1e-9,
    `optflat: route length unchanged (${splicedLen.toFixed(1)} -> ${routeLen(mob).toFixed(1)})`);
  assert.equal(mob.nav.path[mob.nav.path.length - 1].x, 88, "optflat: still bound for the goal");
  clearNav(mob);
}

// --- a mined flat hole replaces a stepping route only when shorter -----
// Costs are purely geometric, so adoption is symmetric with the free
// walk: the latched route steps over a sealed 1-high muret (up+down).
// Mining a flat hole through it at z=4 opens a detour that is
// geometrically LONGER (13.3 vs 10.8) — never taken. The adjacent hole
// (z=1, inside the route footprint — a blocked false positive) is
// geometrically about even with the step-over, still not shorter by
// the adoption margin, so it is not taken either; a hole too far
// (z=14) likewise leaves the stepping route untouched.
{
  const lvlChanges = (cells) => cells.reduce((n, c, i) => n + (i && c.y !== cells[i - 1].y ? 1 : 0), 0);
  function holeScene() {
    resetWorld("over");
    setDimension("over");
    floor(-6, -14, 14, 14);
    for (let z = -14; z <= 14; z++) setBlock(5, 1, z, STONE);
    const mob = makeMob(0.5, 1, 0.5);
    mob.stepUp = 1;
    assert.ok(assignNav(mob, createTarget("block", { x: 10, y: 0, z: 0 }), { capabilities: CAPS }),
      "hole: a path exists");
    assert.ok(mob.nav.path.some((c) => c.x === 5 && c.y === 2 && c.z === 0),
      "hole: the latched route steps over the muret");
    return mob;
  }
  {
    const mob = holeScene();
    const beforeLen = routeLen(mob);
    setBlock(5, 1, 4, AIR);
    tick(mob, 3);
    assert.ok(mob.nav, "hole: the nav stands");
    assert.equal(mob.nav.replans, 0, "hole: a geometrically longer detour triggers no replan");
    assert.equal(lvlChanges(mob.nav.path), 2, "hole: the stepping route is kept");
    assert.ok(mob.nav.path.some((c) => c.x === 5 && c.y === 2 && c.z === 0), "hole: still over the muret");
    assert.ok(Math.abs(routeLen(mob) - beforeLen) < 1e-9,
      `hole: route length unchanged (${beforeLen.toFixed(1)} -> ${routeLen(mob).toFixed(1)})`);
    clearNav(mob);
  }
  {
    const mob = holeScene();
    setBlock(5, 1, 1, AIR); // adjacent: inside the stepping cell's footprint
    tick(mob, 3);
    assert.ok(mob.nav, "hole-adjacent: the nav stands");
    assert.equal(lvlChanges(mob.nav.path), 2, "hole-adjacent: the stepping route is kept (hole not shorter by the margin)");
    assert.ok(mob.nav.path.some((c) => c.x === 5 && c.y === 2 && c.z === 0), "hole-adjacent: still over the muret");
    clearNav(mob);
  }
  {
    const mob = holeScene();
    setBlock(5, 1, 14, AIR); // detour past the 20 surcharge: not worth it
    tick(mob, 3);
    assert.ok(mob.nav, "hole-far: the nav stands");
    assert.equal(mob.nav.replans, 0, "hole-far: no replan for a far detour");
    assert.ok(mob.nav.path.some((c) => c.x === 5 && c.y === 2 && c.z === 0),
      "hole-far: the stepping route is kept");
    clearNav(mob);
  }
}

console.log("nav-dynamic.test.mjs: ALL PASS");

} // KINDS
