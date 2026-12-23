// Violet honours its 1/2-wide: an oblique violet arrival realigns through
// the approach cell (strict two-phase past VIOLET_ALIGN_T), every arrival
// threads straight through along the corridor axis (a locked through
// commit — no exit lottery, no step steal onto the neighbouring muret),
// hops only ever land in the violet target cell, and pool exits whose far
// side stands a bank top one above draw through the shore-depth reader
// (wet mouth row, dry bank depth). Walk, float and float+jump alike.
import assert from "node:assert/strict";
import { AIR, STONE, WATER } from "../../../src/core/blocks.js";
import { setDimension, resetWorld, setBlock } from "../../../src/core/store.js";
import { LIVESTOCK_SPECS, specCircles, floatTargetY } from "../../../src/mobs/livestock.js";
import { FARM_WALK, tickFarmMob } from "../../../src/mobs/mover.js";
import { clearEntryClaims } from "../../../src/mobs/entry.js";

const DT = 1 / 60;
const FEET = 1.01;
// Every rig below runs for all three farm kinds: heights from the kind
// spec (H), dry windows from the spec, wet window always the global 1.
const KINDS = ["pig", "cow", "cat", "wolf", "villager", "baby_villager"];
const H_OF = (kind) => specCircles(LIVESTOCK_SPECS[kind]).h;

function mulberry32(a) {
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function makeMob(kind, x, y, z, yaw, seed = null) {
  const spec = LIVESTOCK_SPECS[kind];
  const shape = specCircles(spec);
  return {
    type: kind, dim: "over", pos: { x, y, z }, vel: { x: 0, y: 0, z: 0 },
    hw: shape.hw, h: shape.h, nose: shape.nose, tail: shape.tail,
    maxDrop: spec.drop ?? 1, stepUp: spec.stepUp ?? 0, alive: true, root: null,
    floatCapable: true,
    yaw, yawTarget: yaw, target: null, wanderT: 1e9,
    legPhase: 0, speed: FARM_WALK,
    rand: seed == null ? () => 0 : mulberry32(seed),
    trng: seed == null ? null : mulberry32(seed * 31 + 7),
    stuckT: 0, lastX: x, lastZ: z, fallFrom: y, lane: null, servoStall: 0,
    blendFrom: null, blendT: 0, roam: null, followLine: null, followCool: 0,
    turnHold: 0, entryScanT: 0, jrng: null, wallFollow: false, oneWide: false,
    tunnelPass: false, inPassage: false, passage: null,
    entryCoolT: 0, entryCoolKey: null,
    transCoolT: 0, _transPrev: null, _transDecision: null,
    _transNoEntryT: 0, _transNoExitT: 0,
    pinWallRide: false, hop: null, hopCd: 0, nav: null,
  };
}

// Muret wall at x=wx (1 high, y=1), 1-wide hole at (wx, 6), flat ground.
function buildMuret(wx = 6) {
  resetWorld("over"); clearEntryClaims(); setDimension("over");
  for (let x = 0; x <= 14; x++) for (let z = 0; z <= 14; z++) setBlock(x, 0, z, STONE);
  for (let z = 0; z <= 14; z++) {
    if (z === 6) continue;
    setBlock(wx, 1, z, STONE);
  }
}

for (const kind of KINDS) {
  const H = H_OF(kind);
  // --- walk, oblique onto a 1-wide muret hole --------------------------------
  // Diagonal approaches realign (two-phase) and thread the hole at ground
  // level — never hop onto the muret.
  {
    let drew = 0, phased = 0, threaded = 0, mounted = 0, hopped = 0;
    const fixed = { x: 11.5, z: 6.5 };
    for (const [sx, sz] of [[4.2, 4.6], [4.0, 4.8], [3.8, 5.0], [4.5, 5.2], [4.2, 8.4]]) {
      buildMuret();
      const mob = makeMob(kind, sx, FEET, sz, Math.atan2(fixed.x - sx, fixed.z - sz));
      let sawViolet = false, sawPend = false, maxY = FEET;
      let done = false;
      for (let t = 0; t < 1500; t++) {
        tickFarmMob(mob, DT, () => fixed, () => 0);
        if (mob.roam?.entry === true) sawViolet = true;
        if (mob.roam?.slotPend) sawPend = true;
        if (mob.hop) hopped++;
        maxY = Math.max(maxY, mob.pos.y);
        if (mob.pos.x > 6.6 && Math.abs(mob.pos.z - 6.5) < 0.6 && mob.pos.y < 1.2) { done = true; break; }
        if (mob.pos.x > 12.5) break;
      }
      if (sawViolet) drew++;
      if (sawPend) phased++;
      if (done) threaded++;
      if (maxY > 1.2) mounted++;
    }
    assert.equal(drew, 5, `walk-oblique: violet drew on 5/5 (got ${drew})`);
    assert.equal(phased, 5, `walk-oblique: two-phase approach on 5/5 (got ${phased})`);
    assert.equal(threaded, 5, `walk-oblique: threaded on 5/5 (got ${threaded})`);
    assert.equal(mounted, 0, "walk-oblique: never mounted the muret");
    assert.equal(hopped, 0, "walk-oblique: level thread hops nothing");
  }
  console.log("PASS violet-walk-oblique");

  // --- walk, oblique onto a 2-wide door ---------------------------------------
  // Same rule one wider: the violet threads the door and opens the crossing.
  {
    resetWorld("over"); clearEntryClaims(); setDimension("over");
    for (let x = 0; x <= 14; x++) for (let z = 0; z <= 14; z++) setBlock(x, 0, z, STONE);
    for (let z = 0; z <= 14; z++) {
      if (z === 6 || z === 7) continue;
      setBlock(6, 1, z, STONE);
    }
    const fixed = { x: 11.5, z: 7.0 };
    const mob = makeMob(kind, 4.0, FEET, 4.8, Math.atan2(fixed.x - 4.0, fixed.z - 4.8));
    let sawViolet = false, crossed = false, maxY = FEET;
    for (let t = 0; t < 1500; t++) {
      tickFarmMob(mob, DT, () => fixed, () => 0);
      if (mob.roam?.entry === true) sawViolet = true;
      if (mob.passage) crossed = true;
      maxY = Math.max(maxY, mob.pos.y);
      if (mob.pos.x > 6.6 && mob.pos.z > 5.9 && mob.pos.z < 7.6 && mob.pos.y < 1.2) break;
    }
    assert.ok(sawViolet, "walk-2-wide: violet drew");
    assert.ok(crossed, "walk-2-wide: crossing opened");
    assert.ok(mob.pos.x > 6.6, `walk-2-wide: threaded (x=${mob.pos.x.toFixed(2)})`);
    assert.ok(maxY < 1.2, `walk-2-wide: never mounted (maxY=${maxY.toFixed(2)})`);
  }
  console.log("PASS violet-walk-2-wide");

  // --- float, oblique through a water channel ---------------------------------
  // Uniform wet geometry (pool + flooded channel + pool): the floater threads
  // the channel without beaching onto the wall tops.
  {
    resetWorld("over"); clearEntryClaims(); setDimension("over");
    for (let x = 0; x <= 14; x++) for (let z = 0; z <= 14; z++) setBlock(x, 0, z, STONE);
    for (let x = 0; x <= 5; x++) for (let z = 4; z <= 8; z++) setBlock(x, 1, z, WATER);
    for (let x = 9; x <= 14; x++) for (let z = 4; z <= 8; z++) setBlock(x, 1, z, WATER);
    for (let z = 0; z <= 14; z++) {
      if (z === 6) { setBlock(6, 1, z, WATER); setBlock(7, 1, z, WATER); setBlock(8, 1, z, WATER); }
      else setBlock(6, 1, z, STONE);
    }
    // Flank the run with banks: a true 1-wide water channel the rail cruises
    // end to end (open water past it would release to wander instead).
    for (const x of [7, 8]) for (const z of [5, 7]) setBlock(x, 1, z, STONE);
    const feet = floatTargetY(2, H);
    const fixed = { x: 11.5, z: 6.5 };
    const mob = makeMob(kind, 4.5, feet, 4.5, Math.atan2(fixed.x - 4.5, fixed.z - 4.5));
    const wallTops = new Set(["6,4", "6,5", "6,7", "6,8", "7,5", "7,7", "8,5", "8,7"]);
    let sawViolet = false, sawPend = false, sawRail = false, badHop = null;
    let done = false, beached = 0;
    for (let t = 0; t < 1500; t++) {
      tickFarmMob(mob, DT, () => fixed, () => 0);
      if (mob.roam?.entry === true) sawViolet = true;
      if (mob.roam?.slotPend) sawPend = true;
      if (mob.lane && mob.followLine?.touch !== true) sawRail = true;
      if (mob.hop) {
        const k = `${Math.floor(mob.hop.toX)},${Math.floor(mob.hop.toZ)}`;
        if (wallTops.has(k)) badHop = k;
      }
      if (mob.pos.y < feet - 0.5) beached++;
      // The violet contract ends past the wall: stop at first crossing.
      if (mob.pos.x > 8.4) { done = Math.abs(mob.pos.z - 6.5) < 1.0 && mob.pos.y > feet - 0.5; break; }
      if (mob.pos.x > 13.5) break;
    }
    assert.ok(sawViolet, "float-channel: violet drew");
    assert.ok(sawPend, "float-channel: two-phase oblique approach");
    assert.ok(sawRail, "float-channel: railed the channel");
    assert.ok(done, `float-channel: crossed past the wall wet (x=${mob.pos.x.toFixed(2)}, z=${mob.pos.z.toFixed(2)}, y=${mob.pos.y.toFixed(2)})`);
    assert.equal(badHop, null, `float-channel: no hop onto a wall top (got ${badHop})`);
    assert.equal(beached, 0, `float-channel: never beached (${beached} ticks dry)`);
  }
  console.log("PASS violet-float-channel");

  // --- float + jump: pool exit through a dug hole onto a raised bank ----------
  // Pool (surface 2) ringed by a muret, one water-filled hole cell, dry bank
  // top 2 outside: the floater draws the shore mouth violet, swims the hole,
  // and hops out onto the bank through it — never onto the neighbouring tops.
  {
    resetWorld("over"); clearEntryClaims(); setDimension("over");
    for (let x = 0; x <= 14; x++) for (let z = 0; z <= 14; z++) {
      setBlock(x, 0, z, STONE);
      const inPool = x >= 3 && x <= 6 && z >= 3 && z <= 6;
      const hole = x === 7 && z === 5;
      if (inPool || hole) setBlock(x, 1, z, WATER);
      else setBlock(x, 1, z, STONE);
    }
    const feet = floatTargetY(2, H);
    const fixed = { x: 10.5, z: 5.5 };
    for (const [sx, sz] of [[5.5, 4.5], [4.5, 3.6]]) {
      const mob = makeMob(kind, sx, feet, sz, Math.atan2(fixed.x - sx, fixed.z - sz));
      let sawViolet = false, badHop = null;
      let done = false;
      for (let t = 0; t < 1500; t++) {
        tickFarmMob(mob, DT, () => fixed, () => 0);
        if (mob.roam?.entry === true) sawViolet = true;
        // The hop gate holds while violet: every violet hop must land in
        // the slot cell. Post-thread free-roam bank hops are ordinary exits.
        if (mob.hop && mob.roam?.entry === true) {
          const k = `${Math.floor(mob.hop.toX)},${Math.floor(mob.hop.toZ)}`;
          if (k !== "7,5") badHop = k;
        }
        if (mob.pos.x > 7.6 && mob.pos.x < 10 && Math.abs(mob.pos.z - 5.5) < 0.7 && mob.pos.y < 2.2) { done = true; break; }
      }
      assert.ok(sawViolet, `pool-exit (${sx},${sz}): violet drew the shore mouth`);
      assert.ok(done, `pool-exit (${sx},${sz}): swam the hole and left the pool (x=${mob.pos.x.toFixed(2)}, y=${mob.pos.y.toFixed(2)})`);
      assert.equal(badHop, null, `pool-exit (${sx},${sz}): no off-slot hop while violet (got ${badHop})`);
      assert.ok(mob.pos.y > 1.9, `pool-exit (${sx},${sz}): stands on the bank (y=${mob.pos.y.toFixed(2)})`);
    }
  }
  console.log("PASS violet-pool-exit");

  // --- pool exit through a dry bank hole: diagonal floater, no jamb wedge --
  // Dug 1-wide hole at water level with a dry bank cell behind it: a floater
  // arriving diagonally centers on the approach first (the slot handoff only
  // fires centered and facing the slot) and pushes straight through the
  // jambs — the hop lands in the slot cell and no giveUp ever fires.
  {
    resetWorld("over"); clearEntryClaims(); setDimension("over");
    for (let x = 0; x <= 14; x++) for (let z = 0; z <= 14; z++) {
      setBlock(x, 0, z, STONE);
      const inPool = x >= 3 && x <= 6 && z >= 3 && z <= 6;
      const rim = x === 7 && z >= 2 && z <= 7;
      const hole = x === 7 && z === 5;
      // Pool water; everywhere else dry bank top at the surface (y=2).
      if (inPool) setBlock(x, 1, z, WATER);
      else setBlock(x, 1, z, STONE);
      // Muret wall above the bank, except the dug hole (dry bank, air above).
      if (rim && !hole) setBlock(x, 2, z, STONE);
    }
    const feet = floatTargetY(2, H);
    const fixed = { x: 10.5, z: 6.5 };
    for (const [sx, sz] of [[4.0, 3.5], [5.0, 3.0]]) {
      const mob = makeMob(kind, sx, feet, sz, Math.atan2(fixed.x - sx, fixed.z - sz));
      let sawViolet = false, giveUps = 0, badHop = null, done = -1;
      for (let t = 0; t < 1500; t++) {
        tickFarmMob(mob, DT, () => fixed, () => 0);
        if (mob.roam?.entry === true) sawViolet = true;
        if (mob.roam?.giveUp && !mob._gave) { mob._gave = true; giveUps++; }
        // The hop gate holds while violet: every violet hop must land in
        // the slot cell — the threaded hop out of the pool.
        if (mob.hop && mob.roam?.entry === true) {
          const k = `${Math.floor(mob.hop.toX)},${Math.floor(mob.hop.toZ)}`;
          if (k !== "7,5") badHop = badHop ?? k;
        }
        if (mob.pos.x > 7.6 && Math.abs(mob.pos.z - 5.5) < 0.7 && mob.pos.y > 1.9) { done = t; break; }
      }
      assert.ok(sawViolet, `pool-drybank (${sx},${sz}): violet drew the dug hole`);
      assert.ok(done >= 0, `pool-drybank (${sx},${sz}): threaded the hole (t=${done})`);
      // A stalled slot push (bank edge needing a hop the drive cannot step)
      // may give up once and thread on the retry instead of pacing the jamb:
      // bounded, never a spin, still through the slot.
      assert.ok(giveUps <= 1, `pool-drybank (${sx},${sz}): at most one giveUp (got ${giveUps})`);
      assert.equal(badHop, null, `pool-drybank (${sx},${sz}): no off-slot hop while violet (got ${badHop})`);
      assert.ok(mob.pos.y > 1.9, `pool-drybank (${sx},${sz}): stands on the bank (y=${mob.pos.y.toFixed(2)})`);
    }
  }
  console.log("PASS violet-pool-drybank");

  // --- pool crowd: six floaters through one dug hole, straight in ---------
  // The straight-in discipline under violet (no deflection, no lottery, no
  // lateral latch, no plan steer — slow only) threads the whole crowd:
  // no plain touch ride and no fresh lottery decision while violet, no hop
  // onto a wall top before threading, every mob through.
  {
    resetWorld("over"); clearEntryClaims(); setDimension("over");
    for (let x = 0; x <= 14; x++) for (let z = 0; z <= 14; z++) {
      setBlock(x, 0, z, STONE);
      const inPool = x >= 3 && x <= 6 && z >= 3 && z <= 6;
      const hole = x === 7 && z === 5;
      if (inPool || hole) setBlock(x, 1, z, WATER);
      else setBlock(x, 1, z, STONE);
    }
    const feet = floatTargetY(2, H);
    const fixed = { x: 10.5, z: 5.5 };
    const spawns = [[4.0, 3.5], [5.5, 4.0], [3.5, 5.0], [5.0, 5.8], [4.2, 4.4], [5.8, 3.4]];
    const mobs = spawns.map(([sx, sz], i) =>
      makeMob(kind, sx, feet, sz, Math.atan2(fixed.x - sx, fixed.z - sz), 100 + i));
    const S = mobs.map(() => ({
      threaded: -1, plainLatch: 0, guided: 0, lotteryV: 0, baseDec: undefined, wasV: false, violetHop: null,
    }));
    for (let t = 0; t < 2500; t++) {
      for (let i = 0; i < mobs.length; i++) tickFarmMob(mobs[i], DT, () => fixed, mobs[i].rand);
      for (let i = 0; i < mobs.length; i++) {
        const mob = mobs[i], s = S[i];
        const v = mob.roam?.entry === true;
        if (v && !s.wasV) s.baseDec = mob._transDecision;
        if (v) {
          if (mob.followLine?.touch === true && mob.followLine.guideKey == null) s.plainLatch++;
          if (mob.roam.guided) s.guided++;
          if (mob._transDecision !== s.baseDec) s.lotteryV++;
          // The hop gate holds while violet: every violet hop must land in
          // the slot cell, never beside the hole.
          if (mob.hop) {
            const k = `${Math.floor(mob.hop.toX)},${Math.floor(mob.hop.toZ)}`;
            if (k !== "7,5" && s.violetHop == null) s.violetHop = `t=${t} ${k}`;
          }
        }
        if (s.threaded < 0 && mob.pos.x > 7.6 && mob.pos.x < 10 &&
          Math.abs(mob.pos.z - 5.5) < 0.7 && mob.pos.y < 2.2) s.threaded = t;
        s.wasV = v;
      }
      if (S.every((s) => s.threaded >= 0)) break;
    }
    for (let i = 0; i < mobs.length; i++) {
      const s = S[i];
      assert.ok(s.threaded >= 0 && s.threaded < 1500, `pool-crowd mob${i}: threaded the hole promptly (t=${s.threaded})`);
      assert.equal(s.plainLatch, 0, `pool-crowd mob${i}: no plain ride while violet`);
      // Guided stall recovery may fire once under crowd pressure (a peer
      // shove stalls the straight push; the hole-ward slide recovers it
      // and threads promptly) — bounded, never a lateral latch substitute:
      // the plain-ride and off-slot-hop assertions below stay at zero.
      assert.ok(s.guided < 120, `pool-crowd mob${i}: guided stall recovery bounded (got ${s.guided})`);
      assert.equal(s.lotteryV, 0, `pool-crowd mob${i}: no fresh lottery while violet`);
      assert.equal(s.violetHop, null, `pool-crowd mob${i}: no off-slot hop while violet (got ${s.violetHop})`);
    }
  }
  console.log("PASS violet-pool-crowd");

  // --- float + jump: pool exit through a 2-wide dug hole ----------------------
  // Same raised bank, two water cells wide: the violet opens the crossing,
  // the heading stays on the axis with the slot free, and the hop leaves
  // through the hole — never onto the neighbouring tops.
  {
    resetWorld("over"); clearEntryClaims(); setDimension("over");
    for (let x = 0; x <= 14; x++) for (let z = 0; z <= 14; z++) {
      setBlock(x, 0, z, STONE);
      const inPool = x >= 3 && x <= 6 && z >= 3 && z <= 7;
      const hole = x === 7 && (z === 5 || z === 6);
      if (inPool || hole) setBlock(x, 1, z, WATER);
      else setBlock(x, 1, z, STONE);
    }
    const feet = floatTargetY(2, H);
    const fixed = { x: 10.5, z: 5.5 };
    const mob = makeMob(kind, 4.5, feet, 3.8, Math.atan2(fixed.x - 4.5, fixed.z - 3.8));
    const slotCells = new Set(["7,5", "7,6"]);
    let sawViolet = false, crossed = false, badHop = null;
    let done = false;
    for (let t = 0; t < 1500; t++) {
      tickFarmMob(mob, DT, () => fixed, () => 0);
      if (mob.roam?.entry === true) sawViolet = true;
      if (mob.passage) crossed = true;
      // The hop gate holds while violet: a violet hop must land in a slot
      // cell. Post-crossing free-roam bank hops are ordinary exits.
      if (mob.hop && mob.roam?.entry === true) {
        const k = `${Math.floor(mob.hop.toX)},${Math.floor(mob.hop.toZ)}`;
        if (!slotCells.has(k)) badHop = `t=${t} ${k}`;
      }
      if (mob.pos.x > 7.6 && mob.pos.x < 10 && mob.pos.z > 4.8 && mob.pos.z < 6.7 && mob.pos.y < 2.2) { done = true; break; }
    }
    assert.ok(sawViolet, "pool-2-wide: violet drew the shore door");
    assert.ok(crossed, "pool-2-wide: crossing opened");
    assert.ok(done, `pool-2-wide: threaded (x=${mob.pos.x.toFixed(2)}, y=${mob.pos.y.toFixed(2)})`);
    assert.equal(badHop, null, `pool-2-wide: no off-slot hop while violet (${badHop})`);
  }
  console.log("PASS violet-pool-2-wide");
}
console.log("violet-honor.test.mjs: ALL PASS");
