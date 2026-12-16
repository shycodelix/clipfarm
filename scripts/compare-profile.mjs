//! Compare two `clipfarm profile-media --json` runs.
//!
//! A hosted runner measures noise, so this only reports the delta between a
//! baseline and a candidate. `--enforce` (or the PROFILE_ENFORCE_TOLERANCE
//! environment variable, which sets the tolerance and turns on enforcing) is
//! the one way it can fail a build: opt in only once baselines are stable, and
//! never on a runner you have not baselined. The two profiles must describe the
//! same media, because comparing a 360p sample with a 720p one measures
//! nothing.

import { appendFileSync, readFileSync } from "node:fs";

const METRICS = [
  ["probe_seconds", "probe"],
  ["seek_p50_seconds", "seek p50"],
  ["seek_p95_seconds", "seek p95"],
];
const MEDIA = ["duration", "width", "height", "fps"];

const usage =
  "usage: node scripts/compare-profile.mjs <baseline.json> <candidate.json> " +
  "[--tolerance=25] [--enforce] [--json] [--allow-different-media]";

const argv = process.argv.slice(2);
const files = [];
let toleranceSetByFlag = false;
const options = {
  tolerance: 25,
  enforce: false,
  json: false,
  allowDifferentMedia: false,
};

for (let index = 0; index < argv.length; index += 1) {
  const arg = argv[index];
  if (arg === "--enforce") {
    options.enforce = true;
  } else if (arg === "--json") {
    options.json = true;
  } else if (arg === "--allow-different-media") {
    options.allowDifferentMedia = true;
  } else if (arg === "--tolerance" || arg.startsWith("--tolerance=")) {
    const value = arg.includes("=") ? arg.slice("--tolerance=".length) : argv[(index += 1)];
    options.tolerance = Number(value);
    toleranceSetByFlag = true;
    if (!Number.isFinite(options.tolerance) || options.tolerance < 0) {
      fail(`--tolerance needs a percentage, e.g. 25\n${usage}`);
    }
  } else if (arg.startsWith("--")) {
    fail(`Unknown option ${arg}\n${usage}`);
  } else {
    files.push(arg);
  }
}

// CI can turn the report into a gate without editing the workflow: set
// PROFILE_ENFORCE_TOLERANCE to a percentage. An explicit --tolerance wins.
if (process.env.PROFILE_ENFORCE_TOLERANCE && !options.enforce && !toleranceSetByFlag) {
  const fromEnv = Number(process.env.PROFILE_ENFORCE_TOLERANCE);
  if (!Number.isFinite(fromEnv) || fromEnv < 0) {
    fail("PROFILE_ENFORCE_TOLERANCE needs a percentage, e.g. 40");
  }
  options.tolerance = fromEnv;
  options.enforce = true;
}

if (files.length !== 2) {
  fail(usage);
}

const baseline = readProfile(files[0]);
const candidate = readProfile(files[1]);

const differences = MEDIA.filter((key) => baseline[key] !== candidate[key]);
if (differences.length > 0 && !options.allowDifferentMedia) {
  fail(
    `These profiles are different media (${differences.join(", ")} differ); ` +
      "pass --allow-different-media to compare them anyway.",
  );
}

const rows = METRICS.map(([key, label]) => {
  const before = baseline[key];
  const after = candidate[key];
  if (!Number.isFinite(before) || before < 0) {
    fail(`The baseline ${label} is not a usable measurement: ${before}`);
  }
  if (!Number.isFinite(after) || after < 0) {
    fail(`The candidate ${label} is not a usable measurement: ${after}`);
  }
  // A zero baseline has no percentage to give, so only the seconds are shown.
  const change = before > 0 ? ((after - before) / before) * 100 : null;
  return {
    metric: label,
    baseline_seconds: before,
    candidate_seconds: after,
    change_percent: change,
    over_tolerance: change !== null && change > options.tolerance,
  };
});

const over = rows.filter((row) => row.over_tolerance);

if (options.json) {
  const payload = {
    baseline: files[0],
    candidate: files[1],
    tolerance_percent: options.tolerance,
    different_media: differences,
    rows,
    over_tolerance: over.map((row) => row.metric),
  };
  console.log(JSON.stringify(payload, null, 2));
} else {
  console.log(`\n  Baseline  ${files[0]}`);
  console.log(`  Candidate ${files[1]}`);
  console.log(
    `  Tolerance ${options.tolerance}% slower, ` +
      `${options.enforce ? "enforced" : "reported only"}\n`,
  );
  for (const row of rows) {
    const change =
      row.change_percent === null
        ? "n/a"
        : `${row.change_percent >= 0 ? "+" : ""}${row.change_percent.toFixed(1)}%`;
    console.log(
      `  ${row.metric.padEnd(8)} ${row.baseline_seconds.toFixed(3)}s → ` +
        `${row.candidate_seconds.toFixed(3)}s  ${change}` +
        (row.over_tolerance ? "  over tolerance" : ""),
    );
  }
  console.log(
    over.length === 0
      ? `\n  Every metric is within ${options.tolerance}%.\n`
      : `\n  ${over.length} metric(s) more than ${options.tolerance}% slower: ` +
          `${over.map((row) => row.metric).join(", ")}.\n`,
  );
}

// Its own heading closes the profile table above, so the summary keeps both.
if (process.env.GITHUB_STEP_SUMMARY) {
  const percent = (row) =>
    row.change_percent === null ? "n/a" : `${row.change_percent.toFixed(1)}%`;
  const lines = [
    "",
    "### Repeat-run drift",
    "",
    "Two runs of the same sample on the same runner. Hosted runners are noisy, so this is reported, never enforced.",
    "",
    "| metric | baseline | candidate | change |",
    "| --- | --- | --- | --- |",
    ...rows.map(
      (row) =>
        `| ${row.metric} | ${row.baseline_seconds.toFixed(3)}s | ` +
        `${row.candidate_seconds.toFixed(3)}s | ${percent(row)} |`,
    ),
    "",
  ];
  appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${lines.join("\n")}\n`);
}

if (options.enforce && over.length > 0) {
  process.exitCode = 1;
}

function readProfile(file) {
  let text;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    fail(`Could not read ${file}: ${error.message}`);
  }
  try {
    return JSON.parse(text);
  } catch (error) {
    fail(`${file} is not JSON: ${error.message}`);
  }
}

function fail(message) {
  console.error(message);
  process.exit(2);
}
