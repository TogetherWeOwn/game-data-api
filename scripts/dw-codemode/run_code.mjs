#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";

const HOST = /^ts-gda-codemode\.[a-z0-9-]+\.workers\.dev$/;

export async function runCode(code, { url = process.env.GDA_CODEMODE_URL, token = process.env.GDA_CODEMODE_TOKEN } = {}) {
  const endpoint = new URL(url);
  if (endpoint.protocol !== "https:" || !HOST.test(endpoint.host) || endpoint.origin + "/" !== endpoint.href) {
    throw new Error("GDA_CODEMODE_URL must be the trial's workers.dev origin");
  }
  if (!token || !/^[a-f0-9]{64}$/.test(token)) throw new Error("GDA_CODEMODE_TOKEN is missing or invalid");
  const response = await fetch(new URL("/run_code", endpoint), {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "text/plain; charset=utf-8" },
    body: code,
    redirect: "error",
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new Error(`run_code returned HTTP ${response.status}`);
  return response.json();
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    if (process.argv.length !== 3) throw new Error("Usage: run_code.mjs <snippet.js>");
    console.log(JSON.stringify(await runCode(await readFile(process.argv[2], "utf8"))));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
