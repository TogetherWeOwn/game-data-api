The games fixture is the second response in IGDB's [Expander example](https://api-docs.igdb.com/#expander). The token fixture follows the [Twitch client-credentials response](https://dev.twitch.tv/docs/authentication/getting-tokens-oauth/#client-credentials-grant-flow) and uses a placeholder token.

The external-games recording contains identifier fields from IGDB's live response for game 1942, captured on 2026-12-02. The additional representative fixture covers source names and fallback categories outside that recording, including Epic and eShop.

[identities.jsonl](identities.jsonl) is invented: a small catalog, and store listings labelled with the release they sell. Each `control` is close to a `case`, so that a fix for one does not break the other.

## Steam release dates

[steam-date-evidence.json](steam-date-evidence.json) contains six observations from eight fresh Steam `appdetails` requests on 2026-12-05. Elden Ring (`1245620`), Armored Core VI (`1888160`) and DOOM Eternal (`782330`) each returned a Windows-only game with the same calendar date in the US and Japan. The staging catalog returned each exact Steam ID on a distinct game. Both observations for Civilization VI (`289070`) were excluded because its storefront reports multiple platforms.

On the ops server, run `node scripts/probe-steam-date-evidence.mjs` from the repository root. It requests English storefront JSON for one app and market at a time through `page-read`. Review the six rows against the exact catalog mappings and compare the dates and official links with the checked-in manifest. A fresh run records its own check times. Run `npx vitest run test/steam-date-evidence.test.ts` to verify normalization, source links and ordering offline using synthetic responses.

The market records the storefront query. The release date preserves the storefront's calendar-day precision. The existing Test site workflow imports the manifest into its disposable D1 database when `verify_release_availability` and `cleanup_after_smoke` are enabled. Its Starter key resolves the Steam IDs and checks the six dates, check times and market-specific storefront links through `/v1/games/{id}/availability`. The Civilization VI mapping returns unknown coverage. The manifest contains date evidence alone, so the imported observations have unknown purchase status on the isolated site. The initial customer cohort and its storage are documented in [PR #179](https://github.com/TogetherWeOwn/game-data-api/pull/179).
