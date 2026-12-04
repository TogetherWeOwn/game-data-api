"""Create a throwaway Worker, reach it, sweep it, and verify removal."""
import argparse
import json
import os
import time
import urllib.error
import urllib.request
import uuid

import test_site_sweep as sweep
from test_site_deploy import request


def probe(url):
    req = urllib.request.Request(url, headers={"User-Agent": "game-data-api-test-site-selftest/1.0"})
    try:
        with urllib.request.urlopen(req, timeout=10) as response:
            return response.status, response.read(64) == b"test-site ok"
    except urllib.error.HTTPError as error:
        return error.code, False
    except OSError:
        return None, False


def wait_for(url, expected, consecutive=1):
    matches = 0
    deadline = time.monotonic() + 240  # A workers.dev address can take a few minutes to propagate.
    while True:
        status, reachable = probe(url)
        matched = status == 200 and reachable if expected else status == 404
        matches = matches + 1 if matched else 0
        if matches >= consecutive:
            return
        if time.monotonic() >= deadline:
            raise RuntimeError(f"Unexpected reachability at {url}: last HTTP status {status}")
        time.sleep(5)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--project", required=True, choices=["game-data-api"])
    project = parser.parse_args().project
    cf = sweep.Cloudflare(os.environ["CLOUDFLARE_API_TOKEN"], os.environ["CLOUDFLARE_ACCOUNT_ID"])
    subdomain = request(cf, "GET", "workers/subdomain")["subdomain"]
    sweep.custom_domain_breaches(cf, f"ts-{project}-")
    name = f"ts-{project}-selftest{uuid.uuid4().hex[:12]}-api"
    url = f"https://{name}.{subdomain}.workers.dev/"
    script = f"workers/scripts/{name}"
    boundary = uuid.uuid4().hex
    meta = json.dumps({"main_module": "w.mjs", "compatibility_date": "2026-10-01"})
    code = 'export default { fetch() { return new Response("test-site ok") } }'
    body = (
        f"--{boundary}\r\nContent-Disposition: form-data; name=\"metadata\"\r\n"
        f"Content-Type: application/json\r\n\r\n{meta}\r\n"
        f"--{boundary}\r\nContent-Disposition: form-data; name=\"w.mjs\"; filename=\"w.mjs\"\r\n"
        f"Content-Type: application/javascript+module\r\n\r\n{code}\r\n--{boundary}--\r\n"
    ).encode()
    try:
        status, _ = cf.http("PUT", f"{sweep.CF}/accounts/{cf.a}/{script}", cf.t, body,
                            f"multipart/form-data; boundary={boundary}")
        if status != 200:
            raise RuntimeError(f"Self-test Worker creation failed: HTTP {status}")
        request(cf, "POST", f"{script}/subdomain", {"enabled": True, "previews_enabled": False})
        wait_for(url, True)
        print(f"created and reached {url}", flush=True)
        if sweep.main(["--project", project, "--apply", "--only", name, "--max-hours", "0"], cf=cf):
            raise RuntimeError("Self-test sweep failed")
        status, _ = cf.http("GET", f"{sweep.CF}/accounts/{cf.a}/{script}/settings", cf.t)
        if status != 404:
            raise RuntimeError(f"Worker still present after sweep: HTTP {status}")
        wait_for(url, False, consecutive=2)
    finally:
        ok, status, _ = cf.delete(f"{script}?force=true")
        if not ok:
            raise RuntimeError(f"Self-test fallback cleanup failed: HTTP {status}")
    print(f"SELFTEST PASS: sweep deleted {name}; its workers.dev address no longer answers")


if __name__ == "__main__":
    main()
