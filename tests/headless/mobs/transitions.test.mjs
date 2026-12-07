// Contact lottery for air <-> water <-> liquid transitions: weighted draws
// (60/20/20 dry-water allow/ride/ignore and water->low shore
// exit/ride/ignore, 50/50 water->high wall ride/ignore, 100%
// open-air exit), one draw per contact (rising edge + TRANS_COOL), frontal
// contacts only (flank grazes keep the legacy latch), water draws
// dry-approach only for the lottery, and flooded 1-wide tunnels / 2-wide
// doors detected by the unified liquid-blind entry scan.
import assert from "node:assert/strict";
import { AIR, STONE, WATER } from "../../../src/core/blocks.js";
import { setDimension, resetWorld, setBlock, getBlock } from "../../../src/core/store.js";
import { LIVESTOCK_SPECS, specCircles, floatTargetY } from "../../../src/mobs/livestock.js";
import { FARM_WALK, tickFarmMob, aabbIntersectsSolid } from "../../../src/mobs/mover.js";
import { liquidSurface } from "../../../src/mobs/step.js";
import {
  TRANS_COOL, MAX_REROLLS,
  drawIndex, drawWithRerolls,
  resolveDryWaterContact, resolveShoreLow, resolveShoreHigh,
  coolReady, contactKey, transitionTick, tickTransitionTimers,
  entryVetoed, exitVetoed,
} from "../../../src/mobs/transitions.js";
import { findEntries } from "../../../src/mobs/corridor.js";
import { makeCellFree, makeCellSolid, makeCellSolidTall } from "../../../src/mobs/step.js";
import { entryTick } from "../../../src/mobs/entry.js";
import { clearEntryClaims } from "../../../src/mobs/entry.js";

const DT = 1 / 60;
const PIG_H = specCircles(LIVESTOCK_SPECS.pig).h;
const SURFACE = 2;

// Scripted rand: consumes the queue, then repeats the tail.
function scripted(seq, tail = 0.5) {
  let i = 0, calls = 0;
  const fn = () => {
    calls++;
    return i < seq.length ? seq[i++] : tail;
  };
  fn.calls = () => calls;
  return fn;
}

function makeMob(kind, x, y, z, yaw, opts = {}) {
  const spec = LIVESTOCK_SPECS[kind];
  const shape = specCircles(spec);
  return {
    type: kind, dim: "over", pos: { x, y, z }, vel: { y: 0 },
    hw: shape.hw, h: shape.h, nose: shape.nose, tail: shape.tail,
    maxDrop: spec.drop ?? 1, alive: true, root: null,
    floatCapable: opts.floatCapable ?? true,
    yaw, yawTarget: yaw, target: null, wanderT: 1e9,
    legPhase: 0, speed: FARM_WALK, rand: opts.rand ?? (() => 0.5),
    trng: opts.trng ?? null,
    stuckT: 0, lastX: x, lastZ: z, fallFrom: y, lane: null, servoStall: 0,
    blendFrom: null, blendT: 0, roam: null, followLine: null, followCool: 0,
    turnHold: 0, entryScanT: 0, jrng: null, wallFollow: false,
    oneWide: false, tunnelPass: false, inPassage: false, passage: null,
    entryCoolT: 0, entryCoolKey: null,
    transCoolT: 0, _transPrev: null, _transDecision: null,
    _transNoEntryT: 0, _transNoExitT: 0,
    pinWallRide: false,
  };
}

function floatMob() {
  return makeMob("pig", 0, floatTargetY(SURFACE, PIG_H), 0, 0);
}

// --- weighted tables ------------------------------------------------------
assert.equal(resolveDryWaterContact(() => 0.1), "allow", "dry 0.1 allows");
assert.equal(resolveDryWaterContact(() => 0.7), "ride", "dry 0.7 rides");
assert.equal(resolveDryWaterContact(() => 0.95), "ignore", "dry 0.95 ignores");
assert.equal(resolveShoreLow(() => 0.1), "exit", "shore 0.1 exits");
assert.equal(resolveShoreLow(() => 0.7), "ride", "shore 0.7 rides");
assert.equal(resolveShoreLow(() => 0.95), "ignore", "shore 0.95 ignores");
assert.equal(resolveShoreHigh(() => 0.1), "ride", "high 0.1 rides");
assert.equal(resolveShoreHigh(() => 0.9), "ignore", "high 0.9 ignores");
console.log("PASS trans-tables");

// --- renormalization + bounded rerolls ------------------------------------
{
  // Allow unavailable: 0.1 rerolls onto 0.7 (ride).
  const r = scripted([0.1, 0.7]);
  const pick = resolveDryWaterContact(r, (k) => k !== "allow");
  assert.equal(pick, "ride", "unavailable allow rerolls to ride");
  assert.equal(r.calls(), 2, "one reroll consumed");
  // Nothing available: exactly MAX_REROLLS + 1 draws, then null fallback.
  const r2 = scripted([0.1, 0.2, 0.3, 0.4]);
  assert.equal(resolveDryWaterContact(r2, () => false), null, "all-unavailable falls back");
  assert.equal(r2.calls(), MAX_REROLLS + 1, "rerolls stay bounded");
}
console.log("PASS trans-rerolls");

// --- drawIndex boundaries ---------------------------------------------------
assert.equal(drawIndex([0.6, 0.2, 0.2], 0), 0, "index at 0");
assert.equal(drawIndex([0.6, 0.2, 0.2], 0.599), 0, "index inside first");
assert.equal(drawIndex([0.6, 0.2, 0.2], 0.6), 1, "index at boundary");
assert.equal(drawIndex([0.6, 0.2, 0.2], 0.999), 2, "index at tail");
console.log("PASS trans-index");

// --- one draw per contact: rising edge + cooldown --------------------------
{
  const mob = floatMob();
  const r = scripted([0.1]);
  const contact = { kind: "dry-water", frontal: true, floating: false };
  const first = transitionTick(mob, contact, r);
  assert.equal(first.intent, "allow", "rising edge draws");
  assert.ok(first.consumed, "rising draw consumes");
  assert.ok((mob.transCoolT ?? 0) > 0, "draw arms the cooldown");
  const held = transitionTick(mob, contact, r);
  assert.equal(held.intent, "allow", "held contact replays");
  assert.ok(!held.consumed, "held contact draws nothing");
  assert.equal(r.calls(), 1, "single draw per contact");
  assert.ok(!coolReady(mob), "cooldown gates fresh draws");
  tickTransitionTimers(mob, TRANS_COOL);
  assert.ok(coolReady(mob), "cooldown runs out");
  // New contact kind draws again once cooled.
  const r2 = scripted([0.95]);
  const other = transitionTick(mob, { kind: "shore-low", frontal: true, floating: true }, r2);
  assert.equal(other.intent, "ignore", "new contact draws fresh");
  // Cooled contact of another kind while cooling draws nothing (legacy).
  const mob2 = floatMob();
  mob2.transCoolT = TRANS_COOL;
  assert.equal(transitionTick(mob2, contact, scripted([0.1])), null, "cooling draws nothing");
  // Broken contact re-arms the edge.
  assert.equal(transitionTick(mob, null), null, "null clears");
  assert.equal(mob._transPrev, null, "edge re-armed");
}
console.log("PASS trans-edge-cool");

// --- gates: capability, flank, dry-only, open -------------------------------
{
  // Non-floaters never draw.
  const mob = makeMob("pig", 0, 2, 0, 0, { floatCapable: false });
  assert.equal(
    transitionTick(mob, { kind: "dry-water", frontal: true, floating: false }, () => 0.1), null,
    "non-floaters keep legacy");
  // Flank graze never draws (legacy latch owns it).
  const flank = floatMob();
  assert.equal(
    transitionTick(flank, { kind: "dry-water", frontal: false, floating: false }, () => 0.1), null,
    "flank keeps legacy");
  assert.equal(flank._transDecision, null, "flank stores no decision");
  // Water draws are dry-approach only.
  const wet = floatMob();
  assert.equal(
    transitionTick(wet, { kind: "dry-water", frontal: true, floating: true }, () => 0.1), null,
    "floating mobs never draw water entries");
  // Open air edges exit outright with no draw.
  const open = floatMob();
  const ro = scripted([0.99]);
  const res = transitionTick(open, { kind: "open", frontal: true, floating: true }, ro);
  assert.equal(res.intent, "exit", "open edge exits");
  assert.ok(!res.consumed, "open edge draws nothing");
  assert.equal(ro.calls(), 0, "open edge consumes no rand");
  assert.equal(contactKey({ kind: "dry-water", frontal: true }), "dry-water:F", "contact key");
  assert.equal(contactKey(null), null, "null key");
}
console.log("PASS trans-gates");

// --- veto timers tick down ---------------------------------------------------
{
  const mob = floatMob();
  mob._transNoEntryT = TRANS_COOL;
  mob._transNoExitT = TRANS_COOL;
  assert.ok(entryVetoed(mob) && exitVetoed(mob), "vetoes hold");
  tickTransitionTimers(mob, TRANS_COOL);
  assert.ok(!entryVetoed(mob) && !exitVetoed(mob), "vetoes run out");
}
console.log("PASS trans-veto");

// --- pool fixture: scripted allow still crosses -------------------------------
function buildPool() {
  resetWorld("over");
  setDimension("over");
  clearEntryClaims();
  for (let x = 0; x <= 12; x++) for (let z = 0; z <= 12; z++) setBlock(x, 0, z, STONE);
  for (let x = 0; x <= 12; x++) for (let z = 0; z <= 12; z++) {
    if (x >= 4 && x <= 8 && z >= 4 && z <= 8) setBlock(x, 1, z, WATER);
    else setBlock(x, 1, z, STONE);
  }
}

function pinCommit(mob, heading, target) {
  mob.target = target;
  mob.wanderT = 1e9;
  mob.roam = { mode: "commit", heading, target, tgt: target, t: 0, span: 99, runT: 0 };
}

{
  buildPool();
  const feet = floatTargetY(SURFACE, PIG_H);
  // Scripted lottery stream: allow in, exit out, then neutral.
  const trng = scripted([0.1, 0.1]);
  const mob = makeMob("pig", 2.5, 2, 6.5, Math.PI / 2, { rand: () => 0.5, trng });
  pinCommit(mob, Math.PI / 2, { x: 11.5, z: 6.5 });
  let done = false, hops = 0, wasHop = false;
  for (let t = 0; t < 1500; t++) {
    tickFarmMob(mob, DT, (m) => m.target, mob.rand);
    if (mob.hop && !wasHop) hops++;
    wasHop = mob.hop != null;
    if (mob.pos.x > 10.5) { done = true; break; }
  }
  assert.ok(done, `scripted lottery crosses (x=${mob.pos.x.toFixed(2)})`);
  assert.equal(hops, 1, `scripted lottery hops once (got ${hops})`);
  assert.ok(trng.calls() >= 2, "lottery drew allow + exit");
}
console.log("PASS trans-scripted-cross");

// --- scripted ignore: the mob holds the bank ---------------------------------
{
  buildPool();
  // Every draw refuses: the first approach ignores and holds the bank.
  const trng = scripted([0.95], 0.95);
  const mob = makeMob("pig", 2.5, 2, 6.5, Math.PI / 2, { rand: () => 0.5, trng });
  pinCommit(mob, Math.PI / 2, { x: 11.5, z: 6.5 });
  let sawWet = false, sawIgnore = false;
  for (let t = 0; t < 120; t++) {
    tickFarmMob(mob, DT, (m) => m.target, mob.rand);
    if (liquidSurface(mob.pos.x, mob.pos.y, mob.pos.z, mob.hw, mob.h) != null) sawWet = true;
    if (mob._transDecision === "ignore") sawIgnore = true;
  }
  assert.ok(!sawWet, "ignore holds the bank dry");
  assert.ok(sawIgnore, "ignore decision stored");
}
console.log("PASS trans-ignore-holds");

// --- scripted ride: the edge ride latches without diving ----------------------
{
  buildPool();
  // Every draw rides: the mob works the edge without diving — a rail only
  // erects where a real wall stands, so open water reads as a dry slide
  // along the bank instead.
  const trng = scripted([0.7], 0.7);
  const mob = makeMob("pig", 2.5, 2, 6.5, Math.PI / 2, { rand: () => 0.5, trng });
  pinCommit(mob, Math.PI / 2, { x: 11.5, z: 6.5 });
  let sawWet = false, sawRide = false, lateral = 0;
  for (let t = 0; t < 240; t++) {
    tickFarmMob(mob, DT, (m) => m.target, mob.rand);
    if (liquidSurface(mob.pos.x, mob.pos.y, mob.pos.z, mob.hw, mob.h) != null) sawWet = true;
    if (mob._transDecision === "ride") sawRide = true;
    lateral = Math.max(lateral, Math.abs(mob.pos.z - 6.5));
  }
  assert.ok(!sawWet, "ride stays dry");
  assert.ok(sawRide, "ride decision stored");
  assert.ok(lateral > 1.0, `ride works the edge (dz=${lateral.toFixed(2)})`);
}
console.log("PASS trans-ride-latches");

// --- floating ignore: no hop while the veto holds ------------------------------
{
  buildPool();
  const feet = floatTargetY(SURFACE, PIG_H);
  // Every draw ignores: the veto holds and no hop ever fires.
  const trng = scripted([0.95], 0.95);
  const mob = makeMob("pig", 7.5, feet, 6.5, Math.PI / 2, { rand: () => 0.5, trng });
  pinCommit(mob, Math.PI / 2, { x: 11.5, z: 6.5 });
  let sawHop = false, sawIgnore = false;
  for (let t = 0; t < 200; t++) {
    tickFarmMob(mob, DT, (m) => m.target, mob.rand);
    if (mob.hop) sawHop = true;
    if (mob._transDecision === "ignore") sawIgnore = true;
    assert.ok(Math.abs(mob.pos.y - feet) < 0.3, `ignore keeps swimming (y=${mob.pos.y.toFixed(3)})`);
    assert.ok(mob.pos.y < 1.95, `ignore never leaves the water (y=${mob.pos.y.toFixed(3)})`);
  }
  assert.ok(!sawHop, "ignore never hops");
  assert.ok(sawIgnore, "ignore decision stored afloat");
}
console.log("PASS trans-afloat-ignore");

// --- deep spawn rises to the surface, then floats free of the regime -------
// A B-spawn dropped on the pool floor (2-deep: surface well above the
// window) arms the liquid column, rises, and releases to float the tick
// it floats at its surface with no wet commitment — position, never
// provenance. Either still swimming mid-pool or already hopped out, the
// regime is gone and the body reached the surface.
function buildDeepPool() {
  resetWorld("over");
  setDimension("over");
  clearEntryClaims();
  for (let x = 0; x <= 12; x++) for (let z = 0; z <= 12; z++) setBlock(x, 0, z, STONE);
  for (let x = 0; x <= 12; x++) for (let z = 0; z <= 12; z++) {
    const wet = x >= 4 && x <= 8 && z >= 4 && z <= 8;
    setBlock(x, 1, z, wet ? WATER : STONE);
    setBlock(x, 2, z, wet ? WATER : STONE);
  }
}

{
  buildDeepPool();
  const DEEP_SURFACE = 3;
  const feet = floatTargetY(DEEP_SURFACE, PIG_H);
  const mob = makeMob("pig", 6.5, 1.001, 6.5, Math.PI / 2, { rand: () => 0.5 });
  pinCommit(mob, Math.PI / 2, { x: 11.5, z: 6.5 });
  assert.ok(mob.liquid == null, "deep spawn starts unarmed");
  let maxY = -Infinity;
  for (let t = 0; t < 600; t++) {
    tickFarmMob(mob, DT, (m) => m.target, mob.rand);
    maxY = Math.max(maxY, mob.pos.y);
  }
  assert.ok(maxY > feet - 0.4, `deep spawn rose to the surface (maxY=${maxY.toFixed(2)})`);
  assert.ok(mob.liquid == null, "surfaced swimmer floats free of the regime");
}
console.log("PASS trans-deep-rise-floats");

// --- water tunnel: flooded 1-wide mouth draws the violet commit ----------------
// Two-deep water run through a wall: only the liquid-blind scan lists it.
function buildWaterTunnel() {
  resetWorld("over");
  setDimension("over");
  clearEntryClaims();
  for (let x = 0; x <= 12; x++) for (let z = 0; z <= 12; z++) {
    setBlock(x, 0, z, STONE); setBlock(x, 1, z, STONE); setBlock(x, 2, z, STONE);
  }
  // Wall at x=6 (one above the ground), gap at z=6 with a 2-deep water run.
  for (let z = 0; z <= 12; z++) {
    if (z === 6) continue;
    setBlock(6, 3, z, STONE);
  }
  for (let x = 6; x <= 8; x++) { setBlock(x, 1, 6, WATER); setBlock(x, 2, 6, WATER); }
  // Solid flanks around the mouth row + support runs down the depth file.
  for (const z of [5, 7]) {
    setBlock(6, 3, z, STONE);
    setBlock(7, 3, z, STONE);
    setBlock(8, 3, z, STONE);
  }
  assert.equal(getBlock(6, 2, 6), WATER, "mouth reads water");
}

function tunnelMob(x, y) {
  return makeMob("pig", x, y, 6.5, Math.PI / 2, { rand: () => 0 });
}

{
  buildWaterTunnel();
  const mob = tunnelMob(4.5, 3);
  // Liquid-blind reads: the flooded mouth detects like a dry one.
  const wet = findEntries(mob.pos.x, mob.pos.z, makeCellFree(mob, true), makeCellSolid(mob));
  assert.ok(wet.length > 0, "water tunnel mouth detected");
  const one = wet.find((e) => e.kind === "one");
  assert.ok(one, "1-wide flooded mouth listed");
  assert.ok(one.dist <= 3.0 + 1e-9, `mouth in range (d=${one.dist.toFixed(2)})`);
  // The dry scan refuses the 2-drop: only the blind scan lists it.
  assert.equal(
    findEntries(mob.pos.x, mob.pos.z, makeCellFree(mob), makeCellSolid(mob)).length, 0,
    "dry scan misses the deep mouth");
  // Violet draw on dry approach.
  mob.entryScanT = 0;
  assert.ok(entryTick(mob, DT, () => 0, { supported: true, floating: false }), "water mouth draws");
  assert.equal(mob.roam?.entry, true, "violet commit latched");
  assert.equal(mob.roam?.passageKind, 1, "1-wide passage kind");
  assert.ok(mob.target, "commit aims at the mouth");
  // A floating mob scans too (unified machinery, liquid-blind).
  clearEntryClaims();
  const wet2 = tunnelMob(4.5, 3);
  wet2.entryScanT = 0;
  assert.equal(
    entryTick(wet2, DT, () => 0, { supported: true, floating: true }), true,
    "floating mobs draw flooded entries");
  assert.equal(wet2.roam?.entry ?? null, true, "commit afloat");
}
console.log("PASS trans-water-tunnel");

// --- water door: 2-wide water pair draws a crossing commit -----------------------
function buildWaterDoor() {
  resetWorld("over");
  setDimension("over");
  clearEntryClaims();
  for (let x = 0; x <= 12; x++) for (let z = 0; z <= 12; z++) {
    setBlock(x, 0, z, STONE); setBlock(x, 1, z, STONE); setBlock(x, 2, z, STONE);
  }
  for (let z = 0; z <= 12; z++) {
    if (z === 6 || z === 7) continue;
    setBlock(6, 3, z, STONE);
  }
  for (let x = 6; x <= 8; x++) for (let z = 6; z <= 7; z++) {
    setBlock(x, 1, z, WATER); setBlock(x, 2, z, WATER);
  }
  for (const z of [5, 8]) {
    setBlock(6, 3, z, STONE);
    setBlock(7, 3, z, STONE);
    setBlock(8, 3, z, STONE);
  }
}

{
  buildWaterDoor();
  const mob = tunnelMob(4.5, 3);
  const wet = findEntries(mob.pos.x, mob.pos.z, makeCellFree(mob, true), makeCellSolid(mob));
  const two = wet.find((e) => e.kind === "two");
  assert.ok(two, "2-wide flooded door listed");
  assert.equal(
    findEntries(mob.pos.x, mob.pos.z, makeCellFree(mob), makeCellSolid(mob)).length, 0,
    "dry scan misses the deep door");
  mob.entryScanT = 0;
  entryTick(mob, DT, () => 0, { supported: true, floating: false });
  assert.equal(mob.roam?.entry, true, "2-wide violet commit latched");
  assert.equal(mob.roam?.passageKind, 2, "crossing passage kind");
}
console.log("PASS trans-water-door");

// --- tall flooded door, head-on: violet draws, the mob threads through ---
// The 2-deep water wall reads traversable like dry ground: same violet
// commit as a dry door, then the crossing (the regime owns the climb,
// float hands the exit back) — no lottery, no veto on the way through.
{
  buildWaterDoor();
  const mob = tunnelMob(4.5, 3);
  mob.rand = () => 0;
  pinCommit(mob, Math.PI / 2, { x: 11.5, z: 6.5 });
  let violet = false, done = false;
  for (let t = 0; t < 2400; t++) {
    tickFarmMob(mob, DT, (m) => m.target, mob.rand);
    if (mob.roam?.entry || mob.passage) violet = true;
    assert.ok(!aabbIntersectsSolid(mob.pos.x, mob.pos.y, mob.pos.z, mob.hw, mob.h),
      `tall-door: body in wall @tick${t}`);
    if (mob.pos.x > 9.5 && mob.liquid == null) { done = true; break; }
  }
  assert.ok(violet, "tall flooded door draws violet");
  assert.ok(done, `tall flooded door threads through (x=${mob.pos.x.toFixed(2)})`);
}
console.log("PASS trans-tall-door-thread");

// --- walled door over sunken water: blind scan still draws ------------------
// Ground top 2, wall at x=6 (y2) with a gap at z=6, water surface 1 (one
// below the feet) behind it. The dry scan misses it (no ground, surface out
// of the level window); the blind scan lists it like a dry mouth.
function buildSunkenDoor() {
  resetWorld("over");
  setDimension("over");
  clearEntryClaims();
  for (let x = 0; x <= 12; x++) for (let z = 0; z <= 12; z++) {
    setBlock(x, 0, z, STONE); setBlock(x, 1, z, STONE);
  }
  for (let z = 0; z <= 12; z++) {
    if (z === 6) continue;
    setBlock(6, 2, z, STONE);
  }
  for (const z of [5, 7]) {
    setBlock(6, 2, z, STONE);
    setBlock(7, 2, z, STONE);
    setBlock(8, 2, z, STONE);
  }
  for (let x = 6; x <= 8; x++) { setBlock(x, 1, 6, AIR); setBlock(x, 0, 6, WATER); }
  assert.equal(getBlock(6, 0, 6), WATER, "run reads water below the sill");
}

{
  buildSunkenDoor();
  const mob = makeMob("pig", 4.5, 2, 6.5, Math.PI / 2, { rand: () => 0 });
  const blind = findEntries(mob.pos.x, mob.pos.z, makeCellFree(mob, true), makeCellSolid(mob));
  assert.ok(blind.some((e) => e.kind === "one"), "sunken water mouth detected blind");
  assert.equal(
    findEntries(mob.pos.x, mob.pos.z, makeCellFree(mob), makeCellSolid(mob)).length, 0,
    "dry scan misses the sunken run");
  mob.entryScanT = 0;
  entryTick(mob, DT, () => 0, { supported: true, floating: false });
  assert.equal(mob.roam?.entry, true, "sunken violet commit latched");
}

console.log("PASS trans-sunken-door");

// --- bank mouth at y+1: floating mob draws violet, hops, threads red --------
// Pool surface 2 west, dry bank top 2 east, wall at x=6 with a 1-wide gap at
// z=6. Feet float at ~1.66, mouth floor at 2: only the bank-aware floating
// scan lists it — the dry scan (and the strict blind scan) miss it.
function buildBankMouth1() {
  resetWorld("over");
  setDimension("over");
  clearEntryClaims();
  for (let x = 0; x <= 14; x++) for (let z = 0; z <= 14; z++) setBlock(x, 0, z, STONE);
  for (let x = 0; x <= 14; x++) for (let z = 0; z <= 14; z++) {
    if (!(x >= 2 && x <= 5 && z >= 4 && z <= 8)) setBlock(x, 1, z, STONE);
  }
  for (let x = 2; x <= 5; x++) for (let z = 4; z <= 8; z++) setBlock(x, 1, z, WATER);
  for (let x = 6; x <= 10; x++) setBlock(x, 1, 6, STONE);
  for (let z = 0; z <= 14; z++) {
    if (z === 6) continue;
    setBlock(6, 2, z, STONE);
  }
  for (const z of [5, 7]) {
    setBlock(6, 2, z, STONE);
    setBlock(7, 2, z, STONE);
    setBlock(8, 2, z, STONE);
  }
}

{
  buildBankMouth1();
  const feet = floatTargetY(SURFACE, PIG_H);
  const mob = makeMob("pig", 3.5, feet, 6.5, Math.PI / 2, { rand: () => 0 });
  // Bank-aware floating scan lists the bank mouth; strict scans miss it.
  const blind = findEntries(mob.pos.x, mob.pos.z, makeCellFree(mob, true, true), makeCellSolidTall(mob));
  assert.ok(blind.some((e) => e.kind === "one" && e.bx === 6 && e.bz === 6), "bank mouth detected afloat");
  assert.equal(
    findEntries(mob.pos.x, mob.pos.z, makeCellFree(mob, true), makeCellSolid(mob)).length, 0,
    "strict blind scan misses the bank mouth");
  mob.entryScanT = 0;
  assert.equal(entryTick(mob, DT, () => 0, { supported: true, floating: true }), true, "bank mouth draws afloat");
  assert.equal(mob.roam?.entry, true, "violet commit latched afloat");
  assert.equal(mob.roam?.passageKind, 1, "1-wide passage kind");
  // Full run on the natural commit flow (no target override): violet
  // approach on the water, shore hop onto the bank, then the red rail
  // through the gap.
  let hopped = false, railed = false, maxX = 0;
  for (let t = 0; t < 1500; t++) {
    tickFarmMob(mob, DT, (m) => m.target, mob.rand);
    if (mob.hop) hopped = true;
    if (mob.lane && mob.followLine?.touch !== true) railed = true;
    maxX = Math.max(maxX, mob.pos.x);
    if (mob.pos.x > 12) break;
  }
  assert.ok(hopped, "bank entry hops out of the water");
  assert.ok(maxX > 10, `bank entry threads through (maxX=${maxX.toFixed(2)})`);
  assert.ok(railed, "bank entry rides the red rail inside");
  assert.ok(Math.abs(mob.pos.y - 2) < 0.2, `bank entry lands on the bank (y=${mob.pos.y.toFixed(2)})`);
}
console.log("PASS trans-bank-mouth");

// --- parade past a bank mouth: violet turns and jumps in -------------------
// The mob parades north along the pool with the bank mouth east of its
// line: the violet commit must dock head-on and hop in instead of sliding
// past (like a normal 1-wide turn-in, with a jump on top).
{
  buildBankMouth1();
  const feet = floatTargetY(SURFACE, PIG_H);
  const mob = makeMob("pig", 4.0, feet, 4.5, 0, { rand: () => 0 });
  mob.target = { x: 4.0, z: 12.5 };
  mob.wanderT = 1e9;
  mob.roam = { mode: "commit", heading: 0, target: mob.target, tgt: mob.target, t: 0, span: 99, runT: 0 };
  let drew = false, hopped = false, railed = false, maxX = 0, minD = Infinity;
  for (let t = 0; t < 1500; t++) {
    tickFarmMob(mob, DT, (m) => m.target, mob.rand);
    if (mob.roam?.entry) drew = true;
    if (mob.hop) hopped = true;
    if (mob.lane && mob.followLine?.touch !== true) railed = true;
    maxX = Math.max(maxX, mob.pos.x);
    minD = Math.min(minD, Math.hypot(6.5 - mob.pos.x, 6.5 - mob.pos.z));
    if (mob.pos.x > 12 || mob.pos.z > 12.5) break;
  }
  assert.ok(drew, "parade draws the bank mouth violet");
  assert.ok(minD < 0.6, `parade turns into the mouth (minD=${minD.toFixed(2)})`);
  assert.ok(hopped, "parade hops onto the bank");
  assert.ok(maxX > 10, `parade threads through (maxX=${maxX.toFixed(2)})`);
  assert.ok(railed, "parade rides the red rail inside");
}
console.log("PASS trans-bank-parade");

// --- bank door 2-wide at y+1: violet afloat, hop, orange crossing ----------
// Same layout with a 2-wide gap at z=6,7: the floating scan draws the
// crossing commit, the mob hops onto the bank and threads orange.
function buildBankMouth2() {
  resetWorld("over");
  setDimension("over");
  clearEntryClaims();
  for (let x = 0; x <= 14; x++) for (let z = 0; z <= 14; z++) setBlock(x, 0, z, STONE);
  for (let x = 0; x <= 14; x++) for (let z = 0; z <= 14; z++) {
    if (!(x >= 2 && x <= 5 && z >= 4 && z <= 9)) setBlock(x, 1, z, STONE);
  }
  for (let x = 2; x <= 5; x++) for (let z = 4; z <= 9; z++) setBlock(x, 1, z, WATER);
  for (let x = 6; x <= 10; x++) { setBlock(x, 1, 6, STONE); setBlock(x, 1, 7, STONE); }
  for (let z = 0; z <= 14; z++) {
    if (z === 6 || z === 7) continue;
    setBlock(6, 2, z, STONE);
  }
  for (const z of [5, 8]) {
    setBlock(6, 2, z, STONE);
    setBlock(7, 2, z, STONE);
    setBlock(8, 2, z, STONE);
  }
}

{
  buildBankMouth2();
  const feet = floatTargetY(SURFACE, PIG_H);
  const mob = makeMob("pig", 3.5, feet, 6.5, Math.PI / 2, { rand: () => 0 });
  const blind = findEntries(mob.pos.x, mob.pos.z, makeCellFree(mob, true, true), makeCellSolidTall(mob));
  assert.ok(blind.some((e) => e.kind === "two"), "bank door detected afloat");
  mob.entryScanT = 0;
  entryTick(mob, DT, () => 0, { supported: true, floating: true });
  assert.equal(mob.roam?.entry, true, "2-wide violet commit latched afloat");
  assert.equal(mob.roam?.passageKind, 2, "crossing passage kind");
  // No target override: arrival at the slot opens the crossing, which
  // strides east on its own.
  let hopped = false, crossed = false, maxX = 0;
  for (let t = 0; t < 1500; t++) {
    tickFarmMob(mob, DT, (m) => m.target, mob.rand);
    if (mob.hop) hopped = true;
    if (mob.passage || mob.inPassage) crossed = true;
    maxX = Math.max(maxX, mob.pos.x);
    if (mob.pos.x > 12) break;
  }
  assert.ok(hopped, "bank door hops out of the water");
  assert.ok(crossed, "bank door opens the orange crossing");
  assert.ok(maxX > 8, `bank door threads east past the mouth (maxX=${maxX.toFixed(2)})`);
}
console.log("PASS trans-bank-door");

// --- parade past a bank door: violet turns and jumps in --------------------
// Same 2-wide layout, parading north along the pool: the violet commit
// docks head-on and hops in instead of sliding past.
{
  buildBankMouth2();
  const feet = floatTargetY(SURFACE, PIG_H);
  const mob = makeMob("pig", 4.0, feet, 4.5, 0, { rand: () => 0 });
  mob.target = { x: 4.0, z: 12.5 };
  mob.wanderT = 1e9;
  mob.roam = { mode: "commit", heading: 0, target: mob.target, tgt: mob.target, t: 0, span: 99, runT: 0 };
  let drew = false, hopped = false, crossed = false, maxX = 0, minD = Infinity;
  for (let t = 0; t < 1500; t++) {
    tickFarmMob(mob, DT, (m) => m.target, mob.rand);
    if (mob.roam?.entry) drew = true;
    if (mob.hop) hopped = true;
    if (mob.passage || mob.inPassage) crossed = true;
    maxX = Math.max(maxX, mob.pos.x);
    minD = Math.min(minD, Math.hypot(6.5 - mob.pos.x, 7.0 - mob.pos.z));
    if (mob.pos.x > 12 || mob.pos.z > 12.5) break;
  }
  assert.ok(drew, "parade draws the bank door violet");
  assert.ok(minD < 0.6, `parade turns into the door (minD=${minD.toFixed(2)})`);
  assert.ok(hopped, "parade hops onto the bank");
  assert.ok(maxX > 8, `parade threads through (maxX=${maxX.toFixed(2)})`);
  assert.ok(crossed, "parade opens the orange crossing");
}
console.log("PASS trans-bank-door-parade");

// --- flanking graze never enters: dry rider parades the bank ---------------
// West of the pool, walking north parallel to the water (lottery-prone,
// latch-prone latch): the flank latch or the deflection owns the graze, the
// nose never turns in — the bank is paraded, never entered.
{
  buildPool();
  const mob = makeMob("pig", 3.55, 2, 4.5, 0, { rand: () => 0.0, trng: scripted([0.1], 0.1) });
  pinCommit(mob, 0, { x: 3.55, z: 11.5 });
  let sawWet = false;
  for (let t = 0; t < 200; t++) {
    tickFarmMob(mob, DT, (m) => m.target, mob.rand);
    if (liquidSurface(mob.pos.x, mob.pos.y, mob.pos.z, mob.hw, mob.h) != null) sawWet = true;
  }
  assert.ok(!sawWet, "graze stays dry");
  assert.ok(mob.pos.z > 6.0, `graze walks the bank north (z=${mob.pos.z.toFixed(2)})`);
}
console.log("PASS trans-graze-dry");

// --- flanking graze never exits: floating rider holds the water ------------
{
  buildPool();
  const feet = floatTargetY(SURFACE, PIG_H);
  const mob = makeMob("pig", 4.6, feet, 4.8, 0, { rand: () => 0.0, trng: scripted([0.1], 0.1) });
  pinCommit(mob, 0, { x: 4.6, z: 11.5 });
  let sawHop = false, sawDry = false;
  for (let t = 0; t < 80; t++) {
    tickFarmMob(mob, DT, (m) => m.target, mob.rand);
    if (mob.hop) sawHop = true;
    if (liquidSurface(mob.pos.x, mob.pos.y, mob.pos.z, mob.hw, mob.h) == null) sawDry = true;
  }
  assert.ok(!sawHop, "floating graze never hops out");
  assert.ok(!sawDry, "floating graze stays wet");
}
console.log("PASS trans-graze-afloat");

console.log("transitions.test.mjs: ALL PASS");
