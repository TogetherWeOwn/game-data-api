// The price-alert shadow proof on one disposable test site, with synthetic data and fake Steam, DNS and receiver
// services (test-site-worker.mjs, TEST_SITE_ALERT_SHADOW=on). One proof in two halves that share only a data file:
//   run.mjs local <run dir>               the site half offline: checks, the site in workerd, the proof, rollback,
//                                         cleanup; it writes <run dir>/verifier-input.json
//   run.mjs hosted precheck|proof|finish  the site half in the Test site deploy job, around its deploy and delete steps
//   run.mjs build <candidate tree> <bundle dir>       the candidate's own build, in a container, no site or secret
//   run.mjs verify <input> <candidate tree> <out dir>  the candidate half: three verifier passes, no site or secret
//   run.mjs ledger <candidate tree> <out dir>          the ledger's own regression cases (ledger.test.ts) on the candidate
//   run.mjs totals <ledger>               write charges per run and for the key, from the ledger
//   run.mjs observe <ledger> <run> <rows> [final]   record a late D1 total for a run (never adds, never lowers)
//   run.mjs check <bundle dir> [site url]  compare a bundle's bytes, and a site's commit, with pins.json
// The price-alert recovery rehearsal is a separate run on its own fresh site, key, ledger and plan (recovery.json):
//   run.mjs recovery <run dir> site                      the deploy job's half offline
//   REPLAY_RESULT=success|failure FETCHED=true run.mjs recovery <run dir> apply <replay dir>
//                                                        the apply job's half offline: the replay's outcome and whether
//                                                        its files arrived whole, as the workflow passes them
//   run.mjs hosted recovery-precheck|recovery-site       in the deploy job: checks, then hold, readings and exports
//   run.mjs replay <candidate tree> <exports> <out dir>  the candidate's recovery tool, in a container, no site or secret
//   run.mjs hosted recovery-apply|recovery-finish        in the apply job: the checked release, rollback, the total
// Before any setup the bundle's actual bytes must equal pins.json, and every earlier charge for the key plus this
// run's whole plan must fit the cap (writes.mjs). The cap limits the plan: hosted D1 counts arrive late, so nothing
// stops a run at runtime that writes more than it planned. Exit codes: 0 passed, 3 refused before setup, 4 safe stop,
// 1 a check failed, 5 the total was over the run's holds, unknown or contradictory, 2 an invalid observation.
// The site half never runs candidate code. Only `build`, `verify` and `replay` run it, and only in a pinned container.
// Env: SITE_KEY, CAP, BUDGET_<step>=rows, FAULT_AT=<step>, COUNTS=delayed|missing (local), BUILD (local),
// DEPLOY_OUTCOME, SITE_HALF and MIGRATION_ROWS (hosted finish, as the workflow passes them).
import { createHash, createHmac } from "node:crypto";
import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
  appendFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, resolve } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { fileURLToPath } from "node:url";
import { BEFORE_SETUP, append, charged, entries, runs } from "./writes.mjs";
import {
  checkRelease,
  replayProblems,
  holdStatement,
  LIFT_SQL,
  oneLine,
  SNAPSHOT_SQL,
  startOf,
} from "./recovery-sql.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const CF_CANONICAL = "https://api.cloudflare.com/client/v4";
const CF_API = process.env.TEST_SITE_CLOUDFLARE_API ?? CF_CANONICAL;
// a simulated Cloudflare API gets a fixed test token, as test_site_sweep.py's client does: a real one goes only to Cloudflare
const CF_TOKEN =
  CF_API === CF_CANONICAL ? process.env.CLOUDFLARE_API_TOKEN : "test-only-not-a-cloudflare-token";
const CHECKOUT = resolve(HERE, "../../..");
const [MODE, ARG, ...REST] = process.argv.slice(2);
const pins = JSON.parse(readFileSync(process.env.PINS ?? `${HERE}/pins.json`, "utf8"));
// The recovery rehearsal (run.mjs recovery, replay, hosted recovery-*) is its own run, on its own fresh site and key,
// with its own plan: it never shares a site, ledger or write count with the shadow proof.
const RECOVERY =
  MODE === "recovery" || MODE === "replay" || (MODE === "hosted" && /^recovery-/.test(ARG ?? ""));
const budget = JSON.parse(
  readFileSync(`${HERE}/${RECOVERY ? "recovery.json" : "budget.json"}`, "utf8"),
);
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
// A row count is a safe nonnegative integer. Text from the environment or the command line must be plain digits.
const isRows = (n) => Number.isSafeInteger(n) && n >= 0;
const parseRows = (text) => (/^(0|[1-9][0-9]*)$/.test(text ?? "") ? Number(text) : NaN);

function manifest(dir) {
  // every file the site runs: worker/ and migrations/, by path
  const out = {};
  for (const sub of ["worker", "migrations"])
    for (const f of readdirSync(`${dir}/${sub}`).sort())
      out[`${sub}/${f}`] = sha256(readFileSync(`${dir}/${sub}/${f}`));
  return out;
}
function bytesDiffer(dir) {
  const actual = manifest(dir);
  return [...new Set([...Object.keys(actual), ...Object.keys(pins.bundle)])]
    .sort()
    .filter((f) => actual[f] !== pins.bundle[f])
    .map(
      (f) => `${f}: ${!(f in actual) ? "missing" : !(f in pins.bundle) ? "not pinned" : "changed"}`,
    );
}

// ---- The candidate half. The candidate's install, build and tests run only in a pinned container: no host token,
// environment variable or mount but a scratch copy of its tracked files, and no network except for npm's install.
// The host reads its checkout and never writes it, and takes back only the container's output and plain files.
// The Docker Official Image by its index digest, from Docker's own copy on Amazon ECR Public: Docker Hub throttles
// anonymous pulls from shared runner addresses. Docker checks every pulled byte against the digest.
const IMAGE =
  "public.ecr.aws/docker/library/node:24-bookworm-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8";
const NPM_CACHE = process.env.SANDBOX_NPM_CACHE; // local: install offline from this npm cache, mounted read-only
const DOCKER = ["run", "--rm", "--cap-drop", "ALL", "--security-opt", "no-new-privileges"];
const ENV = ["HOME=/tmp", "CI=true", "NO_COLOR=1"]; // CI=true makes vitest colour piped output
const CA = "/etc/ssl/certs/ca-certificates.crt"; // workerd's roots
function sandbox(dir, command, { net = false, volumes = [] } = {}) {
  const args = [...DOCKER, "--network", net ? "bridge" : "none", "--workdir", "/w"];
  args.push(
    "--user",
    `${process.getuid()}:${process.getgid()}`,
    ...ENV.flatMap((e) => ["--env", e]),
  );
  for (const v of [`${CA}:${CA}:ro`, `${dir}:/w`, ...volumes]) args.push("--volume", v);
  const run = spawnSync("docker", [...args, IMAGE, ...command], {
    encoding: "utf8",
    timeout: 600_000,
    maxBuffer: 1 << 28,
  });
  return { status: run.status, text: stripVTControlCharacters(`${run.stdout}${run.stderr}`) };
}
// A fresh copy of the pinned commit's tracked files, without .git. Whatever a container changes there is thrown away.
function copyTracked(src, dir) {
  mkdirSync(dir);
  const tree = spawnSync("git", ["-C", src, "archive", "--format=tar", pins.commit], {
    maxBuffer: 1 << 30,
  });
  if (tree.status !== 0 || spawnSync("tar", ["-x", "-C", dir], { input: tree.stdout }).status !== 0)
    throw new Error(`could not copy ${pins.commit} from ${src}`);
  return dir;
}
function install(dir) {
  const cache = NPM_CACHE ? ["--offline", "--cache", "/npm-cache"] : [];
  const run = sandbox(dir, ["npm", "ci", "--ignore-scripts", "--no-audit", "--no-fund", ...cache], {
    net: !NPM_CACHE,
    volumes: NPM_CACHE ? [`${NPM_CACHE}:/npm-cache:ro`] : [],
  });
  if (run.status !== 0) throw new Error(`npm ci exited ${run.status}: ${run.text.slice(-500)}`);
  return `${dir}/node_modules`;
}
// Why src may not run as the pinned candidate: it is not the clean pinned commit, or pins.json does not describe that
// commit. The record names the commit's tree, the base and source it merges, in that order, and the hash of every
// migration it holds (frozen: those it adds over base), so a record carried over from another build is refused.
function pinnedCheckoutProblems(src) {
  const git = (...args) => spawnSync("git", ["-C", src, ...args], { maxBuffer: 1 << 30 });
  const text = (...args) =>
    git(...args)
      .stdout?.toString()
      .trim();
  if (
    text("rev-parse", "HEAD") !== pins.commit ||
    text("status", "--porcelain", "--untracked-files=no") !== ""
  )
    return [`${src} is not the clean pinned commit ${pins.commit}`];
  const header = text("cat-file", "commit", pins.commit).split("\n\n")[0].split("\n");
  const field = (name) =>
    header.filter((l) => l.startsWith(`${name} `)).map((l) => l.slice(name.length + 1));
  const problems = [];
  if (field("tree")[0] !== pins.tree)
    problems.push(`tree ${pins.tree} is not the commit's ${field("tree")[0]}`);
  if (field("parent").join() !== `${pins.base},${pins.source}`)
    problems.push(
      `base ${pins.base} and source ${pins.source} are not the commit's parents ${field("parent")}`,
    );
  if ("patches" in pins)
    problems.push("patches are listed, but the pinned commit is built as it is");
  const migrations = {};
  for (const line of text("ls-tree", pins.commit, "migrations/").split("\n").filter(Boolean)) {
    const [meta, path] = line.split("\t");
    migrations[path.slice("migrations/".length)] = sha256(
      git("cat-file", "blob", meta.split(" ")[2]).stdout,
    );
  }
  for (const [file, hash] of Object.entries(migrations))
    if (pins.bundle[`migrations/${file}`] !== hash)
      problems.push(`bundle migrations/${file} is not the commit's`);
  for (const [file, hash] of Object.entries(pins.frozen ?? {}))
    if (migrations[file] !== hash) problems.push(`frozen ${file} is not the commit's`);
  return problems;
}
const scratch = () => mkdtempSync(`${tmpdir()}/alert-shadow-`);
const discard = (dir) => {
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {} // a container can leave files it made unremovable; the runner discards its temp directory anyway
};

// build: the candidate's own test-site build, as Deploy preview runs it, writing only into <bundle dir>
function build(src, bundle) {
  const problems = pinnedCheckoutProblems(src);
  if (problems.length) {
    console.log(`REFUSED ${problems.join("; ")}`);
    return 3;
  }
  const work = scratch();
  try {
    const dir = copyTracked(src, `${work}/build`);
    install(dir);
    mkdirSync(bundle, { recursive: true });
    const run = sandbox(dir, ["bash", ".github/scripts/test-site-build.sh", "/bundle"], {
      volumes: [`${bundle}:/bundle`],
    });
    console.log(run.text);
    if (run.status !== 0) throw new Error(`the build exited ${run.status}`);
    const odd = readdirSync(bundle, { recursive: true, withFileTypes: true }).filter(
      (e) => !e.isFile() && !e.isDirectory(),
    );
    if (odd.length) throw new Error(`the build left a link or special file: ${odd[0].name}`);
  } catch (error) {
    console.log(`FAILED ${String(error).slice(0, 500)}`);
    return 1;
  } finally {
    discard(work);
  }
  console.log(`BUILT ${bundle}`);
  return 0;
}
if (MODE === "build") process.exit(build(ARG, REST[0]));

// A fresh copy of the pinned candidate with ledger.ts as test/zz-ledger.ts, one test file and a CANDIDATE_DB binding,
// run in its own container. A candidate file in the way is refused, never replaced.
function inCandidate(src, nodeModules, dir, test, text) {
  copyTracked(src, dir);
  const cfg = `${dir}/vitest.config.ts`;
  const is = (path, kind) => lstatSync(path, { throwIfNoEntry: false })?.[kind]() === true;
  const added = ["test/zz-ledger.ts", test];
  if (
    !is(cfg, "isFile") ||
    !is(`${dir}/test`, "isDirectory") ||
    added.some((f) => lstatSync(`${dir}/${f}`, { throwIfNoEntry: false }))
  )
    throw new Error(
      `${dir}: the candidate has its own ${added.join(" or ")}, or links its test files`,
    );
  writeFileSync(
    cfg,
    readFileSync(cfg, "utf8").replace(
      'd1Databases: { UNMIGRATED_DB: "unmigrated" }',
      'd1Databases: { UNMIGRATED_DB: "unmigrated", CANDIDATE_DB: "candidate" }',
    ),
  );
  cpSync(`${HERE}/ledger.ts`, `${dir}/test/zz-ledger.ts`);
  writeFileSync(`${dir}/${test}`, text);
  return sandbox(
    dir,
    ["npx", "--no-install", "vitest", "run", test, "--silent=false"].concat(
      ["--configLoader", "runner"], // node_modules is read-only: load the config without writing a bundle into it
    ),
    { volumes: [`${nodeModules}:/w/node_modules:ro`] },
  );
}
// One verifier pass per container on the readings the site half exported. Nothing here reaches the site, a secret or
// the ledger.
function verifier(src, nodeModules, work, out, name, input) {
  const run = inCandidate(
    src,
    nodeModules,
    `${work}/pass-${name}`,
    "test/zz-verify.test.ts",
    readFileSync(`${HERE}/verify.test.ts`, "utf8").replace("__INPUT__", () =>
      JSON.stringify(input),
    ),
  );
  writeFileSync(`${out}/verifier-${name}.log`, run.text);
  const verdict = JSON.parse(run.text.match(/^VERIFY (.*)$/m)?.[1] ?? "null");
  const dump = JSON.parse(run.text.match(/^DUMP (.*)$/m)?.[1] ?? "null");
  if (run.status !== 0 || !verdict || !dump)
    throw new Error(`verifier ${name} exited ${run.status}`);
  writeFileSync(`${out}/verifier-${name}.dump.json`, JSON.stringify(dump));
  return { verdict, dump };
}
// A: a faulty candidate must be refused. B: a later pass on A's databases keeps refusing and its reference replay
// raises the site's drops. C: a fresh clean attempt passes with the same drops. Anything else fails.
function verify(file, src, out) {
  mkdirSync(out, { recursive: true });
  const say = (kind, data) => {
    const line = `${kind} ${JSON.stringify(data)}`;
    console.log(line);
    appendFileSync(`${out}/results.jsonl`, line + "\n");
  };
  const problems = pinnedCheckoutProblems(src);
  if (problems.length) {
    say("REFUSED", { reason: problems.join("; ") });
    return 3;
  }
  let input = null;
  try {
    input = JSON.parse(readFileSync(file, "utf8"));
  } catch {}
  const exported = (x, fault) =>
    Number.isSafeInteger(x?.at) &&
    Array.isArray(x.rules) &&
    Array.isArray(x.captures) &&
    typeof x.catalog === "object" &&
    x.previous === null &&
    x.fault === fault;
  if (
    !(
      input?.commit === pins.commit &&
      exported(input.a, "malformed JSON") &&
      exported(input.b, null) &&
      exported(input.c, null) &&
      Array.isArray(input.siteDrops)
    )
  ) {
    say("FAILED", { reason: `no valid verifier input for ${pins.commit} in ${file}` });
    return 1;
  }
  const drops = (v) =>
    JSON.stringify(
      v.referenceDrops.map(
        (d) =>
          `${d.product_id}:${d.previous_minor}->${d.final_minor}@${new Date(d.observed_at).toISOString()}`,
      ),
    );
  const site = JSON.stringify(input.siteDrops);
  const verdicts = {};
  const work = scratch();
  try {
    const nodeModules = install(copyTracked(src, `${work}/install`));
    const pass = (name, data) => verifier(src, nodeModules, work, out, name, data);
    const a = pass("a", input.a);
    verdicts.a = a.verdict;
    if (
      !(
        a.verdict.pass === "failed" &&
        /malformed JSON/.test(a.verdict.detail) &&
        a.verdict.gate.allowed === false
      )
    )
      throw new Error("verifier A did not refuse");
    verdicts.b = pass("b", { ...input.b, previous: a.dump }).verdict;
    if (
      !(
        verdicts.b.pass === "match" &&
        verdicts.b.gate.allowed === false &&
        /failed/.test(verdicts.b.gate.reason)
      )
    )
      throw new Error("verifier B did not keep refusing");
    say("DROPS", { site: input.siteDrops, verifierB: JSON.parse(drops(verdicts.b)) });
    if (!(input.siteDrops.length === 2 && drops(verdicts.b) === site))
      throw new Error("the reference replay did not raise the site's drops");
    verdicts.c = pass("c", input.c).verdict;
    if (
      !(
        verdicts.c.pass === "match" &&
        verdicts.c.gate.allowed === true &&
        drops(verdicts.c) === site
      )
    )
      throw new Error("a fresh clean attempt did not pass");
  } catch (error) {
    say("FAILED", { error: String(error).slice(0, 300), verdicts });
    return 1;
  } finally {
    discard(work);
  }
  say("VERIFIED", verdicts);
  return 0;
}
if (MODE === "verify") process.exit(verify(ARG, REST[0], REST[1]));

// The ledger's regression cases on the pinned candidate, as a verifier pass runs: on both stores, a missing or repeated
// part stops a replay before anything is applied, and the gate refuses a pass behind live or a capture at its cap,
// while whole multipart, retried and gapped captures verify.
function ledgerCases(src, out) {
  mkdirSync(out, { recursive: true });
  const problems = pinnedCheckoutProblems(src);
  if (problems.length) {
    console.log(`REFUSED ${problems.join("; ")}`);
    return 3;
  }
  const work = scratch();
  try {
    const nodeModules = install(copyTracked(src, `${work}/install`));
    const run = inCandidate(
      src,
      nodeModules,
      `${work}/cases`,
      "test/zz-ledger.test.ts",
      readFileSync(`${HERE}/ledger.test.ts`, "utf8"),
    );
    writeFileSync(`${out}/ledger-cases.log`, run.text);
    console.log(run.status === 0 ? "PASSED" : `FAILED vitest exited ${run.status}`);
    return run.status === 0 ? 0 : 1;
  } finally {
    discard(work);
  }
}
if (MODE === "ledger") process.exit(ledgerCases(ARG, REST[0]));

// The recovery rehearsal's candidate half: the pinned candidate's own scripts/alert-recovery.mjs on the exports the
// site half took, in one container with no credential, network or site. It prints the candidate's hold, snapshot and
// end statements, its release for the hold, and its answers to a stale ending export and a stale starting export.
// Its files are data: the apply half applies only what it renders itself.
const REPLAY = `set -u
export PATH=/shim:$PATH
mkdir -p out
node scripts/alert-recovery.mjs hold rehearsal in/start.sql > out/hold.sql; echo $? > out/hold.code
node scripts/alert-recovery.mjs snapshot > out/snapshot.sql; echo $? > out/snapshot.code
node scripts/alert-recovery.mjs end > out/end.sql; echo $? > out/end.code
node scripts/alert-recovery.mjs release in/start.sql in/end.sql in/final.json > out/release.sql 2> out/release.err; echo $? > out/release.code
node scripts/alert-recovery.mjs release in/start.sql in/stale.sql in/final.json > out/stale-end.sql 2> out/stale-end.err; echo $? > out/stale-end.code
node scripts/alert-recovery.mjs release in/stale.sql in/end.sql in/final.json > out/stale-start.sql 2> out/stale-start.err; echo $? > out/stale-start.code
`;
// The copy holds exactly the pinned commit's tracked files, so it is clean at that commit. The image has no git: this
// answers the tool's two questions so and refuses any other.
const GIT_SHIM = `#!/bin/sh
case "$*" in
  *" rev-parse HEAD") echo ${pins.commit} ;;
  *" status --porcelain "*) ;;
  *) echo "git shim: $*" >&2; exit 2 ;;
esac
`;
const REPLAY_INPUT = ["start.sql", "stale.sql", "end.sql", "final.json"];
const CREDENTIALS = [
  "CLOUDFLARE_API_TOKEN",
  "TEST_SITE_SIGNING_SEED",
  "GH_TOKEN",
  "GITHUB_TOKEN",
  "ACTIONS_RUNTIME_TOKEN",
  "ACTIONS_ID_TOKEN_REQUEST_TOKEN",
];
function replay(src, input, out) {
  mkdirSync(out, { recursive: true });
  // an earlier replay's pass into this directory never stands for this one
  for (const f of ["replay.json", "release.sql"]) rmSync(`${out}/${f}`, { force: true });
  const say = (kind, data) => {
    const line = `${kind} ${JSON.stringify(data)}`;
    console.log(line);
    appendFileSync(`${out}/results.jsonl`, line + "\n");
  };
  const held = CREDENTIALS.filter((k) => process.env[k]);
  const tool = spawnSync("git", [
    "-C",
    src,
    "cat-file",
    "blob",
    `${pins.commit}:scripts/alert-recovery.mjs`,
  ]);
  const missing = REPLAY_INPUT.filter(
    (f) => lstatSync(`${input}/${f}`, { throwIfNoEntry: false })?.isFile() !== true,
  );
  const problems = [
    ...(held.length
      ? [`candidate code runs here, so no credential may be set: ${held.join(", ")}`]
      : []),
    ...pinnedCheckoutProblems(src),
    ...(tool.status === 0 && sha256(tool.stdout) === pins.tool?.["scripts/alert-recovery.mjs"]
      ? []
      : ["the candidate's scripts/alert-recovery.mjs is not the reviewed one"]),
    ...(missing.length ? [`the site half's evidence lacks ${missing.join(", ")}`] : []),
  ];
  if (problems.length) {
    say("REFUSED", { reason: problems.join("; ") });
    return 3;
  }
  const work = scratch();
  try {
    const nodeModules = install(copyTracked(src, `${work}/install`));
    const dir = copyTracked(src, `${work}/replay`);
    mkdirSync(`${dir}/in`);
    for (const f of REPLAY_INPUT) cpSync(`${input}/${f}`, `${dir}/in/${f}`);
    mkdirSync(`${work}/shim`);
    writeFileSync(`${work}/shim/git`, GIT_SHIM, { mode: 0o755 });
    const run = sandbox(dir, ["sh", "-c", REPLAY], {
      volumes: [`${nodeModules}:/w/node_modules:ro`, `${work}/shim:/shim:ro`],
    });
    writeFileSync(`${out}/replay.log`, run.text);
    const file = (f) => readFileSync(`${dir}/out/${f}`, "utf8");
    const code = (f) => (/^\d+\n?$/.test(file(`${f}.code`)) ? Number(file(`${f}.code`)) : null);
    const release = file("release.sql");
    const refusal = (c) => ({
      code: code(c),
      sql: file(`${c}.sql`),
      error: file(`${c}.err`).slice(-600),
    });
    const record = {
      commit: pins.commit,
      status: run.status,
      codes: { hold: code("hold"), snapshot: code("snapshot"), end: code("end") },
      statements: { hold: file("hold.sql"), snapshot: file("snapshot.sql"), end: file("end.sql") },
      cases: {
        release: { code: code("release"), error: file("release.err").slice(-600) },
        "stale-end": refusal("stale-end"),
        "stale-start": refusal("stale-start"),
      },
      releaseSha256: sha256(release),
    };
    // Only a replay that passed leaves a release, and replay.json, written last, says so. This is the replay job itself,
    // so its result is success exactly when the record passes.
    const problems = replayProblems(record, release, "success");
    if (problems.length) {
      say("FAILED", { problems });
      return 1;
    }
    writeFileSync(`${out}/release.sql`, release);
    writeFileSync(`${out}/replay.json`, JSON.stringify({ ...record, passed: true }));
    say("REPLAYED", {
      release: record.cases.release.code,
      staleEnd: record.cases["stale-end"].code,
      staleStart: record.cases["stale-start"].code,
      errors: Object.fromEntries(
        Object.entries(record.cases).map(([c, v]) => [c, v.error.split("\n")[0]]),
      ),
    });
    return 0;
  } catch (error) {
    say("FAILED", { error: String(error).slice(0, 500) });
    return 1;
  } finally {
    discard(work);
  }
}
if (MODE === "replay") process.exit(replay(ARG, REST[0], REST[1]));

if (MODE === "totals" || MODE === "check") {
  if (MODE === "totals") {
    const all = runs(entries(ARG));
    for (const [run, r] of all)
      console.log(
        JSON.stringify({
          run,
          state: r.state,
          charge: r.charge,
          held: r.held,
          floor: r.floor,
          finals: [...r.finals],
          closed: r.closed?.code ?? null,
          unsettled: r.unsettled,
          observed: r.observed ?? null,
        }),
      );
    console.log(
      JSON.stringify({ key: basename(ARG), total: charged(entries(ARG)), cap: budget.cap }),
    );
  } else {
    cpSync(
      `${CHECKOUT}/.github/scripts/test-site-worker.mjs`,
      `${ARG}/worker/test-site-worker.mjs`,
    ); // as test-site-deploy.sh does
    const differ = bytesDiffer(ARG);
    // with a site, its health check must answer 200 with the pinned commit
    let health = null;
    if (REST[0]) {
      const response = await fetch(`${REST[0]}/v1/health`, {
        headers: { "User-Agent": "game-data-api-test-site-smoke/1.0" },
      }).catch(() => null);
      const json = await response?.json().catch(() => null);
      health = { status: response?.status ?? null, commit: json?.commit ?? null };
    }
    const healthy = !health || (health.status === 200 && health.commit === pins.commit);
    console.log(
      JSON.stringify({
        bytesMatch: differ.length === 0,
        differ,
        ...(health && {
          healthStatus: health.status,
          healthCommit: health.commit,
          commitMatches: health.commit === pins.commit,
        }),
      }),
    );
    process.exit(differ.length || !healthy ? 1 : 0);
  }
  process.exit(0);
}

// One process per key at a time: a kernel lock that dies with its holder. A run it finds unclosed is a dead one.
const HOSTED = MODE === "hosted";
const KEY = process.env.SITE_KEY ?? "pr343";
const RUN =
  MODE === "local" || MODE === "recovery"
    ? resolve(ARG)
    : MODE === "observe"
      ? dirname(resolve(ARG))
      : `${process.env.RUNNER_TEMP}/${RECOVERY ? "alert-recovery" : "alert-shadow"}`;
const LEDGER =
  MODE === "observe"
    ? resolve(ARG)
    : (process.env.LEDGER ??
      (HOSTED ? `${RUN}/writes-${KEY}.jsonl` : `${dirname(RUN)}/writes-${KEY}.jsonl`));
mkdirSync(RUN, { recursive: true });
mkdirSync(dirname(LEDGER), { recursive: true });
const say = (kind, data) => {
  const line = `${kind} ${JSON.stringify(data)}`;
  console.log(line);
  appendFileSync(`${RUN}/results.jsonl`, line + "\n");
};
if (!process.env.ALERT_SHADOW_LOCKED) {
  const held = spawnSync(
    "flock",
    ["-n", "-E", "75", `${LEDGER}.lock`, process.execPath, ...process.argv.slice(1)],
    { stdio: "inherit", env: { ...process.env, ALERT_SHADOW_LOCKED: "1" } },
  );
  if (held.status === 75) {
    say("REFUSED", {
      reason: `another process holds the ledger for ${KEY}`,
      ledger: LEDGER,
      stateTouched: false,
    });
    process.exit(3);
  }
  process.exit(held.status ?? 1);
}
if (MODE === "observe") {
  const rows = parseRows(REST[1]);
  const run = runs(entries(LEDGER)).get(REST[0]);
  const final = REST[2] === "final";
  const refuse = (reason) => {
    say("REFUSED", { reason });
    process.exit(2);
  };
  if (!run?.open || !isRows(rows) || ![undefined, "final"].includes(REST[2]) || REST.length > 3)
    refuse(
      `invalid observation ${JSON.stringify(REST)}: needs a run in the ledger, plain digits and optionally final`,
    );
  if (final && run.deployed && !run.holds.has("migrations"))
    refuse(
      `${REST[0]} deployed but the rows its migrations wrote are not on record, so no final can be checked against them`,
    );
  if (final && rows < run.floor)
    refuse(
      `final ${rows} for ${REST[0]} is under the ${run.floor} rows the ledger already proves (largest reading, counted steps, migrations once deployed)`,
    );
  append(LEDGER, { t: "observed", run: REST[0], rows, final, by: "observe" });
  const r = runs(entries(LEDGER)).get(REST[0]);
  console.log(
    JSON.stringify({
      run: REST[0],
      state: r.state,
      charge: r.charge,
      held: r.held,
      floor: r.floor,
      total: charged(entries(LEDGER)),
    }),
  );
  process.exit(r.state === "conflict" || r.charge > r.held ? 5 : 0);
}

// A local apply without its replay dir or the two values the workflow passes cannot confirm or release: refuse it
// before the site starts or the ledger changes, so the corrected command still finds the run open.
if (MODE === "recovery" && REST[0] === "apply") {
  const missing = [
    ...(REST[1] && lstatSync(REST[1], { throwIfNoEntry: false })?.isDirectory()
      ? []
      : ["<replay dir>"]),
    ...["REPLAY_RESULT", "FETCHED"].filter((k) => !process.env[k]),
  ];
  if (missing.length) {
    say("REFUSED", {
      reason: `usage: REPLAY_RESULT=success|failure FETCHED=true run.mjs recovery <run dir> apply <replay dir>; missing ${missing.join(", ")}`,
      stateTouched: false,
    });
    process.exit(3);
  }
}
const RUN_ID = HOSTED
  ? `gh-${process.env.GITHUB_RUN_ID}-${process.env.GITHUB_RUN_ATTEMPT}`
  : MODE === "recovery" && REST[0] === "apply" // the site half's run, as the hosted apply job continues the deploy job's
    ? readFileSync(`${RUN}/run-id`, "utf8").trim()
    : `${basename(RUN)}-${process.pid}-${Date.now()}`;
const CAP = process.env.CAP === undefined ? budget.cap : parseRows(process.env.CAP);
for (const step of Object.keys(budget.steps)) {
  const override = process.env[`BUDGET_${step.replaceAll("-", "_")}`];
  if (override !== undefined) budget.steps[step].rows = parseRows(override);
}
const badBudget = [
  ...(isRows(CAP) && CAP > 0 ? [] : [`cap ${process.env.CAP ?? budget.cap}`]),
  ...Object.entries(budget.steps)
    .filter(([, b]) => !isRows(b.rows) || !isRows(b.tries) || b.tries < 1)
    .map(([id]) => `${id} ${process.env[`BUDGET_${id.replaceAll("-", "_")}`] ?? "budget.json"}`),
];
if (badBudget.length) {
  say("REFUSED", { reason: `invalid row budget: ${badBudget.join(", ")}`, stateCreated: false });
  process.exit(3);
}
const BUILD = process.env.BUILD;
const NM = process.env.NODE_MODULES ?? `${CHECKOUT}/node_modules`; // this checkout's own dependencies, never the candidate's
const BUNDLE = HOSTED ? process.env.BUNDLE : `${BUILD}/bundle`;
const SITE_DIR = HOSTED ? BUNDLE : `${RUN}/site`;
const STATE = `${RUN}/${RECOVERY ? ".wrangler/state/v3" : "state"}`; // recovery: where `wrangler d1 export --local` reads it
const SEED = HOSTED ? process.env.TEST_SITE_SIGNING_SEED : "synthetic-seed-not-a-secret";
const ADMIN = createHmac("sha256", SEED ?? "")
  .update(`game-data-api/test-site/v1/${KEY}/admin-token`)
  .digest("hex");
const HOST = HOSTED
  ? process.env.SITE_URL
  : `https://ts-game-data-api-${KEY}-api.shadow-proof.workers.dev`;
const HOOK = `ts-game-data-api-${KEY}-hook.shadow-proof.workers.dev`;
const APP = "990001";
const COUNTS = HOSTED ? "analytics" : (process.env.COUNTS ?? "immediate");
// A recovery run's two halves are two processes, each counting from zero: only per-step counts add up across them.
if (RECOVERY && !HOSTED && COUNTS !== "immediate") {
  say("REFUSED", {
    reason: `COUNTS=${COUNTS} cannot count a recovery run split across its site and apply processes`,
    stateCreated: false,
  });
  process.exit(3);
}
class Check extends Error {}
class SafeStop extends Error {}
const check = (ok, message) => {
  if (!ok) throw new Check(message);
};
const ledger = () => entries(LEDGER);
const mine = () => runs(ledger()).get(RUN_ID);

// ---- The site: a local workerd (Miniflare) on the staged bundle, or the deployed test site. ----
const site = { counted: 0, escaped: [] };
process.on("unhandledRejection", (error) =>
  say("UNHANDLED", { error: String(error).slice(0, 300) }),
);
if (HOSTED) {
  Object.assign(site, {
    fetch: (path, init) => fetch(`${HOST}${path}`, init),
    sync: async () => {},
    stop: async () => {},
    async restart() {
      // the same deploy again: same bundle, same config, so the Worker starts afresh on the same database
      const out = `${RUN}/restart-output`;
      const run = spawnSync(
        "bash",
        [".github/scripts/test-site-deploy.sh", KEY, process.env.SITE_SHA, BUNDLE],
        {
          cwd: CHECKOUT,
          env: {
            ...process.env,
            PRICE_ALERT_PROOF: "true",
            ALERT_SHADOW: "true",
            GITHUB_OUTPUT: out,
          },
          stdio: ["ignore", "inherit", "inherit"],
        },
      );
      check(run.status === 0, `redeploy exited ${run.status}`);
    },
  });
} else {
  const { Miniflare, convertV4MiniflareOptions } = await import(
    `${NM}/miniflare/dist/src/index.js`
  );
  const { unstable_getMiniflareWorkerOptions } = await import(
    `${NM}/wrangler/wrangler-dist/cli.js`
  );
  let mf = null;
  let seen = 0;
  Object.assign(site, {
    fetch: (path, init) => mf.dispatchFetch(`${HOST}${path}`, init),
    db: () => mf.getD1Database("DB"),
    async start() {
      const config = JSON.parse(readFileSync(`${RUN}/config.json`, "utf8"));
      writeFileSync(
        `${RUN}/config.local.json`,
        JSON.stringify({ ...config, main: `${SITE_DIR}/worker/count-worker.mjs` }),
      );
      const worker = Object.fromEntries(
        Object.entries(
          unstable_getMiniflareWorkerOptions(`${RUN}/config.local.json`).workerOptions,
        ).filter(([option]) => option !== "modulesRules"), // the modules are listed explicitly
      );
      mf = new Miniflare({
        ...convertV4MiniflareOptions({
          ...worker,
          name: config.name,
          modulesRoot: `${SITE_DIR}/worker`,
          modules: ["count-worker.mjs", "test-site-worker.mjs", "index.js"].map((f) => ({
            type: "ESModule",
            path: `${SITE_DIR}/worker/${f}`,
          })),
          bindings: {
            ...worker.bindings,
            ...JSON.parse(readFileSync(`${RUN}/secrets.json`, "utf8")),
          },
          // The wrapper's fakes answer every service the proof uses. Anything reaching here escaped them.
          outboundService: (request) => {
            site.escaped.push(`${request.method} ${new URL(request.url).host}`);
            return new Response("escaped the fakes", { status: 599 });
          },
        }),
        resourcePersistencePath: STATE,
      });
      await mf.ready;
      seen = 0;
    },
    async sync() {
      // the Worker's own row writes since the last read (its counter restarts with it)
      if (!mf) return;
      const { written } = await (await mf.dispatchFetch(`${HOST}/__rehearsal/written`)).json();
      site.counted += written - seen;
      seen = written;
    },
    async stop() {
      if (mf) {
        await site.sync();
        await mf.dispose();
        mf = null;
      }
    },
    async restart() {
      await site.stop();
      await site.start();
    },
    up: () => mf !== null,
  });
}
const UA = { "User-Agent": "game-data-api-test-site-smoke/1.0" };
// A limiter_unavailable 503 comes from request admission, before the route runs, so the request wrote nothing. The API
// asks callers to wait Retry-After and retry, and a Durable Object call can fail transiently (after a redeploy, say):
// it is retried twice. Any other answer, or a third limiter_unavailable, is the answer.
async function api(method, path, token, body) {
  for (let attempt = 1; ; attempt++) {
    const response = await site.fetch(path, {
      method,
      headers: {
        ...UA,
        ...(token && { Authorization: `Bearer ${token}` }),
        ...(body && { "Content-Type": "application/json" }),
      },
      body: body && JSON.stringify(body),
    });
    const text = await response.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {}
    if (response.status !== 503 || json?.error?.code !== "limiter_unavailable" || attempt === 3)
      return { status: response.status, json, text };
    say("LIMITER_RETRY", { method, path, attempt, referenceId: json.error.referenceId });
    const wait = Math.min(Number(response.headers.get("Retry-After")) || 1, 5);
    await new Promise((r) => setTimeout(r, wait * 1000));
  }
}
async function shadow(path, body) {
  const r = await api(body === undefined ? "GET" : "POST", `/__shadow/${path}`, ADMIN, body);
  check(r.status === 200, `/__shadow/${path}: ${r.status} ${r.text.slice(0, 200)}`);
  return r.json;
}
const sql = (...statements) => shadow("sql", { statements });
const read = async (query, ...params) => (await sql([query, ...params]))[0].results;
const posts = async () =>
  (await shadow("log")).filter((e) => e.kind === "post").map((e) => ({ at: e.at, ...e.data }));
async function until(what, fn, seconds = 90) {
  const end = Date.now() + seconds * 1000;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Check(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 500));
  }
}

// ---- Counting a step: its rows replace its hold, or the database's total so far is recorded and checked. ----
async function analytics() {
  // hosted: D1's own rowsWritten for this run's database (it lags; null when unreadable)
  const db = ledger().findLast((e) => e.t === "db" && e.run === RUN_ID)?.id;
  return db ? analyticsFor(db, mine().open.at) : null;
}
const ANALYTICS = `query ($account: string, $db: string, $since: Time, $until: Time) { viewer { accounts(filter: {accountTag: $account}) {
  d1AnalyticsAdaptiveGroups(limit: 10000, filter: {databaseId: $db, datetimeHour_geq: $since, datetimeHour_leq: $until}) { sum { rowsWritten } } } } }`;
let lagged = null;
async function count(name, before) {
  await site.sync();
  const rows = site.counted - before;
  if (COUNTS === "immediate") append(LEDGER, { t: "count", run: RUN_ID, id: name, rows });
  if (COUNTS === "delayed") {
    if (lagged !== null) append(LEDGER, { t: "observed", run: RUN_ID, rows: lagged });
    lagged = site.counted;
  }
  if (COUNTS === "analytics") {
    const total = await analytics();
    if (total !== null) append(LEDGER, { t: "observed", run: RUN_ID, rows: total });
  }
  const r = mine();
  const startedHolds = [...r.started].reduce((n, id) => n + r.holds.get(id), 0);
  const hold = r.holds.get(name);
  if ((COUNTS === "immediate" && rows > hold) || (r.observed && r.observed.rows > startedHolds))
    throw new SafeStop(
      `${name}: wrote ${rows}, held ${hold}; run observed ${r.observed?.rows ?? "-"} of ${startedHolds} held so far`,
    );
  return rows;
}
async function step(name, fn) {
  const hold = mine().holds.get(name);
  check(hold !== undefined, `${name} has no hold`);
  append(LEDGER, { t: "start", run: RUN_ID, id: name });
  const before = site.counted;
  let out;
  let failure = null;
  for (let attempt = 1; attempt <= budget.steps[name].tries; attempt += 1) {
    try {
      if (process.env.FAULT_AT === name && attempt === 1)
        throw new Error(`injected failure in ${name}`);
      out = await fn(attempt);
      failure = null;
      break;
    } catch (error) {
      failure = error;
      if (error instanceof SafeStop || error instanceof Check) break;
      say("RETRY", { step: name, attempt, error: String(error) });
    }
  }
  let wrote;
  try {
    wrote = await count(name, before);
  } catch (error) {
    if (failure) say("STEP_FAILED", { step: name, error: String(failure).slice(0, 300) });
    throw error;
  }
  if (failure)
    throw failure instanceof Check || failure instanceof SafeStop
      ? failure
      : new Check(`${name} failed after ${budget.steps[name].tries} tries: ${failure}`);
  say("STEP", {
    step: name,
    wrote,
    held: hold,
    keyTotal: charged(ledger()),
    cap: CAP,
    ...(out ?? {}),
  });
  return out;
}

const RULES = `SELECT a.game_id, a.store, a.region, a.currency, a.drop_percent, a.target_minor, a.created_at, a.verified_at
  FROM price_alerts a JOIN api_keys k ON k.id = a.key_id JOIN accounts account ON account.id = k.account_id
  WHERE a.verified_at IS NOT NULL AND k.status = 'active' AND account.status = 'active' AND account.plan IN ('starter', 'pro', 'business')`;
async function exportSite(fault) {
  // read only: rule fields, captures and public catalog; no key, secret or endpoint
  const catalog = Object.fromEntries(
    await Promise.all(
      ["games", "game_external_ids", "store_product_slug"].map(async (t) => [
        t,
        await read(`SELECT * FROM ${t}`),
      ]),
    ),
  );
  return {
    at: Date.now(),
    rules: await read(RULES),
    captures: await read("SELECT * FROM price_input_capture ORDER BY seq"),
    catalog,
    previous: null, // verify passes verifier A's databases to B
    fault,
  };
}
function signed(post, secret) {
  const sig = createHmac("sha256", secret)
    .update(`${post.headers["x-gda-timestamp"]}.${post.body}`)
    .digest("hex");
  return post.headers["x-gda-signature"] === `v1=${sig}`;
}
async function snapshot() {
  // every table's rows, keyed by primary key (rowid where there is none)
  const names = (
    await read(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' ORDER BY name",
    )
  ).map((r) => r.name);
  const pks = await sql(
    ...names.map((n) => [`SELECT name FROM pragma_table_info('${n}') WHERE pk > 0 ORDER BY pk`]),
  );
  const keys = pks.map((p) => (p.results.length ? p.results.map((r) => r.name) : ["rowid"]));
  const rows = await sql(
    ...names.map((n, i) => [
      `SELECT json_array(${keys[i].map((k) => `"${k}"`).join(", ")}) AS _k, * FROM "${n}"`,
    ]),
  );
  return Object.fromEntries(
    names.map((n, i) => [
      n,
      {
        keys: keys[i],
        rows: Object.fromEntries(
          rows[i].results.map(({ _k, ...row }) => [_k, JSON.stringify(row)]),
        ),
      },
    ]),
  );
}

// ================================ phases ================================
// Before setup: recover dead runs, then the actual bytes, the pins and the whole plan against the key's ledger.
// Hosted, the key belongs to one workflow run (<key>r<run id>), and GitHub's run attempt number says how many attempts
// came before this one. Each is charged its whole plan, so the bound needs no artifact listing and no earlier ledger.
const ATTEMPT = Number(process.env.GITHUB_RUN_ATTEMPT);
function unboundKey() {
  if (!(Number.isInteger(ATTEMPT) && ATTEMPT >= 1)) return `no run attempt number`;
  // D1's totals lag, so no attempt's final total is certain: a rerun would add to writes nobody can bound
  if (ATTEMPT !== 1)
    return `attempt ${ATTEMPT} would reuse key ${KEY} after an earlier attempt; dispatch the workflow again for a new key`;
  if (
    !/^[1-9][0-9]*$/.test(process.env.GITHUB_RUN_ID ?? "") ||
    !KEY.endsWith(`r${process.env.GITHUB_RUN_ID}`)
  )
    return `key ${KEY} is not bound to run ${process.env.GITHUB_RUN_ID}`;
  return null;
}
function existingSite() {
  // A site already under this key is either another run's orphan or someone else's: never reuse it, never delete it.
  const listed = spawnSync("python3", ["-c", INVENTORY, KEY], { cwd: CHECKOUT, encoding: "utf8" });
  if (listed.status !== 0) return `could not list Cloudflare resources for ${KEY}`;
  const items = JSON.parse(listed.stdout);
  return items.length
    ? `ts-game-data-api-${KEY} already exists (${items.join(", ")}); delete it with operation=delete first`
    : null;
}
const INVENTORY = `import json, os, sys
sys.path.insert(0, ".github/scripts")
import test_site_sweep as sweep
cf = sweep.Cloudflare(os.environ["CLOUDFLARE_API_TOKEN"], os.environ["CLOUDFLARE_ACCOUNT_ID"])
items = sweep.inventory(cf, "ts-game-data-api-", only="ts-game-data-api-" + sys.argv[1])
print(json.dumps(sorted(i["kind"] + ":" + i["name"] for i in items)))`;

const LIFETIME = 5000; // each disposable cloud database's lifetime row writes (AGENTS.md)
async function precheck() {
  if (HOSTED) {
    const refused = unboundKey() ?? existingSite();
    if (refused) {
      say("REFUSED", { reason: refused, stateCreated: false, deleted: [] });
      return 3;
    }
  }
  const awaiting = new Set(
    ledger()
      .filter((e) => e.t === "awaiting")
      .map((e) => e.run),
  );
  for (const [run, r] of runs(ledger())) {
    if (run === RUN_ID || r.closed || !r.open) continue;
    // A recovery site half that passed waits for its apply: left as it is, its holds still charged.
    if (awaiting.has(run)) {
      say("AWAITING", { run, charge: r.charge });
      continue;
    }
    // A dead local run. Its fsynced ledger shows which steps started: the rest are released and its state removed.
    let removed = false;
    if (existsSync(r.open.state)) {
      rmSync(r.open.state, { recursive: true, force: true });
      removed = true;
    }
    for (const id of r.holds.keys())
      if (!r.started.has(id) && !r.counts.has(id))
        append(LEDGER, { t: "count", run, id, rows: 0, released: true, by: RUN_ID });
    append(LEDGER, { t: "close", run, code: "recovered", by: RUN_ID });
    say("RECOVERED", {
      run,
      stateRemoved: removed,
      charge: runs(ledger()).get(run).charge,
      heldAtBudget: runs(ledger()).get(run).unsettled,
    });
  }

  if (!HOSTED) {
    rmSync(SITE_DIR, { recursive: true, force: true });
    mkdirSync(`${SITE_DIR}/worker`, { recursive: true });
    cpSync(`${BUNDLE}/worker`, `${SITE_DIR}/worker`, { recursive: true });
    cpSync(`${BUNDLE}/migrations`, `${SITE_DIR}/migrations`, { recursive: true });
  }
  cpSync(
    `${CHECKOUT}/.github/scripts/test-site-worker.mjs`,
    `${SITE_DIR}/worker/test-site-worker.mjs`,
  ); // as test-site-deploy.sh does
  const differ = bytesDiffer(SITE_DIR);
  const commit = HOSTED
    ? process.env.SITE_SHA
    : JSON.parse(readFileSync(`${BUILD}/build.json`, "utf8")).commit;
  const env = HOSTED
    ? process.env
    : { ...process.env, PRICE_ALERT_PROOF: "true", ALERT_SHADOW: "true" };
  const made = spawnSync(
    "python3",
    [
      "-c",
      CONFIG,
      KEY,
      commit,
      SITE_DIR,
      `${RUN}/config.json`,
      `${RUN}/secrets.json`,
      HOSTED ? "" : SEED,
    ],
    { cwd: CHECKOUT, env, encoding: "utf8" },
  );
  check(made.status === 0, `worker_config: ${made.stderr}`);
  const config = JSON.parse(readFileSync(`${RUN}/config.json`, "utf8"));
  const consumers = Object.fromEntries(
    config.queues.consumers.map((c) => [c.queue.replace(`ts-game-data-api-${KEY}-`, ""), c]),
  );
  const pinned = {
    bytes: differ.length === 0,
    commit: commit === pins.commit,
    proofSwitch: config.vars.TEST_SITE_PRICE_ALERT_PROOF === "on",
    shadowSwitch: config.vars.TEST_SITE_ALERT_SHADOW === "on",
    noCrons: config.triggers.crons.length === 0,
    alertConsumer: consumers.alerts?.dead_letter_queue?.endsWith("-altdlq") === true,
    refreshNoRetry: consumers.refresh?.max_retries === 0,
    signupClosed: config.vars.SIGNUP_DELIVERY === undefined,
  };
  const { measure } = await import(`${CHECKOUT}/scripts/ci-d1-row-budget.mjs`);
  budget.steps.migrations = {
    rows: differ.length ? 0 : await measure({ directory: `${SITE_DIR}/migrations`, max: CAP }),
    tries: 1,
  };
  const plan = Object.values(budget.steps).reduce((n, b) => n + b.rows * b.tries, 0);
  const prior = HOSTED ? 0 : charged(ledger(), RUN_ID);
  say("PRECHECK", {
    run: RUN_ID,
    key: KEY,
    pinned,
    differ,
    migrationRows: budget.steps.migrations.rows,
    plan,
    prior,
    cap: CAP,
    siteLifetime: LIFETIME,
  });
  const wrong = Object.entries(pinned)
    .filter(([, ok]) => !ok)
    .map(([k]) => k);
  if (wrong.length) {
    say("REFUSED", {
      reason: `not the pinned build or bindings: ${wrong.join(", ")}`,
      differ,
      stateCreated: existsSync(STATE),
      charged: 0,
    });
    return 3;
  }
  const uncertain = [...runs(ledger())]
    .filter(([, r]) => r.uncertain)
    .map(([run, r]) => `${run} (${r.state})`);
  if (uncertain.length) {
    say("REFUSED", {
      reason: `key ${KEY} has runs without a known total: ${uncertain.join(", ")}; a pending run needs one final total, a conflicting one needs review`,
      stateCreated: existsSync(STATE),
      charged: 0,
    });
    return 3;
  }
  if (CAP > LIFETIME) {
    say("REFUSED", {
      reason: `the cap ${CAP} is over a test site database's lifetime ${LIFETIME} rows`,
      stateCreated: existsSync(STATE),
      charged: 0,
    });
    return 3;
  }
  if (!isRows(prior + plan) || prior + plan > CAP) {
    say("REFUSED", {
      reason: `key ${KEY} has ${prior} charged; this run's plan ${plan} would reach ${prior + plan} of ${CAP}`,
      stateCreated: existsSync(STATE),
      charged: 0,
    });
    return 3;
  }
  if (!HOSTED) cpSync(`${HERE}/count-worker.mjs`, `${SITE_DIR}/worker/count-worker.mjs`); // local only, after the byte check
  append(LEDGER, {
    t: "open",
    run: RUN_ID,
    key: KEY,
    pid: process.pid,
    state: HOSTED ? `ts-game-data-api-${KEY}` : STATE,
    cap: CAP,
  });
  for (const [id, b] of Object.entries(budget.steps))
    append(LEDGER, { t: "hold", run: RUN_ID, id, rows: b.rows * b.tries });
  if (!HOSTED) writeFileSync(`${RUN}/run-id`, RUN_ID);
  // the workflow's deploy step applies them next
  if (HOSTED) for (const id of BEFORE_SETUP) append(LEDGER, { t: "start", run: RUN_ID, id });
  // for finish, should this record not survive (MIGRATION_ROWS)
  if (HOSTED && process.env.GITHUB_OUTPUT)
    appendFileSync(process.env.GITHUB_OUTPUT, `migration_rows=${budget.steps.migrations.rows}\n`);
  return 0;
}
const CONFIG = `import json, os, sys
from pathlib import Path
sys.path.insert(0, ".github/scripts")
from test_site_deploy import worker_config, worker_secrets, PREFIX
key, commit, bundle, config, secrets, seed = sys.argv[1:7]
site = PREFIX + key
stand_in = {"db": "00000000-0000-4000-8000-0000000000d1", "data": f"{site}-data", "refresh": "q", "alerts": "q", "altdlq": "q", "news": "q", "kv": "0" * 29 + "kv1"}
Path(config).write_text(json.dumps(worker_config(key, commit, Path(bundle), stand_in), indent=1))
if seed: Path(secrets).write_text(json.dumps(worker_secrets(key, seed)))`;

async function analyticsFor(db, since) {
  try {
    const response = await fetch(`${CF_API}/graphql`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${CF_TOKEN}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        query: ANALYTICS,
        variables: {
          account: process.env.CLOUDFLARE_ACCOUNT_ID,
          db,
          since: new Date(since - 3_600_000).toISOString(),
          until: new Date(Date.now() + 3_600_000).toISOString(),
        },
      }),
    });
    // a total only from a whole answer: no errors, one account, every group a row count, a safe sum
    if (!response.ok) return null;
    const body = await response.json();
    const accounts = body?.data?.viewer?.accounts;
    if ((body.errors ?? []).length !== 0 || !Array.isArray(accounts) || accounts.length !== 1)
      return null;
    const groups = accounts[0]?.d1AnalyticsAdaptiveGroups;
    if (!Array.isArray(groups) || groups.length >= 10000) return null; // at the query's limit: possibly partial
    let total = 0;
    for (const g of groups) {
      if (!isRows(g?.sum?.rowsWritten)) return null;
      total += g.sum.rowsWritten;
    }
    return isRows(total) ? total : null;
  } catch {
    return null;
  }
}

// Anonymous signup writes D1 without bound, so the site must refuse it. The precheck refused an open config; the
// live page must agree at setup and after the restart. A GET writes nothing.
async function signupClosed(when) {
  const page = await api("GET", "/signup");
  check(
    page.status === 200 &&
      page.text.includes("Self-serve signup is not open") &&
      !page.text.includes('action="/signup"'),
    `signup is open on the site ${when}: ${page.status}`,
  );
}

// The site's one database, found by its exact name.
async function siteDb() {
  const dbs = await (
    await fetch(
      `${CF_API}/accounts/${process.env.CLOUDFLARE_ACCOUNT_ID}/d1/database?name=ts-game-data-api-${KEY}-db`,
      { headers: { Authorization: `Bearer ${CF_TOKEN}` } },
    )
  ).json();
  const found = (dbs.result ?? []).filter((d) => d.name === `ts-game-data-api-${KEY}-db`);
  check(found.length === 1 && found[0].uuid, "the site database was not found");
  return found[0].uuid;
}

// The site's database, its shadow tables and the seeded account, key and verified alert, for the proof and the recovery
// rehearsal alike.
async function setupSite() {
  check(mine()?.open && !mine().closed, `no open run ${RUN_ID} in the ledger`);
  if (!HOSTED) {
    await site.start();
    await step("migrations", async () => {
      // as ci-d1-row-budget applies them; these writes bypass the Worker's counter
      const db = await site.db();
      const add = (results) => {
        site.counted += [results].flat().reduce((n, r) => n + r.meta.rows_written, 0);
      };
      add(
        await db
          .prepare(
            "CREATE TABLE d1_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP)",
          )
          .run(),
      );
      const { readD1Migrations } = await import(
        `${NM}/@cloudflare/vitest-plugin/dist/pool/index.mjs`
      );
      for (const { name, queries } of await readD1Migrations(`${SITE_DIR}/migrations`))
        add(
          await db.batch([
            ...queries.map((q) => db.prepare(q)),
            db.prepare("INSERT INTO d1_migrations (name) VALUES (?)").bind(name),
          ]),
        );
    });
  } else append(LEDGER, { t: "db", run: RUN_ID, id: await siteDb() });
  await step("shadow-setup", async () => {
    await signupClosed("at setup");
    await shadow("setup", {});
    const migrations = Object.keys(pins.bundle)
      .filter((f) => f.startsWith("migrations/"))
      .map((f) => f.slice(11).replace(/\.sql$/, ""));
    const applied = (await read("SELECT name FROM d1_migrations ORDER BY id")).map((r) =>
      r.name.replace(/\.sql$/, ""),
    );
    const objects = (
      await read(
        "SELECT type, name FROM sqlite_master WHERE name IN ('price_input_capture', 'price_alert_release', 'test_site_shadow_state', 'test_site_shadow_log')",
      )
    ).map((r) => `${r.type}:${r.name}`);
    const health = await api("GET", "/v1/health");
    check(
      JSON.stringify(applied) === JSON.stringify(migrations) &&
        objects.length === 4 &&
        health.status === 200 &&
        health.json?.commit === pins.commit,
      `schema or health: ${JSON.stringify({ applied: applied.length, objects, health: health.status, commit: health.json?.commit })}`,
    );
    return { applied: applied.length, commit: health.json.commit };
  });
  writeFileSync(`${RUN}/tables-after-setup.json`, JSON.stringify(await snapshot()));

  const ctx = {};
  // A retry of the seed step repeats none of its writes. Each runs at most once: a retry resumes after the last one that
  // answered, and one whose answer was lost fails the step, since it can be neither confirmed nor repeated.
  const answered = new Map();
  const once = async (what, fn) => {
    if (answered.has(what)) {
      check(answered.get(what) !== null, `seed: ${what} got no answer, so it cannot be confirmed`);
      return answered.get(what).out;
    }
    answered.set(what, null);
    const out = await fn();
    answered.set(what, { out });
    return out;
  };
  await step("seed", async () => {
    ctx.game = "00000000-0000-4000-8000-00000000a137";
    await once("the fixture rows", async () => {
      const now = Date.now();
      await sql(
        [
          "INSERT INTO games (id, slug, display_name, search_name, display_source) VALUES (?, 'shadow-proof-game', 'Shadow proof game', 'shadow proof game', 'steam')",
          ctx.game,
        ],
        [
          "INSERT INTO game_external_ids (provider, external_id, game_id) VALUES ('steam', ?, ?)",
          APP,
          ctx.game,
        ],
        [
          "INSERT INTO store_canary (store, last_run_at, last_pass_at, runs, passes, enabled_at) VALUES ('steam', ?, ?, 6, 6, ?)",
          now,
          now,
          now,
        ],
      );
    });
    ctx.key = await once("the account", async () => {
      const account = await api("POST", "/v1/admin/accounts", ADMIN, {
        name: "Shadow proof",
        plan: "starter",
      });
      check(
        account.status === 201,
        `admin account: ${account.status} ${account.text.slice(0, 200)}`,
      );
      return account.json.key.secret;
    });
    await shadow("state", { hook: HOOK, price: 2000 });
    const alert = await once("the alert", async () => {
      const made = await api("POST", "/v1/price-alerts", ctx.key, {
        endpoint: `https://${HOOK}/price-drop`,
        gameId: ctx.game,
        store: "steam",
        region: "us",
        currency: "USD",
        dropPercent: 5,
      });
      check(made.status === 201, `alert: ${made.status} ${made.text.slice(0, 200)}`);
      await shadow("state", { challenge: made.json.challenge, wrongChallengeOnce: 1 });
      return made.json;
    });
    ctx.alert = alert.data.id;
    ctx.secret = alert.signingSecret;
    // the receiver echoes a wrong challenge once: that must be refused, then the right one accepted
    const verify = () => api("POST", `/v1/price-alerts/${ctx.alert}/verify`, ctx.key);
    const wrong = await once("the wrong echo", verify);
    check(
      wrong.status === 422 && wrong.json?.error?.code === "price_alert_verification_failed",
      `a wrong challenge echo was not refused: ${wrong.status} ${wrong.text.slice(0, 200)}`,
    );
    const verified = await once("the right echo", verify);
    check(verified.status === 200, `verify: ${verified.status} ${verified.text.slice(0, 200)}`);
    return { alert: ctx.alert, wrongEcho: wrong.status, rightEcho: verified.status };
  });

  return ctx;
}

// The proof: setup, readings through the real queue, delivery and a Worker restart, then the site's state exported for
// the three verifier passes, which `verify` runs elsewhere.
async function proof() {
  const ctx = await setupSite();
  const refresh = async () => (await shadow("refresh", { productId: APP })).sent;
  const priceIs = (minor) => async () =>
    (
      await read(
        "SELECT final_minor FROM price_current WHERE store = 'steam' AND product_id = ? AND region = 'us'",
        APP,
      )
    )[0]?.final_minor === minor;
  // A delivery is confirmed by both ends: the receiver's signed 204 for an event, and that event's row committed as
  // delivered. The receiver logs the 204 before the sender records it, so either can be seen first.
  const confirmed = (n) => async () => {
    const oks = (await posts()).filter((p) => p.status === 204 && signed(p, ctx.secret));
    const ids = oks.map((p) => p.headers["x-gda-event-id"]);
    const twice = ids.find((id, i) => ids.indexOf(id) !== i);
    check(twice === undefined, `event ${twice} was delivered twice`);
    const rows = await read(
      "SELECT id, state, attempts, last_http_status FROM price_alert_deliveries WHERE state = 'delivered' ORDER BY sequence",
    );
    const both = rows.flatMap((row) => {
      const post = oks.find((p) => p.headers["x-gda-event-id"] === row.id);
      return post ? [{ post, row }] : [];
    });
    return both.length >= n && both;
  };
  await step("reading-baseline", async () => {
    await refresh();
    await until("price 2000", priceIs(2000));
    return { posts: (await posts()).length };
  });
  await step("reading-drop", async () => {
    // the receiver fails the first delivery with 503; the Worker's own retry delivers it
    await shadow("state", { price: 1200, failNextPost: 1 });
    const at = await refresh();
    const [{ post: ok, row }] = await until(
      "signed delivery after one 503, committed as delivered",
      confirmed(1),
      150,
    );
    const all = await posts();
    const event = JSON.parse(ok.body);
    const timing = {
      secondsFromReading: (ok.at - at) / 1000,
      timestampSkew: Number(ok.headers["x-gda-timestamp"]) - Math.floor(ok.at / 1000),
    };
    check(
      event.productId === APP &&
        event.previousMinor === 2000 &&
        event.finalMinor === 1200 &&
        row.attempts === 2,
      `delivery: ${JSON.stringify({ event, row })}`,
    );
    check(
      timing.secondsFromReading < 120 && Math.abs(timing.timestampSkew) <= 1,
      `timing ${JSON.stringify(timing)}`,
    );
    return {
      event: {
        productId: event.productId,
        previousMinor: event.previousMinor,
        finalMinor: event.finalMinor,
        observedAt: event.observedAt,
      },
      delivery: row,
      timing,
      posts: all.map((p) => p.status),
    };
  });

  const input = { commit: pins.commit };
  await step("verify-a", async () => {
    input.a = await exportSite("malformed JSON");
    return { captures: input.a.captures.length };
  });

  await step("restart-drop", async () => {
    // the Worker restarts on the same database; the next drop delivers once
    const kept = async () =>
      (
        await read(
          "SELECT (SELECT COUNT(*) FROM price_alert_deliveries) AS deliveries, (SELECT COUNT(*) FROM price_input_capture) AS captures, (SELECT COUNT(*) FROM price_alerts) AS alerts",
        )
      )[0];
    const before = await kept();
    await site.restart();
    await signupClosed("after the restart");
    const afterRestart = await kept();
    check(
      JSON.stringify(before) === JSON.stringify(afterRestart) && before.deliveries === 1,
      `state lost across restart ${JSON.stringify({ before, afterRestart })}`,
    );
    const health = await api("GET", "/v1/health");
    await shadow("state", { price: 1100 });
    const at = await refresh();
    const both = await until(
      "second delivery after restart, committed as delivered",
      confirmed(2),
      90,
    );
    const oks = both.map((b) => b.post);
    const ids = oks.map((p) => p.headers["x-gda-event-id"]);
    const usage = (await read("SELECT COALESCE(SUM(count), 0) AS n FROM price_alert_usage"))[0].n;
    const second = JSON.parse(oks[1].body);
    check(
      health.status === 200 &&
        new Set(ids).size === 2 &&
        second.previousMinor === 1200 &&
        second.finalMinor === 1100 &&
        usage === 2,
      `after restart ${JSON.stringify({ ids, usage, second })}`,
    );
    return {
      persisted: afterRestart,
      health: health.status,
      eventIds: ids.length,
      usage,
      secondsFromReading: (oks[1].at - at) / 1000,
      second: { previousMinor: second.previousMinor, finalMinor: second.finalMinor },
    };
  });

  await step("verify-b", async () => {
    input.b = await exportSite(null);
    return { captures: input.b.captures.length };
  });
  await step("verify-fresh", async () => {
    input.c = await exportSite(null);
    return { captures: input.c.captures.length };
  });
  input.siteDrops = (
    await read("SELECT payload FROM price_alert_deliveries ORDER BY observed_at")
  ).map((r) => {
    const e = JSON.parse(r.payload);
    return `${e.productId}:${e.previousMinor}->${e.finalMinor}@${e.observedAt}`;
  });
  say("DROPS", { site: input.siteDrops });
  writeFileSync(`${RUN}/verifier-input.json`, JSON.stringify(input));
}

// Why a rollback baseline cannot return this site to its state after setup: unreadable, another table layout, or
// another migration history than the live site's.
const shapeOf = (tables) => JSON.stringify(Object.entries(tables).map(([t, v]) => [t, v?.keys]));
function baselineProblems(clean, now) {
  if (!clean || typeof clean !== "object" || Array.isArray(clean))
    return ["the rollback baseline (tables-after-setup.json) is unreadable"];
  if (shapeOf(clean) !== shapeOf(now))
    return ["the rollback baseline's tables are not this site's"];
  if (JSON.stringify(clean.d1_migrations?.rows) !== JSON.stringify(now.d1_migrations?.rows))
    return ["the rollback baseline's migrations are not this site's"];
  return [];
}
const readBaseline = () => {
  try {
    return JSON.parse(readFileSync(`${RUN}/tables-after-setup.json`, "utf8"));
  } catch {
    return null;
  }
};

// Rollback and cleanup always run once anything was set up, from the holds the plan placed before setup.
async function rollbackAndCleanup() {
  await step("rollback", async () => {
    if (!HOSTED) await site.restart(); // locally, stop delivery first: no message in flight survives into the reset
    site.refused = await shadow("log").then(
      (log) => log.filter((e) => e.kind === "refused").map((e) => e.data),
      () => "unreadable",
    );
    // the site half writes no baseline only when it failed before setup; the apply half always follows a setup
    if (PHASE !== "recovery-apply" && !existsSync(`${RUN}/tables-after-setup.json`))
      return { reset: 0, note: "no migrated state to return to" };
    const clean = readBaseline();
    const now = await snapshot();
    const unusable = baselineProblems(clean, now);
    check(!unusable.length, `rollback unverified, nothing deleted: ${unusable.join("; ")}`);
    const extra = Object.entries(now).flatMap(([t, { keys, rows }]) =>
      Object.keys(rows)
        .filter((k) => !(k in (clean[t]?.rows ?? {})))
        .map((k) => [
          `DELETE FROM "${t}" WHERE ${keys.map((c) => `"${c}" = ?`).join(" AND ")}`,
          ...JSON.parse(k),
        ]),
    );
    await sql(["PRAGMA defer_foreign_keys = on"], ...extra); // one transaction
    const after = await snapshot();
    const differs = Object.keys({ ...clean, ...after }).filter(
      (t) => JSON.stringify(after[t]?.rows) !== JSON.stringify(clean[t]?.rows),
    );
    check(differs.length === 0, `rollback left differences in ${differs.join(" ")}`);
    return { rowsRemoved: extra.length, equalToAfterSetup: true };
  });
  if (!HOSTED)
    await step("cleanup", async () => {
      await site.stop();
      rmSync(STATE, { recursive: true, force: true });
      return { stateRemoved: !existsSync(STATE) };
    });
}

async function finish(code) {
  // unstarted holds are released; started ones without a count stay at their budget
  let r = mine();
  // a closed run answers from its ledger as it stands now, as observe does, so a reading recorded after the close can
  // change the answer: a run still unknown, or one charged more than it held, fails
  if (r?.closed) return r.uncertain || r.charge > r.held ? 5 : 0;
  // A deployed site whose record is not whole (missing, cut short or another run's) proves nothing about which steps
  // ran. One lost entry marks it: the run is then charged at least its whole cap, releases nothing, and stays unknown
  // until one final D1 total for its database settles it (observe). The entry is the same however often it is written.
  // The deploy step applies the migrations before anything else can fail, so one that failed or was cancelled may have
  // written them too. Only a skipped one never started.
  const deployRan = ["success", "failure", "cancelled"].includes(process.env.DEPLOY_OUTCOME);
  const lost =
    r?.lost || (deployRan && !(whole(r) && (process.env.SITE_HALF !== "success" || awaited())));
  if (lost) {
    if (!r?.lost)
      append(LEDGER, {
        t: "lost",
        run: RUN_ID,
        key: KEY,
        state: `ts-game-data-api-${KEY}`,
        cap: CAP,
        deploy: process.env.DEPLOY_OUTCOME,
      });
    // The rows precheck measured for those migrations reach finish outside the ledger (the workflow's MIGRATION_ROWS),
    // so a lost record still holds them, and once the deploy succeeded they are its proven minimum. Without them a
    // succeeded deploy's run takes no final (observe).
    const rows = parseRows(process.env.MIGRATION_ROWS);
    if (!mine().holds.has("migrations") && isRows(rows))
      append(LEDGER, { t: "hold", run: RUN_ID, id: "migrations", rows });
    if (HOSTED && !ledger().some((e) => e.t === "db" && e.run === RUN_ID)) {
      const db = await siteDb().catch(() => null);
      if (db) append(LEDGER, { t: "db", run: RUN_ID, id: db });
    }
    say("UNRECORDED", { run: RUN_ID, record: r?.open ? "incomplete" : "missing", cap: CAP });
    r = mine();
  }
  if (!r?.open) return 0;
  // A hosted proof step that ran but did not record its end may have started steps its surviving record no longer
  // shows: nothing is released, and the run stays unknown until one final total settles it (observe).
  const proofPhase =
    PHASE === "finish"
      ? "proof"
      : process.env.SITE_HALF === "success"
        ? "recovery-apply"
        : "recovery-site";
  const unended =
    HOSTED &&
    ["success", "failure", "cancelled"].includes(process.env.PROOF_OUTCOME) &&
    !ledger().some((e) => e.t === "ended" && e.run === RUN_ID && e.phase === proofPhase);
  if (unended) say("UNENDED", { run: RUN_ID, phase: proofPhase, proof: process.env.PROOF_OUTCOME });
  const deployed = process.env.DEPLOY_OUTCOME !== "skipped"; // hosted: skipped when the reservation was not saved
  // a deploy step that ran may have written its window, so that window stays held even when the record was cut before
  // precheck marked it started; only a deploy that succeeded (or a proof step that started) proves the migrations applied
  if (deployRan) {
    if (process.env.DEPLOY_OUTCOME === "success") append(LEDGER, { t: "deployed", run: RUN_ID });
    for (const id of BEFORE_SETUP)
      if (r.holds.has(id) && !r.started.has(id)) append(LEDGER, { t: "start", run: RUN_ID, id });
    r = mine();
  }
  for (const id of r.holds.keys())
    if (!lost && !unended && (!deployed || !r.started.has(id)) && !r.counts.has(id))
      append(LEDGER, { t: "count", run: RUN_ID, id, rows: 0, released: true });
  // the run's final total: exact when counted per step, D1's own (lagging) total when hosted, unknown when missing
  let total = null;
  if (COUNTS === "immediate") total = [...mine().counts.values()].reduce((n, rows) => n + rows, 0);
  if (COUNTS === "delayed") {
    total = site.counted;
    append(LEDGER, { t: "observed", run: RUN_ID, rows: total, final: true });
  }
  if (COUNTS === "analytics") {
    total = await analytics();
    if (total !== null) append(LEDGER, { t: "observed", run: RUN_ID, rows: total });
  }
  const held =
    lost || unended
      ? r.held // its whole cap, or every hold
      : deployed
        ? [...r.started].reduce((n, id) => n + r.holds.get(id), 0)
        : 0;
  // when the proof never started only the deploy's window ran, and its holds cover a reading that lags or is missing
  const proofRan = [...r.started].some((id) => !BEFORE_SETUP.includes(id));
  // A reading under what the ledger proves was written is incomplete, as a missing one is. The verdict comes from what
  // the ledger proves, never from this reading alone: a larger reading on record before a restart stays an overrun.
  const { floor } = mine();
  const incomplete = total === null || total < floor;
  const verdict =
    lost || unended || (incomplete && proofRan && deployed)
      ? "uncertain"
      : floor > held
        ? "overrun"
        : null;
  append(LEDGER, { t: "close", run: RUN_ID, code: verdict ?? code });
  const reading =
    total === null
      ? "unknown"
      : total > held
        ? "over"
        : total === held
          ? "boundary"
          : total === 0
            ? "zero"
            : "under";
  say("FINISH", { closed: verdict ?? code, reading, total, floor, held, charge: mine().charge });
  return verdict ? 5 : 0;
}

// ---- The recovery rehearsal: hold, release and retry of price alerts on the same kind of fresh site. ----
// The site half takes a starting export, holds alerts with this checkout's hold statement, makes readings under the
// hold (one whose live drop a bad build lost, one unsupported drop it made up), lifts the hold and takes the ending
// export. The candidate's scripts/alert-recovery.mjs replays the exports in the replay job, with no credential or site.
// The apply half applies only the release statements checkRelease renders itself from that file, once the candidate's
// statement texts equal this checkout's and the live hold is the one the file names.
const INPUT = `${RUN}/recovery-input`;
// the site's own tables, which the candidate's migrations do not make: never part of an export the replay reads
const SITE_ONLY =
  /^(CREATE TABLE test_site_shadow_(state|log) |INSERT INTO "test_site_shadow_(state|log)" |INSERT INTO "sqlite_sequence" \("name","seq"\) VALUES\('test_site_shadow_log',\d+\);$)/;
async function exportDb(name) {
  const raw = `${RUN}/raw-${name}`;
  const args = HOSTED
    ? ["--remote", "--config", `${RUN}/export.json`]
    : ["--local", "--config", `${RUN}/config.local.json`];
  if (HOSTED) {
    const db = ledger().findLast((e) => e.t === "db" && e.run === RUN_ID)?.id;
    check(db && db === (await siteDb()), `the site database is not ${db}`);
    writeFileSync(
      `${RUN}/export.json`,
      JSON.stringify({
        name: `ts-game-data-api-${KEY}-api`,
        d1_databases: [
          { binding: "DB", database_name: `ts-game-data-api-${KEY}-db`, database_id: db },
        ],
      }),
    );
  }
  const run = spawnSync(
    process.execPath,
    [`${NM}/wrangler/bin/wrangler.js`, "d1", "export", "DB", ...args, "--output", raw],
    {
      cwd: RUN,
      encoding: "utf8",
      maxBuffer: 1 << 28,
      env: { ...process.env, WRANGLER_SEND_METRICS: "false", CI: "true" },
    },
  );
  check(run.status === 0, `export ${name}: ${`${run.stdout}${run.stderr}`.slice(-400)}`);
  const text = readFileSync(raw, "utf8")
    .split("\n")
    .filter((line) => !SITE_ONLY.test(line))
    .join("\n");
  check(!text.includes("test_site_shadow_"), `export ${name}: the site's own tables remain`);
  // the export is this site's: its account and its last capture are the ones the site's Worker reads now
  const [live] = await read(
    "SELECT (SELECT group_concat(id) FROM accounts) AS accounts, (SELECT COALESCE(MAX(seq), 0) FROM price_input_capture) AS seq",
  );
  check(
    live.accounts &&
      text.includes(`INSERT INTO "accounts" ("id",`) &&
      text.includes(`'${live.accounts}'`) &&
      startOf(text).after === live.seq,
    `export ${name} is not this site's database: ${JSON.stringify({ live, after: startOf(text).after })}`,
  );
  mkdirSync(INPUT, { recursive: true });
  writeFileSync(`${INPUT}/${name}`, text);
  return text;
}
const priceNow = async () =>
  (
    await read(
      "SELECT final_minor FROM price_current WHERE store = 'steam' AND product_id = ? AND region = 'us'",
      APP,
    )
  )[0]?.final_minor;
async function reading(price) {
  await shadow("state", { price });
  await shadow("refresh", { productId: APP });
  await until(`price ${price}`, async () => (await priceNow()) === price);
  return (await read("SELECT MAX(fetched_at) AS at FROM price_input_capture WHERE part = 0"))[0].at;
}
// signed or not, every answered delivery the receiver logged, as events
const delivered = async () =>
  (await posts())
    .filter((p) => p.status === 204)
    .map((p) => ({ id: p.headers["x-gda-event-id"], ...JSON.parse(p.body) }));
async function deliveredCount(n, what) {
  return until(
    what,
    async () => {
      const events = await delivered();
      const [{ rows }] = await read(
        "SELECT COUNT(*) AS rows FROM price_alert_deliveries WHERE state = 'delivered'",
      );
      check(events.length <= n, `${what}: ${events.length} deliveries, expected ${n}`);
      return events.length === n && rows === n && events;
    },
    150,
  );
}
// Nothing more is delivered: the drain this asks for has run on the state the step left, and the alert consumer
// acknowledged it (a wait alone could end before a retried drain runs), with no delivery made or pending.
async function quiet(n, what) {
  const { proof } = await shadow("drain", {});
  await until(
    `the drain after ${what}`,
    async () => (await shadow("log")).some((e) => e.kind === "drained" && e.data.proof === proof),
    150,
  );
  const events = await delivered();
  const [{ rows }] = await read("SELECT COUNT(*) AS rows FROM price_alert_deliveries");
  check(
    events.length === n && rows === n,
    `${what}: ${events.length} deliveries, ${rows} delivery rows, expected ${n}`,
  );
}
const drops = () =>
  read(
    "SELECT id, product_id, previous_minor, final_minor, observed_at, held FROM price_alert_drops ORDER BY observed_at, id",
  );

async function recoverySite() {
  await setupSite();
  await step("recovery-baseline", async () => {
    await reading(2000);
    return { price: await priceNow() };
  });
  await step("recovery-start", async () => {
    await exportDb("start.sql");
    // delivered live after the starting export and before the hold: replayed, never released again
    await reading(1800);
    await deliveredCount(1, "the live drop before the hold");
    return { live: (await delivered()).map((e) => `${e.previousMinor}->${e.finalMinor}`) };
  });
  await step("recovery-hold", async () => {
    const start = startOf(readFileSync(`${INPUT}/start.sql`, "utf8"));
    await sql([holdStatement("rehearsal", start)]);
    const [hold] = await read("SELECT * FROM price_alert_hold");
    const [{ seq }] = await read("SELECT MAX(seq) AS seq FROM price_input_capture");
    check(
      hold?.id === 1 &&
        hold.lifted_through === null &&
        hold.start_sha === start.sha &&
        hold.start_after === start.after &&
        hold.held_after === seq &&
        seq > start.after,
      `hold ${JSON.stringify(hold)}`,
    );
    // a second hold while one is on fails its CHECK and changes nothing
    const again = await api("POST", "/__shadow/sql", ADMIN, {
      statements: [[holdStatement("rehearsal", start)]],
    });
    const [after] = await read("SELECT * FROM price_alert_hold");
    check(
      again.status !== 200 && JSON.stringify(after) === JSON.stringify(hold),
      `second hold ${again.status}`,
    );
    return { heldAfter: hold.held_after, startAfter: hold.start_after, secondHold: again.status };
  });
  await step("recovery-under-hold", async () => {
    const first = await reading(1500);
    await exportDb("stale.sql"); // taken mid-hold: the replay must refuse it as either export
    const second = await reading(1200);
    // a bad build: it loses the second reading's drop and makes up an unsupported one at the first reading
    await sql(
      ["DELETE FROM price_alert_drops WHERE observed_at = ? AND product_id = ?", second, APP],
      [
        "INSERT INTO price_alert_drops (id, store, product_id, region, currency, game_id, previous_minor, final_minor, observed_at) VALUES ('bad-build-drop', 'steam', '990003', 'us', 'USD', '', 2000, 900, ?)",
        first,
      ],
    );
    await quiet(1, "under the hold");
    const held = await drops();
    check(
      held.filter((d) => d.held === 1).length === 2 &&
        held.every((d) => d.held === 1 || d.final_minor === 1800),
      `held drops ${JSON.stringify(held)}`,
    );
    return {
      heldDrops: held.filter((d) => d.held === 1).map((d) => `${d.product_id}:${d.final_minor}`),
    };
  });
  await step("recovery-end", async () => {
    const [, snapshot] = await sql([LIFT_SQL], [SNAPSHOT_SQL]);
    writeFileSync(`${INPUT}/final.json`, JSON.stringify([{ results: snapshot.results }]));
    const [hold] = await read("SELECT lifted_through FROM price_alert_hold");
    return { liftedThrough: hold.lifted_through, rows: snapshot.results.length };
  });
  await step("recovery-after-lift", async () => {
    // delivered live after the lift: never part of the release
    await reading(1100);
    await deliveredCount(2, "the live drop after the lift");
    await exportDb("end.sql");
    return { live: (await delivered()).map((e) => `${e.previousMinor}->${e.finalMinor}`) };
  });
  // what the apply job must find before it writes, rolls back or deletes anything
  writeFileSync(`${RUN}/site.json`, JSON.stringify(await siteIdentity()));
}

// This run's site: its database (hosted, by exact name), the pinned commit its Worker serves, and the account the
// site half seeded, which no other site has.
const ACCOUNTS = "SELECT group_concat(id) AS ids FROM (SELECT id FROM accounts ORDER BY id)";
async function siteIdentity() {
  const health = await api("GET", "/v1/health");
  return {
    db: HOSTED ? await siteDb() : null,
    commit: health.status === 200 ? (health.json?.commit ?? null) : null,
    accounts: (await read(ACCOUNTS))[0]?.ids ?? null,
  };
}
// the site half passed and recorded so, as its last entry for the run
const awaited = () => ledger().some((e) => e.t === "awaiting" && e.run === RUN_ID);
// a run's record as precheck leaves it: opened, every step of the plan held, and never marked lost
const whole = (r) =>
  !!r?.open && !r.lost && Object.keys(budget.steps).every((id) => r.holds.has(id));
let confirmed = false; // the apply job's site is the one the site half recorded
async function confirmSite() {
  const recorded = existsSync(`${RUN}/site.json`)
    ? JSON.parse(readFileSync(`${RUN}/site.json`, "utf8"))
    : null;
  const ledgerDb = ledger().findLast((e) => e.t === "db" && e.run === RUN_ID)?.id ?? null;
  const live = await siteIdentity().catch((error) => ({ error: String(error).slice(0, 200) }));
  const problems = [
    ...(recorded ? [] : ["no record of the site half's site"]),
    ...(mine()?.open && !mine().closed ? [] : [`no open run ${RUN_ID}`]),
    ...(whole(mine()) && awaited() ? [] : [`no whole record that ${RUN_ID}'s site half passed`]),
    ...(recorded?.commit === pins.commit && live.commit === pins.commit
      ? []
      : [`the site serves ${live.commit}, not ${pins.commit}`]),
    ...(recorded && live.accounts === recorded.accounts && live.accounts
      ? []
      : ["the site's account is not the one the site half seeded"]),
    ...(!HOSTED || (live.db && live.db === recorded?.db && live.db === ledgerDb)
      ? []
      : [
          `the database named for ${KEY} is ${live.db}, not ${recorded?.db} (${ledgerDb} in the ledger)`,
        ]),
    ...(live.error ? [live.error] : []),
  ];
  if (problems.length)
    throw new Check(
      `not this run's site, so nothing is written, rolled back or deleted: ${problems.join("; ")}`,
    );
  confirmed = true;
  if (HOSTED && process.env.GITHUB_OUTPUT)
    appendFileSync(process.env.GITHUB_OUTPUT, "confirmed=true\n");
}

async function recoveryApply(dir) {
  await confirmSite();
  // Then every piece of evidence, read only: the replay job passed, its record and release agree, the candidate's
  // statements are this checkout's, and the release is the reviewed one for the live hold. Nothing is written first.
  // The fetch step says fetched=true only when it retrieved every artifact whole; files left by a fetch that failed
  // part way, or by anything else, never release.
  const problems =
    process.env.FETCHED === "true"
      ? []
      : [`the evidence was not fetched whole (fetched=${process.env.FETCHED || "unset"})`];
  const has = (f) => lstatSync(f, { throwIfNoEntry: false })?.isFile() === true;
  const files = [
    `${dir}/replay.json`,
    `${dir}/release.sql`,
    ...REPLAY_INPUT.map((f) => `${INPUT}/${f}`),
    `${RUN}/tables-after-setup.json`,
  ];
  for (const f of files) if (!has(f)) problems.push(`missing ${basename(f)}`);
  if (problems.length) throw new Check(`release refused before any write: ${problems.join("; ")}`);
  // a release is applied only where its rollback can be checked
  problems.push(...baselineProblems(readBaseline(), await snapshot()));
  let replayed = null;
  try {
    replayed = JSON.parse(readFileSync(`${dir}/replay.json`, "utf8"));
  } catch {}
  const releaseText = readFileSync(`${dir}/release.sql`, "utf8");
  problems.push(...replayProblems(replayed, releaseText, process.env.REPLAY_RESULT));
  if (replayed?.passed !== true) problems.push("the replay record does not say it passed");
  const start = startOf(readFileSync(`${INPUT}/start.sql`, "utf8"));
  const texts = {
    hold: `${holdStatement("rehearsal", start)};\n`,
    snapshot: `${oneLine(SNAPSHOT_SQL)}\n`,
    end: `${oneLine(LIFT_SQL)}\n${oneLine(SNAPSHOT_SQL)}\n`,
  };
  for (const [name, text] of Object.entries(texts))
    if (replayed?.statements?.[name] !== text)
      problems.push(`the candidate's ${name} statement is not this checkout's`);
  if (replayed?.commit !== pins.commit) problems.push(`replayed on ${replayed?.commit}`);
  const live = await read(SNAPSHOT_SQL);
  const hold = live[0];
  const readings = live.filter((r) => r.seq !== null && r.part === 0);
  const release = checkRelease(releaseText, {
    hold,
    readings,
    commit: pins.commit,
    products: [APP],
  });
  problems.push(...release.problems);
  if (hold?.start_sha !== start.sha)
    problems.push("the live hold is not the one the starting export took");
  // checkRelease cannot know a reading's prices; the rehearsal set them, so the falls must be exactly those
  const falls = (release.falls ?? []).map((f) => `${f.previous_minor}->${f.final_minor}`);
  if (
    !release.problems.length &&
    JSON.stringify(falls) !== JSON.stringify(["1800->1500", "1500->1200"])
  )
    problems.push(`releases ${falls.join(" ")}, not the rehearsal's 1800->1500 1500->1200`);
  if (problems.length) throw new Check(`release refused before any write: ${problems.join("; ")}`);
  const { statements } = release;
  const apply = async (list) =>
    (await sql(...list.map((s) => [s]))).reduce((n, r) => n + r.rowsWritten, 0);
  const releasedRows = async () =>
    (await read("SELECT COUNT(*) AS n FROM price_alert_release"))[0].n;
  const key = "(SELECT key_id FROM price_alerts)";

  await step("apply-revoked", async () => {
    // eligibility lost at apply time: the key is revoked, so nothing is released and the held drops are discarded
    await sql([`UPDATE api_keys SET status = 'revoked' WHERE id = ${key}`]);
    const rows = await apply(statements);
    await quiet(2, "a release while the key is revoked");
    const left = await drops();
    check(
      (await releasedRows()) === 0 &&
        left.every((d) => d.held === 0) &&
        !left.some((d) => d.id === "bad-build-drop"),
      `after a revoked release ${JSON.stringify(left)}`,
    );
    await sql([`UPDATE api_keys SET status = 'active' WHERE id = ${key}`]);
    return { rows, released: 0 };
  });
  await step("apply-partial", async () => {
    // a release cut short after its first statements sends nothing; the whole file finishes it
    const rows = await apply(statements.slice(0, 2));
    await quiet(2, "a partial release");
    return { rows, statements: 2, of: statements.length };
  });
  await step("apply-whole", async () => {
    const rows = await apply(statements);
    await shadow("drain", {});
    const events = await deliveredCount(4, "the released drops");
    const released = events
      .slice(2)
      .map((e) => `${e.previousMinor}->${e.finalMinor}`)
      .sort();
    check(
      JSON.stringify(released) === JSON.stringify(["1500->1200", "1800->1500"]),
      `released ${released}`,
    );
    return { rows, released };
  });
  await step("apply-again", async () => {
    const rows = await apply(statements);
    await quiet(4, "a second whole release");
    const events = await delivered();
    const ids = events.map((e) => e.id);
    const left = await drops();
    check(
      rows === 0 &&
        new Set(ids).size === 4 &&
        (await releasedRows()) === 2 &&
        !events.some((e) => e.finalMinor === 900 || e.productId !== APP) &&
        left.every((d) => d.held === 0),
      `after a second release ${JSON.stringify({ rows, ids, left })}`,
    );
    return {
      rows,
      deliveries: events.map((e) => `${e.previousMinor}->${e.finalMinor}`),
      uniqueEvents: new Set(ids).size,
    };
  });
}

// ================================ main ================================
// Locally, `recovery <run dir> site` is the deploy job's precheck and site half, and `recovery <run dir> apply <replay
// dir>` the apply job's half and finish; `replay` runs between them, as its own job does.
const PHASE = HOSTED ? ARG : MODE === "recovery" ? `recovery-${REST[0]}` : "local";
const SITE_PHASES = ["local", "proof", "recovery-site", "recovery-apply"];
let code = 0;
let keep = false; // the recovery site half passed: the apply half needs the site as it is
// The site half's site is this run's own (precheck refused any other); the apply job's must be confirmed first.
if (PHASE !== "recovery-apply") confirmed = true;
try {
  if (!HOSTED && !["local", "recovery-site", "recovery-apply"].includes(PHASE))
    throw new Check(`usage: run.mjs recovery <run dir> site | apply <replay dir>`);
  if (
    ["local", "precheck", "recovery-precheck"].includes(PHASE) ||
    (!HOSTED && PHASE === "recovery-site")
  )
    code = await precheck();
  if (code === 0 && SITE_PHASES.includes(PHASE)) {
    try {
      if (PHASE === "local" || PHASE === "proof") await proof();
      if (PHASE === "recovery-site") {
        await recoverySite();
        keep = true;
        append(LEDGER, { t: "awaiting", run: RUN_ID });
      }
      if (PHASE === "recovery-apply") {
        if (!HOSTED) await site.start();
        await recoveryApply(resolve(HOSTED ? process.env.REPLAY_DIR : REST[1]));
      }
    } catch (error) {
      if (error instanceof SafeStop) {
        code = 4;
        say("SAFE_STOP", { reason: error.message });
      } else {
        code = 1;
        say("FAILED", { error: String(error?.stack ?? error).slice(0, 600) });
      }
    }
    if (keep || !confirmed) await site.stop();
    else if (HOSTED || site.up()) {
      try {
        await rollbackAndCleanup();
      } catch (error) {
        code = code || (error instanceof SafeStop ? 4 : 1);
        say("CLEANUP_FAILED", { error: String(error).slice(0, 400) });
        await site.stop();
        if (!HOSTED) rmSync(STATE, { recursive: true, force: true });
      }
    }
    // The process stopped on its own, so its record holds every step it started: a hosted finish may now release the
    // rest. A crash or a cancelled job writes no such entry, and then the record may be only what survived.
    if (mine()?.open) append(LEDGER, { t: "ended", run: RUN_ID, phase: PHASE, code });
  }
  if (!HOSTED && !keep && confirmed && !site.up()) rmSync(STATE, { recursive: true, force: true });
  // an unconfirmed local apply wrote nothing and keeps the run open, so a corrected command can still finish it
  if (!HOSTED && !keep && confirmed && mine()?.open) {
    const finished = await finish(code);
    code ||= finished;
  }
  if (PHASE === "finish" || PHASE === "recovery-finish")
    code = await finish(process.env.PROOF_OUTCOME ?? "unknown");
} catch (error) {
  code = code || 1;
  say("FAILED", { error: String(error?.stack ?? error).slice(0, 600) });
  if (!HOSTED) {
    await site.stop?.();
  }
}
const r = mine();
const byStep = r
  ? Object.fromEntries(
      [...r.holds].map(([id, held]) => [id, r.counts.has(id) ? r.counts.get(id) : `held ${held}`]),
    )
  : {};
say("END", {
  code,
  phase: PHASE,
  run: RUN_ID,
  runCharge: r?.charge ?? 0,
  keyTotal: charged(ledger()),
  cap: CAP,
  counts: COUNTS,
  localCounted: site.counted,
  byStep,
  refused: site.refused ?? [],
  escaped: [...new Set(site.escaped)],
  leftovers: { state: existsSync(STATE) },
});
process.exit(code);
