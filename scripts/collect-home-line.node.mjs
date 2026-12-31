import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, stat, utimes } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const collector = fileURLToPath(new URL("./collect-home-line.mjs", import.meta.url));

async function collectCanary(t, canaryReply) {
  const temp = await mkdtemp(join(tmpdir(), "gda-collector-test-"));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const server = createServer(async (request, response) => {
    let text = "";
    for await (const chunk of request) text += chunk;
    const { type } = JSON.parse(text);
    response.end(JSON.stringify(type === "due" ? { canary: { ticket: "t" } } : canaryReply));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const run = await new Promise((resolve) => {
    execFile(
      process.execPath,
      [collector, "gmg"],
      {
        env: {
          PATH: process.env.PATH,
          TMPDIR: temp,
          HOME: temp,
          GDA_INGEST_URL: `http://127.0.0.1:${server.address().port}`,
          GDA_INGEST_KEY: "fake-key",
          PAGE_READ: "/bin/false",
        },
      },
      (error, stdout, stderr) => resolve({ code: error?.code ?? 0, stdout, stderr }),
    );
  });
  const summary = run.stdout
    .split("\n")
    .filter((line) => line.includes('"collector_run"'))
    .map((line) => JSON.parse(line))
    .at(-1);
  return { ...run, summary };
}

test("the run log counts canary failures by fixed code, without the store text they quote", async (t) => {
  const failures = [
    '2 rejected: unusable url "/games/fake-game/?session=FAKE"',
    '1 rejected: unusable url "/games/fake-game/?region=FAKE"',
    "only 3 priced products in the canary slice",
    'no product page validated (fake-game: page priced in "FAKE")',
    ...new Array(6).fill("fake-game: listing 1999/999, product 1999/1499"),
    "fake-game: Zapagames listing and product prices disagree",
    "http_403",
    "FAKE_UNKNOWN",
    "FAKE text with only 3 prices that disagree",
  ];
  const { code, stdout, stderr, summary } = await collectCanary(t, {
    passed: false,
    enabledAt: null,
    failures,
  });
  assert.deepEqual(summary.canary, {
    passed: false,
    failures: {
      rejected_offers: 2,
      too_few_products: 1,
      product_page: 1,
      price_mismatch: 7,
      read_failed: 1,
      other: 2,
    },
    enabledAt: null,
  });
  assert.equal(
    Object.values(summary.canary.failures).reduce((sum, count) => sum + count),
    failures.length,
  );
  assert.doesNotMatch(stdout + stderr, /fake|session|1999/i);
  assert.equal(summary.failures, 1);
  assert.equal(code, 1);
});

test("a passing canary still logs its gate and exits 0", async (t) => {
  const { code, summary } = await collectCanary(t, {
    passed: true,
    enabledAt: 1_765_000_000_000,
    failures: [],
  });
  assert.deepEqual(summary.canary, { passed: true, failures: {}, enabledAt: 1_765_000_000_000 });
  assert.equal(summary.failures, 0);
  assert.equal(code, 0);
});

test("a canary read with no store answer is logged by its fixed code", async (t) => {
  const { code, summary } = await collectCanary(t, {
    need: { key: "fake-key", url: "https://not-a-store.invalid/" },
  });
  assert.deepEqual(summary.canary, { passed: false, failures: { no_store_answer: 1 } });
  assert.deepEqual(summary.homeReadsByDay, {});
  assert.equal(code, 1);
});

test("collectors with different temporary and XDG state directories share an aged lock until process exit", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "gda-collector-lock-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const tmp = [join(root, "first"), join(root, "second")];
  await Promise.all(tmp.map((path) => mkdir(path)));

  let calls = 0;
  let receivedFirst;
  const firstRequest = new Promise((resolve) => {
    receivedFirst = resolve;
  });
  const server = createServer((_request, response) => {
    calls += 1;
    if (calls === 1) receivedFirst();
    else response.end("{}");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  function collect(temp) {
    let child;
    const result = new Promise((resolve) => {
      child = execFile(
        process.execPath,
        [collector, "gmg"],
        {
          env: {
            PATH: process.env.PATH,
            TMPDIR: temp,
            HOME: root,
            XDG_STATE_HOME: temp,
            GDA_INGEST_URL: `http://127.0.0.1:${server.address().port}`,
            GDA_INGEST_KEY: "fake-key",
            PAGE_READ: "/bin/false",
          },
        },
        (error, stdout, stderr) =>
          resolve({ code: error?.code ?? 0, signal: error?.signal, stdout, stderr }),
      );
    });
    t.after(() => child.kill());
    return { child, result };
  }

  const first = collect(tmp[0]);
  await Promise.race([
    firstRequest,
    first.result.then(({ stderr }) => assert.fail(`First collector exited early: ${stderr}`)),
  ]);
  const file = join(root, ".local", "state", "game-data-api", "gda-collector-gmg.lock");
  const aged = new Date(Date.now() - 4 * 3_600_000);
  await utimes(file, aged, aged);
  const before = await stat(file);
  const second = await collect(tmp[1]).result;
  assert.equal(second.code, 2);
  assert.match(second.stderr, /another gmg collector run is in progress/);
  assert.equal(calls, 1);
  assert.equal((await stat(file)).ino, before.ino);

  first.child.kill("SIGKILL");
  assert.equal((await first.result).signal, "SIGKILL");
  assert.equal((await collect(tmp[1]).result).code, 0);
  assert.equal(calls, 2);
  assert.equal((await stat(file)).ino, before.ino);
});
