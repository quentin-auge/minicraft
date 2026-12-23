// Smooth 1-wide pen-hole crossings: oblique entries thread the hole
// without rubbing the jambs — free roam and nav alike, both directions.
// The approach straightens onto the axis out of nose reach, the dock
// pivots in the clear, and the push threads axially. The bar is strict:
// zero nose contact near the hole (not just no slowdown).
import assert from "node:assert/strict";
import { STONE } from "../../../src/core/blocks.js";
import { setDimension, resetWorld, setBlock } from "../../../src/core/store.js";
import { LIVESTOCK_SPECS, specCircles } from "../../../src/mobs/livestock.js";
import { FARM_WALK, tickFarmMob, aabbIntersectsSolid } from "../../../src/mobs/mover.js";
import { NO_EXPIRY } from "../../../src/mobs/step.js";
import { assignNav } from "../../../src/mobs/nav.js";
import { clearEntryClaims } from "../../../src/mobs/entry.js";

const DT = 1 / 60;
const FEET = 1;

function mulberry32(a) {
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function makeTestMob(kind, x, y, z, yaw) {
  const spec = LIVESTOCK_SPECS[kind];
  const shape = specCircles(spec);
  return {
    type: kind, dim: "over", pos: { x, y, z }, vel: { y: 0 },
    hw: shape.hw, h: shape.h, nose: shape.nose, tail: shape.tail,
    maxDrop: spec.drop ?? 1, stepUp: spec.stepUp ?? 0, alive: true, root: null,
    floatCapable: true,
    yaw, yawTarget: yaw, target: null, wanderT: NO_EXPIRY,
    legPhase: 0, speed: FARM_WALK,
    stuckT: 0, lastX: x, lastZ: z, fallFrom: y, lane: null, servoStall: 0,
    blendFrom: null, blendT: 0, roam: null, followLine: null, followCool: 0,
    turnHold: 0, entryScanT: 0, jrng: null, wallFollow: false, oneWide: false,
    tunnelPass: false, inPassage: false, passage: null, entryCoolT: 0, entryCoolKey: null,
  };
}

// 1-wide hole at (2,0) in a 2-high stone ring.
function buildPenRing() {
  resetWorld("over"); clearEntryClaims(); setDimension("over");
  for (let x = -8; x <= 8; x++) for (let z = -8; z <= 8; z++) setBlock(x, 0, z, STONE);
  for (let x = -2; x <= 2; x++) for (const z of [-2, 2]) { setBlock(x, 1, z, STONE); setBlock(x, 2, z, STONE); }
  for (let z = -1; z <= 1; z++) for (const x of [-2, 2]) {
    if (x === 2 && z === 0) continue;
    setBlock(x, 1, z, STONE); setBlock(x, 2, z, STONE);
  }
}

{
  const noseHit = (mob) => {
    const gx = mob.pos.x + Math.sin(mob.yaw) * mob.nose.along;
    const gz = mob.pos.z + Math.cos(mob.yaw) * mob.nose.along;
    return aabbIntersectsSolid(gx, mob.pos.y, gz, mob.nose.r, mob.h);
  };
  for (const KIND of ["pig", "cow", "cat", "wolf", "villager", "baby_villager"]) for (const [label, sx, sz, tx, tz, useNav] of [
    ["out", 4.5, 1.8, 0.5, 0.5, false], ["out", 4.5, 1.8, 0.5, 0.5, true],
    ["in", 0.5, -0.3, 4.5, 0.5, false], ["in", 0.5, -0.3, 4.5, 0.5, true],
  ]) {
    for (let s = 1; s <= 4; s++) {
      buildPenRing();
      const mob = makeTestMob(KIND, sx, FEET, sz, Math.atan2(tx - sx, tz - sz));
      const out = { x: tx, z: tz };
      if (useNav) assignNav(mob, out, { capabilities: { walk: true } });
      else mob.target = { ...out };
      const realRandom = Math.random;
      Math.random = mulberry32(1000 + s);
      let rub = 0, rubSlow = 0, rubStall = 0, rubRun = 0, done = -1;
      let px = sx, pz = sz;
      try {
        for (let t = 0; t < 1500; t++) {
          tickFarmMob(mob, DT, () => out);
          const sp = Math.hypot(mob.pos.x - px, mob.pos.z - pz) / DT;
          px = mob.pos.x; pz = mob.pos.z;
          const nearHole = Math.abs(mob.pos.x - 2.5) < 1.5 && Math.abs(mob.pos.z - 0.5) < 1.5;
          // A stall run is consecutive nose contact without progress: a
          // clean pivot in the clear never touches, so it never counts.
          if (nearHole && noseHit(mob)) {
            rub++;
            if (sp < 0.8 * FARM_WALK) rubSlow++;
            if (sp < 0.5 * FARM_WALK) {
              rubRun++;
              if (rubRun === 6) rubStall++;
            } else rubRun = 0;
          } else rubRun = 0;
          if ((sx > 2 && mob.pos.x < 1.5) || (sx < 2 && mob.pos.x > 2.5)) { done = t; break; }
        }
      } finally {
        Math.random = realRandom;
      }
      const tag = `pen-hole-smooth ${KIND} ${useNav ? "nav" : "free"} ${label} seed${s}`;
      assert.ok(done >= 0, `${tag}: threaded the hole (t=${done})`);
      assert.equal(rub, 0, `${tag}: no nose contact near the hole (got ${rub} ticks)`);
      assert.equal(rubSlow, 0, `${tag}: no slowed rub (got ${rubSlow})`);
      assert.equal(rubStall, 0, `${tag}: no stalled rub run near the hole`);
    }
  }
}
console.log("PASS pen-hole-smooth");
