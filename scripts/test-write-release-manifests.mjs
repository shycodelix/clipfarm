import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const releaseDir = await mkdtemp(path.join(os.tmpdir(), "clipfarm-release-test-"));
const generator = fileURLToPath(new URL("./write-release-manifests.mjs", import.meta.url));
const windowsBytes = Buffer.from("windows installer fixture");

try {
  await writeFile(path.join(releaseDir, "clipfarm-app_1.2.3_x64-setup.exe"), windowsBytes);
  await writeFile(path.join(releaseDir, "clipfarm-app_1.2.3_aarch64.dmg"), "arm dmg fixture");
  await writeFile(path.join(releaseDir, "clipfarm-app_1.2.3_x86_64.dmg"), "intel dmg fixture");

  const result = spawnSync(process.execPath, [generator, releaseDir, "1.2.3"], { encoding: "utf8" });
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);

  const wingetInstaller = await readFile(
    path.join(releaseDir, "winget", "shycodelix.clipfarm.installer.yaml"),
    "utf8",
  );
  const expectedHash = createHash("sha256").update(windowsBytes).digest("hex");
  assert.match(wingetInstaller, new RegExp(`InstallerSha256: ${expectedHash}`));
  assert.match(wingetInstaller, /InstallerType: nullsoft/);

  const cask = await readFile(path.join(releaseDir, "clipfarm.rb"), "utf8");
  assert.match(cask, /on_arm do/);
  assert.match(cask, /on_intel do/);
} finally {
  await rm(releaseDir, { recursive: true, force: true });
}
