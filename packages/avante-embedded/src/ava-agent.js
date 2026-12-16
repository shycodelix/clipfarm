/* ---------------------------------------------------------------------------
   The real agent loop.

   Lessons from NousResearch/hermes-agent (Nous Research, MIT) and
   ada682/hermes-telegram-userbot (MIT): a turn is a loop of model call, tool
   call and tool result, with an iteration budget, a fallback model when the
   first answers 429 or 5xx, context compression through the engine's one
   compaction path, and a plain stop summary on every exit — including the last
   iteration of a capped loop.

   Pure: `complete` and `tools` are injected, so the tests drive every branch
   without a network. No clock, no file read, no fetch.
   --------------------------------------------------------------------------- */

import { KEEP_TURNS, checkpointText, maybeCompact } from "./compaction.js";

/** The configurable turn cap; 60 unless config or env says otherwise. */
export const DEFAULT_TURN_CAP = 60;
export const TURN_CAP_DEFAULT = DEFAULT_TURN_CAP;
export function resolveTurnCap({ config = {}, env = {} } = {}) {
  const raw = config.turnCap ?? config.maxIterations ?? config.max_iterations ?? env.AVANTE_TURN_CAP ?? env.TURN_CAP ?? DEFAULT_TURN_CAP;
  const value = Math.trunc(Number(raw));
  return Number.isFinite(value) && value > 0 ? value : DEFAULT_TURN_CAP;
}

/** A failed model result worth another model: rate limit or server error. */
export function isFallbackStatus(status) {
  const code = Number(status);
  return code === 429 || (code >= 500 && code <= 599);
}

/** One plain line for the end of a turn, never empty. */
export function stopSummary({ reason = "done", iterations = 0, cap = DEFAULT_TURN_CAP, lastText = "", error = "" } = {}) {
  const tail = String(lastText || "").replace(/\s+/g, " ").trim().slice(0, 160);
  if (reason === "done") return tail ? `finished in ${iterations} iteration${iterations === 1 ? "" : "s"}: ${tail}` : `finished in ${iterations} iteration${iterations === 1 ? "" : "s"}.`;
  if (reason === "cap") {
    return `stopped at the ${cap}-turn cap after ${iterations} iteration${iterations === 1 ? "" : "s"}${tail ? `; last result: ${tail}` : ""}`;
  }
  const why = String(error || "model call failed").replace(/\s+/g, " ").trim().slice(0, 160);
  return `stopped: ${why}${tail ? `; last result: ${tail}` : ""}`;
}

/** The message list a model sees: carried checkpoints, then live turns. */
export function loopMessages(state = {}) {
  const messages = [];
  const folded = checkpointText(state);
  if (folded) messages.push({ role: "system", text: `Earlier work, folded:\n${folded}` });
  for (const turn of state.turns || []) {
    const role = turn.role === "assistant" ? "assistant" : turn.role === "tool" ? "tool" : "user";
    messages.push({ role, text: String(turn.text ?? ""), ...(turn.tool ? { tool: turn.tool } : {}) });
  }
  return messages;
}

/**
 * Run one agent turn.
 *
 * `complete({ model, messages, system, iteration })` answers:
 *   { ok: true, text, toolCalls?: [{ id, name, args }] }
 *   { ok: false, status, error }
 * `tools[name](args, { iteration, id })` returns a string or `{ ok, output }`.
 *
 * `onEvent` receives `iteration`, `fallback`, `tool_start`, `tool_end`,
 * `answer` and `stop`. A model that answers 429/5xx moves to `fallbackModel`
 * once; a fallback that fails ends the turn with a summary, never a retry loop.
 * When the iteration budget runs out the last call still ends with a summary.
 */
export async function runAgentTurn({
  prompt = "",
  complete,
  tools = {},
  model = "default",
  fallbackModel = null,
  system = "",
  maxIterations = DEFAULT_TURN_CAP,
  window = 0,
  keep = KEEP_TURNS,
  maxToolResultChars = 4000,
  onEvent = () => {},
} = {}) {
  if (typeof complete !== "function") throw new Error("agent loop: complete is required");
  const cap = Math.max(1, Math.trunc(Number(maxIterations) || DEFAULT_TURN_CAP));
  let state = {
    system,
    turns: [{ role: "user", text: String(prompt ?? "") }],
    checkpoints: [],
    memory: "",
    ledger: "",
  };
  let usedModel = model;
  let fallback = null;
  let lastText = "";
  let iterations = 0;
  const emit = (event) => {
    try { onEvent(event); } catch { /* a listener is not a reason to lose the turn */ }
  };
  const finish = (reason, { answer = lastText, error = "" } = {}) => {
    const summary = stopSummary({ reason, iterations, cap, lastText: answer || lastText, error });
    const result = {
      ok: reason === "done",
      answer,
      stopReason: reason,
      iterations,
      cap,
      model: usedModel,
      fallback,
      summary,
      checkpoints: state.checkpoints.length,
      compactions: state.compactions || 0,
    };
    emit({ type: "stop", ...result });
    return result;
  };

  for (let iteration = 1; iteration <= cap; iteration += 1) {
    iterations = iteration;
    emit({ type: "iteration", iteration, cap });
    if (Number(window) > 0) {
      const folded = maybeCompact(state, { window: Number(window), keep });
      state = folded.state;
    }
    const messages = loopMessages(state);
    let result = await complete({ model: usedModel, messages, system, iteration });
    if ((!result || result.ok === false) && fallbackModel && fallbackModel !== usedModel && isFallbackStatus(result?.status)) {
      const from = usedModel;
      usedModel = fallbackModel;
      fallback = { from, to: fallbackModel, status: Number(result.status) };
      emit({ type: "fallback", ...fallback });
      result = await complete({ model: usedModel, messages, system, iteration });
    }
    if (!result || result.ok === false) {
      const error = result?.error || (result?.status ? `HTTP ${result.status}` : "model call failed");
      return finish("error", { answer: lastText, error });
    }
    const text = String(result.text ?? "");
    if (text.trim()) lastText = text;
    const calls = Array.isArray(result.toolCalls) ? result.toolCalls.filter((call) => call && (call.name || call.tool)) : [];
    if (!calls.length) {
      state.turns.push({ role: "assistant", text });
      emit({ type: "answer", text });
      return finish("done", { answer: text });
    }
    state.turns.push({ role: "assistant", text: text || `(calling ${calls.map((call) => call.name || call.tool).join(", ")})` });
    for (const [index, call] of calls.entries()) {
      const id = String(call.id || `${iteration}-${index + 1}`);
      const name = String(call.name || call.tool);
      const args = call.args && typeof call.args === "object" ? call.args : {};
      emit({ type: "tool_start", id, name, args });
      let ok = true;
      let output;
      try {
        const tool = tools[name];
        if (typeof tool !== "function") throw new Error(`unknown tool ${name}`);
        output = await tool(args, { iteration, id });
        if (output && typeof output === "object" && output.ok === false) ok = false;
      } catch (error) {
        ok = false;
        output = String(error?.message || error);
      }
      const raw = typeof output === "string"
        ? output
        : output && typeof output === "object"
          ? String(output.output ?? output.text ?? JSON.stringify(output))
          : String(output ?? "");
      const trimmed = raw.slice(0, Math.max(1, maxToolResultChars));
      emit({ type: "tool_end", id, name, ok, output: trimmed });
      state.turns.push({ role: "tool", tool: name, text: `${name}: ${ok ? "" : "error: "}${trimmed}` });
    }
  }
  return finish("cap", { answer: lastText });
}

/** Parse a tool call the model wrote as one JSON object or `<tool name="...">` tag. */
export function parseModelToolCalls(text = "") {
  const source = String(text ?? "");
  const calls = [];
  const tag = /<tool\s+name=["']([a-z0-9_]+)["']\s*>([\s\S]*?)<\/tool>/gi;
  let match;
  while ((match = tag.exec(source))) {
    let args = {};
    try { args = JSON.parse(match[2].trim() || "{}"); } catch { args = {}; }
    calls.push({ id: `call-${calls.length + 1}`, name: match[1], args });
  }
  if (calls.length) return { text: source.replace(tag, "").trim(), toolCalls: calls };
  const trimmed = source.trim();
  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed.tool === "string") {
        return { text: "", toolCalls: [{ id: "call-1", name: parsed.tool, args: parsed.args && typeof parsed.args === "object" ? parsed.args : {} }] };
      }
    } catch { /* not a tool call */ }
  }
  return { text: source, toolCalls: [] };
}
