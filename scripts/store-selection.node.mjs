import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { ESLint } from "eslint";
import legacy from "./store-selection.json" with { type: "json" };

const eslint = new ESLint();
async function lint(code, filePath = "src/stores/example/parse.ts") {
  const [result] = await eslint.lintText(code, { filePath });
  assert.equal(result.fatalErrorCount, 0);
  return result.messages.filter((m) => m.ruleId === "stores/select-by-identity");
}

test("store selection errors point to the identity check", async () => {
  for (const code of [
    "return cards?.[0]",
    "return models.at(0)",
    "return offers.find(o => o.status === 'priced')",
    "return variants.find(v => v.option1 === country)",
    "let schema; for (const data of models) if (data['@type'] === 'Product') schema = data",
    "for (const item of data) shown.set(item.sku, item.final_price)",
    "items.forEach(item => { byId[item.id] = item })",
  ]) {
    const errors = await lint(`function parse() { ${code} }`);
    assert.equal(errors.length, 1, code);
    assert.match(errors[0].message, /selectByIdentity/);
  }
});

test("store parsers can accumulate rows and read a regex match", async () => {
  const code = `
    for (const card of cards) {
      let title;
      if (card.title) title = card.title;
      rows.push({ id: card.id, title });
    }
    const match = /abc/.exec(text);
    const result = selectByIdentity(rows, match?.[0], row => row.id);
  `;
  assert.deepEqual(await lint(code), []);
});

test("removing a legacy selection requires removing its exception", async () => {
  const [file] = Object.keys(legacy);
  if (!file) return;
  const messages = await lint("export {};", file);
  assert.equal(messages.length, legacy[file].length);
  assert.ok(messages.every((m) => m.messageId === "stale"));
});

test("a listed place stays accepted when ESLint starts in another folder", async () => {
  const [file] = Object.keys(legacy);
  if (!file) return;
  const inSource = new ESLint({ cwd: fileURLToPath(new URL("../src", import.meta.url)) });
  const [result] = await inSource.lintFiles([
    fileURLToPath(new URL("../" + file, import.meta.url)),
  ]);
  assert.deepEqual(result.messages, []);
});
