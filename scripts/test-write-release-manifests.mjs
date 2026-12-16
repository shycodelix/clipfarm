import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { appendFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const generator = fileURLToPath(new URL("./write-release-manifests.mjs", import.meta.url));

async function runGenerator(releaseDir, version) {
  return spawnSync(process.execPath, [generator, releaseDir, version], { encoding: "utf8" });
}

const releaseDir = await mkdtemp(path.join(os.tmpdir(), "clipfarm-release-test-"));
const windowsBytes = Buffer.from("windows installer fixture");
try {
  await writeFile(path.join(releaseDir, "clipfarm-app_1.2.3_x64-setup.exe"), windowsBytes);
  await writeFile(path.join(releaseDir, "clipfarm-app_1.2.3_aarch64.dmg"), "arm dmg fixture");
  await writeFile(path.join(releaseDir, "clipfarm-app_1.2.3_x86_64.dmg"), "intel dmg fixture");

  const result = await runGenerator(releaseDir, "1.2.3");
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);

  const versionManifest = await readFile(
    path.join(releaseDir, "winget", "shycodelix.clipfarm.yaml"),
    "utf8",
  );
  assert.match(versionManifest, /PackageIdentifier: shycodelix\.clipfarm/);
  assert.match(versionManifest, /PackageVersion: 1\.2\.3/);

  const localeManifest = await readFile(
    path.join(releaseDir, "winget", "shycodelix.clipfarm.locale.en-US.yaml"),
    "utf8",
  );
  assert.match(localeManifest, /PackageLocale: en-US/);
  assert.match(localeManifest, /Moniker: clipfarm/);
  assert.match(
    localeManifest,
    /ReleaseNotesUrl: https:\/\/github\.com\/shycodelix\/clipfarm\/releases\/tag\/v1\.2\.3/,
  );
  assert.match(localeManifest, /ManifestType: defaultLocale/);

  const installerManifestPath = path.join(
    releaseDir,
    "winget",
    "shycodelix.clipfarm.installer.yaml",
  );
  const installerManifest = await readFile(installerManifestPath, "utf8");
  const expectedHash = createHash("sha256").update(windowsBytes).digest("hex");
  assert.match(installerManifest, new RegExp(`InstallerSha256: ${expectedHash}`));
  assert.match(installerManifest, /InstallerType: nullsoft/);
  assert.match(installerManifest, /Scope: user/);
  assert.match(installerManifest, /Upgrade: \/S/);
  assert.match(installerManifest, /InstallerUrl: https:\/\/github\.com\//);

  const caskPath = path.join(releaseDir, "clipfarm.rb");
  const cask = await readFile(caskPath, "utf8");
  assert.match(cask, /on_arm do/);
  assert.match(cask, /on_intel do/);
  const armHash = createHash("sha256").update("arm dmg fixture").digest("hex");
  const intelHash = createHash("sha256").update("intel dmg fixture").digest("hex");
  assert.match(cask, new RegExp(`sha256 "${armHash}"`));
  assert.match(cask, new RegExp(`sha256 "${intelHash}"`));

  // The YAML and the cask are only parsed by Ruby. Asserting on `ruby` here
  // made the whole node suite unrunnable on a runner without it, which is how a
  // real failure elsewhere hides behind a missing interpreter. The files and
  // their contents are asserted above; only the parse is conditional.
  const rubyAvailable =
    process.platform !== "win32" &&
    spawnSync("ruby", ["--version"], { encoding: "utf8" }).status === 0;
  if (process.platform !== "win32" && !rubyAvailable) {
    // stdout is easy to lose in a CI log; the job summary is where a skipped
    // assertion gets seen, so it is written there too when GitHub provides it.
    const note = "skip: ruby is not installed, so the YAML and the cask were not parsed";
    console.log(note);
    if (process.env.GITHUB_STEP_SUMMARY) {
      await appendFile(process.env.GITHUB_STEP_SUMMARY, `- ${note}\n`);
    }
  }

  if (rubyAvailable) {
    const yaml = spawnSync(
      "ruby",
      [
        "-e",
        "require 'yaml'; ARGV.each { |file| YAML.parse_file(file) }",
        versionManifestPath(releaseDir),
        path.join(releaseDir, "winget", "shycodelix.clipfarm.locale.en-US.yaml"),
        installerManifestPath,
      ],
      { encoding: "utf8" },
    );
    assert.equal(yaml.status, 0, `${yaml.stdout}\n${yaml.stderr}`);
    const ruby = spawnSync("ruby", ["-c", caskPath], { encoding: "utf8" });
    assert.equal(ruby.status, 0, `${ruby.stdout}\n${ruby.stderr}`);
  }
} finally {
  await rm(releaseDir, { recursive: true, force: true });
}

const partialDir = await mkdtemp(path.join(os.tmpdir(), "clipfarm-release-partial-"));
try {
  await writeFile(path.join(partialDir, "clipfarm-app_2.0.0-rc.1_x64-setup.exe"), "installer");
  await writeFile(path.join(partialDir, "clipfarm-app_2.0.0-rc.1_aarch64.dmg"), "arm only");
  const result = await runGenerator(partialDir, "2.0.0-rc.1");
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.match(
    await readFile(path.join(partialDir, "winget", "shycodelix.clipfarm.yaml"), "utf8"),
    /PackageVersion: 2\.0\.0-rc\.1/,
  );
  await assert.rejects(readFile(path.join(partialDir, "clipfarm.rb")), { code: "ENOENT" });
} finally {
  await rm(partialDir, { recursive: true, force: true });
}

const missingInstallerDir = await mkdtemp(path.join(os.tmpdir(), "clipfarm-release-missing-"));
try {
  const result = await runGenerator(missingInstallerDir, "1.2.3");
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Missing Windows installer/);
} finally {
  await rm(missingInstallerDir, { recursive: true, force: true });
}

function versionManifestPath(releaseDir) {
  return path.join(releaseDir, "winget", "shycodelix.clipfarm.yaml");
}
