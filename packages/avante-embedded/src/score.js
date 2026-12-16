/* ---------------------------------------------------------------------------
   @avante/score — moment scoring through the engine router.

   Every model call goes through one resolver. Lane order: local-free first,
   then paid only when the balance is above the $0.25 reserve, escalating
   only after two QA failures. A credit error falls back to free; offline
   queues instead of failing. The resolved model and effort are recorded on
   every pick, exactly as clipfarm's job file records them.
   --------------------------------------------------------------------------- */

/** The paid-lane reserve in USD: paid models may spend only above this. */
export const PAID_RESERVE_USD = 0.25;

/** Reasoning effort per stage (engine contract). */
export const STAGE_EFFORT = Object.freeze({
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

/**
 * Resolve a model lane. `paid` is `{ model, balanceUsd }` or null;
 * `localModel` names the free lane (default `clipfarm-heuristic`).
 * Returns `{ lane, model, effort, reason }` — never throws.
 */
export function resolveModel({ stage = "score", effort, qaFailures = 0, online = true, paid = null, localModel } = {}) {
  const wanted = effort ?? STAGE_EFFORT[stage] ?? "balanced";
  const free = { lane: "local-free", model: localModel ?? "clipfarm-heuristic" };
  if (!online && qaFailures >= 2 && paid) {
    return {
      lane: "queued-offline",
      model: paid.model,
      effort: wanted,
      reason: "offline: paid escalation queued, local lane runs now",
    };
  }
  if (qaFailures >= 2 && paid) {
    if (paid.balanceUsd > PAID_RESERVE_USD) {
      return {
        lane: "paid",
        model: paid.model,
        effort: wanted,
        reason: `escalated after ${qaFailures} QA failures; balance $${paid.balanceUsd.toFixed(2)} above $${PAID_RESERVE_USD.toFixed(2)} reserve`,
      };
    }
    return {
      ...free,
      effort: wanted,
      reason: `paid lane withheld: balance $${paid.balanceUsd.toFixed(2)} is not above the $${PAID_RESERVE_USD.toFixed(2)} reserve`,
    };
  }
  return { ...free, effort: wanted, reason: "local lane first (engine lane order)" };
}

/** A credit error on the paid lane falls back to free — never fails the job. */
export function onCreditError(request, resolution) {
  return {
    ...resolveModel({ ...(request ?? {}), qaFailures: 0 }),
    reason: "credit error on paid lane; fell back to the free lane",
    previousLane: resolution?.lane ?? null,
  };
}

/**
 * Score one moment through the router and stamp the resolution on it.
 * `scoreWindow` is the deterministic table (media-compute); the router only
 * decides *which model* stands behind the pick and records why.
 */
export function scoreMoment(window, { scoreWindow, routerRequest = {}, record = true } = {}) {
  if (typeof scoreWindow !== "function") throw new TypeError("scoreMoment needs a scoreWindow function");
  const resolution = resolveModel({ stage: "score", ...routerRequest });
  const scored = scoreWindow(window);
  return record ? { ...scored, model: resolution } : scored;
}
