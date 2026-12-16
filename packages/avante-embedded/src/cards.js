/* ---------------------------------------------------------------------------
   Cards for the thread — the few things worth opening.

   A card is pure data a surface renders: a document, a page, a picture, a
   chat started for the person, a sign-in prompt, an approval or a file diff.
   It never carries a secret, a cookie, a password or a card number, and it
   never performs an action. `renderCardText()` is the one-line fallback a
   text-only surface can print.

   The sign-in card is built from the auth record the browser gate writes
   (`browse-session.js`); the shopping card from the exact cart and total the
   page showed, with the yes still required before any payment.
   --------------------------------------------------------------------------- */

import { scrubSecrets } from "./ava-secrets.js";

export const CARD_KINDS = Object.freeze(["document", "page", "picture", "chat", "signin", "approval", "shopping", "diff"]);

const oneLine = (value, max = 240) => {
  const flat = scrubSecrets(String(value ?? ""), []).replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
};

function luhnCardIn(value) {
  const text = String(value ?? "");
  const candidates = text.match(/(?<!\d)(?:\d[ -]?){12,18}\d(?!\d)/g) || [];
  return candidates.some((raw) => {
    const digits = raw.replace(/\D/g, "");
    if (digits.length < 13 || digits.length > 19) return false;
    let sum = 0;
    let double = false;
    for (let i = digits.length - 1; i >= 0; i -= 1) {
      let n = digits.charCodeAt(i) - 48;
      if (double) {
        n *= 2;
        if (n > 9) n -= 9;
      }
      sum += n;
      double = !double;
    }
    return sum % 10 === 0;
  });
}

function base(kind, fields = {}) {
  if (!CARD_KINDS.includes(kind)) throw new Error(`cards: unknown kind ${kind}`);
  return { kind, openable: false, ...fields };
}

/** A document worth opening, with its path and revision. */
export function documentCard({ title = "Document", path = "", revision = null, summary = "" } = {}) {
  if (!String(path || "").trim()) throw new Error("cards: a document card needs a path");
  return base("document", {
    title: oneLine(title) || "Document",
    path: oneLine(path, 400),
    ...(revision !== null && revision !== undefined ? { revision: Number(revision) || revision } : {}),
    summary: oneLine(summary, 400),
    openable: true,
    action: "open_document",
  });
}

/** A web page worth opening. Only http(s) addresses are kept. */
export function pageCard({ title = "Page", url = "", summary = "" } = {}) {
  let clean = "";
  try {
    const parsed = new URL(String(url));
    if (!/^https?:$/.test(parsed.protocol)) throw new Error("scheme");
    parsed.search = "";
    parsed.hash = "";
    clean = parsed.toString();
  } catch {
    throw new Error("cards: a page card needs an http(s) url");
  }
  return base("page", {
    title: oneLine(title) || clean,
    url: clean,
    summary: oneLine(summary, 400),
    openable: true,
    action: "open_page",
  });
}

/** A picture worth opening, at its own path. */
export function pictureCard({ title = "Picture", path = "", alt = "" } = {}) {
  if (!String(path || "").trim()) throw new Error("cards: a picture card needs a path");
  return base("picture", {
    title: oneLine(title) || "Picture",
    path: oneLine(path, 400),
    alt: oneLine(alt || title, 240),
    openable: true,
    action: "open_picture",
  });
}

/** A chat started for the person, so it is one tap away. */
export function chatCard({ title = "New chat", chatId = "", summary = "" } = {}) {
  if (!String(chatId || "").trim()) throw new Error("cards: a chat card needs a chat id");
  return base("chat", {
    title: oneLine(title) || "New chat",
    chatId: oneLine(chatId, 120),
    summary: oneLine(summary, 400),
    openable: true,
    action: "open_chat",
  });
}

/**
 * The guided sign-in card. It names the site, the address (query and hash
 * removed) and the reason; it never asks for a password or a code and never
 * carries a cookie or a token.
 */
export function signInCard(record = {}) {
  const site = oneLine(record.site || siteFromUrl(record.url) || "this site", 120);
  let url = "";
  try {
    const parsed = new URL(String(record.url || ""));
    parsed.username = "";
    parsed.password = "";
    parsed.search = "";
    parsed.hash = "";
    url = parsed.toString();
  } catch {
    url = "";
  }
  const reason = ["sign_in", "2fa", "captcha"].includes(String(record.reason || "")) ? String(record.reason) : "sign_in";
  return base("signin", {
    title: `sign in to ${site} to continue`,
    site,
    ...(url ? { url } : {}),
    reason,
    ...(record.id ? { id: oneLine(record.id, 120) } : {}),
    openable: true,
    action: "sign_in_by_hand",
    asksForPassword: false,
    asksForCode: false,
  });
}

function siteFromUrl(url) {
  try {
    return new URL(String(url)).hostname.replace(/^www\./, "");
  } catch {
    return "";
  }
}

/** An approval card: exactly what would go out, still needing a yes. */
export function approvalCard({ title = "Approve this", summary = "", preview = "", app = "", tool = "", confirmed = false, secrets = [] } = {}) {
  return base("approval", {
    title: oneLine(title) || "Approve this",
    summary: oneLine(summary),
    preview: scrubSecrets(String(preview ?? ""), secrets),
    app: oneLine(app, 80),
    tool: oneLine(tool, 80),
    needsYes: !confirmed,
    confirmed: Boolean(confirmed),
    sends: false,
    openable: false,
  });
}

/**
 * The shopping approval card: the store, every item, fees and total as text,
 * and the address saved once. It refuses any card-shaped number and never
 * asks for a card; `needsYes` stays true until the person approves.
 */
export function shoppingApprovalCard(request = {}, { confirmed = false } = {}) {
  if (!request || typeof request !== "object") throw new Error("cards: a shopping card needs an order request");
  const items = Array.isArray(request.items) ? request.items : [];
  if (!items.length) throw new Error("cards: a shopping card needs at least one item");
  const rawFees = Array.isArray(request.fees) ? request.fees : [];
  // Check raw fields before scrubSecrets() redacts a card shape, or the guard
  // would hide the very number it is meant to refuse.
  const rawFields = [request.store, request.total, request.address, request.currency, request.id];
  for (const item of items) if (item && typeof item === "object") rawFields.push(item.name, item.price, item.url, item.store);
  for (const fee of rawFees) if (fee && typeof fee === "object") rawFields.push(fee.label, fee.amount);
  if (rawFields.some((value) => typeof value === "string" && luhnCardIn(value))) {
    throw new Error("refused: that looks like a card number; Ava never asks for or stores a card");
  }
  const cleanItem = (item) => {
    if (!item || typeof item !== "object") throw new Error("cards: a cart item is an object");
    if (typeof item.price === "number") throw new Error("cards: a price is the text the page shows, not a number");
    const name = oneLine(item.name, 160);
    const price = oneLine(item.price, 60);
    if (!name || !price) throw new Error("cards: every cart item needs a name and a price");
    if (luhnCardIn(name) || luhnCardIn(price) || luhnCardIn(item.url || "")) throw new Error("refused: that looks like a card number; Ava never asks for or stores a card");
    return { name, price, store: oneLine(item.store || request.store || "", 120), url: oneLine(item.url || "", 400) };
  };
  const safeItems = items.map(cleanItem);
  const fees = (Array.isArray(request.fees) ? request.fees : []).map((fee) => {
    if (typeof fee?.amount === "number") throw new Error("cards: a fee is text, not a number");
    const label = oneLine(fee?.label || "Fee", 80);
    const amount = oneLine(fee?.amount || "", 60);
    if (luhnCardIn(label) || luhnCardIn(amount)) throw new Error("refused: that looks like a card number; Ava never asks for or stores a card");
    return { label, amount };
  });
  if (typeof request.total === "number") throw new Error("cards: a total is text, not a number");
  const total = oneLine(request.total || "", 60);
  const store = oneLine(request.store || "", 120);
  const address = oneLine(request.address || "", 300);
  if (luhnCardIn(store) || luhnCardIn(total) || luhnCardIn(address)) throw new Error("refused: that looks like a card number; Ava never asks for or stores a card");
  if (!total) throw new Error("cards: a shopping card needs the total the page showed");
  return base("shopping", {
    ...(request.id ? { id: oneLine(request.id, 120) } : {}),
    title: `Review your order from ${store || "the store"}`,
    store,
    items: safeItems,
    fees,
    total,
    currency: oneLine(request.currency || "", 12),
    address,
    needsYes: !confirmed,
    confirmed: Boolean(confirmed),
    asksForCard: false,
    storesCard: false,
    pays: false,
    openable: false,
  });
}

/** A file diff card: the path, the line counts and the unified diff. */
export function diffCard({ path = "", before = "", after = "", patch = "" } = {}) {
  const name = oneLine(path, 400);
  if (!name) throw new Error("cards: a diff card needs a path");
  const oldLines = String(before ?? "").split("\n");
  const newLines = String(after ?? "").split("\n");
  let additions = 0;
  let deletions = 0;
  if (String(before || "") || String(after || "")) {
    const oldSet = new Map();
    for (const line of oldLines) oldSet.set(line, (oldSet.get(line) || 0) + 1);
    let kept = 0;
    for (const line of newLines) {
      const left = oldSet.get(line) || 0;
      if (left > 0) {
        kept += 1;
        oldSet.set(line, left - 1);
      }
    }
    additions = Math.max(0, newLines.length - kept);
    deletions = Math.max(0, oldLines.length - kept);
  }
  const body = String(patch || "").trim() || [
    ...oldLines.filter(Boolean).map((line) => `- ${line}`),
    ...newLines.filter(Boolean).map((line) => `+ ${line}`),
  ].join("\n");
  return base("diff", {
    title: name,
    path: name,
    additions,
    deletions,
    summary: `+${additions} −${deletions}`,
    patch: scrubSecrets(body, []),
    openable: true,
    action: "open_diff",
  });
}

/** One line for a surface that cannot draw a card. */
export function renderCardText(card = {}) {
  if (!card || !CARD_KINDS.includes(card.kind)) return "";
  const head = card.title || card.kind;
  if (card.kind === "shopping") {
    const items = (card.items || []).map((item) => `${item.name} ${item.price}`).join(", ");
    return `${head}: ${items}${card.fees?.length ? `; fees ${card.fees.map((fee) => `${fee.label} ${fee.amount}`).join(", ")}` : ""}; total ${card.total}${card.needsYes ? " — needs your yes" : ""}`;
  }
  if (card.kind === "diff") return `${head} (${card.summary})`;
  if (card.kind === "signin") return card.title;
  if (card.kind === "approval") return `${card.title}: ${card.summary}${card.needsYes ? " — needs your yes" : ""}`;
  if (card.kind === "page") return `${head} — ${card.url}`;
  if (card.kind === "chat") return `${head} (${card.chatId})`;
  if (card.kind === "document" || card.kind === "picture") return `${head} — ${card.path}`;
  return head;
}
