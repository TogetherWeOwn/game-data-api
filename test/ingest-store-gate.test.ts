import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { storeIngestEnabled, type WorkerEnv } from "../src/env";
import { enabledIngestStores, handleIngest, signIngest } from "../src/ingest";

const t0 = Date.parse("2026-12-05T12:00:00Z");
const keys = { gmg: "test-gmg-collector-key", humble: "test-humble-collector-key" } as const;
type Store = keyof typeof keys;

const live: WorkerEnv = {
  ...env,
  KEY_ENV: "live",
  INGEST_STORES: "gmg,humble",
  INGEST_KEY_GMG: keys.gmg,
  INGEST_KEY_HUMBLE: keys.humble,
  INGEST_TICKET_SECRET_GMG: "test-gmg-ticket-secret",
  INGEST_TICKET_SECRET_HUMBLE: "test-humble-ticket-secret",
  INGEST_TICKET_SECRET: undefined,
  BATTLENET_INGEST: undefined,
  ESHOP_PRICE_INGEST: undefined,
};
const staging: WorkerEnv = {
  ...live,
  KEY_ENV: "test",
  INGEST_STORES: undefined,
  INGEST_TICKET_SECRET_GMG: undefined,
  INGEST_TICKET_SECRET_HUMBLE: undefined,
  INGEST_TICKET_SECRET: "test-shared-staging-ticket-secret",
};

beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
});

beforeEach(async () => {
  await env.DATA.delete(
    Object.keys(keys).flatMap((store) => [
      `ingest/outstanding/${store}.json`,
      `ingest/outstanding-canary/${store}.json`,
    ]),
  );
  await env.DB.batch(
    ["store_health", "store_canary", "job_lease", "listing_dispatch"].map((table) =>
      env.DB.prepare(`DELETE FROM ${table}`),
    ),
  );
});

let clock = 0;
async function ingest(store: Store, body: unknown, bindings: WorkerEnv, key: string = keys[store]) {
  const text = JSON.stringify(body);
  const signedAt = t0 + (clock += 1);
  const headers = {
    "X-GDA-Timestamp": String(signedAt),
    "X-GDA-Signature": await signIngest(key, signedAt, store, text),
  };
  const request = new Request(`https://game-data-api.test/v1/ingest/${store}`, {
    method: "POST",
    headers,
    body: text,
  });
  const response = await handleIngest(request, bindings, store, t0);
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

type Work = { canary: { ticket: string } | null };

describe("per-store production ingest gate", () => {
  it.each(["gmg", "humble"] as const)(
    "accepts listed %s work signed with its own key on live",
    async (store) => {
      expect(storeIngestEnabled(live, store)).toBe(true);
      expect(await ingest(store, { type: "due" }, live)).toMatchObject({
        status: 200,
        body: { canary: { ticket: expect.any(String) } },
      });
    },
  );

  it("reports the open stores in health order", () => {
    expect(enabledIngestStores(live)).toEqual(["gmg", "humble"]);
    expect(enabledIngestStores({ ...live, INGEST_STORES: "humble" })).toEqual(["humble"]);
  });

  it.each([undefined, "", "humble", "gmgx", "off"])(
    "refuses GMG on live when the allowlist is %j",
    async (list) => {
      const bindings = { ...live, INGEST_STORES: list };
      expect(storeIngestEnabled(bindings, "gmg")).toBe(false);
      expect(await ingest("gmg", { type: "due" }, bindings)).toMatchObject({
        status: 403,
        body: { error: { code: "ingest_disabled" } },
      });
      expect(await env.DATA.head("ingest/outstanding-canary/gmg.json")).toBeNull();
    },
  );

  it("answers a deliberately closed store with 403 ingest_disabled, never a 5xx, while an open store succeeds", async () => {
    const closed = { ...live, INGEST_STORES: "humble" };
    const refused = await ingest("gmg", { type: "due" }, closed);
    expect(refused).toEqual({
      status: 403,
      body: { error: expect.objectContaining({ code: "ingest_disabled" }) },
    });
    const unsigned = await handleIngest(
      new Request("https://game-data-api.test/v1/ingest/gmg", { method: "POST" }),
      closed,
      "gmg",
      t0,
    );
    expect(unsigned.status).toBe(403);
    expect(unsigned.headers.get("Retry-After")).toBeNull();
    const open = await ingest("humble", { type: "due" }, closed);
    expect(open.status).toBeGreaterThanOrEqual(200);
    expect(open.status).toBeLessThan(300);
  });

  it("answers 403 for a switched-off eShop and sale calendar, and 503 for an opened eShop without credentials", async () => {
    const eshop = async (bindings: WorkerEnv) => {
      const text = "{}";
      const headers = {
        "X-GDA-Timestamp": String(t0),
        "X-GDA-Signature": await signIngest("k", t0, "eshop", text),
      };
      return handleIngest(
        new Request("https://game-data-api.test/v1/ingest/eshop", {
          method: "POST",
          headers,
          body: text,
        }),
        bindings,
        "eshop",
        t0,
      );
    };
    const creds = { INGEST_KEY_ESHOP: "k", INGEST_TICKET_SECRET_ESHOP: "s" };
    expect((await eshop({ ...live, ...creds, ESHOP_PRICE_INGEST: "off" })).status).toBe(403);
    expect((await eshop({ ...live, ...creds, ESHOP_PRICE_INGEST: undefined })).status).toBe(403);
    expect(
      (await eshop({ ...live, ESHOP_PRICE_INGEST: "on", INGEST_KEY_ESHOP: undefined })).status,
    ).toBe(503);

    const calendar = (bindings: WorkerEnv) =>
      handleIngest(
        new Request("https://game-data-api.test/v1/ingest/steam-sale-calendar", { method: "POST" }),
        bindings,
        "steam-sale-calendar",
        t0,
      );
    expect(
      (await calendar({ ...live, SALE_CALENDAR: "off", INGEST_KEY_STEAM_SALE_CALENDAR: "k" }))
        .status,
    ).toBe(403);
    expect(
      (await calendar({ ...live, SALE_CALENDAR: "on", INGEST_KEY_STEAM_SALE_CALENDAR: undefined }))
        .status,
    ).toBe(403);
  });

  it("keeps /v1/health ingest fields unchanged by the 403 gate", () => {
    expect(enabledIngestStores({ ...live, INGEST_STORES: "gmg" })).toEqual(["gmg"]);
    expect(enabledIngestStores({ ...live, INGEST_STORES: undefined })).toEqual([]);
  });

  it("refuses a listed live store without its dedicated ticket secret, even with a shared one", async () => {
    const shared = {
      ...live,
      INGEST_TICKET_SECRET_GMG: undefined,
      INGEST_TICKET_SECRET: "test-shared-staging-ticket-secret",
    };
    expect(storeIngestEnabled(shared, "gmg")).toBe(false);
    expect((await ingest("gmg", { type: "due" }, shared)).status).toBe(503);
    expect(storeIngestEnabled({ ...live, INGEST_KEY_GMG: undefined }, "gmg")).toBe(false);
  });

  it("rejects GMG requests signed with another store's key", async () => {
    expect((await ingest("gmg", { type: "due" }, live, keys.humble)).status).toBe(401);
  });

  it("rejects a staging-issued ticket on live", async () => {
    const issued = (await ingest("gmg", { type: "due" }, staging)).body as Work;
    expect(issued.canary?.ticket).toEqual(expect.any(String));
    const reply = await ingest(
      "gmg",
      { type: "canary", ticket: issued.canary!.ticket, responses: {} },
      live,
    );
    expect(reply).toMatchObject({ status: 400, body: { error: { code: "bad_ticket" } } });
  });

  it("rejects a staging-issued ticket on live even when both use the same secret", async () => {
    const sameSecret = { ...staging, INGEST_TICKET_SECRET_GMG: live.INGEST_TICKET_SECRET_GMG };
    const issued = (await ingest("gmg", { type: "due" }, sameSecret)).body as Work;
    const reply = await ingest(
      "gmg",
      { type: "canary", ticket: issued.canary!.ticket, responses: {} },
      live,
    );
    expect(reply).toMatchObject({ status: 400, body: { error: { code: "bad_ticket" } } });
    const home = await ingest(
      "gmg",
      { type: "canary", ticket: issued.canary!.ticket, responses: {} },
      sameSecret,
    );
    expect(home.body).not.toMatchObject({ error: { code: "bad_ticket" } });
  });

  it("keeps staging on its shared ticket secret without an allowlist", async () => {
    expect(storeIngestEnabled(staging, "gmg")).toBe(true);
    expect(enabledIngestStores(staging)).toEqual(["gmg", "humble"]);
    expect((await ingest("humble", { type: "due" }, staging)).status).toBe(200);
  });

  it("opens Battle.net only through its own switch on every environment", () => {
    const battlenet = { ...staging, INGEST_KEY_BATTLENET: "test-battlenet-key" };
    expect(storeIngestEnabled(battlenet, "battlenet")).toBe(false);
    expect(storeIngestEnabled({ ...battlenet, BATTLENET_INGEST: "on" }, "battlenet")).toBe(true);
    const listedOnly = {
      ...live,
      INGEST_KEY_BATTLENET: "k",
      INGEST_TICKET_SECRET_BATTLENET: "s",
      INGEST_STORES: "battlenet",
    };
    expect(storeIngestEnabled(listedOnly, "battlenet")).toBe(false);
    expect(storeIngestEnabled({ ...listedOnly, BATTLENET_INGEST: "off" }, "battlenet")).toBe(false);
    expect(storeIngestEnabled({ ...listedOnly, BATTLENET_INGEST: "on" }, "battlenet")).toBe(true);
  });
});
