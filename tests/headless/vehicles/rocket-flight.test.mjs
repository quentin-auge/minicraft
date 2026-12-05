// Rocket carve debris: per-tick volume-scaled burst at true intersections,
// vessel-frame gush, fixed shipped look.
// Pure helpers run node-direct; the flush wiring is pinned by source.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

// --- carve debris: true intersections, vessel-frame gush, per-tick volume ---
{
  const { CARVE_TUNE, CARVE_IMPACT_VARIANT_DEFAULT } = await import("../../../src/fx/rocketfx.js");
  assert.deepEqual({ ...CARVE_TUNE }, { distance: 12, density: 16, energy: 1, size: 1.5, life: 0.7 }, "the fixed tune ships the debris look");
  assert.ok(Object.isFrozen(CARVE_TUNE), "the tune is frozen: no live knobs");
  assert.ok(!("CARVE_DEBRIS_HALVES" in await import("../../../src/fx/rocketfx.js")), "no box-size presets survive");
  assert.equal(CARVE_IMPACT_VARIANT_DEFAULT, "fireRingOnly", "fire + ring ship, cubes ride the unified emitter");
  const src = readFileSync(fileURLToPath(new URL("../../../src/vehicles/rocket.js", import.meta.url)), "utf8");
  assert.ok(!src.includes("cycleImpactVariant"), "no variant cycling survives");
  assert.ok(!src.includes("impactVariantName"), "no variant readout survives");
  assert.ok(src.includes("debrisSpawnBox(vesselBox, origin.x"), "visual exclusion uses the pilot union (carve stays tight)");
  assert.ok(!src.includes("function boxEnclosed()"), "no enclosure gate: every carve tick emits");
  assert.ok(!src.includes("heldFaces"), "no one-tick hold survives");
  assert.ok(!src.includes("traverseFaces"), "no traversal sample survives");
  assert.ok(src.includes("CARVE_FACE_FRAME_CAP = 192"), "the frame holds one tick of shaft");
  assert.ok(src.includes("carveFaces = carveFaces.filter((_, i) => i % 2 === 0);"), "past the cap the sample stride-thins");
  assert.ok(src.includes("const cubeCap = Math.round(CARVE_TUNE.density) * k"), "tune-driven cubes keep the front-most walls with a thin-hull floor");
  assert.ok(src.includes('cause: "carve"'), "carve cubes scale with emitted faces through the unified emitter");
  assert.ok(src.includes("n: [f.nx, f.ny, f.nz]"), "every carve face carries its contact normal");
  assert.ok(src.includes('carvePolicy(id) === "detonate"'), "obstacle TNT reads the sweep policy, never a fork");
  assert.ok(src.includes("if (tntHits.length) detonateVesselTnts(tntHits, queueRefreshBlocks);"), "swept TNT detonates as one batch after the pass");
  assert.ok(src.includes("if (upTnt.length) detonateVesselTnts(upTnt, queueRefreshBlocks);"), "liftoff TNT detonates as one batch");
  // No pacing queue anywhere: one manual-grade blast per kind-group,
  // immediate — there is no collected cell left to lose.
  assert.ok(!src.includes("pendingVesselBlasts"), "no vessel blast queue survives");
  assert.ok(!src.includes("drainVesselBlasts"), "no queue drain survives");
  assert.ok(!src.includes("VESSEL_BLAST_"), "no per-tick blast cap survives");
  assert.ok(!src.includes("detonateTntCell("), "the sweep never detonates cell by cell");
  assert.ok(!src.includes("clearTNTBox(x0"), "no box purge survives on the sweep");
  assert.ok(!src.includes("clearTNTBox(ox"), "no box purge survives at liftoff");
  // One batch, manual machinery throughout: multi-seed pool union, manual
  // chains for normals, one wipe per ultra volume — same cost as one hand
  // blast, so no ghost can survive a consumed chain.
  const tnt = readFileSync(fileURLToPath(new URL("../../../src/fx/tnt.js", import.meta.url)), "utf8");
  assert.ok(!tnt.includes("opts.vessel"), "no vessel flag survives: the batch is the manual path");
  assert.ok(tnt.includes("queueChained(x, y, z, kindOf("), "vessel normals ride the manual chain machinery");
  assert.ok(tnt.includes("startClusterJobs(live.map("), "vessel megas walk one multi-seed union");
  assert.ok(tnt.includes("poolBlast(ax, ay, az, kind, members, local);"), "the union detonates through the shared pooled body");
  assert.ok(tnt.includes("explodeBand(x, y, z, kind, refresh);"), "each distinct ultra volume wipes once");
  assert.ok(tnt.includes("function vesselUltraKey(x, y, z)"), "ultra volumes group by identity, never per cell");
  assert.ok(tnt.includes("spawnBlastFx: spawnUltraBlastFx,"), "ultra still owns the inferno recipe");
  assert.ok(tnt.includes("spawnBlastFx(cx, cy, cz, kind);"), "ultra FX still fires on the vessel path");
  assert.ok(tnt.includes("poolLight(ax, ay, az, Rfx, styleKey);"), "pooled light still fires on the vessel path");
  assert.ok(src.includes("dressNoteBreak(dim,"), "the sweep trims garlands like a hand break");
  assert.ok(src.includes("clearCellState(x, y, z, id)"), "the sweep cleans through the unified clearer");
  assert.ok(src.includes("updateDebrisVesselBox()"), "every tick refreshes the hull box");
  assert.ok(src.includes("setDebrisVesselBox(null)"), "parked hulls own no box");
  assert.ok(src.includes('setTntKnockbackMuted(phase !== "parked")'), "the pin wins over the shove off-park");
  assert.ok(src.includes("faces: local, factor: CARVE_FX_FACTOR,"), "fire and ring anchor on the current vessel frame");
  assert.ok(!src.includes("faces: anchorFaces"), "no separate anchor faces survive");
  assert.ok(src.includes("recordBreak(f.x, f.y, f.z"), "debris covers the tick of shaft");
  assert.ok(src.includes("near.slice(0, cubeCap)"), "cubes record the shaft-scaled front-most faces, fire and ring keep them all");
  assert.ok(src.includes("const cubeCap = Math.round(CARVE_TUNE.density) * k"), "the cube cap reads the tune density per meter");
  assert.ok(src.includes("const frameCap = CARVE_FACE_FRAME_CAP * k"), "the frame cap scales with the swept shaft");
  assert.ok(src.includes("frameShaft = dist"), "the flight tick records its swept meters");
  assert.ok(src.includes("setCarveFlowScale(k)"), "the flush scales the emitter refill per meter");
  assert.ok(src.includes("modelCells.length * 2 * k"), "the thin-hull floor scales with the vessel size");
  assert.ok(src.includes("f.rel = [f.x - o.x, f.y - o.y, f.z - o.z]"), "faces store their vessel-frame offset");
  assert.ok(src.includes("x: origin.x + f.rel[0]"), "the flush rebases faces on the current origin");
  assert.ok(!src.includes("f.x += dx"), "no centroid rebase survives");
  assert.ok(!src.includes('playFx("carve"'), "no hull dust call survives");
  assert.ok(src.includes("variant: CARVE_IMPACT_VARIANT_DEFAULT"), "the flush plays the fixed shipped look");
  assert.ok(src.includes("color: f.color ?? null"), "the flush tints every face with its own wall");
  assert.ok(src.includes("export function rocketVelocity()"), "the flush can read the vessel velocity");
  assert.ok(src.includes("return [rvel.x, rvel.y, rvel.z];"), "the velocity reads as a plain triple");
  assert.ok(src.includes("shiftFollowDebris(origin.x - shiftPrev.x"), "live carve debris ride the vessel delta");
  assert.ok(src.includes("shiftInit = false"), "the follow state resets with the rocket");
  assert.ok(src.includes("shiftPrev.copy(origin)"), "the tick records the pose for the next delta");
  const keys = readFileSync(fileURLToPath(new URL("../../../src/player/keys.js", import.meta.url)), "utf8");
  assert.ok(!keys.includes("isImpactVariantCycleCode"), "no variant key survives");
  const main = readFileSync(fileURLToPath(new URL("../../../main.js", import.meta.url)), "utf8");
  assert.ok(main.includes("emitDebris(lot.cells, o)"), "carve cubes still ride the unified emitter");
  assert.ok(main.includes("o.bias = carveRecedeVel(rv)"), "the carve flush passes the fixed local recede");
  assert.ok(main.includes("o.lifeScale = carveLifeScale(rv)"), "the carve flush thins the lingering cloud at low speed");
  assert.ok(main.includes("o.follow = true"), "the carve flush pins the shards to the vessel frame");
  assert.ok(!main.includes("cycleImpactVariant"), "no variant cursor survives");
  assert.ok(!main.includes("impactVariantName"), "no variant readout survives");
  assert.ok(!main.includes("rocketBoostInfo"), "no boost readout survives");
  assert.ok(!main.includes("| boost"), "no boost HUD suffix survives");
  console.log("PASS rocketflight-debris-box");
}

// --- flight caps: soft decay both sides, no snap, hardcoded FOV feel, v HUD ---
{
  const src = readFileSync(fileURLToPath(new URL("../../../src/vehicles/rocket.js", import.meta.url)), "utf8");
  assert.ok(!src.includes("if (rvel.y > cap) rvel.y = cap;"), "no hard snap survives");
  assert.ok(!src.includes("if (rvel.y < -cap) rvel.y = -cap;"), "no hard snap from below survives");
  assert.ok(src.includes("Math.max(cap, rvel.y - dec)"), "overspeed decays instead of snapping");
  assert.ok(src.includes("Math.min(-cap, rvel.y + dec)"), "underspeed decays instead of snapping");
  assert.ok(src.includes("BRAKE_K = 1.5"), "opposition brake ships at 1.5/s");
  assert.ok(src.includes("BRAKE_REF = BOOST_SPEED"), "the brake elbow sits at the base envelope");
  assert.ok(src.includes("function brakeOpp(v)"), "the opposition law is one shared helper");
  assert.ok(src.includes("v <= BRAKE_REF ? BRAKE_K * v : BRAKE_K * Math.sqrt(v * BRAKE_REF)"), "linear to the envelope, square-root past it");
  assert.ok(src.includes("brakeOpp(-rvel.y)"), "up-thrust brakes a fall through the helper");
  assert.ok(src.includes("brakeOpp(rvel.y)"), "down-thrust brakes a climb through the helper");
  assert.ok(!src.includes("rvel.x = cap") && !src.includes("rvel.z = cap"), "horizontal stays free of any cap");
  assert.ok(src.includes("VOID_CAP = 1000"), "void ceiling ships at 1000");
  assert.ok(src.includes("Math.min((MAX_SPEED + (BOOST_SPEED - MAX_SPEED) * boostF) * spaceF, VOID_CAP)"), "the vertical cap is clipped to the void ceiling");
  assert.ok(src.includes("landingDistBox(origin.x, yBottom, origin.z, vesselBox)"), "descent reads the bbox body gap");
  assert.ok(src.includes("gapBelowFootprint(getBlock, origin.x, yBottom, origin.z, vesselBox, SPACE_BUFFER)"), "descent scans voxels under the footprint");
  assert.ok(src.includes("spaceFactorFromDist(Math.min(bodyGap, voxGap))"), "descent caps on the nearest surface, body or voxel");
  assert.ok(src.includes("descentBrake(origin.y, -rvel.y, cap)"), "descent brakes on the surface-to-reveal energy curve");
  assert.ok(src.includes("Math.min(-cap, rvel.y + brake * dt)"), "the brake eases to the cap, never past it, never a snap");
  assert.ok(!src.includes("rvel.y = -cap;"), "the brake never assigns the cap directly");
  assert.ok(src.includes("export function rocketSpeed()"), "hull speed is exported for the HUD");
  assert.ok(src.includes("export function rocketThrustF()"), "the gliding climb push is exported for the punch feel");
  assert.ok(src.includes("export function rocketBrakeF()"), "the gliding descent push is exported for the punch feel");
  const main = readFileSync(fileURLToPath(new URL("../../../main.js", import.meta.url)), "utf8");
  assert.ok(main.includes('" | v = " + Math.round(rocketFlying() ? rocketSpeed() : vel.length()))'), "the debug HUD shows the scalar speed");
  assert.ok(!main.includes("debrisHud()"), "no debris tuning readout survives in the HUD");
  // Fixed look, no key binding: E and the digits own nothing.
  assert.ok(!main.includes('"KeyE"'), "E owns nothing, the carve look is fixed");
  assert.ok(!main.includes('"Digit1"'), "no digit tuning survives, the carve look is fixed");
  assert.ok(main.includes("fovFeelOffset(rocketSpeed(), rocketThrustF(), rocketBrakeF())"), "the loop feeds speed and command to the hardcoded feel");
  assert.ok(!main.includes("rocketClampEye"), "no eye offset survives in flight");
  assert.ok(!src.includes("rocketClampEye"), "no dead clamp survives in the runtime");
  console.log("PASS rocketflight-softcap-hud");
}

console.log("rocket-flight.test.mjs: ok");
