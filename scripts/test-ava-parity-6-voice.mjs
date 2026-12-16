#!/usr/bin/env node
/* Part 6 properties: ack first before a tool call; no narration of tools,
   files, branches or paths; no claim of sent/saved/started/finished unless the
   evidence says it worked; plain short text matching the person; cards ride
   beside the reply for things worth opening. */

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  acknowledge, claimsIn, cleanCatchphrases, composeTurn, guardClaims, lowercaseStyle, narratesWork, shapeReply,
  startsWithAck, stripNarration, VOICE_RULES, voiceSystemLine,
} from "../packages/avante-engine-sdk/src/ava-voice.js";
import { chatCard, diffCard, documentCard, pageCard, pictureCard, renderCardText } from "../packages/avante-engine-sdk/src/cards.js";

test("acknowledge first, in one short line that matches the person's case", () => {
  assert.equal(lowercaseStyle("fix the typo"), true);
  assert.equal(lowercaseStyle("Fix the typo"), false);
  const lower = acknowledge("fix the typo", { seed: 0 });
  assert.equal(lower, "on it.");
  assert.equal(acknowledge("Fix the typo", { seed: 0 }), "On it.");
  assert.equal(startsWithAck("On it.\n\nanything"), true);
  const turn = composeTurn({ prompt: "fix the typo", tool: true, body: "The change is ready." });
  assert.equal(turn.text.split("\n")[0], "on it.");
  assert.equal(turn.text.includes("\n\nThe change is ready."), true);
  assert.equal(turn.ack, "on it.");
  const already = composeTurn({ prompt: "fix it", tool: true, body: "on it.\n\nready" });
  assert.equal(already.text, "on it.\n\nready", "a reply that already starts with an ack does not get two");
});

test("the reply never narrates tools, files, branches or paths", () => {
  assert.equal(narratesWork("I'll read src/app.js and run the tests."), true);
  assert.equal(narratesWork("Reading scripts/test-ava.mjs"), true);
  assert.equal(narratesWork("On branch master, changed 2 files."), true);
  assert.equal(narratesWork("I used the bash tool to check it."), true);
  assert.equal(narratesWork("The page is open and the total is $5.50."), false);
  assert.equal(stripNarration("I'll read src/app.js and run the tests."), "");
  const cleaned = stripNarration("The card lives in packages/avante-engine-sdk/src/cards.js.\nResult: ready.");
  assert.equal(cleaned.includes("src/cards.js"), false);
  assert.match(cleaned, /the file/);
  assert.match(cleaned, /Result: ready\./);
  assert.equal(stripNarration("On branch feature/ava-parity, nothing else changed.").includes("feature/ava-parity"), false);
  const turn = composeTurn({ prompt: "check the page", tool: true, body: "Reading scripts/app.mjs.\nThe total is $5.50 and the store is shop.example." });
  assert.equal(turn.text.includes("scripts/app.mjs"), false);
  assert.equal(turn.text.includes("Reading "), false);
  assert.match(turn.text, /total is \$5\.50/);
});

test("nothing is claimed sent, saved, started or finished unless evidence says it worked", () => {
  for (const [verb, line] of [
    ["sent", "Sent the email to Andy."],
    ["saved", "Saved the document."],
    ["started", "Started the job."],
    ["finished", "Finished the task."],
  ]) {
    const unproved = guardClaims(line, []);
    assert.equal(unproved.ok, false, verb);
    assert.ok(unproved.missing.includes(verb), verb);
    assert.doesNotMatch(unproved.text, new RegExp(`\\b${verb}\\b`, "i"));
    const failed = guardClaims(line, [{ action: verb, ok: false }]);
    assert.equal(failed.ok, false, `${verb} with a failed result`);
    const proved = guardClaims(line, [{ action: verb, ok: true }]);
    assert.equal(proved.ok, true, verb);
    assert.equal(proved.text, line);
  }
  assert.deepEqual(claimsIn("Not sent. Will send later."), []);
  assert.deepEqual(claimsIn("The test has not passed yet and will be fixed."), []);
  const turn = composeTurn({ prompt: "send it", tool: true, body: "Sent the email." });
  assert.equal(turn.blocked, true);
  assert.equal(turn.text.includes("Sent the email"), false);
  assert.match(turn.text, /could not confirm/i);
  const proven = composeTurn({ prompt: "send it", tool: true, body: "Sent the email.", evidence: [{ action: "sent", ok: true }] });
  assert.equal(proven.blocked, false);
  assert.match(proven.text, /sent the email\./i);
});

test("short, plain, no catchphrases, matching the person's style", () => {
  assert.equal(cleanCatchphrases("Certainly! Great question. The answer is 4."), "The answer is 4.");
  assert.equal(cleanCatchphrases("Of course, I'd be happy to help — it is done.").startsWith("Of course"), false);
  assert.equal(lowercaseStyle("why does this fail?"), true);
  assert.equal(lowercaseStyle("Why does this fail?"), false);
  const shaped = shapeReply("Certainly! This is the fix.", { prompt: "what changed?" });
  assert.equal(shaped, "this is the fix.");
  const long = shapeReply(Array.from({ length: 300 }, (_, i) => `word${i}`).join(" "), { prompt: "go", maxWords: 20 });
  assert.ok(long.split(/\s+/).length <= 20);
  assert.match(voiceSystemLine(), /Acknowledge first/);
  assert.match(voiceSystemLine(), /Never narrate tools/);
  assert.equal(VOICE_RULES.length, 5);
});

test("cards in the thread for a document, a page, a picture, a chat and a diff", () => {
  const cards = [
    documentCard({ title: "Brief", path: "docs/brief.md", revision: 2 }),
    pageCard({ title: "Shop", url: "https://shop.example/cart?token=1234567890" }),
    pictureCard({ title: "Receipt", path: "/tmp/receipt.png", alt: "receipt photo" }),
    chatCard({ title: "Follow-up", chatId: "main", summary: "next steps" }),
    diffCard({ path: "src/app.js", before: "a\nb", after: "a\nc" }),
  ];
  for (const card of cards) {
    assert.ok(card.kind);
    assert.ok(renderCardText(card).length > 0);
  }
  assert.equal(cards[1].url, "https://shop.example/", "query secrets never ride on a page card");
  assert.equal(cards[4].additions, 1);
  assert.equal(cards[4].deletions, 1);
  assert.equal(cards[4].summary, "+1 −1");
  const turn = composeTurn({ prompt: "make the brief", tool: true, body: "The brief is ready.", cards });
  assert.equal(turn.cards.length, 5);
  assert.equal(turn.text.includes("docs/brief.md"), false, "cards carry paths, not the prose");
  assert.equal(cards.every((card) => card.openable === true || card.kind === "diff" || card.kind === "signin"), true);
});
