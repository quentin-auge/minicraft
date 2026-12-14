// Soaked-dirt debug (?color=1): the mobs owning soaked blocks read green
// and their planned paths read green — the same idiom as the cheat target
// debug, but owned by the soak dispatch instead of the C-key flow (which
// stays gated on ?cheat=1 and keeps its own overlay).
//
// The path drawing (slab vs cube vs surface box, consumption at the
// passage) lives in nav-debug.js, shared with the target debug: dry flat
// legs read as floor slabs, dry level changes as green cubes, wet legs as
// half-height boxes centred on the liquid surface, and only the
// unconsumed tail of the live leg draws.
//
// The tint goes through the paint owner (paint.js), so it needs ?color=1
// like every debug colour and can never outlive the dispatch: released
// mobs are untinted on the next tick.
import * as THREE from "three";
import { paintEnabled, setGreenPaint } from "./paint.js";
import { allMobs } from "./registry.js";
import { soakOwners } from "./soak.js";
import { wetTerminalCapY } from "./nav.js";
import {
  NAV_OVERLAY_MIN, NAV_OVERLAY_MAX, nextNavCap,
  eachNavKind, navCellPose, remainingNavCells, countNavVisits,
} from "./nav-debug.js";

let overlay = null;
let capacity = NAV_OVERLAY_MIN;
let sceneRef = null;
let soakMat = null;
let greenMat = null;
let boxGeo = null;
const tinted = new Set();

function makeOverlay(n) {
  const m = new THREE.InstancedMesh(boxGeo, greenMat, n);
  m.count = 0;
  m.visible = false;
  m.frustumCulled = false;
  m.renderOrder = 996;
  return m;
}

export function initSoakDebug(scene) {
  if (overlay) return;
  sceneRef = scene;
  soakMat = new THREE.MeshStandardMaterial({
    color: 0x33dd55, roughness: 0.9, transparent: false, opacity: 1,
  });
  greenMat = new THREE.MeshBasicMaterial({
    color: 0x33dd55, transparent: true, opacity: 0.45,
    depthWrite: false, side: THREE.DoubleSide,
    polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2,
  });
  boxGeo = new THREE.BoxGeometry(1.002, 1.002, 1.002);
  overlay = makeOverlay(NAV_OVERLAY_MIN);
  capacity = NAV_OVERLAY_MIN;
  sceneRef.add(overlay);
}

// The mesh grows with the queued paths: longer chains need more instances.
function ensureCapacity(n) {
  const next = nextNavCap(capacity, n);
  if (next === capacity || next > NAV_OVERLAY_MAX) return;
  const old = overlay;
  overlay = makeOverlay(next);
  capacity = next;
  if (sceneRef) sceneRef.add(overlay);
  if (old && sceneRef) sceneRef.remove(old);
  if (old) old.dispose();
}

function untintAll() {
  for (const mob of tinted) setGreenPaint(mob, null);
  tinted.clear();
}

// Per-frame: green the owners, draw their paths, untint the released.
// Inert without ?color=1 (the gate lives in paint.js; the overlay hides).
export function tickSoakDebug() {
  if (!overlay) return;
  if (!paintEnabled()) {
    overlay.count = 0;
    overlay.visible = false;
    return;
  }
  const owners = soakOwners(allMobs());
  const live = new Set(owners);
  for (const mob of [...tinted]) {
    if (!live.has(mob)) {
      setGreenPaint(mob, null);
      tinted.delete(mob);
    }
  }
  for (const mob of owners) {
    if (!tinted.has(mob)) {
      setGreenPaint(mob, soakMat);
      tinted.add(mob);
    }
  }
  // Whole chain in advance: the live leg first (unconsumed tail only —
  // cells behind the mob are gone), then every pre-planned leg of the
  // owner's queue drawn whole (legs without a path yet draw nothing —
  // execution still plans them fresh on arrival). Same slab/cube rule as
  // the target debug (see nav-debug.js), including for future legs.
  const chains = [];
  for (const mob of owners) {
    const liveCells = remainingNavCells(mob);
    if (liveCells.length) chains.push({
      cells: liveCells, flat: !mob.nav?.moves3D, startY: mob.pos.y,
      goalCapY: mob.nav ? wetTerminalCapY(mob.nav.target, liveCells[liveCells.length - 1]) : null,
    });
    for (const leg of mob._soakLegs ?? []) {
      if (!leg.path) continue;
      chains.push({ cells: leg.path, flat: !(leg.moves3D ?? mob.nav?.moves3D) });
    }
  }
  let need = 0;
  for (const ch of chains) {
    need += countNavVisits(ch.cells, !ch.flat, { startY: ch.startY ?? null, goalCapY: ch.goalCapY ?? null });
  }
  ensureCapacity(need);
  const m = new THREE.Matrix4();
  let n = 0;
  for (const ch of chains) {
    const moves3D = !ch.flat;
    eachNavKind(ch.cells, moves3D, (kind, c, span) => {
      if (n >= capacity) return;
      const p = navCellPose(c, kind, span);
      if (p.cube) m.makeTranslation(p.px, p.py, p.pz);
      else { m.makeScale(p.sx, p.sy, p.sz); m.setPosition(p.px, p.py, p.pz); }
      overlay.setMatrixAt(n++, m);
    }, { startY: ch.startY ?? null, goalCapY: ch.goalCapY ?? null });
    if (n >= capacity) break;
  }
  overlay.count = n;
  overlay.instanceMatrix.needsUpdate = true;
  overlay.visible = n > 0;
}

export function resetSoakDebug() {
  untintAll();
  if (overlay) {
    overlay.count = 0;
    overlay.visible = false;
  }
}
