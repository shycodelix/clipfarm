/* ---------------------------------------------------------------------------
   Server-side OG cards, without a browser.

   The card is a 1200×630 HTML document and an inline SVG string. snapdom
   (MIT, 8ae79898) and takumi (Apache-2.0, c9208572; its repo also has a MIT
   file) are recorded as capture/raster candidates only; this module renders the
   card first, with no dependency and no network request, so a static export can
   write it on the server.
   --------------------------------------------------------------------------- */

export const OG_WIDTH = 1200;
export const OG_HEIGHT = 630;

export function escapeMarkup(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function ogCardModel({
  title = "shycodelix",
  subtitle = "",
  kicker = "ESPORTS · PRODUCTION · CONTENT",
  site = "shycodelix.com",
  accent = "#FE3C01",
  theme = "dark",
} = {}) {
  const clean = (value) => String(value ?? "").replace(/\s+/g, " ").trim();
  const safeAccent = /^#[0-9a-fA-F]{3,8}$/.test(String(accent || "")) ? String(accent) : "#FE3C01";
  return {
    width: OG_WIDTH,
    height: OG_HEIGHT,
    title: clean(title) || "shycodelix",
    subtitle: clean(subtitle).slice(0, 180),
    kicker: clean(kicker).slice(0, 80),
    site: clean(site).slice(0, 80),
    accent: safeAccent,
    theme: theme === "light" ? "light" : "dark",
  };
}

export function renderOgSvg(input) {
  const model = ogCardModel(input);
  const background = model.theme === "light" ? "#ffffff" : "#0b0b0b";
  const ink = model.theme === "light" ? "#0b0b0b" : "#ffffff";
  const title = escapeMarkup(model.title);
  const subtitle = escapeMarkup(model.subtitle);
  const kicker = escapeMarkup(model.kicker);
  const site = escapeMarkup(model.site);
  const accent = escapeMarkup(model.accent);
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${model.width}" height="${model.height}" viewBox="0 0 ${model.width} ${model.height}" role="img" aria-label="${title}">`,
    `<rect width="${model.width}" height="${model.height}" fill="${background}"/>`,
    `<rect x="64" y="72" width="64" height="8" fill="${accent}"/>`,
    `<text x="64" y="132" fill="${ink}" font-family="Outfit, Arial, sans-serif" font-size="22" letter-spacing="2">${kicker}</text>`,
    `<text x="64" y="286" fill="${ink}" font-family="Outfit, Arial, sans-serif" font-weight="700" font-size="92">${title.slice(0, 70)}</text>`,
    subtitle ? `<text x="64" y="356" fill="${ink}" opacity="0.72" font-family="Outfit, Arial, sans-serif" font-size="34">${subtitle.slice(0, 100)}</text>` : "",
    `<rect x="64" y="520" width="${model.width - 128}" height="2" fill="${ink}" opacity="0.18"/>`,
    `<text x="64" y="570" fill="${ink}" font-family="Outfit, Arial, sans-serif" font-size="24" opacity="0.72">${site}</text>`,
    `<circle cx="${model.width - 96}" cy="${model.height - 92}" r="16" fill="${accent}"/>`,
    "</svg>",
  ].filter(Boolean).join("");
}

export function renderOgHtml(input) {
  const model = ogCardModel(input);
  const background = model.theme === "light" ? "#ffffff" : "#0b0b0b";
  const ink = model.theme === "light" ? "#0b0b0b" : "#ffffff";
  const svg = renderOgSvg(model);
  return [
    "<!doctype html>",
    `<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">`,
    `<title>${escapeMarkup(model.title)}</title>`,
    `<style>html,body{margin:0;background:${background};color:${ink};font-family:Outfit,Arial,sans-serif}svg{display:block;width:${OG_WIDTH}px;height:${OG_HEIGHT}px}</style>`,
    `</head><body>${svg}</body></html>`,
  ].join("");
}

export function renderOgCard(input) {
  const model = ogCardModel(input);
  return { ...model, svg: renderOgSvg(model), html: renderOgHtml(model) };
}
