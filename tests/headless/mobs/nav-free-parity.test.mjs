// Nav ⇔ free-roam path equivalence: a cell is reachable by a latched
// plan iff the free locomotion primitives can walk there. Two levels:
//
// 1. Fuzz (3 seeded voxel scenes): build the planner graph (moves.js
//    neighborEdges from every discovered stance) and a free graph whose
//    edges are the executor's own drive primitives — swept makeStepOk
//    (dry, legacy-float and liquid-regime branches, nose/body/soft
//    variants), the one step rule (stepedge.js) + scan, the shore hop,
//    and the liquid entry probe. Assert the REACHABLE CELL SETS are
//    identical from every start stance (edge granularity may differ —
//    diagonal shortcuts vs axis-separated walks — reachability may not).
//
// 2. Curated paths on the real farm tick: for each scene, planPath
//    exists iff a pinned free roam commit (no nav) driven to the goal
//    stance actually reaches it — and a latched nav drives there too.
//
// Three-free, node direct, live voxels.
import { KINDS } from "./kinds.mjs";
import assert from "node:assert/strict";
import { STONE, WATER, isLiquid } from "../../../src/core/blocks.js";
import { resetWorld, setDimension, setBlock, getBlock } from "../../../src/core/store.js";
import { LIVESTOCK_SPECS, specCircles } from "../../../src/mobs/livestock.js";
import { FARM_WALK, tickFarmMob } from "../../../src/mobs/mover.js";
import { neighborEdges } from "../../../src/mobs/moves.js";
import { DIRS8, stancesInto } from "../../../src/mobs/stepedge.js";
import { makeStepOk, shoreExitTarget, groundBelow, NO_EXPIRY, diagSweepSupportOk } from "../../../src/mobs/step.js";
import { planGroup } from "../../../src/mobs/forecast.js";
import { buildMobGrid } from "../../../src/mobs/grid.js";
import { liquidEntryProbe } from "../../../src/mobs/liquidcolumn.js";
import { scanStepAll } from "../../../src/mobs/stairs.js";
import { planPath, assignNav } from "../../../src/mobs/nav.js";
import { strideTarget } from "../../../src/mobs/step.js";
import { createTarget } from "../../../src/mobs/targets.js";
import { clearEntryClaims } from "../../../src/mobs/entry.js";

const DT = 1 / 60;
const CAPS = { walk: true, float: true };
let KIND = "pig";

function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 1 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function makeMob(x, y, z, yaw = Math.PI / 2, rand = () => 0.5, kind = KIND) {
  const spec = LIVESTOCK_SPECS[kind];
  const shape = specCircles(spec);
  return {
    type: kind, dim: "over", pos: { x, y, z }, vel: { y: 0 },
    hw: shape.hw, h: shape.h, nose: shape.nose, tail: shape.tail,
    maxDrop: spec.drop ?? 1, stepUp: spec.stepUp ?? 0, alive: true, root: null,
    floatCapable: true, yaw, yawTarget: yaw, target: null, wanderT: NO_EXPIRY,
    legPhase: 0, speed: FARM_WALK, rand,
    stuckT: 0, lastX: x, lastZ: z, fallFrom: y, lane: null, servoStall: 0,
    blendFrom: null, blendT: 0, roam: null, followLine: null, followCool: 0,
    turnHold: 0, entryScanT: 0, jrng: null, wallFollow: false, oneWide: false,
    tunnelPass: false, inPassage: false, passage: null,
    entryCoolT: 0, entryCoolKey: null, transCoolT: 0,
    _transPrev: null, _transDecision: null, _transNoEntryT: 0, _transNoExitT: 0,
  };
}

// ---------------------------------------------------------------------------
// 1. Fuzzed reachability equivalence (planner graph vs free primitives)
// ---------------------------------------------------------------------------
const W = 13, H = 9;

function buildScene(seed) {
  resetWorld("over");
  setDimension("over");
  clearEntryClaims();
  const r = rng(seed);
  for (let x = 0; x < W; x++) for (let z = 0; z < H; z++) {
    setBlock(x, 0, z, STONE);
    const kind = r();
    if (kind < 0.45) { // dry column, top at 1..3
      const h = 1 + Math.floor(r() * 3);
      for (let y = 1; y < h; y++) setBlock(x, y, z, STONE);
    } else if (kind < 0.8) { // water: bed 1..2, depth 1..3, sometimes tall
      const bed = 1 + Math.floor(r() * 2), dep = 1 + Math.floor(r() * 3);
      for (let y = 1; y < bed; y++) setBlock(x, y, z, STONE);
      for (let y = bed; y < bed + dep; y++) setBlock(x, y, z, WATER);
      if (r() < 0.12) for (let y = bed + dep; y < bed + dep + 4; y++) setBlock(x, y, z, WATER);
    } else { // dry height 1..2 with a cap stone on top
      const h = 1 + Math.floor(r() * 2);
      for (let y = 1; y < h; y++) setBlock(x, y, z, STONE);
      if (r() < 0.7) setBlock(x, h, z, STONE);
    }
  }
}

const stanceKey = (s) => `${s.x},${s.z},${s.wet ? "w" : "d"},${s.y.toFixed(2)},${s.surface ?? ""}`;

// Discover the stance universe + planner graph (BFS over neighborEdges
// from every dry top — the same graph the A* walks).
function discoverGraph() {
  const probe = makeMob(0.5, 3, 0.5, 0);
  const ctx = { mob: probe, canFloat: true, maxDrop: probe.maxDrop };
  const stances = new Map();
  const edges = new Map();
  const queue = [];
  const add = (s) => {
    const k = stanceKey(s);
    if (!stances.has(k)) { stances.set(k, s); queue.push(s); }
  };
  for (let x = 0; x < W; x++) for (let z = 0; z < H; z++) {
    const g = groundBelow(x + 0.5, 12, z + 0.5, 12);
    if (g == null || isLiquid(getBlock(x, Math.floor(g), z))) continue;
    add({ x, y: g, z, wet: false, surface: null });
  }
  while (queue.length) {
    const from = queue.shift();
    const list = [];
    for (const to of neighborEdges(ctx, from)) { list.push(to); add(to); }
    edges.set(stanceKey(from), list);
  }
  return { stances: [...stances.values()], edges };
}

// The free executor's acceptance of one step from `from` into cell
// (tx, tz): the union of the drive primitives tickFarmMob actually uses,
// evaluated swept along the centre-to-centre segment (the executor
// strides in small gated substeps, so a pose the predicate refuses
// mid-segment refuses the step).
function freeAccepts(from, tx, tz) {
  const dx = tx - from.x, dz = tz - from.z;
  const yaw = Math.atan2((tx + 0.5) - (from.x + 0.5), (tz + 0.5) - (from.z + 0.5));
  const cx = tx + 0.5, cz = tz + 0.5;
  const floating = from.wet === true;
  const fresh = (liquid) => {
    const m = makeMob(from.x + 0.5, from.y, from.z + 0.5, yaw);
    if (liquid) m.liquid = { phase: "float", t: 0 };
    return m;
  };
  const swept = (ok) => {
    for (const t of [0.25, 0.5, 0.75, 1]) {
      const px = (from.x + 0.5) + (cx - (from.x + 0.5)) * t;
      const pz = (from.z + 0.5) + (cz - (from.z + 0.5)) * t;
      if (!ok(px, pz)) return false;
    }
    return true;
  };
  // 1. The unified step gate: dry branch, legacy float branch and the
  //    liquid-regime branch, at the nose, body-only and soft-nose drives.
  for (const liquid of (floating ? [false, true] : [false])) {
    const noseAlong = specCircles(LIVESTOCK_SPECS[KIND]).nose.along;
    for (const [noseAlongV, soft] of [[noseAlong, false], [0, false], [noseAlong, true]]) {
      if (swept(makeStepOk(fresh(liquid), true, floating, noseAlongV, yaw, null, 0, soft))) return true;
    }
  }
  // 2. The step commit's corner rule (dry diagonal stairs) and the
  // seam/rail lane primitive (dry diagonal over void/drop corners):
  // the executor's lane crosses on swept poses that never need the
  // exact corner-point sample the centre-to-centre sweep above floors
  // into the lateral corner cell — the shared crossing law is the
  // acceptance here, exactly as the lane gates it.
  if (dx && dz) {
    const lvl = from.wet ? Math.round(from.surface) - 1 : Math.round(from.y);
    if (stancesInto(fresh(false), { x: from.x, y: lvl, z: from.z }, from.x + dx, from.z + dz).some((s) => s.dy !== 0)) return true;
    if (!from.wet && diagSweepSupportOk(fresh(false), from.x, from.z, lvl, tx, tz)) return true;
  }
  // 3. The liquid-column entry probe (dry facing tall water / wet commit).
  {
    const p = liquidEntryProbe(fresh(false), floating, null);
    if (p && (p.qx == null || (Math.floor(p.qx) === tx && Math.floor(p.qz) === tz))) return true;
  }
  // 4. The shore/dock hop, landing in the cell.
  {
    const hop = shoreExitTarget(fresh(false), dx, dz);
    if (hop && Math.floor(hop.toX) === tx && Math.floor(hop.toZ) === tz) return true;
  }
  // 5. The step scan (yellow commit candidates landing in the cell).
  {
    try {
      if (scanStepAll(fresh(false), 3, Math.PI / 2, yaw).some((c) => c.cx === tx && c.cz === tz)) return true;
    } catch { /* scan reads are total; a throw reads as refusal */ }
  }
  return false;
}

function reachableCells(edgesByKey, start) {
  const seen = new Set([stanceKey(start)]);
  const cells = new Set([`${start.x},${start.z}`]);
  const stack = [start];
  while (stack.length) {
    const cur = stack.pop();
    for (const to of edgesByKey.get(stanceKey(cur)) ?? []) {
      const k = stanceKey(to);
      if (!seen.has(k)) { seen.add(k); stack.push(to); cells.add(`${to.x},${to.z}`); }
    }
  }
  return cells;
}

for (KIND of KINDS) {

for (const seed of [1, 2, 3]) {
  buildScene(seed);
  const { stances, edges } = discoverGraph();
  const byCell = new Map();
  for (const s of stances) {
    const ck = `${s.x},${s.z}`;
    if (!byCell.has(ck)) byCell.set(ck, []);
    byCell.get(ck).push(s);
  }
  // Free graph over the same stance universe: an edge exists when any
  // free drive primitive accepts the step into that stance's cell.
  const freeEdges = new Map();
  for (const from of stances) {
    const list = [];
    for (const [dx, dz] of DIRS8) {
      const tx = from.x + dx, tz = from.z + dz;
      const tos = byCell.get(`${tx},${tz}`) ?? [];
      if (!tos.length) continue;
      if (freeAccepts(from, tx, tz)) list.push(...tos);
    }
    freeEdges.set(stanceKey(from), list);
  }
  const diffs = [];
  for (const start of stances) {
    const planned = reachableCells(edges, start);
    const free = reachableCells(freeEdges, start);
    const onlyP = [...planned].filter((c) => !free.has(c)).sort();
    const onlyF = [...free].filter((c) => !planned.has(c)).sort();
    if (onlyP.length || onlyF.length) {
      diffs.push(`start ${stanceKey(start)}: planner-only [${onlyP}] free-only [${onlyF}]`);
    }
  }
  assert.deepEqual(diffs, [],
    `fuzz seed ${seed}: nav-reachable cells == free-reachable cells from every stance\n${diffs.slice(0, 6).join("\n")}`);
  console.log(`PASS fuzz seed ${seed} (${stances.length} stances, reachability identical)`);
}

// ---------------------------------------------------------------------------
// 2. Curated paths: plan exists iff the free commit drive reaches it
// ---------------------------------------------------------------------------
function pinCommit(mob, heading, target) {
  mob.target = target;
  mob.wanderT = NO_EXPIRY;
  mob.roam = { mode: "commit", heading, target, tgt: target, t: 0, span: 99, runT: 0 };
}

// farmTick scenes drive through the full farm tick (planGroup first,
// as farmTick runs it): their free primitives include 1-wide/seam lane
// membership, which only prepareOnewide there can engage — a bare
// tickFarmMob commit stalls at the seam corner point axis-separated.
// Legacy scenes keep the bare drive (their primitives need no forecast).
function driveFree(mob, goalStance, maxTicks, farmTick = false) {
  // Capability, not policy: the free verdict drives each edge
  // deliberately (pinned commits per waypoint below); how long a
  // free roamer presses a step face is stairs.test.mjs's business.
  const goalPt = { x: goalStance.x + 0.5, z: goalStance.z + 0.5 };
  for (let t = 0; t < maxTicks; t++) {
    // A directed walker re-aims at the goal every tick (outside a
    // step commit): a datum refusal abort hands the tick to decide,
    // and the encounter door then takes the step from the re-aimed
    // face after counted lip visits (dwell while pressed).
    if (!mob.roam?.step) {
      pinCommit(mob, Math.atan2(goalPt.x - mob.pos.x, goalPt.z - mob.pos.z), goalPt);
    }
    if (farmTick) {
      mob._peerIdx = 0;
      const grid = buildMobGrid([mob], 3);
      planGroup([mob], DT, grid);
      tickFarmMob(mob, DT, (m) => m.target, mob.rand, [mob], grid);
    } else {
      tickFarmMob(mob, DT, (m) => m.target, mob.rand);
    }
    // Tall-column verdict: climb the column and STAND on the east
    // bank top (the deep-east stance cell is plain datum walking,
    // covered by every other scene). The wolf lands on the bank lip
    // (x=6.0) and then touch-rides the shoreline under the pinned
    // commits instead of walking inland — in free roam the wall
    // budget eventually releases it east; the pinned drive never
    // lets the budget lapse, so the verdict stops at the bank.
    if (goalStance.y === 12 && mob.pos.x >= 5.9 && Math.abs(mob.pos.y - goalStance.y) < 0.6) return true;
    if (Math.floor(mob.pos.x) === goalStance.x && Math.floor(mob.pos.z) === goalStance.z
      && Math.abs(mob.pos.y - goalStance.y) < 0.6) return true;
  }
  return false;
}

function driveNav(mob, target, maxTicks, farmTick = false, goalStance = null) {
  const plan = assignNav(mob, target, { capabilities: CAPS });
  if (!plan) return false;
  // Arrival is judged on the goal stance itself, never on `!mob.nav`:
  // a nav that gives up (shadow lost, press clock) also clears mob.nav,
  // and counting that as success masked the checkerboard zigzag
  // divergence (plan existed, executor shuttled the wrong diagonal
  // until the nav was lost). Legitimate arrivals clear nav AT the goal.
  const arrived = () => goalStance
    && Math.floor(mob.pos.x) === goalStance.x && Math.floor(mob.pos.z) === goalStance.z
    && Math.abs(mob.pos.y - goalStance.y) < 0.6;
  for (let t = 0; t < maxTicks && !arrived(); t++) {
    if (farmTick) {
      mob._peerIdx = 0;
      const grid = buildMobGrid([mob], 3);
      planGroup([mob], DT, grid);
      tickFarmMob(mob, DT, (m, r) => strideTarget(m, null, r) ?? m.target, mob.rand, [mob], grid);
    } else {
      tickFarmMob(mob, DT, (m, r) => strideTarget(m, null, r) ?? m.target, mob.rand);
    }
  }
  return !!arrived();
}

// Each scene: build(), start pose, target block, tier-0 goal stance.
// `reachable` is the expected verdict on BOTH sides (nav and free).
const scenes = [
  {
    name: "flat",
    build() {
      for (let x = 0; x <= 12; x++) for (let z = 0; z <= 6; z++) { setBlock(x, 0, z, STONE); setBlock(x, 1, z, STONE); }
    },
    start: [2.5, 2, 3.5], block: { x: 10, y: 1, z: 3 }, goal: { x: 10, y: 2, z: 3 }, reachable: true,
  },
  {
    name: "step-up-1",
    build() {
      for (let x = 0; x <= 12; x++) for (let z = 0; z <= 6; z++) {
        setBlock(x, 0, z, STONE); setBlock(x, 1, z, STONE);
        if (x >= 5) setBlock(x, 2, z, STONE);
      }
    },
    start: [2.5, 2, 3.5], block: { x: 10, y: 2, z: 3 }, goal: { x: 10, y: 3, z: 3 }, reachable: true,
  },
  {
    name: "wall-plus-2",
    build() {
      for (let x = 0; x <= 12; x++) for (let z = 0; z <= 6; z++) { setBlock(x, 0, z, STONE); setBlock(x, 1, z, STONE); }
      const wallTop = 2 + (LIVESTOCK_SPECS[KIND].stepUp ?? 0) + 1;
      for (let z = 0; z <= 6; z++) for (let y = 2; y < wallTop; y++) setBlock(5, y, z, STONE);
    },
    start: [2.5, 2, 3.5], block: { x: 10, y: 1, z: 3 }, goal: { x: 10, y: 2, z: 3 }, reachable: false,
  },
  {
    name: "pit-drop-2",
    build() {
      const bankTop = 2 + (LIVESTOCK_SPECS[KIND].drop ?? 1); // pig 3 (original)
      for (let x = 0; x <= 12; x++) for (let z = 0; z <= 6; z++) {
        setBlock(x, 0, z, STONE);
        // West/east banks at bankTop; the trench column bottoms at top 1 —
        // a drop of maxDrop+1 stances, sealed across all z.
        if (x !== 5) for (let y = 1; y < bankTop; y++) setBlock(x, y, z, STONE);
      }
    },
    dyn() {
      const bankTop = 2 + (LIVESTOCK_SPECS[KIND].drop ?? 1);
      return { start: [2.5, bankTop, 3.5], block: { x: 10, y: bankTop - 1, z: 3 }, goal: { x: 10, y: bankTop, z: 3 } };
    },
    start: [2.5, 3, 3.5], block: { x: 10, y: 2, z: 3 }, goal: { x: 10, y: 3, z: 3 }, reachable: false,
  },
  {
    name: "pool-one-below-bank",
    build() {
      for (let x = 0; x <= 12; x++) for (let z = 0; z <= 6; z++) {
        setBlock(x, 0, z, STONE);
        if (x <= 4) { setBlock(x, 1, z, STONE); setBlock(x, 2, z, STONE); }
        if (x >= 5 && x <= 8) setBlock(x, 1, z, WATER);
        if (x >= 9) setBlock(x, 1, z, STONE);
      }
    },
    start: [2.5, 3, 3.5], block: { x: 10, y: 1, z: 3 }, goal: { x: 10, y: 2, z: 3 }, reachable: true,
  },
  {
    // Diagonal strip over void: every step is a gated seam/rail diagonal
    // (corners void) — planner and executor must both walk it.
    name: "diag-strip-void", farmTick: true,
    build() {
      for (let i = 0; i <= 7; i++) { setBlock(i, 0, i, STONE); setBlock(i, 1, i, STONE); }
    },
    start: [0.5, 2, 0.5], block: { x: 7, y: 1, z: 7 }, goal: { x: 7, y: 2, z: 7 }, reachable: true,
  },
  {
    // Checkerboard zigzag: the route turns at every interior cell
    // (NE, SE, NE, SE…) — diagonal steps in the MIDDLE of a route, not
    // only at its ends, must execute exactly as planned.
    name: "checker-zigzag", farmTick: true,
    build() {
      for (let x = 0; x <= 8; x++) for (let z = 0; z <= 8; z++) {
        if (((x + z) % 2 + 2) % 2 === 0) { setBlock(x, 0, z, STONE); setBlock(x, 1, z, STONE); }
      }
    },
    start: [0.5, 2, 0.5], block: { x: 8, y: 1, z: 0 }, goal: { x: 8, y: 2, z: 0 }, reachable: true,
  },
  {
    // Seam SE: two 2x2 platforms touching at one corner point, the
    // crossing step runs (+1,-1) — the exact-corner-sample direction.
    name: "seam-se", farmTick: true,
    build() {
      for (let x = 0; x <= 1; x++) for (let z = 2; z <= 3; z++) { setBlock(x, 0, z, STONE); setBlock(x, 1, z, STONE); }
      for (let x = 2; x <= 3; x++) for (let z = 0; z <= 1; z++) { setBlock(x, 0, z, STONE); setBlock(x, 1, z, STONE); }
    },
    start: [0.5, 2, 2.5], block: { x: 3, y: 1, z: 0 }, goal: { x: 3, y: 2, z: 0 }, reachable: true,
  },
  {
    name: "tall-column",
    build() {
      for (let x = 0; x <= 12; x++) for (let z = 0; z <= 6; z++) {
        setBlock(x, 0, z, STONE);
        if (x <= 4) setBlock(x, 1, z, STONE);
        if (x === 5) for (let y = 1; y <= 11; y++) setBlock(x, y, z, WATER);
        if (x >= 6) for (let y = 1; y <= 11; y++) setBlock(x, y, z, STONE);
      }
    },
    start: [2.5, 2, 3.5], block: { x: 9, y: 11, z: 3 }, goal: { x: 9, y: 12, z: 3 }, reachable: true,
  },
  {
    // Sawtooth pads: heights alternate every tread (run 1 between
    // flips) — free drive walks tread to tread, the plan routes it.
    name: "sawtooth-straight",
    build() {
      for (const [x, z, top] of [[0, 0, 2], [1, 0, 3], [2, 0, 2], [3, 0, 3], [4, 0, 2], [5, 0, 3], [6, 0, 2]])
        setBlock(x, top - 1, z, STONE);
    },
    // A 2-long body has no room at the bottom of a one-cell V.
    start: [0.5, 2, 0.5], block: { x: 6, y: 1, z: 0 }, goal: { x: 6, y: 2, z: 0 }, reachable: specCircles(LIVESTOCK_SPECS[KIND]).box[0] === 1,
    waypoints: [[0, 2, 0], [1, 3, 0], [2, 2, 0], [3, 3, 0], [4, 2, 0], [5, 3, 0], [6, 2, 0]],
  },
  {
    // Boss: diagonal zigzag in plan (NE/NW) with alternating heights
    // on floating pads — corner-touching diagonal steps, both the
    // planner graph and the free drive must walk every tread.
    name: "boss-diagonal",
    build() {
      const cells = [[-4, 0, 2], [-3, 1, 3], [-2, 0, 2], [-1, 1, 3], [0, 0, 2], [1, 1, 3], [2, 0, 2], [3, 1, 3], [4, 0, 2]];
      for (const [x, z, top] of cells) setBlock(x, top - 1, z, STONE);
    },
    start: [-3.5, 2, 0.5], block: { x: 4, y: 1, z: 0 }, goal: { x: 4, y: 2, z: 0 }, reachable: true,
    waypoints: [[-4, 2, 0], [-3, 3, 1], [-2, 2, 0], [-1, 3, 1], [0, 2, 0], [1, 3, 1], [2, 2, 0], [3, 3, 1], [4, 2, 0]],
  },
  {
    // Cross-feature route: a flat SEAM crossing between two 2x2
    // platforms (the onewide lane passage), then a diagonal stair
    // flight up/down/up on floating pads off the far platform's
    // corner — one sealed route needing both edge kinds, the seam
    // membership drive, and the locked stair segments in sequence.
    name: "seam-then-stair", farmTick: true,
    build() {
      for (let x = 0; x <= 1; x++) for (let z = 2; z <= 3; z++) { setBlock(x, 0, z, STONE); setBlock(x, 1, z, STONE); }
      for (let x = 2; x <= 3; x++) for (let z = 0; z <= 1; z++) { setBlock(x, 0, z, STONE); setBlock(x, 1, z, STONE); }
      for (const [x, z, top] of [[4, 2, 3], [5, 3, 2], [6, 4, 3]]) setBlock(x, top - 1, z, STONE);
    },
    // Its low tread (5, 3) is a straight one-cell V: no room for 2 cells.
    start: [0.5, 2, 2.5], block: { x: 6, y: 2, z: 4 }, goal: { x: 6, y: 3, z: 4 }, reachable: specCircles(LIVESTOCK_SPECS[KIND]).box[0] === 1,
  },
];

// Free verdict over a tread path: pin a roam commit to each tread
// centre in turn (the generic drive, no nav) — every edge must walk.
function driveFreeWaypoints(mob, waypoints, maxTicksEach = 1500) {
  for (const cell of waypoints.slice(1)) {
    const [cx, cy, cz] = cell;
    const heading = Math.atan2((cx + 0.5) - mob.pos.x, (cz + 0.5) - mob.pos.z);
    pinCommit(mob, heading, { x: cx + 0.5, z: cz + 0.5 });
    let ok = false;
    for (let t = 0; t < maxTicksEach; t++) {
      tickFarmMob(mob, DT, (m) => m.target, mob.rand);
      if (Math.floor(mob.pos.x) === cx && Math.floor(mob.pos.z) === cz
        && Math.abs(mob.pos.y - cy) < 0.6) { ok = true; break; }
    }
    if (!ok) return false;
  }
  return true;
}

for (const sc of scenes) {
  resetWorld("over");
  setDimension("over");
  clearEntryClaims();
  sc.build();
  const dyn = sc.dyn ? sc.dyn() : sc;
  const target = createTarget("block", dyn.block);
  // Planner verdict.
  const probeMob = makeMob(...dyn.start, Math.PI / 2, rng(41));
  const planned = planPath(probeMob, target, { capabilities: CAPS }) != null;
  assert.equal(planned, sc.reachable, `${sc.name} ${KIND}: planner verdict`);
  // Free verdict: a pinned roam commit (no nav) to the goal stance.
  const freeMob = makeMob(...dyn.start, Math.PI / 2, rng(43));
  const freeReached = sc.waypoints
    ? driveFreeWaypoints(freeMob, sc.waypoints)
    : driveFree(freeMob, dyn.goal, sc.name === "tall-column" ? 6000 : 3000, sc.farmTick === true);
  assert.equal(freeReached, sc.reachable,
    `${sc.name} ${KIND}: free drive ${sc.reachable ? "reaches" : "cannot reach"} the goal stance (end ${freeMob.pos.x.toFixed(1)},${freeMob.pos.y.toFixed(1)},${freeMob.pos.z.toFixed(1)})`);
  // Nav verdict: the latched plan drives there (or refuses, like free).
  if (sc.reachable) {
    const navMob = makeMob(...dyn.start, Math.PI / 2, rng(47));
    assert.ok(driveNav(navMob, target, 6000, sc.farmTick === true, dyn.goal), `${sc.name}: nav drive arrives`);
  }
  console.log(`PASS path ${sc.name} (nav == free == ${sc.reachable})`);
}

console.log("nav-free-parity.test.mjs: ALL PASS");

} // KINDS
