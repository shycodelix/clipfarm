/* ---------------------------------------------------------------------------
   app — the desktop/mobile host half of the runtime.

   A Tauri window, a PWA tab and a headless test all speak the same three
   things: a command that may fail, an event that may be missed, and a task that
   may need cancelling. This module is that contract, with no Tauri import: the
   platform's invoke is passed in, so the desktop shell binds `__TAURI__` and a
   browser binds its own fetch, and neither path pulls the other's dependency.

   The host is a *router over the one bus the SDK already has*
   (`async-io`'s `createCommandBus`), not a second bus beside it. Commands live
   on `command:<name>` and events on `event:<name>`: two namespaces on one
   subscription table, so an event called `open` can never be delivered to the
   command called `open`, and closing the bus closes both.

   Nothing here reads `window` at import time, and nothing starts a timer, so
   the module is safe to import from a server render as well as from a window.
   --------------------------------------------------------------------------- */

import { createCommandBus } from "./async-io.js";

const COMMAND = "command:";
const EVENT = "event:";

/**
 * Which host is running. `tauri` needs the injected bridge, not a user agent: a
 * browser with a Tauri-shaped UA is still a browser, while the bridge only
 * exists inside the shell.
 */
export function detectPlatform(scope = globalThis) {
  const bridge = scope && (scope.__TAURI__ || scope.__TAURI_INTERNALS__);
  if (bridge) return "tauri";
  if (scope && typeof scope.document !== "undefined") return "web";
  if (scope && typeof scope.process !== "undefined" && scope.process.versions?.node) return "node";
  return "unknown";
}

/** A cancellation a host and a caller can share, without an AbortController. */
export function createCancellation() {
  const listeners = new Set();
  let cancelled = false;
  return {
    get cancelled() {
      return cancelled;
    },
    cancel(reason) {
      if (cancelled) return false;
      cancelled = true;
      for (const listener of listeners) listener(reason);
      listeners.clear();
      return true;
    },
    onCancel(listener) {
      if (typeof listener !== "function") throw new TypeError("onCancel needs a listener");
      if (cancelled) {
        listener(undefined);
        return () => {};
      }
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

const abortError = (name) => {
  const error = new Error(`command ${name} was cancelled`);
  error.name = "AbortError";
  return error;
};

/**
 * The host's command bus. Commands are registered, not string-matched at the
 * call site, so an unknown command fails with its name instead of silently
 * resolving to nothing — the failure mode that makes a dead button look alive.
 */
export function createHost(options = {}) {
  const bus = createCommandBus();
  const invoke = typeof options.invoke === "function" ? options.invoke : null;
  const onError = typeof options.onError === "function" ? options.onError : null;
  // The bus fans a topic out to every handler; a command has exactly one, so
  // registering again replaces. This maps a name to the bus's own unsubscribe
  // function — it holds no handlers, so there is still one subscription table.
  const registrations = new Map();

  const emit = (event, payload) => bus.send(`${EVENT}${event}`, payload);
  const hasCommand = (name) => registrations.has(name);

  return {
    get size() {
      return registrations.size;
    },
    /** Register a command handler, replacing any on that name. */
    command(name, handler) {
      if (!name || typeof handler !== "function") throw new TypeError("a command needs a name and a handler");
      registrations.get(name)?.();
      // The bus hands handlers a payload and swallows their return value, so a
      // command travels as an envelope: the wrapper records what the handler
      // produced (or threw) and `dispatch` reads it off the same object.
      const off = bus.on(`${COMMAND}${name}`, (envelope) => {
        envelope.handled += 1;
        try {
          envelope.pending = handler(envelope.payload, {
            cancellation: envelope.cancellation,
            invoke,
            emit,
          });
        } catch (error) {
          envelope.error = error;
        }
      });
      registrations.set(name, off);
      return () => {
        if (registrations.get(name) !== off) return;
        registrations.delete(name);
        off();
      };
    },
    on(event, handler) {
      if (typeof handler !== "function") throw new TypeError("on needs a handler");
      return bus.on(`${EVENT}${event}`, (payload) => {
        try {
          handler(payload);
        } catch (error) {
          if (onError) onError(error, event);
          else throw error;
        }
      });
    },
    emit,
    /**
     * Run a command. A cancel settles the promise with an `AbortError` and the
     * handler sees the same token, so a native side can stop mid-flight.
     */
    async dispatch(name, payload, control = {}) {
      if (!hasCommand(name)) {
        const error = new Error(`unknown command ${name}`);
        error.name = "UnknownCommandError";
        error.command = name;
        throw error;
      }
      const cancellation = control.cancellation || createCancellation();
      if (cancellation.cancelled) throw abortError(name);

      const envelope = { payload, cancellation, handled: 0, pending: undefined, error: undefined };
      bus.send(`${COMMAND}${name}`, envelope);
      if (envelope.error) throw envelope.error;

      const result = await envelope.pending;
      if (cancellation.cancelled) throw abortError(name);
      return result;
    },
    /** Close the bus: no command or event is delivered after this. */
    close() {
      registrations.clear();
      bus.close();
    },
  };
}
