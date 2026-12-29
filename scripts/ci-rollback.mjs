import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, readFileSync } from "node:fs";
import {
  assessRollback,
  durableObjectTags,
  healthGate,
  parseJsonc,
  restoredSecrets,
  selectVersions,
  UNPARSED_SECRET,
  versionVar,
} from "./rollback-safety.mjs";

const COMMIT = /^[0-9a-f]{40}$/;
const VERSION_ID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;

const out = (cmd, args, options = {}) =>
  execFileSync(cmd, args, {
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
    timeout: 120_000,
    ...options,
  });
const wrangler = (args) =>
  out("npx", ["--no-install", "wrangler", ...args], { stdio: ["ignore", "pipe", "inherit"] });
const git = (...args) => out("git", args, { stdio: ["ignore", "pipe", "pipe"] });

/** Wrangler JSON output, tolerant of a banner line before the document. */
function wranglerJson(args) {
  const text = wrangler(args);
  const start = text.search(/[[{]/);
  return JSON.parse(start === -1 ? text : text.slice(start));
}

function summary(markdown) {
  console.log(markdown);
  if (process.env.GITHUB_STEP_SUMMARY)
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${markdown}\n`);
}

function setOutputs(values) {
  if (!process.env.GITHUB_OUTPUT) return;
  appendFileSync(
    process.env.GITHUB_OUTPUT,
    Object.entries(values)
      .map(([k, v]) => `${k}=${v}`)
      .join("\n") + "\n",
  );
}

function environmentOf(value) {
  if (value !== "staging" && value !== "production")
    throw new Error("Usage: ci-rollback.mjs <record|plan> <staging|production> ...");
  return value;
}

const readVersion = (environment, versionId) =>
  wranglerJson(["versions", "view", versionId, "--env", environment, "--json"]);
const readDeployments = (environment) =>
  wranglerJson(["deployments", "list", "--env", environment, "--json"]);

function describe(version, versionId) {
  return {
    versionId,
    commit: versionVar(version, "BUILD_COMMIT"),
    deployId: versionVar(version, "DEPLOY_ID"),
  };
}

const cell = (value) => (value ? `\`${value}\`` : "unknown");

function pickTarget(environment, earlier, liveCommit) {
  let target = null;
  for (const candidate of earlier.slice(0, 5)) {
    target = describe(readVersion(environment, candidate.versionId), candidate.versionId);
    if (target.commit !== liveCommit) break;
  }
  return target;
}

async function record(environment) {
  const { current, earlier, split } = selectVersions(readDeployments(environment));
  const live = current && describe(readVersion(environment, current.versionId), current.versionId);
  const before = pickTarget(environment, earlier, live?.commit);
  const expected = process.env.GITHUB_SHA;
  if (live?.commit && expected && live.commit !== expected) {
    console.log(
      `::warning::The live version carries BUILD_COMMIT ${live.commit}, not this job's ${expected}`,
    );
  }
  summary(
    [
      `### Rollback target for ${environment}`,
      "",
      "| | Worker version id | BUILD_COMMIT |",
      "| --- | --- | --- |",
      `| This deploy | ${split ? "traffic split between versions" : cell(live?.versionId)} | ${cell(live?.commit)} |`,
      `| Previous (rollback target) | ${cell(before?.versionId)} | ${cell(before?.commit)} |`,
      "",
      `To return to the previous version, run the Rollback workflow with environment \`${environment}\`, on ${environment === "production" ? "a production- tag" : "main"} (docs/fast-rollback.md).`,
    ].join("\n"),
  );
}

function migrationsAt(commit) {
  return git("ls-tree", "--name-only", commit, "migrations/")
    .split("\n")
    .map((line) => line.replace(/^migrations\//, ""))
    .filter((file) => /^\d{4}_.*\.sql$/.test(file))
    .sort();
}

function readAppliedMigrations(environment) {
  const result = wranglerJson([
    "d1",
    "execute",
    "DB",
    "--env",
    environment,
    "--remote",
    "--json",
    "--command",
    "SELECT name FROM d1_migrations ORDER BY name",
  ]);
  const rows = result?.[0]?.results;
  if (!Array.isArray(rows) || result[0].success !== true) return null;
  return rows.map((row) => row.name);
}

async function readReplicaMode(environment) {
  const { CLOUDFLARE_ACCOUNT_ID, CLOUDFLARE_API_TOKEN } = process.env;
  const config = parseJsonc(readFileSync("wrangler.jsonc", "utf8"));
  const databaseId = config.env?.[environment]?.d1_databases?.find(
    (d) => d.binding === "DB",
  )?.database_id;
  if (!databaseId || !CLOUDFLARE_ACCOUNT_ID || !CLOUDFLARE_API_TOKEN) return undefined;
  const response = await fetch(
    `https://api.cloudflare.com/client/v4/accounts/${CLOUDFLARE_ACCOUNT_ID}/d1/database/${databaseId}`,
    {
      headers: { Authorization: `Bearer ${CLOUDFLARE_API_TOKEN}` },
      signal: AbortSignal.timeout(20_000),
    },
  );
  const payload = await response.json();
  return response.ok && payload.success === true
    ? payload.result?.read_replication?.mode
    : undefined;
}

async function healthOf(baseUrl) {
  const response = await fetch(`${baseUrl}/v1/health`, { signal: AbortSignal.timeout(15_000) });
  const body = await response.json().catch(() => null);
  return response.ok || typeof body?.commit === "string" ? body : null;
}

const digest = (names) =>
  createHash("sha256")
    .update((names ?? []).join("\n"))
    .digest("hex");

async function plan(environment, baseUrl) {
  const { current, earlier, split } = selectVersions(readDeployments(environment));
  const live = current && describe(readVersion(environment, current.versionId), current.versionId);
  const target = pickTarget(environment, earlier, live?.commit);
  const health = await healthOf(baseUrl).catch(() => null);

  const tagsAt = (commit) => {
    try {
      return durableObjectTags(git("show", `${commit}:wrangler.jsonc`), environment);
    } catch {
      return null;
    }
  };
  const withFacts = (version) => {
    if (!version || !COMMIT.test(version.commit ?? "")) return version;
    let targetMigrations = null;
    let packageVersion;
    try {
      targetMigrations = migrationsAt(version.commit);
      packageVersion = JSON.parse(git("show", `${version.commit}:package.json`)).version;
    } catch {}
    return {
      ...version,
      tags: tagsAt(version.commit),
      migrations: targetMigrations,
      packageVersion,
    };
  };
  const liveFacts = withFacts(live);
  const targetFacts = withFacts(target);

  const applied = readAppliedMigrations(environment);
  const migrationSql = {};
  for (const migration of (applied ?? []).filter(
    (n) => !(targetFacts?.migrations ?? []).includes(n),
  )) {
    try {
      migrationSql[migration] = readFileSync(`migrations/${migration}`, "utf8");
    } catch {}
  }

  const result = assessRollback({
    environment,
    current: liveFacts,
    target: targetFacts,
    healthCommit: health?.commit,
    targetMigrations: targetFacts?.migrations ?? null,
    appliedMigrations: applied,
    migrationSql,
    replica: {
      configured: process.env.D1_READ_REPLICATION || "auto",
      actual: await readReplicaMode(environment).catch(() => undefined),
    },
  });
  if (split)
    result.refusals.unshift({
      code: "traffic_split",
      message:
        "the live deployment splits traffic between versions; finish or undo the gradual deployment first",
    });
  if (!health)
    result.notes.push(
      `${baseUrl}/v1/health did not answer with a commit; the live version comes from the deployment history`,
    );
  result.ok = result.refusals.length === 0;

  summary(
    [
      `### Rollback plan for ${environment}: ${result.ok ? "allowed" : "refused"}`,
      "",
      "| | Worker version id | BUILD_COMMIT |",
      "| --- | --- | --- |",
      `| Live | ${cell(liveFacts?.versionId)} | ${cell(liveFacts?.commit)} |`,
      `| Target | ${cell(targetFacts?.versionId)} | ${cell(targetFacts?.commit)} |`,
      "",
      ...result.notes.map((note) => `- ${note}`),
      ...result.refusals.map((refusal) => `- **Refused (${refusal.code}):** ${refusal.message}`),
    ].join("\n"),
  );
  if (!result.ok) {
    console.log(
      "::error::Rollback refused; roll forward with a fixed commit through the normal deploy path instead.",
    );
    process.exit(1);
  }
  if (
    !VERSION_ID.test(targetFacts.versionId) ||
    !VERSION_ID.test(liveFacts.versionId) ||
    !/^[\w.-]*$/.test(targetFacts.deployId ?? "")
  ) {
    console.log("::error::Unexpected version or deploy id shape");
    process.exit(1);
  }
  setOutputs({
    target_version: targetFacts.versionId,
    target_commit: targetFacts.commit,
    target_deploy_id: targetFacts.deployId ?? "",
    target_package_version: targetFacts.packageVersion ?? "",
    live_version: liveFacts.versionId,
    live_commit: liveFacts.commit,
    applied_digest: digest(applied),
  });
}

function recheck(environment) {
  const { LIVE_VERSION, APPLIED_DIGEST } = process.env;
  const { current } = selectVersions(readDeployments(environment));
  if (!current || current.versionId !== LIVE_VERSION) {
    throw new Error(
      `the live version is ${current?.versionId ?? "split"}, not ${LIVE_VERSION} that the plan checked; a deploy ran since. Plan again.`,
    );
  }
  if (digest(readAppliedMigrations(environment)) !== APPLIED_DIGEST) {
    throw new Error("the applied D1 migrations changed since the plan. Plan again.");
  }
  console.log(`Live version and applied migrations are unchanged since the plan.`);
}

function secrets(file) {
  const names = restoredSecrets(readFileSync(file, "utf8"));
  if (names.length === 0) {
    console.log("The rollback restored no secret that changed since the target version.");
    return;
  }
  summary(
    [
      "### Secrets restored by the rollback",
      "",
      "Wrangler reported these secrets changed since the target version was deployed; the rollback restored the target's values, and nothing re-checks them:",
      ...names.map((name) =>
        name === UNPARSED_SECRET
          ? "- the list could not be read from Wrangler's output (see the step log)"
          : `- \`${name}\``,
      ),
    ].join("\n"),
  );
  if (process.env.GITHUB_ENV)
    appendFileSync(process.env.GITHUB_ENV, `ROLLBACK_RESTORED_SECRETS=${names.join(",")}\n`);
}

async function confirm(baseUrl) {
  const commit = process.env.TARGET_COMMIT ?? "";
  if (!COMMIT.test(commit)) throw new Error("TARGET_COMMIT must be a full commit SHA");
  const billingExpected = Boolean(process.env.STRIPE_SECRET_KEY);
  let last = { failures: ["no health answer"] };
  for (let attempt = 1; attempt <= 12; attempt++) {
    const health = await healthOf(baseUrl).catch(() => null);
    last = healthGate(health, { commit, billingExpected });
    if (last.ok) {
      console.log(
        `Rollback confirmed: ${baseUrl} serves ${commit}${billingExpected ? " with the Stripe webhook verified" : " with billing off"}.`,
      );
      return;
    }
    if (attempt < 12) await new Promise((resolve) => setTimeout(resolve, 5_000));
  }
  console.log(`::error::Rollback not confirmed: ${last.failures.join("; ")}`);
  process.exit(1);
}

const [command, ...args] = process.argv.slice(2);
try {
  if (command === "record") await record(environmentOf(args[0]));
  else if (command === "plan")
    await plan(environmentOf(args[0]), (args[1] ?? "").replace(/\/$/, ""));
  else if (command === "recheck") recheck(environmentOf(args[0]));
  else if (command === "secrets") secrets(args[0]);
  else if (command === "confirm") await confirm((args[0] ?? "").replace(/\/$/, ""));
  else throw new Error("Usage: ci-rollback.mjs <record|plan|recheck|secrets|confirm> ...");
} catch (error) {
  console.log(
    `::${command === "record" ? "warning" : "error"}::ci-rollback ${command}: ${error instanceof Error ? error.message : error}`,
  );
  process.exit(command === "record" ? 0 : 1);
}
