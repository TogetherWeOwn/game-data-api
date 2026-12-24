import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, readFileSync, renameSync, rmSync, symlinkSync } from "node:fs";
import { basename, join } from "node:path";
import test from "node:test";
import {
  source,
  MAKE,
  T3,
  fixture,
  edit,
  edited,
  CUSTOM,
  customize,
} from "./git-hooks-fixture.mjs";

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

test("push checks survive an interrupted setup, a move, and another setup", (t) => {
  const git = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();
  // Kills setup right after each of its config writes in turn, until setup ends by itself.
  for (let stop = 1, killed = true; killed; stop++) {
    const f = fixture(t);
    f.hook(f.hooks, "pre-push", f.record("pre-push"));
    f.git("config", "--global", "core.hooksPath", f.hooks);
    f.hook(
      join(f.base, "bin"),
      "git",
      `"${git}" "$@"; code=$?
case "$STOP $1 $*" in
" "* | *" --get"*) ;;
*" config config "*)
  echo write >>"$HOOK_LOG.writes"
  [ "$(wc -l <"$HOOK_LOG.writes")" -ne "$STOP" ] || kill -KILL $PPID ;;
esac
exit $code`,
    );
    killed = f.run(["bash", "scripts/install-git-hooks.sh"], { STOP: `${stop}` }).status !== 0;
    assert.ok(killed || stop > 1, "Nothing interrupted setup");
    const cwd = join(f.base, "moved");
    renameSync(f.clone, cwd);
    f.ok(MAKE, { cwd });
    f.ok(["git", "commit", "-q", "--allow-empty", "-m", "next"], { cwd });
    f.assertPushCheck(cwd);
    f.assertStagedCheck(cwd);
  }
});
