// Navigation debug overlay: the single rule behind every green nav path
// (cheat C-key target debug + soak dispatch debug).
//
// Rule (face vs volume vs surface): 3D strategies (moves3D true: future
// swim/fly) draw everything as full green cubes. Otherwise the regime
// decides: a DRY cell draws the face (thin floor slab on the feet-cell
// floor, i.e. on top of the supporting block) and one green cube marks
// each dry level change on the LOWER of the two cells — the landing cell
// of a step down, the takeoff cell of a step/jump up (the upper landing
// then reads slab like any stood-on tread) — except a dry landing out of
// water at the exited surface level (the shore hop): it reads flat
// (slab), while a fall out of the water below the surface reads like any
// other drop. A level change taller than one block draws its full
// height instead: a stretched volume ('vol', one scaled instance) on
// the cell where the vertical move executes — the takeoff cell going
// up, the landing cell going down, the exited surface for a fall out of
// water.
// a WET cell (any float leg: cruise, shore or air exit, water landing)
// draws a half-height 1x0.5x1 green box centred on its liquid surface —
// half above, half below — the same read as a shore drop; when the leg
// enters or transfers between surfaces more than a block apart (a
// liquid-column rise), it draws instead as a single 'vol' in the target
// column, between the entry level and the surface — the column only,
// no surface box capping it. Submerged movement always draws
// volumetric: a tall span is 'vol' even on a lid drift (`lidded` wet
// cell under a ceiling — the climbed pillar, never collapsed to the
// ceiling cube), and a short lid-drift leg draws as a full 'cube'
// filling its traversed cell — never the half-immersed box straddling
// the lid above it. Only a natural surface ride reads 'surf'. Float
// never draws at its (submerged) feet level except by that lidded
// cube alignment.
// A legacy wet cell with no surface falls back to its feet level. The
// first cell of a tail has no predecessor: a wet start deep in a column
// reads its rise from the mob's real feet level when the caller passes
// it (`startY`), so the initial climb draws too.
//
// Consumption: only the remaining path draws (remainingNavCells) — so
// green cells disappear as the mob walks them. Pre-planned legs with no nav
// yet (soak queue legs) draw whole, with the same rule.
//
// Three-free core (classify + slice + iterate + pose numbers) stays
// headless-testable; both overlays apply the poses to their own
// InstancedMesh, so the geometry exists exactly once here.
export const NAV_PATH_SLAB = 0.06;
export const NAV_SHEET_LIFT = 0.002;
// Half-height surface box for wet cells: 1x0.5x1 centred on the liquid
// surface, like the shore-drop read.
export const NAV_SURF_H = 0.5;
// Level equality tolerance: plan cells are integer feet levels on dry
// ground but fractional float feet in water — exact !== would turn float
// dust into cubes.
export const NAV_LEVEL_EPS = 1e-3;

// Overlay sizing shared by both debugs (growable, like the target debug
// always was — the soak overlay upgrades from its old fixed 4096 cap).
export const NAV_OVERLAY_MIN = 8192;
export const NAV_OVERLAY_MAX = 262144;

// Pose numbers for one overlay instance (single geometry math: the slab
// floats a hair above the cell floor so no face is coplanar with the
// terrain; the cube fills the 1.002-block cell like the selection box;
// the surface box straddles the liquid surface exactly, no lift, so it
// reads half above and half below). Returns {cube, sx,sy,sz, px,py,pz} —
// callers apply it to their Matrix4 (makeTranslation for cubes,
// makeScale+setPosition for slabs and surface boxes), so this module
// stays three-free while the numbers exist exactly once.
export function navCellPose(c, kind, span = null) {
  if (kind === "vol" && span) {
    return {
      cube: false, sx: 1, sy: span.hi - span.lo, sz: 1,
      px: c.x + 0.5, py: (span.lo + span.hi) / 2, pz: c.z + 0.5,
    };
  }
  // The cube fills the cell the stance sits in: integer dry levels
  // read c.y exactly; fractional float rides align to their feet
  // cell instead of floating at the fractional y. A lid drift is the
  // exception: its ride sits a body-height below the ceiling (feet
  // cell at the segment bottom), while the body traverses the cell
  // directly under the lid — the segment surface minus one.
  if (kind === "cube") {
    const py = c.lidded === true && c.surface != null
      ? c.surface - 0.5
      : Math.floor(c.y) + 0.5;
    return { cube: true, px: c.x + 0.5, py, pz: c.z + 0.5 };
  }
  if (kind === "surf") {
    const s = c.surface ?? c.y;
    return {
      cube: false, sx: 1, sy: NAV_SURF_H, sz: 1,
      px: c.x + 0.5, py: s, pz: c.z + 0.5,
    };
  }
  return {
    cube: false, sx: 1, sy: NAV_PATH_SLAB, sz: 1,
    px: c.x + 0.5, py: c.y + NAV_SHEET_LIFT + NAV_PATH_SLAB / 2, pz: c.z + 0.5,
  };
}

export function nextNavCap(cap, need) {
  if (need <= cap) return cap;
  let next = cap || NAV_OVERLAY_MIN;
  while (next < need) next *= 2;
  return Math.min(next, NAV_OVERLAY_MAX);
}

// The feet level at which a wet cell is entered from its predecessor:
// the predecessor's own stance reference (its surface when wet, its
// level when dry), or the caller's start level for a tail head with no
// predecessor. The one entry read behind both the debug span below and
// the planned-line expansion in nav.js (routeOf) — a wet transition
// enters the target column at this level, then rises to its ride.
export function navEntryRefY(prev, cur, startRef = null) {
  if (!prev) return startRef;
  if (prev.wet !== true) return prev.y;
  // A lidded predecessor is entered at its drift ride, not its surface,
  // when the leg changes segment: the body rides a body-height below
  // the lid segment surface, and the rise into the next column starts
  // there (span + expansion read the real climb, e.g. a +1 surface past
  // a lid end is still a tall rise from the drift). Within the same
  // segment the entry stays at the surface (a flat drift spans nothing
  // and reads its traversed cube).
  if (prev.lidded === true && cur?.surface !== prev.surface) return prev.y;
  return prev.surface ?? prev.y;
}

// The vertical span a cell draws as a volume, or null. One rule for
// every regime, measured between the two stance references of the leg
// (dry `y`, wet `surface`): a wet cell spans from its entry reference
// (navEntryRefY) to its own surface; a dry cell spans a takeoff up to
// the next cell, a landing down from the predecessor, or a fall out of
// water down from the exited surface. A shore hop landing at the
// surface spans nothing (flat), exactly like a hold.
export function navCellSpan(prev, cur, next = null, startRef = null, goalCapY = null) {
  if (cur?.wet === true) {
    const surface = cur.surface ?? cur.y;
    if (surface == null) return null;
    // A deep wet terminal stops at the targeted cell's top, not at the
    // surface above it (callers pass the cap for the last cell only).
    const top = goalCapY != null && goalCapY < surface ? goalCapY : surface;
    const ref = navEntryRefY(prev, cur, startRef);
    if (ref == null || Math.abs(top - ref) <= NAV_LEVEL_EPS) return null;
    return { lo: Math.min(ref, top), hi: Math.max(ref, top) };
  }
  if (next && next.wet !== true && (next.y ?? cur.y) > cur.y + NAV_LEVEL_EPS) {
    return { lo: cur.y, hi: next.y };
  }
  if (prev == null) return null;
  // Landing down from the predecessor: dry refs span only a drop
  // (a rise is the takeoff rule above); a wet ref spans from the
  // exited surface (a shore hop landing at/above it spans nothing);
  // a legacy wet ref with no surface falls back to its feet level,
  // where any change spans.
  if (prev.wet === true && prev.surface != null) {
    if (cur.y >= prev.surface - NAV_LEVEL_EPS) return null;
    return { lo: cur.y, hi: prev.surface };
  }
  if (prev.wet !== true) {
    return prev.y > cur.y + NAV_LEVEL_EPS ? { lo: cur.y, hi: prev.y } : null;
  }
  const refY = prev.y ?? cur.y;
  if (Math.abs(cur.y - refY) <= NAV_LEVEL_EPS) return null;
  return { lo: Math.min(cur.y, refY), hi: Math.max(cur.y, refY) };
}

// One cell's kind: 'cube' for any 3D strategy, for the takeoff cell of a
// dry step up (next dry cell higher) and for the landing cell of a dry
// step down (prev dry cell higher) — the cube sits on the lower cell of
// the level change, so an upper landing reads 'slab' like any hold;
// 'vol' for the same legs taller than one block (the full jump/drop
// height, stretched on that same lower cell) and for liquid-column
// rises/drops between surfaces farther than a block apart;
// 'surf' for every other wet cell (a tall wet rise reads 'vol' alone —
// the column, with no surface box capping it; a lidded wet cell reads
// 'cube' — its full traversed cell under the ceiling);
// 'slab' otherwise, including a dry landing
// out of water at the exited surface level (the shore hop reads flat —
// only a fall below the surface reads as a drop). Wet precedence is
// span first (tall = 'vol', lidded or not), then lidded 'cube', then
// the surface-ride 'surf'.
// prev null (first cell) reads slab unless it is wet (surf) or itself
// takes off upward (cube/vol, by the next-cell rule).
export function navCellKind(prev, cur, moves3D, next = null, startRef = null, span = undefined) {
  if (moves3D) return "cube";
  // `span` may ride in precomputed (eachNavKind computes it once per
  // cell); callers that only need the kind let it derive here.
  const s = span === undefined ? navCellSpan(prev, cur, next, startRef) : span;
  if (cur?.wet === true) {
    // One wet rule: submerged movement draws volumetric, surface
    // movement half-immersed. A tall span is the column volume even
    // under a lid (the climbed pillar); a short/none span on a lid
    // drift is the full traversed cell under the ceiling ('cube'),
    // never the half-immersed box straddling the lid above it; only
    // a natural surface ride reads 'surf'.
    if (s && s.hi - s.lo > 1 + NAV_LEVEL_EPS) return "vol";
    if (cur.lidded === true) return "cube";
    return "surf";
  }
  if (!s) return "slab";
  return s.hi - s.lo > 1 + NAV_LEVEL_EPS ? "vol" : "cube";
}

// The unconsumed tail of a latched plan: cells behind the mob are gone.
// Pure slice — callers draw exactly this. `nav.index` is a point index
// on the planned line (nav.js); the point's `cell` tag is the path
// index it sits in — a wet entry expands to two points in one cell, so
// the tag, not the raw index, slices the cells. A nav without points
// (hand-built stubs) reads the index as the cell directly.
export function remainingNavCells(mob) {
  const path = mob?.nav?.path;
  if (!path || !path.length) return [];
  const raw = Math.max(0, mob.nav.index ?? 0);
  const tagged = mob.nav.points?.[raw]?.cell;
  const i = Math.max(0, Math.min(tagged ?? raw, path.length));
  return path.slice(i);
}

// Iterate cells with their kind (single loop behind both overlays).
// visit(kind, cell, span) — kind is 'slab', 'cube', 'surf' or 'vol'
// (span {lo, hi} rides along for 'vol'; null otherwise). Each cell reads
// its predecessor (step-down landing, shore hop) and its successor (the
// step-up takeoff cube sits on this cell, so the lookahead rides along).
// A wet cell whose leg rises/drops more than a block between surfaces
// visits once as 'vol' — the column span alone. opts.startY (the mob's
// real feet level) only seeds the span of a wet first cell — a tail
// head with no predecessor. opts.goalCapY (the top of the targeted
// cell, last cell only) caps a wet terminal's span there instead of at
// its surface — and reads 'vol' even when that span is a block or
// less, so no surface box caps the aimed column.
export function eachNavKind(cells, moves3D, visit, opts = {}) {
  let prev = null;
  for (let i = 0; i < cells.length; i++) {
    const c = cells[i];
    const next = cells[i + 1] ?? null;
    const startRef = i === 0 ? (opts.startY ?? null) : null;
    const capY = i === cells.length - 1 ? (opts.goalCapY ?? null) : null;
    const span = navCellSpan(prev, c, next, startRef, capY);
    let kind = navCellKind(prev, c, moves3D, next, startRef, span);
    if (capY != null && c?.wet === true && span && span.hi - span.lo > NAV_LEVEL_EPS) kind = "vol";
    visit(kind, c, span);
    prev = c;
  }
}

// Instance count for a set of cells (one visit per cell). Both
// overlays size their instanced mesh through this one count.
export function countNavVisits(cells, moves3D, opts = {}) {
  let need = 0;
  eachNavKind(cells, moves3D, () => { need++; }, opts);
  return need;
}
