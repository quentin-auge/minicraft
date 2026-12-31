// Universal progress guarantee (three-free): the last line of defence
// behind every mode's own stall rule. Whatever drives a mob — rail, ride,
// roam, entry, step, swim, a peer hold, a lost plan — a body that has not
// left a small disc for UNSTICK_T (stuck, spinning or shuffling in place),
// or a wider disc for PACE_T (pacing back and forth), or turned two full
// turns inside that wider disc (circling in place), is unstuck: every
// mode state is dropped and an escape commit walks the most open heading,
// with the mode machinery muted until it lands or expires. A repeat trip
// inside REPEAT_T escalates (the previous heading is avoided, peers stop
// vetoing the pick). Displacement is measured in 3D: a column climb or a
// straight fall is progress. Deterministic (no rand draw), so a replay only
// changes where a mob was actually stuck.
import { makeStepOk, dropLane, NO_EXPIRY, aabbIntersectsSolid } from "./step.js";
import { WALL_ALLOW } from "./collide.js";
import { rayDist, normYaw } from "./corridor.js";
import { forfeitEntry } from "./entry.js";
import { FOLLOW_COOL } from "./roam.js";

export const UNSTICK_R = 0.35;   // m: leaving this disc is progress
export const UNSTICK_T = 1.2;    // s: time inside it before unsticking
export const PACE_R = 1.5;       // m: the pacing disc
export const PACE_T = 6.0;       // s: time inside it before unsticking
// rad: heading turned without leaving the pacing disc — a body circling in
// place (a wall ride looping a trough, a pirouette) trips at two full turns.
export const ORBIT_TURN = 4 * Math.PI;
export const ESCAPE_MAX = 3.0;   // m: longest escape stride
// m: a shorter run is no way out — and it must stay past the commit
// arrival radius (roam.js ARRIVE_D), or the escape "arrives" on its first
// tick and the mob stands right where it was.
export const ESCAPE_MIN = 0.75;
export const ESCAPE_SPAN = 3.0;  // s: escape commit time budget
export const REPEAT_T = 6.0;     // s: a new trip this soon escalates
export const DEFER_MAX = 3.0;    // s: a running maneuver holds the trip off this long at most
const HEADINGS = 16;
const RAY_STEP = 0.1;
const PEER_STEP = 0.25;

function ledger(mob) {
  let p = mob._prog;
  if (!p) {
    p = mob._prog = {
      ax: mob.pos.x, ay: mob.pos.y, az: mob.pos.z, at: 0,
      bx: mob.pos.x, bz: mob.pos.z, bt: 0, bturn: 0, yaw: mob.yaw ?? 0,
      since: Infinity, level: 0, lastHeading: null, trips: 0,
    };
  }
  return p;
}

// One tick of the ledger: "stuck", "pace", "orbit" or null.
export function progressTick(mob, dt) {
  const p = ledger(mob);
  p.since += dt;
  const x = mob.pos.x, y = mob.pos.y, z = mob.pos.z;
  const dx = x - p.ax, dy = y - p.ay, dz = z - p.az;
  if (dx * dx + dy * dy + dz * dz > UNSTICK_R * UNSTICK_R) {
    p.ax = x; p.ay = y; p.az = z; p.at = 0;
  } else p.at += dt;
  const yaw = mob.yaw ?? 0;
  const turned = Math.abs(normYaw(yaw - p.yaw));
  p.yaw = yaw;
  const bx = x - p.bx, bz = z - p.bz;
  if (bx * bx + bz * bz > PACE_R * PACE_R || Math.abs(dy) > UNSTICK_R) {
    p.bx = x; p.bz = z; p.bt = 0; p.bturn = 0;
  } else { p.bt += dt; p.bturn += turned; }
  // A recovery maneuver already running (peer turn-away, a live stuck
  // detour commit, a shore hop) owns the moment: the clocks keep counting
  // and trip the tick it ends if it did not help, but never cancel it
  // halfway — up to DEFER_MAX: a maneuver that has not moved the body by
  // then has failed (and a stale flag can never hold the trip off).
  const maneuver = (mob._turnAway ?? 0) > 0 || mob.hop ||
    (mob._detour === true && mob.roam?.mode === "commit" && mob.roam.entry !== true && mob.roam.escape !== true);
  if (maneuver && p.at < DEFER_MAX) return null;
  if (p.at >= UNSTICK_T) return "stuck";
  if (p.bt >= PACE_T) return "pace";
  if (p.bturn >= ORBIT_TURN) return "orbit";
  return null;
}

// A legitimate hold (soak freeze, shaft queue, parked body): the ledger
// re-anchors, so waiting never reads as stuck.
export function holdProgress(mob) {
  const p = ledger(mob);
  p.ax = mob.pos.x; p.ay = mob.pos.y; p.az = mob.pos.z; p.at = 0;
  p.bx = mob.pos.x; p.bz = mob.pos.z; p.bt = 0; p.bturn = 0; p.yaw = mob.yaw ?? 0;
}

// Restart both clocks after a trip was handled.
function rearm(mob) {
  holdProgress(mob);
}

// Most open walkable heading: 16 winds starting from the current facing
// (ties keep the facing), free run measured with the whole body and nose
// at that heading (walls, drops past maxDrop, liquids per the mob's own
// step rule), cut at the first sample a peer blocks when peerBlocked is
// given. A repeat trip penalises the heading that already failed.
export function escapeHeading(mob, supported, floating, peerBlocked = null, avoid = null) {
  // Graze rights: a body parked in the wall graze band (1-wide passing
  // leaves it there) probes with the same shrink its drive walks with,
  // else every heading reads blocked from the first sample.
  const shrink = inGrazeBand(mob) ? WALL_ALLOW : 0;
  let best = null, bestScore = -Infinity;
  // The winds start at the facing; a dry body falls back on the four grid
  // axes (in a one-cell corridor facing a few degrees off its axis every
  // wind reads into the side walls, yet the corridor itself is open). A
  // boxed floater keeps "no heading": its way out is the shore hop.
  const axes = floating ? 0 : 4;
  for (let i = 0; i < HEADINGS + axes; i++) {
    if (i === HEADINGS && best) break;
    const h = i < HEADINGS ? normYaw(mob.yaw + (i * 2 * Math.PI) / HEADINGS) : normYaw((i - HEADINGS) * Math.PI / 2);
    const ok = makeStepOk(mob, supported, floating, mob.nose.along, h, null, shrink);
    const sx = Math.sin(h), sz = Math.cos(h);
    let d = rayDist(mob.pos.x, mob.pos.z, sx, sz, (x, z) => !ok(x, z), ESCAPE_MAX + RAY_STEP, RAY_STEP) - RAY_STEP;
    if (peerBlocked && d > 0) {
      for (let t = PEER_STEP; t <= d + 1e-9; t += PEER_STEP) {
        if (peerBlocked(mob.pos.x + sx * t, mob.pos.z + sz * t)) { d = t - PEER_STEP; break; }
      }
    }
    if (d < ESCAPE_MIN) continue;
    let score = Math.min(d, ESCAPE_MAX) - 0.2 * Math.abs(normYaw(h - mob.yaw)) / Math.PI;
    if (avoid != null && Math.abs(normYaw(h - avoid)) < Math.PI / 3) score -= 2;
    if (score > bestScore) { bestScore = score; best = { heading: h, dist: Math.min(d, ESCAPE_MAX) }; }
  }
  return best;
}

function inGrazeBand(mob) {
  return aabbIntersectsSolid(mob.pos.x, mob.pos.y, mob.pos.z, mob.hw, mob.h) &&
    !aabbIntersectsSolid(mob.pos.x, mob.pos.y, mob.pos.z, Math.max(0.05, mob.hw - WALL_ALLOW), mob.h);
}

// Drop every mode state and commit the escape stride. The commit is a plain
// roam commit with the `escape` marker: the mover mutes rails, touch
// latches, entry draws, crossings, step offers and plan headings while it
// runs (mob._escapeT), so nothing re-captures the mob into the trap it is
// leaving.
// A ghost escape (third trip in a row: a gridlock — three bodies in a
// 1-wide dead end, a scrum in a nook) also walks through peers: the step
// and turn gates ignore them for its span, and the capped separation
// backstop (less than a stride per tick) only slows it. A 1-wide corridor
// cannot hold two bodies abreast, so somebody has to pass through
// somebody — the passing machinery already lets crossing pairs overlap.
export const GHOST_LEVEL = 2;
export function installEscape(mob, esc, ghost = false) {
  dropLane(mob);
  mob.followLine = null; mob.turnHold = 0; mob.noseTurn = null;
  forfeitEntry(mob);
  mob._detour = false; mob._turnAway = 0; mob._peerHold = false; mob._holdTurn = false;
  mob._planHold = null; mob._rebase = false; mob._peerStall = 0; mob.servoStall = 0;
  mob.stuckT = 0;
  const d = Math.max(ESCAPE_MIN, esc.dist);
  const t = { x: mob.pos.x + Math.sin(esc.heading) * d, z: mob.pos.z + Math.cos(esc.heading) * d };
  mob.target = t;
  mob.wanderT = NO_EXPIRY;
  mob.roam = { mode: "commit", heading: esc.heading, target: t, tgt: t, t: 0, span: ESCAPE_SPAN, runT: 0, escape: true, ghost };
  mob.followCool = Math.max(mob.followCool ?? 0, FOLLOW_COOL);
  mob._escapeT = ESCAPE_SPAN;
}

// Handle one trip. ctx: { supported, floating, peerBlocked, navUnstick, hop,
// stepEscape } — stepEscape(mob) installs the generic escape step-up/
// step-down (stairs.js tryEscapeStep) when no datum heading works.
// navUnstick(mob) lets a planned mob resolve the wedge on its own route
// first (arrival, detour around the blocked cell); it returns true when
// handled. hop(mob, dx, dz) tries a shore exit leap (a floater boxed in a
// trough or a pond nook can only leave by hopping out); a floater's exit
// veto is cleared first — a held "ignore the shore" decision is exactly
// what boxes it in. Returns the action taken: "nav", "escape",
// "hop", "step" or "boxed".
export function unstick(mob, trip, ctx) {
  const p = ledger(mob);
  const repeat = p.since < REPEAT_T;
  p.level = repeat ? p.level + 1 : 0;
  p.since = 0;
  p.trips++;
  rearm(mob);
  if (mob.nav && ctx.navUnstick && ctx.navUnstick(mob)) return "nav";
  // A 1-wide body keeps its rail (onewide.js R10): the rail is its escape.
  if (ctx.railEscape && ctx.railEscape(mob, trip)) return "rail";
  // A lone tread has no heading to escape along, only steps (stairs.js).
  if (ctx.leaveTread && ctx.leaveTread(mob)) return "step";
  const avoid = p.level > 0 ? p.lastHeading : null;
  const pick = () => escapeHeading(mob, ctx.supported, ctx.floating, p.level > 1 ? null : ctx.peerBlocked, avoid) ??
    (ctx.peerBlocked ? escapeHeading(mob, ctx.supported, ctx.floating, null, avoid) : null);
  let esc = pick();
  if (!esc && ctx.floating && ctx.hop) {
    for (let i = 0; i < HEADINGS; i++) {
      const h = normYaw(mob.yaw + (i * 2 * Math.PI) / HEADINGS);
      if (ctx.hop(mob, Math.sin(h), Math.cos(h))) {
        mob.yaw = h; mob.yawTarget = h;
        return "hop";
      }
    }
  }
  // Generic escape step: no datum heading exists, but a level change
  // out does (a pit rim, a muret side) — the same preferred step the
  // exposure door takes, installed straight-line first.
  if (!esc && ctx.stepEscape && ctx.stepEscape(mob)) return "step";
  if (!esc) return "boxed";
  p.lastHeading = esc.heading;
  installEscape(mob, esc, p.level >= GHOST_LEVEL);
  return "escape";
}
