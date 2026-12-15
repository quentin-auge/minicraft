// Liquid-column arrival: the green route through a tall column is
// actually walked to its target by the real farm tick — bank entry and
// rise to the surface, top + jump onto a bank above the surface,
// flotation then a deep dry fall, flotation then a fall into a lower
// pool, and a deep-submerged start rising out. Three-free, node direct,
// live voxels through assignNav + tickFarmMob (the move-parity rigs pin
// the plan; this file pins the arrival).
import assert from "node:assert/strict";
import { STONE, WATER } from "../../../src/core/blocks.js";
import { setDimension, resetWorld, setBlock } from "../../../src/core/store.js";
import { LIVESTOCK_SPECS, specCircles, floatTargetY } from "../../../src/mobs/livestock.js";
import { FARM_WALK, tickFarmMob, aabbIntersectsSolid } from "../../../src/mobs/mover.js";
import { assignNav, planPath } from "../../../src/mobs/nav.js";
import { strideTarget } from "../../../src/mobs/step.js";
import { NO_EXPIRY } from "../../../src/mobs/step.js";
import { createTarget } from "../../../src/mobs/targets.js";
import { clearEntryClaims } from "../../../src/mobs/entry.js";

const DT = 1 / 60;
const CAPS = { walk: true, float: true };

function makeMob(x, y, z, { stepUp = null, maxDrop = null, rand = () => 0.5 } = {}) {
  const spec = LIVESTOCK_SPECS.pig;
  const shape = specCircles(spec);
  return {
    type: "pig", dim: "over", pos: { x, y, z }, vel: { y: 0 },
    hw: shape.hw, h: shape.h, nose: shape.nose, tail: shape.tail,
    maxDrop: maxDrop ?? spec.drop ?? 1, stepUp: stepUp ?? spec.stepUp ?? 0,
    alive: true, root: null, floatCapable: true,
    yaw: Math.PI / 2, yawTarget: Math.PI / 2, target: null, wanderT: NO_EXPIRY,
    legPhase: 0, speed: FARM_WALK, rand,
    stuckT: 0, lastX: x, lastZ: z, fallFrom: y, lane: null, servoStall: 0,
    blendFrom: null, blendT: 0, roam: null, followLine: null, followCool: 0,
    turnHold: 0, entryScanT: 0, jrng: null, wallFollow: false, oneWide: false,
    tunnelPass: false, inPassage: false, passage: null,
    entryCoolT: 0, entryCoolKey: null,
  };
}

function mulberry32(a) {
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function segDist(px, pz, ax, az, bx, bz) {
  const dx = bx - ax, dz = bz - az;
  const len2 = dx * dx + dz * dz;
  let t = len2 > 0 ? ((px - ax) * dx + (pz - az) * dz) / len2 : 0;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(px - (ax + dx * t), pz - (az + dz * t));
}

// Worst XZ distance from a point to the planned polyline (cell centres).
function pathDeviation(cells, x, z) {
  if (!cells?.length) return Infinity;
  if (cells.length === 1) return Math.hypot(x - (cells[0].x + 0.5), z - (cells[0].z + 0.5));
  let best = Infinity;
  for (let i = 0; i + 1 < cells.length; i++) {
    best = Math.min(best, segDist(x, z, cells[i].x + 0.5, cells[i].z + 0.5, cells[i + 1].x + 0.5, cells[i + 1].z + 0.5));
  }
  return best;
}

// The planned fall landings of a route: wet-to-landing transitions
// (dry cell below the exited surface, or a strictly lower wet surface).
function plannedFalls(cells) {
  const out = [];
  for (let i = 0; i + 1 < cells.length; i++) {
    const a = cells[i], b = cells[i + 1];
    if (a.wet !== true || (b.x === a.x && b.z === a.z)) continue;
    if ((b.wet !== true && b.y < (a.surface ?? a.y) - 1e-3)
      || (b.wet === true && b.surface != null && a.surface != null && b.surface < a.surface - 1e-3)) {
      out.push({ from: a, cell: b });
    }
  }
  return out;
}

// Drive one latched green route to arrival on the real farm tick.
// trackFallTop (feet level of the planned landing) captures the
// touchdown tick: the XZ cell hit and its distance to the planned
// landing centre — the fall must borrow the green column, centred.
function driveTo(mob, target, donePred, maxTicks = 6000, trackDev = false, trackFallTop = null) {
  const plan = assignNav(mob, target, { capabilities: CAPS });
  assert.ok(plan, "arrival: a route exists");
  const falls = plannedFalls(plan.cells);
  let maxY = -Infinity, minY = Infinity, rose = false, maxDev = 0;
  let touchdown = null, seenAbove = false;
  for (let t = 0; t < maxTicks; t++) {
    tickFarmMob(mob, DT, (m, r) => strideTarget(m, null, r) ?? m.target, mob.rand);
    maxY = Math.max(maxY, mob.pos.y);
    minY = Math.min(minY, mob.pos.y);
    if (mob.pos.y > 8) rose = true;
    if (trackDev && mob.liquid) {
      maxDev = Math.max(maxDev, pathDeviation(plan.cells, mob.pos.x, mob.pos.z));
    }
    if (trackFallTop != null && mob.pos.y > trackFallTop + 0.4) seenAbove = true;
    if (trackFallTop != null && touchdown == null && seenAbove && mob.pos.y <= trackFallTop + 0.06) {
      const cell = { x: Math.floor(mob.pos.x), z: Math.floor(mob.pos.z) };
      const hit = falls.find((f) => f.cell.x === cell.x && f.cell.z === cell.z) ?? falls[0];
      touchdown = {
        cell,
        planned: hit?.cell ?? null,
        dist: hit ? Math.hypot(mob.pos.x - (hit.cell.x + 0.5), mob.pos.z - (hit.cell.z + 0.5)) : Infinity,
      };
    }
    assert.ok(!aabbIntersectsSolid(mob.pos.x, mob.pos.y, mob.pos.z, Math.max(0.05, mob.hw - 0.03), mob.h),
      `arrival: body in wall @tick${t} (${mob.pos.x.toFixed(2)},${mob.pos.y.toFixed(2)},${mob.pos.z.toFixed(2)})`);
    if (!mob.nav && donePred(mob)) return { maxY, minY, rose, maxDev, plan, touchdown, falls };
  }
  assert.fail(`arrival: never arrived (x=${mob.pos.x.toFixed(2)} y=${mob.pos.y.toFixed(2)} nav=${!!mob.nav})`);
}

// --- tall column: enter from the bank, rise 11, hop out on top ----------
{
  resetWorld("over"); setDimension("over"); clearEntryClaims();
  for (let x = 0; x <= 12; x++) for (let z = 0; z <= 6; z++) {
    setBlock(x, 0, z, STONE);
    if (x <= 4) setBlock(x, 1, z, STONE); // west bank, top 2
    if (x === 5) for (let y = 1; y <= 11; y++) setBlock(x, y, z, WATER); // column, surface 12
    if (x >= 6) for (let y = 1; y <= 11; y++) setBlock(x, y, z, STONE); // east bank, top 12
  }
  const mob = makeMob(2.5, 2, 3.5, { rand: mulberry32(3) });
  const r = driveTo(mob, createTarget("block", { x: 9, y: 11, z: 3 }),
    (m) => m.pos.x > 8.5 && Math.abs(m.pos.y - 12.01) < 0.15);
  assert.ok(r.rose && r.maxY > 11, `column: rose the full shaft (maxY=${r.maxY.toFixed(2)})`);
  console.log("PASS tall-column-arrival");
}

// --- float on top + jump onto a bank one above the surface --------------
{
  resetWorld("over"); setDimension("over"); clearEntryClaims();
  for (let x = 0; x <= 12; x++) for (let z = 0; z <= 6; z++) {
    setBlock(x, 0, z, STONE);
    if (x <= 4) setBlock(x, 1, z, STONE); // west bank, top 2
    if (x === 5) for (let y = 1; y <= 5; y++) setBlock(x, y, z, WATER); // column, surface 6
    if (x >= 6) for (let y = 1; y <= 6; y++) setBlock(x, y, z, STONE); // east bank, top 7
  }
  const plain = makeMob(2.5, 2, 3.5);
  assert.equal(planPath(plain, createTarget("block", { x: 9, y: 6, z: 3 }), { capabilities: CAPS }), null,
    "top+jump: at stepUp 1 the bank above the surface is no route");
  const mob = makeMob(2.5, 2, 3.5, { stepUp: 2, rand: mulberry32(5) });
  driveTo(mob, createTarget("block", { x: 9, y: 6, z: 3 }),
    (m) => m.pos.x > 8.5 && Math.abs(m.pos.y - 7.01) < 0.15);
  console.log("PASS float-top-jump-arrival");
}

// --- on top, then a deep dry fall off the cliff --------------------------
{
  resetWorld("over"); setDimension("over"); clearEntryClaims();
  for (let x = 0; x <= 16; x++) for (let z = 0; z <= 6; z++) {
    setBlock(x, 0, z, STONE); setBlock(x, 1, z, STONE); // low ground, top 2
    if (x <= 8) for (let y = 2; y <= 10; y++) setBlock(x, y, z, STONE); // plateau, top 11
  }
  for (let x = 4; x <= 8; x++) for (let z = 0; z <= 6; z++) setBlock(x, 11, z, WATER); // pool, surface 12
  const mob = makeMob(2.5, 11, 3.5, { rand: mulberry32(7) });
  const r = driveTo(mob, createTarget("block", { x: 13, y: 1, z: 3 }),
    (m) => m.pos.x > 12.5 && Math.abs(m.pos.y - 2.01) < 0.15);
  assert.ok(r.minY < 2.6, `cliff-fall: fell the full height (minY=${r.minY.toFixed(2)})`);
  console.log("PASS deep-dry-fall-arrival");
}

// --- on top, then a fall into a lower pool and out -----------------------
{
  resetWorld("over"); setDimension("over"); clearEntryClaims();
  for (let x = 0; x <= 18; x++) for (let z = 0; z <= 6; z++) {
    setBlock(x, 0, z, STONE); setBlock(x, 1, z, STONE); // low ground, top 2
    if (x <= 8) for (let y = 2; y <= 10; y++) setBlock(x, y, z, STONE); // plateau, top 11
    if (x >= 16) setBlock(x, 2, z, STONE); // far bank, top 3
  }
  for (let x = 4; x <= 8; x++) for (let z = 0; z <= 6; z++) setBlock(x, 11, z, WATER); // high pool, surface 12
  for (let x = 10; x <= 15; x++) for (let z = 0; z <= 6; z++) {
    setBlock(x, 1, z, WATER); setBlock(x, 2, z, WATER); // low pool, surface 3
  }
  const mob = makeMob(2.5, 11, 3.5, { rand: mulberry32(11) });
  const pigH = specCircles(LIVESTOCK_SPECS.pig).h;
  const r = driveTo(mob, createTarget("block", { x: 17, y: 2, z: 3 }),
    (m) => m.pos.x > 16.5 && Math.abs(m.pos.y - 3.01) < 0.15, 6000, false, floatTargetY(3, pigH));
  assert.ok(r.touchdown?.planned && r.touchdown.cell.x === r.touchdown.planned.x && r.touchdown.cell.z === r.touchdown.planned.z,
    `lower-pool: touched down in the planned cell (${JSON.stringify(r.touchdown)})`);
  assert.ok(r.touchdown.dist < 0.35, `lower-pool: centred on the planned cell (dist=${r.touchdown.dist.toFixed(2)})`);
  console.log("PASS fall-to-lower-pool-arrival");
}

// --- deep-submerged start: rise out of the shaft and cross ---------------
{
  resetWorld("over"); setDimension("over"); clearEntryClaims();
  for (let x = 0; x <= 12; x++) for (let z = 0; z <= 6; z++) {
    setBlock(x, 0, z, STONE);
    if (x <= 4) setBlock(x, 1, z, STONE);
    if (x === 5) for (let y = 1; y <= 11; y++) setBlock(x, y, z, WATER); // column, surface 12
    if (x >= 6) for (let y = 1; y <= 11; y++) setBlock(x, y, z, STONE);
  }
  const mob = makeMob(5.5, 2, 3.5, { rand: mulberry32(13) });
  const r = driveTo(mob, createTarget("block", { x: 9, y: 11, z: 3 }),
    (m) => m.pos.x > 8.5 && Math.abs(m.pos.y - 12.01) < 0.15);
  assert.ok(r.rose, "deep-start: rose out of the shaft");
  console.log("PASS deep-start-arrival");
}

// --- in-water bend: the liquid drive follows the green polyline ---------
{
  resetWorld("over"); setDimension("over"); clearEntryClaims();
  for (let x = 0; x <= 16; x++) for (let z = 0; z <= 12; z++) {
    setBlock(x, 0, z, STONE); setBlock(x, 1, z, STONE); // floor top 2
  }
  // Water body x5..12 / z2..9, surface 6.
  for (let x = 5; x <= 12; x++) for (let z = 2; z <= 9; z++) {
    for (let y = 2; y <= 5; y++) setBlock(x, y, z, WATER);
  }
  // East wall south portion stands to top 12: no exit there at surface 6.
  for (let x = 13; x <= 16; x++) for (let z = 2; z <= 6; z++) {
    for (let y = 2; y <= 11; y++) setBlock(x, y, z, STONE);
  }
  // East bank north portion at the surface level: the only way out.
  for (let x = 13; x <= 16; x++) for (let z = 7; z <= 12; z++) {
    for (let y = 2; y <= 5; y++) setBlock(x, y, z, STONE);
  }
  const mob = makeMob(2.5, 2, 3.5, { rand: mulberry32(17) });
  const r = driveTo(mob, createTarget("block", { x: 14, y: 5, z: 9 }),
    (m) => m.pos.x > 13.5 && Math.abs(m.pos.y - 6.01) < 0.15, 6000, true);
  const wetCells = r.plan.cells.filter((c) => c.wet);
  assert.ok(wetCells.some((c) => c.z >= 7), "bend: the plan cruises north inside the water before exiting");
  assert.ok(r.maxDev < 0.85, `bend: stayed on the green polyline in the liquid (maxDev=${r.maxDev.toFixed(2)})`);
  console.log(`PASS in-water-bend (maxDev=${r.maxDev.toFixed(2)})`);
}

// --- oblique approach: rise in the planned entry column ------------------
{
  resetWorld("over"); setDimension("over"); clearEntryClaims();
  for (let x = 0; x <= 12; x++) for (let z = 0; z <= 6; z++) {
    setBlock(x, 0, z, STONE);
    if (x <= 4) setBlock(x, 1, z, STONE);
    if (x === 5) for (let y = 1; y <= 11; y++) setBlock(x, y, z, WATER); // column, surface 12
    if (x >= 6) for (let y = 1; y <= 11; y++) setBlock(x, y, z, STONE);
  }
  const mob = makeMob(1.5, 2, 0.5, { rand: mulberry32(19) });
  mob.yaw = Math.PI / 4; mob.yawTarget = Math.PI / 4; // north-east approach
  const r = driveTo(mob, createTarget("block", { x: 9, y: 11, z: 4 }),
    (m) => m.pos.x > 8.5 && Math.abs(m.pos.y - 12.01) < 0.15, 6000, true);
  assert.ok(r.maxDev < 0.85, `oblique: stayed on the green polyline (maxDev=${r.maxDev.toFixed(2)})`);
  console.log(`PASS oblique-entry (maxDev=${r.maxDev.toFixed(2)})`);
}

// --- deep spawn with a published nav commit: still plan-guided -----------
{
  resetWorld("over"); setDimension("over"); clearEntryClaims();
  for (let x = 0; x <= 12; x++) for (let z = 0; z <= 6; z++) {
    setBlock(x, 0, z, STONE);
    if (x <= 4) setBlock(x, 1, z, STONE);
    if (x === 5) for (let y = 1; y <= 11; y++) setBlock(x, y, z, WATER); // column, surface 12
    if (x >= 6) for (let y = 1; y <= 11; y++) setBlock(x, y, z, STONE);
  }
  const mob = makeMob(2.5, 2, 3.5, { rand: mulberry32(23) });
  const plan = assignNav(mob, createTarget("block", { x: 9, y: 11, z: 3 }), { capabilities: CAPS });
  assert.ok(plan, "deep-published: a route exists");
  // A nav commit already published (target + nav roam), then the body is
  // found deep in the column: the liquid drive must follow the plan,
  // not the stale published target.
  mob.roam = { mode: "commit", nav: true, heading: Math.PI / 2, target: { x: 6.5, z: 3.5 }, tgt: { x: 6.5, z: 3.5 }, t: 0, span: NO_EXPIRY, runT: 0 };
  mob.target = { x: 6.5, z: 3.5 };
  mob.pos = { x: 5.5, y: 2, z: 3.5 };
  mob.fallFrom = 2;
  let ticks = 0;
  while (mob.nav && ticks < 6000) {
    tickFarmMob(mob, DT, (m, r2) => strideTarget(m, null, r2) ?? m.target, mob.rand);
    ticks++;
    assert.ok(!aabbIntersectsSolid(mob.pos.x, mob.pos.y, mob.pos.z, Math.max(0.05, mob.hw - 0.03), mob.h),
      `deep-published: body in wall @tick${ticks}`);
  }
  assert.ok(!mob.nav && mob.pos.x > 8.5 && Math.abs(mob.pos.y - 12.01) < 0.2,
    `deep-published: arrived on the east bank (x=${mob.pos.x.toFixed(2)} y=${mob.pos.y.toFixed(2)})`);
  console.log("PASS deep-published-arrival");
}

// --- centred falls at several heights: borrow the green fall column -----
for (const drop of [1, 3, 9, 24]) {
  resetWorld("over"); setDimension("over"); clearEntryClaims();
  const top = 2 + drop; // plateau top; pool surface at top + 1
  for (let x = 0; x <= 16; x++) for (let z = 0; z <= 6; z++) {
    setBlock(x, 0, z, STONE); setBlock(x, 1, z, STONE); // low ground, top 2
    if (x <= 8) for (let y = 2; y < top; y++) setBlock(x, y, z, STONE); // plateau
  }
  for (let x = 4; x <= 8; x++) for (let z = 0; z <= 6; z++) setBlock(x, top, z, WATER); // surface top+1
  const mob = makeMob(2.5, top, 3.5, { rand: mulberry32(30 + drop) });
  const r = driveTo(mob, createTarget("block", { x: 13, y: 1, z: 3 }),
    (m) => m.pos.x > 12.5 && Math.abs(m.pos.y - 2.01) < 0.15, 8000, false, 2.01);
  assert.ok(r.falls.length === 1, `fall-${drop}: exactly one planned fall (${r.falls.length})`);
  assert.ok(r.touchdown?.planned && r.touchdown.cell.x === r.touchdown.planned.x && r.touchdown.cell.z === r.touchdown.planned.z,
    `fall-${drop}: touched down in the planned cell (${JSON.stringify(r.touchdown)})`);
  assert.ok(r.touchdown.dist < 0.35, `fall-${drop}: centred in the fall column (dist=${r.touchdown.dist.toFixed(2)})`);
  console.log(`PASS centred-fall-drop${drop} (dist=${r.touchdown.dist.toFixed(2)})`);
}

// --- diagonal fall exit: land centred on the diagonal cell ---------------
{
  resetWorld("over"); setDimension("over"); clearEntryClaims();
  for (let x = 0; x <= 16; x++) for (let z = 0; z <= 10; z++) {
    setBlock(x, 0, z, STONE); setBlock(x, 1, z, STONE); // low ground, top 2
  }
  // Tall liquid block x4..8 / z0..5 (surface 12) entered from the low
  // west bank: the column regime owns the cruise and the diagonal fall
  // off its south-east corner onto the low ground.
  for (let x = 4; x <= 8; x++) for (let z = 0; z <= 5; z++) {
    for (let y = 2; y <= 11; y++) setBlock(x, y, z, WATER);
  }
  const mob = makeMob(2.5, 2, 2.5, { rand: mulberry32(41) });
  const r = driveTo(mob, createTarget("block", { x: 13, y: 1, z: 8 }),
    (m) => m.pos.x > 12.5 && Math.abs(m.pos.y - 2.01) < 0.15, 8000, false, 2.01);
  const diag = r.falls.find((f) => Math.abs(f.cell.x - f.from.x) === 1 && Math.abs(f.cell.z - f.from.z) === 1);
  assert.ok(diag, `diag-fall: the plan falls off the pool corner diagonally (${JSON.stringify(r.falls)})`);
  assert.ok(r.touchdown?.planned && r.touchdown.cell.x === diag.cell.x && r.touchdown.cell.z === diag.cell.z,
    `diag-fall: touched down in the diagonal cell (${JSON.stringify(r.touchdown)})`);
  assert.ok(r.touchdown.dist < 0.35, `diag-fall: centred (dist=${r.touchdown.dist.toFixed(2)})`);
  console.log(`PASS diagonal-fall (dist=${r.touchdown.dist.toFixed(2)})`);
}

// --- dry goal above the pool: floating underneath never reaches it ---
// A tread standing high out of the pool: its on-top goal is unclimbable
// from the water, and its beside goals sit above the surface — a wet
// node matches those goals on XZ only if the goal is at/below its
// surface, so the plan refuses instead of ending in the pool beside
// the column. The flush variant (top exactly at the surface) IS
// reached on top, dry, from the water.
{
  const rig = (colTop, waterTop) => {
    resetWorld("over"); setDimension("over"); clearEntryClaims();
    for (let x = 0; x <= 16; x++) for (let z = 0; z <= 10; z++) {
      setBlock(x, 0, z, STONE); setBlock(x, 1, z, STONE); // deck top 2
    }
    for (let x = 4; x <= 8; x++) for (let z = 0; z <= 5; z++) {
      for (let y = 2; y < waterTop; y++) setBlock(x, y, z, WATER);
    }
    for (let y = 2; y < colTop; y++) setBlock(5, y, 5, STONE); // dry column out of the pool
  };
  // High column: top 14 (target block y13) over a surface-12 pool.
  rig(14, 12);
  {
    const mob = makeMob(2.5, 2, 2.5, { rand: mulberry32(3) });
    const plan = planPath(mob, createTarget("block", { x: 5, y: 13, z: 5 }), { capabilities: CAPS });
    assert.equal(plan, null, "above-pool: no plan ends in the pool under a dry goal above the surface");
  }
  // Flush column: top 5 exactly at the surface (target block y4):
  // on-top is a dry stance at the surface level, reached from the water.
  rig(5, 5);
  {
    const mob = makeMob(2.5, 2, 2.5, { rand: mulberry32(3) });
    const plan = planPath(mob, createTarget("block", { x: 5, y: 4, z: 5 }), { capabilities: CAPS });
    assert.ok(plan, "above-pool flush: a plan exists");
    assert.equal(plan.tier, 0, "above-pool flush: reached on top (tier 0)");
    const last = plan.cells[plan.cells.length - 1];
    assert.deepEqual({ x: last.x, y: last.y, z: last.z, wet: !!last.wet }, { x: 5, y: 5, z: 5, wet: false },
      "above-pool flush: the route ends dry on top of the selected block");
  }
}

console.log("liquid-arrival.test.mjs: ALL PASS");
