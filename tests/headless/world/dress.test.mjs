// Dressed pines: body gate, garland paths, master-parity trim, star hide,
// ride pins. Grows a real pine on the generated Moon (dirt on lunar rock,
// standard dwell-free growth path) and a bare control on the ground.
import assert from "node:assert/strict";
import { DIRT, LOG, LEAVES, MOON, AIR } from "../../../src/core/blocks.js";
import { setDimension, resetWorld, setBlock, getBlock, worldRevision, beginBulkWrite, endBulkWrite } from "../../../src/core/store.js";
import { generateMoon, findMoonSpawn } from "../../../src/world/moon.js";
import { setPlanetSeed, planetBodyAtPlaced, MOON_SURFACE_Y } from "../../../src/world/planets.js";
import {
  pineBodyGate, pickPineDims, pineStartGrowth, tickPineGrowths,
  pineGrowthsPending, takeCompletedPines, resetPines, pineCellsFor, pineSummit,
  PINE_MAX_M, PINE_BODY_MAX_M,
} from "../../../src/world/pines.js";
import {
  registerDress, dressEntries, dressNoteBreak, garlandPathFor, trimDress,
  countUpperVisible, tickDress, takeDressDirtySoils, resetDress, setDressSeed,
  refreshDressStars, hasMoonStar,
  starRidePin, starRevolve, noteStarPlatforms, STAR_SPIN,
} from "../../../src/world/dress.js";

setDimension("over");
setPlanetSeed(7);
setDressSeed(7);
resetWorld("over");
resetPines();
resetDress();
generateMoon(7, setBlock);

const spawn = findMoonSpawn();
const MX = spawn.x, MZ = spawn.z, MY = MOON_SURFACE_Y + 1;
assert.equal(getBlock(MX, MOON_SURFACE_Y, MZ), MOON, "moon cap under the soil");
assert.ok(planetBodyAtPlaced(MX, MY, MZ) !== null, "soil inside the moon volume");

// 1. Gate: lunar soil dresses, low soil does not.
assert.equal(pineBodyGate(MX, MY, MZ), true, "moon soil gated in");
assert.equal(pineBodyGate(40, 30, 40), false, "ground soil gated out");

const lcg = (s) => () => (s = (s * 1664525 + 1013904223) >>> 0) / 4294967296;

function growSoil(x, y, z) {
  setBlock(x, y, z, DIRT);
  const dims = pickPineDims(x, y, z, "test", "over", lcg(1234));
  assert.ok(dims, `crown fits at ${x},${y},${z}`);
  assert.ok(pineStartGrowth("over", x, y, z, dims), "growth starts");
  let t = 0;
  while (pineGrowthsPending("over") && t++ < 30000) tickPineGrowths(1 / 60, "over");
  assert.equal(pineGrowthsPending("over"), 0, "growth completes");
  const done = takeCompletedPines("over");
  assert.equal(done.length, 1, "one crown drained");
  return done[0];
}

// 2. Ground pine grows bare.
{
  const c = growSoil(40, 30, 40);
  assert.equal(registerDress("over", c.x, c.y, c.z, c.m, c.e), null, "ground pine: no dress");
  assert.equal([...dressEntries("over")].length, 0, "ground pine: registry empty");
}

// 3. Moon pine dresses.
const c = growSoil(MX, MY, MZ);
const entry = registerDress("over", c.x, c.y, c.z, c.m, c.e);
assert.ok(entry, "moon pine: dress registered");
assert.ok(entry.reveal > 0 && entry.starT > 0, "reveal/star countdowns armed");
assert.equal([...dressEntries("over")].length, 1, "one dressed pine");
tickDress(2, "over");
assert.ok(entry.reveal === 0 && entry.starT === 0, "countdowns elapse on sim time");
assert.equal(takeDressDirtySoils("over").progress.length, 1, "reveal marks dirty");
// 3b. Star presence cache: the moon pine shows a star in Moon Voronoi.
refreshDressStars("over");
assert.equal(entry.star, true, "star cached once countdowns elapse");
assert.equal(hasMoonStar("over"), true, "moon star gates the snow");

// 4. Paths: four runs, strict anchors, born complete (trim clean).
const pts = garlandPathFor(entry);
assert.ok(pts.length > 200, `bulbs grown (${pts.length})`);
assert.deepEqual([...new Set(pts.map((b) => b.run))].sort(), [0, 1, 2, 3], "four strands");
{
  const hide0 = trimDress(entry, pts);
  const n0 = hide0 ? hide0.size : 0;
  // Fresh crowns legitimately hide a few tucked floaters (master orphan
  // rule: growth-gap groups <= 5 hide, bigger float) — the crown reads
  // complete when only orphans hide and every spire shows.
  assert.ok(n0 < pts.length * 0.05, `fresh crown near-complete (${n0}/${pts.length} hidden)`);
  assert.ok(countUpperVisible(entry, pts, hide0).every((n) => n > 0), "all four spires show");
}

// 5. Chunk break: a touched mid-crown leaf drops its chunks, star survives.
const midLeaf = pineCellsFor(entry.x, entry.y, entry.z, entry.m, entry.e)
  .find((cc) => cc.id === LEAVES && cc.y < entry.summit - 4 && getBlock(cc.x, cc.y, cc.z) === LEAVES);
assert.ok(midLeaf, "mid-crown leaf stands");
setBlock(midLeaf.x, midLeaf.y, midLeaf.z, AIR);
assert.equal(dressNoteBreak("over", midLeaf.x, midLeaf.y, midLeaf.z, LEAVES), true, "break noted");
const hide = trimDress(entry, pts);
assert.ok(hide && hide.size > 0, `chunk dropped (${hide?.size ?? 0} bulbs)`);
assert.ok(hide.size < pts.length / 2, "chunk stays local");
const upper = countUpperVisible(entry, pts, hide);
assert.ok(upper.some((n) => n > 0), `star survives a helix chunk (${upper})`);
refreshDressStars("over");
assert.equal(entry.star, true, "star cache holds on a helix chunk");
assert.equal(hasMoonStar("over"), true, "snow holds on a helix chunk");

// 6. Untouched break (trunk): no garland effect at all.
setBlock(entry.x, entry.y + 1, entry.z, AIR);
assert.equal(dressNoteBreak("over", entry.x, entry.y + 1, entry.z, LOG), true, "trunk break noted");
assert.equal(trimDress(entry, pts) !== null, true, "helix break still trims");
const trunkOnly = trimDress(entry, pts);
assert.deepEqual(countUpperVisible(entry, pts, trunkOnly), upper, "trunk break changes nothing up top");

// 7. Star drops only once all 4 spire chunks are gone: fell every crown
// leaf at/above summit - 2 (apex included — tip-sourced, never floods).
for (const cc of pineCellsFor(entry.x, entry.y, entry.z, entry.m, entry.e)) {
  if (cc.id === LEAVES && cc.y >= entry.summit - 2 && getBlock(cc.x, cc.y, cc.z) === LEAVES) {
    setBlock(cc.x, cc.y, cc.z, AIR);
    dressNoteBreak("over", cc.x, cc.y, cc.z, LEAVES);
  }
}
const hideAll = trimDress(entry, pts);
assert.deepEqual(countUpperVisible(entry, pts, hideAll), [0, 0, 0, 0], "star drops with the spires");
// 7b. No spires, no star, no snow.
refreshDressStars("over");
assert.equal(entry.star, false, "star cache clears with the spires");
assert.equal(hasMoonStar("over"), false, "snow gate closes with the last star");

// 8. Soil loss unregisters the whole dressing.
setBlock(entry.x, entry.y, entry.z, AIR);
assert.equal(dressNoteBreak("over", entry.x, entry.y, entry.z, LOG), true, "soil break noted");
assert.equal([...dressEntries("over")].length, 0, "dressing unregistered");

// 9. Ride pins (three-free): window, fall-speed gate, co-rotation.
noteStarPlatforms("over", [{ x: 10.5, top: 100.65, z: 20.5 }]);
assert.ok(starRidePin("over", 10.5, 100.0, 20.5, -1, false), "feet in window pin");
assert.equal(starRidePin("over", 10.5, 90.0, 20.5, -1, false), null, "below window falls through");
assert.equal(starRidePin("over", 10.5, 100.0, 20.5, 5, false), null, "fast rise ignores");
assert.equal(starRidePin("over", 30.5, 100.0, 20.5, -1, false), null, "off-disc misses");
{
  const [nx, nz] = starRevolve(11.5, 20.5, 10.5, 20.5, 1);
  const d0 = Math.hypot(11.5 - 10.5, 0), d1 = Math.hypot(nx - 10.5, nz - 20.5);
  assert.ok(Math.abs(d0 - d1) < 1e-9, "revolve preserves radius");
  assert.ok(Math.hypot(nx - 11.5, nz - 20.5) > 1e-6, "revolve moves with the spin");
  assert.ok(STAR_SPIN > 0, "spin rate exported");
}

// 10. Crowns reach m = 8 up there, never above; ground caps at 6.
{
  // Second moon spot, clear of the grown pine (spacing memory).
  let BX = null, BZ = null;
  for (let dx = -90; dx <= 90 && BX === null; dx++) {
    for (let dz = -90; dz <= 90; dz++) {
      if (Math.abs(dx - MX) <= 3 && Math.abs(dz - MZ) <= 3) continue;
      if (getBlock(dx, MOON_SURFACE_Y, dz) !== MOON) continue;
      if (getBlock(dx, MOON_SURFACE_Y + 1, dz) !== AIR) continue;
      if (!planetBodyAtPlaced(dx, MOON_SURFACE_Y + 1, dz)) continue;
      BX = dx; BZ = dz; break;
    }
  }
  assert.ok(BX !== null, "second moon spot found");
  let max = 0;
  for (let i = 0; i < 50; i++) {
    const d = pickPineDims(BX, MOON_SURFACE_Y + 1, BZ, "test", "over", lcg(100 + i));
    if (d) max = Math.max(max, d.m);
    assert.ok(!d || d.m <= PINE_BODY_MAX_M, "moon crown within body max");
  }
  assert.ok(max > 6, `moon crowns reach past 6 (max ${max})`);
  for (let i = 0; i < 20; i++) {
    const d = pickPineDims(40, 30, 40, "test", "over", lcg(500 + i));
    assert.ok(!d || d.m <= PINE_MAX_M, "ground crown within ground max");
  }
}

// 11. Per-soil dirty sets (incremental render rebuild): structural changes
// invalidate all, breaks only their own soil, countdowns only mark
// progress (cached paths reused, matrices rewritten with the reveal gate).
{
  const e2 = registerDress("over", c.x, c.y, c.z, c.m, c.e);
  assert.ok(e2, "re-registered for dirty-set checks");
  const reg = takeDressDirtySoils("over");
  assert.equal(reg.all, true, "register invalidates all");
  tickDress(0.1, "over");
  const counting = takeDressDirtySoils("over");
  assert.equal(counting.all, false, "countdown does not invalidate all");
  assert.equal(counting.soils.length, 0, "countdown recomputes no path");
  assert.equal(counting.progress.length, 1, "countdown marks its own progress");
  const leaf = pineCellsFor(e2.x, e2.y, e2.z, e2.m, e2.e)
    .find((cc) => cc.id === LEAVES && getBlock(cc.x, cc.y, cc.z) === LEAVES);
  assert.ok(leaf, "standing leaf for the break check");
  setBlock(leaf.x, leaf.y, leaf.z, AIR);
  assert.equal(dressNoteBreak("over", leaf.x, leaf.y, leaf.z, LEAVES), true, "leaf break noted");
  const brk = takeDressDirtySoils("over");
  assert.equal(brk.all, false, "leaf break does not invalidate all");
  assert.equal(brk.soils.length, 1, "leaf break dirties its own soil");
  setBlock(e2.x, e2.y, e2.z, AIR);
  assert.equal(dressNoteBreak("over", e2.x, e2.y, e2.z, LOG), true, "soil break noted");
  assert.equal(takeDressDirtySoils("over").all, true, "soil loss invalidates all");
}

// 12. Bulk revision guard: a growth tick's worth of writes bumps once.
{
  const r0 = worldRevision;
  beginBulkWrite();
  setBlock(9001, 5, 9001, DIRT);
  setBlock(9001, 6, 9001, LOG);
  setBlock(9002, 5, 9001, LEAVES);
  endBulkWrite();
  assert.equal(worldRevision, r0 + 1, "three bulk writes bump once");
  setBlock(9001, 5, 9001, AIR);
  setBlock(9001, 6, 9001, AIR);
  setBlock(9002, 5, 9001, AIR);
  assert.equal(worldRevision, r0 + 4, "unbulk writes bump each");
}

console.log("PASS dress");
