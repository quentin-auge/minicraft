import assert from "node:assert/strict";
import { lineStep, hasSupport } from "../../../src/core/gridwalk.js";

// Single steps follow the dominant ray axis.
assert.deepEqual(lineStep(0, 0, 0, 1, 0, 0), [1, 0, 0]);
assert.deepEqual(lineStep(0, 0, 0, -1, 0.1, 0), [-1, 0, 0]);
assert.deepEqual(lineStep(0, 0, 0, 0.1, 1, 0.1), [0, 1, 0]);
assert.deepEqual(lineStep(0, 0, 0, 0.1, -1, 0.1), [0, -1, 0]);
assert.deepEqual(lineStep(5, 5, 5, 0, 0, 0), null);

// Paint support: bare void never holds a walk cell; any non-air 6-neighbour
// (solid or liquid — diagonally touching doesn't count) does.
{
  const AIR = 0, ROCK = 1, WATER = 2;
  const world = new Map();
  const get = (x, y, z) => world.get(x + "," + y + "," + z) ?? AIR;
  world.set("1,0,0", ROCK);
  assert.equal(hasSupport(get, 0, 0, 0), true);
  world.delete("1,0,0");
  world.set("0,1,0", WATER);
  assert.equal(hasSupport(get, 0, 0, 0), true);
  world.delete("0,1,0");
  assert.equal(hasSupport(get, 0, 0, 0), false);
  world.set("1,1,0", ROCK);
  assert.equal(hasSupport(get, 0, 0, 0), false);
}
console.log("PASS chain walk");
