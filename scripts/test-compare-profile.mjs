import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("./compare-profile.mjs", import.meta.url));

const dir = await mkdtemp(path.join(os.tmpdir(), "clipfarm-profile-compare-"));
try {
  const baseline = await writeProfile("baseline.json", 1, 0.2, 0.3);
  const close = await writeProfile("close.json", 1.1, 0.22, 0.31);
  const slow = await writeProfile("slow.json", 2, 0.5, 0.9);
  const other = await writeProfile("other.json", 1, 0.2, 0.3, { duration: 120 });

  const within = run([baseline, close, "--tolerance=25", "--json"]);
  assert.equal(within.status, 0, `${within.stdout}\n${within.stderr}`);
  const withinValue = JSON.parse(within.stdout);
  assert.deepEqual(withinValue.over_tolerance, []);
  assert.equal(withinValue.rows[0].change_percent.toFixed(0), "10");

  // Without --enforce a large drift is reported, not fatal.
  const reported = run([baseline, slow, "--tolerance=25", "--json"]);
  assert.equal(reported.status, 0, `${reported.stdout}\n${reported.stderr}`);
  assert.deepEqual(JSON.parse(reported.stdout).over_tolerance, [
    "probe",
    "seek p50",
    "seek p95",
  ]);

  // --enforce is the only way this fails a build, and it still prints the rows.
  const enforced = run([baseline, slow, "--tolerance=25", "--enforce"]);
  assert.equal(enforced.status, 1, `${enforced.stdout}\n${enforced.stderr}`);
  assert.match(enforced.stdout, /3 metric\(s\) more than 25% slower/);

  // Different media is refused, because the numbers would measure nothing.
  const mismatch = run([baseline, other]);
  assert.equal(mismatch.status, 2);
  assert.match(mismatch.stderr, /different media \(duration\)/);

  const allowed = run([baseline, other, "--allow-different-media", "--json"]);
  assert.equal(allowed.status, 0, `${allowed.stdout}\n${allowed.stderr}`);
  assert.deepEqual(JSON.parse(allowed.stdout).different_media, ["duration"]);

  // A file that is not a profile fails loudly instead of printing nothing.
  const broken = path.join(dir, "broken.json");
  await writeFile(broken, "not json");
  const bad = run([baseline, broken]);
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /is not JSON/);

  const missing = run([baseline, path.join(dir, "absent.json")]);
  assert.equal(missing.status, 2);
  assert.match(missing.stderr, /Could not read/);

  const usage = run([baseline]);
  assert.equal(usage.status, 2);
  assert.match(usage.stderr, /usage: node scripts\/compare-profile\.mjs/);
} finally {
  await rm(dir, { recursive: true, force: true });
}

async function writeProfile(name, probe, p50, p95, extra = {}) {
  const file = path.join(dir, name);
  await writeFile(
    file,
    JSON.stringify(
      {
        input: name,
        duration: 90,
        width: 1280,
        height: 720,
        fps: 30,
        probe_seconds: probe,
        seek_p50_seconds: p50,
        seek_p95_seconds: p95,
        samples: [],
        ...extra,
      },
      null,
      2,
    ),
  );
  return file;
}

function run(args) {
  return spawnSync(process.execPath, [script, ...args], { encoding: "utf8" });
}
