import assert from "node:assert/strict";
import { existsSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { MAKE, edit, fixture, source } from "./git-hooks-fixture.mjs";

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
