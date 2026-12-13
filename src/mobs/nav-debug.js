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
// liquid-column rise), the whole rise additionally draws as a 'vol' in
// the target column, between the entry level and the surface, under
// the surface box. Float never draws at its (submerged) feet level.
// A legacy wet cell with no surface falls back to its feet level. The
// first cell of a tail has no predecessor: a wet start deep in a column
// reads its rise from the mob's real feet level when the caller passes
// it (`startY`), so the initial climb draws too.
//
// Consumption: only the remaining path draws — path.slice(nav.index) — so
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
  if (kind === "cube") return { cube: true, px: c.x + 0.5, py: c.y + 0.5, pz: c.z + 0.5 };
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

// The vertical span a cell draws as a volume, or null. One rule for
// every regime, measured between the two stance references of the leg
// (dry `y`, wet `surface`): a wet cell spans from its entry reference
// (the predecessor's level/surface, or the caller's start level for a
// tail head) to its own surface; a dry cell spans a takeoff up to the
// next cell, a landing down from the predecessor, or a fall out of
// water down from the exited surface. A shore hop landing at the
// surface spans nothing (flat), exactly like a hold.
export function navCellSpan(prev, cur, next = null, startRef = null) {
  if (cur?.wet === true) {
    const top = cur.surface ?? cur.y;
    if (top == null) return null;
    let ref = null;
    if (prev) ref = prev.wet === true ? (prev.surface ?? prev.y) : prev.y;
    else if (startRef != null) ref = startRef;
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
// 'surf' for every wet cell, plus a 'vol' visit under it for a tall
// rise/drop (eachNavKind emits both, so the surface box always draws);
// 'slab' otherwise, including a dry landing
// out of water at the exited surface level (the shore hop reads flat —
// only a fall below the surface reads as a drop).
// prev null (first cell) reads slab unless it is wet (surf) or itself
// takes off upward (cube/vol, by the next-cell rule).
export function navCellKind(prev, cur, moves3D, next = null, startRef = null, span = undefined) {
  if (moves3D) return "cube";
  // `span` may ride in precomputed (eachNavKind computes it once per
  // cell); callers that only need the kind let it derive here.
  const s = span === undefined ? navCellSpan(prev, cur, next, startRef) : span;
  if (cur?.wet === true) {
    return s && s.hi - s.lo > 1 + NAV_LEVEL_EPS ? "vol" : "surf";
  }
  if (!s) return "slab";
  return s.hi - s.lo > 1 + NAV_LEVEL_EPS ? "vol" : "cube";
}

// The unconsumed tail of a latched plan: cells behind the mob are gone.
// Pure slice — callers draw exactly this.
export function remainingNavCells(mob) {
  const path = mob?.nav?.path;
  if (!path || !path.length) return [];
  const i = Math.max(0, Math.min(mob.nav.index ?? 0, path.length));
  return path.slice(i);
}

// Iterate cells with their kind (single loop behind both overlays).
// visit(kind, cell, span) — kind is 'slab', 'cube', 'surf' or 'vol'
// (span {lo, hi} rides along for 'vol'; null otherwise). Each cell reads
// its predecessor (step-down landing, shore hop) and its successor (the
// step-up takeoff cube sits on this cell, so the lookahead rides along).
// A wet cell whose leg rises/drops more than a block between surfaces
// visits twice: 'vol' for the column span, then 'surf' for the surface
// box on top. opts.startY (the mob's real feet level) only seeds the
// span of a wet first cell — a tail head with no predecessor.
export function eachNavKind(cells, moves3D, visit, opts = {}) {
  let prev = null;
  for (let i = 0; i < cells.length; i++) {
    const c = cells[i];
    const next = cells[i + 1] ?? null;
    const startRef = i === 0 ? (opts.startY ?? null) : null;
    const span = navCellSpan(prev, c, next, startRef);
    const kind = navCellKind(prev, c, moves3D, next, startRef, span);
    visit(kind, c, span);
    if (kind === "vol" && c?.wet === true) visit("surf", c, null);
    prev = c;
  }
}

// Instance count for a set of cells (every visit, not every cell: a
// tall wet rise draws its column volume plus its surface box). Both
// overlays size their instanced mesh through this one count.
export function countNavVisits(cells, moves3D, opts = {}) {
  let need = 0;
  eachNavKind(cells, moves3D, () => { need++; }, opts);
  return need;
}
