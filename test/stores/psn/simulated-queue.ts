import { env } from "cloudflare:workers";
import type { WorkerEnv } from "../../../src/env";
import { HOUR_MS, utcDay } from "../../../src/prices/engine";
import { wakeListingDispatch } from "../../../src/prices/listing-dispatch";
import {
  MissingRelayBody,
  type PlanEntry,
  type PriceListingMessage,
} from "../../../src/prices/types";
import { handleQueue } from "../../../src/queue";
import { PSN_ADAPTER_REGIONS, psnAdapter } from "../../../src/stores/psn/adapter";
import { clearPendingPsnRefunds } from "../../../src/stores/psn/detail-budget";
import { parseKey } from "../../../src/stores/psn/plan";

const CONSUMER_BATCH = 40;
const MAX_RETRIES = 3;
const SHOWN: Record<string, string> = {
  us: "$59.99",
  gb: "£59.99",
  de: "€59,99",
  jp: "¥9,900",
  kr: "79,000원",
};
const MINOR: Record<string, number> = { us: 5999, gb: 5999, de: 5999, jp: 9900, kr: 79000 };

const productId = (index: number) => `UP0000-PPSA00001_00-SIM${String(index).padStart(13, "0")}`;

export interface Faults {
  /** Chance that a message is delivered a second time, up to ten minutes later. */
  duplicate?: number;
  /** Chance that a send reaches the queue but the sender sees an error. */
  sendError?: number;
  /** Chance that the Worker fails after it asked the store and before it saved the answer. */
  lostRead?: number;
}

interface Queued {
  at: number;
  id: number;
  body: unknown;
  attempts: number;
}

interface Read {
  key: string;
  region: string;
  at: number;
  saved: boolean;
}

/** The same seed, fault and occurrence always give the same number, whatever runs in between. */
function fraction(text: string): number {
  let hash = 0x811c9dc5;
  for (const char of text) hash = Math.imul(hash ^ char.charCodeAt(0), 0x01000193);
  hash = Math.imul(hash ^ (hash >>> 16), 0x85ebca6b);
  hash = Math.imul(hash ^ (hash >>> 13), 0xc2b2ae35);
  return ((hash ^ (hash >>> 16)) >>> 0) / 4_294_967_296;
}

/** Runs the real queue handler on local D1 against a synthetic PSN store and a queue on a simulated clock. */
export class SimulatedPsn {
  conceptId?: string;
  usSaleIndex?: number;
  title = "Synthetic";
  readonly reads: Read[] = [];
  /** When each product was last asked for, by the first listing read of the newest sweep that showed it. */
  readonly wanted = new Map<string, number>();
  readonly sweeps: number[] = [];
  /** Products whose message failed on every delivery, which the queue then discards. */
  readonly dropped = new Set<string>();
  faults: Faults = {};
  /** How many of the next product reads the store answers with 403. */
  refusals = 0;
  now: number;
  private queue: Queued[] = [];
  private nextId = 1;
  private nextCron: number;
  private readonly occurrences = new Map<string, number>();
  readonly env: WorkerEnv;

  constructor(
    start: number,
    private readonly products: Record<string, number>,
    cap: number | string | undefined,
    private readonly seed = 1,
  ) {
    this.now = start;
    this.nextCron = Math.floor(start / HOUR_MS) * HOUR_MS + 7 * 60_000;
    if (this.nextCron < start) this.nextCron += HOUR_MS;
    this.env = {
      ...env,
      PSN_DETAIL_DAILY_CAP: cap === undefined ? undefined : String(cap),
      REFRESH_QUEUE: {
        send: async (body: unknown, options?: QueueSendOptions) =>
          this.accept([{ body, delaySeconds: options?.delaySeconds }]),
        sendBatch: async (batch: MessageSendRequest[]) => {
          this.accept(batch);
          if (this.chance("send") < (this.faults.sendError ?? 0))
            throw new Error("send outcome unknown");
        },
      } as unknown as Queue,
    };
  }

  static async reset(): Promise<void> {
    clearPendingPsnRefunds(env.DB);
    await env.DB.batch([
      ...["price_current", "game_price_snapshot", "price_check", "store_health", "job_lease"].map(
        (table) => env.DB.prepare(`DELETE FROM ${table}`),
      ),
      env.DB.prepare("DELETE FROM listing_dispatch"),
      env.DB.prepare("DELETE FROM psn_product_grids"),
      env.DB.prepare("DELETE FROM psn_product_concepts"),
      env.DB.prepare(
        `INSERT OR REPLACE INTO store_canary (store, streak_started_at, last_run_at, last_pass_at, runs, passes, enabled_at)
         VALUES ('psn', 0, 0, 0, 9, 9, 0)`,
      ),
    ]);
  }

  private chance(fault: string): number {
    const occurrence = (this.occurrences.get(fault) ?? 0) + 1;
    this.occurrences.set(fault, occurrence);
    return fraction(`${this.seed}/${fault}/${occurrence}`);
  }

  private accept(batch: { body: unknown; delaySeconds?: number }[]) {
    for (const { body, delaySeconds = 0 } of batch) {
      const at = this.now + delaySeconds * 1000;
      this.deliver(body, at);
      const key = (body as { entry?: PlanEntry }).entry?.key ?? "dispatch";
      if (this.chance(`duplicate/${key}`) < (this.faults.duplicate ?? 0)) {
        this.deliver(body, at + Math.round(this.chance(`delay/${key}`) * 600_000));
      }
    }
  }

  deliver(body: unknown, at = this.now) {
    this.queue.push({ at, id: this.nextId++, body: structuredClone(body), attempts: 1 });
  }

  startSweep(sweepAt = this.now) {
    this.sweeps.push(sweepAt);
    for (const region of PSN_ADAPTER_REGIONS) {
      if (!this.products[region.code]) continue;
      const body: PriceListingMessage = {
        kind: "price.listing",
        store: "psn",
        region: region.code,
        entry: psnAdapter.listingPlan(region)[0],
        sweep: "full",
        sweepAt,
        first: true,
      };
      this.accept([{ body }]);
    }
  }

  private async fetchEntry(entry: PlanEntry): Promise<Response> {
    const key = parseKey(entry.key);
    const region = key.region.toLowerCase();
    if (key.type === "product" && this.refusals > 0) {
      this.refusals -= 1;
      this.reads.push({ key: entry.key, region, at: this.now, saved: false });
      return new Response("Access Denied", { status: 403 });
    }
    if (key.type === "product") {
      const saved = this.chance(`lost/${entry.key}`) >= (this.faults.lostRead ?? 0);
      this.reads.push({ key: entry.key, region, at: this.now, saved });
      if (!saved) throw new MissingRelayBody(entry.key);
      return Response.json(this.product(region, key.productId));
    }
    const total = this.products[region];
    const ids = Array.from({ length: Math.min(1000, total - key.offset) }, (_, index) =>
      productId(key.offset + index),
    );
    for (const id of ids) {
      const product = `psn:product:${key.region}:${id}`;
      if ((this.wanted.get(product) ?? -1) < this.sweeps.at(-1)!)
        this.wanted.set(product, this.now);
    }
    return Response.json({
      data: {
        categoryGridRetrieve: {
          pageInfo: {
            offset: key.offset,
            size: 1000,
            totalCount: total,
            isLast: key.offset + 1000 >= total,
          },
          products: ids.map((id) => ({
            concept: this.conceptId ? { id: this.conceptId } : null,
            id,
            name: this.title,
            storeDisplayClassification: "FULL_GAME",
            price: {
              basePrice: SHOWN[region],
              discountedPrice: this.onSale(region, id) ? "$29.99" : SHOWN[region],
              discountText: null,
              isFree: false,
              isTiedToSubscription: false,
              serviceBranding: ["NONE"],
              upsellServiceBranding: this.conceptId ? ["NONE"] : ["PS_PLUS"],
              upsellText: this.conceptId ? null : "Save 10%",
            },
          })),
        },
      },
    });
  }

  private onSale(region: string, id: string) {
    return this.usSaleIndex !== undefined && region === "us" && id === productId(this.usSaleIndex);
  }

  private product(region: string, id: string) {
    const currencyCode = PSN_ADAPTER_REGIONS.find(({ code }) => code === region)!.currency;
    return {
      data: {
        productRetrieve: {
          concept: this.conceptId ? { id: this.conceptId } : null,
          id,
          name: this.title,
          webctas: [
            {
              type: "ADD_TO_CART",
              price: {
                applicability: "APPLICABLE",
                basePrice: SHOWN[region],
                basePriceValue: MINOR[region],
                discountedPrice: this.onSale(region, id) ? "$29.99" : SHOWN[region],
                discountedValue: this.onSale(region, id) ? 2999 : MINOR[region],
                currencyCode,
                discountText: null,
                endTime: null,
                isFree: false,
                isTiedToSubscription: false,
                serviceBranding: ["NONE"],
              },
            },
          ],
        },
      },
    };
  }

  async runUntil(end: number): Promise<void> {
    for (;;) {
      const next = Math.min(this.nextCron, ...this.queue.map(({ at }) => at));
      if (next > end) break;
      this.now = Math.max(this.now, next);
      if (this.nextCron <= this.now) {
        this.nextCron += HOUR_MS;
        await wakeListingDispatch(this.env, this.now);
        continue;
      }
      this.queue.sort((a, b) => a.at - b.at || a.id - b.id);
      const ready = this.queue.filter(({ at }) => at <= this.now).slice(0, CONSUMER_BATCH);
      this.queue = this.queue.filter((message) => !ready.includes(message));
      await this.consume(ready);
      this.now += 1000;
    }
    this.now = Math.max(this.now, end);
  }

  private async consume(batch: Queued[]) {
    for (const { body } of batch) {
      const kind = (body as { kind?: string }).kind;
      if (kind !== "price.detail" && kind !== "price.listing" && kind !== "price.psn_dispatch") {
        throw new Error(`Unexpected synthetic PSN message: ${kind}`);
      }
    }
    await handleQueue(
      {
        queue: "refresh",
        messages: batch.map((message) => ({
          id: String(message.id),
          timestamp: new Date(this.now),
          body: message.body,
          attempts: message.attempts,
          ack: () => {},
          retry: ({ delaySeconds = 0 }: QueueRetryOptions = {}) => {
            if (message.attempts > MAX_RETRIES) {
              this.dropped.add((message.body as { entry?: PlanEntry }).entry?.key ?? "dispatch");
              return;
            }
            this.queue.push({
              ...message,
              at: this.now + delaySeconds * 1000,
              attempts: message.attempts + 1,
            });
          },
        })),
      } as unknown as MessageBatch<unknown>,
      this.env,
      {
        fetcher: async () => {
          throw new Error("Unexpected network read in synthetic PSN queue");
        },
        now: () => this.now,
        fetchEntry: (entry) => this.fetchEntry(entry),
        fetchSlug: async () => new Response(null, { status: 404 }),
      },
    );
  }

  async deferred(): Promise<Set<string>> {
    const { results } = await this.env.DB.prepare(
      `SELECT DISTINCT detail.value ->> '$.key' AS key FROM listing_dispatch, json_each(payload, '$.details') AS detail
       WHERE name GLOB 'psn-detail:*' AND sent_at IS NULL`,
    ).all<{ key: string }>();
    return new Set(results.map(({ key }) => key));
  }

  async report() {
    const days: Record<string, Record<string, number>> = {};
    const lastSaved = new Map<string, number>();
    const wantedSince = new Map<string, number>();
    let lost = 0;
    let duplicates = 0;
    for (const { key, region, at, saved } of this.reads) {
      const day = (days[utcDay(at)] ??= { total: 0 });
      day.total += 1;
      day[region] = (day[region] ?? 0) + 1;
      if (!saved) {
        lost += 1;
        continue;
      }
      const wanted = this.sweeps.filter((sweep) => sweep <= at).at(-1) ?? 0;
      if (wantedSince.get(key) === wanted) duplicates += 1;
      wantedSince.set(key, wanted);
      lastSaved.set(key, at);
    }
    const deferred = await this.deferred();
    const unread = [...this.wanted].filter(([key, at]) => (lastSaved.get(key) ?? -1) <= at);
    const inFlight = new Set(
      this.queue.map(({ body }) => (body as { entry?: PlanEntry }).entry?.key),
    );
    const gone = unread.filter(([key]) => !deferred.has(key) && !inFlight.has(key));
    const missed = gone.filter(([key]) => !this.dropped.has(key));
    return {
      wanted: this.wanted.size,
      storeReads: this.reads.length,
      distinctRead: lastSaved.size,
      duplicateReads: duplicates,
      lostReads: lost,
      waiting: unread.length - gone.length,
      missed: missed.length,
      droppedByQueue: gone.length - missed.length,
      maxReadsInADay: Math.max(0, ...Object.values(days).map(({ total }) => total)),
      days,
    };
  }
}
