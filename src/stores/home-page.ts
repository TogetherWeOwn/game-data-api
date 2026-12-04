import type { ResponseClass } from "../prices/types";

/** A collector reads a whole rendered page. Reject challenges and incomplete documents. */
export function classifyHomePage({ status, body }: { status: number; body: string }): ResponseClass {
  if ([403, 429].includes(status) || status >= 500 || (status >= 300 && status < 400)) return "blocked";
  if (status !== 200 || !/<\/html>\s*$/i.test(body)) return "broken";
  return /<title>\s*(?:Just a moment|Attention Required|Access Denied)|\bcf-chl-/i.test(body) ? "blocked" : "ok";
}

/** Attribute values from a single opening tag. These selectors only read quoted store attributes. */
export function htmlAttribute(tag: string, name: string): string | undefined {
  return new RegExp(`(?:^|\\s)${name}="([^"]*)"`, "i").exec(tag)?.[1];
}
