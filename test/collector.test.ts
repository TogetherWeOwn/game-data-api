import { describe, expect, it } from "vitest";
// @ts-expect-error plain ESM module of the ops-server collector, no type declarations
import { allowedHost, pageReadAnswer } from "../scripts/collector-lib.mjs";

describe("collector: page-read answers", () => {
  it("unwraps the JSON viewer page and keeps the store status", () => {
    const stdout = '<html><body><pre>{"a":"x &amp; y"}</pre></body></html>';
    expect(pageReadAnswer(false, stdout, "[page-read] ok tier=home status=200")).toEqual({ status: 200, body: '{"a":"x & y"}' });
  });

  it("relays a store's HTML page whole, even with a <pre> in it (Battle.net shop pages)", () => {
    const html = '<!DOCTYPE html><html><body><pre>not json</pre><script>self.__next_f.push([1,"x"])</script></body></html>';
    expect(pageReadAnswer(false, html, "[page-read] ok tier=home status=200")).toEqual({ status: 200, body: html });
    const embedded = '<html><body><main><p>a</p><pre>{"a":1}</pre><script>self.__next_f.push([1,"x"])</script></main></body></html>';
    expect(pageReadAnswer(false, embedded, "[page-read] ok tier=home status=200").body).toBe(embedded);
    const preFirst = '<html><body><pre>{"a":1}</pre><script>self.__next_f.push([1,"x"])</script></body></html>';
    expect(pageReadAnswer(false, preFirst, "[page-read] ok tier=home status=200").body).toBe(preFirst);
  });

  it("relays page-read's block verdict as a block, whatever the HTTP status", () => {
    expect(pageReadAnswer(true, "", "[page-read] FAILED tier=- status=0 :: home: blocked (HTTP 429)")).toEqual({ status: 429, body: "" });
    expect(pageReadAnswer(true, "", "[page-read] FAILED tier=- status=0 :: home: blocked (HTTP 407)")).toEqual({ status: 403, body: "" });
    expect(pageReadAnswer(true, "", "[page-read] FAILED tier=- status=0 :: home: block/challenge page")).toEqual({ status: 403, body: "" });
    expect(pageReadAnswer(true, "", "[page-read] FAILED tier=- status=0 :: home: HTTP 404")).toEqual({ status: 404, body: "" });
  });

  it("relays nothing when page-read or the home line failed", () => {
    expect(pageReadAnswer(true, "", "[page-read] FAILED tier=- status=0 :: home: error: TimeoutError: tunnel")).toBeNull();
    expect(pageReadAnswer(true, "", "")).toBeNull();
  });
});

describe("collector: read hosts", () => {
  const hosts = ["store.epicgames.com"];
  it("allows only https reads to the store's hosts", () => {
    expect(allowedHost("https://store.epicgames.com/graphql?x=1", hosts)).toBe("store.epicgames.com");
    expect(allowedHost("http://store.epicgames.com/graphql", hosts)).toBeNull();
    expect(allowedHost("https://evil.example/graphql", hosts)).toBeNull();
    expect(allowedHost("-rf", hosts)).toBeNull();
  });
});
