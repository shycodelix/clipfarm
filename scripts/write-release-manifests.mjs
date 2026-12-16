import { createHash } from "node:crypto";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import path from "node:path";

const [releaseDir, version] = process.argv.slice(2);
if (!releaseDir || !version || !/^\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/.test(version)) {
  throw new Error("Usage: node scripts/write-release-manifests.mjs <release-assets-dir> <version>");
}

const assets = await readdir(releaseDir);
const windowsInstaller = assets.find((name) => name === `clipfarm-app_${version}_x64-setup.exe`);
if (!windowsInstaller) {
  throw new Error(`Missing Windows installer for ${version}`);
}

async function sha256(filename) {
  const bytes = await readFile(path.join(releaseDir, filename));
  return createHash("sha256").update(bytes).digest("hex");
}

const baseUrl = `https://github.com/shycodelix/clipfarm/releases/download/v${version}`;
const installerHash = await sha256(windowsInstaller);
const manifestDir = path.join(releaseDir, "winget");
await mkdir(manifestDir, { recursive: true });

await writeFile(
  path.join(manifestDir, "shycodelix.clipfarm.yaml"),
  `PackageIdentifier: shycodelix.clipfarm\nPackageVersion: ${version}\nDefaultLocale: en-US\nManifestType: version\nManifestVersion: 1.6.0\n`,
);
await writeFile(
  path.join(manifestDir, "shycodelix.clipfarm.locale.en-US.yaml"),
  [
    "PackageIdentifier: shycodelix.clipfarm",
    `PackageVersion: ${version}`,
    "PackageLocale: en-US",
    "Publisher: shycodelix",
    "PackageName: clipfarm",
    "Moniker: clipfarm",
    "ShortDescription: Local-first desktop studio for turning long videos into short clips.",
    "Description: clipfarm finds review-ready moments in local video or a VOD, then helps trim, caption, reframe, and export short-form clips. Processing runs locally.",
    "License: MIT",
    "Copyright: Copyright (c) clipfarm contributors",
    "PackageUrl: https://github.com/shycodelix/clipfarm",
    "PublisherUrl: https://github.com/shycodelix",
    `ReleaseNotesUrl: https://github.com/shycodelix/clipfarm/releases/tag/v${version}`,
    "Tags:",
    "  - video",
    "  - editing",
    "  - clips",
    "  - creator",
    "ManifestType: defaultLocale",
    "ManifestVersion: 1.6.0",
    "",
  ].join("\n"),
);
await writeFile(
  path.join(manifestDir, "shycodelix.clipfarm.installer.yaml"),
  [
    "PackageIdentifier: shycodelix.clipfarm",
    `PackageVersion: ${version}`,
    "InstallerLocale: en-US",
    "InstallerType: nullsoft",
    "Installers:",
    "  - Architecture: x64",
    "    Scope: user",
    `    InstallerUrl: ${baseUrl}/${windowsInstaller}`,
    `    InstallerSha256: ${installerHash}`,
    "    InstallerSwitches:",
    "      Silent: /S",
    "      SilentWithProgress: /S",
    "      Upgrade: /S",
    "ManifestType: installer",
    "ManifestVersion: 1.6.0",
    "",
  ].join("\n"),
);

const armDmg = assets.find((name) => name.includes("aarch64") && name.endsWith(".dmg"));
const intelDmg = assets.find((name) => name.includes("x86_64") && name.endsWith(".dmg"));
if (armDmg && intelDmg) {
  const [armHash, intelHash] = await Promise.all([sha256(armDmg), sha256(intelDmg)]);
  const cask = [
    'cask "clipfarm" do',
    `  version "${version}"`,
    "  on_arm do",
    `    url "${baseUrl}/${armDmg}"`,
    `    sha256 "${armHash}"`,
    "  end",
    "  on_intel do",
    `    url "${baseUrl}/${intelDmg}"`,
    `    sha256 "${intelHash}"`,
    "  end",
    '  name "clipfarm"',
    '  desc "Local-first desktop studio for short-form video clips"',
    '  homepage "https://github.com/shycodelix/clipfarm"',
    '  app "clipfarm.app"',
    "end",
    "",
  ].join("\n");
  await writeFile(path.join(releaseDir, "clipfarm.rb"), cask);
} else {
  console.warn("Skipping Homebrew cask: both Apple-silicon and Intel DMGs are required");
}

console.log(`Generated WinGet manifests for ${version}${armDmg && intelDmg ? " and the Homebrew cask" : ""}`);
