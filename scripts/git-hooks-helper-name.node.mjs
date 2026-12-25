import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { MAKE, fixture, limitPs } from "./git-hooks-fixture.mjs";

// Stops every process that the command started, so a loop or a blocked read cannot outlive the test.
const runLimited = async (f, command, extra = {}, started) => {
  const file = join(f.base, "output");
  const output = openSync(file, "w");
  const child = spawn(command[0], command.slice(1), {
    cwd: f.clone,
    env: { ...f.env, ...extra },
    detached: true,
    stdio: ["ignore", output, output],
  });
  closeSync(output);
  let timedOut = false;
  const stop = () => {
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch (error) {
      if (error.code !== "ESRCH") throw error;
    }
  };
  const timer = setTimeout(() => {
    timedOut = true;
    stop();
  }, 10_000);
  const exited = once(child, "exit");
  if (started) {
    while (!existsSync(f.log) && child.exitCode === null && child.signalCode === null) {
      await delay(20);
    }
    await started(child.pid);
  }
  const [status] = await exited;
  clearTimeout(timer);
  stop();
  return { status, timedOut, output: readFileSync(file, "utf8") };
};

// The dispatcher finds the parent of a process with ps, and reads /proc only if ps fails.
const useOnly = (f, source) => {
  if (source === "/proc") return limitPs(f, "a failing");
  const file = join(f.clone, "scripts/git-hooks/dispatch");
  writeFileSync(file, readFileSync(file, "utf8").replaceAll("/proc/", "/no-proc/"));
};
// The hook counts its runs before it reads anything, and stops a loop that the dispatcher misses.
const COUNT = `echo "pre-push $1" >>"$HOOK_LOG"
runs=$(grep -c ^pre-push "$HOOK_LOG")
[ "$runs" -lt 40 ] || exit 9`;
const CALLBACK = '"$(git rev-parse --git-path hooks)/pre-push" "$@"';

test("a pre-push hook gets the exact arguments and refs", (t) => {
  const f = fixture(t);
  f.git("config", "--global", "core.hooksPath", f.hooks);
  f.hook(f.hooks, "pre-push", `printf '<%s>' "$#" "$@" >"$HOOK_LOG"; cat >"$HOOK_LOG.refs"`);
  f.ok(MAKE);
  const before = f.remoteHead();
  f.git("commit", "-q", "--allow-empty", "--no-verify", "-m", "next");
  f.git("tag", "v1");
  const head = f.git("rev-parse", "HEAD");
  f.git("push", "-q", "origin", "main", "v1");
  assert.equal(readFileSync(f.log, "utf8"), `<2><origin><${f.remote}>`);
  assert.equal(
    readFileSync(`${f.log}.refs`, "utf8"),
    `refs/heads/main ${head} refs/heads/main ${before}\nrefs/tags/v1 ${head} refs/tags/v1 ${"0".repeat(40)}\n`,
  );
  assert.equal(f.remoteHead(), head);
});

const isRunning = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error.code !== "ESRCH") throw error;
    return false;
  }
};

// These checks fail if another process stands between Git and the hook.
test("a pre-push hook can refuse a force push by the command of its parent", async (t) => {
  const f = fixture(t);
  const mirror = join(f.base, "mirror.git");
  f.git("init", "-q", "--bare", mirror);
  f.git("remote", "add", "mirror", mirror);
  f.git("push", "-q", "mirror", "main");
  f.git("config", "--global", "core.hooksPath", f.hooks);
  f.hook(
    f.hooks,
    "pre-push",
    `${COUNT}
case "$(ps -o args= -p $PPID)" in *--force*) exit 7 ;; esac
[ "$1" = mirror ] || [ -z "$NESTED" ] || exec git push -q $NESTED mirror main`,
  );
  f.ok(MAKE);
  const mirrorHead = () => f.ok(["git", "rev-parse", "main"], { cwd: mirror });
  const old = f.remoteHead();
  const push = (args, extra) => {
    rmSync(f.log, { force: true });
    return runLimited(f, ["git", "push", "-q", ...args, "origin", "main"], extra);
  };
  f.git("commit", "-q", "--allow-empty", "--no-verify", "-m", "next");
  assert.equal((await push([], { NESTED: "--force" })).status, 1);
  assert.deepEqual(f.calls("pre-push"), ["pre-push origin", "pre-push mirror"]);
  assert.deepEqual([f.remoteHead(), mirrorHead()], [old, old]);
  assert.equal((await push([], { NESTED: "--no-force" })).status, 0);
  const next = f.git("rev-parse", "HEAD");
  assert.deepEqual([f.remoteHead(), mirrorHead()], [next, next]);
  f.git("commit", "-q", "--amend", "--allow-empty", "--no-verify", "-m", "rewritten");
  assert.equal((await push(["--force"])).status, 1);
  assert.equal(f.remoteHead(), next);
});

for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"]) {
  test(`${signal} to the process that Git started stops the pre-push hook`, async (t) => {
    const f = fixture(t);
    f.git("config", "--global", "core.hooksPath", f.hooks);
    f.hook(
      f.hooks,
      "pre-push",
      `trap - INT TERM HUP
echo "$$" >"$HOOK_LOG.pid"
ps -o pid=,ppid= -A >"$HOOK_LOG.all"; echo "pre-push" >"$HOOK_LOG"
sleep 8 & wait; echo finished >>"$HOOK_LOG"`,
    );
    f.ok(MAKE);
    const before = f.remoteHead();
    f.git("commit", "-q", "--allow-empty", "--no-verify", "-m", "next");
    let stopped = false;
    const result = await runLimited(f, ["git", "push", "-q", "origin", "main"], {}, async (git) => {
      const parents = new Map(
        readFileSync(`${f.log}.all`, "utf8")
          .trim()
          .split("\n")
          .map((line) => line.trim().split(/\s+/).map(Number)),
      );
      const hook = Number(readFileSync(`${f.log}.pid`, "utf8"));
      let child = hook;
      while (parents.get(child) !== git) {
        assert.ok(parents.has(child), "Git did not start the hook");
        child = parents.get(child);
      }
      process.kill(child, signal);
      for (let tries = 0; tries < 100 && !stopped; tries++) {
        await delay(20);
        stopped = !isRunning(hook);
      }
    });
    assert.equal(stopped, true, "the hook still runs after the signal");
    assert.equal(result.timedOut, false);
    assert.notEqual(result.status, 0);
    assert.equal(readFileSync(f.log, "utf8"), "pre-push\n");
    assert.equal(f.remoteHead(), before);
  });
}

test("a push does not need a temporary directory", async (t) => {
  const f = fixture(t);
  const mirror = join(f.base, "mirror.git");
  const tree = join(f.base, "tree");
  f.git("init", "-q", "--bare", mirror);
  f.git("remote", "add", "mirror", mirror);
  f.git("worktree", "add", "-q", tree);
  f.ok(MAKE);
  mkdirSync(join(f.clone, "relative"));
  const push = async (TMPDIR) => {
    f.git("commit", "-q", "--allow-empty", "--no-verify", "-m", "next");
    const result = await runLimited(f, ["git", "push", "-q", "origin", "main"], { TMPDIR, tree });
    assert.equal(result.status, 0, result.output);
    assert.equal(f.remoteHead(), f.git("rev-parse", "HEAD"));
  };
  await push(join(f.base, "missing"));
  f.git("config", "--global", "core.hooksPath", f.hooks);
  f.hook(
    f.hooks,
    "pre-push",
    `${COUNT}\n[ "$1" = mirror ] || git -C "$tree" push -q mirror HEAD:refs/heads/side`,
  );
  f.ok(MAKE);
  for (const dir of [join(f.base, "missing"), "relative"]) {
    rmSync(f.log, { force: true });
    await push(dir);
    assert.deepEqual(f.calls("pre-push"), ["pre-push origin", "pre-push mirror"]);
  }
});

for (const source of ["ps", "/proc"]) {
  // The documentation tells people to use such a name.
  test(`a script named notify-push calls back once if only ${source} works`, async (t) => {
    const f = fixture(t);
    useOnly(f, source);
    f.git("config", "--global", "core.hooksPath", f.hooks);
    f.ok(MAKE);
    const before = f.remoteHead();
    f.git("commit", "-q", "--allow-empty", "--no-verify", "-m", "next");
    const head = f.git("rev-parse", "HEAD");
    const refs = `refs/heads/main ${head} refs/heads/main ${before}`;
    const once = [`pre-push origin`, refs];
    for (const call of ["exec ", ""]) {
      for (const [first, last, runs, status] of [
        ["exit 7", "", once, 1],
        ["", "&& exit 7", once, 1],
        // A real push of the same refs to the same remote still gets its own check.
        ["", "&& exec git push -q origin main", [...once, ...once], 1],
        ["", "", once, 0],
      ]) {
        f.hook(f.hooks, "notify-push", `${CALLBACK} ${last}`);
        f.hook(
          f.hooks,
          "pre-push",
          `${COUNT}
cat >>"$HOOK_LOG"
[ "$runs" -lt 2 ] || exit 7
${first}
rm -f "$HOOK_LOG.pipe"; mkfifo "$HOOK_LOG.pipe"; exec 7<>"$HOOK_LOG.pipe"
${call}"\${0%/*}/notify-push" "$@" <&7`,
        );
        rmSync(f.log, { force: true });
        const result = await runLimited(f, ["git", "push", "-q", "origin", "main"]);
        const how = `${call}${first}${last}`;
        assert.equal(result.timedOut, false, how);
        assert.deepEqual(readFileSync(f.log, "utf8").trim().split("\n"), runs, how);
        assert.equal(result.status, status, result.output);
        assert.equal(f.remoteHead(), status ? before : head, how);
      }
      f.ok(["git", "update-ref", "refs/heads/main", before], { cwd: f.remote });
    }
  });

  test(`every real nested push gets its own check if only ${source} works`, async (t) => {
    const f = fixture(t);
    useOnly(f, source);
    const mirror = join(f.base, "mirror.git");
    f.git("init", "-q", "--bare", mirror);
    f.git("remote", "add", "mirror", mirror);
    f.git("push", "-q", "mirror", "main");
    f.git("config", "--global", "core.hooksPath", f.hooks);
    f.ok(MAKE);
    const before = f.remoteHead();
    f.git("commit", "-q", "--allow-empty", "--no-verify", "-m", "next");
    const head = f.git("rev-parse", "HEAD");
    const refs = `refs/heads/main ${head} refs/heads/main ${before}`;
    for (const push of ["git push", `"${f.git("--exec-path")}/git-push"`]) {
      for (const call of ["exec ", ""]) {
        // The nested push to origin has the same arguments and refs as the first push.
        for (const [to, code] of [
          ["origin", 7],
          ["mirror", 7],
          ["mirror", 0],
        ]) {
          f.hook(
            f.hooks,
            "pre-push",
            `${COUNT}\ncat >>"$HOOK_LOG"\n[ "$runs" -lt 2 ] || exit ${code}\n${call}${push} -q ${to} main`,
          );
          rmSync(f.log, { force: true });
          const result = await runLimited(f, ["git", "push", "-q", "origin", "main"]);
          const how = `${call}${push} ${to} ${code}`;
          const log = readFileSync(f.log, "utf8").trim().split("\n");
          assert.deepEqual(log, ["pre-push origin", refs, `pre-push ${to}`, refs], how);
          assert.equal(result.status === 0, code === 0, how);
          assert.equal(f.remoteHead(), code ? before : head, how);
          assert.equal(f.ok(["git", "rev-parse", "main"], { cwd: mirror }), code ? before : head);
        }
        for (const cwd of [f.remote, mirror]) {
          f.ok(["git", "update-ref", "refs/heads/main", before], { cwd });
        }
      }
    }
  });
}
