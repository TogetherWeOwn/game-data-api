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
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const source = fileURLToPath(new URL("..", import.meta.url));
const GOOD = "export const example = { value: 1 };\n";
const BAD = "export const example={value:1}\n";
const MAKE = ["make", "setup"];
const INSTALLED = ".git/gda-setup-hooks";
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
      timeout: 20_000,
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
    run(["git", "rev-parse", "--verify", "-q", branch], { cwd: remote }).output.trim();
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

  const assertPushRejected = () => {
    const before = remoteHead();
    git("commit", "-q", "--allow-empty", "--no-verify", "-m", "next");
    assert.notEqual(run(["git", "push", "-q", "origin", "main"]).status, 0, "Git skipped pre-push");
    assert.equal(remoteHead(), before);
  };

  return {
    base,
    clone,
    env,
    globalConfig,
    hooks,
    log,
    assertPushCheck,
    assertPushRejected,
    assertStagedCheck,
    calls,
    commit,
    git,
    hook,
    ok,
    record,
    remote,
    remoteHead,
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

const edit = (file, line) => {
  const lines = readFileSync(file, "utf8").split("\n");
  lines.splice(2, 0, line);
  writeFileSync(file, lines.join("\n"));
  return readFileSync(file, "utf8");
};

function edited(t) {
  const f = fixture(t);
  for (const name of ["pre-commit", "pre-push"]) f.hook(f.hooks, name, f.record(name));
  f.git("config", "--global", "core.hooksPath", f.hooks);
  f.ok(MAKE);
  return { ...f, installed: () => f.git("rev-parse", "--git-path", "hooks") };
}

test("a check added to an installed pre-push survives setup", (t) => {
  const f = edited(t);
  const file = join(f.installed(), "pre-push");
  const before = edit(file, "echo rejecting >&2; exit 7");
  f.assertPushRejected();
  for (const setup of [MAKE, T3]) {
    f.ok(setup);
    assert.equal(readFileSync(file, "utf8"), before);
    f.assertPushRejected();
  }
});

test("installed hooks edited more than once each run once", (t) => {
  const f = edited(t);
  for (const label of ["first", "second"]) {
    for (const name of ["pre-commit", "pre-push"]) {
      edit(join(f.installed(), name), `echo "${label} ${name}" >>"$HOOK_LOG"`);
    }
    for (const setup of [MAKE, T3]) f.ok(setup);
  }
  const good = f.commit(GOOD, BAD);
  assert.equal(good.status, 0, good.output);
  assert.equal(good.output.match(/Checking formatting/g).length, 1);
  f.git("push", "-q", "origin", "main");
  assert.equal(f.remoteHead(), f.git("rev-parse", "HEAD"));
  for (const name of ["pre-commit", "pre-push"]) {
    for (const call of [name, `first ${name}`, `second ${name}`]) {
      assert.equal(f.calls(call).length, 1, call);
    }
  }
  assert.notEqual(f.commit(BAD, GOOD).status, 0);
});

for (const renamed of [
  "pre-push.orig",
  "pre-push-orig",
  "pre-push_real",
  "saved",
  "orig/pre-push",
]) {
  test(`a wrapper that calls the installed hook as ${renamed} keeps the global check`, (t) => {
    const f = edited(t);
    const wrap = () => {
      const dir = f.installed();
      renameSync(join(dir, "pre-push"), join(dir, "moving"));
      mkdirSync(dirname(join(dir, renamed)), { recursive: true });
      renameSync(join(dir, "moving"), join(dir, renamed));
      f.hook(dir, "pre-push", `echo wrapper >>"$HOOK_LOG"\n"\${0%/*}/${renamed}" "$@"`);
    };
    const assertGlobalCheck = (wrappers) => {
      const before = f.remoteHead();
      f.git("commit", "-q", "--allow-empty", "-m", "next");
      const head = f.git("rev-parse", "HEAD");
      const push = ["git", "push", "-q", "origin", "main"];
      assert.notEqual(f.run(push, { REJECT: "pre-push" }).status, 0, "Git skipped pre-push");
      assert.equal(f.remoteHead(), before);
      assert.equal(f.run(["git", "hook", "run", "pre-push"], { REJECT: "pre-push" }).status, 7);
      rmSync(f.log);
      f.ok(push);
      assert.equal(f.remoteHead(), head);
      assert.deepEqual(readFileSync(f.log, "utf8").trim().split("\n"), [
        ...Array(wrappers).fill("wrapper"),
        `pre-push origin ${f.remote}`,
        `refs/heads/main ${head} refs/heads/main ${before}`,
      ]);
    };
    for (const wrappers of [1, 2]) {
      wrap();
      assertGlobalCheck(wrappers);
      for (const setup of [MAKE, T3]) {
        f.ok(setup);
        assertGlobalCheck(wrappers);
      }
    }
    f.assertStagedCheck();
  });
}

test("setup restores the global check when an installed hook was renamed", (t) => {
  const f = edited(t);
  const file = join(f.installed(), "pre-push");
  renameSync(file, `${file}-off`);
  for (const setup of [MAKE, T3]) f.ok(setup);
  f.git("commit", "-q", "--allow-empty", "-m", "next");
  f.assertPushCheck();
});

const CUSTOM = `{ echo "custom $*"; } >>"$HOOK_LOG"; [ "$REJECT" != custom ] || exit 7`;

function customize(f, kind) {
  const file = join(f.installed(), "pre-push");
  if (kind === "an edited hook") {
    edit(file, CUSTOM);
  } else if (kind === "a replaced hook") {
    writeFileSync(file, `#!/bin/sh\n${CUSTOM}\ncat >>"$HOOK_LOG"\n`);
  } else {
    const kept = join(dirname(file), kind.split(" ").at(-1));
    renameSync(file, `${file}.moving`);
    mkdirSync(dirname(kept), { recursive: true });
    renameSync(`${file}.moving`, kept);
    f.hook(
      dirname(file),
      "pre-push",
      `${CUSTOM}\n"${kept.replace(dirname(file), "${0%/*}")}" "$@"`,
    );
  }
}

for (const kind of [
  "an edited hook",
  "a replaced hook",
  "a wrapper around pre-push-orig",
  "a wrapper around orig/pre-push",
]) {
  for (const between of [false, true]) {
    test(`${kind} survives a move ${between ? "after" : "without"} another setup`, (t) => {
      const f = edited(t);
      customize(f, kind);
      const name = basename(f.installed());
      const content = readFileSync(join(f.installed(), "pre-push"), "utf8");
      if (between) f.ok(MAKE);

      let cwd = f.clone;
      for (const [to, setup] of [
        ["moved", MAKE],
        ["moved again", T3],
      ]) {
        const from = cwd;
        cwd = join(f.base, to);
        renameSync(from, cwd);
        f.ok(setup, { cwd });
        f.ok(setup, { cwd });
        assert.equal(readFileSync(join(cwd, ".git", name, "pre-push"), "utf8"), content);

        const before = f.remoteHead();
        f.ok(["git", "commit", "-q", "--allow-empty", "-m", "next"], { cwd });
        const head = f.ok(["git", "rev-parse", "HEAD"], { cwd });
        const push = ["git", "push", "-q", "origin", "main"];
        for (const REJECT of kind === "a replaced hook" ? ["custom"] : ["custom", "pre-push"]) {
          assert.notEqual(f.run(push, { cwd, REJECT }).status, 0, `Git skipped ${REJECT}`);
          assert.equal(f.remoteHead(), before);
          assert.equal(f.run(["git", "hook", "run", "pre-push"], { cwd, REJECT }).status, 7);
        }
        rmSync(f.log);
        f.ok(push, { cwd });
        assert.equal(f.remoteHead(), head);
        assert.deepEqual(readFileSync(f.log, "utf8").trim().split("\n"), [
          `custom origin ${f.remote}`,
          ...(kind === "a replaced hook" ? [] : [`pre-push origin ${f.remote}`]),
          `refs/heads/main ${head} refs/heads/main ${before}`,
        ]);
      }
      f.assertStagedCheck(cwd);
    });
  }
}

test("hooks edited more than once keep their order after a move", (t) => {
  const f = edited(t);
  for (const label of ["first", "second"]) {
    edit(join(f.installed(), "pre-push"), `echo ${label} >>"$HOOK_LOG"`);
    f.ok(MAKE);
  }
  const cwd = join(f.base, "moved");
  renameSync(f.clone, cwd);
  for (const setup of [MAKE, T3]) f.ok(setup, { cwd });
  f.ok(["git", "commit", "-q", "--allow-empty", "-m", "next"], { cwd });
  rmSync(f.log);
  f.ok(["git", "push", "-q", "origin", "main"], { cwd });
  assert.deepEqual(readFileSync(f.log, "utf8").split("\n").slice(0, 3), [
    "second",
    "first",
    `pre-push origin ${f.remote}`,
  ]);
});

test("a copied clone runs its own edited hook", (t) => {
  const f = edited(t);
  edit(join(f.installed(), "pre-push"), CUSTOM);
  f.ok(MAKE);
  const cwd = join(f.base, "copy");
  cpSync(f.clone, cwd, { recursive: true, verbatimSymlinks: true });
  f.ok(MAKE, { cwd });
  rmSync(f.clone, { recursive: true });
  const before = f.remoteHead();
  f.ok(["git", "commit", "-q", "--allow-empty", "-m", "next"], { cwd });
  const push = ["git", "push", "-q", "origin", "main"];
  for (const REJECT of ["custom", "pre-push"]) {
    assert.notEqual(f.run(push, { cwd, REJECT }).status, 0, `Git skipped ${REJECT}`);
    assert.equal(f.remoteHead(), before);
  }
  f.ok(push, { cwd });
  assert.notEqual(f.remoteHead(), before);
});

for (const order of ["main checkout", "worktree"]) {
  test(`a moved clone keeps a worktree's own push checks when setup runs in the ${order} first`, (t) => {
    const f = fixture(t);
    const own = join(f.base, "own");
    const linked = join(f.base, "linked");
    f.hook(own, "pre-push", f.record("pre-push"));
    f.git("config", "extensions.worktreeConfig", "true");
    f.git("worktree", "add", "-q", "-b", "linked", linked);
    symlinkSync(join(source, "node_modules"), join(linked, "node_modules"));
    f.ok(["git", "config", "--worktree", "core.hooksPath", own], { cwd: linked });
    f.ok(MAKE);
    f.ok(T3, { cwd: linked });
    f.assertStagedCheck(linked);
    f.assertPushCheck(linked, "linked");
    const installed = f.ok(["git", "rev-parse", "--git-path", "hooks"], { cwd: linked });
    edit(join(installed, "pre-push"), '[ "$REJECT" != edited ] || exit 7');

    let main = f.clone;
    for (const name of ["moved", "moved again"]) {
      const to = join(f.base, name);
      renameSync(main, to);
      main = to;
      f.ok(["git", "worktree", "repair"], { cwd: main });
      const setups = [
        [MAKE, main],
        [T3, linked],
      ];
      for (const [setup, cwd] of order === "worktree" ? setups.reverse() : setups) {
        f.ok(setup, { cwd });
      }
      f.ok(["git", "rm", "-qf", "check.ts"], { cwd: linked });
      f.ok(["git", "commit", "-qm", "reset"], { cwd: linked });
      f.assertStagedCheck(linked);
      const push = ["git", "push", "-q", "origin", "linked"];
      const before = f.remoteHead("linked");
      assert.notEqual(f.run(push, { cwd: linked, REJECT: "edited" }).status, 0);
      assert.equal(f.remoteHead("linked"), before);
      f.assertPushCheck(linked, "linked");
    }
  });
}

// Some small Linux images have no ps.
function withoutPs(base) {
  const bin = join(base, "bin");
  for (const dir of process.env.PATH.split(":").filter(existsSync)) {
    for (const name of readdirSync(dir)) {
      if (name !== "ps" && !existsSync(join(bin, name))) {
        rmSync(join(bin, name), { force: true });
        symlinkSync(join(dir, name), join(bin, name));
      }
    }
  }
  return { PATH: bin };
}

for (const [call, ps] of [
  ["exec ", true],
  ["", true],
  ["exec ", false],
  ["", false],
]) {
  test(`a global hook that calls the clone's hook ${call ? "with" : "without"} exec ${ps ? "" : "and without ps "}does not loop`, (t) => {
    const f = fixture(t);
    if (!ps) Object.assign(f.env, withoutPs(f.base));
    for (const name of ["pre-commit", "pre-push"]) {
      f.hook(
        f.hooks,
        name,
        `echo ${name} >>"$HOOK_LOG"
hook=$(git rev-parse --git-path hooks)/${name}
[ "$hook" = "$0" ] || ${call}"$hook" "$@"`,
      );
    }
    f.git("config", "--global", "core.hooksPath", f.hooks);
    f.ok(MAKE);
    f.assertStagedCheck();
    assert.equal(f.calls("pre-commit").length, 2);
    f.git("push", "-q", "origin", "main");
    assert.equal(f.calls("pre-push").length, 1);
  });
}

for (const ps of [true, false]) {
  test(`a push made by a hook gets its own check ${ps ? "with" : "without"} ps`, (t) => {
    const f = fixture(t);
    if (!ps) Object.assign(f.env, withoutPs(f.base));
    f.hook(
      f.hooks,
      "pre-push",
      `[ "$1" != mirror ] || { echo rejecting >&2; exit 7; }
git push -q mirror main || echo "mirror rejected" >>"$HOOK_LOG"`,
    );
    f.git("config", "--global", "core.hooksPath", f.hooks);
    const mirror = join(f.base, "mirror.git");
    f.git("init", "-q", "--bare", mirror);
    f.git("remote", "add", "mirror", mirror);
    f.ok(MAKE);
    f.git("commit", "-q", "--allow-empty", "-m", "next");
    f.git("push", "-q", "origin", "main");
    assert.equal(f.calls("mirror rejected").length, 1);
    assert.equal(f.run(["git", "rev-parse", "-q", "--verify", "main"], { cwd: mirror }).output, "");
  });
}

test("a new version of the dispatcher replaces the installed one", (t) => {
  const f = edited(t);
  const installed = f.installed();
  const source = join(f.clone, "scripts/git-hooks/dispatch");
  writeFileSync(source, `${readFileSync(source, "utf8")}# next version\n`);
  for (const setup of [MAKE, T3]) f.ok(setup);
  assert.equal(f.installed(), installed);
  assert.match(readFileSync(join(installed, "pre-push"), "utf8"), /# next version\n$/);
});

test("a hook path that names the install directory before setup creates it does not loop", (t) => {
  const f = fixture(t);
  f.git("config", "--global", "core.hooksPath", INSTALLED);
  for (const setup of [MAKE, T3]) f.ok(setup);
  f.assertStagedCheck();
  f.ok(["git", "push", "-q", "origin", "main"]);
});

test("a hook that replaced an installed one survives setup", (t) => {
  const f = fixture(t);
  f.hook(f.hooks, "commit-msg", f.record("commit-msg"));
  f.git("config", "--global", "core.hooksPath", f.hooks);
  f.ok(MAKE);
  f.hook(f.git("rev-parse", "--git-path", "hooks"), "pre-push", f.record("pre-push"));
  for (const setup of [MAKE, T3]) f.ok(setup);
  f.assertStagedCheck();
  assert.equal(f.calls("commit-msg").length, 1);
  f.assertPushCheck();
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

test("a moved clone keeps its push checks after setup runs again", (t) => {
  const f = fixture(t);
  f.hook(f.hooks, "pre-push", f.record("pre-push"));
  f.git("config", "--global", "core.hooksPath", f.hooks);
  f.ok(MAKE);
  const moved = join(f.base, "moved");
  renameSync(f.clone, moved);
  f.ok(MAKE, { cwd: moved });
  f.assertStagedCheck(moved);
  f.assertPushCheck(moved);
});

function retiredDispatcher(f, previous) {
  const dir = join(f.clone, ".git/gda-hooks");
  mkdirSync(dir);
  for (const name of ["pre-commit", "pre-push"]) {
    cpSync(join(source, "test/fixtures/retired-git-hooks-dispatch.sh"), join(dir, name));
    chmodSync(join(dir, name), 0o755);
  }
  writeFileSync(join(dir, "prepush.sh"), "cat >/dev/null\n");
  writeFileSync(join(dir, "previous-hooks"), `${previous}\n`);
  f.git("config", "core.hooksPath", dir);
  return dir;
}

test("setup leaves the retired dispatcher, which already runs the staged check", (t) => {
  const f = fixture(t);
  f.hook(f.hooks, "pre-push", f.record("pre-push"));
  const dispatcher = retiredDispatcher(f, f.hooks);
  for (const setup of [MAKE, T3]) f.ok(setup);
  assert.equal(f.git("config", "--get-all", "core.hooksPath"), dispatcher);
  f.assertStagedCheck();
  f.assertPushCheck();
});

test("the retired dispatcher can wrap these hooks without a loop", (t) => {
  const f = fixture(t);
  f.hook(f.hooks, "pre-push", f.record("pre-push"));
  f.git("config", "--global", "core.hooksPath", f.hooks);
  f.ok(MAKE);
  retiredDispatcher(f, f.git("rev-parse", "--git-path", "hooks"));
  f.ok(MAKE);
  f.assertStagedCheck();
  f.assertPushCheck();
});
