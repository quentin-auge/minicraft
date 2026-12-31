// Confined steps through the REAL mover: the user's two pictures (1-deep
// stairs with an obstacle) walked by every kind, up and down, along the 8
// directions, with and without the wall. A mob takes every step it fits,
// goes no further than the first it does not, turns around cleanly there and
// walks back. Three-free, `node` direct.
import assert from "node:assert/strict";
import { KINDS } from "./kinds.mjs";
import { DIRS8, PICTURES, BLOCKED, Y0, buildPicture } from "./step-rig.mjs";
import { aabbIntersectsSolid, commitStanceCellY } from "../../../src/mobs/step.js";
import { tickFarmMob } from "../../../src/mobs/mover.js";
import { clearEntryClaims } from "../../../src/mobs/entry.js";
import { planPath, assignNav } from "../../../src/mobs/nav.js";
import { createTarget } from "../../../src/mobs/targets.js";
import { makeFarmMob, pickTarget } from "./audit/harness.mjs";

const DT = 1 / 60;
const norm = (a) => Math.atan2(Math.sin(a), Math.cos(a));

function start(kind, s, n, dir, down, seed = 7) {
  const t = s.tread(n), yaw = down ? Math.atan2(-dir[0], -dir[1]) : Math.atan2(dir[0], dir[1]);
  const mob = makeFarmMob(kind, t.x + 0.5, t.y, t.z + 0.5, yaw, seed);
  mob.target = null;
  return mob;
}

// Drive a free mob; record the treads it stands on, and how it behaves.
function walk(mob, s, treads, seconds, stop = () => false) {
  const names = new Map();
  for (let n = 1; n <= treads; n++) { const t = s.tread(n); names.set(`${t.x},${t.y},${t.z}`, n); }
  if (s.X) names.set(`${s.X.x},${s.X.y},${s.X.z}`, "X");
  const r = { seq: [], pitch: 0, buried: 0, still: 0, stillMax: 0, hops: 0, minY: Infinity, t: 0 };
  let last = { x: mob.pos.x, z: mob.pos.z, yaw: mob.yaw }, hopping = false;
  for (let i = 0; i < seconds * 60; i++) {
    r.t = i;
    tickFarmMob(mob, DT, pickTarget, mob.rand);
    r.minY = Math.min(r.minY, mob.pos.y);
    r.pitch = Math.max(r.pitch, Math.abs(mob.pitch ?? 0));
    if (mob.hop && !hopping) r.hops++;
    hopping = mob.hop != null;
    if (!mob.hop && aabbIntersectsSolid(mob.pos.x, mob.pos.y, mob.pos.z, mob.hw - 0.12, mob.h)) r.buried++;
    const idle = Math.hypot(mob.pos.x - last.x, mob.pos.z - last.z) < 1e-3 && Math.abs(norm(mob.yaw - last.yaw)) < 1e-3 && !mob.hop;
    r.still = idle ? r.still + 1 : 0;
    r.stillMax = Math.max(r.stillMax, r.still);
    last = { x: mob.pos.x, z: mob.pos.z, yaw: mob.yaw };
    const on = names.get(`${Math.floor(mob.pos.x)},${commitStanceCellY(mob)},${Math.floor(mob.pos.z)}`);
    const grounded = !mob.hop && Math.abs(mob.pos.y - commitStanceCellY(mob)) < 0.05;
    if (on != null && grounded && r.seq[r.seq.length - 1] !== on) r.seq.push(on);
    if (stop(r, mob)) break;
  }
  return r;
}

const failures = [];
const check = (ok, msg) => { if (!ok) failures.push(msg); };

for (const kind of KINDS) for (const pic of Object.keys(PICTURES)) for (const dir of DIRS8) for (const wall of [false, true]) {
  const treads = PICTURES[pic].treads, blocked = BLOCKED[pic][kind];
  for (const down of [true, false]) {
    const tag = `${kind} ${pic} ${dir} ${wall ? "wall" : "open"} ${down ? "down" : "up"}`;
    clearEntryClaims();
    const s = buildPicture(pic, dir, wall);
    const from = down ? treads : 1;
    // The last tread on the way: next to the first refused step.
    const stops = down ? blocked.map((n) => n + 1) : blocked;
    const end = stops.length ? (down ? Math.max(...stops) : Math.min(...stops)) : (down ? 1 : treads);
    const mob = start(kind, s, from, dir, down);
    // There and back: reach the end tread, then return to where it started
    // (the cat that left over X has no stair back: any way round will do).
    const back = kind === "cat" && pic === "ex1" && down ? 2 : from;
    let reached = -1;
    const r = walk(mob, s, treads, 45, (q) => {
      if (reached < 0 && q.seq.includes(end)) reached = q.seq.indexOf(end);
      return reached >= 0 && q.seq.lastIndexOf(back) > reached;
    });
    const upTo = r.seq.slice(0, reached + 1).filter((v) => v !== "X");
    const want = Array.from({ length: Math.abs(end - from) + 1 }, (_, i) => down ? from - i : from + i);
    check(reached >= 0, `${tag}: reaches ${end} (walked ${r.seq.join("-")})`);
    if (reached >= 0) {
      check(upTo.join() === want.join(), `${tag}: walks every tread in order (${upTo.join("-")})`);
      check(r.seq.lastIndexOf(back) > reached, `${tag}: turns around and walks back (${r.seq.join("-")})`);
    }
    // Beyond the refused step it never goes (the cat's way over X aside).
    const beyond = r.seq.filter((v) => v !== "X" && stops.length && (down ? v < end : v > end));
    check(beyond.length === 0 || (kind === "cat" && pic === "ex1"), `${tag}: never past ${end} (${r.seq.join("-")})`);
    check(r.minY > Y0, `${tag}: never falls off (min y ${r.minY.toFixed(1)})`);
    check(r.buried === 0, `${tag}: no body inside a block at rest (${r.buried} ticks)`);
    check(r.pitch === 0 || kind === "cat", `${tag}: a one-block step never leans (${r.pitch.toFixed(2)})`);
    check(r.stillMax <= 60, `${tag}: never stands idle over a second (${(r.stillMax / 60).toFixed(1)} s)`);
  }
}
const byKind = {};
for (const f of failures) { const k = f.split(" ").slice(0, 2).join(" ") + " " + f.split(": ")[1].split(" (")[0].replace(/\d+/g, "N"); byKind[k] = (byKind[k] ?? 0) + 1; }
if (process.env.VERBOSE) console.log(failures.slice(0, +process.env.VERBOSE).join("\n"));
assert.equal(failures.length, 0, `${failures.length} failures\n${JSON.stringify(byKind, null, 1)}\n${failures.slice(0, 12).join("\n")}`);
console.log("PASS confined-roam");

// --- the green plan walks the same steps ----------------------------------
for (const kind of KINDS) for (const pic of Object.keys(PICTURES)) for (const dir of DIRS8) for (const down of [true, false]) {
  const treads = PICTURES[pic].treads, blocked = BLOCKED[pic][kind];
  if (pic === "ex1" && kind === "cat") continue; // its way over X is covered below
  clearEntryClaims();
  const s = buildPicture(pic, dir, false);
  const from = down ? treads : 1, to = down ? 1 : treads, tag = `nav ${kind} ${pic} ${dir} ${down ? "down" : "up"}`;
  const mob = start(kind, s, from, dir, down);
  const goal = s.tread(to), target = createTarget("block", { x: goal.x, y: goal.y - 1, z: goal.z });
  const plan = planPath(mob, target);
  assert.equal(plan != null, blocked.length === 0, `${tag}: a plan exists exactly when every step fits`);
  if (!plan) continue;
  assignNav(mob, target, plan);
  let done = 0; // the plan ends in the last fall: let it land
  const r = walk(mob, s, treads, 40, (q, m) => !m.nav && ++done > 30);
  assert.ok(r.seq.includes(to), `${tag}: the plan is walked to the end (${r.seq.join("-")})`);
  assert.ok(r.buried === 0 && r.pitch === 0, `${tag}: clean, no lean (${r.buried}, ${r.pitch.toFixed(2)})`);
}
console.log("PASS confined-nav");
console.log("confined-steps.test.mjs: ALL PASS");
