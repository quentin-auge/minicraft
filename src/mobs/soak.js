// Soaked-dirt dispatch: when a soak_dirt reaction settles (any liquid
// trigger — water, lava, moon or planet water), the closest walk-capable
// mob navigates to the soaked block, stops dead facing it for SOAK_DWELL_T,
// then the block either grows a pine (overworld, fitting crown —
// world/pines.js; the growth starts only once the mob has departed the
// soil cell with zero body overlap) or dries back to plain dirt
// (non-soaked), and the mob
// about-faces — before the next queued block, or back to free roam.
//
// Rules:
//   - Eligibility: walk-capable, alive, same dimension, not carried,
//     not hull-riding, not blast-flying, with no distance limit (the planner
//     runs with an unbounded radius under its node cap).
//   - A mob already navigating to soaked blocks is never preempted (its
//     queue is proprietary) but it stacks further blocks behind. Exception:
//     a queued block takes over at once when walking it first shortens the
//     whole remaining tour (by SOAK_HEAD_SWAP_MARGIN) — a block beside the
//     mob wins by the backtrack it avoids, not only by nearness. Nav phase
//     only, checked at stacking and re-checked while walking (world changes
//     can flip costs mid-route), then the chain is recomputed.
//   - Arrival: the mob turns in place to face the block; the dwell
//     (SOAK_DWELL_T) starts only once aligned and the dry tick fires only
//     while square to the block (SOAK_UNSOAK_ALIGN) — a lost turn extends
//     the dwell, a wedged one aborts to pending instead of drying skewed.
//     Then the mob pivots in place to face away (or the freest escape
//     heading when blocked), then leaves: next queued block by nav, or a
//     no-ride walk away from the quit block before the release — it never
//     wall-follows around the block it just quit.
//   - Stance fit is a hard gate, one list for goals, arrivals and leg
//     departures (`soakRankSlots`): the mob must be able to stand in the
//     dwell facing pose at the slot (body, headroom and tail clear —
//     the soaked column itself is the contact face), dry or floating.
//     One air-exposed surface is required: a dry or low-float stance
//     stands against a lateral face bordering an air cell, while every
//     surface-level contact (rim dry, or floating with the surface at
//     the block's top) additionally needs the cell above the block free
//     — no air-exposed surface, no stance at all. No fit slot reachable
//     — or every fit slot lost to a world edit while the nav walks
//     there — excludes the block to pending for this mob instead of
//     treating it from a hole. Face/dwell only start once the mob has
//     settled on the slot (a hop in flight lands first: pinning cancels
//     it and drops the mob off the block it was landing on).
//   - Multi-block: each newly settled block goes to whoever reaches it
//     cheapest by nav cost — measured from the nearest block of an owner's
//     route (queued blocks plus in-progress deep targets), or from a free
//     mob's feet — owners winning ties (fewer movers). The deep fallback
//     and the cooldown gate use the same measure: in-progress searches
//     count as owned, new far searches start on free mobs only. Stances
//     may float (surface-near liquid, float-capable mobs only — walkers
//     that cannot float never bid on them); deep-submerged blocks stay
//     pending.
//   - No path for anyone: the block stays pending (still soaked-marked).
//     A later world/mob change retries it. A millisecond budget (minimum
//     one attempt per tick), per-tick probe tokens, and a retry backoff
//     keep the dispatch off the hot path; framed ticks share one deadline
//     across every probe, slice and refresh instead.
//   - A broken/replaced base aborts its entry (no dwell, no drying).
//
// Three-free: plain state over the voxel store, no THREE. The ?color=1
// overlay lives in soak-debug.js; headless rigs drive this module on live
// voxels with explicit mob lists.
import { AIR, DIRT, isSolidId, isLiquid } from "../core/blocks.js";
import { dim, getBlock, worldRevision } from "../core/store.js";
import { variantAt, clearReactionAt, activeRunsIn, noteSoakCrowded, notePineRefused } from "../world/reactions.js";
import { pineEligible, pineRefit, pineStartGrowth } from "../world/pines.js";
import { mobXZLimit } from "../world/level.js";
import { allMobs, mobType } from "./registry.js";
import { isCarried } from "./carry.js";
import { MOB_FLOAT_FRAC } from "./livestock.js";
import { planPath, assignNav, clearNav, beginSearch, stepSearch, searchStatus } from "./nav.js";
import { registerTargetKind, createTarget } from "./targets.js";
import { normYaw, rayDist } from "./corridor.js";
import { aabbIntersectsSolid, centerHeadroom, hasSupport, spinSweep, spinFacingClear, mobFloatDrive, datumCellAt, effStepUp } from "./step.js";
import { ARRIVE_D } from "./roam.js";
import { NO_EXPIRY, dropLane } from "./step.js";

// Hurried feet to soaked blocks: locomotion toward a soaked head runs at
// this multiple of the mob's own speed. Dwell, facing, pivot and the quit
// walk are untouched — only the walk there hurries.
export const SOAK_HURRY = 2.5;
// True while the mob navigates toward a soaked block (every head of the
// chain latches a soak-side target; face, dwell, pivot and leave run
// without nav, free roam never carries one).
export function soakHurrying(mob) {
  return mob.nav?.target?.key === "soak-side";
}
// Turn in place to face the block on arrival.
export const SOAK_FACE_MAX = 1.5;
// Beside the block for 1.5 sim seconds, then the block dries.
export const SOAK_DWELL_T = 1.5;
// In-place about-face after a handled block: the frozen mob pivots until
// it faces away (or the freest escape heading when blocked).
export const SOAK_ALIGN_EPS = 0.08;
export const SOAK_PIVOT_MAX = 1.5;
// The quit walk after the pivot (no queued block): straight away from the
// block with wall rides off, before the release to free roam.
export const SOAK_LEAVE_DIST = 3;
// Closest-first shortlist per side before paying for A* plans.
export const SOAK_CANDIDATES = 4;
// Exact nav cost measured from at most this many nearest route blocks per
// owner (the rest reads Euclidean for ranking).
export const SOAK_ROUTE_SHORTLIST = 3;
// Head swap: adopt a queued block as head when walking it first shortens
// the whole remaining tour by this margin. The margin is the hysteresis:
// both tour orders cannot beat each other at once, so no oscillation is
// possible.
export const SOAK_HEAD_SWAP_MARGIN = 1.0;
// En-route scan window: a queued block at most this much farther
// (Euclidean) than the head still gets the exact tour comparison — a block
// beside or behind the mob can win by the backtrack it avoids. Past it,
// only a voxel change retriggers the exact check.
export const SOAK_TOUR_SCAN = 8;
// En-route head check: at most this often per walking mob, a queued block
// much closer than the head is promoted (world edits can flip nav costs
// after stacking). Euclidean prefilter, exact A* only past it.
export const SOAK_SWAP_CHECK_T = 0.5;
// Unsoak squareness: the dry tick fires only while the mob faces the block
// within this error — never drying skewed. A lost turn holds the dwell up
// to SOAK_DWELL_EXT_MAX past its second; a still-misaligned handling then
// aborts to pending instead.
export const SOAK_UNSOAK_ALIGN = 0.2;
export const SOAK_DWELL_EXT_MAX = 1.0;
// Assignment drains per tick under a millisecond budget (never one big
// hitch): bursts clear in a tick or two, quiet ticks pay nothing. Minimum
// one attempt per tick so a lone block never starves behind the clock. On
// framed ticks (main.js passes a frame budget) the shared deadline below
// binds instead — this only paces the timeless ticks (headless).
export const SOAK_ASSIGN_MS = 4;
// Rank probes per tick (auction fan-out): past it, cells keep their turn
// for next tick instead of stacking probes. The wall-clock deadline is the
// real bound on framed ticks; this only caps the count on timeless ones.
export const SOAK_RANK_PER_TICK = 8;
// Planning budget per frame (scaled by main.js to the display refresh):
// every rank probe, deep slice and display refresh shares one deadline,
// so the dispatch never costs more than its frame slice. Timeless callers
// (headless) pass no budget and keep the per-cap behaviour.
export const SOAK_FRAME_MS = 3;
// A* node cap for the plan the mob will actually walk (assignHead):
// unbounded radius under this cap, so far-but-connected blocks still
// assign instead of reading unreachable at the shipped cap.
export const SOAK_MAX_NODES = 60000;
// Deep slice per tick: a resumable search advances this far per step —
// far-but-connected blocks assign across ticks instead of timing out
// every attempt from scratch. The node cap (SOAK_MAX_NODES) still bounds
// the total work: slices only spread it, never extend it.
export const SOAK_DEEP_SLICE = 8;
// Wall-clock box per rank probe: the auction shortlist is a cheap
// reachability check, never a hitch — an 8000-node probe on a far block
// used to cost 200+ ms with no box at all. Unknown reads (timeout or
// node-cap hit) never mark a refusal; the resumable deep search owns
// every far block from there.
export const SOAK_RANK_MS = 8;
// Resume drift: a search origin is fixed per tier, but the mob keeps
// wandering while undecided (a metre or two across the slices — the
// executor projects onto the path and replans absorb the rest). Only a
// haul past this (grab, drop, throw — teleports clear the entry anyway)
// restarts the search instead of finishing a plan from somewhere the mob
// no longer stands near. Squared blocks; deliberately far above the
// per-tick teleport jump, which spans one tick and this spans dozens.
export const SOAK_RESUME_DRIFT2 = 64;
// Deep searches per tick, shared by the assignment loop and the live
// execution path (next head, head swap): past it, heads defer a tick
// instead of stacking hitches. Minimum one assignment attempt per tick
// still holds — the token only caps the deep searches inside it.
export const SOAK_DEEP_PER_TICK = 2;
// Teleport jump: farther in one tick than any walk (spawn, drop, release,
// any haul). Squared blocks. New information like a changed mob set: every
// backoff clears.
export const SOAK_TP_JUMP2 = 6.25;
// Node cap for ranking/ordering/display plans (auction shortlist, tour
// compares, route legs, leg refresh): cheap reachability probes. Only the
// walked plan spends the deep cap — ordering never needs exactness,
// execution replans exact per head.
export const SOAK_RANK_NODES = 8000;
// Failed rounds back off this long, growing per consecutive failure up to
// SOAK_RETRY_MAX_T — a sealed block fades to the background instead of
// re-paying full searches. Any voxel change clears every backoff (fresh
// world, fresh attempt). Per block, so one poison head never stalls the
// queue behind it.
export const SOAK_RETRY_T = 2.0;
export const SOAK_RETRY_MAX_T = 30;
// Route recompute budget: fresh A* plans per recompute call (cache hits
// are free). Past it, greedy falls back to Euclidean order without plans
// and legs without a path draw nothing — execution still plans fresh.
export const SOAK_ROUTE_PLANS = 16;
// Exact shortest-path-through-all (Held-Karp) up to this many queued
// blocks past the head; greedy nearest-neighbor beyond.
export const SOAK_ROUTE_EXACT = 6;
// Pairwise nav-cost cache (LRU): a proven-impossible pair is never
// replanned at the same world revision.
export const SOAK_PAIR_CACHE = 128;
// Background display refresh: stale legs replanned per tick.
export const SOAK_REFRESH_PER_TICK = 2;

// A soaked target is faces and top edges only, on two levels: the mob
// stands on an orthogonal neighbour of the block — at its base against
// a lateral face (block sitting on the ground), or at rim level against
// one of the top face's edges (block flush with the surface); never on
// a diagonal, never on top of it. Against water the base stance may
// float instead of stand (surface cell whose top is the block's top
// face, or dry feet over buoyant water at the block's bottom level —
// rim wet stances never stand, deep-submerged blocks stay ineligible);
// the mob then faces and dwells at the shared buoyancy level and always
// stops in front of the block, never mounting it. A block is eligible as
// soon as any stance slot stands (feet free of solid/liquid, ground below,
// or floatable surface water); the slots are then ranked per body — dwell
// facing clear of the block first, full 360° spin next, most free headings
// last — and the planner tries the top-spin group first, then all the rest
// merged: two plans at most, like the old base/rim tiers before.
export const SOAK_SPIN_SAMPLES = 12;
// Per-mob slot ranking cache (LRU, revision-keyed): a block's ranked slots
// never change within a revision for the same body dims.
export const SOAK_FACE_CACHE = 256;
// Cap for the small per-mob/per-pair memo maps below (refusal memory,
// resumable searches): oldest entry evicted past it, never unbounded.
export const SOAK_MEMO_CAP = 32;
registerTargetKind({
  key: "soak-side",
  cells: (t) => [{ x: t.x, y: t.y, z: t.z }],
  goalTiers: function* (t) {
    yield [
      { x: t.x - 1, y: t.y, z: t.z },
      { x: t.x + 1, y: t.y, z: t.z },
      { x: t.x, y: t.y, z: t.z - 1 },
      { x: t.x, y: t.y, z: t.z + 1 },
    ];
    yield [
      { x: t.x - 1, y: t.y + 1, z: t.z },
      { x: t.x + 1, y: t.y + 1, z: t.z },
      { x: t.x, y: t.y + 1, z: t.z - 1 },
      { x: t.x, y: t.y + 1, z: t.z + 1 },
    ];
  },
  // Per-mob ranked tiers: the top-spin group alone first (all slots tied
  // on dwell-facing and full-circle — the mob walks to the most turnable
  // kind of spot), then every other valid stance slot merged (the planner
  // picks the cheapest reachable fallback). Slots whose dwell facing pose
  // does not fit the body never reach this list (`soakRankSlots` gates
  // them), so a trapped face is vetoed, not merely outranked; an open
  // field reads as one merged tier, exactly like the old base/rim walk.
  // Null mob
  // (debug overlays) reads the unfiltered tiers. Wet stances ride only for
  // float-capable mobs: a walker that cannot float gets dry tiers only,
  // so an all-wet block proves impossible without paying a single search.
  goalsFor: function* (t, mob) {
    if (!mob) {
      yield* targetGoalTiers(t);
      return;
    }
    // No border-column stances: the executor vetoes any centre past the
    // level walls, so offering them wastes a whole tier search and wedges
    // on arrival. The planner enforces the same rule cell-side.
    const wallLim = mobXZLimit(mob.dim ?? "over", mob.pos.y);
    const lim = wallLim != null ? wallLim - (mob.hw ?? 0.3) : Infinity;
    const ranked = soakRankSlots(t, mob, capsOf(mob)).filter((f) =>
      f.x + 0.5 <= lim && f.x + 0.5 >= -lim && f.z + 0.5 <= lim && f.z + 0.5 >= -lim);
    if (!ranked.length) return;
    const top = ranked[0];
    // Tiers split on level too: every level stance is tried before any +1
    // rim stance, so the planner only climbs when nothing at the block's
    // own level routes.
    const topLevel = top.y === t.y;
    const first = ranked.filter((f) => f.face === top.face && f.full === top.full && (f.y === t.y) === topLevel);
    yield first.map(goalCellOf);
    if (first.length < ranked.length) {
      yield ranked.slice(first.length).map(goalCellOf);
    }
  },
  // The block's own column is never a route: the mob goes against the
  // block, never onto it (read by the planner's obstacle rule).
  avoid: (t) => [{ x: t.x + 0.5, z: t.z + 0.5, r: 0.6 }],
});

// A goal cell for the planner: integer stance coords plus the wet ride
// (surface + flag) the executor arrival and the display legs read back.
// Dry goals stay the bare triple, exactly like before.
function goalCellOf(f) {
  if (!f.wet) return { x: f.x, y: f.y, z: f.z };
  return { x: f.x, y: f.y, z: f.z, wet: true, surface: f.surface };
}

// Unfiltered tier enumeration shared by goalTiers and the null-mob
// goalsFor path: base sides (lateral faces), then rim sides (top edges).
function* targetGoalTiers(t) {
  yield [
    { x: t.x - 1, y: t.y, z: t.z },
    { x: t.x + 1, y: t.y, z: t.z },
    { x: t.x, y: t.y, z: t.z - 1 },
    { x: t.x, y: t.y, z: t.z + 1 },
  ];
  yield [
    { x: t.x - 1, y: t.y + 1, z: t.z },
    { x: t.x + 1, y: t.y + 1, z: t.z },
    { x: t.x, y: t.y + 1, z: t.z - 1 },
    { x: t.x, y: t.y + 1, z: t.z + 1 },
  ];
}

// The 8 stance slots of a soaked block: the 4 orthogonal neighbours at
// base level (dy 0, lateral faces) and the same 4 at rim level (dy 1,
// the top face's edges). No diagonal slots — a corner touch is neither
// a face nor a top edge. Stable keys, shared by the cache and the
// predicates.
const SOAK_SIDE_DIRS = [[-1, 0], [1, 0], [0, -1], [0, 1]];
function soakSlotCells(c) {
  const out = [];
  for (const dy of [0, 1]) {
    for (const [ox, oz] of SOAK_SIDE_DIRS) {
      out.push({ x: c.x + ox, y: c.y + dy, z: c.z + oz, dx: ox, dy, dz: oz });
    }
  }
  return out;
}

// A stance stands: feet cell free of solid and liquid, ground directly
// below. Mob-agnostic: anything it rejects the planner would reject too
// (no feet cell to stand on), while the planner stays the sole judge of
// the path there. Rim slots additionally need the cell above the block
// free: rim contact is the top face's edge, and anything stacked or
// poured over the block (a water cell over a flush block included)
// covers that edge — the mob would have to overlap the space above the
// top face to touch it. Base-level lateral contact is unaffected.
function soakStanceStands(f, c) {
  if (isSolidId(getBlock(f.x, f.y, f.z)) || isLiquid(getBlock(f.x, f.y, f.z))) return false;
  if (!isSolidId(getBlock(f.x, f.y - 1, f.z))) return false;
  if (f.dy === 1 && getBlock(c.x, c.y + 1, c.z) !== AIR) return false;
  return true;
}

// Wet-stance surface for a slot, or null when the slot is dry geometry or
// too high to serve. Base level only (f.y === c.y): the surface must touch
// the block — feet in a surface liquid cell (surface one above the feet:
// the block's top face is the surface), or dry feet over buoyant liquid
// (surface at feet level: the block sits on the water). The surface-at-top
// form is a rim-classified contact (the block is flush with the surface),
// so it shares the rim gate: the cell above the block must be free, or no
// surface of the block is exposed to air at all. A liquid cell with liquid
// above reads null, and so does every rim-level slot: the mob would float
// a block above the block instead of stopping in front of it, so
// deep-submerged blocks — and any stance a level up — stay ineligible.
function soakWetSurface(f, c) {
  if (f.y !== c.y) return null;
  const feet = getBlock(f.x, f.y, f.z);
  if (isLiquid(feet)) {
    if (isLiquid(getBlock(f.x, f.y + 1, f.z))) return null;
    if (getBlock(c.x, c.y + 1, c.z) !== AIR) return null;
    return f.y + 1;
  }
  if (!isSolidId(feet) && isLiquid(getBlock(f.x, f.y - 1, f.z))) return f.y;
  return null;
}

// The one mob-specific stance set is `soakRankSlots` below: standing
// slots (dry above, plus the base-level wet set for float-capable mobs)
// filtered to bodies that fit the dwell facing pose, then ranked. Goals,
// arrivals, pressed contact and leg departures all read that set, so a
// slot that does not fit this mob can never be walked to, arrived at or
// departed from — there is no second, laxer list to drift apart.

function dimsKey(d) {
  const n = d?.nose ?? {}, t = d?.tail ?? {};
  return `${d?.hw ?? 0}|${d?.h ?? 0}|${n.along ?? 0}|${n.r ?? 0}|${t.along ?? 0}|${t.r ?? 0}`;
}

const faceCache = new Map();
function faceCacheGet(c, d, caps) {
  const key = `${c.x},${c.y},${c.z}>${dimsKey(d)}@${caps?.float ? 1 : 0}@${worldRevision}`;
  if (faceCache.has(key)) {
    const v = faceCache.get(key);
    faceCache.delete(key);
    faceCache.set(key, v);
    return v;
  }
  return undefined;
}
function faceCacheSet(c, d, caps, v) {
  const key = `${c.x},${c.y},${c.z}>${dimsKey(d)}@${caps?.float ? 1 : 0}@${worldRevision}`;
  faceCache.set(key, v);
  if (faceCache.size > SOAK_FACE_CACHE) faceCache.delete(faceCache.keys().next().value);
}

// Valid stance slots for one body (mob or route-plan stats — both carry
// {hw, h, nose, tail}) under one capability set, ranked by turn room.
// Fit is a gate, not a preference: a slot whose dwell facing pose does
// not clear for this body is not a stance for this mob at all. Fit =
// body box + headroom + tail disc clear at the facing heading (the
// soaked column reads ignored: it is the contact face). The tail is
// the discriminator — a one-cell hole or wedged gap puts a wall where
// the rear disc sweeps, while a lane entered along its axis keeps the
// rear clear. The nose disc stays a ranking signal only (it is the
// contact extremity toward the block). Among fit slots, level
// before rim, full 360° spin next, most free headings last; fixed slot
// order breaks ties, so same inputs rank the same. Wet slots probe at
// the float feet level a mob of these dims would ride. The planner
// remains the sole judge of reachability. Pure over live voxels, cached
// per revision (and per float flag, since the wet set and probe levels
// follow it).
export function soakRankSlots(c, dims, caps = null) {
  const hit = faceCacheGet(c, dims, caps);
  if (hit) return hit;
  const ignore = { x: c.x, z: c.z }; // the soaked column is the contact face
  const hw = dims.hw ?? 0.32, h = dims.h ?? 1;
  const floatOk = !!caps?.float;
  const ranked = [];
  for (const f of soakSlotCells(c)) {
    let slot = f, py = f.y;
    if (!soakStanceStands(f, c)) {
      if (!floatOk) continue;
      const s = soakWetSurface(f, c);
      if (s == null) continue;
      slot = { ...f, wet: true, surface: s };
      py = s - h * MOB_FLOAT_FRAC;
    }
    const px = f.x + 0.5, pz = f.z + 0.5;
    const faceYaw = Math.atan2((c.x + 0.5) - px, (c.z + 0.5) - pz);
    const face = spinFacingClear(px, py, pz, hw, h, dims.nose, dims.tail, faceYaw, ignore);
    const fit = spinFacingClear(px, py, pz, hw, h, null, dims.tail, faceYaw, ignore);
    if (!fit) continue; // fit gate: no room to stand facing, no stance (see header)
    const sweep = spinSweep(px, py, pz, hw, h, dims.nose, dims.tail, ignore, SOAK_SPIN_SAMPLES);
    const full = sweep.bodyFree && sweep.headFree && sweep.free.every((b) => b);
    const count = sweep.free.filter((b) => b).length;
    ranked.push({ ...slot, face, full, count });
  }
  ranked.sort((a, b) =>
    ((a.y === c.y ? 0 : 1) - (b.y === c.y ? 0 : 1)) ||
    ((b.face ? 1 : 0) - (a.face ? 1 : 0)) || ((b.full ? 1 : 0) - (a.full ? 1 : 0)) ||
    (b.count - a.count) ||
    (a.dy - b.dy) ||
    (a.dz - b.dz) || (a.dx - b.dx));
  // Level stances rank before +1 rim stances: an in-lane mob dwells in its
  // lane instead of climbing the walls, while a flush rim with no level
  // stance still serves through its later tier (and the step hop up to it).
  // Wet slots always read at the base level, so they stay with the level
  // group. Fixed order per input, same as before.
  faceCacheSet(c, dims, caps, ranked);
  return ranked;
}

const cellKey = (x, y, z) => `${x},${y},${z}`;

// Per-dimension pending queues (insertion-ordered, each entry carrying its
// own retry state) plus the revision gate, the per-tick search tokens, the
// shared frame deadline, and the assignment rotation offset.
const queues = new Map(); // dim -> { pending: Map, lastRev, clock, mobCount, deepLeft, rankLeft, rankRan, deadline, assignOff, short }
function stateFor(name) {
  let st = queues.get(name);
  if (!st) {
    st = { pending: new Map(), pendingPines: [], lastRev: -1, clock: 0, mobCount: -1, deepLeft: 0, rankLeft: 0, rankRan: 0, deadline: Infinity, assignOff: 0, short: false, cutSlice: false };
    queues.set(name, st);
  }
  return st;
}

// One deep search token per tick: true while the tick may still spend a
// deep plan. Shared by assignment and live execution — whoever runs out
// defers to the next tick instead of hitching this one.
function takeDeep(st) {
  if ((st.deepLeft ?? 0) <= 0) return false;
  st.deepLeft--;
  return true;
}

// One rank probe token per auction probe: true while the tick may still
// spend one. Bounds the cheapest() fan-out on timeless ticks; under a frame
// deadline the slice below binds first anyway.
function takeRank(st) {
  if ((st.rankLeft ?? 0) <= 0) { st.short = true; return false; }
  st.rankLeft--;
  return true;
}

// Millisecond slice left under the tick's deadline, capped: timeless ticks
// (infinite deadline) pay the full per-probe cap, framed ticks share one
// budget across probes, slices and refreshes. Zero means the frame slice
// is spent — defer quietly, never fail on it.
function sliceLeft(st, cap) {
  if (!isFinite(st.deadline)) return cap;
  return Math.max(0, Math.min(cap, st.deadline - performance.now()));
}

function capsOf(mob) {
  return mob.capabilities ?? mobType(mob.type)?.capabilities ?? {};
}

// A mob that can walk to soaked blocks right now. Mid-air mobs fail the
// plan itself (no support cell), so they stay out until they land.
function soakEligible(mob, dimName) {
  if (!mob || mob.alive === false) return false;
  if ((mob.dim ?? "over") !== dimName) return false;
  if (!capsOf(mob)?.walk) return false;
  if (isCarried(mob) || mob._riding || mob._blast) return false;
  return true;
}

function freeMobs(mobs, dimName) {
  // A mob walking its quit leave is not free: it finishes leaving first.
  // Mobs with an in-progress deep search are not free either: they count
  // as route owners below, so a clustered packet stacks onto the mob that
  // started searching it instead of fanning out over fresh far mobs.
  return mobs.filter((m) =>
    soakEligible(m, dimName) && !m.nav && !(m._soakQueue?.length) && !(m._soakResume?.size) && !m._soakLeave);
}

function ownerMobs(mobs, dimName) {
  // Route owners: queued blocks plus in-progress deep targets. A mob that
  // started a deep search for a block already holds it for distance
  // purposes, even before the plan is found — otherwise a packet settling
  // together fans out over one far mob per block.
  return mobs.filter((m) =>
    (m._soakQueue?.length || m._soakResume?.size) && (m.dim ?? "over") === dimName && m.alive !== false &&
    !isCarried(m) && !m._blast && !m._riding);
}

// Route cells of a mob for distance purposes: queued blocks plus
// in-progress deep targets (parsed from the resume map keys), excluding
// the cell being ranked (a mob already searching c holds c at distance 0
// only in the deep continuation, never in the rank auction).
function routeCells(m, exclude = null) {
  const out = [];
  if (m._soakQueue?.length) {
    for (const cell of m._soakQueue) {
      if (exclude && cell.x === exclude.x && cell.y === exclude.y && cell.z === exclude.z) continue;
      out.push(cell);
    }
  }
  const box = m._soakResume;
  if (box?.size) {
    for (const key of box.keys()) {
      const parts = key.split(",");
      if (parts.length !== 3) continue;
      const x = Number(parts[0]), y = Number(parts[1]), z = Number(parts[2]);
      if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) continue;
      if (exclude && x === exclude.x && y === exclude.y && z === exclude.z) continue;
      out.push({ x, y, z });
    }
  }
  return out;
}

// The block is still a live soaked block (dirt base, settled variant).
function soakLive(c) {
  return getBlock(c.x, c.y, c.z) === DIRT && variantAt(c.x, c.y, c.z) != null;
}

function euc2(ax, az, bx, bz) {
  const dx = ax - bx, dz = az - bz;
  return dx * dx + dz * dz;
}

// A settled soak enters the pending queue (once — re-settles of an owned
// block cannot happen: busy cells refuse to arm).
export function noteSoakSettled(dimName, x, y, z) {
  const st = stateFor(dimName);
  const k = cellKey(x, y, z);
  if (st.pending.has(k)) return false;
    st.pending.set(k, { x, y, z, fails: 0, nextTry: 0, lastNearD: Infinity, triN: 0 });
  return true;
}

// The mob's valid stance slots (fit-gated set above) — the one list the
// arrival predicates read.
function soakValidSlots(mob, c) {
  return soakRankSlots(c, mob, capsOf(mob));
}

// Doorstep: wedged a hair outside the arrival square (the nav keeps a route
// it cannot finish and never lets go). Close enough to face the block:
// within ARRIVE_D of a stance slot centre (face or top edge, base or rim
// level, dry or wet) instead of contained in it. The block's own column
// never counts. Wet slots read at their surface: a floating mob rides
// surface − h/3, so the integer cell level would never read reached.
function soakDoorstep(mob, c) {
  const slots = soakValidSlots(mob, c);
  if (!slots.length) return false;
  for (const f of slots) {
    if (Math.abs(mob.pos.y - (f.wet && f.surface != null ? f.surface - (mob.h ?? 1) * MOB_FLOAT_FRAC : f.y)) > 0.5) continue;
    if (Math.hypot(mob.pos.x - (f.x + 0.5), mob.pos.z - (f.z + 0.5)) <= ARRIVE_D) return true;
  }
  return false;
}

// Arrived: the mob's centre stands on a stance slot of the block — face
// or top edge, base or rim level, dry or afloat — never on the block's own
// column. Or the mob stands pressed against a stance: centre within a body
// radius past the arrival square, same level — the last 0.1–0.2 the drives
// refuse (nose on the block or the jamb) still counts, since only contact
// matters.
const SOAK_PRESS_D = 0.5;
function soakPressed(mob, c) {
  const reach = (mob.hw ?? 0.3) + SOAK_PRESS_D;
  for (const f of soakValidSlots(mob, c)) {
    if (Math.abs(mob.pos.y - (f.wet && f.surface != null ? f.surface - (mob.h ?? 1) * MOB_FLOAT_FRAC : f.y)) > 0.5) continue;
    if (Math.hypot(mob.pos.x - (f.x + 0.5), mob.pos.z - (f.z + 0.5)) <= reach) return true;
  }
  return false;
}
function soakArrived(mob, c) {
  for (const f of soakValidSlots(mob, c)) {
    if (Math.abs(mob.pos.y - (f.wet && f.surface != null ? f.surface - (mob.h ?? 1) * MOB_FLOAT_FRAC : f.y)) > 0.5) continue;
    if (Math.abs(mob.pos.x - (f.x + 0.5)) <= 0.5 &&
        Math.abs(mob.pos.z - (f.z + 0.5)) <= 0.5) return true;
  }
  return soakPressed(mob, c);
}

// Pin the face/dwell: turn in place to face the block. The mover revokes
// every translation while frozen, so the body holds exactly still beside
// the dirt. Callers gate on settled (no hop in flight): pinning drops the
// hop outright, so a mob pinned mid-hop would fall off its landing block
// and dwell intersecting the geometry around it.
// A latched corridor lane would own the yaw past the freeze (its blend
// rewrites yawTarget every tick), so it is dropped too — the dispatch
// owns the heading alone from here.
function pinFace(mob, c) {
  const tx = c.x + 0.5, tz = c.z + 0.5;
  mob.yawTarget = Math.atan2(tx - mob.pos.x, tz - mob.pos.z);
  dropLane(mob);
  mob.followLine = null;
  mob.hop = null; mob.pitch = 0;
  mob.target = null;
  mob.roam = null;
  mob.wanderT = 0;
  if (mob.vel) { mob.vel.x = 0; mob.vel.z = 0; }
}

// Crowded activation (Chebyshev <= CROWD_R, same dim): any other live
// soaked cell — a soaking run on dirt, a pending or owned block with its
// variant, the mob's own queue included — flags the dry tick with a red
// blink and deactivates the soak (variant cleared, so it can never grow a
// pine later). Dead queue entries never crowd: the first handled of a
// crowded neighbourhood dies, then the neighbours handle normally.
// Exception: a strictly vertical column (same x,z, 1 <= |dy| <= COLUMN_R)
// never crowds — stacked soils are handled as one batch (see below).
const CROWD_R = 2;
// Vertical column half-height: handling one block of a same-x,z stack
// deactivates the mates within +-COLUMN_R at the same time, with no blink.
const COLUMN_R = 2;
function isColumnMate(c, o) {
  return o.x === c.x && o.z === c.z && o.y !== c.y && Math.abs(o.y - c.y) <= COLUMN_R;
}
function soakCrowded(dimName, c, mobs) {
  const near = (o) =>
    (o.x !== c.x || o.y !== c.y || o.z !== c.z) &&
    !isColumnMate(c, o) &&
    Math.abs(o.x - c.x) <= CROWD_R &&
    Math.abs(o.y - c.y) <= CROWD_R &&
    Math.abs(o.z - c.z) <= CROWD_R;
  for (const run of activeRunsIn(dimName)) {
    if (near(run) && getBlock(run.x, run.y, run.z) === DIRT) return true;
  }
  for (const o of stateFor(dimName).pending.values()) {
    if (near(o) && soakLive(o)) return true;
  }
  for (const m of mobs) {
    if ((m.dim ?? "over") !== dimName || m.alive === false) continue;
    for (const o of m._soakQueue ?? []) if (near(o) && soakLive(o)) return true;
  }
  return false;
}

// Live soaked mates stacked above/below the anchor (strictly same x,z,
// 1 <= |dy| <= COLUMN_R): settled/pending/owned cells only, never running
// runs (they finish and queue on their own). Handling the anchor
// deactivates the whole column at once — one dwell dries the stack, only
// the anchor may grow a pine, mates dry silently with no blink.
function soakColumnMates(dimName, c, mobs) {
  const out = [];
  const seen = new Set();
  const consider = (o) => {
    if (!isColumnMate(c, o)) return;
    const k = cellKey(o.x, o.y, o.z);
    if (seen.has(k)) return;
    seen.add(k);
    if (soakLive(o)) out.push({ x: o.x, y: o.y, z: o.z });
  };
  for (const o of stateFor(dimName).pending.values()) consider(o);
  for (const m of mobs) {
    if ((m.dim ?? "over") !== dimName || m.alive === false) continue;
    for (const o of m._soakQueue ?? []) consider(o);
  }
  return out;
}

// Deactivate a handled anchor's column mates: clear their variant, drop
// them from pending, strip any stored pine dims so a concurrently handled
// mate cannot grow a second pine, and report them as done (mesh refresh).
// Queue entries are left in place — now dead, they abort without a blink
// on their next tick via the !soakLive guard.
function stripQueuePineDims(dimName, x, y, z, mobs) {
  for (const m of mobs) {
    if ((m.dim ?? "over") !== dimName || m.alive === false) continue;
    for (const o of m._soakQueue ?? []) {
      if (o.x === x && o.y === y && o.z === z) delete o._pineDims;
    }
  }
}
function deactivateColumn(dimName, anchor, mobs, done) {
  const mates = soakColumnMates(dimName, anchor, mobs);
  if (!mates.length) return mates;
  const st = stateFor(dimName);
  for (const mt of mates) {
    clearReactionAt(mt.x, mt.y, mt.z);
    st.pending.delete(cellKey(mt.x, mt.y, mt.z));
    stripQueuePineDims(dimName, mt.x, mt.y, mt.z, mobs);
    done.push(mt);
  }
  return mates;
}

// Pin the dwell: same frozen hold, already facing from the face phase.
function pinDwell(mob, c) {
  pinFace(mob, c);
  const target = { x: c.x + 0.5, z: c.z + 0.5 };
  mob.target = target;
  mob.wanderT = NO_EXPIRY;
  mob.roam = {
    mode: "commit", heading: mob.yawTarget,
    target, tgt: target, t: 0, span: NO_EXPIRY, soak: true,
  };
}

// Escape heading: leave back the way the mob came, by turn priority
// from the dwell facing — 180° (straight away), then ±135°, ±90°,
// ±45°, and straight on (0°) last. The first heading that is actually
// practicable wins: a free ray of at least the leave distance, or a
// step up ahead within the two cells the leave walk crosses next (the
// soakLeave dock hops it — a riser behind the mob must not demote the
// 180° when the hop can climb it). No heading practicable: the longest
// ray wins (pivot/leave timeouts and unstick take it from there).
const SOAK_EXIT_TURNS = [0, -Math.PI / 4, Math.PI / 4, -Math.PI / 2, Math.PI / 2,
  -(3 * Math.PI) / 4, (3 * Math.PI) / 4, Math.PI];
export function escapeDir(mob, c) {
  const ax = mob.pos.x - (c.x + 0.5), az = mob.pos.z - (c.z + 0.5);
  const al = Math.hypot(ax, az) || 1;
  const away = Math.atan2(ax / al, az / al);
  const blockedAt = (x, z) =>
    aabbIntersectsSolid(x, mob.pos.y, z, mob.hw, mob.h) ||
    !centerHeadroom(x, mob.pos.y, z, mob.h);
  const cur = datumCellAt(mob, mob.pos.x, mob.pos.z);
  const stepUpAhead = (dx, dz) => {
    if (cur == null) return false;
    for (const reach of [1.0, 1.6, 2.2]) {
      const cx = Math.floor(mob.pos.x + dx * reach), cz = Math.floor(mob.pos.z + dz * reach);
      if (cx === c.x && cz === c.z) continue; // the handled block's own top is no exit step
      const dc = datumCellAt(mob, cx + 0.5, cz + 0.5);
      if (dc != null && dc > cur && dc - cur <= effStepUp(mob)) return true;
    }
    return false;
  };
  let best = away, bestRay = -1;
  for (const off of SOAK_EXIT_TURNS) {
    const h = away + off;
    const dx = Math.sin(h), dz = Math.cos(h);
    const d = rayDist(mob.pos.x, mob.pos.z, dx, dz, blockedAt, 4, 0.1);
    if (d > bestRay) { bestRay = d; best = h; }
    if (d >= SOAK_LEAVE_DIST) return h;
    if (stepUpAhead(dx, dz)) return h;
  }
  return best;
}

// About-face: pivot in place onto the escape heading (180° privileged,
// see escapeDir) — the block ends up behind the mob and the leave
// retraces the way it came. No target, no commit: the frozen mover
// only turns.
function startPivot(mob, c) {
  mob.yawTarget = escapeDir(mob, c);
  dropLane(mob);
  mob.followLine = null;
  mob._soakPivot = true;
  mob._soakPivotT = 0;
  mob.hop = null; mob.pitch = 0;
  mob.target = null;
  mob.roam = null;
  mob.wanderT = 0;
}

// Quit walk: leave the block behind on foot, wall rides off (a ride around
// the quit block is not a quit). The `soakLeave` marker owns the level
// crossing back the way the mob came (step down walk-off, or dock hop up —
// arbiter ownsLevelWhen + the mover dock), scoped to this commit only:
// free roam keeps its datum gate. A queued next block takes over at the
// end of the pivot instead — the nav owns that departure.
function startLeave(mob) {
  dropLane(mob);
  mob.followLine = null;
  const h = mob.yawTarget;
  const target = {
    x: mob.pos.x + Math.sin(h) * SOAK_LEAVE_DIST,
    z: mob.pos.z + Math.cos(h) * SOAK_LEAVE_DIST,
  };
  mob._soakLeave = { x: target.x, z: target.z, t: 0 };
  mob.target = target;
  mob.wanderT = NO_EXPIRY;
  mob.hop = null; mob.pitch = 0;
  // target and tgt share the reference (like publishNavCommit/latchCommit):
  // separate objects read as a broken commit and decide would re-roll it.
  mob.roam = {
    mode: "commit", heading: h, target, tgt: target,
    t: 0, span: NO_EXPIRY, noRide: true, soakLeave: true,
  };
}

// Display legs: legs[i] draws the walk from queue[i] to queue[i+1].
// The current leg (mob -> head) reads live from mob.nav.path.
function pushLeg(mob, from, to, leg, rev) {
  if (!mob._soakLegs) mob._soakLegs = [];
  mob._soakLegs.push({
    from: { x: from.x, y: from.y, z: from.z },
    to: { x: to.x, y: to.y, z: to.z },
    path: leg?.cells ?? null,
    cost: leg?.cost ?? Infinity,
    moves3D: !!leg?.moves3D,
    rev,
  });
}
function shiftLegs(mob) {
  mob._soakLegs?.shift();
}

// Order the blocks past the pinned head by shortest nav path through all
// of them (Held-Karp up to SOAK_ROUTE_EXACT rest blocks, greedy
// nearest-neighbor beyond). Pair costs come from the cache; fresh plans
// spend the budget, unknowns fall back to Euclidean order without plans.
// Blocks with no proven path from the tour are returned excluded (the
// caller requeues them — other mobs may repick them).
function orderBlocks(start, rest, stats, budget, st = null) {
  if (!rest.length) return { order: [], excluded: [] };
  if (rest.length === 1) {
    const leg = legPlan(start, rest[0], stats, budget, st);
    if (leg === undefined) return { order: [...rest], excluded: [] };
    if (!leg) return { order: [], excluded: [...rest] };
    return { order: [...rest], excluded: [] };
  }
  const nodes = [start, ...rest];
  const n = nodes.length;
  // Cost matrix, Infinity when unknown-or-impossible for now.
  const mat = [];
  let complete = true;
  for (let i = 0; i < n; i++) {
    mat.push([]);
    for (let j = 0; j < n; j++) {
      if (i === j) { mat[i].push(0); continue; }
      const r = legPlan(nodes[i], nodes[j], stats, budget, st);
      if (r === undefined) { mat[i].push(undefined); complete = false; }
      else mat[i].push(r ? r.cost : Infinity);
    }
  }
  const finite = (v) => v !== Infinity;
  if (complete && rest.length <= SOAK_ROUTE_EXACT) {
    // Held-Karp from the fixed start over all nodes.
    const full = (1 << n) - 1;
    const dp = new Map(); // "mask,last" -> cost
    const par = new Map();
    dp.set(`1,0`, 0);
    for (let mask = 1; mask <= full; mask++) {
      if (!(mask & 1)) continue;
      for (let last = 0; last < n; last++) {
        if (!(mask & (1 << last))) continue;
        const cur = dp.get(`${mask},${last}`);
        if (cur === undefined) continue;
        for (let nx = 1; nx < n; nx++) {
          if (mask & (1 << nx)) continue;
          const w = mat[last][nx];
          if (!finite(w)) continue;
          const nm = mask | (1 << nx);
          const k = `${nm},${nx}`;
          if (cur + w < (dp.get(k) ?? Infinity)) {
            dp.set(k, cur + w);
            par.set(k, last);
          }
        }
      }
    }
    let bestLast = -1, bestCost = Infinity;
    for (let last = 1; last < n; last++) {
      const c = dp.get(`${full},${last}`) ?? Infinity;
      if (c < bestCost) { bestCost = c; bestLast = last; }
    }
    if (bestLast >= 0) {
      const seq = [];
      let mask = full, last = bestLast;
      while (last !== 0) {
        seq.unshift(nodes[last]);
        const p = par.get(`${mask},${last}`);
        mask &= ~(1 << last);
        last = p;
      }
      return { order: seq, excluded: [] };
    }
    // No finite full tour: fall through to greedy (which excludes).
  }
  // Greedy nearest-neighbor from the head; unreachable-from-here rest is
  // excluded (others may repick it), unknowns keep Euclidean order.
  const order = [];
  const excluded = [];
  let cur = 0; // index into nodes, start at head (0)
  let remaining = rest.map((c, i) => i + 1);
  for (;;) {
    let pick = -1, pickCost = Infinity, pickEuc = -1;
    for (const j of remaining) {
      const w = mat[cur][j];
      if (finite(w) && w < pickCost) { pickCost = w; pick = j; }
    }
    if (pick < 0) {
      // Nothing proven reachable: keep Euclidean order for the unknowns,
      // exclude the proven-impossible ones.
      const unk = [], imp = [];
      for (const j of remaining) {
        let anyFinite = false, anyUnknown = false;
        for (let i = 0; i < n; i++) {
          const w = mat[i][j];
          if (w === undefined) anyUnknown = true;
          else if (finite(w) && i !== j) anyFinite = true;
        }
        (anyFinite || anyUnknown ? unk : imp).push(j);
      }
      unk.sort((a, b) =>
        euc2(nodes[cur].x, nodes[cur].z, nodes[a].x, nodes[a].z) -
        euc2(nodes[cur].x, nodes[cur].z, nodes[b].x, nodes[b].z));
      for (const j of unk) order.push(nodes[j]);
      for (const j of imp) excluded.push(nodes[j]);
      break;
    }
    order.push(nodes[pick]);
    remaining = remaining.filter((j) => j !== pick);
    cur = pick;
    if (!remaining.length) break;
  }
  return { order, excluded };
}

// Recompute the chain past the pinned head: shortest path through all
// queued blocks, display legs rebuilt, inaccessibles excluded to pending
// (re-pickable by other mobs). Runs on queue edits, never per tick.
function recomputeRoute(st, mob, q) {
  const rest = q.slice(1);
  mob._soakLegs = [];
  if (!rest.length) return;
  const stats = statsOf(mob);
  const budget = { n: SOAK_ROUTE_PLANS };
  const { order, excluded } = orderBlocks(q[0], rest, stats, budget, st);
  for (const ex of excluded) {
    if (soakLive(ex)) st.pending.set(cellKey(ex.x, ex.y, ex.z), ex);
    noteRefused(mob, ex);
  }
  q.length = 1;
  for (const c of order) q.push(c);
  let prev = q[0];
  for (const c of order) {
    const leg = legPlan(prev, c, stats, budget, st);
    pushLeg(mob, prev, c, leg, worldRevision);
    prev = c;
  }
}

// q[0] consumed (handled, aborted or given up): walk the next head or
// release, then recompute the rest of the chain. A head this mob proved
// unroutable (same revision, same spot) moves back to pending without
// re-paying the search; timeouts and token misses are unknown, retried.
function nextHead(st, mob, q) {
  if (q.length) {
    let ok = false;
    if (!refusedAt(mob, q[0], "deep")) {
      const stats = {};
      ok = assignHead(st, mob, q[0], null, stats) != null;
      if (!ok && stats.planned && !stats.suspended) {
        if (!stats.timedOut && !stats.capped) noteRefused(mob, q[0], "deep");
        else noteUnknown(mob, q[0], "deep");
      }
      // Slice or tokens spent with more to come: the head stays queued,
      // retry next tick — a suspension or deferral is never a failure
      // to drop.
      if (!ok && (stats.suspended || stats.deferred)) return;
    }
    if (!ok) {
      const c = q.shift();
      shiftLegs(mob);
      if (soakLive(c)) st.pending.set(cellKey(c.x, c.y, c.z), c);
      if (!q.length) { releaseMob(mob); return; }
    }
  } else { releaseMob(mob); return; }
  recomputeRoute(st, mob, q);
}

// Demotion release (farm.js LOD): hand the queued cells back to
// pending first (still soaked-marked, dispatchable by anyone later),
// then the field-for-field release above.
export function releaseSoakToPending(mob) {
  const st = stateFor(mob.dim ?? "over");
  for (const c of mob._soakQueue ?? []) {
    if (soakLive(c)) st.pending.set(cellKey(c.x, c.y, c.z), c);
  }
  releaseMob(mob);
}

function releaseMob(mob) {
  clearNav(mob);
  mob._soakQueue = null;
  mob._soakCut = null;
  mob._soakResume?.clear();
  mob._soakLegs = null;
  mob._soakDwell = 0;
  mob._soakDwellExt = 0;
  mob._soakGone = null;
  mob._soakFace = false;
  mob._soakFaceT = 0;
  mob._soakPivot = false;
  mob._soakPivotT = 0;
  mob._soakLeave = null;
  mob._soakSwapT = 0;
  mob.roam = null;
  mob.target = null;
  mob.wanderT = 0;
}

// Give the live head back to pending (still soaked-marked) and move on —
// a lost turn, a wedged dwell: never dry skewed, retry later instead.
function abortHead(st, mob, q) {
  clearNav(mob);
  const c = q.shift();
  shiftLegs(mob);
  mob._soakFace = false;
  mob._soakFaceT = 0;
  mob._soakDwell = 0;
  mob._soakDwellExt = 0;
  mob._soakGone = null;
  if (soakLive(c)) st.pending.set(cellKey(c.x, c.y, c.z), c);
  nextHead(st, mob, q);
}

// Tour cost dry-run: the mob's leg to `first`, then the optimal order past
// it (same ordering as recomputeRoute, nothing mutated). Unknown legs
// (budget spent) read Euclidean so both tours stay comparable; excluded
// blocks cost nothing on either side (pending-bound either way). Infinity
// when even the first leg has no path.
function mobPlan(st, mob, c, stats = null) {
  const ms = sliceLeft(st, SOAK_RANK_MS);
  if (ms <= 0) { st.short = true; return null; }
  return planPath(mob, createTarget("soak-side", { x: c.x, y: c.y, z: c.z }),
    { capabilities: capsOf(mob), maxRadius: Infinity, maxNodes: SOAK_RANK_NODES, maxMs: ms, stats });
}
function tourCost(st, mob, first, rest) {
  if (refusedAt(mob, first, "rank")) return Infinity;
  const rep = {};
  const toFirst = mobPlan(st, mob, first, rep);
  if (!toFirst) {
    if (!st.short) {
      if (!rep.timedOut && !rep.capped) noteRefused(mob, first, "rank");
      else noteUnknown(mob, first, "rank");
    }
    return Infinity;
  }
  const stats = statsOf(mob);
  const budget = { n: SOAK_ROUTE_PLANS };
  const { order } = orderBlocks(first, rest, stats, budget, st);
  let total = toFirst.cost;
  let prev = first;
  for (const c of order) {
    const leg = legPlan(prev, c, stats, budget, st);
    total += leg ? leg.cost
      : Math.sqrt(euc2(prev.x + 0.5, prev.z + 0.5, c.x + 0.5, c.z + 0.5));
    prev = c;
  }
  return total;
}

// Head swap by tour gain: adopt the candidate as head when walking it
// first shortens the whole remaining tour (by SOAK_HEAD_SWAP_MARGIN) — a
// block beside the mob wins by the backtrack it avoids, not only by
// nearness. Mid-nav only (never face/dwell/pivot/leave — those phases are
// committed; never at the head's door), then the chain is recomputed.
// Failures fall back to pending + next head. Returns true when the queue
// or nav was mutated (the caller stops the tick).
function maybeSwapHead(st, mob, q, cand) {
  if (!q.includes(cand) || q.length < 2) return false;
  if (!mob.nav || mob._soakFace || (mob._soakDwell ?? 0) > 0 || mob._soakPivot || mob._soakLeave) return false;
  if (soakArrived(mob, q[0])) return false;
  const head = q[0];
  const rest = q.slice(1).filter((c) => c !== cand);
  const tourA = tourCost(st, mob, head, [cand, ...rest]);
  const tourB = tourCost(st, mob, cand, [head, ...rest]);
  if (tourB >= tourA - SOAK_HEAD_SWAP_MARGIN) return false;
  // No deep token left this tick, or this mob proved the candidate
  // unroutable: keep walking the head, swap next tick — never dismantle
  // a walking queue for a plan that cannot run yet.
  if ((st.deepLeft ?? 0) <= 0 || refusedAt(mob, cand, "deep")) return false;
  // Plan before dismantling: the resumable search may suspend (retry next
  // tick) or fail (keep the head) — the walking queue is only touched for
  // a found plan, never for a search still running.
  const res = deepStepFor(st, mob, cand);
  if (res.status === "deferred" || res.status === "exhausted") return false;
  if (res.status === "suspended") return true;
  if (res.status !== "found") {
    if (res.status === "proven") noteRefused(mob, cand, "deep");
    else noteUnknown(mob, cand, "deep");
    return false;
  }
  q.splice(q.indexOf(cand), 1);
  q.unshift(cand);
  clearNav(mob);
  if (!assignHead(st, mob, cand, res.plan)) {
    q.shift();
    shiftLegs(mob);
    if (soakLive(cand)) st.pending.set(cellKey(cand.x, cand.y, cand.z), cand);
    nextHead(st, mob, q);
  } else {
    recomputeRoute(st, mob, q);
  }
  return true;
}

// Body stats for a fake mob standing on a block cell.
function statsOf(mob) {
  return {
    type: mob.type,
    capabilities: capsOf(mob),
    hw: mob.hw, h: mob.h,
    nose: mob.nose, tail: mob.tail,
    maxDrop: mob.maxDrop ?? 1, stepUp: mob.stepUp ?? 0,
    dim: mob.dim ?? "over",
  };
}

// Plan from beside a soaked block cell (the cell itself is solid, so the
// fake mob stands on a stance slot — face or top edge, dry or afloat —
// closest to the target). Slot groups follow the arrival tiers
// (`goalsFor`): the block's own level first, rim (+1) second. A block
// flush with the ground has no standing own-level slot (its neighbours
// are ground cells), so the departure must read rim exactly like the
// arrival does — level-only departures made every flush-to-flush leg
// read impossible and split a flush row over one mob per block. Wet
// sides start the fake mob at its float level under the owner's
// capabilities. Returns {cost, cells} or null. Pure geometry: same
// inputs, same plan.
function planLegCells(fromCell, to, stats, st = null) {
  const tx = to.x + 0.5, tz = to.z + 0.5;
  const slots = soakRankSlots(fromCell, stats, stats.capabilities)
    .map((f) => ({ x: f.x, y: f.y, z: f.z, wet: !!f.wet, surface: f.surface ?? null }))
    .sort((a, b) =>
      euc2(a.x + 0.5, a.z + 0.5, tx, tz) - euc2(b.x + 0.5, b.z + 0.5, tx, tz));
  const groups = [
    slots.filter((f) => f.y === fromCell.y),
    slots.filter((f) => f.y !== fromCell.y),
  ];
  const target = createTarget("soak-side", { x: to.x, y: to.y, z: to.z });
  for (const sides of groups) {
    let unknown = false;
    for (const s of sides) {
      // Each side re-reads the frame slice: one leg never burns more than
      // its share. A spent slice reads unknown (retry later), never
      // impossible — and a timed-out side is skipped, not conclusive.
      const ms = st ? sliceLeft(st, SOAK_RANK_MS) : SOAK_RANK_MS;
      if (ms <= 0) { if (st) st.short = true; return undefined; }
      const fake = {
        type: stats.type,
        capabilities: stats.capabilities,
        pos: {
          x: s.x + 0.5,
          y: s.wet ? s.surface - (stats.h ?? 1) * MOB_FLOAT_FRAC : s.y,
          z: s.z + 0.5,
        },
        hw: stats.hw, h: stats.h,
        nose: stats.nose, tail: stats.tail,
        maxDrop: stats.maxDrop, stepUp: stats.stepUp,
        alive: true, dim: stats.dim,
      };
      const ps = {};
      const plan = planPath(fake, target, { capabilities: stats.capabilities, maxRadius: Infinity, maxNodes: SOAK_RANK_NODES, maxMs: ms, stats: ps });
      if (plan) return { cost: plan.cost, cells: plan.cells, moves3D: !!plan.moves3D };
      if (ps.timedOut || ps.capped) unknown = true;
    }
    // Unproven group: retry later instead of pricing the leg off the
    // next tier's departure stance.
    if (unknown) return undefined;
  }
  return null;
}

// Pairwise nav-cost cache (LRU, revision-keyed): block->block legs never
// replan twice at the same revision. null = proven impossible (the chain
// compare and the reorder skip it without paying again).
const pairCache = new Map();
function pairKey(f, t, rev) {
  return `${f.x},${f.y},${f.z}>${t.x},${t.y},${t.z}@${rev}`;
}
function touchPair(key) {
  const v = pairCache.get(key);
  pairCache.delete(key);
  pairCache.set(key, v);
  return v;
}
// budget: {n} fresh plans left, or null for uncapped. st (or null on
// timeless ticks) shares the frame slice across sides. Returns the cached
// or fresh {cost, cells}, null when proven impossible, undefined when the
// count budget or the frame slice ran out (unknown — cached never, the
// budget never spent on unrun work, and never a reason to exclude).
function legPlan(fromCell, to, stats, budget = null, st = null) {
  const key = pairKey(fromCell, to, worldRevision);
  if (pairCache.has(key)) return touchPair(key);
  if (budget && budget.n <= 0) return undefined;
  if (st && sliceLeft(st, SOAK_RANK_MS) <= 0) { st.short = true; return undefined; }
  const res = planLegCells(fromCell, to, stats, st);
  if (res === undefined) return undefined;
  if (budget) budget.n--;
  pairCache.set(key, res);
  if (pairCache.size > SOAK_PAIR_CACHE) pairCache.delete(pairCache.keys().next().value);
  return res;
}

function assignHead(st, mob, c, preplan = null, stats = null) {
  const target = createTarget("soak-side", { x: c.x, y: c.y, z: c.z });
  const caps = capsOf(mob);
  // A reused auction plan costs no new search; a fresh deep plan advances
  // the resumable search one slice under the tick's token and frame slice
  // (neither left: defer, the caller keeps the head queued). stats.planned
  // reports whether a search actually ran, stats.deferred whether nothing
  // ran at all (token spent or slice exhausted — defer, never a failure),
  // stats.capped whether it ended unknown at the node cap (never a refusal
  // then).
  let plan = preplan;
  if (plan == null) {
    const res = deepStepFor(st, mob, c);
    if (stats) stats.planned = res.status !== "deferred" && res.status !== "exhausted";
    if (stats) stats.deferred = res.status === "deferred" || res.status === "exhausted";
    if (stats) stats.suspended = res.status === "suspended";
    if (res.status === "found") plan = res.plan;
    else {
      if (stats && res.status === "unknown") stats.capped = true;
      return null;
    }
  }
  // No time box rides on the nav: a stall-triggered mid-route replan must
  // not abandon a reachable route on a timeout.
  const opts = { capabilities: caps, maxRadius: Infinity, maxNodes: SOAK_MAX_NODES };
  const ok = assignNav(mob, target, opts, plan) != null;
  // Yellow yields to the soak commit: a step drawn before the dispatch
  // assigned (the standing offer runs before the soak tick) must not carry
  // the mob off the nav line — the nav owns the mob from here.
  if (ok && mob.roam?.step === true) mob.roam = null;
  return ok ? plan : null;
}

// Cheapest nav cost among the K Euclidean-closest candidates (null: none
// reachable). Owners plan from their whole route — the minimum over the
// queue blocks (pair-cached, so repeat rounds over a sealed block cost
// nothing); free mobs plan from their feet. Pairs the mob refused at this
// revision are skipped outright.
// Proven-failure memory, per mob: a null plan is only worth paying for
// once. Entries carry the kind of search that decided ('rank' within the
// rank cap, 'deep' within the deep cap — a rank outcome must never veto a
// deep attempt: far paths need the deep cap), the revision, and the mob's
// spot: a mob that moved on (walk-up, drop) searches from a fresh start
// cell, so any past outcome is dropped. Full exhaustion proves (skip);
// unknown outcomes (wall-clock timeout, node-cap hit) are counted, skipped
// after two in a row — one fluke (a GC pause) must not silence a block.
// Slow paths stay alive through the other kind (rank can never need more
// than its cap: anything slower is the deep search's job) and through any
// invalidation (revision, teleport, fresh spot).
function refusedAt(mob, c, kind) {
  const r = mob._soakRefused;
  if (!r) return false;
  const k = cellKey(c.x, c.y, c.z);
  const e = r.get(k);
  if (!e) return false;
  if (e.rev !== worldRevision) { r.delete(k); return false; }
  const dx = mob.pos.x - e.x, dz = mob.pos.z - e.z;
  if (dx * dx + dz * dz > SOAK_TP_JUMP2) { r.delete(k); return false; }
  if (e[kind]) return true;
  return ((kind === "rank" ? e.ru : e.du) ?? 0) >= 2;
}
function noteRefused(mob, c, kind = "rank") {
  let r = mob._soakRefused;
  if (!r) { r = new Map(); mob._soakRefused = r; }
  const k = cellKey(c.x, c.y, c.z);
  const e = r.get(k) ?? {};
  r.set(k, { ...e, rev: worldRevision, x: mob.pos.x, z: mob.pos.z, [kind]: true });
  if (r.size > SOAK_MEMO_CAP) r.delete(r.keys().next().value);
}
function noteUnknown(mob, c, kind) {
  let r = mob._soakRefused;
  if (!r) { r = new Map(); mob._soakRefused = r; }
  const k = cellKey(c.x, c.y, c.z);
  const e = r.get(k) ?? {};
  const u = kind === "rank" ? "ru" : "du";
  r.set(k, { ...e, rev: worldRevision, x: mob.pos.x, z: mob.pos.z, [u]: (e[u] ?? 0) + 1 });
  if (r.size > SOAK_MEMO_CAP) r.delete(r.keys().next().value);
}
// Resumable deep search, one slice per step: a far-but-connected block
// assigns across ticks instead of timing out every attempt from scratch.
// The search object lives on the mob per block (mob._soakResume): the
// A* frontier survives between ticks, so each slice continues where the
// last one stopped. Entries die with the revision (fresh world, fresh
// search), with a teleport past SOAK_TP_JUMP2 (grabbed, dropped, spawned —
// the start cell moved), with success, and with a decision (proven or
// node-cap hit); the map is size-capped like the refusal memory.
// Suspended is not a failure: no refusal, no unknown, no backoff — just
// retry next tick.
function deepResume(st, mob, c, sliceMs) {
  const k = cellKey(c.x, c.y, c.z);
  let box = mob._soakResume;
  if (!box) { box = new Map(); mob._soakResume = box; }
  let e = box.get(k);
  if (e && e.rev !== worldRevision) { box.delete(k); e = null; }
  if (e?.search?.tierState) {
    // The search origin is fixed per tier: a mob hauled past it mid-search
    // restarts instead of walking a plan from somewhere it never stood.
    // Plain wander drift (a metre or two across the slices) rides through —
    // the executor projects onto the path and replans absorb the rest.
    const ps = e.search.tierState.start;
    const dx = mob.pos.x - (ps.x + 0.5), dz = mob.pos.z - (ps.z + 0.5);
    if (dx * dx + dz * dz > SOAK_RESUME_DRIFT2) { box.delete(k); e = null; }
  }
  if (!e) {
    const target = createTarget("soak-side", { x: c.x, y: c.y, z: c.z });
    e = {
      search: beginSearch(mob, target, { capabilities: capsOf(mob), maxRadius: Infinity, maxNodes: SOAK_MAX_NODES }),
      rev: worldRevision,
    };
    box.set(k, e);
    if (box.size > SOAK_MEMO_CAP) box.delete(box.keys().next().value);
  }
  stepSearch(e.search, sliceMs);
  const s = searchStatus(e.search);
  if (s === "found") { box.delete(k); return { status: "found", plan: e.search.plan }; }
  if (s === "suspended") { c.nextTry = st.clock; return { status: "suspended" }; }
  box.delete(k);
  return { status: s }; // proven | unknown
}
// One deep step under the tick token: the shared budget across the
// assignment loop and the live execution path (next head, head swap).
// "deferred" (token spent elsewhere) spends nothing and proves nothing —
// retry next tick. "exhausted" (frame slice spent before the step ran) also
// runs nothing, but the caller must not quietly loop on it: the rank
// auction burning the slice first would starve the deep search forever.
function deepStepFor(st, mob, c) {
  const ms = sliceLeft(st, SOAK_DEEP_SLICE);
  if (ms <= 0) { st.short = true; return { status: "exhausted" }; }
  if (!takeDeep(st)) return { status: "deferred" };
  return deepResume(st, mob, c, ms);
}
function cheapest(st, cands, c, target, useRoute) {
  let best = null;
  const ranked = cands
    .map((m) => {
      let route = null;
      let d;
      if (useRoute) {
        route = routeCells(m, c);
        if (!route.length) return null;
        // Distance to the whole chain: the nearest route block, not the
        // tail — a block lying along someone's path joins that chain even
        // when the tail is far. In-progress deep targets count too, so a
        // packet settling together stacks instead of fanning out.
        d = Infinity;
        for (const cell of route) {
          d = Math.min(d, euc2(cell.x + 0.5, cell.z + 0.5, c.x + 0.5, c.z + 0.5));
        }
      } else {
        d = euc2(m.pos.x, m.pos.z, c.x + 0.5, c.z + 0.5);
      }
      return { m, d, route };
    })
    .filter(Boolean)
    .sort((a, b) => a.d - b.d || 0)
    .slice(0, SOAK_CANDIDATES);
  for (const { m, route } of ranked) {
    let plan = null;
    if (route) {
      const stats = statsOf(m);
      if (st && sliceLeft(st, SOAK_RANK_MS) <= 0) { st.short = true; st.cutSlice = true; continue; }
      const near = [...route]
        .sort((a, b) => euc2(a.x, a.z, c.x, c.z) - euc2(b.x, b.z, c.x, c.z))
        .slice(0, SOAK_ROUTE_SHORTLIST);
      const sh0 = st ? st.short : false;
      for (const cell of near) {
        st.rankRan++;
        const p = legPlan(cell, c, stats, null, st);
        if (p && (!plan || p.cost < plan.cost)) plan = p;
      }
      // Probes cut by the frame slice (unknown, never a negative): flag the
      // cut so the caller defers instead of backing off on work that never
      // ran. Side timeouts without a spent slice stay inconclusive results.
      if (!plan && st && st.short && !sh0) st.cutSlice = true;
    } else {
      // Decided pairs are skipped (costs nothing); unknown outcomes are
      // counted, skipped after two in a row. Token or frame slice spent:
      // defer quietly, never mark on an unspent probe.
      if (refusedAt(m, c, "rank")) continue;
      if (!takeRank(st)) continue;
      const ms = sliceLeft(st, SOAK_RANK_MS);
      if (ms <= 0) { st.short = true; st.cutSlice = true; continue; }
      st.rankRan++;
      const stats = {};
      plan = planPath(m, target, { capabilities: capsOf(m), maxRadius: Infinity, maxNodes: SOAK_RANK_NODES, maxMs: ms, stats });
      if (!plan) {
        if (!stats.timedOut && !stats.capped) noteRefused(m, c, "rank");
        else noteUnknown(m, c, "rank");
      }
    }
    if (plan && (!best || plan.cost < best.plan.cost)) best = { m, plan };
  }
  return best;
}

// A stance slot exists: at least one orthogonal neighbour cell where a
// mob could stand against the block: feet cell free of solid and
// liquid, ground directly below, or (for float-capable mobs, checked at
// the auction) a surface-near liquid slot the mob floats on. Base level
// (lateral faces, block sitting on the ground) or rim level (top edges,
// block flush with the surrounding surface) — no diagonal slots.
// Voxel-only and capability-agnostic: anything it rejects the planner
// would reject too (no feet cell to stand on), while the planner stays
// the sole judge of the path there.
function soakPlacement(c) {
  return soakSlotCells(c).some((f) => soakStanceStands(f, c) || soakWetSurface(f, c) != null);
}

// Backoff after a failed round — but only when triable mobs were attempted
// (grounded or afloat bodies that could actually walk the plan). Rounds
// with no triable mob (nobody around, everybody mid-air) cost nothing and
// retry next tick, so a mob that appears or lands is picked up at once
// instead of sleeping through a cooldown it never cost. Growing per
// consecutive expensive failure, so a sealed block fades to the background
// instead of re-paying full searches. c.lastNearD / c.triN record the
// closest and triable counts seen failing: any eligible mob nearer since
// (spawn, landing, walk-up) reopens the block even mid-cooldown.
const SOAK_NEAR_MARGIN = 2.0;
function soakBackoff(st, c, triN, nearD) {
  c.triN = triN;
  c.lastNearD = nearD;
  if (triN <= 0) { c.nextTry = st.clock; c.fails = 0; return; }
  c.fails = (c.fails ?? 0) + 1;
  c.nextTry = st.clock + Math.min(SOAK_RETRY_T * Math.pow(1.5, c.fails - 1), SOAK_RETRY_MAX_T);
}

// A mob that can even attempt a plan right now: standing (or afloat), not
// mid-air. Mid-air mobs fail the plan itself (no support cell), so they
// are skipped, not counted, never a reason to back off.
function mobTriable(m) {
  return hasSupport(m.pos.x, m.pos.y, m.pos.z, m.hw ?? 0.3) ||
    m.liquid != null || mobFloatDrive(m);
}

// Eligibility snapshot for the cooldown gate, hoisted per tick: the
// eligible set and its triable subset are computed once (positions and
// support never change mid-dispatch — only queues and phases do), each
// cell then pays only the distance scan. The triable count is tick-wide,
// identical for every cell. Distances below apply the same rule as the
// auction: feet for free mobs, nearest route block for owners.
function snapElig(mobs, dimName) {
  const elig = [];
  const tri = [];
  for (const m of mobs) {
    if (!soakEligible(m, dimName)) continue;
    elig.push(m);
    if (mobTriable(m)) tri.push(m);
  }
  return { elig, triN: tri.length };
}
function gateFast(pre, c) {
  let d = Infinity;
  for (const m of pre.elig) {
    const route = routeCells(m, c);
    let md;
    if (route.length) {
      md = Infinity;
      for (const cell of route) {
        md = Math.min(md, euc2(cell.x + 0.5, cell.z + 0.5, c.x + 0.5, c.z + 0.5));
      }
    } else {
      md = euc2(m.pos.x, m.pos.z, c.x + 0.5, c.z + 0.5);
    }
    if (md < d) d = md;
  }
  return { tri: pre.triN, d };
}

function tryAssignCell(st, dimName, mobs, pre, c, k) {
  const target = createTarget("soak-side", { x: c.x, y: c.y, z: c.z });
  const owners = ownerMobs(mobs, dimName);
  const free = freeMobs(mobs, dimName);
  // Auction owners must hold a real queue: a resume-only mob (deep search
  // suspended, no queue yet — null after a release, undefined when fresh)
  // bids for distance only. Stacking onto it would push onto a missing
  // queue and strand the block without a nav; it joins through the
  // resumers deep fallback once its own plan lands (then it owns a queue
  // and stacks normally).
  const triOwners = owners.filter((m) => mobTriable(m) && m._soakQueue?.length);
  const triFree = free.filter(mobTriable);
  const ran0 = st.rankRan ?? 0;
  // Rank auction, every round: owners bid their nearest route block
  // (queue or in-progress deep target), free mobs bid their feet. Same
  // rule as the cooldown gate below, so a packet settling together stacks
  // onto the first owner instead of fanning out over far mobs. Repeat
  // rounds stay cheap: decided free pairs skip via refused memory, route
  // legs hit the pair cache.
  st.cutSlice = false;
  const ownBest = triOwners.length ? cheapest(st, triOwners, c, target, true) : null;
  const freeBest = triFree.length ? cheapest(st, triFree, c, target, false) : null;
  // Owners win ties (fewer movers for the same cost).
  const pickOwner = ownBest && (!freeBest || ownBest.plan.cost <= freeBest.plan.cost);
  const winner = pickOwner ? ownBest : freeBest;
  const failBackoff = () => {
    const s = gateFast(pre, c);
    soakBackoff(st, c, s.tri, s.d);
  };
  if (!winner) {
    // Pressed fallback: no path, but a mob already stands in pressed
    // contact (nose-fitting stop, low ceiling the planner refuses) — assign
    // at once, face-first with no nav to walk. Contact is contact: the
    // face/dwell/dry flow below handles it like any arrival. Pure geometry,
    // so it runs even on a spent frame slice. Any queueless mob without nav
    // counts, including one holding an in-progress deep search.
    let near = null, nearD = Infinity;
    for (const m of mobs) {
      if ((m.dim ?? "over") !== dimName || m.alive === false) continue;
      if (!soakEligible(m, dimName) || m.nav || m._soakQueue?.length || m._soakLeave) continue;
      if (m.hop) continue; // settled only: pinning cancels a hop mid-flight
      if (!hasSupport(m.pos.x, m.pos.y, m.pos.z, m.hw ?? 0.3)) continue;
      if (!soakPressed(m, c)) continue;
      const d = euc2(m.pos.x, m.pos.z, c.x + 0.5, c.z + 0.5);
      if (d < nearD) { nearD = d; near = m; }
    }
    if (near) {
      near._soakQueue = [c];
      near._soakResume?.delete(k);
      st.pending.delete(k);
      near._soakFace = true;
      near._soakFaceT = 0;
      pinFace(near, c);
      return true;
    }
    // Spent slice or tokens with nothing probed for this cell: the
    // auction never ran — defer quietly (fresh tokens next tick), never
    // back off on unspent work. Probes that ran and found nothing fall
    // through to the deep fallback and the backoff below.
    if (st.short && (st.rankRan ?? 0) <= ran0) { c.nextTry = st.clock; return false; }
    // Deep fallback in two steps. First, continue in-progress deep searches
    // for this exact cell (any mob, owners first): a mob already searching
    // c keeps it, so a packet does not restart elsewhere. Then, new deep
    // plans on undecided free mobs only, nearest feet first — owners never
    // start feet-based far searches (that would backtrack the whole map;
    // they only ever join through the route auction above).
    const resumers = mobs.filter((m) =>
      (m.dim ?? "over") === dimName && m.alive !== false &&
      !isCarried(m) && !m._blast && !m._riding &&
      mobTriable(m) && m._soakResume?.has(k) && !refusedAt(m, c, "deep"))
      .sort((a, b) =>
        euc2(a.pos.x, a.pos.z, c.x + 0.5, c.z + 0.5) -
        euc2(b.pos.x, b.pos.z, c.x + 0.5, c.z + 0.5));
    const cands = free
      .filter((m) => mobTriable(m) && !refusedAt(m, c, "deep"))
      .sort((a, b) =>
        euc2(a.pos.x, a.pos.z, c.x + 0.5, c.z + 0.5) -
        euc2(b.pos.x, b.pos.z, c.x + 0.5, c.z + 0.5));
    let deepRan = false;
    const stepOne = (deep, isResume) => {
      // No reservation while resuming: a mob without a queue stays out of
      // the owner loop until a plan is found, so a half-decided mob is
      // never driven. First found plan wins and reserves it, like before.
      const res = deepStepFor(st, deep, c);
      if (res.status === "deferred" || res.status === "suspended") {
        // Token spent elsewhere this tick, or slice spent with more to
        // come: nothing was decided, so no backoff either — retry next
        // tick instead of sleeping on a cooldown the block never cost.
        c.nextTry = st.clock;
        return "defer";
      }
      if (res.status === "exhausted") {
        // The frame slice ran out before the search ran: retry next tick,
        // never back off on work that never ran (no failure recorded).
        c.nextTry = st.clock;
        return "defer";
      }
      if (res.status === "found") {
        if (deep._soakQueue?.length) {
          deep._soakQueue.push(c);
          deep._soakResume?.delete(k);
          recomputeRoute(st, deep, deep._soakQueue);
          maybeSwapHead(st, deep, deep._soakQueue, c);
          st.pending.delete(k);
          return "done";
        }
        deep._soakQueue = [c];
        if (assignHead(st, deep, c, res.plan) != null) {
          st.pending.delete(k);
          return "done";
        }
        deep._soakQueue = null;
      }
      // Proven (no path within the caps) refuses; node-cap unknown backs
      // off. A suspension never reaches here.
      deepRan = true;
      if (res.status === "proven") noteRefused(deep, c, "deep");
      else noteUnknown(deep, c, "deep");
      return isResume ? "next-resumer" : "next-cand";
    };
    for (const deep of resumers) {
      const r = stepOne(deep, true);
      if (r === "defer" || r === "done") return r === "done";
    }
    for (const deep of cands) {
      const r = stepOne(deep, false);
      if (r === "defer" || r === "done") return r === "done";
    }
    // Nothing conclusive ran for this cell this round — rank probes cut by
    // the frame slice, or no free mob to deep-try: retry next tick, never
    // back off on a verdict never reached. (Past conclusive failures still
    // refuse first, so sealed blocks keep fading to the background.)
    if (!deepRan && (st.cutSlice || !free.some((m) => mobTriable(m)))) {
      c.nextTry = st.clock;
      return false;
    }
    failBackoff();
    return false;
  }
  if (pickOwner) {
    winner.m._soakQueue.push(c);
    winner.m._soakResume?.delete(k);
    recomputeRoute(st, winner.m, winner.m._soakQueue);
    // The new block may lie closer to the walking mob than its current
    // head: promote it at once (or skip when committed/at the door).
    maybeSwapHead(st, winner.m, winner.m._soakQueue, c);
  } else {
    winner.m._soakQueue = [c];
    winner.m._soakResume?.delete(k);
    // Reuse the auction plan: no second deep search for the same target.
    if (!assignHead(st, winner.m, c, winner.plan)) {
      winner.m._soakQueue = null;
      failBackoff();
      return false;
    }
  }
  st.pending.delete(k);
  return true;
}

// Advance the dispatch for the active dimension. Returns the cells that
// dried this tick (the caller refreshes their meshes). budgetMs (framed
// ticks only) is the planning slice left this frame: rank probes, deep
// slices and display refreshes share it and defer past it instead of
// hitching. Timeless callers pass nothing and keep the per-cap behaviour.
export function tickSoak(dt, mobs = allMobs(), budgetMs = null) {
  const done = [];
  const dimName = dim;
  const st = stateFor(dimName);
  st.clock += dt;
  st.deepLeft = SOAK_DEEP_PER_TICK;
  st.rankLeft = SOAK_RANK_PER_TICK;
  st.rankRan = 0;
  st.short = false;
  st.deadline = budgetMs != null ? performance.now() + budgetMs : Infinity;
  // A voxel change clears every backoff: fresh world, fresh attempt.
  if (worldRevision !== st.lastRev) {
    st.lastRev = worldRevision;
    for (const c of st.pending.values()) { c.fails = 0; c.nextTry = 0; }
  }
  // A teleport (spawn, drop, release — any path that moves a mob farther
  // in one tick than a walk, grab flights excluded) is new information
  // like a changed mob set: clear every backoff. Grab/drop cycles keep
  // the same mob count, so the length gate below stays blind to them.
  let teleported = false;
  for (const m of mobs) {
    if ((m.dim ?? "over") !== dimName || m.alive === false) continue;
    if (isCarried(m) || m._riding || m._blast) continue;
    const px = m._soakPX, pz = m._soakPZ;
    if (px === undefined ||
        (m.pos.x - px) * (m.pos.x - px) + (m.pos.z - pz) * (m.pos.z - pz) > SOAK_TP_JUMP2) {
      teleported = true;
      // Fresh start cell: past proven-failures no longer hold, and any
      // resumable search from the old spot is dropped with them.
      m._soakRefused?.clear();
      m._soakResume?.clear();
    }
    m._soakPX = m.pos.x;
    m._soakPZ = m.pos.z;
  }
  if (teleported) {
    for (const c of st.pending.values()) { c.fails = 0; c.nextTry = 0; }
  }
  for (const [k, c] of st.pending) {
    if (!soakLive(c)) st.pending.delete(k);
  }
  for (const mob of mobs) {
    // Grab-cut snapshot (carry.js latchMob): the latch reset already wiped
    // the queue/nav before this tick could requeue them, so live cells
    // come back through the snapshot — into pending for anyone (the
    // assignment pass below may hand them straight to another mob, or
    // back to this one once it is put down).
    if (mob._soakCut?.length) {
      if ((mob.dim ?? "over") === dimName) {
        for (const c of mob._soakCut) if (soakLive(c)) st.pending.set(cellKey(c.x, c.y, c.z), c);
      }
      mob._soakCut = null;
    }
    const q = mob._soakQueue;
    // A mob mid-face/pivot/leave owns an empty queue: its phase still
    // needs processing (then the release).
    if (!q || (!q.length && !mob._soakFace && !mob._soakPivot && !mob._soakLeave)) continue;
    if ((mob.dim ?? "over") !== dimName) continue;
    if (mob.alive === false) {
      for (const c of q) if (soakLive(c)) st.pending.set(cellKey(c.x, c.y, c.z), c);
      releaseMob(mob);
      continue;
    }
    // Grabbed mid-handling: the grab cuts the handling, never freezes it —
    // live heads go back to pending for anyone, nav/face/dwell/tint all
    // cleared (the tint reads the same flags). Blast flights and hull
    // rides keep freezing: the mob returns to the same handling after.
    if (isCarried(mob) && (q?.length || mob._soakFace || mob._soakPivot ||
        (mob._soakDwell ?? 0) > 0 || mob._soakLeave ||
        mob.nav?.target?.key === "soak-side")) {
      for (const c of q ?? []) if (soakLive(c)) st.pending.set(cellKey(c.x, c.y, c.z), c);
      releaseMob(mob);
      continue;
    }
    // Frozen frames (blast flight, grab hold, hull ride): the queue waits.
    if (mob._blast || isCarried(mob) || mob._riding) continue;
    // Face in progress: turn in place until the block is ahead (or the
    // safety timeout), then the 1.5 s dwell starts.
    if (mob._soakFace) {
      if (!soakLive(q[0])) {
        // Base broken mid-face: abort, no dwell, no drying.
        clearNav(mob);
        q.shift();
        shiftLegs(mob);
        mob._soakFace = false;
        mob._soakFaceT = 0;
        nextHead(st, mob, q);
        continue;
      }
      mob._soakFaceT += dt;
      pinFace(mob, q[0]);
      if (Math.abs(normYaw(mob.yawTarget - mob.yaw)) <= SOAK_ALIGN_EPS) {
        if (soakCrowded(dimName, q[0], mobs)) {
          // Crowded activation: deactivate at once — the block unsoaks
          // while the mob dwells it out, then leaves normally. The
          // variant is gone so it can never grow a pine later; the flag
          // exempts it from the dead-head guard below for this dwell.
          // Column mates dry with it (no blink for them).
          noteSoakCrowded(dimName, q[0].x, q[0].y, q[0].z);
          clearReactionAt(q[0].x, q[0].y, q[0].z);
          done.push({ x: q[0].x, y: q[0].y, z: q[0].z });
          deactivateColumn(dimName, q[0], mobs, done);
          mob._soakGone = cellKey(q[0].x, q[0].y, q[0].z);
          delete q[0]._pineDims;
        } else if (dimName === "over") {
          // Pine eligibility (overworld only): a fitting crown with
          // spacing memory. Refusal unsoaks exactly like a crowded
          // block (same blink, dwell, leave) under its own event.
          // Column mates dry with it either way (no blink for them).
          const elig = pineEligible(dimName, q[0].x, q[0].y, q[0].z);
          if (!elig.ok) {
            notePineRefused(dimName, q[0].x, q[0].y, q[0].z);
            clearReactionAt(q[0].x, q[0].y, q[0].z);
            done.push({ x: q[0].x, y: q[0].y, z: q[0].z });
            deactivateColumn(dimName, q[0], mobs, done);
            mob._soakGone = cellKey(q[0].x, q[0].y, q[0].z);
            delete q[0]._pineDims;
          } else {
            q[0]._pineDims = elig.dims;
          }
        }
        mob._soakFace = false;
        mob._soakFaceT = 0;
        mob._soakDwell = SOAK_DWELL_T;
        mob._soakDwellExt = 0;
        pinDwell(mob, q[0]);
      } else if (mob._soakFaceT >= SOAK_FACE_MAX) {
        // The turn lost (shoved, wedged): never start a dwell skewed —
        // hand the live block back to pending for a later retry instead.
        abortHead(st, mob, q);
      }
      continue;
    }
    // Pivot in progress: no nav-end, no assignment until facing away (or
    // the safety timeout, so a wedged yaw never stalls the dispatch).
    if (mob._soakPivot) {
      mob._soakPivotT += dt;
      if (Math.abs(normYaw(mob.yawTarget - mob.yaw)) <= SOAK_ALIGN_EPS ||
          mob._soakPivotT >= SOAK_PIVOT_MAX) {
        mob._soakPivot = false;
        mob._soakPivotT = 0;
        if (q.length) {
          // A queued block takes over at once: the nav owns the departure.
          nextHead(st, mob, q);
        } else {
          // Nothing queued: walk the quit block off on foot (no rides),
          // then release.
          startLeave(mob);
        }
      }
      continue;
    }
    // Quit walk in progress: the block falls behind on foot. Wall rides
    // stay off (the noRide commit), so the mob truly leaves instead of
    // rounding the block it just quit.
    if (mob._soakLeave) {
      const L = mob._soakLeave;
      L.t += dt;
      const maxT = SOAK_LEAVE_DIST / Math.max(0.5, mob.speed ?? 1) + 2;
      if (Math.hypot(mob.pos.x - L.x, mob.pos.z - L.z) <= ARRIVE_D || L.t >= maxT) {
        mob._soakLeave = null;
        nextHead(st, mob, q);
      }
      continue;
    }
    const head = q[0];
    if (!soakLive(head) && !(mob._soakGone === cellKey(head.x, head.y, head.z) &&
        getBlock(head.x, head.y, head.z) === DIRT)) {
      // Base broken or variant gone: abort, no dwell, no drying.
      // (A deactivated handling is exempt for its own dwell, while its
      // dirt base stands — dug out, it aborts like anything else.)
      clearNav(mob);
      q.shift();
      shiftLegs(mob);
      nextHead(st, mob, q);
      continue;
    }
    if ((mob._soakDwell ?? 0) > 0) {
      mob._soakDwell -= dt;
      pinDwell(mob, head);
      if (mob._soakDwell <= 0) {
        const want = Math.atan2(head.x + 0.5 - mob.pos.x, head.z + 0.5 - mob.pos.z);
        if (Math.abs(normYaw(want - mob.yaw)) > SOAK_UNSOAK_ALIGN) {
          // Not square yet: hold the dwell and keep turning instead of
          // drying skewed; a still-misaligned handling aborts to pending.
          mob._soakDwellExt = (mob._soakDwellExt ?? 0) + dt;
          if (mob._soakDwellExt >= SOAK_DWELL_EXT_MAX) {
            abortHead(st, mob, q);
          } else {
            mob._soakDwell = dt;
          }
          continue;
        }
        // Handled: pine growth or plain drying.
        // Crowded after all (a neighbour settled mid-dwell): blink red
        // on top of drying — but only if still soaked, so a block
        // deactivated at face-complete never reports twice.
        const crowdedNow = variantAt(head.x, head.y, head.z) != null && soakCrowded(dimName, head, mobs);
        if (crowdedNow) {
          noteSoakCrowded(dimName, head.x, head.y, head.z);
        }
        if (head._pineDims && !crowdedNow && variantAt(head.x, head.y, head.z) != null) {
          // Re-check: the world may have filled the crown during the
          // dwell. Refusal blinks and dries with no growth. The stored
          // draw revalidates with a single fit; only a changed crown pays
          // the full cascade again.
          const dims = pineRefit(dimName, head.x, head.y, head.z, head._pineDims);
          const re = dims ? { ok: true, dims } : pineEligible(dimName, head.x, head.y, head.z);
          if (re.ok) {
            // Not grown yet: the pending start below fires as soon as the
            // mob has departed this block (leave/nav/release) with zero
            // body overlap against the soil cell — never during its
            // pivot/dwell beside the trunk column.
            (st.pendingPines ??= []).push({ x: head.x, y: head.y, z: head.z, dims: re.dims, mob });
          } else {
            notePineRefused(dimName, head.x, head.y, head.z);
          }
        }
        // Reset the dwell at once: a leftover negative value is truthy and
        // would read as "still dwelling" to the phase guards below.
        mob._soakDwell = 0;
        mob._soakGone = null;
        clearReactionAt(head.x, head.y, head.z);
        done.push({ x: head.x, y: head.y, z: head.z });
        // Stacked soils dry with the handled block: one dwell for the
        // whole same-x,z column within +-COLUMN_R, mates silent.
        deactivateColumn(dimName, head, mobs, done);
        q.shift();
        shiftLegs(mob);
        if (q.length) recomputeRoute(st, mob, q);
        if (q.length) {
          // A queued block takes over at once: the nav owns the departure
          // and turns naturally toward it — never an about-face pivot
          // first (the pivot would turn away from the very heading the
          // nav then has to turn back toward).
          nextHead(st, mob, q);
        } else {
          // Nothing queued: pivot in place (away, or the freest escape
          // heading when blocked) before the quit walk.
          startPivot(mob, head);
        }
      }
      continue;
    }
    // Invalidated head on nav: the world changed so no valid stance for
    // this mob remains (water poured over a flush block, a wall into the
    // last fit slot...) — the block leaves this mob's targets for pending
    // at once instead of being walked to a spot that no longer fits.
    // Nav phase only: a mob already facing/dwelling is in contact and
    // finishes (or aborts through the face rules) on its own.
    if (mob.nav && !soakValidSlots(mob, head).length) {
      abortHead(st, mob, q);
      continue;
    }
    // En-route head check (throttled): the world may have flipped nav costs
    // after stacking — a queued block whose tour first is shorter takes over
    // instead of being walked past. Exact tour comparison only past a wide
    // Euclidean prefilter (or a voxel change since the last check).
    if (mob.nav && q.length > 1) {
      mob._soakSwapT = (mob._soakSwapT ?? 0) - dt;
      if (mob._soakSwapT <= 0) {
        mob._soakSwapT = SOAK_SWAP_CHECK_T;
        const hd = Math.sqrt(euc2(mob.pos.x, mob.pos.z, head.x + 0.5, head.z + 0.5));
        let cand = null, candD = Infinity;
        for (let i = 1; i < q.length; i++) {
          const d = Math.sqrt(euc2(mob.pos.x, mob.pos.z, q[i].x + 0.5, q[i].z + 0.5));
          if (d < candD) { candD = d; cand = q[i]; }
        }
        if (cand && (candD < hd + SOAK_TOUR_SCAN || mob._soakSwapRev !== worldRevision)) {
          mob._soakSwapRev = worldRevision;
          if (maybeSwapHead(st, mob, q, cand)) continue;
        }
      }
    }
    // Wedged on the doorstep: the nav holds a route it cannot finish a hair
    // outside the arrival square. Face the block instead of stalling
    // forever — mid-route wedges keep retrying their plan untouched. A hop
    // in flight (onto a rim neighbour, say) lands first: pinning now would
    // cancel it and drop the mob off the block it is landing on.
    if (mob.nav?.wedged && !mob.hop && !mob._soakFace && !mob._soakLeave && soakDoorstep(mob, head)) {
      clearNav(mob);
      if (!soakLive(head)) {
        // Base died on the doorstep: abort instead of dwelling on air.
        q.shift();
        shiftLegs(mob);
        nextHead(st, mob, q);
      } else {
        // Face the block first (turn in place), then the dwell starts.
        mob._soakFace = true;
        mob._soakFaceT = 0;
        pinFace(mob, head);
      }
      continue;
    }
    // Hopping mobs are judged once they land (a hop over/past the slot must
    // not read as arrival or as give-up in the same tick).
    if (!mob.nav && !mob.hop && !mob._soakFace && !mob._soakLeave) {
      if (soakArrived(mob, head)) {
        if (!soakLive(head)) {
          // Base died on arrival: abort instead of dwelling on air.
          clearNav(mob);
          q.shift();
          shiftLegs(mob);
          nextHead(st, mob, q);
        } else {
          // Face the block first (turn in place), then the dwell starts.
          mob._soakFace = true;
          mob._soakFaceT = 0;
          pinFace(mob, head);
        }
      } else {
        // Gave up (no route): the block stays soaked-marked for later.
        clearNav(mob);
        q.shift();
        shiftLegs(mob);
        st.pending.set(cellKey(head.x, head.y, head.z), head);
        nextHead(st, mob, q);
      }
    }
  }
  // Pending pine starts: fire as soon as the handling mob has departed
  // this soil (queue head moved on / pivot done) with zero body overlap
  // against the soil cell, or is gone entirely. The stored draw
  // revalidates at the actual start, exactly as a dry-tick start would.
  if (st.pendingPines?.length) {
    for (let i = st.pendingPines.length - 1; i >= 0; i--) {
      const p = st.pendingPines[i];
      const om = p.mob;
      const gone = !om || om.alive === false || !mobs.includes(om);
      const head = om?._soakQueue?.[0];
      const departed = gone || (!om._soakPivot && !(head && head.x === p.x && head.y === p.y && head.z === p.z));
      const hw = om?.hw ?? 0.3, h = om?.h ?? 1;
      const overlap = !gone &&
        Math.min(om.pos.x + hw, p.x + 1) - Math.max(om.pos.x - hw, p.x) > 0 &&
        Math.min(om.pos.z + hw, p.z + 1) - Math.max(om.pos.z - hw, p.z) > 0 &&
        Math.min(om.pos.y + h, p.y + 1) - Math.max(om.pos.y, p.y) > 0;
      if (!departed || overlap) continue;
      st.pendingPines.splice(i, 1);
      const dims = pineRefit(dimName, p.x, p.y, p.z, p.dims);
      const re = dims ? { ok: true, dims } : pineEligible(dimName, p.x, p.y, p.z);
      if (!re.ok || !pineStartGrowth(dimName, p.x, p.y, p.z, re.dims)) {
        notePineRefused(dimName, p.x, p.y, p.z);
      }
    }
  }
  if (st.pending.size && SOAK_ASSIGN_MS > 0) {
    const t0 = performance.now();
    const framed = isFinite(st.deadline);
    let attempted = false;
    // A changed mob set (spawn, despawn, travel) clears every backoff: new
    // responders may succeed where the old set failed.
    if (mobs.length !== st.mobCount) {
      st.mobCount = mobs.length;
      for (const c of st.pending.values()) { c.fails = 0; c.nextTry = 0; }
    }
    // Fair rotation: the loop starts one cell further each tick, so a cell
    // stuck behind a slow one still gets its turn under the budget.
    const pre = snapElig(mobs, dimName);
    const keys = [...st.pending.keys()];
    const off = keys.length ? (st.assignOff % keys.length) : 0;
    st.assignOff++;
    for (let i = 0; i < keys.length; i++) {
      const k = keys[(off + i) % keys.length];
      const c = st.pending.get(k);
      if (!c) continue;
      // Millisecond budget, minimum one attempt per tick (no starvation):
      // bursts drain in a tick or two, quiet ticks pay nothing. Framed
      // ticks bind on the shared deadline instead.
      if (attempted && (framed ? performance.now() >= st.deadline : performance.now() - t0 >= SOAK_ASSIGN_MS)) break;
      // Cooling down from a failed round — unless the situation improved
      // since the failure was recorded: more triable mobs (landing,
      // surfacing), or any eligible mob nearer than before by a margin
      // (spawn, walk-up). Either is new information: retry at once instead
      // of sleeping through a cooldown the newcomer never cost.
      if (c.nextTry > st.clock) {
        const s = gateFast(pre, c);
        // Squared metres both sides: nearer than the recorded failure by
        // the margin reopens the block mid-cooldown (spawn, walk-up). A
        // reopened block is a fresh situation: the rank auction runs again.
        if (!(s.tri > (c.triN ?? 0) ||
            Math.sqrt(s.d) < Math.sqrt(c.lastNearD ?? Infinity) - SOAK_NEAR_MARGIN)) continue;
        c.nextTry = 0;
        c.fails = 0;
      }
      // No "contre" cell: no mob could ever stand against it — skip without
      // spending the plan budget. Stays pending: a world edit revalidates
      // it (backoffs cleared above).
      if (!soakPlacement(c)) continue;
      attempted = true;
      tryAssignCell(st, dimName, mobs, pre, c, k);
    }
  }
  // Background route refresh: replan display legs that predate the live
  // voxels, a couple per tick. Execution never waits for it (it replans
  // live per head); unreachable legs keep their last path here and are
  // excluded only when execution actually fails on them.
  let refreshed = 0;
  if (SOAK_REFRESH_PER_TICK > 0) {
    for (const mob of mobs) {
      const legs = mob._soakLegs;
      if (!legs?.length) continue;
      if ((mob.dim ?? "over") !== dimName) continue;
      if (mob.alive === false || mob._blast || isCarried(mob) || mob._riding) continue;
      const stats = statsOf(mob);
      for (const leg of legs) {
        if (refreshed >= SOAK_REFRESH_PER_TICK) break;
        if (leg.rev === worldRevision) continue;
        if (!soakLive(leg.to)) continue;
        // Display-only: a spent frame slice skips the refresh (the legs
        // keep their last path), never the execution plans above. An
        // unplanned leg (unknown, slice spent) keeps its old revision so
        // later ticks retry it instead of sealing the gap forever.
        if (st && sliceLeft(st, SOAK_RANK_MS) <= 0) break;
        const res = legPlan(leg.from, leg.to, stats, null, st);
        if (res === undefined) continue;
        if (res) { leg.path = res.cells; leg.cost = res.cost; }
        leg.rev = worldRevision;
        refreshed++;
      }
      if (refreshed >= SOAK_REFRESH_PER_TICK) break;
    }
  }
  return done;
}

// Pending blocks of a dimension (the ?color=1 overlay reads them).
export function soakPending(dimName) {
  return [...(queues.get(dimName)?.pending.values() ?? [])];
}

// Mobs currently handling soaked blocks — plus mobs mid-face/pivot after
// their last block (the overlay keeps them green through the about-face,
// then untints at the quit walk: the handling ended at the dry tick).
// Grabbed mobs never count: a grab cuts the handling (see tickSoak), so
// the tint must go with the nav, not linger through the hold.
export function soakOwners(mobs = allMobs()) {
  return mobs.filter((m) =>
    !isCarried(m) && (m._soakQueue?.length || m._soakFace || m._soakPivot));
}



// Drop a dimension's dispatch (regenerate travel, world reset).
export function clearSoakDim(name) {
  const st = queues.get(name);
  if (st) { st.pending.clear(); st.pendingPines = []; st.lastRev = -1; }
  for (const m of allMobs()) {
    if ((m.dim ?? "over") !== name) continue;
    if (!m._soakQueue?.length && !m._soakFace && !m._soakPivot && !m._soakLeave && !m._soakCut?.length) continue;
    clearNav(m);
    releaseMob(m);
  }
}

export function resetSoak() {
  queues.clear();
  for (const m of allMobs()) {
    if (!m._soakQueue?.length && !m._soakFace && !m._soakPivot && !m._soakLeave && !m._soakCut?.length) continue;
    clearNav(m);
    releaseMob(m);
  }
}
