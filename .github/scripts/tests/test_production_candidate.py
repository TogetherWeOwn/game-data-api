import json
import subprocess
import unittest

from production_candidate import ProductionCandidate, pinned_release


OLD = "a" * 40
CURRENT = "b" * 40
NEWER = "c" * 40
REPO = "repos/TogetherWeOwn/game-data-api"
RUNS = f"{REPO}/actions/runs"
CI_RUNS = f"{REPO}/actions/workflows/ci.yml/runs"


def job(name, status, conclusion=None, steps=(), attempt=1):
    return {"name": name, "status": status, "conclusion": conclusion, "steps": list(steps), "run_attempt": attempt}


def staged():
    return job("staging", "completed", "success", [
        {"name": "Apply staging migrations and deploy", "conclusion": "success"},
    ])


class Fixture:
    def __init__(self):
        self.main = CURRENT
        self.runs = {}
        self.jobs = {}
        self.cancelled = []
        self.attempt_jobs = []
        self.on_read = {}
        self.on_jobs = {}
        self.compare = {}

    def add_run(self, run_id, sha, status, *jobs):
        self.runs[run_id] = {"id": run_id, "head_sha": sha, "status": status, "run_attempt": 1}
        self.jobs[run_id] = list(jobs)

    def __call__(self, *args):
        endpoint = args[-1]
        if endpoint == f"{REPO}/git/ref/heads/main":
            return json.dumps({"object": {"sha": self.main}})
        if endpoint.startswith(f"{CI_RUNS}?branch=main&event=push&status="):
            status = endpoint.split("status=")[1].split("&")[0]
            return json.dumps([{"workflow_runs": [run for run in self.runs.values() if run["status"] == status]}])
        if endpoint.startswith(f"{REPO}/compare/"):
            old_sha, new_sha = endpoint.rsplit("/", 1)[-1].split("...")
            if (old_sha, new_sha) in self.compare:
                return json.dumps({"status": self.compare[(old_sha, new_sha)]})
            return json.dumps({"status": "ahead" if old_sha == OLD else "behind"})
        if endpoint == f"{RUNS}/20/jobs?filter=all&per_page=100":
            return json.dumps([{"jobs": self.attempt_jobs}])
        run_id = int(endpoint.removeprefix(f"{RUNS}/").split("/")[0])
        if endpoint.endswith("/cancel"):
            self.cancelled.append(run_id)
            self.runs[run_id]["status"] = "completed"
            return ""
        if endpoint.endswith("/jobs?per_page=100"):
            response = json.dumps([{"jobs": self.jobs[run_id]}])
            if run_id in self.on_jobs:
                self.on_jobs.pop(run_id)()
            return response
        if run_id in self.on_read:
            self.on_read.pop(run_id)()
        return json.dumps(self.runs[run_id])


class ProductionCandidateTests(unittest.TestCase):
    def setUp(self):
        self.api = Fixture()
        self.candidate = ProductionCandidate(REPO.removeprefix("repos/"), CURRENT, 20, 1, self.api)

    def test_old_verify_finishing_after_main_moves_cannot_open_production(self):
        self.api.main = NEWER
        self.api.add_run(10, OLD, "waiting", job("production", "waiting"))
        self.assertEqual(self.candidate.plan(retire=True), {})
        self.assertEqual(self.api.cancelled, [])

    def test_superseded_approval_cannot_report_a_successful_deployment(self):
        self.api.main = NEWER
        with self.assertRaisesRegex(SystemExit, "superseded this approved production release"):
            self.candidate.plan()

    def test_current_staged_run_retires_waiters_but_keeps_deploys_in_progress(self):
        self.api.add_run(10, OLD, "waiting", staged(), job("production", "waiting"))
        self.api.add_run(11, OLD, "pending", staged(), job("production", "pending"))
        self.api.add_run(12, OLD, "in_progress", staged())  # Production has yet to materialize.
        self.api.add_run(13, OLD, "in_progress", job("staging", "in_progress"))
        self.api.add_run(14, OLD, "in_progress", staged(), job("production", "in_progress"))
        self.api.add_run(15, NEWER, "waiting", staged(), job("production", "waiting"))
        self.api.add_run(20, CURRENT, "in_progress", staged())
        self.assertEqual(self.candidate.plan(retire=True), {"deploy": "true"})
        self.assertEqual(self.api.cancelled, [11, 10, 12])
        self.assertEqual(self.candidate.plan(), {"deploy": "true"})  # Still current after approval.

    def test_rechecks_approval_and_attempt_before_cancelling(self):
        self.api.add_run(10, OLD, "waiting", staged(), job("production", "waiting"))
        self.api.add_run(11, OLD, "waiting", staged(), job("production", "waiting"))
        self.api.on_read[10] = lambda: self.api.jobs[10].append(job("production", "in_progress"))
        self.api.on_read[11] = lambda: self.api.runs[11].update(run_attempt=2)
        self.assertEqual(self.candidate.plan(retire=True), {"deploy": "true"})
        self.assertEqual(self.api.cancelled, [])

    def test_run_becoming_a_production_waiter_during_scan_is_rechecked(self):
        self.api.add_run(10, OLD, "queued", job("staging", "queued"))

        def finish_staging():
            self.api.runs[10]["status"] = "waiting"
            self.api.jobs[10] = [staged(), job("production", "waiting")]

        self.api.on_jobs[10] = finish_staging
        self.assertEqual(self.candidate.plan(retire=True), {"deploy": "true"})
        self.assertEqual(self.api.cancelled, [10])

    def test_main_moving_during_cleanup_prevents_production_approval(self):
        self.api.add_run(10, OLD, "waiting", staged(), job("production", "waiting"))
        self.api.on_read[10] = lambda: setattr(self.api, "main", NEWER)
        self.assertEqual(self.candidate.plan(retire=True), {})

    def test_completed_production_is_not_deployed_again_on_rerun(self):
        self.candidate.attempt = 2
        self.api.attempt_jobs = [job("production", "completed", "success", [
            {"name": "Verify the SDK published to production", "conclusion": "success"},
        ])]
        for retire in (True, False):
            with self.subTest(retire=retire):
                with self.assertRaisesRegex(SystemExit, "Merge a new main commit"):
                    self.candidate.plan(retire=retire)

    def test_failed_smoke_resumes_against_the_existing_deployment(self):
        self.candidate.attempt = 3
        self.api.attempt_jobs = [
            job("production", "completed", "failure", [
                {"name": "Apply production migrations and deploy", "conclusion": "success"},
            ]),
            job("production", "completed", "failure", [
                {"name": "Apply production migrations and deploy", "conclusion": "skipped"},
            ], attempt=2),
        ]
        self.assertEqual(self.candidate.plan(), {"deploy": "true", "resume_deploy_id": "20.1"})

    def test_failed_release_can_be_retried(self):
        self.candidate.attempt = 2
        self.api.attempt_jobs = [job("production", "completed", "failure", [
            {"name": "Apply production migrations and deploy", "conclusion": "failure"},
        ])]
        self.assertEqual(self.candidate.plan(retire=True), {"deploy": "true"})

    def test_main_lookup_failure_never_admits_a_release(self):
        def unavailable(*args):
            raise subprocess.CalledProcessError(1, ["gh", "api", *args])

        self.candidate.api = unavailable
        with self.assertRaises(subprocess.CalledProcessError):
            self.candidate.plan(retire=True)

class PinnedReleaseTests(unittest.TestCase):
    def setUp(self):
        self.api = Fixture()
        self.api.main = NEWER
        self.api.compare[(CURRENT, "main")] = "ahead"
        self.api.compare[(OLD, CURRENT)] = "ahead"
        self.api.compare[("d" * 40, CURRENT)] = "ahead"

    def candidate(self, pinned=CURRENT, live="d" * 40):
        return ProductionCandidate(REPO.removeprefix("repos/"), CURRENT, 20, 1, self.api,
                                   pinned=pinned, production_url="https://prod.example", live=lambda url: live)

    def test_pinned_release_ships_while_main_moves_on(self):
        self.assertEqual(self.candidate().plan(), {"deploy": "true"})

    def test_unpinned_older_release_is_still_refused(self):
        with self.assertRaisesRegex(SystemExit, "superseded"):
            self.candidate(pinned="").plan()
        with self.assertRaisesRegex(SystemExit, "superseded"):
            self.candidate(pinned=OLD).plan()

    def test_pin_is_refused_when_main_does_not_contain_it(self):
        self.api.compare[(CURRENT, "main")] = "diverged"
        with self.assertRaisesRegex(SystemExit, "superseded"):
            self.candidate().plan()

    def test_pin_is_refused_when_production_is_already_ahead(self):
        self.api.compare[("d" * 40, CURRENT)] = "behind"
        with self.assertRaisesRegex(SystemExit, "superseded"):
            self.candidate().plan()

    def test_pin_is_refused_when_the_live_commit_is_unreadable(self):
        def broken(url):
            raise OSError("down")
        with self.assertRaisesRegex(SystemExit, "superseded"):
            ProductionCandidate(REPO.removeprefix("repos/"), CURRENT, 20, 1, self.api, pinned=CURRENT, live=broken).plan()

    def test_candidate_job_admits_the_pin_without_reading_production(self):
        def broken(url):
            raise AssertionError("candidate job must not read production")
        candidate = ProductionCandidate(REPO.removeprefix("repos/"), CURRENT, 20, 1, self.api, pinned=CURRENT, live=broken)
        self.assertEqual(candidate.plan(retire=True), {"deploy": "true"})

    def test_a_newer_candidate_does_not_cancel_the_pinned_waiting_run(self):
        self.api.add_run(10, OLD, "waiting", job("production", "waiting"))
        self.api.add_run(11, CURRENT, "waiting", job("production", "waiting"))
        self.api.main = NEWER
        newer = ProductionCandidate(REPO.removeprefix("repos/"), NEWER, 21, 1, self.api, pinned=CURRENT)
        self.api.compare[(CURRENT, NEWER)] = "ahead"
        self.api.compare[(OLD, NEWER)] = "ahead"
        newer.plan(retire=True)
        self.assertEqual(self.api.cancelled, [10])


class PinnedTagTests(unittest.TestCase):
    TAG = "repos/TogetherWeOwn/game-data-api/git/ref/tags/production-release"

    def test_reads_the_lightweight_tag(self):
        api = lambda *args: json.dumps({"object": {"sha": CURRENT, "type": "commit"}}) if args[-1] == self.TAG else ""
        self.assertEqual(pinned_release("TogetherWeOwn/game-data-api", api), CURRENT)

    def test_no_tag_means_nothing_is_pinned(self):
        def api(*args):
            raise subprocess.CalledProcessError(1, "gh")
        self.assertEqual(pinned_release("TogetherWeOwn/game-data-api", api), "")

    def test_an_annotated_tag_object_never_matches_a_commit(self):
        api = lambda *args: json.dumps({"object": {"sha": NEWER, "type": "tag"}})
        candidate = ProductionCandidate(REPO.removeprefix("repos/"), CURRENT, 20, 1, Fixture(),
                                        pinned=pinned_release("TogetherWeOwn/game-data-api", api))
        self.assertNotEqual(candidate.pinned, CURRENT)

    def test_a_malformed_tag_target_pins_nothing(self):
        api = lambda *args: json.dumps({"object": {"sha": "not-a-sha"}})
        self.assertEqual(pinned_release("TogetherWeOwn/game-data-api", api), "")


if __name__ == "__main__":
    unittest.main()
