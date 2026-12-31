// Farm-livestock specs and pen-spawn policy, three-free (headless-testable).
// Visuals (farm.js) build meshes from LIVESTOCK_SPECS; movement dispatches
// on the registry capability flags (walk + float for pig, cow and cat).
// Anticipated kinds reuse the same shape: chicken/wolf add jump,
// fish swaps walk+float for swim, birds add fly.
import { AIR, BLOCK_INFO, CLOUD, LEAVES, LOG, MOON, isLiquid } from "../core/blocks.js";
import { hash2 } from "../core/noise.js";

export const PIG_COUNT = 4;
export const COW_COUNT = 4;
// Float rule: 2/3 of the body out of the water — the submerged fraction of
// the body height below the liquid surface (master used 1/2).
export const MOB_FLOAT_FRAC = 1 / 3;
export const FARM_WALK_DIVISOR = 2.2;

// Quadruped body plan, in body-length units straight from master's pig/cow
// builders: a new farm animal is data here, never a builder fork.
// drop is the deepest legal step down, stepUp the highest legal step UP
// — DRY windows only, per kind (pig/cow 1: stairs climb like they
// descend, through the generalized step hop; the cat steps 5 dry — see
// its spec). Wet entry/exit windows are NOT per-kind: the global
// WET_STEP = 1 rule below caps every mob's liquid step at one block.
export const LIVESTOCK_SPECS = {
  pig: {
    hw: 0.32, h: 0.92, drop: 1, stepUp: 1, label: "Pig",
    body: { size: [0.86, 0.62, 1.16], at: [0, 0.6, 0] },
    head: { size: [0.52, 0.52, 0.46], at: [0, 0.76, 0.68] },
    snout: { size: [0.3, 0.2, 0.14], at: [0, 0.68, 0.94] },
    eyes: { size: [0.08, 0.08, 0.02], at: [[-0.16, 0.86, 0.92], [0.16, 0.86, 0.92]] },
    legs: { size: [0.22, 0.34, 0.22], at: [[-0.3, 0.17, -0.38], [0.3, 0.17, -0.38], [-0.3, 0.17, 0.38], [0.3, 0.17, 0.38]] },
    tail: { kind: "coil", at: [0, 0.66, -0.58], segs: 5 },
    colors: { body: 0xf2aeb2, leg: 0x8f5a5e, snout: 0xd98286 },
  },
  cow: {
    hw: 0.32, h: 1.3, drop: 1, stepUp: 1, label: "Cow",
    body: { size: [0.9, 0.72, 1.26], at: [0, 0.78, 0] },
    spots: [
      { size: [0.28, 0.02, 0.32], at: [0.12, 1.15, -0.18] },
      { size: [0.22, 0.02, 0.26], at: [-0.18, 1.15, 0.24] },
    ],
    head: { size: [0.56, 0.56, 0.48], at: [0, 0.96, 0.74] },
    snout: { size: [0.32, 0.18, 0.14], at: [0, 0.84, 1.0] },
    nostrils: { size: [0.06, 0.06, 0.02], at: [[-0.08, 0.84, 1.08], [0.08, 0.84, 1.08]] },
    horns: { size: [0.08, 0.14, 0.08], at: [[-0.28, 1.18, 0.68], [0.28, 1.18, 0.68]] },
    eyes: { size: [0.08, 0.08, 0.02], at: [[-0.18, 1.04, 0.99], [0.18, 1.04, 0.99]] },
    legs: { size: [0.24, 0.46, 0.24], at: [[-0.32, 0.23, -0.42], [0.32, 0.23, -0.42], [-0.32, 0.23, 0.42], [0.32, 0.23, 0.42]] },
    tail: { kind: "strand", at: [0, 1.02, -0.63] },
    colors: { body: 0xf5f0eb, spot: 0x3b342f, leg: 0x6b5a48, snout: 0xde9aa0 },
  },
  // Master's cat, body plan as data: hw/h are his baby-villager AABB
  // (0.16/0.98), parts straight from makeCatMesh. Same farm capabilities
  // as pig/cow (walk + float + grabbable) but steps 5 up/down ON DRY
  // ground (drop/stepUp 5 through the generalized step hop); wet
  // entry/exit stays capped at the global WET_STEP 1 like every mob.
  // Three robes,
  // equiprobable (master weighted ginger ×2; here uniform): each robe is
  // a full color map — body coat, light belly/muzzle/tail-tip (coat-role
  // parts: they take the debug tint exactly), pink nose, eyes (ink —
  // except the black robe's green eyes, so they read on dark fur); legs
  // take the robe body color. No back stripes.
  cat: {
    hw: 0.16, h: 0.98, drop: 5, stepUp: 5, label: "Cat",
    body: { size: [0.3, 0.28, 0.55], at: [0, 0.42, 0] },
    head: { size: [0.3, 0.28, 0.28], at: [0, 0.68, 0.36] },
    snout: { size: [0.16, 0.1, 0.1], at: [0, 0.63, 0.52], slot: "coatmark" },
    ears: { size: [0.1, 0.12, 0.05], at: [[-0.1, 0.86, 0.32], [0.1, 0.86, 0.32]] },
    // Eyes are touching plates on the head front (cow-eye style), never sunk in.
    eyes: { size: [0.0408, 0.048, 0.01], at: [[-0.09, 0.72, 0.505], [0.09, 0.72, 0.505]] },
    extras: [
      // Color markings are flush faces-only shells (3mm proud of the host
      // surface, anti-z-fight only) or touching plates — never through-boxes,
      // whose buried faces slice through the translucent ghost pools. Belly:
      // the shell spans only the part below the body (bottom 0.247, top face
      // omitted against the body's underside). The back carries no stripes.
      // Structural parts (body/head/snout/ears/legs/tail) stay boxes, so a
      // translucent cat reads as assembled blocks like cow/pig.
      { size: [0.226, 0.033, 0.406], at: [0, 0.2635, 0.02], color: "light", slot: "coatmark", faces: ["-y", "+x", "-x", "+z", "-z"] },
      { size: [0.06, 0.05, 0.02], at: [0, 0.67, 0.58], color: "nose", slot: "nose" },
    ],
    legs: { size: [0.11, 0.3, 0.11], at: [[-0.1, 0.15, -0.18], [0.1, 0.15, -0.18], [-0.1, 0.15, 0.18], [0.1, 0.15, 0.18]] },
    tail: {
      kind: "upright", at: [0, 0.74, -0.3],
      parts: [
        // Tail constants scaled about the base end (planted in the rump),
        // so the shorter tail stays attached.
        { size: [0.08, 0.315, 0.08], at: [0, -0.0667, 0.0101], color: "body", rotX: -0.15 },
        // Tail tip: open-bottom shell sleeve 3mm proud of the tail surface.
        { size: [0.086, 0.0742, 0.086], at: [0, 0.0733, -0.0144], color: "light", slot: "coatmark", rotX: -0.15, faces: ["+y", "+x", "-x", "+z", "-z"] },
      ],
    },
    robes: [
      { body: 0xdd8a3c, light: 0xf5f0e6, nose: 0xd98a94, snout: 0xf5f0e6, eye: 0x111111 },
      { body: 0x1a1a1a, light: 0xf5f0e6, nose: 0xd98a94, snout: 0xf5f0e6, eye: 0x3d9e63 },
      { body: 0xf5f0e6, light: 0xc9c5bd, nose: 0xd98a94, snout: 0xc9c5bd, eye: 0x111111 },
    ],
  },
  // Master's wolf, body plan as data at master's size (scaled down below,
  // _wolfS): hw/h are his AABB (0.30/0.90), parts
  // straight from makeWolfMesh. Same farm capabilities and dry windows as
  // pig/cow (walk + float + grabbable, drop/stepUp 1) — NOT master's
  // jumping kind: the collar master keeps hidden (WOLF_SHOW_COLLAR=false)
  // is dropped, and the single grey fur needs no robes. Belly/tail shades
  // are master's darken(fur, 0.72/0.58); ears take master's dark ear
  // colour (the ears.color/coat keys in farm.js); the belly is a flush
  // shell over the band the master's box shows below the body, so no
  // buried face slices the translucent ghost pools. Debug paint roles
  // come from the normative slot table (PAINT_ROLES) like every farm
  // kind — no per-piece coat fields anywhere in the specs.
  wolf: {
    hw: 0.30, h: 0.90, drop: 1, stepUp: 1, label: "Wolf",
    body: { size: [0.92, 0.58, 1.18], at: [0, 0.62, 0] },
    head: { size: [0.54, 0.52, 0.56], at: [0, 0.82, 0.74] },
    snout: { size: [0.34, 0.24, 0.44], at: [0, 0.74, 1.08] },
    ears: { size: [0.16, 0.20, 0.12], at: [[-0.18, 1.14, 0.72], [0.18, 1.14, 0.72]], color: "ear" },
    eyes: { size: [0.08, 0.08, 0.02], at: [[-0.16, 0.92, 1.02], [0.16, 0.92, 1.02]] },
    extras: [
      { size: [0.72, 0.06, 0.82], at: [0, 0.30, 0.05], color: "belly", faces: ["-y", "+x", "-x", "+z", "-z"] },
      { size: [0.14, 0.10, 0.08], at: [0, 0.78, 1.30], color: "nose", slot: "nose" },
    ],
    legs: { size: [0.18, 0.38, 0.18], at: [[-0.28, 0.19, -0.40], [0.28, 0.19, -0.40], [-0.28, 0.19, 0.40], [0.28, 0.19, 0.40]] },
    tail: {
      kind: "upright", at: [0, 0.60, -0.72],
      parts: [{ size: [0.20, 0.20, 0.42], at: [0, 0, 0], color: "tail", rotX: 0.35 }],
    },
    colors: { body: 0xc8cdd2, leg: 0xc8cdd2, snout: 0xd9c1a5, belly: 0x909497, tail: 0x74777a, ear: 0x1a1a1a, nose: 0x111111 },
  },
};

// Master's villager, body plan as data: hw/h are his AABB (0.27/1.82) and
// the visual top is authored to EXACTLY that h (master's mesh peaked at
// 2.10 over a 1.82 box — here Y is compressed ×1.82/2.10 so the physics
// height and the silhouette agree: the adult fits a 2-high opening).
// Robe palettes: four colors (blue/green/red/yellow), trim = body
// ×0.55 (darker same hue for arms/collar), as full robe color maps
// (skin/nose/shoe/eye are robe-invariant constants repeated per robe,
// the cat pattern). The crossed arms/collar take the robe's dark tone in the
// `trim` paint slot. Eyes are touching face plates (cow-eye
// style) — the merged vertex-color geometry has no face texture, so
// brows/mouth are dropped. No snout/tail: the builder treats every
// part as optional. The baby is the same spec uniformly scaled
// (×0.98/1.82), hw pinned to master's baby 0.16 (the cat's AABB) —
// h 0.98 fits a 1-high opening.
function scaleBoxPart(p, s) {
  const at = Array.isArray(p.at?.[0])
    ? p.at.map((a) => a.map((v) => v * s))
    : p.at.map((v) => v * s);
  return { ...p, at, ...(p.size ? { size: p.size.map((v) => v * s) } : {}),
    ...(p.parts ? { parts: p.parts.map((q) => scaleBoxPart(q, s)) } : {}) };
}
// Uniformly scale every drawn part of a plan (tail anchor and parts too).
const PART_KEYS = ["body", "head", "snout", "nostrils", "horns", "ears", "eyes", "legs", "tail", "spots", "extras"];
function scalePlan(spec, s) {
  const out = { ...spec };
  for (const k of PART_KEYS) {
    if (!spec[k]) continue;
    out[k] = Array.isArray(spec[k]) ? spec[k].map((p) => scaleBoxPart(p, s)) : scaleBoxPart(spec[k], s);
  }
  return out;
}
function villagerSpec(label, hw, h) {
  const robe = (body, dark) => ({
    body, dark,
    skin: 0xc19a78, nose: 0xb0805a, leg: 0x6b4a33, eye: 0x1a1a1a,
  });
  return {
    hw, h, drop: 1, stepUp: 1, label,
    body: { size: [0.64, 0.971, 0.38], at: [0, 0.641, 0] },
    head: { size: [0.66, 0.537, 0.66], at: [0, 1.551, 0], color: "skin", slot: "skin" },
    eyes: { size: [0.09, 0.08, 0.02], at: [[-0.17, 1.6, 0.34], [0.17, 1.6, 0.34]] },
    extras: [
      { size: [0.24, 0.22, 0.24], at: [0, 1.21, 0], color: "skin", slot: "skin" },
      { size: [0.2, 0.191, 0.32], at: [0, 1.473, 0.49], color: "nose", slot: "snout" },
      { size: [0.36, 0.087, 0.02], at: [0, 1.144, 0.2], color: "dark", slot: "trim" },
      { size: [0.14, 0.364, 0.14], at: [-0.31, 0.971, 0.18], color: "dark", slot: "trim", rotX: -0.47 },
      { size: [0.14, 0.364, 0.14], at: [0.31, 0.971, 0.18], color: "dark", slot: "trim", rotX: -0.47 },
      { size: [0.76, 0.113, 0.14], at: [0, 0.808, 0.275], color: "dark", slot: "trim", rotX: -0.47 },
    ],
    legs: { size: [0.22, 0.16, 0.24], at: [[-0.15, 0.08, 0], [0.15, 0.08, 0]] },
    robes: [
      robe(0x003ea1, 0x002259),
      robe(0x007439, 0x00401f),
      robe(0xac1229, 0x5f0a17),
      robe(0xb58900, 0x644b00),
    ],
  };
}
const _villagerAdult = villagerSpec("Villager", 0.27, 1.82);
const _babyS = 0.98 / 1.82;
LIVESTOCK_SPECS.villager = _villagerAdult;
LIVESTOCK_SPECS.baby_villager = { ...scalePlan(_villagerAdult, _babyS), hw: 0.16, h: 0.98, label: "Villager Baby" };
// The wolf is master's plan scaled down so its ear crown (1.24) fits under
// one block like the cat's (0.98): a 2x1 body, tail to snout.
const _wolfS = 0.98 / 1.24;
LIVESTOCK_SPECS.wolf = {
  ...scalePlan(LIVESTOCK_SPECS.wolf, _wolfS),
  hw: LIVESTOCK_SPECS.wolf.hw * _wolfS, h: LIVESTOCK_SPECS.wolf.h * _wolfS,
};

// Wet step window (normative, global): liquid entry/exit steps cap at
// 1 for EVERY mob — banks only, never a wet multi-hop. The per-kind
// custom `stepUp`/`drop` in the specs below is DRY-only; wet reads go
// through this one constant (step.js wetStepUpOf/wetDropOf re-export
// it, liquidcolumn reads it directly) — no per-kind or per-mob wet
// override exists anywhere.
export const WET_STEP = 1;

// Per-mob color map: robe index into spec.robes when the kind carries
// variants, else the single spec.colors (pig/cow).
export function specColors(spec, robe = 0) {
  return spec?.robes?.[robe] ?? spec?.robes?.[0] ?? spec?.colors ?? {};
}

// Equally-likely robe draw (0 for variant-less kinds).
export function pickRobe(spec, rand = Math.random) {
  const n = spec?.robes?.length ?? 0;
  return n ? Math.floor(rand() * n) % n : 0;
}

// Coat roles (the ?color=1 debug paint, paint.js): `colors.body` / robe
// `body` is the coat; every part carries a role — "coat" (renders the
// tint hex EXACTLY, whatever the natural robe: a black cat turns pure
// blue, not a blue-tinted black), "shade" (the tint scaled by the part's
// relative luminance against the coat, clamped 0..1 — legs:
// coat-derived shading), "fixed" (the natural color, untouched —
// eyes, spots, contrast markings). A part's role is its spec `coat` field
// when present, else the builder default in farm.js (body-colored parts
// coat, leg-colored shade, everything else fixed). Pure hex math.
export function hexLum(hex) {
  const r = ((hex >> 16) & 255) / 255, g = ((hex >> 8) & 255) / 255, b = (hex & 255) / 255;
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
export function scaledHex(hex, f) {
  const ch = (v) => Math.max(0, Math.min(255, Math.round(v * f)));
  return (ch((hex >> 16) & 255) << 16) | (ch((hex >> 8) & 255) << 8) | ch(hex & 255);
}
export function coatShadeFactor(partHex, bodyHex) {
  const body = hexLum(bodyHex ?? 0xffffff);
  return body > 1e-6 ? Math.min(1, Math.max(0, hexLum(partHex) / body)) : 1;
}
export function resolveCoatColor(tintHex, role, partHex, bodyHex) {
  if (tintHex == null) return partHex;
  if (role === "coat") return tintHex;
  if (role === "shade") return scaledHex(tintHex, coatShadeFactor(partHex, bodyHex));
  return partHex;
}

// Normative paint roles (ARCHITECTURE.md, "Paint roles"): every farm
// quadruped part carries an anatomical SLOT, and the slot alone decides
// its debug-paint role — specs never carry a per-piece coat override,
// so a future mob inherits this table by construction (adding a slot
// means adding a row here in the same commit). Markings: spots,
// stripes and bellies share the `marking` slot; the nose piece
// (nostrils or a nose extra) is `nose`. The cat's coat-exact markings
// (belly, muzzle, tail tip) carry the `coatmark` slot instead.
export const PAINT_SLOTS = ["body", "head", "snout", "nose", "eyes", "ears", "horns", "marking", "coatmark", "legs", "tail", "skin", "trim"];
export const PAINT_ROLES = {
  body: "coat", head: "coat", coatmark: "coat", skin: "coat",
  ears: "shade", tail: "shade", snout: "shade", legs: "shade", marking: "shade", trim: "shade",
  nose: "fixed", eyes: "fixed", horns: "fixed",
};
export function paintRole(slot) {
  const role = PAINT_ROLES[slot];
  if (!role) throw new Error(`Unknown paint slot: ${slot}`);
  return role;
}

// The drawn body, one list: every box of a kind with its anatomical slot
// and colour key. The mesh builder (farm.js) bakes exactly these boxes and
// specCircles measures exactly these boxes, so what is drawn and what the
// body measures can never disagree. "tail" boxes are relative to the tail
// anchor (`spec.tail.at`), like the instanced tail mesh.
export function drawnParts(spec, which) {
  if (which === "tail") {
    const t = spec.tail;
    if (!t) return [];
    if (t.kind === "upright") return t.parts.map((p) => ({ slot: "tail", ...p }));
    if (t.kind === "coil") {
      return Array.from({ length: t.segs }, (_, i) => ({
        slot: "tail", color: "body", size: [0.08, 0.08, 0.08],
        at: [Math.cos(i * 2.4) * 0.045, Math.sin(i * 2.4) * 0.045, -0.02 - i * 0.055],
      }));
    }
    return [
      { slot: "tail", color: "body", size: [0.09, 0.55, 0.09], at: [0, -0.27, -0.03] },
      { slot: "tail", color: "leg", size: [0.13, 0.13, 0.13], at: [0, -0.58, -0.03] },
    ];
  }
  // Every part is optional data (the biped villagers carry no snout or
  // ears). One spec entry may stand at several places (`at` list).
  const out = [];
  const add = (part, slot, color) => {
    if (!part) return;
    for (const at of Array.isArray(part.at[0]) ? part.at : [part.at]) out.push({ slot, color, ...part, at });
  };
  add(spec.body, "body", "body");
  for (const p of spec.spots ?? []) add(p, "marking", "spot");
  add(spec.head, "head", "body");
  add(spec.snout, "snout", "snout");
  add(spec.nostrils, "nose", "ink");
  add(spec.horns, "horns", "horn");
  add(spec.ears, "ears", "body");
  add(spec.eyes, "eyes", "eye");
  for (const p of spec.extras ?? []) add(p, "marking", "body");
  return out;
}

// Exact extents of a list of drawn boxes, tilt (`rotX`) included.
function partsExtent(parts, origin = [0, 0, 0]) {
  const e = { front: -Infinity, back: Infinity, side: 0, top: -Infinity };
  for (const { size, at, rotX = 0 } of parts) {
    const c = Math.abs(Math.cos(rotX)), n = Math.abs(Math.sin(rotX));
    const hy = (size[1] * c + size[2] * n) / 2, hz = (size[2] * c + size[1] * n) / 2;
    e.front = Math.max(e.front, origin[2] + at[2] + hz);
    e.back = Math.min(e.back, origin[2] + at[2] - hz);
    e.side = Math.max(e.side, Math.abs(origin[0] + at[0]) + size[0] / 2);
    e.top = Math.max(e.top, origin[1] + at[1] + hy);
  }
  return e;
}

// Body shape measured on the drawn parts (legs included), never estimated:
// - nose and tail circles along the body axis, so the mover and the
//   separation pass cover the head and the tail without widening the flanks;
// - `h`, the top of the highest part, so headroom covers heads and horns;
// - the grab box, the full visual footprint (physics keeps the tight hw/h);
// - `length`, tail tip to snout tip, and `box`, the whole cells the body
//   fits in ([length, height]) — the size every step eligibility reads.
// Pure and headless-testable.
const wholeCells = (v) => Math.max(1, Math.ceil(v - 1e-6));
// The whole-cell box of any body carrying the measured circles.
export function bodyBox({ hw = 0.3, h = 1, nose, tail }) {
  const front = nose ? nose.along + nose.r : hw, back = tail ? tail.r - tail.along : hw;
  return [wholeCells(front + back), wholeCells(h)];
}
export function specCircles(spec) {
  const hw = spec.hw ?? 0.3;
  const body = drawnParts(spec, "static");
  const legs = (spec.legs?.at ?? []).map((at) => ({ size: spec.legs.size, at }));
  const all = [partsExtent([...body, ...legs]), partsExtent(drawnParts(spec, "tail"), spec.tail?.at)];
  const front = Math.max(hw, ...all.map((e) => e.front));
  const back = Math.min(-hw, ...all.map((e) => e.back));
  const side = Math.max(hw, ...all.map((e) => e.side));
  const top = Math.max(spec.h ?? 1, ...all.map((e) => e.top));
  const noseW = Math.max(spec.head?.size[0] ?? 0, spec.snout?.size[0] ?? 0) / 2;
  const noseR = Math.min(hw, noseW || hw);
  const tailR = Math.min(hw * 0.7, 0.22);
  const nose = { along: front - noseR, r: noseR }, tail = { along: back + tailR, r: tailR };
  return {
    hw, h: top, length: front - back, box: bodyBox({ hw, h: top, nose, tail }), nose, tail,
    grabR: Math.max(front, -back, side), grabH: top, grabSide: side, grabFront: front, grabBack: -back,
  };
}

// World seed for deterministic pen draws. Movements wander freely; only the
// spawn layout is seeded so worlds reproduce.
let farmSeed = 1;
let farmDraw = 0;
export function setFarmSeed(s) {
  farmSeed = s | 0;
  farmDraw = 0;
}
const farmHash = (a, b, salt) => hash2(a | 0, b | 0, farmSeed + salt);

const isSolidId = (id) => !!BLOCK_INFO[id]?.solid;

// Strict pen-interior test: inside the fence ring, never on the fence wall,
// never in the trough water, never on the trough rim. (x, z) are feet coords.
export function isStrictPenCell(pen, x, z, cellAt) {
  const bx = Math.floor(x), bz = Math.floor(z);
  if (bx < pen.minX + 1 || bx > pen.maxX - 1 || bz < pen.minZ + 1 || bz > pen.maxZ - 1) return false;
  const q = pen.pool;
  if (q && bx >= q.minX && bx <= q.maxX + 1 && bz >= q.minZ && bz <= q.maxZ + 1) return false;
  if (!isSolidId(cellAt(bx, pen.vy, bz))) return false;
  if (cellAt(bx, pen.vy + 1, bz) !== AIR) return false;
  if (cellAt(bx, pen.vy + 2, bz) !== AIR) return false;
  return true;
}

// Deterministic pen layout: PIG_COUNT + COW_COUNT feet spots (.5-centered),
// strictly inside, pairwise separated. cellAt(x, y, z) is injected so the
// headless world-gen check runs this with no scene and no store import.
export function pickPenSpawns(pen, cellAt) {
  const total = PIG_COUNT + COW_COUNT;
  const spots = [];
  const w = pen.maxX - pen.minX - 1, d = pen.maxZ - pen.minZ - 1;
  for (let i = 0; i < total; i++) {
    let pick = null;
    for (let t = 0; t < 40 && !pick; t++) {
      const rx = pen.minX + 1 + farmHash(farmDraw++, t, 5101) * w;
      const rz = pen.minZ + 1 + farmHash(farmDraw++, t, 5102) * d;
      const sx = Math.floor(rx) + 0.5, sz = Math.floor(rz) + 0.5;
      if (!isStrictPenCell(pen, sx, sz, cellAt)) continue;
      if (spots.some(([ox, oz]) => (ox - sx) ** 2 + (oz - sz) ** 2 < 1.5)) continue;
      pick = [sx, sz];
    }
    if (!pick) {
      outer: for (let bz = pen.minZ + 1; bz <= pen.maxZ - 1; bz++)
        for (let bx = pen.minX + 1; bx <= pen.maxX - 1; bx++) {
          const sx = bx + 0.5, sz = bz + 0.5;
          if (!isStrictPenCell(pen, sx, sz, cellAt)) continue;
          if (spots.some(([ox, oz]) => (ox - sx) ** 2 + (oz - sz) ** 2 < 1.5)) continue;
          pick = [sx, sz];
          break outer;
        }
    }
    if (pick) spots.push(pick);
  }
  return spots;
}

// Legal-step predicate for non-jumping walkers: never up, down at most
// maxDrop (per mob type; jumpers will add stepUp/jumpV beside it). A deeper
// drop is a vertical air wall — impassable like solid, treated as such by
// the mover. Pure and headless-testable.
//
// stepUp is the height the kind may step UP (1 for farm walkers: stairs
// climb like they descend, through the generalized step hop below);
// the jump capability (registry.js) will raise it together with jumpV, so
// the predicate needs no fork when the first jumper ships.
//
// fromY reads as the stance level: a supported mob stands up to 1e-3
// above its tread (the support touch tolerance — see hasSupport), and an
// exact one-block drop measured from the fractional feet fails at a float
// epsilon. Every caller passes either an integer level or a supported
// stance, so flooring to the tread changes nothing but the epsilon.
export function dropAllowed(fromY, groundY, maxDrop, stepUp = 0) {
  const f = Math.floor(fromY + 1e-3);
  return groundY <= f + stepUp + 1e-3 && f - groundY <= maxDrop + 1e-3;
}

// Wild-scatter policy (TEMP herd): a dimension spec's `herd` count per kind
// is scattered over the whole bounded level. Columns accept dry land AND
// liquid (water overworld, lava nether — farm mobs float on both): the
// probe classifies by scanning down from the column top, skipping sky /
// tree matter that can never be footing, so the first real support wins.
// Pure and headless-testable: cellAt/topY are injected by the caller (the
// dim's store reads, after lazy-chunk materialization where needed).
export const SCATTER_SEP = 3;

const SCATTER_SKIP = new Set([CLOUD, MOON, LOG, LEAVES]);

// First footing in a column: {y: feetY, wet} or null. Dry feet stand on the
// solid top; wet feet stand at the liquid surface (the float regime settles
// the body from there). Headroom on dry land needs two non-solid cells.
export function classifyColumn(x, z, topY, floorY, cellAt, ceilingY = Infinity) {
  let liquidSurface = null;
  const top = Math.min(topY, ceilingY - 1);
  for (let y = top; y >= floorY; y--) {
    const id = cellAt(x, y, z);
    if (id === AIR || SCATTER_SKIP.has(id)) continue;
    if (isLiquid(id)) { liquidSurface ??= y; continue; }
    if (isSolidId(id)) {
      if (liquidSurface != null) return { y: liquidSurface + 1, wet: true };
      if (isSolidId(cellAt(x, y + 1, z)) || isSolidId(cellAt(x, y + 2, z))) return null;
      return { y: y + 1, wet: false };
    }
    // Non-solid deco (flower etc.): not footing, keep scanning down.
  }
  return null;
}

// Seeded rand stream for scatter draws (same world seed as the pen policy):
// identical layout per world seed + material salt (the dimension key).
export function scatterRand(material) {
  let salt = 0;
  for (const ch of String(material)) salt = (salt * 31 + ch.charCodeAt(0)) | 0;
  let n = 0;
  return () => hash2(n++, salt, farmSeed + 777000);
}

// Pick `total` pairwise-separated columns in ±half, calling probe(bx, bz)
// (integer cell) only for candidates that pass separation — probes may
// materialize lazy chunks (Nether), so rejected draws stay free. Falls back
// to a coarse deterministic sweep when random draws run dry.
export function pickScatterSpawns(total, half, probe, rand) {
  const spots = [];
  const sep2 = SCATTER_SEP * SCATTER_SEP;
  const separated = (bx, bz) => !spots.some(
    (s) => (s.x - (bx + 0.5)) ** 2 + (s.z - (bz + 0.5)) ** 2 < sep2);
  const trySpot = (bx, bz) => {
    if (!separated(bx, bz)) return false;
    const spot = probe(bx, bz);
    if (!spot) return false;
    spots.push({ x: bx + 0.5, z: bz + 0.5, ...spot });
    return true;
  };
  const span = 2 * half + 1;
  for (let t = 0; t < Math.max(1000, total * 80) && spots.length < total; t++) {
    trySpot(Math.floor(rand() * span) - half, Math.floor(rand() * span) - half);
  }
  for (let bx = -half; bx <= half && spots.length < total; bx += 2) {
    for (let bz = -half; bz <= half && spots.length < total; bz += 2) trySpot(bx, bz);
  }
  return spots;
}

// Buoyancy target: 2/3 of the body above the liquid surface.
export function floatTargetY(surfaceTop, h) {
  return surfaceTop - h * MOB_FLOAT_FRAC;
}
