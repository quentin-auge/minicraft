// Debris flow under saturation + chain remesh pacing (three-free,
// node-direct): the pools never steal a live burst, emission thins to the
// free capacity, expiry desynchronizes, spawns read no trig, settled
// bursts skip, and the chain release/drain stay budgeted. Backend behavior
// is pinned by source (particles.js needs three), the planner by import.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { HAND_TICK_MAX, stridePick } from "../../../src/fx/debris.js";

const parts = readFileSync(fileURLToPath(new URL("../../../src/fx/particles.js", import.meta.url)), "utf8");
const main = readFileSync(fileURLToPath(new URL("../../../main.js", import.meta.url)), "utf8");
const mesher = readFileSync(fileURLToPath(new URL("../../../src/render/mesher.js", import.meta.url)), "utf8");

// --- no live burst is ever stolen -------------------------------------------
{
  const take = parts.slice(parts.indexOf("const takeBurst"), parts.indexOf("};", parts.indexOf("const takeBurst")) + 2);
  assert.ok(take.includes("pool.find((d) => !d.active) ?? null"), "a free slot or nothing");
  assert.ok(!take.includes("debris.birth"), "no oldest-burst eviction survives");
  assert.ok(parts.includes("if (!unlit) continue;"), "a full unlit pool drops the new cubes");
  assert.ok(parts.includes("if (!lit) continue;"), "a full lit pool drops the new cubes");
  console.log("PASS debris-no-steal");
}

// --- emission thins to the free capacity ------------------------------------
{
  assert.ok(parts.includes("export function debrisFreeCapacity()"), "the free capacity is readable");
  assert.ok(parts.includes("DEBRIS_POOL_SIZE * DEBRIS_BOXES"), "unbuilt pools report the full depth");
  assert.ok(parts.includes("let fit = 1;"), "the fit starts whole");
  assert.ok(parts.includes("Math.floor(want * Math.min(1, fit))"), "saturation scales the count down");
  assert.ok(parts.includes("debris.life = life * (0.85 + Math.random() * 0.3)"), "expiry jitters so turnover desynchronizes");
  console.log("PASS debris-thin-to-fit");
}

// --- spawn and integration stay cheap ---------------------------------------
{
  assert.ok(parts.includes("SPHERE_TABLE_N = 1024"), "the spray table ships");
  assert.ok(parts.includes("sphereDirs[ti * 3]"), "spawns read the table, no per-cube trig");
  const spawn = parts.slice(parts.indexOf("export function spawnDebris("), parts.indexOf("export function emitDebris("));
  assert.ok(!spawn.includes("Math.acos"), "no acos survives in the spawn");
  assert.ok(!spawn.includes("Math.cbrt"), "no cbrt survives in the spawn");
  assert.ok(parts.includes("if (debris.moving <= 0) continue;"), "a settled burst skips the loop and the upload");
  assert.ok(parts.includes("debris.pos[idx * 3] = px; debris.pos[idx * 3 + 1] = py; debris.pos[idx * 3 + 2] = pz;"), "spawn writes the persistent positions");
  assert.ok(parts.includes("const pos = debris.pos, vel = debris.vel;"), "integration reads the arrays, never the matrices");
  assert.ok(!parts.slice(parts.indexOf("export function tickDenseFx(")).includes("getMatrixAt"), "no matrix readback survives in the integrator");
  assert.ok(parts.includes("vel[i * 3] *= 0.8;"), "ground contact applies friction");
  assert.ok(parts.includes("if (++debris.rest[i] > 8) debris.moving--;"), "eight still frames freeze the cube");
  assert.ok(parts.includes("if (debris.rest[i] > 8) continue;"), "frozen cubes skip integration");
  console.log("PASS debris-cheap-loop");
}

// --- chain release and remesh drain stay budgeted -----------------------------
{
  assert.ok(main.includes("CHAIN_RELEASE_SYNC_MAX = 64"), "the release threshold is named once");
  assert.ok(main.includes("} else if (touched.length > CHAIN_RELEASE_SYNC_MAX) {"), "large releases skip the sync rebuild");
  assert.ok(main.includes("setChainRemeshBoost(chainHoldActive(chain))"), "the drain boosts while a stroke is held");
  assert.ok(mesher.includes("CHAIN_REMESH_BOOST_MS = 12"), "the boost covers one chunk rebuild");
  assert.ok(mesher.includes("export function setChainRemeshBoost(on)"), "the boost is injectable");
  assert.ok(!mesher.includes("pendingRefreshCount"), "the unused backlog readout is gone");
  assert.ok(mesher.includes("chainRemeshBoost || pendingRefresh.size > 0 ? CHAIN_REMESH_BOOST_MS : 2"), "the boost holds until the backlog clears");
  console.log("PASS chain-remesh-budget");

// --- the release never spikes: queued purges, light portal tracking -------
{
  const edit = readFileSync(fileURLToPath(new URL("../../../src/player/edit.js", import.meta.url)), "utf8");
  assert.ok(edit.includes("const STROKE_PURGE_SLICE = 4096;"), "huge unions slice instead of spiking");
  assert.ok(edit.includes("export function strokePurgePending()"), "the pending drain is pollable");
  assert.ok(edit.includes("export function pumpStrokePurge()"), "the caller drains one slice per frame");
  assert.ok(edit.includes("if (dim !== pendingPurgeDim) {"), "a dimension change drops foreign coordinates");
  assert.ok(main.includes("if (purged.length > CHAIN_RELEASE_SYNC_MAX) queueRefreshBlocks(purged);"), "large purges skip the sync rebuild too");
  assert.ok(main.includes("notePortalFramesOnly(purged);"), "the release tracks frames only, like band wipes");
  assert.ok(main.includes("notePortalFramesOnly(done);"), "the sliced completion tracks the same way");
  assert.ok(main.includes("if (strokePurgePending()) {"), "the loop drains a pending purge every frame");
  console.log("PASS release-no-spike");
}
}

// --- per-cell looks: blooms/glowstones read before the variant drops ------
{
  const flowers = readFileSync(fileURLToPath(new URL("../../../src/world/flowers.js", import.meta.url)), "utf8");
  assert.ok(flowers.includes("export function flowerPetalColors(x, y, z)"), "the petal hues are readable per bloom");
  assert.ok(flowers.includes("FLOWER_PETAL_COLORS"), "the palette mirrors the render variants");
  const debris = readFileSync(fileURLToPath(new URL("../../../src/fx/debris.js", import.meta.url)), "utf8");
  assert.ok(debris.includes("export function debrisSlotColors(id, x, y, z)"), "the slot-color rule lives in debris");
  assert.ok(debris.includes("flowerPetalColors(x, y, z)"), "blooms throw their petal hues through the rule");
  assert.ok(debris.includes("glowVariantColor(glowVariantAt(x, y, z))"), "glowstones throw their variant hue through the rule");
  const edit = readFileSync(fileURLToPath(new URL("../../../src/player/edit.js", import.meta.url)), "utf8");
  assert.ok(edit.includes("const slot = debrisSlotColors(bid, x, y, z);"), "hand breaks read the look before the variant drops");
  assert.ok(edit.includes('recordBreak(x, y, z, bid, { color: slot.color, colors: slot.colors });'), "hand breaks record the cell's look");
  const tnt = readFileSync(fileURLToPath(new URL("../../../src/fx/tnt.js", import.meta.url)), "utf8");
  assert.ok(tnt.includes("const slot = debrisSlotColors(id, x, y, z);"), "band clears read the look before the variant drops");
  assert.ok(tnt.includes("const slot = debrisSlotColors(bid, x, y, z);"), "pool consumes read the look before the variant drops");
  assert.ok(tnt.includes("color: slot.color, colors: slot.colors, cause: \"blast\""), "blast slots forward the look");
  const rocket = readFileSync(fileURLToPath(new URL("../../../src/vehicles/rocket.js", import.meta.url)), "utf8");
  assert.ok(rocket.includes("const slot = debrisSlotColors(id, x, y, z);"), "carve reads the look before the clear");
  assert.ok(rocket.includes("f.colors = hues;"), "carve faces reattach the full hue set");
  assert.ok(rocket.includes("colors: f.colors ?? null"), "carve slots forward the hue set");
  const pines = readFileSync(fileURLToPath(new URL("../../../src/world/pines.js", import.meta.url)), "utf8");
  assert.ok(pines.includes("const slot = debrisSlotColors(old, x, y, z);"), "growth overwrites read the look before the clear");
  console.log("PASS debris-slot-colors");
}

// --- hand tick cap + even spread: a trickle everywhere, never gaps -------
{
  assert.equal(HAND_TICK_MAX, 32, "the hand tick ships a pool-sustainable cap");
  assert.ok(parts.includes('o.cause === "break" ? Math.min(plan.count, HAND_TICK_MAX) : plan.count'), "only the hand path is capped");
  // Stride coverage is pure math: head, middle and tail all keep a share.
  assert.deepEqual(stridePick(10, 10), null, "no thinning when everything fits");
  assert.deepEqual(stridePick(10, 0), null, "no thinning on an empty emit");
  const pick = stridePick(64, 40);
  assert.equal(pick.length, 40, "the pick matches the cube budget");
  assert.equal(pick[0], 0, "the head survives");
  assert.ok(pick[pick.length - 1] >= 62, "the tail survives");
  for (let k = 1; k < pick.length; k++) assert.ok(pick[k] > pick[k - 1], "the pick never repeats a center");
  assert.ok(Math.max(...pick.map((v, k, a) => (k ? v - a[k - 1] : 0))) <= 2, "the gaps stay tight");
  console.log("PASS debris-trickle");
}

// --- taps rebuild through the budgeted drain --------------------------------
{
  assert.ok(main.includes("const CHAIN_RELEASE_SYNC_MAX = 64;"), "the release threshold is named once");
  assert.ok(main.includes("function refreshEdit(changed, liquidCells)"), "discrete edits share one refresh helper");
  assert.ok(main.includes("queueRefreshBlocks(changed, liquidCells);"), "built chunks queue instead of rebuilding inline");
  assert.ok(main.includes('isChunkBuilt(chunkOf(x) + "_" + chunkOf(z))'), "unbuilt chunks keep the sync build path");
  console.log("PASS tap-remesh-queued");
}

console.log("debris-flow.test.mjs: ok");
