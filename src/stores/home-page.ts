import type { ResponseClass } from "../prices/types";

export function classifyHomePage({
  status,
  body,
}: {
  status: number;
  body: string;
}): ResponseClass {
  if ([403, 429].includes(status) || status >= 500 || (status >= 300 && status < 400))
    return "blocked";
  if (status !== 200 || !/<\/html>\s*$/i.test(body)) return "broken";
  return /<title>\s*(?:Just a moment|Attention Required|Access Denied)|\bcf-chl-/i.test(body)
    ? "blocked"
    : "ok";
}

export function htmlAttribute(tag: string, name: string): string | undefined {
  return new RegExp(`(?:^|\\s)${name}="([^"]*)"`, "i").exec(tag)?.[1];
}
