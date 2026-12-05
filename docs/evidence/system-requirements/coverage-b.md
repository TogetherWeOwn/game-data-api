# Starter+ system requirements coverage B

This [evidence pack](coverage-b.json) covers the last six alphabetically among the thirteen empty-profile titles in the pilot. Steam US `appdetails` supplied each identity tuple of app ID, exact title and product type. The checks use the `basic,platforms` filter. [Pilot tracked-title list](https://github.com/TogetherWeOwn/game-data-api/blob/daa88570af430054b4e1d53211dd2cba48218408/src/requirements/pilot.ts)

All six remain unresolved for the first post-pilot expansion. `profiles` is empty. `source_checks` records the successful live publisher reads and any partial facts, with the original scope and a UTC check time. A publishable profile requires a publisher-stated tier for the same client product and edition, with OS, CPU, GPU, RAM and storage covered. The fresh publisher reads used `page-read --tier home --fresh --ttl 0 --caller game-data-api:DATA-SYSREQ-COVERAGE-B`.

| Tracked Steam app | Publisher evidence reviewed |
| --- | --- |
| Portal 2 (`620`) | Valve’s [product page](https://www.thinkwithportals.com/about.php) describes the game without client requirements. |
| Rust (`252490`) | Facepunch’s [game page](https://rust.facepunch.com/play) has no PC requirements table. [Printed and Polished](https://rust.facepunch.com/news/printed_and_polished) establishes Apple Silicon for the Mac client. The 10 GB RAM threshold in the [Excavator Update](https://rust.facepunch.com/news/excavator-update?category=devblog) describes a historical warning when joining large maps. The [server guide](https://wiki.facepunch.com/rust/Creating-a-server) covers a separate workload. |
| Stardew Valley (`413150`) | ConcernedApe’s [FAQ](https://www.stardewvalley.net/faq/) lists platforms. The [Compatibility Guide](https://www.stardewvalley.net/compatibility/) identifies legacy operating systems that require the Compatibility branch. |
| Team Fortress 2 (`440`) | Valve’s [FAQ](https://www.teamfortress.com/faq.php) refers readers to the Steam product page for requirements. |
| Terraria (`105600`) | Re-Logic’s [game site](https://www.terraria.org/) has no requirements table. Its [1.3.0.7 announcement](https://forums.terraria.org/index.php?threads/terraria-1-3-0-7-mac-linux-open-beta.27418/) covers enrollment in the historical Mac and Linux open beta. |
| Valheim (`892970`) | Iron Gate’s [1.0 FAQ](https://www.valheimgame.com/support/valheim-1-0-faq/) lists client platforms. The [dedicated server guide](https://www.valheimgame.com/support/a-guide-to-dedicated-servers/) covers the separate server program. |

Run `npx --no-install vitest run test/system-requirements-coverage-b.test.ts` to check the snapshot and rejection fixtures offline.
