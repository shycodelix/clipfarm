#!/usr/bin/env node
/* ---------------------------------------------------------------------------
   check-embedded — the consumer's own gate for its offline engine copy.

   Master brief section 20: a consumer builds from `packages/avante-embedded/`
   and never fetches the engine repo. This file reads no network. It checks
   every digest in `embedded.manifest.json`, then imports the copy and makes it
   answer. A copy that needs the engine repo fails here.

   Copied into each consumer by `scripts/passes/R-020-embedded.mjs`.
   --------------------------------------------------------------------------- */

import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const PKG = join(ROOT, "packages", "avante-embedded");
const MANIFEST = join(PKG, "embedded.manifest.json");

const faults = [];
if (!existsSync(MANIFEST)) faults.push("packages/avante-embedded/embedded.manifest.json is missing");
if (!faults.length) {
  const manifest = JSON.parse(readFileSync(MANIFEST, "utf8"));
  for (const [path, digest] of Object.entries(manifest.files)) {
    const full = join(PKG, path);
    if (!existsSync(full)) {
      faults.push(`${path} is in the manifest but not on disk`);
      continue;
    }
    const actual = createHash("sha256").update(readFileSync(full)).digest("hex");
    if (actual !== digest) faults.push(`${path} does not match its digest`);
  }
  for (const name of manifest.documents || []) {
    if (!existsSync(join(PKG, "docs", name))) faults.push(`docs/${name} is missing`);
  }

  if (!faults.length) {
    const sdk = await import(pathToFileURL(join(PKG, "src", "index.js")).href);
    if (typeof sdk.createDataModel !== "function") faults.push("the copy does not export createDataModel");
    else if (sdk.createDataModel().size !== 6) faults.push("the copy's data model has the wrong roots");
    if (typeof sdk.createPluginHost !== "function") faults.push("the copy does not export createPluginHost");
    else if (sdk.createPluginHost().list().length !== 7) faults.push("the copy does not load all seven plugins");
    const policy = await import(pathToFileURL(join(PKG, "src", "policy.js")).href);
    if (typeof policy.pickLane !== "function") faults.push("the copy does not export pickLane from policy");
  }
}

if (faults.length) {
  console.error(`embedded: ${faults.length} fault(s)\n  ${faults.join("\n  ")}`);
  process.exit(1);
}
console.log("embedded: the copy is whole, and it answers with no network");
