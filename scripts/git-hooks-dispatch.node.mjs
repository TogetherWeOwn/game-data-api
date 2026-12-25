import assert from "node:assert/strict";
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import {
  GOOD,
  BAD,
  MAKE,
  T3,
  fixture,
  edit,
  edited,
  limitPs,
  retiredDispatcher,
} from "./git-hooks-fixture.mjs";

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

for (const ps of ["a working", "no", "a failing"]) {
  for (const call of ["exec ", ""]) {
    const how = `${call ? "with" : "without"} exec and with ${ps} ps`;

    test(`a global hook that calls the clone's hook ${how} does not loop`, (t) => {
      const f = fixture(t);
      limitPs(f, ps);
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

    test(`a push that a hook starts ${how} gets its own check`, (t) => {
      const f = fixture(t);
      limitPs(f, ps);
      f.hook(
        f.hooks,
        "pre-push",
        `{ echo "pre-push $*"; cat; } >>"$HOOK_LOG"
[ "$1" != "$REJECT" ] || exit 7
[ "$1" = mirror ] || ${call}git push -q mirror main`,
      );
      f.git("config", "--global", "core.hooksPath", f.hooks);
      const mirror = join(f.base, "mirror.git");
      f.git("init", "-q", "--bare", mirror);
      f.git("remote", "add", "mirror", mirror);
      f.git("push", "-q", "--no-verify", "mirror", "main");
      f.ok(MAKE);
      const before = f.remoteHead();
      f.git("commit", "-q", "--allow-empty", "-m", "next");
      const head = f.git("rev-parse", "HEAD");
      const mirrorHead = () => f.ok(["git", "rev-parse", "main"], { cwd: mirror });
      const push = ["git", "push", "-q", "origin", "main"];
      const refs = `refs/heads/main ${head} refs/heads/main ${before}`;
      for (const [REJECT, after] of [
        ["mirror", before],
        ["", head],
      ]) {
        rmSync(f.log, { force: true });
        assert.equal(f.run(push, { REJECT }).status === 0, !REJECT);
        assert.equal(f.remoteHead(), after);
        assert.equal(mirrorHead(), after);
        assert.deepEqual(readFileSync(f.log, "utf8").trim().split("\n"), [
          `pre-push origin ${f.remote}`,
          refs,
          `pre-push mirror ${mirror}`,
          refs,
        ]);
      }
      assert.equal(f.run(["git", "hook", "run", "pre-push", "--", "x"], { REJECT: "x" }).status, 7);
    });
  }
}

test("a hook that calls back through a script named like a Git command does not loop", (t) => {
  const f = fixture(t);
  f.hook(f.hooks, "git-chain", '"$(git rev-parse --git-path hooks)/pre-push" "$@"');
  f.hook(
    f.hooks,
    "pre-push",
    `${f.record("pre-push")}\n[ "$(grep -c ^pre-push "$HOOK_LOG")" -lt 9 ] || exit 9\n"\${0%/*}/git-chain" "$@"`,
  );
  f.git("config", "--global", "core.hooksPath", f.hooks);
  f.ok(MAKE);
  f.git("commit", "-q", "--allow-empty", "-m", "next");
  f.git("push", "-q", "origin", "main");
  assert.equal(f.calls("pre-push").length, 1);
});

test("a push started as git-push gets its own check", (t) => {
  for (const ps of ["a working", "no", "a failing"]) {
    const f = fixture(t);
    limitPs(f, ps);
    f.hook(
      f.hooks,
      "pre-push",
      `echo "pre-push $1" >>"$HOOK_LOG"
[ "$1" != mirror ] || exit 7
exec "$(git --exec-path)/git-push" -q mirror main`,
    );
    f.git("config", "--global", "core.hooksPath", f.hooks);
    const mirror = join(f.base, "mirror.git");
    f.git("init", "-q", "--bare", mirror);
    f.git("remote", "add", "mirror", mirror);
    f.ok(MAKE);
    f.assertPushRejected();
    assert.deepEqual(f.calls("pre-push"), ["pre-push origin", "pre-push mirror"], ps);
    assert.equal(f.run(["git", "rev-parse", "-q", "--verify", "main"], { cwd: mirror }).output, "");
  }
});

test("a push started with the real git binary behind a PATH shim gets its own check", (t) => {
  for (const ps of ["a working", "a failing"]) {
    const f = fixture(t);
    const realGit = f.ok(["sh", "-c", "command -v git"]);
    f.hook(join(f.base, "bin"), "git", `exec "${realGit}" "$@"`);
    limitPs(f, ps);
    f.hook(
      f.hooks,
      "pre-push",
      `echo "pre-push $1" >>"$HOOK_LOG"
[ "$1" != mirror ] || exit 7
exec "${realGit}" push -q mirror main`,
    );
    f.git("config", "--global", "core.hooksPath", f.hooks);
    const mirror = join(f.base, "mirror.git");
    f.git("init", "-q", "--bare", mirror);
    f.git("remote", "add", "mirror", mirror);
    f.ok(MAKE);
    f.assertPushRejected();
    assert.deepEqual(f.calls("pre-push"), ["pre-push origin", "pre-push mirror"], ps);
    assert.equal(f.run(["git", "rev-parse", "-q", "--verify", "main"], { cwd: mirror }).output, "");
  }
});

for (const dirName of ["reloc", "reloc git"]) {
  for (const call of ["exec ", ""]) {
    test(`a push started with a copied git in ${dirName} outside PATH (${call ? "exec" : "child"}) gets its own check`, (t) => {
      for (const ps of ["a working", "no", "a failing"]) {
        const f = fixture(t);
        const realGit = f.ok(["sh", "-c", "command -v git"]);
        const execPath = f.git("--exec-path");
        const relocDir = join(f.base, dirName);
        mkdirSync(relocDir, { recursive: true });
        const copiedGit = join(relocDir, "git");
        copyFileSync(realGit, copiedGit);
        limitPs(f, ps);
        f.hook(
          f.hooks,
          "pre-push",
          `echo "pre-push $1" >>"$HOOK_LOG"
[ "$1" != mirror ] || exit 7
GIT_EXEC_PATH="${execPath}" ${call}"${copiedGit}" push -q mirror main`,
        );
        f.git("config", "--global", "core.hooksPath", f.hooks);
        const mirror = join(f.base, "mirror.git");
        f.git("init", "-q", "--bare", mirror);
        f.git("remote", "add", "mirror", mirror);
        f.ok(MAKE);
        f.assertPushRejected();
        assert.deepEqual(f.calls("pre-push"), ["pre-push origin", "pre-push mirror"], ps);
        assert.equal(
          f.run(["git", "rev-parse", "-q", "--verify", "main"], { cwd: mirror }).output,
          "",
        );
      }
    });
  }
}

for (const kind of ["symlink", "copy"]) {
  for (const call of ["exec ", ""]) {
    test(`a push started from a subdirectory via relative "../my tools/git" (${kind}, ${call ? "exec" : "child"}) gets its own check`, (t) => {
      for (const ps of ["a working", "no", "a failing"]) {
        const f = fixture(t);
        const realGit = f.ok(["sh", "-c", "command -v git"]);
        const toolsDir = join(f.clone, "my tools");
        const subDir = join(f.clone, "sub");
        mkdirSync(toolsDir, { recursive: true });
        mkdirSync(subDir, { recursive: true });
        writeFileSync(
          join(f.clone, ".git/info/exclude"),
          `${readFileSync(join(f.clone, ".git/info/exclude"), "utf8")}my tools/\nsub/\n`,
        );
        const relGit = join(toolsDir, "git");
        if (kind === "symlink") {
          symlinkSync(realGit, relGit);
        } else {
          copyFileSync(realGit, relGit);
          chmodSync(relGit, 0o755);
        }
        limitPs(f, ps);
        f.hook(
          f.hooks,
          "pre-push",
          `echo "pre-push $1" >>"$HOOK_LOG"
[ "$1" != "$REJECT" ] || exit 7
[ "$1" = mirror ] || { cd sub && ${call}"../my tools/git" -C .. push -q mirror main; }`,
        );
        f.git("config", "--global", "core.hooksPath", f.hooks);
        const mirror = join(f.base, "mirror.git");
        f.git("init", "-q", "--bare", mirror);
        f.git("remote", "add", "mirror", mirror);
        f.git("push", "-q", "--no-verify", "mirror", "main");
        f.ok(MAKE);
        const beforeOrigin = f.remoteHead();
        const mirrorHead = () => f.ok(["git", "rev-parse", "main"], { cwd: mirror });
        const beforeMirror = mirrorHead();
        f.git("commit", "-q", "--allow-empty", "-m", "next");
        const head = f.git("rev-parse", "HEAD");
        const push = ["git", "push", "-q", "origin", "main"];

        rmSync(f.log, { force: true });
        assert.notEqual(
          f.run(push, { REJECT: "mirror" }).status,
          0,
          `${kind} ${call || "child"} with ${ps} ps skipped mirror pre-push`,
        );
        assert.equal(f.remoteHead(), beforeOrigin, `${kind} ${ps}`);
        assert.equal(mirrorHead(), beforeMirror, `${kind} ${ps}`);
        assert.deepEqual(f.calls("pre-push"), ["pre-push origin", "pre-push mirror"], ps);

        rmSync(f.log, { force: true });
        f.ok(push, { REJECT: "" });
        assert.equal(f.remoteHead(), head, `${kind} ${ps}`);
        assert.equal(mirrorHead(), head, `${kind} ${ps}`);
        assert.deepEqual(f.calls("pre-push"), ["pre-push origin", "pre-push mirror"], ps);
      }
    });
  }
}

test('a push via relative "../my tools/git" (copy, exec) gets its own check without readlink', (t) => {
  const f = fixture(t);
  const realGit = f.ok(["sh", "-c", "command -v git"]);
  const toolsDir = join(f.clone, "my tools");
  const subDir = join(f.clone, "sub");
  mkdirSync(toolsDir, { recursive: true });
  mkdirSync(subDir, { recursive: true });
  writeFileSync(
    join(f.clone, ".git/info/exclude"),
    `${readFileSync(join(f.clone, ".git/info/exclude"), "utf8")}my tools/\nsub/\n`,
  );
  const relGit = join(toolsDir, "git");
  copyFileSync(realGit, relGit);
  chmodSync(relGit, 0o755);
  f.hook(join(f.base, "bin"), "readlink", "exit 127");
  f.hook(
    f.hooks,
    "pre-push",
    `echo "pre-push $1" >>"$HOOK_LOG"
[ "$1" != mirror ] || exit 7
cd sub && exec "../my tools/git" -C .. push -q mirror main`,
  );
  f.git("config", "--global", "core.hooksPath", f.hooks);
  const mirror = join(f.base, "mirror.git");
  f.git("init", "-q", "--bare", mirror);
  f.git("remote", "add", "mirror", mirror);
  f.git("push", "-q", "--no-verify", "mirror", "main");
  f.ok(MAKE);
  const beforeMirror = f.ok(["git", "rev-parse", "main"], { cwd: mirror });
  f.assertPushRejected();
  assert.equal(f.ok(["git", "rev-parse", "main"], { cwd: mirror }), beforeMirror);
  assert.deepEqual(f.calls("pre-push"), ["pre-push origin", "pre-push mirror"]);
});

for (const procMode of ["with /proc", "without /proc"]) {
  const procEnv = procMode === "without /proc" ? { GDA_HOOK_NO_PROC: "1" } : {};

  for (const call of ["exec ", ""]) {
    test(`a push via symlink git to renamed Git copy (${call ? "exec" : "child"}, ${procMode}) gets its own check`, (t) => {
      const f = fixture(t);
      const realGit = f.ok(["sh", "-c", "command -v git"]);
      const optDir = join(f.base, "opt");
      const linkDir = join(f.base, "link");
      mkdirSync(optDir, { recursive: true });
      mkdirSync(linkDir, { recursive: true });
      const renamedGit = join(optDir, "git-real");
      copyFileSync(realGit, renamedGit);
      chmodSync(renamedGit, 0o755);
      const linkGit = join(linkDir, "git");
      symlinkSync(renamedGit, linkGit);
      f.hook(
        f.hooks,
        "pre-push",
        `echo "pre-push $1" >>"$HOOK_LOG"
[ "$1" != "$REJECT" ] || exit 7
[ "$1" = mirror ] || ${call}"${linkGit}" push -q mirror main`,
      );
      f.git("config", "--global", "core.hooksPath", f.hooks);
      const mirror = join(f.base, "mirror.git");
      f.git("init", "-q", "--bare", mirror);
      f.git("remote", "add", "mirror", mirror);
      f.git("push", "-q", "--no-verify", "mirror", "main");
      f.ok(MAKE);
      const beforeOrigin = f.remoteHead();
      const mirrorHead = () => f.ok(["git", "rev-parse", "main"], { cwd: mirror });
      const beforeMirror = mirrorHead();
      f.git("commit", "-q", "--allow-empty", "-m", "next");
      const head = f.git("rev-parse", "HEAD");
      const push = ["git", "push", "-q", "origin", "main"];

      rmSync(f.log, { force: true });
      assert.notEqual(
        f.run(push, { ...procEnv, REJECT: "mirror" }).status,
        0,
        `symlink git to renamed copy (${procMode}) skipped mirror pre-push`,
      );
      assert.equal(f.remoteHead(), beforeOrigin);
      assert.equal(mirrorHead(), beforeMirror);
      assert.deepEqual(f.calls("pre-push"), ["pre-push origin", "pre-push mirror"]);

      rmSync(f.log, { force: true });
      f.ok(push, { ...procEnv, REJECT: "" });
      assert.equal(f.remoteHead(), head);
      assert.equal(mirrorHead(), head);
      assert.deepEqual(f.calls("pre-push"), ["pre-push origin", "pre-push mirror"]);
    });

    test(`a push via real Git copy named git-push outside exec path (${call ? "exec" : "child"}, ${procMode}) gets its own check`, (t) => {
      const f = fixture(t);
      const realGit = f.ok(["sh", "-c", "command -v git"]);
      const optDir = join(f.base, "opt tools");
      mkdirSync(optDir, { recursive: true });
      const copiedGitPush = join(optDir, "git-push");
      copyFileSync(realGit, copiedGitPush);
      chmodSync(copiedGitPush, 0o755);
      f.hook(
        f.hooks,
        "pre-push",
        `echo "pre-push $1" >>"$HOOK_LOG"
[ "$1" != "$REJECT" ] || exit 7
[ "$1" = mirror ] || ${call}"${copiedGitPush}" -q mirror main`,
      );
      f.git("config", "--global", "core.hooksPath", f.hooks);
      const mirror = join(f.base, "mirror.git");
      f.git("init", "-q", "--bare", mirror);
      f.git("remote", "add", "mirror", mirror);
      f.git("push", "-q", "--no-verify", "mirror", "main");
      f.ok(MAKE);
      const beforeOrigin = f.remoteHead();
      const mirrorHead = () => f.ok(["git", "rev-parse", "main"], { cwd: mirror });
      const beforeMirror = mirrorHead();
      f.git("commit", "-q", "--allow-empty", "-m", "next");
      const head = f.git("rev-parse", "HEAD");
      const push = ["git", "push", "-q", "origin", "main"];

      rmSync(f.log, { force: true });
      assert.notEqual(
        f.run(push, { ...procEnv, REJECT: "mirror" }).status,
        0,
        `copied git-push outside exec path (${procMode}) skipped mirror pre-push`,
      );
      assert.equal(f.remoteHead(), beforeOrigin);
      assert.equal(mirrorHead(), beforeMirror);
      assert.deepEqual(f.calls("pre-push"), ["pre-push origin", "pre-push mirror"]);

      rmSync(f.log, { force: true });
      f.ok(push, { ...procEnv, REJECT: "" });
      assert.equal(f.remoteHead(), head);
      assert.equal(mirrorHead(), head);
      assert.deepEqual(f.calls("pre-push"), ["pre-push origin", "pre-push mirror"]);
    });
  }

  for (const helper of ["helper", "git-check", "git-push", "git"]) {
    test(`a compiled callback ${helper} inside exec path (${procMode}) runs without looping`, (t) => {
      const f = fixture(t);
      const shBin = f.ok(["sh", "-c", "command -v sh"]);
      const realExecPath = f.git("--exec-path");
      const customExec = join(f.base, "custom-exec");
      mkdirSync(customExec, { recursive: true });
      for (const entry of readdirSync(realExecPath)) {
        if (entry !== helper) symlinkSync(join(realExecPath, entry), join(customExec, entry));
      }
      const compiledHelper = join(customExec, helper);
      copyFileSync(shBin, compiledHelper);
      chmodSync(compiledHelper, 0o755);
      f.hook(
        f.hooks,
        "pre-push",
        `${f.record("pre-push")}
[ "$(grep -c ^pre-push "$HOOK_LOG")" -lt 5 ] || exit 9
GIT_EXEC_PATH="${customExec}" exec "${compiledHelper}" -c '
[ "$(grep -c ^pre-push "$HOOK_LOG")" -lt 5 ] || exit 9
"$(git rev-parse --git-path hooks)/pre-push" "$@"
' -- "$@"`,
      );
      f.git("config", "--global", "core.hooksPath", f.hooks);
      f.ok(MAKE);
      f.git("commit", "-q", "--allow-empty", "-m", "next");
      const before = f.remoteHead();
      const head = f.git("rev-parse", "HEAD");
      const push = ["git", "push", "-q", "origin", "main"];
      assert.notEqual(f.run(push, { ...procEnv, REJECT: "pre-push" }).status, 0);
      assert.equal(f.remoteHead(), before);
      rmSync(f.log, { force: true });
      f.ok(push, procEnv);
      assert.equal(f.remoteHead(), head);
      assert.equal(f.calls("pre-push").length, 1);
      assert.equal(
        f.run(["git", "hook", "run", "pre-push"], { ...procEnv, REJECT: "pre-push" }).status,
        7,
      );
    });
  }
}

test('no-/proc fallback covers "../my tools/git" and #419 helpers with working ps', (t) => {
  {
    const f = fixture(t);
    limitPs(f, "a failing");
    f.hook(
      f.hooks,
      "pre-push",
      `echo "pre-push $1" >>"$HOOK_LOG"
"$(git rev-parse --git-path hooks)/pre-push" "$@"`,
    );
    f.git("config", "--global", "core.hooksPath", f.hooks);
    f.ok(MAKE);
    f.git("commit", "-q", "--allow-empty", "-m", "next");
    const blocked = f.run(["git", "push", "-q", "origin", "main"], { GDA_HOOK_NO_PROC: "1" });
    assert.notEqual(blocked.status, 0, "GDA_HOOK_NO_PROC=1 fell back to /proc instead of failing");
    assert.match(blocked.output, /Install ps\./);
  }

  for (const kind of ["symlink", "copy"]) {
    for (const psStyle of ["linux", "macos"]) {
      const f = fixture(t);
      const realGit = f.ok(["sh", "-c", "command -v git"]);
      const realPs = f.ok(["sh", "-c", "command -v ps"]);
      if (psStyle === "macos") {
        f.hook(
          join(f.base, "bin"),
          "ps",
          `case " $* " in
  *" comm="*)
    for last_arg do :; done
    args=$("${realPs}" -o args= -p "$last_arg" 2>/dev/null)
    case "$args" in
      "../my tools/git "*) printf '%s\\n' "../my tools/git"; exit 0 ;;
    esac ;;
esac
exec "${realPs}" "$@"`,
        );
      }
      const toolsDir = join(f.clone, "my tools");
      const subDir = join(f.clone, "sub");
      mkdirSync(toolsDir, { recursive: true });
      mkdirSync(subDir, { recursive: true });
      writeFileSync(
        join(f.clone, ".git/info/exclude"),
        `${readFileSync(join(f.clone, ".git/info/exclude"), "utf8")}my tools/\nsub/\n`,
      );
      const relGit = join(toolsDir, "git");
      if (kind === "symlink") {
        symlinkSync(realGit, relGit);
      } else {
        copyFileSync(realGit, relGit);
        chmodSync(relGit, 0o755);
      }
      f.hook(
        f.hooks,
        "pre-push",
        `echo "pre-push $1" >>"$HOOK_LOG"
[ "$1" != mirror ] || exit 7
cd sub && exec "../my tools/git" -C .. push -q mirror main`,
      );
      f.git("config", "--global", "core.hooksPath", f.hooks);
      const mirror = join(f.base, "mirror.git");
      f.git("init", "-q", "--bare", mirror);
      f.git("remote", "add", "mirror", mirror);
      f.git("push", "-q", "--no-verify", "mirror", "main");
      f.ok(MAKE);
      const beforeOrigin = f.remoteHead();
      const beforeMirror = f.ok(["git", "rev-parse", "main"], { cwd: mirror });
      f.git("commit", "-q", "--allow-empty", "-m", "next");
      assert.notEqual(
        f.run(["git", "push", "-q", "origin", "main"], { GDA_HOOK_NO_PROC: "1" }).status,
        0,
        `${kind} (${psStyle} ps) skipped mirror pre-push`,
      );
      assert.equal(f.remoteHead(), beforeOrigin);
      assert.equal(f.ok(["git", "rev-parse", "main"], { cwd: mirror }), beforeMirror);
      assert.deepEqual(f.calls("pre-push"), ["pre-push origin", "pre-push mirror"]);
    }
  }

  for (const helper of ["git-push", "git-check", "git-remote-http", "git"]) {
    const f = fixture(t);
    const realGit = f.ok(["sh", "-c", "command -v git"]);
    f.hook(
      f.hooks,
      helper,
      `[ "$(grep -c ^pre-push "$HOOK_LOG")" -lt 5 ] || exit 9
shift 2
"$(git rev-parse --git-path hooks)/pre-push" "$@"`,
    );
    f.hook(
      f.hooks,
      "pre-push",
      `${f.record("pre-push")}
[ "$(grep -c ^pre-push "$HOOK_LOG")" -lt 5 ] || exit 9
exec "\${0%/*}/${helper}" "${realGit}" "../my tools/git" "$@"`,
    );
    f.git("config", "--global", "core.hooksPath", f.hooks);
    f.ok(MAKE);
    f.git("commit", "-q", "--allow-empty", "-m", "next");
    const before = f.remoteHead();
    const head = f.git("rev-parse", "HEAD");
    const push = ["git", "push", "-q", "origin", "main"];
    assert.notEqual(f.run(push, { GDA_HOOK_NO_PROC: "1", REJECT: "pre-push" }).status, 0);
    assert.equal(f.remoteHead(), before);
    rmSync(f.log, { force: true });
    f.ok(push, { GDA_HOOK_NO_PROC: "1" });
    assert.equal(f.remoteHead(), head);
    assert.equal(f.calls("pre-push").length, 1);
  }
});

for (const helper of ["git-push", "git-check", "git-remote-http", "git"]) {
  for (const ps of ["a working", "no", "a failing"]) {
    test(`a global pre-push that execs ${helper} with ${ps} ps does not loop`, (t) => {
      const f = fixture(t);
      limitPs(f, ps);
      f.hook(
        f.hooks,
        helper,
        `[ "$(grep -c ^pre-push "$HOOK_LOG")" -lt 5 ] || exit 9
"$(git rev-parse --git-path hooks)/pre-push" "$@"`,
      );
      f.hook(
        f.hooks,
        "pre-push",
        `${f.record("pre-push")}
[ "$(grep -c ^pre-push "$HOOK_LOG")" -lt 5 ] || exit 9
exec "\${0%/*}/${helper}" "$@"`,
      );
      f.git("config", "--global", "core.hooksPath", f.hooks);
      f.ok(MAKE);
      f.git("commit", "-q", "--allow-empty", "-m", "next");
      f.assertPushCheck();
      assert.equal(f.run(["git", "hook", "run", "pre-push"], { REJECT: "pre-push" }).status, 7);
    });

    test(`a global pre-push that execs ${helper} with a git path argument and ${ps} ps does not loop`, (t) => {
      const f = fixture(t);
      const realGit = f.ok(["sh", "-c", "command -v git"]);
      limitPs(f, ps);
      f.hook(
        f.hooks,
        helper,
        `[ "$(grep -c ^pre-push "$HOOK_LOG")" -lt 5 ] || exit 9
shift 2
"$(git rev-parse --git-path hooks)/pre-push" "$@"`,
      );
      f.hook(
        f.hooks,
        "pre-push",
        `${f.record("pre-push")}
[ "$(grep -c ^pre-push "$HOOK_LOG")" -lt 5 ] || exit 9
exec "\${0%/*}/${helper}" "${realGit}" "../my tools/git" "$@"`,
      );
      f.git("config", "--global", "core.hooksPath", f.hooks);
      f.ok(MAKE);
      f.git("commit", "-q", "--allow-empty", "-m", "next");
      f.assertPushCheck();
      assert.equal(f.run(["git", "hook", "run", "pre-push"], { REJECT: "pre-push" }).status, 7);
    });
  }
}

test("an installed pre-commit invoked from a subdirectory runs relative hooks and the staged check", (t) => {
  const f = fixture(t);
  const relHooks = join(f.clone, "myhooks");
  f.hook(relHooks, "pre-commit", f.record("pre-commit"));
  f.git("config", "--local", "core.hooksPath", "myhooks");
  f.ok(MAKE);
  const installed = f.git("rev-parse", "--git-path", "hooks");
  const subdir = join(f.clone, "sub");
  mkdirSync(subdir, { recursive: true });

  writeFileSync(join(f.clone, "check.ts"), BAD);
  f.git("add", "check.ts");
  writeFileSync(join(f.clone, "check.ts"), GOOD);
  assert.equal(
    f.run([join(installed, "pre-commit")], { cwd: subdir, REJECT: "pre-commit" }).status,
    7,
  );
  rmSync(f.log, { force: true });

  const bad = f.run([join(installed, "pre-commit")], { cwd: subdir });
  assert.notEqual(bad.status, 0, "Dispatcher skipped the staged check from a subdirectory");
  assert.match(bad.output, /check\.ts/);
  assert.equal(f.calls("pre-commit").length, 1);

  writeFileSync(join(f.clone, "check.ts"), GOOD);
  f.git("add", "check.ts");
  writeFileSync(join(f.clone, "check.ts"), BAD);
  rmSync(f.log, { force: true });
  const good = f.run([join(installed, "pre-commit")], { cwd: subdir });
  assert.equal(good.status, 0, good.output);
  assert.equal(f.calls("pre-commit").length, 1);
});

test("a new version of the dispatcher replaces the installed one", (t) => {
  const f = edited(t);
  const installed = f.installed();
  const source = join(f.clone, "scripts/git-hooks/dispatch");
  writeFileSync(source, `${readFileSync(source, "utf8")}# next version\n`);
  for (const setup of [MAKE, T3]) f.ok(setup);
  assert.equal(f.installed(), installed);
  assert.match(readFileSync(join(installed, "pre-push"), "utf8"), /# next version\n$/);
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
