// Unified debris emission: the planner scales cubes with the broken
// volume under one set of budgets, whatever broke the blocks. Three-free,
// node-direct.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  DEBRIS_CAUSES, DEBRIS_EVENT_MAX, DEBRIS_SLOT_MAX, DEBRIS_FRAME_MAX,
  DEBRIS_SPEC, resetDebrisFrame, takeDebrisBudget,
  vividLinear, tintFor, faceTints,
  planDebris, recordBreak, drainBreaks, clearBreaks,
} from "../../../src/fx/debris.js";
import { srgbToLinear, DEBRIS_TINT } from "../../../src/core/blocks.js";
import { flowerPetalColors, noteFlowerPlace, FLOWER_VARIANT_COUNT } from "../../../src/world/flowers.js";

const STONE = 3, TNT = 10, MOON = 19, GLOWSTONE = 20, FLOWER = 11;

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
  const carve = planDebris(slots, { cause: "carve" });
  assert.equal(carve.count, DEBRIS_CAUSES.carve.perCube * DEBRIS_SPEC.density, "carve keeps its per-face budget");
  assert.equal(carve.radius, 2.24, "carve keeps its shipped spread");
  const unknown = planDebris(slots, { cause: "nope" });
  assert.equal(unknown.count, DEBRIS_CAUSES.break.perCube * DEBRIS_SPEC.density, "unknown causes read the hand shape");

  const custom = [{ x: 1, y: 2, z: 3, id: STONE, c: [1.1, 2.2, 3.3], color: [0.1, 0.2, 0.3] }];
  const p = planDebris(custom, { cause: "carve" });
  assert.deepEqual(p.centers, [[1.1, 2.2, 3.3]], "carve slots keep their true face positions");
  assert.deepEqual(p.colors, [[0.1, 0.2, 0.3].map(srgbToLinear)], "per-slot overrides win");
  console.log("PASS debris-plan");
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

  // Per-cell overrides ride through (carve face positions, glowstone color).
  recordBreak(1, 2, 3, STONE, { cause: "carve", c: [1.1, 2.2, 3.3], color: [0.1, 0.2, 0.3] });
  const carve = drainBreaks()[0];
  assert.deepEqual(carve.cells[0], { x: 1, y: 2, z: 3, id: STONE, c: [1.1, 2.2, 3.3], color: [0.1, 0.2, 0.3] }, "overrides ride the record");

  // clearBreaks drops without emitting (pause, world reset).
  recordBreak(0, 0, 0, STONE);
  clearBreaks();
  assert.equal(drainBreaks(), null, "clear drops the journal");
  console.log("PASS debris-recorder");
}

// --- voxel collision + spawn containment (pinned by source) ------------------
{
  const parts = readFileSync(fileURLToPath(new URL("../../../src/fx/particles.js", import.meta.url)), "utf8");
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
  console.log("PASS debris-collision");
}

console.log("debris.test.mjs: ok");
