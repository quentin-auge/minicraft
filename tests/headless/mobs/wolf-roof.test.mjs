// Wolf roof climb: the village pyramid tiers (7x7 slab, rings inset 1
// per tier at vy+5/+6/+7, apex vy+8 — world/village.js placeHouses) are
// 1-cell treads with +1 risers. The wolf's long nose disc (along 1.07,
// reach 1.34) used to stall at every centred riser: the lip landing's
// radius-shrink allowance (lipGraze in step.js) cannot clear a tread
// whose far edge the disc CENTRE already passes. noseDiscForAllow now
// pulls the centre back by the excess so the disc front caps at the
// lip allowance — pig/cow (front already ≤ cap) are bit-identical.
// This rig pins parity: pig, cow and wolf all climb ground -> apex and
// tier-A edge -> apex on the centred face. Real mover, real voxels.
import assert from "node:assert/strict";
import { STONE } from "../../../src/core/blocks.js";
import { setDimension, resetWorld, setBlock } from "../../../src/core/store.js";
import { LIVESTOCK_SPECS, specCircles } from "../../../src/mobs/livestock.js";
import { FARM_WALK, tickFarmMob } from "../../../src/mobs/mover.js";
import { clearEntryClaims } from "../../../src/mobs/entry.js";
import { NO_EXPIRY } from "../../../src/mobs/step.js";

function buildPyramid() {
  resetWorld("over"); clearEntryClaims(); setDimension("over");
  for (let x = -4; x <= 10; x++) for (let z = -4; z <= 10; z++) setBlock(x, 0, z, STONE); // ground top 1
  for (let x = 0; x <= 6; x++) for (let z = 0; z <= 6; z++) setBlock(x, 1, z, STONE);   // tier A top 2 (7x7)
  for (let x = 1; x <= 5; x++) for (let z = 1; z <= 5; z++) setBlock(x, 2, z, STONE);   // tier B top 3 (5x5)
  for (let x = 2; x <= 4; x++) for (let z = 2; z <= 4; z++) setBlock(x, 3, z, STONE);   // tier C top 4 (3x3)
  setBlock(3, 4, 3, STONE);                                                              // apex top 5
}
function makeMob(kind, x, y, z, yaw) {
  const spec = LIVESTOCK_SPECS[kind], shape = specCircles(spec);
  return {
    type: kind, dim: "over", pos: { x, y, z }, vel: { y: 0 },
    hw: shape.hw, h: shape.h, nose: shape.nose, tail: shape.tail,
    maxDrop: spec.drop ?? 1, stepUp: spec.stepUp ?? 0, alive: true, root: null,
    floatCapable: true, yaw, yawTarget: yaw, target: null, wanderT: NO_EXPIRY,
    legPhase: 0, speed: FARM_WALK, stuckT: 0, lastX: x, lastZ: z, fallFrom: y,
    lane: null, servoStall: 0, roam: null, followLine: null, followCool: 0,
    turnHold: 0, entryScanT: 0, jrng: null, wallFollow: false, oneWide: false,
    tunnelPass: false, inPassage: false, passage: null, entryCoolT: 0, entryCoolKey: null,
  };
}
function mulberry32(a) {
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
// Head north (+z) onto the centred south face, target the apex cell.
function climb(kind, sx, sy, sz, seed = 7) {
  buildPyramid();
  const mob = makeMob(kind, sx, sy, sz, 0);
  mob.target = { x: 3.5, z: 3.5 };
  const realRandom = Math.random;
  Math.random = mulberry32(seed);
  let reached = false, maxY = sy;
  try {
    for (let t = 0; t < 900; t++) {
      tickFarmMob(mob, 1 / 60, () => mob.target);
      maxY = Math.max(maxY, mob.pos.y);
      if (mob.pos.y > 4.5 && Math.hypot(mob.pos.x - 3.5, mob.pos.z - 3.5) < 1.0) { reached = true; break; }
    }
  } finally {
    Math.random = realRandom;
  }
  return { reached, maxY, mob };
}

for (const kind of ["pig", "cow", "wolf", "villager", "baby_villager"]) {
  const g = climb(kind, 3.5, 1, -1.5);
  assert.ok(g.reached, `roof ${kind}: ground face climbs to the apex (y=${g.mob.pos.y.toFixed(2)} @ ${g.mob.pos.x.toFixed(2)},${g.mob.pos.z.toFixed(2)})`);
  const a = climb(kind, 3.5, 2, 0.5);
  assert.ok(a.reached, `roof ${kind}: tier-A edge climbs to the apex (y=${a.mob.pos.y.toFixed(2)} @ ${a.mob.pos.x.toFixed(2)},${a.mob.pos.z.toFixed(2)})`);
}
console.log("wolf-roof: all PASS");
