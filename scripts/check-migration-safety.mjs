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

// A trigger ends at the tokens "; END ;". An END in a CASE expression
// can precede a step's semicolon, but cannot follow one.
const triggerStates = {
  start: { CREATE: "create", EXPLAIN: "explain" },
  explain: { CREATE: "create", QUERY: "explainQuery" },
  explainQuery: { PLAN: "explainPlan" },
  explainPlan: { CREATE: "create" },
  create: { TEMP: "createTemp", TEMPORARY: "createTemp", TRIGGER: "trigger" },
  createTemp: { TRIGGER: "trigger" },
  trigger: { ";": "triggerStep" },
  triggerStep: { ";": "triggerStep", END: "triggerEnd" },
};

// SQLite can use expression text as a column name and comments in a declared
// type can change its affinity. Preserve each statement verbatim, including
// semicolons. Only skip documentation before the next statement.
function historicalSql(sql) {
  if (sql.includes("\0")) return null;
  const word = /[:@$#][\w$:\u0080-\uffff]+\(?|[\w\u0080-\uffff][\w$\u0080-\uffff]*/y;
  let result = "";
  let start = -1;
  let state = "start";
  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i];
    if (ch === "-" && sql[i + 1] === "-") {
      const end = sql.indexOf("\n", i + 2);
      i = end === -1 ? sql.length : end;
    } else if (ch === "/" && sql[i + 1] === "*") {
      const end = sql.indexOf("*/", i + 2);
      if (end === -1) return null;
      i = end + 1;
    } else if (!/[ \t\r\n\f]/.test(ch)) {
      if (start === -1) start = i;
      let token = ch;
      if (ch === "'" || ch === '"' || ch === "`" || ch === "[") {
        // Doubled quotes close one span and immediately open the next.
        i = sql.indexOf(ch === "[" ? "]" : ch, i + 1);
        if (i === -1) return null;
      } else {
        word.lastIndex = i;
        const match = word.exec(sql);
        if (match) {
          // SQLite allows semicolons and comment markers inside parameter suffixes.
          if (match[0].endsWith("(")) return null;
          token = match[0].toUpperCase();
          i = word.lastIndex - 1;
        }
      }
      const inTrigger = state.startsWith("trigger");
      if (token === ";" && (!inTrigger || state === "triggerEnd")) {
        // A block comment can also separate DROP TABLE from its target.
        result += sql.slice(start, i + 1).replace(/^(DROP TABLE)\/\*.*?\*\//is, "$1 ");
        start = -1;
        state = "start";
      } else {
        state = triggerStates[state]?.[token] ?? (inTrigger ? "trigger" : "sql");
      }
    }
  }
  return start === -1 ? result : result + sql.slice(start);
}

function main() {
  const base = process.argv[2] ?? "HEAD^1";
  const git = (...args) => {
    try {
      const bytes = execFileSync("git", args, { maxBuffer: 16 * 1024 * 1024, stdio: "pipe" });
      return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch (error) {
      console.error(
        `::error::Cannot compare migrations against ${base}. ${error.stderr?.toString().trim() || error.message}`,
      );
      process.exit(1);
    }
  };
  // A rename removes the original migration and introduces a new one, regardless of similarity.
  const diff = git(
    "diff",
    "--no-renames",
    "--raw",
    "-z",
    `${base}^{commit}`,
    "HEAD",
    "--",
    "migrations/*.sql",
  ).split("\0");
  const added = [];
  const files = new Map();
  const history = [];
  for (let i = 0; i < diff.length - 1; i += 2) {
    const [, newMode, , , status] = diff[i].split(" ");
    const file = diff[i + 1];
    if (status !== "A" && status !== "M") {
      history.push(
        `${file}: do not remove or rename a migration on main. Restore it and add a new migration.`,
      );
      continue;
    }
    if (newMode !== "100644" && newMode !== "100755") {
      history.push(
        `${file}: migrations must be regular files, not symlinks or special entries (mode ${newMode}).`,
      );
      continue;
    }
    const sql = git("cat-file", "blob", `HEAD:${file}`);
    const text = historicalSql(sql);
    if (text === null) {
      history.push(
        `${file}: check for an unterminated comment or quote, NUL or a parameter suffix.`,
      );
    }
    if (status === "A") {
      added.push(file);
    } else if (text !== null) {
      const before = git("cat-file", "blob", `${base}:${file}`);
      if (historicalSql(before) === text) continue;
      history.push(
        `${file}: keep SQL intact on main, including whitespace and comments within statements. Restore the SQL and add a new migration.`,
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
