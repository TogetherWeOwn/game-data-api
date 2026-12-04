"""Verify demand, signed ingest and attribution on a disposable Game Data API Worker."""
import hashlib
import hmac
import json
import os
import re
import sys
import time
from urllib.error import HTTPError
from urllib.request import HTTPRedirectHandler, Request, build_opener

from test_site_deploy import PREFIX, worker_secrets
from test_site_price_alerts import SMOKE_USER_AGENT, d1, named
from test_site_sweep import Cloudflare, SITE_KEY

DAY_MS = 86_400_000
BASE = "12345678-1000-4000-8000-000000000001"
EDITION = "12345678-1000-4000-8000-000000000002"
UNREQUESTED = "12345678-1000-4000-8000-000000000003"
INGEST = "/v1/ingest/age-ratings"
ATTRIBUTION = "Ratings sourced from the public ESRB/PEGI/USK sites; not affiliated."
# Synthetic fixture values only. These calls never contact the rating boards.
FACTS = {
    "ESRB": {"rating": "Mature 17+", "descriptors": ["Blood and Gore"],
             "source_url": "https://www.esrb.org/ratings/36949/cyberpunk-2077/"},
    "PEGI": {"rating": "PEGI 18", "descriptors": ["Violence"],
             "source_url": "https://pegi.info/search-pegi?q=Cyberpunk%202077"},
    "USK": {"rating": "USK 18", "descriptors": [], "rating_date": "2020-12-01",
            "source_url": "https://usk.de/en/search-for-title/?title=Cyberpunk%202077"},
}


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def require(condition, label):
    if not condition:
        raise RuntimeError(label)


def main(key, url):
    require(bool(SITE_KEY.fullmatch(key)), "Expected a test-site key")
    site = PREFIX + key
    require(bool(re.fullmatch(rf"https://{site}-api\.[a-z0-9-]+\.workers\.dev", url)),
            "Expected the isolated workers.dev origin")
    cf = Cloudflare(os.environ["CLOUDFLARE_API_TOKEN"], os.environ["CLOUDFLARE_ACCOUNT_ID"])
    database = named(cf, "d1/database", "name", f"{site}-db", "uuid")
    seed = os.environ.pop("TEST_SITE_SIGNING_SEED")
    signer = worker_secrets(key, seed)["INGEST_KEY_AGE_RATINGS"]
    admin = hmac.new(seed.encode(), f"game-data-api/test-site/v1/{key}/admin-token".encode(),
                     hashlib.sha256).hexdigest()
    stamp = 0

    def query(sql, *params):
        return d1(cf, database, sql, *params)

    def api(method, path, body=None, token=None, expected=200):
        nonlocal stamp
        payload = json.dumps(body).encode() if body is not None else None
        headers = {"User-Agent": SMOKE_USER_AGENT, "Content-Type": "application/json"}
        if token:
            headers["Authorization"] = f"Bearer {token}"
        if path == INGEST:
            stamp = max(int(time.time() * 1000), stamp + 1)
            headers["X-GDA-Timestamp"] = str(stamp)
            message = f"{stamp}.age-ratings.".encode() + payload
            headers["X-GDA-Signature"] = hmac.new(signer.encode(), message, hashlib.sha256).hexdigest()
        req = Request(url + path, data=payload, headers=headers, method=method)
        try:
            response = build_opener(NoRedirect()).open(req, timeout=15)
        except HTTPError as exc:
            response = exc
        with response:
            require(response.status == expected, f"{method} {path}: HTTP {response.status}, expected {expected}")
            return json.load(response)

    def due(board):
        job = api("POST", INGEST, {"type": "due", "board": board})["job"]
        if job:
            print(json.dumps({field: job[field] for field in ("game_id", "board", "reason", "url")}), flush=True)
        return job

    def submit(job, facts, expected=200):
        return api("POST", INGEST, {"type": "result", "lease": job["lease"], "facts": facts}, expected=expected)

    def path(game):
        return f"/v1/games/{game}/age-ratings"

    for game, title, steam in (
        (BASE, "Cyberpunk 2077", "1091500"),
        (EDITION, "Cyberpunk 2077: Ultimate Edition", None),
        (UNREQUESTED, "The Witcher 3: Wild Hunt", "292030"),
    ):
        query("INSERT INTO games (id, slug, display_name, search_name, display_source) VALUES (?, ?, ?, ?, 'steam')",
              game, game, title, title.lower())
        if steam:
            query("INSERT INTO game_external_ids (provider, external_id, game_id) VALUES ('steam', ?, ?)", steam, game)

    paid = api("POST", "/v1/admin/accounts", {"name": "Ratings proof", "plan": "starter"}, admin, 201)["key"]["secret"]
    free = api("POST", "/v1/admin/accounts", {"name": "Ratings Free proof", "plan": "free"}, admin, 201)["key"]["secret"]
    api("POST", path(BASE), token=free, expected=403)
    for game in (BASE, EDITION, UNREQUESTED):
        read = api("GET", path(game), token=paid)["data"]
        require({row["status"] for row in read["coverage"]} == {"unknown"}, "Unrequested coverage must be unknown")
    api("POST", path(EDITION), token=paid)
    require(all(due(board) is None for board in FACTS), "Reads and an unsupported edition must not claim work")
    read = api("POST", path(BASE), token=paid)["data"]
    require({row["status"] for row in read["coverage"]} == {"pending"}, "A supported request must enqueue each board")

    # Move only the synthetic release forward, then cross it without waiting on the wall clock.
    query("UPDATE board_rating_jobs SET release_at = ? WHERE game_id = ?", int(time.time() * 1000) + DAY_MS, BASE)
    for board, facts in FACTS.items():
        job = due(board)
        require(job and job["game_id"] == BASE and job["reason"] == "initial", "Expected only the requested base game")
        require(due(board) is None, "A leased board job must not be issued twice")
        submit(job, dict(facts, summary="unlicensed prose"), 400)
        submit(job, facts)
        submit(job, facts, 409)

    read = api("GET", path(BASE), token=paid)["data"]
    require(read["attribution"] == ATTRIBUTION and read["platform"] == "Windows PC", "Missing scope or credit")
    for row in read["coverage"]:
        facts = {k: v for k, v in row.items() if k not in ("board", "market", "status", "checked_at")}
        require(row["status"] == "verified" and row["checked_at"].endswith("Z") and
                row["market"] and facts == FACTS[row["board"]], "Verified response fields differ from the fixture")
    require({row["status"] for row in api("GET", path(EDITION), token=paid)["data"]["coverage"]} == {"unknown"},
            "The base game's evidence must not appear on the edition")

    query("UPDATE board_rating_jobs SET release_at = checked_at + 1, due_at = checked_at + 1, started_at = 0 WHERE game_id = ?", BASE)
    job = due("ESRB")
    require(job and job["game_id"] == BASE and job["reason"] == "release", "Expected a release check")
    submit(job, FACTS["ESRB"])
    rows = query("SELECT due_at - checked_at AS gap FROM board_rating_jobs WHERE game_id = ? AND board = 'ESRB'", BASE)
    require(rows[0]["gap"] == 90 * DAY_MS and due("ESRB") is None, "Expected a 90-day refresh")
    query("UPDATE board_rating_jobs SET due_at = 0, started_at = 0 WHERE game_id = ? AND board = 'ESRB'", BASE)
    job = due("ESRB")
    require(job and job["game_id"] == BASE and job["reason"] == "refresh", "Expected only the requested game's refresh")
    submit(job, FACTS["ESRB"])
    require(query("SELECT DISTINCT game_id FROM board_rating_jobs") == [{"game_id": BASE}], "Unrequested game was collected")
    require(ATTRIBUTION in json.dumps(api("GET", "/v1/openapi.json")), "API docs are missing the credit")
    print("Age ratings passed: Starter+ gate, edition isolation, unknown coverage, verified fields and cadence.")


if __name__ == "__main__":
    main(*sys.argv[1:])
