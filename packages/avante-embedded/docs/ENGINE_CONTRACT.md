# The Avante Engine contract

The invariants every pass assumes and no pass repeats. This file is the memory
the rollout protocol reads instead of restating; a change here is a change to
the contract, and it is a commit of its own. Deltas and pass-by-pass notes
live in `.internal/HANDOVER_SUMMARY.md` (untracked; this repository is public).

## The engine

- **Rust-first, dependency-free where it counts.** `crates/avante-engine` is
  SoA with `Handle { id, gen }`; the raw module under `public/avante/` carries
  **zero imports** and the typed module under `public/avante/pkg/` needs the
  wasm-bindgen glue. The two artifacts are never confused.
- **One contract, two ports.** Anything a surface needs that is also computed
  natively lives in Rust first (`sens.rs`, `device.rs`, `telegram.rs`) and is
  mirrored in the SDK's pure TypeScript (`physics-input.js`, the agent layer).
  Upstream wins on disagreement; the tests on both sides fail on the other
  side's drift.
- **The manifest is derived, and `engine.yml` owns it.** `avante.manifest.json`
  is stamped from the tree on every run and committed back on `master`. A
  branch's sources are one stamp ahead of its committed manifest; `ci.yml`
  stamps before the suite reads it, so an SDK change is not a permanent red.
- **The benchmark tables are the gate.** `benches/*.baseline.tsv` are checked
  on every push with the harness's calibration and three attempts; re-recording
  them is a deliberate act (`engine.yml`'s **Record the bench baselines** job),
  never a side effect of a push.

## The agent layer

- **`@avante/ai-cli` is two halves.** The `engine.*` command registry belongs
  to the Rust CLI (`crates/avante-cli`) and `docs/CLI.md`; everything below is
  the pure agent surface a host imports: the model router, permission modes,
  trace, Buffy's consolidator, the sponsor slot, lanes and disclosures, the
  free tier, jobs, the rail, the prompt profiles, the ensemble judge, the
  Telegram bridge and the absorption gate.
- **Buffy is the manager.** `CEO → Buffy → Worker Sessions`: Buffy consolidates
  every open row into one ordered plan, fans a critical turn out across lanes
  (`planEnsemble`), and closes a session only through **VerifyBeforeClose** —
  goldens, Rust compile, declarations, **zero primitive-block fallbacks**,
  **zero downscales**.
- **The rail is one grouping everywhere.** `RAIL_GROUPS` is
  `pinned → projects → active → sessions → telegram`; a session lands in
  exactly one group, and a `kind: "telegram"` session is the bot's before
  anything else.
- **The bot's two transports share one pure half.** `@avanteenginebot` is
  `teloxide` long-polling (desktop) and the site's webhook (Node), both reading
  the same command set (`start`, `ava` — the manager's name, `buffy` is its
  alias and still answers —, `model`, `status`, `improve`, `absorb`, `sync`,
  `skills`, `plugins`, `awake`, `clear`, `reset`), 4,000-char chunking, secret
  check, fail-closed allowlist, `tg:<chatId>` session key and **750 ms coalesce
  window**
  (`TELEGRAM_COALESCE_MS` / `COALESCE_MS`): messages posted faster than the
  window read as one prompt, because Telegram splits a long paste into several
  updates. Commands are never coalesced; only prompts wait. Secrets come from
  `TELEGRAM_BOT_TOKEN`, `TELEGRAM_WEBHOOK_SECRET` and
  `TELEGRAM_ALLOWED_CHAT_IDS` only — never a committed file or log.
- **The skill router is a registry, and `/skills` reads it.**
  `packages/avante-engine-sdk/src/skills.js` scores every skill in
  `registry/skills.json` against a prompt and picks by cost and trigger;
  `parseSkillsCommand`, `skillLine` and the list/why replies are what a
  surface prints, and a prompt that matches nothing picks nothing — a real
  answer, not a failure.
- **Seven plugins sit on every pipeline, and every one is a pure decision.**
  `PLUGINS` in `packages/avante-engine-sdk/src/plugins/index.js` names them in
  pipeline order: `reasoning-effort-router` (effort from the task, a manual
  pick wins, core work or a failed gate escalates to high), `rea` (bounded
  trace: steps, checkpoints, token budget), `context-compressor` (at 65% of the
  window, fold the tail and keep `kind: memory|delta` rows),
  `system-prompt-rewriter` (one prompt per model family and surface,
  boilerplate stripped, invariants deduped), `tool-call-leak-guard` (a raw
  call is removed whole, never posted), `degeneration-guard` (loop, cut stream,
  repeated gate failure — with a named handoff), and `dsh-awake` (the
  platform's keep-awake call, released on exit). `createPluginHost` runs the
  side effect and switches any one of the seven off; the plugin only decides.
- **The roster is data, and a locked gate names no paid lane.**
  `registry/models.json` and `src/policy.js` (`DEFAULT_POLICY`, `MODES`,
  `pickLane`) give Auto (Opus Ensemble: a free lead lane by task, a second free
  lane that checks the draft, and the rescue lane after two failures), Auto
  (Budget / Free-Only: free lanes only, never an escalation) and Manual
  (`<model_id>`, the roster not consulted). `allowPaid` is the balance gate:
  with it false — Paid Mode unset, no key, a null cap or a failed credit
  check — every paid lane is out of the answer rather than pretending it is
  free.
- **The lane table is balance-gated and empirically held.** The site's
  `lib/llm/balance.js` answers "is there money, may the engine spend it":
  Paid Mode is on only when `AVANTE_PAID_LANES_ENABLED=true`, the key reports
  a real `limit_remaining` above `AVANTE_MIN_CREDIT_RESERVE_USD` (default
  `0.25`), and the read is cached 60 s; a null cap is unknown, and unknown
  does not spend. A 402/403 drops every paid lane on the circuit with no
  retry. The table itself is measured, not aspirational: an id that answers
  404 on the live site is deleted from the source, and an unproven key keeps
  its lane out of the pool.
- **A prompt's answer is a lane's answer, or a diagnostic.** The webhook asks
  the multi-lane router first (`/api/chat`) and falls back to the shell's keyed
  lane; a persona fallback or zero hops is never presented as a model answer,
  and every failure names its cause and the env var that fixes it. The
  provider-resolved `route.id` is what `/model` reports.
- **The lane that answered last is asked first next turn.** `orderPool` takes a
  sticky lane id (the circuit's `lastOk`) and promotes it within its own tier:
  the model that picked up request 1 picks up request 50. A lane that is
  cooling, pinned away or absent falls through to the plain rotation.
- **The bridge plans mutations; it never performs them.** `/absorb` and
  `/improve` hand back the stage plan and the refusal rules — a serverless
  webhook holds no checkout and no toolchain. The
  `Inspect → Branch → Apply → VerifyBeforeClose → Commit → Push` pipeline runs
  where git and the toolchains exist: the **Buffy worker** workflow
  (`.github/workflows/buffy.yml`, `repository_dispatch: buffy`) verifies the
  tree with its own checks, and lands a base64 payload patch only when every
  check is green. The bridge dispatches that session with `GH_DISPATCH_TOKEN`
  (fail closed: no token, no dispatch) and links the run; the summary is the
  report.

## The data layer

- **Handles, not pointers.** A surface holds a `Handle` (an index plus a
  generation); a node that is replaced takes its handles with it, and a stale
  handle is a refused call, never a read of freed memory.
- **DataModel is the only mutable state a signal may read.** A `Signal` carries
  a value and runs its listeners in connect order; a listener that connects
  during a `fire` joins the next fire. One tree per frame loop, not thread safe
  on purpose.
- **Tenancy is a field, not a query.** Every row that belongs to a user carries
  its owner; a read that does not name an owner is a bug, not a shortcut.

## The chat surface

- **A lane that cannot answer is not in the pool.** A key must be present and
  proven; an unproven or absent key means no lane at all.
- **A lane nobody has asked says `unknown`, never `ok`,** and `ms` is `null`
  until a request measured it.
- **Money is read, never assumed.** Paid lanes exist only when
  `AVANTE_PAID_LANES_ENABLED=true`, the provider reports a real remaining
  balance, and it is above `AVANTE_MIN_CREDIT_RESERVE_USD`. `null` is unknown,
  and unknown does not spend. A 402 or 403 drops every paid lane at once.
- **The report names what answered.** Model id, lane, last ms, and money as
  `$X.XX left` or `Free $0 tier`. No invented model, no offline bio, no paid
  claim in Free Mode.
- **A sponsor line needs a real network.** `AVANTE_ADS_LIVE` must be `true` and a
  network must be wired; the footer is hidden otherwise. Never in `TOOLS/`, a
  gameplay HUD or the Open World pause screen.

## Absorption

- **Four stages, in order:** `inspect → license → distill → verify`. Only
  permissive licences are absorbed (MIT, Apache-2.0, BSD, ISC, CC0); anything
  else is a refusal, not a review. Every absorbed module records source, kind,
  licence, upstream URL and full commit SHA, and appends its line to
  `THIRD_PARTY_NOTICES.md`. The gate lives in both halves — the SDK's
  `ai-cli.js` and `crates/avante-engine/src/absorb.rs` — and a refusal is an
  error on either side, never a warning.
- **Port, don't vendor.** Compute-heavy paths become idiomatic Rust with typed
  bindings; UI and media patterns become `@avante/ui-rune`, `@avante/render`,
  `@avante/media-compute` or site modules. Framework lock-in is discarded at
  the `distill` stage.

## Sync

- **Consumers pin, they do not vendor.** `shycodelix-site`, `clipfarm` and
  `avanteesports` each pin this repository its own way; `npm run sync` speaks
  all three languages and re-reads every write. The one exception is the
  site's `packages/avante-engine/src/agent.js`, a hand-kept copy of the agent
  half, held to parity by value.
- **Push order is upstream first.** `avante` moves, then the consumers it
  dispatched; every push fetches and merges first and never forces.
- **The guards that never move:** sponsors live only in the AI CLI / Buffy
  stream; PSX low-poly only in the Open World pause settings (off by default);
  8-bit only in the desktop's System Settings (off by default); no graphical
  asset is ever scaled below native.

## Consumer repos: a pass publishes, it never pushes

- **A pass holds this repository's token and nothing else.** Run `48704459589` is
  the proof: `git push` to `shycodelix-site` answers `403 ... denied to
  github-actions[bot]`. No secret is asked for to change that, because the route
  chosen for every consumer change is a patch set.
- **The route.** A pass reads the consumer (shallow clone, no writes), makes the
  change there, runs the gate there, cuts `patches/<name>/000N/<slug>.patch` plus
  a README into this repo, proves `git apply --check` on a clean tree of the same
  head, and commits and pushes **this repo only**. `scripts/lib/publish-patch.mjs`
  is the one implementation.
- **A failed gate publishes nothing** and the pass exits non-zero.
- **Success means published and proven against head X**, and it prints the patch
  path, the consumer head and the files. The row is marked `[x]` by whoever lands
  the patch, with the consumer's own commit as the proof, never the pass's.
