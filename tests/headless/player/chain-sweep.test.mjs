// Far sweep on the real paintSweep/digSweep: point taps place exactly one
// surface cell, arc sweeps paint end to end at ~30k (slow ticks included,
// lake spans included — lakes are not special), blind eyes stop it.
// Three-free (chain.js owns its own vectors), node direct.
import assert from "node:assert/strict";
import { AIR, STONE } from "../../../src/core/blocks.js";
import { setDimension } from "../../../src/core/store.js";
import { bodySpecs, setPlanetSeed, markBodyBuilt } from "../../../src/world/planets.js";
import { isBodyLakeCol, projectSurfaceTarget } from "../../../src/world/moon.js";
import {
  createChainState, chainPressLeft, chainPressRight, chainAnchorPush, chainSavePaintRay, chainSaveDigRay,
  chainNotePressPlace, paintSweep, digSweep, CHAIN_SPEC,
} from "../../../src/player/chain.js";

setDimension("over");
const SEED = 7;
setPlanetSeed(SEED);
const spec = bodySpecs(SEED)[1];
const R = spec.r, base = spec.top;
const ROW_Z = spec.cz;

const cells = new Map();
const get = (x, y, z) => cells.get(x + "," + y + "," + z) ?? AIR;

const fakeCam = (pos, dir) => ({
  position: { x: pos[0], y: pos[1], z: pos[2] },
  getWorldDirection(out) { out.set(dir[0], dir[1], dir[2]); return out; },
});
const norm = (v) => {
  const l = Math.hypot(v[0], v[1], v[2]);
  return [v[0] / l, v[1] / l, v[2] / l];
};
const dirTo = (eye, p) => norm([p[0] - eye[0], p[1] - eye[1], p[2] - eye[2]]);

// Dry stretch of cap row for the arc (~80 cells, lakes skipped in asserts).
let x0 = null, x1 = null;
for (let x = spec.cx - 40; x <= spec.cx + 40; x++) {
  if (!isBodyLakeCol(spec, SEED, x, ROW_Z)) {
    if (x0 === null) x0 = x;
    x1 = x;
  }
}
assert.ok(x0 !== null && x1 - x0 > 40, "dry stretch long enough");
const EYE = [spec.cx, base + 30000, spec.cz + 1];

const mkCtx = (camera, current) => ({
  camera,
  currentBlock: current,
  selectedId: () => STONE,
  pick: () => null,
  pickVoxel: () => null,
  place: (id, x, y, z) => {
    if (get(x, y, z) !== AIR) return [];
    cells.set(x + "," + y + "," + z, id);
    return [[x, y, z]];
  },
  breakAt: (x, y, z) => {
    if (get(x, y, z) === AIR) return [];
    cells.delete(x + "," + y + "," + z);
    return [[x, y, z]];
  },
  getBlock: get,
  isOob: () => false,
  pos: { x: 0, y: 0, z: 0 },
  yaw: 0,
});

// 1. Point tap at ~30k places exactly one surface cell.
{
  cells.clear();
  const dx = x0;
  const target = [dx + 0.5, base + 1.5, ROW_Z + 0.5];
  const cam = fakeCam(EYE, dirTo(EYE, target));
  const s = createChainState();
  chainPressLeft(s, STONE);
  chainSavePaintRay(s, cam);
  s.walkBudget = CHAIN_SPEC.sweepWalkPerTick;
  s.walkSteps = 0;
  const got = paintSweep(s, STONE, mkCtx(cam, { x: dx, y: base + 1, z: ROW_Z }));
  assert.equal(got.length, 1, "tap places one cell");
  assert.deepEqual(got[0], [dx, base + 1, ROW_Z], "tap lands on the cap surface");
  console.log("PASS chain-sweep point");
}

// 2. Arc sweep paints the dry stretch end to end (multi-tick), straight
// through the lake span: lakes are not special — the analytic cap gives
// procedural support everywhere, so one rule paints the whole row with no
// holes and no stacking.
{
  cells.clear();
  let lakeX = null;
  for (let x = x0; x <= x1; x++) {
    if (isBodyLakeCol(spec, SEED, x, ROW_Z)) { lakeX = x; break; }
  }
  assert.ok(lakeX !== null && lakeX - x0 > 40, "lake inside the arc");
  const s = createChainState();
  chainPressLeft(s, STONE);
  // Browser-equivalent seed: the tap placed the first cell, the hold walks on.
  chainNotePressPlace(s, x0, base + 1, ROW_Z);
  cells.set(x0 + "," + (base + 1) + "," + ROW_Z, STONE);
  const startCam = fakeCam(EYE, dirTo(EYE, [x0 + 0.5, base + 1.5, ROW_Z + 0.5]));
  const endCam = fakeCam(EYE, dirTo(EYE, [x1 + 0.5, base + 1.5, ROW_Z + 0.5]));
  chainSavePaintRay(s, startCam);
  const live = { x: x1, y: base + 1, z: ROW_Z };
  let guard = 16;
  while (guard-- > 0) {
    s.walkBudget = CHAIN_SPEC.sweepWalkPerTick;
    s.walkSteps = 0;
    paintSweep(s, STONE, mkCtx(endCam, live));
    if (s.paintDone) break;
  }
  assert.equal(s.paintDone, true, "sweep completes within budget");
  for (let x = x0; x <= x1; x++) {
    assert.equal(get(x, base + 1, ROW_Z), STONE, `continuous paint covers ${x}`);
    if (!isBodyLakeCol(spec, SEED, x, ROW_Z)) {
      // Sanity: every dry painted cell went through the exact surface projection.
      const p = projectSurfaceTarget(
        { x, y: base, z: ROW_Z, face: [0, 1, 0], id: AIR, body: spec }, SEED);
      assert.deepEqual(p, { x, y: base + 1, z: ROW_Z }, `projection exact at ${x}`);
    }
  }
  console.log("PASS chain-sweep arc");
}

// 3. Blind eye below the reveal band lifts the pen (nothing painted).
{
  cells.clear();
  const { CELESTIAL_FADE_Y } = await import("../../../src/world/planets.js");
  const lowEye = [spec.cx, CELESTIAL_FADE_Y - 10, spec.cz + 1];
  const cam = fakeCam(lowEye, dirTo(lowEye, [x0 + 0.5, base + 1.5, ROW_Z + 0.5]));
  const s = createChainState();
  chainPressLeft(s, STONE);
  chainSavePaintRay(s, cam);
  s.walkBudget = CHAIN_SPEC.sweepWalkPerTick;
  s.walkSteps = 0;
  const got = paintSweep(s, STONE, mkCtx(cam, { x: x0, y: base + 1, z: ROW_Z }));
  assert.equal(got.length, 0, "blind stroke paints nothing");
  console.log("PASS chain-sweep blind");
}

// 4. Dig mirrors paint: built cap row breaks skin end to end at range.
{
  cells.clear();
  markBodyBuilt(SEED, spec.key);
  // Single-thick skin: the pick below is a stable geometric aim (it does
  // not deepen as the skin breaks), so the walk alone decides coverage —
  // exactly the sweep contract under test. Production's deepening (the
  // seeded re-pick returning the next layer down) is orthogonal.
  for (let x = x0; x <= x1; x++) {
    if (isBodyLakeCol(spec, SEED, x, ROW_Z)) continue;
    cells.set(x + "," + base + "," + ROW_Z, STONE);
  }
  // Stable full-pick twin for a built body: the skin cell under the ray,
  // dug or not (dug ground passes free in the walk; lakes veto the break).
  const pickCap = (eye, dir) => {
    if (dir.y >= 0) return null;
    const t = (base + 1 - eye.y) / dir.y;
    if (!isFinite(t) || t < 0) return null;
    const x = Math.floor(eye.x + dir.x * t), z = Math.floor(eye.z + dir.z * t);
    return { x, y: base, z, id: STONE, face: [0, 1, 0], t };
  };
  const mkDigCtx = (camera, current) => ({
    ...mkCtx(camera, current),
    pick: (eye, dir) => pickCap(eye, dir),
  });
  const s = createChainState();
  chainPressRight(s);
  // Browser-equivalent seed: the press broke the aimed cell, the hold walks
  // on from it (dug-out air passes free to the frontier).
  cells.delete(x0 + "," + base + "," + ROW_Z);
  chainAnchorPush(s, x0, base, ROW_Z);
  s.digLast = [x0, base, ROW_Z];
  const startCam = fakeCam(EYE, dirTo(EYE, [x0 + 0.5, base + 0.5, ROW_Z + 0.5]));
  const endCam = fakeCam(EYE, dirTo(EYE, [x1 + 0.5, base + 0.5, ROW_Z + 0.5]));
  chainSaveDigRay(s, startCam);
  const live = pickCap({ x: EYE[0], y: EYE[1], z: EYE[2] },
    (() => { const d = dirTo(EYE, [x1 + 0.5, base + 0.5, ROW_Z + 0.5]); return { x: d[0], y: d[1], z: d[2] }; })());
  let guard = 16;
  while (guard-- > 0) {
    s.walkBudget = CHAIN_SPEC.sweepWalkPerTick;
    s.walkSteps = 0;
    digSweep(s, mkDigCtx(endCam, live));
    if (s.digDone) break;
  }
  assert.equal(s.digDone, true, "dig sweep completes within budget");
  // The press broke the seed cell's top; the sweep breaks the skin end to
  // end up to the lake (deeper layers deepen under repeated holds in
  // production and are not the sweep's contract).
  assert.equal(get(x0, base, ROW_Z), AIR, "press broke the seed top");
  for (let x = x0 + 1; x <= x1; x++) {
    if (isBodyLakeCol(spec, SEED, x, ROW_Z)) break;
    assert.equal(get(x, base, ROW_Z), AIR, `dig breaks the skin at ${x}`);
  }
  console.log("PASS chain-sweep dig");
}
