import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { MAKE, fixture, limitPs } from "./git-hooks-fixture.mjs";

const CC = spawnSync("sh", ["-c", "command -v cc || command -v gcc"], { encoding: "utf8" })
  .stdout.trim()
  .split("\n")[0];

const LINUX_LOADER = [
  "/lib64/ld-linux-x86-64.so.2",
  "/lib/x86_64-linux-gnu/ld-linux-x86-64.so.2",
  "/lib/ld-linux-aarch64.so.1",
].find((path) => existsSync(path));

function findRealGit(f) {
  const candidates = f
    .ok(["bash", "-c", 'type -aP git; printf "%s/git\\n" "$(git --exec-path)"'])
    .split("\n")
    .filter(Boolean);
  for (const path of candidates) {
    if (existsSync(path) && readFileSync(path).subarray(0, 2).toString("latin1") !== "#!") {
      return path;
    }
  }
  throw new Error("no non-script git binary found");
}

test("a copied git-push updates the fixture remote when git is wrapped", (t) => {
  const f = fixture(t);
  const git = f.ok(["sh", "-c", "command -v git"]);
  const bin = join(f.base, "bin");
  f.hook(
    bin,
    "git",
    `if [ "$1" = --exec-path ]; then echo "${bin}"; exit; fi
exec "${git}" "$@"`,
  );
  if (process.platform === "linux") limitPs(f, "no");

  const push = join(f.base, "git-push");
  copyFileSync(findRealGit(f), push);
  f.git("commit", "-q", "--allow-empty", "-m", "next");
  f.ok([push, "-q", "origin", "main"]);
  assert.equal(f.remoteHead(), f.git("rev-parse", "HEAD"));
});

function installDecoy(f, decoyPath, kind) {
  mkdirSync(dirname(decoyPath), { recursive: true });
  if (kind === "script") {
    writeFileSync(decoyPath, "#!/bin/sh\nexit 0\n");
    chmodSync(decoyPath, 0o755);
  } else {
    const trueBin = f.ok(["bash", "-c", "type -P true"]);
    copyFileSync(trueBin, decoyPath);
    chmodSync(decoyPath, 0o755);
  }
}

for (const decoy of ["script", "binary"]) {
  for (const call of ["exec ", ""]) {
    test(`no-/proc relative git push survives ${decoy} decoy at dispatcher cwd (${call ? "exec" : "child"})`, (t) => {
      for (const variant of [
        { dir: "tools", name: "git", subCmd: "-C .. push", mode: "link" },
        { dir: "my tools", name: "git", subCmd: "-C .. push", mode: "copy" },
        { dir: "tools", name: "git", subCmd: "-C .. push", mode: "via" },
        { dir: "tools", name: "git-push", subCmd: "", mode: "copy" },
      ]) {
        const f = fixture(t);
        const realGit = f.ok(["sh", "-c", "command -v git"]);
        const toolsDir = join(f.clone, variant.dir);
        const subDir = join(f.clone, "sub");
        mkdirSync(toolsDir, { recursive: true });
        mkdirSync(subDir, { recursive: true });
        writeFileSync(
          join(f.clone, ".git/info/exclude"),
          `${readFileSync(join(f.clone, ".git/info/exclude"), "utf8")}${variant.dir}/\nsub/\n`,
        );
        const target = join(toolsDir, variant.name);
        if (variant.mode === "link") {
          symlinkSync(realGit, target);
        } else if (variant.mode === "via") {
          const renamed = join(f.base, "opt-real", "git-real");
          mkdirSync(dirname(renamed), { recursive: true });
          copyFileSync(realGit, renamed);
          chmodSync(renamed, 0o755);
          symlinkSync(renamed, target);
        } else {
          copyFileSync(realGit, target);
          chmodSync(target, 0o755);
        }
        installDecoy(f, join(f.base, variant.dir, variant.name), decoy);
        f.hook(
          f.hooks,
          "pre-push",
          `echo "pre-push $1" >>"$HOOK_LOG"
[ "$1" != "$REJECT" ] || exit 7
[ "$1" = mirror ] || { cd sub && ${call}"../${variant.dir}/${variant.name}" ${variant.subCmd} -q mirror main; }`,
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
          f.run(push, { GDA_HOOK_NO_PROC: "1", REJECT: "mirror" }).status,
          0,
          `${variant.dir}/${variant.name} (${variant.mode}) with ${decoy} decoy skipped mirror pre-push`,
        );
        assert.equal(f.remoteHead(), beforeOrigin);
        assert.equal(mirrorHead(), beforeMirror);
        assert.deepEqual(f.calls("pre-push"), ["pre-push origin", "pre-push mirror"]);

        rmSync(f.log, { force: true });
        f.ok(push, { GDA_HOOK_NO_PROC: "1", REJECT: "" });
        assert.equal(f.remoteHead(), head);
        assert.equal(mirrorHead(), head);
        assert.deepEqual(f.calls("pre-push"), ["pre-push origin", "pre-push mirror"]);
      }
    });
  }
}

test("no-/proc external relative git -C push survives binary decoy and preserves relative callbacks", (t) => {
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
      "../tools/git "*) printf '%s\\n' "../tools/git"; exit 0 ;;
    esac ;;
esac
exec "${realPs}" "$@"`,
      );
    }
    const extRoot = join(f.base, "external");
    const extSub = join(extRoot, "sub");
    const extTools = join(extRoot, "tools");
    mkdirSync(extSub, { recursive: true });
    mkdirSync(extTools, { recursive: true });
    const extGit = join(extTools, "git");
    copyFileSync(realGit, extGit);
    chmodSync(extGit, 0o755);
    installDecoy(f, join(f.base, "tools", "git"), "binary");
    f.hook(
      f.hooks,
      "pre-push",
      `echo "pre-push $1" >>"$HOOK_LOG"
[ "$1" != "$REJECT" ] || exit 7
[ "$1" = mirror ] || { cd "${extSub}" && exec ../tools/git -C "${f.clone}" push -q mirror main; }`,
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
    const push = ["git", "push", "-q", "origin", "main"];

    rmSync(f.log, { force: true });
    assert.notEqual(
      f.run(push, { GDA_HOOK_NO_PROC: "1", REJECT: "mirror" }).status,
      0,
      `external ../tools/git (${psStyle} ps) with binary decoy skipped mirror pre-push`,
    );
    assert.equal(f.remoteHead(), beforeOrigin);
    assert.equal(mirrorHead(), beforeMirror);
    assert.deepEqual(f.calls("pre-push"), ["pre-push origin", "pre-push mirror"]);
  }

  for (const name of ["git", "git-push"]) {
    const f = fixture(t);
    const shBin = f.ok(["sh", "-c", "command -v sh"]);
    const relDir = join(f.clone, "h");
    mkdirSync(relDir, { recursive: true });
    writeFileSync(
      join(f.clone, ".git/info/exclude"),
      `${readFileSync(join(f.clone, ".git/info/exclude"), "utf8")}h/\n`,
    );
    const helper = join(relDir, name);
    copyFileSync(shBin, helper);
    chmodSync(helper, 0o755);
    f.hook(
      f.hooks,
      "pre-push",
      `${f.record("pre-push")}
[ "$(grep -c ^pre-push "$HOOK_LOG")" -lt 5 ] || exit 9
exec "./h/${name}" -c '
[ "$(grep -c ^pre-push "$HOOK_LOG")" -lt 5 ] || exit 9
"$(git rev-parse --git-path hooks)/pre-push" "$@"
' -- "$@"`,
    );
    f.git("config", "--global", "core.hooksPath", f.hooks);
    f.ok(MAKE);
    f.git("commit", "-q", "--allow-empty", "-m", "next");
    const head = f.git("rev-parse", "HEAD");
    rmSync(f.log, { force: true });
    f.ok(["git", "push", "-q", "origin", "main"], { GDA_HOOK_NO_PROC: "1" });
    assert.equal(f.remoteHead(), head);
    assert.equal(f.calls("pre-push").length, 1);
  }
});

for (const call of ["exec ", ""]) {
  test(
    `an emulated push showing qemu-aarch64 in /proc/PID/exe (${call ? "exec" : "child"}) gets its own check`,
    { skip: !LINUX_LOADER && "requires Linux ELF dynamic loader" },
    (t) => {
      for (const ps of ["a working", "a failing"]) {
        for (const mode of ["plain", "argv0-flag", "copied-git-push"]) {
          const f = fixture(t);
          const realGit = f.ok(["sh", "-c", "command -v git"]);
          const emul = join(f.base, "emul", "qemu-aarch64");
          mkdirSync(dirname(emul), { recursive: true });
          copyFileSync(LINUX_LOADER, emul);
          chmodSync(emul, 0o755);
          let cmd;
          if (mode === "plain") {
            cmd = `"${emul}" "${realGit}" push -q mirror main`;
          } else if (mode === "argv0-flag") {
            cmd = `"${emul}" --argv0 git "${realGit}" push -q mirror main`;
          } else {
            const copied = join(f.base, "opt", "git-push");
            mkdirSync(dirname(copied), { recursive: true });
            copyFileSync(realGit, copied);
            chmodSync(copied, 0o755);
            cmd = `"${emul}" "${copied}" -q mirror main`;
          }
          limitPs(f, ps);
          f.hook(
            f.hooks,
            "pre-push",
            `echo "pre-push $1" >>"$HOOK_LOG"
[ "$1" != "$REJECT" ] || exit 7
[ "$1" = mirror ] || ${call}${cmd}`,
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
            `emulated ${mode} (${call || "child"}, ${ps} ps) skipped mirror pre-push`,
          );
          assert.equal(f.remoteHead(), beforeOrigin);
          assert.equal(mirrorHead(), beforeMirror);
          assert.deepEqual(f.calls("pre-push"), ["pre-push origin", "pre-push mirror"]);

          rmSync(f.log, { force: true });
          f.ok(push, { REJECT: "" });
          assert.equal(f.remoteHead(), head);
          assert.equal(mirrorHead(), head);
          assert.deepEqual(f.calls("pre-push"), ["pre-push origin", "pre-push mirror"]);
        }
      }
    },
  );
}

test(
  "an emulated compiled callback showing qemu-aarch64 in /proc/PID/exe does not loop",
  { skip: !LINUX_LOADER && "requires Linux ELF dynamic loader" },
  (t) => {
    for (const helperName of ["git", "git-push", "helper"]) {
      const f = fixture(t);
      const shBin = f.ok(["sh", "-c", "command -v sh"]);
      const emul = join(f.base, "emul", "qemu-aarch64");
      mkdirSync(dirname(emul), { recursive: true });
      copyFileSync(LINUX_LOADER, emul);
      chmodSync(emul, 0o755);
      const helper = join(f.base, "cb", helperName);
      mkdirSync(dirname(helper), { recursive: true });
      copyFileSync(shBin, helper);
      chmodSync(helper, 0o755);
      f.hook(
        f.hooks,
        "pre-push",
        `${f.record("pre-push")}
[ "$(grep -c ^pre-push "$HOOK_LOG")" -lt 5 ] || exit 9
exec "${emul}" "${helper}" -c '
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
      assert.notEqual(f.run(push, { REJECT: "pre-push" }).status, 0);
      assert.equal(f.remoteHead(), before);
      rmSync(f.log, { force: true });
      f.ok(push);
      assert.equal(f.remoteHead(), head);
      assert.equal(f.calls("pre-push").length, 1);
    }
  },
);

for (const call of ["exec ", ""]) {
  test(`subfolder relative git without -C survives clone-root binary decoy without /proc and under emulation (${call ? "exec" : "child"})`, (t) => {
    for (const relCmd of ["./git", "tools/git", "./git-push"]) {
      for (const envMode of LINUX_LOADER ? ["no-proc", "emulated"] : ["no-proc"]) {
        const f = fixture(t);
        const realGit = f.ok(["sh", "-c", "command -v git"]);
        const subDir = join(f.clone, "sub");
        mkdirSync(join(subDir, "tools"), { recursive: true });
        mkdirSync(join(f.clone, "tools"), { recursive: true });
        writeFileSync(
          join(f.clone, ".git/info/exclude"),
          `${readFileSync(join(f.clone, ".git/info/exclude"), "utf8")}sub/\ntools/\ngit\ngit-push\n`,
        );
        const realTarget = join(subDir, relCmd);
        copyFileSync(realGit, realTarget);
        chmodSync(realTarget, 0o755);
        installDecoy(f, join(f.clone, relCmd), "binary");
        const pushArgs = relCmd.endsWith("git-push") ? "-q mirror main" : "push -q mirror main";
        let invoke;
        let runEnv = {};
        if (envMode === "no-proc") {
          invoke = `cd sub && ${call}"${relCmd}" ${pushArgs}`;
          runEnv = { GDA_HOOK_NO_PROC: "1" };
        } else {
          const emul = join(f.base, "emul", "qemu-aarch64");
          mkdirSync(dirname(emul), { recursive: true });
          copyFileSync(LINUX_LOADER, emul);
          chmodSync(emul, 0o755);
          invoke = `cd sub && ${call}"${emul}" "${relCmd}" ${pushArgs}`;
        }
        f.hook(
          f.hooks,
          "pre-push",
          `echo "pre-push $1" >>"$HOOK_LOG"
[ "$1" != "$REJECT" ] || exit 7
[ "$1" = mirror ] || { ${invoke}; }`,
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
          f.run(push, { ...runEnv, REJECT: "mirror" }).status,
          0,
          `${relCmd} (${envMode}, ${call || "child"}) skipped mirror pre-push`,
        );
        assert.equal(f.remoteHead(), beforeOrigin);
        assert.equal(mirrorHead(), beforeMirror);
        assert.deepEqual(f.calls("pre-push"), ["pre-push origin", "pre-push mirror"]);

        rmSync(f.log, { force: true });
        f.ok(push, { ...runEnv, REJECT: "" });
        assert.equal(f.remoteHead(), head);
        assert.equal(mirrorHead(), head);
        assert.deepEqual(f.calls("pre-push"), ["pre-push origin", "pre-push mirror"]);
      }
    }
  });
}

for (const call of ["exec ", ""]) {
  test(`subfolder relative ./git -C .. survives clone-root binary decoy without /proc and under emulation (${call ? "exec" : "child"})`, (t) => {
    for (const kind of ["copy", "symlink"]) {
      for (const variant of [
        { sub: "sub", rel: "./git", decoy: "./git", cdArg: ".." },
        { sub: "sub/deep", rel: "./git", decoy: "./git", cdArg: "../.." },
        { sub: "sub", rel: "./my tools/git", decoy: "./my", cdArg: ".." },
      ]) {
        for (const envMode of LINUX_LOADER ? ["no-proc", "emulated"] : ["no-proc"]) {
          const f = fixture(t);
          const realGit = f.ok(["sh", "-c", "command -v git"]);
          const subDir = join(f.clone, variant.sub);
          const target = join(subDir, variant.rel);
          mkdirSync(dirname(target), { recursive: true });
          writeFileSync(
            join(f.clone, ".git/info/exclude"),
            `${readFileSync(join(f.clone, ".git/info/exclude"), "utf8")}sub/\ngit\nmy\n`,
          );
          if (kind === "copy") {
            copyFileSync(realGit, target);
            chmodSync(target, 0o755);
          } else {
            symlinkSync(realGit, target);
          }
          installDecoy(f, join(f.clone, variant.decoy), "binary");
          let invoke;
          let runEnv = {};
          if (envMode === "no-proc") {
            invoke = `cd "${variant.sub}" && ${call}"${variant.rel}" -C "${variant.cdArg}" push -q mirror main`;
            runEnv = { GDA_HOOK_NO_PROC: "1" };
          } else {
            const emul = join(f.base, "emul", "qemu-aarch64");
            mkdirSync(dirname(emul), { recursive: true });
            copyFileSync(LINUX_LOADER, emul);
            chmodSync(emul, 0o755);
            invoke = `cd "${variant.sub}" && ${call}"${emul}" "${variant.rel}" -C "${variant.cdArg}" push -q mirror main`;
          }
          f.hook(
            f.hooks,
            "pre-push",
            `echo "pre-push $1" >>"$HOOK_LOG"
[ "$1" != "$REJECT" ] || exit 7
[ "$1" = mirror ] || { ${invoke}; }`,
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
            f.run(push, { ...runEnv, REJECT: "mirror" }).status,
            0,
            `${kind} ${variant.rel} -C ${variant.cdArg} (${envMode}, ${call || "child"}) skipped mirror pre-push`,
          );
          assert.equal(f.remoteHead(), beforeOrigin);
          assert.equal(mirrorHead(), beforeMirror);
          assert.deepEqual(f.calls("pre-push"), ["pre-push origin", "pre-push mirror"]);

          rmSync(f.log, { force: true });
          f.ok(push, { ...runEnv, REJECT: "" });
          assert.equal(f.remoteHead(), head);
          assert.equal(mirrorHead(), head);
          assert.deepEqual(f.calls("pre-push"), ["pre-push origin", "pre-push mirror"]);
        }
      }
    }
  });
}

test("no-/proc relative compiled callback with -C arg does not loop", (t) => {
  if (!CC) return;
  for (const name of ["git", "git-push"]) {
    const f = fixture(t);
    const subDir = join(f.clone, "sub");
    const relDir = join(subDir, "h");
    mkdirSync(relDir, { recursive: true });
    writeFileSync(
      join(f.clone, ".git/info/exclude"),
      `${readFileSync(join(f.clone, ".git/info/exclude"), "utf8")}sub/\n`,
    );
    const src = join(f.base, "cb.c");
    writeFileSync(
      src,
      `#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/wait.h>
#include <unistd.h>
int main(void) {
  FILE *fp = popen("git rev-parse --path-format=absolute --git-path hooks", "r");
  if (!fp) return 91;
  char dir[4096];
  if (!fgets(dir, sizeof(dir), fp)) return 92;
  pclose(fp);
  size_t len = strlen(dir);
  while (len > 0 && (dir[len - 1] == '\\n' || dir[len - 1] == '\\r')) dir[--len] = '\\0';
  char hook[4128];
  snprintf(hook, sizeof(hook), "%s/pre-push", dir);
  pid_t pid = fork();
  if (pid == 0) {
    execl(hook, hook, "origin", "x", (char *)NULL);
    _exit(93);
  }
  int st = 0;
  if (pid < 0 || waitpid(pid, &st, 0) < 0) return 94;
  return WIFEXITED(st) ? WEXITSTATUS(st) : 95;
}
`,
    );
    const helper = join(relDir, name);
    f.ok([CC, "-O2", "-o", helper, src]);
    f.hook(
      f.hooks,
      "pre-push",
      `${f.record("pre-push")}
[ "$(grep -c ^pre-push "$HOOK_LOG")" -lt 5 ] || exit 9
cd sub && exec "./h/${name}" -C foo`,
    );
    f.git("config", "--global", "core.hooksPath", f.hooks);
    f.ok(MAKE);
    f.git("commit", "-q", "--allow-empty", "-m", "next");
    const head = f.git("rev-parse", "HEAD");
    rmSync(f.log, { force: true });
    f.ok(["git", "push", "-q", "origin", "main"], { GDA_HOOK_NO_PROC: "1" });
    assert.equal(f.remoteHead(), head);
    assert.equal(f.calls("pre-push").length, 1);
  }
});

test("no-/proc callback whose path extends a real git binary prefix does not loop", (t) => {
  for (const style of ["absolute", "relative"]) {
    const f = fixture(t);
    const realGit = f.ok(["sh", "-c", "command -v git"]);
    const shBin = f.ok(["sh", "-c", "command -v sh"]);
    const binDir = style === "absolute" ? join(f.base, "prefix-bin") : join(f.clone, "prefix-bin");
    mkdirSync(binDir, { recursive: true });
    if (style === "relative") {
      writeFileSync(
        join(f.clone, ".git/info/exclude"),
        `${readFileSync(join(f.clone, ".git/info/exclude"), "utf8")}prefix-bin/\n`,
      );
    }
    copyFileSync(realGit, join(binDir, "git"));
    chmodSync(join(binDir, "git"), 0o755);
    const colliding = join(binDir, "git callback");
    copyFileSync(shBin, colliding);
    chmodSync(colliding, 0o755);
    const invoke = style === "absolute" ? colliding : "./prefix-bin/git callback";
    f.hook(
      f.hooks,
      "pre-push",
      `${f.record("pre-push")}
[ "$(grep -c ^pre-push "$HOOK_LOG")" -lt 5 ] || exit 9
exec "${invoke}" -c '
[ "$(grep -c ^pre-push "$HOOK_LOG")" -lt 5 ] || exit 9
"$(git rev-parse --git-path hooks)/pre-push" "$@"
' -- "$@"`,
    );
    f.git("config", "--global", "core.hooksPath", f.hooks);
    f.ok(MAKE);
    f.git("commit", "-q", "--allow-empty", "-m", "next");
    const head = f.git("rev-parse", "HEAD");
    rmSync(f.log, { force: true });
    f.ok(["git", "push", "-q", "origin", "main"], { GDA_HOOK_NO_PROC: "1" });
    assert.equal(f.remoteHead(), head);
    assert.equal(f.calls("pre-push").length, 1);
  }
});

test("qemu -chroot value option does not mask the guest git command in cmdline parsing", (t) => {
  const f = fixture(t);
  const realGit = f.ok(["sh", "-c", "command -v git"]);
  const shBin = f.ok(["sh", "-c", "command -v sh"]);
  const probe = join(f.base, "probe-chroot.sh");
  const dispatchSrc = readFileSync(join(f.clone, "scripts/git-hooks/dispatch"), "utf8");
  const funcs = dispatchSrc.slice(0, dispatchSrc.indexOf("if ! called_back;"));
  const fakeCmdline = join(f.base, "cmdline");
  const fakeComm = join(f.base, "comm");
  mkdirSync(join(f.clone, "sub"), { recursive: true });
  copyFileSync(realGit, join(f.clone, "sub/git"));
  chmodSync(join(f.clone, "sub/git"), 0o755);
  installDecoy(f, join(f.clone, "git"), "binary");
  writeFileSync(
    probe,
    `#!/usr/bin/env bash
set -euo pipefail
${funcs
  .replaceAll('"/proc/$pid/cmdline"', `"${fakeCmdline}"`)
  .replaceAll("/proc/$pid/cmdline", fakeCmdline)
  .replaceAll('"/proc/$pid/comm"', `"${fakeComm}"`)
  .replaceAll("/proc/$pid/comm", fakeComm)}
exec_path=$(git --exec-path)
git_bins=("${realGit}" "$exec_path/git")
top="${f.clone}"
cd "$top"
printf 'git\\n' >"${fakeComm}"
printf '%s\\0' /usr/bin/qemu-aarch64 -chroot /tmp/sysroot "${realGit}" push -q mirror main >"${fakeCmdline}"
is_git_cmdline $$ || { echo "missed git after -chroot" >&2; exit 1; }
printf 'sh\\n' >"${fakeComm}"
printf '%s\\0' /usr/bin/qemu-aarch64 -chroot /tmp/sysroot "${shBin}" /tmp/helper >"${fakeCmdline}"
if is_git_cmdline $$; then echo "false positive on helper after -chroot" >&2; exit 1; fi
printf 'git\\n' >"${fakeComm}"
printf '%s\\0' /usr/bin/qemu-aarch64 ./git ./git -C .. push -q mirror main >"${fakeCmdline}"
is_git_cmdline $$ || { echo "missed git with binfmt_misc preserved argv0" >&2; exit 1; }
`,
  );
  chmodSync(probe, 0o755);
  f.ok(["bash", probe]);
});

test("debian aarch64-binfmt-P OPF cmdline and mapped guest binary identify git pushes without looping callbacks", (t) => {
  const f = fixture(t);
  const realGit = f.ok(["sh", "-c", "command -v git"]);
  const shBin = f.ok(["sh", "-c", "command -v sh"]);
  const subDeep = join(f.clone, "sub/b/c/d");
  const sub2 = join(f.clone, "sub2");
  mkdirSync(subDeep, { recursive: true });
  mkdirSync(sub2, { recursive: true });
  const deepGit = join(subDeep, "git");
  copyFileSync(realGit, deepGit);
  chmodSync(deepGit, 0o755);
  const sub2Check = join(sub2, "mycheck");
  copyFileSync(realGit, sub2Check);
  chmodSync(sub2Check, 0o755);
  const subCheck = join(f.clone, "sub/mycheck");
  copyFileSync(shBin, subCheck);
  chmodSync(subCheck, 0o755);
  installDecoy(f, join(f.clone, "git"), "binary");

  const probe = join(f.base, "probe-opf.sh");
  const dispatchSrc = readFileSync(join(f.clone, "scripts/git-hooks/dispatch"), "utf8");
  const funcs = dispatchSrc.slice(0, dispatchSrc.indexOf("if ! called_back;"));
  const fakeCmdline = join(f.base, "cmdline");
  const fakeSelfCmd = join(f.base, "self-cmdline");
  const fakeComm = join(f.base, "comm");
  const fakeMaps = join(f.base, "maps");
  const patched = funcs
    .replaceAll('"/proc/$pid/cmdline"', `"${fakeCmdline}"`)
    .replaceAll("/proc/$pid/cmdline", fakeCmdline)
    .replaceAll('"/proc/$$/cmdline"', `"${fakeSelfCmd}"`)
    .replaceAll("/proc/$$/cmdline", fakeSelfCmd)
    .replaceAll('"/proc/$pid/comm"', `"${fakeComm}"`)
    .replaceAll("/proc/$pid/comm", fakeComm)
    .replaceAll("/proc/$$/exe", "/")
    .replaceAll('"/proc/$pid/maps"', `"${fakeMaps}"`)
    .replaceAll("/proc/$pid/maps", fakeMaps);

  writeFileSync(
    probe,
    `#!/usr/bin/env bash
set -euo pipefail
${patched}
exec_path=$(git --exec-path)
git_bins=("${realGit}" "$exec_path/git")
top="${f.clone}"
cd "$top"

printf 'git\\n' >"${fakeComm}"
printf '%s\\0' /usr/libexec/qemu-binfmt/aarch64-binfmt-P "${realGit}" git push -q mirror main >"${fakeCmdline}"
is_git_cmdline $$ || { echo "missed plain git under debian aarch64-binfmt-P" >&2; exit 1; }

printf 'git\\n' >"${fakeComm}"
printf '%s\\0' /usr/libexec/qemu-binfmt/aarch64-binfmt-P ./git ./git -C ../../../.. push -q mirror main >"${fakeCmdline}"
is_git_cmdline $$ || { echo "missed X2 deep -C git under debian aarch64-binfmt-P" >&2; exit 1; }

printf 'mycheck\\n' >"${fakeComm}"
printf '%s\\0' /usr/libexec/qemu-binfmt/aarch64-binfmt-P ./mycheck ./mycheck -C .. origin url >"${fakeCmdline}"
if is_git_cmdline $$; then echo "false positive on mycheck under debian aarch64-binfmt-P" >&2; exit 1; fi

printf 'mycheck\\n' >"${fakeComm}"
printf '%s\\0' "${subCheck}" "${realGit}" >"${fakeCmdline}"
if is_git_cmdline $$; then echo "false positive on callback with git arg" >&2; exit 1; fi

printf 'git\\n' >"${fakeComm}"
printf '%s\\0' /opt/custom-emu/run /bin/bash >"${fakeSelfCmd}"
printf '%s\\0' /opt/custom-emu/run "${realGit}" git push -q mirror main >"${fakeCmdline}"
is_git_cmdline $$ || { echo "missed git under custom self_a0 wrapper" >&2; exit 1; }

cat >"${fakeMaps}" <<EOF
7f0000000000-7f0000001000 r-xp 00000000 08:01 1 /
7f0000001000-7f0000002000 r--p 00000000 08:01 2 /lib/ld-musl-aarch64.so.1
7f0000002000-7f0000003000 r--p 00000000 08:01 3 ${deepGit}
EOF
is_git_maps $$ || { echo "is_git_maps missed mapped deep git binary" >&2; exit 1; }

cat >"${fakeMaps}" <<EOF
7f0000000000-7f0000001000 r-xp 00000000 08:01 1 /
7f0000001000-7f0000002000 r--p 00000000 08:01 2 /lib/ld-musl-aarch64.so.1
7f0000002000-7f0000003000 r--p 00000000 08:01 3 ${subCheck}
EOF
rc=0
is_git_maps $$ || rc=$?
[[ $rc -eq 1 ]] || { echo "is_git_maps expected authoritative 1 on callback, got $rc" >&2; exit 1; }

cat >"${fakeMaps}" <<EOF
7f0000000000-7f0000001000 r-xp 00000000 08:01 1 /
7f0000001000-7f0000002000 r--p 00000000 08:01 2 /lib/ld-musl-aarch64.so.1
EOF
rc=0
is_git_maps $$ || rc=$?
[[ $rc -eq 2 ]] || { echo "is_git_maps expected inconclusive 2 without guest binary, got $rc" >&2; exit 1; }
`,
  );
  chmodSync(probe, 0o755);
  f.ok(["bash", probe]);
});

test("no-/proc -C spellings, leading global flags, deep subdirs, special dirs, and spaces survive decoys without looping callbacks", (t) => {
  const f = fixture(t);
  const realGit = f.ok(["sh", "-c", "command -v git"]);
  const shBin = f.ok(["sh", "-c", "command -v sh"]);
  writeFileSync(
    join(f.clone, ".git/info/exclude"),
    `${readFileSync(join(f.clone, ".git/info/exclude"), "utf8")}sub/\nsub2/\n.sub/\n..sub/\ntools/\n/git\n/my\n`,
  );
  mkdirSync(join(f.clone, "sub2"), { recursive: true });
  installDecoy(f, join(f.clone, "git"), "binary");
  installDecoy(f, join(f.clone, "my"), "binary");
  installDecoy(f, join(f.clone, "tools/git"), "binary");
  const mirror = join(f.base, "mirror.git");
  f.git("init", "-q", "--bare", mirror);
  f.git("remote", "add", "mirror", mirror);
  f.git("push", "-q", "--no-verify", "mirror", "main");
  f.git("config", "--global", "core.hooksPath", f.hooks);
  f.hook(f.hooks, "pre-push", f.record("pre-push"));
  f.ok(MAKE);
  const mirrorHead = () => f.ok(["git", "rev-parse", "main"], { cwd: mirror });

  const variants = [
    ["-C ./..", "sub", "./git", "-C ./.."],
    ["-c k=v -C ..", "sub", "./git", "-c a.b=c -C .."],
    ["--no-pager -C ..", "sub", "./git", "--no-pager -C .."],
    ["--git-dir=../.git", "sub", "./git", "--git-dir=../.git --work-tree=.."],
    ["-C ../sub2", "sub", "./git", "-C ../sub2"],
    ["depth 2 to 1", "sub/b", "./git", "-C .."],
    ["depth 4", "sub/b/c/d", "./git", "-C ../../../.."],
    ["folder ..sub", "..sub", "./git", "-C .."],
    ["hidden depth 3", ".sub/b/c", "./git", "-C ../../.."],
    ["spaces depth 3", "sub/b/c", "./my tools/git", "-C ../../.."],
  ];

  for (const [, dir, rel] of variants) {
    const dest = join(f.clone, dir, rel);
    mkdirSync(dirname(dest), { recursive: true });
    if (!existsSync(dest)) {
      copyFileSync(realGit, dest);
      chmodSync(dest, 0o755);
    }
  }

  for (const call of ["exec ", ""]) {
    for (const [label, dir, rel, args] of variants) {
      f.hook(
        f.hooks,
        "pre-push",
        `echo "pre-push $1" >>"$HOOK_LOG"
[ "$1" != "$REJECT" ] || exit 7
[ "$1" = mirror ] || { cd "${f.clone}/${dir}" && ${call}"${rel}" ${args} push -q mirror main; }`,
      );
      f.git("commit", "-q", "--allow-empty", "--no-verify", "-m", label);
      const beforeOrigin = f.remoteHead();
      const beforeMirror = mirrorHead();
      const head = f.git("rev-parse", "HEAD");
      const push = ["git", "push", "-q", "origin", "main"];

      rmSync(f.log, { force: true });
      assert.notEqual(
        f.run(push, { GDA_HOOK_NO_PROC: "1", REJECT: "mirror" }).status,
        0,
        `${label} (${call || "child"}) skipped mirror pre-push`,
      );
      assert.equal(f.remoteHead(), beforeOrigin);
      assert.equal(mirrorHead(), beforeMirror);
      assert.deepEqual(f.calls("pre-push"), ["pre-push origin", "pre-push mirror"]);

      rmSync(f.log, { force: true });
      f.ok(push, { GDA_HOOK_NO_PROC: "1", REJECT: "" });
      assert.equal(f.remoteHead(), head);
      assert.equal(mirrorHead(), head);
      assert.deepEqual(f.calls("pre-push"), ["pre-push origin", "pre-push mirror"]);
    }
  }

  for (const name of ["git", "mycheck"]) {
    const subCb = join(f.clone, "sub/cb", name);
    mkdirSync(dirname(subCb), { recursive: true });
    copyFileSync(shBin, subCb);
    chmodSync(subCb, 0o755);
    const otherGit = join(f.clone, "sub2", name);
    copyFileSync(realGit, otherGit);
    chmodSync(otherGit, 0o755);
    f.hook(
      f.hooks,
      "pre-push",
      `${f.record("pre-push")}
[ "$(grep -c ^pre-push "$HOOK_LOG")" -lt 5 ] || exit 9
cd "${f.clone}/sub/cb" && exec "./${name}" -c '
[ "$(grep -c ^pre-push "$HOOK_LOG")" -lt 5 ] || exit 9
"$(git rev-parse --git-path hooks)/pre-push" "$@"
' -- -C .. "$@"`,
    );
    f.git("commit", "-q", "--allow-empty", "--no-verify", "-m", `cb-${name}`);
    const head = f.git("rev-parse", "HEAD");
    rmSync(f.log, { force: true });
    f.ok(["git", "push", "-q", "origin", "main"], { GDA_HOOK_NO_PROC: "1" });
    assert.equal(f.remoteHead(), head);
    assert.equal(f.calls("pre-push").length, 1);
  }
});

test("no-/proc relative ./git with spaced -C/-c args or bare subfolder -C survives clone-root decoy", async (t) => {
  const f = fixture(t);
  const realGit = findRealGit(f);
  mkdirSync(join(f.clone, "sub/deeper"), { recursive: true });
  mkdirSync(join(f.clone, "my dir"), { recursive: true });
  writeFileSync(
    join(f.clone, ".git/info/exclude"),
    `${readFileSync(join(f.clone, ".git/info/exclude"), "utf8")}sub/\nmy dir/\n/git\n`,
  );
  const subGit = join(f.clone, "sub/git");
  copyFileSync(realGit, subGit);
  chmodSync(subGit, 0o755);
  installDecoy(f, join(f.clone, "git"), "binary");
  const mirror = join(f.base, "mirror.git");
  f.git("init", "-q", "--bare", mirror);
  f.git("remote", "add", "mirror", mirror);
  f.git("push", "-q", "--no-verify", "mirror", "main");
  f.git("config", "--global", "core.hooksPath", f.hooks);
  f.hook(f.hooks, "pre-push", f.record("pre-push"));
  f.ok(MAKE);
  const mirrorHead = () => f.ok(["git", "rev-parse", "main"], { cwd: mirror });

  const cases = [
    ["-C path with space", '-C "../my dir"'],
    ["-c value with space", '-c "user.name=A B" -C ..'],
    ["-C bare subfolder", "-C deeper"],
  ];
  for (const [label, args] of cases) {
    for (const call of ["exec ", ""]) {
      await t.test(`${label} (${call ? "exec" : "child"})`, () => {
        f.hook(
          f.hooks,
          "pre-push",
          `echo "pre-push $1" >>"$HOOK_LOG"
[ "$1" != "$REJECT" ] || exit 7
[ "$1" = mirror ] || { cd "${f.clone}/sub" && ${call}./git ${args} push -q mirror main; }`,
        );
        const beforeOrigin = f.remoteHead();
        const beforeMirror = mirrorHead();
        const mode = call ? "exec" : "child";
        f.git("commit", "-q", "--allow-empty", "--no-verify", "-m", `${label}-${mode}`);
        const head = f.git("rev-parse", "HEAD");
        const push = ["git", "push", "-q", "origin", "main"];

        rmSync(f.log, { force: true });
        assert.notEqual(
          f.run(push, { GDA_HOOK_NO_PROC: "1", REJECT: "mirror" }).status,
          0,
          `${label} (${mode}) skipped mirror pre-push`,
        );
        assert.equal(f.remoteHead(), beforeOrigin);
        assert.equal(mirrorHead(), beforeMirror);
        assert.deepEqual(f.calls("pre-push"), ["pre-push origin", "pre-push mirror"]);

        rmSync(f.log, { force: true });
        f.ok(push, { GDA_HOOK_NO_PROC: "1", REJECT: "" });
        assert.equal(f.remoteHead(), head);
        assert.equal(mirrorHead(), head);
        assert.deepEqual(f.calls("pre-push"), ["pre-push origin", "pre-push mirror"]);
      });
    }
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
