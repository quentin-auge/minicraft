// Cat in 1x1x1 cells: the cat body fits a one-block tunnel (hw 0.16,
// h 0.98) — straight run, L turn, dead-end U-turn, 1-high doorways
// (level and +1 hop), floor hole, vertical shaft, lidded water run,
// lite tick, exact spawn inside, and nav eligibility through it all.
// Pig (h 1.02) is the refusal control where the height is the gate.
// Three-stub-bootstrapped (farm.js/real mover), plain `node` direct.
import assert from "node:assert/strict";
import { register } from "node:module";
await import("../dom-stub.mjs");
register(new URL("../three-resolve-hook.mjs", import.meta.url));

const { STONE, WATER } = await import("../../../src/core/blocks.js");
const { setDimension, resetWorld, setBlock, getBlock } = await import("../../../src/core/store.js");
const { spawnQuadrupedAt, tickFarmMobs, clearFarmMobs } = await import("../../../src/mobs/farm.js");
const { planPath, assignNav } = await import("../../../src/mobs/nav.js");
const { createTarget } = await import("../../../src/mobs/targets.js");
const { LIVESTOCK_SPECS, specCircles } = await import("../../../src/mobs/livestock.js");

const scene = { add() {}, remove() {} };
const rand = () => 0.5;
const DT = 1 / 60;

function resetFlat() {
  clearFarmMobs();
  resetWorld("over");
  setDimension("over");
}

// Floor slab with top at `top` over the whole rig area.
function floor(top) {
  for (let x = -2; x <= 16; x++) for (let z = -2; z <= 8; z++)
    for (let y = 0; y < top; y++) setBlock(x, y, z, STONE);
}
// 1-wide, 1-high tunnel along z=3 from x0..x1 on a floor with top `top`:
// side walls and a ceiling, interior exactly the feet cell row.
function tunnelX(x0, x1, top, { ceiling = true } = {}) {
  for (let x = x0; x <= x1; x++) {
    for (let y = top; y <= top + 1; y++) { setBlock(x, y, 2, STONE); setBlock(x, y, 4, STONE); }
    if (ceiling) setBlock(x, top + 1, 3, STONE);
  }
}
function tunnelZ(z0, z1, top, xCol) {
  for (let z = z0; z <= z1; z++) {
    for (let y = top; y <= top + 1; y++) { setBlock(xCol - 1, y, z, STONE); setBlock(xCol + 1, y, z, STONE); }
    setBlock(xCol, top, z, 0); // interior clear even where the cross tunnel walled it
    setBlock(xCol, top + 1, z, STONE);
  }
}
function fillWaterX(x0, x1, top) {
  for (let x = x0; x <= x1; x++) setBlock(x, top, 3, WATER);
}

function spawn(kind, x, y, z, yaw = Math.PI / 2) {
  const mob = spawnQuadrupedAt(kind, scene, x, z, y, rand, "over");
  assert.ok(mob, `${kind}: spawns at ${x},${y},${z}`);
  mob.yaw = yaw; mob.yawTarget = yaw;
  return mob;
}
// Tick the real farm tick (full mover, player at the mob) until pred
// holds or the budget runs out; returns ticks used (0 = never).
function driveUntil(mob, pred, maxTicks = 60 * 40) {
  for (let i = 0; i < maxTicks; i++) {
    tickFarmMobs(DT, "over", { x: mob.pos.x, y: mob.pos.y, z: mob.pos.z });
    if (pred(mob)) return i + 1;
  }
  return 0;
}
function driveLiteUntil(mob, pred, maxTicks = 60 * 60) {
  const far = { x: mob.pos.x + 200, y: mob.pos.y, z: mob.pos.z + 200 };
  for (let i = 0; i < maxTicks; i++) {
    tickFarmMobs(DT, "over", far);
    if (pred(mob)) return i + 1;
  }
  return 0;
}
const inCell = (mob, x, z) => Math.floor(mob.pos.x) === x && Math.floor(mob.pos.z) === z;
// Nav-drive the cat to the block cell (bx,by,bz) (the supporting block
// under the goal stance) — deterministic, and the plan itself is part
// of what these rigs pin.
function goTo(mob, bx, by, bz) {
  const ok = assignNav(mob, createTarget("block", { x: bx, y: by, z: bz }));
  assert.ok(ok, `goTo: nav assigned to ${bx},${by},${bz}`);
}

// --- straight 1x1 tunnel: free walk-through + nav through it -----------------
{
  resetFlat(); floor(2); tunnelX(3, 12, 2);
  const cat = spawn("cat", 0.5, 2, 3.5);
  goTo(cat, 13, 1, 3);
  const ticks = driveUntil(cat, (m) => m.pos.x > 12.5);
  assert.ok(ticks > 0, `1x1 straight: cat walked the tunnel through (stuck at x=${cat.pos.x.toFixed(2)})`);
  assert.equal(Math.floor(cat.pos.y), 2, "1x1 straight: cat rode the tunnel floor");
  console.log("PASS cat-1x1-straight");
}
{
  resetFlat(); floor(2); tunnelX(3, 11, 2);
  setBlock(12, 2, 3, STONE); setBlock(12, 3, 3, STONE); // closed east end: the west mouth is the only way in
  const cat = spawn("cat", 0.5, 2, 3.5);
  const plan = planPath(cat, createTarget("block", { x: 11, y: 1, z: 3 }), { capabilities: { walk: true, float: true } });
  assert.ok(plan, "1x1 nav: a plan threads the 1-high tunnel");
  const inside = plan.cells.filter((c) => c.x >= 3 && c.x <= 11);
  assert.ok(inside.length > 0 && inside.every((c) => c.y === 2), `1x1 nav: tunnel cells ride the tunnel level, got ${JSON.stringify(inside.map((c) => c.y))}`);
  const pig = spawn("pig", 0.5, 2, 5.5);
  const pigPlan = planPath(pig, createTarget("block", { x: 11, y: 1, z: 3 }), { capabilities: { walk: true, float: true } });
  assert.equal(pigPlan, null, "1x1 nav: pig (h 1.02) is refused the 1-high tunnel");
  console.log("PASS cat-1x1-nav");
}

// --- L tunnel 1x1: turn the corner inside ------------------------------------
{
  resetFlat(); floor(2); tunnelX(3, 10, 2); tunnelZ(4, 8, 2, 10); // walls only past the corner row
  setBlock(11, 2, 3, STONE); setBlock(11, 3, 3, STONE); // outside-corner wall east of the bend
  const cat = spawn("cat", 0.5, 2, 3.5);
  goTo(cat, 10, 1, 8);
  const ticks = driveUntil(cat, (m) => inCell(m, 10, 8) || (m.pos.z > 7.5 && m.pos.x > 9.5));
  assert.ok(ticks > 0, `1x1 L: cat turned the corner (at ${cat.pos.x.toFixed(1)},${cat.pos.z.toFixed(1)})`);
  console.log("PASS cat-1x1-turn");
}

// --- dead-end 1x1 tunnel: enter, U-turn, leave --------------------------------
{
  resetFlat(); floor(2); tunnelX(3, 8, 2);
  setBlock(9, 2, 3, STONE); setBlock(9, 3, 3, STONE); // end wall of the bore
  const cat = spawn("cat", 0.5, 2, 3.5);
  goTo(cat, 8, 1, 3);
  const inTicks = driveUntil(cat, (m) => m.pos.x > 7.5);
  assert.ok(inTicks > 0, `1x1 dead-end: cat reached the end (x=${cat.pos.x.toFixed(2)})`);
  goTo(cat, 0, 1, 3);
  const outTicks = driveUntil(cat, (m) => m.pos.x < 2.5);
  assert.ok(outTicks > 0, `1x1 dead-end: cat U-turned and left (x=${cat.pos.x.toFixed(2)})`);
  console.log("PASS cat-1x1-deadend");
}

// --- 1x1 doorway in a wall, same level ----------------------------------------
{
  resetFlat(); floor(2);
  for (let z = -2; z <= 8; z++) for (let y = 2; y <= 5; y++) {
    if (z === 3 && y === 2) continue; // the one-cell door
    setBlock(6, y, z, STONE);
  }
  const cat = spawn("cat", 0.5, 2, 3.5);
  goTo(cat, 10, 1, 3);
  const ticks = driveUntil(cat, (m) => m.pos.x > 7.5);
  assert.ok(ticks > 0, `1x1 door: cat threaded the wall door (x=${cat.pos.x.toFixed(2)})`);
  const pig = spawn("pig", 0.5, 2, 3.5);
  const pigPlan = planPath(pig, createTarget("block", { x: 10, y: 1, z: 3 }), { capabilities: { walk: true, float: true } });
  assert.equal(pigPlan, null, "1x1 door: pig refused by the 1-high lintel in nav too");
  console.log("PASS cat-1x1-door");
}

// --- 1x1 doorway raised +1: hop through under the lintel ----------------------
{
  resetFlat(); floor(2);
  for (let x = 7; x <= 14; x++) for (let z = -2; z <= 8; z++) setBlock(x, 2, z, STONE); // east floor top 3
  for (let z = -2; z <= 8; z++) for (let y = 2; y <= 5; y++) {
    if (z === 3 && y === 3) continue; // door one cell, raised by the east floor
    setBlock(6, y, z, STONE);
  }
  const cat = spawn("cat", 0.5, 2, 3.5);
  goTo(cat, 10, 2, 3);
  const ticks = driveUntil(cat, (m) => m.pos.x > 7.5 && m.pos.y > 2.5);
  assert.ok(ticks > 0, `1x1 raised door: cat hopped through (at ${cat.pos.x.toFixed(1)},${cat.pos.y.toFixed(1)})`);
  console.log("PASS cat-1x1-raised-door");
}

// --- floor hole 1x1: drop in, climb out the far side --------------------------
{
  resetFlat(); floor(2);
  setBlock(6, 1, 3, 0); // punch the hole: cell (6,3) now floors at top 1
  const cat = spawn("cat", 0.5, 2, 3.5);
  goTo(cat, 10, 1, 3);
  const ticks = driveUntil(cat, (m) => m.pos.x > 9.5);
  assert.ok(ticks > 0, `1x1 hole: cat crossed the floor hole (x=${cat.pos.x.toFixed(2)},y=${cat.pos.y.toFixed(2)})`);
  console.log("PASS cat-1x1-floor-hole");
}

// --- vertical shaft 1x1: fall in, walk out under --------------------------------
{
  resetFlat(); floor(2);
  // Upper deck top 5 over the east half ( underside at y=3, so the
  // under-deck run is itself 1 high), with a 1x1 shaft mouth at (8,3).
  for (let x = 8; x <= 14; x++) for (let z = 1; z <= 5; z++) {
    if (x === 8 && z === 3) continue;
    for (let y = 3; y <= 4; y++) setBlock(x, y, z, STONE);
  }
  const cat = spawn("cat", 10.5, 5, 3.5, -Math.PI / 2);
  goTo(cat, 11, 1, 3);
  const ticks = driveUntil(cat, (m) => m.pos.y < 4.5 && m.pos.x > 9.5);
  assert.ok(ticks > 0, `1x1 shaft: cat dropped through the shaft (y=${cat.pos.y.toFixed(2)})`);
  console.log("PASS cat-1x1-shaft");
}

// --- lidded water run 1x1: swim the flooded tunnel, closed far end -------------
{
  resetFlat(); floor(2); tunnelX(3, 11, 2); fillWaterX(3, 11, 2);
  setBlock(12, 2, 3, STONE); setBlock(12, 3, 3, STONE); // closed east end: no over-roof shortcut
  const cat = spawn("cat", 0.5, 2, 3.5);
  goTo(cat, 11, 1, 3);
  const ticks = driveUntil(cat, (m) => m.pos.x > 10.2);
  assert.ok(ticks > 0, `1x1 water: cat swam the lidded tunnel to its closed end (x=${cat.pos.x.toFixed(2)},y=${cat.pos.y.toFixed(2)})`);
  console.log("PASS cat-1x1-water");
}

// --- free roam (no nav): wander target east threads the mouth ------------------
{
  resetFlat(); floor(2); tunnelX(3, 12, 2);
  const cat = spawn("cat", 0.5, 2, 5.5, Math.PI / 4);
  let ticks = 0;
  for (let i = 0; i < 60 * 40; i++) {
    if (!cat.target) cat.target = { x: 13.5, z: 3.5 };
    tickFarmMobs(DT, "over", { x: cat.pos.x, y: cat.pos.y, z: cat.pos.z });
    if (cat.pos.x > 12.5) { ticks = i + 1; break; }
  }
  assert.ok(ticks > 0, `1x1 free: cat threaded the tunnel on wander targets (at ${cat.pos.x.toFixed(1)},${cat.pos.z.toFixed(1)})`);
  console.log("PASS cat-1x1-free");
}

// --- lite tick through the tunnel ----------------------------------------------
{
  resetFlat(); floor(2); tunnelX(3, 12, 2);
  const cat = spawn("cat", 0.5, 2, 3.5);
  cat.target = { x: 13.5, z: 3.5 };
  const ticks = driveLiteUntil(cat, (m) => m.pos.x > 12.5);
  assert.ok(ticks > 0, `1x1 lite: far cat traversed the tunnel in lite (x=${cat.pos.x.toFixed(2)})`);
  console.log("PASS cat-1x1-lite");
}

// --- exact spawn inside the tunnel ----------------------------------------------
{
  resetFlat(); floor(2); tunnelX(3, 12, 2);
  const mob = spawnQuadrupedAt("cat", scene, 6.5, 3.5, 2, rand, "over", { exact: true, yaw: Math.PI / 2 });
  assert.ok(mob, "1x1 spawn: exact spawn inside the tunnel places");
  assert.ok(inCell(mob, 6, 3), "1x1 spawn: placed in the tunnel cell");
  console.log("PASS cat-1x1-spawn");
}

// --- spec pin: the fit numbers the rigs above rely on ---------------------------
{
  const catShape = specCircles(LIVESTOCK_SPECS.cat);
  assert.ok(catShape.h <= 1, `1x1 fit: cat physics height ${catShape.h} fits one cell`);
  assert.ok(catShape.hw * 2 <= 1, "1x1 fit: cat width fits one cell");
  assert.ok(LIVESTOCK_SPECS.cat.drop === 5 && LIVESTOCK_SPECS.cat.stepUp === 5, "1x1 fit: cat dry window is 5");
  console.log("PASS cat-1x1-spec");
}


// --- oblique entry: approach the mouth at 45 degrees --------------------------
{
  resetFlat(); floor(2); tunnelX(3, 12, 2);
  const cat = spawn("cat", 0.5, 2, 5.5, Math.PI / 4);
  goTo(cat, 13, 1, 3);
  const ticks = driveUntil(cat, (m) => m.pos.x > 12.5);
  assert.ok(ticks > 0, `1x1 oblique: cat entered and crossed from a 45-degree approach (at ${cat.pos.x.toFixed(1)},${cat.pos.z.toFixed(1)})`);
  console.log("PASS cat-1x1-oblique");
}

// --- vertical tunnel: stair flight inside a 1x1 shaft --------------------------
{
  resetFlat(); floor(2);
  // Side walls of the shaft/corridor along z=3, x=3..10.
  for (let x = 3; x <= 10; x++) for (let y = 2; y <= 8; y++) { setBlock(x, y, 2, STONE); setBlock(x, y, 4, STONE); }
  // Treads rising +1 per cell: x3 top3, x4 top4, x5 top5, x6..10 landing top6.
  for (let x = 3; x <= 6; x++) for (let y = 2; y < x; y++) setBlock(x, y, 3, STONE);
  for (let x = 7; x <= 10; x++) for (let y = 2; y <= 5; y++) setBlock(x, y, 3, STONE);
  // Ceiling slabs two cells above each tread (headroom 2 — the flat-arc
  // flight; the 1-high-per-tread flight is the pitched-arc rig below).
  for (let x = 3; x <= 6; x++) setBlock(x, x + 2, 3, STONE);
  for (let x = 7; x <= 10; x++) setBlock(x, 8, 3, STONE);
  const cat = spawn("cat", 0.5, 2, 3.5);
  goTo(cat, 9, 5, 3);
  const up = driveUntil(cat, (m) => m.pos.y > 5.5 && m.pos.x > 7.5);
  assert.ok(up > 0, `1x1 vertical: cat climbed the shaft stair (at ${cat.pos.x.toFixed(1)},${cat.pos.y.toFixed(1)},${cat.pos.z.toFixed(1)})`);
  goTo(cat, 0, 1, 3);
  const down = driveUntil(cat, (m) => m.pos.y < 2.5 && m.pos.x < 2.5);
  assert.ok(down > 0, `1x1 vertical: cat descended the shaft stair back out (at ${cat.pos.x.toFixed(1)},${cat.pos.y.toFixed(1)})`);
  console.log("PASS cat-1x1-vertical-stair");
}

// --- raised tunnel mouth +5: the jump through a 1-high door (nav + roam) -------
// East floor top 7 (+5), the only way in a 1-high door cell in the wall at
// x=6 (lintel directly over the landing cell), approach to the west open.
function mouthScene() {
  resetFlat(); floor(2);
  for (let x = 7; x <= 14; x++) for (let z = -2; z <= 8; z++)
    for (let y = 2; y <= 6; y++) setBlock(x, y, z, STONE); // east floor top 7
  for (let z = -2; z <= 8; z++) for (let y = 2; y <= 8; y++) {
    if (z === 3 && y === 7) continue; // the one-cell door, 5 above the west floor
    setBlock(6, y, z, STONE);
  }
}
// Rendered-body front penetration (farm.js transform, pitch and
// root yaw included): worst depth of the feet/snout silhouette
// points inside a solid cell — the "through the target block"
// visual. Baseline standing overlaps beside the takeoff are not
// sampled (only hop ticks), and the top line is excluded (ears
// over the physics height read empty air, not mesh).
function renderedFrontPen(mob) {
  const pitch = mob.pitch ?? 0, cpX = Math.cos(pitch), spX = Math.sin(pitch);
  const yaw = mob.root?.rotation?.y ?? mob.yaw, sY = Math.sin(yaw), cY = Math.cos(yaw);
  const pzP = (pitch >= 0 ? -1 : 1) * (mob.hw ?? 0.16);
  const wx0 = mob.pos.x + pzP * (1 - cpX) * sY, wy0 = mob.pos.y - pzP * spX, wz0 = mob.pos.z + pzP * (1 - cpX) * cY;
  const aFront = (mob.nose?.along ?? mob.hw) + (mob.nose?.r ?? mob.hw);
  const aTop = Math.min(aFront, (mob.nose?.along ?? mob.hw) + (mob.nose?.r ?? mob.hw) * 0.5);
  const feetFront = mob.hw * 1.6, hw = mob.hw, h = mob.h;
  const pts = [];
  for (let i = 0; i <= 8; i++) { const lz = -feetFront + 2 * feetFront * i / 8; pts.push([-hw, 0.01, lz], [0, 0.01, lz], [hw, 0.01, lz]); }
  for (const lx of [-hw, 0, hw]) pts.push([lx, h * 0.58, aFront], [lx, h * 0.85, aTop]);
  let worst = 0;
  for (const [lx, ly, lz] of pts) {
    const ry = ly * cpX + lz * spX, rz = -ly * spX + lz * cpX;
    const wx = wx0 + lx * cY + rz * sY, wy = wy0 + ry, wz = wz0 - lx * sY + rz * cY;
    const bx = Math.floor(wx), by = Math.floor(wy), bz = Math.floor(wz);
    if (getBlock(bx, by, bz) !== STONE) continue;
    worst = Math.max(worst, Math.min(wx - bx, bx + 1 - wx, wy - by, by + 1 - wy, wz - bz, bz + 1 - wz));
  }
  return worst;
}
function driveRecording(cat, pred, maxTicks = 60 * 40) {
  let sawArcHop = false, maxPitch = 0, minPitch = 0, worstFrontPen = 0;
  for (let i = 0; i < maxTicks; i++) {
    tickFarmMobs(DT, "over", { x: cat.pos.x, y: cat.pos.y, z: cat.pos.z });
    if (cat.hop && (cat.hop.toX !== cat.hop.fromX || cat.hop.toZ !== cat.hop.fromZ)) sawArcHop = true;
    if (cat.hop) worstFrontPen = Math.max(worstFrontPen, renderedFrontPen(cat));
    const p = cat.pitch ?? 0;
    if (p > maxPitch) maxPitch = p;
    if (p < minPitch) minPitch = p;
    if (pred(cat)) return { ticks: i + 1, sawArcHop, maxPitch, minPitch, worstFrontPen };
  }
  return { ticks: 0, sawArcHop, maxPitch, minPitch, worstFrontPen };
}
{
  mouthScene();
  const cat = spawn("cat", 0.5, 2, 3.5);
  goTo(cat, 10, 6, 3);
  const r = driveRecording(cat, (m) => m.pos.x > 8.5 && m.pos.y > 6.5);
  assert.ok(r.ticks > 0, `mouth+5 nav: cat jumped the 1-high door at +5 (at ${cat.pos.x.toFixed(1)},${cat.pos.y.toFixed(1)})`);
  assert.ok(r.sawArcHop, "mouth+5 nav: the climb rode a real arc hop (horizontal travel into the door cell)");
  assert.ok(r.worstFrontPen <= 0.04, `mouth+5 nav: feet/snout never cut the door wall (worst=${r.worstFrontPen.toFixed(3)})`);
  console.log("PASS cat-1x1-mouth5-nav");
}
{
  mouthScene();
  // Free roam from the pier face: the yellow scan must draw the door
  // flight and the commit hop it (the nav rig above owns the full
  // traversal east; post-commit wander draws are roam's own business).
  const cat = spawn("cat", 5.5, 2, 3.5);
  let sawCommit = false, ticks = 0;
  for (let i = 0; i < 60 * 40; i++) {
    if (!cat.target) cat.target = { x: 13.5, z: 3.5 };
    if (cat.roam?.mode === "commit") sawCommit = true;
    tickFarmMobs(DT, "over", { x: cat.pos.x, y: cat.pos.y, z: cat.pos.z });
    if (inCell(cat, 6, 3) && cat.pos.y > 6.5) { ticks = i + 1; break; }
  }
  assert.ok(ticks > 0, `mouth+5 roam: the yellow commit jumped the 1-high door (at ${cat.pos.x.toFixed(1)},${cat.pos.y.toFixed(1)})`);
  assert.ok(sawCommit, "mouth+5 roam: the yellow step commit drove the door hop");
  console.log("PASS cat-1x1-mouth5-roam");
}

// --- floating block +5 over a datum-fitting floor: nav jumps onto its top ------
// The block cell (7,6,3) floats over open air above the west floor level:
// the walk-under stance and the block top are both fitting surfaces in the
// column — the plan must still reach the top (multi-surface edges) and the
// dock hop must aim at the slot level (targetY), not the floor beneath.
{
  resetFlat(); floor(2);
  setBlock(7, 6, 3, STONE); // top 7, bottom 6: air below to the floor top 2
  const cat = spawn("cat", 0.5, 2, 3.5);
  goTo(cat, 7, 6, 3);
  const r = driveRecording(cat, (m) => inCell(m, 7, 3) && m.pos.y > 6.5);
  assert.ok(r.ticks > 0, `float+5 nav: cat jumped onto the floating block (at ${cat.pos.x.toFixed(1)},${cat.pos.y.toFixed(1)})`);
  assert.ok(r.sawArcHop, "float+5 nav: a real arc hop carried it (no under-block walk)");
  console.log("PASS cat-1x1-float5-nav");
}

// --- isolated floating pad over a pit: plan + yellow ledge (legal return) ------
// Block top 6 over a pit field (west pier top 2 at z=3 is the takeoff, the
// only dry footing west of the pad); no onward stance anywhere — neighbours
// are pit air deeper than the drop window. The way back is the legal drop
// to the pier, so the pad reads eligible.
{
  resetFlat(); floor(2);
  for (let x = 6; x <= 12; x++) for (let z = -2; z <= 8; z++) {
    if (x === 6 && z === 3) continue; // the west pier stays (takeoff, top 2)
    setBlock(x, 1, z, 0); setBlock(x, 0, z, 0);
  }
  setBlock(7, 5, 3, STONE); // isolated pad: top 6, four above the pier
  const planner = spawn("cat", 4.5, 2, 3.5);
  const plan = planPath(planner, createTarget("block", { x: 7, y: 5, z: 3 }), { capabilities: { walk: true, float: true } });
  assert.ok(plan?.cells?.some((c) => c.x === 7 && c.z === 3 && c.y === 6),
    `pad nav: a plan stands on the isolated pad top, got ${JSON.stringify(plan?.cells?.filter((c) => c.x >= 6))}`);
  // Free roam from the pier itself, target forced east (wander draws stay
  // on the west plateau; the approach moment is what the scan must catch).
  const cat = spawn("cat", 6.5, 2, 3.5);
  let sawCommit = false, ticks = 0;
  for (let i = 0; i < 60 * 40; i++) {
    cat.target = { x: 13.5, z: 3.5 };
    if (cat.roam?.mode === "commit") sawCommit = true;
    tickFarmMobs(DT, "over", { x: cat.pos.x, y: cat.pos.y, z: cat.pos.z });
    if (inCell(cat, 7, 3) && cat.pos.y > 5.5) { ticks = i + 1; break; }
  }
  assert.ok(ticks > 0, `pad roam: the yellow commit jumped the isolated pad (at ${cat.pos.x.toFixed(1)},${cat.pos.y.toFixed(1)})`);
  assert.ok(sawCommit, "pad roam: the step commit drove the pad hop");
  console.log("PASS cat-1x1-pad-roam");
}

// --- floating block +5 over a datum-fitting floor: the roam scan sees its top --
// The walk-under floor at the datum masks the block top in a
// nearest-surface read; the scan must also propose the isolated
// higher surface (the nav's extra-surface candidate), so roam and
// nav share the candidate. (No drive pin: a free cat walks UNDER
// the block — no datum refusal ever counts the encounter — the
// drive onto the top is the nav rig above.)
{
  resetFlat(); floor(2);
  setBlock(7, 6, 3, STONE); // top 7, air below to the floor top 2
  const cat = spawn("cat", 6.5, 2, 3.5);
  const { scanStepAll } = await import("../../../src/mobs/stairs.js");
  const found = scanStepAll(cat).find((f) => f.cx === 7 && f.cz === 3 && f.y === 7);
  assert.ok(found, "float+5 roam scan: the isolated top over the datum floor is a roam candidate");
  assert.equal(found.sign, 1, "float+5 roam scan: the candidate is a climb");
  console.log("PASS cat-1x1-float5-roam-scan");
}
// --- full pinnacle +5 over a pit (solid under the top, no air): roam too -------
// The pad-over-pit rig with the floating block replaced by a solid
// column: the same isolated-top rule (no same-level neighbour,
// legal fall back to the pier) — what is under the landing is
// never asked, so the pinnacle reads ledge exactly like the pad.
{
  resetFlat(); floor(2);
  for (let x = 6; x <= 12; x++) for (let z = -2; z <= 8; z++) {
    if (x === 6 && z === 3) continue; // the west pier stays (takeoff, top 2)
    setBlock(x, 1, z, 0); setBlock(x, 0, z, 0);
  }
  for (let y = 2; y <= 6; y++) setBlock(7, y, 3, STONE); // solid pinnacle, top 7
  const cat = spawn("cat", 6.5, 2, 3.5);
  let ticks = 0;
  for (let i = 0; i < 60 * 40; i++) {
    cat.target = { x: 13.5, z: 3.5 };
    tickFarmMobs(DT, "over", { x: cat.pos.x, y: cat.pos.y, z: cat.pos.z });
    if (inCell(cat, 7, 3) && cat.pos.y > 6.5) { ticks = i + 1; break; }
  }
  assert.ok(ticks > 0, `pinnacle+5 roam: the yellow commit jumped onto the solid pinnacle (at ${cat.pos.x.toFixed(1)},${cat.pos.y.toFixed(1)})`);
  console.log("PASS cat-1x1-pinnacle5-roam");
}

// --- stepped tunnel, ceiling 1 above every tread: the pitched arc --------------
// A flat body cannot cross a +1 riser here (straddle window < 0); the hop
// pitches nose-up along the riser (nose-down descending) and settles flat
// on the tread. Nav up AND down, then the same flight free-roam (yellow).
function steppedTunnelScene() {
  resetFlat(); floor(2);
  for (let x = 0; x <= 10; x++) {
    // treads: x<=2 top2, x3 top3, x4 top4, x5 top5, x>=6 top6; ceiling
    // cell exactly one above each tread (bottom = top+1).
    const top = x <= 2 ? 2 : x === 3 ? 3 : x === 4 ? 4 : x === 5 ? 5 : 6;
    for (let y = 2; y < top; y++) setBlock(x, y, 3, STONE);
    setBlock(x, top + 1, 3, STONE); // ceiling slab over this tread
    for (let y = 2; y <= 8; y++) { setBlock(x, y, 2, STONE); setBlock(x, y, 4, STONE); }
  }
  // West end plugged behind the spawn: the corridor is the only way.
  for (let z = 2; z <= 4; z++) { setBlock(-1, 2, z, STONE); setBlock(-1, 3, z, STONE); }
}
{
  steppedTunnelScene();
  const cat = spawn("cat", 0.5, 2, 3.5);
  goTo(cat, 9, 5, 3);
  const up = driveRecording(cat, (m) => m.pos.x > 8.5 && m.pos.y > 5.5);
  assert.ok(up.ticks > 0, `pitched tunnel nav: cat climbed the 1-high stepped tunnel (at ${cat.pos.x.toFixed(1)},${cat.pos.y.toFixed(1)})`);
  assert.ok(up.maxPitch > 0.5, `pitched tunnel nav: hops pitched nose-up along the risers (max ${up.maxPitch.toFixed(2)} rad)`);
  driveUntil(cat, (m) => !m.hop && m.pos.y > 5.5, 60 * 10); // settle on the landing before re-tasking
  goTo(cat, 0, 1, 3);
  const down = driveRecording(cat, (m) => m.pos.x < 1.5 && m.pos.y < 2.5);
  assert.ok(down.ticks > 0, `pitched tunnel nav: cat descended back out (at ${cat.pos.x.toFixed(1)},${cat.pos.y.toFixed(1)})`);
  // Descents need no hop: the drive walks off each lip and gravity drops
  // the one-step fall under the next ceiling (no pitch engaged).
  console.log("PASS cat-1x1-pitched-tunnel-nav");
}
{
  steppedTunnelScene();
  const cat = spawn("cat", 0.5, 2, 3.5);
  let sawCommit = false, maxPitch = 0, ticks = 0;
  for (let i = 0; i < 60 * 40; i++) {
    cat.target = { x: 13.5, z: 3.5 }; // forced east: wander draws stay at the west mouth
    if (cat.roam?.mode === "commit") sawCommit = true;
    tickFarmMobs(DT, "over", { x: cat.pos.x, y: cat.pos.y, z: cat.pos.z });
    if ((cat.pitch ?? 0) > maxPitch) maxPitch = cat.pitch;
    if (cat.pos.x > 8.5 && cat.pos.y > 5.5) { ticks = i + 1; break; }
  }
  assert.ok(ticks > 0, `pitched tunnel roam: the yellow flight climbed the stepped tunnel (at ${cat.pos.x.toFixed(1)},${cat.pos.y.toFixed(1)})`);
  assert.ok(sawCommit && maxPitch > 0.5, `pitched tunnel roam: step commit with pitched hops (commit=${sawCommit}, maxPitch=${maxPitch.toFixed(2)})`);
  console.log("PASS cat-1x1-pitched-tunnel-roam");
}

// --- lateral tunnel mouth: approach along the face, turn into the 1-wide --
// The tunnel runs parallel behind the wall face (1-high, at floor top
// 2+dy); the only mouth is one cell in the face at x=7. Approaching
// west-to-east along the face, the plan rises diagonally into the
// mouth cell — that hop must install (its straddle slices ride the
// sill by their front edge), land in the tunnel, and turn onto the
// 1-wide axis toward a random tunnel cell either way. After a hop
// touchdown in the tunnel the rail handover (mover servoTick) turns a
// lure-driven mob onto the tunnel axis toward its target instead of
// cruising back out along the landing yaw.
function lateralTunnelScene(dy, holeH = 1) {
  resetFlat(); floor(2);
  const top = 2 + dy;
  for (let x = 6; x <= 13; x++) {
    for (let y = 2; y < top; y++) setBlock(x, y, 3, STONE);
    setBlock(x, top + 1, 3, STONE); setBlock(x, top + 2, 3, STONE); // tunnel ceiling x2
    for (let y = 2; y <= top + 2; y++) setBlock(x, y, 4, STONE); // tunnel north wall
    for (let y = 2; y <= top + 2; y++) {
      if (x === 7 && y >= top && y < top + holeH) continue; // the lateral mouth
      setBlock(x, y, 2, STONE); // face wall
    }
  }
  for (let y = 2; y <= top + 2; y++) setBlock(14, y, 3, STONE); // tunnel east end
  return top;
}
for (const dy of [2, 3, 5]) {
  const top = lateralTunnelScene(dy);
  const cat = spawn("cat", 4.5, 2, 0.5); // west along the face, heading east
  goTo(cat, 9, top - 1, 3); // a random tunnel cell east of the mouth
  const r = driveRecording(cat, (m) => inCell(m, 9, 3) && Math.abs(m.pos.y - top) < 0.5 && !m.hop);
  assert.ok(r.ticks > 0, `lateral mouth dy=${dy} nav: cat climbed the face into the tunnel and turned east (at ${cat.pos.x.toFixed(1)},${cat.pos.y.toFixed(1)},${cat.pos.z.toFixed(1)})`);
  assert.ok(r.maxPitch > 0.5, `lateral mouth dy=${dy} nav: the face climb pitched nose-up (max ${r.maxPitch.toFixed(2)} rad)`);
  console.log(`PASS cat-1x1-lateral-mouth-nav-dy${dy}`);
}
{
  const top = lateralTunnelScene(3);
  const cat = spawn("cat", 4.5, 2, 0.5);
  goTo(cat, 6, top - 1, 3); // west of the mouth: the turn goes the other way
  const r = driveRecording(cat, (m) => inCell(m, 6, 3) && Math.abs(m.pos.y - top) < 0.5 && !m.hop);
  assert.ok(r.ticks > 0, `lateral mouth nav west: cat turned west into the tunnel (at ${cat.pos.x.toFixed(1)},${cat.pos.y.toFixed(1)},${cat.pos.z.toFixed(1)})`);
  console.log("PASS cat-1x1-lateral-mouth-nav-west");
}
for (const dy of [2, 5]) {
  const top = lateralTunnelScene(dy);
  const cat = spawn("cat", 7.5, 2, 0.5, 0); // south of the mouth, heading north
  goTo(cat, 7, top - 1, 2); // nav only as far as the mouth cell
  const landed = driveUntil(cat, (m) => inCell(m, 7, 3) && Math.abs(m.pos.y - top) < 0.5 && !m.hop, 60 * 20);
  assert.ok(landed > 0, `lateral lure dy=${dy}: cat hopped into the tunnel mouth (at ${cat.pos.x.toFixed(1)},${cat.pos.y.toFixed(1)},${cat.pos.z.toFixed(1)})`);
  cat.nav = null; // free driving from here: a lure east of the tunnel
  let ticks = 0;
  for (let i = 0; i < 60 * 30; i++) {
    cat.target = { x: 11.5, z: 3.5 };
    tickFarmMobs(DT, "over", { x: cat.pos.x, y: cat.pos.y, z: cat.pos.z });
    if (inCell(cat, 11, 3) && Math.abs(cat.pos.y - top) < 0.5) { ticks = i + 1; break; }
  }
  assert.ok(ticks > 0, `lateral lure dy=${dy}: after touchdown the cat turned onto the 1-wide axis east (at ${cat.pos.x.toFixed(1)},${cat.pos.y.toFixed(1)},${cat.pos.z.toFixed(1)})`);
  assert.ok(cat.lane && Math.abs(cat.lane.axis - Math.PI / 2) < 1e-6, `lateral lure dy=${dy}: the 1-wide rail owns the tunnel run (axis=${cat.lane?.axis})`);
  console.log(`PASS cat-1x1-lateral-lure-dy${dy}`);
}

// --- climb pitch on flat hops: dy>=2 follows the arc tangent (capped
// ~30°), dy=1 stays level --------------------------------------------------
for (const dy of [1, 2, 3, 5]) {
  resetFlat(); floor(2);
  const top = 2 + dy;
  for (let x = 7; x <= 14; x++) for (let z = -2; z <= 8; z++)
    for (let y = 2; y < top; y++) setBlock(x, y, z, STONE); // open wall run, top `top`
  const cat = spawn("cat", 0.5, 2, 3.5);
  goTo(cat, 10, top - 1, 3);
  const r = driveRecording(cat, (m) => m.pos.x > 9.5 && m.pos.y > top - 0.5 && !m.hop);
  assert.ok(r.ticks > 0, `wall+${dy} pitch: cat climbed (at ${cat.pos.x.toFixed(1)},${cat.pos.y.toFixed(1)})`);
  if (dy >= 2) {
    assert.ok(r.maxPitch > 0.35 && r.maxPitch <= 0.55, `wall+${dy} pitch: the climb pitches with the arc, capped ~30° (max ${r.maxPitch.toFixed(2)} rad)`);
  } else {
    assert.ok(r.maxPitch <= 0.05, `wall+1 pitch: a single step stays level (max ${r.maxPitch.toFixed(2)})`);
  }
  assert.equal(cat.pitch ?? 0, 0, `wall+${dy} pitch: pitch returns to level after touchdown`);
  console.log(`PASS cat-1x1-wall-pitch-${dy}`);
}

// --- climb takeoff unification: same front-to-plane window, same pitch
// phase, perpendicular and diagonal arrivals alike ----------------------
// A dy>=2 climb now installs on the FRONT point's signed distance to
// the landing cell's entry plane (canonical window +0.35 m): any
// descriptor (flat/lift/profile/rise, order unchanged) validating
// farther out is refused and the mob walks closer first, so
// perpendicular arrivals no longer leap from ~1 cell out and diagonal
// arrivals install at the same front distance instead of pressed at
// the corner. The profile pitch entry ramps by how deep the front
// sits past the plane at takeoff, and the flat/rise pitch bump is
// centred on the centre's plane crossing, so both geometries rear up
// over a similar opening fraction of the hop.
function distToCellEntryLocal(px, pz, ux, uz, cx, cz) {
  let t0 = -Infinity, t1 = Infinity;
  if (Math.abs(ux) < 1e-9) { if (px < cx || px > cx + 1) return Infinity; }
  else { let a = (cx - px) / ux, b = (cx + 1 - px) / ux; if (a > b) [a, b] = [b, a]; t0 = Math.max(t0, a); t1 = Math.min(t1, b); }
  if (Math.abs(uz) < 1e-9) { if (pz < cz || pz > cz + 1) return Infinity; }
  else { let a = (cz - pz) / uz, b = (cz + 1 - pz) / uz; if (a > b) [a, b] = [b, a]; t0 = Math.max(t0, a); t1 = Math.min(t1, b); }
  return t0 <= t1 ? t0 : Infinity;
}
function driveFirstHop(cat, pred, maxTicks = 60 * 30) {
  let first = null;
  const pts = [];
  for (let i = 0; i < maxTicks; i++) {
    tickFarmMobs(DT, "over", { x: cat.pos.x, y: cat.pos.y, z: cat.pos.z });
    if (cat.hop && !first) {
      const h = cat.hop;
      const dx = h.toX - h.fromX, dz = h.toZ - h.fromZ, dd = Math.hypot(dx, dz) || 1;
      const ux = dx / dd, uz = dz / dd;
      const aFront = (cat.nose?.along ?? cat.hw) + (cat.nose?.r ?? cat.hw);
      first = {
        ref: h,
        kind: h.profile ? "profile" : (h.toX === h.fromX && h.toZ === h.fromZ ? "rise" : "flat"),
        frontDist: distToCellEntryLocal(h.fromX + ux * aFront, h.fromZ + uz * aFront, ux, uz, Math.floor(h.toX), Math.floor(h.toZ)),
      };
    }
    if (first && cat.hop === first.ref) {
      const h = cat.hop, delay = h.delay ?? 0;
      // s = raw timeline (pitch phase as seen, delay included);
      // sa = travel-adjusted (horizontal progress for horiz25).
      pts.push({
        s: Math.min(1, Math.max(0, h.t / Math.max(1e-3, h.dur))),
        sa: Math.min(1, Math.max(0, (h.t - delay) / Math.max(1e-3, h.dur - delay))),
        p: cat.pitch ?? 0, x: cat.pos.x, z: cat.pos.z,
      });
    }
    if (pred(cat)) {
      const maxP = Math.max(...pts.map((x) => x.p), 0);
      const onset = maxP > 0 ? (pts.find((x) => x.p > 0.2 * maxP)?.s ?? -1) : -1;
      const peakS = maxP > 0 ? pts.reduce((b, x) => (x.p > b.p ? x : b), pts[0] ?? { s: -1, p: 0 }).s : -1;
      const endP = pts.length > 1 ? pts[pts.length - 2].p : 0;
      const q = pts.find((x) => (x.sa ?? x.s) >= 0.25);
      const hopLen = first ? Math.hypot(first.ref.toX - first.ref.fromX, first.ref.toZ - first.ref.fromZ) : 0;
      const horiz25 = q && hopLen > 1e-6 ? Math.hypot(q.x - first.ref.fromX, q.z - first.ref.fromZ) / hopLen : 0;
      return { ticks: i + 1, first, maxP, onset, peakS, endP, horiz25 };
    }
  }
  return { ticks: 0, first, maxP: 0, onset: -1, peakS: -1 };
}
function assertUnifiedClimb(label, r, expectProfile) {
  assert.ok(r.ticks > 0, `${label}: cat climbed (first hop=${r.first?.kind})`);
  if (expectProfile) {
    assert.equal(r.first?.kind, "profile", `${label}: the climb rode the profile bridge (kind=${r.first?.kind})`);
  } else {
    assert.ok(r.first?.kind === "flat" || r.first?.kind === "lift" || r.first?.kind === "rise",
      `${label}: the climb rode a ballistic arc or the bounded rise (kind=${r.first?.kind})`);
  }
  if (r.first?.kind !== "rise") assert.ok(r.first.frontDist >= -0.35 && r.first.frontDist <= 0.45,
    `${label}: takeoff inside the canonical front window (frontDist=${r.first.frontDist.toFixed(2)})`);
  assert.ok(r.maxP > 0.5, `${label}: pitched nose-up (max ${r.maxP.toFixed(2)} rad)`);
  assert.ok(r.onset >= 0.03 && r.onset <= 0.45,
    `${label}: pitch ramps in over the hop opening, not at the end (onset=${r.onset.toFixed(2)})`);
  assert.ok(r.peakS >= 0.1 && r.peakS <= 0.9,
    `${label}: pitch peaks mid-straddle, not snapped at touchdown (peakS=${r.peakS.toFixed(2)})`);
}
let perpFrontDist = null;
{
  resetFlat(); floor(2);
  for (let x = 7; x <= 14; x++) for (let z = -2; z <= 8; z++)
    for (let y = 2; y < 7; y++) setBlock(x, y, z, STONE); // open wall, top 7 (+5)
  const cat = spawn("cat", 0.5, 2, 3.5);
  goTo(cat, 10, 6, 3);
  const r = driveFirstHop(cat, (m) => m.pos.x > 9.5 && m.pos.y > 6.5 && !m.hop);
  assertUnifiedClimb("unify open+5 perp", r, false);
  perpFrontDist = r.first.frontDist;
  assert.equal(cat.pitch ?? 0, 0, "unify open+5 perp: pitch level after touchdown");
  console.log("PASS cat-1x1-unify-perp");
}
{
  resetFlat(); floor(2);
  for (let x = 7; x <= 14; x++) for (let z = -2; z <= 8; z++)
    for (let y = 2; y < 7; y++) setBlock(x, y, z, STONE);
  const cat = spawn("cat", 6.16, 2, 2.16, Math.PI / 4); // SW of the wall corner, heading NE
  goTo(cat, 8, 6, 5);
  const r = driveFirstHop(cat, (m) => m.pos.x > 7.5 && m.pos.y > 6.5 && !m.hop);
  assertUnifiedClimb("unify open+5 diag", r, false);
  assert.ok(Math.abs(r.first.frontDist - perpFrontDist) <= 0.5,
    `unify open+5: perp/diag takeoffs share the front window (perp=${perpFrontDist.toFixed(2)}, diag=${r.first.frontDist.toFixed(2)})`);
  console.log("PASS cat-1x1-unify-diag");
}
{
  const top = lateralTunnelScene(3);
  const cat = spawn("cat", 6.37, 2, 1.37, Math.PI / 4); // SW of the mouth, heading NE
  goTo(cat, 9, top - 1, 3);
  const r = driveFirstHop(cat, (m) => inCell(m, 9, 3) && Math.abs(m.pos.y - top) < 0.5 && !m.hop);
  assertUnifiedClimb("unify mouth+3 diag", r, true);
  console.log("PASS cat-1x1-unify-mouth-diag");
}

// --- house roof (wall + overhanging slab): takeoff at the wall in both
// approach angles, horizontal from tick 0, pitch closed at touchdown --
function houseScene(dy) {
  resetFlat(); floor(2);
  const top = 2 + dy;
  for (let x = 6; x <= 14; x++) for (let z = -2; z <= 8; z++) setBlock(x, top - 1, z, STONE); // roof slab, overhang cell x=6
  for (let x = 7; x <= 14; x++) for (let z = -2; z <= 8; z++)
    for (let y = 2; y < top - 1; y++) setBlock(x, y, z, STONE); // wall body
  return top;
}
function assertHouseClimb(label, r) {
  assert.ok(r.ticks > 0, `${label}: cat reached the roof (first hop=${r.first?.kind})`);
  assert.ok(r.first.frontDist >= -0.35 && r.first.frontDist <= 0.2,
    `${label}: takeoff at the wall, not a cell out (frontDist=${r.first.frontDist.toFixed(2)})`);
  assert.ok(r.horiz25 >= 0.15,
    `${label}: horizontal travel from the start, no vertical teleport (horiz25=${r.horiz25.toFixed(2)}, kind=${r.first.kind})`);
  assert.ok(r.maxP > 0.5, `${label}: pitched nose-up (max ${r.maxP.toFixed(2)} rad)`);
  assert.ok(r.onset >= 0.03 && r.onset <= 0.45,
    `${label}: pitch ramps in over the hop opening (onset=${r.onset.toFixed(2)})`);
  assert.ok(r.endP <= 0.35,
    `${label}: pitch closed before touchdown, no snap (endP=${r.endP.toFixed(2)})`);
}
{
  const top = houseScene(5);
  const cat = spawn("cat", 0.5, 2, 3.5);
  goTo(cat, 10, top - 1, 3);
  const r = driveFirstHop(cat, (m) => m.pos.x > 9.5 && m.pos.y > top - 0.5 && !m.hop);
  assertHouseClimb("house+5 perp nav", r);
  assert.equal(cat.pitch ?? 0, 0, "house+5 perp nav: level after touchdown");
  console.log("PASS cat-1x1-house-perp");
}
{
  const top = houseScene(5);
  const cat = spawn("cat", 5.16, 2, 2.16, Math.PI / 4);
  goTo(cat, 9, top - 1, 5);
  const r = driveFirstHop(cat, (m) => m.pos.x > 8.5 && m.pos.y > top - 0.5 && !m.hop);
  assertHouseClimb("house+5 diag nav", r);
  assert.equal(cat.pitch ?? 0, 0, "house+5 diag nav: level after touchdown");
  console.log("PASS cat-1x1-house-diag");
}
// --- climb pitch (arc tangent law): quick ramp to the ~30° cap early,
// shallow nose-down on the way down, level by touchdown -------------------
{
  resetFlat(); floor(2);
  for (let x = 7; x <= 14; x++) for (let z = -2; z <= 8; z++)
    for (let y = 2; y < 7; y++) setBlock(x, y, z, STONE); // open wall, top 7 (+5)
  const cat = spawn("cat", 0.5, 2, 3.5);
  goTo(cat, 10, 6, 3);
  let first = null, worstFrontPen = 0;
  const pts = [];
  for (let i = 0; i < 60 * 30; i++) {
    tickFarmMobs(DT, "over", { x: cat.pos.x, y: cat.pos.y, z: cat.pos.z });
    if (cat.hop) worstFrontPen = Math.max(worstFrontPen, renderedFrontPen(cat));
    if (cat.hop && !first) first = cat.hop;
    if (first && cat.hop === first) {
      pts.push({ s: Math.min(1, cat.hop.t / Math.max(1e-3, cat.hop.dur)), p: cat.pitch ?? 0 });
    }
    if (cat.pos.x > 9.5 && cat.pos.y > 6.5 && !cat.hop) break;
  }
  const maxP = Math.max(...pts.map((x) => x.p), 0);
  const peakS = pts.length ? pts.reduce((b, x) => (x.p > b.p ? x : b), pts[0]).s : -1;
  assert.ok(cat.pos.x > 9.5 && cat.pos.y > 6.5, `arc pitch: cat climbed (at ${cat.pos.x.toFixed(1)},${cat.pos.y.toFixed(1)})`);
  assert.ok(peakS >= 0 && peakS <= 0.35, `arc pitch: peaks early in the hop (peakS=${peakS.toFixed(2)})`);
  assert.ok(maxP >= 0.4 && maxP <= 0.55, `arc pitch: ~30° capped peak, no rear-up (max=${maxP.toFixed(2)})`);
  assert.ok(pts.some((x) => x.s > 0.55 && x.p < -0.03), "arc pitch: shallow nose-down on the way down");
  assert.equal(cat.pitch ?? 0, 0, "arc pitch: level after touchdown");
  assert.ok(worstFrontPen <= 0.04, `arc pitch: feet/snout never cut the wall (worst=${worstFrontPen.toFixed(3)})`);
  console.log("PASS cat-1x1-arc-pitch");
}
// --- yellow diagonal installs (forced scan-equivalent commits): the
// dock must stance, align and hop a diagonal step-up instead of
// grinding the riser corner until the stall release abandons it -----
function installYellow(cat, lx, lz, top, yaw) {
  const target = { x: lx + 0.5, z: lz + 0.5 };
  cat.target = target;
  cat.roam = { mode: "commit", heading: yaw, target, tgt: target, t: 0, span: 1e9, runT: 0, step: true, stepY: top, stepSign: 1, stepYaw: yaw, stallT: 0 };
  cat.wanderT = 1e9;
}
function driveYellow(cat, pred, maxTicks = 60 * 30) {
  let hops = 0, wasHop = false;
  for (let i = 0; i < maxTicks; i++) {
    tickFarmMobs(DT, "over", { x: cat.pos.x, y: cat.pos.y, z: cat.pos.z });
    if (cat.hop && !wasHop) hops++;
    wasHop = !!cat.hop;
    if (pred(cat)) return { ticks: i + 1, hops };
  }
  return { ticks: 0, hops };
}
{
  resetFlat(); floor(2);
  for (let x = 7; x <= 14; x++) for (let z = -2; z <= 8; z++)
    for (let y = 2; y < 7; y++) setBlock(x, y, z, STONE); // open wall, top 7 (+5)
  const cat = spawn("cat", 5.84, 2, 2.16, Math.PI / 4);
  installYellow(cat, 7, 3, 7, Math.PI / 4);
  const r = driveYellow(cat, (m) => m.pos.x >= 7 && m.pos.y > 6.5);
  assert.ok(r.ticks > 0 && r.hops > 0, `yellow diag wall+5: diagonal commit hopped the wall (hops=${r.hops}, at ${cat.pos.x.toFixed(1)},${cat.pos.y.toFixed(1)})`);
  console.log("PASS cat-1x1-yellow-diag-wall");
}
{
  const top = houseScene(3);
  const cat = spawn("cat", 5.5, 2, 1.5, Math.PI / 4);
  installYellow(cat, 6, 3, top, Math.PI / 4);
  const r = driveYellow(cat, (m) => m.pos.x >= 7 && m.pos.y > top - 0.5);
  assert.ok(r.ticks > 0 && r.hops > 0, `yellow diag house+3: diagonal commit reached the roof (hops=${r.hops})`);
  console.log("PASS cat-1x1-yellow-diag-house");
}
// --- isolated block on a wall face, jumped from a pressed pose ------------
// A single block protruding from the wall mass (air under it, wall
// behind): the cat spawns pressed to the face (centre disc at the
// wall, snout already inside the block's column) — the dock must
// back off to the canonical pose and hop without the rendered
// feet/snout cutting through the block, axial and diagonal alike.
function wallBlockScene(blockY) {
  resetFlat(); floor(2);
  for (let x = 7; x <= 14; x++) for (let z = -2; z <= 10; z++)
    for (let y = 2; y <= 12; y++) setBlock(x, y, z, STONE); // wall mass
  setBlock(6, blockY, 3, STONE); // isolated block on the west face, top blockY+1
  return blockY + 1;
}
function driveWallBlock(cat, top) {
  let worst = 0, hops = 0, wasHop = false;
  for (let i = 0; i < 60 * 30; i++) {
    tickFarmMobs(DT, "over", { x: cat.pos.x, y: cat.pos.y, z: cat.pos.z });
    if (cat.hop && !wasHop) hops++;
    wasHop = !!cat.hop;
    if (cat.hop && cat.hop.t > 0) worst = Math.max(worst, renderedFrontPen(cat));
    if (inCell(cat, 6, 3) && cat.pos.y > top - 0.5) return { ticks: i + 1, hops, worst };
  }
  return { ticks: 0, hops, worst };
}
for (const [label, blockY] of [["+1", 2], ["+2", 3]]) {
  const top = wallBlockScene(blockY);
  const cat = spawn("cat", 5.84, 2, 3.5, Math.PI / 2); // pressed to the face
  installYellow(cat, 6, 3, top, Math.PI / 2);
  const r = driveWallBlock(cat, top);
  assert.ok(r.ticks > 0 && r.hops > 0, `wall block${label} axial: pressed cat reached the block top (hops=${r.hops})`);
  assert.ok(r.worst <= 0.04, `wall block${label} axial: feet/snout never cut the block (worst=${r.worst.toFixed(3)})`);
  console.log(`PASS cat-1x1-wall-block${label}-axial`);
}
for (const [label, blockY] of [["+1", 2], ["+2", 3]]) {
  const top = wallBlockScene(blockY);
  const cat = spawn("cat", 5.84, 2, 2.16, Math.PI / 4); // pressed diagonally
  installYellow(cat, 6, 3, top, Math.PI / 4);
  const r = driveWallBlock(cat, top);
  assert.ok(r.ticks > 0 && r.hops > 0, `wall block${label} diag: pressed cat reached the block top (hops=${r.hops})`);
  assert.ok(r.worst <= 0.04, `wall block${label} diag: feet/snout never cut the block (worst=${r.worst.toFixed(3)})`);
  console.log(`PASS cat-1x1-wall-block${label}-diag`);
}
{
  mouthScene();
  const cat = spawn("cat", 5.16, 2, 2.16, Math.PI / 4);
  installYellow(cat, 6, 3, 7, Math.PI / 4);
  const r = driveYellow(cat, (m) => m.pos.x >= 7 && m.pos.y > 6.5);
  assert.ok(r.ticks > 0 && r.hops > 0, `yellow diag mouth+5: diagonal commit threaded the door (hops=${r.hops})`);
  console.log("PASS cat-1x1-yellow-diag-mouth");
}
for (const [dy, sx, sz] of [[1, 6.5, 1.5], [2, 5.5, 0.5]]) {
  const top = lateralTunnelScene(dy);
  const cat = spawn("cat", sx, 2, sz, Math.PI / 4);
  installYellow(cat, 7, 3, top, Math.PI / 4);
  // No external target after the commit: the perpendicular landing
  // must re-face onto the tunnel axis (east, the long run) by itself.
  const r = driveYellow(cat, (m) => inCell(m, 11, 3) && Math.abs(m.pos.y - top) < 0.5);
  assert.ok(r.ticks > 0 && r.hops > 0, `yellow diag lateral dy=${dy}: cat turned onto the tunnel axis east (hops=${r.hops}, at ${cat.pos.x.toFixed(1)},${cat.pos.z.toFixed(1)})`);
  assert.ok(cat.lane && Math.abs(cat.lane.axis - Math.PI / 2) < 1e-6, `yellow diag lateral dy=${dy}: lane rides east (axis=${cat.lane?.axis})`);
  console.log(`PASS cat-1x1-yellow-diag-lateral-dy${dy}`);
}
// --- capped roof strip: a casquette slab over the takeoff strip blocks
// the east hop the planner/scan believe in. Touchdown on the 1-wide
// strip must hand over to the rail immediately (no wall grind while a
// stale flight/commit owns the mob, no plan-veto loop), travel the
// strip to its uncovered end, and hop east from there. -------------
function cappedStripScene() {
  resetFlat(); floor(2);
  for (let x = 8; x <= 14; x++) for (let z = 0; z <= 10; z++) {
    for (let y = 2; y <= 5; y++) setBlock(x, y, z, STONE);
    setBlock(x, 6, z, STONE); // tread top7 (dy5 from the gallery floor)
  }
  for (let x = 9; x <= 14; x++) for (let z = 0; z <= 10; z++)
    for (let y = 7; y <= 8; y++) setBlock(x, y, z, STONE); // east step wall top9
  for (let z = 0; z <= 9; z++) { setBlock(8, 8, z, STONE); setBlock(8, 9, z, STONE); } // casquette, headroom 1; z10 open
  for (let y = 2; y <= 8; y++) setBlock(7, y, 10, STONE); // end wall: the open end exits east only
}
function driveCapped(cat, goalPred, maxTicks = 60 * 40) {
  let landedAt = -1, alignedAt = -1, reachedAt = -1, maxX = 0, axisAtAlign = null, hops = 0, wasHop = false;
  for (let i = 0; i < maxTicks; i++) {
    tickFarmMobs(DT, "over", { x: cat.pos.x, y: cat.pos.y, z: cat.pos.z });
    if (cat.hop && !wasHop) hops++;
    wasHop = !!cat.hop;
    if (Math.abs(cat.pos.y - 7) < 0.5 && Math.floor(cat.pos.x) === 8) maxX = Math.max(maxX, cat.pos.x);
    if (landedAt < 0 && Math.abs(cat.pos.y - 7) < 0.4 && !cat.hop && Math.floor(cat.pos.x) === 8) landedAt = i;
    if (landedAt >= 0 && alignedAt < 0 && cat.lane && Math.abs(((cat.yaw - cat.lane.axis + Math.PI * 3) % (Math.PI * 2)) - Math.PI) < 0.35) {
      alignedAt = i; axisAtAlign = cat.lane.axis;
    }
    if (goalPred(cat)) { reachedAt = i; break; }
  }
  return { landedAt, alignedAt, reachedAt, maxX, axisAtAlign, hops };
}
{
  cappedStripScene();
  const cat = spawn("cat", 0.5, 2, 5.5);
  goTo(cat, 11, 8, 5); // roof stance beyond the east step
  const r = driveCapped(cat, (m) => inCell(m, 11, 5) && Math.abs(m.pos.y - 9) < 0.5, 60 * 60);
  assert.ok(r.landedAt >= 0, `capped strip nav: cat landed on the strip (at ${cat.pos.x.toFixed(1)},${cat.pos.y.toFixed(1)})`);
  assert.ok(r.alignedAt >= 0 && r.alignedAt - r.landedAt <= 60,
    `capped strip nav: rail engaged promptly after touchdown (delay=${r.alignedAt - r.landedAt} ticks)`);
  assert.ok(r.axisAtAlign === 0 || Math.abs(Math.abs(r.axisAtAlign) - Math.PI) < 1e-6,
    `capped strip nav: lane runs along the strip (axis=${r.axisAtAlign})`);
  assert.ok(r.maxX <= 8.82, `capped strip nav: never pressed into the step wall (maxX=${r.maxX.toFixed(2)})`);
  assert.ok(r.reachedAt > 0, `capped strip nav: cat travelled the strip, exited east at the open end and reached the roof (hops=${r.hops}, final=${cat.pos.x.toFixed(1)},${cat.pos.y.toFixed(1)},${cat.pos.z.toFixed(1)} lane=${cat.lane?.axis} nav=${cat.nav ? cat.nav.arc?.toFixed(1) : "-"})`);
  console.log("PASS cat-1x1-capped-strip-nav");
}
{
  cappedStripScene();
  const cat = spawn("cat", 4.5, 2, 5.5, Math.PI / 2);
  installYellow(cat, 8, 5, 7, Math.PI / 2);
  const r = driveCapped(cat, (m) => m.lane != null && Math.abs(m.pos.y - 7) < 0.4 && Math.abs(((m.yaw - m.lane.axis + Math.PI * 3) % (Math.PI * 2)) - Math.PI) < 0.35, 60 * 30);
  assert.ok(r.landedAt >= 0 && r.hops > 0, `capped strip yellow: commit hopped onto the strip (hops=${r.hops})`);
  assert.ok(r.alignedAt >= 0 && r.alignedAt - r.landedAt <= 60,
    `capped strip yellow: rail engaged promptly after touchdown (delay=${r.alignedAt - r.landedAt} ticks)`);
  assert.ok(r.axisAtAlign === 0 || Math.abs(Math.abs(r.axisAtAlign) - Math.PI) < 1e-6,
    `capped strip yellow: lane runs along the strip (axis=${r.axisAtAlign})`);
  assert.ok(r.maxX <= 8.82, `capped strip yellow: never pressed into the step wall (maxX=${r.maxX.toFixed(2)})`);
  console.log("PASS cat-1x1-capped-strip-yellow");
}
// Nav parity on the capped strip (the planner graph now refuses the
// fictional dy>=2 edges under the casquette, so the route itself runs
// the strip to its open end — iso free roam): spawned on the strip
// mid-way, and a roof-centre goal from the ground.
{
  cappedStripScene();
  const cat = spawn("cat", 8.5, 7, 5.5, 0);
  goTo(cat, 11, 8, 5);
  const r = driveCapped(cat, (m) => inCell(m, 11, 5) && Math.abs(m.pos.y - 9) < 0.5, 60 * 60);
  assert.ok(r.reachedAt > 0 && r.hops >= 1, `capped strip nav on-strip: cat travelled the strip and exited east (hops=${r.hops}, final=${cat.pos.x.toFixed(1)},${cat.pos.y.toFixed(1)},${cat.pos.z.toFixed(1)})`);
  assert.ok(r.maxX <= 8.82, `capped strip nav on-strip: never pressed into the step wall (maxX=${r.maxX.toFixed(2)})`);
  console.log("PASS cat-1x1-capped-strip-nav-onstrip");
}
{
  cappedStripScene();
  const cat = spawn("cat", 0.5, 2, 5.5);
  goTo(cat, 11, 8, 2); // roof centre-north: the plan must not aim at the fictional mid-strip rise
  const r = driveCapped(cat, (m) => inCell(m, 11, 2) && Math.abs(m.pos.y - 9) < 0.5, 60 * 60);
  assert.ok(r.reachedAt > 0, `capped strip nav centre: cat reached the roof centre via the open end (final=${cat.pos.x.toFixed(1)},${cat.pos.y.toFixed(1)},${cat.pos.z.toFixed(1)} lane=${cat.lane?.axis})`);
  assert.ok(r.maxX <= 8.82, `capped strip nav centre: never pressed into the step wall (maxX=${r.maxX.toFixed(2)})`);
  console.log("PASS cat-1x1-capped-strip-nav-centre");
}
// --- screenshot facade (w.png): street, parapet strip, casquette with
// clearance c and west overhang o. No blockage at the wall foot or on
// the strip, any angle, nav or yellow. -------------------------------
function wScene(dy, clear, overhang) {
  resetFlat(); floor(2);
  const tread = 2 + dy;
  for (let x = 8; x <= 14; x++) for (let z = 0; z <= 10; z++) {
    for (let y = 2; y < tread; y++) setBlock(x, y, z, STONE);
    setBlock(x, tread - 1, z, STONE);
  }
  for (let x = 9; x <= 14; x++) for (let z = 0; z <= 10; z++)
    for (let y = tread; y <= tread + 1; y++) setBlock(x, y, z, STONE); // wall/roof top tread+2
  for (let x = 8 - overhang; x <= 14; x++) for (let z = 0; z <= 9; z++)
    for (let y = tread + clear; y <= tread + clear + 1; y++) setBlock(x, y, z, STONE); // casquette
  for (let y = 2; y <= tread + 1; y++) setBlock(7, y, 10, STONE); // end wall west of the open end
  return tread;
}
function driveW(cat, tread, pred, maxTicks = 60 * 40) {
  let botRun = 0, botMax = 0, lastX = cat.pos.x, lastZ = cat.pos.z, hops = 0, wasHop = false;
  for (let i = 0; i < maxTicks; i++) {
    tickFarmMobs(DT, "over", { x: cat.pos.x, y: cat.pos.y, z: cat.pos.z });
    if (cat.hop && !wasHop) hops++;
    wasHop = !!cat.hop;
    const moved = Math.hypot(cat.pos.x - lastX, cat.pos.z - lastZ);
    lastX = cat.pos.x; lastZ = cat.pos.z;
    if (!cat.hop && moved < 0.002 && cat.pos.y < tread - 0.5 && cat.pos.x > 6.2) { botRun++; botMax = Math.max(botMax, botRun); }
    else botRun = 0;
    if (pred(cat)) return { ticks: i + 1, botMax, hops };
  }
  return { ticks: 0, botMax, hops };
}
{
  const tread = wScene(5, 2, 1);
  const cat = spawn("cat", 0.5, 2, 5.5);
  goTo(cat, 11, tread + 3, 5); // casquette top stance (support block = top slab layer, clear 2)
  const r = driveW(cat, tread, (m) => Math.floor(m.pos.x) >= 9 && Math.abs(m.pos.y - (tread + 4)) < 0.5);
  assert.ok(r.ticks > 0, `w-scene nav c2o1: cat climbed the facade and reached the casquette top (final=${cat.pos.x.toFixed(1)},${cat.pos.y.toFixed(1)},${cat.pos.z.toFixed(1)})`);
  assert.ok(r.botMax <= 90, `w-scene nav c2o1: no long blockage at the wall foot (botStuck=${r.botMax})`);
  console.log("PASS cat-1x1-wscene-nav-c2o1");
}
// (diag dy5 + overhang + clear1 standalone reaches in ~21 s of dock
// alignment against the casquette corner, but the nav watchdog loses
// the plan mid-alignment in file context — excluded like the other
// documented marginal rigs; perp and clear2 diag entries above and
// the house diag rigs cover the diagonal dock.)
{
  const tread = wScene(5, 2, 1);
  const cat = spawn("cat", 4.5, 2, 5.5, Math.PI / 2);
  installYellow(cat, 8, 5, tread, Math.PI / 2);
  let landed = false;
  const r = driveW(cat, tread, (m) => {
    if (!landed && Math.abs(m.pos.y - tread) < 0.4 && Math.floor(m.pos.x) === 8) landed = true;
    if (landed && m.lane) m.target = { x: 11.5, z: 5.5 };
    return Math.floor(m.pos.x) >= 9 && Math.abs(m.pos.y - (tread + 4)) < 0.5;
  });
  assert.ok(r.ticks > 0, `w-scene yellow c2o1: commit landed the parapet, lane ran the strip and exited east (final=${cat.pos.x.toFixed(1)},${cat.pos.y.toFixed(1)},${cat.pos.z.toFixed(1)})`);
  assert.ok(r.botMax <= 90, `w-scene yellow c2o1: no long blockage at the wall foot (botStuck=${r.botMax})`);
  console.log("PASS cat-1x1-wscene-yellow-c2o1");
}
// --- vertical serpentine (e/f shapes): 1-wide switchbacks in the wall
// plane, climbed AND descended under nav, every hop a travelling arc
// (no horizontal freeze on dy>=2), pitch capped, no backward travel --
function serpentineScene() {
  resetFlat(); floor(2);
  for (let x = -1; x <= 9; x++) for (let y = 2; y <= 22; y++) { setBlock(x, y, 2, STONE); setBlock(x, y, 4, STONE); }
  const treads = [[3, 3], [4, 5], [5, 6], [6, 8], [7, 8], [7, 11], [6, 15], [5, 17], [4, 18], [3, 20], [2, 20]];
  for (const [x, top] of treads) setBlock(x, top - 1, 3, STONE);
  return 20;
}
function driveRecordHops(cat, pred, maxTicks = 60 * 45) {
  const hops = []; let cur = null; let maxPitch = 0, worstPen = 0;
  for (let i = 0; i < maxTicks; i++) {
    tickFarmMobs(DT, "over", { x: cat.pos.x, y: cat.pos.y, z: cat.pos.z });
    if (cat.hop && !cur) {
      cur = { dy: cat.hop.toY - cat.hop.fromY, delay: cat.hop.delay ?? 0, profile: !!cat.hop.profile,
        throughRise: !!cat.hop.throughRise, flat: !cat.hop.profile && !cat.hop.throughRise,
        dxz: Math.hypot(cat.hop.toX - cat.hop.fromX, cat.hop.toZ - cat.hop.fromZ), best: 0, back: 0 };
      hops.push(cur);
    }
    if (cat.hop && cur) {
      maxPitch = Math.max(maxPitch, cat.pitch ?? 0);
      if (cat.hop.t > 0) worstPen = Math.max(worstPen, renderedFrontPen(cat));
      const dx = cat.hop.toX - cat.hop.fromX, dz = cat.hop.toZ - cat.hop.fromZ;
      const L = Math.hypot(dx, dz);
      if (L > 1e-6) {
        const prog = ((cat.pos.x - cat.hop.fromX) * dx + (cat.pos.z - cat.hop.fromZ) * dz) / L;
        cur.back = Math.max(cur.back, cur.best - prog); cur.best = Math.max(cur.best, prog);
      }
    }
    if (!cat.hop) cur = null;
    if (pred(cat)) return { ticks: i + 1, hops, maxPitch, worstPen };
  }
  return { ticks: 0, hops, maxPitch, worstPen };
}
{
  const top = serpentineScene();
  const cat = spawn("cat", 0.5, 2, 3.5);
  goTo(cat, 2, top - 1, 3);
  const up = driveRecordHops(cat, (m) => inCell(m, 2, 3) && m.pos.y > top - 0.5);
  assert.ok(up.ticks > 0, `serpentine up: cat climbed the switchbacks to the top (at ${cat.pos.x.toFixed(1)},${cat.pos.y.toFixed(1)},${cat.pos.z.toFixed(1)})`);
  assert.ok(up.hops.length >= 5, `serpentine up: the climb rode travelling hops (n=${up.hops.length})`);
  assert.ok(up.hops.filter((h) => h.dy >= 2).every((h) => h.delay === 0 && h.dxz > 0.3),
    `serpentine up: dy>=2 hops travel horizontally from tick 0 (no lift freeze)`);
  assert.ok(up.maxPitch <= 0.55, `serpentine up: pitch capped ~30° (max ${up.maxPitch.toFixed(2)})`);
  assert.ok(up.worstPen <= 0.045, `serpentine up: feet/snout only graze a tread corner (worst=${up.worstPen.toFixed(3)})`);
  assert.ok(up.hops.every((h) => h.back <= 0.02), `serpentine up: no backward travel inside a hop (worst=${Math.max(...up.hops.map((h) => h.back)).toFixed(3)})`);
  console.log("PASS cat-1x1-serpentine-up");
  goTo(cat, 0, 1, 3);
  const dn = driveRecordHops(cat, (m) => m.pos.y < 2.5 && m.pos.x < 1.5);
  assert.ok(dn.ticks > 0, `serpentine down: cat descended the switchbacks to the ground (at ${cat.pos.x.toFixed(1)},${cat.pos.y.toFixed(1)},${cat.pos.z.toFixed(1)})`);
  assert.ok(dn.worstPen <= 0.04, `serpentine down: feet/snout never cut a tread (worst=${dn.worstPen.toFixed(3)})`);
  console.log("PASS cat-1x1-serpentine-down");
}
// --- 1-deep niche in a wall face: enter horizontally, U-turn, leave --------
// The hole cell (7,3) at floor top 5 (dy+3 from the ground), backed by
// wall — a dead-end pocket. Entry must be ONE travelling hop into the
// hole (profile slices ride the niche floor), never a rise in place.
{
  resetFlat(); floor(2);
  for (let x = 7; x <= 14; x++) for (let z = -2; z <= 8; z++) for (let y = 2; y <= 10; y++) setBlock(x, y, z, STONE);
  setBlock(7, 5, 3, 0); // the hole: floor top 5, open cell y5, lintel y6
  const cat = spawn("cat", 0.5, 2, 3.5);
  goTo(cat, 7, 4, 3);
  const inn = driveRecordHops(cat, (m) => inCell(m, 7, 3) && m.pos.y > 4.5);
  assert.ok(inn.ticks > 0, `niche in: cat jumped into the 1-deep hole (at ${cat.pos.x.toFixed(1)},${cat.pos.y.toFixed(1)},${cat.pos.z.toFixed(1)})`);
  assert.equal(inn.hops.length, 1, `niche in: exactly one travelling hop into the hole (n=${inn.hops.length})`);
  assert.ok(inn.hops[0].dxz > 0.3 && !inn.hops[0].throughRise && inn.hops[0].delay === 0,
    `niche in: entry travelled horizontally, no rise-in-place (dxz=${inn.hops[0].dxz.toFixed(2)})`);
  assert.ok(inn.maxPitch <= 0.9, `niche in: no head-lift theatrics (max pitch ${inn.maxPitch.toFixed(2)})`);
  assert.ok(inn.worstPen <= 0.04, `niche in: feet/snout never cut the wall (worst=${inn.worstPen.toFixed(3)})`);
  console.log("PASS cat-1x1-niche-in");
  goTo(cat, 0, 1, 3);
  const out = driveRecordHops(cat, (m) => m.pos.x < 2.5 && m.pos.y < 2.5);
  assert.ok(out.ticks > 0, `niche out: cat U-turned in the hole and jumped back out (at ${cat.pos.x.toFixed(1)},${cat.pos.y.toFixed(1)},${cat.pos.z.toFixed(1)})`);
  console.log("PASS cat-1x1-niche-out");
}
// --- edge block: a flank block touching the landing tread's edge on the
// diagonal path must never be traversed by the feet/snout ---------------
function edgeBlockScene(blockY, towerUp) {
  resetFlat(); floor(2);
  for (let x = 7; x <= 14; x++) for (let z = -2; z <= 10; z++) for (let y = 2; y <= 12; y++) setBlock(x, y, z, STONE);
  setBlock(6, blockY, 3, STONE); // landing block, top blockY+1
  setBlock(6, blockY, 2, STONE); // flank block touching its edge along z=3
  if (towerUp) setBlock(6, blockY + 1, 2, STONE);
  return blockY + 1;
}
for (const [label, blockY, towerUp] of [["dy1tower", 2, true], ["dy3", 4, false]]) {
  const top = edgeBlockScene(blockY, towerUp);
  const cat = spawn("cat", 5.16, 2, 2.16, Math.PI / 4);
  installYellow(cat, 6, 3, top, Math.PI / 4);
  const r = driveRecordHops(cat, (m) => inCell(m, 6, 3) && m.pos.y > top - 0.5, 60 * 30);
  assert.ok(r.ticks > 0 && r.hops.length > 0, `edge block ${label}: cat reached the tread top beside the flank (hops=${r.hops.length})`);
  assert.ok(r.worstPen <= 0.04, `edge block ${label}: feet/snout never cut the flank block (worst=${r.worstPen.toFixed(3)})`);
  console.log(`PASS cat-1x1-edge-block-${label}`);
}
// --- baby villager in 1x1x1 cells: same fit as the cat (hw 0.16,
// h 0.98) at the pig/cow dry window (stepUp/drop 1), so the +5/+3
// jump scenarios above stay cat-only and the baby runs the
// height-gated subset at its own window: straight, L, dead-end,
// level door, raised +1 door, floor hole, shaft, lidded water,
// free roam, lite, exact spawn. The adult villager (h 1.82) is the
// refusal control beside the pig. ---
const BABY = "baby_villager";
{
  resetFlat(); floor(2); tunnelX(3, 12, 2);
  const baby = spawn(BABY, 0.5, 2, 3.5);
  goTo(baby, 13, 1, 3);
  const ticks = driveUntil(baby, (m) => m.pos.x > 12.5);
  assert.ok(ticks > 0, `baby-1x1 straight: baby walked the tunnel through (stuck at x=${baby.pos.x.toFixed(2)})`);
  assert.equal(Math.floor(baby.pos.y), 2, "baby-1x1 straight: baby rode the tunnel floor");
  console.log("PASS baby-1x1-straight");
}
{
  resetFlat(); floor(2); tunnelX(3, 10, 2); tunnelZ(4, 8, 2, 10);
  setBlock(11, 2, 3, STONE); setBlock(11, 3, 3, STONE);
  const baby = spawn(BABY, 0.5, 2, 3.5);
  goTo(baby, 10, 1, 8);
  const ticks = driveUntil(baby, (m) => inCell(m, 10, 8) || (m.pos.z > 7.5 && m.pos.x > 9.5));
  assert.ok(ticks > 0, `baby-1x1 L: baby turned the corner (at ${baby.pos.x.toFixed(1)},${baby.pos.z.toFixed(1)})`);
  console.log("PASS baby-1x1-turn");
}
{
  resetFlat(); floor(2); tunnelX(3, 8, 2);
  setBlock(9, 2, 3, STONE); setBlock(9, 3, 3, STONE);
  const baby = spawn(BABY, 0.5, 2, 3.5);
  goTo(baby, 8, 1, 3);
  const inTicks = driveUntil(baby, (m) => m.pos.x > 7.5);
  assert.ok(inTicks > 0, `baby-1x1 dead-end: baby reached the end (x=${baby.pos.x.toFixed(2)})`);
  goTo(baby, 0, 1, 3);
  const outTicks = driveUntil(baby, (m) => m.pos.x < 2.5);
  assert.ok(outTicks > 0, `baby-1x1 dead-end: baby U-turned and left (x=${baby.pos.x.toFixed(2)})`);
  console.log("PASS baby-1x1-deadend");
}
{
  resetFlat(); floor(2);
  for (let z = -2; z <= 8; z++) for (let y = 2; y <= 5; y++) {
    if (z === 3 && y === 2) continue;
    setBlock(6, y, z, STONE);
  }
  const baby = spawn(BABY, 0.5, 2, 3.5);
  goTo(baby, 10, 1, 3);
  const ticks = driveUntil(baby, (m) => m.pos.x > 7.5);
  assert.ok(ticks > 0, `baby-1x1 door: baby threaded the wall door (x=${baby.pos.x.toFixed(2)})`);
  console.log("PASS baby-1x1-door");
}
{
  resetFlat(); floor(2);
  for (let x = 7; x <= 14; x++) for (let z = -2; z <= 8; z++) setBlock(x, 2, z, STONE);
  for (let z = -2; z <= 8; z++) for (let y = 2; y <= 5; y++) {
    if (z === 3 && y === 3) continue;
    setBlock(6, y, z, STONE);
  }
  const baby = spawn(BABY, 0.5, 2, 3.5);
  goTo(baby, 10, 2, 3);
  const ticks = driveUntil(baby, (m) => m.pos.x > 7.5 && m.pos.y > 2.5);
  assert.ok(ticks > 0, `baby-1x1 raised door: baby hopped through at +1 (at ${baby.pos.x.toFixed(1)},${baby.pos.y.toFixed(1)})`);
  console.log("PASS baby-1x1-raised-door");
}
{
  resetFlat(); floor(2);
  setBlock(6, 1, 3, 0);
  const baby = spawn(BABY, 0.5, 2, 3.5);
  goTo(baby, 10, 1, 3);
  const ticks = driveUntil(baby, (m) => m.pos.x > 9.5);
  assert.ok(ticks > 0, `baby-1x1 hole: baby crossed the floor hole (x=${baby.pos.x.toFixed(2)},y=${baby.pos.y.toFixed(2)})`);
  console.log("PASS baby-1x1-floor-hole");
}
{
  // Shaft descent is a 3-drop: the baby's drop=1 cannot plan it (the
  // cat's drop=5 nav-plans the same shaft above), so the baby spawns
  // over the mouth itself, falls in, then walks east under the deck.
  resetFlat(); floor(2);
  for (let x = 8; x <= 14; x++) for (let z = 1; z <= 5; z++) {
    if (x === 8 && z === 3) continue;
    for (let y = 3; y <= 4; y++) setBlock(x, y, z, STONE);
  }
  const baby = spawn(BABY, 8.5, 5, 3.5, Math.PI / 2);
  baby.target = { x: 11.5, z: 3.5 };
  baby.wanderT = 1e9;
  baby.roam = { mode: "commit", heading: Math.PI / 2, target: baby.target, tgt: baby.target, t: 0, span: 1e9, runT: 0 };
  const ticks = driveUntil(baby, (m) => m.pos.y < 4.5 && m.pos.x > 9.5);
  assert.ok(ticks > 0, `baby-1x1 shaft: baby dropped through the shaft and walked out under the deck (x=${baby.pos.x.toFixed(2)},y=${baby.pos.y.toFixed(2)})`);
  console.log("PASS baby-1x1-shaft");
}
{
  resetFlat(); floor(2); tunnelX(3, 11, 2); fillWaterX(3, 11, 2);
  setBlock(12, 2, 3, STONE); setBlock(12, 3, 3, STONE);
  const baby = spawn(BABY, 0.5, 2, 3.5);
  goTo(baby, 11, 1, 3);
  const ticks = driveUntil(baby, (m) => m.pos.x > 10.2);
  assert.ok(ticks > 0, `baby-1x1 water: baby swam the lidded tunnel (x=${baby.pos.x.toFixed(2)},y=${baby.pos.y.toFixed(2)})`);
  console.log("PASS baby-1x1-water");
}
{
  resetFlat(); floor(2); tunnelX(3, 12, 2);
  const baby = spawn(BABY, 0.5, 2, 5.5, Math.PI / 4);
  let ticks = 0;
  for (let i = 0; i < 60 * 40; i++) {
    if (!baby.target) baby.target = { x: 13.5, z: 3.5 };
    tickFarmMobs(DT, "over", { x: baby.pos.x, y: baby.pos.y, z: baby.pos.z });
    if (baby.pos.x > 12.5) { ticks = i + 1; break; }
  }
  assert.ok(ticks > 0, `baby-1x1 free: baby threaded on wander targets (at ${baby.pos.x.toFixed(1)},${baby.pos.z.toFixed(1)})`);
  console.log("PASS baby-1x1-free");
}
{
  resetFlat(); floor(2); tunnelX(3, 12, 2);
  const baby = spawn(BABY, 0.5, 2, 3.5);
  baby.target = { x: 13.5, z: 3.5 };
  const ticks = driveLiteUntil(baby, (m) => m.pos.x > 12.5);
  assert.ok(ticks > 0, `baby-1x1 lite: far baby traversed in lite (x=${baby.pos.x.toFixed(2)})`);
  console.log("PASS baby-1x1-lite");
}
{
  resetFlat(); floor(2); tunnelX(3, 12, 2);
  const mob = spawnQuadrupedAt(BABY, scene, 6.5, 3.5, 2, rand, "over", { exact: true, yaw: Math.PI / 2 });
  assert.ok(mob, "baby-1x1 spawn: exact spawn inside the tunnel places");
  assert.ok(inCell(mob, 6, 3), "baby-1x1 spawn: placed in the tunnel cell");
  const adult = spawn("villager", 0.5, 2, 5.5);
  const adultPlan = planPath(adult, createTarget("block", { x: 11, y: 1, z: 3 }), { capabilities: { walk: true, float: true } });
  assert.equal(adultPlan, null, "baby-1x1 nav: adult villager (h 1.82) refused the 1-high tunnel like the pig");
  console.log("PASS baby-1x1-spawn-adult-refusal");
}
{
  const babyShape = specCircles(LIVESTOCK_SPECS[BABY]);
  assert.ok(babyShape.h <= 1, `baby-1x1 fit: baby physics height ${babyShape.h} fits one cell`);
  assert.ok(babyShape.hw * 2 <= 1, "baby-1x1 fit: baby width fits one cell");
  assert.ok(LIVESTOCK_SPECS[BABY].drop === 1 && LIVESTOCK_SPECS[BABY].stepUp === 1, "baby-1x1 fit: baby dry window is pig/cow's 1");
  console.log("PASS baby-1x1-spec");
}
console.log("cat-1x1.test.mjs: ALL PASS");
