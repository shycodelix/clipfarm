/* ---------------------------------------------------------------------------
   @avante/jobs — resumable stage queues with checkpoints.

   The browser mirror of clipfarm's `jobs` module and `avante_runtime::jobs`:
   stages run in canonical order, each finished stage is a checkpoint with a
   duration, and a crash resumes after the last checkpoint instead of
   starting over. Persistence is injected (`load`/`save`) so a Worker, a
   Tauri backend and localStorage all satisfy the same shape.
   --------------------------------------------------------------------------- */

/** Canonical clipper stages, in order. */
export const STAGES = Object.freeze([
  "ingest",
  "audio",
  "transcribe",
  "score",
  "cut",
  "reframe",
  "captions",
  "loudness",
]);

/** Reasoning effort per stage (engine contract). */
export const EFFORT = Object.freeze({
  ingest: "minimal",
  audio: "low",
  transcribe: "low",
  score: "high",
  cut: "balanced",
  reframe: "balanced",
  captions: "low",
  loudness: "minimal",
  export: "minimal",
});

/** The first stage not yet in `done`, or null when the job is complete. */
export function nextStage(done) {
  const finished = new Set(done ?? []);
  return STAGES.find((stage) => !finished.has(stage)) ?? null;
}

/** Drop `stage` and everything after it (a changed input invalidates them). */
export function invalidateFrom(done, stage) {
  const at = STAGES.indexOf(stage);
  if (at === -1) return [...(done ?? [])];
  return STAGES.slice(0, at).filter((name) => (done ?? []).includes(name));
}

/** One checkpoint record, as written to the job file. */
export function checkpoint(stage, durationMs, { model, note, now = Date.now() } = {}) {
  return {
    stage,
    startedAt: new Date(now - durationMs).toISOString(),
    finishedAt: new Date(now).toISOString(),
    durationMs,
    model: model ?? null,
    note: note ?? null,
  };
}

/**
 * A resumable queue over injected persistence.
 * `save(records)` is awaited after every stage; `load()` seeds a resumed run.
 */
export function createJobQueue({ load, save, now = Date.now } = {}) {
  let records = [];
  const api = {
    async resume() {
      records = (typeof load === "function" ? await load() : []) ?? [];
      return api;
    },
    done() {
      return records.map((record) => record.stage);
    },
    next() {
      return nextStage(api.done());
    },
    isDone(stage) {
      return records.some((record) => record.stage === stage);
    },
    records() {
      return records.slice();
    },
    /** Run `stage` if not already checkpointed; returns the record. */
    async run(stage, work) {
      if (!STAGES.includes(stage)) throw new RangeError(`unknown stage ${String(stage)}`);
      const existing = records.find((record) => record.stage === stage);
      if (existing) return existing;
      const started = now();
      const note = await work();
      const record = checkpoint(stage, Math.max(0, now() - started), { note, now: now() });
      records = [...records.filter((entry) => entry.stage !== stage), record];
      if (typeof save === "function") await save(records.slice());
      return record;
    },
    /** Run every remaining stage in order. */
    async runAll(workByStage) {
      for (const stage of STAGES) {
        if (!api.isDone(stage) && typeof workByStage?.[stage] === "function") {
          await api.run(stage, workByStage[stage]);
        }
      }
      return api.records();
    },
    invalidate(stage) {
      const keep = new Set(invalidateFrom(api.done(), stage));
      records = records.filter((record) => keep.has(record.stage));
      return records.slice();
    },
  };
  return api;
}
