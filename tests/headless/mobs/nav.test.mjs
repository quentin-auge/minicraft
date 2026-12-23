// Navigation planner: cell A* over live voxels. Three-free (the store
// only), node direct. Covers the shortest path, obstacle detours, the
// 1-wide corridor shape, the walker's limits (no step up, at most
// maxDrop down), the no-path refusal, and determinism.
import assert from "node:assert/strict";
import { STONE } from "../../../src/core/blocks.js";
import { setDimension, resetWorld, setBlock } from "../../../src/core/store.js";
import { LIVESTOCK_SPECS, specCircles } from "../../../src/mobs/livestock.js";
import {
  planPath, assignNav, clearNav, pickStrategy, registerTraversalStrategy, NAV_MAX_GOALS,
  beginSearch, stepSearch, searchStatus,
} from "../../../src/mobs/nav.js";
import { createTarget } from "../../../src/mobs/targets.js";
import { generateOverworld } from "../../../src/world/overworld.js";
import { diagonalSweepFree } from "../../../src/mobs/step.js";
import { scanStep as scanStepParity, stairDiagonal } from "../../../src/mobs/stairs.js";

const CAPS = { walk: true };
const FEET = 1;

const KINDS = ["pig", "cow", "cat", "wolf", "villager", "baby_villager"];
let KIND = "pig";
// Unclimbable wall top for the loop kind (floor tops sit at FEET=1):
// beyond feet + dry stepUp (pig/cow top 3, the original 2-high walls).
const wallTopFor = () => Math.max(3, FEET + (LIVESTOCK_SPECS[KIND].stepUp ?? 0) + 1);
function makeMob(x, y, z, yaw = 0, kind = KIND) {
  const spec = LIVESTOCK_SPECS[kind];
  const shape = specCircles(spec);
  return {
    type: kind, dim: "over", pos: { x, y, z }, vel: { y: 0 },
    hw: shape.hw, h: shape.h, nose: shape.nose, tail: shape.tail,
    maxDrop: spec.drop ?? 1, stepUp: spec.stepUp ?? 0, alive: true, root: null,
    floatCapable: true,
    yaw, yawTarget: yaw, target: null, wanderT: 0,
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

function wall(x0, z0, x1, z1, y0 = 1, y1 = 2) {
  for (let x = x0; x <= x1; x++) {
    for (let z = z0; z <= z1; z++) {
      for (let y = y0; y <= y1; y++) setBlock(x, y, z, STONE);
    }
  }
}

function plan(mob, target) {
  return planPath(mob, target, { capabilities: CAPS });
}

function cellNames(cells) {
  return cells.map((c) => `${c.x},${c.y},${c.z}`);
}

// --- strategy registry -------------------------------------------------
assert.ok(pickStrategy({ walk: true }), "walk capability picks the ground strategy");
assert.equal(pickStrategy({ walk: false }), null, "no walk capability: no strategy");
assert.equal(pickStrategy({}), null);
registerTraversalStrategy({
  key: "test-fly",
  capabilities: ["fly"],
  // A 3D strategy: the mob moves through the air, so its path is drawn
  // as cubes, not floor squares.
  moves3D: true,
  neighbors: () => [],
});
assert.ok(pickStrategy({ walk: true, fly: true }), "first registered strategy wins");
// The strategy says how the mob moves: the ground walk is flat, a 3D
// strategy says otherwise.
assert.equal(pickStrategy({ walk: true }).moves3D, false, "the ground walk is flat");
assert.equal(pickStrategy({ fly: true }).moves3D, true, "the 3D strategy moves in 3D");

for (KIND of KINDS) {

// --- straight: the shortest walk ---------------------------------------
resetWorld("over");
setDimension("over");
floor(-6, -6, 10, 10);
{
  const mob = makeMob(0.5, FEET, 0.5);
  const target = createTarget("block", { x: 5, y: 0, z: 0 });
  const p = plan(mob, target);
  assert.ok(p, "straight: a path exists");
  assert.deepEqual(p.goal, { x: 5, y: 1, z: 0 }, "straight: goal is the cell on top of the block");
  assert.deepEqual(p.cells[0], { x: 0, y: 1, z: 0, wet: false, surface: null }, "straight: starts at the mob's cell");
  assert.deepEqual(p.cells[p.cells.length - 1], { x: 5, y: 1, z: 0, wet: false, surface: null });
  assert.equal(p.moves3D, false, "straight: the ground walk plans a flat path");
  // 5 cells across with diagonals allowed: 6 nodes.
  assert.equal(p.cells.length, 6, `straight: shortest path (${p.cells.length} nodes)`);
}

// --- a block lying on the ground: the mob comes beside it ---------------
// The top of the block is a step up, which a walker cannot climb, so the
// contact happens on a lateral face instead.
resetWorld("over");
setDimension("over");
floor(-6, -6, 10, 10);
setBlock(5, 1, 0, STONE);
{
  const mob = makeMob(0.5, FEET, 0.5);
  mob.stepUp = 0; // rig premise: a walker that cannot climb (spec stepUp would plan onto the top tier)
  const target = createTarget("block", { x: 5, y: 1, z: 0 });
  const p = plan(mob, target);
  assert.ok(p, "lying: a path exists");
  assert.equal(p.goal.y, 1, "lying: the goal is at the block's level");
  assert.notDeepEqual(p.goal, { x: 5, y: 2, z: 0 }, "lying: not on top of the block");
  assert.equal(Math.abs(p.goal.x - 5) + Math.abs(p.goal.z - 0), 1,
    "lying: the goal is a lateral cell of the block");
}
// The top tier is tried first: a block flush with the ground is stood on.
resetWorld("over");
setDimension("over");
floor(-6, -6, 10, 10);
{
  const mob = makeMob(0.5, FEET, 0.5);
  const flush = createTarget("block", { x: 5, y: 0, z: 0 });
  const q = plan(mob, flush);
  assert.ok(q, "flush: a path exists");
  assert.deepEqual(q.goal, { x: 5, y: 1, z: 0 }, "flush: the mob stands on the block");
}

// --- obstacle: the detour goes through the only gap --------------------
resetWorld("over");
setDimension("over");
floor(-6, -6, 10, 10);
wall(3, -6, 3, 6, 1, wallTopFor() - 1);
for (let y = 1; y < wallTopFor(); y++) setBlock(3, y, 2, 0); // the gap (one cell wide)
{
  const mob = makeMob(0.5, FEET, 0.5);
  const target = createTarget("block", { x: 6, y: 0, z: 0 });
  const p = plan(mob, target);
  assert.ok(p, "obstacle: a path exists");
  const names = cellNames(p.cells);
  assert.ok(names.includes("3,1,2"), `obstacle: the path uses the gap (${names.join(" ")})`);
  assert.ok(!names.some((n) => n.startsWith("3,1,0")), "obstacle: no wall cell");
}

// --- 1-wide corridor: the path stays cardinal --------------------------
resetWorld("over");
setDimension("over");
floor(-6, -6, 10, 10);
wall(-1, 0, -1, 6, 1, wallTopFor() - 1);
wall(1, 0, 1, 6, 1, wallTopFor() - 1);
{
  const mob = makeMob(0.5, FEET, 0.5);
  const target = createTarget("block", { x: 0, y: 0, z: 6 });
  const p = plan(mob, target);
  assert.ok(p, "corridor: a path exists");
  for (let i = 1; i < p.cells.length; i++) {
    const a = p.cells[i - 1], b = p.cells[i];
    const step = Math.abs(a.x - b.x) + Math.abs(a.z - b.z);
    assert.equal(step, 1, `corridor: cardinal steps only (${a.x},${a.z} -> ${b.x},${b.z})`);
  }
  assert.deepEqual(p.goal, { x: 0, y: 1, z: 6 });
}

// --- no path: a sealed chamber -----------------------------------------
resetWorld("over");
setDimension("over");
floor(-6, -6, 10, 10);
wall(3, -1, 3, 3, 1, wallTopFor() - 1);
wall(7, -1, 7, 3, 1, wallTopFor() - 1);
wall(4, -1, 6, -1, 1, wallTopFor() - 1);
wall(4, 3, 6, 3, 1, wallTopFor() - 1);
{
  const mob = makeMob(0.5, FEET, 0.5);
  const target = createTarget("block", { x: 5, y: 0, z: 1 });
  assert.equal(plan(mob, target), null, "sealed: no path");
}

// --- no step up: a ledge the walker cannot climb -----------------------
resetWorld("over");
setDimension("over");
floor(-6, -6, 10, 10);
wall(3, -6, 3, 10, 1, 1);
{
  const mob = makeMob(0.5, FEET, 0.5);
  mob.stepUp = 0; // rig premise: a walker with no step up (spec stepUp 1 climbs this ledge)
  const target = createTarget("block", { x: 5, y: 0, z: 0 });
  assert.equal(plan(mob, target), null, "ledge: no path for a walker");
}

// --- drop limit: a two-block drop is an air wall -----------------------
resetWorld("over");
setDimension("over");
floor(-6, -6, 10, 10);
const platTop = FEET + (LIVESTOCK_SPECS[KIND].drop ?? 1) + 1;
for (let x = -6; x <= 0; x++) for (let z = -6; z <= 6; z++) {
  for (let y = 1; y < platTop; y++) setBlock(x, y, z, STONE);
}
{
  const mob = makeMob(-3.5, platTop, 0.5);
  const target = createTarget("block", { x: 5, y: 0, z: 0 });
  assert.equal(plan(mob, target), null, `drop ${KIND}: maxDrop+1 down is a wall`);
}

// --- a huge target: only the nearest goals are planned ------------------
// The goal set is read per expanded node, so an enormous target would
// make the search explode: the plan keeps the goals nearest the mob.
{
  resetWorld("over");
  setDimension("over");
  floor(-10, -10, 230, 230);
  const cells = [];
  for (let x = 20; x < 220; x++) {
    for (let z = 20; z < 220; z++) cells.push({ x, y: 0, z });
  }
  const mob = makeMob(0.5, FEET, 0.5);
  const target = createTarget("volume", { cells });
  const p = plan(mob, target);
  assert.ok(p, "huge: a path exists");
  assert.ok(p.goalCells.length <= NAV_MAX_GOALS, `huge: the goals are capped (${p.goalCells.length})`);
  assert.ok(p.goalCells.length < cells.length, "huge: the cap kicked in");
  // The kept goals are the ones nearest the mob: the far corner of the
  // target is dropped, the near one is kept.
  let maxGoal = 0;
  for (const g of p.goalCells) maxGoal = Math.max(maxGoal, Math.hypot(g.x - 0.5, g.z - 0.5));
  const maxTarget = Math.hypot(219 - 0.5, 219 - 0.5);
  assert.ok(maxGoal < maxTarget, `huge: the far goals are dropped (${maxGoal.toFixed(0)})`);
  let minGoal = Infinity;
  for (const g of p.goalCells) minGoal = Math.min(minGoal, Math.hypot(g.x - 0.5, g.z - 0.5));
  assert.ok(minGoal < 40, `huge: the near goals are kept (${minGoal.toFixed(0)})`);
}

// --- diagonal sweep: the sweep veto guards FLAT diagonals -------------
// A 1-wide column rising through the swept band beside lower treads: the
// flat diagonal through the column flank is refused (a pinch). A
// level-CHANGING diagonal is governed by stairDiagonal instead (the
// shared scan/planner rule): flanks at or below the takeoff never
// intersect the body crossing at feet level, so the drop may cut the
// corner diagonally — priced at its executed length √2, it beats the
// cardinal pair and the plan takes it.
resetWorld("over");
setDimension("over");
for (const [x, z, s] of [[0, 0, 5], [0, 1, 5], [1, 0, 5], [1, 1, 4], [2, 1, 4], [3, 1, 4]]) {
  for (let y = s - 1; y >= 0; y--) setBlock(x, y, z, STONE);
}
{
  const mob = makeMob(0.5, 5, 0.5);
  // The corner-cutting diagonal is refused: the column flank stands in
  // the swept band.
  assert.equal(diagonalSweepFree(mob, 0, 0, 5, 1, 1, 4), false,
    "sweep: the diagonal through the column flank is refused");
  // Void corners never block: open ground stays diagonal.
  assert.equal(diagonalSweepFree(mob, 10, 10, 1, 11, 11, 1), true,
    "sweep: an open diagonal stays legal");
  const target = createTarget("block", { x: 2, y: 3, z: 1 });
  const p = plan(mob, target);
  assert.ok(p, "sweep: a path exists around the column");
  assert.deepEqual(cellNames(p.cells), ["0,5,0", "1,5,0", "2,4,1"],
    "sweep: the level-changing diagonal drops past the column flank (stairDiagonal's rule, at its executed cost)");
  for (let i = 1; i < p.cells.length; i++) {
    const a = p.cells[i - 1], b = p.cells[i];
    if (Math.abs(b.x - a.x) === 1 && Math.abs(b.z - a.z) === 1 && b.y === a.y) {
      assert.ok(diagonalSweepFree(mob, a.x, a.z, a.y, b.x, b.z, b.y),
        `sweep: flat diagonal ${a.x},${a.z}->${b.x},${b.z} clears the corner squares`);
    }
    if (Math.abs(b.x - a.x) === 1 && Math.abs(b.z - a.z) === 1 && b.y !== a.y) {
      assert.ok(stairDiagonal(mob, a.x, a.z, b.x - a.x, b.z - a.z, a.y),
        `sweep: level-changing diagonal ${a.x},${a.z}->${b.x},${b.z} is a legal stair diagonal`);
    }
  }
}

// --- resumable search: zero-ms slices find the single-shot plan ------
resetWorld("over");
setDimension("over");
floor(-2, -10, 72, 10);
wall(18, -10, 18, 8);
wall(34, -9, 34, 10);
wall(50, -10, 50, 8);
{
  const mob = makeMob(4.5, FEET, 0.5);
  const target = createTarget("block", { x: 66, y: 0, z: 0 });
  const opts = { capabilities: CAPS, maxRadius: Infinity, maxNodes: 60000 };
  const ref = planPath(mob, target, opts);
  assert.ok(ref, "resume: the single-shot plan exists");
  // Zero-ms slices: every step suspends after its expansions, so the
  // suspension count is maze-sized, never timer-sized — deterministic on
  // any machine fast enough to run the suite.
  const search = beginSearch(mob, target, opts);
  let steps = 0;
  let status = searchStatus(search);
  while (status === "suspended" && steps < 10000) {
    stepSearch(search, 0);
    status = searchStatus(search);
    steps++;
  }
  assert.ok(steps > 0, `resume: the search suspended (${steps} slices)`);
  assert.equal(status, "found", `resume: slices find the plan (got ${status})`);
  assert.deepEqual(search.plan.cells, ref.cells, "resume: the sliced plan equals the single-shot plan");
  assert.deepEqual(search.plan.goal, ref.goal, "resume: the same goal cell");
}

// --- determinism -------------------------------------------------------
resetWorld("over");
setDimension("over");
floor(-6, -6, 10, 10);
wall(3, -6, 3, 6, 1, 2);
{
  const mob = makeMob(0.5, FEET, 0.5);
  const target = createTarget("block", { x: 7, y: 0, z: 1 });
  const a = plan(mob, target);
  const b = plan(mob, target);
  assert.deepEqual(cellNames(a.cells), cellNames(b.cells), "determinism: same path twice");
}

// --- assignment: the plan latches on the mob --------------------------
resetWorld("over");
setDimension("over");
floor(-6, -6, 10, 10);
{
  const mob = makeMob(0.5, FEET, 0.5);
  const target = createTarget("block", { x: 4, y: 0, z: 0 });
  const p = assignNav(mob, target, { capabilities: CAPS });
  assert.ok(p, "assign: a path exists");
  assert.ok(mob.nav, "assign: the nav state latches");
  assert.equal(mob.nav.path.length, p.cells.length);
  clearNav(mob);
  assert.equal(mob.nav, null, "clear: the nav state drops");
  // No path: the assignment refuses and leaves no nav state behind.
  const sealed = createTarget("block", { x: 4, y: 40, z: 0 });
  assert.equal(assignNav(mob, sealed, { capabilities: CAPS }), null, "assign: refused");
  assert.equal(mob.nav, null, "assign: refusal leaves no nav state");
  // No walk capability: no strategy, no path.
  assert.equal(assignNav(mob, target, { capabilities: {} }), null, "assign: no strategy, no path");
}

// --- a staircase: the plan descends the treads, and a mob at a tread
// lip still plans (its centre hangs over the next cell while the feet
// stand on the tread behind — the plan starts from the cell that holds
// it up, never from thin air).
{
  resetWorld("over");
  setDimension("over");
  // A flight: the platform at 4, then treads at 3, 2 and 1.
  for (let x = -6; x <= 10; x++) for (let z = -6; z <= 10; z++) {
    const h = x <= 0 ? 4 : x === 1 ? 3 : x === 2 ? 2 : 1;
    for (let y = 0; y < h; y++) setBlock(x, y, z, STONE);
  }
  const mob = makeMob(0.5, 4, 0.5);
  const target = createTarget("block", { x: 6, y: 0, z: 0 });
  const p = plan(mob, target);
  assert.ok(p, "stair: the plan descends the flight");
  const levels = p.cells.map((c) => c.y);
  assert.ok(Math.min(...levels) < 4, `stair: the plan goes down (${Math.min(...levels)})`);
  // A mob straddling the lip of the first tread: the centre already
  // hangs over the lower cell, the feet still stand on the tread.
  const lip = makeMob(1.05, 4, 0.5);
  const p2 = plan(lip, target);
  assert.ok(p2, "stair: a mob at a tread lip still plans");
  assert.equal(p2.cells[0].y, 4, "stair: the plan starts from the tread that supports the mob");
}
// --- long range: no fixed fine radius cap --------------------------------
// Seed 9 across the map: mob (-81,34,91) -> block (66,34,-95) is ~237 m —
// past the old shipped 192 m search disc, which refused it ("No Path")
// while a route exists. The radius now follows the target distance; the
// node budget stays the only hard bound.
{
  resetWorld("over");
  setDimension("over");
  generateOverworld(9);
  const mob = makeMob(-80.5, 34, 91.5);
  const target = createTarget("block", { x: 66, y: 34, z: -95 });
  const p = plan(mob, target);
  assert.ok(p, "longrange: a path exists past 192 m");
  assert.deepEqual(p.cells[0], { x: -81, y: 34, z: 91, wet: false, surface: null },
    "longrange: starts at the mob's cell");
  assert.ok(p.cells.length > 192, `longrange: the route is longer than the old cap (${p.cells.length} cells)`);
  // The side goal is a lateral neighbour of the block at its level (the
  // exact neighbour is path tie-breaking terrain, kind-dependent).
  assert.ok(Math.abs(p.goal.x - 66) + Math.abs(p.goal.z - (-95)) === 1 && p.goal.y === 34,
    `longrange ${KIND}: the side goal beside the block (got ${JSON.stringify(p.goal)})`);
  assert.equal(p.tier, 1, "longrange: reached on the side tier");
}
// --- diagonal pinch: two blocks touching at an edge are not a doorway ---
// Cubes at (1,0) and (0,1) touch at the shared corner point: the
// diagonal (0,0)->(1,1) squeezes between their touching edges with
// zero clearance — the body (hw 0.32) cannot pass. Both strategies
// must refuse that diagonal (the corners only walk as standable tops,
// which is not the axis-separated case) and route around; in open
// field the same diagonal stays legal.
{
  const CAPSF = { walk: true, float: true };
  function pinchScene(blocks) {
    resetWorld("over");
    setDimension("over");
    floor(-4, -4, 6, 6);
    for (const [x, z] of blocks) setBlock(x, 1, z, STONE);
    const mob = makeMob(0.5, FEET, 0.5);
    mob.stepUp = 1;
    return { mob, target: createTarget("block", { x: 3, y: 0, z: 3 }) };
  }
  const throughPinch = (p) => p.cells.some((c, i) =>
    i && c.x === 1 && c.z === 1 && p.cells[i - 1].x === 0 && p.cells[i - 1].z === 0);
  const assertSweepsClear = (mob, p, label) => {
    for (let i = 1; i < p.cells.length; i++) {
      const a = p.cells[i - 1], b = p.cells[i];
      if (Math.abs(b.x - a.x) === 1 && Math.abs(b.z - a.z) === 1) {
        assert.ok(diagonalSweepFree(mob, a.x, a.z, a.y, b.x, b.z, b.y),
          `${label}: diagonal ${a.x},${a.z}->${b.x},${b.z} clears the corner squares`);
      }
    }
  };
  for (const [label, caps] of [["walk", CAPS], ["walk+float", CAPSF]]) {
    {
      const { mob, target } = pinchScene([[1, 0], [0, 1]]);
      assert.equal(diagonalSweepFree(mob, 0, 0, FEET, 1, 1, FEET), false,
        `pinch ${label}: the sweep itself refuses the pinch (precondition)`);
      const p = planPath(mob, target, { capabilities: caps });
      assert.ok(p, `pinch ${label}: a route around exists`);
      assert.ok(!throughPinch(p), `pinch ${label}: never squeezes between the diagonal blocks`);
      assertSweepsClear(mob, p, `pinch ${label}`);
    }
    {
      const { mob, target } = pinchScene([[1, 0]]);
      const p = planPath(mob, target, { capabilities: caps });
      assert.ok(p, `pinch-one ${label}: a route around exists`);
      assert.ok(!throughPinch(p), `pinch-one ${label}: never cuts the single block's corner`);
      assertSweepsClear(mob, p, `pinch-one ${label}`);
    }
    {
      const { mob, target } = pinchScene([]);
      const p = planPath(mob, target, { capabilities: caps });
      assert.ok(p, `pinch-open ${label}: a route exists`);
      assert.ok(throughPinch(p), `pinch-open ${label}: open-field diagonal stays legal`);
    }
  }
}
console.log("nav.test.mjs: PASS diagonal-pinch");

console.log("nav.test.mjs: PASS stair-plan + long-range");

// --- step up/down parity: the plan climbs what the step scan draws ---
// Climbers (stepUp 1): straight hills with 1/2/3-long treads plan up and
// down, a void-flank diagonal plans straight through the corner (the old
// rule refused every diagonal rise), and what neither can take — a 2-deep
// pit, a +2 wall — refuses on both sides.
function hillHeights(L) {
  const h = {};
  for (let i = 0; i < 3; i++) {
    for (let k = 0; k < L; k++) h[`${3 + i * L + k},0`] = 5 + i;
  }
  return h;
}
function buildHill(L, floorH = 4) {
  resetWorld("over");
  setDimension("over");
  for (let x = -8; x <= 8 + 3 * L; x++) for (let z = -6; z <= 6; z++) {
    const s = hillHeights(L)[`${x},0`] ?? floorH;
    for (let y = 0; y < s; y++) setBlock(x, y, z, STONE);
  }
}
for (const L of [1, 2, 3]) {
  // Up: mob at the foot, target block on the top tread.
  buildHill(L);
  const topX = 3 + 3 * L - 1;
  const up = makeMob(0.5, 4, 0.5, Math.PI / 2);
  up.stepUp = 1;
  const upTarget = createTarget("block", { x: topX, y: 6, z: 0 });
  const upPlan = plan(up, upTarget);
  assert.ok(upPlan, `parity L=${L}: the plan climbs the hill`);
  assert.equal(Math.max(...upPlan.cells.map((c) => c.y)), 7, `parity L=${L}: the plan reaches the top`);
  assert.ok(scanStepParity(up) != null, `parity L=${L}: the step scan draws the climb too`);
  // Down: mob on the top tread, target block at the foot.
  const down = makeMob(topX + 0.5, 7, 0.5, -Math.PI / 2);
  down.stepUp = 1;
  const downTarget = createTarget("block", { x: 0, y: 3, z: 0 });
  const downPlan = plan(down, downTarget);
  assert.ok(downPlan, `parity L=${L}: the plan descends the hill`);
  assert.equal(Math.min(...downPlan.cells.map((c) => c.y)), 4, `parity L=${L}: the plan reaches the foot`);
}
{
  // Void-flank diagonal rise: only the diagonal goes (both orthogonals
  // are void), the yellow sweep walks it — the plan must route straight
  // through, not around and not refuse.
  resetWorld("over");
  setDimension("over");
  for (let y = 0; y < 4; y++) setBlock(0, y, 0, STONE);
  for (let y = 0; y < 5; y++) { setBlock(1, y, 1, STONE); setBlock(2, y, 1, STONE); }
  const mob = makeMob(0.5, 4, 0.5, Math.PI / 4);
  mob.stepUp = 1;
  assert.ok(scanStepParity(mob) != null, "parity diag-up: the step scan draws the sweep");
  const p = plan(mob, createTarget("block", { x: 2, y: 4, z: 1 }));
  assert.ok(p, "parity diag-up: the plan exists");
  assert.deepEqual(p.cells.map((c) => [c.x, c.y, c.z]),
    [[0, 4, 0], [1, 5, 1], [2, 5, 1]], "parity diag-up: the plan crosses straight through");
  // And back down the same way.
  const back = makeMob(2.5, 5, 1.5, -3 * Math.PI / 4);
  back.stepUp = 1;
  const p2 = plan(back, createTarget("block", { x: 0, y: 3, z: 0 }));
  assert.ok(p2, "parity diag-down: the plan exists");
}
{
  // Refusals both sides agree on: a 2-deep pit (no way back up) and a +2
  // wall (past the stepUp window) plan nothing and draw nothing.
  resetWorld("over");
  setDimension("over");
  for (let x = -6; x <= 10; x++) for (let z = -6; z <= 6; z++) {
    const s = (x === 3 && z === 0) ? 2 : 4;
    for (let y = 0; y < s; y++) setBlock(x, y, z, STONE);
  }
  const pit = makeMob(0.5, 4, 0.5, Math.PI / 2);
  pit.stepUp = 1; pit.maxDrop = 1; // the section's 1/1-climber premise (a cat's drop 5 walks this pit)
  assert.equal(plan(pit, createTarget("block", { x: 3, y: 1, z: 0 })), null, "parity pit: no plan into a 2-deep pit");
  assert.equal(scanStepParity(pit), null, "parity pit: no step draw either");
  for (let z = -6; z <= 6; z++) for (let y = 4; y < 6; y++) setBlock(5, y, z, STONE); // +2 wall, no bypass
  const wall = makeMob(4.5, 4, 0.5, Math.PI / 2);
  wall.stepUp = 1; wall.maxDrop = 1; // the section's 1/1-climber premise
  assert.equal(plan(wall, createTarget("block", { x: 7, y: 3, z: 0 })), null, "parity wall: no plan over a +2 wall");
  assert.equal(scanStepParity(wall), null, "parity wall: no step draw either");
}
console.log("nav.test.mjs: PASS step-parity");

// --- geometric cost: steps are not surcharged ---------------------------
// The shipped cost law is purely geometric (1 / √2 plus the stair
// detour): a level change costs its walk length only, so the planner
// always takes the shortest route — over a 1-high muret or through a
// 1-deep trench whenever that beats the flat way round, and through
// the sealed cases alike. There is no step surcharge to trade against.
{
  const lvlChanges = (cells) => cells.reduce((n, c, i) => n + (i && c.y !== cells[i - 1].y ? 1 : 0), 0);
  const geomLen = (cells) => {
    let s = 0;
    for (let i = 1; i < cells.length; i++) {
      const dx = Math.abs(cells[i].x - cells[i - 1].x), dz = Math.abs(cells[i].z - cells[i - 1].z);
      s += dx && dz ? Math.SQRT2 : 1;
    }
    return s;
  };
  function muretScene(E) {
    resetWorld("over");
    setDimension("over");
    floor(-4, -14, 12, 14);
    wall(3, -E, 3, E, 1, 1);
    const mob = makeMob(0.5, FEET, 0.5);
    mob.stepUp = 1;
    return { mob, target: createTarget("block", { x: 6, y: 0, z: 0 }) };
  }
  function trenchScene(E) {
    resetWorld("over");
    setDimension("over");
    floor(-4, -14, 12, 14, 0);
    floor(-4, -14, 12, 14, 1);
    for (let z = -E; z <= E; z++) setBlock(3, 1, z, 0);
    const mob = makeMob(0.5, 2, 0.5);
    mob.stepUp = 1;
    return { mob, target: createTarget("block", { x: 6, y: 1, z: 0 }) };
  }
  for (const E of [3, 8, 12, 14]) {
    const { mob, target } = muretScene(E);
    const p = plan(mob, target);
    assert.ok(p, `muret E=${E}: a path exists`);
    assert.equal(lvlChanges(p.cells), 2, `muret E=${E}: over the top is the shortest way`);
    assert.ok(p.cells.some((c) => c.x === 3 && c.y === 2), `muret E=${E}: over the muret top`);
    assert.ok(Math.abs(p.cost - geomLen(p.cells)) < 1e-9,
      `muret E=${E}: cost is purely geometric (${p.cost.toFixed(2)})`);
  }
  for (const E of [2, 8, 12, 14]) {
    const { mob, target } = trenchScene(E);
    const p = plan(mob, target);
    assert.ok(p, `trench E=${E}: a path exists`);
    assert.equal(lvlChanges(p.cells), 2, `trench E=${E}: through the trench is the shortest way`);
    assert.equal(Math.min(...p.cells.map((c) => c.y)), 1, `trench E=${E}: through the trench`);
    assert.ok(Math.abs(p.cost - geomLen(p.cells)) < 1e-9,
      `trench E=${E}: cost is purely geometric (${p.cost.toFixed(2)})`);
  }
  {
    // A tight node budget on a long sealed crossing still finds the
    // route (the capped tier retries once with the deep-entry penalty
    // stripped; with purely geometric costs the guided search finds
    // the crossing directly).
    resetWorld("over");
    setDimension("over");
    floor(-30, -40, 30, 40);
    wall(0, -40, 0, 40, 1, 1);
    const mob = makeMob(-5.5, FEET, 0.5);
    mob.stepUp = 1;
    const st = {};
    const p = planPath(mob, createTarget("block", { x: 15, y: 0, z: 0 }),
      { capabilities: CAPS, maxNodes: 300, stats: st });
    assert.ok(p, "cap: the crossing is found past a tight budget");
    assert.equal(lvlChanges(p.cells), 2, "cap: over the muret, up+down");
    assert.ok(Math.abs(p.cost - geomLen(p.cells)) < 1e-9,
      `cap: cost is purely geometric (${p.cost.toFixed(1)})`);
    assert.equal(st.capped, false, "cap: no capped verdict survives a found crossing");
  }
  {
    // Tier exception pinned: goal tiers are sequential (on top of the
    // target first), so cost never compares across tiers — a climber
    // still mounts a 1-high target block (tier 0) even though a flat
    // lateral contact (tier 1) exists. The tier defines the arrival.
    resetWorld("over");
    setDimension("over");
    floor(-6, -6, 10, 10);
    setBlock(5, 1, 0, STONE);
    const mob = makeMob(0.5, FEET, 0.5);
    mob.stepUp = 1;
    const p = plan(mob, createTarget("block", { x: 5, y: 1, z: 0 }));
    assert.ok(p, "tier: a path exists");
    assert.equal(p.tier, 0, "tier: on-top contact wins over the flat lateral tier");
    assert.deepEqual(p.goal, { x: 5, y: 2, z: 0 }, "tier: the mob stands on the block");
  }
}
console.log("nav.test.mjs: PASS geometric-cost");

console.log("nav.test.mjs: ALL PASS");

} // KINDS
