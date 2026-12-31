import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { setTimeout } from "node:timers/promises";
import { promisify } from "node:util";
import { createTestHarness } from "wrangler";

const exec = promisify(execFile);
const token = "local-mapping-test-only";
const gameId = (id) => `00000000-0000-4000-8000-${String(id).padStart(12, "0")}`;

test("the published mapping importer matches Starter batches and retains its previous snapshot on failure", async (t) => {
  const server = createTestHarness({
    workers: [
      {
        configPath: "wrangler.jsonc",
        secrets: {
          ADMIN_TOKEN_SHA256: createHash("sha256").update(token).digest("hex"),
          IGDB_IMAGE_SIGNING_KEY: "ab".repeat(32),
        },
      },
    ],
  });
  t.after(() => server.close());
  await server.listen();
  const worker = server.getWorker();
  await worker.applyD1Migrations("DB");
  const { DB, DATA } = await worker.getEnv();
  await DB.batch([
    DB.prepare(`WITH RECURSIVE seq(n) AS (VALUES(8000) UNION ALL SELECT n + 1 FROM seq WHERE n < 8246)
      INSERT INTO games (id, slug, display_name, search_name, display_source)
      SELECT printf('00000000-0000-4000-8000-%012d', n), 'game-' || n, 'Game ' || n, 'game ' || n, 'steam' FROM seq`),
    DB.prepare(`INSERT INTO game_external_ids (provider, external_id, game_id)
      SELECT 'steam', substr(slug, 6), id FROM games`),
    DB.prepare(`INSERT INTO game_external_ids (provider, external_id, game_id)
      VALUES ('gog', '8000', ?), ('gamesporium', 'game®', ?)`).bind(gameId(8001), gameId(8000)),
    DB.prepare(`INSERT INTO games (id, slug, display_name, search_name, display_source, merged_into)
      VALUES (?, 'merged-game', 'Merged game', 'merged game', 'steam', ?)`).bind(
      gameId(9999),
      gameId(8000),
    ),
    DB.prepare(
      "INSERT INTO game_external_ids (provider, external_id, game_id) VALUES ('steam', '9999', ?)",
    ).bind(gameId(9999)),
  ]);

  const counts = new Map();
  const count = (key) => counts.get(key) ?? 0;
  const request = (path, key, init) => {
    counts.set(key, count(key) + 1);
    return server.fetch(path, {
      ...init,
      headers: { Authorization: `Bearer ${key}`, ...init?.headers },
    });
  };
  async function createKey(plan) {
    const response = await request("/v1/admin/accounts", token, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: `Mapping proof ${plan}`, plan }),
    });
    assert.equal(response.status, 201);
    return (await response.json()).key.secret;
  }
  const starter = await createKey("starter");
  const pro = await createKey("pro");
  const exportPath = "/v1/exports/mappings";
  const denied = await request(exportPath, starter);
  assert.equal(denied.status, 403);
  assert.equal((await denied.json()).error.code, "entitlement_required");
  const preparing = await request(exportPath, pro);
  assert.equal(preparing.status, 202);
  await preparing.json();
  for (let attempt = 0; attempt < 100; attempt++) {
    if (await DATA.head("exports/v1/latest/mappings")) break;
    await setTimeout(100);
  }

  const proBefore = count(pro);
  const link = await request(exportPath, pro);
  assert.equal(link.status, 200);
  const manifest = await link.json();
  assert.equal(manifest.rows, 250);
  const url = new URL(manifest.download_url);
  const download = await request(url.pathname + url.search, pro);
  assert.equal(download.status, 200);
  const file = Buffer.from(await download.arrayBuffer());
  const proRequests = count(pro) - proBefore;
  assert.equal(proRequests, 2);

  const response = await server.fetch("/docs/coverage");
  assert.equal(response.status, 200);
  const page = await response.text();
  const encoded = page.match(
    /aria-labelledby="mapping-import-script" tabindex="0"><code>([\s\S]+?)<\/code>/,
  )?.[1];
  assert.ok(encoded, "The coverage page must contain the runnable importer");
  const entities = { amp: "&", lt: "<", gt: ">", quot: '"', "#39": "'" };
  const source = encoded.replace(/&(amp|lt|gt|quot|#39);/g, (_, entity) => entities[entity]);
  const dir = await mkdtemp(join(tmpdir(), "gda-mapping-import-"));
  let db;
  t.after(async () => {
    db?.close();
    await rm(dir, { recursive: true, force: true });
  });
  const script = join(dir, "import-mappings.mjs");
  const metadata = join(dir, "mappings-link.json");
  const data = join(dir, "mappings.ndjson");
  const index = join(dir, "mappings.sqlite");
  await Promise.all([
    writeFile(script, source),
    writeFile(metadata, JSON.stringify(manifest)),
    writeFile(data, file),
  ]);
  const runImport = () => exec(process.execPath, [script, metadata, data, index]);

  const old = new DatabaseSync(index);
  old.exec(`CREATE TABLE mappings (store TEXT NOT NULL, store_product_id TEXT NOT NULL, game_id TEXT NOT NULL,
    PRIMARY KEY (store, store_product_id)) STRICT, WITHOUT ROWID;
    INSERT INTO mappings VALUES ('steam', '9000', '${gameId(9000)}')`);
  old.close();
  const { stdout } = await runImport();
  const report = JSON.parse(stdout);
  assert.deepEqual(Object.keys(report), ["rows", "bytes", "as_of", "age_hours"]);
  assert.equal(report.rows, manifest.rows);
  assert.equal(report.bytes, manifest.bytes);
  assert.equal(report.as_of, manifest.as_of);
  assert.ok(report.age_hours >= 0 && report.age_hours < 1);

  db = new DatabaseSync(index, { readOnly: true });
  const lookup = db.prepare(
    "SELECT game_id FROM mappings WHERE store = ? AND store_product_id = ?",
  );
  const ids = [
    ...Array.from({ length: 246 }, (_, i) => ({
      provider: "steam",
      external_id: String(8000 + i),
    })),
    { provider: "gog", external_id: "8000" },
    { provider: "gamesporium", external_id: "game®" },
    { provider: "steam", external_id: "9999" },
    { provider: "steam", external_id: "9000" },
  ];
  const local = ids.map(
    ({ provider, external_id }) => lookup.get(provider, external_id)?.game_id ?? null,
  );
  assert.equal(local[0], gameId(8000));
  assert.deepEqual(local.slice(-4), [gameId(8001), gameId(8000), gameId(8000), null]);

  async function compare(inputs, expected) {
    const before = count(starter);
    const result = [];
    for (let offset = 0; offset < inputs.length; offset += 100) {
      const response = await request("/v1/games/mappings", starter, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ids: inputs.slice(offset, offset + 100) }),
      });
      assert.equal(response.status, 200);
      const { items } = await response.json();
      result.push(
        ...items.map(({ mapping, error }) => {
          if (!mapping) assert.equal(error, "game_not_found");
          return mapping?.id ?? null;
        }),
      );
    }
    assert.deepEqual(result, expected);
    return count(starter) - before;
  }
  const small = await compare(ids.slice(0, 20), local.slice(0, 20));
  const full = await compare(ids, local);
  assert.deepEqual([small, full], [1, 3]);
  assert.ok(
    page.includes(
      `<tr><th scope="row">20</th><td>${small}</td><td>${proRequests} for a fresh import</td></tr>`,
    ),
  );
  assert.ok(
    page.includes(
      `<tr><th scope="row">250</th><td>${full}</td><td>${proRequests} for a fresh import</td></tr>`,
    ),
  );
  const matched = local.filter(Boolean).length;
  assert.equal(matched, 249);
  assert.ok(page.includes(`${matched} mapped products`));
  assert.ok(page.includes("Store IDs attached to merged games use the surviving catalog ID."));
  assert.ok(page.includes(`one request (${Math.round((100 * (full - proRequests)) / full)}%)`));

  async function checkRejectedImport(content, overrides, error) {
    await Promise.all([
      writeFile(data, content),
      writeFile(metadata, JSON.stringify({ ...manifest, ...overrides })),
    ]);
    await assert.rejects(runImport(), error);
    assert.deepEqual(
      ids.map(({ provider, external_id }) => lookup.get(provider, external_id)?.game_id ?? null),
      local,
    );
  }
  const truncated = file.subarray(0, file.lastIndexOf(10, file.length - 2) + 1);
  await checkRejectedImport(truncated, {}, /Mapping export is incomplete/);
  const duplicate = Buffer.concat([file, file.subarray(0, file.indexOf(10) + 1)]);
  await checkRejectedImport(
    duplicate,
    { rows: manifest.rows + 1, bytes: duplicate.length },
    /UNIQUE constraint failed/,
  );
  const invalid = Buffer.concat([file, Buffer.from("{}\n")]);
  await checkRejectedImport(
    invalid,
    { rows: manifest.rows + 1, bytes: invalid.length },
    /Invalid mapping row 251/,
  );
  await checkRejectedImport(
    file,
    { status: "preparing" },
    /Expected the ready version 1 mapping export metadata/,
  );
  console.info(
    `Mapping proof: Starter ${small} request for 20 IDs and ${full} for 250. Pro ${proRequests} requests for ${manifest.rows} snapshot rows. Local lookups 0 requests.`,
  );
});
