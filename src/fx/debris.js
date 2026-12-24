// Unified voxel-debris emission: every block break (hand tap, hold-chain,
// blast tiers, rocket carve, pine-growth overwrite) records into the break
// journal here, so debris count always scales with the broken volume under
// one set of budgets. Three-free on purpose: the planner and the recorder
// own no renderer; the spawn call lives in particles.js (emitDebris there),
// and the main loop drains the journal once per frame.
//
// A slot is one broken cell: { x, y, z, id, c?, n?, color? } — `c` is the
// cube center override (carve passes true face positions), `n` the outward
// contact normal (carve gushes along it), `color` a per-slot sRGB override
// (a glowstone's own variant) that wins over the id lookup.
// Plain xyz cells center on the voxel middle.
import { CARVE_TUNE } from "../fx/rocketfx.js";
import {
  BLOCK_DEBRIS_COLORS, BODY_ROCK_IDS, DEBRIS_TINT, FLOWER, GLOWSTONE,
  debrisUsesRegistry, debrisIsUnlit, srgbToLinear,
} from "../core/blocks.js";
import { flowerPetalColors } from "../world/flowers.js";
import { glowVariantAt, glowVariantColor } from "../world/glowstone.js";

// Lift a linear tint's saturation and brightness: keep the hue, pull the
// channels away from the luminance, then scale.
export function vividLinear(rgb, sat, gain) {
  const lum = 0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2];
  return [
    Math.min(1, Math.max(0, (lum + (rgb[0] - lum) * sat) * gain)),
    Math.min(1, Math.max(0, (lum + (rgb[1] - lum) * sat) * gain)),
    Math.min(1, Math.max(0, (lum + (rgb[2] - lum) * sat) * gain)),
  ];
}

// One wall color in linear working space, by priority: a per-slot override
// (`debrisSlotColors`) wins outright and skips the tint lift — its authored
// triple is already saturated; registry-first families (body rocks, TNT
// likes, portal) read their authored palette; everything else reads the
// measured texel (via the injected `measure`, browser only) with the
// registry as fallback. Null without an id and no override (gray fallback
// downstream). `measure` stays injected so this module never touches the
// DOM/textures: headless callers pass null and read the registry.
export function tintFor(id, srgbOverride = null, measure = null) {
  if (id == null && !srgbOverride) return null;
  const c = srgbOverride ?? (debrisUsesRegistry(id) ? BLOCK_DEBRIS_COLORS[id] : ((measure ? measure(id) : null) ?? BLOCK_DEBRIS_COLORS[id]));
  if (!c) return null;
  // Self-lit families sit on their emissive floor (0.9, like their materials).
  const m = debrisIsUnlit(id) ? 0.9 : 1;
  const rgb = [srgbToLinear(c[0]) * m, srgbToLinear(c[1]) * m, srgbToLinear(c[2]) * m];
  if (srgbOverride) return rgb;
  const rule = BODY_ROCK_IDS.has(id) ? DEBRIS_TINT.body : DEBRIS_TINT.normal;
  return vividLinear(rgb, rule.sat, rule.gain);
}

// The one read-before-clear rule for per-cell looks: a bloom throws its
// petal hues, a glowstone its own variant's bright triple. Every break
// path (hand, blast, carve, pine) reads this before clearing the cell's
// variant state and journals the result on the slot; ordinary blocks
// carry no override and resolve through measurement/registry instead.
export function debrisSlotColors(id, x, y, z) {
  if (id === FLOWER) return { color: null, colors: flowerPetalColors(x, y, z) };
  if (id === GLOWSTONE) return { color: glowVariantColor(glowVariantAt(x, y, z)), colors: null };
  return { color: null, colors: null };
}

// Per-slot tints for the debris: a slot's own color override (glowstone
// variant) wins, else its own destroyed wall id. Parallel to the slots.
export function faceTints(slots, measure = null) {
  const out = [];
  for (const f of slots) {
    out.push(tintFor(f.id, f.color ?? null, measure));
    if (out.length >= 384) break;
  }
  return out;
}

// The shipped look, fixed: every break plans with this one spec. The
// multipliers are baked instead of runtime knobs, so the planner has a
// single input and no debug readout.
export const DEBRIS_SPEC = Object.freeze({ density: 4, spread: 0.3, life: 1.5, size: 0.3 });

// Per-cause shaping: cubes per broken block, cube lifetime, spawn-ball
// radius, throw and cube size. Count always scales with the broken volume,
// then clamps to the event cap so a mega pool reads as dense as a fast
// carve tick, not as a freeze. Carve reads as a piercing gush: chunky
// shards kicked hard off the wall normal, low upward float, short life so
// the pool turns over into a continuous jet instead of a glued cloud.
export const DEBRIS_CAUSES = {
  break: { perCube: 10, life: 1.2, radius: 1.0 },
  blast: { perCube: 2, life: 1.6, radius: 2.5 },
  carve: { perCube: 4, life: 0.75, radius: 1.0, spread: 1.6, size: 1.8, kick: 34, up: 3 },
  pine: { perCube: 6, life: 1.0, radius: 0.8 },
};
// The shipped upward float every cause inherits unless it names its own:
// the wall gush overrides it low so shards leave sideways instead of rising.
export const DEBRIS_UP = 14;
// The old boost-speed look the carve gush was tuned at (FLY x 6). The shards
// always recede at this speed in the vessel frame, so the gush reads the
// same at any flight speed.
export const CARVE_REF_SPEED = 60;
// Shared vessel-speed read for the carve policy below: a finite speed, or
// NaN for a missing/invalid emitter — both consumers floor on NaN.
function carveSpeed(vel) {
  if (!vel) return NaN;
  const speed = Math.hypot(vel[0], vel[1], vel[2]);
  return Number.isFinite(speed) ? speed : NaN;
}
// Vessel-frame recede: the local base velocity that makes a shard fall
// behind at `refSpeed` while the vessel moves along `vel`. Null for a still
// or invalid emitter (no direction to recede along).
export function carveRecedeVel(vel, refSpeed = CARVE_REF_SPEED) {
  const speed = carveSpeed(vel);
  if (!(speed > 1e-9)) return null;
  const k = -refSpeed / speed;
  return [vel[0] * k, vel[1] * k, vel[2] * k];
}
// Vessel-frame life ramp: slow flight reads a thinner lingering cloud, full
// speed the whole gush. Linear from 0.6 at rest to 1.0 at `refSpeed`, so the
// liftoff crawl never stacks ninety frames of shards in one spot while the
// max-speed crossing keeps its perfect trails. Floor for a still or invalid
// emitter.
export function carveLifeScale(vel, refSpeed = CARVE_REF_SPEED) {
  if (!(refSpeed > 0)) return 0.6;
  const speed = carveSpeed(vel);
  if (!(speed >= 0)) return 0.6;
  return 0.6 + 0.4 * Math.min(speed / refSpeed, 1);
}
export const DEBRIS_EVENT_MAX = 768;
export const DEBRIS_SLOT_MAX = 192;
export const DEBRIS_FRAME_MAX = 1536;
// The hand path emits every tick a stroke is held: cap it to a
// pool-sustainable trickle (light taps never reach it), so a long chain
// reads as a continuous thin cloud instead of saturate-and-gap. 32 cubes
// a tick never fills the pools (32 x worst-case life < 4608 slots, with
// margin past the jitter tail), so every tick emits, every cube lives its
// full life, zero gaps.
export const HAND_TICK_MAX = 32;
let debrisFrameBudget = DEBRIS_FRAME_MAX;
// Carve token bucket: sustained straight flight demands ~768 cubes a frame
// against ~85 a frame of pool turnover, so uncapped emission saturates the
// pools in ~10 frames and then fires in cohorts (~1 s of nothing, ~0.5 s of
// sparse puffs). The bucket sustains density/2 a frame per meter of shaft at
// the 0.7 life (0.7 x 1.5 x 1.15 jitter = 73 frames ≈ 584 slots, well under
// one family of 3840 with margin for hand/blast lots) — while a full 768
// burst still fires at once when the pool is empty (liftoff column). Steady
// flight reads as a continuous gush instead of saturate-and-gap.
export const CARVE_BURST = 768;
let carveBucket = CARVE_BURST;
// Shaft-length flow scale (set per frame by the rocket runtime): the sustain
// refills density/2 × scale, so debris density reads per meter carved
// instead of per frame — a 600 b/s void crossing keeps the same gush per
// meter as the 60 b/s overworld cruise. Capped small; the emitter fits to
// the free pool capacity first (see emitDebris), so excess thins instead of
// cohorting into emit-nothing gaps.
let carveFlowScale = 1;
export function setCarveFlowScale(k) {
  carveFlowScale = Math.max(1, Math.min(10, Math.floor(k) || 1));
}
export function resetDebrisFrame() {
  debrisFrameBudget = DEBRIS_FRAME_MAX;
  carveBucket = Math.min(CARVE_BURST, carveBucket + Math.round(CARVE_TUNE.density / 2) * carveFlowScale);
}
export function takeDebrisBudget(n) {
  const take = Math.max(0, Math.min(n, debrisFrameBudget));
  debrisFrameBudget -= take;
  return take;
}
export function takeCarveBudget(n) {
  const take = Math.max(0, Math.min(n, carveBucket));
  carveBucket -= take;
  return take;
}

// Pure plan: thin the slots, scale the count, resolve colors. Returns null
// when density is off or nothing broke — the caller spawns nothing.
// `total` is the true broken count (the recorder only keeps a capped subset,
// so the count scales with the volume, not the sample). `measure` is the
// browser texel reader (null headless).
export function planDebris(slots, o = {}) {
  const { cause = "break", total = slots.length, measure = null, lifeScale = 1 } = o;
  const spec = DEBRIS_SPEC;
  if (spec.density <= 0 || total <= 0 || !slots.length) return null;
  const shape = DEBRIS_CAUSES[cause] ?? DEBRIS_CAUSES.break;
  // Multi-color slots (a multicolor bloom throws one cube cloud per petal
  // hue): expand to one entry per color before thinning, so every hue keeps
  // a share of the centers. `total` stays the true broken-cell count, so
  // the cube budget never scales with the hues.
  const flat = [];
  for (const s of slots) {
    if (s.colors?.length > 1) {
      for (const color of s.colors) flat.push({ x: s.x, y: s.y, z: s.z, id: s.id ?? null, c: s.c, n: s.n, color });
    } else if (s.colors?.length === 1) {
      flat.push({ ...s, color: s.colors[0] });
    } else flat.push(s);
  }
  // Stride-thin to the cap so the oldest and newest breaks both keep a
  // share (same rule as the carve face thin).
  let thin = flat;
  while (thin.length > DEBRIS_SLOT_MAX) thin = thin.filter((_, i) => i % 2 === 0);
  const count = Math.min(DEBRIS_EVENT_MAX, Math.max(1, Math.round(total * shape.perCube * spec.density)));
  const centers = thin.map((s) => s.c ?? [s.x + 0.5, s.y + 0.5, s.z + 0.5]);
  const dirs = thin.map((s) => s.n ?? null);
  const colors = faceTints(thin, measure);
  const ids = thin.map((s) => s.id ?? null);
  // The carve throw reads the tune object (fixed values == the registry row
  // above), every other cause is untouched.
  const tuned = cause === "carve";
  const speed = tuned ? 1.6 * CARVE_TUNE.energy : (shape.spread ?? spec.spread);
  const size = tuned ? CARVE_TUNE.size : (shape.size ?? spec.size);
  const kick = tuned ? 34 * CARVE_TUNE.energy : (shape.kick ?? 0);
  const up = shape.up ?? DEBRIS_UP;
  const life = (tuned ? CARVE_TUNE.life : shape.life) * spec.life * lifeScale;
  return { centers, dirs, colors, ids, count, life, radius: shape.radius, speed, size, kick, up };
}

// Even spread: fewer cubes than centers still cover the whole broken area
// (stride) instead of only its head (prefix). Returns null when no
// thinning is needed. Pure, headless-tested.
export function stridePick(n, count) {
  if (n <= count || count <= 0) return null;
  const out = [];
  const stride = n / count;
  for (let k = 0; k < count; k++) out.push(Math.min(n - 1, Math.floor(k * stride)));
  return out;
}

// Break recorder: every destruction path (hand tap, hold-chain, blast tier,
// rocket carve, pine overwrite) journals its cleared cells here, tagged by
// cause. The main loop drains the journal once per frame into the emitter,
// so debris is one per-frame concern — no per-source journals, no scoped
// samplers, no try/finally around carve sections. Past the per-cause cap
// the sample stride-replaces deterministically while `total` keeps scaling
// the cube count with the true broken volume.
const RECORD_MAX = 256;
const breakRecords = new Map();
export function recordBreak(x, y, z, id, o = {}) {
  const cause = o.cause ?? "break";
  let rec = breakRecords.get(cause);
  if (!rec) {
    rec = { cells: [], total: 0 };
    breakRecords.set(cause, rec);
  }
  rec.total++;
  const cell = { x, y, z, id: id ?? null };
  if (o.c !== undefined) cell.c = o.c;
  if (o.n !== undefined) cell.n = o.n;
  if (o.color != null) cell.color = o.color;
  if (o.colors != null) cell.colors = o.colors;
  const c = rec.cells;
  if (c.length < RECORD_MAX) {
    c.push(cell);
    return;
  }
  if (rec.total % 64 === 0) c[((rec.total / 64) | 0) % RECORD_MAX] = cell;
}
// Drain every cause's journal: [{ cause, cells, total }], in insertion
// order. The caller emits each lot through the same per-cause shaping as
// the planner.
export function drainBreaks() {
  if (!breakRecords.size) return null;
  const out = [];
  for (const [cause, rec] of breakRecords) {
    if (rec.cells.length) out.push({ cause, cells: rec.cells, total: rec.total });
  }
  breakRecords.clear();
  return out.length ? out : null;
}
// Drop the journalled cells without emitting (pause, world reset).
export function clearBreaks() {
  breakRecords.clear();
}
