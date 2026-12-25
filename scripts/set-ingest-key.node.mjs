import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("./set-ingest-key.sh", import.meta.url));

/** A home with a collector env file, and a `gh` that runs `work` before GitHub has the key. */
function setup(t, work) {
  const home = mkdtempSync(join(tmpdir(), "gda-set-key-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const envFile = join(home, "ingest.env");
  writeFileSync(envFile, "GDA_INGEST_URL=https://ingest.test\nGDA_INGEST_KEY_EPIC=old\n");
  chmodSync(envFile, 0o644);
  const bin = join(home, "gh");
  writeFileSync(
    bin,
    `#!/bin/bash
key=$(cat)
echo "$*" >> "${home}/calls"
cp "${envFile}" "${home}/env-at-call"
${work}
echo "$key" >> "${home}/sent"
`,
  );
  chmodSync(bin, 0o755);
  const run = (file = envFile, options = {}) =>
    spawn("bash", [script, "epic", "staging", file], {
      env: { PATH: `${home}:${process.env.PATH}`, HOME: home },
      stdio: ["ignore", "ignore", "pipe"],
      ...options,
    });
  return { home, envFile, run, read: (name) => readFileSync(join(home, name), "utf8") };
}

const exit = async (child) => (await once(child, "exit"))[0];
const keyIn = (text) => /^GDA_INGEST_KEY_EPIC=(.*)$/m.exec(text)?.[1];

test("sets the same key in GitHub and the env file, and names the repository", async (t) => {
  const { run, read, envFile } = setup(t, "");
  assert.equal(await exit(run()), 0);
  const key = keyIn(readFileSync(envFile, "utf8"));
  assert.match(key, /^[0-9a-f]{64}$/);
  assert.equal(read("sent").trim(), key);
  assert.match(read("calls"), /--repo TogetherWeOwn\/game-data-api\b/);
  assert.match(read("calls"), /--env staging\b/);
});

test("a readable env file does not make a readable backup of its keys", async (t) => {
  const { home, run } = setup(t, "");
  assert.equal(await exit(run()), 0);
  const files = readdirSync(home).filter((name) => name.startsWith("ingest.env"));
  assert.ok(files.some((name) => name.includes(".bak-")));
  for (const name of files.filter((name) => !name.endsWith(".lock")))
    assert.equal(statSync(join(home, name)).mode & 0o077, 0, name);
});

test("the env file keeps the old key until GitHub has the new one", async (t) => {
  const { run, read, envFile } = setup(t, "exit 1");
  assert.equal(await exit(run()), 1);
  assert.equal(keyIn(read("env-at-call")), "old");
  assert.equal(keyIn(readFileSync(envFile, "utf8")), "old");
});

test("an interruption while GitHub is updated still leaves both with the same key", async (t) => {
  const { home, run, read, envFile } = setup(t, `touch "$HOME/started"; sleep 1`);
  const child = run(envFile, { detached: true });
  while (!existsSync(join(home, "started"))) await new Promise((r) => setTimeout(r, 20));
  // A terminal sends Ctrl-C to the whole process group.
  process.kill(-child.pid, "SIGINT");
  await exit(child);
  assert.equal(keyIn(readFileSync(envFile, "utf8")), read("sent").trim());
});

test("two key changes never run together, even from different env files", async (t) => {
  const { home, run, read, envFile } = setup(t, `touch "$HOME/started"; sleep 1`);
  const other = join(home, "other.env");
  writeFileSync(other, "GDA_INGEST_KEY_EPIC=other\n");
  const first = run();
  while (!existsSync(join(home, "started"))) await new Promise((r) => setTimeout(r, 20));
  assert.equal(await exit(run(other)), 1);
  assert.equal(await exit(first), 0);
  assert.equal(keyIn(readFileSync(other, "utf8")), "other");
  assert.equal(read("sent").trim(), keyIn(readFileSync(envFile, "utf8")));
});
