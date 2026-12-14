import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { EXAMPLE_GAME } from "../src/public-api.ts";
import { sdkQuickstart } from "../src/site/sdk-quickstart.ts";
import { verifyDealsExample } from "./verify-sdk-deals.mjs";

const [artifact, origin] = process.argv.slice(2);
const root = fileURLToPath(new URL("../", import.meta.url));
const manifest = await readFile(join(artifact, "SHA256SUMS"), "utf8");
const [, tarballHash, filename, contractHash] =
  manifest.match(
    /^([a-f0-9]{64})  (togetherweown-game-data-client-\d+\.\d+\.\d+\.tgz)\n([a-f0-9]{64})  openapi\.json\n$/,
  ) ?? [];
assert.ok(filename, "Expected checksums for the versioned tarball and OpenAPI snapshot");
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const releasePath = `/sdk/${sha256(manifest)}`;

async function download(path, headers = {}) {
  const response = await fetch(new URL(path, origin), {
    headers,
    signal: AbortSignal.timeout(15_000),
  });
  assert.equal(response.status, 200, path);
  return Buffer.from(await response.arrayBuffer());
}

if (origin) {
  // A new Worker version reaches every edge instance a little after the deploy returns, and /docs
  // allows 5 minutes of caching, so ask past caches and wait out that window before failing.
  const files = [filename, "openapi.json", "SHA256SUMS"];
  let docs = "";
  for (let attempt = 1; attempt <= 60; attempt++) {
    docs = (await download("/docs", { "Cache-Control": "no-cache" })).toString();
    if (files.every((file) => docs.includes(`href="${releasePath}/${file}"`))) break;
    if (attempt < 60) await sleep(5_000);
  }
  const linked =
    [...new Set(docs.match(/\/sdk\/[0-9a-f]{64}(?=\/)/g))].join(", ") || "no SDK release";
  for (const file of files) {
    assert.ok(
      docs.includes(`href="${releasePath}/${file}"`),
      `Missing release link for ${file} after 5 minutes; /docs links ${linked}`,
    );
  }
  assert.ok(docs.includes('href="#typescript-deals"'), "Missing SDK deals example link");
  assert.equal((await download(`${releasePath}/SHA256SUMS`)).toString(), manifest);
}
const archive = resolve(artifact, filename);
const tarball = origin ? await download(`${releasePath}/${filename}`) : await readFile(archive);
const spec = origin
  ? await download(`${releasePath}/openapi.json`)
  : await readFile(join(artifact, "openapi.json"));
assert.equal(sha256(tarball), tarballHash);
assert.equal(sha256(spec), contractHash);
const contract = JSON.parse(spec);
assert.equal(
  contract.paths["/v1/games/external/{provider}/{externalId}"].get.operationId,
  "getGameByExternalId",
);

const work = await mkdtemp(join(tmpdir(), "gda-sdk-"));
try {
  const run = (command, args) =>
    execFileSync(command, args, { cwd: work, stdio: "inherit", timeout: 60_000 });
  await writeFile(
    join(work, "package.json"),
    '{"name":"sdk-quickstart","private":true,"type":"module"}\n',
  );
  await writeFile(join(work, filename), tarball);
  run("npm", [
    "install",
    "--offline",
    "--ignore-scripts",
    "--no-audit",
    "--no-fund",
    `./${filename}`,
  ]);
  const installed = join(work, "node_modules/@togetherweown/game-data-client");
  assert.deepEqual(await readFile(join(installed, "dist/openapi.json")), spec);
  await writeFile(join(work, "lookup.mts"), sdkQuickstart(EXAMPLE_GAME.steamAppId) + "\n");
  await copyFile(join(installed, "examples/deals.mts"), join(work, "deals.mts"));
  run(process.execPath, [
    join(root, "node_modules/typescript/bin/tsc"),
    "--noEmit",
    "--strict",
    "--module",
    "nodenext",
    "--target",
    "es2024",
    "--typeRoots",
    join(root, "node_modules/@types"),
    "--types",
    "node",
    "lookup.mts",
    "deals.mts",
  ]);
  await verifyDealsExample(work);
  if (process.env.GDA_KEY) {
    assert.ok(process.env.GDA_URL, "Set GDA_URL when verifying an authenticated lookup");
    run(process.execPath, ["lookup.mts"]);
  } else {
    await writeFile(
      join(work, "import.mjs"),
      `import { createGameDataClient } from "@togetherweown/game-data-client";
if (typeof createGameDataClient().request !== "function") throw new Error("Missing SDK request export");\n`,
    );
    run(process.execPath, ["import.mjs"]);
  }
  console.log(
    `SDK ${filename} installed and typechecked on Node ${process.versions.node}, revision ${releasePath.split("/").at(-1)}`,
  );
} finally {
  await rm(work, { recursive: true, force: true });
}
