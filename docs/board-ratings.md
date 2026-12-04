# Board age ratings

Ratings sourced from the public ESRB/PEGI/USK sites; not affiliated.

Starter and higher plans can request a supported game's rating checks with
`POST /v1/games/{id}/age-ratings` and read current coverage with
`GET /v1/games/{id}/age-ratings`. Use the current catalog ID. Show the
attribution above and link each verified rating to its `source_url`.

The initial scope is the Windows PC base releases of Cyberpunk 2077 and
The Witcher 3: Wild Hunt. Each board has independent coverage. An unknown
entry means a verified match is unavailable. A verified entry applies to
the stated platform and board market. `rating_date` is available only
when the board identifies the date of its rating decision.

## Collection

On the home-line ops host, install dependencies with `npm ci`, then run `node scripts/collect-board-ratings.mjs`
under Node 24 every 15 minutes using the Game Data API environment's
`GDA_INGEST_URL` and `GDA_INGEST_KEY_AGE_RATINGS`. Provision the matching
Worker secret through the environment deploy using
`scripts/set-ingest-key.sh age-ratings <environment> <ops-env-file>`.
Use an isolated workers.dev origin for acceptance. Shared staging and
production activation follow the release workflow.

The Worker issues one due game per board per collector run and spaces claims
for the same board by at least two minutes. A supported game's explicit
request creates or renews 120 days of interest. Collection checks initially,
at release if requested beforehand, and every 90 days after a completed
check while interest is active. Incomplete or ambiguous reads leave the previous
coverage in place and are eligible for another attempt after seven days,
or at release if it comes sooner. Work becomes
ineligible when interest expires. The next eligible check keeps its scheduled
date if a customer renews interest before that date.

The collector makes one title-specific request per lease. USK supplies
structured JSON. ESRB and PEGI HTML reads use `page-read --tier home --fresh`.
The collector logs the game ID, board, lookup URL
and whether the check is initial, at release, or a refresh. It posts only
validated rating facts and retains no raw HTML. Add a supported title only
after verifying its distinct catalog identity, board title, Windows
release date and platform on the official sources. The supported title
list bounds the request queue.
