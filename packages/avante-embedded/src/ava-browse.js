/* ---------------------------------------------------------------------------
   Ava browse — her own headless browser, in her worker process.

   Playwright (Apache-2.0) drives a Chromium that belongs to this process.
   Nothing here depends on a desktop app, a window, or a chat being open:
   Ava can browse at 03:00 with everything shut.

   Every call carries a timeout. The page budget stops a run from wandering.
   Payment, sign-in and destructive pages are read-only: Ava reads them and
   reports, she never acts on them (click/type/eval refuse there).

   The page object is injected (`pageLike`), so a test drives the tool with a
   fake page and CI drives it with real Chromium. The real adapter is
   `createPlaywrightBrowser` in the worker; this module holds the policy.
   --------------------------------------------------------------------------- */

export const BROWSE_DEFAULT_TIMEOUT_MS = 15000;
export const BROWSE_DEFAULT_PAGE_BUDGET = 25;

/** URLs that look like payment, sign-in, or destructive actions. Read-only. */
const BLOCKED_ACTION = /\b(checkout|pay|payment|billing|sign[-_]?in|log[-_]?in|login|password|reset|delete|destroy|remove|transfer|wire|purchase|buy)\b/i;

/** Text that looks like a payment/sign-in/destructive page even on a benign URL. */
const BLOCKED_TEXT = /\b(credit card|card number|cvv|expiry|sign in to|log in to|confirm (payment|purchase|deletion)|delete (account|permanently)|pay now|place (your )?order)\b/i;

export function isReadOnlyUrl(url) {
  return BLOCKED_ACTION.test(String(url || ""));
}

export function isReadOnlyPage({ url = "", title = "", text = "" } = {}) {
  if (isReadOnlyUrl(url)) return true;
  return BLOCKED_TEXT.test(`${title} ${text}`.slice(0, 4000));
}

function withTimeout(promise, ms, label) {
  let timer;
  let settled = false;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      if (!settled) reject(new Error(`browse ${label} timed out after ${ms}ms`));
    }, ms);
  });
  return Promise.race([promise, timeout]).finally(() => { settled = true; clearTimeout(timer); });
}

/**
 * One browser session over one page.
 *
 * `pageLike` is the small surface the tool needs:
 *   goto(url), title(), text(), links(), click(selector), type(selector, text),
 *   screenshot(path), eval(js)
 * A real Playwright page satisfies it through the adapter in the worker.
 */
export function createBrowseTool({ pageLike, timeoutMs = BROWSE_DEFAULT_TIMEOUT_MS, pageBudget = BROWSE_DEFAULT_PAGE_BUDGET } = {}) {
  if (!pageLike) throw new Error("browse: a pageLike is required");
  let pagesRead = 0;
  let lastReadOnly = false;
  let lastUrl = "";

  const budgetExceeded = () => pagesRead >= pageBudget;
  const refuse = (verb) => {
    throw new Error(`browse: ${verb} refused on a payment, sign-in or destructive page — read-only there (Ava reads and reports, never acts)`);
  };

  return {
    get pagesRead() { return pagesRead; },
    get readOnly() { return lastReadOnly; },

    async open(url, { timeout = timeoutMs } = {}) {
      const target = String(url || "").trim();
      if (!target) throw new Error("browse open: a url is required");
      if (budgetExceeded()) throw new Error(`browse: page budget of ${pageBudget} reached — stop and report what was read`);
      await withTimeout(pageLike.goto(target), timeout, `open ${target}`);
      pagesRead += 1;
      lastUrl = pageLike.url ? pageLike.url() : target;
      const text = await withTimeout(pageLike.text(), timeout, "open text").catch(() => "");
      const title = await withTimeout(pageLike.title(), timeout, "open title").catch(() => "");
      lastReadOnly = isReadOnlyPage({ url: lastUrl, title, text });
      return { url: lastUrl, title, readOnly: lastReadOnly, pagesRead };
    },

    async read({ timeout = timeoutMs } = {}) {
      const [title, text, links] = await Promise.all([
        withTimeout(pageLike.title(), timeout, "read title"),
        withTimeout(pageLike.text(), timeout, "read text"),
        withTimeout(pageLike.links(), timeout, "read links"),
      ]);
      lastReadOnly = isReadOnlyPage({ url: lastUrl, title, text });
      return { url: lastUrl, title, text: String(text || "").slice(0, 20000), links: Array.isArray(links) ? links : [], readOnly: lastReadOnly };
    },

    async click(selector, { timeout = timeoutMs } = {}) {
      if (lastReadOnly) refuse("click");
      if (!selector) throw new Error("browse click: a selector is required");
      await withTimeout(pageLike.click(selector), timeout, `click ${selector}`);
      return { clicked: selector };
    },

    async type(selector, text, { timeout = timeoutMs } = {}) {
      if (lastReadOnly) refuse("type");
      if (!selector) throw new Error("browse type: a selector is required");
      await withTimeout(pageLike.type(selector, String(text ?? "")), timeout, `type ${selector}`);
      return { typed: selector };
    },

    async screenshot(path, { timeout = timeoutMs } = {}) {
      if (!path) throw new Error("browse screenshot: a path is required");
      await withTimeout(pageLike.screenshot(path), timeout, "screenshot");
      return { file: path };
    },

    /** Read-only page state. `js` runs in the page; mutations are refused by policy text. */
    async eval(js, { timeout = timeoutMs } = {}) {
      if (lastReadOnly) refuse("eval");
      const code = String(js || "");
      if (/\.(click|submit|remove|delete)\s*\(|innerHTML\s*=|document\.write|location\s*=/.test(code)) {
        throw new Error("browse eval is read-only page state: no clicks, submits, writes or navigation");
      }
      if (!code.trim()) throw new Error("browse eval: js is required");
      const value = await withTimeout(pageLike.eval(code), timeout, "eval");
      return { value };
    },
  };
}

/** The absorb half: what a read page taught, as one knowledge note. */
export function knowledgeNote({ url = "", title = "", text = "", read = null, date = "" } = {}) {
  const source = String(url || read?.url || "");
  if (!source) throw new Error("knowledgeNote: a source url is required");
  const body = String(text || read?.text || "").replace(/\s+/g, " ").trim().slice(0, 4000);
  return {
    kind: "knowledge-note",
    source,
    title: String(title || read?.title || ""),
    date: String(date || new Date().toISOString().slice(0, 10)),
    text: body,
    readOnly: Boolean(read?.readOnly),
  };
}
