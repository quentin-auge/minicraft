// The halo fan-out rule: a chunk rebuild fans out to the chunks the
// source radius reaches only when a halo source (glowstone, portal frame)
// appeared or vanished at that cell — every other edit rebuilds its own
// column (plus the border neighbours whose exposure changed). Three-free,
// node-direct.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const mesher = readFileSync(fileURLToPath(new URL("../../../src/render/mesher.js", import.meta.url)), "utf8");
const bake = readFileSync(fileURLToPath(new URL("../../../src/render/halobake.js", import.meta.url)), "utf8");
const glow = readFileSync(fileURLToPath(new URL("../../../src/world/glowstone.js", import.meta.url)), "utf8");
const portals = readFileSync(fileURLToPath(new URL("../../../src/world/portals.js", import.meta.url)), "utf8");

// The rule itself.
assert.ok(mesher.includes("if (takeHaloSourceChanged(x, y, z)) return haloKeys(x, z);"), "a source change fans the halo range out");
assert.ok(mesher.includes("return columnKeys(x, z);"), "every other edit rebuilds its own column");
assert.ok(bake.includes("export function noteHaloSourceChanged(x, y, z)"), "the source change is recorded");
assert.ok(bake.includes("export function takeHaloSourceChanged(x, y, z)"), "the flag is consumed on read");

// The two source families report their presence changes.
assert.ok(glow.includes("if (!glowstoneSets[dim].has(k)) noteHaloSourceChanged(x, y, z);"), "a new stone reports its tint range");
assert.ok(glow.includes("if (glowstoneSets[dim].has(k)) noteHaloSourceChanged(x, y, z);"), "a removed stone reports its tint range");
assert.ok(portals.includes("if (was !== is) noteHaloSourceChanged(x, y, z);"), "a frame joining or leaving reports its tint range");

// The baked tint map is keyed by the packed voxel key: no per-instance
// string allocation on the rebuild hot path.
assert.ok(bake.includes("const ck = key(x, y, z);"), "the tint map uses the packed key");
assert.ok(mesher.includes("tintMap.get(key(list[i][0], list[i][1], list[i][2]))"), "the instance lookup uses the packed key");
assert.ok(!mesher.includes('tintMap.get(list[i][0] + ","'), "no string key survives on the rebuild path");

console.log("halo-fanout.test.mjs: ok");
