import { decodeHTML } from "entities";
import { sha256Hex } from "../keys";
import { combineRights, directive, type FeedItem, type Rights } from "./steam";

export type NewsKind = "patch" | "hotfix" | "event" | "news";
export type Classify = (title: string, text: string) => Promise<NewsKind | null>;

interface Facts {
  kind: NewsKind;
  version: string | null;
  build: string | null;
  change: { metric: "damage" | "cooldown" | "health"; before: string; after: string } | null;
}

export interface Content extends Facts {
  rights: Rights;
  factsKind: NewsKind;
  modelKind: NewsKind | null;
  summary: string | null;
  bodyHash: string | null;
}

const words = (value: string) =>
  value
    .normalize("NFKC")
    .toLowerCase()
    .match(/[\p{L}\p{M}\p{N}]+/gu) ?? [];
export const titleKey = (value: string) =>
  value.normalize("NFKC").trim().replace(/\s+/gu, " ").toLowerCase();
export const releaseTitleHash = (key: string) => sha256Hex(`gda/news/release-title/v1\0${key}`);

export function overlaps(summary: string, text: string): boolean {
  const output = words(summary);
  if (output.length < 12) return false;
  const source = ` ${words(text).join(" ")} `;
  for (let i = 0; i <= output.length - 12; i++) {
    if (source.includes(` ${output.slice(i, i + 12).join(" ")} `)) return true;
  }
  return false;
}

const explicitReservation =
  /\b(?:text and data mining|(?:ai|model) training|tdm)\s+(?:is\s+|are\s+)?(?:expressly\s+)?(?:prohibited|forbidden|reserved|not (?:allowed|permitted))\b|\breserv(?:e|es|ed)\s+(?:all\s+)?(?:rights|permission)\s+(?:for|to|over)\s+(?:text and data mining|tdm|(?:ai|model) training)\b/i;

const rightsTopic =
  /\b(?:tdm|data mining|generative ai|artificial intelligence|machine learning|llms?|(?:ai|model) training|ai use|train(?:ing)? (?:ai|(?:the |any )?models?))\b/g;
const restriction =
  /\b(?:reserv(?:e|es|ed|ation)|opt(?:ed|s)? out|prohibit(?:s|ed|ion)?|forbid(?:s|den)?|exclud(?:e|es|ed)|unauthori[sz]ed|no|without permission|not (?:for|licensed|allowed|permitted|authori[sz]ed)|(?:may|must|shall|do|should) not|cannot|(?:can|don|doesn|isn|aren|won|mustn|shouldn) t)\b/;

export function textRights(value: string): Rights {
  const normalized = words(value).join(" ");
  if (explicitReservation.test(normalized)) return "reserved";
  for (const match of normalized.matchAll(rightsTopic)) {
    const start = Math.max(0, match.index - 100);
    const end = match.index + match[0].length + 100;
    if (restriction.test(normalized.slice(start, end))) return "unresolved";
  }
  return "clear";
}

/** What a feed row says about itself. Unclear wording never hides an explicit reservation. */
export async function statedRights(item: FeedItem, policy: Rights): Promise<Rights> {
  const own = combineRights(item.rights, textRights(item.title));
  if (own === "reserved" || policy === "reserved") return own;
  return combineRights(own, (await inspectBody(item.body(), "clear")).rights);
}

function bbcode(value: string): string {
  return value
    .replace(/\[(?:\/)?(?:h[1-6]|p|list|olist|\*|quote|table|tr|td|br)(?:=[^\]]*)?\]/gi, " ")
    .replace(/\[(?:\/)?(?:b|i|u|strike|url|spoiler)(?:=[^\]]*)?\]/gi, "");
}

const reprintNotice =
  /\b(?:(?:reprinted|republished) (?:with permission|from|by)|originally (?:published|posted|appeared) (?:on|at|in)|syndicated (?:from|by)|courtesy of (?:ign|pc gamer|rock paper shotgun))\b/i;

export async function inspectBody(
  raw: string,
  rights: Rights,
  canonicalUrl?: string,
): Promise<{ text: string; rights: Rights; reprint?: true }> {
  if (rights !== "clear") return { text: "", rights };
  if (raw.length > 100_000) return { text: "", rights: "unresolved" };
  let text = "";
  let reprint = false;
  const rewriter = new HTMLRewriter()
    .on("meta", {
      element(element) {
        const name =
          element.getAttribute("name") ??
          element.getAttribute("http-equiv") ??
          element.getAttribute("property") ??
          "";
        rights = combineRights(rights, directive(name, element.getAttribute("content") ?? ""));
      },
    })
    .on("link[rel]", {
      element(element) {
        const rel = element.getAttribute("rel")?.toLowerCase().split(/\s+/) ?? [];
        if (rel.some((value) => value === "tdm-policy" || value === "ai-policy"))
          rights = combineRights(rights, "unresolved");
        if (!canonicalUrl || !rel.some((value) => value === "canonical" || value === "original"))
          return;
        try {
          const href = element.getAttribute("href");
          const url = href && new URL(href, canonicalUrl);
          if (!url || url.username || url.password || url.origin + url.pathname !== canonicalUrl)
            reprint = true;
        } catch {
          reprint = true;
        }
      },
    })
    .on(
      "script, style, template, figure, picture, audio, video, iframe, embed, object, svg, noscript, blockquote",
      {
        element(element) {
          element.remove();
        },
      },
    )
    .on("p, li, br, div, h1, h2, h3, h4, tr", {
      element() {
        text += " ";
      },
    })
    .onDocument({
      text(chunk) {
        text += chunk.text;
      },
    });
  // Text handlers retain HTML entities.
  await rewriter
    .transform(
      new Response(bbcode(raw), { headers: { "content-type": "text/html;charset=utf-8" } }),
    )
    .arrayBuffer();
  text = decodeHTML(text);
  rights = combineRights(rights, textRights(text));
  if (/<meta\b[^>]*(?:reservation|noai|notdm)/i.test(text))
    rights = combineRights(rights, "unresolved");
  reprint ||= canonicalUrl !== undefined && reprintNotice.test(text);
  return { text: rights === "clear" ? text : "", rights, ...(reprint ? { reprint: true } : {}) };
}

function extractFacts(title: string, text: string, tags: readonly string[]): Facts {
  const version =
    /\b(?:version|patch|hotfix|update|v)\s*[:#]?\s*(\d{1,5}(?:\.\d{1,5}){1,4})\b/i.exec(
      title,
    )?.[1] ??
    /[:–—]\s*(\d{1,5}(?:\.\d{1,5}){2,4})(?:\s*[™®])?\s*$/i.exec(title)?.[1] ??
    null;
  const build = /\bbuild\s*[:#]?\s*(\d{3,15})\b/i.exec(title)?.[1] ?? null;
  const changeMatch =
    /\b(damage|cooldown|health)\s*[:=]\s*(\d{1,6}(?:\.\d{1,3})?)\s*(?:→|->|to)\s*(\d{1,6}(?:\.\d{1,3})?)(?![\w%]|\.\d)/i.exec(
      text,
    );
  const change = changeMatch
    ? {
        metric: changeMatch[1].toLowerCase() as NonNullable<Facts["change"]>["metric"],
        before: changeMatch[2],
        after: changeMatch[3],
      }
    : null;
  let kind: NewsKind = "news";
  if (/\bhot[ -]?fix\b/i.test(title)) kind = "hotfix";
  else if (
    /\bpatch(?:\s+notes)?\b/i.test(title) ||
    (version && /\b(?:fix(?:es|ed)?|balance|bugfix(?:es)?|gameplay adjustments)\b/i.test(text)) ||
    tags.includes("patchnotes")
  )
    kind = "patch";
  else if (
    /\b(?:event|tournament|championship|livestream|broadcast)\b/i.test(title) ||
    /\b(?:event (?:begins|starts|ends)|tune in (?:on|at))\b/i.test(text)
  )
    kind = "event";
  return { kind, version, build, change };
}

function rewrites(facts: Facts): string[] {
  const { kind, version, build, change } = facts;
  const details = [version && `Version ${version}`, build && `build ${build}`]
    .filter(Boolean)
    .join(", ");
  if (change) {
    const { metric, before, after } = change;
    return [
      `${details ? `${details}. ` : ""}The ${kind === "patch" || kind === "hotfix" ? kind : "announcement"} reports a ${metric} change from ${before} to ${after}.`,
      `${details ? `${details}. ` : ""}Reported ${metric}: ${before} → ${after}.`,
    ];
  }
  if (details)
    return [
      `The ${kind === "news" ? "announcement" : kind} lists ${details.toLowerCase()}.`,
      `${details} is listed.`,
    ];
  return [];
}

export function checkedRewrite(candidates: readonly string[], body: string): string | null {
  return (
    candidates.find(
      (candidate) => Array.from(candidate).length <= 300 && !overlaps(candidate, body),
    ) ?? null
  );
}

export async function normalizeItem(
  item: FeedItem,
  sourceRights: Rights,
  tags: readonly string[],
  digest = sha256Hex,
  classify?: Classify,
  previous?: { body_hash: string | null; model_kind: NewsKind | null },
): Promise<Content> {
  return normalizePreparedItem(
    item,
    await prepareItemBody(item, sourceRights),
    tags,
    digest,
    classify,
    previous,
  );
}

export async function prepareItemBody(item: FeedItem, sourceRights: Rights, canonicalUrl?: string) {
  const initial = combineRights(item.rights, sourceRights, textRights(item.title));
  const raw = initial === "clear" ? item.body() : "";
  const { rights, text, reprint } = await inspectBody(raw, initial, canonicalUrl);
  return { rights, text, reprint, raw: rights === "clear" && !reprint ? raw : "" };
}

export async function normalizePreparedItem(
  item: FeedItem,
  {
    rights,
    text,
    raw,
  }: Pick<Awaited<ReturnType<typeof prepareItemBody>>, "rights" | "text" | "raw">,
  tags: readonly string[],
  digest = sha256Hex,
  classify?: Classify,
  previous?: { body_hash: string | null; model_kind: NewsKind | null },
): Promise<Content> {
  const factsKind = extractFacts(item.title, "", tags).kind;
  const facts = extractFacts(item.title, text, tags);
  if (rights !== "clear" || !raw.trim())
    return { ...facts, rights, factsKind, modelKind: null, summary: null, bodyHash: null };
  const bodyHash = await digest(raw);
  const modelKind =
    facts.kind !== "news"
      ? null
      : previous?.body_hash === bodyHash
        ? previous.model_kind
        : ((await classify?.(item.title, text)) ?? null);
  facts.kind = modelKind ?? facts.kind;
  return {
    ...facts,
    rights,
    factsKind,
    modelKind,
    summary: checkedRewrite(rewrites(facts), text),
    bodyHash,
  };
}
