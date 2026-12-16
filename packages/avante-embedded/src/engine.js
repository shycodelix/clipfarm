/* ---------------------------------------------------------------------------
   Avante Engine — the browser side.

   The engine itself is Rust (`crates/avante-engine`), compiled to a 62 kB
   WebAssembly module and committed under `public/avante/`. This file is the
   only thing the games import:

     const engine = await createEngine({ tier: "high" });
     engine.spawnTarget(0, 1.6, -8, 0.45);
     const hit = engine.fire({ x: 0, y: 0, z: -1 }, 40);
     engine.advance(dt, { forward: 1, fire: true });

   Two runtimes, one contract. When the module loads, every call is a plain
   function over linear memory. When it does not — an old browser, a policy that
   blocks `wasm`, a build with the artifact missing — the mirror below answers
   with the same maths, so a game never has to know which one it got.
   --------------------------------------------------------------------------- */

import {
  BIOMES,
  SECTOR_M,
  biomeAt as jsBiomeAt,
  heightCm as jsHeightCm,
  propAt as jsPropAt,
  sectorPlan,
} from "./procgen.js";

export const WASM_URL = "/avante/avante_engine.wasm";

/* The float block `av_state` returns. This order is the ABI; `crates/avante-engine/src/abi.rs`
   writes it and nothing else may change it without changing both sides. */
export const STATE = {
  px: 0, py: 1, pz: 2,
  vx: 3, vy: 4, vz: 5,
  ticks: 6, fired: 7, hits: 8, headshots: 9,
  alive: 10, distance: 11,
  speed: 12, gear: 13, rpm: 14, boost: 15,
  driving: 16, drift: 17, handbrake: 18, fixed: 19,
};

/* Quality tiers are a promise to the frame budget, not a look: each one is a
   resolution scale, a shadow/bloom switch and a draw distance the renderer
   reads. `potato` is the one that has to hold 60 on a decade-old laptop. */
export const TIERS = {
  ultra: { scale: 1, shadows: true, bloom: true, fog: true, drawDistance: 1, label: "Ultra" },
  high: { scale: 0.85, shadows: true, bloom: false, fog: true, drawDistance: 0.85, label: "High" },
  performance: { scale: 0.65, shadows: false, bloom: false, fog: true, drawDistance: 0.6, label: "Performance" },
  potato: { scale: 0.45, shadows: false, bloom: false, fog: false, drawDistance: 0.42, label: "Potato 60" },
};

const FIXED = 1 / 120;
const MAX_STEPS = 8;
/* How fast the car backs up. Brake from rest is a reverse, and the floor is
   not zero: `Vehicle::REVERSE_SPEED` in Rust is the same number, because the
   mirror is a mirror. */
const REVERSE = 8;
const GEARS = [3.42, 2.31, 1.66, 1.28, 1.05, 0.86];
const FINAL_DRIVE = 3.9;

/* ---------- the mirror ---------- */

function rng(seed) {
  let state = BigInt(seed || 0x9e3779b97f4a7c15);
  return () => {
    state ^= state >> 12n;
    state ^= (state << 25n) & 0xffffffffffffffffn;
    state ^= state >> 27n;
    state = (state * 0x2545f4914f6cdd1dn) & 0xffffffffffffffffn;
    return Number((state * 0x2545f4914f6cdd1dn >> 40n) & 0xffffffffffn) / 2 ** 40;
  };
}

function raySphere(origin, dir, sphere) {
  const ox = origin.x - sphere.x;
  const oy = origin.y - sphere.y;
  const oz = origin.z - sphere.z;
  const b = ox * dir.x + oy * dir.y + oz * dir.z;
  const c = ox * ox + oy * oy + oz * oz - sphere.r * sphere.r;
  const disc = b * b - c;
  if (disc < 0) return null;
  const root = Math.sqrt(disc);
  let t = -b - root;
  if (t < 0) t = -b + root;
  return t < 0 ? null : t;
}

function rayBox(origin, dir, box, max) {
  let tmin = 0;
  let tmax = max;
  for (const axis of ["x", "y", "z"]) {
    const d = dir[axis];
    if (Math.abs(d) < 1e-8) {
      if (origin[axis] < box.min[axis] || origin[axis] > box.max[axis]) return null;
      continue;
    }
    const inv = 1 / d;
    let t1 = (box.min[axis] - origin[axis]) * inv;
    let t2 = (box.max[axis] - origin[axis]) * inv;
    if (t1 > t2) [t1, t2] = [t2, t1];
    tmin = Math.max(tmin, t1);
    tmax = Math.min(tmax, t2);
    if (tmin > tmax) return null;
  }
  return tmin;
}

function pushOut(box, p, radius) {
  const closest = {
    x: Math.min(Math.max(p.x, box.min.x), box.max.x),
    y: Math.min(Math.max(p.y, box.min.y), box.max.y),
    z: Math.min(Math.max(p.z, box.min.z), box.max.z),
  };
  const dx = p.x - closest.x;
  const dy = p.y - closest.y;
  const dz = p.z - closest.z;
  const distSq = dx * dx + dy * dy + dz * dz;
  if (distSq >= radius * radius) return null;
  if (distSq < 1e-8) {
    let axis = "x";
    let cost = Infinity;
    let sign = 1;
    for (const key of ["x", "y", "z"]) {
      const low = Math.abs(p[key] - box.min[key]);
      const high = Math.abs(box.max[key] - p[key]);
      if (low < cost) { axis = key; cost = low; sign = -1; }
      if (high < cost) { axis = key; cost = high; sign = 1; }
    }
    return { ...p, [axis]: p[axis] + sign * (radius + cost + 1e-4) };
  }
  const dist = Math.sqrt(distSq);
  const scale = (radius - dist) / dist;
  return { x: p.x + dx * scale, y: p.y + dy * scale, z: p.z + dz * scale };
}

function torque(rpm) {
  const x = (rpm - 5200) / 2600;
  return Math.min(1, Math.max(0.32, 1 - x * x * 0.55));
}

function speedOf(gear) {
  return (7600 / (GEARS[gear - 1] * FINAL_DRIVE)) * 0.075 / 0.32 * 0.42;
}

/* ---------- device profiles and sensitivity, answered in JS ---------- */

/* The pure twins of `crates/avante-engine/src/device.rs` and `sens.rs`: the
   same tables and the same decision order, so a backend with no typed module
   (the raw ABI pair, or the mirror) answers what the bindings module answers.
   The typed pair is preferred when it is loaded; these are the fallback, and
   `scripts/test-ai-cli.mjs` plus the CLI's own tests hold the numbers. */
const YAW_TABLE = { valorant: 0.07, cs2: 0.022, roblox: 0.28437, pubg: 0.0006854, tarkov: 0.088, avante: 0.022 };
const REFRESH_STEPS = [30, 60, 75, 90, 120, 144, 165, 240, 360];
const DEVICE_PROFILES = [
  { tier: "low", label: "Low · 60 FPS", targetFps: 60, scale: 1, shadows: false, bloom: false, draw: 0.5, workers: 2 },
  { tier: "balanced", label: "Balanced · 120 FPS", targetFps: 120, scale: 1, shadows: true, bloom: false, draw: 0.85, workers: 4 },
  { tier: "high", label: "High · 144 FPS", targetFps: 144, scale: 1.15, shadows: true, bloom: true, draw: 1, workers: 6 },
  { tier: "ultra", label: "Ultra · 240 FPS+", targetFps: 240, scale: 1.35, shadows: true, bloom: true, draw: 1, workers: 8 },
];

function usableTurn(value) {
  return Number.isFinite(value) && value > 0;
}

function bucketRefresh(hz) {
  if (!Number.isFinite(hz) || hz <= 0) return 60;
  let best = REFRESH_STEPS[0];
  for (const step of REFRESH_STEPS) if (Math.abs(step - hz) < Math.abs(best - hz)) best = step;
  return best;
}

function yawDegreesFor(game) {
  const yaw = YAW_TABLE[game];
  return yaw === undefined ? -1 : yaw;
}

function lookGainFor(game, sens, dpi = 1600) {
  const yaw = YAW_TABLE[game];
  if (yaw === undefined || !usableTurn(dpi) || !usableTurn(sens)) return 1;
  const cm = (360 * 2.54) / (dpi * sens * yaw);
  return Math.min(4, Math.max(0.2, 21.38 / cm));
}

function deviceProfileFor(input) {
  const given = input || {};
  const cores = given.cores ?? 4;
  const memory = given.memory ?? 4;
  const refresh = given.refresh ?? 60;
  const reduced = Boolean(given.reduced);
  const gpuTier = given.gpuTier ?? given.gpu_tier ?? 1;
  const mobile = Boolean(given.mobile);
  const hz = bucketRefresh(refresh);
  let tier;
  if ((mobile && (cores <= 4 || memory <= 3)) || cores <= 2 || memory <= 2 || gpuTier === 0) tier = 0;
  else if (cores <= 4 || memory <= 4) tier = reduced ? 0 : 1;
  else if (hz >= 200 && cores >= 8 && gpuTier >= 2) tier = 3;
  else if (hz >= 120 && cores >= 6) tier = 2;
  else if (hz >= 100 || reduced) tier = 1;
  else tier = 2;
  return { ...DEVICE_PROFILES[tier] };
}

function sensConvertFor(from, to, sens, dpi = 1600) {
  const fromYaw = YAW_TABLE[from];
  const toYaw = YAW_TABLE[to];
  if (fromYaw === undefined || toYaw === undefined || !usableTurn(sens) || !usableTurn(dpi)) return null;
  const targetSens = sens * (fromYaw / toYaw);
  return {
    from,
    to,
    sens,
    dpi,
    targetSens,
    cm360: (360 * 2.54) / (dpi * targetSens * toYaw),
    edpi: dpi * sens,
    gain: lookGainFor(from, sens, dpi),
  };
}

class Mirror {
  constructor(seed) {
    this.backend = "js";
    this.random = rng(seed);
    this.targets = [];
    this.boxes = [];
    this.player = { x: 0, y: 1.65, z: 0 };
    this.velocity = { x: 0, y: 0, z: 0 };
    this.radius = 0.35;
    // The car is a body of its own: wider than the walker, and pointed by a
    // heading the vehicle turns. Both match `World::car_radius` and
    // `Vehicle::heading` in Rust, which is what a mirror is a mirror of.
    this.carRadius = 1.05;
    this.driving = false;
    this.car = { speed: 0, drift: 0, heading: 0, gear: 1, rpm: 900, boost: 0, top: 83, accel: 9.4, grip: 0.82, spool: 0.7, handbrake: false };
    this.ticks = 0;
    this.fired = 0;
    this.hits = 0;
    this.headshots = 0;
    this.distance = 0;
    this.accumulator = 0;
    this.fixed = FIXED;
    this.nextId = 0;
    this.lastHit = -1;
    // The mirror counts like the Rust engine does, so `stats()` answers on
    // either backend instead of being a wasm-only shape. These are the module's
    // broadphase counters, not the state block's `hits`: a raycast that finds a
    // wall is a stat there and not a target hit, and the two used to share one
    // field, which counted a target shot twice.
    this.queries = 0;
    this.candidates = 0;
    this.rayHits = 0;
  }

  spawnTarget(x, y, z, r) {
    const id = this.nextId++;
    this.targets.push({ id, x, y, z, r, alive: true });
    return id;
  }

  spawnBox(min, max) {
    const id = this.nextId++;
    this.boxes.push({
      id,
      min: { x: Math.min(min.x, max.x), y: Math.min(min.y, max.y), z: Math.min(min.z, max.z) },
      max: { x: Math.max(min.x, max.x), y: Math.max(min.y, max.y), z: Math.max(min.z, max.z) },
    });
    return id;
  }

  moveTarget(id, x, y, z) {
    const target = this.targets.find((entry) => entry.id === id);
    if (!target) return false;
    target.x = x;
    target.y = y;
    target.z = z;
    target.alive = true;
    return true;
  }

  respawn() {
    const dead = this.targets.filter((target) => !target.alive);
    if (!dead.length) return -1;
    const target = dead[Math.floor(this.random() * dead.length) % dead.length];
    target.x = -6 + this.random() * 12;
    target.y = 1.1 + this.random() * 1.3;
    target.z = -14 + this.random() * 9;
    target.alive = true;
    return target.id;
  }

  raycast(origin, dir, max) {
    let best = null;
    this.queries += 1;
    this.candidates += this.targets.length + this.boxes.length;
    for (const target of this.targets) {
      if (!target.alive) continue;
      const t = raySphere(origin, dir, target);
      if (t !== null && t <= max && (!best || t < best.t)) {
        best = { t, id: target.id, target: true, point: { x: origin.x + dir.x * t, y: origin.y + dir.y * t, z: origin.z + dir.z * t } };
      }
    }
    for (const box of this.boxes) {
      const t = rayBox(origin, dir, box, max);
      if (t !== null && (!best || t < best.t)) {
        best = { t, id: box.id, target: false, point: { x: origin.x + dir.x * t, y: origin.y + dir.y * t, z: origin.z + dir.z * t } };
      }
    }
    if (best) this.rayHits += 1;
    return best;
  }

  /** The same six counters the raw module publishes, in the same order. */
  stats() {
    return {
      queries: this.queries,
      candidates: this.candidates,
      hits: this.rayHits,
      shapes: this.targets.length + this.boxes.length,
      cells: 0,
      broadphase: false,
    };
  }

  /** The device profile the signals imply: the pure twin, identical numbers. */
  deviceProfile(input) {
    return deviceProfileFor(input);
  }

  sensConvert(from, to, sens, dpi) {
    return sensConvertFor(from, to, sens, dpi);
  }

  yawDegrees(game) {
    return yawDegreesFor(game);
  }

  lookGainFor(game, sens, dpi) {
    return lookGainFor(game, sens, dpi);
  }

  /** A ray that answers without counting as a shot. */
  query(dir, max = 60) {
    return this.raycast(this.player, dir, max);
  }

  /** Many uncounted rays. The mirror already holds the origin, so this is a loop. */
  raycastMany(directions, max = 60) {
    return (directions || []).map((dir) => this.raycast(this.player, dir, max));
  }

  fire(dir, max = 60, head = 0.22) {
    this.fired += 1;
    const hit = this.raycast(this.player, dir, max);
    if (!hit) {
      this.lastHit = -1;
      return null;
    }
    this.lastHit = hit.id;
    if (hit.target) {
      this.hits += 1;
      if (Math.abs(hit.point.y - (this.player.y + head)) < 0.28) this.headshots += 1;
      const target = this.targets.find((entry) => entry.id === hit.id);
      if (target) target.alive = false;
    }
    return hit;
  }

  setDriving(on) {
    this.driving = Boolean(on);
    this.player.y = this.driving ? 0.7 : 1.65;
  }

  shift(up) {
    const next = Math.min(6, Math.max(1, this.car.gear + (up ? 1 : -1)));
    if (next === this.car.gear) return false;
    this.car.gear = next;
    this.car.boost = Math.max(0, this.car.boost - 0.12);
    return true;
  }

  stepWalk(input) {
    this.velocity.x = (input.right || 0) * 5.4;
    this.velocity.z = (input.forward || 0) * 5.4;
    // Mirrors the Rust rule: launch from the ground only, or a held jump never ends.
    if (input.jump && this.player.y <= this.radius + 1e-3) this.velocity.y = 9;
    const next = {
      x: this.player.x + this.velocity.x * this.fixed,
      y: this.player.y + this.velocity.y * this.fixed,
      z: this.player.z + this.velocity.z * this.fixed,
    };
    this.velocity.y -= 22 * this.fixed;
    if (next.y < this.radius) {
      next.y = this.radius;
      if (this.velocity.y < 0) this.velocity.y = 0;
    }
    for (const box of this.boxes) {
      const out = pushOut(box, next, this.radius);
      if (out) Object.assign(next, out);
    }
    this.distance += Math.hypot(next.x - this.player.x, next.z - this.player.z);
    this.player = next;
  }

  stepDrive(input) {
    const car = this.car;
    car.handbrake = Boolean(input.handbrake);
    car.rpm = 900 + (car.speed / car.top) * 6600;
    car.speed += (input.throttle || 0) * car.accel * torque(car.rpm) * this.fixed;
    car.speed -= (input.brake || 0) * 9 * this.fixed;
    car.speed -= car.speed * 0.012 * this.fixed * (1 + car.speed / car.top);
    if ((input.throttle || 0) > 0.1) car.boost = Math.min(1, car.boost + car.spool * this.fixed * 0.9);
    else car.boost = Math.max(0, car.boost - this.fixed * 0.8);
    car.speed += car.boost * 2.4 * this.fixed;

    if (input.auto_shift !== false) {
      if (car.speed > speedOf(car.gear) * 0.97 && car.gear < 6) car.gear += 1;
      else if (car.gear > 1 && car.speed < speedOf(Math.max(1, car.gear - 1)) * 0.62) car.gear -= 1;
    }

    const limit = (0.65 + car.grip * 0.35) * (1 - Math.min(1, car.speed / car.top) * 0.35);
    const wanted = (input.steer || 0) * (car.handbrake ? 1.35 : 0.95);
    car.drift += (wanted - car.drift) * (this.fixed * 6) * limit;
    if (car.handbrake) car.speed -= car.speed * 0.004;
    // The nose follows the wheel, then the body follows the nose: the same yaw
    // rule as `Vehicle::step`, wrapped so a car that circles all day keeps a
    // heading a camera can read. It runs before the slip scrub because Rust's
    // does: turning the yaw after the speed clamp made the mirror drift a
    // fraction of a degree per step from the module, and the shared fixture
    // `tests/fixtures/engine-golden.json` is what keeps the order honest.
    if (car.speed > 0.5) {
      car.heading += car.drift * Math.min(1, car.speed / 30) * 1.9 * this.fixed;
      if (car.heading > Math.PI) car.heading -= Math.PI * 2;
      else if (car.heading < -Math.PI) car.heading += Math.PI * 2;
    }
    const scrub = 1 - Math.min(0.35, Math.abs(car.drift) * 0.06);
    car.speed = Math.min(car.top * 1.02, Math.max(-REVERSE, car.speed * scrub));
    const before = { x: this.player.x, z: this.player.z };
    this.player.x += Math.sin(car.heading) * car.speed * this.fixed;
    this.player.z -= Math.cos(car.heading) * car.speed * this.fixed;
    let blocked = false;
    for (const box of this.boxes) {
      const out = pushOut(box, this.player, this.carRadius);
      if (out) {
        Object.assign(this.player, out);
        blocked = true;
      }
    }
    if (blocked) car.speed *= 0.86;
    this.distance += Math.hypot(this.player.x - before.x, this.player.z - before.z);
  }

  advance(dt, input = {}) {
    this.accumulator += Math.min(Math.max(dt, 0), 0.1);
    let steps = 0;
    while (this.accumulator >= this.fixed && steps < MAX_STEPS) {
      if (this.driving) this.stepDrive(input);
      else this.stepWalk(input);
      this.accumulator -= this.fixed;
      this.ticks += 1;
      steps += 1;
    }
    return steps;
  }

  state() {
    return {
      px: this.player.x, py: this.player.y, pz: this.player.z,
      vx: this.velocity.x, vy: this.velocity.y, vz: this.velocity.z,
      ticks: this.ticks, fired: this.fired, hits: this.hits, headshots: this.headshots,
      alive: this.targets.filter((target) => target.alive).length,
      distance: this.distance,
      speed: this.car.speed, gear: this.car.gear, rpm: this.car.rpm, boost: this.car.boost,
      driving: this.driving, drift: this.car.drift, handbrake: this.car.handbrake, fixed: this.fixed,
    };
  }

  cartridge() {
    return {
      format: "avante.cartridge",
      version: 1,
      backend: this.backend,
      fixed: this.fixed,
      ticks: this.ticks,
      driving: this.driving,
      roots: ["Workspace", "Players", "Lighting", "ReplicatedStorage", "ServerScriptService", "StarterGui"],
      player: [this.player.x, this.player.y, this.player.z],
      targets: this.targets.map((target) => ({ entity: target.id, p: [target.x, target.y, target.z], r: target.r, alive: target.alive })),
      boxes: this.boxes.map((box) => ({ entity: box.id, min: [box.min.x, box.min.y, box.min.z], max: [box.max.x, box.max.y, box.max.z] })),
      car: { speed: this.car.speed, gear: this.car.gear, boost: this.car.boost, heading: this.car.heading, reverse: this.car.speed < -0.05 },
      counters: { fired: this.fired, hits: this.hits, headshots: this.headshots, distance: this.distance },
    };
  }
}

/* ---------- the module ---------- */

function readState(wasm) {
  const view = new Float32Array(wasm.memory.buffer, wasm.exports.av_state(), wasm.exports.av_state_len());
  const out = {};
  for (const [name, index] of Object.entries(STATE)) out[name] = view[index];
  return out;
}

class WasmBackend {
  constructor(module) {
    this.backend = "wasm";
    this.module = module;
    this.exports = module.exports.av_state ? module.exports : module.instance.exports;
    if (module.instance) this.memory = module.instance.exports.memory;
    else this.memory = module.exports.memory;
    this.heapKb = 0;
  }

  spawnTarget(x, y, z, r) {
    return this.exports.av_spawn_target(x, y, z, r);
  }

  spawnBox(min, max) {
    return this.exports.av_spawn_box(min.x, min.y, min.z, max.x, max.y, max.z);
  }

  moveTarget(id, x, y, z) {
    return this.exports.av_move_target(id, x, y, z) === 1;
  }

  respawn() {
    return this.exports.av_respawn_target();
  }

  hit(state, dir, t) {
    if (t < 0) return null;
    const id = this.exports.av_last_hit();
    const target = this.exports.av_last_hit_target() === 1;
    return { t, id, target, point: { x: state.px + dir.x * t, y: state.py + dir.y * t, z: state.pz + dir.z * t } };
  }

  fire(dir, max = 60) {
    const state = this.state();
    return this.hit(state, dir, this.exports.av_ray(state.px, state.py, state.pz, dir.x, dir.y, dir.z, max));
  }

  query(dir, max = 60) {
    const state = this.state();
    return this.hit(state, dir, this.exports.av_query(state.px, state.py, state.pz, dir.x, dir.y, dir.z, max));
  }

  /**
   * A fan of uncounted rays: one `av_state` read for the whole batch instead of
   * one Float32Array view (and one 20-field object) per ray.
   */
  raycastMany(directions, max = 60) {
    if (!Array.isArray(directions) || directions.length === 0) return [];
    const state = this.state();
    return directions.map((dir) => {
      const t = this.exports.av_query(state.px, state.py, state.pz, dir.x, dir.y, dir.z, max);
      return this.hit(state, dir, t);
    });
  }

  setDriving(on) {
    this.exports.av_set_driving(on ? 1 : 0);
  }

  shift(up) {
    return Boolean(this.exports.av_shift(up ? 1 : 0));
  }

  advance(dt, input = {}) {
    const flags = (input.fire ? 1 : 0) | (input.jump ? 2 : 0) | (input.auto_shift !== false ? 4 : 0) | (input.handbrake ? 8 : 0);
    return this.exports.av_advance(dt, input.forward || 0, input.right || 0, input.throttle || 0, input.brake || 0, input.steer || 0, flags);
  }

  state() {
    this.heapKb = Math.round(this.memory.buffer.byteLength / 1024);
    return readState({ memory: this.memory, exports: this.exports });
  }

  cartridge() {
    const pointer = this.exports.av_json();
    const length = this.exports.av_json_len();
    if (!pointer || !length) return null;
    const bytes = new Uint8Array(this.memory.buffer, pointer, length);
    try {
      return JSON.parse(new TextDecoder().decode(bytes));
    } catch {
      return null;
    }
  }

  /**
   * Terrain height from the module's own generator.
   *
   * The procgen code is in the Rust crate as well as `procgen.js`, because a
   * physics probe should not have to cross the JS boundary to know where the
   * ground is. Same seed and point → the same integer on both sides.
   */
  heightCm(seed, x, z) {
    return this.exports.av_height(seed >>> 0, x, z);
  }

  /** The biome index for a sector, from the hash alone. */
  biomeIndex(seed, sx, sy) {
    return this.exports.av_biome(seed >>> 0, sx | 0, sy | 0);
  }

  /**
   * A sector's identity hash, straight from the module.
   *
   * `>>> 0` is not decoration: a wasm `i32` result arrives as a signed JavaScript
   * number, so the top half of the digest space would come back as a negative
   * integer and never equal the unsigned `sectorPlan().digest`.
   */
  sectorDigest(seed, sx, sy, lod = 0) {
    return this.exports.av_sector_digest(seed >>> 0, sx | 0, sy | 0, lod | 0) >>> 0;
  }

  /** The twelve-float sector summary `av_sector` publishes. */
  sector(seed, sx, sy, lod = 0) {
    const pointer = this.exports.av_sector(seed >>> 0, sx | 0, sy | 0, lod | 0);
    if (!pointer) return null;
    const view = new Float32Array(this.memory.buffer, pointer, this.exports.av_sector_len());
    const [ox, oz, minCm, maxCm, meanCm, temperatureC, humidity, biome, landmarks, props, samples, detail] = view;
    return { originM: [ox, oz], minCm, maxCm, meanCm, temperatureC, humidity, biome, landmarks, props, samples, lod: detail };
  }

  /* The raw module publishes no device or sensitivity exports, so — like
     `heightCm` on a module built without the generator — these answer from
     the JavaScript twin, which holds the same tables by construction. */
  deviceProfile(input) { return deviceProfileFor(input); }
  sensConvert(from, to, sens, dpi) { return sensConvertFor(from, to, sens, dpi); }
  yawDegrees(game) { return yawDegreesFor(game); }
  lookGainFor(game, sens, dpi) { return lookGainFor(game, sens, dpi); }

  /** The broadphase counters, read out of the module's own stats buffer. */
  stats() {
    if (typeof this.exports.av_stats !== "function") return null;
    const pointer = this.exports.av_stats();
    const view = new Float32Array(this.memory.buffer, pointer, this.exports.av_stats_len());
    return {
      queries: view[0],
      candidates: view[1],
      hits: view[2],
      shapes: view[3],
      cells: view[4],
      broadphase: view[5] === 1,
    };
  }
}

/* ---------- the bindings backend ---------- */

/* The typed module: `wasm-bindgen --target web` output, served straight from
   `public/`. The glue imports its own `.wasm` beside itself, so it is loaded as
   a native module at runtime rather than bundled — a bundler that rewrote these
   paths would break the pair. If anything about that fails, the raw ABI below
   answers with the identical world. */
const GLUE_URL = "/avante/pkg/avante_engine.js";
const GLUE_WASM = "/avante/pkg/avante_engine_bg.wasm";

class BindingsBackend {
  constructor(instance, raw = null) {
    this.backend = "wasm";
    this.bindings = true;
    this.instance = instance;
    // The wasm-bindgen init call returns the module's exports object, which is
    // where the raw ABI lives: the typed class wraps the scene, not the
    // generator. Without it these three fall back to the JavaScript twin.
    this.raw = raw;
    this.heapKb = 0;
  }

  heightCm(seed, x, z) {
    if (!this.raw || typeof this.raw.av_height !== "function") return jsHeightCm(seed, x, z);
    return this.raw.av_height(seed >>> 0, x, z);
  }

  biomeIndex(seed, sx, sy) {
    if (!this.raw || typeof this.raw.av_biome !== "function") return BIOMES.indexOf(jsBiomeAt(seed, sx, sy));
    return this.raw.av_biome(seed >>> 0, sx | 0, sy | 0);
  }

  sectorDigest(seed, sx, sy, lod = 0) {
    if (!this.raw || typeof this.raw.av_sector_digest !== "function") return sectorPlan(seed, sx, sy, lod).digest;
    // Same unsigned correction as the raw backend: an i32 result is signed here.
    return this.raw.av_sector_digest(seed >>> 0, sx | 0, sy | 0, lod | 0) >>> 0;
  }

  sector(seed, sx, sy, lod = 0) {
    if (!this.raw || typeof this.raw.av_sector !== "function") return null;
    const pointer = this.raw.av_sector(seed >>> 0, sx | 0, sy | 0, lod | 0);
    if (!pointer) return null;
    const view = new Float32Array(this.raw.memory.buffer, pointer, this.raw.av_sector_len());
    const [ox, oz, minCm, maxCm, meanCm, temperatureC, humidity, biome, landmarks, props, samples, detail] = view;
    return { originM: [ox, oz], minCm, maxCm, meanCm, temperatureC, humidity, biome, landmarks, props, samples, lod: detail };
  }

  /* The typed module answers these as JSON documents, the same words the CLI
     prints. A document that refuses (`ok:false`) is a null here, not a throw:
     the caller asked a conversion, not for an exception. */
  deviceProfile(input) {
    const given = input || {};
    if (typeof this.instance.device_profile === "function") {
      try {
        const profile = JSON.parse(this.instance.device_profile(
          given.cores ?? 4, given.memory ?? 4, given.refresh ?? 60, given.dpr ?? 1,
          Boolean(given.reduced), given.gpuTier ?? given.gpu_tier ?? 1, Boolean(given.mobile),
        ));
        if (profile && profile.ok) {
          return {
            tier: profile.tier, label: profile.label, targetFps: profile.targetFps,
            scale: profile.scale, shadows: profile.shadows, bloom: profile.bloom,
            draw: profile.draw, workers: profile.workers,
          };
        }
      } catch { /* the JavaScript twin answers the same question */ }
    }
    return deviceProfileFor(input);
  }

  sensConvert(from, to, sens, dpi = 1600) {
    if (typeof this.instance.sens_convert === "function") {
      try {
        const converted = JSON.parse(this.instance.sens_convert(from, to, sens, dpi));
        if (!converted || !converted.ok) return null;
        return {
          from: converted.from, to: converted.to, sens: converted.sens, dpi: converted.dpi,
          targetSens: converted.targetSens, cm360: converted.cm360, edpi: converted.edpi, gain: converted.gain,
        };
      } catch { /* fall through to the twin */ }
    }
    return sensConvertFor(from, to, sens, dpi);
  }

  yawDegrees(game) {
    return typeof this.instance.yaw_degrees === "function" ? this.instance.yaw_degrees(game) : yawDegreesFor(game);
  }

  lookGainFor(game, sens, dpi = 1600) {
    return typeof this.instance.look_gain_for === "function" ? this.instance.look_gain_for(game, sens, dpi) : lookGainFor(game, sens, dpi);
  }

  spawnTarget(x, y, z, r) {
    return this.instance.spawn_target(x, y, z, r);
  }

  spawnBox(min, max) {
    return this.instance.spawn_box(min.x, min.y, min.z, max.x, max.y, max.z);
  }

  moveTarget(id, x, y, z) {
    return this.instance.move_target(id, x, y, z);
  }

  respawn() {
    return this.instance.respawn();
  }

  setDriving(on) {
    this.instance.set_driving(Boolean(on));
  }

  shift(up) {
    return this.instance.shift(Boolean(up));
  }

  advance(dt, input = {}) {
    const flags =
      (input.fire ? 1 : 0) |
      (input.jump ? 2 : 0) |
      (input.auto_shift !== false ? 4 : 0) |
      (input.handbrake ? 8 : 0);
    return this.instance.advance(dt, input.forward || 0, input.right || 0, input.throttle || 0, input.brake || 0, input.steer || 0, flags);
  }

  state() {
    // A typed return copies twenty floats; the raw backend reads a view instead.
    const view = this.instance.state();
    const out = {};
    for (const [name, index] of Object.entries(STATE)) out[name] = view[index];
    return out;
  }

  hit(t, dir) {
    if (t < 0) return null;
    const state = this.state();
    return {
      t,
      id: this.instance.last_hit(),
      target: this.instance.last_hit_target(),
      point: { x: state.px + dir.x * t, y: state.py + dir.y * t, z: state.pz + dir.z * t },
    };
  }

  fire(dir, max = 60) {
    return this.hit(this.instance.fire(dir.x, dir.y, dir.z, max), dir);
  }

  query(dir, max = 60) {
    return this.hit(this.instance.query(dir.x, dir.y, dir.z, max), dir);
  }

  raycastMany(directions, max = 60) {
    if (!Array.isArray(directions) || directions.length === 0) return [];
    // A typed return copies twenty floats per call; the fan copies them once.
    const view = this.instance.state();
    const origin = { x: view[STATE.px], y: view[STATE.py], z: view[STATE.pz] };
    return directions.map((dir) => {
      const t = this.instance.query(dir.x, dir.y, dir.z, max);
      if (t < 0) return null;
      return {
        t,
        id: this.instance.last_hit(),
        target: this.instance.last_hit_target(),
        point: { x: origin.x + dir.x * t, y: origin.y + dir.y * t, z: origin.z + dir.z * t },
      };
    });
  }

  cartridge() {
    try {
      return JSON.parse(this.instance.cartridge());
    } catch {
      return null;
    }
  }

  stats() {
    const view = this.instance.stats();
    return {
      queries: view[0],
      candidates: view[1],
      hits: view[2],
      shapes: view[3],
      cells: view[4],
      broadphase: view[5] === 1,
    };
  }

  free() {
    try {
      this.instance.free();
    } catch {}
  }
}

async function loadBindings(seed) {
  const glue = await import(/* webpackIgnore: true */ "/avante/pkg/avante_engine.js");
  const exports = await glue.default({ module_or_path: GLUE_WASM });
  return new BindingsBackend(new glue.Avante(seed >>> 0), exports);
}

/* ---------- the public runtime ---------- */

/**
 * Build an engine. Never throws: a missing module is a backend change, not an
 * error, because a game that cannot start is worse than a game on the mirror.
 */
export async function createEngine({ seed = 0x5eed1234, tier = "high", bindings = false } = {}) {
  let backend = null;

  // Three rungs, best first: the typed wasm-bindgen module, the raw ABI module,
  // then the JavaScript mirror. The typed rung is opt-in (`bindings: true`):
  // the binding pair is not deployed with the site, so the default path must
  // not request `/avante/pkg/`, while the source feature stays available.
  if (bindings) {
    try {
      backend = await loadBindings(seed);
    } catch {
      backend = null;
    }
  }

  if (!backend) {
    try {
      if (typeof WebAssembly === "undefined") throw new Error("no wasm");
      const response = await fetch(WASM_URL);
      if (!response.ok) throw new Error(`wasm ${response.status}`);
      const bytes = await response.arrayBuffer();
      const instance = await WebAssembly.instantiate(bytes, {});
      instance.exports.av_init(seed);
      backend = new WasmBackend(instance);
    } catch {
      backend = new Mirror(seed);
    }
  }

  let quality = TIERS[tier] ? tier : "high";
  let accumulate = 0;
  let lastNow = 0;
  // `propAt` is for picking, so it is called several times a frame about the
  // same sector. The plan is a pure function of (seed, sx, sy): keep the last
  // one and the second call costs a comparison, not a scatter.
  let lastSector = { sx: NaN, sy: NaN, plan: null };
  // `sector()` is what a coordinate readout or a map tooltip calls, and a HUD
  // asks about the same sector every frame. Same memo, keyed by LOD as well:
  // the summary is the plan's, so a second call is a string comparison.
  let lastSummary = { key: "", plan: null };

  return {
    get backend() {
      return backend ? backend.backend : "disposed";
    },
    get tier() {
      return quality;
    },
    setTier(next) {
      if (TIERS[next]) quality = next;
      return TIERS[quality];
    },
    /** Resolution scale and effects the renderer should honour this frame. */
    quality: () => TIERS[quality],
    spawnTarget: (...args) => backend.spawnTarget(...args),
    spawnBox: (min, max) => backend.spawnBox(min, max),
    respawn: () => backend.respawn(),
    moveTarget: (id, x, y, z) => backend.moveTarget(id, x, y, z),
    fire: (dir, max) => backend.fire(dir, max),
    raycast: (dir, max) => backend.query({ ...dir }, max || 60),
    /**
     * A fan of uncounted rays from the player, read in one state pass. A
     * line-of-sight check over several targets or a camera arm sweep costs one
     * buffer read rather than one per ray.
     */
    raycastBatch: (directions, max = 60) => {
      if (!backend) return [];
      if (typeof backend.raycastMany === "function") return backend.raycastMany(directions, max);
      return (directions || []).map((dir) => backend.query({ ...dir }, max));
    },
    setDriving: (on) => backend.setDriving(on),
    shift: (up) => backend.shift(up),
    advance: (dt, input) => (backend ? backend.advance(dt, input) : 0),
    state: () => (backend ? backend.state() : null),
    /**
     * What the broadphase actually did: queries, candidates, hits, and how much
     * of the scene is indexed. `null` once the world is disposed, so a HUD does
     * not read a dead engine's numbers.
     */
    stats: () => (backend && typeof backend.stats === "function" ? backend.stats() : null),
    /**
     * Terrain height in centimetres. The module answers when it was built with
     * the generator; the mirror falls back to the JavaScript twin, which returns
     * the identical integer by construction — the smoke suite proves it.
     */
    /**
     * The prop under a point, or `null`. One plan for the sector the point is
     * in, so it is for picking and debugging; a per-entity loop should hold the
     * plan it already has and call `propAt(plan, x, z)`.
     */
    propAt: (x, z) => {
      const sx = Math.floor(x / SECTOR_M);
      const sy = Math.floor(z / SECTOR_M);
      if (lastSector.sx !== sx || lastSector.sy !== sy) {
        lastSector = { sx, sy, plan: sectorPlan(seed, sx, sy, 0) };
      }
      return jsPropAt(lastSector.plan, x, z);
    },
    heightCm: (x, z) => {
      if (!backend) return null;
      return typeof backend.heightCm === "function" ? backend.heightCm(seed, x, z) : jsHeightCm(seed, x, z);
    },
    /**
     * A sector's biome index. The module answers from the hash, without sampling
     * a plan; the fallback reads the same name off the JavaScript twin.
     */
    biomeIndex: (sx, sy) => {
      if (!backend) return null;
      return typeof backend.biomeIndex === "function"
        ? backend.biomeIndex(seed, sx, sy)
        : BIOMES.indexOf(jsBiomeAt(seed, sx, sy));
    },
    /** A sector's digest, from the module or the JavaScript twin. */
    sectorDigest: (sx, sy, lod = 0) => {
      if (!backend) return null;
      return typeof backend.sectorDigest === "function" ? backend.sectorDigest(seed, sx, sy, lod) : sectorPlan(seed, sx, sy, lod).digest;
    },
    /**
     * A sector summary. The module answers when it has the generator; otherwise
     * it is read off the JavaScript plan, so a UI never has to branch on the
     * backend to draw a coordinate readout.
     */
    sector: (sx, sy, lod = 0) => {
      if (!backend) return null;
      if (typeof backend.sector === "function") {
        const summary = backend.sector(seed, sx, sy, lod);
        if (summary) return summary;
      }
      const key = `${lod}:${sx}:${sy}`;
      if (lastSummary.key !== key) lastSummary = { key, plan: sectorPlan(seed, sx, sy, lod) };
      const plan = lastSummary.plan;
      return {
        originM: [plan.originM[0], plan.originM[1]],
        minCm: plan.height.minCm,
        maxCm: plan.height.maxCm,
        meanCm: plan.height.meanCm,
        temperatureC: plan.temperatureC,
        humidity: plan.humidity,
        biome: BIOMES.indexOf(plan.biome),
        landmarks: plan.landmarks.length,
        props: plan.props.length,
        samples: plan.height.samples,
        lod: plan.lod,
      };
    },
    cartridge: () => (backend && backend.cartridge()) || { format: "avante.cartridge", backend: backend ? backend.backend : "disposed" },
    /**
     * The scaling profile a device's signals imply, and the sensitivity
     * answers: pure questions over the engine's tables, answered by the typed
     * module when it is loaded and by the JavaScript twin otherwise. The scale
     * is never below 1.0 — a tier gives up effects, never resolution.
     */
    deviceProfile: (input) => (backend && typeof backend.deviceProfile === "function" ? backend.deviceProfile(input) : deviceProfileFor(input)),
    sensConvert: (from, to, sens, dpi) => (backend && typeof backend.sensConvert === "function" ? backend.sensConvert(from, to, sens, dpi) : sensConvertFor(from, to, sens, dpi)),
    yawDegrees: (game) => (backend && typeof backend.yawDegrees === "function" ? backend.yawDegrees(game) : yawDegreesFor(game)),
    lookGainFor: (game, sens, dpi) => (backend && typeof backend.lookGainFor === "function" ? backend.lookGainFor(game, sens, dpi) : lookGainFor(game, sens, dpi)),
    /**
     * Drop the world. The wasm instance's linear memory is reclaimed when the
     * last reference goes; the mirror's arrays are cleared here so a tab that
     * opens and closes a game a hundred times does not keep a hundred scenes.
     */
    dispose() {
      if (backend && backend.backend === "js") {
        backend.targets.length = 0;
        backend.boxes.length = 0;
      }
      // A bindings instance owns Rust memory; the generated `free` hands it back.
      if (backend && typeof backend.free === "function") backend.free();
      backend = null;
      accumulate = 0;
      lastNow = 0;
    },
    /**
     * Frame-budget governor: take real time, hand the simulation fixed steps,
     * and report what the frame cost. This smooths the frame time for a HUD;
     * the tier decision itself belongs to `createGovernor`, which demotes on a
     * sustained overrun and promotes only after a long comfortable run.
     */
    frame(now) {
      const dt = lastNow ? Math.min((now - lastNow) / 1000, 0.1) : 0;
      lastNow = now;
      accumulate = accumulate * 0.9 + dt * 0.1;
      return { dt, budgetMs: accumulate * 1000, overBudget: accumulate > 0.0166 };
    },
    telemetry: () => ({
      backend: backend ? backend.backend : "disposed",
      tier: quality,
      ticks: backend ? backend.state().ticks : 0,
      heapKb: (backend && backend.heapKb) || 0,
      wasmKb: backend && backend.backend === "wasm" ? 62 : 0,
      bindings: Boolean(backend && backend.bindings),
    }),
  };
}

/** The tier list, for a settings row or a studio dropdown. */
export function tierOptions() {
  return Object.entries(TIERS).map(([id, value]) => ({ id, label: value.label }));
}
