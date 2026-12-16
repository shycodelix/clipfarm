/* ---------------------------------------------------------------------------
   The browser tool: model-written Python over CDP, in a worker process.

   Pattern adapted from browser-use/browser-harness (MIT): the agent writes
   Python, helpers (`goto`, `click`, `fill`, `js`, `screenshot`, `state`) are
   pre-imported on every call, and `state` persists across calls in the worker.
   The worker (`scripts/ava-cdp-worker.mjs`) owns one Chromium over the Chrome
   DevTools Protocol and executes the Python in a child with a timeout.

   This pure module holds the helper source, the CDP bridge (so the tests drive
   it with a fake `call`), the timeout wrapper and the output scrubber. No
   WebSocket, no child process, no file read here.
   --------------------------------------------------------------------------- */

import { scrubSecrets } from "./ava-secrets.js";

export const BROWSER_HELPER_NAMES = Object.freeze(["goto", "click", "fill", "js", "screenshot", "state"]);
export const BROWSER_PYTHON_TIMEOUT_MS = 30000;

/** The Python helper module written into the run folder. */
export const PYTHON_BROWSER_HELPERS = `"""Ava browser helpers over CDP.

MIT engine code; pattern adapted from browser-use/browser-harness (MIT).
goto, click, fill, js, screenshot and state are available on every call.
state persists across calls in the worker.
"""
import json
import os
import socket


def _rpc(op, **kwargs):
    port = int(os.environ["AVA_BROWSER_PORT"])
    timeout = float(os.environ.get("AVA_BROWSER_HELPER_TIMEOUT", "60"))
    with socket.create_connection(("127.0.0.1", port), timeout=timeout) as sock:
        sock.sendall((json.dumps({"op": op, **kwargs}) + "\\n").encode("utf-8"))
        data = b""
        while not data.endswith(b"\\n"):
            chunk = sock.recv(65536)
            if not chunk:
                break
            data += chunk
    reply = json.loads(data.decode("utf-8") or "{}")
    if not reply.get("ok"):
        raise RuntimeError(reply.get("error", "browser helper failed"))
    return reply.get("result")


def goto(url):
    """Navigate the page to url and return {url, readyState}."""
    return _rpc("goto", url=url)


def click(selector):
    """Click the first element matching selector."""
    return _rpc("click", selector=selector)


def fill(selector, text):
    """Fill an input matching selector with text and fire input/change."""
    return _rpc("fill", selector=selector, text=text)


def js(code):
    """Evaluate JavaScript in the page and return its value."""
    return _rpc("js", code=code)


def screenshot(path):
    """Save a PNG of the viewport to path."""
    return _rpc("screenshot", path=path)


def state(key=None, value=None):
    """Read or write state kept across calls. No key returns all state."""
    if key is None:
        return _rpc("state")
    if value is None:
        return _rpc("state", key=key)
    return _rpc("state", key=key, value=value)
`;

/** The script a worker writes: helpers then the model's code. */
export function buildPythonRun(code, { helpers = PYTHON_BROWSER_HELPERS } = {}) {
  return `${helpers}\n# --- model-written code ---\n${String(code ?? "")}\n`;
}

/** The tool description a model sees, so it knows what is pre-imported. */
export function browserToolPrompt() {
  return [
    "browser: run Python in a worker that drives a real Chromium over CDP.",
    "Pre-imported on every call: goto(url), click(selector), fill(selector, text), js(code), screenshot(path), state(key=None, value=None).",
    "state(...) persists across calls. Return values with print(...).",
  ].join(" ");
}

function withTimeout(promise, ms, label) {
  let timer;
  let settled = false;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      if (!settled) reject(new Error(`browser ${label} timed out after ${ms}ms`));
    }, ms);
  });
  return Promise.race([promise, timeout]).finally(() => {
    settled = true;
    clearTimeout(timer);
  });
}

/**
 * The CDP bridge: the worker's `call(method, params)` is injected. It keeps
 * one shared `state` map and answers the six helper ops.
 */
export function createCdpBridge({ call, state = {}, savePng = null } = {}) {
  if (typeof call !== "function") throw new Error("cdp bridge: call is required");
  const shared = state && typeof state === "object" ? state : {};

  const evalValue = async (expression) => {
    const reply = await call("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
    const result = reply?.result ?? reply;
    if (result?.exceptionDetails) {
      const text = result.exceptionDetails.exception?.description || result.exceptionDetails.text || "page threw";
      throw new Error(`page javascript failed: ${text}`);
    }
    return result?.result !== undefined ? result.result.value : result?.value;
  };

  const bridge = {
    /** One helper request from the Python side. Resolves to a JSON value. */
    async handle(request = {}) {
      const op = String(request.op || "");
      if (op === "goto") {
        const url = String(request.url || "").trim();
        if (!url) throw new Error("goto needs a url");
        await call("Page.navigate", { url });
        const ready = await evalValue("document.readyState").catch(() => "unknown");
        shared.url = url;
        return { url, readyState: ready };
      }
      if (op === "click") {
        const selector = String(request.selector || "");
        if (!selector) throw new Error("click needs a selector");
        const clicked = await evalValue(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) throw new Error("no element for ${selector.replace(/"/g, "'")}"); el.click(); return el.tagName || true; })()`);
        return { selector, clicked };
      }
      if (op === "fill") {
        const selector = String(request.selector || "");
        if (!selector) throw new Error("fill needs a selector");
        const text = String(request.text ?? "");
        await evalValue(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) throw new Error("no element for ${selector.replace(/"/g, "'")}"); el.focus && el.focus(); el.value = ${JSON.stringify(text)}; el.dispatchEvent(new Event("input", { bubbles: true })); el.dispatchEvent(new Event("change", { bubbles: true })); return true; })()`);
        return { selector, filled: true };
      }
      if (op === "js") {
        const code = String(request.code || "");
        if (!code.trim()) throw new Error("js needs code");
        const value = await evalValue(code);
        return { value };
      }
      if (op === "screenshot") {
        const path = String(request.path || "").trim();
        if (!path) throw new Error("screenshot needs a path");
        const shot = await call("Page.captureScreenshot", { format: "png" });
        const data = shot?.data ?? shot?.result?.data ?? "";
        if (!data) throw new Error("Page.captureScreenshot returned no image");
        if (typeof savePng === "function") await savePng(path, data);
        return { file: path, base64Length: data.length };
      }
      if (op === "state") {
        const key = request.key;
        const hasValue = Object.prototype.hasOwnProperty.call(request, "value");
        if (key === undefined || key === null) return { ...shared };
        if (!hasValue) return shared[key] === undefined ? null : shared[key];
        shared[key] = request.value;
        return { key, value: request.value };
      }
      throw new Error(`no browser helper op ${op}`);
    },
    snapshot() { return { ...shared }; },
  };
  return bridge;
}

/**
 * The tool the agent loop calls. `worker` is `{ run(code) }` — the separate
 * worker process — and returns `{ ok, stdout, stderr, state }`.
 */
export function createPythonBrowserTool({ worker, timeoutMs = BROWSER_PYTHON_TIMEOUT_MS, secrets = [] } = {}) {
  if (!worker || typeof worker.run !== "function") throw new Error("python browser tool: a worker is required");
  const limit = Math.max(1, Number(timeoutMs) || BROWSER_PYTHON_TIMEOUT_MS);
  const scrub = (text) => scrubSecrets(String(text ?? ""), secrets);
  return {
    name: "browser",
    description: browserToolPrompt(),
    async run(code) {
      const source = String(code ?? "");
      if (!source.trim()) return { ok: false, error: "browser run needs Python code", output: "" };
      try {
        const result = await withTimeout(Promise.resolve().then(() => worker.run(source)), limit, "python");
        const stdout = scrub(result?.stdout ?? "");
        const stderr = scrub(result?.stderr ?? "");
        const ok = result?.ok !== false && !result?.error;
        return {
          ok,
          output: stdout || stderr,
          stdout,
          stderr,
          state: result?.state && typeof result.state === "object" ? result.state : {},
          ...(result?.error ? { error: scrub(result.error) } : {}),
        };
      } catch (error) {
        return { ok: false, error: scrub(error?.message || error), output: scrub(error?.message || error) };
      }
    },
  };
}
