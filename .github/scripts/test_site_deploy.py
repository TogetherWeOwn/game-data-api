"""Provision isolated Cloudflare bindings and generate the test-site Wrangler config."""
import hashlib
import hmac
import json
import os
from pathlib import Path
import re
import sys

from test_site_sweep import CF, SITE_KEY, Cloudflare, custom_domain_breaches, site_key

PREFIX = "ts-game-data-api-"
RESOURCES = (
    ("db", "d1/database", "name", "uuid", 100_000),
    ("data", "r2/buckets", "name", "name", 100_000),
    ("refresh", "queues", "queue_name", "queue_id", 10_000),
    ("kv", "storage/kv/namespaces", "title", "id", 1_000),
)


def worker_secrets(key, staging_seed):
    if not SITE_KEY.fullmatch(key) or not staging_seed:
        raise ValueError("A valid site key and a staging signing seed are required")

    def derive(purpose):
        context = f"game-data-api/test-site/v1/{key}/{purpose}".encode()
        return hmac.digest(staging_seed.encode(), context, "sha256").hex()

    return {
        "INGEST_TICKET_SECRET": derive("ingest-ticket"),
        "IGDB_IMAGE_SIGNING_KEY": derive("image-signing"),
        "ADMIN_TOKEN_SHA256": hashlib.sha256(derive("admin-token").encode()).hexdigest(),
    }


def request(cf, method, path, body=None):
    status, payload = cf.http(method, f"{CF}/accounts/{cf.a}/{path}", cf.t, body)
    if status not in (200, 201, 204) or payload.get("success") is False:
        errors = [error.get("code") for error in payload.get("errors", [])]
        raise RuntimeError(f"{method} {path}: HTTP {status}, Cloudflare codes {errors}")
    return payload.get("result")


def require_headroom(items, field, name, limit, cost):
    existing = [item for item in items if item[field] == name]
    if len(existing) > 1:
        raise RuntimeError(f"Multiple resources named {name}")
    if not existing and len(items) >= limit:
        raise RuntimeError(f"Cannot create {name}: account has {len(items)}/{limit} resources, {cost}")
    return existing[0] if existing else None


def provision(cf, key):
    site = PREFIX + key
    script = f"{site}-api"
    if any(site_key(domain["service"], PREFIX) == site for domain in custom_domain_breaches(cf, PREFIX)):
        raise RuntimeError(f"{site} has a custom domain. The test-site sweep will remove it.")
    require_headroom(cf.get_all("workers/scripts"), "id", script, 500, "Workers plan limit")
    resources = {}
    pending = []
    for role, path, name_field, id_field, limit in RESOURCES:
        name = f"{site}-{role}"
        existing = require_headroom(cf.get_all(path), name_field, name, limit, "$0.10/month for each resource above the included count")
        pending.append((role, path, name_field, id_field, name, existing))
    # Resolve all limits first. Create D1 first so partial sites have an age for cleanup.
    for role, path, field, id_field, name, existing in pending:
        if existing is None:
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


def worker_config(key, commit, bundle, resources):
    source = json.loads(Path("wrangler.jsonc").read_text())
    staging = source["env"]["staging"]
    site = PREFIX + key
    limits = []
    for limit in staging["ratelimits"]:
        # Cloudflare rate-limit namespaces are account-wide. Reserve separate IDs
        # for each test site without using the local/staging/production IDs.
        binding = hashlib.sha256(f"{site}:{limit['name']}".encode()).digest()
        namespace = 1_000_000 + int.from_bytes(binding[:4]) % 2_000_000_000
        limits.append({**limit, "namespace_id": str(namespace)})
    return {
        "name": f"{site}-api",
        "main": str(bundle / "worker" / "index.js"),
        "no_bundle": True,
        "compatibility_date": source["compatibility_date"],
        "compatibility_flags": staging.get("compatibility_flags", source.get("compatibility_flags", [])),
        "workers_dev": True,
        "preview_urls": False,
        "routes": [],
        "triggers": {"crons": []},
        "observability": {"enabled": False},
        "limits": {"cpu_ms": 50},
        "vars": {
            "BUILD_COMMIT": commit,
            "KEY_ENV": "test",
            "BILLING": "off",
            "SIGNUP_DELIVERY": "response",
            "METERING_DATASET": "",
        },
        "d1_databases": [{
            "binding": "DB", "database_name": f"{site}-db", "database_id": resources["db"],
            "migrations_dir": str(bundle / "migrations"),
        }],
        "r2_buckets": [{"binding": "DATA", "bucket_name": f"{site}-data"}],
        "queues": {
            "producers": [{**binding, "queue": f"{site}-refresh"} for binding in staging["queues"]["producers"]],
            "consumers": [{**binding, "queue": f"{site}-refresh"} for binding in staging["queues"]["consumers"]],
        },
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
    Path(config).write_text(json.dumps(worker_config(key, commit, bundle, resources)))


if __name__ == "__main__":
    main()
