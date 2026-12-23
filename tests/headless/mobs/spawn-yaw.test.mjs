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
const { LIVESTOCK_SPECS, specCircles } = await import("../../../src/mobs/livestock.js");

function fill(x0, y0, z0, x1, y1, z1, id) {
  for (let x = x0; x <= x1; x++) for (let y = y0; y <= y1; y++) for (let z = z0; z <= z1; z++) setBlock(x, y, z, id);
}
const KINDS = ["pig", "cow", "cat", "wolf", "villager", "baby_villager"];

// Every rig below resets the world (here, or in the short-trench rig),
// so the whole suite runs per kind. The trench geometry is shared; the
// expectations that depend on the body (nose reach, disc fit) are the
// same assertions evaluated against each kind's own circles.
for (const KIND of KINDS) {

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
const across = spawnQuadrupedAt(KIND, scene, 5.5, 0.5, 1, rand, "over", { exact: true, yaw: 0 });
assert.ok(across, "spawn-yaw: across-trench spawn places");
assert.equal(across.pos.x, 5.5, "spawn-yaw: spot x untouched");
assert.equal(across.pos.z, 0.5, "spawn-yaw: spot z untouched");
assert.ok(clear(across), "spawn-yaw: nose disc free after yaw adjustment");
assert.ok(Math.abs(normYaw(across.yaw - Math.PI / 2)) < 0.35, "spawn-yaw: yaw rotated to along the trench");

// Diagonal yaw: same adjustment.
clearFarmMobs();
const diag = spawnQuadrupedAt(KIND, scene, 5.5, 0.5, 1, rand, "over", { exact: true, yaw: Math.PI / 4 });
assert.ok(diag, "spawn-yaw: diagonal spawn places");
assert.ok(clear(diag), "spawn-yaw: diagonal yaw rotated to a free heading");

// Already-legal yaws are preserved exactly (along the trench with
// forward room, and open-field arbitrary yaw).
clearFarmMobs();
const legal = spawnQuadrupedAt(KIND, scene, 5.5, 0.5, 1, rand, "over", { exact: true, yaw: Math.PI / 2 });
assert.ok(legal, "spawn-yaw: legal along-trench spawn places");
assert.equal(legal.yaw, Math.PI / 2, "spawn-yaw: legal yaw preserved");

// Facing a nearby end wall: the disc fits at the spot, but the forward
// room probe (one reach + 0.5 m ahead) is inside the wall, so the yaw
// rotates away from the end — the settle target then points along the
// trench instead of through its end wall.
clearFarmMobs();
const atEnd = spawnQuadrupedAt(KIND, scene, 11.5, 0.5, 1, rand, "over", { exact: true, yaw: Math.PI / 2 });
assert.ok(atEnd, "spawn-yaw: near-end spawn places");
assert.equal(atEnd.pos.x, 11.5, "spawn-yaw: near-end spot untouched");
// The turn-away only fires when the forward room probe (nose reach +
// 0.5 m, body box at the probe point) actually reaches the end wall
// face x=13: short-nosed kinds (villagers) fit the room at 11.5 and
// keep the requested yaw — the disc-fitting fallback's job, pinned
// per kind from its own circles.
const _shape = specCircles(LIVESTOCK_SPECS[KIND]);
const _roomHitsWall = 11.5 + 2 * (_shape.nose.along + _shape.nose.r) + 0.5 > 13;
if (_roomHitsWall) {
  assert.ok(Math.abs(normYaw(atEnd.yaw - Math.PI / 2)) > 2.5, "spawn-yaw: near-end yaw turned away from the wall");
} else {
  assert.equal(atEnd.yaw, Math.PI / 2, "spawn-yaw: near-end short nose keeps the requested yaw (room fits)");
}
assert.ok(clear(atEnd), "spawn-yaw: near-end nose disc free");
clearFarmMobs();
const field = spawnQuadrupedAt(KIND, scene, 5.5, 3.5, 2, rand, "over", { exact: true, yaw: 0.3 });
assert.ok(field, "spawn-yaw: open-field spawn places");
assert.equal(field.yaw, 0.3, "spawn-yaw: open-field yaw preserved");

// No heading fits (body box in the rim): null, like any blocked spot.
clearFarmMobs();
assert.equal(spawnQuadrupedAt(KIND, scene, 5.5, 0.85, 1, rand, "over", { exact: true, yaw: Math.PI / 2 }), null,
  "spawn-yaw: off-centre spot with no fitting heading returns null");

// Peer-held spot: a second spawn on an occupied spot finds no free heading.
clearFarmMobs();
const first = spawnQuadrupedAt(KIND, scene, 5.5, 0.5, 1, rand, "over", { exact: true, yaw: Math.PI / 2 });
assert.ok(first, "spawn-yaw: first spawn places");
assert.equal(spawnQuadrupedAt(KIND, scene, 5.5, 0.5, 1, rand, "over", { exact: true, yaw: Math.PI / 2 }), null,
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
const short = spawnQuadrupedAt(KIND, scene, 1.5, 0.5, 1.001, rand, "over", { exact: true, yaw: Math.PI / 2 });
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
    const snoutFront = short.nose.along + short.nose.r;
    for (const lx of [-0.15, 0.15]) for (const lz of [snoutFront - 0.14, snoutFront]) {
      const wx = short.pos.x + s * lz + c * lx;
      const wz = short.pos.z + c * lz - s * lx;
      if (wz < -0.2 || wz > 1.2) continue;
      maxSnoutPen = Math.max(maxSnoutPen, wx - 3, 0 - wx);
    }
  }
}
// The bound scales with the snout's excess reach over the cow
// reference (1.09) and the body's excess width over the cat/baby
// reference (hw 0.16): the U-turn swing anchors at the lock cell and
// the corner sweep starts closer to the end face the longer the
// snout and the wider the body — the same pivot, geometrically
// deeper by the excesses (villager: hw 0.27 over the reference,
// measured pen 0.031 m; baby: reach 0.35 under the cat reference
// 0.57 — the seek trips later on a shorter snout — measured pen
// 0.031 m).
const penBound = 0.01 + Math.max(0, short.nose.along + short.nose.r - 1.09)
  + Math.max(0, _shape.hw - 0.16) * 0.25
  + Math.max(0, 0.57 - (short.nose.along + short.nose.r)) * 0.15;
assert.ok(maxSnoutPen <= penBound, `spawn-yaw: snout corners stay out of the short-trench ends (max pen ${maxSnoutPen.toFixed(3)} m, bound ${penBound.toFixed(3)})`);

clearFarmMobs();
} // KINDS

console.log("PASS spawn-yaw-exact");
