import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { promisify } from "node:util";

const exec = promisify(execFile);

async function checkWalk(work, cursors, respond, checkOutput) {
  const requests = [];
  const server = createServer((req, res) => {
    requests.push(new URL(req.url, "http://localhost"));
    respond(res, requests.length);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const run = exec(process.execPath, ["deals.mts"], {
      cwd: work,
      env: {
        ...process.env,
        GDA_KEY: "fixture-key",
        GDA_URL: `http://127.0.0.1:${server.address().port}`,
      },
      timeout: 10_000,
    });
    await checkOutput(run);
    assert.deepEqual(
      requests.map((url) => url.searchParams.get("cursor")),
      cursors,
    );
    for (const url of requests) {
      assert.equal(url.pathname, "/v1/deals");
      url.searchParams.delete("cursor");
      assert.deepEqual(Object.fromEntries(url.searchParams), {
        store: "steam",
        region: "us",
        currency: "USD",
        sort: "discount",
        min_discount: "50",
        limit: "100",
      });
    }
  } finally {
    server.close();
    server.closeAllConnections();
  }
}

export async function verifyDealsExample(work) {
  const offer = { store: "steam", productId: "1245620" };
  await checkWalk(
    work,
    [null, "empty-page-cursor", "short-page-cursor"],
    (res, n) => {
      const pages = [
        { items: [], next: "empty-page-cursor" },
        { items: [offer], next: "short-page-cursor" },
        { items: [], next: null },
      ];
      res.writeHead(200, { "Content-Type": "application/json", "X-Request-Id": `page-${n}` });
      res.end(JSON.stringify({ sort: "discount", ...pages[n - 1] }));
    },
    async (run) => {
      const { stdout, stderr } = await run;
      assert.deepEqual(JSON.parse(stdout), offer);
      assert.match(stderr, /Page 1: 0 deals, request ID page-1/);
      assert.match(stderr, /Deals requests attempted: 3/);
    },
  );

  await checkWalk(
    work,
    [null],
    (res) => {
      res.writeHead(429, {
        "Content-Type": "application/json",
        "X-Request-Id": "limited",
        "Retry-After": "30",
      });
      res.end(JSON.stringify({ error: { code: "rate_limited", message: "Too many requests" } }));
    },
    async (run) => {
      await assert.rejects(run, (error) => {
        assert.equal(error.code, 1);
        assert.match(error.stderr, /request ID limited/);
        assert.match(error.stderr, /Retry-After: 30\. If retrying, wait until \S+Z/);
        assert.match(error.stderr, /Deals requests attempted: 1/);
        return true;
      });
    },
  );

  let markPending;
  const pendingRequest = new Promise((resolve) => {
    markPending = resolve;
  });
  await checkWalk(
    work,
    [null],
    () => markPending(),
    async (run) => {
      const cancelled = assert.rejects(run, (error) => {
        assert.equal(error.code, 130);
        assert.match(error.stderr, /Deals pagination cancelled/);
        assert.match(error.stderr, /Deals requests attempted: 1/);
        return true;
      });
      await Promise.race([pendingRequest, cancelled]);
      run.child.kill("SIGINT");
      await cancelled;
    },
  );
  console.log(
    "Installed deals example followed a 3-request walk through empty and short pages, surfaced a 429, and cancelled an in-flight request.",
  );
}
