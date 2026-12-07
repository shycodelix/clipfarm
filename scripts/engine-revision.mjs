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
 * GITHUB_TOKEN is used when it is present, so a scheduled run is not throttled,
 * and it is optional: the same answer comes from an anonymous read.
 */

const API = "https://api.github.com";
const ENGINE = "shycodelix/avante";
const WORKFLOW = "engine.yml";
const BRANCH = "master";
const TOKEN = (process.env.GITHUB_TOKEN || "").trim();
const JSON_OUT = process.argv.includes("--json");

async function request(path) {
  const response = await fetch(`${API}${path}`, {
    headers: {
      accept: "application/vnd.github+json",
      "x-github-api-version": "2022-11-28",
      ...(TOKEN ? { authorization: `Bearer ${TOKEN}` } : {}),
    },
  });
  const text = await response.text();
  if (!response.ok) {
    throw new Error(`${path} answered ${response.status}: ${text.trim().slice(0, 200)}`);
  }
  return JSON.parse(text);
}

const listing = await request(
  `/repos/${ENGINE}/actions/workflows/${WORKFLOW}/runs?branch=${BRANCH}&status=success&per_page=10`,
);

// `status=success` is the query, and the branch and the conclusion are read
// again here: a re-run, or a run from a side branch the query did not filter
// out, is not a revision a relock may move to.
const run = (listing.workflow_runs || []).find(
  (entry) =>
    entry.head_branch === BRANCH &&
    entry.status === "completed" &&
    entry.conclusion === "success" &&
    /^[0-9a-f]{40}$/.test(entry.head_sha || ""),
);

if (!run) {
  console.error(`No successful ${WORKFLOW} run on ${BRANCH} of ${ENGINE}; nothing to pin.`);
  process.exit(1);
}

if (JSON_OUT) {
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
  appendFileSync(output, `revision=${run.head_sha}\n`);
}
