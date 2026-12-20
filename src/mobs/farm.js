// Overworld farm livestock: pigs and cows from the generic quadruped plan.
// Types are dimension-agnostic (spawn policy is just a point supplier, the
// pen by default); mob persistence follows the destination dimension's
// `persistence` spec — retain dims keep their mobs across trips, regenerate
// dims wipe them like every other per-dimension side state.
// Kinematics (probes, 1-wide servo, stepping, separation) live in mover.js,
// three-free and headless-tested; this module owns meshes and lifecycle.
import * as THREE from "three";
import { registerMobType, registerMobSource, createMob } from "./registry.js";
import {
  LIVESTOCK_SPECS, PIG_COUNT, COW_COUNT, setFarmSeed, pickPenSpawns,
  specCircles, classifyColumn, pickScatterSpawns, scatterRand,
} from "./livestock.js";
import {
  FARM_WALK, PICK_COMFORT,
  tickFarmMob, separateFarmMobs, mobBlockedAt,
} from "./mover.js";
import { planGroup } from "./forecast.js";
import { flushDynamicNavs } from "./nav.js";
import { buildMobGrid } from "./grid.js";
import { aabbIntersectsSolid, strideTarget } from "./step.js";
import { getBlockIn, topAt, ensureChunkArea, chunkOf } from "../core/store.js";
import { applyDisplacementColor } from "./displacement-color.js";
import { clearEntryClaims } from "./entry.js";
import { village } from "../world/village.js";
import { dimSpec } from "../world/dimensions.js";
import { mobXZLimit, mobLevelHalf } from "../world/level.js";
import { MOON_MIN_Y } from "../world/moon.js";
import { scatterTops } from "../world/tntstream.js";
import { hash2 } from "../core/noise.js";
import { isCarried } from "./carry.js";

let sceneRef = null;
let activeDim = "over";
const mobs = new Set();

let boxGeo = null;
const matCache = new Map();
const eyeMat = new THREE.MeshStandardMaterial({ color: 0x111111, roughness: 0.9 });
const nostrilMat = new THREE.MeshStandardMaterial({ color: 0x111111, roughness: 0.9 });
const hornMat = new THREE.MeshStandardMaterial({ color: 0xd8d0c6, roughness: 0.9 });
const bodyMat = (color) => {
  let m = matCache.get(color);
  if (!m) { m = new THREE.MeshStandardMaterial({ color, roughness: 0.9 }); matCache.set(color, m); }
  return m;
};

// Displacement-mode tint lives in displacement-color.js (debug paint only,
// deletable per its header); headless rigs assert the mover flags.
function part(parent, material, size, at) {
  if (!boxGeo) boxGeo = new THREE.BoxGeometry(1, 1, 1);
  const mesh = new THREE.Mesh(boxGeo, material);
  mesh.scale.set(size[0], size[1], size[2]);
  mesh.position.set(at[0], at[1], at[2]);
  parent.add(mesh);
  return mesh;
}

// Generic quadruped builder: every body part is spec data, so future farm
// animals (sheep, goats) register a LIVESTOCK_SPECS entry and nothing else.
function buildQuadruped(kind) {
  const spec = LIVESTOCK_SPECS[kind];
  const g = new THREE.Group();
  const bodyM = bodyMat(spec.colors.body);
  const legM = bodyMat(spec.colors.leg);
  const paintables = [];
  const paint = (parent, material, size, at) => {
    const mesh = part(parent, material, size, at);
    paintables.push(mesh);
    return mesh;
  };
  paint(g, bodyM, spec.body.size, spec.body.at);
  for (const s of spec.spots ?? []) paint(g, bodyMat(spec.colors.spot), s.size, s.at);
  paint(g, bodyM, spec.head.size, spec.head.at);
  paint(g, bodyMat(spec.colors.snout), spec.snout.size, spec.snout.at);
  for (const at of spec.nostrils?.at ?? []) part(g, nostrilMat, spec.nostrils.size, at);
  for (const at of spec.horns?.at ?? []) part(g, hornMat, spec.horns.size, at);
  for (const at of spec.eyes.at) part(g, eyeMat, spec.eyes.size, at);
  const legs = spec.legs.at.map(([lx, ly, lz]) => {
    const pivot = new THREE.Group();
    pivot.position.set(lx, ly + spec.legs.size[1] / 2, lz);
    g.add(pivot);
    const mesh = paint(pivot, legM, spec.legs.size, [0, -spec.legs.size[1] / 2, 0]);
    return { pivot, mesh };
  });
  const tailGroup = new THREE.Group();
  tailGroup.position.set(...spec.tail.at);
  g.add(tailGroup);
  if (spec.tail.kind === "coil") {
    for (let ti = 0; ti < spec.tail.segs; ti++) {
      const ta = ti * 2.4;
      paint(tailGroup, bodyM, [0.08, 0.08, 0.08],
        [Math.cos(ta) * 0.045, Math.sin(ta) * 0.045, -0.02 - ti * 0.055]);
    }
  } else {
    paint(tailGroup, bodyM, [0.09, 0.55, 0.09], [0, -0.27, -0.03]);
    paint(tailGroup, legM, [0.13, 0.13, 0.13], [0, -0.58, -0.03]);
  }
  g.userData = { kind, legs, tailGroup, paintables };
  return g;
}

function makeFarmMob(kind, { x, z, y, dim, yaw, rand = Math.random }) {
  const spec = LIVESTOCK_SPECS[kind];
  const shape = specCircles(spec);
  const root = buildQuadruped(kind);
  root.position.set(x, y, z);
  root.rotation.y = yaw;
  sceneRef.add(root);
  const mob = {
    type: kind, dim, pos: root.position, vel: new THREE.Vector3(),
    hw: shape.hw, h: shape.h, nose: shape.nose, tail: shape.tail,
    grabR: shape.grabR, grabH: shape.grabH,
    grabSide: shape.grabSide, grabFront: shape.grabFront, grabBack: shape.grabBack,
    maxDrop: spec.drop ?? 1, stepUp: spec.stepUp ?? 0, alive: true, root,
    yaw, yawTarget: yaw, target: null, wanderT: 1 + rand() * 3,
    legPhase: rand() * Math.PI * 2, speed: FARM_WALK, rand,
    stuckT: 0, lastX: x, lastZ: z, fallFrom: y, lane: null, servoStall: 0,
    turn: null, roam: null, followLine: null, followCool: 0,
    turnHold: 0,
    entryScanT: 0, jrng: null, stepRng: null, stepping: false,
    wallFollow: false, oneWide: false, tunnelPass: false, inPassage: false, passage: null,
    entryCoolT: 0, entryCoolKey: null,
  };
  mob.target = pickTarget(mob, rand);
  return mob;
}

function pickTarget(mob, rand = Math.random, peers = null, grid = null) {
  // Single unified path: random stride validated end-to-end (destination
  // rules plus the whole segment via strideTarget). Pen fence, house walls,
  // and troughs bound targets emergently — no pen fork: a stride through a
  // wall simply fails validation, so only walkable targets come back.
  // Mob-aware picking adds the blocked check: strides ending on another
  // mob's body (with a comfort margin) are refused exactly like steps into
  // walls; passing near peers stays legal. Deliberate routing around a
  // blocker lives in pickDetourTarget (mover), used by the stuck path when
  // random picks keep failing.
  if (!peers) return strideTarget(mob, null, rand);
  // Mob-aware retries: strides ending on another mob's body (with a
  // comfort margin) are refused exactly like steps into walls; passing
  // near peers stays legal, only the destination cell is vetoed.
  const blocked = (x, z) => mobBlockedAt(mob, x, z, mob.pos.y, peers, PICK_COMFORT, grid);
  for (let t = 0; t < 4; t++) {
    const s = strideTarget(mob, null, rand);
    if (!s) return null;
    if (!blocked(s.x, s.z)) return s;
  }
  return strideTarget(mob, null, rand);
}

const sepBuf = [];

function disposeFarmMob(mob) {
  if (mob.root) sceneRef?.remove(mob.root);
  mob.alive = false;
  mobs.delete(mob);
}

for (const kind of ["pig", "cow"]) {
  registerMobType({
    key: kind,
    label: kind === "pig" ? "Pig" : "Cow",
    capabilities: { walk: true, float: true, grabbable: true },
    create: (ctx) => makeFarmMob(kind, ctx),
    tick: (mob, dt) => {
      tickFarmMob(mob, dt, pickTarget);
      applyDisplacementColor(mob);
    },
    dispose: disposeFarmMob,
    spawn: (ctx) => spawnQuadrupedAt(kind, ctx.scene, ctx.x, ctx.z, ctx.y, ctx.rand, ctx.dim, ctx),
    footprint: () => {
      const s = specCircles(LIVESTOCK_SPECS[kind]);
      return { hw: s.hw, h: s.h };
    },
  });
}

export function enterFarmMobs(scene, dimName = "over") {
  sceneRef = scene;
  activeDim = dimName;
  const p = village.pen;
  if (!p) return;
  const cellAt = (x, y, z) => getBlockIn(dimName, x, y, z);
  const spots = pickPenSpawns(p, cellAt);
  const kinds = [...Array(PIG_COUNT).fill("pig"), ...Array(COW_COUNT).fill("cow")];
  spots.forEach(([x, z], i) => {
    const kind = kinds[i];
    if (!kind) return;
    const yaw = hash2(i, 7, 5103) * Math.PI * 2;
    const mob = createMob(kind, { x, z, y: p.vy + 1, dim: dimName, yaw });
    if (mob) mobs.add(mob);
  });
  syncVisibility();
}

// Spawn guard: body box plus nose circle free along the given yaw, so
// newborn mobs satisfy the same no-head-in-wall invariant the mover
// enforces every tick.
function spotFree(x, y, z, yaw, hw, h, nose) {
  if (aabbIntersectsSolid(x, y, z, hw, h)) return false;
  const gx = x + Math.sin(yaw) * nose.along, gz = z + Math.cos(yaw) * nose.along;
  return !aabbIntersectsSolid(gx, y, gz, nose.r, h);
}

// Debug spawn (cheat only, B key): drops one quadruped of the given kind
// at an arbitrary point in the active dimension. Free-roaming — no pen
// attachment exists anywhere in this system — under the standard
// persistence rule. Peer-aware like the grab release: never stacks the
// newborn onto a live mob (the separation backstop would unstack it, but
// spawning clean beats resolving). With {exact: true} the caller already
// resolved the grapple-equivalent spot (body box + peer rule), so the
// hook places there without moving it — but the spot resolution is
// yaw-blind while the requested yaw (the camera's, for B) usually is
// not: the nose disc would spawn inside a wall in a 1-wide trench. The
// exact branch therefore rotates the yaw (15° steps from the request)
// to the first heading whose body box + nose disc + peer rule pass at
// the untouched spot AND whose forward room probe (one nose reach plus
// half a metre ahead, same level) passes too — preferring room so a
// heading that merely fits the disc at the spot but faces a wall a
// metre on (spawned at a trench end, camera toward the far wall) does
// not walk the newborn nose-first into it under settleReleased's ahead
// target. Room is a preference, not a requirement: the first
// disc-fitting heading is the fallback, so a short trench (end walls
// within room reach both ways) still places. Returns null only when
// no heading fits the disc at the spot; the rise search below serves
// the legacy debug rig.
export function spawnQuadrupedAt(kind, scene, x, z, y, rand = Math.random, dimName = null, opts = {}) {
  sceneRef = scene;
  const dimNow = dimName ?? activeDim;
  const spec = LIVESTOCK_SPECS[kind];
  if (!spec) return null;
  const shape = specCircles(spec);
  const hw = shape.hw, h = shape.h;
  const probe = { pos: { x: 0, y: 0, z: 0 }, yaw: 0, hw, nose: shape.nose, tail: shape.tail, alive: true };
  const peers = [...mobs].filter((m) => m.alive && m.dim === dimNow);
  const peerFree = (sx, sy, sz, syaw) => {
    probe.yaw = syaw;
    return !mobBlockedAt(probe, sx, sz, sy, peers, 0, null, 0);
  };
  if (opts.exact) {
    const wantYaw = opts.yaw ?? rand() * Math.PI * 2;
    const room = shape.nose.along + shape.nose.r + 0.5;
    // Two passes in one sweep: a heading with forward room wins at once;
    // the first disc-fitting heading is kept as fallback, so a short
    // trench (end walls within room reach both ways) still places —
    // "No spot" only when no heading fits the disc at the spot at all.
    let yaw = null, fallback = null;
    for (let k = 0; k < 24 && yaw == null; k++) {
      const cand = wantYaw + k * Math.PI / 12;
      if (!spotFree(x, y, z, cand, hw, h, shape.nose) || !peerFree(x, y, z, cand)) continue;
      if (fallback == null) fallback = cand;
      const fx = x + Math.sin(cand) * room, fz = z + Math.cos(cand) * room;
      if (spotFree(fx, y, fz, cand, hw, h, shape.nose) && peerFree(fx, y, fz, cand)) yaw = cand;
    }
    yaw ??= fallback;
    if (yaw == null) return null;
    const mob = createMob(kind, { x, z, y, dim: dimNow, yaw, rand });
    if (mob) {
      mobs.add(mob);
      syncVisibility();
    }
    return mob;
  }
  const baseYaw = rand() * Math.PI * 2;
  let sy = y, yaw = baseYaw;
  for (let t = 0; t < 5; t++) {
    let placed = false;
    for (let k = 0; k < 4 && !placed; k++) {
      yaw = baseYaw + k * Math.PI / 2;
      placed = spotFree(x, sy, z, yaw, hw, h, shape.nose) && peerFree(x, sy, z, yaw);
    }
    if (placed) break;
    sy++;
  }
  if (!spotFree(x, sy, z, yaw, hw, h, shape.nose) || !peerFree(x, sy, z, yaw)) return null;
  const mob = createMob(kind, { x, z, y: sy, dim: dimNow, yaw, rand });
  if (mob) {
    mobs.add(mob);
    syncVisibility();
  }
  return mob;
}

// Random-pair wrapper (legacy debug path, browser hook rig): picks cow or
// pig, then places it like the registry spawn hooks do.
export function spawnFarmMobAt(scene, x, z, y, rand = Math.random) {
  const kind = rand() < 0.5 ? "cow" : "pig";
  return spawnQuadrupedAt(kind, scene, x, z, y, rand);
}

export function clearFarmDim(name) {
  for (const mob of [...mobs]) if (mob.dim === name) disposeFarmMob(mob);
  clearEntryClaims();
}

export function clearFarmMobs() {
  for (const mob of [...mobs]) disposeFarmMob(mob);
  clearEntryClaims();
}

function syncVisibility() {
  for (const mob of mobs) mob.root.visible = mob.dim === activeDim;
}

// Wild-herd scatter (TEMP): a dim spec's `herd` count per kind, spread
// over the whole bounded level — dry land and liquid alike (water in the
// overworld, lava in the nether; farm mobs float on both). Bounded dims
// probe real voxels column by column (the nether materializes each
// candidate's chunk first, so ungenerated columns never read as void);
// the floorless TNT sky instead stands mobs on generated cloud tops
// around the spawn (tntstream scatterTops).
function boundedScatterSpots(dimName, total, rand) {
  const half = (mobLevelHalf(dimName) ?? 96) - 2;
  const floorY = dimSpec(dimName)?.floorY ?? 0;
  const ceilingY = dimName === "over" ? MOON_MIN_Y : Infinity;
  const cellAt = (x, y, z) => getBlockIn(dimName, x, y, z);
  const probe = (bx, bz) => {
    if (dimName === "nether") ensureChunkArea(chunkOf(bx), chunkOf(bz), 0, dimName);
    return classifyColumn(bx, bz, topAt(dimName, bx, bz), floorY, cellAt, ceilingY);
  };
  return pickScatterSpawns(total, half, probe, rand);
}

// Enter a dimension's farm population, no persistence: wipe the dim's
// farm mobs, restock the overworld pen, then scatter the wild herd
// (100 pig + 100 cow where the spec carries `herd`). Called on boot and
// on every portal travel, so the herd never accumulates across trips.
export function enterDimHerd(scene, dimName = "over") {
  sceneRef = scene;
  activeDim = dimName;
  clearFarmDim(dimName);
  if (dimName === "over" && village.pen) enterFarmMobs(scene, "over");
  const perKind = dimSpec(dimName)?.herd ?? 0;
  if (perKind > 0) {
    const rand = scatterRand(dimName);
    const spots = dimName === "tnt"
      ? scatterTops(perKind * 2, rand)
      : boundedScatterSpots(dimName, perKind * 2, rand);
    spots.forEach((s, i) => {
      const kind = i % 2 === 0 ? "pig" : "cow";
      spawnQuadrupedAt(kind, scene, s.x, s.z, s.y, rand, dimName);
    });
  }
  syncVisibility();
}

// Portal-travel hook: farm mobs do not persist across dimensions (TEMP
// herd rule above) — every entry restocks the destination fresh. Other
// per-dim side state still follows each spec's `persistence`.
export function handleFarmTravel(scene, dest) {
  enterDimHerd(scene, dest);
}

export function listFarmMobs() {
  return [...mobs];
}

registerMobSource("farm", listFarmMobs);

export function tickFarmMobs(dt, dimName) {
  activeDim = dimName;
  sepBuf.length = 0;
  const flyers = [];
  for (const mob of mobs) {
    if (!mob.alive) continue;
    mob.root.visible = mob.dim === dimName;
    // Riding mobs are frozen statues pinned by the vehicle, carried mobs
    // are owned by the grab hook: skip the whole tick (mover, entry,
    // separation planning) so nothing can drift them mid-flight.
    if (mob.dim !== dimName || mob._riding) continue;
    if (isCarried(mob)) continue; // grab hook owns the frame: frozen, unplanned
    // Out-of-level mob: a body beyond its dim's XZ level walls (walls
    // make this unreachable for steps and blast flights; the check is the
    // safety net for anything that ever ends up out there — a blast thrown
    // from above the overworld clamp ceiling drifting back down outside,
    // say) despawns silently. Repopulation waits for the next portal
    // travel, like every other herd shrink. No Y floor check: inside the
    // level the terrain fills to the unbreakable y = 0 floor, and the
    // floorless TNT sky stands its herd on pinned cloud tops (a mob
    // shoved off a cloud falls forever there — accepted TEMP behavior).
    const wallLim = mobXZLimit(dimName, mob.pos.y);
    if (wallLim != null &&
        (Math.abs(mob.pos.x) > wallLim || Math.abs(mob.pos.z) > wallLim)) {
      disposeFarmMob(mob);
      continue;
    }
    // Blast flight owns its own tick (ballistic arc, no steering): out of
    // the group plan and the separation backstop until it lands.
    if (mob._blast) { flyers.push(mob); continue; }
    mob._peerIdx = sepBuf.length;
    sepBuf.push(mob);
  }
  // Three-phase tick: group plan off live positions (most-blocked first),
  // per-mob ticks consuming one-tick plans, then the hard separation
  // backstop. One spatial hash per tick (cell 3 m) feeds every O(N^2) peer
  // scan — same neighbor sets as a full scan, only faster (see grid.js).
  const grid = buildMobGrid(sepBuf, 3);
  // Dynamic nav wakes land before any mob ticks — including mobs whose
  // navTick the mover gates this tick (liquid regime, shore hop).
  flushDynamicNavs();
  planGroup(sepBuf, dt, grid);
  for (const mob of flyers) {
    tickFarmMob(mob, dt, pickTarget, mob.rand ?? Math.random);
    applyDisplacementColor(mob);
  }
  for (const mob of sepBuf) {
    tickFarmMob(mob, dt, pickTarget, mob.rand ?? Math.random, sepBuf, grid);
    applyDisplacementColor(mob);
  }
  if (sepBuf.length > 1) separateFarmMobs(sepBuf, grid);
}

export { setFarmSeed };
