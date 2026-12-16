#!/usr/bin/env node
/* ---------------------------------------------------------------------------
   Stamp the pinned Avante Engine revision into `avante.manifest.json`.

   Clipfarm depends on the standalone engine by immutable git revision, so the
   only thing that can drift is the paperwork: the Cargo.toml pin, the revision
   Cargo.lock actually resolved, and the cartridge/API contract the adapter
   compiles against. This script reads those three sources, writes one
   deterministic manifest, and fails a build when they disagree.

   It is offline and dependency-free on purpose: a CI runner with no network
   still proves that the manifest matches the tree it is about to build.

   Usage:
     node scripts/sync-avante.mjs                   # write avante.manifest.json
     node scripts/sync-avante.mjs --verify          # fail (exit 1) when it drifts
     node scripts/sync-avante.mjs --root DIR        # operate on a fixture tree
     node scripts/sync-avante.mjs --print-commands  # the pin commands to run
   --------------------------------------------------------------------------- */

import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

/** Manifest schema version, bumped when the shape below changes. */
export const SCHEMA_VERSION = 1;
/** Where the manifest lives, relative to the repository root. */
export const MANIFEST_NAME = "avante.manifest.json";

const ENGINE_NAME = "avante-engine";
const ADAPTER_CRATE = "clipfarm-avante";

/**
 * What has to happen to make `current` into `target`, as copy-pasteable lines.
 *
 * A drift report that only says "70 commits behind" tells an operator the size
 * of the problem and not the fix. The commands depend only on where the
 * revision lives, so they are derived rather than remembered: the workspace pin
 * in `Cargo.toml`, the lock's own `source` line (which `cargo` rewrites and no
 * one edits by hand), and the manifest that stamps both.
 *
 * @param {{current: string, target: string, toml: string, lock: string, manifest: string}} state
 * @returns {string[]}
 */
export function pinCommands({ current, target, toml = "Cargo.toml", lock = "Cargo.lock", manifest = MANIFEST_NAME }) {
  return [
    `sed -i 's/rev = "${current}"/rev = "${target}"/' ${toml}`,
    `sed -i 's|rev=${current}#${current}|rev=${target}#${target}|' ${lock}`,
    "node scripts/sync-avante.mjs",
    "npm run avante:verify",
  ];
}

/**
 * Reads the workspace-level Avante pin out of Cargo.toml.
 *
 * @param {string} tomlText contents of the workspace Cargo.toml
 * @returns {{version: string, git: string, rev: string, workspaceVersion: string}}
 */
export function parseWorkspacePin(tomlText) {
  const dependency = /^[ \t]*avante-engine[ \t]*=[ \t]*\{([^}]*)\}/m.exec(tomlText);
  if (!dependency) {
    throw new Error(
      "Cargo.toml declares no workspace `avante-engine` dependency; the manifest has nothing to stamp",
    );
  }
  const fields = dependency[1];
  const version = /version[ \t]*=[ \t]*"([^"]+)"/.exec(fields);
  const git = /git[ \t]*=[ \t]*"([^"]+)"/.exec(fields);
  const rev = /rev[ \t]*=[ \t]*"([0-9a-f]{7,40})"/.exec(fields);
  if (!version || !git || !rev) {
    throw new Error(
      "the `avante-engine` dependency must pin an exact `version`, `git` URL and `rev`",
    );
  }

  const workspace = /^\[workspace\.package\]([\s\S]*?)(?=^\[|$(?![\s\S]))/m.exec(tomlText);
  const workspaceVersion = workspace && /^[ \t]*version[ \t]*=[ \t]*"([^"]+)"/m.exec(workspace[1]);
  if (!workspaceVersion) {
    throw new Error("Cargo.toml [workspace.package] declares no version");
  }

  return {
    version: version[1],
    git: git[1].replace(/\.git$/, ""),
    rev: rev[1],
    workspaceVersion: workspaceVersion[1],
  };
}

/**
 * Reads the revision Cargo.lock actually resolved for `avante-engine`.
 *
 * @param {string} lockText contents of Cargo.lock
 * @returns {{version: string, source: string, rev: string}}
 */
export function parseLockedEngine(lockText) {
  for (const block of lockText.split("[[package]]")) {
    if (!/^[ \t]*name[ \t]*=[ \t]*"avante-engine"[ \t]*$/m.test(block)) continue;
    const version = /^[ \t]*version[ \t]*=[ \t]*"([^"]+)"/m.exec(block);
    const source = /^[ \t]*source[ \t]*=[ \t]*"([^"]+)"/m.exec(block);
    const rev = source && /#([0-9a-f]{40})$/.exec(source[1]);
    if (!version || !source || !rev) {
      throw new Error("the avante-engine entry in Cargo.lock has no version or git revision");
    }
    return { version: version[1], source: source[1], rev: rev[1] };
  }
  throw new Error("Cargo.lock has no avante-engine package; run `cargo update` after editing the pin");
}

/**
 * Reads the adapter's public contract constants, which the manifest publishes.
 *
 * @param {string} libText contents of crates/clipfarm-avante/src/lib.rs
 * @returns {{apiVersion: string, cartridgeFormat: string, cartridgeVersion: number}}
 */
export function parseAdapterContract(libText) {
  const string = (name) => {
    const match = new RegExp(`pub const ${name}: &str = "([^"]+)";`).exec(libText);
    if (!match) throw new Error(`clipfarm-avante/src/lib.rs declares no ${name} constant`);
    return match[1];
  };
  const integer = (name) => {
    const match = new RegExp(`pub const ${name}: u32 = (\\d+);`).exec(libText);
    if (!match) throw new Error(`clipfarm-avante/src/lib.rs declares no ${name} constant`);
    return Number(match[1]);
  };
  return {
    apiVersion: string("API_VERSION"),
    cartridgeFormat: string("CARTRIDGE_FORMAT"),
    cartridgeVersion: integer("CARTRIDGE_VERSION"),
  };
}

/**
 * Builds the manifest from the three sources and refuses an inconsistent pin.
 *
 * @param {{pin: ReturnType<typeof parseWorkspacePin>, locked: ReturnType<typeof parseLockedEngine>, contract: ReturnType<typeof parseAdapterContract>}} sources
 * @returns {object}
 */
export function buildManifest({ pin, locked, contract }) {
  if (pin.version !== locked.version) {
    throw new Error(
      `Cargo.toml pins ${ENGINE_NAME} ${pin.version} but Cargo.lock resolved ${locked.version}`,
    );
  }
  if (locked.rev !== pin.rev) {
    throw new Error(
      `Cargo.toml pins revision ${pin.rev} but Cargo.lock resolved ${locked.rev}; run \`cargo update -p ${ENGINE_NAME}\``,
    );
  }

  const body = {
    schema: SCHEMA_VERSION,
    engine: {
      name: ENGINE_NAME,
      version: pin.version,
      revision: pin.rev,
      source: pin.git,
      resolved: locked.source,
    },
    adapter: {
      crate: ADAPTER_CRATE,
      version: pin.workspaceVersion,
      api: contract.apiVersion,
      cartridge: {
        format: contract.cartridgeFormat,
        version: contract.cartridgeVersion,
      },
    },
  };

  return {
    ...body,
    digest: `sha256:${createHash("sha256").update(JSON.stringify(body)).digest("hex")}`,
  };
}

/**
 * Renders a manifest as the exact bytes this repository commits.
 *
 * @param {object} manifest
 * @returns {string}
 */
export function renderManifest(manifest) {
  return `${JSON.stringify(manifest, null, 2)}\n`;
}

/**
 * Reads the repository sources and returns the manifest they describe.
 *
 * @param {string} root repository root
 * @returns {Promise<object>}
 */
export async function manifestForRoot(root) {
  const [toml, lock, lib] = await Promise.all([
    readFile(path.join(root, "Cargo.toml"), "utf8"),
    readFile(path.join(root, "Cargo.lock"), "utf8"),
    readFile(path.join(root, "crates", ADAPTER_CRATE, "src", "lib.rs"), "utf8"),
  ]);
  return buildManifest({
    pin: parseWorkspacePin(toml),
    locked: parseLockedEngine(lock),
    contract: parseAdapterContract(lib),
  });
}

/** One-line summary of what a manifest says, used by both modes. */
export function describeManifest(manifest) {
  return `${manifest.engine.name} ${manifest.engine.version} @ ${manifest.engine.revision.slice(0, 12)} (${manifest.adapter.api}, cartridge ${manifest.adapter.cartridge.format} v${manifest.adapter.cartridge.version})`;
}

/**
 * Writes or verifies the manifest for one tree.
 *
 * @param {{root: string, verify: boolean, log?: (line: string) => void}} options
 * @returns {Promise<{status: "created" | "updated" | "current" | "stale", manifest: object}>}
 */
export async function sync({ root, verify, log = () => {} }) {
  const manifest = await manifestForRoot(root);
  const rendered = renderManifest(manifest);
  const target = path.join(root, MANIFEST_NAME);
  const existing = await readFile(target, "utf8").catch((error) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });

  if (existing === rendered) {
    log(`${MANIFEST_NAME} is current: ${describeManifest(manifest)}`);
    return { status: "current", manifest };
  }

  if (verify) {
    if (existing === null) {
      log(`${MANIFEST_NAME} is missing; run \`npm run avante:sync\``);
    } else {
      log(
        `${MANIFEST_NAME} does not match the pinned engine (${describeManifest(manifest)}); run \`npm run avante:sync\``,
      );
      for (const key of ["schema", "engine", "adapter", "digest"]) {
        const before = JSON.stringify(existing ? JSON.parse(existing)[key] : null);
        const after = JSON.stringify(manifest[key]);
        if (before !== after) log(`  ${key}: ${before} -> ${after}`);
      }
    }
    return { status: "stale", manifest };
  }

  await writeFile(target, rendered, "utf8");
  log(`${existing === null ? "wrote" : "updated"} ${MANIFEST_NAME}: ${describeManifest(manifest)}`);
  return { status: existing === null ? "created" : "updated", manifest };
}

async function main(argv) {
  const verify = argv.includes("--verify");
  const printCommands = argv.includes("--print-commands");
  const rootIndex = argv.indexOf("--root");
  const root =
    rootIndex === -1
      ? path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
      : path.resolve(argv[rootIndex + 1] ?? ".");
  const known = new Set(["--verify", "--root", "--print-commands"]);
  const bare = argv.filter((value, index) => !known.has(value) && argv[index - 1] !== "--root");
  if (bare.length > 0) {
    console.error(`unknown argument: ${bare[0]}`);
    return 2;
  }

  try {
    const { status, manifest } = await sync({
      root,
      // Printing is a read-only rehearsal: nothing is written, so the drift is
      // reported the same way `--verify` reports it.
      verify: verify || printCommands,
      log: (line) => console.log(line),
    });
    if (printCommands) {
      let pinned = null;
      try {
        pinned = parseWorkspacePin(await readFile(path.join(root, "Cargo.toml"), "utf8"));
      } catch {
        // No workspace pin to move; the drift report above is all there is.
      }
      if (pinned && status !== "current") {
        console.log("\nto move the pin:");
        for (const command of pinCommands({
          current: pinned.rev,
          target: manifest.engine.revision,
          toml: "Cargo.toml",
          lock: "Cargo.lock",
          manifest: MANIFEST_NAME,
        })) {
          console.log(`  ${command}`);
        }
      }
      return 0;
    }
    return verify && status !== "current" ? 1 : 0;
  } catch (error) {
    console.error(`avante sync: ${error.message}`);
    return 2;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main(process.argv.slice(2));
}
