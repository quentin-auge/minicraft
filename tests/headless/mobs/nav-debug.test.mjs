// Nav-overlay rule: one rule behind every green nav path (cheat target
// debug + soak dispatch). Dry cells read as floor slabs (the face), and
// one green cube (the volume) marks each dry level change on its lower
// cell — the takeoff cell going up, the landing cell going down — 3D
// movers read cubes everywhere, and every wet cell (any float leg: cruise,
// entry, shore/air exit, water landing) reads as a half-height box centred
// on its liquid surface. Only the unconsumed tail (path.slice(nav.index))
// draws, so walked cells disappear at the passage.
// Three-free, `node` direct.
import { KINDS } from "./kinds.mjs";
import assert from "node:assert/strict";
import { STONE, WATER } from "../../../src/core/blocks.js";
import { setDimension, resetWorld, setBlock } from "../../../src/core/store.js";
import { LIVESTOCK_SPECS, specCircles, floatTargetY } from "../../../src/mobs/livestock.js";
import { planPath, wetTerminalCapY } from "../../../src/mobs/nav.js";
import { createTarget } from "../../../src/mobs/targets.js";
import { clearEntryClaims } from "../../../src/mobs/entry.js";
import {
  NAV_PATH_SLAB, NAV_SHEET_LIFT, NAV_SURF_H, NAV_LEVEL_EPS,
  NAV_OVERLAY_MIN, NAV_OVERLAY_MAX, nextNavCap,
  navCellKind, navCellSpan, navCellPose, remainingNavCells, eachNavKind, navEntryRefY,
} from "../../../src/mobs/nav-debug.js";

function makeMob(kind, x, y, z) {
  const spec = LIVESTOCK_SPECS[kind];
  const shape = specCircles(spec);
  return {
    type: kind, dim: "over", pos: { x, y, z }, vel: { y: 0 },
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

function kindsOf(cells, moves3D = false, startY = null, goalCapY = null) {
  const out = [];
  eachNavKind(cells, moves3D, (kind, c, span) => out.push([kind, c, span]), { startY, goalCapY });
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
// Tall legs (> 1 block) read 'vol' with the full span on the same cells.
assert.equal(navCellKind({ y: 1 }, { y: 1 }, false, { y: 4 }), "vol", "tall jump-up takeoff reads vol");
assert.deepEqual(navCellSpan({ y: 1 }, { y: 1 }, { y: 4 }), { lo: 1, hi: 4 }, "jump-up span is the whole height");
assert.equal(navCellKind({ y: 4 }, { y: 1 }, false), "vol", "tall drop landing reads vol");
assert.deepEqual(navCellSpan({ y: 4 }, { y: 1 }), { lo: 1, hi: 4 }, "drop span is the whole height");
assert.equal(navCellKind({ y: 5.3, wet: true, surface: 6 }, { y: 2, wet: false }, false), "vol", "fall out below the surface reads vol");
assert.deepEqual(navCellSpan({ y: 5.3, wet: true, surface: 6 }, { y: 2, wet: false }), { lo: 2, hi: 6 }, "fall-out span runs to the surface");
assert.equal(navCellKind({ y: 2, wet: false }, { y: 6.3, wet: true, surface: 7 }, false), "vol", "tall column entry reads vol");
assert.deepEqual(navCellSpan({ y: 2, wet: false }, { y: 6.3, wet: true, surface: 7 }), { lo: 2, hi: 7 }, "column-rise span runs bank to surface");
assert.equal(navCellKind({ y: 5.3, wet: true, surface: 6 }, { y: 5.3, wet: true, surface: 6 }, false), "surf", "cruise at one surface stays surf");
assert.equal(navCellSpan({ y: 5.3, wet: true, surface: 6 }, { y: 5.3, wet: true, surface: 6 }), null, "cruise spans nothing");
assert.equal(navCellKind({ y: 1.3, wet: true, surface: 2 }, { y: 2.3, wet: true, surface: 3 }, false), "surf", "one-surface transfer stays surf");
assert.equal(navCellKind({ y: 1.3, wet: true, surface: 2 }, { y: 5.3, wet: true, surface: 6 }, false), "vol", "tall surface transfer reads vol");
assert.equal(navCellKind(null, { y: 2.3, wet: true, surface: 9 }, false, null, 2), "vol", "deep start reads vol from the real feet level");
assert.deepEqual(navCellSpan(null, { y: 2.3, wet: true, surface: 9 }, null, 2), { lo: 2, hi: 9 }, "deep-start span is the remaining rise");
assert.equal(navCellKind(null, { y: 2.3, wet: true, surface: 9 }, false), "surf", "deep start without a start level stays surf");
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
  const v = navCellPose({ x: 3, y: 2, z: 5 }, "vol", { lo: 2, hi: 6 });
  assert.equal(v.cube, false, "vol scales like a slab");
  assert.ok(Math.abs(v.sy - 4) < 1e-12 && Math.abs(v.py - 4) < 1e-12, "vol stretches over the whole span");
  assert.ok(Math.abs(v.px - 3.5) < 1e-12 && Math.abs(v.pz - 5.5) < 1e-12);
}
console.log("PASS pose");

// --- consumption: only the tail draws ----------------------------------
{
  const mob = { nav: { path: [{ x: 0, y: 1, z: 0 }, { x: 1, y: 1, z: 0 }, { x: 2, y: 0, z: 0 }], index: 1 } };
  assert.deepEqual(remainingNavCells(mob), [{ x: 1, y: 1, z: 0 }, { x: 2, y: 0, z: 0 }], "tail from index");
  assert.deepEqual(remainingNavCells({ nav: null }), [], "no nav draws nothing");
  assert.deepEqual(remainingNavCells({ nav: { path: [{ x: 0, y: 1, z: 0 }] } }),
    [{ x: 0, y: 1, z: 0 }], "missing index draws whole");
  // Point index with a wet entry expansion: two points tag cell 1, so
  // both point positions slice the tail at cell 1 (no early vanish of
  // the column while the mob is still entering it).
  const path = [{ x: 0, y: 1, z: 0 }, { x: 1, y: 5.5, z: 0, wet: true, surface: 6 }, { x: 2, y: 0, z: 0 }];
  const points = [{ cell: 0 }, { cell: 1 }, { cell: 1 }, { cell: 2 }];
  assert.deepEqual(remainingNavCells({ nav: { path, points, index: 1 } }), path.slice(1),
    "entry-point index slices by its cell tag");
  assert.deepEqual(remainingNavCells({ nav: { path, points, index: 2 } }), path.slice(1),
    "ride-point index slices by its cell tag");
  assert.deepEqual(remainingNavCells({ nav: { path, points, index: 3 } }), path.slice(2),
    "past the ride point the cell is consumed");
}
console.log("PASS consume-points");

// --- entry reference: the one wet-entry level read -----------------------
{
  assert.equal(navEntryRefY({ y: 2 }, { y: 5.5, wet: true, surface: 6 }), 2,
    "dry predecessor: entry at its feet level");
  assert.equal(navEntryRefY({ y: 5.5, wet: true, surface: 6 }, { y: 2.5, wet: true, surface: 3 }), 6,
    "wet predecessor: entry at its surface");
  assert.equal(navEntryRefY({ y: 5.5, wet: true, surface: null }, { y: 2.5, wet: true, surface: 3 }), 5.5,
    "legacy wet predecessor without surface falls back to feet");
  assert.equal(navEntryRefY({ y: 11.06, wet: true, surface: 12, lidded: true }, { y: 12.66, wet: true, surface: 13 }), 11.06,
    "lidded predecessor: entry at its drift ride, not its surface");
  const rise = kindsOf([
    { x: 0, y: 11.06, z: 0, wet: true, surface: 12, lidded: true },
    { x: 1, y: 12.66, z: 0, wet: true, surface: 13 },
  ]);
  assert.equal(rise[1][0], "vol", "lid-end rise: a +1 surface past a lid reads vol from the drift ride");
  assert.deepEqual([rise[1][2].lo, rise[1][2].hi], [11.06, 13], "lid-end rise: span runs drift ride to the new surface");
  assert.equal(navEntryRefY(null, { y: 5.5, wet: true, surface: 6 }, 2), 2,
    "tail head reads the caller's start level");
  assert.equal(navEntryRefY(null, { y: 5.5, wet: true, surface: 6 }), null,
    "tail head without a start level reads null");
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
  assert.deepEqual(seq([1, 4, 4]), ["vol", "slab", "slab"],
    "tall jump up: one vol on the takeoff spanning the height");
  assert.deepEqual(seq([4, 1, 1]), ["slab", "vol", "slab"],
    "tall drop: one vol on the landing spanning the height");
}
console.log("PASS sequences");

// --- sizing: growable, capped ------------------------------------------
assert.equal(nextNavCap(NAV_OVERLAY_MIN, 10), NAV_OVERLAY_MIN, "small need keeps capacity");
assert.ok(nextNavCap(NAV_OVERLAY_MIN, NAV_OVERLAY_MIN + 1) > NAV_OVERLAY_MIN, "long path grows");
assert.equal(nextNavCap(4, NAV_OVERLAY_MAX + 1), NAV_OVERLAY_MAX, "capped at max");
console.log("PASS sizing");

for (const KIND of KINDS) {
// --- dry flight: cubes exactly on the drops -----------------------------
{
  resetWorld("over");
  setDimension("over");
  clearEntryClaims();
  for (let x = -6; x <= 10; x++) for (let z = -6; z <= 10; z++) {
    const h = x <= 0 ? 4 : x === 1 ? 3 : x === 2 ? 2 : 1;
    for (let y = 0; y < h; y++) setBlock(x, y, z, STONE);
  }
  const mob = makeMob(KIND, 0.5, 4, 0.5);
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
  const mob = makeMob(KIND, 2.5, 2, 6.5);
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
  const mob = makeMob(KIND, 2.5, 3, 6.5);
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
  assert.equal(kinds[fall][0], "vol", "cliff: the fall out reads vol (taller than one block)");
  const fspan = navCellSpan(kinds[fall - 1][1], kinds[fall][1]);
  assert.ok(fspan && fspan.lo === kinds[fall][1].y && fspan.hi === kinds[fall - 1][1].surface,
    `cliff: the fall spans landing to surface (${JSON.stringify(fspan)})`);
}
console.log("PASS fall-out");

// --- tall dry jump/drop through the real planner (synthetic jumper) -----
{
  resetWorld("over");
  setDimension("over");
  clearEntryClaims();
  for (let x = -4; x <= 12; x++) for (let z = -2; z <= 4; z++) setBlock(x, 0, z, STONE);
  for (let x = 3; x <= 12; x++) for (let z = -2; z <= 4; z++) {
    setBlock(x, 1, z, STONE); setBlock(x, 2, z, STONE); setBlock(x, 3, z, STONE);
  } // platform top 4 east of x3; west ground top 1: a +3 riser
  const mob = makeMob(KIND, 0.5, 1, 1.5);
  mob.stepUp = 3; mob.maxDrop = 4;
  const p = planPath(mob, createTarget("block", { x: 8, y: 3, z: 1 }), { capabilities: { walk: true } });
  assert.ok(p, "tall-jump: the +3 riser plans for a stepUp-3 mob");
  const kinds = kindsOf(p.cells, p.moves3D);
  const take = kinds.findIndex(([k], i) => k === "vol");
  assert.ok(take >= 0, "tall-jump: the takeoff reads vol");
  assert.deepEqual([kinds[take][2].lo, kinds[take][2].hi], [1, 4], "tall-jump: span is the whole riser");
  const mob2 = makeMob(KIND, 8.5, 4, 1.5);
  mob2.stepUp = 3; mob2.maxDrop = 4;
  const p2 = planPath(mob2, createTarget("block", { x: 0, y: 0, z: 1 }), { capabilities: { walk: true } });
  assert.ok(p2, "tall-drop: the −3 fall plans within maxDrop 4");
  const kinds2 = kindsOf(p2.cells, p2.moves3D);
  const land = kinds2.findIndex(([k]) => k === "vol");
  assert.ok(land >= 0, "tall-drop: the landing reads vol");
  assert.deepEqual([kinds2[land][2].lo, kinds2[land][2].hi], [1, 4], "tall-drop: span is the whole fall");
}
console.log("PASS tall-dry");

// --- liquid column: entry vol alone, cruise surf, shore slab ------------
{
  resetWorld("over");
  setDimension("over");
  clearEntryClaims();
  for (let x = 0; x <= 12; x++) for (let z = 0; z <= 6; z++) {
    setBlock(x, 0, z, STONE);
    if (x <= 4) setBlock(x, 1, z, STONE); // west bank, top 2
    if (x === 5) for (let y = 1; y <= 5; y++) setBlock(x, y, z, WATER); // column, surface 6
    if (x >= 6) for (let y = 1; y <= 5; y++) setBlock(x, y, z, STONE); // east bank, top 6
  }
  const mob = makeMob(KIND, 2.5, 2, 3.5);
  const p = planPath(mob, createTarget("block", { x: 9, y: 5, z: 3 }), { capabilities: { walk: true, float: true } });
  assert.ok(p, "column: a route over the column exists");
  const kinds = kindsOf(p.cells, p.moves3D);
  const vi = kinds.findIndex(([k]) => k === "vol");
  assert.ok(vi >= 0 && kinds[vi][1].wet === true, "column: the entry cell reads vol");
  assert.deepEqual([kinds[vi][2].lo, kinds[vi][2].hi], [2, 6], "column: span runs bank feet to surface");
  assert.equal(kinds.length, p.cells.length, "column: one visit per cell — the vol stands alone, no surface cap");
  assert.ok(kinds[vi + 1][1] !== kinds[vi][1], "column: the next visit is the next cell, not a surf on the vol cell");
  const exit = kinds.findIndex(([, c], i) => i > 0 && c.wet !== true && kinds.slice(0, i).some(([, pc]) => pc.wet === true) && c.x === 6);
  assert.ok(exit > 0 && kinds[exit][0] === "slab", "column: the shore hop out reads slab");
  // Deep-submerged start: the rise draws from the mob's real feet level.
  const deep = makeMob(KIND, 5.5, 2, 3.5);
  const p2 = planPath(deep, createTarget("block", { x: 9, y: 5, z: 3 }), { capabilities: { walk: true, float: true } });
  assert.ok(p2 && p2.cells[0].wet, "column: the deep start plans from the ride stance");
  const kinds2 = kindsOf(p2.cells, p2.moves3D, deep.pos.y);
  assert.equal(kinds2[0][0], "vol", "column: the deep start's first cell reads vol");
  assert.deepEqual([kinds2[0][2].lo, kinds2[0][2].hi], [2, 6], "column: the initial rise spans feet to surface");
  // A cap passed for a NON-terminal wet cell changes nothing: the
  // traverse entry still draws its full column to the surface.
  const cappedTraverse = kindsOf(p.cells, p.moves3D, null, 4);
  const tv = cappedTraverse.findIndex(([k]) => k === "vol");
  assert.deepEqual([cappedTraverse[tv][2].lo, cappedTraverse[tv][2].hi], [2, 6],
    "column: intermediate wet cells ignore the cap (traverse rises full height)");
}
console.log("PASS liquid-column-vol");

// --- terminal cap: the green stops at the targeted cell, not the surface -
{
  // Pure spans: bank entry capped at the aimed top; surface cruise
  // capped DOWN to the aimed top; shallow cap still reads vol.
  const rise = kindsOf([{ x: 0, y: 2, z: 0 }, { x: 1, y: 5.66, z: 0, wet: true, surface: 6 }], false, null, 4);
  assert.equal(rise[1][0], "vol", "cap: bank entry capped reads vol");
  assert.deepEqual([rise[1][2].lo, rise[1][2].hi], [2, 4], "cap: span runs entry feet to aimed top");
  const descend = kindsOf([
    { x: 0, y: 5.66, z: 0, wet: true, surface: 6 },
    { x: 1, y: 5.66, z: 0, wet: true, surface: 6 },
  ], false, null, 3);
  assert.equal(descend[1][0], "vol", "cap: cruise terminal capped reads vol (no surf box on top)");
  assert.deepEqual([descend[1][2].lo, descend[1][2].hi], [3, 6], "cap: span runs aimed top to surface");
  const shallow = kindsOf([{ x: 0, y: 5, z: 0 }, { x: 1, y: 5.66, z: 0, wet: true, surface: 6 }], false, null, 5.5);
  assert.equal(shallow[1][0], "vol", "cap: sub-block span still reads vol, never surf");
  assert.deepEqual([shallow[1][2].lo, shallow[1][2].hi], [5, 5.5], "cap: shallow span entry to aimed top");
  // Without a cap the same cells keep the pre-cap reads.
  const plain = kindsOf([{ x: 0, y: 2, z: 0 }, { x: 1, y: 5.66, z: 0, wet: true, surface: 6 }]);
  assert.deepEqual([plain[1][2].lo, plain[1][2].hi], [2, 6], "cap: uncapped span still runs to the surface");
}
console.log("PASS terminal-cap-pure");

// --- wetTerminalCapY: aimed-cell top in the terminal column, else null ---
{
  resetWorld("over");
  setDimension("over");
  clearEntryClaims();
  for (let x = 0; x <= 12; x++) for (let z = 0; z <= 6; z++) {
    setBlock(x, 0, z, STONE);
    if (x <= 4) setBlock(x, 1, z, STONE); // west bank, top 2
    if (x === 5) for (let y = 1; y <= 5; y++) setBlock(x, y, z, WATER); // column, surface 6
    if (x >= 6) for (let y = 1; y <= 5; y++) setBlock(x, y, z, STONE); // east bank, top 6
  }
  const waterTarget = createTarget("block", { x: 5, y: 3, z: 3 }); // water cell mid-column
  const wetTerm = { x: 5, y: 5.66, z: 3, wet: true, surface: 6 };
  assert.equal(wetTerminalCapY(waterTarget, wetTerm), 4,
    "capY: water block mid-column caps at its own top (4), not the surface (6)");
  assert.equal(wetTerminalCapY(waterTarget, { x: 5, y: 6, z: 3, wet: false, surface: null }), null,
    "capY: dry terminal never caps");
  assert.equal(wetTerminalCapY(createTarget("block", { x: 9, y: 5, z: 3 }), wetTerm), null,
    "capY: target in another column never caps");
  assert.equal(wetTerminalCapY(createTarget("block", { x: 5, y: 5, z: 3 }), wetTerm), null,
    "capY: surface-level target (top == surface) never caps");
  // Live plan to the mid-column water block: capped kinds stop at 4.
  const mob = makeMob(KIND, 2.5, 2, 3.5);
  const p = planPath(mob, waterTarget, { capabilities: { walk: true, float: true } });
  assert.ok(p && p.cells[p.cells.length - 1].wet === true, "capY: the plan ends wet in the column");
  const cap = wetTerminalCapY(waterTarget, p.cells[p.cells.length - 1]);
  assert.equal(cap, 4, "capY: live terminal caps at the aimed cell top");
  const kinds = kindsOf(p.cells, p.moves3D, null, cap);
  const last = kinds[kinds.length - 1];
  assert.equal(last[0], "vol", "capY: live terminal reads vol");
  assert.equal(last[2].hi, 4, "capY: live green stops at the aimed cell, below the surface");
}
console.log("PASS terminal-cap");

// --- lidded drift: volumetric traversed cell, never half-immersed --------
{
  // Realistic pig drift under a lid at y5 over 2 water cells (surface
  // 5): ride feet ≈3.96 (body in the upper cell, head at the ceiling).
  const liddedCell = { x: 1, y: 3.96, z: 0, wet: true, surface: 5, lidded: true };
  const cruisePrev = { x: 0, y: 3.96, z: 0, wet: true, surface: 5, lidded: true };
  assert.equal(navCellKind(cruisePrev, liddedCell, false), "cube",
    "lidded: a drift cell under a ceiling reads cube (full traversed cell)");
  assert.equal(navCellKind({ x: 0, y: 2, z: 0 }, liddedCell, false, { x: 2, y: 2, z: 0 }), "vol",
    "lidded: a tall entry span reads vol (the climbed pillar), never collapsed to the ceiling cube");
  assert.deepEqual(navCellSpan({ x: 0, y: 2, z: 0 }, liddedCell), { lo: 2, hi: 5 },
    "lidded: the tall span runs entry feet to surface");
  const pose = navCellPose(liddedCell, "cube");
  assert.ok(pose.cube && Math.abs(pose.py - 4.5) < 1e-12,
    "lidded: pose fills the cell glued under the ceiling (4..5), not the feet cell (3..4)");
  const unstamped = { x: 1, y: 3.96, z: 0, wet: true, surface: 5 };
  assert.equal(navCellKind(cruisePrev, unstamped, false), "surf",
    "lidded: the same cell without the stamp keeps the surface box");
  assert.ok(Math.abs(navCellPose({ x: 0, y: 1, z: 0 }, "cube").py - 1.5) < 1e-12,
    "cube pose: integer dry level unchanged");
  assert.ok(Math.abs(navCellPose({ x: 0, y: 1.4, z: 0 }, "cube").py - 1.5) < 1e-12,
    "cube pose: fractional ride aligns to its feet cell");
  // Terminal cap still wins over the lidded cube: capped vol to the aimed top.
  const capped = kindsOf(
    [{ x: 0, y: 2, z: 0 }, { x: 1, y: 4.3, z: 0, wet: true, surface: 6, lidded: true }],
    false, null, 4);
  assert.equal(capped[1][0], "vol", "lidded+cap: the terminal cap vol wins over the cube");
  assert.deepEqual([capped[1][2].lo, capped[1][2].hi], [2, 4], "lidded+cap: span entry to aimed top");
}
console.log("PASS lidded-cube");

}
console.log("nav-debug.test.mjs: ALL PASS");
