// Crossings on steps and in 2-wides (three-free), beside the 1-wide rules
// (onewide.js). A body taking a step is locked to its axis and cannot stop
// midway, so two mobs coming at each other over a step never block, dodge
// or turn back: they pass.
//
//   C1 crossing  at least one of the two is on a step (commit, hop, planned
//                flight) of a narrow way, two cells wide at most; each heads
//                toward the other and their courses are not the same way —
//                straight, diagonal or around a turn, up or down, standing or
//                in the air.
//   C2 passing   the two do not exist for each other (stepPassing) until
//                their bodies part. Walls and every other mob still count.
//   C3 side      both keep to the same side of their own course, so they land
//                on opposite sides of the tread: by what the bodies need, up
//                to the room there (stepShift).
//   C4 file      same way: the follower waits for the tread to clear
//                (treadTaken). Two still bodies blocking each other over a
//                step for GHOST_T pass through, like a jammed 1-wide pair.
//   C5 2-wide    on flat ground two cells wide there is room for both: they
//                still collide, but neither dodges; each slides to its side
//                of the middle while walking on (keepSide).
import { worstPairPenAt, mobVolumeY, SEP_GAP, CROSS_BUDGET, PASS_OFF, peerYOverlap, probeYOverlap } from "./collide.js";
import { aabbIntersectsSolid, commitStanceCellY, hasSupport, isSolidCell, mobFloatDrive, segmentWalkable } from "./step.js";
import { columnFree } from "./stepedge.js";
import { navCellIndex } from "./nav.js";

export const ONEWIDE_SIDE = 1; // the lane-relative side every crossing mob takes
export const GHOST_T = 0.3;    // a jammed pair passes through after this long (s)
const JAM_R = 0.15;            // ... without either getting further than this (m)
const RANGE = 5;               // centre distance a crossing opens at (m)
const LOOK = 8;                // how far ahead on its route a mob looks (cells)
const WAY = 0.6;               // side offset still on somebody's route (m)
const WAIT_R = 2.2;            // how far from the entrance it waits (m)
const WAIT_T = 2;              // longest wait at an entrance for one mob (s)
const BACK = 2.3;              // a way out this near is worth turning back for (m)
const TOO_LATE = 1.2;          // closer than this the two cross (m)
const SIGHT = 6;               // mobs this near make a direction crowded (m)
const LINE = 0.75;             // side offset still "in the way" of a stepping body (m)

// Is the mob on a step: committed to one, in the air over one, or flying a
// planned flight? A flat diagonal over a corner is not one: the 1-wide rules
// own that crossing.
export function onStep(m) {
  return m.hop != null || m.roam?.step === true || m.nav?._flight != null;
}

// Where the mob is going, as a unit vector.
function course(m) {
  if (m.hop) {
    const x = m.hop.toX - m.hop.fromX, z = m.hop.toZ - m.hop.fromZ, l = Math.hypot(x, z);
    if (l > 1e-6) return [x / l, z / l];
  }
  const r = m.roam;
  const yaw = r?.step === true ? r.stepYaw ?? r.heading
    : r?.diag === true || r?.cross === true ? r.heading : m.lane?.axis ?? m.yaw;
  return [Math.sin(yaw), Math.cos(yaw)];
}

// The cells a body stands on across the direction (dx, dz), counted from the
// stance cell to either side: [toward (-dz, dx), away from it]. Null when the
// way is wider than two, or there is no stance.
function acrossWay(m, x, y, z, dx, dz) {
  const top = y + Math.ceil((m.h ?? 1) - 1e-3), sides = [0, 0];
  if (!isSolidCell(x, y - 1, z)) return null;
  for (const [i, s] of [1, -1].entries()) for (let k = 1; k <= 2; k++) {
    const cx = x - dz * s * k, cz = z + dx * s * k;
    if (!isSolidCell(cx, y - 1, cz) || !columnFree(cx, cz, y, top)) break;
    if (++sides[i] + sides[1 - i] > 1) return null;
  }
  return sides;
}
const narrowCell = (...at) => acrossWay(...at) != null;
// Is the step the mob is taking a narrow way — its lip or its landing? On a
// wide terrace there is room to dodge: ordinary avoidance owns the meeting.
export function narrowStep(m) {
  if (!onStep(m)) return false;
  const [ux, uz] = course(m), dx = Math.round(ux), dz = Math.round(uz);
  const march = m.nav?._flight?.march, t = m.hop ? { x: m.hop.toX, z: m.hop.toZ } : m.roam?.target ?? m.pos;
  const x = Math.floor(t.x), z = Math.floor(t.z), here = commitStanceCellY(m);
  const y = m.hop ? Math.floor(m.hop.toY + 0.5) : m.roam?.stepY ?? march?.level ?? here;
  const from = m.hop ? Math.floor(m.hop.fromY + 0.5) : here;
  return narrowCell(m, x, y, z, dx, dz) || narrowCell(m, x - dx, from, z - dz, dx, dz);
}

const penOf = (a, b) => worstPairPenAt(a.pos.x, a.pos.z, Math.sin(a.yaw), Math.cos(a.yaw),
  a.hw, a.nose, a.tail, b, 0, 1)?.pen ?? 0;
// Is the mob inside a narrow way — a 1-wide cell, a tread, the air over one?
// Everybody else is on open ground, with room to go elsewhere. Noted once a
// tick (prepareCrossings); between two treads a falling body keeps its answer.
export const insideWay = (m) => m._inWay === true;
function noteInside(m) {
  if (m._inWay === false) m._wayFrom = { x: m.pos.x, z: m.pos.z }; // last open ground
  if (m.hop) m._inWay = narrowStep(m);
  else if (m._onewide) m._inWay = !m._onewide.seamOnly;
  else if (hasSupport(m.pos.x, m.pos.y, m.pos.z, m.hw) || mobFloatDrive(m)) m._inWay = false;
}

// Where the mob is headed, as points: its plan, its flight of stairs, else
// the straight line to its target.
function routeOf(m) {
  const here = { x: m.pos.x, y: commitStanceCellY(m), z: m.pos.z };
  const cells = (list) => [here, ...list.slice(0, LOOK).map((c) => ({ x: c.x + 0.5, y: c.y, z: c.z + 0.5 }))];
  const path = m.nav?.path;
  if (path?.length && m.roam?.entry !== true) return cells(path.slice(navCellIndex(m.nav) + 1));
  if (m.roam?.step === true) return flightRoute(m, { cx: Math.floor(m.roam.target.x), y: m.roam.stepY, cz: Math.floor(m.roam.target.z) }, m.roam.flight);
  return m.target ? [here, { x: m.target.x, y: here.y, z: m.target.z }] : null;
}
export function flightRoute(m, first, rest) {
  return [{ x: m.pos.x, y: commitStanceCellY(m), z: m.pos.z },
    ...[first, ...rest ?? []].map((f) => ({ x: f.cx + 0.5, y: f.y, z: f.cz + 0.5 }))];
}

// Stay out: the mob coming toward `mob` along its route from inside a narrow
// way that `mob`, still on open ground, was about to enter — whatever the
// distance, up or down, around a turn. Null once inside, and for one already
// waited for long enough (waitedOut).
export function comingOut(mob, peers, route = routeOf(mob)) {
  if (!route || !peers?.length || insideWay(mob)) return null;
  for (const o of peers) {
    if (o === mob || !inPlay(o) || !(insideWay(o) || o.passage?.kind === 2) || waitedOut(mob, o)) continue;
    const level = commitStanceCellY(o), [cx, cz] = course(o);
    for (let i = 1; i < route.length; i++) {
      const p = route[i - 1], q = route[i], dx = q.x - p.x, dz = q.z - p.z, len = Math.hypot(dx, dz);
      if (len < 1e-6 || level < Math.min(p.y, q.y) - 1 || level > Math.max(p.y, q.y) + 1) continue;
      const ux = dx / len, uz = dz / len, ox = o.pos.x - p.x, oz = o.pos.z - p.z, s = ox * ux + oz * uz;
      if (s <= (i === 1 ? 0.3 : -0.5) || s > len + (i === route.length - 1 ? 1.5 : 0.5)) continue;
      if (Math.abs(ox * uz - oz * ux) <= WAY && cx * ux + cz * uz < -0.4) return o;
    }
  }
  return null;
}

// Turn back: `mob` meets somebody on the stairs, close to where it came in,
// with nobody behind it — the shorter way out decides, so it goes back out and
// lets the other through. Never a mob on a plan, nor one in the air. Returns
// the mob to make way for, or null: then the two cross.
export function backsOut(mob, peers) {
  if (!insideWay(mob) || mob.nav || mob.hop || mob.roam?.step !== true) return null;
  const mine = wayIn(mob), [cx, cz] = course(mob);
  if (mine > BACK) return null;
  let meets = null;
  for (const o of peers) {
    if (o === mob || !inPlay(o) || !insideWay(o)) continue;
    const dx = o.pos.x - mob.pos.x, dz = o.pos.z - mob.pos.z, d = Math.hypot(dx, dz), ahead = dx * cx + dz * cz;
    if (d > LOOK || !levelsMeet(mob, o, d)) continue;
    if (ahead < 0) return null; // somebody behind
    const [ox, oz] = course(o), theirs = o.nav ? Infinity : wayIn(o);
    if (d > TOO_LATE && cx * ox + cz * oz < -0.4 && (mine < theirs || (mine === theirs && mob._peerIdx < o._peerIdx))) meets = o;
  }
  return meets;
}
const wayIn = (m) => (m._wayFrom ? Math.hypot(m.pos.x - m._wayFrom.x, m.pos.z - m._wayFrom.z) : Infinity);

// A mob on a plan has to go through: it walks up to the entrance and waits
// beside it, WAIT_T at most for one that does not get on, then goes in and
// the two cross.
// False while the entrance is still ahead.
export function waitFor(mob, o, dt) {
  const w = mob._wayWait?.o === o ? mob._wayWait : { o, t: 0, spot: mob._wayWait?.spot };
  if (!w.spot) {
    const route = routeOf(mob), at = route.findIndex((q, i) => i > 0 && onlyWay(mob, route[i - 1], q));
    if (at < 0 || Math.hypot(route[at].x - mob.pos.x, route[at].z - mob.pos.z) > WAIT_R) return false;
    w.spot = besideWay(mob, o, route[at - 1], route[at]);
  }
  // The clock runs four times slower while the other keeps coming.
  const coming = o.hop || (o._adv ?? 0) > (o.speed ?? 1) * dt * 0.3;
  mob._wayWait = { ...w, t: w.t + dt * (coming ? 0.25 : 1) };
  return true;
}
// Where to wait: off the line of whoever comes out, a little back from the
// edge, on the nearer side with room; straight back when there is none.
function besideWay(mob, o, p, q) {
  const len = Math.hypot(q.x - p.x, q.z - p.z), ux = (q.x - p.x) / len, uz = (q.z - p.z) / len;
  const x = q.x - ux, z = q.z - uz, off = mob.hw + o.hw + 0.5;
  const near = Math.sign((mob.pos.x - x) * -uz + (mob.pos.z - z) * ux) || 1;
  const beside = [0.3, 1, 1.7].flatMap((back) => [[off * near, back], [-off * near, back]]);
  const spots = [...beside, [0, 2.5], [0, 1.2]].map(([side, back]) => (
    { x: x - uz * side - ux * back, z: z + ux * side - uz * back, yaw: Math.atan2(ux, uz) }));
  return spots.find((s) => segmentWalkable(mob, mob.pos.x, mob.pos.z, s.x, s.z, true)) ?? { x: mob.pos.x, z: mob.pos.z, yaw: mob.yaw };
}
// One cell wide across the way from p to q?
function onlyWay(m, p, q) {
  const sides = acrossWay(m, Math.floor(q.x), q.y, Math.floor(q.z), Math.sign(q.x - p.x), Math.sign(q.z - p.z));
  return sides != null && sides[0] + sides[1] === 0;
}
function waitedOut(mob, o) {
  return mob._wayWait?.o === o && mob._wayWait.t >= WAIT_T;
}

const inPlay = (m) => m.alive && !m._carried && !m._riding && !m._blast && !m.liquid;

// Levels two mobs `d` apart can be climbing between: one step per cell.
function levelsMeet(a, b, d) {
  const rise = Math.max(1, ...[a, b].map((m) => {
    const [lo, hi] = mobVolumeY(m);
    return Math.ceil(hi - lo - (m.h ?? 1) - 0.5);
  }));
  return Math.abs(a.pos.y - b.pos.y) <= (Math.ceil(d) + 1) * rise;
}

function meet(a, b, old, dt) {
  const dx = b.pos.x - a.pos.x, dz = b.pos.z - a.pos.z, d = Math.hypot(dx, dz);
  if (d > RANGE || !levelsMeet(a, b, d)) return null;
  const pen = penOf(a, b);
  const [ax, az] = course(a), [bx, bz] = course(b);
  const dot = ax * bx + az * bz;
  // Held until the bodies part (partingPace sees to it when both now go the
  // same way).
  if (old?.passing && pen > 0.02) return { ...old, file: dot > 0.7 };
  const sa = onStep(a), sb = onStep(b);
  const steps = (sa || sb) && (narrowStep(a) || narrowStep(b));
  const facing = ax * dx + az * dz > 0 && bx * dx + bz * dz < 0 && dot < 0.5;
  // A walker beside the flight is ordinary traffic, not in its way.
  const inLine = (sa && sb) || Math.abs(sa ? dx * az - dz * ax : dx * bz - dz * bx) < LINE;
  if (steps && facing && inLine && ((insideWay(a) && insideWay(b)) || waitedOut(a, b) || waitedOut(b, a))) return { passing: true, ...sides(a, b, ax, az, bx, bz, dot) }; // re-read until they touch
  // Jam: the two block each other and neither gets anywhere, whatever the
  // mode and the ground — let go. Read on positions, net of any shove; a held
  // mob (soak dwell, a wait) never reports its advance.
  const waits = a._treadWait === b || b._treadWait === a;
  if (!waits && !(pen > 0.03 && peerYOverlap(a, b))) return null;
  const at = [a.pos, b.pos].map((p) => ({ x: p.x, y: p.y, z: p.z }));
  const stays = old?.at && at.every((p, i) => Math.hypot(p.x - old.at[i].x, p.y - old.at[i].y, p.z - old.at[i].z) < JAM_R);
  if (!stays) return { passing: false, jamT: 0, at };
  const jamT = old.jamT + dt;
  return { passing: jamT >= GHOST_T, jamT, at: old.at };
}

// How far each steps aside: half of what is missing between the two lines,
// toward the side each is already on — its own lane-relative side when they
// share one line.
function sides(a, b, ax, az, bx, bz, dot) {
  const need = a.hw + b.hw + SEP_GAP;
  const pa = lineOf(a), pb = lineOf(b);
  // Offset of a's line from b's, on a's side; the same number read from b.
  const sep = dot < -0.7 ? (pa.x - pb.x) * -az + (pa.z - pb.z) * ax : 0;
  const mag = Math.max(0, need - Math.abs(sep)) / 2 * (sep < -1e-3 ? -1 : ONEWIDE_SIDE);
  return { a: { x: -az * mag, z: ax * mag }, b: { x: -bz * mag, z: bx * mag } };
}
function lineOf(m) {
  const p = onStep(m) && m.roam?.target ? m.roam.target : m.pos;
  return { x: Math.floor(p.x) + 0.5, z: Math.floor(p.z) + 0.5 };
}

// C5: two mobs coming at each other in a flat 2-wide. There is room for both,
// so they keep colliding, but each holds its side of the middle: null when
// the two are not in one, else where each belongs, as an offset from the
// middle toward its own right (-az, ax).
function meetWide(a, b, old) {
  if (Math.abs(a.pos.y - b.pos.y) > 0.5 || onStep(a) || onStep(b)) return null;
  // A wall ride keeps its wall and a plan its line: the other makes all the
  // room. Two plans already know how to meet (forecast.js).
  if (a.nav && b.nav) return null;
  const held = [a, b].map((m) => m.followLine != null || m.nav != null);
  const dx = b.pos.x - a.pos.x, dz = b.pos.z - a.pos.z;
  if (Math.hypot(dx, dz) > RANGE) return null;
  const [ax, az] = course(a), [bx, bz] = course(b);
  const ux = Math.round(ax), uz = Math.round(az);
  if (Math.abs(ux) + Math.abs(uz) !== 1 || ax * ux + az * uz < 0.8 || bx * ux + bz * uz > -0.8) return null;
  if (dx * ux + dz * uz <= 0) return null; // past each other
  const y = Math.floor(a.pos.y + 0.5), wa = acrossWay(a, Math.floor(a.pos.x), y, Math.floor(a.pos.z), ux, uz);
  const wb = acrossWay(b, Math.floor(b.pos.x), y, Math.floor(b.pos.z), ux, uz);
  if (!wa || !wb || wa[0] + wa[1] !== 1 || wb[0] + wb[1] !== 1) return null;
  // Offsets from the middle along a's right; the two stances share it.
  const right = (p) => p.x * -uz + p.z * ux;
  const midOf = (m, w) => right({ x: Math.floor(m.pos.x) + 0.5, z: Math.floor(m.pos.z) + 0.5 }) + (w[0] - w[1]) / 2;
  const mid = midOf(a, wa);
  if (Math.abs(mid - midOf(b, wb)) > 1e-6) return null;
  const oa = right(a.pos) - mid, ob = mid - right(b.pos);
  const need = a.hw + b.hw + SEP_GAP;
  // Both hold the same line: one leaves its wall for the free side, never the
  // one on a plan.
  const leaves = held[0] && held[1] && Math.abs(oa + ob) < need
    ? (a.nav != null ? 1 : b.nav != null ? 0 : (a._peerIdx ?? 0) < (b._peerIdx ?? 0) ? 1 : 0) : -1;
  if (leaves >= 0) held[leaves] = false;
  const side = old?.side ?? (held[0] || held[1] ? Math.sign(held[0] ? oa : ob) || ONEWIDE_SIDE
    : oa + ob < -0.4 ? -1 : ONEWIDE_SIDE);
  const share = (mine, his, i) => (held[i] ? mine : held[1 - i] ? side * need - his : side * need / 2);
  return { passing: false, side, wide: { x: -uz, z: ux, at: mid + share(oa, ob, 0), leaves: leaves === 0 },
    wideB: { x: uz, z: -ux, at: -mid + share(ob, oa, 1), leaves: leaves === 1 } };
}

// Slide toward one's side of a 2-wide while walking on (mover.js), as a
// 1-wide crossing does; the commit's line moves along.
export function keepSide(mob, dt) {
  let w = null, bestD = Infinity;
  for (const [o, rec] of mob._crossings ?? []) {
    const d = Math.hypot(o.pos.x - mob.pos.x, o.pos.z - mob.pos.z);
    if (rec.wide && d < bestD) { bestD = d; w = rec.wide; }
  }
  if (w?.leaves && mob.followLine) (mob._plan ??= { heading: mob.yaw, slow: 1, forced: false }).detach = true;
  if (!w || mob.followLine || mob.nav) return;
  const off = (p) => w.at - (p.x * w.x + p.z * w.z);
  const e = off(mob.pos), step = Math.sign(e) * Math.min(Math.abs(e), (mob.speed ?? 1) * dt * 0.6);
  const x = mob.pos.x + w.x * step, z = mob.pos.z + w.z * step;
  if (!aabbIntersectsSolid(x, mob.pos.y, z, mob.hw, mob.h)) { mob.pos.x = x; mob.pos.z = z; }
  const t = mob.roam?.target;
  if (t && !mob.roam.entry) { const k = off(t); t.x += w.x * k; t.z += w.z * k; }
}

// Does the planner leave this pair alone: they pass, or each keeps its side?
export function crossingPair(mob, o) {
  const rec = mob._crossings?.get(o);
  return rec != null && (rec.passing || rec.wide != null);
}

// One tick of the rules, before any mob moves (forecast.js calls it).
export function prepareCrossings(peers, dt) {
  const before = new Map();
  for (const m of peers) noteInside(m);
  for (const m of peers) if (m._crossings) { before.set(m, m._crossings); m._crossings = null; }
  const done = new Set();
  const pair = (a, b, old) => {
    if (!inPlay(a) || !inPlay(b)) return;
    const rec = meet(a, b, old, dt), side = rec?.passing ? null : meetWide(a, b, old);
    const at = side ? { ...rec, ...side } : rec;
    if (!at) return;
    (a._crossings ??= new Map()).set(b, at);
    (b._crossings ??= new Map()).set(a, { ...at, a: at.b, b: at.a, wide: at.wideB, wideB: at.wide, at: at.at && [at.at[1], at.at[0]] });
  };
  for (const [a, list] of before) {
    for (const [b, old] of list) if (!done.has(b) && peers.includes(b)) pair(a, b, old);
    done.add(a);
  }
  for (const a of peers) {
    for (const b of peers) {
      if (b === a || a._crossings?.has(b) || Math.abs(b.pos.x - a.pos.x) > RANGE || Math.abs(b.pos.z - a.pos.z) > RANGE) continue;
      if (before.get(a)?.has(b) || b._peerIdx < a._peerIdx) continue;
      pair(a, b, null);
    }
  }
}

// Do the two pass through each other now?
export function stepPassing(mob, o) {
  return mob._crossings?.get(o)?.passing === true;
}

// Two passing mobs that end up walking the same way would stay inside each
// other: the one behind walks slower until they are apart.
export function partingPace(mob) {
  const fx = Math.sin(mob.yaw), fz = Math.cos(mob.yaw);
  for (const [o, rec] of mob._crossings ?? []) {
    if (rec.passing && rec.file && (o.pos.x - mob.pos.x) * fx + (o.pos.z - mob.pos.z) * fz > 0) return 0.4;
  }
  return 1;
}

// ... because they cross on steps, not out of a jam?
export const stepCrossing = (mob, o) => mob._crossings?.get(o)?.a != null;

// How crowded is it that way? Mobs ahead within SIGHT, where they will be in a
// second, the near ones and those right on the heading counting most: 0 with
// nobody around.
export function crowding(mob, heading, peers = mob._tickPeers) {
  const hx = Math.sin(heading), hz = Math.cos(heading);
  let sum = 0;
  for (const o of peers ?? []) {
    if (o === mob || !o.alive || Math.abs(o.pos.y - mob.pos.y) > 2) continue;
    if (Math.abs(o.pos.x - mob.pos.x) > SIGHT + 2 || Math.abs(o.pos.z - mob.pos.z) > SIGHT + 2) continue;
    const [cx, cz] = course(o), walk = (o._adv ?? 0) > 0 ? o.speed ?? 0 : 0;
    const dx = o.pos.x + cx * walk - mob.pos.x, dz = o.pos.z + cz * walk - mob.pos.z, d = Math.hypot(dx, dz);
    const on = d > 1e-6 ? (dx * hx + dz * hz) / d : 1;
    if (d < SIGHT && on > 0.5) sum += (1 - d / SIGHT) * (on - 0.5) * 2;
  }
  return sum;
}
// The one rule behind every free choice of direction (open roam, a junction, a
// mouth, a way off a wall): of the choices that are good otherwise, in their
// drawn order, those with clearly fewer mobs that way. Alone, all of them.
export function withRoom(mob, choices, headingOf = (h) => h) {
  if (choices.length < 2) return choices;
  const crowd = choices.map((c) => crowding(mob, headingOf(c)));
  const least = Math.min(...crowd);
  return choices.filter((_, i) => crowd[i] <= least + 0.2);
}

// The far-mob form (farm.js lite tick, no meetings), two rules: stay out of a
// narrow way somebody is coming out of, else pass through each other in it.
export function noteFar(m) {
  m._onewide = m._crossings = null; // meetings of the full tick, over by now
  if (m._liteHop) return;
  const x = Math.floor(m.pos.x), y = Math.floor(m.pos.y + 0.5), z = Math.floor(m.pos.z);
  const dx = Math.round(Math.sin(m.yaw)), dz = Math.round(Math.cos(m.yaw));
  // A way goes on, before or behind; the corner of a field does not.
  m._inWay = narrowCell(m, x, y, z, dx, dz) &&
    [1, -1].some((s) => [0, 1, -1].some((up) => narrowCell(m, x + dx * s, y + up, z + dz * s, dx, dz)));
}
export function comingOutFar(mob, peers) {
  if (!mob.target || insideWay(mob)) return null;
  const here = { x: mob.pos.x, y: Math.floor(mob.pos.y + 0.5), z: mob.pos.z }, to = mob.target;
  const len = Math.hypot(to.x - here.x, to.z - here.z); // the way may climb or go down
  const look = (y) => comingOut(mob, peers, [here, { x: to.x, y, z: to.z }]);
  return look(here.y + len) ?? look(here.y - len);
}
export const passesFar = (mob, o) => (insideWay(mob) || insideWay(o)) && Math.cos(o.yaw - mob.yaw) < -0.3;

// The peers a mob still has to reckon with: everyone but those it passes.
export function peersInWay(mob, peers, skip = stepPassing) {
  if (!mob._crossings || !peers) return peers;
  const out = peers.filter((o) => !skip(mob, o));
  return out.length === peers.length ? peers : out;
}

// Side offset of a crossing body on a stance cell { x, y, z }: what the
// nearest crossing asks for, held inside the cell — a whole half-body where
// the next column carries the feet too, the 1-wide sidestep otherwise. Never
// into a side wall, not even the graze a flat rail allows: a wall under the
// shoulder reads as ground and would hold a descending body up.
export function stepShift(mob, cell) {
  let best = null, bestD = Infinity;
  for (const [o, rec] of mob._crossings ?? []) {
    if (!rec.passing || !rec.a) continue;
    const d = Math.hypot(o.pos.x - mob.pos.x, o.pos.z - mob.pos.z);
    if (d < bestD) { bestD = d; best = rec.a; }
  }
  const mag = best ? Math.hypot(best.x, best.z) : 0;
  if (mag < 1e-3) return null;
  const ux = best.x / mag, uz = best.z / mag;
  const nx = cell.x + Math.round(ux), nz = cell.z + Math.round(uz);
  const room = isSolidCell(nx, cell.y - 1, nz) && columnFree(nx, nz, cell.y, cell.y + Math.ceil(mob.h - 1e-3));
  const fits = (k) => !aabbIntersectsSolid(cell.x + 0.5 + ux * k, cell.y + 0.01, cell.z + 0.5 + uz * k, mob.hw, mob.h);
  let k = Math.min(mag, room ? 0.49 / Math.max(Math.abs(ux), Math.abs(uz)) : PASS_OFF);
  if (!fits(k)) k = Math.min(k, 0.49 - mob.hw);
  return k > 0 && fits(k) ? { x: ux * k, z: uz * k } : null;
}

// C4: the mob standing in the way of a landing at `to` facing (ux, uz), or
// null. A body on its way off the tread no longer counts.
export function treadTaken(mob, to, ux, uz, peers) {
  if (!peers?.length || !narrowStep(mob)) return null;
  for (const o of peers) {
    if (o === mob || !o.alive || Math.abs(o.pos.x - to.x) > 3 || Math.abs(o.pos.z - to.z) > 3) continue;
    if (!probeYOverlap(mob, to.y, o)) continue;
    const pose = o.hop ? { ...o, pos: { x: o.hop.toX, y: o.hop.toY, z: o.hop.toZ } } : o;
    const w = worstPairPenAt(to.x, to.z, ux, uz, mob.hw, mob.nose, mob.tail, pose, 0, 0);
    // Only a body ahead of the feet: one behind or beside is left by hopping.
    if (w && w.pen > CROSS_BUDGET && (pose.pos.x - mob.pos.x) * ux + (pose.pos.z - mob.pos.z) * uz > 0.05) return o;
  }
  return null;
}
