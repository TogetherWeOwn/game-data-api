import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const collector = fileURLToPath(new URL("./collect-home-line.mjs", import.meta.url));

function accountHome(home) {
  return `--import=data:text/javascript,${encodeURIComponent(`
    import os from "node:os";
    import { syncBuiltinESMExports } from "node:module";
    const user = os.userInfo();
    os.userInfo = () => ({ ...user, homedir: ${JSON.stringify(home)} });
    syncBuiltinESMExports();
  `)}`;
}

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
      [accountHome(temp), collector, "gmg"],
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

test("collectors with different HOME, TMPDIR and XDG overrides share an aged lock until process exit", async (t) => {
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
        [accountHome(root), collector, "gmg"],
        {
          env: {
            PATH: process.env.PATH,
            TMPDIR: temp,
            HOME: temp,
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

test(
  "a page reader still holds the store lock after the collector PID is killed",
  { timeout: 10_000 },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), "gda-reader-lock-test-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const marker = join(root, "reader.pid");
    const reader = join(root, "page-read.cjs");
    await writeFile(
      reader,
      `#!/usr/bin/env node
    require("node:fs").writeFileSync(${JSON.stringify(marker)}, String(process.pid));
    setTimeout(() => {}, 120_000);
  `,
      { mode: 0o700 },
    );
    const preload = `--import=data:text/javascript,${encodeURIComponent(`
    import dns from "node:dns/promises";
    import { syncBuiltinESMExports } from "node:module";
    dns.lookup = async () => [{ address: "93.184.216.34" }];
    syncBuiltinESMExports();
    globalThis.fetch = async (_, options) => Response.json(JSON.parse(options.body).type === "due" && process.env.TEST_ALLOW_PAGES === "1"
      ? { pages: [{ ticket: "fixture", entry: { key: "gmg:hot:1", url: "https://www.greenmangaming.com/hot/" } }] }
      : {});
  `)}`;
    const collect = (pageRead = reader) => {
      const child = execFile(process.execPath, [accountHome(root), preload, collector, "gmg"], {
        env: {
          PATH: process.env.PATH,
          HOME: root,
          GDA_INGEST_URL: "https://ingest.test",
          GDA_INGEST_KEY: "fake-key",
          PAGE_READ: pageRead,
          TEST_ALLOW_PAGES: pageRead === reader ? "1" : "0",
        },
      });
      t.after(() => child.kill("SIGKILL"));
      return child;
    };
    const holder = collect();
    const holderExit = once(holder, "exit");
    let readerPid;
    for (let check = 0; check < 200; check += 1) {
      const value = await readFile(marker, "utf8").catch(() => "");
      if (value) {
        readerPid = Number(value);
        break;
      }
      await delay(10);
    }
    assert.ok(readerPid, "the synthetic page reader started");
    t.after(() => {
      try {
        process.kill(readerPid, "SIGKILL");
      } catch (error) {
        if (error.code !== "ESRCH") throw error;
      }
    });
    holder.kill("SIGKILL");
    assert.deepEqual(await holderExit, [null, "SIGKILL"]);
    // Use a harmless immediate child for the contender so a failed assertion leaves no long-lived reader.
    const contender = collect("/bin/true");
    const [code] = await once(contender, "exit");
    assert.equal(code, 2);
    assert.equal(await readFile(marker, "utf8"), String(readerPid));
    process.kill(readerPid, "SIGKILL");
  },
);
