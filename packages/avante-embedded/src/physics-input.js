/* ---------------------------------------------------------------------------
   @avante/physics-input — broadphase and calibrated controls.

   Three things live here because they are the same problem from three sides:
   which pairs are worth testing (spatial hash), does a swept ray hit a box
   (slab test, mirroring `ray_aabb` in Rust), and what sensitivity turns a mouse
   into a known 360° distance.
   --------------------------------------------------------------------------- */

/** Degrees of yaw per mouse count, per engine family. */
export const YAW = {
  source: 0.022,
  goldsrc: 0.022,
  apex: 0.022,
  overwatch: 0.0066,
  valorant: 0.07,
};

const round = (value, places = 4) => {
  const factor = 10 ** places;
  return Math.round(value * factor) / factor;
};

/**
 * Centimetres of mouse travel for one 360° turn — the number players actually
 * compare across games.
 */
export function cm360({ dpi, sensitivity, yaw = YAW.source } = {}) {
  if (!(dpi > 0) || !(sensitivity > 0) || !(yaw > 0)) return null;
  const counts = 360 / (sensitivity * yaw);
  return round((counts / dpi) * 2.54, 2);
}

/** The in-game sensitivity that produces a given cm/360. */
export function sensitivityFor({ dpi, cm360: target, yaw = YAW.source } = {}) {
  if (!(dpi > 0) || !(target > 0) || !(yaw > 0)) return null;
  const counts = (target / 2.54) * dpi;
  return round(360 / (counts * yaw), 6);
}

/**
 * Carry a player's muscle memory from one game to another, optionally at a new
 * DPI. Returns `null` for unusable input rather than a plausible-looking lie.
 */
export function convertSensitivity({ from = "source", to = "source", dpi, sensitivity, targetDpi } = {}) {
  const cm = cm360({ dpi, sensitivity, yaw: YAW[from] ?? YAW.source });
  if (cm === null) return null;
  const converted = sensitivityFor({ dpi: targetDpi ?? dpi, cm360: cm, yaw: YAW[to] ?? YAW.source });
  return converted === null ? null : { cm360: cm, sensitivity: converted };
}

/** Normalise a movement intent so a diagonal is not a free speed boost. */
export function normalizeMove({ forward = 0, right = 0 } = {}) {
  const length = Math.hypot(forward, right);
  if (length <= 1) return { forward, right };
  return { forward: forward / length, right: right / length };
}

const cellKey = (x, y, z) => `${x},${y},${z}`;

/**
 * A uniform-grid broadphase. Insert a box once, then query the cells a box or
 * ray overlaps instead of walking every collider. Ids are caller-owned, so the
 * same grid can index engine entities or decoded timeline segments.
 */
export function createSpatialHash({ cell = 4 } = {}) {
  const size = Math.max(0.5, cell);
  const buckets = new Map();
  const owners = new Map();

  const range = (min, max) => {
    const lo = [Math.floor(min.x / size), Math.floor(min.y / size), Math.floor(min.z / size)];
    const hi = [Math.floor(max.x / size), Math.floor(max.y / size), Math.floor(max.z / size)];
    return { lo, hi };
  };

  return {
    get cell() {
      return size;
    },
    insert(id, min, max) {
      const { lo, hi } = range(min, max);
      const keys = [];
      for (let x = lo[0]; x <= hi[0]; x += 1) {
        for (let y = lo[1]; y <= hi[1]; y += 1) {
          for (let z = lo[2]; z <= hi[2]; z += 1) {
            const key = cellKey(x, y, z);
            if (!buckets.has(key)) buckets.set(key, new Set());
            buckets.get(key).add(id);
            keys.push(key);
          }
        }
      }
      owners.set(id, keys);
      return id;
    },
    remove(id) {
      const keys = owners.get(id);
      if (!keys) return false;
      for (const key of keys) {
        const bucket = buckets.get(key);
        if (!bucket) continue;
        bucket.delete(id);
        if (bucket.size === 0) buckets.delete(key);
      }
      owners.delete(id);
      return true;
    },
    /** Unique ids whose cells overlap the query box. */
    query(min, max) {
      const { lo, hi } = range(min, max);
      const found = new Set();
      for (let x = lo[0]; x <= hi[0]; x += 1) {
        for (let y = lo[1]; y <= hi[1]; y += 1) {
          for (let z = lo[2]; z <= hi[2]; z += 1) {
            const bucket = buckets.get(cellKey(x, y, z));
            if (!bucket) continue;
            for (const id of bucket) found.add(id);
          }
        }
      }
      return found;
    },
    /** Candidate ids along a ray, walked cell by cell at `step` metres. */
    ray(origin, dir, { max = 60, step = size } = {}) {
      const found = new Set();
      const length = Math.hypot(dir.x, dir.y, dir.z) || 1;
      const unit = { x: dir.x / length, y: dir.y / length, z: dir.z / length };
      for (let travelled = 0; travelled <= max; travelled += step) {
        const key = cellKey(
          Math.floor((origin.x + unit.x * travelled) / size),
          Math.floor((origin.y + unit.y * travelled) / size),
          Math.floor((origin.z + unit.z * travelled) / size),
        );
        const bucket = buckets.get(key);
        if (!bucket) continue;
        for (const id of bucket) found.add(id);
      }
      return found;
    },
    get size() {
      return owners.size;
    },
    clear() {
      buckets.clear();
      owners.clear();
    },
  };
}

/**
 * Swept ray against an axis-aligned box — the slab test from
 * `crates/avante-engine/src/physics.rs`, returning the entry distance or null.
 */
export function sweepRay({ origin, dir, max = Infinity }, { min, max: boxMax }) {
  let tmin = 0;
  let tmax = max;
  for (const axis of ["x", "y", "z"]) {
    const d = dir[axis];
    if (Math.abs(d) < 1e-8) {
      if (origin[axis] < min[axis] || origin[axis] > boxMax[axis]) return null;
      continue;
    }
    const inv = 1 / d;
    let t1 = (min[axis] - origin[axis]) * inv;
    let t2 = (boxMax[axis] - origin[axis]) * inv;
    if (t1 > t2) [t1, t2] = [t2, t1];
    tmin = Math.max(tmin, t1);
    tmax = Math.min(tmax, t2);
    if (tmin > tmax) return null;
  }
  return tmin;
}

/**
 * Look sensitivity the room ships with.
 *
 * The numbers are the ones a player can type into the game they came from, at
 * the DPI the preset assumes, so the pause menu can name a real setting instead
 * of a multiplier on an imaginary one. PUBG is on its own scale (its in-game
 * slider is ~1–100, not a cm/360 dial), which is why it is not comparable to the
 * others and carries its own `scale` note rather than a converted value.
 */
export const LOOK_SENSITIVITY = Object.freeze({
  valorant: Object.freeze({ game: "valorant", sensitivity: 0.382, dpi: 1600 }),
  cs2: Object.freeze({ game: "cs2", sensitivity: 1.2145892, dpi: 1600 }),
  farlight84: Object.freeze({ game: "farlight84", sensitivity: 1.2145892, dpi: 1600 }),
  apex: Object.freeze({ game: "apex", sensitivity: 1.2145892, dpi: 1600 }),
  roblox: Object.freeze({ game: "roblox", sensitivity: 0.094, dpi: 1600 }),
  pubg: Object.freeze({ game: "pubg", sensitivity: 39, dpi: 1600, scale: "game-slider" }),
});

/** The pitch step a prop physics tick is integrated at: 120 Hz, not the frame. */
export const ROOM_STEP = 1 / 120;

/** Below this speed and height, a prop is asleep and costs nothing. */
const SLEEP_SPEED = 0.012;
const SLEEP_HEIGHT = 0.002;

function vec(x = 0, y = 0, z = 0) {
  return { x, y, z };
}

function copy(into, from) {
  into.x = from.x;
  into.y = from.y;
  into.z = from.z;
  return into;
}

/**
 * A fixed-timestep room simulation for knockable props.
 *
 * Why it lives here and not in a React component: a room's props are state that
 * must advance at a fixed rate no matter what the display does, must be the same
 * on every device, and must survive a re-render. So the integrator is a pure
 * function of (props, dt) with no DOM, no `requestAnimationFrame` and no
 * `Math.random`, and a surface only reads a snapshot from it each frame.
 *
 * Shape of a body: `{ id, pos, vel, angle, spin, radius, mass, restitution,
 * mount }`. A `mount` is a spring to a rest pose (a lamp arm, a chair back):
 * `{ to: {x,y,z}, stiffness, damping }`. Everything is metres and seconds.
 *
 * The step is 120 Hz with an accumulator, and `snapshot(alpha)` interpolates
 * between the last two fixed states so a 240 Hz display does not show 120 Hz
 * stutter. Bodies that settle are frozen until an impulse wakes them, which is
 * what keeps an idle room at near-zero cost.
 */
export function createRoomPhysics(options = {}) {
  const {
    gravity = -9.81,
    floor = 0,
    bounds = { minX: -4, maxX: 4, minZ: -4, maxZ: 4 },
    linearDamping = 0.35,
    angularDamping = 1.6,
    sleepAfter = 0.4,
    props = [],
  } = options;

  const bodies = [];
  let accumulator = 0;
  let steps = 0;

  function add(body) {
    const radius = body.radius ?? 0.05;
    const mass = Math.max(1e-4, body.mass ?? 0.4);
    const position = vec(body.x ?? 0, body.y ?? radius, body.z ?? 0);
    const entry = {
      id: body.id ?? `prop-${bodies.length}`,
      pos: position,
      prev: copy(vec(), position),
      vel: vec(body.vx ?? 0, body.vy ?? 0, body.vz ?? 0),
      angle: body.angle ?? 0,
      prevAngle: body.angle ?? 0,
      spin: body.spin ?? 0,
      radius,
      mass,
      invMass: 1 / mass,
      restitution: Math.min(1, Math.max(0, body.restitution ?? 0.32)),
      mount: body.mount
        ? {
            to: vec(body.mount.to?.x ?? position.x, body.mount.to?.y ?? position.y, body.mount.to?.z ?? position.z),
            stiffness: body.mount.stiffness ?? 40,
            damping: body.mount.damping ?? 6,
          }
        : null,
      rest: copy(vec(), position),
      restAngle: body.angle ?? 0,
      asleep: false,
      asleepFor: 0,
    };
    bodies.push(entry);
    return entry;
  }

  for (const prop of props) add(prop);

  function wake(body) {
    body.asleep = false;
    body.asleepFor = 0;
  }

  /**
   * One fixed tick. Kept separate and exported through `step` so a test can
   * advance exactly one 120 Hz tick without touching a clock.
   */
  function tick() {
    const h = ROOM_STEP;
    steps += 1;
    for (const body of bodies) {
      body.prev.x = body.pos.x;
      body.prev.y = body.pos.y;
      body.prev.z = body.pos.z;
      body.prevAngle = body.angle;

      if (body.asleep) continue;

      if (body.mount) {
        // Spring to the rest pose, damped toward zero velocity. Semi-implicit,
        // so it stays stable at any stiffness the presets use.
        const k = body.mount.stiffness;
        const c = body.mount.damping;
        body.vel.x += ((body.mount.to.x - body.pos.x) * k - body.vel.x * c) * h;
        body.vel.y += ((body.mount.to.y - body.pos.y) * k - body.vel.y * c) * h;
        body.vel.z += ((body.mount.to.z - body.pos.z) * k - body.vel.z * c) * h;
      } else {
        body.vel.y += gravity * h;
      }

      const damp = Math.exp(-linearDamping * h);
      body.vel.x *= damp;
      body.vel.z *= damp;

      body.pos.x += body.vel.x * h;
      body.pos.y += body.vel.y * h;
      body.pos.z += body.vel.z * h;
      body.angle += body.spin * h;
      body.spin *= Math.exp(-angularDamping * h);

      // Floor: a bounce scaled by restitution, then friction on the contact.
      const rest = floor + body.radius;
      if (body.pos.y <= rest) {
        body.pos.y = rest;
        if (body.vel.y < 0) {
          body.vel.y = -body.vel.y * body.restitution;
          // Contact steals horizontal and angular momentum; without this a
          // knocked mug slides forever, which reads as ice rather than a desk.
          body.vel.x *= 0.55;
          body.vel.z *= 0.55;
          body.spin *= 0.6;
          if (Math.abs(body.vel.y) < 0.05) body.vel.y = 0;
        }
      }

      // Walls are a hard clamp; the room is a box, not a level.
      if (body.pos.x < bounds.minX + body.radius) {
        body.pos.x = bounds.minX + body.radius;
        body.vel.x = Math.abs(body.vel.x) * body.restitution;
      } else if (body.pos.x > bounds.maxX - body.radius) {
        body.pos.x = bounds.maxX - body.radius;
        body.vel.x = -Math.abs(body.vel.x) * body.restitution;
      }
      if (body.pos.z < bounds.minZ + body.radius) {
        body.pos.z = bounds.minZ + body.radius;
        body.vel.z = Math.abs(body.vel.z) * body.restitution;
      } else if (body.pos.z > bounds.maxZ - body.radius) {
        body.pos.z = bounds.maxZ - body.radius;
        body.vel.z = -Math.abs(body.vel.z) * body.restitution;
      }

      const speed = Math.hypot(body.vel.x, body.vel.y, body.vel.z);
      const still = speed < SLEEP_SPEED && body.pos.y - rest < SLEEP_HEIGHT && Math.abs(body.spin) < SLEEP_SPEED;
      body.asleepFor = still ? body.asleepFor + h : 0;
      if (body.asleepFor >= sleepAfter) {
        body.asleep = true;
        copy(body.vel, vec());
        body.spin = 0;
      }
    }
  }

  return {
    bodies,
    /** Fixed-step advance with an accumulator; returns the leftover alpha. */
    step(dt) {
      if (!(dt > 0)) return accumulator / ROOM_STEP;
      accumulator += Math.min(dt, 0.25);
      let guard = 0;
      while (accumulator >= ROOM_STEP && guard < 240) {
        tick();
        accumulator -= ROOM_STEP;
        guard += 1;
      }
      return accumulator / ROOM_STEP;
    },
    /** Interpolated pose for this frame, between the last two fixed states. */
    snapshot(alpha = 0) {
      const a = Math.min(1, Math.max(0, alpha));
      return bodies.map((body) => ({
        id: body.id,
        x: body.prev.x + (body.pos.x - body.prev.x) * a,
        y: body.prev.y + (body.pos.y - body.prev.y) * a,
        z: body.prev.z + (body.pos.z - body.prev.z) * a,
        angle: body.prevAngle + (body.angle - body.prevAngle) * a,
        asleep: body.asleep,
      }));
    },
    /** Instant change in velocity: an impulse divided by mass. Wakes the body. */
    impulse(id, vector, offset = null) {
      const body = bodies.find((entry) => entry.id === id);
      if (!body) return false;
      wake(body);
      body.vel.x += vector.x * body.invMass;
      body.vel.y += vector.y * body.invMass;
      body.vel.z += vector.z * body.invMass;
      if (offset) {
        // Only the horizontal moment is modelled; a prop spinning out of a desk
        // corner is the effect a visitor reads, and the vertical axis is the one
        // that would need a full quaternion to be honest.
        const lever = offset.x * vector.z - offset.z * vector.x;
        body.spin += lever * body.invMass * 0.5;
      }
      return true;
    },
    /** Live telemetry for the HUD: awake bodies and the tick count. */
    stats() {
      const awake = bodies.reduce((total, body) => total + (body.asleep ? 0 : 1), 0);
      return { bodies: bodies.length, awake, steps };
    },
    reset() {
      for (const body of bodies) {
        copy(body.pos, body.rest);
        copy(body.prev, body.rest);
        copy(body.vel, vec());
        body.angle = body.restAngle;
        body.prevAngle = body.restAngle;
        body.spin = 0;
        body.asleep = false;
        body.asleepFor = 0;
      }
      accumulator = 0;
      steps = 0;
    },
  };
}
