import type { ResponseClass } from "../prices/types";
import { isRecord, parseJson } from "./shared";

export function ldJson(html: string, type: string): Record<string, unknown>[] {
  const models: Record<string, unknown>[] = [];
  for (const [, body] of html.matchAll(
    /<script\b[^>]*\btype="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/gi,
  )) {
    const data = parseJson(body);
    if (isRecord(data) && data["@type"] === type) models.push(data);
  }
  return models;
}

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
