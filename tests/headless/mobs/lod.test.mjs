// Distance-LOD farm tick (never-freeze lite): near = full mover; lite =
// faithful-lite kinematics that always end the tick in translation —
// dry/wet datum steps, lite hops over tread lips, sidestep ladder when
// blocked, shared buoyancy. Engaged owners (arbiter table) promote to
// the full tick. Plus the merged-quadruped mesh diet.
// Three-stub-bootstrapped (farm.js owns meshes), real store voxels:
// plain `node` direct.
import { KINDS } from "./kinds.mjs";
import assert from "node:assert/strict";
import { register } from "node:module";
await import("../dom-stub.mjs");
register(new URL("../three-resolve-hook.mjs", import.meta.url));

const { STONE, WATER, AIR } = await import("../../../src/core/blocks.js");
const { setDimension, resetWorld, setBlock } = await import("../../../src/core/store.js");
const { spawnQuadrupedAt, clearFarmMobs, tickFarmMobs, syncLegInstances, liteBlockedState, legInstanceCount, promotedMobCount, quadInstanceCount, quadBucketCount, quadGeometryFor, heldGhostCount, heldGhostLegCount, heldGhostOpacity, riderGhostCount, riderGhostLegCount, riderGhostOpacity } = await import("../../../src/mobs/farm.js");
const { readFileSync } = await import("node:fs");
const { Color: StubColor } = await import("three");
const { mobMode } = await import("../../../src/mobs/modes.js");
const { LIVESTOCK_SPECS, resolveCoatColor } = await import("../../../src/mobs/livestock.js");

resetWorld("over");
setDimension("over");
// Flat ground: stone y0..1 (feet y=2), x -100..100, z -20..20.
for (let x = -100; x <= 100; x++)
  for (let z = -20; z <= 20; z++) { setBlock(x, 0, z, STONE); setBlock(x, 1, z, STONE); }
// Water trench at x 72..76 (surface top y=3).
for (let x = 72; x <= 76; x++)
  for (let z = -20; z <= 20; z++) { setBlock(x, 1, z, WATER); setBlock(x, 2, z, WATER); }
// 1-deep staircase at x 40..45 (tops 2..7), z -16..-9.
for (let i = 0; i <= 5; i++)
  for (let z = -16; z <= -9; z++)
    for (let y = 0; y <= 1 + i; y++) setBlock(40 + i, y, z, STONE);
// Wall slab at x=45, z -5..5, top y=5 (sidestep-ladder detour).
for (let z = -5; z <= 5; z++) for (let y = 0; y <= 4; y++) setBlock(45, y, z, STONE);

const scene = { add() {}, remove() {} };
const rand = () => 0.5;
const DT = 1 / 60;
const run = (n, player) => { for (let i = 0; i < n; i++) tickFarmMobs(DT, "over", player); };
const FAR = { x: 0, y: 2, z: 0 }; // >32 blocks from every test mob below

// --- promotion predicate: every engaged owner promotes (arbiter table
// via mobMode); only wander/swim/air stay lite.
const PROMOTED = [
  ["step commit", { roam: { step: true } }],
  ["stepping flag", { stepping: true }],
  ["entry commit", { roam: { entry: true } }],
  ["smooth commit", { roam: { smooth: true } }],
  ["roam commit", { roam: { mode: "commit" } }],
  ["roam escape", { roam: { mode: "commit", escape: true } }],
  ["soak dwell", { _soakDwell: 1 }],
  ["soak face", { _soakFace: true }],
  ["soak pivot", { _soakPivot: true }],
  ["rail lane", { lane: {} }],
  ["passage note", { passage: { systematic: true } }],
  ["passage commit", { passage: {} }],
  ["nav", { nav: {} }],
  ["hop", { hop: {} }],
  ["liquid regime", { liquid: {} }],
  ["blast", { _blast: true }],
  ["yield", { _onewide: { yieldT: 1, yieldFrom: {} } }],
  ["carried", { _carried: true }],
];
for (const [label, mob] of PROMOTED) {
  assert.equal(liteBlockedState(mob), true, `lod: ${label} promotes to full tick`);
}
const LITE_OK = [
  ["plain wander", {}],
  ["empty roam", { roam: {} }],
  ["swim", { _wasFloating: true }],
  ["air fall", { vel: { y: -1 } }],
];
for (const [label, mob] of LITE_OK) {
  assert.equal(liteBlockedState(mob), false, `lod: ${label} stays lite`);
}

// --- merged geometry: no per-mob meshes at all. Bodies + tails are one
// InstancedMesh per kind for the whole herd, legs one shared
// InstancedMesh (4/mob); the debug tint rides setPaintTint (instance
// color), not paintable meshes.
for (const KIND of KINDS) {
  clearFarmMobs();
  const mob = spawnQuadrupedAt(KIND, scene, 0.5, 0.5, 2, rand, "over");
  assert.ok(mob, `lod: ${KIND} spawns`);
  assert.equal(typeof mob.root.userData.setPaintTint, "function", `lod: ${KIND} exposes the instance tint hook`);
  mob.root.userData.setPaintTint(0xff3333);
  assert.equal(mob.root.userData.tintHex, 0xff3333, "lod: tint hook stores the hex for the sync");
  mob.root.userData.setPaintTint(null);
  tickFarmMobs(DT, "over", { x: 0, y: 2, z: 0 });
  syncLegInstances("over"); // main.js drives the sync late; tests call it directly
  assert.equal(legInstanceCount(), LIVESTOCK_SPECS[KIND].legs.at.length, `lod: one ${KIND} instances its spec legs`);
  assert.equal(quadInstanceCount(KIND), 1, `lod: one ${KIND} instances one body (+tail)`);
}
clearFarmMobs();
syncLegInstances("over");
for (const KIND of KINDS) assert.equal(quadInstanceCount(KIND), 0, `lod: cleared ${KIND} instances nothing`);

// --- ghost pools (held alpha + rocket riders): a translucent mob must
// leave the shared opaque herd meshes — the herd materials are shared by
// every mob, so one mob's alpha can never live there (the regression:
// held farm mobs rendered fully opaque after instancing, because the
// alpha owner's root traverse found no meshes).
for (const KIND of KINDS) {
  clearFarmMobs();
  const held = spawnQuadrupedAt(KIND, scene, 0.5, 0.5, 2, rand, "over");
  syncLegInstances("over");
  assert.equal(quadInstanceCount(KIND), 1, "`ghost: ${KIND} starts in the herd`");
  assert.equal(heldGhostCount(KIND), 0, "ghost: no held ghost yet");
  held.root.userData.setHeldAlpha(0.35);
  syncLegInstances("over");
  assert.equal(quadInstanceCount(KIND), 0, "`ghost: held ${KIND} leaves the herd`");
  assert.equal(legInstanceCount(), 0, "ghost: held pig's legs leave the herd legs");
  assert.equal(heldGhostCount(KIND), 1, "`ghost: held ${KIND} instances on the held pool`");
  assert.equal(heldGhostLegCount(), LIVESTOCK_SPECS[KIND].legs.at.length, `ghost: held ${KIND} instances its spec ghost legs`);
  assert.ok(Math.abs(heldGhostOpacity() - 0.35) < 1e-9, "ghost: held pool opacity is the held alpha");
  held.root.userData.setHeldAlpha(1);
  syncLegInstances("over");
  assert.equal(quadInstanceCount(KIND), 1, "`ghost: released ${KIND} returns to the herd`");
  assert.equal(heldGhostCount(KIND), 0, "ghost: held pool empties on release");
  assert.equal(heldGhostLegCount(), 0, "ghost: held legs empty on release");
  // Rider ghost: hull riders share the one fade curve (mob._rideFadeOp).
  held._riding = true;
  held._rideFadeOp = 0.6;
  syncLegInstances("over");
  assert.equal(quadInstanceCount(KIND), 0, "`ghost: rider ${KIND} leaves the herd`");
  assert.equal(riderGhostCount(KIND), 1, "`ghost: rider ${KIND} instances on the rider pool`");
  assert.equal(riderGhostLegCount(), LIVESTOCK_SPECS[KIND].legs.at.length, `ghost: rider ${KIND} instances its spec ghost legs`);
  assert.ok(Math.abs(riderGhostOpacity() - 0.6) < 1e-9, "ghost: rider pool opacity is the hull curve");
  delete held._riding;
  delete held._rideFadeOp;
  syncLegInstances("over");
  assert.equal(quadInstanceCount(KIND), 1, "`ghost: unridden ${KIND} returns to the herd`");
  assert.equal(riderGhostCount(KIND), 0, "ghost: rider pool empties on unride");
}

// --- coat replacement: the tint hex is BAKED into coat-role parts of
// a per-(kind, robe, tint) geometry bucket — pink pig and white cow
// alike render the pure mode hue on the coat (no average normalization,
// no multiply), while shade parts (cow spots) darken and fixed
// parts (ink eyes) stay natural.
for (const hex of [0x2255ff, 0xffdd22]) {
  const target = new StubColor(hex);
  for (const kind of KINDS) {
    const cols = quadGeometryFor(kind, "static", 0, hex).attributes.color.array;
    // First part = body box: vertex 0 carries the exact tint.
    for (const [ch, got] of ["r", "g", "b"].map((name, i) => [name, cols[i]])) {
      assert.ok(Math.abs(got - target[ch]) < 1e-6,
        `lod: ${kind} coat vertex renders the mode hex (ch ${ch}, hex ${hex.toString(16)})`);
    }
  }
}
{
  // Cow static parts order: body (24 verts), then the two spot boxes —
  // spots are marking-slot shade parts, so under a blue tint they carry
  // the spot's darkened shade of it (contrast preserved by shading).
  const cols = quadGeometryFor("cow", "static", 0, 0x2255ff).attributes.color.array;
  const spot = new StubColor(resolveCoatColor(0x2255ff, "shade", 0x3b342f, 0xf5f0eb));
  const at = 24 * 3; // first spot box, first vertex
  for (const [ch, got] of ["r", "g", "b"].map((name, i) => [name, cols[at + i]])) {
    assert.ok(Math.abs(got - spot[ch]) < 1e-6, `lod: cow spot carries its shade under the tint (ch ${ch})`);
  }
  // Bucket routing on a live cow (the one above was cleared by the
  // ghost section).
  clearFarmMobs();
  const tintCow = spawnQuadrupedAt("cow", scene, 0.5, 0.5, 2, rand, "over");
  tintCow.root.userData.setPaintTint(0x2255ff);
  syncLegInstances("over");
  assert.equal(quadBucketCount("cow", 0, 0x2255ff), 1, "lod: tinted cow instances in the blue bucket");
  assert.equal(quadInstanceCount("cow"), 1, "lod: tint routing keeps the cow instanced");
  tintCow.root.userData.setPaintTint(null);
  syncLegInstances("over");
  assert.equal(quadBucketCount("cow", 0, null), 1, "lod: tint off returns the cow to its natural bucket");
}

for (const KIND of KINDS) {
// --- lite tier: walks + animates, stays grounded, no pauses
clearFarmMobs();
const drifter = spawnQuadrupedAt(KIND, scene, 80.5, 0.5, 2, rand, "over");
drifter.yaw = Math.PI / 2;
drifter.target = { x: 85.5, z: 0.5 };
const dx0 = drifter.pos.x, phase0 = drifter.legPhase;
run(120, FAR);
assert.equal(drifter._lod, 1, "lod: 80 blocks out is lite tier");
assert.ok(Math.hypot(drifter.pos.x - dx0, drifter.pos.z - 0.5) > 1, "lod: lite mob walks");
assert.ok(drifter.legPhase !== phase0, "lod: lite mob animates legs");
assert.ok(Math.abs(drifter.pos.y - 2) < 0.05, "lod: lite mob stays on the ground");

// --- never-freeze invariant: no two consecutive ticks with neither
// translation nor rotation over a long lite wander (turn-in-place
// ticks rotate; every other tick must translate).
clearFarmMobs();
const walker = spawnQuadrupedAt(KIND, scene, -80.5, 0.5, 2, rand, "over");
walker.yaw = Math.PI / 2;
walker.target = { x: -60.5, z: 0.5 };
let prev = { x: walker.pos.x, y: walker.pos.y, z: walker.pos.z, yaw: walker.yaw };
let freezeRun = 0, maxFreezeRun = 0;
for (let i = 0; i < 600; i++) {
  tickFarmMobs(DT, "over", FAR);
  const still = walker.pos.x === prev.x && walker.pos.y === prev.y &&
    walker.pos.z === prev.z && walker.yaw === prev.yaw;
  freezeRun = still ? freezeRun + 1 : 0;
  maxFreezeRun = Math.max(maxFreezeRun, freezeRun);
  prev = { x: walker.pos.x, y: walker.pos.y, z: walker.pos.z, yaw: walker.yaw };
}
assert.ok(maxFreezeRun <= 2, `lod: never-freeze invariant (max still run ${maxFreezeRun})`);

// --- lite staircase UP via hop (never enters step mode, never promotes)
clearFarmMobs();
const climber = spawnQuadrupedAt(KIND, scene, 38.5, -12.5, 2, rand, "over");
climber.yaw = Math.PI / 2;
climber.target = { x: 45.5, z: -12.5 };
let reachedTop = false, sawStep = false;
for (let i = 0; i < 600 && !reachedTop; i++) {
  tickFarmMobs(DT, "over", FAR);
  if (mobMode(climber) === "step") sawStep = true;
  reachedTop = climber.pos.y > 6.5;
}
assert.ok(reachedTop, `lod: lite mob climbs the staircase (x=${climber.pos.x} y=${climber.pos.y})`);
assert.equal(sawStep, false, "lod: lite climb never enters step mode (hop stays lite)");

// --- lite staircase DOWN via hop
clearFarmMobs();
const descender = spawnQuadrupedAt(KIND, scene, 45.5, -12.5, 7, rand, "over");
descender.yaw = -Math.PI / 2;
descender.target = { x: 38.5, z: -12.5 };
let reachedBottom = false;
for (let i = 0; i < 600 && !reachedBottom; i++) {
  tickFarmMobs(DT, "over", FAR);
  reachedBottom = descender.pos.y < 2.5 && descender.pos.x < 40.5;
}
assert.ok(reachedBottom, `lod: lite mob descends the staircase (x=${descender.pos.x} y=${descender.pos.y})`);

// --- lite pool crossing: floats at the shared level, exits far shore
clearFarmMobs();
const swimmer = spawnQuadrupedAt(KIND, scene, 68.5, 0.5, 2, rand, "over");
swimmer.yaw = Math.PI / 2;
swimmer.target = { x: 95.5, z: 0.5 };
const trenchYs = [];
let crossed = false;
for (let i = 0; i < 900 && !crossed; i++) {
  tickFarmMobs(DT, "over", FAR);
  const bx = Math.floor(swimmer.pos.x);
  if (bx >= 74 && bx <= 75) trenchYs.push(swimmer.pos.y);
  crossed = swimmer.pos.x > 76.5;
}
assert.ok(crossed, `lod: lite mob crosses the pool (x=${swimmer.pos.x})`);
assert.ok(trenchYs.length > 10, "lod: lite mob sampled mid-pool");
assert.ok(Math.min(...trenchYs) > 1.9,
  `lod: lite mob floats, never sunk to the bed (min y=${Math.min(...trenchYs)})`);
// The exit tick still rides at float level (surface 3 − h/3, up to
// 2.67 for the tallest kind); the dry settle onto the far bank (top 2)
// lands within a few ticks after.
for (let i = 0; i < 300 && Math.abs(swimmer.pos.y - 2) >= 0.6; i++) tickFarmMobs(DT, "over", FAR);
assert.ok(Math.abs(swimmer.pos.y - 2) < 0.6, `lod: lite mob back on dry ground after exit (y=${swimmer.pos.y})`);

// --- lite wall detour via sidestep ladder (no park, no freeze at the face)
clearFarmMobs();
const detour = spawnQuadrupedAt(KIND, scene, 42.5, 0.5, 2, rand, "over");
detour.yaw = Math.PI / 2;
detour.target = { x: 48.5, z: 0.5 };
let passedWall = false;
for (let i = 0; i < 900 && !passedWall; i++) {
  tickFarmMobs(DT, "over", FAR);
  passedWall = detour.pos.x > 45.6;
}
assert.ok(passedWall, `lod: lite mob sidesteps around the wall (x=${detour.pos.x})`);

// --- lite head-on pair: peer veto + ladder, both keep progressing
clearFarmMobs();
const p1 = spawnQuadrupedAt(KIND, scene, 60.5, 0.5, 2, rand, "over");
const p2 = spawnQuadrupedAt(KIND, scene, 69.5, 0.5, 2, rand, "over");
p1.yaw = Math.PI / 2;
p2.yaw = -Math.PI / 2;
p1.target = { x: 70.5, z: 0.5 };
p2.target = { x: 61.5, z: 0.5 };
run(600, FAR);
assert.ok(p1.pos.x > 63.5, `lod: head-on west mob progresses east (x=${p1.pos.x})`);
assert.ok(p2.pos.x < 66.5, `lod: head-on east mob progresses west (x=${p2.pos.x})`);

// --- far mob still walks (no frozen tier anywhere)
clearFarmMobs();
const far = spawnQuadrupedAt(KIND, scene, -50.5, 0.5, 2, rand, "over");
far.yaw = Math.PI / 2;
far.target = { x: -45.5, z: 0.5 };
const sx0 = far.pos.x;
run(240, { x: 90, y: 2, z: 0 }); // 140 blocks away
assert.equal(far._lod, 1, "lod: far mob is lite tier");
assert.ok(far.pos.x > sx0 + 1, "lod: far mob keeps walking");

// --- ground gone under a lite mob: falls and lands, never through
clearFarmMobs();
const faller = spawnQuadrupedAt(KIND, scene, 80.5, 0.5, 2, rand, "over");
for (let x = 79; x <= 82; x++) for (let z = -2; z <= 2; z++) setBlock(x, 1, z, AIR);
let minY = Infinity;
for (let i = 0; i < 120; i++) {
  tickFarmMobs(DT, "over", FAR);
  minY = Math.min(minY, faller.pos.y);
}
assert.ok(minY >= 0.99 && minY <= 1.05,
  `lod: distant fall lands on the remaining floor (min y=${minY})`);
for (let x = 79; x <= 82; x++) for (let z = -2; z <= 2; z++) setBlock(x, 1, z, STONE);

// --- promoted demotion (TTL): an engaged mob far away past its TTL
// abandons the state (roam cleared) and walks on in lite — no freeze,
// no permanent full-tick population accumulating while roaming.
clearFarmMobs();
const stale = spawnQuadrupedAt(KIND, scene, 60.5, 0.5, 2, rand, "over");
stale.yaw = Math.PI / 2;
stale.target = { x: 70.5, z: 0.5 };
stale.roam = { mode: "commit" };
stale._promotedAge = 99;
assert.equal(promotedMobCount("over"), 1, "lod: one promoted mob before demotion");
run(60, FAR);
assert.equal(stale.roam, null, "lod: TTL demotion abandons the engaged state");
assert.equal(promotedMobCount("over"), 0, "lod: no promoted mobs after demotion");
assert.ok(stale.pos.x > 61.5, `lod: demoted mob keeps walking in lite (x=${stale.pos.x})`);

// --- promoted demotion (expired batch): every stale promoted mob
// demotes in the same partition pass, before any full tick touches it.
clearFarmMobs();
const batch = [];
for (let i = 0; i < 20; i++) {
  const m = spawnQuadrupedAt(KIND, scene, 60.5 + i, -8.5, 2, rand, "over");
  if (!m) continue;
  m.yaw = Math.PI / 2;
  m.target = { x: 90.5, z: -8.5 };
  m.roam = { mode: "commit" };
  m._promotedAge = 99;
  batch.push(m);
}
run(30, FAR);
assert.ok(batch.length >= 18, `lod: batch spawned (${batch.length})`);
assert.ok(batch.every((m) => m.roam == null), "lod: expired batch all demoted");
assert.equal(promotedMobCount("over"), 0, "lod: promotion budget restored");

// --- no playerPos: legacy all-near behavior (headless rigs)
clearFarmMobs();
const legacy = spawnQuadrupedAt(KIND, scene, 30.5, 0.5, 2, rand, "over");
for (let i = 0; i < 30; i++) tickFarmMobs(DT, "over");
assert.ok(Number.isFinite(legacy.pos.x + legacy.pos.y + legacy.pos.z), "lod: no-playerPos tick runs");
assert.equal(legacy._lod ?? 0, 0, "lod: no playerPos keeps everyone near");

} // KINDS

// --- late-sync wiring: instance matrices snapshot after every late
// mover (hold pose, hull pin), or a held mob renders one frame stale.
{
  const mainSrc = readFileSync(new URL("../../../main.js", import.meta.url), "utf8");
  const syncAt = mainSrc.lastIndexOf("syncLegInstances(dim);");
  assert.ok(syncAt > mainSrc.indexOf("tickHeld("), "wiring: instance sync runs after the hold pose");
  assert.ok(syncAt < mainSrc.lastIndexOf("renderer.render(scene, camera);"), "wiring: instance sync runs before the render");
  const farmSrc = readFileSync(new URL("../../../src/mobs/farm.js", import.meta.url), "utf8");
  const tickSrc = farmSrc.slice(farmSrc.indexOf("export function tickFarmMobs"));
  assert.ok(!tickSrc.includes("syncLegInstances(dimName);"), "wiring: the farm tick no longer syncs instances");
  const hookSrc = readFileSync(new URL("../../../src/player/hook.js", import.meta.url), "utf8");
  assert.ok(hookSrc.includes("root.userData?.setHeldAlpha"), "wiring: setMobAlpha forwards to the held-alpha hook");
  const rocketSrc = readFileSync(new URL("../../../src/vehicles/rocket.js", import.meta.url), "utf8");
  assert.ok(rocketSrc.includes("mob._rideFadeOp = op;"), "wiring: riders publish the shared fade curve for farm ghosts");
  console.log("PASS late-sync-wiring");
}

// --- far mobs take the same steps: none ever stands past a step it does not
// fit on the two reference pictures (stepedge.js, step-rig.mjs) -------------
{
  const { BLOCKED, DIRS8, PICTURES, Y0, buildPicture } = await import("./step-rig.mjs");
  const { commitStanceCellY } = await import("../../../src/mobs/step.js");
  for (const kind of KINDS) for (const pic of ["ex1", "ex2"]) for (const dir of DIRS8) for (const down of [true, false]) {
    const b = BLOCKED[pic][kind];
    if (!b.length || (kind === "cat" && pic === "ex1")) continue; // the cat goes over X
    clearFarmMobs();
    const s = buildPicture(pic, dir, true), n = PICTURES[pic].treads;
    const from = s.tread(down ? n : 1), end = s.tread(down ? 1 : n), stop = down ? Math.max(...b) + 1 : Math.min(...b);
    const m = spawnQuadrupedAt(kind, scene, from.x + 0.5, from.z + 0.5, from.y, () => 0.5, "over", { exact: true, yaw: 0 });
    if (!m) continue;
    for (let i = 0; i < 600; i++) {
      m.target = { x: end.x + 0.5, z: end.z + 0.5 };
      tickFarmMobs(1 / 60, "over", { x: 500, y: 0, z: 500 });
      const on = commitStanceCellY(m) - Y0 - 1, t = s.tread(on);
      if (on < 1 || t.x !== Math.floor(m.pos.x) || t.z !== Math.floor(m.pos.z)) continue;
      assert.ok(down ? on >= stop : on <= stop, `lite steps: ${kind} ${pic} ${dir} never past tread ${stop} (on ${on})`);
    }
  }
  clearFarmMobs();
  console.log("PASS lite-steps");
}
// --- far mobs meeting: a herd on two fields joined by a 1-wide bridge ---------
{
  const bridge = () => {
    clearFarmMobs(); resetWorld("over"); setDimension("over");
    for (let x = 1; x <= 4; x++) setBlock(x, 20, 0, STONE);
    for (let x = -5; x <= 0; x++) for (let z = -3; z <= 3; z++) { setBlock(x, 20, z, STONE); setBlock(x + 10, 20, z, STONE); }
  };
  const put = (kind, x, z, yaw, r = () => 0.5) => spawnQuadrupedAt(kind, scene, x, z, 21, r, "over", { exact: true, yaw });
  const AWAY = { x: 500, y: 0, z: 500 };
  const over = (a, b) => Math.hypot(a.pos.x - b.pos.x, a.pos.z - b.pos.z) < a.hw + b.hw - 0.05;
  for (const seed of [1, 2]) {
    bridge();
    let s = seed * 7919;
    const r = () => (s = (s * 16807) % 2147483647) / 2147483647;
    const ms = Array.from({ length: 10 }, (_, i) => put(KINDS[i % KINDS.length], i % 2 ? 6.5 + (i % 3) * 1.4 : -0.5 - (i % 3) * 1.4, -2.5 + i * 0.55, i % 2 ? -Math.PI / 2 : Math.PI / 2, r)).filter(Boolean);
    for (const m of ms) m.rand = r;
    let touching = 0, still = 0;
    const idle = new Map();
    for (let t = 0; t < 3600; t++) {
      const was = ms.map((m) => [m.pos.x, m.pos.z, m.yaw]);
      tickFarmMobs(1 / 60, "over", AWAY);
      ms.forEach((m, i) => { const same = m.pos.x === was[i][0] && m.pos.z === was[i][1] && m.yaw === was[i][2]; idle.set(m, same ? (idle.get(m) ?? 0) + 1 : 0); still = Math.max(still, idle.get(m)); });
      for (let i = 0; i < ms.length; i++) for (let j = i + 1; j < ms.length; j++) if (over(ms[i], ms[j])) touching++;
    }
    assert.ok(touching <= 60, `lite herd #${seed}: bodies overlap ${touching} ticks in all`);
    assert.ok(still <= 30, `lite herd #${seed}: nobody stands still (${still} ticks)`);
  }
  for (const ka of KINDS) for (const kb of KINDS) {
    // Both inside: they pass through each other, whatever the kinds.
    bridge();
    let a = put(ka, 1.5, 0.5, Math.PI / 2), b = put(kb, 4.5, 0.5, -Math.PI / 2);
    if (!a || !b) continue;
    for (let t = 0; t < 360 && !(a.pos.x > 5.5 && b.pos.x < 0.5); t++) { a.target = { x: 7.5, z: 0.5 }; b.target = { x: -1.5, z: 0.5 }; tickFarmMobs(1 / 60, "over", AWAY); }
    assert.ok(a.pos.x > 5.5 && b.pos.x < 0.5, `lite ${ka}/${kb}: both get across (${a.pos.x.toFixed(1)}, ${b.pos.x.toFixed(1)})`);
    // One inside: the other, about to enter, goes elsewhere.
    bridge();
    a = put(ka, -0.5, 0.5, Math.PI / 2); b = put(kb, 4.5, 0.5, -Math.PI / 2);
    a.target = { x: 6.5, z: 0.5 };
    for (let t = 0; t < 240 && b.pos.x > 1; t++) { b.target = { x: -3.5, z: 0.5 }; tickFarmMobs(1 / 60, "over", AWAY); assert.ok(a.pos.x < 1.5 || b.pos.x < 1, `lite ${ka}/${kb}: the one outside stays out`); }
    assert.ok(b.pos.x <= 1, `lite ${ka}/${kb}: the one inside comes out`);
  }
  // Set down in contact, two mobs walk apart instead of sticking together.
  bridge();
  const a = put("pig", -3, 0.5, Math.PI / 2), b = put("cow", -1.5, 0.5, -Math.PI / 2);
  b.pos.x = a.pos.x + 0.3;
  for (let t = 0; t < 600 && over(a, b); t++) tickFarmMobs(1 / 60, "over", AWAY);
  assert.ok(!over(a, b), "lite: two mobs in contact walk apart");
  clearFarmMobs();
  console.log("PASS lite-meetings");
}
console.log("lod: all PASS");
