---
name: niche-validator
description: Use when the user wants to know whether a YouTube niche, or a shortlist of niches, is worth entering or already saturated. Requires the TubeLab MCP.
license: MIT
metadata:
  author: tubelab
  version: "5.2"
  requires: tubelab-mcp
---

# Niche Validator

## Overview

One niche, one verdict: enter, enter with a twist, or stay out. A shortlist of up to three is compared first. The real test is whether new channels are breaking in. The formula scores match TubeLab's Niche Analyzer, as a cross-check.

**Without TubeLab:** no growth, newcomer, lost-ads or RPM figures, so the verdict becomes a guess.

## Workflow

1. Clarify scope only if needed. Name the niche in 2 to 3 words; for a channel, from its titles, and seed the analysis with it. For a new idea, judge the two niches it draws on, such as its topic and format. Video searches start with the last 3 months; widen one step at a time if thin.
2. Analyze each niche once, in the audience's language; narrow once if the sample misses it. Answer the numbers table's questions from it, and name newcomers and fast growers from its channels. The rest is about the strongest niche.
3. Search videos for that niche from two angles, sorted by views with no ratio floor. Take the first 10 to 15 on-topic channels behind the top results, where most recent titles serve the niche's audience. Skip channels under 1,000 subscribers. Read each for its most-viewed video as returned, average views and subscribers. Add a known leader only if the searches missed it.
4. Compute three scores from that sample. Leave out, and name, any channel whose views per subscriber exceed three times the sample's median, never one that is only big. If a read and a search hit disagree, trust the read. Round each score, cap it at 100, then band it.
   - Market Size: average each channel's most-viewed video, divide by 1,000,000, and multiply by 100.
   - Unsaturated: for each channel, divide average views by subscribers. Average those ratios, divide by 1.1, and multiply by 100.
   - Profitable: average the low RPM estimates from the search hits' channel data, divide by 7 dollars, and multiply by 100.
   - Bands: under 50 is weak 🔴, 50 to 70 is fair 🟡, and 71 or more is strong 🟢.
5. Score all three yourself from the analysis; it outweighs the formula.
6. If more than two sampled channels lost ads, search once for more and name any shared format.
7. Name the winning formats, by ratio on the video hits, what the leaders never cover, and two or three ideas that bend it. View the thumbnail of every video you feature, and say if one fails.

## Output Format

```markdown
# ⚖️ Niche Verdict: {niche, or the strongest of the shortlist}

- **Verdict:** {enter, enter with a twist, or stay out}, {why, with numbers}
- **Sample:** {n} channels analyzed, mostly {top two or three tags}, {language and any other filter applied}
- **Scored on:** {n} on-topic channels behind {n} top videos, {window, and whether it was widened}{, for a new idea: which of its two niches}
- **Left out of the scores:** {channels, and why; drop this bullet if none}

## 🆚 Shortlist
{Only with a shortlist, or the two niches behind a new idea: one analysis per niche. Write "too thin" for a niche whose sample has fewer than 10 channels or is off topic. Everything after this section is about the strongest niche.}

| Niche | Channels | Typical views | Small channels' reach | Newcomers' reach | Niche views, last 90 days | Verdict |
|---|---:|---:|---:|---:|---:|---|
| {niche} | {n} | {median views per video} | {views per subscriber} | {views per subscriber} | {change, or "not enough data"} | {verdict} |

- **Why {niche}:** {one sentence on why it is the strongest}

## 📈 The Niche in Numbers
These figures describe the {n} channels analyzed, not the whole niche. They are picked by topic match, not size, so many are small. "Channels" counts how many sit behind each figure; one or two is an anecdote.

| Question | Answer | Channels |
|---|---|---:|
| What does a typical channel get? | {median views per video}, middle half {p25} to {p75} | {n} |
| Do small channels win? | under 10K subscribers: {ratio} views per subscriber, against {ratio} for larger ones; {share} beat their size | {n} / {n} |
| Do newcomers win? | started in the last year: {ratio} views per subscriber, against {ratio} for older channels | {n} / {n} |
| Is the niche growing? | {change} in monthly views, last {n} days against the {n} before, or "not enough older channels to say" | {n} |
| Is the typical channel growing? | {change}, and {share} of channels growing | {n} |
| Who takes the recent views? | new channels {share}, small channels {share} | {n} |
| What does it pay? | RPM {band}, an estimate · {share} run ads · {share} sponsored · {share} lost ads this year | {n} |
| What does it take? | {n} videos a month · {length} long · {share} faceless | {n} |

- **Reading:** {from the two growth rows only: both up is healthy; niche up and typical channel flat or down is carried by a few winners; niche down and typical channel up is big channels fading while the rest grow; both down is declining}, {then who takes the recent views, in one sentence}

## 🚀 Breaking In
{Newcomers from the sample, the most views a month first. Leave out any that are shrinking.}
- [{channel}]({url}) · started {month year} · {subscribers} subscribers · {median views} median views · {views a month now, and the change} · {"lost ads" with the month, if it did}

## ⚠️ Lost Ads
{Only when step 6 ran. Otherwise leave this section out.}
- {n} of {n} sampled channels lost ads in the last year · {the format they share, or "no shared format"}
- [{channel}]({url}) · lost ads {month year}

## 📊 Scores
Formula scores are computed like TubeLab's Niche Analyzer, on the channels behind the top videos, as a cross-check. My read is my own judgment of this exact {niche or idea}, from the numbers above. Both run from 0 to 100.

{For a new idea, the formula covers the stronger of its two niches; name it. When My read differs, say why in Based on, such as "one video sets the average", "small channels get few views" or "the typical channel is shrinking".}

| Score | Formula | My read | Based on |
|---|---|---|---|
| Market Size | {n} {🟢, 🟡 or 🔴} | {n} {band emoji} | viral views potential {n}, typical views {n}, {why my read differs, if it does} |
| Unsaturated | {n} {band emoji} | {n} {band emoji} | reach beyond subscribers {ratio}, small channels {ratio}, {why my read differs, if it does} |
| Profitable | {n} {band emoji} | {n} {band emoji} | RPM {band}, from {n} channels, {why my read differs, if it does}; if RPM is missing, say the score could not be computed |

Revenue estimate, unreliable outside English-speaking audiences:

| Views | 1K | 10K | 100K | 1M |
|---|---|---|---|---|
| Revenue | {band} | {band} | {band} | {band} |

## ✅ Formats That Work

### 1. {Format}

[![]({thumbnail})]({video url})

- [{channel}]({url}) · [{title}]({video url}) · {views, ratio, date}
- [{channel}]({url}) · [{title}]({video url}) · {views, ratio, date}
- [{channel}]({url}) · [{title}]({video url}) · {views, ratio, date}

## 🎯 Gaps and Ideas
- **Leaders never cover:** {one sentence}
- **{Idea}:** {one sentence}

## 🌍 Other Languages
{Only if the user asked or the niche looks saturated, since each language is one more analysis. French, German and Spanish: channels found, typical views, open or not. Otherwise leave this section out.}

## 🧭 Entry Plan
- **Angle:** {the gap and the format, in one sentence}
- **First titles:** {three titles}
```

- Length: about 900 words, plus any shortlist. Three items per section.
- Language: plain words and short, complete sentences. Nothing compressed.
- Bullets: one fact each, under 25 words, except quotes and verbatim titles. No extra sections or bullets.
- If it runs long, cut whole items, never proof.
- Links: link every video, channel, moment, brand and offer you cite, built from IDs, handles and links in the data. Never guess one.
- Thumbnails: use the 320px `mqdefault.jpg` image, on its own line under the heading, linked to the video.

## Common Pitfalls

- Do not search videos without `publishedAtFrom` and `classificationQuality` at `"neutral"` or above. Never date-filter the analysis: on channels that keeps only new ones.
- Do not count huge views with almost no likes as demand; they are usually paid.
- Do not judge a niche by big views or many small channels. It is closed when newcomers are missing or get few views.
- Do not name a format from fewer than 3 outliers on different channels.
- Do not judge a sample under 10 channels. Say what would settle it.
