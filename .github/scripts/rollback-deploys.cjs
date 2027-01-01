// Read all pages from gh api --paginate --slurp in one pass. A deploy can
// change state between separate status-filtered requests.
const { readFileSync } = require("node:fs");
const { spawnSync } = require("node:child_process");
const { createHash } = require("node:crypto");

function scan(pages) {
  if (!Array.isArray(pages) || !pages.length) throw Error();
  const runs = pages.flatMap((page) => page.workflow_runs);
  if (pages.some((p) => !Array.isArray(p.workflow_runs) || p.total_count !== runs.length))
    throw Error();
  const ids = new Set();
  const completed = [];
  const validRefs = new Set();
  for (const {
    id,
    status,
    conclusion,
    run_attempt: attempt,
    head_branch: ref,
    display_title: title,
  } of runs) {
    if (!Number.isSafeInteger(id) || id < 1 || ids.has(id)) throw Error();
    ids.add(id);
    if (!["completed", "requested", "waiting", "pending", "queued", "in_progress"].includes(status))
      throw Error();
    if (!validRefs.has(ref)) {
      if (
        typeof ref !== "string" ||
        spawnSync("git", ["check-ref-format", "refs/tags/" + ref]).status !== 0
      )
        throw Error();
      validRefs.add(ref);
    }
    if (status === "completed" && (!Number.isSafeInteger(attempt) || attempt < 1)) throw Error();
    // Classify the ref before testing state. A skipped branch is still a branch after it finishes.
    if (title === "Deploy production refs/heads/" + ref) continue;
    if (title !== "Deploy production refs/tags/" + ref && title !== "Deploy production")
      throw Error();
    if (!/^production-/i.test(ref)) continue;
    if (status !== "completed") return "active";
    // Legacy run titles omit the ref type. A skipped run could not have deployed.
    if (conclusion === "skipped") continue;
    // Include reruns of old deploys, even when their run ID stays the same.
    completed.push([id, attempt]);
  }
  completed.sort(([a], [b]) => a - b);
  return createHash("sha256").update(JSON.stringify(completed)).digest("hex");
}

try {
  const snapshot = scan(JSON.parse(readFileSync(0, "utf8")));
  if (snapshot === "active") {
    console.error(
      "::error::Deploy production is active. Wait for it to finish or cancel it, then retry Rollback.",
    );
    process.exitCode = 1;
  } else if (process.argv[2] === "verify" && process.env.PREFLIGHT !== snapshot) {
    console.error(
      "::error::Deploy history changed or preflight is missing. Start a new Rollback run.",
    );
    process.exitCode = 1;
  } else {
    console.log("snapshot=" + snapshot);
  }
} catch {
  console.error(
    "::error::Could not check Deploy production. Check GitHub Actions and retry Rollback.",
  );
  process.exitCode = 1;
}
