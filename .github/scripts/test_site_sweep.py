#!/usr/bin/env python3
"""Delete finished parallel test sites on Cloudflare. No AI, stdlib only.

Owner rule 2026-12-04 (via MausBot): test sites live on *.workers.dev only and
are cleaned up automatically. Canonical copy:
t3-handoff/tools/test-site-sweep/test_site_sweep.py

Owner tag = name prefix. Every test-site resource is named
    ts-<project>-<key>[-<role>]
where <key> is `pr<N>` for a pull request or a row slug of lower-case
letters and digits only (no hyphens: the first hyphen after the key starts
the role). The Worker
and its D1 databases, R2 buckets, queues, KV namespaces and Hyperdrive configs
share the `ts-<project>-<key>` prefix, so deleting a key deletes all of it
(Worker secrets go with the Worker).

A key is deleted when ANY of:
  * its PR is merged or closed;
  * nothing under it changed for --idle-hours (default 24);
  * it is older than --max-hours (default 72), counted from first creation;
    a longer-lived site is deleted and recreated, never kept.
A ts- Worker with a custom domain breaks the workers.dev-only rule: the domain
is detached, the site deleted, and the run exits 2 so it shows red.

Env: CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID, GITHUB_TOKEN (PR lookups),
GITHUB_REPOSITORY. Dry run unless --apply or --dispatch.
"""
import argparse, datetime as dt, json, os, re, sys, urllib.error, urllib.parse, urllib.request

CF = "https://api.cloudflare.com/client/v4"
SITE_KEY = re.compile(r"[a-z0-9]{1,38}", re.ASCII)

def http(method, url, token, body=None, ctype="application/json", *, user_agent=None):
    data = None if body is None else (body if isinstance(body, bytes) else json.dumps(body).encode())
    req = urllib.request.Request(url, data=data, method=method)
    req.add_header("Authorization", f"Bearer {token}")
    if user_agent is not None:
        req.add_header("User-Agent", user_agent)
    if data is not None:
        req.add_header("Content-Type", ctype)
    try:
        with urllib.request.urlopen(req, timeout=60) as r:
            raw = r.read()
            try:
                return r.status, (json.loads(raw) if raw else {})
            except ValueError:
                return r.status, {"raw": raw[:300].decode(errors="replace")}
    except urllib.error.HTTPError as e:
        raw = e.read()
        try:
            return e.code, json.loads(raw)
        except Exception:
            return e.code, {"raw": raw[:300].decode(errors="replace")}

def ts(s):
    if not s:
        return None
    s = s.replace("Z", "+00:00")
    s = re.sub(r"\.(\d{6})\d+", r".\1", s)
    d = dt.datetime.fromisoformat(s)
    return d if d.tzinfo else d.replace(tzinfo=dt.timezone.utc)

class Cloudflare:
    def __init__(self, token, account, http=http):
        self.t, self.a, self.http = token, account, http
    def get_all(self, path, key=None):
        out, page, cursor, seen = [], 1, None, set()
        while True:
            sep = "&" if "?" in path else "?"
            q = f"cursor={urllib.parse.quote(cursor)}" if cursor else f"page={page}"
            code, body = self.http("GET", f"{CF}/accounts/{self.a}/{path}{sep}{q}&per_page=100", self.t)
            if code != 200 or body.get("success") is False:
                raise RuntimeError(f"GET {path}: {code} {str(body)[:200]}")
            res = body.get("result") or []
            if isinstance(res, dict):  # R2 buckets
                res = res.get(key or "buckets", [])
            first = json.dumps(res[0], sort_keys=True) if res else None
            if not res or first in seen:  # empty, or an endpoint that ignores paging
                return out
            seen.add(first)
            out += res
            info = body.get("result_info") or {}
            cursor = info.get("cursor") or (info.get("cursors") or {}).get("after")
            if cursor:
                continue
            if (info.get("total_count") is not None and len(out) >= info["total_count"] or
                info.get("total_pages") is not None and page >= info["total_pages"] or
                len(res) < (info.get("per_page") or 100) and
                info.get("total_count") is None and info.get("total_pages") is None and path != "queues"):
                return out
            page += 1
    def delete(self, path):
        code, body = self.http("DELETE", f"{CF}/accounts/{self.a}/{path}", self.t)
        return (code == 404 or code in (200, 204) and body.get("success") is not False), code, body

def owned_resource(name, prefix):
    return name.startswith(prefix) and bool(re.fullmatch(r"[a-z0-9]{1,38}-[a-z0-9]+", name[len(prefix):]))

def inventory(cf, prefix):
    """All ts- resources: list of dicts kind/name/id/time."""
    items = []
    for w in cf.get_all("workers/scripts"):
        if owned_resource(w["id"], prefix):
            items.append({"kind": "worker", "name": w["id"], "id": w["id"],
                          "created": ts(w.get("created_on")), "modified": ts(w.get("modified_on"))})
    for d in cf.get_all("d1/database"):
        if owned_resource(d["name"], prefix):
            items.append({"kind": "d1", "name": d["name"], "id": d["uuid"], "created": ts(d.get("created_at")), "modified": None})
    for b in cf.get_all("r2/buckets"):
        if owned_resource(b["name"], prefix):
            items.append({"kind": "r2", "name": b["name"], "id": b["name"], "created": ts(b.get("creation_date")), "modified": None})
    for q in cf.get_all("queues"):
        if owned_resource(q["queue_name"], prefix):
            items.append({"kind": "queue", "name": q["queue_name"], "id": q["queue_id"],
                          "created": ts(q.get("created_on")), "modified": ts(q.get("modified_on"))})
    for k in cf.get_all("storage/kv/namespaces"):
        if owned_resource(k["title"], prefix):
            items.append({"kind": "kv", "name": k["title"], "id": k["id"], "created": None, "modified": None})
    for h in cf.get_all("hyperdrive/configs"):
        if owned_resource(h["name"], prefix):
            items.append({"kind": "hyperdrive", "name": h["name"], "id": h["id"],
                          "created": ts(h.get("created_on")), "modified": ts(h.get("modified_on"))})
    return items

def site_key(name, prefix):
    return prefix + name[len(prefix):].split("-")[0]

def pr_state(repo, number, token, http=http):
    code, body = http("GET", f"https://api.github.com/repos/{repo}/pulls/{number}", token)
    if code == 404:
        return None
    if code != 200:
        raise RuntimeError(f"GitHub PR #{number} lookup failed: HTTP {code}")
    return "merged" if body.get("merged_at") else body.get("state")

def decide(groups, now, idle_h, max_h, pr_lookup, only=None):
    """groups: key -> items. Returns key -> reason for keys to delete."""
    out = {}
    for key, items in groups.items():
        if only and key != only and not any(i["name"] == only for i in items):
            continue
        times_c = [i["created"] for i in items if i["created"]]
        times_m = [i["modified"] or i["created"] for i in items if (i["modified"] or i["created"])]
        m = re.search(r"-pr([1-9][0-9]{0,9})$", key)
        state = pr_lookup(int(m.group(1))) if m else None
        if state in ("merged", "closed"):
            out[key] = f"PR {state}"
        elif all(item["kind"] == "kv" for item in items):
            out[key] = "orphaned KV"
        elif times_c and now - min(times_c) > dt.timedelta(hours=max_h):
            out[key] = f"older than {max_h} h"
        elif times_m and now - max(times_m) > dt.timedelta(hours=idle_h):
            out[key] = f"idle over {idle_h} h"
    return out

ORDER = {"worker": 0, "queue": 1, "hyperdrive": 2, "kv": 3, "d1": 4, "r2": 5}

def detach_queue_consumers(cf, items):
    workers = {item["name"] for item in items if item["kind"] == "worker"}
    if not workers:
        return
    # Cloudflare refuses to delete a Worker while it consumes a Queue.
    for queue in (item for item in items if item["kind"] == "queue"):
        path = f"queues/{queue['id']}/consumers"
        for consumer in cf.get_all(path):
            if workers.isdisjoint((consumer.get("script"), consumer.get("service"))):
                continue
            ok, code, _ = cf.delete(f"{path}/{consumer['consumer_id']}")
            if not ok:
                raise RuntimeError(f"Could not detach consumer from {queue['name']}: HTTP {code}")
            print(f"  detached Worker consumer from {queue['name']} ({code})")

def remove(cf, item):
    k = item["kind"]
    if k == "worker":
        return cf.delete(f"workers/scripts/{item['id']}?force=true")
    if k == "d1":
        return cf.delete(f"d1/database/{item['id']}")
    if k == "queue":
        return cf.delete(f"queues/{item['id']}")
    if k == "kv":
        return cf.delete(f"storage/kv/namespaces/{item['id']}")
    if k == "hyperdrive":
        return cf.delete(f"hyperdrive/configs/{item['id']}")
    if k == "r2":
        path = f"r2/buckets/{item['id']}"
        result = cf.delete(path)
        if result[1] != 409:
            return result
        # Drain objects after the Worker has been removed. Multipart uploads that
        # are still pending expire under the bucket's existing lifecycle rule.
        for obj in cf.get_all(f"{path}/objects"):
            ok, code, body = cf.delete(f"{path}/objects/{urllib.parse.quote(obj['key'], safe='')}")
            if not ok:
                return ok, code, body
        return cf.delete(path)
    raise ValueError(k)

def custom_domain_breaches(cf, prefix):
    doms = cf.get_all("workers/domains")
    return [d for d in doms if owned_resource(str(d.get("service", "")), prefix)]

def dispatch(repo, token, key):
    status, _ = http("POST", f"https://api.github.com/repos/{repo}/actions/workflows/test-site.yml/dispatches",
                     token, {"ref": "main", "inputs": {"operation": "sweep", "key": key}})
    if status not in (200, 204):
        raise RuntimeError(f"Could not dispatch cleanup for {key}: HTTP {status}")

def main(argv=None, cf=None, now=None, pr_lookup=None):
    ap = argparse.ArgumentParser()
    ap.add_argument("--project", required=True)
    ap.add_argument("--apply", action="store_true")
    ap.add_argument("--idle-hours", type=float, default=24)
    ap.add_argument("--max-hours", type=float, default=72)
    ap.add_argument("--only", help="limit to one site key or resource name")
    ap.add_argument("--delete", action="store_true", help="delete the specified site regardless of age")
    ap.add_argument("--dispatch", action="store_true", help="dispatch due deletions to each site's deploy concurrency group")
    a = ap.parse_args(argv)
    if not re.fullmatch(r"[a-z0-9]+(?:-[a-z0-9]+)*", a.project):
        raise SystemExit("project must be lowercase alphanumeric segments")
    prefix = f"ts-{a.project}-"
    if a.only and (not a.only.startswith(prefix) or not SITE_KEY.fullmatch(site_key(a.only, prefix)[len(prefix):])):
        ap.error("--only must identify a site in this project")
    if a.delete and (not a.only or site_key(a.only, prefix) != a.only):
        ap.error("--delete requires an exact site key in --only")
    if a.dispatch and (a.apply or a.only):
        ap.error("--dispatch must run for the whole project without --apply")
    cf = cf or Cloudflare(os.environ["CLOUDFLARE_API_TOKEN"], os.environ["CLOUDFLARE_ACCOUNT_ID"])
    now = now or dt.datetime.now(dt.timezone.utc)
    repo, gh = os.environ.get("GITHUB_REPOSITORY", ""), os.environ.get("GITHUB_TOKEN", "")
    if pr_lookup is None:
        pr_lookup = (lambda n: pr_state(repo, n, gh)) if repo and gh else (lambda n: None)
    breached = set()
    for d in custom_domain_breaches(cf, prefix):
        key = site_key(d["service"], prefix)
        if a.only and key != site_key(a.only, prefix):
            continue
        print(f"BREACH workers.dev-only: {d.get('service')} has custom domain {d.get('hostname')}")
        breached.add(key)
        if a.apply:
            ok, code, _ = cf.delete(f"workers/domains/{d['id']}")
            if not ok:
                raise RuntimeError(f"Could not detach the test-site domain: HTTP {code}")
    items = inventory(cf, prefix)
    groups = {}
    for i in items:
        groups.setdefault(site_key(i["name"], prefix), []).append(i)
    doomed = {} if a.delete else decide(groups, now, a.idle_hours, a.max_hours, pr_lookup, a.only)
    doomed.update(dict.fromkeys(breached, "custom domain breach"))
    if a.delete:
        doomed[a.only] = "explicit delete"
    for key in sorted(groups):
        print(f"{key}: {len(groups[key])} resources, " + (f"DELETE ({doomed[key]})" if key in doomed else "keep"))
    deleted = failed = 0
    for key, reason in doomed.items():
        if a.dispatch:
            dispatch(repo, gh, key[len(prefix):])
            print(f"  dispatched {key} ({reason})")
            continue
        items = groups.get(key, [])
        if a.apply:
            detach_queue_consumers(cf, items)
        for it in sorted(items, key=lambda i: ORDER[i["kind"]]):
            if not a.apply:
                print(f"  would delete {it['kind']} {it['name']}")
                continue
            ok, code, body = remove(cf, it)
            print(f"  {'deleted' if ok else 'FAILED'} {it['kind']} {it['name']} ({code})")
            deleted += ok; failed += (not ok)
            if not ok and it["kind"] == "worker":
                break
    print(f"summary: {len(groups)} test sites, {len(doomed)} due, {deleted} resources deleted, {failed} failed")
    if a.apply and not failed and doomed:
        remaining = [i["name"] for i in inventory(cf, prefix) if site_key(i["name"], prefix) in doomed]
        if remaining:
            print(f"Still present after deletion: {', '.join(remaining)}")
            failed += len(remaining)
    return 2 if breached else int(bool(failed))

if __name__ == "__main__":
    sys.exit(main())
