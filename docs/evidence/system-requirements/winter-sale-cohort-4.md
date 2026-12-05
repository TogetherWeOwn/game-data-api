# Winter Sale system requirements cohort 4

The [normalized snapshot](../../../src/requirements/winter-sale-cohort-4.ts) records each publisher document, its UTC check time and the switch for withdrawing its profiles. Each Steam app ID identifies the named Windows product.

## Selection

Dead by Daylight and FINAL FANTASY XIV Online were ranks 32 and 100 in the [December 5, 2026 12:00 UTC Global chart](https://game-data-api-production.5150.workers.dev/v1/charts/global-top?limit=100). Eight more titles with complete Windows tiers round out the cohort. All ten had a positive price in the Game Data API US Steam feed. Steam app metadata confirmed product identity and Windows availability. Hardware facts came from fresh public publisher support JSON or official publisher pages read on the home line through `page-read`.

| Steam app ID | Windows product and scope | Publisher evidence |
| ---: | --- | --- |
| 39210 | FINAL FANTASY XIV Online PC client | [Square Enix](https://na.finalfantasyxiv.com/system_requirements/) |
| 268500 | XCOM 2 base game | [2K](https://support.2k.com/hc/en-us/articles/215908468-XCOM-2-System-Requirements) |
| 381210 | Dead by Daylight base game, minimum tier | [Behaviour Interactive](https://support.deadbydaylight.com/hc/en-us/articles/360054830831-What-are-the-minimum-requirements-to-run-Dead-by-Daylight) |
| 397540 | Borderlands 3 base game | [2K](https://support.borderlands.com/hc/en-us/articles/40343078235411-Borderlands-3-System-Requirements) |
| 529340 | Victoria 3 base game | [Paradox Interactive](https://www.paradoxinteractive.com/games/victoria-3/buy) |
| 949230 | Cities: Skylines II base game | [Paradox Interactive](https://www.paradoxinteractive.com/games/cities-skylines-ii/buy) |
| 1158310 | Crusader Kings III base game | [Paradox Interactive](https://www.paradoxinteractive.com/games/crusader-kings-iii/buy) |
| 1285190 | Borderlands 4 base game | [2K](https://support.borderlands.com/hc/en-us/articles/42243419935251-Borderlands-4-PC-System-Requirements) |
| 1295660 | Sid Meier’s Civilization VII base game | [2K](https://support.civilization.com/hc/en-us/articles/37234975360019-Civilization-VII-PC-System-Requirements) |
| 1941540 | Mafia: The Old Country base game | [2K](https://support.2k.com/hc/en-us/articles/42584554585107--Mafia-The-Old-Country-PC-System-Requirements) |

## Scope decisions

- Behaviour's article provides the complete minimum profile. [Dead by Daylight support](https://support.deadbydaylight.com/hc/en-us/articles/360054830831-What-are-the-minimum-requirements-to-run-Dead-by-Daylight)
- FINAL FANTASY XIV Online uses the November 4, 2026 Windows minimum and standard recommended tiers. [Square Enix](https://na.finalfantasyxiv.com/system_requirements/)
- The recommended Crusader Kings III tier specifies a 64-bit OS for both Windows alternatives. The Victoria 3 page specifies bitness alongside Windows 10 in its recommended tier. [Crusader Kings III](https://www.paradoxinteractive.com/games/crusader-kings-iii/buy) · [Victoria 3](https://www.paradoxinteractive.com/games/victoria-3/buy)
- The XCOM 2 records describe the publisher’s base-game Windows tiers. War of the Chosen has its own specification. [Base game](https://support.2k.com/hc/en-us/articles/215908468-XCOM-2-System-Requirements) · [War of the Chosen](https://support.2k.com/hc/en-us/articles/115011672907--XCOM-2-War-of-the-Chosen-System-Requirements)
