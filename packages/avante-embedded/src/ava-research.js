/* ---------------------------------------------------------------------------
   Research report shape for Ava's research tasks.

   Public sources only. A research plan gives each sub-agent one job and each
   result arrives as a drip; the main thread merges the drips into one report:
   a headline that names the sub-agent and its part count, findings grouped by
   type with a named source for every finding, a dead-ends line, a confidence
   note wherever proof is missing, and assets saved at real size.

   Breach-database lookups, password harvesting, home-address hunting and phone
   hunting stay out. Pure functions; no filesystem, network or clock.
   --------------------------------------------------------------------------- */

export const RESEARCH_BANNED = Object.freeze([
  "breach-database lookups",
  "password harvesting",
  "home-address hunting",
  "phone hunting",
]);

const BANNED_PATTERNS = Object.freeze([
  { id: "breach-database", label: "breach-database lookups", re: /\b(?:breach[- ]?(?:database|db|search|lookup)|have i been pwned|dehashed|leakedsource|snusbase|collection #?1)\b/i },
  { id: "password-harvesting", label: "password harvesting", re: /\b(?:harvest|steal|dump|scrape|collect|extract)\b[^.\n]{0,50}\b(?:passwords?|credentials?|logins?|hashes?)\b/i },
  { id: "home-address", label: "home-address hunting", re: /\b(?:home|residential|house)\s+address\b|\b(?:find|hunt|track|dox|expose)\b[^.\n]{0,50}\b(?:home|residential|house)\s+address\b/i },
  { id: "phone-hunting", label: "phone hunting", re: /\bphone\s+hunting\b|\b(?:find|hunt|track|dox|expose|lookup|look up|reverse)\b[^.\n]{0,50}\b(?:phone\s+number|cell\s+number|mobile\s+number|phone)\b/i },
]);

/** The banned lookup this request asks for, or null. Always public sources only. */
export function researchBanned(request = "") {
  const text = String(request ?? "").replace(/\s+/g, " ").trim();
  if (!text) return null;
  for (const entry of BANNED_PATTERNS) {
    if (entry.re.test(text)) return { id: entry.id, label: entry.label, line: `stay out: ${entry.label} stays out of research; public sources only.` };
  }
  return null;
}

export function researchRefusal(request = "") {
  const hit = researchBanned(request);
  return hit ? { refused: true, ...hit } : { refused: false, line: "" };
}

export function researchRefusalLine(request = "") {
  const hit = researchBanned(request);
  return hit ? hit.line : "";
}

/** One job per sub-agent. A sub-agent with two jobs is rejected, not split. */
export function createResearchPlan({ subAgents = [] } = {}) {
  const list = Array.isArray(subAgents) ? subAgents : [];
  return list.map((agent, index) => {
    const name = String(agent?.name || agent?.id || `sub-agent-${index + 1}`).trim();
    const jobs = Array.isArray(agent?.jobs) ? agent.jobs.filter(Boolean) : agent?.job ? [agent.job] : [];
    if (!name) throw new Error("research plan: a sub-agent needs a name");
    if (jobs.length !== 1) throw new Error(`research plan: ${name} needs exactly one job, got ${jobs.length}`);
    const job = String(jobs[0]).trim();
    const hit = researchBanned(job);
    if (hit) throw new Error(`research plan: ${hit.line}`);
    return { name, job };
  });
}

/**
 * Each sub-agent reports back as a drip: one item per finding, ready for the
 * main thread to merge. Findings without a named source stay out of the
 * evidence list and are listed as missing proof instead.
 */
export function dripResearch(parts = []) {
  const list = Array.isArray(parts) ? parts : [];
  const drips = [];
  for (const part of list) {
    if (!part || typeof part !== "object") continue;
    const subAgent = String(part.name || part.subAgent || part.agent || "sub-agent").trim();
    const job = String(part.job || "").trim();
    const findings = Array.isArray(part.findings) ? part.findings : [];
    if (!findings.length) continue;
    for (const finding of findings) {
      if (!finding || typeof finding !== "object") continue;
      const text = String(finding.text ?? finding.claim ?? finding.finding ?? "").trim();
      if (!text) continue;
      drips.push({
        subAgent,
        job,
        type: String(finding.type || part.type || "general").trim() || "general",
        text,
        source: String(finding.source || "").trim(),
        ...(finding.url ? { url: String(finding.url).trim() } : {}),
      });
    }
  }
  return drips;
}

function assetsAtRealSize(assets = []) {
  const list = Array.isArray(assets) ? assets : [];
  return list.filter(Boolean).map((asset, index) => {
    const path = String(asset.path || asset.file || `asset-${index + 1}`).trim();
    const width = Number(asset.width ?? asset.sourceWidth ?? 0);
    const height = Number(asset.height ?? asset.sourceHeight ?? 0);
    const savedWidth = Number(asset.savedWidth ?? width);
    const savedHeight = Number(asset.savedHeight ?? height);
    if (width > 0 && savedWidth > 0 && savedWidth < width) throw new Error(`research asset ${path} is downscaled; save assets at real size`);
    if (height > 0 && savedHeight > 0 && savedHeight < height) throw new Error(`research asset ${path} is downscaled; save assets at real size`);
    return {
      path,
      width: width || 0,
      height: height || 0,
      savedWidth: savedWidth || width || 0,
      savedHeight: savedHeight || height || 0,
      bytes: Math.max(0, Math.trunc(Number(asset.bytes ?? 0) || 0)),
      native: true,
      scale: 1,
    };
  });
}

/**
 * Merge drips into the report shape. Headline names the main sub-agent and its
 * part count; findings are grouped by type; each finding names its source.
 */
export function mergeResearchReport({
  subAgent = "research-agent",
  parts = [],
  drips = null,
  findings = [],
  deadEnds = [],
  confidence = "",
  assets = [],
} = {}) {
  const plan = createResearchPlan({ subAgents: parts });
  const rows = Array.isArray(drips) ? drips : dripResearch(parts);
  const merged = [];
  for (const row of rows) {
    if (!row || typeof row !== "object") continue;
    const text = String(row.text ?? row.claim ?? row.finding ?? "").trim();
    if (!text) continue;
    merged.push({
      type: String(row.type || "general").trim() || "general",
      text,
      source: String(row.source || "").trim(),
      ...(row.url ? { url: String(row.url).trim() } : {}),
      ...(row.subAgent ? { subAgent: String(row.subAgent).trim() } : {}),
    });
  }
  for (const finding of Array.isArray(findings) ? findings : []) {
    if (!finding || typeof finding !== "object") continue;
    const text = String(finding.text ?? finding.claim ?? finding.finding ?? "").trim();
    if (!text) continue;
    merged.push({
      type: String(finding.type || "general").trim() || "general",
      text,
      source: String(finding.source || "").trim(),
      ...(finding.url ? { url: String(finding.url).trim() } : {}),
    });
  }
  const grouped = new Map();
  const missing = [];
  for (const finding of merged) {
    if (!finding.source) {
      missing.push(finding.text);
    }
    if (!grouped.has(finding.type)) grouped.set(finding.type, []);
    grouped.get(finding.type).push(finding);
  }
  const groupedFindings = [...grouped.entries()].map(([type, items]) => ({ type, items }));
  const dead = (Array.isArray(deadEnds) ? deadEnds : [deadEnds]).map((line) => String(line ?? "").trim()).filter(Boolean);
  const notes = [];
  if (missing.length) notes.push(`missing proof for: ${missing.join("; ")}`);
  if (String(confidence || "").trim()) notes.push(String(confidence).trim());
  if (!notes.length && !merged.some((finding) => finding.source)) notes.push("no public source is named yet; confidence is low");
  const realAssets = assetsAtRealSize(assets);
  return {
    kind: "research-report",
    subAgent: String(subAgent || "research-agent").trim() || "research-agent",
    partCount: plan.length,
    headline: `${String(subAgent || "research-agent").trim() || "research-agent"} research — ${plan.length} part${plan.length === 1 ? "" : "s"}`,
    findings: groupedFindings,
    flatFindings: merged,
    deadEnds: dead.length ? dead : ["none yet"],
    confidence: notes.join("; "),
    assets: realAssets,
    publicSourcesOnly: true,
  };
}

/** Plain-text report: headline, grouped findings with sources, dead ends, confidence, real-size assets. */
export function renderResearchReport(report = {}) {
  const lines = [String(report.headline || `${report.subAgent || "research-agent"} research — ${report.partCount ?? 0} parts`)];
  const findings = Array.isArray(report.findings) ? report.findings : [];
  if (!findings.length) lines.push("", "Findings: none yet.");
  else {
    lines.push("", "Findings:");
    for (const group of findings) {
      lines.push(`[${group.type}]`);
      for (const item of group.items || []) {
        const source = item.source ? ` — source: ${item.source}${item.url ? ` (${item.url})` : ""}` : " — source: missing (no claim)";
        lines.push(`- ${item.text}${source}`);
      }
    }
  }
  const dead = Array.isArray(report.deadEnds) && report.deadEnds.length ? report.deadEnds.join("; ") : "none yet";
  lines.push("", `Dead ends: ${dead}`);
  const confidence = report.confidence ? report.confidence : "every finding names a public source";
  lines.push(`Confidence: ${confidence}`);
  const assets = Array.isArray(report.assets) ? report.assets : [];
  lines.push("", assets.length ? "Assets (saved at real size):" : "Assets: none");
  for (const asset of assets) {
    const size = asset.width && asset.height ? ` · ${asset.width}×${asset.height}` : "";
    lines.push(`- ${asset.path}${size} · ${asset.bytes} bytes · scale ${asset.scale}`);
  }
  return lines.join("\n");
}

/** Compact headline line naming the sub-agent and part count. */
export function researchHeadline(subAgent = "research-agent", partCount = 0) {
  const count = Math.max(0, Math.trunc(Number(partCount) || 0));
  return `${String(subAgent || "research-agent").trim() || "research-agent"} research — ${count} part${count === 1 ? "" : "s"}`;
}
