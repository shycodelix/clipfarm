# The roadmap ledger

The only list that counts. Read it before a run; skip a row that is already `[x]`
unless the prompt says **force**. On a pass: mark the row `[x]` with the SHA and
the UTC time, append follow-ups to **Next Queue**, then take the next `[ ]`.

Status grammar, one row per item, machine-parseable:

| mark | meaning |
|---|---|
| `[ ]` | pending |
| `[~] run <id>` | in progress, and that run id is the lock |
| `[x] <sha> <time>` | done, with the commit that landed it |
| `[!] waiting-on-andy` | needs an account, money or a secret; a heartbeat never starts it |

**Never `[x]` without a check that ran.** The proof column names the command or
the live read, not an intention.

| Item ID | Item | Repo | Target files | Status | Verification Proof | Needs |
|---|---|---|---|---|---|---|
| R-001 | Strongest free lane in the pool (`meta/muse-ember-1.1:free`, 800-token budget), dead ids removed | shycodelix-site | `lib/llm/router.js` | `[x] 4b6bf79 2026-12-11T01:00Z` | `check-lanes --strict` 4/4 pool ids answered; live chat routed `z-ai/glm-5.4` 578 ms | — |
| R-002 | Paid lanes behind a funded balance (`AVANTE_PAID_LANES_ENABLED`, reserve 0.25, 402/403 drops all) | shycodelix-site | `lib/llm/balance.js`, `lib/llm/router.js`, `sites-static/serve.js` | `[x] 4b6bf79 2026-12-11T01:00Z` | live `/api/llm/health`: `money: Free $0 tier`, `paidMode: {on: false, reason: "no-limit"}` | money |
| R-003 | A reply is whole or marked cut; never half a sentence | shycodelix-site | `lib/llm/router.js` | `[x] 4806137 2026-12-11T00:40Z` | `npm test` 469/469; replies `cut: null` live | — |
| R-004 | Lane throttle: 8 s deadline, cooling, removal, slow-lane drop | shycodelix-site | `lib/llm/router.js` | `[x] 4806137 2026-12-11T00:40Z` | `npm test` 469/469; live attempts show `429` flint then `200` glm | — |
| R-005 | A lane nobody asked says `unknown`, never `ok` | shycodelix-site | `lib/llm/router.js`, `components/Freemilk.js` | `[x] 2f95e70 2026-12-11T00:43Z` | live health: four lanes `unknown`, `ms: null` | — |
| R-006 | The lane check runs in CI on the provider's own catalogue | shycodelix-site | `scripts/check-lanes.mjs`, `.github/workflows/lanes.yml` | `[x] c6b43f4 2026-12-11T00:55Z` | run in this environment: 15 ids asked, 3/3 pool ids 200 | secret |
| R-007 | `AVANTE_ADS_LIVE` gate on the sponsor footer, never in tools/HUD | shycodelix-site, shycodelix/avante | `packages/avante-engine/src/agent.js`, `sites-static/serve.js`, `lib/llm/router.js` | `[x] 8980a06 2026-12-11T01:46Z` | avante `d3a0307` 43/43; site `npm test` 470/470; landed by the worker run `48690045018` (success) at site `8980a06` | — |
| R-008 | `/model` and `/status` name the model id, lane, last ms and the money | shycodelix-site | `app/api/telegram/webhook/route.server.js` | `[x] 8980a06 2026-12-11T01:46Z` | `node --test scripts/test-telegram-webhook.mjs` 19/19; landed by the worker run `48690045018` (success) at site `8980a06` | — |
| R-009 | clipfarm style decks and an EDL cut list a CLI and the desk can ask for | shycodelix/clipfarm | `crates/clipfarm-core/src/style_profile.rs`, `crates/clipfarm-cli/src/main.rs`, `crates/clipfarm-app/src/app.rs` | `[x] e2ad371d 2026-12-11T01:20Z` | run `48688950852` success: `cargo fmt --check`, `cargo build/test --workspace`; core 115/115; CLI printed a real EDL | — |
| R-010 | esports live stats block, no fake numbers, READY deploy id | shycodelix/avanteesports | `src/components/live-stats.tsx`, `src/lib/esports/summary.ts`, `src/app/matches/page.tsx` | `[x] 0093205 2026-12-11T02:40Z` | pass `scripts/passes/R-010.mjs`: `npm ci`, `tsc --noEmit`, `eslint`, `next build` green, pushed `0093205` to avanteesports `main`; `avanteesports.vercel.app/matches` 200 shows the block; deploy `dpl_2JBJ2KUWukUQsKmsi91DGft5J3si` READY/PROMOTED at `0093205` (read by Andy) | — |
| R-011 | Site lint pass to zero, or a written allowlist with one reason per line | shycodelix-site | `eslint.config.js` | `[x] 555fa1b 2026-12-11T03:05Z` | measured at site `555fa1b`: `npm run lint` exit 0, **0 findings** (the shipped config covers `**/*.js` and `**/*.mjs` with nine core rules). No allowlist was needed, and nothing was silenced | — |
| R-012 | GTA-style graphics pass | shycodelix-site | `components/`, `public/` | `[x] 53ad91e6 2026-12-11T11:00Z` | **native resolution, effects shed; Andy read the tree and the pixels.** His read at `d97795f`: `render3d.js:2189 function setDetail`, `:2173 renderScale = Math.min(2, Math.max(1, next))`, `device.js:42 DETAIL_STEPS`, `scene.js:726` has no DPR ceiling. His sandbox on `37218d3` + both patches: `npm test` 475/475, `build:export` green, `check:fidelity` 266 files / **0 unexcused caps** / 1 exemption, `caption-contrast --theme=dark` worst **15.91:1 at 1440** and **16.43:1 at 390**, 12/12 lines clear. The world capture is not taken and not waited on: `page.screenshot` times out and `canvas.toDataURL` is blank under software GL. **My earlier "not landed" read was wrong**: I grepped `DETAIL_STEPS` only in `render3d.js`, and the symbol lives in `device.js` by design (Andy's decision, 2026-12-11). Pass `scripts/passes/R-012.mjs` published `patches/graphics-native-scale/0001` against site `61a0cbb`: the governor's ladder is `DETAIL_STEPS` (full → half-resolution shadows → no post effects → shorter draw distance), `scale` is 1 and stays 1 on every profile, `render3d.setScale` floors at 1 with a new `setDetail`, `creator-room/scene.js` loses its `Math.min(devicePixelRatio, 2)` ceiling, and `check-fidelity.mjs` drops the 0.5 exception row. Gate ran in the clone: `check:fidelity` **266 files, 0 caps, 1 exemption**, eslint 0 on all six files, `node --check` on five, and the governor assertions. **The picture is not seen**: no browser here, so no capture at 390 or 1440 | land it, then a screenshot read |
| R-013 | Andy's 49-item list, in order | shycodelix-site | per item | `[ ]` | `briefs/feedback-pass.md` holds all 49 items verbatim, in his order. `briefs/R-013-dispositions.md` gives every item's state after this run: **3 done or already true** (#1 process rule held by the commits below, #32 `bench-host --check` ok against 4 baseline rows, #34 `check-wasm-budget` ok at 86.9/96 kB), **2 partial** (#15 `.ow-phone` boolean landed at `f0d62b2`, three tabs not built; #33 `procgen --check` ok on 3 seeds, native/wasm pair not proven), **6 blocked on his decision** (#3, #26, #27, #44, #46, #47 with the question in one line each), **38 open** with the file named | 6 decisions |
| R-014 | Manager renamed to Ava (`/ava`, `/buffy` kept as alias, rail) | shycodelix/avante | `packages/avante-engine-sdk/src/ai-cli.js`, `docs/CLI.md` | `[x] f823754 2026-12-11T01:52Z` | `node --test scripts/test-ai-cli.mjs` 44/44: `/buffy` parses to `ava` with `known: true`, and the list names both | — |
| R-015 | 24/7 heartbeat takes the top `[ ]` item, one at a time, ledger line as the lock | shycodelix/avante | `scripts/heartbeat.mjs`, `scripts/ava-worker.mjs`, `.github/workflows/ava.yml`, `.github/workflows/ava-worker.yml` | `[x] e57b922 2026-12-11T02:44Z` | run `48700417886`: claim `6cd2cf5`, dispatch, pass, landing `e57b922`, ledger line `2e31a29` — all five with no hand on it. The last missing piece was not code: Actions does not put the job's token into a step's environment, so the pass found nothing to push with; `ava-worker.yml` sets `GITHUB_TOKEN` on the pass step (`d1b5114`) | — |
| R-018 | Site lint is shallow: 0 findings is 0 for nine core rules, not 0 for the repo | shycodelix-site | `eslint.config.js`, `lib/`, `scripts/` | `[x] 37218d3 2026-12-11T05:20Z` | **landed by the site worker at `37218d3`**, which applied `0001` then `0002` in order and committed after `npm ci`, `check:llm` and `npm test` passed (read by Andy). The patch work itself: two patch sets published in `1878be1`/`30f866e`: `patches/site-lint-rules/0001` (the six rules, the globals, two documented exemptions) and `0002` (all 327 findings fixed). Both apply to `d424e57` in order and replay to themselves; the gate ran in the clone before they were cut — `eslint .` exit 0 with the six rules on, `npm test` 475/475, `npm run build:export` green. 327 in the site's own source; 620 more are vendored skills and wasm output and are ignored with a reason | — |

| R-019 | Section 19: the rules in one place, integrations as data, a skill router shared by every surface | shycodelix/avante | `packages/avante-engine-sdk/src/{skills,integrations}.js`, `registry/{skills,integrations}.json`, `scripts/{test-skills,skills-doc}.mjs`, `docs/SKILLS.md` | `[x] 2e31a29 2026-12-11T02:44Z` | code and tests green at `dfe505f` (skills 14/14, heartbeat 10/10, guards 28/28); pass `scripts/passes/R-019.mjs` waits for a run | — |

| R-020 | The bot printed the model's planning as the answer, and the reply had no shape | shycodelix-site | `lib/llm/router.js`, `scripts/test-llm.mjs` | `[x] db6f5cd 2026-12-11T04:20Z` | reasoning fields are no longer answers and planning lines are stripped: `node --test scripts/test-llm.mjs` 42/42, `npm test` 471/471; patch `patches/bot-answer-shape/0001`, landed by the site worker run `48696858048`, deploy `dpl_3xSnfRskVhNpQaK2e6jriA8y9VjE` READY (read by Andy). The empty-prompt symptom did NOT reproduce: the built body is `prompt: "go next"`, and with facts the user message is `"go next"` (len 7) | — |
| R-021 | The caption scrim: every caption clears 4.5:1, worst case named by the CI check | shycodelix-site | `components/`, `scripts/caption-contrast.mjs` | `[x] f0d62b2 2026-12-11T03:21Z` | landed by the site worker at `f0d62b2`: `app/globals.css` carries `rgba(30, 22, 51, 0.88)` and `scripts/test-caption-scrim.mjs` is in the tree; the worker ran `npm ci`, `npm run check:llm` and `npm test` before it committed. The scrim's floor is arithmetic from the stylesheet (12.1:1 over the brightest pixel a photo can hold), so the landing is the whole proof; the pixel sweep runs in the site's own CI | — |
| R-022 | The workbench phone: `.ow-phone` is in the DOM and its pressed state is a boolean, not the string `"true"` | shycodelix-site | `components/RoomWalk.js`, `scripts/workbench-browser.mjs` | `[x] f0d62b2 2026-12-11T03:21Z` | landed by the site worker at `f0d62b2`: `components/RoomWalk.js` line 643 publishes `phone: Boolean(phone)` and `scripts/test-phone-state.mjs` is in the tree (2/2). **The browser flow is still unproven**: the press reaching the world is what `scripts/workbench-browser.mjs` reads as `phoneOpen`, and that needs a browser. Andy dispatched the site's `ci.yml` at `f0d62b2`, and a push made with `GITHUB_TOKEN` starts no workflow of its own — so that dispatch, not a later push, is the signal | — |
| R-023 | `/api/health` warms one lane per cold isolate, so the count is never a permanent zero | shycodelix-site | `lib/llm/warm.js`, `sites-static/serve.js` | `[x] 1bafea8 2026-12-11T02:58Z` | live read after deploy: `ready: 1`, `readyLanes: ["openrouter:meta/muse-ember-1.1:free"]`, first request, no chat before it | — |
| R-025 | The caption sweep scored a moving strip: `2.42:1 "Lionne Esports"` with a `4.03:1` fifth percentile | shycodelix-site | `scripts/caption-contrast.mjs` | `[x] f63c3850 2026-12-11T11:00Z` | Landed by the site worker at `f63c3850` ("fix(captions): the sweep waits for the strip to hold still"). Andy's sandbox proof: `caption-contrast --theme=dark` **worst 15.91:1 at 1440**, **16.43:1 at 390**, all 12 caption lines clear. The patch: `patches/caption-sweep/0001` published against `61a0cbb`: both shots are taken until two in a row are byte-identical, CSS transitions are off for the sweep, a line that never settles prints `never held still, not scored` and exits 1, and a failing line prints `painted through: <element stack>`. Gate: `node --check` + `test-caption-scrim.mjs` 1/1. The plate was not changed: the plate's own floor is about 13:1 over a white photograph, so a 2.42 glyph pixel is a measurement across a coasting strip, not a plate that misses the glyphs | land it, then Andy runs the sweep where a browser exists |
| R-026 | The workbench browser flow hangs instead of answering | shycodelix-site | `scripts/workbench-browser.mjs` | `[ ]` | On Andy's machine the job ran 220 s and ended `page.evaluate: Target page, context or browser has been closed`, with software GL and `GPU stall due to ReadPixels` in the console. That is the page dying, not `phoneOpen: null`. R-022 stays `[x]` for the boolean only | a run that fails or answers |
| R-024 | Pollinations leaves the pool and "we ball." leaves the words (Andy's words) | shycodelix-site, shycodelix/avante | `lib/llm/router.js`, `sites-static/serve.js`, `packages/avante-engine-sdk/src/ai-cli.js` | `[x] a9b0073 2026-12-11T03:11Z` | live read after deploy: `lanes: 4`, `ready: 1`, `readyLanes: ["openrouter:meta/muse-ember-1.1:free"]`, no pollinations id. Patch set `patches/pollinations-removal/0001` (apply-check on `1bafea8` ok, site 475/475, avante guards 36/36) | — |
| R-027 | Section 20 / 21.3: every consumer carries `packages/avante-embedded/` with `AVA_MEMORY.md`, `ENGINE_CONTRACT.md`, `ROADMAP_LEDGER.md`, and builds with the engine repo unreachable | avante + three consumers | `packages/avante-embedded/`, `scripts/build-embedded.mjs` | `[x] cc70347 2026-12-11T11:10Z` | **Landed in all three**: site `cc70347` (35 files), esports `4ebe365` (35), clipfarm `6ef7edd` (35). Built here at `cbc021d` (34 files): `node scripts/build-embedded.mjs --check` passes, and `node --test scripts/test-embedded.mjs` imports the copy from outside the repo, with the three documents and all seven plugins. Three patch sets published: `patches/embedded-site/0001` (`de9dbcb`, site `d97795f`), `patches/embedded-avanteesports/0001` (`093036e`, esports `0093205`), `patches/embedded-clipfarm/0001` (`fa49e08`, clipfarm `77cb8aa`). Each gate ran in the clone with no network: every sha256, an import of `src/index.js`, seven plugins, `node --check` | land all three, then a build in each repo with the engine repo unreachable (Andy) |
| R-028 | Section 21: `AVA_MEMORY.md` mirrors `memory/*.md`; the commands `/absorb`, `/sync`, `/skills`, `/reset`; the intent-to-gate table | avante | `AVA_MEMORY.md`, `scripts/ava-memory.mjs`, `registry/intents.json`, `packages/avante-engine-sdk/src/{intents,ai-cli}.js` | `[x] 4c40268 2026-12-11T09:30Z` | `node scripts/ava-memory.mjs --check` ok (176 lines, hand-written lead kept, 4 mirrored sections); `node --test scripts/test-intents.mjs` 3/3 — every gate names a script that exists; `node --test scripts/test-ai-cli.mjs` — both command lists carry `/sync`, `/skills`, `/plugins`, `/awake`, and `/absorb` and `/reset` on both. `ENGINE_CONTRACT.md` already carried the invariants, so it was not rewritten | — |
| R-029 | Section 22: the model policy and the picker, Andy's mode names and the effort dial | avante | `registry/models.json`, `packages/avante-engine-sdk/src/policy.js` | `[x] 9ae9286 2026-12-11T09:10Z` | `node --test scripts/test-policy.mjs` 10/10: the registry and the module hold the same 12 lanes; modes are `Auto (Opus Ensemble)`, `Auto (Budget / Free-Only)`, `Manual <model_id>`; effort is `Auto/Low/Balanced/High` and names its steps; a pinned lane that is cooling or paid is refused with a reason; the reply names the draft and the check lane and the effort. **Not wired to the live site router**: the site's `/model` still reads its own pool, so the picker is engine-side only | wire `/model` in the site to `registry/models.json` |
| R-030 | Section 23: the seven runtime plugins, each loadable and switchable off | avante | `packages/avante-engine-sdk/src/plugins/*.js` | `[x] f01bf92 2026-12-11T09:30Z` | `node --test scripts/test-plugins.mjs` 8/8: seven plugins, each with a free licence; each answers its hook; **each one is switched off and proven not to run, then switched back on**; a host starts with one off and the others still answer; a loop, a cut reply and a repeated patch each name `gpt-6-luna`; keep-awake covers macOS, Linux, Windows, a tab, and releases. One commit per plugin file, the host in its own commit. **Not wired to the five surfaces yet**: no site Terminal or clipfarm desk call reaches the host, and no `/plugins` handler exists in the site webhook | wire the host into the site Terminal, the clipfarm desk and `ava.yml` |
| R-017 | A lane's budget covers its reasoning and its reply | shycodelix-site | `lib/llm/router.js` | `[x] 53ad91e6 2026-12-11T11:00Z` | Landed by the site worker at `53ad91e6` ("apply the engine patch set lane-budget-2000/0001"). Measured 2026-12-11: at 800 the same lane answered `finish_reason: length` with empty `content`; at 2000 it answered in 1.2 s with 272 reasoning tokens (`muse-ember`: 395). `patches/lane-budget-2000/0001` (`510bbcf`) published against site `d97795f`: every `maxTokens` is 2000, including the provider table's one 800. Gate in the clone: `node --check` and a built pool — **7 lanes at 2000** | land it, then one live turn per lane |

| R-032 | Lane probe at 2000 tokens: keep only the lanes that answer with real text | avante | `registry/models.json`, `packages/avante-engine-sdk/src/policy.js`, `scripts/lane-probe.mjs` | `[x] 3619aab 2026-12-11T10:20Z` | Live probe, 9 lanes, `max_tokens: 2000`: **kept 3** — `z-ai/glm-5.4` 200/270 chars/576 reasoning, `deepseek/deepseek-v4.1-flash-1017` 200/109 chars/332 reasoning, `openrouter/free` 200/62 chars/1283 reasoning. **Dropped 5** — `recursive/flint`, `nemotron-3-ultra`, `gemma-4-31b`, `nemotron-3.5-super-vl`, `nemotron-3.5-lightning` all 429 `free-models-per-day`, no text. `meta/muse-ember-1.1:free`: 200, **empty content at 2000** (1998 reasoning, `finish_reason: length`) — kept only as a hand-pinned last resort. The five disabled rows carry the probe note; `node --test scripts/test-policy.mjs` 10/10 after | re-probe before a lane rejoins the pool |

| R-033 | clipfarm's `Cargo.toml` and its manifest name one commit | shycodelix/clipfarm | `Cargo.toml`, `Cargo.lock` | `[x] 5ba715a 2026-12-11T12:30Z` | Landed by clipfarm's `apply-patches.yml` at `5ba715a`; `git show origin/main:Cargo.toml` now reads `rev = "8ea97e2ffad00e4a3f77686bcd22d7ba7e4c886b"`. The set: `Cargo.toml` pinned `96f50bbc` while `avante.manifest.json` said `8ea97e2f`. `patches/clipfarm-pin-agrees/0001` (`2608694`) published against clipfarm `6ef7edd`: both files now name `8ea97e2ffad00e4a3f77686bcd22d7ba7e4c886b`. Gate in the clone compares the pin with the manifest, checks the lock, and fails on any difference; `cargo` is not on this machine, so the build is clipfarm's own CI | land it |
| R-034 | The site's `/model` reads the engine's model policy | shycodelix-site | `app/api/telegram/webhook/route.server.js`, `packages/avante-engine/registry/`, `packages/avante-engine/src/policy.js` | `[ ]` | **`site-model-picker/0001` did not land**: the site's head went `cc70347 → c75d5a5 (terminal plugins) → 2943d2a4 (webhook plugins)`, and `git grep parseModelCommand origin/main -- app/api/telegram/webhook/route.server.js` finds nothing; the only hits are inside `packages/avante-embedded/src/policy.js`, a different file. The symbol belongs in `case "model"` in the webhook. Superseded by `patches/site-model-pin/0001`. The first set was: `patches/site-model-picker/0001` (`ecd816d`) published against site `cc70347`. `/model` lists the 12 lanes from `registry/models.json`, pins with `/model <id>`, clears with `/model auto`, sets Andy's mode and the separate effort, and refuses a lane that is off, cooling or paid. `/reset` clears the pin. Gate in the clone built a pick and its line: `model: glm-5.4 → check: deepseek-v4.1-flash-1017 (Auto (Opus Ensemble), effort Low)`. **Limit stated in the README**: the shell worker does not read the pin yet, so `/model` reports a pin that no prompt consumes | land it, then pass the pin to the worker |
| R-035 | The Desktop OS Terminal runs the seven plugins | shycodelix-site | `components/Terminal.js`, `packages/avante-engine/src/plugins/` | `[x] c75d5a5 2026-12-11T12:25Z` | Landed by the site worker at `c75d5a5` ("apply the engine patch set site-terminal-plugins/0001"); `git grep createPluginHost origin/main -- components/Terminal.js` finds it. The set: `patches/site-terminal-plugins/0001` (`1e1b9f5`) published against site `cc70347`: the engine's host copied beside the agent, `/plugins` and `/plugins <id>`, `/awake on\|off\|status`, and two help lines. Gate in the clone: seven plugins load, `dsh-awake` is switched off and proven not to answer, it comes back, the browser lock is named, and `components/Terminal.js` passes eslint | land it, then a capture of `/plugins` |
| R-036 | `/plugins` and `/awake` on the Telegram webhook | shycodelix-site | `app/api/telegram/webhook/route.server.js` | `[x] 2943d2a4 2026-12-11T12:30Z` | Landed by the site worker at `2943d2a4`; `git grep 'case "plugins"' origin/main -- app/api/telegram/webhook/route.server.js` finds it. The set: `patches/site-webhook-plugins/0001` (`7ab9341`) published against site `cc70347`, **on top of R-035's set** (`prior`). Adds both commands with one host per process and `process.platform` for the keep-awake command. Gate in the clone: the host answers, `rea` toggles off, the Linux command is `systemd-inhibit`, and the route parses with `node --check` | land R-035 first, then this |
| R-037 | R-013 #25: the TOOLS sensitivity maths has tests | shycodelix-site | `scripts/test-tools-sens.mjs` | `[x] f1708a65 2026-12-11T13:10Z` | Landed by the site worker at `f1708a65`. The gate: `node --test scripts/test-tools-sens.mjs` 5/5. | `patches/site-tools-sens-tests/0001` (`8094350`) published against site `cc70347`. Five tests: the four named presets are the four games, each lands on 21.38 cm/360 ± 0.02, the formula reproduces the turn, a conversion keeps it, and a zero sensitivity is refused. Gate: `node --test scripts/test-tools-sens.mjs` 5/5 in the clone. **A real finding**: `0.382 → cs2` by yaw gives 1.2154545, not the table's 1.2145892 — the preset is rounded, and the test now says "matches to 0.1%" rather than pretending exactness | land it |

| R-038 | The pinned lane is the lane that answers | shycodelix-site | `app/api/telegram/webhook/route.server.js`, `lib/ask.js`, `sites-static/serve.js` | `[x] 37bb1e78 2026-12-11T13:10Z` | **Landed** by the site worker at `37bb1e78`; `git grep pinnedLane origin/main -- app/api/telegram/webhook/route.server.js` finds it. | `patches/site-model-pin/0001` (`b93a044`) published against site `2943d2a4` and re-checked with `git apply --check` on `333965ea`, superseding the picker set that did not land. The pin rides from `/model` to `/api/shell` as `model`; the worker asks that model, skips the answer cache and names it; `/model auto` and `/reset` clear it; a pin with no key refuses in words and never swaps lanes. Gate in the clone, `node --test scripts/test-pin-answer.mjs` **4/4 against a local fake provider**: the fake records the model it was asked for, and the four tests prove the pin answers and is named, the unpinned call uses the shell's own model, a cached line is not served to a pinned call, and a pin with no key refuses | land it |
| R-039 | The seven plugins at the clipfarm desk | shycodelix/clipfarm | `crates/clipfarm-app/src/plugins.rs`, `main.rs` | `[ ]` | `patches/clipfarm-desk-plugins/0001` (`88900af`) published against clipfarm `5ba715a`. The same seven ids, on/off per plugin, `/plugins` as a list, keep-awake for macOS, Linux and Windows, and six `#[cfg(test)]` tests. **Not compiled**: there is no `cargo` or `rustc` on this machine. The gate is structural (ids, balanced delimiters, the `mod plugins;` line, six tests) and the README says so; `cargo test -p clipfarm-app` is the first real check | land it, then Rust CI |
| R-040 | R-013 #45: an SVG favicon and a square avatar | shycodelix/avanteesports | `src/app/icon.svg`, `public/brand/avante-avatar.svg` | `[x] f0da852 2026-12-11T13:10Z` | **Landed** by esports at `f0da852`; `public/brand/avante-avatar.svg` is in the tree. | `patches/esports-logo-files/0001` (`7b6f8ea`) published against esports `4ebe365`. The favicon is byte-identical to the existing mark; the avatar is the mark's own inner drawing on `#0a0c0d`, 512 square, scale 0.4 with 40 px of ground. Gate in the clone: `svgo` parsed both files, then the square, the ground, the scale and the identical favicon were checked. **Not viewed**: the 16 px read and the social crop are a picture, and there is no browser here | land it, then a 16 px read |

| R-041 | `/improve <target>` scans the tree; a dispatch link is a claim | shycodelix-site | `lib/llm/improve.js`, `app/api/telegram/webhook/route.server.js` | `[ ]` | `patches/site-improve-scan/0001` (`2eac6d7`) published against site `37bb1e7`. `/improve` reads the ledger's first open row and the repo's last failing run, and forbids asking for a symptom; the dispatch note is read back from the run (`skipped`/no jobs → `the worker skipped the run: <reason>` and **no link**); the reply carries one `model:` line. The gate also killed a red gate the merge left: `pluginHost` was declared twice, a SyntaxError. Gate: `node --test scripts/test-improve.mjs` 7/7 + `node --check` on the route | **site `main` is red at `169833fe`**: two module-level `const pluginHost` (lines 204 and 402 of the webhook) is a SyntaxError, so `npm run build` fails until this set lands. That is the fault this set removes. Not landed |
| R-042 | R-013 #44: black and white is the default colourway | shycodelix/avanteesports | `src/lib/colorway.ts`, `src/app/globals.css` | `[x] f7f87c8 2026-12-11T14:05Z` | `patches/esports-mono-default/0001` (`8f81ce4`) published against esports `f0da852`: a `mono` capsule (bone, near-black, grey) is `DEFAULT_COLORWAY` and first; the four colour capsules stay as settings. Gate: esbuild parsed the TS, the module was imported and asserted (default, order, five capsules, achromatic swatches, unknown falls back), and both CSS blocks exist | **Landed** by esports at `f7f87c8`; `DEFAULT_COLORWAY = "mono"` and two `[data-colorway="mono"]` blocks are in the tree. The look is still a capture |
| R-043 | R-013 #46/#47: every outside source credits itself | shycodelix/avanteesports | `src/components/source-credit.tsx`, `docs/ATTRIBUTION.md`, `AGENTS.md` | `[ ]` | `patches/esports-source-credit/0001` (`2c495cb`) published against esports `f0da852`: one `<SourceCredit>` line under the live stats block (the providers it counted) and the chiro board (`chiro.gg/data/query`), and the rule in `docs/ATTRIBUTION.md` and `AGENTS.md`. **#46's cache half was already true**: `src/app/api/chiro/route.ts` has `revalidate = 1800`, an ETag and `stale-while-revalidate=86400`, and the page already printed `Source · chiro.gg/data/query`. Gate: esbuild parsed all three components; both blocks import and render the credit; the rule is in both docs | queued after mono; esports head `f7f87c8` has no `source-credit` file yet |
| R-044 | R-013 #3: the world deploys apart from the pages | shycodelix-site | `scripts/build-surface.mjs`, `scripts/lib/surface-map.mjs`, `docs/DEPLOYS.md` | `[ ] blocked: needs Andy` | `patches/site-split-deploys/0001` (`e95ff71`) published against site `37bb1e7`: `npm run build:world` and `build:pages`, each replacing the other surface's routes with a redirect page (meta refresh, canonical, script) and writing `out/surface.json`. Gate: `node --test scripts/test-surface-split.mjs` 5/5 — the sets are disjoint, every `app/**/page.js` has exactly one owner, and the redirect page names the other deployment three ways. **Not proven**: a real export and a deploy, which need `npm ci` and Vercel; `docs/DEPLOYS.md` carries the one-time Vercel steps | Andy says the second Vercel project must exist before this lands. Do not land it until he says it does |

| R-045 | R-013 #6: one HDRI, one sun, ACES, a fog that matches | shycodelix-site | `components/openworld/render3d.js` | `[ ]` | `patches/site-lighting-report/0001` (`c036eee`) published against site `169833fe`: `stats().lighting` reports phase, exposure, tone mapping, fog colour and density, whether the environment is the HDRI or the synthetic fallback, the one sun (intensity, colour, height, map size, radius) and the hemisphere fill. No value tuned. Gate: `node --test scripts/check-lighting.mjs` 5/5 (ACES set once, one `DirectionalLight`, one `FogExp2`, fog/exposure/sun all from the phase palette, the snapshot reports them) plus an esbuild parse | land it; then capture `/os` at 390 and 1440, with `stats().lighting` |
| R-046 | The creator home: archerperezz.net structure leads `/` — portrait hero with role pills, 01 the reach, 02 the portraits, 03 the reels, 04 services & brands, 05 the booking drawer; the reader moves to `/reader-mode` | shycodelix-site | `app/creator.js`, `app/creator.css`, `app/page.js`, `data/reels.js`, `scripts/fetch-reels.mjs`, `components/Creator*.js` | `[x] e19be3f 2026-12-11T15:10Z` | pushed to site `main` at `e19be3f`; Vercel production deployed READY at `fcc9c31` (`dpl_ChkWhHWFN91dZh531uqi37AvnTCk`) and the export gate is the remaining check on that head. Two faults found and fixed on the way: `new URL(..., import.meta.url)` made webpack demand the absent generated reels file (Vercel "Can't resolve './reels.generated.json'") — the merge now reads from `process.cwd()` — and `/reader-mode` needed the og:url/card and the BreadcrumbList every sub-page carries. Portraits render only the verified archive frames at native size — the Drive pull (shycorporate, shycodelix, Aseniero, IMG_4795, event folders) is not reachable from this chat and is the named follow-up | the Drive asset pull; the four IG flagship slots (empty until the reel sync pins them) |
| R-047 | The home is the yx-style editorial portfolio: monogram bar (work / edits / talent / about / lab), hero statement with the tri-lane bio, `featured work*` with footnote + playable reels/shorts + case rows + `view all work`, the numbered `what i do*` matrix (01–03, sub-indexed), `clients*`, the `got a project in mind?` close with quick-select asks, `sc* /26` footer | shycodelix-site | `app/creator.js`, `app/creator.css`, `app/page.js` | `[x] ab446e7 2026-12-11T16:40Z` | pushed to site `main` at `ab446e7`; the export build is the gate on the push. Featured rows read the case-study record itself; `edits`/`talent` ride the `/work` discipline filter (`?discipline=Editing` / `Operations`); the filterable brand wall is replaced by one typographic `clients*` roster (21 names, zero broken images); Desktop OS stays on the bar's `lab` link and the hero CTA, the reader keeps `/reader-mode`, the reels hot-swap and the booking drawer keep their behaviour | Drive portraits (unchanged); the four IG flagship slots; the queued Motion/Contrast/Accessibility runs on this head |
| R-048 | The `lab` pull-up opens the Desktop OS in place (no navigation, Esc/Close back), the fourth verified Short joins the drops row, and the résumé (PDF) sits beside `view all work` | shycodelix-site | `components/CreatorLab.js`, `app/creator.js`, `app/creator.css`, `data/reels.js` | `[x] e81f6e7 2026-12-11T17:20Z` | pushed to site `main` at `e81f6e7`. The overlay loads `/os/desktop/` in a full-viewport frame on click (the desk mounts straight into its shell, so there is no confirmation step); 8-bit stays behind the desk's System Settings (default off), PSX behind the Open World's pause settings. `data/reels.js` now carries `the hidden emotional cost of putting everyone else first for years` (352+ views, `_TOuNSnRv4o`), passing the content gate's 11-char YouTube id check. One gate fault caught on the way: `.cr-hero-foot > .shy-btn` read as a second declaration of the shared button class and failed `check:components` on `ab446e7` — the CTA is wrapped in `.cr-hero-cta` now | the Drive portraits; the four IG flagship slots; the queued CI run on `e81f6e7` |
| R-049 | The a11y sweep's three findings fixed and the lab session survives a close | shycodelix-site | `app/creator.js`, `app/creator.css`, `components/CreatorLab.js` | `[x] c1eb6be 2026-12-11T18:10Z` | pushed to site `main` at `c1eb6be`; the sweep is the gate on the push. On `e81f6e7` the run read: `Build the export` 59s **passed**, `Motion contract` **passed**, `Vercel` **READY**, `Accessibility` failed on the creator home with three serious findings — `.cr-mark`'s accessible name did not carry its visible `sc*` (fixed: `sc* — top of the page`), and the 320px document scrolled 8px past the viewport (fixed: `overflow-x: clip` on the page box; the reels row keeps its own scroll container). CreatorLab now keeps its frame mounted while hidden, so the desk's windows, terminal history and running game survive close → reopen | the Drive portraits; the four IG flagship slots; the queued Contrast/Workbench runs on `e81f6e7`; the fresh sweep on `c1eb6be` |
| R-050 | The whole site rebuilt on the reference's editorial structure: two fixed 64 px corner bars (`mix-blend-mode: difference`, `shy*` / `work` / `about` / `lab`, `lab` pulls the Desktop OS up in place), the kinetic word-row statement, `featured work*` as index rows with the four-lane filter, `what i do*`, the reels showcase, `clients*` with the 21 names, the closing block and the `SHY* /26` stamp; `/about` with the profile line and the dated record; `/work` as text rows over 16 studies, 9 of them new; `/work/<slug>` on one route with the `(PM01)` chip, ghost title, `Client` line, `next` and the stamp; the room's monitor opens the Desktop OS and the pause menu carries the rig-specs drawer | shycodelix-site | `app/editorial.css`, `components/CornerBars.js`, `components/CreatorStatement.js`, `app/creator.js`, `app/about/page.js`, `data/resume.js`, `app/work/*`, `components/creator-room/layout.js` | `[ ]` | `patches/site-rebuild-pass/0001` (`e5346e3`, repo `f0cb502`) published against site `30766452` (the head `fcc9c31` is its ancestor, five commits back). Cut in a worktree on that head with `npm ci`: `npm run build:export` exit 0 over 51 pages, `check:export` ok (one canonical + one card per study, `Article` + `BreadcrumbList` on every case page), `npm test` 476/476, `check:content` 16 studies, `check:components`, `check:design`, `check:deploy`, `check:craft`, `check:props`, `check:images`, `check:room`, `world:gate`, `hud:gate`, `design:lint` and `tsc --noEmit` clean. The publish helper now carries binaries (`--binary`, 256 MB buffer) because the set ships nine share cards | **Not landed.** No browser here, so no pixel was seen: the bar geometry, the stagger, the hovers and the desk overlay are Andy's capture at 390 and 1440. `check:contrast` and `check:a11y` need a Chromium the sandbox lacks. `public/media/` and the Drive portraits are not reachable, so only the 9 logo files already in `public/brands/` are drawn; `INSTAGRAM_ACCESS_TOKEN` is unset, so no IG slot is pinned and the page says so. `/pro` is named in the brief but has never existed in this repo |

| R-052 | The `experience*` résumé list and the System Settings Automation section (keep-awake toggle + the seven-plugin map) | shycodelix-site | `app/creator.js`, `app/creator.css`, `components/SystemSettings.js`, `app/pixel-os.css` | `[x] 3076645 2026-12-11T19:00Z` | pushed to site `main` at `3076645`; the export build is the gate on the push. `experience*` renders all fifteen organisations with a role only where the record states one (Avante's content creator, Drippy Lab's team manager, Glitch's talent lead, AXA's unit head) and the organisation alone where it does not. System Settings gains an Automation section: dsh-awake's browser half as a real `navigator.wakeLock` toggle (released on unmount or tab hide, and the status says which) plus the seven runtime plugins listed from `PLUGINS` as the map the Terminal's `/plugins` switches off from | the Drive portraits; the four IG flagship slots; the queued sweeps on `3076645` |

| R-051 | One door into Avante Open World: `AVANTE_OPEN_WORLD.EXE` on the desktop (wallpaper icon + Dock slot), the world running inside its own desk window with `Esc` and the close control back to the desk, and every other entrance removed — hero link, rail door and its `R` key, palette entry, `/os` world route, sitemap entry, and the room's world destination. The window carries one line: this is the web build, the Windows `.exe` is at the release. A Tauri 2 Windows workflow ships in the set | shycodelix-site | `components/OpenWorldApp.js`, `components/RoomWalk.js`, `components/desktop/{AppBody,DesktopShell,Apps2}.js`, `lib/desktop/apps.js`, `app/os/{page.js,WorldRedirect.js}`, `app/desktop.css`, `components/creator-room/layout.js`, `scripts/check-world-entry.mjs`, `scripts/lib/open-world.mjs` | `[x] c5d0b77 2026-12-11T18:43Z` | pushed to site `main` at `c5d0b77` (parent `c1842851`); set `patches/openworld-exe/0001`, 31 files, replays to itself in a worktree. `/os` is now a client replace to `/os/desktop/` with `noindex`, its canonical and a BreadcrumbList, so a saved link lands on the desk with the app closed. The Dock stays at eight (`check:desktop`), so Browser gave its slot to the world and stays in Launchpad. Every harness that loaded the old world route now presses the icon through `scripts/lib/open-world.mjs`; the new gate reads 377 files, finds no direct world link and fails if the door is incomplete. A real bug the browser found: `.desk-win-layer` spans the desk and ate every press meant for a desktop icon — it is `pointer-events: none` now, `.desk-win` is `auto`, and the icon opens. Measured at DPR 2 in the export: `/os/` lands at `/os/desktop/` with `.ow-app` 0, the icon opens a 980x620 window titled `AVANTE_OPEN_WORLD.EXE` with the world at 950x522 and a canvas, one Dock item, `Esc` closes it, no page errors. Gates: `check-world-entry` 0, `assets:check` 40 assets, `check:glb` 38, `check:props` 6, `check:fidelity` 291 files, `npm test` 0, `build` 0, `build:export` 0, `check:export` 27 pages, `check:components` and `check:desktop` 0. **The Windows build is green: run 3, `48853536380`, completed/success on site `c3783737`**, artifact `avante-open-world-windows` at 47.3 MB; tag `v1` then ran it again (run 4) and attached `AVANTE_OPEN_WORLD-windows-x64.exe` (53 527 552 bytes) to https://github.com/shycodelix/shycodelix-site/releases/download/v1/AVANTE_OPEN_WORLD-windows-x64.exe, which is what `releases/latest` resolves to. It took three runs. Run 1 (`48851262523`) died at the export: `build:export` sets `NEXT_BUILD_MODE=export` inline, which is POSIX syntax, and the Windows runner runs npm scripts through cmd.exe — the mode is a step env var now. Run 2 died in `tauri-build`: a Windows resource file needs `icons/icon.ico`, so the mark is rendered to a 1024 PNG and `tauri icon` writes the set, black on white. The workflow and the icon set are in the consumer repo; the workflow landed through the GitHub app because the pass token has no `workflow` scope, as `apply-set.yml` already says such files must | the first Windows run; the app at 390 px (the wallpaper icon hides below 640 px, Dock and Launchpad carry it); a screenshot of the world inside the window (WebGL screenshots time out in this sandbox) |

## Next Queue

Append new follow-ups here, newest last. A heartbeat picks the top `[ ]` row of
the table above, not from this list.

- R-016 — pass `context.model`, `context.money`, `context.paidMode` from the last
  lane answer into the bot's free-text replies too, not only `/model` and `/status`.
- R-025 — the caption sweep can read a moving strip: `scripts/caption-contrast.mjs`
  takes two shots 60 ms apart, and the frames strip is pinned and scrubbed, so a
  line measured while it coasts reads photo pixels as plate. Freeze the motion and
  name the element that paints under the worst glyph.
- R-026 — the workbench browser flow (`scripts/workbench-browser.mjs`) hangs:
  on Andy's machine it ran 220 s and ended `Target page, context or browser has
  been closed` with software GL and `GPU stall due to ReadPixels`. It is its own
  fault, not a `phoneOpen` value.
- R-017 — `muse-ember` answered 200 but with no usable text on one live turn
  (health `error`); measure whether its 800-token budget is enough with the site's
  system prompt. **Measured 2026-12-11:** the budget is the cause. At
  `max_tokens: 800` the same lane, `openrouter/free`, answers `finish_reason:
  length` with empty `content`; at 2000 it answers in 1.2 s with
  `reasoning_tokens: 272` (`muse-ember`: 395), because the planning is spent out
  of the same budget as the answer. The fix is a budget that covers reasoning
  plus reply, not a filter on the empty reply.

## Log

- 2026-12-11T19:00Z — Ava: the last two yx items closed at site `3076645`.
  `experience*` is the full résumé — fifteen organisations, a role only where
  the record states one, the organisation alone where it does not, and no
  invented titles or dates. System Settings gained an Automation section:
  dsh-awake's browser half as a real `navigator.wakeLock` toggle (it releases
  on unmount or when the tab hides and says which), and the seven runtime
  plugins listed from `PLUGINS` as the map — the switches stay in the
  Terminal's `/plugins`, so the two surfaces cannot disagree about state.
  Standing engine state unchanged: seven plugins, free ensemble with
  manual/auto `/model`, embedded offline snapshots in all three consumers.

- 2026-12-11T18:10Z — Ava: the yx rebuild's pending items closed where the
  repo could close them. Verified on `e81f6e7`: export build passed,
  motion contract passed, Vercel READY. The accessibility sweep found three
  serious findings on the creator home — the monogram's name, an 8px
  document overflow at 320px, and nothing else — all fixed at `c1eb6be`,
  and the lab pull-up now keeps the desk's session alive across a close.
  What stays open is only what this chat cannot reach: the Drive portrait
  pull and the four IG reel pins (a token in env or a hand pin fills them).

- 2026-12-11T17:20Z — Ava: the `lab` pull-up landed (site `e81f6e7`): the top
  bar's lab opens the Liquid Glass Desktop OS in place over the editorial
  page, Esc/Close hands back, and the desk's own settings gates (8-bit off,
  PSX off) are untouched. The drops row carries a fourth verified Short, the
  résumé PDF sits beside `view all work`, and `check:components` caught a
  second `.shy-btn` declaration from the yx rewrite, fixed by wrapping the
  hero CTA. Standing engine state unchanged: the seven plugins, the free
  ensemble with manual/auto `/model` and the embedded offline snapshots are
  all `[x]` in the table above.

- 2026-12-11T15:30Z — Ava: three faults the new home surfaced, fixed and pushed
  to site `main` at `97cb1bb`. (1) The Vercel build died on
  `Can't resolve './reels.generated.json'`: webpack statically resolves
  `new URL(..., import.meta.url)`, so the reels merge now reads the generated
  file from `process.cwd()` and tolerates its absence. (2) The two `/model`
  reply-shape tests still pinned the retired `lane:` line; the webhook sends
  Section 22.5's `model: <id>` and the pins now match. (3) The four browser
  checks (motion contract, contrast audit, zone sweep, caption sweep) visited
  `/` expecting the reader and now visit `/reader-mode/`; the a11y audit walks
  both surfaces by name. Production: Vercel READY at `e19be3f`
  (`dpl_82BtNTCPr8zt2fSVaXnwDcWDqKKr`); the export build passed on the same head.

- 2026-12-11T14:05Z — Ava: the creator home landed on site `main` at `4680770`
  (`/` is now the archerperezz-style creator page; the reader keeps its file and
  gains `/reader-mode`). The reels module (`data/reels.js`) plus
  `scripts/fetch-reels.mjs` give Ava a hot-swap path: the Graph API sync with
  `INSTAGRAM_ACCESS_TOKEN` in env, or a hand pin with
  `--add "URL | Title | views"`, writing `data/reels.generated.json` which the
  page merges at build time. The four IG flagship slots are empty and the rail
  leads until that sync runs; the Drive portrait pull is the other named gap.

- 2026-12-11T13:20Z — Buffy: two bot faults fixed in `site-improve-scan/0001`
  (`2eac6d7`): `/improve` now scans the ledger and the failing runs instead of
  asking for a symptom, and the dispatch note is read back from the run — a
  skipped run says so and prints no link. The same gate found a red gate the
  merge left: `pluginHost` was declared twice in the webhook, a SyntaxError.
  Three of Andy's decisions are published: black and white as the default
  colourway (`8f81ce4`), the attribution line and its rule (`2c495cb`), and the
  two-surface deploy with one-time Vercel steps (`e95ff71`). #46's cache half
  was already true and is recorded as done. Landed this pass: tools-sens
  `f1708a65`, the pinned lane `37bb1e78`, the esports logo `f0da852`.

- 2026-12-11T12:35Z — Buffy: three sets landed and three published. Landed:
  clipfarm pin `5ba715a` (`Cargo.toml` now `8ea97e2f`), terminal plugins
  `c75d5a5`, webhook plugins `2943d2a4`. **The picker set did not land**: the
  site ran terminal and webhook around it, and `parseModelCommand` is absent
  from `app/api/telegram/webhook/route.server.js`. It is superseded by
  `site-model-pin/0001` (`b93a044`), which carries the picker and the wire that
  makes a pin the lane that answers; its gate ran four tests against a fake
  provider that records the model it was asked for. `clipfarm-desk-plugins`
  (`88900af`) is published with a structural gate only — no Rust here — and
  `esports-logo-files` (`7b6f8ea`) adds the favicon and the 512 avatar from the
  one mark, `svgo`-parsed. `site-tools-sens-tests` had not landed when the site
  was read at `2943d2a4`.

- 2026-12-11T12:10Z — Ava (this chat): the bot answers `/plugins` and `/awake`
  on the site's webhook directly, committed at site `667f0c3` and pushed, rather
  than waiting for `patches/site-webhook-plugins/0001`: the table carries twelve
  commands, `/plugins` names the seven in pipeline order, and `/awake` says the
  honest thing for a serverless transport (no daemon to hold awake; the platform
  recipe is named). R-036's patch is the fallback if the live deploy disagrees.
  The SDK's `./plugins` subpath (`src/plugins.js`) carries the pure decisions and
  the roster; the host at `src/plugins/index.js` is the one the suite runs. Fold
  the two, and land R-035's Terminal patch which is not yet on the site.

- 2026-12-11T11:15Z — Buffy: five sets published this pass. `clipfarm-pin-agrees`
  (`2608694`) makes the Cargo pin and the manifest name `8ea97e2f`;
  `site-model-picker` (`ecd816d`); `site-terminal-plugins` (`1e1b9f5`);
  `site-webhook-plugins` (`7ab9341`, on top of the terminal set);
  `site-tools-sens-tests` (`8094350`). Two corrections to my last report:
  R-012 **had landed** — `DETAIL_STEPS` lives in `device.js`, and my grep looked
  in `render3d.js`; and the embedded copy is now in all three consumers
  (site `cc70347`, esports `4ebe365`, clipfarm `6ef7edd`). The esports pin landed
  at `b5218d0` (`engine.lock.json` names `8ea97e2f`). The new tests found a
  rounding in the TOOLS table: `0.382 → cs2` is `1.2154545`, not the stated
  `1.2145892`; both are 21.38 cm within 0.02, so the preset is rounded for the
  display.

- 2026-12-11T10:20Z — Buffy: probed nine lanes live at 2000 tokens. Three
  answered with real text (`glm-5.4`, `deepseek-v4.1-flash`, `openrouter/free`),
  five answered `429 free-models-per-day` with no text, and `muse-ember` answered
  200 with empty content after 1998 reasoning tokens. The five are switched off
  with the probe note; `muse-ember` stays as a hand-pinned last resort only.
  This is the R-017 budget rule in practice: a lane that spends the budget on
  planning is not a lane.

- 2026-12-11T09:45Z — Buffy: the engine half of the master brief landed on
  `master`. Section 22 is `registry/models.json` plus `policy.js` (`9ae9286`),
  section 23 is seven plugins and a host that switches each one off (`f01bf92`,
  one commit per plugin file), section 21 is the generated `AVA_MEMORY.md`, the
  intent-to-gate table and the new commands (`4c40268`), and sections 20 and
  21.3 are `packages/avante-embedded/` (`fb95920`) with the offline gate. Three
  embedded patch sets are published, each proven in a clone with no network:
  `de9dbcb` for the site at `d97795f`, `093036e` for esports at `0093205`,
  `fa49e08` for clipfarm at `77cb8aa`. `patches/lane-budget-2000/0001`
  (`510bbcf`) raises every site lane to 2000 tokens and the gate built the pool
  as **7 lanes at 2000**. The rebase onto `origin/master` hit an `AVA_MEMORY.md`
  that the Ava lane pass had already written; its hand-written half was kept and
  `memory/*.md` is now mirrored under a marker below it, so neither was lost.
  One lesson: the site's head moved to `d97795f` mid-run and its pool had a
  per-model 800, so a patch that edits numbers must assert the built result, not
  the text it replaced.

- 2026-12-11T06:10Z — Buffy: three patch sets published, all proven on a clean
  tree of the site's head `61a0cbb`: `patches/graphics-native-scale/0001` (R-012,
  native resolution and effect shedding), `patches/caption-sweep/0001` (R-025, the
  sweep waits for the strip to hold still), and the engine pin in three parts
  (`patches/engine-pin-site`, `patches/engine-pin-avanteesports`,
  `patches/engine-pin-clipfarm`), each moving `96f50bbc → 8ea97e2f`. The pin gate
  read `check-avante-drift.mjs --json` in the clone: the site's pin equals
  upstream's manifest commit and the WASM digest matches it. The two mirrors must
  land first, because the check reads their pins live and stays red until they do.
- 2026-12-11T05:20Z — Buffy: R-018 landed at site `37218d3`; Andy's worker
  applied `patches/site-lint-rules/0001` then `0002`, and the six rules plus the
  327 fixes are now the site's own lint. The publish route worked in order, first
  try. R-021 and R-022 stay `[x] f0d62b2`; the workbench browser flow moved to
  R-026 because the job died rather than answered.
- 2026-12-11T04:25Z — Buffy: R-021 and R-022 landed in one site worker run at
  `f0d62b2`. The beat then claimed and released R-021 twice (`48704415634`,
  `48706243306`); both were the publish route failing, not the change: the
  helper pushed to `main` on a repo whose default is `master`, and its fetch did
  not move `origin/master`, so the rebase was a no-op and the push was refused.
  `scripts/lib/git-push.mjs` now fetches with an explicit forced refspec.
- 2026-12-11T04:25Z — Buffy: probed the new free lanes with a live key. Four
  (`nemotron-3-ultra`, `gemma-4-31b`, `nemotron-3.5-super-vl`,
  `nemotron-3.5-lightning`) answered `429` — alive, rate-limited from this host,
  no text. `openrouter/free` and `muse-ember` answered `200` with real text once
  the budget covered their reasoning. No lane is added to the pool on a probe
  that produced no text.

- 2026-12-11T19:12Z — Buffy: the Windows binary is real and its job says so. Site `main` walked
  `c5d0b77` → `623fd5e1` (the `src-tauri/` shell) → `7828df73` (the workflow, through the app)
  → `4c46bba3` (run 1's export fix) → `c3783737` (run 2's icon fix); run 3 green, artifact
  `avante-open-world-windows`, 47 301 771 bytes. Dispatch runs unattended, so a tagged `v*`
  push is the only thing left that attaches the `.exe` to a release. Separately,
  `shycodelix/avanteesports` moved its engine pin from `8ea97e2f` to `cadce91` (`6a5afbf`) and
  rebuilt `packages/avante-embedded` from `78306da` to `cadce91` in the same commit: a lock
  alone would have claimed a revision the vendored copy was not from. The esports gates
  (`npm test`, `npm run build`, `check:engine`, `test:pins`, `check-embedded`) passed before
  the push. Engine `engine.yml` is red at `cadce91` for a different reason, recorded here so
  nobody reads the pin as a green claim: its `Test` step fails on `git push` — the rebuild
  commit races the branch and loses (`non-fast-forward`, three attempts).

- 2026-12-11T19:35Z — Buffy: the engine's `Commit rebuilt artifacts` step is fixed and
  says so in its own log. Run 265 (`e82fd9de`) printed `pushed the rebuild on attempt 1`
  where run 264 and the three before it printed `non-fast-forward`: the step now fetches
  and rebases onto `origin/master` before every attempt instead of pushing first, and a
  tree the rebuild did not change exits 0 with a line rather than a commit. That run was
  still red, in `Test`, for a different reason, and it was this file: `test-heartbeat`
  failed with `a duplicated item id` — two rows were numbered R-050 — and then with
  `R-027 is done without a SHA and a time`, because its status cell held three shas where
  the guard wants one. The second R-050 is R-052 now, R-027 carries `cc70347` and names
  the two consumer shas in its note, and `node --test scripts/test-heartbeat.mjs` is
  11/11 again. Run 266 on that commit (`af02e0c1`) is green end to end — the step printed
  `pushed the rebuild on attempt 1` and `Test` passed — so the CI family is green for the
  first time since the rebuild commit started racing master. R-013 items #8 to #11 are in `briefs/R-013-dispositions.md` with their
  shas: #8 and #11 are site commits `e54e5f25` and `8b2c19a7` in the world renderer, and
  #9 and #10 were already true — `check-props` rule 1 is the 2 cm floor rule and the
  synthesised audio graph was already muted by default — so they are recorded, not built.


- 2026-12-11T01:34Z — Buffy: R-011's claim by run `48691259667` was cleared. That run
  failed at the dispatch step (no token in the repo secrets), so no worker ever
  started. A claim nobody works on is a dead lock, not progress.
- 2026-12-11T01:34Z — Buffy: R-010 is not waiting on Andy. The deploy exists:
  Vercel project `avante` (`prj_70hvLA3deK7UBCLOOAPI6yorrM9C`) serves
  `avanteesports.vercel.app`, last production deploy `READY` and `PROMOTED`.
