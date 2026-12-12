// Normal TNT blasts read at full colour at any range: their flash and
// burst materials are fog-free (fogOff), exactly like the mega shells —
// a fogged flash turns to the fog colour, which is pure black against
// the space sky. The spawners keep fogging by default for every other
// caller, and the pooled-burst signature segregates the two variants so
// a recycled cloud never carries the wrong material (verified by expiring
// a fogged burst into the freelist and spawning both variants back).
// Run: node --import ./tests/headless/three-register.mjs <this file>
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { initFx, spawnBurst, spawnBurstBatch, spawnFlashBatch, tickFx } from "../../../src/fx/particles.js";

const parts = readFileSync(fileURLToPath(new URL("../../../src/fx/particles.js", import.meta.url)), "utf8");
const tnt = readFileSync(fileURLToPath(new URL("../../../src/fx/tnt.js", import.meta.url)), "utf8");

const added = [];
initFx({ add: (o) => added.push(o), remove: () => {} });
const lastMat = () => added[added.length - 1].material;

// --- fogOff reaches the material on every normal-blast spawner --------
{
  spawnBurst({ x: 0, y: 0, z: 0, count: 2, fogOff: true });
  assert.equal(lastMat().fog, false, "spawnBurst fogOff reads fog-free");
  spawnBurstBatch({ centers: [[0, 0, 0]], count: 2, fogOff: true });
  assert.equal(lastMat().fog, false, "spawnBurstBatch fogOff reads fog-free");
  spawnFlashBatch({ centers: [[0, 0, 0]], fogOff: true });
  assert.equal(lastMat().fog, false, "spawnFlashBatch fogOff reads fog-free");
  console.log("PASS blast-fog-fogoff-materials");
}

// --- the default stays fogged for every other caller -------------------
{
  spawnBurst({ x: 0, y: 0, z: 0, count: 2 });
  assert.equal(lastMat().fog, true, "spawnBurst defaults to fogged");
  spawnBurstBatch({ centers: [[0, 0, 0]], count: 2 });
  assert.equal(lastMat().fog, true, "spawnBurstBatch defaults to fogged");
  spawnFlashBatch({ centers: [[0, 0, 0]] });
  assert.equal(lastMat().fog, true, "spawnFlashBatch defaults to fogged");
  console.log("PASS blast-fog-default-fogged");
}

// --- the burst pools never recycle across the fog variant --------------
{
  spawnBurst({ x: 0, y: 0, z: 0, count: 2, life: 0.05 });
  const foggedPts = added[added.length - 1];
  assert.equal(foggedPts.material.fog, true, "the expiring burst starts fogged");
  tickFx(0.1); // expiry returns it to the freelist
  spawnBurst({ x: 0, y: 0, z: 0, count: 2, fogOff: true });
  const fogFreePts = added[added.length - 1];
  assert.notEqual(fogFreePts, foggedPts, "a fog-free burst never recycles the fogged pool entry");
  assert.equal(fogFreePts.material.fog, false, "the fog-free spawn carries its own material");
  spawnBurst({ x: 0, y: 0, z: 0, count: 2 });
  assert.equal(added[added.length - 1], foggedPts, "a fogged spawn recycles the fogged pool entry");
  console.log("PASS blast-fog-pool-recycling");
}
{
  // (source pin: the signature string itself, both burst spawners)
  const sigs = parts.match(/const sig = size \+ "\|" \+ \(additive \? 1 : 0\) \+ "\|" \+ \(foreground \? 1 : 0\) \+ "\|" \+ \(fogOff \? 1 : 0\);/g) ?? [];
  assert.equal(sigs.length, 2, "spawnBurst and spawnBurstBatch both segregate fogOff in the pool signature");
  assert.ok(parts.includes("spawnBurst({ ...seed, additive: true, fogOff: true });"), "the fog-free single burst prewarms");
  assert.ok(parts.includes("spawnBurstBatch({ centers: [[0.5, -100, 0.5]], count: 1, life: 0.05, fogOff: true });"), "the fog-free batch burst prewarms");
  console.log("PASS blast-fog-pool-segregation");
}

// --- normal TNT blast presentation opts in, mega paths untouched -------
{
  assert.ok(tnt.includes("spawnFlashBatch({ centers, life: 0.28, size: 1, growth: 4.2, fogOff: true });"), "chained blast flash is fog-free");
  assert.ok(tnt.includes("spawnBurstBatch({ centers, count: kind.burst, fogOff: true });"), "chained blast burst is fog-free");
  assert.ok(tnt.includes("spawnFlash({ x: x + 0.5, y: y + 0.5, z: z + 0.5, fogOff: true });"), "single blast flash is fog-free");
  assert.ok(tnt.includes("spawnBurst({ x: x + 0.5, y: y + 0.5, z: z + 0.5, count: kind.burst, fogOff: true });"), "single blast burst is fog-free");
  console.log("PASS blast-fog-tnt-call-sites");
}
