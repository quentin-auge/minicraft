// Soaked-dirt dispatch inside a faithful village pen: grass floor, closed
// LOG ring, 1-deep water trough, scattered flowers — the exact geometry the
// browser pen has, at a non-trivial altitude. A soaked dirt inside must
// still assign, walk, dwell and dry (this is the browser scenario that
// reported silence).
import assert from "node:assert/strict";
import { AIR, DIRT, STONE, WATER, GRASS, LOG, FLOWER } from "../../../src/core/blocks.js";
import { setDimension, resetWorld, setBlock, getBlock } from "../../../src/core/store.js";
import { LIVESTOCK_SPECS, specCircles } from "../../../src/mobs/livestock.js";
// The browser resolves the walk capability through the mob registry
// (farm.js registers pig/cow at load; headless has no three, so the rig
// registers the same shape through the three-free registry instead).
import { registerMobType } from "../../../src/mobs/registry.js";
const KINDS = ["pig", "cow", "cat", "wolf", "villager", "baby_villager"];
for (const kind of KINDS) registerMobType({ key: kind, capabilities: { walk: true, float: true, grabbable: true } });
import { FARM_WALK, tickFarmMob } from "../../../src/mobs/mover.js";
import { NO_EXPIRY } from "../../../src/mobs/step.js";
import {
  armReaction, tickReactions, variantAt, resetReactionMemory,
} from "../../../src/world/reactions.js";
import {
  noteSoakSettled, tickSoak, soakPending, resetSoak,
} from "../../../src/mobs/soak.js";
import { resetPines } from "../../../src/world/pines.js";

const DT = 1 / 60;
const VY = 10; // pen floor level, like a leveled village height

function mulberry32(a) {
  return function () {
    a |= 0; a = a + 0x6D2B79F5 | 0;
    let t = Math.imul(a ^ a >>> 15, 1 | a);
    t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
    return ((t ^ t >>> 14) >>> 0) / 4294967296;
  };
}

function makeMob(x, y, z, seed = 1, kind = "pig") {
  const spec = LIVESTOCK_SPECS[kind];
  const shape = specCircles(spec);
  return {
    type: kind, dim: "over", pos: { x, y, z }, vel: { x: 0, y: 0, z: 0 },
    hw: shape.hw, h: shape.h, nose: shape.nose, tail: shape.tail,
    maxDrop: spec.drop ?? 1, stepUp: spec.stepUp ?? 0, alive: true, root: null,
    // No explicit capabilities: like the browser farm mob, the walk
    // capability resolves through the registry fallback.
    yaw: 0, yawTarget: 0, target: null, wanderT: NO_EXPIRY,
    legPhase: 0, speed: FARM_WALK, rand: mulberry32(seed),
    stuckT: 0, lastX: x, lastZ: z, fallFrom: y, lane: null, servoStall: 0,
    blendFrom: null, blendT: 0, roam: null, followLine: null, followCool: 0,
    turnHold: 0, entryScanT: 0, jrng: null, stepRng: null, stepping: false,
    wallFollow: false, oneWide: false, tunnelPass: false, inPassage: false, passage: null,
    entryCoolT: 0, entryCoolKey: null,
  };
}

// Faithful pen: grass floor, closed LOG post ring, 2x2 1-deep trough,
// flowers on the grass — then dirt placed + watered inside like a player.
function buildPen() {
  resetWorld("over");
  setDimension("over");
  resetReactionMemory();
  resetSoak();
  resetPines();
  for (let x = -5; x <= 5; x++) for (let z = -5; z <= 5; z++) {
    setBlock(x, VY, z, GRASS);
    setBlock(x, VY + 1, z, AIR);
    setBlock(x, VY + 2, z, AIR);
  }
  for (let x = -5; x <= 5; x++) for (let z = -5; z <= 5; z++) {
    if (x !== -5 && x !== 5 && z !== -5 && z !== 5) continue;
    setBlock(x, VY + 1, z, LOG);
  }
  // Trough in the corner: stone bottom, 1-deep water.
  for (let x = 3; x <= 4; x++) for (let z = 3; z <= 4; z++) {
    setBlock(x, VY, z, STONE);
    setBlock(x, VY + 1, z, WATER);
  }
  setBlock(-3, VY + 1, 2, FLOWER);
  setBlock(2, VY + 1, -2, FLOWER);
}

const stay = (m) => ({ x: m.pos.x, z: m.pos.z });

// Every rig below resets the world (buildPen), so it runs per kind.
for (const KIND of KINDS) {

// --- dirt inside the pen, mob 3 away on the grass ---
buildPen();
setBlock(0, VY + 1, 0, DIRT);
assert.equal(armReaction(0, VY + 1, 0, WATER)?.armed, true, "pen: arms on placed dirt");
tickReactions(0.5);
assert.equal(variantAt(0, VY + 1, 0), "wet_water", "pen: settles wet");
noteSoakSettled("over", 0, VY + 1, 0);
const pig = makeMob(-3.5, VY + 1, 0.5, 7, KIND);
for (let t = 0; t < 5; t++) {
  tickFarmMob(pig, DT, stay, pig.rand, null, null);
  tickSoak(DT, [pig]);
}
assert.ok(pig._soakQueue?.length === 1, "pen: the pen mob is assigned (no capabilities field, registry fallback)");
assert.equal(soakPending("over").length, 0, "pen: pending drains on assign");
let done = false;
for (let t = 0; t < 3000; t++) {
  tickFarmMob(pig, DT, stay, pig.rand, null, null);
  tickSoak(DT, [pig]);
  if (variantAt(0, VY + 1, 0) == null) { done = true; break; }
}
assert.ok(done, "pen: the block unsoaks after walk + dwell");
for (let t = 0; t < 3000 && getBlock(0, VY + 1, 0) !== LOG; t++) {
  tickFarmMob(pig, DT, stay, pig.rand, null, null);
  tickSoak(DT, [pig]);
}
assert.equal(getBlock(0, VY + 1, 0), LOG, "pen: the dirt becomes the pine stump");
for (let t = 0; t < 120 && pig._soakQueue; t++) {
  tickFarmMob(pig, DT, stay, pig.rand, null, null);
  tickSoak(DT, [pig]);
}
assert.ok(!pig._soakQueue, "pen: mob released");
console.log("PASS pen-soak dispatch");

// --- dirt beside the trough: water side goals refuse, grass sides serve ---
buildPen();
setBlock(1, VY + 1, 3, DIRT);
assert.equal(armReaction(1, VY + 1, 3, WATER)?.armed, true, "trough: arms");
tickReactions(0.5);
noteSoakSettled("over", 1, VY + 1, 3);
const pig2 = makeMob(-2.5, VY + 1, 3.5, 9, KIND);
for (let t = 0; t < 10; t++) {
  tickFarmMob(pig2, DT, stay, pig2.rand, null, null);
  tickSoak(DT, [pig2]);
}
assert.ok(pig2._soakQueue?.length === 1, "trough: assigns around the water");
console.log("PASS pen-soak trough side");

} // KINDS

console.log("PASS pen-soak");
