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

/**
 * The answer to relay from one page-read run of a store page, judged by where the read ended up.
 * page-read follows redirects (HTTP or script) and reports the final URL of the document it reached
 * (`final=`), also on a failed read. A read that ended off the store's hosts is the store refusing
 * the read, relayed as a block with no body, so neither another site's page nor its status (a 404
 * there is not the store's 404) passes for the store's. A read with a body whose final URL is not
 * reported is not relayed. `problem` names why an answer was replaced, for the log.
 */
export function storeAnswer(failed, stdout, stderr, hosts) {
  const answer = pageReadAnswer(failed, stdout, stderr);
  if (answer === null) return { answer, problem: "no_answer" };
  // Only page-read's own fields: the verdict text after " :: " can carry upstream text.
  const summary = (String(stderr).match(/^\[page-read\] .*$/gm)?.at(-1) ?? "").split(" :: ")[0];
  const final = /\sfinal=(\S+)/.exec(summary)?.[1];
  if (final === undefined || final === "-") {
    // A failed read that reached no document relays only page-read's bodyless verdict.
    return failed ? { answer, problem: null } : { answer: null, problem: "final_url_missing" };
  }
  if (allowedHost(final, hosts) === null) return { answer: { status: 403, body: "" }, problem: "offsite_redirect" };
  return { answer, problem: null };
}
