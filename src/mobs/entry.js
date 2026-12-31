// Mouth-entry attraction: proximity detection, the unified mouth exit
// behind 1-wide arrivals, and the 2-wide crossing state (passageTick: cross
// while the mouth holds, draw the exit at the first hold tick). Three-free: the
// mover injects nothing but the mob (cell reads go through step.js) and the
// ambient rand. One rule for
// every state: an attracted mob quits everything — open roam commit, wall
// ride, wander pick — and walks a plain roam commit to the mouth; a touch
// ride quits for any mouth ahead of it (a corridor genuinely continuing
// takes over). A lane already cruising a true corridor keeps
// it (mid-corridor cells never match findEntries' open-approach clause,
// and re-drawing each tick would ping-pong the mob back onto its own
// mouth). Scans throttle at ENTRY_SCAN_T sim-time: the throttled draw,
// not the 1/60 sub-slice, sets the pace — V speed scales the sim clock,
// never the scan rate.
//
// Entry commits are ordinary roam commits with `entry: true`, the hole
// travel `axis`, and the claimed `passageKey`. Accepting onto a touch ride
// never drops its line: the commit stays pending under the ride (blue held,
// yaw locked — no pivot toward the mouth) and the servo erects the guided
// hole-ward touch once the nose meets the wall (tryGuidedErect). A straight
// lanelless push never slides laterally: it walks at its slot head-on in
// every phase, and a wedge past ENTRY_STALL_T re-approaches axially (a
// fresh walkable point on the corridor axis, same commit, still violet —
// a frontal push from the approach clips no corner); when no axial
// approach walks it detours, and only a wedged detour gives up (the
// commit closes with a re-draw cooldown).
// The servo takes over naturally when the mob turns tunneled, and a wall
// touched on the way still latches through the usual contact path once
// the commit lands. While one runs, no new draw happens; arrival or span
// timeout closes it outright, and a refused draw simply retries at the
// next scan — no cooldown anywhere, a mob that targets the hole draws
// every scan until it can go. Only facing, reachable mouths draw (see
// entryTick). 1-wide targets
// centre the middle; 2-wide targets take the nearest of left cell, right
// cell, passage middle (ties fall to the middle), so the walk always aims
// at the shortest slot. One mob decides per passage at a time: the latch reserves
// its mouth (or pair), and rivals take the nearest free one or wait for
// the release (arrival/timeout frees at once; handover, death and wipes
// free lazily — a claim only holds while its mob stays alive and passing;
// a mouth already underfoot never re-triggers). A mob already walking
// head-on at a 2-wide with no commit is captured outright (captureTwoWide,
// deterministic backstop after a refused or empty violet scan): the passage
// opens with no approach walk.
import { comingOut, crowding } from "./encounter.js";
import { ENTRY_P, ENTRY_SCAN_T, ENTRY_TIMEOUT, ENTRY_COOL_T, ENTRY_STALL_T, CARDINALS, findEntries, dirVec, snapCardinal, normYaw, isTwoWideMouth, mouthPairCells, mouthKey, mouthCellKey } from "./corridor.js";
import { makeCellFree, makeCellSolid, makeCellSolidTall, dropLane, NO_EXPIRY, segmentWalkable, mobFloatDrive, commitStanceCellY, datumCellAt, levelFreeAt, levelBankAt, levelSolidAt, effStepUp, makeStepOk, aabbIntersectsSolid, SOFT_NOSE_GRACE, lipGraze } from "./step.js";
import { roamSpan, ARRIVE_D, SPAN_MAX, exitMouth, ALIGN_T } from "./roam.js";
import { navOnPath } from "./nav.js";
import { isStepCommit, lipFlight } from "./stairs.js";

// Deciding mob per passage (mouth cell, or cell pair for 2-wide),
// dimension-scoped: block keys collide across dimensions. Claims and
// cooldowns stay level-free on purpose: a bank-level and a level mouth on
// the same cells are the same doorway, so threading one cools the other
// and two mobs never draw different floors of the same hole at once.
const passageClaims = new Map();
function passageKey(dim, e) {
  if (e.kind === "two") return mouthCellKey(dim, 2, e.bx, e.bz, e.qx, e.qz);
  return mouthCellKey(dim, 1, e.bx, e.bz);
}
function passageFree(key, mob) {
  const holder = passageClaims.get(key);
  if (!holder || holder === mob) return true;
  if (!holder.alive) return true;
  // A live capture holds its mouth the same way an in-flight violet does
  // (captures run commit-less, so neither of the lines below reads them).
  if (holder.passage?.key === key) return false;
  return holder.roam?.entry !== true && holder.followLine?.claimKey !== key;
}
// Wipe every claim (new world / dimension wipe): the lazy liveness check
// already frees the dead, this drops the keys outright.
export function clearEntryClaims() {
  passageClaims.clear();
}
function releasePassage(mob) {
  for (const [k, holder] of passageClaims) {
    if (holder === mob) passageClaims.delete(k);
  }
}

// Forfeit every mouth the mob holds (an unstick escape tears the modes
// down): claims released, a live 2-wide passage closed with its per-mouth
// cooldown, an entry commit's mouth cooled the same way — so the escape is
// never drawn straight back into the mouth it is leaving.
export function forfeitEntry(mob) {
  if (mob.passage) closePassage(mob, mob.passage);
  if (mob.roam?.entry === true) {
    mob.entryCoolT = ENTRY_COOL_T;
    if (mob.roam.passageKey != null) mob.entryCoolKey = mob.roam.passageKey;
  }
  releasePassage(mob);
}

// Violet-less capture: a mob walking head-on at a 2-wide with no entry
// commit (refused draws, wander line straight through) gets the 2-wide
// rules anyway — the crossing passage opens outright (no approach walk:
// it is already there) and passageTick hold-draws the exit, tints the
// thread and closes with cooldown. Deterministic, no draw: every
// qualifying mob, every scan. Only head-on walkers inside CAPTURE_R with a
// walkable segment to the mouth middle (facing dot past CAPTURE_COS —
// parallel passers-by never trigger). Respects the same-mouth cooldown
// and live claims (a rival's mouth stays theirs); lanes stay servo-owned.
// Returns true on capture (the tick stands down like an entry hold), false
// otherwise.
export const CAPTURE_R = 1.5;
export const CAPTURE_COS = 0.9;
// Dock range for a violet vertical leg (m): inside it a committer stops
// parading past the mouth, faces the slot and steps up onto it.
export const ENTRY_DOCK_R = 2.0;
// Centered-handoff tolerances for a two-phase violet's second leg: the
// approach cell only hands off to the slot once the mob actually stands on
// it (VIOLET_DOCK_D) facing the slot (VIOLET_DOCK_YAW) — otherwise the
// push leaves diagonally and wedges the nose on a jamb, aborts, and walks
// away. A loose arrival keeps walking the approach and converges.
export const VIOLET_DOCK_D = 0.15;
export const VIOLET_DOCK_YAW = 0.3;
// Off-axis tolerance (rad) for a violet approach: past it the direct walk
// would clip a jamb on its final stretch, so the commit walks the approach
// cell on the corridor axis first (head-on) instead of grinding in
// diagonally — the same two-phase shape as a vertical leg, for geometry.
// ~29°: below it the nose graze stays inside the jamb tolerance and the
// straight push (plus the stall slide) threads cleanly; past it the mob
// realigns instead of mounting the muret.
export const VIOLET_ALIGN_T = 0.5;

// Datum gate behind the capture and the systematic note: every given
// world point stands at the mob's commit datum (a stepped trough or
// bank door is a level change — entry/flight business — never a flat
// 2-wide crossing). One read for both callers.
function cellsAtDatum(mob, points) {
  const datum = commitStanceCellY(mob);
  return points.every((p) => datumCellAt(mob, p.x, p.z) === datum);
}

function captureTwoWide(mob) {
  if (mob.lane || mob.passage) return false;
  const axis = snapCardinal(mob.yaw);
  // Liquid-blind reads: float-capable mobs thread water-filled mouths with
  // the same geometry as dry ones. Step mode afloat (datum support incl.
  // step up/down) so bank-level and sunken mouths draw; flanks read tall
  // afloat (a bank door cuts two high), single dry.
  const afloat = mobFloatDrive(mob);
  const cellFree = makeCellFree(mob, true, afloat), cellSolid = afloat ? makeCellSolidTall(mob) : makeCellSolid(mob);
  const fx = Math.sin(mob.yaw), fz = Math.cos(mob.yaw);
  const mcx = Math.floor(mob.pos.x), mcz = Math.floor(mob.pos.z);
  const [ax, az] = dirVec(axis);
  // Mouth underfoot or one cell ahead along the facing.
  for (const [cx, cz] of [[mcx, mcz], [mcx + ax, mcz + az]]) {
    const key = mouthKey(mob.dim ?? "over", cx, cz, axis, 2, cellFree, cellSolid);
    if (key == null) continue;
    const pair = mouthPairCells(cx, cz, axis, cellFree, cellSolid);
    const mx = (pair[0].x + pair[1].x) / 2 + 0.5, mz = (pair[0].z + pair[1].z) / 2 + 0.5;
    // Plan gate: a capture opens a crossing, so it only fires when the
    // crossing serves the planned path.
    if (mob.nav && !navOnPath(mob, mx, mz)) continue;
    const dx = mx - mob.pos.x, dz = mz - mob.pos.z;
    const dist = Math.hypot(dx, dz);
    if (dist > CAPTURE_R + 1e-9) continue;
    if (dist > 1e-9 && (dx * fx + dz * fz) / dist < CAPTURE_COS) continue;
    if (!segmentWalkable(mob, mob.pos.x, mob.pos.z, mx, mz)) continue;
    // Datum gate (cellsAtDatum): a capture is a flat crossing backstop —
    // a stepped mouth (trough descent, bank door) is entry/flight
    // business, never opened as a passage here.
    if (!cellsAtDatum(mob, [{ x: mx, z: mz }])) continue;
    // Same-mouth cooldown: the threaded mouth re-blocks while its timer
    // runs; any other mouth captures through.
    if ((mob.entryCoolT ?? 0) > 0 && key === mob.entryCoolKey) continue;
    if (!passageFree(key, mob)) continue;
    releasePassage(mob);
    passageClaims.set(key, mob);
    mob.passage = { kind: 2, axis, key, t: 0 };
    return true;
  }
  return false;
}

export function pickEntryTarget(entry, px, pz) {
  if (entry.kind === "one") return { x: entry.x, z: entry.z };
  // Nearest slot wins (ties fall to the middle, which any equidistant
  // point favours geometrically); deterministic, no draw consumed.
  const cands = [
    { x: entry.x, z: entry.z },
    { x: entry.ax, z: entry.az },
    { x: entry.bx2, z: entry.bz2 },
  ];
  let best = cands[0], bd = Infinity;
  for (const c of cands) {
    const d = (c.x - px) * (c.x - px) + (c.z - pz) * (c.z - pz);
    if (d < bd - 1e-9) { bd = d; best = c; }
  }
  return { x: best.x, z: best.z };
}

// The caller ticks `entryScanT` down every slice; this function only reads
// it. One attraction tick. Returns true while an entry (freshly latched or
// still walking) or a violet-less capture, false otherwise (nothing in
// range, cruising a true lane, same-mouth cooldown, refused draw far from
// any 2-wide, taken passage, or closed commit).
// One draw per scan until accept — no cooldown before the first accept, a
// mob that targets the hole keeps drawing every scan until it can go — so
// same seed, same target. ctx carries the mover's grounded context
// ({supported, floating, pickTarget}) for the arrival/backstop exit.
export function entryTick(mob, dt, rand = Math.random, ctx = {}) {
  const r = mob.roam;
  if (r?.entry) {
    // While a guided stall slide rides, roamStep never runs (the servo
    // owns those ticks) — tick the commit clock here so arrival/backstop
    // still close the commit. Lane-less walks tick it in roamStep. A ride
    // preempted by the liquid-column regime ticks here too: buoyancy owns
    // the motion while the commit waits, and arrival hands off to
    // rail/passage the tick the body reaches the slot.
    if (mob.lane || mob.liquid) r.t = (r.t ?? 0) + dt;
    const arrived = mob.target &&
      Math.hypot(r.target.x - mob.pos.x, r.target.z - mob.pos.z) < ARRIVE_D;
    // No span timeout into a backward decide: a commit walks until it
    // arrives (turning hole-ward, riding the wall on collisions, or
    // detouring via the approach cell when no wall is latchable). Only a
    // sealed hole (player edit mid-walk) ever reaches the backstop, which
    // exits forward — never back inside.
    const overdue = (r.t ?? 0) > ENTRY_TIMEOUT;
    // Give-up: the detour itself wedged — the commit is unworkable. Close
    // it with a re-draw cooldown so the mob walks on instead of grinding;
    // a later scan retries from a better spot. Arrival always wins over a
    // pending give-up (the hole got threaded anyway).
    if (!arrived && r.giveUp) {
      mob.roam = null;
      releasePassage(mob);
      const gl0 = mob.followLine;
      if (gl0 && gl0.guideKey) {
        gl0.guideKey = null; gl0.guideTx = null; gl0.guideTz = null;
      }
      mob.entryCoolT = ENTRY_COOL_T;
      if (r.passageKey != null) mob.entryCoolKey = r.passageKey;
      return false;
    }
    if (!arrived && !overdue) return true;
    // Two-phase violet, second leg: the approach cell is reached — face the
    // slot and step onto it (the dock-and-hop in the mover owns the hop for
    // step-up legs; step-down legs walk off and fall). The handoff always
    // needs the facing: pushing diagonally into the jambs wedges the nose
    // a stride later even when the body line walks. It fires centered on
    // the approach (VIOLET_DOCK_D); a loose arrival otherwise keeps walking
    // the approach and converges, and a stalled approach hands off anyway
    // when the frontal push walks from the wedge (the gated drive pivots
    // to face the slot before it pushes — grinding in place until the
    // timeout is never useful). A stall the push cannot walk keeps the
    // approach instead, so the stall path (re-approach, detour, give-up)
    // owns it. The handoff clears the detour and re-arms the stall. The
    // commit, claim and cooldowns survive.
    if (arrived && r.slotPend) {
      const s = r.slotPend;
      const pushYaw = Math.atan2(s.x - mob.pos.x, s.z - mob.pos.z);
      const nearOk = Math.hypot(r.target.x - mob.pos.x, r.target.z - mob.pos.z) < VIOLET_DOCK_D;
      const yawOk = Math.abs(normYaw(pushYaw - (r.axis ?? mob.yaw))) < VIOLET_DOCK_YAW;
      // A guided ride keeps the legacy loose handoff: its nose is
      // supposed to meet the wall (that contact erects the hole-ward
      // touch), so centering or pivoting away from it would starve the
      // erect. Free commits dock centered and facing instead, and only
      // hand off stalled when the next stride walks.
      const guided = mob.followLine != null && mob.followLine.guideKey != null && mob.followLine.guideKey === r.passageKey;
      if (guided) {
        r.slotPend = null;
        r.target = s; r.tgt = s; mob.target = s;
        r.heading = Math.atan2(s.x - mob.pos.x, s.z - mob.pos.z);
        r.detour = false; r.stallT = 0; r.latchTried = false; r.align = false;
        return true;
      }
      // One stride toward the slot, through the same nose-tolerant gate
      // the drive uses: only a walkable push earns the stall handoff —
      // handing off into a vetoed push would pivot in the graze, then
      // wedge right back where the re-approach already failed.
      const sup = ctx.supported ?? true, flt = ctx.floating ?? false;
      // Nose shrink at least the lip graze: a long snout's disc
      // touches the far bank past the slot while the body is still
      // entering it (the landing fit's own allowance, one contract).
      const pushGate = makeStepOk(mob, sup, flt, mob.nose.along, pushYaw, 0, 0, false, false, Math.max(SOFT_NOSE_GRACE, lipGraze(mob)));
      const step = Math.max(1e-4, (mob.speed ?? 0) * dt);
      const pushOk = pushGate(mob.pos.x + Math.sin(pushYaw) * step, mob.pos.z + Math.cos(pushYaw) * step);
      if (!(yawOk && (nearOk || ((r.stallT ?? 0) > ENTRY_STALL_T && pushOk)))) return true;
      r.slotPend = null;
      r.target = s; r.tgt = s; mob.target = s;
      r.heading = Math.atan2(s.x - mob.pos.x, s.z - mob.pos.z);
      r.detour = false; r.stallT = 0; r.latchTried = false;
      // Align-then-push: pivot in place to face the slot before taking a
      // step — turning while walking would sweep the long nose through
      // the jambs beside the hole. (Guided rides took the loose handoff
      // above, so they never align here.)
      r.align = Math.abs(normYaw(r.heading - mob.yaw)) > ALIGN_T;
      return true;
    }
    const exitAxis = snapCardinal(r.axis ?? r.heading ?? mob.yaw);
    const kind = r.passageKind ?? 1;
    mob.roam = null;
    releasePassage(mob);
    // Passage record: only 2-wide arrivals open a crossing state
    // (passageTick maintains it while the mouth holds); both widths thread
    // through the centered crossing commit below. A sealed-hole timeout
    // arms nothing: nothing gets threaded.
    if (arrived && kind === 2) {
      mob.passage = { kind, axis: exitAxis, key: r.passageKey ?? null, t: 0 };
    }
    // The guided ride (if any) goes plain: the hole is reached or given
    // up — steering unbiased from here on.
    const gl = mob.followLine;
    if (gl && gl.guideKey) {
      gl.guideKey = null; gl.guideTx = null; gl.guideTz = null;
    }
    // Arrival threads straight through along the corridor axis (centered
    // through-commit, both widths; the unified mouth exit below only
    // serves degenerate mouths with nothing walkable past them).
    if (!arrived) {
      mob.entryCoolT = ENTRY_COOL_T;
      if (r.passageKey != null) mob.entryCoolKey = r.passageKey;
    }
    if (arrived && r.axis != null) {
      // Thread first, 1-wide and 2-wide alike: a locked crossing commit
      // toward the visible end along the corridor axis, centered on the
      // slot just threaded (a line through the mob's own offset would
      // parade a parallel into the jamb instead of threading the hole).
      // 1-wide threads read smooth (no contact latch, no stuck re-pick,
      // no plan steer while threading — the span watchdog owns the only
      // release); 2-wide keeps its crossing lifecycle
      // (passageTick maintains it while the mouth holds). A degenerate
      // mouth (nothing walkable past it) falls back to the unified exit.
      // One draw, one keying: the thread arms the per-mouth cooldown so
      // the walk-out never re-draws the mouth just left — a live crossing
      // keys nothing, its leave will.
      const sx = r.target?.x ?? mob.pos.x, sz = r.target?.z ?? mob.pos.z;
      if (!installCrossing(mob, exitAxis, rand, sx, sz)) {
        exitMouth(mob, exitAxis, dt, ctx.supported ?? true, ctx.floating ?? false, rand, ctx.pickTarget, null, { kind });
        if (r.passageKey != null) mob.entryCoolKey = r.passageKey;
      } else {
        if (kind !== 2 && mob.roam) mob.roam.smooth = true;
        mob.entryCoolT = ENTRY_COOL_T;
        if (r.passageKey != null) mob.entryCoolKey = r.passageKey;
      }
    }
    return false;
  }
  // A true corridor lane (non-touch) never re-draws: the mob is already
  // inside, and its own mouth behind stays in range for the whole walk.
  if (mob.lane && mob.followLine?.touch !== true) return false;
  // A step commit owns its flight outright (the mirror of canStepDraw,
  // which already bars a yellow take under a live violet): no mouth
  // draw mid-flight — the flight walks the stepped geometry first and
  // the mouth draws normally once it releases at the far tread.
  if (isStepCommit(mob)) return false;
  // No fresh draws while the liquid regime owns motion: the in-flight
  // commit above is the only entry business afloat (a draw mid-column
  // would hijack the crossing toward a new mouth).
  if (mob.liquid) return false;
  // Post-threading cooldown is per mouth (entryCoolKey): a mob that just
  // threaded one walks away instead of instantly re-drawing it, while
  // neighbours stay drawable — the per-candidate gate below owns it, so no
  // global gate here.
  // Throttled area scan: the mover ticks this every 1/60 slice (dozens of
  // slices per frame at high V speed), but mouths barely move — one scan
  // per ENTRY_SCAN_T, draws excluded. The timer ticks down in the mover.
  if ((mob.entryScanT ?? 0) > 0) return false;
  mob.entryScanT = ENTRY_SCAN_T;
  // A touch ride owns its wall only behind the facing: a riding mob turns
  // into any hole ahead of it — nose-meets-wall reads head-on to the ride
  // axis, otherwise head-on to the facing is enough (the facing filter
  // below re-checks it for every pick). Mouths preempt
  // unconditionally (a corridor genuinely continuing takes over).
  // Wanderers and roam commits take both. Level-aware liquid-blind scan:
  // pattern rows (mouth, depth, flanks) read at each candidate floor
  // within the step windows around the commit datum, so bank-level, sunken
  // and tall-water mouths draw like dry ones; the open approach always
  // reads at the mob's own level (walk the approach first, then step).
  // Flanks read solid-only at the candidate floor — a bank door (+1, deck
  // plus wall) counts, open shores and lone stones never do. Non-capable
  // mobs keep the dry wall rule inside levelFreeAt.
  const cur = commitStanceCellY(mob);
  const up = effStepUp(mob), down = (mob.maxDrop ?? 1) + 1;
  const levels = [];
  for (let lv = cur - down; lv <= cur + up; lv++) levels.push(lv);
  const patFree = (bx, bz, lv) => levelFreeAt(mob, bx, bz, lv ?? cur);
  const patSolid = (bx, bz, lv) => levelSolidAt(mob, bx, bz, lv ?? cur);
  // Shore depth (floaters only): depth rows may stand a dry bank top one
  // above the pattern floor — the pool exit whose far side is a raised
  // rim. Wet mouths only (dry scans keep the strict rule, so staircases
  // never pass for mouths); the bank itself is dry ground, never water.
  const afloatDraw = mobFloatDrive(mob);
  const patDepth = (bx, bz, lv) => patFree(bx, bz, lv) ||
    (afloatDraw && levelBankAt(mob, bx, bz, (lv ?? cur) + 1));
  const found = findEntries(mob.pos.x, mob.pos.z, patFree, patSolid, { levels, approachLevel: cur, depthFree: patDepth });
  if (found.length === 0) return false;
  // Head-on only: a mouth behind the facing is never drawn — this is what
  // lets a mob walk out of a mouth instead of instantly turning back in
  // (plus the post-threading cooldown above): a mob still facing its hole
  // redraws every scan until it gets there.
  const fx = Math.sin(mob.yaw), fz = Math.cos(mob.yaw);
  const facing = found.filter((e) => (e.x - mob.pos.x) * fx + (e.z - mob.pos.z) * fz > 0);
  if (facing.length === 0) return false;
  // One deciding mob per passage: take the nearest free mouth (or pair),
  // else wait for a release — no draw, the next scan retries. Mouths
  // already underfoot never re-trigger, so an arrival never ping-pongs.
  // Reachability: the mouth must read reachable from the mob's side —
  // the aimed slot or the approach cell ahead of it (on the mob's travel
  // side, after the thin-hole axis flip-through) has to be straight-walkable.
  // A mouth across an uncrossable wall (pen fence between the mob and a
  // far-side slot) never draws, so mobs never grind violet against a
  // barrier they cannot thread — while a commit that only clips a jamb on
  // its final stretch still draws (the stall slide owns that last metre).
  // Blocked candidates simply fall through to the next facing one with no
  // draw consumed.
  const dim = mob.dim ?? "over";
  let pick = null, pickKey = null, target = null, sax = 0, saz = 1;
  for (const e of facing) {
    if (e.dist <= ARRIVE_D + 1e-9) continue;
    const key = passageKey(dim, e);
    // Same-mouth cooldown: the threaded mouth re-blocks while its timer
    // runs; any other mouth draws through. The held mouth (if any) never
    // re-draws either — the mob is already inside it.
    if ((mob.entryCoolT ?? 0) > 0 && key === mob.entryCoolKey) continue;
    if (key === mob.passage?.key) continue;
    if (!passageFree(key, mob)) continue;
    const slot = pickEntryTarget(e, mob.pos.x, mob.pos.z);
    // Plan gate: a mouth only draws when it serves the plan — its slot
    // lies on the remaining planned path. Without a plan every mouth
    // draws (the plain wander behaviour).
    if (mob.nav && !navOnPath(mob, slot.x, slot.z)) continue;
    // Oriented travel axis: corridor-ward, flipped through when the mob
    // stands past the mouth (thin holes match both ways — the discovery
    // order must never send the arrival back toward the mob's side). The
    // same axis below steers the commit and picks the mob-side approach.
    const [fax, faz] = dirVec(e.axis);
    let ax = fax, az = faz;
    if ((mob.pos.x - slot.x) * fax + (mob.pos.z - slot.z) * faz > 0) {
      ax = -fax; az = -faz;
    }
    const near = segmentWalkable(mob, mob.pos.x, mob.pos.z, slot.x, slot.z) ||
      segmentWalkable(mob, mob.pos.x, mob.pos.z, e.x - ax, e.z - az);
    if (!near) continue;
    // Somebody is coming out of it, or a crowd stands before it: another one.
    const here = { x: mob.pos.x, y: cur, z: mob.pos.z }, in0 = { x: slot.x, y: cur, z: slot.z };
    if (comingOut(mob, mob._tickPeers, [here, in0, { x: slot.x + ax * 5, y: cur, z: slot.z + az * 5 }])) continue;
    if (!mob.nav && crowding(mob, Math.atan2(slot.x - mob.pos.x, slot.z - mob.pos.z)) > 1) continue;
    pick = e; pickKey = key; target = slot; sax = ax; saz = az;
    break;
  }
  if (!pick) return captureTwoWide(mob);
  if (rand() >= ENTRY_P) {
    // Refused draw: the violet walk waits for the next scan, but a mob
    // already on top of a 2-wide is captured outright (see above).
    return captureTwoWide(mob);
  }
  // Two-phase violet for a leg the direct walk cannot honour: the slot
  // sits a step up or down from the datum (bank top, stair tread, sunken
  // water, submerged flight) with no walkable line to it — or the arrival
  // bearing runs off the corridor axis past VIOLET_ALIGN_T, so a direct
  // walk would clip a jamb on its final stretch (the oblique 1-wide miss
  // that used to mount the muret instead of threading it). Either way the
  // commit first walks an approach cell on the corridor axis (head-on),
  // then steps onto the slot from there — like a normal 1-wide turn-in
  // (with a step on top for vertical legs). Walkable head-on directs stay
  // single-phase (the dock-and-hop in the mover owns the hop from the
  // straight push — a detour would give the wall ride time to latch the
  // nose and parade past the mouth). Same rule 1-wide and 2-wide alike,
  // wet or dry; level head-on slots keep the direct single-phase walk.
  let commitTarget = target, slotPend = null;
  const curCell = commitStanceCellY(mob);
  const targetCell = datumCellAt(mob, target.x, target.z);
  const stepped = targetCell != null && targetCell !== curCell
    && !segmentWalkable(mob, mob.pos.x, mob.pos.z, target.x, target.z);
  const axisAng = Math.atan2(sax, saz);
  const bearAng = Math.atan2(target.x - mob.pos.x, target.z - mob.pos.z);
  const oblique = Math.abs(normYaw(bearAng - axisAng)) > VIOLET_ALIGN_T;
  // A direct line can read walkable for the body while the long snout
  // shaves a jamb on the way in — the push would grind the corner instead
  // of threading. Sniff the nose corridor too; a dirty direct upgrades to
  // a two-phase with room to straighten (same commit shape, no new rule).
  const directNoseDirty = !stepped && !oblique && !noseLineFree(mob, target.x, target.z);
  if (stepped || oblique || directNoseDirty) {
    // Approach points sit on the corridor axis on the mob's side. A free
    // arrival docks from 2 m out (then 3 m): an oblique arrival needs room
    // to straighten — pivoting to face the slot at 1 m sweeps the nose
    // through the jambs it just walked past, while at 2 m the pivot and
    // the final axial metres both read clean. A mob already riding a touch
    // line docks at 1 m instead: its ride walks the wall face, so only the
    // doorstep approach stays on the line — docking further out would walk
    // it off the ride past the mouth it should turn into. k=1 stays as the
    // last resort when nothing farther walks. An approach already underfoot
    // (inside the arrival radius) is no approach — the drive would read
    // it arrived and decide the commit away the same tick. Nothing
    // walkable keeps the direct commit — the stall path (axial
    // re-approach, then detour, then give-up) owns it.
    const kOrder = mob.followLine?.touch === true ? [1, 2, 3] : [2, 3, 1];
    for (const k of kOrder) {
      if (slotPend != null) break;
      const appr = { x: target.x - sax * k, z: target.z - saz * k };
      if (Math.hypot(appr.x - mob.pos.x, appr.z - mob.pos.z) < ARRIVE_D) continue;
      if (segmentWalkable(mob, mob.pos.x, mob.pos.z, appr.x, appr.z)) {
        commitTarget = appr; slotPend = target;
      }
    }
  }
  releasePassage(mob);
  passageClaims.set(pickKey, mob);
  // Entry commits outrank the contact lottery: a drawn mouth clears any
  // held entry/exit veto so the approach walk can thread water.
  if (mob.followLine?.touch === true) {
    // Pending guided slide: keep the line (no drop, no free pivot toward
    // the mouth) — the servo erects the hole-ward touch once the nose
    // meets the wall (tryGuidedErect). The commit clock still runs under
    // the ride, and arrival closes it outright.
    mob.followLine.guideKey = pickKey;
    mob.followLine.guideTx = commitTarget.x;
    mob.followLine.guideTz = commitTarget.z;
  } else {
    dropLane(mob);
    mob.followLine = null;
  }
  mob.turnHold = 0;
  mob.servoStall = 0;
  mob.stuckT = 0;
  const heading = Math.atan2(commitTarget.x - mob.pos.x, commitTarget.z - mob.pos.z);
  mob.target = commitTarget;
  mob.wanderT = NO_EXPIRY;
  mob.roam = {
    mode: "commit", heading, target: commitTarget, tgt: commitTarget,
    axis: Math.atan2(sax, saz), stallT: 0, passageKey: pickKey,
    passageKind: pick.kind === "two" ? 2 : 1,
    t: 0, span: roamSpan(rand), runT: 0, entry: true,
  };
  if (slotPend) mob.roam.slotPend = slotPend;
  return true;
}

// Nose-corridor check for a direct violet walk: the body segment may walk
// while the long snout shaves a jamb on the way in — sample the snout disc
// along the line at metric steps so no sliver hides between samples. A
// dirty direct upgrades to a two-phase with room to straighten (same
// commit shape, no new rule) instead of grinding the corner on the way
// through.
function noseLineFree(mob, tx, tz) {
  const dx = tx - mob.pos.x, dz = tz - mob.pos.z;
  const dist = Math.hypot(dx, dz);
  if (dist < 1e-9) return true;
  const yaw = Math.atan2(dx, dz);
  const n = Math.max(1, Math.ceil(dist / 0.2));
  for (let i = 1; i <= n; i++) {
    const bx = mob.pos.x + (dx * i) / n, bz = mob.pos.z + (dz * i) / n;
    const gx = bx + Math.sin(yaw) * mob.nose.along, gz = bz + Math.cos(yaw) * mob.nose.along;
    if (aabbIntersectsSolid(gx, mob.pos.y, gz, mob.nose.r, mob.h)) return false;
  }
  return true;
}

// Crossing stride toward the visible end of a passage axis, centered on
// the given origin (the slot just threaded — a line through the mob's
// current offset would parade a parallel into the jamb instead of
// threading the hole). Farthest walkable point along the axis (up to 6 m)
// whose whole segment walks — destination rules plus the segment, like
// strideTarget, but continuous (cell-snapped short targets can land inside
// arrival range and stall the crossing: arrival is positional, so the mob
// would decide on the spot). A centered line can fail where the exit needs
// a hop (wet mouth onto a bank: every far-bank point reads unwalkable to
// a swimmer) — then the mob's own line swims the mouth first (short water
// target, the hop leaves from there) instead of exiting sideways. Same
// commit shape as any roam stride. False when nothing beyond arrival range
// walks from either origin (caller leaves through the exit table).
function installCrossing(mob, axis, rand, ox = null, oz = null) {
  const dx = Math.sin(axis), dz = Math.cos(axis);
  const origins = ox == null && oz == null
    ? [[mob.pos.x, mob.pos.z]]
    : [[ox, oz], [mob.pos.x, mob.pos.z]];
  for (const [px, pz] of origins) {
    for (let d = 6.0; d >= 1.0; d -= 0.5) {
      const x = px + dx * d, z = pz + dz * d;
      if (Math.hypot(x - mob.pos.x, z - mob.pos.z) <= ARRIVE_D) continue;
      if (!segmentWalkable(mob, mob.pos.x, mob.pos.z, x, z)) continue;
      const t = { x, z };
      mob.target = t;
      mob.wanderT = NO_EXPIRY;
      mob.roam = {
        mode: "commit", heading: axis, target: t, tgt: t,
        t: 0, span: roamSpan(rand), runT: 0,
      };
      mob.stuckT = 0;
      return true;
    }
  }
  return false;
}

// Single close behind every 2-wide passage end (timeout, nose-blocked
// inside, leave): release the claim, arm the per-mouth cooldown keyed on
// the exact mouth.
function closePassage(mob, p) {
  mob.passage = null;
  releasePassage(mob);
  mob.entryCoolT = ENTRY_COOL_T;
  if (p.key != null) mob.entryCoolKey = p.key;
}

// Systematic crossing note: geometry-only 2-wide detection, independent of
// any violet commit. A mob standing in live 2-wide geometry with no passage
// opens one outright (no approach walk, no draw — it is already inside), so
// every threading reads orange and closes with cooldown at the leave (step
// commits never open one — passageTick gates the call), even
// lane owners (the servo keeps the lane, only the lifecycle is noted) and
// oblique walkers the head-on capture misses. Lifecycle-only: the mob keeps
// its own line (never hijacked onto a crossing commit), the note only owns
// the orange flag and the leave cooldown. Skips live claims entirely (no set,
// no check — threading mobs never steal a violet draw) but respects the
// same-mouth cooldown; entry commits own their own lifecycle and skip this.
// Deterministic, no rand stream.
// Returns true on open, false otherwise.
export function noteCrossing(mob) {
  if (mob.passage != null || mob.roam?.entry === true) return false;
  const cellFree = makeCellFree(mob, true), cellSolid = makeCellSolid(mob);
  const cx = Math.floor(mob.pos.x), cz = Math.floor(mob.pos.z);
  const dim = mob.dim ?? "over";
  const yawAxis = snapCardinal(mob.lane?.axis ?? mob.yaw);
  const axes = [yawAxis, ...CARDINALS.filter((a) => a !== yawAxis)];
  for (const axis of axes) {
    const pair = mouthPairCells(cx, cz, axis, cellFree, cellSolid);
    if (!pair) continue;
    // Datum gate (cellsAtDatum): a stepped trough/descent reads as
    // 2-wide geometry cell-wise but is a level change, not a crossing —
    // no note.
    if (!cellsAtDatum(mob, pair.map((c) => ({ x: c.x + 0.5, z: c.z + 0.5 })))) continue;
    const key = mouthCellKey(dim, 2, pair[0].x, pair[0].z, pair[1].x, pair[1].z);
    // Same-mouth cooldown: the threaded mouth re-blocks while its timer
    // runs (lets the vetoed mob walk out without re-threading orange);
    // any other mouth opens through.
    if ((mob.entryCoolT ?? 0) > 0 && key === mob.entryCoolKey) continue;
    mob.passage = { kind: 2, axis, key, t: 0, held: true, systematic: true };
    return true;
  }
  return false;
}

// Passage lifecycle for a 2-wide arrival: while the mouth holds the mob is
// inside — keep a forward crossing commit (never decide backward, never
// re-draw: no mouth matches in here and the facing filter covers the mouth
// behind). The first tick inside draws the unified exit (walls stand
// lateral here — the only spot a wall arm can latch): no lane, ride the
// drawn arm out or cross straight on; a lane already held keeps riding
// (never yanked by a draw). The thread paints orange over any ride until
// the leave. Once the mouth held and breaks the mob leaves: close plus
// cooldown, no draw (a walk that finished without ever holding is
// degenerate and leaves through the table at once). A sealed hole (player
// edit mid-crossing) times out the same way, with cooldown and no draw.
// Every close arms the cooldown, so a walk-out never re-draws the mouth
// behind. Runs in the mover tick right after entryTick.
export function passageTick(mob, dt, supported, floating, rand = Math.random, pickTarget) {
  const stepping = isStepCommit(mob);
  // Systematic note first: any threading without a passage (lane owners,
  // oblique walkers, capture misses) opens one — cooldown-gated, so a mob
  // walking out of its just-left mouth never re-threads orange. Never
  // mid-step: a note opened there would only freeze orange over the climb
  // and arm a phantom cooldown at its close.
  if (!stepping && mob.passage == null && mob.roam?.entry !== true) noteCrossing(mob);
  const p = mob.passage;
  if (p == null || p.kind !== 2 || mob.roam?.entry === true) return;
  // A step commit owns a stepped descent/ascent through the geometry:
  // the crossing machinery never draws or installs over it (the draw
  // sites below gate on `stepping`), but the lifecycle still closes
  // underneath it — timeout, lip flight, mouth leave — so no passage
  // record can freeze orange over a whole climb.
  p.t = (p.t ?? 0) + dt;
  if (p.t > ENTRY_TIMEOUT) {
    closePassage(mob, p);
    return;
  }
  // Lip yield: a clear flight along the crossing axis at the datum edge
  // is the flight owner's business (stairs.js lipFlight — the same rule
  // that takes a lane out at a stair head). Close the crossing here so
  // the pre-servo flight check in the mover installs yellow this same
  // tick instead of the passage holding the mob at the edge. Datum
  // pre-check first: flat crossings never pay the flight scan.
  if (p.held) {
    const lipAxis = snapCardinal(p.axis);
    const [lax, laz] = dirVec(lipAxis);
    if (datumCellAt(mob, mob.pos.x + lax, mob.pos.z + laz) !== commitStanceCellY(mob) &&
      lipFlight(mob, lipAxis)) {
      closePassage(mob, p);
      return;
    }
  }
  const axis = snapCardinal(p.axis);
  // Unified liquid-blind hold: float-capable mobs read water rows as free,
  // so a flooded 2-wide holds the same crossing as a dry one; flanks stay
  // solid-only either way.
  const holdFree = makeCellFree(mob, true);
  const mouth = isTwoWideMouth(Math.floor(mob.pos.x), Math.floor(mob.pos.z), axis, holdFree, makeCellSolid(mob));
  const r = mob.roam;
  const broken = r && r.mode && mob.target !== r.tgt;
  const arrivedC = r && r.mode === "commit" && mob.target &&
    Math.hypot(r.target.x - mob.pos.x, r.target.z - mob.pos.z) < ARRIVE_D;
  const expired = r && r.mode && mob.wanderT <= 0;
  const timedOut = r && r.mode && (r.t ?? 0) > (r.span ?? SPAN_MAX);
  const needsCommit = !r || !r.mode || broken || arrivedC || expired || timedOut || !mob.target;
  if (!mouth) {
    // Outside the 2-wide: leave once held (walked through it) — close plus
    // cooldown, no draw — or at once through the table when the crossing
    // walk finished without ever holding (degenerate mouth); otherwise keep
    // walking in on the current commit. Lane owners keep their ride (never
    // yanked by a draw).
    if (p.held || needsCommit) {
      if (!p.held && !stepping) {
        exitMouth(mob, axis, dt, supported, floating, rand, pickTarget, null, { kind: 2 });
      }
      closePassage(mob, p);
    }
    return;
  }
  if (!p.held) {
    p.held = true;
    // First tick inside: walls stand lateral by construction (the range test
    // would miss a centered body), so the draw runs close unconditionally.
    // Lane owners keep their ride (never yanked by a draw). The thread
    // paints orange over any ride until the leave.
    if (!mob.lane && !stepping) {
      exitMouth(mob, axis, dt, supported, floating, rand, pickTarget, null, { kind: 2, noSlide: true });
    }
    return;
  }
  if (mob.lane) return;
  // Systematic notes never steer: the mob threads on its own line (a room
  // interior matching the predicate must not hijack the wanderer onto a
  // crossing commit) — the note only owns orange + the leave cooldown.
  if (p.systematic === true) return;
  // A step commit drives its own line: no crossing install over it (the
  // lifecycle above still closes the passage at leave/timeout).
  if (stepping) return;
  if (needsCommit && !installCrossing(mob, axis, rand)) {
    // Nothing beyond arrival range walks (the end wall is at the nose):
    // close plus cooldown, no draw. The nose-blocked walk still latches
    // frontally through the natural contact path when it refuses nothing.
    closePassage(mob, p);
  }
}
