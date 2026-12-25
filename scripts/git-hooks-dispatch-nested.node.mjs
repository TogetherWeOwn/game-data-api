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
