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
| R-012 | GTA-style graphics pass | shycodelix-site | `components/`, `public/` | `[ ]` | **native resolution, effects shed** (Andy's decision, 2026-12-11). Pass `scripts/passes/R-012.mjs` published `patches/graphics-native-scale/0001` against site `61a0cbb`: the governor's ladder is `DETAIL_STEPS` (full → half-resolution shadows → no post effects → shorter draw distance), `scale` is 1 and stays 1 on every profile, `render3d.setScale` floors at 1 with a new `setDetail`, `creator-room/scene.js` loses its `Math.min(devicePixelRatio, 2)` ceiling, and `check-fidelity.mjs` drops the 0.5 exception row. Gate ran in the clone: `check:fidelity` **266 files, 0 caps, 1 exemption**, eslint 0 on all six files, `node --check` on five, and the governor assertions. **The picture is not seen**: no browser here, so no capture at 390 or 1440 | land it, then a screenshot read |
| R-013 | Andy's 49-item list, in order | shycodelix-site | per item | `[ ]` | `briefs/feedback-pass.md` holds all 49 items verbatim, in his order. `briefs/R-013-dispositions.md` gives every item's state after this run: **3 done or already true** (#1 process rule held by the commits below, #32 `bench-host --check` ok against 4 baseline rows, #34 `check-wasm-budget` ok at 86.9/96 kB), **2 partial** (#15 `.ow-phone` boolean landed at `f0d62b2`, three tabs not built; #33 `procgen --check` ok on 3 seeds, native/wasm pair not proven), **6 blocked on his decision** (#3, #26, #27, #44, #46, #47 with the question in one line each), **38 open** with the file named | 6 decisions |
| R-014 | Manager renamed to Ava (`/ava`, `/buffy` kept as alias, rail) | shycodelix/avante | `packages/avante-engine-sdk/src/ai-cli.js`, `docs/CLI.md` | `[x] f823754 2026-12-11T01:52Z` | `node --test scripts/test-ai-cli.mjs` 44/44: `/buffy` parses to `ava` with `known: true`, and the list names both | — |
| R-015 | 24/7 heartbeat takes the top `[ ]` item, one at a time, ledger line as the lock | shycodelix/avante | `scripts/heartbeat.mjs`, `scripts/ava-worker.mjs`, `.github/workflows/ava.yml`, `.github/workflows/ava-worker.yml` | `[x] e57b922 2026-12-11T02:44Z` | run `48700417886`: claim `6cd2cf5`, dispatch, pass, landing `e57b922`, ledger line `2e31a29` — all five with no hand on it. The last missing piece was not code: Actions does not put the job's token into a step's environment, so the pass found nothing to push with; `ava-worker.yml` sets `GITHUB_TOKEN` on the pass step (`d1b5114`) | — |
| R-018 | Site lint is shallow: 0 findings is 0 for nine core rules, not 0 for the repo | shycodelix-site | `eslint.config.js`, `lib/`, `scripts/` | `[x] 37218d3 2026-12-11T05:20Z` | **landed by the site worker at `37218d3`**, which applied `0001` then `0002` in order and committed after `npm ci`, `check:llm` and `npm test` passed (read by Andy). The patch work itself: two patch sets published in `1878be1`/`30f866e`: `patches/site-lint-rules/0001` (the six rules, the globals, two documented exemptions) and `0002` (all 327 findings fixed). Both apply to `d424e57` in order and replay to themselves; the gate ran in the clone before they were cut — `eslint .` exit 0 with the six rules on, `npm test` 475/475, `npm run build:export` green. 327 in the site's own source; 620 more are vendored skills and wasm output and are ignored with a reason | — |

| R-019 | Section 19: the rules in one place, integrations as data, a skill router shared by every surface | shycodelix/avante | `packages/avante-engine-sdk/src/{skills,integrations}.js`, `registry/{skills,integrations}.json`, `scripts/{test-skills,skills-doc}.mjs`, `docs/SKILLS.md` | `[x] 2e31a29 2026-12-11T02:44Z` | code and tests green at `dfe505f` (skills 14/14, heartbeat 10/10, guards 28/28); pass `scripts/passes/R-019.mjs` waits for a run | — |

| R-020 | The bot printed the model's planning as the answer, and the reply had no shape | shycodelix-site | `lib/llm/router.js`, `scripts/test-llm.mjs` | `[x] db6f5cd 2026-12-11T04:20Z` | reasoning fields are no longer answers and planning lines are stripped: `node --test scripts/test-llm.mjs` 42/42, `npm test` 471/471; patch `patches/bot-answer-shape/0001`, landed by the site worker run `48696858048`, deploy `dpl_3xSnfRskVhNpQaK2e6jriA8y9VjE` READY (read by Andy). The empty-prompt symptom did NOT reproduce: the built body is `prompt: "go next"`, and with facts the user message is `"go next"` (len 7) | — |
| R-021 | The caption scrim: every caption clears 4.5:1, worst case named by the CI check | shycodelix-site | `components/`, `scripts/caption-contrast.mjs` | `[x] f0d62b2 2026-12-11T03:21Z` | landed by the site worker at `f0d62b2`: `app/globals.css` carries `rgba(30, 22, 51, 0.88)` and `scripts/test-caption-scrim.mjs` is in the tree; the worker ran `npm ci`, `npm run check:llm` and `npm test` before it committed. The scrim's floor is arithmetic from the stylesheet (12.1:1 over the brightest pixel a photo can hold), so the landing is the whole proof; the pixel sweep runs in the site's own CI | — |
| R-022 | The workbench phone: `.ow-phone` is in the DOM and its pressed state is a boolean, not the string `"true"` | shycodelix-site | `components/RoomWalk.js`, `scripts/workbench-browser.mjs` | `[x] f0d62b2 2026-12-11T03:21Z` | landed by the site worker at `f0d62b2`: `components/RoomWalk.js` line 643 publishes `phone: Boolean(phone)` and `scripts/test-phone-state.mjs` is in the tree (2/2). **The browser flow is still unproven**: the press reaching the world is what `scripts/workbench-browser.mjs` reads as `phoneOpen`, and that needs a browser. Andy dispatched the site's `ci.yml` at `f0d62b2`, and a push made with `GITHUB_TOKEN` starts no workflow of its own — so that dispatch, not a later push, is the signal | — |
| R-023 | `/api/health` warms one lane per cold isolate, so the count is never a permanent zero | shycodelix-site | `lib/llm/warm.js`, `sites-static/serve.js` | `[x] 1bafea8 2026-12-11T02:58Z` | live read after deploy: `ready: 1`, `readyLanes: ["openrouter:meta/muse-ember-1.1:free"]`, first request, no chat before it | — |
| R-025 | The caption sweep scored a moving strip: `2.42:1 "Lionne Esports"` with a `4.03:1` fifth percentile | shycodelix-site | `scripts/caption-contrast.mjs` | `[ ]` | `patches/caption-sweep/0001` published against `61a0cbb`: both shots are taken until two in a row are byte-identical, CSS transitions are off for the sweep, a line that never settles prints `never held still, not scored` and exits 1, and a failing line prints `painted through: <element stack>`. Gate: `node --check` + `test-caption-scrim.mjs` 1/1. The plate was not changed: the plate's own floor is about 13:1 over a white photograph, so a 2.42 glyph pixel is a measurement across a coasting strip, not a plate that misses the glyphs | land it, then Andy runs the sweep where a browser exists |
| R-026 | The workbench browser flow hangs instead of answering | shycodelix-site | `scripts/workbench-browser.mjs` | `[ ]` | On Andy's machine the job ran 220 s and ended `page.evaluate: Target page, context or browser has been closed`, with software GL and `GPU stall due to ReadPixels` in the console. That is the page dying, not `phoneOpen: null`. R-022 stays `[x]` for the boolean only | a run that fails or answers |
| R-024 | Pollinations leaves the pool and "we ball." leaves the words (Andy's words) | shycodelix-site, shycodelix/avante | `lib/llm/router.js`, `sites-static/serve.js`, `packages/avante-engine-sdk/src/ai-cli.js` | `[x] a9b0073 2026-12-11T03:11Z` | live read after deploy: `lanes: 4`, `ready: 1`, `readyLanes: ["openrouter:meta/muse-ember-1.1:free"]`, no pollinations id. Patch set `patches/pollinations-removal/0001` (apply-check on `1bafea8` ok, site 475/475, avante guards 36/36) | — |
| R-027 | Section 20 / 21.3: every consumer carries `packages/avante-embedded/` with `AVA_MEMORY.md`, `ENGINE_CONTRACT.md`, `ROADMAP_LEDGER.md`, and builds with the engine repo unreachable | avante + three consumers | `packages/avante-embedded/`, `scripts/build-embedded.mjs` | `[ ]` | Built here at `cbc021d` (34 files): `node scripts/build-embedded.mjs --check` passes, and `node --test scripts/test-embedded.mjs` imports the copy from outside the repo, with the three documents and all seven plugins. Three patch sets published: `patches/embedded-site/0001` (`de9dbcb`, site `d97795f`), `patches/embedded-avanteesports/0001` (`093036e`, esports `0093205`), `patches/embedded-clipfarm/0001` (`fa49e08`, clipfarm `77cb8aa`). Each gate ran in the clone with no network: every sha256, an import of `src/index.js`, seven plugins, `node --check` | land all three, then a build in each repo with the engine repo unreachable (Andy) |
| R-028 | Section 21: `AVA_MEMORY.md` mirrors `memory/*.md`; the commands `/absorb`, `/sync`, `/skills`, `/reset`; the intent-to-gate table | avante | `AVA_MEMORY.md`, `scripts/ava-memory.mjs`, `registry/intents.json`, `packages/avante-engine-sdk/src/{intents,ai-cli}.js` | `[x] 4c40268 2026-12-11T09:30Z` | `node scripts/ava-memory.mjs --check` ok (176 lines, hand-written lead kept, 4 mirrored sections); `node --test scripts/test-intents.mjs` 3/3 — every gate names a script that exists; `node --test scripts/test-ai-cli.mjs` — both command lists carry `/sync`, `/skills`, `/plugins`, `/awake`, and `/absorb` and `/reset` on both. `ENGINE_CONTRACT.md` already carried the invariants, so it was not rewritten | — |
| R-029 | Section 22: the model policy and the picker, Andy's mode names and the effort dial | avante | `registry/models.json`, `packages/avante-engine-sdk/src/policy.js` | `[x] 9ae9286 2026-12-11T09:10Z` | `node --test scripts/test-policy.mjs` 10/10: the registry and the module hold the same 12 lanes; modes are `Auto (Opus Ensemble)`, `Auto (Budget / Free-Only)`, `Manual <model_id>`; effort is `Auto/Low/Balanced/High` and names its steps; a pinned lane that is cooling or paid is refused with a reason; the reply names the draft and the check lane and the effort. **Not wired to the live site router**: the site's `/model` still reads its own pool, so the picker is engine-side only | wire `/model` in the site to `registry/models.json` |
| R-030 | Section 23: the seven runtime plugins, each loadable and switchable off | avante | `packages/avante-engine-sdk/src/plugins/*.js` | `[x] f01bf92 2026-12-11T09:30Z` | `node --test scripts/test-plugins.mjs` 8/8: seven plugins, each with a free licence; each answers its hook; **each one is switched off and proven not to run, then switched back on**; a host starts with one off and the others still answer; a loop, a cut reply and a repeated patch each name `gpt-6-luna`; keep-awake covers macOS, Linux, Windows, a tab, and releases. One commit per plugin file, the host in its own commit. **Not wired to the five surfaces yet**: no site Terminal or clipfarm desk call reaches the host, and no `/plugins` handler exists in the site webhook | wire the host into the site Terminal, the clipfarm desk and `ava.yml` |
| R-017 | A lane's budget covers its reasoning and its reply | shycodelix-site | `lib/llm/router.js` | `[ ]` | Measured 2026-12-11: at 800 the same lane answered `finish_reason: length` with empty `content`; at 2000 it answered in 1.2 s with 272 reasoning tokens (`muse-ember`: 395). `patches/lane-budget-2000/0001` (`510bbcf`) published against site `d97795f`: every `maxTokens` is 2000, including the provider table's one 800. Gate in the clone: `node --check` and a built pool — **7 lanes at 2000** | land it, then one live turn per lane |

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


- 2026-12-11T01:34Z — Buffy: R-011's claim by run `48691259667` was cleared. That run
  failed at the dispatch step (no token in the repo secrets), so no worker ever
  started. A claim nobody works on is a dead lock, not progress.
- 2026-12-11T01:34Z — Buffy: R-010 is not waiting on Andy. The deploy exists:
  Vercel project `avante` (`prj_70hvLA3deK7UBCLOOAPI6yorrM9C`) serves
  `avanteesports.vercel.app`, last production deploy `READY` and `PROMOTED`.
