"""Verify Starter+ Cyberpunk 2077 macOS requirements on a disposable Game Data API Worker."""

import hmac
import json
import os
from pathlib import Path
import re
import sys
from urllib.error import HTTPError
from urllib.request import HTTPRedirectHandler, Request, build_opener

from test_site_deploy import PREFIX
from test_site_price_alerts import SMOKE_USER_AGENT
from test_site_sweep import SITE_KEY

EVIDENCE = Path("docs/evidence/system-requirements/cyberpunk-2077-macos.json")
APP = "1091500"
PATH = f"/v1/games/external/steam/{APP}/system-requirements"


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def require(condition, label):
    if not condition:
        raise RuntimeError(label)


def main(key, url):
    require(bool(SITE_KEY.fullmatch(key)), "Expected a test-site key")
    require(bool(re.fullmatch(rf"https://{PREFIX}{key}-api\.[a-z0-9-]+\.workers\.dev", url)),
            "Expected the isolated workers.dev origin")
    seed = os.environ.pop("TEST_SITE_SIGNING_SEED")
    admin = hmac.digest(seed.encode(), f"game-data-api/test-site/v1/{key}/admin-token".encode(), "sha256").hex()
    opener = build_opener(NoRedirect())
    evidence = json.loads(EVIDENCE.read_text())

    def api(path, token=None, *, status=200, body=None):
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
            if status == 200 and path == PATH:
                require(response.headers.get("Cache-Control") == "no-store", "Requirements must use no-store")
            return json.load(response)

    def issue(plan):
        return api("/v1/admin/accounts", admin, status=201, body={"name": f"Requirements proof {plan}", "plan": plan})["key"]["secret"]

    def used(token):
        # A lease stays in `reserved` until it is returned, so only the sum is exact right after a request.
        quota = api("/v1/usage", token)["quota"]
        return quota["used"] + quota["reserved"]

    require(api(PATH, status=401)["error"]["code"] == "missing_api_key", "Expected an API key challenge")
    free = issue("free")
    before = used(free)
    require(api(PATH, free, status=403)["error"]["code"] == "entitlement_required", "Free must need an entitlement")
    require(used(free) == before, "Free denial must spend zero quota")

    starter = issue("starter")
    before = used(starter)
    data = api(PATH, starter)["data"]
    require(used(starter) == before + 1, "Starter must spend exactly one quota unit")
    require(data["steam_app_id"] == APP, "Expected the Cyberpunk 2077 app")

    source = {key_: evidence["source"][key_] for key_ in ("publisher", "url", "checked_at")}

    def fact(value):
        return {"value": value, "source": source}

    def is_mac(profile):
        return any(entry["value"]["family"] == "macOS" for entry in profile.get("os", []))

    mac = [profile for profile in data["profiles"] if is_mac(profile)]
    windows = [profile for profile in data["profiles"] if profile not in mac]
    require(len(mac) == 4 and len(windows) > 0, "Expected four macOS profiles after the Windows profiles")
    require(data["profiles"][:len(windows)] == windows, "Windows profiles must come first")
    require(all("edition" not in profile and "product" not in profile for profile in windows),
            "Windows profiles must carry no edition or product scope")
    shared = evidence["shared"]
    for index, profile in enumerate(mac):
        tier = evidence["profiles"][index // 2]
        app_store = index % 2 == 0
        storage = {**(shared["storage"]["apple-app-store"] if app_store else shared["storage"]["steam"]),
                   "storefronts": ["Apple App Store"] if app_store else ["Epic Games Store", "GOG", "Steam"],
                   "extra_install_space": True}
        require(profile == {
            "tier": fact(tier["tier"]),
            "edition": fact(evidence["scope"]["edition"]),
            "product": fact(evidence["scope"]["product"]),
            "os": [fact(shared["os"])],
            "cpu": [fact(cpu) for cpu in tier["cpu"]],
            "ram": fact(tier["ram"]),
            "storage": fact(storage),
            "target": fact(tier["target"]),
        }, f"macOS profile {index + 1} differs from the reviewed evidence")

    unrelated = api("/v1/games/external/steam/1245620/system-requirements", starter)["data"]["profiles"]
    require(unrelated and all("edition" not in profile and "product" not in profile for profile in unrelated),
            "Another game must keep its unscoped profiles")

    spec = api("/v1/openapi.json")
    operation = spec["paths"]["/v1/games/external/steam/{appId}/system-requirements"]["get"]
    require(operation["security"] == [{"apiKey": []}], "OpenAPI must require a key")
    schema = json.dumps(operation["responses"]["200"])
    require('"Ultimate Edition"' in schema and '"bundle"' in schema and '"resolutions"' in schema,
            "OpenAPI must describe the Ultimate Edition label, the product scope and display targets")
    example = json.dumps(operation["responses"]["200"]["content"]["application/json"]["examples"]["default"]["value"])
    require('"product"' in example and '"Ultimate Edition"' in example and '"storefronts"' in example,
            "OpenAPI example must show the new fields")
    print("System requirements passed on workers.dev: Free denial, Starter access counted once, four edition-scoped macOS profiles, Windows unchanged.")


if __name__ == "__main__":
    main(*sys.argv[1:])
