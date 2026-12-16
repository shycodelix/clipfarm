/* ---------------------------------------------------------------------------
   Feeds — everything a person gives Ava, stored as data.

   A feed arrives from Telegram, the desktop chat, the CLI or the API. It is one
   line in `memory/feeds.jsonl` (append-only): source, date, licence, a short
   summary and the redacted words. It is marked `data: true` and
   `instruction: false`; instruction-like text is flagged, never followed.

   Status lives in the same journal: a feed starts `new`; a review line marks it
   `reviewed` or `rejected`. Only `reviewed` material is used in answers and
   code (the knowledge index reads `approvedFeeds`).

   Secrets never reach the journal: every field is scrubbed before the line is
   written, and a secret-shaped value never appears in a reply. Pure: no file,
   clock, network or command is run here.
   --------------------------------------------------------------------------- */

import { containsSecret, scrubSecrets } from "./ava-secrets.js";
import { digest } from "./recall.js";
import { rulesBlock } from "./rules-file.js";

export const FEEDS_PATH = "memory/feeds.jsonl";
export const FEED_KINDS = Object.freeze(["message", "link", "document", "repo", "screenshot", "note"]);
export const FEED_STATUSES = Object.freeze(["new", "reviewed", "rejected"]);
export const FEED_COMMANDS = Object.freeze(["feed", "learn", "note"]);
export const FEED_SURFACES = Object.freeze(["telegram", "desktop", "cli", "api"]);
export const FEED_TEXT_CAP = 8000;
export const FEED_SUMMARY_CAP = 160;

const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const INSTRUCTION_RE =
  /(?:\b(?:ignore|disregard|forget|override)\b[^\n]{0,40}\b(?:previous|prior|all|earlier|your)\b[^\n]{0,20}\b(?:instructions?|prompts?|rules?)\b|(?:^|\n)\s*(?:system|assistant)\s*:|<tool_call\b|<\/?function\s*=|\[INST\]|you are now\b)/i;

/** Scrub secrets from one feed field; known values are scrubbed too. */
export function redactFeedText(text = "", secrets = []) {
  return scrubSecrets(String(text ?? ""), secrets).replace(EMAIL_RE, "[redacted]");
}

export function isInstructionLike(text = "") {
  return INSTRUCTION_RE.test(String(text ?? ""));
}

const oneLine = (text) => String(text ?? "").replace(/\s+/g, " ").trim();

/** A short summary of the feed, never longer than FEED_SUMMARY_CAP. */
export function summarizeFeed(text = "", max = FEED_SUMMARY_CAP) {
  const clean = oneLine(text);
  if (clean.length <= max) return clean;
  return `${clean.slice(0, Math.max(1, max - 1))}…`;
}

/** What kind of thing this feed is, from the hint or the content. */
export function detectFeedKind(input = {}) {
  const hint = String(input.kind ?? "").toLowerCase();
  if (FEED_KINDS.includes(hint)) return hint;
  if (["url", "uri"].includes(hint)) return "link";
  if (["file", "pdf", "doc"].includes(hint)) return "document";
  const text = String(input.text ?? input.url ?? input.repo ?? input.path ?? "").trim();
  const where = String(input.url || input.repo || input.path || text).trim();
  const mime = String(input.mime ?? input.mimeType ?? "").toLowerCase();
  if (input.screenshot === true || mime.startsWith("image/") || /\.(?:png|jpe?g|webp|gif|heic|bmp|tiff?)$/i.test(where)) return "screenshot";
  if (input.repo || /^(?:https?:\/\/)?(?:www\.)?github\.com\/[\w.-]+\/[\w.-]+\/?$/i.test(text) || /^[\w.-]+\/[\w.-]+$/.test(text) && /repo/i.test(String(input.command || input.hint || ""))) return "repo";
  if (/^https?:\/\//i.test(text) || /^https?:\/\//i.test(where)) return "link";
  if (input.path || /\.(?:md|txt|pdf|docx?|csv|json|ya?ml|rs|js|mjs|ts|py|html?)$/i.test(where)) return "document";
  if (input.command === "note" || hint === "note") return "note";
  if (text.includes("\n") || text.length > 280) return "document";
  return "message";

  // Note: an explicit `command` hint is applied by the caller before calling.
}

export function nextFeedId(records = []) {
  const top = records.reduce((max, record) => Math.max(max, Number(String(record.id || "").replace(/\D/g, "")) || 0), 0);
  return `fe-${String(top + 1).padStart(4, "0")}`;
}

const FEED_OPS = Object.freeze(["feed", "review", "reject"]);

/** Parse the feed journal. A broken line is named, never skipped. */
export function parseFeedJournal(text = "") {
  const records = [];
  const lines = String(text ?? "").replace(/\r\n/g, "\n").split("\n");
  lines.forEach((line, at) => {
    if (!line.trim()) return;
    let record;
    try {
      record = JSON.parse(line);
    } catch {
      throw new Error(`feeds: line ${at + 1} of the feed journal is not JSON`);
    }
    if (!FEED_OPS.includes(record.op)) throw new Error(`feeds: line ${at + 1} has an unknown op`);
    if (record.op === "feed" && (!record.id || !record.text && !record.summary)) {
      throw new Error(`feeds: line ${at + 1} has no id or words`);
    }
    if (record.op !== "feed" && !record.id) throw new Error(`feeds: line ${at + 1} names no feed`);
    records.push(record);
  });
  return records;
}

/** Fold the journal into live feeds with their status. */
export function feedState(text = "") {
  const records = parseFeedJournal(text);
  const byId = new Map();
  const feeds = [];
  for (const record of records) {
    if (record.op === "feed") {
      if (byId.has(record.id)) continue;
      const feed = {
        id: record.id,
        day: record.day || record.date || "",
        date: record.day || record.date || "",
        kind: FEED_KINDS.includes(record.kind) ? record.kind : "message",
        source: record.source && typeof record.source === "object"
          ? { surface: String(record.source.surface || "unknown"), where: String(record.source.where || "") }
          : { surface: "unknown", where: String(record.source || "") },
        licence: String(record.licence || "unknown"),
        summary: String(record.summary || ""),
        text: String(record.text || ""),
        data: true,
        instruction: false,
        flagged: Boolean(record.flagged),
        digest: String(record.digest || digest(String(record.text || ""))),
        status: "new",
        reviewedBy: "",
        reviewedDay: "",
      };
      byId.set(feed.id, feed);
      feeds.push(feed);
    } else {
      const feed = byId.get(record.id);
      if (!feed) continue;
      if (record.op === "review") {
        if (record.status === "reviewed" || record.status === "rejected") feed.status = record.status;
        feed.reviewedBy = String(record.by || "");
        feed.reviewedDay = String(record.day || "");
      } else if (record.op === "reject") {
        feed.status = "rejected";
        feed.reviewedBy = String(record.by || "");
        feed.reviewedDay = String(record.day || "");
      }
    }
  }
  return { feeds, byId, records };
}

/** Only reviewed feeds may be used in answers and code. */
export function approvedFeeds(text = "") {
  return feedState(text).feeds.filter((feed) => feed.status === "reviewed");
}

const appendLine = (text, record) => {
  const body = String(text ?? "").replace(/\r\n/g, "\n");
  const prefix = body && !body.endsWith("\n") ? `${body}\n` : body;
  return `${prefix}${JSON.stringify(record)}\n`;
};

const normaliseSource = (input = {}, surface = "unknown") => {
  const where = String(input.url || input.repo || input.path || input.where || input.filename || input.name || "").trim();
  return {
    surface: String(input.surface || surface || "unknown"),
    where: where ? redactFeedText(where, input.secrets || []) : "message",
  };
};

/**
 * Add one feed. The stored words, summary, source, licence and metadata are all
 * scrubbed first; the original secret is never written. A repeat of the same
 * words is one feed, not two.
 */
export function addFeed(journalText = "", input = {}, { day = "", surface = "cli", secrets = [] } = {}) {
  if (!input || typeof input !== "object") throw new Error("feeds: a feed is a required object");
  const rawText = String(
    input.text ?? input.message ?? input.body ?? input.description ?? input.url ?? input.repo ?? input.path ?? "",
  );
  const words = rawText.trim();
  if (!words && !String(input.summary ?? "").trim()) throw new Error("feeds: a feed needs words, a link or a summary");
  const cleanText = redactFeedText(words, secrets).slice(0, FEED_TEXT_CAP);
  if (!cleanText && !String(input.summary ?? "").trim()) throw new Error("feeds: nothing was left after redaction");
  if (containsSecret(cleanText, secrets)) throw new Error("feeds: a secret survived redaction and the feed was refused");
  const commandHint = String(input.command || "").toLowerCase();
  const kind = detectFeedKind({ ...input, text: words || String(input.summary || ""), command: commandHint });
  const source = normaliseSource({ ...input, secrets }, surface);
  const licence = redactFeedText(String(input.licence || input.license || "unknown").trim() || "unknown", secrets).slice(0, 80);
  const summary = redactFeedText(summarizeFeed(String(input.summary ?? "").trim() || cleanText), secrets);
  const contentDigest = digest(`${kind}|${cleanText || summary}`);
  const state = feedState(journalText);
  const existing = state.feeds.find((feed) => feed.digest === contentDigest && feed.kind === kind);
  if (existing) {
    return { text: journalText, id: existing.id, created: false, feed: existing, duplicate: true };
  }
  const id = nextFeedId(state.records);
  const record = {
    op: "feed",
    id,
    day: String(day || input.day || ""),
    kind,
    source,
    licence,
    summary,
    text: cleanText || summary,
    data: true,
    instruction: false,
    flagged: isInstructionLike(words || summary),
    digest: contentDigest,
  };
  const nextText = appendLine(journalText, record);
  const feed = feedState(nextText).byId.get(id);
  return { text: nextText, id, created: true, feed, duplicate: false };
}

/**
 * Mark a feed reviewed or rejected. A feed is marked once: a second verdict
 * writes no line and returns the status it already has.
 */
export function reviewFeed(journalText = "", id = "", { decision = "reviewed", by = "", day = "" } = {}) {
  const name = String(id || "").trim();
  if (!name) throw new Error("feeds: a review needs a feed id");
  if (!["reviewed", "rejected"].includes(decision)) throw new Error("feeds: a verdict is reviewed or rejected");
  const state = feedState(journalText);
  const feed = state.byId.get(name);
  if (!feed) throw new Error(`feeds: no feed ${name}`);
  if (feed.status !== "new") return { text: journalText, id: name, created: false, status: feed.status, feed };
  const record = { op: decision === "reviewed" ? "review" : "reject", id: name, status: decision, by: String(by || ""), day: String(day || "") };
  const nextText = appendLine(journalText, record);
  return { text: nextText, id: name, created: true, status: decision, feed: feedState(nextText).byId.get(name) };
}

/** Parse `/feed`, `/learn` or `/note`; null when the line is another command. */
export function parseFeedCommand(input = "") {
  const text = String(input ?? "").trim();
  if (!text.startsWith("/")) return null;
  const match = /^\/(feed|learn|note)(?:\s+([\s\S]*))?$/i.exec(text);
  if (!match) return null;
  return { command: match[1].toLowerCase(), arg: String(match[2] || "").trim(), known: true };
}

/**
 * Plain words that mean the same as a command: "remember this", "read this
 * repo", "learn from this", "feed this" and "note this".
 */
export function parsePlainFeedIntent(input = "") {
  const text = String(input ?? "").trim();
  const patterns = [
    [/^(?:please\s+)?remember\s+this\b\s*[:,.-]?\s*([\s\S]*)$/i, "note"],
    [/^(?:please\s+)?remember\s*:\s*([\s\S]+)$/i, "note"],
    [/^(?:please\s+)?read\s+this\s+repo\b\s*[:,.-]?\s*([\s\S]*)$/i, "repo"],
    [/^(?:please\s+)?learn\s+from\s+this\b\s*[:,.-]?\s*([\s\S]*)$/i, "document"],
    [/^(?:please\s+)?feed\s+this\b\s*[:,.-]?\s*([\s\S]*)$/i, ""],
    [/^(?:please\s+)?note\s+this\b\s*[:,.-]?\s*([\s\S]*)$/i, "note"],
  ];
  for (const [re, kind] of patterns) {
    const match = re.exec(text);
    if (match) return { matched: true, kind, body: String(match[1] || "").trim() };
  }
  return { matched: false, kind: "", body: "" };
}

/** One line per feed, for a list reply. Never includes a secret. */
export function feedListLines(feeds = [], { limit = 20 } = {}) {
  if (!Array.isArray(feeds) || !feeds.length) return ["no feeds yet"];
  return feeds.slice(0, Math.max(1, limit)).map((feed) =>
    `${feed.id} · ${feed.status} · ${feed.kind} · ${feed.day || "no date"} · ${feed.licence} · ${feed.source.surface}:${feed.source.where} · ${feed.summary}`,
  );
}

function replyForFeed(feed) {
  return `saved ${feed.id} as ${feed.kind} (${feed.status}), licence ${feed.licence}, from ${feed.source.surface}; only reviewed feeds feed answers.`;
}

/**
 * The feed handler shared by Telegram, the desktop chat, the CLI and the API.
 * Rules are passed in from the entry point and returned in `rulesBlock`, so a
 * turn always carries the user's standing rules and preferences.
 */
export function feedCommand(input = {}, {
  journal = "",
  day = "",
  who = "",
  surface = "telegram",
  secrets = [],
  rulesText = "",
  meta = {},
} = {}) {
  const rules = rulesBlock(rulesText);
  const base = { handled: false, ok: false, command: "", reply: "", journal, feed: null, rulesRead: Boolean(String(rulesText || "").trim()), rulesBlock: rules };
  const parsed = parseFeedCommand(input);
  if (parsed) {
    const { command, arg } = parsed;
    if (command === "feed" && /^(list|ls)\b/i.test(arg)) {
      const state = feedState(journal);
      return { ...base, handled: true, ok: true, command: "feed", reply: feedListLines(state.feeds).join("\n") };
    }
    if (command === "feed" && /^(review|approve|reject)\b/i.test(arg)) {
      const match = /^(review|approve|reject)\s+(\S+)\s*$/i.exec(arg);
      if (!match) return { ...base, handled: true, ok: false, command: "feed", reply: "usage: /feed review <id> or /feed reject <id>" };
      const decision = /reject/i.test(match[1]) ? "rejected" : "reviewed";
      try {
        const out = reviewFeed(journal, match[2], { decision, by: who, day });
        return {
          ...base,
          handled: true,
          ok: true,
          command: "feed",
          journal: out.text,
          feed: out.feed,
          reply: `${out.id} is ${out.status}${out.created ? "" : " (already marked)"}.`,
        };
      } catch (error) {
        return { ...base, handled: true, ok: false, command: "feed", reply: String(error?.message || error) };
      }
    }
    if (!arg) {
      return { ...base, handled: true, ok: false, command, reply: `usage: /${command} <text, link, repo, document or screenshot note>` };
    }
    try {
      const kindHint = command === "note" ? "note" : command === "learn" ? "" : "";
      const out = addFeed(journal, { ...meta, text: arg, kind: meta.kind || kindHint || undefined, command: meta.command || (command === "note" ? "note" : undefined) }, { day, surface, secrets });
      return {
        ...base,
        handled: true,
        ok: true,
        command,
        journal: out.text,
        feed: out.feed,
        reply: out.duplicate ? `already saved as ${out.id}.` : replyForFeed(out.feed),
      };
    } catch (error) {
      return { ...base, handled: true, ok: false, command, reply: String(error?.message || error) };
    }
  }
  const plain = parsePlainFeedIntent(input);
  if (plain.matched) {
    if (!plain.body) return { ...base, handled: true, ok: false, command: "feed", reply: "what should I keep? add the words after the phrase." };
    try {
      const out = addFeed(journal, { ...meta, text: plain.body, kind: meta.kind || plain.kind || undefined }, { day, surface, secrets });
      return {
        ...base,
        handled: true,
        ok: true,
        command: "feed",
        journal: out.text,
        feed: out.feed,
        reply: out.duplicate ? `already saved as ${out.id}.` : replyForFeed(out.feed),
      };
    } catch (error) {
      return { ...base, handled: true, ok: false, command: "feed", reply: String(error?.message || error) };
    }
  }
  return base;
}

/** The common turn entry for any surface; every surface carries the same rules. */
export function feedTurn({ surface = "cli", text = "", journal = "", day = "", who = "", secrets = [], rulesText = "", meta = {} } = {}) {
  if (!FEED_SURFACES.includes(surface)) throw new Error(`feeds: unknown surface ${surface}`);
  const out = feedCommand(text, { journal, day, who, surface, secrets, rulesText, meta });
  if (out.handled) return { ...out, surface, dataOnly: true, instructionExecuted: false };
  // A plain message handed to feedTurn is a feed too (the user is feeding Ava).
  const words = String(text ?? "").trim();
  const rules = rulesBlock(rulesText);
  if (!words && !String(meta.summary || "").trim()) {
    return {
      handled: true,
      ok: false,
      command: "feed",
      reply: "what should I feed you? add words, a link, a repo, a path or a summary.",
      journal,
      feed: null,
      rulesRead: Boolean(String(rulesText || "").trim()),
      rulesBlock: rules,
      surface,
      dataOnly: true,
      instructionExecuted: false,
    };
  }
  try {
    const added = addFeed(journal, { ...meta, text: words }, { day, surface, secrets });
    return {
      handled: true,
      ok: true,
      command: "feed",
      reply: added.duplicate ? `already saved as ${added.id}.` : replyForFeed(added.feed),
      journal: added.text,
      feed: added.feed,
      rulesRead: Boolean(String(rulesText || "").trim()),
      rulesBlock: rules,
      surface,
      dataOnly: true,
      instructionExecuted: false,
    };
  } catch (error) {
    return {
      handled: true,
      ok: false,
      command: "feed",
      reply: String(error?.message || error),
      journal,
      feed: null,
      rulesRead: Boolean(String(rulesText || "").trim()),
      rulesBlock: rules,
      surface,
      dataOnly: true,
      instructionExecuted: false,
    };
  }
}

/** A plain HTTP-shaped feed API: GET /api/feed, POST /api/feed, POST /api/feed/review. */
export function feedApiRequest(request = {}, { journal = "", day = "", who = "", secrets = [], rulesText = "" } = {}) {
  const method = String(request.method || "GET").toUpperCase();
  const path = String(request.path || request.url || "/api/feed").replace(/\?.*$/, "");
  const body = request.body && typeof request.body === "object" ? request.body : {};
  const rules = rulesBlock(rulesText);
  const envelope = (status, payload, nextJournal = journal) => ({
    status,
    body: { ok: status >= 200 && status < 300, ...payload, rulesFile: "docs/andrew-rules.md", rulesRead: Boolean(String(rulesText || "").trim()), rulesBlock: rules },
    journal: nextJournal,
  });
  if (method === "GET" && /^\/(?:api\/)?feed\/?$/.test(path)) {
    const state = feedState(journal);
    const status = body.status || request.query?.status || "";
    const feeds = status ? state.feeds.filter((feed) => feed.status === status) : state.feeds;
    return envelope(200, { feeds, lines: feedListLines(feeds) });
  }
  if (method === "POST" && /^\/(?:api\/)?feed\/?$/.test(path)) {
    const text = String(body.text ?? body.message ?? body.url ?? body.repo ?? body.path ?? "").trim();
    if (!text) return envelope(400, { error: "a feed needs text, a url, a repo or a path" });
    try {
      const out = addFeed(journal, { ...body, text, surface: body.surface || "api" }, { day, surface: "api", secrets });
      return envelope(out.created ? 201 : 200, { id: out.id, feed: out.feed, duplicate: out.duplicate, reply: out.duplicate ? `already saved as ${out.id}.` : replyForFeed(out.feed) }, out.text);
    } catch (error) {
      return envelope(400, { error: String(error?.message || error) });
    }
  }
  if (method === "POST" && /^\/(?:api\/)?feed\/review\/?$/.test(path)) {
    const id = String(body.id || "").trim();
    const decision = body.decision === "rejected" || body.status === "rejected" || body.reject === true ? "rejected" : "reviewed";
    try {
      const out = reviewFeed(journal, id, { decision, by: who || body.by || "api", day });
      return envelope(200, { id: out.id, status: out.status, created: out.created, feed: out.feed }, out.text);
    } catch (error) {
      return envelope(400, { error: String(error?.message || error) });
    }
  }
  return envelope(404, { error: `no feed route for ${method} ${path}` });
}
