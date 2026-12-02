#!/usr/bin/env node
/**
 * Stage the runtime binaries that clipfarm ships inside its native installers.
 *
 * Reads `scripts/binaries.manifest.json`, downloads each pinned asset for one or
 * more Rust target triples, verifies it (SHA-256 from the upstream checksum file
 * first, a pinned hash second, a recorded lock third), extracts the binary and
 * writes it next to the app binary as `<tool>-<target-triple>[.exe]` so
 * cargo-packager picks it up. Nothing here needs a package manager: Node 18+ has
 * fetch, crypto and zlib built in.
 *
 * Usage:
 *   node scripts/fetch-binaries.mjs                       # host target, core profile
 *   node scripts/fetch-binaries.mjs --target aarch64-apple-darwin
 *   node scripts/fetch-binaries.mjs --profile full --list
 *   node scripts/fetch-binaries.mjs --target <triple> --stage whisper-cli=./whisper-cli
 *
 * Flags:
 *   -t, --target <triple>   Target triple (repeatable or comma separated).
 *                           Default: the host's triple.
 *   -d, --dest <dir>        Where to write the staged binaries.
 *                           Default: target/<triple>/release
 *   -p, --profile <name>    core (default) or full or all.
 *   -o, --only <tool>,...   Only these tools.
 *       --skip <tool>,...   Everything except these tools.
 *       --stage <tool>=<p>  Stage a locally built binary (whisper.cpp, Ollama)
 *                           for the selected target(s) instead of downloading.
 *       --list              Print the plan and exit without downloading.
 *       --verify-only       Re-verify already staged binaries, download nothing.
 *       --write-lock        Record observed hashes in scripts/binaries.lock.json
 *                           for sources that publish no checksum file.
 *       --force             Ignore the download cache and fetch again.
 *       --strict            Fail when an entry has no checksum source at all.
 */

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import * as fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const MANIFEST_PATH = path.join(ROOT, "scripts", "binaries.manifest.json");
const LOCK_PATH = path.join(ROOT, "scripts", "binaries.lock.json");
const CACHE_DIR = path.join(ROOT, ".cache", "binaries");
const REQUEST_TIMEOUT_MS = 60 * 60 * 1000;

const HOST_TRIPLES = {
  "linux-x64": "x86_64-unknown-linux-gnu",
  "linux-arm64": "aarch64-unknown-linux-gnu",
  "win32-x64": "x86_64-pc-windows-msvc",
  "win32-arm64": "aarch64-pc-windows-msvc",
  "darwin-arm64": "aarch64-apple-darwin",
  "darwin-x64": "x86_64-apple-darwin",
};

function note(message) {
  console.log(`  · ${message}`);
}

function ok(message) {
  console.log(`  ✓ ${message}`);
}

function warn(message) {
  console.warn(`  ! ${message}`);
}

function fail(message) {
  console.error(`\n  ✗ ${message}\n`);
  process.exit(1);
}

function splitWords(text) {
  return text
    .split(",")
    .map((word) => word.trim())
    .filter(Boolean);
}

function parseArgs(argv) {
  const options = {
    targets: [],
    dest: null,
    profile: "core",
    only: [],
    skip: [],
    stage: new Map(),
    list: false,
    verifyOnly: false,
    writeLock: false,
    force: false,
    strict: false,
  };

  function take(index, arg) {
    const next = argv[index];
    if (next === undefined) {
      fail(`${arg} needs a value`);
    }
    return next;
  }

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    switch (arg) {
      case "-t":
      case "--target":
        index += 1;
        options.targets.push(...splitWords(take(index, arg)));
        break;
      case "-d":
      case "--dest":
        index += 1;
        options.dest = take(index, arg);
        break;
      case "-p":
      case "--profile":
        index += 1;
        options.profile = take(index, arg);
        break;
      case "-o":
      case "--only":
        index += 1;
        options.only.push(...splitWords(take(index, arg)));
        break;
      case "--skip":
        index += 1;
        options.skip.push(...splitWords(take(index, arg)));
        break;
      case "--stage": {
        index += 1;
        const spec = take(index, arg);
        const separator = spec.indexOf("=");
        if (separator < 1 || separator === spec.length - 1) {
          fail(`--stage expects tool=path, got \`${spec}\``);
        }
        const tool = spec.slice(0, separator).trim();
        const binary = spec.slice(separator + 1).trim();
        options.stage.set(tool, path.resolve(ROOT, binary));
        break;
      }
      case "--list":
        options.list = true;
        break;
      case "--verify-only":
        options.verifyOnly = true;
        break;
      case "--write-lock":
        options.writeLock = true;
        break;
      case "--force":
        options.force = true;
        break;
      case "--strict":
        options.strict = true;
        break;
      case "-h":
      case "--help":
        console.log(helpText());
        process.exit(0);
        break;
      default:
        fail(`unknown argument \`${arg}\` (try --help)`);
    }
  }
  return options;
}

function helpText() {
  return [
    "Stage clipfarm's bundled runtime binaries.",
    "",
    "  node scripts/fetch-binaries.mjs [--target <triple>] [--dest <dir>] [--profile core|full|all]",
    "                                  [--only tool,...] [--skip tool,...] [--stage tool=path]",
    "                                  [--list] [--verify-only] [--write-lock] [--force] [--strict]",
    "",
  ].join("\n");
}

function hostTripleOrNull() {
  return HOST_TRIPLES[`${process.platform}-${process.arch}`] ?? null;
}

function hostTriple() {
  const triple = hostTripleOrNull();
  if (!triple) {
    fail(`no target triple known for ${process.platform}-${process.arch}; pass --target explicitly`);
  }
  return triple;
}

/** True when this machine can execute a binary for `triple`. */
function canExecute(triple) {
  const host = hostTripleOrNull();
  if (!host) {
    return false;
  }
  if (host === triple) {
    return true;
  }
  // x86_64 macOS binaries run on Apple silicon through Rosetta 2, which is
  // present on every current Mac; the reverse is not true.
  return host === "aarch64-apple-darwin" && triple === "x86_64-apple-darwin";
}

function sha256(text) {
  return createHash("sha256").update(text).digest("hex");
}

const GITHUB_HEADERS = {
  "User-Agent": "clipfarm-binaries",
  Accept: "application/vnd.github+json",
};

function githubHeaders() {
  const headers = { ...GITHUB_HEADERS };
  const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN;
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }
  return headers;
}

async function fetchText(url, headers = githubHeaders(), attempts = 3) {
  let lastError;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      const response = await fetch(url, {
        headers,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (!response.ok) {
        throw new Error(`${response.status} ${response.statusText} for ${url}`);
      }
      return await response.text();
    } catch (error) {
      lastError = error;
      if (attempt < attempts) {
        warn(`retrying ${url} (${error.message})`);
        await new Promise((resolve) => setTimeout(resolve, 2000 * attempt));
      }
    }
  }
  throw new Error(`could not read ${url}: ${lastError?.message ?? lastError}`);
}

async function releaseAssets(repo, release) {
  const url = `https://api.github.com/repos/${repo}/releases/tags/${release}`;
  const payload = JSON.parse(await fetchText(url));
  return (payload.assets ?? []).map((asset) => asset.name);
}

/** Pull `<hash>  <name>` out of a sha256sum-style checksum file. */
function parseChecksumFile(text, assetName) {
  const wanted = path.posix.basename(assetName);
  for (const raw of text.split(/\r?\n/)) {
    const match = raw.trim().match(/^([0-9a-fA-F]{64})\s+\*?(.+)$/);
    if (!match) {
      continue;
    }
    const name = path.posix.basename(match[2].trim());
    if (name === wanted || match[2].trim() === assetName) {
      return match[1].toLowerCase();
    }
  }
  return null;
}

async function sha256File(file) {
  const hash = createHash("sha256");
  const handle = await fs.open(file, "r");
  try {
    const buffer = Buffer.allocUnsafe(1024 * 1024);
    for (;;) {
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
      if (bytesRead === 0) {
        break;
      }
      hash.update(buffer.subarray(0, bytesRead));
    }
  } finally {
    await handle.close();
  }
  return hash.digest("hex");
}

async function isFile(file) {
  try {
    const stats = await fs.stat(file);
    return stats.isFile();
  } catch {
    return false;
  }
}

async function download(url, destination, expected, force) {
  if (!force && (await isFile(destination))) {
    const cached = await sha256File(destination);
    if (!expected || cached === expected) {
      note(`cache hit ${path.relative(ROOT, destination)}`);
      return cached;
    }
    warn(`cached copy of ${path.basename(destination)} no longer matches; fetching again`);
    await fs.rm(destination, { force: true });
  }

  await fs.mkdir(path.dirname(destination), { recursive: true });
  const partial = `${destination}.part`;
  note(`downloading ${url}`);
  const response = await fetch(url, {
    headers: { "User-Agent": "clipfarm-binaries" },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!response.ok || !response.body) {
    throw new Error(`${response.status} ${response.statusText} for ${url}`);
  }

  // Hash the bytes as they stream to disk, so a large FFmpeg archive is never
  // held in memory and a truncated download cannot pass verification.
  const hasher = createHash("sha256");
  const tee = new Transform({
    transform(chunk, _encoding, callback) {
      hasher.update(chunk);
      callback(null, chunk);
    },
  });
  const body = Readable.fromWeb(response.body);
  await pipeline(body, tee, createWriteStream(partial));

  const actual = hasher.digest("hex");
  if (expected && actual !== expected) {
    await fs.rm(partial, { force: true });
    throw new Error(
      `checksum mismatch for ${url}\n    expected ${expected}\n    actual   ${actual}`,
    );
  }
  await fs.rename(partial, destination);
  return actual;
}

function run(command, args, options = {}) {
  return execFileSync(command, args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    ...options,
  });
}

function extractZip(archive, directory) {
  if (process.platform === "win32") {
    // Windows ships bsdtar, which reads zip archives.
    run("tar", ["-xf", archive, "-C", directory]);
  } else {
    run("unzip", ["-q", "-o", archive, "-d", directory]);
  }
}

async function walk(directory) {
  const found = [];
  const entries = await fs.readdir(directory, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      found.push(...(await walk(full)));
    } else if (entry.isFile()) {
      found.push(full);
    }
  }
  return found;
}

async function findMember(directory, member) {
  if (!member) {
    return null;
  }
  const direct = path.join(directory, member);
  if (await isFile(direct)) {
    return direct;
  }
  const wanted = path.posix.basename(member);
  const matches = (await walk(directory))
    .filter((file) => path.basename(file) === wanted)
    .sort();
  return matches[0] ?? null;
}

async function materialize(archive, format, member, outputPath) {
  if (format === "binary") {
    await fs.copyFile(archive, outputPath);
    return;
  }
  const workdir = await fs.mkdtemp(path.join(os.tmpdir(), "clipfarm-bin-"));
  try {
    if (format === "gz") {
      const raw = gunzipSync(await fs.readFile(archive));
      await fs.writeFile(path.join(workdir, path.basename(member ?? archive)), raw);
    } else if (format === "tar.xz") {
      run("tar", ["-xJf", archive, "-C", workdir]);
    } else if (format === "tar.gz") {
      run("tar", ["-xzf", archive, "-C", workdir]);
    } else if (format === "zip") {
      extractZip(archive, workdir);
    } else {
      throw new Error(`unknown archive format \`${format}\``);
    }
    const source = await findMember(workdir, member ?? path.basename(archive).replace(/\.[^.]+$/, ""));
    if (!source) {
      throw new Error(`\`${member ?? "?"}\` is not inside ${path.basename(archive)}`);
    }
    await fs.copyFile(source, outputPath);
  } finally {
    await fs.rm(workdir, { recursive: true, force: true });
  }
}

async function resolveAsset(entry) {
  const source = entry.source;
  if (!source) {
    throw new Error(`entry ${entry.id} has no source`);
  }
  if (source.url) {
    return {
      url: source.url,
      assetName: source.assetName ?? path.posix.basename(new URL(source.url).pathname),
      cacheKey: `${sha256(source.url).slice(0, 16)}-${path.posix.basename(new URL(source.url).pathname)}`,
    };
  }
  const assets = await releaseAssets(source.repo, source.release);
  for (const pattern of source.assetPatterns ?? []) {
    const regex = new RegExp(pattern);
    const match = assets.filter((name) => regex.test(name)).sort()[0];
    if (match) {
      return {
        url: `https://github.com/${source.repo}/releases/download/${source.release}/${match}`,
        assetName: match,
        cacheKey: `${source.repo.replace("/", "_")}@${source.release}/${match}`,
      };
    }
  }
  throw new Error(
    `none of ${JSON.stringify(source.assetPatterns ?? [])} matched an asset of ` +
      `${source.repo}@${source.release} (assets: ${assets.slice(0, 8).join(", ")}…)`,
  );
}

async function expectedDigest(entry, assetName, lockKey, lock) {
  const source = entry.source ?? {};
  if (source.sha256) {
    return source.sha256.trim().toLowerCase();
  }
  if (source.checksumsUrl) {
    const digest = parseChecksumFile(await fetchText(source.checksumsUrl), assetName);
    if (!digest) {
      throw new Error(`no checksum for ${assetName} inside ${source.checksumsUrl}`);
    }
    return digest;
  }
  const locked = lock[lockKey];
  if (locked?.sha256) {
    return locked.sha256;
  }
  if ((entry.verification ?? "checksums") === "immutable-release") {
    return null;
  }
  return null;
}

function entryApplies(entry, target, options) {
  if (!entry.targets?.includes(target)) {
    return false;
  }
  const profiles = entry.profiles ?? ["core"];
  if (options.profile !== "all" && !profiles.includes(options.profile)) {
    // `full` includes everything the core profile installs.
    if (!(options.profile === "full" && profiles.includes("core"))) {
      return false;
    }
  }
  if (options.only.length > 0 && !options.only.includes(entry.tool)) {
    return false;
  }
  if (options.skip.includes(entry.tool)) {
    return false;
  }
  return true;
}

async function stageOne(entry, target, exeSuffix, options, lock, lockUpdates) {
  const fileName = `${entry.tool}-${target}${exeSuffix}`;
  const outputPath = path.join(options.dest, fileName);
  const lockKey = `${entry.id}@${target}`;

  if (options.verifyOnly) {
    if (!(await isFile(outputPath))) {
      throw new Error(`${path.relative(ROOT, outputPath)} is not staged yet`);
    }
    await verifyBinary(outputPath, entry, target);
    ok(`${fileName} verified`);
    return { tool: entry.tool, target, path: outputPath, verified: "staged" };
  }

  const staged = options.stage.get(entry.tool);
  if (staged) {
    if (!(await isFile(staged))) {
      throw new Error(`--stage ${entry.tool}=${staged} does not exist`);
    }
    await fs.mkdir(path.dirname(outputPath), { recursive: true });
    await fs.copyFile(staged, outputPath);
    if (!target.includes("windows")) {
      await fs.chmod(outputPath, 0o755);
    }
    const digest = await sha256File(outputPath);
    await verifyBinary(outputPath, entry, target);
    ok(`${fileName} staged from ${path.relative(ROOT, staged)} (sha256 ${digest.slice(0, 12)}…)`);
    return { tool: entry.tool, target, path: outputPath, verified: "local", sha256: digest };
  }

  const asset = await resolveAsset(entry);
  const expected = await expectedDigest(entry, asset.assetName, lockKey, lock);
  if (!expected && options.strict && (entry.verification ?? "checksums") !== "immutable-release") {
    throw new Error(
      `${entry.id}: no checksum source (add source.sha256 or source.checksumsUrl, ` +
        `or mark the entry verification: "immutable-release")`,
    );
  }
  const cachePath = path.join(CACHE_DIR, asset.cacheKey);
  const digest = await download(asset.url, cachePath, expected, options.force);

  if (expected) {
    ok(`${asset.assetName} sha256 matches upstream`);
  } else {
    warn(
      `${asset.assetName} has no upstream checksum; trusting the pinned release ` +
        `${entry.source.release ?? new URL(asset.url).pathname.split("/").at(-2)} only`,
    );
    lockUpdates[lockKey] = {
      url: asset.url,
      sha256: digest,
      recordedAt: new Date().toISOString(),
    };
  }

  await fs.mkdir(path.dirname(outputPath), { recursive: true });
  await materialize(cachePath, entry.source.format ?? "binary", entry.source.member, outputPath);
  if (!target.includes("windows")) {
    await fs.chmod(outputPath, 0o755);
  }
  await verifyBinary(outputPath, entry, target);
  ok(`${fileName} staged (sha256 ${digest.slice(0, 12)}…)`);
  return {
    tool: entry.tool,
    target,
    path: path.relative(ROOT, outputPath),
    sha256: digest,
    source: asset.url,
    license: entry.license ?? null,
    verified: expected ? "checksum" : "release-tag",
  };
}

async function verifyBinary(binary, entry, target) {
  const verify = entry.verify;
  if (!verify) {
    return;
  }
  if (!canExecute(target)) {
    note(`cannot run a ${target} binary here; skipping the runtime check for ${entry.tool}`);
    return;
  }
  let output = "";
  try {
    output = run(binary, verify.args ?? ["--version"]);
  } catch (error) {
    output = `${error.stdout ?? ""}${error.stderr ?? ""}`;
    if (output.trim() === "") {
      throw new Error(`${entry.tool} could not run: ${error.message}`);
    }
  }
  const wanted = verify.contains;
  if (wanted && !output.includes(wanted)) {
    throw new Error(
      `${entry.tool} for ${target} does not report \`${wanted}\`:\n` +
        output
          .split("\n")
          .slice(0, 6)
          .map((line) => `    ${line}`)
          .join("\n"),
    );
  }
  const first = output.split("\n").find((line) => line.trim() !== "");
  if (first) {
    ok(`${entry.tool}: ${first.trim().slice(0, 96)}`);
  }
}

async function readJson(file, fallback) {
  try {
    return JSON.parse(await fs.readFile(file, "utf8"));
  } catch {
    return fallback;
  }
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const manifest = await readJson(MANIFEST_PATH, null);
  if (!manifest) {
    fail(`could not read ${path.relative(ROOT, MANIFEST_PATH)}`);
  }
  const lock = await readJson(LOCK_PATH, {});

  const targets =
    options.targets.length > 0
      ? [...new Set(options.targets)]
      : [hostTriple()];
  for (const target of targets) {
    if (!manifest.targets?.[target]) {
      fail(
        `unknown target \`${target}\`; the manifest knows ` +
          `${Object.keys(manifest.targets ?? {}).join(", ")}`,
      );
    }
  }
  if (options.dest && targets.length > 1) {
    fail("--dest needs exactly one --target");
  }

  const plan = [];
  for (const target of targets) {
    for (const entry of manifest.entries) {
      if (!entryApplies(entry, target, options)) {
        continue;
      }
      plan.push({ entry, target });
    }
  }
  if (plan.length === 0) {
    note(`nothing to stage for ${targets.join(", ")} in the \`${options.profile}\` profile`);
    return;
  }

  if (options.list) {
    console.log(`\n  ${plan.length} binar${plan.length === 1 ? "y" : "ies"} for ${targets.join(", ")}\n`);
    for (const { entry, target } of plan) {
      const state = entry.enabled === false ? "skipped" : "stage";
      const where = entry.source
        ? entry.source.url ?? `${entry.source.repo}@${entry.source.release}`
        : "no upstream binary";
      console.log(`  ${state.padEnd(8)} ${`${entry.tool}-${target}`.padEnd(44)} ${where}`);
      if (entry.enabled === false && entry.note) {
        console.log(`           ${entry.note}`);
      }
    }
    console.log("");
    return;
  }

  const staged = [];
  const lockUpdates = {};
  const failures = [];
  for (const { entry, target } of plan) {
    if (entry.enabled === false) {
      note(`skipping ${entry.tool} for ${target}: ${entry.note ?? "marked disabled"}`);
      continue;
    }
    const dest = options.dest
      ? path.resolve(ROOT, options.dest)
      : path.join(ROOT, "target", target, "release");
    const exeSuffix = manifest.targets[target].exeSuffix ?? "";
    try {
      console.log(`\n  [${entry.id}]`);
      staged.push(
        await stageOne(entry, target, exeSuffix, { ...options, dest }, lock, lockUpdates),
      );
    } catch (error) {
      failures.push(`${entry.id}: ${error.message}`);
      console.error(`  ✗ ${error.message}`);
    }
  }

  if (staged.length > 0) {
    const reportDir = options.dest
      ? path.resolve(ROOT, options.dest)
      : path.join(ROOT, "target", targets[0], "release");
    await fs.mkdir(reportDir, { recursive: true });
    await fs.writeFile(
      path.join(reportDir, "clipfarm-binaries.json"),
      `${JSON.stringify({ generatedAt: new Date().toISOString(), binaries: staged }, null, 2)}\n`,
      "utf8",
    );
  }

  if (Object.keys(lockUpdates).length > 0) {
    if (options.writeLock) {
      await fs.writeFile(
        LOCK_PATH,
        `${JSON.stringify({ ...lock, ...lockUpdates }, null, 2)}\n`,
        "utf8",
      );
      ok(`recorded ${Object.keys(lockUpdates).length} hashes in scripts/binaries.lock.json`);
    } else {
      warn("some sources publish no checksum file; rerun with --write-lock to pin their hashes");
    }
  }

  console.log("");
  ok(`${staged.length} binar${staged.length === 1 ? "y" : "ies"} staged`);
  if (failures.length > 0) {
    fail(
      `${failures.length} entr${failures.length === 1 ? "y" : "ies"} failed:\n\n    ` +
        failures.join("\n    "),
    );
  }
}

await main();
