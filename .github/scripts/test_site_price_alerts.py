"""Verify a live Steam drop via the normal refresh queue and an isolated HTTPS receiver."""
import hashlib
import hmac
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import time
from urllib.parse import urlencode, urlsplit
from urllib.request import urlopen

from test_site_deploy import PREFIX, existing_resource, request
from test_site_sweep import Cloudflare, SITE_KEY, http

SMOKE_USER_AGENT = "game-data-api-test-site-smoke/1.0"


def d1(cf, database, sql, *params):
    results = request(cf, "POST", f"d1/database/{database}/query", {"sql": sql, "params": list(params)})
    if len(results) != 1 or not results[0]["success"]:
        raise RuntimeError("The proof's D1 statement failed")
    return results[0]["results"]


def named(cf, path, field, name, id_field):
    found = existing_resource(cf.get_all(path), field, name)
    if found is None:
        raise RuntimeError(f"Missing proof resource {name}")
    return found[id_field]


def find_drop(cf, staging):
    # Read only store price facts from our own staging observations. Choose one whose
    # discounted price is still present in Steam's official, live price response.
    candidates = d1(cf, staging, """
        SELECT current.product_id, current.final_minor AS live_minor, previous.observed_at,
          previous.initial_minor, previous.final_minor, previous.discount_percent, previous.state_key
        FROM price_current current JOIN game_price_snapshot previous
          ON previous.store = current.store AND previous.product_id = current.product_id
          AND previous.region = current.region AND previous.observed_at = (
            SELECT MAX(h.observed_at) FROM game_price_snapshot h
            WHERE h.store = current.store AND h.product_id = current.product_id AND h.region = current.region
              AND h.observed_at < current.changed_at
          )
        WHERE current.store = 'steam' AND current.region = 'us' AND current.currency = 'USD'
          AND current.status = 'priced' AND current.api_sellable = 1 AND current.final_minor < previous.final_minor
          AND previous.status = 'priced' AND previous.api_sellable = 1 AND previous.currency = 'USD'
          AND current.changed_at > (unixepoch() - 604800) * 1000
        ORDER BY current.changed_at DESC LIMIT 40
    """)
    candidates = [row for row in candidates if re.fullmatch(r"[1-9][0-9]{0,9}", row["product_id"])]
    if candidates:
        query = urlencode({"appids": ",".join(row["product_id"] for row in candidates),
                           "filters": "price_overview", "cc": "us"})
        with urlopen(f"https://store.steampowered.com/api/appdetails?{query}", timeout=15) as response:
            live = json.load(response)
        for row in candidates:
            current = live.get(row["product_id"], {})
            data = current.get("data")
            price = data.get("price_overview", {}) if isinstance(data, dict) else {}
            if current.get("success") is True and price.get("currency") == "USD" and price.get("final") == row["live_minor"]:
                return row
    raise RuntimeError("No current Steam US price confirms a drop from the previous staging observation")


def wait_for(predicate, description, seconds=100):
    end = time.monotonic() + seconds
    while time.monotonic() < end:
        result = predicate()
        if result:
            return result
        time.sleep(3)
    raise RuntimeError(f"Timed out waiting for {description}")


def main(key, url):
    if not SITE_KEY.fullmatch(key):
        raise RuntimeError("Invalid isolated test-site key")
    site = PREFIX + key
    host = urlsplit(url)
    match = re.fullmatch(rf"{site}-api\.([a-z0-9-]+)\.workers\.dev", host.netloc)
    if not match or host.scheme != "https" or host.path or host.query or host.fragment:
        raise RuntimeError("Expected the isolated workers.dev origin")
    receiver = f"{site}-hook"
    target = f"https://{receiver}.{match.group(1)}.workers.dev/price-drop"
    cf = Cloudflare(os.environ["CLOUDFLARE_API_TOKEN"], os.environ["CLOUDFLARE_ACCOUNT_ID"])
    database = named(cf, "d1/database", "name", f"{site}-db", "uuid")
    staging = named(cf, "d1/database", "name", "game-data-api-staging", "uuid")
    queue = named(cf, "queues", "queue_name", f"{site}-refresh", "queue_id")
    drop = find_drop(cf, staging)
    product = drop["product_id"]

    # Copy the real prior observation into the isolated DB. The Worker itself reads
    # and writes the new price through the usual Steam refresh job.
    d1(cf, database, """INSERT INTO price_current
      (store, product_id, region, status, currency, initial_minor, final_minor, discount_percent, state_key, changed_at,
       source_route, fetch_step, api_sellable, source_ref, first_seen_at)
      VALUES ('steam', ?, 'us', 'priced', 'USD', ?, ?, ?, ?, ?, 'store_api', 'direct', 1, 'staging-observation', ?)""",
       product, drop["initial_minor"], drop["final_minor"], drop["discount_percent"], drop["state_key"],
       drop["observed_at"], drop["observed_at"])
    now = int(time.time() * 1000)
    d1(cf, database, """INSERT INTO store_canary (store, last_run_at, last_pass_at, runs, passes, enabled_at)
      VALUES ('steam', ?, ?, 6, 6, ?)""", now, now, now)

    seed = os.environ.pop("TEST_SITE_SIGNING_SEED")
    admin = hmac.new(seed.encode(), f"game-data-api/test-site/v1/{key}/admin-token".encode(), hashlib.sha256).hexdigest()

    def api(method, path, token, body=None, expected=200):
        status, response = http(method, url + path, token, body, user_agent=SMOKE_USER_AGENT)
        if status != expected:
            code = response.get("error", {}).get("code") if isinstance(response, dict) else None
            raise RuntimeError(f"{method} {path}: HTTP {status} ({code})")
        return response

    customer_key = api("POST", "/v1/admin/accounts", admin, {"name": "Price alert proof", "plan": "starter"}, 201)["key"]["secret"]
    alert = api("POST", "/v1/price-alerts", customer_key, {
        "endpoint": target, "store": "steam", "region": "us", "currency": "USD", "targetMinor": drop["live_minor"],
    }, 201)
    alert_id = alert["data"]["id"]
    d1(cf, database, "CREATE TABLE alert_proof_fixture (alert_id TEXT, challenge TEXT, secret TEXT)")
    d1(cf, database, "CREATE TABLE alert_proof_receipts (event_id TEXT NOT NULL)")
    d1(cf, database, "INSERT INTO alert_proof_fixture VALUES (?, ?, ?)", alert_id, alert["challenge"], alert["signingSecret"])
    with tempfile.TemporaryDirectory(dir=os.environ.get("RUNNER_TEMP")) as temp:
        config = Path(temp, "wrangler.json")
        config.write_text(json.dumps({
            "name": receiver, "main": str(Path(__file__).with_name("test-site-alert-receiver.mjs").resolve()),
            "compatibility_date": "2026-11-29", "workers_dev": True, "preview_urls": False,
            "d1_databases": [{"binding": "DB", "database_name": f"{site}-db", "database_id": database}],
        }))
        subprocess.run(["npx", "--no-install", "wrangler", "deploy", "--config", str(config)], check=True)

    def activate():
        status, _ = http("POST", f"{url}/v1/price-alerts/{alert_id}/verify", customer_key, user_agent=SMOKE_USER_AGENT)
        return status == 200

    wait_for(activate, "receiver verification")

    def refresh():
        request(cf, "POST", f"queues/{queue}/messages", {"content_type": "json", "body": {
            "kind": "price.refresh", "store": "steam", "region": "us", "bucket": 0,
            "productIds": [product], "scheduledAt": int(time.time() * 1000),
        }})

    def log():
        return api("GET", "/v1/price-alerts/deliveries", customer_key)["data"]

    refresh()
    delivery = wait_for(lambda: next((row for row in log() if row["state"] == "delivered"), None), "signed webhook")
    event = delivery["event"]
    if (event["productId"], event["previousMinor"], event["finalMinor"]) != (product, drop["final_minor"], drop["live_minor"]):
        raise RuntimeError("Webhook amounts differ from the real Steam drop")

    def checked():
        rows = d1(cf, database, """SELECT last_success_at FROM price_check
          WHERE store = 'steam' AND region = 'us' AND check_key = 'bucket:0'""")
        return rows[0]["last_success_at"] if rows else 0

    first = checked()
    refresh()
    wait_for(lambda: checked() > first, "another successful Steam confirmation")
    # Give any work from the second read time to traverse the separate delivery queue.
    time.sleep(10)
    if d1(cf, database, "SELECT event_id FROM alert_proof_receipts") != [{"event_id": event["id"]}]:
        raise RuntimeError("Expected exactly one authenticated POST after both refreshes")
    if len(log()) != 1 or delivery["attempts"] != 1:
        raise RuntimeError("Expected one event with one delivery attempt")
    repeat = d1(cf, database, "SELECT final_minor, changed_at FROM price_current WHERE store = 'steam' AND product_id = ? AND region = 'us'", product)[0]
    if repeat["final_minor"] != event["finalMinor"] or repeat["changed_at"] != first:
        raise RuntimeError("The second refresh did not confirm the same price")
    print(f"Steam US {product}: {drop['final_minor']} → {drop['live_minor']} USD minor units. "
          "One signed HTTPS POST, one delivery log row, none on unchanged confirmation.")


if __name__ == "__main__":
    main(*sys.argv[1:])
