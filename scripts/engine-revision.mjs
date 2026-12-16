#!/usr/bin/env node

/*
 * engine-revision — the newest engine revision whose own CI passed on master.
 *
 * A pin is a claim that a revision builds, so the claim may only be made about
 * a commit whose `Avante Engine` workflow already finished successfully on
 * `master`. Reading that from the public API is what lets the scheduled relock
 * move this repository's pin without a credential in another repository: a
 * cross-repository dispatch needs a token, a public read does not.
 *
 *   node scripts/engine-revision.mjs          print the revision
 *   node scripts/engine-revision.mjs --json   the run it chose, in full
 *
 * `chooseRun` is the whole decision and it is pure, so
 * `scripts/test-engine-revision.mjs` can hold it to a listing without a network
 * call. GITHUB_TOKEN is used when it is present, so a scheduled run is not
 * throttled, and it is optional: the same answer comes from an anonymous read.
 */

import { fileURLToPath } from "node:url";

const API = "https://api.github.com";
const ENGINE = "shycodelix/avante";
const WORKFLOW = "engine.yml";
const BRANCH = "master";

/**
 * The run whose `head_sha` the relock may pin, or null when the listing holds
 * none. `status=success` is the query; the branch, the conclusion and the shape
 * of the sha are read again here, because a re-run, or a run from a side branch
 * the query did not filter out, is not a revision to pin.
 */
export function chooseRun(listing, branch = BRANCH) {
  const runs = Array.isArray(listing?.workflow_runs) ? listing.workflow_runs : [];
  return (
    runs.find(
      (entry) =>
        entry.head_branch === branch &&
        entry.status === "completed" &&
        entry.conclusion === "success" &&
        /^[0-9a-f]{40}$/.test(entry.head_sha || ""),
    ) ?? null
  );
}

async function request(path, token) {
  const response = await fetch(`${API}${path}`, {
    headers: {
      accept: "application/vnd.github+json",
      "x-github-api-version": "2022-11-28",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
  });
  const text = await response.text();
  if (!response.ok) {
    throw new Error(`${path} answered ${response.status}: ${text.trim().slice(0, 200)}`);
  }
  return JSON.parse(text);
}

const isMain = process.argv[1] && process.argv[1] === fileURLToPath(import.meta.url);

if (isMain) {
  const token = (process.env.GITHUB_TOKEN || "").trim();
  const json = process.argv.includes("--json");

  const listing = await request(
    `/repos/${ENGINE}/actions/workflows/${WORKFLOW}/runs?branch=${BRANCH}&status=success&per_page=10`,
    token,
  );
  const run = chooseRun(listing);

  if (!run) {
    console.error(`No successful ${WORKFLOW} run on ${BRANCH} of ${ENGINE}; nothing to pin.`);
    process.exit(1);
  }

  if (json) {
    console.log(JSON.stringify({ revision: run.head_sha, run: run.html_url, number: run.run_number }, null, 2));
  } else {
    console.log(run.head_sha);
  }

  const summary = process.env.GITHUB_STEP_SUMMARY;
  if (summary) {
    const { appendFileSync } = await import("node:fs");
    try {
      appendFileSync(
        summary,
        [
          "## Engine revision",
          "",
          `- Revision: \`${run.head_sha}\``,
          `- Engine run: [#${run.run_number}](${run.html_url})`,
          `- Run started: ${run.run_started_at ?? "unknown"}`,
          "",
        ].join("\n"),
      );
    } catch {
      // A missing summary is a missing note, not a missing revision.
    }
  }

  const output = process.env.GITHUB_OUTPUT;
  if (output) {
    const { appendFileSync } = await import("node:fs");
    // The run that justified the pin travels with it, so a later summary can
    // show which green run a revision answers to without re-querying the API.
    appendFileSync(
      output,
      `revision=${run.head_sha}\nrun_url=${run.html_url ?? ""}\nrun_started_at=${run.run_started_at ?? ""}\n`,
    );
  }
}
