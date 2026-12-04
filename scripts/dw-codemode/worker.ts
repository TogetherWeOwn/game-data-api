import { WorkerEntrypoint } from "cloudflare:workers";
import { sha256Hex, timingSafeEqualText } from "../../src/keys";
import snapshot from "./snapshot.json";

interface Env {
  LOADER: WorkerLoader;
  TOKEN_SHA256?: string;
}

type Context = ExecutionContext & {
  exports: { ReadOnlyGda(options: { props: Record<string, never> }): Fetcher<ReadOnlyGda> };
};

const MAX_CODE = 8_192;
const MAX_RESULT = 4_096;
const MAX_EXECUTION_MS = 3_000;
const SNAPSHOT: Readonly<Record<string, unknown>> = snapshot;

export class ReadOnlyGda extends WorkerEntrypoint {
  read(dataset: string): unknown {
    if (typeof dataset !== "string" || !Object.hasOwn(SNAPSHOT, dataset)) {
      throw new Error("Unknown dataset");
    }
    return SNAPSHOT[dataset];
  }
}

async function authorized(request: Request, expected?: string) {
  const match = /^Bearer ([a-f0-9]{64})$/.exec(request.headers.get("Authorization") ?? "");
  if (!match || !expected || !/^[a-f0-9]{64}$/.test(expected)) return false;
  return timingSafeEqualText(await sha256Hex(match[1]), expected);
}

async function boundedText(body: ReadableStream<Uint8Array> | null, limit: number) {
  if (!body) return null;
  const reader = body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let length = 0;
  let text = "";
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return text + decoder.decode();
      length += value.byteLength;
      if (length > limit) {
        await reader.cancel();
        return null;
      }
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    reader.releaseLock();
  }
}

export default {
  async fetch(request: Request, env: Env, ctx: Context): Promise<Response> {
    if (request.method !== "POST" || new URL(request.url).pathname !== "/run_code") {
      return new Response(null, { status: 404 });
    }
    if (!await authorized(request, env.TOKEN_SHA256)) return new Response(null, { status: 401 });

    const code = await boundedText(request.body, MAX_CODE).catch(() => null);
    if (!code?.trim()) return new Response(null, { status: 400 });

    try {
      const worker = env.LOADER.load({
        compatibilityDate: "2026-12-04",
        mainModule: "main.js",
        modules: {
          "main.js": `import run from "./snippet.js";
            export default { async fetch(_request, env) { return Response.json(await run(env.DATA)); } };`,
          "snippet.js": `export default async function (data) {\n${code}\n}`,
        },
        env: { DATA: ctx.exports.ReadOnlyGda({ props: {} }) },
        globalOutbound: null,
        limits: { cpuMs: 20, subRequests: 4 },
      });
      const abort = new AbortController();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const deadline = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          abort.abort();
          reject(new Error("Execution timed out"));
        }, MAX_EXECUTION_MS);
      });
      const execute = async () => {
        const result = await worker.getEntrypoint().fetch("https://sandbox.invalid/", { signal: abort.signal });
        return result.ok ? boundedText(result.body, MAX_RESULT) : null;
      };
      const answer = await Promise.race([execute(), deadline]).finally(() => clearTimeout(timer));
      if (answer === null) return new Response(null, { status: 422 });
      return Response.json(JSON.parse(answer), { headers: { "Cache-Control": "no-store" } });
    } catch {
      return new Response(null, { status: 422 });
    }
  },
};
