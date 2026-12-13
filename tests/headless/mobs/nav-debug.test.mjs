// Nav-overlay rule: one rule behind every green nav path (cheat target
// debug + soak dispatch). Dry cells read as floor slabs (the face), and
// one green cube (the volume) marks each dry level change on its lower
// cell — the takeoff cell going up, the landing cell going down — 3D
// movers read cubes everywhere, and every wet cell (any float leg: cruise,
// entry, shore/air exit, water landing) reads as a half-height box centred
// on its liquid surface. Only the unconsumed tail (path.slice(nav.index))
// draws, so walked cells disappear at the passage.
// Three-free, `node` direct.
import assert from "node:assert/strict";
import { STONE, WATER } from "../../../src/core/blocks.js";
import { setDimension, resetWorld, setBlock } from "../../../src/core/store.js";
import { LIVESTOCK_SPECS, specCircles, floatTargetY } from "../../../src/mobs/livestock.js";
import { planPath } from "../../../src/mobs/nav.js";
import { createTarget } from "../../../src/mobs/targets.js";
import { clearEntryClaims } from "../../../src/mobs/entry.js";
import {
  NAV_PATH_SLAB, NAV_SHEET_LIFT, NAV_SURF_H, NAV_LEVEL_EPS,
  NAV_OVERLAY_MIN, NAV_OVERLAY_MAX, nextNavCap,
  navCellKind, navCellPose, remainingNavCells, eachNavKind,
} from "../../../src/mobs/nav-debug.js";

function makeMob(x, y, z) {
  const spec = LIVESTOCK_SPECS.pig;
  const shape = specCircles(spec);
  return {
    type: "pig", dim: "over", pos: { x, y, z }, vel: { y: 0 },
    hw: shape.hw, h: shape.h, nose: shape.nose, tail: shape.tail,
    maxDrop: spec.drop ?? 1, alive: true, root: null,
    yaw: 0, yawTarget: 0, target: null, wanderT: 0,
    speed: 1, stuckT: 0, lastX: x, lastZ: z, fallFrom: y,
    lane: null, servoStall: 0, blendFrom: null, blendT: 0,
    roam: null, followLine: null, followCool: 0, turnHold: 0,
    entryScanT: 0, jrng: null, wallFollow: false, oneWide: false,
    tunnelPass: false, inPassage: false, passage: null,
    entryCoolT: 0, entryCoolKey: null,
  };
}

function kindsOf(cells, moves3D = false) {
  const out = [];
  eachNavKind(cells, moves3D, (kind, c) => out.push([kind, c]));
  return out;
}

// --- pure rule: slab holds dry, cube changes dry, surf is wet, slab on
// the hop out of water ---------------------------------------------------
assert.equal(navCellKind(null, { y: 1 }, false), "slab", "first cell reads slab");
assert.equal(navCellKind({ y: 1 }, { y: 1, wet: false }, false), "slab", "dry hold reads slab");
assert.equal(navCellKind({ y: 1 }, { y: 0, wet: false }, false), "cube", "dry step down reads cube");
assert.equal(navCellKind({ y: 1 }, { y: 2, wet: false }, false), "slab", "dry jump-up landing reads slab");
assert.equal(navCellKind({ y: 1 }, { y: 1, wet: false }, false, { y: 2, wet: false }), "cube", "dry step-up takeoff reads cube");
assert.equal(navCellKind(null, { y: 1 }, false, { y: 2 }), "cube", "first cell taking off upward reads cube");
assert.equal(navCellKind({ y: 1 }, { y: 1 }, false, { y: 1 + NAV_LEVEL_EPS / 2 }), "slab", "upward dust stays slab");
assert.equal(navCellKind({ y: 1 }, { y: 1 }, false, { y: 1.5, wet: true, surface: 2 }), "slab", "takeoff into water reads slab (wet cell surfs instead)");
assert.equal(navCellKind({ y: 1 }, { y: 1 + NAV_LEVEL_EPS / 2, wet: false }, false), "slab", "dry dust stays slab");
assert.equal(navCellKind({ y: 1 }, { y: 1, wet: true, surface: 2 }, false), "surf", "wet hold reads surf");
assert.equal(navCellKind({ y: 2 }, { y: 1.5, wet: true, surface: 2 }, false), "surf", "wet change reads surf too");
assert.equal(navCellKind(null, { y: 1.5, wet: true, surface: 2 }, false), "surf", "first wet cell reads surf");
assert.equal(navCellKind({ y: 1.6, wet: true, surface: 2 }, { y: 2, wet: false }, false), "slab", "hop out at surface level reads slab");
assert.equal(navCellKind({ y: 1.6, wet: true, surface: 2 }, { y: 2, wet: false }, false, { y: 3, wet: false }), "cube", "shore landing taking off upward reads cube");
assert.equal(navCellKind({ y: 1.6, wet: true, surface: 2 }, { y: 1, wet: false }, false), "cube", "fall out below the surface reads cube");
assert.equal(navCellKind({ y: 1.6, wet: true, surface: null }, { y: 2, wet: false }, false), "cube", "legacy wet cell without surface falls back to the level rule");
assert.equal(navCellKind({ y: 1 }, { y: 0 }, true), "cube", "3D down reads cube");
assert.equal(navCellKind({ y: 1 }, { y: 1 }, true), "cube", "3D flat reads cube too");
assert.equal(navCellKind({ y: 1 }, { y: 1, wet: true, surface: 2 }, true), "cube", "3D wet reads cube, never surf");
console.log("PASS rule");

// --- pose numbers: slab over the cell floor, cube filling it, surf box
// straddling the liquid surface exactly (no lift: half above, half below)
{
  const s = navCellPose({ x: 3, y: 1, z: 5 }, "slab");
  assert.equal(s.cube, false);
  assert.equal(s.sx, 1);
  assert.ok(Math.abs(s.sy - NAV_PATH_SLAB) < 1e-12);
  assert.ok(Math.abs(s.px - 3.5) < 1e-12 && Math.abs(s.pz - 5.5) < 1e-12);
  assert.ok(Math.abs(s.py - (1 + NAV_SHEET_LIFT + NAV_PATH_SLAB / 2)) < 1e-12);
  const c = navCellPose({ x: 3, y: 1, z: 5 }, "cube");
  assert.equal(c.cube, true);
  assert.ok(Math.abs(c.px - 3.5) < 1e-12 && Math.abs(c.py - 1.5) < 1e-12 && Math.abs(c.pz - 5.5) < 1e-12);
  const f = navCellPose({ x: 3, y: 1.4, z: 5, wet: true, surface: 2 }, "surf");
  assert.equal(f.cube, false);
  assert.ok(Math.abs(f.sy - NAV_SURF_H) < 1e-12, "surf is half-height");
  assert.ok(Math.abs(f.py - 2) < 1e-12, "surf centres exactly on the surface");
  assert.ok(Math.abs(f.px - 3.5) < 1e-12 && Math.abs(f.pz - 5.5) < 1e-12);
  // Legacy wet cell with no surface: falls back to the feet level.
  const g = navCellPose({ x: 3, y: 1.4, z: 5, wet: true, surface: null }, "surf");
  assert.ok(Math.abs(g.py - 1.4) < 1e-12, "surf without surface falls back to feet");
}
console.log("PASS pose");

// --- consumption: only the tail draws ----------------------------------
{
  const mob = { nav: { path: [{ x: 0, y: 1, z: 0 }, { x: 1, y: 1, z: 0 }, { x: 2, y: 0, z: 0 }], index: 1 } };
  assert.deepEqual(remainingNavCells(mob), [{ x: 1, y: 1, z: 0 }, { x: 2, y: 0, z: 0 }], "tail from index");
  assert.deepEqual(remainingNavCells({ nav: null }), [], "no nav draws nothing");
  assert.deepEqual(remainingNavCells({ nav: { path: [{ x: 0, y: 1, z: 0 }] } }),
    [{ x: 0, y: 1, z: 0 }], "missing index draws whole");
}
console.log("PASS consume");

// --- dry sequences: the cube sits on the lower cell of each level change -
{
  const seq = (ys) => kindsOf(ys.map((y, i) => ({ x: i, y, z: 0 }))).map(([k]) => k);
  assert.deepEqual(seq([1, 1, 2, 2]), ["slab", "cube", "slab", "slab"],
    "walk+step up: cube on the takeoff, slab on the landing");
  assert.deepEqual(seq([1, 2, 3, 3]), ["cube", "cube", "slab", "slab"],
    "stair up: cubes on takeoffs, slab on the final tread");
  assert.deepEqual(seq([1, 2, 1]), ["cube", "slab", "cube"],
    "muret: cubes on both lower cells, slab on top");
  assert.deepEqual(seq([3, 2, 1, 1]), ["slab", "cube", "cube", "slab"],
    "stair down: cubes on the landings (unchanged)");
}
console.log("PASS sequences");

// --- sizing: growable, capped ------------------------------------------
assert.equal(nextNavCap(NAV_OVERLAY_MIN, 10), NAV_OVERLAY_MIN, "small need keeps capacity");
assert.ok(nextNavCap(NAV_OVERLAY_MIN, NAV_OVERLAY_MIN + 1) > NAV_OVERLAY_MIN, "long path grows");
assert.equal(nextNavCap(4, NAV_OVERLAY_MAX + 1), NAV_OVERLAY_MAX, "capped at max");
console.log("PASS sizing");

// --- dry flight: cubes exactly on the drops -----------------------------
{
  resetWorld("over");
  setDimension("over");
  clearEntryClaims();
  for (let x = -6; x <= 10; x++) for (let z = -6; z <= 10; z++) {
    const h = x <= 0 ? 4 : x === 1 ? 3 : x === 2 ? 2 : 1;
    for (let y = 0; y < h; y++) setBlock(x, y, z, STONE);
  }
  const mob = makeMob(0.5, 4, 0.5);
  const p = planPath(mob, createTarget("block", { x: 6, y: 0, z: 0 }), { capabilities: { walk: true } });
  assert.ok(p, "stair: a path exists");
  assert.equal(p.moves3D, false);
  const kinds = kindsOf(p.cells, p.moves3D);
  assert.equal(kinds[0][0], "slab", "stair: first cell reads slab");
  assert.ok(kinds.some(([k]) => k === "cube"), "stair: drops read cube");
  assert.ok(kinds.every(([k]) => k !== "surf"), "stair: no wet cells on dry ground");
  for (let i = 0; i < kinds.length; i++) {
    const [k, c] = kinds[i];
    const prev = i === 0 ? null : kinds[i - 1][1];
    assert.equal(k, navCellKind(prev, c, false, kinds[i + 1]?.[1] ?? null), `stair: cell ${i} follows the rule`);
  }
}
console.log("PASS dry-flight");

// --- wet legs: entry, cruise and shore exit all read surf ---------------
{
  resetWorld("over");
  setDimension("over");
  clearEntryClaims();
  for (let x = 0; x <= 12; x++) for (let z = 0; z <= 12; z++) setBlock(x, 0, z, STONE);
  for (let x = 0; x <= 12; x++) for (let z = 0; z <= 12; z++) {
    if (x >= 4 && x <= 8 && z >= 4 && z <= 8) setBlock(x, 1, z, WATER);
    else setBlock(x, 1, z, STONE);
  }
  const mob = makeMob(2.5, 2, 6.5);
  const p = planPath(mob, createTarget("block", { x: 10, y: 1, z: 6 }),
    { capabilities: { walk: true, float: true } });
  assert.ok(p, "pool: a route across the water exists");
  const wet = (c) => c.x >= 4 && c.x <= 8 && c.z >= 4 && c.z <= 8;
  assert.ok(p.cells.some(wet), "pool: the route crosses water");
  const kinds = kindsOf(p.cells, p.moves3D);
  assert.equal(kinds[0][0], "slab", "pool: first dry cell reads slab");
  // Every wet cell reads surf at its own surface — cruise and transitions
  // alike — and the box matches the shore-drop read (half above, half
  // below the surface).
  for (let i = 0; i < kinds.length; i++) {
    const [k, c] = kinds[i];
    const prev = i === 0 ? null : kinds[i - 1][1];
    assert.equal(k, navCellKind(prev, c, false, kinds[i + 1]?.[1] ?? null), `pool: cell ${i} follows the rule`);
    if (c.wet === true) {
      assert.equal(k, "surf", `pool: wet cell ${i} reads surf`);
      assert.ok(c.surface != null, `pool: wet cell ${i} carries its surface`);
      const pose = navCellPose(c, k);
      assert.ok(Math.abs(pose.sy - NAV_SURF_H) < 1e-12, `pool: wet cell ${i} is half-height`);
      assert.ok(Math.abs(pose.py - c.surface) < 1e-12, `pool: wet cell ${i} centres on the surface`);
    }
  }
  assert.ok(kinds.some(([k, c]) => k === "surf" && c.wet === true), "pool: water reads surf");
  // The hop out of the water lands at the surface level and reads flat.
  const exit = kinds.findIndex(([, c], i) => i > 0 && c.wet !== true && kinds[i - 1][1].wet === true);
  assert.ok(exit > 0, "pool: a water exit exists");
  assert.ok(Math.abs(kinds[exit][1].y - kinds[exit - 1][1].surface) < 1e-3, "pool: the exit lands at the surface level");
  assert.equal(kinds[exit][0], "slab", "pool: the hop out reads slab");
  // The entry feet sit below the surface while the box straddles it.
  const edge = kinds.findIndex(([, c], i) => i > 0 && wet(c) && !wet(kinds[i - 1][1]));
  assert.ok(edge > 0, "pool: a water entry exists");
  assert.ok(kinds[edge][1].y < kinds[edge][1].surface - 1e-3, "pool: entry feet sit below the surface");
  const feet = floatTargetY(2, LIVESTOCK_SPECS.pig ? specCircles(LIVESTOCK_SPECS.pig).h : 1);
  assert.ok(Math.abs(kinds[edge][1].surface - 2) < 1e-9, `pool: entry surface is the water top (feet=${feet.toFixed(3)})`);
}
console.log("PASS wet-legs");

// --- fall out: a dry landing below the exited surface reads cube -------
{
  resetWorld("over");
  setDimension("over");
  clearEntryClaims();
  // High banks (top 3) west with a 2-deep pool (surface 3), low ground
  // (top 1) east: the only way to the low target is across the water and
  // off the eastern cliff — a dry landing below the surface.
  for (let x = 0; x <= 14; x++) for (let z = 0; z <= 12; z++) setBlock(x, 0, z, STONE);
  for (let x = 0; x <= 8; x++) for (let z = 0; z <= 12; z++) {
    setBlock(x, 1, z, STONE);
    setBlock(x, 2, z, STONE);
  }
  for (let x = 4; x <= 8; x++) for (let z = 4; z <= 8; z++) {
    setBlock(x, 1, z, WATER);
    setBlock(x, 2, z, WATER);
  }
  const mob = makeMob(2.5, 3, 6.5);
  const p = planPath(mob, createTarget("block", { x: 12, y: 0, z: 6 }),
    { capabilities: { walk: true, float: true } });
  assert.ok(p, "cliff: a route across the water and off the cliff exists");
  const kinds = kindsOf(p.cells, p.moves3D);
  assert.ok(kinds.some(([, c]) => c.wet === true), "cliff: the route crosses water");
  for (let i = 0; i < kinds.length; i++) {
    const [k, c] = kinds[i];
    const prev = i === 0 ? null : kinds[i - 1][1];
    assert.equal(k, navCellKind(prev, c, false, kinds[i + 1]?.[1] ?? null), `cliff: cell ${i} follows the rule`);
  }
  const fall = kinds.findIndex(([, c], i) =>
    i > 0 && c.wet !== true && kinds[i - 1][1].wet === true);
  assert.ok(fall > 0, "cliff: a water exit exists");
  assert.ok(kinds[fall][1].y < kinds[fall - 1][1].surface - 1e-3, "cliff: the exit lands below the surface");
  assert.equal(kinds[fall][0], "cube", "cliff: the fall out reads cube");
}
console.log("PASS fall-out");

console.log("nav-debug.test.mjs: ALL PASS");
