"""Prove signed official-news delivery against isolated D1, Queues and workers.dev."""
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
from urllib.parse import urlsplit
from uuid import uuid4

from test_site_deploy import PREFIX, request
from test_site_price_alerts import SMOKE_USER_AGENT, d1, named, wait_for
from test_site_sweep import Cloudflare, SITE_KEY, http

ROOT = "/v1/news-webhooks"
TAKEDOWNS = "/v1/admin/news/takedowns"
GAME = "00000000-0000-4000-8000-000000000730"
TITLE = "Fixture build 715"
SUMMARY = "The fixture describes a lower damage value."
FIELDS = {"source", "source_url", "title", "published_at", "kind", "version", "build"}


def check(condition, message):
    if not condition:
        raise RuntimeError(message)


def main(key, url):
    check(SITE_KEY.fullmatch(key), "Invalid isolated site key")
    site = PREFIX + key
    host = urlsplit(url)
    domain = re.fullmatch(rf"{site}-api\.([a-z0-9-]+)\.workers\.dev", host.netloc)
    check(domain and host.scheme == "https" and not (host.path or host.query or host.fragment),
          "Expected the isolated workers.dev origin")
    receiver = f"{site}-hook"
    target = f"https://{receiver}.{domain[1]}.workers.dev/news"
    cf = Cloudflare(os.environ["CLOUDFLARE_API_TOKEN"], os.environ["CLOUDFLARE_ACCOUNT_ID"])
    database = named(cf, "d1/database", "name", f"{site}-db", "uuid")
    alerts = named(cf, "queues", "queue_name", f"{site}-alerts", "queue_id")
    dlq = named(cf, "queues", "queue_name", f"{site}-altdlq", "queue_id")
    seed = os.environ.pop("TEST_SITE_SIGNING_SEED")
    # Match the isolated credential derivation in test_site_deploy.
    admin = hmac.new(seed.encode(), f"game-data-api/test-site/v1/{key}/admin-token".encode(), hashlib.sha256).hexdigest()

    def query(sql, *args):
        return d1(cf, database, sql, *args)

    def send(queue, body):
        request(cf, "POST", f"queues/{queue}/messages", {"content_type": "json", "body": body})

    def drain():
        send(alerts, {"kind": "news.webhook.drain"})

    def api(method, path, token, body=None, expected=200):
        status, response = http(method, url + path, token, body, user_agent=SMOKE_USER_AGENT)
        check(status == expected, f"{method} {path}: expected HTTP {expected}, got {status}")
        return response

    def account(plan):
        return api("POST", "/v1/admin/accounts", admin, {"name": "News webhook fixture", "plan": plan}, 201)

    def register(owner, expected=201):
        return api("POST", ROOT, owner["key"]["secret"],
                   {"endpoint": f"{target}/{uuid4()}", "gameId": GAME}, expected)

    def public_url(event):
        return f"https://store.steampowered.com/news/app/730/view/{event}"

    def now():
        return int(time.time() * 1000)

    def publish(event, natural=1, title=TITLE):
        query("""INSERT INTO steam_news_items (appid,event_id,game_id,published_at,first_seen_at,natural,title,title_key,
            source_url,kind,facts_kind,api_patch,build,summary,body_hash,rights)
            VALUES (730,?,?,?,?,?,?,?,?,'patch','patch',0,'715',?,?,'clear')
            ON CONFLICT(appid,event_id) DO UPDATE SET title=excluded.title""",
              event, GAME, now(), now(), natural, title, title.lower(), public_url(event), SUMMARY, "a" * 64)

    def receipts(event, subscription):
        rows = query("SELECT timestamp, payload FROM news_proof_receipts WHERE event_id = ? ORDER BY sequence",
                     delivery_id(event, subscription))
        return [(row["timestamp"], json.loads(row["payload"])) for row in rows]

    def delivery_id(event, subscription):
        return f"evt_news_730_{event}_{subscription}"

    def state(event, subscription, expected):
        rows = query("SELECT state FROM news_webhook_deliveries WHERE id = ?", delivery_id(event, subscription))
        return rows == [{"state": expected}]

    def status(subscription, code):
        query("UPDATE news_proof_receivers SET status = ? WHERE id = ?", code, subscription)

    query("""INSERT INTO games (id,slug,display_name,search_name,display_source)
        VALUES (?,'news-proof','Internal fixture title','fixture','igdb')""", GAME)
    query("INSERT INTO game_external_ids (provider,external_id,game_id) VALUES ('steam','730',?)", GAME)
    query("INSERT INTO steam_news_cohort (appid) VALUES (730)")
    query("INSERT INTO steam_news_sources (appid,first_success,last_success) VALUES (730,?,?)", now(), now())
    query("CREATE TABLE news_proof_receivers (id TEXT PRIMARY KEY, path TEXT UNIQUE, challenge TEXT, secret TEXT, status INTEGER)")
    query("""CREATE TABLE news_proof_receipts (
        sequence INTEGER PRIMARY KEY AUTOINCREMENT, event_id TEXT, timestamp INTEGER, payload TEXT)""")

    for plan in ("free", "starter"):
        register(account(plan), 403)

    pro, business = account("pro"), account("business")
    subscriptions = []
    for owner in (pro, business):
        created = register(owner)
        subscription = created["data"]["id"]
        subscriptions.append(subscription)
        query("INSERT INTO news_proof_receivers VALUES (?, ?, ?, ?, 204)",
              subscription, urlsplit(created["data"]["endpoint"]).path, created["challenge"], created["signingSecret"])

    with tempfile.TemporaryDirectory(dir=os.environ.get("RUNNER_TEMP")) as temp:
        config = Path(temp, "wrangler.json")
        config.write_text(json.dumps({
            "name": receiver, "main": str(Path(__file__).with_name("test-site-news-receiver.mjs").resolve()),
            "compatibility_date": "2026-11-29", "workers_dev": True, "preview_urls": False,
            "d1_databases": [{"binding": "DB", "database_name": f"{site}-db", "database_id": database}],
        }))
        subprocess.run(["npx", "--no-install", "wrangler", "deploy", "--config", str(config)], check=True)

    pro_id, business_id = subscriptions
    pro_key, business_key = pro["key"]["secret"], business["key"]["secret"]
    api("POST", f"{ROOT}/{pro_id}/verify", business_key, expected=404)
    api("DELETE", f"{ROOT}/{pro_id}", business_key, expected=404)
    for token, subscription in ((pro_key, pro_id), (business_key, business_id)):
        wait_for(lambda: http("POST", f"{url}{ROOT}/{subscription}/verify", token,
                              user_agent=SMOKE_USER_AGENT)[0] == 200, "receiver verification")

    status(pro_id, 503)
    publish("7101")
    drain()
    wait_for(lambda: receipts("7101", pro_id), "first signed delivery")
    wait_for(lambda: state("7101", business_id, "delivered"), "Business subscription")
    query("""UPDATE steam_news_items SET rights='reserved', summary=NULL, body_hash=NULL, changed_value=NULL,
        model_kind=NULL, kind=facts_kind WHERE appid=730 AND event_id='7101'""")
    status(pro_id, 204)
    wait_for(lambda: state("7101", pro_id, "delivered"), "facts-only retry")
    first, last = receipts("7101", pro_id)
    check(first[0] < last[0] and first[1]["id"] == last[1]["id"], "Retry changed identity or reused timestamp")
    check(set(first[1]) == {"id", "subscriptionId", "gameId", "type", "item"}, "Unexpected event envelope")
    check(set(first[1]["item"]) == FIELDS | {"summary"} and first[1]["item"]["summary"] == SUMMARY,
          "The clear item exceeded the allowlist")
    check(set(last[1]["item"]) == FIELDS and last[1]["item"]["source"] == "Steam"
          and last[1]["item"]["title"] == TITLE and last[1]["item"]["source_url"] == public_url("7101"),
          "Reserved retry exceeded the facts/title/link allowlist")
    read = api("GET", f"/v1/games/{GAME}/news", business_key)
    check(read["data"] == [last[1]["item"]], "News history and the webhook disagree on the current allowed item")
    publish("7101", title="Edited fixture")
    publish("7102", natural=0)
    drain()

    status(pro_id, 503)
    publish("7103")
    drain()
    wait_for(lambda: receipts("7103", pro_id), "pre-takedown attempt")
    api("POST", TAKEDOWNS, admin, {"id": "staging-proof", "appid": 730, "source_url": public_url("7103"),
                                   "received_at": now(), "assigned_to": "fixture-support"}, 201)
    api("POST", f"{TAKEDOWNS}/staging-proof/complete", admin,
        {"completed_by": "fixture-support", "verification_ref": "synthetic-case"})

    status(pro_id, 503)
    status(business_id, 503)
    publish("7104")
    drain()
    wait_for(lambda: receipts("7104", pro_id) and receipts("7104", business_id), "attempts before access changes")
    api("PATCH", f'/v1/admin/accounts/{pro["account"]["id"]}', admin, {"plan": "starter"})
    api("DELETE", f'/v1/admin/accounts/{business["account"]["id"]}/keys/{business["key"]["id"]}', admin)
    wait_for(lambda: state("7104", pro_id, "cancelled") and state("7104", business_id, "cancelled"),
             "access checks on retry")
    check(len(receipts("7104", pro_id)) == len(receipts("7104", business_id)) == 1, "An inactive subscriber got a retry")
    check(len(receipts("7103", pro_id)) == 1, "A removed item got a retry")
    check(len(receipts("7101", business_id)) == 1 and len(receipts("7101", pro_id)) == 2, "Replay or edit produced a push")
    check(not query("SELECT id FROM news_webhook_deliveries WHERE event_id IN ('7102','7103')"),
          "A backfill or removed item remained in delivery work")

    # Restore a paid test key to verify recovery from a lost queue handoff and a real DLQ message.
    api("PATCH", f'/v1/admin/accounts/{pro["account"]["id"]}', admin, {"plan": "pro"})
    status(pro_id, 204)
    publish("7105")
    event = delivery_id("7105", pro_id)
    expires = now() + 60 * 60 * 1000
    stale = now() - 1
    query("UPDATE steam_news_publications SET webhook_cursor=NULL WHERE appid=730 AND event_id='7105'")
    query("""INSERT INTO news_webhook_deliveries (id,appid,event_id,subscription_id,expires_at,dispatch_at)
        VALUES (?,730,'7105',?,?,?)""", event, pro_id, expires, stale)
    send(dlq, {"kind": "news.webhook.deliver", "id": event, "dispatchAt": stale})
    wait_for(lambda: state("7105", pro_id, "dead_letter"), "dead-letter queue message")
    api("POST", f"/v1/admin/news-webhooks/deliveries/{event}/retry", admin, expected=202)
    wait_for(lambda: state("7105", pro_id, "delivered"), "DLQ redrive")
    check(len(receipts("7105", pro_id)) == 1, "DLQ redrive changed the event ID or duplicated delivery")
    api("POST", f"/v1/admin/news-webhooks/deliveries/{event}/retry", admin, expected=409)

    publish("7106")
    event = delivery_id("7106", pro_id)
    query("UPDATE steam_news_publications SET webhook_cursor=NULL WHERE appid=730 AND event_id='7106'")
    query("""INSERT INTO news_webhook_deliveries (id,appid,event_id,subscription_id,expires_at,dispatch_at)
        VALUES (?,730,'7106',?,?,?)""", event, pro_id, expires, stale)
    drain()
    wait_for(lambda: state("7106", pro_id, "delivered"), "recovery of an expired dispatch lease")
    check(len(receipts("7106", pro_id)) == 1, "Restart recovery duplicated delivery")
    columns = {row["name"] for row in query("PRAGMA table_info(news_webhook_deliveries)")}
    check(columns == {"id", "appid", "event_id", "subscription_id", "expires_at", "state", "attempts", "redriven",
                      "dispatch_at", "lease_until", "last_http_status"}, "Delivery outbox stored content")
    print("Signed Pro and Business HTTPS attempts, stable ID, legal reprojection, access revocation, dedup and DLQ recovery passed.")


if __name__ == "__main__":
    main(*sys.argv[1:])
