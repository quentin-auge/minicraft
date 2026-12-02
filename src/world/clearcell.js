// Unified per-cell cleanup for overwrites: when a write replaces a block
// (pine growth, blast carve, hand break), the replaced block's associated
// state must go with it — glowstone variant/index (else the light stays),
// flower look, soak reaction mark, placed-TNT index plus any live fuse,
// chained blast or sprite. Reaction state clears unconditionally (it is
// id-agnostic by design); the rest dispatch on the replaced block id.
//
// Three-free (plain maps, no canvas/THREE) so worldgen, pines and the
// headless harness can use it. The TNT half lives in fx/tnt.js (untrack
// maps + fuse visuals are not three-free) and is injected here through
// setCellClearTntHook — same hook pattern as onExplode/onCrater — wired
// once at boot by main.js. Without a hook, TNT-likes only lose their
// reaction mark (headless-safe default).
import { GLOWSTONE, FLOWER } from "../core/blocks.js";
import { clearGlowstoneAt } from "./glowstone.js";
import { clearFlowerAt } from "./flowers.js";
import { clearReactionAt } from "./reactions.js";

// (x, y, z, oldId) => void. Wired by main.js to the fx/tnt.js clearer;
// tests wire a mock through the same setter.
let tntHook = null;
export function setCellClearTntHook(fn) {
  tntHook = fn;
}

// Drop the associated state of the block that used to sit at (x, y, z).
// Call AFTER reading oldId and (for deletions) BEFORE/AFTER the voxel write
// — the maps are keyed by cell, not by content, so order is free. Never
// writes voxels and never touches the renderer: callers own the write and
// the chunk refresh (halo tint and pool lamps follow from those).
// Counts cleared glowstones for the pool-lamp fast path (see
// takeGlowstoneClears): a growth tick that clears no glowstone needs no
// lamp resync.
let glowstoneClears = 0;
export function takeGlowstoneClears() {
  const n = glowstoneClears;
  glowstoneClears = 0;
  return n;
}
export function clearCellState(x, y, z, oldId, hook = tntHook) {
  if (oldId === GLOWSTONE) { clearGlowstoneAt(x, y, z); glowstoneClears++; }
  else if (oldId === FLOWER) clearFlowerAt(x, y, z);
  if (hook && typeof hook === "function") hook(x, y, z, oldId);
  clearReactionAt(x, y, z);
}
