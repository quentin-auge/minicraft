// Target debug (?cheat=1): the C-key flow — aim at a block, hold C to
// grow the selection into the box between that block and the cell under
// the cursor, release to arm the target, then aim at a mob and press C to
// send it there.
//
// The overlay shows the selection — a block, an area on the ground or
// on a wall, a volume — as a single translucent green box in its own
// extent, outlined by its 12 subtle edges, and the planned path in the
// same green — floor slabs where a dry mob holds its level, green cubes on
// dry level changes (up or down) and for 3D movers, half-height boxes
// centred on the liquid surface for wet legs (see nav-debug.js: one rule
// for every nav overlay). Only the unconsumed tail draws: cells behind
// the mob disappear as it walks. The targeted mob is painted green too. A
// target with no path is refused at once; an arrival clears the overlay;
// a C press while a mob walks cancels everything.
//
// The box is drawn from its bounds, so a selection has no size limit: any
// volume is the same single box, however big it is.
//
// Debug only: the whole module is inert without the C key, and the C key
// itself is gated on ?cheat=1 in main.js.
import * as THREE from "three";
import { pickBlock, eyeInLiquid } from "../player/edit.js";
import { effectiveLiquidAnchor, resolveLiquidAim } from "../core/blocks.js";
import { pickMob } from "./pick.js";
import { setGreenPaint } from "./paint.js";
import { allMobs } from "./registry.js";
import { assignNav, clearNav, wetTerminalCapY } from "./nav.js";
import { dim } from "../core/store.js";
import { toast } from "../world/portals.js";
import {
  PHASE, createDebugState, startSelection, updateSelection, closeSelection,
  selectionBounds, selectionPose, cancelDebugState, cellChecksum, TINT,
} from "./targets-debug-state.js";
import {
  NAV_OVERLAY_MIN, NAV_OVERLAY_MAX, nextNavCap,
  eachNavKind, navCellPose, remainingNavCells, countNavVisits,
} from "./nav-debug.js";

// The overlay: the green cells (the path) and the box (the selection,
// outlined by its edges). The cell mesh grows with the path; the box
// and its edges are single meshes whatever the selection's size.
// Slab/cube geometry and the slab-vs-level-change rule live in nav-debug.js
// (shared with the soak overlay); only the selection box keeps local lifts.
const OVERLAY_MIN = NAV_OVERLAY_MIN;
const OVERLAY_MAX = NAV_OVERLAY_MAX;
// The selection box floats a hair off the surfaces it sits on: no face is
// exactly coplanar with the terrain, so none of them fights it.
const SHEET_LIFT = 0.002;
// The edges float a hair outside the box's own faces: polygon offset
// does not apply to lines, so this geometric pad is what keeps an edge
// that runs along a terrain face from fighting it.
const EDGE_PAD = 0.004;

let overlay = null;
let capacity = OVERLAY_MIN;
let selBox = null;
let edges = null;
let greenMat = null;
let edgeMat = null;
let tintMat = null;
let boxGeo = null;
let sceneRef = null;
let state = createDebugState();
let signature = "";

function aim(camera) {
  const dir = new THREE.Vector3();
  camera.getWorldDirection(dir);
  return { eye: camera.position, dir };
}

// The aimed block through the shared liquid-aim rule: a surface anchor
// stops at the first liquid cell the aim intersects; a bed anchor
// traverses to the support — exactly the placing aim, never a fork.
function blockHit(camera, anchor) {
  const { eye, dir } = aim(camera);
  return resolveLiquidAim(pickBlock(eye, dir, anchor !== "surface"), anchor);
}

// The aimed mob (walls occlude it: the block distance bounds the pick).
function mobHit(camera) {
  const { eye, dir } = aim(camera);
  const hit = pickBlock(eye, dir, true);
  const mobs = allMobs().filter((m) => m.dim === dim);
  const picked = pickMob(mobs, eye, dir, { blockT: hit ? hit.t : Infinity });
  return picked ? picked.mob : null;
}

export function initTargetDebug(scene) {
  if (overlay) return;
  sceneRef = scene;
  // The debug green, one opacity everywhere: the selection box and the
  // path trail share it. The depth offset is the project's coplanar-decal
  // idiom (portals.js): the sheets always win over the terrain faces they
  // sit on, so nothing flickers.
  greenMat = new THREE.MeshBasicMaterial({
    color: TINT.green, transparent: true, opacity: TINT.overlayOpacity,
    depthWrite: false, side: THREE.DoubleSide,
    polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2,
  });
  // The selection's edges: the 12 lines of the box, and only them — no
  // cell borders anywhere. Thin (1 px, the WebGL fixed width) and dim,
  // so the box keeps its relief without shouting.
  edgeMat = new THREE.LineBasicMaterial({
    color: TINT.edgeColor, transparent: true, opacity: TINT.edgeOpacity, depthWrite: false,
  });
  // The targeted mob: fully opaque green (it reads as the one that owns
  // the path).
  tintMat = new THREE.MeshStandardMaterial({
    color: TINT.green, roughness: 0.9, transparent: TINT.mobOpacity < 1, opacity: TINT.mobOpacity,
  });
  boxGeo = new THREE.BoxGeometry(1.002, 1.002, 1.002);
  overlay = makeOverlay(OVERLAY_MIN);
  scene.add(overlay);
  // The selection box: one unit cube scaled to the selection, whatever
  // its shape — with its edges, which follow it a hair outside.
  selBox = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), greenMat);
  selBox.visible = false;
  selBox.frustumCulled = false;
  selBox.renderOrder = 997;
  scene.add(selBox);
  edges = new THREE.LineSegments(new THREE.EdgesGeometry(new THREE.BoxGeometry(1, 1, 1)), edgeMat);
  edges.visible = false;
  edges.frustumCulled = false;
  edges.renderOrder = 999;
  scene.add(edges);
}

function makeOverlay(n) {
  const m = new THREE.InstancedMesh(boxGeo, greenMat, n);
  m.count = 0;
  m.visible = false;
  m.frustumCulled = false;
  m.renderOrder = 998;
  return m;
}

// The mesh grows with the path: a longer plan needs more instances.
function ensureCapacity(n) {
  const next = nextNavCap(capacity, n);
  if (next === capacity) return;
  const old = overlay;
  overlay = makeOverlay(next);
  capacity = next;
  // The replacement has to join the scene, or the overlay disappears.
  if (sceneRef) sceneRef.add(overlay);
  if (old && sceneRef) sceneRef.remove(old);
  if (old) old.dispose();
  signature = "";
}

// Green tint on the targeted mob's body (the farm quadrupeds carry it as
// per-instance tint via their `setPaintTint` hook). The paint owner applies it — and gates
// it on `?color=1`, like every other debug colour — so the tint can
// never outlive the target.
function tintMob(mob, on) {
  if (!mob) return;
  setGreenPaint(mob, on ? tintMat : null);
}

// What the overlay shows: the selection box (its bounds) and the planned
// path.
function overlayContent() {
  const box = state.phase === PHASE.IDLE ? null : selectionBounds(state);
  const path = state.phase === PHASE.ACTIVE && state.path ? state.path : [];
  return { box, path };
}

// The selection: one box posed by the pure render rule
// (selectionPose in targets-debug-state.js: volumetric, or
// half-immersed on a liquid top face), a hair bigger than its cells — so no
// face is exactly coplanar with the terrain, and none of them fights
// it. The edges ride the same box a second hair outside it.
function drawBox() {
  const p = selectionPose(state);
  if (!p) return;
  selBox.scale.set(p.sx + SHEET_LIFT * 2, p.sy + SHEET_LIFT * 2, p.sz + SHEET_LIFT * 2);
  selBox.position.set(p.px, p.py, p.pz);
  selBox.visible = true;
  edges.scale.set(p.sx + EDGE_PAD * 2, p.sy + EDGE_PAD * 2, p.sz + EDGE_PAD * 2);
  edges.position.set(p.px, p.py, p.pz);
  edges.visible = true;
}

function refreshOverlay() {
  if (!overlay) return;
  const { box, path } = overlayContent();
  // A deep wet terminal stops its green at the targeted cell's top,
  // not at the surface above it (nav.js wetTerminalCapY).
  const termCell = path[path.length - 1] ?? null;
  const goalCapY = state.mob?.nav && termCell ? wetTerminalCapY(state.mob.nav.target, termCell) : null;
  const drawOpts = { startY: state.mob?.pos.y ?? null, goalCapY };
  // Instance need counts visits (one per cell: a tall wet rise draws
  // its column volume alone).
  const need = countNavVisits(path, !state.pathFlat, drawOpts);
  ensureCapacity(need);
  // The mob's feet level joins the signature: a deep-submerged start
  // draws its remaining rise, which shrinks as the mob climbs in place
  // (same cells, same checksum — only the level moves).
  const sig = `${state.phase}|${path.length}|${state.pathFlat ? "flat" : "cube"}`
    + `|${box ? `${box.lo.x},${box.lo.y},${box.lo.z},${box.hi.x},${box.hi.y},${box.hi.z}` : "none"}`
    + `|${state.aimHalf}|cap=${goalCapY}`
    + `|${cellChecksum(path)}|${state.mob ? Math.floor(state.mob.pos.y) : ""}`;
  if (sig === signature) return;
  signature = sig;
  const m = new THREE.Matrix4();
  let n = 0;
  // The path: one rule behind every nav overlay (see nav-debug.js) —
  // floor slabs while the level holds, one green cube per dry level
  // change on its lower cell (takeoff going up, landing going down), wet
  // legs as surface boxes, and cubes everywhere for 3D movers. Only the
  // unconsumed tail draws (see tickTargetDebug: state.path is sliced).
  eachNavKind(path, !state.pathFlat, (kind, c, span) => {
    if (n >= capacity) return;
    const p = navCellPose(c, kind, span);
    if (p.cube) m.makeTranslation(p.px, p.py, p.pz);
    else { m.makeScale(p.sx, p.sy, p.sz); m.setPosition(p.px, p.py, p.pz); }
    overlay.setMatrixAt(n++, m);
  }, drawOpts);
  overlay.count = n;
  overlay.instanceMatrix.needsUpdate = true;
  overlay.visible = n > 0;
  // The selection: one posed box, whatever its shape.
  if (box) drawBox();
  else {
    selBox.visible = false;
    edges.visible = false;
  }
}

function cancelAll() {
  if (state.mob) {
    clearNav(state.mob);
    tintMob(state.mob, false);
  }
  cancelDebugState(state);
  refreshOverlay();
}

// C press: cancel while a mob walks, pick a mob while a target is armed,
// otherwise start a selection on the aimed block. The hotbar selection
// fixes the liquid anchor for the whole gesture (see startSelection).
export function targetDebugKeyDown(camera, selectedId) {
  if (state.phase === PHASE.ACTIVE) {
    cancelAll();
    return;
  }
  if (state.phase === PHASE.ARMED) {
    const mob = mobHit(camera);
    if (mob) {
      const plan = assignNav(mob, state.target);
      if (!plan) {
        toast("No path");
        cancelAll();
        return;
      }
      state.phase = PHASE.ACTIVE;
      state.mob = mob;
      state.path = plan.cells;
      state.pathFlat = !plan.moves3D;
      tintMob(mob, true);
      refreshOverlay();
      toast("Target set");
      return;
    }
  }
  const anchor = effectiveLiquidAnchor(selectedId, eyeInLiquid(camera.position));
  const hit = blockHit(camera, anchor);
  if (!hit) return;
  startSelection(state, hit, anchor);
  refreshOverlay();
}

// C release: the selection becomes the target.
export function targetDebugKeyUp() {
  if (state.phase !== PHASE.SELECTING) return;
  if (!closeSelection(state)) {
    cancelAll();
    return;
  }
  refreshOverlay();
}

// Per-frame: the selection follows the aim while C is held, and an
// active target ends when its plan does.
export function tickTargetDebug(camera) {
  if (state.phase === PHASE.SELECTING) {
    const hit = blockHit(camera, state.anchor);
    if (hit) {
      updateSelection(state, hit);
      refreshOverlay();
    }
    return;
  }
  if (state.phase !== PHASE.ACTIVE) return;
  const mob = state.mob;
  if (!mob || mob.alive === false || !mob.nav) {
    // Arrived, gave up, or the mob died: the overlay and the tint go.
    tintMob(mob, false);
    state.mob = null;
    state.path = null;
    state.pathFlat = true;
    state.phase = PHASE.IDLE;
    state.target = null;
    refreshOverlay();
    return;
  }
  state.path = remainingNavCells(mob);
  state.pathFlat = !mob.nav.moves3D;
  refreshOverlay();
}

// World reset or dimension travel: drop the target and the overlay.
export function resetTargetDebug() {
  cancelAll();
  if (overlay) {
    overlay.count = 0;
    overlay.visible = false;
  }
  signature = "";
}
