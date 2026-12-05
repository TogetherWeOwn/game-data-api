# MCP registry and directory listings (owner packet)

GDA-MCP-REGISTRY. Where to list the Game Data API MCP server so developers who search MCP registries find it, with the manifest and text ready to use. **Nothing here has been submitted, and no accounts have been created.** Requirements were read from each channel's own pages on 2026-12-05; registries change, so recheck the page named in each row before you submit.

Companion to [go-to-market.md](./go-to-market.md) (REST directories). The data rules there apply to everything below: we sell only our own data (prices, price history, ranks and trend scores, cross-store ID mappings). Never describe IGDB names, descriptions, images or ratings as part of the product, say "official stores" and never name a store as a partner. The six tools return IGDB.com credit fields for IDs and links; leave those as the Worker returns them.

## Read this first: production MCP is paid-only

Production `/mcp` answers a Free live key with `403 mcp_paid_plan_required`; only Starter, Pro and Business keys connect (`src/mcp/route.ts`). A Free `gda_test_` key works on staging only. Consequences for every listing:

- Say so in each listing: "Requires a Starter or higher plan." Do not describe the MCP server as free.
- Any channel that health-checks or reviews the endpoint needs a dedicated production key on a paid plan. Ops can create a Starter account with the operator API at no charge (this packet's check did). Ask for it when a channel needs it, paste it only into that channel's private credential field, never into an issue, PR, email or public form, and revoke it if the listing is withdrawn.
- A listing that only sends visitors to `/docs/mcp` still works for signups: the page carries the tag into its live "create a live account" link.

## Receipts: protocol check (Dec 5, 2026)

A throwaway account per run, created and revoked through the operator API, with the account suspended afterwards. Requests are metered POSTs to `/mcp` and nothing else. Raw summaries: `/home/ubuntu/scratch/gda-launch/mcp-registry-packet/{production,production-starter,staging}.json` (no keys stored).

| Run | Plan and key | Requests | Result |
|---|---|---|---|
| Production, Free | Free `gda_live_` | 1 | `initialize` → **403 `mcp_paid_plan_required`**. Matches the docs and `test/mcp.test.ts`. |
| Production, Starter | Starter `gda_live_` (operator-created, no charge) | 5 | `initialize` 200, `notifications/initialized` 202, `tools/list` 200 (6 tools: `current_prices`, `price_history`, `global_ranks`, `global_trends`, `game_mappings`, `search_deals`), `game_mappings` for Steam app 1245620 200 (to get the game UUID), `current_prices` for that game, region `us`: 200 with 10 offers. |
| Staging, Free | Free `gda_test_` | 5 | Same five calls, all as above; `current_prices` returned 13 offers. |

The brief asked for one `current_prices` call after `initialize` and `tools/list`. `current_prices` needs a game UUID, so the run adds one `game_mappings` lookup and the `initialized` notification: five requests, each metered. Quota headers fell by one per request.

## Manifest files

- [`mcp-registry/server.json`](./mcp-registry/server.json): the official MCP Registry manifest (`$schema` 2025-12-11). One remote, `streamable-http` at `https://game-data-api-production.5150.workers.dev/mcp`, with a required secret `Authorization` header. No `packages` and no `repository` (the code repo is private).
- [`mcp-registry/tools.json`](./mcp-registry/tools.json): the six tool definitions exactly as `tools/list` returns them, for channels that ask for a tool list.

`test/mcp-registry.test.ts` fails when `server.json` stops validating against the vendored official schema (`test/fixtures/mcp/server.schema.2025-12-11.json`), when its version or URL no longer matches the Worker, when `tools.json` differs from `src/mcp/tools.ts`, and when any listing link below uses a source outside `LISTING_SIGNUP_SOURCES`. After changing a tool, copy the new definitions into `tools.json` and bump `version` in both `MCP_SERVER_INFO` (`src/mcp/route.ts`) and `server.json`; the registry never lets a version be re-published.

## Tagged links

Every listing points at `/docs/mcp?source=<channel>`. That page keeps the tag in its production "create a live account" link, `/signup` keeps it through the emailed link, and the existing funnel (`GET /v1/admin/funnel`, `listingSignups`) counts it per channel. The channels were added to `LISTING_SIGNUP_SOURCES` in `src/signup-source.ts`; any other value is ignored. The registry manifest is immutable per version, so its `websiteUrl` carries `source=mcp-registry` for good.

## Channels, in the order to do them

| # | Channel | Submit at | Account or namespace | Review time | Tagged link |
|---|---|---|---|---|---|
| 1 | Official MCP Registry | `mcp-publisher` CLI → `https://registry.modelcontextprotocol.io` | GitHub login that owns the `TogetherWeOwn` org, or a personal `io.github.<you>/…` name | None; live at publish | `https://game-data-api-production.5150.workers.dev/docs/mcp?source=mcp-registry` |
| 2 | Glama connectors | `https://glama.ai/mcp/connectors` → Add Server → Hosted endpoint | Free Glama sign-in to claim | "Submissions are reviewed"; no time stated | `https://game-data-api-production.5150.workers.dev/docs/mcp?source=glama` |
| 3 | awesome-remote-mcp-servers | PR to `punkpeye/awesome-remote-mcp-servers` | GitHub account that has starred the repo; needs listing 2 | Not stated | `https://game-data-api-production.5150.workers.dev/docs/mcp?source=awesome-remote-mcp` |
| 4 | Claude connectors directory | `https://claude.ai/directory/manage` → Submit new → MCP connector | Paid claude.ai plan | Not fixed; automated scan first | `https://game-data-api-production.5150.workers.dev/docs/mcp?source=claude-connectors` |
| 5 | mcp.so | Issue on `github.com/chatmcp/mcpso` | GitHub account | Not stated; the queue holds about 5,900 open issues, one sampled listing took about five months | `https://game-data-api-production.5150.workers.dev/docs/mcp?source=mcp-so` |
| 6 | mcpservers.org | `https://mcpservers.org/submit` | None stated | Free: about two weeks. $39 premium: about 24 hours | `https://game-data-api-production.5150.workers.dev/docs/mcp?source=mcpservers-org` |
| 7 | Docker MCP Catalog | PR to `docker/mcp-registry` | GitHub account | Docker team review; live 24 hours after approval; no SLA | `https://game-data-api-production.5150.workers.dev/docs/mcp?source=docker-mcp` |

GitHub's own MCP registry (`github.com/mcp`) and PulseMCP follow the official registry (listing 1) with no separate form; see below.

### 1. Official MCP Registry (do this first, it feeds others)

- URL: `https://registry.modelcontextprotocol.io`. Docs: `https://modelcontextprotocol.io/registry/quickstart`, `…/registry/authentication`, `…/registry/remote-servers`. Tool: `mcp-publisher` (release v1.8.21 seen on 2026-11-27, from `https://github.com/modelcontextprotocol/registry/releases`).
- Required manifest fields: `name` (`<reverse-DNS>/<server>`, 3–200 chars), `description` (1–100 chars), `version` (unique per publish, no ranges). A remote-only server also needs `remotes[]` with `type` and `url`. Auth is declared in `remotes[].headers`. Closed-source and remote-only are allowed; the registry checks namespace control only and never calls the endpoint. The remote must be publicly reachable. `workers.dev` hosts are accepted; live entries already use them.
- Namespace. The manifest uses `io.github.TogetherWeOwn/game-data-api`. Publishing under an org namespace needs the publisher to be an **org Owner**, and the interactive `mcp-publisher login github` cannot yet do that (registry issue #1468). Use a classic PAT with `read:org` (`mcp-publisher login github --token <PAT>`) or GitHub Actions OIDC. If that is a hurdle, change `name` in `server.json` (and nothing else) to `io.github.<your-github-username>/game-data-api`; personal namespaces always work. Do not paste the PAT anywhere but the CLI.
- Steps: install `mcp-publisher`, run `mcp-publisher validate` in `docs/mcp-registry/`, then `mcp-publisher login github --token …`, `mcp-publisher publish`, then open `https://registry.modelcontextprotocol.io/v0.1/servers?search=game-data-api` to confirm.
- Risk: the registry is "in preview" and may reset data; it removes "non-functioning servers". A reviewer cannot call the endpoint without a paid key, so keep `/docs/mcp` accurate.
- Follow-on listings from this one: Glama imports registry entries hourly with no review; PulseMCP has paused direct submissions (page last updated 2026-09-03) and says it will ingest the official registry when it reopens; the GitHub MCP registry adds servers by manual request in `github/github-mcp-server` discussion #1257 after they are in the official registry, with no stated criteria or time.

### 2. Glama connectors

- URL: `https://glama.ai/mcp/connectors`. FAQ: `https://glama.ai/mcp/faq`. The repository route (`/mcp/servers`) is for open-source servers; ours is private, so use the hosted-endpoint route.
- Fields: name `Game Data API`, short description (use the text below), server URL `https://game-data-api-production.5150.workers.dev/mcp`. The URL must be HTTPS and speak streamable-http. A key-gated server and a 401 to anonymous requests are explicitly fine.
- After approval Glama emails a claim link. Ownership is proven by a JSON file served publicly at the endpoint proof URL, no auth, no redirects. **Our Worker does not serve that file yet.** That needs a small public route after the token exists (see follow-ups). Without a claim you cannot set a test profile.
- Test profile (Admin → Test Profile, type API Key): enter a dedicated paid-plan key there only. Health checks do not call tools. Without it the connector shows unhealthy and ranks lower. The key must be dedicated and expose no billable operation; all six tools are read-only.
- If you publish listing 1 first, Glama may import the server without this form. Check `https://glama.ai/mcp/connectors` for it an hour later before submitting.

### 3. awesome-remote-mcp-servers

- URL: `https://github.com/punkpeye/awesome-remote-mcp-servers` (the general list `punkpeye/awesome-mcp-servers` is for public GitHub repos and sends remote-only servers here; skip it). Rules: its `CONTRIBUTING.md`.
- Entry: three lines in `README.md` under 🎮 Gaming, alphabetical: name linked to our docs page with the endpoint in backticks; the Glama connector badge for our `NAMESPACE/NAME`; `🔑 - ` plus a sentence of at most 120 characters. Star the repo first or the PR is not merged. The PR description must point to a page on our own site that links to our Glama listing.
- Risks: CI sends an unauthenticated `initialize` and we answer 401, and the list excludes servers that "fail the handshake behind a paywall". Whether a 🔑 server with a paid plan passes is not documented. Open the PR as a draft, say plainly that it needs a paid-plan key, and accept a refusal.
- Needs listing 2 live and a page on `/docs/mcp` linking to the Glama listing (a follow-up).

### 4. Claude connectors directory

- URL: `https://claude.ai/directory/manage`. Contact: `mcp-review@anthropic.com`.
- Account: a paid claude.ai plan (Pro, Max, Ultra, Team or Enterprise). The listing belongs to the submitting organization.
- Portal fields: server URL; tools (synced from the server, each needs a `title` and a read-only hint); server name (100), one-liner (200), description (2,000), categories, documentation URL, privacy policy URL, support contact, icon, slug; what users need before connecting; company; authentication; data handling; seven policy acknowledgments.
- Gaps to fix before submitting: our tool definitions carry `readOnlyHint` but **no `title`**, so the tool step will complain (follow-up). The portal prefers OAuth 2.0 for authenticated services; header-key listings appear supported ("leave unchecked so each person enters their own value") but are not clearly endorsed. A `workers.dev` URL cannot be Verified, which needs a proven domain; Community is the realistic outcome. Email first and ask whether a bearer-key server is accepted.
- Documentation URL: the tagged link above. Privacy policy: `https://game-data-api-production.5150.workers.dev/privacy`.

### 5. mcp.so

- URL: new issue at `https://github.com/chatmcp/mcpso/issues/new` (its in-site Submit button was behind a Cloudflare challenge and could not be read).
- No schema; real submissions use these fields: Name, Type (`remote, streamable HTTP`), Description, Website (tagged link), Documentation, MCP endpoint, Authentication, Tools, Tags, Server Config. Config block:

```json
{ "mcpServers": { "game-data-api": { "type": "streamable-http", "url": "https://game-data-api-production.5150.workers.dev/mcp", "headers": { "Authorization": "Bearer ${GAME_DATA_API_KEY}" } } } }
```

- The issue is public: no key, ever. Link `docs/mcp-registry/tools.json` content or the docs page for the tools. No stated review time; expect weeks to months.

### 6. mcpservers.org

- URL: `https://mcpservers.org/submit`. Form-only; it takes a link to the repo, website or docs (no repo needed) and has a "supports remote connections" checkbox. Free review takes about two weeks. The $39 premium review is optional, so do not pay unless you decide to.

### 7. Docker MCP Catalog (optional, uncertain)

- URL: `https://github.com/docker/mcp-registry`; the `CONTRIBUTING.md` there. A remote entry is `server.yaml` (`type: remote`, `remote.transport_type: streamable-http`, `remote.url`), `readme.md` and `tools.json` that is always `[]`. Docs only describe OAuth for remote entries; they say nothing about a static bearer header or closed-source licensing. Ask in a draft PR or issue before spending time. Reviewers get test credentials through a form, so a paid-plan key would be needed.

## Skipped, with reasons

| Channel | Reason |
|---|---|
| Smithery | Shut down its accounts, API and CLI on 2026-10-31; `/new` and `/docs` return 404. Remains a curated read-only registry with no submission path. |
| PulseMCP | Direct submissions paused; ingests the official registry (listing 1). |
| `punkpeye/awesome-mcp-servers`, Cline marketplace, Cursor Directory | Need a public GitHub repo; ours is private. |
| `modelcontextprotocol/servers` README | No longer accepts third-party listings; use the registry. |
| mcp.run, OpenTools, Composio | No public submission path. |
| LobeHub, MCP Market | Guides gated or unclear; MCP Market has a paid $29 fast track. Revisit only if you want them. |

## Owner checklist (about 60 minutes, in order)

1. Read "Read this first". Decide you are happy to list a server that needs a paid plan (it is the product as built).
2. Official registry (listing 1): sign in as an owner of the `TogetherWeOwn` GitHub org, create a classic PAT with `read:org`, run the steps above. Delete the PAT afterwards. Receipt: the `registry.modelcontextprotocol.io/v0.1/servers?search=game-data-api` result.
3. Wait an hour. Look for the server on Glama (`glama.ai/mcp/connectors`). If it is missing, submit listing 2 and note the date; ask MausBot for the claim-proof route and a dedicated paid test key when Glama emails the claim link.
4. mcpservers.org (listing 6, about 10 minutes) and the mcp.so issue (listing 5, about 10 minutes). Use the tagged links.
5. Claude connectors (listing 4): do not submit until the `title` follow-up is merged. Email `mcp-review@anthropic.com` the question in the section above now.
6. awesome-remote-mcp-servers (listing 3) and Docker (listing 7) only after listings 1 and 2 are live.
7. Tell MausBot what you submitted ("1, 5, 6 done; Glama waiting on claim"). Signups per channel then show in the operator funnel.

If a site rejects the listing or asks for a change, note what it said in the queue row and move on.

## Follow-ups (separate rows, not in this packet)

- Glama claim-proof route: a public unauthenticated file at the endpoint proof URL (token comes from Glama's claim panel after approval).
- Add a `title` to each tool definition (Claude directory requirement); update `tools.json` and the test with it.
- A `/docs/mcp` section linking to the Glama listing once it exists (awesome-remote-mcp-servers requires a page on our site that links to it).
- If you prefer a namespace without a GitHub Owner PAT: serve `/.well-known/mcp-registry-auth` from the Worker and use `dev.workers.5150.game-data-api-production/game-data-api` (the registry accepts `workers.dev` hosts via HTTP auth). Not needed for the `io.github` route.
