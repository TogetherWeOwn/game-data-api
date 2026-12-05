The games fixture is the second response in IGDB's [Expander example](https://api-docs.igdb.com/#expander). The token fixture follows the [Twitch client-credentials response](https://dev.twitch.tv/docs/authentication/getting-tokens-oauth/#client-credentials-grant-flow) and uses a placeholder token.

The external-games recording contains identifier fields from IGDB's live response for game 1942, captured on 2026-12-02. The additional representative fixture covers source names and fallback categories outside that recording, including Epic and eShop.

## Steam release dates

[steam-date-evidence.json](steam-date-evidence.json) contains six observations from eight fresh Steam `appdetails` requests on 2026-12-05. Elden Ring (`1245620`), Armored Core VI (`1888160`) and DOOM Eternal (`782330`) each returned a Windows-only game with the same calendar date in the US and Japan. The staging catalog returned each exact Steam ID on a distinct game. Both observations for Civilization VI (`289070`) were excluded because its storefront reports multiple platforms.

On the ops server, run `node scripts/probe-steam-date-evidence.mjs` from the repository root. It requests English storefront JSON for one app and market at a time through `page-read`. Review the six rows against the exact catalog mappings and compare the dates and official links with the checked-in manifest. A fresh run records its own check times. Run `npx vitest run test/steam-date-evidence.test.ts` to verify normalization, source links and ordering offline using synthetic responses.

The market records the storefront query. The release date preserves the storefront's calendar-day precision. The availability owner can use the manifest for an isolated Starter-key proof through the route and import path in [PR #179](https://github.com/TogetherWeOwn/game-data-api/pull/179).
