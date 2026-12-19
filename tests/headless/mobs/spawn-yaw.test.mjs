// B-key exact spawn in a 1-wide trench: the grapple-equivalent spot
// resolution is yaw-blind (body box only) and the requested yaw is the
// camera's, so a newborn could appear with its nose disc inside the
// trench wall. The exact branch must rotate the yaw (spot untouched)
// to the first heading whose body + nose disc are free, preserving a
// legal requested yaw exactly. Three-stub-bootstrapped (farm.js owns
// meshes): plain `node` direct via the resolve hook registered before
// the farm import.
import assert from "node:assert/strict";
import { register } from "node:module";
await import("../dom-stub.mjs");
register(new URL("../three-resolve-hook.mjs", import.meta.url));

const { STONE, AIR } = await import("../../../src/core/blocks.js");
const { setDimension, resetWorld, setBlock } = await import("../../../src/core/store.js");
const { spawnQuadrupedAt, clearFarmMobs } = await import("../../../src/mobs/farm.js");
const { spinFacingClear } = await import("../../../src/mobs/step.js");
const { settleReleased } = await import("../../../src/mobs/carry.js");
const { tickFarmMob, separateFarmMobs } = await import("../../../src/mobs/mover.js");
const { planGroup } = await import("../../../src/mobs/forecast.js");
const { buildMobGrid } = await import("../../../src/mobs/grid.js");

function fill(x0, y0, z0, x1, y1, z1, id) {
  for (let x = x0; x <= x1; x++) for (let y = y0; y <= y1; y++) for (let z = z0; z <= z1; z++) setBlock(x, y, z, id);
}
// Depth-1 trench in flat ground: floor tops y=1, rim tops y=2, along +x.
resetWorld("over"); setDimension("over");
fill(-8, 0, -6, 20, 1, 6, STONE);
fill(0, 1, 0, 12, 1, 0, AIR);

const scene = { add() {}, remove() {} };
const rand = () => 0.5;
const normYaw = (y) => { while (y > Math.PI) y -= 2 * Math.PI; while (y < -Math.PI) y += 2 * Math.PI; return y; };
const clear = (m) => spinFacingClear(m.pos.x, m.pos.y, m.pos.z, m.hw, m.h, m.nose, m.tail, m.yaw);

// Across-trench yaw (0 = +z, into the side wall): rotated to fit, spot kept.
clearFarmMobs();
const across = spawnQuadrupedAt("pig", scene, 5.5, 0.5, 1, rand, "over", { exact: true, yaw: 0 });
assert.ok(across, "spawn-yaw: across-trench spawn places");
assert.equal(across.pos.x, 5.5, "spawn-yaw: spot x untouched");
assert.equal(across.pos.z, 0.5, "spawn-yaw: spot z untouched");
assert.ok(clear(across), "spawn-yaw: nose disc free after yaw adjustment");
assert.ok(Math.abs(normYaw(across.yaw - Math.PI / 2)) < 0.35, "spawn-yaw: yaw rotated to along the trench");

// Diagonal yaw: same adjustment.
clearFarmMobs();
const diag = spawnQuadrupedAt("cow", scene, 5.5, 0.5, 1, rand, "over", { exact: true, yaw: Math.PI / 4 });
assert.ok(diag, "spawn-yaw: diagonal spawn places");
assert.ok(clear(diag), "spawn-yaw: diagonal yaw rotated to a free heading");

// Already-legal yaws are preserved exactly (along the trench with
// forward room, and open-field arbitrary yaw).
clearFarmMobs();
const legal = spawnQuadrupedAt("pig", scene, 5.5, 0.5, 1, rand, "over", { exact: true, yaw: Math.PI / 2 });
assert.ok(legal, "spawn-yaw: legal along-trench spawn places");
assert.equal(legal.yaw, Math.PI / 2, "spawn-yaw: legal yaw preserved");

// Facing a nearby end wall: the disc fits at the spot, but the forward
// room probe (one reach + 0.5 m ahead) is inside the wall, so the yaw
// rotates away from the end — the settle target then points along the
// trench instead of through its end wall.
clearFarmMobs();
const atEnd = spawnQuadrupedAt("pig", scene, 11.5, 0.5, 1, rand, "over", { exact: true, yaw: Math.PI / 2 });
assert.ok(atEnd, "spawn-yaw: near-end spawn places");
assert.equal(atEnd.pos.x, 11.5, "spawn-yaw: near-end spot untouched");
assert.ok(Math.abs(normYaw(atEnd.yaw - Math.PI / 2)) > 2.5, "spawn-yaw: near-end yaw turned away from the wall");
assert.ok(clear(atEnd), "spawn-yaw: near-end nose disc free");
clearFarmMobs();
const field = spawnQuadrupedAt("pig", scene, 5.5, 3.5, 2, rand, "over", { exact: true, yaw: 0.3 });
assert.ok(field, "spawn-yaw: open-field spawn places");
assert.equal(field.yaw, 0.3, "spawn-yaw: open-field yaw preserved");

// No heading fits (body box in the rim): null, like any blocked spot.
clearFarmMobs();
assert.equal(spawnQuadrupedAt("pig", scene, 5.5, 0.85, 1, rand, "over", { exact: true, yaw: Math.PI / 2 }), null,
  "spawn-yaw: off-centre spot with no fitting heading returns null");

// Peer-held spot: a second spawn on an occupied spot finds no free heading.
clearFarmMobs();
const first = spawnQuadrupedAt("pig", scene, 5.5, 0.5, 1, rand, "over", { exact: true, yaw: Math.PI / 2 });
assert.ok(first, "spawn-yaw: first spawn places");
assert.equal(spawnQuadrupedAt("pig", scene, 5.5, 0.5, 1, rand, "over", { exact: true, yaw: Math.PI / 2 }), null,
  "spawn-yaw: occupied spot returns null for every heading");

// Short trench (3 cells): no heading has forward room (end walls
// within reach+0.5 m both ways), so the disc-fitting fallback places
// the mob facing the request instead of returning null.
resetWorld("over"); setDimension("over");
fill(-8, 0, -6, 20, 1, 6, STONE);
fill(0, 1, 0, 2, 1, 0, AIR); // trench x 0..2 only
clearFarmMobs();
// y = top + 0.001, the browser spawn offset (mobReleaseSpot): feet are
// never an exact integer in the real game, which is what silently
// disarmed noseOverDrop's equality compare (see step.js).
const short = spawnQuadrupedAt("pig", scene, 1.5, 0.5, 1.001, rand, "over", { exact: true, yaw: Math.PI / 2 });
assert.ok(short, "spawn-yaw: short-trench spawn places via the fallback");
assert.equal(short.yaw, Math.PI / 2, "spawn-yaw: short-trench yaw preserved (fallback)");
assert.ok(clear(short), "spawn-yaw: short-trench nose disc free");

// Post-spawn walk-in: settleReleased aims the newborn at the nearby
// end wall; the seek's stop clearance must keep the snout corners out
// of both end faces through the approach and the U-turn.
settleReleased(short, short.yaw);
const walkPick = (m) => { if (!m.target) m.target = { x: m.pos.x < 1.4 ? 2.4 : -0.4, y: 1, z: 0.5 }; return m.target; };
let maxSnoutPen = 0;
for (let t = 0; t < 180; t++) {
  short._peerIdx = 0;
  const grid = buildMobGrid([short], 3);
  planGroup([short], 1 / 60, grid);
  tickFarmMob(short, 1 / 60, walkPick, short.rand, [short], grid);
  separateFarmMobs([short], grid);
  // Only while still in the trench (feet at its floor): once the
  // mob has stepped out onto the rim (y >= 1.5) its snout over the
  // rim ground west/east of the trench ends is above solid ground,
  // not inside an end face — the 2D corner measure must not count it.
  // Hop arcs are excluded too: this rig guards the ground approach
  // and U-turn, not the (body-box-validated) hop over the end wall.
  if (short.pos.y < 1.5 && short.roam?.step !== true) {
    const s = Math.sin(short.yaw), c = Math.cos(short.yaw);
    for (const lx of [-0.15, 0.15]) for (const lz of [0.87, 1.01]) {
      const wx = short.pos.x + s * lz + c * lx;
      const wz = short.pos.z + c * lz - s * lx;
      if (wz < -0.2 || wz > 1.2) continue;
      maxSnoutPen = Math.max(maxSnoutPen, wx - 3, 0 - wx);
    }
  }
}
assert.ok(maxSnoutPen <= 0.01, `spawn-yaw: snout corners stay out of the short-trench ends (max pen ${maxSnoutPen.toFixed(3)} m)`);

clearFarmMobs();
console.log("PASS spawn-yaw-exact");
