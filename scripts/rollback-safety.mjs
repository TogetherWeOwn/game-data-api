// Pure rollback decisions for scripts/ci-rollback.mjs: no network, no git, no clock.
// Everything here takes plain data, so test/rollback cases run without Cloudflare.

/** JSON with comments and trailing commas (wrangler.jsonc), parsed without a dependency. */
export function parseJsonc(text) {
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"') j += text[j] === "\\" ? 2 : 1;
      out += text.slice(i, j + 1);
      i = j;
    } else if (ch === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      out += "\n";
    } else if (ch === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      if (end === -1) throw new Error("Unterminated comment in JSONC");
      i = end + 1;
    } else {
      out += ch;
    }
  }
  // A trailing comma is the only JSONC feature left: drop commas that precede a closer.
  let clean = "";
  for (let i = 0; i < out.length; i++) {
    const ch = out[i];
    if (ch === '"') {
      let j = i + 1;
      while (j < out.length && out[j] !== '"') j += out[j] === "\\" ? 2 : 1;
      clean += out.slice(i, j + 1);
      i = j;
    } else if (ch === ",") {
      const next = out.slice(i + 1).match(/^\s*([}\]])?/);
      if (!next?.[1]) clean += ch;
    } else {
      clean += ch;
    }
  }
  return JSON.parse(clean);
}

/** The Durable Object migration tags a Worker config declares for one environment, in order. */
export function durableObjectTags(wranglerText, environment) {
  let config;
  try {
    config = parseJsonc(wranglerText);
  } catch {
    return null;
  }
  const migrations = config?.env?.[environment]?.migrations;
  if (!Array.isArray(migrations) || migrations.some((m) => typeof m?.tag !== "string")) return null;
  return migrations.map((m) => m.tag);
}

/** A plain-text variable of a Worker version (`wrangler versions view --json`), or undefined. */
export function versionVar(version, name) {
  const binding = version?.resources?.bindings?.find((b) => b?.type === "plain_text" && b.name === name);
  return typeof binding?.text === "string" && binding.text !== "" ? binding.text : undefined;
}

/**
 * The live version and the version before it, from `wrangler deployments list --json`.
 * The live version needs a single 100% deployment; a gradual split has no one-step way back.
 * The previous version is the newest earlier deployment at 100% that is a different version,
 * which is the one `wrangler rollback` itself would pick; `earlier` lists every such version,
 * newest first, for a caller that must skip versions of the same commit.
 */
export function selectVersions(deployments) {
  if (!Array.isArray(deployments) || deployments.length === 0) return { current: null, previous: null, earlier: [], split: false };
  const newestFirst = [...deployments].sort((a, b) => String(b.created_on).localeCompare(String(a.created_on)));
  const latest = newestFirst[0].versions ?? [];
  if (latest.length !== 1 || latest[0].percentage !== 100) return { current: null, previous: null, earlier: [], split: true };
  const current = { versionId: latest[0].version_id, deploymentId: newestFirst[0].id, createdOn: newestFirst[0].created_on };
  const earlier = [];
  const seen = new Set([current.versionId]);
  for (const deployment of newestFirst.slice(1)) {
    const stable = (deployment.versions ?? []).find((v) => v.percentage === 100 && !seen.has(v.version_id));
    if (!stable) continue;
    seen.add(stable.version_id);
    earlier.push({ versionId: stable.version_id, deploymentId: deployment.id, createdOn: deployment.created_on });
  }
  return { current, previous: earlier[0] ?? null, earlier, split: false };
}

/**
 * The secret names Wrangler lists when a rollback restores secrets that changed since the target.
 * Fails closed: if the output says secrets changed (or carries error code 10220) but a name cannot
 * be read, the list gains UNPARSED so a changed Wrangler format never reads as "none restored".
 */
export const UNPARSED_SECRET = "UNPARSED";
export function restoredSecrets(output) {
  const text = String(output);
  const start = text.search(/secrets have changed since version/i);
  if (start === -1) return /\b10220\b/.test(text) ? [UNPARSED_SECRET] : [];
  const names = [];
  let unparsed = false;
  let inList = false;
  for (const line of text.slice(start).split("\n").slice(1)) {
    if (!/^\s*[*-]\s/.test(line)) {
      if (inList) break;
      continue;
    }
    inList = true;
    const match = line.match(/^\s*[*-]\s+([A-Za-z0-9_]+)[.,;]?\s*$/);
    if (match) names.push(match[1]);
    else unparsed = true;
  }
  if (unparsed || names.length === 0) names.push(UNPARSED_SECRET);
  return names;
}

/** Statements of a migration, without comments; a trigger body stays one statement. */
export function splitStatements(sql) {
  const statements = [];
  let current = "";
  const flush = () => {
    const text = current.replace(/\s+/g, " ").trim();
    if (text) statements.push(text);
    current = "";
  };
  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i];
    if (ch === "'" || ch === '"' || ch === "`") {
      let j = i + 1;
      for (; j < sql.length; j++) {
        if (sql[j] !== ch) continue;
        if (sql[j + 1] === ch) j++;
        else break;
      }
      current += sql.slice(i, j + 1);
      i = j;
    } else if (ch === "-" && sql[i + 1] === "-") {
      while (i < sql.length && sql[i] !== "\n") i++;
      current += "\n";
    } else if (ch === "/" && sql[i + 1] === "*") {
      const end = sql.indexOf("*/", i + 2);
      i = end === -1 ? sql.length : end + 1;
      current += " ";
    } else if (ch === ";") {
      const text = current.trim();
      if (/^CREATE\s+(?:TEMP(?:ORARY)?\s+)?TRIGGER\b/i.test(text) && !/\bEND$/i.test(text)) current += ch;
      else flush();
    } else {
      current += ch;
    }
  }
  flush();
  return statements;
}

const name = String.raw`["'\`\[]?([A-Za-z0-9_]+)["'\`\]]?`;

function classifyStatement(statement, created) {
  const create = statement.match(new RegExp(String.raw`^CREATE\s+(?:TEMP(?:ORARY)?\s+)?(?:VIRTUAL\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:\w+\.)?${name}`, "i"));
  if (create) {
    created.add(create[1].toLowerCase());
    return ["additive"];
  }
  const index = statement.match(new RegExp(String.raw`^CREATE\s+(UNIQUE\s+)?INDEX\s+(?:IF\s+NOT\s+EXISTS\s+)?\S+\s+ON\s+${name}`, "i"));
  if (index) {
    if (index[1] && !created.has(index[2].toLowerCase())) {
      return ["destructive", `unique index on the existing table ${index[2]} can reject writes from the older Worker`];
    }
    return ["additive"];
  }
  if (/^CREATE\s+(?:TEMP(?:ORARY)?\s+)?VIEW\b/i.test(statement)) return ["additive"];
  if (/^CREATE\s+(?:TEMP(?:ORARY)?\s+)?TRIGGER\b/i.test(statement)) {
    return ["destructive", "a trigger fires on writes made by the older Worker"];
  }
  const alter = statement.match(new RegExp(String.raw`^ALTER\s+TABLE\s+(?:\w+\.)?${name}\s+(.*)$`, "i"));
  if (alter) {
    const [, table, rest] = alter;
    if (/^RENAME\b/i.test(rest)) return ["destructive", `renames ${table} or one of its columns`];
    if (/^DROP\b/i.test(rest)) return ["destructive", `drops a column of ${table}`];
    if (/^ADD\b/i.test(rest)) {
      // The older Worker does not know the column, so its inserts must still succeed without it.
      if (/\bNOT\s+NULL\b/i.test(rest) && !/\bDEFAULT\b/i.test(rest) && !created.has(table.toLowerCase())) {
        return ["destructive", `adds a NOT NULL column without a default to ${table}`];
      }
      return ["additive"];
    }
    return ["unknown", `unrecognized ALTER TABLE ${table} statement`];
  }
  if (/^DROP\b/i.test(statement)) return ["destructive", "drops a schema object"];
  if (/^(?:DELETE|UPDATE|REPLACE|TRUNCATE)\b/i.test(statement)) return ["destructive", "rewrites or removes existing rows"];
  if (/^INSERT\s+OR\s+REPLACE\b/i.test(statement) || /\bON\s+CONFLICT\b[^;]*\bDO\s+UPDATE\b/i.test(statement)) {
    return ["destructive", "an upsert rewrites existing rows"];
  }
  const insert = statement.match(new RegExp(String.raw`^INSERT\s+(?:OR\s+(?:IGNORE|ABORT|FAIL|ROLLBACK)\s+)?INTO\s+(?:\w+\.)?${name}`, "i"));
  if (insert) {
    // Rows in a table the older Worker reads may hold values it cannot handle; only bookkeeping
    // and rows of a table created by the same migration are known to be invisible to it.
    const table = insert[1].toLowerCase();
    if (table === "schema_version" || created.has(table)) return ["additive"];
    return ["unknown", `inserts rows into the existing table ${insert[1]}, which the older Worker may read`];
  }
  return ["unknown", `unrecognized statement: ${statement.slice(0, 60)}`];
}

/**
 * Whether a migration an older Worker has never seen is safe underneath it: additive means
 * only new tables, columns, indexes and views plus inserted rows; anything that removes,
 * renames, rewrites or constrains what the older Worker uses is destructive; anything this
 * cannot read with certainty is unknown.
 */
export function classifyMigration(sql) {
  if (typeof sql !== "string" || sql.trim() === "") return { verdict: "unknown", reasons: ["the migration SQL is not available"] };
  const statements = splitStatements(sql);
  if (statements.length === 0) return { verdict: "unknown", reasons: ["the migration has no statements"] };
  const created = new Set();
  const destructive = [];
  const unknown = [];
  for (const statement of statements) {
    const [verdict, reason] = classifyStatement(statement, created);
    if (verdict === "destructive") destructive.push(reason);
    else if (verdict === "unknown") unknown.push(reason);
  }
  if (destructive.length) return { verdict: "destructive", reasons: destructive };
  if (unknown.length) return { verdict: "unknown", reasons: unknown };
  return { verdict: "additive", reasons: [] };
}

const REPLICA_MODES = ["auto", "disabled"];
const COMMIT = /^[0-9a-f]{40}$/;

/**
 * Whether rolling the Worker back to `target` is safe. Never throws; returns every reason found.
 *
 * - environment: "staging" | "production" (names only the messages)
 * - current / target: { versionId, commit, tags } where tags are the Durable Object migration
 *   tags of that commit's wrangler.jsonc for this environment (null when unreadable)
 * - healthCommit: the commit /v1/health reports right now
 * - targetMigrations: migration file names at the target commit (null when unreadable)
 * - appliedMigrations: names in the database's d1_migrations table (null when unreadable)
 * - migrationSql: SQL text by migration name, from the checkout that runs the rollback
 * - replica: { configured, actual } D1 read replication mode ("auto" | "disabled")
 */
export function assessRollback(input) {
  const refusals = [];
  const notes = [];
  const refuse = (code, message) => refusals.push({ code, message });
  const { current, target, healthCommit, targetMigrations, appliedMigrations, migrationSql = {}, replica = {} } = input;

  if (!target?.versionId) refuse("no_previous_version", "no earlier Worker version at 100% traffic to roll back to");
  if (target?.versionId && target.versionId === current?.versionId) refuse("same_version", "the target is the live version");
  if (target?.commit && target.commit === current?.commit) refuse("same_commit", "the target version runs the same commit as the live version, so rolling back would not change the code");
  if (!COMMIT.test(target?.commit ?? "")) refuse("target_commit_unknown", "the target version carries no BUILD_COMMIT, so its code cannot be identified");
  if (!COMMIT.test(current?.commit ?? "")) refuse("current_commit_unknown", "the live version carries no BUILD_COMMIT, so its schema needs cannot be identified");
  if (healthCommit !== undefined && current?.commit && healthCommit !== current.commit) {
    refuse("deploy_in_flight", `/v1/health reports ${healthCommit} but the live version is ${current.commit}; a deploy may be running`);
  }

  if (!current?.tags || !target?.tags) {
    refuse("do_tags_unknown", "the Durable Object migration tags of the live or target commit could not be read");
  } else if (current.tags.join(",") !== target.tags.join(",")) {
    refuse("do_tags_differ", `Durable Object migration tags differ (live: ${current.tags.join(" ") || "none"}; target: ${target.tags.join(" ") || "none"}); Cloudflare cannot roll across a Durable Object migration`);
  } else {
    notes.push(`Durable Object migration tags match (${target.tags.join(" ") || "none"})`);
  }

  const newer = [];
  if (!Array.isArray(appliedMigrations) || !Array.isArray(targetMigrations)) {
    refuse("migrations_unknown", "the applied D1 migrations or the target's migration files could not be read");
  } else {
    const known = new Set(targetMigrations);
    const applied = new Set(appliedMigrations);
    const missing = targetMigrations.filter((n) => !applied.has(n));
    if (missing.length) refuse("target_migration_unapplied", `the target expects migrations the database has not applied: ${missing.join(", ")}`);
    for (const migrationName of appliedMigrations.filter((n) => !known.has(n))) {
      const { verdict, reasons } = classifyMigration(migrationSql[migrationName]);
      newer.push({ name: migrationName, verdict, reasons });
      if (verdict !== "additive") {
        refuse(verdict === "destructive" ? "newer_destructive_migration" : "newer_unknown_migration",
          `${migrationName} is newer than the target and ${verdict === "destructive" ? "not backward compatible" : "cannot be classified"}: ${reasons.join("; ")}`);
      }
    }
    notes.push(newer.length
      ? `${newer.length} newer migration${newer.length === 1 ? "" : "s"} under the target, all additive: ${newer.map((m) => m.name).join(", ")}`
      : "the database has no migration newer than the target");
  }

  if (!REPLICA_MODES.includes(replica.actual)) {
    refuse("replica_mode_unknown", "the D1 read replication mode could not be read");
  } else if (!REPLICA_MODES.includes(replica.configured)) {
    refuse("replica_mode_unknown", `D1_READ_REPLICATION must be auto or disabled, not ${JSON.stringify(replica.configured)}`);
  } else if (replica.actual !== replica.configured) {
    notes.push(`D1 read replication is ${replica.actual} but ${replica.configured} is configured; the rollback sets ${replica.configured} after verifying`);
  } else {
    notes.push(`D1 read replication is ${replica.actual}, as configured`);
  }

  return { ok: refusals.length === 0, environment: input.environment, refusals, notes, newer };
}

/**
 * Whether /v1/health shows the rollback finished: the target's commit is serving, D1 answers,
 * and billing is either proven (webhook verified) or deliberately off.
 */
export function healthGate(health, { commit, billingExpected }) {
  const failures = [];
  if (health?.commit !== commit) failures.push(`commit is ${health?.commit ?? "missing"}, not ${commit}`);
  if (health?.d1Reachable !== true) failures.push("D1 is not reachable");
  if (billingExpected) {
    if (health?.billing?.webhook !== "verified") failures.push(`billing.webhook is ${health?.billing?.webhook ?? "missing"}, not verified`);
  } else if (health?.billing?.mode !== "off") {
    failures.push(`billing is ${health?.billing?.mode ?? "missing"}, expected off`);
  }
  return { ok: failures.length === 0, failures };
}
