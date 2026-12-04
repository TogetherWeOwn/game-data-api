"""Inventory and delete the isolated Code Mode trial resources."""

import argparse
import datetime as dt
import json
import os
from pathlib import Path
import sys

from test_site_sweep import CF, Cloudflare, ts

NAME = "ts-gda-codemode"


def named(value):
    return value == NAME or value.startswith(NAME + "-")


def inventory(cf):
    workers = [worker["id"] for worker in cf.get_all("workers/scripts") if named(worker["id"])]
    databases = [db for db in cf.get_all("d1/database") if named(db["name"])]
    domains = [d for d in cf.get_all("workers/domains") if named(d["service"])]
    secrets = {worker: [secret["name"] for secret in cf.get_all(f"workers/scripts/{worker}/secrets")]
               for worker in workers}
    print(json.dumps({
        "workers": workers,
        "d1": [db["name"] for db in databases],
        "secrets": secrets,
        "custom_domains": [domain["hostname"] for domain in domains],
    }))
    return workers, databases, domains


def remove(cf, path):
    ok, status, _ = cf.delete(path)
    if not ok:
        raise RuntimeError(f"Cloudflare could not delete {path}: HTTP {status}")
    print(f"DELETE {path}: HTTP {status}")


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("operation", choices=("absent", "verify", "delete", "expire"))
    operation = parser.parse_args().operation
    cf = Cloudflare(os.environ["CLOUDFLARE_API_TOKEN"], os.environ["CLOUDFLARE_ACCOUNT_ID"])
    workers, databases, domains = inventory(cf)
    if operation == "absent":
        return int(bool(workers or databases or domains))
    if operation == "verify":
        if workers != [NAME] or databases or domains:
            return 1
        status, response = cf.http("GET", f"{CF}/accounts/{cf.a}/workers/subdomain", cf.t)
        if status != 200 or not response.get("success"):
            return 1
        print(f"https://{NAME}.{response['result']['subdomain']}.workers.dev")
        return 0
    if operation == "expire" and not domains:
        report = Path("docs/trials/dw-codemode.md")
        if report.is_file() and "\n**Decision** Keep.\n" in report.read_text():
            return 0
        cutoff = dt.datetime.now(dt.timezone.utc) - dt.timedelta(hours=24)
        worker_times = [ts(row.get("modified_on") or row.get("created_on"))
                        for row in cf.get_all("workers/scripts") if named(row["id"])]
        db_times = [ts(db.get("created_at")) for db in databases]
        if not any(date is not None and date < cutoff for date in worker_times + db_times):
            return 0
    for domain in domains:
        remove(cf, f"workers/domains/{domain['id']}")
    for worker in workers:
        remove(cf, f"workers/scripts/{worker}")
    for db in databases:
        remove(cf, f"d1/database/{db['uuid']}")
    remaining = inventory(cf)
    return int(bool(domains) or any(remaining))


if __name__ == "__main__":
    sys.exit(main())
