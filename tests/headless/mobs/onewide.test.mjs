// 1-wide rules (src/mobs/onewide.js), three-free, `node` direct. Rule units
// first (R1 cells, R2 members, R3 pair paths, R4 neighbours, R5 sides, R6
// files, R8 yields), then the real farm tick (audit harness) on every shape:
// two mobs exactly as clean as before, and 3–5 mobs never stuck, never
// merged, never in rock.
import { KINDS } from "./kinds.mjs";
import assert from "node:assert/strict";
import { STONE, AIR } from "../../../src/core/blocks.js";
import { setDimension, resetWorld, setBlock } from "../../../src/core/store.js";
import {
  isOnewideCell, isOnewideDiagEdge, isOnewideSeamEdge, prepareOnewide, onewideMeeting, onewidePeers, onewideYield, YIELD_T,
} from "../../../src/mobs/onewide.js";
import { GHOST_T, peersInWay, prepareCrossings, stepPassing } from "../../../src/mobs/encounter.js";
import { assignNav } from "../../../src/mobs/nav.js";
import { createTarget } from "../../../src/mobs/targets.js";
import { peerPenAt, peerStepOk } from "../../../src/mobs/mover.js";
import { mobMode } from "../../../src/mobs/modes.js";
import { resetMobMotion } from "../../../src/mobs/carry.js";
import { LIVESTOCK_SPECS, specCircles } from "../../../src/mobs/livestock.js";
import { runScene, makeFarmMob } from "./audit/harness.mjs";
import { ONEWIDE_SHAPES, placeOnShape } from "./audit/scenes.mjs";

const DT = 1 / 60;
const N_CORE_SOLID = 0.3;  // the designed crossing core budget (ghost passes aside)

function fill(x0, y0, z0, x1, y1, z1, id) {
  for (let x = Math.min(x0, x1); x <= Math.max(x0, x1); x++)
    for (let y = Math.min(y0, y1); y <= Math.max(y0, y1); y++)
      for (let z = Math.min(z0, z1); z <= Math.max(z0, z1); z++) setBlock(x, y, z, id);
}

// Solid block with the given cells carved out (floor y = 0 top 1).
// Walls stand 6 above the floor (tops y=7): above every kind's step
// window (cat stepUp 5), so a carved wall reads as a flank for all
// three kinds, not a steppable lip for the cat. Pig/cow behaviour is
// unchanged (their flank reads were already impassable at +2).
function carve(cells, extraOpen = []) {
  resetWorld("over");
  setDimension("over");
  fill(-12, 0, -12, 24, 6, 24, STONE);
  for (const [x, z] of [...cells, ...extraOpen]) fill(x, 1, z, x, 6, z, AIR);
}

function mob(kind, x, z, yaw, seed) {
  const m = makeFarmMob(kind, x, 1, z, yaw, seed);
  m.target = null;
  return m;
}

// --- R1: the 1-wide cell rule over every shape ---------------------------
for (const probeKind of KINDS) {
  const probe = mob(probeKind, 0.5, 0.5, 0, 1);
  for (const [name, cells] of Object.entries(ONEWIDE_SHAPES)) {
    carve(cells);
    for (const [x, z] of cells) assert.ok(isOnewideCell(probe, x, z), `R1 ${name}: (${x},${z}) is 1-wide`);
  }
  // T and + junctions read in; a 3x3 room, its corners and a 2-wide read out.
  const t = [...Array.from({ length: 7 }, (_, i) => [i, 0]), [3, 1], [3, 2], [3, -1], [3, -2]];
  carve(t);
  assert.ok(isOnewideCell(probe, 3, 0), "R1: a + junction is 1-wide");
  const room = [];
  for (let x = 0; x < 3; x++) for (let z = 0; z < 3; z++) room.push([x, z]);
  carve([...room, [3, 1], [4, 1], [5, 1]]);
  assert.ok(!isOnewideCell(probe, 1, 1) && !isOnewideCell(probe, 0, 0), "R1: room centre and corner read out");
  assert.ok(isOnewideCell(probe, 3, 1) && isOnewideCell(probe, 5, 1), "R1: the door gap and corridor read in");
  carve([...Array.from({ length: 6 }, (_, i) => [i, 0]), ...Array.from({ length: 6 }, (_, i) => [i, 1])]);
  assert.ok(!isOnewideCell(probe, 2, 0), "R1: a 2-wide corridor reads out");
  console.log(`PASS onewide-r1-cells (${probeKind})`);
}

// --- R2 + R4: every member gets a context; meetings only between neighbours
{
  const cells = ONEWIDE_SHAPES.straight;
  carve(cells);
  const list = [mob("pig", 1.5, 0.5, Math.PI / 2, 2), mob("cat", 2.9, 0.5, -Math.PI / 2, 3), mob("pig", 4.3, 0.5, -Math.PI / 2, 4),
    mob("cow", 8.5, 0.5, Math.PI / 2, 5), mob("pig", 11.5, 0.5, -Math.PI / 2, 6)];
  for (let i = 0; i < 6; i++) prepareOnewide(list, DT);
  assert.ok(list.every((m) => m._onewide?.closed), "R2: all five members of a closed rail get a closed context");
  assert.ok(!onewideMeeting(list[0], list[2]), "R4: no meeting across a third body");
  assert.ok(onewideMeeting(list[0], list[1]) && onewideMeeting(list[1], list[2]), "R4: rail neighbours meet");
  console.log("PASS onewide-r2-r4-members");
}

// --- R3: the pair path runs through a junction ----------------------------
{
  const cells = [...Array.from({ length: 9 }, (_, i) => [i, 0]), [4, 1], [4, 2], [4, 3], [4, 4]];
  carve(cells);
  const a = mob("pig", 2.5, 0.5, Math.PI / 2, 7);
  const b = mob("cow", 4.5, 2.5, Math.PI, 8);
  prepareOnewide([a, b], DT);
  assert.ok(!a._onewide.closed && !b._onewide.closed, "R3: a T is not a closed rail");
  const m = onewideMeeting(a, b);
  assert.ok(m && m.path.some((p) => p.x === 4.5 && p.z === 0.5), "R3: the pair path crosses the junction cell");
  console.log("PASS onewide-r3-junction-path");
}

// --- R5 + R6: real ticks — opposed bodies take opposite walls, files never
// sidestep.
function tickN(list, n, onTick = null) {
  for (let t = 0; t < n; t++) {
    runOne(list);
    onTick?.(t);
  }
}
import { tickFarmMob, separateFarmMobs } from "../../../src/mobs/mover.js";
import { planGroup } from "../../../src/mobs/forecast.js";
import { buildMobGrid } from "../../../src/mobs/grid.js";
import { pickTarget } from "./audit/harness.mjs";
function runOne(list) {
  list.forEach((m, i) => { m._peerIdx = i; });
  const grid = buildMobGrid(list, 3);
  planGroup(list, DT, grid);
  for (const m of list) tickFarmMob(m, DT, pickTarget, m.rand, list, grid);
  separateFarmMobs(list, grid);
}
{
  carve(ONEWIDE_SHAPES.straight);
  const a = mob("pig", 2.5, 0.5, Math.PI / 2, 11), b = mob("cow", 10.5, 0.5, -Math.PI / 2, 12);
  let seen = false;
  tickN([a, b], 600, () => {
    if (seen || Math.abs(a.pos.x - b.pos.x) > 1.2) return;
    const da = a.pos.z - 0.5, db = b.pos.z - 0.5;
    if (Math.abs(da) > 0.08 && Math.abs(db) > 0.08) {
      assert.ok(Math.sign(da) !== Math.sign(db), `R5: opposed bodies sidestep to opposite walls (${da.toFixed(2)}, ${db.toFixed(2)})`);
      seen = true;
    }
  });
  assert.ok(seen, "R5: the crossing sidestepped");
  console.log("PASS onewide-r5-sides");
}
{
  carve(ONEWIDE_SHAPES.straight);
  const lead = mob("pig", 6.5, 0.5, Math.PI / 2, 13), foll = mob("cat", 4.4, 0.5, Math.PI / 2, 14);
  lead.speed *= 0.4;
  let file = false, maxOff = 0;
  tickN([lead, foll], 120, () => {
    const m = onewideMeeting(foll, lead);
    if (m?.active && !m.crossing) file = true;
    if (Math.abs(lead.pos.x - foll.pos.x) < 2.5) maxOff = Math.max(maxOff, Math.abs(foll._lineOff ?? 0));
  });
  assert.ok(file, "R6: the catch-up opens a file meeting");
  assert.ok(maxOff < 0.02, `R6: a file never sidesteps (offset ${maxOff.toFixed(3)})`);
  console.log("PASS onewide-r6-file");
}

// --- R8: deadlocked meetings yield, cascade, or wait when walled in --------
function jam(list, seconds) {
  for (const m of list) { m._adv = 0; }
  for (let t = 0; t < Math.round(seconds / DT); t++) {
    prepareOnewide(list, DT);
    for (const m of list) m._adv = 0;
  }
}
{
  // Both backs free: exactly one of the pair yields.
  carve(ONEWIDE_SHAPES.straight);
  const a = mob("pig", 5.5, 0.5, Math.PI / 2, 21), b = mob("pig", 6.4, 0.5, -Math.PI / 2, 22);
  jam([a, b], YIELD_T + 0.2);
  assert.equal([a, b].filter((m) => onewideYield(m)).length, 1, "R8: one of a free pair yields");
  // Back walled: the other one yields.
  const c = mob("pig", 0.5, 0.5, Math.PI / 2, 23), d = mob("pig", 1.4, 0.5, -Math.PI / 2, 24);
  jam([c, d], YIELD_T + 0.2);
  assert.ok(!onewideYield(c) && onewideYield(d) === c, "R8: the mob with a free back yields");
  console.log("PASS onewide-r8-yield");
}
{
  // Cascade: A walled at the end, B against it, C right behind B: C yields.
  carve(ONEWIDE_SHAPES.straight);
  const a = mob("pig", 0.5, 0.5, Math.PI / 2, 31), b = mob("pig", 1.4, 0.5, -Math.PI / 2, 32);
  const c = mob("pig", 2.5, 0.5, -Math.PI / 2, 33);
  jam([a, b, c], YIELD_T + 0.4);
  assert.ok(onewideYield(c) && !onewideYield(a) && !onewideYield(b), "R8: the yield passes down the file");
  const m = onewideMeeting(a, b);
  assert.ok((m.cascades ?? 0) >= 1, "R8: counted as a cascade");
  console.log("PASS onewide-r8-cascade");
}
{
  // Walled in: three bodies in a closed three-cell rail — nobody has room.
  carve([[0, 0], [1, 0], [2, 0]]);
  const a = mob("pig", 0.5, 0.5, Math.PI / 2, 41), b = mob("pig", 1.4, 0.5, -Math.PI / 2, 42);
  const c = mob("pig", 2.5, 0.5, -Math.PI / 2, 43);
  jam([a, b, c], YIELD_T + 0.5);
  assert.ok(![a, b, c].some((m) => onewideYield(m)), "R8: no yield without room");
  assert.ok((onewideMeeting(a, b).impossibleT ?? 0) > 0, "R8: the wait is reported");
  // Real ticks: the jammed trio never teleports, never cuts rock, and only
  // ever overlaps through a ghost pass (R9).
  const r = runScene({ name: "walled-in", build: () => {
    carve([[0, 0], [1, 0], [2, 0]]);
    return { mobs: [mob("pig", 0.5, 0.5, Math.PI / 2, 41), mob("pig", 1.5, 0.5, -Math.PI / 2, 42), mob("pig", 2.5, 0.5, -Math.PI / 2, 43)] };
  } }, { seconds: 10, seed: 1 });
  assert.equal(r.perMobMin.snaps, 0, "walled-in: no snap");
  assert.equal(r.wallTicks, 0, "walled-in: no body in rock");
  assert.ok(r.peer.solidCoreMax < 0.45, `walled-in: cores never merge outside a ghost pass (${r.peer.solidCoreMax})`);
  console.log("PASS onewide-r8-walled-in");
}

// --- R9: a jammed pair passes through itself, a moving one never ------------
{
  carve(ONEWIDE_SHAPES.straight);
  const a = mob("pig", 5.5, 0.5, Math.PI / 2, 51), b = mob("pig", 6.4, 0.5, -Math.PI / 2, 52);
  const list = [a, b];
  let passAt = -1;
  for (let t = 0; t < 60 && passAt < 0; t++) { prepareCrossings(list, DT); if (stepPassing(a, b)) passAt = t * DT; }
  assert.ok(Math.abs(passAt - GHOST_T) < 0.05, `R9: a jammed pair passes after ${GHOST_T}s (${passAt.toFixed(2)})`);
  assert.ok(stepPassing(b, a), "R9: both ways");
  assert.deepEqual(peersInWay(a, list), [a], "R9: the other is no obstacle any more");
  b.pos.x = 9.5;
  prepareCrossings(list, DT);
  assert.ok(!stepPassing(a, b), "R9: over once the bodies part");
  // Touching while walking on is no jam.
  b.pos.x = 6.4;
  for (let t = 0; t < 60; t++) {
    a.pos.x += 0.01; b.pos.x += 0.01;
    prepareCrossings(list, DT);
    assert.ok(!stepPassing(a, b), "R9: a pair on the move is not let through");
  }
  console.log("PASS onewide-r9-jam");
}

// --- R10: a member never leaves its rail ------------------------------------
// The 5-cell cross (two 3-cell lines crossing in one cell): a lone mob, a
// pair and a crowd keep moving, keep their rail, never merge outside a ghost.
const CROSS = (arm) => [[0, 0], ...Array.from({ length: arm }, (_, i) => i + 1).flatMap((i) => [[i, 0], [-i, 0], [0, i], [0, -i]])];
function crossRun(arm, n, seed, seconds = 30) {
  const arms = [[1, 0], [-1, 0], [0, 1], [0, -1]];
  return runScene({ name: `cross${arm}-n${n}`, build: (s) => {
    carve(CROSS(arm));
    const mobs = [];
    for (let k = 0; k < n; k++) {
      const [dx, dz] = arms[k];
      // Casting pinned to pig/cow/cat: a 4-body cross on 5 cells
      // deadlocks for seconds with the long-nose wolf (and tall
      // villagers) in the mix — a known onewide junction limit, not
      // a casting choice. The full roster rides crosses in the audit
      // scenes (scenes.mjs onewide-cross, % KINDS.length, stress).
      mobs.push(makeFarmMob(["pig", "cow", "cat"][k % 3], arm * dx + 0.5, 1, arm * dz + 0.5, Math.atan2(-dx, -dz), s * 100 + k));
    }
    return { mobs };
  } }, { seconds, seed });
}
for (const [arm, n] of [[1, 1], [1, 2], [1, 3], [1, 4], [2, 4]]) {
  // Three and four bodies brush around the corner, past the one standing in
  // the centre: every touching pair meets, so none locks (seeds 1, 3, 8, 13,
  // 15 locked for up to 20 s before that rule).
  for (const seed of arm === 1 && n > 2 ? [1, 3, 8, 13, 15] : [1, 2, 3]) {
    const r = crossRun(arm, n, seed);
    const tag = `cross${arm}-n${n}#${seed}`;
    assert.equal(r.stuck.count, 0, `${tag}: never stuck (${JSON.stringify(r.stuckEps[0] ?? null)})`);
    assert.ok((r.onewide?.lostRailS ?? 0) < 0.3, `${tag}: members keep their rail (${r.onewide?.lostRailS}s off)`);
    const railShare = (r.modeShare.rail ?? 0) + (r.modeShare.yield ?? 0);
    assert.ok(railShare >= 98, `${tag}: rail or yield at least 98% of the time (${railShare}%)`);
    assert.equal(r.wallTicks, 0, `${tag}: no body in rock`);
    assert.equal(r.perMobMin.snaps, 0, `${tag}: no snap`);
    assert.ok(r.peer.solidCoreMax <= N_CORE_SOLID, `${tag}: cores never merge outside a ghost pass (${r.peer.solidCoreMax})`);
  }
  console.log(`PASS onewide-cross${arm}-n${n}`);
}

// --- Real farm tick on every shape ----------------------------------------
function shapeRun(name, n, seed, seconds = 30) {
  const cells = ONEWIDE_SHAPES[name];
  return runScene({ name: `${name}-n${n}`, build: (s) => {
    carve(cells);
    return { mobs: placeOnShape(cells, 0, 0, n, s) };
  } }, { seconds, seed });
}
const TWO_CORE = 0.25; // two mobs: the corridor fit (0.12 straight) plus bend overshoot
const N_CORE = 0.3;    // a crowd: the designed crossing core budget
for (const name of Object.keys(ONEWIDE_SHAPES)) {
  for (const seed of [1, 2, 3]) {
    const r = shapeRun(name, 2, seed);
    const tag = `${name}-n2#${seed}`;
    assert.equal(r.stuck.count, 0, `${tag}: never stuck (${JSON.stringify(r.stuckEps[0] ?? null)})`);
    assert.equal(r.wallTicks, 0, `${tag}: no body in rock`);
    assert.equal(r.perMobMin.snaps, 0, `${tag}: no snap`);
    assert.ok(r.peer.coreMax <= TWO_CORE, `${tag}: crossing cores stay in the corridor fit (${r.peer.coreMax})`);
    assert.ok((r.onewide?.crossings ?? 0) >= 3, `${tag}: the pair keeps crossing (${r.onewide?.crossings})`);
  }
  console.log(`PASS onewide-two-${name}`);
}
for (const name of Object.keys(ONEWIDE_SHAPES)) {
  for (const n of [3, 4, 5]) for (const seed of [1, 2]) {
    const r = shapeRun(name, n, seed);
    const tag = `${name}-n${n}#${seed}`;
    assert.ok(r.stuck.maxS < 2, `${tag}: no stall of 2 s or more (${JSON.stringify(r.stuckEps[0] ?? null)})`);
    assert.equal(r.pace.count, 0, `${tag}: nobody paces in place`);
    assert.equal(r.wallTicks, 0, `${tag}: no body in rock`);
    assert.equal(r.perMobMin.snaps, 0, `${tag}: no snap`);
    assert.ok(r.peer.solidCoreMax <= N_CORE, `${tag}: cores never merge outside a ghost pass (${r.peer.solidCoreMax})`);
    assert.ok((r.onewide?.lostRailS ?? 0) < 0.3, `${tag}: members keep their rail (${r.onewide?.lostRailS}s off)`);
  }
  console.log(`PASS onewide-crowd-${name}`);
}
// A maze T junction with three mobs meeting at it.
{
  const cells = [...Array.from({ length: 11 }, (_, i) => [i, 0]), ...Array.from({ length: 5 }, (_, i) => [5, i + 1])];
  for (const seed of [1, 2, 3]) {
    const r = runScene({ name: "t-junction", build: () => {
      carve(cells);
      return { mobs: [mob("pig", 1.5, 0.5, Math.PI / 2, seed * 10 + 1), mob("cow", 9.5, 0.5, -Math.PI / 2, seed * 10 + 2),
        mob("cat", 5.5, 4.5, Math.PI, seed * 10 + 3)] };
    } }, { seconds: 30, seed });
    assert.ok(r.stuck.maxS < 2, `t-junction#${seed}: no stall of 2 s or more (${JSON.stringify(r.stuckEps[0] ?? null)})`);
    assert.equal(r.wallTicks, 0, `t-junction#${seed}: no body in rock`);
    assert.ok(r.peer.solidCoreMax <= N_CORE, `t-junction#${seed}: cores never merge outside a ghost pass (${r.peer.solidCoreMax})`);
  }
  console.log("PASS onewide-t-junction");
}
// --- rail exit: a closed rail is exitable through the exposure door.
// Corridor floor y=1, flank walls one block higher (tops y=2: a mound
// crossing to the outer ground at y=1), dead-end caps both ends. Two
// opposed pacers accumulate encounters between meetings; one of them
// eventually installs a step off the rail over a flank and gets out.
{
  resetWorld("over");
  setDimension("over");
  fill(-30, 0, -30, 32, 0, 30, STONE); // outer ground, tops y=1
  fill(-7, 1, -1, 7, 1, -1, STONE); // flank walls, tops y=2
  fill(-7, 1, 1, 7, 1, 1, STONE);
  fill(-7, 1, 0, -7, 1, 0, STONE); // dead-end caps
  fill(7, 1, 0, 7, 1, 0, STONE);
  const a = mob("pig", -4.5, 0.5, Math.PI / 2, 21), b = mob("cow", 4.5, 0.5, -Math.PI / 2, 22);
  let sawStepOut = false, maxOff = 0;
  tickN([a, b], 3600, () => {
    for (const m of [a, b]) {
      maxOff = Math.max(maxOff, Math.abs(m.pos.z - 0.5));
      // Off-row while the step commit owns the mob: past the row
      // edge, or up on the flank top (the glide crosses in a few
      // ticks now, so either sighting counts).
      if (m.roam?.step === true && (Math.abs(m.pos.z - 0.5) > 0.9 || m.pos.y >= 1.9)) sawStepOut = true;
      assert.ok(Number.isFinite(m.pos.x) && m.pos.y >= 1 - 1e-3 && m.pos.y <= 2.6,
        `rail-exit: mob stays on the built levels (y=${m.pos.y.toFixed(2)})`);
    }
  });
  assert.ok(sawStepOut, "rail-exit: a mob steps off the rail over a flank (step commit off-row)");
  assert.ok(maxOff > 1.4, "rail-exit: a mob gets fully off the rail row");
  console.log("PASS onewide-rail-exit");
}
// --- trench pocket: a lone mob at the bottom of a 1-deep trench in
// flat ground (1x1 pit and 2x1/3x1 slots) steps back out to rim level.
// The 2-3 cell cases pace a servo lane (open member, never `closed` as
// a lone mob); the 1x1 case never changes cell at all — both must
// accumulate exposure encounters and take the rim step.
{
  for (const animal of KINDS) {
  for (const len of [1, 2, 3]) {
    resetWorld("over");
    setDimension("over");
    fill(-30, 0, -30, 32, 1, 30, STONE); // ground tops y=2
    fill(0, 1, 0, len - 1, 1, 0, AIR); // trench bottoms y=1
    const m = mob(animal, 0.5, 0.5, Math.PI / 2, 30 + len);
    let sawStep = false, exited = false;
    tickN([m], 3600, () => {
      if (m.roam?.step === true) sawStep = true;
      const cx = Math.floor(m.pos.x), cz = Math.floor(m.pos.z);
      const inTrench = cx >= 0 && cx < len && cz === 0 && Math.abs(m.pos.y - 1) < 0.01;
      if (!inTrench && Math.abs(m.pos.y - 2) < 0.1) exited = true;
    });
    // A 2-long body does not fit a one-cell pit: it cannot climb out of it.
    if (len < specCircles(LIVESTOCK_SPECS[animal]).box[0]) {
      assert.ok(!sawStep && !exited, `trench-${animal}-${len}x1: too long for the pit, it stays`);
      continue;
    }
    assert.ok(sawStep, `trench-${animal}-${len}x1: a step commit installs out of the trench`);
    assert.ok(exited, `trench-${animal}-${len}x1: the lone mob steps back out to rim level`);
  }
  }
  console.log("PASS onewide-trench-pocket");
}
// --- trench put-back: a lone mob that stepped out of a 2x1 trench,
// placed back inside, forgets the episode — no stale failure re-takes
// the rim immediately; it re-proves stagnation, then exits again (the
// expiring step trail may steer it to another lip, never a life ban).
{
  resetWorld("over");
  setDimension("over");
  fill(-30, 0, -30, 32, 1, 30, STONE); // ground tops y=2
  fill(0, 1, 0, 1, 1, 0, AIR); // trench bottoms y=1
  const m = mob("pig", 0.5, 0.5, Math.PI / 2, 32);
  const phase = (label) => {
    let escaped = false, firstStep = -1, clearedAtTake = false;
    const climbModes = new Set();
    tickN([m], 3600, (t) => {
      if (firstStep < 0 && m.roam?.step === true) {
        firstStep = t;
        // At the install the crossing is only armed (counters kept);
        // the settle on the landing forgets the whole episode.
        // The unstick door, the other way out, forgets it on the spot.
        const seen = [...(m._ledgeSeen?.values() ?? [])];
        clearedAtTake = seen.every((r) => r.n <= 1) || seen.some((r) => r.pending != null);
      }
      if (m.pos.y > 1.05 && m.pos.y < 1.95) climbModes.add(mobMode(m));
      const cx = Math.floor(m.pos.x), cz = Math.floor(m.pos.z);
      const inTrench = cx >= 0 && cx < 2 && cz === 0 && Math.abs(m.pos.y - 1) < 0.01;
      if (!inTrench && Math.abs(m.pos.y - 2) < 0.1) escaped = true;
    });
    assert.ok(escaped, `trench-putback ${label}: the mob steps back out to rim level`);
    assert.ok(climbModes.has("step") && ![...climbModes].some((mm) => mm === "hop"),
      `trench-putback ${label}: the climb reads step (yellow), never hop (got ${[...climbModes].join(",")})`);
    return { firstStep, clearedAtTake };
  };
  const p1 = phase("first");
  assert.ok(p1.clearedAtTake, "trench-putback first: the exit arms its crossing (episode forgotten at settle)");
  m.pos.x = 0.5; m.pos.y = 1; m.pos.z = 0.5;
  m.vel.x = 0; m.vel.y = 0; m.vel.z = 0;
  m.lane = null; m.roam = null; m.followLine = null;
  m.yaw = Math.PI / 2; m.yawTarget = Math.PI / 2; m.stuckT = 0;
  resetMobMotion(m); // what a real put-back runs (carry.js)
  const p2 = phase("put-back");
  assert.ok(p2.firstStep > 30, `trench-putback put-back: no stale-memory instant re-take (first step @${p2.firstStep})`);
  assert.ok(p2.clearedAtTake, "trench-putback put-back: the second exit arms again");
  console.log("PASS onewide-trench-putback");
}
// --- trench middle exit only: a long 1-wide trench whose ends are
// walled +2 and whose side rims are walled +2 everywhere except one
// north gap mid-trench. Lip visits accumulate at the gap's lip cell
// on every pass; the exit installs there, never at an end.
for (const animal of KINDS) {
  // End/rim walls stand stepUp+2 above the trench floor (impassable
  // to this kind): pig walls top y=4 (blocks y2..3), cat top y=8.
  const wallTopY = (LIVESTOCK_SPECS[animal].stepUp ?? 1) + 3;
  resetWorld("over");
  setDimension("over");
  fill(-30, 0, -30, 32, 1, 30, STONE); // ground tops y=2
  fill(0, 1, 0, 9, 1, 0, AIR); // trench bottoms y=1, x=0..9
  fill(-1, 2, 0, -1, wallTopY - 1, 0, STONE); // west end wall
  fill(10, 2, 0, 10, wallTopY - 1, 0, STONE); // east end wall
  fill(0, 2, -1, 4, wallTopY - 1, -1, STONE); // north rim walls west of the gap
  fill(6, 2, -1, 9, wallTopY - 1, -1, STONE); // north rim walls east of the gap
  fill(0, 2, 1, 9, wallTopY - 1, 1, STONE); // south rim walls everywhere
  const m = mob(animal, 0.5, 0.5, Math.PI / 2, 77);
  let firstTarget = null, firstLip = null, escaped = false;
  tickN([m], 5400, (t) => {
    if (firstTarget == null && m.roam?.step === true) {
      firstTarget = { x: m.target?.x, z: m.target?.z };
      firstLip = { x: Math.floor(m.pos.x), z: Math.floor(m.pos.z) };
    }
    const cx = Math.floor(m.pos.x), cz = Math.floor(m.pos.z);
    if (Math.abs(m.pos.y - 2) < 0.1 && !(cx >= 0 && cx <= 9 && cz === 0)) escaped = true;
  });
  assert.ok(firstTarget != null, `trench-middle ${animal}: a step commit installs out of the trench`);
  assert.ok(firstTarget.z === -0.5 && firstTarget.x === 5.5 && firstLip.x === 5 && firstLip.z === 0,
    `trench-middle ${animal}: the exit is the mid-trench north gap taken cardinally (target ${firstTarget.x},${firstTarget.z} from lip ${firstLip.x},${firstLip.z})`);
  assert.ok(escaped, `trench-middle ${animal}: the mob climbs out through the gap`);
}
console.log("PASS onewide-trench-middle-exit");
// --- trench-5 straight exit: a lone mob pacing a straight 5-cell
// trench (ends and sides all open) exits straight out an end —
// approach-relative tier 0 — never a side diagonal taken mid-turn
// at a lane head, and never a side exit while the straight end
// edge was visited within the deferral window.
{
  resetWorld("over");
  setDimension("over");
  fill(-30, 0, -30, 32, 1, 30, STONE); // ground tops y=2
  fill(0, 1, 0, 4, 1, 0, AIR); // trench bottoms y=1, x=0..4
  const m = mob("pig", 0.5, 0.5, Math.PI / 2, 91);
  let firstTarget = null, escaped = false;
  tickN([m], 5400, (t) => {
    if (firstTarget == null && m.roam?.step === true) firstTarget = { x: m.target?.x, z: m.target?.z };
    const cx = Math.floor(m.pos.x), cz = Math.floor(m.pos.z);
    if (Math.abs(m.pos.y - 2) < 0.1 && !(cx >= 0 && cx <= 4 && cz === 0)) escaped = true;
  });
  assert.ok(firstTarget != null, "trench5-straight: a step commit installs out of the trench");
  assert.ok(firstTarget.z === 0.5 && (firstTarget.x === -0.5 || firstTarget.x === 5.5),
    `trench5-straight: the first exit is straight out an end (target ${firstTarget.x},${firstTarget.z})`);
  assert.ok(escaped, "trench5-straight: the mob steps out to rim level");
  console.log("PASS onewide-trench5-straight");
}
// --- trench-5 straight, mid spawn: spawned in the middle cell
// having never visited either end, the first exit is still straight
// out an end — the wide-scan deferral sees the end edge ahead
// (unvisited) and holds the side exits until the mob gets there.
{
  resetWorld("over");
  setDimension("over");
  fill(-30, 0, -30, 32, 1, 30, STONE); // ground tops y=2
  fill(0, 1, 0, 4, 1, 0, AIR); // trench bottoms y=1, x=0..4
  const m = mob("pig", 2.5, 0.5, Math.PI / 2, 92);
  let firstTarget = null, escaped = false;
  tickN([m], 5400, (t) => {
    if (firstTarget == null && m.roam?.step === true) firstTarget = { x: m.target?.x, z: m.target?.z };
    const cx = Math.floor(m.pos.x), cz = Math.floor(m.pos.z);
    if (Math.abs(m.pos.y - 2) < 0.1 && !(cx >= 0 && cx <= 4 && cz === 0)) escaped = true;
  });
  assert.ok(firstTarget != null, "trench5-mid: a step commit installs out of the trench");
  assert.ok(firstTarget.z === 0.5 && (firstTarget.x === -0.5 || firstTarget.x === 5.5),
    `trench5-mid: the first exit is straight out an end (target ${firstTarget.x},${firstTarget.z})`);
  assert.ok(escaped, "trench5-mid: the mob steps out to rim level");
  console.log("PASS onewide-trench5-mid-spawn");
}
// --- trench-5 straight, cow: the long nose turns at lane heads in
// the penultimate cell — the straight end edge counts and installs
// from there (virtual lip), so the cow still exits straight, in
// the middle-of-trench sides are never taken first.
{
  resetWorld("over");
  setDimension("over");
  fill(-30, 0, -30, 32, 1, 30, STONE); // ground tops y=2
  fill(0, 1, 0, 4, 1, 0, AIR); // trench bottoms y=1, x=0..4
  const m = mob("cow", 0.5, 0.5, Math.PI / 2, 93);
  let firstTarget = null, escaped = false;
  tickN([m], 5400, (t) => {
    if (firstTarget == null && m.roam?.step === true) firstTarget = { x: m.target?.x, z: m.target?.z };
    const cx = Math.floor(m.pos.x), cz = Math.floor(m.pos.z);
    if (Math.abs(m.pos.y - 2) < 0.1 && !(cx >= 0 && cx <= 4 && cz === 0)) escaped = true;
  });
  assert.ok(firstTarget != null, "trench5-cow: a step commit installs out of the trench");
  assert.ok(firstTarget.z === 0.5 && (firstTarget.x === -0.5 || firstTarget.x === 5.5),
    `trench5-cow: the first exit is straight out an end (target ${firstTarget.x},${firstTarget.z})`);
  assert.ok(escaped, "trench5-cow: the mob steps out to rim level");
  console.log("PASS onewide-trench5-cow");
}
// --- R1 flat: a drop of any depth reads as a flank (no maxDrop rule in
// the topology), so muret tops and wall+drop strips are 1-wide exactly
// like tunnels; a lane between 1-high murets stays 1-wide.
{
  // Muret top strip (drop both sides).
  resetWorld("over"); setDimension("over");
  fill(-12, 0, -12, 24, 0, 24, STONE);
  fill(0, 1, 0, 5, 1, 0, STONE);
  const onTop = makeFarmMob("pig", 2.5, 2, 0.5, Math.PI / 2, 51);
  for (const x of [1, 2, 3]) assert.ok(isOnewideCell(onTop, x, 0), `R1-flat: muret-top cell ${x} is 1-wide`);
  assert.ok(!isOnewideCell(onTop, 2, 1), "R1-flat: ground cell beside the top is not (wrong datum)");
  // Lane between two 1-high murets (walls both sides).
  resetWorld("over"); setDimension("over");
  fill(-12, 0, -12, 24, 0, 24, STONE);
  fill(0, 1, -1, 5, 1, -1, STONE);
  fill(0, 1, 1, 5, 1, 1, STONE);
  const inLane = makeFarmMob("pig", 2.5, 1, 0.5, Math.PI / 2, 52);
  assert.ok(isOnewideCell(inLane, 2, 0), "R1-flat: lane between 1-high murets is 1-wide");
  // Wall one side (+1), drop the other: still 1-wide.
  resetWorld("over"); setDimension("over");
  fill(-12, 0, -12, 24, 0, 24, STONE);
  fill(0, 1, 0, 5, 1, 0, STONE);
  fill(0, 1, 1, 5, 2, 1, STONE);
  const onStrip = makeFarmMob("pig", 2.5, 2, 0.5, Math.PI / 2, 53);
  assert.ok(isOnewideCell(onStrip, 2, 0), "R1-flat: wall+drop strip is 1-wide");
  console.log("PASS onewide-r1-flat");
}
// --- muret-top rail: two mobs on a 1-high muret form a closed rail
// (servo lane + meetings on the faîte), and a pacer eventually steps
// off the top to the ground between meetings.
{
  resetWorld("over");
  setDimension("over");
  fill(-30, 0, -30, 32, 0, 30, STONE); // ground tops y=1
  fill(-6, 1, 0, 6, 1, 0, STONE); // muret tops y=2
  const a = makeFarmMob("pig", -3.5, 2, 0.5, Math.PI / 2, 42); a.target = null;
  const b = makeFarmMob("cat", 3.5, 2, 0.5, -Math.PI / 2, 43); b.target = null;
  let sawClosedLane = false, sawMeeting = false, exited = false;
  tickN([a, b], 3600, () => {
    for (const m of [a, b]) {
      if (m.lane && m._onewide?.closed) sawClosedLane = true;
      if (Math.abs(m.pos.y - 1) < 0.01 && Math.abs(m.pos.z - 0.5) > 0.9) exited = true;
      assert.ok(Number.isFinite(m.pos.x) && m.pos.y >= 1 - 1e-3 && m.pos.y <= 2.6,
        `muret-rail: mob stays on built levels (y=${m.pos.y.toFixed(2)})`);
    }
    if (a._onewide?.meetings?.get(b)?.active) sawMeeting = true;
  });
  assert.ok(sawClosedLane, "muret-rail: the faîte engages the closed-rail servo lane");
  assert.ok(sawMeeting, "muret-rail: two pacers meet on the faîte");
  assert.ok(exited, "muret-rail: a pacer eventually steps off the top to the ground");
  console.log("PASS onewide-muret-rail");
}
// --- trench with two mobs: a live meeting in a 2-cell pocket never
// clears (bodies cannot pass), yet both mobs abandon independently
// through the tiny-pocket waiver — same geometry, same steps as alone.
{
  resetWorld("over");
  setDimension("over");
  fill(-30, 0, -30, 32, 1, 30, STONE);
  fill(0, 1, 0, 1, 1, 0, AIR);
  const a = mob("pig", 0.5, 0.5, Math.PI / 2, 61), b = mob("pig", 1.5, 0.5, -Math.PI / 2, 62);
  const out = new Set();
  tickN([a, b], 3600, () => {
    for (const m of [a, b]) {
      const cx = Math.floor(m.pos.x), cz = Math.floor(m.pos.z);
      if (!((cx === 0 || cx === 1) && cz === 0) && Math.abs(m.pos.y - 2) < 0.1) out.add(m);
    }
  });
  assert.ok(out.has(a) && out.has(b), "trench-2mobs: both mobs abandon the trench independently");
  console.log("PASS onewide-trench-two-mobs");
}
// --- muret re-take: a mob that stepped down a height-2 muret via its
// side step, put back on top (same mob, trail intact), steps down
// again once the trail entry expires — no life-long ban on a sole exit.
{
  resetWorld("over");
  setDimension("over");
  fill(-30, 0, -30, 32, 0, 30, STONE); // ground tops y=1
  fill(-6, 1, 0, 6, 2, 0, STONE); // muret tops y=3
  fill(0, 1, 1, 0, 1, 1, STONE); // side step tops y=2
  const m = makeFarmMob("pig", -3.5, 3, 0.5, Math.PI / 2, 71);
  m.target = null;
  const phase = (label) => {
    let escaped = false;
    tickN([m], 3600, () => { if (Math.abs(m.pos.y - 1) < 0.01) escaped = true; });
    assert.ok(escaped, `muret-retake ${label}: the mob steps down to the ground`);
  };
  phase("first");
  m.pos.x = -3.5; m.pos.y = 3; m.pos.z = 0.5;
  m.vel.x = 0; m.vel.y = 0; m.vel.z = 0;
  m.lane = null; m.roam = null; m.followLine = null;
  m.yaw = Math.PI / 2; m.yawTarget = Math.PI / 2; m.stuckT = 0;
  phase("put-back");
  console.log("PASS onewide-muret-retake");
}
// --- lone muret top: a single mob on a 1-high muret is an OPEN member
// (never closed, <2 census) yet the servo lane still engages on the
// faîte — its tunnel gate reads the flat topology (drop flanks are
// walled), not legacy steppability.
{
  resetWorld("over");
  setDimension("over");
  fill(-30, 0, -30, 32, 0, 30, STONE);
  fill(-6, 1, 0, 6, 1, 0, STONE);
  const m = makeFarmMob("pig", -3.5, 2, 0.5, Math.PI / 2, 81);
  m.target = null;
  let sawOpenLane = false;
  tickN([m], 600, () => {
    if (m.lane && m._onewide && !m._onewide.closed) sawOpenLane = true;
  });
  assert.ok(sawOpenLane, "muret-lone: the servo lane engages for a lone mob on the faîte");
  console.log("PASS onewide-muret-lone-lane");
}
// --- dead-end staircase top: a 1-wide flight of 1x1 columns (+1 per
// tread) rising from open floor to a lone top cell, no flat onward. The
// yellow chain climbs it; at the top the 1-wide membership engages the
// servo lane directly (never a wall-follow latch), and the clear descent
// ahead of the intended heading exits in yellow immediately — no
// lane-less stand, no stall proof, no reversing at the lip.
{
  resetWorld("over"); setDimension("over");
  fill(-30, 0, -30, 32, 0, 30, STONE); // floor tops y=1
  for (const [x, top] of [[0, 2], [1, 3], [2, 4], [3, 5], [4, 6]]) fill(x, 0, 0, x, top - 1, 0, STONE);
  for (const kind of KINDS) {
    // Descent goal from the drop window: the floor east of the top
    // cell is 5 below it (top y=6, floor y=1) — inside a drop-5 cat's
    // window, so the cat exits east off the top in yellow; pig/cow
    // (drop 1) can only retrace west down the treads to x<1.
    const dropEast = (LIVESTOCK_SPECS[kind].drop ?? 1) >= 5;
    const m = makeFarmMob(kind, -2.5, 1, 0.5, Math.PI / 2, kind === "pig" ? 91 : 92);
    m.target = null; m.wanderT = 1e9; m.stepRng = () => 0;
    let topped = -1, descended = -1, sawClimb = false, sawDescent = false;
    let firstEngage = -1, descentStepAt = -1, sawRideAsMember = false;
    let still = 0, maxStill = 0;
    tickN._cell = null;
    tickN([m], 3600, (t) => {
      if (m.roam?.step === true && topped < 0) sawClimb = true;
      if (topped < 0 && m.pos.y >= 6 - 1e-3) topped = t;
      if (topped >= 0) {
        if (firstEngage < 0 && (m.lane != null || m.roam?.step === true)) firstEngage = t;
        if (m._onewide && m.wallFollow === true) sawRideAsMember = true;
        if (m.roam?.step === true && m.pos.y < 6 - 1e-3) {
          sawDescent = true;
          if (descentStepAt < 0) descentStepAt = t;
        }
        const cell = `${Math.floor(m.pos.x)},${Math.floor(m.pos.z)},${Math.round(m.pos.y * 10)}`;
        if (cell === tickN._cell) { still++; maxStill = Math.max(maxStill, still); }
        else { tickN._cell = cell; still = 0; }
        if (descended < 0 && m.pos.y <= 1 + 1e-3 && (dropEast || m.pos.x < 1)) descended = t;
      }
    });
    assert.ok(sawClimb, `${kind}-deadend-stair: the yellow chain climbs the flight`);
    assert.ok(topped >= 0, `${kind}-deadend-stair: the mob reaches the lone top cell`);
    assert.ok(firstEngage >= 0 && firstEngage - topped <= 60,
      `${kind}-deadend-stair: lane or yellow engages within 60 ticks of the top (engaged@${firstEngage} topped@${topped})`);
    assert.ok(!sawRideAsMember, `${kind}-deadend-stair: a 1-wide member never wall-follows at the top`);
    assert.ok(descentStepAt >= 0 && descentStepAt - topped <= 180,
      `${kind}-deadend-stair: the descent step installs promptly (step@${descentStepAt} topped@${topped})`);
    assert.ok(descended >= 0 && descended - topped <= 600,
      `${kind}-deadend-stair: prompt descent after the top (topped@${topped} descended@${descended})`);
    assert.ok(sawDescent, `${kind}-deadend-stair: the descent rides a yellow step commit`);
    assert.ok(maxStill <= 150, `${kind}-deadend-stair: no long freeze at the lip (max still ${maxStill} ticks)`);
  }
  console.log("PASS onewide-deadend-stair");
}
// --- diagonal rail: corner-touching 1-wide cells ------------------------
// A diagonal strip of single blocks over lower ground: cells (i,i) touch
// only at corner points, the lateral cells are one block lower (drop
// flanks at the datum). The gated diagonal edge (both laterals non-flat,
// body sweep clear) rails it exactly like a cardinal corridor; solid
// laterals are a zero-width pinch no edge crosses.
function diagStripWorld(mode) {
  resetWorld("over"); setDimension("over");
  fill(-8, 0, -8, 24, 0, 24, STONE); // outer ground tops y=1
  for (let i = 0; i < 13; i++) fill(i, 1, i, i, 1, i, STONE); // strip tops y=2
  if (mode === "solid" || mode === "mixed") {
    for (let i = 0; i < 12; i++) fill(i + 1, 1, i, i + 1, 2, i, STONE);
  }
  if (mode === "solid") {
    for (let i = 0; i < 12; i++) fill(i, 1, i + 1, i, 2, i + 1, STONE);
  }
  if (mode === "flat2x2") {
    for (let i = 0; i < 12; i++) { fill(i + 1, 1, i, i + 1, 1, i, STONE); fill(i, 1, i + 1, i, 1, i + 1, STONE); }
  }
}
const DIAG_CELLS = Array.from({ length: 13 }, (_, i) => [i, i]);
{
  const probe = makeFarmMob("pig", 5.5, 2, 5.5, Math.PI / 4, 1); probe.target = null;
  diagStripWorld("drop");
  assert.ok(isOnewideCell(probe, 5, 5), "diag R1: a corner-touching strip cell is 1-wide");
  assert.ok(isOnewideDiagEdge(probe, 5, 5, 1, 1), "diag R1: the gated diagonal edge exists over drop laterals");
  assert.ok(!isOnewideCell(probe, 6, 5) && !isOnewideCell(probe, 5, 6), "diag R1: the lateral ground cells are not 1-wide at the strip datum");
  diagStripWorld("solid");
  assert.ok(isOnewideCell(probe, 5, 5), "diag R1: a pinched cell still reads 1-wide");
  assert.ok(!isOnewideDiagEdge(probe, 5, 5, 1, 1), "diag R1: two solid laterals are a pinch — no diagonal edge");
  diagStripWorld("mixed");
  assert.ok(!isOnewideDiagEdge(probe, 5, 5, 1, 1), "diag R1: one solid lateral refuses the centre-line sweep");
  diagStripWorld("flat2x2");
  assert.ok(!isOnewideCell(probe, 5, 5), "diag R1: a flat 2x2 reads out, diagonal or not");
  console.log("PASS onewide-diag-r1");
}
{
  // Pinch pair: members either side of a solid corner never meet.
  carve(DIAG_CELLS);
  const a = mob("pig", 0.5, 0.5, Math.PI / 4, 51), b = mob("pig", 1.5, 1.5, -3 * Math.PI / 4, 52);
  for (let t = 0; t < 120; t++) prepareOnewide([a, b], DT);
  assert.ok(a._onewide && b._onewide, "diag pinch: both bodies are rail members");
  assert.ok(!onewideMeeting(a, b) && !onewideMeeting(b, a), "diag pinch: no meeting crosses a solid corner");
  tickN([a], 600, () => {
    assert.equal(Math.floor(a.pos.x), 0, "diag pinch: the lone body stays in its cell");
    assert.equal(Math.floor(a.pos.z), 0, "diag pinch: the lone body stays in its cell");
    assert.ok(!(a.lane && Math.abs(Math.sin(a.lane.axis)) > 0.6 && Math.abs(Math.cos(a.lane.axis)) > 0.6),
      "diag pinch: no diagonal lane ever engages");
  });
  console.log("PASS onewide-diag-pinch");
}
{
  // Lone mob: the diagonal lane engages and paces the strip end to end.
  diagStripWorld("drop");
  const m = makeFarmMob("pig", 0.5, 2, 0.5, Math.PI / 4, 7); m.target = null;
  let sawDiag = false, minS = Infinity, maxS = -Infinity;
  tickN([m], 1800, () => {
    if (m.lane && Math.abs(Math.sin(m.lane.axis)) > 0.6 && Math.abs(Math.cos(m.lane.axis)) > 0.6) sawDiag = true;
    const sNow = (m.pos.x + m.pos.z) / 2;
    if (Math.abs(m.pos.x - m.pos.z) < 0.75 && sNow > -0.5 && sNow < 13) {
      // Feet may dip a few cm at a corner point (support narrows to the
      // two diagonal quadrants there) but never settle to the ground.
      assert.ok(m.pos.y > 1.5, `diag lone: on the strip line the feet stay on the strip, never the ground (y=${m.pos.y})`);
      const s = (m.pos.x + m.pos.z) / 2;
      minS = Math.min(minS, s); maxS = Math.max(maxS, s);
    }
  });
  assert.ok(sawDiag, "diag lone: a diagonal lane axis engaged");
  assert.ok(maxS > 11, `diag lone: reached the far end (s=${maxS.toFixed(2)})`);
  assert.ok(minS < 2, `diag lone: paced back to the near end (s=${minS.toFixed(2)})`);
  console.log("PASS onewide-diag-lone");
}
{
  // File on the diagonal strip: same direction never sidesteps (R6).
  diagStripWorld("drop");
  const lead = makeFarmMob("pig", 6.5, 2, 6.5, Math.PI / 4, 41); lead.target = null; lead.speed *= 0.4;
  const foll = makeFarmMob("cat", 4.4, 2, 4.4, Math.PI / 4, 42); foll.target = null;
  let file = false, maxOff = 0;
  tickN([lead, foll], 600, () => {
    const mt = foll._onewide?.meetings?.get(lead);
    if (mt?.active && !mt.crossing) file = true;
    if (Math.hypot(lead.pos.x - foll.pos.x, lead.pos.z - foll.pos.z) < 2.5) maxOff = Math.max(maxOff, Math.abs(foll._lineOff ?? 0));
  });
  assert.ok(file, "diag R6: the catch-up opens a file meeting");
  assert.ok(maxOff < 0.02, `diag R6: a file never sidesteps (offset ${maxOff.toFixed(3)})`);
  console.log("PASS onewide-diag-file");
}
// Pair crossings and crowds on the diagonal strip (real farm tick). The
// strip is open (drop flanks, lip exits at both ends — like a muret-top
// rail), so bodies pace and cross on it, then eventually step off the
// ends; the rigs pin the on-strip behaviour: crossings, no stall, no
// rock, no merged cores, rail kept while a member.
function diagRun(n, seed, seconds = 30) {
  return runScene({ name: `diag-n${n}`, build: (s) => {
    diagStripWorld("drop");
    let mobs;
    if (n === 2) {
      const a = makeFarmMob("pig", 0.5, 2, 0.5, Math.PI / 4, s * 10 + 1);
      const b = makeFarmMob("cow", 12.5, 2, 12.5, -3 * Math.PI / 4, s * 10 + 2);
      mobs = [a, b];
    } else {
      mobs = placeOnShape(DIAG_CELLS, 0, 0, n, s);
      for (const m of mobs) m.pos.y = 2;
    }
    for (const m of mobs) { m.target = null; m.wanderT = 1e9; }
    return { mobs };
  } }, { seconds, seed });
}
for (const seed of [1, 2, 3]) {
  const r = diagRun(2, seed);
  const tag = `diag-n2#${seed}`;
  assert.equal(r.stuck.count, 0, `${tag}: never stuck (${JSON.stringify(r.stuckEps[0] ?? null)})`);
  assert.equal(r.wallTicks, 0, `${tag}: no body in rock`);
  assert.equal(r.perMobMin.snaps, 0, `${tag}: no snap`);
  assert.ok((r.onewide?.crossings ?? 0) >= 1, `${tag}: the pair crosses on the strip (${r.onewide?.crossings})`);
  assert.ok((r.onewide?.lostRailS ?? 0) < 0.3, `${tag}: members keep their rail (${r.onewide?.lostRailS}s off)`);
  assert.ok(r.peer.solidCoreMax <= N_CORE, `${tag}: cores never merge outside a ghost pass (${r.peer.solidCoreMax})`);
  console.log(`PASS onewide-diag-pair#${seed}`);
}
for (const [n, seed] of [[3, 1], [3, 2], [5, 1], [5, 2]]) {
  const r = diagRun(n, seed);
  const tag = `diag-n${n}#${seed}`;
  assert.ok(r.stuck.maxS < 2, `${tag}: no stall of 2 s or more (${JSON.stringify(r.stuckEps[0] ?? null)})`);
  assert.equal(r.wallTicks, 0, `${tag}: no body in rock`);
  assert.equal(r.perMobMin.snaps, 0, `${tag}: no snap`);
  assert.ok((r.onewide?.meetings ?? 0) >= 1, `${tag}: the crowd meets on the strip (${r.onewide?.meetings})`);
  assert.ok(r.peer.solidCoreMax <= N_CORE, `${tag}: cores never merge outside a ghost pass (${r.peer.solidCoreMax})`);
  assert.ok((r.onewide?.lostRailS ?? 0) < 0.3, `${tag}: members keep their rail (${r.onewide?.lostRailS}s off)`);
  console.log(`PASS onewide-diag-crowd-n${n}#${seed}`);
}
{
  // Cat pair on the diagonal strip: the cat's hw (0.16) lets it
  // sidestep off the strip line during the meeting (footing narrows
  // at the corner_touch cells), so the pair resolves by the cat
  // yielding off-strip rather than an on-strip swap — crossings
  // reads 0 by design. What must hold: a meeting opens and the
  // bodies get past each other (separation after the meeting).
  diagStripWorld("drop");
  const a = makeFarmMob("cat", 0.5, 2, 0.5, Math.PI / 4, 11); a.target = null; a.wanderT = 1e9;
  const b = makeFarmMob("pig", 12.5, 2, 12.5, -3 * Math.PI / 4, 12); b.target = null; b.wanderT = 1e9;
  let meetSeen = false, separated = false;
  tickN([a, b], 1800, () => {
    if (a._onewide?.meetings?.get(b)?.active || b._onewide?.meetings?.get(a)?.active) meetSeen = true;
    if (meetSeen && Math.hypot(a.pos.x - b.pos.x, a.pos.z - b.pos.z) > 3.5) separated = true;
  });
  assert.ok(meetSeen, "diag cat pair: a meeting opens on the strip");
  assert.ok(separated, "diag cat pair: the meeting resolves — bodies separate past meeting range");
  console.log("PASS onewide-diag-cat-pair");
}
{
  // Exit: the strip merges into a flat apron at the same datum — the mob
  // walks the diagonal mouth out and the lane releases there.
  resetWorld("over"); setDimension("over");
  fill(-8, 0, -8, 24, 0, 24, STONE);
  for (let i = 0; i < 6; i++) fill(i, 1, i, i, 1, i, STONE);
  fill(6, 1, 6, 14, 1, 14, STONE);
  const m = makeFarmMob("pig", 0.5, 2, 0.5, Math.PI / 4, 21); m.target = null;
  let reachedApron = false, laneDropped = false;
  tickN([m], 1800, () => {
    if (m.pos.x > 8 && m.pos.z > 8 && Math.abs(m.pos.y - 2) < 0.01) reachedApron = true;
    if (reachedApron && !m.lane) laneDropped = true;
  });
  assert.ok(reachedApron, "diag exit: the mob walks out onto the flat apron through the diagonal mouth");
  assert.ok(laneDropped, "diag exit: the rail releases on the apron");
  console.log("PASS onewide-diag-exit");
}
{
  // Mixed junction: a cardinal arm leaves a diagonal strip cell — the
  // pick excludes the entry way and never re-picks inside the lock cell.
  resetWorld("over"); setDimension("over");
  fill(-8, 0, -8, 24, 0, 24, STONE);
  for (let i = 0; i < 13; i++) fill(i, 1, i, i, 1, i, STONE);
  fill(7, 1, 6, 12, 1, 6, STONE); fill(7, 1, 7, 12, 1, 7, STONE);
  const m = makeFarmMob("pig", 0.5, 2, 0.5, Math.PI / 4, 31); m.target = null;
  let sawEastArm = false, maxStill = 0, still = 0, lastCell = "";
  tickN([m], 3600, () => {
    const cell = `${Math.floor(m.pos.x)},${Math.floor(m.pos.z)}`;
    if (Math.floor(m.pos.z) === 6 && Math.floor(m.pos.x) >= 7) sawEastArm = true;
    if (cell === lastCell) { still++; maxStill = Math.max(maxStill, still); } else { still = 0; lastCell = cell; }
  });
  assert.ok(sawEastArm, "diag junction: the cardinal arm off the diagonal junction is taken");
  assert.ok(maxStill < 120, `diag junction: no cell-long freeze at the junction (${maxStill} ticks)`);
  console.log("PASS onewide-diag-junction");
}
// --- corner-touch pads: two raised 3x3 pads touching diagonally at a
// corner point. A mob shuttling far targets across the corner must
// cross the seam/a pad face once, then detour around the pads on
// the ground — never circle the contact point climbing/descending
// the faces around it forever (seam-point episode lock + door
// corner-cycle guard + planner seam filter).
{
  resetWorld("over"); setDimension("over");
  fill(-8, 0, -8, 24, 0, 24, STONE); // ground tops y=1
  fill(0, 1, 0, 2, 1, 2, STONE); // pad A tops y=2
  fill(3, 1, 3, 5, 1, 5, STONE); // pad B tops y=2, diagonal touch at (3,3)
  // One minute each: a target straight across is not always reached by then.
  let bothWays = 0, pingPong = 0;
  for (let seed = 1; seed <= 16; seed++) {
  const m = mob("pig", -1.5, -1.5, Math.PI / 4, seed);
  const altFar = (mm) => {
    const ne = mm.pos.x > 6 && mm.pos.z > 6;
    const sw = mm.pos.x < -3 && mm.pos.z < -3;
    if (!mm.target) mm.target = (mm.pos.x > 3 && mm.pos.z > 3) ? { x: -4.5, z: -4.5 } : { x: 9.5, z: 9.5 };
    else if (ne) mm.target = { x: -4.5, z: -4.5 };
    else if (sw) mm.target = { x: 9.5, z: 9.5 };
    return mm.target;
  };
  let seamCrossings = 0, upDown = 0, lastYs = 0, lastCell = "", reachedNE = false, reachedSW = false;
  for (let t = 0; t < 3600; t++) {
    m._peerIdx = 0;
    const grid = buildMobGrid([m], 3);
    planGroup([m], DT, grid);
    tickFarmMob(m, DT, altFar, m.rand, [m], grid);
    separateFarmMobs([m], grid);
    const cell = `${Math.floor(m.pos.x)},${Math.floor(m.pos.z)}`;
    if (cell !== lastCell) {
      if ((lastCell === "2,2" && cell === "3,3") || (lastCell === "3,3" && cell === "2,2")) seamCrossings++;
      lastCell = cell;
    }
    const ys = m.pos.y > 1.5 ? 1 : 0;
    if (lastYs !== 0 && ys !== lastYs) upDown++;
    if (ys !== lastYs) lastYs = ys;
    if (m.pos.x > 6 && m.pos.z > 6) reachedNE = true;
    if (m.pos.x < -3 && m.pos.z < -3) reachedSW = true;
  }
  if (reachedNE && reachedSW) bothWays++;
  if (seamCrossings > 2) pingPong++;
  assert.ok(seamCrossings <= 8, `corner-loop: the seam point is not circled forever (crossings=${seamCrossings})`);
  assert.ok(upDown <= 6, `corner-loop: no up/down circling around the contact edge (upDown=${upDown})`);
  }
  assert.ok(bothWays >= 3, `corner-loop: the mob shuttles across the corner both ways (${bothWays}/16 seeds)`);
  assert.ok(pingPong <= 4, `corner-loop: the seam point is seldom crossed again and again (${pingPong}/16 seeds)`);
  console.log("PASS onewide-corner-loop");
}
// --- checkerboard: a degree-4 diagonal lattice of 1-wide cells ----------
// Flat cells on one parity, void on the other: every flat cell touches
// its four diagonal neighbours corner-to-corner and has no cardinal
// neighbour at all. The mob must engage a diagonal lane and walk the
// lattice (every cell a junction: entry excluded, no U-turn), never
// dropping the lane to a roam the axis-separated drive cannot take.
function checkerWorld(half = 7) {
  resetWorld("over"); setDimension("over");
  for (let x = -half; x <= half; x++) for (let z = -half; z <= half; z++) {
    if (((x + z) % 2 + 2) % 2 === 0) fill(x, 0, z, x, 1, z, STONE); // flat tops y=2
  }
}
{
  checkerWorld();
  const m = makeFarmMob("pig", 0.5, 2, 0.5, 0.7, 11); m.target = null; m.wanderT = 1e9;
  const seen = new Set();
  let railTicks = 0, maxStill = 0, still = 0, lastCell = "";
  tickN([m], 1800, () => {
    assert.ok(m.pos.y > 1.5, `checker lone: feet stay on the flat cells (y=${m.pos.y})`);
    const cell = `${Math.floor(m.pos.x)},${Math.floor(m.pos.z)}`;
    seen.add(cell);
    if (cell === lastCell) { still++; maxStill = Math.max(maxStill, still); } else { still = 0; lastCell = cell; }
    if (mobMode(m) === "rail") railTicks++;
  });
  assert.ok(railTicks >= 1700, `checker lone: the diagonal lane holds (rail on ${railTicks}/1800 ticks)`);
  assert.ok(seen.size >= 15, `checker lone: the lattice is walked corner to corner (${seen.size} cells)`);
  assert.ok(maxStill < 120, `checker lone: no job-long freeze in a cell (${maxStill} ticks)`);
  console.log("PASS onewide-checker-lone");
}
{
  checkerWorld();
  const a = makeFarmMob("pig", -5.5, 2, -5.5, Math.PI / 4, 21); a.target = null; a.wanderT = 1e9;
  const b = makeFarmMob("cat", 5.5, 2, 5.5, -3 * Math.PI / 4, 22); b.target = null; b.wanderT = 1e9;
  // On a degree-4 lattice a head-on meeting resolves at the junction
  // cell: the picks diverge onto different branches (a sidestep into a
  // void corner is refused by footing, so nobody squeezes abreast).
  // What must hold: the meeting opens, resolves (they separate past
  // meeting range), and both keep walking the lattice.
  let meetSeen = false, separated = false;
  const stills = [0, 0], maxStills = [0, 0], lastCells = ["", ""];
  const cellsSeen = [new Set(), new Set()];
  tickN([a, b], 3600, (t) => {
    for (const [i, m] of [a, b].entries()) {
      assert.ok(m.pos.y > 1.5, `checker pair: feet stay on the flat cells (y=${m.pos.y})`);
      const cell = `${Math.floor(m.pos.x)},${Math.floor(m.pos.z)}`;
      cellsSeen[i].add(cell);
      if (cell === lastCells[i]) { stills[i]++; maxStills[i] = Math.max(maxStills[i], stills[i]); } else { stills[i] = 0; lastCells[i] = cell; }
    }
    if (a._onewide?.meetings?.get(b)?.active) meetSeen = true;
    if (meetSeen && Math.hypot(a.pos.x - b.pos.x, a.pos.z - b.pos.z) > 3.5) separated = true;
  });
  assert.ok(meetSeen, "checker pair: a meeting opens on a shared diagonal");
  assert.ok(separated, "checker pair: the meeting resolves — the bodies separate past meeting range");
  assert.ok(Math.max(...maxStills) < 180, `checker pair: no job-long freeze (${maxStills})`);
  assert.ok(cellsSeen[0].size >= 10 && cellsSeen[1].size >= 10,
    `checker pair: both keep walking the lattice (${cellsSeen[0].size}/${cellsSeen[1].size} cells)`);
  console.log("PASS onewide-checker-pair");
}
for (const seed of [1, 2]) {
  const r = runScene({ name: "checker-crowd", build: (s) => {
    checkerWorld();
    const spots = [[-4.5, -4.5], [4.5, 4.5], [-4.5, 3.5], [3.5, -4.5]];
    const mobs = spots.map(([x, z], i) => {
      const m = makeFarmMob(KINDS[i % KINDS.length], x, 2, z, i % 2 ? -3 * Math.PI / 4 : Math.PI / 4, s * 100 + i);
      m.target = null; m.wanderT = 1e9;
      return m;
    });
    return { mobs };
  } }, { seconds: 30, seed });
  const tag = `checker-crowd#${seed}`;
  assert.ok(r.stuck.maxS < 2, `${tag}: no stall of 2 s or more (${JSON.stringify(r.stuckEps[0] ?? null)})`);
  assert.equal(r.wallTicks, 0, `${tag}: no body in rock`);
  assert.equal(r.perMobMin.snaps, 0, `${tag}: no snap`);
  assert.ok((r.onewide?.meetings ?? 0) >= 1, `${tag}: the crowd meets on the lattice (${r.onewide?.meetings})`);
  assert.ok(r.peer.solidCoreMax <= N_CORE, `${tag}: cores never merge outside a ghost pass (${r.peer.solidCoreMax})`);
  assert.ok((r.onewide?.lostRailS ?? 0) < 0.3, `${tag}: members keep their rail (${r.onewide?.lostRailS}s off)`);
  console.log(`PASS onewide-checker-crowd#${seed}`);
}
// --- seam: two wide surfaces touching at a corner point ------------------
// Platforms A (0..1,0..1) and B (2..3,2..3) at the same datum touch only
// at the corner point (2,2): the diagonal step (1,1)->(2,2) over it is a
// gated seam edge (onewide.js seamAt) even though both ends sit inside
// 2x2 flats. The seam cells are membership cells; engagement stays
// heading-aligned, so cardinal traffic across a surface stays inert and
// a diagonal commit crosses on a 1-wide lane.
function seamWorld(mode) {
  resetWorld("over"); setDimension("over");
  fill(0, 0, 0, 1, 1, 1, STONE); // platform A tops y=2
  fill(2, 0, 2, 3, 1, 3, STONE); // platform B tops y=2
  if (mode === "drop") { fill(2, 0, 1, 2, 0, 1, STONE); fill(1, 0, 2, 1, 0, 2, STONE); }
  if (mode === "solid") { fill(2, 1, 1, 2, 2, 1, STONE); fill(1, 1, 2, 1, 2, 2, STONE); }
}
{
  const probe = makeFarmMob("pig", 1.5, 2, 1.5, Math.PI / 4, 1); probe.target = null;
  seamWorld("void");
  assert.ok(!isOnewideCell(probe, 1, 1), "seam R1: the platform corner cell is wide, not 1-wide");
  assert.ok(isOnewideSeamEdge(probe, 1, 1, 1, 1), "seam R1: the corner-touching step is a gated seam edge");
  seamWorld("drop");
  assert.ok(isOnewideSeamEdge(probe, 1, 1, 1, 1), "seam R1: drop corners keep the seam");
  seamWorld("solid");
  assert.ok(!isOnewideSeamEdge(probe, 1, 1, 1, 1), "seam R1: solid corners pinch the seam shut");
  // Bigger surfaces: 3x2 against 2x3 touching at one corner point.
  resetWorld("over"); setDimension("over");
  fill(0, 0, 0, 2, 1, 1, STONE); fill(3, 0, 2, 4, 1, 4, STONE);
  const probe2 = makeFarmMob("pig", 2.5, 2, 1.5, Math.PI / 4, 2); probe2.target = null;
  assert.ok(isOnewideSeamEdge(probe2, 2, 1, 1, 1), "seam R1: any surface sizes seam the same way");
  console.log("PASS onewide-seam-r1");
}
function seamCrossRun(mobSeed = 31) {
  seamWorld("void");
  const m = makeFarmMob("pig", 0.5, 2, 0.5, Math.PI / 4, mobSeed);
  m.target = null; m.wanderT = 1e9;
  const g = { x: 3.5, y: 2, z: 3.5 };
  let crossed = -1, railTicks = 0;
  tickN([m], 1800, (t) => {
    assert.ok(m.pos.y > 1.5, `seam cross: feet stay on the platforms (y=${m.pos.y})`);
    if (mobMode(m) === "rail") railTicks++;
    // Goal-directed heading through the seam (reinstalled whenever the
    // seam lane is not holding it): the crossing engages heading-aligned.
    if (mobMode(m) !== "rail") {
      m.target = g;
      m.roam = { mode: "commit", heading: Math.atan2(g.x - m.pos.x, g.z - m.pos.z), target: g, tgt: g, t: 0, span: 99, runT: 0 };
    }
    if (crossed < 0 && m.pos.x >= 2.5 && m.pos.z >= 2.5) crossed = t;
  });
  return { crossed, railTicks };
}
{
  const committed = seamCrossRun();
  assert.ok(committed.crossed >= 0, "seam cross: a commit through the seam crosses");
  assert.ok(committed.railTicks > 5, `seam cross: the crossing rides a 1-wide lane (${committed.railTicks} rail ticks)`);
  console.log("PASS onewide-seam-cross");
}
{
  // Cardinal traffic across the surface corner stays inert: heading
  // south off the seam cell never engages the diagonal seam lane.
  seamWorld("void");
  const m = makeFarmMob("pig", 1.5, 2, 1.5, Math.PI, 51);
  const g = { x: 1.5, y: 2, z: 0.5 };
  m.target = g; m.wanderT = 1e9;
  m.roam = { mode: "commit", heading: Math.PI, target: g, tgt: g, t: 0, span: 99, runT: 0 };
  let diagLaneTicks = 0, reachedSouth = false;
  tickN([m], 600, (t) => {
    // Inertness along the southbound leg: a persistent southbound commit
    // (reinstalled whenever the lane is not holding it) must never
    // engage the diagonal seam. The leg ends at the south target; free
    // wandering after that may legitimately head back northeast.
    if (!reachedSouth && mobMode(m) !== "rail") {
      m.target = g;
      m.roam = { mode: "commit", heading: Math.atan2(g.x - m.pos.x, g.z - m.pos.z), target: g, tgt: g, t: 0, span: 99, runT: 0 };
    }
    if (!reachedSouth) {
      assert.ok(m.pos.x < 2, "seam inert: cardinal traffic never crosses the seam");
      if (m.lane && Math.abs(Math.sin(m.lane.axis)) > 0.6 && Math.abs(Math.cos(m.lane.axis)) > 0.6) diagLaneTicks++;
      if (m.pos.z < 0.75) reachedSouth = true;
    }
  });
  assert.ok(reachedSouth, "seam inert: the southbound leg completes");
  assert.equal(diagLaneTicks, 0, "seam inert: no diagonal lane engages against the heading");
  console.log("PASS onewide-seam-inert");
}
{
  // Frontal pair on the seam (void corners): commits push both bodies
  // through the corner point; with no sidestep available (void corners)
  // the meeting resolves by yield/ghost along the centre line.
  seamWorld("void");
  const a = makeFarmMob("pig", 0.5, 2, 0.5, Math.PI / 4, 61);
  const b = makeFarmMob("cat", 3.5, 2, 3.5, -3 * Math.PI / 4, 62);
  for (const m of [a, b]) { m.target = null; m.wanderT = 1e9; }
  const goalA = { x: 3.5, y: 2, z: 3.5 }, goalB = { x: 0.5, y: 2, z: 0.5 };
  a.target = goalA; a.roam = { mode: "commit", heading: Math.PI / 4, target: goalA, tgt: goalA, t: 0, span: 99, runT: 0 };
  b.target = goalB; b.roam = { mode: "commit", heading: -3 * Math.PI / 4, target: goalB, tgt: goalB, t: 0, span: 99, runT: 0 };
  let meetSeen = false, swaps = 0, prevSign = 0;
  const stills = [0, 0], maxStills = [0, 0], lastCells = ["", ""];
  tickN([a, b], 1800, () => {
    for (const [i, m] of [a, b].entries()) {
      assert.ok(m.pos.y > 1.5, `seam pair: feet stay on the platforms (y=${m.pos.y})`);
      const cell = `${Math.floor(m.pos.x)},${Math.floor(m.pos.z)}`;
      if (cell === lastCells[i]) { stills[i]++; maxStills[i] = Math.max(maxStills[i], stills[i]); } else { stills[i] = 0; lastCells[i] = cell; }
    }
    if (a._onewide?.meetings?.get(b)?.active) meetSeen = true;
    const s = Math.sign((a.pos.x + a.pos.z) - (b.pos.x + b.pos.z));
    if (s !== 0 && prevSign !== 0 && s !== prevSign) swaps++;
    if (s !== 0) prevSign = s;
  });
  assert.ok(meetSeen, "seam pair: a meeting opens on the seam");
  assert.ok(swaps >= 1, `seam pair: the bodies get past each other (swaps=${swaps})`);
  // Anchored blue turns pace the platform perimeter slower than the
  // old slide cruise (approach + swing per corner) — the bound is a
  // job-long freeze guard, not a speed assertion: the mob keeps
  // moving within the cell throughout.
  assert.ok(Math.max(...maxStills) < 400, `seam pair: no job-long freeze (${maxStills})`);
  console.log("PASS onewide-seam-pair");
}
{
  // Nav parity, runtime: the planner routes over the seam and the
  // executor walks it (heading-aligned seam lane), void corners.
  seamWorld("void");
  const m = makeFarmMob("pig", 0.5, 2, 0.5, 0, 41);
  const plan = assignNav(m, createTarget("block", { x: 3, y: 1, z: 3 }));
  assert.ok(plan, "seam nav: a plan exists across the seam");
  const cells = plan.cells;
  const seamStep = cells.some((c, i) => i > 0 && cells[i - 1].x === 1 && cells[i - 1].z === 1 && c.x === 2 && c.z === 2);
  assert.ok(seamStep, `seam nav: the plan uses the seam step (1,1)->(2,2): ${cells.map((c) => `${c.x},${c.z}`).join(" ")}`);
  let crossed = -1;
  tickN([m], 1800, (t) => {
    assert.ok(m.pos.y > 1.5, `seam nav: feet stay on the platforms (y=${m.pos.y})`);
    if (crossed < 0 && m.pos.x >= 2 && m.pos.z >= 2 && m.pos.x + m.pos.z > 4.1) crossed = t;
  });
  assert.ok(crossed >= 0, "seam nav: the executor walks the planned seam step past the corner point");
  console.log("PASS onewide-seam-nav");
}
{
  // Wall-follow seam take: a touch ride along platform A's north edge
  // (pre-latched, pinWallRide) reaches the seam corner cell — the gated
  // diagonal is a valid exit: the ride converts to a seam lane, crosses
  // onto B, and releases into B's interior instead of dropping to roam
  // or grinding the corner.
  resetWorld("over"); setDimension("over");
  fill(0, 0, 0, 3, 1, 3, STONE); // platform A tops y=2 over void
  fill(4, 0, 4, 7, 1, 7, STONE); // platform B tops y=2
  const m = makeFarmMob("pig", 0.5, 2, 3.5, Math.PI / 2, 71);
  m.pinWallRide = true; m.wanderT = 1e9; m.target = null;
  m.lane = { axis: Math.PI / 2, entry: -Math.PI / 2, lockX: 0, lockZ: 3 };
  m.followLine = {
    axis: Math.PI / 2, line: 3.5, side: -1, rel: 1,
    virtual: true, touch: true, fresh: 0, face: 4, t: 0, wallSpan: 99,
  };
  m.yaw = Math.PI / 2; m.yawTarget = Math.PI / 2;
  let seamLane = false, reachedB = false, maxStill = 0, still = 0, lastCell = "";
  tickN([m], 1800, () => {
    assert.ok(m.pos.y > 1.5, `seam wallfollow: feet stay on the platforms (y=${m.pos.y})`);
    if (m.lane && Math.abs(Math.sin(m.lane.axis)) > 0.6 && Math.abs(Math.cos(m.lane.axis)) > 0.6) seamLane = true;
    const cell = `${Math.floor(m.pos.x)},${Math.floor(m.pos.z)}`;
    if (cell === lastCell) { still++; maxStill = Math.max(maxStill, still); } else { still = 0; lastCell = cell; }
    if (m.pos.x >= 5.5 && m.pos.z >= 5.5) reachedB = true;
  });
  assert.ok(seamLane, "seam wallfollow: the ride takes the seam as a diagonal lane exit");
  assert.ok(reachedB, "seam wallfollow: the ride crosses onto B and reaches its interior");
  assert.ok(maxStill < 180, `seam wallfollow: no job-long freeze at the corner (${maxStill} ticks)`);
  console.log("PASS onewide-seam-wallfollow");
}
{
  // Through-seam smooth: a goal-directed commit crosses the seam and
  // keeps going into B's interior — no lane-drop stall, no return trip
  // across the corner point once crossed.
  resetWorld("over"); setDimension("over");
  fill(-4, 0, -4, 12, 0, 12, STONE); // outer ground tops y=1 (drop corners)
  fill(0, 1, 0, 3, 1, 3, STONE); // platform A tops y=2
  fill(4, 1, 4, 7, 1, 7, STONE); // platform B tops y=2
  const m = makeFarmMob("pig", 0.5, 2, 0.5, Math.PI / 4, 81);
  m.target = null; m.wanderT = 1e9;
  const g = { x: 7.5, y: 2, z: 7.5 };
  let reached = false, crossedPoint = false, maxStill = 0, still = 0, lastCell = "";
  tickN([m], 1800, () => {
    if (!reached) assert.ok(m.pos.y > 1.5, `seam through: feet stay on the platforms (y=${m.pos.y})`);
    if (mobMode(m) !== "rail" && !reached) {
      m.target = g;
      m.roam = { mode: "commit", heading: Math.atan2(g.x - m.pos.x, g.z - m.pos.z), target: g, tgt: g, t: 0, span: 99, runT: 0 };
    }
    const s = (m.pos.x + m.pos.z) / 2;
    if (s > 4.05) crossedPoint = true;
    if (crossedPoint && !reached) {
      assert.ok(s > 3.9, `seam through: no return across the corner point (s=${s.toFixed(2)})`);
    }
    const cell = `${Math.floor(m.pos.x)},${Math.floor(m.pos.z)}`;
    if (cell === lastCell) { still++; maxStill = Math.max(maxStill, still); } else { still = 0; lastCell = cell; }
    if (m.pos.x >= 6.5 && m.pos.z >= 6.5) reached = true;
  });
  assert.ok(reached, "seam through: the commit reaches B's far interior in one flow");
  assert.ok(maxStill < 180, `seam through: no job-long freeze (${maxStill} ticks)`);
  console.log("PASS onewide-seam-through");
}
{
  // Seam series: three platforms in a staircase, two seam crossings in
  // one committed run (chained heading-aligned engagements, no
  // cooldown stall between seams).
  resetWorld("over"); setDimension("over");
  fill(0, 0, 0, 1, 1, 1, STONE);
  fill(2, 0, 2, 3, 1, 3, STONE);
  fill(4, 0, 4, 5, 1, 5, STONE);
  const m = makeFarmMob("pig", 0.5, 2, 0.5, Math.PI / 4, 91);
  m.target = null; m.wanderT = 1e9;
  const g = { x: 5.5, y: 2, z: 5.5 };
  let reachedC = false, maxStill = 0, still = 0, lastCell = "";
  tickN([m], 3600, () => {
    assert.ok(m.pos.y > 1.5, `seam series: feet stay on the platforms (y=${m.pos.y})`);
    if (mobMode(m) !== "rail" && !reachedC) {
      m.target = g;
      m.roam = { mode: "commit", heading: Math.atan2(g.x - m.pos.x, g.z - m.pos.z), target: g, tgt: g, t: 0, span: 99, runT: 0 };
    }
    const cell = `${Math.floor(m.pos.x)},${Math.floor(m.pos.z)}`;
    if (cell === lastCell) { still++; maxStill = Math.max(maxStill, still); } else { still = 0; lastCell = cell; }
    if (m.pos.x >= 4.5 && m.pos.z >= 4.5) reachedC = true;
  });
  assert.ok(reachedC, "seam series: both seams cross in one committed run");
  assert.ok(maxStill < 300, `seam series: no job-long freeze (${maxStill} ticks)`);
  console.log("PASS onewide-seam-series");
}
{
  // Cardinal traffic across the seam cell stays plain platform traffic
  // (latent seam membership): walking the edges of the two platforms —
  // along the north row eastward, up the east column, or away from the
  // seam cell south/west — never engages the diagonal seam lane, never
  // diverting onto the other platform, and never stalls at the corner
  // cell (engage → tunnel-drop → exitMouth-random-heading loop).
  resetWorld("over"); setDimension("over");
  fill(-6, 0, -6, 12, 0, 12, STONE); // outer ground tops y=1
  fill(0, 1, 0, 1, 1, 1, STONE); // platform A tops y=2
  fill(2, 1, 2, 3, 1, 3, STONE); // platform B tops y=2 (seam (1,1)->(2,2))
  const cardinalLeg = (label, sx, sz, syaw, tx, tz, arrivedAt, { neverB = false, seed = 31 } = {}) => {
    const m = makeFarmMob("pig", sx, 2, sz, syaw, seed);
    m.target = null; m.wanderT = 1e9;
    const g = { x: tx, y: 2, z: tz };
    m.target = g;
    m.roam = { mode: "commit", heading: Math.atan2(tx - sx, tz - sz), target: g, tgt: g, t: 0, span: 99, runT: 0 };
    let arrived = -1, diagTicks = 0, maxStill = 0, still = 0, lastCell = "";
    tickN([m], 1200, (t) => {
      if (arrived >= 0) return;
      if (neverB) assert.ok(!(m.pos.x >= 2 && m.pos.z >= 2), `${label}: cardinal traffic never enters platform B`);
      // No diagonal seam lane while still on platform A (past A's edge a
      // step flight/roam may legitimately cross B's top — not seam business).
      if (m.pos.x < 2.5 && m.pos.z < 2.5
        && m.lane && Math.abs(Math.sin(m.lane.axis)) > 0.6 && Math.abs(Math.cos(m.lane.axis)) > 0.6) diagTicks++;
      const cell = `${Math.floor(m.pos.x)},${Math.floor(m.pos.z)}`;
      if (cell === lastCell) { still++; maxStill = Math.max(maxStill, still); } else { still = 0; lastCell = cell; }
      if (arrivedAt(m)) arrived = t;
    });
    assert.equal(diagTicks, 0, `${label}: no diagonal seam lane ever engages against the heading`);
    assert.ok(maxStill < 180, `${label}: no job-long freeze on the edge (${maxStill} ticks)`);
    return arrived >= 0;
  };
  // Stepping down off the platform is a free choice: most seeds do it in 20 s.
  const most = (leg) => { let n = 0; for (let seed = 31; seed < 39; seed++) if (leg(seed)) n++; assert.ok(n >= 5, `seam-edge: the cardinal leg completes (${n}/8 seeds)`); };
  most((seed) => cardinalLeg("seam-edge east-north", 0.5, 1.5, Math.PI / 2, 4.5, 1.5,
    (m) => m.pos.x > 2.5 && m.pos.y < 1.5, { seed }));
  most((seed) => cardinalLeg("seam-edge north-east", 1.5, 0.5, 0, 1.5, 4.5,
    (m) => m.pos.z > 2.5 && m.pos.y < 1.5, { seed }));
  // Departures from the seam cell itself: a cardinal heading away from
  // the seam leaves the cell that way within a couple of seconds, with
  // no diagonal lane ever engaging (the old behaviour engaged, tunnel-
  // dropped, and exitMouth-randomized the heading from the seam cell).
  const seamDeparture = (label, syaw, tx, tz, leftCell) => {
    const m = makeFarmMob("pig", 1.5, 2, 1.5, syaw, 31);
    m.target = null; m.wanderT = 1e9;
    const g = { x: tx, y: 2, z: tz };
    m.target = g;
    m.roam = { mode: "commit", heading: syaw, target: g, tgt: g, t: 0, span: 99, runT: 0 };
    let diagTicks = 0, left = false;
    tickN([m], 180, () => {
      if (m.lane && Math.abs(Math.sin(m.lane.axis)) > 0.6 && Math.abs(Math.cos(m.lane.axis)) > 0.6) diagTicks++;
      if (leftCell(m)) left = true;
    });
    assert.equal(diagTicks, 0, `${label}: no diagonal seam lane engages against the heading`);
    assert.ok(left, `${label}: the mob leaves the seam cell toward its heading`);
  };
  seamDeparture("seam-edge south-from-seam", Math.PI, 1.5, -1.5,
    (m) => Math.floor(m.pos.z) < 1);
  seamDeparture("seam-edge west-from-seam", -Math.PI / 2, -1.5, 1.5,
    (m) => Math.floor(m.pos.x) < 1);
  console.log("PASS onewide-seam-cardinal-edges");
}
{
  // Corner point: a diagonal commit whose target is the far seam cell
  // centre itself crosses the corner point without a long freeze there
  // (heading-aligned engage, or the stall-triggered seam engage once
  // the axis-separated drive refuses both axes at the point).
  seamWorld("void");
  const m = makeFarmMob("pig", 0.5, 2, 0.5, Math.PI / 4, 31);
  m.target = null; m.wanderT = 1e9;
  const g = { x: 2.5, y: 2, z: 2.5 };
  m.target = g;
  m.roam = { mode: "commit", heading: Math.PI / 4, target: g, tgt: g, t: 0, span: 99, runT: 0 };
  let arrived = -1, maxStill = 0, still = 0, lastCell = "";
  tickN([m], 900, (t) => {
    assert.ok(m.pos.y > 1.5, `seam corner: feet stay on the platforms (y=${m.pos.y})`);
    const cell = `${Math.floor(m.pos.x)},${Math.floor(m.pos.z)}`;
    if (cell === lastCell) { still++; maxStill = Math.max(maxStill, still); } else { still = 0; lastCell = cell; }
    if (arrived < 0 && Math.hypot(m.pos.x - g.x, m.pos.z - g.z) < 0.8) arrived = t;
  });
  assert.ok(arrived >= 0, "seam corner: the far seam cell centre is reached");
  assert.ok(maxStill < 180, `seam corner: no long freeze at the corner point (${maxStill} ticks)`);
  console.log("PASS onewide-seam-corner");
}
{
  // Edge freeze (lane-less, natural coat): a mob standing off-datum at a
  // platform rim (footprint straddling the void/drop cells) froze with
  // no commit ever installing — shortStride measured a zero run in
  // every direction (its datum predicate read the start pose itself)
  // and the stillness clock never ran without a target. Both fixed:
  // shortStride rides groundStepOk (off-datum walks out freely) and
  // stallTick accrues stillness targetlessly. Spawned exactly on that
  // frozen pose (void and ground variants), natural wander only.
  for (const ground of [false, true]) {
    resetWorld("over"); setDimension("over");
    if (ground) fill(-6, 0, -6, 12, 0, 12, STONE);
    fill(0, 1, 0, 1, 1, 1, STONE); fill(2, 1, 2, 3, 1, 3, STONE);
    const m = makeFarmMob("pig", 0.98, 2, 1.82, -1.97, 31);
    let leftCell = -1, maxStill = 0, still = 0, lastCell = "";
    tickN([m], 1800, (t) => {
      const cell = `${Math.floor(m.pos.x)},${Math.floor(m.pos.z)}`;
      if (cell === lastCell) { still++; maxStill = Math.max(maxStill, still); } else { still = 0; lastCell = cell; }
      if (leftCell < 0 && cell !== "0,1") leftCell = t;
    });
    const tag = ground ? "edge-freeze ground" : "edge-freeze void";
    assert.ok(leftCell >= 0 && leftCell < 300, `${tag}: the frozen edge pose unfreezes promptly (${leftCell} ticks)`);
    assert.ok(maxStill < 180, `${tag}: no long stall anywhere on the squares (${maxStill} ticks)`);
  }
  // Natural wander across both squares (void): no edge stall anywhere,
  // and the seam keeps being used (crossings keep happening).
  resetWorld("over"); setDimension("over");
  fill(0, 1, 0, 1, 1, 1, STONE); fill(2, 1, 2, 3, 1, 3, STONE);
  const m = makeFarmMob("pig", 0.5, 2, 0.5, 0.7, 31);
  let crossings = 0, prevS = Math.sign((m.pos.x + m.pos.z) / 2 - 2), maxStill = 0, still = 0, lastCell = "";
  tickN([m], 1800, () => {
    const cell = `${Math.floor(m.pos.x)},${Math.floor(m.pos.z)}`;
    if (cell === lastCell) { still++; maxStill = Math.max(maxStill, still); } else { still = 0; lastCell = cell; }
    const s = Math.sign((m.pos.x + m.pos.z) / 2 - 2);
    if (s && prevS && s !== prevS) crossings++;
    if (s) prevS = s;
  });
  assert.ok(maxStill < 180, `edge-freeze natural: no long stall on the squares (${maxStill} ticks)`);
  assert.ok(crossings >= 3, `edge-freeze natural: the seam keeps being crossed (${crossings})`);
  console.log("PASS onewide-edge-freeze");
}
{
  // Rim pose on LOWER ground (not void): footprint straddling the
  // platform edge over the lower tread — off-datum at the start pose,
  // so datum-gated runs measure zero in every direction (the void-only
  // walk-out does not cover this). Spawned exactly on that pose with a
  // heading into the rim: must unfreeze promptly via the walk-out.
  resetWorld("over"); setDimension("over");
  fill(-6, 0, -6, 12, 0, 12, STONE);
  fill(0, 1, 0, 1, 1, 1, STONE); fill(2, 1, 2, 3, 1, 3, STONE);
  const m = makeFarmMob("pig", 0.98, 2, 1.95, -1.97, 31);
  let leftCell = -1, maxStill = 0, still = 0, lastCell = "";
  tickN([m], 1800, (t) => {
    const cell = `${Math.floor(m.pos.x)},${Math.floor(m.pos.z)}`;
    if (cell === lastCell) { still++; maxStill = Math.max(maxStill, still); } else { still = 0; lastCell = cell; }
    if (leftCell < 0 && cell !== "0,1") leftCell = t;
  });
  assert.ok(leftCell >= 0 && leftCell < 60, `edge-rim ground: the rim pose unfreezes promptly (${leftCell} ticks)`);
  assert.ok(maxStill < 180, `edge-rim ground: no long stall anywhere (${maxStill} ticks)`);
  console.log("PASS onewide-edge-rim-ground");
}
{
  // Herd nav on the two-squares seam patch (ground below, as in game):
  // four mobs nav simultaneously to opposite corners — forecast deals
  // must not bend a nav-latched mob off its planned line (the old
  // failure: bend off-route at the spawn corner, press-clock replan
  // onto a ground detour, shadow lost, give-up before arrival), and
  // meetings at the seam point must resolve without U-turn loops.
  resetWorld("over"); setDimension("over");
  fill(-6, 0, -6, 12, 0, 12, STONE);
  fill(0, 1, 0, 1, 1, 1, STONE); fill(2, 1, 2, 3, 1, 3, STONE);
  const defs = [
    ["pig", 0.5, 0.5, 3, 3, 101], ["cow", 3.5, 3.5, 0, 0, 102],
    ["cat", 0.5, 1.5, 3, 2, 103], ["cow", 2.5, 3.5, 1, 0, 104],
  ];
  const mobs = defs.map(([kind, sx, sz, tx, tz, seed]) => {
    const m = makeFarmMob(kind, sx, 2, sz, Math.atan2((tx + 0.5) - sx, (tz + 0.5) - sz), seed);
    assert.ok(assignNav(m, createTarget("block", { x: tx, y: 1, z: tz })), "herd nav: a plan exists for every mob");
    return m;
  });
  const st = mobs.map(() => ({ arrived: -1, giveUp: -1, reversals: 0, prevAxis: null }));
  tickN(mobs, 3600, (t) => {
    mobs.forEach((m, i) => {
      const s = st[i], tx = defs[i][3] + 0.5, tz = defs[i][4] + 0.5;
      if (s.arrived < 0 && Math.hypot(m.pos.x - tx, m.pos.z - tz) < 0.8 && Math.abs(m.pos.y - 2) < 0.5) s.arrived = t;
      if (s.giveUp < 0 && !m.nav && s.arrived < 0) s.giveUp = t;
      if (m.lane) {
        if (s.prevAxis != null) {
          const d = Math.abs(((m.lane.axis - s.prevAxis) % (2 * Math.PI) + 3 * Math.PI) % (2 * Math.PI) - Math.PI);
          if (d > 2.5) s.reversals++;
        }
        s.prevAxis = m.lane.axis;
      }
    });
  });
  mobs.forEach((m, i) => {
    assert.ok(st[i].arrived >= 0, `herd nav mob${i}: arrives at its corner (giveUp=${st[i].giveUp})`);
    assert.ok(st[i].giveUp < 0, `herd nav mob${i}: nav never gives up before arrival`);
    assert.ok(st[i].reversals <= 3, `herd nav mob${i}: no U-turn loops (${st[i].reversals} reversals)`);
  });
  console.log("PASS onewide-herd-nav");
}
{
  // Cross-feature herd: two nav mobs meet head-on on a diagonal stair
  // flight of floating pads (corner-touching treads, alternating
  // heights) — the locked stair segments cannot bend for a passing
  // sidestep, so the meeting resolves the designed way: nose-to-nose
  // press, nav drops (projection lost at the corner point), and the
  // step-chain wander walks both across. Arrival is deterministic
  // (seeded streams) but wander-timed: the 3D-volume planner changed
  // the wander path, so both mobs now arrive near tick 5900 instead
  // of inside 3600 — horizon 7200 with that documented.
  resetWorld("over"); setDimension("over");
  const tops = [];
  for (let i = 0; i <= 7; i++) { const top = i % 2 === 0 ? 2 : 3; tops.push(top); setBlock(i, top - 1, i, STONE); }
  // One-cell bodies: a 2-long one has no room at the bottom of these Vs.
  const a = makeFarmMob("baby_villager", 0.5, tops[0], 0.5, Math.PI / 4, 201);
  const b = makeFarmMob("cat", 7.5, tops[7], 7.5, -3 * Math.PI / 4, 202);
  assert.ok(assignNav(a, createTarget("block", { x: 7, y: tops[7] - 1, z: 7 })), "stair-cross: plan A exists");
  assert.ok(assignNav(b, createTarget("block", { x: 0, y: tops[0] - 1, z: 0 })), "stair-cross: plan B exists");
  let arrA = -1, arrB = -1;
  tickN([a, b], 7200, (t) => {
    if (arrA < 0 && Math.hypot(a.pos.x - 7.5, a.pos.z - 7.5) < 0.8 && Math.abs(a.pos.y - tops[7]) < 0.5) arrA = t;
    if (arrB < 0 && Math.hypot(b.pos.x - 0.5, b.pos.z - 0.5) < 0.8 && Math.abs(b.pos.y - tops[0]) < 0.5) arrB = t;
  });
  assert.ok(arrA >= 0, `stair-cross: mob A reaches the far pad (A at ${a.pos.x.toFixed(1)},${a.pos.y.toFixed(1)},${a.pos.z.toFixed(1)})`);
  assert.ok(arrB >= 0, `stair-cross: mob B reaches the far pad (B at ${b.pos.x.toFixed(1)},${b.pos.y.toFixed(1)},${b.pos.z.toFixed(1)})`);
  console.log("PASS onewide-nav-stair-cross");
}
// --- trench meeting: a violet outside the west mouth wants in
// (slot at the east end) while a rail mob comes out of the 6-long
// depth-1 trench. The long-range path-exiter rule aborts the
// violet before it enters: the exiter exits first, the violet
// only enters the trench afterwards.
{
  resetWorld("over");
  setDimension("over");
  fill(-8, 0, -6, 12, 1, 6, STONE); // ground tops y=2
  fill(0, 1, 0, 5, 1, 0, AIR); // trench x=0..5, floor y=1
  const violet = mob("pig", -3.5, 0.5, Math.PI / 2, 701);
  violet.pos.y = 2;
  violet.target = { x: 5.5, z: 0.5 };
  violet.roam = { mode: "commit", heading: Math.PI / 2, target: violet.target, tgt: violet.target, t: 0, span: 3600, entry: true, axis: Math.PI / 2, stallT: 0, passageKind: 1, passageKey: "over|1:0,0" };
  const exiter = mob("pig", 4.5, 0.5, -Math.PI / 2, 702);
  exiter.target = { x: -3.5, z: 0.5 };
  exiter.roam = { mode: "commit", heading: -Math.PI / 2, target: exiter.target, tgt: exiter.target, t: 0, span: 3600 };
  let exOut = -1, violetIn = -1;
  tickN([violet, exiter], 3600, (t) => {
    if (exOut < 0 && exiter.pos.x < 0 && Math.abs(exiter.pos.y - 2) < 0.1) exOut = t;
    if (violetIn < 0 && violet.pos.x >= 0 && violet.pos.x <= 5.5 &&
      Math.floor(violet.pos.z) === 0 && Math.abs(violet.pos.y - 1) < 0.1) violetIn = t;
  });
  assert.ok(exOut >= 0, "trench-meeting: the exiter gets out");
  assert.ok(violetIn < 0 || violetIn > exOut,
    `trench-meeting: violet only enters after the exiter is out (in=${violetIn} out=${exOut})`);
  console.log("PASS onewide-trench-violet-aborts-long-range");
}
// --- R8 mouth rule: both already inside the trench, deadlocked
// nose to nose (jam ticks, no motion). The entrant has the west
// mouth a short walk behind it; the exiter's way back runs to the
// east end. The entrant yields; the exiter keeps its line out.
{
  resetWorld("over");
  setDimension("over");
  fill(-8, 0, -6, 12, 1, 6, STONE);
  fill(0, 1, 0, 5, 1, 0, AIR);
  const entrant = mob("pig", 1.5, 0.5, Math.PI / 2, 711);
  const exiter = mob("pig", 2.4, 0.5, -Math.PI / 2, 712);
  jam([entrant, exiter], YIELD_T + 0.2);
  assert.ok(onewideYield(entrant) === exiter && !onewideYield(exiter),
    "trench-R8: the entrant yields, the exiter holds its way out");
  console.log("PASS onewide-trench-R8-exiter-priority");
}
console.log("onewide.test.mjs: ALL PASS");
