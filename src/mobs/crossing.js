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
import { worstPairPenAt, mobVolumeY, SEP_GAP, CROSS_BUDGET, PASS_OFF, probeYOverlap } from "./collide.js";
import { aabbIntersectsSolid, commitStanceCellY, isSolidCell } from "./step.js";
import { columnFree } from "./stepedge.js";

export const ONEWIDE_SIDE = 1; // the lane-relative side every crossing mob takes
export const GHOST_T = 0.3;    // stillness before a blocked pair passes through (s)
const RANGE = 5;               // centre distance a crossing opens at (m)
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
// Has the mob stayed put since the last tick? Read on positions: a held mob
// (soak dwell, a wait) never reports its advance.
const lastAt = new WeakMap();
function still(m) {
  const p = lastAt.get(m);
  return p != null && Math.hypot(m.pos.x - p.x, m.pos.y - p.y, m.pos.z - p.z) < 1e-4;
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
  // Held until the bodies part — unless a crossing pair now goes the same
  // way: that is a file, and the ordinary spacing pulls the two apart.
  if (old?.passing && pen > 0.02 && !(old.a && dot > 0.7)) return old;
  const sa = onStep(a), sb = onStep(b);
  if (!sa && !sb) return null;
  if (!narrowStep(a) && !narrowStep(b)) return null;
  const facing = ax * dx + az * dz > 0 && bx * dx + bz * dz < 0 && dot < 0.5;
  // A walker beside the flight is ordinary traffic, not in its way.
  const inLine = (sa && sb) || Math.abs(sa ? dx * az - dz * ax : dx * bz - dz * bx) < LINE;
  if (facing && inLine) return { passing: true, ...sides(a, b, ax, az, bx, bz, dot) }; // re-read until they touch
  // Nobody moves and one is in the other's way: a jam, let go.
  const jam = still(a) && still(b)
    && (a._treadWait === b || b._treadWait === a || pen > 0.03);
  if (!jam) return null;
  const stillT = (old?.stillT ?? 0) + dt;
  return { passing: stillT >= GHOST_T, stillT, a: null, b: null };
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
  const side = old?.side ?? (held[0] || held[1] ? Math.sign(held[0] ? oa : ob) || ONEWIDE_SIDE
    : oa + ob < -0.4 ? -1 : ONEWIDE_SIDE);
  const share = (mine, his, i) => (held[i] ? mine : held[1 - i] ? side * need - his : side * need / 2);
  return { passing: false, side, wide: { x: -uz, z: ux, at: mid + share(oa, ob, 0) }, wideB: { x: uz, z: -ux, at: -mid + share(ob, oa, 1) } };
}

// Slide toward one's side of a 2-wide while walking on (mover.js), as a
// 1-wide crossing does; the commit's line moves along.
export function keepSide(mob, dt) {
  let w = null, bestD = Infinity;
  for (const [o, rec] of mob._crossings ?? []) {
    const d = Math.hypot(o.pos.x - mob.pos.x, o.pos.z - mob.pos.z);
    if (rec.wide && d < bestD) { bestD = d; w = rec.wide; }
  }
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
  for (const m of peers) if (m._crossings) { before.set(m, m._crossings); m._crossings = null; }
  const done = new Set();
  const pair = (a, b, old) => {
    if (!inPlay(a) || !inPlay(b)) return;
    const rec = meet(a, b, old, dt) ?? meetWide(a, b, old);
    if (!rec) return;
    (a._crossings ??= new Map()).set(b, rec);
    (b._crossings ??= new Map()).set(a, { ...rec, a: rec.b, b: rec.a, wide: rec.wideB, wideB: rec.wide });
  };
  for (const [a, list] of before) {
    for (const [b, old] of list) if (!done.has(b) && peers.includes(b)) pair(a, b, old);
    done.add(a);
  }
  for (const a of peers) {
    const step = onStep(a);
    for (const b of peers) {
      if (b === a || a._crossings?.has(b) || Math.abs(b.pos.x - a.pos.x) > RANGE || Math.abs(b.pos.z - a.pos.z) > RANGE) continue;
      if (before.get(a)?.has(b) || (!step && (onStep(b) || b._peerIdx < a._peerIdx))) continue;
      pair(a, b, null);
    }
  }
  for (const m of peers) lastAt.set(m, { x: m.pos.x, y: m.pos.y, z: m.pos.z });
}

// Do the two pass through each other now?
export function stepPassing(mob, o) {
  return mob._crossings?.get(o)?.passing === true;
}

// The far-mob form (farm.js lite tick, no meetings): two mobs going opposite
// ways on a narrow way, flat or stairs, pass through each other.
export function passesFar(mob, o) {
  if (Math.hypot(o.pos.x - mob.pos.x, o.pos.z - mob.pos.z) > 3 || Math.cos(o.yaw - mob.yaw) > -0.3) return false;
  const dx = Math.round(Math.sin(mob.yaw)), dz = Math.round(Math.cos(mob.yaw));
  return [mob, o].some((m) => narrowCell(m, Math.floor(m.pos.x), Math.floor(m.pos.y + 0.5), Math.floor(m.pos.z), dx, dz));
}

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
