// R-013 clipfarm gates (#38, #40, #41) run without cargo: JSON presets and
// source-level checks on the paths that render and queue.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";

const read = (p) => readFileSync(p, "utf8");
const rust = read("crates/clipfarm-core/src/style_profile.rs");
const app = read("crates/clipfarm-app/src/app.rs");
const exportRs = read("crates/clipfarm-core/src/export.rs");
const model = read("crates/clipfarm-core/src/model.rs");

test("#38 three StyleProfile JSON presets match the schema keys and Rust values", () => {
  const files = ["high-retention-zoom", "gaming-highlights", "minimal-editorial"];
  for (const f of files) {
    const p = JSON.parse(read(`docs/presets/${f}.json`));
    for (const key of ["name", "cutEveryS", "ceilingS", "hookFirst", "hookCadenceS", "zoom", "captionWords", "musicDuckDb", "transition", "overlays"]) {
      assert.ok(key in p, `${f} ${key}`);
    }
    assert.ok(p.cutEveryS > 0 && p.ceilingS > 0 && p.ceilingS <= 75);
    assert.ok(typeof p.zoom.scale === "number" && p.zoom.scale >= 1 && p.zoom.scale <= 2);
    assert.ok(Number.isInteger(p.captionWords.chunk) && p.captionWords.safeZone);
    const block = rust.slice(rust.indexOf(`name: "${p.name}"`));
    assert.ok(rust.includes(`name: "${p.name}"`), `${p.name} exists in Rust`);
    assert.match(block, new RegExp(`cut_every_s: ${String(p.cutEveryS).replace(".", "\\.")}`));
    assert.match(block, new RegExp(`ceiling_s: ${String(p.ceilingS).replace(".", "\\.")}`));
    assert.match(block, new RegExp(`hook_first: ${p.hookFirst}`));
    assert.match(block, new RegExp(`zoom_scale: ${p.zoom.scale.toFixed(1).replace(".", "\\.")}`));
  }
  assert.ok(existsSync("docs/edit-plan-v1.schema.json"));
  assert.match(read("docs/EDIT-PLAN-v1.md"), /docs\/presets\//);
});

test("#40 export normalises loudness to -14 LUFS with bitrate and a frame rate", () => {
  assert.match(model, /YoutubeShorts \| Platform::TikTok \| Platform::InstagramReels => -14\.0/);
  assert.match(exportRs, /loudnorm=I=\{loudness_target\}:TP=-1\.5:LRA=11/);
  assert.match(exportRs, /fn bitrate\(self\) -> &'static str/);
  assert.match(exportRs, /"10M"/);
  assert.ok(/fps/.test(exportRs) || /fps/.test(read("crates/clipfarm-core/src/filter.rs")) || /pub fps: f64/.test(model));
  assert.match(model, /pub loudness_lufs: Option<f64>/);
});

test("#41 batch queue shows progress, a stop and a failure line", () => {
  assert.match(app, /JobEvent::Batch \{/);
  assert.match(app, /job\.fraction \* 100\.0/);
  assert.match(app, /theme::progress_bar\(ui, p, job\.fraction/);
  assert.match(app, /cancel::request\(\)/);
  assert.match(app, /JobEvent::Failed\(error\)/);
  assert.match(app, /Stopped after \{clips\}/);
  assert.match(app, /failure_category/);
});
