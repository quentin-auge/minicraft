// Transparent compositing bands: the ladder in src/render/orders.js is the
// single source of truth, and the migrated call sites must consume it. The
// regression this guards: the moving rocket hull once carried the default
// renderOrder 0 and wrote depth, so it was drawn before the world's liquid
// sheets (10/11) and erased all water behind the transparent hull.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { ORDERS } from "../../../src/render/orders.js";

const src = (rel) => readFileSync(fileURLToPath(new URL("../../../src/" + rel, import.meta.url)), "utf8");

// 1. The ladder is strictly increasing and complete.
{
  const ladder = [
    "LIQUID_OUTSIDE", "LIQUID_INSIDE", "MOTE",
    "CLEAR", "VEHICLE", "VEHICLE_GLASS", "VEHICLE_FX",
  ];
  for (let i = 0; i < ladder.length; i++) {
    assert.equal(typeof ORDERS[ladder[i]], "number", ladder[i] + " exists");
    if (i) assert.ok(ORDERS[ladder[i]] > ORDERS[ladder[i - 1]], ladder[i] + " sits above " + ladder[i - 1]);
  }
  assert.equal(Object.keys(ORDERS).length, ladder.length, "no undocumented band");
  console.log("PASS orders-ladder");
}

// 2. No raw numeric renderOrder assignments survive in the migrated modules:
//    a literal is how the hull/water inversion came back before.
{
  for (const rel of ["render/mesher.js", "render/chainproxy.js", "fx/nether.js", "fx/rocketimpact.js", "vehicles/rocket.js"]) {
    assert.ok(!/renderOrder\s*=\s*\d/.test(src(rel)), rel + " has no numeric renderOrder");
  }
  console.log("PASS orders-no-literals");
}

// 3. The migrated call sites consume the bands they should.
{
  const mesher = src("render/mesher.js");
  assert.match(mesher, /ORDERS\.CLEAR/, "mesher clear band");
  assert.match(mesher, /ORDERS\.LIQUID_OUTSIDE/, "mesher outside liquid band");
  assert.match(mesher, /ORDERS\.LIQUID_INSIDE/, "mesher inside/pocket liquid band");
  assert.match(src("render/chainproxy.js"), /ORDERS\.LIQUID_OUTSIDE/, "chain proxy liquid band");
  assert.match(src("fx/nether.js"), /ORDERS\.MOTE/, "nether motes band");
  console.log("PASS orders-consumers");
}

// 4. Liquid aspect stays the original one (outside/inside/pocket sheets
//    write depth, overworld water outside reads 0.95); the only targeted
//    exceptions are at content boundaries in the mesher walk, dispatched
//    by BLOCK_INFO capability never by id: non-solid content neighbors
//    route to the pocket bucket (blooms read as trapped air),
//    see-through solid neighbors (solid but non-opaque) to the
//    depthless attenuated clear pair, so a submerged window composites
//    instead of being depth-erased.
{
  const textures = src("core/textures.js");
  assert.match(textures, /outside: \{ side: THREE\.FrontSide, spec: "outside", tex: "outside", depthWrite: true \}/, "outside sheet writes depth");
  assert.match(textures, /inside: \{ side: THREE\.BackSide, spec: "outside", tex: "outside", depthWrite: true \}/, "inside sheet writes depth");
  assert.match(textures, /pocket: \{ side: THREE\.BackSide, spec: "inside", tex: "inside", depthWrite: true \}/, "pocket sheet writes depth");
  assert.match(textures, /outsideClear: \{ side: THREE\.FrontSide, spec: "outside", tex: "outside", depthWrite: false \}/, "clear front depthless");
  assert.match(textures, /insideClear: \{ side: THREE\.BackSide, spec: "outside", tex: "outside", depthWrite: false \}/, "clear back depthless");
  assert.match(textures, /CLEAR_FACE_SCALE = 0\.45/, "clear attenuation");
  assert.match(textures, /outside: \{ opacity: 0\.95 \}/, "overworld water surface back to the baked pick");
  assert.doesNotMatch(textures, /setLiquidEyeScale/, "no global eye attenuation in textures");
  const mesher = src("render/mesher.js");
  assert.match(mesher, /if \(nbInfo && nbInfo\.solid && !nbInfo\.opaque\) \{[\s\S]*?pushQuad\(liquidsClearOut/, "see-through solid neighbors take the clear pair");
  assert.match(mesher, /!nbInfo\.solid && !nbInfo\.opaque && !isLiquid\(nb\)/, "non-solid content neighbors read as pockets");
  assert.match(mesher, /role: "outsideClear"/, "clear front meshed");
  assert.match(mesher, /role: "insideClear"/, "clear back meshed");
  assert.doesNotMatch(mesher, /nb === GLASS|nb === FLOWER/, "no per-id boundary forks remain");
  assert.doesNotMatch(mesher, /setRegionLiquidEye/, "no region eye attenuation");
  assert.doesNotMatch(src("render/waterfog.js"), /eyeSheetScale/, "no eye curve in waterfog");
  const main = readFileSync(fileURLToPath(new URL("../../../main.js", import.meta.url)), "utf8");
  assert.doesNotMatch(main, /setLiquidEyeScale|submergeState/, "main carries no eye driver");
  console.log("PASS orders-clear-sheets");
}

// 5. The moving rocket hull composites above the liquids: hull blocks at
//    ORDERS.VEHICLE, its glass one band higher (never tinted by hull blocks),
//    the thruster FX highest; and the hull glass stays depthless (a window,
//    not an occluder) while every solid hull id keeps writing depth.
{
  const rocket = src("vehicles/rocket.js");
  assert.match(
    rocket,
    /mesh\.renderOrder = id === GLASS \? ORDERS\.VEHICLE_GLASS : ORDERS\.VEHICLE/,
    "hull blocks and hull glass bands"
  );
  assert.match(rocket, /c\.depthWrite = src\.depthWrite \?\? true/, "hull depth follows the source");
  // The thruster FX band lives with the FX engine now: every rocket layer
  // draws on the vehicle FX band, so the engine owns it, not the runtime.
  assert.match(src("fx/rocketimpact.js"), /ORDERS\.VEHICLE_FX/, "thruster FX band");
  assert.ok(
    ORDERS.VEHICLE > ORDERS.LIQUID_INSIDE,
    "the hull is always drawn after the liquid sheets"
  );
  console.log("PASS orders-rocket-hull");
}

// 6. Faded mob riders composite like the hull: the ride() clone is
//    depthless on ORDERS.VEHICLE (drawn after the liquid sheets, like the
//    hull blocks), and unride() restores the mesh order with the material.
//    The regression this guards: the clone carried the default renderOrder 0
//    and wrote depth, so it was drawn before the liquids and erased all
//    water behind a transparent rider — the hull's old inversion.
{
  const rocket = src("vehicles/rocket.js");
  assert.match(rocket, /c\.depthWrite = false/, "rider clone stays depthless");
  assert.match(rocket, /o\.renderOrder = ORDERS\.VEHICLE/, "riders ride the vehicle band");
  assert.match(rocket, /pairs\.push\(\[o, o\.material, c, o\.renderOrder, c\.opacity \?\? 1\]\)/, "ride saves the mesh order and its base opacity");
  assert.match(rocket, /mesh\.renderOrder = order/, "unride restores the mesh order");
  assert.ok(
    ORDERS.VEHICLE > ORDERS.LIQUID_INSIDE,
    "riders are always drawn after the liquid sheets"
  );
  console.log("PASS orders-riders");
}
