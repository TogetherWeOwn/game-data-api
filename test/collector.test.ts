import { describe, expect, it, vi } from "vitest";
import {
  allowedHost,
  pageReadAnswer,
  pageReadMoved,
  readSpaced,
  storeAnswer,
} from "../scripts/collector-lib.mjs";
import { checkStoreHealth } from "../scripts/check-store-health.mjs";

describe("store health monitor", () => {
  it("alerts once for an outage and again after the store recovers", async () => {
    const notifyStale = vi.fn();
    const notifyFailure = vi.fn();
    const prices = {
      steam: { price_freshness: "stale", canary: null },
      epic: { price_freshness: "pending", canary: null },
    };
    const check = (state: { stale: string[]; failures: number }) =>
      checkStoreHealth(state, async () => prices, notifyStale, notifyFailure);
    const first = await check({ stale: [], failures: 0 });
    const repeat = await check(first.state);
    const incident = { stale: ["steam"], failingCanaries: [] };
    expect(notifyStale.mock.calls).toEqual([[incident]]);
    prices.steam.price_freshness = "fresh";
    const recovered = await check(repeat.state);
    expect(recovered.state.stale).toEqual([]);
    prices.steam.price_freshness = "stale";
    await check(recovered.state);
    expect(notifyStale.mock.calls).toEqual([[incident], [incident]]);
    expect(notifyFailure).not.toHaveBeenCalled();
  });

  it("retries failed delivery and alerts once when health stays unavailable", async () => {
    const notifyStale = vi.fn().mockRejectedValueOnce(new Error("delivery down"));
    const notifyFailure = vi.fn().mockRejectedValueOnce(new Error("delivery down"));
    const prices = { steam: { price_freshness: "stale", canary: null } };
    const check = (state: { stale: string[]; failures: number }) =>
      checkStoreHealth(state, async () => prices, notifyStale, notifyFailure);
    const failed = await check({ stale: [], failures: 0 });
    expect(failed).toEqual({ state: { stale: [], failures: 1 }, failed: true });
    const delivered = await check(failed.state);
    expect(delivered).toEqual({
      state: { stale: ["steam"], failingCanaries: [], failures: 0 },
      failed: false,
    });
    prices.steam.price_freshness = "unknown";
    let result = delivered;
    for (let attempt = 0; attempt < 6; attempt += 1) result = await check(result.state);
    expect(result).toEqual({
      state: { stale: ["steam"], failingCanaries: [], failures: 4 },
      failed: true,
    });
    expect(notifyFailure).toHaveBeenCalledTimes(2);
    expect(notifyStale).toHaveBeenCalledTimes(2);
    prices.steam.price_freshness = "fresh";
    expect(await check(result.state)).toEqual({
      state: { stale: [], failingCanaries: [], failures: 0 },
      failed: false,
    });
  });

  it("alerts on canary failure even without a freshness snapshot and re-arms on recovery", async () => {
    const notify = vi.fn().mockRejectedValueOnce(new Error("delivery down"));
    const notifyFailure = vi.fn();
    const prices = {
      steam: { price_freshness: "unknown", canary: { status: "failing" } },
      gog: { price_freshness: "pending", canary: { status: "pending" } },
    };
    const check = (state: { stale: string[]; failures: number; failingCanaries?: string[] }) =>
      checkStoreHealth(state, async () => prices, notify, notifyFailure);
    const first = await check({ stale: [], failures: 0 });
    expect(first.state.failingCanaries).toBeUndefined();
    const delivered = await check(first.state);
    const repeat = await check(delivered.state);
    expect(repeat.state.failingCanaries).toEqual(["steam"]);
    const incident = { stale: [], failingCanaries: ["steam"] };
    expect(notify.mock.calls).toEqual([[incident], [incident]]);
    prices.steam.price_freshness = "fresh";
    prices.steam.canary.status = "passing";
    const recovered = await check(repeat.state);
    expect(recovered.state.failingCanaries).toEqual([]);
    prices.steam.canary.status = "failing";
    await check(recovered.state);
    expect(notify.mock.calls).toEqual([[incident], [incident], [incident]]);
  });
});

describe("collector: page-read answers", () => {
  it("unwraps the JSON viewer page and keeps the store status", () => {
    const stdout = '<html><body><pre>{"a":"x &amp; y"}</pre></body></html>';
    expect(pageReadAnswer(false, stdout, "[page-read] ok tier=home status=200")).toEqual({
      status: 200,
      body: '{"a":"x & y"}',
    });
  });

  it("relays a store's HTML page whole, even with a <pre> in it (Battle.net shop pages)", () => {
    const html =
      '<!DOCTYPE html><html><body><pre>not json</pre><script>self.__next_f.push([1,"x"])</script></body></html>';
    const embedded =
      '<html><body><main><p>a</p><pre>{"a":1}</pre><script>self.__next_f.push([1,"x"])</script></main></body></html>';
    const preFirst =
      '<html><body><pre>{"a":1}</pre><script>self.__next_f.push([1,"x"])</script></body></html>';
    for (const body of [html, embedded, preFirst]) {
      expect(pageReadAnswer(false, body, "[page-read] ok tier=home status=200")).toEqual({
        status: 200,
        body,
      });
    }
  });

  it("relays page-read's block verdict as a block, whatever the HTTP status", () => {
    expect(
      pageReadAnswer(true, "", "[page-read] FAILED tier=- status=0 :: home: blocked (HTTP 429)"),
    ).toEqual({ status: 429, body: "" });
    expect(
      pageReadAnswer(true, "", "[page-read] FAILED tier=- status=0 :: home: blocked (HTTP 407)"),
    ).toEqual({ status: 403, body: "" });
    expect(
      pageReadAnswer(true, "", "[page-read] FAILED tier=- status=0 :: home: block/challenge page"),
    ).toEqual({ status: 403, body: "" });
    expect(
      pageReadAnswer(true, "", "[page-read] FAILED tier=- status=0 :: home: HTTP 404"),
    ).toEqual({ status: 404, body: "" });
  });

  it("relays nothing when page-read or the home line failed", () => {
    expect(
      pageReadAnswer(
        true,
        "",
        "[page-read] FAILED tier=- status=0 :: home: error: TimeoutError: tunnel",
      ),
    ).toBeNull();
    expect(pageReadAnswer(true, "", "")).toBeNull();
  });
});

describe("collector: read hosts", () => {
  const hosts = ["store.epicgames.com"];
  it("allows only https reads to the store's hosts", () => {
    expect(allowedHost("https://store.epicgames.com/graphql?x=1", hosts)).toBe(
      "store.epicgames.com",
    );
    expect(allowedHost("http://store.epicgames.com/graphql", hosts)).toBeNull();
    expect(allowedHost("https://evil.example/graphql", hosts)).toBeNull();
    expect(allowedHost("-rf", hosts)).toBeNull();
    expect(allowedHost("https://store.epicgames.com:8443/graphql", hosts)).toBeNull();
    expect(allowedHost("https://user:pw@store.epicgames.com/graphql", hosts)).toBeNull();
    expect(allowedHost("https://store.epicgames.com:443/graphql", hosts)).toBe(
      "store.epicgames.com",
    );
  });
});

describe("collector: redirects off the store's hosts", () => {
  const hosts = ["www.nuuvem.com"];
  const stub = (final: string) => ({
    stdout: "<html><body>somewhere else</body></html>",
    stderr: `[page-read] ok tier=home status=200 cached=False changed=True tried=home+ final=${final}\n`,
  });

  it("relays a read that stayed on the store's hosts", () => {
    const { stdout, stderr } = stub("https://www.nuuvem.com/us-en/catalog/page/2");
    expect(storeAnswer(false, stdout, stderr, hosts)).toEqual({
      answer: { status: 200, body: stdout },
      problem: null,
    });
  });

  it("relays a same-host login destination as a block and discards its body", () => {
    const { stdout, stderr } = stub("https://www.nuuvem.com/us-en/sign-in?return=%2Fcatalog");
    expect(storeAnswer(false, stdout, stderr, hosts)).toEqual({
      answer: { status: 403, body: "" },
      problem: "login_redirect",
    });
    const product = stub("https://www.nuuvem.com/catalog?next=%2Fsign-in");
    expect(storeAnswer(false, product.stdout, product.stderr, hosts).problem).toBeNull();
  });

  it("relays a read redirected to another site as a block, without its body", () => {
    for (const final of [
      "https://evil.example/x",
      "https://nuuvem.com.evil.example/",
      "http://www.nuuvem.com/downgraded",
    ]) {
      const { stdout, stderr } = stub(final);
      expect(storeAnswer(false, stdout, stderr, hosts)).toEqual({
        answer: { status: 403, body: "" },
        problem: "offsite_redirect",
      });
    }
  });

  it("judges by page-read's own summary line, never by text a store put on stderr before it", () => {
    const stderr =
      "warning final=https://www.nuuvem.com/\n[page-read] ok tier=home status=200 tried=home+ final=https://evil.example/\n";
    expect(storeAnswer(false, "<p>x</p>", stderr, hosts).problem).toBe("offsite_redirect");
  });

  it("judges an off-site read before page-read's verdict on it (an empty page there is a block)", () => {
    const empty =
      "[page-read] FAILED tier=- status=0 tried=home- final=https://evil.example/ :: home: empty page";
    expect(storeAnswer(true, "", empty, hosts)).toEqual({
      answer: { status: 403, body: "" },
      problem: "offsite_redirect",
    });
  });

  it("takes the status only from page-read's summary line", () => {
    const stderr =
      "debug status=404 here\n[page-read] ok tier=home status=200 tried=home+ final=https://www.nuuvem.com/\n";
    expect(storeAnswer(false, "<p>x</p>", stderr, hosts).answer).toEqual({
      status: 200,
      body: "<p>x</p>",
    });
  });

  it("relays nothing for a document cut off before its body, so the read is retried", () => {
    const { stderr } = stub("https://www.nuuvem.com/us-en/catalog/page/2");
    const cut =
      '<!DOCTYPE html><html lang="en"><head>\n<title>Deals</title>\n<script src="/bundles/site.min.js"></script></head></html>';
    expect(storeAnswer(false, cut, stderr, hosts)).toEqual({
      answer: null,
      problem: "truncated_document",
    });
    expect(storeAnswer(false, cut.replace("</html>", "</HTML \t>"), stderr, hosts)).toEqual({
      answer: null,
      problem: "truncated_document",
    });
    expect(
      storeAnswer(false, "<html><head></head><body class=x>ok</body></html>", stderr, hosts)
        .problem,
    ).toBeNull();
    // A complete document whose <body> tag is omitted still has content after its head.
    expect(
      storeAnswer(
        false,
        "<!doctype html><html><head><title>x</title></head><main>ok</main></html>",
        stderr,
        hosts,
      ).problem,
    ).toBeNull();
    const scripted = '<html><head><script>document.write("<body class=x>")</script></head></html>';
    expect(storeAnswer(false, scripted, stderr, hosts).problem).toBe("truncated_document");
    expect(
      storeAnswer(
        false,
        "<!doctype html><!-- build --><html><head><title>Deals</title></head></html>",
        stderr,
        hosts,
      ).problem,
    ).toBe("truncated_document");
    expect(
      storeAnswer(false, '<html><head></head><body><pre>{"a":1}</pre></body></html>', stderr, hosts)
        .answer,
    ).toEqual({ status: 200, body: '{"a":1}' });
  });

  it("scans long document prefixes and trailing whitespace without changing the collector verdict", () => {
    const { stderr } = stub("https://www.nuuvem.com/us-en/catalog/page/2");
    const comments = "<!-- catalog banner -->\n".repeat(12_000);
    const prefix = `\n${comments}<!DOCTYPE html>\n${comments}<HTML lang="en"><HEAD><title>Deals</title></HEAD>`;
    const trailing = " ".repeat(128_000);
    expect(storeAnswer(false, `${prefix}\n</HTML>${trailing}`, stderr, hosts)).toEqual({
      answer: null,
      problem: "truncated_document",
    });
    const complete = `${prefix}<main>Deals</main></HTML>${trailing}`;
    expect(storeAnswer(false, complete, stderr, hosts)).toEqual({
      answer: { status: 200, body: complete },
      problem: null,
    });
    const fragment = "<!-- unfinished comment <html><head></head>";
    expect(storeAnswer(false, fragment, stderr, hosts)).toEqual({
      answer: { status: 200, body: fragment },
      problem: null,
    });
  });

  it("relays nothing when page-read does not report the final URL", () => {
    expect(
      storeAnswer(false, "<p>x</p>", "[page-read] ok tier=home status=200 tried=home+", hosts),
    ).toEqual({ answer: null, problem: "final_url_missing" });
    expect(
      storeAnswer(
        false,
        "<p>x</p>",
        "[page-read] ok tier=home status=200 tried=home+ final=-",
        hosts,
      ).answer,
    ).toBeNull();
  });

  it("judges a failed read by where it ended, so another site's 404 is a block", () => {
    const offsite =
      "[page-read] FAILED tier=- status=0 cached=False changed=None tried=home- final=https://evil.example/gone :: home: HTTP 404";
    expect(storeAnswer(true, "", offsite, hosts)).toEqual({
      answer: { status: 403, body: "" },
      problem: "offsite_redirect",
    });
    const own =
      "[page-read] FAILED tier=- status=0 tried=home- final=https://www.nuuvem.com/gone :: home: HTTP 404";
    expect(storeAnswer(true, "", own, hosts)).toEqual({
      answer: { status: 404, body: "" },
      problem: null,
    });
    const spoof =
      "[page-read] FAILED tier=- status=0 tried=home- final=https://evil.example/ :: home: HTTP 404 final=https://www.nuuvem.com/";
    expect(storeAnswer(true, "", spoof, hosts).problem).toBe("offsite_redirect");
  });

  it("relays page-read's verdict on a failed read only for a document it reached on the store", () => {
    const blocked =
      "[page-read] FAILED tier=- status=0 tried=home- final=https://www.nuuvem.com/x :: home: blocked (HTTP 429)";
    expect(storeAnswer(true, "", blocked, hosts)).toEqual({
      answer: { status: 429, body: "" },
      problem: null,
    });
    expect(
      storeAnswer(
        true,
        "",
        "[page-read] FAILED tier=- status=0 tried=home- :: home: error: Boom: upstream said HTTP 404",
        hosts,
      ),
    ).toEqual({ answer: null, problem: "no_answer" });
    expect(
      storeAnswer(
        true,
        "",
        "[page-read] FAILED tier=- status=0 tried=home- final=https://www.nuuvem.com/x :: home: error: Boom: upstream said HTTP 404",
        hosts,
      ),
    ).toEqual({ answer: null, problem: "no_answer" });
    expect(
      storeAnswer(
        true,
        "",
        "[page-read] FAILED tier=- status=0 :: home: blocked (HTTP 429)",
        hosts,
      ),
    ).toEqual({ answer: null, problem: "no_answer" });
    expect(
      storeAnswer(
        true,
        "",
        "[page-read] FAILED tier=- status=0 :: home: error: TimeoutError",
        hosts,
      ),
    ).toEqual({ answer: null, problem: "no_answer" });
  });
});

describe("collector: page-read's final URL", () => {
  const asked = "https://www.gamebillet.com/hackgu";
  it("sees a redirect to another product", () => {
    expect(
      pageReadMoved(
        "[page-read] ok tier=home status=200 final=https://www.gamebillet.com/samurai-maiden",
        asked,
      ),
    ).toBe(true);
    expect(
      pageReadMoved("[page-read] ok tier=home status=200 final=https://www.gamebillet.com/", asked),
    ).toBe(true);
  });
  it("accepts the same page, a trailing slash aside", () => {
    expect(
      pageReadMoved(
        "[page-read] ok tier=home status=200 final=https://www.gamebillet.com/hackgu",
        asked,
      ),
    ).toBe(false);
    expect(
      pageReadMoved(
        "[page-read] ok tier=home status=200 final=https://www.gamebillet.com/hackgu/",
        asked,
      ),
    ).toBe(false);
  });
  it("never takes an unknown final URL, or one named outside page-read's summary line, for the page", () => {
    expect(pageReadMoved("[page-read] ok tier=home status=200", asked)).toBe(true);
    expect(pageReadMoved("[page-read] ok tier=home status=200 final=-", asked)).toBe(true);
    const diagnostic =
      "note: final=https://www.gamebillet.com/hackgu\n[page-read] ok tier=home status=200 final=https://www.gamebillet.com/samurai-maiden";
    expect(pageReadMoved(diagnostic, asked)).toBe(true);
    const verdict =
      "[page-read] ok tier=home status=200 final=https://www.gamebillet.com/samurai-maiden :: home: final=https://www.gamebillet.com/hackgu";
    expect(pageReadMoved(verdict, asked)).toBe(true);
  });
});

describe("collector: spaced read retries", () => {
  const answer = { status: 200, body: "<html>store</html>" };

  it("finishes each pause before retrying a read with no store answer", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    try {
      const readAt: number[] = [];
      const attempt = async () => {
        readAt.push(Date.now());
        return readAt.length === 3 ? answer : null;
      };
      const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
      const result = readSpaced(attempt, true, [7, 11, 23], sleep);
      const delivered = vi.fn();
      void result.then(delivered);

      await vi.advanceTimersByTimeAsync(6);
      expect(readAt).toEqual([0]);
      expect(delivered).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(readAt).toEqual([0, 7]);
      await vi.advanceTimersByTimeAsync(10);
      expect(readAt).toEqual([0, 7]);
      expect(delivered).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(readAt).toEqual([0, 7, 18]);
      await expect(result).resolves.toEqual({ status: 200, body: "<html>store</html>" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("tries again after each wait until the read has a store answer", async () => {
    const attempt = vi
      .fn()
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(answer);
    const sleep = vi.fn().mockResolvedValue(undefined);
    await expect(readSpaced(attempt, true, [20, 60, 120], sleep)).resolves.toBe(answer);
    expect(attempt).toHaveBeenCalledTimes(3);
    expect(sleep.mock.calls).toEqual([[20], [60]]);
  });

  it("gives up with no answer once every wait is spent", async () => {
    const attempt = vi.fn().mockResolvedValue(null);
    const sleep = vi.fn().mockResolvedValue(undefined);
    await expect(readSpaced(attempt, true, [20, 60, 120], sleep)).resolves.toBeNull();
    expect(attempt).toHaveBeenCalledTimes(4);
    expect(sleep).toHaveBeenCalledTimes(3);
  });

  it("returns a store's own block at once, without waiting", async () => {
    const block = { status: 403, body: "" };
    const attempt = vi.fn().mockResolvedValue(block);
    const sleep = vi.fn();
    await expect(readSpaced(attempt, true, [20, 60], sleep)).resolves.toBe(block);
    expect(attempt).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
  });

  it("reads an entry the collector never retries once", async () => {
    const attempt = vi.fn().mockResolvedValue(null);
    const sleep = vi.fn();
    await expect(readSpaced(attempt, false, [20, 60], sleep)).resolves.toBeNull();
    expect(attempt).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
  });
});
