/* ---------------------------------------------------------------------------
   @avante/sandbox — the game core as data (Core 4).

   A sandbox, not a demo scene: a developer adds a space, a prop, a character
   and a rule without touching the renderer. Four pieces make it one:

   1. Scene format. Spaces, props, lights, spawn points and triggers stored
      as data (`avante.space`, version 1) and hot-reloaded while running:
      `parseScene` validates, `reloadScene` swaps the live scene for a new
      document and reports what changed.
   2. Prefab and asset pipeline. Verified free assets only (CC0-1.0, MIT,
      Apache-2.0; glTF magic `0x46546C67`), no primitive-block fallback, no
      re-encode, no downscale. `importFolder` walks a folder's manifest and
      refuses anything that fails the check — the manifest is the source.
   3. Rules layer. Small typed behaviours (`spawn`, `move`, `interact`,
      `trigger`) over an event bus, so a new interaction is a data file:
      `createWorld` + `loadRules` + `step`. Rules name events, the bus carries
      them, and the world answers — no engine code per interaction.
   4. Level tool. Place, snap, rotate, save and reload a space in the running
      build, and write the result back to the scene file: `place`, `snapTo`,
      `rotateBy`, `saveScene`, `loadScene`.

   The renderer is somebody else's problem: this module is the data, the
   rules and the tool. `examples/sandbox-space/` adds one new space with one
   new prop and one new rule using only data files — that space, failing or
   passing, is the gate.
   --------------------------------------------------------------------------- */

/** The scene format this build reads. */
export const SCENE_FORMAT = "avante.space";
export const SCENE_VERSION = 1;

/** glTF binary magic (`glTF` as a little-endian u32, 0x46546C67). */
export const GLTF_MAGIC = 0x46546c67;

/** Licences a prefab may carry. Anything else is refused, never reviewed. */
export const ASSET_LICENSES = Object.freeze(["CC0-1.0", "MIT", "Apache-2.0"]);

/** The four typed behaviours a rule may name. */
export const RULE_KINDS = Object.freeze(["spawn", "move", "interact", "trigger"]);

const ID = /^[a-z0-9]+(?:[.-][a-z0-9]+)*$/;
const finite3 = (v) => Array.isArray(v) && v.length === 3 && v.every((n) => Number.isFinite(n));

/**
 * Validate a scene document. Returns every problem, not the first: a scene is
 * edited by hand and fixed once per pass.
 */
export function parseScene(input) {
  const errors = [];
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return { ok: false, errors: ["scene must be an object"], scene: null };
  }
  if (input.format !== SCENE_FORMAT) errors.push(`format is ${JSON.stringify(input.format)}, expected ${SCENE_FORMAT}`);
  if (input.version !== SCENE_VERSION) errors.push(`version is ${JSON.stringify(input.version)}, expected ${SCENE_VERSION}`);
  if (typeof input.name !== "string" || !ID.test(input.name)) errors.push("name must be a dotted lowercase id");

  const list = (field) => {
    if (input[field] === undefined) return [];
    if (!Array.isArray(input[field])) {
      errors.push(`${field} must be an array`);
      return [];
    }
    return input[field];
  };

  const checkVec = (where, value) => {
    if (!finite3(value)) errors.push(`${where} must be [x, y, z] of finite numbers`);
  };

  const seen = new Set();
  const claim = (where, id) => {
    if (typeof id !== "string" || !ID.test(id)) errors.push(`${where}.id is not a dotted lowercase id`);
    else if (seen.has(id)) errors.push(`${where}.id ${id} is a duplicate`);
    else seen.add(id);
  };

  for (const [i, prop] of list("props").entries()) {
    const where = `props[${i}]`;
    if (!prop || typeof prop !== "object") { errors.push(`${where} is not an object`); continue; }
    claim(where, prop.id);
    if (typeof prop.asset !== "string" || !prop.asset) errors.push(`${where}.asset is required (a prefab id)`);
    checkVec(`${where}.at`, prop.at);
    if (prop.rotate !== undefined && !Number.isFinite(prop.rotate)) errors.push(`${where}.rotate must be a finite number`);
    if (prop.license !== undefined && !ASSET_LICENSES.includes(prop.license)) {
      errors.push(`${where}.license ${JSON.stringify(prop.license)} is not one of ${ASSET_LICENSES.join(", ")}`);
    }
  }
  for (const [i, light] of list("lights").entries()) {
    const where = `lights[${i}]`;
    if (!light || typeof light !== "object") { errors.push(`${where} is not an object`); continue; }
    claim(where, light.id);
    checkVec(`${where}.at`, light.at);
    if (light.kind !== undefined && !["point", "dir", "ambient"].includes(light.kind)) errors.push(`${where}.kind must be point, dir or ambient`);
  }
  for (const [i, spawn] of list("spawns").entries()) {
    const where = `spawns[${i}]`;
    if (!spawn || typeof spawn !== "object") { errors.push(`${where} is not an object`); continue; }
    claim(where, spawn.id);
    checkVec(`${where}.at`, spawn.at);
  }
  for (const [i, trigger] of list("triggers").entries()) {
    const where = `triggers[${i}]`;
    if (!trigger || typeof trigger !== "object") { errors.push(`${where} is not an object`); continue; }
    claim(where, trigger.id);
    checkVec(`${where}.at`, trigger.at);
    if (!Number.isFinite(trigger.radius) || trigger.radius <= 0) errors.push(`${where}.radius must be a positive number`);
    if (typeof trigger.on !== "string" || !trigger.on) errors.push(`${where}.on (the event it fires) is required`);
  }
  for (const [i, rule] of list("rules").entries()) {
    const where = `rules[${i}]`;
    if (!rule || typeof rule !== "object") { errors.push(`${where} is not an object`); continue; }
    claim(where, rule.id);
    if (!RULE_KINDS.includes(rule.kind)) errors.push(`${where}.kind must be one of ${RULE_KINDS.join(", ")}`);
    if (typeof rule.on !== "string" || !rule.on) errors.push(`${where}.on (the event it answers) is required`);
  }

  if (errors.length) return { ok: false, errors, scene: null };
  return {
    ok: true,
    errors,
    scene: {
      format: SCENE_FORMAT,
      version: SCENE_VERSION,
      name: input.name,
      props: list("props"),
      lights: list("lights"),
      spawns: list("spawns"),
      triggers: list("triggers"),
      rules: list("rules"),
    },
  };
}

/** The scene as a document, for writing back to its file. */
export function saveScene(scene) {
  const parsed = parseScene(scene);
  if (!parsed.ok) throw new Error(`saveScene: ${parsed.errors.join("; ")}`);
  return JSON.stringify(parsed.scene, null, 2) + "\n";
}

/**
 * One prefab manifest entry, verified. `magic` is the file's first four bytes
 * as a little-endian u32 — a real glTF, not a primitive block with a name.
 * Refusals are returned, not thrown, so an import lists every bad asset once.
 */
export function verifyAsset(entry) {
  const errors = [];
  if (!entry || typeof entry !== "object") return { ok: false, errors: ["asset is not an object"] };
  if (typeof entry.id !== "string" || !ID.test(entry.id)) errors.push("id is not a dotted lowercase id");
  if (!ASSET_LICENSES.includes(entry.license)) errors.push(`license ${JSON.stringify(entry.license)} is not one of ${ASSET_LICENSES.join(", ")}`);
  if (entry.magic !== GLTF_MAGIC) errors.push(`magic is not glTF (0x46546c67)`);
  if (typeof entry.url !== "string" || !(entry.url.startsWith("https://") || entry.url.startsWith("/"))) {
    errors.push("url must be https or a root-relative path");
  }
  if (!Number.isInteger(entry.bytes) || entry.bytes <= 0) errors.push("bytes must be a positive integer");
  return { ok: errors.length === 0, errors };
}

/**
 * Import a folder's manifest: verify every entry, refuse the failures, and
 * return the accepted prefabs with the refusals named. No re-encode, no
 * downscale — the bytes ship as they are, or they do not ship.
 */
export function importFolder(manifest) {
  const entries = Array.isArray(manifest?.entries) ? manifest.entries : [];
  const accepted = [];
  const refused = [];
  for (const entry of entries) {
    const verdict = verifyAsset(entry);
    if (verdict.ok) accepted.push(entry);
    else refused.push({ id: String(entry?.id || "(no id)"), errors: verdict.errors });
  }
  return { accepted, refused };
}

/** The event bus a world's rules answer on. Synchronous, in registration order. */
export function createBus() {
  const handlers = new Map();
  return {
    on(event, handler) {
      if (typeof handler !== "function") throw new TypeError("on needs a handler");
      const list = handlers.get(event) || [];
      list.push(handler);
      handlers.set(event, list);
      return () => { handlers.set(event, list.filter((h) => h !== handler)); };
    },
    emit(event, payload = {}) {
      const fired = [];
      for (const handler of handlers.get(event) || []) fired.push(handler({ event, ...payload }));
      return fired;
    },
    /** Every event name with a listener — what a level tool can offer to bind. */
    events() {
      return [...handlers.keys()];
    },
  };
}

const distance = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);

/**
 * A world: one live scene, its rules bound to its bus, and the level tool.
 *
 * - `load(scene)` parses and installs; `reload(doc)` hot-swaps while running
 *   and reports what changed (added/removed props, by id).
 * - `step(actors)` fires triggers whose radius contains an actor, runs the
 *   matching rules, and returns what happened — events, moves, spawns.
 * - `place`/`snapTo`/`rotateBy`/`moveProp` edit the running scene; `save()`
 *   writes it back as a document `reload` can read unchanged.
 */
export function createWorld(sceneInput = null) {
  const bus = createBus();
  let scene = null;
  let unbind = [];

  const bindRules = (rules) => {
    for (const off of unbind) off();
    unbind = [];
    for (const rule of rules || []) {
      unbind.push(bus.on(rule.on, (event) => applyRule(rule, event)));
    }
  };

  const applyRule = (rule, event) => {
    const out = { rule: rule.id, kind: rule.kind, event: event.event };
    if (rule.kind === "move" && event.actor && Array.isArray(rule.to)) {
      const prop = (scene?.props || []).find((p) => p.id === (rule.target || event.actor));
      if (prop) {
        prop.at = [...rule.to];
        out.moved = prop.id;
      }
    }
    if (rule.kind === "spawn" && event.at) {
      out.spawned = { prefab: rule.prefab || rule.target, at: [...event.at] };
    }
    if (rule.kind === "interact") out.interacted = rule.target || event.target || null;
    if (rule.kind === "trigger") out.fired = rule.target || null;
    return out;
  };

  const world = {
    bus,
    get scene() { return scene; },
    load(input) {
      const parsed = parseScene(input);
      if (!parsed.ok) throw new Error(`load: ${parsed.errors.join("; ")}`);
      scene = parsed.scene;
      bindRules(scene.rules);
      return scene;
    },
    /** Hot reload: swap the scene under a running world, report the delta by id. */
    reload(input) {
      const parsed = parseScene(input);
      if (!parsed.ok) return { ok: false, errors: parsed.errors };
      const before = new Set((scene?.props || []).map((p) => p.id));
      const after = new Set(parsed.scene.props.map((p) => p.id));
      const delta = {
        added: [...after].filter((id) => !before.has(id)),
        removed: [...before].filter((id) => !after.has(id)),
      };
      scene = parsed.scene;
      bindRules(scene.rules);
      return { ok: true, delta };
    },
    /** Advance once: actors are `{ id, at }`; triggers fire, rules answer. */
    step(actors = []) {
      if (!scene) return [];
      const happened = [];
      for (const actor of Array.isArray(actors) ? actors : []) {
        if (!actor || !finite3(actor.at)) continue;
        for (const trigger of scene.triggers) {
          if (distance(actor.at, trigger.at) <= trigger.radius) {
            for (const result of bus.emit(trigger.on, { actor: actor.id, at: actor.at, trigger: trigger.id })) {
              happened.push({ trigger: trigger.id, actor: actor.id, ...result });
            }
          }
        }
      }
      return happened;
    },
    /** Fire one event through the bus (a rule bound to it answers). */
    emit(event, payload = {}) {
      return bus.emit(event, payload);
    },
    /* ---- the level tool ---- */
    place(prop) {
      if (!scene) throw new Error("place: no scene loaded");
      const next = { ...scene, props: [...scene.props, prop] };
      const parsed = parseScene(next);
      if (!parsed.ok) throw new Error(`place: ${parsed.errors.join("; ")}`);
      scene = parsed.scene;
      return prop;
    },
    snapTo(id, { step = 0.5 } = {}) {
      const prop = scene?.props.find((p) => p.id === id);
      if (!prop) throw new Error(`snapTo: no prop named ${id}`);
      prop.at = prop.at.map((n) => Math.round(n / step) * step);
      return prop;
    },
    rotateBy(id, radians) {
      const prop = scene?.props.find((p) => p.id === id);
      if (!prop) throw new Error(`rotateBy: no prop named ${id}`);
      prop.rotate = (Number(prop.rotate) || 0) + (Number(radians) || 0);
      return prop;
    },
    moveProp(id, at) {
      const prop = scene?.props.find((p) => p.id === id);
      if (!prop) throw new Error(`moveProp: no prop named ${id}`);
      if (!finite3(at)) throw new Error("moveProp: at must be [x, y, z]");
      prop.at = [...at];
      return prop;
    },
    /** Write the running scene back to its file form. */
    save() {
      if (!scene) throw new Error("save: no scene loaded");
      return saveScene(scene);
    },
  };

  if (sceneInput) world.load(sceneInput);
  return world;
}
