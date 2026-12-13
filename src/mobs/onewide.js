// 1-wide rules (three-free). Every 1-wide corridor — closed rail, open
// corridor, maze arm, junction — runs on the same rule set; the mover's
// servo does the walking, this module only decides who meets whom and what
// each meeting allows. It never writes a position.
//
//   R1 rail      a 1-wide cell is a free cell no free 2x2 block contains;
//                a rail is closed when its census finds two dead ends.
//   R2 members   every eligible mob standing on a 1-wide cell, any count.
//   R3 pair path the polyline a meeting is measured on (the closed rail, or
//                the shortest 1-wide path between the two cells, extended).
//   R4 meeting   rail neighbours share one meeting: opposed / closing /
//                swapped / jam signals, open before the noses touch, held
//                until the bodies clear.
//   R5 crossing  an opposed meeting sidesteps, every mob on the same
//                lane-relative side (opposed pairs land on opposite walls).
//   R6 file      a same-direction meeting never sidesteps; the follower
//                paces, and only a jammed file gets the squeeze budget.
//   R7 dead end  closed rails have no mouth: their ends are U-turns (the
//                topology rules in the mover gate on `closed`).
//   R8 yield     a meeting that makes no progress for YIELD_T is a
//                deadlock: the mob whose back is free turns around and walks
//                back; a blocked back passes the yield down its own file.
//   R9 ghost     a pair that touches without progress for GHOST_T stops
//                colliding with each other until it clears: the two pass
//                through each other instead of staying blocked.
//   R10 rail     a member never leaves its rail while stuck: stall releases
//                and unstick escapes flip or re-erect the lane instead.
import { makeCellFree, hasSupport, mobFloatDrive, SERVO_STEP } from "./step.js";
import { worldRevision } from "../core/store.js";
import { normYaw, CARDINALS, dirVec } from "./corridor.js";
import {
  worstPairPenAt, noseReach, SEP_GAP, CROSS_BUDGET, PASS_OFF, PASS_BUDGET, WALL_ALLOW,
  PART_CORE, partRadius,
} from "./collide.js";

const NEIGHBOURS = [[1, 0], [-1, 0], [0, 1], [0, -1]];
const _parts = new Array(9).fill(0);
const _curParts = new Array(9).fill(0);
const CONTACT_PEN = 0.03;
const CLEAR_PEN = 0.02;
const JAM_TIME = 0.1;
// R5: the one lane-relative side every crossing mob takes.
export const ONEWIDE_SIDE = 1;
// R8 tuning: a meeting whose rail gap moves less than YIELD_EPS over
// YIELD_T without swapping is a deadlock; the yield walks back YIELD_BACK
// metres (or until the meeting clears) and gives up after YIELD_MAX_T. A
// yield that has not moved after YIELD_STUCK_T failed, and that mob counts
// as walled in for YIELD_FAIL_T (the yield passes down its file).
export const YIELD_T = 1.0;
export const YIELD_EPS = 0.15;
export const YIELD_BACK = 1.6;
export const YIELD_MAX_T = 3.0;
export const YIELD_STUCK_T = 0.6;
export const YIELD_FAIL_T = 1.5;
// R9: a touching pair with no gap progress for GHOST_T passes through.
export const GHOST_T = 0.3;
export const GHOST_RETRY_T = 0.1;
export const GHOST_MEMORY_T = 2.0;
// R3: pair paths only form between members this close (centre distance).
export const PAIR_RANGE = 4.0;
const PAIR_MAX_CELLS = 10;
const PAIR_EXTEND = 3;
const PATH_DRIFT = 0.75;
const distance = (a, b) => Math.hypot(a.x - b.x, a.z - b.z);
const keyOf = p => p.join(",");
let nextId = 1;
const idOf = m => m._owId ?? (m._owId = nextId++);

// --- R1 ------------------------------------------------------------------

const cellCache = new Map();
let cellRevision = -1;
function freshCaches() {
  if (cellRevision !== worldRevision || cellCache.size > 8192 || midCache.size > 4096) {
    cellCache.clear(); censusCache.clear(); midCache.clear(); cellRevision = worldRevision;
  }
}
function bodyPrefix(mob) { return `${mob.dim}|${mob.pos.y}|${mob.h}|${mob.maxDrop}|`; }

// Cell classifier for one body: "free" walkable for the body (legacy
// legal-drop reading, kept for yield/rail-axis retreats), "one" when no
// FLAT 2x2 block contains it — flat means standable at exactly the
// mob's datum (step.js makeCellFree flat mode), so a wall, a step up
// and a drop of ANY depth all read as flanks: tunnels, trenches,
// muret tops and ledge strips classify alike, with no maxDrop rule in
// the topology. Liquid-blind for float-capable mobs (water at the
// datum reads free, flanks stay solid-only via the detectors).
// Memoized per body shape and world revision.
function makeOnewideCell(mob) {
  freshCaches();
  const prefix = bodyPrefix(mob);
  const free = makeCellFree(mob, true);
  const flat = makeCellFree(mob, true, false, true);
  const freeAt = (x, z) => {
    const k = prefix + "f" + x + "," + z;
    let v = cellCache.get(k);
    if (v === undefined) { v = free(x, z); cellCache.set(k, v); }
    return v;
  };
  const flatAt = (x, z) => {
    const k = prefix + "F" + x + "," + z;
    let v = cellCache.get(k);
    if (v === undefined) { v = flat(x, z); cellCache.set(k, v); }
    return v;
  };
  const oneAt = (x, z) => {
    const k = prefix + "o" + x + "," + z;
    let v = cellCache.get(k);
    if (v !== undefined) return v;
    v = flatAt(x, z);
    if (v) {
      for (const [dx, dz] of [[1, 1], [1, -1], [-1, 1], [-1, -1]]) {
        if (flatAt(x + dx, z) && flatAt(x, z + dz) && flatAt(x + dx, z + dz)) { v = false; break; }
      }
    }
    cellCache.set(k, v);
    return v;
  };
  return { freeAt, flatAt, oneAt };
}

export function isOnewideCell(mob, x, z) {
  return makeOnewideCell(mob).oneAt(x, z);
}

const censusCache = new Map();

// Closed rail census: the connected 1-wide cells around the mob form an
// unbranched chain with two dead ends and no exit (bounded at 128 cells).
export function closedRail(mob) {
  freshCaches();
  const prefix = bodyPrefix(mob);
  const key = prefix + `${Math.floor(mob.pos.x)},${Math.floor(mob.pos.z)}`;
  if (censusCache.has(key)) return censusCache.get(key);
  const rail = discoverRail(mob);
  censusCache.set(key, rail);
  if (rail) for (const p of rail.path) censusCache.set(prefix + `${Math.floor(p.x)},${Math.floor(p.z)}`, rail);
  return rail;
}

function discoverRail(mob) {
  // Census over FLAT 1-wide cells (the R1 predicate at the mob's
  // datum), so a flooded or muret-top strip reads as one rail exactly
  // like a tunnel — level changes break the chain, as before. The
  // chain floods oneAt cells, but an "exit" is any FLAT neighbour
  // (walkable continuation at this level): a mouth opening onto flat
  // ground still exits (2 flat exits at the mouth cell), so open
  // corridors stay open, while a muret-top end (drop beyond, not
  // flat) is a true dead end.
  const pred = makeOnewideCell(mob);
  const start = [Math.floor(mob.pos.x), Math.floor(mob.pos.z)];
  if (!pred.oneAt(...start)) return null;
  const cells = new Map(), queue = [start];
  for (let i = 0; i < queue.length; i++) {
    if (queue.length > 128) return null;
    const p = queue[i], key = keyOf(p);
    if (cells.has(key)) continue;
    const exits = NEIGHBOURS.map(([dx, dz]) => [p[0] + dx, p[1] + dz]).filter(p => pred.flatAt(...p));
    if (exits.length > 2 || exits.length === 0) return null;
    const chain = NEIGHBOURS.map(([dx, dz]) => [p[0] + dx, p[1] + dz]).filter(p => pred.oneAt(...p));
    cells.set(key, chain);
    if (exits.length === 1) cells.get(key).flatEnd = true;
    for (const p of chain) if (!cells.has(keyOf(p))) queue.push(p);
  }
  const ends = [...cells].filter(([, chain]) => chain.flatEnd === true).map(([key]) => key).sort();
  if (ends.length !== 2) return null;
  const path = [];
  let previous = null, current = ends[0];
  while (current != null) {
    const [x, z] = current.split(',').map(Number);
    path.push({ x: x + 0.5, z: z + 0.5 });
    const next = cells.get(current).map(keyOf).find(k => k !== previous);
    previous = current; current = next;
  }
  return { key: `${mob.dim}|${mob.pos.y}|${[...cells.keys()].sort().join('|')}`, path };
}

// --- R3 ------------------------------------------------------------------

// Nearest point on a polyline, optionally restricted to the course-aligned
// segments (a perpendicular arm at a bend says nothing about which way the
// mob means to go). The unrestricted coordinate never jumps at a bend; the
// restricted direction is the mob's INTENDED way (lane axis, else the last
// one it had, else live yaw), so a mob shoved sideways by its peer still
// reads as going its own way.
function nearestOnPath(mob, path, courseAxis = null) {
  let best = Infinity, q = 0, direction = 1;
  const ax = courseAxis == null ? 0 : Math.sin(courseAxis);
  const az = courseAxis == null ? 0 : Math.cos(courseAxis);
  for (let i = 0; i < path.length - 1; i++) {
    const a = path[i], b = path[i + 1], dx = b.x - a.x, dz = b.z - a.z;
    const len2 = dx * dx + dz * dz || 1;
    const dot = courseAxis == null ? 1 : (ax * dx + az * dz) / Math.sqrt(len2);
    if (courseAxis != null && Math.abs(dot) < 0.5) continue;
    const t = Math.max(0, Math.min(1, ((mob.pos.x - a.x) * dx + (mob.pos.z - a.z) * dz) / len2));
    const d = Math.hypot(mob.pos.x - a.x - dx * t, mob.pos.z - a.z - dz * t);
    if (d < best) { best = d; q = i + t; direction = dot >= 0 ? 1 : -1; }
  }
  return { q, direction, d: best };
}

function intendedAxis(mob) {
  return mob.lane?.axis ?? mob._onewide?.axis ?? mob.yaw;
}

// Shortest 1-wide path between two cells (BFS over 1-wide cells, bounded),
// extended past both ends along the corridor so a crossing pair stays on it
// after the swap. At a junction the extension follows the arm the mob's
// intended axis points into.
const midCache = new Map();
function pairPathBetween(a, b, cells) {
  const sa = [Math.floor(a.pos.x), Math.floor(a.pos.z)];
  const sb = [Math.floor(b.pos.x), Math.floor(b.pos.z)];
  if (!cells.oneAt(...sa) || !cells.oneAt(...sb)) return null;
  const ck = bodyPrefix(a) + keyOf(sa) + "|" + keyOf(sb);
  let mid = midCache.get(ck);
  if (mid === undefined) { mid = midPath(sa, sb, cells); midCache.set(ck, mid); }
  if (!mid) return null;
  return extendPath(mid, a, b, cells);
}

function midPath(sa, sb, cells) {
  const prev = new Map([[keyOf(sa), null]]);
  const queue = [sa];
  let found = keyOf(sa) === keyOf(sb);
  for (let i = 0; i < queue.length && !found; i++) {
    const p = queue[i];
    if (queue.length > 4 * PAIR_MAX_CELLS * PAIR_MAX_CELLS) break;
    for (const [dx, dz] of NEIGHBOURS) {
      const n = [p[0] + dx, p[1] + dz], k = keyOf(n);
      if (prev.has(k) || !cells.oneAt(...n)) continue;
      if (Math.abs(n[0] - sa[0]) + Math.abs(n[1] - sa[1]) > PAIR_MAX_CELLS) continue;
      prev.set(k, p);
      if (k === keyOf(sb)) { found = true; break; }
      queue.push(n);
    }
  }
  if (!found) return null;
  const mid = [];
  for (let p = sb; p; p = prev.get(keyOf(p))) mid.unshift(p);
  return mid.length > PAIR_MAX_CELLS + 1 ? null : mid;
}

function extendPath(mid, a, b, cells) {
  const extend = (end, before, mob) => {
    const out = [];
    let cur = end, back = before;
    for (let i = 0; i < PAIR_EXTEND; i++) {
      const opts = NEIGHBOURS.map(([dx, dz]) => [cur[0] + dx, cur[1] + dz])
        .filter(n => cells.oneAt(...n) && (!back || keyOf(n) !== keyOf(back)) &&
          !mid.some(m => keyOf(m) === keyOf(n)) && !out.some(m => keyOf(m) === keyOf(n)));
      if (!opts.length) break;
      // A junction (or a shared cell with no direction yet): the arm the
      // mob's intended axis points into leads.
      let pick = opts[0];
      if (opts.length > 1 || !back) {
        const [ix, iz] = dirVec(intendedAxis(mob));
        const score = n => (n[0] - cur[0]) * ix + (n[1] - cur[1]) * iz;
        pick = opts.reduce((best, n) => (score(n) > score(best) ? n : best));
      }
      out.push(pick); back = cur; cur = pick;
    }
    return out;
  };
  const head = extend(mid[0], mid[1] ?? null, a).reverse();
  const tail = extend(mid[mid.length - 1], mid[mid.length - 2] ?? null, b);
  return [...head, ...mid, ...tail].map(([x, z]) => ({ x: x + 0.5, z: z + 0.5 }));
}

// --- R2 + R4 ---------------------------------------------------------------

// A live meeting owns its pair: gates, exemptions and the sidestep.
function owned(m, o) {
  return m.active && o.alive;
}

// R9: is the pair ghosting (a stuck meeting passing through)?
export function onewideGhost(mob, o) {
  const m = mob._onewide?.meetings.get(o);
  return !!(m && m.active && m.ghost && o.alive);
}

export function onewidePeers(mob) {
  const ctx = mob._onewide;
  if (!ctx) return EMPTY;
  const out = [];
  for (const [peer, m] of ctx.meetings) if (owned(m, peer)) out.push(peer);
  return out;
}
const EMPTY = [];

export function isOnewidePeer(mob, o) {
  const m = mob._onewide?.meetings.get(o);
  return !!(m && owned(m, o));
}

export function onewideMeeting(mob, o) {
  return mob._onewide?.meetings.get(o) ?? null;
}

function releasePassing(mob) {
  mob._passT = 0; mob._passPeer = null; mob._passPreT = 0; mob._passAge = 0;
  if (mob._lineOff) mob._passSettle = 0.15;
}

function eligible(m) {
  // Floating counts as supported: a floater rides its surface like dry
  // ground rides soil, so rails, meetings and yields run afloat too.
  // Non-floaters keep the dry support rule (water stays a wall for them).
  const held = hasSupport(m.pos.x, m.pos.y, m.pos.z, m.hw) || mobFloatDrive(m);
  return m.alive && !m._carried && !m._riding && !m._blast &&
    m.speed > 0 && m.hw < 0.5 && held;
}

// One tick of the rules, before any mob moves (forecast.js calls it).
export function prepareOnewide(peers, dt) {
  const previous = new Map(peers.map(m => [m, m._onewide]));
  const members = [];
  for (const mob of peers) {
    mob._onewide = null;
    if (!eligible(mob)) continue;
    const cells = makeOnewideCell(mob);
    const cx = Math.floor(mob.pos.x), cz = Math.floor(mob.pos.z);
    if (!cells.oneAt(cx, cz)) continue;
    const rail = closedRail(mob);
    const was = previous.get(mob);
    mob._onewide = {
      key: rail ? rail.key : null, closed: !!rail, path: rail ? rail.path : null,
      meetings: new Map(), axis: mob.lane?.axis ?? was?.axis ?? mob.yaw,
      side: ONEWIDE_SIDE, yieldT: was?.yieldT ?? 0,
      yieldFrom: was?.yieldFrom ?? null, yieldStart: was?.yieldStart ?? null,
      yieldFlip: was?.yieldFlip ?? false, yieldAxis: was?.yieldAxis ?? null, yieldAge: was?.yieldAge ?? 0,
      yieldFailT: was?.yieldFailT ?? 0,
      yields: was?.yields ?? 0, cells,
    };
    members.push(mob);
  }
  // The closed-rail topology (R7) belongs to rails that hold a meeting's
  // worth of mobs: a lone mob keeps its ordinary servo (a ledge ending in a
  // pond pit reads as a closed rail, and the dead-end rules would walk it in).
  const onRail = new Map();
  for (const mob of members) if (mob._onewide.key) onRail.set(mob._onewide.key, (onRail.get(mob._onewide.key) ?? 0) + 1);
  for (const mob of members) {
    const ctx = mob._onewide;
    if (ctx.key && onRail.get(ctx.key) < 2) { ctx.closed = false; ctx.key = null; ctx.path = null; }
    // A closed rail has no outside mouth or wall-follow destination.
    if (ctx.closed && !previous.get(mob)?.closed) { mob.followLine = null; if (mob.roam?.entry) mob.roam = null; }
  }
  // Candidate pairs: members close enough to meet, same level.
  const pairs = [];
  for (let i = 0; i < members.length; i++) for (let j = i + 1; j < members.length; j++) {
    const a0 = members[i], b0 = members[j];
    if (Math.abs(a0.pos.y - b0.pos.y) > 0.5) continue;
    if (distance(a0.pos, b0.pos) > PAIR_RANGE) continue;
    const [a, b] = idOf(a0) < idOf(b0) ? [a0, b0] : [b0, a0];
    const old = previous.get(a)?.meetings.get(b) ?? null;
    const sameRail = a._onewide.key != null && a._onewide.key === b._onewide.key;
    let path = sameRail ? a._onewide.path : null;
    if (!path) {
      path = old?.path && !old.railPath && old.rev === worldRevision &&
        nearestOnPath(a, old.path).d < PATH_DRIFT && nearestOnPath(b, old.path).d < PATH_DRIFT
        ? old.path : pairPathBetween(a, b, a._onewide.cells);
      if (!path) continue;
      // A rebuilt path keeps the old orientation (readings stay continuous).
      if (old?.path && path !== old.path && !old.railPath &&
        distance(path[0], old.path[0]) > distance(path[path.length - 1], old.path[0])) path = path.slice().reverse();
    }
    pairs.push({ a, b, path, sameRail, old });
  }
  // Neighbours only (R3): no third occupant projects strictly between the
  // pair on its path. Live meetings survive until they clear (the order
  // flickers at the swap, where the squeeze is deepest).
  for (const p of pairs) {
    const qa = nearestOnPath(p.a, p.path).q, qb = nearestOnPath(p.b, p.path).q;
    const lo = Math.min(qa, qb), hi = Math.max(qa, qb);
    p.blockedBetween = false;
    for (const o of peers) {
      if (o === p.a || o === p.b || !o.alive || Math.abs(o.pos.y - p.a.pos.y) > 0.5) continue;
      const n = nearestOnPath(o, p.path);
      if (n.d < 0.5 && n.q > lo + 0.05 && n.q < hi - 0.05) { p.blockedBetween = true; break; }
    }
  }
  for (const p of pairs) {
    if (p.blockedBetween && !p.old?.active) continue;
    const meeting = updateMeeting(p, dt);
    p.a._onewide.meetings.set(p.b, meeting);
    p.b._onewide.meetings.set(p.a, meeting);
  }
  // A mob that left the rails drops its window with the context.
  for (const mob of peers) if (previous.get(mob) && !mob._onewide) releasePassing(mob);
  updateYields(members, dt);
}

function updateMeeting({ a, b, path, sameRail, old }, dt) {
  const meeting = old && old.railPath === sameRail ? old : { active: false };
  meeting.a = a; meeting.b = b; meeting.path = path; meeting.railPath = sameRail;
  meeting.rev = worldRevision;
  const pa = nearestOnPath(a, path, intendedAxis(a)), pb = nearestOnPath(b, path, intendedAxis(b));
  const pen = worstPairPenAt(a.pos.x, a.pos.z, Math.sin(a.yaw), Math.cos(a.yaw),
    a.hw, a.nose, a.tail, b, 0, 1)?.pen ?? 0;
  // Bend-continuous coordinate (no course filter), memoized per meeting:
  // a delta against another path would read as a closing pair.
  const qa = nearestOnPath(a, path).q, qb = nearestOnPath(b, path).q;
  const dqa = meeting.qa != null && meeting.qPath === path ? qa - meeting.qa : 0;
  const dqb = meeting.qb != null && meeting.qPath === path ? qb - meeting.qb : 0;
  meeting.qa = qa; meeting.qb = qb; meeting.qPath = path;
  const gap = Math.abs(qb - qa);
  meeting.gap = gap; meeting.pen = pen;
  // opposed = intended courses opposite (latched while active); closing =
  // the gap really shrinks; swapped = the order inverted against the
  // meeting's own baseline.
  const opposed = pa.direction !== pb.direction;
  const closing = (qb - qa) * (dqb - dqa) < 0;
  meeting.closing = closing;
  // Approaching = facing each other (opposed, each heading toward the
  // other) or the gap really shrinking. Two opposed bodies walking apart
  // after their swap are not approaching: the meeting clears behind them.
  const facing = opposed && pa.direction * Math.sign(qb - qa) > 0;
  const approaching = facing || closing;
  meeting.crossing = meeting.active ? (meeting.crossing || opposed) : opposed;
  if (meeting.active) meeting.swapped = meeting.order !== 0 && Math.sign(qb - qa) !== meeting.order;
  const turning = [a, b].some(m => m.noseTurn || (m.lane &&
    Math.abs(normYaw(m.yaw - m.lane.axis)) > Math.PI / 2));
  // A pair that touches and stops is jammed whatever its geometry.
  const blocked = pen > CONTACT_PEN && [a, b].every(m =>
    (m._adv ?? m.speed * SERVO_STEP) < m.speed * Math.min(dt, SERVO_STEP) * 0.1);
  meeting.jamT = blocked ? (meeting.jamT ?? 0) + dt : 0;
  const reach = noseReach(a) + noseReach(b);
  // Opens BEFORE the noses meet: the sidestep needs ticks to ramp out.
  const near = gap < reach + 0.8 || pen > CONTACT_PEN;
  if (!meeting.active && near && (approaching || turning || meeting.jamT > JAM_TIME) &&
    (pen > CONTACT_PEN || gap < reach + SEP_GAP)) {
    meeting.active = true;
    meeting.order = Math.sign(qb - qa);
    meeting.swapped = false;
    meeting.stillT = 0; meeting.stillGap = gap; meeting.wasSwapped = false;
    meeting.openT = 0;
  }
  // Held until the bodies really clear (a crossing passes THROUGH: the
  // penetration dips to zero at the swap).
  const bodyClear = a.hw + b.hw + SEP_GAP + 0.3;
  if (meeting.active && !approaching && !turning && pen < CLEAR_PEN && gap > bodyClear) {
    meeting.active = false; meeting.crossing = false; meeting.ghost = false;
  }
  // R8 progress clock: the gap must move (or the pair swap) to count.
  if (meeting.active) {
    meeting.openT = (meeting.openT ?? 0) + dt;
    // Progress = the gap really moved, or the pair just swapped (once, at
    // the swap: a swapped pair wedged side by side is not progressing).
    const justSwapped = meeting.swapped && !meeting.wasSwapped;
    meeting.wasSwapped = meeting.swapped;
    if (justSwapped || Math.abs(gap - (meeting.stillGap ?? gap)) > YIELD_EPS) {
      meeting.stillT = 0; meeting.stillGap = gap;
    } else meeting.stillT = (meeting.stillT ?? 0) + dt;
    // R9: touching without progress — the pair stops colliding until the
    // bodies part; a fresh jam ghosts again after another GHOST_T.
    // A pair that ghosted moments ago is still the same knot: it re-ghosts
    // at the short delay (GHOST_RETRY_T within GHOST_MEMORY_T).
    meeting.sinceGhost = (meeting.sinceGhost ?? Infinity) + dt;
    const delay = meeting.sinceGhost < GHOST_MEMORY_T ? GHOST_RETRY_T : GHOST_T;
    if (!meeting.ghost && pen > CONTACT_PEN && meeting.stillT >= delay) {
      meeting.ghost = true; meeting.ghosts = (meeting.ghosts ?? 0) + 1;
    } else if (meeting.ghost && pen < CLEAR_PEN) {
      meeting.ghost = false; meeting.stillT = 0; meeting.stillGap = gap; meeting.sinceGhost = 0;
    }
  } else { meeting.stillT = 0; meeting.stillGap = gap; meeting.ghost = false; }
  return meeting;
}

// --- R8 --------------------------------------------------------------------

// The way a yielder walks back: the open cardinal (from its own cell) that
// points most away from the peer it yields to — at a corner that is the
// other arm, not the reverse of its lane. Null when the only open way
// leads into the peer, or another live peer sits on it within a body
// length (that peer has to move first: the cascade).
function yieldHeading(mob, from) {
  const ctx = mob._onewide;
  const cx = Math.floor(mob.pos.x), cz = Math.floor(mob.pos.z);
  let ax = mob.pos.x - from.pos.x, az = mob.pos.z - from.pos.z;
  const len = Math.hypot(ax, az);
  if (len > 1e-6) { ax /= len; az /= len; } else { [ax, az] = dirVec(intendedAxis(mob)).map(v => -v); }
  let best = null, bestDot = -0.3;
  for (const d of CARDINALS) {
    const [dx, dz] = dirVec(d);
    if (!ctx.cells.freeAt(cx + Math.round(dx), cz + Math.round(dz))) continue;
    const dot = dx * ax + dz * az;
    if (dot > bestDot) { bestDot = dot; best = d; }
  }
  if (best == null) return null;
  const [hx, hz] = dirVec(best);
  for (const [o, m] of ctx.meetings) {
    if (o === from || !m.active) continue;
    const ox = o.pos.x - mob.pos.x, oz = o.pos.z - mob.pos.z;
    if (ox * hx + oz * hz > 0 && Math.hypot(ox, oz) < mob.hw + o.hw + 1.0) return null;
  }
  return best;
}

// Walk down the file behind `side` (away from `blocker`) until a member
// with an open way back is found: that one yields first, and the chain
// unwinds from its end. Null when the whole file is walled in.
function fileYielder(side, blocker) {
  let prev = blocker, cur = side;
  for (let k = 0; k < 8; k++) {
    if (!cur._onewide || cur._onewide.yieldT > 0) return null;
    // A mob whose last yield could not move counts as walled in for a
    // while: the yield passes on down the file instead of retrying it.
    if (!(cur._onewide.yieldFailT > 0) && yieldHeading(cur, prev) != null) return { y: cur, from: prev, depth: k };
    let next = null;
    for (const [p, mm] of cur._onewide.meetings) if (p !== prev && mm.active && p.alive) { next = p; break; }
    if (!next) return null;
    prev = cur; cur = next;
  }
  return null;
}

// Deadlocked meetings pick a yielder: the side with an open way back (the
// higher stable id when both have one); with both blocked, the yield passes
// down a file (cascade). A yield that cannot move ends as a failure, and two
// failures hand the wedge to the progress ledger (onewideHolds).
function updateYields(members, dt) {
  for (const mob of members) {
    const ctx = mob._onewide;
    ctx.yieldFailT = Math.max(0, (ctx.yieldFailT ?? 0) - dt);
    if (!(ctx.yieldT > 0)) { ctx.yieldFrom = null; continue; }
    ctx.yieldT = Math.max(0, ctx.yieldT - dt);
    ctx.yieldAge = (ctx.yieldAge ?? 0) + dt;
    const s = ctx.yieldStart;
    const moved = s ? Math.hypot(mob.pos.x - s.x, mob.pos.z - s.z) : 0;
    const cleared = !ctx.yieldFrom?.alive || !ctx.meetings.get(ctx.yieldFrom)?.active;
    const failed = ctx.yieldAge > YIELD_STUCK_T && moved < 0.1;
    if (moved > YIELD_BACK || cleared || failed) {
      ctx.yieldT = 0; ctx.yieldFrom = null;
      if (failed) ctx.yieldFailT = YIELD_FAIL_T;
    }
  }
  const seen = new Set();
  for (const mob of members) {
    for (const [, m] of mob._onewide.meetings) {
      if (seen.has(m)) continue;
      seen.add(m);
      if (!m.active || m.stillT < YIELD_T) continue;
      const { a, b } = m;
      if (a._onewide.yieldT > 0 || b._onewide?.yieldT > 0) continue;
      const da = fileYielder(a, b), db = fileYielder(b, a);
      let pick = null;
      if (da?.depth === 0 && db?.depth === 0) pick = idOf(a) > idOf(b) ? da : db;
      else pick = [da, db].filter(Boolean).sort((p, q) => p.depth - q.depth)[0] ?? null;
      if (!pick) { m.impossibleT = (m.impossibleT ?? 0) + dt; continue; }
      startYield(pick.y, pick.from);
      m.stillT = 0;
      if (pick.depth === 0) m.yields = (m.yields ?? 0) + 1;
      else m.cascades = (m.cascades ?? 0) + 1;
    }
  }
}

function startYield(mob, from) {
  const ctx = mob._onewide;
  ctx.yieldT = YIELD_MAX_T; ctx.yieldFrom = from; ctx.yieldStart = { x: mob.pos.x, z: mob.pos.z };
  ctx.yieldAxis = yieldHeading(mob, from);
  ctx.yieldFlip = true; ctx.yieldAge = 0;
  ctx.yields = (ctx.yields ?? 0) + 1;
}

// Is the mob yielding (R8)? Returns the peer it walks away from, or null.
export function onewideYield(mob) {
  const ctx = mob._onewide;
  return ctx && ctx.yieldT > 0 && ctx.yieldFrom ? ctx.yieldFrom : null;
}

// --- R5 / R6 gates -----------------------------------------------------------

export function onewideSide(mob) {
  return mob._onewide ? mob._onewide.side : 1;
}

// Is a crossing sidestep engaged for this mob? Returns the nearest engaged
// crossing peer (the one the window follows), or null. The offset belongs to
// a crossing alone and rides the approach: up while the pair close, down
// once swapped and the bodies clear.
export function onewideCrossingPeer(mob) {
  const ctx = mob._onewide;
  if (!ctx) return null;
  let best = null, bestD = Infinity;
  for (const [o, m] of ctx.meetings) {
    if (!owned(m, o) || !m.crossing) continue;
    const d = distance(mob.pos, o.pos);
    const cleared = d > mob.hw + o.hw + SEP_GAP + 0.3;
    if (m.swapped && !m.closing && cleared) continue;
    if (d < bestD) { bestD = d; best = o; }
  }
  return best;
}

// Pose gate against every active peer. A one-cell corridor is narrower than
// two bodies, so a crossing must overlap: every part pair may reach full
// disc coincidence (their own radii plus the gap) while the cores stay
// inside the corridor fit. A file only gets that squeeze while jammed (R6).
export function onewidePoseOk(mob, x, z, yaw, recover = true, deep = false) {
  const ctx = mob._onewide;
  if (!ctx) return true;
  for (const [peer, meeting] of ctx.meetings) {
    if (!owned(meeting, peer)) continue;
    if (!pairPoseOk(mob, peer, meeting, x, z, yaw, recover, deep)) return false;
  }
  return true;
}

function pairPoseOk(mob, peer, meeting, x, z, yaw, recover, deep) {
  if (meeting.ghost) return true;
  const parts = _parts, curParts = _curParts;
  parts.fill(0); curParts.fill(0);
  worstPairPenAt(x, z, Math.sin(yaw), Math.cos(yaw), mob.hw, mob.nose, mob.tail, peer, 0, 1, parts);
  worstPairPenAt(mob.pos.x, mob.pos.z, Math.sin(mob.yaw), Math.cos(mob.yaw),
    mob.hw, mob.nose, mob.tail, peer, 0, 1, curParts);
  const core = mob.hw + peer.hw + SEP_GAP - distance({ x, z }, peer.pos);
  const curCore = mob.hw + peer.hw + SEP_GAP - distance(mob.pos, peer.pos);
  const turning = mob.noseTurn || peer.noseTurn ||
    Math.abs(normYaw(yaw - (mob.lane?.axis ?? yaw))) > 0.3 ||
    Math.abs(normYaw(peer.yaw - (peer.lane?.axis ?? peer.yaw))) > 0.3;
  const offset = m => Math.min(PASS_OFF, 0.5 - m.hw + WALL_ALLOW - 0.001);
  const coreBudget = Math.max(PASS_BUDGET - SEP_GAP,
    mob.hw + peer.hw + SEP_GAP - (offset(mob) + offset(peer)) / Math.SQRT2);
  const budget = Math.max(coreBudget, turning ? PASS_BUDGET + CROSS_BUDGET : PASS_BUDGET);
  // The squeeze is a slide past along one axis. Partners on perpendicular
  // arms (a junction T-bone) keep the passing budget: a head would sweep
  // through a flank there, and a wedged corner ghosts through instead (R9).
  const collinear = Math.abs(Math.sin(intendedAxis(mob) - intendedAxis(peer))) < 0.3;
  const squeeze = deep && collinear && (meeting.crossing || meeting.jamT > JAM_TIME);
  for (let ai = 0; ai < 3; ai++) for (let bi = 0; bi < 3; bi++) {
    if (ai === PART_CORE && bi === PART_CORE) continue;
    const k = ai * 3 + bi;
    const ceiling = squeeze
      ? Math.max(budget, partRadius(mob, ai) + partRadius(peer, bi) + SEP_GAP) : budget;
    if (parts[k] > Math.max(ceiling, recover ? curParts[k] : 0) + 1e-9) return false;
  }
  return core <= Math.max(coreBudget, recover ? curCore : 0) + 1e-9;
}

// Closed-rail exits (R7): the FLAT neighbours of the mob's cell
// (liquid-blind, like the census) — a drop of any depth reads walled,
// so a muret-top rail's opens run only along the top.
export function onewideSense(mob) {
  if (!mob._onewide?.closed) return null;
  const free = makeCellFree(mob, true, false, true), cx = Math.floor(mob.pos.x), cz = Math.floor(mob.pos.z);
  const opens = CARDINALS.filter(d => { const [x, z] = dirVec(d); return free(cx + x, cz + z); });
  return { opens, walled: CARDINALS.filter(d => !opens.includes(d)) };
}

// Does the 1-wide rule set own this mob's meetings (a closed rail, or any
// live meeting)? Off-rail pairs and open members with no meeting keep the
// mover's anticipation window.
export function onewideOwns(mob) {
  const ctx = mob._onewide;
  if (!ctx) return false;
  if (ctx.closed) return true;
  for (const [o, m] of ctx.meetings) if (owned(m, o)) return true;
  return false;
}

// A running yield is the progress rule at work: the generic ledger
// (unstick.js) re-anchors meanwhile. A yield that cannot move ends on its
// own (YIELD_STUCK_T), so the ledger never waits on a dead one.
export function onewideHolds(mob) {
  return onewideYield(mob) != null;
}

// Live meeting state behind the step doors (stairs.js exposure/escape and
// the mover's rail-stall witness — one owner, never re-derived): live =
// a running yield or any active meeting; stuckLong = a meeting open past
// the caller's threshold without clearing.
export function onewideMeetingLive(mob, stuckLongT = Infinity) {
  const ctx = mob._onewide;
  if (!ctx) return { live: false, stuckLong: false };
  let live = (ctx.yieldT ?? 0) > 0, stuckLong = false;
  for (const [peer, m] of ctx.meetings ?? []) {
    if (m?.active && peer?.alive) {
      live = true;
      if ((m.openT ?? 0) > stuckLongT) stuckLong = true;
    }
  }
  return { live, stuckLong };
}

// R10: the rail a stuck member takes back — the open cardinal from its own
// cell nearest its facing (a body in a 1-wide always has one, unless walled
// in on four sides). Null for a non-member.
export function onewideRailAxis(mob) {
  const ctx = mob._onewide;
  if (!ctx) return null;
  const cx = Math.floor(mob.pos.x), cz = Math.floor(mob.pos.z);
  let best = null, bestErr = Infinity;
  for (const d of CARDINALS) {
    const [dx, dz] = dirVec(d);
    if (!ctx.cells.freeAt(cx + Math.round(dx), cz + Math.round(dz))) continue;
    const err = Math.abs(normYaw(d - mob.yaw));
    if (err < bestErr) { bestErr = err; best = d; }
  }
  return best;
}
