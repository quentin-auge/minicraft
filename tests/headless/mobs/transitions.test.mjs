// Deterministic air <-> water <-> liquid transitions (transitions.js
// deleted): reachable surface-level water is entered, a validated low
// shore is hopped out of, high walls are rounded along their bearing,
// tall columns/lids belong to liquidcolumn.js, and flooded 1-wide
// tunnels / 2-wide doors are detected by the unified liquid-blind
// entry scan. No draws, no vetoes: geometry decides.
import assert from "node:assert/strict";
import { AIR, STONE, WATER } from "../../../src/core/blocks.js";
import { setDimension, resetWorld, setBlock, getBlock } from "../../../src/core/store.js";
import { LIVESTOCK_SPECS, specCircles, floatTargetY } from "../../../src/mobs/livestock.js";
import { FARM_WALK, tickFarmMob, aabbIntersectsSolid } from "../../../src/mobs/mover.js";
import { liquidSurface, makeStepOk, resolveSupport } from "../../../src/mobs/step.js";
import { findEntries } from "../../../src/mobs/corridor.js";
import { makeCellFree, makeCellSolid, makeCellSolidTall } from "../../../src/mobs/step.js";
import { entryTick } from "../../../src/mobs/entry.js";
import { clearEntryClaims } from "../../../src/mobs/entry.js";

const DT = 1 / 60;
const SURFACE = 2;
// Every rig below runs for all three farm kinds: heights from the kind
// spec (H), dry windows from the spec, wet window always the global 1.
const KINDS = ["pig", "cow", "cat", "wolf", "villager", "baby_villager"];
const H_OF = (kind) => specCircles(LIVESTOCK_SPECS[kind]).h;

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
    stuckT: 0, lastX: x, lastZ: z, fallFrom: y, lane: null, servoStall: 0,
    blendFrom: null, blendT: 0, roam: null, followLine: null, followCool: 0,
    turnHold: 0, entryScanT: 0, jrng: null, wallFollow: false,
    oneWide: false, tunnelPass: false, inPassage: false, passage: null,
    entryCoolT: 0, entryCoolKey: null,
    pinWallRide: false,
  };
}

function floatMob(kind) {
  return makeMob(kind, 0, floatTargetY(SURFACE, H_OF(kind)), 0, 0);
}

for (const kind of KINDS) {
  const H = H_OF(kind);
  // --- deterministic entry probe -------------------------------------------
  // A dry float-capable mob steps onto surface-level water (buoyancy is
  // support) in both directions along the bank — no draw gates it.
  {
    resetWorld("over"); setDimension("over");
    for (let x = 0; x <= 12; x++) for (let z = 0; z <= 12; z++) setBlock(x, 0, z, STONE);
    for (let x = 0; x <= 12; x++) for (let z = 0; z <= 12; z++) setBlock(x, 1, z, x >= 4 && x <= 8 && z >= 4 && z <= 8 ? WATER : STONE);
    const mob = makeMob(kind, 3.4, 2, 6.5, Math.PI / 2);
    const step = makeStepOk(mob, true, false, mob.nose.along, Math.PI / 2);
    assert.ok(step(4.3, 6.5), "deterministic: surface-level water ahead is enterable");
    const back = makeStepOk(mob, true, false, mob.nose.along, -Math.PI / 2);
    assert.ok(back(3.0, 6.5), "deterministic: stepping back off the bank walks");
    const dry = resolveSupport(mob);
    assert.ok(dry.supported && !dry.floating && dry.surface == null, "resolveSupport: dry stance is supported, not floating");
    const wet = resolveSupport(makeMob(kind, 6.5, floatTargetY(SURFACE, H), 6.5, 0));
    assert.ok(wet.floating && wet.supported && wet.floatDrive, "resolveSupport: a body in the pool floats and is supported");
  }
  console.log("PASS trans-deterministic");

  // --- pool fixture: deterministic crossing -----------------------------------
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
    const feet = floatTargetY(SURFACE, H);
    const mob = makeMob(kind, 2.5, 2, 6.5, Math.PI / 2, { rand: () => 0.5 });
    pinCommit(mob, Math.PI / 2, { x: 11.5, z: 6.5 });
    let done = false, hops = 0, wasHop = false;
    for (let t = 0; t < 1500; t++) {
      tickFarmMob(mob, DT, (m) => m.target, mob.rand);
      if (mob.hop && !wasHop) hops++;
      wasHop = mob.hop != null;
      if (mob.pos.x > 10.5) { done = true; break; }
    }
    assert.ok(done, `deterministic crossing (x=${mob.pos.x.toFixed(2)})`);
    assert.ok(hops >= 1, `deterministic shore hop fires (got ${hops})`);
  }
  console.log("PASS trans-cross");

  // --- deterministic entry: reachable water is entered ------------------------
  {
    buildPool();
    const mob = makeMob(kind, 2.5, 2, 6.5, Math.PI / 2, { rand: () => 0.5 });
    pinCommit(mob, Math.PI / 2, { x: 11.5, z: 6.5 });
    let sawWet = false;
    // Tick budget matches the crossing rig above (taller kinds exit slower).
    for (let t = 0; t < 1500; t++) {
      tickFarmMob(mob, DT, (m) => m.target, mob.rand);
      if (liquidSurface(mob.pos.x, mob.pos.y, mob.pos.z, mob.hw, mob.h) != null) sawWet = true;
      if (mob.pos.x > 10.5) break;
    }
    assert.ok(sawWet, "deterministic: the mob enters reachable water");
    assert.ok(mob.pos.x > 10.5, `deterministic: and crosses (x=${mob.pos.x.toFixed(2)})`);
  }
  console.log("PASS trans-enter");

  // --- floating exit: the low shore is hopped deterministically --------------
  {
    buildPool();
    const feet = floatTargetY(SURFACE, H);
    const mob = makeMob(kind, 7.5, feet, 6.5, Math.PI / 2, { rand: () => 0.5 });
    pinCommit(mob, Math.PI / 2, { x: 11.5, z: 6.5 });
    let sawHop = false, done = false;
    for (let t = 0; t < 1500; t++) {
      tickFarmMob(mob, DT, (m) => m.target, mob.rand);
      if (mob.hop) sawHop = true;
      if (mob.pos.x > 10.5) { done = true; break; }
    }
    assert.ok(sawHop, "deterministic: the shore hop fires");
    assert.ok(done, `deterministic: the swimmer crosses out (x=${mob.pos.x.toFixed(2)})`);
  }
  console.log("PASS trans-afloat-exit");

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
    const feet = floatTargetY(DEEP_SURFACE, H);
    const mob = makeMob(kind, 6.5, 1.001, 6.5, Math.PI / 2, { rand: () => 0.5 });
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

  function tunnelMob(kd, x, y) {
    return makeMob(kd, x, y, 6.5, Math.PI / 2, { rand: () => 0 });
  }

  {
    buildWaterTunnel();
    const mob = tunnelMob(kind, 4.5, 3);
    // Liquid-blind reads: the flooded mouth detects like a dry one.
    const wet = findEntries(mob.pos.x, mob.pos.z, makeCellFree(mob, true), makeCellSolid(mob));
    assert.ok(wet.length > 0, "water tunnel mouth detected");
    const one = wet.find((e) => e.kind === "one");
    assert.ok(one, "1-wide flooded mouth listed");
    assert.ok(one.dist <= 3.0 + 1e-9, `mouth in range (d=${one.dist.toFixed(2)})`);
    // The dry scan refuses the 2-drop (drop 1 kinds): only the blind scan
    // lists it. The cat's dry drop 5 admits the 2-drop, so its dry scan
    // lists the mouth too — expected outcome derived from spec.drop.
    {
      const dryScan = findEntries(mob.pos.x, mob.pos.z, makeCellFree(mob), makeCellSolid(mob));
      if ((mob.maxDrop ?? 1) >= 2) assert.ok(dryScan.length > 0, "dry scan admits the 2-drop at drop>=2 (cat)");
      else assert.equal(dryScan.length, 0, "dry scan misses the deep mouth");
    }
    // Violet draw on dry approach.
    mob.entryScanT = 0;
    assert.ok(entryTick(mob, DT, () => 0, { supported: true, floating: false }), "water mouth draws");
    assert.equal(mob.roam?.entry, true, "violet commit latched");
    assert.equal(mob.roam?.passageKind, 1, "1-wide passage kind");
    assert.ok(mob.target, "commit aims at the mouth");
    // A floating mob scans too (unified machinery, liquid-blind).
    clearEntryClaims();
    const wet2 = tunnelMob(kind, 4.5, 3);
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
    const mob = tunnelMob(kind, 4.5, 3);
    const wet = findEntries(mob.pos.x, mob.pos.z, makeCellFree(mob, true), makeCellSolid(mob));
    const two = wet.find((e) => e.kind === "two");
    assert.ok(two, "2-wide flooded door listed");
    {
      const dryScan = findEntries(mob.pos.x, mob.pos.z, makeCellFree(mob), makeCellSolid(mob));
      if ((mob.maxDrop ?? 1) >= 2) assert.ok(dryScan.length > 0, "dry scan admits the 2-drop at drop>=2 (cat)");
      else assert.equal(dryScan.length, 0, "dry scan misses the deep door");
    }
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
    const mob = tunnelMob(kind, 4.5, 3);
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
    const mob = makeMob(kind, 4.5, 2, 6.5, Math.PI / 2, { rand: () => 0 });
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
    const feet = floatTargetY(SURFACE, H);
    const mob = makeMob(kind, 3.5, feet, 6.5, Math.PI / 2, { rand: () => 0 });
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
    const feet = floatTargetY(SURFACE, H);
    const mob = makeMob(kind, 4.0, feet, 4.5, 0, { rand: () => 0 });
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
    const feet = floatTargetY(SURFACE, H);
    const mob = makeMob(kind, 3.5, feet, 6.5, Math.PI / 2, { rand: () => 0 });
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
    const feet = floatTargetY(SURFACE, H);
    const mob = makeMob(kind, 4.0, feet, 4.5, 0, { rand: () => 0 });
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
    const mob = makeMob(kind, 3.55, 2, 4.5, 0, { rand: () => 0.0 });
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
    const feet = floatTargetY(SURFACE, H);
    const mob = makeMob(kind, 4.6, feet, 4.8, 0, { rand: () => 0.0 });
    pinCommit(mob, 0, { x: 4.6, z: 11.5 });
    let sawHop = false, sawDry = false;
    // Window ends while the nose disc is still 0.5 m short of the
    // north bank face (z=9): a long snout reaches the legitimate
    // north shore exit sooner than pig/cow at the same speed.
    const noseReach = mob.nose.along + mob.nose.r;
    for (let t = 0; t < 200 && mob.pos.z < 9 - noseReach - 0.5; t++) {
      tickFarmMob(mob, DT, (m) => m.target, mob.rand);
      if (mob.hop) sawHop = true;
      if (liquidSurface(mob.pos.x, mob.pos.y, mob.pos.z, mob.hw, mob.h) == null) sawDry = true;
    }
    assert.ok(!sawHop, "floating graze never hops out");
    assert.ok(!sawDry, "floating graze stays wet");
  }
  console.log("PASS trans-graze-afloat");
}
console.log("transitions.test.mjs: ALL PASS");
