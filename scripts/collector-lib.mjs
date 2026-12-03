// Pure helpers of the home-line collector (scripts/collect-home-line.mjs), kept apart so they are
// unit-tested (test/collector.test.ts).

const ENTITIES = { "&lt;": "<", "&gt;": ">", "&quot;": '"', "&#39;": "'", "&amp;": "&" };

/**
 * The store's answer from one page-read run, or null when there is none to relay (page-read or the
 * home line failed). Firefox's JSON viewer page is unwrapped. On failure, page-read reports the
 * store's refusal on the attempt ("home: blocked (HTTP 429)", "home: block/challenge page",
 * "home: HTTP 404"); its block verdict wins over a bare status.
 */
export function pageReadAnswer(failed, stdout, stderr) {
  if (!failed) {
    // Only a document that is nothing but a <pre> of JSON (tags before it, closing tags after
    // it) is the viewer; a store's HTML page with a <pre> anywhere in it is relayed whole.
    const pre = /^\s*(?:<[^>]+>\s*)*<pre[^>]*>([^<]*)<\/pre>\s*(?:<\/[^>]+>\s*)*$/.exec(stdout);
    const unwrapped = pre ? pre[1].replace(/&(lt|gt|quot|#39|amp);/g, (m) => ENTITIES[m]) : null;
    const body = unwrapped !== null && isJson(unwrapped) ? unwrapped : stdout;
    return { status: Number(/status=(\d{3})/.exec(stderr)?.[1] ?? 200), body };
  }
  const note = /::\s*\w+:\s*(.*)$/m.exec(String(stderr))?.[1] ?? "";
  const http = Number(/HTTP (\d{3})/.exec(note)?.[1] ?? 0);
  if (/challenge|blocked/.test(note)) return { status: [403, 429, 503].includes(http) ? http : 403, body: "" };
  if (http >= 400) return { status: http, body: "" };
  return null;
}

function isJson(text) {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

/** Only https reads to the store's own hosts; returns the host or null. */
export function allowedHost(url, hosts) {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" && hosts.includes(parsed.hostname) ? parsed.hostname : null;
  } catch {
    return null;
  }
}
