// Unified snow/dress zone on planets (three-free, node direct): garlands
// only inside a body's snow cylinder (cap surface plus the air above and
// around it, never below the cap), per-body star gate, planet-tinted snow.
import assert from "node:assert";
import { DIRT, AIR } from "../../../src/core/blocks.js";
import { setDimension, resetWorld, setBlock, getBlock } from "../../../src/core/store.js";
import {
  setPlanetSeed, bodySpecs, snowZoneContains, snowZoneBodyAt, snowRgbFor,
} from "../../../src/world/planets.js";
import { generateBody } from "../../../src/world/moon.js";
import { MOON_SURFACE_Y } from "../../../src/world/moon.js";
import {
  pineBodyGate, pickPineDims, pineStartGrowth, tickPineGrowths,
  pineGrowthsPending, takeCompletedPines, PINE_BODY_MAX_M,
} from "../../../src/world/pines.js";
import {
  registerDress, tickDress, takeDressDirtySoils, resetDress, setDressSeed,
  refreshDressStars, starBodies, hasMoonStar,
} from "../../../src/world/dress.js";
import {
  snowFieldTarget, snowGatedTargetBody, snowFieldTargetBody,
  snowAltitudeFade, snowAltitudeFadeBody,
} from "../../../src/fx/snowfade.js";

setDimension("over");
setPlanetSeed(7);
setDressSeed(7);
resetWorld("over");
resetDress();

// First shell planet, generated like the Moon via the shared builders.
const spec = bodySpecs(7)[1];
assert.ok(spec.key !== "moon", "first shell body is a planet");
generateBody(spec, 7, setBlock, getBlock);

// Soil hunt: cap rock at the top with air above, near the center.
let SX = null, SZ = null;
for (let r = 0; r < 24 && SX === null; r++) {
  for (let dx = -r; dx <= r && SX === null; dx++) {
    for (let dz = -r; dz <= r && SX === null; dz++) {
      if (Math.max(Math.abs(dx), Math.abs(dz)) !== r) continue;
      const x = spec.cx + dx, z = spec.cz + dz;
      if (getBlock(x, spec.top, z) === spec.rock && getBlock(x, spec.top + 1, z) === AIR) {
        SX = x; SZ = z;
      }
    }
  }
}
assert.ok(SX !== null, "planet cap soil found");
const SY = spec.top + 1;

// 1. Zone geometry: surface + above/around in, below-cap and far out.
assert.equal(snowZoneContains(spec, SX, SY, SZ), true, "cap soil in the zone");
assert.equal(snowZoneContains(spec, SX, spec.top + 100, SZ), true, "zone reaches the fade top");
assert.equal(snowZoneContains(spec, SX, spec.top - 1, SZ), false, "below the cap excluded");
assert.equal(snowZoneContains(spec, SX, spec.top - 5, SZ), false, "inside the disc excluded");
assert.equal(snowZoneContains(spec, SX, spec.top + 101, SZ), false, "above the zone excluded");
assert.equal(snowZoneContains(spec, spec.cx + spec.r + 26, SY, spec.cz), false, "past the rim excluded");
assert.equal(snowZoneContains(spec, spec.cx + spec.r + 25, SY, spec.cz), true, "rim edge included");
assert.equal(snowZoneBodyAt(SX, SY, SZ)?.key, spec.key, "soil resolves to its planet");
assert.equal(snowZoneBodyAt(SX, spec.top - 5, SZ), null, "under-disc soil resolves nowhere");
assert.equal(pineBodyGate(SX, SY, SZ), true, "planet soil gated in");
assert.equal(pineBodyGate(SX, spec.top - 5, SZ), false, "under-disc soil gated out");

// 2. Moon wrappers stay identical to the body-parameterized core.
const S = MOON_SURFACE_Y;
assert.equal(snowAltitudeFadeBody(S, S), snowAltitudeFade(S), "entry ramp parity");
assert.equal(snowFieldTargetBody(S + 50, 0, S), snowFieldTarget(S + 50, 0), "field target parity");
assert.equal(snowGatedTargetBody(S, S, 0, 2), snowFieldTarget(S, 0), "moon gate opens on stars");
assert.equal(snowGatedTargetBody(S, S, 0, 0), 0, "moon gate shut starless");

// 3. Snow tint: white Moon, lightened planet water.
assert.deepEqual(snowRgbFor({ key: "moon" }), [1, 1, 1], "moon snow stays white");
const tint = snowRgbFor(spec);
assert.equal(tint.length, 3, "planet tint is a triple");
for (let i = 0; i < 3; i++) {
  const w = spec.waterRgb[i] / 255;
  assert.ok(tint[i] > w && tint[i] <= 1, `channel ${i} lightened toward white`);
}

// 4. A real dressed pine on the planet: body recorded, star counted per body.
const lcg = (s) => () => (s = (s * 1664525 + 1013904223) >>> 0) / 4294967296;
for (let i = 0; i < 20; i++) {
  const d = pickPineDims(SX, SY, SZ, "test", "over", lcg(900 + i));
  assert.ok(!d || d.m <= PINE_BODY_MAX_M, "planet crown within body max");
}
setBlock(SX, SY, SZ, DIRT);
const dims = pickPineDims(SX, SY, SZ, "test", "over", lcg(1234));
assert.ok(dims, "planet crown fits");
assert.ok(pineStartGrowth("over", SX, SY, SZ, dims), "planet growth starts");
let t = 0;
while (pineGrowthsPending("over") && t++ < 30000) tickPineGrowths(1 / 60, "over");
assert.equal(pineGrowthsPending("over"), 0, "planet growth completes");
assert.equal(takeCompletedPines("over").length, 1, "one planet crown drained");
const entry = registerDress("over", SX, SY, SZ, dims.m, dims.e);
assert.ok(entry, "planet pine dresses");
assert.equal(entry.body, spec.key, "entry records its planet");
assert.equal(takeDressDirtySoils("over").all, true, "register dirties");
tickDress(2, "over");
refreshDressStars("over");
assert.equal(entry.star, true, "planet star shows");
const stars = starBodies("over");
assert.equal(stars.get(spec.key), 1, "planet star counted on its body");
assert.equal(stars.get("moon") ?? 0, 0, "moon stays starless");
assert.equal(hasMoonStar("over"), false, "planet pine never snows the Moon");

// 5. Per-body gate on the planet cap: stars open it, height/rim thin it.
assert.ok(snowGatedTargetBody(spec.top, spec.top, 0, 1) > 0, "planet snow falls on stars");
assert.equal(snowGatedTargetBody(spec.top, spec.top, 0, 0), 0, "planet snow shut starless");
assert.equal(snowGatedTargetBody(spec.top, spec.top + 200, 0, 4), 0, "planet gate thins with height");

console.log("PASS dress planets");
