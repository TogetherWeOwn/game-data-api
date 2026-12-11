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

export function problems(files, read = (file) => readFileSync(file, "utf8")) {
  return files.flatMap((file) => {
    const sql = read(file);
    const changes = contractChanges(sql);
    if (changes.length === 0 || hasContractNote(sql)) return [];
    return changes.map((change) => `${file}: ${change}`);
  });
}

function main() {
  const base = process.argv[2] ?? "HEAD^1";
  const files = execFileSync(
    "git",
    ["diff", "--name-only", "--diff-filter=A", base, "HEAD", "--", "migrations/*.sql"],
    { encoding: "utf8" },
  )
    .split("\n")
    .filter(Boolean);
  const found = problems(files);
  for (const line of found) console.error(`::error file=${line.split(":")[0]}::${line}`);
  if (found.length > 0) {
    console.error(
      "These migrations are not rollback-safe: a rollback never undoes a migration, and production deploys on every merge.\n" +
        "Ship the expand step now (add the new column or table, keep the old one working) and the contract step in a later release.\n" +
        "If no live code uses what this migration removes, add a `-- contract: <what, and the release that stopped using it>` line.",
    );
    process.exit(1);
  }
  console.log(
    `Checked ${files.length} new migration${files.length === 1 ? "" : "s"}: expand-only or marked contract.`,
  );
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) main();
