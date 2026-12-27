import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fixture } from "./git-hooks-fixture.mjs";

test("the staged parser must handle missing answers and retire obsolete defaults", (t) => {
  const f = fixture(t);
  const parser = "src/stores/example/parse.ts";
  const file = join(f.clone, parser);
  mkdirSync(dirname(file), { recursive: true });
  const check = () => f.run(["bash", ".githooks/pre-commit"]);
  const fixed = "export const rows = (body) => readProvider(body.data, parseRows);\n";
  writeFileSync(file, "export const rows = (body) => body.data ?? [];\n");
  f.git("add", parser);
  writeFileSync(file, fixed);
  const added = check();
  assert.notEqual(added.status, 0, added.output);
  assert.match(added.output, /Use readProvider\(\)/);

  const list = "scripts/provider-defaults.json";
  writeFileSync(join(f.clone, list), `{ "${parser}": ["rows: body.data ?? []"] }\n`);
  f.git("add", list);
  f.ok(["bash", ".githooks/pre-commit"]);
  f.git("add", parser);
  const stale = check();
  assert.notEqual(stale.status, 0, stale.output);
  assert.match(stale.output, /Remove the obsolete entry/);
  writeFileSync(join(f.clone, list), "{}\n");
  f.git("add", list);
  f.ok(["bash", ".githooks/pre-commit"]);
});

test("a listed place stays accepted when ESLint starts in another folder", (t) => {
  const f = fixture(t);
  const parser = "src/stores/example/parse.ts";
  mkdirSync(dirname(join(f.clone, parser)), { recursive: true });
  writeFileSync(join(f.clone, parser), "export const rows = (body) => body.data ?? [];\n");
  writeFileSync(
    join(f.clone, "scripts/provider-defaults.json"),
    `{ "${parser}": ["rows: body.data ?? []"] }\n`,
  );
  const eslint = join(f.clone, "node_modules/.bin/eslint");
  f.ok([eslint, parser]);
  f.ok([eslint, "stores/example/parse.ts"], { cwd: join(f.clone, "src") });
});
