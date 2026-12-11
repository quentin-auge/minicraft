// Arbitration table (three-free): the ONE place that decides who owns a
// mob right now, what avoidance rank the group planner gives it, and
// which commits block which draws. The mover's drives never branch on
// the label; they consult the predicates here (passageCommit,
// canStepDraw, holdsProgress) so the label, the rank and the guards
// cannot drift apart. Adding a mode is one spec entry below.
//
// Semantics kept deliberately split where the old code conflated them:
//   - passage LABEL: any live 2-wide geometry reads orange (commit-
//     bearing passage, systematic note, or the derived inPassage flag).
//   - passage INTENT (passageCommit): only a crossing that owns the mob
//     (violet arrival or head-on capture) blocks draws and ranks JAUNE.
//     A systematic note (noteCrossing) is geometry-only: it never
//     steers, so it must not block a step draw or hold a planner tier.
//   - The universal unstick (unstick.js) outranks every intent below:
//     step/smooth/entry are NOT in holdsProgress — their local stall
//     rules fire first in practice, but the ledger is the last word.
import { ENTRY_COOL_T, LEAVE_FRESH_T } from "./corridor.js";

// A commit-bearing 2-wide crossing (violet arrival or capture). The
// systematic geometry note carries `systematic: true` and never owns.
export function passageCommit(mob) {
  return mob.passage != null && mob.passage.systematic !== true;
}

// Any live 2-wide passage record, systematic note included.
export function passageHeld(mob) {
  return mob.passage != null;
}

export function isStepIntent(mob) {
  return mob.roam?.step === true || mob.stepping === true;
}

// Fresh-leave window per mouth width (the cooled key is `|1:`/`|2:`).
function freshKey(mob, pipe) {
  return (mob.entryCoolT ?? 0) > ENTRY_COOL_T - LEAVE_FRESH_T &&
    (mob.entryCoolKey ?? "").includes(pipe);
}

// Owner specs, strongest first — the single order behind the label.
// `test` reads intent fields only (plus the derived flags the mover
// refreshes each tick for paint/tests). Support states (swim/air) sit
// below every laned/nav owner, exactly as the old classifier had them.
export const OWNER_SPECS = [
  { key: "blast", test: (m) => !!m._blast },
  { key: "carried", test: (m) => !!(m._carried || m._riding) },
  { key: "hop", test: (m) => !!m.hop },
  { key: "liquid-column", test: (m) => !!m.liquid },
  {
    key: "frozen",
    test: (m) => (m._soakDwell ?? 0) > 0 || m._soakFace === true || m._soakPivot === true,
  },
  { key: "entry", test: (m) => m.roam?.entry === true },
  // Orange over any ride: commit-bearing passage, systematic note, or
  // the derived geometry flag (a ride still inside after a close).
  { key: "passage", test: (m) => passageHeld(m) || !!m.inPassage },
  { key: "step", test: (m) => isStepIntent(m) },
  {
    key: "yield",
    test: (m) => (m._onewide?.yieldT ?? 0) > 0 && !!m._onewide?.yieldFrom,
  },
  { key: "rail", test: (m) => !!m.lane && m.followLine?.touch !== true },
  { key: "ride", test: (m) => !!m.lane },
  { key: "nav", test: (m) => !!m.nav },
  { key: "swim", test: (m) => !!m._wasFloating },
  { key: "air", test: (m) => (m.vel?.y ?? 0) < -0.5 },
  { key: "turnaway", test: (m) => (m._turnAway ?? 0) > 0 },
  { key: "detour", test: (m) => !!m._detour },
  { key: "smooth", test: (m) => m.roam?.smooth === true },
  { key: "roam", test: (m) => m.roam?.mode === "commit" },
];

export const OWNER_KEYS = [...OWNER_SPECS.map((s) => s.key), "wander"];

// The displacement owner of a mob right now (label + audit read this;
// steering reads the predicates below, never the label).
export function ownerOf(mob) {
  for (const s of OWNER_SPECS) if (s.test(mob)) return s.key;
  return "wander";
}

// Yellow draws only with no other commit owning the mob: violet,
// a commit-bearing 2-wide crossing, or a latched plan.
export function canStepDraw(mob) {
  return mob.roam?.entry !== true && !passageCommit(mob) && mob.nav == null;
}

// Level ownership: the ONE list of commits allowed to cross a dry level
// change. A commit on this list was validated as a route (segmentWalkable
// route mode, the step scan, the planner) and its drive must never be
// ground-gated mid-crossing — validation regime and execution regime
// agree by construction. Everything else is an ordinary ground commit:
// its targets validate ground-flat and its drive carries the datum gate
// (step.js groundStepOk). `latched` is the roamStep plan/pin flag.
export function commitOwnsLevel(mob, latched = false) {
  const c = mob.roam;
  return latched === true || c?.step === true || c?.entry === true ||
    c?.escape === true || c?.detour === true || c?.smooth === true ||
    c?.nav === true || c?.soak === true || c?.ghost === true || mob.nav != null ||
    mob._detour === true || (mob._turnAway ?? 0) > 0 || mob.passage != null;
}

// Legitimate holds the progress ledger must not trip on: soak freeze,
// the liquid-column regime, and a live 1-wide yield (R8 owns its wedge
// until its yields fail). Everything else — step, smooth, entry — is
// covered by its own stall rule first, with unstick as last word.
export function holdsProgress(mob) {
  if ((mob._soakDwell ?? 0) > 0 || mob._soakFace === true || mob._soakPivot === true) return true;
  if (mob.liquid != null) return true;
  const ow = mob._onewide;
  return (ow?.yieldT ?? 0) > 0 && !!ow?.yieldFrom;
}

// Avoidance rank behind the group planner (forecast.js): one total
// order, read live every planning tick. RED rails are moving-wall
// obstacles only (-1, never planned); JAUNE 2-wide threads hold (4);
// SORTIE-1 exits and staircase flights hold (3); VIOLET is the unlaned
// entry commit only (2); BLUE covers every laned touch ride (1) —
// including entry-carrying guided rides, which detach like pure blues;
// FREE roam is 0. A systematic geometry note holds no tier: it falls
// through to whatever its lane/commit reads.
export function rankOf(mob) {
  // A mob on a plan is the top tier: it holds its line and everybody
  // else yields to it (the forecast plans it first).
  if (mob.nav) return 5;
  const laned = mob.lane != null;
  const blue = mob.followLine?.touch === true && laned;
  const red = laned && mob.followLine?.touch !== true;
  if (red) return -1;
  // JAUNE: a commit-bearing passage, a ride still threading geometry
  // after its lifecycle closed (inPassage with no record), a locked
  // smooth line, or a fresh 2-wide leave inside the fresh window.
  if (passageCommit(mob) || (mob.inPassage === true && mob.passage == null) ||
    mob.roam?.smooth === true || freshKey(mob, "|2:")) return 4;
  // A staircase flight owns its level change (3, like a 1-wide exit).
  if (isStepIntent(mob)) return 3;
  if (freshKey(mob, "|1:")) return 3;
  if (blue || mob.wallFollow === true) return 1;
  if (mob.roam?.entry === true) return 2;
  return 0;
}
