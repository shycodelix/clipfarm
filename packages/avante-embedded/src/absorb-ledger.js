/* ---------------------------------------------------------------------------
   The absorb ledger's rules, as data and pure checks.

   The ledgers themselves live in `registry/absorb-ledger.json` (one row per
   link Andy sent) and `registry/absorb-candidates.json` (fonts, icon sets and
   capture tools that may not be adopted until a bundle-size check passes).
   --------------------------------------------------------------------------- */

export const ABSORB_LINK_COUNT = 51;

/** Licences that may be copied or adapted into this MIT repository. */
export const PERMISSIVE_ABSORB_LICENCES = Object.freeze([
  "MIT", "Apache-2.0", "BSD-2-Clause", "BSD-3-Clause", "ISC", "CC0-1.0", "Unlicense", "OFL-1.1", "CC-BY-4.0", "CC-BY-3.0",
]);

/** Licences that stay outside the MIT tree: optional external tools, values or study only. */
export const RESTRICTED_ABSORB_LICENCES = Object.freeze([
  "GPL-3.0", "AGPL-3.0", "LGPL-3.0", "LicenseRef-Remotion", "LicenseRef-Figma-Developer-Terms", "LicenseRef-GSAP-Standard-No-Charge", "NOASSERTION",
]);

export function isPermissiveAbsorbLicence(spdx) {
  return PERMISSIVE_ABSORB_LICENCES.includes(String(spdx || "").trim());
}

/** Copyleft licences allowed only for a whole, opt-in vendor part, never in MIT code. */
export const COPYLEFT_VENDOR_LICENCES = Object.freeze(["GPL-3.0"]);

export function isCopyleftVendorLicence(spdx) {
  return COPYLEFT_VENDOR_LICENCES.includes(String(spdx || "").trim());
}

/** A whole vendor tree may be permissive, or a copyleft part that opts in and stays separate. */
export function isWholeVendorAbsorbLicence(spdx) {
  return isPermissiveAbsorbLicence(spdx) || isCopyleftVendorLicence(spdx);
}

function nonEmptyString(value) {
  return typeof value === "string" && value.trim().length > 0;
}

function stringList(value) {
  return Array.isArray(value) && value.length > 0 && value.every(nonEmptyString);
}

/** Validate the 51-row ledger. Throws on the first rule broken. */
export function validateAbsorbLedger(doc) {
  if (!doc || typeof doc !== "object" || !Array.isArray(doc.rows)) throw new Error("absorb ledger has no rows array");
  if (doc.rows.length !== ABSORB_LINK_COUNT) throw new Error(`absorb ledger has ${doc.rows.length} rows, expected ${ABSORB_LINK_COUNT}`);
  const links = new Set();
  const copiedByPath = new Map();
  for (const [index, row] of doc.rows.entries()) {
    const where = `ledger row ${row?.link ?? index + 1}`;
    if (!row || typeof row !== "object") throw new Error(`${where} is not an object`);
    if (!Number.isInteger(row.link) || row.link < 1 || row.link > ABSORB_LINK_COUNT) throw new Error(`${where} has an invalid link number`);
    if (links.has(row.link)) throw new Error(`${where} repeats link ${row.link}`);
    links.add(row.link);
    if (!nonEmptyString(row.repo)) throw new Error(`${where} has no repo`);
    if (!/^[0-9a-f]{40}$/.test(row.commit || "")) throw new Error(`${where} needs a full 40-character commit`);
    if (!nonEmptyString(row.spdx)) throw new Error(`${where} has no SPDX id`);
    if (!nonEmptyString(row.taken)) throw new Error(`${where} has no taken field`);
    if (!nonEmptyString(row.skipped)) throw new Error(`${where} has no skipped field`);
    if (!nonEmptyString(row.speed)) throw new Error(`${where} has no speed field; say "not about speed" when it is not`);
    if (row.licenseFile !== null && !nonEmptyString(row.licenseFile)) throw new Error(`${where} needs licenseFile or null`);
    if (row.licenseSha256 !== null && row.licenseSha256 !== undefined && !/^[0-9a-f]{64}$/.test(row.licenseSha256)) {
      throw new Error(`${where} has an invalid licenseSha256`);
    }
    if (row.copied !== undefined && !Array.isArray(row.copied)) throw new Error(`${where} copied must be an array`);
    const copied = row.copied || [];
    if (copied.length) {
      if (!isPermissiveAbsorbLicence(row.spdx)) throw new Error(`${where} copies files under ${row.spdx}; only a permissive licence may be copied`);
      if (!nonEmptyString(row.licenseFile) || !/^[0-9a-f]{64}$/.test(row.licenseSha256 || "")) {
        throw new Error(`${where} copies files without a pinned licence file and its SHA-256`);
      }
      for (const file of copied) {
        if (!nonEmptyString(file) || file.startsWith("/") || file.includes("..")) throw new Error(`${where} has an unsafe copied path`);
        if (copiedByPath.has(file)) throw new Error(`${where} copies ${file}, already copied by link ${copiedByPath.get(file)}`);
        copiedByPath.set(file, row.link);
      }
    }
    if (row.copiedRepos !== undefined) {
      if (!stringList(row.copiedRepos)) throw new Error(`${where} copiedRepos must be a list of non-empty strings`);
      for (const repo of row.copiedRepos) {
        if (repo !== row.repo) throw new Error(`${where} copiedRepos names ${repo}, not its own repo ${row.repo}`);
      }
    }
  }
  for (let link = 1; link <= ABSORB_LINK_COUNT; link += 1) {
    if (!links.has(link)) throw new Error(`absorb ledger is missing link ${link}`);
  }
  return doc;
}

/**
 * Every repo that copied at least one file, mapped to its ledger row(s).
 * A repo linked more than once (for example openai/skills) has one row per link;
 * copied file paths are still unique across the whole ledger.
 */
export function copiedRepos(doc) {
  validateAbsorbLedger(doc);
  const map = new Map();
  for (const row of doc.rows) {
    if (!(row.copied || []).length) continue;
    const key = `${row.repo}@${row.commit}`;
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(row);
  }
  return map;
}

/** Validate a candidate adoption: no paid/GPL adoption, and no adoption before a measured bundle check. */
export function candidateErrors(candidate) {
  const errors = [];
  if (!candidate || typeof candidate !== "object") return ["candidate must be an object"];
  if (!nonEmptyString(candidate.id)) errors.push("candidate needs an id");
  if (!nonEmptyString(candidate.repo)) errors.push("candidate needs a repo");
  if (!/^[0-9a-f]{40}$/.test(candidate.commit || "")) errors.push("candidate needs a full commit");
  if (!nonEmptyString(candidate.spdx)) errors.push("candidate needs an SPDX id");
  if (!Number.isFinite(candidate.budgetBytes) || candidate.budgetBytes < 0) errors.push("candidate needs a non-negative budgetBytes");
  if (candidate.adopted && candidate.budgetBytes <= 0) errors.push("an adopted candidate needs a positive budgetBytes");
  if (typeof candidate.adopted !== "boolean") errors.push("candidate.adopted must be true or false");
  if (candidate.adopted) {
    if (!isPermissiveAbsorbLicence(candidate.spdx)) errors.push(`candidate ${candidate.id} cannot be adopted under ${candidate.spdx}`);
    if (!Number.isFinite(candidate.measuredBytes) || candidate.measuredBytes <= 0) errors.push(`candidate ${candidate.id} has no measured bundle size`);
    else if (candidate.measuredBytes > candidate.budgetBytes) errors.push(`candidate ${candidate.id} is ${candidate.measuredBytes} bytes, over the ${candidate.budgetBytes} byte budget`);
  }
  return errors;
}

export function validateCandidates(doc) {
  if (!doc || typeof doc !== "object" || !Array.isArray(doc.candidates)) throw new Error("candidate registry has no candidates array");
  const seen = new Set();
  for (const candidate of doc.candidates) {
    const errors = candidateErrors(candidate);
    if (errors.length) throw new Error(errors.join("; "));
    if (candidate.id && seen.has(candidate.id)) throw new Error(`candidate ${candidate.id} is listed twice`);
    seen.add(candidate.id);
  }
  return doc;
}
