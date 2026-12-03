import { describe, expect, it } from "vitest";
import { fetchStoreBody, MAX_BODY_BYTES } from "../src/prices/refresh";
import { FetchFailure } from "../src/prices/types";

const failure = async (response: Response) => {
  try {
    await fetchStoreBody(async () => response, "https://store.steampowered.com/api/appdetails");
  } catch (error) {
    return error as FetchFailure;
  }
  throw new Error("expected a failure");
};

describe("fetchStoreBody", () => {
  it("treats redirects, throttling and server errors as blocks", async () => {
    for (const status of [302, 403, 429, 500, 503]) {
      const error = await failure(new Response("", { status, headers: status === 302 ? { Location: "https://example.com/" } : {} }));
      expect(error).toMatchObject({ signal: `http_${status}`, blocked: true });
    }
  });

  it("retries other statuses and refuses oversized or non-JSON bodies", async () => {
    expect(await failure(new Response("", { status: 404 }))).toMatchObject({ blocked: false });
    expect(await failure(new Response("x".repeat(MAX_BODY_BYTES + 1)))).toMatchObject({ signal: "body_too_large" });
    expect(await failure(new Response("<html>Access Denied</html>"))).toMatchObject({
      signal: "non_json_body",
      blocked: true,
    });
    // Valid JSON never holds raw C0 controls; a NUL-padded body would re-serialize at 6x its size.
    expect(await failure(new Response('{"ok":1}' + "\u0000".repeat(10)))).toMatchObject({ signal: "non_json_body", blocked: true });
    expect(await failure(new Response('{"ok":\u001f1}'))).toMatchObject({ signal: "non_json_body" });
  });

  it("returns a JSON body, whitespace included", async () => {
    await expect(fetchStoreBody(async () => new Response('{"ok":1}'), "https://store.steampowered.com/")).resolves.toBe('{"ok":1}');
    await expect(fetchStoreBody(async () => new Response('{\r\n\t"ok": 1}'), "https://store.steampowered.com/")).resolves.toBe('{\r\n\t"ok": 1}');
  });
});
