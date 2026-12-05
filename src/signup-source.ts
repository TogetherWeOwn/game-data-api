export const WINTER_SALE_SIGNUP_SOURCE = "steam-winter-sale-2026";
export const WINTER_SALE_OPENING = { from: "2026-12-17T18:00:00Z", to: "2026-12-18T00:00:00.000Z" } as const;
export const OPENING_START = Date.parse(WINTER_SALE_OPENING.from);
export const OPENING_END = Date.parse(WINTER_SALE_OPENING.to);

/**
 * Developer listing channels (docs/go-to-market.md, docs/mcp-registry-listings.md). Each listing links with `?source=<channel>`.
 * Add a channel here before its listing goes live; D1 only checks the slug's shape.
 */
export const LISTING_SIGNUP_SOURCES = [
  "public-apis",
  "public-api-lists",
  "publicapis-dev",
  "apis-guru",
  "postman",
  "rapidapi",
  "apilayer",
  "freepublicapis",
  "product-hunt",
  "hacker-news",
  "reddit",
  "dev-to",
  "hashnode",
  // MCP registries and directories (docs/mcp-registry-listings.md).
  "mcp-registry",
  "glama",
  "awesome-remote-mcp",
  "claude-connectors",
  "mcp-so",
  "mcpservers-org",
  "docker-mcp",
] as const;
export type ListingSource = (typeof LISTING_SIGNUP_SOURCES)[number];
export type SignupSource = typeof WINTER_SALE_SIGNUP_SOURCE | ListingSource;

const ALLOWED: ReadonlySet<string> = new Set<string>([WINTER_SALE_SIGNUP_SOURCE, ...LISTING_SIGNUP_SOURCES]);

/** Source is an attribution hint supplied by the form, never an identity or authorization check. */
export function signupSource(params: URLSearchParams): SignupSource | null {
  const values = params.getAll("source");
  return values.length === 1 && ALLOWED.has(values[0]) ? (values[0] as SignupSource) : null;
}

export function listingSource(source: SignupSource | null): ListingSource | null {
  return source !== null && source !== WINTER_SALE_SIGNUP_SOURCE ? source : null;
}
