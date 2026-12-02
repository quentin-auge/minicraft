// Flower looks, drawn once at placement, never on rebuild. Each placed
// flower rolls a random variant (weighted like FLOWER_VARIANTS) and a random
// Y orientation, stored per block per dimension — the mesher only reads
// them back, so a chunk rebuild never reshuffles a flower's look.
// Three-free (plain maps) so worldgen and the headless harness can use it;
// geometries stay in `render/flowers.js`.
import { key } from "../core/store.js";
import { dim } from "../core/store.js";
import { hash2 } from "../core/noise.js";

// Variant weights, in FLOWER_VARIANTS order (the multicolor entry weighs 2).
// Kept here so the draw stays three-free; update both if the registry gains,
// loses, or reweights a variant.
const FLOWER_WEIGHTS = [1, 1, 1, 1, 1, 1, 2];
const WEIGHT_SUM = FLOWER_WEIGHTS.reduce((a, w) => a + w, 0);

export const FLOWER_VARIANT_COUNT = FLOWER_WEIGHTS.length;

function makeMaps() {
  return new Map();
}

// Variant + angle per flower block, kept per dimension.
import { DIMENSION_KEYS } from "../core/store.js";
const fromKeys = (make) => Object.fromEntries(DIMENSION_KEYS.map((k) => [k, make()]));
const flowerVariants = fromKeys(() => makeMaps());
const flowerAngles = fromKeys(() => makeMaps());

// World seed for deterministic draws (set per world; defaults to 1 so the
// headless harness stays stable). Every draw is hash2(coords, seed+salt).
let flowerSeed = 1;
export function setFlowerSeed(s) {
  flowerSeed = s | 0;
}

function rollVariant(x, z) {
  let r = hash2(x, z, flowerSeed + 9101) * WEIGHT_SUM;
  for (let v = 0; v < FLOWER_WEIGHTS.length; v++) {
    if (r < FLOWER_WEIGHTS[v]) return v;
    r -= FLOWER_WEIGHTS[v];
  }
  return FLOWER_WEIGHTS.length - 1;
}

export function noteFlowerPlace(x, y, z) {
  const k = key(x, y, z);
  flowerVariants[dim].set(k, rollVariant(x, z));
  flowerAngles[dim].set(k, hash2(x, z, flowerSeed + 9102) * Math.PI * 2);
}

// Exact-look write (a vessel stamping back its own flowers, mirroring
// noteGlowstonePlaceShared): stores the given variant + angle instead of
// rolling, so a round trip never reshuffles a bloom.
export function noteFlowerPlaceShared(x, y, z, v, a) {
  const k = key(x, y, z);
  flowerVariants[dim].set(k, v);
  flowerAngles[dim].set(k, a);
}

// Petal hues per variant, 0..1 sRGB triples in FLOWER_VARIANTS order (the
// multicolor entry holds all eight quadrant hues). Mirrors the 0..255
// `petals` in render/flowers.js — update both if the registry gains, loses,
// or repaints a variant (same convention as FLOWER_WEIGHTS above).
const FLOWER_PETAL_COLORS = [
  [[232, 30, 52]],
  [[56, 106, 252]],
  [[248, 188, 16]],
  [[16, 204, 186]],
  [[252, 112, 10]],
  [[176, 66, 250]],
  [[232, 30, 52], [252, 112, 10], [248, 188, 16], [78, 210, 64], [16, 204, 186], [56, 106, 252], [176, 80, 250], [252, 90, 196]],
];

// The petal color(s) of the placed bloom: one triple for the six single-hue
// variants, all eight for the multicolor one — so debris throws the
// flower's own hues instead of the generic yellow icon. Missing entries
// fall back to variant 0, like the mesher reads.
export function flowerPetalColors(x, y, z) {
  const v = flowerVariantAt(x, y, z);
  const hues = FLOWER_PETAL_COLORS[v] ?? FLOWER_PETAL_COLORS[0];
  return hues.map(([r, g, b]) => [r / 255, g / 255, b / 255]);
}

// Pure reads for the mesher: missing entries fall back to variant 0 / angle
// 0 instead of rolling, so rebuilds never compute anything.
export function flowerVariantAt(x, y, z) {
  const v = flowerVariants[dim].get(key(x, y, z));
  return v === undefined ? 0 : v;
}

export function flowerAngleAt(x, y, z) {
  const a = flowerAngles[dim].get(key(x, y, z));
  return a === undefined ? 0 : a;
}

export function clearFlowerAt(x, y, z) {
  const k = key(x, y, z);
  flowerVariants[dim].delete(k);
  flowerAngles[dim].delete(k);
}

// New worlds never inherit another world's looks. Regenerate dimensions
// (End, TNT) drop only their own entry on every entry (see clearFlowerDim):
// retain dimensions keep theirs across trips.
export function clearFlowerDim(name = dim) {
  flowerVariants[name]?.clear();
  flowerAngles[name]?.clear();
}

export function resetFlowerMemory() {
  for (const name of DIMENSION_KEYS) clearFlowerDim(name);
}
