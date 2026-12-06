"""Admit the current staged main push to the protected production job."""

import json
import os
import re
import subprocess
import sys
import urllib.request


UNSTARTED = {"requested", "queued", "pending", "waiting"}
ACTIVE = ("requested", "queued", "pending", "waiting", "in_progress")


def github(*args):
    return subprocess.check_output(["gh", "api", *args], text=True)


def pinned_release(repository, api=github):
    """The reviewed SHA the release owner pinned with a lightweight `production-release` tag.
    Read at run time, so a pin set after the run was created still counts."""
    try:
        sha = json.loads(api(f"repos/{repository}/git/ref/tags/production-release"))["object"]["sha"]
    except Exception:  # noqa: BLE001 - no tag, or an unreadable one, means nothing is pinned
        return ""
    return sha if re.fullmatch(r"[0-9a-f]{40}", sha) else ""


def live_commit(production_url):
    with urllib.request.urlopen(f"{production_url.rstrip('/')}/v1/health", timeout=20) as response:
        return json.load(response)["commit"]


class ProductionCandidate:
    def __init__(self, repository, sha, run_id, attempt, api=github, pinned="", production_url="", live=live_commit):
        self.repo = f"repos/{repository}"
        self.runs = f"{self.repo}/actions/runs"
        self.ci_runs = f"{self.repo}/actions/workflows/ci.yml/runs"
        self.sha = sha
        self.run_id = run_id
        self.attempt = attempt
        self.api = api
        # The release owner pins one reviewed SHA (lightweight tag
        # production-release). A pinned run may ship while main moves on.
        self.pinned = pinned
        self.production_url = production_url
        self.live = live

    def get(self, endpoint):
        return json.loads(self.api(endpoint))

    def pages(self, endpoint, key):
        for page in json.loads(self.api("--paginate", "--slurp", endpoint)):
            yield from page[key]

    def on_main(self):
        return self.get(f"{self.repo}/git/ref/heads/main")["object"]["sha"] == self.sha

    def contained_in_main(self):
        return self.get(f"{self.repo}/compare/{self.sha}...main")["status"] in {"ahead", "identical"}

    def admitted(self, check_live=True):
        """True for main's head, or for the pinned release SHA while main contains it
        and production is not already ahead of it. The candidate job has no production
        environment, so only the approved production job reads the live commit."""
        if self.on_main():
            return True
        if not self.pinned or self.pinned != self.sha or not self.contained_in_main():
            return False
        if not check_live:
            return True
        try:
            live = self.live(self.production_url)
            if not re.fullmatch(r"[0-9a-f]{40}", live or ""):
                return False
            return self.get(f"{self.repo}/compare/{live}...{self.sha}")["status"] in {"ahead", "identical"}
        except Exception:  # noqa: BLE001 - an unreadable live commit must not admit an older release
            return False

    def awaiting_production(self, run_id, attempt):
        jobs = {
            job["name"]: job
            for job in self.pages(f"{self.runs}/{run_id}/attempts/{attempt}/jobs?per_page=100", "jobs")
        }
        if "production" in jobs:
            job = jobs["production"]
            return job["status"] in UNSTARTED and not job["steps"]
        # A run can have finished staging while GitHub is still scheduling its
        # production job. It can already be retired without interrupting staging.
        staging = jobs.get("staging", {})
        return staging.get("conclusion") == "success" and any(
            step["name"] == "Apply staging migrations and deploy" and step["conclusion"] == "success"
            for step in staging.get("steps", [])
        )

    def retire_superseded(self):
        seen = set()
        for status in ACTIVE:
            for run in self.pages(f"{self.ci_runs}?branch=main&event=push&status={status}&per_page=100",
                                  "workflow_runs"):
                run_id, old_sha, attempt = run["id"], run["head_sha"], run["run_attempt"]
                key = (run_id, attempt)
                if key in seen or old_sha == self.sha or (self.pinned and old_sha == self.pinned):
                    continue
                if not self.awaiting_production(run_id, attempt):
                    continue
                seen.add(key)
                # Status lists can change while we read them. An ancestor
                # comparison prevents an older candidate cancelling a newer push.
                if self.get(f"{self.repo}/compare/{old_sha}...{self.sha}")["status"] != "ahead":
                    continue
                latest = self.get(f"{self.runs}/{run_id}")
                if latest["run_attempt"] != attempt or latest["status"] == "completed":
                    continue
                if not self.awaiting_production(run_id, attempt):
                    continue
                try:
                    self.api("-X", "POST", f"{self.runs}/{run_id}/cancel")
                except subprocess.CalledProcessError:
                    # Completion between the last read and cancellation is harmless.
                    if self.get(f"{self.runs}/{run_id}")["status"] != "completed":
                        raise
                print(f"::notice::Production release of {old_sha} superseded by {self.sha} (run {run_id})")

    def previous_deploy(self):
        if self.attempt == 1:
            return False, None
        jobs = [
            job for job in self.pages(f"{self.runs}/{self.run_id}/jobs?filter=all&per_page=100", "jobs")
            if job["name"] == "production" and job["run_attempt"] < self.attempt
        ]
        published_attempts = []
        for job in jobs:
            passed = {step["name"] for step in job["steps"] if step["conclusion"] == "success"}
            if job["conclusion"] == "success" and "Verify the SDK published to production" in passed:
                return True, None
            if "Apply production migrations and deploy" in passed:
                published_attempts.append(job["run_attempt"])
        return False, max(published_attempts, default=None)

    def plan(self, retire=False):
        if not self.admitted(check_live=not retire):
            if not retire:
                # This job already has an environment deployment record.
                # A successful skip would report the old SHA as live.
                sys.exit("::error::A newer main commit superseded this approved production release")
            print("::notice::A newer main commit superseded this production release")
            return {}
        verified, published_attempt = self.previous_deploy()
        if verified:
            sys.exit("::error::This commit already deployed and verified production. "
                     "Merge a new main commit to apply changed production settings.")
        if retire:
            self.retire_superseded()
            if not self.admitted(check_live=False):
                return {}
        if published_attempt:
            deploy_id = f"{self.run_id}.{published_attempt}"
            print(f"::notice::Resuming verification of production deploy {deploy_id}")
            return {"deploy": "true", "resume_deploy_id": deploy_id}
        return {"deploy": "true"}


if __name__ == "__main__":
    mode, = sys.argv[1:]
    if mode not in {"check", "retire"}:
        sys.exit("Usage: production_candidate.py {check|retire}")
    candidate = ProductionCandidate(os.environ["GITHUB_REPOSITORY"], os.environ["GITHUB_SHA"],
                                    int(os.environ["GITHUB_RUN_ID"]), int(os.environ["GITHUB_RUN_ATTEMPT"]),
                                    pinned=pinned_release(os.environ["GITHUB_REPOSITORY"]),
                                    production_url=os.environ.get("PRODUCTION_URL", ""))
    outputs = candidate.plan(retire=mode == "retire")
    with open(os.environ["GITHUB_OUTPUT"], "a", encoding="utf-8") as output:
        for key, value in outputs.items():
            output.write(f"{key}={value}\n")
