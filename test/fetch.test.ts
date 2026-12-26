import { describe, expect, it } from "vitest";
import {
  fetchStoreBody,
  MAX_BODY_BYTES,
  MAX_JSON_DEPTH,
  nestsDeeperThan,
  readBounded,
} from "../src/prices/refresh";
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
      const error = await failure(
        new Response("", {
          status,
          headers: status === 302 ? { Location: "https://example.com/" } : {},
        }),
      );
      expect(error).toMatchObject({ signal: `http_${status}`, blocked: true });
    }
  });

  it("retries other statuses and refuses oversized or non-JSON bodies", async () => {
    expect(await failure(new Response("", { status: 404 }))).toMatchObject({ blocked: false });
    expect(await failure(new Response("x".repeat(MAX_BODY_BYTES + 1)))).toMatchObject({
      signal: "body_too_large",
    });
    expect(await failure(new Response("<html>Access Denied</html>"))).toMatchObject({
      signal: "non_json_body",
      blocked: true,
    });
    expect(await failure(new Response('{"ok":1}' + "\u0000".repeat(10)))).toMatchObject({
      signal: "non_json_body",
      blocked: true,
    });
    expect(await failure(new Response('{"ok":\u001f1}'))).toMatchObject({
      signal: "non_json_body",
    });
  });

  it("returns a JSON body, whitespace included", async () => {
    await expect(
      fetchStoreBody(async () => new Response('{"ok":1}'), "https://store.steampowered.com/"),
    ).resolves.toBe('{"ok":1}');
    await expect(
      fetchStoreBody(
        async () => new Response('{\r\n\t"ok": 1}'),
        "https://store.steampowered.com/",
      ),
    ).resolves.toBe('{\r\n\t"ok": 1}');
  });

  it("counts UTF-8 bytes including whitespace against the remaining bucket budget", async () => {
    const body = '{"name":"Café"}\n';
    const bytes = new TextEncoder().encode(body).byteLength;
    const fetcher = async () => new Response(body);
    const url = "https://store.steampowered.com/";

    await expect(fetchStoreBody(fetcher, url, bytes)).resolves.toBe(body);
    await expect(fetchStoreBody(fetcher, url, bytes - 1)).rejects.toMatchObject({
      signal: "body_too_large",
      blocked: false,
    });
  });

  it("reports a login redirect or explicit challenge on the batch path", async () => {
    const login = await failure(
      new Response(null, { status: 302, headers: { Location: "https://login.example.com/" } }),
    );
    expect(login).toMatchObject({ signal: "login_redirect", blocked: true });
    const challenge = await failure(
      new Response("{}", { headers: { "cf-mitigated": "challenge" } }),
    );
    expect(challenge).toMatchObject({ signal: "challenge_cloudflare", blocked: true });
    const json = '{"name":"PerimeterX Captcha Challenge","source":"datadome"}';
    await expect(
      fetchStoreBody(async () => new Response(json), "https://store.steampowered.com/"),
    ).resolves.toBe(json);
  });

  it("refuses JSON nested deeper than the limit, ignoring brackets in strings", async () => {
    const deep = '{"x":' + "[".repeat(MAX_JSON_DEPTH) + "]".repeat(MAX_JSON_DEPTH) + "}";
    expect(await failure(new Response(deep))).toMatchObject({
      signal: "non_json_body",
      blocked: true,
    });
    const shallow = '{"x":' + "[".repeat(MAX_JSON_DEPTH - 1) + "]".repeat(MAX_JSON_DEPTH - 1) + "}";
    await expect(
      fetchStoreBody(async () => new Response(shallow), "https://store.steampowered.com/"),
    ).resolves.toBe(shallow);
    expect(nestsDeeperThan('{"s":"' + "[".repeat(100) + '\\"' + "{".repeat(100) + '"}', 2)).toBe(
      false,
    );
    await expect(
      fetchStoreBody(async () => new Response('\f{"ok":1}'), "https://store.steampowered.com/"),
    ).resolves.toBe('\f{"ok":1}');
  });
});

describe("readBounded", () => {
  const fragmented = (text: string) => {
    const bytes = new TextEncoder().encode(text);
    let index = 0;
    return new Response(
      new ReadableStream<Uint8Array>({
        pull(controller) {
          if (index < bytes.length) controller.enqueue(bytes.slice(index, (index += 1)));
          else controller.close();
        },
      }),
    );
  };

  it("reassembles a body sent in one-byte chunks", async () => {
    const text = '{"name":"Café ✓"}' + " ".repeat(70_000);
    await expect(readBounded(fragmented(text), 1024 * 1024)).resolves.toBe(text);
  });

  it("refuses a fragmented body over the limit", async () => {
    await expect(readBounded(fragmented("x".repeat(2049)), 2048)).rejects.toMatchObject({
      signal: "body_too_large",
    });
    await expect(readBounded(fragmented("x".repeat(2048)), 2048)).resolves.toHaveLength(2048);
  });
});
