/* rea — bounded, structured reasoning traces, from each lane's own reasoning
   fields, so token burn stays sane. Upstream `morluto/rea`, MIT; credited in
   THIRD_PARTY_NOTICES.md. A trace is capped in characters and turns; it is
   never the answer. */

export const REA_MAX_CHARS = 1200;
export const REA_TURNS = 8;

export const rea = {
  id: "rea",
  summary: "Keeps a bounded reasoning trace from the lane's own reasoning fields.",
  licence: "MIT",
  create({ maxChars = REA_MAX_CHARS, turns = REA_TURNS } = {}) {
    const trace = [];
    return {
      /** Record one turn's reasoning. An empty trace is not a fault. */
      trace({ lane = null, reasoning = "", answer = "" } = {}) {
        const text = String(reasoning || "").trim().slice(0, maxChars);
        if (!text) return { recorded: false, turns: trace.length };
        trace.push({ lane, text });
        while (trace.length > turns) trace.shift();
        return { recorded: true, turns: trace.length, answerKept: String(answer || "").length > 0 };
      },
      /** The trace as the prompt sees it: the last turns, joined. */
      view() {
        return trace.map((turn) => turn.text).join("\n--\n");
      },
      clear() {
        trace.length = 0;
      },
      get size() {
        return trace.length;
      },
    };
  },
};
