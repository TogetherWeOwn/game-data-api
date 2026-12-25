import assert from "node:assert/strict";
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

const LINUX_LOADER = [
  "/lib64/ld-linux-x86-64.so.2",
  "/lib/x86_64-linux-gnu/ld-linux-x86-64.so.2",
  "/lib/ld-linux-aarch64.so.1",
].find((path) => existsSync(path));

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
