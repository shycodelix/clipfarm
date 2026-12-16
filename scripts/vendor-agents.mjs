#!/usr/bin/env node
/* ---------------------------------------------------------------------------
   vendor-agents — keep absorbed agent/skill repositories whole under vendor/.

   Every repository in `registry/vendor-repos.json` is copied at its pinned
   commit into its own `vendor/<name>` folder with its own LICENSE and a
   provenance note. The registry stores a sha256 for every file in the tree.

     node scripts/vendor-agents.mjs --from <checkout-root>   # copy local checkouts
     node scripts/vendor-agents.mjs --clone                 # clone pinned commits
     node scripts/vendor-agents.mjs --check                 # prove the trees are whole
     node scripts/vendor-agents.mjs --from /tmp/absorb-src --name agents

   Files are never edited after vendoring; re-vendor instead.
   --------------------------------------------------------------------------- */

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { isPermissiveAbsorbLicence } from "../packages/avante-engine-sdk/src/absorb-ledger.js";

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
export const REGISTRY_PATH = "registry/vendor-repos.json";
export const PROVENANCE_NAME = "AVANTE-PROVENANCE.md";

const sha256 = (buffer) => createHash("sha256").update(buffer).digest("hex");

export function readRegistry(root = ROOT) {
  return JSON.parse(readFileSync(join(root, REGISTRY_PATH), "utf8"));
}

/** Every file under a directory, as sorted `/`-separated relative paths. */
export function walk(dir, base = dir) {
  const out = [];
  for (const name of readdirSync(dir).sort()) {
    if (name === ".git") continue;
    const full = join(dir, name);
    if (statSync(full).isDirectory()) out.push(...walk(full, base));
    else out.push(relative(base, full).split("\\").join("/"));
  }
  return out;
}

/** Digests of every file in a vendored folder, keyed from the repo root. */
export function digests(dir) {
  const files = {};
  let bytes = 0;
  for (const path of walk(dir)) {
    const data = readFileSync(join(dir, path));
    bytes += data.length;
    files[path] = sha256(data);
  }
  return { files, bytes };
}

export function provenanceText(entry) {
  return [
    "# Provenance",
    "",
    `This folder is the whole \`${entry.repo}\` repository at pinned commit`,
    `\`${entry.commit}\` on \`${entry.branch}\`, kept as its own part of Avante Engine.`,
    "",
    `- Repo: ${entry.repo}`,
    `- Branch: ${entry.branch}`,
    `- Pinned commit: ${entry.commit}`,
    `- Licence: ${entry.licence} (${entry.licenseFile})`,
    `- Licence sha256: ${entry.licenseSha256}`,
    `- Vendored date: ${entry.date}`,
    `- Manifest: ${REGISTRY_PATH}`,
    "",
    "Do not edit files here. Re-vendor at a new pinned commit instead.",
    "No file under vendor/ may be copied into Avante's MIT source tree.",
    "",
  ].join("\n");
}

/** Validate the pinned registry metadata before trusting its files. */
export function validateVendorRegistry(doc) {
  if (!doc || !Array.isArray(doc.repos) || doc.repos.length === 0) throw new Error("vendor registry has no repos array");
  const names = new Set();
  const folders = new Set();
  for (const [index, entry] of doc.repos.entries()) {
    if (!entry || typeof entry !== "object") throw new Error(`vendor repo ${index} is not an object`);
    const where = `vendor repo ${entry.name || index}`;
    if (typeof entry.name !== "string" || !entry.name.trim()) throw new Error(`${where} has no name`);
    if (names.has(entry.name)) throw new Error(`${where} repeats name ${entry.name}`);
    names.add(entry.name);
    if (!/^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(entry.repo || "")) throw new Error(`${where} needs a GitHub repo URL`);
    if (typeof entry.branch !== "string" || !entry.branch.trim()) throw new Error(`${where} has no branch`);
    if (!/^[0-9a-f]{40}$/.test(entry.commit || "")) throw new Error(`${where} needs a full 40-character commit`);
    if (entry.folder !== `vendor/${entry.name}`) throw new Error(`${where} folder must be vendor/${entry.name}`);
    if (folders.has(entry.folder)) throw new Error(`${where} repeats folder ${entry.folder}`);
    folders.add(entry.folder);
    if (!isPermissiveAbsorbLicence(entry.licence)) {
      throw new Error(`${where} licence ${entry.licence || "(empty)"} is refused: only a permissive licence that allows commercial use and changes may be vendored`);
    }
    if (typeof entry.licenseFile !== "string" || !entry.licenseFile.trim()) throw new Error(`${where} has no licenseFile`);
    if (!/^[0-9a-f]{64}$/.test(entry.licenseSha256 || "")) throw new Error(`${where} needs the licence file sha256`);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(entry.date || "")) throw new Error(`${where} needs a yyyy-mm-dd date`);
    if (entry.files !== undefined && (typeof entry.files !== "object" || entry.files === null || Array.isArray(entry.files))) {
      throw new Error(`${where} files must be an object map`);
    }
  }
  return doc;
}

/** Copy one checkout whole into its vendor folder and stamp the manifest. */
export function vendorRepo({ root = ROOT, entry, source, registry = null } = {}) {
  if (!source) throw new Error(`vendor-agents: a checkout for ${entry.name} is required`);
  validateVendorRegistry({ repos: [entry] });
  const target = join(root, entry.folder);
  rmSync(target, { recursive: true, force: true });
  mkdirSync(dirname(target), { recursive: true });
  cpSync(source, target, { recursive: true, dereference: true, filter: (path) => basename(path) !== ".git" });
  const licencePath = join(target, entry.licenseFile);
  if (!existsSync(licencePath)) throw new Error(`vendor-agents: ${entry.name} has no ${entry.licenseFile}`);
  const licenceHash = sha256(readFileSync(licencePath));
  if (licenceHash !== entry.licenseSha256) {
    throw new Error(`vendor-agents: ${entry.name} ${entry.licenseFile} is ${licenceHash}, pinned as ${entry.licenseSha256}`);
  }
  writeFileSync(join(target, PROVENANCE_NAME), provenanceText(entry), "utf8");
  const { files, bytes } = digests(target);
  const next = { ...entry, files, count: Object.keys(files).length, bytes };
  if (registry) {
    const at = registry.repos.findIndex((item) => item.name === entry.name);
    if (at >= 0) registry.repos[at] = next;
    writeFileSync(join(root, REGISTRY_PATH), `${JSON.stringify(registry, null, 2)}\n`, "utf8");
  }
  return next;
}

/** Check one vendor folder against its pinned manifest and licence. */
export function verifyRepo({ root = ROOT, entry } = {}) {
  const faults = [];
  const target = join(root, entry.folder);
  if (!existsSync(target)) return [`${entry.folder} is missing; run node scripts/vendor-agents.mjs --clone`];
  const expected = entry.files && typeof entry.files === "object" ? entry.files : {};
  const expectedPaths = Object.keys(expected).sort();
  if (expectedPaths.length === 0) faults.push(`${entry.name}: manifest lists no files; vendoring has not stamped it yet`);
  const actualPaths = walk(target);
  const actualSet = new Set(actualPaths);
  const expectedSet = new Set(expectedPaths);
  for (const path of expectedPaths) {
    if (!actualSet.has(path)) faults.push(`${entry.folder}/${path} is missing`);
    else {
      const got = sha256(readFileSync(join(target, path)));
      if (got !== expected[path]) faults.push(`${entry.folder}/${path} changed after it was vendored`);
    }
  }
  for (const path of actualPaths) {
    if (!expectedSet.has(path)) faults.push(`${entry.folder}/${path} is not in the pinned manifest`);
  }
  if (Object.keys(expected).some((path) => path === ".git" || path.startsWith(".git/"))) faults.push(`${entry.name}: .git travelled into the vendor folder`);
  if (Object.keys(expected).some((path) => path.startsWith("../") || path.startsWith("/"))) faults.push(`${entry.name}: manifest path escapes the folder`);
  const licencePath = join(target, entry.licenseFile);
  if (!existsSync(licencePath)) faults.push(`${entry.folder}/${entry.licenseFile} is missing`);
  else {
    const licence = readFileSync(licencePath);
    if (sha256(licence) !== entry.licenseSha256) faults.push(`${entry.folder}/${entry.licenseFile} does not match the pinned licence sha256`);
  }
  const provenancePath = join(target, PROVENANCE_NAME);
  if (!existsSync(provenancePath)) faults.push(`${entry.folder}/${PROVENANCE_NAME} is missing`);
  else {
    const note = readFileSync(provenancePath, "utf8");
    for (const needle of [entry.repo, entry.branch, entry.commit, entry.licence, entry.licenseSha256, entry.date]) {
      if (!note.includes(needle)) faults.push(`${entry.folder}/${PROVENANCE_NAME} does not name ${needle}`);
    }
  }
  return faults;
}

export function verifyVendorRepos({ root = ROOT, registry = readRegistry(root) } = {}) {
  validateVendorRegistry(registry);
  const faults = [];
  for (const entry of registry.repos) faults.push(...verifyRepo({ root, entry }));
  return faults;
}

function cloneAt(repo, commit) {
  const dir = mkdtempSync(join(tmpdir(), "avante-vendor-"));
  const run = (args) => execFileSync("git", args, { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  run(["init", "--quiet"]);
  run(["remote", "add", "origin", repo]);
  run(["fetch", "--quiet", "--depth", "1", "origin", commit]);
  run(["checkout", "--quiet", "FETCH_HEAD"]);
  return dir;
}

export function main(argv = process.argv.slice(2), { root = ROOT } = {}) {
  const registry = readRegistry(root);
  validateVendorRegistry(registry);
  const nameAt = argv.indexOf("--name");
  const only = nameAt >= 0 ? argv[nameAt + 1] : null;
  const entries = only ? registry.repos.filter((entry) => entry.name === only) : registry.repos;
  if (only && entries.length === 0) {
    console.error(`vendor-agents: no repo named ${only}`);
    return 2;
  }
  if (argv.includes("--check")) {
    const faults = [];
    for (const entry of entries) faults.push(...verifyRepo({ root, entry }));
    if (faults.length) {
      for (const fault of faults) console.error(`vendor-agents: ${fault}`);
      console.error(`vendor-agents: ${faults.length} fault(s)`);
      return 1;
    }
    console.log(`vendor-agents: ${entries.length} repos whole, every file matches its pinned sha256 manifest`);
    return 0;
  }
  const fromAt = argv.indexOf("--from");
  if (argv.includes("--clone") || fromAt >= 0) {
    const base = fromAt >= 0 ? resolve(argv[fromAt + 1]) : null;
    for (const entry of entries) {
      const cloned = !base;
      const source = base ? join(base, entry.name) : cloneAt(entry.repo, entry.commit);
      if (base && !existsSync(source)) {
        console.error(`vendor-agents: ${source} does not exist`);
        return 1;
      }
      const next = vendorRepo({ root, entry, source, registry });
      if (cloned) rmSync(source, { recursive: true, force: true });
      console.log(`vendor-agents: ${entry.name} -> ${entry.folder} (${next.count} files, ${next.bytes} bytes)`);
    }
    return 0;
  }
  console.error("vendor-agents — usage: --from <dir> | --clone | --check [--name <repo>]");
  return 2;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exit(main());
}
