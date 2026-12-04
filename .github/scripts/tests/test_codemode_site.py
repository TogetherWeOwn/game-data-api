import datetime as dt
import unittest
from unittest.mock import patch

from codemode_site import NAME, main


class CloudflareFixture:
    def __init__(self, modified):
        self.worker = {"id": NAME, "modified_on": modified.isoformat()}
        self.deleted = []

    def get_all(self, path):
        if path == "workers/scripts":
            other = {"id": "game-data-api-staging"}
            return [other, self.worker] if self.worker else [other]
        if path == f"workers/scripts/{NAME}/secrets" and self.worker:
            return [{"name": "trial-test-secret"}]
        return []

    def delete(self, path):
        self.deleted.append(path)
        if path == f"workers/scripts/{NAME}":
            self.worker = None
        return True, 200, {}


class TrialCleanupTests(unittest.TestCase):
    def run_operation(self, operation, age_hours):
        fixture = CloudflareFixture(dt.datetime.now(dt.timezone.utc) - dt.timedelta(hours=age_hours))
        with (
            patch("sys.argv", ["codemode_site.py", operation]),
            patch.dict("os.environ", {"CLOUDFLARE_API_TOKEN": "test", "CLOUDFLARE_ACCOUNT_ID": "test"}),
            patch("codemode_site.Cloudflare", return_value=fixture),
            patch("codemode_site.Path.is_file", return_value=False),
            patch("builtins.print"),
        ):
            self.assertEqual(main(), 0)
        return fixture.deleted

    def test_explicit_delete_removes_a_fresh_trial_worker_only(self):
        self.assertEqual(self.run_operation("delete", 2), [f"workers/scripts/{NAME}"])

    def test_expiry_removes_a_stale_trial_worker_only(self):
        self.assertEqual(self.run_operation("expire", 25), [f"workers/scripts/{NAME}"])

    def test_expiry_leaves_a_fresh_trial_worker(self):
        self.assertEqual(self.run_operation("expire", 2), [])
