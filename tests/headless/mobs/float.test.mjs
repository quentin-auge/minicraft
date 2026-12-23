// Floating locomotion: float-capable mobs steer on liquid surfaces, ride
// walls while floating, and hop out onto surface-level shores. Vertical
// buoyancy stays universal (1/3 submerged); steering and exits are gated
// by the float capability. The green planner routes float-capable mobs
// through water via the float-walk strategy.
import assert from "node:assert/strict";
import { AIR, STONE, WATER, LAVA } from "../../../src/core/blocks.js";
import { setDimension, resetWorld, setBlock, getBlock } from "../../../src/core/store.js";
import { LIVESTOCK_SPECS, specCircles, MOB_FLOAT_FRAC, floatTargetY } from "../../../src/mobs/livestock.js";
import { FARM_WALK, tickFarmMob, aabbIntersectsSolid } from "../../../src/mobs/mover.js";
import { liquidSurface, shoreExitTarget, landingHasWayOn, strideTarget, stepShoreHop, GRAVITY, NO_EXPIRY, trueLiquidSurfaceTopAt } from "../../../src/mobs/step.js";
import { stanceEdge } from "../../../src/mobs/moves.js";
import { FLOAT_ACCEL, FLOAT_AREA, FLOAT_BRAKE, FLOAT_MAX, floatTargetY as buoyTargetY, floatVelY, dampFloatEntryVelY } from "../../../src/core/floatability.js";
import { mobCanFloat } from "../../../src/mobs/registry.js";
import { planPath, assignNav, pickStrategy } from "../../../src/mobs/nav.js";
import { createTarget } from "../../../src/mobs/targets.js";
import { clearEntryClaims } from "../../../src/mobs/entry.js";

const DT = 1 / 60;

// Pool fixture mirroring village geometry: dry ground top at 2, pool
// water with its surface top at 2, so every rim stands exactly at water
// surface level. Water spans x4..8 / z4..8, one cell deep.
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

// Deep pool mirroring real village geometry: dry ground top at 3, water
// two deep with its surface top at 3, obsidian-grade floor top at 1 — a dry
// stepper reads a 2-block drop to the floor and refuses it.
function buildDeepPool() {
  resetWorld("over");
  setDimension("over");
  clearEntryClaims();
  for (let x = 0; x <= 12; x++) for (let z = 0; z <= 12; z++) setBlock(x, 0, z, STONE);
  for (let x = 0; x <= 12; x++) for (let z = 0; z <= 12; z++) {
    if (x >= 4 && x <= 8 && z >= 4 && z <= 8) { setBlock(x, 1, z, WATER); setBlock(x, 2, z, WATER); }
    else { setBlock(x, 1, z, STONE); setBlock(x, 2, z, STONE); }
  }
}

// Trough-like pool: dry bank top at 3, water surface one above at 4, floor
// too deep to step down to (top 1) — only the level-plus-rise rule admits it.
function buildRisePool() {
  resetWorld("over");
  setDimension("over");
  clearEntryClaims();
  for (let x = 0; x <= 12; x++) for (let z = 0; z <= 12; z++) {
    setBlock(x, 0, z, STONE); setBlock(x, 1, z, STONE); setBlock(x, 2, z, STONE);
  }
  for (let x = 4; x <= 8; x++) for (let z = 4; z <= 8; z++) {
    setBlock(x, 1, z, WATER); setBlock(x, 2, z, WATER); setBlock(x, 3, z, WATER);
  }
}

// High bank over deep water: the surface sits below the feet — refused,
// mobs stay dry (they may walk around, never in).
function buildHighBankPool() {
  resetWorld("over");
  setDimension("over");
  clearEntryClaims();
  for (let x = 0; x <= 12; x++) for (let z = 0; z <= 12; z++) {
    setBlock(x, 0, z, STONE); setBlock(x, 1, z, STONE);
    setBlock(x, 2, z, STONE); setBlock(x, 3, z, STONE);
  }
  for (let x = 4; x <= 8; x++) for (let z = 4; z <= 8; z++) {
    setBlock(x, 2, z, AIR); setBlock(x, 3, z, AIR); setBlock(x, 1, z, WATER);
  }
}

// Deep lava pool at bank level: lava reads exactly like water.
function buildLavaPool() {
  resetWorld("over");
  setDimension("over");
  clearEntryClaims();
  for (let x = 0; x <= 12; x++) for (let z = 0; z <= 12; z++) {
    setBlock(x, 0, z, STONE); setBlock(x, 1, z, STONE); setBlock(x, 2, z, STONE);
  }
  for (let x = 4; x <= 8; x++) for (let z = 4; z <= 8; z++) {
    setBlock(x, 1, z, LAVA); setBlock(x, 2, z, LAVA);
  }
}
// Long pool: dry bank top at 2, water surface top at 2, water spanning
// x4..8 and z−16..16 — the dry detour around either end is geometrically
// far longer than crossing, so a float route crosses.
function buildLongPool() {
  resetWorld("over");
  setDimension("over");
  clearEntryClaims();
  for (let x = -6; x <= 16; x++) for (let z = -22; z <= 22; z++) setBlock(x, 0, z, STONE);
  for (let x = -6; x <= 16; x++) for (let z = -22; z <= 22; z++) {
    if (x >= 4 && x <= 8 && Math.abs(z) <= 16) setBlock(x, 1, z, WATER);
    else setBlock(x, 1, z, STONE);
  }
}
function buildHighPool() {
  buildPool();
  for (let x = 3; x <= 9; x++) { setBlock(x, 2, 3, STONE); setBlock(x, 2, 9, STONE); }
  for (let z = 4; z <= 8; z++) { setBlock(3, 2, z, STONE); setBlock(9, 2, z, STONE); }
}

const SURFACE = 2;
// Every rig below runs for all three farm kinds: heights from the kind
// spec (H), dry windows from the spec, wet window always the global 1.
const KINDS = ["pig", "cow", "cat", "wolf", "villager", "baby_villager"];
const H_OF = (kind) => specCircles(LIVESTOCK_SPECS[kind]).h;

function makeMob(kind, x, y, z, yaw, { floatCapable = true, rand = () => 0.5, pinWallRide = false } = {}) {
  const spec = LIVESTOCK_SPECS[kind];
  const shape = specCircles(spec);
  return {
    type: kind, dim: "over", pos: { x, y, z }, vel: { y: 0 },
    hw: shape.hw, h: shape.h, nose: shape.nose, tail: shape.tail,
    maxDrop: spec.drop ?? 1, alive: true, root: null,
    floatCapable,
    yaw, yawTarget: yaw, target: null, wanderT: NO_EXPIRY,
    legPhase: 0, speed: FARM_WALK, rand,
    stuckT: 0, lastX: x, lastZ: z, fallFrom: y, lane: null, servoStall: 0,
    blendFrom: null, blendT: 0, roam: null, followLine: null, followCool: 0,
    turnHold: 0,
    entryScanT: 0, jrng: null, wallFollow: false, oneWide: false, tunnelPass: false, inPassage: false, passage: null,
    entryCoolT: 0, entryCoolKey: null,
    pinWallRide,
  };
}

// Pinned open-roam commit: fixed heading and target, no re-decides.
function pinCommit(mob, heading, target) {
  mob.target = target;
  mob.wanderT = NO_EXPIRY;
  mob.roam = { mode: "commit", heading, target, tgt: target, t: 0, span: 99, runT: 0 };
}

function mulberry32(a) {
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

for (const kind of KINDS) {
  const H = H_OF(kind);
  // --- shared immersion convention: 1/3 submerged, every mob -------------
  assert.equal(MOB_FLOAT_FRAC, 1 / 3, "float fraction stays 1/3 submerged");
  for (const k of KINDS) {
    const hk = H_OF(k);
    assert.ok(Math.abs(floatTargetY(SURFACE, hk) - (SURFACE - hk / 3)) < 1e-9, `${k} float level`);
  }
  assert.ok(mobCanFloat({ floatCapable: true }), "explicit float override");
  assert.ok(!mobCanFloat({ floatCapable: false }), "explicit non-float override");
  assert.ok(!mobCanFloat({ type: "unknown-kind" }), "unknown kinds do not float");
  console.log("PASS float-convention");

  // --- cruise across the pool and hop out onto the surface-level rim ------
  {
    buildPool();
    const feet = floatTargetY(SURFACE, H);
    const mob = makeMob(kind, 6.5, feet, 6.5, Math.PI / 2);
    pinCommit(mob, Math.PI / 2, { x: 11.5, z: 6.5 });
    let sawHop = false, minY = Infinity, done = false;
    for (let t = 0; t < 1500; t++) {
      tickFarmMob(mob, DT, (m) => m.target, mob.rand);
      if (mob.hop) sawHop = true;
      minY = Math.min(minY, mob.pos.y);
      assert.ok(!aabbIntersectsSolid(mob.pos.x, mob.pos.y, mob.pos.z, mob.hw, mob.h),
        `cross: body in wall @tick${t} (${mob.pos.x.toFixed(2)},${mob.pos.z.toFixed(2)})`);
      if (mob.pos.x > 10.5) { done = true; break; }
    }
    assert.ok(done, `cross: reached the far bank (x=${mob.pos.x.toFixed(2)})`);
    assert.ok(sawHop, "cross: hopped out onto the rim");
    assert.ok(minY >= feet - 0.06, `cross: never sank (minY=${minY.toFixed(3)})`);
    assert.ok(Math.abs(mob.pos.y - 2.01) < 0.08, `cross: stands on the far bank (y=${mob.pos.y.toFixed(3)})`);
  }
  console.log("PASS float-cross-exit");

  // --- free-roam pool exit: unpinned wander must find the shore hop -------
  // Regression: the exit trigger was the nose probe alone, so its firing
  // distance scaled with snout length — the short-nosed kinds (baby
  // villager worst) latched a flank wall-ride along the rim before the
  // probe ever fired and circled the pool indefinitely. The pinned
  // rig above never saw it (the commit drives straight at the bank).
  {
    for (const seed of [11, 12, 13]) {
      buildPool();
      const feet = floatTargetY(SURFACE, H);
      const mob = makeMob(kind, 6.5, feet, 6.5, 0, { rand: mulberry32(seed * 31 + 7) });
      mob.vel = { x: 0, y: 0, z: 0 };
      mob.target = null;
      mob.wanderT = 0;
      let done = false;
      for (let t = 0; t < 60 * 60 && !done; t++) {
        tickFarmMob(mob, DT, (m, r) => strideTarget(m, null, r) ?? m.target, mob.rand);
        const inWaterXZ = mob.pos.x >= 4 && mob.pos.x < 9 && mob.pos.z >= 4 && mob.pos.z < 9;
        const wet = liquidSurface(mob.pos.x, mob.pos.y, mob.pos.z, mob.hw, mob.h) != null;
        done = !inWaterXZ && !wet && Math.abs(mob.pos.y - 2.01) < 0.15;
      }
      assert.ok(done, `free-exit seed${seed}: wandered out of the pool (x=${mob.pos.x.toFixed(2)},z=${mob.pos.z.toFixed(2)})`);
    }
  }
  console.log("PASS float-free-exit");

  // --- wall-following while floating: flank ride along the rim -----------
  {
    buildPool();
    const feet = floatTargetY(SURFACE, H);
    const mob = makeMob(kind, 4.5, feet, 4.4, Math.PI / 2, { pinWallRide: true });
    pinCommit(mob, Math.PI / 2, { x: 11.5, z: 4.4 });
    let blues = 0, sawHop = false, maxDx = 0;
    // Distance-gated, not tick-gated: the rig measures the flank ride
    // along the north rim, so it stops before the nose disc reaches
    // the east shore exit — a fixed tick window would let the wolf's
    // longer snout (nose along 1.07 vs the pig's 0.75) legitimately
    // start that exit inside the window.
    for (let t = 0; t < 90 && mob.pos.x < 7.0; t++) {
      tickFarmMob(mob, DT, (m) => m.target, mob.rand);
      if (mob.hop) sawHop = true;
      if (mob.wallFollow) blues++;
      maxDx = Math.max(maxDx, mob.pos.x - 4.5);
      assert.ok(!aabbIntersectsSolid(mob.pos.x, mob.pos.y, mob.pos.z, mob.hw, mob.h),
        `ride: body in wall @tick${t}`);
      assert.ok(Math.abs(mob.pos.y - feet) < 0.1, `ride: stays at float level (y=${mob.pos.y.toFixed(3)})`);
    }
    assert.ok(blues > 30, `ride: wall-following engages (${blues} blue ticks)`);
    assert.ok(maxDx > 1.5, `ride: travels along the rim (dx=${maxDx.toFixed(2)})`);
    assert.ok(!sawHop, "ride: a flank ride never hops");
  }
  console.log("PASS float-wall-ride");

  // --- exact shore rule at the unit level ---------------------------------
  {
    buildPool();
    const feet = floatTargetY(SURFACE, H);
    const mob = makeMob(kind, 8.5, feet, 6.5, Math.PI / 2);
    const hop = shoreExitTarget(mob, 1, 0);
    assert.ok(hop, "surface-level rim admits an exit");
    assert.ok(Math.abs(hop.toY - (SURFACE + 0.01)) < 1e-9, "exit lands on the rim top");
    buildHighPool();
    const mob2 = makeMob(kind, 8.5, feet, 6.5, Math.PI / 2);
    assert.equal(shoreExitTarget(mob2, 1, 0), null, "a rim above the surface never admits an exit");
  }
  console.log("PASS float-shore-rule");

  // --- solo flush block: graph offers it, hop and roam take it ------------
  // One block stands flush with the surface, water on every side: no dry
  // way on (perch shape), yet the planner graph offers the stance, so the
  // shore hop must land on it — eligibility is the stance rule, and the
  // liquid-column regime is the only requireWayOn opt-out (liquidcolumn).
  {
    buildPool();
    setBlock(6, 1, 6, STONE); // sole block, top at SURFACE
    const feet = floatTargetY(SURFACE, H);
    const mob = makeMob(kind, 5.5, feet, 6.5, Math.PI / 2);
    assert.equal(landingHasWayOn(mob, 6.5, SURFACE + 0.01, 6.5), false, "solo: no dry way on");
    assert.equal(stanceEdge({ mob }, { x: 5, y: feet, z: 6, wet: true, surface: SURFACE }, 6, 6)?.y, SURFACE,
      "solo: stanceEdge offers the block the graph walks");
    // Default dock rule refuses the perch; the open-water exit admits
    // it explicitly (graph parity for floating exits).
    assert.equal(shoreExitTarget(mob, 1, 0), null, "solo: the default perch rule refuses the block");
    const hop = shoreExitTarget(mob, 1, 0, { requireWayOn: false });
    assert.ok(hop && Math.floor(hop.toX) === 6 && Math.floor(hop.toZ) === 6,
      "solo: shoreExitTarget lands on the block when admitted (graph parity)");
    assert.equal(shoreExitTarget(mob, 1, 0, { requireWayOn: true }), null,
      "solo: the regime rule refuses a perch landing");
    const pm = makeMob(kind, 4.5, feet, 6.5, Math.PI / 2);
    pm.entryScanT = 1e9;
    pinCommit(pm, Math.PI / 2, { x: 11.5, z: 6.5 });
    let blockHop = false, stood = false, done = false, wasHop = false;
    for (let t = 0; t < 1500; t++) {
      tickFarmMob(pm, DT, (m) => m.target, pm.rand);
      if (pm.hop && !wasHop && Math.floor(pm.hop.toX) === 6 && Math.floor(pm.hop.toZ) === 6) blockHop = true;
      wasHop = !!pm.hop;
      if (Math.floor(pm.pos.x) === 6 && Math.floor(pm.pos.z) === 6 && pm.pos.y > SURFACE - 0.1) stood = true;
      if (pm.pos.x > 9.5 && pm.pos.y > SURFACE - 0.1) { done = true; break; }
    }
    assert.ok(blockHop, "solo: pinned roam hops onto the block");
    assert.ok(stood, "solo: pinned roam stands on the block");
    assert.ok(done, `solo: pinned roam crosses out (x=${pm.pos.x.toFixed(2)})`);
  }
  console.log("PASS float-solo-block-shore");

  // --- high shores never trigger a hop ------------------------------------
  {
    buildHighPool();
    const feet = floatTargetY(SURFACE, H);
    const mob = makeMob(kind, 6.5, feet, 6.5, Math.PI / 2);
    mob.followCool = 1e9;
    pinCommit(mob, Math.PI / 2, { x: 11.5, z: 6.5 });
    let sawHop = false, moved = 0;
    const sx = mob.pos.x, sz = mob.pos.z;
    for (let t = 0; t < 400; t++) {
      tickFarmMob(mob, DT, (m) => m.target, mob.rand);
      if (mob.hop) sawHop = true;
      moved = Math.max(moved, Math.hypot(mob.pos.x - sx, mob.pos.z - sz));
      assert.ok(!aabbIntersectsSolid(mob.pos.x, mob.pos.y, mob.pos.z, mob.hw, mob.h),
        `high: body in wall @tick${t}`);
      assert.ok(Math.abs(mob.pos.y - feet) < 0.12, `high: stays floating (y=${mob.pos.y.toFixed(3)})`);
    }
    assert.ok(!sawHop, "high: never hops onto a raised rim");
    assert.ok(moved > 0.3, `high: still steers in the water (moved ${moved.toFixed(2)} m)`);
  }
  console.log("PASS float-high-shore");

  // --- steering stays exclusive to float-capable mobs ----------------------
  {
    buildPool();
    const feet = floatTargetY(SURFACE, H);
    const mob = makeMob(kind, 6.5, feet, 6.5, Math.PI / 2, { floatCapable: false });
    pinCommit(mob, Math.PI / 2, { x: 11.5, z: 6.5 });
    for (let t = 0; t < 300; t++) {
      tickFarmMob(mob, DT, (m) => m.target, mob.rand);
      assert.ok(!aabbIntersectsSolid(mob.pos.x, mob.pos.y, mob.pos.z, mob.hw, mob.h),
        `gated: body in wall @tick${t}`);
    }
    assert.ok(Math.hypot(mob.pos.x - 6.5, mob.pos.z - 6.5) < 0.2,
      `gated: a non-floating mob holds station (x=${mob.pos.x.toFixed(2)})`);
    assert.ok(Math.abs(mob.pos.y - feet) < 0.05,
      `gated: universal 1/3 immersion still holds (y=${mob.pos.y.toFixed(3)})`);
  }
  console.log("PASS float-capability-gate");

  // --- deep pool entry: a dry float-capable mob steps down into 2-deep
  // water (no hop on entry — exactly one hop total, the exit), with only
  // brief transitional contact while tipping over the bank ----------------
  {
    buildDeepPool();
    const deepSurface = 3, deepFeet = floatTargetY(deepSurface, H);
    const mob = makeMob(kind, 2.5, 3, 6.5, Math.PI / 2);
    pinCommit(mob, Math.PI / 2, { x: 11.5, z: 6.5 });
    let sawWet = false, hopCount = 0, wasHop = false, overlapTicks = 0, minY = Infinity, done = false;
    for (let t = 0; t < 1500; t++) {
      tickFarmMob(mob, DT, (m) => m.target, mob.rand);
      if (liquidSurface(mob.pos.x, mob.pos.y, mob.pos.z, mob.hw, mob.h) != null) sawWet = true;
      if (mob.hop && !wasHop) hopCount++;
      wasHop = mob.hop != null;
      if (aabbIntersectsSolid(mob.pos.x, mob.pos.y, mob.pos.z, mob.hw, mob.h)) overlapTicks++;
      minY = Math.min(minY, mob.pos.y);
      assert.ok(mob.pos.y >= deepFeet - 1.0, `deep: never falls through (y=${mob.pos.y.toFixed(3)})`);
      if (mob.pos.x > 10.5) { done = true; break; }
    }
    assert.ok(done, `deep: crossed the deep pool (x=${mob.pos.x.toFixed(2)})`);
    assert.ok(sawWet, "deep: entered the water");
    assert.equal(hopCount, 1, `deep: exactly one hop (the exit, got ${hopCount})`);
    assert.ok(overlapTicks <= 40, `deep: transitional contact stays bounded (${overlapTicks} ticks)`);
    // Entry tip-over dip scales with body height (~5% of h): slack follows.
    assert.ok(minY >= deepFeet - 0.06 * H, `deep: never sank (minY=${minY.toFixed(3)})`);
    assert.ok(Math.abs(mob.pos.y - 3.01) < 0.08, `deep: stands on the far bank (y=${mob.pos.y.toFixed(3)})`);
  }
  console.log("PASS float-deep-entry");

  // --- green planner: float-walk strategy ----------------------------------
  assert.equal(pickStrategy({ walk: true }).key, "ground-walk", "walk alone keeps ground-walk");
  {
    const s = pickStrategy({ walk: true, float: true });
    assert.equal(s.key, "float-walk", "walk+float picks float-walk");
    assert.equal(s.moves3D, false, "float-walk stays flat for the green overlay");
  }
  console.log("PASS float-strategy-pick");

  {
    // Dry parity: float-walk plans dry ground exactly like ground-walk.
    resetWorld("over");
    setDimension("over");
    clearEntryClaims();
    for (let x = -6; x <= 10; x++) for (let z = -6; z <= 6; z++) setBlock(x, 0, z, STONE);
    const mob = makeMob(kind, 0.5, 1, 0.5, 0);
    const target = createTarget("block", { x: 5, y: 0, z: 0 });
    const dry = planPath(mob, target, { capabilities: { walk: true } });
    const wet = planPath(mob, target, { capabilities: { walk: true, float: true } });
    assert.ok(dry && wet, "parity: both strategies plan dry ground");
    const names = (cells) => cells.map((c) => `${c.x},${c.y},${c.z}`).join(" ");
    assert.equal(names(wet.cells), names(dry.cells), "parity: identical dry routes");
  }
  console.log("PASS float-dry-parity");

  {
    // Costs are purely geometric: entering and leaving liquid cost their
    // walk length only (no step surcharge), so the float plan crosses
    // whenever crossing is the shortest way — the small pool included —
    // while ground-walk always detours dry.
    const stepEdges = (cells) => cells.reduce((n, c, i) =>
      n + (i && (c.y !== cells[i - 1].y || !!c.wet !== !!cells[i - 1].wet) ? 1 : 0), 0);
    const geomLen = (cells) => {
      let s = 0;
      for (let i = 1; i < cells.length; i++) {
        const dx = Math.abs(cells[i].x - cells[i - 1].x), dz = Math.abs(cells[i].z - cells[i - 1].z);
        s += dx && dz ? Math.SQRT2 : 1;
      }
      return s;
    };
    {
      buildPool();
      const mob = makeMob(kind, 2.5, 2, 6.5, Math.PI / 2);
      const target = createTarget("block", { x: 10, y: 1, z: 6 });
      const p = planPath(mob, target, { capabilities: { walk: true, float: true } });
      assert.ok(p, "nav-step small pool: a route exists");
      assert.ok(p.cells.some((c) => c.wet), "nav-step small pool: crossing is geometrically shortest, the float route crosses");
      assert.equal(stepEdges(p.cells), 2, "nav-step small pool: entry + exit transitions");
      assert.ok(Math.abs(p.cost - geomLen(p.cells)) < 1e-9,
        `nav-step small pool: cost is purely geometric (${p.cost.toFixed(2)})`);
    }
    {
      buildLongPool();
      const mob = makeMob(kind, 2.5, 2, 0.5, Math.PI / 2);
      const target = createTarget("block", { x: 10, y: 1, z: 0 });
      const p = planPath(mob, target, { capabilities: { walk: true, float: true } });
      assert.ok(p, "nav-step long pool: a route across the pool exists");
      assert.ok(p.cells.some((c) => c.wet), "nav-step long pool: the float route crosses water");
      assert.equal(stepEdges(p.cells), 2, "nav-step long pool: entry + exit steps");
      assert.ok(Math.abs(p.cost - geomLen(p.cells)) < 1e-9,
        `nav-step long pool: cost is purely geometric (${p.cost.toFixed(2)})`);
      const dryOnly = planPath(mob, target, { capabilities: { walk: true } });
      assert.ok(dryOnly, "nav-step long pool: ground-walk routes around the pool");
      assert.ok(!dryOnly.cells.some((c) => c.wet), "nav-step long pool: ground-walk stays dry");
      assert.ok(p.cost < dryOnly.cost, "nav-step long pool: crossing still beats the long dry detour");
    }
    {
      // Starting in the water: the single shore exit pays one step.
      buildPool();
      const feet = floatTargetY(SURFACE, H);
      const mob = makeMob(kind, 6.5, feet, 6.5, Math.PI / 2);
      const p = planPath(mob, createTarget("block", { x: 10, y: 1, z: 6 }),
        { capabilities: { walk: true, float: true } });
      assert.ok(p, "nav-step start wet: a route out exists");
      assert.equal(stepEdges(p.cells), 1, "nav-step start wet: exactly the exit step");
      assert.ok(Math.abs(p.cost - geomLen(p.cells)) < 1e-9,
        `nav-step start wet: cost is purely geometric (${p.cost.toFixed(2)})`);
    }
  }
  console.log("PASS float-nav-through-water");

  {
    // Floating starts plan too, and the executor walks the green route out.
    buildPool();
    const feet = floatTargetY(SURFACE, H);
    const mob = makeMob(kind, 6.5, feet, 6.5, Math.PI / 2);
    const target = createTarget("block", { x: 10, y: 1, z: 6 });
    const started = planPath(mob, target, { capabilities: { walk: true, float: true } });
    assert.ok(started, "nav: a floating mob plans from the water");
    // Executor leg on the long pool: crossing is geometrically far
    // shorter than the dry detour, so the dry mob takes the water route.
    buildLongPool();
    const mob2 = makeMob(kind, 2.5, 2, 0.5, Math.PI / 2, { rand: mulberry32(7) });
    assert.ok(assignNav(mob2, createTarget("block", { x: 10, y: 1, z: 0 }),
      { capabilities: { walk: true, float: true } }),
      "nav-exec: a dry mob takes the water route");
    let sawHop = false, done = false;
    for (let t = 0; t < 2500; t++) {
      tickFarmMob(mob2, DT, (m, r) => strideTarget(m, null, r) ?? m.target, mob2.rand);
      if (mob2.hop) sawHop = true;
      assert.ok(!aabbIntersectsSolid(mob2.pos.x, mob2.pos.y, mob2.pos.z, mob2.hw, mob2.h),
        `nav-exec: body in wall @tick${t}`);
      if (!mob2.nav && mob2.pos.x > 9.5) { done = true; break; }
    }
    assert.ok(done, `nav-exec: walked the green route out (x=${mob2.pos.x.toFixed(2)})`);
    assert.ok(sawHop, "nav-exec: exited the water with a hop");
  }
  console.log("PASS float-nav-exec");

  // --- the exit is a true ballistic parabola --------------------------------
  {
    buildPool();
    const feet = floatTargetY(SURFACE, H);
    // Natural trigger distance: nose contact with the rim, body clear of it.
    const mob = makeMob(kind, 7.5, feet, 6.5, Math.PI / 2);
    const hop = shoreExitTarget(mob, 1, 0);
    assert.ok(hop, "ballistic: an exit solves");
    // Descriptor identities: constant horizontal velocity, gravity-solved
    // vertical launch, peak from physics, exact landing at duration end.
    assert.ok(Math.abs(hop.vx - (hop.toX - hop.fromX) / hop.dur) < 1e-9, "ballistic: constant vx");
    assert.ok(Math.abs(hop.vz - (hop.toZ - hop.fromZ) / hop.dur) < 1e-9, "ballistic: constant vz");
    assert.ok(Math.abs(hop.vy0 - (hop.toY - hop.fromY + 0.5 * GRAVITY * hop.dur * hop.dur) / hop.dur) < 1e-9,
      "ballistic: vy0 solves the landing");
    assert.ok(Math.abs(hop.peak - hop.vy0 * hop.vy0 / (2 * GRAVITY)) < 1e-9, "ballistic: peak from physics");
    // Manual integration follows y(t) = y0 + vy0·t − ½·g·t² exactly.
    mob.hop = { ...hop };
    let maxY = -Infinity, ticks = 0;
    for (;;) {
      const t = Math.min(mob.hop.t + DT, mob.hop.dur);
      const expectY = hop.fromY + hop.vy0 * t - 0.5 * GRAVITY * t * t;
      const expectX = hop.fromX + hop.vx * t;
      const landed = stepShoreHop(mob, DT);
      ticks++;
      if (!landed) {
        assert.ok(Math.abs(mob.pos.y - expectY) < 1e-9, `ballistic: parabolic y @tick${ticks}`);
        assert.ok(Math.abs(mob.pos.x - expectX) < 1e-9, `ballistic: linear x @tick${ticks}`);
      }
      maxY = Math.max(maxY, mob.pos.y);
      assert.ok(!aabbIntersectsSolid(mob.pos.x, mob.pos.y, mob.pos.z, mob.hw, mob.h),
        `ballistic: body in wall @tick${ticks}`);
      if (landed) break;
      assert.ok(ticks < 500, "ballistic: lands in bounded time");
    }
    assert.ok(Math.abs(maxY - (hop.fromY + hop.peak)) < 0.05, `ballistic: reaches the predicted peak (${maxY.toFixed(2)})`);
    assert.ok(Math.abs(mob.pos.x - hop.toX) < 1e-9 && Math.abs(mob.pos.y - hop.toY) < 1e-9,
      "ballistic: touchdown is exact");
  }
  console.log("PASS float-hop-ballistics");

  // --- rise entry: water one block above the bank still admits -----------
  {
    buildRisePool();
    const feet = floatTargetY(4, H);
    const mob = makeMob(kind, 2.5, 3, 6.5, Math.PI / 2);
    pinCommit(mob, Math.PI / 2, { x: 11.5, z: 6.5 });
    let sawWet = false, hops = 0, wasHop = false, done = false;
    for (let t = 0; t < 1500; t++) {
      tickFarmMob(mob, DT, (m) => m.target, mob.rand);
      if (liquidSurface(mob.pos.x, mob.pos.y, mob.pos.z, mob.hw, mob.h) != null) sawWet = true;
      if (mob.hop && !wasHop) hops++;
      wasHop = mob.hop != null;
      assert.ok(!aabbIntersectsSolid(mob.pos.x, mob.pos.y, mob.pos.z, mob.hw, mob.h),
        `rise: body in wall @tick${t} (${mob.pos.x.toFixed(2)},${mob.pos.z.toFixed(2)})`);
      if (mob.pos.x > 10.5) { done = true; break; }
    }
    assert.ok(done, `rise: crossed the raised water (x=${mob.pos.x.toFixed(2)})`);
    assert.ok(sawWet, "rise: entered the water");
    // Unified liquid->air exit: the rim steps out laterally over the real
    // landing below and drops with gravity — no hop needed when the bank is
    // already underfoot.
    assert.equal(hops, 0, `rise: walks out and drops, no hop (got ${hops})`);
    assert.ok(Math.abs(mob.pos.y - 3.01) < 0.08, `rise: stands on the far bank (y=${mob.pos.y.toFixed(3)})`);
  }
  console.log("PASS float-rise-entry");

  // --- high bank over deep water: below-feet water vs the dry drop window -
  // Surface 2 sits 2 below the bank feet (4). Entry descent is the DRY
  // window: pig/cow drop 1 < 2 refuse and stay dry on the bank; the cat's
  // dry drop 5 admits the descent, drops in, floats at the surface — and
  // there the wet window (global 1) bars the climb back to the far bank.
  {
    buildHighBankPool();
    const mob = makeMob(kind, 2.5, 4, 6.5, Math.PI / 2);
    pinCommit(mob, Math.PI / 2, { x: 11.5, z: 6.5 });
    const admitted = (mob.maxDrop ?? 1) >= 2;
    let sawWet = false;
    for (let t = 0; t < 600; t++) {
      tickFarmMob(mob, DT, (m) => m.target, mob.rand);
      if (liquidSurface(mob.pos.x, mob.pos.y, mob.pos.z, mob.hw, mob.h) != null) sawWet = true;
      assert.ok(!aabbIntersectsSolid(mob.pos.x, mob.pos.y, mob.pos.z, mob.hw, mob.h),
        `high-bank: body in wall @tick${t}`);
      if (!admitted) assert.ok(Math.abs(mob.pos.y - 4) < 0.06, `high-bank: stays dry (y=${mob.pos.y.toFixed(3)})`);
    }
    assert.equal(sawWet, admitted,
      `high-bank: entry follows the dry drop window (drop=${mob.maxDrop}, admitted=${admitted})`);
    if (admitted) assert.ok(Math.abs(mob.pos.y - floatTargetY(2, H)) < 0.15,
      `high-bank: admitted kind floats at the surface, wet window bars the climb out (y=${mob.pos.y.toFixed(3)})`);
  }
  console.log("PASS float-bank-above-refused");

  // --- deep lava at bank level: lava reads exactly like water --------------
  {
    buildLavaPool();
    const feet = floatTargetY(3, H);
    const mob = makeMob(kind, 2.5, 3, 6.5, Math.PI / 2);
    pinCommit(mob, Math.PI / 2, { x: 11.5, z: 6.5 });
    let sawLava = false, hops = 0, wasHop = false, done = false;
    for (let t = 0; t < 1500; t++) {
      tickFarmMob(mob, DT, (m) => m.target, mob.rand);
      if (getBlock(Math.floor(mob.pos.x), Math.floor(mob.pos.y), Math.floor(mob.pos.z)) === LAVA) sawLava = true;
      if (mob.hop && !wasHop) hops++;
      wasHop = mob.hop != null;
      assert.ok(!aabbIntersectsSolid(mob.pos.x, mob.pos.y, mob.pos.z, mob.hw, mob.h),
        `lava: body in wall @tick${t} (${mob.pos.x.toFixed(2)},${mob.pos.z.toFixed(2)})`);
      if (mob.pos.x > 10.5) { done = true; break; }
    }
    assert.ok(done, `lava: crossed the lava pool (x=${mob.pos.x.toFixed(2)})`);
    assert.ok(sawLava, "lava: floated on lava like on water");
    assert.equal(hops, 1, `lava: exactly one hop (the exit, got ${hops})`);
    assert.ok(Math.abs(mob.pos.y - 3.01) < 0.08, `lava: stands on the far bank (y=${mob.pos.y.toFixed(3)})`);
  }
  console.log("PASS float-lava-crossing");

  // --- sunk mob: systematic rise back to the shared float level ------------
  // A body dropped to the floor rises to its float level (buoyancy, same law
  // as the player swim). Once afloat it is a free float roam like any other
  // — with open strides it may wander out onto the bank, so the assert is
  // that it touched the float level, never that it stayed mid-pool.
  {
    buildDeepPool();
    const feet = floatTargetY(3, H);
    const mob = makeMob(kind, 6.5, 1.0, 6.5, 0);
    mob.target = null;
    mob.wanderT = 0;
    let minY = Infinity, nearFeet = Infinity;
    for (let t = 0; t < 200; t++) {
      tickFarmMob(mob, DT, (m, r) => strideTarget(m, null, r) ?? m.target, mob.rand);
      minY = Math.min(minY, mob.pos.y);
      nearFeet = Math.min(nearFeet, Math.abs(mob.pos.y - feet));
      assert.ok(!aabbIntersectsSolid(mob.pos.x, mob.pos.y, mob.pos.z, mob.hw, mob.h),
        `rise: body in wall @tick${t}`);
    }
    assert.ok(minY >= 0.95, `rise: never sinks (minY=${minY.toFixed(3)})`);
    assert.ok(nearFeet < 0.15, `rise: rose to the float level (gap=${nearFeet.toFixed(3)})`);
  }
  console.log("PASS float-rise-from-depth");

  // --- shared buoyancy law: mob and player step the same velocities --------
  {
    assert.equal(FLOAT_ACCEL, 8, "buoyancy accel matches the player swim");
    assert.equal(FLOAT_AREA, 10, "buoyancy far-zone matches the player swim");
    assert.equal(FLOAT_BRAKE, 2.0, "buoyancy spring rate matches the player swim");
    assert.equal(FLOAT_MAX, 64, "buoyancy clamp matches the player swim");
    // Deep zone: pure acceleration.
    assert.ok(Math.abs(floatVelY(0, 20, DT) - 8 * DT) < 1e-12, "deep: vel += 8*dt");
    // Near zone: spring toward err*4 at dt*4.
    const want = 1 * 4;
    assert.ok(Math.abs(floatVelY(0, 1, DT) - (want * Math.min(1, DT * 4))) < 1e-12, "near: spring chase");
    // Entry damping mirrors the player controller (*0.3).
    assert.ok(Math.abs(dampFloatEntryVelY(-10) - -3) < 1e-12, "entry: keeps 30% of the fall");
    // Clamp both ways.
    assert.equal(floatVelY(1000, 20, DT), FLOAT_MAX, "clamp top");
    assert.equal(floatVelY(-1000, -5, DT), -FLOAT_MAX, "clamp bottom");
    // Per-body depth only: same surface, distinct targets.
    assert.ok(Math.abs(buoyTargetY(13, 0.95) - 12.05) < 1e-12, "player depth 0.95");
    assert.ok(Math.abs(buoyTargetY(13, H / 3) - floatTargetY(13, H)) < 1e-12, "mob depth h/3");
  }
  console.log("PASS float-shared-law");

  // --- tall lava column: same fast rise as the player, with the top pop ----
  function buildTallColumn(liquid, depthTop) {
    resetWorld("over");
    setDimension("over");
    clearEntryClaims();
    for (let x = 0; x <= 12; x++) for (let z = 0; z <= 12; z++) setBlock(x, 0, z, STONE);
    for (let y = 1; y <= depthTop; y++)
      for (let x = 4; x <= 8; x++) for (let z = 4; z <= 8; z++) setBlock(x, y, z, liquid);
  }
  {
    buildTallColumn(WATER, 12);
    const SURFACE = 13;
    assert.equal(trueLiquidSurfaceTopAt(6.5, 6.5, specCircles(LIVESTOCK_SPECS[kind]).hw, 1.0), SURFACE, "true surface reads the column top from depth");
    const feet = floatTargetY(SURFACE, H);
    const mob = makeMob(kind, 6.5, 1.0, 6.5, 0);
    mob.target = null;
    mob.wanderT = 0;
    let minY = Infinity, maxY = -Infinity, ticksToLevel = -1;
    for (let t = 0; t < 600; t++) {
      tickFarmMob(mob, DT, (m, r) => strideTarget(m, null, r) ?? m.target, mob.rand);
      minY = Math.min(minY, mob.pos.y);
      maxY = Math.max(maxY, mob.pos.y);
      if (ticksToLevel < 0 && mob.pos.y >= feet - 0.1) ticksToLevel = t;
      assert.ok(!aabbIntersectsSolid(mob.pos.x, mob.pos.y, mob.pos.z, mob.hw, mob.h),
        `column: body in wall @tick${t}`);
      // Keep the rise purely vertical: pin the drift back to the column.
      mob.pos.x = 6.5; mob.pos.z = 6.5;
    }
    assert.ok(minY >= 0.95, `column: never sinks (minY=${minY.toFixed(3)})`);
    assert.ok(ticksToLevel >= 0 && ticksToLevel < 300, `column: fast rise like the player (${ticksToLevel} ticks)`);
    assert.ok(maxY > feet + 0.05, `column: overshoot pop above the float level (maxY=${maxY.toFixed(3)} vs ${feet.toFixed(3)})`);
    assert.ok(Math.abs(mob.pos.y - feet) < 0.15, `column: settles at the float level (y=${mob.pos.y.toFixed(3)})`);
  }
  console.log("PASS float-tall-column-pop");

  // --- tall lava column reads exactly like water -----------------------------
  {
    buildTallColumn(LAVA, 12);
    const SURFACE = 13;
    assert.equal(trueLiquidSurfaceTopAt(6.5, 6.5, specCircles(LIVESTOCK_SPECS[kind]).hw, 1.0), SURFACE, "lava: true surface reads the column top");
    const feet = floatTargetY(SURFACE, H);
    const mob = makeMob(kind, 6.5, 1.0, 6.5, 0);
    mob.target = null;
    mob.wanderT = 0;
    let maxY = -Infinity;
    for (let t = 0; t < 600; t++) {
      tickFarmMob(mob, DT, (m, r) => strideTarget(m, null, r) ?? m.target, mob.rand);
      maxY = Math.max(maxY, mob.pos.y);
      assert.ok(!aabbIntersectsSolid(mob.pos.x, mob.pos.y, mob.pos.z, mob.hw, mob.h),
        `lava-column: body in wall @tick${t}`);
      mob.pos.x = 6.5; mob.pos.z = 6.5;
    }
    assert.ok(maxY > feet + 0.05, `lava-column: same pop as water (maxY=${maxY.toFixed(3)})`);
    assert.ok(Math.abs(mob.pos.y - feet) < 0.15, `lava-column: settles at the float level (y=${mob.pos.y.toFixed(3)})`);
  }
  console.log("PASS float-tall-lava-pop");

}
console.log("float.test.mjs: ALL PASS");
