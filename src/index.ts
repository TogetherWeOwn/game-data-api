import { routes } from "./api";
import type { WorkerEnv } from "./env";
import { Router } from "./routes";

export type { WorkerEnv } from "./env";
export { AccountLimiter } from "./limiter";

export const router = new Router(routes);

export default {
  fetch(request: Request, env: WorkerEnv, ctx: ExecutionContext): Promise<Response> {
    return router.handle(request, env, ctx);
  },
} satisfies ExportedHandler<WorkerEnv>;
