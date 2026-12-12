/* ---------------------------------------------------------------------------
   The plugin host (master brief section 23).

   Seven runtime plugins, one folder. A plugin is data with hooks: it has an
   id, a summary, a licence and a `create()` that returns the hooks it adds.
   The host composes them: every enabled plugin's hook for a stage runs, and a
   plugin that is switched off does not run at all.

   "Off" is the point. A plugin that can only be loaded is not a plugin; it is
   a dependency. `disable(id)` is a test, a `/plugins` command and a settings
   switch, and all three use this one function.
   --------------------------------------------------------------------------- */

import { reasoningEffortRouter } from "./reasoning-effort-router.js";
import { rea } from "./rea.js";
import { contextCompressor } from "./context-compressor.js";
import { systemPromptRewriter } from "./system-prompt-rewriter.js";
import { toolCallLeakGuard } from "./tool-call-leak-guard.js";
import { degenerationGuard } from "./degeneration-guard.js";
import { dshAwake } from "./dsh-awake.js";

/** The seven, in the order the brief lists them. */
export const PLUGINS = [
  reasoningEffortRouter,
  rea,
  contextCompressor,
  systemPromptRewriter,
  toolCallLeakGuard,
  degenerationGuard,
  dshAwake,
];

/** The stages a surface may ask for. A plugin that does not implement one is skipped. */
export const HOOKS = ["effort", "trace", "compress", "prompt", "guard", "check", "awake"];

/**
 * A host over a set of plugins.
 * @param {{plugins?: object[], disabled?: string[], context?: object}} [options]
 */
export function createPluginHost({ plugins = PLUGINS, disabled = [], context = {} } = {}) {
  const off = new Set(disabled);
  const instances = new Map();
  const order = [];

  for (const descriptor of plugins) {
    if (!descriptor || typeof descriptor.id !== "string" || !descriptor.id) {
      throw new Error("a plugin needs an id");
    }
    if (instances.has(descriptor.id)) throw new Error(`plugin ${descriptor.id} is listed twice`);
    if (typeof descriptor.create !== "function") throw new Error(`plugin ${descriptor.id} has no create()`);
    if (!/^(MIT|Apache-2\.0|BSD|ISC|CC0-1\.0|Unlicense)$/.test(descriptor.licence || "")) {
      throw new Error(`plugin ${descriptor.id} has licence "${descriptor.licence}"; only a free licence composes`);
    }
    instances.set(descriptor.id, { descriptor, hooks: descriptor.create(context) });
    order.push(descriptor.id);
  }

  const run = (stage, payload) => {
    const results = [];
    for (const id of order) {
      if (off.has(id)) continue;
      const hooks = instances.get(id).hooks;
      if (typeof hooks?.[stage] !== "function") continue;
      const value = hooks[stage](payload);
      if (value !== undefined) results.push({ plugin: id, value });
    }
    return results;
  };

  return {
    /** Every plugin, with its state. `/plugins` prints this. */
    list() {
      return order.map((id) => {
        const { descriptor } = instances.get(id);
        return {
          id,
          summary: descriptor.summary,
          licence: descriptor.licence,
          enabled: !off.has(id),
          hooks: Object.keys(instances.get(id).hooks || {}),
        };
      });
    },
    enabled(id) {
      return instances.has(id) && !off.has(id);
    },
    /** Switch one off. Unknown ids are an error, not a no-op. */
    disable(id) {
      if (!instances.has(id)) throw new Error(`no plugin named ${id}`);
      off.add(id);
      return true;
    },
    enable(id) {
      if (!instances.has(id)) throw new Error(`no plugin named ${id}`);
      off.delete(id);
      return true;
    },
    /** Toggle one and answer its new state. */
    toggle(id) {
      return this.enabled(id) ? (this.disable(id), false) : (this.enable(id), true);
    },
    run,
    /** The first non-empty answer for a stage, for stages that want one value. */
    first(stage, payload) {
      const results = run(stage, payload);
      return results.length ? results[0].value : null;
    },
  };
}

/** The `/plugins` reply: one line per plugin, with on or off and its hooks. */
export function pluginsReply(host) {
  return host
    .list()
    .map((plugin) => `${plugin.enabled ? "on " : "off"} ${plugin.id} — ${plugin.hooks.join(", ") || "idle"} — ${plugin.summary}`)
    .join("\n");
}
