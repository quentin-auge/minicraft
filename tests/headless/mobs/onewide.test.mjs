// 1-wide rules (src/mobs/onewide.js), three-free, `node` direct. Rule units
// first (R1 cells, R2 members, R3 pair paths, R4 neighbours, R5 sides, R6
// files, R8 yields), then the real farm tick (audit harness) on every shape:
// two mobs exactly as clean as before, and 3–5 mobs never stuck, never
// merged, never in rock.
import assert from "node:assert/strict";
import { STONE, AIR } from "../../../src/core/blocks.js";
import { setDimension, resetWorld, setBlock } from "../../../src/core/store.js";
import {
  isOnewideCell, prepareOnewide, onewideMeeting, onewidePeers, onewideYield, onewideGhost, YIELD_T, GHOST_T,
} from "../../../src/mobs/onewide.js";
import { peerPenAt, peerStepOk } from "../../../src/mobs/mover.js";
import { mobMode } from "../../../src/mobs/modes.js";
import { runScene, makeFarmMob } from "./audit/harness.mjs";
import { ONEWIDE_SHAPES, placeOnShape } from "./audit/scenes.mjs";

const DT = 1 / 60;
const N_CORE_SOLID = 0.3;  // the designed crossing core budget (ghost passes aside)

function fill(x0, y0, z0, x1, y1, z1, id) {
  for (let x = Math.min(x0, x1); x <= Math.max(x0, x1); x++)
    for (let y = Math.min(y0, y1); y <= Math.max(y0, y1); y++)
      for (let z = Math.min(z0, z1); z <= Math.max(z0, z1); z++) setBlock(x, y, z, id);
}

// Solid block with the given cells carved out (floor y = 0, walls 1..2).
function carve(cells, extraOpen = []) {
  resetWorld("over");
  setDimension("over");
  fill(-12, 0, -12, 24, 2, 24, STONE);
  for (const [x, z] of [...cells, ...extraOpen]) fill(x, 1, z, x, 2, z, AIR);
}

function mob(kind, x, z, yaw, seed) {
  const m = makeFarmMob(kind, x, 1, z, yaw, seed);
  m.target = null;
  return m;
}

// --- R1: the 1-wide cell rule over every shape ---------------------------
{
  const probe = mob("pig", 0.5, 0.5, 0, 1);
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
  console.log("PASS onewide-r1-cells");
}

// --- R2 + R4: every member gets a context; meetings only between neighbours
{
  const cells = ONEWIDE_SHAPES.straight;
  carve(cells);
  const list = [mob("pig", 1.5, 0.5, Math.PI / 2, 2), mob("cow", 2.9, 0.5, -Math.PI / 2, 3), mob("pig", 4.3, 0.5, -Math.PI / 2, 4),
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
  const lead = mob("pig", 6.5, 0.5, Math.PI / 2, 13), foll = mob("cow", 4.4, 0.5, Math.PI / 2, 14);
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

// --- R9: a stuck pair passes through each other ---------------------------
{
  carve(ONEWIDE_SHAPES.straight);
  const a = mob("pig", 5.5, 0.5, Math.PI / 2, 51), b = mob("pig", 6.4, 0.5, -Math.PI / 2, 52);
  // A parked third body touching a from behind (no meeting: speed 0): it
  // never ghosts and keeps colliding.
  const c = mob("cow", 4.4, 0.5, -Math.PI / 2, 53);
  c.speed = 0;
  const list = [a, b, c];
  for (const m of list) m._adv = 0;
  let ghostAt = -1;
  for (let t = 0; t < Math.round(1.0 / DT); t++) {
    prepareOnewide(list, DT);
    for (const m of list) m._adv = 0;
    if (ghostAt < 0 && onewideGhost(a, b)) ghostAt = (t + 1) * DT;
  }
  assert.ok(ghostAt >= GHOST_T - 1e-9 && ghostAt < GHOST_T + 0.1, `R9: a jammed pair ghosts at ${GHOST_T}s (at ${ghostAt.toFixed(2)})`);
  assert.ok(onewideGhost(b, a), "R9: the ghost is mutual");
  assert.equal(peerPenAt(a, a.pos.x + 0.3, a.pos.z, 1, 0, a.pos.y, [b], null), 0, "R9: a ghost partner no longer collides");
  assert.ok(!onewideGhost(a, c), "R9: a body outside the rules is never ghosted");
  assert.ok(peerPenAt(a, a.pos.x - 0.2, a.pos.z, 1, 0, a.pos.y, [c], null) > 0, "R9: the third body still collides");
  // Bodies apart: the ghost ends.
  b.pos.x = 9.5;
  for (let t = 0; t < 3; t++) prepareOnewide(list, DT);
  assert.ok(!onewideGhost(a, b), "R9: the ghost ends once the bodies part");
  console.log("PASS onewide-r9-ghost");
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
      mobs.push(makeFarmMob(k % 2 ? "cow" : "pig", arm * dx + 0.5, 1, arm * dz + 0.5, Math.atan2(-dx, -dz), s * 100 + k));
    }
    return { mobs };
  } }, { seconds, seed });
}
for (const [arm, n] of [[1, 1], [1, 2], [1, 3], [1, 4], [2, 4]]) {
  for (const seed of [1, 2, 3]) {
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
const TWO_CORE = 0.2;  // two mobs: the corridor fit (0.12 straight) plus bend overshoot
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
        mob("pig", 5.5, 4.5, Math.PI, seed * 10 + 3)] };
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
      if (m.roam?.step === true && Math.abs(m.pos.z - 0.5) > 0.9) sawStepOut = true;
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
  for (const len of [1, 2, 3]) {
    resetWorld("over");
    setDimension("over");
    fill(-30, 0, -30, 32, 1, 30, STONE); // ground tops y=2
    fill(0, 1, 0, len - 1, 1, 0, AIR); // trench bottoms y=1
    const m = mob("pig", 0.5, 0.5, Math.PI / 2, 30 + len);
    let sawStep = false, exited = false;
    tickN([m], 3600, () => {
      if (m.roam?.step === true) sawStep = true;
      const cx = Math.floor(m.pos.x), cz = Math.floor(m.pos.z);
      const inTrench = cx >= 0 && cx < len && cz === 0 && Math.abs(m.pos.y - 1) < 0.01;
      if (!inTrench && Math.abs(m.pos.y - 2) < 0.1) exited = true;
    });
    assert.ok(sawStep, `trench-${len}x1: a step commit installs out of the trench`);
    assert.ok(exited, `trench-${len}x1: the lone mob steps back out to rim level`);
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
        clearedAtTake = (m._ledgeSeen?.size ?? 0) === 0 && (m._visits?.length ?? 0) === 0;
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
  assert.ok(p1.clearedAtTake, "trench-putback first: the exit forgets all remembered lips and visits");
  m.pos.x = 0.5; m.pos.y = 1; m.pos.z = 0.5;
  m.vel.x = 0; m.vel.y = 0; m.vel.z = 0;
  m.lane = null; m.roam = null; m.followLine = null;
  m.yaw = Math.PI / 2; m.yawTarget = Math.PI / 2; m.stuckT = 0;
  const p2 = phase("put-back");
  assert.ok(p2.firstStep > 30, `trench-putback put-back: no stale-memory instant re-take (first step @${p2.firstStep})`);
  assert.ok(p2.clearedAtTake, "trench-putback put-back: the second exit forgets again");
  console.log("PASS onewide-trench-putback");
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
  const b = makeFarmMob("cow", 3.5, 2, 0.5, -Math.PI / 2, 43); b.target = null;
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
  for (const kind of ["pig", "cow"]) {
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
        if (descended < 0 && m.pos.y <= 1 + 1e-3 && m.pos.x < 1) descended = t;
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
console.log("onewide.test.mjs: ALL PASS");
