import { createExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, expect, it, vi } from "vitest";
import { importStoreGames } from "../src/catalog/repository";
import worker from "../src/index";
import { signIngest } from "../src/ingest";
import { BASE, call, createAccount, migrate } from "./helpers";

const listings = [
  ["32-777-322", "Orchid", "Orchid"],
  ["32-777-323", "Granite", "Granite"],
  ["32-777-324", "Orchid", "Granite"],
  ["32-777-325", "Granite", "Orchid"],
];

function gamePage(url) {
  const Products = listings.flatMap(([Item, ...titles]) =>
    titles.map((Title) => ({
      ItemCell: {
        Item,
        Description: { Title },
        UnitCost: 20,
        FinalPrice: 5,
        Instock: true,
        Active: "1",
        Seller: { SellerId: "", SellerName: null },
      },
    })),
  );
  const state = {
    Products,
    TotalItemCount: Products.length,
    ToolBar: [{ NValue: 8000 }, { NValue: 600555229 }],
    Breadcrumbs: [{ NValue: 100161678 }],
  };
  return `<link rel="canonical" href="${url}"><script>window.__initialState__ = ${JSON.stringify(state)}</script>`;
}

async function ingest(payload) {
  const bindings = {
    ...env,
    INGEST_KEY_NEWEGG: "test-collector-key",
    INGEST_TICKET_SECRET_NEWEGG: "test-ticket-secret",
  };
  const body = JSON.stringify(payload);
  const now = Date.now();
  const request = new Request(`${BASE}/v1/ingest/newegg`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-GDA-Timestamp": String(now),
      "X-GDA-Signature": await signIngest(bindings.INGEST_KEY_NEWEGG, now, "newegg", body),
    },
    body,
  });
  const response = await worker.fetch(request, bindings, createExecutionContext());
  expect(response.status).toBe(200);
  return response.json();
}

let steamIds;
beforeAll(async () => {
  await migrate();
  await importStoreGames(env.DB, "steam", [
    { external_id: "91001", name: "Orchid" },
    { external_id: "91002", name: "Granite" },
  ]);
  vi.useFakeTimers({ toFake: ["Date"], now: Date.parse("2026-12-02T12:00:00Z") });
  try {
    await env.DB.prepare(
      "INSERT INTO store_canary (store, last_run_at, enabled_at) VALUES ('newegg', ?1, ?1)",
    )
      .bind(Date.now())
      .run();
    const { pages } = await ingest({ type: "due" });
    const { entry, ticket } = pages.find((page) => page.entry.key === "newegg:us:game:1");
    const result = await ingest({ type: "page", ticket, status: 200, body: gamePage(entry.url) });
    expect(result).toMatchObject({ result: "written", changes: 4, rejected: 0 });
  } finally {
    vi.useRealTimers();
  }

  const { key } = await createAccount({ plan: "free" });
  const ids = listings.map(([external_id]) => ({ provider: "newegg", external_id }));
  const response = await call("/v1/games/mappings", {
    key,
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ids }),
  });
  expect(response.status).toBe(200);
  const { items } = await response.json();
  expect(items).toMatchObject(ids);
  steamIds = items.map(({ mapping }) => (mapping === null ? null : mapping.external_ids.steam));
});

it("maps repeated Newegg item IDs to their games when both titles agree", () => {
  expect(steamIds.slice(0, 2)).toEqual([["91001"], ["91002"]]);
});

it("bug edefe218: leaves a Newegg item unmapped when its titles name different games in either order", () => {
  expect(steamIds.slice(2)).toEqual([null, null]);
});
