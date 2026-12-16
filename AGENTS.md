# AGENTS.md — how to work in this repo

Small commits, clear messages. Free and open source only: MIT, Apache-2.0, BSD, ISC, CC0, CC-BY (with credit) and OFL fonts. Nothing paid.

## Agent skills (mirrored from `shycodelix/avante`)

These live in `.claude/skills/` and `.codex/skills/`, copied from
`avante/.agents/skills` by `node scripts/sync-skills.mjs` in the avante repo.
`SKILLS.json` in each folder is the pin: if it is behind, the mirror is stale.
Do not edit a mirrored skill here; change it in avante and sync again.

- **make-interfaces-feel-better** (MIT) — micro-interactions, spacing, type, hierarchy. Use when a screen works but feels flat. Rule: every interactive element has a hover, a focus ring and a press state, or it is not finished.
- **better-design** (MIT) — art direction and frontend design. Use when starting a page or window, or when a screen reads as a template. Rule: pick a direction from the product before you pick a colour.
- **spotkit** (MIT) — minimal abstract SVG icons. Use for any new icon. Rule: Spotkit for icons; no generic icon font, no emoji as an icon.
- **awesome-motion-design** (CC0) — GSAP, Motion, Remotion, Lottie, Rive guidance. Use when writing a duration, easing or stagger. Rule: motion comes from a token, never a number typed into a component.
- **extract-design-system** (MIT) — pulls colour, type, spacing, radius and shadow tokens out of a page. Use to prove the tokens match what ships. Rule: run it on our own site to check; on references to learn, never to copy.
- **logo-design** (MIT) — logo and wordmark principles. Use when a mark is drawn or revised. Rule: a mark must read at 16 px in one colour before it gets a gradient.
- **cc-skills** (MIT) — `frontend-design-deslop` and `skill-progressive-disclosure-design`. Use when a UI reads as AI-generated. Rule: design and frontend skills only.
- **remocn** (MIT) — Remotion scenes and transitions. Use for the showreel and clips, last. Rule: do not animate a look that is about to change.
