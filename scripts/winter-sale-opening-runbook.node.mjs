import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const runbookPath = resolve(root, "docs/winter-sale-opening-runbook.md");
const runbook = readFileSync(runbookPath, "utf8");
const packageScripts = JSON.parse(readFileSync(resolve(root, "package.json"), "utf8")).scripts;

const SECTIONS = [
  "## Before 18:00 UTC",
  "## 18:07 UTC opening slot",
  "## 18:30 UTC opening confirmation",
  "## 20:02 UTC route outcomes",
  "## 20:30 UTC canary cadence",
  "## After midnight UTC",
  "## Rollback: close the calendar (`SALE_CALENDAR=off`)",
  "## Dry-run receipts",
];

const slug = (heading) => heading.toLowerCase().replace(/[^\p{L}\p{N}_\s-]/gu, "").trim().replace(/\s/g, "-");
const anchors = (markdown) => new Set([...markdown.matchAll(/^#{1,6} +(.+)$/gm)].map((match) => slug(match[1])));

test("lists every opening time in order", () => {
  const positions = SECTIONS.map((section) => runbook.indexOf(section));
  assert.ok(positions.every((position) => position >= 0), `missing section in ${positions}`);
  assert.deepEqual([...positions].sort((a, b) => a - b), positions);
});

test("every script, test file and npm script named in the runbook exists", () => {
  const files = new Set([...runbook.matchAll(/\b((?:scripts|test|docs|src)\/[\w./-]+\.(?:mjs|ts|sh|md))\b/g)].map((match) => match[1]));
  for (const required of [
    "scripts/check-sale-opening.mjs", "scripts/smoke-winter-sale.ts", "scripts/read-winter-sale-route-outcomes.mjs",
    "scripts/read-winter-sale-visits.mjs", "test/winter-sale-smoke.test.ts", "test/steam-sale-opening.test.ts",
    "test/sale-calendar.test.ts",
  ]) assert.ok(files.has(required), `${required} is not named in the runbook`);
  for (const file of files) assert.ok(existsSync(resolve(root, file)), `${file} no longer exists`);
  for (const [, name] of runbook.matchAll(/npm run ([\w:-]+)/g)) assert.ok(name in packageScripts, `npm script ${name} no longer exists`);
});

test("links resolve to files and headings", () => {
  for (const [, target, anchor] of runbook.matchAll(/\]\((\.\/[^)#]+\.md)(?:#([^)]+))?\)/g)) {
    const path = resolve(root, "docs", target);
    assert.ok(existsSync(path), `${target} no longer exists`);
    if (anchor) assert.ok(anchors(readFileSync(path, "utf8")).has(anchor), `${target}#${anchor} no longer exists`);
  }
});

test("each numbered step has a command or a named owner row, an expected value and a receipt", () => {
  const timeline = runbook.slice(0, runbook.indexOf("## Rollback"));
  const steps = [...timeline.matchAll(/^\| (\d+) \|(.*)$/gm)];
  assert.deepEqual(steps.map((step) => Number(step[1])), Array.from({ length: steps.length }, (_, index) => index + 1));
  assert.ok(steps.length >= 17);
  for (const [, number, rest] of steps) {
    const cells = rest.split(/ \| /).map((cell) => cell.trim().replace(/\|$/, "").trim());
    assert.ok(cells.length >= 4 && cells.every(Boolean), `step ${number} needs command, expected, pass/fail and receipt`);
    assert.match(cells.at(-1), /`/, `step ${number} needs a receipt path`);
  }
});

test("documents the rollback switch with its verification and restore", () => {
  assert.match(runbook, /gh variable set SALE_CALENDAR --env production --body off -R TogetherWeOwn\/game-data-api/);
  assert.match(runbook, /--body on/);
  assert.match(runbook, /sale_calendar_unavailable/);
});

test("the summary table of dry-run receipts names an exit code for every row", () => {
  const section = runbook.slice(runbook.indexOf("## Dry-run receipts"), runbook.indexOf("Not run today"));
  const rows = [...section.matchAll(/^\| (?!Step|---)[^|]+\|[^|]+\| `(\d)` \|/gm)];
  assert.ok(rows.length >= 14, `expected at least 14 dry-run rows, found ${rows.length}`);
});
