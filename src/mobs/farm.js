// Farm livestock: every LIVESTOCK_SPECS kind (quadrupeds and the biped
// villagers) from the one generic part-list builder. Types
// are dimension-agnostic (spawn policy is just a point supplier, the pen
// by default); enterDimHerd restocks each dim fresh on boot/travel —
// farm mobs deliberately do NOT persist across dimensions (TEMP herd).
// Kinematics (probes, 1-wide servo, stepping, separation) live in mover.js,
// three-free and headless-tested; this module owns meshes and lifecycle.
import * as THREE from "three";
import { registerMobType, registerMobSource, createMob } from "./registry.js";
import {
  LIVESTOCK_SPECS, PIG_COUNT, COW_COUNT, setFarmSeed, pickPenSpawns,
  specCircles, specColors, pickRobe, classifyColumn, pickScatterSpawns, scatterRand,
  resolveCoatColor, paintRole,
} from "./livestock.js";
import {
  FARM_WALK, PICK_COMFORT,
  tickFarmMob, separateFarmMobs, mobBlockedAt, applyLegPose,
} from "./mover.js";
import { planGroup } from "./forecast.js";
import { flushDynamicNavs, clearNav } from "./nav.js";
import { releaseSoakToPending } from "./soak.js";
import { buildMobGrid } from "./grid.js";
import {
  aabbIntersectsSolid, strideTarget, datumSupportAt, resolveSupport, TURN_RATE, SPIN,
  groundWindowAt, effStepUp, wetDropOf, mobFloatDrive, commitStanceCellY, stepWindowDepth,
  centerHeadroom, liquidSurface,
} from "./step.js";
import { floatVelY, dampFloatEntryVelY } from "../core/floatability.js";
import { normYaw } from "./corridor.js";
import { gravityAt, stepAir } from "../core/launch.js";
import { anyBodyAlive } from "../world/planets.js";
import { getBlockIn, topAt, ensureChunkArea, chunkOf } from "../core/store.js";
import { isSolidId, isLiquid } from "../core/blocks.js";
import { applyDisplacementColor } from "./displacement-color.js";
import { clearEntryClaims, forfeitEntry } from "./entry.js";
import { village } from "../world/village.js";
import { dimSpec } from "../world/dimensions.js";
import { mobXZLimit, mobLevelHalf } from "../world/level.js";
import { MOON_MIN_Y, moonDimHas } from "../world/moon.js";
import { scatterTops } from "../world/tntstream.js";
import { hash2 } from "../core/noise.js";
import { isCarried } from "./carry.js";
import { mobMode } from "./modes.js"; // ownerOf (arbiter.js) under its public name
import { ORDERS } from "../render/orders.js"; // rider ghosts ride the vehicle band

let sceneRef = null;
let activeDim = "over";
const mobs = new Set();

let boxGeo = null;
const INK_COLOR = 0x111111, HORN_COLOR = 0xd8d0c6; // eyes + nostrils share the ink
// One shared vertex-color material for every merged static part, instanced
// per kind (draw-call diet: ~17 meshes/mob became 0 — bodies, tails and
// legs all instance into shared herd meshes).
const mergedMat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.9 });

// Displacement-mode tint lives in displacement-color.js (debug paint only,
// deletable per its header); headless rigs assert the mover flags.
// No per-mob meshes at all: legs, bodies and tails are InstancedMeshes
// (syncLegInstances below — legs from the pivots the mover animates,
// bodies/tails from mob pos/yaw + the tail sway the mover writes).
// The per-mob root Group carries only logic anchors (leg pivots, tail
// sway carrier); the herd draws in a handful of instanced calls.
// 17 meshes/mob became 0.

// Merge a list of colored boxes into one geometry (vertex colors carry
// the per-part coat colors). Quadruped parts only — boxes in, box out.
// A part may carry `faces` (e.g. ["+y", "-x"]): only those faces are emitted
// (BoxGeometry normals are axis-aligned, one per face) — a flush color shell
// with no volume and no buried faces, so nothing slices through the ghost
// pools when the mob renders translucent.
function faceName(x, y, z) {
  return x > 0.5 ? "+x" : x < -0.5 ? "-x" : y > 0.5 ? "+y" : y < -0.5 ? "-y" : z > 0.5 ? "+z" : "-z";
}
function mergedBoxes(parts) {
  const positions = [], normals = [], colors = [], indices = [];
  const c = new THREE.Color();
  let base = 0;
  for (const p of parts) {
    const geo = new THREE.BoxGeometry(p.size[0], p.size[1], p.size[2]);
    c.setHex(p.color);
    const pos = geo.attributes.position, nor = geo.attributes.normal;
    // Optional per-part rotX (the cat's upright tail lean): rotate the
    // local box about X by hand, then translate — no geometry methods.
    const cosX = p.rotX ? Math.cos(p.rotX) : 1, sinX = p.rotX ? Math.sin(p.rotX) : 0;
    for (let i = 0; i < pos.count; i++) {
      const vx = pos.getX(i);
      let vy = pos.getY(i), vz = pos.getZ(i);
      let nx = nor.getX(i), ny = nor.getY(i), nz = nor.getZ(i);
      if (p.rotX) {
        [vy, vz] = [vy * cosX - vz * sinX, vy * sinX + vz * cosX];
        [ny, nz] = [ny * cosX - nz * sinX, ny * sinX + nz * cosX];
      }
      positions.push(vx + p.at[0], vy + p.at[1], vz + p.at[2]);
      normals.push(nx, ny, nz);
      colors.push(c.r, c.g, c.b);
    }
    if (p.faces) {
      const idx = geo.index.array;
      for (let i = 0; i < idx.length; i += 3) {
        const n0 = idx[i];
        if (!p.faces.includes(faceName(nor.getX(n0), nor.getY(n0), nor.getZ(n0)))) continue;
        indices.push(idx[i] + base, idx[i + 1] + base, idx[i + 2] + base);
      }
    } else {
      for (const v of geo.index.array) indices.push(v + base);
    }
    base += pos.count;
    geo.dispose();
  }
  const out = new THREE.BufferGeometry();
  out.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
  out.setAttribute("normal", new THREE.Float32BufferAttribute(normals, 3));
  out.setAttribute("color", new THREE.Float32BufferAttribute(colors, 3));
  out.setIndex(indices);
  return out;
}

// Per-kind merged geometries, built once and shared by every mob: the
// static body plan ("static") and the tail plan ("tail") — instanced
// per kind below (syncLegInstances), never per-mob meshes. A debug tint
// (tintHex, from paint.js) bakes a SEPARATE geometry variant: coat-role
// parts take the tint hex exactly, shade-role parts the tint scaled by
// their relative luminance, fixed parts keep the natural color (the
// roles live in livestock.js) — replacement, never multiplication, so a
// black robe renders the mode hue as purely as a white one.
const quadGeomCache = new Map();
export function quadGeometryFor(kind, which, robe = 0, tintHex = null) {
  const key = `${kind}:${robe}:${tintHex ?? -1}:${which}`;
  let geo = quadGeomCache.get(key);
  if (geo) return geo;
  const spec = LIVESTOCK_SPECS[kind], col = specColors(spec, robe);
  // Roles come from the anatomical slot via the normative PAINT_ROLES
  // table — specs carry no coat fields.
  const paint = (hex, slot) => resolveCoatColor(tintHex, paintRole(slot), hex, col.body);
  let parts;
  if (which === "static") {
    // Every part is optional data: kinds without a snout/eyes/ears (the
    // biped villagers) simply omit the field. Head color/slot default to
    // the coat (quadruped fur); a kind may point them elsewhere (the
    // villager's fixed skin head), the ears.color precedent.
    parts = [
      { ...spec.body, color: paint(col.body, "body") },
      ...(spec.spots ?? []).map((sp) => ({ ...sp, color: paint(col.spot, "marking") })),
      ...(spec.head ? [{ ...spec.head, color: paint(col[spec.head.color ?? "body"], spec.head.slot ?? "head") }] : []),
      ...(spec.snout ? [{ ...spec.snout, color: paint(col.snout, spec.snout.slot ?? "snout") }] : []),
      ...(spec.nostrils?.at ?? []).map((at) => ({ size: spec.nostrils.size, at, color: paint(INK_COLOR, "nose") })),
      ...(spec.horns?.at ?? []).map((at) => ({ size: spec.horns.size, at, color: paint(HORN_COLOR, "horns") })),
      ...(spec.ears?.at ?? []).map((at) => ({ size: spec.ears.size, at, color: paint(col[spec.ears.color] ?? col.body, "ears") })),
      ...(spec.eyes?.at ?? []).map((at) => ({ size: spec.eyes.size, at, color: paint(col.eye ?? INK_COLOR, "eyes") })),
      // Generic extra parts (cat belly/nose, wolf belly/nose, villager
      // neck/nose/arms): color is a key into the kind's (robe) color
      // map, at single or per-instance list; the slot is the entry's
      // `slot` field when it carries one (a nose piece, the cat's
      // coat-exact markings), else marking. `faces` and `rotX` ride
      // along when present (flush shells, leaned arms).
      ...(spec.extras ?? []).flatMap((e) => {
        const ats = Array.isArray(e.at[0]) ? e.at : [e.at];
        return ats.map((at) => ({ size: e.size, at, color: paint(col[e.color] ?? col.body, e.slot ?? "marking"), ...(e.faces ? { faces: e.faces } : {}), ...(e.rotX ? { rotX: e.rotX } : {}) }));
      }),
    ];
  } else if (!spec.tail) {
    parts = [];
  } else if (spec.tail.kind === "upright") {
    parts = spec.tail.parts.map((tp) => ({ ...tp, color: paint(col[tp.color] ?? col.body, tp.slot ?? "tail") }));
  } else if (spec.tail.kind === "coil") {
    parts = [];
    for (let ti = 0; ti < spec.tail.segs; ti++) {
      const ta = ti * 2.4;
      parts.push({
        size: [0.08, 0.08, 0.08], color: paint(col.body, "tail"),
        at: [Math.cos(ta) * 0.045, Math.sin(ta) * 0.045, -0.02 - ti * 0.055],
      });
    }
  } else {
    parts = [
      { size: [0.09, 0.55, 0.09], at: [0, -0.27, -0.03], color: paint(col.body, "tail") },
      { size: [0.13, 0.13, 0.13], at: [0, -0.58, -0.03], color: paint(col.leg ?? col.body, "tail") },
    ];
  }
  geo = mergedBoxes(parts);
  quadGeomCache.set(key, geo);
  return geo;
}

// Generic farm-root builder: every body part is spec data, so future farm
// animals (sheep, goats) register a LIVESTOCK_SPECS entry and nothing else.
// The root carries NO meshes: static/tail geometries instance per kind in
// syncLegInstances (from mob pos/yaw + tail sway); leg pivots and the tail
// group stay as logic anchors the mover writes. The debug tint rides
// setPaintTint (paint.js hook): the hex selects a tint-baked geometry
// bucket (quadGeometryFor) whose coat parts carry the hex exactly —
// legs included, via legColorFor below.
function buildFarmRoot(kind) {
  const spec = LIVESTOCK_SPECS[kind];
  const g = new THREE.Group();
  // Legs/tail are optional spec data (the biped villager: two leg
  // pivots, no tail anchor at all — applyLegPose and the instance
  // writer both guard a missing tailGroup).
  const legs = (spec.legs?.at ?? []).map(([lx, ly, lz]) => {
    const pivot = new THREE.Group();
    pivot.position.set(lx, ly + spec.legs.size[1] / 2, lz);
    g.add(pivot);
    return { pivot };
  });
  let tailGroup = null;
  if (spec.tail) {
    tailGroup = new THREE.Group();
    tailGroup.position.set(...spec.tail.at);
    g.add(tailGroup);
  }
  const ud = { kind, legs, legSize: spec.legs?.size ?? [0, 0, 0], tailGroup, tintHex: null, heldAlpha: 1 };
  ud.setPaintTint = (hex) => { ud.tintHex = hex; };
  // Held-alpha hook (hook.js setMobAlpha/setMobAlphaFaded, the paint-tint
  // pattern): the shared herd material can't go transparent for one mob,
  // so syncLegInstances renders an alpha<1 mob on the ghost pool instead.
  ud.setHeldAlpha = (alpha) => { ud.heldAlpha = alpha; };
  g.userData = ud;
  return g;
}

// Quadruped instancing: legs are one InstancedMesh (unit box, per-instance
// scale = leg size, per-instance color = coat leg color) for every leg of
// every mob in the active dim; bodies and tails are one InstancedMesh per
// kind each (merged vertex-color geometry shared by the whole herd).
// Matrices are rebuilt per tick from mob pos/yaw + the pivot offsets/
// rotations the mover already writes (applyLegPose) — the pivots carry no
// meshes anymore. Capacities are fixed (1024 mobs'/kind, 4096 legs);
// cheat-spawn overflow simply stops rendering the extras. Bodies/tails
// instance per (kind, robe, tintHex) bucket — the tint is baked into the
// bucket geometry, so bodies carry no instanceColor at all; legs keep
// instanceColor but with the exact coat-shade color.
// Translucent mobs (held / hull riders) instance into the ghost pools
// below instead (writeMobInstances picks the target pool per mob).
const LEG_CAPACITY = 4096;
const legInstanceMat = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.9 });
let legMesh = null, legMeshScene = null;
const _legDummy = new THREE.Object3D();
const _legColorCache = new Map();
function legColorFor(kind, robe = 0, tintHex = null) {
  const key = `${kind}:${robe}:${tintHex ?? -1}`;
  let c = _legColorCache.get(key);
  if (!c) {
    const col = specColors(LIVESTOCK_SPECS[kind], robe);
    const legHex = col.leg ?? col.body ?? 0xffffff;
    // Legs are a shade-role part: tinted legs take the tint scaled by
    // the leg's relative luminance (cat legs ARE the coat color → pure
    // tint; pig/cow legs render a darker shade of it).
    c = new THREE.Color(resolveCoatColor(tintHex, paintRole("legs"), legHex, col.body ?? 0xffffff));
    _legColorCache.set(key, c);
  }
  return c;
}
export function legInstanceCount() {
  return legMesh ? legMesh.count : 0;
}
const QUAD_CAPACITY = 1024;
const quadMeshes = new Map(); // kind -> { body, tail } InstancedMeshes
let quadMeshScene = null;
function ensureQuadMeshes(kind, robe = 0, tintHex = null) {
  if (quadMeshScene !== sceneRef) { quadMeshes.clear(); quadMeshScene = sceneRef; }
  const key = `${kind}:${robe}:${tintHex ?? -1}`;
  let qm = quadMeshes.get(key);
  if (!qm) {
    const mk = (which) => {
      if (which === "tail" && !LIVESTOCK_SPECS[kind].tail) return null;
      const mesh = new THREE.InstancedMesh(quadGeometryFor(kind, which, robe, tintHex), mergedMat, QUAD_CAPACITY);
      mesh.frustumCulled = false; // instances span the whole level
      mesh.count = 0;
      sceneRef.add(mesh);
      return mesh;
    };
    qm = { body: mk("static"), tail: mk("tail"), kind, robe, tintHex };
    quadMeshes.set(key, qm);
  }
  return qm;
}
export function quadInstanceCount(kind = null) {
  let n = 0;
  for (const qm of quadMeshes.values()) {
    if (kind && qm.kind !== kind) continue;
    n += qm.body.count;
  }
  return n;
}
// Instances currently routed to one (kind, robe, tintHex) bucket
// (tintHex null = natural coat) — the headless witness for tint routing.
export function quadBucketCount(kind, robe = 0, tintHex = null) {
  let n = 0;
  for (const qm of quadMeshes.values()) {
    if (qm.kind === kind && qm.robe === robe && qm.tintHex === tintHex) n += qm.body.count;
  }
  return n;
}
// Per-instance leg-color write tracking: a slot's color only changes when
// the mob landing on it changes (kind+robe+tintHex). Tracking keys live
// on the mesh (`_tintKeys`, sentinel -2 = never written — the first sync
// writes every live slot, later frames only real changes), so the leg
// instanceColor buffer stops re-uploading every frame. Bodies/tails
// carry no instanceColor (the tint is baked per bucket).
function tintKeysFor(mesh, capacity) {
  if (!mesh._tintKeys) mesh._tintKeys = new Array(capacity).fill(-2);
  return mesh._tintKeys;
}
// Ghost pools: mobs that must render translucent (the held mob at
// HELD_ALPHA, hull riders on the rocket fade curve) leave the shared
// opaque herd meshes — one mob's alpha can never live on the herd-wide
// materials — and instance into these parallel pools with cloned
// transparent materials instead. Two pools because the opacities differ
// (held reads ud.heldAlpha, forwarded by hook.js; every rider shares the
// one hull curve mob._rideFadeOp from rocket.js) and riders ride the
// VEHICLE render band. Capacities stay small (the hand holds one mob; a
// hull boards a handful): overflow falls back to the opaque herd rather
// than vanishing.
const GHOST_CAP = 8, GHOST_LEG_CAP = 32;
function ghostMaterial(base) {
  const m = base.clone();
  m.transparent = true;
  m.depthWrite = false;
  return m;
}
const heldGhostMat = ghostMaterial(mergedMat);
const heldGhostLegMat = ghostMaterial(legInstanceMat);
const riderGhostMat = ghostMaterial(mergedMat);
const riderGhostLegMat = ghostMaterial(legInstanceMat);
export function heldGhostOpacity() { return heldGhostMat.opacity; }
export function riderGhostOpacity() { return riderGhostMat.opacity; }
const heldGhostMeshes = new Map(), riderGhostMeshes = new Map();
let heldGhostScene = null, riderGhostScene = null;
let heldGhostLegMesh = null, heldGhostLegScene = null;
let riderGhostLegMesh = null, riderGhostLegScene = null;
function ensureGhostQuadMeshes(kind, rider, robe = 0, tintHex = null) {
  const map = rider ? riderGhostMeshes : heldGhostMeshes;
  if (rider) { if (riderGhostScene !== sceneRef) { map.clear(); riderGhostScene = sceneRef; } }
  else if (heldGhostScene !== sceneRef) { map.clear(); heldGhostScene = sceneRef; }
  const key = `${kind}:${robe}:${tintHex ?? -1}`;
  let qm = map.get(key);
  if (!qm) {
    const mat = rider ? riderGhostMat : heldGhostMat;
    const mk = (which) => {
      if (which === "tail" && !LIVESTOCK_SPECS[kind].tail) return null;
      const mesh = new THREE.InstancedMesh(quadGeometryFor(kind, which, robe, tintHex), mat, GHOST_CAP);
      mesh.frustumCulled = false;
      mesh.count = 0;
      if (rider) mesh.renderOrder = ORDERS.VEHICLE;
      sceneRef.add(mesh);
      return mesh;
    };
    qm = { body: mk("static"), tail: mk("tail"), kind, robe, tintHex };
    map.set(key, qm);
  }
  return qm;
}
function ensureGhostLegMesh(rider) {
  let mesh = rider ? riderGhostLegMesh : heldGhostLegMesh;
  const stamped = rider ? riderGhostLegScene : heldGhostLegScene;
  if (!mesh || stamped !== sceneRef) {
    if (!boxGeo) boxGeo = new THREE.BoxGeometry(1, 1, 1);
    mesh = new THREE.InstancedMesh(boxGeo, rider ? riderGhostLegMat : heldGhostLegMat, GHOST_LEG_CAP);
    mesh.frustumCulled = false;
    mesh.count = 0;
    if (rider) mesh.renderOrder = ORDERS.VEHICLE;
    sceneRef.add(mesh);
    if (rider) { riderGhostLegMesh = mesh; riderGhostLegScene = sceneRef; }
    else { heldGhostLegMesh = mesh; heldGhostLegScene = sceneRef; }
  }
  return mesh;
}
function ghostPoolCount(map, kind) {
  let n = 0;
  for (const qm of map.values()) {
    if (kind && qm.kind !== kind) continue;
    n += qm.body.count;
  }
  return n;
}
export function heldGhostCount(kind = null) { return ghostPoolCount(heldGhostMeshes, kind); }
export function riderGhostCount(kind = null) { return ghostPoolCount(riderGhostMeshes, kind); }
export function heldGhostLegCount() { return heldGhostLegMesh ? heldGhostLegMesh.count : 0; }
export function riderGhostLegCount() { return riderGhostLegMesh ? riderGhostLegMesh.count : 0; }
// Write one mob's body/tail/leg instances into a target pool at the given
// slots (herd or a ghost pool — same code, different meshes/materials).
// Returns how many legs were written. Root yaw, not mob.yaw, everywhere:
// identical while the mover ticks, but a held/rider mob's root is turned
// by its owner (hold pose / hull pin) while its tick is skipped — legs
// must inherit that flip like the body always did.
function writeMobInstances(mob, target, qi, legIdx, tintedMeshes) {
  const ud = mob.root.userData;
  const bodyYaw = typeof mob.root?.rotation?.y === "number" ? mob.root.rotation.y : mob.yaw;
  const sY = Math.sin(bodyYaw), cY = Math.cos(bodyYaw);
  const robe = mob.robe ?? 0;
  // Hop pitch (step.js profile arcs: the body rears along a riser in a
  // 1-high stepped tunnel). The whole mob — body, tail, legs — leans as
  // one rigid plan about its grounded edge (hind feet nose-up, fore
  // feet nose-down); pitch 0 is the flat pose bit-for-bit. Nose-up is
  // rotation.x = -pitch (forward is +Z local).
  const pitch = mob.pitch ?? 0;
  const cpX = Math.cos(pitch), spX = Math.sin(pitch);
  const pzP = (pitch >= 0 ? -1 : 1) * (mob.hw ?? 0.16); // pivot local z
  const wx0 = mob.pos.x + pzP * (1 - cpX) * sY, wy0 = mob.pos.y - pzP * spX, wz0 = mob.pos.z + pzP * (1 - cpX) * cY;
  // (Local lean Rx(-pitch) applied inline per part below: x unchanged,
  // y' = y·cos + z·sin, z' = −y·sin + z·cos.)
  if (target.body) {
    _legDummy.position.set(wx0, wy0, wz0);
    _legDummy.rotation.order = "YXZ";
    _legDummy.rotation.set(-pitch, bodyYaw, 0);
    _legDummy.scale.set(1, 1, 1);
    _legDummy.updateMatrix();
    target.body.setMatrixAt(qi, _legDummy.matrix);
    const tg = ud.tailGroup;
    if (tg && target.tail) {
      const tx = tg.position.x;
      const ty = tg.position.y * cpX + tg.position.z * spX;
      const tz = -tg.position.y * spX + tg.position.z * cpX;
      _legDummy.position.set(
        wx0 + tx * cY + tz * sY,
        wy0 + ty,
        wz0 - tx * sY + tz * cY,
      );
      _legDummy.rotation.order = "YXZ";
      _legDummy.rotation.set(-pitch, bodyYaw + (tg.rotation.y || 0), 0);
      _legDummy.updateMatrix();
      target.tail.setMatrixAt(qi, _legDummy.matrix);
    }
  }
  const legs = ud.legs, size = ud.legSize;
  let written = 0;
  if (legs && size && target.legMesh) {
    const col = legColorFor(mob.type, robe, ud.tintHex);
    const legKey = `${mob.type}:${robe}:${ud.tintHex ?? -1}`;
    const legKeys = tintKeysFor(target.legMesh, target.legCap);
    for (let i = 0; i < legs.length && legIdx + written < target.legCap; i++) {
      const piv = legs[i].pivot;
      const lx = piv.position.x;
      const ly = piv.position.y * cpX + piv.position.z * spX;
      const lz = -piv.position.y * spX + piv.position.z * cpX;
      _legDummy.position.set(
        wx0 + lx * cY + lz * sY,
        wy0 + ly,
        wz0 - lx * sY + lz * cY,
      );
      _legDummy.rotation.order = "YXZ";
      _legDummy.rotation.y = bodyYaw;
      _legDummy.rotation.x = piv.rotation.x - pitch;
      _legDummy.rotation.z = 0;
      _legDummy.scale.set(size[0], size[1], size[2]);
      _legDummy.updateMatrix();
      target.legMesh.setMatrixAt(legIdx + written, _legDummy.matrix);
      if (legKeys[legIdx + written] !== legKey && target.legMesh.setColorAt) {
        target.legMesh.setColorAt(legIdx + written, col);
        legKeys[legIdx + written] = legKey;
        tintedMeshes.add(target.legMesh);
      }
      written++;
    }
  }
  return written;
}
// Exported and driven late by main.js (after the hold pose and hull pin
// land, just before render): instance matrices are a visual snapshot, so
// every late mover must write pos/root first — tickFarmMobs no longer
// syncs, or the held mob renders one frame behind the eye.
export function syncLegInstances(dimName) {
  if (!sceneRef) return;
  if (heldGhostScene !== sceneRef) { heldGhostMeshes.clear(); heldGhostLegMesh = null; }
  if (riderGhostScene !== sceneRef) { riderGhostMeshes.clear(); riderGhostLegMesh = null; }
  if (!legMesh || legMeshScene !== sceneRef) {
    if (!boxGeo) boxGeo = new THREE.BoxGeometry(1, 1, 1);
    legMesh = new THREE.InstancedMesh(boxGeo, legInstanceMat, LEG_CAPACITY);
    legMesh.frustumCulled = false; // instances span the whole level
    legMesh.count = 0;
    sceneRef.add(legMesh);
    legMeshScene = sceneRef;
  }
  let idx = 0, heldLegIdx = 0, riderLegIdx = 0;
  const quadCounts = new Map(), heldCounts = new Map(), riderCounts = new Map();
  const tintedMeshes = new Set(); // instanceColor buffers written this sync
  for (const mob of mobs) {
    if (!mob.alive || mob.dim !== dimName) continue;
    const ud = mob.root.userData;
    const robe = mob.robe ?? 0;
    const quadKey = `${mob.type}:${robe}:${ud.tintHex ?? -1}`;
    const nLegs = ud.legs?.length ?? 0;
    // Partition: translucent owners (held alpha, hull ride) instance into
    // their ghost pool; everyone else stays on the opaque herd.
    const heldAlpha = ud.heldAlpha;
    const ghost = heldAlpha != null && heldAlpha < 1 ? "held" : mob._riding ? "rider" : null;
    let target = null, qi = 0, legIdx = 0, ghostUsed = false;
    if (ghost) {
      const rider = ghost === "rider";
      const counts = rider ? riderCounts : heldCounts;
      const n = counts.get(quadKey) ?? 0;
      const legAt = rider ? riderLegIdx : heldLegIdx;
      if (n < GHOST_CAP && legAt + nLegs <= GHOST_LEG_CAP) {
        const qm = ensureGhostQuadMeshes(mob.type, rider, robe, ud.tintHex);
        const op = rider ? (mob._rideFadeOp ?? 1) : heldAlpha;
        if (rider) { riderGhostMat.opacity = op; riderGhostLegMat.opacity = op; }
        else { heldGhostMat.opacity = op; heldGhostLegMat.opacity = op; }
        target = { body: qm.body, tail: qm.tail, legMesh: ensureGhostLegMesh(rider), bodyCap: GHOST_CAP, legCap: GHOST_LEG_CAP };
        qi = n; legIdx = legAt; ghostUsed = true;
        counts.set(quadKey, n + 1);
      }
    }
    if (!target) {
      const qm = ensureQuadMeshes(mob.type, robe, ud.tintHex);
      qi = quadCounts.get(quadKey) ?? 0;
      const bodyOk = qi < QUAD_CAPACITY;
      if (bodyOk) quadCounts.set(quadKey, qi + 1);
      target = { body: bodyOk ? qm.body : null, tail: bodyOk ? qm.tail : null, legMesh, bodyCap: QUAD_CAPACITY, legCap: LEG_CAPACITY };
      legIdx = idx;
    }
    const written = writeMobInstances(mob, target, qi, legIdx, tintedMeshes);
    if (ghostUsed) {
      if (ghost === "rider") riderLegIdx += written; else heldLegIdx += written;
    } else {
      idx += written;
      if (idx >= LEG_CAPACITY) break;
    }
  }
  legMesh.count = idx;
  legMesh.instanceMatrix.needsUpdate = true;
  for (const [quadKey, qm] of quadMeshes) {
    const n = quadCounts.get(quadKey) ?? 0;
    qm.body.count = n;
    if (qm.tail) qm.tail.count = n;
    qm.body.instanceMatrix.needsUpdate = true;
    if (qm.tail) qm.tail.instanceMatrix.needsUpdate = true;
  }
  for (const [key, qm] of heldGhostMeshes) {
    const n = heldCounts.get(key) ?? 0;
    qm.body.count = n;
    if (qm.tail) qm.tail.count = n;
    qm.body.instanceMatrix.needsUpdate = true;
    if (qm.tail) qm.tail.instanceMatrix.needsUpdate = true;
  }
  for (const [key, qm] of riderGhostMeshes) {
    const n = riderCounts.get(key) ?? 0;
    qm.body.count = n;
    if (qm.tail) qm.tail.count = n;
    qm.body.instanceMatrix.needsUpdate = true;
    if (qm.tail) qm.tail.instanceMatrix.needsUpdate = true;
  }
  if (heldGhostLegMesh) { heldGhostLegMesh.count = heldLegIdx; heldGhostLegMesh.instanceMatrix.needsUpdate = true; }
  if (riderGhostLegMesh) { riderGhostLegMesh.count = riderLegIdx; riderGhostLegMesh.instanceMatrix.needsUpdate = true; }
  for (const mesh of tintedMeshes) {
    if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
  }
}

function makeFarmMob(kind, { x, z, y, dim, yaw, rand = Math.random }) {
  const spec = LIVESTOCK_SPECS[kind];
  const shape = specCircles(spec);
  const root = buildFarmRoot(kind);
  root.position.set(x, y, z);
  root.rotation.y = yaw;
  sceneRef.add(root);
  const mob = {
    type: kind, dim, pos: root.position, vel: new THREE.Vector3(),
    hw: shape.hw, h: shape.h, nose: shape.nose, tail: shape.tail,
    grabR: shape.grabR, grabH: shape.grabH,
    grabSide: shape.grabSide, grabFront: shape.grabFront, grabBack: shape.grabBack,
    maxDrop: spec.drop ?? 1, stepUp: spec.stepUp ?? 0,
    robe: pickRobe(spec, rand), alive: true, root,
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

// Every LIVESTOCK_SPECS entry registers the same farm type shape: a
// new kind (sheep, villager, ...) is a spec entry, never a fork here.
for (const kind of Object.keys(LIVESTOCK_SPECS)) {
  registerMobType({
    key: kind,
    label: LIVESTOCK_SPECS[kind].label,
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

// Debug spawn (cheat only, B key): drops one farm mob of the given kind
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

// Random-kind wrapper (legacy debug path, browser hook rig): picks any
// registered farm kind uniformly, then places it like the registry
// spawn hooks do.
export function spawnFarmMobAt(scene, x, z, y, rand = Math.random) {
  const kinds = Object.keys(LIVESTOCK_SPECS);
  const kind = kinds[Math.floor(rand() * kinds.length) % kinds.length];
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
// farm mobs, restock the overworld pen (pigs + cows only — cats are
// herd-only), then scatter the wild herd (`herd` per kind, every
// LIVESTOCK_SPECS kind). Called on boot and on every portal travel, so the
// herd never accumulates across trips.
const HERD_KINDS = Object.keys(LIVESTOCK_SPECS);
export function enterDimHerd(scene, dimName = "over") {
  sceneRef = scene;
  activeDim = dimName;
  clearFarmDim(dimName);
  if (dimName === "over" && village.pen) enterFarmMobs(scene, "over");
  const perKind = dimSpec(dimName)?.herd ?? 0;
  if (perKind > 0) {
    const rand = scatterRand(dimName);
    const spots = dimName === "tnt"
      ? scatterTops(perKind * HERD_KINDS.length, rand)
      : boundedScatterSpots(dimName, perKind * HERD_KINDS.length, rand);
    spots.forEach((s, i) => {
      const kind = HERD_KINDS[i % HERD_KINDS.length];
      spawnQuadrupedAt(kind, scene, s.x, s.z, s.y, rand, dimName);
    });
  }
  syncLegInstances(dimName); // legs visible behind the menu before tick 1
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

// Distance LOD for the wild herd (200/dim TEMP): the full mover cascade
// costs ~0.25 ms/mob/tick — trivial at pen scale, fatal at herd scale.
// Contract: a distant mob NEVER freezes while its neighbors move —
// every lite tick ends in translation (walk/swim/hop/sidestep) unless
// the mob is turning in place exactly like the full mover does.
//   near  (<18, exit 22)  full tick unchanged (planGroup + mover + sep)
//   lite  (beyond)        faithful-lite kinematics (driftTick):
//                         datum wet+dry steps, shared buoyancy, lite
//                         hops over tread lips, sidestep ladder when
//                         blocked — no waits, no neutral parks.
// Every engaged owner (arbiter.js table: step/entry/passage/rail/nav/
// detour/smooth/roam commits, soak holds, hops, blast…) PROMOTES to
// the full tick until it clears; lite only carries wander/swim/air.
// No playerPos (headless rigs) = everyone near, behavior unchanged.
export const MOB_NEAR_R = 18;
const LOD_NEAR_EXIT = MOB_NEAR_R + 4;

function lodTierFor(mob, dx, dz) {
  const d = Math.hypot(dx, dz);
  const prev = mob._lod ?? 0;
  const tier = prev === 0 ? (d > LOD_NEAR_EXIT ? 1 : 0) : (d < MOB_NEAR_R ? 0 : 1);
  mob._lod = tier;
  return tier;
}

// States the lite tick must never carry: handed back to the full mover
// (promotion in tickFarmMobs) rather than frozen in place. Decided by
// the ONE arbitration table (modes.js/arbiter.js — the same owner list
// behind the ?color=1 tint, ranks and guards, so it cannot drift from
// the modes): lite carries only wander (free walk), swim and air (the
// lite tick handles wet steps and ballistic falls faithfully).
const LITE_OK_OWNERS = new Set(["wander", "swim", "air"]);
// ownerOf walks the arbiter spec table; the tick consults the promotion
// predicate up to three times per mob (tier classify, post-abort re-read,
// lite entry) plus per-frame scans in promotedMobCount. Memoized per
// tickFarmMobs pass (stamp = pass id); abortEngagedState — the one place
// a pass changes the answer mid-flight — invalidates its mob's stamp.
let _liteTickId = 0;
export function liteBlockedState(mob) {
  if (mob._liteCacheTick === _liteTickId) return mob._liteBlocked;
  const v = !LITE_OK_OWNERS.has(mobMode(mob));
  mob._liteCacheTick = _liteTickId;
  mob._liteBlocked = v;
  return v;
}

// Promoted-mob budget: engaged states latch in the near tick and would
// otherwise tick FULL forever at any distance (lane rides inside houses
// re-latch indefinitely), accumulating with roaming until the tick
// cost plateaus far above spawn. Demotion aborts the engaged state
// cleanly (soak cells requeue to pending, passage claims release with
// cooldown, nav unregisters) and the mob walks on in lite — never a
// freeze: abort reads as a change of mind, like a full-tick give-up.
// Liquid-regime and blast mobs are exempt (transient, mid-motion).
export const PROMOTED_TTL_S = 8, PROMOTED_CAP = 10, PROMOTED_MIN_DIST = 48;
export function promotedMobCount(dimName = null) {
  let n = 0;
  for (const m of mobs) {
    if (m.alive && (!dimName || m.dim === dimName) && liteBlockedState(m)) n++;
  }
  return n;
}
function abortEngagedState(mob) {
  mob._liteCacheTick = -1; // owner changes below: re-read next consult
  if (mob._soakQueue?.length || mob._soakFace || mob._soakPivot || mob._soakLeave) {
    releaseSoakToPending(mob);
  } else if (mob.nav) {
    clearNav(mob);
  }
  if (mob.passage || mob.roam?.entry) forfeitEntry(mob);
  mob.roam = null;
  mob.lane = null;
  mob.followLine = null;
  mob.passage = null;
  mob._onewide = null;
  mob._detour = null;
  mob._turnAway = 0;
  mob._planHold = null;
  mob._prevForce = null;
  mob._detachFor = null;
  mob.hop = null; mob.pitch = 0;
  mob._starRide = null;
  mob.stepping = false;
  mob.inPassage = false;
  mob.wallFollow = false;
  mob.oneWide = false;
  mob.tunnelPass = false;
  mob._promotedAge = 0;
}

// Highest support top (solid bed or liquid surface) at or below the
// feet over the footprint samples, or null over a void. Floorless dims
// scan a bounded depth per call — a long fall re-scans as it descends.
function driftLandingTop(mob) {
  const floorY = dimSpec(mob.dim)?.floorY;
  const lo = floorY == null ? Math.floor(mob.pos.y) - 256 : floorY;
  const off = mob.hw * 0.8;
  let best = null;
  for (const sx of [mob.pos.x - off, mob.pos.x, mob.pos.x + off]) {
    for (const sz of [mob.pos.z - off, mob.pos.z, mob.pos.z + off]) {
      for (let y = Math.floor(mob.pos.y); y >= lo; y--) {
        const id = getBlockIn(mob.dim, Math.floor(sx), y, Math.floor(sz));
        if (isSolidId(id) || isLiquid(id)) {
          best = best == null ? y + 1 : Math.max(best, y + 1);
          break;
        }
      }
    }
  }
  return best;
}

// Sidestep ladder headings around a base heading, narrowest first.
const LADDER_OFFS = [Math.PI / 4, -Math.PI / 4, Math.PI / 2, -Math.PI / 2,
  (3 * Math.PI) / 4, -(3 * Math.PI) / 4, Math.PI];

// Lite move to (nx, nz) riding a datum spot: dry Y approaches the
// support TOP exactly (spot.cell IS the top — groundBelow returns
// by+1; aiming at spot.y = top+0.01 breaks hasSupport's 1e-3 touch
// window every other tick: half-speed flicker), rate-limited like a
// hop; wet spots ride the shared buoyancy law to the float level
// (entry damping on first contact, exactly like the mover's read).
function liteMoveTo(mob, nx, nz, spot, dt) {
  mob.pos.x = nx;
  mob.pos.z = nz;
  if (spot.dry) {
    mob.vel.y = 0;
    const dy = spot.cell - mob.pos.y, maxDy = dt * 10;
    mob.pos.y += Math.max(-maxDy, Math.min(maxDy, dy));
    mob._wasFloating = false;
  } else {
    if (!mob._wasFloating && mob.vel.y < 0) mob.vel.y = dampFloatEntryVelY(mob.vel.y);
    mob._wasFloating = true;
    mob.vel.y = floatVelY(mob.vel.y, spot.y - mob.pos.y, dt);
    mob.pos.y += mob.vel.y * dt;
  }
  mob.legPhase += dt * mob.speed * 4;
  mob.yaw = normYaw(mob.yaw);
  applyLegPose(mob);
}

// Lite stance probe: the datum spot, plus a fallback for AABB-corner
// grazes — the datum's square footprint rejects destinations whose
// corner alone overlaps a wall/riser face while the body's real
// circles are tangent or clear (wall slides, tread lips). The fallback
// accepts a legal ground window (dy in step range, no liquid on the
// stance cell) when a shrunk footprint fits and the center column has
// headroom. Tread lips still reject even shrunk fits -> hop triggers.
function liteSpotAt(mob, x, z) {
  const spot = datumSupportAt(mob, x, z);
  if (spot) return spot;
  const fromCell = commitStanceCellY(mob);
  const up = effStepUp(mob);
  const go = groundWindowAt(x, z, fromCell, up, stepWindowDepth(up, mob.maxDrop ?? 1));
  if (go == null) return null;
  const dy = go - fromCell;
  const down = mobFloatDrive(mob) ? wetDropOf(mob) : (mob.maxDrop ?? 1);
  if (dy < -down - 1e-3 || dy > up + 1e-3) return null;
  if (isLiquid(getBlockIn(mob.dim, Math.floor(x), go, Math.floor(z)))) return null;
  if (liquidSurface(x, go + 0.01, z, mob.hw, mob.h) != null) return null;
  if (discHitsSolid(mob, x, z, go)) return null;
  if (!centerHeadroom(x, go + 0.01, z, mob.h)) return null;
  return { cell: go, y: go + 0.01, dry: true };
}

// Circle-vs-cells penetration at a stance (the mover's core-disc rule):
// the body circle (radius hw) tangent to a face is free, penetration
// is not — the square AABB fallback misjudged both wall slides (corner
// graze rejects) and corner rounding.
function discHitsSolid(mob, x, z, baseY) {
  const r = mob.hw;
  const x0 = Math.floor(x - r), x1 = Math.floor(x + r);
  const z0 = Math.floor(z - r), z1 = Math.floor(z + r);
  const y0 = Math.floor(baseY), y1 = Math.floor(baseY + mob.h - 1e-4);
  for (let bx = x0; bx <= x1; bx++) {
    for (let bz = z0; bz <= z1; bz++) {
      const cx = Math.max(bx, Math.min(bx + 1, x));
      const cz = Math.max(bz, Math.min(bz + 1, z));
      if ((cx - x) ** 2 + (cz - z) ** 2 >= (r - 0.02) ** 2) continue;
      for (let y = y0; y <= y1; y++) {
        if (isSolidId(getBlockIn(mob.dim, bx, y, bz))) return true;
      }
    }
  }
  return false;
}

// Lite tick: never-freeze kinematics toward the current wander target
// (validated end-to-end by strideTarget when picked). Blocked steps
// escalate: level-change hop (front-point groundWindowAt dy ±1) →
// sidestep ladder → immediate re-pick. Complex latched states never
// reach here (tickFarmMobs promotes them).
function driftTick(mob, dt, rand, peers = null, grid = null) {
  if (liteBlockedState(mob)) return;
  // Mid-hop: ride the parabola to the captured tread center.
  if (mob._liteHop) {
    const hop = mob._liteHop;
    hop.t += dt;
    const e = Math.min(1, hop.t / hop.dur);
    mob.pos.x = hop.fromX + (hop.toX - hop.fromX) * e;
    mob.pos.z = hop.fromZ + (hop.toZ - hop.fromZ) * e;
    mob.pos.y = hop.fromY + (hop.toY - hop.fromY) * e +
      hop.clearance * Math.sin(Math.PI * e);
    mob.legPhase += dt * mob.speed * 4;
    applyLegPose(mob);
    if (e >= 1) {
      mob.pos.y = hop.toY;
      mob.vel.y = 0;
      mob._liteHop = null;
    }
    return;
  }
  const sup = resolveSupport(mob);
  // Airborne but with a legal stance spot underfoot (mid-descent to a
  // known support, feet still above the touch window): keep walking the
  // spot-guided Y instead of dropping into the fall branch.
  if (!sup.supported && !liteSpotAt(mob, mob.pos.x, mob.pos.z)) {
    // Ground gone (blast/edit under a distant mob): ballistic fall only,
    // landing snapped onto the highest support top sampled BEFORE the
    // move (a fast fall must never step past the touch plane).
    stepAir(mob.vel, dt, gravityAt(moonDimHas(mob.dim), () => !anyBodyAlive(), mob.pos.y, MOON_MIN_Y));
    const landing = driftLandingTop(mob);
    mob.pos.x += mob.vel.x * dt;
    mob.pos.z += mob.vel.z * dt;
    if (landing != null && mob.pos.y + mob.vel.y * dt <= landing) {
      mob.pos.y = landing;
      mob.vel.x = 0; mob.vel.y = 0; mob.vel.z = 0;
    } else {
      mob.pos.y += mob.vel.y * dt;
    }
    applyLegPose(mob);
    return;
  }
  if (!mob.target) mob.target = strideTarget(mob, null, rand);
  if (!mob.target) {
    // No legal stride anywhere: scan the ladder around the current
    // heading for any standable spot and walk there; truly enclosed
    // mobs turn in place (as the full mover does), never park frozen.
    let moved = false;
    for (const off of LADDER_OFFS) {
      const h = mob.yaw + off;
      const tx = mob.pos.x + Math.sin(h) * 0.6, tz = mob.pos.z + Math.cos(h) * 0.6;
      const sp = liteSpotAt(mob, tx, tz);
      if (sp && !(peers && mobBlockedAt(mob, tx, tz, mob.pos.y, peers, 0, grid))) {
        mob.target = { x: tx, z: tz };
        moved = true;
        break;
      }
    }
    if (!moved) {
      mob.yaw += TURN_RATE * dt;
      applyLegPose(mob);
      return;
    }
  }
  const dx = mob.target.x - mob.pos.x, dz = mob.target.z - mob.pos.z;
  const dist = Math.hypot(dx, dz);
  if (dist < 0.35) {
    mob.target = strideTarget(mob, null, rand);
    return;
  }
  const wantYaw = Math.atan2(dx, dz);
  const maxTurn = TURN_RATE * dt;
  // Turn toward the target heading first — unless a detour is being
  // slid along (pre-turning to wantYaw would fight the detour turn
  // tick-for-tick and freeze the mob at the face).
  if (mob._liteDetourH == null) {
    const err = normYaw(wantYaw - mob.yaw);
    mob.yaw += Math.max(-maxTurn, Math.min(maxTurn, err));
    if (Math.abs(err) > SPIN) { applyLegPose(mob); return; } // turn in place, like the mover
  }
  const stepLen = Math.min(mob.speed * dt, dist);
  const mainNx = mob.pos.x + (dx / dist) * stepLen, mainNz = mob.pos.z + (dz / dist) * stepLen;
  const peerBlocked = (x, z) => peers != null &&
    mobBlockedAt(mob, x, z, mob.pos.y, peers, 0, grid);
  const trySpot = (x, z) => (peerBlocked(x, z) ? null : liteSpotAt(mob, x, z));
  // Detour heading (sidestep in progress): keep sliding along it until
  // the main line clears — re-deciding from scratch every tick would
  // turn-in-place against the ladder heading and freeze at the face.
  if (mob._liteDetourH != null) {
    const mainSpot = trySpot(mainNx, mainNz);
    if (mainSpot) {
      mob._liteDetourH = null;
      liteMoveTo(mob, mainNx, mainNz, mainSpot, dt);
      return;
    }
    const h = mob._liteDetourH;
    const errD = normYaw(h - mob.yaw);
    mob.yaw += Math.max(-maxTurn, Math.min(maxTurn, errD));
    // No SPIN gate here: translation follows the detour heading while
    // the yaw catches up (gating on alignment re-creates the freeze —
    // turn-in-place against the detour every other tick).
    const lx = mob.pos.x + Math.sin(h) * stepLen, lz = mob.pos.z + Math.cos(h) * stepLen;
    const sp = trySpot(lx, lz);
    if (sp) {
      liteMoveTo(mob, lx, lz, sp, dt);
      return;
    }
    mob._liteDetourH = null; // detour ran out: fall through to fresh ladder
  }
  const spot = trySpot(mainNx, mainNz);
  if (spot) {
    liteMoveTo(mob, mainNx, mainNz, spot, dt);
    return;
  }
  // Level change ahead that the datum AABB rejected (1-deep tread lip:
  // footprint overlaps the next riser/tread column): a legal ground exists
  // at the front point inside the step window (dry ±2 for the cat, wet
  // capped ±1 afloat) — hop it in lite, no full-tick dependence.
  const fromCell = commitStanceCellY(mob);
  const up = effStepUp(mob);
  const down = mobFloatDrive(mob) ? wetDropOf(mob) : (mob.maxDrop ?? 1);
  // Probe the front point (footprint reach ahead): the rejection comes
  // from the riser the footprint already touches, whose column the
  // center has not entered yet (dy there reads 0 by construction).
  const fx = mainNx + (dx / dist) * (mob.hw + 0.05), fz = mainNz + (dz / dist) * (mob.hw + 0.05);
  const go = groundWindowAt(fx, fz, fromCell, up, stepWindowDepth(up, mob.maxDrop ?? 1));
  const hopDy = go == null ? 0 : go - fromCell;
  if (go != null && hopDy !== 0 && hopDy <= up + 1e-3 && hopDy >= -down - 1e-3 &&
      !isLiquid(getBlockIn(mob.dim, Math.floor(fx), go, Math.floor(fz)))) {
    const toX = Math.floor(fx) + 0.5, toZ = Math.floor(fz) + 0.5;
    const hopDist = Math.hypot(toX - mob.pos.x, toZ - mob.pos.z);
    mob._liteHop = {
      t: 0,
      dur: Math.max(0.15, Math.min(0.6, hopDist / Math.max(0.1, mob.speed))),
      fromX: mob.pos.x, fromY: mob.pos.y, fromZ: mob.pos.z,
      toX, toZ, toY: go,
      clearance: 0.3 + Math.abs(go - fromCell) * 0.4,
    };
    return;
  }
  // Blocked (wall, cliff edge, peer): sidestep ladder around the
  // CURRENT heading (not the target's — a detour that just ran out at
  // a wall corner must continue roughly the way it was sliding, e.g.
  // south-west off the face, not restart east/north and ping-pong) —
  // first legal spot (dry or wet, peer-free) becomes the persistent
  // detour heading (turned toward capped, then slid along).
  for (const off of LADDER_OFFS) {
    const h = mob.yaw + off;
    const lx = mob.pos.x + Math.sin(h) * stepLen, lz = mob.pos.z + Math.cos(h) * stepLen;
    // Probe with the candidate heading as yaw: the peer veto reads the
    // nose disc along mob.yaw — probing a sidestep with the nose still
    // pointed at the blocking peer rejects every lateral escape too.
    const prevYaw = mob.yaw;
    mob.yaw = h;
    const sp = trySpot(lx, lz);
    mob.yaw = prevYaw;
    if (!sp) continue;
    mob._liteDetourH = h;
    const errD = normYaw(h - mob.yaw);
    mob.yaw = normYaw(mob.yaw + Math.max(-maxTurn, Math.min(maxTurn, errD)));
    liteMoveTo(mob, lx, lz, sp, dt);
    return;
  }
  // Nothing legal around: re-pick now (next tick walks the new target;
  // this tick turns toward it — never a parked freeze).
  mob.target = strideTarget(mob, null, rand);
  if (mob.target) {
    const nErr = normYaw(Math.atan2(mob.target.x - mob.pos.x, mob.target.z - mob.pos.z) - mob.yaw);
    mob.yaw += Math.max(-maxTurn, Math.min(maxTurn, nErr));
  }
  applyLegPose(mob);
}

export function tickFarmMobs(dt, dimName, playerPos = null) {
  _liteTickId++;
  activeDim = dimName;
  sepBuf.length = 0;
  const flyers = [], drifters = [], promotedList = [];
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
    const dx = playerPos ? mob.pos.x - playerPos.x : 0;
    const dz = playerPos ? mob.pos.z - playerPos.z : 0;
    const dist = Math.hypot(dx, dz);
    const tier = playerPos ? lodTierFor(mob, dx, dz) : 0;
    // Engaged owners promote to the full tick at any distance
    // (liteBlockedState) — but only within budget (see abortEngagedState):
    // a promoted mob far from the player for over PROMOTED_TTL_S loses
    // its engaged state and falls back to lite walking. Liquid-regime
    // mobs are exempt (mid-crossing, self-resolving in seconds).
    let promoted = tier === 1 && liteBlockedState(mob);
    if (promoted) {
      mob._promotedAge = (mob._promotedAge ?? 0) + dt;
      if (!mob.liquid && mob._promotedAge > PROMOTED_TTL_S && dist > PROMOTED_MIN_DIST) {
        abortEngagedState(mob);
        promoted = liteBlockedState(mob);
        if (!promoted) mob._promotedAge = 0;
      }
    } else {
      mob._promotedAge = 0;
    }
    if (tier === 0 || promoted) {
      mob._peerIdx = sepBuf.length;
      sepBuf.push(mob);
      if (promoted && !mob.liquid) promotedList.push({ mob, dist });
    } else {
      drifters.push(mob);
    }
  }
  // Promoted cap: nearest PROMOTED_CAP non-liquid promoted mobs keep
  // the full tick; farther excess demote (abort → lite) this same tick.
  if (promotedList.length > PROMOTED_CAP) {
    promotedList.sort((a, b) => a.dist - b.dist);
    const demoted = new Set();
    for (let i = PROMOTED_CAP; i < promotedList.length; i++) {
      const m = promotedList[i].mob;
      abortEngagedState(m);
      if (!liteBlockedState(m)) demoted.add(m);
    }
    if (demoted.size) {
      for (let i = sepBuf.length - 1; i >= 0; i--) {
        if (demoted.has(sepBuf[i])) { drifters.push(sepBuf[i]); sepBuf.splice(i, 1); }
      }
    }
  }
  // Three-phase tick for the near set: group plan off live positions
  // (most-blocked first), per-mob ticks consuming one-tick plans, then the
  // hard separation backstop. One spatial hash per tick (cell 3 m) feeds
  // every O(N^2) peer scan — same neighbor sets as a full scan, only
  // faster (see grid.js). The grid covers near+lite+flyers alike (lite
  // destination vetoes and near forecasts both read live positions).
  const gridMobs = [...sepBuf, ...drifters, ...flyers];
  const grid = buildMobGrid(gridMobs, 3);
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
  // Lite mobs tick at 20 Hz in rotating thirds (dt×3 aggregated): the
  // lite kinematics are dt-proportional (datum steps, buoyancy, hops),
  // and at ≥18 blocks a 3-frame cadence is invisible. Skipped entirely
  // at cheat speeds (dt > 1/30) where a tripled step would tunnel.
  _farmFrame++;
  const stagger = dt <= 1 / 30;
  for (let i = 0; i < drifters.length; i++) {
    if (stagger && (i + _farmFrame) % 3 !== 0) continue;
    driftTick(drifters[i], stagger ? dt * 3 : dt, drifters[i].rand ?? Math.random, gridMobs, grid);
  }
  // No instance sync here: main.js syncs after the hold pose / hull pin
  // (see syncLegInstances) so late movers never render one frame stale.
}

let _farmFrame = 0;

export { setFarmSeed };
