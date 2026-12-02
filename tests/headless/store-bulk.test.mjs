// Bulk revision guard (store.js): per-cell bumps collapse into one per
// bulk section (consumers test equality only), nest safely, and never leak
// an open section on throw. Three-free, node direct.
import assert from "node:assert/strict";
import {
  setDimension, resetWorld, setBlock,
  worldRevision, beginBulkWrite, endBulkWrite,
} from "../../src/core/store.js";
import { DIRT, LOG } from "../../src/core/blocks.js";

setDimension("over");
resetWorld("over");

// Outside a bulk section every write bumps.
{
  const r0 = worldRevision;
  setBlock(1, 5, 1, DIRT);
  setBlock(1, 6, 1, DIRT);
  assert.equal(worldRevision, r0 + 2, "unbulk writes bump each");
}

// Inside one section N writes bump once.
{
  const r0 = worldRevision;
  beginBulkWrite();
  try {
    setBlock(2, 5, 2, DIRT);
    setBlock(2, 6, 2, LOG);
    setBlock(2, 7, 2, DIRT);
  } finally {
    endBulkWrite();
  }
  assert.equal(worldRevision, r0 + 1, "bulk writes bump once");
}

// Nested sections collapse to the outermost end.
{
  const r0 = worldRevision;
  beginBulkWrite();
  setBlock(3, 5, 3, DIRT);
  beginBulkWrite();
  setBlock(3, 6, 3, DIRT);
  endBulkWrite();
  assert.equal(worldRevision, r0, "inner end bumps nothing while held");
  setBlock(3, 7, 3, DIRT);
  endBulkWrite();
  assert.equal(worldRevision, r0 + 1, "outer end bumps once");
}

// A throw inside the section still closes it (no leaked hold suppressing
// every later bump) and the pending bump still lands once.
{
  const r0 = worldRevision;
  beginBulkWrite();
  setBlock(4, 5, 4, DIRT);
  try {
    try {
      throw new Error("boom");
    } finally {
      endBulkWrite();
    }
  } catch { /* expected */ }
  assert.equal(worldRevision, r0 + 1, "throw still closes with one bump");
  setBlock(4, 6, 4, DIRT);
  assert.equal(worldRevision, r0 + 2, "later writes bump again");
}

// An unmatched end is a safe no-op, never a negative hold.
{
  const r0 = worldRevision;
  endBulkWrite();
  setBlock(5, 5, 5, DIRT);
  assert.equal(worldRevision, r0 + 1, "unmatched end is harmless");
}

console.log("store-bulk.test.mjs: all PASS");
