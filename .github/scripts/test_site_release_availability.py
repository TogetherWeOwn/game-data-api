"""Run keyed release-availability acceptance on one disposable workers.dev site."""
from datetime import datetime
import hashlib
import hmac
from http.client import HTTPSConnection
import json
import os
from pathlib import Path
import re
import sys

from test_site_price_alerts import SMOKE_USER_AGENT, d1, named
from test_site_sweep import Cloudflare, SITE_KEY

GAME_ID = "b8a60000-1000-4000-8000-000000000001"
UNMAPPED_ID = "b8a60000-1000-4000-8000-000000000002"
STEAM_DATE_APPS = ("1245620", "1888160", "782330")
STEAM_DATE_CONTROL = "289070"


def require(condition, label):
    if not condition:
        raise RuntimeError(label)


def verify_steam_date_evidence(query, api, starter):
    manifest = json.loads(Path("test/fixtures/catalog/steam-date-evidence.json").read_text())
    coordinates = {(app, market) for app in STEAM_DATE_APPS for market in ("jp", "us")}
    require(len(manifest) == len(coordinates) and
            {(row["product_id"], row["market"]) for row in manifest} == coordinates,
            "Expected the six reviewed Steam app and market pairs")

    game_ids = {}
    for index, app in enumerate((*STEAM_DATE_APPS, STEAM_DATE_CONTROL), start=10):
        game_id = f"b8a60000-1000-4000-8000-{index:012d}"
        name = f"steam-date-proof-{app}"
        query("""INSERT INTO games (id, slug, display_name, search_name, display_source)
                 VALUES (?, ?, ?, ?, 'steam')""", game_id, name, name, name)
        query("INSERT INTO game_external_ids (provider, external_id, game_id) VALUES ('steam', ?, ?)", app, game_id)
        mapped = api(f"/v1/games/external/steam/{app}", starter)["data"]["id"]
        require(mapped == game_id, f"Steam app {app} resolved to a different game")
        game_ids[app] = mapped

    expected = {app: [] for app in game_ids}
    for row in manifest:
        app, market = row["product_id"], row["market"]
        require((row["store"], row["namespace"], row["platform"]) == ("steam", "app", "windows") and
                row["source_url"] == f"https://store.steampowered.com/api/appdetails?appids={app}&cc={market}&l=en",
                f"Invalid Steam evidence source for {app}/{market}")
        checked_at = datetime.fromisoformat(row["checked_at"])
        query("""INSERT INTO release_availability
                 (store, namespace, product_id, market, platform, observation, checked_at, release_date)
                 VALUES ('steam', 'app', ?, ?, 'windows', 'listed', ?, ?)""",
              app, market, round(checked_at.timestamp() * 1000), row["release_date"])

        source = {"name": "Steam", "url": f"https://store.steampowered.com/app/{app}/?cc={market}"}
        expected[app].append({
            "product": {"store": "steam", "namespace": "app", "id": app},
            "market": market, "platform": "windows", "status": "unknown", "checked_at": row["checked_at"],
            "source": source, "release": {"date": row["release_date"], "source": {"kind": "store", **source}},
            "purchase": {"status": "unknown", "last_observed_at": row["checked_at"], "source": source},
        })

    for app, game_id in game_ids.items():
        path = f"/v1/games/{game_id}/availability?store=steam&platform=windows"
        data = api(path, starter)["data"]
        require(data["game_id"] == game_id and data["coverage"] == ("observed" if expected[app] else "unknown") and
                data["availability"] == sorted(expected[app], key=lambda row: row["market"]),
                f"Steam Starter availability differs from the reviewed evidence for app {app}")
    print("Steam release-date manifest passed: six source-linked US and JP observations and the mapped negative control.")


def main(key, url):
    require(bool(SITE_KEY.fullmatch(key)), "Expected a test-site key")
    site = f"ts-game-data-api-{key}"
    match = re.fullmatch(rf"https://({site}-api\.[a-z0-9-]+\.workers\.dev)", url)
    require(match is not None, "Expected the isolated workers.dev origin")
    cf = Cloudflare(os.environ["CLOUDFLARE_API_TOKEN"], os.environ["CLOUDFLARE_ACCOUNT_ID"])
    database = named(cf, "d1/database", "name", f"{site}-db", "uuid")
    seed = os.environ.pop("TEST_SITE_SIGNING_SEED")
    admin = hmac.new(seed.encode(), f"game-data-api/test-site/v1/{key}/admin-token".encode(),
                     hashlib.sha256).hexdigest()

    def query(sql, *params):
        return d1(cf, database, sql, *params)

    fixture = Path("test/fixtures/catalog/release-availability.sql").read_text()
    for statement in fixture.split(";"):
        if statement.strip():
            query(statement.strip())

    def api(path, token=None, expected=200, body=None):
        headers = {"User-Agent": SMOKE_USER_AGENT, "Content-Type": "application/json"}
        if token is not None:
            headers["Authorization"] = f"Bearer {token}"
        conn = HTTPSConnection(match[1], timeout=15)
        try:
            conn.request("GET" if body is None else "POST", path,
                         None if body is None else json.dumps(body), headers)
            response = conn.getresponse()
            require(response.status == expected, f"{path}: HTTP {response.status}, expected {expected}")
            return json.load(response)
        finally:
            conn.close()

    def issue(plan):
        return api("/v1/admin/accounts", admin, 201, {"name": f"Availability proof {plan}", "plan": plan})["key"]["secret"]

    path = f"/v1/games/{GAME_ID}"
    free, paid = issue("free"), issue("starter")
    api(f"{path}/availability", expected=401)
    api(f"{path}/availability", free, 403)
    platforms = api(f"{path}/platforms", free)["data"]["platforms"]
    require({item["platform"] for item in platforms} == {"windows", "macos", "xbox-one", "xbox-series"},
            "Free platform discovery differs from fixture")
    require(all(set(item) == {"platform", "product", "source"} for item in platforms),
            "Free platform views contain extra facts")

    data = api(f"{path}/availability?view=display", paid)["data"]
    rows = {(row["product"]["store"], row["market"], row["platform"]): row for row in data["availability"]}
    require({row["status"] for row in rows.values()} == {"available", "upcoming", "delisted", "unknown"},
            "Expected all four release states")
    require(rows["steam", "us", "windows"]["status"] == "available", "Missing confirmed Steam purchase")
    require(rows["steam", "ca", "windows"]["status"] == "delisted", "Missing official delisting")
    require(rows["steam", "de", "windows"]["status"] == "unknown", "Missing price must leave release state unknown")
    require(rows["xbox", "us", "xbox-series"]["status"] == "available", "Missing platform-specific Xbox evidence")
    require(rows["steam", "jp", "macos"]["release"]["date"] == "2099-10-31", "Date-only precision changed")
    release = rows["steam", "us", "macos"]["release"]
    require(release == {"time": "2099-10-30T20:30:00-07:00", "source": {
        "kind": "publisher_announcement", "name": "CD PROJEKT RED",
        "url": "https://steamcommunity.com/games/409810001/announcements/detail/1805431065307946",
    }}, "Publisher facts or offset changed")
    require(all(set(row) == {"product", "market", "platform", "status", "checked_at", "source", "release", "purchase"}
                for row in rows.values()), "Release views contain extra output fields")
    require(rows["steam", "ca", "windows"]["purchase"]["status"] == "not_sold", "Missing delisted purchase state")
    require(rows["xbox", "gb", "xbox-one"]["purchase"]["status"] == "not_sold",
            "An inconclusive Xbox response must preserve a delisting")
    require(rows["steam", "jp", "windows"]["purchase"]["status"] == "unknown", "Stale price must be unknown")
    require(not re.search(r"IGDB-only|1234567890|[Pp]ress|co123|sc123|raw/", json.dumps(data)),
            "Non-store source material appeared in the paid projection")
    unknown = api(f"/v1/games/{UNMAPPED_ID}/availability?store=steam&market=us&platform=windows", paid)["data"]
    require(unknown["coverage"] == "unknown" and unknown["availability"] == [], "Unmapped coverage must stay unknown")
    batch = "/v1/games/availability"
    request = {"ids": [GAME_ID, UNMAPPED_ID], "market": "de"}
    api(batch, free, 403, request)
    observed, absent = api(batch, paid, 200, request)["items"]
    require(observed["availability"][0]["status"] == "not_sold" and absent["availability"] == [],
            "Batch availability must distinguish store negatives from missing observations")
    print("Release availability passed on workers.dev: Free and Starter projections, four states, regional dates, source links.")
    verify_steam_date_evidence(query, api, paid)


if __name__ == "__main__":
    main(*sys.argv[1:])
