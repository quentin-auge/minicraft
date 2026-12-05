// Player physics: walk, sprint, jump (hold for higher), autojump on
// 1-block steps, swimming, and hold-jump rebound off water.
// Dropped from master: jump streak speed boost, grapple, fly, mob collision.
import * as THREE from "three";
import { isLiquid } from "../core/blocks.js";
import { isUp, isDown, isLeft, isRight, isJump, isSprint } from "./keys.js";
import { dragAir, steerAir, clampFall, gravityAt, KNOCK_DECAY, knockCutoff } from "../core/launch.js";
import { floatTargetY, floatVelY, dampFloatEntryVelY } from "../core/floatability.js";
import { getBlock, isSolid, colLiqTop, colTopIdx, dim } from "../core/store.js";
import { dimSpec, dimHasMoon } from "../world/dimensions.js";
import { MOON_MIN_Y } from "../world/moon.js";
import { anyBodyAlive } from "../world/planets.js";
const noBodyAlive = () => !anyBodyAlive();
import { STAR_PLATFORM_R, starRidePin, starRevolve } from "../world/dress.js";

export const PLAYER_HW = 0.3;
export const PLAYER_H = 1.8;
export const EYE = 1.62;
export const WALK = 4.4;
export const SPRINT = 7.2;
export const JUMP_MIN = 8.2;
export const JUMP_HOLD_TIME = 0.7;
export const JUMP_THRUST = 45;
export const JUMP_RAMP = 0.25;
export const JUMP_BOOST_ACCEL = 40;
export const JUMP_BOOST_TIME = 0.15;
export const JUMP_BUFFER = 0.2;
export const STEP_SPEED = 9.5;
export const STEP_UP = 12;
export const STEP_UP_EASE = 0.03;
export const STEP_UP_MIN = 4;
const SWIM_SPEED = 4.2;
// Passive float depth: feet rest this far below the liquid surface, so two
// stacked liquids read +1 on the integer HUD (exact -1.0 would sit on the
// block boundary and flicker the readout).
const SWIM_SUBMERGE = 0.95;
const HOOK_SWIM_LIFT = 1.5;
const FREE_SWIM_AXES = ["y", "x", "z"];

export const pos = new THREE.Vector3(0, 20, 0);
export const vel = new THREE.Vector3();
// Shared body handle: movement modes (walk/swim, fly, hooks) all move the
// same player vectors through the axis movers below.
export const playerBody = { pos, vel };
export let yaw = 0;
export let pitch = 0;
export function setYaw(v) { yaw = v; }
export function setPitch(v) { pitch = v; }
export let onGround = false;
export function setOnGround(v) { onGround = v; }

// Mid-jump flag for the takeoff gate: true while a jump arc is live (the
// jump impulse fired and the feet have not touched ground since). Water
// entries and knockback are not jumps — knockVel never sets an origin.
export function jumpingNow() {
  return jumpOriginY !== null && !onGround && !headInWater();
}

// Ghost pass: a movement mode (hook pull-through, future mob phases) can
// exempt cells from collision without touching the voxel store. Ground
// support scans keep using isSolid; only the axis movers consult this.
let ghostPass = null;
export function setGhostPass(fn) { ghostPass = fn; }
// Fly-step allowlist: fly mode lifts onto the blocking cell only when this
// answers true for it (wired by main.js to live portal sills, so plain
// ledges never step). Unset denies every step.
let flyStepAllow = null;
export function setFlyStepAllow(fn) { flyStepAllow = fn; }
// Extra solid: a vehicle (the flying rocket hull, outside the voxel store)
// reports its live cells here so every axis mover collides with them.
let extraSolid = null;
export function setExtraSolid(fn) { extraSolid = fn; }
function solidForMove(bx, by, bz) {
  return (isSolid(bx, by, bz) || (extraSolid ? extraSolid(bx, by, bz) : false)) &&
    !(ghostPass && ghostPass(bx, by, bz));
}

let stepDown = false;
let wasOnGround = false;
let stepUp = false;
let stepUpClearY = 0;
let stepFromWater = false;
let wasInWater = false;
let airT = 0;
// Thrown arcs need no state: grapple flings, mega launches, and fly exits
// are all just initial velocities — steering preserves them with input, the
// shared mob bleed settles them without. Mobs read the same gravity and
// bleed through core/launch.js, so both bodies fall identically.
let jumpBuffer = 0;
let jumpOriginY = null;
let jumpPeakY = null;
let jumpHoldContinuous = false;
let lastSpaceDownY = null;
let prevSpace = false;

export const keys = {};

// Knockback impulse shared by every movement mode: blasts add to it, each
// frame applies it on top of the mode's own velocity, then it decays at the
// shared KNOCK_DECAY — a passive impulse travels v0 / KNOCK_DECAY blocks,
// so blast code calibrates its initial speed as travel distance x
// KNOCK_DECAY. Walk mode keeps its direct vel.set path (unchanged feel);
// fly mode, which overwrites vel every frame, reads the impulse through
// here instead. Leaving fly sheds a pending impulse by design.
export const knockVel = new THREE.Vector3();
// Peak impulse since the last settle: the kill floor scales with it, so
// big-pool punches die below a share of their own peak while small pools
// keep the fixed floor.
let knockPeak = 0;
export function addPlayerKnockback(x, y, z) {
  knockVel.x += x;
  knockVel.y += y;
  knockVel.z += z;
  const m = knockVel.length();
  if (m > knockPeak) knockPeak = m;
}
export function tickKnockback(dt) {
  const k = Math.exp(-KNOCK_DECAY * dt);
  knockVel.multiplyScalar(k);
  if (knockVel.lengthSq() < knockCutoff(knockPeak) ** 2) {
    knockVel.set(0, 0, 0);
    knockPeak = 0;
  }
}

// Spawn selection lives in the active dimension's spec (`DIMENSIONS`:
// pure voxel search over finished world data); here the pick is applied to
// the player body. Pitch resets so respawns and regens never inherit the
// old look angle.
export function spawnPlayer() {
  const s = dimSpec(dim).findSpawn();
  pos.set(s.x + 0.5, s.y + 1.01, s.z + 0.5);
  setYaw(s.yaw);
  setPitch(0);
  vel.set(0, 0, 0);
  knockVel.set(0, 0, 0);
  knockPeak = 0;
  onGround = false;
  stepDown = false;
  stepUp = false;
}

export function headInWater() {
  return headInWaterAt(pos.x, pos.y, pos.z);
}

// Body-span liquid test at a candidate feet position, backing headInWater
// (whole body column counts, so a chin above the surface still reads wet).
export function headInWaterAt(x, y, z) {
  const y0 = Math.floor(y + 0.01);
  const y1 = Math.floor(y + PLAYER_H - 0.01);
  for (let cy = y0; cy <= y1; cy++)
    for (let bx = Math.floor(x - PLAYER_HW); bx <= Math.floor(x + PLAYER_HW); bx++)
      for (let bz = Math.floor(z - PLAYER_HW); bz <= Math.floor(z + PLAYER_HW); bz++) {
        if (isLiquid(getBlock(bx, cy, bz))) return true;
      }
  return false;
}

// Camera-cell liquid checks for the held-grapple swim. eyeInWater accepts a
// move outright; otherwise only non-ascending moves pass, so the eye fills
// the top liquid cell but never rises into the air above. eyeDeepInWater
// marks the free zone: the eye is in the second submerged cell or deeper
// (the cell above it is liquid too).
export function eyeInWater() {
  const ex = Math.floor(pos.x), ey = Math.floor(pos.y + EYE), ez = Math.floor(pos.z);
  return isLiquid(getBlock(ex, ey, ez));
}

export function eyeDeepInWater() {
  const ex = Math.floor(pos.x), ey = Math.floor(pos.y + EYE), ez = Math.floor(pos.z);
  return isLiquid(getBlock(ex, ey, ez)) && isLiquid(getBlock(ex, ey + 1, ez));
}

function waterSurfaceTop() {
  // O(1) per column via the liquid-top index: no scan, so swimming beside a
  // tall build costs the same as open water.
  let top = -Infinity;
  for (let bx = Math.floor(pos.x - PLAYER_HW); bx <= Math.floor(pos.x + PLAYER_HW); bx++)
    for (let bz = Math.floor(pos.z - PLAYER_HW); bz <= Math.floor(pos.z + PLAYER_HW); bz++) {
      const lt = colLiqTop[dim].get(colTopIdx(bx, bz));
      if (lt === undefined) continue;
      if (lt + 1 > top) top = lt + 1;
    }
  return top;
}

function tryStep(bx, by, bz) {
  if (stepDown) return false;
  if (!stepFromWater) {
    if (!onGround) return false;
    if (by !== Math.floor(pos.y)) return false;
    if (solidForMove(bx, by + 1, bz)) return false;
    stepUp = true;
    stepUpClearY = by + 1;
    vel.y = STEP_UP;
  } else {
    const fy = Math.floor(pos.y);
    if (by !== fy && by !== fy + 1) return false;
    if (solidForMove(bx, by + 1, bz)) return false;
    stepUp = true;
    stepUpClearY = by + 1;
    vel.y = STEP_UP;
  }
  onGround = false;
  stepDown = false;
  return true;
}

// Fly 1-block step-up: unlike walk's multi-frame glide (tryStep + stepUp
// state, driven by updatePlayer), fly overwrites vel every frame, so the
// lift is instant. Only blockers at most 1 above the feet qualify, the full
// body span must be free at the lifted height (no popping through ceilings
// or wide walls), the blocking cell must pass the fly-step allowlist (live
// portal sills), and the advanced horizontal position is kept.
function tryFlyStep(body, bx, by, bz) {
  if (!flyStepAllow || !flyStepAllow(bx, by, bz)) return false;
  const lift = by + 1 - body.pos.y;
  if (lift <= 0 || lift > 1.001) return false;
  const targetY = by + 1 + 0.001;
  for (let bx = Math.floor(body.pos.x - PLAYER_HW); bx <= Math.floor(body.pos.x + PLAYER_HW); bx++)
    for (let bz = Math.floor(body.pos.z - PLAYER_HW); bz <= Math.floor(body.pos.z + PLAYER_HW); bz++)
      for (let y = Math.floor(targetY); y <= Math.floor(targetY + PLAYER_H); y++)
        if (solidForMove(bx, y, bz)) return false;
  body.pos.y = targetY;
  return true;
}

function moveAxisXStep(dx, body = playerBody, step = true, flyStep = false) {
  body.pos.x += dx;
  if (dx === 0) return false;
  const dir = dx > 0 ? 1 : -1;
  const edge = dir > 0 ? body.pos.x + PLAYER_HW : body.pos.x - PLAYER_HW;
  const cellX = Math.floor(edge);
  for (let by = Math.floor(body.pos.y + PLAYER_H); by >= Math.floor(body.pos.y); by--)
    for (let bz = Math.floor(body.pos.z - PLAYER_HW); bz <= Math.floor(body.pos.z + PLAYER_HW); bz++) {
      if (!solidForMove(cellX, by, bz)) continue;
      if (dir > 0 && edge > cellX) {
        if (step) { if (!tryStep(cellX, by, bz)) body.vel.x = 0; }
        else if (flyStep) { if (!tryFlyStep(body, cellX, by, bz)) { body.vel.x = 0; } else return true; }
        else body.vel.x = 0;
        body.pos.x = cellX - PLAYER_HW - 0.001; return false;
      }
      if (dir < 0 && edge < cellX + 0.999) {
        if (step) { if (!tryStep(cellX, by, bz)) body.vel.x = 0; }
        else if (flyStep) { if (!tryFlyStep(body, cellX, by, bz)) { body.vel.x = 0; } else return true; }
        else body.vel.x = 0;
        body.pos.x = cellX + 1 + PLAYER_HW + 0.001; return false;
      }
    }
  return false;
}

function moveAxisX(dx, body = playerBody, step = true, flyStep = false) {
  // Substepped like Y (0.5 blocks): combined fly + blast speeds peak near
  // 60 blocks/s, so a single frame can span several cells — one edge test
  // at the final position would jump thin walls. Single substep at
  // walk/fly speeds.
  const n = Math.max(1, Math.ceil(Math.abs(dx) / 0.5));
  const s = dx / n;
  for (let i = 0; i < n; i++) {
    moveAxisXStep(s, body, step, flyStep);
    if (body.vel.x === 0) break;
  }
}

function moveAxisZStep(dz, body = playerBody, step = true, flyStep = false) {
  body.pos.z += dz;
  if (dz === 0) return false;
  const dir = dz > 0 ? 1 : -1;
  const edge = dir > 0 ? body.pos.z + PLAYER_HW : body.pos.z - PLAYER_HW;
  const cellZ = Math.floor(edge);
  for (let by = Math.floor(body.pos.y + PLAYER_H); by >= Math.floor(body.pos.y); by--)
    for (let bx = Math.floor(body.pos.x - PLAYER_HW); bx <= Math.floor(body.pos.x + PLAYER_HW); bx++) {
      if (!solidForMove(bx, by, cellZ)) continue;
      if (dir > 0 && edge > cellZ) {
        if (step) { if (!tryStep(bx, by, cellZ)) body.vel.z = 0; }
        else if (flyStep) { if (!tryFlyStep(body, bx, by, cellZ)) { body.vel.z = 0; } else return true; }
        else body.vel.z = 0;
        body.pos.z = cellZ - PLAYER_HW - 0.001; return false;
      }
      if (dir < 0 && edge < cellZ + 0.999) {
        if (step) { if (!tryStep(bx, by, cellZ)) body.vel.z = 0; }
        else if (flyStep) { if (!tryFlyStep(body, bx, by, cellZ)) { body.vel.z = 0; } else return true; }
        else body.vel.z = 0;
        body.pos.z = cellZ + 1 + PLAYER_HW + 0.001; return false;
      }
    }
  return false;
}

function moveAxisZ(dz, body = playerBody, step = true, flyStep = false) {
  // Same 0.5 substep as X (see above): one edge test per frame tunnels at
  // blast-knockback speeds.
  const n = Math.max(1, Math.ceil(Math.abs(dz) / 0.5));
  const s = dz / n;
  for (let i = 0; i < n; i++) {
    moveAxisZStep(s, body, step, flyStep);
    if (body.vel.z === 0) break;
  }
}

function moveAxisYStep(dy, body = playerBody, step = true) {
  body.pos.y += dy;
  if (step) onGround = false;
  const top = body.pos.y + PLAYER_H, feet = body.pos.y;
  for (let bx = Math.floor(body.pos.x - PLAYER_HW); bx <= Math.floor(body.pos.x + PLAYER_HW); bx++)
    for (let bz = Math.floor(body.pos.z - PLAYER_HW); bz <= Math.floor(body.pos.z + PLAYER_HW); bz++) {
      if (body.vel.y > 0 && solidForMove(bx, Math.floor(top), bz) && top > Math.floor(top)) {
        body.pos.y = Math.floor(top) - PLAYER_H - 0.001; body.vel.y = 0; return;
      }
      if (body.vel.y <= 0 && solidForMove(bx, Math.floor(feet), bz)) {
        body.pos.y = Math.floor(feet) + 1 + 0.001; body.vel.y = 0;
        if (step) { onGround = true; stepDown = false; stepUp = false; }
        return;
      }
    }
  if (!step) return;
  if (vel.y < 0 && wasOnGround && !stepDown) {
    const fy = Math.floor(pos.y) - 1;
    for (let bx = Math.floor(pos.x - PLAYER_HW); bx <= Math.floor(pos.x + PLAYER_HW) && !stepDown; bx++)
      for (let bz = Math.floor(pos.z - PLAYER_HW); bz <= Math.floor(pos.z + PLAYER_HW); bz++)
        if (isSolid(bx, fy, bz)) { stepDown = true; break; }
  }
  if (stepDown) {
    const fy = Math.floor(pos.y) - 1;
    let supp = false;
    for (let bx = Math.floor(pos.x - PLAYER_HW); bx <= Math.floor(pos.x + PLAYER_HW) && !supp; bx++)
      for (let bz = Math.floor(pos.z - PLAYER_HW); bz <= Math.floor(pos.z + PLAYER_HW); bz++)
        if (isSolid(bx, fy, bz)) supp = true;
    if (!supp) stepDown = false;
  }
}

function moveAxisY(dy, body = playerBody, step = true) {
  const n = Math.max(1, Math.ceil(Math.abs(dy) / 0.5));
  const s = dy / n;
  for (let i = 0; i < n; i++) {
    moveAxisYStep(s, body, step);
    if ((step && onGround) || body.vel.y === 0) break;
  }
}

function collide(dt) {
  collideBody(dt, playerBody, true);
}

// Shared mover: every movement mode integrates through the same axis
// collision. step=false disables auto-step and ground bookkeeping (fly,
// hooks); flyStep=true re-enables a 1-block instant lift on horizontal
// impact, gated per blocking cell by the fly-step allowlist, without the
// walk ground bookkeeping. The body is always the player's { pos, vel }.
export function collideBody(dt, body, step, flyStep = false) {
  moveAxisY(body.vel.y * dt, body, step);
  moveAxisX(body.vel.x * dt, body, step, flyStep);
  moveAxisZ(body.vel.z * dt, body, step, flyStep);
}

const _fwd = new THREE.Vector3();
const _right = new THREE.Vector3();
const _move = new THREE.Vector3();

// Shared WASD→_move mapping, raw and unscaled (callers normalize): W/S
// ride the look direction — pitch-aware for air/fly/swim, flat for ground
// so looking down never slows walking — while A/D always strafe
// horizontal. One mapping, every mover reads the same input.
function readKeysMove(pitchAware) {
  if (pitchAware) {
    const cp = Math.cos(pitch);
    _fwd.set(-Math.sin(yaw) * cp, Math.sin(pitch), -Math.cos(yaw) * cp);
  } else {
    _fwd.set(-Math.sin(yaw), 0, -Math.cos(yaw));
  }
  _right.set(Math.cos(yaw), 0, -Math.sin(yaw));
  _move.set(0, 0, 0);
  if (isUp(keys)) _move.add(_fwd);
  if (isDown(keys)) _move.sub(_fwd);
  if (isRight(keys)) _move.add(_right);
  if (isLeft(keys)) _move.sub(_right);
}

// Shared look-relative thrust used by Fly and the held-grapple free swim.
// Returns the pre-knockback thrust so the swim can tell idle float from
// deliberate vertical input.
function setLookThrust(speed, sprintSpeed) {
  readKeysMove(true);
  const sprint = isSprint(keys);
  if (_move.lengthSq() > 0) _move.normalize().multiplyScalar(sprint ? sprintSpeed : speed);
  vel.set(_move.x, _move.y, _move.z);
  // Blast knockback rides on top of the thrust and decays away.
  vel.add(knockVel);
  return _move;
}

// Free-flight mover (Fly): look-relative thrust through the shared axis
// movers with a 1-block instant step-up onto live portal sills.
export function thrustMove(dt, speed, sprintSpeed, flyStep = false) {
  setLookThrust(speed, sprintSpeed);
  collideBody(dt, playerBody, false, flyStep);
}

// Held-grapple swim underwater: same look-relative thrust, but the eye is
// forced back under the liquid and then kept there — the camera fills the
// top liquid cell at most, never the air above. A dry eye sinks until it
// submerges (upward intent stays inert: no exit while held); a wet eye in
// the top cell floats with no vertical thrust, while deliberate dive/climb
// thrust is preserved. Deeper cells swim neutrally. Axes are moved one at a
// time so the body slides along the surface/boundary instead of sticking;
// any axis move raising a dry eye is reverted.
export function updateFreeSwim(dt) {
  const thrust = setLookThrust(SWIM_SPEED, SPRINT);
  const eyeWet = eyeInWater();
  const surfaceCell = eyeWet && !eyeDeepInWater();
  if (surfaceCell && Math.abs(thrust.y) < 1e-9) vel.y = HOOK_SWIM_LIFT + knockVel.y;
  else if (!eyeWet && thrust.y <= 1e-9) vel.y = -HOOK_SWIM_LIFT + knockVel.y;
  const vx = vel.x, vy = vel.y, vz = vel.z;
  let nx = 0, ny = 0, nz = 0;
  for (const axis of FREE_SWIM_AXES) {
    const px = pos.x, py = pos.y, pz = pos.z;
    const ey0 = pos.y + EYE;
    vel.set(axis === "x" ? vx : 0, axis === "y" ? vy : 0, axis === "z" ? vz : 0);
    collideBody(dt, playerBody, false);
    const moved = axis === "x" ? vel.x : axis === "y" ? vel.y : vel.z;
    if (eyeInWater() || pos.y + EYE <= ey0 + 1e-9) {
      if (axis === "x") nx = moved;
      else if (axis === "y") ny = moved;
      else nz = moved;
    } else {
      pos.set(px, py, pz);
    }
  }
  vel.set(nx, ny, nz);
  onGround = false;
}

export function updatePlayer(dt) {
  // One sky, one gravity: the low-g rule near the Moon and above is shared
  // with mobs (core/launch.js gravityAt). Dies with the last body: no
  // celestial blocks left anywhere, no low-g.
  const G = gravityAt(dimHasMoon(dim), noBodyAlive, pos.y, MOON_MIN_Y);
  readKeysMove(false);
  const sprintKey = isSprint(keys);

  let inWater = headInWater();
  const enteredWater = inWater && !wasInWater;
  const spaceNow = isJump(keys);
  const spaceJustPressed = spaceNow && !prevSpace;
  const spaceJustReleased = !spaceNow && prevSpace;
  jumpBuffer = Math.max(0, jumpBuffer - dt);
  if (spaceJustPressed) {
    jumpBuffer = Math.max(jumpBuffer, JUMP_BUFFER + dt);
    lastSpaceDownY = pos.y;
    if (!onGround && !inWater) {
      jumpPeakY = pos.y;
      if (jumpOriginY === null) jumpOriginY = pos.y;
      jumpHoldContinuous = true;
    }
  }
  if (spaceJustReleased && vel.y > 0 && !onGround) { vel.y *= 0.45; airT = JUMP_HOLD_TIME; }
  prevSpace = spaceNow;
  if (!onGround && !spaceNow) jumpHoldContinuous = false;
  if (onGround) { jumpOriginY = null; jumpPeakY = null; if (!spaceNow) jumpHoldContinuous = false; }
  if (jumpOriginY !== null && !onGround) jumpPeakY = Math.max(jumpPeakY, pos.y);

  // Rebound: jumping toward water while holding jump bounces back out to the
  // height the jump started from.
  let bounced = false;
  if (enteredWater && spaceNow && (jumpOriginY !== null || lastSpaceDownY !== null)) {
    const surface = waterSurfaceTop();
    let liquid = false;
    for (let bx = Math.floor(pos.x - PLAYER_HW); bx <= Math.floor(pos.x + PLAYER_HW); bx++)
      for (let bz = Math.floor(pos.z - PLAYER_HW); bz <= Math.floor(pos.z + PLAYER_HW); bz++) {
        if (isLiquid(getBlock(bx, surface - 1, bz))) liquid = true;
      }
    if (liquid && surface !== -Infinity) {
      let target = null;
      if (jumpHoldContinuous && jumpPeakY !== null) target = jumpPeakY;
      else if (lastSpaceDownY !== null) target = lastSpaceDownY;
      else target = jumpOriginY;
      if (target !== null && pos.y < target - 0.5) {
        const delta = target - (surface + 0.1);
        if (delta > 0) {
          vel.y = Math.sqrt(2 * G * delta);
          if (sprintKey) {
            if (_move.lengthSq() > 0) {
              const mn = _move.clone().normalize().multiplyScalar(SPRINT * 2);
              vel.x = mn.x; vel.z = mn.z;
            } else { vel.x *= 2; vel.z *= 2; }
          }
          airT = JUMP_HOLD_TIME;
          pos.y = surface + 0.1;
          inWater = false;
          wasInWater = false;
          onGround = false;
          stepUp = false; stepDown = false; stepFromWater = false;
          bounced = true;
        }
      }
    }
  }
  if (!bounced) {
    if (inWater && !wasInWater && vel.y < 0) vel.y = dampFloatEntryVelY(vel.y);
    wasInWater = inWater;
  }

  if (bounced) {
    // Ballistic rebound arc; steering below applies.
  } else if (inWater) {
    stepDown = false;
    stepFromWater = true;
    const speed = (sprintKey && _move.lengthSq() > 0) ? SPRINT : SWIM_SPEED;
    if (_move.lengthSq() > 0) _move.normalize().multiplyScalar(speed);
    vel.x += (_move.x - vel.x) * Math.min(1, dt * 8);
    vel.z += (_move.z - vel.z) * Math.min(1, dt * 8);
    if (stepUp) {
      const glide = Math.max(STEP_UP_MIN, Math.min(STEP_UP, (stepUpClearY - pos.y) / STEP_UP_EASE));
      vel.y = glide;
      if (pos.y + glide * dt >= stepUpClearY) {
        pos.y = stepUpClearY;
        vel.y = 0;
        stepUp = false;
        onGround = true;
      }
    } else {
      const surface = waterSurfaceTop();
      if (surface === -Infinity) {
        vel.y -= G * dt;
      } else {
        // Shared buoyancy law (core/floatability.js): deep water accelerates
        // upward, near the surface a spring chases the float level — the
        // same rule mob floaters step through, so both bodies rise and pop
        // identically. Per-body depth only (player 0.95 here).
        const targetY = floatTargetY(surface, SWIM_SUBMERGE);
        vel.y = floatVelY(vel.y, targetY - pos.y, dt);
      }
    }
  } else {
    stepFromWater = false;
    // Unit input direction; the branches scale it (walk/sprint speed on the
    // ground, steer target in the air).
    if (_move.lengthSq() > 0) _move.normalize();
    const sprint = sprintKey && _move.lengthSq() > 0;
    const speed = sprint ? SPRINT : WALK;
    if ((!onGround && !stepUp)) {
      // One additive rule, shared with every thrown body: the pitch-aware
      // input ADDS a velocity component instead of re-aiming the body, so
      // momentum survives steering (no input: the shared mob bleed shapes
      // the glide into a vertical fall). W/S fly the look direction —
      // level mouse steers like a strafe, mouse-down dives, mouse-up brakes
      // the fall — while A/D stay horizontal. Gravity stays single-sourced
      // in the vertical chain below.
      readKeysMove(true);
      if (_move.lengthSq() > 0) {
        _move.normalize();
        steerAir(vel, _move.x, _move.y, _move.z, dt);
      } else if (!dragAir(vel, dt)) { vel.x = 0; vel.z = 0; }
    } else {
      airT = 0;
      if (_move.lengthSq() > 0) {
        vel.x += (_move.x * speed - vel.x) * Math.min(1, dt * 12);
        vel.z += (_move.z * speed - vel.z) * Math.min(1, dt * 12);
      } else {
        const friction = Math.max(0, 1 - dt * 5);
        vel.x *= friction; vel.z *= friction;
      }
    }
    if (stepUp) {
      const glide = Math.max(STEP_UP_MIN, Math.min(STEP_UP, (stepUpClearY - pos.y) / STEP_UP_EASE));
      vel.y = glide;
      if (pos.y + glide * dt >= stepUpClearY) {
        pos.y = stepUpClearY;
        vel.y = 0;
        stepUp = false;
        onGround = true;
      }
    } else if (stepDown) {
      const fy = Math.floor(pos.y) - 1;
      let supp = false;
      for (let bx = Math.floor(pos.x - PLAYER_HW); bx <= Math.floor(pos.x + PLAYER_HW) && !supp; bx++)
        for (let bz = Math.floor(pos.z - PLAYER_HW); bz <= Math.floor(pos.z + PLAYER_HW); bz++)
          if (isSolid(bx, fy, bz)) supp = true;
      if (!supp) { stepDown = false; vel.y -= G * dt; }
      else vel.y = -STEP_SPEED;
    } else {
      vel.y -= G * dt;
      if (!onGround && spaceNow && airT < JUMP_HOLD_TIME && vel.y > 0) {
        airT += dt;
        vel.y += JUMP_THRUST * Math.min(1, airT / JUMP_RAMP) * dt;
        if (airT <= JUMP_BOOST_TIME) vel.y += JUMP_BOOST_ACCEL * dt;
      }
    }
    if (jumpBuffer > 0 && onGround) {
      jumpBuffer = 0;
      // Star jump: leaving a tree-top platform keeps the spin as tangential
      // velocity (master parity: one impulse, offset x spin rate).
      if (starRideRef) {
        const ox = pos.x - starRideRef.x, oz = pos.z - starRideRef.z;
        vel.x += oz * STAR_SPIN;
        vel.z += -ox * STAR_SPIN;
      }
      vel.y = JUMP_MIN; onGround = false; stepDown = false; stepUp = false;
      jumpOriginY = pos.y; jumpPeakY = pos.y; jumpHoldContinuous = true; lastSpaceDownY = pos.y; airT = 0;
    }
    clampFall(vel);
  }
  wasOnGround = onGround;
  collide(dt);
  starPinPlayer(dt);
}

// Tree-top star platform (world/dress.js): falling bodies in the sticky
// window land on the star and ride its spin until they walk or jump off.
let starRideRef = null;
function starPinPlayer(dt) {
  if (dim !== "over" || headInWater()) { starRideRef = null; return; }
  const p = starRidePin(dim, pos.x, pos.y, pos.z, vel.y, starRideRef !== null);
  if (!p) { starRideRef = null; return; }
  starRideRef = p;
  const [nx, nz] = starRevolve(pos.x, pos.z, p.x, p.z, dt);
  pos.x = nx; pos.z = nz;
  pos.y = p.top;
  vel.y = 0;
  onGround = true;
}
