// Generic particle/flash effects: burst point clouds plus expanding flash
// spheres, integrated and auto-disposed by tickFx. TNT countdown and
// explosion is the first specialization; future effects reuse these spawners.
import * as THREE from "three";
import { debrisIsUnlit, DEBRIS_TINT } from "../core/blocks.js";
import { isSolid } from "../core/store.js";
import { planDebris, takeDebrisBudget, takeCarveBudget, HAND_TICK_MAX, stridePick } from "./debris.js";

let sceneRef = null;
const bursts = [];
const flashes = [];

// Attack time of the burst envelope: a fresh particle cloud ramps to full
// opacity over this long instead of appearing in one frame. Kept short so
// explosions still read as instant while a steady smoke cadence stops
// flickering.
const FX_ATTACK = 0.25;

export function initFx(scene) {
  sceneRef = scene;
}

// Base velocity inheritance (three-free, pure): added to every spawned
// particle velocity so a cloud born on a moving body drifts with it instead
// of hanging in world space. Null/undefined reads as zero (shipped behavior).
export function applyBaseVel(vx, vy, vz, baseVel) {
  const bx = baseVel?.[0] ?? 0, by = baseVel?.[1] ?? 0, bz = baseVel?.[2] ?? 0;
  return [vx + bx, vy + by, vz + bz];
}

// The cone basis for a launch axis: the axis itself and two vectors
// spanning the plane around it. One rule for every spray in the game — the
// particle clouds and the rocket's shock ring pick the same frame, so a
// ring's sparks leave along the surface the ring lies in.
const CONE_BASIS_EPS = 0.9;
export function coneBasis(dir) {
  const len = Math.hypot(dir[0], dir[1], dir[2]);
  const axis = len * len < 1e-9 ? [0, 1, 0] : [dir[0] / len, dir[1] / len, dir[2] / len];
  const ref = Math.abs(axis[1]) < CONE_BASIS_EPS ? [0, 1, 0] : [1, 0, 0];
  const raw = cross(ref, axis);
  const rl = Math.hypot(raw[0], raw[1], raw[2]) || 1;
  const right = [raw[0] / rl, raw[1] / rl, raw[2] / rl];
  return { axis, right, upAxis: cross(axis, right) };
}

function cross(a, b) {
  return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
}

export function spawnBurst(o) {
  if (!sceneRef) return;
  const {
    x, y, z, count, life = 0.8, size = 0.18, gravity = 22, additive = true,
    color = [1, 0.6, 0.15], variance = [0, 0.4, 0.2],
    speedMin = 4, speedMax = 12, up = 3,
    // Fill ball: initial positions spread uniformly through this radius
    // (0 = all at the center, as before). Same particles, same per-frame
    // cost — only the spawn layout changes.
    fillRadius = 0,
    // Palette: [[r,g,b], ...] picked uniformly per particle (plus a small
    // jitter), replacing color/variance when set.
    palette = null,
    // Foreground: skip depth testing and draw above everything (below the
    // block highlight), for bursts that must read through terrain.
    foreground = false,
    // Compositing band: the caller's own ladder (see src/render/orders.js).
    // Unset keeps the default (foreground draws on the top band).
    renderOrder = undefined,
    // Fog-free read at any range (normal TNT blasts: a fogged flash turns
    // to the fog colour, pure black against the space sky).
    fogOff = false,
    // Optional normalized launch axis. spread is the cone half-angle in radians.
    direction = null, spread = 0.35,
    // Base velocity inheritance: added to every particle so the cloud
    // drifts with its moving emitter (see applyBaseVel).
    baseVel = null,
  } = o;
  // Pooled Points reuse: a dead burst's geometry/material/Points come back
  // here instead of disposing every cloud (reaction drips fire on every arm
  // and settle). Match on capacity plus the material signature — visuals
  // identical, only the allocation disappears. Bounded, scene-agnostic
  // (re-added to the live scene on spawn).
  const sig = size + "|" + (additive ? 1 : 0) + "|" + (foreground ? 1 : 0) + "|" + (fogOff ? 1 : 0);
  const pooled = takePooledBurst(count, sig);
  const positions = pooled ? pooled.positions : new Float32Array(count * 3);
  const colors = pooled ? pooled.colors : new Float32Array(count * 3);
  const vel = pooled ? pooled.vel : new Float32Array(count * 3);
  let axis = null, right = null, upAxis = null, cosSpread = Math.cos(spread);
  if (direction) {
    const b = coneBasis(direction);
    axis = new THREE.Vector3(b.axis[0], b.axis[1], b.axis[2]);
    right = new THREE.Vector3(b.right[0], b.right[1], b.right[2]);
    upAxis = new THREE.Vector3(b.upAxis[0], b.upAxis[1], b.upAxis[2]);
  }
  for (let i = 0; i < count; i++) {
    let px = x, py = y, pz = z;
    if (fillRadius > 0) {
      const rr = fillRadius * Math.cbrt(Math.random());
      const th = Math.random() * Math.PI * 2;
      const ph = Math.acos(2 * Math.random() - 1);
      px += rr * Math.sin(ph) * Math.cos(th);
      py += rr * Math.cos(ph);
      pz += rr * Math.sin(ph) * Math.sin(th);
    }
    positions[i * 3] = px; positions[i * 3 + 1] = py; positions[i * 3 + 2] = pz;
    if (axis) {
      const s = speedMin + Math.random() * (speedMax - speedMin);
      const th = Math.random() * Math.PI * 2;
      const cosPh = 1 - Math.random() * (1 - cosSpread);
      const sinPh = Math.sqrt(1 - cosPh * cosPh);
      const sideX = right.x * Math.cos(th) + upAxis.x * Math.sin(th);
      const sideY = right.y * Math.cos(th) + upAxis.y * Math.sin(th);
      const sideZ = right.z * Math.cos(th) + upAxis.z * Math.sin(th);
      const [ivx, ivy, ivz] = applyBaseVel(
        (axis.x * cosPh + sideX * sinPh) * s,
        (axis.y * cosPh + sideY * sinPh) * s + up,
        (axis.z * cosPh + sideZ * sinPh) * s,
        baseVel,
      );
      vel[i * 3] = ivx;
      vel[i * 3 + 1] = ivy;
      vel[i * 3 + 2] = ivz;
    } else {
      const th = Math.random() * Math.PI * 2;
      const ph = Math.acos(2 * Math.random() - 1);
      const s = speedMin + Math.random() * (speedMax - speedMin);
      const [ivx, ivy, ivz] = applyBaseVel(
        s * Math.sin(ph) * Math.cos(th),
        s * Math.cos(ph) + up,
        s * Math.sin(ph) * Math.sin(th),
        baseVel,
      );
      vel[i * 3] = ivx;
      vel[i * 3 + 1] = ivy;
      vel[i * 3 + 2] = ivz;
    }
    if (palette) {
      const pc = palette[(Math.random() * palette.length) | 0];
      for (let j = 0; j < 3; j++)
        colors[i * 3 + j] = Math.min(1, Math.max(0, pc[j] + (Math.random() - 0.5) * 0.08));
    } else {
      for (let j = 0; j < 3; j++)
        colors[i * 3 + j] = Math.min(1, Math.max(0, color[j] + Math.random() * variance[j]));
    }
  }
  let geo, mat, pts;
  if (pooled) {
    ({ geo, mat, pts } = pooled);
    geo.setDrawRange(0, count);
    geo.attributes.position.needsUpdate = true;
    geo.attributes.color.needsUpdate = true;
  } else {
    geo = new THREE.BufferGeometry();
    geo.setAttribute("position", new THREE.BufferAttribute(positions, 3));
    geo.setAttribute("color", new THREE.BufferAttribute(colors, 3));
    mat = new THREE.PointsMaterial({
      size, vertexColors: true, transparent: true, depthWrite: false,
      depthTest: !foreground, fog: !fogOff,
      blending: additive ? THREE.AdditiveBlending : THREE.NormalBlending,
    });
    pts = new THREE.Points(geo, mat);
    pts.frustumCulled = false;
    if (renderOrder !== undefined) pts.renderOrder = renderOrder;
    else if (foreground) pts.renderOrder = 998;
  }
  sceneRef.add(pts);
  bursts.push({ pts, vel, life, max: life, gravity, poolSig: sig, poolCap: positions.length / 3, n: count, phase: bursts.length & 1, acc: 0 });
}

// Dead-burst freelist for spawnBurst (see above): bounded, scene-agnostic,
// reused only on matching capacity + material signature.
const BURST_POOL_MAX = 24;
const burstPool = [];
function takePooledBurst(count, sig) {
  let best = -1;
  for (let i = 0; i < burstPool.length; i++) {
    const e = burstPool[i];
    if (e.sig !== sig || e.cap < count) continue;
    if (best < 0 || e.cap < burstPool[best].cap) best = i;
  }
  if (best < 0) return null;
  const [e] = burstPool.splice(best, 1);
  return {
    positions: e.geo.attributes.position.array,
    colors: e.geo.attributes.color.array,
    vel: e.vel,
    geo: e.geo, mat: e.mat, pts: e.pts,
  };
}
function returnBurstToPool(b) {
  if (b.batch) return false;
  if (burstPool.length >= BURST_POOL_MAX) return false;
  burstPool.push({
    geo: b.pts.geometry, mat: b.pts.material, pts: b.pts, vel: b.vel,
    cap: b.poolCap, sig: b.poolSig,
  });
  return true;
}

// Dead-batch freelist for spawnBurstBatch (same rule): bounded, reused only
// on matching capacity + material signature. Batch clouds run big (up to
// BURST_BATCH_MAX) so they keep their own pool instead of mixing with the
// small single-center bursts above.
const BURST_BATCH_POOL_MAX = 24;
const batchPool = [];
function takePooledBatch(count, sig) {
  let best = -1;
  for (let i = 0; i < batchPool.length; i++) {
    const e = batchPool[i];
    if (e.sig !== sig || e.cap < count) continue;
    if (best < 0 || e.cap < batchPool[best].cap) best = i;
  }
  if (best < 0) return null;
  const [e] = batchPool.splice(best, 1);
  return {
    positions: e.geo.attributes.position.array,
    colors: e.geo.attributes.color.array,
    vel: e.vel,
    geo: e.geo, mat: e.mat, pts: e.pts,
  };
}
function returnBatchToPool(b) {
  if (!b.batch) return false;
  if (batchPool.length >= BURST_BATCH_POOL_MAX) return false;
  batchPool.push({
    geo: b.pts.geometry, mat: b.pts.material, pts: b.pts, vel: b.vel,
    cap: b.poolCap, sig: b.poolSig,
  });
  return true;
}

// Batched burst: one Points cloud shared by many simultaneous blast centers
// (TNT chains), so a mass detonation stays one draw call and one integration
// loop instead of one cloud per block. `centers` is [[x,y,z], ...]; each
// center gets `count` particles, the whole cloud hard-capped so a sustained
// cascade's live particle count stays bounded.
//
// `directions` optionally gives each center its own launch axis (parallel
// array, one [x,y,z] per center) so a batch can spray along many surfaces at
// once — the carve FX aims every face's spray along its own normal. Without
// it the cloud stays isotropic, exactly as before. `spread` is the cone
// half-angle in radians when directions are given.
//
// `fillRadius` spreads each center's particles through a ball of that
// radius instead of leaving them on the center: a batch of blobs reads as a
// continuous volume, where a batch of points reads as separate specks.
const BURST_BATCH_MAX = 8000;
export function spawnBurstBatch(o) {
  if (!sceneRef) return;
  const {
    centers, count = 64, life = 0.8, size = 0.18, gravity = 22, additive = true,
    color = [1, 0.6, 0.15], variance = [0, 0.4, 0.2],
    speedMin = 4, speedMax = 12, up = 3, foreground = false, fogOff = false,
    directions = null, spread = 0.45,
    // Base velocity inheritance, as in spawnBurst.
    baseVel = null,
    // Spawn ball: the particles start spread through this radius instead of
    // on the center (same as the single burst's fill ball).
    fillRadius = 0,
    // Palette: [[r,g,b], ...] picked uniformly per particle, replacing
    // color/variance when set.
    palette = null,
    // Compositing band: the caller's own ladder (see src/render/orders.js).
    // Unset keeps the default (foreground draws on the top band).
    renderOrder = undefined,
  } = o;
  const n = Math.min(centers.length * count, BURST_BATCH_MAX);
  if (n <= 0) return;
  const sig = size + "|" + (additive ? 1 : 0) + "|" + (foreground ? 1 : 0) + "|" + (fogOff ? 1 : 0);
  const pooled = takePooledBatch(n, sig);
  const positions = pooled ? pooled.positions : new Float32Array(n * 3);
  const colors = pooled ? pooled.colors : new Float32Array(n * 3);
  const vel = pooled ? pooled.vel : new Float32Array(n * 3);
  // Per-center cone basis, built once so the inner loop never re-derives it.
  let axes = null;
  if (directions && directions.length) {
    axes = directions.map((d) => {
      const b = coneBasis(d);
      return {
        axis: new THREE.Vector3(b.axis[0], b.axis[1], b.axis[2]),
        right: new THREE.Vector3(b.right[0], b.right[1], b.right[2]),
        upAxis: new THREE.Vector3(b.upAxis[0], b.upAxis[1], b.upAxis[2]),
      };
    });
  }
  const cosSpread = Math.cos(spread);
  for (let i = 0; i < n; i++) {
    const ci = i % centers.length;
    const c = centers[ci];
    positions[i * 3] = c[0]; positions[i * 3 + 1] = c[1]; positions[i * 3 + 2] = c[2];
    if (fillRadius > 0) {
      const rr = fillRadius * Math.cbrt(Math.random());
      const th = Math.random() * Math.PI * 2;
      const ph = Math.acos(2 * Math.random() - 1);
      positions[i * 3] += rr * Math.sin(ph) * Math.cos(th);
      positions[i * 3 + 1] += rr * Math.cos(ph);
      positions[i * 3 + 2] += rr * Math.sin(ph) * Math.sin(th);
    }
    if (axes) {
      // Cone around the center's own axis: surface FX spray along each
      // face's normal instead of spraying everywhere.
      const { axis, right, upAxis } = axes[ci % axes.length];
      const s = speedMin + Math.random() * (speedMax - speedMin);
      const th = Math.random() * Math.PI * 2;
      const cosPh = 1 - Math.random() * (1 - cosSpread);
      const sinPh = Math.sqrt(1 - cosPh * cosPh);
      const sideX = right.x * Math.cos(th) + upAxis.x * Math.sin(th);
      const sideY = right.y * Math.cos(th) + upAxis.y * Math.sin(th);
      const sideZ = right.z * Math.cos(th) + upAxis.z * Math.sin(th);
      const [ivx, ivy, ivz] = applyBaseVel(
        (axis.x * cosPh + sideX * sinPh) * s,
        (axis.y * cosPh + sideY * sinPh) * s + up,
        (axis.z * cosPh + sideZ * sinPh) * s,
        baseVel,
      );
      vel[i * 3] = ivx;
      vel[i * 3 + 1] = ivy;
      vel[i * 3 + 2] = ivz;
    } else {
      const th = Math.random() * Math.PI * 2;
      const ph = Math.acos(2 * Math.random() - 1);
      const s = speedMin + Math.random() * (speedMax - speedMin);
      const [ivx, ivy, ivz] = applyBaseVel(
        s * Math.sin(ph) * Math.cos(th),
        s * Math.cos(ph) + up,
        s * Math.sin(ph) * Math.sin(th),
        baseVel,
      );
      vel[i * 3] = ivx;
      vel[i * 3 + 1] = ivy;
      vel[i * 3 + 2] = ivz;
    }
    if (palette) {
      const pc = palette[(Math.random() * palette.length) | 0];
      for (let j = 0; j < 3; j++)
        colors[i * 3 + j] = Math.min(1, Math.max(0, pc[j] + (Math.random() - 0.5) * 0.08));
    } else {
      for (let j = 0; j < 3; j++)
        colors[i * 3 + j] = Math.min(1, Math.max(0, color[j] + Math.random() * variance[j]));
    }
  }
  const geo = pooled ? pooled.geo : new THREE.BufferGeometry();
  if (pooled) {
    geo.setDrawRange(0, n);
    geo.attributes.position.needsUpdate = true;
    geo.attributes.color.needsUpdate = true;
  } else {
    geo.setAttribute("position", new THREE.BufferAttribute(positions, 3));
    geo.setAttribute("color", new THREE.BufferAttribute(colors, 3));
  }
  const mat = pooled ? pooled.mat : new THREE.PointsMaterial({
    size, vertexColors: true, transparent: true, depthWrite: false,
    depthTest: !foreground, fog: !fogOff,
    blending: additive ? THREE.AdditiveBlending : THREE.NormalBlending,
  });
  const pts = pooled ? pooled.pts : new THREE.Points(geo, mat);
  pts.frustumCulled = false;
  if (!pooled) {
    if (renderOrder !== undefined) pts.renderOrder = renderOrder;
    else if (foreground) pts.renderOrder = 998;
  }
  sceneRef.add(pts);
  bursts.push({ pts, vel, life, max: life, gravity, batch: true, poolSig: sig, poolCap: geo.attributes.position.array.length / 3, n, phase: bursts.length & 1, acc: 0 });
}

// Persistent band-wipe shell (master's ultraShell recipe): one Points cloud
// with fixed per-particle directions, repositioned in place from the current
// front radius — a single draw call, zero per-frame allocation, however big
// the band gets. Respawn a small fraction per update so the wall shimmers
// instead of flickering.
const BAND_SHELL_N = 8000;
let bandShell = null; // { pts, dir, off, n }
export function initBandShell() {
  if (!sceneRef) return;
  if (!bandShell) {
    const geo = new THREE.BufferGeometry();
    const pos = new Float32Array(BAND_SHELL_N * 3);
    const col = new Float32Array(BAND_SHELL_N * 3);
    const dir = new Float32Array(BAND_SHELL_N * 3);
    const off = new Float32Array(BAND_SHELL_N);
    for (let i = 0; i < BAND_SHELL_N; i++) {
      seedBandDir(dir, off, i);
      const r = Math.random();
      let c;
      if (r < 0.55) c = [1, 0.42 + Math.random() * 0.16, 0.05]; // embers
      else if (r < 0.8) c = [1, 0.7 + Math.random() * 0.2, 0.12]; // hot sparks
      else { const g = 0.22 + Math.random() * 0.16; c = [g + 0.12, g * 0.9, g * 0.7]; } // smoke
      col[i * 3] = c[0]; col[i * 3 + 1] = c[1]; col[i * 3 + 2] = c[2];
    }
    geo.setAttribute("position", new THREE.BufferAttribute(pos, 3));
    geo.setAttribute("color", new THREE.BufferAttribute(col, 3));
    const mat = new THREE.PointsMaterial({
      size: 3, sizeAttenuation: false, vertexColors: true,
      transparent: true, opacity: 1, depthWrite: false, depthTest: true,
      blending: THREE.AdditiveBlending,
    });
    const pts = new THREE.Points(geo, mat);
    pts.frustumCulled = false;
    pts.renderOrder = 997;
    pts.visible = false;
    sceneRef.add(pts);
    bandShell = { pts, dir, off, n: BAND_SHELL_N };
  }
  bandShell.pts.visible = true;
}
function seedBandDir(dir, off, i) {
  const u = Math.random() * 2 - 1, a = Math.random() * Math.PI * 2;
  const s = Math.sqrt(Math.max(0, 1 - u * u));
  dir[i * 3] = s * Math.cos(a);
  dir[i * 3 + 1] = u;
  dir[i * 3 + 2] = s * Math.sin(a);
  off[i] = -Math.random() * 15;
}
export function updateBandShell(cx, cy, cz, front, yLo, yHi) {
  if (!bandShell) return;
  const { pts, dir, off, n } = bandShell;
  const arr = pts.geometry.attributes.position.array;
  for (let i = 0; i < n; i++) {
    if (Math.random() < 0.04) seedBandDir(dir, off, i);
    const r = Math.max(0, front + off[i]);
    let py = cy + dir[i * 3 + 1] * r;
    if (py < yLo) py = yLo;
    else if (yHi !== null && yHi !== undefined && py > yHi) py = yHi;
    arr[i * 3] = cx + dir[i * 3] * r;
    arr[i * 3 + 1] = py;
    arr[i * 3 + 2] = cz + dir[i * 3 + 2] * r;
  }
  pts.geometry.attributes.position.needsUpdate = true;
  pts.visible = true;
}
export function hideBandShell() {
  if (bandShell) bandShell.pts.visible = false;
}

// Shared unit-sphere geometry for flashes: one allocation reused by every
// fireball (scale carries the radius), so megas never pay geometry churn.
// Exported for the mega countdown telegraph shell (same recipe).
let flashGeo = null;
export function sharedFlashGeo() {
  if (!flashGeo) flashGeo = new THREE.SphereGeometry(1, 20, 14);
  return flashGeo;
}
let batchFireballGeo = null;
function sharedBatchFireballGeo() {
  if (!batchFireballGeo) batchFireballGeo = new THREE.SphereGeometry(1, 12, 8);
  return batchFireballGeo;
}

// Dense GPU particle pools: preallocated once, zero per-blast allocation,
// zero per-frame CPU integration. Each particle stores base position,
// velocity, color, and (birth, life, gravity, size); the vertex shader
// integrates motion from the uTime uniform, so a 50k blast costs one
// uniform update per frame plus a single attribute upload at spawn.
const DENSE_VERT = `
attribute vec3 aVel;
attribute vec3 aCol;
attribute vec4 aPrm; // birth, life, gravity, size
uniform float uTime;
varying vec3 vCol;
varying float vFade;
void main() {
  float age = uTime - aPrm.x;
  float life = max(0.001, aPrm.y);
  float t = clamp(age / life, 0.0, 1.0);
  float g = aPrm.z;
  vec3 p = position + aVel * max(age, 0.0);
  p.y -= 0.5 * g * age * age;
  vCol = aCol;
  vFade = (age < 0.0 || age > life) ? 0.0 : (1.0 - t);
  vec4 mv = modelViewMatrix * vec4(p, 1.0);
  gl_Position = projectionMatrix * mv;
  float sz = aPrm.w * vFade;
  gl_PointSize = sz * (240.0 / max(1.0, -mv.z));
}
`;
const DENSE_FRAG = `
varying vec3 vCol;
varying float vFade;
void main() {
  if (vFade <= 0.003) discard;
  vec2 uv = gl_PointCoord - 0.5;
  float d = length(uv);
  if (d > 0.5) discard;
  float a = smoothstep(0.5, 0.08, d) * vFade;
  gl_FragColor = vec4(vCol, a);
}
`;
function makeDensePool(n, additive, depthTest = false) {
  const geo = new THREE.BufferGeometry();
  const pos = new Float32Array(n * 3);
  const velA = new Float32Array(n * 3);
  const colA = new Float32Array(n * 3);
  const prmA = new Float32Array(n * 4);
  for (let i = 0; i < n; i++) prmA[i * 4] = -1e9; // dead until seeded
  geo.setAttribute("position", new THREE.BufferAttribute(pos, 3));
  geo.setAttribute("aVel", new THREE.BufferAttribute(velA, 3));
  geo.setAttribute("aCol", new THREE.BufferAttribute(colA, 3));
  geo.setAttribute("aPrm", new THREE.BufferAttribute(prmA, 4));
  const mat = new THREE.ShaderMaterial({
    vertexShader: DENSE_VERT, fragmentShader: DENSE_FRAG,
    uniforms: { uTime: { value: 0 } },
    transparent: true, depthWrite: false, depthTest,
    blending: additive ? THREE.AdditiveBlending : THREE.NormalBlending,
  });
  const pts = new THREE.Points(geo, mat);
  pts.frustumCulled = false;
  pts.renderOrder = additive ? 996 : 995;
  pts.visible = false;
  return { pts, n, cursor: 0, time: 0, maxLife: 0, dStart: -1, dLen: 0, dFull: false };
}
const denseFire = makeDensePool(49152, true, false);
const denseEmber = makeDensePool(12288, true, false);
const denseSmoke = makeDensePool(16384, false, false);
// Occluded twins: same engine, depth-tested so blasts hide behind terrain.
// Blast layers go here; only around-the-lens furnace bursts keep the
// foreground (depth-ignoring) pools above.
const denseFireOcc = makeDensePool(49152, true, true);
const denseEmberOcc = makeDensePool(12288, true, true);
const denseSmokeOcc = makeDensePool(16384, false, true);
const DENSE_POOLS = [denseFire, denseEmber, denseSmoke, denseFireOcc, denseEmberOcc, denseSmokeOcc];
// Precomputed sample tables: unit sphere directions + radius factors with
// ball (cbrt) and disc (sqrt) distributions, shuffled so sequential reads
// stay uniform. Seeding becomes indexed lookups instead of acos/cbrt/sin/cos
// per particle — the dominant single-frame JS cost of a mass blast.
const SAMPLE_N = 4096;
const UNIT = new Float32Array(SAMPLE_N * 3);
const RADB = new Float32Array(SAMPLE_N); // cbrt: uniform ball fill
const RADD = new Float32Array(SAMPLE_N); // sqrt: uniform disc fill
for (let i = 0; i < SAMPLE_N; i++) {
  const u = Math.random() * 2 - 1, a = Math.random() * Math.PI * 2;
  const s = Math.sqrt(Math.max(0, 1 - u * u));
  UNIT[i * 3] = s * Math.cos(a);
  UNIT[i * 3 + 1] = u;
  UNIT[i * 3 + 2] = s * Math.sin(a);
  RADB[i] = Math.cbrt((i + 0.5) / SAMPLE_N);
  RADD[i] = Math.sqrt((i + 0.5) / SAMPLE_N);
}
for (let i = SAMPLE_N - 1; i > 0; i--) {
  const j = (Math.random() * (i + 1)) | 0;
  let t = RADB[i]; RADB[i] = RADB[j]; RADB[j] = t;
  t = RADD[i]; RADD[i] = RADD[j]; RADD[j] = t;
}
let densePoolsLive = false;
function densePoolFor(role, occ = true) {
  if (occ) return role === "smoke" ? denseSmokeOcc : role === "ember" ? denseEmberOcc : denseFireOcc;
  return role === "smoke" ? denseSmoke : role === "ember" ? denseEmber : denseFire;
}
function ensureDenseInScene() {
  if (!sceneRef || densePoolsLive) return;
  for (const p of DENSE_POOLS) {
    sceneRef.add(p.pts);
    p.pts.visible = true;
  }
  densePoolsLive = true;
}
// Count scales with crater volume so big pools get denser, capped by pool.
export function denseCount(R, density, min, max) {
  return Math.max(min, Math.min(max, Math.round(density * R * R * R)));
}
// shapes: ball (uniform volume), shell (surface), column, ring (flat),
// rain (disc above, falling), inward (surface rushing to center).
function allocateDenseLobes(lobes, count) {
  if (!lobes?.length) return null;
  let totalWeight = 0;
  for (const lobe of lobes) totalWeight += lobe.r * lobe.r * lobe.r;
  if (!(totalWeight > 0)) return null;
  const allocation = [];
  let assigned = 0;
  let carry = 0;
  for (let i = 0; i < lobes.length; i++) {
    const exact = count * lobes[i].r ** 3 / totalWeight + carry;
    const whole = Math.floor(exact);
    allocation.push({ index: i, count: whole });
    assigned += whole;
    carry = exact - whole;
  }
  if (assigned < count) allocation[allocation.length - 1].count += count - assigned;
  return allocation;
}
export function spawnDense(o) {
  if (!sceneRef) return 0;
  ensureDenseInScene();
  const {
    x, y, z, R, role = "fire", count = 4000, life = 1.5,
    palette = null, color = [1, 0.6, 0.15], variance = [0, 0.4, 0.2],
    speedMin = 2, speedMax = 10, up = 4, gravity = 22, size = 26,
    shape = "ball", delay = 0, birthJitter = 0.15, defer = false, vSpread = 1, lobes = null,
    // Occluded pools (depth-tested, hidden behind terrain) are the default:
    // blast layers disappear behind rock. Around-the-lens furnace bursts
    // pass occlude:false to keep burning whatever is nearby.
    occlude = true,
  } = o;
  const pool = densePoolFor(role, occlude);
  const n = Math.min(count, pool.n);
  const posA = pool.pts.geometry.attributes.position.array;
  const velA = pool.pts.geometry.attributes.aVel.array;
  const colA = pool.pts.geometry.attributes.aCol.array;
  const prmA = pool.pts.geometry.attributes.aPrm.array;
  const t0 = pool.time + delay;
  const start = pool.cursor;
  const allocation = allocateDenseLobes(lobes, n);
  let written = 0;
  const seed = (lobe, countForLobe) => {
    const ox = lobe?.x ?? x, oy = lobe?.y ?? y, oz = lobe?.z ?? z;
    const sampleR = lobe?.r ?? R;
    for (let k = 0; k < countForLobe; k++, written++) {
      const i = (start + written) % pool.n;
      let px = ox, py = oy, pz = oz, vx, vy, vz;
      if (shape === "shell" || shape === "inward") {
        const si = (Math.random() * SAMPLE_N) | 0;
        const dx = UNIT[si * 3], dy = UNIT[si * 3 + 1], dz = UNIT[si * 3 + 2];
        const rr = sampleR * (0.92 + Math.random() * 0.08);
        px += rr * dx;
        py += rr * dy;
        pz += rr * dz;
        const s = speedMin + Math.random() * (speedMax - speedMin);
        const inv = shape === "inward" ? -1 : 1;
        vx = inv * s * dx;
        vy = inv * s * dy + up;
        vz = inv * s * dz;
      } else if (shape === "column") {
        const a = Math.random() * Math.PI * 2;
        const ca = Math.cos(a), sa = Math.sin(a);
        const rr = sampleR * 0.42 * RADD[(Math.random() * SAMPLE_N) | 0];
        const h = (Math.random() - 0.3) * sampleR * 1.6;
        px += ca * rr; py += h; pz += sa * rr;
        const sw = 6 + Math.random() * 10;
        vx = -sa * sw + (Math.random() - 0.5) * 3;
        vy = 14 + Math.random() * 22;
        vz = ca * sw + (Math.random() - 0.5) * 3;
      } else if (shape === "ring") {
        const a = Math.random() * Math.PI * 2;
        const ca = Math.cos(a), sa = Math.sin(a);
        const rr = sampleR * (0.85 + Math.random() * 0.3);
        px += ca * rr; py += (Math.random() - 0.5) * 3 * vSpread; pz += sa * rr;
        const s = speedMin + Math.random() * (speedMax - speedMin);
        vx = ca * s; vy = up * (Math.random() - 0.3) * vSpread; vz = sa * s;
      } else if (shape === "rain") {
        const a = Math.random() * Math.PI * 2;
        const ca = Math.cos(a), sa = Math.sin(a);
        const rr = sampleR * RADD[(Math.random() * SAMPLE_N) | 0];
        px += ca * rr; py += sampleR * (0.4 + Math.random() * 0.9); pz += sa * rr;
        vx = (Math.random() - 0.5) * 3;
        vy = -(4 + Math.random() * 10);
        vz = (Math.random() - 0.5) * 3;
      } else { // ball: uniform volume fill, outward drift (table lookups)
        const pi = (Math.random() * SAMPLE_N) | 0;
        const rr = sampleR * RADB[pi];
        px += rr * UNIT[pi * 3];
        py += rr * UNIT[pi * 3 + 1] * 0.9;
        pz += rr * UNIT[pi * 3 + 2];
        const vi = (Math.random() * SAMPLE_N) | 0;
        const s = speedMin + Math.random() * (speedMax - speedMin);
        vx = s * UNIT[vi * 3];
        vy = s * UNIT[vi * 3 + 1] + up;
        vz = s * UNIT[vi * 3 + 2];
      }
      posA[i * 3] = px; posA[i * 3 + 1] = py; posA[i * 3 + 2] = pz;
      velA[i * 3] = vx; velA[i * 3 + 1] = vy; velA[i * 3 + 2] = vz;
      if (palette) {
        const pc = palette[(Math.random() * palette.length) | 0];
        for (let j = 0; j < 3; j++)
          colA[i * 3 + j] = Math.min(1, Math.max(0, pc[j] + (Math.random() - 0.5) * 0.08));
      } else {
        for (let j = 0; j < 3; j++)
          colA[i * 3 + j] = Math.min(1, Math.max(0, color[j] + Math.random() * variance[j]));
      }
      prmA[i * 4] = t0 + Math.random() * birthJitter;
      prmA[i * 4 + 1] = life * (0.7 + Math.random() * 0.6);
      prmA[i * 4 + 2] = gravity;
      prmA[i * 4 + 3] = size * (0.7 + Math.random() * 0.6);
    }
  };
  if (allocation) {
    for (const part of allocation) if (part.count) seed(lobes[part.index], part.count);
  } else {
    seed(null, n);
  }
  pool.cursor = (start + n) % pool.n;
  // Dirty-range tracking: batched uploads flush once per pooled blast
  // (flushDense) and only re-upload the written slice, not whole buffers.
  if (pool.dStart < 0) { pool.dStart = start; pool.dLen = n; }
  else pool.dLen += n;
  if (start + n > pool.n) pool.dFull = true;
  pool.maxLife = Math.max(pool.maxLife, t0 + life + birthJitter - pool.time + 0.1);
  pool.pts.visible = true;
  if (!defer) flushDense();
  return n;
}
// Upload-once barrier for a pooled blast: every layer above wrote with
// defer:true, so one partial upload per pool covers the whole blast.
export function flushDense() {
  for (const pool of DENSE_POOLS) {
    if (pool.dStart < 0) continue;
    const attrs = pool.pts.geometry.attributes;
    const full = pool.dFull || pool.dLen >= pool.n;
    const list = [
      [attrs.position, pool.dStart * 3, pool.dLen * 3],
      [attrs.aVel, pool.dStart * 3, pool.dLen * 3],
      [attrs.aCol, pool.dStart * 3, pool.dLen * 3],
      [attrs.aPrm, pool.dStart * 4, pool.dLen * 4],
    ];
    for (const [at, s, c] of list) {
      if (!full) {
        try {
          if (typeof at.addUpdateRange === "function") at.addUpdateRange(s, c);
          else if (at.updateRange) { at.updateRange.offset = s; at.updateRange.count = c; }
        } catch { /* fall through to full upload */ }
      }
      at.needsUpdate = true;
    }
    pool.dStart = -1; pool.dLen = 0; pool.dFull = false;
  }
}
// Instanced voxel debris: a small pool of bursts, cheap at 384 boxes each.
// One burst at a time swallowed every blast that landed inside the first
// one's live window — a rocket carving a shaft frame after frame threw its
// debris once and then nothing for half a second. The pool keeps ten bursts
// alive at once per family: a full-speed carve turns its short-lived bursts
// over continuously, so the shaft reads as a jet of shards at any speed.
const DEBRIS_POOL_SIZE = 10;
const DEBRIS_BOXES = 384;
// Two debris pools by source family (one material each, shared across the
// bursts of a pool). The lit pool shades with the scene like ordinary voxels
// but carries a directional per-instance emissive floor: the downward faces
// the hemisphere's dark ground colour leaves in shadow still show their tint,
// while the sunlit tops keep their relief (a full unlit material flattened the
// cubes into cartoons, and a uniform emissive brightened the whole cloud). The
// unlit pool reads like the self-lit sources (moon/planet rock emissive,
// glowstone) with no fog fade, exactly as they do. Cubes route per block id
// at spawn.
let debrisLitPool = []; // [{ mesh, vel, pos, spin, rot, scl, bounce, rest, birth, life, n, active, count, moving }]
let debrisUnlitPool = [];
const allDebrisPools = () => [...debrisLitPool, ...debrisUnlitPool];

// Shared by every lit burst (one program); the floor is read once from the
// baked debris tint rules.
const debrisEmissiveUniform = { value: DEBRIS_TINT.emissive };
let debrisLitMat = null;
let debrisUnlitMat = null;
function debrisMaterials() {
  if (!debrisLitMat) {
    debrisLitMat = new THREE.MeshLambertMaterial({ color: 0xffffff });
    debrisLitMat.onBeforeCompile = (shader) => {
      shader.uniforms.uDebrisEmissive = debrisEmissiveUniform;
      shader.fragmentShader = shader.fragmentShader.replace(
        "#include <common>",
        "#include <common>\nuniform float uDebrisEmissive;",
      );
      // Lift only the faces pointing away from the sky (world -Y): the sunlit
      // tops keep their relief, while the underside the hemisphere's dark
      // ground colour leaves in shadow still shows its tint instead of going
      // near-black. The instance tint is already in diffuseColor here.
      shader.fragmentShader = shader.fragmentShader.replace(
        "#include <normal_fragment_begin>",
        "#include <normal_fragment_begin>\n\tvec3 wn = (vec4(normal, 0.0) * viewMatrix).xyz;\n\ttotalEmissiveRadiance += diffuseColor.rgb * uDebrisEmissive * max(0.0, -wn.y);",
      );
    };
    debrisLitMat.customProgramCacheKey = () => "debris-lit-emissive-v1";
    debrisUnlitMat = new THREE.MeshBasicMaterial({ color: 0xffffff, fog: false });
  }
  return [debrisLitMat, debrisUnlitMat];
}

// Precomputed unit-sphere spray table: golden-spiral dirs plus cbrt-spaced
// radii, so spawns pay no trig per cube (the dense pools already spray
// from tables for the same reason). One random index picks the direction,
// another the radius.
const SPHERE_TABLE_N = 1024;
const sphereDirs = new Float32Array(SPHERE_TABLE_N * 3);
const sphereRadii = new Float32Array(SPHERE_TABLE_N);
{
  const golden = Math.PI * (3 - Math.sqrt(5));
  for (let i = 0; i < SPHERE_TABLE_N; i++) {
    const yy = 1 - (2 * (i + 0.5)) / SPHERE_TABLE_N;
    const rr = Math.sqrt(Math.max(0, 1 - yy * yy));
    const aa = golden * i;
    sphereDirs[i * 3] = Math.cos(aa) * rr;
    sphereDirs[i * 3 + 1] = yy;
    sphereDirs[i * 3 + 2] = Math.sin(aa) * rr;
    sphereRadii[i] = Math.cbrt((i + 0.5) / SPHERE_TABLE_N);
  }
}

// Vessel exclusion box (world-space float AABB, margin included by the
// caller): carve debris never spawns or drifts inside the hull, so the
// cloud reads around the ship instead of through it. Set per tick by the
// rocket runtime, null when parked.
let debrisVesselBox = null; // { x0, x1, y0, y1, z0, z1 } | null
export function setDebrisVesselBox(box) {
  debrisVesselBox = box;
}
// Push a point out of the vessel box: smallest-penetration face wins, with
// its outward axis normal. Null outside the box (or with no box set).
function excludeVessel(px, py, pz) {
  const b = debrisVesselBox;
  if (!b) return null;
  if (px < b.x0 || px > b.x1 || py < b.y0 || py > b.y1 || pz < b.z0 || pz > b.z1) return null;
  const dx0 = px - b.x0, dx1 = b.x1 - px;
  const dy0 = py - b.y0, dy1 = b.y1 - py;
  const dz0 = pz - b.z0, dz1 = b.z1 - pz;
  const e = 0.02;
  let m = dx0, nx = -1, ny = 0, nz = 0, x = b.x0 - e, y = py, z = pz;
  if (dx1 < m) { m = dx1; nx = 1; ny = 0; nz = 0; x = b.x1 + e; y = py; z = pz; }
  if (dy0 < m) { m = dy0; nx = 0; ny = -1; nz = 0; x = px; y = b.y0 - e; z = pz; }
  if (dy1 < m) { m = dy1; nx = 0; ny = 1; nz = 0; x = px; y = b.y1 + e; z = pz; }
  if (dz0 < m) { m = dz0; nx = 0; ny = 0; nz = -1; x = px; y = py; z = b.z0 - e; }
  if (dz1 < m) { nx = 0; ny = 0; nz = 1; x = px; y = py; z = b.z1 + e; }
  return { x, y, z, nx, ny, nz };
}
// Kill the inward part of a velocity against an outward normal (damped
// bounce outward), so a pushed-out cube leaves instead of re-entering.
function outwardFix(vx, vy, vz, nx, ny, nz) {
  const dot = vx * nx + vy * ny + vz * nz;
  if (dot >= 0) return [vx, vy, vz];
  const k = -1.5 * dot;
  return [vx + k * nx, vy + k * ny, vz + k * nz];
}

function makeDebrisBurst(unlit) {
  const n = DEBRIS_BOXES;
  const geo = new THREE.BoxGeometry(0.5, 0.5, 0.5);
  const [litMat, unlitMat] = debrisMaterials();
  const mesh = new THREE.InstancedMesh(geo, unlit ? unlitMat : litMat, n);
  mesh.frustumCulled = false;
  mesh.visible = false;
  const dummy = new THREE.Object3D();
  dummy.position.set(0, -9999, 0);
  dummy.updateMatrix();
  for (let i = 0; i < n; i++) mesh.setMatrixAt(i, dummy.matrix);
  mesh.instanceMatrix.needsUpdate = true;
  sceneRef.add(mesh);
  return { mesh, vel: new Float32Array(n * 3), pos: new Float32Array(n * 3), spin: new Float32Array(n * 2), rot: new Float32Array(n * 2), scl: new Float32Array(n), bounce: new Uint8Array(n), rest: new Uint8Array(n), birth: 0, life: 0, n, active: false, count: 0, moving: 0, follow: false };
}

export function spawnDebris(o) {
  if (!sceneRef) return;
  const { x, y, z, R, count = 260, life = 1.6, baseVel = null, colors = null, ids = null, centers = null, dirs = null, kick = 0, up = 14, speed = 1, size = 1, follow = false } = o;
  if (!debrisLitPool.length) {
    for (let i = 0; i < DEBRIS_POOL_SIZE; i++) debrisLitPool.push(makeDebrisBurst(false));
    for (let i = 0; i < DEBRIS_POOL_SIZE; i++) debrisUnlitPool.push(makeDebrisBurst(true));
  }
  // A free slot first, else nothing — live bursts are never stolen, so a
  // saturated pool drops the new cubes instead of cutting a live cloud
  // mid-life (the emitter thins to the free capacity first, so this
  // drop is the rare remainder, never the rule).
  const takeBurst = (pool) => pool.find((d) => !d.active) ?? null;
  let lit = null, unlit = null, li = 0, ui = 0, lip = 0, uip = 0;
  const m = Math.min(count, DEBRIS_BOXES);
  // Multi-center spawn: cubes spread per center (i % centers.length) so one
  // burst covers a whole carved surface instead of one ball. Tints and pool
  // routing then read per center (parallel to it), not per cube.
  const multi = Array.isArray(centers) && centers.length > 0;
  const dummy = new THREE.Object3D();
  const c = new THREE.Color();
  for (let i = 0; i < m; i++) {
    const ci = multi ? i % centers.length : -1;
    const id = multi
      ? (ids?.length ? ids[ci % ids.length] : null)
      : (ids?.length ? ids[i % ids.length] : null);
    let debris, idx;
    if (id != null && debrisIsUnlit(id)) {
      if (!unlit) unlit = takeBurst(debrisUnlitPool);
      if (!unlit) continue;
      debris = unlit; idx = ui++;
    } else {
      if (!lit) lit = takeBurst(debrisLitPool);
      if (!lit) continue;
      debris = lit; idx = li++;
    }
    if (idx >= debris.n) continue;
    const ti = (Math.random() * SPHERE_TABLE_N) | 0;
    const tdx = sphereDirs[ti * 3], tdy = sphereDirs[ti * 3 + 1], tdz = sphereDirs[ti * 3 + 2];
    const rr = R * 0.5 * sphereRadii[(Math.random() * SPHERE_TABLE_N) | 0];
    const ox = multi ? centers[ci][0] : x, oy = multi ? centers[ci][1] : y, oz = multi ? centers[ci][2] : z;
    // Per-center outward normal (carve face normal): the cube gushes along
    // the wall it broke through, not as a uniform ball.
    const dn = multi
      ? (dirs?.length ? dirs[ci % dirs.length] : null)
      : (dirs?.length ? dirs[i % dirs.length] : null);
    let px = ox + rr * tdx;
    let py = oy + rr * tdy;
    let pz = oz + rr * tdz;
    // Vessel exclusion first: the hull cells read as air (the ship flew),
    // so the rock probe below would not catch them — push out of the box
    // before anything else.
    const vex = excludeVessel(px, py, pz);
    if (vex) { px = vex.x; py = vex.y; pz = vex.z; }
    // Spawn containment: a cube born inside rock (a pine overwrite whose
    // cell just turned solid) nudges up out of it, twice; nowhere to go
    // parks off-world instead of sitting embedded and invisible.
    if (isSolid(Math.floor(px), Math.floor(py), Math.floor(pz))) {
      py += 1;
      if (isSolid(Math.floor(px), Math.floor(py), Math.floor(pz))) {
        py += 1;
        if (isSolid(Math.floor(px), Math.floor(py), Math.floor(pz))) {
          dummy.position.set(0, -9999, 0);
          dummy.rotation.set(0, 0, 0);
          dummy.updateMatrix();
          debris.mesh.setMatrixAt(idx, dummy.matrix);
          debris.vel[idx * 3] = debris.vel[idx * 3 + 1] = debris.vel[idx * 3 + 2] = 0;
          debris.pos[idx * 3] = 0; debris.pos[idx * 3 + 1] = -9999; debris.pos[idx * 3 + 2] = 0;
          debris.rest[idx] = 9;
          if (debris === unlit) uip++; else lip++;
          continue;
        }
      }
    }
    dummy.position.set(px, py, pz);
    // Per-cube size (the tuning knob, plus one luminance-style variance so
    // stacked cubes still vary) and fresh wall-hit/rest counters for the
    // tunnel damp-and-die below. The position rides the persistent array
    // from here — no matrix readback in the integrator.
    debris.pos[idx * 3] = px; debris.pos[idx * 3 + 1] = py; debris.pos[idx * 3 + 2] = pz;
    debris.scl[idx] = size * (0.7 + Math.random() * 0.6);
    debris.bounce[idx] = 0;
    debris.rest[idx] = 0;
    const s = (10 + Math.random() * 22) * speed;
    let vx = s * tdx + (dn ? dn[0] * kick : 0);
    let vy = (Math.abs(s * tdy) + up + Math.random() * 10) * speed + (dn ? dn[1] * kick : 0);
    let vz = s * tdz + (dn ? dn[2] * kick : 0);
    // A cube pushed out of the hull leaves it: kill any inward remainder.
    if (vex) [vx, vy, vz] = outwardFix(vx, vy, vz, vex.nx, vex.ny, vex.nz);
    const [ivx, ivy, ivz] = applyBaseVel(vx, vy, vz, baseVel);
    debris.vel[idx * 3] = ivx;
    debris.vel[idx * 3 + 1] = ivy;
    debris.vel[idx * 3 + 2] = ivz;
    debris.spin[idx * 2] = (Math.random() - 0.5) * 12;
    debris.spin[idx * 2 + 1] = (Math.random() - 0.5) * 12;
    debris.rot[idx * 2] = Math.random() * Math.PI;
    debris.rot[idx * 2 + 1] = Math.random() * Math.PI;
    dummy.rotation.set(debris.rot[idx * 2], debris.rot[idx * 2 + 1], 0);
    dummy.scale.setScalar(debris.scl[idx]);
    dummy.updateMatrix();
    debris.mesh.setMatrixAt(idx, dummy.matrix);
    // The destroyed wall's own color when provided, with a light jitter so
    // stacked cubes of one wall still vary; gray fallback otherwise. Per
    // center in multi-center mode (each face keeps its own wall), per cube
    // otherwise.
    const tint = multi
      ? (colors?.length ? colors[ci % colors.length] : null)
      : (colors?.length ? colors[i % colors.length] : null);
    if (tint) {
      // One luminance delta for all three channels: cubes still vary in
      // brightness but never in hue, so a grey moon wall stays grey instead
      // of reading as a per-cube rainbow.
      const j = (Math.random() - 0.5) * 0.06;
      debris.mesh.setColorAt(idx, c.setRGB(
        Math.min(1, Math.max(0, tint[0] + j)),
        Math.min(1, Math.max(0, tint[1] + j)),
        Math.min(1, Math.max(0, tint[2] + j)),
      ));
    } else {
      const g = 0.25 + Math.random() * 0.3;
      debris.mesh.setColorAt(idx, c.setRGB(g + 0.25, g * 0.8, g * 0.6));
    }
  }
  // A reused burst keeps the tail instances of a larger previous burst at
  // their old matrices (and colors): park them off-world so no stale cube
  // lingers beside the fresh cloud.
  const hideTail = (debris, used) => {
    if (!debris || used >= debris.n) return;
    dummy.position.set(0, -9999, 0);
    dummy.rotation.set(0, 0, 0);
    dummy.updateMatrix();
    for (let i = used; i < debris.n; i++) debris.mesh.setMatrixAt(i, dummy.matrix);
  };
  hideTail(lit, li);
  hideTail(unlit, ui);
  for (const debris of [lit, unlit]) {
    if (!debris) continue;
    debris.mesh.instanceMatrix.needsUpdate = true;
    if (debris.mesh.instanceColor) debris.mesh.instanceColor.needsUpdate = true;
    debris.birth = denseFire.time;
    // Jittered expiry desynchronizes the turnover: saturated pools retire
    // bursts one by one instead of blinking a whole generation at once.
    debris.life = life * (0.85 + Math.random() * 0.3);
    debris.active = true;
    debris.count = debris === lit ? li : ui;
    // Spawn-parked cubes never move: exclude them so the burst can still
    // reach the settled skip.
    debris.moving = debris.count - (debris === lit ? lip : uip);
    debris.follow = follow;
    debris.mesh.visible = true;
  }
}
// Free pool capacity per family, in cubes. Before the first spawn the pools
// do not exist yet — the spawn builds them, so report the full depth.
export function debrisFreeCapacity() {
  if (!debrisLitPool.length) {
    return { lit: DEBRIS_POOL_SIZE * DEBRIS_BOXES, unlit: DEBRIS_POOL_SIZE * DEBRIS_BOXES };
  }
  let lit = 0, unlit = 0;
  for (const d of debrisLitPool) if (!d.active) lit += d.n;
  for (const d of debrisUnlitPool) if (!d.active) unlit += d.n;
  return { lit, unlit };
}
// Unified debris emission (planned in fx/debris.js): every block break
// funnels through here. One plan per call, one spawnDebris per pool burst,
// thinned to the free pool capacity first and then to the per-frame cube
// budget — saturation reads as a thinner continuous trickle of
// complete-life cubes, never as popped clouds, and excess cubes drop,
// never queue, so a mega chain can't snowball the pools across frames.
// `axis` biases the cloud off the aim (hand/chain debris flies back toward
// the breaker, out of the broken face); null reads as the backend's
// uniform sphere (blast, carve). Carve debris rides the vessel frame: the
// flush passes a fixed local recede as `bias` and `follow`, so the shards
// keep the same 60 b/s gush at any flight speed instead of spreading along
// the swept shaft.
export function emitDebris(slots, o = {}) {
  if (!sceneRef || !slots?.length) return 0;
  const plan = planDebris(slots, o);
  if (!plan) return 0;
  // Thin to the free capacity: cubes route per id, so the fit reads the
  // same routing the spawner will use (null ids read the lit pool).
  const nIds = Math.max(1, plan.ids.length);
  let unlitIds = 0;
  for (const id of plan.ids) if (id != null && debrisIsUnlit(id)) unlitIds++;
  // The hand path emits every tick a stroke is held: cap the request to
  // the sustainable trickle first (a tap never reaches it), then fit.
  // Carve draws from its own token bucket instead: a liftoff column still
  // bursts whole, but sustained flight sustains 32 a frame — the pool never
  // saturates into emit-nothing cohorts.
  let want = o.cause === "break" ? Math.min(plan.count, HAND_TICK_MAX) : plan.count;
  if (o.cause === "carve") want = Math.min(want, takeCarveBudget(want));
  const unlitNeed = Math.round((want * unlitIds) / nIds);
  const litNeed = want - unlitNeed;
  const free = debrisFreeCapacity();
  let fit = 1;
  if (litNeed > 0) fit = Math.min(fit, free.lit / litNeed);
  if (unlitNeed > 0) fit = Math.min(fit, free.unlit / unlitNeed);
  let count = Math.floor(want * Math.min(1, fit));
  count = Math.min(count, takeDebrisBudget(count));
  if (count <= 0) return 0;
  // Even spread: fewer cubes than centers still cover the whole broken
  // area (stride) instead of only its head (prefix).
  let centers = plan.centers, colors = plan.colors, ids = plan.ids, dirs = plan.dirs;
  const pick = stridePick(centers.length, count);
  if (pick) {
    centers = pick.map((i) => centers[i]);
    colors = pick.map((i) => colors[i]);
    ids = pick.map((i) => ids[i]);
    if (dirs) dirs = pick.map((i) => dirs[i]);
  }
  const { axis = null, bias = null, follow = false } = o;
  let baseVel = bias;
  if (!baseVel && axis) {
    const k = 10 * plan.speed;
    baseVel = [-axis[0] * k, -axis[1] * k + 8 * plan.speed, -axis[2] * k];
  }
  // Volume-scaled burst: split past one pool burst (384 boxes) so a big
  // event lands whole.
  const single = centers[0];
  const multiDirs = dirs && dirs.length > 1 ? dirs : null;
  let remaining = count;
  while (remaining > 0) {
    const chunk = Math.min(384, remaining);
    remaining -= chunk;
    spawnDebris({
      x: single[0], y: single[1], z: single[2],
      R: plan.radius,
      count: chunk,
      life: plan.life,
      baseVel,
      colors,
      ids,
      centers: centers.length > 1 ? centers : null,
      dirs: multiDirs,
      kick: plan.kick ?? 0,
      up: plan.up,
      speed: plan.speed,
      size: plan.size ?? 1,
      follow,
    });
  }
  return count;
}
const _dd = new THREE.Object3D();
// Rigid vessel follow for carve debris: translates every live cube of the
// follow-flagged bursts by the vessel's per-tick delta, so the cloud stays
// in the vessel frame at any flight speed. Zero-delta ticks skip (no
// upload); the integration loop below still owns gravity and spin.
export function shiftFollowDebris(dx, dy, dz) {
  if (!dx && !dy && !dz) return;
  for (const debris of allDebrisPools()) {
    if (!debris.active || !debris.follow) continue;
    for (let i = 0; i < debris.count; i++) {
      if (debris.pos[i * 3 + 1] < -100) continue;
      // Settled cubes already landed: the ride is over for them, they
      // stay where the world caught them while the vessel moves on.
      if (debris.rest[i] > 8) continue;
      debris.pos[i * 3] += dx;
      debris.pos[i * 3 + 1] += dy;
      debris.pos[i * 3 + 2] += dz;
      _dd.position.set(debris.pos[i * 3], debris.pos[i * 3 + 1], debris.pos[i * 3 + 2]);
      _dd.rotation.set(debris.rot[i * 2], debris.rot[i * 2 + 1], 0);
      _dd.scale.setScalar(debris.scl[i]);
      _dd.updateMatrix();
      debris.mesh.setMatrixAt(i, _dd.matrix);
    }
    debris.mesh.instanceMatrix.needsUpdate = true;
  }
}
export function tickDenseFx(dt) {
  if (!densePoolsLive && !allDebrisPools().some((d) => d.active)) {
    // Still advance clocks so births stay valid once pools exist.
    for (const p of DENSE_POOLS) p.time += dt;
    return;
  }
  for (const p of DENSE_POOLS) {
    p.time += dt;
    p.pts.material.uniforms.uTime.value = p.time;
  }
  // Pools sleep again once the last particle dies: zero dense draw calls
  // in steady state until the next blast re-shows them on spawn.
  if (lastDenseEnd >= 0 && denseFire.time > lastDenseEnd + 0.2) {
    for (const p of DENSE_POOLS) p.pts.visible = false;
    lastDenseEnd = -1;
  }
  for (const debris of allDebrisPools()) {
    if (!debris.active) continue;
    const age = denseFire.time - debris.birth;
    if (age > debris.life) {
      debris.active = false;
      debris.mesh.visible = false;
      continue;
    }
    // A settled burst costs one draw call and nothing else: matrices are
    // frozen, so the upload and the whole integration loop skip.
    if (debris.moving <= 0) continue;
    // Integrate from the persistent positions (no matrix readback per
    // cube — the matrix is only composed on write).
    const pos = debris.pos, vel = debris.vel;
    for (let i = 0; i < debris.count; i++) {
      // Parked cubes (spawn containment found no air) stay off-world:
      // the floor clamp below would otherwise resurrect them at y = 1.
      if (pos[i * 3 + 1] < -100) continue;
      // Settled cubes sleep until respawn or eviction: no integration,
      // no matrix write, no upload for their share.
      if (debris.rest[i] > 8) continue;
      vel[i * 3 + 1] -= 42 * dt;
      const qx = pos[i * 3], qy = pos[i * 3 + 1], qz = pos[i * 3 + 2];
      let nx = qx + vel[i * 3] * dt;
      let ny = qy + vel[i * 3 + 1] * dt;
      let nz = qz + vel[i * 3 + 2] * dt;
      // Ground contact: clamp plus friction, so cubes skid to a stop
      // instead of sliding until expiry.
      if (ny < 1) {
        ny = 1;
        vel[i * 3 + 1] *= -0.35;
        vel[i * 3] *= 0.8;
        vel[i * 3 + 2] *= 0.8;
      }
      // Voxel collision, one probe per cube per frame (no alloc): rock
      // stops cubes, so a 1x1 tunnel keeps its debris inside instead of
      // gushing through the walls. On a hit the cube steps back out and
      // damps hard; past three wall hits it parks off-world instead of
      // rattling forever — tunnels read as settling dust, not static.
      if (isSolid(Math.floor(nx), Math.floor(ny), Math.floor(nz))) {
        nx = qx; ny = qy; nz = qz;
        if (++debris.bounce[i] >= 3) {
          nx = 0; ny = -9999; nz = 0;
          vel[i * 3] = vel[i * 3 + 1] = vel[i * 3 + 2] = 0;
          debris.moving--;
        } else {
          const ax = Math.abs(vel[i * 3]), ay = Math.abs(vel[i * 3 + 1]), az = Math.abs(vel[i * 3 + 2]);
          if (ax >= ay && ax >= az) {
            vel[i * 3] *= -0.3; vel[i * 3 + 1] *= 0.5; vel[i * 3 + 2] *= 0.5;
          } else if (ay >= az) {
            vel[i * 3] *= 0.5; vel[i * 3 + 1] *= -0.3; vel[i * 3 + 2] *= 0.5;
          } else {
            vel[i * 3] *= 0.5; vel[i * 3 + 1] *= 0.5; vel[i * 3 + 2] *= -0.3;
          }
        }
      }
      // Vessel exclusion: the hull reads as air, so the probe above never
      // catches it — push live cubes out of the box every frame instead of
      // letting the ride carry them through the ship.
      const vex = excludeVessel(nx, ny, nz);
      if (vex) {
        nx = vex.x; ny = vex.y; nz = vex.z;
        const [ox2, oy2, oz2] = outwardFix(vel[i * 3], vel[i * 3 + 1], vel[i * 3 + 2], vex.nx, vex.ny, vex.nz);
        vel[i * 3] = ox2; vel[i * 3 + 1] = oy2; vel[i * 3 + 2] = oz2;
      }
      pos[i * 3] = nx; pos[i * 3 + 1] = ny; pos[i * 3 + 2] = nz;
      debris.rot[i * 2] += debris.spin[i * 2] * dt;
      debris.rot[i * 2 + 1] += debris.spin[i * 2 + 1] * dt;
      _dd.position.set(nx, ny, nz);
      _dd.rotation.set(debris.rot[i * 2], debris.rot[i * 2 + 1], 0);
      _dd.scale.setScalar(debris.scl[i]);
      _dd.updateMatrix();
      debris.mesh.setMatrixAt(i, _dd.matrix);
      // Rest detection: a slow cube banks frames, then freezes — eight
      // still frames and it sleeps until respawn or eviction. The apex
      // pause never banks enough to trip it.
      const rvx = vel[i * 3], rvy = vel[i * 3 + 1], rvz = vel[i * 3 + 2];
      if (rvx * rvx + rvy * rvy + rvz * rvz < 1) {
        if (++debris.rest[i] > 8) debris.moving--;
      } else debris.rest[i] = 0;
    }
    debris.mesh.instanceMatrix.needsUpdate = true;
  }
}
export function denseFxActive() {
  if (!densePoolsLive) return false;
  const t = denseFire.time;
  // Active if any pool still has live particles (approx via recent spawn).
  return (denseFire.pts.visible && t < lastDenseEnd);
}
// First-blast warmup: get the pools into the scene and their programs
// compiled before anything explodes, so blast #1 never pays scene-add +
// shader compile + first upload in a single frame. Called behind the menu;
// resetDenseFx() right after clears the seed particles (and re-hides).
export function prewarmDenseFx() {
  if (!sceneRef) return;
  ensureDenseInScene();
  spawnDense({ x: 0.5, y: -100, z: 0.5, R: 2, count: 300, life: 0.5, size: 20, shape: "ball" });
  flushDense();
}
// First-countdown warmup: the burst path builds a fresh PointsMaterial +
// geometry per call, so the very first exhaust tick would pay two program
// links (additive embers, plain smoke) plus the flash geometry and the
// debris pool in one frame — the lag before the countdown shows. Seed one
// particle per variant underground with a tiny life: tickFx cleans them
// and renderer.compile covers their programs. Called behind the menu.
export function prewarmBursts() {
  if (!sceneRef) return;
  const seed = { x: 0.5, y: -100, z: 0.5, count: 1, life: 0.05, size: 0.18 };
  spawnBurst({ ...seed, additive: true, foreground: true });
  spawnBurst({ ...seed, additive: false });
  // Drip-spec seed (reaction drips: count 14, size 0.22, additive, downward):
  // it dies into the freelist, so the first real soak arm/settle reuses the
  // pooled geometry/material instead of allocating + uploading on the pour
  // frame. Same pixels — only the allocation disappears.
  spawnBurst({ x: 0.5, y: -100, z: 0.5, count: 14, life: 0.05, size: 0.22, gravity: 22, additive: true, direction: [0, -1, 0], speedMin: 1, speedMax: 3, up: 0 });
  spawnBurstBatch({ centers: [[0.5, -100, 0.5]], directions: [[0, -1, 0]], count: 1, life: 0.05 });
  // Fog-free variants (normal TNT blasts): separate pooled materials, so
  // the first distant blast pays no program link either.
  spawnBurst({ ...seed, additive: true, fogOff: true });
  spawnBurstBatch({ centers: [[0.5, -100, 0.5]], count: 1, life: 0.05, fogOff: true });
  spawnFlash({ x: 0.5, y: -100, z: 0.5, life: 0.05 });
  spawnFlashBatch({ centers: [[0.5, -100, 0.5]], life: 0.05, fogOff: true });
  spawnDebris({ x: 0.5, y: -100, z: 0.5, R: 1, count: 1, life: 0.05 });
}
let lastDenseEnd = -1;
export function noteDenseSpawn(life) {
  lastDenseEnd = Math.max(lastDenseEnd, denseFire.time + life);
}
export function resetDenseFx() {
  for (const p of DENSE_POOLS) {
    p.time = 0;
    p.cursor = 0;
    p.maxLife = 0;
    p.dStart = -1; p.dLen = 0; p.dFull = false;
    p.pts.visible = false;
    const prm = p.pts.geometry.attributes.aPrm.array;
    for (let i = 0; i < p.n; i++) prm[i * 4] = -1e9;
    p.pts.geometry.attributes.aPrm.needsUpdate = true;
    if (p.pts.material.uniforms) p.pts.material.uniforms.uTime.value = 0;
  }
  lastDenseEnd = -1;
  for (const d of allDebrisPools()) { d.active = false; d.mesh.visible = false; }
}

export function spawnFlash(o) {
  if (!sceneRef) return;
  const { x, y, z, color = 0xffdd77, life = 0.28, size = 1, growth = 4.2, maxRadius = null, speed = 30, retractSpeed = null, doubleside = false, fogOff = false, baseVel = null } = o;
  if (maxRadius !== null) {
    // Fireball: expands to maxRadius at constant speed, then retracts at
    // retractSpeed (default: same as expand, symmetric). Bigger fireballs
    // burn longer: life = expand time + retract time. Giant fireballs
    // surround the camera, so they render double-sided (visible from
    // inside) and optionally ignore fog (a glow must not wash to sky-blue).
    const rs = retractSpeed ?? speed;
    const mesh = new THREE.Mesh(
      sharedFlashGeo(),
      new THREE.MeshBasicMaterial({ color, transparent: true, opacity: 0.95, depthWrite: false, blending: THREE.AdditiveBlending, side: doubleside ? THREE.DoubleSide : THREE.FrontSide, fog: !fogOff })
    );
    mesh.position.set(x, y, z);
    mesh.scale.setScalar(0.001);
    sceneRef.add(mesh);
    const tGrow = Math.max(0.001, maxRadius / speed);
    const tShrink = Math.max(0.001, maxRadius / rs);
    flashes.push({ mesh, life: tGrow + tShrink, max: tGrow + tShrink, fireball: true, maxRadius, speed, tGrow, retractSpeed: rs, tShrink });
    return;
  }
  const mesh = new THREE.Mesh(
    sharedFlashGeo(),
    new THREE.MeshBasicMaterial({ color, transparent: true, opacity: 0.95, depthWrite: false, fog: !fogOff })
  );
  mesh.position.set(x, y, z);
  sceneRef.add(mesh);
  const bv = baseVel ?? [0, 0, 0];
  flashes.push({ mesh, life, max: life, size, growth, vel: [bv[0] ?? 0, bv[1] ?? 0, bv[2] ?? 0] });
}

// Per-crater expanding shells share one low-poly sphere draw call and one
// progress uniform, regardless of how many linked megas the pool contains.
export function spawnFireballBatch(o) {
  if (!sceneRef || !o.lobes?.length) return;
  const { lobes, scale = 1, color = 0xff7a1a, growTime = 0.9, doubleside = false, fogOff = false } = o;
  const material = new THREE.MeshBasicMaterial({
    color, transparent: true, opacity: 0.95, depthWrite: false,
    blending: THREE.AdditiveBlending,
    side: doubleside ? THREE.DoubleSide : THREE.FrontSide,
    fog: !fogOff,
  });
  const progress = { value: 0 };
  material.onBeforeCompile = (shader) => {
    shader.uniforms.uFireballProgress = progress;
    shader.vertexShader = shader.vertexShader.replace(
      "#include <common>",
      "#include <common>\nuniform float uFireballProgress;",
    );
    shader.vertexShader = shader.vertexShader.replace(
      "#include <begin_vertex>",
      "#include <begin_vertex>\ntransformed *= uFireballProgress;",
    );
  };
  material.customProgramCacheKey = () => "pooled-fireball-progress-v1";
  const mesh = new THREE.InstancedMesh(sharedBatchFireballGeo(), material, lobes.length);
  mesh.frustumCulled = false;
  const dummy = new THREE.Object3D();
  for (let i = 0; i < lobes.length; i++) {
    const lobe = lobes[i];
    dummy.position.set(lobe.x, lobe.y, lobe.z);
    dummy.scale.setScalar(lobe.r * scale);
    dummy.updateMatrix();
    mesh.setMatrixAt(i, dummy.matrix);
  }
  mesh.instanceMatrix.needsUpdate = true;
  sceneRef.add(mesh);
  const grow = Math.max(0.001, growTime);
  flashes.push({ mesh, life: grow + 0.001, max: grow + 0.001, growTime: grow, progress, fireballBatch: true, instanced: true });
}

// Batched flash: one InstancedMesh with an instance per blast center. All
// instances share one material and age together, so a mass detonation costs
// one draw call instead of one Mesh each. Grows in place, fades as a unit.
export function spawnFlashBatch(o) {
  if (!sceneRef) return;
  const { centers, color = 0xffdd77, life = 0.28, size = 1, growth = 4.2, renderOrder = undefined, baseVel = null, fogOff = false } = o;
  if (!centers.length) return;
  const mesh = new THREE.InstancedMesh(
    sharedFlashGeo(),
    new THREE.MeshBasicMaterial({ color, transparent: true, opacity: 0.95, depthWrite: false, fog: !fogOff }),
    centers.length
  );
  mesh.frustumCulled = false;
  if (renderOrder !== undefined) mesh.renderOrder = renderOrder;
  const dummy = new THREE.Object3D();
  for (let i = 0; i < centers.length; i++) {
    const c = centers[i];
    dummy.position.set(c[0], c[1], c[2]);
    dummy.scale.setScalar(0.001);
    dummy.updateMatrix();
    mesh.setMatrixAt(i, dummy.matrix);
  }
  mesh.instanceMatrix.needsUpdate = true;
  sceneRef.add(mesh);
  const bv = baseVel ?? [0, 0, 0];
  flashes.push({ mesh, life, max: life, size, growth, instanced: true, centers, dummy, vel: [bv[0] ?? 0, bv[1] ?? 0, bv[2] ?? 0] });
}

// Frame parity for the staggered burst integration below: halves the live
// bursts uploading per frame (see tickFx).
let fxTickParity = 0;
export function tickFx(dt) {
  fxTickParity ^= 1;
  for (let i = bursts.length - 1; i >= 0; i--) {
    const b = bursts[i];
    b.life -= dt;
    if (b.life <= 0) {
      sceneRef.remove(b.pts);
      if (!returnBurstToPool(b) && !returnBatchToPool(b)) {
        b.pts.geometry.dispose();
        b.pts.material.dispose();
      }
      bursts.splice(i, 1);
      continue;
    }
    // Staggered integration: life + opacity stay per-frame (smooth fades),
    // positions integrate every second frame with the accumulated dt. Slow
    // smoke (the liftoff cloud) cannot show the coarser step; fast embers
    // keep the same total displacement, just in 2x steps. Per frame this
    // halves both the JS integration and the position buffer uploads.
    b.acc = (b.acc || 0) + dt;
    const age = b.max - b.life;
    b.pts.material.opacity = Math.min(1, age / FX_ATTACK, b.life / b.max);
    if (b.phase === undefined) b.phase = fxTickParity;
    if (b.phase !== fxTickParity) continue;
    const step = b.acc;
    b.acc = 0;
    const p = b.pts.geometry.attributes.position.array;
    const lim = Math.min((b.n ?? b.vel.length / 3) * 3, b.vel.length, p.length);
    for (let j = 0; j < lim; j += 3) {
      b.vel[j + 1] -= b.gravity * step;
      p[j] += b.vel[j] * step;
      p[j + 1] += b.vel[j + 1] * step;
      p[j + 2] += b.vel[j + 2] * step;
    }
    b.pts.geometry.attributes.position.needsUpdate = true;
  }
  for (let i = flashes.length - 1; i >= 0; i--) {
    const f = flashes[i];
    f.life -= dt;
    if (f.life <= 0) {
      sceneRef.remove(f.mesh);
      // The instanced batch borrows the shared flash geometry; only meshes
      // owning their own geometry dispose it.
      if (!f.instanced) f.mesh.geometry.dispose();
      f.mesh.material.dispose();
      flashes.splice(i, 1);
      continue;
    }
    const t = 1 - f.life / f.max;
    if (f.fireballBatch) {
      const age = f.max - f.life;
      f.progress.value = Math.min(1, age / f.growTime);
      const retract = f.max - f.growTime;
      f.mesh.material.opacity = age < f.growTime ? 0.95 : 0.95 * Math.max(0, f.life / retract);
    } else if (f.instanced) {
      const s = f.size * (0.4 + t * f.growth);
      const vx = f.vel?.[0] ?? 0, vy = f.vel?.[1] ?? 0, vz = f.vel?.[2] ?? 0;
      for (let j = 0; j < f.centers.length; j++) {
        const c = f.centers[j];
        c[0] += vx * dt; c[1] += vy * dt; c[2] += vz * dt;
        f.dummy.position.set(c[0], c[1], c[2]);
        f.dummy.scale.setScalar(s);
        f.dummy.updateMatrix();
        f.mesh.setMatrixAt(j, f.dummy.matrix);
      }
      f.mesh.instanceMatrix.needsUpdate = true;
      f.mesh.material.opacity = 0.95 * (f.life / f.max);
    } else if (f.fireball) {
      const age = f.max - f.life;
      const r = age < f.tGrow
        ? Math.min(f.maxRadius, f.speed * age)
        : Math.max(0.001, f.maxRadius - f.retractSpeed * (age - f.tGrow));
      f.mesh.scale.set(r, r, r);
      // Full brightness while expanding, linear fade while retracting.
      f.mesh.material.opacity = age < f.tGrow ? 0.95 : 0.95 * Math.max(0, f.life / f.tShrink);
    } else {
      const s = f.size * (0.4 + t * f.growth);
      f.mesh.position.x += (f.vel?.[0] ?? 0) * dt;
      f.mesh.position.y += (f.vel?.[1] ?? 0) * dt;
      f.mesh.position.z += (f.vel?.[2] ?? 0) * dt;
      f.mesh.scale.set(s, s, s);
      f.mesh.material.opacity = 0.95 * (f.life / f.max);
    }
  }
}
