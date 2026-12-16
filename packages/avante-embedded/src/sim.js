/* ---------------------------------------------------------------------------
   sim — the open-world side of the engine, from JavaScript.

   The Rust crate grew seven modules for a city rather than an arena: an ECS,
   capsule collision, 120 Hz bodies, a wheel-level car, nav/pathing, an animation
   state machine and sector streaming. This module is the JavaScript contract for
   them. Two rules, both deliberate:

   1. **Where a number must be identical in both languages, the mirror below is
      the authority's twin, not a re-derivation.** Sector placement and the
      animation weights are pure functions, so they are implemented here in full
      and held to `crates/avante-engine/tests/fixtures/stream-golden.json`, the
      same file the Rust test reads. If the two ever disagree, one of the two
      test suites fails.
   2. **Where the number comes from a simulation, the WASM module answers.**
      Bodies, the wheeled car and the crowd are stateful integrators; a second
      implementation in JavaScript would be a second set of physics, so `attach`
      wires the typed `wasm-bindgen` exports instead and `runtime` says which one
      a caller got.

   Nothing here imports the site, the DOM or a renderer, so it runs in a worker.
   --------------------------------------------------------------------------- */

import { SECTOR_M } from "./procgen.js";

/** `SECTOR_M` is procgen's own 64 m sector, imported rather than re-declared: one
    sector grid, two consumers. Rows below re-export nothing that procgen owns. */
/** Slots per sector — `SLOTS_PER_SECTOR` in Rust. */
export const SLOTS_PER_SECTOR = 12;
/** Floats per streamed placement, as packed by the bindings. */
export const PLACEMENT_STRIDE = 7;
/** Ring radius a sector streamer defaults to. */
export const DEFAULT_RADIUS = 1;

export const SLOT_KIND = { BUILDING: 0, PROP: 1, VEHICLE: 2 };

const FIXED_HZ = 120;
const FIXED_STEP = 1 / FIXED_HZ;
const MAX_STEPS = 8;
const MASK64 = (1n << 64n) - 1n;
const TAU = Math.PI * 2;

/** Which kind a slot holds: three vehicles, four props, the rest buildings. */
export function slotKind(slot) {
  const index = ((slot % SLOTS_PER_SECTOR) + SLOTS_PER_SECTOR) % SLOTS_PER_SECTOR;
  if (index <= 2) return SLOT_KIND.VEHICLE;
  if (index <= 6) return SLOT_KIND.PROP;
  return SLOT_KIND.BUILDING;
}

/* The Rust `Digest`: FNV-1a over little-endian words, then the avalanche. Written
   out rather than approximated, because a placement hash that differs by one bit
   puts a building somewhere else. */
function digest() {
  let state = 0xcbf29ce484222325n;
  const byte = (value) => {
    state = ((state ^ BigInt(value & 0xff)) * 0x100000001b3n) & MASK64;
  };
  const u32 = (value) => {
    const word = value >>> 0;
    byte(word & 0xff);
    byte((word >>> 8) & 0xff);
    byte((word >>> 16) & 0xff);
    byte((word >>> 24) & 0xff);
  };
  return {
    u32,
    u64(value) {
      const word = BigInt(value);
      u32(Number(word & 0xffffffffn));
      u32(Number((word >> 32n) & 0xffffffffn));
    },
    i32: u32,
    finish: () => state,
  };
}

/** `placement_hash` in Rust: the frozen four-input mix. */
export function placementHash(seed, sectorX, sectorZ, slot) {
  const hash = digest();
  hash.u64(seed);
  hash.i32(sectorX);
  hash.i32(sectorZ);
  hash.u32(slot);
  let value = hash.finish();
  value ^= value >> 33n;
  value = (value * 0xff51afd7ed558ccdn) & MASK64;
  value ^= value >> 33n;
  value = (value * 0xc4ceb9fe1a85ec53n) & MASK64;
  value ^= value >> 33n;
  return value;
}

function unit(hash, shift) {
  const bits = Number((hash >> BigInt(shift)) & 0xffffn);
  return bits / 65535;
}

const PLACEMENT_INSET = SECTOR_M * 0.16;

/** `place` in Rust, for one slot. Pure: same four numbers, same placement. */
export function placementAt(seed, sectorX, sectorZ, slot, kind = slotKind(slot)) {
  const hash = placementHash(seed, sectorX, sectorZ, slot);
  const centreX = (sectorX + 0.5) * SECTOR_M;
  const centreZ = (sectorZ + 0.5) * SECTOR_M;
  const spread = SECTOR_M * 0.5 - PLACEMENT_INSET;
  const x = centreX + (unit(hash, 0) * 2 - 1) * spread;
  const z = centreZ + (unit(hash, 16) * 2 - 1) * spread;
  const yaw = unit(hash, 32) * TAU;
  const jitter = unit(hash, 48);
  const variant = Number((hash >> 8n) & 0xffn);
  if (kind === SLOT_KIND.PROP) {
    return { kind, sector: [sectorX, sectorZ], slot, x, y: 0, z, yaw, scale: 0.6 + jitter * 0.8, variant: variant % 6 };
  }
  if (kind === SLOT_KIND.VEHICLE) {
    return { kind, sector: [sectorX, sectorZ], slot, x, y: 0.02, z, yaw, scale: 0.9 + jitter * 0.2, variant: variant % 5 };
  }
  return { kind, sector: [sectorX, sectorZ], slot, x, y: 0, z, yaw, scale: 0.7 + jitter * 1.6, variant: variant % 4 };
}

/**
 * Which sector a world position falls in, as a tuple. `procgen.sectorOf` returns
 * the same grid as an object; this shape is what the ring and the streamer use.
 */
export function sectorCoordOf(x, z) {
  return [Math.floor(x / SECTOR_M), Math.floor(z / SECTOR_M)];
}

/**
 * The ring loader's bookkeeping, mirroring `stream::RingLoader` step for step:
 * the same ring, the same row-major instantiate order, the same sorted recycle
 * list, and the same accumulated `recycled` counter the site's `check:crowd`
 * reads.
 */
export class RingStream {
  #loaded = new Map();
  #recycled = 0;

  constructor(seed, radius = DEFAULT_RADIUS) {
    this.seed = seed;
    this.radius = Math.max(0, radius | 0);
    /** Running total of recycled instances. */
    this.recycled = 0;
    this.center = [0, 0];
  }

  get live() {
    return this.#loaded.size;
  }

  /** Sectors the ring covers, row-major. */
  ring(centerX, centerZ) {
    const sectors = [];
    for (let dz = -this.radius; dz <= this.radius; dz += 1) {
      for (let dx = -this.radius; dx <= this.radius; dx += 1) {
        sectors.push([centerX + dx, centerZ + dz]);
      }
    }
    return sectors;
  }

  /** Move the ring. Returns `{ instantiate, recycle, sectors, live, recycled }`. */
  update(centerX, centerZ) {
    const recycle = [];
    for (const [key, id] of this.#loaded) {
      const distance = Math.max(Math.abs(id.sector[0] - centerX), Math.abs(id.sector[1] - centerZ));
      if (distance > this.radius) {
        recycle.push(id);
        this.#loaded.delete(key);
      }
    }
    recycle.sort((a, b) => a.sector[0] - b.sector[0] || a.sector[1] - b.sector[1] || a.slot - b.slot);
    this.#recycled += recycle.length;
    this.recycled = this.#recycled;

    const sectors = this.ring(centerX, centerZ);
    const instantiate = [];
    for (const [sx, sz] of sectors) {
      for (let slot = 0; slot < SLOTS_PER_SECTOR; slot += 1) {
        const key = `${sx},${sz},${slot}`;
        if (this.#loaded.has(key)) continue;
        this.#loaded.set(key, { sector: [sx, sz], slot });
        instantiate.push(placementAt(this.seed, sx, sz, slot));
      }
    }
    this.center = [centerX, centerZ];
    return { instantiate, recycle, sectors: sectors.length, live: this.#loaded.size, recycled: this.#recycled };
  }

  /** Release everything, for a teardown. */
  unloadAll() {
    const released = [...this.#loaded.values()];
    released.sort((a, b) => a.sector[0] - b.sector[0] || a.sector[1] - b.sector[1] || a.slot - b.slot);
    this.#loaded.clear();
    this.#recycled += released.length;
    this.recycled = this.#recycled;
    return released;
  }
}

/**
 * The frame-delta accumulator from `body::Accumulator`: f64 remainder, whole
 * 120 Hz steps, a clamped stall. A game loop on a 144 Hz monitor and one on a
 * 60 Hz monitor run the same number of steps for the same elapsed time.
 */
export class FixedClock {
  constructor() {
    this.remainder = 0;
    this.completed = 0;
  }

  /** Steps `frameDt` is worth, at most `MAX_STEPS`. */
  advance(frameDt) {
    const dt = Number(frameDt);
    if (!(dt > 0)) return 0;
    this.remainder += Math.min(dt, MAX_STEPS * FIXED_STEP);
    let steps = 0;
    while (this.remainder >= FIXED_STEP && steps < MAX_STEPS) {
      this.remainder -= FIXED_STEP;
      this.completed += 1;
      steps += 1;
    }
    if (steps === MAX_STEPS) this.remainder = 0;
    return steps;
  }

  elapsed() {
    return this.completed * FIXED_STEP;
  }
}

/**
 * The animation blend tree from `anim::BlendTree`, by speed. Points are
 * `{ clip, speed }`; the default is idle 0, walk 1.6, run 5.0.
 */
export function blendWeights(speed, points = null) {
  const authored = (points ?? [
    { clip: 0, speed: 0 },
    { clip: 1, speed: 1.6 },
    { clip: 2, speed: 5 },
  ])
    .slice()
    .sort((a, b) => a.speed - b.speed);
  if (authored.length === 0) return [];
  if (speed <= authored[0].speed) return [{ clip: authored[0].clip, weight: 1 }];
  const last = authored[authored.length - 1];
  if (speed >= last.speed) return [{ clip: last.clip, weight: 1 }];
  for (let index = 0; index + 1 < authored.length; index += 1) {
    const low = authored[index];
    const high = authored[index + 1];
    if (speed <= high.speed) {
      const span = Math.max(high.speed - low.speed, 1e-5);
      const t = (speed - low.speed) / span;
      const out = [];
      if (1 - t > 0.001) out.push({ clip: low.clip, weight: 1 - t });
      if (t > 0.001) out.push({ clip: high.clip, weight: t });
      return out;
    }
  }
  return [{ clip: last.clip, weight: 1 }];
}

/**
 * Wire the typed WASM exports. Returns `null` when the module was built without
 * the `bindings` feature, which is a supported configuration: the raw ABI module
 * has no glue, so the pure mirrors above still work and the stateful subsystems
 * report themselves unavailable instead of pretending.
 *
 * @param {object|null} wasm the `public/avante/pkg/avante_engine.js` namespace
 */
export function attachSim(wasm) {
  if (!wasm || typeof wasm.Streamer !== "function") return null;
  return {
    runtime: "wasm",
    streamer: (seed, radius = DEFAULT_RADIUS) => new wasm.Streamer(seed, radius),
    rig: () => new wasm.Rig(),
    nav: (reach = 0.6) => new wasm.Nav(reach),
    car: (topSpeed = 0) => new wasm.WheeledCar(topSpeed),
    ground: (px, py, pz, radius, halfHeight, reach, boxes) =>
      wasm.ground_query(px, py, pz, radius, halfHeight, reach, Float32Array.from(boxes)),
  };
}
