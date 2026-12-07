// Continuous far sweep: the aim advances EVERY tick (like a real
// mouse at 0.0022 rad/px) instead of one violent flick followed by stationary
// drain ticks. The same cap row must paint as ONE 18-connected chain at
// 800 / 20k / 30k / 40k, slow (1 px/tick) and fast (3 px/tick), unbuilt body
// (analytic path — the far case in game). Run with:
//   node --import ./tests/headless/three-register.mjs <this file>
import assert from "node:assert/strict";
import { AIR, STONE } from "../../../src/core/blocks.js";
import { setDimension, resetWorld, getBlock as realGet, setBlock as realSet, outOfWorld } from "../../../src/core/store.js";
import { bodySpecs, setPlanetSeed, markBodyBuilt } from "../../../src/world/planets.js";
import { isBodyLakeCol, generateBody } from "../../../src/world/moon.js";
import { updateTarget, placeAtSelection, pickBlock, pickCelestialBody, tryPlace, breakBlockAt } from "../../../src/player/edit.js";
import {
  createChainState, chainPressLeft, chainPressRight, chainSavePaintRay, chainSaveDigRay,
  chainNotePressPlace, chainNoteMouseMove, chainAnchorPush, tickChain,
} from "../../../src/player/chain.js";

setDimension("over");
const SEED = 7;
setPlanetSeed(SEED);
const spec = bodySpecs(SEED)[1];
const base = spec.top;

const cells = new Map();
const get = (x, y, z) => cells.get(x + "," + y + "," + z) ?? AIR;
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
function mkCtx(camera, current) {
  return {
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
    breakAt: () => [],
    getBlock: get,
    isOob: () => false,
    pos: { x: 0, y: 0, z: 0 },
    yaw: 0,
  };
}

// Lake-free cap row near the disc centre.
let ROW_Z = null;
for (let dz = -8; dz > -40 && ROW_Z === null; dz--) {
  let ok = true;
  for (let x = spec.cx - 40; x <= spec.cx + 40; x++) {
    if (isBodyLakeCol(spec, SEED, x, spec.cz + dz)) { ok = false; break; }
  }
  if (ok) ROW_Z = spec.cz + dz;
}
assert.ok(ROW_Z !== null, "a dry cap row exists");
const X0 = spec.cx - 40, X1 = spec.cx + 40;
const PX_RAD = 0.0022; // main.js mouse sensitivity

function components(painted) {
  const set = new Set(painted.map(([x, y, z]) => x + "," + y + "," + z));
  let comps = 0;
  const seen = new Set();
  for (const k of set) {
    if (seen.has(k)) continue;
    comps++;
    const q = [k]; seen.add(k);
    while (q.length) {
      const [x, y, z] = q.pop().split(",").map(Number);
      for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) for (let dz = -1; dz <= 1; dz++) {
        const m = Math.max(Math.abs(dx), Math.abs(dy), Math.abs(dz)), sc = Math.abs(dx) + Math.abs(dy) + Math.abs(dz);
        if (m > 1 || sc < 1 || sc > 2) continue;
        const nk = (x + dx) + "," + (y + dy) + "," + (z + dz);
        if (set.has(nk) && !seen.has(nk)) { seen.add(nk); q.push(nk); }
      }
    }
  }
  return comps;
}

function runContinuous(H, pxPerTick, label) {
  cells.clear();
  const EYE = [spec.cx, base + H, ROW_Z + 1];
  const { camera, aimAt } = makeCam(...EYE);
  const s = createChainState();
  chainPressLeft(s, STONE);
  aimAt(X0 + 0.5, base + 1.5, ROW_Z + 0.5);
  chainSavePaintRay(s, camera);
  chainNotePressPlace(s, X0, base + 1, ROW_Z);
  cells.set(X0 + "," + (base + 1) + "," + ROW_Z, STONE);
  // Aim advances pxPerTick pixels EVERY tick until it passes X1, then the
  // mouse stops and the stroke drains with a stationary aim.
  let aimX = X0 + 0.5;
  let ticks = 0;
  while (ticks++ < 400) {
    aimAt(aimX, base + 1.5, ROW_Z + 0.5);
    const cb = { x: Math.floor(aimX), y: base + 1, z: ROW_Z };
    s.leftMoved = true;
    s.leftEverMoved = true;
    tickChain(s, 0.016, mkCtx(camera, cb));
    if (aimX < X1 + 0.5) aimX = Math.min(aimX + PX_RAD * pxPerTick * H, X1 + 0.5);
    else if (s.paintDone) break;
  }
  const painted = [...cells.keys()].map((k) => k.split(",").map(Number)).sort((a, b) => a[0] - b[0]);
  const holes = [];
  for (let x = X0; x <= X1; x++) if (get(x, base + 1, ROW_Z) !== STONE) holes.push(x);
  const offRow = painted.filter(([x, y, z]) => y !== base + 1 || z !== ROW_Z);
  const comps = components(painted);
  console.log(`${label} H=${H} px=${pxPerTick}: ticks=${ticks} painted=${painted.length} holes=${holes.length}${holes.length ? " [" + holes.slice(0, 8).join(",") + "…]" : ""} offRow=${offRow.length} components=${comps} paintDone=${s.paintDone} paintLast=${s.paintLast}`);
  assert.equal(s.paintDone, true, `${label} H=${H} completes`);
  assert.deepEqual(holes, [], `${label} H=${H} covers the whole row`);
  assert.deepEqual(offRow, [], `${label} H=${H} stays on the row`);
  assert.equal(comps, 1, `${label} H=${H} is ONE chain (got ${comps})`);
}

for (const H of [800, 20000, 30000, 40000]) runContinuous(H, 1, "slow");
console.log("PASS chain-continuous slow");
for (const H of [800, 20000, 30000, 40000]) runContinuous(H, 3, "fast");
console.log("PASS chain-continuous fast");

// 3. Real mouse gates at 30k: crossing the whole row is ~2 px of mouse travel
// (80 cells / (30000*0.0022)), far under the 15 px stillness tolerance. Hold
// the button, creep 1 px/tick across the disc, then hold still 1.2 s: the
// stroke must paint the row — never latch bridge stairs (a feet-local mode)
// and never stall waiting for 15 px that span 1000 cells at this range.
{
  cells.clear();
  const H = 30000;
  const EYE = [spec.cx, base + H, ROW_Z + 1];
  const { camera, aimAt } = makeCam(...EYE);
  const s = createChainState();
  chainPressLeft(s, STONE);
  aimAt(X0 + 0.5, base + 1.5, ROW_Z + 0.5);
  chainSavePaintRay(s, camera);
  chainNotePressPlace(s, X0, base + 1, ROW_Z);
  cells.set(X0 + "," + (base + 1) + "," + ROW_Z, STONE);
  let aimX = X0 + 0.5;
  const step = PX_RAD * H; // cells per pixel at 30k
  let ticks = 0;
  while (ticks++ < 200) {
    aimAt(aimX, base + 1.5, ROW_Z + 0.5);
    chainNoteMouseMove(s, aimX <= X1 ? 1 : 0, 0, H * PX_RAD); // main.js passes aim-distance-scaled cells/px
    tickChain(s, 0.016, mkCtx(camera, { x: Math.floor(aimX), y: base + 1, z: ROW_Z }));
    if (aimX <= X1 + 0.5) aimX = Math.min(aimX + step, X1 + 0.5);
    if (ticks > 120 && s.paintDone) break; // >1.2 s of hold after crossing
  }
  const painted = [...cells.keys()].map((k) => k.split(",").map(Number));
  const holes = [];
  for (let x = X0; x <= X1; x++) if (get(x, base + 1, ROW_Z) !== STONE) holes.push(x);
  console.log(`mouse-gate 30k: ticks=${ticks} painted=${painted.length} holes=${holes.length} leftStairs=${s.leftStairs} leftEverMoved=${s.leftEverMoved} components=${components(painted)}`);
  assert.equal(s.leftStairs, false, "far creep must not latch bridge stairs");
  assert.deepEqual(holes, [], "far creep paints the row");
  assert.equal(components(painted), 1, "far creep is one chain");
  console.log("PASS chain-continuous mouse-gate");
}

// 4. Continuous reversal at 30k: sweep right across the row, then back left
// over the laid line, then right again — one chain throughout, no branches.
{
  cells.clear();
  const H = 30000;
  const EYE = [spec.cx, base + H, ROW_Z + 1];
  const { camera, aimAt } = makeCam(...EYE);
  const s = createChainState();
  chainPressLeft(s, STONE);
  aimAt(X0 + 0.5, base + 1.5, ROW_Z + 0.5);
  chainSavePaintRay(s, camera);
  chainNotePressPlace(s, X0, base + 1, ROW_Z);
  cells.set(X0 + "," + (base + 1) + "," + ROW_Z, STONE);
  const step = PX_RAD * H;
  let aimPos = X0 + 0.5;
  const drive = (targetX) => {
    let guard = 200;
    while (guard-- > 0) {
      if (Math.abs(aimPos - targetX) < 0.6 && s.paintDone) break;
      const nxt = aimPos + Math.sign(targetX - aimPos) * Math.min(step, Math.abs(targetX - aimPos));
      aimPos = nxt;
      aimAt(nxt, base + 1.5, ROW_Z + 0.5);
      s.leftMoved = true; s.leftEverMoved = true;
      tickChain(s, 0.016, mkCtx(camera, { x: Math.floor(nxt), y: base + 1, z: ROW_Z }));
    }
  };
  drive(X1 + 0.5);
  drive(X0 + 0.5);
  drive(X1 + 0.5);
  const painted = [...cells.keys()].map((k) => k.split(",").map(Number));
  const holes = [];
  for (let x = X0; x <= X1; x++) if (get(x, base + 1, ROW_Z) !== STONE) holes.push(x);
  const offRow = painted.filter(([x, y, z]) => y !== base + 1 || z !== ROW_Z);
  console.log(`reversal 30k: painted=${painted.length} holes=${holes.length} offRow=${offRow.length} components=${components(painted)}`);
  assert.deepEqual(holes, [], "reversal keeps the row covered");
  assert.deepEqual(offRow, [], "reversal paints nothing off the row");
  assert.equal(components(painted), 1, "reversal stays one chain");
  console.log("PASS chain-continuous reversal");
}

// 5. Continuous dig at 30k (analytic path): creep 1 px/tick across the skin
// row — every cell breaks, the stroke never stalls on the scaled gate.
{
  cells.clear();
  const H = 30000;
  const EYE = [spec.cx, base + H, ROW_Z + 1];
  for (let x = X0; x <= X1; x++) cells.set(x + "," + base + "," + ROW_Z, STONE);
  const { camera, aimAt } = makeCam(...EYE);
  const s = createChainState();
  chainPressRight(s);
  cells.delete(X0 + "," + base + "," + ROW_Z);
  chainAnchorPush(s, X0, base, ROW_Z);
  s.digLast = [X0, base, ROW_Z];
  aimAt(X0 + 0.5, base + 0.5, ROW_Z + 0.5);
  chainSaveDigRay(s, camera);
  let aimX = X0 + 0.5;
  const step = PX_RAD * H;
  let ticks = 0;
  while (ticks++ < 300) {
    aimAt(aimX, base + 0.5, ROW_Z + 0.5);
    chainNoteMouseMove(s, aimX <= X1 ? 1 : 0, 0, H * PX_RAD);
    const ctx = {
      ...mkCtx(camera, { x: Math.floor(aimX), y: base, z: ROW_Z }),
      breakAt: (x, y, z) => {
        if (get(x, y, z) === AIR) return [];
        cells.delete(x + "," + y + "," + z);
        return [[x, y, z]];
      },
    };
    tickChain(s, 0.016, ctx);
    if (aimX < X1 + 0.5) aimX = Math.min(aimX + step, X1 + 0.5);
    else if (ticks > 20 && s.digDone) break; // past the repeater's first step
  }
  const left = [];
  for (let x = X0; x <= X1; x++) if (get(x, base, ROW_Z) !== AIR) left.push(x);
  console.log(`dig-continuous 30k: ticks=${ticks} left=${left.length} digDone=${s.digDone}`);
  assert.equal(s.digDone, true, "continuous dig completes");
  assert.deepEqual(left, [], "continuous dig breaks the whole row");
  console.log("PASS chain-continuous dig");
}

// 6. Built body continuous sweep at 20k through the REAL voxel pick/place
// paths (own-paint voxel hits fire here — the analytic path never sees them):
// creep across, then reverse back over the line. One chain, no branches.
{
  resetWorld("over");
  setPlanetSeed(SEED);
  const bspec = bodySpecs(SEED)[1];
  generateBody(bspec, SEED, realSet, realGet);
  markBodyBuilt(SEED, bspec.key);
  const H = 20000;
  const EYE = [bspec.cx, base + H, ROW_Z + 1];
  const { camera, aimAt } = makeCam(...EYE);
  const mkRealCtx = (current) => ({
    camera,
    currentBlock: current,
    selectedId: () => STONE,
    pick: (eye, dir, skip) => pickBlock(eye, dir, skip) ?? pickCelestialBody(eye, dir),
    pickVoxel: (eye, dir, skip) => pickBlock(eye, dir, skip, Infinity, 384),
    place: (id, x, y, z) => tryPlace(id, x, y, z, { batch: true }) || [],
    breakAt: (x, y, z) => breakBlockAt(x, y, z, { batch: true }),
    getBlock: (x, y, z) => realGet(x, y, z),
    isOob: (x, y, z) => outOfWorld(x, y, z),
    pos: { x: 0, y: 0, z: 0 },
    yaw: 0,
  });
  const s = createChainState();
  chainPressLeft(s, STONE);
  aimAt(X0 + 0.5, base + 1.5, ROW_Z + 0.5);
  chainSavePaintRay(s, camera);
  let hit = updateTarget(camera, STONE);
  assert.ok(hit, "built tap pick resolves");
  const changed = placeAtSelection(STONE, camera.position.y);
  assert.ok(changed && changed.length, "built tap places");
  chainNotePressPlace(s, changed[0][0], changed[0][1], changed[0][2]);
  const step = PX_RAD * H;
  let aimX = X0 + 0.5;
  const driveTo = (targetX) => {
    let guard = 300;
    while (guard-- > 0) {
      aimAt(aimX, base + 1.5, ROW_Z + 0.5);
      chainNoteMouseMove(s, 1, 0, H * PX_RAD);
      s.leftMoved = true; s.leftEverMoved = true;
      hit = updateTarget(camera, STONE);
      tickChain(s, 0.016, mkRealCtx(hit));
      if (Math.abs(aimX - targetX) < 0.6 && s.paintDone) break;
      aimX += Math.sign(targetX - aimX) * Math.min(step, Math.abs(targetX - aimX));
    }
  };
  driveTo(X1 + 0.5);
  driveTo(X0 + 0.5);
  driveTo(X1 + 0.5);
  const painted = [];
  for (let x = X0 - 2; x <= X1 + 2; x++) {
    for (let y = base - 1; y <= base + 2; y++) {
      for (let z = ROW_Z - 2; z <= ROW_Z + 2; z++) {
        if (realGet(x, y, z) === STONE) painted.push([x, y, z]);
      }
    }
  }
  const holes = [];
  for (let x = X0; x <= X1; x++) if (realGet(x, base + 1, ROW_Z) !== STONE) holes.push(x);
  const offRow = painted.filter(([x, y, z]) => y !== base + 1 || z !== ROW_Z);
  console.log(`built-continuous 20k: painted=${painted.length} holes=${holes.length} offRow=${offRow.length} components=${components(painted)} paintDone=${s.paintDone}`);
  assert.equal(s.paintDone, true, "built continuous sweep completes");
  assert.deepEqual(holes, [], "built continuous covers the row");
  assert.equal(components(painted), 1, "built continuous is one chain");
  console.log("PASS chain-continuous built");
}
