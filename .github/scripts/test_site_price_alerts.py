"""Verify the public receiver example with a Starter key and isolated HTTPS delivery."""
from datetime import datetime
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
import uuid
from urllib.parse import urlencode, urlsplit
from urllib.error import HTTPError
from urllib.request import Request, urlopen

from test_site_deploy import PREFIX, existing_resource, request
from test_site_sweep import Cloudflare, SITE_KEY, http

SMOKE_USER_AGENT = "game-data-api-test-site-smoke/1.0"


def public_request(url, body=None, headers=None):
    req = Request(url, data=body, headers={"User-Agent": SMOKE_USER_AGENT, **(headers or {})})
    try:
        with urlopen(req, timeout=15) as response:
            return response.status, response.read(2 * 1024 * 1024)
    except HTTPError as error:
        return error.code, b""


def receiver_source(url):
    # Compare the public download against trusted main before passing any code to Wrangler.
    path, source, schema = json.loads(subprocess.check_output([
        "node", "--input-type=module", "-e",
        "import * as example from './src/site/price-alert-example.ts'; "
        "console.log(JSON.stringify([example.PRICE_ALERT_RECEIVER_PATH, "
        "example.PRICE_ALERT_RECEIVER, example.PRICE_ALERT_INBOX_SCHEMA]));",
    ]))
    status, page = public_request(url + "/docs")
    if status != 200 or f'href="{path}"'.encode() not in page:
        raise RuntimeError("The staged webhook guide does not link to the receiver download")
    status, downloaded = public_request(url + path)
    if status != 200 or downloaded != source.encode():
        raise RuntimeError("The staged download does not match the reviewed receiver source on main")
    return downloaded, schema


def reject_invalid_deliveries(target, secret, event):
    payload = json.dumps({**event, "id": "evt_invalid_delivery_proof"}, separators=(",", ":")).encode()
    now = int(time.time())
    for label, timestamp, body in (("tampered", now, payload + b" "), ("expired", now - 600, payload)):
        signature = hmac.new(secret.encode(), str(timestamp).encode() + b"." + payload, hashlib.sha256).hexdigest()
        status, _ = public_request(target, body, {
            "Content-Type": "application/json", "X-GDA-Event-Id": "evt_invalid_delivery_proof",
            "X-GDA-Timestamp": str(timestamp), "X-GDA-Signature": f"v1={signature}",
        })
        if status != 401:
            raise RuntimeError(f"Expected HTTP 401 for a {label} delivery, got {status}")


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


def heat_bucket(product_id):
    """The Steam HOT shard job src/prices/heat.ts plans for a watched app: BUCKETS + hour * 2 + shard."""
    value = 0x811C9DC5
    for char in product_id:
        value = ((value ^ ord(char)) * 0x01000193) & 0xFFFFFFFF
    base = value % 128
    hour = (base + 4) % 24  # the first HOT hour after the app's own daily slot
    return 128 + hour * 2 + (base // 24) % 2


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
    source, schema = receiver_source(url)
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
    # A game rule watches the app, as the HOT planner reads it: the rule is on the catalog game that owns the Steam id.
    game = str(uuid.uuid4())
    shard = heat_bucket(product)
    d1(cf, database, """INSERT INTO games (id, slug, display_name, search_name, display_source)
      VALUES (?, ?, 'Watched proof', 'watched proof', 'steam')""", game, f"watched-proof-{product}")
    d1(cf, database, "INSERT INTO game_external_ids (provider, external_id, game_id) VALUES ('steam', ?, ?)", product, game)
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
        "endpoint": target, "gameId": game, "region": "us", "currency": "USD", "targetMinor": drop["live_minor"],
    }, 201)
    alert_id = alert["data"]["id"]
    inbox_name = f"{site}-hookdb"
    inbox = request(cf, "POST", "d1/database", {"name": inbox_name})["uuid"]
    d1(cf, inbox, schema)
    d1(cf, inbox, """CREATE TABLE alert_proof_attempts (
        sequence INTEGER PRIMARY KEY, event_id TEXT NOT NULL, body_sha256 TEXT NOT NULL
    )""")
    with tempfile.TemporaryDirectory(dir=os.environ.get("RUNNER_TEMP")) as temp:
        Path(temp, "price-drop-receiver.mjs").write_bytes(source)
        wrapper = Path(temp, "fixture.mjs")
        wrapper.write_bytes(Path(__file__).with_name("test-site-alert-receiver.mjs").read_bytes())
        secrets = Path(temp, "secrets.json")
        secrets.write_text(json.dumps({
            "GDA_ALERT_ID": alert_id, "GDA_CHALLENGE": alert["challenge"], "GDA_SIGNING_SECRET": alert["signingSecret"],
        }))
        config = Path(temp, "wrangler.json")
        config.write_text(json.dumps({
            "name": receiver, "main": str(wrapper),
            "compatibility_date": "2026-11-29", "workers_dev": True, "preview_urls": False,
            "d1_databases": [{"binding": "DB", "database_name": inbox_name, "database_id": inbox}],
        }))
        subprocess.run(["npx", "--no-install", "wrangler", "deploy", "--config", str(config),
                        "--secrets-file", str(secrets)], check=True)

    def activate():
        status, _ = http("POST", f"{url}/v1/price-alerts/{alert_id}/verify", customer_key, user_agent=SMOKE_USER_AGENT)
        return status == 200

    wait_for(activate, "receiver verification")

    def refresh():
        request(cf, "POST", f"queues/{queue}/messages", {"content_type": "json", "body": {
            "kind": "price.refresh", "store": "steam", "region": "us", "bucket": shard,
            "productIds": [product], "scheduledAt": int(time.time() * 1000),
        }})

    def log():
        return api("GET", "/v1/price-alerts/deliveries", customer_key)["data"]

    refresh()
    received = wait_for(lambda: d1(cf, inbox, "SELECT received_at FROM price_drop_inbox"), "first verified inbox receipt")
    registered_at = datetime.fromisoformat(alert["data"]["createdAt"]).timestamp()
    first_receipt_seconds = received[0]["received_at"] / 1000 - registered_at
    if first_receipt_seconds < 0:
        raise RuntimeError("The first receipt predates registration")
    delivery = wait_for(lambda: next((row for row in log() if row["state"] == "delivered"), None), "signed webhook")
    event = delivery["event"]
    if (event["productId"], event["previousMinor"], event["finalMinor"]) != (product, drop["final_minor"], drop["live_minor"]):
        raise RuntimeError("Webhook amounts differ from the real Steam drop")
    reject_invalid_deliveries(target, alert["signingSecret"], event)

    def checked():
        rows = d1(cf, database, """SELECT last_success_at FROM price_check
          WHERE store = 'steam' AND region = 'us' AND check_key = ?""", f"bucket:{shard}")
        return rows[0]["last_success_at"] if rows else 0

    first = checked()
    refresh()
    wait_for(lambda: checked() > first, "another successful Steam confirmation")
    # Give any work from the second read time to traverse the separate delivery queue.
    time.sleep(10)
    receipts = d1(cf, inbox, "SELECT event_id, payload FROM price_drop_inbox")
    if len(receipts) != 1 or receipts[0]["event_id"] != event["id"] or json.loads(receipts[0]["payload"]) != event:
        raise RuntimeError("Expected exactly one authenticated inbox entry after the retry and both refreshes")
    body_hash = hashlib.sha256(receipts[0]["payload"].encode()).hexdigest()
    attempts = d1(cf, inbox, "SELECT event_id, body_sha256 FROM alert_proof_attempts ORDER BY sequence")
    if attempts != [{"event_id": event["id"], "body_sha256": body_hash}] * 2:
        raise RuntimeError("Expected the two authenticated attempts to have the same event ID and body")
    if len(log()) != 1 or delivery["attempts"] != 2 or delivery["lastHttpStatus"] != 204:
        raise RuntimeError("Expected one delivered event after exactly one forced retry")
    repeat = d1(cf, database, "SELECT final_minor, changed_at FROM price_current WHERE store = 'steam' AND product_id = ? AND region = 'us'", product)[0]
    if repeat["final_minor"] != event["finalMinor"] or repeat["changed_at"] != first:
        raise RuntimeError("The second refresh did not confirm the same price")
    print(f"Starter key received its first verified Steam US price drop in {first_receipt_seconds:.1f}s from registration. "
          "One durable receipt across two attempts after a forced HTTP 503. "
          "Tampered and expired deliveries returned HTTP 401. No new delivery on unchanged confirmation.")


if __name__ == "__main__":
    main(*sys.argv[1:])
