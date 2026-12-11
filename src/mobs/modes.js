// Displacement-mode label — thin re-export of the arbitration table
// (arbiter.js): the mover never branches on the label, so the debug
// tint and the headless audit read the same owner list the guards and
// the planner rank use. Kept as the import surface existing callers
// (displacement-color.js, audit harness) already read.
export { OWNER_KEYS as MODE_KEYS, ownerOf as mobMode } from "./arbiter.js";
