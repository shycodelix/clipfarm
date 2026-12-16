import assert from "node:assert/strict";
import test from "node:test";

import { chooseRun } from "./engine-revision.mjs";

/* ---------------------------------------------------------------------------
 * The decision the scheduled relock makes, held to listings instead of the API.
 *
 * The revision a relock moves to lands in `Cargo.toml`, `Cargo.lock` and
 * `avante.manifest.json`, so every way a listing can hold the wrong run is a
 * case below; `chooseRun` is pure, so they need no network.
 * --------------------------------------------------------------------------- */

const sha = (fill) => String(fill).repeat(40).slice(0, 40);

const run = (overrides = {}) => ({
  head_branch: "master",
  head_sha: sha("a"),
  status: "completed",
  conclusion: "success",
  run_number: 58,
  html_url: "https://github.com/shycodelix/avante/actions/runs/1",
  ...overrides,
});

test("the newest successful run on master is the one that is chosen", () => {
  const chosen = chooseRun({ workflow_runs: [run(), run({ head_sha: sha("b"), run_number: 57 })] });
  assert.equal(chosen.head_sha, sha("a"));
  assert.equal(chosen.run_number, 58);
});

test("a run from a side branch is never chosen, even when the query returned it", () => {
  const chosen = chooseRun({
    workflow_runs: [run({ head_branch: "freebuff/repin" }), run({ head_sha: sha("c") })],
  });
  assert.equal(chosen.head_sha, sha("c"), "the side branch is skipped, not pinned");
});

test("a run that did not finish successfully is never chosen", () => {
  const chosen = chooseRun({
    workflow_runs: [
      run({ conclusion: "failure" }),
      run({ status: "in_progress", conclusion: null }),
      run({ head_sha: sha("d") }),
    ],
  });
  assert.equal(chosen.head_sha, sha("d"));
});

test("a sha that is not a full 40-character revision is never chosen", () => {
  for (const candidate of ["abc1234", "ABC" + sha("e").slice(3), "", null, undefined]) {
    assert.equal(chooseRun({ workflow_runs: [run({ head_sha: candidate })] }), null, `${candidate}`);
  }
});

test("a listing with nothing to pin answers null instead of a revision", () => {
  assert.equal(chooseRun({ workflow_runs: [] }), null);
  assert.equal(chooseRun({}), null);
  assert.equal(chooseRun(null), null);
  assert.equal(chooseRun({ workflow_runs: "not a list" }), null);
});
