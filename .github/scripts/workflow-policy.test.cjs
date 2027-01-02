const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { test } = require("node:test");
const { parseExemptions } = require("./pr-limits.cjs");

const dir = join(__dirname, "..", "workflows");
const workflows = readdirSync(dir)
  .filter((f) => /\.ya?ml$/.test(f))
  .map((f) => ({
    file: f,
    text: readFileSync(join(dir, f), "utf8").replace(/^\s*#.*\n/gm, ""),
  }));

function jobs(text) {
  const body = text.split(/^jobs:\n/m)[1] ?? "";
  const found = {};
  for (const block of body.split(/^(?=  [\w-]+:\n)/m)) {
    const name = /^  ([\w-]+):\n/.exec(block)?.[1];
    if (name) found[name] = block;
  }
  return found;
}

const workflow = (file) => workflows.find((w) => w.file === file).text;
const header = (block) => block.split(/^ {4}steps:\n/m)[0];
const steps = (block) => block.split(/^ {6}- /m).slice(1);
const canWrite = (block) =>
  /contents: write|write-all|create-github-app-token|packages: write/.test(block);
const runsProjectCode = (block) =>
  /setup-ci-deps|setup-vp@|\b(?:vp|pnpm|npm|npx|yarn|bun|cargo|uv|pip|poetry|go|make) (?:install|i|ci|run|build|test|exec|sync|get|generate)\b/.test(
    block,
  );

for (const { file, text } of workflows) {
  test(`${file}: third-party actions are pinned to a full commit SHA`, () => {
    for (const m of text.matchAll(/^\s*-?\s*uses:\s*([^\s#]+)/gm)) {
      const ref = m[1];
      // ./ and $/ are actions in this repository; $/ reads them at the workflow's own commit.
      if (ref.startsWith("./") || ref.startsWith("$/") || ref.startsWith("docker://")) continue;
      assert.match(ref, /@[0-9a-f]{40}$/, `${ref} is not pinned to a commit SHA`);
    }
  });

  test(`${file}: permissions are declared, at the top or on every job`, () => {
    if (/^permissions:/m.test(text)) return;
    for (const [name, block] of Object.entries(jobs(text))) {
      assert.match(header(block), /^ {4}permissions:/m, `${name} has no permissions block`);
    }
  });

  test(`${file}: secrets reach steps, never the whole workflow or job`, () => {
    const top = text.split(/^jobs:\n/m)[0];
    assert.doesNotMatch(top, /secrets\./, "workflow-level env holds a secret");
    for (const [name, block] of Object.entries(jobs(text))) {
      if (/^ {4}uses: /m.test(block)) continue; // reusable workflow call passes secrets: explicitly
      const env = /^ {4}env:\n((?: {6}.*\n)*)/m.exec(header(block))?.[1] ?? "";
      assert.doesNotMatch(env, /secrets\./, `${name} puts a secret in job-level env`);
    }
  });

  test(`${file}: no job both holds a write token and installs or runs project code`, () => {
    for (const [name, block] of Object.entries(jobs(text))) {
      if (/^ {4}uses: /m.test(block)) continue;
      assert.ok(!(canWrite(block) && runsProjectCode(block)), `${name} can write and runs code`);
    }
  });

  test(`${file}: no job with an environment restores a dependency cache`, () => {
    for (const [name, block] of Object.entries(jobs(text))) {
      if (!/^ {4}environment:/m.test(block)) continue;
      assert.doesNotMatch(
        block,
        /actions\/cache|setup-ci-deps|(?<![-\w])cache:[ \t]*(?!false)\S/,
        `${name} restores a cache`,
      );
    }
  });

  if (/^\s*pull_request_target:/m.test(text)) {
    // pull_request_target runs with secrets, so a job that checks out the pull request's code must be
    // a build job with no secret, no environment and no token beyond a read-only one.
    test(`${file}: pull_request_target runs the pull request's code only in a bare read-only job`, () => {
      for (const [name, block] of Object.entries(jobs(text))) {
        if (!/ref:\s*\$\{\{\s*github\.event\.pull_request\.head\.(?:sha|ref)/.test(block)) continue;
        assert.doesNotMatch(block, /secrets\./, `${name} runs PR code next to a secret`);
        assert.doesNotMatch(block, /^ {4}environment:/m, `${name} runs PR code in an environment`);
        assert.match(
          header(block),
          /^ {4}permissions:\n {6}contents: read\n(?! {6}\S)/m,
          `${name} runs PR code with more than a read-only token`,
        );
      }
    });
  }
}

const ci = jobs(workflows.find(({ file }) => file === "ci.yml").text);

test("CI runs each Vitest shard once and checks thresholds on the merged coverage", () => {
  const { test, vitest, coverage } = ci;
  assert.match(test, /^    name: Test$/m);
  assert.match(test, /make test TEST_SCRIPT=test:ci/);
  const { scripts } = require("../../package.json");
  assert.doesNotMatch(scripts["test:ci"], /vitest/);
  for (const job of [test, vitest, coverage, ci["hook-tests"]]) {
    assert.match(header(job), /!cancelled\(\) && needs\.changes\.outputs\.test != 'false'/);
  }
  const shards = JSON.parse(/shard: (\[.*\])/.exec(header(vitest))[1]);
  assert.ok(shards.length > 1);
  assert.deepEqual(
    shards,
    shards.map((_, i) => i + 1),
  );
  assert.match(header(vitest), /fail-fast: false/);
  assert.match(vitest, /--shard="\$SHARD\/\$TOTAL"/);
  assert.match(vitest, /--reporter=blob/);
  assert.match(vitest, /--coverage --no-coverage\.thresholds/);
  assert.match(coverage, /needs: \[changes, vitest\]/);
  assert.match(coverage, /--mergeReports=\S+ --coverage/);
  assert.doesNotMatch(coverage, /--no-coverage\.thresholds/);
});

test("Check requires every job unless the change detector explicitly allows skipping it", () => {
  const { check, ...jobs } = ci;
  assert.match(header(check), /^    name: Check$/m);
  assert.match(header(check), /if: \$\{\{ always\(\) \}\}/);
  const needs = /needs: \[(.*)\]/.exec(header(check))[1].split(", ");
  assert.deepEqual(needs.sort(), Object.keys(jobs).sort());
  const run = check.split("run: |\n")[1];
  const results = Object.fromEntries(needs.map((name) => [name, { result: "success" }]));
  function passes(overrides) {
    const env = { ...process.env, RESULTS: JSON.stringify({ ...results, ...overrides }) };
    return spawnSync("bash", ["-e", "-c", run], { env }).status === 0;
  }
  assert.ok(passes({}));
  for (const name of needs) {
    for (const result of ["failure", "cancelled", "skipped"]) {
      assert.ok(!passes({ [name]: { result } }), `${name} ${result}`);
    }
    assert.ok(!passes({ [name]: undefined }), `missing ${name}`);
  }
  const skipped = { result: "skipped" };
  const outputs = { build: "false", typecheck: "false", test: "false" };
  const docs = {
    changes: { result: "success", outputs },
    build: skipped,
    test: skipped,
    "hook-tests": skipped,
    vitest: skipped,
    coverage: skipped,
  };
  assert.ok(passes(docs));
  for (const key of Object.keys(outputs)) {
    assert.ok(
      !passes({ ...docs, changes: { result: "success", outputs: { ...outputs, [key]: "true" } } }),
    );
  }
});

test("test-site.yml runs the pinned alert shadow candidate only in bare jobs, never in the deploy job", () => {
  const { text } = workflows.find((w) => w.file === "test-site.yml");
  const { "shadow-build": build, "shadow-verify": verify, deploy } = jobs(text);
  for (const [name, job] of [
    ["shadow-build", build],
    ["shadow-verify", verify],
  ]) {
    assert.match(
      job,
      /ref: \$\{\{ (?:steps\.pin|needs\.shadow-build)\.outputs\.commit \}\}\n {10}path: candidate\n/,
    );
    assert.doesNotMatch(job, /secrets\./, `${name} runs the candidate next to a secret`);
    assert.doesNotMatch(job, /^ {4}environment:/m, `${name} runs the candidate in an environment`);
    // after its checkout, the candidate runs only through run.mjs, which runs it in a container (cache poisoning)
    const after = steps(job).slice(
      steps(job).findIndex((step) => /path: candidate/.test(step)) + 1,
    );
    for (const step of after.filter((step) => /^ *run: /m.test(step)))
      assert.match(
        step,
        new RegExp(
          `^ {8}run: node \\.github/scripts/alert-shadow/run\\.mjs ${name.slice(7)} [^\\n]*\\n$`,
          "m",
        ),
        `${name} runs the candidate outside run.mjs ${name.slice(7)}`,
      );
    assert.doesNotMatch(after.join(""), /working-directory:/);
  }
  assert.doesNotMatch(build, /github\.token/);
  assert.match(header(build), /^ {4}permissions:\n {6}contents: read\n(?! {6}\S)/m);
  // shadow-verify's token, read-only, fetches the readings before the candidate is checked out
  assert.match(
    header(verify),
    /^ {4}permissions:\n {6}actions: read\n {6}contents: read\n(?! {6}\S)/m,
  );
  const verifySteps = steps(verify);
  const candidateAt = verifySteps.findIndex((step) => /path: candidate/.test(step));
  verifySteps.forEach((step, i) => {
    if (/github\.token/.test(step))
      assert.ok(i < candidateAt, "the token reaches a step after the candidate");
  });
  assert.match(header(verify), /^ {4}needs: \[shadow-build, deploy\]\n/m);
  assert.match(
    header(verify),
    /!cancelled\(\)/,
    "a deploy job failed on late counts would drop the verifier",
  );
  assert.doesNotMatch(
    header(verify),
    /needs\.deploy\.result/,
    "a deploy job failed on late counts would drop the verifier",
  );
  // a delete or sweep waits for a proof on the key it targets, whatever its shadow or recovery switch says
  assert.match(
    text,
    /^ {2}group: deploy-ts-\$\{\{ inputs\.operation == 'deploy' && \(inputs\.verify_alert_shadow \|\| inputs\.verify_alert_recovery\) && format\('\{0\}r\{1\}', inputs\.key, github\.run_id\) \|\| inputs\.key \}\}$/m,
  );
  // the deploy job holds the staging environment: it takes the bundle from shadow-build and never touches the candidate
  assert.match(header(deploy), /^ {4}needs: shadow-build\n/m);
  const builds = steps(deploy).filter((step) => /test-site-build\.sh/.test(step));
  assert.equal(builds.length, 1);
  assert.match(builds[0], /steps\.source\.outputs\.built == ''/);
  assert.doesNotMatch(deploy, /candidate|CANDIDATE|run\.mjs verify/);
  for (const step of steps(deploy).filter((step) => /uses: actions\/checkout@/.test(step)))
    assert.doesNotMatch(
      step,
      /ref:|path:/,
      "the deploy job checks out something other than this workflow's commit",
    );
});

test("PR limits can load the contribution triage exemptions", () => {
  parseExemptions(readFileSync(join(__dirname, "..", "TRIAGE_EXEMPTIONS.td"), "utf8"));
});

// The names under `on:`, in any of the forms that GitHub accepts. An inline mapping also returns its inner keys.
function triggers(text) {
  const [, inline, block] = /^["']?on["']?:(.*)\n((?:(?: .*)?\n)*)/m.exec(text);
  const flow = inline.replace(/#.*/, "").trim();
  if (flow) return `${flow}\n${block.replace(/#.*/g, "")}`.match(/\w+/g) ?? [];
  const indent = /^ +/.exec(block)[0];
  return [...block.matchAll(new RegExp(`^${indent}(?:- *)?["']?(\\w+)`, "gm"))].map((m) => m[1]);
}

// A job reaches production through the environment that holds its credentials, or by starting a workflow that does.
const reachesProduction = (text) =>
  Object.values(jobs(text)).some((block) =>
    /production|\$\{\{/i.test(/^ {4}environment:(.*\n(?: {6}.*\n)*)/m.exec(block)?.[1] ?? ""),
  ) || /(?:workflow run|workflows\/|workflow_id:) *["']?deploy-[\w-]*production/.test(text);

test("only a manual run starts a workflow that can reach production", () => {
  const reaching = workflows.filter(({ text }) => reachesProduction(text));
  assert.ok(
    reaching.some(({ file }) => file === "deploy-production.yml"),
    "deploy-production.yml is not recognized",
  );
  for (const { file, text } of reaching) {
    assert.deepEqual(
      triggers(text),
      ["workflow_dispatch"],
      `${file} can reach production without a manual run`,
    );
  }
});

// Evaluates a job's `if` for one ref and one chosen environment.
const starts = (block, ref, environment) => {
  const [, text] = /^ {4}if: (.+)$/m.exec(block) ?? [null, "true"];
  const github = {
    ref,
    repository: "TogetherWeOwn/game-data-api",
    event_name: "workflow_dispatch",
  };
  const startsWith = (value, prefix) => value.startsWith(prefix);
  return Boolean(
    new Function("github", "inputs", "startsWith", `return ${text}`)(
      github,
      { environment },
      startsWith,
    ),
  );
};
const usesProduction = (block) =>
  /production|\$\{\{/i.test(/^ {4}environment:(.*\n(?: {6}.*\n)*)/m.exec(block)?.[1] ?? "");

// A name that is an expression can be `production`, whatever the rest of the file says.
const productionJobs = (all) =>
  all.flatMap(({ file, text }) =>
    Object.entries(jobs(text))
      .filter(([, block]) => usesProduction(block))
      .filter(
        ([, block]) => !/^ {4}environment:\s*(?:\n {6}name:)? *(?:staging|preview)/m.test(block),
      )
      .map(([name, block]) => ({ name: `${file} ${name}`, block })),
  );

test("a job gets the production environment only on a production- tag", () => {
  const added = (environment) => ({
    file: "new.yml",
    text: `on: workflow_dispatch\njobs:\n  new:\n    environment: ${environment}\n    steps:\n      - run: true\n`,
  });
  for (const [environment, count] of [
    ["production", 1],
    ["${{ inputs.environment }}", 1],
    ["staging", 0],
  ]) {
    assert.equal(productionJobs([added(environment)]).length, count, environment);
  }
  const found = productionJobs(workflows);
  assert.deepEqual(found.map(({ name }) => name).sort(), [
    "deploy-production.yml deploy_production",
    "rollback.yml rollback",
    "stripe-endpoint-sync.yml sync",
  ]);
  for (const { name, block } of found) {
    assert.equal(
      starts(block, "refs/tags/production-20261228-050000", "production"),
      true,
      `${name} refuses the tag`,
    );
    for (const ref of [
      "refs/heads/main",
      "refs/heads/production-x",
      "refs/tags/v1.0.0",
      "refs/tags/preproduction-1",
    ]) {
      assert.equal(starts(block, ref, "production"), false, `${name} gets production on ${ref}`);
    }
  }
});

test("production rollback checks deploys before taking the shared production lock", () => {
  const { preflight, rollback } = jobs(workflow("rollback.yml"));
  const deploy = workflow("deploy-production.yml");
  assert.match(deploy, /^  group: game-data-api-production\n  cancel-in-progress: false$/m);
  assert.match(deploy, /^run-name: Deploy production \$\{\{ github.ref \}\}$/m);
  assert.match(rollback, /^    needs: preflight$/m);
  assert.match(
    rollback,
    /group: .*inputs.environment == 'production' && 'game-data-api-production' \|\| 'game-data-api-staging-rollback'/,
  );
  assert.match(rollback, /cancel-in-progress: false/);
  assert.doesNotMatch(preflight, /concurrency:|continue-on-error:|secrets\./);
  assert.match(preflight, /timeout-minutes: 1/);
  const [, guard] = steps(preflight);
  const recheck = steps(rollback).find((step) => step.includes("rollback-deploys.cjs verify"));
  assert.match(recheck, /PREFLIGHT: .*needs.preflight.outputs.snapshot/);
  assert.match(recheck, /if: inputs.environment == 'production'/);
  assert.ok(
    rollback.indexOf("rollback-deploys.cjs verify") < rollback.indexOf("ci-rollback.mjs plan"),
  );
  assert.match(
    guard,
    /if: inputs.environment == 'production' && startsWith\(github.ref, 'refs\/tags\/production-'\)/,
  );
  assert.match(guard, /shell: bash/);
  const body = (step) => step.split(/^ {8}run: \|\n/m)[1];
  const run = body(guard);
  assert.ok(run);
  const mock = `GITHUB_OUTPUT=$(mktemp)
  trap 'cat "$GITHUB_OUTPUT"; rm -f "$GITHUB_OUTPUT"' EXIT
  gh() {
    [[ $# == 4 && $1 == api && $2 == --paginate && $3 == --slurp &&
       $4 == "repos/o/r/actions/workflows/deploy-production.yml/runs?per_page=100" ]] || return 99
    echo "scan" >&2
    printf '%s\\n' "$RESPONSE"
    return "$API_STATUS"
  }
  `;
  const check = (response, status = 0, repository = "o/r", snapshot) =>
    spawnSync(
      "bash",
      ["-e", "-o", "pipefail", "-c", mock + (snapshot === undefined ? run : body(recheck))],
      {
        cwd: join(__dirname, "../.."),
        encoding: "utf8",
        env: {
          PATH: process.env.PATH,
          GITHUB_REPOSITORY: repository,
          PREFLIGHT: snapshot,
          RESPONSE: response,
          API_STATUS: String(status),
        },
      },
    );
  const entry = (branch, ref = "tags", status = "queued", id = 1) => ({
    id,
    status,
    run_attempt: 1,
    head_branch: branch,
    display_title: `Deploy production refs/${ref}/${branch}`,
  });
  const page = (...runs) => JSON.stringify([{ total_count: runs.length, workflow_runs: runs }]);
  const done = entry("production-1", "tags", "completed", 2);
  for (const status of ["in_progress", "queued", "waiting", "pending", "requested"]) {
    const active = check(
      JSON.stringify([
        { total_count: 2, workflow_runs: [done] },
        { total_count: 2, workflow_runs: [entry("Production-x", "tags", status)] },
      ]),
    );
    assert.equal(active.status, 1);
    assert.match(active.stderr, /^scan\n::error::Deploy production is active/);
  }
  for (const allowed of [
    page(),
    page(done),
    page(entry("main", "heads")),
    page(entry("production-x", "heads")),
    page(entry("v1")),
  ])
    assert.equal(check(allowed).status, 0);
  const snapshot = check(page(done)).stdout.trim().split("=")[1];
  assert.match(snapshot, /^[a-f0-9]{64}$/);
  const verify = (response, saved = snapshot) => check(response, 0, "o/r", saved);
  assert.equal(verify(page(done)).status, 0);
  const completed = entry("production-2", "tags", "completed");
  const skipped = { ...entry("production-x", "heads", "completed"), conclusion: "skipped" };
  assert.deepEqual(
    [
      verify(page(done, { ...completed, head_branch: null })),
      verify(page(done, { ...completed, head_branch: "main" })),
      verify(page(done, skipped)),
    ].map((result) => result.status),
    [1, 1, 0],
  );
  const legacy = { ...skipped, display_title: "Deploy production" };
  assert.equal(verify(page(done, legacy)).status, 0);
  assert.equal(verify(page(done, { ...legacy, status: "queued" })).status, 1);
  assert.equal(verify(page(done, { ...legacy, conclusion: "success" })).status, 1);
  assert.equal(verify(page(done, { ...completed, display_title: "Deploy production" })).status, 1);
  assert.equal(verify(page(done, entry("v1", "tags", "completed"))).status, 0);
  assert.equal(verify(page(done), "").status, 1);
  assert.equal(verify(page(done, entry("production-2"))).status, 1);
  assert.equal(verify(page(done, entry("production-2", "tags", "completed"))).status, 1);
  assert.equal(verify(page({ ...done, run_attempt: 2 })).status, 1);
  assert.equal(check(page(), 22).status, 22);
  assert.notEqual(check(page(), 0, "unexpected/repo").status, 0);
  const main = entry("main", "heads");
  for (const failed of [
    check("not JSON"),
    check("{}"),
    check("[]"),
    check('[{"total_count":1,"workflow_runs":[]}]'),
    check(page() + "\n" + page()),
    check(page(main, main)),
    check(page(entry(""))),
    check(page({ ...main, head_branch: null })),
    check(page({ ...entry("production-1"), head_branch: "main" })),
    check(page({ ...main, status: null })),
    check(page({ ...main, id: null })),
    check(page({ ...main, id: 1.5 })),
    check(page({ ...main, status: " " })),
    check(page(entry("v..1"))),
  ]) {
    assert.equal(failed.status, 1);
    assert.match(failed.stderr, /Could not check Deploy production/);
  }
});

test("a rollback or Stripe sync on the wrong ref fails instead of being skipped", () => {
  for (const [file, job] of [
    ["rollback.yml", "rollback"],
    ["stripe-endpoint-sync.yml", "sync"],
  ]) {
    const all = jobs(workflow(file));
    for (const environment of ["staging", "production"]) {
      for (const ref of [
        "refs/heads/main",
        "refs/heads/x",
        "refs/tags/production-1",
        "refs/tags/v1",
      ]) {
        assert.notEqual(
          starts(all[job], ref, environment),
          starts(all["wrong-ref"], ref, environment),
          `${file} ${environment} ${ref}`,
        );
      }
    }
    assert.equal(
      starts(all[job], "refs/heads/main", "staging"),
      true,
      `${file} refuses staging on main`,
    );
    assert.match(all["wrong-ref"], /exit 1/);
  }
});

test("the manual-run rule sees an automatic trigger in every form", () => {
  for (const on of [
    "on:\n  push:\n    branches:\n      - main\n  workflow_dispatch:\n",
    'on:\n  workflow_dispatch:\n  schedule:\n    - cron: "17 9 * * *"\n',
    "on:\n  workflow_run: # after CI\n    workflows: [CI]\n",
    "on:\n  - workflow_dispatch\n  - push\n",
    "on: [push, workflow_dispatch]\n",
    "on: [workflow_dispatch,\n  push]\n",
    "on: [\n  workflow_dispatch, push]\n",
    "on: push\n",
    "on: { push: { branches: [main] } }\n",
  ]) {
    assert.notDeepEqual(triggers(`name: x\n\n${on}\njobs:\n`), ["workflow_dispatch"], on);
  }
  assert.deepEqual(
    triggers(
      "on:\n  workflow_dispatch:\n    inputs:\n      push:\n        type: string\n\njobs:\n",
    ),
    ["workflow_dispatch"],
  );
});

test("a release stops unless its commit is the head of main with a passed Check", (t) => {
  const bin = mkdtempSync(join(tmpdir(), "release-gate-"));
  t.after(() => rmSync(bin, { recursive: true }));
  writeFileSync(
    join(bin, "gh"),
    '#!/usr/bin/env bash\ncase $2 in\n  */commits/main) cat "$MAIN" ;;\n  */check-runs\\?check_name=Check*) echo "$CHECKS"; [[ -z $NEXT ]] || echo "$NEXT" > "$MAIN" ;;\n  *) exit 1 ;;\nesac\n',
    { mode: 0o755 },
  );
  const sha = "a".repeat(40);
  // `next` is where main moves to while the gate reads the Check.
  const gateWhile = (next, main, ...check_runs) => {
    writeFileSync(join(bin, "main"), main && JSON.stringify({ sha: main }));
    return spawnSync("bash", [join(__dirname, "release-gate.sh")], {
      encoding: "utf8",
      env: {
        PATH: `${bin}:${process.env.PATH}`,
        GITHUB_REPOSITORY: "o/r",
        GITHUB_SHA: sha,
        MAIN: join(bin, "main"),
        NEXT: next && JSON.stringify({ sha: next }),
        CHECKS: JSON.stringify({ check_runs }),
      },
    });
  };
  const gate = (...answers) => gateWhile("", ...answers);
  const passed = { status: "completed", conclusion: "success" };
  assert.equal(gate(sha, passed).status, 0);
  const moved = gate("b".repeat(40), passed);
  assert.equal(moved.status, 1);
  assert.match(moved.stdout, /main is at b{40}/);
  assert.equal(
    gateWhile("b".repeat(40), sha, passed).status,
    1,
    "main moved while the gate read the Check",
  );
  for (const [name, stopped] of Object.entries({
    failed: gate(sha, { status: "completed", conclusion: "failure" }),
    "still running": gate(sha, { status: "in_progress", conclusion: null }),
    "one of two failed": gate(sha, passed, { status: "completed", conclusion: "failure" }),
    missing: gate(sha),
    "unreadable main": gate("", passed),
  })) {
    assert.notEqual(stopped.status, 0, `a release starts with a Check that is ${name}`);
  }
});

// The gate counts only as a step of its own that always runs and whose failure stops the job.
const gateStep = (step) =>
  /^ {8}run: bash \.github\/scripts\/release-gate\.sh$/m.test(step) &&
  !/^(?: {8})?(?:if|continue-on-error):/m.test(step);

function ungatedJobs(text) {
  return Object.entries(jobs(text))
    .filter(([, block]) => {
      const all = steps(block);
      const secret = all.findIndex((step) => /secrets\./.test(step));
      const gate = all.findIndex(gateStep);
      return (
        /^ {4}continue-on-error:/m.test(header(block)) ||
        (secret >= 0 && (gate < 0 || gate >= secret))
      );
    })
    .map(([name]) => name);
}

test("each production job checks its commit before it reads a secret", () => {
  const text = workflow("deploy-production.yml");
  assert.deepEqual(ungatedJobs(text), []);
  const run = "        run: bash .github/scripts/release-gate.sh\n";
  for (const broken of [
    "",
    `        if: false\n${run}`,
    `        continue-on-error: true\n${run}`,
    `${run}        env:\n          TOKEN: \${{ secrets.TOKEN }}\n`,
  ]) {
    assert.notDeepEqual(ungatedJobs(text.replace(run, broken)), [], broken || "the gate removed");
  }
});

test("every job that checks out code does not keep the token unless it pushes", () => {
  for (const { file, text } of workflows) {
    for (const [name, block] of Object.entries(jobs(text))) {
      for (const step of steps(block)) {
        if (!/uses: actions\/checkout@/.test(step)) continue;
        if (/persist-credentials: true/.test(step)) {
          assert.ok(canWrite(block), `${file} ${name} keeps checkout credentials but never writes`);
        }
      }
    }
  }
});

test("no workflow pushes to main, where changes land through reviewed pull requests", () => {
  for (const { file, text } of workflows) {
    assert.doesNotMatch(text, /git push[^\n]*\bmain\b/, `${file} pushes to main`);
  }
});

const INGEST_SECRET_NAME = /\b(?:INGEST_KEY_[A-Z0-9_]+|INGEST_TICKET_SECRET[A-Z0-9_]*)\b/g;

function ingestSecretMismatch(workflowText, deployScriptText) {
  const cleanWorkflow = workflowText.replace(/#.*$/gm, "");
  const deployJob = jobs(cleanWorkflow).deploy_production ?? "";
  const allSteps = steps(deployJob);
  const deploySteps = allSteps.filter((step) =>
    /^ {8}run:.*\bscripts\/ci-deploy\.sh\b/m.test(step),
  );
  assert.equal(
    deploySteps.length,
    1,
    "deploy-production.yml must have one scripts/ci-deploy.sh step",
  );
  const [deployStep] = deploySteps;

  const strayWorkflowRefs = new Set();
  for (const [jobName, block] of Object.entries(jobs(cleanWorkflow))) {
    for (const [name] of header(block).matchAll(INGEST_SECRET_NAME)) {
      strayWorkflowRefs.add(`${jobName}:${name}`);
    }
    for (const step of steps(block)) {
      if (jobName === "deploy_production" && step === deployStep) continue;
      for (const [name] of step.matchAll(INGEST_SECRET_NAME)) {
        strayWorkflowRefs.add(`${jobName}:${name}`);
      }
    }
  }

  const envMatch = /^ {8}env:\n((?: {10}.*\n?)*)/m.exec(deployStep);
  assert.ok(envMatch, "deploy-production.yml scripts/ci-deploy.sh step has no env block");
  const envBlock = envMatch[1];
  const outsideEnv =
    deployStep.slice(0, envMatch.index) + deployStep.slice(envMatch.index + envMatch[0].length);
  const invalidBindings = [];
  for (const [name] of outsideEnv.matchAll(INGEST_SECRET_NAME)) {
    invalidBindings.push(`outside-env:${name}`);
  }

  const inWorkflow = new Set();
  for (const line of envBlock.split("\n")) {
    if (!line.trim()) continue;
    const entry = /^ {10}([A-Z0-9_]+):\s*(.+?)\s*$/.exec(line);
    if (!entry) {
      if (INGEST_SECRET_NAME.test(line)) invalidBindings.push(line.trim());
      INGEST_SECRET_NAME.lastIndex = 0;
      continue;
    }
    const [, key, value] = entry;
    const mentionsIngest =
      /^(?:INGEST_KEY_[A-Z0-9_]+|INGEST_TICKET_SECRET[A-Z0-9_]*)$/.test(key) ||
      /\bsecrets\.(?:INGEST_KEY_[A-Z0-9_]+|INGEST_TICKET_SECRET[A-Z0-9_]*)\b/.test(value);
    if (!mentionsIngest) continue;
    if (value !== `\${{ secrets.${key} }}`) {
      invalidBindings.push(`${key}: ${value}`);
      continue;
    }
    inWorkflow.add(key);
  }
  assert.ok(inWorkflow.size > 0, "deploy-production.yml passes no ingest secrets");

  const cleanDeployScript = deployScriptText.replace(/#.*$/gm, "");
  const jqObject = /jq -n 'env \| \{([\s\S]*?)\}/.exec(cleanDeployScript)?.[1];
  assert.ok(jqObject, "scripts/ci-deploy.sh has no jq env secrets object");

  const inDeployScript = new Set();
  for (const [name] of jqObject.matchAll(INGEST_SECRET_NAME)) {
    inDeployScript.add(name);
  }
  assert.ok(inDeployScript.size > 0, "scripts/ci-deploy.sh lists no ingest secrets");

  return {
    missingFromWorkflow: [...inDeployScript].filter((name) => !inWorkflow.has(name)).sort(),
    missingFromDeployScript: [...inWorkflow].filter((name) => !inDeployScript.has(name)).sort(),
    invalidBindings: invalidBindings.sort(),
    strayWorkflowRefs: [...strayWorkflowRefs].sort(),
  };
}

test("deploy-production.yml and scripts/ci-deploy.sh pass the same ingest secrets", () => {
  const deployWorkflow = workflow("deploy-production.yml");
  const deployScript = readFileSync(join(__dirname, "../..", "scripts/ci-deploy.sh"), "utf8");
  const clean = {
    missingFromWorkflow: [],
    missingFromDeployScript: [],
    invalidBindings: [],
    strayWorkflowRefs: [],
  };
  assert.deepEqual(ingestSecretMismatch(deployWorkflow, deployScript), clean);

  const missingWorkflowKey = deployWorkflow.replace(
    "          INGEST_KEY_EPIC: ${{ secrets.INGEST_KEY_EPIC }}\n",
    "",
  );
  assert.notEqual(missingWorkflowKey, deployWorkflow);
  assert.deepEqual(ingestSecretMismatch(missingWorkflowKey, deployScript), {
    ...clean,
    missingFromWorkflow: ["INGEST_KEY_EPIC"],
  });

  const missingDeployKey = deployScript.replace("INGEST_KEY_EPIC, ", "");
  assert.notEqual(missingDeployKey, deployScript);
  assert.deepEqual(ingestSecretMismatch(deployWorkflow, missingDeployKey), {
    ...clean,
    missingFromDeployScript: ["INGEST_KEY_EPIC"],
  });

  const missingDeployTicketSecret = deployScript.replace("INGEST_TICKET_SECRET_GMG, ", "");
  assert.notEqual(missingDeployTicketSecret, deployScript);
  assert.deepEqual(ingestSecretMismatch(deployWorkflow, missingDeployTicketSecret), {
    ...clean,
    missingFromDeployScript: ["INGEST_TICKET_SECRET_GMG"],
  });

  const missingBaseTicketSecret = deployScript.replace("INGEST_TICKET_SECRET, ", "");
  assert.notEqual(missingBaseTicketSecret, deployScript);
  assert.deepEqual(ingestSecretMismatch(deployWorkflow, missingBaseTicketSecret), {
    ...clean,
    missingFromDeployScript: ["INGEST_TICKET_SECRET"],
  });

  const wrongEnvKey = deployWorkflow.replace(
    "          INGEST_KEY_EPIC: ${{ secrets.INGEST_KEY_EPIC }}\n",
    "          WRONG_KEY: ${{ secrets.INGEST_KEY_EPIC }}\n",
  );
  assert.deepEqual(ingestSecretMismatch(wrongEnvKey, deployScript), {
    ...clean,
    missingFromWorkflow: ["INGEST_KEY_EPIC"],
    invalidBindings: ["WRONG_KEY: ${{ secrets.INGEST_KEY_EPIC }}"],
  });

  const swappedKeys = deployWorkflow
    .replace(
      "          INGEST_KEY_EPIC: ${{ secrets.INGEST_KEY_EPIC }}\n",
      "          INGEST_KEY_EPIC: ${{ secrets.INGEST_KEY_GMG }}\n",
    )
    .replace(
      "          INGEST_KEY_GMG: ${{ secrets.INGEST_KEY_GMG }}\n",
      "          INGEST_KEY_GMG: ${{ secrets.INGEST_KEY_EPIC }}\n",
    );
  assert.deepEqual(ingestSecretMismatch(swappedKeys, deployScript), {
    ...clean,
    missingFromWorkflow: ["INGEST_KEY_EPIC", "INGEST_KEY_GMG"],
    invalidBindings: [
      "INGEST_KEY_EPIC: ${{ secrets.INGEST_KEY_GMG }}",
      "INGEST_KEY_GMG: ${{ secrets.INGEST_KEY_EPIC }}",
    ],
  });

  const outsideEnvRef = missingWorkflowKey.replace(
    "        run: scripts/ci-deploy.sh production\n",
    "        if: ${{ secrets.INGEST_KEY_EPIC != '' }}\n        run: scripts/ci-deploy.sh production\n",
  );
  assert.deepEqual(ingestSecretMismatch(outsideEnvRef, deployScript), {
    ...clean,
    missingFromWorkflow: ["INGEST_KEY_EPIC"],
    invalidBindings: ["outside-env:INGEST_KEY_EPIC"],
  });

  const commentedDeployKey = deployScript.replace("INGEST_KEY_EPIC, ", "# INGEST_KEY_EPIC,\n    ");
  assert.deepEqual(ingestSecretMismatch(deployWorkflow, commentedDeployKey), {
    ...clean,
    missingFromDeployScript: ["INGEST_KEY_EPIC"],
  });

  const strayInOtherStep = deployWorkflow.replace(
    "      - name: Check the release commit\n",
    "      - name: Check the release commit\n        env:\n          INGEST_KEY_STRAY: ${{ secrets.INGEST_KEY_STRAY }}\n",
  );
  assert.deepEqual(ingestSecretMismatch(strayInOtherStep, deployScript), {
    ...clean,
    strayWorkflowRefs: ["deploy_production:INGEST_KEY_STRAY"],
  });

  assert.throws(
    () => ingestSecretMismatch("jobs:\n  deploy_production:\n    steps:\n", deployScript),
    /scripts\/ci-deploy\.sh step/,
  );
  assert.throws(
    () => ingestSecretMismatch(deployWorkflow, "# jq -n 'env | { INGEST_KEY_EPIC }'\n"),
    /jq env secrets object/,
  );
});
