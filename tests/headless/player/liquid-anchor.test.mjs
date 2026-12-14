// Liquid anchor: the one aim rule behind discrete placing, hold-chain
// painting, the C target debug, mob spawn (B) and mob release (ENTER).
// Surface-anchored items (the liquids) aimed from outside stop on the
// first liquid cell intersected; bed items (and any aim with the eye
// submerged) traverse to the support. Same selected cell everywhere.
// Run with: node --import ./tests/headless/three-register.mjs <this file>
import assert from "node:assert/strict";
import {
  AIR, STONE, WATER, LAVA, MOON_WATER, PLANET_WATERS, FLOWER,
  liquidAnchorOf, effectiveLiquidAnchor, aimSkipsLiquid, resolveLiquidAim,
} from "../../../src/core/blocks.js";
import { setDimension, resetWorld, getBlock, setBlock } from "../../../src/core/store.js";
import { updateTarget, placeAtSelection, pickBlock } from "../../../src/player/edit.js";
import {
  createChainState, chainPressLeft, chainSavePaintRay, chainNotePressPlace, paintSweep, CHAIN_SPEC,
} from "../../../src/player/chain.js";

setDimension("over");

// --- the anchor registry: liquids surface, everything else bed ----------
assert.equal(liquidAnchorOf(WATER), "surface");
assert.equal(liquidAnchorOf(LAVA), "surface");
assert.equal(liquidAnchorOf(MOON_WATER), "surface");
assert.equal(liquidAnchorOf(PLANET_WATERS[0]), "surface");
assert.equal(liquidAnchorOf(STONE), "bed");
assert.equal(liquidAnchorOf(FLOWER), "bed", "flower is bed-anchored like every non-liquid");
assert.equal(liquidAnchorOf(999), "bed", "unknown ids default to bed");

// --- the effective rule: surface only from outside the liquid -----------
assert.equal(effectiveLiquidAnchor(WATER, false), "surface");
assert.equal(effectiveLiquidAnchor(WATER, true), "bed", "submerged eye traverses");
assert.equal(effectiveLiquidAnchor(STONE, false), "bed");
assert.equal(aimSkipsLiquid(WATER, false), false);
assert.equal(aimSkipsLiquid(WATER, true), true);
assert.equal(aimSkipsLiquid(STONE, false), true);
console.log("PASS liquid-anchor registry");

// --- scene: bed top y=2, water y2..5 (surface 6) over x5..8 -------------
function freshLake() {
  resetWorld("over");
  setDimension("over");
  for (let x = 0; x <= 12; x++) for (let z = 0; z <= 6; z++) {
    setBlock(x, 0, z, STONE);
    setBlock(x, 1, z, STONE);
    if (x >= 5 && x <= 8) for (let y = 2; y <= 5; y++) setBlock(x, y, z, WATER);
  }
}
const norm = (v) => { const l = Math.hypot(v[0], v[1], v[2]); return [v[0] / l, v[1] / l, v[2] / l]; };
function makeCam(px, py, pz) {
  const pos = { x: px, y: py, z: pz };
  let dir = { x: 0, y: -1, z: 0 };
  return {
    camera: {
      position: pos,
      getWorldDirection(out) { out.set(dir.x, dir.y, dir.z); return out; },
    },
    aimAt(tx, ty, tz) { const d = norm([tx - pos.x, ty - pos.y, tz - pos.z]); dir = { x: d[0], y: d[1], z: d[2] }; },
  };
}

// --- pure resolver: the hit keeps the intersected cell and face ---------
{
  freshLake();
  const mid = resolveLiquidAim({ x: 6, y: 2, z: 3, id: WATER, face: [-1, 0, 0], t: 3 }, "surface");
  assert.deepEqual([mid.x, mid.y, mid.z], [6, 2, 3], "surface: the intersected cell, mid-depth included");
  assert.deepEqual(mid.dest, { x: 5, y: 2, z: 3 }, "surface: dest is face-adjacent, like any placement");
  assert.deepEqual(mid.face, [-1, 0, 0], "the real DDA face survives (mob release reads it)");
  assert.equal(mid.anchor, "surface");
  const bed = resolveLiquidAim({ x: 6, y: 1, z: 3, id: STONE, face: [0, 1, 0], t: 9 }, "bed");
  assert.deepEqual(bed.dest, { x: 6, y: 2, z: 3 }, "bed: dest replaces the bottom liquid cell");
  assert.equal(resolveLiquidAim(null, "surface"), null);
  console.log("PASS liquid-anchor resolver");
}

// --- discrete placing through updateTarget + placeAtSelection -----------
{
  freshLake();
  const { camera, aimAt } = makeCam(6.5, 10, 3.5);
  aimAt(6.5, 0, 3.5);
  const hit = updateTarget(camera, WATER);
  assert.equal(hit.anchor, "surface");
  assert.deepEqual([hit.x, hit.y, hit.z], [6, 5, 3], "from above: the top water cell");
  assert.deepEqual(hit.dest, { x: 6, y: 6, z: 3 });
  assert.ok(placeAtSelection(WATER), "surface place lands");
  assert.equal(getBlock(6, 6, 3), WATER, "water stacked on the surface, anchored by the column");
  console.log("PASS liquid-anchor place-from-above");
}
{
  freshLake();
  // From the side at mid-depth eye level: the selected block is the
  // liquid cell the aim intersects, placement is its face neighbor —
  // the classic placing behaviour, no column-top reshaping.
  const { camera, aimAt } = makeCam(2.5, 3.5, 3.5);
  aimAt(8.5, 3.5, 3.5);
  const hit = updateTarget(camera, WATER);
  assert.equal(hit.anchor, "surface");
  assert.deepEqual([hit.x, hit.y, hit.z], [5, 3, 3], "from the side: the intersected water cell");
  assert.deepEqual(hit.dest, { x: 4, y: 3, z: 3 });
  assert.ok(placeAtSelection(WATER), "side place lands");
  assert.equal(getBlock(4, 3, 3), WATER, "written face-adjacent to the intersected cell");
  assert.equal(getBlock(5, 6, 3), AIR, "nothing teleported to the column top");
  console.log("PASS liquid-anchor place-from-side");
}
{
  freshLake();
  const { camera, aimAt } = makeCam(6.5, 10, 3.5);
  aimAt(6.5, 0, 3.5);
  const hit = updateTarget(camera, STONE);
  assert.equal(hit.anchor, "bed");
  assert.deepEqual([hit.x, hit.y, hit.z], [6, 1, 3], "solid selection: the bed block");
  assert.ok(placeAtSelection(STONE), "bed place lands");
  assert.equal(getBlock(6, 2, 3), STONE, "stone replaces the bottom water cell");
  console.log("PASS liquid-anchor place-bed");
}
{
  freshLake();
  // Eye submerged: even a surface item traverses to the bed (tap rule).
  const { camera, aimAt } = makeCam(6.5, 3.5, 3.5);
  aimAt(6.5, 0, 3.5);
  const hit = updateTarget(camera, WATER);
  assert.equal(hit.anchor, "bed", "submerged eye: bed anchor");
  assert.deepEqual([hit.x, hit.y, hit.z], [6, 1, 3]);
  console.log("PASS liquid-anchor submerged-eye");
}

// --- chain parity: same rule, same eye reading --------------------------
const fakeCam = (pos, dir) => ({
  position: { x: pos[0], y: pos[1], z: pos[2] },
  getWorldDirection(out) { out.set(dir[0], dir[1], dir[2]); return out; },
});
const dirTo = (eye, p) => norm([p[0] - eye[0], p[1] - eye[1], p[2] - eye[2]]);
function chainRig(eye, dir, hit, skips) {
  const cells = new Map();
  const get = (x, y, z) => cells.get(x + "," + y + "," + z) ?? AIR;
  // Lake in the fake map: bed y0..1, water y2..5 over x5..8, stone ledge
  // row at z4/y3 so a mid-depth face-adjacent paint cell has dry support.
  for (let x = 0; x <= 12; x++) {
    cells.set(x + ",0,3", STONE); cells.set(x + ",1,3", STONE);
    if (x >= 5 && x <= 8) { cells.set(x + ",3,4", STONE); for (let y = 2; y <= 5; y++) cells.set(x + "," + y + ",3", WATER); }
  }
  const cam = fakeCam(eye, dir);
  return {
    cells, cam,
    ctx: {
      camera: cam,
      currentBlock: hit,
      selectedId: () => WATER,
      pick: (e, d, skip) => { skips.push(skip); return hit; },
      pickVoxel: () => null,
      place: (id, x, y, z) => { cells.set(x + "," + y + "," + z, id); return [[x, y, z]]; },
      breakAt: () => [],
      getBlock: get,
      isOob: () => false,
      pos: { x: eye[0], y: eye[1], z: eye[2] },
      yaw: 0,
    },
  };
}
{
  // Surface stroke from outside, aiming at mid-depth water: the paint
  // cell is face-adjacent to the intersected cell (5,3,3) — same cell
  // the discrete tap would write, never the column top.
  const eye = [2.5, 3.5, 3.5];
  const dir = dirTo(eye, [8.5, 3.5, 3.5]);
  const skips = [];
  const { cells, cam, ctx } = chainRig(eye, dir, { x: 6, y: 3, z: 3, id: WATER, face: [-1, 0, 0], t: 4 }, skips);
  const s = createChainState();
  chainPressLeft(s, WATER);
  chainNotePressPlace(s, 5, 2, 3);
  chainSavePaintRay(s, cam);
  s.walkBudget = CHAIN_SPEC.sweepWalkPerTick;
  s.walkSteps = 0;
  const touched = paintSweep(s, WATER, ctx);
  assert.ok(skips.length && skips.every((v) => v === false), "chain: surface aim does not skip liquid");
  assert.ok(touched.some(([x, y, z]) => x === 5 && y === 3 && z === 3),
    `chain: painted face-adjacent to the intersected cell (${JSON.stringify(touched)})`);
  assert.equal(cells.get("5,6,3") ?? AIR, AIR, "chain: nothing teleported to the column top");
  console.log("PASS liquid-anchor chain-surface");
}
{
  // Submerged eye, liquid selected: the chain traverses like the tap.
  const eye = [6.5, 3.5, 3.5];
  const dir = dirTo(eye, [6.5, 0, 3.5]);
  const skips = [];
  const { cam, ctx } = chainRig(eye, dir, { x: 6, y: 1, z: 3, id: STONE, face: [0, 1, 0], t: 2 }, skips);
  const s = createChainState();
  chainPressLeft(s, WATER);
  chainSavePaintRay(s, cam);
  s.walkBudget = CHAIN_SPEC.sweepWalkPerTick;
  s.walkSteps = 0;
  const touched = paintSweep(s, WATER, ctx);
  assert.ok(skips.length && skips.every((v) => v === true), "chain submerged: skips liquid like the tap");
  assert.ok(touched.some(([x, y, z]) => x === 6 && y === 2 && z === 3),
    `chain submerged: paints the bed cell (${JSON.stringify(touched)})`);
  console.log("PASS liquid-anchor chain-submerged");
}

console.log("liquid-anchor.test.mjs: ALL PASS");
