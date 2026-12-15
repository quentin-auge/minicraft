// Randomness inventory for mob locomotion (three-free): every draw in
// the movement code, named in one place. Two dedicated per-mob streams
// exist so their outcomes never reshuffle when ambient draws move:
//
//   mob.jrng      junction exits in 1-wide lanes (corridor.updateLane
//                 draw via mover.servoTick) — seeded once from the
//                 ambient rand on first use, then stable.
//   mob.stepRng   legacy field only: stair takes are deterministic
//                 since the flight-queue rework (stairs.maybeTakeStair
//                 draws nothing), but the field itself is kept — the
//                 carry reset inventory pins it as a survivor, and
//                 rigs may still preset it.
//
// Everything else draws from the ambient per-mob rand injected by
// farm.js (mulberry32 seeded per mob): roam wind shuffle + stride
// spans (roam.js decide/roamSpan), wall-contact latch coin 50/50
// (roam.js latchTouchWall/latchFlankTouch), mouth-exit arm table
// (roam.js exitMouth/freeRoamExit), entry accept roll per scan
// (entry.js ENTRY_P), wander target picks (step.js strideTarget via
// the farm picker), and spawn placement. Tests pre-seed jrng/stepRng
// directly; mobStream respects a preset stream exactly like the old
// lazy `?? spawnRng(rand)` reads did.
import { spawnRng } from "./step.js";

// The mob's named stream, created lazily from the ambient rand on
// first use (one ambient draw seeds it, as before).
export function mobStream(mob, field, rand) {
  return mob[field] ?? (mob[field] = spawnRng(rand));
}
