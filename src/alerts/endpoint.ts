import { timingSafeEqualText } from "../keys";

const DNS_LABEL = "[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?";
const HOSTNAME = new RegExp(`^(?:${DNS_LABEL}\\.)+[a-z][a-z0-9-]{1,62}$`);
const PRIVATE_SUFFIX = /(?:^|\.)(?:localhost|local|internal|test|invalid|example|onion|arpa)$/;
const SERVICE_HOST = /^(?:game-data-api-(?:production|staging)|ts-game-data-api-.*-api)\.[^.]+\.workers\.dev$/;
const encoder = new TextEncoder();
const NETWORK_TIMEOUT_MS = 5_000;

function hex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function newAlertSecret(): string {
  return hex(crypto.getRandomValues(new Uint8Array(32)));
}

/** Public DNS names over HTTPS on port 443, with no credentials or URL-carried secrets. */
export function alertEndpoint(value: unknown): URL | null {
  if (typeof value !== "string" || value.length > 1_024 || /[\s?#\\]/.test(value)) return null;
  const url = URL.parse(value);
  if (!url || url.protocol !== "https:" || url.port || url.username || url.password) return null;
  const host = url.hostname;
  if (!HOSTNAME.test(host) || PRIVATE_SUFFIX.test(host) || SERVICE_HOST.test(host)) return null;
  return url;
}

function publicV4(address: string): boolean {
  const octets = address.split(".").map(Number);
  if (octets.length !== 4 || octets.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return false;
  const [a, b, c] = octets;
  if (a === 0 || a === 10 || a === 127 || a >= 224) return false;
  if (a === 100 && b >= 64 && b < 128) return false;
  if (a === 169 && b === 254 || a === 172 && b >= 16 && b < 32) return false;
  if (a === 192 && (b === 168 || b === 0 && (c === 0 || c === 2) || b === 88 && c === 99)) return false;
  if (a === 198 && (b === 18 || b === 19 || b === 51 && c === 100)) return false;
  return !(a === 203 && b === 0 && c === 113);
}

function publicV6(address: string): boolean {
  // Only global unicast. Exclude transition, documentation and protocol-assignment ranges.
  return /^[23][\da-f]{3}:[\da-f:]+$/i.test(address)
    && !/^(?:2001:(?:[\da-f]{0,2}|1[\da-f]{2}|db8):|2002:|3fff:)/i.test(address);
}

interface DnsAnswer { type: number; data: string }

async function lookup(host: string, type: "A" | "AAAA", fetcher: typeof fetch): Promise<DnsAnswer[]> {
  const url = new URL("https://cloudflare-dns.com/dns-query");
  url.search = new URLSearchParams({ name: host, type }).toString();
  const response = await fetcher(url, {
    headers: { Accept: "application/dns-json" },
    redirect: "manual",
    signal: AbortSignal.timeout(NETWORK_TIMEOUT_MS),
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error("dns_unavailable");
  }
  const answer = await response.json<{ Status: number; Answer?: DnsAnswer[] }>();
  if (answer.Status !== 0) throw new Error("dns_unavailable");
  return answer.Answer ?? [];
}

/** Paired with global_fetch_strictly_public. Check both address families on each attempt. */
export async function resolvesPublicly(host: string, fetcher: typeof fetch): Promise<boolean> {
  const records = (await Promise.all([lookup(host, "A", fetcher), lookup(host, "AAAA", fetcher)])).flat();
  const addresses = records.filter((record) => record.type === 1 || record.type === 28);
  return addresses.length > 0 && addresses.every(({ type, data }) => type === 1 ? publicV4(data) : publicV6(data));
}

export async function verifyWebhookEndpoint(
  endpoint: URL, product: "gda-price-alerts" | "gda-news-webhooks", id: string, challenge: string,
  fetcher: typeof fetch = (input, init) => fetch(input, init),
): Promise<boolean> {
  try {
    if (!await resolvesPublicly(endpoint.hostname, fetcher)) return false;
    const url = new URL(`/.well-known/${product}/${id}`, endpoint.origin);
    const response = await fetcher(url, { redirect: "manual", signal: AbortSignal.timeout(NETWORK_TIMEOUT_MS) });
    const echoed = response.headers.get("X-GDA-Webhook-Challenge");
    await response.body?.cancel();
    return response.ok && echoed !== null && timingSafeEqualText(echoed, challenge);
  } catch {
    return false;
  }
}

export async function alertSignature(secret: string, timestamp: number, body: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = await crypto.subtle.sign("HMAC", key, encoder.encode(`${timestamp}.${body}`));
  return hex(new Uint8Array(mac));
}

interface PostOutcome { status: number | null; error: string | null }

/** Prepare content after DNS verification so revocations and content removals can stop a queued send. */
export function postWebhook(
  endpoint: string, secret: string, id: string, payload: string, now: () => number, fetcher: typeof fetch,
): Promise<PostOutcome>;
export function postWebhook(
  endpoint: string, secret: string, id: string, payload: () => Promise<string | null>, now: () => number, fetcher: typeof fetch,
): Promise<PostOutcome | null>;
export async function postWebhook(
  endpoint: string, secret: string, id: string, payload: string | (() => Promise<string | null>), now: () => number,
  fetcher: typeof fetch,
): Promise<PostOutcome | null> {
  const url = alertEndpoint(endpoint);
  try {
    if (!url || !await resolvesPublicly(url.hostname, fetcher)) return { status: null, error: "destination_not_public" };
  } catch {
    return { status: null, error: "request_failed" };
  }
  const body = typeof payload === "string" ? payload : await payload();
  if (body === null) return null;
  try {
    const timestamp = Math.floor(now() / 1_000);
    const response = await fetcher(url, {
      method: "POST",
      redirect: "manual",
      headers: {
        "Content-Type": "application/json",
        "X-GDA-Event-Id": id,
        "X-GDA-Timestamp": String(timestamp),
        "X-GDA-Signature": `v1=${await alertSignature(secret, timestamp, body)}`,
      },
      body,
      signal: AbortSignal.timeout(NETWORK_TIMEOUT_MS),
    });
    await response.body?.cancel();
    return { status: response.status, error: response.ok ? null : "http_error" };
  } catch {
    return { status: null, error: "request_failed" };
  }
}
