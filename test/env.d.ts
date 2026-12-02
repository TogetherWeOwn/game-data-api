import type { D1Migration } from "cloudflare:test";
import type { WorkerEnv } from "../src/index";

declare global {
  namespace Cloudflare {
    interface Env extends WorkerEnv {
      TEST_MIGRATIONS: D1Migration[];
      UNMIGRATED_DB: D1Database;
    }

    interface GlobalProps {
      mainModule: typeof import("../src/index");
    }
  }
}
