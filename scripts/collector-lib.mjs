// Pure helpers of the home-line collector (scripts/collect-home-line.mjs), kept apart so they are
// unit-tested (test/collector.test.ts).

import { isLoginUrl } from "../src/prices/block-signals.ts";

const ENTITIES = { "&lt;": "<", "&gt;": ">", "&quot;": '"', "&#39;": "'", "&amp;": "&" };

/**
 * The store's answer from one page-read run, or null when there is none to relay (page-read or the
 * home line failed). Firefox's JSON viewer page is unwrapped. On failure, page-read reports the
 * store's refusal on the attempt ("home: blocked (HTTP 429)", "home: block/challenge page",
 * "home: HTTP 404"); its block verdict wins over a bare status.
 */
export function pageReadAnswer(failed, stdout, stderr) {
  // Only page-read's own summary line: anything else on stderr is diagnostics.
  const { fields, verdict } = pageReadSummary(stderr);
  if (!failed) {
    // Only a document that is nothing but a <pre> of JSON (tags before it, closing tags after
    // it) is the viewer; a store's HTML page with a <pre> anywhere in it is relayed whole.
    const pre = /^\s*(?:<[^>]+>\s*)*<pre[^>]*>([^<]*)<\/pre>\s*(?:<\/[^>]+>\s*)*$/.exec(stdout);
    const unwrapped = pre ? pre[1].replace(/&(lt|gt|quot|#39|amp);/g, (m) => ENTITIES[m]) : null;
    const body = unwrapped !== null && isJson(unwrapped) ? unwrapped : stdout;
    return { status: Number(/(?:^|\s)status=(\d{3})(?:\s|$)/.exec(fields)?.[1] ?? 200), body };
  }
  // `<tier>: <verdict>` (the collector reads one tier).
  const note = verdict.replace(/^\w+:\s*/, "");
  if (note.startsWith("error:")) return null;
  const http = Number(/HTTP (\d{3})/.exec(note)?.[1] ?? 0);
  if (/challenge|blocked/.test(note)) return { status: [403, 429, 503].includes(http) ? http : 403, body: "" };
  if (http >= 400) return { status: http, body: "" };
  return null;
}

/**
 * page-read's last `[page-read]` line, split into its own fields and the attempts' verdict text
 * (after " :: "), which can carry upstream text and is never read for fields.
 */
function pageReadSummary(stderr) {
  const line = String(stderr).match(/^\[page-read\] .*$/gm)?.at(-1) ?? "";
  const cut = line.indexOf(" :: ");
  return cut < 0 ? { fields: line, verdict: "" } : { fields: line.slice(0, cut), verdict: line.slice(cut + 4) };
}

function isJson(text) {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

/** Only https reads to the store's own hosts (default port, no credentials); returns the host or null. */
export function allowedHost(url, hosts) {
  try {
    const parsed = new URL(url);
    const plain = parsed.protocol === "https:" && parsed.port === "" && parsed.username === "" && parsed.password === "";
    return plain && hosts.includes(parsed.hostname) ? parsed.hostname : null;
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
 * reported is not relayed, and neither is a failed read that reached no document. `problem` names
 * why an answer was replaced, for the log.
 */
export function storeAnswer(failed, stdout, stderr, hosts) {
  const final = /(?:^|\s)final=(\S+)/.exec(pageReadSummary(stderr).fields)?.[1];
  // Where the read ended is judged first, whatever page-read made of the page there.
  if (final !== undefined && final !== "-" && allowedHost(final, hosts) === null) {
    return { answer: { status: 403, body: "" }, problem: "offsite_redirect" };
  }
  // No document reached (or none reported): no store answer, whatever the verdict text says (an
  // error's diagnostics can contain "HTTP 404"); the read is retried or reported, never settled.
  if (final === undefined || final === "-") return { answer: null, problem: failed ? "no_answer" : "final_url_missing" };
  if (isLoginUrl(final)) return { answer: { status: 403, body: "" }, problem: "login_redirect" };
  const answer = pageReadAnswer(failed, stdout, stderr);
  if (answer === null) return { answer, problem: "no_answer" };
  // page-read can hand back a document that ends after its <head> (DreamGame, 1 of 2 reads of one
  // page, 2026-12-03): that is page-read's hiccup, not the store's answer, so it is retried, never
  // relayed for the Worker to judge as a broken or blocked store page.
  if (truncatedDocument(answer.body)) return { answer: null, problem: "truncated_document" };
  return { answer, problem: null };
}

/**
 * An HTML document (doctype or <html> first, comments aside) that ends right after its </head>, nothing but a
 * closing </html> after it: a read cut off before the page's content.
 */
function truncatedDocument(body) {
  let end = body.trimEnd();
  let tagEnd = end.length - 1;
  if (end[tagEnd] === ">") {
    while (tagEnd > 0 && " \t\n\f\r".includes(end[tagEnd - 1])) tagEnd--;
    if (tagEnd >= 6 && end.slice(tagEnd - 6, tagEnd).toLowerCase() === "</html") {
      end = end.slice(0, tagEnd - 6).trimEnd();
    }
  }
  if (end.slice(-7).toLowerCase() !== "</head>") return false;

  const start = skipLeadingComments(body, 0);
  const doctype = /<!doctype html[^>]*>/iy;
  doctype.lastIndex = start;
  const html = /<html[\s>]/iy;
  html.lastIndex = doctype.test(body) ? skipLeadingComments(body, doctype.lastIndex) : start;
  return html.test(body);
}

function skipLeadingComments(body, offset) {
  const whitespace = /\s*/y;
  while (true) {
    whitespace.lastIndex = offset;
    whitespace.test(body);
    offset = whitespace.lastIndex;
    if (!body.startsWith("<!--", offset)) return offset;
    // Each comment ends at its first closing delimiter; advance without revisiting it.
    const close = body.indexOf("-->", offset + 4);
    if (close === -1) return offset;
    offset = close + 3;
  }
}

/**
 * Whether page-read ended on another page than the one asked for (its `final=` URL, after any
 * redirect, from page-read's own summary line only): host, path (trailing slash aside) or query
 * differ, or no final URL is reported.
 */
export function pageReadMoved(stderr, url) {
  const final = /(?:^|\s)final=(\S+)/.exec(pageReadSummary(stderr).fields)?.[1];
  // No final URL reported: where the read ended is unknown, so it is never taken for this page.
  if (final === undefined || final === "-") return true;
  const key = (text) => {
    const parsed = new URL(text);
    return `${parsed.hostname.toLowerCase()}${parsed.pathname.replace(/\/+$/, "")}${parsed.search}`;
  };
  try {
    return key(final) !== key(url);
  } catch {
    return true;
  }
}

/**
 * One read with spaced retries: `attempt()` once, then again after each wait while it returns null
 * (no store answer: page-read or the home line hiccuped, or the document was cut off). A store's
 * own block or error page is an answer and is returned at once, and a read that cannot be retried
 * (`retryable` false: an entry the collector never reads) is tried once.
 */
export async function readSpaced(attempt, retryable, waitsMs, sleep) {
  let answer = await attempt();
  for (const wait of waitsMs) {
    if (answer !== null || !retryable) break;
    await sleep(wait);
    answer = await attempt();
  }
  return answer;
}
