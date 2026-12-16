import datetime as dt, io, contextlib, unittest
from unittest.mock import patch
import test_site_sweep as S

NOW = dt.datetime(2026, 12, 4, 15, 0, tzinfo=dt.timezone.utc)
def iso(h): return (NOW - dt.timedelta(hours=h)).strftime("%Y-%m-%dT%H:%M:%S.123456789Z")

class FakeCF:
    def __init__(self, scripts=(), d1=(), r2=(), domains=(), r2_full=(), kv=(), queues=()):
        self.data = {"workers/scripts": list(scripts), "d1/database": list(d1), "r2/buckets": list(r2),
                     "queues": list(queues), "storage/kv/namespaces": list(kv), "hyperdrive/configs": [], "workers/domains": list(domains)}
        self.deleted, self.r2_full, self.a, self.t = [], set(r2_full), "acct", "tok"
        self.http = lambda *a, **k: (200, {})
    def get_all(self, path, key=None):
        if path.endswith("/objects"):
            return [{"key": "fixture/cover.jpg"}]
        if path.endswith("/consumers"):
            queue_id = path.split("/")[1]
            return next(queue.get("consumers", []) for queue in self.data["queues"] if queue["queue_id"] == queue_id)
        return self.data[path]
    def delete(self, path):
        self.deleted.append(path)
        if "/consumers/" in path:
            return True, 200, {}
        if "/objects/" in path:
            self.r2_full.remove(path.split("/")[2])
            return True, 204, {}
        if path.startswith("r2/buckets/") and path.split("/")[-1] in self.r2_full:
            return False, 409, {}
        parent, ident = path.split("?")[0].rsplit("/", 1)
        self.data[parent] = [row for row in self.data[parent] if ident not in (
            row.get("uuid"), row.get("id"), row.get("name"), row.get("queue_id"))]
        return True, 200, {}

def run(cf, *args, prs=None):
    out = io.StringIO()
    with contextlib.redirect_stdout(out):
        rc = S.main(["--project", "game-data-api", *args], cf=cf, now=NOW, pr_lookup=lambda n: (prs or {}).get(n, "open"))
    return rc, out.getvalue()

class T(unittest.TestCase):
    def test_merged_pr_site_deleted_with_all_resources(self):
        cf = FakeCF(scripts=[{"id": "ts-game-data-api-pr42-api", "created_on": iso(1), "modified_on": iso(1)}],
                    d1=[{"name": "ts-game-data-api-pr42-db", "uuid": "u1", "created_at": iso(1)}],
                    r2=[{"name": "ts-game-data-api-pr42-files", "creation_date": iso(1)}],
                    queues=[{"queue_name": "ts-game-data-api-pr42-refresh", "queue_id": "q1", "consumers": [
                        {"script": "ts-game-data-api-pr42-api", "type": "worker", "consumer_id": "c1"},
                    ]}, {"queue_name": "game-data-api-staging-refresh", "queue_id": "staging", "consumers": [
                        {"service": "game-data-api-staging", "consumer_id": "c2"},
                    ]}],
                    kv=[{"title": "ts-game-data-api-pr42-kv", "id": "kv1"}])
        rc, out = run(cf, "--apply", prs={42: "merged"})
        self.assertEqual(rc, 0)
        self.assertEqual(cf.deleted, ["queues/q1/consumers/c1", "workers/scripts/ts-game-data-api-pr42-api?force=true", "queues/q1",
                                      "storage/kv/namespaces/kv1", "d1/database/u1", "r2/buckets/ts-game-data-api-pr42-files"])
    def test_open_recent_pr_kept(self):
        cf = FakeCF(scripts=[{"id": "ts-game-data-api-pr7-api", "created_on": iso(2), "modified_on": iso(1)}])
        rc, out = run(cf, "--apply")
        self.assertEqual(cf.deleted, []); self.assertIn("keep", out)
    def test_idle_and_too_old_deleted(self):
        cf = FakeCF(scripts=[{"id": "ts-game-data-api-invite-api", "created_on": iso(30), "modified_on": iso(25)},
                             {"id": "ts-game-data-api-pr9-api", "created_on": iso(80), "modified_on": iso(1)}])
        run(cf, "--apply")
        self.assertEqual(sorted(cf.deleted), ["workers/scripts/ts-game-data-api-invite-api?force=true", "workers/scripts/ts-game-data-api-pr9-api?force=true"])
    def test_dry_run_deletes_nothing(self):
        cf = FakeCF(scripts=[{"id": "ts-game-data-api-pr1-api", "created_on": iso(1), "modified_on": iso(1)}])
        rc, out = run(cf, prs={1: "closed"})
        self.assertEqual(cf.deleted, []); self.assertIn("would delete worker ts-game-data-api-pr1-api", out)
    def test_other_projects_and_real_staging_untouched(self):
        cf = FakeCF(scripts=[{"id": "game-data-api-api-staging", "created_on": iso(500), "modified_on": iso(500)},
                             {"id": "ts-otherapp-pr1-api", "created_on": iso(500), "modified_on": iso(500)},
                             {"id": "ts-game-data-api-v2-pr1-api", "created_on": iso(500)}])
        run(cf, "--apply"); self.assertEqual(cf.deleted, [])

    @patch("test_site_sweep.wait_to_retry")
    def test_cleanup_retries_queue_after_late_worker_becomes_visible(self, wait):
        key = "ts-game-data-api-pr42"
        worker = f"{key}-api"
        cf = FakeCF(queues=[{"queue_name": f"{key}-refresh", "queue_id": "q1", "created_on": iso(1)},
                            {"queue_name": "ts-game-data-api-pr43-refresh", "queue_id": "q2"},
                            {"queue_name": "game-data-api-production-refresh", "queue_id": "prod"}])
        delete = cf.delete

        def delayed_worker(path):
            if path == "queues/q1" and not cf.deleted:
                cf.deleted.append(path)
                cf.data["workers/scripts"].append({"id": worker, "created_on": iso(1)})
                return False, 400, {}
            return delete(path)

        with patch.object(cf, "delete", side_effect=delayed_worker):
            rc, out = run(cf, "--apply", "--only", key, "--delete")
        self.assertEqual(rc, 0)
        self.assertEqual(cf.deleted, ["queues/q1", f"workers/scripts/{worker}?force=true", "queues/q1"])
        self.assertIn("2 resources deleted, 0 failed", out)
        wait.assert_called_with(1)

    def test_idle_queue_only_site_is_swept(self):
        cf = FakeCF(queues=[{"queue_name": "ts-game-data-api-old-refresh", "queue_id": "q1", "created_on": iso(25)},
                            {"queue_name": "ts-game-data-api-active-refresh", "queue_id": "q2", "created_on": iso(1)},
                            {"queue_name": "game-data-api-staging-refresh", "queue_id": "staging", "created_on": iso(50)}])
        rc, _ = run(cf, "--apply")
        self.assertEqual(rc, 0)
        self.assertEqual(cf.deleted, ["queues/q1"])

    def test_row_key_with_leading_zero_does_not_match_a_pr(self):
        cf = FakeCF(scripts=[{"id": "ts-game-data-api-pr05-api", "created_on": iso(1)}])
        run(cf, "--apply", prs={5: "merged"})
        self.assertEqual(cf.deleted, [])
    def test_custom_domain_on_test_site_is_red(self):
        cf = FakeCF(scripts=[{"id": "ts-game-data-api-pr3-api", "created_on": iso(1), "modified_on": iso(1)}],
                    domains=[{"id": "d1", "service": "ts-game-data-api-pr3-api", "hostname": "x.example.com"}])
        rc, out = run(cf, "--apply")
        self.assertEqual(rc, 2); self.assertIn("workers/domains/d1", cf.deleted)
    def test_nonempty_bucket_is_drained(self):
        cf = FakeCF(r2=[{"name": "ts-game-data-api-pr5-files", "creation_date": iso(1)}], r2_full={"ts-game-data-api-pr5-files"})
        rc, out = run(cf, "--apply", prs={5: "merged"})
        self.assertEqual(rc, 0); self.assertIn("deleted r2", out)
        self.assertEqual(cf.deleted[1], "r2/buckets/ts-game-data-api-pr5-files/objects/fixture%2Fcover.jpg")
    def test_only_limits_scope(self):
        cf = FakeCF(scripts=[{"id": "ts-game-data-api-pr1-api", "created_on": iso(1), "modified_on": iso(1)},
                             {"id": "ts-game-data-api-pr2-api", "created_on": iso(1), "modified_on": iso(1)}])
        run(cf, "--apply", "--only", "ts-game-data-api-pr1", prs={1: "closed", 2: "closed"})
        self.assertEqual(cf.deleted, ["workers/scripts/ts-game-data-api-pr1-api?force=true"])

class KV(unittest.TestCase):
    def test_orphaned_kv_is_removed(self):
        cf = FakeCF(kv=[{"title": "ts-game-data-api-cache-kv", "id": "k1"}])
        run(cf, "--apply")
        self.assertEqual(cf.deleted, ["storage/kv/namespaces/k1"])

    def test_kv_of_merged_pr_deleted_with_worker(self):
        cf = FakeCF(scripts=[{"id": "ts-game-data-api-pr4-api", "created_on": iso(1), "modified_on": iso(1)}],
                    kv=[{"title": "ts-game-data-api-pr4-kv", "id": "k4"}])
        run(cf, "--apply", prs={4: "merged"})
        self.assertEqual(cf.deleted, ["workers/scripts/ts-game-data-api-pr4-api?force=true", "storage/kv/namespaces/k4"])
    def test_kv_of_other_project_untouched(self):
        cf = FakeCF(kv=[{"title": "game-data-api-credentials", "id": "k9"}, {"title": "ts-otherapp-pr1-kv", "id": "k8"}])
        run(cf, "--apply"); self.assertEqual(cf.deleted, [])
class P(unittest.TestCase):
    def test_paging_follows_pages_and_cursor_and_stops_on_repeat(self):
        calls = []
        def http(m, url, tok, body=None, ctype=None):
            calls.append(url)
            if "r2/buckets" in url:
                if "cursor=c1" in url:
                    return 200, {"result": {"buckets": [{"name": "b2"}]}, "result_info": {}}
                return 200, {"result": {"buckets": [{"name": "b1"}]}, "result_info": {"cursor": "c1"}}
            n = int(url.split("page=")[1].split("&")[0])
            if "d1" in url:
                return 200, {"result": [{"name": f"d{i}"} for i in range((n-1)*100, min(n*100, 150))], "result_info": {"total_count": 150}}
            return 200, {"result": [{"id": "same"}] * 100}
        cf = S.Cloudflare("t", "a", http=http)
        self.assertEqual(len(cf.get_all("d1/database")), 150)
        self.assertEqual([b["name"] for b in cf.get_all("r2/buckets")], ["b1", "b2"])
        self.assertEqual(len(cf.get_all("workers/scripts")), 100)
    def test_keys_never_merge(self):
        p = "ts-game-data-api-"
        self.assertEqual(S.site_key("ts-game-data-api-pr1abc-api", p), "ts-game-data-api-pr1abc")
        self.assertNotEqual(S.site_key("ts-game-data-api-loginflow-api", p), S.site_key("ts-game-data-api-loginv2-api", p))
    def test_naive_timestamp_is_utc(self):
        self.assertIsNotNone(S.ts("2026-12-04T10:00:00").tzinfo)
    def test_only_ignores_unrelated_domain_breach(self):
        cf = FakeCF(scripts=[{"id": "ts-game-data-api-pr1-api", "created_on": iso(1), "modified_on": iso(1)}],
                    domains=[{"id": "d9", "service": "ts-game-data-api-pr8-api", "hostname": "x.example.com"}])
        rc, out = run(cf, "--apply", "--only", "ts-game-data-api-pr1", prs={1: "closed"})
        self.assertEqual(rc, 0); self.assertNotIn("workers/domains/d9", cf.deleted)

class Token(unittest.TestCase):
    def sent(self, api):
        seen = []
        def http(method, url, token, *a, **k):
            seen.append((url, token))
            return 200, {"success": True, "result": [], "result_info": {"total_pages": 1}}
        with patch.object(S, "CF", api):
            S.Cloudflare("real-token", "acct", http=http).get_all("workers/scripts")
        return seen

    def test_a_simulated_api_never_receives_the_real_token(self):
        [(url, token)] = self.sent("http://127.0.0.1:9/client/v4")
        self.assertTrue(url.startswith("http://127.0.0.1:9/client/v4/accounts/acct/"))
        self.assertNotEqual(token, "real-token")
        [(url, token)] = self.sent(S.CF_CANONICAL)
        self.assertEqual(token, "real-token")

if __name__ == "__main__":
    unittest.main()
