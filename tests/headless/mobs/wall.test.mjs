// Touch wall-following: the REAL mover on REAL voxels, headless.
// A wall touch latches a virtual 1-wide corridor (real wall + invisible
// complementary wall) with 50/50 probability — admit or keep roaming —
// and the unchanged servo walks it parallel and glued: yaw locked on the
// cardinal lane axis (never diagonal), lateral glued at 0.5 from the face.
// Rides run on a roam-clock budget (uniform 2–8 s, like roam commits),
// then quit to roam at a deflected heading (or keep riding when boxed in).
// The legacy rigs below pin the pre-budget ride (mob.pinWallRide: always
// latch, never expire) so they assert geometry, not probability; the
// entry/budget/keep-riding rigs at the end run unpinned (a vanished wall
// still releases even a pinned ride — pin only skips the entry draw and
// the roam-clock budget, never the wall-gone abandon). Junctions keep
// the same physical wall (forced, straights first); wall ends round the
// corner (inner and outer, all four directions, stepped 1-bloc zigzags
// paraded) or U-turn in place. A ride
// never switches walls (same face plane on straights — stepped ±1 treads
// included when tip-connected — tip-connected takes
// on turns — refused takes U-turn, never a stranger wall) and only a
// genuinely continuing 1-wide corridor hands over to the rail.
// Blue = touch ride (wallFollow).
import { KINDS } from "./kinds.mjs";
import assert from "node:assert/strict";
import { AIR, STONE, LOG, PORTAL, OBSIDIAN } from "../../../src/core/blocks.js";
import { setDimension, resetWorld, setBlock } from "../../../src/core/store.js";
import { LIVESTOCK_SPECS, specCircles } from "../../../src/mobs/livestock.js";
import { FARM_WALK, tickFarmMob, aabbIntersectsSolid, TURN_HOLD_TICKS } from "../../../src/mobs/mover.js";
import { NO_EXPIRY } from "../../../src/mobs/step.js";
import { makeCellFree } from "../../../src/mobs/step.js";
import { FOLLOW_RANGE, SPAN_MIN, SPAN_MAX, latchTouchWall, latchFlankTouch, wallQuitHeading } from "../../../src/mobs/roam.js";
import { clearEntryClaims } from "../../../src/mobs/entry.js";

const FEET = 1;
const DT = 1 / 60;

function mulberry32(a) {
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 0xf) | 0, 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function flat(x0, x1, z0, z1) {
  resetWorld("over");
  clearEntryClaims();
  setDimension("over");
  for (let x = x0; x <= x1; x++) for (let z = z0; z <= z1; z++) setBlock(x, 0, z, STONE);
}

let KIND = "pig";
// Rig walls stay unclimbable for the loop kind: top beyond feet + dry
// stepUp (pig/cow top 3, the original y1..2 walls; the cat steps 5).
function wall(x, z) {
  const top = Math.max(3, FEET + (LIVESTOCK_SPECS[KIND].stepUp ?? 0) + 1);
  for (let y = 1; y < top; y++) setBlock(x, y, z, STONE);
}

function makeMob(x, z, yaw, rand, kind = KIND) {
  const spec = LIVESTOCK_SPECS[kind];
  const shape = specCircles(spec);
  return {
    type: kind, dim: "over", pos: { x, y: FEET, z }, vel: { y: 0 },
    hw: shape.hw, h: shape.h, nose: shape.nose, tail: shape.tail,
    maxDrop: spec.drop ?? 1, stepUp: spec.stepUp ?? 0, alive: true, root: null,
    floatCapable: true,
    yaw, yawTarget: yaw, target: null, wanderT: NO_EXPIRY,
    legPhase: 0, speed: FARM_WALK, rand,
    stuckT: 0, lastX: x, lastZ: z, fallFrom: FEET, lane: null, servoStall: 0,
    blendFrom: null, blendT: 0, roam: null, followLine: null, followCool: 0,
    turnHold: 0,
    entryScanT: 0, jrng: null, wallFollow: false, oneWide: false, tunnelPass: false, inPassage: false, passage: null,
    entryCoolT: 0, entryCoolKey: null,
    pinWallRide: true, // legacy rigs: always latch, never expire
  };
}

// Drive a mob with a fixed far target; record blue (touch ride) ticks.
function run(mob, target, ticks) {
  const trace = [];
  for (let t = 0; t < ticks; t++) {
    tickFarmMob(mob, DT, () => target, mob.rand);
    trace.push({
      x: mob.pos.x, z: mob.pos.z, yaw: mob.yaw,
      lane: mob.lane ? mob.lane.axis : null,
      fl: mob.followLine ? { ...mob.followLine } : null,
      blue: mob.wallFollow === true,
      entry: mob.roam?.entry === true,
    });
    assert.ok(!aabbIntersectsSolid(mob.pos.x, mob.pos.y, mob.pos.z, mob.hw, mob.h),
      `body in wall @tick${t} (${mob.pos.x.toFixed(2)},${mob.pos.z.toFixed(2)})`);
  }
  return trace;
}

function yawDiff(a, b) {
  let d = a - b;
  while (d > Math.PI) d -= Math.PI * 2;
  while (d < -Math.PI) d += Math.PI * 2;
  return Math.abs(d);
}

// Real wall within latch range on the followed side (anti-phantom: a
// blue tick with only void or open field around is a phantom ride).
function realWallNear(mob, fl) {
  const latIsX = fl.axis === 0 || fl.axis === Math.PI;
  const dir = -fl.side; // world-lateral sign toward the real wall
  const lat = latIsX ? mob.pos.x : mob.pos.z;
  const cellFree = makeCellFree(mob);
  const cx = Math.floor(mob.pos.x), cz = Math.floor(mob.pos.z);
  for (let k = 1; k < 4; k++) {
    const bx = latIsX ? cx + dir * k : cx, bz = latIsX ? cz : cz + dir * k;
    if (!cellFree(bx, bz)) {
      const face = latIsX ? (dir > 0 ? bx : bx + 1) : (dir > 0 ? bz : bz + 1);
      return (face - lat) * dir <= FOLLOW_RANGE + 0.05;
    }
  }
  return false;
}

// Blue ticks outside corner-blend windows (30 ticks after each lane- or
// line-change): the entry sweep and the servo blend legitimately pass
// through oblique yaws for ~0.5 s, exactly like 1-wide corridor turns —
// steady diagonal cruising outside those windows is the bug. Pure blues
// never slide, so a residual offset is walked off by an anchored
// S-curve (yaw legitimately off-axis while it converges): a point only
// counts when it is itself settled (glued within 0.12 of the line —
// the rigs' collage tolerance — and yaw-aligned); the >= 30 ticks
// floor is kept.
function steadyBlue(trace) {
  let lastChange = -100, prevKey = null;
  return trace.filter((p, i) => {
    const key = `${p.lane}|${p.fl ? `${p.fl.axis}:${p.fl.line}` : ""}`;
    if (key !== prevKey) { lastChange = i; prevKey = key; }
    if (!p.blue || !p.fl) return false;
    const latIsX = Math.abs(Math.sin(p.fl.axis)) < 0.5;
    const lat = latIsX ? p.x : p.z;
    const settled = Math.abs(lat - p.fl.line) < 0.12 && yawDiff(p.yaw, p.fl.axis) < 0.06;
    return settled && i - lastChange >= 30;
  });
}

for (KIND of KINDS) {
  clearEntryClaims();

// --- touch latches every time when pinned (legacy 100%: no gate draw,
// no budget — geometry asserts below run unpinned in the entry rigs).
// Straight-on touches (heading within INTENT_ALIGN_TOL of the wall normal)
// draw lots between both parallels; oblique touches keep their sense
// (target side, else the yaw tiebreak). Either way the ride is
// permanent while pinned: still blue at the end. ---
for (let seed = 1; seed <= 6; seed++) {
  flat(-8, 8, -4, 8);
  for (let x = -4; x <= 4; x++) wall(x, 2);
  const oblique = seed % 2 === 0;
  const mob = makeMob(-3.5, 1.0, oblique ? 0.5 : 0, mulberry32(seed));
  const trace = run(mob, { x: -3.5, z: 30 }, 400);
  const latched = trace.findIndex((p) => p.fl);
  assert.ok(latched >= 0 && latched < 300, `seed${seed}: touch latches (first ${latched})`);
  const fl = trace[latched].fl;
  assert.ok(Math.abs(fl.line - 1.5) < 1e-9, `seed${seed}: glued line at cell centre (${fl.line})`);
  assert.ok(trace[latched].blue, `seed${seed}: blue on latch`);
  if (oblique) {
    assert.ok(trace[latched].lane === Math.PI / 2, `seed${seed}: oblique keeps its sense (east)`);
  } else {
    assert.ok(trace[latched].lane === Math.PI / 2 || trace[latched].lane === -Math.PI / 2,
      `seed${seed}: straight-on draws a parallel (lane=${trace[latched].lane})`);
  }
  assert.ok(fl.touch === true, `seed${seed}: permanent touch ride`);
  assert.ok(trace[trace.length - 1].blue, `seed${seed}: still glued at the end (no clock expiry)`);
}
console.log("PASS touch-latch-pinned");

// --- straight-on draws lots: both parallels come out across seeds ---
{
  let east = 0, west = 0;
  for (let seed = 1; seed <= 24; seed++) {
    flat(-8, 8, -4, 8);
    for (let x = -4; x <= 4; x++) wall(x, 2);
    const mob = makeMob(-3.5, 1.0, 0, mulberry32(seed));
    const trace = run(mob, { x: -3.5, z: 30 }, 400);
    const latched = trace.findIndex((p) => p.fl);
    assert.ok(latched >= 0, `draw seed${seed}: latched`);
    // Even with a target due north, a straight-on touch ignores it.
    if (trace[latched].lane === Math.PI / 2) east++;
    else if (trace[latched].lane === -Math.PI / 2) west++;
    else assert.fail(`draw seed${seed}: lane=${trace[latched].lane}`);
  }
  assert.ok(east >= 4 && west >= 4, `draw: both sides come out (east=${east} west=${west})`);
}
console.log("PASS headon-draw");

// --- oblique touches keep their sense on every seed, both lean sides
// (target offset to the leaning side, as in game) ---
for (const [yaw, tx, want, name] of [[0.5, 1.0, Math.PI / 2, "right"], [-0.5, -8.0, -Math.PI / 2, "left"]]) {
  for (let seed = 1; seed <= 6; seed++) {
    flat(-8, 8, -4, 8);
    for (let x = -4; x <= 4; x++) wall(x, 2);
    const mob = makeMob(-3.5, 1.0, yaw, mulberry32(seed));
    const trace = run(mob, { x: tx, z: 30 }, 400);
    const latched = trace.findIndex((p) => p.fl);
    assert.ok(latched >= 0 && latched < 300, `oblique-${name} seed${seed}: latches`);
    assert.ok(trace[latched].lane === want, `oblique-${name} seed${seed}: keeps its sense`);
    assert.ok(trace[trace.length - 1].blue, `oblique-${name} seed${seed}: still glued`);
  }
}
console.log("PASS oblique-keeps-sense");

// --- flank graze: walking parallel with the wall rubbing the side
// latches at once (contact is contact, whatever the angle), then glued ---
{
  flat(-10, 10, -4, 8);
  for (let x = -6; x <= 6; x++) wall(x, 2);
  const mob = makeMob(-5.5, 1.6, Math.PI / 2, mulberry32(31));
  const trace = run(mob, { x: 10, z: 1.6 }, 600);
  const latched = trace.findIndex((p) => p.fl);
  assert.ok(latched >= 0 && latched < 50, `graze: flank contact latches (first ${latched})`);
  assert.ok(trace[latched].fl.touch === true, `graze: permanent touch ride`);
  const ride = steadyBlue(trace).filter((p) => p.fl.axis === Math.PI / 2);
  assert.ok(ride.length > 40, `graze: glued ride holds (${ride.length} ticks)`);
  for (const p of ride) {
    assert.ok(Math.abs(p.z - 1.5) < 0.12, `graze: 0.5 off the face (z=${p.z.toFixed(2)})`);
    assert.ok(yawDiff(p.yaw, Math.PI / 2) < 0.06, `graze: cardinal yaw`);
  }
}
console.log("PASS flank-graze");

// --- lone wall walk: parallel at 1.5 m (past graze range) never engages
// a lane — open roam owns every tick, the 1-wide rail stays out ---
{
  flat(-24, 24, -8, 8);
  for (let x = -20; x <= 20; x++) wall(x, 2);
  const mob = makeMob(0.5, 0.5, Math.PI / 2, mulberry32(15));
  const trace = run(mob, { x: 30, z: 0.5 }, 600);
  assert.ok(trace.every((p) => p.lane == null), `nograb: never a lane alongside a lone wall`);
  assert.ok(trace.every((p) => !p.blue), `nograb: never a ride without contact`);
  assert.ok(mob.pos.x > 8, `nograb: roam makes progress (x=${mob.pos.x.toFixed(1)})`);
  assert.ok(trace.every((p) => p.z < 2), `nograb: never through the wall`);
}
console.log("PASS no-grab-lone-wall");

// --- long straight: glued 0.5, cardinal yaw (never diagonal), no U-turn,
// then the tip is rounded (never marched past, never released): the ride
// stays blue around the end face and back along the other side ---
{
  flat(-10, 24, -4, 8);
  for (let x = -6; x <= 6; x++) wall(x, 2);
  const mob = makeMob(-5.5, 1.0, 0.5, mulberry32(7));
  const target = { x: -5.5, z: 30 };
  const trace = [];
  for (let t = 0; t < 1500 && mob.pos.x < 5.5; t++) {
    tickFarmMob(mob, DT, () => target, mob.rand);
    trace.push({
      x: mob.pos.x, z: mob.pos.z, yaw: mob.yaw,
      lane: mob.lane ? mob.lane.axis : null,
      fl: mob.followLine ? { ...mob.followLine } : null,
      blue: mob.wallFollow === true,
      ph: 1,
    });
    assert.ok(!aabbIntersectsSolid(mob.pos.x, mob.pos.y, mob.pos.z, mob.hw, mob.h),
      `glued: body in wall @tick${t}`);
  }
  assert.ok(mob.pos.x >= 5.5, `glued: traversed the wall (x=${mob.pos.x.toFixed(1)})`);
  const blue = steadyBlue(trace);
  assert.ok(blue.length > 200, `glued: follow holds (${blue.length} steady blue ticks)`);
  for (const p of blue) {
    assert.ok(Math.abs(p.z - 1.5) < 0.12, `glued: 0.5 off the face (z=${p.z.toFixed(2)})`);
    assert.ok(yawDiff(p.yaw, Math.PI / 2) < 0.06, `glued: cardinal yaw (yaw=${p.yaw.toFixed(2)})`);
    assert.ok(p.lane === Math.PI / 2, `glued: never U-turns while blue`);
  }
  for (let t = 0; t < 400; t++) {
    tickFarmMob(mob, DT, () => target, mob.rand);
    trace.push({
      x: mob.pos.x, z: mob.pos.z, yaw: mob.yaw,
      lane: mob.lane ? mob.lane.axis : null,
      fl: mob.followLine ? { ...mob.followLine } : null,
      blue: mob.wallFollow === true,
      ph: 2,
    });
    assert.ok(!aabbIntersectsSolid(mob.pos.x, mob.pos.y, mob.pos.z, mob.hw, mob.h),
      `glued tip: body in wall @tick${t}`);
  }
  // Rounded the tip instead of marching past: swung around the end (past
  // the last wall cell, off the south face) and still blue — the wall is
  // followed, not left, and never phantom-marched east into the void.
  const phase2 = trace.filter((p) => p.ph === 2);
  assert.ok(phase2.some((p) => p.blue && p.x > 6.4 && p.z > 1.6),
    `glued: rounded the tip instead of marching past`);
  assert.ok(phase2[phase2.length - 1].blue, `glued: still glued at the end`);
  assert.ok(Math.max(...phase2.map((p) => p.x)) < 12,
    `glued: no runaway east march`);
  // Anti-phantom over the whole ride: every steady blue tick has a real
  // wall face in latch range (grace on fresh lines still pulling in).
  for (const p of blue) {
    assert.ok((p.fl.fresh ?? 0) > 0 || realWallNear({ pos: { x: p.x, y: FEET, z: p.z }, h: 1.3, maxDrop: 1 }, p.fl),
      `glued: no phantom ride (${p.x.toFixed(1)},${p.z.toFixed(1)})`);
  }
}
console.log("PASS glued-parallel");

// --- inner corner: L wall, turn in and keep the wall, still glued ---
{
  flat(-8, 10, -4, 10);
  for (let z = 0; z <= 1; z++) wall(2, z); // east stem wall (continuity breaker)
  for (let x = 2; x <= 5; x++) wall(x, 1); // arm south wall (lane z=2 glued)
  const mob = makeMob(1.0, 0.5, Math.PI / 2 - 0.5, mulberry32(11));
  const trace = run(mob, { x: 1.3, z: 30 }, 1200);
  const blue = trace.filter((p) => p.blue);
  assert.ok(blue.length > 100, `inner: follow holds (${blue.length} blue ticks)`);
  const turned = trace.findIndex((p) => p.fl && p.fl.axis === Math.PI / 2);
  assert.ok(turned >= 0, `inner: turned east into the arm`);
  const arm = steadyBlue(trace.slice(turned))
    .filter((p) => p.fl.axis === Math.PI / 2 && Math.abs(p.fl.line - 2.5) < 1e-9);
  assert.ok(arm.length > 40, `inner: keeps following in the arm (${arm.length} ticks)`);
  for (const p of arm) {
    assert.ok(Math.abs(p.z - 2.5) < 0.15, `inner: glued in the arm (z=${p.z.toFixed(2)})`);
    assert.ok(yawDiff(p.yaw, Math.PI / 2) < 0.06, `inner: cardinal yaw in the arm`);
  }
  assert.ok(trace.some((p) => p.blue && Math.abs((p.fl?.line ?? 0) - 2.5) < 1e-9 && p.x > 4),
    `inner: cruised the arm (reached x>4 glued)`);
}
console.log("PASS inner-corner");

// --- turn purity: a pure blue never displaces laterally to its yaw —
// engagement, inner/outer turns and straights all walk along the live
// yaw (anchored approaches/swings, S-curve re-anchors), exactly like
// 1-wide junction turns; collage is reached by geometry, not sliding. ---
{
  const perpAt = (trace, i) => {
    const dx = trace[i].x - trace[i - 1].x, dz = trace[i].z - trace[i - 1].z;
    return Math.abs(dx * -Math.cos(trace[i].yaw) + dz * Math.sin(trace[i].yaw));
  };
  // Engagement: fresh lane from lane-less, anchored swing in progress.
  {
    flat(-10, 24, -4, 8);
    for (let x = -6; x <= 6; x++) wall(x, 2);
    const mob = makeMob(-5.5, 1.0, 0.5, mulberry32(7));
    const trace = [];
    for (let t = 0; t < 400 && mob.pos.x < 5.5; t++) {
      tickFarmMob(mob, DT, () => ({ x: -5.5, z: 30 }), mob.rand);
      trace.push({
        x: mob.pos.x, z: mob.pos.z, yaw: mob.yaw, blue: mob.wallFollow === true,
        anchored: (mob.turn?.anchor ?? null) != null,
      });
    }
    const firstBlue = trace.findIndex((p) => p.blue);
    assert.ok(firstBlue >= 0, "turn-purity-engage: ride engaged");
    let swingTicks = 0, walkTicks = 0, maxPerp = 0;
    for (let i = Math.max(1, firstBlue + 1); i < trace.length && trace[i].blue; i++) {
      if (trace[i].anchored) {
        swingTicks++;
        const dx = trace[i].x - trace[i - 1].x, dz = trace[i].z - trace[i - 1].z;
        if (Math.hypot(dx, dz) >= 0.4 * mob.speed * DT) walkTicks++;
      }
      maxPerp = Math.max(maxPerp, perpAt(trace, i));
    }
    assert.ok(swingTicks > 0, "turn-purity-engage: anchored swing window exists");
    assert.ok(walkTicks / swingTicks >= 0.6,
      `turn-purity-engage: swing walks an arc, never pivots (${walkTicks}/${swingTicks} ticks at stride)`);
    assert.ok(maxPerp < 1e-3,
      `turn-purity-engage: no lateral displacement anywhere on the ride (maxPerp=${maxPerp.toFixed(4)})`);
    assert.ok(trace.some((p) => p.blue && Math.abs(p.z - 1.5) < 0.12 && yawDiff(p.yaw, Math.PI / 2) < 0.06),
      "turn-purity-engage: collage reached after the turn");
  }
  // Inner corner: anchored swing into the arm.
  {
    flat(-8, 10, -4, 10);
    for (let z = 0; z <= 1; z++) wall(2, z);
    for (let x = 2; x <= 5; x++) wall(x, 1);
    const mob = makeMob(1.0, 0.5, Math.PI / 2 - 0.5, mulberry32(11));
    const trace = [];
    for (let t = 0; t < 1200; t++) {
      tickFarmMob(mob, DT, () => ({ x: 1.3, z: 30 }), mob.rand);
      trace.push({
        x: mob.pos.x, z: mob.pos.z, yaw: mob.yaw, blue: mob.wallFollow === true,
        anchored: (mob.turn?.anchor ?? null) != null,
        axis: mob.lane ? mob.lane.axis : null,
      });
    }
    const turned = trace.findIndex((p) => p.axis === Math.PI / 2 && p.anchored);
    assert.ok(turned >= 0, "turn-purity-inner: anchored turn into the arm");
    let maxPerp = 0, anchoredTicks = 0, walkTicks = 0;
    for (let i = turned + 1; i < trace.length && trace[i].blue && i < turned + 600 && trace[i].axis === Math.PI / 2; i++) {
      if (trace[i].anchored) {
        anchoredTicks++;
        const dx = trace[i].x - trace[i - 1].x, dz = trace[i].z - trace[i - 1].z;
        if (Math.hypot(dx, dz) >= 0.4 * mob.speed * DT) walkTicks++;
      }
      maxPerp = Math.max(maxPerp, perpAt(trace, i));
    }
    assert.ok(anchoredTicks > 0 && walkTicks / anchoredTicks >= 0.6,
      `turn-purity-inner: swing walks an arc, never pivots (${walkTicks}/${anchoredTicks} ticks at stride)`);
    assert.ok(maxPerp < 1e-3,
      `turn-purity-inner: no lateral displacement anywhere after the turn (maxPerp=${maxPerp.toFixed(4)})`);
    assert.ok(trace.some((p) => p.blue && p.x > 4 && Math.abs(p.z - 2.5) < 0.06),
      "turn-purity-inner: collage reached in the arm after the turn");
  }
  // Outer corner: the held rounding swing (turnHold) likewise walks
  // an arc (no pivot); its residual is corrected by the sanctioned
  // pinch slide, so only the arc metric is asserted here.
  {
    flat(-8, 10, -4, 10);
    for (let x = -4; x <= 2; x++) wall(x, 2); // row ends at x=2
    for (let z = 2; z <= 6; z++) wall(2, z); // column rises north from the tip
    const mob = makeMob(-3.5, 1.0, 0.5, mulberry32(13));
    const trace = [];
    for (let t = 0; t < 1700; t++) {
      tickFarmMob(mob, DT, () => ({ x: -3.5, z: 30 }), mob.rand);
      trace.push({
        x: mob.pos.x, z: mob.pos.z, yaw: mob.yaw, blue: mob.wallFollow === true,
        axis: mob.lane ? mob.lane.axis : null,
        swinging: (mob.turnHold ?? 0) > 0 && (mob.blendT ?? 0) < 1 && mob.lane?.axis === 0,
      });
    }
    const start = trace.findIndex((p) => p.swinging);
    assert.ok(start >= 0, "turn-purity-outer: held rounding swing exists");
    let maxPerp = 0, ticks = 0, walkTicks = 0;
    for (let i = start + 1; i < trace.length && trace[i].blue; i++) {
      if (trace[i].swinging) {
        ticks++;
        const dx = trace[i].x - trace[i - 1].x, dz = trace[i].z - trace[i - 1].z;
        if (Math.hypot(dx, dz) >= 0.4 * mob.speed * DT) walkTicks++;
      }
      maxPerp = Math.max(maxPerp, perpAt(trace, i));
    }
    assert.ok(ticks > 3, `turn-purity-outer: swing window traced (${ticks} ticks)`);
    assert.ok(walkTicks / ticks >= 0.6,
      `turn-purity-outer: swing walks an arc, never pivots (${walkTicks}/${ticks} ticks at stride)`);
  }
}
console.log("PASS blue-turn-purity");

// --- outer corner: wall tip rounds onto the perpendicular face ---
{
  flat(-8, 10, -4, 10);
  for (let x = -4; x <= 2; x++) wall(x, 2); // row ends at x=2
  for (let z = 2; z <= 6; z++) wall(2, z); // column rises north from the tip
  const mob = makeMob(-3.5, 1.0, 0.5, mulberry32(13));
  const trace = run(mob, { x: -3.5, z: 30 }, 1700);
  const blue = trace.filter((p) => p.blue);
  assert.ok(blue.length > 100, `outer: follow holds (${blue.length} blue ticks)`);
  const north = steadyBlue(trace)
    .filter((p) => p.fl && p.fl.axis === 0 && p.x > 2.5 && p.x < 5 && p.z > 2);
  assert.ok(north.length > 30, `outer: glued north along the column (${north.length} ticks)`);
  for (const p of north.slice(-30)) {
    assert.ok(Math.abs(p.x - 3.5) < 0.15, `outer: glued 0.5 off the column (x=${p.x.toFixed(2)})`);
  }
  assert.ok(trace.some((p) => p.blue && p.fl && p.fl.axis === 0 &&
    Math.abs(p.fl.line - 3.5) < 1e-9 && p.z > 6),
    `outer: rounded the tip onto the column face`);
}
console.log("PASS outer-corner");

// --- inner corner, nose blocked: the perpendicular arm stops the ride,
// turn into it (same wall, same side) instead of U-turning ---
{
  flat(-8, 10, -4, 10);
  for (let x = -4; x <= 2; x++) wall(x, 2); // row, south face z=2
  for (let z = -2; z <= 2; z++) wall(3, z); // blocking column: nose hits it
  const mob = makeMob(-3.5, 1.0, 0.5, mulberry32(21));
  const trace = run(mob, { x: -3.5, z: 30 }, 1500);
  const blue = trace.filter((p) => p.blue);
  assert.ok(blue.length > 100, `inner-nose: follow holds (${blue.length} blue ticks)`);
  const turned = trace.findIndex((p) => p.fl && p.fl.axis === Math.PI);
  assert.ok(turned >= 0, `inner-nose: turned south into the arm, no U-turn`);
  const arm = steadyBlue(trace.slice(turned))
    .filter((p) => p.fl.axis === Math.PI && Math.abs(p.fl.line - 2.5) < 1e-9);
  assert.ok(arm.length > 40, `inner-nose: keeps following in the arm (${arm.length} ticks)`);
  for (const p of arm) {
    assert.ok(Math.abs(p.x - 2.5) < 0.15, `inner-nose: glued in the arm (x=${p.x.toFixed(2)})`);
    assert.ok(yawDiff(p.yaw, Math.PI) < 0.06, `inner-nose: cardinal yaw in the arm`);
  }
  assert.ok(trace.some((p) => p.blue && p.fl && Math.abs(p.fl.line - 2.5) < 1e-9 && p.z < -1),
    `inner-nose: cruised the arm (reached z<-1 glued)`);
}
console.log("PASS inner-nose-blocked");

// --- outer corner westbound: mirror of outer-corner — ride west, round
// the west tip south onto the column (no U-turn); the tip scan walks
// signed steps so west/south travel finds the true tip ---
{
  flat(-10, 8, -4, 10);
  for (let x = -2; x <= 4; x++) wall(x, 2); // row ends at x=-2
  for (let z = -4; z <= 2; z++) wall(-2, z); // column descends south from the tip
  const mob = makeMob(3.5, 1.0, -0.5, mulberry32(13));
  const trace = run(mob, { x: -30, z: 30 }, 1700);
  const blue = trace.filter((p) => p.blue);
  assert.ok(blue.length > 100, `outer-west: follow holds (${blue.length} blue ticks)`);
  const south = (p) => p.fl && Math.abs(Math.abs(p.fl.axis) - Math.PI) < 1e-9;
  assert.ok(trace.some((p) => p.blue && south(p) && p.x < 0 && p.x > -2 && p.z < 1),
    `outer-west: turned south onto the column face, no U-turn`);
  const leg = steadyBlue(trace)
    .filter((p) => south(p) && Math.abs(p.fl.line - -0.5) < 1e-9);
  assert.ok(leg.length > 30, `outer-west: glued south along the column (${leg.length} ticks)`);
  for (const p of leg.slice(-30)) {
    assert.ok(Math.abs(p.x - -0.5) < 0.15, `outer-west: glued 0.5 off the column (x=${p.x.toFixed(2)})`);
  }
  assert.ok(trace.some((p) => p.blue && south(p) &&
    Math.abs(p.fl.line - -0.5) < 1e-9 && p.z < -3),
    `outer-west: cruised down the column face`);
}
console.log("PASS outer-corner-west");

// --- roof outer corner: hug the outgoing angle. Stepped-pyramid roof
// (floor + 5x5 lower ring + 3x3 upper block): the mob rides the lower ring
// following the upper wall with a legal drop on the far side. The
// perpendicular take fires at the wall tip (not marched out to the line
// intersection): the ride rounds the corner hugging it, closes quickly,
// never swings out past its line toward the void. ---
{
  resetWorld("over");
  clearEntryClaims();
  setDimension("over");
  for (let x = -10; x <= 10; x++) for (let z = -10; z <= 10; z++) setBlock(x, 0, z, STONE);
  for (let x = -2; x <= 2; x++) for (let z = -2; z <= 2; z++) setBlock(x, 1, z, STONE);
  for (let x = -1; x <= 1; x++) for (let z = -1; z <= 1; z++) setBlock(x, 2, z, STONE);
  const mob = makeMob(-0.5, 2.5, Math.PI / 2, mulberry32(7));
  mob.pos.y = 2; mob.fallFrom = 2; // ride the lower ring (top y=2), not the floor
  const trace = run(mob, { x: 30, z: 2.5 }, 220);
  // First corner: east along the south face, then north up the east face.
  const flip = trace.findIndex((p) => p.lane != null && Math.abs(p.lane - Math.PI) < 1e-9);
  assert.ok(flip > 30 && flip < 160, `roof: rounded the corner (flip tick ${flip})`);
  for (let i = Math.max(0, flip - 30); i < flip; i++) {
    assert.ok(trace[i].blue, `roof: blue unbroken into the corner (tick ${i})`);
  }
  assert.ok(trace[flip].x >= 1.9 && trace[flip].x <= 2.25,
    `roof: turned AT the tip, hugging it (x=${trace[flip].x.toFixed(2)})`);
  // The anchored rounding approaches its point before swinging, so the
  // southbound cruise starts ~15 ticks later than the old arc+slide.
  const leg = trace.slice(flip, flip + 115);
  assert.ok(leg.length === 115, `roof: full leg traced (${leg.length} ticks)`);
  let over = 0, close = -1;
  for (let i = 0; i < leg.length; i++) {
    const p = leg[i];
    assert.ok(p.blue, `roof: blue unbroken out of the corner (x=${p.x.toFixed(2)},z=${p.z.toFixed(2)})`);
    assert.ok(p.lane != null && Math.abs(p.lane - Math.PI) < 1e-9,
      `roof: no U-turn mid-corner (lane=${p.lane})`);
    over = Math.max(over, p.x - 2.5);
    if (close < 0 && Math.abs(p.x - 2.5) < 0.06) close = i;
  }
  assert.ok(over <= 0.1, `roof: never swung past the line toward the void (over=${over.toFixed(2)})`);
  assert.ok(close >= 0 && close <= 25, `roof: closed quickly AT the corner (close tick ${close})`);
  for (const p of leg.slice(-30)) {
    assert.ok(Math.abs(p.x - 2.5) < 0.06, `roof: glued 0.5 off the face (x=${p.x.toFixed(2)})`);
  }
  assert.ok(leg.some((p) => p.z < 0), `roof: cruised the face (no stall, no U-turn)`);
}
console.log("PASS roof-outer-tight");

// --- tight-arc: fresh diagonal turns with a lateral gap close by walking
// the anchored approach. A northbound wall ride is frozen mid-turn
// facing away from its line (yaw +0.7 east of north, 0.4 gap east of
// the line — exactly what a diagonal engagement leaves), then released:
// pure blues never slide, so the approach bearing walks the gap off
// along the live yaw (zero lateral displacement on every tick), the
// swing lands back on axis north, and no outward push ever exceeds
// the frozen start. ---
{
  resetWorld("over");
  clearEntryClaims();
  setDimension("over");
  for (let x = -8; x <= 8; x++) for (let z = -8; z <= 8; z++) setBlock(x, 0, z, STONE);
  for (let z = -6; z <= 6; z++) { setBlock(-1, 1, z, STONE); setBlock(-1, 2, z, STONE); } // west wall, face x=0
  const mob = makeMob(0.5, -4.5, 0, mulberry32(11));
  let latched = false;
  for (let t = 0; t < 200 && !latched; t++) {
    tickFarmMob(mob, DT, () => ({ x: 0.5, z: 30 }), mob.rand);
    if (mob.lane) latched = true;
  }
  assert.ok(latched, "arc: latched the wall ride");
  mob.yaw = 0.7; // facing away from the line, as a diagonal take leaves it
  mob.pos.x += 0.4; // 0.4 lateral gap east of the line
  mob.turnHold = TURN_HOLD_TICKS;
  const trace = run(mob, { x: 0.5, z: 30 }, 90);
  assert.ok(trace.every((p) => p.blue), "arc: blue unbroken");
  // The whole recovery — anchored approach, swing back, cruise — walks
  // along the live yaw only: zero lateral displacement on every tick.
  let maxPerp = 0;
  for (let i = 1; i < trace.length; i++) {
    const dx = trace[i].x - trace[i - 1].x, dz = trace[i].z - trace[i - 1].z;
    maxPerp = Math.max(maxPerp, Math.abs(dx * -Math.cos(trace[i].yaw) + dz * Math.sin(trace[i].yaw)));
  }
  assert.ok(maxPerp < 1e-3, `arc: no lateral displacement anywhere (maxPerp=${maxPerp.toFixed(4)})`);
  assert.ok(Math.abs(trace[trace.length - 1].x - 0.5) <= 0.15,
    `arc: gap walked shut after the turn (gapEnd=${Math.abs(trace[trace.length - 1].x - 0.5).toFixed(2)})`);
  assert.ok(Math.max(...trace.map((p) => p.x)) <= 1.0,
    `arc: never pushed further out (maxX=${Math.max(...trace.map((p) => p.x)).toFixed(2)})`);
  assert.ok(yawDiff(trace[trace.length - 1].yaw, 0) < 0.15, "arc: aligned north");
}
console.log("PASS tight-arc");

// --- inner corner southbound: mirror of inner-nose-blocked — ride west,
// nose blocked by the column, turn south into the arm (no U-turn) ---
{
  flat(-10, 8, -6, 10);
  for (let x = -2; x <= 4; x++) wall(x, 2); // row, south face z=2
  for (let z = -2; z <= 2; z++) wall(-3, z); // blocking column: nose hits it
  const mob = makeMob(3.5, 1.0, -0.5, mulberry32(21));
  const trace = run(mob, { x: -30, z: 30 }, 1500);
  const blue = trace.filter((p) => p.blue);
  assert.ok(blue.length > 100, `inner-south: follow holds (${blue.length} blue ticks)`);
  const south = (p) => p.fl && Math.abs(Math.abs(p.fl.axis) - Math.PI) < 1e-9;
  const turned = trace.findIndex((p) => p.fl && south(p));
  assert.ok(turned >= 0, `inner-south: turned south into the arm, no U-turn`);
  const arm = steadyBlue(trace.slice(turned))
    .filter((p) => south(p) && Math.abs(p.fl.line - -1.5) < 1e-9);
  assert.ok(arm.length > 40, `inner-south: keeps following in the arm (${arm.length} ticks)`);
  for (const p of arm) {
    assert.ok(Math.abs(p.x - -1.5) < 0.15, `inner-south: glued in the arm (x=${p.x.toFixed(2)})`);
    assert.ok(yawDiff(p.yaw, Math.PI) < 0.06 || yawDiff(p.yaw, -Math.PI) < 0.06,
      `inner-south: cardinal yaw in the arm`);
  }
  assert.ok(trace.some((p) => p.blue && p.fl && Math.abs(p.fl.line - -1.5) < 1e-9 && p.z < -1),
    `inner-south: cruised the arm (reached z<-1 glued)`);
}
console.log("PASS inner-corner-south");

// --- freestanding tip: no perpendicular wall, the ride rounds the end
// face (carried line, still blue) and keeps following back along the
// wall — never phantom-marches straight past it, never releases ---
{
  flat(-10, 24, -4, 8);
  for (let x = -6; x <= 2; x++) wall(x, 2); // row ends at x=2, open field past
  const mob = makeMob(-5.5, 1.0, 0.5, mulberry32(7));
  const trace = run(mob, { x: -5.5, z: 30 }, 900);
  assert.ok(trace.some((p) => p.blue), `tip: follow engaged`);
  const hook = trace.findIndex((p) => p.blue && p.fl && p.fl.axis === 0 &&
    Math.abs(p.fl.line - 3.5) < 1e-9 && p.x > 2.5 && p.x < 5);
  assert.ok(hook >= 0, `tip: rounded the end face instead of marching past`);
  assert.ok(trace[trace.length - 1].blue, `tip: still glued at the end`);
  assert.ok(trace.slice(hook).some((p) => p.blue && p.x < 1.5),
    `tip: came back along the wall after the hook`);
  assert.ok(Math.max(...trace.map((p) => p.x)) < 9, `tip: no east runaway`);
}
console.log("PASS freestanding-tip");

// --- staircase: chained offset segments thread through without weaving ---
{
  flat(-8, 12, -4, 10);
  for (let x = -4; x <= 0; x++) wall(x, 2);
  wall(0, 3);
  for (let x = 0; x <= 4; x++) wall(x, 3);
  wall(4, 4);
  for (let x = 4; x <= 8; x++) wall(x, 4);
  const mob = makeMob(-3.5, 1.0, 0.5, mulberry32(17));
  const trace = run(mob, { x: 8, z: 30 }, 2200);
  const blue = steadyBlue(trace);
  assert.ok(blue.length > 60, `stairs: follow engages (${blue.length} steady blue ticks)`);
  for (const p of blue) {
    const card = [0, Math.PI / 2, Math.PI, -Math.PI / 2]
      .some((c) => yawDiff(p.yaw, c) < 0.06);
    assert.ok(card, `stairs: never diagonal (yaw=${p.yaw.toFixed(2)})`);
  }
  assert.ok(trace.some((p) => p.blue && p.fl && p.fl.axis === 0 && p.z > 1.6),
    `stairs: turned north up step 1 (forced corner)`);
}
console.log("PASS staircase");

// --- stub tip head-on: latch in front of a 1-wide stub end, ride to the
// tip, round it onto the flank (still blue, never straight through),
// and orbit back along the other face ---
{
  flat(-10, 12, -6, 12);
  for (let z = 2; z <= 6; z++) wall(0, z);
  const mob = makeMob(0.5, 1.0, 0.5, mulberry32(41));
  const trace = run(mob, { x: 5, z: 30 }, 900);
  assert.ok(trace.some((p) => p.blue), `stub: follow engaged`);
  const hook = trace.findIndex((p) => p.blue && p.fl && p.fl.axis === 0 &&
    Math.abs(p.fl.line - 1.5) < 1e-9 && p.x > 1 && p.x < 2.5 && p.z > 2);
  assert.ok(hook >= 0, `stub: hooked the east face instead of pushing through`);
  assert.ok(trace.slice(hook).some((p) => p.blue && p.x < 0 && p.z > 2),
    `stub: came back along the west face after the tip`);
  assert.ok(trace[trace.length - 1].blue, `stub: still glued at the end`);
}
console.log("PASS stub-tip");

// --- head-on into an inner corner: latch on the row, ride glued into the
// corner pocket, take the column arm (no grind, no drop, no U-turn) ---
{
  flat(-10, 12, -6, 12);
  for (let x = -4; x <= 0; x++) wall(x, 2);
  for (let z = 2; z <= 6; z++) wall(0, z);
  const mob = makeMob(-0.5, 1.0, 0.5, mulberry32(41));
  const trace = run(mob, { x: 5, z: 30 }, 900);
  assert.ok(trace.some((p) => p.blue), `corner-pocket: follow engaged`);
  assert.ok(trace.some((p) => p.blue && p.fl && p.fl.axis === 0 &&
    Math.abs(p.fl.line - 1.5) < 1e-9 && p.z > 2.5),
    `corner-pocket: turned up the column arm, still glued`);
  assert.ok(trace[trace.length - 1].blue, `corner-pocket: still glued at the end`);
}
console.log("PASS corner-pocket");

// --- setback gap: the wall ends, resumes one cell over — the ride meets
// the 1-cell gap head-on, so it turns INTO the hole (travel line across
// the ride), runs red through the gap (a tunneled cell belongs to the
// rail), and passes through instead of rounding the tip; blue breaks on
// the entry commit. The trace stops at the through-point: post-gap open
// wandering is out of scope ---
{
  flat(-12, 14, -8, 14);
  for (let x = -4; x <= 2; x++) wall(x, 2);
  for (let z = 2; z <= 6; z++) wall(4, z);
  const mob = makeMob(-3.5, 1.0, 0.5, mulberry32(41));
  const target = { x: -3.5, z: 30 };
  const trace = [];
  let t = 0;
  for (; t < 1500 && mob.pos.z < 2.5; t++) {
    tickFarmMob(mob, DT, () => target, mob.rand);
    trace.push({
      x: mob.pos.x, z: mob.pos.z, yaw: mob.yaw,
      blue: mob.wallFollow === true,
      entry: mob.roam?.entry === true,
      red: mob.oneWide === true,
    });
    assert.ok(!aabbIntersectsSolid(mob.pos.x, mob.pos.y, mob.pos.z, mob.hw, mob.h),
      `setback: body in wall @tick${t}`);
  }
  assert.ok(trace.some((p) => p.blue), `setback: follow engaged`);
  assert.ok(trace.some((p) => p.entry), `setback: turned into the gap`);
  assert.ok(trace.some((p) => p.red), `setback: red through the gap`);
  assert.ok(mob.pos.z >= 2.5 && mob.pos.x > 2,
    `setback: passed through the gap (x=${mob.pos.x.toFixed(1)},z=${mob.pos.z.toFixed(1)})`);
}
console.log("PASS setback-arm");

// --- no switch: a decoy wall past the tip never captures the ride —
// the mob U-turns at the decoy tip and paces its own wall (never the
// decoy face) instead of rounding onto the stranger. The decoy stops
// short of the wall row on purpose: a full-height column would wall the
// tip gap into a 2-wide mouth (entry attraction, not face capture) ---
{
  flat(-10, 24, -4, 8);
  for (let x = -6; x <= 2; x++) wall(x, 2); // followed row, tip x=2
  for (let z = 0; z <= 1; z++) wall(5, z); // decoy column, 2 cells past the tip
  const mob = makeMob(-5.5, 1.0, 0.5, mulberry32(7));
  const trace = run(mob, { x: -5.5, z: 30 }, 1500);
  assert.ok(trace.some((p) => p.blue), `noswitch: follow engaged`);
  assert.ok(trace.every((p) => p.blue), `noswitch: blue never breaks`);
  for (const p of trace) {
    // Own faces only (south face, own tip roundings) — the decoy west
    // face (line 4.5) is never latched.
    assert.ok(Math.abs(p.fl.line - 4.5) > 1e-9,
      `noswitch: never on the decoy face (line=${p.fl.line})`);
  }
  assert.ok(trace.some((p) => p.x > 2), `noswitch: reached the tip`);
  assert.ok(trace.some((p) => p.x < -4), `noswitch: paced back instead of leaving`);
  assert.ok(trace.every((p) => p.x < 5), `noswitch: never reached the decoy`);
}
console.log("PASS no-switch-decoy");

// --- doorway ride: a 1-cell hole in the followed wall diverts the ride —
// the mob turns into the hole (travel line across the ride) and passes
// through to the other side instead of crossing past it ---
{
  flat(-10, 24, -4, 8);
  for (let x = -6; x <= 6; x++) { if (x !== 0) wall(x, 2); } // hole at x=0
  const mob = makeMob(-5.5, 1.0, 0.5, mulberry32(7));
  const target = { x: -5.5, z: 30 };
  const trace = [];
  let t = 0;
  for (; t < 1500 && mob.pos.z < 3; t++) {
    tickFarmMob(mob, DT, () => target, mob.rand);
    trace.push({
      x: mob.pos.x, z: mob.pos.z, yaw: mob.yaw,
      lane: mob.lane ? mob.lane.axis : null,
      fl: mob.followLine ? { ...mob.followLine } : null,
      blue: mob.wallFollow === true,
      entry: mob.roam?.entry === true,
    });
    assert.ok(!aabbIntersectsSolid(mob.pos.x, mob.pos.y, mob.pos.z, mob.hw, mob.h),
      `doorride: body in wall @tick${t}`);
  }
  assert.ok(trace.some((p) => p.blue), `doorride: follow engaged`);
  assert.ok(trace.some((p) => p.entry), `doorride: turned into the hole`);
  assert.ok(mob.pos.z >= 3, `doorride: passed through the hole (z=${mob.pos.z.toFixed(1)})`);
}
console.log("PASS doorway-ride");

// --- mined wall: the followed wall vanishes mid-ride (mined, or a TNT
// wall block blasted away) — abandon to free roam instead of U-turning on
// the ghost line (which shakes and crawls) ---
{
  flat(-10, 24, -4, 8);
  for (let x = -4; x <= 6; x++) wall(x, 2);
  const mob = makeMob(-3.5, 1.0, 0.5, mulberry32(53));
  const target = { x: -3.5, z: 30 };
  for (let t = 0; t < 300 && mob.pos.x < 0; t++) {
    tickFarmMob(mob, DT, () => target, mob.rand);
    assert.ok(!aabbIntersectsSolid(mob.pos.x, mob.pos.y, mob.pos.z, mob.hw, mob.h),
      `mined: clean before mining @${t}`);
  }
  assert.ok(mob.wallFollow, `mined: glued before mining`);
  for (let x = -4; x <= 6; x++) { setBlock(x, 1, 2, AIR); setBlock(x, 2, 2, AIR); }
  let blueAfter = 0, path = 0, px = mob.pos.x, pz = mob.pos.z;
  for (let t = 0; t < 400; t++) {
    tickFarmMob(mob, DT, () => target, mob.rand);
    assert.ok(!aabbIntersectsSolid(mob.pos.x, mob.pos.y, mob.pos.z, mob.hw, mob.h),
      `mined: clean after mining @${t}`);
    if (mob.wallFollow) blueAfter++;
    path += Math.hypot(mob.pos.x - px, mob.pos.z - pz);
    px = mob.pos.x; pz = mob.pos.z;
  }
  assert.ok(blueAfter <= 5, `mined: ride abandoned promptly (blue ${blueAfter}/400)`);
  assert.ok(!mob.wallFollow && mob.lane == null && mob.followLine == null,
    `mined: fully released to roam`);
  assert.ok(mob.roam?.mode === "commit", `mined: roam owns the mob after`);
  assert.ok(path > 4, `mined: walks on freely instead of crawling (${path.toFixed(1)} m)`);
}
console.log("PASS mined-wall");

// --- pocket pace: a U-shaped dead end never releases the ride — the mob
// enters through the mouth, touches the back wall (blue from the frontal
// contact on), U-turns at the arms, and paces the U (blue unbroken,
// contained) instead of leaving for open roam ---
{
  flat(-6, 6, -4, 10);
  for (let x = -2; x <= 2; x++) wall(x, 4);
  for (let z = 0; z <= 4; z++) { wall(-2, z); wall(2, z); }
  const mob = makeMob(0.5, 0.5, 0, mulberry32(23));
  const trace = run(mob, { x: 0.5, z: 30 }, 1500);
  const enteredAt = trace.findIndex((p) => p.z > 1.2);
  assert.ok(enteredAt >= 0, `pocket: entered the mouth`);
  const firstBlue = trace.findIndex((p) => p.blue);
  assert.ok(firstBlue >= 0, `pocket: ride latched on the back wall`);
  assert.ok(trace.slice(firstBlue).every((p) => p.blue), `pocket: blue never breaks after latch`);
  let flips = 0;
  for (let i = firstBlue + 1; i < trace.length; i++) {
    if (trace[i].lane !== trace[i - 1].lane) flips++;
  }
  assert.ok(flips >= 4, `pocket: paces the U instead of leaving (${flips} lane turns)`);
  assert.ok(trace.slice(firstBlue).every((p) => Math.abs(p.x) < 4 && p.z < 7 && p.z > -4),
    `pocket: contained near the walls`);
}
console.log("PASS pocket-pace");

// --- entry gate: oblique frontal contact admits or refuses on one draw
// (stub rand), refusals hold the next latch off; admits sample the
// roam-clock budget ---
{
  flat(-8, 8, -4, 8);
  for (let x = -4; x <= 4; x++) wall(x, 2);
  const refused = makeMob(-3.5, 1.0, 0.5, mulberry32(7));
  refused.pinWallRide = false;
  assert.ok(latchTouchWall(refused, DT, 0, null, () => 0.9) === null, `gate: stub 0.9 refuses`);
  assert.ok(refused.followLine == null, `gate: no line on refusal`);
  assert.ok(refused.followCool > 0, `gate: refusal holds the next latch off`);
  const admitted = makeMob(-3.5, 1.0, 0.5, mulberry32(7));
  admitted.pinWallRide = false;
  const axis = latchTouchWall(admitted, DT, 0, null, () => 0.1);
  assert.ok(axis === Math.PI / 2, `gate: stub 0.1 admits, oblique keeps its sense`);
  assert.ok(admitted.followLine.touch === true, `gate: touch ride on admit`);
  assert.ok(admitted.followLine.wallSpan >= SPAN_MIN &&
    admitted.followLine.wallSpan <= SPAN_MAX,
    `gate: budget samples the roam clock (${admitted.followLine.wallSpan})`);
  assert.ok(admitted.followLine.t === 0, `gate: ride clock starts at zero`);
}
console.log("PASS entry-gate-unit");

// --- entry rate: first-contact oblique latches land near half over seeds ---
{
  let firstTry = 0;
  for (let seed = 1; seed <= 40; seed++) {
    flat(-8, 8, -4, 8);
    for (let x = -4; x <= 4; x++) wall(x, 2);
    const mob = makeMob(-3.5, 1.0, 0.5, mulberry32(seed));
    mob.pinWallRide = false;
    tickFarmMob(mob, DT, () => ({ x: -3.5, z: 30 }), mob.rand);
    if (mob.followLine) firstTry++;
  }
  assert.ok(firstTry >= 12 && firstTry <= 28, `gate: first-contact admits near half (${firstTry}/40)`);
}
console.log("PASS entry-gate-rate");

// --- flank gate: a parallel graze admits or refuses the same way ---
{
  flat(-10, 10, -4, 8);
  for (let x = -6; x <= 6; x++) wall(x, 2);
  const refused = makeMob(-5.5, 1.6, Math.PI / 2, mulberry32(31));
  refused.pinWallRide = false;
  assert.ok(latchFlankTouch(refused, DT, Math.PI / 2, () => 0.9) === null, `flank-gate: stub 0.9 refuses`);
  assert.ok(refused.followLine == null && refused.followCool > 0, `flank-gate: refusal holds latch off`);
  const admitted = makeMob(-5.5, 1.6, Math.PI / 2, mulberry32(31));
  admitted.pinWallRide = false;
  assert.ok(latchFlankTouch(admitted, DT, Math.PI / 2, () => 0.1) === Math.PI / 2, `flank-gate: stub 0.1 admits`);
  assert.ok(admitted.followLine.touch === true, `flank-gate: touch ride on admit`);
}
console.log("PASS flank-gate");

// --- corner rounding unpinned: same wall and seed as the pinned
// outer-corner rig, but the ride may expire — the mob rounds the tip
// onto the column (still blue), rides it, then quits on its budget ---
{
  flat(-8, 10, -4, 10);
  for (let x = -4; x <= 2; x++) wall(x, 2); // row ends at x=2
  for (let z = 2; z <= 6; z++) wall(2, z); // column rising north from the tip
  const mob = makeMob(-3.5, 1.0, 0.5, mulberry32(7));
  mob.pinWallRide = false;
  const target = { x: -3.5, z: 30 };
  let latchTick = -1, span = 0, quitTick = -1;
  let rounded = false, northLeg = 0;
  for (let t = 0; t < 1200; t++) {
    tickFarmMob(mob, DT, () => target, mob.rand);
    assert.ok(!aabbIntersectsSolid(mob.pos.x, mob.pos.y, mob.pos.z, mob.hw, mob.h),
      `corner-unpinned: body in wall @tick${t}`);
    if (latchTick < 0 && mob.followLine) { latchTick = t; span = mob.followLine.wallSpan; }
    if (latchTick >= 0 && mob.wallFollow && mob.followLine &&
        mob.followLine.axis === 0 && Math.abs(mob.followLine.line - 3.5) < 1e-9 && mob.pos.z > 2) {
      rounded = true;
      if (Math.abs(mob.pos.x - 3.5) < 0.15) northLeg++;
    }
    if (latchTick >= 0 && quitTick < 0 && !mob.lane && mob.roam?.mode === "commit") quitTick = t;
    if (quitTick >= 0 && t > quitTick + 30) break;
  }
  assert.ok(latchTick >= 0 && latchTick < 120, `corner-unpinned: latched (tick ${latchTick})`);
  assert.ok(rounded, `corner-unpinned: rounded the tip onto the column face`);
  assert.ok(northLeg > 30, `corner-unpinned: glued north along the column (${northLeg} ticks)`);
  assert.ok(quitTick > latchTick, `corner-unpinned: budget ended the ride (latch ${latchTick}, quit ${quitTick})`);
  assert.ok(quitTick - latchTick === Math.ceil(span * 60),
    `corner-unpinned: quit delay matches the span (${quitTick - latchTick} ticks for ${span.toFixed(2)} s)`);
  assert.ok(mob.followCool > 0, `corner-unpinned: quit holds the next latch off`);
}
console.log("PASS corner-rounding-unpinned");

// --- outer turn, no lottery: seed 17 (which used to exit straight one
// time in five) now rounds the tip onto the column like the pinned rig —
// rides only ever leave on the roam-clock budget, never mid-corner ---
{
  flat(-8, 10, -4, 10);
  for (let x = -4; x <= 2; x++) wall(x, 2); // row ends at x=2
  for (let z = 2; z <= 6; z++) wall(2, z); // column
  const mob = makeMob(-3.5, 1.0, 0.5, mulberry32(17));
  mob.pinWallRide = false;
  const target = { x: -3.5, z: 30 };
  let latchTick = -1, quitTick = -1, rounded = false, northLeg = 0;
  for (let t = 0; t < 1200; t++) {
    tickFarmMob(mob, DT, () => target, mob.rand);
    assert.ok(!aabbIntersectsSolid(mob.pos.x, mob.pos.y, mob.pos.z, mob.hw, mob.h),
      `noround-lottery: body in wall @tick${t}`);
    if (latchTick < 0 && mob.followLine) latchTick = t;
    if (latchTick >= 0 && mob.wallFollow && mob.followLine &&
        Math.abs(mob.followLine.axis) < 1e-9) {
      rounded = true;
      if (Math.abs(mob.pos.x - 3.5) < 0.15) northLeg++;
    }
    if (latchTick >= 0 && quitTick < 0 && !mob.lane && mob.roam?.mode === "commit") quitTick = t;
    if (quitTick >= 0 && t > quitTick + 30) break;
  }
  assert.ok(latchTick >= 0 && latchTick < 120, `noround-lottery: latched (tick ${latchTick})`);
  assert.ok(rounded, `noround-lottery: rounded the tip onto the column face`);
  assert.ok(northLeg > 30, `noround-lottery: glued north along the column (${northLeg} ticks)`);
  assert.ok(quitTick > latchTick, `noround-lottery: budget ended the ride (latch ${latchTick}, quit ${quitTick})`);
  assert.ok(mob.followCool > 0, `noround-lottery: quit holds the next latch off`);
  // Same seed pinned: identical rounding, still glued at the end.
  flat(-8, 10, -4, 10);
  for (let x = -4; x <= 2; x++) wall(x, 2);
  for (let z = 2; z <= 6; z++) wall(2, z);
  const pinned = makeMob(-3.5, 1.0, 0.5, mulberry32(17));
  let pinnedRound = false;
  for (let t = 0; t < 1200 && !pinnedRound; t++) {
    tickFarmMob(pinned, DT, () => target, pinned.rand);
    if (pinned.wallFollow && pinned.followLine && Math.abs(pinned.followLine.axis) < 1e-9) pinnedRound = true;
  }
  assert.ok(pinnedRound, `noround-lottery: pinned seed 17 rounds`);
}
console.log("PASS outer-turn-no-lottery");

// --- long straight wall unpinned: the ride parades to the tip, U-turns
// in place and paces back (legacy geometry), until the budget quits it ---
{
  flat(-10, 24, -4, 8);
  for (let x = -6; x <= 6; x++) wall(x, 2);
  const mob = makeMob(-5.5, 1.0, 0.5, mulberry32(7));
  mob.pinWallRide = false;
  const target = { x: -5.5, z: 30 };
  let latchTick = -1, quitTick = -1, span = 0;
  let flipped = false, maxX = -1e9, blueUntilQuit = true;
  for (let t = 0; t < 900; t++) {
    tickFarmMob(mob, DT, () => target, mob.rand);
    assert.ok(!aabbIntersectsSolid(mob.pos.x, mob.pos.y, mob.pos.z, mob.hw, mob.h),
      `tip-pace: body in wall @tick${t}`);
    if (latchTick < 0 && mob.followLine) { latchTick = t; span = mob.followLine.wallSpan; }
    if (latchTick >= 0 && quitTick < 0) {
      if (!mob.lane && mob.roam?.mode === "commit") quitTick = t;
      else {
        if (!mob.wallFollow) blueUntilQuit = false;
        if (mob.lane && mob.lane.axis === -Math.PI / 2) flipped = true;
        maxX = Math.max(maxX, mob.pos.x);
      }
    }
    if (latchTick >= 0 && t === latchTick + 100) {
      assert.ok(mob.wallFollow, `tip-pace: no quit before any exit (still blue @+100 ticks)`);
    }
    if (quitTick >= 0 && t > quitTick + 30) break;
  }
  assert.ok(latchTick >= 0 && latchTick < 120, `tip-pace: latched (tick ${latchTick})`);
  assert.ok(maxX > 6.2, `tip-pace: reached the tip (maxX=${maxX.toFixed(1)})`);
  assert.ok(flipped, `tip-pace: U-turned at the tip instead of leaving`);
  assert.ok(blueUntilQuit, `tip-pace: blue unbroken until the budget`);
  assert.ok(quitTick > latchTick, `tip-pace: budget ended the ride (latch ${latchTick}, quit ${quitTick})`);
  assert.ok(quitTick - latchTick === Math.ceil(span * 60),
    `tip-pace: quit delay matches the span (${quitTick - latchTick} ticks for ${span.toFixed(2)} s)`);
  assert.ok(mob.followCool > 0, `tip-pace: quit holds the next latch off`);
}
console.log("PASS tip-pace-unpinned");

// --- budget exit: an expired ride leaves 45 degrees away from the wall
// (hand-set short span on a straight ride, so the budget fires) ---
{
  flat(-10, 24, -4, 8);
  for (let x = -6; x <= 6; x++) wall(x, 2);
  const mob = makeMob(-5.5, 1.0, 0.5, mulberry32(1));
  mob.pinWallRide = false;
  const target = { x: -5.5, z: 30 };
  let latchTick = -1, quitTick = -1, quitYaw = 0, axis = 0;
  for (let t = 0; t < 400 && quitTick < 0; t++) {
    tickFarmMob(mob, DT, () => target, mob.rand);
    assert.ok(!aabbIntersectsSolid(mob.pos.x, mob.pos.y, mob.pos.z, mob.hw, mob.h),
      `budget: body in wall @tick${t}`);
    if (latchTick < 0 && mob.followLine) {
      latchTick = t; axis = mob.lane.axis;
      mob.followLine.wallSpan = 0.2; // fire the budget on the straight, now
    }
    if (latchTick >= 0 && !mob.lane && mob.roam?.mode === "commit") {
      quitTick = t; quitYaw = mob.roam.heading;
    }
  }
  assert.ok(latchTick >= 0, `budget: latched`);
  assert.ok(quitTick > latchTick, `budget: quit after expiry`);
  assert.ok(quitTick - latchTick < 120, `budget: quit follows the span promptly (${quitTick - latchTick} ticks)`);
  assert.ok(yawDiff(quitYaw, axis + Math.PI / 4) < 0.05,
    `budget: quits 45 degrees away from the wall (qyaw=${quitYaw.toFixed(2)})`);
  assert.ok(mob.followCool > 0, `budget: quit holds the next latch off`);
}
console.log("PASS ride-budget-quit");

// --- pocket visit: an unpinned ride paces the U briefly, then leaves
// (no eternal pacing) and ends outside roaming ---
{
  flat(-6, 6, -4, 10);
  for (let x = -2; x <= 2; x++) wall(x, 4);
  for (let z = 0; z <= 4; z++) { wall(-2, z); wall(2, z); }
  const mob = makeMob(0.5, 0.5, 0, mulberry32(23));
  mob.pinWallRide = false;
  let latchTick = -1, quitTick = -1;
  for (let t = 0; t < 2500; t++) {
    tickFarmMob(mob, DT, () => ({ x: 0.5, z: 30 }), mob.rand);
    assert.ok(!aabbIntersectsSolid(mob.pos.x, mob.pos.y, mob.pos.z, mob.hw, mob.h),
      `pocket-visit: body in wall @tick${t}`);
    if (latchTick < 0 && mob.followLine) latchTick = t;
    if (latchTick >= 0 && quitTick < 0 && !mob.lane) quitTick = t;
    if (quitTick >= 0 && t > quitTick + 30) break;
  }
  assert.ok(latchTick >= 0, `pocket-visit: ride latched on the back wall`);
  assert.ok(quitTick > latchTick, `pocket-visit: ride left (latch ${latchTick}, quit ${quitTick})`);
  // Outside the pocket: past the side walls (|x|>4 with margin), out
  // the north mouth (z<0), or south of the back wall's far face (the
  // z=4 wall cell spans 4..5, so exterior ground starts at z=5 — a
  // long nose quits the ride and rounds that face sooner than z>7).
  assert.ok(Math.abs(mob.pos.x) > 4 || mob.pos.z < 0 || mob.pos.z > 5,
    `pocket-visit: outside roaming ((${mob.pos.x.toFixed(1)},${mob.pos.z.toFixed(1)}))`);
  assert.ok(mob.roam?.mode === "commit", `pocket-visit: roam owns the mob after`);
}
console.log("PASS pocket-visit");

// --- keep riding when boxed: both quit headings (45° away, perpendicular)
// blocked extends the short retry clock instead of quitting (hand-set
// expired ride over a stub wall whose cell is the only walled flank
// ahead-cell gap) ---
{
  flat(-4, 4, -4, 4);
  for (let x = -2; x <= 2; x++) wall(x, 2); // followed row, south face z=2
  wall(0, 0); // single stub cell south of the ride line
  const mob = makeMob(0.2, 1.5, Math.PI / 2, mulberry32(3));
  mob.pinWallRide = false;
  mob.lane = { axis: Math.PI / 2, entry: -Math.PI / 2, lockX: 0, lockZ: 1 };
  mob.followLine = {
    axis: Math.PI / 2, line: 1.5, side: -1, rel: 1,
    virtual: true, touch: true, fresh: 0, face: 2, t: 999, wallSpan: 1,
  };
  mob.yawTarget = Math.PI / 2;
  assert.ok(wallQuitHeading(mob, true, false) === null, `boxed: no quit heading with the stub near`);
  // Same ride without the stub quits 45° away.
  const open = makeMob(0.2, 1.5, Math.PI / 2, mulberry32(3));
  open.pinWallRide = false;
  open.lane = { axis: Math.PI / 2, entry: -Math.PI / 2, lockX: 0, lockZ: 1 };
  open.followLine = {
    axis: Math.PI / 2, line: 1.5, side: -1, rel: 1,
    virtual: true, touch: true, fresh: 0, face: 2, t: 0, wallSpan: 99,
  };
  setBlock(0, 1, 0, AIR); setBlock(0, 2, 0, AIR);
  assert.ok(Math.abs(wallQuitHeading(open, true, false) - (Math.PI / 2 + Math.PI / 4)) < 1e-9,
    `boxed: open ground quits 45° away`);
  setBlock(0, 1, 0, STONE); setBlock(0, 2, 0, STONE);
  tickFarmMob(mob, DT, () => ({ x: 30, z: 1.5 }), mob.rand);
  // Core rule: the cell is tunneled (row + stub), so the touch line drops
  // and the rail takes over — red, never blue past the stub.
  assert.ok(mob.oneWide && mob.lane != null, `boxed: handed over to the rail (red)`);
  assert.ok(!mob.wallFollow, `boxed: touch line dropped in the tunnel`);
  for (let t = 0; t < 120; t++) {
    tickFarmMob(mob, DT, () => ({ x: 30, z: 1.5 }), mob.rand);
    assert.ok(!aabbIntersectsSolid(mob.pos.x, mob.pos.y, mob.pos.z, mob.hw, mob.h),
      `boxed: clean @${t}`);
    assert.ok(!(mob.pos.x >= 0 && mob.pos.x < 1 && mob.pos.z >= 0 && mob.pos.z < 1),
      `boxed: never into the stub cell @${t} (${mob.pos.x.toFixed(2)},${mob.pos.z.toFixed(2)})`);
  }
  assert.ok(mob.pos.x > 1.0, `boxed: railed past the stub (x=${mob.pos.x.toFixed(1)})`);
}
console.log("PASS keep-riding-boxed");

// --- budget picks the roomiest of 45° and 90° away (never straight):
// a stub clipping the diagonal leaves the perpendicular, open field
// ties to the 45° (first max wins) ---
{
  const rig = (stub) => {
    flat(-4, 4, -4, 4);
    for (let x = -2; x <= 2; x++) wall(x, 2); // followed row, south face z=2
    if (stub) wall(...stub);
    const mob = makeMob(0.2, 1.5, Math.PI / 2, mulberry32(3));
    mob.pinWallRide = false;
    mob.lane = { axis: Math.PI / 2, entry: -Math.PI / 2, lockX: 0, lockZ: 1 };
    mob.followLine = {
      axis: Math.PI / 2, line: 1.5, side: -1, rel: 1,
      virtual: true, touch: true, fresh: 0, face: 2, t: 0, wallSpan: 99,
    };
    return wallQuitHeading(mob, true, false);
  };
  assert.ok(Math.abs(rig([1, 0]) - Math.PI) < 1e-9, `roomiest: stubbed diagonal quits perpendicular`);
  assert.ok(Math.abs(rig(null) - (Math.PI / 2 + Math.PI / 4)) < 1e-9, `roomiest: open field quits 45°`);
}
console.log("PASS budget-roomiest");

// --- crenellated row: 1-bloc teeth jutting toward the ride every other
// cell — the ride weaves around every tooth without a single drop, still
// glued, never diagonal, never leaving for open field ---
{
  flat(-12, 16, -8, 14);
  for (let x = -6; x <= 8; x++) { wall(x, 2); if ((x & 1) === 0) wall(x, 1); }
  const mob = makeMob(-5.5, 0.5, 0.5, mulberry32(7));
  const trace = run(mob, { x: -5.5, z: 30 }, 2400);
  assert.ok(trace.every((p) => p.blue), `crenel: blue never breaks on 1-bloc teeth`);
  assert.ok(Math.max(...trace.map((p) => p.x)) > 9, `crenel: weaved all the way to the east tip`);
  const steady = steadyBlue(trace);
  assert.ok(steady.length > 200, `crenel: glued ride holds (${steady.length} steady blue ticks)`);
  for (const p of steady) {
    const card = [0, Math.PI / 2, Math.PI, -Math.PI / 2]
      .some((c) => yawDiff(p.yaw, c) < 0.06);
    assert.ok(card, `crenel: never diagonal (yaw=${p.yaw.toFixed(2)})`);
  }
  assert.ok(trace.every((p) => p.x > -8 && p.x < 11 && p.z > -1 && p.z < 5),
    `crenel: contained along the row, no runaway`);
}
console.log("PASS zigzag-crenel");

// --- diagonal 1-step staircase: corner-touching cells parade end to end,
// no drop, no diagonal cruise, no phantom march ---
{
  flat(-12, 16, -8, 16);
  for (let i = 0; i < 10; i++) wall(-6 + i, 2 + i);
  const mob = makeMob(-5.5, 1.0, 0.5, mulberry32(7));
  const trace = run(mob, { x: -5.5, z: 30 }, 2000);
  assert.ok(trace.every((p) => p.blue), `diagsteps: blue never breaks on corner-touching steps`);
  assert.ok(trace.some((p) => p.blue && p.x > -2 && p.z > 6),
    `diagsteps: climbed the staircase (end=(${mob.pos.x.toFixed(1)},${mob.pos.z.toFixed(1)}))`);
  for (const p of steadyBlue(trace)) {
    const card = [0, Math.PI / 2, Math.PI, -Math.PI / 2]
      .some((c) => yawDiff(p.yaw, c) < 0.06);
    assert.ok(card, `diagsteps: never diagonal (yaw=${p.yaw.toFixed(2)})`);
  }
}
console.log("PASS zigzag-diagsteps");

// --- sealed room: no door, the ride paces the interior perimeter forever —
// blue unbroken after the latch, contained, turning the corners instead of
// dropping mid-wall ---
{
  flat(-10, 10, -8, 10);
  for (let x = -3; x <= 3; x++) { wall(x, 0); wall(x, 4); }
  for (let z = 0; z <= 4; z++) { wall(-3, z); wall(3, z); }
  const mob = makeMob(0.5, 2.5, 0.3, mulberry32(5));
  const trace = run(mob, { x: 0.5, z: 30 }, 2000);
  const firstBlue = trace.findIndex((p) => p.blue);
  assert.ok(firstBlue >= 0 && firstBlue < 300, `sealed: ride latched (first ${firstBlue})`);
  assert.ok(trace.slice(firstBlue).every((p) => p.blue), `sealed: blue never breaks after latch`);
  let flips = 0;
  for (let i = firstBlue + 1; i < trace.length; i++) {
    if (trace[i].lane !== trace[i - 1].lane) flips++;
  }
  assert.ok(flips >= 4, `sealed: paces the room instead of leaving (${flips} lane turns)`);
  assert.ok(trace.slice(firstBlue).every((p) => Math.abs(p.x) < 4 && p.z > -1 && p.z < 5),
    `sealed: contained inside the room`);
}
console.log("PASS sealed-room");

// --- same seed, identical ride ---
{
  const ride = (seed) => {
    flat(-8, 8, -4, 8);
    for (let x = -4; x <= 4; x++) wall(x, 2);
    const mob = makeMob(-3.5, 1.0, 0, mulberry32(seed));
    return run(mob, { x: -3.5, z: 30 }, 400).map((p) => [p.x, p.z, p.yaw, p.blue ? 1 : 0]);
  };
  const a = ride(99), b = ride(99);
  assert.deepEqual(a, b, `determinism: same seed, same ride`);
}
console.log("PASS determinism");

// --- roof-tip-early-take: stepped-pyramid roof corner (live-session
// faithful: decorative 1-high parapet ring, 1-step drop right, outer L
// corner). The wall-follow take must fire with the body straddling the tip
// (over <= ~0.7) instead of parading a full block past it: the straight
// keep shadows the perpendicular take until the wall ends beside the mob,
// so the take is adopted early via the tip cell as soon as the wall ends
// within lookahead. Both below-box variants (solid foundation ring vs
// void) behave identically — the take fires off probed voxels only. ---
function buildRoofTip(below) {
  resetWorld("over");
  clearEntryClaims();
  setDimension("over");
  for (let x = 59; x <= 65; x++) for (let z = 29; z <= 35; z++) {
    const edge = x === 59 || x === 65 || z === 29 || z === 35;
    if (!edge) continue;
    const corner = (x === 59 || x === 65) && (z === 29 || z === 35);
    setBlock(x, 37, z, corner ? LOG : STONE);
    if (below === "ring") setBlock(x, 36, z, STONE);
  }
  for (let x = 59; x <= 65; x++) for (let z = 29; z <= 35; z++) {
    const edge = x === 59 || x === 65 || z === 29 || z === 35;
    setBlock(x, 38, z, edge ? PORTAL : OBSIDIAN);
  }
  for (let x = 60; x <= 64; x++) for (let z = 30; z <= 34; z++) {
    const edge = x === 60 || x === 64 || z === 30 || z === 34;
    const anomaly = x === 62 && z === 33;
    setBlock(x, 39, z, edge || anomaly ? PORTAL : OBSIDIAN);
  }
  for (const [x, z] of [[61, 31], [62, 31], [63, 31], [61, 32], [63, 32], [61, 33], [62, 33], [63, 33]])
    setBlock(x, 40, z, PORTAL);
  setBlock(62, 40, 32, OBSIDIAN);
  setBlock(62, 41, 32, PORTAL);
}
function makeRoofCow(x, y, z, yaw, rand) {
  const spec = LIVESTOCK_SPECS["cow"];
  const shape = specCircles(spec);
  return {
    type: "cow", dim: "over", pos: { x, y, z }, vel: { y: 0 },
    hw: shape.hw, h: shape.h, nose: shape.nose, tail: shape.tail,
    maxDrop: spec.drop ?? 1, alive: true, root: null,
    yaw, yawTarget: yaw, target: { x: x - 30, z }, wanderT: NO_EXPIRY,
    legPhase: 0, speed: FARM_WALK, rand,
    stuckT: 0, lastX: x, lastZ: z, fallFrom: y, lane: null, servoStall: 0,
    blendFrom: null, blendT: 0, roam: null, followLine: null, followCool: 0,
    turnHold: 0,
    entryScanT: 0, jrng: null, wallFollow: false, oneWide: false, tunnelPass: false, inPassage: false, passage: null,
    entryCoolT: 0, entryCoolKey: null,
    pinWallRide: true,
  };
}
for (const below of ["ring", "void"]) {
  buildRoofTip(below);
  const mob = makeRoofCow(62.5, 40, 34.5, 5.13, mulberry32(7));
  const flips = [];
  let lastLane = "null";
  let maxHold = 0;
  // One full lap: on the second one the counted edges break the ride.
  for (let t = 0; t < 510; t++) {
    tickFarmMob(mob, DT, () => mob.target, mob.rand);
    assert.ok(!aabbIntersectsSolid(mob.pos.x, mob.pos.y, mob.pos.z, mob.hw, mob.h),
      `roof-tip [${below}]: body in solid @tick${t} (${mob.pos.x.toFixed(2)},${mob.pos.y.toFixed(2)},${mob.pos.z.toFixed(2)})`);
    const lane = mob.lane ? mob.lane.axis.toFixed(3) : "null";
    if (mob.turnHold > maxHold) maxHold = mob.turnHold;
    if (t > 0 && lane !== lastLane) {
      if (lastLane !== "null") flips.push({ from: lastLane, to: lane, x: mob.pos.x, z: mob.pos.z });
      lastLane = lane;
    }
    if (t === 0) lastLane = lane;
    assert.ok(mob.lane != null && mob.followLine != null && mob.wallFollow === true,
      `roof-tip [${below}]: blue ride holds @tick${t} (lane=${lane})`);
  }
  assert.ok(flips.length >= 4, `roof-tip [${below}]: rounded all four corners (${flips.length} flips)`);
  for (const f of flips) {
    assert.ok(Math.abs(yawDiff(+f.to, +f.from) - Math.PI / 2) < 0.05,
      `roof-tip [${below}]: every flip is a 90° take, never a U-turn (${f.from}>${f.to})`);
  }
  const west = flips.find((f) => Math.abs(yawDiff(+f.to, -Math.PI)) < 0.01);
  assert.ok(west && west.x > 60.3 && west.x <= 61.0,
    `roof-tip [${below}]: west take straddles the tip (x=${west ? west.x.toFixed(2) : "none"})`);
  const north = flips.find((f) => Math.abs(yawDiff(+f.to, Math.PI / 2)) < 0.01);
  assert.ok(north && north.z > 30.3 && north.z <= 31.0,
    `roof-tip [${below}]: north take straddles the tip (z=${north ? north.z.toFixed(2) : "none"})`);
  const east = flips.find((f) => Math.abs(yawDiff(+f.to, 0)) < 0.01);
  assert.ok(east && east.x >= 64.0 && east.x < 64.7,
    `roof-tip [${below}]: east take before the platform edge (x=${east ? east.x.toFixed(2) : "none"})`);
  const south = flips.find((f) => Math.abs(yawDiff(+f.to, -Math.PI / 2)) < 0.01 && f.x > 62);
  assert.ok(south && south.z >= 34.0 && south.z < 34.7,
    `roof-tip [${below}]: south take before the moat lip (z=${south ? south.z.toFixed(2) : "none"})`);
  assert.ok(maxHold > 0, `roof-tip [${below}]: takes hold the new lane (turnHold fired)`);
}
console.log("PASS roof-tip-early-take");

console.log("wall.test.mjs: ALL PASS");

} // KINDS
