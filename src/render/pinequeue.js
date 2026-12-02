// Pine remesh queue state (three-free): the set of chunk keys awaiting a
// pine rebuild plus the growth pacing derived from its depth. The mesher
// owns the actual rebuild/drain; this module owns the policy so the
// headless harness can pin it — identical pixels, no renderer involved.
export const PINE_LAG_CHUNKS = 8;

export function createPineQueue(lagChunks = PINE_LAG_CHUNKS) {
  const keys = new Set();
  return {
    add(ck) { keys.add(ck); },
    delete(ck) { keys.delete(ck); },
    clear() { keys.clear(); },
    get size() { return keys.size; },
    has(ck) { return keys.has(ck); },
    [Symbol.iterator]() { return keys[Symbol.iterator](); },
    // Full stop past the lag threshold: voxels must never run ahead of
    // meshes by more than a bounded lag (whole-pine pop-in).
    lagging() { return keys.size > lagChunks; },
    // Proportional growth pacing: full rate drained, easing to a standstill
    // past the threshold. A saturated remesher reads as smoothly slower
    // growth instead of stop-go stutter.
    pace() {
      const d = keys.size;
      if (d === 0) return 1;
      if (d > lagChunks) return 0;
      return Math.max(0.25, 1 - d / lagChunks);
    },
  };
}
