// Navigation: how a mob reaches a target. The planner is a cell A* over
// the world's walkable feet cells; the executor drives the existing
// displacement primitives (open roam, wall-follow, 1-wide, 2-wide) along
// the planned cells, so no new locomotion code is introduced.
//
// Debug rendering (one rule, see nav-debug.js): 3D strategies draw cubes
// everywhere; otherwise dry cells draw a floor slab while they hold their
// level and one green cube per level change on the lower cell (takeoff
// cell going up, landing cell going down) — while wet cells draw
// volumetric when submerged (a tall liquid-column rise as one volume
// in its column, a lid drift as full traversed cells under the
// ceiling) and half-immersed only at a natural surface ride. Only the
// unconsumed tail draws, so walked cells disappear as the mob advances.
//
// Two registries keep the engine generic:
//   - traversal strategies (this file): how a mob crosses the world.
//     Each strategy owns its neighbour rule; the planner only knows
//     cells and costs. Ground walk ships; jump, swim, and fly register
//     their own strategy later and the planner picks it up through the
//     mob capabilities alone.
//   - target kinds (targets.js): what the mob is asked to reach.
//
// Three-free: plain cell math over the voxel store, no THREE. Headless
// rigs drive it on live voxels.
import {
  getBlock, dim as currentDim, key as storeKey, keyXYZ,
  setDirtyTracking, takeDirtyKeys,
} from "../core/store.js";
import { isLiquid } from "../core/blocks.js";
import { mobXZLimit } from "../world/level.js";
import {
  groundBelow, windowGroundAt, centerHeadroom, aabbIntersectsSolid, hasSupport,
  NO_EXPIRY, commitStanceCellY, segmentWalkable, dropLane, diagSweepSupportOk,
} from "./step.js";
import { dirVec, normYaw } from "./corridor.js";
import { peerYOverlap } from "./collide.js";
import { stepEdge } from "./stepedge.js";
import { ALIGN_T, INTENT_ALIGN_TOL, STAIR_AXIS_TOL, stairAimYaw, stairLat } from "./roam.js";
import { mobType } from "./registry.js";
import { neighborEdges, stanceEdge, floatStartStance } from "./moves.js";
import { liquidColumnSurfaceAt, liquidRideLevelFor, LIQUID_VERT_SCAN } from "./liquidcolumn.js";
import { navEntryRefY, NAV_LEVEL_EPS } from "./nav-debug.js";

import { contactGoalTiers, targetCells, targetKind, registerTargetKind, createTarget } from "./targets.js";

// Traversal strategy registry (stable keys). Cost law for every spec: an
// edge's cost is its executed geometric length (1 cardinal, √2
// diagonal — a corner crossing costs centre->via->centre; see
// moves.js). The one non-geometric term is the deep-entry penalty
// in the search core (nav.js), stripped on its one capped-tier
// retry (see stepSearch).
const TRAVERSAL_STRATEGIES = [];
const stratByKey = new Map();

export function registerTraversalStrategy(spec) {
  if (!spec?.key || stratByKey.has(spec.key)) throw new Error(`Invalid or duplicate traversal strategy: ${spec?.key}`);
  if (typeof spec.neighbors !== "function") throw new Error(`Traversal strategy without neighbors(): ${spec?.key}`);
  stratByKey.set(spec.key, spec);
  TRAVERSAL_STRATEGIES.push(spec);
  return spec;
}

// First registered strategy whose capability set the mob has. Registry
// order is the priority order (float-walk before ground-walk).
export function pickStrategy(capabilities) {
  for (const s of TRAVERSAL_STRATEGIES) {
    if ((s.capabilities ?? []).every((c) => capabilities?.[c])) return s;
  }
  return null;
}

// Edge eligibility and costs live in moves.js (the free-move graph the
// locomotion commits execute). The deep-entry penalty applies WITHIN a
// goal tier only: tier order (see contactGoalTiers) is the arrival
// definition and always wins.

// Traversal edges come from moves.js neighborEdges (the free-move graph);
// both shipped strategies share it and differ only in capability gate
// and start stance.

// Floating start cell: a submerged float-capable mob plans from the
// true ride level of the column it floats in (moves.js floatStartStance,
// any depth), instead of requiring dry support below it.
function floatStartCell(mob) {
  const wet = floatStartStance(mob, true);
  if (wet) return wet;
  const g = startCell(mob);
  if (!g) return null;
  return { ...g, wet: false, surface: null };
}

registerTraversalStrategy({
  key: "float-walk",
  capabilities: ["walk", "float"],
  // Flat for execution; the green overlay draws wet legs as half-height
  // boxes centred on the liquid surface (never at the floating feet
  // level) and dry legs as slabs/cubes — the one nav-debug.js rule
  // shared with ground walk (see the module header).
  moves3D: false,
  startCell: floatStartCell,
  neighbors: neighborEdges,
});

// Ground walk: the same free-move edges, dry only (no float capability,
// so stanceEdge never offers a wet target). A strategy that moves in 3D
// (jump, swim, fly) declares moves3D and keeps the volumetric path; its
// edges register in moves.js, never here.
registerTraversalStrategy({
  key: "ground-walk",
  capabilities: ["walk"],
  moves3D: false,
  neighbors: neighborEdges,
});

// Planner budget: the search gives up rather than crawling a huge world.
// The node count bounds the work per plan and is the only hard bound by
// default: the search radius follows the target distance (plus margin),
// never a fixed cap — a goal farther than any shipped radius (seed 9:
// 237 m across the map) must still plan. Callers may still pass an
// explicit maxRadius to bound a search tighter.
export const NAV_MAX_NODES = 20000;
export const NAV_RADIUS_MARGIN = 24;

// Executor tuning.
// NAV_PURSUIT: how far ahead along the planned line the mob aims (pure
// pursuit — the target is always ON the path, never a straight-line
// shortcut that leaves it).
export const NAV_PURSUIT = 1.2;
// The plan's direction and a rail's direction agree above this dot
// product (about 75°): below it the rail runs against the plan and the
// plan wins.
export const NAV_PLAN_DOT = 0.25;
// The band around the planned cells the mob's centre must stay inside: a
// diagonal corner cut alone costs 0.71, a corridor ride 0.5 — a ride one
// cell off the line ends.
export const NAV_BAND = 0.8;
// The wedged decision: a mob that stops advancing along its route (it
// pushes a wall, slides along it, or is wedged in a crowd) decides after
// this long. The clock measures the ROUTE, not the body: a mob sliding
// along a wall moves plenty but advances on its path not at all.
export const NAV_BLOCKED_T = 0.3;
// The route must shrink by this much to count as progress (a push that
// slides the mob sideways does not).
export const NAV_PROGRESS = 0.05;
// Seam tie-break: a seam edge (moves.js stamp) costs this much LESS
// in the search — far below any geometric cost difference (edges are
// sums of 1 / √2 / detours), so it only ever breaks EXACT ties.
// Equal-cost routes meet at every surface corner (the same-datum seam
// diagonal √2 + cardinal 1 versus a cardinal drop 1 + diagonal √2 back
// up: both 1 + √2), and the executor's lane graph can only run the seam
// one (a drop off a platform edge has no flanking walls to rail on,
// while the seam diagonal is a lane exit): planning the drop route
// sent the rail down the seam shortcut, off the plan band, where the
// rail was vetoed and the nav died a cell from its goal. Discounting
// seam edges keeps planner and executor on the same cells. Scoped to
// seam edges only: a global level-change surcharge re-routed open
// rugged terrain onto contour loops the rail could not follow either.
export const NAV_SEAM_TIE_EPS = 0.001;
// Two routes are the same way when their remaining lengths agree within
// this much (a route shifted by a push keeps its shape; a detour around
// a new wall is longer).
export const NAV_SAME_ROUTE = 1.0;
// Deep wet goal entry preference: cruising into a deep goal's column at
// its surface (arriving over the target without ever rising through it)
// costs this much extra in the search, so a direct column entry into
// that column — the rise that passes the targeted cell — always wins
// when one exists. It is a preference, never a ban: with no direct
// entry the cruise route still plans (wide pools, lidded drifts), and
// the level-penalty-off retry strips it like every other surcharge.
export const NAV_DEEP_ENTRY_PENALTY = 1e6;
// Dynamic replan slice: the per-tick wall-clock budget one mob's suspended
// search may spend while it keeps walking its current route (the search
// below resumes next tick, never restarts).
export const NAV_DYNAMIC_SLICE_MS = 2;
// A blockage this close along the route (metres) is imminent: the search
// gets the bigger slice below and the mob holds instead of pressing into
// the wall while it runs.
export const NAV_HOLD_DIST = 3;
export const NAV_DYNAMIC_SLICE_IMMINENT_MS = 8;
// Local reconnect search (see serviceDynamicNav): candidates are the
// still-standing route cells within this many cells past the break, and
// the search never expands more than this many nodes before the full
// replan takes over.
export const NAV_LOCAL_WINDOW = 32;
export const NAV_LOCAL_NODES = 4000;
// The replan is uncapped: a blocked mob replans until it arrives. A route
// that exists is never abandoned — only a world without any path left
// ends the plan (there is nothing left to arrive at).

function cellKey(c) {
  return `${c.x},${c.y},${c.z}`;
}

// A planned cell: position plus the traversal regime. Wet nodes (float
// legs: cruise, entry, air-exit, water landing) carry their liquid
// surface so the debug overlay can straddle it; dry nodes carry neither.
// Stable shape — every plan, every strategy, every test. One exception:
// a lid-drift wet node also carries `lidded: true` (the stamp rides
// only when true, so ordinary cells keep the exact stable shape).
function planCell(node) {
  const wet = node.wet === true;
  return {
    x: node.x, y: node.y, z: node.z, wet,
    surface: wet ? (node.surface ?? null) : null,
    ...(wet && node.lidded === true ? { lidded: true } : {}),
  };
}

function resolveCapabilities(mob, opts = {}) {
  if (opts.capabilities) return opts.capabilities;
  if (mob?.capabilities) return mob.capabilities;
  return mobType(mob?.type)?.capabilities ?? {};
}

// The cell the mob stands in: the support cell under its feet. Null
// when it is not grounded (mid-air, or over a void) — no plan starts
// from thin air.
//
// A mob at a tread lip straddles two cells: its centre already hangs over
// the next one while the feet still stand on the tread behind. The centre
// alone would then read a level below the feet and refuse to plan, so the
// support is read from the whole footprint — the cell that holds the mob
// up owns the plan.
function startCell(mob) {
  const cx = Math.floor(mob.pos.x), cz = Math.floor(mob.pos.z);
  const g0 = windowGroundAt(mob, mob.pos.x, mob.pos.z, mob.pos.y);
  if (g0 != null && Math.abs(mob.pos.y - g0) <= 0.6) return { x: cx, y: g0, z: cz };
  const hw = mob.hw ?? 0.3;
  let best = null;
  for (let bx = Math.floor(mob.pos.x - hw); bx <= Math.floor(mob.pos.x + hw); bx++) {
    for (let bz = Math.floor(mob.pos.z - hw); bz <= Math.floor(mob.pos.z + hw); bz++) {
      const g = groundBelow(bx + 0.5, mob.pos.y + 0.6, bz + 0.5);
      if (g == null || g > mob.pos.y + 0.6) continue;
      if (!best || g > best.g) best = { g, x: bx, z: bz };
    }
  }
  if (!best) return null;
  return { x: best.x, y: best.g, z: best.z };
}

function makeCtx(mob, maxDrop, obstacles = null, capabilities = null) {
  return {
    mob,
    maxDrop,
    obstacles,
    // Resolved capabilities rule the wet edges (moves.js): an option-passed
    // float capability must open water even when the mob type itself was
    // never registered in this process (headless rigs).
    canFloat: capabilities ? !!capabilities.float : undefined,
    // A whole feet cell walks: the body fits, the head has room, the
    // feet are dry. Live mobs block the plan like blocks: their bodies
    // are obstacles the route must go around. Plus the level walls: the
    // executor vetoes any step whose centre crosses them (mobXZLimit at
    // the mob's altitude), so the planner must never offer such cells
    // either — a stance at a border column would plan fine and wedge
    // forever on arrival. Same rule, same altitude, both sides.
    walkable: (x, y, z) => {
      const cx = x + 0.5, cz = z + 0.5;
      const wallLim = mobXZLimit(mob.dim ?? "over", mob.pos.y);
      if (wallLim != null) {
        const lim = wallLim - (mob.hw ?? 0.3);
        if (cx > lim || cx < -lim || cz > lim || cz < -lim) return false;
      }
      if (obstacles && obstacleAt(obstacles, cx, cz)) return false;
      if (aabbIntersectsSolid(cx, y, cz, mob.hw, mob.h)) return false;
      if (!centerHeadroom(cx, y, cz, mob.h)) return false;
      if (isLiquid(getBlock(x, y, z))) return false;
      return true;
    },
  };
}

// A live mob in the way reads like a block: the cells its body covers
// are not walkable for the plan.
function obstacleAt(obstacles, cx, cz) {
  for (const o of obstacles) {
    const dx = cx - o.x, dz = cz - o.z;
    const r = o.r ?? 0.5;
    if (dx * dx + dz * dz <= r * r) return true;
  }
  return false;
}

// The live mobs around the planner's mob, as plan obstacles (a moving
// mob counts exactly like a blocking one).
export function peerObstacles(peers, mob) {
  const out = [];
  for (const o of peers ?? []) {
    if (!o || o === mob || o.alive === false) continue;
    if (o.dim && mob.dim && o.dim !== mob.dim) continue;
    if (!peerYOverlap(mob, o)) continue;
    const dx = o.pos.x - mob.pos.x, dz = o.pos.z - mob.pos.z;
    if (dx * dx + dz * dz > 32 * 32) continue;
    out.push({ x: o.pos.x, z: o.pos.z, r: (o.hw ?? 0.32) + 0.18 });
  }
  return out;
}

// Minimal binary heap (f, then insertion order): deterministic pops, so
// two plans over the same world return the same path.
class MinHeap {
  constructor() { this.items = []; }
  get size() { return this.items.length; }
  push(item) {
    const items = this.items;
    items.push(item);
    let i = items.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (before(items[i], items[p])) {
        const t = items[i]; items[i] = items[p]; items[p] = t;
        i = p;
      } else break;
    }
  }
  pop() {
    const items = this.items;
    if (!items.length) return null;
    const top = items[0];
    const last = items.pop();
    if (items.length) {
      items[0] = last;
      let i = 0;
      for (;;) {
        const l = i * 2 + 1, r = l + 1;
        let m = i;
        if (l < items.length && before(items[l], items[m])) m = l;
        if (r < items.length && before(items[r], items[m])) m = r;
        if (m === i) break;
        const t = items[i]; items[i] = items[m]; items[m] = t;
        i = m;
      }
    }
    return top;
  }
}

function before(a, b) {
  if (a.f !== b.f) return a.f < b.f;
  return a.order < b.order;
}

function heuristic(a, b) {
  // Octile distance on XZ: the exact open-field metric for the shipped
  // 1/√2 step costs, so it stays admissible (stair surcharges and the
  // deep-entry penalty only add cost) while guiding the expansion down the
  // optimal corridor — the old Euclidean read flooded equal-f cells
  // across open ground and spent the node budget on ties. Y ignored,
  // as before (levels ride the edge costs, never the estimate).
  const dx = Math.abs(a.x - b.x), dz = Math.abs(a.z - b.z);
  return Math.max(dx, dz) + (Math.SQRT2 - 1) * Math.min(dx, dz);
}

// Plan a path from the mob to any goal cell of the target. Returns
// {cells, goalCells, goal, cost, tier} or null when no path exists (the
// mob gives up). Deterministic: same world, same mob, same target, same
// path. Single-shot run of the resumable core below (same tiers, same
// caps, same report): every other caller reads the same plans.
//
// The goal cells come in tiers (on top of the target, then beside it):
// the planner tries them in order and keeps the first tier it can reach,
// so a block the mob can climb is reached on top and a block it cannot
// is approached from the side.
export function planPath(mob, target, opts = {}) {
  const search = beginSearch(mob, target, opts);
  stepSearch(search, Infinity);
  if (search.plan) {
    if (opts.stats) { opts.stats.timedOut = false; opts.stats.capped = false; }
    return search.plan;
  }
  if (opts.stats) { opts.stats.timedOut = search.timedOut; opts.stats.capped = search.capped; }
  return null;
}

// Resumable A*: a far search spans ticks in wall-clock slices instead of
// restarting from zero every attempt (the timed-out prefix used to be
// thrown away and re-paid). beginSearch snapshots the goal tiers and the
// per-call caps; stepSearch advances the current tier until the slice
// runs out. Status via searchStatus: found (search.plan set), suspended
// (slice spent — resume it later, never replan), proven (every frontier
// exhausted within the caps — no path), unknown (node cap or absolute
// deadline hit).
export function beginSearch(mob, target, opts = {}) {
  // Target-owned no-enter cells (a soaked block's own column: the mob goes
  // against it, never onto it) ride with the target, so every replan —
  // including the generic mover replan that only knows nav.target — keeps
  // them. Same {x, z, r} shape as the peer obstacles.
  const avoid = targetKind(target?.key)?.avoid?.(target) ?? [];
  const held = [...(opts.obstacles ?? []), ...avoid];
  const merged = held.length ? { ...opts, obstacles: held } : opts;
  // Liquid-anchor gate: a bed-anchored target (the C debug stamps the
  // anchor a selection resolved through) may only be arrived at
  // submerged by a swim-capable mob — a float-only mob rides the
  // surface and can never honestly reach the bottom, so its submerged
  // goals drop from every tier (all dropped ⇒ proven, "No path").
  // Surface-anchored and legacy unanchored targets keep the plain
  // tiers: wet arrival at the column surface is the float contract.
  const swimCapable = !!resolveCapabilities(mob, merged).swim;
  const swimOk = target?.anchor !== "bed" || swimCapable;
  // A stance is submerged when liquid sits in it or right above it: the
  // on-top tier lands in the liquid itself, the beside tier at the bed
  // block's own level with the column overhead — both unreachable for a
  // floater, whatever the wet XZ match would otherwise accept.
  const submerged = (g) => isLiquid(getBlock(g.x, g.y, g.z)) || isLiquid(getBlock(g.x, g.y + 1, g.z));
  // Deep-liquid goal eligibility (default tiers only — custom tiers own
  // their geometry): a targeted liquid cell the terminal ride band
  // never overlaps (below the drift feet, e.g. the lower cell of a
  // lidded layer) is only a goal when its own XZ admits a vertical
  // entry — rising through the cell is the one honest way in. Without
  // it the goal drops from every tier: proven "No path", never a plan
  // that cruises over the cell and spins there.
  const spec = targetKind(target?.key);
  const defaultTiers = !!spec && !spec.goalTiers && !spec.goalsFor;
  const srcCells = defaultTiers ? targetCells(target) : [];
  const goalKept = (g) => {
    if (swimCapable || !srcCells.length) return true;
    const src = srcCells.filter((c) =>
      (c.x === g.x && c.z === g.z && g.y === c.y + 1)
      || (g.y === c.y && Math.abs(g.x - c.x) + Math.abs(g.z - c.z) === 1));
    return !src.length || src.some((c) => liquidTargetEligible(mob, c));
  };
  const tiers = [];
  for (const goalCells of contactGoalTiers(target, mob)) {
    const kept = (swimOk ? goalCells : goalCells.filter((g) => !submerged(g))).filter(goalKept);
    if (kept.length) tiers.push(kept);
  }
  return {
    mob, target, opts: merged, tiers, tier: 0, tierState: null,
    plan: null, timedOut: false, capped: false, finished: false, deepPenaltyOff: false,
    deadlineAt: merged.deadline ?? (merged.maxMs != null ? performance.now() + merged.maxMs : Infinity),
  };
}

export function searchStatus(search) {
  if (search.plan) return "found";
  if (!search.finished) return "suspended";
  return (search.capped || search.timedOut) ? "unknown" : "proven";
}

// The surface a goal cell can be reached floating on, or null for a dry
// goal: the surface the goal kind carries (soak wet slots), else the true
// surface of the liquid segment the goal cell lies in
// (liquidcolumn.js liquidColumnSurfaceAt) — every block in a column and
// every block at its surface is eligible this way, at any depth, because
// the entry rise passes them all. A wet node matches a goal only on
// XZ *and* this surface: a column under a lid or below a slab never claims
// the surface above it. The one rule behind planner matching and arrival.
function wetSurfaceForGoal(g) {
  if (g.surface != null) return g.surface;
  return liquidColumnSurfaceAt(g.x, g.y, g.z);
}

function wetGoalsByXZ(goalCells) {
  const map = new Map();
  for (const g of goalCells) {
    const s = wetSurfaceForGoal(g);
    if (s == null) continue;
    const k = g.x + "," + g.z;
    if (!map.has(k)) map.set(k, new Set());
    map.get(k).add(s);
  }
  return map;
}

function wetGoalHit(node, goalsWet) {
  return node.wet === true && goalsWet.get(node.x + "," + node.z)?.has(node.surface) === true;
}

// XZs of deep wet goals: goal cells in a liquid segment whose surface
// stands above the goal level (surface not carried by the goal — soak
// wet slots ride their own surface and stay out). Rising through the
// targeted cell is the honest arrival there, so the search prices
// cruise/support arrivals into these columns at the surface out
// (NAV_DEEP_ENTRY_PENALTY): entering the column itself wins.
function deepWetGoalXZs(goalCells) {
  const deep = new Set();
  for (const g of goalCells) {
    if (g.surface != null) continue;
    const s = liquidColumnSurfaceAt(g.x, g.y, g.z);
    if (s == null || g.y >= s - 1e-3) continue;
    deep.add(g.x + "," + g.z);
  }
  return deep;
}

// The targeted cells of a deep wet terminal column: target cells in
// the terminal's XZ column whose top lies below the surface of the
// same liquid segment the terminal rides. Empty for dry terminals,
// surface-level targets, other segments, and targets whose column the
// route never centers on (soak blocks). The one deep-column read
// behind the debug cap (wetTerminalCapY) and the crossing arrival
// (crossedDeepTarget): the aimed cells are the targets — the surface
// above them is neither targeted nor drawn.
export function wetDeepTargetCells(target, cell) {
  if (cell?.wet !== true || cell.surface == null) return [];
  const out = [];
  for (const c of targetCells(target)) {
    if (c.x !== cell.x || c.z !== cell.z) continue;
    const top = c.y + 1;
    if (top >= cell.surface - 1e-3) continue;
    if (liquidColumnSurfaceAt(c.x, top, c.z) !== cell.surface) continue;
    out.push(c);
  }
  return out;
}

// The level the debug green stops at for a wet terminal cell: the top
// of the highest deep targeted cell in its column, or null.
export function wetTerminalCapY(target, cell) {
  const cells = wetDeepTargetCells(target, cell);
  return cells.length ? Math.max(...cells.map((c) => c.y + 1)) : null;
}

// Whether a targeted liquid cell is an honest float goal (see the
// beginSearch filter): the ride band overlaps the cell (surface and
// lid-drift traversals), or the cell's XZ admits a vertical entry —
// a dry neighbour stance at/below the cell top from which stanceEdge
// enters this column (columnEnter) and the rise passes through the
// cell. Pure voxel reads plus the one free-move edge rule.
function liquidTargetEligible(mob, c) {
  if (!isLiquid(getBlock(c.x, c.y, c.z))) return true;
  const surface = liquidColumnSurfaceAt(c.x, c.y, c.z);
  if (surface == null) return true;
  const ride = liquidRideLevelFor(mob, c.x + 0.5, c.z + 0.5, surface);
  if (!ride) return true;
  if (ride.y < c.y + 1 - 1e-3 && ride.y + (mob.h ?? 1) > c.y + 1e-3) return true;
  const ctx = { mob, canFloat: true, maxDrop: mob.maxDrop ?? 1 };
  for (const [nx, nz] of [[c.x - 1, c.z], [c.x + 1, c.z], [c.x, c.z - 1], [c.x, c.z + 1]]) {
    const t = windowGroundAt(mob, nx + 0.5, nz + 0.5, c.y, LIQUID_VERT_SCAN);
    if (t == null || t > c.y + 1) continue;
    if (isLiquid(getBlock(nx, Math.floor(t), nz))) continue;
    const to = stanceEdge(ctx, { x: nx, y: t, z: nz, wet: false, surface: null }, c.x, c.z);
    if (to?.wet === true && to.kind === "columnEnter") return true;
  }
  return false;
}

// Prime the current tier (strategy, start cell, radius, heap). Tiers that
// need no search (no strategy, no support under the mob) are skipped,
// exactly like the single-shot planner skipping them. Returns false when
// no tier is left to prime.
function primeTierSearch(search) {
  while (search.tier < search.tiers.length) {
    const capabilities = resolveCapabilities(search.mob, search.opts);
    const strategy = pickStrategy(capabilities);
    const start = strategy
      ? (search.opts.startCellOverride
        ?? (strategy.startCell ? strategy.startCell(search.mob) : startCell(search.mob)))
      : null;
    if (!strategy || !start) { search.tier++; continue; }
    const goalCells = capGoals(search.tiers[search.tier], start);
    const goals = new Set(goalCells.map(cellKey));
    // Wet-node match: a floating node rides a fractional level, so its
    // exact key can never equal an integer goal — match those on XZ plus
    // the eligible surface (wetSurfaceForGoal). Dry nodes keep exact.
    const goalsWet = wetGoalsByXZ(goalCells);
    const goalsDeep = deepWetGoalXZs(goalCells);
    const moves3D = !!strategy.moves3D;
    if (goals.has(cellKey(start)) || wetGoalHit(start, goalsWet)) {
      search.plan = { cells: [planCell(start)], goalCells, goal: start, cost: 0, tier: search.tier, moves3D };
      search.timedOut = false;
      search.capped = false;
      return true;
    }
    const ctx = makeCtx(search.mob, search.mob.maxDrop ?? 1, search.opts.obstacles ?? null, capabilities);
    // Search radius: the target distance plus a margin, uncapped by
    // default (the node budget below is the time bound); an explicit
    // maxRadius still clamps it for callers that want a tighter search.
    let far = 0;
    for (const g of goalCells) far = Math.max(far, heuristic(start, g));
    const cap = search.opts.maxRadius ?? Infinity;
    const budget = search.opts.maxNodes ?? NAV_MAX_NODES;
    const maxR = Math.min(cap, Math.max(NAV_RADIUS_MARGIN, far + NAV_RADIUS_MARGIN));
    const open = new MinHeap();
    const gScore = new Map();
    const came = new Map();
    const startKey = cellKey(start);
    gScore.set(startKey, 0);
    open.push({ f: heuristic(start, goalCells[0]), g: 0, order: 0, node: start });
    search.tierState = {
      strategy, ctx, start, goals, goalsWet, goalsDeep, goalCells, moves3D,
      open, gScore, came, order: 1, expanded: 0, budget, maxR2: maxR * maxR,
    };
    return true;
  }
  return false;
}

// Advance the primed tier until the slice runs out. Returns "found",
// "suspended" (slice spent — the frontier waits for the next step),
// "timedout" (absolute deadline hit — finished unknown), "tier-capped"
// (node budget spent — next tier) or "tier-proven" (frontier exhausted —
// next tier).
function stepTierSearch(search, sliceEnd) {
  const ts = search.tierState;
  const { open, gScore, came, goals, goalsWet, goalsDeep, goalCells, strategy, ctx, start, maxR2 } = ts;
  // Slice/deadline check at the loop top, before any pop: returning
  // suspended after a pop would drop that node (its neighbours would
  // never generate on resume, silently costing optimality). The count
  // is per call, so a resumed search always makes progress.
  let sinceCheck = 0;
  while (open.size) {
    if (++sinceCheck >= 256) {
      sinceCheck = 0;
      const now = performance.now();
      if (now > search.deadlineAt) {
        search.timedOut = true;
        search.tierState = null;
        search.finished = true;
        return "timedout";
      }
      if (now > sliceEnd) return "suspended";
    }
    const cur = open.pop();
    const curKey = cellKey(cur.node);
    if (cur.g > (gScore.get(curKey) ?? Infinity)) continue;
    if (goals.has(curKey) || wetGoalHit(cur.node, goalsWet)) {
      const cells = [];
      let node = cur.node;
      let seamPaid = 0;
      while (node) {
        cells.push(planCell(node));
        if (node.seam) seamPaid += NAV_SEAM_TIE_EPS;
        node = came.get(cellKey(node));
      }
      cells.reverse();
      // The reported cost stays purely geometric: the seam discounts
      // the search collected along this route (see NAV_SEAM_TIE_EPS)
      // are tie-break preference, not distance — add them back.
      search.plan = {
        cells,
        goalCells,
        goal: { x: cur.node.x, y: cur.node.y, z: cur.node.z },
        cost: cur.g + seamPaid,
        tier: search.tier,
        moves3D: ts.moves3D,
      };
      search.timedOut = false;
      search.capped = false;
      return "found";
    }
    if (++ts.expanded > ts.budget) {
      search.capped = true;
      return "tier-capped";
    }
    for (const nb of strategy.neighbors(ctx, cur.node)) {
      const rdx = nb.x - start.x, rdz = nb.z - start.z;
      if (rdx * rdx + rdz * rdz > maxR2) continue;
      const nk = cellKey(nb);
      // Deep wet goal columns must be entered, not cruised into at the
      // surface: a cruise/support arrival into a deep goal XZ at its
      // surface — or any diagonal wet edge into it, whose corner clip
      // grazes the neighbour column on the way in — prices out, and so
      // does becoming wet anywhere else (a dry→wet edge into a
      // non-goal column: entering the wrong column first, however the
      // route later doubles back). Cardinal column entries into the
      // goal column stay free. Dropping the surcharges on the
      // capped-tier retry strips both (any route beats none).
      let g = cur.g + nb.cost;
      // Seam tie-break (see NAV_SEAM_TIE_EPS): seam edges pay an
      // epsilon less so an equal-cost seam route (the diagonal a lane
      // can run) beats the drop-and-climb route it cannot.
      if (nb.seam) g -= NAV_SEAM_TIE_EPS;
      if (!search.deepPenaltyOff && nb.wet === true && goalsDeep?.size) {
        const nkXZ = nb.x + "," + nb.z;
        const deepHere = goalsDeep.has(nkXZ) && goalsWet.get(nkXZ)?.has(nb.surface) === true;
        const badArrival = deepHere
          && (nb.kind === "cruise" || nb.kind === "support" || (nb.x !== cur.node.x && nb.z !== cur.node.z));
        const wrongEntry = !deepHere && cur.node.wet !== true;
        if (badArrival || wrongEntry) g += NAV_DEEP_ENTRY_PENALTY;
      }
      if (g >= (gScore.get(nk) ?? Infinity)) continue;
      gScore.set(nk, g);
      came.set(nk, cur.node);
      let h = Infinity;
      for (const goal of goalCells) h = Math.min(h, heuristic(nb, goal));
      open.push({ f: g + h, g, order: ts.order++, node: nb });
    }
  }
  return "tier-proven";
}

// Run the search until the slice runs out (sliceMs), a plan is found, or
// every tier is decided. A suspended search keeps its frontier: resume it
// with another stepSearch instead of planning from zero.
export function stepSearch(search, sliceMs = Infinity) {
  if (search.plan || search.finished) return search;
  const sliceEnd = Math.min(performance.now() + sliceMs, search.deadlineAt);
  for (;;) {
    if (!search.tierState && !primeTierSearch(search)) {
      search.finished = true;
      return search;
    }
    if (search.plan) return search;
    const outcome = stepTierSearch(search, sliceEnd);
    if (outcome !== "tier-capped" && outcome !== "tier-proven") return search;
    // A deep-penalized search can spend its whole node budget expanding
    // the flat frontier (every f below the first penalized edge's)
    // without ever reaching the goal: capped is not "no route", it is
    // "the penalty priced the route out of the budget". Retry the same
    // tier once with the deep-entry penalty stripped — guided geometric
    // search finds the cruise route instead of reading unknown forever.
    // A timed-out tier never retries (its deadline already ruled; soak
    // slices rely on it), and a retry that caps again finishes unknown.
    if (outcome === "tier-capped" && !search.deepPenaltyOff) {
      search.deepPenaltyOff = true;
      search.capped = false;
      search.tierState = null;
      continue;
    }
    search.deepPenaltyOff = false;
    search.tierState = null;
    search.tier++;
  }
}

// The goal cells a plan may use. A huge target would make the search
// explode (the goal set is read per expanded node), so only the cells
// nearest the mob are considered — the closest part of the target is
// what the mob walks to anyway.
export const NAV_MAX_GOALS = 32768;

function capGoals(goalCells, start) {
  if (goalCells.length <= NAV_MAX_GOALS) return goalCells;
  const sorted = [...goalCells].sort((a, b) => {
    const da = heuristic(start, a);
    const db = heuristic(start, b);
    if (da !== db) return da - db;
    if (a.x !== b.x) return a.x - b.x;
    if (a.y !== b.y) return a.y - b.y;
    return a.z - b.z;
  });
  return sorted.slice(0, NAV_MAX_GOALS);
}

// --- dynamic replanning ---------------------------------------------------
// The best route NOW, not the route at assign time: voxel writes recorded
// by the store (store.js dirty tracking, on only while a nav is latched)
// are flushed once per tick into per-nav wake flags, and navTick services
// them with the resumable search — the current route stays walked until a
// validated replacement lands (a hold only when a blockage is imminent
// and unresolved), a proven-dead target gives up,
// and an inconclusive (capped) search keeps the old route for the stall
// safety net below. Two wake reasons: "blocked" (a write lands in the
// footprint of a remaining path cell — support, body, headroom, or a
// diagonal's orthogonal corner) and "better" (a write could beat the
// remaining route: the admissible bound mob→cell→goal beats the
// remaining route length by more than NAV_SAME_ROUTE — so opening a
// wall replans at once; random edits near the route stay free). Soak
// heads ride the same motion: a
// proven give-up drops the nav and soak.js requeues the block to pending
// (its own retry), so this layer never touches soak state. A route
// spliced by the local reconnect is valid but not necessarily optimal:
// it queues a background "optimize" wake — one full replan at a time
// across all mobs, sliced like any search while the mob walks the
// spliced route, adopted only when it beats the remaining route by
// more than NAV_SAME_ROUTE (and never a give-up: a route is in hand).
const dynMobs = new Set();

// Background optimization single-flight: after a local splice lands, ONE
// full replan may run at a time across all mobs (the rest keep their
// "optimize" wake queued on their nav). The spliced route is already
// valid, so the full search is pure refinement — sliced at the normal
// rate while the mob walks, adopted only past the shortcut margin.
let dynOptNav = null;
let dynOptOwnerMob = null;
function releaseDynOpt() { dynOptNav = null; dynOptOwnerMob = null; }

function dynRegister(mob) {
  if (!mob) return;
  const was = dynMobs.size;
  dynMobs.add(mob);
  if (!was && dynMobs.size) setDirtyTracking(true);
}

function dynUnregister(mob) {
  if (dynMobs.delete(mob) && !dynMobs.size) setDirtyTracking(false);
}

// Internal target kind for a local reconnect search: the candidate
// cells ARE the goals (no on-top/beside tiers — the route cell itself is
// where the spliced plan rejoins the old line).
registerTargetKind({
  key: "nav-reconnect",
  cells: (t) => (t.cells ?? []).map((c) => ({ x: c.x, y: c.y, z: c.z })),
  goalTiers: (t) => [(t.cells ?? []).map((c) => ({ x: c.x, y: c.y, z: c.z }))],
});

// The wake indexes for one latched plan: its cells as packed store keys
// (consumed cells stay as harmless false positives — revalidation below
// is exact) and the goal nearest the plan start, for the shortcut bound.
// Wet cells ride a fractional feet level (surface − h/3), so they index
// at floor AND ceil y — integer dirty keys could never match the exact
// float. Goal cells index too: a write on an unchosen tier can block or
// open the arrival without touching the latched route cells.
function dynIndexNav(nav) {
  const keys = new Set();
  const add = (c) => {
    const y0 = Math.floor(c.y);
    keys.add(storeKey(c.x, y0, c.z));
    const y1 = Math.ceil(c.y);
    if (y1 !== y0) keys.add(storeKey(c.x, y1, c.z));
  };
  for (const c of nav.path) add(c);
  for (const g of nav.goalCells ?? []) add(g);
  nav._dynCells = keys;
  let best = null, bd = Infinity;
  const s = nav.path[0] ?? { x: 0, y: 0, z: 0 };
  for (const g of nav.goalCells ?? []) {
    const d = heuristic(s, g);
    if (d < bd) { bd = d; best = g; }
  }
  nav._dynGoal = best;
}

// Drain one tick's writes into wake flags on every latched nav. Runs at
// the farm tick head (farm.js) and again inside navTick (headless rigs
// and mobs ticked outside the farm loop): the first caller drains the
// batch and distributes to all registered navs, later callers find it
// empty. Exported for the farm pre-pass, so wakes land even for mobs
// whose navTick is gated that tick (liquid regime, shore hop).
export function flushDynamicNavs() {
  const keys = takeDirtyKeys();
  if (!keys.length) return;
  const cells = keys.map((k) => { const [x, y, z] = keyXYZ(k); return { x, y, z }; });
  for (const mob of [...dynMobs]) {
    const nav = mob.nav;
    if (!nav || mob.alive === false) {
      dynMobs.delete(mob);
      if (dynOptOwnerMob === mob) releaseDynOpt();
      continue;
    }
    if ((mob.dim ?? currentDim) !== currentDim) continue;
    if (!nav._dynCells) dynIndexNav(nav);
    // The remaining geometric length: a candidate plan's cost is at
    // least its geometric bound, so this stays a necessary-condition
    // filter for the better-wake test below.
    const rem = remainingLength(nav);
    const start = nav.path[navCellIndex(nav)]
      ?? { x: Math.floor(mob.pos.x), z: Math.floor(mob.pos.z) };
    const goal = nav._dynGoal;
    // Both flags are collected over the whole batch (no early break on
    // a blocked hit): a write can land in the route's footprint AND
    // open a better way beside it — e.g. a flat hole mined beside a
    // stepping route. Blocked keeps service priority, but the better
    // possibility rides along (nav._dynBetter) so a false-positive
    // blocked wake (route revalidates intact) falls through to the
    // better search instead of dropping the hole.
    let blocked = false, better = false;
    for (const d of cells) {
      // Blocked: a remaining path cell depends on this write. Inverse of
      // the footprint rule — path cell p reads voxels at p.y−1 (support)
      // through p.y+2 (headroom), x/z within one (diagonal corners), and
      // the ground scan under p reaches 8 deep, so a write up to 8 below
      // p (or 2 above) can change p's walkability: p.y ∈ [d.y−2, d.y+8].
      if (!blocked) {
        for (let px = d.x - 1; px <= d.x + 1 && !blocked; px++) {
          for (let pz = d.z - 1; pz <= d.z + 1 && !blocked; pz++) {
            for (let py = d.y - 2; py <= d.y + 8; py++) {
              if (nav._dynCells.has(storeKey(px, py, pz))) { blocked = true; break; }
            }
          }
        }
      }
      // Better: only a write that could beat the remaining route
      // wakes a replan (the bound is admissible: octile ≤ any walk).
      if (!better && goal && rem > NAV_SAME_ROUTE) {
        const yLo = Math.min(start.y ?? 0, goal.y ?? 0) - 3;
        const yHi = Math.max(start.y ?? 0, goal.y ?? 0) + 3;
        if (d.y >= yLo && d.y <= yHi
          && heuristic(start, d) + heuristic(d, goal) < rem - NAV_SAME_ROUTE) {
          better = true;
        }
      }
      if (blocked && better) break;
    }
    if (better) nav._dynBetter = true;
    const want = blocked ? "blocked" : better ? "better" : null;
    if (want) nav._dynWant = (want === "blocked" || nav._dynWant === "blocked") ? "blocked" : want;
  }
  if (!dynMobs.size) setDirtyTracking(false);
}

// Exact revalidation of a route (or a candidate plan, index 0) against
// the live voxels, replaying the strategy's own neighbour rule — a
// found plan whose cells were written over mid-search reads stale here.
// Returns the index of the first invalid cell (the destination of the
// first broken transition, or `from` itself when that cell no longer
// walks), or -1 when the tail from `from` stands.
function firstInvalidCell(mob, cells, from, capabilities) {
  if (!cells?.length) return Math.max(0, from ?? 0);
  const strategy = pickStrategy(capabilities ?? resolveCapabilities(mob, {}));
  if (!strategy) return Math.max(0, from ?? 0);
  const ctx = makeCtx(mob, mob.maxDrop ?? 1, null, capabilities);
  const start = Math.max(0, from ?? 0);
  const first = cells[start];
  if (first && !first.wet && !ctx.walkable(first.x, first.y, first.z)) return start;
  for (let i = start; i + 1 < cells.length; i++) {
    const a = cells[i], b = cells[i + 1];
    let ok = false;
    for (const nb of strategy.neighbors(ctx, a)) {
      if (nb.x !== b.x || nb.y !== b.y || nb.z !== b.z) continue;
      if (b.wet && (!nb.wet || Math.abs((nb.surface ?? 0) - (b.surface ?? 0)) > 1e-3)) continue;
      ok = true;
      break;
    }
    if (!ok) return i + 1;
  }
  return -1;
}

function pathStillValid(mob, nav) {
  if (!nav.path?.length) return false;
  return firstInvalidCell(mob, nav.path, navCellIndex(nav), nav.capabilities) < 0;
}

// Route metres from the mob's arc position to the start of path cell
// `idx` (the imminent-blockage measure). `idx` is a cell index; the
// cumulative lengths are point-indexed (routeOf) — `cellPoint` maps
// the cell to its first point.
function routeLenTo(nav, idx) {
  const cum = nav.cum;
  if (!cum?.length) return 0;
  const i = Math.max(0, Math.min(cum.length - 2, Math.floor(nav.arc ?? 0)));
  const arcLen = cum[i] + ((nav.arc ?? 0) - i) * (cum[i + 1] - cum[i]);
  const at = nav.cellPoint?.[idx] ?? idx;
  return Math.max(0, (cum[Math.min(at, cum.length - 1)] ?? 0) - arcLen);
}

// Swap a validated plan onto the nav, projecting the mob onto the new
// line (it kept walking while the search ran). Returns nothing.
function adoptDynamicPlan(mob, nav, plan) {
  const route = routeOf(plan.cells);
  nav.path = plan.cells;
  nav.points = route.points;
  nav.cum = route.cum;
  nav.cellPoint = route.cellPoint;
  nav.goalCells = plan.goalCells;
  nav.tier = plan.tier ?? 0;
  nav.moves3D = !!plan.moves3D;
  nav.index = 0;
  nav.arc = 0;
  nav.dev = 0;
  const proj = projectPath(nav, mob.pos);
  if (proj) {
    nav.arc = proj.arc;
    nav.index = Math.max(0, Math.min(nav.points.length - 2, Math.floor(proj.arc)));
    nav.dev = proj.cellD;
  }
  nav.plan = planDirection(nav, nav.arc);
  nav.steer = pointAhead(nav, nav.arc, NAV_PURSUIT);
  nav.pressT = 0;
  nav.stillT = 0;
  nav.lastRem = null;
  nav.wedged = false;
  nav.replans = (nav.replans ?? 0) + 1;
  nav._dynSearch = null;
  nav._dynReason = null;
  nav._dynBetter = false;
  dynIndexNav(nav);
}

// Begin the full mob→target search for a wake. No start cell (airborne,
// embedded) defers to a later tick instead of letting the search read
// "proven" over unprimed tiers; returns false then (wake re-latched).
function beginDynFullSearch(mob, nav, want) {
  const strategy = pickStrategy(nav.capabilities);
  const start = strategy
    ? (strategy.startCell ? strategy.startCell(mob) : startCell(mob))
    : null;
  if (!start) { nav._dynWant = want; return false; }
  const caps = { capabilities: nav.capabilities, ...(nav.caps ?? {}) };
  delete caps.maxMs; // a suspended search must not die on its head cap
  nav._dynSearch = beginSearch(mob, nav.target, caps);
  nav._dynReason = want;
  if (want === "optimize") { dynOptNav = nav; dynOptOwnerMob = mob; }
  return true;
}

// A local attempt failed (window/caps evidence only): skip the local
// retry on this same break and let the full replan decide next tick.
function dynFallbackFull(nav, bad) {
  nav._dynSkipLocalFor = bad;
  if (!nav._dynWant) nav._dynWant = "blocked";
}

// Land a validated replacement plan: swap it in, clear the break state,
// restore any wake queued behind the search, and (after a local splice)
// queue the background optimization when a full replan could conceivably
// beat the spliced route by the margin (admissible bound).
function finishDynAdoption(mob, nav, plan, queueOptimize = false) {
  const want = nav._dynWant;
  adoptDynamicPlan(mob, nav, plan);
  nav._dynBlockedAt = null;
  nav._dynImminent = false;
  nav._dynSkipLocalFor = null;
  if (want && want !== "better") nav._dynWant = want;
  if (queueOptimize && !nav._dynWant && nav._dynGoal) {
    const lb = heuristic({ x: Math.floor(mob.pos.x), z: Math.floor(mob.pos.z) }, nav._dynGoal);
    // Remaining length vs the geometric bound: a splice whose excess
    // over the bound beats the margin is worth optimizing in background.
    if (remainingLength(nav) - lb > NAV_SAME_ROUTE) nav._dynWant = "optimize";
  }
}

// One mob's share of the dynamic layer per nav tick: begin/resume its
// suspended search in a NAV_DYNAMIC_SLICE_MS slice (the imminent slice
// when a blockage is close and unresolved). Returns "adopted", "gaveup",
// "hold" (imminent blockage, search still running — the caller holds the
// mob off the wall), or null (still searching, or nothing pending —
// either way the current route carries this tick).
//
// A "blocked" wake first revalidates exactly: a footprint false positive
// costs no search (unless the flush also flagged a better way beside
// the route — then the full "better" search below runs), and a real
// break yields its index. The first attempt
// is then a LOCAL reconnect — from the last standing cell before the
// break to the still-standing route cells just past it, spliced into
// the old route — whose cost is independent of the mob→goal distance
// (the old full replan took ~1 s across the map while the mob walked
// into the wall). Local failure (proven within its window, capped, or a
// splice that no longer validates) falls back to the full replan at the
// next tick, never to a give-up on local evidence.
function serviceDynamicNav(mob) {
  const nav = mob.nav;
  if (!nav) return null;
  if (!nav._dynSearch) {
    let want = nav._dynWant;
    if (!want) return null;
    if (want === "optimize" && dynOptNav && dynOptNav !== nav) {
      // Single-flight: queue behind the running optimization (the wake
      // stays latched on this nav). A stale owner (its nav gone or
      // replaced) releases instead of blocking the queue forever.
      const om = dynOptOwnerMob;
      if (!om || !om.nav || om.nav !== dynOptNav || om.alive === false || !om.nav._dynSearch) {
        releaseDynOpt();
      } else return null;
    }
    nav._dynWant = null;
    nav._dynImminent = false;
    if (want !== "blocked") nav._dynBetter = false;
    if (want === "blocked") {
      const bad = firstInvalidCell(mob, nav.path, navCellIndex(nav), nav.capabilities);
      if (bad < 0) {
        // False positive: the route still stands. But the same write may
        // have opened a better way beside it (a flat hole next to a
        // stepping route sits in the footprint too) — the flush rode
        // that possibility along (nav._dynBetter); serve it as a full
        // "better" search instead of dropping the wake.
        nav._dynBlockedAt = null;
        if (!nav._dynBetter) return null;
        nav._dynBetter = false;
        want = "better";
      } else {
      nav._dynBlockedAt = bad;
      nav._dynImminent = routeLenTo(nav, bad) < NAV_HOLD_DIST;
      const lastValid = bad - 1;
      if (lastValid >= navCellIndex(nav) && nav._dynSkipLocalFor !== bad) {
        const ctx = makeCtx(mob, mob.maxDrop ?? 1, null, nav.capabilities);
        const cand = [];
        const hi = Math.min(nav.path.length - 1, bad - 1 + NAV_LOCAL_WINDOW);
        for (let j = bad; j <= hi; j++) {
          const c = nav.path[j];
          if (!c.wet && !ctx.walkable(c.x, c.y, c.z)) continue;
          // Wet candidates keep their surface: the reconnect match is the
          // same surface rule as a head plan, never a bare XZ hit.
          cand.push(c.wet ? { x: c.x, y: c.y, z: c.z, wet: true, surface: c.surface ?? null }
            : { x: c.x, y: c.y, z: c.z });
        }
        if (cand.length) {
          const startNode = nav.path[lastValid];
          nav._dynSearch = beginSearch(mob, createTarget("nav-reconnect", { cells: cand }), {
            capabilities: nav.capabilities,
            startCellOverride: { x: startNode.x, y: startNode.y, z: startNode.z, wet: !!startNode.wet, surface: startNode.surface ?? null },
            maxNodes: NAV_LOCAL_NODES,
          });
          nav._dynReason = "local";
        }
      }
      }
    }
    if (!nav._dynSearch && !beginDynFullSearch(mob, nav, want)) return null;
  }
  const search = nav._dynSearch;
  stepSearch(search, nav._dynImminent ? NAV_DYNAMIC_SLICE_IMMINENT_MS : NAV_DYNAMIC_SLICE_MS);
  const status = searchStatus(search);
  if (status === "suspended") return nav._dynImminent ? "hold" : null;
  nav._dynSearch = null;
  const reason = nav._dynReason;
  nav._dynReason = null;
  if (reason === "optimize") releaseDynOpt();
  if (status === "found") {
    const plan = search.plan;
    if (reason === "local") {
      const bad = nav._dynBlockedAt ?? -1;
      // The rejoin cell: the candidate the local plan landed on.
      let joinIdx = -1, joinD = Infinity;
      for (let j = bad; j < nav.path.length; j++) {
        const c = nav.path[j];
        if (c.x !== plan.goal.x || c.z !== plan.goal.z) continue;
        const d = Math.abs(c.y - plan.goal.y);
        if (d < joinD) { joinD = d; joinIdx = j; }
      }
      const spliced = joinIdx >= bad
        ? [...nav.path.slice(0, bad), ...plan.cells.slice(1), ...nav.path.slice(joinIdx + 1)]
        : null;
      if (spliced && pathStillValid(mob, { path: spliced, index: navCellIndex(nav), capabilities: nav.capabilities })) {
        finishDynAdoption(mob, nav, {
          cells: spliced, goalCells: nav.goalCells, goal: plan.goal,
          tier: nav.tier ?? 0, moves3D: nav.moves3D, cost: plan.cost,
        }, true);
        return "adopted";
      }
      // Stale splice: go full next tick (no loop on the same break).
      dynFallbackFull(nav, bad);
      return null;
    }
    const facet = { path: plan.cells, index: 0, capabilities: nav.capabilities };
    if (!pathStillValid(mob, facet)) {
      // Written over while the search ran: retry next tick (a newer wake
      // may already be queued behind this one). An optimization never
      // retries on its own — the spliced route stands.
      if (reason !== "optimize") nav._dynWant = nav._dynWant ?? reason;
      return null;
    }
    if ((reason === "better" || reason === "optimize") && !(plan.cost < remainingLength(nav) - NAV_SAME_ROUTE)) {
      return null; // no longer better by the margin — keep the route
    }
    finishDynAdoption(mob, nav, plan);
    return "adopted";
  }
  if (reason === "local") {
    // No reconnect inside the local window/caps — evidence about the
    // window only, never about the route: the full replan decides.
    dynFallbackFull(nav, nav._dynBlockedAt);
    return null;
  }
  // An optimization that finds/proves nothing changes nothing: the
  // spliced route in hand is walked regardless (its existence is not
  // in question, only its optimality was).
  if (reason === "optimize") return null;
  if (status === "proven") {
    // No route exists within the head plan's caps: give the target up
    // (the C overlay ends on the dropped nav; a soak head requeues).
    clearNav(mob);
    return "gaveup";
  }
  return null; // unknown (capped): keep the route; stall/flush decides
}

// Assign a target: plan the path and latch it on the mob. Returns the
// plan, or null (no path — the mob keeps walking free and the caller
// knows the target was refused).
export function assignNav(mob, target, opts = {}, preplanned = null) {
  const plan = preplanned ?? planPath(mob, target, opts);
  if (!plan) {
    clearNav(mob);
    return null;
  }
  const route = routeOf(plan.cells);
  // A latched plan outranks the contact lottery: clear any held entry/exit
  // veto so the planned water route stays walkable.
  mob.nav = {
    target,
    path: plan.cells,
    points: route.points,
    cum: route.cum,
    cellPoint: route.cellPoint,
    goalCells: plan.goalCells,
    tier: plan.tier ?? 0,
    moves3D: !!plan.moves3D,
    capabilities: resolveCapabilities(mob, opts),
    // Search caps for mid-route replans: the same radius/node budget
    // the head plan used, so a replan far from the goal cannot spuriously
    // fail under the shipped defaults (undefined-safe: planPath falls
    // back per key). No time box rides along: a stall-triggered replan
    // must not abandon a reachable route on a timeout.
    caps: { maxRadius: opts.maxRadius, maxNodes: opts.maxNodes, maxMs: opts.maxMs },
    index: 0,
    plan: { x: 0, z: 1 },
    steer: null,
    arc: 0,
    dev: 0,
    pressT: 0,
    lastRem: null,
    stillT: 0,
    lastX: mob.pos.x,
    lastZ: mob.pos.z,
    replans: 0,
    _dynWant: null,
    _dynBetter: false,
    _dynSearch: null,
    _dynReason: null,
    _dynCells: null,
    _dynGoal: null,
    _dynBlockedAt: null,
    _dynImminent: false,
    _dynSkipLocalFor: null,
  };
  if (dynOptOwnerMob === mob) releaseDynOpt(); // a fresh assignment moots any running optimization
  dynIndexNav(mob.nav);
  dynRegister(mob);
  return plan;
}

// Within reach of the route's end: the body centre is within its half
// width plus one snout of the final goal cell, at the goal level.
const END_REACH = 0.75;
function reachedEnd(mob, nav) {
  if (isDeepLiquidTerminal(nav)) return false;
  const g = nav.path[nav.path.length - 1];
  if (!g) return false;
  if (navCellIndex(nav) < nav.path.length - 2) return false;
  if (Math.abs(mob.pos.y - goalRefY(mob, g)) > 0.5) return false;
  const reach = (mob.hw ?? 0.3) + END_REACH;
  const dx = mob.pos.x - (g.x + 0.5), dz = mob.pos.z - (g.z + 0.5);
  return dx * dx + dz * dz <= reach * reach;
}

// Unstick escalation for a planned mob (unstick.js calls it when the body
// made no progress at all): at the end of the route it has arrived; else
// the next planned cell is the one the body cannot enter (the planner sees
// a fitting cell, the snout or a peer says otherwise) — route around it.
// A third trip, or no route around, gives the plan up: the mob is never
// held on a route it cannot walk. True when the plan handled the trip.
export const NAV_UNSTICK_MAX = 2;
export function navUnstick(mob, peers = null) {
  const nav = mob.nav;
  if (!nav) return false;
  if (reachedEnd(mob, nav)) { clearNav(mob); return true; }
  nav.unstuck = (nav.unstuck ?? 0) + 1;
  if (nav.unstuck > NAV_UNSTICK_MAX) { clearNav(mob); return false; }
  const next = nav.path[Math.min(nav.path.length - 1, navCellIndex(nav) + 1)];
  if (next) nav.avoid = [...(nav.avoid ?? []), { x: next.x + 0.5, z: next.z + 0.5, r: 0.45 }];
  const caps = { capabilities: nav.capabilities, ...(nav.caps ?? {}) };
  const obstacles = [...peerObstacles(peers, mob), ...(nav.avoid ?? [])];
  const plan = planPath(mob, nav.target, { ...caps, obstacles }) ??
    planPath(mob, nav.target, { ...caps, obstacles: nav.avoid });
  if (!plan) { clearNav(mob); return false; }
  const route = routeOf(plan.cells);
  nav.path = plan.cells;
  nav.points = route.points;
  nav.cum = route.cum;
  nav.cellPoint = route.cellPoint;
  nav.goalCells = plan.goalCells;
  nav.tier = plan.tier ?? 0;
  nav.moves3D = !!plan.moves3D;
  nav.index = 0;
  nav.steer = null;
  nav.dev = 0;
  nav.lastRem = null;
  nav.pressT = 0;
  nav.stillT = 0;
  nav.wedged = false;
  return true;
}

export function clearNav(mob) {
  if (!mob) return;
  const had = mob.nav;
  mob.nav = null;
  if (dynOptOwnerMob === mob) releaseDynOpt();
  if (had) dynUnregister(mob);
  // The stale commit still pointed into the wall: drop it so the mob
  // decides at once (the mover picks a fresh target this very tick)
  // instead of pushing into the wall until the next re-pick. The turn
  // itself stays smooth — the decision is instant, the rotation is not.
  if (mob.roam?.nav) {
    mob.roam = null;
    mob.target = null;
    mob.wanderT = 0;
  }
}

// The planned line as cell centers — the polyline the mob follows — with
// the cumulative length along it (the route comparison reads it). The line
// is 3D: a staircase descends, so the level is part of the line and of its
// length. A spiral folds back on itself in plan (two legs share the same
// footprint one floor apart), and only the level tells them apart.
//
// A tall wet transition expands to two points in the target cell: the
// entry point (target XZ at the entry feet level, navEntryRefY — where
// the body physically enters the liquid) and the ride point (target XZ
// at the float feet level). The mob walks flat into the column, then
// the line rises inside it — pursuit and projection read the entry
// point, never a diagonal shortcut up the column face. Every point
// tags its path cell (`cell`); `cellPoint[i]` is the first point index
// of path cell i. `nav.index` is a point index; cell-indexed reads go
// through navCellIndex (one converter, below).
function routeOf(cells) {
  const points = [];
  const cellPoint = [];
  for (let i = 0; i < cells.length; i++) {
    const c = cells[i];
    if (i > 0 && c.wet === true) {
      const ref = navEntryRefY(cells[i - 1], c, null);
      const top = c.surface ?? c.y;
      if (ref != null && top != null && Math.abs(top - ref) > 1 + NAV_LEVEL_EPS) {
        cellPoint[i] = points.length;
        points.push({ x: c.x + 0.5, z: c.z + 0.5, y: ref, cell: i });
      }
    }
    if (cellPoint[i] == null) cellPoint[i] = points.length;
    points.push({ x: c.x + 0.5, z: c.z + 0.5, y: c.y, cell: i });
  }
  const cum = [0];
  for (let i = 0; i + 1 < points.length; i++) {
    cum.push(cum[i] + Math.hypot(points[i + 1].x - points[i].x, points[i + 1].z - points[i].z,
      (points[i + 1].y ?? 0) - (points[i].y ?? 0)));
  }
  return { points, cum, length: cum[cum.length - 1] ?? 0, cellPoint };
}

function segLen(pts, i) {
  const a = pts[i], b = pts[i + 1];
  if (!b) return 0;
  return Math.hypot(b.x - a.x, b.z - a.z, (b.y ?? 0) - (a.y ?? 0));
}

// Goal level for the arrival checks: the goal's own level, or the ride
// level of its eligible liquid surface (wetSurfaceForGoal — the same
// read that matched the wet node — through liquidRideLevelFor: the
// natural float level, or the lid drift below it). Arrival reads the
// level the body actually rides at the terminal stance; keying it to
// the surface made every lidded arrival unreachable (the drift sits
// ~a body height below the surface, outside every tolerance) and the
// mob spun on its goal cell forever.
function goalRefY(mob, g) {
  const surface = wetSurfaceForGoal(g);
  if (surface == null) return g.y;
  return liquidRideLevelFor(mob, g.x + 0.5, g.z + 0.5, surface)?.y ?? surface;
}

// Deep wet arrival: crossing the targeted cell itself is the
// objective — the body centre reaches the cell's centre while the body
// still overlaps the cell, mid-rise, and the nav ends that tick (the
// shadow runs under the liquid regime too, so the stop is immediate,
// not at the surface above). A body already above the cell (spawned
// or cruised over it at the surface) never reads crossed — the
// surface arrival below owns those.
function crossedDeepTarget(mob, nav) {
  const term = nav.path[nav.path.length - 1];
  if (term?.wet !== true) return null;
  const cells = wetDeepTargetCells(nav.target, term);
  if (!cells.length) return null;
  const hw = mob.hw ?? 0.3;
  const midY = mob.pos.y + (mob.h ?? 1) / 2;
  for (const c of cells) {
    if (midY < c.y + 0.5 || mob.pos.y >= c.y + 1) continue;
    if (mob.pos.x + hw <= c.x || mob.pos.x - hw >= c.x + 1) continue;
    if (mob.pos.z + hw <= c.z || mob.pos.z - hw >= c.z + 1) continue;
    return c;
  }
  return null;
}

// Deep liquid terminal: the route ends in a wet cell whose targeted
// cells include liquid (an aimed water block mid-column). Passing
// over it at the surface is NOT an arrival — only crossing the
// targeted cell is (crossedDeepTarget above) — so every surface-based
// arrival read below stands down for these plans. A solid submerged
// block keeps the surface contract: the body can never cross its cell.
function isDeepLiquidTerminal(nav) {
  const term = nav.path?.[nav.path.length - 1];
  if (term?.wet !== true) return false;
  return wetDeepTargetCells(nav.target, term)
    .some((c) => isLiquid(getBlock(c.x, c.y, c.z)));
}

// Arrived: the mob stands on one of the target blocks — its centre is
// over the goal cell, at the goal level. A deep wet terminal first:
// crossing the targeted cell ends the plan before the surface reads.
function arrivedAtGoal(mob, nav) {
  const crossed = crossedDeepTarget(mob, nav);
  if (crossed) return crossed;
  if (isDeepLiquidTerminal(nav)) return null;
  for (const g of nav.goalCells) {
    if (Math.abs(mob.pos.y - goalRefY(mob, g)) > 0.5) continue;
    const dx = mob.pos.x - (g.x + 0.5);
    const dz = mob.pos.z - (g.z + 0.5);
    if (Math.abs(dx) <= 0.5 && Math.abs(dz) <= 0.5) return g;
  }
  return null;
}

// Pressed at the goal: the mob's body is over the target block but it
// cannot centre itself there — a corridor end wall leaves its nose
// nowhere to go, so the last cell is only ever occupied up to the wall.
// Counted as reached once the mob has stopped advancing (the caller
// checks the stall clock).
//
// Only the on-top tier has this fallback: there the goal cell IS the
// target block, and the mob's body over it means it stood on the block.
// Beside the block (the side tier) the goal cell is a neighbour, and a
// body over that neighbour is not an arrival — the mob still has to walk
// the last step to touch the block.
function pressedAtGoal(mob, nav) {
  if (isDeepLiquidTerminal(nav)) return null;
  if ((nav.tier ?? 0) !== 0) return null;
  if (navCellIndex(nav) < nav.path.length - 2) return null;
  const reach = (mob.hw ?? 0.3) + 0.5;
  for (const g of nav.goalCells) {
    if (Math.abs(mob.pos.y - goalRefY(mob, g)) > 0.5) continue;
    const dx = mob.pos.x - (g.x + 0.5);
    const dz = mob.pos.z - (g.z + 0.5);
    if (dx * dx + dz * dz <= reach * reach) return g;
  }
  return null;
}

// Pressed at the side: the tier-1 counterpart of the above. A long nose
// (cow) presses the target block while the body stands a hair outside the
// arrival square — close enough that no step fits anymore, far enough
// that the centre test never fires. The stall clock already proved the
// mob cannot walk the last hair: nose on the block plus body at the goal
// cell reads as contact (the target definition), not as a stall.
function pressedAtSide(mob, nav) {
  if ((nav.tier ?? 0) === 0) return null;
  if (navCellIndex(nav) < nav.path.length - 2) return null;
  const kind = targetKind(nav.target?.key);
  // Default tiers only: the side goals are the lateral neighbours of the
  // target blocks, so a goal cell maps back to its block. A custom
  // goalTiers shape owns unknown geometry and keeps the exact behaviour.
  if (!kind || kind.goalTiers) return null;
  const near = [];
  const reach = (mob.hw ?? 0.3) + 0.6;
  for (const g of nav.goalCells) {
    if (Math.abs(mob.pos.y - goalRefY(mob, g)) > 0.5) continue;
    const dx = mob.pos.x - (g.x + 0.5);
    const dz = mob.pos.z - (g.z + 0.5);
    if (dx * dx + dz * dz <= reach * reach) near.push(g);
  }
  if (!near.length) return null;
  const blocks = new Set(targetCells(nav.target).map((c) => `${c.x},${c.y},${c.z}`));
  const r = (mob.nose?.r ?? 0.2) + 0.05;
  const nx = mob.pos.x + Math.sin(mob.yaw) * (mob.nose?.along ?? 0.3);
  const nz = mob.pos.z + Math.cos(mob.yaw) * (mob.nose?.along ?? 0.3);
  for (const g of near) {
    const cands = [[g.x - 1, g.z], [g.x + 1, g.z], [g.x, g.z - 1], [g.x, g.z + 1]];
    for (const [bx, bz] of cands) {
      if (!blocks.has(`${bx},${g.y},${bz}`)) continue;
      const cx = Math.min(Math.max(nx, bx), bx + 1);
      const cz = Math.min(Math.max(nz, bz), bz + 1);
      if ((nx - cx) * (nx - cx) + (nz - cz) * (nz - cz) <= r * r) return g;
    }
  }
  return null;
}

// Closest point on the planned line: a narrow window around the current
// arc (the path may fold back on itself, so a wide scan could jump to the
// wrong leg) with a global fallback when the mob is far off the line.
// The projection is 3D: on a spiral two legs share the same footprint one
// floor apart, and only the level tells the mob's own leg from the one
// above it.
function projectPath(nav, pos) {
  const pts = nav.points;
  if (pts.length < 2) return null;
  let best = null;
  let cellD = Infinity;
  const scan = (from, to) => {
    for (let i = from; i < to; i++) {
      const a = pts[i], b = pts[i + 1];
      const dx = b.x - a.x, dz = b.z - a.z, dy = (b.y ?? 0) - (a.y ?? 0);
      const len2 = dx * dx + dz * dz;
      let t = 0;
      if (len2 > 1e-9) t = Math.max(0, Math.min(1, ((pos.x - a.x) * dx + (pos.z - a.z) * dz) / len2));
      const px = a.x + dx * t, pz = a.z + dz * t, py = (a.y ?? 0) + dy * t;
      const d = Math.hypot(pos.x - px, pos.z - pz, (pos.y ?? 0) - py);
      if (!best || d < best.d) best = { d, x: px, z: pz, arc: i + t };
      // The distance to the nearest planned CELL — the band the mob's
      // centre must stay inside.
      const dc = Math.min(
        Math.hypot(pos.x - a.x, pos.z - a.z),
        Math.hypot(pos.x - b.x, pos.z - b.z));
      if (dc < cellD) cellD = dc;
    }
  };
  scan(Math.max(0, nav.index - 2), Math.min(pts.length - 1, nav.index + 4));
  if (!best || best.d > 2.5) {
    best = null;
    cellD = Infinity;
    scan(0, pts.length - 1);
  }
  best.cellD = cellD;
  return best;
}

// The point on the planned line `dist` metres ahead of the arc position —
// the pure-pursuit target. It always lies ON the path, so the mob walks
// the plan instead of a straight-line shortcut that leaves it.
function pointAhead(nav, arc, dist) {
  const pts = nav.points;
  let i = Math.max(0, Math.min(pts.length - 2, Math.floor(arc)));
  let used = (arc - i) * segLen(pts, i);
  let need = dist;
  while (i < pts.length - 1) {
    const len = segLen(pts, i);
    const left = len - used;
    if (need <= left) {
      const t = len > 1e-9 ? (used + need) / len : 0;
      const a = pts[i], b = pts[i + 1];
      return { x: a.x + (b.x - a.x) * t, z: a.z + (b.z - a.z) * t };
    }
    need -= left;
    used = 0;
    i++;
  }
  const last = pts[pts.length - 1];
  return { x: last.x, z: last.z };
}

// The planned direction at the mob's position: the edge it is heading
// into (the segment ahead of the projection), as a unit vector. The
// primitives read it as the plan's preferred direction — the corridor
// servo takes the exit it points at, and a rail that runs the other way
// is dropped.
function planDirection(nav, arc) {
  const pts = nav.points;
  if (pts.length < 2) return { x: 0, z: 1 };
  const i = Math.max(0, Math.min(pts.length - 2, Math.ceil(arc - 1e-6)));
  const a = pts[i], b = pts[i + 1];
  const dx = b.x - a.x, dz = b.z - a.z;
  const len = Math.hypot(dx, dz) || 1;
  return { x: dx / len, z: dz / len };
}

// Does the plan allow a rail (a 1-wide lane or a wall ride) heading
// this way? A rail that runs against the plan is dropped: the plan's
// steering owns the mob. True when there is no plan.
export function navPlanAllows(mob, axis) {
  const nav = mob?.nav;
  if (!nav?.plan) return true;
  const [dx, dz] = dirVec(axis);
  return dx * nav.plan.x + dz * nav.plan.z >= NAV_PLAN_DOT;
}

// The length still to walk on the current route (from the mob's place
// on it). The route comparison reads it.
function remainingLength(nav) {
  const cum = nav.cum;
  if (!cum || cum.length < 2) return 0;
  const i = Math.max(0, Math.min(cum.length - 2, Math.floor(nav.arc)));
  const frac = nav.arc - i;
  const seg = cum[i + 1] - cum[i];
  const total = cum[cum.length - 1];
  return Math.max(0, total - (cum[i] + frac * seg));
}

// Is the new route the same way as the current one? The goal cell and
// the remaining length decide it: a route shifted by a push keeps its
// shape, a detour around a new wall is longer. When there is nothing
// new to try, the mob gives up instead of pressing on.
function sameRoute(nav, route, goal) {
  if (!goal) return false;
  const sameGoal = nav.goalCells.some((g) => g.x === goal.x && g.y === goal.y && g.z === goal.z);
  if (!sameGoal) return false;
  return Math.abs(route.length - remainingLength(nav)) <= NAV_SAME_ROUTE;
}

// How far the mob's centre strays from the planned cells. The mover reads
// it to end a rail that drifts off the band.
export function navPathDistance(mob) {
  return mob?.nav?.dev ?? 0;
}

// Is this cell inside the band around the planned line? A ride's corner
// take must land on the path, not beside it.
export function navCellOnPath(mob, x, z) {
  const nav = mob?.nav;
  if (!nav) return true;
  const cx = x + 0.5, cz = z + 0.5;
  const near = (from, to) => {
    let best = Infinity;
    for (let i = Math.max(0, from); i < Math.min(nav.points.length, to); i++) {
      const p = nav.points[i];
      const d = Math.hypot(cx - p.x, cz - p.z);
      if (d < best) best = d;
    }
    return best;
  };
  let best = near(nav.index - 2, nav.index + 6);
  if (best > 2.5) best = near(0, nav.points.length);
  return best <= NAV_BAND;
}

// Is this cell on the remaining planned path? The mouth machinery asks
// before it draws: a mouth that does not serve the plan never hijacks
// the goal.
export function navOnPath(mob, x, z, radius = 1.2) {
  const nav = mob?.nav;
  if (!nav) return true;
  const r2 = radius * radius;
  for (let i = navCellIndex(nav); i < nav.path.length; i++) {
    const c = nav.path[i];
    const dx = c.x + 0.5 - x, dz = c.z + 0.5 - z;
    if (dx * dx + dz * dz <= r2) return true;
  }
  return false;
}

// Planned flight edges: one level-changing plan edge, dry integer
// levels only (wet edges keep the planned-fall / float reads), one
// cell step, cardinal or diagonal. A diagonal carrying a solid core
// reports its crossing `via`. Flat edges are never flight edges: a
// flight's marches (nextMarch) absorb the plan's flat jogs between
// level landings, and a flat-only leg keeps the ordinary pursuit.
// One level edge of the plan at index j, or null.
function flightEdgeAt(nav, mob, j) {
  const a = nav.path[j], b = nav.path[j + 1];
  if (!a || !b || a.wet || b.wet) return null;
  if (!Number.isInteger(a.y) || !Number.isInteger(b.y)) return null;
  const dx = b.x - a.x, dz = b.z - a.z;
  if (Math.abs(dx) > 1 || Math.abs(dz) > 1 || (!dx && !dz)) return null;
  if (b.y === a.y) return null;
  const via = stepEdge(mob, a, b)?.via ?? null;
  return {
    j, from: a, to: b, sign: Math.sign(b.y - a.y),
    heading: Math.atan2(dx, dz),
    land: { x: b.x + 0.5, z: b.z + 0.5 }, landY: b.y, viaY: a.y, via,
  };
}

// A latched planned flight (the yellow step commit's queue over plan
// cells): an axis (the exact grid heading of the issuing edge), a
// sign, the takeoff level, and the axis line anchored on the first
// landing's centre. Its marches are points ON that line where the
// ground steps to the next plan level — the yellow scan's landings
// along its heading, not the plan cells: a plan may weave flat and
// cardinal jogs (and drift a cell) around the flight line, and
// following those cells or their headings is the between-treads
// flicker. The plan only bounds the flight: a march exists while the
// plan ahead holds the next level within lateral reach of the line.
// The flight ends there (a turn, a sign change, the foot) and the
// next flight latches with its own axis, like the yellow chain
// re-detects. A march whose plan cell is entered by a consecutive
// diagonal edge carrying a core crossing walks its `via` first.
function nextMarch(nav, mob, fl) {
  const dirX = Math.sin(fl.axisYaw), dirZ = Math.cos(fl.axisYaw);
  const perpX = Math.cos(fl.axisYaw), perpZ = -Math.sin(fl.axisYaw);
  const want = fl.level + fl.sign;
  let cell = null, cellJ = -1, cellAlong = 0;
  for (let j = fl.planJ + 1; j < nav.path.length; j++) {
    const c = nav.path[j];
    if (c.wet || !Number.isInteger(c.y)) continue;
    if (c.y !== want) continue;
    const lat = (c.x + 0.5 - fl.ref.x) * perpX + (c.z + 0.5 - fl.ref.z) * perpZ;
    const along = (c.x + 0.5 - fl.ref.x) * dirX + (c.z + 0.5 - fl.ref.z) * dirZ;
    if (Math.abs(lat) > 1.75 || along <= fl.marchAlong + 0.3) continue;
    cell = c; cellJ = j; cellAlong = along;
    break;
  }
  if (!cell) return null;
  // The march point: the projection of the march cell's centre on
  // the axis (the yellow scan aims at landing centres — a point just
  // past the shared corner is within arrival radius of a body still
  // standing on the takeoff tread, and the drive stops there waiting
  // for a touchdown that needs the stance, deadlocking until the
  // replan net fires). On a weaving plan the projection can land on
  // a corner between cells: walk outward from the centre along the
  // axis to the first point whose ground is the next level, and still is
  // a half-body further on: the corner of a turning tread carries nobody.
  const carries = (x, z) => windowGroundAt(mob, x, z, want) === want;
  let point = null, pointAlong = 0;
  for (let d = 0; d <= 0.6 && !point; d += 0.1) {
    for (const a of d === 0 ? [cellAlong] : [cellAlong - d, cellAlong + d]) {
      if (a <= fl.marchAlong + 0.3) continue;
      const px = fl.ref.x + dirX * a, pz = fl.ref.z + dirZ * a;
      if (carries(px, pz) && carries(px + dirX * mob.hw, pz + dirZ * mob.hw)) { point = { x: px, z: pz }; pointAlong = a; break; }
    }
  }
  if (!point) return null;
  // The march is a step like any other when the axis runs cell to cell; where
  // the plan weaves off it, the dock reads the plan's own cells instead.
  const to = { x: Math.floor(point.x), y: want, z: Math.floor(point.z) };
  const lip = { x: to.x - Math.round(dirX), y: fl.level, z: to.z - Math.round(dirZ) };
  const step = stepEdge(mob, lip, to);
  fl.planJ = cellJ;
  fl.marchAlong = pointAlong;
  return { point, level: want, viaY: fl.level, via: step?.via ?? null, cell, step: step && { lip, cell: to, ...step } };
}

// Build the flight issuing at plan index j0 (a level edge): axis and
// sign from that edge, the axis line anchored on its landing centre,
// first march is that landing itself.
function buildFlight(nav, mob, j0) {
  const first = flightEdgeAt(nav, mob, j0);
  if (!first) return null;
  const fl = {
    sign: first.sign, axisYaw: first.heading,
    ref: first.land, level: first.viaY, planJ: j0 + 1, marchAlong: 0,
    march: null, fromCell: first.from, fresh: true,
  };
  fl.march = {
    point: first.land, level: first.landY, viaY: first.viaY, via: first.via, cell: first.to,
    step: { lip: first.from, cell: first.to, dy: first.landY - first.viaY, via: first.via },
  };
  return fl;
}

// Touchdown on the head march: the yellow arrival read (roam.js step
// arrival) transposed to the axis — the body has progressed to the
// march point along the axis and stands at (or, on a hop landing that
// overshoots the point, already past) the march level, feet on the
// stance, supported. Mid-fall and mid-hop poses fail the feet
// clause, so the segment keeps its locked line until the body truly
// stands beyond; the along clause stops a straddle (feet already
// reading the next tread at the lip) from skipping the march.
function flightTouched(mob, fl) {
  const m = fl.march;
  if (!m) return false;
  const lvl = commitStanceCellY(mob);
  if (lvl == null || fl.sign * (lvl - m.level) < 0) return false;
  if (mob.pos.y > lvl + 0.05) return false;
  if (!hasSupport(mob.pos.x, mob.pos.y, mob.pos.z, mob.hw)) return false;
  const dirX = Math.sin(fl.axisYaw), dirZ = Math.cos(fl.axisYaw);
  const along = (mob.pos.x - fl.ref.x) * dirX + (mob.pos.z - fl.ref.z) * dirZ;
  return along >= fl.marchAlong - 0.45;
}

// Publish the plan as the mob's commit: the existing roam commit drives
// the pursuit target, so the movement primitives (open roam, wall-follow,
// 1-wide, 2-wide) do the walking — the planner only chooses where. An
// entry commit owns the mob meanwhile (the mouth machinery drives it).
function publishNavCommit(mob, tx, tz, extra = {}) {
  const heading = Math.atan2(tx - mob.pos.x, tz - mob.pos.z);
  const target = { x: tx, z: tz };
  mob.target = target;
  mob.wanderT = NO_EXPIRY;
  // The plan republishes the commit every tick, which used to wipe the
  // anti-orbit rotation counter (roam.js) back to zero each time — a nav
  // pirouette could never trip it. Carry the counter across republications
  // (fresh plans start from zero); the guard drops the commit like any
  // other lost roam stride.
  const rot = mob.roam?.nav === true ? (mob.roam.rot ?? 0) : 0;
  mob.roam = { mode: "commit", heading, target, tgt: target, t: 0, span: NO_EXPIRY, runT: 0, nav: true, rot, ...extra };
  return true;
}

// Does the step turn away from the direction the mob still has to walk to
// reach its takeoff cell?
function doublesBack(mob, e) {
  const wx = e.from.x + 0.5 - mob.pos.x, wz = e.from.z + 0.5 - mob.pos.z;
  return wx * (e.to.x - e.from.x) + wz * (e.to.z - e.from.z) < 0;
}

// Is the mob off the line of the step (it stood aside, was pushed)? It lines up
// first: going down off the line, a flank would hang over the void.
function beside(mob, e, off) {
  const dx = e.to.x - e.from.x, dz = e.to.z - e.from.z;
  return Math.abs((mob.pos.x - e.from.x - 0.5) * dz - (mob.pos.z - e.from.z - 0.5) * dx) > off * Math.hypot(dx, dz);
}

// Walk onto a takeoff cell before a step around a corner. The plan's own
// direction already bends past it there, so the rails are told this one.
// `lineUp`: on the cell but off the line of a plain descent (mover.js stepDock).
function walkOnto(mob, cell, lineUp = false) {
  const dx = cell.x + 0.5 - mob.pos.x, dz = cell.z + 0.5 - mob.pos.z, d = Math.hypot(dx, dz);
  if (d > 1e-3) mob.nav.plan = { x: dx / d, z: dz / d };
  // In a 1-wide the rail walks it there; anywhere else none may take over.
  if (mob._onewide) return publishNavCommit(mob, cell.x + 0.5, cell.z + 0.5);
  dropLane(mob);
  return publishNavCommit(mob, cell.x + 0.5, cell.z + 0.5, { diag: true, lineUp });
}

// The path-cell index `nav.index` (a point index on the planned line,
// see routeOf) currently sits in: the point's `cell` tag. The one
// converter behind every cell-indexed read (path slices, goal checks,
// fall detection); point-indexed reads (projection window, arc math)
// use `nav.index` raw. A nav without points (hand-built stubs) reads
// the index as the cell directly.
export function navCellIndex(nav) {
  if (!nav?.path?.length) return 0;
  const raw = Math.max(0, nav.index ?? 0);
  const tagged = nav.points?.[raw]?.cell;
  return Math.max(0, Math.min(tagged ?? raw, nav.path.length - 1));
}

// The planned cell index clamped onto the route (the one clamp behind
// every remaining-tail read: shadow projection, fall detection,
// liquid-drive steering).
export function navIndex(nav) {
  return navCellIndex(nav);
}

// The planned cell the shadow projection currently reads (null with
// no latched plan).
export function navCurrentCell(mob) {
  const nav = mob.nav;
  return nav?.path?.length ? nav.path[navIndex(nav)] : null;
}

// The first remaining planned cell outside the mob's own cell (the
// last cell when the plan ends under the mob): the liquid drive's
// goal cell when a nav is latched. The shadow projection keeps index
// and steer live while the column regime preempts navTick, so this
// reads fresh there too.
export function navAheadCell(mob) {
  const path = mob.nav?.path;
  if (!path?.length) return null;
  for (let i = navIndex(mob.nav); i < path.length; i++) {
    const c = path[i];
    if (c.x !== Math.floor(mob.pos.x) || c.z !== Math.floor(mob.pos.z)) return c;
  }
  return path[path.length - 1];
}

// The first remaining wet cell of the route: the column the plan
// enters and rises in. The liquid drive's commitment read — arming
// and the enter aim belong to this column, never to whatever tall
// liquid a heading cone happens to touch first. Null when the route
// holds no wet cell ahead.
export function navEntryCell(mob) {
  const path = mob.nav?.path;
  if (!path?.length) return null;
  for (let i = navCellIndex(mob.nav); i < path.length; i++) {
    if (path[i].wet === true) return path[i];
  }
  return null;
}

// World point a plan-guided drive steers at: the shadow pursuit point
// ahead on the polyline, else the ahead cell centre.
export function navGoalPoint(mob) {
  const nav = mob.nav;
  if (!nav?.path?.length) return null;
  if (nav.steer) return { x: nav.steer.x, z: nav.steer.z };
  const c = navAheadCell(mob);
  return c ? { x: c.x + 0.5, z: c.z + 0.5 } : null;
}

// One planned fall edge: a wet cell onto a different column whose
// stance sits below the exited surface — a dry landing below it, or
// a strictly lower wet surface. The single predicate behind every
// planned-fall read (commit targeting, stall exemption, liquid
// centring).
function isFallEdge(a, b) {
  return a?.wet === true && b && (b.x !== a.x || b.z !== a.z)
    && ((b.wet !== true && b.y < (a.surface ?? a.y) - 1e-3)
      || (b.wet === true && b.surface != null && a.surface != null && b.surface < a.surface - 1e-3));
}

// The planned fall landing under the mob, or null: the route's next
// wet-to-landing transition (dry cell below the exited surface, or a
// lower wet surface) once the mob stands in the transition's wet
// cell. Latched on the nav (the shadow index flips to the landing
// cell mid-straddle, before the tail clears), cleared on touchdown
// — in the landing cell at/below its stance, or supported there —
// or when the route has moved two cells past the transition. The
// one owner behind the nav commit target, the navTick stall
// exemption and the liquid-column centring; callers pass their
// `supported` read when they have one.
export function plannedFallLanding(mob, supported = false) {
  const nav = mob.nav;
  const path = nav?.path;
  if (!path?.length) return null;
  const idx = navIndex(nav);
  const inCell = (c) => Math.floor(mob.pos.x) === c.x && Math.floor(mob.pos.z) === c.z;
  const atLanding = (land) => inCell(land)
    && (supported || (land.wet ? mob.pos.y < (land.surface ?? land.y) : mob.pos.y <= land.y + 0.05));
  let land = nav._fallLand ?? null;
  if (land) {
    const src = path[land.fromIdx], dst = path[land.fromIdx + 1];
    if (atLanding(land) || idx > land.fromIdx + 2 || !isFallEdge(src, dst) || dst.x !== land.x || dst.z !== land.z) land = null;
  }
  if (!land) {
    for (let i = Math.max(0, idx - 1); i + 1 < path.length; i++) {
      if (!isFallEdge(path[i], path[i + 1])) continue;
      const src = path[i];
      if (inCell(src) || idx === i) land = { ...path[i + 1], fromIdx: i };
      break; // the first fall transition ahead owns the leg
    }
  }
  nav._fallLand = land;
  return land;
}

export function navCommit(mob) {
  const nav = mob.nav;
  if (!nav || !nav.steer) return false;
  if (mob.roam?.entry === true) return false;
  // Waiting beside an entrance (forecast.js stayOut): step aside, or stand.
  const wait = mob._plan?.wait ? mob._plan : null;
  if (wait) {
    nav._flight = null;
    const d = wait.slow > 0 ? 0.6 : 0;
    return publishNavCommit(mob, mob.pos.x + Math.sin(wait.heading) * d, mob.pos.z + Math.cos(wait.heading) * d,
      { heading: wait.heading, hold: d === 0 });
  }
  // On a planned fall leg the commit targets the landing centre, not
  // the pursuit point beyond it: the green fall column is borrowed
  // centred, at any height (the liquid regime does the same under its
  // own drive; this is the legacy-float/dry-drive twin).
  const fallLand = plannedFallLanding(mob);
  const tx = fallLand ? fallLand.x + 0.5 : nav.steer.x;
  const tz = fallLand ? fallLand.z + 0.5 : nav.steer.z;

  // Align-to-take: a flight edge issued while the body still faces off
  // its drive goal pivots in place first (the roam align branch — the
  // entry machinery's own pivot, reused): turning WHILE translating
  // across a 1-wide tread walks the body off its side or grinds the
  // next riser, which is exactly the side-approach failure at an
  // isolated foot tread. The goal is the drive's own yawGoal
  // (stairAimYaw, the one pursuit formula): comparing against the raw
  // heading instead deadlocks off-axis, pivoting forever toward a
  // bearing the body already holds. Straight continuations
  // (err ≤ INTENT_ALIGN_TOL) never pause. Applied only while the body stands
  // on the takeoff tread: once it leaves (fall/hop) the gated drive
  // owns the segment and no pivot can re-aim it mid-flight.
  const alignFor = (heading, land, sign = 1) => {
    // Release on the AXIS error (the hop fires along the axis, and a
    // pivot that stops at the aim's deviation from it lands the next
    // tread already veering). Off the axis line the aim is the
    // drive's target and facing it is enough — pivoting toward the
    // axis from there would deadlock against the aim. Tolerance:
    // tight on a climb (the hop's own alignment, and a pivot held
    // past it keeps the body at the tread centre the arc was solved
    // from), pivot-clear on a descent (no hop waits ahead, and
    // pivoting at every tread landing only slows the fall line).
    const lat = stairLat(mob, heading, land);
    const axisErr = Math.abs(normYaw(heading - mob.yaw));
    if (axisErr <= (sign < 0 ? ALIGN_T : 0.15)) return {};
    if (Math.abs(lat) > STAIR_AXIS_TOL
      && Math.abs(normYaw(stairAimYaw(mob, heading, land) - mob.yaw)) <= INTENT_ALIGN_TOL) return {};
    return { align: true };
  };
  const standingAt = (cell, y) => commitStanceCellY(mob) === y
    && hasSupport(mob.pos.x, mob.pos.y, mob.pos.z, mob.hw)
    && Math.floor(mob.pos.x) === cell.x && Math.floor(mob.pos.z) === cell.z;

  // The latched flight (if any) still matches the plan: advance it on
  // touchdown, march by march, exactly as the yellow chain advances
  // its queue. An exhausted flight releases to the issue scan below
  // the same tick — a turn or a palier re-latches there with its own
  // axis, standing on its takeoff.
  let fl = nav._flight ?? null;
  if (fl) {
    const headCell = nav.path[fl.planJ];
    if (!headCell || headCell.x !== fl.march.cell.x || headCell.z !== fl.march.cell.z
      || headCell.y !== fl.march.level) { nav._flight = null; fl = null; }
  }
  if (fl) {
    while (fl && flightTouched(mob, fl)) {
      fl.fresh = false;
      fl.fromCell = fl.march.cell;
      fl.level = fl.march.level;
      fl.march = nextMarch(nav, mob, fl);
      if (!fl.march) { nav._flight = null; fl = null; }
    }
    if (fl && standingAt(fl.fromCell, fl.level)
      && mob.lane != null
      && Math.abs(normYaw(mob.lane.axis - fl.axisYaw)) > 0.35) {
      // A rail latched across the flight would drive the body
      // cardinally off the flight line (the servo cascade in
      // mover.js refuses to engage one; an older latch is dropped
      // here, at issue, like installStepCommit clears the lane).
      dropLane(mob);
    }
  }
  if (!fl) {
    // No flight latched: issue one when the body is AT its first edge —
    // standing on the takeoff tread, or standing at the takeoff level
    // within reach of it with the straight line to the landing (or to
    // the crossing point) walkable (the scan's own validation). The
    // route itself walks the mob onto the takeoff everywhere else:
    // freezing or engaging early from a pursuit arc was what stalled
    // flights at their boundaries and at isolated foot steps.
    // Only the FIRST level edge ahead is a candidate: issuing a later
    // edge would skip the march the body has not walked yet. Standing
    // on the takeoff cell issues any edge; standing at its level
    // beside it issues a diagonal only (a cardinal early issue cuts
    // the corner tread-to-tread diagonally and clips the flank wall).
    const start = navCellIndex(nav);
    for (let j = start; j < nav.path.length - 1; j++) {
      const e = flightEdgeAt(nav, mob, j);
      if (!e) continue;
      const dFrom = Math.hypot(e.from.x + 0.5 - mob.pos.x, e.from.z + 0.5 - mob.pos.z);
      if (dFrom <= 1.6) {
        const onTakeoff = standingAt(e.from, e.viaY);
        const stanceY = commitStanceCellY(mob);
        const supportedHere = hasSupport(mob.pos.x, mob.pos.y, mob.pos.z, mob.hw);
        const viaPt = e.via ?? e.land;
        const diagonal = e.from.x !== e.to.x && e.from.z !== e.to.z;
        const early = !onTakeoff && diagonal && stanceY === e.viaY && supportedHere
          && segmentWalkable(mob, mob.pos.x, mob.pos.z, viaPt.x, viaPt.z);
        // A climb lines itself up at the dock; a descent has to start lined up.
        // Early, from beside the takeoff, the drive has to be on the line
        // before the edge: the landing lies within 45° of the step's axis.
        const lined = onTakeoff ? e.sign > 0 || !beside(mob, e, 0.3)
          : Math.abs(normYaw(Math.atan2(e.land.x - mob.pos.x, e.land.z - mob.pos.z) - e.heading)) < Math.PI / 4 + 0.05;
        if ((onTakeoff || early) && lined) {
          const built = buildFlight(nav, mob, j);
          if (built) {
            fl = built;
            nav._flight = fl;
            if (mob.lane != null
              && Math.abs(normYaw(mob.lane.axis - fl.axisYaw)) > 0.35) dropLane(mob);
          }
        } else if (stanceY === e.viaY && supportedHere && (e.via || !lined || doublesBack(mob, e))) {
          // A step around a corner, one that turns back on the way to it, or
          // one the mob stands beside is taken from its own tread: walk onto
          // it first, not along the pursuit arc that bends past it — over
          // another edge. Already on it, the dock slides it onto the line.
          return walkOnto(mob, e.from, onTakeoff && !lined && !diagonal);
        }
      }
      break;
    }
  }
  if (!fl) {
    // Gated flat diagonal: the plan edge at the projection is a dry
    // diagonal whose BOTH corner cells fail the datum stance (the seam
    // class of moves.js — checkerboard lattice, surfaces touching at a
    // point). Ordinary pursuit cannot walk it: the axis-separated
    // stride is refused on both axes at the shared corner point (the
    // flank cells are void), so the mob hangs there until the stall
    // net loses the plan, and a 1-wide lane engaging instead traces
    // its own route. Lock the segment like a flight march — diag
    // commit, oblique vector drive, servo stood down — centre to
    // centre along the plan edge: first the current cell's centre
    // (the segment lines meet there, so a turn onto the next edge
    // starts on its axis), then the next cell's centre, align-pivoting
    // on the takeoff centre when misaligned, exactly as a flight
    // issues from its tread.
    const hereY = commitStanceCellY(mob);
    if (hereY != null && hasSupport(mob.pos.x, mob.pos.y, mob.pos.z, mob.hw)) {
      const j = navCellIndex(nav);
      const a = nav.path[j], b = nav.path[j + 1];
      if (a && b && hereY === a.y && !a.wet && !b.wet && b.y === a.y
        && Number.isInteger(a.y) && Number.isInteger(b.y)) {
        const dx = b.x - a.x, dz = b.z - a.z;
        if (dx && dz) {
          const ctx = { mob, canFloat: false, maxDrop: mob.maxDrop ?? 1 };
          const offDatum = (c) => !c || (!c.wet && c.y !== a.y);
          const gated = offDatum(stanceEdge(ctx, a, b.x, a.z))
            && offDatum(stanceEdge(ctx, a, a.x, b.z))
            && diagSweepSupportOk(mob, a.x, a.z, a.y, b.x, b.z);
          if (gated) {
            const heading = Math.atan2(dx, dz);
            const distA = Math.hypot(a.x + 0.5 - mob.pos.x, a.z + 0.5 - mob.pos.z);
            if (distA > 0.4) {
              return publishNavCommit(mob, a.x + 0.5, a.z + 0.5, { heading, diag: true });
            }
            return publishNavCommit(mob, b.x + 0.5, b.z + 0.5,
              { heading, diag: true, ...alignFor(heading, { x: b.x + 0.5, z: b.z + 0.5 }, 1) });
          }
        }
      }
    }
    return publishNavCommit(mob, tx, tz);
  }

  // Drive the head march, iso yellow: the flight axis to the march point in
  // the oblique vector move (driveLockedStair). A step around a corner is
  // hopped from its tread: walk there and wait for the dock (mover.js).
  const e = fl.march;
  if (e.via) {
    const f = fl.fromCell, on = standingAt(f, fl.level);
    return on ? publishNavCommit(mob, mob.pos.x, mob.pos.z, { heading: fl.axisYaw, hold: true, cross: true }) : walkOnto(mob, f);
  }
  const onTakeoffLevel = standingAt(fl.fromCell, fl.level);
  return publishNavCommit(mob, e.point.x, e.point.z,
    { heading: fl.axisYaw, ...(onTakeoffLevel ? alignFor(fl.axisYaw, e.point, fl.sign) : {}),
      diag: true, land: e.point, viaY: e.viaY, landY: e.level });
}

// Shadow projection: arrival + projection onto the planned line + the
// pursuit point ahead, with no commit published and no stall/dynamic
// servicing. The liquid-column regime preempts navTick while armed, but
// its drive must still follow the green route above/inside the liquid —
// so the farm tick runs this shadow instead: index/steer stay live (the
// overlay consumes cells during a climb too) while the stall clocks and
// replans stay parked until the regime releases. Returns false when the
// plan ended (arrived, or no projection left).
export function navShadow(mob) {
  const nav = mob.nav;
  if (!nav) return false;
  if (arrivedAtGoal(mob, nav)) {
    clearNav(mob);
    return false;
  }
  const proj = projectPath(nav, mob.pos);
  if (!proj) {
    // A deep liquid terminal never ends by fiat here either: a
    // single-cell plan spawned at the surface over the aimed column
    // has no line to project onto, but the nav stays until the
    // crossing (or the stall net gives up).
    if (!isDeepLiquidTerminal(nav)) {
      clearNav(mob);
      return false;
    }
    nav.steer = null;
    return true;
  }
  nav.index = Math.max(0, Math.min(nav.points.length - 2, Math.floor(proj.arc)));
  nav.arc = proj.arc;
  nav.dev = proj.cellD;
  nav.plan = planDirection(nav, proj.arc);
  nav.steer = pointAhead(nav, proj.arc, NAV_PURSUIT);
  return true;
}

// One nav tick: project the mob onto the planned line, aim at the point
// ahead on it, watch for stalls (replan, then give up), and publish the
// commit. Returns true while the mob is still navigating.
export function navTick(mob, dt, supported, floating, peers = null) {
  if (!navShadow(mob)) return false;
  const nav = mob.nav;
  // Progress along the route: the remaining length must shrink. A mob
  // that slides along a wall moves plenty but advances on its path not
  // at all — that is the wedged case, and the clock measures the route
  // so it catches it.
  const rem = remainingLength(nav);
  // The baseline moves only when the route really advanced, so a slow
  // walk still counts as progress (the mob may shrink the route by less
  // than the margin per tick).
  const progressed = nav.lastRem == null || rem <= nav.lastRem - NAV_PROGRESS;
  if (progressed) nav.lastRem = rem;
  // Waiting beside an entrance (forecast.js stayOut) is no stall.
  if (progressed || mob._plan?.wait) {
    nav.pressT = 0;
    nav.stillT = 0;
  } else {
    nav.pressT += dt;
  }
  // The body clock: the mob does not move at all (not even a slide
  // along the wall). A mob that slides is still going somewhere; a mob
  // that stands still is wedged.
  const moved = Math.hypot(mob.pos.x - nav.lastX, mob.pos.z - nav.lastZ);
  nav.lastX = mob.pos.x;
  nav.lastZ = mob.pos.z;
  const stride = (mob.speed ?? 1) * dt;
  if (moved < stride * 0.2) nav.stillT += dt;
  else nav.stillT = 0;
  // A planned fall in progress is progress by construction: the 3D
  // projection sticks to the wet segment while the straddle holds the
  // ride level (the tail is still in the water), so the remaining
  // length freezes for exactly the crossing — judging that freeze as a
  // stall replans mid-fall and moves the landing target. A moving or
  // falling body on its fall leg resets the press clock (and re-bases
  // the remaining length); a wedged body keeps the normal net.
  if (plannedFallLanding(mob, supported) && (moved >= stride * 0.2 || (mob.vel?.y ?? 0) < -0.5)) {
    nav.pressT = 0;
    nav.lastRem = rem;
  }
  // Pressed at the goal: the mob is as close as it can get (its body is
  // over the block, its nose has nowhere to go). Counted as reached
  // rather than as a stall — the plan is done, not stuck.
  if (nav.pressT >= NAV_BLOCKED_T && pressedAtGoal(mob, nav)) {
    clearNav(mob);
    return false;
  }
  // Nose pressed against the target block with the body at the side goal:
  // contact, not a stall.
  if (nav.pressT >= NAV_BLOCKED_T && pressedAtSide(mob, nav)) {
    clearNav(mob);
    return false;
  }
  // Wedged at the end of the route: the body stands still within reach of
  // the final goal and the same route was already retried — it is as close
  // as its body (snout included) can get, so it has arrived. A long snout
  // facing a wall beside the goal cell would otherwise press forever.
  if (nav.wedged && nav.stillT >= NAV_BLOCKED_T && reachedEnd(mob, nav)) {
    clearNav(mob);
    return false;
  }
  // Dynamic layer (see flushDynamicNavs): voxel writes since the last tick
  // may have blocked this route or opened a better one — service that
  // before the stall net, on the resumable search, route kept meanwhile.
  flushDynamicNavs();
  const dyn = serviceDynamicNav(mob);
  if (dyn === "gaveup" || !mob.nav) return false;
  if (dyn === "hold") {
    // Imminent blockage, search unresolved: hold position this tick
    // instead of pressing into the wall (the route resumes on adoption).
    publishNavCommit(mob, mob.pos.x, mob.pos.z, { heading: mob.yaw, hold: true });
    return true;
  }
  if (dyn === "adopted") {
    navCommit(mob);
    return true;
  }
  // Wedged: decide now. The replan reads the live mobs as obstacles (a
  // moving one exactly like a parked one), so the route goes around them
  // instead of pushing through; with no route around, the plain plan
  // stands — a peer never makes the path vanish. A new route is adopted
  // at once (the mob turns to it immediately).
  //
  // A route that EXISTS is never abandoned: the mob keeps its target and
  // keeps retrying, so a world that opens (a bridge built, a peer gone,
  // a staircase finished) still delivers it. Only a target no route can
  // reach at all ends the plan — there is nothing left to arrive at.
  // A dynamic search already running owns the decision this tick (the
  // stall net below would only double-spend the same replan).
  if (nav.pressT >= NAV_BLOCKED_T && !nav._dynSearch) {
    nav.pressT = 0;
    nav.replans++;
    // Replan with the head plan's search caps (radius/nodes ride
    // on the nav — no time box: a stall-triggered replan must not
    // abandon a reachable route on a timeout): a replan far from the
    // goal uses the same budget the head plan used instead of failing
    // under the shipped defaults.
    const caps = { capabilities: nav.capabilities, ...(nav.caps ?? {}) };
    // Conservative first: the plain replan (no peer obstacles). If it
    // returns the same route the mob already has, keep that route
    // untouched (wedged): peer obstacles alone must never flip a
    // still-valid route onto a detour — the flip is what sent corner
    // spawns around the platform at ground level (peer beside the
    // seam cell) instead of waiting the peer out on the planned line.
    // Only a plain plan that no longer exists (or a genuinely
    // different route) earns the obstacle search below.
    let plan = null;
    let unknown = false;
    {
      const st = {};
      plan = planPath(mob, nav.target, { ...caps, obstacles: nav.avoid ?? undefined, stats: st });
      unknown = !!(st.capped || st.timedOut);
    }
    let keepRoute = false;
    if (plan && sameRoute(nav, routeOf(plan.cells), plan.goal)) {
      // Nothing new to try. A mob that keeps sliding is still getting
      // somewhere; a mob that stands still cannot walk this route yet.
      // The target stays: the route may open later, and the mob must
      // still arrive.
      nav.wedged = true;
      keepRoute = true;
    }
    if (!keepRoute) {
      const obstacles = [...peerObstacles(peers, mob), ...(nav.avoid ?? [])];
      if (obstacles.length) {
        const st = {};
        const p2 = planPath(mob, nav.target, { ...caps, obstacles, stats: st });
        if (p2) { plan = p2; unknown = !!(st.capped || st.timedOut); }
      }
    }
    if (!keepRoute && !plan) {
      // Unreachable: no route exists now and none can be built. The mob
      // gives the target up — it cannot arrive at what nothing reaches.
      // A capped-out search proves nothing: keep the route (and target)
      // and let the next stall / voxel flush retry.
      if (unknown) nav.wedged = true;
      else {
        clearNav(mob);
        return false;
      }
    }
    if (!keepRoute && plan) {
      const route = routeOf(plan.cells);
      if (sameRoute(nav, route, plan.goal)) nav.wedged = true;
      nav.path = plan.cells;
      nav.points = route.points;
      nav.cum = route.cum;
      nav.cellPoint = route.cellPoint;
      nav.goalCells = plan.goalCells;
      nav.tier = plan.tier ?? 0;
      nav.moves3D = !!plan.moves3D;
      nav.index = 0;
      nav.steer = null;
      nav.dev = 0;
      nav.lastRem = null;
      nav._dynWant = null;
      nav._dynBetter = false;
      nav._dynReason = null;
      nav._dynBlockedAt = null;
      nav._dynImminent = false;
      nav._dynSkipLocalFor = null;
      dynIndexNav(nav);
    }
  }
  navCommit(mob);
  return true;
}
