import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import test from "node:test";
import {
  source,
  GOOD,
  BAD,
  MAKE,
  INSTALLED,
  T3,
  fixture,
  edit,
  edited,
  retiredDispatcher,
} from "./git-hooks-fixture.mjs";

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

for (const [scope, name] of [
  ["--global", "gda-hooks"],
  ["--global", "gda-setup-hooks"],
  ["--local", "gda-hooks"],
  ["--local", "gda-setup-hooks"],
]) {
  test(`push checks in an unrelated ${scope} ${name} directory still run`, (t) => {
    const f = fixture(t);
    const own = join(f.base, name);
    f.hook(own, "pre-push", f.record("pre-push"));
    f.git("config", scope, "core.hooksPath", own);
    f.ok(MAKE);
    f.ok(MAKE);
    f.assertStagedCheck();
    f.assertPushCheck();
  });
}

for (const [label, scope, dir, hooksPath] of [
  [".githooks", "--global", ".githooks", () => ".githooks"],
  [".githooks", "--local", ".githooks", () => ".githooks"],
  ["an absolute .githooks", "--global", ".githooks", (clone) => join(clone, ".githooks")],
  ["the install directory", "--global", INSTALLED, () => INSTALLED],
  ["the install directory", "--local", INSTALLED, () => INSTALLED],
  ["an absolute install directory", "--global", INSTALLED, (clone) => join(clone, INSTALLED)],
  ["an equivalent install directory", "--global", INSTALLED, () => `.git/../${INSTALLED}/`],
]) {
  test(`existing hooks in ${label} (${scope}) stay unchanged and still run`, (t) => {
    const f = fixture(t);
    const own = join(f.clone, dir);
    for (const name of ["pre-push", "commit-msg"]) f.hook(own, name, f.record(name));
    f.git("config", scope, "core.hooksPath", hooksPath(f.clone));
    const read = () =>
      readdirSync(own).map((name) => [name, readFileSync(join(own, name), "utf8")]);
    const before = read();
    for (const setup of [MAKE, T3]) f.ok(setup);
    assert.deepEqual(read(), before);
    const good = f.commit(GOOD, BAD);
    assert.equal(good.output.match(/Checking formatting/g)?.length, 1, good.output);
    assert.equal(f.calls("commit-msg").length, 1);
    assert.equal(f.run(["git", "hook", "run", "commit-msg"], { REJECT: "commit-msg" }).status, 7);
    f.assertPushCheck();
    assert.notEqual(f.commit(BAD, GOOD).status, 0, "Git committed a badly formatted staged file");
  });
}

for (const dir of [".githooks", INSTALLED, "gda-hooks"]) {
  test(`a pre-push in ${dir} with the dispatcher's header line still rejects`, (t) => {
    const f = fixture(t);
    const own = join(f.clone, dir);
    f.hook(
      own,
      "pre-push",
      "# Installed by scripts/install-git-hooks.sh.\necho rejecting >&2\nexit 7",
    );
    f.git("config", "--global", "core.hooksPath", dir);
    const before = readFileSync(join(own, "pre-push"), "utf8");
    f.assertPushRejected();
    for (const setup of [MAKE, T3]) {
      f.ok(setup);
      assert.equal(readFileSync(join(own, "pre-push"), "utf8"), before);
      f.assertPushRejected();
    }
    assert.equal(f.run(["git", "hook", "run", "pre-push"]).status, 7);
    f.assertStagedCheck();
  });
}

test("a hook path that names the install directory before setup creates it does not loop", (t) => {
  const f = fixture(t);
  f.git("config", "--global", "core.hooksPath", INSTALLED);
  for (const setup of [MAKE, T3]) f.ok(setup);
  f.assertStagedCheck();
  f.ok(["git", "push", "-q", "origin", "main"]);
});

for (const [mention, line] of [
  ["a comment", "# scripts/git-hooks/pre-commit"],
  ["a message", "echo 'see scripts/git-hooks/pre-commit'"],
]) {
  test(`${mention} that names the staged check does not stop setup`, (t) => {
    const f = fixture(t);
    f.hook(f.hooks, "pre-commit", line);
    f.git("config", "--global", "core.hooksPath", f.hooks);
    f.ok(MAKE);
    f.assertStagedCheck();
  });
}

test("a hook that runs the staged check itself does not make it run twice", (t) => {
  const f = fixture(t);
  f.hook(
    f.hooks,
    "pre-commit",
    'scripts/git-hooks/pre-commit "$@" || exit\n[ -z "$EDIT" ] || { cp "$EDIT" check.ts; git add check.ts; }',
  );
  f.git("config", "core.hooksPath", f.hooks);
  f.ok(MAKE);
  f.assertStagedCheck();
  const checks = (args) => {
    const result = f.run(["git", "commit", "-qm", "again", ...args]);
    assert.equal(result.status, 0, result.output);
    return result.output.match(/Checking formatting/g).length;
  };
  writeFileSync(join(f.clone, "check.ts"), GOOD.replace("1", "2"));
  assert.equal(checks(["-a"]), 1);
  writeFileSync(join(f.clone, "check.ts"), GOOD.replace("1", "3"));
  assert.equal(checks(["check.ts"]), 1);

  const late = join(f.base, "late");
  writeFileSync(late, BAD);
  assert.notEqual(
    f.commit(GOOD, GOOD, { EDIT: late }).status,
    0,
    "Git committed a change made after the check",
  );
});

test("a file staged while the check runs is checked before the commit", (t) => {
  const f = fixture(t);
  // The check links node_modules after it has read the index.
  f.hook(
    f.hooks,
    "pre-commit",
    `scripts/git-hooks/pre-commit & check=$!
until ls -d "$TMPDIR"/*/tree/node_modules >/dev/null 2>&1; do sleep 0.01; done
if [ -n "$LATE" ]; then cp "$LATE" check.ts; git add check.ts; fi
wait $check`,
  );
  f.git("config", "core.hooksPath", f.hooks);
  f.ok(MAKE);
  const late = join(f.base, "late");
  writeFileSync(late, BAD);
  const result = f.commit(GOOD, GOOD, { LATE: late });
  assert.notEqual(result.status, 0, "Git committed a file staged during the check");
  assert.equal(f.commit(GOOD, GOOD).status, 0);
});

test("setup leaves the retired dispatcher, which already runs the staged check", (t) => {
  const f = fixture(t);
  f.hook(f.hooks, "pre-push", f.record("pre-push"));
  const dispatcher = retiredDispatcher(f, f.hooks);
  for (const setup of [MAKE, T3]) f.ok(setup);
  assert.equal(f.git("config", "--get-all", "core.hooksPath"), dispatcher);
  f.assertStagedCheck();
  f.assertPushCheck();
});

test(
  "setup keeps an edited hook in a directory that it cannot list",
  { skip: process.getuid() === 0 && "root can list every directory" },
  (t) => {
    const f = edited(t);
    const dir = f.installed();
    const file = join(dir, "pre-push");
    const before = edit(file, "echo rejecting >&2; exit 7");
    chmodSync(dir, 0o300);
    for (const setup of [MAKE, T3]) {
      f.ok(setup);
      assert.equal(readFileSync(file, "utf8"), before);
      f.assertPushRejected();
    }
    chmodSync(dir, 0o700);
    f.assertStagedCheck();
  },
);

test("hooks added after setup still run", (t) => {
  const f = edited(t);
  const reject = (name) => f.hook(f.hooks, name, `echo "${name} $*" >>"$HOOK_LOG"\nexit 7`);
  reject("sendemail-validate");
  assert.equal(f.run(["git", "hook", "run", "sendemail-validate", "--", "x.patch"]).status, 7);
  assert.deepEqual(f.calls("sendemail-validate"), ["sendemail-validate x.patch"]);
  reject("reference-transaction");
  assert.notEqual(f.run(["git", "branch", "late"]).status, 0);
  assert.notEqual(f.run(["git", "rev-parse", "-q", "--verify", "late"]).status, 0);
  // Newer Git versions ask in the preparing phase first. The aborted phase that follows cannot refuse.
  const refusals = f.calls("reference-transaction").filter((call) => / prepar(ing|ed)$/.test(call));
  assert.equal(refusals.length, 1);

  // Git has more hook names than setup installs up front. Another setup run finds them.
  reject("post-index-change");
  f.ok(MAKE);
  assert.equal(f.run(["git", "hook", "run", "post-index-change"]).status, 7);
});

for (const scope of ["--local", "--worktree"]) {
  test(`setup restores the staged check after ${scope} --add core.hooksPath`, (t) => {
    const f = fixture(t);
    let cwd = f.clone;
    let branch = "main";
    if (scope === "--worktree") {
      f.git("config", "extensions.worktreeConfig", "true");
      cwd = join(f.base, "linked");
      branch = "linked";
      f.git("worktree", "add", "-q", "-b", branch, cwd);
      symlinkSync(join(source, "node_modules"), join(cwd, "node_modules"));
      const initial = join(f.base, "initial-wt-hooks");
      f.hook(initial, "commit-msg", f.record("commit-msg"));
      f.ok(["git", "config", "--worktree", "core.hooksPath", initial], { cwd });
    } else {
      f.hook(f.hooks, "commit-msg", f.record("commit-msg"));
      f.git("config", "--global", "core.hooksPath", f.hooks);
    }

    f.ok(MAKE, { cwd });
    const added = join(f.base, "added-hooks");
    f.hook(added, "pre-push", f.record("pre-push"));
    f.ok(["git", "config", scope, "--add", "core.hooksPath", added], { cwd });

    const outputs = [MAKE, T3].map((setup) => f.ok(setup, { cwd }));

    f.assertStagedCheck(cwd);
    f.assertPushCheck(cwd, branch);
    for (const output of outputs) assert.doesNotMatch(output, /not installed/);
    const active = f.ok(["git", "rev-parse", "--git-path", "hooks"], { cwd });
    const entries = f
      .ok(["git", "config", scope, "--get-all", "core.hooksPath"], { cwd })
      .split("\n");
    assert.equal(entries.at(-1), active);
    assert.equal(new Set(entries).size, entries.length, entries.join("\n"));
    f.ok(MAKE, { cwd });
    assert.deepEqual(
      f.ok(["git", "config", scope, "--get-all", "core.hooksPath"], { cwd }).split("\n"),
      entries,
    );
  });
}

test("reverting an edited installed hook and rerunning setup leaves no duplicate config path", (t) => {
  const f = edited(t);
  const file = join(f.installed(), "pre-push");
  const original = readFileSync(file, "utf8");
  edit(file, 'echo edited >>"$HOOK_LOG"');
  f.ok(MAKE);
  writeFileSync(file, original);
  for (const setup of [MAKE, T3]) f.ok(setup);

  const entries = f.git("config", "--local", "--get-all", "core.hooksPath").split("\n");
  assert.equal(new Set(entries).size, entries.length, entries.join("\n"));
  f.assertStagedCheck();
  f.assertPushCheck();
});

test("setup preserves a non-default global hook hidden behind local .githooks", (t) => {
  const f = fixture(t);
  f.hook(f.hooks, "post-index-change", `${f.record("post-index-change")}\nexit 7`);
  f.git("config", "--global", "core.hooksPath", f.hooks);
  f.git("config", "--local", "core.hooksPath", ".githooks");
  for (const setup of [MAKE, T3]) f.ok(setup);

  assert.equal(f.run(["git", "hook", "run", "post-index-change"]).status, 7);
  assert.equal(f.calls("post-index-change").length, 1);
  f.assertStagedCheck();
});

test("main checkout recognizes a dispatcher installed by a worktree with its own hook path", (t) => {
  const f = fixture(t);
  f.hook(f.hooks, "pre-push", f.record("pre-push"));
  f.git("config", "--global", "core.hooksPath", f.hooks);
  f.git("config", "extensions.worktreeConfig", "true");
  const linked = join(f.base, "linked");
  f.git("worktree", "add", "-q", "-b", "linked", linked);
  symlinkSync(join(source, "node_modules"), join(linked, "node_modules"));
  const own = join(f.base, "own");
  f.hook(own, "pre-push", f.record("pre-push"));
  f.ok(["git", "config", "--worktree", "core.hooksPath", own], { cwd: linked });

  const wtDispatch = join(linked, "scripts/git-hooks/dispatch");
  writeFileSync(wtDispatch, `${readFileSync(wtDispatch, "utf8")}# worktree version\n`);
  f.ok(MAKE, { cwd: linked });
  const wtInstalled = f.ok(["git", "rev-parse", "--git-path", "hooks"], { cwd: linked });

  f.ok(MAKE);
  assert.equal(f.git("rev-parse", "--git-path", "hooks"), wtInstalled);
  assert.deepEqual(
    readdirSync(join(f.clone, ".git")).filter((name) => name.startsWith("gda-setup-hooks")),
    ["gda-setup-hooks"],
  );
  f.assertStagedCheck();
  f.assertPushCheck();
  f.assertStagedCheck(linked);
  f.assertPushCheck(linked, "linked");
});

test("gda.setupHooksBlob stays single-valued for older installers while preserving history", (t) => {
  const f = fixture(t);
  f.hook(f.hooks, "pre-push", f.record("pre-push"));
  f.git("config", "--global", "core.hooksPath", f.hooks);
  const dispatch = join(f.clone, "scripts/git-hooks/dispatch");
  const v1 = f.git("hash-object", "--no-filters", "scripts/git-hooks/dispatch");
  f.ok(T3);

  writeFileSync(dispatch, `${readFileSync(dispatch, "utf8")}# version 2\n`);
  const v2 = f.git("hash-object", "--no-filters", "scripts/git-hooks/dispatch");
  f.ok(T3);

  assert.deepEqual(f.git("config", "--local", "--get-all", "gda.setupHooksBlob").split("\n"), [v2]);
  const known = f.git("config", "--local", "--get-all", "gda.setupHooksKnownBlob").split("\n");
  assert.ok(known.includes(v1), `missing ${v1} in ${known}`);
  assert.ok(known.includes(v2), `missing ${v2} in ${known}`);

  assert.equal(f.run(["git", "config", "--local", "gda.setupHooksBlob", v1]).status, 0);
  f.ok(T3);
  assert.deepEqual(f.git("config", "--local", "--get-all", "gda.setupHooksBlob").split("\n"), [v2]);
  assert.deepEqual(
    readdirSync(join(f.clone, ".git")).filter((name) => name.startsWith("gda-setup-hooks")),
    ["gda-setup-hooks"],
  );
  f.assertStagedCheck();
  f.assertPushCheck();
});

test("setup recovers multivalued gda.setupHooksBlob without losing user edits", (t) => {
  const f = edited(t);
  const file = join(f.installed(), "pre-push");
  const editedContent = edit(file, "echo rejecting >&2; exit 7");
  const current = f.git("hash-object", "--no-filters", "scripts/git-hooks/dispatch");
  const prior = "1111111111111111111111111111111111111111";
  f.git("config", "--local", "--add", "gda.setupHooksBlob", prior);
  assert.equal(f.git("config", "--local", "--get-all", "gda.setupHooksBlob").split("\n").length, 2);

  for (const setup of [T3, MAKE]) f.ok(setup);

  assert.equal(readFileSync(file, "utf8"), editedContent);
  assert.deepEqual(f.git("config", "--local", "--get-all", "gda.setupHooksBlob").split("\n"), [
    current,
  ]);
  const known = f.git("config", "--local", "--get-all", "gda.setupHooksKnownBlob").split("\n");
  assert.ok(known.includes(prior), `missing ${prior} in ${known}`);
  assert.ok(known.includes(current), `missing ${current} in ${known}`);
  assert.equal(f.run(["git", "config", "--local", "gda.setupHooksBlob", prior]).status, 0);
  f.assertPushRejected();
  f.assertStagedCheck();
});

test("setup keeps hooks and staged check when worktree config sets core.hooksPath only via include.path", (t) => {
  const f = fixture(t);
  f.hook(f.hooks, "pre-push", f.record("pre-push"));
  f.git("config", "--global", "core.hooksPath", f.hooks);
  f.git("config", "extensions.worktreeConfig", "true");
  const linked = join(f.base, "linked");
  f.git("worktree", "add", "-q", "-b", "linked", linked);
  symlinkSync(join(source, "node_modules"), join(linked, "node_modules"));

  const wtHooks = join(f.base, "wt-included-hooks");
  f.hook(wtHooks, "pre-push", f.record("pre-push"));
  f.hook(wtHooks, "post-index-change", `${f.record("post-index-change")}\nexit 7`);
  const wtInclude = join(f.base, "wt-include.gitconfig");
  writeFileSync(wtInclude, `[core]\n\thooksPath = ${wtHooks}\n`);
  f.ok(["git", "config", "--worktree", "include.path", wtInclude], { cwd: linked });

  const outputs = [MAKE, T3, MAKE].map((setup) => f.ok(setup, { cwd: linked }));
  for (const output of outputs) assert.doesNotMatch(output, /not installed/);

  f.assertStagedCheck(linked);
  f.assertPushCheck(linked, "linked");
  assert.equal(f.run(["git", "hook", "run", "post-index-change"], { cwd: linked }).status, 7);
  assert.equal(f.calls("post-index-change").length, 1);

  const entries = f
    .ok(["git", "config", "--includes", "--worktree", "--get-all", "core.hooksPath"], {
      cwd: linked,
    })
    .split("\n");
  const active = f.ok(["git", "rev-parse", "--git-path", "hooks"], { cwd: linked });
  assert.equal(entries.at(-1), active);
  assert.equal(new Set(entries).size, entries.length, entries.join("\n"));

  f.ok(MAKE);
  f.assertStagedCheck();
  f.assertPushCheck();
});

for (const scenario of [
  "fresh clone",
  "local --add core.hooksPath",
  "worktree --add core.hooksPath",
  "reverted user edit",
]) {
  for (const interrupt of ["config.lock", "SIGKILL"]) {
    test(`overlapping setup with ${interrupt} preserves active dispatcher (${scenario})`, (t) => {
      const realGit = fixture(t).ok(["sh", "-c", "command -v git"]);
      const probe = fixture(t);
      const setupScenario = (f) => {
        let cwd = f.clone;
        let branch = "main";
        let scope = "--local";
        if (scenario === "worktree --add core.hooksPath") {
          f.git("config", "extensions.worktreeConfig", "true");
          cwd = join(f.base, "linked");
          branch = "linked";
          scope = "--worktree";
          f.git("worktree", "add", "-q", "-b", branch, cwd);
          symlinkSync(join(source, "node_modules"), join(cwd, "node_modules"));
          const initial = join(f.base, "initial-wt-hooks");
          f.hook(initial, "commit-msg", f.record("commit-msg"));
          f.ok(["git", "config", "--worktree", "core.hooksPath", initial], { cwd });
          f.ok(MAKE, { cwd });
          const added = join(f.base, "added-hooks");
          f.hook(added, "pre-push", f.record("pre-push"));
          f.ok(["git", "config", "--worktree", "--add", "core.hooksPath", added], { cwd });
        } else {
          f.hook(f.hooks, "pre-push", f.record("pre-push"));
          f.git("config", "--global", "core.hooksPath", f.hooks);
          if (scenario === "local --add core.hooksPath") {
            f.ok(MAKE);
            const added = join(f.base, "added-hooks");
            f.hook(added, "pre-push", f.record("pre-push"));
            f.git("config", "--local", "--add", "core.hooksPath", added);
          } else if (scenario === "reverted user edit") {
            f.ok(MAKE);
            const installed = f.git("rev-parse", "--git-path", "hooks");
            const file = join(installed, "pre-push");
            const original = readFileSync(file, "utf8");
            edit(file, 'echo edited >>"$HOOK_LOG"');
            f.ok(MAKE);
            writeFileSync(file, original);
          }
        }
        const gitDir = f.ok(["git", "rev-parse", "--path-format=absolute", "--git-dir"], { cwd });
        const lockFile =
          scope === "--worktree"
            ? join(gitDir, "config.worktree.lock")
            : join(f.clone, ".git/config.lock");
        return { cwd, branch, lockFile };
      };

      const probeCtx = setupScenario(probe);
      probe.hook(
        join(probe.base, "bin"),
        "git",
        `case "$1 $*" in
*"config "*"core.hooksPath"*)
  case "$*" in
    *"--get"*) echo read >>"$HOOK_LOG.reads" ;;
  esac ;;
esac
exec "${realGit}" "$@"`,
      );
      probe.ok(["bash", "scripts/install-git-hooks.sh"], { cwd: probeCtx.cwd });
      const totalReads = readFileSync(`${probe.log}.reads`, "utf8").trim().split("\n").length;
      assert.ok(totalReads > 0);

      for (let afterRead = 1; afterRead <= totalReads; afterRead++) {
        for (let stopWrite = 1; stopWrite <= 2; stopWrite++) {
          const f = fixture(t);
          const { cwd, branch, lockFile } = setupScenario(f);
          const readCounter = `${f.log}.reads`;
          const writeCounter = `${f.log}.writes`;
          const ranB = `${f.log}.ranB`;
          f.hook(
            join(f.base, "bin"),
            "git",
            `if [ -z "$OVERLAP_ACTIVE" ]; then exec "${realGit}" "$@"; fi
is_hooks_config=0
is_get=0
case "$1" in
  config)
    case " $* " in
      *" core.hooksPath "*) is_hooks_config=1 ;;
    esac
    case " $* " in
      *" --get "* | *" --get-all "*) is_get=1 ;;
    esac ;;
esac
if [ "$is_hooks_config" = 1 ] && [ "$is_get" = 1 ]; then
  "${realGit}" "$@"
  code=$?
  echo read >>"${readCounter}"
  if [ "$(wc -l <"${readCounter}")" -eq "$AFTER_READ" ] && [ ! -f "${ranB}" ]; then
    touch "${ranB}"
    OVERLAP_ACTIVE= bash scripts/install-git-hooks.sh >/dev/null 2>&1 || exit 99
  fi
  exit $code
fi
if [ "$is_hooks_config" = 1 ] && [ "$is_get" = 0 ] && [ -f "${ranB}" ]; then
  echo write >>"${writeCounter}"
  n=$(wc -l <"${writeCounter}")
  if [ "$INTERRUPT_MODE" = config.lock ] && [ "$n" -eq "$STOP_WRITE" ]; then
    touch "${lockFile}"
    "${realGit}" "$@"
    code=$?
    rm -f "${lockFile}"
    exit $code
  fi
  "${realGit}" "$@"
  code=$?
  if [ "$INTERRUPT_MODE" = SIGKILL ] && [ "$n" -eq "$STOP_WRITE" ]; then
    kill -KILL $PPID
  fi
  exit $code
fi
exec "${realGit}" "$@"`,
          );

          const res = f.run(["bash", "scripts/install-git-hooks.sh"], {
            cwd,
            OVERLAP_ACTIVE: "1",
            AFTER_READ: `${afterRead}`,
            STOP_WRITE: `${stopWrite}`,
            INTERRUPT_MODE: interrupt,
          });
          assert.notEqual(res.status, 99, `overlapping setup B failed\n${res.output}`);
          f.assertStagedCheck(cwd);
          f.assertPushCheck(cwd, branch);
          if (!existsSync(writeCounter)) break;
        }
      }
    });
  }
}
