import { expect, it } from "vitest";
import { CatalogSourceError, sourceJson } from "../src/catalog/stores";

const fetchOf = (response: Response) => (async () => response) as unknown as typeof fetch;

it("caps a body before parsing and never leaks a mid-read runtime error", async () => {
  await expect(sourceJson(fetchOf(new Response(JSON.stringify({ ok: true }))), "https://example.test", undefined, 64))
    .resolves.toEqual({ ok: true });
  await expect(sourceJson(fetchOf(new Response("x".repeat(65))), "https://example.test", undefined, 64))
    .rejects.toThrow("upstream_too_large");
  await expect(sourceJson(fetchOf(new Response("{}", { headers: { "Content-Length": "999" } })), "https://example.test", undefined, 64))
    .rejects.toThrow("upstream_too_large");
  const failing = new ReadableStream({ pull: (controller) => controller.error(new Error("socket detail 10.0.0.1")) });
  const error = await sourceJson(fetchOf(new Response(failing)), "https://example.test", undefined, 64).catch((caught: unknown) => caught);
  expect(error).toBeInstanceOf(CatalogSourceError);
  expect((error as Error).message).toBe("upstream_unreachable");
  await expect(sourceJson(fetchOf(new Response("{")), "https://example.test", undefined, 64)).rejects.toThrow("invalid_upstream_json");
});
