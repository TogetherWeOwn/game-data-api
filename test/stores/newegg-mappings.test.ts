import { env } from "cloudflare:workers";
import { expect, it } from "vitest";
import { importStoreGames, resolveExternalGameId } from "../../src/catalog/repository";
import { linkStoreProducts, storeProductsFromOffers } from "../../src/catalog/storelinks";
import { neweggCanary } from "../../src/stores/newegg/adapter";
import { parseNeweggListing } from "../../src/stores/newegg/parse";
import { NEWEGG_REGIONS, neweggPageEntry } from "../../src/stores/newegg/plan";
import { migrate } from "../helpers";

const [us] = NEWEGG_REGIONS;
const entry = neweggPageEntry(us, "game", 1);
const item = (Item: string, Title: string, FinalPrice = 5) => ({
  ItemCell: { Item, Description: { Title }, UnitCost: 20, FinalPrice },
});

function page(Products: ReturnType<typeof item>[], department = false) {
  const state = {
    Products,
    TotalItemCount: 1200,
    ToolBar: department ? [{ NValue: 8000 }] : [{ NValue: 8000 }, { NValue: 600555229 }],
    Breadcrumbs: [{ NValue: 100161678 }],
  };
  return `<link rel="canonical" href="${entry.url}"><script>window.__initialState__ = ${JSON.stringify(state)}</script>`;
}

it("keeps the existing game and the first price when Newegg lists two editions in either order", async () => {
  await migrate();
  await importStoreGames(env.DB, "steam", [{ external_id: "91001", name: "Orchid" }]);
  const orchid = await resolveExternalGameId(env.DB, "steam", "91001");
  expect(orchid).not.toBeNull();
  const id = "32-777-322";
  const royal = item(id, "Orchid Royal Edition");
  const deluxe = item(id, "Orchid Deluxe Edition - PC [US] [Steam Code]", 7);
  const sweeps = [
    { rows: [royal], finalMinor: 500 },
    { rows: [deluxe], finalMinor: 700 },
    { rows: [royal, deluxe], finalMinor: 500 },
    { rows: [deluxe, royal], finalMinor: 700 },
  ];
  for (const [at, { rows, finalMinor }] of sweeps.entries()) {
    const { offers } = parseNeweggListing(page(rows), us, entry);
    expect(offers).toMatchObject([{ productId: id, finalMinor }]);
    await linkStoreProducts(env.DB, "newegg", storeProductsFromOffers(offers), at);
    expect(await resolveExternalGameId(env.DB, "newegg", id)).toBe(orchid);
  }
});

it("fails the Newegg canary when a valid duplicate follows a bad price", async () => {
  const good = Array.from({ length: 85 }, (_, i) => item(`32-777-${100 + i}`, "Orchid"));
  const bad = item("32-777-100", "Orchid", -1);
  const result = await neweggCanary(async ({ key }) =>
    key === "newegg:canary:game" ? page([bad, ...good]) : page(good, true),
  );
  expect(result.failures).toEqual(["1 rejected (bad_price)"]);
});
