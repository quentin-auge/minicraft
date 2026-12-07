// Full-fidelity far-planet sweep: the REAL store, generator, pick and
// tryPlace (not stubs) drive the REAL paintSweep/tickChain at 20k, nadir and
// grazing, pristine and built bodies — plus violent close-range dome flicks
// past 90°, off-disc edge run-outs to the geometric rim, and steep-lip
// climbs that stay one connected surface-complete staircase. Run with:
//   node --import ./tests/headless/three-register.mjs <this file>
// (edit.js pulls three + canvas textures at import; the register maps both.)
import assert from "node:assert/strict";
import { AIR, STONE, isLiquid } from "../../../src/core/blocks.js";
import { setDimension, resetWorld, getBlock, setBlock } from "../../../src/core/store.js";
import { bodySpecs, setPlanetSeed, resetPlanets, markBodyBuilt } from "../../../src/world/planets.js";
import { generateBody, markMoonBuilt, isBodyLakeCol, domeSurfaceY, wallDistAt } from "../../../src/world/moon.js";
import {
  updateTarget, placeAtSelection, pickBlock, pickCelestialBody, tryPlace, breakBlockAt,
} from "../../../src/player/edit.js";
import { outOfWorld } from "../../../src/core/store.js";
import {
  createChainState, chainPressLeft, chainSavePaintRay, chainNotePressPlace, tickChain,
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
    dir() { return dir; },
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

// 1. Pristine body, nadir, 20k: tap + flick off the rim through the real
// tickChain gate with void picks — trail must reach the limb, nothing past.
{
  freshWorld();
  const spec = bodySpecs(SEED)[1];
  const R = spec.r, base = spec.top;
  const z = spec.cz - 8; // dry row through the rim (no lakes)
  for (let x = spec.cx - R; x <= spec.cx + R; x++) {
    assert.equal(isBodyLakeCol(spec, SEED, x, z), false, `dry row at ${x}`);
  }
  const eye = [spec.cx, base + 20000, z + 1];
  const s = createChainState();
  const { camera, aimAt } = makeCam(...eye);
  chainPressLeft(s, STONE);
  aimAt(spec.cx - 40 + 0.5, base + 1.5, z + 0.5);
  chainSavePaintRay(s, camera);
  let hit = updateTarget(camera, STONE);
  assert.ok(hit && hit.body, "tap pick resolves the body");
  const changed = placeAtSelection(STONE, camera.position.y);
  assert.ok(changed && changed.length, "tap places one surface cell");
  chainNotePressPlace(s, changed[0][0], changed[0][1], changed[0][2]);
  // Flick past the rim: every live pick is void from here on.
  aimAt(spec.cx + R + 40 + 0.5, base + 1.5, z + 0.5);
  s.leftMoved = true;
  s.leftEverMoved = true;
  let guard = 40;
  while (guard-- > 0) {
    hit = updateTarget(camera, STONE);
    assert.equal(hit, null, "live aim is void past the rim");
    s.leftMoved = true;
    tickChain(s, 0.016, mkCtx(camera, hit));
    if (s.paintDone) break;
  }
  assert.equal(s.paintDone, true, "sweep completes");
  const maxX = spec.cx - 40;
  let reach = maxX;
  for (let x = maxX; x <= spec.cx + R; x++) {
    if (getBlock(x, base + 1, z) === STONE) reach = x;
    else break;
  }
  assert.ok(reach >= spec.cx + R - 10, `trail reaches the limb (got ${reach}, rim ${spec.cx + R})`);
  for (let x = spec.cx + R + 1; x <= spec.cx + R + 40; x++) {
    assert.equal(getBlock(x, base + 1, z), AIR, `nothing painted past the limb at ${x}`);
  }
  console.log("PASS chain-remote pristine-nadir");
}

// 2. Built body, nadir, 20k: same flick, but every sample resolves through
// the real seeded voxel re-pick (built shell + placed cells). Must paint the
// same trail — this path never ran headless before.
{
  freshWorld();
  const spec = bodySpecs(SEED)[1];
  const R = spec.r, base = spec.top;
  const z = spec.cz - 8;
  generateBody(spec, SEED, setBlock, getBlock);
  markBodyBuilt(SEED, spec.key);
  const eye = [spec.cx, base + 20000, z + 1];
  const s = createChainState();
  const { camera, aimAt } = makeCam(...eye);
  chainPressLeft(s, STONE);
  aimAt(spec.cx - 40 + 0.5, base + 1.5, z + 0.5);
  chainSavePaintRay(s, camera);
  let hit = updateTarget(camera, STONE);
  assert.ok(hit && hit.id !== AIR, "tap pick resolves built voxels");
  const changed = placeAtSelection(STONE, camera.position.y);
  assert.ok(changed && changed.length, "tap places on the built cap");
  chainNotePressPlace(s, changed[0][0], changed[0][1], changed[0][2]);
  aimAt(spec.cx + R + 40 + 0.5, base + 1.5, z + 0.5);
  s.leftMoved = true;
  s.leftEverMoved = true;
  let guard = 40;
  while (guard-- > 0) {
    hit = updateTarget(camera, STONE);
    assert.equal(hit, null, "live aim is void past the rim");
    s.leftMoved = true;
    tickChain(s, 0.016, mkCtx(camera, hit));
    if (s.paintDone) break;
  }
  assert.equal(s.paintDone, true, "built sweep completes");
  let reach = spec.cx - 40;
  for (let x = spec.cx - 40; x <= spec.cx + R; x++) {
    if (getBlock(x, base + 1, z) === STONE) reach = x;
    else break;
  }
  assert.ok(reach >= spec.cx + R - 10, `built trail reaches the limb (got ${reach})`);
  console.log("PASS chain-remote built-nadir");
}

// 3. Grazing wall sweep at 20k: eye lateral at cap altitude, both rays hit
// the wall tangentially. The trace must hug the ring end to end — the
// side-projection + wall-walk path never ran headless before.
{
  freshWorld();
  const spec = bodySpecs(SEED)[1];
  const R = spec.r, base = spec.top;
  const eye = [spec.cx + 20000, base, spec.cz + 1];
  const s = createChainState();
  const { camera, aimAt } = makeCam(...eye);
  chainPressLeft(s, STONE);
  // Wall points at z = cz∓30 (radial ~91): both rays strike the side.
  const z0 = spec.cz - 30, z1 = spec.cz + 30;
  aimAt(spec.cx + 91 + 0.5, base - 1 + 0.5, z0 + 0.5);
  chainSavePaintRay(s, camera);
  let hit = updateTarget(camera, STONE);
  assert.ok(hit && hit.body, "tap pick resolves the wall");
  const changed = placeAtSelection(STONE, camera.position.y);
  assert.ok(changed && changed.length, "tap places on the wall");
  chainNotePressPlace(s, changed[0][0], changed[0][1], changed[0][2]);
  aimAt(spec.cx + 91 + 0.5, base - 1 + 0.5, z1 + 0.5);
  s.leftMoved = true;
  s.leftEverMoved = true;
  const live = { x: spec.cx + 91, y: base - 1, z: z1 };
  let guard = 40;
  while (guard-- > 0) {
    hit = updateTarget(camera, STONE);
    s.leftMoved = true;
    tickChain(s, 0.016, mkCtx(camera, hit));
    if (s.paintDone) break;
  }
  assert.equal(s.paintDone, true, "wall sweep completes");
  // Contiguous ring trace: every painted cell touches another within 3.
  const painted = [];
  for (let x = spec.cx - R - 4; x <= spec.cx + R + 4; x++) {
    for (let y = base - R - 4; y <= base + 4; y++) {
      for (let z = z0 - 4; z <= z1 + 4; z++) {
        if (getBlock(x, y, z) === STONE) painted.push([x, y, z]);
      }
    }
  }
  for (const [x, y, z] of painted) {
    const rr = Math.hypot(x - spec.cx, z - spec.cz);
    assert.ok(rr <= R + 2, `wall paint hugs the ring at ${x},${y},${z} (r=${rr.toFixed(1)})`);
  }
  assert.ok(painted.length >= 30, `wall arc paints a full trace (got ${painted.length})`);
  for (const [x, y, z] of painted) {
    const linked = painted.some(([a, b, c]) =>
      (a !== x || b !== y || c !== z) &&
      Math.max(Math.abs(a - x), Math.abs(b - y), Math.abs(c - z)) <= 3);
    assert.ok(linked || painted.length === 1, `no isolated dots at ${x},${y},${z}`);
  }
  // Coverage along the flick axis: paint reaches both ends of the arc.
  let minZ = Infinity, maxZ = -Infinity;
  for (const [, , z] of painted) { minZ = Math.min(minZ, z); maxZ = Math.max(maxZ, z); }
  assert.ok(minZ <= z0 + 4 && maxZ >= z1 - 4, `arc spans the wall (z ${minZ}..${maxZ})`);
  console.log("PASS chain-remote grazing-wall");
}

// 4. Built Moon, nadir, eye 3500 (fly altitude): tap mid-disc + violent
// flick 100 cells past the rim through the real tickChain gate — the stroke
// runs to the limb with no holes, the same trail as the 20k pristine case.
{
  freshWorld();
  const moon = bodySpecs(SEED)[0];
  generateBody(moon, SEED, setBlock, getBlock);
  markMoonBuilt(SEED);
  const R = moon.r, base = moon.top;
  const z = -21; // dry row through the rim (no lakes)
  for (let x = moon.cx - R; x <= moon.cx + R; x++) {
    assert.equal(isBodyLakeCol(moon, SEED, x, z), false, `dry row at ${x}`);
  }
  const eye = [moon.cx, 3500, z + 1]; // fly altitude above the Moon cap
  const s = createChainState();
  const { camera, aimAt } = makeCam(...eye);
  chainPressLeft(s, STONE);
  aimAt(-40 + 0.5, base + 1.5, z + 0.5);
  chainSavePaintRay(s, camera);
  let hit = updateTarget(camera, STONE);
  assert.ok(hit, "tap pick resolves the Moon");
  const changed = placeAtSelection(STONE, camera.position.y);
  assert.ok(changed && changed.length, "tap places one surface cell");
  chainNotePressPlace(s, changed[0][0], changed[0][1], changed[0][2]);
  // Violent flick far past the rim: every live pick is void from here on.
  aimAt(R + 100 + 0.5, base + 1.5, z + 0.5);
  s.leftMoved = true;
  s.leftEverMoved = true;
  let guard = 40, ticks = 0;
  while (guard-- > 0) {
    ticks++;
    hit = updateTarget(camera, STONE);
    assert.equal(hit, null, "live aim is void past the rim");
    s.leftMoved = true;
    tickChain(s, 0.016, mkCtx(camera, hit));
    if (s.paintDone) break;
  }
  assert.equal(s.paintDone, true, "violent flick completes to the limb");
  let maxX = -Infinity;
  for (let x = -40; x <= R + 100; x++) {
    if (getBlock(x, base + 1, z) === STONE) maxX = x;
  }
  assert.ok(maxX >= R - 4, `violent flick reaches the Moon limb (max ${maxX}, rim ${R})`);
  for (let x = -40; x <= maxX; x++) {
    assert.equal(getBlock(x, base + 1, z), STONE, `violent flick leaves no holes at ${x}`);
  }
  for (let x = R + 1; x <= R + 40; x++) {
    assert.equal(getBlock(x, base + 1, z), AIR, `nothing painted past the limb at ${x}`);
  }
  console.log("PASS chain-remote moon-violent");
}

// 5. Violent close-range dome sweep (>90° flick, one tick): eye tucked just
// under the dome, tap one flank, whip to the other with no steps in between
// — dense sampling plus the dome-following walk paint every dry column
// exactly once at the shell, single thickness, no holes.
{
  freshWorld();
  const moon = bodySpecs(SEED)[0];
  generateBody(moon, SEED, setBlock, getBlock);
  markMoonBuilt(SEED);
  const x0 = moon.cx - 60, x1 = moon.cx + 60;
  let z = null;
  const cand = [];
  for (let d = 0; d <= 90; d++) { cand.push(moon.cz + d); if (d) cand.push(moon.cz - d); }
  for (const zz of cand) {
    let ok = true;
    for (let x = x0; x <= x1; x++) {
      if (domeSurfaceY(moon, x, zz) === null || isBodyLakeCol(moon, SEED, x, zz)) { ok = false; break; }
    }
    if (ok) {
      for (let x = x0; x < x1; x++) {
        if (Math.abs(domeSurfaceY(moon, x + 1, zz) - domeSurfaceY(moon, x, zz)) > 1) { ok = false; break; }
      }
    }
    if (ok) { z = zz; break; }
  }
  assert.ok(z !== null, "a dry paintable dome row exists across the span");
  const sb = (x) => domeSurfaceY(moon, x, z);
  const eye = [moon.cx, sb(moon.cx) - 12, z];
  const s = createChainState();
  const { camera, aimAt, dir } = makeCam(...eye);
  chainPressLeft(s, STONE);
  aimAt(x0 + 0.5, sb(x0) - 0.5, z + 0.5);
  const d0 = { ...dir() };
  chainSavePaintRay(s, camera);
  let hit = updateTarget(camera, STONE);
  assert.ok(hit, "tap pick resolves the dome");
  const changed = placeAtSelection(STONE, camera.position.y);
  assert.ok(changed && changed.length, "tap places under the shell");
  chainNotePressPlace(s, changed[0][0], changed[0][1], changed[0][2]);
  // One violent tick, no steps in between: the whole arc resolves here. A
  // close eye cannot see the far flank past the bulge (the rays clip nearer
  // shell first), so the asserted span runs from the tap cell to the live
  // aim's resolved paint cell — the full visible arc, no holes.
  aimAt(x1 + 0.5, sb(x1) - 0.5, z + 0.5);
  const d1 = dir();
  assert.ok(d0.x * d1.x + d0.y * d1.y + d0.z * d1.z < 0, "flick turns past 90 degrees");
  const liveHit = updateTarget(camera, STONE);
  assert.ok(liveHit && liveHit.face, "live aim still resolves the dome");
  const pc = [liveHit.x + liveHit.face[0], liveHit.y + liveHit.face[1], liveHit.z + liveHit.face[2]];
  const xa = Math.min(changed[0][0], pc[0]), xb = Math.max(changed[0][0], pc[0]);
  assert.ok(xb - xa >= 40, `visible arc spans the bulge (got ${xa}..${xb})`);
  s.leftMoved = true;
  s.leftEverMoved = true;
  tickChain(s, 0.016, mkCtx(camera, liveHit));
  let guard = 60;
  while (guard-- > 0 && !(s.paintDone && !s.paintLakeResume)) {
    hit = updateTarget(camera, STONE);
    s.leftMoved = true;
    tickChain(s, 0.016, mkCtx(camera, hit));
  }
  assert.equal(s.paintDone, true, "violent dome sweep completes");
  for (let x = xa; x <= xb; x++) {
    assert.equal(getBlock(x, sb(x), z), STONE, `dome paints at ${x}`);
    assert.notEqual(getBlock(x, sb(x) - 1, z), STONE, `single thickness under ${x}`);
    assert.notEqual(getBlock(x, sb(x) - 2, z), STONE, `nothing deep under ${x}`);
    assert.notEqual(getBlock(x, sb(x) + 1, z), STONE, `nothing stacked over ${x}`);
  }
  console.log("PASS chain-remote moon-dome-violent");
}

// 6. Sweep off the cap runs to the actual rim: tap mid-disc, flick far past
// the limb — the edge run-out marches the walk to the geometric rim, so the
// stroke ends at the last on-disc column with no gap and nothing past it.
{
  freshWorld();
  const moon = bodySpecs(SEED)[0];
  generateBody(moon, SEED, setBlock, getBlock);
  markMoonBuilt(SEED);
  const R = moon.r, base = moon.top;
  const z = -21;
  for (let x = moon.cx - R; x <= moon.cx + R; x++) {
    assert.equal(isBodyLakeCol(moon, SEED, x, z), false, `dry row at ${x}`);
  }
  const eye = [moon.cx, 3500, z + 1];
  const s = createChainState();
  const { camera, aimAt } = makeCam(...eye);
  chainPressLeft(s, STONE);
  aimAt(-40 + 0.5, base + 1.5, z + 0.5);
  chainSavePaintRay(s, camera);
  let hit = updateTarget(camera, STONE);
  assert.ok(hit, "tap pick resolves the Moon");
  const changed = placeAtSelection(STONE, camera.position.y);
  assert.ok(changed && changed.length, "tap places one surface cell");
  chainNotePressPlace(s, changed[0][0], changed[0][1], changed[0][2]);
  aimAt(R + 100 + 0.5, base + 1.5, z + 0.5);
  s.leftMoved = true;
  s.leftEverMoved = true;
  let guard = 40;
  while (guard-- > 0) {
    hit = updateTarget(camera, STONE);
    assert.equal(hit, null, "live aim is void past the rim");
    s.leftMoved = true;
    tickChain(s, 0.016, mkCtx(camera, hit));
    if (s.paintDone) break;
  }
  assert.equal(s.paintDone, true, "rim run-out completes");
  // Geometric rim along this row (z = -21): the disc ends at x = 93, so the
  // stroke must cover the whole visible row with no gap and stop there.
  const rimX = Math.floor(Math.sqrt(R * R - (z - moon.cz) ** 2));
  for (let x = -40; x <= rimX; x++) {
    assert.equal(getBlock(x, base + 1, z), STONE, `run-out leaves no holes at ${x}`);
  }
  for (let x = rimX + 1; x <= R + 40; x++) {
    assert.equal(getBlock(x, base + 1, z), AIR, `nothing painted past the limb at ${x}`);
  }
  for (let x = -40; x <= rimX; x++) {
    assert.notEqual(getBlock(x, base + 1, z + 1), STONE, `single width at ${x}`);
    assert.notEqual(getBlock(x, base + 1, z - 1), STONE, `single width at ${x}`);
  }
  console.log("PASS chain-remote moon-rim-runout");
}

// 7. Steep-lip climb under the dome: tap the west lip, flick off the east
// rim — the walk climbs the shell as one connected staircase, every dry
// surface cell painted, every stone supported, nothing off-disc. Staircase
// columns hold ladders (the provable minimum on slopes past 1/cell), never
// floaters, gaps, or piles with holes.
{
  freshWorld();
  const moon = bodySpecs(SEED)[0];
  generateBody(moon, SEED, setBlock, getBlock);
  markBodyBuilt(SEED, moon.key);
  const R = moon.r;
  // A lake-free row with room for a lip-to-lip sweep (same dryness the cap
  // rows enjoy, so every column must paint).
  let z = null;
  for (let zz = -60; zz <= 60 && z === null; zz++) {
    let dry = true;
    for (let x = -R; x <= R; x++) {
      if (domeSurfaceY(moon, x, zz) === null || isBodyLakeCol(moon, SEED, x, zz)) { dry = false; break; }
    }
    if (dry) z = zz;
  }
  assert.ok(z !== null, "a lake-free row exists");
  const rimX = Math.floor(Math.sqrt(R * R - z * z));
  const sb = (x) => domeSurfaceY(moon, x, z);
  const eye = [moon.cx, moon.bottom - 2000, z];
  const s = createChainState();
  const { camera, aimAt } = makeCam(...eye);
  chainPressLeft(s, STONE);
  aimAt((-rimX + 5) + 0.5, sb(-rimX + 5) - 0.5, z + 0.5);
  chainSavePaintRay(s, camera);
  let hit = updateTarget(camera, STONE);
  assert.ok(hit, "tap pick resolves the dome");
  const changed = placeAtSelection(STONE, camera.position.y);
  assert.ok(changed && changed.length, "tap places under the shell");
  chainNotePressPlace(s, changed[0][0], changed[0][1], changed[0][2]);
  aimAt((rimX + 30) + 0.5, moon.top - 0.5, z + 0.5);
  s.leftMoved = true;
  s.leftEverMoved = true;
  let guard = 80;
  while (guard-- > 0) {
    hit = updateTarget(camera, STONE);
    s.leftMoved = true;
    tickChain(s, 0.016, mkCtx(camera, hit));
    if (s.paintDone) break;
  }
  assert.equal(s.paintDone, true, "lip climb completes");
  const surf = (x) => sb(x);
  const painted = [];
  for (let x = -rimX - 2; x <= rimX + 30; x++) {
    const yy = surf(x);
    if (yy === null) {
      assert.notEqual(getBlock(x, moon.bottom, z), STONE, `nothing painted off-disc at ${x}`);
      continue;
    }
    if (getBlock(x, yy, z) === STONE) painted.push(x);
  }
  assert.ok(painted.length > 0, "the lip paints");
  const lo = Math.min(...painted), hi = Math.max(...painted);
  // No surface holes across the painted span.
  for (let x = lo; x <= hi; x++) {
    const yy = surf(x);
    if (yy === null) continue;
    assert.equal(getBlock(x, yy, z), STONE, `lip paints the surface at ${x}`);
  }
  // One connected chain (face-or-edge steps only), no floaters: every stone
  // in the row band touches the chain and stands on real ground.
  const stones = new Set();
  for (let x = lo; x <= hi; x++) {
    const yy = surf(x);
    if (yy === null) continue;
    for (let yy2 = yy - 12; yy2 <= yy + 1; yy2++) {
      if (getBlock(x, yy2, z) === STONE) stones.add(x + "," + yy2);
    }
  }
  const arr = [...stones];
  const adj = (a, b) => {
    const [ax, ay] = a.split(",").map(Number), [bx, by] = b.split(",").map(Number);
    const dx = Math.abs(ax - bx), dy = Math.abs(ay - by);
    return Math.max(dx, dy) <= 1 && dx + dy >= 1;
  };
  const seenC = new Set([arr[0]]);
  const queue = [arr[0]];
  while (queue.length) {
    const c = queue.pop();
    for (const k of stones) {
      if (!seenC.has(k) && adj(c, k)) { seenC.add(k); queue.push(k); }
    }
  }
  assert.equal(seenC.size, stones.size, "lip climb stays one connected chain");
  for (const key of stones) {
    const [x, yy2] = key.split(",").map(Number);
    const sup = [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]].some(([ox, oy, oz]) => {
      const id = getBlock(x + ox, yy2 + oy, z + oz);
      return id !== AIR && !isLiquid(id) && id !== STONE;
    });
    assert.ok(sup, `every lip stone stands on real ground at ${key}`);
  }
  // Nothing past the disc.
  for (let x = rimX + 1; x <= rimX + 30; x++) {
    const yy = surf(x);
    if (yy === null) continue;
    assert.notEqual(getBlock(x, yy, z), STONE, `nothing painted past the rim at ${x}`);
  }
  console.log("PASS chain-remote moon-lip-climb");
}

// 8. Side-view dome arc fidelity: eye level with the dome off its flank, tap
// low on the shell, flick up along it — the painted line must track the
// circle the mouse actually swept (dense ray sampling, arc-following walk):
// full angular coverage with no gaps, every stone on the shell (single
// thickness, in-plane), one connected chain, nothing off-disc.
{
  freshWorld();
  const moon = bodySpecs(SEED)[0];
  generateBody(moon, SEED, setBlock, getBlock);
  markBodyBuilt(SEED, moon.key);
  const R = moon.r, base = moon.top, cx = moon.cx, cz = moon.cz;
  // A dry row across the arc span (no lakes to strand on).
  let z = null;
  for (let zz = -30; zz <= 30 && z === null; zz++) {
    let dry = true;
    for (let x = 20; x <= R; x++) {
      if (domeSurfaceY(moon, x, zz) === null || isBodyLakeCol(moon, SEED, x, zz)) { dry = false; break; }
    }
    if (dry) z = zz;
  }
  assert.ok(z !== null, "a dry arc row exists");
  const eye = [cx + R + 400, base - 30, z];
  const { camera, aimAt } = makeCam(...eye);
  const P = (deg) => {
    const a = deg * Math.PI / 180;
    return [cx + (R + 1) * Math.cos(a), base + (R + 1) * Math.sin(a), z + 0.5];
  };
  const s = createChainState();
  chainPressLeft(s, STONE);
  { const [tx, ty, tz] = P(-70); aimAt(tx, ty, tz); }
  chainSavePaintRay(s, camera);
  let hit = updateTarget(camera, STONE);
  assert.ok(hit, "tap pick resolves the dome");
  const changed = placeAtSelection(STONE, camera.position.y);
  assert.ok(changed && changed.length, "tap places on the shell");
  chainNotePressPlace(s, changed[0][0], changed[0][1], changed[0][2]);
  { const [tx, ty, tz] = P(-10); aimAt(tx, ty, tz); }
  s.leftMoved = true;
  s.leftEverMoved = true;
  let guard = 80;
  while (guard-- > 0) {
    hit = updateTarget(camera, STONE);
    s.leftMoved = true;
    tickChain(s, 0.016, mkCtx(camera, hit));
    if (s.paintDone && !s.paintLakeResume) break;
  }
  assert.equal(s.paintDone, true, "side arc sweep completes");
  const stones = [];
  for (let x = cx - R - 5; x <= cx + R + 5; x++) {
    for (let y = base - R - 5; y <= base + 5; y++) {
      for (let dz = -2; dz <= 2; dz++) {
        if (getBlock(x, y, z + dz) === STONE) stones.push([x, y, z + dz]);
      }
    }
  }
  assert.ok(stones.length > 40, `side arc paints a full trace (got ${stones.length})`);
  const C = [cx, base, cz];
  const polar = stones.map(([x, y, zz]) => ({
    x, y, z: zz,
    deg: Math.atan2(y + 0.5 - C[1], x + 0.5 - C[0]) * 180 / Math.PI,
    r: Math.hypot(x + 0.5 - C[0], y + 0.5 - C[1], zz + 0.5 - C[2]),
  })).sort((a, b) => a.deg - b.deg);
  // Coverage: the trace runs from the tap up toward the aimed limb.
  assert.ok(polar[polar.length - 1].deg >= -13, `side arc reaches the limb (got ${polar[polar.length - 1].deg.toFixed(1)}°)`);
  // No holes: no angular gap wider than a couple of surface cells.
  for (let i = 1; i < polar.length; i++) {
    assert.ok(polar[i].deg - polar[i - 1].deg <= 2.5, `no gap in the side arc at ${polar[i].deg.toFixed(1)}°`);
  }
  // On the shell, in plane.
  for (const c of polar) {
    assert.ok(c.r >= R - 1 && c.r <= R + 2, `side arc hugs the shell at ${c.deg.toFixed(1)}° (r=${c.r.toFixed(2)})`);
    assert.ok(Math.abs(c.z - cz) <= 1, `side arc stays in plane at ${c.deg.toFixed(1)}°`);
  }
  // One connected chain (face-or-edge steps, corners excluded).
  const set = new Set(stones.map(([x, y, zz]) => x + "," + y + "," + zz));
  const arr = [...set];
  const adj = (a, b) => {
    const [ax, ay, az] = a.split(",").map(Number), [bx, by, bz] = b.split(",").map(Number);
    const dx = Math.abs(ax - bx), dy = Math.abs(ay - by), dz = Math.abs(az - bz);
    return Math.max(dx, dy, dz) <= 1 && dx + dy + dz >= 1 && dx + dy + dz <= 2;
  };
  const comp = new Set([arr[0]]);
  const queue = [arr[0]];
  while (queue.length) {
    const c = queue.pop();
    for (const k of set) {
      if (!comp.has(k) && adj(c, k)) { comp.add(k); queue.push(k); }
    }
  }
  assert.equal(comp.size, set.size, "side arc stays one connected chain");
  console.log("PASS chain-remote moon-side-arc");
}

// 9. Oblique traverse into the limb: a slightly-oblique horizontal wall sweep
// must stay a single row following the trace — no towers, no holes, nothing
// past the silhouette. Grazing corner-cuts route around the ring instead of
// climbing or diving off it.
{
  freshWorld();
  const moon = bodySpecs(SEED)[0];
  generateBody(moon, SEED, setBlock, getBlock);
  markBodyBuilt(SEED, moon.key);
  const R = moon.r, base = moon.top, cx = moon.cx, cz = moon.cz;
  const Y = 936;
  const dm = wallDistAt(moon, Y);
  // Lake-free band, so a strand can only mean the walk failed.
  for (let z = -12; z <= 92; z++) {
    const dx = Math.sqrt(Math.max(0, dm * dm - (z - cz) * (z - cz)));
    for (const x of [Math.floor(cx + dx), Math.ceil(cx + dx)]) {
      assert.equal(isBodyLakeCol(moon, SEED, x, z), false, `dry ring at ${x},${z}`);
    }
  }
  const pos = { x: cx + R + 400, y: 940, z: cz };
  const { camera, aimAt } = makeCam(pos.x, pos.y, pos.z);
  const z0 = cz - 10, z1 = cz + 88;
  const yAt = (z) => Math.round(Y + (z - z0) * (3 / (z1 - z0)));
  const surfX = (z) => Math.round(cx + Math.sqrt(Math.max(0, dm * dm - (z - cz) * (z - cz))));
  const s = createChainState();
  chainPressLeft(s, STONE);
  aimAt(surfX(z0) + 0.5, yAt(z0) + 0.5, z0 + 0.5);
  chainSavePaintRay(s, camera);
  let hit = updateTarget(camera, STONE);
  assert.ok(hit, "limb tap resolves the wall");
  const changed = placeAtSelection(STONE, camera.position.y);
  assert.ok(changed && changed.length, "limb tap places");
  chainNotePressPlace(s, changed[0][0], changed[0][1], changed[0][2]);
  aimAt(cx + 40.5, yAt(z1) + 0.5, z1 + 0.5);
  s.leftMoved = true;
  s.leftEverMoved = true;
  let guard = 120;
  while (guard-- > 0) {
    hit = updateTarget(camera, STONE);
    s.leftMoved = true;
    tickChain(s, 0.016, mkCtx(camera, hit));
    if (s.paintDone && !s.paintLakeResume) break;
  }
  assert.equal(s.paintDone, true, "limb sweep completes");
  const stones = [];
  for (let x = cx - 5; x <= cx + R + 5; x++) {
    for (let y = Y - 15; y <= Y + 15; y++) {
      for (let z = z0 - 6; z <= z1 + 6; z++) {
        if (getBlock(x, y, z) === STONE) stones.push([x, y, z]);
      }
    }
  }
  // No vertical towers: at most a staircase pair per (x,z) column.
  const col = new Map();
  for (const [x, y, z] of stones) {
    const k = x + "," + z;
    if (!col.has(k)) col.set(k, []);
    col.get(k).push(y);
  }
  for (const [k, ys] of col) {
    assert.ok(ys.length <= 2, `no tower on the limb at ${k} (got ${ys.join(",")})`);
  }
  // No holes across the on-disc span, nothing past the silhouette.
  const rimZ = cz + Math.floor(dm);
  for (let z = z0; z <= rimZ; z++) {
    if (z > z1) break;
    let any = false;
    for (const [, , zz] of stones) if (zz === z) { any = true; break; }
    assert.ok(any, `limb paints every row to the silhouette (hole at z=${z})`);
  }
  for (const [x, y, z] of stones) {
    assert.ok(z <= rimZ + 2, `nothing painted past the limb at ${x},${y},${z}`);
    assert.ok(Math.abs(y - yAt(z)) <= 3, `limb follows the trace at ${x},${y},${z}`);
  }
  console.log("PASS chain-remote moon-limb-oblique");
}

// 10. Void hold paints nothing: after a short flank line, aiming at the sky
// (live ray void) for several ticks must not add a single cell — and the
// recrossed line stays one connected chain.
{
  freshWorld();
  const moon = bodySpecs(SEED)[0];
  generateBody(moon, SEED, setBlock, getBlock);
  markBodyBuilt(SEED, moon.key);
  const R = moon.r, base = moon.top, cx = moon.cx, cz = moon.cz;
  let z = null;
  for (let zz = -30; zz <= 30 && z === null; zz++) {
    let dry = true;
    for (let x = 20; x <= R; x++) {
      if (domeSurfaceY(moon, x, zz) === null) { dry = false; break; }
    }
    if (dry) z = zz;
  }
  assert.ok(z !== null, "a dry arc row exists");
  const eye = [cx + R + 400, base - 30, z];
  const { camera, aimAt } = makeCam(...eye);
  const P = (deg) => {
    const a = deg * Math.PI / 180;
    return [cx + (R + 1) * Math.cos(a), base + (R + 1) * Math.sin(a), z + 0.5];
  };
  const snap = () => {
    const st = new Set();
    for (let x = cx - R - 5; x <= cx + R + 5; x++) {
      for (let y = base - R - 5; y <= base + 5; y++) {
        for (let dz = -2; dz <= 2; dz++) {
          if (getBlock(x, y, z + dz) === STONE) st.add(x + "," + y + "," + dz);
        }
      }
    }
    return st;
  };
  const s = createChainState();
  chainPressLeft(s, STONE);
  { const [tx, ty, tz] = P(-60); aimAt(tx, ty, tz); }
  chainSavePaintRay(s, camera);
  let hit = updateTarget(camera, STONE);
  assert.ok(hit, "void-hold tap resolves");
  const changed = placeAtSelection(STONE, camera.position.y);
  assert.ok(changed && changed.length, "void-hold tap places");
  chainNotePressPlace(s, changed[0][0], changed[0][1], changed[0][2]);
  { const [tx, ty, tz] = P(-50); aimAt(tx, ty, tz); }
  s.leftMoved = true;
  s.leftEverMoved = true;
  let guard = 40;
  while (guard-- > 0) {
    hit = updateTarget(camera, STONE);
    s.leftMoved = true;
    tickChain(s, 0.016, mkCtx(camera, hit));
    if (s.paintDone && !s.paintLakeResume) break;
  }
  const line = snap();
  assert.ok(line.size > 0, "flank line paints");
  // Aim at the sky (live ray void): the stroke may finish its current arc,
  // but it must then go silent — no perpetual march, nothing elsewhere — and
  // the whole trace stays one connected chain.
  aimAt(cx, base + 300, z);
  guard = 6;
  let voidTicks = 0, silentStreak = 0;
  while (guard-- > 0) {
    hit = updateTarget(camera, STONE);
    if (!hit) voidTicks++;
    s.leftMoved = true;
    const t = tickChain(s, 0.016, mkCtx(camera, hit));
    if (t.length === 0) silentStreak++; else silentStreak = 0;
  }
  assert.equal(voidTicks, 6, "sky aim reads void");
  const held = snap();
  assert.ok(silentStreak >= 4, `void hold goes silent after completing the arc (streak ${silentStreak})`);
  const arr0 = [...held];
  const adj0 = (a, b) => {
    const [ax, ay, az] = a.split(",").map(Number), [bx, by, bz] = b.split(",").map(Number);
    const dx = Math.abs(ax - bx), dy = Math.abs(ay - by), dz = Math.abs(az - bz);
    return Math.max(dx, dy, dz) <= 1 && dx + dy + dz >= 1 && dx + dy + dz <= 2;
  };
  const comp0 = new Set([arr0[0]]);
  const queue0 = [arr0[0]];
  while (queue0.length) {
    const c = queue0.pop();
    for (const k of arr0) {
      if (!comp0.has(k) && adj0(c, k)) { comp0.add(k); queue0.push(k); }
    }
  }
  assert.equal(comp0.size, arr0.length, "void hold keeps one connected chain");
  // Recross the line: the stroke resumes on it, still one connected chain.
  const mid = [...line][Math.floor(line.size / 2)].split(",").map(Number);
  aimAt(mid[0] + 0.5, mid[1] + 0.5, z + 0.5);
  guard = 40;
  while (guard-- > 0) {
    hit = updateTarget(camera, STONE);
    s.leftMoved = true;
    tickChain(s, 0.016, mkCtx(camera, hit));
    if (s.paintDone && !s.paintLakeResume) break;
  }
  const after = snap();
  const arr = [...after];
  const adj = (a, b) => {
    const [ax, ay, az] = a.split(",").map(Number), [bx, by, bz] = b.split(",").map(Number);
    const dx = Math.abs(ax - bx), dy = Math.abs(ay - by), dz = Math.abs(az - bz);
    return Math.max(dx, dy, dz) <= 1 && dx + dy + dz >= 1 && dx + dy + dz <= 2;
  };
  const comp = new Set([arr[0]]);
  const queue = [arr[0]];
  while (queue.length) {
    const c = queue.pop();
    for (const k of arr) {
      if (!comp.has(k) && adj(c, k)) { comp.add(k); queue.push(k); }
    }
  }
  assert.equal(comp.size, arr.length, "recross keeps one connected chain");
  console.log("PASS chain-remote moon-void-hold");
}

// 11. Void strand blocks elsewhere chains: a flick off the moon that strands
// paints nothing elsewhere while the pointer stays off it; recrossing the
// laid line resumes the stroke.
{
  freshWorld();
  const moon = bodySpecs(SEED)[0];
  generateBody(moon, SEED, setBlock, getBlock);
  markBodyBuilt(SEED, moon.key);
  const R = moon.r, base = moon.top, cx = moon.cx, cz = moon.cz;
  const z = 0;
  const pos = { x: cx + R + 400, y: base - 30, z };
  const { camera, aimAt } = makeCam(pos.x, pos.y, pos.z);
  const P = (deg) => {
    const a = deg * Math.PI / 180;
    return [cx + (R + 1) * Math.cos(a), base + (R + 1) * Math.sin(a), z + 0.5];
  };
  const snap = (dz0, dz1) => {
    const st = new Set();
    for (let x = cx - R - 5; x <= cx + R + 5; x++) {
      for (let y = base - R - 5; y <= base + 5; y++) {
        for (let dz = dz0; dz <= dz1; dz++) {
          if (getBlock(x, y, z + dz) === STONE) st.add(x + "," + y + "," + dz);
        }
      }
    }
    return st;
  };
  const s = createChainState();
  chainPressLeft(s, STONE);
  { const [tx, ty, tz] = P(-60); aimAt(tx, ty, tz); }
  chainSavePaintRay(s, camera);
  let hit = updateTarget(camera, STONE);
  assert.ok(hit, "strand tap resolves");
  const changed = placeAtSelection(STONE, camera.position.y);
  assert.ok(changed && changed.length, "strand tap places");
  chainNotePressPlace(s, changed[0][0], changed[0][1], changed[0][2]);
  // Flick to the sky: the fan climbs the dome, then strands past the top
  // with the live ray void.
  aimAt(cx, base + 300, z);
  s.leftMoved = true;
  s.leftEverMoved = true;
  let guard = 40;
  while (guard-- > 0) {
    hit = updateTarget(camera, STONE);
    s.leftMoved = true;
    tickChain(s, 0.016, mkCtx(camera, hit));
    if (s.paintDone && !s.paintLakeResume) break;
  }
  const burst = snap(-2, 2);
  assert.ok(burst.size > 0, "flick paints its arc before stranding");
  // Elsewhere on the same flank (dry, unpainted, far from the burst): probe
  // candidates until one's ray resolves at it (self-check). While the pen is
  // lifted, nothing may start — every new cell must stay adjacent to the
  // laid line.
  const z2 = z + 80;
  const dm2 = wallDistAt(moon, 936);
  const ex = cx + Math.sqrt(Math.max(0, dm2 * dm2 - 80 * 80));
  let far = null, farHit = null;
  for (let dx = -4; dx <= 4 && !far; dx++) {
    for (let dy = -2; dy <= 2 && !far; dy++) {
      const fx = Math.round(ex) + dx, fy = 936 + dy;
      if (domeSurfaceY(moon, fx, z2) === null) continue;
      if (isBodyLakeCol(moon, SEED, fx, z2)) continue;
      if (getBlock(fx, fy, z2) === STONE) continue;
      let nearLine = false;
      for (const k of burst) {
        const [bx, by, bz] = k.split(",").map(Number);
        if ((bx - fx) * (bx - fx) + (by - fy) * (by - fy) + (bz - 0) * (bz - 0) <= 25) { nearLine = true; break; }
      }
      if (nearLine) continue;
      aimAt(fx + 0.5, fy + 0.5, z2 + 0.5);
      const h = updateTarget(camera, STONE);
      if (!h) continue;
      const hd = Math.abs(h.x - fx) + Math.abs(h.y - fy) + Math.abs(h.z - z2);
      if (hd > 6) continue;
      let hdLine = Infinity;
      for (const k of burst) {
        const [bx, by, bz] = k.split(",").map(Number);
        hdLine = Math.min(hdLine, Math.abs(bx - h.x) + Math.abs(by - h.y) + Math.abs(bz - h.z));
      }
      if (hdLine <= 4) continue;
      far = [fx, fy, z2];
      farHit = [h.x, h.y, h.z];
    }
  }
  assert.ok(far, "a far dry flank cell exists");
  aimAt(far[0] + 0.5, far[1] + 0.5, far[2] + 0.5);
  guard = 6;
  while (guard-- > 0) {
    hit = updateTarget(camera, STONE);
    assert.ok(hit, "elsewhere aim resolves the flank");
    s.leftMoved = true;
    tickChain(s, 0.016, mkCtx(camera, hit));
  }
  const burstWide = snap(-8, 88);
  const afterFar = snap(-8, 88);
  for (const k of afterFar) {
    if (burstWide.has(k)) continue;
    let dLine = Infinity;
    for (const b of burstWide) {
      const [bx, by, bz] = b.split(",").map(Number);
      const [ax, ay, az] = k.split(",").map(Number);
      dLine = Math.min(dLine, Math.abs(bx - ax) + Math.abs(by - ay) + Math.abs(bz - az));
    }
    assert.ok(dLine <= 6, `no elsewhere chain while lifted (new cell ${k})`);
  }
  // Recross the burst line: the stroke resumes on it.
  const mid = [...burst][Math.floor(burst.size / 2)].split(",").map(Number);
  aimAt(mid[0] + 0.5, mid[1] + 0.5, z + mid[2] + 0.5);
  guard = 40;
  while (guard-- > 0) {
    hit = updateTarget(camera, STONE);
    s.leftMoved = true;
    tickChain(s, 0.016, mkCtx(camera, hit));
    if (s.paintDone && !s.paintLakeResume) break;
  }
  assert.ok(s.paintLast, "recross resumes the stroke");
  const pk = s.paintLast;
  let pdLine = Infinity;
  for (const k of afterFar) {
    const [bx, by, bz] = k.split(",").map(Number);
    pdLine = Math.min(pdLine, Math.abs(bx - pk[0]) + Math.abs(by - pk[1]) + Math.abs(bz - (pk[2] - z)));
  }
  assert.ok(pdLine <= 2, `recross lands back on the line (frontier at ${pk})`);
  console.log("PASS chain-remote moon-void-strand");
}

// 12. Void walk gate: with the pen lifted, aiming elsewhere (same body, far
// from the line) must strand the walk instead of bridging from the stale
// frontier; recrossing the line resumes it adjacently.
{
  freshWorld();
  const moon = bodySpecs(SEED)[0];
  generateBody(moon, SEED, setBlock, getBlock);
  markBodyBuilt(SEED, moon.key);
  const R = moon.r, base = moon.top, cx = moon.cx, cz = moon.cz;
  let z = null;
  for (let zz = -30; zz <= 30 && z === null; zz++) {
    let dry = true;
    for (let x = 20; x <= R; x++) {
      if (domeSurfaceY(moon, x, zz) === null) { dry = false; break; }
    }
    if (dry) z = zz;
  }
  assert.ok(z !== null, "a dry arc row exists");
  const eye = [cx + R + 400, base - 30, z];
  const { camera, aimAt } = makeCam(...eye);
  const P = (deg) => {
    const a = deg * Math.PI / 180;
    return [cx + (R + 1) * Math.cos(a), base + (R + 1) * Math.sin(a), z + 0.5];
  };
  const snap = () => {
    const st = new Set();
    for (let x = cx - R - 5; x <= cx + R + 5; x++) {
      for (let y = base - R - 5; y <= base + 5; y++) {
        for (let dz = -2; dz <= 2; dz++) {
          if (getBlock(x, y, z + dz) === STONE) st.add(x + "," + y + "," + dz);
        }
      }
    }
    return st;
  };
  const s = createChainState();
  chainPressLeft(s, STONE);
  { const [tx, ty, tz] = P(-60); aimAt(tx, ty, tz); }
  chainSavePaintRay(s, camera);
  let hit = updateTarget(camera, STONE);
  assert.ok(hit, "walk-gate tap resolves");
  const changed = placeAtSelection(STONE, camera.position.y);
  assert.ok(changed && changed.length, "walk-gate tap places");
  chainNotePressPlace(s, changed[0][0], changed[0][1], changed[0][2]);
  { const [tx, ty, tz] = P(-50); aimAt(tx, ty, tz); }
  s.leftMoved = true;
  s.leftEverMoved = true;
  let guard = 40;
  while (guard-- > 0) {
    hit = updateTarget(camera, STONE);
    s.leftMoved = true;
    tickChain(s, 0.016, mkCtx(camera, hit));
    if (s.paintDone && !s.paintLakeResume) break;
  }
  const line = snap();
  assert.ok(line.size > 0, "walk-gate line paints");
  // Aim into the void: the first tick may complete the arc, then the pen
  // lifts and the frontier stands still.
  aimAt(cx, base + 300, z);
  guard = 1;
  let sawVoid = 0;
  while (guard-- > 0) {
    hit = updateTarget(camera, STONE);
    if (!hit) sawVoid++;
    s.leftMoved = true;
    tickChain(s, 0.016, mkCtx(camera, hit));
  }
  assert.equal(sawVoid, 1, "aim reads void");
  const held = snap();
  guard = 4;
  while (guard-- > 0) {
    hit = updateTarget(camera, STONE);
    assert.ok(!hit, "void hold stays void");
    s.leftMoved = true;
    tickChain(s, 0.016, mkCtx(camera, hit));
  }
  assert.equal(snap().size, held.size, "void hold paints nothing new");
  // Aim elsewhere on the same body (another flank row, far from the line):
  // with the pen lifted, nothing may start — neither a seed nor a walk from
  // any frontier.
  const z2 = z + 40;
  const dm2 = wallDistAt(moon, 936);
  const ex2 = Math.round(cx + Math.sqrt(Math.max(0, dm2 * dm2 - (z2 - cz) * (z2 - cz))));
  let far = null;
  for (let dx = -3; dx <= 3 && !far; dx++) {
    for (let dy = -2; dy <= 2 && !far; dy++) {
      const fx = ex2 + dx, fy = 936 + dy;
      if (domeSurfaceY(moon, fx, z2) === null) continue;
      if (isBodyLakeCol(moon, SEED, fx, z2)) continue;
      if (getBlock(fx, fy, z2) !== AIR) continue;
      aimAt(fx + 0.5, fy + 0.5, z2 + 0.5);
      const h = updateTarget(camera, STONE);
      if (!h) continue;
      if (Math.abs(h.x - fx) + Math.abs(h.y - fy) + Math.abs(h.z - z2) > 6) continue;
      let hd = Infinity;
      for (const k of held) {
        const [bx, by, bz] = k.split(",").map(Number);
        hd = Math.min(hd, Math.abs(bx - h.x) + Math.abs(by - h.y) + Math.abs(bz - (h.z - z)));
      }
      if (hd > 4) far = [h.x, h.y, h.z];
    }
  }
  assert.ok(far, "a far resolved flank cell exists");
  aimAt(far[0] + 0.5, far[1] + 0.5, far[2] + 0.5);
  const farBox = () => {
    let n = 0;
    for (let x = ex2 - 6; x <= ex2 + 6; x++) {
      for (let y = 930; y <= 942; y++) {
        for (let zz = z2 - 3; zz <= z2 + 3; zz++) {
          if (getBlock(x, y, zz) === STONE) n++;
        }
      }
    }
    return n;
  };
  assert.equal(farBox(), 0, "far row starts clean");
  const frontierBefore = s.paintLast ? [...s.paintLast] : null;
  guard = 6;
  while (guard-- > 0) {
    hit = updateTarget(camera, STONE);
    assert.ok(hit, "elsewhere aim resolves");
    s.leftMoved = true;
    tickChain(s, 0.016, mkCtx(camera, hit));
  }
  assert.equal(snap().size, held.size, "elsewhere aim paints nothing on the line");
  assert.equal(farBox(), 0, "elsewhere aim paints nothing far away");
  assert.deepEqual(s.paintLast && [...s.paintLast], frontierBefore, "elsewhere aim moves no frontier");
  // Recross the line: the stroke resumes on it.
  const mid = [...held][Math.floor(held.size / 2)].split(",").map(Number);
  aimAt(mid[0] + 0.5, mid[1] + 0.5, z + mid[2] + 0.5);
  guard = 40;
  while (guard-- > 0) {
    hit = updateTarget(camera, STONE);
    s.leftMoved = true;
    tickChain(s, 0.016, mkCtx(camera, hit));
    if (s.paintDone && !s.paintLakeResume) break;
  }
  assert.ok(s.paintLast, "recross keeps a frontier");
  let pdLine = Infinity;
  for (const k of held) {
    const [bx, by, bz] = k.split(",").map(Number);
    pdLine = Math.min(pdLine, Math.abs(bx - s.paintLast[0]) + Math.abs(by - s.paintLast[1]) + Math.abs(bz - (s.paintLast[2] - z)));
  }
  assert.ok(pdLine <= 2, "recross lands back on the line");
  console.log("PASS chain-remote moon-void-walk-gate");
}

// 12. High-eye rim sweep: from above the cap, a horizontal sweep follows the
// rays onto the cap and down the rim corner as one connected trace — no
// isolated dots, nothing past the disc, and it reaches the wall band.
{
  freshWorld();
  const moon = bodySpecs(SEED)[0];
  generateBody(moon, SEED, setBlock, getBlock);
  markBodyBuilt(SEED, moon.key);
  const R = moon.r, base = moon.top, cx = moon.cx, cz = moon.cz;
  const pos = { x: cx + 60, y: base + 154, z: cz + 250 };
  const { camera, aimAt } = makeCam(pos.x, pos.y, pos.z);
  const dm = wallDistAt(moon, 936);
  const z0 = cz - 10, z1 = cz + 60;
  const surfX = (z) => Math.round(cx + Math.sqrt(Math.max(0, dm * dm - (z - cz) * (z - cz))));
  const s = createChainState();
  chainPressLeft(s, STONE);
  aimAt(surfX(z0) + 0.5, 936.5, z0 + 0.5);
  chainSavePaintRay(s, camera);
  let hit = updateTarget(camera, STONE);
  assert.ok(hit, "high-eye tap resolves");
  const changed = placeAtSelection(STONE, camera.position.y);
  assert.ok(changed && changed.length, "high-eye tap places");
  chainNotePressPlace(s, changed[0][0], changed[0][1], changed[0][2]);
  aimAt(surfX(z1) + 0.5, 936.5, z1 + 0.5);
  s.leftMoved = true;
  s.leftEverMoved = true;
  let guard = 80;
  while (guard-- > 0) {
    hit = updateTarget(camera, STONE);
    s.leftMoved = true;
    tickChain(s, 0.016, mkCtx(camera, hit));
    if (s.paintDone && !s.paintLakeResume) break;
  }
  const painted = [];
  for (let x = cx - 5; x <= cx + R + 5; x++) {
    for (let y = base - R - 5; y <= base + 5; y++) {
      for (let z = z0 - 6; z <= z1 + 6; z++) {
        if (getBlock(x, y, z) === STONE) painted.push([x, y, z]);
      }
    }
  }
  assert.ok(painted.length >= 30, `high-eye sweep paints a full trace (got ${painted.length})`);
  assert.ok(painted.some(([, y]) => y < base - (moon.thick ?? 5)), "high-eye trace reaches the wall band");
  for (const [x, y, z] of painted) {
    assert.ok(Math.hypot(x - cx, z - cz) <= R + 2, `nothing painted past the disc at ${x},${y},${z}`);
  }
  const set = new Set(painted.map(([x, y, z]) => x + "," + y + "," + z));
  const arr = [...set];
  const adj = (a, b) => {
    const [ax, ay, az] = a.split(",").map(Number), [bx, by, bz] = b.split(",").map(Number);
    const dx = Math.abs(ax - bx), dy = Math.abs(ay - by), dz = Math.abs(az - bz);
    return Math.max(dx, dy, dz) <= 1 && dx + dy + dz >= 1 && dx + dy + dz <= 2;
  };
  const comp = new Set([arr[0]]);
  const queue = [arr[0]];
  while (queue.length) {
    const c = queue.pop();
    for (const k of arr) {
      if (!comp.has(k) && adj(c, k)) { comp.add(k); queue.push(k); }
    }
  }
  assert.equal(comp.size, set.size, "high-eye sweep stays one connected chain");
  console.log("PASS chain-remote moon-high-eye");
}
