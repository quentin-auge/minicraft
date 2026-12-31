// Shared stair builder for the confined-step rigs: the user's two pictures,
// laid out along any of the 8 directions, with or without the wall.
import { STONE } from "../../../src/core/blocks.js";
import { setDimension, resetWorld, setBlock } from "../../../src/core/store.js";

export const DIRS8 = [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1]];
export const Y0 = 20; // block "1" sits at this level, far above any ground

// One floating block per tread: number n at column n - 1, level Y0 + n.
// `X` is the obstacle in the same picture coordinates [column, level].
export const PICTURES = {
  ex1: { treads: 7, X: [2, 5] },
  ex2: { treads: 8, X: [2, 6] },
  free: { treads: 8, X: null },
};
export function buildPicture(name, [dx, dz], wall) {
  const { treads, X } = PICTURES[name];
  resetWorld("over");
  setDimension("over");
  const at = (c) => ({ x: c * dx, z: c * dz });
  for (let n = 1; n <= treads; n++) { const p = at(n - 1); setBlock(p.x, Y0 + n, p.z, STONE); }
  if (X) { const p = at(X[0]); setBlock(p.x, Y0 + X[1], p.z, STONE); }
  // Side wall: the row beside the flight, a sawtooth for a diagonal one.
  if (wall) {
    for (let c = -2; c <= treads + 1; c++) {
      const p = at(c);
      const cells = dx && dz ? [[p.x + dx, p.z]] : [[p.x + dz, p.z + dx]];
      for (const [x, z] of cells) for (let y = Y0 - 2; y <= Y0 + treads + 6; y++) setBlock(x, y, z, STONE);
    }
  }
  return {
    // Stance cell on tread n, and on the obstacle.
    tread: (n) => ({ ...at(n - 1), y: Y0 + n + 1 }),
    X: X ? { ...at(X[0]), y: Y0 + X[1] + 1 } : null,
  };
}

// What each kind may do on the pictures: the treads between which it is
// stopped, [low, high] = no step between low and high.
export const BLOCKED = {
  ex1: {
    pig: [2, 3, 4], cow: [2, 3, 4], wolf: [3, 4], villager: [2, 3], baby_villager: [3], cat: [3],
  },
  ex2: {
    pig: [3, 4], cow: [3, 4], wolf: [4], villager: [3], baby_villager: [], cat: [],
  },
  free: { pig: [], cow: [], wolf: [], villager: [], baby_villager: [], cat: [] },
};
