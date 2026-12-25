#!/usr/bin/env node
import { execFile } from "node:child_process";
import { createHmac } from "node:crypto";
import { promisify } from "node:util";
import { BOARDS, boardLookupUrl } from "../src/age-ratings/boards.ts";
import { readBoardRating, readUskRating } from "./board-rating-pages.mjs";
import { pageReadMoved, storeAnswer } from "./collector-lib.mjs";
import { hostProblem } from "./public-host.mjs";

const exec = promisify(execFile);
const key = process.env.GDA_INGEST_KEY_AGE_RATINGS;
const pageRead = process.env.PAGE_READ ?? "/home/ubuntu/t3-handoff/bin/page-read";
const ingest = new URL("/v1/ingest/age-ratings", process.env.GDA_INGEST_URL);
if (!key || ingest.protocol !== "https:" || ingest.username || ingest.password) {
  throw new Error("Set a board collector key and an HTTPS Game Data API origin");
}

let lastTimestamp = 0;
async function post(body) {
  const text = JSON.stringify(body);
  const timestamp = (lastTimestamp = Math.max(lastTimestamp + 1, Date.now()));
  const signature = createHmac("sha256", key)
    .update(`${timestamp}.age-ratings.${text}`)
    .digest("hex");
  const response = await fetch(ingest, {
    method: "POST",
    body: text,
    headers: {
      "content-type": "application/json",
      "x-gda-timestamp": String(timestamp),
      "x-gda-signature": signature,
    },
    redirect: "error",
    signal: AbortSignal.timeout(20_000),
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`ratings_ingest_http_${response.status}`);
  }
  return response.json();
}

async function homeRating(board, title, url) {
  let page;
  try {
    const { stdout, stderr } = await exec(
      pageRead,
      [
        "--tier",
        "home",
        "--fresh",
        "--ttl",
        "0",
        "--caller",
        "game-data-api:DATA-BOARD-AGE-RATINGS",
        "-f",
        "html",
        "--",
        url,
      ],
      {
        maxBuffer: 8 * 1024 * 1024,
        timeout: 120_000,
        env: { PATH: process.env.PATH, HOME: process.env.HOME },
      },
    );
    const { answer } = storeAnswer(false, stdout, stderr, [new URL(url).hostname]);
    if (answer?.status === 200 && !pageReadMoved(stderr, url)) page = answer.body;
  } catch {
    throw new Error("board_home_read_failed");
  }
  if (!page) throw new Error("unexpected_board_document");
  return readBoardRating(board, title, page);
}

async function uskRating(title, url) {
  const response = await fetch(url, {
    headers: { Accept: "application/json" },
    redirect: "error",
    signal: AbortSignal.timeout(20_000),
  });
  const total = response.headers.get("X-WP-Total");
  if (
    !response.ok ||
    !response.headers.get("Content-Type")?.startsWith("application/json") ||
    !response.body ||
    !/^\d+$/.test(total ?? "")
  ) {
    await response.body?.cancel();
    throw new Error("unexpected_usk_response");
  }
  const decoder = new TextDecoder();
  let bytes = 0;
  let body = "";
  for await (const chunk of response.body) {
    bytes += chunk.byteLength;
    if (bytes > 512 * 1024) throw new Error("usk_response_too_large");
    body += decoder.decode(chunk, { stream: true });
  }
  return readUskRating(title, JSON.parse(body + decoder.decode()), Number(total));
}

async function collect(board) {
  const { job } = await post({ type: "due", board });
  if (!job) return;
  const { game_id, title, lease, reason, url } = job;
  if (job.board !== board || title !== title.trim() || url !== boardLookupUrl(board, title)) {
    throw new Error("invalid_board_job");
  }
  const log = { event: "board_rating_read", game_id, board, reason, url };
  console.log(JSON.stringify(log));
  const refusal = await hostProblem(new URL(url).hostname);
  if (refusal !== null) throw new Error(refusal);
  const facts = board === "USK" ? await uskRating(title, url) : await homeRating(board, title, url);
  if (facts === undefined) throw new Error("unverified_board_document");
  await post({ type: "result", lease, facts });
  console.log(
    JSON.stringify({
      ...log,
      event: "board_rating_recorded",
      status: facts ? "verified" : "unknown",
    }),
  );
}

for (const board of BOARDS) {
  try {
    await collect(board);
  } catch (error) {
    const code =
      error instanceof Error && /^[a-z0-9_]+$/.test(error.message)
        ? error.message
        : "board_collection_failed";
    console.error(JSON.stringify({ event: "board_rating_failed", board, code }));
    process.exitCode = 1;
  }
}
