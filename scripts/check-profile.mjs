//! Guard the synthetic media profile in CI.
//!
//! The profile job writes `profile-media --json` for one long sample; this checks
//! that the numbers are real and inside a deliberately loose smoke ceiling, then
//! adds a row to the job summary. It is not a performance budget: hosted runners
//! are too noisy for that, which is why the ceiling is seconds rather than
//! milliseconds.

import { appendFileSync, readFileSync } from "node:fs";

const file = process.argv[2] ?? "target/profile-media/long-720p-h264.json";
const ceiling = Number(process.argv[3] ?? 5);

const profile = JSON.parse(readFileSync(file, "utf8"));
const rows = [
  ["probe", profile.probe_seconds],
  ["seek p50", profile.seek_p50_seconds],
  ["seek p95", profile.seek_p95_seconds],
];

for (const [label, seconds] of rows) {
  if (!Number.isFinite(seconds) || seconds < 0) {
    throw new Error(`${label} is not a usable measurement: ${seconds}`);
  }
  if (seconds > ceiling) {
    throw new Error(`${label} took ${seconds}s, over the ${ceiling}s smoke ceiling`);
  }
}

const samples = Array.isArray(profile.samples) ? profile.samples.length : 0;
const row = `| ${file.split("/").pop()} | ${samples} | ${profile.probe_seconds.toFixed(2)}s | ${profile.seek_p50_seconds.toFixed(2)}s | ${profile.seek_p95_seconds.toFixed(2)}s |\n`;
if (process.env.GITHUB_STEP_SUMMARY) {
  appendFileSync(process.env.GITHUB_STEP_SUMMARY, row);
}
console.log(row.trim());
