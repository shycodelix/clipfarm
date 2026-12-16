/* ---------------------------------------------------------------------------
   The Hermes-style Telegram turn surface.

   Patterns adapted from ada682/hermes-telegram-userbot (MIT) and
   NousResearch/hermes-agent (Nous Research, MIT):
   - one bubble per tool call, carrying a human intent line;
   - the final answer streams by editing one bubble;
   - a single status bubble, edited in place, reads
     `Working — 5 min — iteration 18/60`, tracked in a status-key → message id map;
   - the person's message is pinned for the turn and unpinned even on error;
   - every Telegram call passes through one 20-calls-per-5-seconds limiter;
   - tool bubbles and status edits are silent (disable_notification);
   - the turn cap is configurable (default 60) and the last iteration always
     posts a plain stop summary.

   Pure transport interface so the tests drive it with a fake:
     sendMessage({ chatId, text, silent, replyTo }) -> { message_id }
     editMessageText({ chatId, messageId, text, silent }) -> any
     pinChatMessage({ chatId, messageId }) / unpinChatMessage({ chatId, messageId })
   Every outgoing text is scrubbed through `./ava-secrets.js` first.
   --------------------------------------------------------------------------- */

import { TELEGRAM_LIMIT, chunkReply } from "./ai-cli.js";
import { scrubSecrets } from "./ava-secrets.js";

/** Telegram's 20 messages per second group and 20 edits per minute; the cap we keep is 20 calls / 5 s. */
export const TELEGRAM_CALL_LIMIT = Object.freeze({ calls: 20, windowMs: 5000 });
export const TURN_CAP_DEFAULT = 60;

/** "Working — 5 min — iteration 18/60". Minutes are whole minutes, floored. */
export function formatWorking({ elapsedMs = 0, iteration = 0, cap = TURN_CAP_DEFAULT } = {}) {
  const ms = Math.max(0, Number(elapsedMs) || 0);
  const minutes = Math.floor(ms / 60000);
  const seconds = Math.floor((ms % 60000) / 1000);
  const elapsed = seconds ? `${minutes} min ${seconds} s` : `${minutes} min`;
  return `Working — ${elapsed} — iteration ${iteration}/${cap}`;
}

/** Turn cap from config/env, default 60; a bad value falls back to 60. */
export function turnCapFromConfig(config = {}, env = {}) {
  const raw = config?.turnCap ?? config?.maxIterations ?? env?.AVANTE_TURN_CAP ?? env?.TURN_CAP ?? TURN_CAP_DEFAULT;
  const n = Math.trunc(Number(raw));
  return Number.isFinite(n) && n > 0 ? n : TURN_CAP_DEFAULT;
}

/** A human intent line for a tool call: what it is doing, not the tool name alone. */
export function intentLine(name = "tool", args = {}) {
  const tool = String(name || "tool").toLowerCase();
  const value = (keys) => {
    if (!args || typeof args !== "object") return String(args || "");
    for (const key of keys) if (args[key] !== undefined && args[key] !== null && String(args[key]).trim()) return String(args[key]).trim();
    return "";
  };
  const clip = (text) => String(text).replace(/\s+/g, " ").slice(0, 80);
  if (["read_file", "read", "open_file", "cat"].includes(tool)) return `reading ${clip(value(["path", "file", "url"]) || "a file")}`;
  if (["write_file", "write", "edit_file", "edit", "patch"].includes(tool)) return `editing ${clip(value(["path", "file"]) || "a file")}`;
  if (["run", "shell", "exec", "bash", "terminal"].includes(tool)) return `running ${clip(value(["command", "cmd", "script"]) || "a command")}`;
  if (["browser", "browse", "browser_python"].includes(tool)) return `browsing ${clip(value(["url", "target"]) || "the web")}`;
  if (["search", "grep", "find", "search_files"].includes(tool)) return `searching for ${clip(value(["query", "pattern", "text"]) || "a match")}`;
  if (["list_dir", "list_files", "ls"].includes(tool)) return `listing ${clip(value(["path", "dir"]) || "the folder")}`;
  return `using ${clip(tool)}`;
}

/** The sliding-window limiter. `sleep` is injected so tests never wait. */
export function createTelegramLimiter({
  calls = TELEGRAM_CALL_LIMIT.calls,
  windowMs = TELEGRAM_CALL_LIMIT.windowMs,
  now = () => Date.now(),
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
} = {}) {
  const limit = Math.max(1, Math.trunc(Number(calls) || TELEGRAM_CALL_LIMIT.calls));
  const span = Math.max(1, Number(windowMs) || TELEGRAM_CALL_LIMIT.windowMs);
  const stamps = [];
  return {
    async run(fn) {
      for (;;) {
        const at = now();
        while (stamps.length && at - stamps[0] >= span) stamps.shift();
        if (stamps.length < limit) {
          stamps.push(at);
          break;
        }
        await sleep(Math.max(1, stamps[0] + span - now()));
      }
      return fn();
    },
    get pending() { return stamps.length; },
  };
}

function idOf(reply) {
  if (typeof reply === "number" || typeof reply === "string") return reply;
  if (!reply || typeof reply !== "object") return null;
  return reply.message_id ?? reply.messageId ?? reply.id ?? (reply.result && (reply.result.message_id ?? reply.result.messageId ?? reply.result.id)) ?? null;
}

/**
 * One turn's Telegram UI. `run()` wraps the work: pin, status bubble, tool
 * bubbles, streamed answer, summary and unpin in `finally` — even when the
 * work throws.
 */
export function createTelegramTurn({
  chatId,
  transport,
  now = () => Date.now(),
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  callLimit = TELEGRAM_CALL_LIMIT,
  turnCap = TURN_CAP_DEFAULT,
  secrets = [],
} = {}) {
  if (!transport) throw new Error("telegram turn: a transport is required");
  const cap = Math.max(1, Math.trunc(Number(turnCap) || TURN_CAP_DEFAULT));
  const limiter = createTelegramLimiter({ ...callLimit, now, sleep });
  const ids = new Map();
  const messages = [];
  let pinnedId = null;
  let answerText = "";
  let statusText = "";
  let summaryPosted = false;

  const call = (method, args) => limiter.run(() => transport[method](args));
  const clean = (text) => scrubSecrets(String(text ?? ""), secrets);
  const record = (event) => messages.push({ at: now(), ...event });

  async function send({ key, text, silent = false, replyTo = undefined }) {
    const body = clean(text);
    const sent = await call("sendMessage", { chatId, text: body, silent, ...(replyTo !== undefined ? { replyTo } : {}) });
    const id = idOf(sent);
    if (key && id !== null) ids.set(key, id);
    record({ kind: "send", key, messageId: id, text: body, silent });
    return id;
  }

  async function edit({ key, messageId, text, silent = true }) {
    if (messageId === null || messageId === undefined) return null;
    const body = clean(text);
    await call("editMessageText", { chatId, messageId, text: body, silent });
    record({ kind: "edit", key, messageId, text: body, silent });
    return messageId;
  }

  const statusKey = `status:${chatId}`;
  const answerKey = `answer:${chatId}`;

  async function setStatus(text, { final = false } = {}) {
    statusText = clean(text);
    const existing = ids.get(statusKey);
    if (existing !== undefined && existing !== null) {
      await edit({ key: statusKey, messageId: existing, text: statusText, silent: true });
      if (final) summaryPosted = true;
      return existing;
    }
    const id = await send({ key: statusKey, text: statusText, silent: true });
    if (final) summaryPosted = true;
    return id;
  }

  async function toolBubble({ id, name, args = {}, intent = "", ok = true, summary = "", done = false } = {}) {
    if (!id) throw new Error("telegram tool bubble: a call id is required");
    const key = `tool:${id}`;
    const line = intent || intentLine(name, args);
    const body = done ? `${line}\n${ok ? "" : "failed: "}${String(summary ?? "").trim()}`.trim() : line;
    const existing = ids.get(key);
    if (existing !== undefined && existing !== null) return edit({ key, messageId: existing, text: body, silent: true });
    return send({ key, text: body, silent: true });
  }

  async function answerBubble(text, { final = false } = {}) {
    const body = clean(text);
    answerText = body;
    const existing = ids.get(answerKey);
    if (existing !== undefined && existing !== null) {
      // One bubble streams by editing. Only an over-limit answer adds
      // continuation bubbles, never a second streaming bubble.
      const chunks = chunkReply(body, TELEGRAM_LIMIT);
      await edit({ key: answerKey, messageId: existing, text: chunks[0] || body, silent: !final });
      for (let index = 1; index < chunks.length; index += 1) {
        await send({ key: `answer:${chatId}:${index}`, text: chunks[index], silent: true });
      }
      if (final) record({ kind: "answer-final", messageId: existing });
      return existing;
    }
    const chunks = chunkReply(body, TELEGRAM_LIMIT);
    const id = await send({ key: answerKey, text: chunks[0] || body, silent: !final });
    for (let index = 1; index < chunks.length; index += 1) {
      await send({ key: `answer:${chatId}:${index}`, text: chunks[index], silent: true });
    }
    if (final) record({ kind: "answer-final", messageId: id });
    return id;
  }

  async function postSummary(line) {
    const text = clean(line || "stopped: no summary was given");
    if (summaryPosted && statusText === text) return ids.get(statusKey);
    const id = await setStatus(text, { final: true });
    summaryPosted = true;
    return id;
  }

  const turn = {
    get messages() { return [...messages]; },
    get map() { return Object.fromEntries(ids); },
    get statusMessageId() { return ids.get(statusKey) ?? null; },
    get answerMessageId() { return ids.get(answerKey) ?? null; },
    get answer() { return answerText; },
    get pinned() { return pinnedId; },
    get summary() { return statusText; },
    setStatus,
    toolBubble,
    answerBubble,
    postSummary,

    /**
     * Run one turn. `work` receives the callbacks the loop calls:
     * `{ onIteration, onToolStart, onToolEnd, onAnswer, onStop }`.
     */
    async run({ userMessageId = null, work } = {}) {
      if (typeof work !== "function") throw new Error("telegram turn: work is required");
      const started = now();
      let result = null;
      let failure = null;
      let unpinError = null;
      try {
        if (userMessageId !== null && userMessageId !== undefined) {
          await call("pinChatMessage", { chatId, messageId: userMessageId });
          pinnedId = userMessageId;
          record({ kind: "pin", messageId: userMessageId });
        }
        await setStatus(formatWorking({ elapsedMs: 0, iteration: 0, cap }));
        result = await work({
          onIteration: async (iteration) => setStatus(formatWorking({ elapsedMs: now() - started, iteration, cap })),
          onToolStart: async (tool) => toolBubble({ ...tool, done: false }),
          onToolEnd: async (tool) => toolBubble({ ...tool, done: true }),
          onAnswer: async (text, options = {}) => answerBubble(text, options),
          onStop: async (line) => postSummary(line),
        });
      } catch (error) {
        failure = error;
      } finally {
        if (pinnedId !== null) {
          try {
            await call("unpinChatMessage", { chatId, messageId: pinnedId });
            record({ kind: "unpin", messageId: pinnedId });
          } catch (error) {
            unpinError = String(error?.message || error);
          }
          pinnedId = null;
        }
      }
      const stopLine = failure
        ? `stopped: ${failure?.message || failure}`
        : result?.summary || result?.stop || (result?.answer ? `done: ${String(result.answer).slice(0, 120)}` : "stopped: the turn ended without a summary");
      if (!summaryPosted || statusText !== clean(stopLine)) {
        try { await postSummary(stopLine); } catch (error) { if (!failure) failure = error; }
      }
      const summary = clean(stopLine);
      if (failure) throw Object.assign(new Error(failure.message || String(failure)), { result: { ok: false, error: String(failure.message || failure), summary, unpinError, messages: turn.messages } });
      return { ok: true, result, summary, unpinError, messages: turn.messages, statusMessageId: ids.get(statusKey) ?? null, answerMessageId: ids.get(answerKey) ?? null };
    },
  };
  return turn;
}
