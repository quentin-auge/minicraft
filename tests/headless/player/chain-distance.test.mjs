// Distance invariance for the unified sweep (three-free, node direct):
// the same sightline at 800 / 25k / 50k / 74k paints the identical trace
// (sampling counts arc cells, not angle), short near strokes finish in one
// tick (instant) while a 1000-cell rugged arc grows progressively with no
// holes, the underside paints on-skin at range, and dig clears the skin at
// 74k. Rules: void still stops the stroke; liquids follow the discrete-click
// rule (position of a punctual click, support required).
import assert from "node:assert/strict";
import { AIR, STONE } from "../../../src/core/blocks.js";
import { setDimension } from "../../../src/core/store.js";
import { bodySpecs, setPlanetSeed, rayBodyHit } from "../../../src/world/planets.js";
import { isBodyLakeCol, projectSurfaceTarget, domeSurfaceY } from "../../../src/world/moon.js";
import {
  createChainState, chainPressLeft, chainPressRight, chainAnchorPush, chainSavePaintRay,
  chainSaveDigRay, chainNotePressPlace, chainSuspendLeft, chainFinishing, chainFinishTick,
  paintSweep, digSweep, CHAIN_SPEC,
} from "../../../src/player/chain.js";

setDimension("over");
const SEED = 7;
setPlanetSeed(SEED);
const spec = bodySpecs(SEED)[1];
const R = spec.r, base = spec.top;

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
// Mini-DDA over the stub world (overworld terrain has no analytic body).
const marchHit = (eye, dir, maxT = 6000) => {
  let px = null;
  for (let t = 0; t <= maxT; t += 0.5) {
    const x = Math.floor(eye.x + dir.x * t);
    const y = Math.floor(eye.y + dir.y * t);
    const z = Math.floor(eye.z + dir.z * t);
    if (get(x, y, z) !== AIR) {
      if (px && get(px[0], px[1], px[2]) === AIR) return { x, y, z, id: STONE, face: [0, 1, 0], t };
      return { x, y, z, id: STONE, face: [0, 1, 0], t };
    }
    px = [x, y, z];
  }
  return null;
};
const mkCtx = (camera, current, pickFn) => ({
  camera,
  currentBlock: current,
  selectedId: () => STONE,
  pick: pickFn ?? (() => null),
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
const runTicks = (s, fn, guard = 60) => {
  let ticks = 0;
  while (guard-- > 0) {
    ticks++;
    s.walkBudget = CHAIN_SPEC.sweepWalkPerTick;
    s.walkSteps = 0;
    fn();
    if (s.paintDone && s.digDone) break;
  }
  return ticks;
};

// Longest lake-free run on the cap row, so the arc paints end to end.
function dryRun(cx, cz, half) {
  let best = null;
  let cur = null;
  for (let x = cx - half; x <= cx + half; x++) {
    if (!isBodyLakeCol(spec, SEED, x, cz)) {
      cur = cur ?? x;
      if (!best || x - cur > best[1] - best[0]) best = [cur, x];
    } else {
      cur = null;
    }
  }
  assert.ok(best && best[1] - best[0] >= 24, "dry run long enough");
  return best;
}

// 1. Nadir invariance: same dry row, eyes at 800 / 25k / 50k / 74k —
// identical painted sets, no dry holes, one tick (instant near and far).
{
  const ROW_Z = spec.cz;
  const [x0, x1] = dryRun(spec.cx, ROW_Z, 40);
  const traces = [];
  let ticksEach = [];
  for (const H of [800, 25000, 50000, 74000]) {
    cells.clear();
    const EYE = [spec.cx, base + H, ROW_Z + 1];
    const s = createChainState();
    chainPressLeft(s, STONE);
    chainNotePressPlace(s, x0, base + 1, ROW_Z);
    cells.set(x0 + "," + (base + 1) + "," + ROW_Z, STONE);
    const startCam = fakeCam(EYE, dirTo(EYE, [x0 + 0.5, base + 1.5, ROW_Z + 0.5]));
    const endCam = fakeCam(EYE, dirTo(EYE, [x1 + 0.5, base + 1.5, ROW_Z + 0.5]));
    chainSavePaintRay(s, startCam);
    const ticks = runTicks(s, () => paintSweep(s, STONE, mkCtx(endCam, { x: x1, y: base + 1, z: ROW_Z })));
    ticksEach.push(ticks);
    assert.equal(s.paintDone, true, `nadir H=${H} completes`);
    const painted = [];
    for (let x = x0; x <= x1; x++) {
      assert.equal(get(x, base + 1, ROW_Z), STONE, `nadir H=${H} covers dry ${x}`);
      painted.push(x);
    }
    traces.push(painted.join(","));
  }
  for (let i = 1; i < traces.length; i++) {
    assert.equal(traces[i], traces[0], `nadir trace identical at 800/${[800, 25000, 50000, 74000][i]}`);
  }
  for (const t of ticksEach) assert.equal(t, 1, "short stroke finishes in one tick");
  console.log("PASS chain-distance nadir-invariance");
}

// 2. Grazing-wall invariance: same wall arc at 800 and 74k — same cells,
// same span, contiguous ring trace, nothing off-disc.
{
  const z0 = spec.cz - 30, z1 = spec.cz + 30;
  const TX = spec.cx + 91, TY = base - 1;
  const traces = [];
  for (const D of [800, 74000]) {
    cells.clear();
    const EYE = [spec.cx + D, base, spec.cz + 1];
    const d0 = dirTo(EYE, [TX + 0.5, TY + 0.5, z0 + 0.5]);
    const bh = rayBodyHit({ x: EYE[0], y: EYE[1], z: EYE[2] }, { x: d0[0], y: d0[1], z: d0[2] });
    const p0 = bh ? projectSurfaceTarget(bh, SEED) : null;
    assert.ok(p0, `wall D=${D} start ray resolves`);
    const s = createChainState();
    chainPressLeft(s, STONE);
    chainNotePressPlace(s, p0.x, p0.y, p0.z);
    cells.set(p0.x + "," + p0.y + "," + p0.z, STONE);
    const startCam = fakeCam(EYE, d0);
    const endCam = fakeCam(EYE, dirTo(EYE, [TX + 0.5, TY + 0.5, z1 + 0.5]));
    chainSavePaintRay(s, startCam);
    runTicks(s, () => paintSweep(s, STONE, mkCtx(endCam, null)));
    assert.equal(s.paintDone, true, `wall D=${D} completes`);
    const painted = [...cells.keys()].sort();
    assert.ok(painted.length >= 30, `wall D=${D} paints a full trace (got ${painted.length})`);
    let minZ = Infinity, maxZ = -Infinity;
    for (const k of painted) {
      const [x, y, z] = k.split(",").map(Number);
      const rr = Math.hypot(x - spec.cx, z - spec.cz);
      assert.ok(rr <= R + 2, `wall D=${D} hugs the ring at ${x},${y},${z}`);
      minZ = Math.min(minZ, z);
      maxZ = Math.max(maxZ, z);
    }
    assert.ok(minZ <= z0 + 4 && maxZ >= z1 - 4, `wall D=${D} spans the arc`);
    for (const k of painted) {
      const [x, y, z] = k.split(",").map(Number);
      const linked = painted.some((o) => {
        const [a, b, c] = o.split(",").map(Number);
        return (a !== x || b !== y || c !== z) && Math.max(Math.abs(a - x), Math.abs(b - y), Math.abs(c - z)) <= 3;
      });
      assert.ok(linked || painted.length === 1, `wall D=${D} has no isolated dots at ${k}`);
    }
    traces.push(painted.join(";"));
  }
  assert.equal(traces[1], traces[0], "wall trace identical at 800/74000");
  console.log("PASS chain-distance wall-invariance");
}

// 3. Giant rugged arc: 1000 cells of sine relief (amplitude past the hug in
// one step) complete with no holes — sparse inter-sample chords must never
// strand the stroke, at any range.
{
  cells.clear();
  const Z = 0, X0 = 1000, X1 = 2000;
  const top = (x) => 100 + Math.round(6 * Math.sin((x - X0) * 0.05));
  for (let x = X0; x <= X1; x++) {
    for (let y = top(x) - 2; y <= top(x); y++) cells.set(x + "," + y + "," + Z, STONE);
  }
  const eye = [1500, 900, 1];
  const s = createChainState();
  chainPressLeft(s, STONE);
  chainNotePressPlace(s, X0, top(X0) + 1, Z);
  cells.set(X0 + "," + (top(X0) + 1) + "," + Z, STONE);
  const startCam = fakeCam(eye, dirTo(eye, [X0 + 0.5, top(X0) + 1.5, Z + 0.5]));
  const endCam = fakeCam(eye, dirTo(eye, [X1 + 0.5, top(X1) + 1.5, Z + 0.5]));
  chainSavePaintRay(s, startCam);
  const ctx = mkCtx(endCam, { x: X1, y: top(X1) + 1, z: Z }, (e, d) => marchHit(e, d));
  const ticks = runTicks(s, () => paintSweep(s, STONE, ctx), 120);
  assert.equal(s.paintDone, true, "giant rugged arc completes");
  assert.ok(ticks > 1, "giant arc grows progressively, not in one tick");
  for (let x = X0; x <= X1; x++) {
    assert.equal(get(x, top(x) + 1, Z), STONE, `giant rugged paint covers ${x}`);
  }
  console.log("PASS chain-distance giant-rugged");
}

// 4. Underside at range: eye below the planet paints a continuous
// skin-adjacent trace (every painted cell exactly on the dome skin — no
// floaters, no tunnelling; single-cell notches may or may not catch a
// sample, so coverage asserts skin-adjacency per column, not exact set).
{
  cells.clear();
  const far = bodySpecs(SEED).find((b) => b.key === "p301");
  const EYE = [far.cx, 948, far.cz + 1];
  const ROW_Z = far.cz;
  const x0 = far.cx - 40, x1 = far.cx + 40;
  for (let x = x0; x <= x1; x++) {
    assert.ok(domeSurfaceY(far, x, ROW_Z) !== null, `underside row covers ${x}`);
    assert.equal(isBodyLakeCol(far, SEED, x, ROW_Z), false, `underside row is lake-free at ${x}`);
  }
  const s = createChainState();
  chainPressLeft(s, STONE);
  const d0 = dirTo(EYE, [x0 + 0.5, domeSurfaceY(far, x0, ROW_Z) + 0.5, ROW_Z + 0.5]);
  const bh = rayBodyHit({ x: EYE[0], y: EYE[1], z: EYE[2] }, { x: d0[0], y: d0[1], z: d0[2] });
  const p0 = bh ? projectSurfaceTarget(bh, SEED) : null;
  assert.ok(p0, "underside start ray resolves");
  chainNotePressPlace(s, p0.x, p0.y, p0.z);
  cells.set(p0.x + "," + p0.y + "," + p0.z, STONE);
  const startCam = fakeCam(EYE, d0);
  const endCam = fakeCam(EYE, dirTo(EYE, [x1 + 0.5, domeSurfaceY(far, x1, ROW_Z) + 0.5, ROW_Z + 0.5]));
  chainSavePaintRay(s, startCam);
  runTicks(s, () => paintSweep(s, STONE, mkCtx(endCam, null)));
  assert.equal(s.paintDone, true, "underside sweep completes");
  const painted = [...cells.keys()].map((k) => k.split(",").map(Number));
  assert.ok(painted.length >= 40, `underside paints a full trace (got ${painted.length})`);
  for (const [x, y, z] of painted) {
    const skin = domeSurfaceY(far, x, z);
    assert.ok(skin !== null && y === skin, `underside paint exactly on-skin at ${x},${y},${z}`);
  }
  let minX = Infinity, maxX = -Infinity;
  for (const [x] of painted) { minX = Math.min(minX, x); maxX = Math.max(maxX, x); }
  assert.ok(minX <= x0 + 4 && maxX >= x1 - 4, `underside trace spans the row (${minX}..${maxX})`);
  for (const [x, y, z] of painted) {
    const linked = painted.some(([a, b, c]) =>
      (a !== x || b !== y || c !== z) && Math.max(Math.abs(a - x), Math.abs(b - y), Math.abs(c - z)) <= 3);
    assert.ok(linked || painted.length === 1, `underside trace has no isolated dots at ${x},${y},${z}`);
  }
  console.log("PASS chain-distance underside-range");
}

// 5. Dig at 74k: built cap row breaks skin end to end, never tunnelling.
{
  cells.clear();
  const ROW_Z = spec.cz - 8;
  for (let x = spec.cx - 40; x <= spec.cx + 40; x++) {
    if (!isBodyLakeCol(spec, SEED, x, ROW_Z)) cells.set(x + "," + base + "," + ROW_Z, STONE);
  }
  const EYE = [spec.cx, base + 74000, ROW_Z + 1];
  const pickCap = (eye, dir) => {
    if (dir.y >= 0) return null;
    const t = (base + 1 - eye.y) / dir.y;
    if (!isFinite(t) || t < 0) return null;
    const x = Math.floor(eye.x + dir.x * t), z = Math.floor(eye.z + dir.z * t);
    return { x, y: base, z, id: STONE, face: [0, 1, 0], t };
  };
  const mkDigCtx = (camera, current) => ({
    ...mkCtx(camera, current),
    pick: (e, d) => pickCap(e, d),
  });
  const s = createChainState();
  chainPressRight(s);
  cells.delete((spec.cx - 40) + "," + base + "," + ROW_Z);
  chainAnchorPush(s, spec.cx - 40, base, ROW_Z);
  s.digLast = [spec.cx - 40, base, ROW_Z];
  const startCam = fakeCam(EYE, dirTo(EYE, [spec.cx - 40 + 0.5, base + 0.5, ROW_Z + 0.5]));
  const endCam = fakeCam(EYE, dirTo(EYE, [spec.cx + 40 + 0.5, base + 0.5, ROW_Z + 0.5]));
  chainSaveDigRay(s, startCam);
  const live = pickCap({ x: EYE[0], y: EYE[1], z: EYE[2] },
    (() => { const d = dirTo(EYE, [spec.cx + 40 + 0.5, base + 0.5, ROW_Z + 0.5]); return { x: d[0], y: d[1], z: d[2] }; })());
  runTicks(s, () => digSweep(s, mkDigCtx(endCam, live)));
  assert.equal(s.digDone, true, "dig at 74k completes");
  for (let x = spec.cx - 40; x <= spec.cx + 40; x++) {
    if (isBodyLakeCol(spec, SEED, x, ROW_Z)) continue;
    assert.equal(get(x, base, ROW_Z), AIR, `dig at 74k breaks the skin at ${x}`);
  }
  console.log("PASS chain-distance dig-far");
}

// 6. Violent flick-off in one tick: tap mid-disc, live aim 100 cells past
// the limb at 74k — the stroke still runs to the actual edge (progressively
// across ticks, never stranding mid-surface), with no holes.
{
  cells.clear();
  const ROW_Z = spec.cz - 8, RIM = spec.cx + R;
  const X0 = spec.cx - 40, LIVE = RIM + 100;
  const EYE = [spec.cx, base + 74000, ROW_Z + 1];
  const s = createChainState();
  chainPressLeft(s, STONE);
  chainNotePressPlace(s, X0, base + 1, ROW_Z);
  cells.set(X0 + "," + (base + 1) + "," + ROW_Z, STONE);
  const startCam = fakeCam(EYE, dirTo(EYE, [X0 + 0.5, base + 1.5, ROW_Z + 0.5]));
  const endCam = fakeCam(EYE, dirTo(EYE, [LIVE + 0.5, base + 1.5, ROW_Z + 0.5]));
  chainSavePaintRay(s, startCam);
  const ctx = mkCtx(endCam, null);
  s.walkBudget = CHAIN_SPEC.sweepWalkPerTick;
  s.walkSteps = 0;
  paintSweep(s, STONE, ctx);
  assert.ok(s.paintLast[0] > X0 + 40, "violent flick covers ground in the first tick");
  runTicks(s, () => paintSweep(s, STONE, ctx));
  assert.equal(s.paintDone, true, "violent flick completes to the limb");
  let maxX = -Infinity;
  for (let x = X0; x <= LIVE; x++) {
    if (get(x, base + 1, ROW_Z) === STONE) maxX = x;
  }
  assert.ok(maxX >= RIM - 4, `violent flick reaches the limb (max ${maxX}, rim ${RIM})`);
  for (let x = X0; x <= maxX; x++) {
    assert.equal(get(x, base + 1, ROW_Z), STONE, `violent flick leaves no holes at ${x}`);
  }
  console.log("PASS chain-distance violent-flickoff");
}

// 7. Violent flick dig: built skin breaks to the limb in one violent tick
// sequence at 74k, never tunnelling.
{
  cells.clear();
  const ROW_Z = spec.cz - 8, RIM = spec.cx + R;
  for (let x = spec.cx - 40; x <= spec.cx + 40; x++) {
    cells.set(x + "," + base + "," + ROW_Z, STONE);
  }
  const EYE = [spec.cx, base + 74000, ROW_Z + 1];
  const pickCap = (eye, dir) => {
    if (dir.y >= 0) return null;
    const t = (base + 1 - eye.y) / dir.y;
    if (!isFinite(t) || t < 0) return null;
    const x = Math.floor(eye.x + dir.x * t), z = Math.floor(eye.z + dir.z * t);
    return { x, y: base, z, id: STONE, face: [0, 1, 0], t };
  };
  const mkDigCtx = (camera, current) => ({
    ...mkCtx(camera, current),
    pick: (e, d) => pickCap(e, d),
  });
  const s = createChainState();
  chainPressRight(s);
  const X0 = spec.cx - 40, LIVE = RIM + 100;
  cells.delete(X0 + "," + base + "," + ROW_Z);
  chainAnchorPush(s, X0, base, ROW_Z);
  s.digLast = [X0, base, ROW_Z];
  const startCam = fakeCam(EYE, dirTo(EYE, [X0 + 0.5, base + 0.5, ROW_Z + 0.5]));
  const endCam = fakeCam(EYE, dirTo(EYE, [LIVE + 0.5, base + 0.5, ROW_Z + 0.5]));
  chainSaveDigRay(s, startCam);
  const live = pickCap({ x: EYE[0], y: EYE[1], z: EYE[2] },
    (() => { const d = dirTo(EYE, [LIVE + 0.5, base + 0.5, ROW_Z + 0.5]); return { x: d[0], y: d[1], z: d[2] }; })());
  runTicks(s, () => digSweep(s, mkDigCtx(endCam, live)));
  assert.equal(s.digDone, true, "violent dig completes to the limb");
  let maxAir = -Infinity;
  for (let x = X0; x <= RIM; x++) {
    if (get(x, base, ROW_Z) === AIR) maxAir = x;
  }
  assert.ok(maxAir >= RIM - 4, `violent dig breaks to the limb (max ${maxAir}, rim ${RIM})`);
  console.log("PASS chain-distance violent-dig");
}

// 8. No overpaint: a violent flick that stays on the surface stops at the
// live aim instead of running to the limb.
{
  cells.clear();
  const ROW_Z = spec.cz - 8;
  const X0 = spec.cx - 90, LIVE = spec.cx + 60;
  const EYE = [spec.cx, base + 74000, ROW_Z + 1];
  const s = createChainState();
  chainPressLeft(s, STONE);
  chainNotePressPlace(s, X0, base + 1, ROW_Z);
  cells.set(X0 + "," + (base + 1) + "," + ROW_Z, STONE);
  const startCam = fakeCam(EYE, dirTo(EYE, [X0 + 0.5, base + 1.5, ROW_Z + 0.5]));
  const endCam = fakeCam(EYE, dirTo(EYE, [LIVE + 0.5, base + 1.5, ROW_Z + 0.5]));
  chainSavePaintRay(s, startCam);
  const ctx = mkCtx(endCam, { x: LIVE, y: base + 1, z: ROW_Z });
  runTicks(s, () => paintSweep(s, STONE, ctx));
  assert.equal(s.paintDone, true, "on-surface flick completes");
  let maxX = -Infinity;
  for (let x = X0; x <= spec.cx + R; x++) {
    if (get(x, base + 1, ROW_Z) === STONE) maxX = x;
  }
  assert.ok(maxX >= LIVE - 2, `on-surface flick reaches the aim (max ${maxX}, live ${LIVE})`);
  assert.ok(maxX <= LIVE + 2, `on-surface flick never overpaints past the aim (max ${maxX}, live ${LIVE})`);
  console.log("PASS chain-distance violent-no-overpaint");
}

// 9. Violent flick over a lake in one tick: no lake veto — the analytic cap
// gives procedural support across the whole row, so the stroke paints the
// span end to end with no holes.
{
  cells.clear();
  const ROW_Z = spec.cz;
  let lakeX = null;
  for (let x = spec.cx - 40; x <= spec.cx + 40; x++) {
    if (isBodyLakeCol(spec, SEED, x, ROW_Z)) { lakeX = x; break; }
  }
  assert.ok(lakeX !== null, "lake inside the arc");
  const X0 = lakeX - 40, LIVE = lakeX + 6;
  const EYE = [spec.cx, base + 30000, ROW_Z + 1];
  const s = createChainState();
  chainPressLeft(s, STONE);
  chainNotePressPlace(s, X0, base + 1, ROW_Z);
  cells.set(X0 + "," + (base + 1) + "," + ROW_Z, STONE);
  const startCam = fakeCam(EYE, dirTo(EYE, [X0 + 0.5, base + 1.5, ROW_Z + 0.5]));
  const endCam = fakeCam(EYE, dirTo(EYE, [LIVE + 0.5, base + 1.5, ROW_Z + 0.5]));
  chainSavePaintRay(s, startCam);
  const ctx = mkCtx(endCam, { x: LIVE, y: base + 1, z: ROW_Z });
  s.walkBudget = CHAIN_SPEC.sweepWalkPerTick;
  s.walkSteps = 0;
  paintSweep(s, STONE, ctx);
  assert.equal(s.paintDone, true, "violent lake flick settles in one tick");
  for (let x = X0; x <= LIVE; x++) {
    assert.equal(get(x, base + 1, ROW_Z), STONE, `violent lake flick paints the span at ${x}`);
  }
  console.log("PASS chain-distance violent-lake-span");
}

// 10. Release mid violent flick: suspending arms the unfinished arc and the
// bounded finish ticks drain it to the limb with no hitch.
{
  cells.clear();
  const ROW_Z = spec.cz - 8, RIM = spec.cx + R;
  const X0 = spec.cx - 40, LIVE = RIM + 100;
  const EYE = [spec.cx, base + 74000, ROW_Z + 1];
  const s = createChainState();
  chainPressLeft(s, STONE);
  chainNotePressPlace(s, X0, base + 1, ROW_Z);
  cells.set(X0 + "," + (base + 1) + "," + ROW_Z, STONE);
  const startCam = fakeCam(EYE, dirTo(EYE, [X0 + 0.5, base + 1.5, ROW_Z + 0.5]));
  const endCam = fakeCam(EYE, dirTo(EYE, [LIVE + 0.5, base + 1.5, ROW_Z + 0.5]));
  chainSavePaintRay(s, startCam);
  const ctx = mkCtx(endCam, null);
  s.walkBudget = CHAIN_SPEC.sweepWalkPerTick;
  s.walkSteps = 0;
  paintSweep(s, STONE, ctx);
  assert.equal(s.paintDone, false, "violent arc starves the first tick");
  chainSuspendLeft(s, ctx);
  assert.equal(chainFinishing(s), true, "release arms the finish");
  let guard = 60, res = null;
  while (guard-- > 0) {
    res = chainFinishTick(s, ctx);
    if (res.done) break;
  }
  assert.equal(res && res.done, true, "finish ticks complete the violent arc");
  let maxX = -Infinity;
  for (let x = X0; x <= LIVE; x++) {
    if (get(x, base + 1, ROW_Z) === STONE) maxX = x;
  }
  assert.ok(maxX >= RIM - 4, `released flick still reaches the limb (max ${maxX}, rim ${RIM})`);
  for (let x = X0; x <= maxX; x++) {
    assert.equal(get(x, base + 1, ROW_Z), STONE, `released flick leaves no holes at ${x}`);
  }
  console.log("PASS chain-distance violent-release");
}
