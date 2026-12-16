import os
from pathlib import Path
import unittest
from unittest.mock import patch

from test_site_deploy import create_queue, provision, worker_config, worker_secrets
from test_site_sweep import CloudflareError


class StubCloudflare:
    a, t = "account", "token"

    def __init__(self, resources=None):
        self.resources = resources or {}
        self.writes = []

    def get_all(self, path):
        return self.resources.get(path, [])

    def http(self, method, url, token, body):
        self.writes.append((method, url, body))
        return 200, {"result": {**body, "uuid": "db", "queue_id": "queue", "id": "kv"}}


class ProvisionTests(unittest.TestCase):
    def test_worker_secrets_are_stable_and_site_specific(self):
        seed = "fixture seed"
        first = worker_secrets("pr42", seed)
        other = worker_secrets("pr43", seed)
        self.assertEqual(first, worker_secrets("pr42", seed))
        self.assertEqual(set(first), {"ADMIN_TOKEN_SHA256", "INGEST_TICKET_SECRET", "INGEST_KEY_AGE_RATINGS", "IGDB_IMAGE_SIGNING_KEY"})
        self.assertEqual(len(set(first.values()) | set(other.values())), 8)
        for secret in first.values():
            self.assertRegex(secret, r"^[0-9a-f]{64}$")
        with self.assertRaises(ValueError):
            worker_secrets("pr42", "")

    def test_provision_does_not_gate_on_account_resource_count(self):
        cf = StubCloudflare({"storage/kv/namespaces": [{"title": f"other-{i}"} for i in range(1000)]})
        self.assertEqual(provision(cf, "pr42")["kv"], "kv")
        self.assertIn({"title": "ts-game-data-api-pr42-kv"}, [body for _, _, body in cf.writes])

    def test_provision_isolated_names_and_bucket_expiry(self):
        cf = StubCloudflare()
        self.assertEqual(provision(cf, "pr42"), {"db": "db", "data": "ts-game-data-api-pr42-data",
                                                "refresh": "queue", "alerts": "queue", "altdlq": "queue", "news": "queue", "kv": "kv"})
        self.assertEqual([body for method, _, body in cf.writes if method == "POST"], [
            {"name": "ts-game-data-api-pr42-db"},
            {"name": "ts-game-data-api-pr42-data"},
            {"queue_name": "ts-game-data-api-pr42-refresh"},
            {"queue_name": "ts-game-data-api-pr42-alerts"},
            {"queue_name": "ts-game-data-api-pr42-altdlq"},
            {"queue_name": "ts-game-data-api-pr42-news"},
            {"title": "ts-game-data-api-pr42-kv"},
        ])
        self.assertEqual(cf.writes[-1][2]["rules"][0]["deleteObjectsTransition"]["condition"]["maxAge"], 604800)

    @patch("test_site_deploy.wait_to_retry")
    def test_queue_creation_retries_transient_error(self, wait):
        cf = StubCloudflare()
        name = "ts-game-data-api-pr42-refresh"
        with patch.object(cf, "http", side_effect=[
            (500, {"errors": [{"code": 10013}]}),
            (200, {"result": {"queue_name": name, "queue_id": "new"}}),
        ]) as api:
            self.assertEqual(create_queue(cf, name, 12)["queue_id"], "new")
        self.assertEqual(api.call_count, 2)
        wait.assert_called_with(1)

    @patch("test_site_deploy.wait_to_retry")
    def test_queue_creation_reuses_only_exact_name_after_unknown_outcome(self, wait):
        cf = StubCloudflare({"queues": [
            {"queue_name": "ts-game-data-api-pr43-refresh", "queue_id": "other"},
            {"queue_name": "ts-game-data-api-pr42-refresh", "queue_id": "created"},
        ]})
        with patch.object(cf, "http", side_effect=TimeoutError()) as api:
            self.assertEqual(create_queue(cf, "ts-game-data-api-pr42-refresh", 12)["queue_id"], "created")
        api.assert_called_once()
        wait.assert_called_with(1)

    @patch("test_site_deploy.wait_to_retry")
    def test_queue_creation_fails_on_permissions_without_retrying(self, wait):
        cf = StubCloudflare()
        with patch.object(cf, "http", return_value=(403, {"errors": [{"code": 10000}]})) as api:
            with self.assertRaisesRegex(CloudflareError, "HTTP 403"):
                create_queue(cf, "ts-game-data-api-pr42-refresh", 12)
        api.assert_called_once()
        wait.assert_called_once_with(0)

    def test_worker_config_forbids_shared_services_and_crons(self):
        resources = {"db": "private-db", "kv": "private-kv"}
        bundle = Path("/tmp/bundle")
        with patch.dict(os.environ, {}, clear=True):
            config = worker_config("pr42", "a" * 40, bundle, resources)
            other = worker_config("pr43", "b" * 40, bundle, resources)
            paid = worker_config("pr42", "a" * 40, bundle, resources, paid_news=True)
        self.assertEqual(config["name"], "ts-game-data-api-pr42-api")
        self.assertTrue(config["workers_dev"])
        self.assertFalse(config["preview_urls"])
        self.assertEqual(config["routes"], [])
        self.assertEqual(config["triggers"], {"crons": []})
        self.assertNotIn("ai", config)
        self.assertNotIn("analytics_engine_datasets", config)
        self.assertNotIn("send_email", config)
        self.assertEqual(config["d1_databases"][0]["database_id"], "private-db")
        self.assertEqual(config["kv_namespaces"][0]["id"], "private-kv")
        self.assertEqual(config["vars"]["KEY_ENV"], "test")
        self.assertIn({"binding": "STEAM_NEWS_QUEUE", "queue": "ts-game-data-api-pr42-news"},
                      config["queues"]["producers"])
        self.assertEqual(config["vars"]["NEWS_PAID_READ"], "off")
        self.assertEqual(paid["vars"]["NEWS_PAID_READ"], "on")
        self.assertNotIn("NEWS_WEBHOOKS", paid["vars"])
        self.assertIn({"binding": "PRICE_ALERT_QUEUE", "queue": "ts-game-data-api-pr42-alerts"},
                      config["queues"]["producers"])
        self.assertEqual(config["main"], str(bundle / "worker" / "test-site-worker.mjs"))
        self.assertEqual([queue["queue"] for queue in config["queues"]["consumers"]], ["ts-game-data-api-pr42-refresh"])
        self.assertEqual(config["queues"]["consumers"][0]["max_retries"], 0)
        self.assertEqual(paid["queues"]["consumers"], config["queues"]["consumers"])
        self.assertNotEqual(config["ratelimits"], other["ratelimits"])

    def test_webhook_proofs_enable_only_their_delivery_queues(self):
        resources = {"db": "private-db", "kv": "private-kv"}
        for flag, binding in (("PRICE_ALERT_PROOF", "TEST_SITE_PRICE_ALERT_PROOF"), ("NEWS_WEBHOOK_PROOF", "NEWS_WEBHOOKS")):
            with self.subTest(flag=flag), patch.dict(os.environ, {flag: "true"}, clear=True):
                config = worker_config("pr42", "a" * 40, Path("/tmp/bundle"), resources)
                self.assertEqual(config["vars"][binding], "on")
                self.assertEqual(config["vars"]["NEWS_PAID_READ"], "on" if flag == "NEWS_WEBHOOK_PROOF" else "off")
                consumers = config["queues"]["consumers"]
                self.assertEqual([queue["queue"] for queue in consumers], [
                    "ts-game-data-api-pr42-refresh", "ts-game-data-api-pr42-alerts", "ts-game-data-api-pr42-altdlq",
                ])
                self.assertEqual(consumers[1]["dead_letter_queue"], "ts-game-data-api-pr42-altdlq")

    def test_alert_shadow_needs_the_price_alert_proof_and_only_closes_signup(self):
        resources = {"db": "private-db", "kv": "private-kv"}
        bundle = Path("/tmp/bundle")
        for flags in ({}, {"PRICE_ALERT_PROOF": "true"}, {"NEWS_WEBHOOK_PROOF": "true"}):
            with self.subTest(flags=flags):
                with patch.dict(os.environ, flags, clear=True):
                    before = worker_config("pr42", "a" * 40, bundle, resources)
                with patch.dict(os.environ, {**flags, "ALERT_SHADOW": "true"}, clear=True):
                    after = worker_config("pr42", "a" * 40, bundle, resources)
                shadow = "PRICE_ALERT_PROOF" in flags
                self.assertEqual(after["vars"].pop("TEST_SITE_ALERT_SHADOW", None), "on" if shadow else None)
                self.assertEqual(before["vars"]["SIGNUP_DELIVERY"], "response")
                if shadow:
                    before["vars"].pop("SIGNUP_DELIVERY")
                self.assertEqual(after, before)
