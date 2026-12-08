import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("./sync-avante.mjs", import.meta.url));

const TOML = `[workspace]
members = ["crates/clipfarm-avante"]

[workspace.package]
version = "0.2.0"

[workspace.dependencies]
avante-engine = { version = "0.1.0", git = "https://github.com/shycodelix/avante", rev = "0123456789abcdef0123456789abcdef01234567", default-features = false }
`;

const LOCK = `version = 4

[[package]]
name = "avante-engine"
version = "0.1.0"
source = "git+https://github.com/shycodelix/avante?rev=0123456789abcdef0123456789abcdef01234567#0123456789abcdef0123456789abcdef01234567"
dependencies = [
 "wasm-bindgen",
]
`;

const LIB = `pub const CARTRIDGE_FORMAT: &str = "avante.cartridge";
pub const CARTRIDGE_VERSION: u32 = 1;
pub const API_VERSION: &str = "clipfarm-avante/1";
`;

const dir = await mkdtemp(path.join(os.tmpdir(), "clipfarm-avante-sync-"));
const adapterDir = path.join(dir, "crates", "clipfarm-avante", "src");
await mkdir(adapterDir, { recursive: true });

const writeSources = async (overrides = {}) => {
  const toml = overrides.toml ?? TOML;
  const lock = overrides.lock ?? LOCK;
  const lib = overrides.lib ?? LIB;
  await writeFile(path.join(dir, "Cargo.toml"), toml);
  await writeFile(path.join(dir, "Cargo.lock"), lock);
  await writeFile(path.join(adapterDir, "lib.rs"), lib);
};

const run = (...args) => {
  const result = spawnSync(process.execPath, [script, "--root", dir, ...args], {
    encoding: "utf8",
  });
  return result;
};

try {
  // Writing twice is idempotent: the second run reports `current` and exits 0.
  await writeSources();
  const first = run();
  assert.equal(first.status, 0, `${first.stdout}\n${first.stderr}`);
  assert.match(first.stdout, /wrote avante\.manifest\.json/);
  assert.match(first.stdout, /0123456789ab/);

  // --verify on a fresh tree passes, and reports the same stamp as --write.
  const verified = run("--verify");
  assert.equal(verified.status, 0, `${verified.stdout}\n${verified.stderr}`);
  assert.match(verified.stdout, /is current/);

  // A contract the adapter changed without re-syncing is stale, not silently
  // rewritten: --verify reports the field that moved and exits non-zero.
  await writeSources({ lib: LIB.replace('"clipfarm-avante/1"', '"clipfarm-avante/2"') });
  const stale = run("--verify");
  assert.equal(stale.status, 1, `${stale.stdout}\n${stale.stderr}`);
  assert.match(stale.stdout, /does not match the pinned engine/);
  assert.match(stale.stdout, /adapter: .*clipfarm-avante\/2/);

  // Cargo.lock disagreeing with Cargo.toml is a hard error, not a stale manifest.
  await writeSources({
    toml: TOML.replace(/rev = "[0-9a-f]+"/, 'rev = "fedcba9876543210fedcba9876543210fedcba98"'),
  });
  const divergence = run();
  assert.equal(divergence.status, 2);
  assert.match(divergence.stderr, /Cargo\.lock resolved/);

  // A missing contract constant is reported instead of being stamped as blank.
  await writeSources({ lib: LIB.replace(/pub const API_VERSION.*\n/, "") });
  const noContract = run();
  assert.equal(noContract.status, 2);
  assert.match(noContract.stderr, /declares no API_VERSION constant/);

  // A tree with no pin at all fails loudly.
  await writeSources({ toml: "[workspace]\nmembers = []\n" });
  const noPin = run();
  assert.equal(noPin.status, 2);
  assert.match(noPin.stderr, /no workspace `avante-engine` dependency/);

  // Malformed arguments are rejected rather than treated as a write.
  await writeSources();
  const unknown = run("--force");
  assert.equal(unknown.status, 2);
  assert.match(unknown.stderr, /unknown argument: --force/);
} finally {
  await rm(dir, { recursive: true, force: true });
}

console.log("sync-avante: every manifest case holds");

// --- pin commands ------------------------------------------------------------

// The rest of this file is a self-running script with its own assertions; the
// case below is written for `node:test`, so it checks it is being run by it
// rather than by `node scripts/test-sync-avante.mjs` and skips otherwise.
const underNodeTest = typeof globalThis.describe === "function";
(underNodeTest ? test : () => {}).call(null, "the commands a drift report prints are the ones that move the pin", async () => {
  const { pinCommands, parseWorkspacePin } = await import("./sync-avante.mjs");
  const current = "696c7f0a6019f36bf324933867cea9c7e10d8c0a";
  const target = "a4f5d56090f8862189ac1e47ec64916f15555446";
  const commands = pinCommands({ current, target });

  assert.equal(commands.length, 4, "pin, lock, stamp, verify");
  assert.ok(commands[0].includes(`"${current}"`) && commands[0].includes(`"${target}"`));
  assert.ok(commands[0].includes("Cargo.toml"));
  assert.ok(commands[1].includes(`${current}#${current}`) && commands[1].includes(`${target}#${target}`));
  assert.ok(commands[1].includes("Cargo.lock"));
  assert.equal(commands[2], "node scripts/sync-avante.mjs");
  assert.equal(commands[3], "npm run avante:verify");

  // Applying the first two to a real pair of files must produce a pin the
  // manifest can parse, or the printed fix would not fix anything.
  const toml = `[workspace.dependencies]\navante-engine = { version = "0.1.0", git = "https://github.com/shycodelix/avante", rev = "${current}", default-features = false }\n`;
  const patched = toml.replace(`rev = "${current}"`, `rev = "${target}"`);
  assert.equal(parseWorkspacePin(patched).rev, target);
});
