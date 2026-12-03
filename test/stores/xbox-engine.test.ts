import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import catalogUs from "../fixtures/xbox/displaycatalog-browse-us.json";
import saleUs from "../fixtures/xbox/emerald-browse-onsale-us.json";
import { migrate } from "../helpers";
import { ADAPTERS, HOUR_MS } from "../../src/prices/engine";
import { applyOffers } from "../../src/prices/refresh";
import type { Offer } from "../../src/prices/types";
import { xboxAdapter } from "../../src/stores/xbox/adapter";
import { emeraldBrowseEntry, xboxMarket } from "../../src/stores/xbox/plan";

const US = xboxMarket({ code: "us" });
// Before the fixtures' sale ends (2026-12-03 09:59:59Z).
const T = Date.UTC(2026, 11, 2, 20);

beforeAll(async () => {
  await migrate();
});

describe("Xbox on the engine", () => {
  it("is registered with real cadences (no import-order NaN)", () => {
    const registered = ADAPTERS.xbox;
    expect(registered).toBe(xboxAdapter);
    expect(registered.hotSweepEveryMs).toBe(3 * HOUR_MS);
    expect(registered.canary).toBeTypeOf("function");
  });

  it("keeps the HOT listing's sale end when a batch refresh confirms the same sale", async () => {
    const apply = (offers: readonly Offer[], checkKey: string, fetchedAt: number) =>
      applyOffers(env, xboxAdapter, {
        region: "us",
        checkKey,
        offers: offers.filter((o) => o.productId === "9NJ6F163VF8C"),
        rawResponses: [],
        bodyHash: `${checkKey}:${fetchedAt}`,
        fetchedAt,
        unconfirmedIds: [],
      });
    const hot = xboxAdapter.parseHotListing(JSON.stringify(saleUs), US, emeraldBrowseEntry("sale", US));
    const batch = xboxAdapter.parseBatch(JSON.stringify(catalogUs), ["9NJ6F163VF8C"], US);
    const end = Date.UTC(2026, 11, 3, 9, 59, 59);

    expect((await apply(hot.offers, "xbox:sale:us:p0", T)).changes).toBe(1);
    expect((await apply(batch.offers, "bucket:1", T + HOUR_MS)).changes).toBe(0);
    expect((await apply(hot.offers, "xbox:sale:us:p0", T + 2 * HOUR_MS)).changes).toBe(0);
    const stored = await env.DB.prepare("SELECT sale_ends_at FROM price_current WHERE store = 'xbox' AND product_id = '9NJ6F163VF8C'").first(
      "sale_ends_at",
    );
    expect(stored).toBe(end);
  });
});
