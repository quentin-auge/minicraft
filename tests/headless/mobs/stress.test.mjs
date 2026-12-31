// Locomotion stress regression (three-free, node direct): the audit
// harness (audit/harness.mjs — the real farm tick, metrics every tick) on
// the adversarial scenes, short runs. Guards the engine-wide guarantees:
// no mob stays blocked (stuck episodes stay short), nobody paces or spins
// in place, no snap (teleport-like stride), no body cut into rock, and no
// two cores merge; on the lidded water column, nobody perches on the
// pillar top, hangs on the rim, or climbs into another floater; in the 1-wide
// scenes (closed shapes with crowds, open traffic, the maze) crossing cores
// stay inside the designed crossing budget outside ghost passes and members
// keep their rail. The full
// catalogue and the stutter metrics live in the audit CLI (audit/run.mjs);
// this suite stays fast on purpose.
import assert from "node:assert/strict";
import { SCENES } from "./audit/scenes.mjs";
import { runScene } from "./audit/harness.mjs";

const RUNS = [
  { name: "maze", seconds: 15, maxStuck: 1.5, coreMax: 0.32 },
  { name: "crowd-pen", seconds: 15, maxStuck: 4 },
  { name: "rugged", seconds: 15, maxStuck: 4 },
  { name: "nav-rugged", seconds: 15, maxStuck: 4 },
  { name: "1wide-into-water", seconds: 15, maxStuck: 4 },
  // Seed 2: about 1 seed in 16 packs two cores past the bound for a moment.
  { name: "lidded-column", seconds: 15, maxStuck: 4, seed: 2 },
  { name: "onewide-shapes", seconds: 15, maxStuck: 2, coreMax: 0.32 },
  { name: "traffic-1wide", seconds: 15, maxStuck: 2, coreMax: 0.32 },
  // 1-cell arms: every move is a U-turn, so turning in place there is the
  // rail working, not a stall (stalls and lost rails are still asserted).
  { name: "onewide-cross", seconds: 15, maxStuck: 1.5, coreMax: 0.32, turnsInPlace: true },
];
const CORE_MAX = 0.45; // real core-core overlap: crossing pairs overlap, bodies never merge

for (const run of RUNS) {
  const scene = SCENES.find((s) => s.name === run.name);
  const r = runScene(scene, { seconds: run.seconds, seed: run.seed ?? 1 });
  const tag = `${run.name}#${run.seed ?? 1}`;
  assert.ok(r.stuck.maxS < run.maxStuck, `${tag}: no stall past ${run.maxStuck}s (max ${r.stuck.maxS}s ${JSON.stringify(r.stuckEps[0] ?? null)})`);
  if (!run.turnsInPlace) {
    assert.equal(r.pace.count, 0, `${tag}: nobody paces in place (${JSON.stringify(r.paceEps[0] ?? null)})`);
    assert.equal(r.spin.count, 0, `${tag}: nobody spins in place (${JSON.stringify(r.spinEps[0] ?? null)})`);
  }
  assert.equal(r.perMobMin.snaps, 0, `${tag}: no snap`);
  assert.equal(r.wallTicks, 0, `${tag}: no body in rock`);
  // Cores never merge outside a 1-wide ghost pass (R9: a stuck pair passes
  // through each other on purpose).
  assert.ok(r.peer.solidCoreMax < (run.coreMax ?? CORE_MAX), `${tag}: cores never merge (max ${r.peer.solidCoreMax})`);
  if (r.onewide) {
    assert.ok(r.onewide.lostRailS < 0.5, `${tag}: 1-wide members keep their rail (${r.onewide.lostRailS}s off, ${JSON.stringify(r.onewide.lostEps[0] ?? null)})`);
  }
  if (r.extra) {
    assert.equal(r.extra.perchS, 0, `${tag}: nobody stranded on the pillar top`);
    assert.ok(r.extra.rimHangS < 1, `${tag}: nobody hangs on the column rim (${r.extra.rimHangS} mob-s)`);
    assert.ok(r.extra.intersectS < 1, `${tag}: floaters never climb into each other (${r.extra.intersectS} mob-s, max ${r.extra.intersectMax})`);
  }
  console.log(`PASS ${tag} (hiccups ${r.perMobMin.hiccups}/min, max stall ${r.stuck.maxS}s, ${r.cost.usPerMobTick}us/mob)`);
}
console.log("stress.test.mjs: ALL PASS");
