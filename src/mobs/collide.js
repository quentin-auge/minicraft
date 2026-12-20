// Collision anatomy (three-free, pure): the nose reach ahead of the body
// centre (snout protrusion + nose radius) — the single anatomy number every
// forward distance consumes. Per mob, so long-snouted species inherit
// correct lookahead with no magic constants. No imports (no cycles by
// construction): noseReach reads plain mob fields.
export function noseReach(mob) { return mob.nose.along + mob.nose.r; }

// Vertical conflict volume of a body: [feet, head] normally; a step
// commit widens it to the whole stance→landing span (the step height
// Δ = stepY − pos.y, any magnitude — the arc flies through every
// level between), a live hop widens it to its arc span. Two peers
// conflict vertically iff their volumes overlap — the 3D form of the
// old |Δy| ≤ SEP_Y point test, which missed step commits entirely
// (a violet never saw a red rail exiting a lane one step up).
export const STEP_VOL_CLEARANCE = 0.35;
export function mobVolumeY(mob) {
  const h = mob.h ?? 1;
  let lo = mob.pos.y, hi = mob.pos.y + h;
  const st = mob.roam;
  if (st?.step === true && st.stepY != null) {
    lo = Math.min(lo, st.stepY);
    hi = Math.max(hi, st.stepY + h + STEP_VOL_CLEARANCE);
  }
  if (mob.hop) {
    const fy = mob.hop.fromY ?? mob.pos.y;
    lo = Math.min(lo, Math.min(fy, mob.hop.toY));
    hi = Math.max(hi, Math.max(fy, mob.hop.toY) + h + STEP_VOL_CLEARANCE);
  }
  return [lo, hi];
}
export function peerYOverlap(a, b) {
  const va = mobVolumeY(a), vb = mobVolumeY(b);
  return va[0] < vb[1] && vb[0] < va[1];
}
// Probe pose (feet at y) against a peer: the pose body interval
// against the peer's full commit volume. The probe's own commit
// span is NOT unioned in — a sample still on the takeoff tread
// must not be blocked by a peer standing on the landing tread
// below (its volume is the peer's business when roles reverse).
export function probeYOverlap(mob, y, peer) {
  const ov = mobVolumeY(peer);
  return y < ov[1] && ov[0] < y + (mob.h ?? 1);
}

export const SEP_GAP = 0.1;
export const CROSS_BUDGET = 0.15;
export const PASS_OFF = 0.26;
export const PASS_BUDGET = 0.5;
export const WALL_ALLOW = 0.1;

// Body parts, in the order the circle pairs walk them.
export const PART_CORE = 0, PART_NOSE = 1, PART_TAIL = 2;
// Radius of one body part.
export function partRadius(mob, part) {
  return part === PART_CORE ? mob.hw : part === PART_NOSE ? mob.nose.r : mob.tail.r;
}

// Worst circle-pair penetration between a body posed at (ax, az) with the
// given yaw-oriented circles and mob b's live body circles: null when
// clear. Lets the step gate test a candidate position without moving
// anything. Exported for the group planner (forecast.js), which poses
// trajectory samples through the same math. i/j feed the deterministic
// coincident-center fallback.
//
// `parts`, when given, collects each part-pair's own worst penetration
// (indexed PART_* * 3 + PART_*): a head sweeping past a core is a
// different event from two cores merging, so the narrow corridor gate
// budgets them apart.
export function worstPairPenAt(ax, az, asx, asz, ahw, anose, atail, b, i, j, parts = null) {
  const bsx = Math.sin(b.yaw), bsz = Math.cos(b.yaw);
  let wPen = 0, wNx = 0, wNz = 0, wD = 0, wNeed = 0;
  for (let ai = 0; ai < 3; ai++) {
    const aa = ai === 0 ? 0 : ai === 1 ? anose.along : atail.along;
    const ar = ai === 0 ? ahw : ai === 1 ? anose.r : atail.r;
    const cx = ax + asx * aa, cz = az + asz * aa;
    for (let bi = 0; bi < 3; bi++) {
      const ba = bi === 0 ? 0 : bi === 1 ? b.nose.along : b.tail.along;
      const br = bi === 0 ? b.hw : bi === 1 ? b.nose.r : b.tail.r;
      const ox = cx - (b.pos.x + bsx * ba), oz = cz - (b.pos.z + bsz * ba);
      const need = ar + br + SEP_GAP;
      const d2 = ox * ox + oz * oz;
      if (d2 >= need * need) continue;
      // Coincident centers have no normal: deterministic fallback
      // direction from the pair indices (recomputed next tick, so
      // any axis unstacks exact overlaps instead of skipping them).
      if (d2 < 1e-8) {
        const fa = (i * 2.39996 + j * 1.2345) % (Math.PI * 2);
        if (parts && need > parts[ai * 3 + bi]) parts[ai * 3 + bi] = need;
        if (need > wPen) { wPen = need; wNx = Math.sin(fa); wNz = Math.cos(fa); wD = 0; wNeed = need; }
        continue;
      }
      const d = Math.sqrt(d2), pen = need - d;
      if (parts && pen > parts[ai * 3 + bi]) parts[ai * 3 + bi] = pen;
      if (pen > wPen) { wPen = pen; wNx = ox / d; wNz = oz / d; wD = d; wNeed = need; }
    }
  }
  return wPen <= 0 ? null : { pen: wPen, nx: wNx, nz: wNz, d: wD, need: wNeed };
}
