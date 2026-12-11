/* ---------------------------------------------------------------------------
   model — the scene tree and its typed events, from JavaScript.

   The browser twin of `crates/avante-engine/src/model.rs`: six roots, named
   children, `/`-separated paths that resolve back, and an `added` event whose
   listeners run in the order they were connected.

   Node ids are array indices, exactly as in Rust, so a path, a children list
   and an event payload mean the same thing on both sides. The tree is not
   thread safe on purpose: it belongs to one frame loop.
   --------------------------------------------------------------------------- */

import { ROOTS } from "./core.js";

/** The same six roots `core.ROOTS` names, as the model's own entry point.
    Imported rather than re-declared: one list, two readers. */
export const MODEL_ROOTS = ROOTS;

/**
 * A typed event. `connect` returns an unsubscribe function; a listener that was
 * unsubscribed never runs again, and `fire` returns how many did.
 */
export function createSignal() {
  const slots = [];
  let live = 0;
  return {
    connect(listener) {
      if (typeof listener !== "function") throw new TypeError("connect needs a function");
      let alive = true;
      const slot = { run: listener, get alive() { return alive; } };
      slots.push(slot);
      live += 1;
      return () => {
        if (!alive) return false;
        alive = false;
        live -= 1;
        return true;
      };
    },
    fire(value) {
      let ran = 0;
      // A snapshot of the slots, not the live array: a listener that connects
      // during a fire joins the next one rather than the one it is inside.
      for (const slot of slots.slice()) {
        if (!slot.alive) continue;
        slot.run(value);
        ran += 1;
      }
      return ran;
    },
    get size() {
      return live;
    },
  };
}

/**
 * The scene tree. A node is never removed, so an id stays valid for the life of
 * the model; a district that streams out marks its props, it does not forget
 * the street.
 */
export function createDataModel() {
  const nodes = ROOTS.map((name) => ({ name, parent: null }));
  const added = createSignal();

  const path = (id) => {
    const names = [];
    let cursor = id;
    let guard = 0;
    while (cursor !== null && cursor !== undefined) {
      const node = nodes[cursor];
      if (!node) return null;
      names.push(node.name);
      cursor = node.parent;
      guard += 1;
      if (guard > nodes.length) return null;
    }
    return names.reverse().join("/");
  };

  return {
    /** The id of a root. */
    root(name) {
      const id = nodes.findIndex((node) => node.parent === null && node.name === name);
      return id < 0 ? null : id;
    },
    /** Hang a child under `parent`; `null` for a parent that is not a node. */
    child(parent, name) {
      if (!Number.isInteger(parent) || !nodes[parent] || typeof name !== "string" || name === "") return null;
      const id = nodes.length;
      nodes.push({ name, parent });
      added.fire({ id, path: path(id) });
      return id;
    },
    path,
    /** Resolve a path; the first child with the name wins, as in Rust. */
    find(pathString) {
      if (typeof pathString !== "string" || pathString === "") return null;
      const parts = pathString.split("/");
      let current = nodes.findIndex((node) => node.parent === null && node.name === parts[0]);
      if (current < 0) return null;
      for (const part of parts.slice(1)) {
        if (part === "") return null;
        const next = nodes.findIndex((node) => node.parent === current && node.name === part);
        if (next < 0) return null;
        current = next;
      }
      return current;
    },
    /** Children of a node, in creation order. */
    children(parent) {
      const out = [];
      nodes.forEach((node, index) => {
        if (node.parent === parent) out.push(index);
      });
      return out;
    },
    get(id) {
      return nodes[id] ?? null;
    },
    /** Connect to the `added` event; returns the unsubscribe function. */
    onAdded(listener) {
      return added.connect(listener);
    },
    get size() {
      return nodes.length;
    },
  };
}
