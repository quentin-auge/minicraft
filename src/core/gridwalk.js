// Grid ray-walking (three-free): single dominant-axis steps. The hold-chain
// sweeps interpolate between distant aim samples one step at a time, so a far
// stroke covers every cell along its path — a few dozen per tick, never a
// whole body at once.
import { AIR } from "./blocks.js";

export function lineStep(fx, fy, fz, dx, dy, dz) {
  const len = Math.sqrt(dx * dx + dy * dy + dz * dz);
  if (len < 1e-9) return null;
  const ux = dx / len, uy = dy / len, uz = dz / len;
  const tMx = ux > 0 ? 0.5 / ux : ux < 0 ? 0.5 / -ux : Infinity;
  const tMy = uy > 0 ? 0.5 / uy : uy < 0 ? 0.5 / -uy : Infinity;
  const tMz = uz > 0 ? 0.5 / uz : uz < 0 ? 0.5 / -uz : Infinity;
  let nx = fx, ny = fy, nz = fz;
  if (tMy < tMx && tMy < tMz) ny += uy > 0 ? 1 : -1;
  else if (tMz < tMx) nz += uz > 0 ? 1 : -1;
  else nx += ux > 0 ? 1 : -1;
  return [nx, ny, nz];
}

// Paint support: a walk cell over bare void would place a floater (chords
// cut the body's curvature between distant samples — notably glowstone).
// Supported = a non-air 6-neighbour, or sitting on/inside a body volume
// (near-surface chord cells pass; far void doesn't). Pure + tested; the
// caller injects getBlock.
export function hasSupport(getBlock, x, y, z) {
  return (
    getBlock(x + 1, y, z) !== AIR || getBlock(x - 1, y, z) !== AIR ||
    getBlock(x, y + 1, z) !== AIR || getBlock(x, y - 1, z) !== AIR ||
    getBlock(x, y, z + 1) !== AIR || getBlock(x, y, z - 1) !== AIR
  );
}

