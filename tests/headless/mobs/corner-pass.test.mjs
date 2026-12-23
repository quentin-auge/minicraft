// Outer-corner diagonal pass: a nose-blocked diagonal past a wall tip
// threads the tip instead of deflecting along the wall or stair-stepping
// into the jamb. Gated hard: lane-less free strides only (rails and touch
// rides own their corners), never under violet/smooth/step/soak, never
// into a peer past the brush budget, never over unsupported void, never
// through a closed 1-wide.
import assert from "node:assert/strict";
import { AIR, STONE, WATER } from "../../../src/core/blocks.js";
import { setDimension, resetWorld, setBlock } from "../../../src/core/store.js";
import { LIVESTOCK_SPECS, specCircles, floatTargetY } from "../../../src/mobs/livestock.js";
import { FARM_WALK, tickFarmMob } from "../../../src/mobs/mover.js";
import { clearEntryClaims } from "../../../src/mobs/entry.js";
import { outerCornerPass, makeStepOk } from "../../../src/mobs/step.js";

const DT = 1 / 60;
// Every rig below runs for all three farm kinds: heights from the kind
// spec (H), dry windows from the spec, wet window always the global 1.
const KINDS = ["pig", "cow", "cat", "wolf", "villager", "baby_villager"];
const H_OF = (kind) => specCircles(LIVESTOCK_SPECS[kind]).h;

function makeMob(kind, x, y, z, yaw, rand = null) {
  const spec = LIVESTOCK_SPECS[kind];
  const shape = specCircles(spec);
  return {
    type: kind, dim: "over", pos: { x, y, z }, vel: { x: 0, y: 0, z: 0 },
    hw: shape.hw, h: shape.h, nose: shape.nose, tail: shape.tail,
    maxDrop: spec.drop ?? 1, stepUp: spec.stepUp ?? 0, alive: true, root: null,
    floatCapable: true, yaw, yawTarget: yaw, target: null, wanderT: 1e9,
    legPhase: 0, speed: FARM_WALK, rand: rand ?? (() => 0), trng: null,
    stuckT: 0, lastX: x, lastZ: z, fallFrom: y, lane: null, servoStall: 0,
    blendFrom: null, blendT: 0, roam: null, followLine: null, followCool: 1e9,
    turnHold: 0, entryScanT: 0, jrng: null, wallFollow: false, oneWide: false,
    tunnelPass: false, inPassage: false, passage: null,
    entryCoolT: 0, entryCoolKey: null,
    transCoolT: 0, _transPrev: null, _transDecision: null,
    _transNoEntryT: 0, _transNoExitT: 0,
    pinWallRide: false, hop: null, hopCd: 0, nav: null,
  };
}

for (const kind of KINDS) {
  const H = H_OF(kind);
  // 2-high wall ending in an outer tip at (wx, 6): the pass threads the tip
  // diagonally instead of parading along the face.
  function buildTip() {
    resetWorld("over"); clearEntryClaims(); setDimension("over");
    for (let x = 0; x <= 14; x++) for (let z = 0; z <= 14; z++) setBlock(x, 0, z, STONE);
    for (let z = 0; z <= 6; z++) { setBlock(6, 1, z, STONE); setBlock(6, 2, z, STONE); }
  }

  // --- predicate units: graze passes, everything else refuses ----------------
  {
    buildTip();
    // Grazing passes beside the tip (soft nose tolerates the kiss). Poses
    // per kind, derived from the wall face x=6 and each kind's nose
    // (along + r): the x-projection blocks only when the dest nose disc
    // reaches the face (sx + dx·dist + nose.along + nose.r >= 6). Pig/cow
    // (reach ~1.0/1.09) graze from x~4.9; the cat (reach 0.57, hw 0.16)
    // needs sx~5.3 with z high enough that the diagonal sweep clears the
    // tip cells (z>=6.2).
    const GRAZE_POSES = {
      pig: [[5.0, 5.5, 0.84], [4.9, 6.3, 0.93], [5.2, 5.9, 0.90]],
      cow: [[5.0, 5.5, 0.84], [4.95, 6.2, 0.93], [5.0, 5.8, 0.90]],
      cat: [[5.3, 6.4, 0.84], [5.35, 6.5, 0.93], [5.3, 6.45, 0.90]],
      // Wolf (reach 1.34): first passing x at the same z/yaw rows as pig.
      wolf: [[4.75, 5.5, 0.84], [4.65, 6.2, 0.93], [4.7, 5.9, 0.90]],
      // Villager (reach 0.65, hw 0.27): cat-like x rows, wider body.
      villager: [[5.2, 6.3, 0.93], [5.2, 6.4, 0.90], [5.2, 6.5, 0.93]],
      // Villager baby (reach 0.35, hw 0.16): closest approach of all.
      baby_villager: [[5.45, 6.3, 0.93], [5.45, 6.5, 0.93], [5.45, 6.7, 0.93]],
    };
    const grazes = GRAZE_POSES[kind];
    for (const [gx, gz, yaw] of grazes) {
      const mob = makeMob(kind, gx, 1.01, gz, yaw);
      const step = (mob.speed ?? 1) * DT;
      assert.equal(
        outerCornerPass(mob, yaw, true, false, step, null, 0), true,
        `graze (${gx},${gz}) threads`);
    }
    // Head-on into the wall face: frontal nose, both axes blocked.
    {
      const mob = makeMob(kind, 4.5, 1.01, 3.0, Math.PI / 2);
      assert.equal(outerCornerPass(mob, Math.PI / 2, true, false, 0.02, null, 0), false, "head-on refuses");
    }
    // Inner corner (walls on both diagonal sides): both projections blocked.
    {
      resetWorld("over"); clearEntryClaims(); setDimension("over");
      for (let x = 0; x <= 14; x++) for (let z = 0; z <= 14; z++) setBlock(x, 0, z, STONE);
      for (let z = 0; z <= 8; z++) { setBlock(6, 1, z, STONE); setBlock(6, 2, z, STONE); }
      for (let x = 0; x <= 6; x++) { setBlock(x, 1, 8, STONE); setBlock(x, 2, 8, STONE); }
      const mob = makeMob(kind, 4.5, 1.01, 6.5, Math.PI / 4);
      assert.equal(outerCornerPass(mob, Math.PI / 4, true, false, 0.3, null, 0), false, "inner corner refuses");
    }
    // Open field: nose free, nothing to pass.
    {
      buildTip();
      const mob = makeMob(kind, 2.0, 1.01, 2.0, Math.PI / 4);
      assert.equal(outerCornerPass(mob, Math.PI / 4, true, false, 0.3, null, 0), false, "open field refuses");
    }
    // Void beyond the tip: the diagonal band runs past ground end, so no
    // stance exists past it — refuse even though the nose is blocked.
    {
      resetWorld("over"); clearEntryClaims(); setDimension("over");
      for (let x = 0; x <= 5; x++) for (let z = 0; z <= 8; z++) setBlock(x, 0, z, STONE);
      setBlock(6, 1, 2, STONE); setBlock(6, 2, 2, STONE);
      const mob = makeMob(kind, 5.85, 1.01, 2.5, 1.3);
      assert.equal(outerCornerPass(mob, 1.3, true, false, 0.3, null, 0), false, "void beyond refuses");
    }
    // Peer standing on the diagonal band: the passer waits.
    {
      buildTip();
      const [pgx, pgz, pyaw] = grazes[0];
      const mob = makeMob(kind, pgx, 1.01, pgz, pyaw);
      const peer = makeMob(kind, pgx + 0.6, 1.01, pgz + 0.1, 0);
      const peerOk = (x, z) => Math.hypot(x - peer.pos.x, z - peer.pos.z) > 0.5;
      assert.equal(outerCornerPass(mob, pyaw, true, false, 0.3, peerOk, 0), false, "peer on the band refuses");
      assert.equal(outerCornerPass(mob, pyaw, true, false, 0.3, null, 0), true, "same graze without the peer threads");
    }
  }
  console.log("PASS corner-pass-units");

  // --- natural tip rounding: lane-less diagonal past the tip ------------------
  // Refused latches (no rails, no rides): the diagonal threads the tip
  // instead of grinding along the face.
  {
    let threaded = 0, stuckMax = 0;
    for (const [sx, sz, tx, tz] of [
      [3.5, 3.5, 10.5, 9.5],
      [3.5, 5.0, 10.5, 7.2],
      [4.5, 2.0, 8.0, 10.0],
    ]) {
      buildTip();
      // () => 0.99 refuses every 50/50 latch and draw: pure lane-less drive.
      const mob = makeMob(kind, sx, 1.01, sz, Math.atan2(tx - sx, tz - sz), () => 0.99);
      const fixed = { x: tx, z: tz };
      let done = -1, lx = sx, lz = sz, still = 0;
      for (let t = 0; t < 1500; t++) {
        tickFarmMob(mob, DT, () => fixed, mob.rand);
        if (Math.hypot(mob.pos.x - lx, mob.pos.z - lz) < 1e-6) still++;
        lx = mob.pos.x; lz = mob.pos.z;
        stuckMax = Math.max(stuckMax, mob.stuckT ?? 0);
        assert.ok(mob.lane == null, `tip-round trip stays lane-less`);
        if (Math.hypot(tx - mob.pos.x, tz - mob.pos.z) < 1.0) { done = t; break; }
      }
      assert.ok(done >= 0, `tip-round (${sx},${sz}) threads the tip`);
      if (done >= 0) threaded++;
    }
    assert.equal(threaded, 3, "all three diagonals thread the tip");
    assert.ok(stuckMax < 0.5, `no stuck episode (maxStuck=${stuckMax.toFixed(2)})`);
  }
  console.log("PASS corner-pass-round");

  // --- pool edge tip: floater rounds the wall tip without beaching -----------
  // Flooded tip corner: the diagonal swim threads it instead of latching a
  // ride around or veto-grinding on the rim.
  {
    resetWorld("over"); clearEntryClaims(); setDimension("over");
    for (let x = 0; x <= 14; x++) for (let z = 0; z <= 14; z++) setBlock(x, 0, z, STONE);
    for (let x = 2; x <= 5; x++) for (let z = 4; z <= 8; z++) setBlock(x, 1, z, WATER);
    for (let x = 9; x <= 14; x++) for (let z = 4; z <= 8; z++) setBlock(x, 1, z, WATER);
    for (let z = 0; z <= 14; z++) {
      if (z === 6) { setBlock(6, 1, z, WATER); setBlock(7, 1, z, WATER); setBlock(8, 1, z, WATER); }
      else setBlock(6, 1, z, STONE);
    }
    for (const x of [7, 8]) for (const z of [5, 7]) setBlock(x, 1, z, STONE);
    const feet = floatTargetY(2, H);
    const mob = makeMob(kind, 4.5, feet, 4.5, Math.atan2(11.5 - 4.5, 6.5 - 4.5));
    const fixed = { x: 11.5, z: 6.5 };
    let beached = 0, done = -1;
    for (let t = 0; t < 1500; t++) {
      tickFarmMob(mob, DT, () => fixed, () => 0);
      if (mob.pos.y < feet - 0.5) beached++;
      if (mob.pos.x > 8.4 && Math.abs(mob.pos.z - 6.5) < 1.0 && mob.pos.y > feet - 0.5) { done = t; break; }
    }
    assert.ok(done >= 0, `pool tip threads wet (t=${done})`);
    assert.equal(beached, 0, "pool tip never beaches");
  }
  console.log("PASS corner-pass-pool");
}
console.log("corner-pass.test.mjs: ALL PASS");
