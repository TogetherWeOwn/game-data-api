# Winter Sale system requirements cohort 6

The [normalized snapshot](../../../src/requirements/winter-sale-cohort-6.ts) records each publisher document, its UTC check time and the switch for withdrawing its profiles. Each Steam app ID identifies the named Windows product.

## Selection

We worked down the [December 5, 2026 20:00 UTC Global chart](https://game-data-api-production.5150.workers.dev/v1/charts/global-top?limit=100). We excluded every app ID with live profiles and the IDs in the two requirements changes still in review at that time (Winter Sale cohort 5 and the Cyberpunk 2077 macOS pack). We read the publisher pages for the priced chart titles that no other cohort had already checked, and recorded the ones without complete Windows tiers below. Dawn of War IV, WARDOGS and Farming Simulator 25 were ranks 41, 55 and 98. Seven more tracked titles with complete Windows tiers, from 2K and Paradox Interactive, round out the cohort. All ten had a positive price in the Game Data API US Steam feed, and Steam app metadata confirmed product identity and Windows availability. Hardware facts came from the publishers' own public support JSON or pages, read fresh through `page-read` (caller `game-data-api:DATA-SYSREQ-COHORT-6`). A second reader checked each profile field by field against the saved page text.

| Steam app ID | Windows product and scope | Publisher evidence |
| ---: | --- | --- |
| 637090 | BATTLETECH base game | [Paradox Interactive](https://www.paradoxinteractive.com/games/battletech/buy) |
| 718850 | Age of Wonders: Planetfall base game | [Paradox Interactive](https://www.paradoxinteractive.com/games/age-of-wonders-planetfall/buy) |
| 729040 | Borderlands Game of the Year Enhanced, minimum tier | [2K](https://support.borderlands.com/hc/en-us/articles/40049233865363) |
| 882100 | XCOM: Chimera Squad base game | [2K](https://support.2k.com/hc/en-us/articles/360045911054--XCOM-Chimera-Squad-System-Requirements) |
| 1286680 | Tiny Tina's Wonderlands base game | [2K](https://support.borderlands.com/hc/en-us/articles/40049502949267) |
| 1577120 | The Quarry base game | [2K](https://support.2k.com/hc/en-us/articles/6379329545363-The-Quarry-PC-Requirements) |
| 1867240 | WARDOGS base game | [Team17](https://support.team17.com/en/articles/819639-wardogs-system-requirements) |
| 2272360 | Warhammer 40,000: Dawn of War IV base game | [Deep Silver (Plaion)](https://playersupport.plaion.com/en/support/solutions/articles/10000024053-system-requirements) |
| 2300320 | Farming Simulator 25 base game, minimum tier | [GIANTS Software](https://www.farming-simulator.com/about.php?lang=en&country=us) |
| 2385530 | PGA TOUR 2K25 base game | [2K](https://support.2k.com/hc/en-us/articles/38425736788243-PGA-TOUR-2K25-PC-System-Requirements) |

## Scope decisions

- Farming Simulator 25 and Borderlands Game of the Year Enhanced each have a single publisher block with no tier label, so each profile covers the minimum tier only. We assigned that tier from the floor wording: the GIANTS page says "min. 3 GB VRAM" and 2K says the computer "needs to match the following". The 2K article for Borderlands also lists the original Game of the Year release with legacy Windows XP and Vista targets. The profile uses only the block 2K labels Enhanced.
- The Dawn of War IV article sits in the game's own help center and does not name an edition, so the profile applies it to the base game. The article states video memory only as a lower bound (more than 6 GB and more than 8 GB), so the profile records no video memory.
- The BATTLETECH page follows each graphics line with one VRAM figure that could describe either card, so that profile records no video memory. The Paradox pages for BATTLETECH and Age of Wonders: Planetfall list several editions with one requirements block (BATTLETECH: Main Game, Digital Deluxe Edition and Mercenary Collection; Planetfall: Base Game, Deluxe Edition and Premium Edition), and the profiles cover the base game. Planetfall names CPU generations rather than models, and the profile records them as published.
- The XCOM: Chimera Squad CPU lines give a clock speed and core count without a model. The minimum tier lists only Windows 7, which is what the profile records.
- The Tiny Tina's Wonderlands profile writes the Intel parts as Core i5 and Core i7, and spaces the AMD GPU name, to match the Borderlands 3 profile. The article's disk line reads "HDD – 75 GB", which the profile records as an HDD medium, as the Borderlands 3 profile does.
- PGA TOUR 2K25 ends each graphics line with "4GB RAM" and "8GB RAM" without calling it video memory, so no video memory is recorded.
- The Farming Simulator 25 page shares its OS, CPU and graphics lines with macOS. The profile keeps only the Windows values.
- The WARDOGS profile applies Team17's tier-wide 64-bit statement. The game is in Early Access, and the article names it without an edition.
- Each profile is Windows-only and carries no publisher notes or graphics targets.

## Exclusions

| Steam app ID | Game | Global rank | Reason |
| ---: | --- | ---: | --- |
| 2807960 | Battlefield 6 | 40 | EA states storage in GiB, and the schema holds only MB and GB, so recording 55 or 80 would misstate the figure. |
| 2358720 | Black Myth: Wukong | 42 | The requirements exist only inside the publisher site's script bundle. `page-read` cannot read a rendered page to cite. |
| 251570 | 7 Days to Die | 86 | The Help Center article gives only clock, core count and a video memory amount, with no GPU model. The recommended video memory is a lower bound. |
| 4115450 | Phantom Blade Zero | 19 | The publisher states storage only as "SSD required" with no capacity, so no tier is complete. |
| 1808500 | ARC Raiders | 33 | The publisher's PC requirements article returns HTTP 404 on every `page-read` attempt. |
| 3768760 | 007 First Light | 88 | The recommended tier has no storage figure. |
| 3321460 | Crimson Desert Enhanced | 37 | The publisher pages `page-read` could fetch have no hardware figures, and the requirements page returned a block page. |
| 1962700 | Subnautica 2 | 80 | No official page names Subnautica 2 hardware requirements. |
| 108600 | Project Zomboid | 67 | No official page states hardware requirements. |
| 322170 | Geometry Dash | 21 | No official RobTop Games page publishes hardware requirements. |
| 3241660 | R.E.P.O. | 43 | No confirmed official page publishes hardware requirements. |
| 550 | Left 4 Dead 2 | 53 | No official page outside the Steam store lists hardware requirements. |
| 220 | Half-Life 2 | 95 | No official page outside the Steam store lists hardware requirements. |
| 1366800 | Crosshair X | 57 | The developer site gives only the supported Windows versions. |
| 4000 | Garry's Mod | 71 | Facepunch's support site points to the Steam page, which is not an allowed source. |
| 221100 | DayZ | 79 | The Bohemia Interactive pages point to the Steam store page, which is not an allowed source. |
| 250900 | The Binding of Isaac: Rebirth | 77 | Nicalis lists only an Afterbirth+ page, and its game pages returned HTTP 502. |
| 22380 | Fallout: New Vegas | 87 | Bethesda's article lists only legacy Windows targets (7, Vista, XP) and a single tier. |
| 268910 | Cuphead | 92 | No official Studio MDHR page publishes hardware requirements. |
| 3405690 | EA SPORTS FC 26 | 93 | EA's only requirements article covers EA SPORTS FC 27. |
| 12120 | Grand Theft Auto: San Andreas | 94 | Rockstar's only requirements page covers The Definitive Edition, a different product. |
| 12210 | Grand Theft Auto IV: The Complete Edition | 76 | Rockstar's article is titled for Grand Theft Auto IV and never names the Complete Edition. It has a minimum tier only. |
| 1785650 | TopSpin 2K25 | | The recommended tier has no RAM or storage figure. |
| 601840 | Griftlands | | Klei's article lists only Windows 7 with empty fields, and has no recommended tier. |
| 859580 | Imperator: Rome | | The Paradox page gives no storage figure in either tier. |
| 860950 | Mark of the Ninja: Remastered | | The profile read cleanly but was not selected, because the cohort was already full. It has a minimum tier only. |
| 2015270 | Rotwood | | The minimum GPU is stated only as video memory with no model. |

The Winter Sale cohort 5 manifest records further exclusions for chart titles it checked first, such as Palworld, Hollow Knight: Silksong and the Forza Horizon games. We did not use Steam store pages, retailer pages or third-party sites for any hardware fact.
