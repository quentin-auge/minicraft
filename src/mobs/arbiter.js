// Arbitration table (three-free): the ONE place that decides who owns a
// mob right now, what avoidance rank the group planner gives it, and
// which commits block which draws. Every predicate the mover consults
// (canStepDraw, commitOwnsLevel, holdsProgress, rankOf, ownerOf) is
// derived from the spec fields below, so label, rank and guards cannot
// drift apart. Adding a mode is one spec entry.
//
// Spec fields:
//   key          displacement label (debug tint + audit)
//   test         intent fields only (plus derived flags the mover
//                refreshes each tick for paint/tests)
//   category     execution tier in the tick cascade:
//                interrupt > engaged > lane > maneuver > free > support
//   rank         avoidance tier for the group planner (forecast.js);
//                -1 = moving wall (red rail, never planned), 0 = free.
//                rankOf resolves by RANK_PRECEDENCE, not label order:
//                nav outranks every lane, red rails are obstacles, and
//                a laned touch ride (blue) ranks BELOW its entry commit
//                so guided rides detach like pure blues.
//   rankWhen     optional narrowing of `rank` (systematic passage notes
//                and fresh-leave windows ride on passage/step specs)
//   ownsLevel    this owner may cross a dry level change mid-commit
//   holds        legitimate hold: the unstick ledger must not trip
//   blocksStep   a live owner of this kind forbids a step draw
//                (canStepDraw); passage narrows it via blocksStepWhen
//                to commit-bearing crossings only.
//
// Semantics kept deliberately split where the old code conflated them:
//   - passage LABEL: a commit-bearing passage always reads orange; a
//     systematic note or the derived inPassage flag reads orange too —
//     unless a step commit owns the mob, where geometry-only evidence
//     yields the label (yellow) to the climb in progress.
//   - passage INTENT (passageCommit): only a crossing that owns the mob
//     (violet arrival or head-on capture) blocks draws and ranks JAUNE.
//     A systematic note (noteCrossing) is geometry-only: it never
//     steers, so it must not block a step draw or hold a planner tier.
//   - The universal unstick (unstick.js) outranks every intent below:
//     step/smooth/entry are NOT holds — their local stall rules fire
//     first in practice, but the ledger is the last word.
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

// Owner specs, strongest label first — the single order behind the label,
// the rank resolution, and every guard below. Support states
// (swim/air) sit below every laned/nav owner, exactly as the old
// classifier had them; they are states of the support physics, not
// pilots, and rank 0 like free roam.
export const OWNER_SPECS = [
  { key: "blast", category: "interrupt", rank: 0, test: (m) => !!m._blast },
  { key: "carried", category: "interrupt", rank: 0, test: (m) => !!(m._carried || m._riding) },
  // A step-climb hop (mover dock-and-hop for a step commit, flagged
  // stepClimb) is part of the step commit, not an interrupt: it reads
  // as step below, so the climb keeps the step label/tint. Shore hops
  // keep the hop label.
  { key: "hop", category: "interrupt", rank: 0, test: (m) => !!m.hop && m.hop.stepClimb !== true },
  { key: "liquid-column", category: "engaged", rank: 0, holds: true, test: (m) => !!m.liquid },
  {
    key: "frozen", category: "engaged", rank: 0, holds: true,
    test: (m) => (m._soakDwell ?? 0) > 0 || m._soakFace === true || m._soakPivot === true,
  },
  { key: "entry", category: "engaged", rank: 2, ownsLevel: true, blocksStep: true, test: (m) => m.roam?.entry === true },
  // Orange over any ride: commit-bearing passage, systematic note, or
  // the derived geometry flag (a ride still inside after a close) — but a
  // step commit outranks the geometry-only evidence (note/derived flag),
  // never a commit-bearing crossing. Rank/level/step-blocking narrow to
  // the intent, never the note.
  {
    key: "passage", category: "engaged", rank: 4, ownsLevel: true,
    rankWhen: (m) => passageCommit(m) || (m.inPassage === true && m.passage == null) || freshKey(m, "|2:"),
    blocksStepWhen: (m) => passageCommit(m),
    test: (m) => passageCommit(m) || (!isStepIntent(m) && (passageHeld(m) || !!m.inPassage)),
  },
  {
    key: "step", category: "engaged", rank: 3, ownsLevel: true, test: (m) => isStepIntent(m),
    rankWhen: (m) => isStepIntent(m) || freshKey(m, "|1:"),
  },
  {
    key: "yield", category: "lane", rank: 0, holds: true,
    test: (m) => (m._onewide?.yieldT ?? 0) > 0 && !!m._onewide?.yieldFrom,
  },
  { key: "rail", category: "lane", rank: -1, test: (m) => !!m.lane && m.followLine?.touch !== true },
  { key: "ride", category: "lane", rank: 1, test: (m) => !!m.lane },
  { key: "nav", category: "engaged", rank: 5, ownsLevel: true, blocksStep: true, test: (m) => !!m.nav },
  { key: "swim", category: "support", rank: 0, test: (m) => !!m._wasFloating },
  { key: "air", category: "support", rank: 0, test: (m) => (m.vel?.y ?? 0) < -0.5 },
  { key: "turnaway", category: "maneuver", rank: 0, ownsLevel: true, test: (m) => (m._turnAway ?? 0) > 0 },
  { key: "detour", category: "maneuver", rank: 0, ownsLevel: true, test: (m) => !!m._detour },
  { key: "smooth", category: "engaged", rank: 4, ownsLevel: true, test: (m) => m.roam?.smooth === true },
  {
    // Ordinary roam commit; the escape/ghost/soak sub-flags are
    // route-validated commits that own their level crossing.
    key: "roam", category: "free", rank: 0,
    ownsLevelWhen: (m) => m.roam?.escape === true || m.roam?.nav === true ||
      m.roam?.soak === true || m.roam?.soakLeave === true || m.roam?.ghost === true,
    test: (m) => m.roam?.mode === "commit",
  },
];

export const OWNER_KEYS = [...OWNER_SPECS.map((s) => s.key), "wander"];

// All specs whose intent test fires on this mob, strongest label first.
export function matchingSpecs(mob) {
  return OWNER_SPECS.filter((s) => s.test(mob));
}

// The label spec of a mob (null = wander fallback).
export function specOf(mob) {
  return OWNER_SPECS.find((s) => s.test(mob)) ?? null;
}

// The displacement owner of a mob right now (label + audit read this;
// steering reads the predicates below, never the label).
export function ownerOf(mob) {
  return specOf(mob)?.key ?? "wander";
}

const specByKey = new Map(OWNER_SPECS.map((s) => [s.key, s]));
const flagOn = (spec, mob, field, whenField) =>
  spec?.[field] === true || (typeof spec?.[whenField] === "function" && spec[whenField](mob));

// Yellow draws only with no other commit owning the mob: violet,
// a commit-bearing 2-wide crossing, or a latched plan — exactly the
// specs carrying blocksStep (passage narrowed to its intent).
export function canStepDraw(mob) {
  return !matchingSpecs(mob).some((s) => flagOn(s, mob, "blocksStep", "blocksStepWhen"));
}

// Level ownership: the ONE list of commits allowed to cross a dry level
// change. A commit on this list was validated as a route (segmentWalkable
// route mode, the step scan, the planner) and its drive must never be
// ground-gated mid-crossing — validation regime and execution regime
// agree by construction. Everything else is an ordinary ground commit:
// its targets validate ground-flat and its drive carries the datum gate
// (step.js groundStepOk). `latched` is the roamStep plan/pin flag.
export function commitOwnsLevel(mob, latched = false) {
  if (latched === true) return true;
  return matchingSpecs(mob).some((s) => flagOn(s, mob, "ownsLevel", "ownsLevelWhen"));
}

// Legitimate holds the progress ledger must not trip on: soak freeze,
// the liquid-column regime, and a live 1-wide yield (R8 owns its wedge
// until its yields fail). Everything else — step, smooth, entry — is
// covered by its own stall rule first, with unstick as last word.
export function holdsProgress(mob) {
  return matchingSpecs(mob).some((s) => s.holds === true);
}

// Rank resolution order (NOT label order): nav (5) plans first and
// holds its line; a red rail (-1) is a moving-wall obstacle that never
// plans; then JAUNE holders (4), staircase flights and fresh 1-wide
// exits (3), laned touch rides (1 — guided entry rides included, they
// detach like pure blues), and only then a pure violet commit (2).
// Anything unmatched ranks 0 (free roam). A systematic geometry note
// holds no tier: its rankWhen stays dark and it falls through.
const RANK_PRECEDENCE = ["nav", "rail", "passage", "smooth", "step", "ride", "entry"];

export function rankOf(mob) {
  const matched = new Set(matchingSpecs(mob).map((s) => s.key));
  for (const key of RANK_PRECEDENCE) {
    const spec = specByKey.get(key);
    const whenOk = typeof spec.rankWhen !== "function" || spec.rankWhen(mob);
    // A fresh-leave window ranks even with no live step/passage intent:
    // rankWhen alone (step/passage specs) is enough to hold the tier.
    if ((matched.has(key) && whenOk) || (!matched.has(key) && spec.rankWhen?.(mob) === true)) {
      return spec.rank;
    }
  }
  return 0;
}
