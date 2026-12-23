// The paint owner: the one owner of a mob's materials. The gate is
// `?color=1` (without it no debug colour reaches a mob), the target
// debug's green beats the displacement mode colour, and the natural coat
// is captured once — so a style can never be restored over another.
//
// Three-free, `node` direct.
import assert from "node:assert/strict";
import { paintEnabled, setGreenPaint, setModePaint } from "../../../src/mobs/paint.js";
import { mobMode } from "../../../src/mobs/modes.js";
import { PAINT_ROLES, PAINT_SLOTS, paintRole, LIVESTOCK_SPECS } from "../../../src/mobs/livestock.js";

// The gate reads the URL: the rigs drive it by swapping the stub.
globalThis.location = { search: "" };

const coat = { name: "coat" };
const spot = { name: "spot" };
const green = { name: "green" };
const blue = { name: "blue" };
const purple = { name: "purple" };

function makeMob() {
  const body = { material: coat };
  const head = { material: spot };
  return { root: { userData: { paintables: [body, head] } }, body, head };
}

function materials(m) {
  return m.body.material.name + "/" + m.head.material.name;
}

// --- the gate: without ?color=1 no debug colour reaches a mob.
assert.equal(paintEnabled(), false, "the paint gate is closed without ?color=1");
{
  const m = makeMob();
  setGreenPaint(m, green);
  setModePaint(m, blue);
  assert.equal(materials(m), "coat/spot", "no colour without the gate");
}

// --- with the gate open the styles apply.
globalThis.location = { search: "?color=1" };
assert.equal(paintEnabled(), true, "the paint gate opens with ?color=1");

{
  // The mode colour paints the mob.
  const m = makeMob();
  setModePaint(m, blue);
  assert.equal(materials(m), "blue/blue", "the mode colour paints the mob");
  // The mode colour off restores the natural coat.
  setModePaint(m, null);
  assert.equal(materials(m), "coat/spot", "the natural coat comes back");
}

{
  // The green (the target debug) beats the mode colour.
  const m = makeMob();
  setModePaint(m, blue);
  setGreenPaint(m, green);
  assert.equal(materials(m), "green/green", "the green beats the mode colour");
  // The green off hands the mob back to the mode colour.
  setGreenPaint(m, null);
  assert.equal(materials(m), "blue/blue", "the mode colour returns");
  setModePaint(m, null);
  assert.equal(materials(m), "coat/spot", "the natural coat comes back");
}

{
  // The natural coat is captured once: a style change never poisons it.
  const m = makeMob();
  setModePaint(m, blue);
  setModePaint(m, purple);
  setModePaint(m, null);
  assert.equal(materials(m), "coat/spot", "a mode change never poisons the natural coat");
}

{
  // The green never leaks into the natural coat: the green, then the mode
  // colour, then both off — the mob keeps its own coats.
  const m = makeMob();
  setGreenPaint(m, green);
  setModePaint(m, blue);
  setGreenPaint(m, null);
  setModePaint(m, null);
  assert.equal(materials(m), "coat/spot", "the green never becomes the natural coat");
}

// --- a step-climb hop reads as step, not hop: the dock-and-hop is part
// of the step commit (mob.hop.stepClimb), so the whole climb keeps the
// step label (yellow) instead of flashing the natural coat; a plain
// shore hop keeps the hop label.
assert.equal(mobMode({ hop: { stepClimb: true }, roam: { step: true } }), "step",
  "climb hop: the step label owns the climb");
assert.equal(mobMode({ hop: {}, roam: null }), "hop", "shore hop: the hop label stands");
assert.equal(mobMode({ hop: null, roam: { step: true } }), "step", "step commit without a hop is step");
console.log("PASS climb-hop-labels");

// --- paint roles (shaded): the normative slot table (livestock.js) is
// the single shaded table, exhaustive over slots, and specs carry no
// coat fields (roles are slot-derived, never per-spec data).
assert.deepEqual(Object.keys(PAINT_ROLES).sort(), [...PAINT_SLOTS].sort(), "roles: the table covers exactly the slot list");
for (const slot of PAINT_SLOTS)
  assert.ok(["coat", "shade", "fixed"].includes(paintRole(slot)), `roles: ${slot} resolves`);
assert.throws(() => paintRole("wings"), /Unknown paint slot/, "roles: an unlisted slot throws, never defaults silently");
assert.equal(paintRole("body"), "coat", "roles: body is coat");
assert.equal(paintRole("head"), "coat", "roles: head is coat");
assert.equal(paintRole("coatmark"), "coat", "roles: coatmark is coat (the cat's exact-tint markings)");
assert.equal(paintRole("skin"), "coat", "roles: skin is coat (the villager's exact-tint head/neck)");
for (const slot of ["ears", "tail", "snout", "legs", "marking", "trim"])
  assert.equal(paintRole(slot), "shade", `roles: ${slot} is shade`);
for (const slot of ["nose", "eyes", "horns"])
  assert.equal(paintRole(slot), "fixed", `roles: ${slot} is fixed`);
{
  const coatField = (node) => {
    if (!node || typeof node !== "object") return false;
    if (Object.hasOwn(node, "coat")) return true;
    return Object.values(node).some(coatField);
  };
  assert.equal(coatField(LIVESTOCK_SPECS), false, "roles: no spec carries a coat field (roles are slot-derived)");
}
console.log("PASS paint-roles");

console.log("paint.test.mjs: ALL PASS");
