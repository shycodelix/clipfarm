/* ---------------------------------------------------------------------------
   Store — the two helpers every append-only journal in `memory/` shares.

   A line is one event, a field is one value, and nothing is ever rewritten.
   `chats.js` and `projects.js` both read and write that shape, so it lives here
   once instead of twice.
   --------------------------------------------------------------------------- */

/** A value that is safe inside one JSON line: no carriage return, no newline. */
export function oneLine(value, what = "a value") {
  const text = String(value ?? "");
  if (/[\r\n]/.test(text)) throw new Error(`${what} must be one line`);
  return text;
}

/** Add one event line to the store, keeping the file newline-terminated. */
export function appendLine(text, line) {
  const body = String(text ?? "");
  return `${body && !body.endsWith("\n") ? `${body}\n` : body}${line}\n`;
}

/**
 * Every event of a store, in order. A line that is not JSON, or that has no
 * known kind, throws: a store with a bad line is a store to fix, not to guess at.
 */
export function replayLines(text, kinds, what) {
  const events = [];
  for (const line of String(text ?? "").split("\n")) {
    if (!line) continue;
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      throw new Error(`${what}: a line is not JSON`);
    }
    if (!kinds.includes(event.kind)) throw new Error(`${what}: a line has no known kind`);
    events.push(event);
  }
  return events;
}
