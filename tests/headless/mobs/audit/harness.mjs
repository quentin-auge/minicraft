// Mob locomotion audit harness (three-free, headless): runs the REAL farm
// tick (planGroup → tickFarmMob × N → separateFarmMobs, exactly the order of
// farm.js tickFarmMobs) on scripted scenes and instruments every mob every
// tick: stutter (stop-go hiccups, yaw wobble, back-and-forth jitter, snaps),
// blocking (stuck, pacing, spinning episodes), collisions (wall and peer
// penetration), mode transitions (matrix + flaps) and tick cost.
import { KINDS } from "../kinds.mjs";
import { registerMobType } from "../../../../src/mobs/registry.js";
import { LIVESTOCK_SPECS, specCircles } from "../../../../src/mobs/livestock.js";
import {
  FARM_WALK, PICK_COMFORT, tickFarmMob, separateFarmMobs, pickStride, worstPairPen,
} from "../../../../src/mobs/mover.js";
import { planGroup } from "../../../../src/mobs/forecast.js";
import { buildMobGrid } from "../../../../src/mobs/grid.js";
import { clearEntryClaims } from "../../../../src/mobs/entry.js";
import { strideTarget, aabbIntersectsSolid, hasSupport, liquidSurface } from "../../../../src/mobs/step.js";
import { normYaw } from "../../../../src/mobs/corridor.js";
import { worstPairPenAt, SEP_GAP, peerYOverlap } from "../../../../src/mobs/collide.js";
import { mobMode } from "../../../../src/mobs/modes.js";
import { isStepCommit, stepBeforeTakeoff } from "../../../../src/mobs/stairs.js";
import { isOnewideCell } from "../../../../src/mobs/onewide.js";
import { stepPassing } from "../../../../src/mobs/encounter.js";

// Every eligible kind (the shared KINDS roster, tests/headless/mobs/kinds.mjs)
// gets the harness stub registration (capabilities only — makeFarmMob
// below builds the duck-typed body), so a new farm kind rides the
// audit rigs with no harness edit.
for (const kind of KINDS) {
  registerMobType({ key: kind, capabilities: { walk: true, float: true, grabbable: true } });
}

export function mulberry32(a) {
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export const pickTarget = pickStride; // farm.js's

// Same shape as farm.js makeFarmMob, minus the THREE root.
export function makeFarmMob(kind, x, y, z, yaw, seed) {
  const spec = LIVESTOCK_SPECS[kind];
  const shape = specCircles(spec);
  const rand = mulberry32(seed);
  const mob = {
    type: kind, dim: "over", pos: { x, y, z }, vel: { x: 0, y: 0, z: 0 },
    hw: shape.hw, h: shape.h, nose: shape.nose, tail: shape.tail,
    grabR: shape.grabR, grabH: shape.grabH,
    grabSide: shape.grabSide, grabFront: shape.grabFront, grabBack: shape.grabBack,
    maxDrop: spec.drop ?? 1, stepUp: spec.stepUp ?? 0, alive: true, root: null,
    yaw, yawTarget: yaw, target: null, wanderT: 1 + rand() * 3,
    legPhase: rand() * Math.PI * 2, speed: FARM_WALK, rand,
    stuckT: 0, lastX: x, lastZ: z, fallFrom: y, lane: null, servoStall: 0,
    blendFrom: null, blendT: 0, roam: null, followLine: null, followCool: 0,
    turnHold: 0,
    entryScanT: 0, jrng: null, stepRng: null, stepping: false,
    wallFollow: false, oneWide: false, tunnelPass: false, inPassage: false, passage: null,
    entryCoolT: 0, entryCoolKey: null,
  };
  mob.target = pickTarget(mob, rand);
  return mob;
}

// One farm tick, farm.js order: blast flyers solo, the rest with peers,
// then the separation backstop.
export function farmTick(mobs, dt, hooks = null) {
  const buf = [], flyers = [];
  for (const m of mobs) {
    if (!m.alive) continue;
    if (m._blast) { flyers.push(m); continue; }
    m._peerIdx = buf.length;
    buf.push(m);
  }
  const grid = buildMobGrid(buf, 3);
  planGroup(buf, dt, grid);
  for (const m of flyers) tickFarmMob(m, dt, pickTarget, m.rand);
  for (const m of buf) {
    hooks?.before?.(m);
    tickFarmMob(m, dt, pickTarget, m.rand, buf, grid);
  }
  if (buf.length > 1) separateFarmMobs(buf, grid);
}

// --- metrics -------------------------------------------------------------

const MOVE_FRAC = 0.5;    // moving: > 50% of the nominal stride
const STOP_FRAC = 0.1;    // stopped: < 10% of the nominal stride
const HICCUP_MAX = 0.25;  // a stop shorter than this between two runs is a hiccup
const WOBBLE_RATE = 0.6;  // rad/s: yaw rate counted as a real turn
const WOBBLE_GAP = 0.4;   // s: two turn reversals closer than this wobble
const WOBBLE_AMP = 0.12;  // rad: ...when the swing between them is visible (~7°)
const STUCK_WIN = 1.5;    // s: window for the stuck test
const STUCK_NET = 0.15;   // m: net displacement under this over the window
const STUCK_PATH = 0.6;   // m: path length under this over the window
const PACE_WIN = 3.0;     // s: window for the pacing (back-and-forth) test
const PACE_PATH = 1.5;    // m: walked at least this much...
const PACE_NET = 0.35;    // m: ...but ended this close to the start
const SPIN_WIN = 2.0;     // s
const SPIN_TURN = 2 * Math.PI;
const FLAP_MAX = 0.25;    // s: A→B→A with B shorter than this is a flap
const WALL_TOL = 0.12;    // m: body overlap with rock tolerated (WALL_ALLOW graze rights + epsilon)
const CORE_TOL = 0.05;    // m: real core-core overlap tolerated (bodies merging)
const PART_TOL = 0.2;     // m: real overlap of any part pair tolerated (heads, tails)
const AVOID_T = 3;        // s: an overlap was avoidable when one of the two still
const AVOID_R = 6;        // m: stood on open ground this lately, this close to the other

function newTrack(mob) {
  return {
    mob, t: 0,
    hist: [],               // ring of {t, x, z, yaw, path, turn}
    path: 0, turn: 0,
    moving: null, stopRun: 0, lastRun: null,
    hiccups: 0, wobbles: 0, lastRev: -1, lastRate: 0, flips: 0, lastD: null,
    snaps: 0, vsnaps: 0,
    stuck: null, stuckEps: [], pace: null, paceEps: [], spin: null, spinEps: [],
    mode: null, modeT: 0, prevMode: null, prevModeDur: 0, modeTime: {}, modeChanges: 0,
    wallTicks: 0, wallMax: 0,
  };
}

export function createAudit(name, mobs, opts = {}) {
  return {
    name, mobs, dt: opts.dt ?? 1 / 60,
    tracks: mobs.map(newTrack),
    trans: new Map(), flaps: new Map(), byMode: {},
    coreTicks: 0, coreMax: 0, partTicks: 0, partMax: 0, solidCoreMax: 0,
    // Crowd shape: worst pile-up (bodies within 2 m, volumes
    // overlapping) and mean nearest-neighbour distance — dispersion
    // reads here (high pile / low nn = converging on one spot).
    pileMax: 0, nnSum: 0, nnN: 0,
    // Bodies really intersecting: pair-seconds, how often a pair starts to,
    // and how many of those starts were avoidable (AVOID_T, AVOID_R).
    overlapS: 0, overlaps: 0, avoidable: 0, pairs: new Map(),
    ticks: 0, ms: 0, frameMax: 0,
    events: [],
    // 1-wide rule meetings (onewide.js): live meeting objects and the
    // finished ones' records.
    ow: { live: new Set(), done: [], yields: 0, cascades: 0, ghostS: 0, lostRailS: 0, lostEps: [] },
  };
}

// 1-wide meetings: every meeting object any mob holds this tick; a meeting
// that stops being live (cleared, or dropped with its pair) is recorded
// with its kind, duration, swap and the R8 activity it saw.
// Modes a 1-wide member may legitimately be in; anything else (roam,
// wander, turn-away, detour) is a member that lost its rail (R10).
// Only CLOSED members count: an open member is a transient strip
// crosser (a tread cell on rugged terraces, a corridor mouth slice)
// with no rail to keep — R10 binds the closed rail only.
const RAIL_MODES = new Set(["rail", "yield", "step", "entry", "passage", "nav", "carried", "frozen", "blast", "hop", "liquid-column", "air", "swim"]);
function sampleOnewide(audit) {
  const ow = audit.ow;
  const now = new Set();
  audit.mobs.forEach((m, i) => {
    const ctx = m._onewide;
    if (!ctx) return;
    for (const mt of ctx.meetings.values()) if (mt.active) now.add(mt);
    const mode = mobMode(m);
    // The first second is the spawn transient (scattered bodies start on
    // their own commits before any rail engages).
    if (ctx.closed && audit.ticks * audit.dt >= 1 && !RAIL_MODES.has(mode)) {
      ow.lostRailS += audit.dt;
      if (ow.lostEps.length < 8 && !ow.lostEps.some((e) => e.mob === i && audit.ticks * audit.dt - e.t < 1))
        ow.lostEps.push({ mob: i, t: +(audit.ticks * audit.dt).toFixed(2), mode, x: +m.pos.x.toFixed(2), z: +m.pos.z.toFixed(2) });
    }
  });
  for (const mt of now) if (stepPassing(mt.a, mt.b)) ow.ghostS += audit.dt;
  for (const mt of now) {
    if (!ow.live.has(mt)) { mt._audit = { t: 0, crossing: false, swapped: false, still: 0, impossible: 0, yields: mt.yields ?? 0, cascades: mt.cascades ?? 0 }; }
    const a = mt._audit;
    a.t += audit.dt;
    a.crossing = a.crossing || mt.crossing;
    a.swapped = a.swapped || mt.swapped;
    a.still = Math.max(a.still, mt.stillT ?? 0);
    a.impossible = mt.impossibleT ?? 0;
    a.x = (mt.a.pos.x + mt.b.pos.x) / 2; a.z = (mt.a.pos.z + mt.b.pos.z) / 2;
    a.mobs = [audit.mobs.indexOf(mt.a), audit.mobs.indexOf(mt.b)];
  }
  for (const mt of ow.live) {
    if (now.has(mt)) continue;
    const a = mt._audit;
    a.yields = (mt.yields ?? 0) - a.yields; a.cascades = (mt.cascades ?? 0) - a.cascades;
    ow.done.push(a);
  }
  ow.live = now;
}

function onewideReport(audit) {
  const ow = audit.ow;
  for (const mt of ow.live) {
    const a = mt._audit;
    a.yields = (mt.yields ?? 0) - a.yields; a.cascades = (mt.cascades ?? 0) - a.cascades; a.open = true;
    ow.done.push(a);
  }
  ow.live = new Set();
  const d = ow.done;
  if (!d.length && !(ow.lostRailS > 0)) return null;
  const r2 = (v) => +v.toFixed(2);
  return {
    meetings: d.length,
    crossings: d.filter((a) => a.crossing && a.swapped).length,
    files: d.filter((a) => !a.crossing).length,
    yields: d.reduce((s, a) => s + a.yields, 0),
    cascades: d.reduce((s, a) => s + a.cascades, 0),
    ghostS: r2(ow.ghostS),
    lostRailS: r2(ow.lostRailS),
    lostEps: ow.lostEps,
    meanS: d.length ? r2(d.reduce((s, a) => s + a.t, 0) / d.length) : 0,
    maxS: r2(Math.max(0, ...d.map((a) => a.t))),
    impossibleS: r2(Math.max(0, ...d.map((a) => a.impossible))),
    worst: d.sort((a, b) => b.t - a.t).slice(0, 5).map((a) => ({
      t: r2(a.t), mobs: a.mobs, x: r2(a.x), z: r2(a.z), kind: a.crossing ? "cross" : "file",
      swapped: a.swapped, still: r2(a.still), yields: a.yields, cascades: a.cascades, open: !!a.open,
    })),
  };
}

function bump(map, key, n = 1) { map.set(key, (map.get(key) ?? 0) + n); }
function tally(audit, kind, mode) {
  const m = audit.byMode[kind] ?? (audit.byMode[kind] = new Map());
  bump(m, mode);
}

function windowStart(hist, tNow, win) {
  // Oldest sample at or after tNow - win (hist is time-ordered).
  let i = hist.length - 1;
  while (i > 0 && hist[i - 1].t >= tNow - win) i--;
  return hist[i];
}

function episode(track, key, active, t, info) {
  const cur = track[key];
  if (active) {
    if (!cur) track[key] = { t0: t, info };
    else cur.info = info;
  } else if (cur) {
    track[key + "Eps"].push({ t0: cur.t0, dur: t - cur.t0, ...cur.info });
    track[key] = null;
  }
}

function sampleTrack(audit, tr, dt) {
  const m = tr.mob;
  tr.t += dt;
  const t = tr.t;
  const prev = tr.hist[tr.hist.length - 1];
  const x = m.pos.x, z = m.pos.z;
  const nominal = FARM_WALK * dt;
  const mode = mobMode(m);
  tr.modeTime[mode] = (tr.modeTime[mode] ?? 0) + dt;
  // Yellow phase share: how much step time is still abortable
  // (pre-takeoff, on the takeoff tread) vs locked (launched/flight).
  if (isStepCommit(m)) tally(audit, "stepphase", stepBeforeTakeoff(m) ? "pre" : "post");
  if (mode !== tr.mode) {
    if (tr.mode != null) {
      tr.modeChanges++;
      bump(audit.trans, `${tr.mode} -> ${mode}`);
      // Flap: back to the mode left less than FLAP_MAX ago.
      if (mode === tr.prevMode && tr.modeT < FLAP_MAX) bump(audit.flaps, `${tr.prevMode} <-> ${tr.mode}`);
      tr.prevMode = tr.mode;
    }
    tr.mode = mode; tr.modeT = 0;
  } else tr.modeT += dt;
  if (!prev) {
    tr.hist.push({ t, x, y: m.pos.y, z, yaw: m.yaw, path: 0, turn: 0 });
    return;
  }
  const dx = x - prev.x, dz = z - prev.z;
  const d = Math.hypot(dx, dz);
  const dyaw = normYaw(m.yaw - prev.yaw);
  tr.path += d;
  tr.turn += Math.abs(dyaw);
  const exempt = m._blast || m.hop || mode === "air";
  // Snaps: horizontal teleports and upward pops (falls and hops exempt).
  if (!exempt && d > nominal * 3) {
    tr.snaps++;
    tally(audit, "snap", mode);
    audit.events.push({ kind: "snap", mob: audit.tracks.indexOf(tr), t: +t.toFixed(2), mode, x, z, d: +d.toFixed(3) });
  }
  // Stop-go hiccups: a short stop between two moving runs.
  const st = d > nominal * MOVE_FRAC ? "move" : d < nominal * STOP_FRAC ? "stop" : tr.moving;
  if (st === "stop") {
    if (tr.stopRun === 0) tr.stopMode = `${mode} ${Math.abs(dyaw) > 0.5 * dt ? "turning" : "blocked"}`;
    tr.stopRun += dt;
  }
  if (st === "move") {
    if (tr.moving === "stop" && tr.lastRun === "move" && tr.stopRun > 0 && tr.stopRun < HICCUP_MAX && !exempt) {
      tr.hiccups++;
      tally(audit, "hiccup", tr.stopMode ?? mode);
      if (tr.hiccups <= 3) audit.events.push({ kind: "hiccup", mob: audit.tracks.indexOf(tr), t: +t.toFixed(2), mode, x: +x.toFixed(2), z: +z.toFixed(2), stop: +tr.stopRun.toFixed(3) });
    }
    tr.stopRun = 0;
    tr.lastRun = "move";
  }
  if (st != null) tr.moving = st;
  // Yaw wobble: turn reversals in quick succession (left-right-left).
  const rate = dyaw / dt;
  if (Math.abs(rate) > WOBBLE_RATE) {
    if (tr.lastRate !== 0 && Math.sign(rate) !== Math.sign(tr.lastRate)) {
      const swing = Math.abs(normYaw(m.yaw - (tr.revYaw ?? m.yaw)));
      if (tr.lastRev >= 0 && t - tr.lastRev < WOBBLE_GAP && swing >= WOBBLE_AMP) { tr.wobbles++; tally(audit, "wobble", mode); }
      tr.lastRev = t;
      tr.revYaw = m.yaw;
    }
    tr.lastRate = rate;
  }
  // Direction flips: the body reverses its motion between ticks.
  if (d > nominal * 0.3) {
    if (tr.lastD && (dx * tr.lastD[0] + dz * tr.lastD[1]) < -0.3 * d * Math.hypot(tr.lastD[0], tr.lastD[1])) { tr.flips++; tally(audit, "flip", mode); }
    tr.lastD = [dx, dz];
  }
  tr.hist.push({ t, x, y: m.pos.y, z, yaw: m.yaw, path: tr.path, turn: tr.turn });
  while (tr.hist.length > 2 && tr.hist[0].t < t - Math.max(STUCK_WIN, PACE_WIN, SPIN_WIN) - 0.1) tr.hist.shift();
  const where = { mode, x: +x.toFixed(2), y: +m.pos.y.toFixed(2), z: +z.toFixed(2) };
  // Stuck: barely any motion over the window (turning in place included).
  // Net displacement is 3D, like the unstick ledger: a column climb is
  // progress, not a stall.
  if (t >= STUCK_WIN) {
    const a = windowStart(tr.hist, t, STUCK_WIN);
    const net = Math.hypot(x - a.x, m.pos.y - a.y, z - a.z);
    episode(tr, "stuck", net < STUCK_NET && tr.path - a.path < STUCK_PATH && !m._soakDwell, t, where);
  }
  // Pacing: walking a lot while going nowhere (back and forth).
  if (t >= PACE_WIN) {
    const a = windowStart(tr.hist, t, PACE_WIN);
    const net = Math.hypot(x - a.x, m.pos.y - a.y, z - a.z);
    episode(tr, "pace", tr.path - a.path > PACE_PATH && net < PACE_NET, t, where);
  }
  // Spinning: a full turn or more in place.
  if (t >= SPIN_WIN) {
    const a = windowStart(tr.hist, t, SPIN_WIN);
    const net = Math.hypot(x - a.x, z - a.z);
    episode(tr, "spin", tr.turn - a.turn > SPIN_TURN && net < 0.5, t, where);
  }
  // Wall penetration (beyond graze tolerance), body box and nose disc.
  const hw = Math.max(0.05, m.hw - WALL_TOL);
  const inWall = aabbIntersectsSolid(x, m.pos.y + 0.02, z, hw, m.h - 0.04);
  if (inWall) {
    tr.wallTicks++;
    tally(audit, "wall", mode);
    if (tr.wallTicks <= 2) audit.events.push({ kind: "wall", mob: audit.tracks.indexOf(tr), t: +t.toFixed(2), ...where });
  }
}

// Open ground: standing on a cell with flat room beside it, taking no step.
function standsOpen(m) {
  return !m.hop && !isStepCommit(m) && !m.nav?._flight && !isOnewideCell(m, Math.floor(m.pos.x), Math.floor(m.pos.z));
}
function sampleOverlaps(audit) {
  const ms = audit.mobs, t = audit.ticks * audit.dt;
  const open = ms.map((m) => m.alive && standsOpen(m));
  for (let i = 0; i < ms.length; i++) for (let j = i + 1; j < ms.length; j++) {
    const a = ms[i], b = ms[j], d = Math.hypot(a.pos.x - b.pos.x, a.pos.z - b.pos.z);
    if (!a.alive || !b.alive || d > AVOID_R || Math.abs(a.pos.y - b.pos.y) > AVOID_R) continue;
    const key = i * ms.length + j;
    let p = audit.pairs.get(key);
    if (!p) audit.pairs.set(key, p = { openT: -Infinity, on: false });
    const on = d < a.hw + b.hw - CORE_TOL && a.pos.y < b.pos.y + b.h - 0.05 && b.pos.y < a.pos.y + a.h - 0.05;
    if (on) audit.overlapS += audit.dt;
    if (on && !p.on) { audit.overlaps++; if (t - p.openT < AVOID_T) audit.avoidable++; }
    p.on = on;
    if (open[i] || open[j]) p.openT = t;
  }
}

export function auditTick(audit, hooks = null) {
  const t0 = performance.now();
  farmTick(audit.mobs, audit.dt, hooks);
  const ms = performance.now() - t0;
  audit.ms += ms;
  audit.frameMax = Math.max(audit.frameMax, ms);
  audit.ticks++;
  for (const tr of audit.tracks) if (tr.mob.alive) sampleTrack(audit, tr, audit.dt);
  sampleOnewide(audit);
  sampleOverlaps(audit);
  // Peer overlap after the backstop: real overlap (the comfort gap
  // removed), cores merging apart from heads/tails crossing.
  const ms2 = audit.mobs;
  let core = 0, part = 0, coreMode = null, solid = 0;
  const parts = new Float64Array(9);
  for (let i = 0; i < ms2.length; i++) {
    for (let j = i + 1; j < ms2.length; j++) {
      const a = ms2[i], b = ms2[j];
      if (!a.alive || !b.alive) continue;
      if (Math.abs(a.pos.x - b.pos.x) > 3 || Math.abs(a.pos.z - b.pos.z) > 3 || Math.abs(a.pos.y - b.pos.y) > 1.2) continue;
      parts.fill(0);
      const w = worstPairPenAt(a.pos.x, a.pos.z, Math.sin(a.yaw), Math.cos(a.yaw), a.hw, a.nose, a.tail, b, i, j, parts);
      if (!w) continue;
      const c = parts[0] - SEP_GAP;
      if (c > core) { core = c; coreMode = `${mobMode(a)}/${mobMode(b)}`; }
      // Outside a pass (R9 ghost, a crossing on steps: through each other on
      // purpose), cores must never merge.
      if (!stepPassing(a, b)) solid = Math.max(solid, c);
      part = Math.max(part, w.pen - SEP_GAP);
      // Partial brushes per mode pair (pair-ticks, unlike the max-only
      // partTicks): who actually brushes whom, yellow included.
      if (w.pen - SEP_GAP > PART_TOL) {
        const pa = isStepCommit(a) ? `step${stepBeforeTakeoff(a) ? "Pre" : "Post"}` : mobMode(a);
        const pb = isStepCommit(b) ? `step${stepBeforeTakeoff(b) ? "Pre" : "Post"}` : mobMode(b);
        tally(audit, "part", `${pa}/${pb}`);
      }
    }
  }
  if (core > CORE_TOL) { audit.coreTicks++; tally(audit, "core", coreMode); }
  if (part > PART_TOL) audit.partTicks++;
  // Crowd shape this tick (volume-overlapping neighbours only).
  for (let i = 0; i < ms2.length; i++) {
    const a = ms2[i];
    if (!a.alive) continue;
    let cnt = 1, nn = Infinity;
    for (let j = 0; j < ms2.length; j++) {
      if (j === i) continue;
      const b = ms2[j];
      if (!b.alive || !peerYOverlap(a, b)) continue;
      const d = Math.hypot(a.pos.x - b.pos.x, a.pos.z - b.pos.z);
      if (d <= 2.0) cnt++;
      if (d < nn) nn = d;
    }
    if (cnt > audit.pileMax) audit.pileMax = cnt;
    if (nn < Infinity) { audit.nnSum += nn; audit.nnN++; }
  }
  audit.coreMax = Math.max(audit.coreMax, core);
  audit.solidCoreMax = Math.max(audit.solidCoreMax, solid);
  audit.partMax = Math.max(audit.partMax, part);
}

export function finishAudit(audit) {
  for (const tr of audit.tracks) {
    for (const k of ["stuck", "pace", "spin"]) episode(tr, k, false, tr.t, null);
  }
  const mobMin = audit.tracks.reduce((s, tr) => s + tr.t, 0) / 60;
  const sum = (f) => audit.tracks.reduce((s, tr) => s + f(tr), 0);
  const eps = (k, min) => audit.tracks.flatMap((tr, i) => tr[k + "Eps"].filter((e) => e.dur >= min).map((e) => ({ mob: i, ...e })));
  const modeTime = {};
  for (const tr of audit.tracks) for (const [k, v] of Object.entries(tr.modeTime)) modeTime[k] = (modeTime[k] ?? 0) + v;
  const totalT = Object.values(modeTime).reduce((a, b) => a + b, 0) || 1;
  const modeShare = Object.fromEntries(Object.entries(modeTime).sort((a, b) => b[1] - a[1]).map(([k, v]) => [k, +(100 * v / totalT).toFixed(1)]));
  const stuck = eps("stuck", STUCK_WIN);
  const stuckLong = stuck.filter((e) => e.dur >= 4);
  return {
    name: audit.name,
    mobs: audit.mobs.length,
    seconds: +(audit.ticks * audit.dt).toFixed(1),
    perMobMin: {
      hiccups: +(sum((tr) => tr.hiccups) / mobMin).toFixed(2),
      wobbles: +(sum((tr) => tr.wobbles) / mobMin).toFixed(2),
      flips: +(sum((tr) => tr.flips) / mobMin).toFixed(2),
      snaps: +(sum((tr) => tr.snaps) / mobMin).toFixed(2),
      flaps: +([...audit.flaps.values()].reduce((a, b) => a + b, 0) / mobMin).toFixed(2),
      owners: +(sum((tr) => tr.modeChanges) / mobMin).toFixed(2),
    },
    blockedS: +stuckLong.reduce((s, e) => s + e.dur, 0).toFixed(1),
    stuck: { count: stuck.length, long: stuckLong.length, maxS: +Math.max(0, ...stuck.map((e) => e.dur)).toFixed(1) },
    pace: { count: eps("pace", PACE_WIN).length },
    spin: { count: eps("spin", SPIN_WIN).length },
    wallTicks: sum((tr) => tr.wallTicks),
    peer: { coreTicks: audit.coreTicks, coreMax: +audit.coreMax.toFixed(3), solidCoreMax: +audit.solidCoreMax.toFixed(3), partTicks: audit.partTicks, partMax: +audit.partMax.toFixed(3) },
    overlap: { s: +(audit.overlapS / mobMin).toFixed(2), n: audit.overlaps, avoidable: audit.avoidable },
    crowd: { pileMax: audit.pileMax, nnMean: audit.nnN ? +(audit.nnSum / audit.nnN).toFixed(2) : 0 },
    byMode: Object.fromEntries(Object.entries(audit.byMode).map(([k, m]) => [k, Object.fromEntries([...m.entries()].sort((a, b) => b[1] - a[1]).slice(0, 6))])),
    cost: { usPerMobTick: +((audit.ms * 1000) / (audit.ticks * Math.max(1, audit.mobs.length))).toFixed(1), frameMaxMs: +audit.frameMax.toFixed(2) },
    modeShare,
    topTrans: [...audit.trans.entries()].sort((a, b) => b[1] - a[1]).slice(0, 12),
    topFlaps: [...audit.flaps.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8),
    stuckEps: stuck.sort((a, b) => b.dur - a.dur).slice(0, 8),
    paceEps: eps("pace", PACE_WIN).sort((a, b) => b.dur - a.dur).slice(0, 5),
    spinEps: eps("spin", SPIN_WIN).sort((a, b) => b.dur - a.dur).slice(0, 5),
    events: audit.events.slice(0, 12),
    onewide: onewideReport(audit),
  };
}

export function runScene(scene, { seconds = 60, dt = 1 / 60, seed = 1, jitter = false } = {}) {
  clearEntryClaims();
  const built = scene.build(seed);
  const mobs = built.mobs;
  const audit = createAudit(scene.name, mobs, { dt });
  const rnd = mulberry32(seed * 977 + 13);
  const ticks = Math.round(seconds / dt);
  for (let i = 0; i < ticks; i++) {
    if (jitter) audit.dt = dt * (0.5 + rnd() * 1.5);
    built.beforeTick?.(i, audit);
    auditTick(audit);
    built.afterTick?.(i, audit);
  }
  const res = finishAudit(audit);
  // Scene-specific counters (e.g. crossings, perches) ride along.
  if (built.report) res.extra = built.report();
  return res;
}
