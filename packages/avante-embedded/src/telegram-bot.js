/* ---------------------------------------------------------------------------
   Telegram Bot API transport and turn wiring for @avanteenginebot.

   Patterns adapted from NousResearch/hermes-agent (Nous Research, MIT) and
   ada682/hermes-telegram-userbot (MIT): a turn owns one status bubble, one
   bubble per tool call, pin/unpin, a silent non-final stream and a hard turn
   cap. No upstream code is copied. The transport takes an injected `fetch`,
   so tests never touch the network and the bot token never appears in an
   error line.
   --------------------------------------------------------------------------- */

import { resolveTurnCap, runAgentTurn } from "./ava-agent.js";
import { scrubSecrets } from "./ava-secrets.js";
import { createTelegramTurn, intentLine, turnCapFromConfig } from "./telegram-turn.js";

export const BOT_HANDLE = "@avanteenginebot";
export const TELEGRAM_API_BASE = "https://api.telegram.org";
export const CONFIRM_PREFIX = "fa";

/** Build a Bot API transport over injected fetch. Never includes the token in errors. */
export function createTelegramBotTransport({
  token = "",
  fetchImpl = globalThis.fetch,
  base = TELEGRAM_API_BASE,
  timeoutMs = 30000,
} = {}) {
  const key = String(token || "").trim();
  if (!key) throw new Error("telegram transport: a bot token is required");
  if (typeof fetchImpl !== "function") throw new Error("telegram transport: fetch is required");
  const root = String(base || TELEGRAM_API_BASE).replace(/\/+$/, "");
  const call = async (method, payload) => {
    const url = `${root}/bot${key}/${method}`;
    const controller = typeof AbortController === "function" ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), Math.max(1, Number(timeoutMs) || 30000)) : null;
    let response;
    try {
      response = await fetchImpl(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload || {}),
        ...(controller ? { signal: controller.signal } : {}),
      });
    } catch (error) {
      throw new Error(`telegram ${method} request failed: ${error?.name === "AbortError" ? "timeout" : "network error"}`);
    } finally {
      if (timer) clearTimeout(timer);
    }
    let body = null;
    try { body = await response.json(); } catch { body = null; }
    if (!response.ok || body?.ok === false) {
      throw new Error(`telegram ${method} failed: ${body?.description || `HTTP ${response.status}`}`);
    }
    return body?.result ?? body;
  };
  return {
    sendMessage({ chatId, text, silent = false, replyTo = undefined, keyboard = undefined } = {}) {
      const payload = { chat_id: chatId, text: String(text ?? ""), disable_notification: silent === true };
      if (replyTo !== undefined && replyTo !== null) payload.reply_to_message_id = replyTo;
      if (keyboard !== undefined) payload.reply_markup = keyboard;
      return call("sendMessage", payload);
    },
    editMessageText({ chatId, messageId, text, silent = false, keyboard = undefined } = {}) {
      const payload = { chat_id: chatId, message_id: messageId, text: String(text ?? ""), disable_notification: silent === true };
      if (keyboard !== undefined) payload.reply_markup = keyboard;
      return call("editMessageText", payload);
    },
    pinChatMessage({ chatId, messageId, silent = true } = {}) {
      return call("pinChatMessage", { chat_id: chatId, message_id: messageId, disable_notification: silent === true });
    },
    unpinChatMessage({ chatId, messageId } = {}) {
      return call("unpinChatMessage", { chat_id: chatId, message_id: messageId });
    },
    answerCallbackQuery({ callbackQueryId, text = "", showAlert = false } = {}) {
      return call("answerCallbackQuery", { callback_query_id: callbackQueryId, text: String(text ?? ""), show_alert: showAlert === true });
    },
    getUpdates({ offset = 0, timeout = 0 } = {}) {
      return call("getUpdates", { offset, timeout });
    },
  };
}

/** One short confirm tap with the exact command in the confirm line. */
export function confirmKeyboard(confirmId) {
  const id = String(confirmId || "");
  if (!id) throw new Error("confirm keyboard: a confirm id is required");
  return {
    inline_keyboard: [[
      { text: "Confirm", callback_data: `${CONFIRM_PREFIX}:confirm:${id}` },
      { text: "Cancel", callback_data: `${CONFIRM_PREFIX}:cancel:${id}` },
    ]],
  };
}

export function parseConfirmCallback(data) {
  const match = String(data || "").match(/^fa:(confirm|cancel):([^\s]+)$/);
  if (!match) return null;
  return { action: match[1], id: match[2] };
}

export function parseTelegramMessage(message = {}) {
  const chatId = message?.chat?.id ?? message?.chatId ?? null;
  const messageId = message?.message_id ?? message?.messageId ?? null;
  const text = String(message?.text ?? message?.caption ?? "").trim();
  const fromBot = message?.from?.is_bot === true;
  return { chatId, messageId, text, fromBot, fromId: message?.from?.id ?? null };
}

function toolSummary(output) {
  const text = String(output ?? "").replace(/\s+/g, " ").trim();
  if (!text) return "";
  if (/^[{[].*[}\]]$/.test(text)) return "done";
  return text.slice(0, 120);
}

/**
 * Run one incoming Telegram message through the real loop and the Hermes-style
 * turn surface. `complete`, `tools` and `transport` are injected.
 */
export async function handleTelegramMessage({
  message,
  transport,
  complete,
  tools = {},
  model = "default",
  fallbackModel = null,
  system = "",
  config = {},
  env = process.env,
  secrets = [],
  turnCap = null,
  onEvent = () => {},
  now = () => Date.now(),
  sleep = undefined,
} = {}) {
  const parsed = parseTelegramMessage(message);
  if (parsed.fromBot || parsed.chatId === null || !parsed.text) {
    return { ok: false, ignored: true, reply: "", summary: "" };
  }
  const cap = turnCap ? Math.max(1, Math.trunc(Number(turnCap) || 60)) : resolveTurnCap({ config, env });
  const turn = createTelegramTurn({
    chatId: parsed.chatId,
    transport,
    turnCap: cap,
    secrets,
    now,
    ...(sleep ? { sleep } : {}),
  });
  const pending = [];
  const push = (fn) => { pending.push(Promise.resolve().then(fn).catch(() => {})); };
  try {
    const result = await turn.run({
      userMessageId: parsed.messageId,
      work: async (ui) => {
        const run = await runAgentTurn({
          prompt: parsed.text,
          complete,
          tools,
          model,
          fallbackModel,
          system,
          maxIterations: cap,
          onEvent: (event) => {
            onEvent(event);
            if (event.type === "iteration") push(() => ui.onIteration(event.iteration));
            else if (event.type === "tool_start") {
              const intent = intentLine(event.name, event.args);
              push(() => ui.onToolStart({ id: event.id, name: event.name, args: event.args, intent }));
            } else if (event.type === "tool_end") {
              const intent = intentLine(event.name, event.args);
              push(() => ui.onToolEnd({ id: event.id, name: event.name, args: event.args, intent, ok: event.ok !== false, summary: toolSummary(event.output) }));
            } else if (event.type === "answer") {
              // Send the answer once, then edit that same bubble as final.
              push(async () => {
                await ui.onAnswer(event.text, { final: false });
                await ui.onAnswer(event.text, { final: true });
              });
            }
          },
        });
        await Promise.all(pending);
        return run;
      },
    });
    const safeRun = result.result && typeof result.result === "object"
      ? {
        ...result.result,
        answer: scrubSecrets(result.result.answer || "", secrets),
        summary: scrubSecrets(result.result.summary || "", secrets),
      }
      : result.result;
    const safeMessages = (Array.isArray(result.messages) ? result.messages : []).map((entry) => ({
      ...entry,
      ...(entry.text ? { text: scrubSecrets(entry.text, secrets) } : {}),
    }));
    return {
      ok: Boolean(result.result?.ok),
      result: safeRun,
      summary: scrubSecrets(result.summary || "", secrets),
      messages: safeMessages,
      statusMessageId: result.statusMessageId,
      answerMessageId: result.answerMessageId,
    };
  } catch (error) {
    const summary = scrubSecrets(String(error?.message || error), secrets);
    return { ok: false, error: summary, summary, messages: turn.messages, statusMessageId: turn.statusMessageId, answerMessageId: turn.answerMessageId };
  }
}

/** Apply a confirm/cancel tap from an inline keyboard to a Full Access gate. */
export function handleConfirmCallback({ callbackQuery, gate } = {}) {
  const parsed = parseConfirmCallback(callbackQuery?.data);
  if (!parsed || !gate) return { ok: false, ignored: true, reply: "" };
  if (parsed.action === "cancel") return { ok: true, cancelled: parsed.id, reply: "Cancelled; the command did not run." };
  if (typeof gate.approve !== "function") return { ok: false, reply: "No Full Access gate is active." };
  const approved = gate.approve(parsed.id, { tap: true });
  return approved.ok
    ? { ok: true, confirmed: parsed.id, command: approved.command, kind: approved.kind, reply: `Confirmed ${approved.id}: ${approved.command}` }
    : { ok: false, reply: approved.line || "That confirm is no longer valid." };
}

export { intentLine, turnCapFromConfig };
