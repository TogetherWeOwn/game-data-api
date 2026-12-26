import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { HOUR_MS } from "../src/prices/engine";
import { applyOffers } from "../src/prices/refresh";
import { steamAdapter } from "../src/prices/steam";
import { call, createAccount, migrate } from "./helpers";

const now = Date.now();
const SELLABLE = "990001";
const UNSELLABLE = "990002";
const UNSELLABLE_LOW = "990003";
const keys: Record<string, string> = {};

interface Price {
  status: string;
  price: { finalMinor: number } | null;
  lows: Record<string, unknown> | null;
}

function observe(productId: string, finalMinor: number, fetchedAt: number, apiSellable: boolean) {
  return applyOffers(
    env,
    { ...steamAdapter, apiSellable },
    {
      region: "us",
      checkKey: `product:${productId}`,
      offers: [
        {
          productId,
          status: "priced",
          currency: "USD",
          initialMinor: 10_000,
          finalMinor,
          discountPercent: 100 - finalMinor / 100,
        },
      ],
      unconfirmedIds: [],
      rawResponses: [],
      bodyHash: `${productId}-${fetchedAt}`,
      fetchedAt,
    },
  );
}

async function get<T>(path: string, plan: string): Promise<T> {
  const response = await call(path, { key: keys[plan] });
  expect(response.status, await response.clone().text()).toBe(200);
  return response.json<T>();
}

beforeAll(async () => {
  await migrate();
  for (const plan of ["free", "starter", "business", "internal"])
    keys[plan] = (await createAccount({ plan })).key;
  await observe(SELLABLE, 4_000, now - HOUR_MS, true);
  await observe(UNSELLABLE, 3_000, now - HOUR_MS, false);
  await observe(UNSELLABLE_LOW, 1_000, now - 2 * HOUR_MS, false);
  await observe(UNSELLABLE_LOW, 5_000, now - HOUR_MS, true);
});

describe.each(["internal", "free", "starter", "business"])("prices for a %s key", (plan) => {
  const display = plan === "internal";
  const withheld = {
    status: "no_price",
    price: null,
    lows: { allTime: null, months12: null, months3: null },
    provenance: {
      storeUrl: "https://store.steampowered.com/app/990002/?cc=us",
      apiSellable: false,
    },
  };
  const unsellable = display
    ? { status: "priced", price: { finalMinor: 3_000 }, lows: { allTime: { finalMinor: 3_000 } } }
    : withheld;
  const lows = display
    ? {
        allTime: { finalMinor: 1_000 },
        months12: { finalMinor: 1_000 },
        months3: { finalMinor: 1_000 },
      }
    : {
        allTime: { finalMinor: 5_000 },
        months12: { finalMinor: 5_000 },
        months3: { finalMinor: 5_000 },
      };

  it(`${display ? "serves" : "withholds"} an unsellable price on the product route`, async () => {
    const { prices } = await get<{ prices: Price[] }>(
      `/v1/prices/steam/${UNSELLABLE}?region=us`,
      plan,
    );
    expect(prices).toMatchObject([unsellable]);
  });

  it(`${display ? "serves" : "withholds"} an unsellable low of a sellable price`, async () => {
    const { prices } = await get<{ prices: Price[] }>(
      `/v1/prices/steam/${UNSELLABLE_LOW}?region=us`,
      plan,
    );
    expect(prices).toMatchObject([{ status: "priced", price: { finalMinor: 5_000 }, lows }]);
  });

  it(`${display ? "serves" : "withholds"} unsellable prices in a batch lookup`, async () => {
    const { items } = await get<{ items: { prices: Price[] }[] }>(
      `/v1/prices/steam?ids=${SELLABLE},${UNSELLABLE},${UNSELLABLE_LOW}&region=us`,
      plan,
    );
    expect(items.map(({ prices }) => prices[0])).toMatchObject([
      { status: "priced", price: { finalMinor: 4_000 }, lows: { allTime: { finalMinor: 4_000 } } },
      unsellable,
      { status: "priced", price: { finalMinor: 5_000 }, lows },
    ]);
  });

  it(`${display ? "serves" : "withholds"} unsellable prices in the listing`, async () => {
    const { items } = await get<{ items: unknown[] }>("/v1/prices/steam?region=us", plan);
    expect(items).toMatchObject([
      { productId: SELLABLE, status: "priced", price: { finalMinor: 4_000 } },
      {
        productId: UNSELLABLE,
        storeUrl: "https://store.steampowered.com/app/990002/?cc=us",
        ...(display
          ? { status: "priced", price: { finalMinor: 3_000 } }
          : { status: "no_price", price: null }),
      },
      { productId: UNSELLABLE_LOW, status: "priced", price: { finalMinor: 5_000 } },
    ]);
  });

  it("leaves unsellable changes out of price history", async () => {
    const { changes } = await get<{ changes: unknown[] }>(
      `/v1/prices/steam/${UNSELLABLE_LOW}/history?region=us`,
      plan,
    );
    expect(changes).toMatchObject([{ price: { finalMinor: 5_000 } }]);
  });
});
