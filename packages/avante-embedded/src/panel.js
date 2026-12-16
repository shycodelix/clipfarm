/* ---------------------------------------------------------------------------
   The engine panel's data model: tool-call cards and a yes/no approval inbox.

   Patterns adapted from flohoeller/affectui (MIT, 2ade127c): a tool call card
   shows the tool, a live timer and a clear status; approvals are a decision
   inbox with yes/no actions instead of a chat paragraph. This file is pure so
   the browser panel, the Telegram bot and the tests share one state machine.
   --------------------------------------------------------------------------- */

export const TOOL_STATUSES = Object.freeze(["waiting", "running", "done", "failed"]);
export const APPROVAL_MODES = Object.freeze(["suggest", "auto-edit", "full-auto"]);
export const EMPTY_INBOX = Object.freeze({ items: Object.freeze([]) });

/** One-line modes from openai/codex (Apache-2.0): suggest asks, full-auto runs. */
export function normalizeApprovalMode(mode) {
  const value = String(mode || "").trim().toLowerCase();
  return APPROVAL_MODES.includes(value) ? value : "suggest";
}

export function cycleApprovalMode(mode) {
  const at = APPROVAL_MODES.indexOf(normalizeApprovalMode(mode));
  return APPROVAL_MODES[(at + 1) % APPROVAL_MODES.length];
}

function nonNegative(value, fallback = 0) {
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number : fallback;
}

export function formatTimer(ms) {
  const total = Math.max(0, Math.round(nonNegative(ms)));
  if (total < 1000) return `${total}ms`;
  const seconds = total / 1000;
  if (seconds < 60) return `${seconds.toFixed(seconds < 10 ? 1 : 0)}s`;
  const minutes = Math.floor(seconds / 60);
  const rest = Math.round(seconds % 60);
  return `${minutes}m ${String(rest).padStart(2, "0")}s`;
}

export function createToolCall({ id, name, args = {}, startedAt = Date.now(), status = "running", mode = "suggest" } = {}) {
  if (!id || !name) throw new Error("a tool call needs an id and a name");
  if (!TOOL_STATUSES.includes(status)) throw new Error(`unknown tool status ${status}`);
  return {
    id: String(id),
    name: String(name),
    args,
    status,
    mode: normalizeApprovalMode(mode),
    startedAt: nonNegative(startedAt, Date.now()),
    endedAt: null,
    result: null,
  };
}

export function startToolCall(call, { now = Date.now() } = {}) {
  if (call.endedAt !== null) throw new Error("a finished tool call cannot restart");
  return { ...call, status: "running", startedAt: nonNegative(call.startedAt, now) };
}

export function finishToolCall(call, { ok = true, result = null, now = Date.now() } = {}) {
  if (call.endedAt !== null) return call;
  const endedAt = Math.max(nonNegative(call.startedAt, now), nonNegative(now, Date.now()));
  return { ...call, status: ok ? "done" : "failed", result, endedAt };
}

export function toolCallView(call, now = Date.now()) {
  const end = call.endedAt === null ? nonNegative(now, Date.now()) : call.endedAt;
  const elapsed = Math.max(0, end - nonNegative(call.startedAt, 0));
  const statusText = { waiting: "waiting", running: "running", done: "done", failed: "failed" }[call.status] || call.status;
  return {
    id: call.id,
    name: call.name,
    status: call.status,
    statusText,
    elapsedMs: elapsed,
    timer: formatTimer(elapsed),
    mode: call.mode,
    argsText: safeJson(call.args),
    resultText: call.result === null || call.result === undefined ? "" : String(call.result).slice(0, 400),
  };
}

function safeJson(value) {
  try {
    const text = JSON.stringify(value);
    return text && text.length > 240 ? `${text.slice(0, 237)}...` : text || "{}";
  } catch {
    return "{}";
  }
}

export function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** The card the panel renders, with a timer and status the bot can read too. */
export function renderToolCallCard(call, now = Date.now()) {
  const view = toolCallView(call, now);
  return [
    `<article class="av-tool-card" data-tool-id="${escapeHtml(view.id)}" data-status="${escapeHtml(view.status)}">`,
    `<header class="av-tool-head"><span class="av-tool-name">${escapeHtml(view.name)}</span>`,
    `<span class="av-tool-status" aria-live="polite">${escapeHtml(view.statusText)}</span>`,
    `<time class="av-tool-timer" datetime="PT${Math.round(view.elapsedMs / 1000)}S">${escapeHtml(view.timer)}</time></header>`,
    `<code class="av-tool-args">${escapeHtml(view.argsText)}</code>`,
    view.resultText ? `<p class="av-tool-result">${escapeHtml(view.resultText)}</p>` : "",
    "</article>",
  ].filter(Boolean).join("");
}

export function toolCallText(call, now = Date.now()) {
  const view = toolCallView(call, now);
  return `${view.name} · ${view.timer} · ${view.statusText}`;
}

export function createApprovalInbox(items = []) {
  if (!Array.isArray(items)) throw new Error("an inbox needs an items array");
  const inbox = { items: [] };
  return items.reduce((current, item) => addApproval(current, item), inbox);
}

export function addApproval(inbox, { id, title, detail = "", action = "", undoable = false, mode = "suggest", now = Date.now() } = {}) {
  if (!id || !title) throw new Error("an approval needs an id and a title");
  if (inbox.items.some((item) => item.id === id)) throw new Error(`approval ${id} already exists`);
  const item = {
    id: String(id),
    title: String(title),
    detail: String(detail || ""),
    action: String(action || ""),
    undoable: Boolean(undoable),
    mode: normalizeApprovalMode(mode),
    status: "pending",
    decision: null,
    createdAt: nonNegative(now, Date.now()),
    decidedAt: null,
    decidedBy: "",
  };
  return { items: [...inbox.items, item] };
}

export function pendingApprovals(inbox) {
  return (inbox?.items || []).filter((item) => item.status === "pending");
}

export function decidedApprovals(inbox) {
  return (inbox?.items || []).filter((item) => item.status !== "pending");
}

/** A decision is final: yes approves, no denies, and neither can be re-decided. */
export function decideApproval(inbox, id, decision, { by = "owner", now = Date.now() } = {}) {
  const value = String(decision || "").trim().toLowerCase();
  if (value !== "yes" && value !== "no") throw new Error("approval decision must be yes or no");
  const at = (inbox?.items || []).findIndex((item) => item.id === id);
  if (at < 0) throw new Error(`no approval ${id}`);
  const current = inbox.items[at];
  if (current.status !== "pending") throw new Error(`approval ${id} is already ${current.status}`);
  const next = {
    ...current,
    status: value === "yes" ? "approved" : "denied",
    decision: value,
    decidedAt: nonNegative(now, Date.now()),
    decidedBy: String(by || "owner"),
  };
  const items = [...inbox.items];
  items[at] = next;
  return { items };
}

/** Plain text for the Ava bot: each pending item asks one yes/no question. */
export function approvalInboxText(inbox) {
  const pending = pendingApprovals(inbox);
  if (!pending.length) return "No approvals are waiting.";
  return pending
    .map((item, index) => {
      const lines = [`Approval ${index + 1}: ${item.title}`];
      if (item.detail) lines.push(item.detail);
      if (item.action) lines.push(`Action: ${item.action}`);
      lines.push("Reply yes or no.");
      return lines.join("\n");
    })
    .join("\n\n");
}

export function renderApprovalInbox(inbox) {
  const pending = pendingApprovals(inbox);
  const decided = decidedApprovals(inbox);
  const itemHtml = (item) => {
    const actions = item.status === "pending"
      ? `<div class="av-approval-actions"><button type="button" data-decision="yes" data-approval-id="${escapeHtml(item.id)}">Yes</button><button type="button" data-decision="no" data-approval-id="${escapeHtml(item.id)}">No</button></div>`
      : `<p class="av-approval-result">${escapeHtml(item.status === "approved" ? "Approved" : "Denied")} · ${escapeHtml(item.decidedBy || "owner")}</p>`;
    return [
      `<li class="av-approval-item" data-approval-id="${escapeHtml(item.id)}" data-status="${escapeHtml(item.status)}">`,
      `<strong class="av-approval-title">${escapeHtml(item.title)}</strong>`,
      item.detail ? `<p class="av-approval-detail">${escapeHtml(item.detail)}</p>` : "",
      actions,
      "</li>",
    ].filter(Boolean).join("");
  };
  return [
    `<section class="av-approval-inbox" aria-label="Approval inbox">`,
    `<h3>Approvals <span class="av-approval-count">${pending.length} waiting</span></h3>`,
    pending.length ? `<ul class="av-approval-list">${pending.map(itemHtml).join("")}</ul>` : `<p class="av-approval-empty">Nothing is waiting for a yes or no.</p>`,
    decided.length ? `<ul class="av-approval-history" aria-label="Decided">${decided.map(itemHtml).join("")}</ul>` : "",
    "</section>",
  ].filter(Boolean).join("");
}

/** Parse a yes/no reply from a chat message. Anything else is null, not a guess. */
export function parseApprovalReply(text) {
  const clean = String(text || "").trim().toLowerCase().replace(/[.!]+$/g, "");
  if (!clean) return null;
  if (/^(yes|y|yeah|yep|approve|approved|ok|okay|go|do it|ship it)$/.test(clean)) return "yes";
  if (/^(no|n|nope|deny|denied|reject|stop|don't|do not|cancel)$/.test(clean)) return "no";
  return null;
}
