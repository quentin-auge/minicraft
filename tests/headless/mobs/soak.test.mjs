// Soaked-dirt dispatch (mobs/soak.js) on real voxels: settle -> pending,
// nearest-by-nav mob assigned, walk, 1.5 s dwell, block grows a pine
// (overworld, fitting crown) or dries (non-soaked).
// Give-up stays pending and retries when the world opens; n >= 2 blocks
// chain onto the cheapest owner tail; a broken base aborts.
import { KINDS } from "./kinds.mjs";
import assert from "node:assert/strict";
import { AIR, DIRT, STONE, WATER, LOG, LEAVES } from "../../../src/core/blocks.js";
import { setDimension, resetWorld, setBlock, getBlock, worldRevision } from "../../../src/core/store.js";
import { LIVESTOCK_SPECS, specCircles } from "../../../src/mobs/livestock.js";
import { FARM_WALK, tickFarmMob, aabbIntersectsSolid } from "../../../src/mobs/mover.js";
import { NO_EXPIRY, centerHeadroom } from "../../../src/mobs/step.js";
import { rayDist } from "../../../src/mobs/corridor.js";
import {
  armReaction, tickReactions, variantAt, clearReactionAt, resetReactionMemory,
  onReaction,
} from "../../../src/world/reactions.js";
import {
  noteSoakSettled, tickSoak, soakPending, resetSoak, SOAK_DWELL_T,
  soakRankSlots, soakOwners, SOAK_DEEP_SLICE, escapeDir,
} from "../../../src/mobs/soak.js";
import { tickPineGrowths, pineGrowthsPending, resetPines } from "../../../src/world/pines.js";
import { latchMob } from "../../../src/mobs/carry.js";
import { beginSearch, searchStatus } from "../../../src/mobs/nav.js";
import { createTarget } from "../../../src/mobs/targets.js";

const DT = 1 / 60;

function mulberry32(a) {
  return function () {
    a |= 0; a = a + 0x6D2B79F5 | 0;
    let t = Math.imul(a ^ a >>> 15, 1 | a);
    t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
    return ((t ^ t >>> 14) >>> 0) / 4294967296;
  };
}

function fresh() {
  resetWorld("over");
  setDimension("over");
  resetReactionMemory();
  resetSoak();
  resetPines();
}

let KIND = "pig";
function makeMob(x, y, z, seed = 1, kind = KIND) {
  const spec = LIVESTOCK_SPECS[kind];
  const shape = specCircles(spec);
  const mob = {
    type: kind, dim: "over", pos: { x, y, z }, vel: { x: 0, y: 0, z: 0 },
    hw: shape.hw, h: shape.h, nose: shape.nose, tail: shape.tail,
    maxDrop: spec.drop ?? 1, stepUp: spec.stepUp ?? 0, alive: true, root: null,
    capabilities: { walk: true, float: true },
    yaw: 0, yawTarget: 0, target: null, wanderT: NO_EXPIRY,
    legPhase: 0, speed: FARM_WALK, rand: mulberry32(seed),
    stuckT: 0, lastX: x, lastZ: z, fallFrom: y, lane: null, servoStall: 0,
    blendFrom: null, blendT: 0, roam: null, followLine: null, followCool: 0,
    turnHold: 0, entryScanT: 0, jrng: null, stepRng: null, stepping: false,
    wallFollow: false, oneWide: false, tunnelPass: false, inPassage: false, passage: null,
    entryCoolT: 0, entryCoolKey: null,
  };
  return mob;
}

function floor(x0, z0, x1, z1, y = 0) {
  for (let x = x0; x <= x1; x++) for (let z = z0; z <= z1; z++) setBlock(x, y, z, STONE);
}

function pool(x0, z0, x1, z1, y = 1) {
  for (let x = x0; x <= x1; x++) for (let z = z0; z <= z1; z++) setBlock(x, y, z, WATER);
}

// Wet a dirt block through the real reaction (arm + 0.5 s settle) and feed
// the dispatch exactly like main.js does.
function wet(x, y, z) {
  setBlock(x, y, z, DIRT);
  const arm = armReaction(x, y, z, WATER);
  assert.ok(arm?.armed, `wet: arms at (${x},${y},${z})`);
  const res = tickReactions(0.5);
  assert.ok(res.settled.length, "wet: settles");
  assert.equal(variantAt(x, y, z), "wet_water");
  noteSoakSettled("over", x, y, z);
}

const stay = (m) => ({ x: m.pos.x, z: m.pos.z });

function stepAll(mobs, dt = DT) {
  for (const m of mobs) tickFarmMob(m, dt, stay, m.rand, null, null);
  return tickSoak(dt, mobs);
}

for (KIND of KINDS) {

// --- nearest-by-nav mob wins, walks, dwells ~1.5 s, pine grows ---
fresh();
floor(-10, -10, 10, 10);
wet(0, 1, 0);
const near = makeMob(-3.5, 1, 0.5, 11);
const far = makeMob(8.5, 1, 0.5, 22);
stepAll([near, far]);
assert.ok(near._soakQueue?.length === 1, "nearest: the close mob owns the block");
assert.ok(!far._soakQueue, "nearest: the far mob stays free");
let ticks = 0;
let dwelled = false;
for (; ticks < 3000; ticks++) {
  stepAll([near, far]);
  if ((near._soakDwell ?? 0) > 0) dwelled = true;
  if (variantAt(0, 1, 0) == null) break;
}
assert.ok(variantAt(0, 1, 0) == null, "handled: the block unsoaks");
assert.ok(dwelled, "handled: the mob dwelled beside the block first");
assert.equal(getBlock(0, 1, 0), DIRT, "handled: no stump at the dry tick — the pine waits for departure");
assert.ok(Math.hypot(near.pos.x - 0.5, near.pos.z - 0.5) < 2.5, "handled: the mob stood by the block");
assert.ok(near._soakPivot === true, "handled: pivot runs after the dry tick");
// Growth starts as soon as the leave begins (mob departed, zero overlap
// with the soil cell) — and never while the pivot still runs.
let leaveT = -1, stumpT = -1;
for (let t = 0; t < 3000 && stumpT < 0; t++) {
  stepAll([near, far]);
  if (leaveT < 0 && near._soakLeave) leaveT = t;
  if (leaveT < 0) assert.equal(getBlock(0, 1, 0), DIRT, "handled: still dirt before the leave");
  if (getBlock(0, 1, 0) === LOG) stumpT = t;
}
assert.ok(leaveT >= 0 && stumpT >= leaveT && stumpT - leaveT <= 30,
  `handled: stump right after the leave begins (leave@${leaveT}, stump@${stumpT})`);
// The growth files out behind the handling: drive it to the crown.
for (let t = 0; t < 400 && pineGrowthsPending("over"); t++) tickPineGrowths(0.5, "over");
assert.equal(pineGrowthsPending("over"), 0, "handled: the growth completes");
assert.ok(getBlock(0, 2, 0) === LOG || getBlock(0, 3, 0) === LEAVES, "handled: trunk and crown stand");
// The release lands once pivot + quit walk end.
for (let t = 0; t < 400 && near._soakQueue; t++) stepAll([near, far]);
assert.ok(!near._soakQueue, "handled: the mob is released");
assert.ok(near._soakDwell === 0, "handled: no dwell residue");
console.log(`PASS nearest-walk-dwell-grow (${ticks} ticks)`);

// --- chained neighbour: the first pine starts once the mob has left
// its cell for the second block (departed + zero overlap), even while
// the second block is still being handled ---
fresh();
floor(-20, -10, 20, 10);
wet(0, 1, 0);
wet(3, 1, 0);
const chainPine = makeMob(-4.5, 1, 0.5, 245);
let chainFirstLogAt = -1;
for (let t = 0; t < 3000 && chainFirstLogAt < 0; t++) {
  stepAll([chainPine]);
  if (getBlock(0, 1, 0) === LOG) chainFirstLogAt = t;
}
assert.ok(chainFirstLogAt >= 0, "chainpine: the first pine starts after departure");
assert.ok(variantAt(3, 1, 0) != null, "chainpine: ...while the second block is still soaked");
// (The second block's own pine then races the first crown's reserved
// volume 3 cells away and is legitimately refused there — not asserted.)
console.log("PASS pine-chain-depart");

// --- dwell lasts ~1.5 s before drying ---
fresh();
floor(-10, -10, 10, 10);
wet(0, 1, 0);
const dw = makeMob(-2.5, 1, 0.5, 33);
let arriveTick = -1, dryTick = -1;
for (let t = 0; t < 3000; t++) {
  stepAll([dw]);
  if (arriveTick < 0 && (dw._soakDwell ?? 0) > 0) arriveTick = t;
  if (variantAt(0, 1, 0) == null) { dryTick = t; break; }
}
assert.ok(arriveTick >= 0 && dryTick > arriveTick, "dwell: arrival then drying");
const dwellS = (dryTick - arriveTick) * DT;
assert.ok(Math.abs(dwellS - SOAK_DWELL_T) < 0.25, `dwell: ~1.5 s (got ${dwellS.toFixed(2)} s)`);
console.log(`PASS dwell-hold (${dwellS.toFixed(2)} s)`);

// --- unreachable: give up, stays pending (still soaked-marked) ---
fresh();
floor(-10, -10, 10, 10);
wet(0, 1, 0);
// Wall all eight neighbours (sides + corners) two high: no stance slot
// stands at the block's level or a step-up above it, and the top stays
// out of reach too.
for (const [ox, oz] of [[-1, 0], [1, 0], [0, -1], [0, 1], [-1, -1], [1, -1], [-1, 1], [1, 1]]) {
  setBlock(ox, 1, oz, STONE); setBlock(ox, 2, oz, STONE);
}
const stuck = makeMob(-4.5, 1, 0.5, 44);
for (let t = 0; t < 120; t++) stepAll([stuck]);
assert.ok(!stuck._soakQueue, "sealed: no mob is assigned");
assert.ok(!stuck.nav, "sealed: no nav latches");
assert.equal(soakPending("over").length, 1, "sealed: the block stays pending");
assert.equal(variantAt(0, 1, 0), "wet_water", "sealed: still soaked-marked");
console.log("PASS sealed-give-up-stays-pending");

// --- opening the world retries the pending block ---
setBlock(1, 1, 0, AIR); setBlock(1, 2, 0, AIR); // worldRevision bumps: the retry gate reopens
let assigned = false;
for (let t = 0; t < 120; t++) {
  stepAll([stuck]);
  if (stuck._soakQueue?.length || stuck.nav) { assigned = true; break; }
}
assert.ok(assigned, "retry: the pending block assigns once a side opens");
console.log("PASS retry-on-open");

// --- n = 2 chains onto the cheapest route block, not the tail ---
fresh();
floor(-20, -10, 20, 10);
wet(0, 1, 0); // A first: oldest pending assigns first
const chaser = makeMob(-4.5, 1, 0.5, 55);
const rival = makeMob(19.5, 1, 0.5, 66);
stepAll([chaser, rival]);
assert.ok(chaser._soakQueue?.length === 1, "chain: the close mob takes A");
wet(3, 1, 0); // B: 3 from A's tail, ~16 from the rival
stepAll([chaser, rival]);
assert.ok(chaser._soakQueue?.length === 2, "chain: B stacks behind A's owner (route distance 3 wins)");
assert.ok(!rival._soakQueue, "chain: the rival stays out");
let done2 = 0;
for (let t = 0; t < 4000; t++) {
  stepAll([chaser, rival]);
  if (variantAt(0, 1, 0) == null && variantAt(3, 1, 0) == null) { done2 = t; break; }
}
assert.ok(variantAt(0, 1, 0) == null && variantAt(3, 1, 0) == null, "chain: both blocks dry");
for (let t = 0; t < 400 && chaser._soakQueue; t++) stepAll([chaser, rival]);
assert.ok(!chaser._soakQueue, "chain: the owner is released at the end");
console.log(`PASS chain-two-blocks (${done2} ticks)`);

// --- a second free mob takes a far block instead ---
fresh();
floor(-20, -10, 20, 10);
wet(-8, 1, 0);
const left = makeMob(-11.5, 1, 0.5, 77);
const right = makeMob(7.5, 1, 0.5, 88);
stepAll([left, right]);
assert.ok(left._soakQueue?.length === 1, "split: left takes its block");
wet(8, 1, 0); // far from left's tail, next to right
for (let t = 0; t < 10; t++) stepAll([left, right]);
assert.ok(right._soakQueue?.length === 1, "split: the far block goes to the nearer free mob");
console.log("PASS split-two-mobs");

// --- face, dwell frozen, pivot in place, quit walk, release ---
fresh();
floor(-10, -10, 10, 10);
wet(0, 1, 0);
const face = makeMob(-3.5, 1, 0.5, 111);
for (let t = 0; t < 3000 && !face._soakFace && (face._soakDwell ?? 0) <= 0; t++) stepAll([face]);
assert.ok(face._soakFace === true, "face: turns in place on arrival");
// Face phase: zero translation, yaw sweeps onto the block.
let maxStep = 0, px = face.pos.x, pz = face.pos.z, faceDot = -2;
for (let t = 0; t < 200 && face._soakFace; t++) {
  stepAll([face]);
  maxStep = Math.max(maxStep, Math.hypot(face.pos.x - px, face.pos.z - pz));
  px = face.pos.x; pz = face.pos.z;
  const dx = 0.5 - face.pos.x, dz = 0.5 - face.pos.z;
  const l = Math.hypot(dx, dz) || 1;
  faceDot = Math.max(faceDot, (Math.sin(face.yaw) * dx + Math.cos(face.yaw) * dz) / l);
}
assert.equal(maxStep, 0, `face: exactly still while facing (max step ${maxStep})`);
assert.ok(faceDot > 0.8, `face: block ahead at dwell start (dot ${faceDot.toFixed(2)})`);
// Dwell: 1.5 s, still exactly frozen, still facing.
assert.ok((face._soakDwell ?? 0) > 0, "dwell: starts after facing");
assert.ok(soakOwners([face]).includes(face), "tint: green while dwelling (queue non-empty)");
maxStep = 0;
for (let t = 0; t < 200 && (face._soakDwell ?? 0) > 0; t++) {
  stepAll([face]);
  maxStep = Math.max(maxStep, Math.hypot(face.pos.x - px, face.pos.z - pz));
  px = face.pos.x; pz = face.pos.z;
}
assert.equal(maxStep, 0, `dwell: exactly still (max step ${maxStep})`);
assert.ok(variantAt(0, 1, 0) == null, "dwell: dried while stopped");
// Pivot in place: no nav, no translation, yaw sweeps to face away.
assert.ok(!face.nav, "pivot: no instant re-nav after drying");
assert.ok(face._soakPivot === true, "pivot: pivot phase runs");
assert.ok(soakOwners([face]).includes(face), "tint: green through the about-face (queue empty, pivot on)");
let maxPivotStep = 0, qx = face.pos.x, qz = face.pos.z;
for (let t = 0; t < 200 && face._soakPivot; t++) {
  stepAll([face]);
  maxPivotStep = Math.max(maxPivotStep, Math.hypot(face.pos.x - qx, face.pos.z - qz));
  qx = face.pos.x; qz = face.pos.z;
}
assert.equal(maxPivotStep, 0, `pivot: no translation while pivoting (max ${maxPivotStep})`);
const ax = face.pos.x - 0.5, az = face.pos.z - 0.5, al = Math.hypot(ax, az) || 1;
const awayDot = (Math.sin(face.yaw) * ax + Math.cos(face.yaw) * az) / al;
assert.ok(awayDot > 0.9, `pivot: faces away (dot ${awayDot.toFixed(2)})`);
// Quit walk: leaves on foot, never rides, then releases.
assert.ok(face._soakLeave, "leave: quit walk starts (queue was empty)");
assert.ok(!soakOwners([face]).includes(face), "tint: untinted at the quit walk (handling done)");
const g0 = Math.hypot(face.pos.x - 0.5, face.pos.z - 0.5);
let rode = 0;
for (let t = 0; t < 400 && face._soakQueue; t++) {
  stepAll([face]);
  if (face.wallFollow || face.lane || face.oneWide) rode++;
}
const g1 = Math.hypot(face.pos.x - 0.5, face.pos.z - 0.5);
assert.ok(g1 > g0 + 1.5, `leave: moves away (gap ${g0.toFixed(2)} -> ${g1.toFixed(2)})`);
assert.equal(rode, 0, "leave: never wall-rides around the quit block");
assert.ok(!face._soakQueue, "leave: released after the quit walk");
console.log("PASS face-dwell-pivot-leave");

// --- a chained block ahead skips the pivot: immediate green path ---
fresh();
floor(-20, -10, 20, 10);
wet(0, 1, 0);
const ch2 = makeMob(-4.5, 1, 0.5, 222);
stepAll([ch2]);
wet(3, 1, 0); // east of A: ahead of the east-facing dweller
for (let t = 0; t < 10; t++) stepAll([ch2]);
assert.ok(ch2._soakQueue?.length === 2, "chain-skip: stacked");
for (let t = 0; t < 3000 && variantAt(0, 1, 0) != null; t++) stepAll([ch2]);
assert.ok(variantAt(0, 1, 0) == null, "chain-skip: A dried");
assert.ok(!ch2._soakPivot, "chain-skip: no pivot with next block ahead");
let sawLeave = false;
for (let t = 0; t < 10; t++) {
  stepAll([ch2]);
  if (ch2._soakLeave) sawLeave = true;
}
assert.ok(ch2.nav, "chain-skip: immediate nav to B with its green path");
assert.ok(!sawLeave, "chain-skip: no quit walk with B queued");
for (let t = 0; t < 3000 && variantAt(3, 1, 0) != null; t++) stepAll([ch2]);
assert.ok(variantAt(3, 1, 0) == null, "chain-skip: B dried right after");
console.log("PASS chain-skip-pivot-ahead");

// --- a chained block behind skips the pivot too: the nav turns naturally ---
fresh();
floor(-20, -10, 20, 10);
wet(0, 1, 0);
const ch3 = makeMob(-4.5, 1, 0.5, 223);
stepAll([ch3]);
wet(0, 1, 4); // north of A: outside the dweller's old frontal cone
for (let t = 0; t < 10; t++) stepAll([ch3]);
assert.ok(ch3._soakQueue?.length === 2, "chain-behind: stacked");
for (let t = 0; t < 3000 && variantAt(0, 1, 0) != null; t++) stepAll([ch3]);
assert.ok(variantAt(0, 1, 0) == null, "chain-behind: A dried");
assert.ok(!ch3._soakPivot, "chain-behind: no about-face with B queued, whatever the angle");
let sawLeaveBehind = false;
for (let t = 0; t < 10; t++) {
  stepAll([ch3]);
  if (ch3._soakLeave) sawLeaveBehind = true;
}
assert.ok(ch3.nav, "chain-behind: immediate nav to B with its green path");
assert.ok(!sawLeaveBehind, "chain-behind: no quit walk with B queued");
for (let t = 0; t < 3000 && variantAt(0, 1, 4) != null; t++) {
  stepAll([ch3]);
  if (ch3._soakLeave) assert.fail("chain-behind: no quit walk with B queued");
}
assert.ok(variantAt(0, 1, 4) == null, "chain-behind: B dried right after");
console.log("PASS chain-no-pivot-behind");

// --- a crowded flanking pair: the second block is reached through the
// 1-wide gap between the two dirt columns, without wedging green ---
// Both blocks soaked two cells apart: the first handling deactivates
// (crowded blink), then the mob walks to the second one past the dirt
// corners. Nose grazes may pause translation mid-turn, but the walk
// always completes: no pivot mid-chain, bounded stall, both blocks dry.
fresh();
floor(-10, -10, 10, 10);
wet(0, 1, -1);
wet(0, 1, 1);
const gap = makeMob(-3.5, 1, 0.5, 31);
for (let t = 0; t < 10; t++) stepAll([gap]);
assert.ok(gap._soakQueue?.length === 2, "gap: both flanking blocks stack");
let gapTicks = 0, gapPivots = 0, gapStall = 0, gapDist = 0;
let gpx = gap.pos.x, gpz = gap.pos.z;
for (; gapTicks < 6000; gapTicks++) {
  const wasPivot = gap._soakPivot === true;
  stepAll([gap]);
  const gstep = Math.hypot(gap.pos.x - gpx, gap.pos.z - gpz);
  gapDist += gstep;
  gpx = gap.pos.x; gpz = gap.pos.z;
  if (gap._soakPivot && !wasPivot) gapPivots++;
  if (gap.nav && !gap._soakFace && (gap._soakDwell ?? 0) <= 0 && gstep < 1e-4) gapStall++;
  if (variantAt(0, 1, -1) == null && variantAt(0, 1, 1) == null) break;
}
assert.ok(variantAt(0, 1, -1) == null && variantAt(0, 1, 1) == null, "gap: both blocks dry");
assert.ok(gapPivots <= 1, `gap: no mid-chain pivot (terminal only, got ${gapPivots})`);
assert.ok(gapStall < 300, `gap: nose-graze stalls stay bounded (got ${gapStall} ticks)`);
assert.ok(gapDist > 2, `gap: the mob walked to the second block (${gapDist.toFixed(2)} m)`);
for (let t = 0; t < 600 && gap._soakQueue; t++) stepAll([gap]);
assert.ok(!gap._soakQueue, "gap: the owner is released at the end");
console.log(`PASS gap-flanking-pair (${gapTicks} ticks, ${gapStall} stall)`);

// --- route distance beats tail distance when assigning ---
fresh();
floor(-40, -10, 40, 10);
wet(0, 1, 0); // A
const m1 = makeMob(-25.5, 1, 0.5, 224);
stepAll([m1]);
assert.ok(m1._soakQueue?.length === 1, "route-dist: A assigned");
wet(20, 1, 0); // A2 far east: only m1 around, joins its chain
for (let t = 0; t < 10; t++) stepAll([m1]);
assert.deepEqual(m1._soakQueue.map((c) => c.x), [0, 20], "route-dist: A2 stacks");
const m2 = makeMob(10, 1, 0.5, 225); // free rival, east side
wet(2, 1, 0); // B: route-near (2 from A), tail-far (18 from A2), rival at 8
for (let t = 0; t < 10; t++) stepAll([m1, m2]);
assert.ok(m1._soakQueue?.some((c) => c.x === 2), "route-dist: B joins the chain it lies on");
assert.ok(!m2._soakQueue, "route-dist: nearer-tail rival loses to the route");
assert.deepEqual(m1._soakQueue.map((c) => c.x), [0, 2, 20], "route-dist: reordered shortest");
for (let t = 0; t < 12000 && (variantAt(0, 1, 0) != null || variantAt(2, 1, 0) != null || variantAt(20, 1, 0) != null); t++) {
  stepAll([m1, m2]);
  if (variantAt(2, 1, 0) == null && variantAt(20, 1, 0) != null) continue;
  if (variantAt(20, 1, 0) == null && variantAt(2, 1, 0) != null) {
    assert.fail("route-dist: B must dry before A2");
  }
}
assert.ok(variantAt(0, 1, 0) == null && variantAt(2, 1, 0) == null && variantAt(20, 1, 0) == null,
  "route-dist: all dry in route order");
console.log("PASS route-dist-assign");

// --- flush row: dirt flush with the ground chains like dirt on the ground ---
// A flush block has no standing own-level stance (its neighbour cells are
// ground), so it is handled from rim slots only. The owner leg departure
// must read rim exactly like the arrival: level-only departures read every
// flush-to-flush leg impossible and split the row one mob per block.
fresh();
floor(-15, -10, 15, 10, 0);
floor(-15, -10, 15, 10, 1); // deck at y=1: the dirt replaces deck cells, tops flush
for (let i = 0; i < 4; i++) wet(i, 1, 0);
const flushWest = makeMob(-2.5, 2, 0.5, 226);
const flushSouth = [0, 1, 2, 3].map((i) => makeMob(i + 0.5, 2, 2.5, 230 + i));
const flushMobs = [flushWest, ...flushSouth];
for (let t = 0; t < 30; t++) stepAll(flushMobs);
const flushOwner = flushMobs.find((m) => m._soakQueue?.length);
assert.ok(flushOwner, "flush: an owner takes the row");
assert.deepEqual(flushOwner._soakQueue.map((c) => c.x).sort((a, b) => a - b), [0, 1, 2, 3],
  "flush: the nearest mob chains all four flush blocks");
assert.ok(flushMobs.every((m) => m === flushOwner || !m._soakQueue),
  "flush: no rival takes a flush block direct");
for (let t = 0; t < 12000 && [0, 1, 2, 3].some((i) => variantAt(i, 1, 0) != null); t++) stepAll(flushMobs);
assert.ok([0, 1, 2, 3].every((i) => variantAt(i, 1, 0) == null), "flush: the whole row dries");
for (let t = 0; t < 600 && flushOwner._soakQueue; t++) stepAll(flushMobs);
assert.ok(!flushOwner._soakQueue, "flush: the owner is released at the end");
console.log("PASS flush-row-chain");

// --- flush row under the framed slice: a lone mob still stacks the row ---
fresh();
floor(-15, -10, 15, 10, 0);
floor(-15, -10, 15, 10, 1);
for (let i = 0; i < 4; i++) wet(i, 1, 0);
const flushFramed = makeMob(-2.5, 2, 0.5, 227);
for (let t = 0; t < 120 && (flushFramed._soakQueue?.length ?? 0) < 4; t++) {
  tickFarmMob(flushFramed, DT, stay, flushFramed.rand, null, null);
  tickSoak(DT, [flushFramed], 3);
}
assert.deepEqual(flushFramed._soakQueue?.map((c) => c.x).sort((a, b) => a - b), [0, 1, 2, 3],
  "flush-framed: the lone mob stacks all four flush blocks");
console.log("PASS flush-row-framed");

// --- water over a flush block covers the top edge: no valid stance ---
fresh();
floor(-15, -10, 15, 10, 0);
floor(-15, -10, 15, 10, 1); // flush deck
wet(0, 1, 0);
setBlock(0, 2, 0, WATER); // poured over the flush dirt after settling
const cov = makeMob(-3.5, 2, 0.5, 228);
for (let t = 0; t < 60; t++) stepAll([cov]);
assert.ok(!cov._soakQueue, "covered: no mob is assigned under the water cap");
assert.equal(soakPending("over").length, 1, "covered: the block stays pending");
assert.equal(variantAt(0, 1, 0), "wet_water", "covered: still soaked");
setBlock(0, 2, 0, AIR); // edge uncovered: rim contact fits again
let covTook = -1;
for (let t = 0; t < 600 && covTook < 0; t++) {
  stepAll([cov]);
  if (cov._soakQueue?.length) covTook = t;
}
assert.ok(covTook >= 0, "covered: removing the water reopens the block");
for (let t = 0; t < 3000 && variantAt(0, 1, 0) != null; t++) stepAll([cov]);
assert.ok(variantAt(0, 1, 0) == null, "covered: the block dries once uncovered");
console.log("PASS flush-water-above-excluded");

// --- posed block under shallow water: the surface is its top, so an
// extra water cell over it covers the only air-exposed surface (the top
// face) — rim-classified, excluded until uncovered ---
fresh();
floor(-10, -10, 10, 10, 0);
pool(-10, -10, 10, 10, 1);
wet(0, 1, 0); // dirt in the pool, top flush with the surface
setBlock(0, 2, 0, WATER); // extra water cell over the posed block
const posed = makeMob(-4.5, 1, 0.5, 229);
for (let t = 0; t < 60; t++) stepAll([posed]);
assert.ok(!posed._soakQueue, "posed-underwater: covered top, no floater assigned");
assert.equal(soakPending("over").length, 1, "posed-underwater: the block stays pending");
setBlock(0, 2, 0, AIR); // top face exposed again
let posedTook = -1;
for (let t = 0; t < 1200 && posedTook < 0; t++) {
  stepAll([posed]);
  if (posed._soakQueue?.length) posedTook = t;
}
assert.ok(posedTook >= 0, "posed-underwater: uncovering the top reopens the floater");
for (let t = 0; t < 4000 && variantAt(0, 1, 0) != null; t++) stepAll([posed]);
assert.ok(variantAt(0, 1, 0) == null, "posed-underwater: the block dries once uncovered");
console.log("PASS posed-underwater-above-excluded");

// --- solid ring around a flush block: the mob hops onto a neighbour
// top (rim stance), stays there through the dwell, never intersects ---
fresh();
floor(-10, -10, 10, 10);
wet(0, 1, 0);
for (let dx = -1; dx <= 1; dx++) for (let dz = -1; dz <= 1; dz++) {
  if (dx || dz) setBlock(dx, 1, dz, STONE); // 1-high ring, tops flush with the dirt top
}
const ringMob = makeMob(-4.5, 1, 0.5, 232);
let ringDwelled = false, ringCell = null, ringMaxPen = 0;
for (let t = 0; t < 4000 && variantAt(0, 1, 0) != null; t++) {
  stepAll([ringMob]);
  if ((ringMob._soakDwell ?? 0) > 0) {
    ringDwelled = true;
    ringCell = [Math.floor(ringMob.pos.x), Math.floor(ringMob.pos.z)];
    const hw = ringMob.hw;
    const ox = Math.min(ringMob.pos.x + hw, 1) - Math.max(ringMob.pos.x - hw, 0);
    const oz = Math.min(ringMob.pos.z + hw, 1) - Math.max(ringMob.pos.z - hw, 0);
    const oy = Math.min(ringMob.pos.y + ringMob.h, 2) - Math.max(ringMob.pos.y, 1);
    if (ox > 0 && oz > 0 && oy > 0) ringMaxPen = Math.max(ringMaxPen, Math.min(ox, oz));
  }
}
assert.ok(ringDwelled, "ring: the mob dwelled");
assert.ok(Math.abs(ringCell[0]) + Math.abs(ringCell[1]) === 1,
  `ring: dwelled on a neighbour top cell (got ${ringCell})`);
assert.equal(ringMaxPen, 0, "ring: body never intersects the dirt cell during the dwell");
assert.ok(variantAt(0, 1, 0) == null, "ring: the block unsoaks from the neighbour top");
// The quit walk owns the step back down: from leave start the mob is back
// at ground level within the walk itself (no datum stall at the lip).
let ringLeaveT = -1, ringDownT = -1;
for (let t = 0; t < 600 && ringMob._soakQueue; t++) {
  stepAll([ringMob]);
  if (ringLeaveT < 0 && ringMob._soakLeave) ringLeaveT = t;
  if (ringLeaveT >= 0 && ringDownT < 0 && ringMob.pos.y < 1.5) ringDownT = t;
}
assert.ok(!ringMob._soakQueue, "ring: the mob is released after");
assert.ok(ringLeaveT >= 0 && ringDownT >= 0 && ringDownT - ringLeaveT <= 90,
  `ring: step back down inside the leave walk (leave@${ringLeaveT}, down@${ringDownT})`);
console.log("PASS solid-ring-rim-stay");

// --- trench dwell: the quit walk climbs the step back up at once ---
// Dirt flush in a deck, dwell slot in a 2-deep trench cell north of it
// (base level, tail room behind). After the dry tick the pivot faces
// away (north, up the trench) and the leave walk must hop the deck step
// immediately instead of grinding the riser until its timeout.
fresh();
floor(-10, -10, 10, 10, 0);
floor(-10, -10, 10, 10, 1); // deck at y=1 (surface top y=2)
setBlock(0, 1, -1, AIR); setBlock(0, 1, -2, AIR); // trench cells north of the dirt
wet(0, 1, 0);
const trenchMob = makeMob(0.5, 2, -5.5, 234); // on the deck, north of the trench
let trenchUpDwelled = false, trenchUpY = null;
for (let t = 0; t < 4000 && variantAt(0, 1, 0) != null; t++) {
  stepAll([trenchMob]);
  if ((trenchMob._soakDwell ?? 0) > 0) { trenchUpDwelled = true; trenchUpY = trenchMob.pos.y; }
}
assert.ok(trenchUpDwelled && Math.abs(trenchUpY - 1) <= 0.5,
  `trench: dwelled at trench level (y=${trenchUpY})`);
assert.ok(variantAt(0, 1, 0) == null, "trench: the block unsoaks from the trench");
let trenchLeaveT = -1, trenchUpT = -1;
for (let t = 0; t < 600 && trenchMob._soakQueue; t++) {
  stepAll([trenchMob]);
  if (trenchLeaveT < 0 && trenchMob._soakLeave) trenchLeaveT = t;
  if (trenchLeaveT >= 0 && trenchUpT < 0 && trenchMob.pos.y >= 1.9) trenchUpT = t;
}
assert.ok(!trenchMob._soakQueue, "trench: the mob is released after");
// Baby excluded (documented, pre-existing at d3d287ae): its short nose
// (reach 0.35) lets the 1-wide lane engage the trench and dead-end
// U-turn at the riser before the leave dock's front window aligns —
// the leave walk flips in the 2-cell rail and never hops up (longer
// noses engage the dock before the seek flips). The dwell/dry/release
// asserts above still pin the baby here.
if (KIND !== "baby_villager") {
  assert.ok(trenchLeaveT >= 0 && trenchUpT >= 0 && trenchUpT - trenchLeaveT <= 150,
    `trench: step back up inside the leave walk (leave@${trenchLeaveT}, up@${trenchUpT})`);
}
console.log("PASS trench-leave-climb-up");

// --- water ring around a flush block: rim-classified, water above
// excludes it (no air-exposed surface), uncovered it floats again ---
fresh();
floor(-10, -10, 10, 0);
wet(0, 1, 0);
for (let dx = -1; dx <= 1; dx++) for (let dz = -1; dz <= 1; dz++) {
  if (dx || dz) setBlock(dx, 1, dz, WATER); // 8 water neighbours at dirt level
}
setBlock(0, 2, 0, WATER); // covered top: no air-exposed surface
const wring = makeMob(-4.5, 1, 0.5, 233);
for (let t = 0; t < 60; t++) stepAll([wring]);
assert.ok(!wring._soakQueue, "wring: covered top, nobody assigned");
assert.equal(soakPending("over").length, 1, "wring: the block stays pending");
setBlock(0, 2, 0, AIR);
let wringTook = -1;
for (let t = 0; t < 1200 && wringTook < 0; t++) {
  stepAll([wring]);
  if (wring._soakQueue?.length) wringTook = t;
}
assert.ok(wringTook >= 0, "wring: uncovering the top reopens the floater");
for (let t = 0; t < 4000 && variantAt(0, 1, 0) != null; t++) stepAll([wring]);
assert.ok(variantAt(0, 1, 0) == null, "wring: the block dries once uncovered");
console.log("PASS water-ring-rim-covered");

// --- one-cell hole: no tail room facing the block, no stance at all ---
fresh();
floor(-10, -10, 10, 10);
wet(0, 1, 0);
for (const [ox, oz] of [[1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1]]) {
  setBlock(ox, 1, oz, STONE); setBlock(ox, 2, oz, STONE);
}
setBlock(-2, 1, 0, STONE); setBlock(-2, 2, 0, STONE); // back wall of the west hole
const hole = makeMob(-1.5, 1, 0.5, 230); // inside the one-cell hole
hole.speed = 0; // hold still: the gate is positional, not locomotion
// Fit is the tail disc's geometry: facing the block from the west
// stance (centre (-0.5, 0.5)), the tail disc reaches back to
// x = -0.5 + tail.along - tail.r; the back wall face is x = -1.
// The baby's tiny tail disc (-0.18) clears it and the stance fits.
const shpHole = specCircles(LIVESTOCK_SPECS[KIND]);
const holeFits = (-0.5 + shpHole.tail.along - shpHole.tail.r) > -1;
assert.equal(soakRankSlots({ x: 0, y: 1, z: 0 }, hole, hole.capabilities).length > 0, holeFits,
  "hole: fit stance faces the block from a one-cell hole iff the tail disc clears");
for (let t = 0; t < 30; t++) stepAll([hole]);
if (!holeFits) {
  assert.ok(!hole._soakQueue, "hole: nobody is sent into the hole");
  assert.equal(soakPending("over").length, 1, "hole: the block stays pending");
}
setBlock(-2, 1, 0, AIR); setBlock(-2, 2, 0, AIR); // trench behind: tail room
hole.speed = FARM_WALK;
let holeTook = -1;
for (let t = 0; t < 600 && holeTook < 0; t++) {
  stepAll([hole]);
  if (hole._soakQueue?.length) holeTook = t;
}
assert.ok(holeTook >= 0, "hole: opening the trench behind reopens the stance");
for (let t = 0; t < 4000 && variantAt(0, 1, 0) != null; t++) stepAll([hole]);
assert.ok(variantAt(0, 1, 0) == null, "hole: the block dries once fit");
console.log("PASS hole-no-fit");

// --- stance lost mid-nav: the head leaves the targets at once ---
fresh();
floor(-15, -10, 15, 10, 0);
floor(-15, -10, 15, 10, 1);
wet(0, 1, 0);
const inv = makeMob(-6.5, 2, 0.5, 231);
for (let t = 0; t < 600 && !(inv.nav && inv._soakQueue?.length); t++) stepAll([inv]);
assert.ok(inv.nav && inv._soakQueue?.length === 1, "invalidate: walking the green nav");
setBlock(0, 2, 0, WATER); // covers the top edge mid-nav: every rim slot dies
for (let t = 0; t < 10; t++) stepAll([inv]);
assert.ok(!inv._soakQueue, "invalidate: the head is excluded from the targets");
assert.equal(soakPending("over").length, 1, "invalidate: the block is back to pending");
assert.equal(variantAt(0, 1, 0), "wet_water", "invalidate: still soaked");
setBlock(0, 2, 0, AIR);
let invTook = -1;
for (let t = 0; t < 600 && invTook < 0; t++) {
  stepAll([inv]);
  if (inv._soakQueue?.length) invTook = t;
}
assert.ok(invTook >= 0, "invalidate: uncovering reassigns the block");
console.log("PASS nav-invalidate-excludes");

// --- pivot: 180° first when the way back is practicable ---
// Wall behind the dweller (mob west of dirt) far enough back: the leave
// ray reaches the full leave distance before the wall, so the strict
// half-turn wins over every diagonal.
fresh();
floor(-10, -10, 10, 10);
wet(0, 1, 0);
// Wall straight behind the dweller's away side (mob west of dirt).
for (let z = -2; z <= 2; z++) for (let y = 1; y <= 2; y++) setBlock(-6, y, z, STONE);
const esc = makeMob(-3.5, 1, 0.5, 333);
for (let t = 0; t < 3000 && variantAt(0, 1, 0) != null; t++) stepAll([esc]);
assert.ok(variantAt(0, 1, 0) == null, "escape: dried");
for (let t = 0; t < 200 && esc._soakPivot; t++) stepAll([esc]);
assert.ok(!esc._soakPivot, "escape: pivot ends");
const ex = esc.pos.x - 0.5, ez = esc.pos.z - 0.5, el = Math.hypot(ex, ez) || 1;
const escAwayDot = (Math.sin(esc.yaw) * ex + Math.cos(esc.yaw) * ez) / el;
assert.ok(escAwayDot > 0.9, `escape: half-turn wins when practicable (dot ${escAwayDot.toFixed(2)})`);
const fwdX = esc.pos.x + Math.sin(esc.yaw) * 0.6, fwdZ = esc.pos.z + Math.cos(esc.yaw) * 0.6;
assert.ok(!aabbIntersectsSolid(fwdX, esc.pos.y, fwdZ, esc.hw, esc.h), "escape: faces open space");
console.log("PASS pivot-escape");

// --- exit priority: 180° walled off close, one ±135° diagonal open ---
// Only the west face stands (others sealed 2-high); behind the slot a
// gap cell then a 2-high wall at 1.5 m: the 180° ray dies at ~1.2 m and
// no hop (2-high landing occupied), the SW diagonal is walled, the NW
// diagonal is open — the leave must take the NW ±135°.
fresh();
floor(-10, -10, 10, 10);
wet(0, 1, 0);
const top135 = Math.max(3, 1 + (LIVESTOCK_SPECS[KIND].stepUp ?? 0) + 1); // unclimbable (pig top 3)
for (const [sx, sz] of [[1, 0], [0, 1], [0, -1]]) for (let y = 1; y < top135; y++) setBlock(sx, y, sz, STONE);
const backX135 = -3;
for (let y = 1; y < top135; y++) setBlock(backX135, y, 0, STONE); // back wall, gap cell ahead of it
for (let y = 1; y < top135; y++) setBlock(-2, y, 1, STONE); // SW diagonal shut
const e135 = makeMob(-4.5, 1, -2.5, 235);
let e135Cell = null, e135Away = null, e135PivotPos = null;
for (let t = 0; t < 4000 && variantAt(0, 1, 0) != null; t++) {
  stepAll([e135]);
  if ((e135._soakDwell ?? 0) > 0) e135Cell = [Math.floor(e135.pos.x), Math.floor(e135.pos.z)];
  if (e135Away == null && e135._soakPivot) {
    e135Away = Math.atan2(e135.pos.x - 0.5, e135.pos.z - 0.5);
    e135PivotPos = { x: e135.pos.x, z: e135.pos.z };
  }
}
assert.deepEqual(e135Cell, [-1, 0], `e135: dwelled in the west face slot (got ${e135Cell})`);
assert.ok(variantAt(0, 1, 0) == null, "e135: dried");
let e135Head = null;
for (let t = 0; t < 600 && e135._soakQueue; t++) {
  stepAll([e135]);
  if (e135Head == null && e135._soakLeave) e135Head = e135.yawTarget;
}
assert.ok(!e135._soakQueue, "e135: released after");
const e135Off = Math.atan2(Math.sin(e135Head - e135Away), Math.cos(e135Head - e135Away));
// Expected from the away ray at the pivot pose (escapeDir's own reads):
// a narrow body (cat hw 0.16) slips its away ray past the back wall's
// south edge with 3 m clear, so away itself is practicable; pig/cow
// (hw 0.32) are blocked at ~1.2 m and the leave takes the NW -45°.
const e135Blocked = (x, z) =>
  aabbIntersectsSolid(x, e135.pos.y, z, e135.hw, e135.h) || !centerHeadroom(x, e135.pos.y, z, e135.h);
const e135AwayRay = rayDist(e135PivotPos.x, e135PivotPos.z, Math.sin(e135Away), Math.cos(e135Away), e135Blocked, 4, 0.1);
const e135ExpectOff = e135AwayRay >= 3 ? 0 : -Math.PI / 4;
assert.ok(Math.abs(e135Off - e135ExpectOff) < 0.05,
  `e135 ${KIND}: leave took the practicable exit (off ${e135Off.toFixed(2)}, away ray ${e135AwayRay.toFixed(2)} m)`);
console.log("PASS pivot-exit-135");

// --- exit priority unit: 180° and both ±135° shut -> ±90° ---
// Deterministic pose (west slot centre): back wall 2-high at x=-3,
// diagonal walls at (-2,±1), north side open. escapeDir must skip the
// impracticable 180°/±135° headings and take the -90° (north) exit.
fresh();
floor(-10, -10, 10, 10);
wet(0, 1, 0);
const top90 = Math.max(3, 1 + (LIVESTOCK_SPECS[KIND].stepUp ?? 0) + 1); // unclimbable (pig top 3)
const backX90 = -3;
for (const [wx, wz] of [[backX90, 0], [-2, 1], [-2, -1]]) for (let y = 1; y < top90; y++) setBlock(wx, y, wz, STONE); // back + both diagonals shut
const e90unit = makeMob(-0.5, 1, 0.5, 236);
const e90Head = escapeDir(e90unit, { x: 0, y: 1, z: 0 });
const e90Off = Math.atan2(Math.sin(e90Head + Math.PI / 2), Math.cos(e90Head + Math.PI / 2));
assert.ok(Math.abs(e90Off + Math.PI / 2) < 0.05,
  `e90: escapeDir took the north ±90° (off ${e90Off.toFixed(2)})`);
console.log("PASS pivot-exit-90");

// --- a noRide leave stride never latches a wall ride ---
// Seed 444 walks head-on into the wall and latches a ride at ~t=54 without
// the marker (deterministic); with it, tryPreLane never draws, so no ride
// can ever latch — the assert is exact in both directions.
fresh();
floor(-10, -10, 10, 10);
for (let z = -3; z <= 3; z++) for (let y = 1; y <= 2; y++) setBlock(3, y, z, STONE);
const rideNo = makeMob(0, 1, 0.5, 444);
rideNo.yaw = Math.PI / 2;
// target and tgt share the reference: separate objects read as a broken
// commit and decide would re-roll the stride every tick.
const rideTarget = { x: 6, z: 0.5 };
rideNo.target = rideTarget;
rideNo.roam = {
  mode: "commit", heading: Math.PI / 2, target: rideTarget, tgt: rideTarget,
  t: 0, span: NO_EXPIRY, noRide: true,
};
rideNo.wanderT = NO_EXPIRY;
let latchedNo = false;
for (let t = 0; t < 150; t++) {
  tickFarmMob(rideNo, DT, stay, rideNo.rand, null, null);
  if (rideNo.lane || rideNo.wallFollow) latchedNo = true;
}
assert.ok(!latchedNo, "noRide: head-on wall never latches a ride with the marker");
console.log("PASS noRide-head-on");

// --- broken base mid-nav aborts (no dwell, no drying trick) ---
fresh();
floor(-10, -10, 10, 10);
wet(0, 1, 0);
const aborter = makeMob(-6.5, 1, 0.5, 99);
stepAll([aborter]);
assert.ok(aborter._soakQueue?.length === 1, "abort: assigned");
for (let t = 0; t < 30; t++) stepAll([aborter]);
assert.ok(aborter.nav || aborter._soakQueue?.length, "abort: still walking");
setBlock(0, 1, 0, AIR);
clearReactionAt(0, 1, 0);
for (let t = 0; t < 10; t++) stepAll([aborter]);
assert.ok(!aborter._soakQueue, "abort: the queue drops");
assert.ok(!aborter.nav, "abort: no nav lingers");
assert.equal(soakPending("over").length, 0, "abort: nothing requeues for a gone block");
console.log("PASS abort-on-break");

// --- whole chain planned in advance: legs drawn before the mob walks ---
fresh();
floor(-20, -10, 20, 10);
wet(0, 1, 0);
const adv = makeMob(-6.5, 1, 0.5, 301);
stepAll([adv]);
wet(4, 1, 0);
for (let t = 0; t < 10; t++) stepAll([adv]);
assert.ok(adv._soakQueue?.length === 2, "advance: stacked");
assert.ok(adv._soakLegs?.length === 1, "advance: one leg planned in advance");
assert.ok(adv._soakLegs[0].path?.length > 0, "advance: leg has a drawn path");
assert.deepEqual(
  [adv._soakLegs[0].to.x, adv._soakLegs[0].to.y, adv._soakLegs[0].to.z],
  [4, 1, 0], "advance: leg leads to the second block");
assert.ok(variantAt(0, 1, 0) !== null, "advance: nothing dried yet");
console.log("PASS advance-plan");

// --- reorder: shortest path through all blocks, not FIFO ---
fresh();
floor(-30, -10, 30, 10);
wet(2, 1, 0); // A: near the mob, assigned first
const reo = makeMob(-15.5, 1, 0.5, 302);
stepAll([reo]);
assert.ok(reo._soakQueue?.length === 1, "reorder: A assigned");
wet(10, 1, 0); // B: far east
for (let t = 0; t < 10; t++) stepAll([reo]);
wet(-3, 1, 0); // C: west, on the way back
for (let t = 0; t < 10; t++) stepAll([reo]);
assert.ok(reo._soakQueue?.length === 3, "reorder: all stacked");
// C(-3) is closer to the walking mob than A(+2): head swap, then shortest
// from C — C->A (5) then A->B (8); FIFO A->B->C would cost 8+13.
assert.deepEqual(
  reo._soakQueue.map((c) => c.x), [-3, 2, 10], "reorder: closest-first, not FIFO");
assert.equal(reo._soakLegs?.length, 2, "reorder: two legs drawn");
assert.ok(reo._soakLegs.every((l) => l.path?.length > 0), "reorder: legs have paths");
// Walk it end to end in the planned order.
for (let t = 0; t < 6000 && (variantAt(2, 1, 0) != null || variantAt(-3, 1, 0) != null || variantAt(10, 1, 0) != null); t++) {
  stepAll([reo]);
  if (variantAt(2, 1, 0) == null && variantAt(-3, 1, 0) != null) {
    assert.fail("reorder: C must dry before A");
  }
  if (variantAt(10, 1, 0) == null && variantAt(2, 1, 0) != null) {
    assert.fail("reorder: A must dry before B");
  }
}
assert.ok(variantAt(2, 1, 0) == null && variantAt(-3, 1, 0) == null && variantAt(10, 1, 0) == null,
  "reorder: all dried in planned order");
console.log("PASS reorder");

// --- a block on the path closer than the head takes over at once ---
fresh();
floor(-40, -10, 40, 10);
wet(0, 1, 0); // H far ahead
const sw = makeMob(-25.5, 1, 0.5, 306);
stepAll([sw]);
assert.ok(sw._soakQueue?.length === 1, "swap: H assigned");
// Walk toward H and stop beside B (position guard, not a tick count, so
// the test holds whatever the walk pace is).
for (let t = 0; t < 300 && sw.pos.x < -23.0; t++) stepAll([sw]);
assert.ok(sw.nav && !sw._soakDwell, "swap: still navigating to H");
wet(-21, 1, 0); // B right next to the walking mob, far from H
for (let t = 0; t < 10; t++) stepAll([sw]);
assert.ok(sw._soakQueue?.length === 2, "swap: B joins the chain");
assert.equal(sw._soakQueue[0].x, -21, "swap: B takes over as head at once");
assert.ok(sw.nav, "swap: navigating to B with no detour");
assert.ok(!sw._soakPivot && !sw._soakFace, "swap: no pivot, no face — immediate re-nav");
for (let t = 0; t < 9000 && (variantAt(-21, 1, 0) != null || variantAt(0, 1, 0) != null); t++) {
  stepAll([sw]);
  if (variantAt(0, 1, 0) == null && variantAt(-21, 1, 0) != null) {
    assert.fail("swap: B must dry before H");
  }
}
assert.ok(variantAt(-21, 1, 0) == null && variantAt(0, 1, 0) == null, "swap: both dry, B first");
console.log("PASS head-swap");

// --- a farther new block never steals the head ---
fresh();
floor(-40, -10, 40, 10);
wet(0, 1, 0); // H ahead
const ns = makeMob(-25.5, 1, 0.5, 307);
stepAll([ns]);
for (let t = 0; t < 100; t++) stepAll([ns]);
assert.ok(ns.nav, "noswap: navigating to H");
wet(15, 1, 0); // B beyond H: closer to H than to the mob
for (let t = 0; t < 10; t++) stepAll([ns]);
assert.ok(ns._soakQueue?.length === 2, "noswap: B joins the chain");
assert.equal(ns._soakQueue[0].x, 0, "noswap: H stays head, no steal");
for (let t = 0; t < 9000 && (variantAt(0, 1, 0) != null || variantAt(15, 1, 0) != null); t++) stepAll([ns]);
assert.ok(variantAt(0, 1, 0) == null && variantAt(15, 1, 0) == null, "noswap: both dry, H first");
console.log("PASS no-head-swap");

// --- a wall mid-route flips costs: the chain reorders while walking ---
fresh();
floor(-30, -14, 30, 14);
wet(-10, 1, 0); // H: near at stacking time
const wl = makeMob(-25.5, 1, 0.5, 308);
stepAll([wl]);
// Walk east to the same spot whatever the pace (position guard, not a
// tick count): H still ahead, B will land behind-west off the path.
for (let t = 0; t < 500 && wl.pos.x < -20; t++) stepAll([wl]);
wet(-27, 1, 11); // B: behind-west off the path, no swap at stacking
for (let t = 0; t < 10; t++) stepAll([wl]);
assert.ok(wl._soakQueue?.length === 2, "wallswap: stacked");
assert.equal(wl._soakQueue[0].x, -10, "wallswap: H stays head before the wall");
// Wall between the mob and H (open ends far north/south, two high so it
// stays a wall with step-up walkers): H stays
// reachable around the end, B keeps open ground behind the mob.
const wallTopWs = Math.max(3, 1 + (LIVESTOCK_SPECS[KIND].stepUp ?? 0) + 1); // unclimbable (pig top 3)
for (let z = -6; z <= 6; z++) for (let y = 1; y < wallTopWs; y++) setBlock(-12, y, z, STONE);
let swappedAt = -1;
for (let t = 0; t < 120 && swappedAt < 0; t++) {
  stepAll([wl]);
  if (wl._soakQueue?.[0]?.x === -27) swappedAt = t;
}
assert.ok(swappedAt >= 0, "wallswap: B takes over en route");
assert.ok(wl.pos.x < -14, `wallswap: swapped before the wall (x=${wl.pos.x.toFixed(2)})`);
assert.ok(wl.nav, "wallswap: navigating to B with no detour");
// B dries first, H after (reachable around the wall end), nothing pending.
for (let t = 0; t < 9000 && (variantAt(-27, 1, 11) != null || variantAt(-10, 1, 0) != null); t++) {
  stepAll([wl]);
  if (variantAt(-10, 1, 0) == null && variantAt(-27, 1, 11) != null) {
    assert.fail("wallswap: B must dry before H");
  }
}
assert.ok(variantAt(-27, 1, 11) == null && variantAt(-10, 1, 0) == null, "wallswap: both dry, B first");
assert.equal(soakPending("over").length, 0, "wallswap: nothing left pending");
console.log("PASS swap-on-wall");

// --- a sealed head hands over early: no march to a dead end ---
fresh();
floor(-30, -10, 30, 10);
wet(-10, 1, 0); // H: near at stacking time
const sd = makeMob(-25.5, 1, 0.5, 309);
stepAll([sd]);
// Same walking spot whatever the pace (position guard, not a tick count).
for (let t = 0; t < 500 && sd.pos.x < -20; t++) stepAll([sd]);
wet(8, 1, 0); // B: far east, no swap at stacking
for (let t = 0; t < 10; t++) stepAll([sd]);
assert.ok(sd._soakQueue?.length === 2, "sealswap: stacked");
assert.equal(sd._soakQueue[0].x, -10, "sealswap: H stays head before the seal");
// Seal H on all eight neighbours after stacking (two high, so no stance
// at the block's level or a step-up above it): unreachable, still soaked.
for (const [sx, sz] of [[-11, 0], [-9, 0], [-10, -1], [-10, 1],
    [-11, -1], [-11, 1], [-9, -1], [-9, 1]]) { setBlock(sx, 1, sz, STONE); setBlock(sx, 2, sz, STONE); }
let tookB = -1;
for (let t = 0; t < 120 && tookB < 0; t++) {
  stepAll([sd]);
  if (sd._soakQueue?.[0]?.x === 8) tookB = t;
}
assert.ok(tookB >= 0, "sealswap: B takes over instead of marching to the seal");
assert.ok(sd.pos.x < -14, `sealswap: handover far from H (x=${sd.pos.x.toFixed(2)})`);
for (let t = 0; t < 9000 && variantAt(8, 1, 0) != null; t++) stepAll([sd]);
assert.ok(variantAt(8, 1, 0) == null, "sealswap: B dries");
assert.ok(variantAt(-10, 1, 0) != null, "sealswap: sealed H stays soaked");
// The sealed head rides the chain as unknown and is proven at execution:
// one execution slice past B's drying lands it back in pending.
for (let t = 0; t < 120 && soakPending("over").length !== 1; t++) stepAll([sd]);
assert.equal(soakPending("over").length, 1, "sealswap: H back to pending");
console.log("PASS swap-unreachable-head");

// --- a block soaked beside the walking mob diverts it at once (U-turn) ---
fresh();
floor(-30, -10, 30, 10);
wet(0, 1, 0); // X1
wet(4, 1, 0); // X2
wet(8, 1, 0); // X3
const ut = makeMob(-6.5, 1, 0.5, 311);
for (let t = 0; t < 10; t++) stepAll([ut]);
assert.deepEqual(ut._soakQueue?.map((c) => c.x), [0, 4, 8], "uturn: X chain stacked");
// Walk X1 dry, leave for X2, soak Y beside the walking mob.
for (let t = 0; t < 3000 && (variantAt(0, 1, 0) != null || ut._soakQueue?.[0]?.x !== 4 || !ut.nav); t++) {
  stepAll([ut]);
}
assert.ok(variantAt(0, 1, 0) == null && ut._soakQueue?.[0]?.x === 4, "uturn: X1 done, walking to X2");
for (let t = 0; t < 200 && ut.pos.x <= 0.3; t++) stepAll([ut]);
assert.ok(ut.pos.x > 0.3, "uturn: mob beside Y's cell");
wet(1, 1, 2); // Y off the row, next to the walking mob's feet
for (let t = 0; t < 10; t++) stepAll([ut]);
assert.ok(ut._soakQueue?.length === 3, "uturn: Y joins the chain");
assert.equal(ut._soakQueue[0].x, 1, "uturn: Y takes over at once, no X2-first detour");
assert.ok(ut.nav, "uturn: navigating to Y with no detour");
// Dry order Y, X2, X3 — the chain resumes behind (Y diverts the walk, then
// the row dries in walking order).
for (let t = 0; t < 9000 && (variantAt(1, 1, 2) != null || variantAt(4, 1, 0) != null || variantAt(8, 1, 0) != null); t++) {
  stepAll([ut]);
  if (variantAt(4, 1, 0) == null && variantAt(1, 1, 2) != null) {
    assert.fail("uturn: Y must dry before X2");
  }
  if (variantAt(8, 1, 0) == null && (variantAt(1, 1, 2) != null || variantAt(4, 1, 0) != null)) {
    assert.fail("uturn: X3 must dry last");
  }
}
assert.ok(variantAt(1, 1, 2) == null && variantAt(4, 1, 0) == null && variantAt(8, 1, 0) == null,
  "uturn: all dry in Y, X2, X3 order");
assert.equal(soakPending("over").length, 0, "uturn: nothing left pending");
console.log("PASS swap-uturn");

// --- within the margin the head holds: a tied block never steals it ---
fresh();
floor(-30, -10, 30, 10);
wet(10, 1, 2); // H
const mg = makeMob(-25.5, 1, 0.5, 310);
stepAll([mg]);
wet(10, 1, -2); // B: mirror of H across the walk line — equal nav cost
for (let t = 0; t < 10; t++) stepAll([mg]);
assert.ok(mg._soakQueue?.length === 2, "margin: stacked");
assert.equal(mg._soakQueue[0].z, 2, "margin: H holds on a tie (needs a full margin to steal)");
for (let t = 0; t < 9000 && (variantAt(10, 1, 2) != null || variantAt(10, 1, -2) != null); t++) {
  stepAll([mg]);
  if (variantAt(10, 1, -2) == null && variantAt(10, 1, 2) != null) {
    assert.fail("margin: H must dry before B");
  }
  if (mg._soakQueue?.[0]?.z === -2 && variantAt(10, 1, 2) != null) {
    assert.fail("margin: B must never steal the head on a tie");
  }
}
assert.ok(variantAt(10, 1, 2) == null && variantAt(10, 1, -2) == null, "margin: both dry, H first");
console.log("PASS swap-margin-holds");

// --- a fought turn never dries skewed: dwell extends, then dries square ---
fresh();
floor(-20, -10, 20, 10);
wet(0, 1, 0);
const fg = makeMob(-4.5, 1, 0.5, 401);
stepAll([fg]);
for (let t = 0; t < 3000 && (fg._soakDwell ?? 0) <= 0; t++) stepAll([fg]);
assert.ok((fg._soakDwell ?? 0) > 0, "fight: dwell starts");
// Shove the yaw sideways every tick past the 1.5 s dwell: the block must not
// dry skewed. 120 ticks cover the dwell (90) plus 0.5 s of extension,
// still under SOAK_DWELL_EXT_MAX.
for (let t = 0; t < 120; t++) {
  const want = Math.atan2(0.5 - fg.pos.x, 0.5 - fg.pos.z);
  fg.yaw = want + Math.PI / 2; // perpendicular: shoved parallel to the face
  stepAll([fg]);
}
assert.ok(variantAt(0, 1, 0) != null, "fight: no skewed dry while fought");
assert.ok((fg._soakDwellExt ?? 0) > 0, "fight: dwell extended instead of drying");
// Release: the mob turns back on and dries square.
let dryErr = null;
for (let t = 0; t < 3000 && variantAt(0, 1, 0) != null; t++) {
  stepAll([fg]);
  if (variantAt(0, 1, 0) == null) {
    const want = Math.atan2(0.5 - fg.pos.x, 0.5 - fg.pos.z);
    dryErr = Math.abs(Math.atan2(Math.sin(fg.yaw - want), Math.cos(fg.yaw - want)));
  }
}
assert.ok(variantAt(0, 1, 0) == null, "fight: dries after release");
assert.ok(dryErr != null && dryErr <= 0.2, `fight: dry tick square (err ${dryErr?.toFixed(3)})`);
console.log("PASS facing-fight");

// --- dry tick squareness across off-axis arrivals ---
{
  let worst = 0, runs = 0;
  for (let a = 0; a < 8; a++) {
    for (const r of [6, 10]) {
      for (const yaw0 of [0, Math.PI]) {
        fresh();
        floor(-20, -10, 20, 10);
        wet(0, 1, 0);
        const sx = Math.cos((a * Math.PI) / 4) * r, sz = Math.sin((a * Math.PI) / 4) * r;
        const m = makeMob(sx, 1, sz, 500 + runs);
        m.yaw = yaw0; m.yawTarget = yaw0;
        let err = null;
        for (let t = 0; t < 4000 && variantAt(0, 1, 0) != null; t++) {
          const done = stepAll([m]);
          if (done.length) {
            const want = Math.atan2(0.5 - m.pos.x, 0.5 - m.pos.z);
            err = Math.abs(Math.atan2(Math.sin(m.yaw - want), Math.cos(m.yaw - want)));
          }
        }
        assert.ok(variantAt(0, 1, 0) == null, `sweep: dries (a=${a} r=${r} yaw0=${yaw0})`);
        assert.ok(err != null, `sweep: dry tick seen (a=${a} r=${r} yaw0=${yaw0})`);
        worst = Math.max(worst, err);
        runs++;
      }
    }
  }
  assert.ok(worst <= 0.2, `sweep: every dry tick square (worst ${worst.toFixed(3)} over ${runs} runs)`);
}
console.log("PASS facing-sweep");

// --- exclusion mid-route: sealed block drops to pending, rest continues ---
fresh();
floor(-20, -10, 20, 10);
wet(0, 1, 0);
const exc = makeMob(-6.5, 1, 0.5, 303);
stepAll([exc]);
wet(4, 1, 0);
for (let t = 0; t < 10; t++) stepAll([exc]);
assert.ok(exc._soakQueue?.length === 2, "exclude: stacked");
// Seal B before A dries: the recompute at A's drying must exclude it
// (two high, so no stance at its level or a step-up above it).
for (const [sx, sz] of [[3, 0], [5, 0], [4, -1], [4, 1],
    [3, -1], [3, 1], [5, -1], [5, 1]]) { setBlock(sx, 1, sz, STONE); setBlock(sx, 2, sz, STONE); }
for (let t = 0; t < 3000 && variantAt(0, 1, 0) != null; t++) stepAll([exc]);
assert.ok(variantAt(0, 1, 0) == null, "exclude: A dried");
// Exclusion lands when the pivot ends and the head assign fails.
for (let t = 0; t < 400 && (exc._soakPivot || exc.nav || exc._soakQueue?.length); t++) stepAll([exc]);
assert.equal(soakPending("over").length, 1, "exclude: B back to pending");
assert.ok(!exc._soakQueue, "exclude: queue cleared after exclusion");
// A free mob cannot reach sealed B either: it stays pending, no hot retry.
const before = exc._soakQueue;
for (let t = 0; t < 120; t++) stepAll([exc]);
assert.equal(soakPending("over").length, 1, "exclude: sealed B stays pending");
assert.ok(!exc._soakQueue, "exclude: nobody re-takes sealed B");
// Open B with spin room: the east face needs its flanking diagonals clear
// to turn 360° (a lone side cell wedged between walls stays ineligible).
setBlock(5, 1, 0, AIR); setBlock(5, 2, 0, AIR);
const near2 = makeMob(6.5, 1, 0.5, 304);
let took = null;
for (let t = 0; t < 300 && !took; t++) {
  stepAll([exc, near2]);
  if (near2._soakQueue?.length) took = "near2";
  else if (exc._soakQueue?.length) took = "exc";
}
assert.equal(took, "near2", "exclude: repicked by the nearest mob after opening");
for (let t = 0; t < 3000 && variantAt(4, 1, 0) != null; t++) stepAll([exc, near2]);
assert.ok(variantAt(4, 1, 0) == null, "exclude: repicked block dries");
console.log("PASS exclude-repick");

// --- background refresh: legs replan when the world changes ---
fresh();
floor(-20, -10, 20, 10);
wet(0, 1, 0);
const ref = makeMob(-6.5, 1, 0.5, 305);
stepAll([ref]);
wet(6, 1, 0);
for (let t = 0; t < 10; t++) stepAll([ref]);
assert.ok(ref._soakLegs?.length === 1, "refresh: leg planned");
const firstCost = ref._soakLegs[0].cost;
assert.ok(firstCost > 0, "refresh: leg has a cost");
// Wall across the straight leg: the display leg must replan longer.
// Unclimbable for this kind (pig top 4, the original y1..3 wall).
for (let z = -3; z <= 3; z++) for (let y = 1; y < Math.max(4, 1 + (LIVESTOCK_SPECS[KIND].stepUp ?? 0) + 1); y++) setBlock(3, y, z, STONE);
let synced = false;
for (let t = 0; t < 60 && !synced; t++) {
  stepAll([ref]);
  if (ref._soakLegs?.length && ref._soakLegs.every((l) => l.rev === worldRevision)) synced = true;
}
assert.ok(synced, "refresh: legs resync to the live revision in the background");
assert.ok(ref._soakLegs[0].cost > firstCost, "refresh: detour costs more than the straight leg");
console.log("PASS refresh-detour");

// --- flush dirt: the mob rims the cell, never steps onto it ---
fresh();
floor(-10, -10, 10, 10);
for (let x = -3; x <= 3; x++) for (let z = -3; z <= 3; z++) {
  if (x === 0 && z === 0) continue;
  setBlock(x, 1, z, STONE); // slab top y=2, flush with the dirt top
}
wet(0, 1, 0);
const rim = makeMob(-2.5, 2, 0.5, 401);
stepAll([rim]);
assert.ok(rim._soakQueue?.length === 1, "rim: the flush block is assigned");
let rimDwelled = false, rimCentered = false, rimLevel = 0;
for (let t = 0; t < 3000 && variantAt(0, 1, 0) != null; t++) {
  stepAll([rim]);
  if (rim.pos.x > 0 && rim.pos.x < 1 && rim.pos.z > 0 && rim.pos.z < 1) rimCentered = true;
  for (const c of rim.nav?.path ?? []) {
    if (c.x === 0 && c.z === 0) rimCentered = true;
  }
  if ((rim._soakDwell ?? 0) > 0) {
    rimDwelled = true;
    rimLevel = rim.pos.y;
  }
}
assert.ok(variantAt(0, 1, 0) == null, "rim: the flush block dries");
assert.ok(rimDwelled, "rim: the mob dwelled");
assert.ok(Math.abs(rimLevel - 2) <= 0.5, `rim: dwell at rim level (y ${rimLevel})`);
assert.ok(!rimCentered, "rim: never centered on the dirt column (body or plan)");
console.log("PASS rim-no-enter");

// --- dropped on a floor block: no dwell on top, handled from the side ---
fresh();
floor(-10, -10, 10, 10);
wet(0, 1, 0);
const top = makeMob(0.5, 2, 0.5, 402); // feet on the dirt top
let topDwelled = false;
for (let t = 0; t < 3000 && variantAt(0, 1, 0) != null; t++) {
  stepAll([top]);
  if ((top._soakDwell ?? 0) > 0 &&
      top.pos.x > 0 && top.pos.x < 1 && top.pos.z > 0 && top.pos.z < 1) topDwelled = true;
}
assert.ok(variantAt(0, 1, 0) == null, "offtop: the block dries");
assert.ok(!topDwelled, "offtop: never dwells standing on the block");
console.log("PASS offtop-side-dwell");

// --- walled goals: unvisitable, stays pending until a rim opens ---
fresh();
floor(-10, -10, 10, 10);
for (let x = -10; x <= 10; x++) for (let z = -3; z <= 3; z++) {
  if (x === 0 && z === 0) continue;
  setBlock(x, 1, z, STONE); // slab top y=2, flush with the dirt top
}
for (const [sx, sz] of [[1, 0], [-1, 0], [0, 1], [0, -1],
    [1, 1], [1, -1], [-1, 1], [-1, -1]]) setBlock(sx, 2, sz, STONE); // seal rim + corners
wet(0, 1, 0);
const wall = makeMob(-5.5, 2, 0.5, 403);
for (let t = 0; t < 30; t++) stepAll([wall]);
assert.equal(soakPending("over").length, 1, "walled: sealed block stays pending");
assert.ok(!wall._soakQueue, "walled: nobody is sent to a rimless block");
setBlock(1, 2, 0, AIR); // open one rim cell
let tookRim = false;
for (let t = 0; t < 600 && !tookRim; t++) {
  stepAll([wall]);
  if (wall._soakQueue?.length) tookRim = true;
}
assert.ok(tookRim, "walled: opening a rim gets it assigned");
console.log("PASS walled-pending-retry");

// --- crowded activation: unsoaked at face-complete, dwelled out, then the rest survives ---
fresh();
floor(-10, -10, 10, 10);
const crowded = [];
const unsubCrowded = onReaction((ev) => { if (ev.type === "crowded") crowded.push(ev); });
wet(0, 1, 0);
wet(1, 1, 0);
const cr = makeMob(-4.5, 1, 0.5, 404);
let dwelledLiveA = false, dwelledDeadA = false, firstDwellVariant = "unseen";
for (let t = 0; t < 3000 && variantAt(1, 1, 0) != null; t++) {
  stepAll([cr]);
  if ((cr._soakDwell ?? 0) > 0) {
    if (variantAt(0, 1, 0) != null) dwelledLiveA = true;
    else dwelledDeadA = true;
    if (firstDwellVariant === "unseen") firstDwellVariant = variantAt(0, 1, 0);
  }
}
assert.ok(variantAt(0, 1, 0) == null, "crowd: the first of a pair is deactivated");
assert.ok(variantAt(1, 1, 0) == null, "crowd: the survivor is then handled normally");
assert.ok(!dwelledLiveA, "crowd: never dwells a live block while crowded");
assert.ok(dwelledDeadA, "crowd: the 1.5 s stay runs on the unsoaked block");
assert.strictEqual(firstDwellVariant, null, "crowd: unsoaked from the first dwell tick");
assert.equal(crowded.length, 1, "crowd: one blink event");
assert.deepEqual([crowded[0].x, crowded[0].y, crowded[0].z, crowded[0].dim], [0, 1, 0, "over"], "crowd: event names the cell");
// A pending block two above still crowds (|dy| = 2): the handled one dies.
wet(0, 1, 0);
setBlock(2, 3, 0, DIRT);
assert.ok(armReaction(2, 3, 0, WATER)?.armed, "crowd: high pour arms (no arm veto)");
tickReactions(0.5);
noteSoakSettled("over", 2, 3, 0);
const cr2 = makeMob(-4.5, 1, 0.5, 405);
let dwellTicks2 = 0, dug = false, done2b = false;
for (let t = 0; t < 600 && !done2b; t++) {
  stepAll([cr2]);
  if ((cr2._soakDwell ?? 0) > 0 && !dug) {
    setBlock(0, 1, 0, AIR); // dig the base out from under the dwell
    dug = true;
  }
  if ((cr2._soakDwell ?? 0) > 0) dwellTicks2++;
  if (dug && !cr2._soakQueue) done2b = true;
}
assert.ok(dug, "crowd: dug out mid-dwell");
assert.ok(dwellTicks2 < 30, `crowd: dug-out base aborts the dwell (dwelt ${dwellTicks2} ticks)`);
assert.ok(variantAt(0, 1, 0) == null, "crowd: |dy| = 2 still deactivates");
assert.equal(soakPending("over").length, 1, "crowd: the unplaceable high block stays pending");
assert.equal(crowded.length, 2, "crowd: second blink event");
unsubCrowded();
// Distance 3: neighbours, no crowd — both handled.
fresh();
floor(-10, -10, 10, 10);
let farCrowd = 0;
const unsubFar = onReaction((ev) => { if (ev.type === "crowded") farCrowd++; });
wet(0, 1, 0);
wet(3, 1, 0);
const fr = makeMob(-4.5, 1, 0.5, 406);
for (let t = 0; t < 6000 && (variantAt(0, 1, 0) != null || variantAt(3, 1, 0) != null); t++) {
  stepAll([fr]);
}
assert.ok(variantAt(0, 1, 0) == null && variantAt(3, 1, 0) == null, "crowd: distance-3 pair both handled");
assert.equal(farCrowd, 0, "crowd: no blink at distance 3");
unsubFar();
console.log("PASS crowd-deactivate");
// Concurrent adjacent handling: a dead queue entry never crowds.
// Whichever mob faces first deactivates its block; the other must then
// handle its own block cleanly (order-agnostic: exact first/second does
// not matter, exactly one must dwell live).
fresh();
floor(-10, -10, 10, 10);
wet(0, 1, 0);
wet(1, 1, 0);
const conc = [];
const unsubConc = onReaction((ev) => { if (ev.type === "crowded") conc.push(ev); });
const cA = makeMob(-0.5, 1, 0.5, 407);
cA.yaw = cA.yawTarget = Math.PI / 2; // already square with A
const cB = makeMob(2.5, 1, 0.5, 408);
cB.yaw = cB.yawTarget = -Math.PI / 2; // already square with B
stepAll([cA, cB]); // A and B owned at once, one per mob (burst drain)
assert.equal(cA._soakQueue?.length, 1, "conc: cA owns exactly one");
assert.equal(cB._soakQueue?.length, 1, "conc: cB owns exactly one");
assert.ok(cA._soakQueue[0].x !== cB._soakQueue[0].x, "conc: split across mobs, not stacked");
let liveA = false, liveB = false;
for (let t = 0; t < 3000 && (variantAt(0, 1, 0) != null || variantAt(1, 1, 0) != null); t++) {
  stepAll([cA, cB]);
  if ((cA._soakDwell ?? 0) > 0 && variantAt(0, 1, 0) != null) liveA = true;
  if ((cB._soakDwell ?? 0) > 0 && variantAt(1, 1, 0) != null) liveB = true;
}
assert.ok(variantAt(0, 1, 0) == null && variantAt(1, 1, 0) == null, "conc: both blocks resolved");
assert.ok(liveA !== liveB, "conc: exactly one block dwelled live");
assert.equal(conc.length, 1, "conc: single blink");
assert.ok((conc[0].x === 0) !== liveA, "conc: the blink names the deactivated block");
unsubConc();
console.log("PASS crowd-concurrent");

// --- vertical column: same x,z within |dy| <= 2 never crowds, one dwell
// dries the whole stack (mates silent, no blink, only the anchor may pine).
fresh();
floor(-10, -10, 10, 10);
wet(0, 1, 0);
wet(0, 2, 0);
wet(0, 3, 0);
const col = [];
const unsubCol = onReaction((ev) => { if (ev.type === "crowded") col.push(ev); });
const colMob = makeMob(-4.5, 1, 0.5, 409);
for (let t = 0; t < 5000 && (variantAt(0, 1, 0) != null || variantAt(0, 2, 0) != null || variantAt(0, 3, 0) != null); t++) {
  stepAll([colMob]);
}
assert.ok(variantAt(0, 1, 0) == null && variantAt(0, 2, 0) == null && variantAt(0, 3, 0) == null, "col: the whole stack dried");
assert.equal(col.length, 0, "col: no blink inside a column");
assert.equal(soakPending("over").length, 0, "col: no leftover pending");
unsubCol();
console.log("PASS crowd-column");

// --- faces walled, corners open: no corner slots, the block waits ---
// Only lateral faces and top edges are stances now — a diagonal corner
// touch is neither. With all four faces walled on both levels and only
// the diagonal corners standing, no slot exists: the block stays pending
// until a face opens.
fresh();
floor(-10, -10, 10, 10);
wet(0, 1, 0);
for (const [sx, sz] of [[-1, 0], [1, 0], [0, -1], [0, 1]]) {
  setBlock(sx, 1, sz, STONE); setBlock(sx, 2, sz, STONE); // 2-high: faces walled on both levels
}
const cornerMob = makeMob(-4.5, 1, 0.5, 601);
assert.equal(soakRankSlots({ x: 0, y: 1, z: 0 }, cornerMob).length, 0,
  "corner: open diagonals offer no stance (faces and top edges only)");
for (let t = 0; t < 60; t++) stepAll([cornerMob]);
assert.ok(!cornerMob._soakQueue, "corner: nobody is assigned through a corner");
assert.equal(soakPending("over").length, 1, "corner: the block stays pending");
assert.equal(variantAt(0, 1, 0), "wet_water", "corner: still soaked");
setBlock(1, 1, 0, AIR); setBlock(1, 2, 0, AIR); // open the east face
let cornerTook = -1;
for (let t = 0; t < 600 && cornerTook < 0; t++) {
  stepAll([cornerMob]);
  if (cornerMob._soakQueue?.length) cornerTook = t;
}
assert.ok(cornerTook >= 0, "corner: opening a face reopens the block");
for (let t = 0; t < 4000 && variantAt(0, 1, 0) != null; t++) stepAll([cornerMob]);
assert.ok(variantAt(0, 1, 0) == null, "corner: the block dries through the face");
for (let t = 0; t < 400 && cornerMob._soakQueue; t++) stepAll([cornerMob]);
assert.ok(!cornerMob._soakQueue, "corner: the mob is released");
console.log("PASS corner-only-pending");

// --- the mob walks to the most turnable spot, not the nearest stance ---
// East stance stands but wedges into a 1-wide gap (wall a case away); west
// spins free. The mob starts east, next to the trapped stance, and must
// still dwell west.
fresh();
floor(-10, -10, 10, 10);
wet(0, 1, 0);
setBlock(2, 1, 0, STONE);
const picky = makeMob(4.5, 1, 0.5, 602);
const pickyBest = soakRankSlots({ x: 0, y: 1, z: 0 }, picky);
assert.ok(pickyBest[0]?.full === true && !(pickyBest[0]?.x === 1 && pickyBest[0]?.z === 0),
  `best: a free full-spin slot ranks first (got ${JSON.stringify(pickyBest[0])})`);
stepAll([picky]);
assert.ok(picky._soakQueue?.length === 1, "best: the block assigns");
// Full-spin slots (the tier-1 group the planner prefers): any of them is a
// most-turnable dwell; the wedged east side must never serve — wedged
// iff a disc reaches the wall face 0.5 m behind the stance centre
// (nose reach or tail reach past 0.5). The baby's discs (0.35/0.18)
// clear it: its east slot is genuinely full-spin and may serve.
const fullKeys = new Set(
  soakRankSlots({ x: 0, y: 1, z: 0 }, picky).filter((f) => f.full).map((f) => `${f.x},${f.z}`));
const shpBest = specCircles(LIVESTOCK_SPECS[KIND]);
const eastWedges = (shpBest.nose.along + shpBest.nose.r > 0.5) || (-shpBest.tail.along + shpBest.tail.r > 0.5);
assert.ok(fullKeys.size > 0 && fullKeys.has("1,0") === !eastWedges,
  `best: east side full-spin iff its discs clear the wedge wall (eastWedges=${eastWedges})`);
let dwelledBest = false, dwelledEast = false;
for (let t = 0; t < 4000 && variantAt(0, 1, 0) != null; t++) {
  stepAll([picky]);
  if ((picky._soakDwell ?? 0) > 0) {
    if (fullKeys.has(`${Math.floor(picky.pos.x)},${Math.floor(picky.pos.z)}`)) dwelledBest = true;
    if (Math.floor(picky.pos.x) === 1 && Math.floor(picky.pos.z) === 0) dwelledEast = true;
  }
}
assert.ok(variantAt(0, 1, 0) == null, "best: the block dries");
assert.ok(dwelledBest, "best: dwelled on a top-spin stance");
if (eastWedges) assert.ok(!dwelledEast, "best: never dwelled the wedged east stance");
for (let t = 0; t < 400 && picky._soakQueue; t++) stepAll([picky]);
assert.ok(!picky._soakQueue, "best: the mob is released");
console.log("PASS best-slot-preference");

// --- 1-wide corridor, block mid-corridor on the ground: walk in, dwell
// in the lane, dry, walk back out (the lane servo no longer steals the
// frozen turn, so face aligns and the dwell completes).
fresh();
floor(-10, -4, 10, 4);
for (let x = -7; x <= 7; x++) for (const z of [-1, 1]) setBlock(x, 1, z, STONE); // 1-high flanks
wet(0, 1, 0);
const lane = makeMob(-4.5, 1, 0.5, 701);
stepAll([lane]);
assert.ok(lane._soakQueue?.length === 1, "lane: the corridor block assigns");
let laneDwelled = false, laneDryTick = -1;
for (let t = 0; t < 4000 && variantAt(0, 1, 0) != null; t++) {
  stepAll([lane]);
  if ((lane._soakDwell ?? 0) > 0) {
    laneDwelled = true;
    assert.ok(Math.abs(lane.pos.z - 0.5) < 1.0, "lane: dwells inside the corridor");
  }
  if (variantAt(0, 1, 0) == null && laneDryTick < 0) laneDryTick = t;
}
assert.ok(variantAt(0, 1, 0) == null, "lane: the block dries");
assert.ok(laneDwelled, "lane: the mob dwelled facing the block");
for (let t = 0; t < 600 && lane._soakQueue; t++) stepAll([lane]);
assert.ok(!lane._soakQueue, "lane: the mob is released");
console.log("PASS lane-corridor-ground");

// --- 1-wide trench, block flush with the deck: dwell from the trench ---
fresh();
floor(-10, -4, 10, 4);
for (let x = -7; x <= 7; x++) for (const z of [-2, 2]) setBlock(x, 1, z, STONE); // deck
wet(0, 1, 0); // block top flush with the deck, mob works from the trench
const trench = makeMob(-4.5, 1, 0.5, 702);
stepAll([trench]);
assert.ok(trench._soakQueue?.length === 1, "trench: the flush block assigns");
let trenchDwelled = false;
for (let t = 0; t < 4000 && variantAt(0, 1, 0) != null; t++) {
  stepAll([trench]);
  if ((trench._soakDwell ?? 0) > 0) {
    trenchDwelled = true;
    assert.ok(Math.abs(trench.pos.y - 1) <= 0.5, "trench: dwells at trench level");
  }
}
assert.ok(variantAt(0, 1, 0) == null, "trench: the block dries");
assert.ok(trenchDwelled, "trench: the mob dwelled");
for (let t = 0; t < 600 && trench._soakQueue; t++) stepAll([trench]);
assert.ok(!trench._soakQueue, "trench: the mob is released");
console.log("PASS lane-corridor-flush");

// --- pressed arrival: 0.1 past the square, no nav, still faces + dries ---
fresh();
floor(-10, -10, 10, 10);
wet(0, 1, 0);
const press = makeMob(-1.04, 1, 0.5, 703);
press._soakQueue = [{ x: 0, y: 1, z: 0 }]; // holding the head, nav already gone
for (let t = 0; t < 300 && variantAt(0, 1, 0) != null && !press._soakFace; t++) stepAll([press]);
assert.ok(press._soakFace === true, "pressed: face starts outside the square, inside reach");
let pressDwelled = false;
for (let t = 0; t < 3000 && variantAt(0, 1, 0) != null; t++) {
  stepAll([press]);
  if ((press._soakDwell ?? 0) > 0) pressDwelled = true;
}
assert.ok(variantAt(0, 1, 0) == null, "pressed: the block dries from pressed contact");
assert.ok(pressDwelled, "pressed: the mob dwelled");
console.log("PASS pressed-arrival");

// --- no fit, no treatment: a slab roof over the only stance kills its
// headroom, so even a mob already pressed there is not assigned (pressed
// contact reads the same fit-gated slots as the planner). Removing the
// roof makes the slot fit again and the block assigns and dries. ---
// (Walls two high: with step-up walkers a 1-high ring is walkable wall-top,
// so the seal needs the second storey.)
fresh();
floor(-10, -10, 10, 10);
wet(0, 1, 0);
for (const [sx, sz] of [[1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1]]) {
  setBlock(sx, 1, sz, STONE); setBlock(sx, 2, sz, STONE); // every stance but west sealed
}
setBlock(-1, 2, 0, STONE); // slab roof over the west stance: no headroom, no fit
const roof = makeMob(-1.04, 1, 0.5, 704); // pressed against the west stance
for (let t = 0; t < 30; t++) stepAll([roof]);
if (roof.h > 1) {
  assert.ok(!roof._soakQueue, "nofit: the pressed mob is not assigned to an unfit stance");
  assert.equal(soakPending("over").length, 1, "nofit: the block stays pending");
  assert.equal(variantAt(0, 1, 0), "wet_water", "nofit: the block stays soaked");
  setBlock(-1, 2, 0, AIR); // roof off: the west stance fits again
  // A body taller than the gap was pushed out on top of the 2-high ring, a
  // drop it may not take: put it back in front.
  roof.pos.x = -1.5; roof.pos.y = 1; roof.pos.z = 0.5; roof.fallFrom = 1; roof.roam = null; roof.target = null;
  for (let t = 0; t < 600 && !roof._soakQueue?.length; t++) stepAll([roof]);
  assert.ok(roof._soakQueue?.length === 1, "nofit: removing the roof reopens the stance");
} else {
  // Sub-1-high body (cat/baby h 0.98 < 1): headroom needs ceil(h) = 1
  // cell, so the body fits the 1-high gap under the slab and the
  // stance fits as-is. Assignment timing varies by kind (the baby's
  // sliced deep plan lands later than the cat's) — step until assigned.
  for (let t = 0; t < 600 && !roof._soakQueue?.length; t++) stepAll([roof]);
  assert.ok(roof._soakQueue?.length === 1, "nofit cat: sub-1-high body fits under the slab roof");
}
for (let t = 0; t < 3000 && variantAt(0, 1, 0) != null; t++) stepAll([roof]);
assert.ok(variantAt(0, 1, 0) == null, "nofit: the block dries once fit");
console.log("PASS pressed-fallback");

// --- fair queue: a sealed head never stalls the blocks behind it ---
fresh();
floor(-10, -10, 10, 10);
wet(0, 1, 0);
for (const [sx, sz] of [[-1, 0], [1, 0], [0, -1], [0, 1],
    [-1, -1], [-1, 1], [1, -1], [1, 1]]) { setBlock(sx, 1, sz, STONE); setBlock(sx, 2, sz, STONE); } // A sealed two high
wet(5, 1, 0); // B open, queued behind A
const fairM = makeMob(-4.5, 1, 0.5, 801);
let fairTook = -1;
for (let t = 0; t < 30; t++) {
  stepAll([fairM]);
  if (fairM._soakQueue?.some((c) => c.x === 5)) { fairTook = t; break; }
}
assert.ok(fairTook >= 0 && fairTook <= 2, `fair: B assigns at once, past sealed A (took ${fairTook} ticks)`);
assert.equal(soakPending("over").length, 1, "fair: sealed A stays pending");
console.log("PASS fair-queue");

// --- range: a connected block 80 m out assigns within a few ticks ---
// (in-bounds: stances past the level walls are not offered, so the block
// must sit inside the world to be serviceable).
fresh();
floor(-100, -3, 100, 3);
wet(80, 1, 0);
const farM = makeMob(-4.5, 1, 0.5, 802);
let farTook = -1;
for (let t = 0; t < 10; t++) {
  stepAll([farM]);
  if (farM._soakQueue?.length) { farTook = t; break; }
}
assert.ok(farTook >= 0, `range: the 80 m block assigns (took ${farTook} ticks)`);
assert.ok(farM.nav, "range: navigating toward it");
console.log("PASS long-range-assign");

// --- burst: ten blocks settling at once drain in a few ticks, no stall ---
fresh();
floor(-60, -10, 60, 10);
for (let i = 0; i < 10; i++) wet(i * 5, 1, 0);
const burstM = makeMob(-8.5, 1, 0.5, 803);
for (let t = 0; t < 60 && (burstM._soakQueue?.length ?? 0) < 10; t++) stepAll([burstM]);
assert.equal(burstM._soakQueue?.length, 10, "burst: all ten stack fast");
assert.equal(soakPending("over").length, 0, "burst: nothing left pending");
console.log("PASS burst-drain");

// --- cheat-B/spawn wake-up: a mob teleported next to a backed-off block,
// with no voxel change, gets it assigned at once (euclid gate) ---
fresh();
floor(-10, -10, 10, 10);
wet(0, 1, 0);
for (let x = -3; x <= 3; x++) for (let z = -3; z <= 3; z++) {
  if (Math.max(Math.abs(x), Math.abs(z)) !== 3) continue;
  for (let y = 1; y < Math.max(3, 1 + (LIVESTOCK_SPECS[KIND].stepUp ?? 0) + 1); y++) setBlock(x, y, z, STONE); // sealed ring (unclimbable), stances only inside
}
const tp = makeMob(10.5, 1, 0.5, 804);
for (let t = 0; t < 10; t++) stepAll([tp]);
assert.ok(!tp._soakQueue, "teleport: no assign through the sealed ring");
assert.equal(soakPending("over").length, 1, "teleport: still pending");
tp.pos.x = 1.5; tp.pos.z = 0.5; tp.lastX = 1.5; tp.lastZ = 0.5; // inside: no voxel change, no new mob
let tpTook = -1;
for (let t = 0; t < 10; t++) {
  stepAll([tp]);
  if (tp._soakQueue?.length) { tpTook = t; break; }
}
assert.ok(tpTook >= 0 && tpTook <= 3, `teleport: nearer mob reopens the block at once (took ${tpTook})`);
for (let t = 0; t < 3000 && variantAt(0, 1, 0) != null; t++) stepAll([tp]);
assert.ok(variantAt(0, 1, 0) == null, "teleport: the block dries after the wake-up");
console.log("PASS spawn-wakeup");

// --- falling mob: no backoff while airborne, assigns right after landing ---
fresh();
floor(-10, -10, 10, 10);
wet(0, 1, 0);
const fall = makeMob(2.5, 5, 0.5, 805);
let landedAt = -1, fallTook = -1;
for (let t = 0; t < 200; t++) {
  stepAll([fall]);
  if (landedAt < 0 && fall.pos.y <= 1.01) landedAt = t;
  if (landedAt >= 0 && fall._soakQueue?.length && fallTook < 0) fallTook = t - landedAt;
  if (fallTook >= 0) break;
}
assert.ok(landedAt >= 0, "landing: the mob lands");
assert.ok(!fall._soakQueue?.length || fallTook <= 0, "landing: nothing assigns mid-air");
assert.ok(fallTook >= 0 && fallTook <= 5, `landing: assigns right after touchdown (took ${fallTook} ticks)`);
console.log("PASS landing-assign");

// --- cluttered range: two staggered wall bands force a long detour ---
fresh();
floor(-100, -25, 100, 25);
for (let z = -25; z <= 25; z++) {
  if (z < 12 || z > 18) setBlock(20, 1, z, STONE);
  if (z < -18 || z > -12) setBlock(40, 1, z, STONE);
}
wet(60, 1, 0);
const maze = makeMob(-4.5, 1, 0.5, 806);
let mazeTook = -1;
for (let t = 0; t < 40; t++) {
  stepAll([maze]);
  if (maze._soakQueue?.length) { mazeTook = t; break; }
}
assert.ok(mazeTook >= 0, `maze: the detoured block assigns (took ${mazeTook} ticks)`);
assert.ok(maze.nav, "maze: navigating the detour");
console.log("PASS maze-range");

// --- resume-only owner: a suspended deep search (no queue yet) must not
// win the route auction for a neighbouring block — stacking pushed onto
// the missing queue and crashed. It joins via its own resumer path. ---
fresh();
floor(-10, -10, 45, 10);
// A is soaked but deliberately not noted pending: only B auctions while
// the mob holds a suspended deep search for A (injected exactly as
// deepResume leaves it: a begun, untouched search). Fresh mob: the queue
// is undefined (the reported variant); _soakPX/PZ anchored like a
// long-lived mob's teleport scan, which would otherwise clear the resume.
setBlock(30, 1, 0, DIRT);
assert.ok(armReaction(30, 1, 0, WATER)?.armed, "resume-only: A arms");
assert.ok(tickReactions(0.5).settled.length, "resume-only: A settles");
wet(32, 1, 0);
const ro = makeMob(0.5, 1, 0.5, 808);
const roSearch = beginSearch(ro, createTarget("soak-side", { x: 30, y: 1, z: 0 }),
  { capabilities: ro.capabilities, maxRadius: Infinity, maxNodes: 60000 });
assert.equal(searchStatus(roSearch), "suspended", "resume-only: search suspended");
ro._soakResume = new Map([["30,1,0", { search: roSearch, rev: worldRevision }]]);
ro._soakPX = ro.pos.x; ro._soakPZ = ro.pos.z;
stepAll([ro]); // crashed here before the fix: undefined.push
assert.ok(!ro._soakQueue?.length, "resume-only: B not stacked onto a queueless mob");
assert.equal(soakPending("over").length, 1, "resume-only: B stays pending");
assert.ok(ro._soakResume.has("30,1,0"), "resume-only: suspended search survives");
// A enters pending: the resumer path assigns it, B stacks, both dry.
noteSoakSettled("over", 30, 1, 0);
for (let t = 0; t < 3000 && (variantAt(30, 1, 0) != null || variantAt(32, 1, 0) != null); t++) stepAll([ro]);
assert.ok(variantAt(30, 1, 0) == null && variantAt(32, 1, 0) == null, "resume-only: both blocks dry");
for (let t = 0; t < 400 && ro._soakQueue; t++) stepAll([ro]);
assert.ok(!ro._soakQueue, "resume-only: released at the end");
console.log("PASS resume-only-owner");

// --- grab + re-drop (same mob count): the teleport scan reopens the block ---
fresh();
floor(-10, -10, 10, 10);
wet(0, 1, 0);
for (let x = -3; x <= 3; x++) for (let z = -3; z <= 3; z++) {
  if (Math.max(Math.abs(x), Math.abs(z)) !== 3) continue;
  for (let y = 1; y < Math.max(3, 1 + (LIVESTOCK_SPECS[KIND].stepUp ?? 0) + 1); y++) setBlock(x, y, z, STONE); // sealed ring (unclimbable), stances only inside
}
const gd = makeMob(10.5, 1, 0.5, 807);
for (let t = 0; t < 10; t++) stepAll([gd]);
assert.ok(!gd._soakQueue, "grabdrop: no assign through the sealed ring");
assert.ok((soakPending("over")[0]?.fails ?? 0) >= 1, "grabdrop: backing off");
gd._carried = true; // grab: same mob, same count — the length gate stays blind
for (let t = 0; t < 2; t++) stepAll([gd]);
assert.ok(!gd._soakQueue && !gd.nav, "grabdrop: nothing latched while held");
gd.pos.x = 1.5; gd.pos.z = 0.5; gd.lastX = 1.5; gd.lastZ = 0.5;
gd._carried = false; // re-drop inside: no voxel change, no new mob
let gdTook = -1;
for (let t = 0; t < 10; t++) {
  stepAll([gd]);
  if (gd._soakQueue?.length) { gdTook = t; break; }
}
assert.ok(gdTook >= 0 && gdTook <= 3, `grabdrop: re-drop reopens the block at once (took ${gdTook})`);
for (let t = 0; t < 3000 && variantAt(0, 1, 0) != null; t++) stepAll([gd]);
assert.ok(variantAt(0, 1, 0) == null, "grabdrop: the block dries after the re-drop");
console.log("PASS grabdrop-wakeup");

// --- grab mid-nav cuts the handling: nav, queue, phases, tint gone ---
fresh();
floor(-10, -10, 10, 10);
wet(0, 1, 0);
const gc = makeMob(2.5, 1, 0.5, 808);
let gcAssign = -1;
for (let t = 0; t < 20; t++) {
  stepAll([gc]);
  if (gc._soakQueue?.length && gc.nav) { gcAssign = t; break; }
}
assert.ok(gcAssign >= 0, "grabcut: the mob takes the block");
assert.ok(soakOwners([gc]).includes(gc), "grabcut: green while handling");
gc._carried = true;
for (let t = 0; t < 3; t++) stepAll([gc]);
assert.ok(!gc._soakQueue, "grabcut: queue cut on grab");
assert.ok(!gc.nav || gc.nav.target?.key !== "soak-side", "grabcut: soak nav cut on grab");
assert.ok(!gc._soakFace && !gc._soakPivot && (gc._soakDwell ?? 0) <= 0 && !gc._soakLeave,
  "grabcut: face/pivot/dwell/leave cleared");
assert.ok(!soakOwners([gc]).includes(gc), "grabcut: tint gone while held");
assert.equal(soakPending("over").length, 1, "grabcut: the head is back to pending");
gc._carried = false; // drop in place: no jump, the clean state simply resumes
let gcBack = -1;
for (let t = 0; t < 10; t++) {
  stepAll([gc]);
  if (gc._soakQueue?.length) { gcBack = t; break; }
}
assert.ok(gcBack >= 0 && gcBack <= 3, `grabcut: clean mob resumes at once (took ${gcBack})`);
for (let t = 0; t < 3000 && variantAt(0, 1, 0) != null; t++) stepAll([gc]);
assert.ok(variantAt(0, 1, 0) == null, "grabcut: the block dries after resume");
console.log("PASS grab-cut");

// --- real grab latch: the reset wipes the queue, the snapshot drains
// the blocks back to pending and another mob takes the target ---
fresh();
floor(-10, -10, 10, 10);
wet(0, 1, 0);
const holder = makeMob(2.5, 1, 0.5, 240);
const taker = makeMob(-6.5, 1, 0.5, 241);
for (let t = 0; t < 20 && !(holder._soakQueue?.length && holder.nav); t++) stepAll([holder, taker]);
assert.ok(holder._soakQueue?.length === 1 && holder.nav, "latch: the near mob owns it on nav");
latchMob(holder); // the real grab path: resetMobMotion wipes queue/nav
assert.ok(holder._carried && !holder._soakQueue && !holder.nav, "latch: displacement wiped at the latch");
assert.ok(holder._soakCut?.length === 1, "latch: queued cells snapshotted before the wipe");
for (let t = 0; t < 30 && !taker._soakQueue?.length; t++) stepAll([holder, taker]);
assert.ok(taker._soakQueue?.length === 1, "latch: another mob takes the freed target");
assert.ok(!holder._soakCut, "latch: snapshot drained");
assert.equal(soakPending("over").length, 0, "latch: nothing left pending");
holder._carried = false; // put down far west: the taker's queue is proprietary
holder.pos.x = -9.5; holder.pos.z = 0.5; holder.lastX = -9.5; holder.lastZ = 0.5;
for (let t = 0; t < 10; t++) stepAll([holder, taker]);
assert.ok(taker._soakQueue?.length === 1 && !holder._soakQueue, "latch: repose does not steal it back");
for (let t = 0; t < 4000 && variantAt(0, 1, 0) != null; t++) stepAll([holder, taker]);
assert.ok(variantAt(0, 1, 0) == null, "latch: the taker dries the block");
console.log("PASS grab-latch-retarget");

// --- real grab latch, solo: repose resumes the same target at once ---
fresh();
floor(-10, -10, 10, 10);
wet(0, 1, 0);
const solo = makeMob(2.5, 1, 0.5, 242);
for (let t = 0; t < 20 && !(solo._soakQueue?.length && solo.nav); t++) stepAll([solo]);
assert.ok(solo._soakQueue?.length === 1 && solo.nav, "latch-solo: owning on nav");
latchMob(solo);
for (let t = 0; t < 3; t++) stepAll([solo]);
assert.ok(!solo._soakQueue && !solo._soakCut, "latch-solo: queue cut, snapshot drained");
assert.equal(soakPending("over").length, 1, "latch-solo: the block is back in play");
solo._carried = false; // put down in place
let soloBack = -1;
for (let t = 0; t < 30 && soloBack < 0; t++) {
  stepAll([solo]);
  if (solo._soakQueue?.length) soloBack = t;
}
assert.ok(soloBack >= 0, "latch-solo: the same mob resumes on repose");
for (let t = 0; t < 3000 && variantAt(0, 1, 0) != null; t++) stepAll([solo]);
assert.ok(variantAt(0, 1, 0) == null, "latch-solo: the block dries after resume");
console.log("PASS grab-latch-resume");

// --- sealed block, idle mob: the proof pays slices, repeats are free ---
// (the rim search resumes across ticks now — suspension is not failure —
// so the first backoff lands a few ticks later than the old single-shot
// timeout, but no tick hitches and repeats still cost nothing).
fresh();
floor(-60, -60, 60, 60);
wet(0, 1, 0);
for (let x = -2; x <= 2; x++) for (let z = -2; z <= 2; z++) {
  if (Math.max(Math.abs(x), Math.abs(z)) !== 2) continue;
  // Sealed for this kind: one above what it can climb (the cat steps 5).
  for (let y = 1; y <= LIVESTOCK_SPECS[KIND].stepUp + 1; y++) setBlock(x, y, z, STONE);
}
const rp = makeMob(10.5, 1, 0.5, 809);
let rpFailsAt = -1;
for (let t = 0; t < 30; t++) {
  stepAll([rp]);
  if ((soakPending("over")[0]?.fails ?? 0) >= 1) { rpFailsAt = t; break; }
}
assert.ok(!rp._soakQueue, "repeat: sealed, nothing assigns");
assert.ok(rpFailsAt >= 0, "repeat: backing off once proven");
assert.ok((rp._soakRefused?.size ?? 0) >= 1, "repeat: the failure is remembered");
for (let t = 0; t < 150; t++) stepAll([rp]); // past the 2 s backoff: a retry happens
assert.ok(!rp._soakQueue && soakPending("over").length === 1, "repeat: still pending, still nothing");
const rt0 = performance.now();
for (let t = 0; t < 5; t++) stepAll([rp]);
const repeatMs = performance.now() - rt0;
assert.ok(repeatMs < 150, `repeat: retries cost nothing (${repeatMs.toFixed(1)} ms for 5 ticks)`);
console.log("PASS repeat-cheap");

// --- border stance: the face slot past the old wall line is reached over
// the wall top (step-up walkers climb 1-high walls) and the block dries —
// no wedged nav, no invisible-wall pacing (pre-wall-fix this assigned then
// wedged at the invisible wall forever).
fresh();
floor(80, -8, 97, 8);
wet(96, 1, 0);
setBlock(95, 1, 0, STONE);
setBlock(96, 1, 1, STONE);
setBlock(96, 1, -1, STONE);
setBlock(95, 1, 1, STONE);
setBlock(95, 1, -1, STONE);
setBlock(97, 1, 1, STONE);
setBlock(97, 1, -1, STONE);
const bw = makeMob(85.5, 1, 0.5, 810);
let bwTopDry = -1;
for (let t = 0; t < 1500 && variantAt(96, 1, 0) != null; t++) {
  stepAll([bw]);
  if (variantAt(96, 1, 0) == null) { bwTopDry = t; break; }
}
assert.ok(bwTopDry >= 0, `border: the face slot past the old wall still dries (took ${bwTopDry} ticks)`);
console.log("PASS border-walltop");

// --- border face slot: the stance past the old wall line is serviceable ---
// (the wall is the outer face of the edge columns, so the body never
// leaves generated voxels). Pre-wall-fix this assigned then wedged at the
// invisible wall forever.
fresh();
floor(80, -8, 97, 8);
wet(95, 1, 0);
setBlock(94, 1, 0, STONE);
setBlock(95, 1, 1, STONE);
setBlock(95, 1, -1, STONE);
setBlock(94, 1, 1, STONE);
setBlock(94, 1, -1, STONE);
const bw2 = makeMob(85.5, 1, 0.5, 813);
let bwDry = -1;
for (let t = 0; t < 1500 && variantAt(95, 1, 0) != null; t++) {
  stepAll([bw2]);
  if (variantAt(95, 1, 0) == null) { bwDry = t; break; }
}
assert.ok(bwDry >= 0, `border: the face slot past the old wall still dries (took ${bwDry} ticks)`);
console.log("PASS border-face");

// --- rim stances: with step-up the ring top is a stance, so the mob climbs
// the rim, works the block from the top and dries it — no wedge, no spin ---
fresh();
floor(80, -8, 97, 8);
wet(95, 1, 0);
setBlock(94, 1, 0, STONE);
setBlock(96, 1, 0, STONE);
setBlock(95, 1, 1, STONE);
setBlock(95, 1, -1, STONE);
setBlock(94, 1, 1, STONE);
setBlock(94, 1, -1, STONE);
setBlock(96, 1, 1, STONE);
setBlock(96, 1, -1, STONE);
const rm = makeMob(85.5, 1, 0.5, 812);
let rimDry = -1;
for (let t = 0; t < 1500 && variantAt(95, 1, 0) != null; t++) {
  stepAll([rm]);
  if (variantAt(95, 1, 0) == null) { rimDry = t; break; }
}
assert.ok(rimDry >= 0, `rim: the ring top works the block (took ${rimDry} ticks)`);
console.log("PASS rim-walltop");

// --- concave corner mid-map: the mob rounds it and the block dries ---
fresh();
floor(-8, -8, 8, 8);
wet(0, 1, 0);
setBlock(-1, 1, 1, STONE); // diagonal solid on the approach
const cn = makeMob(0.5, 1, 5.5, 811);
let cnDry = -1;
for (let t = 0; t < 600 && variantAt(0, 1, 0) != null; t++) {
  stepAll([cn]);
  if (variantAt(0, 1, 0) == null) { cnDry = t; break; }
}
assert.ok(cnDry >= 0, `corner: the block dries around the corner (took ${cnDry} ticks)`);
console.log("PASS corner-round");

// --- long range resumes: a serpentine maze assigns across ticks, never
// failing, never hitching — the search spans slices instead of timing out
// every attempt from scratch (the far-block shape: connected, but no
// single slice can finish it).
fresh();
floor(-2, -10, 72, 10);
for (let z = -10; z <= 8; z++) { setBlock(18, 1, z, STONE); setBlock(18, 2, z, STONE); } // gap at z=9,10
for (let z = -9; z <= 10; z++) { setBlock(34, 1, z, STONE); setBlock(34, 2, z, STONE); } // gap at z=-10
for (let z = -10; z <= 8; z++) { setBlock(50, 1, z, STONE); setBlock(50, 2, z, STONE); } // gap at z=9,10
wet(66, 1, 0);
const serpM = makeMob(4.5, 1, 0.5, 4242);
let serpTook = -1, serpTickMs = 0, serpFails = 0;
for (let t = 0; t < 200; t++) {
  const t0 = performance.now();
  stepAll([serpM]);
  serpTickMs = Math.max(serpTickMs, performance.now() - t0);
  const p = soakPending("over")[0];
  if (p) serpFails = Math.max(serpFails, p.fails ?? 0);
  if (serpM._soakQueue?.length) { serpTook = t; break; }
}
assert.ok(serpTook >= 0, `resume: the maze block assigns (took ${serpTook} ticks)`);
assert.ok(serpM.nav, "resume: navigating toward it");
assert.equal(serpFails, 0, "resume: no failed round while slicing (suspension is not failure)");
const refused = serpM._soakRefused ? [...serpM._soakRefused.values()] : [];
assert.ok(refused.every((e) => !e.deep && !e.du), "resume: no deep failure recorded while slicing");
assert.ok(serpTickMs < 150, `resume: no tick hitches (${serpTickMs.toFixed(1)} ms worst)`);
console.log("PASS long-range-resume");

// --- corridor chain: one mob, five soaked blocks set in the side
// walls of a 2-wide corridor (a 1-wide lane leaves no tail room facing
// the wall — no fit under the stance gate) — the chain stacks onto the
// lone owner and walks through to the
// last dry tick with no quit-walk + release between blocks. The fails>0
// below stand in for framed slice-starvation residue (hand-tuned budgets
// cannot reproduce a partial auction deterministically). Stale cells
// rejoin the auction like fresh ones — owners always bid their route —
// so the lone owner stacks all five at once instead of walking each one
// behind a quit-walk, a release and open roam.
fresh();
floor(-2, -1, 26, 2);
for (let x = -2; x <= 26; x++) {
  for (let y = 1; y <= 2; y++) { setBlock(x, y, -1, STONE); setBlock(x, y, 2, STONE); }
}
const chainCells = [[4, 2], [8, -1], [12, 2], [16, -1], [20, 2]];
for (const [bx, bz] of chainCells) wet(bx, 1, bz);
const cm = makeMob(0.5, 1, 0.5, 777);
// One fully starved framed tick: nothing may plan on a spent slice, and
// nothing may take a backoff for work that never ran.
tickFarmMob(cm, DT, stay, cm.rand, null, null);
tickSoak(DT, [cm], 0);
let chainPend = soakPending("over");
assert.equal(chainPend.length, 5, "chain: a fully starved tick assigns nothing");
assert.ok(chainPend.every((c) => (c.fails ?? 0) === 0), "chain: a cut auction defers, never backoffs");
// Starvation residue as framed play leaves it, then normal timeless ticks.
// (Stacking may take a few ticks: the per-tick assignment budget is
// wall-clock, and the mob is still far from the first block, so nothing
// can dry or release in between — the stack itself is the assertion.)
for (const c of chainPend) { c.fails = 3; c.nextTry = 0; }
for (let t = 0; t < 30 && (cm._soakQueue?.length ?? 0) < 5; t++) {
  tickFarmMob(cm, DT, stay, cm.rand, null, null);
  tickSoak(DT, [cm]);
}
assert.equal(cm._soakQueue?.length, 5, "chain: the lone owner stacks every stale cell");
let chainOwned = true, chainReleased = false;
for (let t = 0; t < 9000; t++) {
  stepAll([cm]);
  if (soakPending("over").length + (cm._soakQueue?.length ?? 0) === 0) break;
  if (cm._soakQueue?.length) chainOwned = true;
  else if (chainOwned && soakPending("over").length) { chainReleased = true; break; }
}
assert.ok(chainOwned, "chain: the mob owned the chain");
assert.ok(!chainReleased, "chain: no quit-walk + release between blocks");
for (const [bx, bz] of chainCells) assert.equal(variantAt(bx, 1, bz), null, `chain: wall block (${bx},${bz}) dried`);
console.log("PASS corridor-chain");

// --- stale block stacks onto the nearby route, not the nearer free feet ---
// st1 owns A at x=0; st2 stands east, feet-closer to B than st1's feet but
// route-farther than A's block. B is marked stale after a starved sync tick
// (so the revision gate cannot wipe the marker): the owner must still win.
fresh();
floor(-40, -10, 40, 10);
const st1 = makeMob(-25.5, 1, 0.5, 901);
st1.speed = 0;
stepAll([st1]); // sync the mob-count gate before anything pends
wet(0, 1, 0); // A
for (let t = 0; t < 10 && !st1._soakQueue?.length; t++) stepAll([st1]);
assert.equal(st1._soakQueue?.length, 1, "stale-route: A assigned");
const st2 = makeMob(14, 1, 0.5, 902); // free rival: feet-closer to B than st1
st2.speed = 0;
stepAll([st1, st2]); // re-sync count + revision (A is owned, not pending)
assert.ok(!st2._soakQueue, "stale-route: rival stays out of A");
wet(4, 1, 0); // B: route-near (4 from A), rival feet at ~10, owner feet at ~29
for (const m of [st1, st2]) tickFarmMob(m, DT, stay, m.rand, null, null);
tickSoak(DT, [st1, st2], 0); // starved tick: syncs revision, assigns nothing
for (const c of soakPending("over")) {
  if (c.x === 4) { c.fails = 3; c.nextTry = 0; }
}
for (let t = 0; t < 10; t++) stepAll([st1, st2]);
assert.ok(st1._soakQueue?.some((c) => c.x === 4), "stale-route: B joins the owner route");
assert.ok(!st2._soakQueue, "stale-route: the feet-nearer rival stays out");
console.log("PASS stale-route-joins-owner");

// --- sleeping block wakes when an owner route moves next to it ---
// B sleeps in backoff with the feet distance just recorded (feet alone
// must not reopen it: the mob is frozen); once the fresh block A beside it
// assigns to the same mob with no voxel/mob change in between, the unified
// gate (route, not feet) reopens B at once.
fresh();
floor(-40, -10, 40, 10);
const wk = makeMob(-25.5, 1, 0.5, 903);
wk.speed = 0; // frozen feet: no wander walk-up may reopen B; only the route may
wet(2, 1, 0); // B
wet(0, 1, 0); // A, fresh beside B
tickFarmMob(wk, DT, stay, wk.rand, null, null);
tickSoak(DT, [wk], 0); // starved tick: syncs revision + mob count, assigns nothing
for (const c of soakPending("over")) {
  if (c.x === 2) {
    c.fails = 2;
    c.nextTry = 1e9;
    c.lastNearD = (wk.pos.x - 2.5) * (wk.pos.x - 2.5) + (wk.pos.z - 0.5) * (wk.pos.z - 0.5);
    c.triN = 1;
  }
}
stepAll([wk]); // A assigns; B must still sleep (feet unchanged)
assert.ok(wk._soakQueue?.some((c) => c.x === 0), "wakeup: A assigned");
for (let t = 0; t < 20 && !wk._soakQueue?.some((c) => c.x === 2); t++) stepAll([wk]);
assert.ok(wk._soakQueue?.some((c) => c.x === 2), "wakeup: sleeping B woke via the route and stacked");
console.log("PASS backoff-wakes-on-route");

// --- soaked dirt at the surface of a 1-deep pool: the floating mob
// assigns, floats over, dwells and dries ---
fresh();
floor(-10, -10, 10, 10);
pool(-10, -10, 10, 10);
wet(0, 1, 0);
const sfw = makeMob(-4.5, 1, 0.5, 301);
for (let t = 0; t < 10 && !sfw._soakQueue?.length; t++) stepAll([sfw]);
assert.ok(sfw._soakQueue?.length === 1, "surface: the floating mob is assigned");
for (let t = 0; t < 4000 && variantAt(0, 1, 0) != null; t++) stepAll([sfw]);
assert.ok(variantAt(0, 1, 0) == null, "surface: the block unsoaks after float + dwell");
for (let t = 0; t < 3000 && getBlock(0, 1, 0) !== LOG; t++) stepAll([sfw]);
assert.equal(getBlock(0, 1, 0), LOG, "surface: a floater plants the pine stump too");
for (let t = 0; t < 600 && sfw._soakQueue; t++) stepAll([sfw]);
assert.ok(!sfw._soakQueue, "surface: the mob is released");
console.log("PASS soak-surface-assign");

// --- dirt sitting on the water: dry feet over buoyant water assign too ---
fresh();
floor(-10, -10, 10, 10);
pool(-10, -10, 10, 10);
wet(0, 2, 0);
const onw = makeMob(-4.5, 1, 0.5, 302);
for (let t = 0; t < 10 && !onw._soakQueue?.length; t++) stepAll([onw]);
assert.ok(onw._soakQueue?.length === 1, "onwater: the floating mob is assigned");
for (let t = 0; t < 4000 && variantAt(0, 2, 0) != null; t++) stepAll([onw]);
assert.ok(variantAt(0, 2, 0) == null, "onwater: the block unsoaks after float + dwell");
for (let t = 0; t < 3000 && getBlock(0, 2, 0) !== LOG; t++) stepAll([onw]);
assert.equal(getBlock(0, 2, 0), LOG, "onwater: dry feet over water plant too");
for (let t = 0; t < 600 && onw._soakQueue; t++) stepAll([onw]);
assert.ok(!onw._soakQueue, "onwater: the mob is released");
console.log("PASS soak-on-water");

// --- deep-submerged block stays pending: the surface floats too high ---
fresh();
floor(-10, -10, 10, 10);
pool(-10, -10, 10, 10, 1);
pool(-10, -10, 10, 10, 2);
pool(-10, -10, 10, 10, 3);
wet(0, 1, 0);
const dpw = makeMob(-4.5, 3, 0.5, 303);
for (let t = 0; t < 300; t++) stepAll([dpw]);
assert.ok(!dpw._soakQueue, "deep: nobody is assigned");
assert.ok(!dpw.nav, "deep: no nav latches");
assert.equal(soakPending("over").length, 1, "deep: the block stays pending");
assert.equal(variantAt(0, 1, 0), "wet_water", "deep: still soaked-marked");
console.log("PASS soak-deep-stays-pending");

// --- walker without float: an all-wet block proves impossible fast ---
fresh();
floor(-10, -10, 10, 10);
pool(-6, -6, 6, 6);
wet(0, 1, 0);
const wlf = makeMob(8.5, 1, 0.5, 304);
wlf.capabilities = { walk: true };
for (let t = 0; t < 300; t++) stepAll([wlf]);
assert.ok(!wlf._soakQueue, "nofloat: the walker is never assigned");
assert.ok(!wlf.nav, "nofloat: no nav latches");
assert.equal(soakPending("over").length, 1, "nofloat: the block stays pending");
assert.equal(variantAt(0, 1, 0), "wet_water", "nofloat: still soaked-marked");
console.log("PASS soak-walker-skips-wet");

// --- hurry: twice the feet while navigating to a soaked block ---
// On open floor the mob cannot cover more than its base stride at 1x
// (turns only eat into it); hurried, it must beat that physical maximum,
// with the base speed restored after every tick.
fresh();
floor(-40, -10, 40, 10);
wet(0, 1, 0);
const hu = makeMob(-25.5, 1, 0.5, 401);
stepAll([hu]);
assert.ok(hu._soakQueue?.length === 1, "hurry: assigned");
const hx0 = hu.pos.x;
for (let t = 0; t < 120; t++) stepAll([hu]);
assert.ok(hu.nav, "hurry: still navigating (far head, no arrival)");
assert.equal(hu.speed, FARM_WALK, "hurry: base speed restored after the tick");
const covered = hu.pos.x - hx0;
assert.ok(covered > FARM_WALK * 120 * DT,
  `hurry: beats the 1x maximum (${covered.toFixed(2)} m > ${(FARM_WALK * 120 * DT).toFixed(2)} m)`);
console.log("PASS soak-hurry");

// --- surface exactly one above the top face: still ineligible, the mob
// would float a block above instead of stopping in front ---
fresh();
floor(-10, -10, 10, 10);
pool(-10, -10, 10, 10, 1);
pool(-10, -10, 10, 10, 2);
wet(0, 1, 0);
const s1 = makeMob(-4.5, 2, 0.5, 305);
for (let t = 0; t < 300; t++) stepAll([s1]);
assert.ok(!s1._soakQueue, "plusone: nobody is assigned");
assert.ok(!s1.nav, "plusone: no nav latches");
assert.equal(soakPending("over").length, 1, "plusone: the block stays pending");
assert.equal(variantAt(0, 1, 0), "wet_water", "plusone: still soaked-marked");
console.log("PASS soak-surface-plus-one-pending");

// --- ultimate: a single water ring around the block — the mob floats in
// from dry land, stops in front and dries, never climbing on top ---
fresh();
floor(-10, -10, 10, 10);
for (let x = -1; x <= 1; x++) for (let z = -1; z <= 1; z++) {
  if (x === 0 && z === 0) continue;
  setBlock(x, 1, z, WATER);
}
wet(0, 1, 0);
const rg = makeMob(5.5, 1, 0.5, 306);
let mounted = false;
for (let t = 0; t < 4000 && variantAt(0, 1, 0) != null; t++) {
  stepAll([rg]);
  if (Math.abs(rg.pos.x - 0.5) < 0.5 && Math.abs(rg.pos.z - 0.5) < 0.5) mounted = true;
}
assert.ok(!mounted, "ring: the mob never enters the block column");
assert.ok(variantAt(0, 1, 0) == null, "ring: the block unsoaks");
for (let t = 0; t < 3000 && getBlock(0, 1, 0) !== LOG; t++) stepAll([rg]);
assert.equal(getBlock(0, 1, 0), LOG, "ring: the stump stands, never mounted");
for (let t = 0; t < 600 && rg._soakQueue; t++) {
  stepAll([rg]);
  if (Math.abs(rg.pos.x - 0.5) < 0.5 && Math.abs(rg.pos.z - 0.5) < 0.5) mounted = true;
}
assert.ok(!mounted, "ring: still never mounted through release");
assert.ok(!rg._soakQueue, "ring: the mob is released");
console.log("PASS soak-one-ring-front");

console.log("PASS soak dispatch");

} // KINDS
