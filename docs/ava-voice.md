# How Ava talks and acts

`packages/avante-engine-sdk/src/ava-voice.js` is the pure voice layer for every
surface. It does not call a model; it shapes and guards what a turn says, and
the cards from `cards.js` ride beside the reply.

There is **no speed target** for this piece and no timing claim. Nothing was
deleted: this is a new layer over existing replies.

## The five rules

1. **Acknowledge first, then work.** `composeTurn({ prompt, body, tool: true })`
   puts one short ack line (`on it.`, `got it.`, `looking now.`) before the
   work. It matches the person's case: a lowercase prompt gets `on it.`, a
   capitalised prompt gets `On it.` A reply that already starts with an ack is
   not given a second one.
2. **Never narrate tools, files, branches or paths.** `narratesWork(line)` finds
   tool narration (`I'll read …`, `running …`, `used the … tool`, `On branch …`);
   `stripNarration(text)` drops those lines and replaces remaining file paths
   with `the file`, keeping what the person actually gets. Cards carry the path
   when something is worth opening.
3. **Be honest.** `claimsIn(text)` finds done/sent/saved/started/finished (and
   posted, deleted, paid, fixed, completed) claims while ignoring negations
   (`not sent`) and future tense (`will send`). `guardClaims(text, evidence)`
   lets a claim stand only when `evidence` has `{ action, ok: true }` for it;
   otherwise the reply says `I could not confirm that yet: …` and never repeats
   the false claim. `composeTurn` applies the guard automatically.
4. **Short messages, plain words, match the style, no catchphrases.**
   `cleanCatchphrases()` removes `Certainly`, `Great question`, `I'd be happy
   to`, `Let's dive in` and similar openers. `shapeReply()` removes heading and
   bold markup, matches lowercase style and cuts past `maxWords` (160 by
   default) with `…`.
5. **Cards in the thread.** `cards.js` builds the things worth opening:
   `documentCard`, `pageCard` (http(s) only, query and hash stripped),
   `pictureCard`, `chatCard`, `signInCard`, `approvalCard`,
   `shoppingApprovalCard` and `diffCard` (`+N −M`). `composeTurn` returns them in
   `cards` beside `text`, never as paths in prose. `renderCardText(card)` is the
   one-line fallback for a text-only surface.

## Proof

`scripts/test-ava-parity-6-voice.mjs` holds the properties above: ack first and
never doubled, no narration or path in prose, every claim fails without proof
and stands with it, negated/future claims are not accusations, catchphrases are
removed, lowercase style is matched, and all five card kinds render while a
page card loses its token query.

## Limits

- The honesty guard checks verb presence, not meaning: “the email went out” is
  not caught unless it uses one of the listed verbs, and `evidence` is the
  caller's word that a check ran.
- Narration detection is a shape check over English patterns; a reply written
  entirely in another language passes through unchanged.
- `maxWords` cuts with `…`; it does not summarize.
- Cards are data for a surface to draw; this module does not render HTML.
