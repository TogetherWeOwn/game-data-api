#!/usr/bin/env node
import { execFile } from "node:child_process";
import { createHmac } from "node:crypto";
import { promisify } from "node:util";
import {
  STEAM_SALE_COLLECTOR,
  STEAM_SALE_SOURCE,
  steamSaleFacts,
} from "../src/prices/steam-sale-source.ts";
import { pageReadMoved, storeAnswer } from "./collector-lib.mjs";
import { hostProblem } from "./public-host.mjs";
import { readSteamSalePage } from "./steam-sale-calendar-page.ts";

const exec = promisify(execFile);

async function collect() {
  const key = process.env.GDA_INGEST_KEY_STEAM_SALE_CALENDAR;
  const origin = process.env.GDA_INGEST_URL;
  if (!key || !origin) throw new Error("calendar_ingest_not_configured");
  const ingest = new URL(`/v1/ingest/${STEAM_SALE_COLLECTOR}`, origin);
  if (ingest.protocol !== "https:" || ingest.username || ingest.password)
    throw new Error("calendar_ingest_invalid_origin");
  const refusal = await hostProblem(new URL(STEAM_SALE_SOURCE).hostname);
  if (refusal !== null) throw new Error(refusal);
  const pageRead = process.env.PAGE_READ ?? "page-read";
  const { stdout, stderr } = await exec(
    pageRead,
    [
      "--tier",
      "home",
      "--fresh",
      "--ttl",
      "0",
      "--caller",
      "game-data-api:steam-sale-calendar",
      "--format",
      "html",
      "--",
      STEAM_SALE_SOURCE,
    ],
    {
      maxBuffer: 512 * 1024,
      timeout: 120_000,
      env: { PATH: process.env.PATH, HOME: process.env.HOME },
    },
  ).catch(() => {
    throw new Error("steamworks_unavailable");
  });
  const { answer } = storeAnswer(false, stdout, stderr, [new URL(STEAM_SALE_SOURCE).hostname]);
  if (answer?.status !== 200 || pageReadMoved(stderr, STEAM_SALE_SOURCE))
    throw new Error("steamworks_unavailable");
  const events = readSteamSalePage(answer.body);
  if (!steamSaleFacts(events)) throw new Error("steamworks_invalid_calendar");

  const body = JSON.stringify(events);
  const timestamp = String(Date.now());
  const signature = createHmac("sha256", key)
    .update(`${timestamp}.${STEAM_SALE_COLLECTOR}.${body}`)
    .digest("hex");
  const response = await fetch(ingest, {
    method: "POST",
    body,
    redirect: "error",
    signal: AbortSignal.timeout(30_000),
    headers: {
      "content-type": "application/json",
      "x-gda-timestamp": timestamp,
      "x-gda-signature": signature,
    },
  }).catch(() => {
    throw new Error("calendar_ingest_unavailable");
  });
  if (response.status === 403) {
    const reply = await response.json().catch(() => null);
    if (reply?.error?.code === "ingest_disabled") {
      console.log(
        JSON.stringify({ event: "steam_sale_calendar_skipped", reason: "ingest_disabled" }),
      );
      return;
    }
    throw new Error("calendar_ingest_http_403");
  }
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`calendar_ingest_http_${response.status}`);
  }
  const { changed, review } = await response.json();
  console.log(
    JSON.stringify({ event: "steam_sale_calendar_refresh", read: events.length, changed, review }),
  );
  if (review.length) process.exitCode = 1;
}

await collect().catch((error) => {
  const message = /^[a-z_0-9]+$/.test(error.message) ? error.message : "unexpected_calendar_error";
  console.error(JSON.stringify({ event: "steam_sale_calendar_refresh_failed", code: message }));
  process.exitCode = 1;
});
