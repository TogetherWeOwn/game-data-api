import { createExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import { signIngest } from "../src/ingest";
import { STEAM_SALE_COLLECTOR } from "../src/prices/steam-sale-source";
import { BASE, call, createAccount, migrate } from "./helpers";

const collectorKey = "test-steam-calendar";
// D1 checks upcoming dates against its own clock. Skip the seeded 2027 calendar.
const controlYear = new Date().getUTCFullYear() + 2;
let starter;

beforeAll(async () => {
  await migrate();
  starter = (await createAccount({ plan: "starter" })).key;
  vi.useFakeTimers({ toFake: ["Date"] });
});

afterAll(() => vi.useRealTimers());

async function publish(event, changed) {
  const body = JSON.stringify([event]);
  const timestamp = Date.now();
  const signature = await signIngest(collectorKey, timestamp, STEAM_SALE_COLLECTOR, body);
  const request = new Request(`${BASE}/v1/ingest/${STEAM_SALE_COLLECTOR}`, {
    method: "POST",
    body,
    headers: {
      "content-type": "application/json",
      "x-gda-timestamp": String(timestamp),
      "x-gda-signature": signature,
    },
  });
  const response = await post(request.clone());
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ changed, review: [] });
  vi.setSystemTime(timestamp + 60_000);
  return request;
}

function post(request) {
  return worker.fetch(
    request,
    { ...env, INGEST_KEY_STEAM_SALE_CALENDAR: collectorKey },
    createExecutionContext(),
  );
}

async function closingDate(year) {
  const response = await call(
    `/v1/prices/sale-calendar?region=us&store=steam&from=${year}-03-01&to=${year}-04-01`,
    { key: starter },
  );
  expect(response.status).toBe(200);
  const { data } = await response.json();
  expect(data).toMatchObject([{ id: `steam-spring-${year}` }]);
  return data[0].endsAt;
}

async function retryAfterCorrection(year, { alreadySaved }) {
  const spring = { season: "Spring", year, startsOn: `${year}-03-20`, endsOn: `${year}-03-27` };
  if (alreadySaved) await publish(spring, 1);
  const original = await publish(spring, alreadySaved ? 0 : 1);
  await publish({ ...spring, endsOn: `${year}-03-29` }, 1);
  expect(await closingDate(year)).toBe(`${year}-03-29T17:00:00.000Z`);

  const retry = await post(original);
  expect([200, 409]).toContain(retry.status);
  return closingDate(year);
}

it("keeps the corrected Steam closing date when the original request added the sale", async () => {
  const endsAt = await retryAfterCorrection(controlYear, { alreadySaved: false });
  expect(endsAt).toBe(`${controlYear}-03-29T17:00:00.000Z`);
});

describe("when the original request confirmed dates already on the calendar", () => {
  const saleYear = controlYear + 1;
  let endsAt;

  // Keep setup and HTTP failures outside the expected failure.
  beforeAll(async () => {
    endsAt = await retryAfterCorrection(saleYear, { alreadySaved: true });
  });

  it("bug 3c2cb3dc: retrying an unchanged update keeps the corrected Steam closing date", () => {
    expect(endsAt).toBe(`${saleYear}-03-29T17:00:00.000Z`);
  });
});
