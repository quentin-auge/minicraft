// Displacement-mode tint (?color=1 only): purple entry approach, orange
// while a live 2-wide passage holds (over any ride — the thread owns the
// inside), red true 1-wide lanes, yellow while a staircase is walked
// (the step phase), blue touch rides, natural coats otherwise. Debug
// paint only — steering never reads it; headless rigs assert the mover
// flags (`tunnelPass`/`wallFollow`/`oneWide`/`inPassage`/`stepping`),
// never the paint.
//
// The paint itself belongs to `paint.js` (the one owner of a mob's
// materials): this module only says WHICH colour the mob's mode asks for,
// and the owner applies it — or ignores it, since the gate is `?color=1`.
//
// DELETION RECIPE (no other file holds tint state): delete this file and
// `paint.js`, drop the `applyDisplacementColor` import + its calls in
// `farm.js`, revert the `paint()` wrapper there to plain `part()` calls
// and the `userData` paint fields to `{ kind, legs, tailGroup }`.
import * as THREE from "three";
import { setModePaint, paintEnabled } from "./paint.js";
import { mobMode } from "./modes.js";

// Single shared opaque mats: paint.js swaps them onto coat meshes, or
// forwards their hex to a mob's setPaintTint hook (instanced/mesh
// kinds bake or apply it as the exact coat color).
const wallBlueMat = new THREE.MeshStandardMaterial({ color: 0x2255ff, roughness: 0.9 });
const laneRedMat = new THREE.MeshStandardMaterial({ color: 0xff3333, roughness: 0.9 });
const tunnelPurpleMat = new THREE.MeshStandardMaterial({ color: 0x9933ff, roughness: 0.9 });
const passageOrangeMat = new THREE.MeshStandardMaterial({ color: 0xff8800, roughness: 0.9 });
const stepYellowMat = new THREE.MeshStandardMaterial({ color: 0xffdd22, roughness: 0.9 });

// The colour per displacement mode. The mode itself comes from the one
// classifier (modes.js: strongest owner first — the audit harness reads
// the same list), so the tint and the audit never disagree; modes with no
// entry here keep the natural coat.
const MODE_MATS = {
  entry: tunnelPurpleMat,
  passage: passageOrangeMat,
  rail: laneRedMat,
  // A 1-wide yield (onewide.js R8) is the corridor servo walking back.
  yield: laneRedMat,
  step: stepYellowMat,
  ride: wallBlueMat,
};

// The colour the mob's displacement mode asks for (null: the natural coat).
function modeColor(mob) {
  return MODE_MATS[mobMode(mob)] ?? null;
}

// The paint owner applies it (and gates it on ?color=1).
export function applyDisplacementColor(mob) {
  if (!paintEnabled()) return; // gate first: never run the mode classifier unpaid
  setModePaint(mob, modeColor(mob));
}
