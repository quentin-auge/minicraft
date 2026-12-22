// End-specific mob types: the flying boss and the gaze-reactive Enderman.
import * as THREE from "three";
import { registerMobType, registerMobSource, mobType, createMob } from "./registry.js";
import { isCarried, resetMobMotion } from "./carry.js";
import { registerHomingTarget } from "./homing.js";
import { pickBlock } from "../player/edit.js";
import { BLOCK_INFO, isLiquid } from "../core/blocks.js";
import { getBlock, getBlockIn, topAt, colLiqTop, colTopIdx, dimInfinite, outOfWorld } from "../core/store.js";
import { PLAYER_HW } from "../player/physics.js";
import { mobRank } from "./mover.js";
import { bandOf, pickSpot, shouldDodge, boundedXZ, blastPredicates } from "./endspots.js";
import { listFarmMobs } from "./farm.js";
import { spawnBurst } from "../fx/particles.js";
import { END_PLATFORM_HALF, END_PLATFORM_TOP, END_RETURN_Z, setEndCleared } from "../world/end.js";
import { MOON_MIN_Y } from "../world/moon.js";
import { noteDragonKill } from "../world/tntunlock.js";
import { applyDisplacementColor } from "./displacement-color.js";
import { scaledHex, hexLum } from "./livestock.js";
import { hash2 } from "../core/noise.js";

// World seed for deterministic mob draws (spawn spots, phases, timers).
// Set per End entry; per-frame death-shake jitter stays cosmetic Math.random.
let mobSeed = 1;
let mobSpawnCount = 0;
let teleportNonce = 0;
export function setMobSeed(s) {
  mobSeed = s | 0;
  mobSpawnCount = 0;
  teleportNonce = 0;
}
const mobHash = (a, b, salt) => hash2(a | 0, b | 0, mobSeed + salt);

const mobs = new Set();
const HUES = [0x6e2a92, 0x1a5eb8, 0x188844, 0xd8a818, 0xc82828];
const SHADE_GREY = 0x9a9aa0;
const DRAGON_BASE = [0x1a1426, 0x241a36, 0x322248, 0x8c8496, 0x201830, 0x17121d];
const DRAGON_MIN_Y = END_PLATFORM_TOP + 7;
const DRAGON_MAX_Y = END_PLATFORM_TOP + 22;
const DRAGON_HP = 8;
const DRAGON_SPEED_MULT = 1.2;
// Endermen are modelled at full size but live smaller: the model root is
// scaled down and the body numbers (hw/h plus the grab box) follow, so the
// AABB, support, teleport, and grab match the visuals.
const ENDERMAN_SCALE = 0.8;
const ENDERMAN_DIMS = {
  hw: 0.31 * ENDERMAN_SCALE, h: 2.7 * ENDERMAN_SCALE,
  grabR: 0.5 * ENDERMAN_SCALE, grabH: 2.7 * ENDERMAN_SCALE,
  grabSide: 0.5 * ENDERMAN_SCALE, grabFront: 0.3 * ENDERMAN_SCALE, grabBack: 0.25 * ENDERMAN_SCALE,
};
const randomDragonSpitInterval = () => 2 + mobHash(mobSpawnCount++, 7, 9401) * 4;
let sceneRef = null;
let dragonRef = null;
let endermanBodyMat = null;
let endermanHaloMat = null;
let boxGeo = null;
const dragonMembraneGeometries = new Map();
const dragonRaycaster = new THREE.Raycaster();

const colorScale = (hex, f) => {
  const r = Math.min(255, ((hex >> 16) & 255) * f) | 0;
  const g = Math.min(255, ((hex >> 8) & 255) * f) | 0;
  const b = Math.min(255, (hex & 255) * f) | 0;
  return r * 65536 + g * 256 + b;
};
function mixColor(a, b, t) {
  const ch = (shift) => ((((a >> shift) & 255) + (((b >> shift) & 255) - ((a >> shift) & 255)) * t) | 0);
  return ch(16) * 65536 + ch(8) * 256 + ch(0);
}

function makeMat(color, options = {}) {
  return new THREE.MeshStandardMaterial({ color, emissive: color, emissiveIntensity: 0.45, roughness: 0.6, metalness: 0.05, ...options });
}

function box(parent, material, size, at, rotation = null) {
  const mesh = new THREE.Mesh(boxGeo || (boxGeo = new THREE.BoxGeometry(1, 1, 1)), material);
  mesh.scale.set(...size);
  mesh.position.set(...at);
  if (rotation) mesh.rotation.set(...rotation);
  parent.add(mesh);
  return mesh;
}

function dragonPalette(hit) {
  if (!hit) return DRAGON_BASE;
  const accent = HUES[(hit - 1) % HUES.length];
  return [
    colorScale(accent, 0.35),
    colorScale(accent, 0.5),
    mixColor(colorScale(accent, 0.85), SHADE_GREY, 0.35),
    mixColor(accent, SHADE_GREY, 0.35),
    mixColor(colorScale(accent, 0.65), SHADE_GREY, 0.175),
    colorScale(accent, 0.65),
  ];
}

// Coat paint (?color=1, via paint.js setPaintTint): a tint replaces the
// palette's hue — the base entry (the body coat) renders the tint
// EXACTLY and every other entry renders it scaled by its luminance
// relative to the base (lighter entries brighter, darker darker, so
// the palette ordering survives the recolor), eyes stay fixed.
// tintHex undefined keeps the current coat tint (hit repaints preserve
// it); null restores the palette.
function paintDragon(mob, palette, tintHex = undefined) {
  mob._palette = palette;
  const tint = tintHex === undefined ? (mob._coatTint ?? null) : tintHex;
  mob._coatTint = tint;
  let colors = dragonPalette(palette);
  if (tint != null) {
    const baseLum = hexLum(colors[0]) || 1;
    colors = colors.map((c) => scaledHex(tint, Math.min(2.2, hexLum(c) / baseLum)));
  }
  mob.materials.forEach((material, i) => {
    material.color.setHex(colors[i]);
    material.emissive.setHex(colors[i]);
  });
  mob.eyeMat.color.setHex(palette ? HUES[(palette - 1) % HUES.length] : 0xc86bff);
}

function dragonMembraneGeometry(side) {
  if (dragonMembraneGeometries.has(side)) return dragonMembraneGeometries.get(side);
  const shape = new THREE.Shape();
  const points = [
    [0, -0.26], [side * 0.72, -0.46], [side * 1.58, -0.57],
    [side * 2.44, -0.44], [side * 3.05, -0.22], [side * 3.22, 0.02],
    [side * 2.91, 0.26], [side * 2.62, 0.57], [side * 2.26, 0.88],
    [side * 1.75, 1.05], [side * 1.32, 0.76], [side * 0.84, 0.57],
    [side * 0.34, 0.45], [0, 0.4],
  ];
  shape.moveTo(points[0][0], points[0][1]);
  for (let i = 1; i < points.length; i++) shape.lineTo(points[i][0], points[i][1]);
  shape.closePath();
  const geometry = new THREE.ShapeGeometry(shape);
  dragonMembraneGeometries.set(side, geometry);
  return geometry;
}

function dragonModel() {
  const root = new THREE.Group();
  root.rotation.order = "YXZ";
  const body = makeMat(0x0d0d12);
  const belly = makeMat(0x16161e);
  const plates = makeMat(0x20202a);
  const bone = makeMat(0x2a2a36);
  const membrane = new THREE.MeshStandardMaterial({
    color: 0x1c1a22, emissive: 0x100e14, emissiveIntensity: 0.45,
    roughness: 0.6, metalness: 0.05, transparent: true, opacity: 0.94,
    side: THREE.DoubleSide, depthWrite: false,
  });
  const wingBone = makeMat(0x17121d);
  const mats = [body, belly, plates, bone, membrane, wingBone];
  const eyeMat = new THREE.MeshBasicMaterial({ color: 0xc86bff });

  box(root, body, [1.95, 1.45, 3.9], [0, 0, 0]);
  box(root, plates, [1.75, 1.15, 1.8], [0, 0.32, 1.25]);
  box(root, body, [1.35, 1.25, 0.9], [0, -0.05, -2.1]);
  box(root, belly, [1.7, 0.7, 3.4], [0, -0.62, 0.15]);
  for (const [px, pz, rx, rz] of [
    [-0.55, 1.15, 0.25, -0.15], [0.55, 1.15, 0.25, 0.15],
    [-0.55, -1.45, -0.3, -0.1], [0.55, -1.45, -0.3, 0.1],
  ]) box(root, body, [0.28, 0.72, 0.3], [px, -0.95, pz], [rx, 0, rz]);

  const neck = new THREE.Group();
  neck.position.set(0, 0.38, 1.75);
  neck.rotation.x = -0.62;
  root.add(neck);
  for (let k = 0; k < 5; k++)
    box(neck, k % 2 ? plates : body, [0.5 - k * 0.035, 0.62 - k * 0.09, 0.8 - k * 0.03], [0, 0.08 * k + 0.2, 0.5 + k * 0.4]);

  const head = new THREE.Group();
  head.position.set(0, 0.52, 2.75);
  neck.add(head);
  box(head, body, [1.05, 0.85, 1.4], [0, 0.05, 0]);
  box(head, body, [0.72, 0.4, 0.95], [0, 0.12, 1.0]);
  box(head, body, [0.55, 0.3, 0.9], [0, -0.28, 0.95]);
  box(head, plates, [0.95, 0.16, 0.75], [0, 0.52, -0.25]);
  for (const side of [1, -1]) {
    box(head, bone, [0.26, 0.85, 0.26], [side * 0.55, 0.5, -0.4], [0.15, 0, -side * 0.85]);
    box(head, bone, [0.16, 0.6, 0.16], [side * 0.55, 1.0, -0.45], [0.2, 0, -side * 0.85]);
  }
  for (const [sx, sy, sz, px, py, pz, rx] of [
    [0.18, 0.6, 0.18, 0.0, 0.85, -0.3, 0.3],
    [0.14, 0.5, 0.14, -0.45, 0.82, -0.15, 0.4],
    [0.14, 0.5, 0.14, 0.45, 0.82, -0.15, 0.4],
    [0.12, 0.42, 0.12, -0.28, 0.92, -0.05, 0.5],
    [0.12, 0.42, 0.12, 0.28, 0.92, -0.05, 0.5],
  ]) box(head, bone, [sx, sy, sz], [px, py, pz], [rx, 0, 0]);
  const mouth = new THREE.Object3D();
  mouth.position.set(0, 0.12, 1.5);
  head.add(mouth);
  for (const side of [1, -1]) box(head, eyeMat, [0.2, 0.2, 0.1], [side * 0.4, 0.18, 0.95], [0, side * 0.25, 0]);
  box(head, eyeMat, [0.5, 0.12, 0.12], [0, -0.12, 1.35]);

  const tail = [];
  const tailRoot = new THREE.Group();
  tailRoot.position.set(0, 0.1, -1.85);
  tailRoot.rotation.x = 0.35;
  root.add(tailRoot);
  let tailParent = tailRoot;
  for (let k = 0; k < 6; k++) {
    const segment = new THREE.Group();
    segment.position.set(0, 0.05, k ? -0.5832 : 0);
    tailParent.add(segment);
    box(segment, k % 2 ? body : plates, [0.46 - k * 0.055, 0.42 - k * 0.05, 1.1688 - k * 0.1002], [0, 0, -0.5832]);
    tail.push(segment);
    tailParent = segment;
  }
  for (const side of [1, -1]) box(tail[tail.length - 1], wingBone, [0.14, 0.12, 0.759], [side * 0.12, 0.28, -0.835]);

  const makeWing = (side) => {
    const wing = new THREE.Group();
    wing.position.set(side * 1.2, 0.55, 0.5);
    root.add(wing);
    box(wing, wingBone, [0.34, 0.42, 0.62], [0, 0, 0]);
    for (const [ox, oz] of [[1.65, -0.46], [1.85, 0], [1.65, 0.46]])
      box(wing, wingBone, [0.78, 0.075, 0.095], [side * ox, 0, oz], [0, side * 0.15 * oz, 0]);
    const membraneMesh = new THREE.Mesh(dragonMembraneGeometry(side), membrane);
    membraneMesh.rotation.x = -Math.PI / 2;
    wing.add(membraneMesh);
    return wing;
  };
  const wings = [makeWing(-1), makeWing(1)];

  return { root, wings, neck, head, tail, mouth, materials: mats, eyeMat };
}

function makeDragon() {
  const model = dragonModel();
  const mob = {
    ...model, type: "dragon", dim: "end", pos: model.root.position,
    hw: 1.5, h: 3, alive: true, health: DRAGON_HP, maxHealth: DRAGON_HP,
    hitCount: 0, t: mobHash(mobSpawnCount++, 11, 9402) * 10, dying: 0,
    spitTimer: randomDragonSpitInterval(), spitting: 0, breathEmit: 0,
    homingUnregister: null,
  };
  model.root.position.set(0, DRAGON_MIN_Y + 2, 0);
  paintDragon(mob, 1);
  (model.root.userData ??= {}).setPaintTint = (hex) => paintDragon(mob, mob._palette ?? 1, hex);
  sceneRef.add(model.root);
  mob.homingUnregister = registerHomingTarget(mob);
  dragonRef = mob;
  return mob;
}

const ENDERMAN_BODY = 0x0c0a12;
function makeEndermanModel() {
  const root = new THREE.Group();
  const eyesMat = new THREE.MeshBasicMaterial({ color: 0xb44cff });
  // Per-mob coat material (cloned from the shared definition): the
  // ?color=1 paint hook recolors THIS mob's coat only — eyes and the
  // halo shell stay fixed. Null hex restores the natural black.
  const bodyMat = endermanBodyMat ? endermanBodyMat.clone()
    : makeMat(ENDERMAN_BODY, { emissive: 0x000000, roughness: 0.85, metalness: 0.05 });
  (root.userData ??= {}).setPaintTint = (hex) => { bodyMat.color.setHex(hex ?? ENDERMAN_BODY); };
  const parts = [];
  const addPart = (parent, size, at, halo = true) => {
    const body = box(parent, bodyMat, size, at);
    if (halo && endermanHaloMat) {
      const glow = box(parent, endermanHaloMat, size.map((v) => v * 1.14), at);
      glow.userData.halo = true;
      glow.visible = false;
    }
    parts.push(body);
    return body;
  };
  const legL = new THREE.Group(); legL.position.set(-0.16, 0.6, 0); root.add(legL);
  const legR = new THREE.Group(); legR.position.set(0.16, 0.6, 0); root.add(legR);
  addPart(legL, [0.24, 1.2, 0.24], [0, 0, 0]);
  addPart(legR, [0.24, 1.2, 0.24], [0, 0, 0]);
  addPart(root, [0.62, 1, 0.4], [0, 1.7, 0]);
  const head = new THREE.Group(); head.position.set(0, 2.45, 0); root.add(head);
  addPart(head, [0.52, 0.5, 0.5], [0, 0, 0]);
  for (const side of [-1, 1]) box(head, eyesMat, [0.09, 0.16, 0.05], [side * 0.16, 0.03, 0.26]);
  const armL = new THREE.Group(); armL.position.set(-0.42, 1.95, 0); root.add(armL);
  const armR = new THREE.Group(); armR.position.set(0.42, 1.95, 0); root.add(armR);
  addPart(armL, [0.16, 1.75, 0.16], [0, -0.9, 0]);
  addPart(armR, [0.16, 1.75, 0.16], [0, -0.9, 0]);
  return { root, eyesMat, armL, armR, head, parts, bodyMat };
}

function makeEnderman(index) {
  const model = makeEndermanModel();
  let x = 0, z = 0;
  for (let attempt = 0; attempt < 40; attempt++) {
    const angle = Math.PI * 2 * (index / 10) + (mobHash(index, attempt, 9403) - 0.5) * 1.2;
    const radius = 7 + mobHash(attempt, index, 9404) * (END_PLATFORM_HALF - 11);
    x = Math.round(Math.cos(angle) * radius);
    z = Math.round(Math.sin(angle) * radius);
    if (Math.abs(x) <= 3 && Math.abs(z - END_RETURN_Z) <= 3) continue;
    if (Math.hypot(x, z - (END_RETURN_Z - 3)) < 5) continue;
    if ([...mobs].some((o) => o.type === "enderman" && o.alive && Math.hypot(o.pos.x - x, o.pos.z - z) < 3)) continue;
    break;
  }
  const mob = {
    ...model, type: "enderman", dim: "end", pos: model.root.position,
    ...ENDERMAN_DIMS,
    yaw: 0, alive: true, t: mobHash(index, 13, 9405) * 6,
    lookTime: 0, angryTime: 0, redTime: 0,
    nose: { along: 0, r: 0 }, tail: { along: 0, r: 0 },
  };
  model.root.scale.setScalar(ENDERMAN_SCALE);
  model.root.position.set(x, END_PLATFORM_TOP + 1, z);
  mob.yaw = mobHash(index, 17, 9406) * Math.PI * 2;
  model.root.rotation.y = mob.yaw;
  sceneRef.add(model.root);
  return mob;
}

function dragonDamage(mob, amount) {
  if (!mob.alive || mob.health <= 0 || mob.dying > 0) return;
  mob.health = Math.max(0, mob.health - amount);
  mob.hitCount++;
  paintDragon(mob, mob.hitCount + 1);
  if (mob.health === 0) {
    mob.dying = 1.5;
    mob.deathFlash = 0;
    mob.deathColorIndex = 0;
    mob.deathOrigin = mob.pos.clone();
    mob.deathRoll = mob.root.rotation.z;
    mob.spitting = 0;
  }
}

function createDragon() { return makeDragon(); }
function createEnderman({ index }) { return makeEnderman(index); }

function dragonAimHit(mob, origin, direction) {
  mob.root.updateMatrixWorld(true);
  dragonRaycaster.set(origin, direction);
  const hits = dragonRaycaster.intersectObject(mob.root, true);
  return hits.length ? hits[0].distance : null;
}

registerMobType({
  key: "dragon",
  capabilities: { flying: true, homingTnt: true },
  refuseMsg: "The dragon is too powerful to grab",
  homingTntShots: Infinity,
  aimHitTest: dragonAimHit,
  create: createDragon,
  tick: tickDragon,
  damage: dragonDamage,
  dispose: disposeEndMob,
});
registerMobType({
  key: "enderman",
  label: "Enderman",
  capabilities: { flying: false, homingTnt: false, grabbable: true },
  create: createEnderman,
  tick: tickEnderman,
  dispose: disposeEndMob,
  spawn: (ctx) => spawnEndermanAt(ctx.scene, ctx.x, ctx.z, ctx.y, ctx.rand, ctx.dim, ctx),
  footprint: () => ({ hw: ENDERMAN_DIMS.hw, h: ENDERMAN_DIMS.h }),
});

function tickDragon(mob, dt, camera) {
  mob.t += dt;
  const root = mob.root;
  if (mob.dying > 0) {
    mob.dying -= dt;
    mob.deathFlash -= dt;
    if (mob.deathFlash <= 0) {
      mob.deathFlash = 0.1;
      mob.deathColorIndex = (mob.deathColorIndex + 1) % (HUES.length + 1);
      paintDragon(mob, mob.deathColorIndex);
    }
    const p = mob.deathOrigin;
    const shake = (Math.sin(mob.t * Math.PI * 2 * 7) * 0.6 + Math.sin(mob.t * Math.PI * 2 * 13.1 + 1.3) * 0.35 + (Math.random() - 0.5) * 0.6) * 1.6;
    root.position.set(p.x + shake, p.y + Math.abs(shake) * 0.5, p.z + shake * 0.6);
    root.rotation.z = mob.deathRoll + shake * 0.8;
    if (mob.dying <= 0) {
      const at = root.position;
      const spectrum = HUES.map((hex) => [((hex >> 16) & 255) / 255, ((hex >> 8) & 255) / 255, (hex & 255) / 255]);
      spectrum.push([1, 1, 1]);
      spawnBurst({ x: at.x, y: at.y + 1, z: at.z, count: 1600, life: 2, size: 0.44, speedMin: 2, speedMax: 15, up: 7, gravity: 5, fillRadius: 0.8, palette: spectrum });
      spawnBurst({ x: at.x, y: at.y + 1, z: at.z, count: 600, life: 1.25, size: 0.24, speedMin: 5, speedMax: 22, up: 9, gravity: 3, palette: spectrum });
      mob.alive = false;
      mob.homingUnregister?.();
      sceneRef.remove(root);
      setEndCleared(true);
      const unlocked = noteDragonKill();
      onDragonVictory?.(unlocked);
      return;
    }
    mob.pos.copy(root.position);
    return;
  }

  const a = mob.t * 0.22 * DRAGON_SPEED_MULT;
  const radiusX = 24, radiusZ = 21;
  const y = THREE.MathUtils.clamp(END_PLATFORM_TOP + 14.5 + Math.sin(a * 1.7) * 7.5, DRAGON_MIN_Y, DRAGON_MAX_Y);
  root.position.set(Math.cos(a) * radiusX, y, Math.sin(a) * radiusZ);
  const fx = root.position.x - camera.position.x;
  const fy = root.position.y - camera.position.y;
  const fz = root.position.z - camera.position.z;
  const fd = Math.hypot(fx, fy, fz);
  if (fd > 0.001 && fd < 16) {
    const weight = 1 - fd / 16;
    root.position.add(new THREE.Vector3(fx / fd, fy / fd * 0.4, fz / fd).normalize().multiplyScalar(11 * DRAGON_SPEED_MULT * weight * dt));
    root.position.y = THREE.MathUtils.clamp(root.position.y, DRAGON_MIN_Y, DRAGON_MAX_Y);
  }
  mob.pos.copy(root.position);
  root.rotation.y = Math.atan2(-Math.sin(a) * radiusX, Math.cos(a) * radiusZ);
  root.rotation.x = -Math.cos(a * 1.7) * 0.12;
  root.rotation.z = Math.sin(a * 0.8) * 0.13;
  const flap = Math.sin(mob.t * 3.1) * 0.62;
  mob.wings[0].rotation.z = flap;
  mob.wings[1].rotation.z = -flap;
  mob.wings[0].rotation.y = 0.12 + flap * 0.1;
  mob.wings[1].rotation.y = -0.12 - flap * 0.1;
  mob.neck.rotation.z = Math.sin(mob.t * 0.8) * 0.05;
  mob.head.rotation.y = Math.sin(mob.t * 0.55) * 0.12;
  mob.tail.forEach((segment, i) => {
    const k = (i + 1) / mob.tail.length;
    segment.rotation.y = Math.sin(mob.t * 3 - i * 0.7) * 0.25 * k;
    segment.rotation.x = Math.sin(mob.t * 2.2 + i * 0.9) * 0.12 * k;
  });
  mob.spitTimer -= dt;
  if (mob.spitting > 0) mob.spitting = Math.max(0, mob.spitting - dt);
  else if (mob.spitTimer <= 0) {
    mob.spitting = 0.85;
    mob.breathEmit = 0;
    mob.spitTimer = randomDragonSpitInterval();
  }
  if (mob.spitting > 0) {
    mob.breathEmit -= dt;
    if (mob.breathEmit <= 0) {
      mob.breathEmit = 0.1;
      mob.mouth.updateWorldMatrix(true, false);
      const mouthPos = mob.mouth.getWorldPosition(new THREE.Vector3());
      const mouthRotation = mob.mouth.getWorldQuaternion(new THREE.Quaternion());
      const forward = new THREE.Vector3(0, 0, 1).applyQuaternion(mouthRotation).normalize();
      const breath = mob.eyeMat.color;
      const base = [breath.r, breath.g, breath.b];
      const bright = base.map((channel) => Math.min(1, channel * 1.4 + 0.08));
      spawnBurst({
        x: mouthPos.x + forward.x * 0.35, y: mouthPos.y + forward.y * 0.35, z: mouthPos.z + forward.z * 0.35,
        count: 32, life: 0.8, size: 0.3, speedMin: 7, speedMax: 14, up: 0.2, gravity: 1.4,
        direction: forward.toArray(), spread: 0.28, palette: [base, bright],
      });
    }
  }
}

function rayAabb(origin, dir, mob) {
  let near = 0, far = Infinity;
  const lo = [mob.pos.x - mob.hw, mob.pos.y, mob.pos.z - mob.hw];
  const hi = [mob.pos.x + mob.hw, mob.pos.y + mob.h, mob.pos.z + mob.hw];
  for (let i = 0; i < 3; i++) {
    const o = i === 0 ? origin.x : i === 1 ? origin.y : origin.z;
    const d = i === 0 ? dir.x : i === 1 ? dir.y : dir.z;
    if (Math.abs(d) < 1e-8) { if (o < lo[i] || o > hi[i]) return null; continue; }
    const a = (lo[i] - o) / d, b = (hi[i] - o) / d;
    near = Math.max(near, Math.min(a, b));
    far = Math.min(far, Math.max(a, b));
    if (near > far) return null;
  }
  return far >= 0 ? near : null;
}

// DDA step budget for the stare occlusion ray: ~2 steps per meter plus
// margin, hard-capped so a mob kilometers away in the TNT sky cannot hitch
// the frame. An inconclusive march (steps exhausted before the body) reads
// as not looked at.
const MAX_STARE_STEPS = 8192;
function endermanLookedAt(mob, camera) {
  const dir = new THREE.Vector3();
  camera.getWorldDirection(dir);
  const distance = rayAabb(camera.position, dir, mob);
  // No range cap: a stare reaches as far as the eye sees, walls excepted.
  // The DDA only runs while the ray actually hits the body box.
  if (distance == null) return false;
  const block = pickBlock(camera.position, dir, true, distance, Math.min(Math.ceil(distance * 2) + 8, MAX_STARE_STEPS));
  if (block) {
    const d = Math.hypot(block.x + 0.5 - camera.position.x, block.y + 0.5 - camera.position.y, block.z + 0.5 - camera.position.z);
    if (d < distance - 0.2) return false;
  }
  return true;
}

function teleportEnderman(mob, camera, exclude = null) {
  teleportNonce++;
  const dimName = mob.dim;
  const from = mob.pos;
  // Bandless columns (overworld sky gap, unknown dim) fall through to the
  // relaxation rungs, which drop the band rather than strand the mob.
  const band = bandOf(dimName, from.y);
  // No live body at the arrival: every same-dim mob counts (farm, other
  // endermen, dragon), carried ones excluded — they ride the hook, not the
  // world. Player placement can never embed a mob (tryPlace refuses), and
  // the ≥10 m standoff below keeps arrivals off the player anyway, so only
  // this probe keeps arrivals body-free.
  const peers = [...listFarmMobs(), ...mobs].filter(
    (m) => m !== mob && m.alive && !m._carried && !m._riding && (m.dim ?? "over") === dimName && m.pos,
  );
  let n = 0;
  const rand = () => mobHash(teleportNonce, n++, 9410);
  const { spot, level } = pickSpot({
    dim: dimName, band, from, hw: mob.hw, h: mob.h,
    player: camera ? { x: camera.position.x, z: camera.position.z } : null,
    groundY: (x, z, yHi) => spotGroundY(dimName, x, z, from.y, yHi, mob.hw),
    free: (x, y, z, hw, h) => aabbFreeIn(dimName, x, y, z, hw, h),
    supported: (x, y, z, hw) => spotSupportedDim(dimName, x, y, z, hw),
    mobBlocked: (x, y, z, hw, h) => peers.some((o) =>
      x + hw > o.pos.x - (o.hw ?? 0.32) && x - hw < o.pos.x + (o.hw ?? 0.32) &&
      z + hw > o.pos.z - (o.hw ?? 0.32) && z - hw < o.pos.z + (o.hw ?? 0.32) &&
      y + h > o.pos.y && y < o.pos.y + (o.h ?? 1)),
    exclude,
    inBounds: (x, z) => spotInBounds(dimName, x, z, from.y),
    inView: camera ? (x, y, z) => inViewSpot(camera, x, y, z, mob.h) : null,
    los: camera ? (x, y, z) => losClearSpot(camera, x, y, z, mob.h) : null,
    rand,
  });
  if (!spot) return false;
  spawnBurst({ x: from.x, y: from.y + 1.2, z: from.z, count: 24, color: [0.55, 0.12, 0.9], speedMin: 1, speedMax: 5, life: 0.45, size: 0.12, gravity: 0 });
  mob.root.position.set(spot.x, spot.y, spot.z);
  mob.pos.copy(mob.root.position);
  // Relocation teardown (carry.js): the arrival spot never inherits the
  // departure spot's lane/commits/episode memories.
  resetMobMotion(mob);
  if (mob.vel?.set) mob.vel.set(0, 0, 0);
  else if (mob.vel) { mob.vel.x = 0; mob.vel.y = 0; mob.vel.z = 0; }
  mob.lookTime = 0; mob.angryTime = 0.5; mob.redTime = 0.5;
  spawnBurst({ x: spot.x, y: mob.pos.y + 1.2, z: spot.z, count: 24, color: [0.55, 0.12, 0.9], speedMin: 1, speedMax: 5, life: 0.45, size: 0.12, gravity: 0 });
  if (typeof console !== "undefined" && console.debug) {
    const ring = Math.hypot(spot.x - from.x, spot.y - from.y, spot.z - from.z);
    console.debug(`Enderman teleport L${level}: ~${ring.toFixed(1)} m`);
  }
  return true;
}

// A spotless Enderman is removed from the world: it blinks out with the
// launch puff instead of retrying forever (the only failure left is a true
// void or a blast crater deeper than the picker's reach).
function despawnEnderman(mob) {
  spawnBurst({ x: mob.pos.x, y: mob.pos.y + 1.2, z: mob.pos.z, count: 24, color: [0.55, 0.12, 0.9], speedMin: 1, speedMax: 5, life: 0.45, size: 0.12, gravity: 0 });
  disposeEndMob(mob);
}
function tryTeleport(mob, camera, exclude = null) {
  if (teleportEnderman(mob, camera, exclude)) return true;
  despawnEnderman(mob);
  return false;
}

// Blast entry: only the endermen the blast could have touched teleport —
// through the same tryTeleport path as every other trigger (a failure
// removes the mob). The descriptor carries the blast geometry (`{spheres}`
// for balls, `{yLo, yHi}` for wiped bands/windows); both predicates derive
// from it.
export function teleportBlastEndermen(dimName, camera, blast) {
  const { caught, exclude } = blastPredicates(blast);
  for (const mob of mobs) {
    // A held enderman never teleports: the grab hook owns its frame. A hull
    // rider never teleports either: the countdown pins it and the stamp
    // frees it, so the whole trip reads frozen.
    if (!mob.alive || mob.type !== "enderman" || isCarried(mob) || mob._riding) continue;
    if (mob.dim !== dimName) continue;
    if (!caught(mob.pos.x, mob.pos.y, mob.pos.z)) continue;
    tryTeleport(mob, camera, exclude);
  }
}

// Voxel-displacement housing: a removed block under the feet teleports the
// Enderman instead of leaving it floating (a placed block can never embed
// one: tryPlace refuses any solid overlapping a live mob body, so the buried
// branch is dead code — removed). edit.js cannot call here (it is already
// imported above for pickBlock), so main.js notifies after each voxel write.
// All probes are dimension-bound: nothing here depends on the active
// dimension.
// One footing rule for arrivals, safety nets and cheat spawns alike: solid
// ground under the footprint, or a liquid surface to float on.
function spotSupportedDim(dimName, px, py, pz, hw) {
  const baseY = Math.floor(py + 1e-4) - 1;
  // Vertical datum (see ARCHITECTURE.md): bounded dims keep the y = 0 floor;
  // infinite dims read footing below it too.
  if (baseY < 0 && !dimInfinite(dimName)) return false;
  const x0 = Math.floor(px - hw), x1 = Math.floor(px + hw);
  const z0 = Math.floor(pz - hw), z1 = Math.floor(pz + hw);
  for (let bx = x0; bx <= x1; bx++) for (let bz = z0; bz <= z1; bz++) {
    if (bx + 1 <= px - hw || bx >= px + hw) continue;
    if (bz + 1 <= pz - hw || bz >= pz + hw) continue;
    if (isSolidIn(dimName, bx, baseY, bz)) return true;
  }
  return isLiquid(getBlockIn(dimName, Math.round(px), baseY, Math.round(pz)));
}

function endermanHasSupport(mob) {
  return spotSupportedDim(mob.dim, mob.pos.x, mob.pos.y, mob.pos.z, mob.hw);
}

// Dimension-generic solidity probe: no voxel read here depends on the active
// dimension (cheat-spawned Endermen live anywhere).
function isSolidIn(dimName, x, y, z) {
  const info = BLOCK_INFO[getBlockIn(dimName, x, y, z)];
  return !!info && info.solid;
}

function aabbFreeIn(dimName, px, py, pz, hw, h) {
  const x0 = Math.floor(px - hw), x1 = Math.floor(px + hw);
  const z0 = Math.floor(pz - hw), z1 = Math.floor(pz + hw);
  const y0 = Math.floor(py), y1 = Math.floor(py + h - 1e-4);
  for (let by = y0; by <= y1; by++)
    for (let bx = x0; bx <= x1; bx++)
      for (let bz = z0; bz <= z1; bz++) {
        if (bx + 1 <= px - hw || bx >= px + hw) continue;
        if (bz + 1 <= pz - hw || bz >= pz + hw) continue;
        if (by + 1 <= py || by >= py + h) continue;
        if (isSolidIn(dimName, bx, by, bz)) return false;
      }
  return true;
}

function ensureEndermanMats() {
  if (!endermanBodyMat) endermanBodyMat = makeMat(ENDERMAN_BODY, { emissive: 0x000000, roughness: 0.85, metalness: 0.05 });
  if (!endermanHaloMat) endermanHaloMat = new THREE.MeshBasicMaterial({ color: 0x8b32c7, transparent: true, opacity: 0.22, side: THREE.BackSide, fog: false, depthWrite: false, blending: THREE.AdditiveBlending });
}

// Cheat placement (B key, any dimension): drops one Enderman exactly at the
// wanted feet spot — the caller resolved the grapple-equivalent spot
// (including its peer rule), so the hook only asserts a free body box and
// places, with no support check either (gravity decides, like a release).
// Returns the mob or null when the cell is blocked.
export function spawnEndermanAt(scene, x, z, y, rand = Math.random, dimName = "end", opts = {}) {
  sceneRef = scene;
  ensureEndermanMats();
  const dimNow = dimName ?? "end";
  const { hw, h } = ENDERMAN_DIMS;
  const yaw = opts.exact && opts.yaw != null ? opts.yaw : (rand() ?? Math.random()) * Math.PI * 2;
  if (!aabbFreeIn(dimNow, x, y, z, hw, h)) return null;
  const model = makeEndermanModel();
  const mob = {
    ...model, type: "enderman", dim: dimNow, pos: model.root.position,
    ...ENDERMAN_DIMS,
    yaw,
    alive: true, t: (rand() ?? Math.random()) * 6,
    lookTime: 0, angryTime: 0, redTime: 0,
    nose: { along: 0, r: 0 }, tail: { along: 0, r: 0 },
  };
  model.root.scale.setScalar(ENDERMAN_SCALE);
  model.root.position.set(x, y, z);
  model.root.rotation.y = mob.yaw;
  model.root.visible = true;
  sceneRef.add(model.root);
  mobs.add(mob);
  return mob;
}

// Arrival feet-Y for a candidate column: scan DOWN from the top of the
// height window, so overhead cover (cloud decks, tree canopy, roofs) never
// masks the floor below — the first footing inside the window wins.
// Without this, `topAt` alone proposes the cloud top and every village
// plaza column reads ~90 m off (dy + wrong band). The End keeps its
// tower-aware platform scan (no overhead cover there).
function spotGroundY(dimName, x, z, refY, yHi, hw) {
  if (dimName === "end") {
    let y = topAt("end", x, z);
    let guard = 0;
    while (y > END_PLATFORM_TOP && guard++ < 8) {
      const info = BLOCK_INFO[getBlock(x, y, z)];
      if (info && info.solid) break;
      y--;
    }
    return y + 1;
  }
  const solid = topAt(dimName, x, z);
  const liq = colLiqTop[dimName]?.get(colTopIdx(x, z)) ?? -1;
  const hi = Math.min(Math.max(solid, liq), Math.ceil(refY + yHi));
  // Vertical datum (see ARCHITECTURE.md): bounded dims stop at the y = 0
  // floor; infinite dims scan below it too.
  const lo = dimInfinite(dimName) ? Math.floor(refY - yHi) : Math.max(1, Math.floor(refY - yHi));
  if (hi + 1 < lo) return null;
  for (let y = hi + 1; y >= lo; y--) {
    if (spotSupportedDim(dimName, x, y, z, hw)) return y;
  }
  return null;
}

function spotInBounds(dimName, x, z, refY = 1) {
  if (dimName === "end") {
    if (Math.abs(x) > END_PLATFORM_HALF || Math.abs(z) > END_PLATFORM_HALF) return false;
    // The return-portal mouth stays clear, as on master.
    if (Math.abs(x) <= 3 && Math.abs(z - END_RETURN_Z) <= 3) return false;
    return true;
  }
  // Bounds follow the dim: infinite dims and the celestial sky roam the key
  // range (pickSpot only ever samples near the mob), bounded ground keeps ±94.
  if (dimInfinite(dimName) || (dimName === "over" && refY >= MOON_MIN_Y)) return !outOfWorld(x, Math.max(1, refY), z, dimName);
  return boundedXZ(x, z);
}

const _spotDir = new THREE.Vector3();

// Frustum position of a candidate arrival: 0 = view center, 1 = frustum
// edge, > 1 = off-screen.
function frustumM(camera, x, y, z, h) {
  camera.getWorldDirection(_spotDir);
  const dx = x - camera.position.x, dy = (y + h * 0.5) - camera.position.y, dz = z - camera.position.z;
  const len = Math.hypot(dx, dy, dz) || 1;
  let dyaw = Math.atan2(dx, dz) - Math.atan2(_spotDir.x, _spotDir.z);
  while (dyaw > Math.PI) dyaw -= Math.PI * 2;
  while (dyaw < -Math.PI) dyaw += Math.PI * 2;
  const vHalf = THREE.MathUtils.degToRad(camera.fov / 2);
  const hHalf = Math.atan(Math.tan(vHalf) * camera.aspect);
  const pitchT = Math.asin(Math.min(1, Math.max(-1, dy / len)));
  const pitchC = Math.asin(Math.min(1, Math.max(-1, _spotDir.y)));
  return Math.max(Math.abs(dyaw) / hHalf, Math.abs(pitchT - pitchC) / vHalf);
}

// Lateral clearance off the view axis (meters at the arrival point): a
// blinked Enderman never lands in your face, but a distant cloud dead ahead
// (TNT sky) still validates — a pure angular gate would reject it.
const AXIS_CLEAR_M = 2.5;
const _axisDir = new THREE.Vector3();

// In-view arrival: strictly inside the camera field with a metric off-axis
// clearance, so a blinked Enderman stays visible without ever sitting in
// your face. The old gate (half-to-double half-FOV) read near-center at TNT
// ranges and pushed every TNT teleport out of view by default.
function inViewSpot(camera, x, y, z, h) {
  if (frustumM(camera, x, y, z, h) > 1) return false;
  camera.getWorldDirection(_axisDir);
  const dx = x - camera.position.x, dy = (y + h * 0.5) - camera.position.y, dz = z - camera.position.z;
  const axial = dx * _axisDir.x + dy * _axisDir.y + dz * _axisDir.z;
  if (axial <= 0) return false;
  const lateral = Math.sqrt(Math.max(0, dx * dx + dy * dy + dz * dz - axial * axial));
  return lateral >= AXIS_CLEAR_M;
}

// Line-of-sight to the arrival: the first solid strictly before the point
// blocks the view (liquids never block). Same occlusion rule as the stare.
function losClearSpot(camera, x, y, z, h) {
  const tx = x, ty = y + h * 0.5, tz = z;
  const dx = tx - camera.position.x, dy = ty - camera.position.y, dz = tz - camera.position.z;
  const len = Math.hypot(dx, dy, dz) || 1;
  _spotDir.set(dx / len, dy / len, dz / len);
  const block = pickBlock(camera.position, _spotDir, true, len, Math.ceil(len * 2) + 8);
  return !block || block.t >= len - 0.6;
}

export function notifyEndermanVoxelChange(changed, camera, dimName = null) {
  if (!changed || !changed.length || !sceneRef) return;
  for (const mob of mobs) {
    // A held enderman never teleports: the grab hook owns its frame.
    // Riders are frozen hull-side for the whole trip (see rocket.js).
    if (!mob.alive || mob.type !== "enderman" || isCarried(mob) || mob._riding) continue;
    if (dimName ? mob.dim !== dimName : mob.dim !== "end") continue;
    let relevant = false;
    const yLo = Math.floor(mob.pos.y) - 1, yHi = Math.floor(mob.pos.y + mob.h);
    for (const c of changed) {
      if (Math.abs(c[0] + 0.5 - mob.pos.x) > mob.hw + 1.5) continue;
      if (Math.abs(c[2] + 0.5 - mob.pos.z) > mob.hw + 1.5) continue;
      if (c[1] < yLo || c[1] > yHi) continue;
      relevant = true; break;
    }
    if (!relevant) continue;
    // Any dimension: an undermined Enderman teleports out, capped to its
    // world band (a bandless column or a full band stays in place).
    if (!endermanHasSupport(mob)) tryTeleport(mob, camera);
  }
}

function tickEnderman(mob, dt, camera, ctx = null) {
  mob.t += dt;
  if (mob.angryTime > 0) mob.angryTime = Math.max(0, mob.angryTime - dt);
  if (mob.redTime > 0) mob.redTime = Math.max(0, mob.redTime - dt);
  const dx = camera.position.x - mob.pos.x, dz = camera.position.z - mob.pos.z;
  if (Math.hypot(dx, dz) > 0.001) mob.root.rotation.y = Math.atan2(dx, dz);
  mob.yaw = mob.root.rotation.y; // oriented pick box tracks the facing
  const shaking = mob.angryTime > 0;
  const amp = shaking ? 0.45 : 0.06;
  const phase = mob.t * (shaking ? 16 : 1.8);
  mob.armL.rotation.x = Math.sin(phase) * amp;
  mob.armR.rotation.x = Math.sin(phase + 0.6) * amp;
  mob.eyesMat.color.setHex(mob.redTime > 0 || mob.lookTime > 0 ? 0xff2222 : 0xb44cff);
  if (mob.angryTime > 0) return;
  // Safety net for voxel changes from any source (blasts, chain batches):
  // an undermined Enderman teleports out on the next sim frame.
  if (!endermanHasSupport(mob)) {
    tryTeleport(mob, camera);
    return;
  }
  // Pre-contact dodge: a mob or the player about to collide teleports the
  // Enderman out just before contact (band-capped; a full band holds).
  // Frozen riders never dodge: the hull pin owns their frame until the stamp.
  if (ctx && bandOf(mob.dim, mob.pos.y) !== "none") {
    const self = {
      pos: mob.pos, yaw: mob.yaw, hw: mob.hw,
      nose: mob.nose ?? { along: 0, r: 0 }, tail: mob.tail ?? { along: 0, r: 0 },
      alive: true, dim: mob.dim, type: "enderman", speed: 0,
    };
    const seen = shouldDodge({
      self, peers: (ctx.mobs ?? []).filter((m) => !m._riding), player: ctx.player ?? null,
      playerHw: PLAYER_HW, mobRank,
    });
    if (seen.dodge) {
      tryTeleport(mob, camera);
      return;
    }
  }
  if (endermanLookedAt(mob, camera)) {
    mob.lookTime += dt;
    if (mob.lookTime >= 0.3) tryTeleport(mob, camera);
  } else mob.lookTime = Math.max(0, mob.lookTime - dt * 2);
  if (!mob.alive) return;
  mob.pos.copy(mob.root.position);
}

function disposeEndMob(mob) {
  mob.homingUnregister?.();
  if (mob.root) sceneRef?.remove(mob.root);
  mob.alive = false;
  mobs.delete(mob);
  if (mob === dragonRef) dragonRef = null;
}

let onDragonVictory = null;
export function setDragonVictoryHook(fn) { onDragonVictory = fn; }

export function enterEndMobs(scene) {
  sceneRef = scene;
  ensureEndermanMats();
  clearEndMobs("end");
  setEndCleared(false);
  dragonRef = createMob("dragon");
  mobs.add(dragonRef);
  for (let i = 0; i < 10; i++) {
    const mob = createMob("enderman", { index: i });
    mobs.add(mob);
  }
  return dragonRef;
}

export function clearEndMobs(name = null) {
  for (const mob of [...mobs]) {
    if (name && mob.dim !== name) continue;
    mobType(mob.type)?.dispose?.(mob);
  }
  if (!name || name === "end") dragonRef = null;
}

// Regenerate-dimension wipe for cheat Endermen (mirrors the farm travel
// rule): entering a regenerate dim drops that dim's placed Endermen, retain
// dims keep theirs. The End native population rebuilds via enterEndMobs.
export function clearEndermenDim(name) {
  for (const mob of [...mobs]) {
    if (mob.dim === name && mob.type === "enderman") mobType(mob.type)?.dispose?.(mob);
  }
}

export function listEndMobs() {
  return [...mobs];
}

registerMobSource("end", listEndMobs);

export function tickEndMobs(dt, camera, dimName = null, ctx = null) {
  for (const mob of mobs) {
    if (!mob.alive) continue;
    if (dimName && mob.root) mob.root.visible = mob.dim === dimName;
    if (dimName && mob.dim !== dimName) continue;
    // The grab hook owns held frames; the hull pin owns riders (frozen
    // statues from the countdown start to the landing stamp).
    if (isCarried(mob) || mob._riding) continue;
    mobType(mob.type)?.tick?.(mob, dt, camera, ctx);
    // Displacement coat paint (?color=1): end kinds never enter the
    // farm modes today (mode resolves null/air), but the hook is wired
    // like every kind so style precedence (green > mode) and any
    // future mode reach them with no new code.
    applyDisplacementColor(mob);
  }
}

export function dragonHealth() {
  return dragonRef?.alive && dragonRef.dying <= 0 ? dragonRef.health / dragonRef.maxHealth : 0;
}
