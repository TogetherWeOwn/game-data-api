import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const source = fileURLToPath(new URL("..", import.meta.url));
const GOOD = "export const example = { value: 1 };\n";
const BAD = "export const example={value:1}\n";
const MAKE = ["make", "setup"];
const T3 = ["bash", "scripts/setup-worktree.sh"];

function fixture(t) {
  const base = mkdtempSync(join(tmpdir(), "gda-hooks-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const clone = join(base, "clone");
  const remote = join(base, "remote.git");
  const hooks = join(base, "global hooks");
  const log = join(base, "log");
  const globalConfig = join(base, "gitconfig");
  const bin = join(base, "bin");
  for (const dir of [clone, hooks, bin]) mkdirSync(dir);
  writeFileSync(globalConfig, "[user]\n\tname = Test\n\temail = test@example.invalid\n");
  // Setup runs npm ci. The fixture links the installed packages instead.
  writeFileSync(join(bin, "npm"), "#!/bin/sh\n", { mode: 0o755 });

  const env = {
    PATH: `${bin}:${process.env.PATH}`,
    HOME: base,
    TMPDIR: base,
    GIT_CONFIG_GLOBAL: globalConfig,
    GIT_CONFIG_NOSYSTEM: "1",
    T3CODE_PROJECT_ROOT: clone,
    HOOK_LOG: log,
  };
  const run = (command, { cwd = clone, ...extra } = {}) => {
    const result = spawnSync(command[0], command.slice(1), {
      cwd,
      env: { ...env, ...extra },
      encoding: "utf8",
    });
    return { status: result.status, output: `${result.stdout}${result.stderr}` };
  };
  const ok = (command, options) => {
    const result = run(command, options);
    assert.equal(result.status, 0, `${command.join(" ")}\n${result.output}`);
    return result.output.trim();
  };
  const git = (...args) => ok(["git", ...args]);
  const hook = (dir, name, body) => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, name), `#!/bin/sh\n${body}\n`);
    chmodSync(join(dir, name), 0o755);
  };
  // Records its arguments and input, and fails when REJECT names it.
  const record = (name) =>
    `{ echo "${name} $*"; [ "${name}" != pre-push ] || cat; } >>"$HOOK_LOG"\n[ "$REJECT" != ${name} ] || exit 7`;
  const calls = (name) =>
    existsSync(log)
      ? readFileSync(log, "utf8")
          .split("\n")
          .filter((line) => line.startsWith(name))
      : [];

  for (const path of [
    ".gitattributes",
    ".githooks",
    ".gitignore",
    ".oxfmtrc.json",
    "Makefile",
    "eslint.config.mjs",
    "package.json",
    "scripts",
  ]) {
    cpSync(join(source, path), join(clone, path), { recursive: true, verbatimSymlinks: true });
  }
  symlinkSync(join(source, "node_modules"), join(clone, "node_modules"));
  git("init", "-q", "-b", "main");
  writeFileSync(join(clone, ".git/info/exclude"), "node_modules\n");
  git("add", ".");
  git("commit", "-qm", "base");
  git("init", "-q", "--bare", remote);
  git("remote", "add", "origin", remote);
  git("push", "-q", "origin", "main");

  const commit = (staged, unstaged, { cwd = clone, ...extra } = {}) => {
    const file = join(cwd, "check.ts");
    writeFileSync(file, staged);
    ok(["git", "add", "check.ts"], { cwd });
    writeFileSync(file, unstaged);
    return run(["git", "commit", "-qm", "check"], { cwd, ...extra });
  };
  const assertStagedCheck = (cwd = clone) => {
    const before = ok(["git", "rev-parse", "HEAD"], { cwd });
    const bad = commit(BAD, GOOD, { cwd });
    assert.notEqual(bad.status, 0, "Git committed a badly formatted staged file");
    assert.match(bad.output, /check\.ts/);
    assert.equal(ok(["git", "rev-parse", "HEAD"], { cwd }), before);
    const good = commit(GOOD, BAD, { cwd });
    assert.equal(good.status, 0, good.output);
    assert.notEqual(ok(["git", "rev-parse", "HEAD"], { cwd }), before);
  };
  const remoteHead = (branch = "main") =>
    run(["git", "--git-dir", remote, "rev-parse", "--verify", "-q", branch]).output.trim();
  const assertPushCheck = (cwd = clone, branch = "main") => {
    const before = remoteHead(branch);
    const head = ok(["git", "rev-parse", "HEAD"], { cwd });
    assert.notEqual(head, before);
    const push = ["git", "push", "-q", "origin", branch];
    assert.notEqual(run(push, { cwd, REJECT: "pre-push" }).status, 0, "Git skipped pre-push");
    assert.equal(remoteHead(branch), before);
    rmSync(log, { force: true });
    ok(push, { cwd });
    assert.equal(remoteHead(branch), head);
    assert.deepEqual(readFileSync(log, "utf8").trim().split("\n"), [
      `pre-push origin ${remote}`,
      `refs/heads/${branch} ${head} refs/heads/${branch} ${before || "0".repeat(40)}`,
    ]);
  };

  return {
    base,
    clone,
    globalConfig,
    hooks,
    log,
    assertPushCheck,
    assertStagedCheck,
    calls,
    commit,
    git,
    hook,
    ok,
    record,
    run,
  };
}

for (const setup of [MAKE, T3]) {
  test(`${setup.join(" ")} adds the staged check beside global push checks`, (t) => {
    const f = fixture(t);
    f.hook(f.hooks, "pre-push", f.record("pre-push"));
    f.git("config", "--global", "core.hooksPath", f.hooks);
    const config = readFileSync(f.globalConfig, "utf8");

    for (let run = 0; run < 2; run++) {
      f.ok(setup);
      f.assertStagedCheck();
      f.assertPushCheck();
      f.git("rm", "-q", "-f", "check.ts");
      f.git("commit", "-qm", "reset");
    }
    assert.equal(readFileSync(f.globalConfig, "utf8"), config);
    assert.deepEqual(readdirSync(f.hooks), ["pre-push"]);
  });
}

test("setup keeps the clone's own hooks when no hook path is set", (t) => {
  const f = fixture(t);
  f.hook(join(f.clone, ".git/hooks"), "pre-push", f.record("pre-push"));
  f.ok(MAKE);
  f.assertStagedCheck();
  f.assertPushCheck();
});

test("setup restores push checks that .githooks replaced", (t) => {
  const f = fixture(t);
  f.hook(f.hooks, "pre-push", f.record("pre-push"));
  f.git("config", "--global", "core.hooksPath", f.hooks);
  f.git("config", "core.hooksPath", ".githooks");
  f.ok(MAKE);
  f.assertStagedCheck();
  f.assertPushCheck();
});

test("a linked worktree and its main checkout both keep every check", (t) => {
  const f = fixture(t);
  f.hook(f.hooks, "pre-push", f.record("pre-push"));
  f.git("config", "--global", "core.hooksPath", f.hooks);
  const linked = join(f.base, "linked");
  f.git("worktree", "add", "-q", "-b", "linked", linked);
  symlinkSync(join(source, "node_modules"), join(linked, "node_modules"));
  f.ok(T3, { cwd: linked });
  f.assertStagedCheck(linked);
  f.assertPushCheck(linked, "linked");
  f.assertStagedCheck();
  f.assertPushCheck();
});

test("a hook path set for one worktree keeps its hooks there only", (t) => {
  const f = fixture(t);
  f.hook(f.hooks, "pre-push", f.record("pre-push"));
  const own = join(f.base, "own");
  f.hook(own, "commit-msg", f.record("commit-msg"));
  f.git("config", "--global", "core.hooksPath", f.hooks);
  f.git("config", "extensions.worktreeConfig", "true");
  const linked = join(f.base, "linked");
  f.git("worktree", "add", "-q", "-b", "linked", linked);
  symlinkSync(join(source, "node_modules"), join(linked, "node_modules"));
  f.ok(["git", "config", "--worktree", "core.hooksPath", own], { cwd: linked });
  f.ok(MAKE);
  f.ok(MAKE, { cwd: linked });
  f.assertStagedCheck(linked);
  assert.equal(f.calls("commit-msg").length, 1);
  f.assertStagedCheck();
  assert.equal(f.calls("commit-msg").length, 1);
  f.assertPushCheck();
});

test("existing hooks run once with their arguments and exit status", (t) => {
  const f = fixture(t);
  for (const name of ["pre-commit", "commit-msg"]) f.hook(f.hooks, name, f.record(name));
  f.git("config", "core.hooksPath", f.hooks);
  f.ok(MAKE);
  f.ok(MAKE);

  const rejected = f.commit(GOOD, GOOD, { REJECT: "pre-commit" });
  assert.notEqual(rejected.status, 0);
  rmSync(f.log);
  f.assertStagedCheck();
  assert.equal(f.calls("pre-commit").length, 2);
  assert.deepEqual(f.calls("commit-msg"), ["commit-msg .git/COMMIT_EDITMSG"]);
  for (const name of ["pre-commit", "commit-msg"]) {
    assert.equal(f.run(["git", "hook", "run", name], { REJECT: name }).status, 7);
  }

  f.hook(f.hooks, "post-commit", f.record("post-commit"));
  f.git("commit", "-q", "--allow-empty", "-m", "later");
  assert.equal(f.calls("post-commit").length, 1, "Git skipped a hook added after setup");
});

test("setup leaves a dispatcher that already runs the staged check", (t) => {
  const f = fixture(t);
  const dispatcher = join(f.clone, ".git/gda-hooks");
  f.hook(
    dispatcher,
    "pre-commit",
    'echo dispatcher >>"$HOOK_LOG"\nexec scripts/git-hooks/pre-commit',
  );
  f.hook(dispatcher, "pre-push", f.record("pre-push"));
  f.git("config", "core.hooksPath", dispatcher);
  f.ok(MAKE);
  assert.equal(f.git("config", "--get-all", "core.hooksPath"), dispatcher);
  f.assertStagedCheck();
  assert.equal(f.calls("dispatcher").length, 2);
  f.assertPushCheck();
});

test("the retired installer can wrap these hooks without a loop", (t) => {
  const f = fixture(t);
  f.hook(f.hooks, "pre-push", f.record("pre-push"));
  f.git("config", "--global", "core.hooksPath", f.hooks);
  f.ok(MAKE);
  const wrapped = f.git("rev-parse", "--git-path", "hooks");
  const retired = join(f.clone, ".git/gda-hooks");
  f.hook(retired, "pre-push", `exec "${wrapped}/pre-push" "$@"`);
  f.git("config", "core.hooksPath", retired);
  f.git("commit", "-q", "--allow-empty", "-m", "next");
  f.assertPushCheck();
});
