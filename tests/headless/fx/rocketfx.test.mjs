// Rocket FX spec: the registry is well formed, the factor curves read the
// shipped numbers, the cloud and the shake stay linked, and the pure face
// finder reports the right walls, normals and positions — including the
// rule that the box's bottom face never reacts.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  ROCKET_FX_EFFECTS, ROCKET_FX_PALETTE, ROCKET_FX_CURVES,
  countdownFactor,
  ROCKET_FX_HALOS, ROCKET_FX_HALO_KEYS,
  ROCKET_FX_REACTOR_DIAMETERS, ROCKET_FX_DEFAULT_DIAMETER,
  ROCKET_FX_REACTOR_DEPTHS, ROCKET_FX_DEFAULT_DEPTH,
  ROCKET_FX_DEFAULT_MERGE,
  FX_LAYER_KINDS, FX_PLACES,
  fxScale, speedFactor, resolveLayer, validateRocketFx, exposedFaces,
  landingRingPoints, coneSpreadK, coneBaseMul,
  FEEL_RAMP_MAX, FEEL_RAMP_REF, FEEL_PUNCH_MAX, FEEL_ATTACK, FEEL_RELEASE, FEEL_SHIFT_MUL, fovFeelOffset, stepFeel,
  CARVE_TUNE, CARVE_IMPACT_VARIANTS, CARVE_IMPACT_VARIANT_ORDER, CARVE_IMPACT_VARIANT_DEFAULT,
} from "../../../src/fx/rocketfx.js";
import {
  BLOCK_DEBRIS_COLORS, BLOCK_DEBRIS_UNLIT, BODY_ROCK_IDS, srgbToLinear,
  DEBRIS_TINT, debrisIsUnlit, debrisUsesRegistry,
} from "../../../src/core/blocks.js";
import { glowVariantColor } from "../../../src/world/glowstone.js";

const near = (a, b) => Math.abs(a - b) < 1e-9;

// --- the registry ------------------------------------------------------------
{
  // The spec is self-consistent: every effect is well formed, every
  // layer names a renderer and a geometry the engine knows, and every
  // prop those read is present and finite.
  assert.deepEqual(validateRocketFx(), [], "the rocket FX spec validates");

  for (const [key, effect] of Object.entries(ROCKET_FX_EFFECTS)) {
    assert.equal(effect.key, key, `${key} carries its registry key`);
    assert.equal(typeof effect.label, "string");
    assert.ok(effect.label.length > 0, `${key} has a label`);
    assert.ok(Array.isArray(effect.layers), `${key} has a layer list`);
    assert.ok(effect.layers.length > 0, `${key} has layers`);
    if (effect.curve) assert.ok(effect.curve in ROCKET_FX_CURVES, `${key} names a known curve`);
    for (const layer of effect.layers) {
      assert.ok(layer.kind in FX_LAYER_KINDS, `${key}: the layer kind is known`);
      assert.ok(layer.place in FX_PLACES, `${key}: the layer place is known`);
    }
  }

  // The palette supplies the colour roles the layers point at.
  assert.equal(typeof ROCKET_FX_PALETTE.key, "string");
  assert.equal(typeof ROCKET_FX_PALETTE.flash, "number", "the palette has a flash colour");
  assert.ok(Array.isArray(ROCKET_FX_PALETTE.embers) && ROCKET_FX_PALETTE.embers.length > 0, "the palette has an ember palette");
  assert.equal(ROCKET_FX_PALETTE.dust.length, 3, "the palette has an rgb dust colour");
  for (const c of ROCKET_FX_PALETTE.embers) assert.equal(c.length, 3, "each ember colour is an rgb triple");

  // Every layer resolves to finite props at both ends of its curve and with
  // its ramp fully open — no NaN can reach the particle backend.
  for (const [key, effect] of Object.entries(ROCKET_FX_EFFECTS)) {
    const scales = effect.curve ? [fxScale(effect.curve, 0), fxScale(effect.curve, 1)] : [{}];
    for (const layer of effect.layers) {
      for (const scale of scales) {
        const props = resolveLayer(layer, { scale, ramp: 1, amount: 120 });
        for (const [prop, value] of Object.entries(props)) {
          if (typeof value !== "number") continue;
          assert.ok(Number.isFinite(value), `${key}.${layer.kind}: ${prop} resolves to a finite number`);
        }
          assert.ok(layer.kind === "flash" || props.count >= 1, `${key}.${layer.kind}: the count stays at least one`);
        }
      }
    }
}

// --- the factor curves ------------------------------------------------------
{
  // The blast grows with the rocket speed: counts 0.5 .. 1.5, sizes
  // 0.6 .. 1.4, with 1.0 / 1.0 at the cruise cap (half the reference).
  const still = fxScale("impact", 0);
  assert.ok(near(still.count, 0.5) && near(still.size, 0.6), "a standstill blast is the smallest");
  const cruise = fxScale("impact", 0.5);
  assert.ok(near(cruise.count, 1) && near(cruise.size, 1), "the cruise cap keeps the shipped look");
  const fast = fxScale("impact", 1);
  assert.ok(near(fast.count, 1.5) && near(fast.size, 1.4), "a max-speed dive is the biggest");
  const mid = fxScale("impact", 0.75);
  assert.ok(mid.count > cruise.count && mid.count < fast.count, "counts rise monotonically with speed");
  assert.ok(mid.size > cruise.size && mid.size < fast.size, "sizes rise monotonically with speed");

  // The touchdown: the cloud and the shake come out of one curve, so all
  // five peak together at the reference speed, and all five run straight
  // from nothing to their cap. Height and duration carry the violence: a
  // soft kiss barely lifts off the ground and dies at once.
  const soft = fxScale("landing", 0);
  assert.ok(near(soft.count, 0.05 * 1.0) && near(soft.size, 0.2 * 1.0), "a standstill touchdown barely puffs");
  assert.equal(soft.shake, 0, "a standstill touchdown does not shake");
  assert.equal(soft.height, 0, "a standstill touchdown hugs the ground");
  assert.ok(near(soft.duration, 0.4 * 1.0), "but even the softest puff outlives a spawn tick");
  const hard = fxScale("landing", 1);
  assert.ok(near(hard.count, 1.5 * 1.0), "the cloud peaks at the reference speed");
  assert.ok(near(hard.size, 1.15 * 1.0), "the grain peaks there too");
  assert.ok(near(hard.height, 1.0), "the envelope climbs past the tip");
  assert.ok(near(hard.duration, 1.0), "and the smoke hangs in the air");
  assert.ok(near(hard.shake, 0.5 * 1.0), "and the shake peaks with them");
  // The five factors are straight lines in the speed: the middle of the
  // curve is the mean of its ends.
  const half = fxScale("landing", 0.5);
  for (const factor of ["count", "size", "height", "duration", "shake"]) {
    assert.ok(near(half[factor], (soft[factor] + hard[factor]) / 2), `${factor} is linear in the speed`);
  }
  // The shake max stays well under the camera trauma cap: the landing
  // thuds without pinning the lens.
  assert.ok(near(hard.shake, 0.5), "the shake max stays well under the camera cap");

  // The intensity knob scales the cloud and the shake by the same
  // percentage: +10 % on the shake is +10 % on the cloud.
  const curve = ROCKET_FX_CURVES.landing;
  const saved = curve.intensity;
  assert.equal(saved, 1.0, "the landing knob ships at unity");
  try {
    curve.intensity = 1;
    const full = fxScale("landing", 1);
    curve.intensity = saved;
    const tuned = fxScale("landing", 1);
    assert.ok(near(tuned.count / full.count, saved), "the cloud follows the intensity knob");
    assert.ok(near(tuned.size / full.size, saved), "the grain follows it too");
    assert.ok(near(tuned.shake / full.shake, saved), "and the shake moves with the cloud");
    curve.intensity = saved * 1.1;
    const louder = fxScale("landing", 1);
    assert.ok(near(louder.shake / tuned.shake, 1.1), "+10 % on the shake");
    assert.ok(near(louder.count / tuned.count, 1.1), "+10 % on the cloud");
    assert.ok(near(louder.size / tuned.size, 1.1), "+10 % on the grain");
  } finally {
    curve.intensity = saved;
  }

  // The tuned smoke envelope: height tunes span/drift, density the
  // count, both before the landing-curve scaling — never the lifetime.
  // The engine passes the baked envelope outright (height 0.2, density
  // 1.2, lifetime x0.6).
  const Y = { height: 0.2, density: 1.2 };
  assert.equal(countdownFactor(0), 0, "the countdown starts smokeless");
  assert.ok(near(countdownFactor(1), 1.0), "a finished countdown plays factor 1");
  assert.ok(near(countdownFactor(0.5), 0.5), "the tremble scales linearly into liftoff");

  // Each curve names the clamps its factors obey.
  for (const c of Object.values(ROCKET_FX_CURVES)) {
    for (const [factor, [lo, hi]] of Object.entries(c.clamp)) {
      assert.ok(lo <= hi, "a clamp is ordered");
      assert.ok(factor in c, "a clamped factor is one the curve answers");
    }
  }

  // The speed factor: how hard a landing reads against the reference.
  assert.equal(speedFactor(0, 60), 0, "no impact reads as nothing");
  assert.equal(speedFactor(30, 60), 0.5, "half the reference reads as half");
  assert.equal(speedFactor(60, 60), 1, "the reference reads as full");
  assert.equal(speedFactor(200, 60), 1, "faster than the reference clamps to full");
  assert.equal(speedFactor(-5, 60), 0, "a negative impact clamps to nothing");
  assert.equal(speedFactor(10, 0), 0, "no reference reads as nothing");
}

// --- the layer resolution ---------------------------------------------------
{
  const impact = ROCKET_FX_EFFECTS.impact;
  // The cubes left the engine for the unified emitter: no debris layer
  // survives in the spec — the ring still widens with the blast.
  assert.ok(!impact.layers.some((l) => l.kind === "debris"), "no debris layer survives in the impact");
  const ring = impact.layers.find((l) => l.place === "planeRing");

  // The scale factors multiply the layer's props.
  assert.ok(near(resolveLayer(ring, { scale: fxScale("impact", 1) }).radius, 0.7 * 1.4), "the shock ring widens with the blast");

  // The ramp adds to the base: the thrust level drives the plume's density
  // and jet speed.
  const ember = ROCKET_FX_EFFECTS.plume.layers[0];
  const hot = resolveLayer(ember, { ramp: 1 });
  assert.equal(hot.count, 96, "a full thrust doubles the ember count");
  assert.ok(near(hot.speedMax, 4.9), "and pushes the jet faster");
  const idle = resolveLayer(ember, { ramp: 0 });
  assert.equal(idle.count, 48, "an idle engine keeps the base count");

  // The spool smoke is gone: the countdown replays the landing look, so
  // the tremble and the touchdown share one smoke family.
  assert.ok(!("spool" in ROCKET_FX_EFFECTS), "the ignition spool effect is gone");

  // The hull rock dust is gone: the impact's voxel cubes alone carry the
  // destroyed wall's colors — no second wall-colored cloud competes.
  assert.ok(!("carve" in ROCKET_FX_EFFECTS), "no hull dust effect survives");

  // The impact layers carry variant tags; every tag answers a variant.
  assert.deepEqual(impact.layers.map((l) => l.tag), ["fire", "ring"], "impact layers carry variant tags");
  for (const [key, variant] of Object.entries(CARVE_IMPACT_VARIANTS)) {
    assert.equal(variant.key, key, `${key} carries its registry key`);
    for (const tag of variant.tags) {
      assert.ok(impact.layers.some((l) => l.tag === tag), `${key}: tag ${tag} names an impact layer`);
    }
  }
  assert.deepEqual(CARVE_IMPACT_VARIANT_ORDER, ["fireRingOnly"], "the registry lists the one shipped look");
  assert.equal(CARVE_IMPACT_VARIANT_DEFAULT, "fireRingOnly", "fire + ring ship");
  assert.deepEqual(CARVE_IMPACT_VARIANTS.fireRingOnly.tags, ["fire", "ring"], "the default plays fire and ring");
}

// --- the reactor cones -----------------------------------------------------
{
  // The reactor cones read as cones, not puffs: a tight velocity spread
  // around an aimed base disc, and lives long enough to stretch. The ember
  // core outlives the old puff, the dust veil hangs, the idle burn reads
  // pre-launch.
  const plume = ROCKET_FX_EFFECTS.plume.layers;
  const exhaust = ROCKET_FX_EFFECTS.exhaust.layers[0];
  const close = (a, b) => Math.abs(a - b) < 1e-3;
  assert.ok(close(plume[0].life, 0.55), "the ember core stretches");
  assert.ok(close(plume[1].life, 1.0 * 2 / 3 * 1.1), "the dust veil hangs");
  assert.ok(close(exhaust.life, 0.8), "the idle burn reads pre-launch");
  assert.ok(close(plume[0].spread, 0.35), "the ember cone stays tight");
  assert.ok(close(plume[1].spread, 0.4), "the dust shroud stays tight");
  assert.ok(close(exhaust.spread, 0.55), "the burn stays tight");

  // Every nozzle layer carries a divergent base: a spawn disc plus an
  // outward aim, so the cone reads wide from its very base.
  for (const layer of [...plume, exhaust]) {
    assert.ok(layer.baseRadius > 0, "the cone has a base disc");
    assert.ok(layer.flare > 0, "the cone aims outward from the base");
    assert.ok(Number.isFinite(layer.baseRadius) && Number.isFinite(layer.flare), "the base stays finite");
    assert.ok(layer.fillRadius > 0, "the cone spawns a volume, not points");
  }
  // The setup opens both ends: the engine scales the outward aim and the spawn
  // disc itself through the cone slopes — the base never moves with the
  // raw setup multiplier, only with its own slope.
  assert.ok(coneSpreadK(2.0) > 1 && coneBaseMul(2.0) > 1, "narrow opens aim and base");
  assert.ok(coneBaseMul(1.0) === 1, "the neutral multiplier leaves the disc alone");
  const impactSrc = readFileSync(fileURLToPath(new URL("../../../src/fx/rocketimpact.js", import.meta.url)), "utf8");
  assert.ok(!impactSrc.includes("baseRadius * diameter.spreadMul"), "the setup never scales the base raw");
  assert.ok(impactSrc.includes("flare: props.flare = props.flare * live.spreadMul") || impactSrc.includes("props.flare * live.spreadMul"), "the setup opens the outward aim");
  assert.ok(impactSrc.includes("spreadK: coneSpreadK(diameter.spreadMul)"), "the aim slope is read once");
  assert.ok(impactSrc.includes("baseK: coneBaseMul(diameter.spreadMul)"), "the base slope is read once");
  assert.ok(impactSrc.includes("lifeMul: depth.lifeMul"), "the depth drives the jet lifetime");
  assert.ok(impactSrc.includes("smokeLife: 0.6"), "the smoke lifetime is baked");
  assert.ok(impactSrc.includes("baseRadius = props.baseRadius * live.baseK"), "the setup widens the spawn disc");
  assert.ok(impactSrc.includes("fillRadius = props.fillRadius * live.baseK"), "the setup widens the spawn volume");
  assert.ok(impactSrc.includes("const SUB = 8"), "the disc samples eight points per nozzle");
  assert.ok(impactSrc.includes("i % 2 === 0"), "the smoke floor emits on every second center");
  assert.ok(impactSrc.includes("window.__fxProbe"), "the ?test=1 probe is armed in the engine");

  // The single shipped diameter: both ends open x2.
  assert.deepEqual(Object.keys(ROCKET_FX_REACTOR_DIAMETERS), ["narrow"], "only the shipped diameter remains");
  assert.equal(ROCKET_FX_REACTOR_DIAMETERS.narrow.spreadMul, 2.0, "narrow doubles the far end");
  assert.equal(ROCKET_FX_DEFAULT_DIAMETER, "narrow", "narrow ships");
  for (const [key, size] of Object.entries(ROCKET_FX_REACTOR_DIAMETERS)) {
    assert.equal(size.key, key, `${key} carries its registry key`);
    assert.equal(typeof size.label, "string");
    assert.ok(size.spreadMul > 0, `${key} carries a positive width`);
  }

  // The single shipped depth: a short jet that keeps its width.
  assert.deepEqual(Object.keys(ROCKET_FX_REACTOR_DEPTHS), ["shorter"], "only the shipped depth remains");
  assert.equal(ROCKET_FX_REACTOR_DEPTHS.shorter.lifeMul, 0.3, "shorter ships the x0.3 trail");
  assert.equal(ROCKET_FX_DEFAULT_DEPTH, "shorter", "shorter ships");

  // The single shipped merge threshold.
  assert.equal(ROCKET_FX_DEFAULT_MERGE, 2, "merge <=2 ships");
}

// --- the hardcoded smoke ------------------------------------------------
{
  // The touchdown smoke is hardcoded: the landing plays a low envelope
  // plus the single shipped halo — one smoke family for takeoff,
  // tremble and touchdown alike.
  const landing = ROCKET_FX_EFFECTS.landing.layers;
  const envelope = landing.find((l) => l.place === "hullShell");
  assert.ok(envelope, "the landing wraps the hull");
  assert.ok(envelope.rows >= 4, "the landing climbs the hull in rows");
  assert.ok(envelope.fillRadius >= 1.5, "the landing spawns blobs, not points");
  assert.ok(envelope.steps >= 20, "the landing rings the hull finely enough");
  assert.ok(envelope.span <= 0.6, "the envelope stays low even at full strength");
  assert.deepEqual(envelope.scale, { count: "count", size: "size", span: "height", life: "duration", up: "height" },
    "the envelope scales by count, grain, span, life and drift");
  // A soft kiss collapses the envelope to the ground and kills the drift
  // and the lifetime; a max-speed drop blooms it to the knob-tuned height
  // (the lifetime stands alone, never the height's).
  const Y = { height: 0.2, density: 1.2 };
  const softProps = resolveLayer(envelope, { scale: fxScale("landing", 0), smokeY: Y });
  assert.equal(softProps.span, 0, "a soft kiss never climbs the hull");
  assert.equal(softProps.up, 0, "and never lifts off the ground");
  assert.ok(near(softProps.life, 1.8 * 0.4), "but outlives a spawn tick");
  const hardProps = resolveLayer(envelope, { scale: fxScale("landing", 1), smokeY: Y });
  assert.ok(near(hardProps.span, 0.6 * Y.height), "a max-speed drop stays low");
  assert.ok(near(hardProps.up, 0.7 * Y.height), "and drifts up gently");
  assert.ok(near(hardProps.life, 1.8), "and the cloud hangs briefly");
  assert.ok(near(hardProps.count, Math.round(5 * Y.density * 1.5)), "and the density follows the knob");
  assert.ok(!landing.some((l) => l.place === "footprintRing"), "the landing has no flat sheet left");
  assert.ok(ROCKET_FX_EFFECTS.landing.halo, "the landing plays a smoke halo");

  // The single shipped look: a volumetric cloud filling the space around
  // the rocket, no flat ring anywhere, scaled by the touchdown like the
  // envelope. One halo only — E no longer cycles anything.
  assert.deepEqual(ROCKET_FX_HALO_KEYS, ["halo"], "a single smoke look ships");
  for (const [key, halo] of Object.entries(ROCKET_FX_HALOS)) {
    assert.equal(halo.key, key, `${key} carries its registry key`);
    assert.equal(typeof halo.label, "string");
    assert.ok(halo.layers.length >= 2, `${key} layers skin plus billow, no air void`);
    assert.ok(halo.layers.some((l) => l.pad <= 1.2), `${key} hugs the hull skin`);
    for (const layer of halo.layers) {
      assert.equal(layer.place, "hullShell", `${key} is a volume, never a flat ring`);
      assert.ok(layer.fillRadius >= 1, `${key} spawns blobs, not points`);
      assert.ok(layer.dirY >= 0, `${key} never lies flat on the ground`);
    }
    // A soft kiss collapses the halo to the ground and kills its drift
    // and lifetime; a max-speed drop blooms it to the knob-tuned strength.
    for (const layer of halo.layers) {
      const soft = resolveLayer(layer, { scale: fxScale("landing", 0), smokeY: Y });
      assert.ok(soft.up >= 0 && soft.up < 0.5, `${key}: a soft kiss barely lifts off the ground`);
      assert.ok(soft.life < 1.2, `${key}: and dies almost at once`);
      const hard = resolveLayer(layer, { scale: fxScale("landing", 1), smokeY: Y });
      assert.ok(near(hard.span, layer.span * Y.height), `${key}: a max-speed drop reads the knob-tuned height`);
      assert.ok(near(hard.life, layer.life), `${key}: and the lifetime stands alone`);
    }
  }
  // The countdown replays the landing look: no separate ignition smoke.
  assert.ok(!("spool" in ROCKET_FX_EFFECTS), "no ignition-only smoke survives");
  const rocketSrc = readFileSync(fileURLToPath(new URL("../../../src/vehicles/rocket.js", import.meta.url)), "utf8");
  assert.ok(rocketSrc.includes("countdownFactor("), "the countdown scales the landing cloud");
  assert.ok(rocketSrc.includes("landingDust(BOOST_SPEED)"), "liftoff wires the max landing cloud");
  assert.ok(!rocketSrc.includes("cycleHalo"), "no halo cycling survives");
  assert.ok(rocketSrc.includes("TRAUMA_DECAY = 1.4"), "the decay rate is named once");
  assert.ok(rocketSrc.includes("const EXHAUST_CADENCE = 0.12"), "the exhaust cadence is named once");
  assert.ok(rocketSrc.includes("SMOKE_CADENCE = EXHAUST_CADENCE * 2"), "the smoke runs every second exhaust tick");
  assert.ok(rocketSrc.includes("TREMOR_TRACK = TRAUMA_DECAY * EXHAUST_CADENCE"), "the tremor tracks decay x cadence");
  assert.ok(rocketSrc.includes("smokeT = SMOKE_CADENCE"), "the smoke emits on its own cadence");
  assert.ok(rocketSrc.includes("function shakeTick(factor, knob)"), "tracked ticks share one helper");
  assert.ok(rocketSrc.includes("function shakeFrame(factor, knob, dt)"), "per-frame adds share one helper");
  assert.ok(rocketSrc.includes("function shakeThump(factor, knob)"), "one-shots share one helper");
  assert.ok(rocketSrc.includes("SHAKE_GAIN = { tremor: 3, liftoff: 1, touchdown: 3, fade: 1 }"), "the tuned gains are baked in one table");
  assert.ok(rocketSrc.includes('shakeTick(countdownFactor(progress), "tremor")'), "the tremor gain is wired");
  assert.ok(rocketSrc.includes('shakeThump(1, "liftoff")'), "the liftoff thump is wired");
  assert.ok(rocketSrc.includes('shakeFrame(Math.max(0, launchBurn) / LAUNCH_BURN, "liftoff", dt)'), "the launch rumble is wired");
  assert.ok(rocketSrc.includes('shakeThump(shakeT0, "touchdown")'), "the contact thump is wired");
  assert.ok(rocketSrc.includes('shakeTick(shakeT0 * fadeK, "fade")'), "the fade rumble is tracked");
  assert.ok(!rocketSrc.includes("tremorWindow"), "no gating window survives");
  assert.ok(rocketSrc.includes("shakeT0 = Math.min(1, speedFactor(impact, MAX_SPEED))"), "the shake saturates at the non-boost cap");
  assert.ok(rocketSrc.includes('fxScale("landing", factor)'), "every helper shakes off the landing curve");
  assert.ok(rocketSrc.includes("shakeT0 * fadeK"), "the fade replays the shake input");
  assert.ok(rocketSrc.includes("LANDING_FADE = 0.5"), "the landing rumble lasts half a second");
  assert.ok(rocketSrc.includes("LANDING_SETTLE = 0.6"), "the landing holds past the fade");
  assert.ok(rocketSrc.includes("LANDING_SETTLE * shakeT0"), "the settle freeze follows the shake");
  assert.ok(rocketSrc.includes("ignition: 0.03"), "the ignition kick is halved");

  // Every shipped halo ring clears the hull, at both ends of a
  // phase-shifted stagger.
  for (const [key, halo] of Object.entries(ROCKET_FX_HALOS)) {
    for (const layer of halo.layers) {
      for (const phase of [0, 0.5]) {
        for (const [dx, dz] of landingRingPoints(3.5, 3.5, layer.pad, layer.steps, phase)) {
          assert.ok(Math.max(Math.abs(dx), Math.abs(dz)) >= 3.5 - 1e-9, `the shipped halo ${key} clears the hull`);
        }
      }
    }
  }
}

// --- exposed faces -----------------------------------------------------------
{
  // A solid wall to the east (+X) of a cleared cell at the origin.
  const solid = new Set(["1,0,0"]);
  const isSolidAt = (x, y, z) => solid.has(`${x},${y},${z}`);
  const faces = exposedFaces([[0, 0, 0]], isSolidAt, { maxFaces: 24 });
  assert.equal(faces.length, 1, "one solid neighbour yields one face");
  const f = faces[0];
  assert.ok(Math.sign(f.nx) === -1 && f.ny === 0 && f.nz === 0, "the normal points out of the wall, into the void");
  assert.ok(f.x > 0.5 && f.x < 1, "the face sits just inside the void, not inside the wall");
  assert.equal(f.y, 0.5);
  assert.equal(f.z, 0.5);

  // Nothing solid around: no faces at all.
  assert.deepEqual(exposedFaces([[0, 0, 0]], () => false, { maxFaces: 24 }), [], "an open cell yields no face");
  // No cells: no faces.
  assert.deepEqual(exposedFaces([], () => true, { maxFaces: 24 }), [], "an empty carve yields no face");
  assert.deepEqual(exposedFaces(null, () => true, { maxFaces: 24 }), [], "a null carve yields no face");

  // A closed box: every one of the six directions is a wall.
  const solidBox = new Set();
  for (const d of [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]]) {
    solidBox.add(`${d[0]},${d[1]},${d[2]}`);
  }
  const box = exposedFaces([[0, 0, 0]], (x, y, z) => solidBox.has(`${x},${y},${z}`), { maxFaces: 24 });
  assert.equal(box.length, 5, "the five reacting directions yield five faces");
  // The bottom face never reacts: the ground under the rocket stays intact.
  for (const face of box) {
    assert.ok(!(face.ny > 0), "no face points up out of a floor the rocket stands on");
    assert.ok(Math.abs(face.nx) + Math.abs(face.ny) + Math.abs(face.nz) === 1, "the normal is axis-aligned");
  }
  // Skipping the bottom face is what drops it: the raw scan finds six.
  assert.equal(exposedFaces([[0, 0, 0]], (x, y, z) => solidBox.has(`${x},${y},${z}`), { maxFaces: 24, skipBelow: false }).length, 6,
    "the raw scan finds all six directions");
  // A floor contact (solid below the cleared cell) is dropped by default.
  const floor = exposedFaces([[0, 0, 0]], (x, y, z) => x === 0 && y === -1 && z === 0, { maxFaces: 24 });
  assert.deepEqual(floor, [], "a floor contact is not a reacting surface");

  // The face budget is honoured.
  const many = [];
  for (let i = 0; i < 100; i++) many.push([i, 0, 0]);
  const capped = exposedFaces(many, (x, y, z) => x === 100, { maxFaces: 12 });
  assert.ok(capped.length <= 12, "the face budget is respected");
  assert.ok(capped.length > 0, "a budgeted scan still reports faces");

  // Sampling spreads over a long wall instead of hugging one end.
  const longWall = new Set();
  for (let i = 0; i < 40; i++) longWall.add(`${i + 1},0,0`);
  const spread = exposedFaces([[0, 0, 0], [20, 0, 0]], (x, y, z) => longWall.has(`${x},${y},${z}`), { maxFaces: 8 });
  assert.ok(spread.length >= 2, "both wall segments are sampled");
  const xs = new Set(spread.map((f) => f.x));
  assert.ok(xs.size >= 2, "samples come from more than one spot");
}

// --- the hull ring helper --------------------------------------------------
{
  // The ring hugs the square footprint: every point sits outside it, even
  // the corner arcs the superellipse pulls inward.
  const hw = 3.5, hd = 3.5, pad = 0.9;
  const pts = landingRingPoints(hw, hd, pad, 24);
  assert.equal(pts.length, 24, "the ring yields one point per step");
  for (const [dx, dz] of pts) {
    assert.ok(Math.max(Math.abs(dx), Math.abs(dz)) >= hw - 1e-9, "ring points stay outside the square base");
    assert.ok(Math.abs(dx) <= hw + pad + 1e-9 && Math.abs(dz) <= hd + pad + 1e-9, "ring points stay within the padded footprint");
  }
  // A phase shifts the sampling along the ring, so stacked rings never
  // line their points up — and the shifted points still clear the hull.
  const shifted = landingRingPoints(hw, hd, pad, 24, 0.5);
  assert.equal(shifted.length, 24, "the phase keeps one point per step");
  for (const [dx, dz] of shifted) {
    assert.ok(Math.max(Math.abs(dx), Math.abs(dz)) >= hw - 1e-9, "a shifted ring still clears the hull");
  }
  assert.ok(
    shifted.some(([dx, dz], i) => Math.abs(dx - pts[i][0]) > 1e-9 || Math.abs(dz - pts[i][1]) > 1e-9),
    "the phase moves the samples"
  );
  // A tight pad is safe too: the corner arcs ride the hull edge instead of
  // dipping under it.
  const tight = landingRingPoints(hw, hd, 0.4, 24);
  for (const [dx, dz] of tight) {
    assert.ok(Math.max(Math.abs(dx), Math.abs(dz)) >= hw - 1e-9, "a tight ring still clears the hull");
  }
}

// --- the liftoff alignment -------------------------------------------------
{
  // Takeoff reads the max-speed touchdown cloud, by construction: the
  // liftoff plays the full touchdown cloud (same call, factor 1) and
  // thumps the same curve input. Pin the wiring in the runtime source,
  // the way the render band ladder pins its own call sites.
  const rocket = readFileSync(fileURLToPath(new URL("../../../src/vehicles/rocket.js", import.meta.url)), "utf8");
  const liftoff = rocket.match(/if \(countdown <= 0\) \{[\s\S]*?\n  \}/);
  assert.ok(liftoff, "the liftoff block exists");
  assert.ok(/landingDust\(BOOST_SPEED\)/.test(liftoff[0]), "the liftoff plays the max landing cloud");
  assert.ok(/shakeThump\(1, "liftoff"\)/.test(liftoff[0]), "the liftoff thumps the resolved landing feel");
}

// --- the landing relaunch queue ----------------------------------------------
{
  // SHIFT+ENTER freezes with the rest of the controls mid-landing, but a
  // fresh press latches and fires the tick the freeze ends — no parked
  // frame, no release-and-press round trip. Releasing first cancels;
  // holding the chord since takeoff never latches (rising edge only).
  const rocketSrc = readFileSync(fileURLToPath(new URL("../../../src/vehicles/rocket.js", import.meta.url)), "utf8");
  assert.ok(rocketSrc.includes("takeoffArmed = false"), "the chord is spent on launch");
  assert.ok(rocketSrc.includes("if (chordHeld() && !chordWas) takeoffQueued = true"), "only a fresh press queues");
  assert.ok(rocketSrc.includes("takeoffQueued = false"), "the queue resets");
  assert.ok(rocketSrc.includes("chordWas = chordHeld()"), "the edge tracks every tick");
  const fin = rocketSrc.match(/function finalizeLanding\(\) \{[\s\S]*?\n\}/);
  assert.ok(fin, "the finalize block exists");
  assert.ok(/if \(takeoffQueued && holdTakeoff\(\)\) \{/.test(fin[0]), "the queued relaunch is gated on the chord");
  assert.ok(fin[0].includes("rocketCanTakeOff()"), "the relaunch re-resolves the takeoff offer");
  assert.ok(/startCountdown\(offer\)/.test(fin[0]), "the queued relaunch fires at freeze end");
}

// --- the countdown record handoff ------------------------------------------------
{
  // The record follows the hull from the countdown, not at liftoff: the
  // snapshot clears the ship from the store, so a still-parked record would
  // read as an emptied ghost and prune itself — cancelling the countdown
  // would then restore voxels with no record left to fly them (off-pad
  // vessels never taking off again). The cancel path re-parks through
  // stamp() via activeVesselId instead.
  const rocketSrc = readFileSync(fileURLToPath(new URL("../../../src/vehicles/rocket.js", import.meta.url)), "utf8");
  const start = rocketSrc.match(/function startCountdown\(offer\) \{[\s\S]*?\n\}/);
  assert.ok(start, "the startCountdown block exists");
  const mark = start[0].indexOf('updateVessel(offer.vesselId, { status: "flying" })');
  assert.ok(mark >= 0, "the countdown marks the takeoff record flying");
  const snapCall = start[0].indexOf("snapshot(offer.ship)");
  assert.ok(snapCall >= 0, "the countdown snapshots the resolved ship");
  assert.ok(mark < snapCall, "the flying mark precedes the snapshot prune");
  assert.ok(start[0].includes("activeVesselId = offer.vesselId"), "the countdown holds the active id for cancel re-park");
}

// --- the snapshot ship filter ------------------------------------------------
{
  // The snapshot scans a ship passed in by the resolved offer: the membership
  // test must read the caller's set, never a bare out-of-scope name (that
  // exact slip crashed every liftoff with `ship is not defined`).
  const rocketSrc = readFileSync(fileURLToPath(new URL("../../../src/vehicles/rocket.js", import.meta.url)), "utf8");
  assert.ok(rocketSrc.includes("function snapshot(shipCells)"), "the snapshot takes the resolved ship");
  const snap = rocketSrc.match(/function snapshot\(shipCells\) \{[\s\S]*?\n\}/);
  assert.ok(snap, "the snapshot block exists");
  assert.ok(snap[0].includes("inShip.has("), "the scan filters on the caller's set");
  assert.ok(!snap[0].includes("!ship.has("), "no out-of-scope ship reference survives");
}

// --- the first-countdown warmup ------------------------------------------------
{
  // The burst path builds material + geometry per call: without a warmup
  // the first exhaust tick pays two program links mid-tick and the
  // countdown overlay visibly lags. Seed particles prewarm every variant
  // behind the menu, before renderer.compile covers their programs.
  const parts = readFileSync(fileURLToPath(new URL("../../../src/fx/particles.js", import.meta.url)), "utf8");
  assert.ok(/export function prewarmBursts\(\)/.test(parts), "bursts prewarm");
  assert.ok(parts.includes("spawnBurstBatch({ centers:"), "the nozzle batch path prewarms");
  assert.ok(parts.includes("spawnFlash({"), "the flash geometry prewarms");
  assert.ok(parts.includes("spawnDebris({"), "the debris pool prewarms");
  const main = readFileSync(fileURLToPath(new URL("../../../main.js", import.meta.url)), "utf8");
  const warm = main.match(/async function warmupFx\(token\) \{[\s\S]*?\n\}/);
  assert.ok(warm, "the warmup block exists");
  assert.ok(warm[0].indexOf("prewarmBursts()") < warm[0].indexOf("renderer.compile("), "bursts seed before compile");
  const rocket2 = readFileSync(fileURLToPath(new URL("../../../src/vehicles/rocket.js", import.meta.url)), "utf8");
  assert.ok(rocket2.includes("countdownEl.textContent !== t"), "the overlay writes on change only");
}

// --- the pilot-eye FOV feel --------------------------------------------------
{
  // One hardcoded law: ramp with the speed, punch with the commanded push.
  assert.equal(FEEL_RAMP_MAX, 24, "the ramp opens widest in the void");
  assert.equal(FEEL_RAMP_REF, 1000, "the ramp reads full at void cruise");
  assert.equal(FEEL_PUNCH_MAX, 20, "the punch hits hardest on boost");
  assert.equal(FEEL_ATTACK, 10, "the chase hurries up");
  assert.equal(FEEL_RELEASE, 3, "the drift-back settles within a second");
  assert.equal(FEEL_SHIFT_MUL, 2.5, "Shift hurries the chase two-and-a-half-fold");
  assert.equal(fovFeelOffset(1000, 2, 0), 44, "void boost opens full");
  assert.equal(fovFeelOffset(0, 0, 0), 0, "rest holds flat");
  assert.ok(near(fovFeelOffset(60, 2, 0), 24 * 0.06 + 20 * (0.15 + 0.85 * 60 / 500)), "overworld taps stay light");
  assert.ok(fovFeelOffset(60, 2, 0) < 7, "the feel stays readable at 60");
  assert.equal(fovFeelOffset(2000, 2, 0), 44, "past the void the ramp clamps");
  assert.equal(fovFeelOffset(NaN, 0, 0), 0, "NaN speed holds flat");
  // stepFeel: fast chase on the way up, slow drift back — frozen at dt 0,
  // exact on Infinity rates (the light feels track their signals directly).
  const atk = stepFeel(0, -1, 1 / 60, 6, 1.5);
  assert.ok(near(atk, -6 / 60), `the chase runs at the attack rate (${atk})`);
  const rel = stepFeel(-1, 0, 1 / 60, 6, 1.5);
  assert.ok(near(rel, -1 + 1.5 / 60), `the drift-back runs at the release rate (${rel})`);
  const rev = stepFeel(0.9, -1, 1 / 60, 6, 1.5);
  assert.ok(near(rev, 0.9 - 1.9 * 6 / 60), `reversals re-chase at once (${rev})`);
  assert.equal(stepFeel(0.5, -1, 0, 6, 1.5), 0.5, "dt 0 freezes");
  assert.equal(stepFeel(0.3, -1, 1 / 60, Infinity, Infinity), -1, "Infinity rates track exactly");
  let s = 0;
  for (let i = 0; i < 600; i++) s = stepFeel(s, -0.5, 1 / 60, 6, 1.5);
  assert.ok(near(s, -0.5), `the chase converges (${s})`);
  assert.equal(stepFeel(-0.2, -1, 10, 6, 1.5), -1, "huge dt lands exactly");
  // Wiring: the runtime feeds the shipped feel with speed and command, and
  // the loop refreshes post-sim (no stale frame under a fast hull).
  const rocket3 = readFileSync(fileURLToPath(new URL("../../../src/vehicles/rocket.js", import.meta.url)), "utf8");
  assert.ok(rocket3.includes("export function rocketThrustF()"), "the gliding climb push is exported for the punch");
  assert.ok(rocket3.includes("export function rocketBrakeF()"), "the gliding descent push is exported for the punch");
  const mainSrc = readFileSync(fileURLToPath(new URL("../../../main.js", import.meta.url)), "utf8");
  assert.ok(mainSrc.includes("fovFeelOffset(rocketSpeed(), rocketThrustF(), rocketBrakeF())"), "the loop feeds speed and command to the hardcoded feel");
  assert.ok(!mainSrc.includes('"Digit1"'), "no digit tuning survives (fixed look)");
  assert.ok(!mainSrc.includes("stepCarveTune("), "no tune stepper survives");
  assert.ok(!mainSrc.includes("carveTuneText()"), "no tune readout survives in the HUD");
  assert.ok(!mainSrc.includes("FOV_FEELS"), "no feel registry survives");
  assert.ok(!mainSrc.includes("| feel "), "no feel pick survives in the HUD");
  assert.ok(mainSrc.includes("const rateMul = isSprint(keys) ? FEEL_SHIFT_MUL : 1"), "Shift hurries the chase at the loop");
  assert.ok(mainSrc.includes("feelFov = stepFeel(feelFov, feelTarget, dt, FEEL_ATTACK * rateMul, FEEL_RELEASE * rateMul)"), "the loop chases with the Shift-scaled rates");
  assert.ok(mainSrc.includes("updateCamera(simActive ? dt : 0);\n  updateBossBar();"), "the camera refreshes post-sim");
  assert.ok(!mainSrc.includes("rocketClampEye"), "no eye offset survives in flight");
  assert.ok(!mainSrc.includes("isLagPresetCode"), "no lag key binding survives");
}

// --- the carve look: fixed cruise, wall colors, vessel-frame gush --------
{
  const rocketSrc = readFileSync(fileURLToPath(new URL("../../../src/vehicles/rocket.js", import.meta.url)), "utf8");
  assert.ok(!rocketSrc.includes("rocketMul"), "no rocket speed multiplier survives");
  assert.ok(!rocketSrc.includes("setRocketMul"), "no rocket multiplier setter survives");
  assert.ok(!rocketSrc.includes("function maxSpeed()"), "no cap accessor survives");
  assert.ok(!rocketSrc.includes("function boostSpeed()"), "no boost accessor survives");
  assert.ok(!rocketSrc.includes("function accelBase()"), "no accel accessor survives");
  assert.ok(rocketSrc.includes("const CARVE_FX_FACTOR = 1;"), "the carve look is a fixed factor");
  assert.ok(rocketSrc.includes('playFx("impact", { faces: local,'), "fire and ring anchor on the current vessel frame");
  assert.ok(rocketSrc.includes('recordBreak(f.x, f.y, f.z, f.id ?? null'), "every carve face records its own cleared wall");
  assert.ok(rocketSrc.includes('cause: "carve"'), "the carve records read for the unified frame flush");
  // The tint pipeline moved to the unified emitter (fx/debris.js): the wall
  // colors still resolve through the registry, the measured texels still
  // win everywhere else, the lift still runs in linear space.
  const debrisSrc = readFileSync(fileURLToPath(new URL("../../../src/fx/debris.js", import.meta.url)), "utf8");
  assert.ok(debrisSrc.includes("BLOCK_DEBRIS_COLORS[id]"), "the wall colors resolve through the registry");
  assert.ok(!rocketSrc.includes("carveFire"), "no bow-fire variable survives");
  assert.ok(debrisSrc.includes("function vividLinear("), "the tint lift raises saturation and brightness");
  assert.ok(debrisSrc.includes("DEBRIS_TINT"), "the tint reads the debris tint rules at spawn");
  assert.ok(debrisSrc.includes("debrisUsesRegistry(id)"), "registry-first families read the palette");
  assert.ok(debrisSrc.includes("debrisIsUnlit(id)"), "the tint reads the unlit routing");
  assert.ok(!rocketSrc.includes("cycleDebrisBox"), "no box-size stepper survives");
  assert.ok(!rocketSrc.includes('playFx("carve"'), "no hull dust call survives");
  assert.ok(!rocketSrc.includes("CARVE_DUST_MIN_CELLS"), "no hull dust budget survives");
  assert.ok(!rocketSrc.includes("skyFactor"), "no exposure hack skews the match");
  assert.ok(debrisSrc.includes("srgbToLinear(c[0]) * m"), "tints convert once to linear working space");
  assert.ok(debrisSrc.includes("debrisIsUnlit(id) ? 0.9 : 1"), "self-lit families sit on their emissive floor");
  assert.equal(srgbToLinear(0), 0, "black stays black");
  assert.equal(srgbToLinear(1), 1, "white stays white");
  assert.ok(srgbToLinear(0.5) > 0.2 && srgbToLinear(0.5) < 0.23, "mid gray decodes to linear");
  assert.ok(srgbToLinear(0.59) < 0.59 && srgbToLinear(0.59) > 0.2, "red wall texel reads darker in linear");
  assert.ok(debrisSrc.includes("faceTints("), "the emitter tints each slot through the vivid pipeline");
  const impact = ROCKET_FX_EFFECTS.impact;
  const bow = impact.layers.find((l) => l.place === "bowFront");
  assert.ok(bow, "the impact leads with a fixed bow fire");
  assert.equal(bow.kind, "burst", "the bow fire is particles only");
  assert.equal(bow.count, 60, "the bow fire ships the wide ball, behind the cubes");
  assert.equal(bow.foreground, false, "the bow fire stays depth-tested behind the cubes");
  assert.ok(bow.life <= 2, "short life for a per-frame emitter");
  assert.ok(!("scale" in bow) && !("ramp" in bow), "fixed numbers, no speed input");
  assert.ok(!("firePreset" in impact), "no fire preset flag survives");
  const specSrc = readFileSync(fileURLToPath(new URL("../../../src/fx/rocketfx.js", import.meta.url)), "utf8");
  assert.ok(!specSrc.includes("CARVE_FIRE_PRESETS"), "no bow-fire registry survives");
  assert.ok(!specSrc.includes("CARVE_FIRE_ORDER"), "no bow-fire order survives");
  assert.ok(specSrc.includes('place: "bowFront"'), "a bow geometry exists");
  assert.ok(specSrc.includes('bowFront: { props: ["lead"], sprays: true }'), "the bow geometry is declared");
  assert.ok(rocketSrc.includes("factor: CARVE_FX_FACTOR,"), "the impact ignores speed");
  assert.ok(!debrisSrc.includes("gainedColors"), "no batch wall-color helper survives (per-slot tinting only)");
  assert.ok(rocketSrc.includes("vel: [rvel.x, rvel.y, rvel.z],"), "the impact drifts with the vessel");
  assert.ok(!rocketSrc.includes("amount: cleared.length,"), "no torn-volume dust survives");
  assert.ok(!("CARVE_DEBRIS_HALF" in await import("../../../src/fx/rocketfx.js")), "no separate half-extent survives: the tune owns the distance");
  assert.ok(!specSrc.includes("CARVE_DEBRIS_HALVES"), "no box-size presets survive");
  // Fixed tune (frozen): five knobs, no steppers, no key binding.
  {
    assert.deepEqual({ ...CARVE_TUNE }, { distance: 12, density: 16, energy: 1, size: 1.5, life: 0.7 }, "the tune ships the fixed look");
    assert.ok(Object.isFrozen(CARVE_TUNE), "the tune is frozen: no live knobs");
    assert.ok(!specSrc.includes("stepCarveTune"), "no tune stepper survives in the spec");
    assert.ok(!specSrc.includes("carveTuneText"), "no tune text survives in the spec");
    console.log("PASS rocketfx-carve-tune");
  }
  assert.ok(!rocketSrc.includes("function boxEnclosed()"), "no enclosure gate: every carve tick emits");
  assert.ok(rocketSrc.includes("CARVE_FACE_FRAME_CAP = 192"), "one frame holds one tick of shaft");
  assert.ok(debrisSrc.includes("perCube: 4"), "carve cubes scale with emitted faces");
  assert.ok(debrisSrc.includes("export function carveRecedeVel("), "the debris module owns the vessel-frame recede");
  assert.ok(debrisSrc.includes("export function carveLifeScale("), "the debris module owns the vessel-frame life ramp");
  assert.ok(debrisSrc.includes("CARVE_REF_SPEED = 60"), "the recede is tuned at the old boost-speed look");
  assert.ok(!rocketSrc.includes("f.x += dx"), "no centroid rebase: debris stay at the true intersections");
  assert.ok(rocketSrc.includes("variant: CARVE_IMPACT_VARIANT_DEFAULT"), "the flush plays the fixed shipped look");
  assert.ok(!rocketSrc.includes("cycleImpactVariant"), "no variant cycling survives");
  assert.ok(!rocketSrc.includes("impactVariantName"), "no variant readout survives");
  assert.ok(rocketSrc.includes("CARVE_IMPACT_VARIANT_DEFAULT"), "a shipped variant is the default");
  const impactSrc = readFileSync(fileURLToPath(new URL("../../../src/fx/rocketimpact.js", import.meta.url)), "utf8");
  assert.ok(impactSrc.includes("CARVE_IMPACT_VARIANTS[ctx.variant]?.tags"), "the engine resolves the selected variant");
  assert.ok(impactSrc.includes("!tags || !l.tag || tags.has(l.tag)"), "untagged layers always play");
  assert.ok(!impactSrc.includes("fireLayers"), "no fire layer splice survives");
  assert.ok(impactSrc.includes("baseVel: ctx?.vel ?? null,"), "bursts and flashes keep the emitter velocity");
  assert.ok(!impactSrc.includes("faceCentroid"), "no debris geometry survives in the engine");
  assert.ok(!impactSrc.includes("ctx.debrisFaces"), "no debris sample rides the impact ctx");
  assert.ok(!impactSrc.includes("ctx?.debrisCount"), "no debris budget rides the impact ctx");
  assert.ok(!impactSrc.includes("faceColors"), "no per-face colors ride the impact ctx");
  assert.ok(rocketSrc.includes("shiftFollowDebris(origin.x - shiftPrev.x"), "live carve debris ride the vessel delta");
  assert.ok(rocketSrc.includes("shiftInit = false"), "the follow state resets with the rocket");
  assert.ok(rocketSrc.includes("shiftPrev.copy(origin)"), "the tick records the pose for the next delta");
  assert.ok(rocketSrc.includes("f.rel = [f.x - o.x, f.y - o.y, f.z - o.z]"), "faces store their vessel-frame offset");
  assert.ok(rocketSrc.includes("x: origin.x + f.rel[0]"), "the flush rebases faces on the current origin");
  assert.ok(!rocketSrc.includes("measure: averageBlockColor"), "the measure moved to the frame flush, not the carve record");
  assert.ok(debrisSrc.includes("if (id == null && !srgbOverride) return null;"), "unmapped ids stay parallel, gray fallback downstream");
  assert.ok(impactSrc.includes("layer.wallColors ? (ctx.colors ?? []).filter(Boolean) : null"), "wall-colors layers read the destroyed blocks");
  assert.ok(impactSrc.includes("bowFront(ctx, layer)"), "the bow fire leads the burst");
  const parts = readFileSync(fileURLToPath(new URL("../../../src/fx/particles.js", import.meta.url)), "utf8");
  assert.ok(parts.includes("export function applyBaseVel(vx, vy, vz, baseVel)"), "the velocity helper is exported");
  const partsDebris = parts.slice(parts.indexOf("export function emitDebris("));
  assert.ok(partsDebris.includes("Math.min(384, remaining)"), "past one pool burst the debris splits in chunks");
  assert.ok(partsDebris.includes("let centers = plan.centers, colors = plan.colors, ids = plan.ids, dirs = plan.dirs;"), "the emitter forwards the planned wall colors and normals");
  assert.ok(partsDebris.includes("baseVel,\n      colors,\n      ids,"), "the emitter forwards the planned block ids");
  assert.ok(partsDebris.includes("centers,"), "the debris spreads over every planned slot");
  assert.ok(parts.includes("baseVel = null,"), "every spawner accepts a base velocity");
  assert.ok(parts.includes("export function shiftFollowDebris("), "the particle module shifts follow-flagged bursts");
  assert.ok(parts.includes("debris.follow = follow"), "each burst remembers whether it rides the vessel");
  assert.ok(parts.includes("follow = false"), "the spawner defaults to world-anchored debris");
  assert.ok(partsDebris.includes("takeCarveBudget(want)"), "carve draws from its own token bucket before the free-capacity thin");
  assert.ok(debrisSrc.includes("Math.round(CARVE_TUNE.density / 2)"), "the sustain reads the tune density");
  assert.ok(debrisSrc.includes("CARVE_BURST = 768"), "a full burst still fires when the pool is empty");
  assert.ok(parts.includes("f.mesh.position.x += (f.vel?.[0] ?? 0) * dt;"), "the flash shell drifts too");
  assert.ok(parts.includes("colors[i % colors.length]"), "each debris cube reads its own wall color");
  assert.ok(debrisSrc.includes("debrisUsesRegistry(id) ? BLOCK_DEBRIS_COLORS[id]"), "registry-first families read the palette");
  assert.ok(debrisSrc.includes("measure ? measure(id) : null"), "the rest read the measured texels through the injected reader");
  const texSrc = readFileSync(fileURLToPath(new URL("../../../src/core/textures.js", import.meta.url)), "utf8");
  assert.ok(texSrc.includes("export function averageBlockColor(id)"), "the measured wall color is exported");
  assert.ok(texSrc.includes('typeof document === "undefined"'), "headless falls back to the registry");
  assert.ok(parts.includes("DEBRIS_POOL_SIZE = 10"), "the pool holds a ten-tick gush window");
  const burstFn = parts.slice(parts.indexOf("function debrisMaterials("), parts.indexOf("export function spawnDebris(o)"));
  assert.ok(burstFn.includes("new THREE.MeshLambertMaterial({ color: 0xffffff })"), "the lit pool shades ordinary cubes");
  assert.ok(burstFn.includes("new THREE.MeshBasicMaterial({ color: 0xffffff, fog: false })"), "the unlit pool matches the self-lit sources");
  assert.ok(burstFn.includes('"#include <normal_fragment_begin>"'), "the lift runs where the normal exists");
  assert.ok(burstFn.includes("totalEmissiveRadiance += diffuseColor.rgb * uDebrisEmissive * max(0.0, -wn.y)"), "the emissive floor only lifts the downward faces");
  assert.ok(burstFn.includes("customProgramCacheKey"), "the injected shader keeps its own cache key");
  assert.ok(parts.includes("debrisIsUnlit(id)"), "each cube routes by its source family");
  assert.ok(parts.includes("debrisLitPool") && parts.includes("debrisUnlitPool"), "two debris pools, one material each");
  assert.ok(BLOCK_DEBRIS_UNLIT.has(19), "moon debris skips the shade");
  for (const id of [29, 31, 33, 35, 37, 39, 41]) assert.ok(BLOCK_DEBRIS_UNLIT.has(id), `planet rock ${id} skips the shade`);
  assert.ok(BLOCK_DEBRIS_UNLIT.has(20), "glowstone debris skips the shade");
  assert.ok(!BLOCK_DEBRIS_UNLIT.has(3), "stone debris keeps its shaded relief");
  assert.deepEqual(BLOCK_DEBRIS_COLORS[3], [0.55, 0.55, 0.55], "stone reads gray");
  assert.deepEqual(BLOCK_DEBRIS_COLORS[4], [0.87, 0.81, 0.56], "sand reads its pale texture, not brown");
  assert.deepEqual(BLOCK_DEBRIS_COLORS[10], [0.82, 0.26, 0.20], "tnt reads a vivid red");
  for (const [id, rgb] of Object.entries(BLOCK_DEBRIS_COLORS)) {
    assert.ok(rgb.length === 3 && rgb.every((v) => v >= 0 && v <= 1), `color ${id} is a unit rgb triple`);
  }
  const main = readFileSync(fileURLToPath(new URL("../../../main.js", import.meta.url)), "utf8");
  assert.ok(main.includes("o.follow = true"), "the carve flush pins the cubes to the vessel frame");
  assert.ok(main.includes("o.bias = carveRecedeVel(rv)"), "the flush passes the fixed local recede");
  assert.ok(main.includes("o.lifeScale = carveLifeScale(rv)"), "the flush scales the life with the vessel speed");
  assert.ok(main.includes("measure: averageBlockColor"), "every flush lot measures the texels through the shared reader");
  assert.ok(!main.includes("cause === \"carve\") {\n      o.measure"), "no cause keeps a private measure");
  assert.ok(!main.includes("rocketflymul"), "no rocket multiplier param survives");
  assert.ok(!main.includes("setRocketMul"), "no rocket multiplier wiring survives");
  assert.ok(!main.includes("cycleDebrisGain"), "no brightness cursor wiring survives");
  assert.ok(!main.includes("debrisGainName"), "no brightness HUD survives");
  assert.ok(!main.includes("cycleDebrisBox"), "no box-size wiring survives");
  assert.ok(!main.includes("cycleImpactVariant"), "no variant cursor survives");
  assert.ok(!main.includes("impactVariantName"), "no variant readout survives");
  assert.ok(!main.includes("rocketBoostInfo"), "no boost readout survives");
  assert.ok(!main.includes("| boost"), "no boost HUD suffix survives");
  const fly = readFileSync(fileURLToPath(new URL("../../../src/player/fly.js", import.meta.url)), "utf8");
  assert.ok(!fly.includes("?rocketflymul="), "no rocket multiplier pointer survives");
  const keys = readFileSync(fileURLToPath(new URL("../../../src/player/keys.js", import.meta.url)), "utf8");
  assert.ok(!keys.includes("isDebrisGainCycleCode"), "no brightness key survives");
  assert.ok(!keys.includes("isDebrisBoxCycleCode"), "no box-size key survives");
  assert.ok(!keys.includes("isImpactVariantCycleCode"), "no variant key survives");
}

// --- debris tint rules ------------------------------------------------------
{
  assert.equal(DEBRIS_TINT.normal.sat, 1.2, "the normal lift ships mild saturation");
  assert.equal(DEBRIS_TINT.normal.gain, 1.12, "the normal lift ships mild gain");
  assert.equal(DEBRIS_TINT.body.sat, 0.9, "the body lift stays calmer");
  assert.equal(DEBRIS_TINT.body.gain, 1.05, "the body lift stays calmer");
  assert.ok(DEBRIS_TINT.emissive > 0 && DEBRIS_TINT.emissive < 1, "the tint carries an emissive floor");
  assert.equal(debrisUsesRegistry(10), true, "tnt reads the authored registry palette");
  assert.equal(debrisUsesRegistry(19), true, "moon reads the authored registry palette");
  assert.equal(debrisIsUnlit(10), false, "tnt stays lit");
  assert.equal(debrisIsUnlit(19), true, "moon stays unlit");
  assert.equal(debrisIsUnlit(20), true, "glowstone stays unlit");
  assert.ok(BODY_ROCK_IDS.has(19) && BODY_ROCK_IDS.has(29), "body rocks are registry-first");

  for (let v = 0; v < 7; v++) {
    const c = glowVariantColor(v);
    assert.ok(c.length === 3 && c.every((x) => x >= 0 && x <= 1), `glow variant ${v} is a unit rgb triple`);
  }

  const parts = readFileSync(fileURLToPath(new URL("../../../src/fx/particles.js", import.meta.url)), "utf8");
  assert.ok(parts.includes("tint[0] + j") && parts.includes("tint[1] + j") && parts.includes("tint[2] + j"), "the jitter is one luminance delta for every channel");
  assert.ok(parts.includes("debrisIsUnlit(id)"), "the pool routes through the unlit helper");
  assert.ok(!parts.includes("debrisEmissive()"), "the emissive value comes from the static tint rules");

  const keys = readFileSync(fileURLToPath(new URL("../../../src/player/keys.js", import.meta.url)), "utf8");
  assert.ok(!keys.includes("isVividCycleCode") && !keys.includes("isDarkCycleCode") && !keys.includes("isBlastCode"), "no temporary tuner keys survive");

  const mainSrc = readFileSync(fileURLToPath(new URL("../../../main.js", import.meta.url)), "utf8");
  assert.ok(!mainSrc.includes("debrisTunerLabel") && !mainSrc.includes("isBlastCode"), "no tuner HUD or blast key survives");
}

console.log("rocketfx.test.mjs: ok");
