/* ---------------------------------------------------------------------------
   The knowledge index — every approved fact, one local search.

   Docs under `docs/`, the lesson base, reviewed feeds, past reports, the roadmap
   rows and `docs/andrew-rules.md` become documents. Search is local and free:
   BM25 over the engine's own words plus a local feature-hash embedding
   (`localEmbedding`, written here, no model, no key, no network). Every hit
   carries its source. An answer is composed only from hits: a question with no
   source makes no claim.

   Secrets are scrubbed before a document enters the index. The index object is
   plain data, so a script can write it to `memory/knowledge-index.json` and
   read it back.
   --------------------------------------------------------------------------- */

import { containsSecret, scrubSecrets } from "./ava-secrets.js";
import { digest, tokens, utf8Length } from "./recall.js";
import { parseLessons, staleAt } from "./knowledge.js";
import { approvedFeeds } from "./feeds.js";
import { lessonState } from "./lessons.js";
import { ANDREW_RULES_PATH, parseRulesFile, rulesBlock } from "./rules-file.js";

export const KNOWLEDGE_INDEX_PATH = "memory/knowledge-index.json";
export const EMBED_DIM = 96;
export const INDEX_DOC_CAP = 1200;
export const MIN_SCORE = 0.16;

function hash32(text = "") {
  let hash = 0x811c9dc5;
  const value = String(text);
  for (let i = 0; i < value.length; i += 1) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

/**
 * A local, deterministic embedding: feature hashing of the engine's tokens and
 * character trigrams into EMBED_DIM buckets. Free and open source (this code),
 * no model file, no network, same text gives the same vector everywhere.
 */
export function localEmbedding(text = "", { dim = EMBED_DIM } = {}) {
  const width = Math.max(8, Math.trunc(Number(dim) || EMBED_DIM));
  const vec = new Float32Array(width);
  for (const word of tokens(text)) {
    const h = hash32(word);
    vec[h % width] += h & 0x100 ? 1 : -1;
  }
  const flat = ` ${String(text ?? "").toLowerCase().replace(/[^a-z0-9]+/g, " ").replace(/\s+/g, " ").trim()} `;
  for (let i = 0; i + 3 <= flat.length; i += 1) {
    const gram = flat.slice(i, i + 3);
    if (gram === "   ") continue;
    const h = hash32(`g:${gram}`);
    vec[h % width] += (h & 0x100 ? 1 : -1) * 0.35;
  }
  let norm = 0;
  for (const value of vec) norm += value * value;
  norm = Math.sqrt(norm);
  if (norm > 0) for (let i = 0; i < vec.length; i += 1) vec[i] /= norm;
  return vec;
}

export function embeddingCosine(a, b) {
  if (!a || !b || a.length !== b.length) return 0;
  let dot = 0;
  for (let i = 0; i < a.length; i += 1) dot += a[i] * b[i];
  return dot;
}

const clip = (text = "", max = 280) => {
  const clean = String(text ?? "").replace(/\s+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
};

/** Split one Markdown document into bounded chunks, headings kept. */
export function chunkMarkdown(text = "", { cap = INDEX_DOC_CAP } = {}) {
  const body = String(text ?? "").replace(/\r\n/g, "\n");
  const chunks = [];
  let heading = "";
  for (const block of body.split(/\n\s*\n/)) {
    const raw = block.trim();
    if (!raw) continue;
    const head = /^(#{1,6})\s+(.+)$/m.exec(raw);
    if (head) heading = head[2].trim();
    if (raw.length <= cap) {
      if (raw.length >= 12) chunks.push({ title: heading || clip(raw, 60), text: raw });
      continue;
    }
    const lines = raw.split("\n");
    let buffer = "";
    for (const line of lines) {
      if (buffer && buffer.length + line.length + 1 > cap) {
        chunks.push({ title: heading || clip(buffer, 60), text: buffer });
        buffer = "";
      }
      buffer = buffer ? `${buffer}\n${line}` : line;
    }
    if (buffer.trim().length >= 12) chunks.push({ title: heading || clip(buffer, 60), text: buffer.trim() });
  }
  return chunks;
}

const INDEX_EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const cleanText = (text, secrets) => scrubSecrets(String(text ?? ""), secrets).replace(INDEX_EMAIL_RE, "[redacted]");

function pushDoc(out, seen, { kind, source, title, text, day = "" }, secrets = []) {
  const safeText = cleanText(text, secrets);
  if (!safeText.trim() || containsSecret(safeText, secrets)) return;
  const id = `${kind}-${digest(`${source}|${safeText}`)}`;
  if (seen.has(id)) return;
  seen.add(id);
  out.push({
    id,
    kind,
    source,
    title: clip(cleanText(title || source, secrets), 120),
    text: safeText,
    day: String(day || ""),
  });
}

/**
 * Build the documents from already-read text. No file is touched here, so the
 * test and a script read the same bytes.
 */
export function knowledgeDocsFromParts({
  docs = {},
  lessonsText = "",
  lessonsJournal = "",
  feedsText = "",
  roadmapText = "",
  reports = {},
  rulesText = "",
  secrets = [],
} = {}) {
  const out = [];
  const seen = new Set();
  const addMarkdown = (kind, files = {}) => {
    for (const path of Object.keys(files || {}).sort()) {
      const text = String(files[path] ?? "");
      if (!text.trim()) continue;
      for (const chunk of chunkMarkdown(text)) {
        pushDoc(out, seen, {
          kind,
          source: `${path}#${digest(chunk.text).slice(0, 8)}`,
          title: chunk.title || path,
          text: `${chunk.text}`,
        }, secrets);
      }
    }
  };
  addMarkdown("doc", docs);
  addMarkdown("report", reports);

  if (lessonsText) {
    for (const entry of parseLessons(lessonsText)) {
      if (staleAt(entry).stale) continue;
      pushDoc(out, seen, {
        kind: "lesson",
        source: `knowledge/LESSONS.md#${entry.id}`,
        title: `${entry.id} — ${clip(entry.module, 60)}`,
        text: `module: ${entry.module}\ntrap: ${entry.trap}\ncheck: ${entry.check}\nproof: ${entry.proof}`,
      }, secrets);
    }
  }
  if (lessonsJournal) {
    for (const lesson of lessonState(lessonsJournal).lessons) {
      const parts = [
        `task: ${lesson.task || ""}`,
        lesson.asked ? `asked: ${lesson.asked}` : "",
        lesson.worked ? `worked: ${lesson.worked}` : "",
        lesson.failed ? `failed: ${lesson.failed}` : "",
        lesson.rule ? `rule: ${lesson.rule}` : "",
      ].filter(Boolean).join("\n");
      pushDoc(out, seen, {
        kind: "lesson",
        source: `memory/lessons.jsonl#${lesson.id}`,
        title: `${lesson.id} — ${clip(lesson.task || "lesson", 70)}`,
        text: parts,
        day: lesson.day || "",
      }, secrets);
    }
  }
  if (feedsText) {
    for (const feed of approvedFeeds(feedsText)) {
      pushDoc(out, seen, {
        kind: "feed",
        source: `memory/feeds.jsonl#${feed.id}`,
        title: `${feed.id} — ${feed.summary || feed.kind}`,
        text: `${feed.summary}\n${feed.text}\nkind: ${feed.kind}\nlicence: ${feed.licence}\nsource: ${feed.source.surface} ${feed.source.where}`,
        day: feed.day || "",
      }, secrets);
    }
  }
  if (roadmapText) {
    for (const line of String(roadmapText).split("\n")) {
      if (!line.startsWith("|")) continue;
      const cells = line.split("|").slice(1, -1).map((cell) => cell.trim());
      if (cells.length < 5 || !/^R-\d{3,}$/.test(cells[0])) continue;
      const [id, item, repo, files, status, proof = "", needs = ""] = cells;
      pushDoc(out, seen, {
        kind: "roadmap",
        source: `ROADMAP_LEDGER.md#${id}`,
        title: `${id} — ${clip(item, 80)}`,
        text: `${id} ${item}\nrepo: ${repo}\nfiles: ${files}\nstatus: ${status}\nproof: ${proof}\nneeds: ${needs}`,
      }, secrets);
    }
  }
  if (rulesText) {
    const parsed = parseRulesFile(rulesText);
    pushDoc(out, seen, {
      kind: "rule",
      source: ANDREW_RULES_PATH,
      title: "Andrew's rules and preferences",
      text: cleanText(parsed.raw, secrets),
    }, secrets);
  }
  out.sort((a, b) => a.source.localeCompare(b.source) || a.id.localeCompare(b.id));
  return out;
}

/** Build the searchable index from documents. */
export function buildKnowledgeIndex(docs = [], { secrets = [] } = {}) {
  const postings = new Map();
  const prepared = [];
  for (const raw of Array.isArray(docs) ? docs : []) {
    if (!raw || typeof raw !== "object") continue;
    const text = cleanText(raw.text, secrets);
    if (!text.trim() || containsSecret(text, secrets)) continue;
    const title = cleanText(raw.title || "", secrets);
    const words = tokens(`${title} ${text}`);
    const counts = new Map();
    for (const word of words) counts.set(word, (counts.get(word) || 0) + 1);
    const at = prepared.length;
    prepared.push({
      id: String(raw.id || `${raw.kind || "doc"}-${digest(`${raw.source || ""}|${text}`)}`),
      kind: String(raw.kind || "doc"),
      source: String(raw.source || ""),
      title,
      text,
      day: String(raw.day || ""),
    });
    for (const [word, tf] of counts) {
      if (!postings.has(word)) postings.set(word, []);
      postings.get(word).push([at, tf]);
    }
  }
  const n = prepared.length;
  const idf = new Map();
  let total = 0;
  for (const entry of prepared) total += tokens(`${entry.title} ${entry.text}`).length;
  for (const [word, list] of postings) idf.set(word, Math.log(1 + (n - list.length + 0.5) / (list.length + 0.5)));
  const lens = prepared.map((entry) => tokens(`${entry.title} ${entry.text}`).length);
  const vectors = prepared.map((entry) => localEmbedding(`${entry.title} ${entry.text}`));
  return {
    docs: prepared,
    postings,
    idf,
    lens,
    vectors,
    dim: EMBED_DIM,
    avg: n ? total / n : 0,
    n,
  };
}

export function indexSummary(index = {}) {
  const docs = Array.isArray(index.docs) ? index.docs : [];
  return {
    docs: docs.length,
    terms: index.postings instanceof Map ? index.postings.size : 0,
    dim: index.dim || EMBED_DIM,
    bytes: utf8Length(JSON.stringify({ docs: docs.map((doc) => ({ id: doc.id, kind: doc.kind, source: doc.source, title: doc.title, text: doc.text })) })),
  };
}

/** Search the index. Each hit carries its source and its score. */
export function searchKnowledge(index, query = "", { limit = 6, minScore = MIN_SCORE } = {}) {
  if (!index || !Array.isArray(index.docs) || !index.docs.length) return [];
  const question = String(query ?? "").trim();
  if (!question) return [];
  const qWords = [...new Set(tokens(question))];
  const qVec = localEmbedding(question);
  const n = index.docs.length;
  const bm25 = new Float64Array(n);
  let top = 0;
  for (const word of qWords) {
    const list = index.postings.get(word);
    if (!list) continue;
    const weight = index.idf.get(word) || 0;
    for (const [at, tf] of list) {
      const len = index.lens[at] || 1;
      const value = (weight * tf * 2.2) / (tf + 1.2 * (1 - 0.75 + (0.75 * len) / (index.avg || 1)));
      bm25[at] += value;
      if (bm25[at] > top) top = bm25[at];
    }
  }
  const hits = [];
  for (let at = 0; at < n; at += 1) {
    const cosine = Math.max(0, embeddingCosine(index.vectors[at], qVec));
    if (!bm25[at] && cosine < 0.45) continue;
    const score = top && bm25[at] ? 0.65 * (bm25[at] / top) + 0.35 * cosine : cosine;
    if (score < minScore) continue;
    const doc = index.docs[at];
    hits.push({
      id: doc.id,
      kind: doc.kind,
      source: doc.source,
      title: doc.title,
      text: clip(doc.text, 320),
      fullText: doc.text,
      day: doc.day,
      score,
    });
  }
  hits.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
  return hits.slice(0, Math.max(1, Math.trunc(Number(limit) || 6)));
}

/**
 * Answer a question from the index, with the source of every fact. When no
 * document matches, the claim is empty and the reply says so.
 */
export function answerQuestion({
  question = "",
  index = null,
  docs = null,
  rulesText = "",
  limit = 4,
  minScore = MIN_SCORE,
  secrets = [],
} = {}) {
  const built = index || buildKnowledgeIndex(docs || [], { secrets });
  const parsedRules = parseRulesFile(rulesText);
  const rules = rulesBlock(rulesText);
  const base = {
    question: String(question ?? ""),
    rulesFile: ANDREW_RULES_PATH,
    rulesRead: Boolean(String(rulesText ?? "").trim()),
    rulesCount: parsedRules.count,
    rulesBlock: rules,
  };
  const hits = searchKnowledge(built, question, { limit, minScore });
  if (!hits.length) {
    return {
      ...base,
      ok: false,
      answered: false,
      claim: "",
      sources: [],
      reply: "I don't know — no source in the index says that.",
      index: indexSummary(built),
    };
  }
  const lines = hits.map((hit) => `${clip(hit.fullText, 240)} [source: ${hit.source}]`);
  const sources = hits.map((hit) => ({ id: hit.id, kind: hit.kind, source: hit.source, title: hit.title, score: Number(hit.score.toFixed(4)) }));
  return {
    ...base,
    ok: true,
    answered: true,
    claim: lines.join("\n"),
    sources,
    reply: `${lines.join("\n")}\n\nSources: ${sources.map((source) => source.source).join(", ")}`,
    index: indexSummary(built),
  };
}

/** Answer straight from text parts (for a test or a script that read the files). */
export function answerFromParts({ question = "", rulesText = "", limit = 4, minScore = MIN_SCORE, secrets = [], ...parts } = {}) {
  const docs = knowledgeDocsFromParts({ ...parts, rulesText, secrets });
  const index = buildKnowledgeIndex(docs, { secrets });
  return answerQuestion({ question, index, rulesText, limit, minScore, secrets });
}

/** A JSON-safe index: the scrubbed documents only; search is rebuilt locally. */
export function indexToJson(index = {}) {
  return {
    version: 1,
    dim: index.dim || EMBED_DIM,
    terms: index.postings instanceof Map ? index.postings.size : 0,
    docs: (Array.isArray(index.docs) ? index.docs : []).map((doc) => ({
      id: doc.id,
      kind: doc.kind,
      source: doc.source,
      title: doc.title,
      text: doc.text,
      day: doc.day,
    })),
  };
}

export function indexFromJson(data = {}, { secrets = [] } = {}) {
  if (!data || data.version !== 1 || !Array.isArray(data.docs)) throw new Error("knowledge index: not a version 1 index");
  return buildKnowledgeIndex(data.docs, { secrets });
}
