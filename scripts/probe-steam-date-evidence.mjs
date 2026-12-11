import { spawnSync } from "node:child_process";
import {
  parseSteamDateEvidence,
  steamAppDetailsUrl,
  steamDateManifest,
} from "./steam-date-evidence.ts";

const pageRead = "/home/ubuntu/t3-handoff/tools/page-reader/page-read";
const applications = ["1245620", "1888160", "782330", "289070"];
const markets = ["us", "jp"];
const rows = [];
let complete = true;

for (const app of applications) {
  for (const market of markets) {
    const url = steamAppDetailsUrl(app, market);
    const result = spawnSync(
      pageRead,
      [
        url,
        "--fresh",
        "--tier",
        "plain",
        "--format",
        "html",
        "--caller",
        "game-data-api:roadmap-release-date-proof",
      ],
      { encoding: "utf8", maxBuffer: 8 * 1024 * 1024 },
    );
    const checkedAt = new Date();
    if (result.status !== 0 || !result.stderr.trimEnd().endsWith(` final=${url}`)) {
      console.error(`Steam ${app} ${market}: official response unavailable`);
      complete = false;
      continue;
    }

    let body;
    try {
      body = JSON.parse(result.stdout);
    } catch {
      console.error(`Steam ${app} ${market}: invalid JSON`);
      complete = false;
      continue;
    }

    const row = parseSteamDateEvidence(body, app, market, checkedAt);
    if (row) rows.push(row);
    else console.error(`Steam ${app} ${market}: no qualifying Windows date`);
  }
}

const manifest = steamDateManifest(rows);
if (!complete || manifest.length !== 6 || manifest.some((row) => row.product_id === "289070")) {
  console.error("The cohort needs manual review before producing a six-coordinate manifest.");
  process.exitCode = 1;
} else {
  process.stdout.write(`${JSON.stringify(manifest, null, 2)}\n`);
}
