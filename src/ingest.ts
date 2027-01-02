import { claimRating, collectionRequest, saveRating } from "./age-ratings/repository";
import {
  ingestGateOpen,
  ingestTicketSecret,
  stagingPriceSample,
  storeIngestEnabled,
  type WorkerEnv,
} from "./env";
import { errorResponse, json, requestIdFor } from "./http";
import { ADAPTERS, adapterFor } from "./prices/engine";
import { getStoreHealth, isBackingOff } from "./prices/health";
import { recordHomeLineUsage } from "./prices/home-line-usage";
import { acquireLease } from "./prices/lease";
import {
  canaryGateOpen,
  canaryGateOpenedAt,
  defaultEntryFetcher,
  dueListingWork,
  readEntry,
  recordAttempts,
  refreshListingEntry,
  releaseLeases,
  runCanary,
  type EntryFetcher,
  type ListingOutcome,
} from "./prices/listing";
import { sha256Hex } from "./prices/engine";
import {
  GMG_REPLY_DISPATCH_OWNER,
  PAGE_TICKET_MS,
  sweepStartStatements,
  unsettledPages,
  type FollowupJob,
  type SweepScope,
} from "./prices/followups";
import { CanaryGateClosed, readBounded } from "./prices/refresh";
import { planSteamSaleRefresh } from "./prices/steam-sale-ingest";
import { STEAM_SALE_COLLECTOR, steamSaleFacts } from "./prices/steam-sale-source";
import {
  FetchFailure,
  MissingRelayBody,
  type PlanEntry,
  type PriceDetailMessage,
  type PriceListingMessage,
  type StoreAdapter,
  type SweepKind,
} from "./prices/types";
import {
  ESHOP_PRICE_HEALTH,
  eshopCheckKeys,
  eshopPriceRelayAdapter,
  isEshopPriceRelay,
} from "./stores/eshop/adapter";

const MAX_SKEW_MS = 5 * 60_000;
/** One canary request relays every read it made: Humble's is ~5 MB of pages (2026-12-03). */
const MAX_REQUEST_BYTES = 12 * 1024 * 1024;
/** Bodies this isolate holds before their signature is checked. It also serves the public API. */
const MAX_UNVERIFIED_BYTES = 32 * 1024 * 1024;
/** The collectors give up on a request after 60 s. */
const BODY_READ_MS = 60_000;
const CANARY_TICKET_MS = 2 * 3_600_000;
const BODYLESS = [204, 205, 304];
const MAX_CANARY_RESPONSES = 16;
const MAX_FOLLOWUP_ISSUES = 4;
const FOLLOWUP_MAX_AGE_MS = 24 * 3_600_000;
const MAX_FOLLOWUPS_PER_DUE = 500;

interface PageTicket {
  v: 1;
  s: string;
  t: "listing" | "detail";
  r: string;
  w: SweepKind;
  a: number;
  f: boolean;
  e: PlanEntry;
  i: number;
  x: number;
  n: string;
}

interface CanaryTicket {
  v: 1;
  s: string;
  t: "canary";
  a: number;
  x: number;
  n: string;
}

type Ticket = PageTicket | CanaryTicket;

export interface StoreResponse {
  status: number;
  body: string;
}

const encoder = new TextEncoder();

async function hmacKey(secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"],
  );
}

const toHex = (bytes: ArrayBuffer) =>
  [...new Uint8Array(bytes)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
const fromHex = (hex: string) =>
  new Uint8Array(hex.match(/../g)!.map((pair) => parseInt(pair, 16)));

async function verifyHmac(
  secret: string,
  signature: string,
  signed: Uint8Array<ArrayBuffer>,
): Promise<boolean> {
  // crypto.subtle.verify compares in constant time.
  return crypto.subtle.verify("HMAC", await hmacKey(secret), fromHex(signature), signed);
}

/** The first collectors' signature. It does not name the host, so it is only accepted meanwhile. */
export async function signIngest(
  secret: string,
  timestamp: number,
  store: string,
  body: string,
): Promise<string> {
  return toHex(
    await crypto.subtle.sign(
      "HMAC",
      await hmacKey(secret),
      encoder.encode(`${timestamp}.${store}.${body}`),
    ),
  );
}

interface HeldBody {
  bytes: number;
  until: number;
}

const heldBodies = new Set<HeldBody>();

/**
 * Raises the buffer `body` holds to `size`, unless this isolate would then hold too much. When a
 * connection is reset, the runtime drops its request without running `finally`, so each body also
 * stops counting at `until`, just after its read must have ended.
 */
function holdUnverified(body: HeldBody, size: number): boolean {
  const now = Date.now();
  let total = size;
  for (const other of heldBodies) {
    if (other.until <= now) heldBodies.delete(other);
    else if (other !== body) total += other.bytes;
  }
  if (total > MAX_UNVERIFIED_BYTES) return false;
  body.bytes = size;
  heldBodies.add(body);
  return true;
}

/** How a request body is proven to come from the holder of the store's key. */
interface BodyProof {
  /** Checked together with the body, and read in front of it. */
  prefix: string;
  /** The headers already proved the sender, so the body takes no share of MAX_UNVERIFIED_BYTES. */
  senderKnown: boolean;
  matches: (bytes: Uint8Array<ArrayBuffer>) => Promise<boolean>;
}

/**
 * Reads a request body and returns its text once it matches its proof. The check runs on the buffer
 * the body was read into, so it needs no second copy, and nothing decodes a body that fails it.
 */
async function readSigned(
  request: Request,
  { prefix, senderKnown, matches }: BodyProof,
  limit: number,
): Promise<{ text: string } | { refused: "too_large" | "busy" | "incomplete" | "bad_signature" }> {
  if (Number(request.headers.get("Content-Length") ?? "0") > limit) {
    await request.body?.cancel();
    return { refused: "too_large" };
  }
  const start = encoder.encode(prefix);
  const end = start.byteLength + limit;
  let bytes = start;
  let total = start.byteLength;
  const held: HeldBody = { bytes: 0, until: Date.now() + BODY_READ_MS + 5_000 };
  const reader = request.body?.getReader();
  let deadline: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<"incomplete">((resolve) => {
    deadline = setTimeout(resolve, BODY_READ_MS, "incomplete");
  });
  try {
    while (reader !== undefined) {
      const chunk = await Promise.race([reader.read(), late]).catch(() => "incomplete" as const);
      if (chunk === "incomplete") {
        void reader.cancel().catch(() => {});
        return { refused: chunk };
      }
      if (chunk.done) break;
      const needed = total + chunk.value.byteLength;
      if (needed > end) {
        await reader.cancel();
        return { refused: "too_large" };
      }
      if (needed > bytes.byteLength) {
        const size = Math.min(end, Math.max(bytes.byteLength * 2, needed));
        if (!senderKnown && !holdUnverified(held, size)) {
          await reader.cancel();
          return { refused: "busy" };
        }
        const grown = new Uint8Array(size);
        grown.set(bytes.subarray(0, total));
        bytes = grown;
      }
      bytes.set(chunk.value, total);
      total = needed;
    }
    if (!(await matches(bytes.subarray(0, total)))) return { refused: "bad_signature" };
    return { text: new TextDecoder().decode(bytes.subarray(start.byteLength, total)) };
  } finally {
    clearTimeout(deadline);
    heldBodies.delete(held);
  }
}

function base64url(text: string): string {
  return btoa(String.fromCharCode(...encoder.encode(text)))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

function fromBase64url(text: string): string {
  const binary = atob(text.replace(/-/g, "+").replace(/_/g, "/"));
  return new TextDecoder().decode(Uint8Array.from(binary, (char) => char.charCodeAt(0)));
}

async function issueTicket(secret: string, ticket: Ticket): Promise<string> {
  const payload = base64url(JSON.stringify(ticket));
  return `${payload}.${toHex(await crypto.subtle.sign("HMAC", await hmacKey(secret), encoder.encode(payload)))}`;
}

async function openTicket(
  secret: string,
  store: string,
  text: unknown,
  now: number,
): Promise<Ticket | null> {
  if (typeof text !== "string" || text.length > 64 * 1024) return null;
  const [payload, signature] = text.split(".");
  if (!payload || !/^[0-9a-f]{64}$/.test(signature ?? "")) return null;
  if (
    !(await crypto.subtle.verify(
      "HMAC",
      await hmacKey(secret),
      fromHex(signature),
      encoder.encode(payload),
    ))
  )
    return null;
  const ticket = JSON.parse(fromBase64url(payload)) as Ticket;
  return ticket.v === 1 && ticket.s === store && ticket.x > now ? ticket : null;
}

function consumeTicket(db: D1Database, ticket: Ticket, now: number): Promise<boolean> {
  return acquireLease(db, `ingest-ticket:${ticket.n}`, now, ticket.x - now + MAX_SKEW_MS);
}

function ticketUsed(db: D1Database, ticket: Ticket, now: number): Promise<boolean> {
  return db
    .prepare("SELECT 1 AS used FROM job_lease WHERE name = ?1 AND leased_until > ?2")
    .bind(`ingest-ticket:${ticket.n}`, now)
    .first<number>("used")
    .then((used) => used !== null);
}

function relayFetcher(
  adapter: StoreAdapter,
  responses: Record<string, StoreResponse>,
  asked: { entry?: PlanEntry },
  direct: EntryFetcher,
): EntryFetcher {
  return async (entry) => {
    if (adapter.readsDirectly?.(entry)) return direct(entry);
    const response = Object.hasOwn(responses, entry.key) ? responses[entry.key] : undefined;
    if (response === undefined) {
      asked.entry = entry;
      throw new MissingRelayBody(entry.key);
    }
    return new Response(response.body, { status: response.status });
  };
}

function isStoreResponse(value: unknown): value is StoreResponse {
  const candidate = value as StoreResponse | null;
  return (
    typeof candidate?.body === "string" &&
    Number.isInteger(candidate.status) &&
    candidate.status >= 200 &&
    candidate.status <= 599 &&
    !BODYLESS.includes(candidate.status)
  );
}

async function pageTickets(
  secret: string,
  adapter: StoreAdapter,
  pages: {
    kind: "listing" | "detail";
    region: string;
    sweep: SweepKind;
    sweepAt: number;
    first: boolean;
    entry: PlanEntry;
  }[],
  now: number,
): Promise<IssuedPage[]> {
  return Promise.all(
    pages.map(async (page) => ({
      entry: page.entry,
      ...(adapter.readsDirectly?.(page.entry) ? { direct: true as const } : {}),
      ticket: await issueTicket(secret, {
        v: 1,
        s: adapter.store,
        t: page.kind,
        r: page.region,
        w: page.sweep,
        a: page.sweepAt,
        f: page.first,
        e: page.entry,
        i: now,
        x: now + PAGE_TICKET_MS,
        n: crypto.randomUUID(),
      }),
    })),
  );
}

type IssuedPage = { ticket: string; entry: PlanEntry; direct?: true };

async function outstandingPages(
  env: WorkerEnv,
  secret: string,
  store: string,
  issued: IssuedPage[],
  gateOpenedAt: number,
  now: number,
): Promise<IssuedPage[]> {
  const key = `ingest/outstanding/${store}.json`;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const stored = await env.DATA.get(key);
    const pending = await livePages(
      env,
      secret,
      store,
      stored === null ? [] : await stored.json<IssuedPage[]>(),
      issued,
      gateOpenedAt,
      now,
    );
    const written = await env.DATA.put(key, JSON.stringify(pending), {
      onlyIf: stored === null ? { etagDoesNotMatch: "*" } : { etagMatches: stored.etag },
    });
    if (written !== null) return pending;
  }
  throw new Error("outstanding ticket list is contended");
}

async function livePages(
  env: WorkerEnv,
  secret: string,
  store: string,
  earlier: IssuedPage[],
  issued: IssuedPage[],
  gateOpenedAt: number,
  now: number,
): Promise<IssuedPage[]> {
  const live: { page: IssuedPage; nonce: string }[] = [];
  for (const page of [...earlier, ...issued]) {
    const ticket = await openTicket(secret, store, page.ticket, now).catch(() => null);
    if (ticket !== null && ticket.t !== "canary" && ticket.i >= gateOpenedAt)
      live.push({ page, nonce: ticket.n });
  }
  return unusedPages(env.DB, live, now);
}

async function unusedPages(
  db: D1Database,
  live: readonly { page: IssuedPage; nonce: string }[],
  now: number,
): Promise<IssuedPage[]> {
  if (live.length === 0) return [];
  const used = new Set(
    (
      await db
        .prepare(
          "SELECT name FROM job_lease WHERE name IN (SELECT value FROM json_each(?1)) AND leased_until > ?2",
        )
        .bind(JSON.stringify(live.map((item) => `ingest-ticket:${item.nonce}`)), now)
        .all<{ name: string }>()
    ).results.map((row) => row.name),
  );
  return live.filter((item) => !used.has(`ingest-ticket:${item.nonce}`)).map((item) => item.page);
}

async function handleDue(
  env: WorkerEnv,
  adapter: StoreAdapter,
  secret: string,
  now: number,
  canaryOnly: boolean,
): Promise<Response> {
  if (adapter.store === "eshop") {
    if (isBackingOff(await getStoreHealth(env.DB, ESHOP_PRICE_HEALTH), now)) {
      return json({ canary: null, pages: [], backingOff: true });
    }
    const pages =
      !canaryOnly && (await canaryGateOpen(env.DB, adapter))
        ? await reissueFollowups(env, secret, eshopPriceRelayAdapter, now)
        : [];
    return json({ canary: null, pages });
  }
  if (isBackingOff(await getStoreHealth(env.DB, adapter.store), now)) {
    return json({ canary: null, pages: [], backingOff: true });
  }
  const work = await dueListingWork(env, adapter, now, { canaryOnly });
  let canary: { ticket: string } | null;
  let pages: IssuedPage[];
  try {
    canary = await outstandingCanary(env, secret, adapter.store, work.canary, now);
    // Sweep work waits in ingest_followup while the gate is closed. A page read then could be
    // relayed after the gate opens.
    if (canaryOnly || work.gateOpenedAt === null) return json({ canary, pages: [] });
    if (adapter.store === "gmg") await recoverExpiredGmgReplies(env, secret, now);
    const starts = work.pages.map((page) => ({
      region: page.region,
      sweep: page.sweep,
      sweepAt: now,
      entry: page.entry,
    }));
    const issued = await pageTickets(
      secret,
      adapter,
      starts.map((job) => ({ kind: "listing", ...job, first: true })),
      now,
    );
    if (starts.length > 0)
      await env.DB.batch(sweepStartStatements(env.DB, adapter.store, starts, now));
    pages = await outstandingPages(env, secret, adapter.store, issued, work.gateOpenedAt, now);
  } catch (error) {
    await releaseLeases(env.DB, work.leases);
    throw error;
  }
  let reissued: IssuedPage[] = [];
  try {
    reissued = await reissueFollowups(env, secret, adapter, now);
  } catch (error) {
    console.error({
      event: "ingest_followup_reissue_failed",
      store: adapter.store,
      error: String(error).slice(0, 200),
    });
  }
  return json({ canary, pages: [...pages, ...reissued] });
}

async function reissueFollowups(
  env: WorkerEnv,
  secret: string,
  adapter: StoreAdapter,
  now: number,
): Promise<IssuedPage[]> {
  const maxAge = Math.min(adapter.followupReissueMs ?? FOLLOWUP_MAX_AGE_MS, FOLLOWUP_MAX_AGE_MS);
  const drop =
    adapter.store === "eshop"
      ? "UPDATE ingest_followup SET settled_at = ?2"
      : "DELETE FROM ingest_followup";
  const [dropped] = await env.DB.batch([
    env.DB.prepare(
      `${drop} WHERE store = ?1 AND settled_at IS NULL AND expires_at <= ?2 AND (issues >= ?3 OR sweep_at <= ?4 OR EXISTS (
         SELECT 1 FROM ingest_followup AS newer WHERE newer.store = ?1 AND newer.region = ingest_followup.region
           AND newer.sweep = ingest_followup.sweep AND newer.sweep_at > ingest_followup.sweep_at))`,
    ).bind(adapter.store, now, MAX_FOLLOWUP_ISSUES, now - maxAge),
    env.DB.prepare("DELETE FROM ingest_followup WHERE store = ?1 AND settled_at <= ?2").bind(
      adapter.store,
      now - FOLLOWUP_MAX_AGE_MS,
    ),
  ]);
  if (dropped.meta.changes > 0) {
    console.warn({
      event: "ingest_followup_dropped",
      store: adapter.store,
      count: dropped.meta.changes,
    });
  }
  const rows = (
    await env.DB.prepare(
      "SELECT name, job, issues FROM ingest_followup WHERE store = ?1 AND settled_at IS NULL AND expires_at <= ?2 ORDER BY expires_at LIMIT ?3",
    )
      .bind(adapter.store, now, MAX_FOLLOWUPS_PER_DUE)
      .all<{ name: string; job: string; issues: number }>()
  ).results;
  if (rows.length === 0) return [];
  const claims = await env.DB.batch(
    rows.map((row) =>
      env.DB.prepare(
        "UPDATE ingest_followup SET expires_at = ?1, issues = issues + 1 WHERE name = ?2 AND settled_at IS NULL AND expires_at <= ?3",
      ).bind(now + PAGE_TICKET_MS, row.name, now),
    ),
  );
  const claimed = rows.filter((_, index) => claims[index].meta.changes === 1);
  const jobs = claimed.map((row) => {
    const job = JSON.parse(row.job) as FollowupJob;
    if (row.issues === 0 && job.candidates !== undefined) {
      console.log({
        event: "price_home_batch_planned",
        store: adapter.store,
        region: job.region,
        sweepAt: job.sweepAt,
        candidates: job.candidates,
      });
    }
    return job;
  });
  const reissued = claimed.filter(({ issues }) => issues > 0).length;
  if (reissued > 0)
    console.log({ event: "ingest_followup_reissued", store: adapter.store, count: reissued });
  return pageTickets(
    secret,
    adapter,
    jobs.map(({ first, ...job }) => ({ kind: "listing", ...job, first: first === true })),
    now,
  );
}

async function outstandingCanary(
  env: WorkerEnv,
  secret: string,
  store: string,
  due: boolean,
  now: number,
): Promise<{ ticket: string } | null> {
  const key = `ingest/outstanding-canary/${store}.json`;
  if (due) {
    const ticket = await issueTicket(secret, {
      v: 1,
      s: store,
      t: "canary",
      a: now,
      x: now + CANARY_TICKET_MS,
      n: crypto.randomUUID(),
    });
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const current = await env.DATA.get(key);
      if (current !== null) {
        const kept = await current.json<{ ticket: string }>();
        const open = await openTicket(secret, store, kept.ticket, now).catch(() => null);
        if (open !== null && open.a > now) break;
      }
      const put = await env.DATA.put(key, JSON.stringify({ ticket }), {
        onlyIf: current === null ? { etagDoesNotMatch: "*" } : { etagMatches: current.etag },
      });
      if (put !== null) break;
    }
    return { ticket };
  }
  const stored = await env.DATA.get(key);
  if (stored === null) return null;
  const { ticket } = await stored.json<{ ticket: string }>();
  const open = await openTicket(secret, store, ticket, now).catch(() => null);
  return open !== null && !(await ticketUsed(env.DB, open, now)) ? { ticket } : null;
}

type IngestError = (status: number, code: string, message: string) => Response;

async function handleCanary(
  env: WorkerEnv,
  adapter: StoreAdapter,
  ticket: CanaryTicket,
  responses: Record<string, StoreResponse>,
  now: number,
  direct: EntryFetcher,
  fail: IngestError,
): Promise<Response> {
  if (adapter.canary === undefined) return fail(404, "not_found", "This store has no canary");
  if (await ticketUsed(env.DB, ticket, now))
    return fail(409, "ticket_used", "This canary run is already complete");
  if (isBackingOff(await getStoreHealth(env.DB, adapter.store), now)) {
    return fail(409, "store_backoff", "This store is backing off");
  }
  const snapshot = snapshotDirect(env, ticket, direct);
  const asked: { entry?: PlanEntry } = {};
  try {
    const dry = relayFetcher(adapter, responses, asked, snapshot);
    await adapter.canary(async (entry) => {
      const body = await readEntry(adapter, dry, entry);
      if (body === null) throw new FetchFailure("canary_empty", false);
      return body;
    }, now);
  } catch (error) {
    if (error instanceof MissingRelayBody && asked.entry) return json({ need: asked.entry });
  }
  if (!(await consumeTicket(env.DB, ticket, now)))
    return fail(409, "ticket_used", "This canary run is already complete");
  const message = { kind: "price.canary" as const, store: adapter.store, scheduledAt: ticket.a };
  return json(
    await runCanary(
      env,
      adapter,
      message,
      relayFetcher(adapter, responses, {}, snapshot),
      () => now,
    ),
  );
}

function snapshotDirect(env: WorkerEnv, ticket: CanaryTicket, direct: EntryFetcher): EntryFetcher {
  return async (entry) => {
    const key = `ingest/canary/${ticket.s}/${ticket.n}/${await sha256Hex(entry.key)}.json`;
    const replay = ({ status, body }: StoreResponse) =>
      new Response(BODYLESS.includes(status) ? null : body, { status });
    const stored = await env.DATA.get(key);
    if (stored !== null) return replay(await stored.json<StoreResponse>());
    const response = await direct(entry);
    const fetched = {
      status: response.status,
      body: await readBounded(response, MAX_REQUEST_BYTES),
    };
    const written = await env.DATA.put(key, JSON.stringify(fetched), {
      onlyIf: { etagDoesNotMatch: "*" },
      customMetadata: { expires: String(ticket.x) },
    });
    if (written === null) {
      const winner = await env.DATA.get(key);
      if (winner !== null) return replay(await winner.json<StoreResponse>());
    }
    return replay(fetched);
  };
}

interface PageReply {
  result: ListingOutcome["result"];
  changes: number;
  rejected: number;
  next: IssuedPage[];
}

function isListingTicket(ticket: string): boolean {
  const payload = ticket.split(".")[0];
  if (!payload) return false;
  try {
    const parsed: unknown = JSON.parse(fromBase64url(payload));
    return typeof parsed === "object" && parsed !== null && "t" in parsed && parsed.t === "listing";
  } catch {
    return false;
  }
}

async function unsettledForReply(
  db: D1Database,
  store: string,
  sweep: SweepScope,
  pages: readonly PlanEntry[],
): Promise<PlanEntry[]> {
  return unsettledPages(db, store, sweep, pages).catch((error: unknown) => {
    console.error({
      event: "ingest_settled_lookup_failed",
      store,
      error: String(error).slice(0, 200),
    });
    return [...pages];
  });
}

async function filterCachedReply(
  db: D1Database,
  store: string,
  secret: string,
  sweep: SweepScope,
  cached: PageReply,
  now: number,
  relayDetails: boolean,
): Promise<PageReply> {
  const listing = new Set(cached.next.filter((page) => isListingTicket(page.ticket)));
  if (listing.size === 0 && (!relayDetails || cached.next.length === 0)) return cached;
  const keep = new Set(
    (
      await unsettledForReply(
        db,
        store,
        sweep,
        [...listing].map((page) => page.entry),
      )
    ).map((entry) => entry.key),
  );
  const next = cached.next.filter((page) => !listing.has(page) || keep.has(page.entry.key));
  if (!relayDetails) return { ...cached, next };

  const details = await recordReplyAttempts(
    db,
    store,
    secret,
    next.filter((page) => !listing.has(page)),
    now,
  );
  const unused = new Set(await unusedPages(db, details, now));
  return { ...cached, next: next.filter((page) => listing.has(page) || unused.has(page)) };
}

async function recordReplyAttempts(
  db: D1Database,
  store: string,
  secret: string,
  pages: IssuedPage[],
  at: number,
) {
  const details = [];
  for (const page of pages) {
    const ticket = await openTicket(secret, store, page.ticket, at).catch(() => null);
    if (ticket?.t === "detail") details.push({ page, nonce: ticket.n, ticket });
  }
  if (details.length) {
    // All details in a reply were issued at the original parent read time.
    await recordAttempts(
      db,
      store,
      details[0].ticket.r,
      details.map(({ ticket }) => ticket.e),
      details[0].ticket.i,
      { requireCurrentSignal: true },
    );
  }
  return details;
}

/** Only failed reply recovery can release a legacy claim by its recorded timestamp. */
function unclaimDispatch(
  db: D1Database,
  dispatch: string,
  claimOwner: string,
  failed?: { name: string; owner: string },
): D1PreparedStatement {
  return db
    .prepare(
      `UPDATE listing_dispatch SET sent_at = NULL, claim_owner = NULL WHERE name = ?1
       AND (claim_owner = ?2 OR (claim_owner IS NULL AND sent_at = ?5))
       AND (?3 IS NULL OR ?3 = (SELECT owner FROM job_lease WHERE name = ?4))`,
    )
    .bind(
      dispatch,
      claimOwner,
      failed?.owner ?? null,
      failed?.name ?? null,
      failed ? Number(claimOwner.split(":")[0]) : null,
    );
}

async function recoverExpiredGmgReplies(
  env: WorkerEnv,
  secret: string,
  now: number,
): Promise<void> {
  const { results } = await env.DB.prepare(
    `SELECT name, owner FROM job_lease
     WHERE name GLOB 'ingest-ticket:*' AND leased_until <= ?1 AND owner GLOB ?2
     ORDER BY leased_until LIMIT ?3`,
  )
    .bind(now + MAX_SKEW_MS, GMG_REPLY_DISPATCH_OWNER, MAX_FOLLOWUPS_PER_DUE)
    .all<{ name: string; owner: string }>();
  for (const failed of results) {
    const nonce = failed.name.slice("ingest-ticket:".length);
    const claimedAt = Number(failed.owner.split(":")[0]);
    const dispatch = failed.owner.slice(failed.owner.indexOf("|") + 1);
    try {
      const stored = await env.DATA.get(`ingest/replies/gmg/${nonce}.json`);
      const clear = env.DB.prepare(
        "UPDATE job_lease SET owner = NULL WHERE name = ?1 AND owner = ?2",
      ).bind(failed.name, failed.owner);
      if (stored === null) {
        await env.DB.batch([
          unclaimDispatch(env.DB, dispatch, failed.owner.split("|")[0], failed),
          clear,
        ]);
      } else {
        const reply = await stored.json<PageReply>();
        await recordReplyAttempts(env.DB, "gmg", secret, reply.next, claimedAt);
        await clear.run();
      }
    } catch (error) {
      console.error({
        event: "ingest_gmg_reply_recovery_failed",
        error: String(error).slice(0, 200),
      });
    }
  }
}

async function handlePage(
  env: WorkerEnv,
  adapter: StoreAdapter,
  secret: string,
  ticket: PageTicket,
  response: (StoreResponse & { observedAt?: number }) | null,
  now: number,
  direct: EntryFetcher,
  fail: IngestError,
): Promise<Response> {
  const gateClosed = () =>
    fail(409, "canary_gate_closed", "This store's canary has not passed 6 runs in a row yet");
  const gateOpenedAt = await canaryGateOpenedAt(env.DB, adapter);
  if (gateOpenedAt === null) return gateClosed();
  if (ticket.i < gateOpenedAt)
    return fail(409, "stale_ticket", "This read was issued before the store's gate last opened");
  const sweep: SweepScope = { region: ticket.r, sweep: ticket.w, sweepAt: ticket.a };
  const lease = `ingest-ticket:${ticket.n}`;
  const replyKey = `ingest/replies/${adapter.store}/${ticket.n}.json`;
  const dispatch =
    ticket.t === "listing"
      ? `listing:${adapter.store}:${ticket.r}:${ticket.w}:${ticket.e.key}:${ticket.a}`
      : null;
  const gmg = adapter.store === "gmg";
  const relayDetails =
    adapter.mode === "listing" &&
    adapter.listingIsSignalOnly === true &&
    Number.isFinite(adapter.detailsPerPage);
  const respond = async (reply: PageReply) =>
    json(await filterCachedReply(env.DB, adapter.store, secret, sweep, reply, now, relayDetails));
  const alreadyRelayed = () => fail(409, "ticket_used", "This read was already relayed");
  if (!(await consumeTicket(env.DB, ticket, now))) {
    const stored = await env.DATA.get(replyKey);
    if (stored !== null) return respond(await stored.json<PageReply>());
    const failedOwner = gmg
      ? await env.DB.prepare("SELECT owner FROM job_lease WHERE name = ?")
          .bind(lease)
          .first<string>("owner")
      : null;
    if (failedOwner === null) return alreadyRelayed();

    // The failed writer left its claim because R2 could not confirm the outcome.
    // Observe the reply again after reading the marker, then release only that claim.
    const rechecked = await env.DATA.get(replyKey);
    if (rechecked !== null) return respond(await rechecked.json<PageReply>());

    await env.DB.batch([
      ...(dispatch !== null
        ? [
            unclaimDispatch(env.DB, dispatch, failedOwner.split("|")[0], {
              name: lease,
              owner: failedOwner,
            }),
          ]
        : []),
      env.DB.prepare("DELETE FROM job_lease WHERE name = ?1 AND owner = ?2").bind(
        lease,
        failedOwner,
      ),
    ]);
    if (!(await consumeTicket(env.DB, ticket, now))) {
      const winner = await env.DATA.get(replyKey);
      return winner === null ? alreadyRelayed() : respond(await winner.json<PageReply>());
    }
  }
  const message: PriceListingMessage | PriceDetailMessage =
    ticket.t === "detail"
      ? {
          kind: "price.detail",
          store: adapter.store,
          region: ticket.r,
          entry: ticket.e,
          sweepAt: ticket.a,
          requestedAt: ticket.i,
        }
      : {
          kind: "price.listing",
          store: adapter.store,
          region: ticket.r,
          entry: ticket.e,
          sweep: ticket.w,
          sweepAt: ticket.a,
          first: ticket.f,
        };
  const dispatchOwner = `${now}:${crypto.randomUUID()}`;
  let outcome;
  try {
    const relayed: Record<string, StoreResponse> =
      response === null ? {} : { [ticket.e.key]: response };
    const exact = adapter.store === "eshop";
    const source = exact ? eshopPriceRelayAdapter : adapter;
    outcome = await refreshListingEntry(
      env,
      source,
      message,
      relayFetcher(source, relayed, {}, direct),
      () => now,
      {
        gateOpenedBy: ticket.i,
        dispatchOwner,
        deferDetailAttempts: relayDetails,
        ...(exact && {
          healthScope: ESHOP_PRICE_HEALTH,
          observedAt: response?.observedAt,
          crossCheckKeys: eshopCheckKeys(ticket.r),
        }),
      },
    );
  } catch (error) {
    if (dispatch !== null && !(error instanceof FetchFailure)) {
      await unclaimDispatch(env.DB, dispatch, dispatchOwner).run();
    }
    await env.DB.prepare("DELETE FROM job_lease WHERE name = ?").bind(lease).run();
    if (error instanceof CanaryGateClosed) return gateClosed();
    if (!(error instanceof FetchFailure)) throw error;
    return json({ result: "failed", signal: error.signal, next: [] });
  }
  const pages = await unsettledForReply(env.DB, adapter.store, sweep, outcome.next);
  const next = await pageTickets(
    secret,
    adapter,
    [
      ...pages.map((entry) => ({
        kind: "listing" as const,
        ...sweep,
        first: false,
        entry,
      })),
      ...outcome.details.map((entry) => ({
        kind: "detail" as const,
        ...sweep,
        first: false,
        entry,
      })),
    ],
    now,
  );
  const reply: PageReply = {
    result: outcome.result,
    changes: outcome.changes,
    rejected: outcome.rejected,
    next,
  };
  try {
    await env.DATA.put(replyKey, JSON.stringify(reply), {
      customMetadata: { expires: String(ticket.x + PAGE_TICKET_MS) },
    });
  } catch (error) {
    // A lost write acknowledgement can leave a published reply. Release the
    // dispatch only when R2 confirms there is no reply for this ticket.
    if (gmg) {
      const stored = await env.DATA.get(replyKey).catch(() => undefined);
      if (stored === undefined) {
        await env.DB.prepare("UPDATE job_lease SET owner = ?2 WHERE name = ?1")
          .bind(
            lease,
            dispatch !== null && outcome.details.length
              ? `${dispatchOwner}|${dispatch}`
              : dispatchOwner,
          )
          .run();
        throw error;
      }
      if (stored !== null) return respond(await stored.json<PageReply>());
    }
    if (dispatch !== null) await unclaimDispatch(env.DB, dispatch, dispatchOwner).run();
    await env.DB.prepare("DELETE FROM job_lease WHERE name = ?").bind(lease).run();
    throw error;
  }
  return relayDetails ? respond(reply) : json(reply);
}

export function enabledIngestStores(env: WorkerEnv): string[] {
  return Object.keys(ADAPTERS)
    .filter(
      (store) =>
        (ADAPTERS[store].fetchStep === "home_proxy" || store === "eshop") &&
        storeIngestEnabled(env, store),
    )
    .sort();
}

export async function handleIngest(
  request: Request,
  env: WorkerEnv,
  store: string,
  clock: number | (() => number),
  direct: EntryFetcher = defaultEntryFetcher,
  requestId: string = requestIdFor(request),
): Promise<Response> {
  const fail: IngestError = (status, code, message) =>
    errorResponse(status, code, message, {}, requestId);
  const time = typeof clock === "number" ? () => clock : clock;
  const ratings = store === "age-ratings";
  const saleCalendar = store === STEAM_SALE_COLLECTOR;
  const snapshotCollector = ratings || saleCalendar;
  const adapter = adapterFor(store);
  if (
    !snapshotCollector &&
    (adapter === null || (adapter.fetchStep !== "home_proxy" && store !== "eshop"))
  ) {
    return fail(404, "not_found", "No collector ingest for this store");
  }
  if (!snapshotCollector && !ingestGateOpen(env, store)) {
    return fail(403, "ingest_disabled", "Ingest is not enabled for this store");
  }
  if (saleCalendar && env.SALE_CALENDAR !== "on") {
    return fail(403, "ingest_disabled", "Sale calendar ingest is disabled");
  }
  if (!snapshotCollector && !storeIngestEnabled(env, store)) {
    return fail(503, "ingest_disabled", "Ingest is not configured");
  }
  const key = env[`INGEST_KEY_${store.toUpperCase().replaceAll("-", "_")}`];
  const ticketSecret = ingestTicketSecret(env, store);
  if (!key && snapshotCollector)
    return fail(403, "ingest_disabled", "Ingest is not enabled for this collector");
  if (!key || (!snapshotCollector && !ticketSecret)) {
    return fail(503, "ingest_disabled", "Ingest is not configured");
  }
  const timestamp = Number(request.headers.get("X-GDA-Timestamp"));
  const signature = request.headers.get("X-GDA-Signature") ?? "";
  if (
    !Number.isSafeInteger(timestamp) ||
    Math.abs(time() - timestamp) > MAX_SKEW_MS ||
    !/^[0-9a-f]{64}$/.test(signature)
  ) {
    return fail(401, "bad_signature", "Missing, stale or malformed signature");
  }
  if (env.AUTH_LIMITER) {
    const ip = request.headers.get("CF-Connecting-IP") ?? "unknown";
    if (!(await env.AUTH_LIMITER.limit({ key: `ingest:${ip}` })).success) {
      return fail(429, "rate_limited", "Too many ingest requests");
    }
  }
  const digest = request.headers.get("X-GDA-Content-SHA256");
  if (digest !== null) {
    // See scripts/ingest-signature.mjs. The headers prove the sender before any body is read.
    const { host } = new URL(request.url);
    const text = ["gda-ingest-v2", host, timestamp, store, digest].join("\n");
    if (!(await verifyHmac(key, signature, encoder.encode(text))))
      return fail(401, "bad_signature", "Missing, stale or malformed signature");
  }
  const signed = await readSigned(
    request,
    digest === null
      ? {
          prefix: `${timestamp}.${store}.`,
          senderKnown: false,
          matches: (bytes) => verifyHmac(key, signature, bytes),
        }
      : {
          prefix: "",
          senderKnown: true,
          matches: async (bytes) => toHex(await crypto.subtle.digest("SHA-256", bytes)) === digest,
        },
    snapshotCollector ? 2_048 : MAX_REQUEST_BYTES,
  );
  if ("refused" in signed) {
    if (signed.refused === "too_large") return fail(413, "too_large", "Body too large");
    if (signed.refused === "busy") return fail(429, "rate_limited", "Too many ingest requests");
    if (signed.refused === "incomplete")
      return fail(408, "body_incomplete", "The body did not arrive in time");
    return fail(401, "bad_signature", "Missing, stale or malformed signature");
  }
  const { text } = signed;
  // Once a run of every collector is free of this event, the old signature can go.
  if (digest === null && (snapshotCollector || text === '{"type":"due"}'))
    console.log({ event: "ingest_legacy_signature", store });
  const now = time();
  if (Math.abs(now - timestamp) > MAX_SKEW_MS)
    return fail(401, "bad_signature", "Missing, stale or malformed signature");
  if (saleCalendar) {
    let input: unknown;
    try {
      input = JSON.parse(text);
    } catch {
      return fail(400, "bad_body", "Body is not JSON");
    }
    const observed = steamSaleFacts(input);
    if (!observed) return fail(400, "bad_body", "Invalid Steamworks seasonal sale dates");
    const { changes, review } = await planSteamSaleRefresh(env.DB, observed, now, timestamp);
    if (!changes.length) return json({ changed: 0, review });
    if (!(await acquireLease(env.DB, `ingest-sig:${signature}`, now, 2 * MAX_SKEW_MS))) {
      return fail(409, "replayed", "This signed request was already received");
    }
    const results = await env.DB.batch(
      changes.flatMap(({ statement, recordObservation }) => [statement, recordObservation]),
    );
    const skipped = changes.filter((_, index) => results[2 * index].meta.changes === 0);
    return json({
      changed: changes.length - skipped.length,
      review: [...review, ...skipped.map(({ id }) => id)],
    });
  }
  const sample = ratings ? undefined : stagingPriceSample(env);
  if (!(await acquireLease(env.DB, `ingest-sig:${signature}`, now, 2 * MAX_SKEW_MS))) {
    return fail(409, "replayed", "This signed request was already received");
  }

  let body: Record<string, unknown>;
  try {
    body = JSON.parse(text) as Record<string, unknown>;
  } catch {
    return fail(400, "bad_body", "Body is not JSON");
  }
  if (ratings) {
    const parsed = collectionRequest.safeParse(body);
    if (!parsed.success) return fail(400, "bad_body", "Invalid rating collector request");
    const input = parsed.data;
    if (input.type === "due") return json({ job: await claimRating(env.DB, input.board, now) });
    const result = await saveRating(env.DB, input.lease, input.facts, now);
    if (result === "invalid") return fail(400, "bad_body", "Invalid board rating facts");
    if (result === "expired")
      return fail(409, "bad_ticket", "Unknown, expired or completed rating job");
    return json({ recorded: true });
  }
  if (!adapter || !ticketSecret) return fail(503, "ingest_disabled", "Ingest is not configured");
  if (body?.type === "due") return handleDue(env, adapter, ticketSecret, now, sample !== undefined);
  if (sample && body?.type === "page")
    return fail(403, "ingest_disabled", "Collector sweeps are paused on shared staging");
  if (body?.type === "usage") {
    if (!(await recordHomeLineUsage(env.DATA, store, body, now))) {
      return fail(400, "bad_body", "Invalid home-line usage report");
    }
    return json({ recorded: true });
  }
  const ticket = await openTicket(ticketSecret, store, body?.ticket, now).catch(() => null);
  if (ticket === null) return fail(400, "bad_ticket", "Unknown, expired or foreign ticket");
  if (
    store === "eshop" &&
    (ticket.t !== "listing" || ticket.w !== "full" || !isEshopPriceRelay(ticket.e, ticket.r))
  ) {
    return fail(400, "bad_ticket", "Expected a regional eShop price ticket");
  }
  if (body.type === "canary" && ticket.t === "canary") {
    const responses = body.responses as Record<string, unknown> | undefined;
    if (
      typeof responses !== "object" ||
      responses === null ||
      Object.keys(responses).length > MAX_CANARY_RESPONSES ||
      !Object.values(responses).every(isStoreResponse)
    ) {
      return fail(400, "bad_body", "Bad canary responses");
    }
    return handleCanary(
      env,
      adapter,
      ticket,
      responses as Record<string, StoreResponse>,
      now,
      direct,
      fail,
    );
  }
  if (body.type === "page" && ticket.t !== "canary") {
    if (adapter.readsDirectly?.(ticket.e))
      return handlePage(env, adapter, ticketSecret, ticket, null, now, direct, fail);
    if (isStoreResponse(body)) {
      const observedAt = body.observedAt;
      if (store === "eshop") {
        if (
          typeof observedAt !== "number" ||
          !Number.isSafeInteger(observedAt) ||
          observedAt < ticket.i ||
          observedAt > now
        ) {
          return fail(
            400,
            "bad_body",
            "Expected an eShop read time between ticket issue and relay arrival",
          );
        }
        return handlePage(
          env,
          adapter,
          ticketSecret,
          ticket,
          { status: body.status, body: body.body, observedAt },
          now,
          direct,
          fail,
        );
      }
      return handlePage(env, adapter, ticketSecret, ticket, body, now, direct, fail);
    }
  }
  return fail(400, "bad_body", "Unrecognised ingest body");
}
