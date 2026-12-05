import { FAVICON_ICO_BASE64, SHARE_IMAGE_PNG_BASE64 } from "./share-assets.generated";

/** Static assets for the public pages, served from this Worker (no CDN, nothing third-party). */

export const SHARE_IMAGE_PATH = "/assets/share.png";
export const FAVICON_SVG_PATH = "/favicon.svg";
export const FAVICON_ICO_PATH = "/favicon.ico";

export const SITE_CSS = `:root {
  color-scheme: light dark;
  --bg: light-dark(#fbfbfd, #111318);
  --fg: light-dark(#16181d, #e7e9ee);
  --muted: light-dark(#5b6070, #a0a6b4);
  --card: light-dark(#ffffff, #1a1d24);
  --line: light-dark(#dfe2ea, #2b303b);
  --accent: light-dark(#3a4fd8, #8fa0ff);
  --accent-fg: light-dark(#ffffff, #0d1020);
  --warn: light-dark(#fff4d6, #3a2f12);
  --mono: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  accent-color: var(--accent);
}
* { box-sizing: border-box; }
body {
  margin: 0;
  font: 16px/1.55 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
  background: var(--bg);
  color: var(--fg);
}
a { color: var(--accent); }
main { max-width: 64rem; margin: 0 auto; padding: 1.5rem 1.25rem 3rem; }
.site-header, .site-footer { max-width: 64rem; margin: 0 auto; padding: 1rem 1.25rem; }
.site-header { display: flex; flex-wrap: wrap; gap: 1rem; align-items: center; justify-content: space-between; }
.site-header nav, .site-footer nav { display: flex; flex-wrap: wrap; gap: 1rem; }
.site-header nav a, .site-footer nav a { text-decoration: none; }
.site-header nav a[aria-current="page"] { font-weight: 600; text-decoration: underline; }
.brand { font-weight: 700; color: var(--fg); text-decoration: none; }
.site-footer { border-top: 1px solid var(--line); color: var(--muted); font-size: 0.9rem; }
h1 { font-size: clamp(1.8rem, 4vw, 2.6rem); line-height: 1.2; text-wrap: balance; }
h2 { margin-top: 2.5rem; text-wrap: balance; }
p { text-wrap: pretty; }
.lead { font-size: 1.15rem; color: var(--muted); max-width: 44rem; }
.button {
  display: inline-block; padding: 0.6rem 1.1rem; border-radius: 0.5rem; border: 1px solid var(--accent);
  background: var(--accent); color: var(--accent-fg); font: inherit; font-weight: 600; text-decoration: none; cursor: pointer;
}
.button.secondary { background: transparent; color: var(--accent); }
.button:disabled { opacity: 0.6; cursor: not-allowed; }
.actions { display: flex; flex-wrap: wrap; gap: 0.75rem; margin: 1.25rem 0; }
.grid { display: grid; gap: 1rem; grid-template-columns: repeat(auto-fit, minmax(13rem, 1fr)); }
.card { background: var(--card); border: 1px solid var(--line); border-radius: 0.75rem; padding: 1.1rem 1.25rem; }
.card h3 { margin-top: 0; }
.price-sample { margin-inline: 0; }
.plan .price { font-size: 1.5rem; font-weight: 700; margin: 0.25rem 0; }
.plan ul { padding-left: 1.1rem; }
pre, code { font-family: var(--mono); font-size: 0.9em; }
pre { background: var(--card); border: 1px solid var(--line); border-radius: 0.5rem; padding: 0.9rem 1rem; overflow-x: auto; }
table { border-collapse: collapse; width: 100%; }
th, td { text-align: left; padding: 0.45rem 0.6rem; border-bottom: 1px solid var(--line); vertical-align: top; }
.plan-comparison { overflow-x: auto; margin-block: 1rem; }
.plan-comparison caption { text-align: left; font-weight: 700; }
.plan-comparison table { border-collapse: separate; border-spacing: 0; }
.plan-comparison th { min-inline-size: 8rem; }
.plan-comparison tr > :first-child { position: sticky; inset-inline-start: 0; background: var(--bg); }
.status-table { overflow: auto; max-block-size: 32rem; margin-block: 1rem; }
.status-table caption { text-align: left; color: var(--muted); }
.status-table table { border-collapse: separate; border-spacing: 0; }
.status-table thead { position: sticky; inset-block-start: 0; z-index: 1; background: var(--bg); }
.status-table tbody th { position: sticky; inset-inline-start: 0; background: var(--bg); overflow-wrap: anywhere; }
.status-table tbody td { white-space: nowrap; }
.method { font-family: var(--mono); font-weight: 700; }
.endpoint { margin: 1.25rem 0; padding-bottom: 1rem; border-bottom: 1px solid var(--line); }
.endpoint h3 { font-family: var(--mono); font-size: 1rem; overflow-wrap: anywhere; }
.badge { display: inline-block; font-size: 0.8rem; padding: 0.05rem 0.5rem; border: 1px solid var(--line); border-radius: 1rem; color: var(--muted); }
.notice { background: var(--warn); border: 1px solid var(--line); border-radius: 0.5rem; padding: 0.75rem 1rem; }
.muted { color: var(--muted); }
form.stack { display: grid; gap: 0.75rem; max-width: 28rem; }
label { font-weight: 600; }
input[type="email"], input[type="text"], input[type="password"], select {
  font: inherit; padding: 0.55rem 0.7rem; border-radius: 0.4rem; border: 1px solid var(--line); background: var(--card); color: var(--fg); width: 100%;
}
input:user-invalid { border-color: #d33; }
.secret { font-family: var(--mono); overflow-wrap: anywhere; user-select: all; }
[hidden] { display: none !important; }
.skip-link { position: absolute; left: 0.5rem; top: -3rem; padding: 0.5rem 0.75rem; background: var(--card); border: 1px solid var(--line); border-radius: 0.4rem; }
.skip-link:focus-visible { top: 0.5rem; }
:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
`;

/** The brand mark of scripts/share-art.ts: a stepped price line on a rounded square. */
export const FAVICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="7" fill="#3a4fd8"/><path d="M6 22H12V15H19V19H26V9" fill="none" stroke="#fff" stroke-width="3" stroke-linecap="square"/></svg>
`;

const bytes = (base64: string) => Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));
/** A static image or icon: built once from scripts/share-art.ts, so it changes only with a deploy. */
export const SHARE_IMAGE = bytes(SHARE_IMAGE_PNG_BASE64);
export const FAVICON_ICO = bytes(FAVICON_ICO_BASE64);
export const IMAGE_CACHE_SECONDS = 86_400;

export function assetResponse(body: BodyInit, contentType: string, maxAge = 300): Response {
  return new Response(body, {
    headers: {
      "Content-Type": contentType,
      "Cache-Control": `public, max-age=${maxAge}`,
      "X-Content-Type-Options": "nosniff",
    },
  });
}
