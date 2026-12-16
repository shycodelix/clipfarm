/* ---------------------------------------------------------------------------
   Browse session — the sign-in gate and the rules around one page.

   The policy of a page (read-only on payment, sign-in and destructive pages)
   lives in `ava-browse.js`. This module holds what that file does not: the
   one-worker rule, the five-minute cap, the persistent profile, and the sign-in
   record a person answers.

   The parts that can be pure are pure, so a test reads them without a browser:

   - `authSignal()` turns what the page shows into a reason, or into nothing.
   - `authState()` replays `memory/auth.jsonl` and the last line wins per id.
   - `pending()` splits a live pending sign-in from a stale one (15 minutes).
   - `authReply()` is the one line a person gets. It never asks for a password
     or a code, and it never contains one.

   Limits are in `docs/ava-browse.md`.
   --------------------------------------------------------------------------- */

import { appendLine, oneLine, replayLines } from "./store.js";
import { signInCard } from "./cards.js";

/** The profile lives outside the repo: cookies and sign-ins survive a restart. */
export const PROFILE_REL = ".avante/browser";
/** Where the worker keeps its port, so a second command finds the same worker. */
export const WORKER_REL = ".avante/browser.json";

export const AUTH_PATH = "memory/auth.jsonl";
export const AUTH_STALE_MS = 15 * 60 * 1000;
export const COMMAND_CAP_MS = 5 * 60 * 1000;

export const REASONS = ["sign_in", "2fa", "captcha"];
export const AUTH_KINDS = ["pending", "done"];

/** `~/.avante/browser`, from a home directory. */
export function profileDir(home) {
  return `${String(home || "").replace(/\/+$/, "")}/${PROFILE_REL}`;
}

/** The site a url names, for the one-line reply: `example.com`. */
export function siteOf(url) {
  try {
    const host = new URL(String(url)).hostname;
    return host.replace(/^www\./, "") || "this site";
  } catch {
    return "this site";
  }
}

/**
 * What the page asks for, as a reason the record can hold.
 *
 * A password field is `sign_in`, a one-time code field is `2fa`, and a captcha
 * is `captcha`. A sign-in word in the title or the url counts too: a page that
 * says "Sign in" and shows no field still needs the person.
 */
export function authSignal({ url = "", title = "", hasPassword = false, hasOtp = false, hasCaptcha = false } = {}) {
  if (hasPassword) return "sign_in";
  if (hasOtp) return "2fa";
  if (hasCaptcha) return "captcha";
  const looks = `${title} ${url}`;
  if (/\b(captcha|are you a robot|verify you are human)\b/i.test(looks)) return "captcha";
  if (/\b(one[- ]time code|verification code|two[- ]factor|2fa)\b/i.test(looks)) return "2fa";
  if (/\b(sign[- ]?in|log[- ]?in)\b/i.test(looks)) return "sign_in";
  return null;
}

/** One line of `memory/auth.jsonl`, fields in one order. */
export function renderAuth(event = {}) {
  const kind = String(event.kind || "");
  if (!AUTH_KINDS.includes(kind)) throw new Error(`auth: a kind is ${AUTH_KINDS.join(" or ")}`);
  const record = {
    kind,
    id: oneLine(event.id, "auth: an id"),
    site: oneLine(event.site, "auth: a site"),
    url: oneLine(event.url, "auth: a url"),
    reason: oneLine(event.reason || "sign_in", "auth: a reason"),
    at: Number(event.at) || 0,
  };
  if (!record.id) throw new Error("auth: an event needs an id");
  if (!REASONS.includes(record.reason)) throw new Error(`auth: a reason is ${REASONS.join(", ")}`);
  return JSON.stringify(record);
}

/** The sign-in a command records: the site, the url, the reason, the minute. */
export function authRecord({ url = "", reason = "sign_in", now = Date.now() } = {}) {
  const site = siteOf(url);
  const id = `${site}-${new Date(now).toISOString().slice(0, 16).replace(/[-:]/g, "")}`;
  return { kind: "pending", id, site, url: String(url), reason, at: now };
}

/** Every record, in the order it was first seen, last line wins per id. */
export function authState(text = "") {
  const records = new Map();
  for (const event of replayLines(text, AUTH_KINDS, "auth")) {
    const record = records.get(event.id) || { id: event.id, site: event.site || "", url: event.url || "", reason: event.reason || "sign_in", at: Number(event.at) || 0, done: false };
    record.site = event.site || record.site;
    record.url = event.url || record.url;
    if (REASONS.includes(event.reason)) record.reason = event.reason;
    record.done = event.kind === "done";
    if (event.at) record.at = Number(event.at);
    records.set(event.id, record);
  }
  return [...records.values()];
}

/**
 * The open sign-ins, split into the ones that still matter and the ones that
 * went stale. A sign-in older than 15 minutes is stale, and it says so.
 */
export function pending(text = "", now = Date.now(), { staleMs = AUTH_STALE_MS } = {}) {
  const open = authState(text).filter((record) => !record.done);
  return {
    live: open.filter((record) => now - record.at < staleMs),
    stale: open.filter((record) => now - record.at >= staleMs),
  };
}

/** Mark a sign-in finished: one line. */
export function finishAuth(text, id, now = Date.now()) {
  const body = String(text ?? "");
  const record = authState(body).find((item) => item.id === id);
  if (!record) return { text: body, created: false, reason: `no sign-in ${id}` };
  if (record.done) return { text: body, created: false, reason: `${id} is already done` };
  const line = renderAuth({ kind: "done", id: record.id, site: record.site, url: record.url, reason: record.reason, at: now });
  return { text: appendLine(body, line), created: true, reason: `sign-in to ${record.site} is done`, record };
}

/** The one line a person reads. No password, no code, no form. */
export function authReply(record) {
  if (!record) return "no sign-in is pending";
  return `sign in to ${record.site} to continue`;
}

/** The guided sign-in card a surface draws, from one auth record. */
export function authCard(record) {
  if (!record) return null;
  return signInCard(record);
}

/** The line for a sign-in that is too old to be pending. */
export function staleReply(record) {
  return `the sign-in to ${record.site} is stale: it is older than ${Math.round(AUTH_STALE_MS / 60000)} minutes, so open ${record.site} again`;
}

/**
 * `/browse <url>` as text in and text out.
 *
 * `run(url)` is the caller's opener: it returns `{title, heading, site, url}` or
 * a sign-in signal. This stays pure so a test reads the reply without a browser.
 */
export function browseCommand(input, { run } = {}) {
  const match = /^\/browse\b\s*(\S+)?\s*([\s\S]*)$/i.exec(String(input ?? "").trim());
  if (!match) return { reply: "That was not a /browse command.", opened: null };
  const url = String(match[1] || "").trim();
  if (!/^https?:\/\//i.test(url)) return { reply: "give /browse a full http(s) address, for example /browse https://example.com", opened: null };
  if (typeof run !== "function") return { reply: "the browser is not wired here", opened: null };
  const out = run(url);
  if (out?.needsAuth) {
    const site = siteOf(url);
    const card = signInCard({ site, url, reason: out.needsAuth === true ? "sign_in" : String(out.needsAuth) });
    return { reply: `sign in to ${site} to continue`, opened: url, needsAuth: out.needsAuth, site, card };
  }
  if (out?.error) return { reply: `cannot open ${siteOf(url)}: ${out.error}`, opened: null };
  const title = String(out?.title || "").trim() || "(no title)";
  const heading = String(out?.heading || "").trim();
  return { reply: `${title}${heading ? ` — ${heading}` : ""}`, opened: out?.url || url, title, heading };
}

/**
 * Anything that must never reach `memory/`: a cookie, a password, a token.
 *
 * The check is on shapes, so a secret written as a sentence is out of reach —
 * that limit is in the docs.
 */
const SECRET_SHAPES = [
  /\b(?:set-?cookie|cookie)\s*[:=]\s*\S+/i,
  /\bpassword\s*(?::|=|is)\s*\S+/i,
  /\b(?:session|auth|bearer)[_-]?(?:id|token)?\s*[:=]\s*[A-Za-z0-9._-]{16,}/i,
  /\bgh[pousr]_[A-Za-z0-9]{20,}/,
  /\bsk-[A-Za-z0-9_-]{20,}/,
];

export function secretsIn(text = "") {
  const body = String(text ?? "");
  const found = [];
  for (const pattern of SECRET_SHAPES) {
    const match = body.match(pattern);
    if (match) found.push(match[0].slice(0, 40));
  }
  return found;
}
