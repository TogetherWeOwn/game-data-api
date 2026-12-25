"""Provision isolated Cloudflare bindings and generate the test-site Wrangler config."""
import hashlib
import hmac
import json
import os
from pathlib import Path
import re
import sys

from test_site_sweep import (
    CF, RETRY_DELAYS, SITE_KEY, Cloudflare, CloudflareError, custom_domain_breaches, site_key, wait_to_retry,
)

PREFIX = "ts-game-data-api-"
RESOURCES = (
    ("db", "d1/database", "name", "uuid"),
    ("data", "r2/buckets", "name", "name"),
    ("refresh", "queues", "queue_name", "queue_id"),
    ("alerts", "queues", "queue_name", "queue_id"),
    ("altdlq", "queues", "queue_name", "queue_id"),
    ("news", "queues", "queue_name", "queue_id"),
    ("kv", "storage/kv/namespaces", "title", "id"),
)


def worker_secrets(key, staging_seed):
    if not SITE_KEY.fullmatch(key) or not staging_seed:
        raise ValueError("A valid site key and a staging signing seed are required")

    def derive(purpose):
        context = f"game-data-api/test-site/v1/{key}/{purpose}".encode()
        return hmac.digest(staging_seed.encode(), context, "sha256").hex()

    return {
        "INGEST_TICKET_SECRET": derive("ingest-ticket"),
        "INGEST_KEY_AGE_RATINGS": derive("age-ratings"),
        "IGDB_IMAGE_SIGNING_KEY": derive("image-signing"),
        "ADMIN_TOKEN_SHA256": hashlib.sha256(derive("admin-token").encode()).hexdigest(),
    }


def request(cf, method, path, body=None):
    status, payload = cf.http(method, f"{CF}/accounts/{cf.a}/{path}", cf.t, body)
    if status not in (200, 201, 204) or payload.get("success") is False:
        raise CloudflareError(method, path, status, payload)
    return payload.get("result")


def existing_resource(items, field, name):
    existing = [item for item in items if item[field] == name]
    if len(existing) > 1:
        raise RuntimeError(f"Multiple resources named {name}")
    return existing[0] if existing else None


def create_queue(cf, name, queue_count):
    for attempt, delay in enumerate(RETRY_DELAYS, 1):
        wait_to_retry(delay)
        try:
            if delay:
                # A failed response can follow a successful create. Reconcile
                # by exact name before sending another POST.
                queues = cf.get_all("queues")
                queue_count = len(queues)
                existing = existing_resource(queues, "queue_name", name)
                if existing is not None:
                    print(f"recovered {name} after an ambiguous create")
                    return existing
            return request(cf, "POST", "queues", {"queue_name": name})
        except (CloudflareError, OSError) as error:
            print(f"{name} attempt {attempt}/{len(RETRY_DELAYS)} (account queues listed: {queue_count}): {error}")
            if attempt == len(RETRY_DELAYS) or (
                isinstance(error, CloudflareError) and error.status != 409 and not error.retryable()
            ):
                raise


def provision(cf, key):
    site = PREFIX + key
    if any(site_key(domain["service"], PREFIX) == site for domain in custom_domain_breaches(cf, PREFIX)):
        raise RuntimeError(f"{site} has a custom domain. The test-site sweep will remove it.")
    resources = {}
    inventory = {path: cf.get_all(path) for path in dict.fromkeys(path for _, path, _, _ in RESOURCES)}
    print(f"Cloudflare account queues before provisioning {site}: {len(inventory['queues'])}")
    for role, path, field, id_field in RESOURCES:
        name = f"{site}-{role}"
        existing = existing_resource(inventory[path], field, name)
        if existing is None:
            if path == "queues":
                existing = create_queue(cf, name, len(inventory[path]))
            else:
                existing = request(cf, "POST", path, {field: name})
            print(f"created {role} {name}")
        else:
            print(f"reused {role} {name}")
        resources[role] = existing[id_field]
    retention = {"type": "Age", "maxAge": 7 * 24 * 60 * 60}
    request(cf, "PUT", f"r2/buckets/{site}-data/lifecycle", {"rules": [{
        "id": "test-site-expiry", "enabled": True, "conditions": {"prefix": ""},
        "deleteObjectsTransition": {"condition": retention},
        "abortMultipartUploadsTransition": {"condition": retention},
    }]})
    return resources


def worker_config(key, commit, bundle, resources, *, paid_news=False):
    source = json.loads(Path("wrangler.jsonc").read_text())
    staging = source["env"]["staging"]
    site = PREFIX + key
    queue_names = {f"game-data-api-staging-{role}": f"{site}-{role}"
                   for role, path, _, _ in RESOURCES if path == "queues"}
    producers = [{**binding, "queue": queue_names[binding["queue"]]}
                 for binding in staging["queues"]["producers"]]
    price_alert_proof = os.environ.get("PRICE_ALERT_PROOF") == "true"
    news_webhook_proof = os.environ.get("NEWS_WEBHOOK_PROOF") == "true"
    alert_shadow = price_alert_proof and os.environ.get("ALERT_SHADOW") == "true"
    consumers = []
    for binding in staging["queues"]["consumers"]:
        role = binding["queue"].removeprefix("game-data-api-staging-")
        if role != "refresh" and not (role in ("alerts", "altdlq") and (price_alert_proof or news_webhook_proof)):
            continue
        consumer = {**binding, "queue": queue_names[binding["queue"]]}
        if role == "refresh":
            consumer.update(max_batch_size=1, max_batch_timeout=1, max_retries=0, max_concurrency=1)
        if "dead_letter_queue" in binding:
            consumer["dead_letter_queue"] = queue_names[binding["dead_letter_queue"]]
        consumers.append(consumer)
    limits = []
    for limit in staging["ratelimits"]:
        # Cloudflare rate-limit namespaces are account-wide. Reserve separate IDs
        # for each test site without using the local/staging/production IDs.
        binding = hashlib.sha256(f"{site}:{limit['name']}".encode()).digest()
        namespace = 1_000_000 + int.from_bytes(binding[:4]) % 2_000_000_000
        limits.append({**limit, "namespace_id": str(namespace)})
    return {
        "name": f"{site}-api",
        "main": str(bundle / "worker" / "test-site-worker.mjs"),
        "compatibility_date": source["compatibility_date"],
        "compatibility_flags": staging.get("compatibility_flags", source.get("compatibility_flags", [])),
        "workers_dev": True,
        "preview_urls": False,
        "routes": [],
        "triggers": {"crons": []},
        "observability": {"enabled": False},
        "vars": {
            "BUILD_COMMIT": commit,
            "KEY_ENV": "test",
            "BILLING": "off",
            **({"TEST_SITE_PRICE_ALERT_PROOF": "on"} if price_alert_proof else {}),
            **({"TEST_SITE_ALERT_SHADOW": "on"} if alert_shadow else {}),
            "NEWS_PAID_READ": "on" if paid_news or news_webhook_proof else "off",
            **({"NEWS_WEBHOOKS": "on"} if news_webhook_proof else {}),
            # Anonymous signup writes D1 without bound. The shadow proof makes its own account as admin.
            **({} if alert_shadow else {"SIGNUP_DELIVERY": "response"}),
            "METERING_DATASET": "",
        },
        "d1_databases": [{
            "binding": "DB", "database_name": f"{site}-db", "database_id": resources["db"],
            "migrations_dir": str(bundle / "migrations"),
        }],
        "r2_buckets": [{"binding": "DATA", "bucket_name": f"{site}-data"}],
        "queues": {"producers": producers, "consumers": consumers},
        "kv_namespaces": [{"binding": "TEST_SITE_KV", "id": resources["kv"]}],
        "durable_objects": staging["durable_objects"],
        "migrations": staging["migrations"],
        "ratelimits": limits,
    }


def main():
    key, commit, bundle, config, secret_file = sys.argv[1:]
    if not SITE_KEY.fullmatch(key) or not re.fullmatch(r"[a-f0-9]{40}", commit):
        raise SystemExit("Expected a lowercase alphanumeric lane key and a full Git SHA")
    bundle = Path(bundle).resolve()
    if not (bundle / "worker" / "index.js").is_file() or not list((bundle / "migrations").glob("*.sql")):
        raise SystemExit("Missing Worker bundle or D1 migrations")
    Path(secret_file).write_text(json.dumps(worker_secrets(key, os.environ["TEST_SITE_SIGNING_SEED"])))
    cf = Cloudflare(os.environ["CLOUDFLARE_API_TOKEN"], os.environ["CLOUDFLARE_ACCOUNT_ID"])
    account_subdomain = request(cf, "GET", "workers/subdomain")["subdomain"]
    if not re.fullmatch(r"[a-z0-9](?:[a-z0-9-]*[a-z0-9])?", account_subdomain):
        raise SystemExit("The account must already have a workers.dev subdomain")
    with open(os.environ["GITHUB_OUTPUT"], "a") as out:
        print(f"url=https://{PREFIX}{key}-api.{account_subdomain}.workers.dev", file=out)
    resources = provision(cf, key)
    print(f"D1 analytics database ID for {PREFIX}{key}: {resources['db']}")
    paid_news = os.environ.get("TEST_SITE_PAID_NEWS") == "true"
    Path(config).write_text(json.dumps(worker_config(key, commit, bundle, resources, paid_news=paid_news)))


if __name__ == "__main__":
    main()
