// TNT: breaking a TNT block lights a short fuse, then a spherical blast
// clears terrain and chains neighboring TNT. Blast kinds are data: shared
// properties live in TNT_DEFAULTS, entries override only what differs.
// Differing behavior is a capability flag the framework branches on
// (pool, knockback, light, clearsLiquids) or an optional function prop (carveBlast,
// spawnBlastFx, make/tick/clearLitVisual) that a tier supplies — kind
// strings (key, blastKind, countdownKind, fxKind) are stable identifiers,
// never branch conditions.
// Normal (radius 3, 3 s fuse), mega (pooled radius 15 / 22.5 / 33.75,
// capped at 40, 8 s fuse, simultaneous blasts, player knockback, one
// Firestorm Wall style), and ultra (black mega look, 8 s fuse, wipes one
// zone volume across frames) ship as entries.
// The floor level (y = 0) is always spared, in every dimension including the
// floorless TNT sky; liquids survive unless the kind sets
// clearsLiquids (mega). A non-clearing TNT placed in liquid restores that
// liquid in its cell after its blast; a clearing kind leaves air behind.
// After every blast, face-or-edge-connected liquid groups left with no solid
// face- or edge-neighbor are purged back to air through an injected callback
// (set via onLiquidPurge), so blasts never strand floating remnants.
import { AIR, TNT, MEGA_TNT, ULTRA_TNT, FLOWER, GLOWSTONE, isLiquid, isTntLike } from "../core/blocks.js";
import { WORLD_RADIUS, topAt, dimInfinite, dimBound, dim, getBlock, setBlock, isCellProtected, colOcc, colTopIdx, chunkHasVoxels, frameBudgetScale } from "../core/store.js";
import { dimUltra } from "../world/dimensions.js";
import { ULTRA_MARGIN, ULTRA_Y_LO, ultraVolumeFor, volumeContains, boundingR, bodyBall, footprintCols, bandDrainMode, ULTRA_BAND1_HI, ULTRA_BAND2_HI } from "../world/ultravol.js";
import { rebuildChunk, isChunkBuilt, chunkKeysForColumn, refreshBlocks, refreshBuiltQueueCelestial, clearChunkMeshes, filterChunkBall } from "../render/mesher.js";
import {
  ultraBandOf,
  moonSpec, bodyByKey, planetBodyAtPlaced, markBodyBuilt, bodyReady, activeBodySeed,
  isCelestialBand, noteBodyInteract, noteBodyWiped,
} from "../world/planets.js";
import { generateBodyUnderRows, generateBodySurfaceRows, bodyChunkCenters } from "../world/moon.js";
import { notePortalFramesOnly, clearPortalFills, scanWorldPortals } from "../world/portals.js";
import { pos, vel, setOnGround, addPlayerKnockback } from "../player/physics.js";
import { computeMegaLaunch, megaFlyShove } from "../core/launch.js";
import { flyOn } from "../player/fly.js";
import { spawnBurst, spawnBurstBatch, spawnFlash, spawnFlashBatch, spawnFireballBatch, sharedFlashGeo, initBandShell, updateBandShell, hideBandShell, spawnDense, denseCount, noteDenseSpawn, resetDenseFx, flushDense } from "./particles.js";
import { recordBreak } from "./debris.js";
import { flowerPetalColors } from "../world/flowers.js";
import { PALETTES } from "./palettes.js";
import { clearCellState } from "../world/clearcell.js";
import { dressNoteBreak } from "../world/dress.js";
import { MOON_MIN_Y, moonDimHas, noteMoonDirty, deferMoonDirty, resetMoonDirty, beginMoonGoneScan, pumpMoonGoneScan, moonGoneScanActive } from "../world/moon.js";
import { notePoolEdit } from "../render/poollights.js";
import * as THREE from "three";

// Master values: normal fuse 3 s, blast 3; mega fuse 8 s, pooled blast
// 15 / 22.5 / 33.75, capped at 40 (cap diameter ~ village diagonal).

const TNT_DEFAULTS = {
  fuse: 3.0,
  radius: 3,
  burst: 64,
  chainDelay: 0.05, // seconds between chained blasts (master: 50 ms)
  blastKind: "sphere", // "pooled" (mega) | "band" (ultra: whole altitude band)
  countdownKind: "sprite", // "bucket" (mega/ultra: veil + lights, no number)
  fxKind: "burst", // "mega" | "ultra" via spawnBlastFx
  pool: false,
  band: false, // true (ultra): carve one altitude band across frames
  countdownColor: null, // bucket-veil tint override (ultra: black)
  light: false,
  knockback: false,
  clearsLiquids: false, // true (mega): the blast clears liquids instead of passing through
};

// Mega-only blink choreography (master: exponential chirp 1 Hz -> ~14 Hz
// over the 8 s fuse). Normal TNT keeps its steady sprite; this drives only
// the mega veil, white heat, and lights.
const MEGA_BLINK = 0x2255ff;
const megaWhiteHeat = new THREE.Color(0xffffff);
const MEGA_BLINK_FMIN = 1, MEGA_BLINK_FMAX = 14;
const MEGA_BLINK_RATIO = MEGA_BLINK_FMAX / MEGA_BLINK_FMIN;
const MEGA_BLINK_LR = Math.log(MEGA_BLINK_RATIO);
function sstep01(t) {
  t = Math.max(0, Math.min(1, t));
  return t * t * (3 - 2 * t);
}
function megaBlinkPhase(fuse, total) {
  const e = Math.min(Math.max(0, total - fuse), total * 1.5);
  return ((MEGA_BLINK_FMIN * total) / MEGA_BLINK_LR) * (Math.pow(MEGA_BLINK_RATIO, e / total) - 1);
}
function megaBlinkSmooth(fuse, total) {
  const p = megaBlinkPhase(fuse, total) % 1;
  return 0.5 - 0.5 * Math.cos(2 * Math.PI * p);
}
// White heat ramps in during the last 5 s, snapping faster under 1.2 s.
function megaBlinkWhite(fuse) {
  if (fuse >= 5) return 0;
  if (fuse <= 1) return 1;
  return sstep01((5 - fuse) / 4);
}
function megaWhiteEff(fuse, total) {
  const w = megaBlinkWhite(fuse);
  const f = fuse >= 1.2 ? 0.3 : 0.3 + 0.7 * sstep01((1.2 - fuse) / 1.2);
  return w * (f + (1 - f) * megaBlinkSmooth(fuse, total));
}

// Lit-mega overlays: an additive blue veil box plus a white-heat box hugging
// the block (no mesher change, no remesh during the countdown), plus one
// telegraph shell per lit mega: it grows as the fuse burns down, so a field
// of lit megas reads as rising balls BEFORE anything explodes.
const megaVeils = new Map(); // "x,y,z" -> { veil, heat, shell }
let megaVeilGeo = null;
function megaVeilGeometry() {
  if (!megaVeilGeo) megaVeilGeo = new THREE.BoxGeometry(1.04, 1.04, 1.04);
  return megaVeilGeo;
}
function veilColorFor(kind) {
  return (kind && kind.countdownColor) ?? MEGA_BLINK;
}
// One transient light per pooled member blast (not per countdown bucket).
const blastLights = []; // { light, life, max }
function tickBlastLights(dt) {
  for (let i = blastLights.length - 1; i >= 0; i--) {
    const b = blastLights[i];
    b.life -= dt;
    if (b.life <= 0) {
      if (sceneRef) sceneRef.remove(b.light);
      blastLights.splice(i, 1);
      continue;
    }
    const f = b.life / b.max;
    b.light.intensity = 900 * f * f;
  }
}
function makeMegaLitVisual(x, y, z, kind) {
  const k = x + "," + y + "," + z;
  if (!sceneRef || megaVeils.has(k)) return;
  const veil = new THREE.Mesh(
    megaVeilGeometry(),
    new THREE.MeshBasicMaterial({ color: veilColorFor(kind), transparent: true, opacity: 0.05, blending: THREE.AdditiveBlending, depthWrite: false })
  );
  veil.position.set(x + 0.5, y + 0.5, z + 0.5);
  const heat = new THREE.Mesh(
    megaVeilGeometry(),
    new THREE.MeshBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0, depthWrite: false })
  );
  heat.position.copy(veil.position);
  sceneRef.add(veil);
  sceneRef.add(heat);
  const shell = new THREE.Mesh(
    sharedFlashGeo(),
    new THREE.MeshBasicMaterial({ color: veilColorFor(kind), transparent: true, opacity: 0, blending: THREE.AdditiveBlending, depthWrite: false, fog: false })
  );
  shell.position.copy(veil.position);
  shell.scale.setScalar(0.001);
  sceneRef.add(shell);
  megaVeils.set(k, { veil, heat, shell });
}
function tickMegaLitVisual(k, t, kind) {
  const v = megaVeils.get(k);
  if (v) {
    const eff = megaWhiteEff(t.fuse, kind.fuse);
    const w = megaBlinkWhite(t.fuse);
    const b = megaBlinkSmooth(t.fuse, kind.fuse);
    v.veil.material.color.setHex(veilColorFor(kind)).lerp(megaWhiteHeat, eff);
    v.veil.material.opacity = 0.05 + 0.45 * b * w + 0.1 * eff;
    v.heat.material.opacity = Math.min(0.9, eff);
    // Telegraph ball: grows 0.3 -> 1.2 blocks over the last 3 s of fuse.
    const g = Math.max(0, Math.min(1, (3 - Math.max(0, t.fuse)) / 3));
    v.shell.scale.setScalar(Math.max(0.001, 0.3 + 0.9 * g));
    v.shell.material.color.setHex(veilColorFor(kind));
    v.shell.material.opacity = 0.45 * g;
  }
}
function clearMegaLitVisual(k) {
  const v = megaVeils.get(k);
  if (v) {
    megaVeils.delete(k);
    if (sceneRef) {
      sceneRef.remove(v.veil);
      sceneRef.remove(v.heat);
      sceneRef.remove(v.shell);
    }
    v.veil.material.dispose();
    v.heat.material.dispose();
    v.shell.material.dispose();
  }
}

// Pooled surrounding lights for lit megas (max 8, one per crater sphere).
const MEGA_LIGHT_MAX = 8;
// Lights-only cluster cap: the 8 capped spots need no 10k closure — the
// countdown swell is cosmetic, while detonation always walks the full pool.
const MEGA_SPOT_CLUSTER_MAX = 512;
const megaLights = []; // { light, key }
const megaLightBeats = new Map(); // spotKey -> { beats, was }
// Pool clustering for countdown lights: each lit mega maps to the crater
// radius its pool will actually carve (same clustering as detonation), so
// the light swell ends exactly at the crater edge — 15 for a solo mega,
// never a flat 44 over everything. Placement version: bumped whenever the
// mega index changes, so the light spots below recompute. Never ticked per
// frame.
let clusterVersion = 0;
function markClusterDirty() { clusterVersion++; }
// Batched invalidation: pool carves untrack thousands of members; bumping
// per cell recomputes the countdown spots every frame of the tail. Batch
// across the detonation instead — placements still bump immediately, and the
// tail-end resync (notePoolEdit) recomputes once on fresh indexes.
let clusterDirtyBatch = 0;
function beginClusterBatch() { clusterDirtyBatch++; }
function endClusterBatch() { if (clusterDirtyBatch > 0 && --clusterDirtyBatch === 0) markClusterDirty(); }
// Pool-flight epoch: collectMegaCluster skips pooled members, so the shared
// cluster cache below keys on this too — any pool launch or finish
// invalidates it, keeping multi-pool scenarios exact.
let poolEpoch = 0;
function markPoolChanged() { poolEpoch++; }
// Countdown swell: how the pre-blast lights reach the full crater radius.
// Arrival is driven by fuse time (ease-out, locking on R exactly at
// detonation with a fixed white hold for the last 0.2 s), never by the
// blink phase. Applies to mega and ultra alike (ultra rides the same
// bucket path with whole-level range); band spots step on fuse time
// instead of white heat, so the sweep visibly crosses the whole level
// with a near-black off-gate for full-level contrast.
// Arrival progress 0→1 across the whole fuse (0 at ignition, 1 exactly at
// detonation), eased-out downstream. Unlike eff (white heat, blink-gated),
// this never stutters: the swell below always lands smoothly on R.
function arrivalProgress(fuse, total) {
  const t = Math.max(0, Math.min(1, (total - fuse) / Math.max(0.001, total)));
  return t * t * (3 - 2 * t);
}
// Light spots, recomputed only when placements or the lit set change
// (version + lit signature); fuses are read live every frame. One spot per
// crater sphere — including unlit stragglers, which detonate with the pool
// — so the lit union matches the carved union exactly.
let spotCache = { sig: null, spots: [] };
// Shared mega-cluster cache: the countdown lights and the detonation used to
// each run the full transitive closure. Keyed on placement version + pool
// epoch + seed + kind + member cap, so any edit or pool flight invalidates.
// Small multi-entry map: separate pools (and the truncated/full variants)
// coexist without thrashing. Big closures log once (diagnostic).
const clusterCache = new Map(); // sig -> { members, sized }
const CLUSTER_CACHE_MAX = 8;
// Fuse-time precompute slice: the full closure of a 10k pool costs seconds,
// so it drains here instead of in the detonation frame (mega fuse = 8 s).
const CLUSTER_PRECOMPUTE_MS = 8;
const clusterJobs = []; // FIFO resumable closures, earliest fuse first
function clusterSig(sx, sy, sz, kind, maxMembers) {
  return clusterVersion + "|" + poolEpoch + "|" + kind.blockId + "|" + sx + "," + sy + "," + sz + "|" + maxMembers;
}
function cacheCluster(sig, val) {
  clusterCache.set(sig, val);
  if (clusterCache.size > CLUSTER_CACHE_MAX) clusterCache.delete(clusterCache.keys().next().value);
}
function cachedMegaCluster(sx, sy, sz, kind, maxMembers = Infinity) {
  const sig = clusterSig(sx, sy, sz, kind, maxMembers);
  let hit = clusterCache.get(sig);
  if (!hit) {
    const { members, sized } = collectMegaCluster(sx, sy, sz, kind, maxMembers);
    hit = { members, sized };
    cacheCluster(sig, hit);
  }
  return hit;
}
// Fuse-time precompute: only pools too big for the capped lights walk get a
// job (small pools detonate synchronously for free). Priority: earliest fuse.
// Budget adapts to the remaining fuse: full 8 s at the base slice, heavier
// slices as the boom nears (masked by the blink frenzy), so the job lands
// before detonation instead of spilling into a synchronous finish.
function drainClusterJobs() {
  const cands = [];
  for (const [k, t] of lit) {
    const tk = kindOf(t.kind);
    if (!tk.pool || tk.band) continue;
    const fullSig = clusterSig(t.x, t.y, t.z, tk, Infinity);
    if (clusterCache.has(fullSig)) continue;
    if (clusterJobs.some((j) => j.fullSig === fullSig)) continue;
    const trunc = clusterCache.get(clusterSig(t.x, t.y, t.z, tk, MEGA_SPOT_CLUSTER_MAX));
    if (!trunc || trunc.members.length < MEGA_SPOT_CLUSTER_MAX) continue;
    cands.push({ key: k, t, tk, fullSig });
  }
  cands.sort((a, b) => a.t.fuse - b.t.fuse);
  for (const c of cands) {
    const job = startClusterJob(c.t.x, c.t.y, c.t.z, c.tk);
    if (!job) continue;
    job.fullSig = c.fullSig;
    job.seedKey = c.key;
    clusterJobs.push(job);
  }
  while (clusterJobs.length > 4) clusterJobs.pop();
  let minFuse = Infinity;
  for (const job of clusterJobs) {
    const lt = lit.get(job.seedKey);
    if (lt && lt.fuse < minFuse) minFuse = lt.fuse;
  }
  const budget = minFuse > 3 ? CLUSTER_PRECOMPUTE_MS : minFuse > 1 ? CLUSTER_PRECOMPUTE_MS * 2 : CLUSTER_PRECOMPUTE_MS * 6;
  const deadline = performance.now() + budget;
  for (let i = 0; i < clusterJobs.length && performance.now() < deadline;) {
    const job = clusterJobs[i];
    const lt = lit.get(job.seedKey);
    job.checkEvery = lt && lt.fuse < 1 ? 256 : 64;
    const r = advanceClusterJob(job, deadline);
    if (r === null) { clusterJobs.splice(i, 1); continue; }
    if (r === true) {
      cacheCluster(job.fullSig, finishClusterJob(job));
      clusterJobs.splice(i, 1);
      continue;
    }
    i++;
  }
}
// Detonation path: a precomputed hit costs nothing; otherwise finish the live
// job (or walk the full closure) synchronously — worst case is today.
function detoMegaCluster(cx, cy, cz, kind) {
  const sig = clusterSig(cx, cy, cz, kind, Infinity);
  const hit = clusterCache.get(sig);
  if (hit) {
    return hit;
  }
  const ji = clusterJobs.findIndex((j) => j.fullSig === sig);
  if (ji >= 0) {
    const job = clusterJobs.splice(ji, 1)[0];
    if (job.ver === clusterVersion && job.epoch === poolEpoch) {
      advanceClusterJob(job, Infinity);
      const done = finishClusterJob(job);
      cacheCluster(sig, done);
      return done;
    }
  }
  const fresh = collectMegaCluster(cx, cy, cz, kind);
  cacheCluster(sig, fresh);
  return fresh;
}
function computeLightSpots() {
  const spots = [];
  const seen = new Set();
  // One cluster search per pool, not per lit member: results are memoised by
  // every member key, so a mass ignition recomputes each cluster once.
  const clusterOf = new Map();
  for (const t of lit.values()) {
    const tk = kindOf(t.kind);
    if (!tk.light) continue;
    const k = t.x + "," + t.y + "," + t.z;
    if (seen.has(k)) continue;
    if (tk.band) {
      // Countdown swell sized to the wipe volume, not the full map: the
      // light reaches the box corners (or ball surface) exactly.
      const { vol } = wipeVolumeAt(t.x, t.y, t.z);
      spots.push({ x: t.x + 0.5, y: t.y + 0.5, z: t.z + 0.5, band: true, R: vol ? boundingR(vol) : 64, kind: t.kind, fminKey: k, total: t.total, key: "band:" + k });
      seen.add(k);
      continue;
    }
    let cl = clusterOf.get(k);
    if (!cl) {
      const { members, sized } = cachedMegaCluster(t.x, t.y, t.z, tk, MEGA_SPOT_CLUSTER_MAX);
      if (!members.length) continue;
      // Cluster fuse = earliest lit member (stragglers have no fuse of their
      // own but detonate with the pool, flickering in sync).
      let fminKey = null, fmin = Infinity, tot = t.total;
      for (const m of members) {
        const lt = lit.get(m.key);
        if (lt && lt.fuse < fmin) { fmin = lt.fuse; fminKey = m.key; tot = lt.total; }
      }
      if (fminKey === null) continue;
      cl = { members, sized, fminKey, tot };
      for (const m of members) clusterOf.set(m.key, cl);
    }
    for (let i = 0; i < cl.members.length; i++) {
      const m = cl.members[i];
      if (seen.has(m.key)) continue;
      seen.add(m.key);
      spots.push({ x: m.x + 0.5, y: m.y + 0.5, z: m.z + 0.5, band: false, R: cl.sized[i]?.r ?? tk.radius, kind: t.kind, fminKey: cl.fminKey, total: cl.tot, key: m.key });
    }
  }
  // Largest craters first so the 8-light cap covers the most ground.
  spots.sort((a, b) => b.R - a.R);
  return spots;
}
function syncMegaLights() {
  let sig = clusterVersion + "|";
  const lk = [...lit.keys()].sort();
  sig += lk.join(";");
  if (spotCache.sig !== sig) spotCache = { sig, spots: computeLightSpots() };
  const use = spotCache.spots.slice(0, MEGA_LIGHT_MAX);
  const useKeys = new Set(use.map((s) => s.key));
  for (const k of [...megaLightBeats.keys()]) {
    if (!useKeys.has(k)) megaLightBeats.delete(k);
  }
  use.forEach((s, i) => {
    let L = megaLights[i];
    if (!L) {
      L = { light: new THREE.PointLight(MEGA_BLINK, 60, 7, 1), key: null };
      if (sceneRef) sceneRef.add(L.light);
      megaLights[i] = L;
    }
    const lt = lit.get(s.fminKey);
    if (!lt) {
      L.light.visible = false;
      L.key = null;
      return;
    }
    const b = megaBlinkSmooth(lt.fuse, s.total);
    const eff = megaWhiteEff(lt.fuse, s.total);
    const kk = Math.max(0, Math.min(1, (5 - lt.fuse) / 4));
    let st = megaLightBeats.get(s.key);
    if (!st) {
      st = { beats: 0, was: 0 };
      megaLightBeats.set(s.key, st);
    }
    if (b >= 0.5 && st.was < 0.5) st.beats++;
    st.was = b;
    L.key = s.key;
    L.light.visible = true;
    L.light.position.set(s.x, s.y + 1, s.z);
    // Range swells with the white heat to this member's own carved radius
    // (ultra bands cover the whole level). Edge brightness scales with R so
    // big pools stay readable at their rim. Physical falloff (decay 1) kills
    // the rim well inside the cutoff, so the cutoff is pushed 60 % past the
    // crater: the bright disc still reads out to R, fading to zero just
    // outside instead of dying visibly short of it. Band spots covering the
    // whole level get a stronger edge factor and intensity cap — same
    // formula, rescaled for R271 instead of a 15 crater.
    const Rcover = s.band ? ULTRA_FULL_R : Math.max(s.R, 12);
    let base = 60 + b * (80 + 140 * kk) + eff * 120;
    const edge = s.band ? Math.min(16, Rcover / 15) : Math.min(8, Rcover / 15);
    // Arrival progress 0→1 across the whole fuse (1 exactly at detonation):
    // the swell eases out onto R and never overshoots, then locks on with
    // a fixed white hold for the last 0.2 s.
    const arr = arrivalProgress(lt.fuse, s.total);
    let dist, mult;
    // Hard gate on the chirp + stepped range: full R by quarter-steps.
    // Band spots (whole level) step on fuse time instead of white heat, so
    // the sweep visibly crosses the level instead of jumping at the
    // end; their off-gate runs near-black for full-level contrast.
    if (lt.fuse <= 0.2) {
      dist = Rcover;
      mult = 2.5;
      base = Math.max(base, 500);
      L.light.color.setHex(0xffffff);
    } else {
      const gate = b > 0.5 ? 1 : (s.band ? 0.05 : 0.15);
      const prog = s.band ? arr : eff;
      dist = 12 + (Rcover - 12) * Math.min(1, Math.floor(prog * 4.999) / 4);
      mult = 3 * gate;
      L.light.color.setHex(MEGA_BLINK).lerp(megaWhiteHeat, eff);
    }
    L.light.intensity = Math.min(s.band ? 24000 : 6000, base * mult * edge);
    L.light.distance = dist * 1.6;
  });
  for (let i = use.length; i < megaLights.length; i++) {
    megaLights[i].light.visible = false;
    megaLights[i].key = null;
  }
}

// Pooled mega geometry: members link within blast distance (R = 15),
// transitively; each member's blast radius compounds +50% per neighbour
// within its current R/2, capped at 40 (Ø80 ~= village diagonal):
// 15 / 22.5 / 33.75 / 40 / ...
const MEGA_POOL_RADIUS_MAX = 40;
function megaPoolRadius(kind, n) {
  return Math.min(MEGA_POOL_RADIUS_MAX, kind.radius * Math.pow(1.5, Math.max(0, n - 1)));
}

// Mega blast FX scales with the member count; the pooled radius above
// decides the crater and knockback reach. One dense GPU engine
// (spawnDense): counts scale with R^3 so big pools get denser, and the
// fireball fills the full crater.
const FIRE = PALETTES.fire.embers;
const EMBERW = [1, 0.95, 0.8];
function D(R, per, min, max) { return denseCount(R, per, min, max); }
// Single post-detonation clock for every mega/ultra visual: recipes stay
// authored in base seconds, and the shared clock paces them.
export const MEGA_BLAST_TIME_SCALE = 1;
export const MEGA_BLAST_T = 2.2 * MEGA_BLAST_TIME_SCALE;
// Pooled-mega union shell cap: a full-level sphere would be screens of
// overdraw, while R64 already reads as enormous.
export const MEGA_UNION_SHELL_R = 64;
function blastSeconds(s) { return s * MEGA_BLAST_TIME_SCALE; }
function blastSpeed(v) {
  if (!Number.isFinite(v) || v >= 1e8) return v; // pops stay instant
  return v / MEGA_BLAST_TIME_SCALE;
}
// Base lives per mega recipe family. Ultra phases reuse the same bases, so
// staging a mega component never changes its authored duration.
function megaBaseLives(key) {
  return {
    fire: key === "smoke" ? 1.2 : 1.6,
    smoke: key === "smoke" ? 4.0 : 2.4,
  };
}
// Rolling-ignition base delay, set while draining queued FX members so one
// member's layers all share its stagger offset (snapshot per job).
let fxBaseDelay = 0;
function shell2(cx, cy, cz, R, c1, c2, t1, e1, t2, e2) {
  // Pops, never retracting spheres: expand at the staged speed, then vanish
  // in a frame instead of visibly shrinking back.
  spawnFlash({ x: cx, y: cy, z: cz, color: c1, maxRadius: R, speed: blastSpeed(R / t1), retractSpeed: 1e9, doubleside: true, fogOff: true });
  spawnFlash({ x: cx, y: cy, z: cz, color: c2, maxRadius: 0.55 * R, speed: blastSpeed((0.55 * R) / t2), retractSpeed: 1e9, doubleside: true, fogOff: true });
}
// Reusable mega phase builder helper. Ultra schedules whole canonical
// phases as sim-time FX jobs, so each phase seeds alone and needs no quota:
// volumes scale with R^3 via denseCount, hard-capped by the GPU pools.
function phaseLayer(h, o, role, per, min, max, rest = {}) {
  const { delay = 0, life = 1.5, R = h.R, ...props } = rest;
  // Ultra-scale trims (ultra only; mega never sets them): the full-level
  // radius always saturates the authored caps (~160k particles, sizes up to
  // 52px — fill-rate death for seconds). countScale lowers the caps,
  // sizeScale shrinks the quads (overdraw scales with size squared).
  const cap = Math.round(max * (h.countScale ?? 1));
  if (h.sizeScale && props.size) props.size = props.size * h.sizeScale;
  // Per-phase life scale (ultra trims the Titan smoke tail without touching
  // the canonical recipes; mega never sets it, so its visuals stay exact).
  const scaledLife = life * (h.lifeScale ?? 1);
  const start = delay + (h.baseDelay ?? 0) + (o.delay ?? 0);
  h.maxEnd = Math.max(h.maxEnd ?? 0, start + scaledLife);
  return spawnDense({
    x: h.cx, y: h.cy, z: h.cz, R, role,
    count: D(R, per, min, cap),
    lobes: h.lobes, defer: true, ...props, life: blastSeconds(scaledLife), delay: blastSeconds(start),
  });
}
// Shell scope for one phase. Mega burns with "full" shells; ultra passes
// shells:false + shellMode:"off", keeping full-level density in particles
// only.
function shellScope(h, mode) {
  const m = mode ?? h.shellMode ?? (h.shells ? "full" : "off");
  const on = m !== "off" && h.shells !== false;
  return {
    shell: (c1, c2, t1, e1, t2, e2) => { if (on) shell2(h.cx, h.cy, h.cz, h.R, c1, c2, t1, e1, t2, e2); },
    flash: (o) => {
      if (!on) return;
      if (h.lobes?.length && o.maxRadius != null) {
        spawnFireballBatch({
          lobes: h.lobes,
          scale: o.maxRadius / h.R,
          color: o.color,
          growTime: o.maxRadius / o.speed,
          doubleside: o.doubleside,
          fogOff: o.fogOff,
        });
      } else {
        spawnFlash({ ...o, retractSpeed: 1e9 });
      }
    },
  };
}
// Single mega style: Firestorm Wall. The V-cycled style registry is gone;
// the canonical phase builders below serve it and the ultra mix directly.
const MEGA_STYLE_KEY = "wall";
// Canonical mega phase builders. Mega and ultra compose them, so the same
// recipe cannot drift between tiers.
function buildWallBurst(h, o = {}) {
  const s = shellScope(h, o.shell);
  s.flash({ x: h.cx, y: h.cy, z: h.cz, color: 0xff7a1a, maxRadius: h.R, speed: h.R / 0.9, doubleside: true, fogOff: true });
  phaseLayer(h, o, "fire", 0.7 * h.boost, 5000, 20000, { life: 1.5, palette: FIRE, speedMin: 8, speedMax: 20, up: 5, gravity: 4, size: 28, shape: "shell" });
  phaseLayer(h, o, "ember", 0.3 * h.boost, 2000, 9000, { life: 1.2, palette: FIRE, speedMin: 4, speedMax: 12, up: 8, gravity: -2, size: 22, shape: "ball" });
  phaseLayer(h, o, "smoke", 0.25 * h.boost, 1500, 9000, { life: h.lives.smoke, color: [0.25, 0.22, 0.2], variance: [0.1, 0.1, 0.1], speedMin: 1, speedMax: 6, up: 10, gravity: -3, size: 42, shape: "ball" });
}
function buildTornadoColumn(h, o = {}) {
  const s = shellScope(h, o.shell);
  s.flash({ x: h.cx, y: h.cy, z: h.cz, color: 0xfff3d0, maxRadius: 0.6 * h.R, speed: (0.6 * h.R) / 0.5, doubleside: true, fogOff: true });
  phaseLayer(h, o, "fire", 0.75 * h.boost, 5000, 22000, { life: 2.0, palette: FIRE, speedMin: 2, speedMax: 8, up: 10, gravity: -8, size: 28, shape: "column" });
  phaseLayer(h, o, "ember", 0.3 * h.boost, 2000, 9000, { life: 1.4, color: EMBERW, variance: [0, 0.05, 0.1], speedMin: 4, speedMax: 14, up: 16, gravity: -6, size: 22, shape: "column" });
  phaseLayer(h, o, "smoke", 0.2 * h.boost, 1500, 8000, { life: h.lives.smoke, color: [0.25, 0.22, 0.2], variance: [0.1, 0.1, 0.1], speedMin: 1, speedMax: 5, up: 14, gravity: -4, shape: "column", size: 42 });
}
function buildShockRings(h, o = {}) {
  const s = shellScope(h, o.shell);
  // Fat centered shock rings: no offsets, ×4 vertical thickness.
  for (let i = 0; i < 3; i++)
    s.flash({ x: h.cx, y: h.cy, z: h.cz, color: [0xfff3d0, 0xff7a1a, 0xc22400][i], maxRadius: (0.6 + 0.2 * i) * h.R, speed: h.R / (0.4 + 0.25 * i), doubleside: true, fogOff: true });
  phaseLayer(h, o, "fire", 0.7 * h.boost, 5000, 20000, { life: 1.4, palette: FIRE, speedMin: 14, speedMax: 30, up: 2, gravity: 6, size: 24, shape: "ring", vSpread: 4 });
  phaseLayer(h, o, "smoke", 0.25 * h.boost, 1500, 9000, { life: h.lives.smoke, color: [0.25, 0.22, 0.2], variance: [0.1, 0.1, 0.1], speedMin: 2, speedMax: 7, up: 8, gravity: -3, size: 40, shape: "ball" });
}
function buildTitanSmoke(h, o = {}) {
  const s = shellScope(h, o.shell);
  s.flash({ x: h.cx, y: h.cy, z: h.cz, color: 0xff7a1a, maxRadius: 0.6 * h.R, speed: (0.6 * h.R) / 0.5 });
  phaseLayer(h, o, "fire", 0.35 * h.boost, 2500, 10000, { life: h.lives.fire, palette: FIRE, speedMin: 3, speedMax: 10, up: 7, gravity: -4, size: 28, shape: "ball" });
  phaseLayer(h, o, "smoke", 0.95 * h.boost, 6500, 24000, { life: h.lives.smoke, color: [0.32, 0.28, 0.24], variance: [0.1, 0.1, 0.1], speedMin: 2, speedMax: 9, up: 11, gravity: -3, size: 48, shape: "ball" });
  phaseLayer(h, o, "smoke", 0.4 * h.boost, 3000, 12000, { life: h.lives.smoke, color: [0.16, 0.14, 0.13], variance: [0.06, 0.06, 0.06], speedMin: 1, speedMax: 5, up: 13, gravity: -2, size: 52, shape: "ball", delay: 0.3 });
}
// Shared dispatch for the phases mega and ultra stage.
const MEGA_PHASES = {
  wall: buildWallBurst,
  tornado: buildTornadoColumn,
  rings: buildShockRings,
  smoke: buildTitanSmoke,
};
function spawnMegaBlastFx(x, y, z, kind, mult = 1, fx = null) {
  const m = Math.max(1, Math.min(mult, 6));
  const cx = x + 0.5, cy = y + 0.5, cz = z + 0.5;
  const key = fx?.key ?? MEGA_STYLE_KEY;
  // Explicit-R override (ultra phases burn at full-level diameter);
  // otherwise the pooled radius from member count and linkage.
  const R = fx?.R ?? megaPoolRadius(kind, mult);
  // Density grows slightly with member count (boost), hard-capped by the
  // GPU pools so looots of megas never freeze the frame.
  const share = fx?.share ?? 1;
  const shells = fx?.shells ?? true;
  fxBaseDelay = fx?.delay ?? 0;
  const boost = (1 + 0.15 * (m - 1)) * share;
  const lives = megaBaseLives(key);
  const h = { cx, cy, cz, R, boost, lives, shells, lobes: fx?.lobes ?? null, shellMode: fx?.shellMode ?? null, baseDelay: fxBaseDelay, maxEnd: 0, m, lifeScale: fx?.lifeScale ?? 1, countScale: fx?.countScale ?? 1, sizeScale: fx?.sizeScale ?? 1 };
  // A pooled blast keeps one batched fireball shell per member crater. The
  // instanced batch shares its geometry, material, and animation uniform.
  MEGA_PHASES[key]?.(h);
  // No per-member uploads or lights here: the pooled blast flushes once and
  // owns a single light (see explodePool), so mass detonations stay flat.
  noteDenseSpawn(Math.max(blastSeconds(h.maxEnd), blastSeconds(Math.max(lives.fire, lives.smoke))) + 0.5);
}
// Single pooled-blast light, shared by all members (uploads flush in
// drainFxJobs, so queued members never pay per-member re-uploads).
function poolLight(ax, ay, az, R, key, color = null, mult = 1) {
  if (sceneRef) {
    const col = color ?? 0xff8a2a;
    const L = new THREE.PointLight(col, 900 * mult, Math.max(60, R * 3), 1.6);
    L.position.set(ax + 0.5, ay + 2.5, az + 0.5);
    sceneRef.add(L);
    const life = blastSeconds(1.2);
    blastLights.push({ light: L, life, max: life });
  }
}

// Single ultra mix: tornado, fat shock rings, wall, trimmed Titan smoke —
// one sim-time FX job per phase: each canonical style spawns alone through
// the shared mega dispatcher (particles only at full-level radius — mesh
// shells and flash spheres would be screens of overdraw there, so the blast
// adds its own capped one below instead), so phases never evict each other
// from the pools. The rings burn fat and centered: ×1.4 radius, ×4
// thickness, ×1.2 duration. The band carve underneath is unchanged.
// Presentation (data only — the engine dispatches through the flags, never
// a name): the inferno mix — lens burst + strong overlay + close-range FOV
// kick, density ×1.5, light ×1.5, particles only (no flash-sphere fireball:
// the full-level phases already read as one blast without mesh overdraw).
const ULTRA_FX = { camBurst: true, camR: 16, overlay: [1.0, 0.8], fovKick: 5, fovRange: 96, share: 1.5, lightMult: 1.5, countScale: 0.45, sizeScale: 0.75 };
export function ultraFxSpec() {
  return ULTRA_FX;
}
const ULTRA_PHASES = [
  { style: "tornado", delay: 0 },
  { style: "rings", delay: 0.25 },
  { style: "wall", delay: 0.5 },
  { style: "smoke", delay: 0.5, lifeScale: 0.5 },
];
const ULTRA_RING_R = 1.4, ULTRA_RING_DUR = 1.2;
// Wipe volume for one ultra ignition: the TNT ignition cube, a fixed level
// box (End/Nether), an overworld band box, or one celestial ball with a
// proximity gate — an ignition in a sky gap (outside every ball plus margin)
// wipes nothing. Returns { vol, band, body } with vol null in the gap case.
function wipeVolumeAt(cx, cy, cz) {
  const u = dimUltra(dim);
  const band = u.bands ? ultraBandOf(cx, cy, cz) : 0;
  const body = u.bands && isCelestialBand(band)
    ? (band === "moon" ? moonSpec() : bodyByKey(band.slice(5)))
    : null;
  if (body) {
    const ball = bodyBall(body);
    // Sky-gap gate: the ball wipes only when the ignition sits on or just
    // off the body (face-adjacent fuses included); a gap ignition — Moon
    // band far below the ball included — reads as a miss, FX only.
    const near = { ...ball, r: ball.r + ULTRA_MARGIN };
    if (!volumeContains(near, cx, cy, cz)) return { vol: null, band, body };
    return { vol: ball, band, body };
  }
  return { vol: ultraVolumeFor({ u, band, cx, cy, cz }), band, body: null };
}
function spawnUltraBlastFx(x, y, z, kind) {
  // lifeScale is applied when each job drains (see spawnMegaBlastFx): the
  // queued job only carries the authored phase options.
  const f = ultraFxSpec();
  // Phases burn at the wipe volume's own size (bounding radius), so a
  // ground-box inferno and a planet-ball inferno read at their true reach.
  // Counts scale with volume, sizes linearly — same look, fewer particles
  // and less overdraw on small volumes.
  const { vol } = wipeVolumeAt(x, y, z);
  const R = vol ? boundingR(vol) : 64;
  const rScale = Math.min(1, (R / ULTRA_FULL_R) ** 3);
  const sScale = Math.min(1, R / ULTRA_FULL_R);
  for (const phase of ULTRA_PHASES) {
    const isRing = phase.style === "rings";
    fxJobs.push({
      x, y, z, kind, k: 1, share: f.share, shells: false, shellMode: "off",
      key: phase.style, delay: 0,
      R: isRing ? R * ULTRA_RING_R : R,
      lifeScale: (phase.lifeScale ?? 1) * (isRing ? ULTRA_RING_DUR : 1),
      countScale: f.countScale * rScale, sizeScale: f.sizeScale * sScale,
      due: simNow + blastSeconds(phase.delay ?? 0),
    });
  }
  poolLight(x, y, z, R, "ultra", 0xff7a1a, ULTRA_FX.lightMult);
}

// Ultra wipe volumes: overworld band boxes, fixed level boxes (End/Nether),
// the TNT ignition cube, and one ball per celestial body (see
// world/ultravol.js for the extents, world/planets.js for the band lookup).
export const ULTRA_FULL_R = WORLD_RADIUS * 2 * Math.SQRT2;
export { ULTRA_BAND1_HI, ULTRA_BAND2_HI, ultraBandOf };

// Sliced band carve: columns sorted from the ignition so the wipe reads as
// an expanding front; drained under the live mode budget (column floor +
// cap, occupied-cell budget, hard ms deadline — deterministic, pause-safe).
// Carving only mutates voxels and records dirty chunk keys — remeshing
// happens separately in drainBlastRemesh under its own millisecond budget,
// gated on the carve frontier, so no chunk rebuilds twice and no tick pays
// an unbounded rebuild avalanche.
const REMESH_BUDGET_MS = 6;
const REMESH_TURBO_MS = 16;
// Band-only wipes (no pooled carve running) remesh under this smaller
// budget: the 16 ms turbo sustains ~40 fps frames for the whole tail on a
// thousand dirty chunks, while 3 ms holds 60 fps with a longer finish. Kept
// below the old 5 ms: the wipe tail already shares the frame with the carve
// drain and the particle overdraw, and 5 ms left no headroom for the base
// frame on dense views (measured 53 fps instead of 60).
const BAND_REMESH_MS = 3;
const CARVE_TURBO_MS = 24;
let blastRemeshTurbo = 0;
export function boostBlastRemesh(frames = 45) {
  blastRemeshTurbo = Math.max(blastRemeshTurbo, frames);
}
const bandJobs = []; // { cx..cz, band, yLo, yHi, kind, body, ball, seed, cols, ci, front2, dirty, fxAcc, carveDone, poolTouch, portalAcc }
// Batched blasts (normal TNT chains and non-band blasts detonating mid-wipe)
// queue their chunks here instead of rebuilding synchronously, so every
// mass detonation shares one budgeted remesh drain.
const blastRefreshPending = new Set(); // chunk keys
export function bandActive() {
  return bandJobs.length > 0;
}
// Chunks touched by a batched blast: queue for the budgeted remesh drain
// instead of rebuilding inline (the chain and mid-band paths both use this).
export function queueBlastRefresh(coords) {
  if (!coords) return;
  for (const [x, , z] of coords) {
    for (const ck of chunkKeysForColumn(x, z)) blastRefreshPending.add(ck);
  }
}
// Dirty-chunk frontier: columns carve in ignition order, so a chunk whose
// last touching column index sits behind the carve cursor is fully carved
// and safe to remesh; chunks ahead of the front stay queued (never rebuilt
// twice).
function markBandDirty(job, gx, gz, idx) {
  for (const ck of chunkKeysForColumn(gx, gz)) {
    const prev = job.dirty.get(ck);
    if (prev === undefined || idx > prev) job.dirty.set(ck, idx);
  }
}
// Budgeted remesh drain, called every sim frame from main.js: frontier-ready
// mega chunks first, then other pending chunks and band-frontier chunks.
// Unbuilt chunks drop out — streaming builds them with the voxels already in
// place. Carve jobs finish after their frontier-ready remeshes drain.
export function drainBlastRemesh(px, py, pz, visR) {
  if (!blastRefreshPending.size && !bandJobs.length && !carveJobs.length) return;
  // Post-pool turbo: a big detonation just queued tall chunks; drain faster
  // for a bounded number of frames so the crater finishes instead of tailing.
  const turboActive = blastRemeshTurbo > 0;
  if (turboActive) blastRemeshTurbo--;
  // Visible work keeps turbo budgets; far-only tails drop to base so frames
  // lighten once the fog-visible crater is done. Recomputed live: approaching
  // far work re-arms turbo automatically. Band-only wipes skip the turbo
  // (pooled carves keep it): their thousand-chunk tail drains at 5 ms so
  // frames hold 60 instead of sustaining turbo-rate ~40 fps to the end.
  const poolActive = carveJobs.length > 0;
  const nearActive = blastRefreshPending.size > 0 || bandJobs.length > 0 || carveJobs.some((j) => j.hasNearWork);
  const budget = (bandJobs.length && !poolActive ? BAND_REMESH_MS
    : turboActive && nearActive ? REMESH_TURBO_MS : REMESH_BUDGET_MS) * frameBudgetScale();
  const deadline = performance.now() + budget;
  const dist2 = (ck) => {
    const u = ck.indexOf("_");
    const dx = (+ck.slice(0, u)) * 16 + 8 - px, dz = (+ck.slice(u + 1)) * 16 + 8 - pz;
    return dx * dx + dz * dz;
  };
  const rebuiltThisPass = new Set();
  const rebuildWithin = (cks, d2 = dist2) => {
    cks.sort((a, b) => d2(a) - d2(b));
    let i = 0;
    for (; i < cks.length; i++) {
      if (rebuiltThisPass.has(cks[i])) continue;
      if (performance.now() >= deadline) break;
      const u = cks[i].indexOf("_");
      rebuildChunk(+cks[i].slice(0, u), +cks[i].slice(u + 1));
      rebuiltThisPass.add(cks[i]);
    }
    const left = cks.slice(i); // leftovers stay dirty
    return left;
  };
  const carveJob = carveJobs[0];
  if (carveJob?.ready.size) {
    const ready = [];
    // 3D order like the carve drain: a tall column's floor rebuilds first.
    const dist3 = (ck) => {
      const u = ck.indexOf("_");
      const dx = (+ck.slice(0, u)) * 16 + 8 - px, dz = (+ck.slice(u + 1)) * 16 + 8 - pz;
      const my = carveJob.chunkMinY.get(ck);
      const dy = (my === undefined || py === undefined) ? 0 : my + 8 - py;
      return dx * dx + dy * dy + dz * dz;
    };
    for (const ck of carveJob.ready) {
      carveJob.ready.delete(ck);
      blastRefreshPending.delete(ck);
      if (carveJob.prebuilt.has(ck)) continue; // already final from the immediate jump-start
      if (!isChunkBuilt(ck)) continue;
      const u = ck.indexOf("_");
      const qx = +ck.slice(0, u), qz = +ck.slice(u + 1);
      // Fully-emptied chunk: dispose at the frontier (instant void) instead
      // of queueing a rebuild of identical emptiness.
      if (!chunkHasVoxels(qx, qz)) { clearChunkMeshes(qx, qz); continue; }
      ready.push(ck);
    }
    const left = rebuildWithin(ready, dist3);
    for (const ck of left) carveJob.ready.add(ck);
  }
  if (blastRefreshPending.size) {
    const rest = [];
    for (const ck of blastRefreshPending) {
      if (isChunkBuilt(ck)) rest.push(ck);
    }
    blastRefreshPending.clear();
    const left = rebuildWithin(rest);
    for (const ck of left) blastRefreshPending.add(ck);
  }
  // Concurrent band jobs: collect ready chunks across every active band job
  // so multiple planets exploding successively or simultaneously all remesh
  // nearest-first without waiting for bandJobs[0] to finish.
  //
  // Celestial (ball) chunks filter in place: removing exactly the wiped cells
  // reproduces the rebuild bit-for-bit at a fraction of the cost, so the
  // void reads the frame the carve frontier passes. Near-surface survivors
  // fall back to the budgeted rebuild below — same deadline, leftovers
  // requeued behind the carve cursor as before.
  //
  // The background gone-scan pumps here (fixed 2 ms slice, outside the
  // remesh budget): finish waits for it, so the multi-million-entry rescan
  // overlaps the tail instead of hitching the finish frame.
  if (moonGoneScanActive()) pumpMoonGoneScan(2);
  if (bandJobs.length) {
    const readyAll = [];
    const filterAll = [];
    const filterSeen = new Set();
    const ownerOf = new Map();
    // In-place filter pass, defined here so the closure sees ownerOf /
    // readyAll (block-scoped below the band branch — defining it outside
    // left it blind to them: ReferenceError every frame).
    const filterWithin = (items) => {
      items.sort((a, b) => dist2(a.ck) - dist2(b.ck));
      let i = 0;
      for (; i < items.length; i++) {
        if (performance.now() >= deadline) break;
        const f = items[i];
        if (!filterChunkBall(f.qx, f.qz, f.ball)) {
          if (!ownerOf.has(f.ck)) {
            ownerOf.set(f.ck, f.bj);
            readyAll.push(f.ck);
          }
          continue;
        }
      }
      return items.slice(i);
    };
    for (const bj of bandJobs) {
      if (!bj.dirty.size) continue;
      for (const [ck, m] of bj.dirty) {
        if (!isChunkBuilt(ck)) { bj.dirty.delete(ck); continue; }
        if (m >= bj.ci) continue; // frontier hasn't passed
        bj.dirty.delete(ck);
        const u = ck.indexOf("_");
        const qx = +ck.slice(0, u), qz = +ck.slice(u + 1);
        // Fully-emptied chunk: dispose at the frontier (instant void, no
        // GPU work left) instead of rebuilding identical emptiness under
        // budget. Partial chunks queue for the budgeted rebuild as before.
        if (!chunkHasVoxels(qx, qz)) { clearChunkMeshes(qx, qz); continue; }
        if (bj.ball && !filterSeen.has(ck)) {
          filterSeen.add(ck);
          filterAll.push({ ck, qx, qz, ball: bj.ball, bj });
          continue;
        }
        if (!ownerOf.has(ck)) {
          ownerOf.set(ck, bj);
          readyAll.push(ck);
        }
      }
    }
    if (filterAll.length) {
      for (const f of filterWithin(filterAll)) f.bj.dirty.set(f.ck, -1);
    }
    if (readyAll.length) {
      for (const ck of rebuildWithin(readyAll)) {
        const bj = ownerOf.get(ck);
        if (bj) bj.dirty.set(ck, -1);
      }
    }
    for (let i = bandJobs.length - 1; i >= 0; i--) {
      const bj = bandJobs[i];
      // Finish only once carve, remesh AND the background gone-scan all
      // settled: readers flip to the post-wipe state on voxels that are
      // final, with no rescan spike on the finish frame.
      if (bj.carveDone && bj.dirty.size === 0 && !moonGoneScanActive()) finishBandJob(bj, i);
    }
  }

  if (carveJob && carveJob.carveDone && carveJob.dirty.size === 0 && carveJob.ready.size === 0) {
    carveJobs.shift();
    finishCarveJob(carveJob);
  }
}
// End of a band wipe, once carve and remesh both drain: one floating-liquid
// purge seeded from the band boundary (in-band liquids were cleared; only
// neighbors above/below can strand), then the job leaves and the shell hides.
// Per-slice purging would repeat the same floods ~50x for an identical result.
function finishBandJob(job, idx = 0) {
  bandJobs.splice(idx, 1);
  if (!bandJobs.length) hideBandShell();
  // A wiped body drops its LOD meshes and proxy at once (they were remeshed
  // empty by the drain, so the drop frees no GPU work): no 1.5 s fade-out on
  // the void, and no stale proxy at far range.
  if (job.body) noteBodyWiped(job.seed, job.body.key);
  const seeds = [];
  const seen = new Set();
  const pushSeed = (x, y, z) => {
    if (y < 1 || seeds.length > 30000) return;
    const k = x + "," + y + "," + z;
    if (seen.has(k)) return;
    if (!isLiquid(getBlock(x, y, z))) return;
    seen.add(k);
    seeds.push([x, y, z]);
  };
  for (const [, gx, gz] of job.cols) {
    pushSeed(gx, job.yHi + 1, gz);
    pushSeed(gx, job.yLo - 1, gz);
  }
  const purged = onPurge && seeds.length ? onPurge(seeds) ?? [] : [];
  if (job.portalAcc?.length) notePortalFramesOnly(job.portalAcc);
  job.portalAcc = null;
  if (purged.length) {
    notePortalFramesOnly(purged);
    // Budgeted remesh, never synchronous: a stranded-liquid storm (ground
    // ultra near water) used to freeze the finish frame with full rebuilds.
    queueBlastRefresh(purged);
  }
  // Full-world fill resync: the only healer that reaches past the player's
  // 12-block scanner range, so no destroyed window anywhere keeps its fill.
  scanWorldPortals();
  // Voxels are final here, so the mob hook fires now (not at queue time):
  // the landing the probes read is the surface that remains.
  if (onCraterFn) onCraterFn({ kind: "ultra", yLo: job.yLo, yHi: job.yHi });
}
const BAND_CHAIN_RADIUS = TNT_DEFAULTS.radius;
// Zone test for one cell against a band job: balls test their own volume
// (O(1) whatever the body count), legacy boxes fall back to the full lookup.
function jobBandOf(job, x, y, z) {
  if (job.ball) return volumeContains(job.ball, x, y, z) ? job.band : null;
  return ultraBandOf(x, y, z);
}
function queueBandBoundaryChains(job, x, y, z) {
  if (!job.bands || jobBandOf(job, x, y, z) !== job.band) return;
  const r2 = BAND_CHAIN_RADIUS * BAND_CHAIN_RADIUS;
  const ranges = [];
  if (y - job.yLo < BAND_CHAIN_RADIUS) ranges.push([job.yLo - BAND_CHAIN_RADIUS, job.yLo - 1]);
  if (job.yHi - y < BAND_CHAIN_RADIUS) {
    ranges.push([job.yHi + 1, job.yHi + BAND_CHAIN_RADIUS]);
  }
  for (const [y0, y1] of ranges) {
    for (let ny = y0; ny <= y1; ny++) {
      if (ny < ULTRA_Y_LO) continue;
      const dy2 = (ny - y) * (ny - y);
      const xzR = Math.floor(Math.sqrt(r2 - dy2));
      for (let dx = -xzR; dx <= xzR; dx++) {
        const zR = Math.floor(Math.sqrt(r2 - dy2 - dx * dx));
        for (let dz = -zR; dz <= zR; dz++) {
          const id = getBlock(x + dx, ny, z + dz);
          if (isTntLike(id)) queueChained(x + dx, ny, z + dz, kindOfBlock(id));
        }
      }
    }
  }
}
function carveBandCell(job, kind, gx, gy, gz, touched) {
  const bid = getBlock(gx, gy, gz);
  if (bid === AIR) return;
  if (bid === GLOWSTONE) job.poolTouch = true; // pool lamps re-slot at most once per tick below.
  if (gy === 0) return; // floor level spared in every dimension, TNT sky included
  const victimKind = isTntLike(bid) ? kindOfBlock(bid) : null;
  if (victimKind) {
    // Ultras in another band (or another fixed box) are preserved for their
    // own blast. Inside one volume everything goes.
    if (victimKind.band && job.bands && jobBandOf(job, gx, gy, gz) !== job.band) return;
    // The band wipe consumes in-band TNT, but TNT just across an altitude
    // boundary still chains as if struck by a normal radius-3 blast.
    queueBandBoundaryChains(job, gx, gy, gz);
    const k = gx + "," + gy + "," + gz;
    const t = lit.get(k);
    if (t) {
      lit.delete(k);
      removeSprite(k, kindOf(t.kind));
    }
    pendingChain.delete(k);
    displaced.delete(k);
    clearCell(gx, gy, gz, touched);
    return;
  }
  if (isLiquid(bid) && !kind.clearsLiquids) return;
  clearCell(gx, gy, gz, touched);
}
function carveBandColumn(job, kind, gx, gz, touched) {
  // Bulk path for every band: walk the column-occupancy set (non-air cells
  // only) instead of the full row span — sparse bands (clouds: dozens of
  // cells over a ~370-row span) cost lookups instead of hundreds of getBlocks
  // per column, and empty sky columns cost one Map lookup. The verdict per
  // cell is identical: carveBandCell no-ops on air, and the set holds exactly
  // the non-air cells, so the visited set matches the span loop exactly
  // (the old top clamp is redundant: no set member sits above the top).
  // Celestial balls filter in 3D: the column span is the ball's Y bounds,
  // only cells inside the sphere carve. Returns the carved cell count for
  // the drain's cell budget.
  const set = colOcc[dim].get(colTopIdx(gx, gz));
  if (!set) return 0;
  const yHi = job.yHi, ball = job.ball;
  let n = 0;
  for (const gy of set) {
    if (gy < job.yLo || (yHi !== null && yHi !== undefined && gy > yHi)) continue;
    if (ball && !volumeContains(ball, gx, gy, gz)) continue;
    carveBandCell(job, kind, gx, gy, gz, touched);
    n++;
  }
  return n;
}
// Sliced first-touch body build for a band wipe: sniping an unbuilt planet
// converges over frames (same voxels and order as generateBodyNoJoin, same
// 16-row slices as the background slicer) instead of paying a full
// synchronous build plus a whole-disc sync remesh in one tick. Returns true
// once the body is ready and the carve may start.
const BODY_BUILD_STEP = 16;
function buildBodySlice(job) {
  const spec = job.body, seed = job.seed;
  const R = spec.r, x0 = spec.cx - R, x1 = spec.cx + R + 1;
  if (job.buildX === undefined) { job.buildX = x0; job.buildPhase = 0; }
  if (job.buildPhase === 0) {
    generateBodyUnderRows(spec, seed, setBlock, job.buildX, job.buildX + BODY_BUILD_STEP, getBlock);
    job.buildX += BODY_BUILD_STEP;
    if (job.buildX >= x1) { job.buildPhase = 1; job.buildX = x0; }
    return false;
  }
  generateBodySurfaceRows(spec, seed, setBlock, job.buildX, job.buildX + BODY_BUILD_STEP);
  job.buildX += BODY_BUILD_STEP;
  if (job.buildX < x1) return false;
  markBodyBuilt(seed, spec.key);
  // Mostly unbuilt chunks ride the celestial queue; built ones remesh
  // synchronously so the wipe reads at once.
  refreshBuiltQueueCelestial(bodyChunkCenters(spec));
  job.buildX = undefined; job.buildPhase = undefined;
  return true;
}
// Per-tick carve budget shared across all active band jobs: concurrent planet
// blasts progress in parallel each frame without freezing or waiting for the
// previous planet to finish. Single max pacing (ultravol.js BAND_DRAIN_MODES):
// a column floor keeps sparse bands flying whatever the ms budget, no cell
// cap, hard ms deadline — frames are spent to finish the wipe fast.
function drainBandJobs(dt) {
  if (!bandJobs.length) return;
  const mode = bandDrainMode();
  const deadline = performance.now() + mode.ms * frameBudgetScale();
  const perJobCols = Math.max(mode.colFloor, Math.floor(mode.colCap / bandJobs.length));
  let shellJob = null;
  for (let ji = 0; ji < bandJobs.length; ji++) {
    const job = bandJobs[ji];
    if (job.carveDone) continue;
    const kind = kindOf(job.kind);
    if (job.body && !job.cols) {
      if (!bodyReady(job.seed, job.body.key) && !buildBodySlice(job)) continue;
      job.cols = footprintCols(job.ball, job.cx, job.cz, (x, z) => colOcc[dim].has(colTopIdx(x, z)));
    }
    const cleared = job.body ? null : [];
    let n = 0, cells = 0;
    while (job.ci < job.cols.length && n < perJobCols && cells < mode.cellBudget && (n < mode.colFloor || performance.now() < deadline)) {
      const idx = job.ci;
      const [d2, gx, gz] = job.cols[idx];
      job.ci = idx + 1;
      const carved = carveBandColumn(job, kind, gx, gz, cleared);
      cells += carved;
      // Only columns that actually cleared cells dirty their chunks: fringe
      // and already-empty columns visit for free, and their chunks skip the
      // remesh drain entirely instead of rebuilding identical meshes.
      if (carved > 0) markBandDirty(job, gx, gz, idx);
      if (d2 > job.front2) job.front2 = d2;
      n++;
    }
    if (cleared && cleared.length) {
      // Portal frames track the cleared cells once at finish (cheap Set ops
      // then, and fills heal from the finish rescan anyway — never a
      // per-tick getBlock + trackFrame storm).
      if (!job.portalAcc) job.portalAcc = [];
      for (const c of cleared) job.portalAcc.push(c);
    }
    if (job.ci >= job.cols.length) {
      job.carveDone = true;
      // Carve settled: start the background gone-scan (no-op when the wipe
      // noted nothing moon-band). Readers stay cached until it completes.
      beginMoonGoneScan();
    }
    if (job.poolTouch) { notePoolEdit(); job.poolTouch = false; }
    shellJob = job;
  }
  // No unconditional pool resync here: the per-job flag above re-slots lamps
  // at most once per tick and only when a glowstone actually fell (wipes
  // touch none most ticks, so the forced full-cluster resync is gone).
  if (shellJob) {
    shellJob.fxAcc = (shellJob.fxAcc || 0) + dt;
    if (shellJob.fxAcc > 0.12) {
      shellJob.fxAcc = 0;
      updateBandShell(shellJob.cx + 0.5, shellJob.cy + 0.5, shellJob.cz + 0.5, Math.sqrt(shellJob.front2), shellJob.yLo, shellJob.yHi);
    }
  }
}

// Detonation-frame jump-start (mega-pool style, smaller): carve the nearest
// columns and remesh their chunks synchronously so the crater reads at once,
// the budgeted drain finishing the tail behind. Bounded by the drain mode
// (column count + ms) so the boom frame never hangs. Unbuilt bodies converge
// first within half the budget; whatever is left rides the slicer (the
// existing path converges identically).
function jumpstartBandJob(job, kind) {
  const mode = bandDrainMode();
  if (job.body && !job.cols) {
    const deadline = performance.now() + mode.jumpMs / 2;
    while (!bodyReady(job.seed, job.body.key) && performance.now() < deadline) {
      if (buildBodySlice(job)) break;
    }
    if (!bodyReady(job.seed, job.body.key)) return;
    job.cols = footprintCols(job.ball, job.cx, job.cz, (x, z) => colOcc[dim].has(colTopIdx(x, z)));
  }
  if (!job.cols || !job.cols.length) {
    job.carveDone = true;
    beginMoonGoneScan();
    return;
  }
  const deadline = performance.now() + mode.jumpMs;
  const cleared = job.body ? null : [];
  const maxCols = Math.max(64, mode.jumpChunks * 256);
  let n = 0;
  while (job.ci < job.cols.length && n < maxCols && (n < 64 || performance.now() < deadline)) {
    const idx = job.ci;
    const [d2, gx, gz] = job.cols[idx];
    job.ci = idx + 1;
    const carved = carveBandColumn(job, kind, gx, gz, cleared);
    // Same rule as the budgeted drain: untouched columns cost no remesh.
    if (carved > 0) markBandDirty(job, gx, gz, idx);
    if (d2 > job.front2) job.front2 = d2;
    n++;
  }
  if (cleared && cleared.length) {
    if (!job.portalAcc) job.portalAcc = [];
    for (const c of cleared) job.portalAcc.push(c);
  }
  if (job.ci >= job.cols.length) {
    job.carveDone = true;
    beginMoonGoneScan();
  }
  if (job.poolTouch) { notePoolEdit(); job.poolTouch = false; }
  // Remesh what the jump-start carved, nearest-first (dirty insertion order),
  // within budget — unbuilt chunks drop out for streaming (voxels are
  // already final underneath them).
  const done = new Set();
  for (const ck of job.dirty.keys()) {
    if (performance.now() >= deadline) break;
    if (done.has(ck)) continue;
    done.add(ck);
    if (!isChunkBuilt(ck)) { job.dirty.delete(ck); continue; }
    const u = ck.indexOf("_");
    const qx = +ck.slice(0, u), qz = +ck.slice(u + 1);
    // Emptied chunks clear instantly; celestial chunks filter in place
    // (exact bit-for-bit); the rest remeshes synchronously so the crater
    // reads complete on the boom frame.
    if (!chunkHasVoxels(qx, qz)) clearChunkMeshes(qx, qz);
    else if (!(job.ball && filterChunkBall(qx, qz, job.ball))) rebuildChunk(qx, qz);
    job.dirty.delete(ck);
  }
}

// One wipe volume per blast: same-volume lit fuses and queued blasts die
// with it; cross-band ultras survive unless an edge TNT chains them.
// Fixed boxes and the TNT cube kill everything inside; each planet (and the
// Moon) is its own ball so planets explode successively or in parallel
// without lag. A sky-gap ignition wipes nothing — spectacle only.
function explodeBand(cx, cy, cz, kind, refresh) {
  removeSprite(cx + "," + cy + "," + cz, kind);
  const { vol, band, body } = wipeVolumeAt(cx, cy, cz);
  const R = vol ? boundingR(vol) : 64; // gap ignitions still flash
  const yLo = vol ? (vol.shape === "box" ? vol.y0 : Math.floor(vol.cy - vol.r)) : cy;
  const yHi = vol ? (vol.shape === "box" ? vol.y1 : Math.ceil(vol.cy + vol.r)) : cy;
  // Fuse/chain kill set: volume membership (or nothing in a sky gap) —
  // cross-band ultras survive unless an edge TNT chains them.
  const inBlast = vol ? (x, y, z) => volumeContains(vol, x, y, z) : () => false;
  for (const [k, t] of lit) {
    if (!inBlast(t.x, t.y, t.z)) continue;
    lit.delete(k);
    removeSprite(k, kindOf(t.kind));
  }
  for (const [k, c] of pendingChain) {
    if (!inBlast(c.x, c.y, c.z)) continue;
    pendingChain.delete(k);
  }
  if (!vol) {
    // Sky gap: spectacle only, and the spent block itself is consumed.
    const touched = [];
    clearCell(cx, cy, cz, touched);
    queueBlastRefresh(touched);
    displaced.delete(cx + "," + cy + "," + cz);
    spawnBlastFx(cx, cy, cz, kind);
    if (onBlast) onBlast(cx, cy, cz, R, kind.key);
    return [];
  }
  // Ring ignition (proximity gate passed, wipe ball missed): the carve only
  // touches the ball, so consume the spent block itself or it re-ignites.
  if (!volumeContains(vol, cx, cy, cz)) {
    const spent = [];
    clearCell(cx, cy, cz, spent);
    queueBlastRefresh(spent);
  }
  const u = dimUltra(dim);
  // Gone-flag invalidation is deferred across the whole wipe (flushed once
  // in finishBandJob): per-cell bumps would rescan the full map plus every
  // body cylinder on every frame of the carve.
  deferMoonDirty();
  if (body) {
    const seed = activeBodySeed();
    // A detonated body keeps its meshes at any range (LOD keep rule): the
    // wipe must read on real voxels, never on a stale proxy.
    noteBodyInteract(seed, body.key);
    const job = {
      cx, cy, cz, band, bands: true,
      yLo, yHi, kind: kind.key,
      body, ball: vol, seed,
      cols: null, ci: 0,
      front2: 0, dirty: new Map(), fxAcc: 1, carveDone: false, poolTouch: false, portalAcc: null,
    };
    bandJobs.push(job);
    jumpstartBandJob(job, kind);
    boostBlastRemesh(60);
  } else {
    // Column footprint of the box, minus empty columns, sorted from the
    // ignition so the wipe reads as an expanding front.
    const cols = footprintCols(vol, cx, cz, (x, z) => colOcc[dim].has(colTopIdx(x, z)));
    const job = {
      cx, cy, cz, band, bands: u.bands, yLo, yHi, kind: kind.key,
      body: null, ball: null,
      cols, ci: 0,
      front2: 0, dirty: new Map(), fxAcc: 1, carveDone: false, poolTouch: false, portalAcc: null,
    };
    bandJobs.push(job);
    jumpstartBandJob(job, kind);
    boostBlastRemesh(60);
  }
  // A clearing kind leaves air behind instead of restoring the displaced
  // liquid at its own cell (carve clears it like every other cell).
  displaced.delete(cx + "," + cy + "," + cz);
  // No stale fill may outlive its window: hide every fill up front (the
  // carve only tracks frames), and the final full rescan restores survivors.
  clearPortalFills();
  initBandShell();
  spawnBlastFx(cx, cy, cz, kind);
  if (onBlast) onBlast(cx, cy, cz, R, kind.key);
  return [];
}

// Master player launch, generalized to a pooled radius. On the ground the
// player is thrown up and outward fast enough to clear the crater rim; in
// fly mode the shove follows the straight mega->player line outward, as a
// decaying impulse (fly overwrites vel every frame, so a vel.set would die
// on the next frame).
function applyMegaKnockback(cx, cy, cz, kind, R = kind.radius) {
  // Ground branch is the shared launcher (core/launch.js): the mob flight
  // reads the identical arc. Fly branch stays player-only (decaying impulse
  // through knockVel, which mobs never carry).
  if (knockMuted) return;
  const v = computeMegaLaunch(pos.x, pos.y + 0.9, pos.z, cx, cy, cz, R);
  if (!v) return;
  if (flyOn) {
    // Straight-line shove along the mega→player line — the shared launcher
    // calibrates it (uniform 1.5R travel, brief KNOCK_DECAY punch), so this
    // branch is only the range gate plus the impulse handoff.
    const s = megaFlyShove(pos.x, pos.y + 0.9, pos.z, cx, cy, cz, R);
    if (!s) return;
    addPlayerKnockback(s.vx, s.vy, s.vz);
    setOnGround(false);
    return;
  }
  vel.set(v.vx, v.vy, v.vz);
  // No arming: the one airborne rule shapes the 1.5R parabola from here,
  // and converges it to vertical if nothing catches the body.
  setOnGround(false);
}

export const TNT_TYPES = [
  { ...TNT_DEFAULTS, key: "normal", blockId: TNT },
  {
    ...TNT_DEFAULTS, key: "mega", blockId: MEGA_TNT,
    fuse: 8.0, radius: 15,
    blastKind: "pooled", countdownKind: "bucket", fxKind: "mega",
    pool: true, light: true, knockback: true, clearsLiquids: true,
    shake: { range: 3, knee: 0.4, max: 1.5 },
    spawnBlastFx: spawnMegaBlastFx,
    makeLitVisual: makeMegaLitVisual,
    tickLitVisual: tickMegaLitVisual,
    clearLitVisual: clearMegaLitVisual,
  },
  {
    // Black mega: same 8 s fuse and bucket countdown (black veil), but one
    // blast wipes a whole altitude band (ground / cloud / moon by ignition
    // height) across frames. No knockback — the shake carries it.
    ...TNT_DEFAULTS, key: "ultra", blockId: ULTRA_TNT,
    fuse: 8.0, radius: ULTRA_FULL_R,
    blastKind: "band", countdownKind: "bucket", fxKind: "ultra",
    band: true, light: true, knockback: false, clearsLiquids: true,
    countdownColor: 0x000000,
    shake: { range: 3, knee: 0.4, max: 1.5 },
    spawnBlastFx: spawnUltraBlastFx,
    makeLitVisual: makeMegaLitVisual,
    tickLitVisual: tickMegaLitVisual,
    clearLitVisual: clearMegaLitVisual,
  },
];

function kindOf(key) {
  return TNT_TYPES.find((t) => t.key === key) ?? TNT_TYPES[0];
}

export function kindOfBlock(id) {
  return TNT_TYPES.find((t) => t.blockId === id) ?? TNT_TYPES[0];
}

// Per-kind camera-shake spec (null = no shake); mega and ultra each carry one.
export function shakeSpecFor(kindKey) {
  const t = kindOf(kindKey);
  return t.shake ?? null;
}

const lit = new Map(); // "x,y,z" -> { x, y, z, id, fuse, total, kind }
const sprites = new Map(); // "x,y,z" -> THREE.Sprite countdown
// Knockback mute while piloting: the pilot is pinned to the vessel, so the
// velocity shove would fight the pin (and lose); the camera shake still
// carries the blast. Set by the rocket runtime per tick.
let knockMuted = false;
export function setTntKnockbackMuted(v) {
  knockMuted = !!v;
}
// Pause contract: chain dues are sim-time (advanced by tickTNT's dt), never
// wall-clock, so a pause freezes the cascade instead of firing it on resume.
let simNow = 0;
const pendingChain = new Map(); // "x,y,z" -> { x, y, z, kind, due } delayed blasts
// Liquid displaced when a TNT was placed ("x,y,z" -> liquid id), restored
// in that cell after its blast unless the kind clears liquids.
// TNT placed in air leaves air behind.
const displaced = new Map();
const regularTntIndex = new Map(); // dimension -> Set of player-placed normal TNT keys
export function trackRegularTntPlaced(x, y, z) {
  let cells = regularTntIndex.get(dim);
  if (!cells) regularTntIndex.set(dim, cells = new Set());
  cells.add(x + "," + y + "," + z);
}
// Player-placed TNT on celestial bodies: "seed:bodyKey" -> Set("x,y,z").
// Powers remote detonation (right-click a body from afar ignites its
// nearest fuse, or detonates the nearest lit one). Lazy-validated against
// live voxels (hand mining, wipes and detonations stale entries
// self-clean); cleared with the rest of TNT memory on New World.
const bodyTntCells = new Map();
export function trackBodyTnt(seed, bodyKey, x, y, z) {
  const k = seed + ":" + bodyKey;
  let s = bodyTntCells.get(k);
  if (!s) bodyTntCells.set(k, s = new Set());
  s.add(x + "," + y + "," + z);
}
// Nearest live TNT-like cell on the body to the aim point: lit fuses
// detonate at once, placed ones ignite. Null when the body holds none.
export function useBodyTnt(spec, seed, x, y, z) {
  let best = null, bestD = Infinity;
  const consider = (cx, cy, cz, wasLit) => {
    const dx = cx - x, dy = cy - y, dz = cz - z;
    const d = dx * dx + dy * dy + dz * dz;
    if (d < bestD) { bestD = d; best = { x: cx, y: cy, z: cz, wasLit }; }
  };
  for (const t of lit.values()) {
    const b = planetBodyAtPlaced(t.x, t.y, t.z);
    if (b && b.key === spec.key) consider(t.x, t.y, t.z, true);
  }
  const s = bodyTntCells.get(seed + ":" + spec.key);
  if (s) {
    for (const k of [...s]) {
      const [cx, cy, cz] = k.split(",").map(Number);
      if (!isTntLike(getBlock(cx, cy, cz))) { s.delete(k); continue; }
      consider(cx, cy, cz, false);
    }
  }
  if (!best) return null;
  if (best.wasLit) {
    const touched = detonateNow(best.x, best.y, best.z);
    return { action: "detonated", touched };
  }
  igniteTNT(best.x, best.y, best.z);
  return { action: "ignited", touched: [] };
}
function untrackRegularTnt(x, y, z) {
  regularTntIndex.get(dim)?.delete(x + "," + y + "," + z);
}
let sceneRef = null;
let onBlast = null;
let onPurge = null;

export function initTNTFx(scene) {
  sceneRef = scene;
}

export function onExplode(fn) {
  onBlast = fn;
}

// Mega-pool mob hook, injected by the caller (mob modules live above this
// one, so a static import would cycle — same reason as onLiquidPurge).
// Fires once per pooled detonation with the pool centroid, the gameplay
// radius R (max member crater, the same R the player knockback reads), and
// the member spheres for crater-exact tests downstream.
let onMegaPoolFn = null;
export function onMegaPool(fn) {
  onMegaPoolFn = fn;
}

// Crater hook for Enderman blast teleports (same injection reason): every
// non-pool detonation reports the void it just carved so the mob side can
// tell caught mobs from bystanders. Normal blasts report their spheres (one
// call per batch, per-center radii); ultra bands report their wiped feet-Y
// range (yHi null = open top) once the wipe drains, so arrivals read final
// voxels. Mega pools never fire this — onMegaPool above already carries
// their richer geometry, and the main handler serves both mob kinds from it.
let onCraterFn = null;
export function onCrater(fn) {
  onCraterFn = fn;
}

// Floating-liquid purge, injected by the caller (edit.js already depends on
// this module, so a static import would cycle). Runs after every blast over
// its touched cells; skipped silently when unset (e.g. headless use).
export function onLiquidPurge(fn) {
  onPurge = fn;
}

// Purges blast-stranded floating liquids and folds the purged cells into
// touched so they remesh with the rest. Keyed-set merge (not .some scans)
// so 100k-cell mega craters never go quadratic.
function purgeBlastLiquids(touched) {
  if (!onPurge || !touched.length) return touched;
  const purged = onPurge(touched) ?? [];
  if (!purged.length) return touched;
  const seen = new Set();
  for (const [x, y, z] of touched) seen.add(x + "," + y + "," + z);
  for (const c of purged) {
    const k = c[0] + "," + c[1] + "," + c[2];
    if (seen.has(k)) continue;
    seen.add(k);
    touched.push(c);
  }
  return touched;
}

// Records the liquid a placed TNT replaced; called once per placement.
export function noteTntPlaced(x, y, z, id) {
  displaced.set(x + "," + y + "," + z, id);
}

// Player-placed normal TNT index, dropped per dimension (regenerate
// dimensions purge theirs on every entry; retain dimensions keep theirs).
export function clearRegularTntDim(name = dim) {
  regularTntIndex.delete(name);
}

// New worlds never inherit another world's placements, fuses, or lights.
// Lit fuses never cross dimensions (their keys carry no dimension), so every
// travel snuffs them with their sprites instead of ticking foreign voxels.
export function resetTNTMemory() {
  simNow = 0;
  bodyTntCells.clear();
  if (dim === "tnt") clearRegularTntDim(dim); // TNT dimension regenerates on entry
  for (const [k, t] of lit) removeSprite(k, kindOf(t.kind));
  lit.clear();
  pendingChain.clear();
  displaced.clear();
  megaIndex.clear();
  markClusterDirty();
  clusterCache.clear();
  clusterJobs.length = 0;
  clusterDirtyBatch = 0;
  for (const k of [...megaVeils.keys()]) clearMegaLitVisual(k);
  for (const L of megaLights) {
    if (sceneRef) sceneRef.remove(L.light);
  }
  megaLights.length = 0;
  megaLightBeats.clear();
  for (const b of blastLights) {
    if (sceneRef) sceneRef.remove(b.light);
  }
  blastLights.length = 0;
  pooling.clear();
  markPoolChanged();
  wakeMegas = null;
  bandJobs.length = 0;
  resetMoonDirty(); // drop any wipe-deferred invalidation; the fresh world rescans once
  blastRefreshPending.clear();
  hideBandShell();
  resetDenseFx();
  fxJobs.length = 0;
  carveJobs.length = 0;
  fxBaseDelay = 0;
}

// Mass-blast pipeline: one FX job per pooled blast (batched member fireballs
// plus a fixed-budget particle recipe), carve in column slices, so looots of
// megas read as one simultaneous explosion without per-member draw calls.
// Solo/small blasts keep the instant carve path.
const fxJobs = []; // { x,y,z,kind,k,share,shells,shellMode,key,delay,R,lobes,due,lifeScale }
const FX_SEED_PER_TICK = 30000;
function fxJobCost(j) {
  const R = j.R ?? megaPoolRadius(j.kind, j.k);
  return Math.min(47000, Math.round(2.2 * j.share * R * R * R));
}
export function megaFxActive() { return fxJobs.length > 0; }
function drainFxJobs() {
  if (!fxJobs.length) return;
  // Adaptive budget: the queue always drains in ~8 ticks whatever its size,
  // so a pool of 20 ends at the same time as a solo blast. Jobs may carry a
  // sim-time `due`: ultra mix phases wait their turn while due mega jobs
  // still drain around them (scan, never head-blocked).
  let est = 0;
  for (const j of fxJobs) est += fxJobCost(j);
  let budget = Math.max(FX_SEED_PER_TICK, Math.ceil(est / 8));
  let flushed = false;
  let i = 0;
  while (i < fxJobs.length && budget > 0) {
    const j = fxJobs[i];
    if (j.due != null && j.due > simNow) { i++; continue; }
    const cost = fxJobCost(j);
    if (flushed && cost > budget) break;
    fxJobs.splice(i, 1);
    budget -= cost;
    flushed = true;
    spawnMegaBlastFx(j.x, j.y, j.z, j.kind, j.k, { share: j.share, shells: j.shells, shellMode: j.shellMode, key: j.key, delay: j.delay, R: j.R, lobes: j.lobes, lifeScale: j.lifeScale, countScale: j.countScale, sizeScale: j.sizeScale });
  }
  if (flushed) {
    flushDense();
    noteDenseSpawn(3.0);
  }
}
// Pooled carve jobs dedupe the union's x-z columns, then remesh completed
// chunks as the carve frontier passes them.
const carveJobs = []; // { members, radii, kind, buckets, chunkLeft, order, dirty, ready, touched }
const CARVE_BUDGET_MS = 8;
const CARVE_COLUMNS_PER_TICK = 2048;
const CARVE_PLAN_COLUMNS_PER_TICK = 2048;
export function megaCarveActive() { return carveJobs.length > 0; }
// One column, carved exactly once (guarded by col.done): touches voxels,
// tracks dirty chunks, and releases a chunk to ready once its last touching
// column — home or edge — is carved.
function carveOneColumn(job, col) {
  // Union intervals resolve on first carve, not at plan time: planning stays
  // a cheap projection while the carve budget absorbs the queries.
  if (col.iv === undefined) col.iv = columnIntervals(job, col.x, col.z);
  const before = job.touched.length;
  if (col.iv) carveColumnCells(job, col.x, col.z, col.iv);
  const keys = chunkKeysForColumn(col.x, col.z);
  if (job.touched.length > before) {
    for (const ck of keys) job.dirty.add(ck);
  }
  for (const ck of keys) {
    const left = job.chunkLeft.get(ck) - 1;
    if (left > 0) { job.chunkLeft.set(ck, left); continue; }
    job.chunkLeft.delete(ck);
    if (job.dirty.delete(ck)) job.ready.add(ck);
  }
}
// Walk the occupied cells inside stored union ranges, in no particular
// order: the occupancy index skips air without a block lookup. Every
// downstream consumer dedupes (sets), floods (shared seen), or re-sorts by
// distance, so no one reads the walk order.
function carveColumnCells(job, x, z, iv) {
  const set = colOcc[dim].get(colTopIdx(x, z));
  if (!set || !set.size) return;
  const { kind, touched } = job;
  for (const y of set) {
    for (let i = 0; i < iv.length; i++) {
      if (y < iv[i][0]) break;
      if (y > iv[i][1]) continue;
      carvePoolCellContents(x, y, z, kind, touched, true);
      break;
    }
  }
}
// Nearest-first order over the live chunk buckets. Rebuilt when the player
// moves; falls back to the ignition-seed order with no position (tests).
// Nearest-first order in 3D: chunk columns carry no y, so the lowest member
// in the footprint anchors the height (a tall pool's floor sorts before its
// top). Falls back to flat 2D with no vertical reference (tests).
function chunkDist2(job, ck, ox, oy, oz) {
  const u = ck.indexOf("_");
  const dx = +ck.slice(0, u) * 16 + 8 - ox, dz = +ck.slice(u + 1) * 16 + 8 - oz;
  const my = job.chunkMinY.get(ck);
  const dy = (my === undefined || oy === undefined) ? 0 : my + 8 - oy;
  return dx * dx + dy * dy + dz * dz;
}
function orderBuckets(job, ox, oy, oz) {
  job.order = [...job.buckets.keys()].map((ck) => [ck, chunkDist2(job, ck, ox, oy, oz)]).sort((a, b) => a[1] - b[1]).map((e) => e[0]);
  job.oi = 0;
  job.lx = ox;
  job.ly = oy;
  job.lz = oz;
}
// Immediate jump-start: in the detonation frame itself, complete the nearest
// member-home chunks outright — touching columns enumerated arithmetically
// (no plan needed) — and remesh them, so the nearby crater is already open
// while the budgeted pipeline warms up behind. Same voxels, same meshes: the
// drain later re-walks air and skips prebuilt chunks.
const IMMEDIATE_CHUNKS = 8;
const IMMEDIATE_BUDGET_MS = 1000;
function jumpstartImmediate(job, ox, oz) {
  const t0 = performance.now();
  const carveDeadline = t0 + IMMEDIATE_BUDGET_MS * 0.7;
  const deadline = t0 + IMMEDIATE_BUDGET_MS;
  // Nearest member-home chunks: the actual crater columns, wherever the
  // x-sweep plan would reach them late.
  const scored = job.members.map((m) => {
    const dx = m.x - ox, dz = m.z - oz;
    return dx * dx + dz * dz;
  });
  const order = job.members.map((_, i) => i).sort((a, b) => scored[a] - scored[b]);
  const chunks = [];
  const seenC = new Set();
  for (const i of order) {
    const m = job.members[i];
    const ck = Math.floor(m.x / 16) + "_" + Math.floor(m.z / 16);
    if (seenC.has(ck)) continue;
    seenC.add(ck);
    chunks.push(ck);
    if (chunks.length >= IMMEDIATE_CHUNKS) break;
  }
  const cdist2 = (x, z) => { const dx = x - ox, dz = z - oz; return dx * dx + dz * dz; };
  outer: for (const ck of chunks) {
    const u = ck.indexOf("_");
    const ccx = +ck.slice(0, u), ccz = +ck.slice(u + 1);
    // Home + edge strips + corners: every column that can touch these chunks.
    const cols = [];
    for (let x = ccx * 16 - 1; x <= ccx * 16 + 16; x++) {
      for (let z = ccz * 16 - 1; z <= ccz * 16 + 16; z++) cols.push([x, z]);
    }
    cols.sort((a, b) => cdist2(a[0], a[1]) - cdist2(b[0], b[1]));
    for (const [x, z] of cols) {
      if (performance.now() >= carveDeadline) break outer;
      const iv = columnIntervals(job, x, z);
      if (!iv) continue;
      carveColumnCells(job, x, z, iv);
    }
  }
  const c2 = (ck) => {
    const u = ck.indexOf("_");
    const dx = +ck.slice(0, u) * 16 + 8 - ox, dz = +ck.slice(u + 1) * 16 + 8 - oz;
    return dx * dx + dz * dz;
  };
  for (const ck of [...chunks].sort((a, b) => c2(a) - c2(b))) {
    if (performance.now() >= deadline) break;
    if (!isChunkBuilt(ck)) { blastRefreshPending.delete(ck); continue; }
    const u = ck.indexOf("_");
    rebuildChunk(+ck.slice(0, u), +ck.slice(u + 1));
    blastRefreshPending.delete(ck);
    job.prebuilt.add(ck);
  }
}
function drainCarveJobs(px, py, pz, visR) {
  if (!carveJobs.length) return;
  const callT0 = performance.now();
  // Near work (plan, or buckets inside the fog sphere) keeps turbo budgets;
  // far-only tails drop to base so frames lighten once the visible crater is
  // done. Live, so approaching far work re-arms turbo automatically.
  const first = carveJobs[0];
  let hasNear = !first.columnsReady || blastRefreshPending.size > 0;
  if (first.columnsReady && px !== undefined && visR !== undefined) {
    hasNear = false;
    const vis2 = visR * visR;
    for (const ck of first.buckets.keys()) {
      if (chunkDist2(first, ck, px, py, pz) < vis2) { hasNear = true; break; }
    }
  }
  first.hasNearWork = hasNear;
  const deadline = callT0 + ((blastRemeshTurbo > 0 && hasNear) ? CARVE_TURBO_MS : CARVE_BUDGET_MS) * frameBudgetScale();
  let planned = 0, carved = 0;
  while (carveJobs.length) {
    const job = carveJobs[0];
    const carving = job.columnsReady;
    if (!job.columnsReady) {
      const p = nextMegaProjectionColumn(job);
      if (!p) {
        // Plan complete: crater digs near-to-far from the live player when
        // known (follows them if they flew off during the fuse), else from
        // the ignition seed.
        const ox = px !== undefined ? px : job.ox, oy = px !== undefined ? py : job.oy, oz = pz !== undefined ? pz : job.oz;
        orderBuckets(job, ox, oy, oz);
        job.columnsReady = true;
        continue;
      }
      const [x, z] = p;
      const keys = chunkKeysForColumn(x, z);
      const col = { x, z, done: false, iv: undefined };
      let bucket = job.buckets.get(keys[0]);
      if (!bucket) { bucket = []; job.buckets.set(keys[0], bucket); }
      bucket.push(col);
      for (const ck of keys) {
        job.chunkLeft.set(ck, (job.chunkLeft.get(ck) || 0) + 1);
      }
      planned++;
    } else {
      if (px !== undefined && (px !== job.lx || py !== job.ly || pz !== job.lz)) orderBuckets(job, px, py, pz);
      let col = null;
      while (job.oi < job.order.length && !col) {
        const bucket = job.buckets.get(job.order[job.oi]);
        if (!bucket || !bucket.length) { job.oi++; continue; }
        const cand = bucket.pop();
        if (!bucket.length) { job.buckets.delete(job.order[job.oi]); job.oi++; }
        if (!cand.done) col = cand;
      }
      if (!col) { job.carveDone = true; break; }
      carveOneColumn(job, col);
      col.done = true;
      carved++;
    }
    if (!carving && planned >= CARVE_PLAN_COLUMNS_PER_TICK) break;
    if (carving && carved >= CARVE_COLUMNS_PER_TICK) break;
    if ((carving || (planned & 15) === 0) && performance.now() >= deadline) break;
  }
  // Sustain turbo while near carve work remains; far-only tails drop to base
  // budgets so frames lighten once the visible crater is done. Silent: the
  // boost log stays reserved for real detonations.
  if (carveJobs.length && blastRemeshTurbo === 0 && carveJobs[0].hasNearWork) blastRemeshTurbo = 30;
}
function finishCarveJob(job) {
  try {
    const touched = job.touched;
    const finalChanges = [];
    if (job.kind.clearsLiquids) {
      for (const m of job.members) displaced.delete(m.x + "," + m.y + "," + m.z);
    } else if (touched.length) {
      const seen = new Set();
      for (const [x, y, z] of touched) seen.add(x + "," + y + "," + z);
      for (const m of job.members) {
        const dk = m.x + "," + m.y + "," + m.z;
        const fill = displaced.get(dk) ?? null;
        displaced.delete(dk);
        if (fill !== null && !job.kind.clearsLiquids) {
          setBlock(m.x, m.y, m.z, fill);
          if (!seen.has(dk)) {
            seen.add(dk);
            const c = [m.x, m.y, m.z];
            touched.push(c);
            finalChanges.push(c);
          }
        }
      }
    } else {
      for (const m of job.members) displaced.delete(m.x + "," + m.y + "," + m.z);
    }
    const beforePurge = touched.length;
    purgeBlastLiquids(touched);
    for (let i = beforePurge; i < touched.length; i++) finalChanges.push(touched[i]);
    notePoolEdit();
    if (touched.length) notePortalFramesOnly(touched);
    if (finalChanges.length) queueBlastRefresh(finalChanges);
  } finally {
    for (const m of job.members) pooling.delete(m.key);
    markPoolChanged();
    endClusterBatch();
  }
}
function nextMegaProjectionColumn(job) {
  const B = dimBound();
  while (job.buildX <= job.buildXMax) {
    if (job.buildZ !== null && job.buildZ <= job.buildZEnd) return [job.buildX, job.buildZ++];
    if (job.zIntervalIndex < job.zIntervals.length) {
      const [z0, z1] = job.zIntervals[job.zIntervalIndex++];
      job.buildZ = z0;
      job.buildZEnd = z1;
      continue;
    }
    job.buildX++;
    if (job.buildX > job.buildXMax) return null;
    job.activeMembers = job.activeMembers.filter((e) => e.x1 >= job.buildX);
    while (job.xStart < job.xRanges.length && job.xRanges[job.xStart].x0 <= job.buildX) {
      const e = job.xRanges[job.xStart++];
      if (e.x1 >= job.buildX) job.activeMembers.push(e);
    }
    const spans = [];
    for (const e of job.activeMembers) {
      const m = job.members[e.i], R = job.radii[e.i];
      const dx = job.buildX - m.x;
      const zRadius = Math.sqrt(Math.max(0, R * R - dx * dx));
      const z0 = Math.max(-B, Math.ceil(m.z - zRadius));
      const z1 = Math.min(B, Math.floor(m.z + zRadius));
      if (z0 <= z1) spans.push([z0, z1]);
    }
    spans.sort((a, b) => a[0] - b[0]);
    job.zIntervals = [];
    for (const [z0, z1] of spans) {
      const last = job.zIntervals[job.zIntervals.length - 1];
      if (last && z0 <= last[1] + 1) {
        if (z1 > last[1]) last[1] = z1;
      } else {
        job.zIntervals.push([z0, z1]);
      }
    }
    job.zIntervalIndex = 0;
    job.buildZ = null;
    job.buildZEnd = -1;
  }
  return null;
}
// A lit mega or ultra within 0.6 s of detonation: main.js dips DPR early so
// the resize hitch lands before the blast frame instead of on top of it.
export function megaImminent() {
  for (const t of lit.values()) {
    const kind = kindOf(t.kind);
    if ((kind.pool || kind.band) && t.fuse < 0.6) return true;
  }
  return false;
}

// Simultaneous mega pool: every mega within blast distance of another mega,
// transitively, detonates in the same blast. Normals caught inside go off
// with the pool instead of cascading. Queued carve members stay reserved
// until their pool finishes; normal blasts wake uncovered megas afterwards.
const pooling = new Set(); // "x,y,z" keys consumed by a running or queued pool
let wakeMegas = null; // mega victims found by a normal carve, pooled after it

export function igniteTNT(x, y, z, kindKey = null) {
  const k = x + "," + y + "," + z;
  if (lit.has(k)) return;
  const id = getBlock(x, y, z);
  const kind = kindKey ? kindOf(kindKey) : kindOfBlock(id);
  if (id !== kind.blockId) return;
  lit.set(k, { x, y, z, id, fuse: kind.fuse, total: kind.fuse, kind: kind.key });
  if (sceneRef && !sprites.has(k)) {
    if (typeof kind.makeLitVisual === "function") {
      kind.makeLitVisual(x, y, z, kind);
    } else {
      const spr = makeFuseSprite();
      spr.position.set(x + 0.5, y + 1.35, z + 0.5);
      drawFuseSprite(spr, kind.fuse);
      sceneRef.add(spr);
      sprites.set(k, spr);
    }
  }
}

export function isLitTNT(x, y, z) {
  return lit.has(x + "," + y + "," + z);
}

// Second click on lit TNT: cancel the fuse and detonate immediately.
export function detonateNow(x, y, z, refresh) {
  const k = x + "," + y + "," + z;
  const t = lit.get(k);
  if (!t) return [];
  const kind = kindOf(t.kind);
  lit.delete(k);
  removeSprite(k, kind);
  return explode(x, y, z, kind, refresh);
}

function makeFuseSprite() {
  const c = document.createElement("canvas");
  c.width = 128; c.height = 64;
  const tex = new THREE.CanvasTexture(c);
  const spr = new THREE.Sprite(new THREE.SpriteMaterial({ map: tex, depthTest: true, depthWrite: false, transparent: true }));
  spr.scale.set(1.5, 0.75, 1);
  // Depth-tested so relief occludes the ticking; above liquids (10-13), below highlight (999).
  spr.renderOrder = 20;
  spr.userData = { canvas: c, tex, shown: null };
  return spr;
}

// Redrawn per tenth of a second; white, orange-red under 1 s.
function drawFuseSprite(spr, v) {
  const tenth = Math.max(0, Math.ceil(v * 10) / 10);
  if (spr.userData.shown === tenth) return;
  spr.userData.shown = tenth;
  const ctx = spr.userData.canvas.getContext("2d");
  ctx.clearRect(0, 0, 128, 64);
  ctx.font = "bold 52px monospace";
  ctx.textAlign = "center"; ctx.textBaseline = "middle";
  ctx.lineWidth = 10; ctx.strokeStyle = "rgba(0,0,0,0.85)";
  const label = tenth.toFixed(1);
  ctx.strokeText(label, 64, 34);
  ctx.fillStyle = tenth <= 1 ? "#ff6a3d" : "#fff";
  ctx.fillText(label, 64, 34);
  spr.userData.tex.needsUpdate = true;
}

function removeSprite(k, kind) {
  if (kind && typeof kind.clearLitVisual === "function") {
    kind.clearLitVisual(k);
    return;
  }
  const spr = sprites.get(k);
  if (!spr) return;
  sprites.delete(k);
  if (sceneRef) sceneRef.remove(spr);
  spr.material.map.dispose();
  spr.material.dispose();
}

export function cancelTNT(x, y, z) {
  const k = x + "," + y + "," + z;
  const t = lit.get(k);
  lit.delete(k);
  removeSprite(k, t ? kindOf(t.kind) : null);
  pendingChain.delete(k);
}

// Streaming eviction hygiene (infinite dimensions): drop queued chains and
// displaced-liquid records inside an evicted box. Lit fuses need no help —
// tickTNT already kills any fuse whose block is gone, sprites included — and
// stale megaIndex keys revalidate through getBlock on join.
export function clearTNTBox(x0, y0, z0, x1, y1, z1) {
  const regulars = regularTntIndex.get(dim);
  if (regulars) {
    for (const k of regulars) {
      const [x, y, z] = k.split(",").map(Number);
      if (x >= x0 && x <= x1 && y >= y0 && y <= y1 && z >= z0 && z <= z1) regulars.delete(k);
    }
  }
  for (const [k, c] of pendingChain) {
    if (c.x >= x0 && c.x <= x1 && c.y >= y0 && c.y <= y1 && c.z >= z0 && c.z <= z1) {
      pendingChain.delete(k);
    }
  }
  for (const k of [...displaced.keys()]) {
    const [x, y, z] = k.split(",").map(Number);
    if (x >= x0 && x <= x1 && y >= y0 && y <= y1 && z >= z0 && z <= z1) displaced.delete(k);
  }
}

export function tickTNT(dt, refresh, px, py, pz, visR) {
  simNow += dt;
  if (lit.size) {
    const done = [];
    for (const [k, t] of lit) {
      const kind = kindOf(t.kind);
      // Fuse dies with its block if the player breaks it mid-burn.
      if (getBlock(t.x, t.y, t.z) !== t.id) { done.push(k); removeSprite(k, kind); continue; }
      t.fuse -= dt;
      if (typeof kind.tickLitVisual === "function") {
        kind.tickLitVisual(k, t, kind);
      } else {
        const spr = sprites.get(k);
        if (spr) drawFuseSprite(spr, t.fuse);
      }
      if (t.fuse <= 0) {
        done.push(k);
        explode(t.x, t.y, t.z, kind, refresh);
      }
    }
    for (const k of done) lit.delete(k);
  }
  // Countdown lights sync once per frame, after the whole lit set is ticked
  // (calling it per lit mega made the signature sort O(N^2 log N) a frame).
  syncMegaLights();
  drainClusterJobs();
  tickChain(simNow, refresh);
  drainBandJobs(dt);
  drainCarveJobs(px, py, pz, visR);
  drainFxJobs();
  tickBlastLights(dt);
}

// Hardcore chains: a dense mass can have thousands of blocks due in one
// tick, so the cascade is processed in bounded batches. Carving stays
// per-block (each keeps its own radius-3 crater and 50 ms neighbour delay),
// but the whole batch presents once: one shared flash + one shared particle
// cloud, one liquid purge, one portal pass, and one budgeted remesh drain
// (queueBlastRefresh) instead of a synchronous rebuild avalanche per block.
const CHAIN_BLASTS_PER_TICK = 256;

// Delayed chained blasts: each queued TNT detonates with its own crater,
// cascading as blasts uncover more TNT. Same-tick blasts batch their
// presentation; band victims detonate on their own path immediately.
export function tickChain(now, refresh) {
  if (!pendingChain.size) return;
  const due = [];
  for (const [k, c] of pendingChain) {
    if (c.due <= now) {
      due.push(k);
      if (due.length >= CHAIN_BLASTS_PER_TICK) break;
    }
  }
  if (!due.length) return;
  const touched = [];
  const centers = [];
  const spheres = [];
  for (const k of due) {
    const c = pendingChain.get(k);
    pendingChain.delete(k);
    if (!c) continue;
    const kind = kindOf(c.kind);
    lit.delete(k);
    removeSprite(k, kind);
    if (kind.band) {
      explode(c.x, c.y, c.z, kind, refresh);
      continue;
    }
    carveNormalBlast(c.x, c.y, c.z, kind, touched);
    centers.push([c.x + 0.5, c.y + 0.5, c.z + 0.5]);
    spheres.push({ x: c.x, y: c.y, z: c.z, r: kind.radius });
  }
  if (!centers.length) return;
  spawnBlastFxBatch(centers, kindOf("normal"));
  purgeBlastLiquids(touched);
  notePoolEdit();
  if (onCraterFn) onCraterFn({ kind: "normal", spheres });
  // A lone chained blast keeps the snappy synchronous remesh; a batch goes
  // through the shared budgeted drain so no tick pays a rebuild avalanche.
  if (centers.length === 1) {
    if (refresh) refresh(touched);
  } else {
    notePortalFramesOnly(touched);
    queueBlastRefresh(touched);
  }
}

// One shared flash + one shared particle cloud for every normal blast in a
// batch, so a mass chain stays O(1) draw calls (particles are hard-capped in
// the backend).
function spawnBlastFxBatch(centers, kind) {
  // fogOff like the mega shells: a fogged flash reads black on the space sky.
  spawnFlashBatch({ centers, life: 0.28, size: 1, growth: 4.2, fogOff: true });
  spawnBurstBatch({ centers, count: kind.burst, fogOff: true });
}

function spawnBlastFx(x, y, z, kind) {
  if (typeof kind.spawnBlastFx === "function") {
    kind.spawnBlastFx(x, y, z, kind);
    return;
  }
  spawnFlash({ x: x + 0.5, y: y + 0.5, z: z + 0.5, fogOff: true });
  spawnBurst({ x: x + 0.5, y: y + 0.5, z: z + 0.5, count: kind.burst, fogOff: true });
}

// Carve one normal blast: clears the crater and queues neighbour TNT,
// handling displaced liquid and waking uncovered megas. Presentation
// (FX/purge/remesh) is the caller's, so chains can batch it.
function carveNormalBlast(cx, cy, cz, kind, touched) {
  const dk = cx + "," + cy + "," + cz;
  const fill = displaced.get(dk) ?? null;
  displaced.delete(dk);
  // Mega victims uncovered by a normal blast never cascade: they are pooled
  // after this carve, so the blocks stay in place until the pool consumes
  // them.
  wakeMegas = [];
  try {
    if (typeof kind.carveBlast === "function") {
      kind.carveBlast(cx, cy, cz, kind, queueChained, touched);
    } else {
      // Normal blast: open ball (strict sphere test) for a round crater at
      // the same radius; pools keep the closed ball below.
      carveSphere(cx, cy, cz, kind, touched, false, kind.radius, true);
    }
  } finally {
    const wake = wakeMegas;
    wakeMegas = null;
    for (const [wx, wy, wz] of wake) {
      if (pooling.has(wx + "," + wy + "," + wz)) continue;
      const wid = getBlock(wx, wy, wz);
      if (wid === AIR || !kindOfBlock(wid).pool) continue;
      const pt = explodePool(wx, wy, wz, kindOfBlock(wid));
      for (const c of pt) {
        if (!touched.some(([x, y, z]) => x === c[0] && y === c[1] && z === c[2])) touched.push(c);
      }
    }
  }
  // A record exists only while its TNT stands (TNT is manually unremovable,
  // records die at blast or world build), so fill needs no extra guard.
  // Clearing kinds (mega) leave air behind instead of restoring.
  if (fill !== null && !kind.clearsLiquids) {
    setBlock(cx, cy, cz, fill);
    if (!touched.some(([x, y, z]) => x === cx && y === cy && z === cz)) touched.push([cx, cy, cz]);
  }
}

// LOD keep rule (same as the ultra band path): blasted bodies keep their
// real meshes at any range, so craters survive departure instead of hiding
// under the intact proxy. Moon dims only — elsewhere these coordinates own
// no bodies. Members link within R/2 of each other, so sampling the pool
// members covers void-spanning chained pools; the ignition cell covers solo
// blasts.
function noteBlastBodies(cells) {
  if (!moonDimHas(dim)) return;
  const seed = activeBodySeed();
  for (const [x, y, z] of cells) {
    const b = planetBodyAtPlaced(x, y, z);
    if (b) noteBodyInteract(seed, b.key);
  }
}

function explode(cx, cy, cz, kind, refresh) {
  if (kind.band) {
    return explodeBand(cx, cy, cz, kind, refresh);
  }
  if (kind.pool) {
    const pooled = explodePool(cx, cy, cz, kind);
    purgeBlastLiquids(pooled);
    notePoolEdit();
    if (refresh) refresh(pooled);
    return pooled;
  }
  const touched = [];
  removeSprite(cx + "," + cy + "," + cz, kind);
  spawnBlastFx(cx, cy, cz, kind);
  noteBlastBodies([[cx, cy, cz]]);
  carveNormalBlast(cx, cy, cz, kind, touched);
  purgeBlastLiquids(touched);
  notePoolEdit();
  if (onCraterFn) onCraterFn({ kind: "normal", spheres: [{ x: cx, y: cy, z: cz, r: kind.radius }] });
  if (refresh) refresh(touched);
  if (kind.knockback) applyMegaKnockback(cx, cy, cz, kind);
  if (onBlast) onBlast(cx, cy, cz, kind.radius, kind.key);
  return touched;
}

// Vessel-collected obstacle TNT detonated as ONE manual-grade blast per
// kind-group, immediately in the sweep post-pass: megas merge into a single
// multi-seed pool union (one closure, one carve, one FX set — the same
// voxels and the same cost as one manual second click on the chain, never N
// sequential blasts), normals ride the manual chain machinery, ultras merge
// per wipe volume. Synchronous like the hand path — there is no pacing queue
// holding collected cells, so no collected cell can ever be lost to a
// dropped queue: whatever stays live (pool-owned, protected) simply stands
// for the next sweep exactly as after a manual blast.
export function detonateVesselTnts(cells, refresh) {
  const pools = new Map(); // kindKey -> { kind, seeds }
  const ultras = [];
  for (const [x, y, z] of cells) {
    const id = getBlock(x, y, z);
    if (!isTntLike(id)) continue;
    const k = kindOfBlock(id);
    if (k.band) ultras.push([x, y, z]);
    else if (k.pool) {
      let g = pools.get(k.key);
      if (!g) { g = { kind: k, seeds: [] }; pools.set(k.key, g); }
      g.seeds.push([x, y, z]);
    } else queueChained(x, y, z, kindOf("normal"));
  }
  for (const { kind, seeds } of pools.values()) detonateVesselPool(seeds, kind, refresh);
  if (ultras.length) detonateVesselUltras(ultras, refresh);
}
// One pooled blast over every collected seed of the kind: the same
// transitive walk as the manual path, fronted by all live seeds at once, so
// a whole chain (or field) goes in one union instead of one blast per cell.
// Seeds owned by a running pool stay out and stay live — the running pool
// (or the next sweep) owns them, never a dropped no-op.
function detonateVesselPool(seeds, kind, refresh) {
  const live = [];
  for (const [x, y, z] of seeds) {
    if (getBlock(x, y, z) !== kind.blockId) continue;
    if (pooling.has(x + "," + y + "," + z)) continue;
    live.push([x, y, z]);
  }
  if (!live.length) return;
  live.sort((a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2]);
  const job = startClusterJobs(live.map(([x, y, z]) => ({ x, y, z })), kind);
  if (!job) return;
  advanceClusterJob(job, Infinity);
  const { members, sized: local } = finishClusterJob(job);
  if (!members.length) return;
  // First seed anchors the overlays and the drain ordering like a manual
  // ignition on the chain.
  const [ax, ay, az] = live[0];
  const pooled = poolBlast(ax, ay, az, kind, members, local);
  purgeBlastLiquids(pooled);
  notePoolEdit();
  if (refresh) refresh(pooled);
}
// One band wipe per distinct wipe volume: same-band/box/body ultras merge,
// ignition cubes and sky gaps stay per-cell (their volumes never merge).
function detonateVesselUltras(seeds, refresh) {
  const seen = new Set();
  for (const [x, y, z] of seeds) {
    const id = getBlock(x, y, z);
    const kind = isTntLike(id) ? kindOfBlock(id) : null;
    if (!kind || !kind.band) continue;
    const key = vesselUltraKey(x, y, z);
    if (seen.has(key)) continue;
    seen.add(key);
    explodeBand(x, y, z, kind, refresh);
  }
}
function vesselUltraKey(x, y, z) {
  const { vol, band, body } = wipeVolumeAt(x, y, z);
  if (!vol) return "gap:" + x + "," + y + "," + z;
  if (body) return "body:" + activeBodySeed() + ":" + (body.key ?? band);
  if (vol.shape === "ball") return "ball:" + vol.cx + "," + vol.cy + "," + vol.cz + "," + vol.r;
  return "box:" + vol.x0 + "," + vol.y0 + "," + vol.z0 + "-" + vol.x1 + "," + vol.y1 + "," + vol.z1;
}

// Neighboring TNT is queued with a short delay instead of detonating
// synchronously, so chains read as a cascade with one flash/burst per block.
// The block is left in place until its delayed blast clears it.
function queueChained(x, y, z, kind) {
  const k = x + "," + y + "," + z;
  if (pendingChain.has(k)) return;
  const victim = lit.get(k);
  if (victim) {
    lit.delete(k);
    removeSprite(k, kindOf(victim.kind));
  }
  pendingChain.set(k, { x, y, z, kind: kind.key, due: simNow + kind.chainDelay });
}

// Live mega-position index: every placed mega block, removed as blasts
// consume it. The pool closure below walks this index (no voxel box scans),
// so clustering stays instant at any radius. Stale keys are harmless: every
// join revalidates through getBlock.
const megaIndex = new Set(); // "x,y,z"
export function trackMegaPlaced(x, y, z) {
  megaIndex.add(x + "," + y + "," + z);
  markClusterDirty();
}
function untrackMega(x, y, z) {
  megaIndex.delete(x + "," + y + "," + z);
  if (!clusterDirtyBatch) markClusterDirty();
}
// Shared overwrite cleanup for TNT-likes, injected into the unified cell
// clearer (world/clearcell.js): drops the placed index and snuffs any live
// fuse, chained blast or sprite — an overwritten TNT never detonates, lit
// or not. Lit/chain maps key off the cell, so the plain deletes below are
// safe no-ops when nothing is armed.
export function clearTntCell(x, y, z, oldId) {
  if (oldId === TNT) untrackRegularTnt(x, y, z);
  else if (kindOfBlock(oldId).pool) untrackMega(x, y, z);
  else return;
  cancelTNT(x, y, z);
}
// Single choke point for blast deletions: keeps the indexes in sync.
// Glowstone variants clear cheaply here (map deletes only); the halo tint
// follows from the carve remeshes, which read the live index.
function clearCell(x, y, z, touched) {
  if (isCellProtected(x, y, z)) return false;
  const id = getBlock(x, y, z);
  // A carved pine cell trims its garlands (overlay-only: no remesh needed,
  // the dress pass rebuilds from the dirty flag).
  dressNoteBreak(dim, x, y, z, id);
  // A bloom carries its petal hues — read before the clear below drops the
  // variant, so the debris throws the flower's own colors.
  const flowerColors = id === FLOWER ? flowerPetalColors(x, y, z) : null;
  clearCellState(x, y, z, id, clearTntCell);
  setBlock(x, y, z, AIR);
  recordBreak(x, y, z, id, { colors: flowerColors, cause: "blast" });
  if (y >= MOON_MIN_Y) noteMoonDirty(); // deferred across band wipes (see explodeBand)
  if (touched) touched.push([x, y, z]);
  return true;
}

// Spatial hash for mega clustering: cells sized to the max link radius, so a
// query radius <= 40 only ever visits the 27 neighbouring cells. Keeps the
// growth/linkage scans and the "inside the pool" test local instead of
// O(members x candidates) on a big pool.
const MEGA_CELL = MEGA_POOL_RADIUS_MAX;
const NORMAL_CHAIN_RADIUS = TNT_DEFAULTS.radius;
const NORMAL_CHAIN_RADIUS2 = NORMAL_CHAIN_RADIUS * NORMAL_CHAIN_RADIUS;
// Match the normal blast's open sphere, retaining only its six axis tips.
const NORMAL_CHAIN_OFFSETS = [];
for (let dx = -NORMAL_CHAIN_RADIUS; dx <= NORMAL_CHAIN_RADIUS; dx++)
  for (let dy = -NORMAL_CHAIN_RADIUS; dy <= NORMAL_CHAIN_RADIUS; dy++)
    for (let dz = -NORMAL_CHAIN_RADIUS; dz <= NORMAL_CHAIN_RADIUS; dz++) {
      const d2 = dx * dx + dy * dy + dz * dz;
      if (d2 > NORMAL_CHAIN_RADIUS2) continue;
      if (
        d2 >= NORMAL_CHAIN_RADIUS2 - 1 &&
        dx * dx !== NORMAL_CHAIN_RADIUS2 &&
        dy * dy !== NORMAL_CHAIN_RADIUS2 &&
        dz * dz !== NORMAL_CHAIN_RADIUS2
      ) continue;
      NORMAL_CHAIN_OFFSETS.push([dx, dy, dz]);
    }
function gridInsert(grid, x, y, z, val) {
  const k = Math.floor(x / MEGA_CELL) + "," + Math.floor(y / MEGA_CELL) + "," + Math.floor(z / MEGA_CELL);
  let b = grid.get(k);
  if (!b) { b = []; grid.set(k, b); }
  b.push(val);
}
function gridNear(grid, x, y, z, radius, fn) {
  const x0 = Math.floor((x - radius) / MEGA_CELL), x1 = Math.floor((x + radius) / MEGA_CELL);
  const y0 = Math.floor((y - radius) / MEGA_CELL), y1 = Math.floor((y + radius) / MEGA_CELL);
  const z0 = Math.floor((z - radius) / MEGA_CELL), z1 = Math.floor((z + radius) / MEGA_CELL);
  for (let gx = x0; gx <= x1; gx++)
    for (let gy = y0; gy <= y1; gy++)
      for (let gz = z0; gz <= z1; gz++) {
        const b = grid.get(gx + "," + gy + "," + gz);
        if (b) for (let i = 0; i < b.length; i++) fn(b[i]);
      }
}

// Upfront neighbor search over the mega index (no voxel scans). Growth via
// counted neighbours within the member's current R/2 (+50% compound each,
// capped at 40); linkage within its current R, transitively, until radii and
// membership stabilize. Terminates: membership and counted sets only grow
// (bounded by placed megas) and radii are capped. The candidate census is
// parsed once (the set is stable: take only re-adds indexed keys) and scanned
// through a spatial hash, so a big pool never re-parses the whole index every
// growth iteration.
function collectMegaCluster(sx, sy, sz, kind, maxMembers = Infinity) {
  const job = startClusterJob(sx, sy, sz, kind);
  if (!job) return { members: [], sized: [] };
  job.maxMembers = maxMembers;
  advanceClusterJob(job, Infinity);
  return finishClusterJob(job);
}

// Resumable closure: the census parses once up front; growth/linkage advance
// member by member in the exact sync order, so a sliced run reaches bit-for-bit
// the same fixpoint. Staleness (edit or pool flight) aborts the job.
function startClusterJob(sx, sy, sz, kind) {
  return startClusterJobs([{ x: sx, y: sy, z: sz }], kind);
}
// Multi-seed closure: the same transitive walk fronted by every seed at
// once, so one call consumes a whole collected field in one union. Seeds are
// taken in order (callers sort), growth/linkage unchanged — a single seed
// reaches bit-for-bit the same fixpoint as the wrapper above.
function startClusterJobs(seeds, kind) {
  const job = {
    kind, ver: clusterVersion, epoch: poolEpoch, fullSig: null,
    members: [], seen: new Set(),
    gx: [], gy: [], gz: [], gkey: [], grid: new Map(),
    phase: "grow", idx: 0, snap: null, grew: false, maxMembers: Infinity,
  };
  const take = (x, y, z) => {
    const k = x + "," + y + "," + z;
    if (job.seen.has(k) || pooling.has(k)) return false;
    if (getBlock(x, y, z) !== kind.blockId) return false;
    job.seen.add(k);
    megaIndex.add(k);
    job.members.push({ x, y, z, key: k, counted: new Set(), r: kind.radius, sg: -1, sl: -1 });
    return true;
  };
  job.take = take;
  let any = false;
  for (const s of seeds) if (take(s.x, s.y, s.z)) any = true;
  if (!any) return null;
  // Live candidates, parsed once (stale keys purged once).
  for (const key of megaIndex) {
    const a = key.indexOf(",");
    const b = key.indexOf(",", a + 1);
    const x = +key.slice(0, a), y = +key.slice(a + 1, b), z = +key.slice(b + 1);
    if (getBlock(x, y, z) !== kind.blockId) { megaIndex.delete(key); continue; }
    const i = job.gx.length;
    job.gx.push(x); job.gy.push(y); job.gz.push(z); job.gkey.push(key);
    gridInsert(job.grid, x, y, z, i);
  }
  return job;
}
// A rescan with an unchanged radius is provably sterile — the candidate
// census is frozen (version/epoch-guarded) and seen/counted only grow, so
// every in-reach candidate was already absorbed. sg/sl record the radius
// actually scanned (pre-growth), so a grown member re-scans its wider reach.
function growthStep(job, m) {
  const r = m.r;
  if (r === m.sg) return;
  const hR = r / 2, hR2 = hR * hR;
  const { gx, gy, gz, gkey, grid, kind } = job;
  gridNear(grid, m.x, m.y, m.z, hR, (i) => {
    const key = gkey[i];
    if (key === m.key || m.counted.has(key)) return;
    const dx = gx[i] - m.x, dy = gy[i] - m.y, dz = gz[i] - m.z;
    if (dx * dx + dy * dy + dz * dz > hR2) return;
    m.counted.add(key);
    m.r = megaPoolRadius(kind, 1 + m.counted.size);
    job.grew = true;
  });
  m.sg = r;
}
function linkageStep(job, m) {
  const r = m.r;
  if (r === m.sl) return;
  const R2 = r * r;
  const { gx, gy, gz, grid } = job;
  gridNear(grid, m.x, m.y, m.z, r, (i) => {
    const key = job.gkey[i];
    if (job.seen.has(key)) return;
    const dx = gx[i] - m.x, dy = gy[i] - m.y, dz = gz[i] - m.z;
    if (dx * dx + dy * dy + dz * dz > R2) return;
    if (job.take(gx[i], gy[i], gz[i])) job.grew = true;
  });
  m.sl = r;
}
// Returns true when the fixpoint is reached, false on budget-out, null when
// a placement or pool flight invalidated the job mid-run.
function advanceClusterJob(job, deadline) {
  if (job.ver !== clusterVersion || job.epoch !== poolEpoch) return null;
  const members = job.members;
  const over = () => false;
  const done = () => true;
  let guard = 0;
  // Coarse budget checks near the boom: deliberately overshoot the deadline
  // by up to one scan batch so the tail finishes instead of spilling sync.
  const mask = (job.checkEvery || 64) - 1;
  for (;;) {
    if (job.phase === "grow") {
      while (job.idx < members.length) {
        growthStep(job, members[job.idx++]);
        if ((++guard & mask) === 0 && performance.now() >= deadline) return over();
      }
      job.snap = members.slice();
      job.idx = 0;
      job.phase = "link";
    } else {
      while (job.idx < job.snap.length) {
        linkageStep(job, job.snap[job.idx++]);
        if ((++guard & mask) === 0 && performance.now() >= deadline) return over();
      }
      if (!job.grew) return done();
      // Lights-only cap: stop growing once enough members cover the capped
      // spots (detonation always passes Infinity, so gameplay stays exact).
      if (members.length >= job.maxMembers) return done();
      job.grew = false;
      job.phase = "grow";
      job.idx = 0;
      job.snap = null;
    }
  }
}
function finishClusterJob(job) {
  const sized = job.members.map((m) => ({ k: 1 + m.counted.size, r: m.r }));
  return { members: job.members, sized };
}

function queuePoolBoundaryChains(inRegion) {
  const regulars = regularTntIndex.get(dim);
  if (!regulars?.size) return;
  const normal = kindOf("normal");
  const targets = new Set();
  for (const k of regulars) {
    const a = k.indexOf(","), b = k.indexOf(",", a + 1);
    const x = +k.slice(0, a), y = +k.slice(a + 1, b), z = +k.slice(b + 1);
    if (getBlock(x, y, z) !== normal.blockId) {
      regulars.delete(k);
      continue;
    }
    if (!inRegion(x, y, z)) continue;
    for (const [dx, dy, dz] of NORMAL_CHAIN_OFFSETS) {
      const nx = x + dx, ny = y + dy, nz = z + dz;
      const nk = nx + "," + ny + "," + nz;
      if (!regulars.has(nk) || inRegion(nx, ny, nz)) continue;
      if (pendingChain.has(nk)) continue;
      if (getBlock(nx, ny, nz) !== normal.blockId) {
        regulars.delete(nk);
        continue;
      }
      targets.add(nk);
    }
  }
  for (const k of targets) {
    const a = k.indexOf(","), b = k.indexOf(",", a + 1);
    queueChained(+k.slice(0, a), +k.slice(a + 1, b), +k.slice(b + 1), normal);
  }
}

// One simultaneous blast for the whole cluster: every member carves its
// own crater and contributes a fireball lobe, widened by neighbours within
// R/2 (7.5) through the 15 / 22.5 / 33.75 / capped-40 curve. One knockback
// and one shake at the centroid, reaching the widest member crater.
function explodePool(cx, cy, cz, kind) {
  const { members, sized: local } = detoMegaCluster(cx, cy, cz, kind);
  if (!members.length) return [];
  return poolBlast(cx, cy, cz, kind, members, local);
}
// Shared pooled-blast body over one closure's members: one union carve with
// one FX set. The manual single-seed path and the vessel multi-seed batch
// detonate through exactly this, so both cost and voxels match.
function poolBlast(cx, cy, cz, kind, members, local) {
  beginClusterBatch(); // balanced by finishCarveJob (big path) or the finally below (small path)
  const mult = members.length;
  const radii = local.map((e) => e.r);
  const R = Math.max(...radii);
  for (const m of members) pooling.add(m.key);
  markPoolChanged();
  let deferredCarve = false;
  try {
    let ax = 0, ay = 0, az = 0;
    for (const m of members) {
      ax += m.x;
      ay += m.y;
      az += m.z;
    }
    ax /= mult;
    ay /= mult;
    az /= mult;
    // Pool-wide range for gameplay overlays and shake, capped so spread-out
    // pools never fill the sky. Rendered fireballs keep each member's crater.
    let Rfx = 0;
    for (let i = 0; i < members.length; i++) {
      const m = members[i];
      const d = Math.hypot(m.x - ax, m.y - ay, m.z - az) + radii[i];
      if (d > Rfx) Rfx = d;
    }
    Rfx = Math.min(MEGA_UNION_SHELL_R, Rfx);
    // Pin every body this pool touches (members plus ignition): the LOD
    // keep rule above, applied to the whole footprint.
    noteBlastBodies(members.map((m) => [m.x, m.y, m.z]).concat([[cx, cy, cz]]));
    // Member hash so "inside the pool" checks stay local (O(neighbours)
    // instead of O(members) per victim).
    const mgrid = new Map();
    for (let i = 0; i < members.length; i++) {
      gridInsert(mgrid, members[i].x, members[i].y, members[i].z, i);
    }
    const inRegion = (x, y, z) => {
      let hit = false;
      gridNear(mgrid, x, y, z, MEGA_POOL_RADIUS_MAX, (i) => {
        if (hit) return;
        const m = members[i], r = radii[i];
        const dx = x - m.x, dy = y - m.y, dz = z - m.z;
        if (dx * dx + dy * dy + dz * dz <= r * r) hit = true;
      });
      return hit;
    };
    queuePoolBoundaryChains(inRegion);
    // Lit fuses and queued blasts inside the region go off with the pool —
    // except ultras, which always detonate as their own band blast instead.
    for (const [k, t] of lit) {
      if (!inRegion(t.x, t.y, t.z)) continue;
      const tk = kindOf(t.kind);
      if (tk.band) {
        queueChained(t.x, t.y, t.z, tk);
        continue;
      }
      lit.delete(k);
      removeSprite(k, tk);
    }
    for (const [k, c] of pendingChain) {
      if (kindOf(c.kind).band) continue;
      if (inRegion(c.x, c.y, c.z)) pendingChain.delete(k);
    }
    // Small pools carve synchronously (snappy solo megas); big ones slice
    // across frames. Column estimate: one R=22.5 member is ~2k columns.
    let totalCols = 0;
    for (let i = 0; i < members.length; i++) totalCols += (2 * Math.ceil(radii[i]) + 1) ** 2;
    const styleKey = MEGA_STYLE_KEY;
    const lobes = members.map((m, i) => ({ x: m.x + 0.5, y: m.y + 0.5, z: m.z + 0.5, r: radii[i] }));
    // Knockback stays on R (max member crater): launch physics unchanged,
    // whatever the visual union looks like.
    applyMegaKnockback(ax, ay, az, kind, R);
    // Mob ejection rides the same centroid + R through the injected hook.
    if (onMegaPoolFn) onMegaPoolFn({ x: ax, y: ay, z: az, R, members, radii });
    // Gameplay overlays and shake share one pool-wide centroid/range.
    if (onBlast) onBlast(ax, ay, az, Rfx, kind.key);
    if (totalCols <= 2600) {
      const touched = [];
      for (let i = 0; i < members.length; i++) {
        carveSphere(members[i].x, members[i].y, members[i].z, kind, touched, true, radii[i]);
      }
      // Each pooled mega restores the liquid it was placed in, if any —
      // unless it clears liquids, in which case its cell stays air.
      const seen = new Set();
      for (const [x, y, z] of touched) seen.add(x + "," + y + "," + z);
      for (const m of members) {
        const dk = m.x + "," + m.y + "," + m.z;
        const fill = displaced.get(dk) ?? null;
        displaced.delete(dk);
        if (fill !== null && !kind.clearsLiquids) {
          setBlock(m.x, m.y, m.z, fill);
          if (!seen.has(dk)) { seen.add(dk); touched.push([m.x, m.y, m.z]); }
        }
      }
      // Instant carve for the small path; the batched fireballs queue
      // and drains end-of-tick (same frame). Remesh goes through the budgeted
      // drain (1–2 frames, hidden under the fireball) instead of freezing on
      // synchronous rebuilds.
      fxJobs.push({ x: ax, y: ay, z: az, kind, k: mult, share: 1, shells: true, key: styleKey, delay: 0, R: Rfx, lobes });
      poolLight(ax, ay, az, Rfx, styleKey);
      notePoolEdit();
      purgeBlastLiquids(touched);
      notePortalFramesOnly(touched);
      queueBlastRefresh(touched);
      return [];
    }
    // Big-pool path: one light up front, one simultaneous batched fireball set,
    // carve drains in slices. The member blocks are removed immediately;
    // overlapping crater volume is then visited once through the union.
    fxJobs.push({ x: ax, y: ay, z: az, kind, k: mult, share: 1, shells: true, key: styleKey, delay: 0, R: Rfx, lobes });
    const touched = [];
    for (const m of members) {
      if (getBlock(m.x, m.y, m.z) === kind.blockId) clearCell(m.x, m.y, m.z, touched);
    }
    const B = dimBound();
    const xRanges = members.map((m, i) => ({
      i,
      x0: Math.max(-B, Math.ceil(m.x - radii[i])),
      x1: Math.min(B, Math.floor(m.x + radii[i])),
    })).sort((a, b) => a.x0 - b.x0);
    let buildXMax = -B;
    for (const e of xRanges) if (e.x1 > buildXMax) buildXMax = e.x1;
    // Member x-index, sorted once: each column binary-searches the query
    // window instead of scanning the whole pool or hashing a grid.
    const n = members.length;
    const mx = new Float64Array(n), mz = new Float64Array(n), mr = new Float64Array(n), my = new Float64Array(n);
    for (let i = 0; i < n; i++) { const m = members[i]; mx[i] = m.x; mz[i] = m.z; mr[i] = radii[i]; my[i] = m.y; }
    const ox = new Array(n);
    for (let i = 0; i < n; i++) ox[i] = i;
    ox.sort((a, b) => mx[a] - mx[b]);
    const sx = new Float64Array(n);
    for (let i = 0; i < n; i++) sx[i] = mx[ox[i]];
    const flat = { mx, mz, mr, my, ox, sx };
    // Vertical anchor per chunk column: the lowest member in its footprint,
    // so ordering can prioritize a tall pool's floor over its top.
    const chunkMinY = new Map();
    for (const m of members) {
      const ck = Math.floor(m.x / 16) + "_" + Math.floor(m.z / 16);
      const prev = chunkMinY.get(ck);
      if (prev === undefined || m.y < prev) chunkMinY.set(ck, m.y);
    }
    const job = {
      members: [...members], radii: [...radii], kind, flat,
      columnsReady: false, order: [], oi: 0, lx: undefined, ly: undefined, lz: undefined,
      xRanges, xStart: 0, activeMembers: [],
      buildX: xRanges[0].x0 - 1, buildXMax,
      zIntervals: [], zIntervalIndex: 0, buildZ: null, buildZEnd: -1,
      buckets: new Map(), chunkLeft: new Map(), ox: cx, oy: cy, oz: cz, prebuilt: new Set(), chunkMinY,
      dirty: new Set(), ready: new Set(),
      touched, carveDone: false,
    };
    carveJobs.push(job);
    deferredCarve = true;
    boostBlastRemesh();
    // No blastRefreshPending for the member cells: the job's own chunkLeft /
    // ready machinery covers those chunks in order instead of flooding the
    // shared queue with thousands of duplicate keys that would cannibalize
    // the remesh budget. Portals and liquids are still handled at finish.
    poolLight(ax, ay, az, Rfx, styleKey);
    notePoolEdit();
    jumpstartImmediate(job, cx, cz);
    return [];
  } finally {
    if (!deferredCarve) {
      for (const m of members) pooling.delete(m.key);
      markPoolChanged();
      endClusterBatch();
    }
  }
}

function carveSphere(cx, cy, cz, kind, touched, pool = false, Reff = kind.radius, open = false) {
  const R = Reff;
  // Clear the ignited block itself first so its cell refreshes even in air.
  if (isTntLike(getBlock(cx, cy, cz))) clearCell(cx, cy, cz, touched);
  for (let x = Math.max(-dimBound(), Math.ceil(cx - R)); x <= Math.min(dimBound(), Math.floor(cx + R)); x++) {
    carvePoolColumn(x, { x: cx, y: cy, z: cz }, R, kind, touched, pool, open);
  }
}
// One x-column of a sphere carve: column-top clamp first, sphere test per cell.
// Normal blasts use the open ball (strict test); mega-pool union carving uses
// the closed ball.
function carvePoolColumn(x, m, R, kind, touched, pool = true, open = false) {
  const R2 = R * R;
  for (let z = Math.max(-dimBound(), Math.ceil(m.z - R)); z <= Math.min(dimBound(), Math.floor(m.z + R)); z++) {
    // Bounded dims keep the y = 0 floor uncarved; infinite dims carve
    // the full sphere (key range is the only floor, far out of reach).
    const yLo = dimInfinite() ? Math.ceil(m.y - R) : Math.max(1, Math.ceil(m.y - R));
    let yHi = Math.floor(m.y + R);
    // Skip the air above the terrain: only the blast at or below the
    // column top can hit anything (same cells as before, half the scan).
    const top = topAt(dim, x, z);
    if (top < yHi) yHi = top;
    if (top < yLo) continue;
    for (let y = yLo; y <= yHi; y++) {
      carvePoolCell(x, y, z, m.x, m.y, m.z, R2, kind, touched, pool, open);
    }
  }
}
// Union intervals for one projected column, shared by both query paths:
// members whose crater reaches (x, z), merged into disjoint y ranges.
function mergeColumnIntervals(intervals) {
  if (!intervals.length) return null;
  intervals.sort((a, b) => a[0] - b[0]);
  const out = [];
  let y0 = intervals[0][0], y1 = intervals[0][1];
  for (let i = 1; i < intervals.length; i++) {
    const [lo, hi] = intervals[i];
    if (lo <= y1 + 1) {
      if (hi > y1) y1 = hi;
    } else {
      out.push([y0, y1]);
      y0 = lo;
      y1 = hi;
    }
  }
  out.push([y0, y1]);
  return out;
}
// Union intervals for one projected column: members are x-sorted once per
// pool, each column binary-searches the [x-40, x+40] window and applies the
// same per-member radius test as the old grid walk — identical visited set
// (query window is the member radius cap) with no Map/string/callback cost,
// dense and wide pools alike. Ranges accumulate in scratch buffers (no per-
// column allocation); dense columns resolve through a difference array
// (covered ⟺ prefix sum > 0, exactly the merged union) instead of paying
// thousands of pair allocations plus a comparator sort, sparse columns keep
// the classic pair list + merge.
let spanLo = new Float64Array(1024);
let spanHi = new Float64Array(1024);
let spanDiff = new Int32Array(4096);
function columnIntervals(job, x, z) {
  const top = topAt(dim, x, z);
  if (!dimInfinite() && top < 1) return null;
  const { mx, mz, mr, my, ox, sx } = job.flat;
  const x0 = x - MEGA_POOL_RADIUS_MAX, x1 = x + MEGA_POOL_RADIUS_MAX;
  let lo = 0, hi = sx.length;
  while (lo < hi) { const m = (lo + hi) >> 1; if (sx[m] < x0) lo = m + 1; else hi = m; }
  const start = lo;
  lo = start; hi = sx.length;
  while (lo < hi) { const m = (lo + hi) >> 1; if (sx[m] <= x1) lo = m + 1; else hi = m; }
  const cap = hi - start;
  if (spanLo.length < cap) { spanLo = new Float64Array(cap); spanHi = new Float64Array(cap); }
  // Pass 1: ranges into scratch, plus extent. No allocation.
  let n = 0, gmin = Infinity, gmax = -Infinity;
  for (let k = start; k < hi; k++) {
    const i = ox[k];
    const dx = x - mx[i], dz = z - mz[i];
    const R = mr[i], R2 = R * R;
    const h2 = dx * dx + dz * dz;
    if (h2 > R2) continue;
    const yRadius = Math.sqrt(Math.max(0, R2 - h2));
    const yLo = dimInfinite() ? Math.max(-dimBound(), Math.ceil(my[i] - yRadius)) : Math.max(1, Math.ceil(my[i] - yRadius));
    const yHi = Math.min(top, dimInfinite() ? Math.min(dimBound(), Math.floor(my[i] + yRadius)) : Math.floor(my[i] + yRadius));
    if (yLo > yHi) continue;
    spanLo[n] = yLo;
    spanHi[n] = yHi;
    n++;
    if (yLo < gmin) gmin = yLo;
    if (yHi > gmax) gmax = yHi;
  }
  if (!n) return null;
  const span = gmax - gmin;
  if (n * 4 > span) {
    if (spanDiff.length < span + 2) spanDiff = new Int32Array(span + 2);
    spanDiff.fill(0, 0, span + 2);
    for (let i = 0; i < n; i++) { spanDiff[spanLo[i] - gmin]++; spanDiff[spanHi[i] - gmin + 1]--; }
    const out = [];
    let run = -1, acc = 0;
    for (let y = 0; y <= span; y++) {
      acc += spanDiff[y];
      if (acc > 0) { if (run < 0) run = y; }
      else if (run >= 0) { out.push([gmin + run, gmin + y - 1]); run = -1; }
    }
    if (run >= 0) out.push([gmin + run, gmax]);
    return out.length ? out : null;
  }
  const intervals = [];
  for (let i = 0; i < n; i++) intervals.push([spanLo[i], spanHi[i]]);
  return mergeColumnIntervals(intervals);
}

function carvePoolCell(x, y, z, cx, cy, cz, R2, kind, touched, pool, open = false) {
  const dx = x - cx, dy = y - cy, dz = z - cz;
  const d2 = dx * dx + dy * dy + dz * dz;
  if (d2 > R2) return;
  if (open && d2 >= R2 - 1 && dx * dx !== R2 && dy * dy !== R2 && dz * dz !== R2) {
    // Open ball: trim the corner shell just inside R (it voxelizes as a
    // square at this radius) but keep the six axis tips, so the crater
    // reads round at the same reach and depth.
    return;
  }
  carvePoolCellContents(x, y, z, kind, touched, pool);
}
// Per-id cell class cache for the carve fast path (see carvePoolCellContents).
const CELL_CLS = [];
function carvePoolCellContents(x, y, z, kind, touched, pool) {
  const bid = getBlock(x, y, z);
  if (bid === AIR) return;
  // Bit0 liquid, bit1 TNT-like, memoized per block id: one indexed access
  // instead of repeated registry lookups on every carved cell.
  let cls = CELL_CLS[bid];
  if (cls === undefined) {
    cls = (isLiquid(bid) ? 1 : 0) | (isTntLike(bid) ? 2 : 0);
    CELL_CLS[bid] = cls;
  }
  // Liquids survive blasts unless the kind clears them; otherwise
  // the blast passes through them. Custom carveBlast tiers must keep
  // this guard.
  if ((cls & 1) && !kind.clearsLiquids) return;
  const victimKind = (cls & 2) ? kindOfBlock(bid) : null;
  // Ultras never pool and are never consumed: any carve uncovering one
  // queues its own band blast instead.
  if (victimKind && victimKind.band) {
    queueChained(x, y, z, victimKind);
    return;
  }
  if (victimKind && !victimKind.pool && !pool) {
    queueChained(x, y, z, victimKind);
    return;
  }
  if (victimKind && victimKind.pool && !pool && wakeMegas) {
    // Normal carve leaves mega victims standing for the pool.
    wakeMegas.push([x, y, z]);
    return;
  }
  // Silent consume (pool members and stragglers, normals inside a pool,
  // ordinary cells): one protected-aware write first — setBlock refuses
  // protected cells itself — and indexes clear only when the voxel really
  // went, so a protected glowstone keeps its color variant instead of
  // reverting to the default green.
  if (setBlock(x, y, z, AIR)) {
    dressNoteBreak(dim, x, y, z, bid);
    const flowerColors = bid === FLOWER ? flowerPetalColors(x, y, z) : null;
    clearCellState(x, y, z, bid, clearTntCell);
    recordBreak(x, y, z, bid, { colors: flowerColors, cause: "blast" });
    touched.push([x, y, z]);
  }
}

export function litCount() {
  return lit.size;
}

export function pendingCount() {
  return pendingChain.size;
}
