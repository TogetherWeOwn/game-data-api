import assert from "node:assert/strict";
import { chmodSync, copyFileSync, mkdirSync, readdirSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { MAKE, fixture, limitPs } from "./git-hooks-fixture.mjs";

for (const procMode of ["with /proc", "without /proc"]) {
  const procEnv = procMode === "without /proc" ? { GDA_HOOK_NO_PROC: "1" } : {};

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
