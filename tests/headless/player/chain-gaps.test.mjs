// No-hole guarantees for the unified sweep (three-free, node direct):
// flat ground far off-body end to end, rugged relief followed up and down,
// void gaps stop the stroke (resume only near the painted history, fresh
// press anywhere), and a released mid-arc stroke finishes whole through
// post-release finish ticks. Plus: frozen-ray hold, single-width slow
// sweeps, step-pad coordinates, open water without a bed stopping the stroke
// (near shore to the edge, water intact, far shore on a fresh press —
// discrete-click rule: rays pass liquid, so bedless mid-channel rays resolve
// void), riverbed paving the bottom end to end in the same hold, strict
// segment continuity (every consecutive placement face/edge-connected, never
// corner-only or gapped), a lateral tree sweep covering trunk + canopy flank
// with no top extras and no fill, a tree-top exit lifting the pen instead of
// chaining to the soil, a trunk descent that lifts on a sparse trunk→soil
// jump and never seeds soil ahead of the unfinished lane, a Moon underside
// void edge that holds the frontier on overshoot (no backward reflow) and
// resumes forward on re-aim, a grazing skim jump that lifts instead of
// carpeting a teleport pick on the same surface, and brutal relief covered
// end to end.
import assert from "node:assert/strict";
import { AIR, STONE, WATER, LOG, LEAVES, isLiquid } from "../../../src/core/blocks.js";
import { setDimension } from "../../../src/core/store.js";
import { bodySpecs, setPlanetSeed, rayBodyHit, markBodyBuilt } from "../../../src/world/planets.js";
import { isBodyLakeCol, generateBody, domeSurfaceY } from "../../../src/world/moon.js";
import {
  createChainState, chainPressLeft, chainPressRight, chainAnchorPush,
  chainSavePaintRay, chainSaveDigRay, chainNotePressPlace, chainSuspendLeft,
  chainNoteMouseMove, chainFinishing, chainFinishTick, paintSweep, digSweep, tickChain,
  chainAdjacent, CHAIN_SPEC,
} from "../../../src/player/chain.js";

setDimension("over");
const SEED = 7;
setPlanetSeed(SEED);
const spec = bodySpecs(SEED)[1];
const base = spec.top;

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
// Mini-DDA over the stub world: first solid along the ray (top-down aim).
const marchHit = (eye, dir, maxT = 5000) => {
  let px = null;
  for (let t = 0; t <= maxT; t += 0.5) {
    const x = Math.floor(eye.x + dir.x * t);
    const y = Math.floor(eye.y + dir.y * t);
    const z = Math.floor(eye.z + dir.z * t);
    if (get(x, y, z) !== AIR) {
      if (px && get(px[0], px[1], px[2]) === AIR) {
        return { x, y, z, id: STONE, face: [0, 1, 0], t };
      }
      return { x, y, z, id: STONE, face: [0, 1, 0], t };
    }
    px = [x, y, z];
  }
  return null;
};
// Entry-face DDA: first solid along the ray with the face opposing the ray's
// travel, so lateral sweeps resolve side faces (the shared harness only aims
// top-down).
const sideHit = (eye, dir, maxT = 5000) => {
  let px = null;
  for (let t = 0; t <= maxT; t += 0.25) {
    const x = Math.floor(eye.x + dir.x * t), y = Math.floor(eye.y + dir.y * t), z = Math.floor(eye.z + dir.z * t);
    if (get(x, y, z) !== AIR) {
      if (px && get(px[0], px[1], px[2]) === AIR) {
        const dx = x - px[0], dy = y - px[1], dz = z - px[2];
        const ax = Math.abs(dx), ay = Math.abs(dy), az = Math.abs(dz);
        const face = ax >= ay && ax >= az ? [-Math.sign(dx), 0, 0]
          : ay >= az ? [0, -Math.sign(dy), 0] : [0, 0, -Math.sign(dz)];
        return { x, y, z, id: get(x, y, z), face, t };
      }
      return { x, y, z, id: get(x, y, z), face: [0, 1, 0], t };
    }
    px = [x, y, z];
  }
  return null;
};
const mkCtx = (camera, current) => ({
  camera,
  currentBlock: current,
  selectedId: () => STONE,
  pick: (eye, dir) => marchHit(eye, dir),
  pickVoxel: (eye, dir) => marchHit(eye, dir),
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
const runTicks = (s, fn, ticks = 16) => {
  for (let i = 0; i < ticks; i++) {
    s.walkBudget = CHAIN_SPEC.sweepWalkPerTick;
    s.walkSteps = 0;
    fn();
    if (s.paintDone && s.digDone) break;
  }
};
// One-tick sweep at an aimed direction with the side-face picker (shared
// harness only aims top-down): refills the walk budget, runs a single
// paintSweep, and optionally re-arms the previous ray like tickChain does.
const sweepShot = (s, eye, dir, save = false) => {
  const cam = fakeCam(eye, dir);
  const ctx = mkCtx(cam, null);
  ctx.pick = (e, d) => sideHit(e, d);
  ctx.pickVoxel = (e, d) => sideHit(e, d);
  s.walkBudget = CHAIN_SPEC.sweepWalkPerTick;
  s.walkSteps = 0;
  const got = paintSweep(s, STONE, ctx);
  if (save) chainSavePaintRay(s, cam);
  return got;
};

// 1. Flat ground far off-body: 80 cells at ~800 range paint end to end with
// no gate drops (the old range-4/near3 gates stranded every distant sample).
{
  cells.clear();
  const Y = 100, X0 = 1000, X1 = 1080, Z = 0;
  for (let x = X0; x <= X1; x++) cells.set(x + "," + Y + "," + Z, STONE);
  const eye = [1040, Y + 800, 1];
  const s = createChainState();
  chainPressLeft(s, STONE);
  chainNotePressPlace(s, X0, Y + 1, Z);
  cells.set(X0 + "," + (Y + 1) + "," + Z, STONE);
  const startCam = fakeCam(eye, dirTo(eye, [X0 + 0.5, Y + 1.5, Z + 0.5]));
  const endCam = fakeCam(eye, dirTo(eye, [X1 + 0.5, Y + 1.5, Z + 0.5]));
  chainSavePaintRay(s, startCam);
  const ctx = mkCtx(endCam, { x: X1, y: Y + 1, z: Z });
  runTicks(s, () => paintSweep(s, STONE, ctx));
  assert.equal(s.paintDone, true, "flat far sweep completes");
  for (let x = X0; x <= X1; x++) {
    assert.equal(get(x, Y + 1, Z), STONE, `flat far paint covers ${x}`);
  }
  console.log("PASS chain-gaps flat-far");
}

// 2. Rugged relief: a sine ridge is followed up and down with no holes.
{
  cells.clear();
  const Z = 0, X0 = 1000, X1 = 1080;
  const top = (x) => 100 + Math.round(2 * Math.sin((x - X0) * 0.35));
  for (let x = X0; x <= X1; x++) {
    for (let y = top(x) - 2; y <= top(x); y++) cells.set(x + "," + y + "," + Z, STONE);
  }
  const eye = [1040, 900, 1];
  const s = createChainState();
  chainPressLeft(s, STONE);
  chainNotePressPlace(s, X0, top(X0) + 1, Z);
  cells.set(X0 + "," + (top(X0) + 1) + "," + Z, STONE);
  const startCam = fakeCam(eye, dirTo(eye, [X0 + 0.5, top(X0) + 1.5, Z + 0.5]));
  const endCam = fakeCam(eye, dirTo(eye, [X1 + 0.5, top(X1) + 1.5, Z + 0.5]));
  chainSavePaintRay(s, startCam);
  const ctx = mkCtx(endCam, { x: X1, y: top(X1) + 1, z: Z });
  runTicks(s, () => paintSweep(s, STONE, ctx), 24);
  assert.equal(s.paintDone, true, "rugged sweep completes");
  for (let x = X0; x <= X1; x++) {
    assert.equal(get(x, top(x) + 1, Z), STONE, `rugged paint covers ${x} (relief ${top(x)})`);
  }
  console.log("PASS chain-gaps rugged-paint");
}

// 3. Rugged dig: the skin breaks end to end, never tunnelling the ridge.
{
  cells.clear();
  const Z = 0, X0 = 1000, X1 = 1060;
  const top = (x) => 100 + Math.round(2 * Math.sin((x - X0) * 0.35));
  for (let x = X0; x <= X1; x++) {
    for (let y = top(x) - 2; y <= top(x); y++) cells.set(x + "," + y + "," + Z, STONE);
  }
  const eye = [1030, 900, 1];
  const s = createChainState();
  chainPressRight(s);
  cells.delete(X0 + "," + top(X0) + "," + Z);
  chainAnchorPush(s, X0, top(X0), Z);
  s.digLast = [X0, top(X0), Z];
  const startCam = fakeCam(eye, dirTo(eye, [X0 + 0.5, top(X0) + 0.5, Z + 0.5]));
  const endCam = fakeCam(eye, dirTo(eye, [X1 + 0.5, top(X1) + 0.5, Z + 0.5]));
  chainSaveDigRay(s, startCam);
  const ctx = {
    ...mkCtx(endCam, { x: X1, y: top(X1), z: Z }),
    pick: (e, d) => marchHit(e, d),
    pickVoxel: (e, d) => marchHit(e, d),
  };
  runTicks(s, () => digSweep(s, ctx), 24);
  assert.equal(s.digDone, true, "rugged dig completes");
  for (let x = X0 + 1; x <= X1; x++) {
    assert.equal(get(x, top(x), Z), AIR, `rugged dig breaks the skin at ${x}`);
  }
  console.log("PASS chain-gaps rugged-dig");
}

// 4. Void gap: aiming into the void keeps the frontier (no strand), the
// walk stops at the first ineligible cell it meets, and aiming back near
// the painted history resumes contiguously — the gap and far side stay dry.
{
  cells.clear();
  const Y = 100, X0 = 1000, Z = 0, G0 = 1040, G1 = 1049;
  for (let x = X0; x <= 1080; x++) {
    if (x >= G0 && x <= G1) continue;
    cells.set(x + "," + Y + "," + Z, STONE);
  }
  const eye = [1040, Y + 800, 1];
  const s = createChainState();
  chainPressLeft(s, STONE);
  chainNotePressPlace(s, X0, Y + 1, Z);
  cells.set(X0 + "," + (Y + 1) + "," + Z, STONE);
  // Phase A: short stroke paints up to the edge.
  const camA0 = fakeCam(eye, dirTo(eye, [X0 + 0.5, Y + 1.5, Z + 0.5]));
  const camA1 = fakeCam(eye, dirTo(eye, [1010 + 0.5, Y + 1.5, Z + 0.5]));
  chainSavePaintRay(s, camA0);
  runTicks(s, () => paintSweep(s, STONE, mkCtx(camA1, { x: 1010, y: Y + 1, z: Z })), 8);
  for (let x = X0; x <= 1010; x++) {
    assert.equal(get(x, Y + 1, Z), STONE, `phase A paints ${x}`);
  }
  // Phase B: staring into the void paints nothing and keeps the frontier.
  const camB0 = fakeCam(eye, dirTo(eye, [1042 + 0.5, Y + 1.5, Z + 0.5]));
  const camB1 = fakeCam(eye, dirTo(eye, [1045 + 0.5, Y + 1.5, Z + 0.5]));
  chainSavePaintRay(s, camB0);
  s.walkBudget = CHAIN_SPEC.sweepWalkPerTick;
  s.walkSteps = 0;
  const gotB = paintSweep(s, STONE, mkCtx(camB1, { x: 1045, y: Y + 1, z: Z }));
  assert.equal(gotB.length, 0, "void aim paints nothing");
  assert.deepEqual(s.paintLast, [1010, Y + 1, Z], "void aim keeps the frontier");
  // Phase C: aiming back near the history resumes contiguously.
  const camC0 = fakeCam(eye, dirTo(eye, [1008 + 0.5, Y + 1.5, Z + 0.5]));
  const camC1 = fakeCam(eye, dirTo(eye, [1016 + 0.5, Y + 1.5, Z + 0.5]));
  chainSavePaintRay(s, camC0);
  runTicks(s, () => paintSweep(s, STONE, mkCtx(camC1, { x: 1016, y: Y + 1, z: Z })), 8);
  for (let x = X0; x <= 1016; x++) {
    assert.equal(get(x, Y + 1, Z), STONE, `resume stays continuous at ${x}`);
  }
  for (let x = G0; x <= G1; x++) {
    assert.equal(get(x, Y + 1, Z), AIR, `gap never paints at ${x}`);
  }
  console.log("PASS chain-gaps void-stop");
}

// 5. Release inertia: a 300-cell arc suspended mid-way finishes whole
// through bounded post-release ticks (no cap, no hitch).
{
  cells.clear();
  const Y = 100, X0 = 1000, X1 = 1300, Z = 0;
  for (let x = X0; x <= X1; x++) cells.set(x + "," + Y + "," + Z, STONE);
  const eye = [1150, Y + 800, 1];
  const s = createChainState();
  chainPressLeft(s, STONE);
  chainNotePressPlace(s, X0, Y + 1, Z);
  cells.set(X0 + "," + (Y + 1) + "," + Z, STONE);
  const startCam = fakeCam(eye, dirTo(eye, [X0 + 0.5, Y + 1.5, Z + 0.5]));
  const endCam = fakeCam(eye, dirTo(eye, [X1 + 0.5, Y + 1.5, Z + 0.5]));
  chainSavePaintRay(s, startCam);
  const ctx = mkCtx(endCam, { x: X1, y: Y + 1, z: Z });
  s.walkBudget = CHAIN_SPEC.sweepWalkPerTick;
  s.walkSteps = 0;
  paintSweep(s, STONE, ctx);
  assert.equal(s.paintDone, false, "long arc starves the first tick");
  chainSuspendLeft(s, ctx);
  assert.equal(chainFinishing(s), true, "release arms the finish");
  let guard = 40, res = null;
  while (guard-- > 0) {
    res = chainFinishTick(s, ctx);
    if (res.done) break;
  }
  assert.equal(res && res.done, true, "finish ticks complete the arc");
  for (let x = X0; x <= X1; x++) {
    assert.equal(get(x, Y + 1, Z), STONE, `inertia covers ${x}`);
  }
  console.log("PASS chain-gaps inertia");
}

// 6. Resume without a live pick, through the real tickChain gate: a 1px
// miss voids currentBlock at range, but an unfinished walk keeps replaying
// its stored arc — the frontier must not stall on void aim (the 20k
// symptom: 1 bloc ou 0, parfois partiel).
{
  cells.clear();
  const Y = 100, X0 = 1000, X1 = 1240, Z = 0;
  for (let x = X0; x <= X1; x++) cells.set(x + "," + Y + "," + Z, STONE);
  const eye = [1060, Y + 800, 1];
  const s = createChainState();
  chainPressLeft(s, STONE);
  chainNotePressPlace(s, X0, Y + 1, Z);
  cells.set(X0 + "," + (Y + 1) + "," + Z, STONE);
  const startCam = fakeCam(eye, dirTo(eye, [X0 + 0.5, Y + 1.5, Z + 0.5]));
  const midCam = fakeCam(eye, dirTo(eye, [X0 + 200 + 0.5, Y + 1.5, Z + 0.5]));
  const endCam = fakeCam(eye, dirTo(eye, [X1 + 0.5, Y + 1.5, Z + 0.5]));
  chainSavePaintRay(s, startCam);
  // Moving hold (no bridge latch): the repeater-free paint path.
  s.leftMoved = true;
  s.leftEverMoved = true;
  const tickCtx = (camera, current) => ({
    ...mkCtx(camera, current),
    pos: { x: 0, y: 0, z: 0 },
    yaw: 0,
  });
  // One tick with a live pick: stores paintDist, walks the first segment.
  let got = tickChain(s, 0.016, tickCtx(midCam, { x: X0 + 200, y: Y + 1, z: Z }));
  assert.ok(got.length > 0, "first tick paints");
  assert.equal(s.paintDone, false, "arc starves the first tick");
  const frontier = [...s.paintLast];
  assert.ok(frontier[0] > X0, "first tick progresses");
  // Two ticks with the pick lost (void aim): the walk must still advance on
  // its stored arc instead of stalling dead (old gate skipped the tick).
  let progressed = false;
  for (let i = 0; i < 2; i++) {
    const before = s.paintLast ? s.paintLast[0] : -1;
    s.leftMoved = true;
    got = tickChain(s, 0.016, tickCtx(midCam, null));
    if (got.length > 0 && (s.paintLast ? s.paintLast[0] : -1) > before) progressed = true;
  }
  assert.equal(progressed, true, "no-pick ticks still advance the frontier");
  // Pick back: the stroke completes end to end.
  let guard = 16;
  while (guard-- > 0) {
    s.leftMoved = true;
    tickChain(s, 0.016, tickCtx(endCam, { x: X1, y: Y + 1, z: Z }));
    if (s.paintDone) break;
  }
  assert.equal(s.paintDone, true, "stroke completes after the void gap");
  for (let x = X0; x <= X1; x++) {
    assert.equal(get(x, Y + 1, Z), STONE, `no-hole trace covers ${x}`);
  }
  console.log("PASS chain-gaps no-pick-resume");
}

// 7. Fast flick off a planet at 30k, through the real tickChain gate with a
// null pick the whole way: the trace must run from the tap cell up to the
// limb where the aim leaves the disc (the 20k symptom was: tap cell only).
{
  cells.clear();
  const Z = spec.cz - 8, X0 = spec.cx - 40, RIM = spec.cx + spec.r;
  for (let x = X0 - 2; x <= RIM + 2; x++) {
    assert.equal(isBodyLakeCol(spec, SEED, x, Z), false, `row is dry at ${x}`);
  }
  for (let x = X0; x <= RIM; x++) cells.set(x + "," + base + "," + Z, STONE);
  const eye = [spec.cx, base + 30000, Z + 1];
  const s = createChainState();
  chainPressLeft(s, STONE);
  chainNotePressPlace(s, X0, base + 1, Z);
  cells.set(X0 + "," + (base + 1) + "," + Z, STONE);
  const startCam = fakeCam(eye, dirTo(eye, [X0 + 0.5, base + 1.5, Z + 0.5]));
  // Live aim 40 cells past the rim: geometric void, no pick at any tick.
  const endCam = fakeCam(eye, dirTo(eye, [RIM + 40 + 0.5, base + 1.5, Z + 0.5]));
  chainSavePaintRay(s, startCam);
  s.leftMoved = true;
  s.leftEverMoved = true;
  const tickCtx = (camera) => ({
    ...mkCtx(camera, null),
    pos: { x: 0, y: 0, z: 0 },
    yaw: 0,
  });
  let guard = 24;
  while (guard-- > 0) {
    s.leftMoved = true;
    tickChain(s, 0.016, tickCtx(endCam));
    if (s.paintDone) break;
  }
  assert.equal(s.paintDone, true, "flick off the disc completes");
  // Continuous trail from the tap: no holes anywhere before the max reach.
  let maxX = -Infinity;
  for (const k of cells.keys()) {
    const [x, y, z] = k.split(",").map(Number);
    if (z === Z && y === base + 1) maxX = Math.max(maxX, x);
  }
  for (let x = X0; x <= maxX; x++) {
    assert.equal(get(x, base + 1, Z), STONE, `flick trace covers ${x}`);
  }
  // …reaching the limb: the last painted cell sits within a sample step of
  // the rim, and nothing is ever painted past the disc.
  assert.ok(maxX >= RIM - 10, `trace reaches the limb (max ${maxX}, rim ${RIM})`);
  for (const k of cells.keys()) {
    const [x, y, z] = k.split(",").map(Number);
    if (y !== base + 1 || z !== Z) continue;
    const rr = Math.hypot(x - spec.cx, z - spec.cz);
    assert.ok(rr <= spec.r + 1, `nothing painted off-disc at ${x} (r=${rr.toFixed(1)})`);
  }
  console.log("PASS chain-gaps flick-off-limb");
}

// 8. Frozen ray on void hover: sweeps that resolve nothing must not advance
// the held ray — the next actionable aim replays from the last resolved
// direction, so a tap-then-void flick cannot strand the stroke in space.
{
  cells.clear();
  const Y = 100, X0 = 1000, X1 = 1080, Z = 0;
  for (let x = X0; x <= X1; x++) cells.set(x + "," + Y + "," + Z, STONE);
  const eye = [1040, Y + 800, 1];
  const s = createChainState();
  chainPressLeft(s, STONE);
  const tapDir = dirTo(eye, [X0 + 0.5, Y + 1.5, Z + 0.5]);
  chainSavePaintRay(s, fakeCam(eye, tapDir));
  // Fixture check: both aims must see no body (else nothing below proves).
  const dh = (d) => ({ x: d[0], y: d[1], z: d[2] });
  assert.equal(rayBodyHit(dh(eye), dh(tapDir)), null, "tap ray sees no body");
  // A guaranteed-void aim from this eye (misses rock, moon, and planets).
  const vd = norm([0.9, -0.4, 0.6]);
  const veye = { x: eye[0], y: eye[1], z: eye[2] };
  assert.equal(rayBodyHit(veye, { x: vd[0], y: vd[1], z: vd[2] }), null, "void aim sees no body");
  const noPick = {
    ...mkCtx(fakeCam(eye, vd), null),
    pick: () => null,
    pickVoxel: () => null,
  };
  // Three void ticks: no placement, no frontier, complete — and the held
  // ray stays frozen on the tap direction instead of tracking the void.
  for (let i = 0; i < 3; i++) {
    s.leftMoved = true;
    tickChain(s, 0.016, noPick);
    assert.equal(s.paintDone, true, "void sweeps complete");
  }
  assert.deepEqual(
    [s.paintPrevDir.x, s.paintPrevDir.y, s.paintPrevDir.z],
    tapDir, "prev ray frozen on void hover");
  // Aim back at the rock: the stroke resumes from the tap ray and paints.
  const back = X0 + 20;
  const backCam = fakeCam(eye, dirTo(eye, [back + 0.5, Y + 0.5, Z + 0.5]));
  s.leftMoved = true;
  s.walkBudget = CHAIN_SPEC.sweepWalkPerTick;
  tickChain(s, 0.016, mkCtx(backCam, { x: back, y: Y, z: Z }));
  assert.equal(get(back, Y + 1, Z), STONE, "stroke resumes after void hover");
  console.log("PASS chain-gaps frozen-ray");
}

// 9. Single-width sweep with pauses: a slow stroke with still holds paints
// exactly one row — no 2-wide bridge pads mid-sweep, no parallel rows.
{
  cells.clear();
  const Y = 100, X0 = 1000, X1 = 1040, Z = 0;
  for (let x = X0; x <= X1; x++) cells.set(x + "," + Y + "," + Z, STONE);
  const eye = [1020, Y + 800, 1];
  const s = createChainState();
  chainPressLeft(s, STONE);
  chainNotePressPlace(s, X0, Y + 1, Z);
  cells.set(X0 + "," + (Y + 1) + "," + Z, STONE);
  chainSavePaintRay(s, fakeCam(eye, dirTo(eye, [X0 + 0.5, Y + 1.5, Z + 0.5])));
  const ctxFor = (tx) => ({
    ...mkCtx(fakeCam(eye, dirTo(eye, [tx + 0.5, Y + 1.5, Z + 0.5])), { x: Math.round(tx), y: Y + 1, z: Z }),
    pos: { x: tx, y: Y + 2, z: Z + 1 },
    yaw: 0,
  });
  // Sweep the first half, hold still past the bridge dead time (1s), sweep
  // the second half. A latched bridge would stamp 2x2 pads over the line.
  for (let x = X0 + 1; x <= X0 + 20; x++) {
    s.leftMoved = true;
    tickChain(s, 0.016, ctxFor(x));
  }
  for (let i = 0; i < 80; i++) {
    s.leftMoved = false;
    tickChain(s, 0.016, ctxFor(X0 + 20));
  }
  for (let x = X0 + 21; x <= X1; x++) {
    s.leftMoved = true;
    tickChain(s, 0.016, ctxFor(x));
  }
  for (let x = X0; x <= X1; x++) {
    assert.equal(get(x, Y + 1, Z), STONE, `slow sweep covers ${x}`);
  }
  for (const [k, v] of cells) {
    if (v !== STONE) continue;
    const [x, y, z] = k.split(",").map(Number);
    if (y === Y && z === Z) continue; // base row
    assert.ok(y === Y + 1 && z === Z && x >= X0 && x <= X1, `no off-row paint at ${x},${y},${z}`);
  }
  console.log("PASS chain-gaps single-width");
}

// 10. Bridge pads land around the step: a level change stamps the riser at
// the walker's XZ, never with swapped coordinates.
{
  cells.clear();
  const Z = 0;
  for (let x = 990; x <= 1010; x++) cells.set(x + "," + 9 + "," + Z, STONE);
  const s = createChainState();
  chainPressLeft(s, STONE);
  s.leftStairs = true;
  s.chainHome = [1005, 8, -1];
  const ctx = {
    ...mkCtx(fakeCam([1000, 30, 5], [0, -1, 0]), null),
    pos: { x: 1000, y: 11, z: 0 },
    yaw: 0,
  };
  // Drive chainStep via tickChain's bridge path (stairs latched, repeater
  // banked so steps run at once). Plateau with a level change on tick 2
  // stamps the riser pad.
  s.leftMoved = false;
  s.hold[0].t = 1.0;
  s.hold[0].acc = 10;
  const before = new Set(cells.keys());
  for (let i = 0; i < 6; i++) tickChain(s, 0.016, ctx);
  const stamped = [...cells.keys()].filter((k) => !before.has(k));
  assert.ok(stamped.length > 0, "bridge stamps pads on a level change");
  for (const k of stamped) {
    const [x, y, z] = k.split(",").map(Number);
    assert.ok(x >= 998 && x <= 1007 && y >= 7 && y <= 11 && z >= -3 && z <= 1,
      `pad lands at the walker, not swapped coords (${x},${y},${z})`);
  }
  console.log("PASS chain-gaps pads-coords");
}

// 11. Open water without a bed stops the stroke: the near shore paints to
// the edge, bedless mid-water resolves void (rays pass liquid, nothing to
// aim at) so the water stays untouched, and the far shore stays untouched
// until a fresh press starts a new segment there. No floaters anywhere.
{
  cells.clear();
  const Y = 100, Z = 0, XA = 1000, XB = 1020, XC = 1030, XD = 1050;
  for (let x = XA; x <= XB; x++) cells.set(x + "," + Y + "," + Z, STONE);
  for (let x = XC; x <= XD; x++) cells.set(x + "," + Y + "," + Z, STONE);
  for (let x = XB + 1; x <= XC - 1; x++) {
    for (let y = Y - 2; y <= Y; y++) cells.set(x + "," + y + "," + Z, WATER);
  }
  const waterKeys = new Set(
    [...cells.keys()].filter((k) => cells.get(k) === WATER));
  const eye = [1025, Y + 800, 1];
  const s = createChainState();
  chainPressLeft(s, STONE);
  chainNotePressPlace(s, XA, Y + 1, Z);
  cells.set(XA + "," + (Y + 1) + "," + Z, STONE);
  chainSavePaintRay(s, fakeCam(eye, dirTo(eye, [XA + 0.5, Y + 1.5, Z + 0.5])));
  // Faithful discrete-click pick: a solid selection passes through liquids
  // (skip), so mid-channel rays that hit no bed resolve void exactly like
  // the real pick — the stroke stands at the edge instead of bridging.
  const marchSkip = (eye, dir, maxT = 5000) => {
    let px = null;
    for (let t = 0; t <= maxT; t += 0.5) {
      const x = Math.floor(eye.x + dir.x * t);
      const y = Math.floor(eye.y + dir.y * t);
      const z = Math.floor(eye.z + dir.z * t);
      const id = get(x, y, z);
      if (id !== AIR && id !== WATER) {
        if (px && get(px[0], px[1], px[2]) === AIR) {
          return { x, y, z, id, face: [0, 1, 0], t };
        }
        return { x, y, z, id, face: [0, 1, 0], t };
      }
      px = [x, y, z];
    }
    return null;
  };
  const wctx = (tx) => ({
    ...mkCtx(fakeCam(eye, dirTo(eye, [tx + 0.5, Y + 1.5, Z + 0.5])), { x: Math.round(tx), y: Y, z: Z }),
    pick: (e, d) => marchSkip(e, d),
    pickVoxel: (e, d) => marchSkip(e, d),
    place: (id, x, y, z) => {
      const cur = get(x, y, z);
      if (cur !== AIR && !isLiquid(cur)) return [];
      cells.set(x + "," + y + "," + z, id);
      return [[x, y, z]];
    },
  });
  for (let x = XA + 1; x <= XD; x++) {
    s.leftMoved = true;
    tickChain(s, 0.016, wctx(x));
  }
  // Left shore covered to the water edge.
  for (let x = XA; x <= XB; x++) {
    assert.equal(get(x, Y + 1, Z), STONE, `shore paints to the edge at ${x}`);
  }
  // Water never touched: no traverse, no paving.
  for (const k of waterKeys) {
    assert.equal(cells.get(k), WATER, `water untouched at ${k}`);
  }
  // Far shore untouched in the same hold: the stroke stopped at the water.
  for (let x = XC; x <= XD; x++) {
    assert.equal(get(x, Y + 1, Z), AIR, `far shore waits for a fresh press at ${x}`);
  }
  // A fresh press on the far shore starts a new segment there.
  const s2 = createChainState();
  chainPressLeft(s2, STONE);
  chainNotePressPlace(s2, XC, Y + 1, Z);
  cells.set(XC + "," + (Y + 1) + "," + Z, STONE);
  chainSavePaintRay(s2, fakeCam(eye, dirTo(eye, [XC + 0.5, Y + 1.5, Z + 0.5])));
  for (let x = XC + 1; x <= XD; x++) {
    s2.leftMoved = true;
    tickChain(s2, 0.016, wctx(x));
  }
  for (let x = XC; x <= XD; x++) {
    assert.equal(get(x, Y + 1, Z), STONE, `far shore paints on its own press at ${x}`);
  }
  // No floaters anywhere: every placed stone has a solid (non-liquid) neighbour.
  const solid = (id) => id !== AIR && !isLiquid(id);
  for (const [k, v] of cells) {
    if (v !== STONE) continue;
    const [x, y, z] = k.split(",").map(Number);
    if (y === Y && z === Z) continue; // base terrain
    const sup = solid(get(x + 1, y, z)) || solid(get(x - 1, y, z)) ||
      solid(get(x, y + 1, z)) || solid(get(x, y - 1, z)) ||
      solid(get(x, y, z + 1)) || solid(get(x, y, z - 1));
    assert.ok(sup, `placed cell supported at ${k}`);
  }
  console.log("PASS chain-gaps water-crossing");
}

// 12. Bridge latch: a left hold that never moves latches stairs after the
// dead time (tap-only holds latch like master) and stays bridge for the
// whole hold — even violent mouse travel afterwards never paints. Moving
// right away instead paints and never latches. Known trap, pinned here:
// aim, then sweep, without a still second in between, or the sweep becomes
// a bridge at your feet.
{
  cells.clear();
  const Y = 3500, Z = 0;
  const mkFlyCtx = (camera) => ({
    ...mkCtx(camera, null),
    pos: { x: 0, y: Y + 2, z: 0 },
    yaw: 0,
  });
  // Still hold past the dead time: latches, paints nothing.
  const s = createChainState();
  chainPressLeft(s, STONE);
  chainNotePressPlace(s, 0, Y, Z);
  cells.set(0 + "," + Y + "," + Z, STONE);
  const cam = fakeCam([0, Y + 2, 1], [0, -1, 0]);
  chainSavePaintRay(s, cam);
  for (let i = 0; i < 95; i++) tickChain(s, 0.016, mkFlyCtx(cam));
  assert.equal(s.leftStairs, true, "dead-still hold latches bridge stairs");
  assert.equal(s.paintSwept, false, "nothing painted while still");
  assert.equal(get(0, Y + 1, -1), STONE, "latched hold stamps bridge pads at the feet");
  // Violent travel after the latch: still bridge, never paint.
  let surfacePaint = 0;
  for (let i = 0; i < 60; i++) {
    chainNoteMouseMove(s, 40, 5);
    for (const [x, y, z] of tickChain(s, 0.016, mkFlyCtx(cam))) {
      if (y < Y - 100) surfacePaint++;
    }
  }
  assert.equal(s.leftStairs, true, "moving after latch stays bridge");
  assert.equal(s.paintSwept, false, "latched hold never paints");
  assert.equal(surfacePaint, 0, "no surface paint from a latched hold");
  console.log("PASS chain-gaps bridge-latch");
}

// 13. Immediate travel never latches: pressing and moving right away paints
// through the real tickChain gate with no bridge stairs.
{
  cells.clear();
  const Y = 3500, Z = 0;
  const s = createChainState();
  chainPressLeft(s, STONE);
  const cam = fakeCam([0, Y + 2, 1], [0, -1, 0]);
  chainSavePaintRay(s, cam);
  const ctx = {
    ...mkCtx(cam, null),
    pos: { x: 0, y: Y + 2, z: 0 },
    yaw: 0,
  };
  for (let i = 0; i < 60; i++) {
    chainNoteMouseMove(s, 40, 5);
    tickChain(s, 0.016, ctx);
  }
  assert.equal(s.leftStairs, false, "moving hold never latches stairs");
  assert.equal(s.paintSwept, true, "moving hold paints");
  console.log("PASS chain-gaps bridge-no-latch");
}

// 14. Strict chain continuity: on rugged relief every consecutive placement
// touches the previous one by a face or an edge (18-connectivity), never by a
// corner alone, and the trace stays single-width with no holes.
{
  cells.clear();
  const Y = 6000, X0 = 1000, X1 = 1080, Z = 0;
  const top = (x) => Y + Math.round(3 * Math.sin((x - X0) * 0.3));
  for (let x = X0; x <= X1; x++) {
    for (let y = top(x) - 2; y <= top(x); y++) cells.set(x + "," + y + "," + Z, STONE);
  }
  const eye = [1040, Y + 800, 1];
  const s = createChainState();
  chainPressLeft(s, STONE);
  chainNotePressPlace(s, X0, top(X0) + 1, Z);
  cells.set(X0 + "," + (top(X0) + 1) + "," + Z, STONE);
  const startCam = fakeCam(eye, dirTo(eye, [X0 + 0.5, top(X0) + 1.5, Z + 0.5]));
  const endCam = fakeCam(eye, dirTo(eye, [X1 + 0.5, top(X1) + 1.5, Z + 0.5]));
  chainSavePaintRay(s, startCam);
  const order = [];
  const ctx = mkCtx(endCam, { x: X1, y: top(X1) + 1, z: Z });
  const place = ctx.place;
  ctx.place = (id, x, y, z) => {
    const got = place(id, x, y, z);
    for (const c of got) order.push(c);
    return got;
  };
  runTicks(s, () => paintSweep(s, STONE, ctx), 40);
  assert.equal(s.paintDone, true, "rugged strict chain completes");
  for (let x = X0; x <= X1; x++) {
    assert.equal(get(x, top(x) + 1, Z), STONE, `strict chain covers ${x}`);
  }
  for (let i = 1; i < order.length; i++) {
    assert.ok(
      chainAdjacent(order[i - 1], order[i]),
      `placements stay face/edge-connected at ${order[i]}`
    );
  }
  for (let x = X0 - 1; x <= X1 + 1; x++) {
    for (let y = Y - 5; y <= Y + 6; y++) {
      for (const dz of [-1, 1]) {
        assert.equal(get(x, y, Z + dz), AIR, `strict chain stays single-width at ${x},${y},${Z + dz}`);
      }
    }
  }
  console.log("PASS chain-gaps strict-adjacency");
}

// 15. Chain adjacency is strict: a face or an edge connects the line, a
// corner-only touch or any gap does not.
{
  assert.equal(chainAdjacent([0, 0, 0], [1, 0, 0]), true, "face connects");
  assert.equal(chainAdjacent([0, 0, 0], [0, -1, 0]), true, "vertical face connects");
  assert.equal(chainAdjacent([0, 0, 0], [1, 0, 1]), true, "planar diagonal connects");
  assert.equal(chainAdjacent([0, 0, 0], [1, 1, 1]), false, "corner-only contact breaks the chain");
  assert.equal(chainAdjacent([0, 0, 0], [2, 0, 0]), false, "a gap breaks the chain");
  assert.equal(chainAdjacent([0, 0, 0], [0, 0, 0]), false, "a cell does not connect to itself");
  console.log("PASS chain-gaps chain-adjacency");
}

// 16. Lateral tree cover: a vertical sweep up the trunk and the canopy flank
// paints one connected surface line — the flank only, never the canopy top,
// never the foliage interior. The walk climbs because each step stays in the
// sweep's vertical plane and converges on the target; nothing ever drifts
// sideways into a parallel lane or sprays onto the crown.
{
  cells.clear();
  // Ground slab, one trunk column, one foliage box south of the eye.
  for (let x = 40; x <= 60; x++) {
    for (let z = -5; z <= 5; z++) cells.set(x + ",99," + z, STONE);
  }
  for (let y = 100; y <= 106; y++) cells.set("50," + y + ",0", LOG);
  for (let x = 48; x <= 52; x++) {
    for (let y = 107; y <= 110; y++) {
      for (let z = -2; z <= 0; z++) cells.set(x + "," + y + "," + z, LEAVES);
    }
  }
  // Entry-face DDA (shared sideHit): lateral sweeps resolve side faces (the
  // shared harness only aims top-down).
  const eye = [50, 104, 30];
  const s = createChainState();
  chainPressLeft(s, STONE);
  chainNotePressPlace(s, 50, 101, 1);
  cells.set("50,101,1", STONE);
  const startCam = fakeCam(eye, dirTo(eye, [50.5, 101.5, 0.5]));
  const endCam = fakeCam(eye, dirTo(eye, [50.5, 110.5, 0.5]));
  chainSavePaintRay(s, startCam);
  const order = [];
  const ctx = mkCtx(endCam, { x: 50, y: 110, z: 1 });
  ctx.pick = (e, d) => sideHit(e, d);
  ctx.pickVoxel = (e, d) => sideHit(e, d);
  const place = ctx.place;
  ctx.place = (id, x, y, z) => {
    const got = place(id, x, y, z);
    for (const c of got) order.push(c);
    return got;
  };
  runTicks(s, () => paintSweep(s, STONE, ctx), 24);
  assert.equal(s.paintDone, true, "tree sweep completes");
  // The flank line is covered end to end: trunk side then canopy side.
  for (let y = 101; y <= 110; y++) {
    assert.equal(get(50, y, 1), STONE, `tree flank paints at ${y}`);
  }
  // No top extras: nothing above the canopy crown, nothing on its top face.
  for (let x = 46; x <= 54; x++) {
    for (let z = -4; z <= 2; z++) {
      for (let y = 112; y <= 114; y++) {
        assert.equal(get(x, y, z), AIR, `no canopy-top extra at ${x},${y},${z}`);
      }
    }
  }
  assert.equal(get(50, 111, 0), AIR, "canopy top face stays clean");
  // No sideways spray: the stroke stays a single lane on the flank.
  for (let y = 100; y <= 111; y++) {
    for (const x of [48, 49, 51, 52]) {
      assert.equal(get(x, y, 1), AIR, `no lateral spray at ${x},${y},1`);
    }
  }
  // No interior fill: foliage cells are untouched, every placement touches air.
  for (let x = 48; x <= 52; x++) {
    for (let y = 107; y <= 110; y++) {
      assert.equal(get(x, y, 0), LEAVES, `no foliage fill at ${x},${y},0`);
    }
  }
  for (const [x, y, z] of order) {
    const open = (
      get(x + 1, y, z) === AIR || get(x - 1, y, z) === AIR ||
      get(x, y + 1, z) === AIR || get(x, y - 1, z) === AIR ||
      get(x, y, z + 1) === AIR || get(x, y, z - 1) === AIR
    );
    assert.ok(open, `tree paint stays on the surface at ${x},${y},${z}`);
  }
  for (let i = 1; i < order.length; i++) {
    assert.ok(
      chainAdjacent(order[i - 1], order[i]),
      `tree placements stay connected at ${order[i]}`
    );
  }
  console.log("PASS chain-gaps tree-lateral");
}

// 17. Brutal relief: amplitude-3 sine with a sharp step — full coverage,
// consecutive placements connected, single-width, no holes. A slow swipe
// could walk every step of it, so the chain follows it instead of stranding.
{
  cells.clear();
  const Z = 0, X0 = 1000, X1 = 1080;
  const top = (x) => 100 + Math.round(3 * Math.sin((x - X0) * 0.35)) + (x >= 1040 ? 2 : 0);
  for (let x = X0; x <= X1; x++) {
    for (let y = top(x) - 3; y <= top(x); y++) cells.set(x + "," + y + "," + Z, STONE);
  }
  const eye = [1040, 900, 1];
  const s = createChainState();
  chainPressLeft(s, STONE);
  chainNotePressPlace(s, X0, top(X0) + 1, Z);
  cells.set(X0 + "," + (top(X0) + 1) + "," + Z, STONE);
  const startCam = fakeCam(eye, dirTo(eye, [X0 + 0.5, top(X0) + 1.5, Z + 0.5]));
  const endCam = fakeCam(eye, dirTo(eye, [X1 + 0.5, top(X1) + 1.5, Z + 0.5]));
  chainSavePaintRay(s, startCam);
  const order = [];
  const ctx = mkCtx(endCam, { x: X1, y: top(X1) + 1, z: Z });
  const place = ctx.place;
  ctx.place = (id, x, y, z) => {
    const got = place(id, x, y, z);
    for (const c of got) order.push(c);
    return got;
  };
  runTicks(s, () => paintSweep(s, STONE, ctx), 40);
  assert.equal(s.paintDone, true, "brutal relief sweep completes");
  for (let x = X0; x <= X1; x++) {
    assert.equal(get(x, top(x) + 1, Z), STONE, `brutal relief covers ${x} (relief ${top(x)})`);
  }
  for (let i = 1; i < order.length; i++) {
    assert.ok(
      chainAdjacent(order[i - 1], order[i]),
      `brutal placements stay connected at ${order[i]}`
    );
  }
  for (let x = X0 - 1; x <= X1 + 1; x++) {
    for (let y = 90; y <= 110; y++) {
      for (const dz of [-1, 1]) {
        assert.equal(get(x, y, Z + dz), AIR, `brutal trace stays single-width at ${x},${y},${Z + dz}`);
      }
    }
  }
  console.log("PASS chain-gaps brutal-relief");
}

// 18. Riverbed: water over a rock bed between two banks. The stroke follows
// the discrete-click rule straight through the liquid and paves the bottom
// as long as the bed continues: banks paint at lane level, the bed row
// paves end to end in the same hold (bottom water replaced, surface water
// intact), and every placed block stays supported and connected.
{
  cells.clear();
  const Y = 100, Z = 0, XA = 1000, XB = 1010, XC = 1018, XD = 1028;
  for (let x = XA; x <= XB; x++) cells.set(x + "," + Y + "," + Z, STONE);
  for (let x = XC; x <= XD; x++) cells.set(x + "," + Y + "," + Z, STONE);
  for (let x = XB + 1; x <= XC - 1; x++) {
    for (let y = Y - 4; y <= Y - 2; y++) cells.set(x + "," + y + "," + Z, STONE);
    for (let y = Y - 1; y <= Y; y++) cells.set(x + "," + y + "," + Z, WATER);
  }
  const eye = [1014, Y + 800, 1];
  const s = createChainState();
  chainPressLeft(s, STONE);
  chainNotePressPlace(s, XA, Y + 1, Z);
  cells.set(XA + "," + (Y + 1) + "," + Z, STONE);
  const startCam = fakeCam(eye, dirTo(eye, [XA + 0.5, Y + 1.5, Z + 0.5]));
  chainSavePaintRay(s, startCam);
  const order = [];
  // Faithful discrete-click pick: a solid selection passes through liquids,
  // so rays aim at the bed rock through the water (face cell = bottom water,
  // replaced exactly like a punctual click through water would).
  const marchSkip = (eye, dir, maxT = 5000) => {
    let px = null;
    for (let t = 0; t <= maxT; t += 0.5) {
      const x = Math.floor(eye.x + dir.x * t);
      const y = Math.floor(eye.y + dir.y * t);
      const z = Math.floor(eye.z + dir.z * t);
      const id = get(x, y, z);
      if (id !== AIR && id !== WATER) {
        if (px && get(px[0], px[1], px[2]) === AIR) {
          const dx = x - px[0], dy = y - px[1], dz = z - px[2];
          const ax = Math.abs(dx), ay = Math.abs(dy), az = Math.abs(dz);
          const face = ax >= ay && ax >= az ? [-Math.sign(dx), 0, 0]
            : ay >= az ? [0, -Math.sign(dy), 0] : [0, 0, -Math.sign(dz)];
          return { x, y, z, id, face, t };
        }
        return { x, y, z, id, face: [0, 1, 0], t };
      }
      px = [x, y, z];
    }
    return null;
  };
  const wctx = (tx) => ({
    ...mkCtx(fakeCam(eye, dirTo(eye, [tx + 0.5, Y + 1.5, Z + 0.5])), { x: Math.round(tx), y: Y, z: Z }),
    pick: (e, d) => marchSkip(e, d),
    pickVoxel: (e, d) => marchSkip(e, d),
    place: (id, x, y, z) => {
      const cur = get(x, y, z);
      if (cur !== AIR && !isLiquid(cur)) return [];
      cells.set(x + "," + y + "," + z, id);
      order.push([x, y, z]);
      return [[x, y, z]];
    },
  });
  for (let x = XA + 1; x <= XD; x++) {
    s.leftMoved = true;
    tickChain(s, 0.016, wctx(x));
  }
  assert.equal(s.paintDone, true, "riverbed sweep completes");
  // Near bank painted end to end at lane level.
  for (let x = XA; x <= XB; x++) {
    assert.equal(get(x, Y + 1, Z), STONE, `river bank paints at ${x}`);
  }
  // The bed paves end to end in the same hold: bottom water replaced.
  for (let x = XB + 1; x <= XC - 1; x++) {
    assert.equal(get(x, Y - 1, Z), STONE, `river bed paves at ${x}`);
  }
  // Surface water stays intact away from the bank slopes.
  for (let x = XB + 2; x <= XC - 2; x++) {
    assert.equal(get(x, Y, Z), WATER, `river surface water intact at ${x}`);
  }
  // Far bank covered in the same hold: the bottom never broke.
  for (let x = XC; x <= XD; x++) {
    assert.equal(get(x, Y + 1, Z), STONE, `far bank paints past the bed at ${x}`);
  }
  const solid = (id) => id !== AIR && !isLiquid(id);
  for (const [k, v] of cells) {
    if (v !== STONE) continue;
    const [x, y, z] = k.split(",").map(Number);
    if (y === Y && z === Z && x >= XA && x <= XD) continue; // base terrain
    if (y <= Y - 2 && z === Z && x > XB && x < XC) continue; // bed rock
    const sup = solid(get(x + 1, y, z)) || solid(get(x - 1, y, z)) ||
      solid(get(x, y + 1, z)) || solid(get(x, y - 1, z)) ||
      solid(get(x, y, z + 1)) || solid(get(x, y, z - 1));
    assert.ok(sup, `river paint supported at ${k}`);
  }
  for (let i = 1; i < order.length; i++) {
    assert.ok(
      chainAdjacent(order[i - 1], order[i]),
      `river placements stay connected at ${order[i]}`
    );
  }
  console.log("PASS chain-gaps riverbed");
}

// 19. Tree-top exit: looking straight down at a canopy, a tap paints the
// crown, then a small nudge off the crown (ground or void beside the tree)
// must NOT auto-join a chain down the trunk to the ground. The pen lifts at
// the frontier, the ground stays intact, and aiming back onto the crown
// near the tip resumes the stroke.
{
  cells.clear();
  // Ground slab, one trunk column, one foliage box.
  for (let x = 40; x <= 60; x++) {
    for (let z = -5; z <= 5; z++) cells.set(x + ",99," + z, STONE);
  }
  for (let y = 100; y <= 106; y++) cells.set("50," + y + ",0", LOG);
  for (let x = 48; x <= 52; x++) {
    for (let y = 107; y <= 110; y++) {
      for (let z = -2; z <= 0; z++) cells.set(x + "," + y + "," + z, LEAVES);
    }
  }
  const eye = [50, 130, 1];
  const eyeObj = { x: eye[0], y: eye[1], z: eye[2] };
  const aimDir = (p) => {
    const d = dirTo(eye, p);
    return { x: d[0], y: d[1], z: d[2] };
  };
  const s = createChainState();
  chainPressLeft(s, STONE);
  // Tap the crown top.
  const tapCam = fakeCam(eye, dirTo(eye, [50.5, 111.5, 0.5]));
  chainSavePaintRay(s, tapCam);
  const tapHit = marchHit(eyeObj, aimDir([50.5, 111.5, 0.5]));
  assert.ok(tapHit, "tap pick resolves the crown");
  const tapCell = [tapHit.x, tapHit.y + 1, tapHit.z];
  chainNotePressPlace(s, tapCell[0], tapCell[1], tapCell[2]);
  cells.set(tapCell[0] + "," + tapCell[1] + "," + tapCell[2], STONE);
  assert.deepEqual(tapCell, [50, 111, 0], "tap lands on the crown top");
  // Small nudge off the crown onto the ground beside the tree: the pick
  // jumps a full trunk height in one sample — the pen must lift instead of
  // chaining down to the soil.
  const offCam = fakeCam(eye, dirTo(eye, [56.5, 99.5, 4.5]));
  const offHit = marchHit(eyeObj, aimDir([56.5, 99.5, 4.5]));
  assert.ok(offHit, "exit pick resolves the ground");
  let guard = 8;
  while (guard-- > 0) {
    s.leftMoved = true;
    tickChain(s, 0.016, mkCtx(offCam, offHit));
    if (s.paintDone) break;
  }
  assert.equal(s.paintLast, null, "exit lifts the pen at the frontier");
  assert.equal(s.paintPlacedCells.size, 1, "exit paints nothing past the tap");
  for (let x = 40; x <= 60; x++) {
    for (let z = -5; z <= 5; z++) {
      if (x === 50 && z === 0) continue; // trunk column stands here
      assert.equal(get(x, 100, z), AIR, `ground stays intact at ${x},100,${z}`);
    }
  }
  for (let y = 100; y <= 106; y++) {
    assert.equal(get(50, y, 1), AIR, `no trunk-flank chain at 50,${y},1`);
  }
  // Aiming back onto the crown near the tip resumes the stroke.
  const backCam = fakeCam(eye, dirTo(eye, [51.5, 111.5, 0.5]));
  const backHit = marchHit(eyeObj, aimDir([51.5, 111.5, 0.5]));
  guard = 8;
  while (guard-- > 0) {
    s.leftMoved = true;
    tickChain(s, 0.016, mkCtx(backCam, backHit));
    if (s.paintDone && s.paintPlacedCells.size > 1) break;
  }
  assert.ok(s.paintPlacedCells.size > 1, "aiming back at the crown resumes");
  assert.ok(s.paintLast, "frontier stands back on the crown");
  console.log("PASS chain-gaps tree-top-exit");
}

// 20. Trunk descent toward the soil: a sparse trunk→soil jump (falling eye,
// steady aim) lifts the pen instead of carpeting lane + soil in one tick,
// and soil never seeds ahead of an unfinished trunk stroke — the lane
// completes gaplessly first, with no hole in the chain.
{
  cells.clear();
  for (let x = 40; x <= 60; x++) {
    for (let z = -5; z <= 5; z++) cells.set(x + ",99," + z, STONE);
  }
  for (let y = 100; y <= 106; y++) cells.set("50," + y + ",0", LOG);
  const eye0 = [50, 111, 20];
  const laneDir = dirTo(eye0, [50.5, 105.5, 0.5]);
  const s = createChainState();
  chainPressLeft(s, STONE);
  chainNotePressPlace(s, 50, 105, 1);
  cells.set("50,105,1", STONE);
  chainSavePaintRay(s, fakeCam(eye0, laneDir));
  // Phase A: the eye falls with a steady aim — one sparse sample jumps the
  // lane onto distant soil across a surface turn. The pen lifts instead of
  // carpeting lane + soil in a single tick: no instant junction, no burst.
  const gotA = sweepShot(s, [50, 104, 20], laneDir);
  assert.equal(gotA.length, 0, "soil jump paints nothing in one tick");
  assert.equal(s.paintLast, null, "surface turn lifts the pen");
  assert.deepEqual(s.chainTip, [50, 105, 1], "tip stays on the tap");
  for (let y = 100; y <= 104; y++) {
    assert.equal(get(50, y, 1), AIR, `lane below the tap stays dry at ${y}`);
  }
  for (let x = 48; x <= 56; x++) {
    for (let z = -2; z <= 6; z++) {
      if (x === 50 && (z === 0 || z === 1)) continue; // trunk column + dry lane
      assert.equal(get(x, 100, z), AIR, `distant soil stays dry at ${x},100,${z}`);
    }
  }
  // Phase B: still holding, a second sparse jump lands on near soil inside
  // the old re-seed radius. It must not seed ahead of the unfinished lane.
  // (tickChain advances the previous ray past resolved arcs — replayed here
  // so the second jump reads exactly what the live sweep would read.)
  chainSavePaintRay(s, fakeCam([50, 104, 20], laneDir));
  const gotB = sweepShot(s, [51, 104.7, 20], laneDir);
  assert.equal(gotB.length, 0, "soil never seeds ahead of the lane");
  assert.equal(get(51, 100, 1), AIR, "near soil stays dry");
  assert.deepEqual(s.chainTip, [50, 105, 1], "tip still on the tap");
  // Phase C: the lane resumes gaplessly right below the tip.
  chainSavePaintRay(s, fakeCam([51, 104.7, 20], laneDir));
  const eyeC = [51, 104.7, 20];
  const gotC = sweepShot(s, eyeC, dirTo(eyeC, [50.5, 104.5, 1.0]));
  assert.deepEqual(gotC, [[50, 104, 1]], "lane resumes adjacent below the tip");
  console.log("PASS chain-gaps trunk-descent");
}

// 21. Moon underside void edge: tracing out past the rim shell must end
// clean — an overshoot into the void holds the frontier (no backward reflow
// through stale own paint), and aiming back in resumes forward from the
// edge instead of dying behind it.
{
  cells.clear();
  const moon = bodySpecs(SEED)[0];
  generateBody(moon, SEED, (x, y, z, id) => cells.set(x + "," + y + "," + z, id), get);
  markBodyBuilt(SEED, moon.key);
  const z = moon.cz;
  const sb = (x) => domeSurfaceY(moon, x, z);
  assert.ok(sb(70) !== null && sb(100) === null, "lane runs out past the rim");
  const eye = [70, moon.bottom - 200, z];
  const s = createChainState();
  chainPressLeft(s, STONE);
  chainNotePressPlace(s, 70, sb(70), z);
  cells.set("70," + sb(70) + "," + z, STONE);
  chainSavePaintRay(s, fakeCam(eye, dirTo(eye, [70.5, sb(70) + 0.5, 0.5])));
  // Trace out toward the rim (stops below it).
  for (const [ax, ay] of [[80.5, 893.5], [88.5, 908.5], [93.5, 921.5]]) {
    sweepShot(s, eye, dirTo(eye, [ax, ay, 0.5]), true);
  }
  assert.ok(s.paintLast, "trace reaches the rim area");
  const edge = [...s.paintLast], edgeTip = [...s.chainTip], edgeCount = s.paintPlacedCells.size;
  // Overshoot into the void: the frontier and tip must hold (a stale ray
  // clipping older own paint must not drag the stroke backward), and nothing
  // paints past the edge.
  sweepShot(s, eye, dirTo(eye, [100.5, 925.5, 0.5]), true);
  sweepShot(s, eye, dirTo(eye, [105.5, 925.5, 0.5]), true);
  assert.deepEqual(s.paintLast, edge, "void overshoot holds the frontier");
  assert.deepEqual(s.chainTip, edgeTip, "void overshoot holds the tip");
  assert.equal(s.paintPlacedCells.size, edgeCount, "void overshoot paints nothing");
  // Aim back just inside the edge: the stroke resumes forward from the edge.
  const resumed = sweepShot(s, eye, dirTo(eye, [94.5, 923.5, 0.5]), true);
  assert.ok(resumed.length > 0, "re-aiming in resumes forward");
  assert.ok(s.paintLast[0] >= edge[0], "resume never steps behind the edge");
  console.log("PASS chain-gaps moon-void-edge");
}

// 22. Grazing skim jump: two near-identical aim rays touch down 20 cells
// apart on flat ground (grazing incidence resolves far downrange). The walk
// must not carpet the gap in one tick — the pen lifts even though the
// surface never turns, the pick never dives, and nothing crosses void.
{
  cells.clear();
  for (let x = 990; x <= 1330; x++) {
    for (let z = -5; z <= 5; z++) cells.set(x + ",99," + z, STONE);
  }
  const eye = [1000, 102, 2];
  const s = createChainState();
  chainPressLeft(s, STONE);
  chainNotePressPlace(s, 1048, 100, 0);
  cells.set("1048,100,0", STONE);
  chainSavePaintRay(s, fakeCam(eye, dirTo(eye, [1048.5, 100.5, 0.5])));
  const got = sweepShot(s, eye, dirTo(eye, [1082.5, 99.5, 2.5]));
  assert.equal(got.length, 0, "skim jump paints nothing in one tick");
  assert.equal(s.paintLast, null, "teleport jump lifts the pen");
  assert.deepEqual(s.chainTip, [1048, 100, 0], "tip stays on the tap");
  for (let x = 1049; x <= 1066; x++) {
    for (let z = 0; z <= 2; z++) assert.equal(get(x, 100, z), AIR, `gap stays dry at ${x},100,${z}`);
  }
  console.log("PASS chain-gaps skim-jump");
}
