import type { StagingPriceSample, WorkerEnv } from "../env";
import { EXPORT_JOB } from "../exports/storage";
import { archiveMarkerKey } from "./archive";
import { adapterFor, bucketOf, DAY_MS, HOUR_MS, utcDay } from "./engine";
import { getStoreHealth, isBackingOff } from "./health";
import { acquireLease } from "./lease";
import { canaryGateOpen, dueListingWork, releaseLeases } from "./listing";
import { queueBatches } from "./listing-dispatch";
import { pruneExpiredIngestObjects } from "./scheduler";
import type { PriceArchiveMessage, PriceCanaryMessage, PriceRefreshMessage } from "./types";

type SampleJob = PriceArchiveMessage | PriceCanaryMessage | PriceRefreshMessage;

/** Use the ordinary price jobs with a fixed set of products, independent of stored manifests. */
export async function scheduleStagingPrices(env: WorkerEnv, sample: StagingPriceSample, now: number): Promise<void> {
  // Keep the remaining signed canary leases bounded, including cleanup of the legacy backlog.
  await env.DB.prepare(`DELETE FROM job_lease WHERE name IN (
    SELECT name FROM job_lease WHERE name LIKE 'ingest-%' AND leased_until < ? LIMIT 250
  )`).bind(now).run();
  await pruneExpiredIngestObjects(env, now);
  const hour = Math.floor(now / HOUR_MS);
  const archiveDay = utcDay(now - HOUR_MS - DAY_MS);
  const jobs: SampleJob[] = [];
  const leases: string[] = [];
  try {
    for (const [store, productIds] of Object.entries(sample.products)) {
      const adapter = adapterFor(store);
      if (adapter?.mode !== "batch" || adapter.fetchStep !== "direct" || !productIds?.length) continue;
      // Allow the usual grace hour and retry on future ticks until the archive commits.
      const archiveLease = `archive:${store}:${archiveDay}`;
      if (!await env.DATA.head(archiveMarkerKey(store, archiveDay)) &&
          await acquireLease(env.DB, archiveLease, now, 2 * HOUR_MS)) {
        leases.push(archiveLease);
        jobs.push({ kind: "price.archive", store, day: archiveDay });
      }
      if (isBackingOff(await getStoreHealth(env.DB, store), now)) continue;
      const work = await dueListingWork(env, adapter, now, { canaryOnly: true });
      leases.push(...work.leases);
      if (work.canary) jobs.push({ kind: "price.canary", store, scheduledAt: now });
      if (hour % sample.everyHours !== 0 || !await canaryGateOpen(env.DB, adapter)) continue;
      for (const [bucket, ids] of Map.groupBy(productIds, bucketOf)) {
        for (const region of adapter.regions) {
          if (sample.regions.includes(region.code)) {
            jobs.push({ kind: "price.refresh", store, region: region.code, bucket, productIds: ids, scheduledAt: now });
          }
        }
      }
    }
    for (const batch of queueBatches(jobs)) {
      await env.REFRESH_QUEUE.sendBatch(batch.map((body) => ({ body, contentType: "json" })));
    }
  } catch (error) {
    await releaseLeases(env.DB, leases);
    throw error;
  }
}

/** Drop queued bulk work from before the staging profile was deployed, including retries. */
export function allowsStagingJob(sample: StagingPriceSample, body: unknown): boolean {
  const job = body as (Partial<Omit<PriceRefreshMessage, "kind">> & { kind?: string }) | null;
  if (!job) return false;
  if (job.kind === EXPORT_JOB) return true;
  if (typeof job.store !== "string" || !Object.hasOwn(sample.products, job.store)) return false;
  if (job.kind === "price.canary" || job.kind === "price.archive") return true;
  if (job.kind !== "price.refresh" || !Array.isArray(job.productIds) || typeof job.region !== "string") return false;
  const ids = sample.products[job.store];
  return ids !== undefined && sample.regions.includes(job.region) && job.productIds.length > 0 &&
    job.productIds.length <= ids.length && job.productIds.every((id) => ids.includes(id));
}
