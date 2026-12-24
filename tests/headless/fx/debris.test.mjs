// Unified debris emission: the planner scales cubes with the broken
// volume under one set of budgets, whatever broke the blocks. Three-free,
// node-direct.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  DEBRIS_CAUSES, DEBRIS_EVENT_MAX, DEBRIS_SLOT_MAX, DEBRIS_FRAME_MAX,
  DEBRIS_SPEC, DEBRIS_UP, CARVE_REF_SPEED, carveRecedeVel, carveLifeScale,
  resetDebrisFrame, takeDebrisBudget, takeCarveBudget,
  CARVE_BURST,
  vividLinear, tintFor, faceTints, debrisSlotColors,
  planDebris, recordBreak, drainBreaks, clearBreaks,
} from "../../../src/fx/debris.js";
import { srgbToLinear, DEBRIS_TINT } from "../../../src/core/blocks.js";
import { flowerPetalColors, noteFlowerPlace, FLOWER_VARIANT_COUNT } from "../../../src/world/flowers.js";
import { glowVariantAt, glowVariantColor, noteGlowstonePlace } from "../../../src/world/glowstone.js";

const STONE = 3, TNT = 10, MOON = 19, GLOWSTONE = 20, FLOWER = 11;
const near = (a, b) => Math.abs(a - b) < 1e-9;

// --- shipped spec: one fixed look, no runtime knobs --------------------
{
  assert.deepEqual(DEBRIS_SPEC, { density: 4, spread: 0.3, life: 1.5, size: 0.3 }, "the shipped spec reads max/0.3/1.5/0.3");
  assert.ok(Object.isFrozen(DEBRIS_SPEC), "the spec is immutable");
  console.log("PASS debris-spec");
}

// --- frame budget: cubes drop, never queue ----------------------------------
{
  resetDebrisFrame();
  assert.equal(takeDebrisBudget(100), 100, "the budget pays out");
  assert.equal(takeDebrisBudget(DEBRIS_FRAME_MAX), DEBRIS_FRAME_MAX - 100, "the budget caps at the frame max");
  assert.equal(takeDebrisBudget(1), 0, "an empty budget pays nothing, never negative");
  resetDebrisFrame();
  assert.equal(takeDebrisBudget(DEBRIS_FRAME_MAX + 1), DEBRIS_FRAME_MAX, "one frame holds one frame of cubes");
  resetDebrisFrame();
  console.log("PASS debris-budget");
}

// --- carve token bucket: burst whole, then sustain ----------------------------
{
  // Sustained straight flight demands ~768 cubes a frame against ~85 a frame
  // of turnover on 3840 slots per family (a straight Moon crossing is all
  // unlit rock): the bucket caps the draw so the pools never saturate into
  // emit-nothing cohorts. The refill reads the tune density (density/2 per
  // meter of shaft, times the flow scale).
  const { CARVE_TUNE } = await import("../../../src/fx/rocketfx.js");
  const refill = () => Math.round(CARVE_TUNE.density / 2);
  assert.equal(refill() * Math.ceil(0.7 * 1.5 * 1.15 * 60), 8 * 73, "the tuned sustain fits one family with wide margin");
  assert.ok(refill() * Math.ceil(0.7 * 1.5 * 1.15 * 60) < 3840, "tuned carve never fills a family pool alone");
  resetDebrisFrame();
  assert.equal(takeCarveBudget(CARVE_BURST), CARVE_BURST, "a full bucket bursts whole (liftoff column)");
  assert.equal(takeCarveBudget(1), 0, "an empty bucket pays nothing, never negative");
  resetDebrisFrame();
  assert.equal(takeCarveBudget(CARVE_BURST + 1), refill(), "past the burst only the sustain refills");
  resetDebrisFrame();
  resetDebrisFrame();
  assert.equal(takeCarveBudget(CARVE_BURST + 1), refill() * 2, "the sustain accrues per frame up to the burst cap");
  for (let i = 0; i < 100; i++) resetDebrisFrame();
  assert.equal(takeCarveBudget(CARVE_BURST + 1), CARVE_BURST, "the bucket never accrues past the burst cap");
  console.log("PASS debris-carve-bucket");
}

// --- carve flow scale: density per meter, not per frame -------------------
{
  const { setCarveFlowScale } = await import("../../../src/fx/debris.js");
  const { CARVE_TUNE: TUNE } = await import("../../../src/fx/rocketfx.js");
  const r = () => Math.round(TUNE.density / 2);
  resetDebrisFrame();
  takeCarveBudget(CARVE_BURST); // empty the bucket
  setCarveFlowScale(4);
  resetDebrisFrame();
  assert.equal(takeCarveBudget(r() * 4 + 1), r() * 4, "the sustain refills scaled by the shaft length");
  setCarveFlowScale(99);
  resetDebrisFrame();
  takeCarveBudget(CARVE_BURST);
  setCarveFlowScale(1);
  resetDebrisFrame();
  assert.equal(takeCarveBudget(r() + 1), r(), "back to one the cruise refills single");
  console.log("PASS debris-carve-flow-scale");
}

// --- plan: proportional, capped, per-cause ----------------------------------
{
  const slots = [{ x: 0, y: 0, z: 0, id: STONE }];
  const one = planDebris(slots, { cause: "break" });
  assert.equal(one.count, DEBRIS_CAUSES.break.perCube * DEBRIS_SPEC.density, "one broken block reads per-cause cubes at the shipped density");
  assert.equal(one.life, DEBRIS_CAUSES.break.life * DEBRIS_SPEC.life, "hand cubes hang briefly");
  assert.equal(one.radius, DEBRIS_CAUSES.break.radius, "hand cubes spawn tight");
  assert.equal(one.speed, DEBRIS_SPEC.spread, "the shipped spread drives the throw");
  assert.equal(one.size, DEBRIS_SPEC.size, "the shipped size drives the cubes");
  assert.deepEqual(one.centers, [[0.5, 0.5, 0.5]], "plain cells center on the voxel");
  assert.equal(one.colors.length, 1, "one color per slot");
  assert.deepEqual(one.ids, [STONE], "ids ride parallel for the pool routing");

  const many = Array.from({ length: 100 }, (_, i) => ({ x: i, y: 0, z: 0, id: STONE }));
  const blast = planDebris(many, { cause: "blast", total: 10000 });
  assert.equal(blast.count, Math.min(DEBRIS_EVENT_MAX, 10000 * DEBRIS_CAUSES.blast.perCube * DEBRIS_SPEC.density), "blast count scales with the true volume, not the sample");
  assert.ok(blast.centers.length <= DEBRIS_SLOT_MAX, "slots thin to the cap");
  assert.ok(blast.count <= DEBRIS_EVENT_MAX, "events clamp to the pool depth");

  assert.equal(planDebris([], { cause: "break" }), null, "no slots plans nothing");
  assert.equal(planDebris(slots, { cause: "break", total: 0 }), null, "no volume plans nothing");

  const pine = planDebris(slots, { cause: "pine" });
  assert.equal(pine.life, DEBRIS_CAUSES.pine.life * DEBRIS_SPEC.life, "pine keeps its own life");
  const { CARVE_TUNE: TUNE } = await import("../../../src/fx/rocketfx.js");
  const carve = planDebris(slots, { cause: "carve" });
  assert.equal(carve.count, DEBRIS_CAUSES.carve.perCube * DEBRIS_SPEC.density, "carve keeps its per-face budget");
  assert.equal(carve.radius, 1.0, "carve spawns tight to the shaft wall");
  assert.equal(carve.speed, 1.6 * TUNE.energy, "carve gushes at the tune spread");
  assert.equal(carve.size, TUNE.size, "carve reads the tune size");
  assert.equal(carve.kick, 34 * TUNE.energy, "carve kicks at the tune energy");
  assert.equal(carve.up, DEBRIS_CAUSES.carve.up, "carve keeps its low upward float");
  assert.ok(carve.up < DEBRIS_UP, "the wall gush rises less than the shipped float");
  assert.equal(one.up, DEBRIS_UP, "other causes inherit the shipped upward float");
  assert.deepEqual(carve.dirs, [null], "plain cells carry no normal");
  const unknown = planDebris(slots, { cause: "nope" });
  assert.equal(unknown.count, DEBRIS_CAUSES.break.perCube * DEBRIS_SPEC.density, "unknown causes read the hand shape");

  const custom = [{ x: 1, y: 2, z: 3, id: STONE, c: [1.1, 2.2, 3.3], n: [0, 1, 0], color: [0.1, 0.2, 0.3] }];
  const p = planDebris(custom, { cause: "carve" });
  assert.deepEqual(p.centers, [[1.1, 2.2, 3.3]], "carve slots keep their true face positions");
  assert.deepEqual(p.dirs, [[0, 1, 0]], "carve slots keep their face normals");
  assert.deepEqual(p.colors, [[0.1, 0.2, 0.3].map(srgbToLinear)], "per-slot overrides win");
  console.log("PASS debris-plan");
}

// --- carve throw reads the fixed tune -------------------------------------
{
  const { CARVE_TUNE } = await import("../../../src/fx/rocketfx.js");
  assert.deepEqual({ ...CARVE_TUNE }, { distance: 12, density: 16, energy: 1, size: 1.5, life: 0.7 }, "the tune ships the fixed look");
  assert.ok(Object.isFrozen(CARVE_TUNE), "the tune is frozen: no live knobs");
  const tuneSlots = [{ x: 0, y: 0, z: 0, id: STONE }];
  const hot = planDebris(tuneSlots, { cause: "carve" });
  assert.equal(hot.kick, 34, "fixed energy reads the registry kick");
  assert.equal(hot.speed, 1.6, "fixed energy reads the registry spread");
  assert.equal(hot.size, 1.5, "fixed size reads the registry cubes");
  assert.equal(hot.life, 0.7 * DEBRIS_SPEC.life, "fixed life reads the registry lifetime");
  console.log("PASS debris-carve-tune");
}

// --- vessel-frame carve recede: the shards fall behind at 60 b/s ------------
{
  assert.equal(CARVE_REF_SPEED, 60, "the carve look is tuned at the old boost speed");
  assert.equal(carveRecedeVel(null), null, "no emitter, no recede");
  assert.equal(carveRecedeVel([0, 0, 0]), null, "a still emitter has no direction to recede along");
  assert.equal(carveRecedeVel([NaN, 0, 0]), null, "a NaN emitter is safe");
  assert.equal(carveRecedeVel([Infinity, 0, 0]), null, "an infinite emitter is safe");
  const slow = carveRecedeVel([0, 0, -30]);
  assert.ok(slow && near(slow[0], 0) && near(slow[1], 0) && near(slow[2], 60), "at 30 b/s the local recede is still 60");
  assert.ok(near(Math.hypot(slow[0], slow[1], slow[2]), 60), "the local recede is the reference speed");
  const fast = carveRecedeVel([0, 0, -300]);
  assert.ok(fast && near(fast[0], 0) && near(fast[1], 0) && near(fast[2], 60), "at 300 b/s the local recede is unchanged");
  assert.ok(near(-300 + fast[2], -240), "the world velocity grows with the vessel, the local one does not");
  const diag = carveRecedeVel([300, 0, 300]);
  assert.ok(diag, "a diagonal emitter recedes too");
  assert.ok(near(Math.hypot(diag[0], diag[1], diag[2]), 60), "the local recede is always 60");
  assert.equal(carveRecedeVel([0, 0, -300], 0)[2], 0, "a zero reference recedes nothing");
  console.log("PASS debris-carve-recede");
}

// --- vessel-frame life ramp: thin cloud slow, full gush fast ----------------
{
  assert.equal(carveLifeScale(null), 0.6, "no emitter reads the floor");
  assert.equal(carveLifeScale([0, 0, 0]), 0.6, "a still emitter reads the floor");
  assert.equal(carveLifeScale([NaN, 0, 0]), 0.6, "a NaN emitter is safe");
  assert.equal(carveLifeScale([0, 0, -30]), 0.8, "half the reference reads halfway up the ramp");
  assert.equal(carveLifeScale([0, 0, -60]), 1.0, "the reference reads the full gush");
  assert.equal(carveLifeScale([0, 0, -300]), 1.0, "past the reference the ramp clips");
  assert.equal(carveLifeScale([0, 0, -30], 30), 1.0, "a custom reference rescales the ramp");
  const slots = [{ x: 0, y: 0, z: 0, id: STONE }];
  const { CARVE_TUNE: LIFETUNE } = await import("../../../src/fx/rocketfx.js");
  const full = planDebris(slots, { cause: "carve" });
  const thin = planDebris(slots, { cause: "carve", lifeScale: 0.6 });
  assert.equal(full.life, LIFETUNE.life * DEBRIS_SPEC.life, "carve defaults to the tune life");
  assert.equal(thin.life, LIFETUNE.life * DEBRIS_SPEC.life * 0.6, "the planner honors the life scale");
  console.log("PASS debris-carve-life");
}

// --- multi-color slots: one cube cloud per hue, same cell --------------------
{
  const hues = [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
  const multi = planDebris([{ x: 5, y: 5, z: 5, id: FLOWER, colors: hues }], { cause: "break", total: 1 });
  // One broken flower still reads one block of cubes…
  assert.equal(multi.count, DEBRIS_CAUSES.break.perCube * DEBRIS_SPEC.density, "the count scales with cells, never hues");
  // …spread over one center per hue, each tinted with its own hue.
  assert.equal(multi.centers.length, 3, "one center per hue");
  assert.ok(multi.centers.every((c) => c[0] === 5.5 && c[1] === 5.5 && c[2] === 5.5), "every hue shares the cell");
  assert.deepEqual(multi.colors, hues.map((h) => vividLinear(h, DEBRIS_TINT.normal.sat, DEBRIS_TINT.normal.gain)), "each cube cloud reads its hue through the lift");
  assert.deepEqual(multi.ids, [FLOWER, FLOWER, FLOWER], "ids stay parallel to the expanded slots");
  // A single hue collapses to the plain override path.
  const single = planDebris([{ x: 0, y: 0, z: 0, id: FLOWER, colors: [[1, 0, 0]] }], { cause: "break" });
  assert.equal(single.centers.length, 1, "one hue reads as one slot");
  assert.deepEqual(single.colors, [vividLinear([1, 0, 0], DEBRIS_TINT.normal.sat, DEBRIS_TINT.normal.gain)], "the lone hue tints through the lift");
  // Recorder cells carry the hue set through to the frame flush.
  clearBreaks();
  recordBreak(1, 2, 3, FLOWER, { colors: hues });
  const lots = drainBreaks();
  assert.equal(lots.length, 1, "one cause lot drains");
  assert.equal(lots[0].total, 1, "one recorded cell reads as one broken block");
  assert.deepEqual(lots[0].cells[0], { x: 1, y: 2, z: 3, id: FLOWER, colors: hues }, "hue sets ride the record");
  console.log("PASS debris-multicolor");
}

// --- petal hues: the placed bloom's own colors --------------------------------
{
  assert.equal(FLOWER_VARIANT_COUNT, 7, "seven variants ship");
  // Deterministic draws (default seed): every variant resolves to unit
  // sRGB triples, singles to one hue, the multicolor to all eight.
  for (let x = 0; x < 64; x++) noteFlowerPlace(x, 1, 0);
  for (let x = 0; x < 64; x++) {
    const hues = flowerPetalColors(x, 1, 0);
    assert.ok(hues.length === 1 || hues.length === 8, `variant at x=${x} reads 1 or 8 hues`);
    for (const [r, g, b] of hues) {
      assert.ok(r >= 0 && r <= 1 && g >= 0 && g <= 1 && b >= 0 && b <= 1, "hues are unit sRGB triples");
    }
  }
  const seen = new Set();
  for (let x = 0; x < 64; x++) seen.add(flowerPetalColors(x, 1, 0).length);
  assert.ok(seen.has(8), "the multicolor variant shows up in the draw");
  // No placed bloom reads the generic yellow icon color.
  for (let x = 0; x < 64; x++) {
    for (const h of flowerPetalColors(x, 1, 0)) {
      assert.ok(!(h[0] === 1 && h[1] === 0.82 && h[2] === 0.25), "no hue is the fallback yellow");
    }
  }
  console.log("PASS debris-petals");
}

// --- tint: registry-first dark families, measured rest, overrides win ------
{
  assert.deepEqual(tintFor(null), null, "no id and no override reads null");
  assert.deepEqual(tintFor(99999), null, "unmapped ids stay null, gray fallback downstream");
  const tnt = tintFor(TNT);
  assert.ok(tnt[0] > tnt[1] && tnt[0] > 0.5, "tnt reads its vivid authored red");
  // Non-registry ids read the injected texel reader, registry as fallback.
  const measured = tintFor(STONE, null, () => [0.5, 0.5, 0.5]);
  assert.ok(Math.abs(measured[0] - 0.5) > 0.01, "the measured texel runs the vivid lift");
  const fell = tintFor(STONE);
  assert.deepEqual(fell, vividLinear([0.55, 0.55, 0.55].map((c) => {
    const l = c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
    return l;
  }), 1.2, 1.12), "without a reader the registry fills in");
  // Glowstone-style override: raw bright triple through the linear
  // conversion, but no vivid lift and no unlit floor.
  assert.deepEqual(tintFor(STONE, [0.1, 0.2, 0.3]), [0.1, 0.2, 0.3].map(srgbToLinear), "overrides skip the lift");
  assert.deepEqual(tintFor(MOON, [0.1, 0.2, 0.3]), [0.1, 0.2, 0.3].map((c) => srgbToLinear(c) * 0.9), "overrides keep the unlit floor");
  const moon = tintFor(MOON);
  assert.ok(moon[0] < 0.64 && moon[0] > 0.3, "moon reads its muted palette through the 0.9 floor");
  // No glowstone carve-out: without an override it lifts like every other id.
  assert.deepEqual(
    tintFor(GLOWSTONE, null, () => [0.5, 0.3, 0.2]),
    vividLinear([0.5, 0.3, 0.2].map((c) => srgbToLinear(c) * 0.9), 1.2, 1.12),
    "glowstone without override runs the vivid lift",
  );
  // Per-cell looks: one rule for every break path, read before the clear.
  noteFlowerPlace(7, 5, 5);
  assert.deepEqual(debrisSlotColors(FLOWER, 7, 5, 5), { color: null, colors: flowerPetalColors(7, 5, 5) }, "a bloom throws its petal hues");
  noteGlowstonePlace(8, 5, 5);
  assert.deepEqual(debrisSlotColors(GLOWSTONE, 8, 5, 5), { color: glowVariantColor(glowVariantAt(8, 5, 5)), colors: null }, "a stone throws its variant hue");
  assert.deepEqual(debrisSlotColors(STONE, 9, 5, 5), { color: null, colors: null }, "ordinary blocks carry no override");
  const faces = Array.from({ length: 500 }, () => ({ id: STONE }));
  assert.equal(faceTints(faces).length, 384, "per-slot tints cap too");
  assert.deepEqual(faceTints([{ id: null }]), [null], "null ids stay parallel");
  console.log("PASS debris-tint");
}

// --- recorder: capped per cause, counts true volume, drains once -----------
{
  clearBreaks();
  assert.equal(drainBreaks(), null, "an empty journal drains nothing");
  // Default cause is the hand break; causes keep insertion order.
  recordBreak(0, 0, 0, STONE);
  recordBreak(1, 0, 0, TNT, { cause: "blast" });
  const lots = drainBreaks();
  assert.deepEqual(lots.map((l) => l.cause), ["break", "blast"], "causes keep insertion order");
  assert.equal(lots[0].total, 1, "each cause counts its own cells");
  assert.equal(lots[0].cells[0].id, STONE, "the cell id rides the record");
  assert.equal(drainBreaks(), null, "draining empties the journal");

  // Past the per-cause cap the sample stays bounded while the total keeps
  // scaling with the true broken volume (deterministic replace on every
  // 64th record, no RNG).
  for (let i = 0; i < 400; i++) recordBreak(i, 0, 0, STONE, { cause: "blast" });
  const big = drainBreaks();
  assert.equal(big[0].total, 400, "the total keeps scaling past the cap");
  assert.equal(big[0].cells.length, 256, "the sample stays bounded");
  assert.ok(big[0].cells.some((c) => c.x === 319), "late volume replaces into the sample");

  // Per-cell overrides ride through (carve face positions + normals, glowstone color).
  recordBreak(1, 2, 3, STONE, { cause: "carve", c: [1.1, 2.2, 3.3], n: [0, 1, 0], color: [0.1, 0.2, 0.3] });
  const carve = drainBreaks()[0];
  assert.deepEqual(carve.cells[0], { x: 1, y: 2, z: 3, id: STONE, c: [1.1, 2.2, 3.3], n: [0, 1, 0], color: [0.1, 0.2, 0.3] }, "overrides ride the record");

  // clearBreaks drops without emitting (pause, world reset).
  recordBreak(0, 0, 0, STONE);
  clearBreaks();
  assert.equal(drainBreaks(), null, "clear drops the journal");
  console.log("PASS debris-recorder");
}

// --- voxel collision + spawn containment (pinned by source) ------------------
{
  const parts = readFileSync(fileURLToPath(new URL("../../../src/fx/particles.js", import.meta.url)), "utf8");
  const debrisSrc = readFileSync(fileURLToPath(new URL("../../../src/fx/debris.js", import.meta.url)), "utf8");
  assert.ok(parts.includes('} from "../core/store.js"'), "the backend reads voxels through the store");
  assert.ok(parts.includes("isSolid(Math.floor(nx), Math.floor(ny), Math.floor(nz))"), "every live cube probes its target cell once per frame");
  assert.ok(parts.includes("vel[i * 3] *= -0.3"), "the dominant axis reflects damped on a hit");
  assert.ok(parts.includes("vel[i * 3 + 1] *= 0.5"), "the other axes bleed off");
  assert.ok(parts.includes("if (pos[i * 3 + 1] < -100) continue;"), "parked cubes never integrate");
  assert.ok(parts.includes("pos: new Float32Array(n * 3)"), "each burst carries persistent positions");
  assert.ok(parts.includes("const pos = debris.pos, vel = debris.vel;"), "integration reads the arrays, never the matrices");
  assert.ok(parts.includes("py += 1;"), "a cube born inside rock nudges up out of it");
  assert.ok(parts.includes("debris.vel[idx * 3] = debris.vel[idx * 3 + 1] = debris.vel[idx * 3 + 2] = 0;"), "nowhere to go parks motionless off-world");
  assert.ok(parts.includes("scl: new Float32Array(n)"), "each burst carries a per-cube size");
  assert.ok(parts.includes("bounce: new Uint8Array(n)"), "each burst carries a wall-hit counter");
  assert.ok(parts.includes("size * (0.7 + Math.random() * 0.6)"), "spawned cubes vary around the tuned size");
  assert.ok(parts.includes("if (++debris.bounce[i] >= 3)"), "past three wall hits a cube parks instead of rattling");
  assert.ok(parts.includes("size: plan.size ?? 1"), "the emitter transits the planned size");
  assert.ok(parts.includes("kick: plan.kick ?? 0"), "the emitter transits the planned kick");
  assert.ok(parts.includes("dirs: multiDirs"), "the emitter forwards the face normals");
  assert.ok(parts.includes("export function setDebrisVesselBox(box)"), "the runtime owns the hull box");
  assert.ok(parts.includes("excludeVessel(px, py, pz)"), "spawns push out of the hull");
  assert.ok(parts.includes("const vex = excludeVessel(nx, ny, nz);"), "live cubes push out of the hull every frame");
  assert.ok(debrisSrc.includes("kick: 34"), "tuned carve kicks harder off its wall");
  assert.ok(debrisSrc.includes("up: 3"), "carve floats low so shards leave sideways");
  assert.ok(parts.includes("up: plan.up"), "the emitter transits the planned upward float");
  console.log("PASS debris-collision");
}

console.log("debris.test.mjs: ok");
