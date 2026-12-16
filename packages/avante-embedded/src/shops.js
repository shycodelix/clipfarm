/* ---------------------------------------------------------------------------
   Shops — one cart at one store, prices as text, and a hard stop at payment.

   `memory/shops.jsonl` is append-only, one line per event:

     {"kind":"search",...}
     {"kind":"pick",...}
     {"kind":"cart",...}          a full snapshot of one store's cart
     {"kind":"drop",...}
     {"kind":"order-request",...} the exact cart and total Andy was shown
     {"kind":"address",...}       the delivery address, stored once

   The last `cart` line for a store is that store's cart. Every mutation writes
   one, so `latestCart()` can read backwards and stop at the first snapshot
   instead of replaying the whole file.

   Prices and totals are strings exactly as the page shows them. Nothing here
   parses one into a number, adds one up, or compares one as money. A total
   that moved by one character is a different total and voids the yes.
   --------------------------------------------------------------------------- */

import { appendLine, oneLine, replayLines } from "./store.js";
import { secretsIn } from "./browse-session.js";

export const SHOPS_PATH = "memory/shops.jsonl";
export const MAX_RESULTS = 8;
export const KINDS = ["search", "pick", "cart", "drop", "order-request", "address"];
export const CARD_REFUSAL = "refused: that looks like a card number; Ava never asks for or stores a card";

const clean = (value) => String(value ?? "").replace(/\s+/g, " ").trim();

/** A text field that must stay text: a number passed for a price is a bug. */
function textField(value, what, { allowEmpty = false, numberOk = false } = {}) {
  if (typeof value === "number" && !numberOk) throw new Error(`shops: ${what} must be text as the page shows it, not a number`);
  const out = clean(value);
  if (!allowEmpty && !out) throw new Error(`shops: ${what} is missing`);
  return out;
}

function luhn(digits) {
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
}

/** True when the text holds a card-shaped number (13-19 digits, optional spaces or dashes). */
export function cardShaped(value) {
  const body = String(value ?? "");
  const candidates = body.match(/(?<!\d)(?:\d[ -]?){12,18}\d(?!\d)/g) || [];
  return candidates.some((raw) => {
    const digits = raw.replace(/\D/g, "");
    return digits.length >= 13 && digits.length <= 19 && luhn(digits);
  });
}

/** A product as the page shows it: every field text, store and url present. */
export function makeProduct(input = {}) {
  if (cardShaped(input.name) || cardShaped(input.url) || cardShaped(input.price)) {
    throw new Error(`shops: ${CARD_REFUSAL}`);
  }
  const product = {
    name: textField(input.name, "a product name"),
    price: textField(input.price, "a price"),
    currency: textField(input.currency, "a currency", { allowEmpty: true }),
    url: textField(input.url, "a product url"),
    store: textField(input.store, "a store"),
  };
  return product;
}

function makeFee(input = {}) {
  return {
    label: textField(input.label, "a fee label"),
    amount: textField(input.amount, "a fee amount"),
  };
}

const money = (value, what) => textField(value, what, { allowEmpty: true });
const totalText = (value) => (value === null || value === undefined ? null : textField(value, "a total"));

function makeItems(items, store) {
  if (!Array.isArray(items)) throw new Error("shops: cart items must be a list");
  return items.map((item) => {
    const product = makeProduct(item);
    if (product.store !== store) throw new Error(`shops: one cart is one store (${store}), not ${product.store}`);
    return product;
  });
}

function makeFees(fees) {
  if (fees === null || fees === undefined) return [];
  if (!Array.isArray(fees)) throw new Error("shops: fees must be a list");
  return fees.map(makeFee);
}

/** One line of the store, fields in one order. Unknown kinds and cards throw. */
export function renderShopEvent(event = {}) {
  const kind = String(event.kind || "");
  if (!KINDS.includes(kind)) throw new Error(`shops: a kind is ${KINDS.join(", ")}`);
  const at = Number(event.at) || 0;
  if (kind === "search") {
    const query = textField(event.query, "a query");
    if (cardShaped(query)) throw new Error(`shops: ${CARD_REFUSAL}`);
    const results = Array.isArray(event.results) ? event.results.slice(0, MAX_RESULTS).map(makeProduct) : [];
    return JSON.stringify({ kind, query, store: textField(event.store, "a store"), results, at });
  }
  if (kind === "pick") {
    const store = textField(event.store, "a store");
    if (event.product?.store && clean(event.product.store) !== store) throw new Error(`shops: one cart is one store (${store}), not ${clean(event.product.store)}`);
    return JSON.stringify({ kind, store, product: makeProduct({ ...event.product, store }), at });
  }
  if (kind === "cart") {
    const store = textField(event.store, "a store");
    return JSON.stringify({
      kind,
      store,
      items: makeItems(event.items || [], store),
      fees: makeFees(event.fees),
      total: totalText(event.total),
      currency: money(event.currency, "a currency"),
      at,
    });
  }
  if (kind === "drop") {
    const name = clean(event.name);
    const url = clean(event.url);
    if (!name && !url) throw new Error("shops: a drop needs an item name or url");
    return JSON.stringify({ kind, store: textField(event.store, "a store"), name, url, at });
  }
  if (kind === "order-request") {
    const store = textField(event.store, "a store");
    const items = makeItems(event.items || [], store);
    if (!items.length) throw new Error("shops: an order request needs at least one item");
    const total = textField(event.total, "a total");
    const address = textField(event.address, "a delivery address", { allowEmpty: true });
    if (cardShaped(address)) throw new Error(`shops: ${CARD_REFUSAL}`);
    return JSON.stringify({
      kind,
      id: textField(event.id, "an order request id"),
      store,
      items,
      fees: makeFees(event.fees),
      total,
      currency: money(event.currency, "a currency"),
      address,
      placed: Boolean(event.placed),
      at,
    });
  }
  const address = textField(event.address, "a delivery address");
  if (cardShaped(address)) throw new Error(`shops: ${CARD_REFUSAL}`);
  return JSON.stringify({ kind, address, at });
}

function snapshotOf(event) {
  return {
    store: event.store,
    items: event.items || [],
    fees: event.fees || [],
    total: event.total ?? null,
    currency: event.currency || "",
    at: event.at || 0,
  };
}

/**
 * The latest cart for one store, or one in every store, by reading snapshots
 * backwards. Only `cart` lines are parsed, so the search history is skipped.
 */
export function latestCart(text = "", store = "") {
  const body = String(text ?? "");
  let at = body.length;
  while (at > 0) {
    const start = body.lastIndexOf('{"kind":"cart"', at - 1);
    if (start < 0) break;
    const end = body.indexOf("\n", start);
    const line = body.slice(start, end < 0 ? undefined : end);
    at = start;
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    if (event.kind === "cart" && event.store === store) return snapshotOf(event);
  }
  return null;
}

export function cartState(text = "", { store = "" } = {}) {
  if (store) {
    const cart = latestCart(text, store);
    return cart ? [cart] : [];
  }
  const body = String(text ?? "");
  const byStore = new Map();
  let at = body.length;
  while (at > 0) {
    const start = body.lastIndexOf('{"kind":"cart"', at - 1);
    if (start < 0) break;
    const end = body.indexOf("\n", start);
    const line = body.slice(start, end < 0 ? undefined : end);
    at = start;
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    if (event.kind === "cart" && event.store && !byStore.has(event.store)) byStore.set(event.store, snapshotOf(event));
  }
  return [...byStore.values()].sort((a, b) => a.store.localeCompare(b.store));
}

/** Full replay, for `--check` and for the before/after measurement. */
export function shopState(text = "") {
  const state = { searches: [], picks: [], drops: [], carts: new Map(), addresses: [], orderRequests: [] };
  for (const event of replayLines(text, KINDS, "shops")) {
    if (event.kind === "search") state.searches.push(event);
    else if (event.kind === "pick") state.picks.push(event);
    else if (event.kind === "drop") state.drops.push(event);
    else if (event.kind === "cart") state.carts.set(event.store, snapshotOf(event));
    else if (event.kind === "address") state.addresses.push(event);
    else if (event.kind === "order-request") state.orderRequests.push(event);
  }
  return state;
}

/** The latest search, read from the end, so a pick uses the results just shown. */
export function latestSearch(text = "") {
  const body = String(text ?? "");
  let at = body.length;
  while (at > 0) {
    const start = body.lastIndexOf('{"kind":"search"', at - 1);
    if (start < 0) break;
    const end = body.indexOf("\n", start);
    const line = body.slice(start, end < 0 ? undefined : end);
    at = start;
    try {
      const event = JSON.parse(line);
      if (event.kind === "search") return event;
    } catch {
      continue;
    }
  }
  return null;
}

export function addressOf(text = "") {
  const body = String(text ?? "");
  let at = body.length;
  while (at > 0) {
    const start = body.lastIndexOf('{"kind":"address"', at - 1);
    if (start < 0) break;
    const end = body.indexOf("\n", start);
    const line = body.slice(start, end < 0 ? undefined : end);
    at = start;
    try {
      const event = JSON.parse(line);
      if (event.kind === "address") return event.address || "";
    } catch {
      continue;
    }
  }
  return "";
}

/** Record a search: up to 8 results, every price the text the page showed. */
export function recordSearch(text, { query, store, products = [], now = Date.now() } = {}) {
  const body = String(text ?? "");
  if (cardShaped(query)) throw new Error(`shops: ${CARD_REFUSAL}`);
  const line = renderShopEvent({ kind: "search", query, store, results: products.slice(0, MAX_RESULTS), at: now });
  const event = JSON.parse(line);
  return { text: appendLine(body, line), event, created: true };
}

/** Save the delivery address once, then reuse it without writing another line. */
export function saveAddress(text, address, now = Date.now()) {
  const body = String(text ?? "");
  if (cardShaped(address)) throw new Error(`shops: ${CARD_REFUSAL}`);
  const existing = addressOf(body);
  if (existing) return { text: body, created: false, address: existing, reason: "delivery address already saved" };
  const line = renderShopEvent({ kind: "address", address, at: now });
  const event = JSON.parse(line);
  return { text: appendLine(body, line), created: true, address: event.address, reason: "delivery address saved" };
}

/** Put one picked product in that store's cart, with fees/total only if shown. */
export function pickIntoCart(text, { store, product, fees = [], total = null, currency = "", now = Date.now() } = {}) {
  const body = String(text ?? "");
  if (product?.store && clean(product.store) !== clean(store)) throw new Error(`shops: one cart is one store (${clean(store)}), not ${clean(product.store)}`);
  const item = makeProduct({ ...product, store });
  const line = renderShopEvent({ kind: "pick", store, product: item, at: now });
  const previous = latestCart(body, store);
  const items = [...(previous?.items || []), item];
  const cartLine = renderShopEvent({
    kind: "cart",
    store,
    items,
    fees,
    total,
    currency: currency || item.currency || previous?.currency || "",
    at: now,
  });
  const next = appendLine(appendLine(body, line), cartLine);
  return { text: next, pick: JSON.parse(line), cart: JSON.parse(cartLine) };
}

/** Remove one item from a store cart by 1-based position. A new cart has no total yet. */
export function dropFromCart(text, { store, index, now = Date.now() } = {}) {
  const body = String(text ?? "");
  const previous = latestCart(body, store);
  if (!previous || !previous.items.length) throw new Error(`shops: there is no cart at ${store}`);
  const at = Number(index);
  if (!Number.isInteger(at) || at < 1 || at > previous.items.length) {
    throw new Error(`shops: say which item to drop, 1 to ${previous.items.length}`);
  }
  const dropped = previous.items[at - 1];
  const items = previous.items.filter((_, i) => i !== at - 1);
  const dropLine = renderShopEvent({ kind: "drop", store, name: dropped.name, url: dropped.url, at: now });
  const cartLine = renderShopEvent({
    kind: "cart",
    store,
    items,
    fees: [],
    total: null,
    currency: previous.currency || dropped.currency || "",
    at: now,
  });
  const next = appendLine(appendLine(body, dropLine), cartLine);
  return { text: next, dropped, cart: JSON.parse(cartLine) };
}

function nextOrderId(text = "") {
  const count = (String(text ?? "").match(/\{"kind":"order-request"/g) || []).length;
  return `or-${String(count + 1).padStart(6, "0")}`;
}

/** The payment form was reached: record the exact cart/total as an order request. */
export function checkoutRequest(text, { store, fees = [], total, currency = "", address = "", now = Date.now() } = {}) {
  const body = String(text ?? "");
  const previous = latestCart(body, store);
  if (!previous || !previous.items.length) throw new Error(`shops: there is no cart at ${store}`);
  const totalShown = textField(total, "a total shown on the payment page");
  const useAddress = address || addressOf(body);
  if (cardShaped(useAddress)) throw new Error(`shops: ${CARD_REFUSAL}`);
  const cartLine = renderShopEvent({
    kind: "cart",
    store,
    items: previous.items,
    fees,
    total: totalShown,
    currency: currency || previous.currency || "",
    at: now,
  });
  const cart = JSON.parse(cartLine);
  const requestLine = renderShopEvent({
    kind: "order-request",
    id: nextOrderId(body),
    store,
    items: cart.items,
    fees: cart.fees,
    total: cart.total,
    currency: cart.currency,
    address: useAddress,
    at: now,
  });
  const request = JSON.parse(requestLine);
  return { text: appendLine(appendLine(body, cartLine), requestLine), cart, request };
}

const itemsKey = (items = []) => JSON.stringify(items.map((p) => [p.store, p.name, p.price, p.currency, p.url]));
const feesKey = (fees = []) => JSON.stringify(fees.map((f) => [f.label, f.amount]));

/**
 * Does an order request match this cart and this total exactly?
 *
 * A changed total — even one cent, because the text differs — voids the yes.
 * No matching request refuses. An already placed request refuses again.
 */
export function matchOrderRequest(text = "", { store = "", observedTotal = null } = {}) {
  const body = String(text ?? "");
  const carts = cartState(body).filter((cart) => cart.items.length > 0);
  let cart = null;
  if (store) cart = latestCart(body, store);
  else if (carts.length === 1) cart = carts[0];
  else if (carts.length > 1) {
    return { ok: false, reason: `more than one store has a cart (${carts.map((c) => c.store).join(", ")}); name the store` };
  }
  if (!cart || !cart.items.length) return { ok: false, reason: "there is no cart to place" };
  if (!cart.total) return { ok: false, reason: "the store has not shown a total; run --checkout first" };
  const seenTotal = observedTotal === null || observedTotal === undefined || observedTotal === "" ? cart.total : textField(observedTotal, "the observed total");
  if (seenTotal !== cart.total) {
    return { ok: false, reason: `the total moved from ${cart.total} to ${seenTotal}; the yes is void, run --checkout again` };
  }
  const requestsForStore = [];
  for (const line of body.split("\n")) {
    if (!line.startsWith('{"kind":"order-request"')) continue;
    try {
      const event = JSON.parse(line);
      if (event.store === cart.store) requestsForStore.push(event);
    } catch {
      /* a broken line is caught by --check, not hidden here */
    }
  }
  const latestById = new Map();
  for (const request of requestsForStore) latestById.set(request.id, request);
  const exact = [...latestById.values()].filter((request) =>
    request.total === cart.total && itemsKey(request.items) === itemsKey(cart.items) && feesKey(request.fees) === feesKey(cart.fees));
  if (!exact.length) {
    const last = requestsForStore[requestsForStore.length - 1];
    if (last && last.total !== cart.total) {
      return { ok: false, reason: `the total changed from ${last.total} to ${cart.total}; the yes is void, run --checkout again` };
    }
    if (last && itemsKey(last.items) !== itemsKey(cart.items)) {
      return { ok: false, reason: "the cart changed since the order request; run --checkout again" };
    }
    return { ok: false, reason: "no order-request matches this cart and total; run --checkout and get Andy's yes first" };
  }
  const request = exact[exact.length - 1];
  const latest = latestById.get(request.id);
  if (latest?.placed) return { ok: false, reason: `order request ${request.id} was already placed` };
  return { ok: true, request, cart, store: cart.store, observedTotal: seenTotal };
}

/** Append the placed copy of the same order request; never rewrites the first line. */
export function markOrderPlaced(text, request, now = Date.now()) {
  const line = renderShopEvent({ ...request, kind: "order-request", placed: true, at: now });
  return { text: appendLine(text, line), request: JSON.parse(line) };
}

export function formatSearchResults(products = []) {
  return products.slice(0, MAX_RESULTS).map((product, i) =>
    `${i + 1}. ${product.name} — ${product.price}${product.currency ? ` ${product.currency}` : ""} — store: ${product.store} — ${product.url}`,
  );
}

export function formatCarts(text = "", { store = "" } = {}) {
  const carts = cartState(text, { store }).filter((cart) => cart.items.length > 0);
  if (!carts.length) return "the cart is empty";
  return carts.map((cart) => {
    const lines = [`Cart at ${cart.store}:`];
    for (const item of cart.items) lines.push(`- ${item.name} — ${item.price}${item.currency ? ` ${item.currency}` : ""}`);
    lines.push(cart.fees.length
      ? `Fees: ${cart.fees.map((fee) => `${fee.label} ${fee.amount}`.trim()).join("; ")}`
      : "Fees: not shown on the page");
    lines.push(cart.total ? `Total: ${cart.total} (as shown on the page)` : "Total: not shown on the page");
    return lines.join("\n");
  }).join("\n\n");
}

/** A store in the config, by name; no store is ever invented from a lookup. */
export function resolveStore(stores = [], name = "") {
  const wanted = clean(name).toLowerCase();
  if (!wanted) return { error: "a store name is needed" };
  const store = (Array.isArray(stores) ? stores : []).find((entry) => clean(entry.name).toLowerCase() === wanted);
  return store ? { store } : { error: `no store called "${name}" is configured` };
}

/** Everything wrong with the store itself, or none. `--check` is this function. */
export function checkShops(text = "") {
  const problems = [];
  const placedIds = new Set();
  const lines = String(text ?? "").split("\n");
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line) continue;
    // `at` is an epoch-millisecond timestamp, not a card; scan the rest of the line.
    const scan = line.replace(/"at":\d+/g, '"at":0');
    if (cardShaped(scan)) problems.push(`line ${i + 1} holds a card-shaped number`);
    for (const secret of secretsIn(scan)) problems.push(`line ${i + 1} holds a secret-shaped value: ${secret}`);
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      problems.push(`line ${i + 1} is not JSON`);
      continue;
    }
    try {
      const checked = JSON.parse(renderShopEvent(event));
      if (event.kind === "cart" && event.total !== null && event.total !== undefined && typeof event.total !== "string") {
        problems.push(`line ${i + 1} has a total that is not text`);
      }
      if (event.kind === "order-request") {
        if (event.total !== checked.total) problems.push(`line ${i + 1} total changed on replay`);
        if (checked.placed) {
          if (placedIds.has(checked.id)) problems.push(`line ${i + 1} places order request ${checked.id} twice`);
          placedIds.add(checked.id);
        }
      }
    } catch (error) {
      problems.push(`line ${i + 1}: ${error.message}`);
    }
  }
  return problems;
}

/**
 * `/shop <what>`, `/cart` and `/place` as text in and text out.
 *
 * `find(query)` returns `{products, store}` or `{error}`. `place(match)` is the
 * caller's submit path; without it the command reports that the yes matches.
 */
export async function shopCommand(input, { text = "", find, place, now = Date.now() } = {}) {
  const body = String(text ?? "");
  const line = clean(input);
  const shop = /^\/shop\b\s*([\s\S]*)$/i.exec(line);
  if (shop) {
    const query = clean(shop[1]);
    if (!query) return { reply: "say /shop <what to buy>", text: body };
    if (cardShaped(query)) return { reply: CARD_REFUSAL, text: body };
    if (typeof find !== "function") return { reply: "the shop is not wired here", text: body };
    let out;
    try {
      out = await find(query);
    } catch (error) {
      return { reply: `shop stopped: ${error.message}`, text: body };
    }
    if (out?.error) return { reply: `shop stopped: ${out.error}`, text: body };
    if (!out?.products?.length) return { reply: `nothing found for "${query}"; what should I try next?`, text: body };
    const recorded = recordSearch(body, { query, store: out.store, products: out.products, now });
    return { reply: formatSearchResults(recorded.event.results).join("\n"), text: recorded.text, store: out.store };
  }
  if (/^\/cart\b/i.test(line)) return { reply: formatCarts(body, {}), text: body };
  const placeMatch = /^\/place\b\s*(.*)$/i.exec(line);
  if (placeMatch) {
    const requestedStore = clean(placeMatch[1]);
    if (cardShaped(requestedStore)) return { reply: CARD_REFUSAL, text: body };
    const match = matchOrderRequest(body, { store: requestedStore });
    if (!match.ok) return { reply: `cannot place: ${match.reason}`, text: body };
    if (typeof place !== "function") {
      return { reply: `order request ${match.request.id} matches this cart and total; run --place to submit`, text: body, match };
    }
    let done;
    try {
      done = await place(match);
    } catch (error) {
      return { reply: `cannot place: ${error.message}`, text: body };
    }
    return { reply: done.reply, text: done.text ?? body, match };
  }
  return { reply: "That was not a /shop, /cart or /place command.", text: body };
}

export { oneLine };
