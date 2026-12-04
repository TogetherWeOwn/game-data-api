# Dynamic Workers Code Mode trial

**Decision** Drop. Code Mode used 80.8% fewer tokens across the ten tasks, but correctness fell from 10/10 to 8/10. The trial required at least 40% fewer tokens at equal correctness. The Code Mode catalog refresh and Stripe status snippets returned HTTP 422, so neither produced an answer. The eight pairs with correct answers in both arms used 76.1% fewer tokens with Code Mode.

| Measure | Raw JSON | Code Mode |
|---|---:|---:|
| Input tokens | 48,823 | 8,283 |
| Output tokens | 621 | 1,211 |
| Total tokens | 49,444 | 9,494 |
| Estimated inference dollars, ten tasks | $0.10386 | $0.02868 |
| Estimated inference dollars per task | $0.01039 | $0.00287 |
| Correct answers | 10/10 | 8/10 |
| Median wall time per task | 3.31 s | 4.28 s |

## Paired results

| Operator question | Before input / output | After input / output | Before / after USD | Before / after wall s | Before / after correct |
|---|---:|---:|---:|---:|:---:|
| Pending or stale price freshness by store | 6,500 / 56 | 911 / 138 | $0.01356 / $0.00320 | 15.72 / 4.66 | Yes / Yes |
| Home-line stores with failed refresh batches today | 6,935 / 42 | 908 / 125 | $0.01429 / $0.00307 | 2.96 / 4.59 | Yes / Yes |
| Mapping gaps for Battle.net, EA and Ubisoft | 897 / 130 | 981 / 203 | $0.00309 / $0.00399 | 4.41 / 6.48 | Yes / Yes |
| Sustained refresh-queue backlog threshold | 970 / 40 | 922 / 99 | $0.00234 / $0.00283 | 2.79 / 3.96 | Yes / Yes |
| Top three staging Worker error groups | 965 / 84 | 1,093 / 248 | $0.00277 / $0.00467 | 3.65 / 25.05 | Yes / Yes |
| Failing canaries and passing canaries with closed gates | 6,526 / 55 | 962 / 163 | $0.01360 / $0.00355 | 3.51 / 5.40 | Yes / Yes |
| Stores in block backoff | 6,502 / 24 | 884 / 109 | $0.01324 / $0.00286 | 2.43 / 3.96 | Yes / Yes |
| Steam, GOG and IGDB last completed refresh | 6,512 / 90 | 389 / 24 | $0.01392 / $0.00102 | 3.82 / 1.44 | Yes / No |
| IGDB dump probe status and date | 6,492 / 41 | 838 / 73 | $0.01339 / $0.00241 | 2.87 / 3.61 | Yes / Yes |
| Staging build, Stripe mode and webhook verification | 6,524 / 59 | 395 / 29 | $0.01364 / $0.00108 | 3.11 / 1.47 | Yes / No |

## Method

The ten questions come from recurring staging checks for public status and freshness, collector runs, cross-store mapping, queue and Worker errors, canary gates and block backoff, catalog sync, the IGDB dump probe, and the Stripe release check. The cohort was committed before snapshot capture. [Questions and scoring](../../scripts/dw-codemode/questions.mjs)

Both arms requested high reasoning effort from the same `gpt-6.2-sol` gateway model and used the same frozen staging inputs. The raw arm gave the model JSON from its selected status sources. The Code Mode arm gave the model one `run_code` tool. Sol wrote a JavaScript function body that read and summarized the same JSON inside a Dynamic Worker, then used the result to answer. Each pair alternated which arm ran first. Token counts include every model call for each arm. The two Code Mode arms that received HTTP 422 stopped after their first model call, and successful Code Mode arms made two calls. Correctness is an exact JSON comparison against independently computed answers. Wall time includes the model calls, the tool, and any gateway backoff. Snapshot capture and deployment are shared setup and excluded.

Inference dollars are estimates at the published Sol rates per million tokens of $2 uncached input, $0.10 cache reads, $2.50 cache writes, and $10 output. Rate-limited requests returned no usage. The measurement runner allowed up to five retries and respected gateway retry hints up to 30 seconds. [Model pricing](https://openrouter.ai/api/v1/models)

The snapshot contains staging health, read-only D1 counts for refresh and mapping, and grouped Cloudflare queue and Worker-error metrics. The Worker has no database connection. The Dynamic Worker receives only a read-only RPC binding over the frozen snapshot, with `globalOutbound: null`, 20 ms CPU, four subrequests, and a three-second wait deadline. Live smoke returned HTTP 401 unauthenticated, returned a staging data value when authorized, and rejected outbound `fetch` to the live staging health URL. [Setup PR](https://github.com/TogetherWeOwn/game-data-api/pull/146) · [Capture, deploy, and inventory](https://github.com/TogetherWeOwn/game-data-api/actions/runs/47412475335)

The snapshot was captured at 19:51:19 UTC on 2026-12-04 from staging build `87265dc2cf0095df30bb2d2ae00c52497c06b9cc`. Scoring started at 19:54:28 UTC and ended around 19:56:15 UTC based on the recorded task durations. Snapshot SHA-256 was `ed3d525d81a0519c4308bd52aee0c5903a5cdd7bb97849796cf3ce8e58156a29`.

## Cloudflare usage

The trial created **11 unique Dynamic Workers**, one for each of the ten measured `run_code` calls and one live smoke. Every `LOADER.load` invocation creates a distinct Worker. The six-minute Cloudflare account billing window reported 12 distinct Dynamic Workers. That dataset has time filters and covers all scripts, so the trial count comes from the authenticated calls. The script-filtered endpoint metrics confirm nine HTTP 200 responses and two HTTP 422 responses. [Dynamic Worker billing](https://developers.cloudflare.com/dynamic-workers/pricing/)

| Cloudflare analytics for `ts-gda-codemode`, 19:51–19:57 UTC | Invocations | Startup CPU | Execution CPU |
|---|---:|---:|---:|
| Fetch | 13 | 10.919 ms | 20.955 ms |
| RPC | 12 | 37.937 ms | 2.230 ms |
| Total attributed to trial script | 25 | 48.856 ms | 23.185 ms |

The metrics came from a local `capture.mjs metrics` run with explicit start and end times and the staging read-only analytics credential. Cloudflare reports script-scoped `startupCpuTimeUs` separately from `cpuTimeUs`. The script totals include the loader and its RPC entrypoint. The API does not expose a sandbox-only startup subtotal by owner script. At published overage rates, the trial's 11 Worker creations cost **$0.022** and the 11 sandbox requests add **$0.0000033**. The attributed startup and execution CPU corresponds to about **$0.00000144** at Standard rates. The estimate excludes any effect of the account's included allowances. [Workers pricing](https://developers.cloudflare.com/workers/platform/pricing/)

## Cleanup proof

Cloudflare deleted the trial Worker at 19:59:00 UTC on 2026-12-04. The workflow re-listed resources with the trial prefix. [Cleanup run and Cloudflare inventory](https://github.com/TogetherWeOwn/game-data-api/actions/runs/47413475390)

```text
DELETE workers/scripts/ts-gda-codemode: HTTP 200
{"workers": [], "d1": [], "secrets": {}, "custom_domains": []}
```

A separate local check received HTTP 404 from the workers.dev route after deletion. The local bearer token was deleted.
