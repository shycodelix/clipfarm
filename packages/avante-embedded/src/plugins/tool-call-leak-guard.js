/* tool-call-leak-guard — catches a raw tool call, an unparsed JSON argument
   list, a chain-of-thought delimiter or a secret marker before it reaches a
   screen or Telegram. It re-prompts for a clean call, or formats a safe
   answer; it never prints the leak and calls it a reply. */

const PATTERNS = [
  { id: "tool-call", test: /<tool_call>|<tool_call\s|<\/tool_call>/i },
  { id: "function-call", test: /<function\s*=\s*[\w.]+>|<\/function>/i },
  { id: "json-args", test: /\{\s*"(?:name|tool|arguments)"\s*:\s*"[^"]*"\s*,\s*"(?:arguments|parameters)"\s*:/i },
  { id: "thinking", test: /<(?:thinking|thought|scratchpad|analysis)>|<\/thinking>/i },
  { id: "secret-marker", test: /\b(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{16,}|xox[baprs]-[A-Za-z0-9-]{10,})\b/ },
];

export const toolCallLeakGuard = {
  id: "tool-call-leak-guard",
  summary: "Stops a raw tool call, a JSON argument blob, a CoT delimiter or a secret from reaching a screen.",
  licence: "MIT",
  create() {
    return {
      /** What leaked, if anything. The text is never echoed in the finding. */
      guard({ text = "" } = {}) {
        const findings = PATTERNS.filter((pattern) => pattern.test.test(String(text))).map((pattern) => pattern.id);
        return { clean: findings.length === 0, findings };
      },
      /**
       * The safe answer. A secret is replaced where it sits; a leaked call is
       * not shown at all, because a caller that reads it may act on it.
       */
      sanitise({ text = "" } = {}) {
        let out = String(text);
        for (const pattern of PATTERNS) {
          if (pattern.id === "secret-marker") out = out.replace(new RegExp(pattern.test.source, "g"), "[redacted]");
        }
        const leaked = PATTERNS.some((pattern) => pattern.id !== "secret-marker" && pattern.test.test(out));
        return leaked ? { ok: false, reply: "The model returned a tool call instead of an answer. Ask again." } : { ok: true, reply: out };
      },
    };
  },
};
