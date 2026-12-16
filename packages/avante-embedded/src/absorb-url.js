/* ---------------------------------------------------------------------------
   Absorption from a URL — `@avante/absorb` against the live web.

   `/absorb <url>` and the scheduled absorb job read a real source, store what
   was learned as a sourced note in the memory store, and propose an engine
   change as a patch with the note attached. Nothing is adopted silently:
   a note needs a source URL, a licence check against the permissive list,
   and the gate (`verifyBeforeClose`) green before a patch is proposed, and
   even then the patch is a proposal — a human applies it.

   The source of truth for the stages and the licence list is `ai-cli.js`'s
   absorb gate (`absorbRecord`, `PERMISSIVE_LICENSES`); this file is the
   reading and noting half that gate's policy always presupposed. Pure:
   `fetchText` and `now` are injected, so a test drives it with fixtures and
   the scheduled job drives it with the real network.
   --------------------------------------------------------------------------- */

import { absorbRecord, noticeEntry, verifyBeforeClose, licenseAccepted } from "./ai-cli.js";

export { absorbRecord, noticeEntry, verifyBeforeClose, licenseAccepted };

/** A note's shape in the memory store: what was learned, where from, when. */
export function sourceNote({ url = "", title = "", text = "", licence = "", commit = "" } = {}) {
  return {
    kind: "source-note",
    url: String(url || ""),
    title: String(title || ""),
    // The lesson, capped: a note is a pointer at the source, not a copy of it.
    text: String(text || "").slice(0, 4000),
    licence: String(licence || ""),
    commit: String(commit || ""),
    adopted: false,
  };
}

/** Strip a fetched page down to the part worth noting: text only, collapsed. */
export function textOf(html) {
  return String(html || "")
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Read one URL into a sourced note. `fetchText(url)` returns the page text
 * (or throws); the licence is checked against the permissive list and the
 * note is refused — not stored — when the source cannot be licensed.
 *
 * @param {string} url
 * @param {{ fetchText: (url: string) => Promise<string>, title?: string, licence?: string, commit?: string }} options
 */
export async function absorbUrl(url, { fetchText, title = "", licence = "", commit = "" } = {}) {
  const source = String(url || "").trim();
  if (!source) throw new Error("absorb: a URL is required");
  if (typeof fetchText !== "function") throw new Error("absorb: fetchText(url) is required");
  // The licence gate runs before the fetch: an unlicensable source is refused
  // without spending a network call on it.
  const id = String(licence || "").trim();
  if (!licenseAccepted(id)) {
    throw new Error(`absorb: ${source} is ${id || "unlicensed"} — not on the permissive list, refused`);
  }
  const page = await fetchText(source);
  const note = sourceNote({ url: source, title, text: textOf(page), licence: id, commit });
  return { note, record: absorbRecord({ source, license: id, commit, url: source }) };
}

/**
 * The scheduled absorb job: read each due source, store the sourced notes,
 * and propose at most one engine change as a patch — with the notes attached,
 * never silently. A source that refuses (licence, fetch) is reported in
 * `refused` and the job continues.
 *
 * @param {{ id: string, url: string, licence: string, commit?: string, title?: string }[]} sources
 * @param {{ fetchText, verify?: object, propose?: (notes: object[]) => string }} options
 */
export async function absorbJob(sources = [], { fetchText, verify = null, propose = null } = {}) {
  const notes = [];
  const refused = [];
  for (const entry of Array.isArray(sources) ? sources : []) {
    try {
      const { note } = await absorbUrl(entry.url, {
        fetchText,
        title: entry.title || "",
        licence: entry.licence || "",
        commit: entry.commit || "",
      });
      notes.push(note);
    } catch (error) {
      refused.push({ id: String(entry?.id || entry?.url || ""), reason: String(error?.message || error) });
    }
  }

  // A proposal needs the gate green. No gate supplied means no proposal:
  // notes are stored, nothing is adopted, and the report says so.
  let patch = "";
  let gate = null;
  if (notes.length && verify) {
    gate = verifyBeforeClose(verify);
    if (gate.ok && typeof propose === "function") patch = String(propose(notes) || "");
  }
  return { notes, refused, patch, gate };
}
