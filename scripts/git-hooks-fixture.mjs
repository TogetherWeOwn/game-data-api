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
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const source = fileURLToPath(new URL("..", import.meta.url));

export const GOOD = "export const example = { value: 1 };\n";

export const BAD = "export const example={value:1}\n";

export const MAKE = ["make", "setup"];

export const INSTALLED = ".git/gda-setup-hooks";

export const T3 = ["bash", "scripts/setup-worktree.sh"];

const FIXTURE_FILES = [
  ".gitattributes",
  ".githooks",
  ".gitignore",
  ".oxfmtrc.json",
  "Makefile",
  "eslint.config.mjs",
  "package.json",
  "scripts/git-hooks",
  "scripts/install-git-hooks.sh",
  "scripts/lint-workflows.sh",
  "scripts/provider-reads.mjs",
  "scripts/setup-worktree.sh",
];

let templateDir;

function getTemplate() {
  if (templateDir) return templateDir;
  const dir = mkdtempSync(join(tmpdir(), "gda-hooks-tpl-"));
  process.on("exit", () => rmSync(dir, { recursive: true, force: true }));
  const clone = join(dir, "clone");
  const remote = join(dir, "remote.git");
  const globalConfig = join(dir, "gitconfig");
  mkdirSync(clone);
  writeFileSync(globalConfig, "[user]\n\tname = Test\n\temail = test@example.invalid\n");
  for (const path of FIXTURE_FILES) {
    mkdirSync(dirname(join(clone, path)), { recursive: true });
    cpSync(join(source, path), join(clone, path), { recursive: true, verbatimSymlinks: true });
  }
  writeFileSync(join(clone, "scripts/provider-defaults.json"), "{}\n");
  symlinkSync(join(source, "node_modules"), join(clone, "node_modules"));
  const tplEnv = {
    PATH: process.env.PATH,
    HOME: dir,
    TMPDIR: dir,
    GIT_CONFIG_GLOBAL: globalConfig,
    GIT_CONFIG_NOSYSTEM: "1",
  };
  const git = (...args) => {
    const res = spawnSync("git", args, { cwd: clone, env: tplEnv, encoding: "utf8" });
    assert.equal(res.status, 0, `git ${args.join(" ")}\n${res.stdout}${res.stderr}`);
  };
  git("init", "-q", "-b", "main");
  writeFileSync(join(clone, ".git/info/exclude"), "node_modules\n");
  git("add", ".");
  git("commit", "-qm", "base");
  git("init", "-q", "--bare", remote);
  git("remote", "add", "origin", remote);
  git("push", "-q", "origin", "main");
  templateDir = dir;
  return dir;
}

export function fixture(t) {
  const tpl = getTemplate();
  const base = mkdtempSync(join(tmpdir(), "gda-hooks-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const clone = join(base, "clone");
  const remote = join(base, "remote.git");
  const hooks = join(base, "global hooks");
  const log = join(base, "log");
  const globalConfig = join(base, "gitconfig");
  const bin = join(base, "bin");
  for (const dir of [hooks, bin]) mkdirSync(dir);
  cpSync(join(tpl, "clone"), clone, { recursive: true, verbatimSymlinks: true });
  cpSync(join(tpl, "remote.git"), remote, { recursive: true, verbatimSymlinks: true });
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
      timeout: 45_000,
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

  git("remote", "set-url", "origin", remote);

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

export const edit = (file, line) => {
  const lines = readFileSync(file, "utf8").split("\n");
  lines.splice(2, 0, line);
  writeFileSync(file, lines.join("\n"));
  return readFileSync(file, "utf8");
};

export function edited(t) {
  const f = fixture(t);
  for (const name of ["pre-commit", "pre-push"]) f.hook(f.hooks, name, f.record(name));
  f.git("config", "--global", "core.hooksPath", f.hooks);
  f.ok(MAKE);
  return { ...f, installed: () => f.git("rev-parse", "--git-path", "hooks") };
}

export const CUSTOM = `{ echo "custom $*"; } >>"$HOOK_LOG"; [ "$REJECT" != custom ] || exit 7`;

export function customize(f, kind) {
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

// Some small Linux images have no ps, or one that rejects these options.
export function limitPs(f, ps) {
  const bin = join(f.base, "bin");
  if (ps === "a failing") f.hook(bin, "ps", "exit 1");
  if (ps !== "no") return;
  for (const dir of process.env.PATH.split(":").filter(existsSync)) {
    for (const name of readdirSync(dir)) {
      if (name !== "ps" && !existsSync(join(bin, name))) {
        rmSync(join(bin, name), { force: true });
        symlinkSync(join(dir, name), join(bin, name));
      }
    }
  }
  f.env.PATH = bin;
}

export function retiredDispatcher(f, previous) {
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
