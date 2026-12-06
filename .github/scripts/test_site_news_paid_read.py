"""Verify the Starter+ official news contract on a disposable Game Data API Worker."""

import hmac
import json
import os
from pathlib import Path
import re
import sys
import time
from urllib.error import HTTPError
from urllib.parse import urlencode
from urllib.request import HTTPRedirectHandler, Request, build_opener

from test_site_deploy import PREFIX
from test_site_price_alerts import SMOKE_USER_AGENT, d1, named
from test_site_sweep import Cloudflare, SITE_KEY

FIXTURE = Path("test/fixtures/news-paid-read.sql")
POSTS = "https://store.steampowered.com/news/app"
TAKEDOWNS = "/v1/admin/news/takedowns"
PUBLISHED = 1_700_000_000_000


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def require(condition, label):
    if not condition:
        raise RuntimeError(label)


def game(suffix):
    return f"e6761b29-0000-4000-8000-00000000000{suffix}"


def source(app, event):
    return f"{POSTS}/{app}/view/{event}"


def post(app, event, title, kind, *, stamp=PUBLISHED, version=None, build=None, **extra):
    return {"source": "Steam", "source_url": source(app, event), "title": title,
            "published_at": stamp, "kind": kind, "version": version, "build": build, **extra}


def main(key, url):
    require(bool(SITE_KEY.fullmatch(key)), "Expected a test-site key")
    site = PREFIX + key
    require(bool(re.fullmatch(rf"https://{site}-api\.[a-z0-9-]+\.workers\.dev", url)),
            "Expected the isolated workers.dev origin")
    cf = Cloudflare(os.environ["CLOUDFLARE_API_TOKEN"], os.environ["CLOUDFLARE_ACCOUNT_ID"])
    database = named(cf, "d1/database", "name", f"{site}-db", "uuid")
    seed = os.environ.pop("TEST_SITE_SIGNING_SEED")
    admin = hmac.digest(seed.encode(), f"game-data-api/test-site/v1/{key}/admin-token".encode(),
                        "sha256").hex()
    opener = build_opener(NoRedirect())

    def api(path, token=None, *, status=200, body=None, news=False):
        method = "POST" if body is not None else "GET"
        data = json.dumps(body).encode() if body is not None else None
        headers = {"User-Agent": SMOKE_USER_AGENT, "Content-Type": "application/json"}
        if token:
            headers["Authorization"] = f"Bearer {token}"
        try:
            response = opener.open(Request(url + path, method=method, data=data, headers=headers), timeout=15)
        except HTTPError as exc:
            response = exc
        with response:
            # Report only fixed paths and statuses. The request may carry a short-lived secret.
            require(response.status == status, f"{method} {path.split('?')[0]}: HTTP {response.status}, expected {status}")
            if news:
                require(response.headers.get("Cache-Control") == "no-store", "News responses must use no-store")
                if status == 200:
                    require(response.headers.get("X-Quota-Remaining", "").isdigit(), "Missing quota header")
            return json.load(response)

    for sql in FIXTURE.read_text().split(";"):
        if sql.strip():
            d1(cf, database, sql.strip())

    def news(suffix, token, *, status=200, **query):
        path = f"/v1/games/{game(suffix)}/news"
        if query:
            path += "?" + urlencode(query)
        return api(path, token, status=status, news=True)

    def usage(token):
        return api("/v1/usage", token)["quota"]["used"]

    starter = None
    require(news(1, None, status=401)["error"]["code"] == "missing_api_key", "Expected an API key challenge")
    for plan in ("free", "starter", "pro", "business"):
        key_value = api("/v1/admin/accounts", admin, status=201, body={"name": f"News proof {plan}", "plan": plan})["key"]["secret"]
        before = usage(key_value)
        if plan == "free":
            require(news(1, key_value, status=403)["error"]["code"] == "entitlement_required", "Free must need an entitlement")
            require(usage(key_value) == before, "Free denial must spend zero quota")
        else:
            require(news(1, key_value)["game_id"] == game(1), f"{plan} must see the canonical game")
            require(usage(key_value) == before + 1, f"{plan} must spend exactly one quota unit")
        if plan == "starter":
            starter = key_value

    operation = api("/v1/openapi.json")["paths"]["/v1/games/{id}/news"]["get"]
    require(operation["security"] == [{"apiKey": []}], "OpenAPI must require a key")
    for suffix, expected in ((4, "untracked"), (5, "fresh"), (6, "stale"), (7, "pending")):
        result = news(suffix, starter, kind="patch")
        require(result["data"] == [] and result["next"] is None and result["coverage"]["status"] == expected,
                f"Expected an empty page with {expected} coverage")
        require((result["coverage"]["last_success_at"] is None) == (expected in ("pending", "untracked")),
                "Coverage must distinguish confirmed checks from missing checks")

    current = post(90101, 808, "  Patch 1.4 — damage  ", "patch", version="1.4", build="112",
                   summary="Update 1.4 reduces the damage value from 30 to 27.",
                   changed_value={"metric": "damage", "before": "30", "after": "27"})
    other_app = post(90102, 808, "Other app patch", "patch")
    same_time = post(90102, 806, "Same time patch", "patch")
    reserved = post(90102, 807, "Reserved hotfix", "hotfix", version="1.4.1")
    unresolved = post(90101, 805, "Event with pending rights", "event", stamp=PUBLISHED - 1000)
    removed = post(90101, 804, "This title will be removed", "news", stamp=PUBLISHED - 2000,
                   summary="This summary will be removed.")

    first = news(3, starter, kind="patch", limit=1)
    require(first["game_id"] == game(1) and first["data"] == [other_app] and first["next"],
            "Merged ID must resolve to the canonical game and preserve the first tie")
    second = news(3, starter, kind="patch", limit=1, cursor=first["next"])
    require(second["data"] == [current] and second["next"], "Second tied page must have the exact public fields")
    last = news(3, starter, kind="patch", limit=1, cursor=second["next"])
    require(last["data"] == [same_time] and last["next"] is None, "Tied pages must terminate without omissions or repeats")
    require(news(3, starter, status=400, kind="event", cursor=first["next"])["error"]["code"] == "invalid_news_cursor",
            "A cursor must remain scoped to its kind")

    initial = news(1, starter)
    require(set(initial) == {"game_id", "coverage", "data", "next"} and initial["coverage"] == first["coverage"],
            "Coverage must be the same across aliases and filters")
    require(initial["data"] == [other_app, current, reserved, same_time, unresolved, removed],
            "History must match the allowlist for clear, reserved and unresolved posts")

    case = "test-site-paid-news"
    api(TAKEDOWNS, admin, status=201, body={"id": case, "source_url": removed["source_url"], "appid": 90101,
         "assigned_to": "fixture-operator", "received_at": int(time.time() * 1000) - 1000})
    api(f"{TAKEDOWNS}/{case}/complete", admin, body={
        "completed_by": "fixture-operator", "verification_ref": "fixture-reference",
    })
    require(news(1, starter)["data"] == [other_app, current, reserved, same_time, unresolved,
            {"source_url": removed["source_url"]}], "A completed takedown must be link-only on the next read")
    require(news(1, starter, kind="news")["data"] == [], "Removed posts must have no filterable kind")
    cursor = news(1, starter, limit=5)["next"]
    require(cursor and news(1, starter, limit=5, cursor=cursor)["data"] == [{"source_url": removed["source_url"]}],
            "The link-only entry must keep a deterministic position after the dated posts")
    publisher_schema = d1(cf, database, "SELECT name FROM sqlite_schema WHERE name='publisher_news_items'")
    if publisher_schema:
        verify_publishers(lambda sql, *params: d1(cf, database, sql, *params), api, news, admin, starter)
    print("Paid news passed on workers.dev. Verified entitlement, exact quota use, pagination, merges, coverage and publication rights.")


def verify_publishers(execute, api, news, admin, starter):
    game_id = game(8)
    url = ("https://blog.playstation.com/2026/12/04/"
           "marvels-wolverine-december-update-out-today-brings-expanded-combat-options-permadeath-mode-and-more/")
    title = "Marvel’s Wolverine December update out today, brings expanded combat options, Permadeath mode, and more"
    stamp = 1_796_400_045_000
    execute("""INSERT INTO games (id,slug,display_name,search_name,display_source)
      VALUES (?,'publisher-proof','Marvel’s Wolverine','marvels wolverine','steam')""", game_id)
    execute("INSERT INTO game_external_ids (provider,external_id,game_id) VALUES ('psn','UP9000-PPSA03671_00-MARVELSWOLVERINE',?)", game_id)
    execute("INSERT INTO publisher_news_sources (source, last_success) VALUES ('playstation-blog',unixepoch()*1000)")
    execute("""INSERT INTO publisher_news_items
      (source,source_url,game_id,title,title_key,published_at,first_seen_at,kind,facts_kind,rights)
      VALUES ('playstation-blog',?,?,?,?,?,?,'news','news','unresolved')""", url, game_id, title, title.lower(), stamp, stamp)
    result = news(8, starter)
    require(result["game_id"] == game_id and result["coverage"]["status"] == "fresh", "Missing publisher-only coverage")
    require(result["data"] == [{"source": "PlayStation Blog", "source_url": url, "title": title, "kind": "news",
                               "published_at": stamp, "version": None, "build": None}], "Publisher must use the shared public fields")
    path = "/v1/admin/news/publisher-takedowns"
    case = "test-site-publisher-news"
    api(path, admin, status=201, body={"id": case, "source_url": url, "assigned_to": "fixture-operator",
                                     "received_at": int(time.time() * 1000) - 1000})
    api(f"{path}/{case}/complete", admin, body={"completed_by": "fixture-operator", "verification_ref": "fixture-reference"})
    require(news(8, starter)["data"] == [{"source_url": url}], "Publisher removal must leave only its official link")
    print("PlayStation Blog passed on the same paid endpoint with source coverage, facts-only output and link-only takedown.")


if __name__ == "__main__":
    main(*sys.argv[1:])
