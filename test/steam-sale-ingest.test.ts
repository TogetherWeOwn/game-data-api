import { env } from "cloudflare:workers";
import { beforeAll, expect, it } from "vitest";
import { readSteamSalePage } from "../scripts/steam-sale-calendar-page";
import { handleIngest, signIngest } from "../src/ingest";
import { planSteamSaleRefresh } from "../src/prices/steam-sale-ingest";
import {
  STEAM_SALE_COLLECTOR,
  STEAM_SALE_SOURCE,
  steamSaleFacts,
} from "../src/prices/steam-sale-source";
import { migrate } from "./helpers";

const source = (
  headings: string,
) => `<div id="docMainContentArea"><div class="documentation_bbcode">
  <h2 class="bb_section"><a name="1"></a>Seasonal Sales</h2>${headings}
  <h2 class="bb_section">Themed Sale Events</h2><h2 class="bb_subsection">Sports Fest | July 3 - 10, 2027</h2>
</div></div>`;
const entry = (title: string, dates: string) =>
  `<h2 class="bb_subsection"><strong>${title}</strong> | ${dates}</h2>`;

beforeAll(migrate);

it("extracts seasonal dates, converts each Pacific boundary and leaves undated events out", () => {
  const parsed = readSteamSalePage(
    source(
      [
        entry("Winter Sale 2026", "December 17, 2026 - January 4, 2027"),
        entry("Spring Sale 2027", "March 12, 2027 – March 19, 2027"),
        entry("Autumn Sale 2027", "TBD"),
      ].join(""),
    ),
  );
  expect(steamSaleFacts(parsed)).toEqual([
    {
      id: "steam-winter-2026",
      name: "Steam Winter Sale 2026",
      starts_at: Date.parse("2026-12-17T18:00Z"),
      ends_at: Date.parse("2027-01-04T18:00Z"),
    },
    {
      id: "steam-spring-2027",
      name: "Steam Spring Sale 2027",
      starts_at: Date.parse("2027-03-12T18:00Z"),
      ends_at: Date.parse("2027-03-19T17:00Z"),
    },
  ]);
});

it("rejects missing, malformed, impossible or duplicate source facts", () => {
  const valid = entry("Spring Sale 2027", "March 18, 2027 - March 25, 2027");
  for (const html of [
    "<html>Unavailable</html>",
    source(""),
    source(valid + valid),
    source(valid + entry("Summer Sale 2027", "dates pending")),
    source(entry("Spring Sale 2027", "February 29, 2027 - March 25, 2027")),
    source(entry("Spring Sale 2027", "March 25, 2027 - March 18, 2027")),
  ])
    expect(steamSaleFacts(readSteamSalePage(html))).toBeNull();
});

it("refreshes only changed upcoming events and retains missing, started and cancelled rows", async () => {
  const key = "test-seasonal-key";
  const season = "Autumn";
  // D1's own clock decides whether a sale is upcoming.
  const year = new Date().getUTCFullYear() + 1;
  const id = `steam-autumn-${year}`;
  const event = { season, year, startsOn: `${year}-10-20`, endsOn: `${year}-10-28` };
  const now = Date.parse(`${year}-10-01T10:00Z`);
  const post = async (input: unknown, timestamp: number, signingKey = key) => {
    const body = JSON.stringify(input);
    const signature = await signIngest(signingKey, timestamp, STEAM_SALE_COLLECTOR, body);
    return handleIngest(
      new Request(`https://test.example/v1/ingest/${STEAM_SALE_COLLECTOR}`, {
        method: "POST",
        body,
        headers: { "x-gda-timestamp": String(timestamp), "x-gda-signature": signature },
      }),
      { ...env, INGEST_KEY_STEAM_SALE_CALENDAR: key, SALE_CALENDAR: "on" },
      STEAM_SALE_COLLECTOR,
      timestamp,
    );
  };
  const stored = () =>
    env.DB.prepare("SELECT starts_at, ends_at, source_url FROM price_sale_event WHERE id = ?1")
      .bind(id)
      .first();
  const leaseCount = () =>
    env.DB.prepare("SELECT COUNT(*) AS count FROM job_lease WHERE name LIKE 'ingest-sig:%'").first(
      "count",
    );

  expect((await post([event], now, "different-key")).status).toBe(401);
  expect((await post([], now)).status).toBe(400);
  expect(await stored()).toBeNull();
  expect(await (await post([event], now + 1)).json()).toEqual({ changed: 1, review: [] });
  expect(await stored()).toEqual({
    starts_at: Date.parse(`${year}-10-20T17:00Z`),
    ends_at: Date.parse(`${year}-10-28T17:00Z`),
    source_url: STEAM_SALE_SOURCE,
  });
  const leases = await leaseCount();
  expect(await (await post([event], now + 2)).json()).toEqual({ changed: 0, review: [] });
  expect(await leaseCount()).toBe(leases);

  const revised = { ...event, endsOn: `${year}-11-08` };
  expect(await (await post([revised], now + 3)).json()).toEqual({ changed: 1, review: [] });
  expect(await stored()).toMatchObject({ ends_at: Date.parse(`${year}-11-08T18:00Z`) });
  expect(await (await post([event], Date.parse(`${year}-10-21T10:00Z`))).json()).toEqual({
    changed: 0,
    review: [id],
  });
  expect(
    await env.DB.prepare("SELECT 1 FROM price_sale_event WHERE id = 'steam-winter-2026'").first(),
  ).not.toBeNull();
  await env.DB.prepare("UPDATE price_sale_event SET cancelled_at = ?1 WHERE id = ?2")
    .bind(now, id)
    .run();
  expect(await (await post([event], now + 4)).json()).toEqual({ changed: 0, review: [id] });
  expect(await stored()).toMatchObject({ ends_at: Date.parse(`${year}-11-08T18:00Z`) });
});

it("keeps a row changed after planning and refuses a window that has started at write time", async () => {
  const now = Date.now();
  const day = 86_400_000;
  const event = {
    id: "steam-refresh-race",
    name: "Steam race test",
    starts_at: now + day,
    ends_at: now + 2 * day,
  };
  const first = await planSteamSaleRefresh(env.DB, [event], now);
  expect((await first.changes[0].statement.run()).meta.changes).toBe(1);

  const stale = await planSteamSaleRefresh(env.DB, [{ ...event, ends_at: now + 3 * day }], now);
  const current = await planSteamSaleRefresh(env.DB, [{ ...event, ends_at: now + 4 * day }], now);
  expect((await current.changes[0].statement.run()).meta.changes).toBe(1);
  expect((await stale.changes[0].statement.run()).meta.changes).toBe(0);
  expect(
    await env.DB.prepare("SELECT ends_at FROM price_sale_event WHERE id = ?1")
      .bind(event.id)
      .first("ends_at"),
  ).toBe(now + 4 * day);

  const late = await planSteamSaleRefresh(
    env.DB,
    [{ ...event, id: "steam-refresh-started", starts_at: now - 1 }],
    now - 100,
  );
  expect(late.changes).toHaveLength(1);
  expect((await late.changes[0].statement.run()).meta.changes).toBe(0);
});
