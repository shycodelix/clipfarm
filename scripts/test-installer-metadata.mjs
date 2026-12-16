//! Keep the native installer's metadata honest.
//!
//! The `.deb` runtime dependencies and the DMG's minimum system version are
//! written twice: in `crates/clipfarm-app/Cargo.toml` for a local
//! `cargo packager`, and in `.github/workflows/release.yml`, which generates the
//! config the release builds use. A hand edit to one copy leaves a release that
//! installs and never starts, so this reads both and fails when they disagree,
//! when a list is empty, or when the licence the installer embeds is missing.

import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));

/** The quoted strings of the first `depends = [ … ]` after `marker`. */
function dependsAfter(file, text, marker) {
  const start = text.indexOf(marker);
  assert.notEqual(start, -1, `${file} does not contain ${marker}`);
  const open = text.indexOf("depends = [", start);
  assert.notEqual(open, -1, `${file}: ${marker} has no depends list`);
  const close = text.indexOf("]", open);
  assert.notEqual(close, -1, `${file}: the depends list at ${marker} is not closed`);
  return [...text.slice(open, close).matchAll(/"([^"]+)"/g)].map((match) => match[1]);
}

/** The value of `key = "…"` after `marker`, if the file has one. */
function valueAfter(text, marker, key) {
  const start = text.indexOf(marker);
  if (start === -1) return undefined;
  const pattern = new RegExp(`^\\s*${key} = "([^"]+)"`, "m");
  return pattern.exec(text.slice(start))?.[1];
}

const manifest = "crates/clipfarm-app/Cargo.toml";
const manifestText = readFileSync(path.join(root, manifest), "utf8");
const workflow = ".github/workflows/release.yml";
const workflowText = readFileSync(path.join(root, workflow), "utf8");

const local = dependsAfter(manifest, manifestText, "[package.metadata.packager.deb]");
const released = dependsAfter(workflow, workflowText, "[deb]");
assert.ok(local.length > 0, `${manifest} declares no .deb runtime dependencies`);
assert.deepEqual(
  [...released].sort(),
  [...local].sort(),
  `${workflow}'s [deb] depends drifted from ${manifest}; the release would install without a runtime library`,
);

const category = valueAfter(manifestText, "[package.metadata.packager]", "category");
assert.ok(category, `${manifest} declares no packager category`);
assert.ok(
  workflowText.includes(`category = "${category}"`),
  `${workflow} does not generate the "${category}" category`,
);

const floor = valueAfter(manifestText, "[package.metadata.packager.macos]", "minimum-system-version");
assert.ok(floor, `${manifest} declares no macOS minimum-system-version`);
assert.equal(
  (workflowText.match(/minimum-system-version = "([^"]+)"/g) ?? []).length,
  2,
  `${workflow} must write the macOS floor in both the signed and unsigned branches`,
);
assert.ok(
  workflowText.includes(`minimum-system-version = "${floor}"`),
  `${workflow} disagrees with ${manifest} about the macOS floor`,
);

const licenseFile = valueAfter(manifestText, "[package.metadata.packager]", "license-file");
assert.ok(licenseFile, `${manifest} declares no license-file`);
const licensePath = path.resolve(path.join(root, path.dirname(manifest)), licenseFile);
assert.ok(existsSync(licensePath), `license-file names ${licensePath}, which does not exist`);

// The bundle identity the workflow refuses anything but must be the one the
// packager metadata declares — otherwise the check guards the wrong id.
const identifier = valueAfter(manifestText, "[package.metadata.packager]", "identifier");
assert.equal(
  identifier,
  "app.clipfarm.desktop",
  `${manifest} declares identifier ${identifier}, not app.clipfarm.desktop`,
);
assert.ok(
  workflowText.includes(`"[ \\$bundle_id" = "${identifier}" ]`) ||
    workflowText.includes(`[ "$bundle_id" = "${identifier}" ]`),
  `${workflow} does not refuse a bundle whose id is not ${identifier}`,
);

// A dependency the installer carries must be one the documentation explains;
// otherwise the list grows quietly and nobody knows why.
const binariesDoc = readFileSync(path.join(root, "docs/BINARIES.md"), "utf8");
for (const library of local) {
  assert.ok(
    binariesDoc.includes(library),
    `docs/BINARIES.md does not explain the runtime dependency ${library}`,
  );
}

// The clean-image step is the only proof the package runs; a later edit must
// not quietly reduce it to "the .deb installed".
for (const check of [
  "ls /usr/bin | grep -q '^clipfarm-app'",
  "ls /usr/bin | grep -q '^ffmpeg-'",
  "clipfarm doctor --json",
]) {
  assert.ok(
    workflowText.includes(check),
    `${workflow}'s clean-image smoke test no longer runs: ${check}`,
  );
}

// Two more release proofs are pinned the same way: the container records the
// dependency list it resolved with, and the DMG's Info.plist is read back and
// refused unless it declares the floor the manifest promises.
for (const check of [
  '-v "$GITHUB_STEP_SUMMARY:/summary"',
  "echo '### .deb runtime dependencies (as installed)' >> /summary",
  "echo \"- Package: $name ($version)\" >> /summary",
  "dpkg -S /usr/bin/clipfarm-app",
  "Print :LSMinimumSystemVersion",
  '[ "$value" = "12.0" ]',
  "Print :CFBundleIdentifier",
  '[ "$bundle_id" = "app.clipfarm.desktop" ]',
  "the .app carries no licence file",
  'find "$app" -iname',
  "VersionInfo.ProductVersion",
  "### Windows installer (as installed)",
  "NSIS installer file name carries no version",
  "does not match the artifact's",
  "'*uninstall*.exe'",
  "'Silent uninstall failed'",
  // The .deb is inspected before upload too: its contents must carry every
  // bundled tool and the FFmpeg licence, and the package must stay heavy
  // enough that a lost binary cannot pass the contents check by accident.
  'grep -qE "usr/bin/ffmpeg-${TARGET}$" deb-contents.txt',
  'grep -qE "usr/bin/ffprobe-${TARGET}$" deb-contents.txt',
  'grep -qE "usr/bin/yt-dlp-${TARGET}$" deb-contents.txt',
  'grep -q "FFMPEG-LICENSE.md" deb-contents.txt',
  '"$BYTES" -lt 20971520',
  "too small to contain the bundled binaries",
]) {
  assert.ok(
    workflowText.includes(check),
    `${workflow}'s release proof was weakened: ${check}`,
  );
}
// The smoke test and the pre-upload checks pick "the" .deb with a generic
// "ls dist/*.deb". That is only sound because the rebuild step writes
// dist/clipfarm-${{ matrix.target }}.deb and deletes the packager's own output
// (whose ar header is the reason the rebuild exists), so the glob can only
// resolve to the rebuilt package. Pin the whole chain, and the order: the
// rebuild must run before the smoke test that installs what it built.
assert.ok(
  workflowText.includes("dpkg-deb --build rebuilt dist/clipfarm-${{ matrix.target }}.deb"),
  `${workflow} no longer rebuilds the .deb to dist/clipfarm-<target>.deb`,
);
assert.ok(
  workflowText.includes("rm -f dist/clipfarm-app_*.deb"),
  `${workflow}'s rebuild step does not remove the packager's own .deb`,
);
for (const [step, name] of [
  ["deb=$(ls dist/*.deb | head -n 1)", "the .deb smoke test"],
  ["DEB=$(ls dist/*.deb | head -1)", "the pre-upload .deb checks"],
]) {
  assert.ok(workflowText.includes(step), `${workflow}: ${name} no longer picks the .deb by glob`);
}
// The smoke test must prove it installed the rebuilt package by name, so a
// step reorder cannot silently point it back at the packager's output.
assert.ok(
  workflowText.includes('[ "$name" = "clipfarm-${{ matrix.target }}.deb" ]'),
  `${workflow}'s smoke test does not refuse a .deb other than the rebuilt one`,
);
assert.ok(
  workflowText.indexOf("Rebuild .deb with dpkg-deb") <
    workflowText.indexOf("Smoke-test the .deb on clean Debian"),
  `${workflow}'s rebuild step must run before the smoke test that installs the .deb`,
);

// The smoke-test container must not pin a platform: on the arm64 runner the
// default image is already native, and emulation would lie about the result.
assert.ok(
  !/docker run --rm[^"']*--platform/.test(workflowText),
  `${workflow} pins a --platform on the smoke-test container`,
);

// The download page and the WinGet manifests must name the same release, so a
// published download never points at a version the packages do not describe.
const versions = [
  ...readFileSync(path.join(root, "README.md"), "utf8").matchAll(
    /releases\/download\/v([0-9]+\.[0-9]+\.[0-9]+)/g,
  ),
].map((match) => match[1]);
assert.ok(versions.length > 0, "README.md links no released download");
const tag = versions[0];
assert.ok(
  versions.every((version) => version === tag),
  `README.md links more than one release: ${[...new Set(versions)].join(", ")}`,
);
const manifests = path.join(root, "packaging", "winget", "shycodelix.clipfarm", tag);
assert.ok(
  existsSync(manifests),
  `README.md links v${tag}, but ${path.relative(root, manifests)} does not exist`,
);

// All three WinGet manifests must describe the version the directory names,
// carry the manifest type their file names promise, and pin the same schema
// version — so a schema bump is a conscious edit, never a silent one.
for (const [file, manifestType] of [
  ["shycodelix.clipfarm.yaml", "version"],
  ["shycodelix.clipfarm.locale.en-US.yaml", "defaultLocale"],
  ["shycodelix.clipfarm.installer.yaml", "installer"],
]) {
  const text = readFileSync(path.join(manifests, file), "utf8");
  const version = /^PackageVersion:\s*(\S+)$/m.exec(text)?.[1];
  assert.equal(
    version,
    tag,
    `${file} declares PackageVersion ${version}, not the ${tag} its directory names`,
  );
  const type = /^ManifestType:\s*(\S+)$/m.exec(text)?.[1];
  assert.equal(type, manifestType, `${file} declares ManifestType ${type}, not ${manifestType}`);
  assert.ok(
    /^ManifestVersion:\s*1\.6\.0$/m.test(text),
    `${file} pins ManifestVersion 1.6.0; a schema bump is a conscious edit`,
  );
}
const installerText = readFileSync(path.join(manifests, "shycodelix.clipfarm.installer.yaml"), "utf8");
assert.ok(
  installerText.includes(`/download/v${tag}/`),
  `the WinGet installer manifest does not download from the v${tag} release`,
);
// The URL must name the NSIS artifact the release workflow actually produces,
// so the download and the build cannot drift apart.
const artifact = `clipfarm-app_${tag}_x64-setup.exe`;
assert.ok(
  installerText.includes(artifact),
  `the WinGet installer manifest does not name the release artifact ${artifact}`,
);

// An installer is only as new as the engine it was built against, and neither
// the tag nor the file name says which one that is. Every release writes that
// down beside the artifacts, from the same manifest the build pins — so a
// downloaded installer can be traced to a revision instead of a date.
assert.ok(
  workflowText.includes("release-assets/RELEASE.json"),
  `${workflow} no longer records the engine its installers were built against`,
);
assert.ok(
  workflowText.includes('readFileSync("avante.manifest.json", "utf8")'),
  `${workflow}'s provenance does not read the manifest the build pins`,
);
assert.ok(
  workflowText.includes("engine: { version: engine.version, revision: engine.revision, source: engine.source }"),
  `${workflow}'s provenance does not name the engine revision it carries`,
);

console.log(
  `  installers · ${local.length} .deb depends · ${category} · macOS ${floor} · ` +
    `${path.relative(root, licensePath)} · winget v${tag} · engine in RELEASE.json`,
);
