import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import dns from "node:dns/promises";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { boardLookupUrl } from "../src/age-ratings/boards.ts";
import { STEAM_SALE_SOURCE } from "../src/prices/steam-sale-source.ts";
import { signedHeaders } from "./ingest-signature.mjs";
import { hostProblem, isPublicAddress } from "./public-host.mjs";

const INGEST = "https://ingest.test";
const PUBLIC = ["93.184.216.34"];
const PRIVATE_PAGE = "<html><body>private console</body></html>";

/**
 * Runs before the collector: every name resolves to ADDRESSES, or to the first alone when the lookup
 * does not ask for all, as in Node. Every fetch is logged, and the waits between retries are cut.
 */
const preload = `--import=data:text/javascript,${encodeURIComponent(`
  import dns from "node:dns/promises";
  import os from "node:os";
  import { appendFileSync } from "node:fs";
  import { syncBuiltinESMExports } from "node:module";
  const { TEST_ADDRESSES, TEST_LOG, TEST_REPLIES } = process.env;
  dns.lookup = async (name, options) => {
    const found = JSON.parse(TEST_ADDRESSES).map((address) => ({ address }));
    return options?.all ? found : found[0];
  };
  const user = os.userInfo();
  os.userInfo = () => ({ ...user, homedir: process.env.HOME });
  syncBuiltinESMExports();
  const { setTimeout } = globalThis;
  globalThis.setTimeout = (run, ms) => setTimeout(run, ms / 1000);
  globalThis.fetch = async (url, init) => {
    const own = String(url).startsWith("${INGEST}/");
    const body = own ? JSON.parse(init.body) : null;
    appendFileSync(TEST_LOG, JSON.stringify({ to: own ? "ingest" : String(url), body, headers: own && init.headers }) + "\\n");
    if (!own) return new Response("", { status: 503 });
    const reply = JSON.parse(TEST_REPLIES)[body.board ?? body.type];
    return Response.json(reply ?? {});
  };
`)}`;

/** Runs one collector against a fake page-read, and returns what left the machine and what was relayed. */
async function collect(t, args, { addresses, final, html = PRIVATE_PAGE, replies = {} }) {
  const temp = await mkdtemp(join(tmpdir(), "gda-public-host-"));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const log = join(temp, "log.jsonl");
  const pageRead = join(temp, "page-read");
  await writeFile(log, "");
  await writeFile(
    pageRead,
    `#!/bin/sh
for url; do :; done
echo "{\\"to\\":\\"$url\\",\\"browser\\":true}" >> '${log}'
echo '${html}'
echo "[page-read] ok tier=home status=200 final=${final ?? "$url"}" >&2
`,
    { mode: 0o755 },
  );
  const run = await new Promise((resolve) => {
    execFile(
      process.execPath,
      [fileURLToPath(new URL(args[0], import.meta.url)), ...args.slice(1)],
      {
        env: {
          PATH: process.env.PATH,
          HOME: temp,
          TMPDIR: temp,
          NODE_OPTIONS: preload,
          TEST_ADDRESSES: JSON.stringify(addresses),
          TEST_LOG: log,
          TEST_REPLIES: JSON.stringify(replies),
          GDA_INGEST_URL: INGEST,
          GDA_INGEST_KEY: "fake-key",
          GDA_INGEST_KEY_AGE_RATINGS: "fake-key",
          GDA_INGEST_KEY_STEAM_SALE_CALENDAR: "fake-key",
          PAGE_READ: pageRead,
        },
      },
      (error, stdout, stderr) => resolve({ code: error?.code ?? 0, stdout, stderr }),
    );
  });
  const sent = (await readFile(log, "utf8"))
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  return {
    ...run,
    reads: sent.filter(({ to }) => to !== "ingest").map(({ to }) => to),
    relayed: sent.filter(({ to }) => to === "ingest").map(({ body }) => body),
    headers: sent.filter(({ to }) => to === "ingest").map(({ headers }) => headers),
  };
}

const page = {
  ticket: "page-ticket",
  entry: { key: "gmg:hot:1", url: "https://www.greenmangaming.com/hot/" },
};
const homeLine = {
  due: { pages: [page] },
  page: { result: "blocked" },
};
const relayedPage = ({ relayed }) => relayed.find(({ type }) => type === "page");

for (const addresses of [
  ["127.0.0.1"],
  ["169.254.169.254"],
  [...PUBLIC, "10.0.0.5"],
  ["fd00:ec2::254"],
]) {
  test(`a store host at ${addresses.join(" and ")} is never read by the home-line collector`, async (t) => {
    const run = await collect(t, ["collect-home-line.mjs", "gmg"], {
      addresses,
      replies: homeLine,
    });
    assert.deepEqual(run.reads, []);
    assert.deepEqual(relayedPage(run), {
      type: "page",
      ticket: "page-ticket",
      status: 403,
      body: "",
    });
    assert.match(run.stderr, /"code":"private_address"/);
    assert.match(run.stdout, /"homeReadsByDay":\{\}/);
    assert.equal(run.code, 1);
  });
}

test("a store host that does not resolve is tried again, never read and never relayed", async (t) => {
  const run = await collect(t, ["collect-home-line.mjs", "gmg"], {
    addresses: [],
    replies: homeLine,
  });
  assert.deepEqual(run.reads, []);
  assert.equal(relayedPage(run), undefined);
  assert.equal(run.stderr.match(/"code":"host_unresolved"/g)?.length, 3);
  assert.equal(run.code, 1);
});

test("a store host with public addresses is read and relayed", async (t) => {
  const run = await collect(t, ["collect-home-line.mjs", "gmg"], {
    addresses: PUBLIC,
    replies: homeLine,
  });
  assert.deepEqual(run.reads, [page.entry.url]);
  assert.equal(relayedPage(run).status, 200);
  assert.match(relayedPage(run).body, /private console/);
});

test("a page the browser was redirected to off the store's host is never relayed", async (t) => {
  const run = await collect(t, ["collect-home-line.mjs", "gmg"], {
    addresses: PUBLIC,
    final: "http://127.0.0.1:8080/admin",
    replies: homeLine,
  });
  assert.deepEqual(relayedPage(run), {
    type: "page",
    ticket: "page-ticket",
    status: 403,
    body: "",
  });
  assert.match(run.stderr, /"code":"offsite_redirect"/);
  assert.doesNotMatch(JSON.stringify(run.relayed), /private console/);
});

const boardJob = (board) => ({
  job: {
    game_id: "fake-game",
    title: "Cyberpunk 2077",
    lease: "fake-lease",
    reason: "initial",
    board,
    url: boardLookupUrl(board, "Cyberpunk 2077"),
  },
});
const boards = { ESRB: boardJob("ESRB"), PEGI: boardJob("PEGI"), USK: boardJob("USK") };

test("a rating board at a private address is never read", async (t) => {
  const run = await collect(t, ["collect-board-ratings.mjs"], {
    addresses: ["192.168.1.1"],
    replies: boards,
  });
  assert.deepEqual(run.reads, []);
  assert.deepEqual(
    run.relayed.map(({ type }) => type),
    ["due", "due", "due"],
  );
  assert.equal(run.stderr.match(/"code":"private_address"/g)?.length, 3);
  assert.equal(run.code, 1);
});

test("a rating board with public addresses is read", async (t) => {
  const run = await collect(t, ["collect-board-ratings.mjs"], {
    addresses: PUBLIC,
    replies: boards,
  });
  assert.deepEqual(
    run.reads,
    Object.values(boards).map(({ job }) => job.url),
  );
});

test("the Steam sale calendar is read only from public addresses", async (t) => {
  const refused = await collect(t, ["collect-steam-sale-calendar.mjs"], { addresses: ["::1"] });
  assert.deepEqual([refused.reads, refused.relayed], [[], []]);
  assert.match(refused.stderr, /"code":"private_address"/);
  assert.equal(refused.code, 1);
  const read = await collect(t, ["collect-steam-sale-calendar.mjs"], { addresses: PUBLIC });
  assert.deepEqual(read.reads, [STEAM_SALE_SOURCE]);
});

test("private, loopback, link-local, metadata and special-purpose addresses are not public", () => {
  const refused = [
    ...["0.0.0.0", "10.255.255.255", "100.64.0.1", "100.100.100.200", "127.0.0.53"],
    ...["168.63.129.16", "169.254.169.254", "172.16.0.1", "172.31.255.255", "192.0.0.192"],
    ...["192.0.2.1", "192.88.99.1", "192.168.0.1", "198.18.0.1", "198.51.100.1", "203.0.113.1"],
    ...["224.0.0.1", "240.0.0.1", "255.255.255.255"],
    ...[
      "::",
      "::1",
      "::ffff:10.0.0.1",
      "::ffff:7f00:1",
      "64:ff9b::7f00:1",
      "fe80::1",
      "fe80::1%eth0",
    ],
    ...[
      "fd00:ec2::254",
      "fc00::1",
      "ff02::1",
      "2001::1",
      "2001:db8::1",
      "2002:7f00:1::",
      "3fff::1",
    ],
    ...["", "localhost", "127.1", "0x7f000001"],
  ];
  assert.deepEqual(refused.filter(isPublicAddress), []);
  const allowed = [
    ...["1.1.1.1", "9.255.255.255", "11.0.0.0", "100.63.255.255", "100.128.0.0", "126.255.255.255"],
    ...["168.63.129.15", "169.253.255.255", "172.15.255.255", "172.32.0.0", "192.167.255.255"],
    ...["198.17.255.255", "198.20.0.0", "223.255.255.255"],
    ...["2001:200::1", "2001:4860:4860::8888", "2606:4700::1111", "2a00:1450::1"],
  ];
  assert.deepEqual(
    allowed.filter((address) => !isPublicAddress(address)),
    [],
  );
});

test("a name with no address is not read, and is not called private", async (t) => {
  const answers = [Promise.reject(new Error("ENOTFOUND")), Promise.resolve([])];
  t.mock.method(dns, "lookup", () => answers.shift());
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  assert.equal(await hostProblem("store.test"), "host_unresolved");
  assert.equal(await hostProblem("store.test"), "host_unresolved");
});

test("every collector signs its requests for the ingest host", async (t) => {
  const runs = await Promise.all([
    collect(t, ["collect-home-line.mjs", "gmg"], { addresses: PUBLIC, replies: homeLine }),
    collect(t, ["collect-board-ratings.mjs"], { addresses: PUBLIC, replies: boards }),
    collect(t, ["collect-steam-sale-calendar.mjs"], {
      addresses: PUBLIC,
      html: `<div id="docMainContentArea"><div class="documentation_bbcode">
        <h2 class="bb_section">Seasonal Sales</h2>
        <h2 class="bb_subsection">Spring Sale 2027 | March 18, 2027 - March 25, 2027</h2>
      </div></div>`,
    }),
  ]);
  for (const [run, store] of [
    [runs[0], "gmg"],
    [runs[1], "age-ratings"],
    [runs[2], "steam-sale-calendar"],
  ]) {
    assert.ok(run.relayed.length > 0);
    for (const [index, body] of run.relayed.entries()) {
      const headers = run.headers[index];
      const url = `${INGEST}/v1/ingest/${store}`;
      const timestamp = headers["x-gda-timestamp"];
      assert.deepEqual(
        headers,
        signedHeaders("fake-key", new URL(url), store, timestamp, JSON.stringify(body)),
      );
    }
  }
});
