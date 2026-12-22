// Free-move edges: the single eligibility rule behind every displacement.
// A stance is a plan cell ({x, y, z, wet, surface} — dry y is the integer
// support top, wet y is the ride level over `surface`). stanceEdge reads
// the same primitives the locomotion commits execute — the datum support
// (step.js supportCellAt: dry steps, shallow entries, shore hops), the
// liquid volume (liquidcolumn.js ride levels: cruise through a graze,
// entry into a tall column, surface-to-surface transfer inside one body,
// deep lateral air exits) and the corner rules (stairs.js stairDiagonal,
// step.js diagonalSweepFree) — so the planner's graph and the free
// stepper can never disagree about whether a step exists. Nav owns only
// the A* over these edges (costs, tiers, caps); the executor owns the
// non-geometric gates (peers, facing, cooldowns, liquid phases).
// Three-free: plain cell math over the voxel store.
import { getBlock } from "../core/store.js";
import { isLiquid } from "../core/blocks.js";
import {
  groundBelow, centerHeadroom, aabbIntersectsSolid, supportCellAt, supportSurfacesAt,
  liquidSurface, diagonalSweepFree, diagSweepSupportOk, stairStepEdge, shoreHopFromCell,
  wetStepUpOf, wetDropOf, ceilingBandBlocked, sameLevelStanceAt,
} from "./step.js";
import {
  liquidLandingBelow, liquidRideLevelFor, liquidSurfaceTopAt,
  liquidSurfaceTopBelow, liquidTouchSurface, liquidSolidAt, LIQUID_VERT_SCAN, LID_GRAZE, liquidGrazeHeight,
} from "./liquidcolumn.js";
import { mobCanFloat } from "./registry.js";
import { floatTargetY } from "./livestock.js";
import { stairDiagonal } from "./stairs.js";

// 8-way neighbour order: cardinals first, then diagonals — fixed, so two
// plans over the same world always return the same path.
export const DIRS8 = [
  [1, 0], [-1, 0], [0, 1], [0, -1],
  [1, 1], [1, -1], [-1, 1], [-1, -1],
];
// Edge costs are the executed walk length (neighborEdges): a clear
// stair diagonal crosses the shared corner straight at √2, a corner
// crossing walks centre -> via -> landing centre around the core and
// costs exactly that. No detour surcharge — pricing a clear diagonal
// above the cardinal pair made the planner zigzag a diagonal flight.
// The one non-geometric cost in the system is the deep-entry penalty
// in nav.js, a planner preference — never an eligibility rule.

// The datum stance cell a stance decides from (step.js commit datum):
// dry = its support top, wet = the float cell under the surface.
function stanceCellOf(stance) {
  if (stance.wet) {
    return stance.surface != null ? Math.round(stance.surface) - 1 : Math.floor(stance.y);
  }
  return Math.round(stance.y);
}

// no solid of the centre column inside the swept level band [y0, y1+h]
function columnBandClear(mob, x, z, y0, y1) {
  const lo = Math.floor(Math.min(y0, y1));
  // Lid graze on the band top (liquidcolumn LID_GRAZE): a drift entry
  // into a flush-lid layer top-grazes the ceiling cell by design.
  const hi = Math.floor(Math.max(y0, y1) + mob.h - LID_GRAZE - 1e-4);
  for (let by = lo; by <= hi; by++) {
    if (liquidSolidAt(x, by, z)) return false;
  }
  return true;
}

// A ride below the natural float level is a lid drift (the resume
// search in liquidRideLevelFor stepped down until the body fit):
// stamped on the stance so the debug draw reads the traversed
// submerged cell instead of straddling the surface above the lid.
function rideLidded(mob, ride) {
  return ride.y < floatTargetY(ride.surface, mob.h) - 1e-3;
}

// The canonical wet stance of a cell: ride level (drift under a lid) of
// the true surface of the liquid body the reference level floats in —
// scanned up from the reference, else the highest surface just under it.
// No window on the surface height: entering or transferring inside a
// volume is execution business (buoyancy rises/falls), the graph only
// needs the level continuous (no solid band between the two rides).
function wetTopStance(mob, x, z, refY) {
  const cx = x + 0.5, cz = z + 0.5;
  let surface = liquidSurfaceTopAt(cx, cz, mob.hw, refY);
  if (surface == null) {
    surface = liquidSurfaceTopBelow(cx, cz, mob.hw, refY + mob.h + 1, LIQUID_VERT_SCAN);
  }
  if (surface == null) return null;
  const ride = liquidRideLevelFor(mob, cx, cz, surface);
  if (!ride) return null;
  if (!centerHeadroom(cx, ride.y, cz, liquidGrazeHeight(mob.h))) return null;
  return { y: ride.y, wet: true, surface: ride.surface, lidded: rideLidded(mob, ride) };
}

// One edge from `from` into cell (x, z), or null. Kinds mirror the
// executing primitive: datum support (dry step / shallow entry / shore),
// liquid volume (cruise / column entry / surface transfer) and deep
// lateral air exit. Dry targets additionally pass ctx.walkable when the
// planner supplies one (peer obstacles + level walls — planner-side
// vetoes, never geometry); wet targets only need the ride to fit.
export function stanceEdge(ctx, from, x, z) {
  const mob = ctx.mob;
  const cx = x + 0.5, cz = z + 0.5;
  // The planner's resolved capabilities are authoritative when supplied
  // (ctx.canFloat): strategy selection already gated on them, and rigs
  // pass them by option without registering the mob type. The datum
  // support reads mobCanFloat internally, so it gets the same answer.
  const canFloat = ctx.canFloat ?? mobCanFloat(mob);
  const smob = ctx.canFloat != null && canFloat !== mobCanFloat(mob)
    ? { ...mob, floatCapable: canFloat }
    : mob;
  // Wet edges decide inside the wet window (banks/entry at 1, capped per
  // kind — never the dry stepUp 2); dry edges keep the registry window.
  const up = from.wet ? wetStepUpOf(mob) : (mob.stepUp ?? 0);
  const fromCell = stanceCellOf(from);

  // Datum support: the commit rule (dry window, shore hop onto a bank at
  // the surface, shallow wet entry / stepped surface within the window).
  const sup = supportCellAt(smob, cx, cz, fromCell, up, from.wet ? wetDropOf(mob) : null);
  if (sup) {
    if (sup.dry) {
      // The one stair edge (step.js): the datum support above must
      // also read as a legal stair edge in the shared window — the
      // same predicate the yellow scan walks, so plan and commit
      // agree on every dry step up or down.
      if (!stairStepEdge(smob, fromCell, x, z, sup.cell, { up })) return null;
      // Ceiling-band rule (step.js ceilingBandBlocked): a climb whose
      // swept band crosses a lid segment that does not follow onto
      // the landing column does not exist (a casquette over a roof
      // strip at any clearance); stepped tunnels keep their edges.
      if (ceilingBandBlocked(from.x, from.z, fromCell, x, z, sup.cell, smob.h)) return null;
      if (ctx.walkable && !ctx.walkable(x, sup.cell, z)) return null;
      return { y: sup.cell, wet: false, surface: null, kind: "support" };
    }
    return { y: sup.y, wet: true, surface: sup.surface, ...(sup.lidded === true ? { lidded: true } : {}), kind: "support" };
  }

  if (!canFloat) return null;

  // Liquid volume: cruise (same surface, hull may graze a bank — the
  // drive's contact slide resolves it), entry into a tall column from
  // the bank, and transfer between different surfaces of one connected
  // body (stepped pools, column-to-pool). Entry/transfer rides execute
  // vertically inside the target column; the edge itself is lateral.
  const top = wetTopStance(mob, x, z, from.y);
  if (top) {
    // Entry is honest when the feet cell is already liquid, or when
    // the body at the entry level already reaches the segment (its
    // top overlaps the segment bottom — a higher segment entered
    // from a lower ride, buoyancy lifts the rest of the way).
    let segBottom = Math.floor(top.surface) - 1;
    while (segBottom > 0 && isLiquid(getBlock(x, segBottom - 1, z))) segBottom--;
    const liquidHere = isLiquid(getBlock(x, Math.floor(from.y), z))
      || (from.y + mob.h > segBottom + 1e-3 && from.y < top.surface - 1e-3);
    if (liquidHere && columnBandClear(mob, x, z, from.y, top.y)) {
      const kind = !from.wet ? "columnEnter"
        : (top.surface === from.surface ? "cruise" : "columnTransfer");
      return { ...top, kind };
    }
  }

  if (from.wet) {
    // Plain lateral air exit: free air at the ride level with a real
    // landing below (ground or water) — the same rule the stepper
    // allows. Only past the step-down bound (or onto water): small
    // drops stay on the datum shore path above, so pool rims keep
    // their hop. The fall itself is executed by shared gravity.
    if (liquidSurface(cx, from.y, cz, 0.05, mob.h) == null
      && !aabbIntersectsSolid(cx, from.y, cz, mob.hw, mob.h)
      && centerHeadroom(cx, from.y, cz, mob.h)) {
      const landing = liquidLandingBelow(mob, cx, cz, from.y);
      // From a wet stance the fall bound is the WET window: a fall
      // deeper than wetDrop is an air exit whatever the dry maxDrop
      // (the datum path above already capped small drops at wetDrop,
      // so bounding here by the dry window would strand mid-depth
      // falls between the two edges).
      const deep = landing != null
        && (landing.wet || landing.y < from.y - wetDropOf(mob) - 1e-3);
      if (deep) {
        if (landing.wet) return { y: landing.y, wet: true, surface: landing.surface, kind: "airExit" };
        if (ctx.walkable && !ctx.walkable(x, landing.y, z)) return null;
        return { y: landing.y, wet: false, surface: null, kind: "airExit" };
      }
    }
    // No datum shore held (bank above the surface or drop too deep for
    // the window but the column refuses the ride-level fit): refused,
    // exactly like the free shore scan reads the rim as a wall.
  }
  return null;
}

// Every edge out of a stance: the 8 neighbouring cells through
// stanceEdge, with the shared corner law — a dry level-changing diagonal
// reads stairDiagonal (the step scan's rule, core crossing included); a
// flat diagonal is free only when both corners walk dry AT the takeoff
// level (axis-separated) or the body sweeps the shared corner clear
// (diagonalSweepFree), never through a pinch between diagonal blocks;
// wet or level-changing wet diagonals keep the existence rule (both
// orthogonal edges must exist — the float drive grazes banks by contact
// slide, so a wet corner never needs the sweep). One exception: a flat
// dry diagonal whose BOTH corners fail the datum stance is a SEAM edge
// (two surfaces touching at the corner point — onewide.js seamAt): the
// orthogonal stances need not exist at all, sampled support at the
// shared corner point (diagSweepSupportOk) gates it instead, exactly
// the passage the seam lane executes.
export function neighborEdges(ctx, node) {
  const out = [];
  const mob = ctx.mob;
  // Multi-surface edges read the same smob/up pair stanceEdge decides
  // with (planner capabilities are authoritative over the registry read).
  const canFloat = ctx.canFloat ?? mobCanFloat(mob);
  const smob = ctx.canFloat != null && canFloat !== mobCanFloat(mob)
    ? { ...mob, floatCapable: canFloat }
    : mob;
  const up = node.wet ? wetStepUpOf(mob) : (mob.stepUp ?? 0);
  for (const [dx, dz] of DIRS8) {
    const tx = node.x + dx, tz = node.z + dz;
    const to = stanceEdge(ctx, node, tx, tz);
    if (!to) continue;
    // One edge per fitting dry surface in the column, datum-first surface
    // as the primary (its walk-under route stays preferred — extras carry
    // an epsilon penalty); the extras make a block-top goal reachable
    // when a datum-fitting floor under a floating block would otherwise
    // shadow the top surface the goal stands on.
    const tos = [to];
    if (!node.wet && !to.wet && to.kind === "support") {
      const fromCell = stanceCellOf(node);
      for (const g of supportSurfacesAt(smob, tx + 0.5, tz + 0.5, fromCell, up, null)) {
        if (g === to.y) continue;
        if (!stairStepEdge(smob, fromCell, tx, tz, g, { up })) continue;
        // Same ceiling-band rule as the primary edge above.
        if (ceilingBandBlocked(node.x, node.z, fromCell, tx, tz, g, smob.h)) continue;
        if (ctx.walkable && !ctx.walkable(tx, g, tz)) continue;
        // An extra surface ABOVE the stance that continues sideways at
        // the same level is a tread of a run (a restamped spiral plate
        // overhead): the datum route reaches it tread by tread, and a
        // direct edge would dock a hop through the stack. Only an
        // ISOLATED top needs the upward extra edge — the one shared
        // isolation read (step.js sameLevelStanceAt, also the step
        // scan's pad rule). Downward extras stay: descending to a
        // lower run the primary missed (a ceiling top fitting first
        // in the column) is the only way down.
        if (g > fromCell && sameLevelStanceAt(smob, tx, tz, g)) continue;
        // An upward extra edge must be flyable onto ITS surface from
        // the canonical takeoff pose: surface existence alone plans
        // shortcuts over intermediate treads stacked in the same
        // column (a dy4 over the dy2 tread below the goal) that no
        // arc can fly — the dock refuses them forever and the plan
        // stalls on an edge that never executes. Judge the edge with
        // the same solver the dock runs, aimed at this surface.
        if (g > fromCell && !shoreHopFromCell(smob, dx, dz, node.x, node.z,
          { targetY: g, fromY: fromCell, fromX: node.x + 0.5, fromZ: node.z + 0.5 })) continue;
        tos.push({ y: g, wet: false, surface: null, kind: "support", extraSurface: true });
      }
    }
    for (const cand of tos) {
      let stair = null;
      let seam = false;
      if (dx && dz) {
        const dryPair = !node.wet && !cand.wet;
        // Dry level-changing diagonals: the ground walk reads the step
        // scan's stairDiagonal (core crossing included) — for EVERY
        // mover, float-capable included: both nodes are dry, and the
        // ground drive (the yellow/nav hop arc) executes the same
        // crossing point the scan validates. Wet level-changing
        // diagonals keep the existence rule below — their drive
        // resolves corners by contact slide at the ride level.
        if (dryPair && cand.y !== node.y) {
          stair = stairDiagonal(ctx.mob, node.x, node.z, dx, dz, node.y);
          if (!stair) continue;
        } else {
          const ox = stanceEdge(ctx, node, node.x + dx, node.z);
          const oz = stanceEdge(ctx, node, node.x, node.z + dz);
          // Wet diagonals keep the orthogonal-existence rule (contact
          // slide). A dry FLAT diagonal walks under any of three gates:
          // both corners walk dry AT the takeoff level (axis-separated),
          // the body sweeps the shared corner clear (diagonalSweepFree —
          // a missing orthogonal defers to the sweep, the passage the
          // yellow commit walks on a corner-touching flat run), or it is
          // a SEAM edge: BOTH corners fail the datum stance (missing, or
          // a dry stance off the datum — a wet corner keeps the existence
          // rule) and the shared corner point carries sampled support
          // (diagSweepSupportOk, mirroring onewide.js seamAt/diagFreeAt,
          // the passage the seam lane executes).
          if (dryPair && cand.y === node.y) {
            const cornerOffDatum = (c) => !c || (!c.wet && c.y !== node.y);
            seam = cornerOffDatum(ox) && cornerOffDatum(oz)
              && diagSweepSupportOk(ctx.mob, node.x, node.z, node.y, node.x + dx, node.z + dz);
            const cornersGood = ox && oz && ox.y === node.y && oz.y === node.y && !ox.wet && !oz.wet;
            if (!seam && !cornersGood
              && !diagonalSweepFree(ctx.mob, node.x, node.z, node.y, node.x + dx, node.z + dz, cand.y)) {
              continue;
            }
          } else {
            if (!ox || !oz) continue;
          }
        }
      }
      // Executed length: a via crossing walks centre -> via -> landing
      // centre (≥ √2 by the triangle inequality, so the octile heuristic
      // stays admissible); every other diagonal walks straight at √2.
      // An extra-surface edge pays an epsilon over the same length (the
      // datum route wins ties; the heuristic stays admissible).
      let segLen = 1;
      if (dx && dz) {
        segLen = Math.SQRT2;
        if (stair?.via) {
          const fx = node.x + 0.5, fz = node.z + 0.5;
          segLen = Math.hypot(stair.via.x - fx, stair.via.z - fz)
            + Math.hypot(node.x + dx + 0.5 - stair.via.x, node.z + dz + 0.5 - stair.via.z);
        }
      }
      out.push({
        x: tx, y: cand.y, z: tz, wet: cand.wet, surface: cand.surface,
        ...(cand.lidded === true ? { lidded: true } : {}),
        // Seam stamp (internal, like lidded): the planner's tie-break
        // discounts seam edges an epsilon so an equal-cost seam route
        // beats the drop-and-climb route the lane executor cannot run.
        ...(seam ? { seam: true } : {}),
        kind: cand.kind,
        // Extra-surface edges price their executed arc length (the hop
        // over the riser), not the ground stride: a +4 shortcut onto a
        // restamped plate overhead would otherwise undercut the
        // tread-by-tread route the executor can actually fly, and the
        // plan would dock hops through the stacked plates.
        cost: cand.extraSurface ? Math.hypot(segLen, Math.abs(cand.y - node.y)) + 0.01 : segLen,
      });
    }
  }
  return out;
}

// Floating start stance: a submerged float-capable mob plans from the
// true ride level of the column it floats in (drift level under a lid),
// from any depth — buoyancy owns the rise, so no dry support is read.
export function floatStartStance(mob, canFloatOverride = null) {
  if (canFloatOverride === false || (canFloatOverride !== true && !mobCanFloat(mob))) return null;
  if (liquidSurface(mob.pos.x, mob.pos.y, mob.pos.z, mob.hw, mob.h) == null) return null;
  const x = Math.floor(mob.pos.x), z = Math.floor(mob.pos.z);
  const surface = liquidSurfaceTopAt(mob.pos.x, mob.pos.z, mob.hw, mob.pos.y)
    ?? liquidTouchSurface(mob);
  if (surface == null) return null;
  const ride = liquidRideLevelFor(mob, x + 0.5, z + 0.5, surface);
  if (!ride) return null;
  return { x, y: ride.y, z, wet: true, surface: ride.surface, lidded: rideLidded(mob, ride) };
}

// Dry support under a point, for start-cell reads that must not depend
// on the planner (mirrors the datum ground read the commits use).
export { groundBelow };
