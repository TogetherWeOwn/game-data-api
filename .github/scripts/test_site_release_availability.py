"""Run keyed release-availability acceptance on one disposable workers.dev site."""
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


def require(condition, label):
    if not condition:
        raise RuntimeError(label)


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

    fixture = Path("test/fixtures/catalog/release-availability.sql").read_text()
    for statement in fixture.split(";"):
        if statement.strip():
            d1(cf, database, statement.strip())

    def api(path, token=None, expected=200, account=None):
        headers = {"User-Agent": SMOKE_USER_AGENT, "Content-Type": "application/json"}
        if token is not None:
            headers["Authorization"] = f"Bearer {token}"
        conn = HTTPSConnection(match[1], timeout=15)
        try:
            conn.request("GET" if account is None else "POST", path,
                         None if account is None else json.dumps(account), headers)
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
    require(rows["steam", "de", "windows"]["status"] == "unknown", "Missing price must be unknown")
    require(rows["xbox", "us", "xbox-series"]["status"] == "available", "Missing platform-specific Xbox evidence")
    require(rows["steam", "jp", "macos"]["release"]["date"] == "2099-10-31", "Date-only precision changed")
    release = rows["steam", "us", "macos"]["release"]
    require(release == {"time": "2099-10-30T20:30:00-07:00", "source": {
        "kind": "publisher_announcement", "name": "CD PROJEKT RED",
        "url": "https://steamcommunity.com/games/409810001/announcements/detail/1805431065307946",
    }}, "Publisher facts or offset changed")
    require(all(set(row) == {"product", "market", "platform", "status", "checked_at", "source", "release"}
                for row in rows.values()), "Release views contain extra output fields")
    require(not re.search(r"IGDB-only|1234567890|[Pp]ress|co123|sc123|raw/", json.dumps(data)),
            "Non-store source material appeared in the paid projection")
    unknown = api(f"/v1/games/{UNMAPPED_ID}/availability?store=steam&market=us&platform=windows", paid)["data"]
    require(unknown["coverage"] == "unknown" and unknown["availability"] == [], "Unmapped coverage must stay unknown")
    print("Release availability passed on workers.dev: Free and Starter projections, four states, regional dates, source links.")


if __name__ == "__main__":
    main(*sys.argv[1:])
