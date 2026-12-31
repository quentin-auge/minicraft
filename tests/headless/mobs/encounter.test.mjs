// Encounters (src/mobs/encounter.js, onewide.js), real farm tick. Inside a
// narrow way — flat, every staircase, planned or free, standing or mid-hop,
// every pair of kinds — two mobs get past one another; from outside, nobody
// walks into one that is coming out: a free mob goes elsewhere, a planned one
// waits beside. Close to its way in, a mob turns back. Nobody ever freezes,
// against a mob or on an edge. CROSSING_PART=<way|anywhere|files|doors|edges|
// wide|wide-walled> runs one part alone (they are independent).
import assert from "node:assert/strict";
import { STONE } from "../../../src/core/blocks.js";
import { setDimension, resetWorld, setBlock } from "../../../src/core/store.js";
import { assignNav } from "../../../src/mobs/nav.js";
import { createTarget } from "../../../src/mobs/targets.js";
import { aabbIntersectsSolid, hasSupport } from "../../../src/mobs/step.js";
import { KINDS } from "./kinds.mjs";
import { makeFarmMob, farmTick } from "./audit/harness.mjs";

const DT = 1 / 60, Y0 = 20;
const part = (name) => !process.env.CROSSING_PART || process.env.CROSSING_PART === name;
const straight = (n, dx, dz) => Array.from({ length: n }, (_, i) => [i * dx, i * dz]);
// A way = the cells of the treads in order; `rise` levels per tread; `width`
// adds rows beside a straight one; `wall` closes the given sides.
const WAYS = {
  flat: { cells: straight(8, 1, 0), rise: 0 },
  "flat-diagonal": { cells: straight(8, 1, 1), rise: 0 },
  "flat-2wide": { cells: straight(8, 1, 0), rise: 0, width: 2, navOnly: true },
  stairs: { cells: straight(8, 1, 0), rise: 1 },
  "stairs-walled": { cells: straight(8, 1, 0), rise: 1, wall: [-1, 1] },
  "stairs-diagonal": { cells: straight(8, 1, 1), rise: 1 },
  "stairs-diagonal-walled": { cells: straight(8, 1, 1), rise: 1, wall: [1] },
  "stairs-turning": { cells: [[0, 0], [1, 0], [2, 0], [3, 0], [3, 1], [3, 2], [3, 3], [4, 3], [5, 3]], rise: 1 },
  "stairs-spiral": { cells: [[0, 0], [1, 0], [2, 0], [2, 1], [2, 2], [1, 2], [0, 2], [0, 1], [0, 0], [1, 0], [2, 0], [2, 1]], rise: 1 },
  "stairs-2wide": { cells: straight(8, 1, 0), rise: 1, width: 2 },
  "stairs-2wide-walled": { cells: straight(8, 1, 0), rise: 1, width: 2, wall: [-1, 1] },
  "stairs-high": { cells: straight(5, 1, 0), rise: 3, kinds: ["cat"] },
};

function build(name) {
  const { cells, rise, width = 1, wall = [] } = WAYS[name];
  resetWorld("over"); setDimension("over");
  const n = cells.length, top = (i) => Y0 + rise * (i + 1);
  const dir = (i, j) => [cells[j][0] - cells[i][0], cells[j][1] - cells[i][1]];
  const [ix, iz] = dir(0, 1), [ox, oz] = dir(n - 2, n - 1);
  const pads = new Set();
  // Flat ground at both ends, opening away from the way.
  const pad = ([cx, cz], [dx, dz], y) => {
    for (let i = 1; i <= 4; i++) for (let j = -1; j <= width; j++) {
      const [x, z] = dx && dz ? [cx + dx * i, cz + dz * (i + j)] : [cx + dx * i + (dx ? 0 : j), cz + dz * i + (dx ? j : 0)];
      setBlock(x, y, z, STONE); pads.add(`${x},${z}`);
    }
  };
  pad(cells[0], [-ix, -iz], Y0);
  pad(cells[n - 1], [ox, oz], top(n - 1) + rise);
  cells.forEach(([x, z], i) => { for (let k = 0; k < width; k++) setBlock(x, top(i), z + k, STONE); });
  for (const s of wall) for (const [x, z] of cells) {
    const wx = ix && iz ? x + s : x, wz = ix && iz ? z : s < 0 ? z - 1 : z + width;
    if (!pads.has(`${wx},${wz}`)) for (let y = Y0; y < top(n) + 4; y++) setBlock(wx, y, wz, STONE);
  }
  const at = (i) => {
    if (i < 0) return { x: cells[0][0] + ix * i, y: Y0 + 1, z: cells[0][1] + iz * i };
    if (i >= n) return { x: cells[n - 1][0] + ox * (i - n + 1), y: top(n - 1) + rise + 1, z: cells[n - 1][1] + oz * (i - n + 1) };
    return { x: cells[i][0], y: top(i) + 1, z: cells[i][1] };
  };
  return { n, at };
}

// A walker on the way: from place i, going up (s = 1) or down.
function walker(way, kind, i, s, seed, nav) {
  const p = way.at(i), q = way.at(i + s);
  const m = makeFarmMob(kind, p.x + 0.5, p.y, p.z + 0.5, Math.atan2(q.x - p.x, q.z - p.z), seed);
  m.target = null;
  if (nav) {
    const g = way.at(s > 0 ? way.n + 1 : -2);
    assert.ok(assignNav(m, createTarget("block", { x: g.x, y: g.y - 1, z: g.z })), `${kind}: the way is plannable`);
  }
  return { m, s, i0: i, best: i, back: 0, done: -1 };
}
// Progress along the way: the place whose stance is nearest, in 3D.
function placeOf(way, m) {
  let best = 0, bd = Infinity;
  for (let i = -3; i < way.n + 3; i++) {
    const p = way.at(i), d = Math.hypot(p.x + 0.5 - m.pos.x, (p.y - m.pos.y) * 0.8, p.z + 0.5 - m.pos.z);
    if (d < bd) { bd = d; best = i; }
  }
  return best;
}
function run(way, walkers, seconds, tag, each = null) {
  const mobs = walkers.map((w) => w.m);
  let t = 0;
  for (; t < seconds * 60 && walkers.some((w) => w.done < 0); t++) {
    const was = mobs.map((m) => ({ x: m.pos.x, z: m.pos.z }));
    farmTick(mobs, DT);
    walkers.forEach((w, k) => {
      const m = w.m;
      assert.ok(Math.hypot(m.pos.x - was[k].x, m.pos.z - was[k].z) < 0.15, `${tag}: ${m.type} never jumps in position`);
      assert.ok(m.pos.y > Y0 + 0.5, `${tag}: ${m.type} never falls off`);
      if (!m.hop) assert.ok(!aabbIntersectsSolid(m.pos.x, m.pos.y + 0.02, m.pos.z, m.hw - 0.12, m.h - 0.04), `${tag}: ${m.type} never stands in a wall`);
      if (w.done >= 0) return;
      const at = placeOf(way, m);
      w.best = w.s > 0 ? Math.max(w.best, at) : Math.min(w.best, at);
      w.back = Math.max(w.back, (w.best - at) * w.s);
      if (w.s > 0 ? at >= way.n : at <= -1) w.done = t * DT;
    });
    each?.(t);
  }
  return t * DT;
}
const clean = (w, tag, aside = 1) => { // standing aside at an entrance is no turning back
  assert.ok(w.done >= 0, `${tag}: ${w.m.type} gets through (stuck at place ${w.best})`);
  assert.ok(w.back <= aside, `${tag}: ${w.m.type} never turns back (${w.back} places)`);
};

// --- every pair, every way ------------------------------------------------
for (const [name, spec] of Object.entries(WAYS)) {
  if (!part(name)) continue;
  for (const nav of [true, false]) {
    const kinds = KINDS.filter((k) => !spec.kinds || spec.kinds.includes(k));
    const solo = new Map();
    const from = (way) => (nav ? [-1, way.n] : [1, way.n - 2]);
    // What a kind does alone, both ways. Spirals are free to leave sideways
    // onto the floor below, so a free walker has no fixed way there.
    if (!nav && (name === "stairs-spiral" || spec.navOnly)) continue;
    for (const kind of kinds) for (const s of [1, -1]) {
      const way = build(name), w = walker(way, kind, from(way)[s > 0 ? 0 : 1], s, 5, nav);
      run(way, [w], 20, `${name} alone`);
      clean(w, `${name} ${nav ? "nav" : "free"} alone`);
      solo.set(kind + s, w.done);
    }
    let seed = 0;
    for (const ka of KINDS) for (const kb of KINDS) {
      seed++;
      if (!kinds.includes(ka) || !kinds.includes(kb)) continue;
      const tag = `${name} ${nav ? "nav" : "free"} ${ka}/${kb}`;
      const way = build(name), [lo, hi] = from(way);
      const a = walker(way, ka, lo, 1, seed, nav), b = walker(way, kb, hi, -1, seed + 50, nav);
      run(way, [a, b], 20, tag);
      for (const [w, k] of [[a, ka + 1], [b, kb + -1]]) {
        clean(w, tag, nav ? 3 : 1);
        // One may wait at the entrance until the other is out.
        const wait = nav ? solo.get(w === a ? kb + -1 : ka + 1) : 0;
        assert.ok(w.done <= solo.get(k) * 1.3 + wait + (nav ? 7 : 0.3), `${tag}: ${w.m.type} loses little time (${w.done.toFixed(1)} s, ${solo.get(k).toFixed(1)} s alone)`);
      }
    }
  }
  console.log(`PASS encounter-${name}`);
}

// --- met anywhere: on a tread, one in the air, both in the air ---------------
if (part("anywhere")) for (const kind of KINDS) {
  const seen = new Set();
  for (let lead = 0; lead < 24; lead += 3) {
    const way = build("stairs"), a = walker(way, kind, 1, 1, 7, false), b = walker(way, kind, 6, -1, 57, false);
    for (let t = 0; t < lead; t++) farmTick([a.m], DT);
    a.best = placeOf(way, a.m);
    run(way, [a, b], 20, `met ${kind}+${lead}`, () => {
      if (Math.hypot(a.m.pos.x - b.m.pos.x, a.m.pos.z - b.m.pos.z) < 0.6) seen.add(`${a.m.hop ? "air" : "tread"}`);
    });
    clean(a, `met ${kind}+${lead}`); clean(b, `met ${kind}+${lead}`);
  }
  assert.ok(seen.has("air") && seen.has("tread"), `met ${kind}: in the air and on a tread (${[...seen]})`);
}
console.log("PASS encounter-anywhere");

// --- at the entrance: who is outside gives way ---------------------------------
if (part("doors")) for (const name of ["stairs", "stairs-diagonal", "stairs-walled"]) for (const kind of KINDS) for (const other of ["pig", "cat"]) {
  const overlap = (a, b) => Math.hypot(a.pos.x - b.pos.x, a.pos.z - b.pos.z) < a.hw + b.hw - 0.05 && Math.abs(a.pos.y - b.pos.y) < 0.9;
  // The pad at the foot of a diagonal is a strip too narrow to pass at: free
  // walkers are watched on the straight ones only.
  for (const nav of name === "stairs-diagonal" ? [true] : [true, false]) {
    const tag = `door ${name} ${nav ? "nav" : "free"} ${kind} from below, ${other} coming down`;
    const way = build(name), a = walker(way, kind, -2, 1, 5, nav), b = walker(way, other, nav ? 3 : 5, -1, 55, false); // a plan waits 2 s at most
    a.m._inWay = false;
    if (!nav) { const q = way.at(0); a.m.target = { x: q.x + 0.5, z: q.z + 0.5 }; a.m.roam = { mode: "commit", heading: a.m.yaw, target: a.m.target, tgt: a.m.target, t: 0, span: 30 }; }
    let met = 0, inside = false;
    run(way, [a, b], 6, tag, () => {
      if (overlap(a.m, b.m)) met++;
      if (b.done < 0 && placeOf(way, a.m) >= 1 && placeOf(way, b.m) >= 1) inside = true;
    });
    assert.ok(b.done >= 0, `${tag}: the one inside comes out`);
    assert.equal(met, 0, `${tag}: the two never overlap`);
    if (!nav) assert.ok(!inside, `${tag}: the free one stays out meanwhile`);
    if (nav) { run(way, [a], 12, tag); assert.ok(a.done >= 0, `${tag}: the planned one goes through after`); }
  }
  // Two treads in, nobody behind: back out, and the other comes through.
  const tag = `back out ${name} ${kind}/${other}`;
  const way = build(name), a = walker(way, kind, 0, 1, 5, false), b = walker(way, other, 5, -1, 55, false);
  a.m._inWay = true;
  { const g = way.at(-1); a.m._wayFrom = { x: g.x + 0.5, z: g.z + 0.5 }; } // it just came in from there
  let met = 0;
  run(way, [b, a], 6, tag, () => { if (b.done < 0 && overlap(a.m, b.m)) met++; });
  assert.ok(b.done >= 0, `${tag}: the deeper one gets out`);
  assert.equal(met, 0, `${tag}: no overlap`);
}
console.log("PASS encounter-doors");

// --- edges: a body left hanging off its tread walks back onto it ------------------
if (part("edges")) for (const kind of KINDS) {
  const way = build("stairs-spiral");
  let starts = 0;
  for (const i of [4, 6, 7]) for (let gx = -0.2; gx <= 1.2; gx += 0.2) for (let gz = -0.2; gz <= 1.2; gz += 0.4) {
    const c = way.at(i), m = makeFarmMob(kind, c.x + gx, c.y, c.z + gz, gx * 5, 7);
    m.target = null;
    if (!hasSupport(m.pos.x, c.y, m.pos.z, m.hw) || aabbIntersectsSolid(m.pos.x, c.y + 0.01, m.pos.z, m.hw, m.h)) continue;
    starts++;
    let at = { ...m.pos }, still = 0;
    for (let t = 0; t < 5 * 60; t++) {
      farmTick([m], DT);
      if (Math.hypot(m.pos.x - at.x, m.pos.y - at.y, m.pos.z - at.z) > 0.3) { at = { ...m.pos }; still = 0; } else still++;
      assert.ok(still < 3 * 60, `edge ${kind} on tread ${i} +${gx.toFixed(1)},${gz.toFixed(1)}: never freezes`);
    }
  }
  assert.ok(starts > 30, `edge ${kind}: ${starts} starts`);
}
console.log("PASS encounter-edges");

// --- files: two against two, and a leader that stops --------------------------
if (part("files")) for (const nav of [true, false]) for (const kind of KINDS) {
  const tag = `files ${nav ? "nav" : "free"} ${kind}`;
  const way = build("stairs");
  const ws = nav
    ? [walker(way, kind, -1, 1, 1, nav), walker(way, kind, -3, 1, 2, nav), walker(way, kind, 8, -1, 3, nav), walker(way, kind, 10, -1, 4, nav)]
    : [walker(way, kind, 2, 1, 1, nav), walker(way, kind, 0, 1, 2, nav), walker(way, kind, 5, -1, 3, nav), walker(way, kind, 7, -1, 4, nav)];
  run(way, ws, 25, tag);
  for (const w of ws) clean(w, tag, nav ? 3 : 1);
}
console.log("PASS encounter-files");
if (part("files")) for (const kind of KINDS) for (const face of [1, -1]) {
  const tag = `stopped ${kind} facing ${face > 0 ? "away" : "the climber"}`;
  const way = build("stairs"), a = walker(way, kind, 0, 1, 3, false), stop = walker(way, "pig", 4, face, 4, false);
  stop.m._soakDwell = 1e9; stop.done = 0; // held still, as beside a soaked block
  run(way, [a, stop], 20, tag);
  clean(a, tag);
}
console.log("PASS encounter-stopped");

// --- flat 2-wide, free walkers: each keeps its side, nobody overlaps -----------
// A lone walker may turn around in there by its own choice, so the measure is
// against the same two walking alone, over every pair, walled and over the void.
for (const wall of [[], [-1, 1]]) {
  if (!part(wall.length ? "wide-walled" : "wide")) continue;
  WAYS.wide = { cells: straight(10, 1, 0), rise: 0, width: 2, wall };
  const tally = { alone: 0, pair: 0 };
  let n = 0;
  for (const [za, zb] of [[0, 0], [0, 1], [0.5, 0.5]]) for (const ka of KINDS) for (const kb of KINDS) {
    n++;
    const tag = `wide ${ka}/${kb} ${za}/${zb}`;
    // The two walkers of a pair, together or each in the same place alone.
    const go = (who) => {
      const way = build("wide");
      const ws = who.map((k) => {
        const w = k ? walker(way, kb, 8, -1, n + 200, false) : walker(way, ka, 1, 1, n, false);
        w.m.pos.z += k ? zb : za;
        return w;
      });
      run(way, ws, 15, tag, () => {
        if (ws.length < 2) return;
        const [a, b] = ws.map((w) => w.m);
        assert.ok(Math.hypot(a.pos.x - b.pos.x, a.pos.z - b.pos.z) > a.hw + b.hw - 0.05, `${tag}: bodies never overlap`);
      });
      return ws.every((w) => w.done >= 0 && w.back <= 1);
    };
    if (go([0]) && go([1])) tally.alone++;
    if (go([0, 1])) tally.pair++;
  }
  assert.ok(tally.pair >= tally.alone - n * 0.05, `wide${wall.length ? "-walled" : ""}: crossing costs nobody the way (${tally.pair} of ${n} clean, ${tally.alone} alone)`);
  console.log(`PASS encounter-wide${wall.length ? "-walled" : ""} (${tally.pair}/${n} clean, ${tally.alone} alone)`);
}
console.log("encounter.test.mjs: ALL PASS");
