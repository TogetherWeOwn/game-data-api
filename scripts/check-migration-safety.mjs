import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { splitStatements } from "./rollback-safety.mjs";

const name = String.raw`["'\`\[]?([A-Za-z0-9_]+)["'\`\]]?`;

export function contractChanges(sql) {
  const created = new Set();
  const found = [];
  for (const statement of splitStatements(sql)) {
    const create = statement.match(
      new RegExp(
        String.raw`^CREATE\s+(?:TEMP(?:ORARY)?\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:\w+\.)?${name}`,
        "i",
      ),
    );
    if (create) {
      created.add(create[1].toLowerCase());
      continue;
    }
    const drop = statement.match(
      new RegExp(String.raw`^DROP\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:\w+\.)?${name}`, "i"),
    );
    if (drop && !created.has(drop[1].toLowerCase())) found.push(`drops the table ${drop[1]}`);
    const alter = statement.match(
      new RegExp(String.raw`^ALTER\s+TABLE\s+(?:\w+\.)?${name}\s+(.*)$`, "i"),
    );
    if (!alter) continue;
    const [, table, rest] = alter;
    if (created.has(table.toLowerCase())) continue;
    if (/^RENAME\b/i.test(rest)) found.push(`renames ${table} or one of its columns`);
    else if (/^DROP\b/i.test(rest)) found.push(`drops a column of ${table}`);
    else if (/^ADD\b/i.test(rest) && /\bNOT\s+NULL\b/i.test(rest) && !/\bDEFAULT\b/i.test(rest)) {
      found.push(`adds a NOT NULL column without a default to ${table}`);
    }
  }
  return found;
}

export const hasContractNote = (sql) => /^--[ \t]*contract:[ \t]*\S/m.test(sql);

export const insertsSchemaVersion = (sql) =>
  splitStatements(sql).some((statement) =>
    /^INSERT\s+(?:OR\s+\w+\s+)?INTO\s+(?:\w+\.)?["'`[]?schema_version\b/i.test(statement),
  );

const readSql = (file) => readFileSync(file, "utf8");

export function problems(files, read = readSql) {
  return files.flatMap((file) => {
    const sql = read(file);
    const changes = contractChanges(sql);
    if (changes.length === 0 || hasContractNote(sql)) return [];
    return changes.map((change) => `${file}: ${change}`);
  });
}

export const versionRows = (files, read = readSql) =>
  files
    .filter((file) => insertsSchemaVersion(read(file)))
    .map(
      (file) =>
        `${file}: drop "INSERT INTO schema_version". Health only checks that the table has a row (src/api.ts health). ` +
        "The hand-numbered row is what makes two PRs that pick the same migration number fail to apply.",
    );

function main() {
  const base = process.argv[2] ?? "HEAD^1";
  const changed = (filter) =>
    execFileSync(
      "git",
      ["diff", "--name-only", `--diff-filter=${filter}`, base, "HEAD", "--", "migrations/*.sql"],
      { encoding: "utf8" },
    )
      .split("\n")
      .filter(Boolean);
  const files = changed("AMR");
  // Old migrations still have the row, so only a new file is told to drop it.
  const counted = versionRows(changed("A"));
  const found = problems(files);
  for (const line of [...counted, ...found]) {
    console.error(`::error file=${line.split(":")[0]}::${line}`);
  }
  if (found.length > 0) {
    console.error(
      "These migrations are not rollback-safe: a rollback never undoes a migration, and a deploy ships everything on main.\n" +
        "Ship the expand step now (add the new column or table, keep the old one working) and the contract step in a later release.\n" +
        "If no live code uses what this migration removes, add a `-- contract: <what, and the release that stopped using it>` line.",
    );
  }
  if (counted.length + found.length > 0) process.exit(1);
  console.log(
    `Checked ${files.length} new or changed migration${files.length === 1 ? "" : "s"}: expand-only or marked contract, no schema_version row.`,
  );
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) main();
