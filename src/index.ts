import { routes } from "./api";
import { scheduleIgdbDump } from "./catalog/dump";
import { scheduleCatalogRefresh } from "./catalog/refresh";
import type { WorkerEnv } from "./env";
import { scheduleGlobal } from "./global/schedule";
import { runScheduler } from "./prices/scheduler";
import { handleQueue } from "./queue";
import { Router } from "./routes";
import { pruneSignupTokens } from "./signup";

export type { WorkerEnv } from "./env";
export { IgdbImageMirror } from "./images/mirror";
export { AccountLimiter } from "./limiter";

export const router = new Router(routes);

export default {
  fetch(request: Request, env: WorkerEnv, ctx: ExecutionContext): Promise<Response> {
    return router.handle(request, env, ctx);
  },

  async scheduled(controller: ScheduledController, env: WorkerEnv): Promise<void> {
    await Promise.all([
      runScheduler(env, controller.scheduledTime),
      scheduleCatalogRefresh(env, controller.scheduledTime),
      scheduleGlobal(env, controller.scheduledTime),
      scheduleIgdbDump(env, controller.scheduledTime),
      pruneSignupTokens(env.DB, controller.scheduledTime),
    ]);
  },

  async queue(batch: MessageBatch<unknown>, env: WorkerEnv): Promise<void> {
    await handleQueue(batch, env);
  },
} satisfies ExportedHandler<WorkerEnv>;
