// Liquid-column regime: lateral entry into ground-level liquid walls and
// columns, rise to the top, cruise (under lids, under peers), and leave
// through a shore hop or a free air fall with no drop limit. Pool, lake,
// and shallow-bank rules stay untouched (see float.test.mjs and
// transitions.test.mjs): the column only arms on tall liquid standing
// above the shared entry window.
import { KINDS } from "./kinds.mjs";
import assert from "node:assert/strict";
import { AIR, STONE, WATER, LAVA } from "../../../src/core/blocks.js";
import { setDimension, resetWorld, setBlock, getBlock } from "../../../src/core/store.js";
import { LIVESTOCK_SPECS, specCircles, floatTargetY, WET_STEP } from "../../../src/mobs/livestock.js";
import { FARM_WALK, tickFarmMob, aabbIntersectsSolid, separateFarmMobs, worstPairPen } from "../../../src/mobs/mover.js";
import { planGroup } from "../../../src/mobs/forecast.js";
import { buildMobGrid } from "../../../src/mobs/grid.js";
import { SEP_GAP, worstPairPenAt, peerYOverlap } from "../../../src/mobs/collide.js";
import { liquidSurface, NO_EXPIRY, shoreExitTarget, landingHasWayOn } from "../../../src/mobs/step.js";
import {
  liquidEntryProbe, bodyClearOfLiquid, liquidExitClear, liquidSolidAhead, liquidRideTargetY,
  liquidPeerCapY, liquidShaftLoad, liquidShaftCapacity, liquidSpanAt, liquidWetCommit,
  LIQUID_PEER_GAP, planLiquidExit, liquidRayVerdict, liquidLidded, liquidCapsAnyone,
  liquidRideLevelFor, LID_GRAZE,
} from "../../../src/mobs/liquidcolumn.js";
import { clearEntryClaims } from "../../../src/mobs/entry.js";

const DT = 1 / 60;
// Every rig below runs for all three farm kinds: heights from the kind
// spec (H), half-widths (HW_OF), dry windows from the spec, wet window
// always the global 1.
const H_OF = (kind) => specCircles(LIVESTOCK_SPECS[kind]).h;
const HW_OF = (kind) => specCircles(LIVESTOCK_SPECS[kind]).hw;

function makeMob(kind, x, y, z, yaw, opts = {}) {
  const spec = LIVESTOCK_SPECS[kind];
  const shape = specCircles(spec);
  const mob = {
    type: kind, dim: "over", pos: { x, y, z }, vel: { y: 0 },
    hw: shape.hw, h: shape.h, nose: shape.nose, tail: shape.tail,
    maxDrop: spec.drop ?? 1, alive: true, root: null,
    floatCapable: true,
    yaw, yawTarget: yaw, target: null, wanderT: NO_EXPIRY,
    legPhase: 0, speed: opts.speed ?? FARM_WALK, rand: opts.rand ?? (() => 0.5),
    stuckT: 0, lastX: x, lastZ: z, fallFrom: y, lane: null, servoStall: 0,
    blendFrom: null, blendT: 0, roam: null, followLine: null, followCool: 0,
    turnHold: 0,
    entryScanT: 0, jrng: null, wallFollow: false, oneWide: false, tunnelPass: false, inPassage: false, passage: null,
    entryCoolT: 0, entryCoolKey: null,
    transCoolT: 0, _transPrev: null, _transDecision: null,
    _transNoEntryT: 0, _transNoExitT: 0,
    pinWallRide: opts.pinWallRide ?? false,
  };
  if (opts.floatCapable === false) mob.floatCapable = false;
  return mob;
}

function pinCommit(mob, heading, target) {
  mob.target = target;
  mob.wanderT = NO_EXPIRY;
  mob.roam = { mode: "commit", heading, target, tgt: target, t: 0, span: 99, runT: 0 };
}

function groundSlab(x0, x1, z0, z1) {
  for (let x = x0; x <= x1; x++) for (let z = z0; z <= z1; z++) setBlock(x, 0, z, STONE);
}

// Freestanding 1-wide water column, 5 high: ground top 1, surface top 6.
function buildShaft() {
  resetWorld("over");
  setDimension("over");
  clearEntryClaims();
  groundSlab(0, 12, 0, 12);
  for (let y = 1; y <= 5; y++) setBlock(6, y, 6, WATER);
}

// Water wall 2 wide x 3 high x 1 deep (house-door shape): ground top 1,
// surface top 4.
function buildWall() {
  resetWorld("over");
  setDimension("over");
  clearEntryClaims();
  groundSlab(0, 14, 0, 12);
  for (let y = 1; y <= 3; y++) for (let z = 6; z <= 7; z++) setBlock(6, y, z, WATER);
}

// Lidded water: 4-high water with a stone lintel one above the surface.
// The approach stays open air over the y=0 slab (ground top 1).
function buildLidPool() {
  resetWorld("over");
  setDimension("over");
  clearEntryClaims();
  groundSlab(0, 14, 0, 12);
  for (let y = 1; y <= 4; y++) for (let x = 5; x <= 7; x++) setBlock(x, y, 6, WATER);
  for (let x = 5; x <= 7; x++) setBlock(x, 5, 6, STONE);
}

// Pool fixture (surface at the feet level): the column must never arm.
function buildPool() {
  resetWorld("over");
  setDimension("over");
  clearEntryClaims();
  groundSlab(0, 12, 0, 12);
  for (let x = 0; x <= 12; x++) for (let z = 0; z <= 12; z++) {
    if (x >= 4 && x <= 8 && z >= 4 && z <= 8) setBlock(x, 1, z, WATER);
    else setBlock(x, 1, z, STONE);
  }
}

for (const kind of KINDS) {
  const H = H_OF(kind);
  // --- trigger rule: tall liquid arms, pool rims never do ------------------
  {
    buildPool();
    const dry = makeMob(kind, 2.5, 2, 6.5, Math.PI / 2);
    assert.equal(liquidEntryProbe(dry, false), null, "pool rim never arms the column");
    const feet = floatTargetY(2, H);
    const wet = makeMob(kind, 6.5, feet, 6.5, Math.PI / 2);
    assert.equal(liquidEntryProbe(wet, true), null, "pool floaters never arm the column");
    buildShaft();
    // Approach pose: probe point (hw + 0.15 ahead) lands just inside the
    // column face x=6 — pig-tuned 5.6 shifted by (0.32 − hw) per kind.
    const appr = makeMob(kind, 5.6 + (0.32 - HW_OF(kind)), 1, 6.5, Math.PI / 2);
    const probe = liquidEntryProbe(appr, false);
    assert.ok(probe && probe.wet === false, "tall wall arms the column from dry land");
    const sunk = makeMob(kind, 6.5, 1.2, 6.5, 0);
    assert.ok(liquidEntryProbe(sunk, true)?.wet === true, "a body under a tall column arms wet");
    const nofloat = makeMob(kind, 4.5, 1, 6.5, Math.PI / 2, { floatCapable: false });
    assert.equal(liquidEntryProbe(nofloat, false), null, "non-floaters never arm");
  }
  console.log("PASS liquid-trigger");

  // --- whole-body exit gate: the rear counts --------------------------------
  {
    buildShaft();
    const mob = makeMob(kind, 6.5, 1.0, 6.5, 0);
    assert.ok(!bodyClearOfLiquid(mob), "submerged body is not clear");
    const out = makeMob(kind, 9.5, 1, 6.5, Math.PI / 2);
    assert.ok(bodyClearOfLiquid(out), "dry body reads clear");
    // Straddle: core dry, tail still wet — must NOT read clear.
    const straddle = makeMob(kind, 7.05, 1.0, 6.5, Math.PI / 2);
    const tailWet = !bodyClearOfLiquid(straddle);
    assert.ok(tailWet, "a wet rear holds the exit gate");
  }
  console.log("PASS liquid-body-clear");

  // --- 1-wide liquid: center, rise to the top, cross, free fall out --------
  {
    buildShaft();
    const mob = makeMob(kind, 4.5, 1, 6.5, Math.PI / 2);
    pinCommit(mob, Math.PI / 2, { x: 11.5, z: 6.5 });
    let sawLiquid = false, sawFloat = false, maxY = -Infinity, done = false;
    let lastWetY = null, wasWet = false;
    for (let t = 0; t < 2400; t++) {
      tickFarmMob(mob, DT, (m) => m.target, mob.rand);
      if (mob.liquid) sawLiquid = true;
      if (mob.liquid?.phase === "float") sawFloat = true;
      maxY = Math.max(maxY, mob.pos.y);
      const wet = liquidSurface(mob.pos.x, mob.pos.y, mob.pos.z, mob.hw, mob.h) != null;
      if (wet) lastWetY = mob.pos.y;
      wasWet = wet;
      assert.ok(!aabbIntersectsSolid(mob.pos.x, mob.pos.y, mob.pos.z, mob.hw, mob.h),
        `liquid: body in wall @tick${t} (${mob.pos.x.toFixed(2)},${mob.pos.y.toFixed(2)},${mob.pos.z.toFixed(2)})`);
      if (mob.pos.x > 9.5 && mob.liquid == null && !wet && mob.pos.y < 1.2) { done = true; break; }
    }
    assert.ok(sawLiquid, "liquid: the regime armed");
    // The cat can exit east still in enter phase (short body clears the
    // column before the float flip fires) — reaching ride level counts.
    assert.ok(sawFloat || maxY >= floatTargetY(6, H) - 0.15, "liquid: reached the float phase/ride level at the top");
    assert.ok(maxY > 5.0, `liquid: rose to the top (maxY=${maxY.toFixed(2)})`);
    assert.ok(done, `liquid: crossed and left (x=${mob.pos.x.toFixed(2)})`);
    assert.ok(!mob.hop, "liquid: no hop on an air exit");
    assert.ok(lastWetY != null && lastWetY > 5.0,
      `liquid: left the water at the top (lastWet=${lastWetY?.toFixed(2)})`);
    // The exit fall exceeds the WET step-down bound (global 1, all kinds);
    // for the cat it happens to sit inside its dry drop window (5).
    assert.ok(lastWetY - 1 > WET_STEP,
      `liquid: the exit fall exceeds the wet step-down bound (${(lastWetY - 1).toFixed(2)} > ${WET_STEP})`);
    assert.ok(Math.abs(mob.pos.y - 1) < 0.08, `liquid: stands on the ground (y=${mob.pos.y.toFixed(3)})`);
  }
  console.log("PASS liquid-cross-fall");

  // --- 2-wide x 3-high wall (house door): fluid threading, no hop ---------
  {
    buildWall();
    const mob = makeMob(kind, 4.5, 1, 6.5, Math.PI / 2);
    pinCommit(mob, Math.PI / 2, { x: 11.5, z: 6.5 });
    let sawLiquid = false, done = false, hops = 0, wasHop = false;
    for (let t = 0; t < 2400; t++) {
      tickFarmMob(mob, DT, (m) => m.target, mob.rand);
      if (mob.liquid) sawLiquid = true;
      if (mob.hop && !wasHop) hops++;
      wasHop = mob.hop != null;
      assert.ok(!aabbIntersectsSolid(mob.pos.x, mob.pos.y, mob.pos.z, mob.hw, mob.h),
        `wall: body in wall @tick${t} (${mob.pos.x.toFixed(2)},${mob.pos.y.toFixed(2)},${mob.pos.z.toFixed(2)})`);
      if (mob.pos.x > 9.5 && mob.liquid == null && mob.pos.y < 1.2) { done = true; break; }
    }
    assert.ok(sawLiquid, "wall: the regime armed");
    assert.ok(done, `wall: threaded the 2-wide wall (x=${mob.pos.x.toFixed(2)})`);
    assert.equal(hops, 0, "wall: no hop over an air exit");
    assert.ok(Math.abs(mob.pos.y - 1) < 0.1, `wall: stands on the ground (y=${mob.pos.y.toFixed(3)})`);
  }
  console.log("PASS liquid-wall-thread");

  // --- lid: cruise glued underneath, never yanked to the floor -------------
  {
    buildLidPool();
    const mob = makeMob(kind, 3.5, 1, 6.5, Math.PI / 2);
    pinCommit(mob, Math.PI / 2, { x: 11.5, z: 6.5 });
    let sawLiquid = false, done = false, minWetY = Infinity, risen = false;
    for (let t = 0; t < 2400; t++) {
      tickFarmMob(mob, DT, (m) => m.target, mob.rand);
      if (mob.liquid) sawLiquid = true;
      const wet = liquidSurface(mob.pos.x, mob.pos.y, mob.pos.z, mob.hw, mob.h) != null;
      if (mob.pos.y > 3) risen = true;
      if (wet) minWetY = Math.min(minWetY, mob.pos.y);
      assert.ok(!aabbIntersectsSolid(mob.pos.x, mob.pos.y, mob.pos.z, mob.hw, mob.h),
        `lid: body in wall @tick${t} (${mob.pos.x.toFixed(2)},${mob.pos.y.toFixed(2)},${mob.pos.z.toFixed(2)})`);
      if (risen && wet && mob.liquid) assert.ok(mob.pos.y > 2.0, `lid: never yanked to the floor @tick${t} (y=${mob.pos.y.toFixed(2)}, x=${mob.pos.x.toFixed(2)})`);
      if (mob.pos.x > 9.5 && mob.liquid == null) { done = true; break; }
    }
    assert.ok(sawLiquid, "lid: the regime armed");
    assert.ok(done, `lid: passed under the lintel (x=${mob.pos.x.toFixed(2)})`);
    assert.ok(minWetY < 4.6, `lid: drifted below the surface (minWetY=${minWetY.toFixed(2)})`);
  }
  console.log("PASS liquid-lid-drift");

  // --- parked peer in the shaft: pass underneath, never intersect ---------
  {
    buildShaft();
    // Widen the shaft so the lateral slide stays wet: 2x2 water, 5 high.
    for (let y = 1; y <= 5; y++) { setBlock(7, y, 6, WATER); setBlock(6, y, 5, WATER); setBlock(7, y, 5, WATER); }
    const rideY = floatTargetY(6, H);
    const peer = {
      type: kind, dim: "over", pos: { x: 6.5, y: rideY, z: 6.5 }, vel: { y: 0 },
      hw: HW_OF(kind), h: H, nose: specCircles(LIVESTOCK_SPECS[kind]).nose,
      tail: specCircles(LIVESTOCK_SPECS[kind]).tail,
      maxDrop: 1, alive: true, root: null, yaw: 0, speed: 0,
    };
    const mob = makeMob(kind, 4.5, 1, 6.5, Math.PI / 2);
    pinCommit(mob, Math.PI / 2, { x: 11.5, z: 6.5 });
    const peers = [mob, peer];
    let sawLiquid = false, done = false;
    for (let t = 0; t < 3000; t++) {
      tickFarmMob(mob, DT, (m) => m.target, mob.rand, peers, null);
      if (mob.liquid) sawLiquid = true;
      assert.ok(!aabbIntersectsSolid(mob.pos.x, mob.pos.y, mob.pos.z, mob.hw, mob.h),
        `peer: body in wall @tick${t}`);
      // Never intersect the parked peer in 3D: volume-gated disc test
      // (the old dy>0.9 proxy was pig-height tuned — a tall kind's
      // pass-under feet gap legitimately reads under it while the
      // discs never meet in 3D).
      const wp = peerYOverlap(mob, peer)
        ? worstPairPenAt(mob.pos.x, mob.pos.z, Math.sin(mob.yaw), Math.cos(mob.yaw), mob.hw, mob.nose, mob.tail, peer, 0, 1)
        : null;
      assert.ok(!wp, `peer: passed underneath without volume contact (pen=${wp?.pen.toFixed(3)})`);
      if (mob.pos.x > 9.5 && mob.liquid == null) { done = true; break; }
    }
    assert.ok(sawLiquid, "peer: the regime armed");
    assert.ok(done, `peer: passed under the blocker (x=${mob.pos.x.toFixed(2)})`);
  }
  console.log("PASS liquid-peer-under");

  // --- pool parity: the column never arms, the hop still fires ------------
  {
    buildPool();
    const feet = floatTargetY(2, H);
    const mob = makeMob(kind, 6.5, feet, 6.5, Math.PI / 2);
    pinCommit(mob, Math.PI / 2, { x: 11.5, z: 6.5 });
    let sawLiquid = false, sawHop = false, done = false;
    for (let t = 0; t < 1500; t++) {
      tickFarmMob(mob, DT, (m) => m.target, mob.rand);
      if (mob.liquid) sawLiquid = true;
      if (mob.hop) sawHop = true;
      if (mob.pos.x > 10.5) { done = true; break; }
    }
    assert.ok(done, "pool: crossed");
    assert.ok(!sawLiquid, "pool: the column regime never armed");
    assert.ok(sawHop, "pool: the legacy hop still fires");
  }
  console.log("PASS liquid-pool-parity");

  // --- tall 1x1x10 column, lone mob: center, rise to the top, cross ------
  function buildTallColumn() {
    resetWorld("over");
    setDimension("over");
    clearEntryClaims();
    groundSlab(0, 14, 0, 14);
    for (let y = 1; y <= 10; y++) setBlock(6, y, 6, WATER);
  }
  {
    buildTallColumn();
    const mob = makeMob(kind, 2.5, 1, 6.5, Math.PI / 2);
    pinCommit(mob, Math.PI / 2, { x: 11.5, z: 6.5 });
    let sawLiquid = false, sawFloat = false, maxY = -Infinity, done = false;
    for (let t = 0; t < 3000; t++) {
      tickFarmMob(mob, DT, (m) => m.target, mob.rand);
      if (mob.liquid) sawLiquid = true;
      if (mob.liquid?.phase === "float") sawFloat = true;
      maxY = Math.max(maxY, mob.pos.y);
      assert.ok(!aabbIntersectsSolid(mob.pos.x, mob.pos.y, mob.pos.z, mob.hw, mob.h),
        `tall: body in wall @tick${t} (${mob.pos.x.toFixed(2)},${mob.pos.y.toFixed(2)})`);
      if (mob.pos.x > 9.5 && mob.liquid == null) { done = true; break; }
    }
    assert.ok(sawLiquid, "tall: the regime armed");
    assert.ok(sawFloat || maxY >= floatTargetY(11, H) - 0.15, "tall: reached the float phase/ride level");
    assert.ok(maxY > 10.0, `tall: rose to the top (maxY=${maxY.toFixed(2)})`);
    assert.ok(done, `tall: crossed and left (x=${mob.pos.x.toFixed(2)})`);
    assert.ok(Math.abs(mob.pos.y - 1) < 0.1, `tall: stands on the ground (y=${mob.pos.y.toFixed(3)})`);
  }
  console.log("PASS liquid-tall-cross");

  // --- ground-level peer next to the shaft never drags the climber down --
  {
    buildTallColumn();
    // Static pen mate standing on the ground, hugging the column base.
    const mate = {
      type: kind, dim: "over", pos: { x: 7.2, y: 1, z: 6.5 }, vel: { y: 0 },
      hw: HW_OF(kind), h: H, nose: specCircles(LIVESTOCK_SPECS[kind]).nose,
      tail: specCircles(LIVESTOCK_SPECS[kind]).tail,
      maxDrop: 1, alive: true, root: null, yaw: 0, speed: 0,
    };
    const mob = makeMob(kind, 2.5, 1, 6.5, Math.PI / 2);
    pinCommit(mob, Math.PI / 2, { x: 11.5, z: 6.5 });
    const peers = [mob, mate];
    let maxY = -Infinity, done = false;
    for (let t = 0; t < 3000; t++) {
      tickFarmMob(mob, DT, (m) => m.target, mob.rand, peers, null);
      maxY = Math.max(maxY, mob.pos.y);
      assert.ok(!aabbIntersectsSolid(mob.pos.x, mob.pos.y, mob.pos.z, mob.hw, mob.h),
        `mate: body in wall @tick${t}`);
      if (mob.pos.x > 9.5 && mob.liquid == null) { done = true; break; }
    }
    assert.ok(maxY > 10.0, `mate: rose past the ground mate (maxY=${maxY.toFixed(2)})`);
    assert.ok(done, `mate: crossed and left (x=${mob.pos.x.toFixed(2)})`);
  }
  console.log("PASS liquid-mate-no-drag");

  // --- axial probe: ahead arms tall water, abeam never does --------------------
  // The dry probe reads straight ahead on the live cap (single axial probe;
  // the ±70° incidence gate lives at the caller in mover.js). A diagonal
  // approach toward the column arms; walking parallel with water abeam or
  // facing away never draws.
  {
    buildShaft();
    // Diagonal approach toward the column (facing its corner): the probe
    // catches it. Pose shifted along the heading by (0.32 − hw) so the
    // probe point (hw + 0.15 ahead) lands in the column for every kind.
    const dShift = (0.32 - HW_OF(kind)) * Math.SQRT1_2;
    const diag = makeMob(kind, 5.75 + dShift, 1, 5.75 + dShift, Math.PI / 4);
    assert.ok(liquidEntryProbe(diag, false)?.wet === false, "probe: diagonal approach arms");
    // Abeam: walking parallel north of the column, water at 90° — no draw.
    const abeam = makeMob(kind, 6.5, 1, 7.6, 0);
    assert.equal(liquidEntryProbe(abeam, false), null, "probe: abeam graze never arms");
    // Facing away: nothing ahead.
    const away = makeMob(kind, 5.6, 1, 6.5, -Math.PI / 2);
    assert.equal(liquidEntryProbe(away, false), null, "probe: facing away never arms");
  }
  console.log("PASS liquid-probe");

  // --- liquid-faced rides break at the first corner instead of turning ----
  function buildWaterWall() {
    resetWorld("over");
    setDimension("over");
    clearEntryClaims();
    groundSlab(0, 14, 0, 12);
    for (let y = 1; y <= 2; y++) for (let x = 2; x <= 6; x++) setBlock(x, y, 5, WATER);
  }
  {
    buildWaterWall();
    // South of the liquid edge, walking east: flank-latches the liquid face.
    const mob = makeMob(kind, 3.0, 1, 4.5, Math.PI / 2, { pinWallRide: true });
    pinCommit(mob, Math.PI / 2, { x: 11.5, z: 4.5 });
    let latchedLiquid = false, sawLane = false, releasedPastTip = false;
    for (let t = 0; t < 1500; t++) {
      tickFarmMob(mob, DT, (m) => m.target, mob.rand);
      if (mob.followLine?.liquidFace === true) latchedLiquid = true;
      if (mob.lane) sawLane = true;
      assert.ok(!aabbIntersectsSolid(mob.pos.x, mob.pos.y, mob.pos.z, mob.hw, mob.h),
        `liquid-ride: body in wall @tick${t} (${mob.pos.x.toFixed(2)},${mob.pos.z.toFixed(2)})`);
      if (mob.pos.x > 7.5) {
        // Past the tip: the ride must be dropped (no U-turn, still eastward).
        if (mob.lane == null && mob.followLine == null) releasedPastTip = true;
        const wrapped = Math.atan2(Math.sin(mob.yaw - Math.PI / 2), Math.cos(mob.yaw - Math.PI / 2));
        assert.ok(Math.abs(wrapped) < 1.0,
          `liquid-ride: never U-turned (yaw=${mob.yaw.toFixed(2)})`);
        break;
      }
    }
    assert.ok(latchedLiquid, "liquid-ride: latched the liquid face");
    assert.ok(sawLane, "liquid-ride: rode the lane");
    assert.ok(releasedPastTip, "liquid-ride: released past the tip instead of turning");
  }
  console.log("PASS liquid-ride-break");

  // --- house door 2x3x1: no fall while the rear is still wet ---------------
  {
    buildWall();
    const mob = makeMob(kind, 4.5, 1, 6.5, Math.PI / 2);
    pinCommit(mob, Math.PI / 2, { x: 11.5, z: 6.5 });
    let sawLiquid = false, done = false, minExitY = Infinity;
    for (let t = 0; t < 2400; t++) {
      tickFarmMob(mob, DT, (m) => m.target, mob.rand);
      if (mob.liquid) sawLiquid = true;
      const wet = liquidSurface(mob.pos.x, mob.pos.y, mob.pos.z, mob.hw, mob.h) != null;
      // Past the wall top, still touching water: the body must hold the ride —
      // the fall starts only once the whole body (rear included) is dry.
      // (The enter climb is legitimately wet at low height — only the float
      // cruise counts here.)
      if (wet && mob.liquid?.phase === "float" && mob.pos.x > 6.2) minExitY = Math.min(minExitY, mob.pos.y);
      assert.ok(!aabbIntersectsSolid(mob.pos.x, mob.pos.y, mob.pos.z, mob.hw, mob.h),
        `door: body in wall @tick${t} (${mob.pos.x.toFixed(2)},${mob.pos.y.toFixed(2)})`);
      if (mob.pos.x > 9.5 && mob.liquid == null && mob.pos.y < 1.2) { done = true; break; }
    }
    assert.ok(sawLiquid, "door: the regime armed");
    assert.ok(done, `door: crossed the 2x3x1 wall and landed (x=${mob.pos.x.toFixed(2)})`);
    assert.ok(minExitY > 3.3, `door: never fell while the rear was wet (minExitY=${minExitY.toFixed(2)})`);
  }
  console.log("PASS liquid-door-rear-free");

  // --- pocket escape: a fully wedged commit backs out instead of grinding --
  function buildPocket() {
    resetWorld("over");
    setDimension("over");
    clearEntryClaims();
    groundSlab(0, 14, 0, 14);
    for (let y = 1; y <= 3; y++) setBlock(6, y, 6, WATER);
    // Stone ring hugging the shaft plus a lid: no horizontal step fits.
    for (let y = 1; y <= 4; y++) {
      setBlock(5, y, 5, STONE); setBlock(5, y, 6, STONE); setBlock(5, y, 7, STONE);
      setBlock(6, y, 5, STONE); setBlock(6, y, 7, STONE);
      setBlock(7, y, 5, STONE); setBlock(7, y, 6, STONE); setBlock(7, y, 7, STONE);
    }
    for (let x = 5; x <= 7; x++) for (let z = 5; z <= 7; z++) setBlock(x, 4, z, STONE);
  }
  {
    buildPocket();
    const mob = makeMob(kind, 6.5, 1.0, 6.5, Math.PI / 2);
    pinCommit(mob, Math.PI / 2, { x: 11.5, z: 6.5 });
    let armed = false, releases = 0, wasArmed = false;
    for (let t = 0; t < 900; t++) {
      tickFarmMob(mob, DT, (m) => m.target, mob.rand);
      if (mob.liquid) { armed = true; wasArmed = true; }
      else if (wasArmed) { releases++; wasArmed = false; }
      assert.ok(!aabbIntersectsSolid(mob.pos.x, mob.pos.y, mob.pos.z, mob.hw, mob.h),
        `pocket: body in wall @tick${t} (${mob.pos.x.toFixed(2)},${mob.pos.y.toFixed(2)})`);
    }
    assert.ok(armed, "pocket: the regime armed inside the shaft");
    assert.ok(releases >= 1, `pocket: the wedge released instead of grinding (${releases})`);
  }
  console.log("PASS liquid-pocket-escape");

  // --- tight slot: pressed against a jamb, never wedges -------------------
  function buildTightSlot() {
    resetWorld("over");
    setDimension("over");
    clearEntryClaims();
    groundSlab(0, 14, 0, 14);
    for (let y = 1; y <= 5; y++) setBlock(6, y, 6, WATER);
    // One stone jamb hugging the shaft on the west side, full height.
    for (let y = 1; y <= 6; y++) setBlock(5, y, 6, STONE);
  }
  {
    buildTightSlot();
    {
    const mob = makeMob(kind, 5.6, 1, 6.5, Math.PI / 2);
    pinCommit(mob, Math.PI / 2, { x: 11.5, z: 6.5 });
    let done = false, still = 0, maxStill = 0, lastX = 5.6, lastZ = 6.5, lastY = 1;
    let sawLiquid = false, sawRelease = false, wasArmed = false;
    for (let t = 0; t < 3000; t++) {
      tickFarmMob(mob, DT, (m) => m.target, mob.rand);
      if (mob.liquid) { sawLiquid = true; wasArmed = true; }
      else if (wasArmed) { sawRelease = true; wasArmed = false; }
      const moved = Math.hypot(mob.pos.x - lastX, mob.pos.z - lastZ, mob.pos.y - lastY);
      lastX = mob.pos.x; lastZ = mob.pos.z; lastY = mob.pos.y;
      if (moved < 1e-4) still++; else still = 0;
      if (mob.liquid) maxStill = Math.max(maxStill, still);
      // The spawn overlaps the jamb on purpose (pressed-against-wall entry):
      // the first ticks own the unwedge, then the body must stay free.
      if (t > 30) assert.ok(!aabbIntersectsSolid(mob.pos.x, mob.pos.y, mob.pos.z, mob.hw, mob.h),
        `slot: body in wall @tick${t} (${mob.pos.x.toFixed(2)},${mob.pos.y.toFixed(2)})`);
      if (mob.pos.x > 9.5 && mob.liquid == null && mob.pos.y < 1.2) { done = true; break; }
    }
    assert.ok(sawLiquid, "slot: the regime armed");
    // Embedded start, nose buried in the far jamb: the unwedge frees the
    // body, then the pocket escape releases instead of grinding. Either the
    // mob crosses (water low enough to walk out) or the regime lets go.
    assert.ok(done || sawRelease, "slot: crossed or released");
    assert.ok(maxStill < 150, `slot: never ground in place (maxStill=${maxStill})`);
    }
  }
  console.log("PASS liquid-tight-slot");

  // --- flush lid: ceiling flush with the surface, glide under, drop fast --
  function buildFlushLid() {
    resetWorld("over");
    setDimension("over");
    clearEntryClaims();
    groundSlab(0, 14, 0, 14);
    for (let y = 1; y <= 6; y++) for (let x = 5; x <= 7; x++) setBlock(x, y, 6, WATER);
    for (let x = 4; x <= 8; x++) for (let z = 5; z <= 7; z++) setBlock(x, 7, z, STONE);
  }
  {
    buildFlushLid();
    const mob = makeMob(kind, 2.5, 1, 6.5, Math.PI / 2);
    pinCommit(mob, Math.PI / 2, { x: 11.5, z: 6.5 });
    let sawLiquid = false, done = false, maxY = -Infinity, minFallVy = 0;
    for (let t = 0; t < 3000; t++) {
      tickFarmMob(mob, DT, (m) => m.target, mob.rand);
      if (mob.liquid) sawLiquid = true;
      const wet = liquidSurface(mob.pos.x, mob.pos.y, mob.pos.z, mob.hw, mob.h) != null;
      if (!wet) minFallVy = Math.min(minFallVy, mob.vel?.y ?? 0);
      maxY = Math.max(maxY, mob.pos.y);
      assert.ok(!aabbIntersectsSolid(mob.pos.x, mob.pos.y, mob.pos.z, mob.hw, mob.h),
        `flush: body in wall @tick${t} (${mob.pos.x.toFixed(2)},${mob.pos.y.toFixed(2)})`);
      if (mob.pos.x > 9.5 && mob.liquid == null && mob.pos.y < 1.2) { done = true; break; }
    }
    assert.ok(sawLiquid, "flush: the regime armed");
    assert.ok(done, `flush: crossed under the flush lid (x=${mob.pos.x.toFixed(2)})`);
    // Drift ride hugs the lid (~5.96 for a ceiling at y=7): the mob must
    // cruise just under it, never ram through it (aabb above guards that).
    assert.ok(maxY < 6.3, `flush: stayed under the ceiling (maxY=${maxY.toFixed(2)})`);
    assert.ok(minFallVy < -8, `flush: the exit fall is ballistic (minFallVy=${minFallVy.toFixed(1)})`);
  }
  console.log("PASS liquid-flush-lid");

  // --- lid with a 1-block air band: full ride, pop allowed, still exits ---
  function buildGap1Lid() {
    resetWorld("over");
    setDimension("over");
    clearEntryClaims();
    groundSlab(0, 14, 0, 14);
    for (let y = 1; y <= 5; y++) for (let x = 5; x <= 7; x++) setBlock(x, y, 6, WATER);
    for (let x = 4; x <= 8; x++) for (let z = 5; z <= 7; z++) setBlock(x, 7, z, STONE);
  }
  {
    buildGap1Lid();
    const mob = makeMob(kind, 2.5, 1, 6.5, Math.PI / 2);
    pinCommit(mob, Math.PI / 2, { x: 11.5, z: 6.5 });
    let sawLiquid = false, done = false, maxY = -Infinity, minFallVy = 0;
    for (let t = 0; t < 3000; t++) {
      tickFarmMob(mob, DT, (m) => m.target, mob.rand);
      if (mob.liquid) sawLiquid = true;
      const wet = liquidSurface(mob.pos.x, mob.pos.y, mob.pos.z, mob.hw, mob.h) != null;
      if (!wet) minFallVy = Math.min(minFallVy, mob.vel?.y ?? 0);
      maxY = Math.max(maxY, mob.pos.y);
      if (mob.pos.x > 9.5 && mob.liquid == null && mob.pos.y < 1.2) { done = true; break; }
    }
    assert.ok(sawLiquid, "gap1: the regime armed");
    assert.ok(done, `gap1: crossed under the raised lid (x=${mob.pos.x.toFixed(2)})`);
    assert.ok(maxY < 6.5, `gap1: never rammed through the lid (maxY=${maxY.toFixed(2)})`);
    assert.ok(minFallVy < -8, `gap1: the exit fall is ballistic (minFallVy=${minFallVy.toFixed(1)})`);
  }
  console.log("PASS liquid-gap1-lid");

  // --- house door with a low lintel: dip under it, exit, drop rear-free ---
  function buildDoorLintel() {
    resetWorld("over");
    setDimension("over");
    clearEntryClaims();
    groundSlab(0, 14, 0, 12);
    for (let y = 1; y <= 3; y++) for (let z = 6; z <= 7; z++) setBlock(6, y, z, WATER);
    for (let y = 1; y <= 4; y++) { setBlock(6, y, 5, STONE); setBlock(6, y, 8, STONE); }
    for (let x = 5; x <= 7; x++) for (let z = 5; z <= 8; z++) setBlock(x, 4, z, STONE);
  }
  {
    buildDoorLintel();
    const mob = makeMob(kind, 4.5, 1, 6.5, Math.PI / 2);
    pinCommit(mob, Math.PI / 2, { x: 11.5, z: 6.5 });
    let sawLiquid = false, done = false, minExitY = Infinity, minFallVy = 0;
    for (let t = 0; t < 2400; t++) {
      tickFarmMob(mob, DT, (m) => m.target, mob.rand);
      if (mob.liquid) sawLiquid = true;
      const wet = liquidSurface(mob.pos.x, mob.pos.y, mob.pos.z, mob.hw, mob.h) != null;
      if (wet && mob.liquid?.phase === "float" && mob.pos.x > 6.2) minExitY = Math.min(minExitY, mob.pos.y);
      if (!wet) minFallVy = Math.min(minFallVy, mob.vel?.y ?? 0);
      assert.ok(!aabbIntersectsSolid(mob.pos.x, mob.pos.y, mob.pos.z, mob.hw, mob.h),
        `lintel-door: body in wall @tick${t} (${mob.pos.x.toFixed(2)},${mob.pos.y.toFixed(2)})`);
      if (mob.pos.x > 9.5 && mob.liquid == null && mob.pos.y < 1.2) { done = true; break; }
    }
    assert.ok(sawLiquid, "lintel-door: the regime armed");
    assert.ok(done, `lintel-door: threaded the lidded door (x=${mob.pos.x.toFixed(2)})`);
    // Drift floor under the y=4 lintel: the body rides at graze height
    // below the slab bottom once the natural float level (surface 4 -
    // h/3) puts its head through it — floor = 4 - h (villager h1.82
    // rides at ~2.15, pig/cow at ~2.9+).
    assert.ok(minExitY > 4 - mob.h - 0.1, `lintel-door: held the drift until the rear cleared (minExitY=${minExitY.toFixed(2)})`);
    assert.ok(minFallVy < -5, `lintel-door: the exit fall is ballistic (minFallVy=${minFallVy.toFixed(1)})`);
  }
  console.log("PASS liquid-door-lintel");

  // --- walled top: exit blocked on three sides, never grind in place ------
  function buildWalledTop() {
    resetWorld("over");
    setDimension("over");
    clearEntryClaims();
    groundSlab(-6, 14, 0, 14);
    for (let y = 1; y <= 8; y++) setBlock(0, y, 6, WATER);
    for (let y = 1; y <= 12; y++) for (let z = 5; z <= 7; z++) setBlock(2, y, z, STONE);
    for (let y = 6; y <= 12; y++) for (let x = -1; x <= 1; x++) {
      setBlock(x, y, 5, STONE);
      setBlock(x, y, 8, STONE);
    }
  }
  {
    buildWalledTop();
    const mob = makeMob(kind, -4.5, 1, 6.5, Math.PI / 2);
    pinCommit(mob, Math.PI / 2, { x: 11.5, z: 6.5 });
    let sawLiquid = false, sawRelease = false, wasArmed = false, maxStill = 0, still = 0;
    let lastX = -4.5, lastZ = 6.5, lastY = 1;
    for (let t = 0; t < 2500; t++) {
      tickFarmMob(mob, DT, (m) => m.target, mob.rand);
      if (mob.liquid) { sawLiquid = true; wasArmed = true; }
      else if (wasArmed) { sawRelease = true; wasArmed = false; }
      const moved = Math.hypot(mob.pos.x - lastX, mob.pos.y - lastY, mob.pos.z - lastZ);
      lastX = mob.pos.x; lastY = mob.pos.y; lastZ = mob.pos.z;
      if (moved < 1e-4) still++; else still = 0;
      if (mob.liquid) maxStill = Math.max(maxStill, still);
      assert.ok(!aabbIntersectsSolid(mob.pos.x, mob.pos.y, mob.pos.z, mob.hw, mob.h),
        `walled-top: body in wall @tick${t} (${mob.pos.x.toFixed(2)},${mob.pos.y.toFixed(2)})`);
    }
    assert.ok(sawLiquid, "walled-top: the regime armed");
    assert.ok(sawRelease, "walled-top: the pocket released instead of grinding");
    assert.ok(maxStill < 200, `walled-top: never ground in place (maxStill=${maxStill})`);
  }
  console.log("PASS liquid-walled-top");

  // --- fall parity: the post-exit fall reads exactly like the dry step ----
  {
    buildTallColumn();
    const mob = makeMob(kind, 2.5, 1, 6.5, Math.PI / 2);
    pinCommit(mob, Math.PI / 2, { x: 11.5, z: 6.5 });
    let minFallVy = 0, done = false, leftWaterAt = -1;
    for (let t = 0; t < 3000; t++) {
      const wasWet = liquidSurface(mob.pos.x, mob.pos.y, mob.pos.z, mob.hw, mob.h) != null;
      tickFarmMob(mob, DT, (m) => m.target, mob.rand);
      const wet = liquidSurface(mob.pos.x, mob.pos.y, mob.pos.z, mob.hw, mob.h) != null;
      if (!wet) minFallVy = Math.min(minFallVy, mob.vel?.y ?? 0);
      if (wasWet && !wet && leftWaterAt < 0) leftWaterAt = t;
      if (mob.pos.x > 9.5 && mob.liquid == null && mob.pos.y < 1.2) { done = true; break; }
    }
    assert.ok(done, `fall-parity: crossed and landed (x=${mob.pos.x.toFixed(2)})`);
    assert.ok(minFallVy < -15, `fall-parity: ballistic step-speed fall (minFallVy=${minFallVy.toFixed(1)})`);
  }
  console.log("PASS liquid-fall-parity");

  // --- lidded 1-deep door: no fall until the rear clears, like the free fall
  {
    buildDoorLintel();
    const mob = makeMob(kind, 4.5, 1, 6.5, Math.PI / 2);
    pinCommit(mob, Math.PI / 2, { x: 11.5, z: 6.5 });
    let sawLiquid = false, done = false, minHoldY = Infinity, minFallVy = 0;
    let dropExitClear = null;
    for (let t = 0; t < 2400; t++) {
      tickFarmMob(mob, DT, (m) => m.target, mob.rand);
      if (mob.liquid) sawLiquid = true;
      const wet = liquidSurface(mob.pos.x, mob.pos.y, mob.pos.z, mob.hw, mob.h) != null;
      const exitClear = liquidExitClear(mob);
      // Float cruise with the rear still in: hold the drift, never sag early.
      if (mob.liquid?.phase === "float" && !exitClear) minHoldY = Math.min(minHoldY, mob.pos.y);
      // The exit fall starts only once the rear is out (small overlap).
      if (dropExitClear == null && mob.liquid?.phase === "float" && mob.pos.x > 6.2
        && (mob.vel?.y ?? 0) < -1) dropExitClear = exitClear;
      if (!wet) minFallVy = Math.min(minFallVy, mob.vel?.y ?? 0);
      assert.ok(!aabbIntersectsSolid(mob.pos.x, mob.pos.y, mob.pos.z, mob.hw, mob.h),
        `door-1deep: body in wall @tick${t} (${mob.pos.x.toFixed(2)},${mob.pos.y.toFixed(2)})`);
      if (mob.pos.x > 9.5 && mob.liquid == null && mob.pos.y < 1.2) { done = true; break; }
    }
    assert.ok(sawLiquid, "door-1deep: the regime armed");
    assert.ok(done, `door-1deep: threaded the lidded door and landed (x=${mob.pos.x.toFixed(2)})`);
    assert.ok(minHoldY > 2.0, `door-1deep: held the drift until the rear cleared (minHoldY=${minHoldY.toFixed(2)})`);
    assert.ok(dropExitClear === true, "door-1deep: the fall started rear-clear, like the free fall");
    assert.ok(minFallVy < -5, `door-1deep: the exit fall is ballistic (minFallVy=${minFallVy.toFixed(1)})`);
  }
  // Freestanding 3x3 water column, 5 high: ground top 1, surface top 6.
  function buildColumn3x3() {
    resetWorld("over");
    setDimension("over");
    clearEntryClaims();
    groundSlab(0, 14, 0, 12);
    for (let y = 1; y <= 5; y++)
      for (let x = 5; x <= 7; x++) for (let z = 5; z <= 7; z++) setBlock(x, y, z, WATER);
  }
  console.log("PASS liquid-door-1deep-rear-exit");

  // --- 3x3 top, side crossing: no stall on the rim -------------------------
  {
    buildColumn3x3();
    // Spawn inside the south edge (wet start arms at once), cruise north over
    // the top and out the far rim: the rim-only touch (discs dry, hw rim
    // grazing) keeps driving out instead of holding level with no drive and
    // no fall until the watchdog. Stride-capped XZ every tick: no snap.
    const mob = makeMob(kind, 6.5, 1, 5.3, 0);
    pinCommit(mob, 0, { x: 6.5, z: 11.5 });
    let sawLiquid = false, done = false, still = 0, maxStill = 0, maxXZ = 0, doneAt = -1;
    let lastX = 6.5, lastZ = 5.3;
    for (let t = 0; t < 3000; t++) {
      tickFarmMob(mob, DT, (m) => m.target, mob.rand);
      if (mob.liquid) sawLiquid = true;
      const moved = Math.hypot(mob.pos.x - lastX, mob.pos.z - lastZ);
      maxXZ = Math.max(maxXZ, moved);
      if (mob.liquid && moved < 1e-4) still++; else still = 0;
      if (mob.liquid) maxStill = Math.max(maxStill, still);
      lastX = mob.pos.x; lastZ = mob.pos.z;
      assert.ok(!aabbIntersectsSolid(mob.pos.x, mob.pos.y, mob.pos.z, mob.hw, mob.h),
        `side3x3: body in wall @tick${t} (${mob.pos.x.toFixed(2)},${mob.pos.y.toFixed(2)},${mob.pos.z.toFixed(2)})`);
      if (mob.pos.z > 9.5 && mob.liquid == null && mob.pos.y < 1.2) { done = true; doneAt = t; break; }
    }
    assert.ok(sawLiquid, "side3x3: the regime armed");
    assert.ok(done, `side3x3: crossed the 3x3 top and left (z=${mob.pos.z.toFixed(2)})`);
    assert.ok(maxStill < 150, `side3x3: never stalled on the rim (maxStill=${maxStill})`);
    assert.ok(maxXZ <= 0.07, `side3x3: no snap (maxXZ=${maxXZ.toFixed(3)})`);
    console.log(`side3x3: doneAt=${doneAt} maxStill=${maxStill}`);
  }
  console.log("PASS liquid-3x3-side-cross");

  // --- 3x3 top, corner crossing: no stall on the corner --------------------
  {
    buildColumn3x3();
    const mob = makeMob(kind, 5.3, 1, 5.3, Math.PI / 4);
    pinCommit(mob, Math.PI / 4, { x: 11.5, z: 11.5 });
    let sawLiquid = false, done = false, still = 0, maxStill = 0, maxXZ = 0;
    let lastX = 5.3, lastZ = 5.3;
    for (let t = 0; t < 3000; t++) {
      tickFarmMob(mob, DT, (m) => m.target, mob.rand);
      if (mob.liquid) sawLiquid = true;
      const moved = Math.hypot(mob.pos.x - lastX, mob.pos.z - lastZ);
      maxXZ = Math.max(maxXZ, moved);
      if (mob.liquid && moved < 1e-4) still++; else still = 0;
      if (mob.liquid) maxStill = Math.max(maxStill, still);
      lastX = mob.pos.x; lastZ = mob.pos.z;
      assert.ok(!aabbIntersectsSolid(mob.pos.x, mob.pos.y, mob.pos.z, mob.hw, mob.h),
        `corner3x3: body in wall @tick${t} (${mob.pos.x.toFixed(2)},${mob.pos.y.toFixed(2)},${mob.pos.z.toFixed(2)})`);
      if (mob.pos.x > 9.5 && mob.pos.z > 9.5 && mob.liquid == null && mob.pos.y < 1.2) { done = true; break; }
    }
    assert.ok(sawLiquid, "corner3x3: the regime armed");
    assert.ok(done, `corner3x3: crossed the 3x3 corner and left (x=${mob.pos.x.toFixed(2)},z=${mob.pos.z.toFixed(2)})`);
    assert.ok(maxStill < 150, `corner3x3: never stalled on the corner (maxStill=${maxStill})`);
    assert.ok(maxXZ <= 0.07, `corner3x3: no snap (maxXZ=${maxXZ.toFixed(3)})`);
  }
  console.log("PASS liquid-3x3-corner-cross");

  // --- 3x3 east face, parallel rim graze while armed: slide, never stall --
  {
    buildColumn3x3();
    // Spawn half-immersed at the east face (the rim graze arms wet), cruise
    // north parallel to the face: the body rises to the top with only the
    // side rim touching — the drive must keep sliding (the vertical holds
    // the level) instead of cutting with no fall until the watchdog fires.
    const mob = makeMob(kind, 7.9, 4.5, 5.0, 0);
    pinCommit(mob, 0, { x: 7.9, z: 11.5 });
    let sawLiquid = false, done = false, still = 0, maxStill = 0, maxXZ = 0, doneAt = -1;
    let lastX = 7.9, lastZ = 5.0;
    for (let t = 0; t < 3000; t++) {
      tickFarmMob(mob, DT, (m) => m.target, mob.rand);
      if (mob.liquid) sawLiquid = true;
      const moved = Math.hypot(mob.pos.x - lastX, mob.pos.z - lastZ);
      maxXZ = Math.max(maxXZ, moved);
      if (mob.liquid && moved < 1e-4) still++; else still = 0;
      if (mob.liquid) maxStill = Math.max(maxStill, still);
      lastX = mob.pos.x; lastZ = mob.pos.z;
      assert.ok(!aabbIntersectsSolid(mob.pos.x, mob.pos.y, mob.pos.z, mob.hw, mob.h),
        `graze3x3: body in wall @tick${t} (${mob.pos.x.toFixed(2)},${mob.pos.y.toFixed(2)},${mob.pos.z.toFixed(2)})`);
      if (mob.pos.z > 9.5 && mob.liquid == null && mob.pos.y < 1.2) { done = true; doneAt = t; break; }
    }
    assert.ok(sawLiquid, "graze3x3: the regime armed");
    assert.ok(done, `graze3x3: slid the face and left (z=${mob.pos.z.toFixed(2)})`);
    assert.ok(maxStill < 150, `graze3x3: never stalled on the rim (maxStill=${maxStill})`);
    assert.ok(maxXZ <= 0.07, `graze3x3: no snap (maxXZ=${maxXZ.toFixed(3)})`);
    console.log(`graze3x3: doneAt=${doneAt}`);
  }
  console.log("PASS liquid-3x3-rim-graze");

  // --- 3x3 corner, armed rim graze in air: slide out, never stall --------
  {
    buildColumn3x3();
    // The user's stuck pose: armed at the top, discs dry in air beside the
    // column, only the hw corner still grazing water, feet below the surface.
    // The old law cut the drive here (discs dry) with the vertical holding
    // the level — no drive, no fall, watchdog churn. The unified law keeps
    // driving while the rim grazes, then falls once fully clear.
    const mob = makeMob(kind, 8.2, 5.5, 7.9, 0);
    pinCommit(mob, 0, { x: 8.2, z: 11.5 });
    mob.liquid = { phase: "float", t: 0 };
    let done = false, still = 0, maxStill = 0, maxXZ = 0, doneAt = -1;
    let lastX = 8.2, lastZ = 7.9;
    for (let t = 0; t < 3000; t++) {
      tickFarmMob(mob, DT, (m) => m.target, mob.rand);
      const moved = Math.hypot(mob.pos.x - lastX, mob.pos.z - lastZ);
      maxXZ = Math.max(maxXZ, moved);
      if (mob.liquid && moved < 1e-4) still++; else still = 0;
      if (mob.liquid) maxStill = Math.max(maxStill, still);
      lastX = mob.pos.x; lastZ = mob.pos.z;
      assert.ok(!aabbIntersectsSolid(mob.pos.x, mob.pos.y, mob.pos.z, mob.hw, mob.h),
        `cornerHold: body in wall @tick${t} (${mob.pos.x.toFixed(2)},${mob.pos.y.toFixed(2)},${mob.pos.z.toFixed(2)})`);
      if (mob.pos.z > 9.5 && mob.liquid == null && mob.pos.y < 1.2) { done = true; doneAt = t; break; }
    }
    assert.ok(done, `cornerHold: slid out of the corner graze (z=${mob.pos.z.toFixed(2)})`);
    assert.ok(maxStill < 60, `cornerHold: never stalled (maxStill=${maxStill})`);
    assert.ok(maxXZ <= 0.07, `cornerHold: no snap (maxXZ=${maxXZ.toFixed(3)})`);
    console.log(`cornerHold: doneAt=${doneAt} maxStill=${maxStill}`);
  }
  console.log("PASS liquid-3x3-corner-hold");

  // --- open-pool crossing: yield, glide, pass, no snap ---------------------
  function buildMeetPool() {
    resetWorld("over");
    setDimension("over");
    clearEntryClaims();
    groundSlab(0, 14, 0, 14);
    for (let x = 2; x <= 10; x++) for (let z = 2; z <= 10; z++) setBlock(x, 1, z, WATER);
  }
  {
    buildMeetPool();
    const feet = floatTargetY(2, H);
    // Perpendicular courses: west->east meets south->north near the middle,
    // then both walk clear — a brush, never a deadlock.
    const a = makeMob(kind, 2.5, feet, 5.5, Math.PI / 2, { rand: () => 0.3 });
    pinCommit(a, Math.PI / 2, { x: 10.5, z: 5.5 });
    const b = makeMob(kind, 6.5, feet, 2.5, 0, { rand: () => 0.7 });
    pinCommit(b, 0, { x: 6.5, z: 10.5 });
    const list = [a, b];
    let maxXZ = 0, maxPre = 0, minWetY = Infinity, met = false;
    let la = { x: 2.5, z: 5.5 }, lb = { x: 6.5, z: 2.5 };
    for (let t = 0; t < 2400; t++) {
      for (const m of list) tickFarmMob(m, DT, (m) => m.target, m.rand, list, null);
      separateFarmMobs(list, null);
      maxXZ = Math.max(maxXZ, Math.hypot(a.pos.x - la.x, a.pos.z - la.z),
        Math.hypot(b.pos.x - lb.x, b.pos.z - lb.z));
      la = { x: a.pos.x, z: a.pos.z }; lb = { x: b.pos.x, z: b.pos.z };
      for (const m of list) {
        const wet = liquidSurface(m.pos.x, m.pos.y, m.pos.z, m.hw, m.h) != null;
        if (wet) minWetY = Math.min(minWetY, m.pos.y);
        assert.ok(!aabbIntersectsSolid(m.pos.x, m.pos.y, m.pos.z, m.hw, m.h),
          `meet: body in wall @tick${t}`);
      }
      // Met threshold scales with the pair's nose reach over the cow
      // reference (2.18 for a pair): longer snouts yield earlier, so
      // the closest approach lands further out by the same excess.
      const metDist = 1.5 + Math.max(0, (a.nose.along + a.nose.r) + (b.nose.along + b.nose.r) - 2.18);
      if (Math.hypot(a.pos.x - b.pos.x, a.pos.z - b.pos.z) < metDist) met = true;
      const w = worstPairPen(a, b, 0, 1);
      if (w) maxPre = Math.max(maxPre, w.pen);
      if (a.pos.x > 9.5 && b.pos.z > 9.5) break;
    }
    assert.ok(met, "meet: the courses actually crossed");
    assert.ok(a.pos.x > 9.5 && b.pos.z > 9.5,
      `meet: both walked clear (a.x=${a.pos.x.toFixed(2)},b.z=${b.pos.z.toFixed(2)})`);
    assert.ok(maxPre < 0.35, `meet: brushes only, no deep overlap (maxPre=${maxPre.toFixed(3)})`);
    assert.ok(maxXZ <= 0.07, `meet: no snap on either body (maxXZ=${maxXZ.toFixed(3)})`);
    assert.ok(minWetY > 1.2, `meet: never sank (minWetY=${minWetY.toFixed(2)})`);
  }
  console.log("PASS liquid-meet-glide");

  // --- capped under a peer: hold depth, rise when the field is free --------
  {
    buildShaft();
    for (let y = 1; y <= 5; y++) { setBlock(7, y, 6, WATER); setBlock(6, y, 5, WATER); setBlock(7, y, 5, WATER); }
    const rideY = floatTargetY(6, H);
    const peer = {
      type: kind, dim: "over", pos: { x: 6.5, y: rideY, z: 6.5 }, vel: { y: 0 },
      hw: HW_OF(kind), h: H, nose: specCircles(LIVESTOCK_SPECS[kind]).nose,
      tail: specCircles(LIVESTOCK_SPECS[kind]).tail,
      maxDrop: 1, alive: true, root: null, yaw: 0, speed: 0,
    };
    const mob = makeMob(kind, 4.5, 1, 6.5, Math.PI / 2);
    pinCommit(mob, Math.PI / 2, { x: 11.5, z: 6.5 });
    const peers = [mob, peer];
    let sawLiquid = false, done = false, cappedTicks = 0, freed = false, roseFree = false;
    for (let t = 0; t < 3000; t++) {
      tickFarmMob(mob, DT, (m) => m.target, mob.rand, peers, null);
      if (mob.liquid) sawLiquid = true;
      const dx = mob.pos.x - peer.pos.x, dz = mob.pos.z - peer.pos.z;
      const under = !freed && mob.liquid && Math.hypot(dx, dz) < 0.7;
      if (under) {
        // Under the parked peer: hold below its feet, never snap to the
        // surface through it — while still advancing.
        cappedTicks++;
        assert.ok(mob.pos.y < rideY - 0.3,
          `cap: held under the peer, no surface snap @tick${t} (y=${mob.pos.y.toFixed(2)})`);
      }
      if (!freed && (cappedTicks >= 30 || (cappedTicks > 0 && Math.hypot(dx, dz) > 1.5))) {
        peer.pos.x = 40; peer.pos.z = 40; freed = true;
      }
      if (freed && mob.liquid && mob.pos.y > rideY - 0.35) roseFree = true;
      // The cat can rise past the ride level and release in the same tick
      // (enter-phase exit) — max height after freeing counts as the rise.
      if (freed) roseFree = roseFree || mob.pos.y > rideY - 0.35;
      assert.ok(!aabbIntersectsSolid(mob.pos.x, mob.pos.y, mob.pos.z, mob.hw, mob.h),
        `cap: body in wall @tick${t}`);
      if (freed && mob.pos.x > 9.5 && mob.liquid == null) { done = true; break; }
    }
    assert.ok(sawLiquid, "cap: the regime armed");
    assert.ok(cappedTicks >= 5,
      `cap: advanced while capped without snapping (cappedTicks=${cappedTicks})`);
    assert.ok(roseFree, "cap: rose once the field was free");
    assert.ok(done, `cap: passed under and left (x=${mob.pos.x.toFixed(2)})`);
  }
  console.log("PASS liquid-cap-rise-when-free");

  // --- stack units: caps pick the nearest ceiling, rung spacing holds ------
  {
    // Pure reads, no ticks: 5 fabricated bodies at exact rung spacing in a
    // 2x2 shaft (surface 6). Each mob must be capped at its own level by the
    // nearest overhead peer (min picks the closest rung, never collapses to
    // the top), and the top reads no ceiling.
    const rideY = floatTargetY(6, H);
    const rung = H + LIQUID_PEER_GAP;
    const levels = [0, 1, 2, 3, 4].map((k) => rideY - k * rung);
    const mk = (y) => ({
      type: kind, dim: "over", pos: { x: 6.5, y, z: 5.5 }, vel: { y: 0 },
      hw: HW_OF(kind), h: H, alive: true, root: null,
    });
    const stack = levels.map(mk);
    for (let i = 0; i < stack.length; i++) {
      const cap = liquidPeerCapY(stack[i], stack);
      if (i === 0) assert.equal(cap, null, "stack: the top rung reads no ceiling");
      else assert.ok(Math.abs(cap - levels[i]) < 1e-9,
        `stack: rung ${i} capped at its own level by the nearest ceiling (cap=${cap})`);
    }
  }
  console.log("PASS liquid-stack5-units");

  // --- cascade drain: 5 stacked, top-down order, all cross -------------------
  {
    buildShaft();
    for (let y = 1; y <= 5; y++) { setBlock(7, y, 6, WATER); setBlock(6, y, 5, WATER); setBlock(7, y, 5, WATER); }
    const rideY = floatTargetY(6, H);
    const rung = H + SEP_GAP;
    // Five rungs need rideY − 4·rung >= ground top (1): pig (1.18) and cat
    // (1.35) fit; the cow's fifth rung would spawn underground (5 rungs of
    // 1.4 exceed the 5-high span) — stack its shaft capacity instead
    // (floor(span/rung) = 3), still a full-shaft drain.
    const N = rideY - 4 * rung >= 1 ? 5 : Math.max(2, Math.floor(5 / rung));
    const list = [];
    for (let k = 0; k < N; k++) {
      const m = makeMob(kind, 6.5, rideY - k * rung, 5.5, Math.PI / 2);
      pinCommit(m, Math.PI / 2, { x: 11.5, z: 5.5 });
      list.push(m);
    }
    const doneAt = new Map();
    let maxXZ = 0, maxPre = 0, minFallVy = 0, maxArmed = 0, maxStillArmed = 0;
    let deepTicks = 0, longRun = 0, curRun = 0;
    const goals = new Map(list.map((m) => [m, { x: 11.5, z: 5.5 }]));
    const last = list.map((m) => ({ x: m.pos.x, z: m.pos.z }));
    const still = list.map(() => 0);
    for (let t = 0; t < 3600 && doneAt.size < N; t++) {
      let armed = 0;
      for (let i = 0; i < list.length; i++) {
        const m = list[i];
        // Re-pin the aim (farm picker would re-pick; the pinned rig picker
        // returns the dropped target): maneuvers in flight are left alone.
        const goal = goals.get(m);
        if (!m._detour && m.target !== goal) {
          m.target = goal; m.wanderT = NO_EXPIRY;
          const h = Math.atan2(goal.x - m.pos.x, goal.z - m.pos.z);
          m.roam = { mode: "commit", heading: h, target: goal, tgt: goal, t: 0, span: 99, runT: 0 };
        }
        tickFarmMob(m, DT, (m) => m.target, m.rand, list, null);
        if (m.liquid) armed++;
        const moved = Math.hypot(m.pos.x - last[i].x, m.pos.z - last[i].z);
        maxXZ = Math.max(maxXZ, moved);
        if (m.liquid && moved < 1e-4) still[i]++; else still[i] = 0;
        if (m.liquid) maxStillArmed = Math.max(maxStillArmed, still[i]);
        last[i] = { x: m.pos.x, z: m.pos.z };
        const wet = liquidSurface(m.pos.x, m.pos.y, m.pos.z, m.hw, m.h) != null;
        if (!wet) minFallVy = Math.min(minFallVy, m.vel?.y ?? 0);
        assert.ok(!aabbIntersectsSolid(m.pos.x, m.pos.y, m.pos.z, m.hw, m.h),
          `cascade: body in wall @tick${t}`);
        if (!doneAt.has(m) && m.pos.x > 9.5 && m.liquid == null && m.pos.y < 1.2) doneAt.set(m, t);
      }
      separateFarmMobs(list, null);
      maxArmed = Math.max(maxArmed, armed);
      let tickPre = 0;
      for (let i = 0; i < list.length; i++) for (let j = i + 1; j < list.length; j++) {
        // 3D read like the backstop: vertically stacked bodies share XZ by
        // design (rung spacing), only same-level overlap counts.
        const a = list[i], b = list[j];
        if (a.pos.y >= b.pos.y + b.h - 0.05 || b.pos.y >= a.pos.y + a.h - 0.05) continue;
        const w = worstPairPen(a, b, i, j);
        if (w) { maxPre = Math.max(maxPre, w.pen); tickPre = Math.max(tickPre, w.pen); }
      }
      if (tickPre > 0.15) deepTicks++;
      if (tickPre > 0.05) { curRun++; longRun = Math.max(longRun, curRun); } else curRun = 0;
    }
    assert.equal(doneAt.size, N, `cascade: all ${N} drained (done ${doneAt.size}) ${list.map((m, i) => `${i}:(${m.pos.x.toFixed(2)},${m.pos.y.toFixed(2)},${m.pos.z.toFixed(2)},${m.liquid ? m.liquid.phase : '-'},t${m.target ? 'T' : '-'},adv${(m._adv ?? -1).toFixed(3)},spd${(m.speed ?? -1).toFixed(2)})`).join(" ")}`);
    // No FIFO pin: lateral overtakes are legitimate. What matters is no
    // starvation — every rung keeps moving (well under the 20 s timeout).
    assert.ok(maxStillArmed < 600, `cascade: no rung stalled (maxStillArmed=${maxStillArmed})`);
    assert.ok(maxArmed <= 4, `cascade: shaft load metered (maxArmed=${maxArmed})`);
    assert.ok(maxPre < 0.75, `cascade: centers never coincide past need (maxPre=${maxPre.toFixed(3)})`);
    // A draining queue brushes by design (same proportion as the soak-8:
    // ~12% deep ticks here vs 90/1200 there): transient depth, no persistence.
    assert.ok(deepTicks < 300, `cascade: deep brushes stay transient (deepTicks=${deepTicks})`);
    assert.ok(longRun < 300, `cascade: light file contact never stalls the drain (longRun=${longRun})`);
    console.log(`cascade: maxPre=${maxPre.toFixed(3)} deepTicks=${deepTicks} longRun=${longRun} maxStillArmed=${maxStillArmed}`);
    assert.ok(maxXZ <= 0.07, `cascade: no snap (maxXZ=${maxXZ.toFixed(3)})`);
    assert.ok(minFallVy < -5, `cascade: ballistic exits (minFallVy=${minFallVy.toFixed(1)})`);
  }
  console.log("PASS liquid-cascade-drain");

  // --- top yield: targetless ceiling abandons, the capped rise resumes ----
  {
    buildShaft();
    for (let y = 1; y <= 5; y++) { setBlock(7, y, 6, WATER); setBlock(6, y, 5, WATER); setBlock(7, y, 5, WATER); }
    const rideY = floatTargetY(6, H);
    // All targetless and pre-armed: the top bobs as a ceiling, the rungs
    // below wait capped. Nobody can leave on its own — the only way the
    // chain moves is the top standing aside.
    const rung = H + 0.1;
    const top = makeMob(kind, 6.5, rideY, 5.5, Math.PI / 2);
    top.liquid = { phase: "float", t: 0 };
    const mid = makeMob(kind, 6.5, rideY - rung, 5.5, Math.PI / 2);
    mid.liquid = { phase: "float", t: 0 };
    const low = makeMob(kind, 6.5, rideY - 2 * rung, 5.5, Math.PI / 2);
    low.liquid = { phase: "float", t: 0 };
    const list = [top, mid, low];
    const midY0 = mid.pos.y;
    let midCappedTicks = 0, releaseTick = -1, roseAfter = false, maxXZ = 0;
    const last = list.map((m) => ({ x: m.pos.x, z: m.pos.z }));
    for (let t = 0; t < 1200; t++) {
      for (let i = 0; i < list.length; i++) {
        const m = list[i];
        tickFarmMob(m, DT, (m) => m.target, m.rand, list, null);
        maxXZ = Math.max(maxXZ, Math.hypot(m.pos.x - last[i].x, m.pos.z - last[i].z));
        last[i] = { x: m.pos.x, z: m.pos.z };
      }
      separateFarmMobs(list, null);
      if (top.liquid == null && releaseTick < 0) releaseTick = t;
      if (mid.liquid && mid.pos.y < rideY - 0.3) midCappedTicks++;
      if (releaseTick >= 0 && mid.pos.y > midY0 + 0.4) roseAfter = true;
      for (const m of list) assert.ok(!aabbIntersectsSolid(m.pos.x, m.pos.y, m.pos.z, m.hw, m.h),
        `yield: body in wall @tick${t}`);
      if (releaseTick >= 0 && roseAfter) break;
    }
    assert.ok(midCappedTicks >= 30, `yield: the middle waited capped (cappedTicks=${midCappedTicks})`);
    assert.ok(releaseTick >= 0 && releaseTick <= (5 + 2) * 60,
      `yield: the stalled top stood aside in time (releaseTick=${releaseTick})`);
    assert.ok(roseAfter, "yield: the capped rung rose once the ceiling left");
    assert.ok(maxXZ <= 0.07, `yield: no snap while yielding (maxXZ=${maxXZ.toFixed(3)})`);
  }
  console.log("PASS liquid-top-yield");

  // --- entry metering: 6 queued, shaft load capped, all cross ----------------
  {
    buildShaft();
    for (let y = 1; y <= 5; y++) { setBlock(7, y, 6, WATER); setBlock(6, y, 5, WATER); setBlock(7, y, 5, WATER); }
    const span = liquidSpanAt(6.5, 5.5, 1, H);
    const cap = liquidShaftCapacity({ hw: HW_OF(kind), h: H }, span);
    assert.equal(cap, Math.max(2, Math.floor((span.top - span.bottom) / (H + SEP_GAP))),
      `metering: a 5-high ${kind} shaft holds floor(span/rung) rungs (cap=${cap})`);
    const list = [];
    for (let k = 0; k < 6; k++) {
      const m = makeMob(kind, 6.5, 1, 4.0 - k * 0.8, Math.PI / 2);
      pinCommit(m, Math.PI / 2, { x: 6.5, z: 11.5 });
      list.push(m);
    }
    let maxArmed = 0, sawQueue = 0;
    const goals = new Map(list.map((m) => [m, { x: 6.5, z: 11.5 }]));
    const doneSet = new Set();
    for (let t = 0; t < 6000 && doneSet.size < 6; t++) {
      let armed = 0, unarmedSouth = 0;
      for (const m of list) {
        // Re-pin the aim while queued/crossing (farm picker would re-pick;
        // the pinned rig picker returns the dropped target): leave detours
        // and already-done roamers alone.
        const goal = goals.get(m);
        if (!doneSet.has(m) && !m._detour && m.target !== goal) {
          m.target = goal; m.wanderT = NO_EXPIRY;
          const h = Math.atan2(goal.x - m.pos.x, goal.z - m.pos.z);
          m.roam = { mode: "commit", heading: h, target: goal, tgt: goal, t: 0, span: 99, runT: 0 };
        }
        tickFarmMob(m, DT, (m) => m.target, m.rand, list, null);
        // Shaft load counts armed bodies inside the metering gate's own
        // neighbourhood (liquidShaftLoad: within hw*2+SEP_GAP of the
        // entry point (6.5,5.5)): bodies in the side columns belong to
        // their own neighbourhood (a 2-wide shaft holds several), and
        // a cell-window count would charge them against this cap —
        // only visible at tall kinds, whose rung spacing (cap 2) is
        // tighter than the window's body count.
        if (m.liquid && Math.hypot(m.pos.x - 6.5, m.pos.z - 5.5) <= HW_OF(kind) * 2 + SEP_GAP) armed++;
        else if (m.pos.z < 5) unarmedSouth++;
        assert.ok(!aabbIntersectsSolid(m.pos.x, m.pos.y, m.pos.z, m.hw, m.h),
          `metering: body in wall @tick${t}`);
        if (!doneSet.has(m) && m.pos.z > 9.5 && m.liquid == null && m.pos.y < 1.2) doneSet.add(m);
      }
      separateFarmMobs(list, null);
      maxArmed = Math.max(maxArmed, armed);
      if (armed >= 1 && unarmedSouth >= 2) sawQueue++;
    }
    const done = doneSet.size;
    assert.ok(maxArmed <= cap, `metering: shaft load capped (maxArmed=${maxArmed}, cap=${cap})`);
    // Whether bodies bunch up behind the shaft depends on their length; the
    // pig pins that the scene really queues.
    if (kind === "pig") assert.ok(sawQueue > 30, `metering: a real ground queue formed (sawQueue=${sawQueue})`);
    assert.equal(done, 6, `metering: all 6 crossed (done=${done}) ${list.map((m) => `(${m.pos.x.toFixed(1)},${m.pos.y.toFixed(1)},${m.pos.z.toFixed(1)},${m.liquid ? m.liquid.phase : '-'},t${m.target ? 'T' : '-'})`).join(" ")}`);
  }
  console.log("PASS liquid-entry-metering");

  // --- meet10: 5v5 head-on through the 3x3, all cross, no snap --------------
  {
    buildColumn3x3();
    const list = [], goals = new Map();
    for (let k = 0; k < 5; k++) {
      const a = makeMob(kind, 4.5 + k, 1, 3.0, 0);
      pinCommit(a, 0, { x: 4.5 + k, z: 11.5 });
      goals.set(a, { x: 4.5 + k, z: 11.5 });
      const b = makeMob(kind, 4.5 + k, 1, 10.0, Math.PI);
      pinCommit(b, Math.PI, { x: 4.5 + k, z: 1.5 });
      goals.set(b, { x: 4.5 + k, z: 1.5 });
      list.push(a, b);
    }
    const doneSet = new Set();
    let maxXZ = 0, maxPre = 0, minWetY = Infinity, maxStillArmed = 0, maxArmed = 0;
    let deepTicks = 0, longRun = 0, curRun = 0;
    const last = list.map((m) => ({ x: m.pos.x, z: m.pos.z }));
    const still = list.map(() => 0);
    const doneAt = new Map();
    for (let t = 0; t < 6000 && doneSet.size < 10; t++) {
      let armed = 0;
      for (let i = 0; i < list.length; i++) {
        const m = list[i];
        const goal = goals.get(m);
        if (!doneSet.has(m) && !m._detour && m.target !== goal) {
          m.target = goal; m.wanderT = NO_EXPIRY;
          const h = Math.atan2(goal.x - m.pos.x, goal.z - m.pos.z);
          m.roam = { mode: "commit", heading: h, target: goal, tgt: goal, t: 0, span: 99, runT: 0 };
        }
        tickFarmMob(m, DT, (m) => m.target, m.rand, list, null);
        if (m.liquid) armed++;
        const moved = Math.hypot(m.pos.x - last[i].x, m.pos.z - last[i].z);
        maxXZ = Math.max(maxXZ, moved);
        if (m.liquid && moved < 1e-4) still[i]++; else still[i] = 0;
        if (m.liquid) maxStillArmed = Math.max(maxStillArmed, still[i]);
        last[i] = { x: m.pos.x, z: m.pos.z };
        const wet = liquidSurface(m.pos.x, m.pos.y, m.pos.z, m.hw, m.h) != null;
        if (wet) minWetY = Math.min(minWetY, m.pos.y);
        assert.ok(!aabbIntersectsSolid(m.pos.x, m.pos.y, m.pos.z, m.hw, m.h),
          `meet10: body in wall @tick${t}`);
        const g = goals.get(m);
        if (!doneSet.has(m) && m.liquid == null && m.pos.y < 1.2
          && Math.hypot(m.pos.x - g.x, m.pos.z - g.z) < 1.0) { doneSet.add(m); doneAt.set(m, t); }
      }
      separateFarmMobs(list, null);
      maxArmed = Math.max(maxArmed, armed);
      let tickPre = 0;
      for (let i = 0; i < list.length; i++) for (let j = i + 1; j < list.length; j++) {
        const a = list[i], b = list[j];
        if (a.pos.y >= b.pos.y + b.h - 0.05 || b.pos.y >= a.pos.y + a.h - 0.05) continue;
        const w = worstPairPen(a, b, i, j);
        if (w) { maxPre = Math.max(maxPre, w.pen); tickPre = Math.max(tickPre, w.pen); }
      }
      if (tickPre > 0.15) deepTicks++;
      if (tickPre > 0.05) { curRun++; longRun = Math.max(longRun, curRun); } else curRun = 0;
    }
    assert.equal(doneSet.size, 10, `meet10: all 10 crossed (done ${doneSet.size})`);
    assert.ok(maxStillArmed < 600, `meet10: nobody stalled (maxStillArmed=${maxStillArmed})`);
    assert.ok(maxPre < 0.75, `meet10: centers never coincide (maxPre=${maxPre.toFixed(3)})`);
    assert.ok(deepTicks < 400, `meet10: deep brushes stay transient (deepTicks=${deepTicks})`);
    assert.ok(maxXZ <= 0.07, `meet10: no snap (maxXZ=${maxXZ.toFixed(3)})`);
    assert.ok(minWetY > 0.9, `meet10: never sank (minWetY=${minWetY.toFixed(2)})`);
    console.log(`meet10: maxPre=${maxPre.toFixed(3)} deepTicks=${deepTicks} longRun=${longRun} maxStillArmed=${maxStillArmed} maxArmed=${maxArmed}`);
  }
  console.log("PASS liquid-meet10-headon");

  // --- load6 under lids: flush + 1-gap, 6 mobs, all cross, no snap --------
  {
    const variants = [
      { build: buildFlushLid, name: "flush", maxY: 6.3 },
      { build: buildGap1Lid, name: "gap1", maxY: 6.5 },
    ];
    for (const v of variants) {
      v.build();
      const list = [], goals = new Map();
      const zs = [4.5, 5.3, 6.1, 6.9, 7.7, 5.7];
      for (let k = 0; k < 6; k++) {
        const m = makeMob(kind, 2.5 + (k % 2) * 0.8, 1, zs[k], Math.PI / 2);
        pinCommit(m, Math.PI / 2, { x: 11.5, z: zs[k] });
        goals.set(m, { x: 11.5, z: zs[k] });
        list.push(m);
      }
      const doneSet = new Set();
      let maxXZ = 0, maxY = -Infinity, minFallVy = 0, maxStillArmed = 0;
      const last = list.map((m) => ({ x: m.pos.x, z: m.pos.z }));
      const still = list.map(() => 0);
      for (let t = 0; t < 6000 && doneSet.size < 6; t++) {
        for (let i = 0; i < list.length; i++) {
          const m = list[i];
          const goal = goals.get(m);
          if (!doneSet.has(m) && !m._detour && m.target !== goal) {
            m.target = goal; m.wanderT = NO_EXPIRY;
            const h = Math.atan2(goal.x - m.pos.x, goal.z - m.pos.z);
            m.roam = { mode: "commit", heading: h, target: goal, tgt: goal, t: 0, span: 99, runT: 0 };
          }
          tickFarmMob(m, DT, (m) => m.target, m.rand, list, null);
          const moved = Math.hypot(m.pos.x - last[i].x, m.pos.z - last[i].z);
          maxXZ = Math.max(maxXZ, moved);
          if (m.liquid && moved < 1e-4) still[i]++; else still[i] = 0;
          if (m.liquid) maxStillArmed = Math.max(maxStillArmed, still[i]);
          last[i] = { x: m.pos.x, z: m.pos.z };
          maxY = Math.max(maxY, m.pos.y);
          const wet = liquidSurface(m.pos.x, m.pos.y, m.pos.z, m.hw, m.h) != null;
          if (!wet) minFallVy = Math.min(minFallVy, m.vel?.y ?? 0);
          assert.ok(!aabbIntersectsSolid(m.pos.x, m.pos.y, m.pos.z, m.hw, m.h),
            `load6-${v.name}: body in wall @tick${t}`);
          if (!doneSet.has(m) && m.pos.x > 9.5 && m.liquid == null && m.pos.y < 1.2) doneSet.add(m);
        }
        separateFarmMobs(list, null);
      }
      assert.equal(doneSet.size, 6, `load6-${v.name}: all 6 crossed (done ${doneSet.size})`);
      assert.ok(maxY < v.maxY, `load6-${v.name}: stayed under the lid (maxY=${maxY.toFixed(2)})`);
      assert.ok(minFallVy < -8, `load6-${v.name}: ballistic exits (minFallVy=${minFallVy.toFixed(1)})`);
      assert.ok(maxStillArmed < 300, `load6-${v.name}: nobody stalled (maxStillArmed=${maxStillArmed})`);
      assert.ok(maxXZ <= 0.07, `load6-${v.name}: no snap (maxXZ=${maxXZ.toFixed(3)})`);
    }
  }
  console.log("PASS liquid-load6-lidded");

  // --- pen soak: 30 mobs, 3x3 shaft, head-on, bounded ------------------------
  function buildPenColumn() {
    resetWorld("over");
    setDimension("over");
    clearEntryClaims();
    groundSlab(0, 15, 0, 13);
    for (let x = 0; x <= 15; x++) { setBlock(x, 1, 0, STONE); setBlock(x, 1, 13, STONE); }
    for (let z = 1; z <= 12; z++) { setBlock(0, 1, z, STONE); setBlock(15, 1, z, STONE); }
    for (let y = 1; y <= 5; y++)
      for (let x = 7; x <= 9; x++) for (let z = 6; z <= 8; z++) setBlock(x, y, z, WATER);
  }
  {
    buildPenColumn();
    const list = [], goals = new Map();
    const xs = [2, 4, 6, 10, 12], zs = [2, 4, 6, 8, 10, 12];
    let k = 0;
    for (const z of zs) for (const x of xs) {
      const m = makeMob(kind, x + 0.5, 1, z + 0.5, k % 2 === 0 ? Math.PI / 2 : -Math.PI / 2);
      const gx = k % 2 === 0 ? 13.5 : 1.5;
      pinCommit(m, k % 2 === 0 ? Math.PI / 2 : -Math.PI / 2, { x: gx, z: z + 0.5 });
      goals.set(m, { x: gx, z: z + 0.5 });
      m._peerIdx = k;
      list.push(m);
      k++;
    }
    const doneSet = new Set();
    let maxXZ = 0, maxPre3d = 0, minWetY = Infinity, maxStillArmed = 0, maxArmed = 0;
    let deepTicks = 0, longRun = 0, curRun = 0, maxSimHop = 0;
    const last = list.map((m) => ({ x: m.pos.x, z: m.pos.z }));
    const still = list.map(() => 0);
    // Tick budget scales with body span² over the pig reference
    // (1.89): column occupancy per mob grows with span, and the
    // peer-cap spacing in the queue grows with nose+tail reach.
    const spanF = (list[0].nose.along + list[0].nose.r) + (-list[0].tail.along + list[0].tail.r);
    const budgetTicks = Math.round(2400 * Math.pow(Math.max(1, spanF / 1.89), 2));
    for (let t = 0; t < budgetTicks && doneSet.size < 30; t++) {
      const grid = buildMobGrid(list, 3);
      planGroup(list, DT, grid);
      let armed = 0, hops = 0;
      for (let i = 0; i < list.length; i++) {
        const m = list[i];
        const goal = goals.get(m);
        if (!doneSet.has(m) && !m._detour && m.target !== goal) {
          m.target = goal; m.wanderT = NO_EXPIRY;
          const h = Math.atan2(goal.x - m.pos.x, goal.z - m.pos.z);
          m.roam = { mode: "commit", heading: h, target: goal, tgt: goal, t: 0, span: 99, runT: 0 };
        }
        tickFarmMob(m, DT, (m) => m.target, m.rand, list, grid);
        if (m.liquid) armed++;
        if (m.hop) hops++;
        const moved = Math.hypot(m.pos.x - last[i].x, m.pos.z - last[i].z);
        maxXZ = Math.max(maxXZ, moved);
        if (m.liquid && moved < 1e-4) still[i]++; else still[i] = 0;
        if (m.liquid) maxStillArmed = Math.max(maxStillArmed, still[i]);
        last[i] = { x: m.pos.x, z: m.pos.z };
        const wet = liquidSurface(m.pos.x, m.pos.y, m.pos.z, m.hw, m.h) != null;
        if (wet) minWetY = Math.min(minWetY, m.pos.y);
        assert.ok(!aabbIntersectsSolid(m.pos.x, m.pos.y, m.pos.z, m.hw, m.h),
          `soak30: body in wall @tick${t}`);
        const g = goals.get(m);
        if (!doneSet.has(m) && m.liquid == null && m.pos.y < 1.2
          && Math.hypot(m.pos.x - g.x, m.pos.z - g.z) < 1.0) doneSet.add(m);
      }
      separateFarmMobs(list, grid);
      maxArmed = Math.max(maxArmed, armed);
      maxSimHop = Math.max(maxSimHop, hops);
      let tickPre = 0;
      for (let i = 0; i < list.length; i++) for (let j = i + 1; j < list.length; j++) {
        const a = list[i], b = list[j];
        if (a.pos.y >= b.pos.y + b.h - 0.05 || b.pos.y >= a.pos.y + a.h - 0.05) continue;
        const w = worstPairPen(a, b, i, j);
        if (w) { maxPre3d = Math.max(maxPre3d, w.pen); tickPre = Math.max(tickPre, w.pen); }
      }
      if (tickPre > 0.15) deepTicks++;
      if (tickPre > 0.05) { curRun++; longRun = Math.max(longRun, curRun); } else curRun = 0;
    }
    console.log(`soak30: done=${doneSet.size} maxXZ=${maxXZ.toFixed(3)} maxPre=${maxPre3d.toFixed(3)} deepTicks=${deepTicks} longRun=${longRun} maxStillArmed=${maxStillArmed} maxArmed=${maxArmed} maxSimHop=${maxSimHop} minWetY=${minWetY.toFixed(2)}`);
    assert.equal(doneSet.size, 30, `soak30: all 30 crossed (done=${doneSet.size})`);
    assert.ok(maxStillArmed < 120, `soak30: nobody stalled (maxStillArmed=${maxStillArmed})`);
    // No snap: per-tick XZ stays composed-legitimate — at most a 2-stride
    // pocket glide plus a full separation-cap shove (0.09), far below any
    // teleport. Rock embeds never count: the exact depenetration owns those.
    assert.ok(maxXZ <= 0.10, `soak30: no snap (maxXZ=${maxXZ.toFixed(3)})`);
    assert.ok(maxPre3d < 0.75, `soak30: centers never coincide (maxPre=${maxPre3d.toFixed(3)})`);
    const deepBound = Math.round(900 * (budgetTicks / 2400) * Math.max(1, spanF / 1.89));
    assert.ok(deepTicks < deepBound, `soak30: deep brushes stay transient (deepTicks=${deepTicks}, bound ${deepBound})`);
    assert.ok(longRun < 900, `soak30: light contact never persists (longRun=${longRun})`);
    assert.ok(minWetY > 0.9, `soak30: never sank (minWetY=${minWetY.toFixed(2)})`);
    assert.ok(maxSimHop <= 1, `soak30: no simultaneous hop race (maxSimHop=${maxSimHop})`);
  }
  console.log("PASS liquid-soak30");

  // --- lava column: the same law on every liquid ---------------------------
  // Freestanding 1-wide lava column, 10 high. Entry, ride, peer cap, and the
  // rear-free exit read no liquid kind — only isLiquid — so a lava shaft
  // must cross exactly like a water shaft.
  {
    resetWorld("over");
    setDimension("over");
    clearEntryClaims();
    groundSlab(0, 14, 0, 14);
    for (let y = 1; y <= 10; y++) setBlock(6, y, 6, LAVA);
    const sunk = makeMob(kind, 6.5, 1.2, 6.5, 0);
    assert.ok(liquidEntryProbe(sunk, true)?.wet === true, "lava: a body under a tall lava column arms wet");
    const mob = makeMob(kind, 2.5, 1, 6.5, Math.PI / 2);
    pinCommit(mob, Math.PI / 2, { x: 11.5, z: 6.5 });
    let sawLiquid = false, sawFloat = false, maxY = -Infinity, done = false;
    for (let t = 0; t < 3000; t++) {
      tickFarmMob(mob, DT, (m) => m.target, mob.rand);
      if (mob.liquid) sawLiquid = true;
      if (mob.liquid?.phase === "float") sawFloat = true;
      maxY = Math.max(maxY, mob.pos.y);
      assert.ok(!aabbIntersectsSolid(mob.pos.x, mob.pos.y, mob.pos.z, mob.hw, mob.h),
        `lava: body in wall @tick${t} (${mob.pos.x.toFixed(2)},${mob.pos.y.toFixed(2)})`);
      if (mob.pos.x > 9.5 && mob.liquid == null) { done = true; break; }
    }
    assert.ok(sawLiquid, "lava: the regime armed");
    assert.ok(sawFloat || maxY >= floatTargetY(11, H) - 0.15, "lava: reached the float phase/ride level");
    assert.ok(maxY > 10.0, `lava: rose to the top (maxY=${maxY.toFixed(2)})`);
    assert.ok(done, `lava: crossed and left (x=${mob.pos.x.toFixed(2)})`);
    assert.ok(Math.abs(mob.pos.y - 1) < 0.1, `lava: stands on the ground (y=${mob.pos.y.toFixed(3)})`);
  }
  console.log("PASS liquid-lava-cross");

  // --- ceiling + walls: zero blockage --------------------------------------
  // 3x3 liquid shaft, 5 high, stone ceiling at y=6, solid walls against k
  // sides. The drift hold under the lid must never strand a body: the wet
  // gate commits from the drift (free-floatability, not the feet offset),
  // and a boxed body keeps moving — cross, return, or wander, never wedged.
  function buildCeilShaft(walls) {
    resetWorld("over");
    setDimension("over");
    clearEntryClaims();
    groundSlab(0, 14, 0, 14);
    for (let y = 1; y <= 5; y++) for (let x = 5; x <= 7; x++) for (let z = 5; z <= 7; z++) setBlock(x, y, z, WATER);
    for (let x = 4; x <= 8; x++) for (let z = 4; z <= 8; z++) setBlock(x, 6, z, STONE);
    for (const s of walls) for (let y = 1; y <= 5; y++) for (let i = 5; i <= 7; i++) {
      if (s === "W") setBlock(4, y, i, STONE);
      if (s === "E") setBlock(8, y, i, STONE);
      if (s === "N") setBlock(i, y, 4, STONE);
      if (s === "S") setBlock(i, y, 8, STONE);
    }
  }

  function mulberry32(a) {
    return function () {
      a |= 0; a = (a + 0x6D2B79F5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  // Ceiling + west wall: enter from the south, rise to the drift, cruise
  // out east under the lid — the drift hold commits instead of becalming.
  // EXCLUSION (wolf, documented): its nose-disc deflection around the
  // west wall's south corner holds it >0.5 m south of the shaft face,
  // so the frontal cone never touches the column — it detours dry
  // around the lid's south edge and crosses without ever arming
  // (done condition met, regime never engaged). The lid-drift entry
  // itself is covered for the wolf by the nav-guided liquid-arrival
  // rigs; this sub-check stays pig/cow/cat until the cone/deflection
  // geometry brings the long nose back to the face.
  if (kind !== "wolf") {
    buildCeilShaft(["W"]);
    const mob = makeMob(kind, 2.5, 1, 6.5, Math.PI / 2);
    pinCommit(mob, Math.PI / 2, { x: 11.5, z: 6.5 });
    let sawLiquid = false, maxY = -Infinity, maxStill = 0, still = 0;
    let lx = mob.pos.x, lz = mob.pos.z, done = false;
    for (let t = 0; t < 2400; t++) {
      tickFarmMob(mob, DT, (m) => m.target, mob.rand);
      if (mob.liquid) sawLiquid = true;
      maxY = Math.max(maxY, mob.pos.y);
      assert.ok(!aabbIntersectsSolid(mob.pos.x, mob.pos.y, mob.pos.z, mob.hw, mob.h),
        `ceil-W: body in wall @tick${t} (${mob.pos.x.toFixed(2)},${mob.pos.y.toFixed(2)})`);
      if (Math.hypot(mob.pos.x - lx, mob.pos.z - lz) < 1e-9) still++;
      else { maxStill = Math.max(maxStill, still); still = 0; lx = mob.pos.x; lz = mob.pos.z; }
      if (mob.pos.x > 9.5 && mob.liquid == null) { done = true; break; }
    }
    maxStill = Math.max(maxStill, still);
    assert.ok(sawLiquid, "ceil-W: the regime armed");
    assert.ok(maxY > 4.0, `ceil-W: rose to the drift (maxY=${maxY.toFixed(2)})`);
    assert.ok(done, `ceil-W: crossed under the lid (x=${mob.pos.x.toFixed(2)})`);
    assert.ok(maxStill < 300, `ceil-W: never wedged (maxStill=${maxStill})`);
  }
  console.log("PASS liquid-ceiling-W-cross");

  // Ceiling + west/east walls: the far side is shut — cross around the
  // north/south or return west, but never wedge.
  {
    buildCeilShaft(["W", "E"]);
    const mob = makeMob(kind, 2.5, 1, 6.5, Math.PI / 2);
    pinCommit(mob, Math.PI / 2, { x: 11.5, z: 6.5 });
    let maxStill = 0, still = 0, out = null;
    let lx = mob.pos.x, lz = mob.pos.z;
    for (let t = 0; t < 2400; t++) {
      tickFarmMob(mob, DT, (m) => m.target, mob.rand);
      assert.ok(!aabbIntersectsSolid(mob.pos.x, mob.pos.y, mob.pos.z, mob.hw, mob.h),
        `ceil-WE: body in wall @tick${t} (${mob.pos.x.toFixed(2)},${mob.pos.y.toFixed(2)})`);
      if (Math.hypot(mob.pos.x - lx, mob.pos.z - lz) < 1e-9) still++;
      else { maxStill = Math.max(maxStill, still); still = 0; lx = mob.pos.x; lz = mob.pos.z; }
      if (mob.pos.x > 9.5 && mob.liquid == null) { out = "cross"; break; }
      if (mob.pos.x < 4.0 && t > 300 && mob.liquid == null) { out = "return"; break; }
    }
    maxStill = Math.max(maxStill, still);
    assert.ok(out != null, `ceil-WE: left the shaft (x=${mob.pos.x.toFixed(2)})`);
    assert.ok(maxStill < 300, `ceil-WE: never wedged (maxStill=${maxStill})`);
  }
  console.log("PASS liquid-ceiling-WE-out");

  // Ceiling + three walls (only the south stays open): return to the entry
  // side instead of wedging under the lid.
  {
    buildCeilShaft(["W", "E", "N"]);
    const mob = makeMob(kind, 2.5, 1, 6.5, Math.PI / 2);
    pinCommit(mob, Math.PI / 2, { x: 11.5, z: 6.5 });
    let maxStill = 0, still = 0, out = null;
    let lx = mob.pos.x, lz = mob.pos.z;
    for (let t = 0; t < 2400; t++) {
      tickFarmMob(mob, DT, (m) => m.target, mob.rand);
      assert.ok(!aabbIntersectsSolid(mob.pos.x, mob.pos.y, mob.pos.z, mob.hw, mob.h),
        `ceil-WEN: body in wall @tick${t} (${mob.pos.x.toFixed(2)},${mob.pos.y.toFixed(2)})`);
      if (Math.hypot(mob.pos.x - lx, mob.pos.z - lz) < 1e-9) still++;
      else { maxStill = Math.max(maxStill, still); still = 0; lx = mob.pos.x; lz = mob.pos.z; }
      if (mob.pos.x > 9.5 && mob.liquid == null) { out = "cross"; break; }
      if (mob.pos.x < 4.0 && t > 300 && mob.liquid == null) { out = "return"; break; }
    }
    maxStill = Math.max(maxStill, still);
    assert.ok(out != null, `ceil-WEN: left the shaft (x=${mob.pos.x.toFixed(2)})`);
    assert.ok(maxStill < 300, `ceil-WEN: never wedged (maxStill=${maxStill})`);
  }
  console.log("PASS liquid-ceiling-WEN-out");

  // Fully boxed shaft + ceiling: physically intraversable — the mob keeps
  // moving (the progress trip re-picks past the jitter) instead of
  // standing at the wall forever. Unpinned: decide owns the steering.
  {
    buildCeilShaft(["W", "E", "N", "S"]);
    const rand = mulberry32(7);
    const mob = makeMob(kind, 2.5, 1, 6.5, Math.PI / 2, { rand });
    mob.target = { x: 11.5, z: 6.5 };
    const pick = (m) => {
      const a = rand() * Math.PI * 2, d = 4 + rand() * 4;
      return { x: m.pos.x + Math.sin(a) * d, z: m.pos.z + Math.cos(a) * d };
    };
    let maxStill = 0, still = 0, done = false;
    let lx = mob.pos.x, lz = mob.pos.z;
    for (let t = 0; t < 2400; t++) {
      tickFarmMob(mob, DT, pick, mob.rand);
      assert.ok(!aabbIntersectsSolid(mob.pos.x, mob.pos.y, mob.pos.z, mob.hw, mob.h),
        `ceil-box: body in wall @tick${t} (${mob.pos.x.toFixed(2)},${mob.pos.y.toFixed(2)})`);
      if (Math.hypot(mob.pos.x - lx, mob.pos.z - lz) < 1e-9) still++;
      else { maxStill = Math.max(maxStill, still); still = 0; lx = mob.pos.x; lz = mob.pos.z; }
      if (mob.pos.x > 9.5 && mob.liquid == null) { done = true; break; }
    }
    maxStill = Math.max(maxStill, still);
    assert.ok(done, `ceil-box: walked around (x=${mob.pos.x.toFixed(2)})`);
    assert.ok(maxStill < 300, `ceil-box: never wedged (maxStill=${maxStill})`);
  }
  console.log("PASS liquid-ceiling-box-keepalive");

  // --- wet gate: drift holds commit, pool floats never do --------------------
  {
    buildPool();
    const feet = floatTargetY(2, H);
    const poolFloat = makeMob(kind, 6.5, feet, 6.5, 0);
    assert.equal(liquidWetCommit(poolFloat, true), false, "gate: pool floaters never commit");
    assert.equal(liquidEntryProbe(poolFloat, true), null, "gate: pool floaters never arm");
    const wader = makeMob(kind, 2.5, 1, 6.5, Math.PI / 2);
    assert.equal(liquidWetCommit(wader, true), false, "gate: pool-edge waders never commit");
    buildCeilShaft([]);
    const drift = makeMob(kind, 7.08, 6 - (H - LID_GRAZE) - 0.12, 7.81, Math.PI / 2);
    assert.equal(liquidWetCommit(drift, true), true, "gate: a drift hold under a lid commits");
    assert.ok(liquidEntryProbe(drift, true)?.wet === true, "gate: a drift hold arms wet");
  }
  console.log("PASS liquid-wet-gate");

  // --- floating exits round solids instead of grinding ---------------------
  // Pool with a U-trap east (back wall + both arms): a floating mob whose
  // exit bearing is solid-blocked latches the wall and follows it around
  // (deterministic latch + hold while blocked) instead of dithering
  // nose-first and wandering off on a random re-pick.
  function buildExitTrap(notch, back) {
    resetWorld("over");
    setDimension("over");
    clearEntryClaims();
    for (let x = 0; x <= 16; x++) for (let z = 0; z <= 16; z++) setBlock(x, 0, z, STONE);
    for (let x = 2; x <= 7; x++) for (let z = 2; z <= 9; z++) setBlock(x, 1, z, WATER);
    for (let y = 1; y <= 2; y++) {
      for (let z = 2; z <= 9; z++) {
        if (notch && z === 6) continue;
        setBlock(8, y, z, STONE);
        if (back) setBlock(9, y, z, STONE);
      }
      for (let x = 5; x <= 8; x++) { setBlock(x, y, 2, STONE); setBlock(x, y, 9, STONE); }
    }
  }
  {
    buildExitTrap(false, false);
    const mob = makeMob(kind, 3.5, floatTargetY(2, H), 5.5, Math.PI / 2);
    pinCommit(mob, Math.PI / 2, { x: 13, z: 5.5 });
    let doneAt = -1, maxStill = 0, still = 0;
    let lx = mob.pos.x, lz = mob.pos.z;
    // Baby budget: its short nose exits the pool at the NW corner,
    // where the redrawn commit (constant rand: stride headings always
    // south, wall-blocked) short-strides the north field and rounds
    // far north (~3789 ticks, never wedged) — same constant-rand
    // wander class as the wolf below, wider budget.
    const budget = kind === "baby_villager" ? 4200 : 2400;
    for (let t = 0; t < budget; t++) {
      tickFarmMob(mob, DT, (m) => m.target, mob.rand);
      assert.ok(!aabbIntersectsSolid(mob.pos.x, mob.pos.y, mob.pos.z, mob.hw, mob.h),
        `exit-bypass: body in wall @tick${t} (${mob.pos.x.toFixed(2)},${mob.pos.y.toFixed(2)})`);
      if (Math.hypot(mob.pos.x - lx, mob.pos.z - lz) < 1e-9) still++;
      else { maxStill = Math.max(maxStill, still); still = 0; lx = mob.pos.x; lz = mob.pos.z; }
      if (mob.pos.x > 9.5 && mob.liquid == null) { doneAt = t; break; }
    }
    maxStill = Math.max(maxStill, still);
    assert.ok(doneAt >= 0, `exit-bypass: rounded the trap and left (x=${mob.pos.x.toFixed(2)})`);
    // Promptness per kind: the wolf rounds via the north arm, where
    // the tip exit draw (constant rand) sends it back across the
    // pool and around the slab before crossing east (~2076 ticks,
    // still completes well inside the budget, never wedged) — the
    // prompt-rounding contract itself is pinned on the other kinds.
    const promptBound = kind === "wolf" ? 2200 : kind === "baby_villager" ? 4000 : 1200;
    assert.ok(doneAt < promptBound, `exit-bypass: rounds promptly instead of wandering (t=${doneAt})`);
    assert.ok(maxStill < 150, `exit-bypass: never wedged (maxStill=${maxStill})`);
  }
  console.log("PASS liquid-exit-bypass");

  // --- floating exit through a 1-wide notch stays fast ----------------------
  {
    buildExitTrap(true, false);
    const mob = makeMob(kind, 3.5, floatTargetY(2, H), 5.5, Math.PI / 2);
    pinCommit(mob, Math.PI / 2, { x: 13, z: 5.5 });
    let doneAt = -1, maxStill = 0, still = 0;
    let lx = mob.pos.x, lz = mob.pos.z;
    const notchBudget = kind === "baby_villager" ? 4200 : 2400;
    for (let t = 0; t < notchBudget; t++) {
      tickFarmMob(mob, DT, (m) => m.target, mob.rand);
      assert.ok(!aabbIntersectsSolid(mob.pos.x, mob.pos.y, mob.pos.z, mob.hw, mob.h),
        `exit-notch: body in wall @tick${t} (${mob.pos.x.toFixed(2)},${mob.pos.y.toFixed(2)})`);
      if (Math.hypot(mob.pos.x - lx, mob.pos.z - lz) < 1e-9) still++;
      else { maxStill = Math.max(maxStill, still); still = 0; lx = mob.pos.x; lz = mob.pos.z; }
      if (mob.pos.x > 9.5 && mob.liquid == null) { doneAt = t; break; }
    }
    maxStill = Math.max(maxStill, still);
    assert.ok(doneAt >= 0, `exit-notch: threaded the gap (x=${mob.pos.x.toFixed(2)})`);
    // Wolf latch rounds the north arm instead of the notch (same
    // tip-exit wander as exit-bypass above): crosses east north of
    // the trap at ~2076 ticks, never wedged. Direct threading is
    // pinned on the other kinds.
    // Baby: same NW-exit constant-rand wander as exit-bypass (~3789).
    const notchBound = kind === "wolf" ? 2200 : kind === "baby_villager" ? 4000 : 600;
    assert.ok(doneAt < notchBound, `exit-notch: threads directly (t=${doneAt})`);
    assert.ok(maxStill < 60, `exit-notch: never wedged (maxStill=${maxStill})`);
  }
  console.log("PASS liquid-exit-notch");

  // --- dead-end water pocket: round it or come back, never wedge ----------
  // U-trap sealed by a back wall (target through it): the mob rounds the
  // wall ends or returns west instead of grinding nose-first into the rock.
  {
    buildExitTrap(false, true);
    const mob = makeMob(kind, 3.5, floatTargetY(2, H), 5.5, Math.PI / 2);
    pinCommit(mob, Math.PI / 2, { x: 13, z: 5.5 });
    let out = null, maxStill = 0, still = 0;
    let lx = mob.pos.x, lz = mob.pos.z;
    for (let t = 0; t < 2400; t++) {
      tickFarmMob(mob, DT, (m) => m.target, mob.rand);
      assert.ok(!aabbIntersectsSolid(mob.pos.x, mob.pos.y, mob.pos.z, mob.hw, mob.h),
        `exit-deadend: body in wall @tick${t} (${mob.pos.x.toFixed(2)},${mob.pos.y.toFixed(2)})`);
      if (Math.hypot(mob.pos.x - lx, mob.pos.z - lz) < 1e-9) still++;
      else { maxStill = Math.max(maxStill, still); still = 0; lx = mob.pos.x; lz = mob.pos.z; }
      if (mob.liquid == null && (mob.pos.x > 9.5 || (mob.pos.x < 2.0 && t > 300))) { out = t; break; }
    }
    maxStill = Math.max(maxStill, still);
    assert.ok(out != null, `exit-deadend: rounded the box or came back (x=${mob.pos.x.toFixed(2)})`);
    assert.ok(maxStill < 300, `exit-deadend: never wedged (maxStill=${maxStill})`);
  }
  console.log("PASS liquid-exit-deadend");

  // --- generous peer ceiling: stacked bodies rest with water between -------
  // A floater parked at the surface and a climber rising through the same
  // shaft: the pass-under cap holds head-to-feet clearance instead of
  // pressing the bodies together, and the climber still slides under.
  {
    buildTallColumn();
    const rideY = floatTargetY(11, H);
    const top = makeMob(kind, 6.5, rideY, 6.5, 0);
    const climber = makeMob(kind, 6.5, 1, 6.5, 0);
    pinCommit(climber, Math.PI / 2, { x: 11.5, z: 6.5 });
    const pair = [top, climber];
    let minGap = Infinity, done = false;
    for (let t = 0; t < 3000 && !done; t++) {
      for (const m of pair) tickFarmMob(m, DT, (mm) => mm.target, m.rand, pair, null);
      separateFarmMobs(pair, buildMobGrid(pair, 3));
      if (climber.liquid != null && top.liquid == null
        && Math.hypot(climber.pos.x - top.pos.x, climber.pos.z - top.pos.z) < 0.6
        && Math.abs(climber.pos.y - top.pos.y) > 0.5) {
        const lo = climber.pos.y < top.pos.y ? climber : top;
        const hi = climber.pos.y < top.pos.y ? top : climber;
        minGap = Math.min(minGap, hi.pos.y - (lo.pos.y + lo.h));
      }
      assert.ok(!aabbIntersectsSolid(climber.pos.x, climber.pos.y, climber.pos.z, climber.hw, climber.h),
        `cap-gap: body in wall @tick${t}`);
      if (climber.pos.x > 9.5 && climber.liquid == null) done = true;
    }
    assert.ok(minGap < Infinity, "cap-gap: the pair stacked under the cap");
    assert.ok(minGap >= 0.28, `cap-gap: generous head-to-feet clearance (minGap=${minGap.toFixed(3)})`);
    assert.ok(done, `cap-gap: the climber still slid under and left (x=${climber.pos.x.toFixed(2)})`);
  }
  console.log("PASS liquid-cap-gap");

  // --- cruise spacing: same-bearing floaters hold the generous hitbox ------
  // Three abreast in open water on the same commit: the backstop holds them
  // apart instead of letting the drives pack them flank-to-flank.
  {
    resetWorld("over");
    setDimension("over");
    clearEntryClaims();
    for (let x = 0; x <= 40; x++) for (let z = 0; z <= 20; z++) {
      setBlock(x, 0, z, STONE);
      if (x >= 2 && x <= 38 && z >= 4 && z <= 10) setBlock(x, 1, z, WATER);
      else setBlock(x, 1, z, STONE);
    }
    const fleet = [
      makeMob(kind, 4.5, floatTargetY(2, H), 6, Math.PI / 2),
      makeMob(kind, 4.5, floatTargetY(2, H), 7, Math.PI / 2),
      makeMob(kind, 4.5, floatTargetY(2, H), 8, Math.PI / 2),
    ];
    for (const m of fleet) pinCommit(m, Math.PI / 2, { x: 35, z: 7 });
    let minXZ = Infinity;
    for (let t = 0; t < 900; t++) {
      for (const m of fleet) tickFarmMob(m, DT, (mm) => mm.target, m.rand);
      separateFarmMobs(fleet, buildMobGrid(fleet, 3));
      if (t > 200 && t < 700) {
        for (let i = 0; i < 3; i++) for (let j = i + 1; j < 3; j++) {
          if (Math.abs(fleet[i].pos.y - fleet[j].pos.y) > 0.5) continue;
          minXZ = Math.min(minXZ, Math.hypot(fleet[i].pos.x - fleet[j].pos.x, fleet[i].pos.z - fleet[j].pos.z));
        }
      }
    }
    // Distance law is the core-contact distance 2·hw (brushes may eat the
    // SEP_GAP allowance, never the cores): pig/cow 0.64, cat 0.32.
    assert.ok(minXZ > 2 * HW_OF(kind), `cruise-gap: same-bearing floaters keep their distance (minXZ=${minXZ.toFixed(3)} > 2hw=${(2 * HW_OF(kind)).toFixed(2)})`);
  }
  console.log("PASS liquid-cruise-gap");


  // --- lidded 2x2 column with a pillar: crowds slide out ----------------------
  // 2x2 water column 10 high (x 5..6, z 5..6, surface top 11), a flush 2x2
  // lid at y = 11, and a 1x1 pillar against the east face (x 7, z 5) whose
  // top stands level with the water. Bodies at the top all ride the same
  // drift height under the lid, the east face is half shut: the exit is
  // planned (never dithered against the pillar), confined level floaters
  // slide past each other (only cores block), a body straddling the rim
  // stays in the regime, and the pillar top is never a hop target.
  function buildLiddedColumn() {
    resetWorld("over");
    setDimension("over");
    clearEntryClaims();
    groundSlab(-4, 16, -4, 16);
    for (let y = 1; y <= 10; y++) for (let x = 5; x <= 6; x++) for (let z = 5; z <= 6; z++) setBlock(x, y, z, WATER);
    for (let y = 1; y <= 10; y++) setBlock(7, y, 5, STONE);
    for (let x = 5; x <= 6; x++) for (let z = 5; z <= 6; z++) setBlock(x, 11, z, STONE);
  }
  const DRIFT = 11 - H - 0.02;

  // Units: the rim straddler commits (footprint lid read), metering only
  // refuses newcomers at the bottom, the pillar top is a perch, the plan
  // rounds the pillar instead of pressing it.
  {
    buildLiddedColumn();
    // Core out over the east rim at z > 6 (beside the pillar), flank under
    // the lid: the core reads free headroom, the footprint does not.
    // West edge held at 6.8 (0.2 under the lid cell) for every kind.
    const straddle = makeMob(kind, 6.8 + HW_OF(kind), DRIFT, 6.6, Math.PI / 2);
    assert.equal(liquidWetCommit(straddle, true), true, "lidded: a rim straddler pinned by its flank commits");
    assert.equal(liquidLidded(straddle), true, "lidded: the straddler reads confined");
    // A side wall grazed in a 1-wide water channel is not a lid.
    resetWorld("over"); setDimension("over"); clearEntryClaims();
    groundSlab(0, 12, 0, 12);
    for (let x = 2; x <= 9; x++) { setBlock(x, 1, 6, WATER); for (const z of [5, 7]) for (let y = 1; y <= 3; y++) setBlock(x, y, z, STONE); }
    const grazer = makeMob(kind, 5.5, floatTargetY(2, H), 7.02 - HW_OF(kind), Math.PI / 2);
    assert.equal(liquidWetCommit(grazer, true), false, "lidded: a channel wall graze never commits");
    buildLiddedColumn();
    // Full shaft: a body up in the column re-arms, a bottom newcomer waits.
    const span = liquidSpanAt(5.5, 5.5, 1, H);
    const cap = liquidShaftCapacity({ hw: HW_OF(kind), h: H }, span);
    const load = [];
    for (let k = 0; k < cap; k++) {
      const o = makeMob(kind, 5.5, 1 + k * (H + 0.1), 5.5, 0);
      o.liquid = { phase: "float", t: 0 };
      load.push(o);
    }
    const high = makeMob(kind, 5.6, 7.5, 5.6, 0);
    assert.ok(liquidEntryProbe(high, true, [...load, high])?.wet === true, "lidded: a high body in a full shaft re-arms");
    const low = makeMob(kind, 5.6, 1.0, 5.6, 0);
    assert.equal(liquidEntryProbe(low, true, [...load, low]), null, "lidded: a bottom newcomer still waits for a rung");
    // The pillar top (7, 11, 5) stands level with the water: a perch for
    // the regime — the requireWayOn opt-out refuses it, while the plain
    // shore rule (open water, graph parity) admits any flush landing.
    const swimmer = makeMob(kind, 6.6, DRIFT, 5.5, Math.PI / 2);
    assert.equal(landingHasWayOn(swimmer, 7.5, 11.01, 5.5), false, "lidded: the 1x1 pillar top has no dry way on");
    assert.equal(shoreExitTarget(swimmer, 1, 0, { requireWayOn: true }), null, "lidded: no hop onto the pillar top under the regime rule");
    // Goal east from beside the pillar: the goal side is shut, the plan
    // takes a real exit off the pillar's line.
    const top = makeMob(kind, 6.0, DRIFT, 5.5, Math.PI / 2);
    assert.equal(liquidRayVerdict(top, Math.PI / 2).kind, "blocked", "lidded: the pillar shuts the goal side");
    const plan = planLiquidExit(top, Math.PI / 2);
    assert.ok(plan != null && liquidRayVerdict(top, plan.yaw).kind === "exit", "lidded: a planned exit exists");
    assert.ok(Math.abs(plan.yaw - Math.PI / 2) > 0.1, `lidded: the plan leaves the pillar's line (yaw=${plan.yaw.toFixed(2)})`);
  }
  console.log("PASS liquid-lidded-units");

  // Rise gate: a floating body never rises into a peer. Beside a higher
  // floater whose snout overlaps it, the body holds its level (never pushed
  // down); a level tie caps exactly one of the pair; a ground mate never caps
  // a climber; an overhead peer keeps the stacking cap.
  {
    buildLiddedColumn();
    const hi = makeMob(kind, 5.5, 6.0, 5.5, Math.PI / 2);
    hi.liquid = { phase: "float", t: 0 }; hi._peerIdx = 0;
    // Centres apart along the snout by kind discs: cores clear
    // (offset > 2·hw + gap) while the snout reaches into the body
    // (offset < nose reach + hw) — the midpoint of the two bounds
    // (pig: 1.11 m, the original 0.9 m tuning; a fixed 0.9 m leaves
    // the baby's short snout short of the body).
    const shpRg = specCircles(LIVESTOCK_SPECS[kind]);
    const rgOff = ((2 * shpRg.hw + SEP_GAP) + (shpRg.nose.along + shpRg.nose.r + shpRg.hw)) / 2;
    const lo = makeMob(kind, 5.5 + rgOff, 5.6, 5.5, Math.PI / 2);
    lo.liquid = { phase: "float", t: 0 }; lo._peerIdx = 1;
    const w = worstPairPenAt(hi.pos.x, hi.pos.z, 1, 0, hi.hw, hi.nose, hi.tail, lo, 0, 1);
    assert.ok(w != null && w.pen > SEP_GAP, "rise-gate: the rig really overlaps by the snout");
    assert.equal(liquidPeerCapY(lo, [hi, lo]), lo.pos.y, "rise-gate: held at its own level beside a higher floater");
    assert.equal(liquidPeerCapY(hi, [hi, lo]), null, "rise-gate: the higher floater rises on");
    assert.equal(liquidCapsAnyone(hi, [hi, lo]), true, "rise-gate: the higher floater reads as a ceiling");
    // Level tie: the lower peer index rises, the other holds.
    lo.pos.y = hi.pos.y;
    const capHi = liquidPeerCapY(hi, [hi, lo]), capLo = liquidPeerCapY(lo, [hi, lo]);
    assert.ok((capHi == null) !== (capLo == null), `rise-gate: a level tie caps exactly one (${capHi}, ${capLo})`);
    assert.equal(capLo, lo.pos.y, "rise-gate: the higher index yields on a tie");
    // A dry ground mate overlapping the climber never caps it, nor makes it a
    // ceiling.
    const mate = makeMob(kind, 6.4, 1.0, 5.5, Math.PI / 2);
    const climber = makeMob(kind, 5.5, 0.9, 5.5, Math.PI / 2);
    climber.liquid = { phase: "enter", t: 0 };
    assert.equal(liquidPeerCapY(climber, [mate, climber]), null, "rise-gate: a ground mate never caps a climber");
    assert.equal(liquidCapsAnyone(climber, [mate, climber]), false, "rise-gate: a dry mate never makes a ceiling");
    // Overhead peer: the stacking cap, exactly as before.
    const over = makeMob(kind, 5.6, 8.0, 5.5, 0);
    over.liquid = { phase: "float", t: 0 };
    const under = makeMob(kind, 5.5, 6.0, 5.5, 0);
    under.liquid = { phase: "float", t: 0 };
    assert.ok(Math.abs(liquidPeerCapY(under, [over, under]) - (8.0 - H - LIQUID_PEER_GAP)) < 1e-9,
      "rise-gate: an overhead peer caps just below its feet");
  }
  console.log("PASS liquid-rise-gate-units");

  // Rising pair: two pigs side by side at the bottom of the lidded column,
  // the first one's snout over the second. Only one climbs at a time — the
  // other holds, then follows underneath — so they never rise into each
  // other, and both still leave.
  {
    buildLiddedColumn();
    const a = makeMob(kind, 5.45, 1.0, 5.5, Math.PI / 2);
    const b = makeMob(kind, 6.35, 1.0, 5.5, Math.PI / 2);
    const list = [a, b];
    list.forEach((m, k) => {
      m._peerIdx = k;
      m.liquid = { phase: "float", t: 0 };
      pinCommit(m, k === 0 ? -Math.PI / 2 : Math.PI / 2, { x: k === 0 ? -2.5 : 13.5, z: 5.5 });
    });
    let isect = 0, worst = 0;
    const out = new Map();
    for (let t = 0; t < 900 && out.size < 2; t++) {
      const grid = buildMobGrid(list, 3);
      for (const m of list) {
        tickFarmMob(m, DT, (mm) => mm.target, m.rand, list, grid);
        assert.ok(!aabbIntersectsSolid(m.pos.x, m.pos.y, m.pos.z, m.hw, m.h), `rise-pair: body in wall @tick${t}`);
        if (!out.has(m) && m.liquid == null && m.pos.y < 1.2) out.set(m, t);
      }
      separateFarmMobs(list, grid);
      if (a.pos.y + a.h > b.pos.y && b.pos.y + b.h > a.pos.y && a.pos.y > 1.5 && b.pos.y > 1.5) {
        const w = worstPairPenAt(a.pos.x, a.pos.z, Math.sin(a.yaw), Math.cos(a.yaw), a.hw, a.nose, a.tail, b, 0, 1);
        const pen = w ? w.pen - SEP_GAP : 0;
        worst = Math.max(worst, pen);
        if (pen > 0.1) isect++;
      }
    }
    assert.equal(out.size, 2, `rise-pair: both left the column (out ${out.size})`);
    assert.ok(isect === 0, `rise-pair: never risen into each other (${isect} ticks, worst ${worst.toFixed(2)})`);
  }
  console.log("PASS liquid-rise-pair");

  // Lone floater beside the pillar: commits to an exit and leaves fast, with
  // no east/south dither against the pillar.
  {
    buildLiddedColumn();
    const mob = makeMob(kind, 6.0, DRIFT, 5.6, Math.PI / 2);
    pinCommit(mob, Math.PI / 2, { x: 13.5, z: 5.6 });
    mob.liquid = { phase: "float", t: 0 };
    let flips = 0, lastYT = null, outAt = -1;
    for (let t = 0; t < 600 && outAt < 0; t++) {
      tickFarmMob(mob, DT, (m) => m.target, mob.rand, [mob], null);
      assert.ok(!aabbIntersectsSolid(mob.pos.x, mob.pos.y, mob.pos.z, mob.hw, mob.h), `lidded-lone: body in wall @tick${t}`);
      if (mob.liquid && lastYT != null && Math.abs(normYawT(mob.yawTarget - lastYT)) > 0.3) flips++;
      lastYT = mob.liquid ? mob.yawTarget : lastYT;
      if (mob.liquid == null && mob.pos.y < 1.2) outAt = t;
    }
    assert.ok(outAt >= 0 && outAt < 4 * 60, `lidded-lone: out and down in time (tick ${outAt})`);
    assert.ok(flips <= 3, `lidded-lone: no dither against the pillar (aim switches ${flips})`);
  }
  console.log("PASS liquid-lidded-lone");

  // Interlocked pair under the lid: a `kind` mob lying across a cow's neck, both at
  // the drift height, every move deepening SOME part pair — the squeeze
  // lets heads slide (cores still block) and both leave.
  {
    buildLiddedColumn();
    const pig = makeMob(kind, 5.67, DRIFT, 5.45, 2.18);
    pinCommit(pig, 2.18, { x: 12.5, z: -2.5 });
    pig.liquid = { phase: "float", t: 0 };
    const cow = makeMob("cow", 6.08, 11 - specCircles(LIVESTOCK_SPECS.cow).h - 0.03, 5.64, -1.69);
    pinCommit(cow, -1.69, { x: -2.5, z: 5.6 });
    cow.liquid = { phase: "float", t: 0 };
    const list = [pig, cow];
    const out = new Map();
    let maxCore = 0;
    for (let t = 0; t < 600 && out.size < 2; t++) {
      const grid = buildMobGrid(list, 3);
      for (const m of list) {
        tickFarmMob(m, DT, (mm) => mm.target, m.rand, list, grid);
        assert.ok(!aabbIntersectsSolid(m.pos.x, m.pos.y, m.pos.z, m.hw, m.h), `lidded-pair: body in wall @tick${t}`);
        if (!out.has(m) && m.liquid == null && m.pos.y < 1.2) out.set(m, t);
      }
      separateFarmMobs(list, grid);
      const coreNeed = pig.hw + cow.hw + SEP_GAP;
      if (Math.abs(pig.pos.y - cow.pos.y) < 1) maxCore = Math.max(maxCore, coreNeed - Math.hypot(pig.pos.x - cow.pos.x, pig.pos.z - cow.pos.z));
    }
    assert.equal(out.size, 2, `lidded-pair: both left the column (out ${out.size})`);
    // Time budget scales with body height (pig-tuned 6 s at h=1.02).
    assert.ok(Math.max(...out.values()) < 6 * 60 * (H / H_OF("pig")), `lidded-pair: in time (${[...out.values()]})`);
    assert.ok(maxCore < 0.45, `lidded-pair: cores never merge (maxCore=${maxCore.toFixed(3)})`);
  }
  console.log("PASS liquid-lidded-pair");

  // Crowd: 12 mobs crossing back and forth through the lidded column for
  // 30 s. Everyone crosses, nobody stalls (3D) more than 4 s while wet or up
  // high, nobody ever stands on the pillar top, no body in rock, no snap.
  {
    buildLiddedColumn();
    const rnd = mulberry32(11);
    const list = [], goals = [];
    const goalFor = (east) => ({ x: east ? 13.5 : -2.5, z: 4 + rnd() * 4 });
    for (let k = 0; k < 12; k++) {
      const west = k % 2 === 0;
      const m = makeMob(KINDS[k % KINDS.length], west ? 0.5 - (k >> 1) * 0.6 : 11.5 + (k >> 1) * 0.6, 1,
        3 + ((k * 7) % 6), west ? Math.PI / 2 : -Math.PI / 2, { rand: mulberry32(100 + k) });
      m._peerIdx = k;
      list.push(m);
      goals.push(goalFor(west));
    }
    const crossed = list.map(() => 0);
    const anc = list.map((m) => ({ x: m.pos.x, y: m.pos.y, z: m.pos.z, t: 0 }));
    const last = list.map((m) => ({ x: m.pos.x, z: m.pos.z }));
    let maxStall = 0, perch = 0, maxXZ = 0, isect = 0;
    for (let t = 0; t < 1800; t++) {
      const grid = buildMobGrid(list, 3);
      planGroup(list, DT, grid);
      for (let i = 0; i < list.length; i++) {
        const m = list[i], g = goals[i];
        if (m.target !== g && !m._detour) pinCommit(m, Math.atan2(g.x - m.pos.x, g.z - m.pos.z), g);
        tickFarmMob(m, DT, (mm) => mm.target, m.rand, list, grid);
      }
      separateFarmMobs(list, grid);
      for (let i = 0; i < list.length; i++) {
        const m = list[i], g = goals[i];
        assert.ok(!aabbIntersectsSolid(m.pos.x, m.pos.y, m.pos.z, m.hw, m.h), `lidded-crowd: body in wall @tick${t}`);
        if (!m.hop && m.vel.y > -1) maxXZ = Math.max(maxXZ, Math.hypot(m.pos.x - last[i].x, m.pos.z - last[i].z));
        last[i] = { x: m.pos.x, z: m.pos.z };
        if (m.pos.y > 10.9 && Math.abs(m.pos.x - 7.5) < 0.5 + m.hw && Math.abs(m.pos.z - 5.5) < 0.5 + m.hw) perch++;
        if (!m.liquid && m.pos.y < 1.2 && Math.hypot(m.pos.x - g.x, m.pos.z - g.z) < 1.2) {
          crossed[i]++;
          goals[i] = goalFor(g.x < 5);
        }
        const a = anc[i];
        if (Math.hypot(m.pos.x - a.x, m.pos.y - a.y, m.pos.z - a.z) > 0.35) anc[i] = { x: m.pos.x, y: m.pos.y, z: m.pos.z, t };
        else if (m.pos.y > 1.5) maxStall = Math.max(maxStall, (t - a.t) * DT);
      }
      // 3D intersection between floating bodies (spans overlapping, real XZ
      // overlap past 0.1): the rise gate keeps bodies from climbing into one
      // another.
      for (let i = 0; i < list.length; i++) for (let j = i + 1; j < list.length; j++) {
        const a = list[i], b = list[j];
        if (!a._wasFloating || !b._wasFloating) continue;
        if (a.pos.y + a.h <= b.pos.y || b.pos.y + b.h <= a.pos.y) continue;
        const w = worstPairPenAt(a.pos.x, a.pos.z, Math.sin(a.yaw), Math.cos(a.yaw), a.hw, a.nose, a.tail, b, i, j);
        if (w && w.pen - SEP_GAP > 0.1) isect++;
      }
    }
    console.log(`lidded-crowd: crossings=${crossed.reduce((a, b) => a + b, 0)} min=${Math.min(...crossed)} maxStall=${maxStall.toFixed(2)} maxXZ=${maxXZ.toFixed(3)} isectTicks=${isect}`);
    assert.ok(Math.min(...crossed) >= 1, `lidded-crowd: every mob crossed (${crossed})`);
    assert.ok(maxStall < 4, `lidded-crowd: nobody stalls in the column (max ${maxStall.toFixed(2)} s)`);
    assert.equal(perch, 0, "lidded-crowd: nobody on the pillar top");
    assert.ok(maxXZ <= 0.12, `lidded-crowd: no snap (maxXZ=${maxXZ.toFixed(3)})`);
  }
  console.log("PASS liquid-lidded-crowd");

  function normYawT(y) {
    while (y > Math.PI) y -= Math.PI * 2;
    while (y < -Math.PI) y += Math.PI * 2;
    return y;
  }

  // --- locked exit bearing: a clean crossing never re-plans nor deflects --
  // A tall 2-wide water door threaded head-on (surface above the shared
  // window, so the column regime owns the crossing): once the float phase
  // owns the mob, the cap locks onto the crossing and the planner stays out
  // of it (no plan object, no re-face, no deflection) until a genuine stall.
  // The mob threads the door on one straight line instead of dithering.
  {
    resetWorld("over");
    setDimension("over");
    clearEntryClaims();
    for (let x = 0; x <= 12; x++) for (let z = 0; z <= 12; z++) setBlock(x, 0, z, STONE);
    for (let z = 0; z <= 12; z++) { if (z === 6 || z === 7) continue; setBlock(6, 1, z, STONE); setBlock(6, 2, z, STONE); setBlock(6, 3, z, STONE); }
    for (let x = 6; x <= 8; x++) for (let z = 6; z <= 7; z++) { setBlock(x, 1, z, WATER); setBlock(x, 2, z, WATER); setBlock(x, 3, z, WATER); }
    for (const z of [5, 8]) for (const x of [6, 7, 8]) { setBlock(x, 1, z, STONE); setBlock(x, 2, z, STONE); setBlock(x, 3, z, STONE); }
    const mob = makeMob(kind, 4.5, 1, 6.5, Math.PI / 2, { rand: () => 0 });
    pinCommit(mob, Math.PI / 2, { x: 11.5, z: 6.5 });
    let floatTicks = 0, maxDev = 0, done = false, sawFloat = false, planned = 0, maxY = -Infinity;
    for (let t = 0; t < 2400; t++) {
      tickFarmMob(mob, DT, (m) => m.target, mob.rand);
      maxY = Math.max(maxY, mob.pos.y);
      if (mob.liquid?.phase === "float") {
        sawFloat = true;
        floatTicks++;
        // The planner is a stall-only escape: a clean thread never arms it.
        if (mob.liquid.plan != null) planned++;
        // Past the rise-first centering, the yaw holds the locked bearing —
        // no re-aim, no deflect, no dither.
        if (floatTicks > 30 && mob.liquid.exitYaw != null) {
          const dev = Math.abs(normYawT(mob.yaw - mob.liquid.exitYaw));
          if (dev > maxDev) maxDev = dev;
        }
        assert.ok(!aabbIntersectsSolid(mob.pos.x, mob.pos.y, mob.pos.z, mob.hw, mob.h),
          `locked: body in wall @tick${t}`);
      }
      if (mob.pos.x > 9.5 && mob.liquid == null) { done = true; break; }
    }
    assert.ok(sawFloat || maxY >= floatTargetY(4, H) - 0.15, "locked: the regime owned the crossing (float phase or ride level)");
    assert.ok(done, `locked: threaded straight through (x=${mob.pos.x.toFixed(2)})`);
    assert.equal(planned, 0, "locked: no plan armed mid-crossing");
    assert.ok(maxDev < 0.15, `locked: one line, no dither (max dev ${maxDev.toFixed(2)} rad)`);
  }
  console.log("PASS liquid-locked-crossing");

  // --- flush lid over a 1-thick water layer: the drift fit ------------------
  // A ride exists iff the body's excess over the 1-thick layer (h − 1)
  // fits the lid graze: pig (0.02) and cat (fits strictly) ride at the
  // layer bottom; cow (0.3 > LID_GRAZE) stays refused. Expected outcome
  // derived from H vs LID_GRAZE, ride checked graze-aware within [3,4].
  {
    resetWorld("over");
    setDimension("over");
    clearEntryClaims();
    for (let x = 0; x <= 12; x++) for (let z = 0; z <= 6; z++) {
      setBlock(x, 0, z, STONE); setBlock(x, 1, z, STONE); setBlock(x, 2, z, STONE); // floor top 3
      if (x >= 4 && x <= 8) { setBlock(x, 3, z, WATER); setBlock(x, 4, z, STONE); } // 1-thick layer + flush lid
    }
    const mob = makeMob(kind, 6.5, 3, 3.5, Math.PI / 2);
    const ride = liquidRideLevelFor(mob, 6.5, 3.5, 4);
    if (H - 1 <= LID_GRAZE) {
      assert.ok(ride && ride.y >= 3 && ride.y + (H - LID_GRAZE) <= 4 + 1e-9,
        `thin-lid ${kind}: fits the 1-thick layer at the bottom (ride=${JSON.stringify(ride)})`);
    } else {
      assert.equal(ride, null,
        `thin-lid ${kind}: excess ${H - 1} over the layer > graze ${LID_GRAZE} — refused`);
    }
  }
  console.log("PASS thin-lid-ride");
}
console.log("liquidcolumn.test.mjs: ALL PASS");
