import { IGDB_URL, igdbGameUrl } from "../catalog/attribution";

/** Markup that is already escaped. Only `html` and `raw` make one. */
export class SafeHtml {
  constructor(readonly value: string) {}
  toString(): string {
    return this.value;
  }
}

const ESCAPES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };

export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => ESCAPES[char]);
}

type Part = SafeHtml | string | number | null | undefined | false | readonly Part[];

function render(part: Part): string {
  if (part === null || part === undefined || part === false) return "";
  if (part instanceof SafeHtml) return part.value;
  if (Array.isArray(part)) return part.map(render).join("");
  return escapeHtml(String(part));
}

/** Template tag: every interpolated value is escaped unless it is already SafeHtml. */
export function html(strings: TemplateStringsArray, ...values: Part[]): SafeHtml {
  let out = strings[0];
  values.forEach((value, i) => (out += render(value) + strings[i + 1]));
  return new SafeHtml(out);
}

/** Trusted constant markup only (never request or database values). */
export function raw(value: string): SafeHtml {
  return new SafeHtml(value);
}

export const COMPANY = "TWO Gaming LLC";

/** The game used in examples: priced on Steam in every region we read. */
/** The docs' example game. Its Steam price must be tracked in every environment, so the quick start works on the first try. */
export const EXAMPLE_GAME = { steamAppId: "1245620", igdbUrl: "https://www.igdb.com/games/elden-ring" } as const;
export const CONTACT_EMAIL = "api@togetherweown.com";

/**
 * One policy for every page: no inline script or style, no framing.
 * Forms post only to this origin (Checkout is a redirect from our own POST).
 */
const SITE_HEADERS: Record<string, string> = {
  "Content-Type": "text/html; charset=utf-8",
  "Content-Security-Policy":
    "default-src 'none'; style-src 'self'; script-src 'self'; img-src 'self'; connect-src 'self'; " +
    "form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
  "X-Frame-Options": "DENY",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "same-origin",
};

const BEACON_SCRIPT = "https://static.cloudflareinsights.com/beacon.min.js";
const BEACON_ORIGIN = "https://cloudflareinsights.com";

/** Covers all site documents, including portal POST results and error pages. */
export function observePage(response: Response, requestId: string, token: string | undefined, publicStatus: boolean): Response {
  if (!response.body || !response.headers.get("Content-Type")?.startsWith("text/html")) return response;
  const beacon = token && /^[0-9a-f]{32}$/i.test(token);
  const error = response.status >= 400;
  if (!beacon && !error) return response;

  const rewriter = new HTMLRewriter();
  if (beacon) {
    const policy = SITE_HEADERS["Content-Security-Policy"]
      .replace("script-src 'self'", `script-src 'self' ${BEACON_SCRIPT}`)
      .replace("connect-src 'self'", `connect-src 'self' ${BEACON_ORIGIN}`);
    response.headers.set("Content-Security-Policy", policy);
    const snippet = html`<script type="module" fetchpriority="low" src="${BEACON_SCRIPT}" data-cf-beacon="${JSON.stringify({ token })}"></script>`;
    rewriter.on("body", {
      element(body) { body.append(snippet.value, { html: true }); },
    });
  }
  if (error) {
    response.headers.set("Cache-Control", "no-store");
    const reference = html`<p>Request ID <code>${requestId}</code></p>${publicStatus && html`<p><a href="/status">Service status</a></p>`}`;
    rewriter.on("main", {
      element(main) { main.append(reference.value, { html: true }); },
    });
  }
  return rewriter.transform(response);
}

export interface PageOptions {
  title: string;
  description?: string;
  /** Path of the current page, for the nav. */
  path: string;
  /** Extra script under /assets (same origin only). */
  script?: string;
  status?: number;
  /** Pages with secrets or per-user state are never cached. */
  cache?: "public" | "no-store";
}

const NAV: readonly [string, string][] = [
  ["/pricing", "Pricing"],
  ["/docs", "Docs"],
  ["/dashboard", "Dashboard"],
];

export function page(options: PageOptions, body: SafeHtml): Response {
  const nav = NAV.map(([href, label]) =>
    html`<a href="${href}"${options.path === href ? raw(' aria-current="page"') : ""}>${label}</a>`,
  );
  const document = html`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="color-scheme" content="light dark">
  <title>${options.title}</title>
  ${options.description ? html`<meta name="description" content="${options.description}">` : ""}
  <link rel="stylesheet" href="/assets/site.css">
  ${options.script ? html`<script type="module" src="${options.script}"></script>` : ""}
</head>
<body>
  <a class="skip-link" href="#main">Skip to main content</a>
  <header class="site-header">
    <a class="brand" href="/">Game Data API</a>
    <nav aria-label="Main">${nav}</nav>
  </header>
  <main id="main" tabindex="-1">
${body}
  </main>
  <footer class="site-footer">
    <p>Game Data API by ${COMPANY}, Texas, USA. Prices come from each store's own public pages and name the store.</p>
    <p>Game IDs: <a href="${IGDB_URL}">IGDB.com</a>. IGDB data is not sold through this API; IGDB IDs appear only as references in our cross-store mappings.</p>
    <nav aria-label="Company">
      <a href="/about">About</a>
      <a href="/contact">Contact</a>
      <a href="/terms">API Terms</a>
      <a href="/privacy">Privacy</a>
      <a href="/v1/openapi.json">OpenAPI</a>
    </nav>
  </footer>
</body>
</html>
`;
  const cache = options.cache === "no-store" ? "no-store" : "public, max-age=300";
  return new Response(document.value, {
    status: options.status ?? 200,
    headers: { ...SITE_HEADERS, "Cache-Control": cache },
  });
}

/** "View on IGDB.com" for a game, wherever a game is shown. Only well-formed IGDB game URLs. */
export function igdbGameLink(gameUrl: unknown): SafeHtml {
  const url = igdbGameUrl(gameUrl);
  return url ? html`<a class="igdb-link" href="${url}">View on IGDB.com</a>` : raw("");
}
