import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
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

// splitStatements normalizes whitespace even inside quotes and discards semicolons.
// Compare tokens instead, so a comment can separate two tokens but never join them.
const sqlToken = new RegExp(
  [
    /--[^\n]*|\/\*.*?(?:\*\/|$)|[ \t\r\n\f]+/,
    /[xX]?'(?:[^']|'')*(?:'|$)|"(?:[^"]|"")*(?:"|$)|`(?:[^`]|``)*(?:`|$)|\[[^\]]*(?:\]|$)/,
    // Keep an invalid numeric suffix attached too: 1FROM differs from 1/**/FROM.
    /0[xX][\da-fA-F_]+|(?:\d[\d_]*(?:\.[\d_]*)?|\.\d[\d_]*)(?:[eE][+-]?[\d_]+)?[\w$\u0080-\uFFFF]*/,
    /\?\d+|[:@#$][\w$\u0080-\uFFFF]+(?:::[\w$\u0080-\uFFFF]+)*(?:\([^\s)]*\))?/,
    /[\w$\u0080-\uFFFF]+|->>?|<<|>>|<=|>=|==|!=|<>|\|\||./,
  ]
    .map((pattern) => pattern.source)
    .join("|"),
  "gs",
);

function sqlTokens(sql) {
  return (sql.match(sqlToken) ?? []).filter((token) => !/^(?:--|\/\*|[ \t\r\n\f])/.test(token));
}

function main() {
  const base = process.argv[2] ?? "HEAD^1";
  const git = (...args) => {
    try {
      return execFileSync("git", args, { encoding: "utf8", stdio: "pipe" });
    } catch (error) {
      console.error(
        `::error::Cannot compare migrations against ${base}. ${error.stderr?.trim() || error.message}`,
      );
      process.exit(1);
    }
  };
  // A rename removes the original migration and introduces a new one, regardless of similarity.
  const diff = git(
    "diff",
    "--no-renames",
    "--name-status",
    "-z",
    base,
    "HEAD",
    "--",
    "migrations/*.sql",
  ).split("\0");
  const added = [];
  const files = new Map();
  const history = [];
  for (let i = 0; i < diff.length - 1; i += 2) {
    const status = diff[i];
    const file = diff[i + 1];
    if (status !== "A" && status !== "M") {
      history.push(
        `${file}: do not remove or rename a migration on main. Restore it and add a new migration.`,
      );
      continue;
    }
    const sql = git("cat-file", "blob", `HEAD:${file}`);
    if (status === "A") {
      added.push(file);
    } else {
      const before = git("cat-file", "blob", `${base}:${file}`);
      if (isDeepStrictEqual(sqlTokens(before), sqlTokens(sql))) continue;
      history.push(
        `${file}: only comments may change in a migration on main. Restore the SQL and add a new migration.`,
      );
    }
    files.set(file, sql);
  }
  // Old migrations still have the row, so only a new file is told to drop it.
  const counted = versionRows(added, (file) => files.get(file));
  const found = problems([...files.keys()], (file) => files.get(file));
  const errors = [...history, ...counted, ...found];
  for (const line of errors) {
    console.error(`::error file=${line.split(":")[0]}::${line}`);
  }
  if (found.length > 0) {
    console.error(
      "These migrations are not rollback-safe: a rollback never undoes a migration, and a deploy ships everything on main.\n" +
        "Ship the expand step now (add the new column or table, keep the old one working) and the contract step in a later release.\n" +
        "In a new migration, add a `-- contract: <what, and the release that stopped using it>` line only after that release is deployed.",
    );
  }
  if (errors.length > 0) process.exit(1);
  const count = (diff.length - 1) / 2;
  console.log(
    `Checked ${count} new or changed migration${count === 1 ? "" : "s"}: existing SQL unchanged, new migrations expand-only or marked contract with no schema_version row.`,
  );
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) main();
