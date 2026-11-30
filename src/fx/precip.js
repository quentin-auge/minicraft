// Falling-precipitation backend: one camera-following Points field per
// starred body, integrated every step (60 Hz snow — motion stays smooth
// under a moving camera). Drops fill the column above the camera, wrap
// around it in XZ so flight never leaves them behind, and vanish on landing
// before respawning at the top. Sway reads a precomputed sine table and
// landing heights are cached per drop (one typed-array read, refreshed
// staggered plus on wrap) with a single getBlock confirm only near the
// ground, instead of trig plus a Map lookup per drop per frame. Visibility
// is 100% flake world-position in the shader (radial + height fades, zero
// CPU cost) times a temporal field level (symmetric 2 s fades); past the
// off bounds the engine skips integration and the draw call entirely.
//
// Extension shape: bodySnowSpec builds one spec per body off the shared
// template below — the engine never branches on body names. Snow registers
// per starred body with its own center, fades, ground rule and tint;
// rain later is one more spec row (faster fall, no sway, own active/groundY).
import * as THREE from "three";
import { AIR } from "../core/blocks.js";
import { getBlock, topAt, dim } from "../core/store.js";
import { dimHasMoon } from "../world/dimensions.js";
import { moonSpec, bodyByKey, activeBodySeed, isBodyGone, snowRgbFor, BODY_SNOW_TOP_H } from "../world/planets.js";
import { starBodies } from "../world/dress.js";
import {
  SNOW_COUNT, SNOW_RANGE, SNOW_SIZE, SNOW_OPACITY, SNOW_FADE_R0, SNOW_FADE_RW,
  SNOW_SLAB_BELOW, SNOW_TOP_LO, SNOW_TOP_HI, SNOW_FULL_ABOVE, SNOW_FLOOR_BELOW,
  SNOW_OFF_R,
  snowAltitudeFadeBody, snowGatedTargetBody, snowFieldNeeded, snowFreshShown, smoothShown,
  bodyGroundY, bodyOffY, spawnSnowDrop, stepSnowDrops,
} from "./snowfade.js";

const PRECIP_DEFAULTS = {
  count: 700,
  range: 36,
  size: 0.18,
  step: 1 / 30,
  color: [1, 1, 1],
  opacity: 0.9,
  fallMin: 2.5,
  fallMax: 5.5,
  drift: 0.5,
  sway: 0.5,
};

// One snow spec per body: same counts and fades everywhere (all bodies
// share R), heights relative to the body's own cap, ground and landing
// off its top, tint from the body's palette (white Moon, lightened planet
// water). Snow falls above a body's cap, in moon dimensions holding a
// surviving body: once no rock/water of its kind remains the field retires
// instead of snowing over an empty sky.
function bodySnowSpec(b) {
  const top = b.top;
  return {
    key: "snow:" + b.key,
    ...PRECIP_DEFAULTS,
    count: SNOW_COUNT,
    range: SNOW_RANGE,
    size: SNOW_SIZE,
    opacity: SNOW_OPACITY,
    step: 1 / 60,
    slabBelow: SNOW_SLAB_BELOW,
    topMin: SNOW_TOP_LO,
    topMax: SNOW_TOP_HI,
    cx: b.cx, cz: b.cz, bodyTop: top, bodyKey: b.key,
    color: snowRgbFor(b),
    fullHi: top + SNOW_FULL_ABOVE,
    fadeTop: top + BODY_SNOW_TOP_H,
    active: (e) => dimHasMoon(dim) && !isBodyGone(b.key) && e.y >= top - 8,
    // Drops land on the highest surface or the body band, whichever is up —
    // and sink through open shafts down to 50 below the surface, never
    // into rock (bodyGroundY resolves rock tops first).
    groundY: (bx, bz) => bodyGroundY(top, topAt(dim, bx, bz)),
    // Initial fill spans the body band down through the open floor up to
    // the spawn top, so the first frame already shows the full column.
    seedY: (t) => Math.min(t, (top - SNOW_FLOOR_BELOW) + Math.random() * Math.max(1, t - (top - SNOW_FLOOR_BELOW))),
    // Below the body band a drop only lands on a real block.
    landed: (x, y, z, landY) => y <= landY + 2 &&
      (y <= top || getBlock(Math.floor(x), Math.floor(y), Math.floor(z)) !== AIR),
    // Surface weather, dense low and thinning with height: the shader
    // fades every drop by its own world position (full below +50 and
    // inside rim + 25, gone past +100 / rim + 50), so the whole field
    // thins as the camera leaves the layer — planet corridors keep a clean
    // sky with zero CPU fade work.
  };
}

// Per-body spec cache (seed-bound: positions are seed-dependent). Bounded —
// one world at a time plus stragglers across a New World.
const snowSpecs = new Map();
function snowSpecFor(bodyKey) {
  const seed = activeBodySeed();
  const ck = seed + ":" + bodyKey;
  let s = snowSpecs.get(ck);
  if (s) return s;
  const b = bodyKey === "moon" ? moonSpec() : bodyByKey(bodyKey);
  if (!b) return null;
  s = bodySnowSpec(b);
  if (snowSpecs.size > 32) snowSpecs.clear();
  snowSpecs.set(ck, s);
  return s;
}
const states = new Map();
const lastFed = new Map(); // spec key -> field fed (target > 0) on the previous tick
let sceneRef = null;
let rendererRef = null;

// Snow shader: one draw call, visibility 100% flake world-position (radial
// fade + height fade), perspective size in world units with a pixel floor,
// square flakes.
const SNOW_VERT = `
uniform float uOpacity;
uniform float uSize;
uniform float uHeightPx;
uniform float uMinPx;
uniform vec2 uCenter;
uniform float uRadius;
uniform float uFadeWidth;
uniform float uFullHi;
uniform float uFadeTop;
varying float vAlpha;
void main() {
  vec4 mv = modelViewMatrix * vec4(position, 1.0);
  gl_Position = projectionMatrix * mv;
  float r = distance(position.xz, uCenter);
  float h = 1.0 - smoothstep(uFullHi, uFadeTop, position.y);
  vAlpha = uOpacity * (1.0 - smoothstep(uRadius, uRadius + uFadeWidth, r)) * h;
  float proj = projectionMatrix[1][1];
  // World-size flakes with a pixel floor: distant drops stay a readable
  // grain instead of winking out sub-pixel over the whole disc.
  gl_PointSize = max(uSize * (uHeightPx * 0.5 * proj) / max(0.1, -mv.z), uMinPx);
}
`;
const SNOW_FRAG = `
uniform vec3 uColor;
varying float vAlpha;
void main() {
  // Square flakes (Minecraft): no round sprite mask, uniform alpha.
  if (vAlpha <= 0.003) discard;
  gl_FragColor = vec4(uColor, vAlpha);
}
`;

export function initPrecip(scene, renderer = null) {
  sceneRef = scene;
  rendererRef = renderer;
}

function spawnDrop(spec, st, i, e, initial = false) {
  spawnSnowDrop(spec, st.pts.geometry.attributes.position.array, st.vel, st.ground,
    i, e.x, e.y, e.z, initial);
}

function ensureState(spec) {
  let st = states.get(spec.key);
  if (st) return st;
  const posA = new Float32Array(spec.count * 3);
  for (let i = 0; i < spec.count; i++) {
    posA[i * 3] = 0; posA[i * 3 + 1] = -100; posA[i * 3 + 2] = 0;
  }
  const geo = new THREE.BufferGeometry();
  const posAttr = new THREE.BufferAttribute(posA, 3);
  posAttr.setUsage(THREE.DynamicDrawUsage);
  geo.setAttribute("position", posAttr);
  geo.setDrawRange(0, spec.count);
  const mat = new THREE.ShaderMaterial({
    uniforms: {
      uColor: { value: new THREE.Color().setRGB(spec.color[0], spec.color[1], spec.color[2]) },
      uOpacity: { value: spec.opacity },
      uSize: { value: spec.size },
      uHeightPx: { value: 800 },
      // Fixed pixel floor: distant drops stay a readable grain instead of
      // winking out sub-pixel over the whole disc.
      uMinPx: { value: 1.2 },
      uCenter: { value: new THREE.Vector2(spec.cx, spec.cz) },
      uRadius: { value: SNOW_FADE_R0 },
      uFadeWidth: { value: SNOW_FADE_RW },
      uFullHi: { value: spec.fullHi },
      uFadeTop: { value: spec.fadeTop },
    },
    vertexShader: SNOW_VERT,
    fragmentShader: SNOW_FRAG,
    transparent: true,
    depthWrite: false,
  });
  const pts = new THREE.Points(geo, mat);
  pts.frustumCulled = false;
  sceneRef.add(pts);
  st = {
    pts,
    vel: new Float32Array(spec.count * 3),
    ground: new Float32Array(spec.count),
    acc: 0,
    tick: 0,
    fresh: true,
    shown: 1,
  };
  states.set(spec.key, st);
  return st;
}

function removeState(spec) {
  const st = states.get(spec.key);
  if (!st) return;
  sceneRef.remove(st.pts);
  st.pts.geometry.dispose();
  st.pts.material.dispose();
  states.delete(spec.key);
}

function tickField(spec, starCount, dt, time, camera) {
  if (!spec.active(camera.position)) { removeState(spec); lastFed.set(spec.key, false); return; }
  const e = camera.position;
  const camR = Math.hypot(e.x - spec.cx, e.z - spec.cz);
  // Entry ramp off the gate (no pop-in), then the temporal field level
  // follows the camera inside the fade volume over the symmetric 2 s
  // fades. Per-flake spatial fades in the shader handle the rest. Past
  // the off bounds no flake in the camera slab can stay visible: skip the
  // draw call AND the integration entirely (distant body visits cost
  // nothing).
  const entry = snowAltitudeFadeBody(e.y, spec.bodyTop);
  // Unified snow rule: the field only falls while at least one dressed-pine
  // star shows on this body (>= 1 star <=> snow). The binary gate rides the
  // symmetric 2 s level fade, so the snow arrives after its star and leaves
  // when the last one drops.
  const target = snowGatedTargetBody(spec.bodyTop, e.y, camR, starCount);
  const fed = target > 0;
  let st = states.get(spec.key);
  // Never materialize a starless field: behind the menu (dt 0) a fresh
  // state renders one full-opacity frame before the level can decay it —
  // create/render/remove alternating every frame reads as a snowstorm.
  // The faded-out state sleeps instead of retiring, so a returning star
  // ramps from shown 0 instead of popping. A field born on the star edge
  // itself starts at 0 for the same ramp; any other creation keeps the
  // legacy full column (masked by the altitude ramp).
  if (!st) {
    if (!snowFieldNeeded(false, target)) { lastFed.set(spec.key, fed); return; }
    st = ensureState(spec);
    st.shown = snowFreshShown(lastFed.get(spec.key) === true, fed);
  }
  lastFed.set(spec.key, fed);
  st.shown = smoothShown(st.shown, target, dt);
  const off = e.y > bodyOffY(spec.bodyTop) || camR > SNOW_OFF_R;
  const uniforms = st.pts.material.uniforms;
  uniforms.uOpacity.value = spec.opacity * entry * st.shown;
  if (rendererRef) uniforms.uHeightPx.value = rendererRef.domElement.height || 800;
  st.pts.visible = entry > 0 && st.shown > 0 && !off;
  if (!st.pts.visible) return;
  if (st.fresh) {
    st.fresh = false;
    for (let i = 0; i < spec.count; i++) spawnDrop(spec, st, i, camera.position, true);
    // The accumulator below may never reach a step (frozen menu frame):
    // the fresh spawn still has to reach the GPU once.
    st.pts.geometry.attributes.position.needsUpdate = true;
  }
  st.acc += dt;
  if (st.acc < spec.step) return;
  const dtStep = st.acc;
  st.acc = 0;
  const tick = ++st.tick;
  const attr = st.pts.geometry.attributes.position;
  // Full-field 60 Hz integration: every drop moves every flushed step, so
  // motion stays smooth under a moving camera (no 15 Hz strobing).
  stepSnowDrops(spec, attr.array, st.vel, st.ground, spec.count, tick,
    e.x, e.y, e.z, time, dtStep);
  attr.needsUpdate = true;
}

export function tickSnow(dt, time, camera) {
  const stars = starBodies(dim);
  tickField(snowSpecFor("moon"), stars.get("moon") ?? 0, dt, time, camera);
  for (const key of stars.keys()) {
    if (key === "moon") continue;
    const spec = snowSpecFor(key);
    if (spec) tickField(spec, stars.get(key) ?? 0, dt, time, camera);
  }
}
