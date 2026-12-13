// Navigation: how a mob reaches a target. The planner is a cell A* over
// the world's walkable feet cells; the executor drives the existing
// displacement primitives (open roam, wall-follow, 1-wide, 2-wide) along
// the planned cells, so no new locomotion code is introduced.
//
// Debug rendering (one rule, see nav-debug.js): 3D strategies draw cubes
// everywhere; otherwise dry cells draw a floor slab while they hold their
// level and one green cube per level change on the lower cell (takeoff
// cell going up, landing cell going down), while wet cells
// draw a half-height box centred on their liquid surface (cruise, shore,
// air-exit and water-landing legs alike). Only the unconsumed tail
// (path.slice(nav.index)) draws, so walked cells disappear as the mob
// advances.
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
  groundBelow, centerHeadroom, aabbIntersectsSolid, hasSupport, floatLevelAt,
  SHORE_EXIT_EPS, liquidSurface, NO_EXPIRY, commitStanceCellY, effStepUp,
  diagonalSweepFree,
} from "./step.js";
import { liquidDriftLevelAt, liquidLandingBelow } from "./liquidcolumn.js";
import { dropAllowed } from "./livestock.js";
import { dirVec, normYaw } from "./corridor.js";
import { cornerCrossing, stairDiagonal, VIA_LEAVE_DROP } from "./stairs.js";
import { ARRIVE_D } from "./roam.js";
import { mobType, mobCanFloat } from "./registry.js";
import { contactGoalTiers, targetCells, targetKind, registerTargetKind, createTarget } from "./targets.js";

// Traversal strategy registry (stable keys).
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
// order is the priority order (ground walk first).
export function pickStrategy(capabilities) {
  for (const s of TRAVERSAL_STRATEGIES) {
    if ((s.capabilities ?? []).every((c) => capabilities?.[c])) return s;
  }
  return null;
}

// 8-way neighbour order: cardinals first, then diagonals — fixed, so two
// plans over the same world always return the same path.
const DIRS8 = [
  [1, 0], [-1, 0], [0, 1], [0, -1],
  [1, 1], [1, -1], [-1, 1], [-1, -1],
];
// A corner crossing is a detour: the mob walks wide around the core,
// so it costs more than the straight diagonal and the planner prefers
// the cardinal way whenever one exists.
const STAIR_DETOUR_COST = 0.6;

// One floating step from a plan node: water, dry, or a plain lateral air
// exit. Water nodes carry their surface so the search keeps levels
// continuous; dry nodes behave exactly like ground-walk nodes.
function floatStep(ctx, from, x, z) {
  const mob = ctx.mob;
  const cx = x + 0.5, cz = z + 0.5;
  const fl = liquidDriftLevelAt(mob, cx, cz, from.y) ?? floatLevelAt(mob, cx, cz, from.y);
  if (fl) {
    if (from.wet && Math.abs(fl.surface - (from.surface ?? fl.surface)) > 1e-3) return null;
    // Water neighbours only need a continuous level surface with headroom:
    // the hull may graze a bank while crossing (the drive's contact slide
    // resolves it), so no body-fit veto here.
    if (!centerHeadroom(cx, fl.y, cz, mob.h)) return null;
    return { y: fl.y, wet: true, surface: fl.surface };
  }
  if (from.wet) {
    // Plain lateral air exit: free air at the ride level with a real
    // landing below (ground or water) — the same rule the stepper allows.
    // Only past the step-down bound (or onto water): small drops stay on
    // the legacy shore path, so pool rims keep their hop. The fall itself
    // is executed by the shared gravity, so the edge costs one step like
    // any other. Columns that refuse the ride-level fit (a shore at or
    // above it) fall through to the shore rule below.
    if (liquidSurface(cx, from.y, cz, 0.05, mob.h) == null
      && !aabbIntersectsSolid(cx, from.y, cz, mob.hw, mob.h)
      && centerHeadroom(cx, from.y, cz, mob.h)) {
      const landing = liquidLandingBelow(mob, cx, cz, from.y);
      const deep = landing != null
        && (landing.wet || landing.y < from.y - (ctx.maxDrop ?? mob.maxDrop ?? 1) - 1e-3);
      if (deep) {
        if (landing.wet) return { y: landing.y, wet: true, surface: landing.surface };
        if (!ctx.walkable(x, landing.y, z)) return null;
        return { y: landing.y, wet: false, surface: null };
      }
    }
    // Shore exit: a dry landing at most at the water surface level, within
    // the step-down bound; the executor performs the physical hop onto it.
    // The overlay reads this landing flat (slab): the mob hops out onto
    // the shore — a dry landing below the surface (the air-exit fall)
    // keeps the drop cube.
    const g = groundBelow(cx, from.y + 1, cz);
    if (g == null || from.surface == null || g > from.surface + SHORE_EXIT_EPS) return null;
    if (g < from.y - (mob.maxDrop ?? 1) - 1e-3) return null;
    if (aabbIntersectsSolid(cx, g, cz, mob.hw, mob.h)) return null;
    if (!ctx.walkable(x, g, z)) return null;
    return { y: g, wet: false, surface: null };
  }
  const g = ctx.groundLevel(x, z, from.y);
  if (g == null) return null;
  if (!ctx.walkable(x, g, z)) return null;
  return { y: g, wet: false, surface: null };
}

// Floating traversal for walk+float mobs: the dry branch is ground-walk
// unchanged, while reachable water plans at the shared float level and
// only surface-level shores are plannable exits.
function floatWalkNeighbors(ctx, node) {
  const out = [];
  for (const [dx, dz] of DIRS8) {
    const to = floatStep(ctx, node, node.x + dx, node.z + dz);
    if (!to) continue;
    if (dx && dz) {
      const ox = floatStep(ctx, node, node.x + dx, node.z);
      if (!ox) continue;
      const oz = floatStep(ctx, node, node.x, node.z + dz);
      if (!oz) continue;
      // Dry flat diagonals read the ground-walk corner rule: free only
      // when both corners walk dry AT the takeoff level (axis-separated
      // passage), else the body must sweep the shared corner clear —
      // two diagonal ground blocks are a pinch, not a doorway. Wet or
      // level-changing diagonals keep the existence rule above (the
      // float drive grazes banks by contact slide).
      if (!node.wet && !to.wet && to.y === node.y &&
        !(ox.y === node.y && oz.y === node.y && !ox.wet && !oz.wet) &&
        !diagonalSweepFree(ctx.mob, node.x, node.z, node.y, node.x + dx, node.z + dz, to.y)) continue;
    }
    out.push({ x: node.x + dx, y: to.y, z: node.z + dz, wet: to.wet, surface: to.surface, cost: dx && dz ? Math.SQRT2 : 1 });
  }
  return out;
}

// Floating start cell: a submerged float-capable mob plans from its
// expected ride level (drift level under a lid) instead of requiring dry
// support below it.
function floatStartCell(mob) {
  const wet = liquidSurface(mob.pos.x, mob.pos.y, mob.pos.z, mob.hw, mob.h) != null;
  if (wet && mobCanFloat(mob)) {
    const fl = liquidDriftLevelAt(mob, mob.pos.x, mob.pos.z, mob.pos.y)
      ?? floatLevelAt(mob, mob.pos.x, mob.pos.z, mob.pos.y);
    if (fl) {
      return { x: Math.floor(mob.pos.x), y: fl.y, z: Math.floor(mob.pos.z), wet: true, surface: fl.surface };
    }
  }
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
  neighbors: floatWalkNeighbors,
});

// Ground walk: flat ground plus step-down and step-up ground within the
// mob's windows (stairs climb like they descend, through the step hop),
// dry feet, body and headroom clear. All its
// cells are dry, so the overlay draws slabs on the level and cubes on
// changes — the one nav-debug.js rule. Diagonal
// moves never cut a corner: both orthogonal neighbours must walk from
// the same node, so corridors stay cardinal — and a corner (lone-tread,
// vector-driven) diagonal must sweep clear: no solid in either corner
// square inside the swept band, so a walkable-at-its-own-level corner (a
// lower tread, a standable top) never flanks the body at body height (the
// spiral's central column). The only sweep exemption is the genuinely
// axis-separated case: both corner cells walkable AT the takeoff level
// (the executor walks row then column) — a corner that only walks as a
// standable top flank does not count, or two diagonal blocks would read
// as a passable pinch between their touching edges.
registerTraversalStrategy({
  key: "ground-walk",
  capabilities: ["walk"],
  // A flat strategy: the mob walks the ground, so its path lies on the
  // floors. A strategy that moves in 3D (jump, swim, fly) declares
  // moves3D and keeps the volumetric path.
  moves3D: false,
  neighbors(ctx, node) {
    const out = [];
    for (const [dx, dz] of DIRS8) {
      const g = ctx.groundLevel(node.x + dx, node.z + dz, node.y);
      if (g == null) continue;
      if (!ctx.walkable(node.x + dx, g, node.z + dz)) continue;
      let stair = null;
      if (dx && dz) {
        // A stair diagonal in either direction: the flight turns around
        // a solid corner (a newel post), and the mob walks the crossing
        // point clear of it and steps onto the tread beyond — up as well
        // as down. The corner cells do not walk, so the plain corner
        // rule would refuse the whole staircase. A flat diagonal (the
        // end of a wall) keeps the plain rule, its body would never fit
        // the crossing.
        //
        // The same rule the step scan reads (stairs.js): the diagonal is
        // walkable whenever the body can sweep the corner, and around a
        // core it takes the crossing point. Both must agree, or the plan
        // would refuse a staircase the yellow commit climbs.
        if (g !== node.y) {
          stair = stairDiagonal(ctx.mob, node.x, node.z, dx, dz, node.y);
          if (!stair) continue;
        } else {
          const gx = ctx.groundLevel(node.x + dx, node.z, node.y);
          const gz = ctx.groundLevel(node.x, node.z + dz, node.y);
          if (gx == null || gz == null) continue;
          if (!ctx.walkable(node.x + dx, gx, node.z)) continue;
          if (!ctx.walkable(node.x, gz, node.z + dz)) continue;
          // Axis-separated exemption only when both corners walk AT the
          // takeoff level (gx/gz are their own standable levels, already
          // walkable-checked above). A corner that walks merely as a
          // standable top (+1) flanks the oblique body — the pinch
          // between two diagonal blocks — so the sweep decides.
          if (!(gx === node.y && gz === node.y) &&
            !diagonalSweepFree(ctx.mob, node.x, node.z, node.y, node.x + dx, node.z + dz, g)) continue;
        }
      }
      // A corner crossing is a detour: the mob walks wide around the core
      // and drops, so it costs more than the straight diagonal and the
      // planner prefers the cardinal way whenever one exists.
      out.push({ x: node.x + dx, y: g, z: node.z + dz,
        cost: dx && dz ? Math.SQRT2 + (stair ? STAIR_DETOUR_COST : 0) : 1 });
    }
    return out;
  },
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
// Two routes are the same way when their remaining lengths agree within
// this much (a route shifted by a push keeps its shape; a detour around
// a new wall is longer).
export const NAV_SAME_ROUTE = 1.0;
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
// Stable shape — every plan, every strategy, every test.
function planCell(node) {
  const wet = node.wet === true;
  return { x: node.x, y: node.y, z: node.z, wet, surface: wet ? (node.surface ?? null) : null };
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
  const g0 = groundBelow(mob.pos.x, mob.pos.y + 1, mob.pos.z);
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

function makeCtx(mob, maxDrop, obstacles = null) {
  const stepUp = mob.stepUp ?? 0;
  return {
    mob,
    maxDrop,
    obstacles,
    // Ground top under a cell, when the step from `fromY` is legal
    // (at most stepUp up, at most maxDrop down — symmetric windows).
    groundLevel: (x, z, fromY) => {
      const g = groundBelow(x + 0.5, fromY + 1, z + 0.5);
      if (g == null) return null;
      if (!dropAllowed(fromY, g, maxDrop, stepUp)) return null;
      return g;
    },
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
    if (Math.abs(o.pos.y - mob.pos.y) > 1.2) continue;
    const dx = o.pos.x - mob.pos.x, dz = o.pos.z - mob.pos.z;
    if (dx * dx + dz * dz > 32 * 32) continue;
    out.push({ x: o.pos.x, z: o.pos.z, r: (o.hw ?? 0.32) + 0.18 });
  }
  return out;
}

// Next planned stance above the datum: a nav commit chases a pursuit
// carrot, not a stance — a mob held back (peers) parks its carrot
// against the riser face where no body fits (null datum) and the dock
// starves while the mob grinds. The next rise cell is a real stance
// the planner guaranteed walkable, whatever holds the mob back.
// Integer levels only (dry ground walk): fractional float-ride nodes
// are not steps — steering at one would pull a floater off its plan.
export function nextNavRiseCell(mob, curCell) {
  const cells = mob.nav?.path;
  if (!cells) return null;
  const up = effStepUp(mob);
  const from = Math.max(0, mob.nav.index ?? 0);
  for (let j = from; j < cells.length; j++) {
    const c = cells[j];
    if (!Number.isInteger(c.y)) continue;
    if (c.y > curCell + 1e-3 && c.y - curCell <= up + 1e-3) return c;
  }
  return null;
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
  // 1/√2 step costs, so it stays admissible (stair surcharges only
  // add cost) while guiding the expansion down the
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
  const tiers = [];
  for (const goalCells of contactGoalTiers(target, mob)) {
    if (goalCells.length) tiers.push(goalCells);
  }
  return {
    mob, target, opts: merged, tiers, tier: 0, tierState: null,
    plan: null, timedOut: false, capped: false, finished: false,
    deadlineAt: merged.deadline ?? (merged.maxMs != null ? performance.now() + merged.maxMs : Infinity),
  };
}

export function searchStatus(search) {
  if (search.plan) return "found";
  if (!search.finished) return "suspended";
  return (search.capped || search.timedOut) ? "unknown" : "proven";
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
    // exact key can never equal an integer goal — match those on XZ
    // instead. Dry nodes keep the exact match.
    const goalsXZ = new Set(goalCells.map((g) => g.x + "," + g.z));
    const moves3D = !!strategy.moves3D;
    if (goals.has(cellKey(start)) ||
        (start.wet === true && goalsXZ.has(start.x + "," + start.z))) {
      search.plan = { cells: [planCell(start)], goalCells, goal: start, cost: 0, tier: search.tier, moves3D };
      search.timedOut = false;
      search.capped = false;
      return true;
    }
    const ctx = makeCtx(search.mob, search.mob.maxDrop ?? 1, search.opts.obstacles ?? null);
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
      strategy, ctx, start, goals, goalsXZ, goalCells, moves3D,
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
  const { open, gScore, came, goals, goalsXZ, goalCells, strategy, ctx, start, maxR2 } = ts;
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
    if (goals.has(curKey) ||
        (cur.node.wet === true && goalsXZ.has(cur.node.x + "," + cur.node.z))) {
      const cells = [];
      let node = cur.node;
      while (node) {
        cells.push(planCell(node));
        node = came.get(cellKey(node));
      }
      cells.reverse();
      search.plan = {
        cells,
        goalCells,
        goal: { x: cur.node.x, y: cur.node.y, z: cur.node.z },
        cost: cur.g,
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
      const g = cur.g + nb.cost;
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
// remaining route PRICED with its step surcharges still ahead by more
// than NAV_SAME_ROUTE — so opening a wall replans at once, and so does
// mining a flat hole beside a route that steps: geometrically longer
// can still be penalized cheaper, the symmetric of "step only when not
// too costly"; random edits near the route stay free). Soak heads ride the same motion: a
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
    const start = nav.path[Math.min(nav.index ?? 0, nav.path.length - 1)]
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
      // Better: only a write that could beat the remaining (penalized)
      // route wakes a replan (the bound is admissible: octile ≤ any walk).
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
  const ctx = makeCtx(mob, mob.maxDrop ?? 1, null);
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
  return firstInvalidCell(mob, nav.path, nav.index ?? 0, nav.capabilities) < 0;
}

// Route metres from the mob's arc position to the start of path cell
// `idx` (the imminent-blockage measure).
function routeLenTo(nav, idx) {
  const cum = nav.cum;
  if (!cum?.length) return 0;
  const i = Math.max(0, Math.min(cum.length - 2, Math.floor(nav.arc ?? 0)));
  const arcLen = cum[i] + ((nav.arc ?? 0) - i) * (cum[i + 1] - cum[i]);
  return Math.max(0, (cum[Math.min(idx, cum.length - 1)] ?? 0) - arcLen);
}

// Swap a validated plan onto the nav, projecting the mob onto the new
// line (it kept walking while the search ran). Returns nothing.
function adoptDynamicPlan(mob, nav, plan) {
  const route = routeOf(plan.cells);
  nav.path = plan.cells;
  nav.points = route.points;
  nav.cum = route.cum;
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
    // Remaining length vs the geometric bound: a splice whose
    // geometric excess over the bound beats the margin is worth a
    // background optimization pass.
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
      const bad = firstInvalidCell(mob, nav.path, nav.index ?? 0, nav.capabilities);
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
      if (lastValid >= (nav.index ?? 0) && nav._dynSkipLocalFor !== bad) {
        const ctx = makeCtx(mob, mob.maxDrop ?? 1, null);
        const cand = [];
        const hi = Math.min(nav.path.length - 1, bad - 1 + NAV_LOCAL_WINDOW);
        for (let j = bad; j <= hi; j++) {
          const c = nav.path[j];
          if (!c.wet && !ctx.walkable(c.x, c.y, c.z)) continue;
          cand.push({ x: c.x, y: c.y, z: c.z });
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
      if (spliced && pathStillValid(mob, { path: spliced, index: nav.index ?? 0, capabilities: nav.capabilities })) {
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
  const g = nav.path[nav.path.length - 1];
  if (!g) return false;
  if (nav.index < nav.path.length - 2) return false;
  if (Math.abs(mob.pos.y - goalRefY(g)) > 0.5) return false;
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
  const next = nav.path[Math.min(nav.path.length - 1, nav.index + 1)];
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
function routeOf(cells) {
  const points = cells.map((c) => ({ x: c.x + 0.5, z: c.z + 0.5, y: c.y }));
  const cum = [0];
  for (let i = 0; i + 1 < points.length; i++) {
    cum.push(cum[i] + Math.hypot(points[i + 1].x - points[i].x, points[i + 1].z - points[i].z,
      (points[i + 1].y ?? 0) - (points[i].y ?? 0)));
  }
  return { points, cum, length: cum[cum.length - 1] ?? 0 };
}

function segLen(pts, i) {
  const a = pts[i], b = pts[i + 1];
  if (!b) return 0;
  return Math.hypot(b.x - a.x, b.z - a.z, (b.y ?? 0) - (a.y ?? 0));
}

// Goal level for the arrival checks: the goal's own level, or the liquid
// surface for a water goal — a floating mob rides surface − h/3, so the
// integer cell level would never read reached (and a found plan would
// wedge instead of arriving). Soak goals carry their exact surface;
// generic liquid goals scan up to the top of the column, so those read at
// their true surface too.
function goalRefY(g) {
  if (g.surface != null) return g.surface;
  if (!isLiquid(getBlock(g.x, g.y, g.z))) return g.y;
  let top = g.y + 1, by = g.y + 1;
  for (let n = 0; n < 32 && isLiquid(getBlock(g.x, by, g.z)); n++, by++) top = by + 1;
  return top;
}

// Arrived: the mob stands on one of the target blocks — its centre is
// over the goal cell, at the goal level.
function arrivedAtGoal(mob, nav) {
  for (const g of nav.goalCells) {
    if (Math.abs(mob.pos.y - goalRefY(g)) > 0.5) continue;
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
  if ((nav.tier ?? 0) !== 0) return null;
  if (nav.index < nav.path.length - 2) return null;
  const reach = (mob.hw ?? 0.3) + 0.5;
  for (const g of nav.goalCells) {
    if (Math.abs(mob.pos.y - goalRefY(g)) > 0.5) continue;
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
  if (nav.index < nav.path.length - 2) return null;
  const kind = targetKind(nav.target?.key);
  // Default tiers only: the side goals are the lateral neighbours of the
  // target blocks, so a goal cell maps back to its block. A custom
  // goalTiers shape owns unknown geometry and keeps the exact behaviour.
  if (!kind || kind.goalTiers) return null;
  const near = [];
  const reach = (mob.hw ?? 0.3) + 0.6;
  for (const g of nav.goalCells) {
    if (Math.abs(mob.pos.y - goalRefY(g)) > 0.5) continue;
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
  for (let i = nav.index; i < nav.path.length; i++) {
    const c = nav.path[i];
    const dx = c.x + 0.5 - x, dz = c.z + 0.5 - z;
    if (dx * dx + dz * dz <= r2) return true;
  }
  return false;
}

// The stair diagonal the plan takes at the mob's position: the next
// planned cell is a diagonal step. The body must cross that corner
// OBLIQUELY — an axis-separated move would put the core over the void
// corner and stall there (down) or grind the riser face nose-first
// (up) — so the commit targets the landing tread and drives diagonally,
// exactly as the step commit does.
//
// The step is the one the mob is STANDING on: a spiral's legs share a
// footprint one floor apart, so the nearest diagonal is not always the
// mob's own (it straddles a corner, both are equally near). The takeoff
// the mob's feet rest on decides it; the nearest one is the fallback.
//
// Rises stay dry-only (integer levels): wet fractional nodes keep the
// legacy float reads, never the stair crossing. Drops keep their exact
// legacy behaviour, wet or dry.
//
// When a solid core stands in the corner (a newel post), the mob walks
// the crossing point clear of it and steps onto the tread beyond.
function planStair(nav, mob) {
  const cells = nav.path;
  if (!cells || cells.length < 2) return null;
  // Ranked single pass: rank 0 is the takeoff the feet rest on (its own
  // step, never the next leg's — a spiral's legs share a footprint one
  // floor apart, so the nearest diagonal is not always the mob's own),
  // rank 1 the nearest fallback.
  let step = null;
  for (let j = 0; j < cells.length - 1; j++) {
    const from = cells[j], to = cells[j + 1];
    const dx = to.x - from.x, dz = to.z - from.z;
    if (!dx || !dz) continue;
    // Only a level change is a staircase: a flat diagonal is walked as
    // a plain diagonal, its body never leaves the level.
    if (to.y === from.y) continue;
    // Rises read integer levels only (dry ground walk — see above).
    if (to.y > from.y && (!Number.isInteger(from.y) || !Number.isInteger(to.y))) continue;
    // Only the step the mob is at (or just before it).
    const d = Math.hypot((from.x + 0.5) - mob.pos.x, (from.z + 0.5) - mob.pos.z);
    if (d > 1.6) continue;
    const rank = Math.abs(from.y - mob.pos.y) <= 0.5 ? 0 : 1;
    const cand = { from, to, d, rank, land: { x: to.x + 0.5, z: to.z + 0.5 } };
    if (!step || rank < step.rank || (rank === step.rank && d < step.d)) step = cand;
  }
  if (!step) return null;
  const via = cornerCrossing(mob, step.from.x, step.from.z,
    step.to.x - step.from.x, step.to.z - step.from.z, step.from.y, step.to.x, step.to.z);
  return { from: step.from, to: step.to, via, land: step.land };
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

export function navCommit(mob) {
  const nav = mob.nav;
  if (!nav || !nav.steer) return false;
  if (mob.roam?.entry === true) return false;
  // The stair diagonal the plan takes at the mob's position: the next
  // planned cell is a diagonal step. The body must cross that corner
  // OBLIQUELY — an axis-separated move would put the core over the void
  // corner and stall there (down) or grind the riser face nose-first
  // (up) — so the commit targets the landing tread and drives diagonally,
  // exactly as the step commit does.
  const stair = planStair(nav, mob);
  // A core crossing in progress is kept until the mob lands on the tread
  // beyond: the plan republishes its commit every tick, and the crossing
  // point must survive those republications. Descents end the keep by
  // falling below the takeoff; ascents would stay above it forever, so
  // the keep also ends on arrival at the landing stance.
  const cur = mob.roam;
  const landed = cur && cur.cross === true && cur.land && cur.landY != null &&
    Math.hypot(cur.land.x - mob.pos.x, cur.land.z - mob.pos.z) < ARRIVE_D + 0.35 &&
    commitStanceCellY(mob) === cur.landY;
  const crossing = cur && cur.cross === true && cur.via && cur.land &&
    !landed && mob.pos.y > cur.viaY - VIA_LEAVE_DROP
    ? { via: cur.via, land: cur.land, level: cur.viaY, landY: cur.landY }
    : null;
  const tx = nav.steer.x, tz = nav.steer.z;
  if (crossing) {
    // The crossing point first, the tread beyond after: the mob steps off
    // the tread and onto it (down through gravity, up through the dock hop).
    return publishNavCommit(mob, crossing.via.x, crossing.via.z,
      { via: { x: crossing.via.x, z: crossing.via.z }, land: crossing.land, viaY: crossing.level, landY: crossing.landY, cross: true });
  }
  if (!stair) return publishNavCommit(mob, tx, tz);
  // The mob must STAND on the takeoff tread before it crosses the
  // corner: a mob still falling (or hovering over the void corner)
  // would drift off the tread while it turns, and wedge in the gap. It
  // holds its place until it is supported on the takeoff level.
  const onTakeoff = Math.abs(mob.pos.y - stair.from.y) <= 0.5 &&
    hasSupport(mob.pos.x, mob.pos.y, mob.pos.z, mob.hw);
  if (!onTakeoff) {
    return publishNavCommit(mob, mob.pos.x, mob.pos.z, { heading: mob.yaw, hold: true });
  }
  if (stair.via) {
    // A core stands in the corner: the mob walks the crossing point
    // clear of it and steps onto the tread beyond.
    return publishNavCommit(mob, stair.via.x, stair.via.z,
      { via: { x: stair.via.x, z: stair.via.z }, land: stair.land, viaY: stair.from.y, landY: stair.to.y, cross: true });
  }
  // A clear corner: the body crosses it on the diagonal, and the void
  // it passes over is the way down (not a wall).
  return publishNavCommit(mob, stair.land.x, stair.land.z,
    { diag: true, land: stair.land, viaY: stair.from.y });
}

// One nav tick: project the mob onto the planned line, aim at the point
// ahead on it, watch for stalls (replan, then give up), and publish the
// commit. Returns true while the mob is still navigating.
export function navTick(mob, dt, supported, floating, peers = null) {
  const nav = mob.nav;
  if (!nav) return false;
  if (arrivedAtGoal(mob, nav)) {
    clearNav(mob);
    return false;
  }
  const proj = projectPath(nav, mob.pos);
  if (!proj) {
    clearNav(mob);
    return false;
  }
  nav.index = Math.max(0, Math.min(nav.points.length - 2, Math.floor(proj.arc)));
  nav.arc = proj.arc;
  nav.dev = proj.cellD;
  nav.plan = planDirection(nav, proj.arc);
  nav.steer = pointAhead(nav, proj.arc, NAV_PURSUIT);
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
  if (progressed) {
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
    const obstacles = [...peerObstacles(peers, mob), ...(nav.avoid ?? [])];
    let plan = null;
    let unknown = false;
    if (obstacles.length) {
      const st = {};
      plan = planPath(mob, nav.target, { ...caps, obstacles, stats: st });
      unknown = !!(st.capped || st.timedOut);
    }
    if (!plan) {
      const st = {};
      plan = planPath(mob, nav.target, { ...caps, obstacles: nav.avoid ?? undefined, stats: st });
      unknown = !!(st.capped || st.timedOut);
    }
    if (!plan) {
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
    if (plan) {
      const route = routeOf(plan.cells);
      if (sameRoute(nav, route, plan.goal)) {
        // Nothing new to try. A mob that keeps sliding is still getting
        // somewhere; a mob that stands still cannot walk this route yet.
        // The target stays: the route may open later, and the mob must
        // still arrive.
        nav.wedged = true;
      }
      nav.path = plan.cells;
      nav.points = route.points;
      nav.cum = route.cum;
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
