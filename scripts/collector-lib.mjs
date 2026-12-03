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
    const pre = /<pre[^>]*>([\s\S]*)<\/pre>/.exec(stdout);
    const body = pre ? pre[1].replace(/&(lt|gt|quot|#39|amp);/g, (m) => ENTITIES[m]) : stdout;
    return { status: Number(/status=(\d{3})/.exec(stderr)?.[1] ?? 200), body };
  }
  const note = /::\s*\w+:\s*(.*)$/m.exec(String(stderr))?.[1] ?? "";
  const http = Number(/HTTP (\d{3})/.exec(note)?.[1] ?? 0);
  if (/challenge|blocked/.test(note)) return { status: [403, 429, 503].includes(http) ? http : 403, body: "" };
  if (http >= 400) return { status: http, body: "" };
  return null;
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
