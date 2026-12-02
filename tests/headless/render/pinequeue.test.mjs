// Pine remesh queue policy (three-free, node direct): Set-like dedupe plus
// the proportional growth pacing that bounds voxel-mesh lag without
// stop-go stutter.
import assert from "node:assert/strict";
import { PINE_LAG_CHUNKS, createPineQueue } from "../../../src/render/pinequeue.js";

assert.equal(PINE_LAG_CHUNKS, 8, "lag threshold");

// Empty queue: full pace, no lag.
{
  const q = createPineQueue();
  assert.equal(q.size, 0, "empty");
  assert.equal(q.pace(), 1, "drained pace is full");
  assert.equal(q.lagging(), false, "drained queue not lagging");
  console.log("PASS pinequeue-empty");
}

// Dedupe + Set-shaped surface for the mesher drain.
{
  const q = createPineQueue();
  q.add("0_0"); q.add("0_1"); q.add("0_0");
  assert.equal(q.size, 2, "adds dedupe");
  assert.ok(q.has("0_1"), "has");
  assert.deepEqual([...q], ["0_0", "0_1"], "iterates insertion order");
  q.delete("0_0");
  assert.equal(q.size, 1, "delete shrinks");
  q.clear();
  assert.equal(q.size, 0, "clear empties");
  console.log("PASS pinequeue-set");
}

// Pace eases 1 -> 0.25 over (0, lag], then hard-stops past it.
{
  const q = createPineQueue();
  assert.equal(q.pace(), 1, "pace 1 at 0");
  for (let i = 0; i < 4; i++) q.add(`c_${i}`);
  assert.equal(q.pace(), 0.5, "pace halves halfway");
  assert.equal(q.lagging(), false, "halfway not lagging");
  for (let i = 4; i < 8; i++) q.add(`c_${i}`);
  assert.equal(q.pace(), 0.25, "pace floors at 0.25 at threshold");
  assert.equal(q.lagging(), false, "threshold itself not lagging");
  q.add("c_over");
  assert.equal(q.pace(), 0, "pace stops past threshold");
  assert.equal(q.lagging(), true, "past threshold lagging");
  console.log("PASS pinequeue-pace");
}

// Default threshold matches the exported constant.
{
  const q = createPineQueue(2);
  q.add("a"); q.add("b");
  assert.equal(q.lagging(), false, "custom threshold holds");
  assert.equal(q.pace(), 0.25, "custom pace floors");
  q.add("c");
  assert.equal(q.lagging(), true, "custom threshold trips");
  assert.equal(q.pace(), 0, "custom pace stops");
  console.log("PASS pinequeue-threshold");
}

console.log("pinequeue.test.mjs: all PASS");
