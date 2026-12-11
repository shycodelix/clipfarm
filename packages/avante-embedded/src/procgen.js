/* ---------------------------------------------------------------------------
   Avante Engine — procedural worlds.

   A world is a number. Every height, biome, landmark and prop here is a pure
   function of `(seed, sectorX, sectorY)`, so a sector can be thrown away and
   rebuilt years later on another machine and come back identical. Nothing in
   this file stores a world; the largest thing it returns is one sector's plan.

   The maths is integer on purpose. `Math.imul` and `>>> 0` give the same 32-bit
   words JavaScript and WebAssembly agree on, so a plan generated here is the
   plan a Rust port generates — no epsilon, no drift, no "close enough".
   --------------------------------------------------------------------------- */

/** Metres on a side of one sector. A 64 m grid is one screen of terrain at a
 *  gallop and still small enough that a plan is a few hundred bytes. */
export const SECTOR_M = 64;

/** The tallest a hill can get, in centimetres. Heights are integers so two
 *  machines that disagree about floats still agree about a hillside. */
export const HEIGHT_CM = 900;

/** Biomes are labels, not rules: each one owns a palette of prop ids and a
 *  climate correction, and the generator picks one per sector. */
export const BIOMES = ["lush", "desert", "frozen", "volcanic", "ocean", "toxic"];

/** What grows where. Ids are catalogue ids (`assets.js`), not file paths, so a
 *  CC0 kit can be swapped without regenerating the world. */
export const BIOME_PROPS = {
  lush: ["flora.conifer", "flora.fern", "rock.moss", "flora.broadleaf"],
  desert: ["rock.sandstone", "flora.cactus", "rock.shard", "debris.hull"],
  frozen: ["flora.conifer", "rock.ice", "rock.shard", "debris.hull"],
  volcanic: ["rock.basalt", "rock.shard", "flora.ash", "debris.hull"],
  ocean: ["flora.kelp", "rock.coral", "debris.hull", "rock.sandstone"],
  toxic: ["flora.spore", "rock.moss", "flora.ash", "debris.hull"],
};

/** Landmark kinds the generator can place. A kind is a contract with the
 *  renderer: it decides which prefab is instanced, not what the plan contains. */
export const LANDMARK_KINDS = ["monolith", "crash-site", "outpost", "geyser", "ruin"];

/** How many sectors out each LOD ring reaches, and where the ring starts. */
export const LOD_RADII = [1, 2, 4, 6];
export const LOD_DISTANCE_M = [96, 288, 704, Number.POSITIVE_INFINITY];

const CELLS_M = [32, 8, 2];
const AMPS_Q8 = [256, 90, 31];
const AMP_SUM_Q8 = 377;
const SALT_BIOME = 0xb10e;
const SALT_CLIMATE = 0xc11a;
const SALT_LANDMARK = 0x1a4d;
const SALT_PROP = 0x9a1c;
const SALT_DIGEST = 0xd16e;

/**
 * The 32-bit avalanche every other function is built on. Two imuls and three
 * shifts: cheap enough to call thousands of times per sector, and with no
 * platform-dependent step in it.
 *
 * @param {number} value
 * @returns {number} an unsigned 32-bit integer
 */
export function mix32(value) {
  let x = value >>> 0;
  x = (x ^ (x >>> 16)) >>> 0;
  x = Math.imul(x, 0x7feb352d) >>> 0;
  x = (x ^ (x >>> 15)) >>> 0;
  x = Math.imul(x, 0x846ca68b) >>> 0;
  x = (x ^ (x >>> 16)) >>> 0;
  return x;
}

/**
 * A coordinate hash: the same `(seed, x, y, salt)` gives the same word forever.
 *
 * @param {number} seed
 * @param {number} x
 * @param {number} y
 * @param {number} [salt]
 * @returns {number} an unsigned 32-bit integer
 */
export function hash2(seed, x, y, salt = 0) {
  let h = mix32((seed >>> 0) ^ 0x9e3779b9);
  h = mix32(h ^ (Math.imul(x | 0, 0x9e3779b1) >>> 0));
  h = mix32(h ^ (Math.imul(y | 0, 0x85ebca6b) >>> 0));
  h = mix32(h ^ (salt | 0));
  return h >>> 0;
}

/** The same hash, mapped to `[0, 1)`. Kept for readability at call sites. */
export function hashUnit(seed, x, y, salt = 0) {
  return hash2(seed, x, y, salt) / 4294967296;
}

/** `"sx,sy"` — one string a `Map` or `Set` can key on without allocation churn. */
export function sectorKey(sx, sy) {
  return `${sx},${sy}`;
}

/** The inverse of `sectorKey`. An unparsable key yields `null`, never a guess. */
export function parseSectorKey(key) {
  const match = /^(-?\d+),(-?\d+)$/.exec(String(key));
  return match ? { sx: Number(match[1]), sy: Number(match[2]) } : null;
}

/** Which sector a world position falls in. */
export function sectorOf(worldX, worldZ) {
  return { sx: Math.floor(worldX / SECTOR_M), sy: Math.floor(worldZ / SECTOR_M) };
}

/* ---------- terrain ---------- */

function smoothstepQ16(t) {
  // 3t² - 2t³ in Q16. The numerator stays under 2^53, so the division is exact.
  return Math.floor(((3 * 65536 - 2 * t) * t * t) / 4294967296);
}

function lerpQ16(a, b, weight) {
  return a + Math.floor(((b - a) * weight) / 65536);
}

function latticeQ16(seed, gx, gy, octave) {
  return hash2(seed, gx, gy, 0x51ed + octave) >>> 16;
}

function sampleQ16(seed, wx, wz, octave) {
  const cell = CELLS_M[octave];
  const gx = Math.floor(wx / cell);
  const gy = Math.floor(wz / cell);
  const fx = Math.floor(((wx - gx * cell) * 65536) / cell);
  const fy = Math.floor(((wz - gy * cell) * 65536) / cell);
  const s = smoothstepQ16(fx);
  const t = smoothstepQ16(fy);
  const north = lerpQ16(latticeQ16(seed, gx, gy, octave), latticeQ16(seed, gx + 1, gy, octave), s);
  const south = lerpQ16(latticeQ16(seed, gx, gy + 1, octave), latticeQ16(seed, gx + 1, gy + 1, octave), s);
  return lerpQ16(north, south, t);
}

/**
 * Terrain height at a world position, in centimetres. Three octaves of value
 * noise, summed in fixed point so the result is identical on every machine.
 * Positions are independent of sectors: the hillside at x = 64 is continuous
 * with the one at x = 63.99, so sectors never show a seam.
 *
 * @param {number} seed
 * @param {number} worldX metres
 * @param {number} worldZ metres
 * @returns {number} 0..HEIGHT_CM
 */
export function heightCm(seed, worldX, worldZ) {
  let sum = 0;
  for (let octave = 0; octave < CELLS_M.length; octave += 1) {
    sum += (sampleQ16(seed, worldX, worldZ, octave) * AMPS_Q8[octave]) >> 8;
  }
  const scaled = Math.floor((sum * 256 * HEIGHT_CM) / (AMP_SUM_Q8 * 65536));
  return scaled < 0 ? 0 : scaled > HEIGHT_CM ? HEIGHT_CM : scaled;
}

/** The same height in metres, for callers that place objects in world units. */
export function heightM(seed, worldX, worldZ) {
  return heightCm(seed, worldX, worldZ) / 100;
}

/* ---------- climate and content ---------- */

/** The biome a sector belongs to. */
export function biomeAt(seed, sx, sy) {
  return BIOMES[hash2(seed, sx, sy, SALT_BIOME) % BIOMES.length];
}

/** Temperature and humidity, both integers, both deterministic per sector. */
export function climateAt(seed, sx, sy) {
  const biome = biomeAt(seed, sx, sy);
  const base = 12 - 30 * (BIOMES.indexOf(biome) === 2 ? 1 : 0); // frozen is cold
  const temperatureC = base + Math.round(hashUnit(seed, sx, sy, SALT_CLIMATE) * 24) - 8;
  const humidity = hash2(seed, sx, sy, SALT_CLIMATE + 1) % 101;
  return { biome, temperatureC, humidity };
}

/** The proportional scale of a scatter prop, in Q8 (256 = 1.0x). */
function scaleQ8(seed, sx, sy, index) {
  return 128 + (hash2(seed, sx, sy, SALT_PROP + index) % 385); // 0.5x .. 2.0x
}

/**
 * Landmarks placed in a sector. Count, kind, position and radius all come from
 * the sector hash, and the height comes from the shared terrain function, so a
 * monument always sits *on* its hill rather than floating near it.
 */
export function landmarks(seed, sx, sy) {
  const count = hash2(seed, sx, sy, SALT_LANDMARK) % 3;
  const out = [];
  for (let index = 0; index < count; index += 1) {
    const h = hash2(seed, sx, sy, SALT_LANDMARK + index * 7 + 1);
    const x = sx * SECTOR_M + (h % SECTOR_M);
    const z = sy * SECTOR_M + ((h >>> 8) % SECTOR_M);
    out.push({
      kind: LANDMARK_KINDS[h % LANDMARK_KINDS.length],
      x,
      z,
      yCm: heightCm(seed, x, z),
      radiusM: 2 + ((h >>> 16) % 11),
    });
  }
  return out;
}

/**
 * Props scattered through a sector, as catalogue ids. LOD 1 keeps every other
 * prop and LOD 2 keeps none: the far ring draws landmarks and terrain only, so
 * a 289-sector horizon costs 289 plans, not 289 thousand instances.
 */
export function scatter(seed, sx, sy, lod = 0) {
  if (lod >= 2) return [];
  const palette = BIOME_PROPS[biomeAt(seed, sx, sy)];
  const count = 3 + (hash2(seed, sx, sy, SALT_PROP) % 10);
  const stride = lod === 1 ? 2 : 1;
  const out = [];
  for (let index = 0; index < count; index += stride) {
    const h = hash2(seed, sx, sy, SALT_PROP + index * 13 + 5);
    const x = sx * SECTOR_M + (h % SECTOR_M);
    const z = sy * SECTOR_M + ((h >>> 8) % SECTOR_M);
    out.push({
      asset: palette[index % palette.length],
      x,
      z,
      yCm: heightCm(seed, x, z),
      scaleQ8: scaleQ8(seed, sx, sy, index),
      yawMilli: (h >>> 16) % 360000,
    });
  }
  return out;
}

/**
 * The world-space box a prop can be hit in, in metres: `[min, max]`.
 *
 * The footprint grows with the Q8 scale, so a 2x tree is hittable further out
 * than a 0.5x fern, and the box starts at the terrain height the prop sits on.
 * The Rust twin (`procgen::prop_aabb`) uses the same formula, which the smoke
 * suite compares prop by prop.
 */
export function propAabb(prop) {
  const radius = 0.5 + (prop.scaleQ8 / 256) * 1.5;
  const base = prop.yCm / 100;
  return [
    [prop.x - radius, base, prop.z - radius],
    [prop.x + radius, base + radius * 3, prop.z + radius],
  ];
}

/**
 * A plan's scatter as boxes, in plan order, so the browser can answer "what is
 * under this point" with the same numbers the Rust grid indexes.
 */
export function indexSectorProps(plan) {
  return plan.props.map((prop, index) => {
    const [min, max] = propAabb(prop);
    return { index, min, max };
  });
}

/**
 * The props whose boxes overlap a world-space box, as plan indices.
 *
 * The JavaScript twin of the Rust grid query the broadphase test covers: a
 * brushed selection or a treeline sweep can use it without a plan rebuild.
 */
export function queryProps(plan, min, max) {
  return indexSectorProps(plan)
    .filter(
      (box) =>
        box.min[0] <= max[0] && box.max[0] >= min[0] && box.min[2] <= max[2] && box.max[2] >= min[2],
    )
    .map((box) => box.index);
}

/**
 * The first prop whose footprint contains a point, ignoring height, or `null`.
 *
 * Picking, not collision: a prop is either under the cursor or it is not, and a
 * caller that needs the height asks `heightCm` for it.
 */
export function propAt(plan, x, z) {
  return (
    plan.props.find((prop) => {
      const [min, max] = propAabb(prop);
      return x >= min[0] && x <= max[0] && z >= min[2] && z <= max[2];
    }) ?? null
  );
}

/**
 * The nearest scattered prop to a point, as `[index, prop]`, or `null` for a
 * sector whose LOD keeps no scatter.
 *
 * A collision proxy, a footstep material or an interaction prompt wants the prop
 * under a position, and wants it without rebuilding the plan or sorting a list
 * that is not sorted. Ties keep the lower index, so the answer is as
 * deterministic as the scatter itself — the Rust twin asserts the same vector.
 */
export function nearestProp(seed, sx, sy, lod, x, z) {
  const props = scatter(seed, sx, sy, lod);
  let best = null;
  let bestDistance = Number.POSITIVE_INFINITY;
  for (let index = 0; index < props.length; index += 1) {
    const prop = props[index];
    const dx = prop.x - x;
    const dz = prop.z - z;
    const distance = dx * dx + dz * dz;
    if (distance < bestDistance) {
      bestDistance = distance;
      best = [index, prop];
    }
  }
  return best;
}

/* ---------- one sector ---------- */

/**
 * Everything the renderer and the physics need for one sector at one LOD. This
 * is the unit of streaming: generate it, hand it to the scene, drop it.
 *
 * @param {number} seed
 * @param {number} sx
 * @param {number} sy
 * @param {number} [lod] 0 near, 1 mid, 2 far
 */
export function sectorPlan(seed, sx, sy, lod = 0) {
  const { biome, temperatureC, humidity } = climateAt(seed, sx, sy);
  const step = SECTOR_M / 4;
  // Straight `heightCm`, not a fresh sampler: a plan is built once, and a sampler
  // created per plan is an allocation that never gets a second hit. The sampler
  // is for callers that query the *same* points every frame.
  let minCm = HEIGHT_CM;
  let maxCm = 0;
  let sumCm = 0;
  let samples = 0;
  for (let ix = 0; ix <= 4; ix += 1) {
    for (let iz = 0; iz <= 4; iz += 1) {
      const cm = heightCm(seed, sx * SECTOR_M + ix * step, sy * SECTOR_M + iz * step);
      if (cm < minCm) minCm = cm;
      if (cm > maxCm) maxCm = cm;
      sumCm += cm;
      samples += 1;
    }
  }
  return {
    seed,
    sx,
    sy,
    lod,
    originM: [sx * SECTOR_M, sy * SECTOR_M],
    biome,
    temperatureC,
    humidity,
    height: { minCm, maxCm, meanCm: Math.round(sumCm / samples), samples },
    // Landmarks survive every LOD: a monolith on the horizon is the point of a
    // horizon. Only the scatter thins out.
    landmarks: landmarks(seed, sx, sy),
    props: scatter(seed, sx, sy, lod),
    digest: hash2(seed, sx, sy, SALT_DIGEST),
  };
}

/**
 * A bounded cache of sector plans.
 *
 * The streamer and the renderer ask for the same sector in the same frame, and
 * a plan is not free (25 height samples). This keeps the last `limit` plans by
 * `(seed, sx, sy, lod)` and hands back the *same* object, so a resident sector
 * costs a `Map` lookup. Eviction is insertion-order (LRU on read), which is
 * enough for a ring that moves forward: the sectors dropped are the ones behind
 * the camera.
 *
 * The returned plan must be treated as read-only; the cache does not deep-freeze
 * because a renderer may want to attach a mesh to it.
 *
 * @param {{limit?: number}} [options]
 */
export function createSectorCache({ limit = 256 } = {}) {
  const max = Math.max(1, limit | 0);
  const plans = new Map();
  return {
    get(seed, sx, sy, lod = 0) {
      const key = `${seed}|${sx},${sy}|${lod}`;
      const hit = plans.get(key);
      if (hit) {
        // Re-insert so the read counts as recent, which is what makes the
        // eviction order "behind the camera" rather than "first asked for".
        plans.delete(key);
        plans.set(key, hit);
        return hit;
      }
      const plan = sectorPlan(seed, sx, sy, lod);
      Object.freeze(plan);
      plans.set(key, plan);
      if (plans.size > max) plans.delete(plans.keys().next().value);
      return plan;
    },
    get size() {
      return plans.size;
    },
    has(seed, sx, sy, lod = 0) {
      return plans.has(`${seed}|${sx},${sy}|${lod}`);
    },
    clear() {
      plans.clear();
    },
  };
}

/**
 * One sector as a drawable patch: a `(stride+1)²` heightfield in world metres
 * and the triangle index buffer that connects it.
 *
 * Positions are `[x, y, z]` triples in world space, so a mesh can be dropped
 * into a scene with no per-sector transform. `indices` is a `Uint32Array` of
 * two triangles per cell; a `Uint16Array` would cap a sector at 65 535 vertices,
 * which a stride of 180 would reach.
 *
 * @param {object} plan a value from `sectorPlan`
 * @param {{stride?: number}} [options] vertices per side, 1..256
 */
// A few meshes are kept between calls: a stationary sector is re-drawn every
// frame, and alternating between two nearby sectors (a border, a spawn) must not
// evict the one it is about to need. The buffers are shared, so treat the result
// as read-only.
const MESH_CACHE_LIMIT = 4;
const meshCache = new Map();

/**
 * The height of every vertex a sector mesh would use, in centimetres.
 *
 * A caller with the module loaded passes `sample: engine.heightCm`, which reads
 * `av_height` instead of running the JavaScript octaves — one crossing per
 * vertex rather than three hashes, and the same integer either way. Without a
 * sampler it is exactly `heightCm(plan.seed, x, z)`.
 *
 * @param {object} plan a value from `sectorPlan`
 * @param {{stride?: number, sample?: (x: number, z: number) => number}} [options]
 */
export function sectorMeshHeights(plan, { stride = 8, sample } = {}) {
  const steps = Math.max(1, Math.min(256, stride | 0));
  const side = steps + 1;
  const step = SECTOR_M / steps;
  const originX = plan.originM[0];
  const originZ = plan.originM[1];
  const read = typeof sample === "function" ? sample : (x, z) => heightCm(plan.seed, x, z);
  const heights = new Float32Array(side * side);
  let cursor = 0;
  for (let iz = 0; iz < side; iz += 1) {
    for (let ix = 0; ix < side; ix += 1) {
      heights[cursor] = read(originX + ix * step, originZ + iz * step);
      cursor += 1;
    }
  }
  return heights;
}

export function buildSectorMesh(plan, { stride = 8, sample } = {}) {
  const steps = Math.max(1, Math.min(256, stride | 0));
  // A caller-supplied sampler is not cached: the cache is keyed by sector, and a
  // second caller with a different sampler must not be handed the first one's
  // buffers. The default sampler is the generator itself, so it is cacheable.
  const cacheKey = `${plan.seed}|${plan.sx},${plan.sy}|${plan.digest}|${steps}`;
  const cached = typeof sample === "function" ? undefined : meshCache.get(cacheKey);
  if (cached) {
    // Re-insert so the read counts as recent, which is the eviction order.
    meshCache.delete(cacheKey);
    meshCache.set(cacheKey, cached);
    return cached;
  }
  const side = steps + 1;
  const positions = new Float32Array(side * side * 3);
  const step = SECTOR_M / steps;
  const originX = plan.originM[0];
  const originZ = plan.originM[1];
  const heights = sectorMeshHeights(plan, { stride: steps, sample });

  let cursor = 0;
  for (let iz = 0; iz < side; iz += 1) {
    for (let ix = 0; ix < side; ix += 1) {
      const x = originX + ix * step;
      const z = originZ + iz * step;
      positions[cursor] = x;
      positions[cursor + 1] = heights[iz * side + ix] / 100;
      positions[cursor + 2] = z;
      cursor += 3;
    }
  }

  const indices = new Uint32Array(steps * steps * 6);
  let triangle = 0;
  for (let iz = 0; iz < steps; iz += 1) {
    for (let ix = 0; ix < steps; ix += 1) {
      const topLeft = iz * side + ix;
      const topRight = topLeft + 1;
      const bottomLeft = topLeft + side;
      const bottomRight = bottomLeft + 1;
      indices[triangle] = topLeft;
      indices[triangle + 1] = bottomLeft;
      indices[triangle + 2] = topRight;
      indices[triangle + 3] = topRight;
      indices[triangle + 4] = bottomLeft;
      indices[triangle + 5] = bottomRight;
      triangle += 6;
    }
  }

  const mesh = { positions, indices, stride: steps, vertices: side * side, triangles: steps * steps * 2 };
  if (typeof sample !== "function") {
    meshCache.set(cacheKey, mesh);
    if (meshCache.size > MESH_CACHE_LIMIT) meshCache.delete(meshCache.keys().next().value);
  }
  return mesh;
}

/**
 * A memoised height sampler for one seed.
 *
 * `heightCm` is three octave evaluations for one point; a physics probe, a
 * ground snap or a `solveGround` loop asks for the same handful of points every
 * frame. This keeps the last `limit` answers by integer metre, so the cost of a
 * second query at the same spot is a `Map` lookup instead of 12 hashes.
 *
 * Points are quantised to whole metres on the way in, which is also what makes
 * the cache honest: `0.2` and `0.8` in the same metre share one answer, and the
 * result never differs from `heightCm(seed, Math.floor(x), Math.floor(z))`.
 *
 * @param {number} seed
 * @param {{limit?: number}} [options]
 */
export function createHeightSampler(seed, { limit = 4096 } = {}) {
  const max = Math.max(1, limit | 0);
  const answers = new Map();
  const sample = (worldX, worldZ) => {
    const x = Math.floor(worldX);
    const z = Math.floor(worldZ);
    const key = `${x},${z}`;
    const hit = answers.get(key);
    if (hit !== undefined) return hit;
    const cm = heightCm(seed, x, z);
    answers.set(key, cm);
    if (answers.size > max) answers.delete(answers.keys().next().value);
    return cm;
  };
  return {
    /** Height in centimetres, quantised to the metre. */
    cm: sample,
    /** Height in metres, from the same cache. */
    m: (worldX, worldZ) => sample(worldX, worldZ) / 100,
    get size() {
      return answers.size;
    },
    clear() {
      answers.clear();
    },
  };
}

/**
 * Apply a stream plan to a resident set without mutating the caller's.
 *
 * The plan is a decision, not an action: this is the one-liner that turns it
 * into the next resident set. Returning a new `Set` keeps a frame's decision
 * and its effect separate, which is what makes a rollback (or a test) trivial.
 *
 * @param {object} plan a value from `planStream`
 * @param {Iterable<string>} resident the keys currently loaded
 */
export function commitStream(plan, resident = []) {
  const next = new Set(resident);
  let evicted = 0;
  let added = 0;
  for (const key of plan?.evict ?? []) {
    if (next.delete(key)) evicted += 1;
  }
  for (const entry of plan?.load ?? []) {
    if (!next.has(entry.key)) {
      next.add(entry.key);
      added += 1;
    }
  }
  return { resident: next, added, evicted, size: next.size };
}

/**
 * A plan in one line, for a HUD or a log: what is loading, what is going, and
 * how much is resident. Never throws on a plan that has no camera.
 */
export function describeStreamPlan(plan) {
  if (!plan || !plan.centre) return "no camera";
  const deferred = plan.deferred ? ` / ${plan.deferred} deferred` : "";
  return `${plan.load.length} load / ${plan.evict.length} evict / ${plan.keep} resident${deferred}`;
}

/**
 * `sectorPlan`, but off the frame that asked for it.
 *
 * A far ring can be 169 sectors; generating them inside one frame is a visible
 * hitch even at a few hundred microseconds each. This yields once, then builds
 * the identical plan. `yieldTo` is injectable so a host can use its own
 * scheduler (an idle callback, a worker ping) instead of a macrotask.
 */
export async function sectorPlanAsync(seed, sx, sy, lod = 0, { yieldTo } = {}) {
  if (typeof yieldTo === "function") await yieldTo();
  else await new Promise((resolve) => setTimeout(resolve, 0));
  return sectorPlan(seed, sx, sy, lod);
}

/* ---------- streaming ---------- */

/** The LOD a distance from the camera earns. */
export function lodFor(distanceM) {
  for (let lod = 0; lod < LOD_DISTANCE_M.length; lod += 1) {
    if (distanceM <= LOD_DISTANCE_M[lod]) return lod;
  }
  return LOD_DISTANCE_M.length - 1;
}

/** The sector ring radius a LOD reaches. */
export function lodRadius(lod) {
  return LOD_RADII[Math.max(0, Math.min(LOD_RADII.length - 1, lod | 0))];
}

/**
 * Decide what to load and what to drop this frame.
 *
 * The rule is the one a flying camera needs: nearest first, a small cone ahead
 * of the velocity vector pre-loaded so turning does not wait for a fetch, and
 * whatever fell outside every ring evicted farthest-first within a budget.
 * Pure: the caller owns the loaded set and applies the answer.
 *
 * @param {object} options
 * @param {{x:number,z:number}} options.camera
 * @param {{x:number,z:number}} [options.velocity]
 * @param {Iterable<string>} [options.loaded] sector keys already resident
 * @param {Set<string>} [options.pending] keys already requested
 * @param {number} [options.budget] sectors to start this frame
 * @param {number} [options.evictBudget] sectors to drop this frame
 * @param {number} [options.predictive] seconds of travel to pre-load
 */
export function planStream(options) {
  const {
    camera,
    velocity = { x: 0, z: 0 },
    loaded = [],
    pending = new Set(),
    budget = 4,
    evictBudget = 6,
    predictive = 1.5,
    lodBias = 0,
  } = options ?? {};

  if (!camera || !Number.isFinite(camera.x) || !Number.isFinite(camera.z)) {
    return { centre: null, load: [], evict: [], keep: 0, wanted: 0, deferred: 0 };
  }

  const centre = sectorOf(camera.x, camera.z);
  const loadedKeys = new Set(loaded);
  const wanted = new Map();
  const maxRadius = LOD_RADII[LOD_RADII.length - 1];

  const consider = (sx, sy, reason) => {
    const x = (sx + 0.5) * SECTOR_M;
    const z = (sy + 0.5) * SECTOR_M;
    const distanceM = Math.hypot(x - camera.x, z - camera.z);
    // `lodBias` lets one frame (photo mode, a cutscene) ask for denser detail
    // without touching the resident set or the LOD policy itself.
    const lod = Math.max(0, Math.min(LOD_RADII.length - 1, lodFor(distanceM) + lodBias));
    // A renderer cross-fades by LOD rather than by frame time: a sector that
    // appears at 60% opacity while its detail catches up has no pop, and the
    // value is deterministic, so a replay fades the same way.
    const fade = [1, 0.75, 0.4, 0.15][lod];
    const key = sectorKey(sx, sy);
    const previous = wanted.get(key);
    // A predictive hit always wins: it is the sector the camera is about to be
    // in, and it must be resident before it is visible, not after.
    if (previous && (previous.reason === "predictive" || reason !== "predictive")) return;
    wanted.set(key, { key, sx, sy, lod, distanceM, reason, fade });
  };

  // The rings, ignoring `pending`: a pending sector is still wanted, it just
  // does not get requested twice.
  for (let dy = -maxRadius; dy <= maxRadius; dy += 1) {
    for (let dx = -maxRadius; dx <= maxRadius; dx += 1) {
      consider(centre.sx + dx, centre.sy + dy, "view");
    }
  }

  const speed = Math.hypot(velocity.x || 0, velocity.z || 0);
  if (speed > 0.01 && predictive > 0) {
    const aheadX = camera.x + (velocity.x / speed) * speed * predictive;
    const aheadZ = camera.z + (velocity.z / speed) * speed * predictive;
    const ahead = sectorOf(aheadX, aheadZ);
    consider(ahead.sx, ahead.sy, "predictive");
    // One more sector along the same vector: the ring the camera enters after
    // the predicted one. A camera that has just crossed a border otherwise
    // reaches the next border with nothing resident.
    const lead = sectorOf(
      aheadX + (velocity.x / speed) * SECTOR_M,
      aheadZ + (velocity.z / speed) * SECTOR_M,
    );
    consider(lead.sx, lead.sy, "predictive");
  }

  const load = [];
  for (const candidate of wanted.values()) {
    if (loadedKeys.has(candidate.key) || pending.has(candidate.key)) continue;
    load.push(candidate);
  }
  load.sort((a, b) => {
    if (a.reason !== b.reason) return a.reason === "predictive" ? -1 : 1;
    return a.distanceM - b.distanceM;
  });

  const stale = [];
  for (const key of loadedKeys) {
    if (wanted.has(key)) continue;
    const parsed = parseSectorKey(key);
    // A key that is not `"sx,sy"` is not a sector this policy can reason
    // about, so it goes first rather than leaking a cache entry forever.
    const distanceM = parsed
      ? Math.hypot((parsed.sx + 0.5) * SECTOR_M - camera.x, (parsed.sy + 0.5) * SECTOR_M - camera.z)
      : Number.POSITIVE_INFINITY;
    stale.push({ key, distanceM });
  }
  stale.sort((a, b) => b.distanceM - a.distanceM);
  const evict = stale.slice(0, Math.max(0, evictBudget)).map((entry) => entry.key);

  return {
    centre,
    load: load.slice(0, Math.max(0, budget)),
    evict,
    keep: wanted.size,
    wanted: wanted.size,
    deferred: Math.max(0, load.length - Math.max(0, budget)),
  };
}
