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
// other drop (cube);
// a WET cell (any float leg: cruise, shore or
// air exit, water landing) draws a half-height 1x0.5x1 green box centred
// on its liquid surface — half above, half below — the same read as a
// shore drop. Float never draws at its (submerged) feet level.
// A legacy wet cell with no surface falls back to its feet level.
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
export function navCellPose(c, kind) {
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

// One cell's kind: 'cube' for any 3D strategy, for the takeoff cell of a
// dry step up (next dry cell higher) and for the landing cell of a dry
// step down (prev dry cell higher) — the cube sits on the lower cell of
// the level change, so an upper landing reads 'slab' like any hold;
// 'surf' for every wet cell; 'slab' otherwise, including a dry landing
// out of water at the exited surface level (the shore hop reads flat —
// only a fall below the surface reads as a drop).
// prev null (first cell) reads slab unless it is wet (surf) or itself
// takes off upward (cube, by the next-cell rule).
export function navCellKind(prev, cur, moves3D, next = null) {
  if (moves3D) return "cube";
  if (cur?.wet === true) return "surf";
  if (next && next.wet !== true && (next.y ?? cur.y) > cur.y + NAV_LEVEL_EPS) {
    return "cube";
  }
  if (prev == null) return "slab";
  if (prev.wet === true && prev.surface != null && cur.y >= prev.surface - NAV_LEVEL_EPS) {
    return "slab";
  }
  if (prev.wet !== true) {
    return prev.y > cur.y + NAV_LEVEL_EPS ? "cube" : "slab";
  }
  const refY = prev.y ?? cur.y;
  return Math.abs(cur.y - refY) > NAV_LEVEL_EPS ? "cube" : "slab";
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
// visit(kind, cell) — kind is 'slab', 'cube' or 'surf'. Each cell reads
// its predecessor (step-down landing, shore hop) and its successor (the
// step-up takeoff cube sits on this cell, so the lookahead rides along).
export function eachNavKind(cells, moves3D, visit) {
  let prev = null;
  for (let i = 0; i < cells.length; i++) {
    const c = cells[i];
    visit(navCellKind(prev, c, moves3D, cells[i + 1] ?? null), c);
    prev = c;
  }
}
