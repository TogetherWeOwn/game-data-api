import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import { datasets, questions } from "./questions.mjs";
import { runCode } from "./run_code.mjs";

const model = "gpt-6.2-sol";
const effort = "high";
const { CLIPROXY_BASE_URL: base, CLIPROXY_API_KEY: key } = process.env;
const [snapshotFile, resultsFile] = process.argv.slice(2);
if (!base || !key || !snapshotFile || !resultsFile) {
  throw new Error("Usage with the Sol gateway configured: node benchmark.mjs <snapshot.json> <results.json>");
}
const raw = await readFile(snapshotFile);
const snapshot = JSON.parse(raw);
const snapshotSha256 = createHash("sha256").update(raw).digest("hex");
const benchmark = await readFile(resultsFile, "utf8").then(JSON.parse).catch((error) => {
  if (error.code !== "ENOENT") throw error;
  return { model, effort, snapshotSha256, startedAt: new Date().toISOString(), rows: [] };
});
if (benchmark.model !== model || benchmark.effort !== effort || benchmark.snapshotSha256 !== snapshotSha256) {
  throw new Error("Resume requires the original snapshot and model");
}

const functionTool = (name, description, properties) => ({
  type: "function", name, description, strict: true,
  parameters: { type: "object", additionalProperties: false, required: Object.keys(properties), properties },
});

const baseline = functionTool("read_data", "Get raw GDA JSON for the named data sources.", {
  sources: { type: "array", items: { type: "string", enum: Object.keys(datasets) } },
});
const candidate = functionTool("run_code", "Run an async JavaScript function body. Await data.read(name) for each required source. Return the final answer as JSON. No network or other bindings.", {
  code: { type: "string" },
});

async function call(input, tool, toolChoice, retries = 5) {
  const response = await fetch(new URL("/v1/responses", base), {
    method: "POST",
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    signal: AbortSignal.timeout(90_000),
    body: JSON.stringify({
      model, reasoning: { effort }, store: false, include: ["reasoning.encrypted_content"],
      input, tools: [tool], tool_choice: toolChoice, parallel_tool_calls: false, max_output_tokens: 4_096,
    }),
  });
  if ([429, 502, 503, 504].includes(response.status) && retries > 0) {
    const provider = await response.json().catch(() => ({}));
    const hint = Number(response.headers.get("retry-after") ?? 0);
    const seconds = Math.max(Number.isFinite(hint) ? hint : 0, (6 - retries) * 4);
    console.log(`Sol HTTP ${response.status}${provider.error?.code ? ` (${provider.error.code})` : ""}; retry in ${Math.min(seconds, 30)}s`);
    await delay(Math.min(seconds, 30) * 1_000);
    return call(input, tool, toolChoice, retries - 1);
  }
  if (!response.ok) throw new Error(`Sol Responses returned HTTP ${response.status}`);
  const result = await response.json();
  if (!["completed", "incomplete"].includes(result.status) || result.model !== model || !result.usage) {
    throw new Error(`Unexpected Sol response (${result.status}, ${result.model})`);
  }
  return result;
}

async function run(question, arm) {
  const tool = arm === "before" ? baseline : candidate;
  const prompt = [{ role: "user", content: `Answer this Game Data API staging operator question as exact JSON, without prose. Use the tool once.\n\n${question.prompt}\n\nAvailable sources:\n${Object.keys(datasets).map((name) => `${name}: ${datasets[name]}`).join("\n")}` }];
  const started = performance.now();
  const first = await call(prompt, tool, { type: "function", name: tool.name });
  const usages = [first.usage];
  const actions = first.output.filter((item) => item.type === "function_call");
  let failure;
  let toolWallMs = null;
  let toolOutput;
  let sources;
  let answer = null;
  if (first.status === "incomplete") failure = "incomplete_tool_request";
  else if (actions.length !== 1 || actions[0].name !== tool.name) failure = "invalid_tool_request";
  else {
    const action = actions[0];
    const toolStarted = performance.now();
    try {
      const args = JSON.parse(action.arguments);
      if (arm === "before") {
        sources = args.sources;
        toolOutput = Object.fromEntries(sources.map((name) => [name, snapshot[name]]));
      } else {
        toolOutput = await runCode(args.code);
      }
    } catch (error) {
      failure = error.message;
    }
    toolWallMs = Math.round(performance.now() - toolStarted);
    if (!failure) {
      const second = await call([...prompt, ...first.output, {
        type: "function_call_output", call_id: action.call_id, output: JSON.stringify(toolOutput),
      }], tool, "none");
      usages.push(second.usage);
      if (second.status === "incomplete") failure = "incomplete_answer";
      else {
        const output = second.output.flatMap((item) => item.content ?? [])
          .find((part) => part.type === "output_text")?.text;
        try {
          answer = JSON.parse(output.trim().replace(/^```(?:json)?\s*|\s*```$/gi, ""));
        } catch {
          failure = "invalid_answer_json";
        }
      }
    }
  }
  const wallMs = Math.round(performance.now() - started);
  const sum = (get) => usages.reduce((total, usage) => total + get(usage), 0);
  const input = sum((usage) => usage.input_tokens);
  const outputTokens = sum((usage) => usage.output_tokens);
  const cached = sum((usage) => usage.input_tokens_details?.cached_tokens ?? 0);
  const cacheWrite = sum((usage) => usage.input_tokens_details?.cache_write_tokens ?? 0);
  return {
    input, output: outputTokens, cached, cacheWrite, reasoning: sum((usage) => usage.output_tokens_details?.reasoning_tokens ?? 0),
    costUsd: (input - cached - cacheWrite) * 0.000002 + cached * 0.0000001 + cacheWrite * 0.0000025 + outputTokens * 0.00001,
    wallMs, toolWallMs, correct: !failure && isDeepStrictEqual(answer, question.expected(snapshot)), answer, failure,
    ...(arm === "after" ? { toolAnswer: toolOutput } : { sources }),
  };
}

for (const [index, question] of questions.entries()) {
  const row = benchmark.rows[index] ?? { id: question.id, prompt: question.prompt, expected: question.expected(snapshot) };
  if (row.id !== question.id) throw new Error("Resume requires the original question order");
  benchmark.rows[index] = row;
  for (const arm of index % 2 === 0 ? ["before", "after"] : ["after", "before"]) {
    if (row[arm]) continue;
    row[arm] = await run(question, arm);
    const { input, output, correct, wallMs } = row[arm];
    console.log(`${question.id} ${arm}: ${input} in, ${output} out, ${wallMs} ms, ${correct ? "correct" : "incorrect"}`);
    await writeFile(resultsFile, JSON.stringify(benchmark, null, 2), { mode: 0o600 });
  }
}

benchmark.finishedAt = new Date().toISOString();
benchmark.summary = Object.fromEntries(["before", "after"].map((arm) => {
  const results = benchmark.rows.map((row) => row[arm]);
  const total = (key) => results.reduce((sum, result) => sum + result[key], 0);
  const times = results.map((result) => result.wallMs).sort((a, b) => a - b);
  const middle = Math.floor(times.length / 2);
  return [arm, {
    input: total("input"), output: total("output"), costUsd: total("costUsd"),
    correct: results.filter((result) => result.correct).length,
    medianWallMs: (times[Math.ceil(times.length / 2) - 1] + times[middle]) / 2,
  }];
}));
await writeFile(resultsFile, JSON.stringify(benchmark, null, 2), { mode: 0o600 });
