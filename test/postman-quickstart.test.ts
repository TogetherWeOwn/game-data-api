import Ajv from "ajv";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { createExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { expect, it } from "vitest";
import worker from "../src/index";
import type { openApiDocument } from "../src/openapi";
import type { OpenApiOperation } from "../src/openapi-examples";
import { PUBLIC_API_ORIGIN } from "../src/public-api";
import schema from "./fixtures/postman/collection-v2.1.schema.json";
import { BASE, call, createAccount, migrate } from "./helpers";

const downloadPath = "/docs/game-data-api-steam-sale.postman_collection.json";
const operations = [
  "/v1/prices/{store}/{productId}",
  "/v1/prices/{store}/{productId}/lows",
] as const;

interface Collection {
  info: { schema: string };
  auth: { type: string; bearer: { key: string; value: string; type: string }[] };
  variable: { key: string; value: string }[];
  item: {
    request: {
      method: string;
      url: {
        raw: string;
        host: string[];
        path: string[];
        query: { key: string; value: string; disabled: boolean }[];
      };
    };
    response: { body: string; code: number }[];
  }[];
}

it("links an importable Postman download to both docs pages and leaves the API key empty", async () => {
  for (const path of ["/docs", "/steam-winter-sale"]) {
    expect(await (await call(path)).text()).toContain(`href="${downloadPath}" download`);
  }
  const response = await worker.fetch(
    new Request(BASE + downloadPath),
    { ...env, KEY_ENV: "live" },
    createExecutionContext(),
  );
  expect(response.status).toBe(200);
  expect(response.headers.get("Content-Type")).toBe("application/json; charset=utf-8");
  expect(response.headers.get("Content-Disposition")).toBe(
    'attachment; filename="game-data-api-steam-sale.postman_collection.json"',
  );
  const text = await response.text();
  const collection = JSON.parse(text) as Collection;
  const validate = new Ajv({ strict: false }).compile(schema);
  expect(validate(collection), JSON.stringify(validate.errors)).toBe(true);
  expect(collection.info.schema).toBe(
    "https://schema.getpostman.com/json/collection/v2.1.0/collection.json",
  );
  expect(collection.variable).toEqual([
    { key: "baseUrl", value: PUBLIC_API_ORIGIN, type: "string" },
    { key: "apiKey", value: "", type: "string" },
  ]);
  expect(collection.auth).toEqual({
    type: "bearer",
    bearer: [{ key: "token", value: "{{apiKey}}", type: "string" }],
  });
  expect(text).not.toMatch(/gda_(test|live)_[A-Za-z0-9]/);
  expect(text).not.toContain('"event":');
  expect(collection.item).toHaveLength(2);
});

it("matches the public OpenAPI and runs both requests against isolated Free and Starter fixtures", async () => {
  await migrate();
  const [free, starter] = await Promise.all([
    createAccount({ plan: "free" }),
    createAccount({ plan: "starter" }),
  ]);
  const now = Date.now();
  const observed = now - 60_000;
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO price_current
      (store, product_id, region, changed_at, first_seen_at, status, currency, initial_minor, final_minor,
       discount_percent, state_key, source_route, fetch_step, api_sellable, source_ref)
      VALUES ('steam', '1245620', 'us', ?1, ?1, 'priced', 'USD', 5999, 3999, 33, 'fixture', 'store_api', 'direct', 1, 'fixture')`).bind(
      observed,
    ),
    env.DB.prepare(`INSERT INTO game_price_snapshot
      (store, product_id, region, observed_at, status, currency, initial_minor, final_minor, discount_percent,
       state_key, source_route, fetch_step, api_sellable, source_ref)
      VALUES ('steam', '1245620', 'us', ?1, 'priced', 'USD', 5999, 3999, 33, 'fixture', 'store_api', 'direct', 1, 'fixture')`).bind(
      observed,
    ),
    env.DB.prepare(
      "UPDATE price_sale_event SET starts_at = ?1, ends_at = ?2 WHERE id = 'steam-winter-2026'",
    ).bind(now - 120_000, now + 60_000),
  ]);

  const [download, openApi] = await Promise.all([call(downloadPath), call("/v1/openapi.json")]);
  const collection = await download.json<Collection>();
  const document = await openApi.json<ReturnType<typeof openApiDocument>>();
  const baseUrl = collection.variable.find(({ key }) => key === "baseUrl")?.value;
  expect(baseUrl).toBe("https://game-data-api-staging.5150.workers.dev");
  const get = (path: string, key: string) =>
    call(path, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${collection.auth.bearer[0].value.replace("{{apiKey}}", key)}`,
      },
    });
  const ajv = addFormats(new Ajv2020({ strict: false }));
  for (const [index, template] of operations.entries()) {
    const operation = document.paths[template].get as OpenApiOperation;
    const {
      request,
      response: [sample],
    } = collection.item[index];
    expect(request.url.raw).toMatch(/^\{\{baseUrl\}\}\//);
    const url = new URL(request.url.raw.replace("{{baseUrl}}", baseUrl!));
    expect(url.origin).toBe(baseUrl);
    expect(request.method).toBe("GET");
    expect(request.url.host).toEqual(["{{baseUrl}}"]);
    expect(url.pathname).toBe(`/${request.url.path.join("/")}`);
    expect(`${url.pathname}${url.search}`).toBe(
      `/v1/prices/steam/1245620${index === 0 ? "" : "/lows"}?region=us`,
    );
    expect([...url.searchParams]).toEqual(
      request.url.query.filter(({ disabled }) => !disabled).map(({ key, value }) => [key, value]),
    );
    expect(operation.security).toEqual([{ apiKey: [] }]);
    expect(collection.auth.type).toBe(document.components.securitySchemes.apiKey.scheme);
    const media = operation.responses?.[sample.code]?.content?.["application/json"];
    expect(sample).toMatchObject({ originalRequest: { url: { raw: request.url.raw } } });
    expect(JSON.parse(sample.body)).toEqual(media?.examples?.default.value);
    expect(media?.schema).toBeDefined();
    const validate = ajv.compile({ ...media?.schema, components: document.components });
    expect(validate(JSON.parse(sample.body)), JSON.stringify(validate.errors)).toBe(true);
    const path = `${url.pathname}${url.search}`;
    const response = await get(path, index === 0 ? free.key : starter.key);
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(validate(body), JSON.stringify(validate.errors)).toBe(true);
    if (index === 0) {
      expect(body).toMatchObject({ prices: [{ price: { finalMinor: 3999 } }] });
    } else {
      expect((await get(path, free.key)).status).toBe(403);
      const event = request.url.query.find(({ key }) => key === "event");
      expect(event).toMatchObject({ value: "steam-winter-2026", disabled: true });
      expect(operation.parameters).toContainEqual(
        expect.objectContaining({ name: "event", in: "query" }),
      );
      url.searchParams.set(event!.key, event!.value);
      const sale = await get(`${url.pathname}${url.search}`, starter.key);
      expect(sale.status).toBe(200);
      expect(await sale.json()).toMatchObject({
        currencies: [{ saleEvent: { id: event!.value, low: { finalMinor: 3999 } } }],
      });
    }
  }
});
