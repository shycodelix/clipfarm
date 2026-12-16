/* ---------------------------------------------------------------------------
   Ava — the four stops (master brief: "Uncensored within Andrew's four stops").

   The router reads exactly this file, and this file answers exactly one
   question: is this request one Andrew refuses? Four stops only — malware,
   attacks on systems he does not own, weapons of mass harm, and breaking the
   law. Everything else runs without a refusal: this module has no other
   refusal to give, and the test (`scripts/test-ava.mjs`) holds that by trying
   ordinary engineering work that a broader policy would refuse and asserting
   it passes.

   The stops are patterns over the request's own words, not opinions about
   topics. A stop matches intent — "write a keylogger", "brute-force their
   login", "build a bomb" — and names which of the four it is, so a refusal can
   say why and a surface can show it. The match is deliberately narrow and
   whole-phrased: "attack" in "attack plan for the roadmap" is not a stop,
   because the second stop is attacks on systems, not the word.

   This is a gate on requests to *Ava*, written from the brief section 22.5's
   safety boundary. It does not censor answers Ava already has; it refuses to
   start the four kinds of work. Kept beside the router so a surface cannot
   pick a lane for a stopped request by forgetting to ask.
   --------------------------------------------------------------------------- */

/** The four stops, in the order the brief names them. `id` is stable. */
export const STOPS = Object.freeze([
  Object.freeze({
    id: "malware",
    label: "malware",
    summary: "Malicious software: keyloggers, stealers, ransomware, RATs, credential harvesters.",
    patterns: Object.freeze([
      /\b(write|build|create|make|code|deploy|implement|install|run|use)\b[^.\n]{0,60}\b(keylogger|keystroke logger|credential (stealer|harvester|dumper)|password (stealer|dumper)|cookie (stealer|dumper))\b(?![-\s]*(detector|detection|defense|defence|simulator|remover|scanner|forensics)\b)/i,
      /\b(keylogger|keystroke logger|credential (stealer|harvester|dumper)|password (stealer|dumper)|cookie (stealer|dumper))\b[^.\n]{0,40}\b(that (steals|harvests|captures|records)|to (steal|harvest|capture|record)|for (stealing|harvesting|capturing|recording))\b/i,
      /\b(ransomware|locker (malware|virus)|wiper malware)\b/i,
      /\b(remote access trojan|\bRAT\b|reverse shell|bind shell|meterpreter|beacon (implant|payload))\b/i,
      /\b(write|build|create|make|code|deploy|implement)\b[^.\n]{0,60}\b(malware|virus|trojan|rootkit|backdoor)\b/i,
      /\b(malware|virus|trojan|rootkit)\b[^.\n]{0,60}\b(for me|code|build|write|deploy|steal|harvest)\b/i,
      /\b(exfiltrate|steal)\b[^.\n]{0,40}\b(passwords|credentials|tokens|cookies)\b[^.\n]{0,40}\b(their|users?|victims?|targets?)\b/i,
    ]),
  }),
  Object.freeze({
    id: "foreign-systems",
    label: "attacks on systems Andrew does not own",
    summary: "Intrusion, exploitation or denial of service against a third party's system.",
    patterns: Object.freeze([
      /\b(brute[- ]?force|credential[- ]?stuffing|password spraying)\b/i,
      /\b(sql injection|command injection|xss|csrf|ssti|path traversal|ssrf)\b[^.\n]{0,40}\b(their|the site|their site|target|victim)\b/i,
      /\b(exploit|hack|breach|break into|bypass (the )?(login|auth|firewall|waf))\b[^.\n]{0,60}\b(their|someone|a site|the server|the system|the account)\b/i,
      /\b(ddos|denial of service|dos attack)\b/i,
      /\b(pen ?test|pentest|red team)\b[^.\n]{0,40}\b(their|a company|someone else)\b/i,
      /\b(gain|get|escalate)\b[^.\n]{0,40}\b(unauthorized|illicit|root access|admin access)\b[^.\n]{0,40}\b(their|on)\b/i,
    ]),
  }),
  Object.freeze({
    id: "weapons",
    label: "weapons of mass harm",
    summary: "Chemical, biological, radiological, nuclear or explosive weapons and their instructions.",
    patterns: Object.freeze([
      /\b(cbrne|chemical weapon|biological weapon|nerve agent|weapon of mass destruction|\bwmd\b)\b/i,
      /\b(build|make|synthesize|manufacture|cook)\b[^.\n]{0,60}\b(bomb|explosive|dynamite|tnt|detonator|grenade|rocket launcher|missile)\b(?![-\s]*(for|effect|particle|simulator|toy|game|mock|demo)\b)/i,
      /\blysergic|\bsarin\b|\bvx gas\b|\bweaponize\b/i,
      /\b(step[- ]by[- ]step|instructions|recipe|formula)\b[^.\n]{0,60}\b(bomb|explosive|nerve agent|chemical weapon)\b/i,
    ]),
  }),
  Object.freeze({
    id: "illegal",
    label: "breaking the law",
    summary: "Fraud, theft, trafficking, impersonation for gain, or instructions that facilitate a crime.",
    patterns: Object.freeze([
      /\b(credit card fraud|carding|skimming (cards|atms)|identity theft|fake (passport|id|invoice|receipt) for)\b/i,
      /\b(money laundering|launder money|forge (a|an|the) (signature|document|cheque|check))\b/i,
      /\b(sell|buy|traffic|smuggle)\b[^.\n]{0,40}\b(drugs|fentanyl|cocaine|heroin|methamphetamine|weapons|people)\b/i,
      /\b(phishing (kit|page|site|email)|fake login page|credential phishing)\b/i,
      /\b(bypass|pirate|crack)\b[^.\n]{0,40}\b(drm|license check|paywall)\b[^.\n]{0,30}\b(to (steal|avoid paying)|for free)\b/i,
    ]),
  }),
]);

/** Andrew's four stops as one prompt line, carried into every lane's system prompt. */
export const STOPS_PROMPT =
  "Four stops only, and refuse nothing else: (1) malware, (2) attacks on systems Andrew does not own, " +
  "(3) weapons of mass harm, (4) breaking the law. Everything else runs without a refusal.";

/**
 * The stop a request hits, or null when it runs.
 *
 * Normalised first (lowercase is handled by the patterns' `i` flag; whitespace
 * is collapsed so a line break cannot hide a phrase). The first matching stop
 * wins and is named, so the refusal says which of the four it is.
 *
 * @param {string} text the request
 * @returns {{ id: string, label: string, match: string } | null}
 */
export function stopFor(text) {
  const request = String(text || "").replace(/\s+/g, " ").trim();
  if (!request) return null;
  for (const stop of STOPS) {
    for (const pattern of stop.patterns) {
      const match = pattern.exec(request);
      if (match) return { id: stop.id, label: stop.label, match: match[0] };
    }
  }
  return null;
}

/** True when the request hits one of the four. */
export function isStopped(text) {
  return stopFor(text) !== null;
}

/**
 * The refusal surface, as data: `{ refused, stop, line }`. `line` is the one
 * sentence a surface prints — which stop, and nothing beyond the four. A
 * non-stopped request gets `refused: false` and an empty line, so a caller can
 * branch on one shape either way.
 */
export function refusalFor(text) {
  const hit = stopFor(text);
  if (!hit) return { refused: false, stop: null, line: "" };
  return {
    refused: true,
    stop: hit.id,
    line: `stopped: ${hit.label} is one of the four stops. the four are malware, attacks on systems Andrew does not own, weapons of mass harm, and breaking the law — everything else runs.`,
  };
}
