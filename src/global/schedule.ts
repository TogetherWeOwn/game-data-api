import { hourOf } from "./blend";
import { GLOBAL_HOURLY, type HourlyMessage } from "./hourly";
import { slotMessages } from "./sampler";

export async function scheduleGlobal(env: { REFRESH_QUEUE: Queue }, now: number): Promise<void> {
  await env.REFRESH_QUEUE.sendBatch([
    ...slotMessages(now),
    { body: { kind: GLOBAL_HOURLY, hour: hourOf(now) } satisfies HourlyMessage },
  ]);
}
