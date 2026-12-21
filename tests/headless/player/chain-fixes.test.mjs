// Sweep hold hardening: bounded anchors, no-stack ground chains, and
// continuous built-underside traces. Run with:
//   node --import ./tests/headless/three-register.mjs <this file>
import assert from "node:assert/strict";
import { AIR, STONE } from "../../../src/core/blocks.js";
import { setDimension, resetWorld, getBlock, setBlock } from "../../../src/core/store.js";
import { bodySpecs, setPlanetSeed, resetPlanets, markBodyBuilt } from "../../../src/world/planets.js";
import { generateBody, isBodyLakeCol, domeSurfaceY } from "../../../src/world/moon.js";
import {
  updateTarget, placeAtSelection, pickBlock, pickCelestialBody, tryPlace, breakBlockAt,
} from "../../../src/player/edit.js";
import { outOfWorld } from "../../../src/core/store.js";
import {
  createChainState, chainPressLeft, chainPressRight, chainSavePaintRay, chainSaveDigRay,
  chainAnchorPush, chainNotePressPlace,
  tickChain, paintSweep, digSweep, CHAIN_SPEC,
} from "../../../src/player/chain.js";

setDimension("over");
const SEED = 7;
function freshWorld() {
  resetWorld("over");
  resetPlanets();
  setPlanetSeed(SEED);
}
const norm = (v) => {
  const l = Math.hypot(v[0], v[1], v[2]);
  return [v[0] / l, v[1] / l, v[2] / l];
};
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
function mkCtx(camera, hit) {
  return {
    camera,
    currentBlock: hit,
    selectedId: () => STONE,
    pick: (eye, dir, skip) => pickBlock(eye, dir, skip) ?? pickCelestialBody(eye, dir),
    pickVoxel: (eye, dir, skip) => pickBlock(eye, dir, skip, Infinity, 384),
    place: (id, x, y, z) => tryPlace(id, x, y, z, { batch: true }) || [],
    breakAt: (x, y, z) => breakBlockAt(x, y, z, { batch: true }),
    getBlock: (x, y, z) => getBlock(x, y, z),
    isOob: (x, y, z) => outOfWorld(x, y, z),
    pos: { x: 0, y: 0, z: 0 },
    yaw: 0,
  };
}

// 1. Anchor history stays bounded on a long expanding hold: 600 ticks of
// fresh ground never grow any bucket past anchorCap, and every tick
// completes inside its budgets.
{
  freshWorld();
  const spec = bodySpecs(SEED)[1];
  const base = spec.top;
  generateBody(spec, SEED, setBlock, getBlock);
  markBodyBuilt(SEED, spec.key);
  let sx = spec.cx, sz = spec.cz - 8;
  while (isBodyLakeCol(spec, SEED, sx, sz)) sx++;
  const eye = [spec.cx, base + 20000, sz + 1];
  const { camera, aimAt } = makeCam(...eye);
  const s = createChainState();
  chainPressLeft(s, STONE);
  aimAt(sx + 0.5, base + 1.5, sz + 0.5);
  chainSavePaintRay(s, camera);
  let hit = updateTarget(camera, STONE);
  const changed = placeAtSelection(STONE, camera.position.y);
  assert.ok(changed && changed.length, "tap places to seed the hold");
  chainNotePressPlace(s, changed[0][0], changed[0][1], changed[0][2]);
  for (let t = 0; t < 600; t++) {
    const a = t * 0.35, r = 2 + t * 0.12;
    const tx = sx + Math.round(Math.cos(a) * r), tz = sz + Math.round(Math.sin(a) * r * 0.6);
    aimAt(tx + 0.5, base + 1.5, tz + 0.5);
    hit = updateTarget(camera, STONE);
    s.leftMoved = true;
    tickChain(s, 0.016, mkCtx(camera, hit));
    assert.equal(s.paintDone, true, `tick ${t} completes inside its budgets`);
  }
  let worst = 0;
  for (const b of s.anchors.buckets.values()) worst = Math.max(worst, b.length);
  assert.ok(worst <= CHAIN_SPEC.anchorCap, `every bucket bounded (worst ${worst})`);
  assert.ok(s.paintPlacedCells.size > 1000, `long hold paints fresh ground (${s.paintPlacedCells.size})`);
  console.log("PASS chain-fixes anchor-cap");
}

// 2. No-stack ground chains: tap, sweep forth, sweep back over the same
// cells, then hover jitter — level 1 fills end to end, nothing ever lands
// on level 2. A 1-high terrain step still climbs (support is real rock,
// not own paint), with nothing above the step.
{
  freshWorld();
  const spec = bodySpecs(SEED)[1];
  const base = spec.top;
  generateBody(spec, SEED, setBlock, getBlock);
  markBodyBuilt(SEED, spec.key);
  const z = spec.cz - 8;
  for (let x = spec.cx - 96; x <= spec.cx + 96; x++) {
    assert.equal(isBodyLakeCol(spec, SEED, x, z), false, `dry row at ${x}`);
  }
  const x0 = spec.cx - 40, x1 = spec.cx - 10;
  const eye = [spec.cx, base + 20000, z + 1];
  const { camera, aimAt } = makeCam(...eye);
  const s = createChainState();
  chainPressLeft(s, STONE);
  aimAt(x0 + 0.5, base + 1.5, z + 0.5);
  chainSavePaintRay(s, camera);
  let hit = updateTarget(camera, STONE);
  const changed = placeAtSelection(STONE, camera.position.y);
  assert.ok(changed && changed.length, "tap places to seed the hold");
  chainNotePressPlace(s, changed[0][0], changed[0][1], changed[0][2]);
  const sweepTo = (xe) => {
    aimAt(xe + 0.5, base + 1.5, z + 0.5);
    s.leftMoved = true;
    s.leftEverMoved = true;
    let guard = 40;
    while (guard-- > 0) {
      hit = updateTarget(camera, STONE);
      s.leftMoved = true;
      tickChain(s, 0.016, mkCtx(camera, hit));
      if (s.paintDone) break;
    }
    assert.equal(s.paintDone, true, "sweep completes");
  };
  sweepTo(x1);
  sweepTo(x0);
  for (let t = 0; t < 60; t++) {
    aimAt((x0 + 5 + (t % 2 === 0 ? 1 : -1)) + 0.5, base + 1.5, z + 0.5);
    hit = updateTarget(camera, STONE);
    s.leftMoved = true;
    tickChain(s, 0.016, mkCtx(camera, hit));
  }
  for (let x = x0; x <= x1; x++) {
    assert.equal(getBlock(x, base + 1, z), STONE, `level 1 fills at ${x}`);
  }
  for (let x = x0 - 4; x <= x1 + 4; x++) {
    assert.notEqual(getBlock(x, base + 2, z), STONE, `no stacking above own paint at ${x}`);
  }
  console.log("PASS chain-fixes no-stack");
}

// 2b. Terrain steps still climb: a 1-high rock step takes paint on top,
// with nothing above the step.
{
  freshWorld();
  const spec = bodySpecs(SEED)[1];
  const base = spec.top;
  generateBody(spec, SEED, setBlock, getBlock);
  markBodyBuilt(SEED, spec.key);
  const z = spec.cz - 8;
  const x0 = spec.cx + 10, x1 = spec.cx + 40;
  for (let x = x0; x <= x1 + 4; x++) setBlock(x, base + 1, z, spec.rock);
  const eye = [spec.cx, base + 20000, z + 1];
  const { camera, aimAt } = makeCam(...eye);
  const s = createChainState();
  chainPressLeft(s, STONE);
  aimAt((x0 - 6) + 0.5, base + 1.5, z + 0.5);
  chainSavePaintRay(s, camera);
  const hit0 = updateTarget(camera, STONE);
  const changed = placeAtSelection(STONE, camera.position.y);
  assert.ok(changed && changed.length, "tap places to seed the hold");
  chainNotePressPlace(s, changed[0][0], changed[0][1], changed[0][2]);
  aimAt((x1 + 2) + 0.5, base + 1.5, z + 0.5);
  s.leftMoved = true;
  s.leftEverMoved = true;
  let guard = 60;
  let hit = hit0;
  while (guard-- > 0) {
    hit = updateTarget(camera, STONE);
    s.leftMoved = true;
    tickChain(s, 0.016, mkCtx(camera, hit));
    if (s.paintDone) break;
  }
  assert.equal(s.paintDone, true, "step sweep completes");
  for (let x = x0; x <= x1 + 2; x++) {
    assert.equal(getBlock(x, base + 2, z), STONE, `step top paints at ${x}`);
    assert.notEqual(getBlock(x, base + 3, z), STONE, `nothing above the step at ${x}`);
  }
  console.log("PASS chain-fixes step-climb");
}

// 3. Built underside continuity: a full dry row under the dome paints end
// to end at shell-bottom minus one, single thickness, no holes.
{
  freshWorld();
  const spec = bodySpecs(SEED)[1];
  generateBody(spec, SEED, setBlock, getBlock);
  markBodyBuilt(SEED, spec.key);
  const z = spec.cz;
  const x0 = spec.cx - 30, x1 = spec.cx + 30;
  const shell = new Map();
  for (let x = x0; x <= x1; x++) {
    assert.equal(isBodyLakeCol(spec, SEED, x, z), false, `dry row at ${x}`);
    shell.set(x, domeSurfaceY(spec, x, z));
  }
  const eye = [spec.cx, spec.bottom - 20000, z];
  const { camera, aimAt } = makeCam(...eye);
  const s = createChainState();
  chainPressLeft(s, STONE);
  aimAt(x0 + 0.5, shell.get(x0) - 0.5, z + 0.5);
  chainSavePaintRay(s, camera);
  let hit = updateTarget(camera, STONE);
  assert.ok(hit, "tap pick resolves the underside");
  const changed = placeAtSelection(STONE, camera.position.y);
  assert.ok(changed && changed.length, "tap places under the shell");
  chainNotePressPlace(s, changed[0][0], changed[0][1], changed[0][2]);
  aimAt(x1 + 0.5, shell.get(x1) - 0.5, z + 0.5);
  s.leftMoved = true;
  s.leftEverMoved = true;
  let guard = 60;
  while (guard-- > 0) {
    hit = updateTarget(camera, STONE);
    s.leftMoved = true;
    tickChain(s, 0.016, mkCtx(camera, hit));
    if (s.paintDone) break;
  }
  assert.equal(s.paintDone, true, "underside sweep completes");
  for (const x of shell.keys()) {
    const sb = shell.get(x);
    assert.equal(getBlock(x, sb, z), STONE, `underside paints at ${x}`);
    assert.notEqual(getBlock(x, sb - 1, z), STONE, `single thickness under ${x}`);
  }
  console.log("PASS chain-fixes underside-continuous");
}

// 5. Fast lake crossing over a deep shaft: one violent jump paints both
// shores end to end in the same hold and paves the shallow bottom edges
// exactly where a punctual click through the water would land — surface
// water intact, cap row over the lake unpainted, deep middle untouched.
{
  freshWorld();
  const spec = bodySpecs(SEED)[1];
  const base = spec.top;
  generateBody(spec, SEED, setBlock, getBlock);
  markBodyBuilt(SEED, spec.key);
  let lakeRow = null;
  for (let z = spec.cz - spec.r; z <= spec.cz + spec.r && !lakeRow; z++) {
    let runs = [], cur = null;
    for (let x = spec.cx - spec.r; x <= spec.cx + spec.r; x++) {
      const lake = isBodyLakeCol(spec, SEED, x, z);
      if (lake && cur === null) cur = x;
      if (!lake && cur !== null) { runs.push([cur, x - 1]); cur = null; }
    }
    if (cur !== null) runs.push([cur, spec.cx + spec.r]);
    const wide = runs.filter(([a, b]) => b - a >= 6);
    if (wide.length === 1) {
      const [a, b] = wide[0];
      if (a - (spec.cx - spec.r) >= 25 && (spec.cx + spec.r) - b >= 25) lakeRow = { z, a, b };
    }
  }
  assert.ok(lakeRow, "a single crossable lake row exists");
  const { z, a, b } = lakeRow;
  const x0 = a - 20, x1 = b + 20;
  const eye = [spec.cx, base + 20000, z + 1];
  const { camera, aimAt } = makeCam(...eye);
  const s = createChainState();
  chainPressLeft(s, STONE);
  aimAt(x0 + 0.5, base + 1.5, z + 0.5);
  chainSavePaintRay(s, camera);
  updateTarget(camera, STONE);
  const changed = placeAtSelection(STONE, camera.position.y);
  assert.ok(changed && changed.length, "tap places to seed the hold");
  chainNotePressPlace(s, changed[0][0], changed[0][1], changed[0][2]);
  aimAt(x1 + 0.5, base + 1.5, z + 0.5);
  s.leftMoved = true;
  s.leftEverMoved = true;
  let guard = 60;
  while (guard-- > 0) {
    const hit = updateTarget(camera, STONE);
    s.leftMoved = true;
    tickChain(s, 0.016, mkCtx(camera, hit));
    if (s.paintDone) break;
  }
  // Both shores paint end to end in the same hold: the bottom carries the
  // stroke across wherever it stays within reach.
  for (let x = x0; x < a; x++) {
    assert.equal(getBlock(x, base + 1, z), STONE, `near shore paints to the water at ${x}`);
  }
  for (let x = b + 1; x <= x1; x++) {
    assert.equal(getBlock(x, base + 1, z), STONE, `far shore paints past the lake at ${x}`);
  }
  // The cap row over the lake stays clean: nothing stacks over water (lane
  // cells have no support — water below, own paint beside, air around).
  for (let x = a; x <= b; x++) {
    assert.notEqual(getBlock(x, base + 1, z), STONE, `no paint stacked over lake water at ${x}`);
  }
  // Surface water intact where the shaft runs too deep to pave.
  const mid = Math.floor((a + b) / 2);
  assert.equal(getBlock(mid, base, z), spec.water, `deep middle water intact at ${mid}`);
  // Everything placed in the span sits at/below the surface, supported like
  // a punctual click: bottom paving, never floaters, never stacking.
  const solid = (id) => id !== AIR && id !== spec.water;
  for (let x = a; x <= b; x++) {
    for (let y = base - 12; y <= base + 1; y++) {
      if (getBlock(x, y, z) !== STONE) continue;
      assert.ok(y <= base, `lake paint at/below the surface at ${x},${y}`);
      const sup = solid(getBlock(x + 1, y, z)) || solid(getBlock(x - 1, y, z)) ||
        solid(getBlock(x, y + 1, z)) || solid(getBlock(x, y - 1, z)) ||
        solid(getBlock(x, y, z + 1)) || solid(getBlock(x, y, z - 1));
      assert.ok(sup, `lake paint supported at ${x},${y},${z}`);
    }
  }
  console.log("PASS chain-fixes lake-rims-strict");
}

// 6. Fast lake crossing never paints inside the body: every placed block of
// the same violent jump sits exactly on the cap row.
{
  freshWorld();
  const spec = bodySpecs(SEED)[1];
  const base = spec.top;
  generateBody(spec, SEED, setBlock, getBlock);
  markBodyBuilt(SEED, spec.key);
  let lakeRow = null;
  for (let z = spec.cz - spec.r; z <= spec.cz + spec.r && !lakeRow; z++) {
    let runs = [], cur = null;
    for (let x = spec.cx - spec.r; x <= spec.cx + spec.r; x++) {
      const lake = isBodyLakeCol(spec, SEED, x, z);
      if (lake && cur === null) cur = x;
      if (!lake && cur !== null) { runs.push([cur, x - 1]); cur = null; }
    }
    if (cur !== null) runs.push([cur, spec.cx + spec.r]);
    const wide = runs.filter(([a, b]) => b - a >= 6);
    if (wide.length === 1) {
      const [a, b] = wide[0];
      if (a - (spec.cx - spec.r) >= 25 && (spec.cx + spec.r) - b >= 25) lakeRow = { z, a, b };
    }
  }
  assert.ok(lakeRow, "a single crossable lake row exists");
  const { z, a, b } = lakeRow;
  const x0 = a - 20, x1 = b + 20;
  const eye = [spec.cx, base + 20000, z + 1];
  const { camera, aimAt } = makeCam(...eye);
  const s = createChainState();
  chainPressLeft(s, STONE);
  aimAt(x0 + 0.5, base + 1.5, z + 0.5);
  chainSavePaintRay(s, camera);
  updateTarget(camera, STONE);
  const changed = placeAtSelection(STONE, camera.position.y);
  chainNotePressPlace(s, changed[0][0], changed[0][1], changed[0][2]);
  aimAt(x1 + 0.5, base + 1.5, z + 0.5);
  s.leftMoved = true;
  s.leftEverMoved = true;
  let guard = 60;
  while (guard-- > 0) {
    const hit = updateTarget(camera, STONE);
    s.leftMoved = true;
    tickChain(s, 0.016, mkCtx(camera, hit));
    if (s.paintDone && !s.paintLakeResume) break;
  }
  for (let x = x0 - 2; x <= x1 + 2; x++) {
    for (let y = spec.bottom - 2; y <= base; y++) {
      if (getBlock(x, y, z) !== STONE) continue;
      // Bottom paving replaces shaft water, never rock: paint at/below the
      // cap sits in a lake column only.
      assert.ok(
        isBodyLakeCol(spec, SEED, x, z),
        `no rock-interior paint at ${x},${y}`
      );
    }
  }
  console.log("PASS chain-fixes no-interior");
}

// 7. Very-far fast sweep stays a single line: a violent jump at 70k over a
// dry row paints every cell exactly on the row, nothing beside or above it.
{
  freshWorld();
  const spec = bodySpecs(SEED)[1];
  const base = spec.top;
  generateBody(spec, SEED, setBlock, getBlock);
  markBodyBuilt(SEED, spec.key);
  const z = spec.cz - 8;
  const x0 = spec.cx - 40, x1 = spec.cx + 40;
  const eye = [spec.cx, base + 70000, z + 1];
  const { camera, aimAt } = makeCam(...eye);
  const s = createChainState();
  chainPressLeft(s, STONE);
  aimAt(x0 + 0.5, base + 1.5, z + 0.5);
  chainSavePaintRay(s, camera);
  updateTarget(camera, STONE);
  const changed = placeAtSelection(STONE, camera.position.y);
  chainNotePressPlace(s, changed[0][0], changed[0][1], changed[0][2]);
  aimAt(x1 + 0.5, base + 1.5, z + 0.5);
  s.leftMoved = true;
  s.leftEverMoved = true;
  let guard = 60;
  while (guard-- > 0) {
    const hit = updateTarget(camera, STONE);
    s.leftMoved = true;
    tickChain(s, 0.016, mkCtx(camera, hit));
    if (s.paintDone && !s.paintLakeResume) break;
  }
  for (let x = x0; x <= x1; x++) {
    assert.equal(getBlock(x, base + 1, z), STONE, `far row paints at ${x}`);
  }
  for (let x = x0 - 2; x <= x1 + 2; x++) {
    for (let dz = -2; dz <= 2; dz++) {
      for (let y = base + 2; y <= base + 4; y++) {
        assert.notEqual(getBlock(x, y, z + dz), STONE, `no off-line paint at ${x},${y},${z + dz}`);
      }
      if (dz !== 0) assert.notEqual(getBlock(x, base + 1, z + dz), STONE, `single width at ${x},${z + dz}`);
    }
  }
  console.log("PASS chain-fixes far-single-line");
}

// 8. Violent underside sweep across a lake: full dry coverage near the skin
// end to end in the same hold, lake columns paving the skin-bottom exactly
// where a punctual click through the water would land — nothing deep,
// nothing stacked over the water.
{
  freshWorld();
  const spec = bodySpecs(SEED)[1];
  generateBody(spec, SEED, setBlock, getBlock);
  markBodyBuilt(SEED, spec.key);
  const z = spec.cz;
  const xs = [];
  for (let x = spec.cx - 40; x <= spec.cx + 40; x++) xs.push(x);
  const x0 = xs[0], x1 = xs[xs.length - 1];
  const eye = [spec.cx, spec.bottom - 20000, z];
  const { camera, aimAt } = makeCam(...eye);
  const s = createChainState();
  chainPressLeft(s, STONE);
  aimAt(x0 + 0.5, domeSurfaceY(spec, x0, z) - 0.5, z + 0.5);
  chainSavePaintRay(s, camera);
  updateTarget(camera, STONE);
  const changed = placeAtSelection(STONE, camera.position.y);
  if (changed && changed.length) chainNotePressPlace(s, changed[0][0], changed[0][1], changed[0][2]);
  aimAt(x1 + 0.5, domeSurfaceY(spec, x1, z) - 0.5, z + 0.5);
  s.leftMoved = true;
  s.leftEverMoved = true;
  let guard = 60;
  while (guard-- > 0) {
    const hit = updateTarget(camera, STONE);
    s.leftMoved = true;
    tickChain(s, 0.016, mkCtx(camera, hit));
    if (s.paintDone) break;
  }
  let firstLake = null;
  for (const x of xs) {
    if (isBodyLakeCol(spec, SEED, x, z)) { firstLake = x; break; }
  }
  assert.ok(firstLake !== null, "the row crosses a lake");
  for (const x of xs) {
    const sb = domeSurfaceY(spec, x, z);
    // Skin coverage everywhere, lake columns included: the bottom paves
    // where the dome shell holds it, like a punctual click would.
    let near = 0;
    for (let y = sb - 2; y <= sb; y++) if (getBlock(x, y, z) === STONE) near++;
    assert.ok(near >= 1, `dome paints near the skin at ${x}`);
    for (let y = spec.bottom - 2; y < sb - 2; y++) {
      assert.notEqual(getBlock(x, y, z), STONE, `nothing deep under ${x},${y}`);
    }
    if (isBodyLakeCol(spec, SEED, x, z)) {
      for (let y = sb + 1; y <= sb + 2; y++) {
        assert.notEqual(getBlock(x, y, z), STONE, `nothing stacked over underside lake at ${x},${y}`);
      }
    }
  }
  console.log("PASS chain-fixes underside-violent-lake");
}

// 9. Built Moon rim transition: a continuous cap→rim→wall sweep paints one
// connected trace with no isolated dots, reaching the wall with nothing
// past the disc.
{
  freshWorld();
  const moon = bodySpecs(SEED)[0];
  generateBody(moon, SEED, setBlock, getBlock);
  markBodyBuilt(SEED, moon.key);
  const R = moon.r, base = moon.top, z = moon.cz;
  const eye = [moon.cx + R + 300, base + 40, z];
  const { camera, aimAt } = makeCam(...eye);
  const s = createChainState();
  chainPressLeft(s, STONE);
  aimAt((moon.cx + 70) + 0.5, base + 1.5, z + 0.5);
  chainSavePaintRay(s, camera);
  const hit0 = updateTarget(camera, STONE);
  assert.ok(hit0, "tap pick resolves the cap");
  const changed = placeAtSelection(STONE, camera.position.y);
  assert.ok(changed && changed.length, "tap places on the cap");
  chainNotePressPlace(s, changed[0][0], changed[0][1], changed[0][2]);
  const aims = [[80, 947], [88, 947], [94, 947], [97, 944], [97, 936], [96, 930], [95, 926]];
  for (const [ax, ay] of aims) {
    aimAt(ax + 0.5, ay + 0.5, z + 0.5);
    s.leftMoved = true;
    s.leftEverMoved = true;
    let guard = 30;
    while (guard-- > 0) {
      const hit = updateTarget(camera, STONE);
      s.leftMoved = true;
      tickChain(s, 0.016, mkCtx(camera, hit));
      if (s.paintDone && !s.paintLakeResume) break;
    }
  }
  const painted = [];
  for (let x = 60; x <= 100; x++) {
    for (let y = 920; y <= 948; y++) {
      if (getBlock(x, y, z) === STONE) painted.push([x, y]);
    }
  }
  assert.ok(painted.length >= 30, `rim sweep paints a full trace (got ${painted.length})`);
  assert.ok(painted.some(([x, y]) => y < base), "trace reaches down the wall");
  assert.ok(painted.some(([x]) => x >= R - 2), "trace rounds the rim");
  for (let x = R + 3; x <= R + 10; x++) {
    for (let y = 920; y <= 948; y++) {
      assert.notEqual(getBlock(x, y, z), STONE, `nothing past the disc at ${x},${y}`);
    }
  }
  for (const [x, y] of painted) {
    const linked = painted.some(([a, b]) =>
      (a !== x || b !== y) && Math.max(Math.abs(a - x), Math.abs(b - y)) <= 3);
    assert.ok(linked || painted.length === 1, `no isolated dots at ${x},${y}`);
  }
  console.log("PASS chain-fixes rim-transition");
}

// 10. Interior hollow paint: the eye stands inside the built body's cavity
// and sweeps the concave inner skin (bowl floor row). The stroke must paint
// the inner skin end to end, single layer, nothing floated off into the
// cavity, nothing buried in the shell.
{
  freshWorld();
  const spec = bodySpecs(SEED)[1];
  const base = spec.top, thick = spec.thick ?? 5;
  generateBody(spec, SEED, setBlock, getBlock);
  markBodyBuilt(SEED, spec.key);
  const z = spec.cz;
  const x0 = spec.cx - 30, x1 = spec.cx + 30;
  const R = spec.r ?? 96, Ri = R - thick;
  const innerRockTop = new Map();
  for (let x = x0; x <= x1; x++) {
    assert.equal(isBodyLakeCol(spec, SEED, x, z), false, `dry interior row at ${x}`);
    let rockY = null;
    for (let y = base - thick - 1; y >= spec.bottom; y--) {
      if (getBlock(x, y, z) === spec.rock) { rockY = y; break; }
    }
    assert.ok(rockY !== null, `interior shell rock exists at ${x}`);
    innerRockTop.set(x, rockY);
  }
  const eye = [spec.cx, base - thick - 40, z];
  const { camera, aimAt } = makeCam(...eye);
  const s = createChainState();
  chainPressLeft(s, STONE);
  aimAt(x0 + 0.5, innerRockTop.get(x0) + 0.5, z + 0.5);
  chainSavePaintRay(s, camera);
  let hit = updateTarget(camera, STONE);
  assert.ok(hit, "tap pick resolves the inner skin");
  const changed = placeAtSelection(STONE, camera.position.y);
  assert.ok(changed && changed.length, "tap places on the inner skin");
  chainNotePressPlace(s, changed[0][0], changed[0][1], changed[0][2]);
  aimAt(x1 + 0.5, innerRockTop.get(x1) + 0.5, z + 0.5);
  s.leftMoved = true;
  s.leftEverMoved = true;
  let guard = 60;
  while (guard-- > 0) {
    hit = updateTarget(camera, STONE);
    s.leftMoved = true;
    tickChain(s, 0.016, mkCtx(camera, hit));
    if (s.paintDone) break;
  }
  assert.equal(s.paintDone, true, "interior sweep completes");
  let painted = 0;
  for (let x = x0; x <= x1; x++) {
    const py = innerRockTop.get(x) + 1;
    let near = 0;
    for (let y = py - 1; y <= py + 1; y++) if (getBlock(x, y, z) === STONE) near++;
    assert.ok(near >= 1, `interior skin paints at ${x}`);
    painted += near;
    for (let y = py + 2; y <= py + 6; y++) {
      assert.notEqual(getBlock(x, y, z), STONE, `nothing floated off the skin at ${x},${y}`);
    }
  }
  assert.ok(painted >= 55, `interior sweep paints a full trace (got ${painted})`);
  // Every placed cell sits in the inner skin band (never a cavity chord).
  for (let x = x0 - 2; x <= x1 + 2; x++) {
    for (let y = spec.bottom; y <= base; y++) {
      if (getBlock(x, y, z) !== STONE) continue;
      const dx = x - spec.cx, dy = base - y, dz = z - spec.cz;
      const d2 = dx * dx + dy * dy + dz * dz;
      const capBand = y > base - thick - 3 && y <= base - thick;
      assert.ok(capBand || d2 >= (Ri - 3) * (Ri - 3), `paint on the inner band at ${x},${y}`);
    }
  }
  console.log("PASS chain-fixes interior-paint");
}

// 11. Interior hollow dig: from inside the cavity, a dig sweep across the
// concave ceiling (cap underside) breaks the skin cell by cell — one layer
// only, the rock above untouched.
{
  freshWorld();
  const spec = bodySpecs(SEED)[1];
  const base = spec.top, thick = spec.thick ?? 5;
  generateBody(spec, SEED, setBlock, getBlock);
  markBodyBuilt(SEED, spec.key);
  const z = spec.cz;
  const ceilY = base - thick + 1;
  const x0 = spec.cx - 20, x1 = spec.cx + 20;
  for (let x = x0; x <= x1; x++) {
    assert.equal(getBlock(x, ceilY, z), spec.rock, `ceiling skin rock at ${x}`);
    assert.equal(getBlock(x, ceilY - 1, z), AIR, `cavity air under the ceiling at ${x}`);
  }
  const eye = [spec.cx, ceilY - 40, z];
  const { camera, aimAt } = makeCam(...eye);
  const s = createChainState();
  chainPressRight(s);
  breakBlockAt(x0, ceilY, z, { batch: true });
  chainAnchorPush(s, x0, ceilY, z);
  s.digLast = [x0, ceilY, z];
  aimAt(x0 + 0.5, ceilY + 0.5, z + 0.5);
  chainSaveDigRay(s, camera);
  aimAt(x1 + 0.5, ceilY + 0.5, z + 0.5);
  let guard = 60;
  while (guard-- > 0) {
    s.walkBudget = CHAIN_SPEC.sweepWalkPerTick;
    s.walkSteps = 0;
    const hit = updateTarget(camera, STONE);
    digSweep(s, mkCtx(camera, hit));
    if (s.digDone) break;
  }
  assert.equal(s.digDone, true, "interior ceiling dig completes");
  for (let x = x0; x <= x1; x++) {
    assert.equal(getBlock(x, ceilY, z), AIR, `ceiling skin breaks at ${x}`);
  }
  // Deeper layers deepen only where samples re-pick through the seed hole
  // (the documented exterior behaviour) — never a cascade up the shell.
  let deep = 0;
  for (let x = x0; x <= x1; x++) if (getBlock(x, ceilY + 1, z) !== spec.rock) deep++;
  assert.ok(deep <= 4, `no shell cascade (deep breaks: ${deep})`);
  for (let x = x0; x <= x1; x++) {
    assert.equal(getBlock(x, ceilY + 2, z), spec.rock, `shell stays above the sweep at ${x}`);
  }
  console.log("PASS chain-fixes interior-dig");
}

// 12. Aimed-face sweeps stay on one face: a straight row on flat ground,
// tapped on its side and swept laterally (descending aim), paints the
// lateral row only — never on top of the row as well. The mirror case
// (tap on top, sweep the top) paints the top row only.
{
  const setupRow = () => {
    freshWorld();
    const spec = bodySpecs(SEED)[1];
    const base = spec.top;
    generateBody(spec, SEED, setBlock, getBlock);
    markBodyBuilt(SEED, spec.key);
    const z = spec.cz - 8;
    const x0 = spec.cx - 20, x1 = spec.cx + 20;
    for (let x = x0; x <= x1; x++) {
      assert.equal(isBodyLakeCol(spec, SEED, x, z), false, `dry row at ${x}`);
      setBlock(x, base + 1, z, spec.rock);
    }
    return { spec, base, z, x0, x1 };
  };
  const runSweep = (camera, aimAt, s, aimX, aimY, aimZ) => {
    aimAt(aimX, aimY, aimZ);
    s.leftMoved = true;
    s.leftEverMoved = true;
    let guard = 60;
    while (guard-- > 0) {
      const hit = updateTarget(camera, STONE);
      s.leftMoved = true;
      tickChain(s, 0.016, mkCtx(camera, hit));
      if (s.paintDone) break;
    }
    assert.equal(s.paintDone, true, "row sweep completes");
  };
  // Lateral: eye off the row's side, descending aim at the side face.
  {
    const { base, z, x0, x1 } = setupRow();
    const { camera, aimAt } = makeCam(x0, base + 12, z - 20);
    const s = createChainState();
    chainPressLeft(s, STONE);
    aimAt(x0 + 0.5, base + 1.5, z + 0.5);
    chainSavePaintRay(s, camera);
    let hit = updateTarget(camera, STONE);
    assert.ok(hit, "tap pick resolves the row side");
    const changed = placeAtSelection(STONE, camera.position.y);
    assert.ok(changed && changed.length, "tap places on the row side");
    assert.deepEqual(changed[0], [x0, base + 1, z - 1], "tap seeds the lateral row");
    chainNotePressPlace(s, changed[0][0], changed[0][1], changed[0][2]);
    runSweep(camera, aimAt, s, x1 + 0.5, base + 1.5, z + 0.5);
    // The oblique end ray first-sides the row one cell short of the aim
    // centre; the contract is the lateral row end to end up to the hit,
    // with nothing on top anywhere along the row.
    for (let x = x0; x <= x1 - 1; x++) {
      assert.equal(getBlock(x, base + 1, z - 1), STONE, `lateral row paints at ${x}`);
    }
    for (let x = x0; x <= x1; x++) {
      assert.notEqual(getBlock(x, base + 2, z), STONE, `nothing on top of the row at ${x}`);
    }
    console.log("PASS chain-fixes row-lateral-only");
  }
  // Top mirror: eye over the row, tap the top face, sweep along it.
  {
    const { base, z, x0, x1 } = setupRow();
    const { camera, aimAt } = makeCam(x0, base + 20, z - 6);
    const s = createChainState();
    chainPressLeft(s, STONE);
    aimAt(x0 + 0.5, base + 2, z + 0.5);
    chainSavePaintRay(s, camera);
    let hit = updateTarget(camera, STONE);
    assert.ok(hit, "tap pick resolves the row top");
    const changed = placeAtSelection(STONE, camera.position.y);
    assert.ok(changed && changed.length, "tap places on the row top");
    assert.deepEqual(changed[0], [x0, base + 2, z], "tap seeds the top row");
    chainNotePressPlace(s, changed[0][0], changed[0][1], changed[0][2]);
    runSweep(camera, aimAt, s, x1 + 0.5, base + 2, z + 0.5);
    for (let x = x0; x <= x1; x++) {
      assert.equal(getBlock(x, base + 2, z), STONE, `top row paints at ${x}`);
      assert.notEqual(getBlock(x, base + 1, z - 1), STONE, `nothing lateral at ${x}`);
      assert.notEqual(getBlock(x, base + 1, z + 1), STONE, `nothing lateral far side at ${x}`);
    }
    console.log("PASS chain-fixes row-top-only");
  }
}
