/* ---------------------------------------------------------------------------
   Plugin manifest alignment.

   The folder shape follows openai/plugins (commit b81fd9eb): one folder per
   plugin with `.codex-plugin/plugin.json`, optional `skills/`, `commands.json`
   and `mcp.json`. The runtime plugins in `./plugins/` stay JavaScript; this
   module validates the manifest so CLI, the Ava bot and CI read one shape.
   --------------------------------------------------------------------------- */

export const PLUGIN_MANIFEST_PATHS = Object.freeze([
  ".codex-plugin/plugin.json",
  ".avante-plugin/plugin.json",
  "plugin.json",
]);

export const PLUGIN_MANIFEST_VERSION = 1;

export const FREE_PLUGIN_LICENCES = Object.freeze([
  "MIT", "Apache-2.0", "BSD-2-Clause", "BSD-3-Clause", "ISC", "CC0-1.0", "Unlicense",
]);

const NAME = /^[a-z0-9][a-z0-9-]*$/;
const SEMVER = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/;
const SAFE_PATH = /^(\.\/)?[A-Za-z0-9._/-]+$/;

const isObject = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);
const present = (value) => typeof value === "string" && value.trim().length > 0;

/** All the reasons a manifest is invalid; empty means it validates. */
export function pluginManifestErrors(manifest) {
  const errors = [];
  if (!isObject(manifest)) return ["manifest must be an object"];
  if (!present(manifest.name) || !NAME.test(manifest.name)) errors.push("name must be lowercase kebab-case");
  if (!present(manifest.version) || !SEMVER.test(manifest.version)) errors.push("version must be semver");
  if (!present(manifest.description)) errors.push("description is required");
  if (!isObject(manifest.author) || !present(manifest.author.name)) errors.push("author.name is required");
  if (!present(manifest.license) || !FREE_PLUGIN_LICENCES.includes(manifest.license)) {
    errors.push(`license must be one of ${FREE_PLUGIN_LICENCES.join(", ")}`);
  }
  if (manifest.keywords !== undefined && (!Array.isArray(manifest.keywords) || manifest.keywords.some((word) => !present(word)))) {
    errors.push("keywords must be an array of strings");
  }
  const paths = [];
  if (manifest.skills !== undefined) {
    const list = Array.isArray(manifest.skills) ? manifest.skills : [manifest.skills];
    if (!list.length) errors.push("skills must name at least one folder");
    for (const entry of list) {
      if (!present(entry) || !SAFE_PATH.test(entry) || entry.includes("..")) errors.push(`unsafe skills path ${JSON.stringify(entry)}`);
      else paths.push(entry);
    }
  }
  if (manifest.commands !== undefined) {
    if (!Array.isArray(manifest.commands) && !present(manifest.commands)) errors.push("commands must be an array or a path");
    if (Array.isArray(manifest.commands)) {
      const seen = new Set();
      for (const command of manifest.commands) {
        if (isObject(command)) {
          if (!present(command.id) || !NAME.test(command.id)) errors.push("command id must be kebab-case");
          else if (seen.has(command.id)) errors.push(`duplicate command ${command.id}`);
          else seen.add(command.id);
          if (!present(command.summary)) errors.push(`command ${command.id || "?"} needs a summary`);
        } else if (!present(command)) {
          errors.push("command names must be strings");
        }
      }
    }
  }
  if (manifest.mcp !== undefined && manifest.mcp !== null) {
    if (typeof manifest.mcp === "string") {
      if (!SAFE_PATH.test(manifest.mcp) || manifest.mcp.includes("..")) errors.push("unsafe mcp path");
    } else if (Array.isArray(manifest.mcp)) {
      if (manifest.mcp.some((server) => !present(server))) errors.push("mcp server names must be strings");
    } else if (!isObject(manifest.mcp)) {
      errors.push("mcp must be a path, an array of server names or an object");
    }
  }
  if (manifest.interface !== undefined && !isObject(manifest.interface)) errors.push("interface must be an object");
  return errors;
}

/** Validate and return the normalized manifest. Throws a readable error. */
export function validatePluginManifest(manifest) {
  const errors = pluginManifestErrors(manifest);
  if (errors.length) throw new Error(`plugin manifest: ${errors.join("; ")}`);
  return {
    name: manifest.name,
    version: manifest.version,
    description: manifest.description.trim(),
    author: { ...manifest.author },
    license: manifest.license,
    keywords: manifest.keywords ? [...manifest.keywords] : [],
    skills: manifest.skills === undefined ? undefined : (Array.isArray(manifest.skills) ? [...manifest.skills] : [manifest.skills]),
    commands: Array.isArray(manifest.commands) ? manifest.commands.map((command) => (isObject(command) ? { ...command } : command)) : manifest.commands || null,
    mcp: manifest.mcp === undefined ? null : (isObject(manifest.mcp) ? { ...manifest.mcp } : Array.isArray(manifest.mcp) ? [...manifest.mcp] : manifest.mcp),
    repository: manifest.repository || "",
    homepage: manifest.homepage || "",
    interface: isObject(manifest.interface) ? { ...manifest.interface } : {},
  };
}

/** Build a manifest from a runtime plugin descriptor so the two cannot drift. */
export function manifestFromRuntimePlugin(descriptor) {
  return validatePluginManifest({
    name: descriptor.id,
    version: descriptor.version || "1.0.0",
    description: descriptor.summary,
    author: { name: descriptor.author || "shycodelix" },
    license: descriptor.licence,
    keywords: descriptor.keywords || ["avante", "runtime-plugin"],
    ...(descriptor.skills ? { skills: descriptor.skills } : {}),
    commands: descriptor.commands || [],
    mcp: descriptor.mcp || null,
    repository: "https://github.com/shycodelix/avante",
  });
}

export function manifestSummaryLine(manifest) {
  const checked = validatePluginManifest(manifest);
  return `${checked.name} ${checked.version} — ${checked.license} — ${checked.commands?.length || 0} command(s) — ${checked.mcp ? "mcp" : "no mcp"}`;
}
