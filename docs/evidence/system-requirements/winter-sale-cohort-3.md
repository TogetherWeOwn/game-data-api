# Winter Sale system requirements cohort 3

The [normalized snapshot](../../../src/requirements/winter-sale-cohort-3.ts) contains two Windows profiles per title. Each source record gives the publisher document, its UTC check time, and the switch for withdrawing its profiles. Each Steam ID identifies the named PC game.

## Selection

We worked down the [December 5, 2026 11:00 UTC Global chart](https://game-data-api-production.5150.workers.dev/v1/charts/global-top?limit=100) and checked for positively priced products in the US Steam tracking feed. We excluded IDs in the pilot, first expansion and previous Winter Sale batch. Steam product metadata confirmed title, edition and any release status that could change the scope of the publisher's requirements. Hardware facts came from the publishers’ public support JSON or publisher pages read fresh on the home line through `page-read`.

| Global rank | Steam app ID | Windows product and scope | Publisher evidence |
| ---: | ---: | --- | --- |
| 36 | 990080 | Hogwarts Legacy base game | [Warner Bros. Games](https://portkeygamessupport.wbgames.com/hc/en-us/articles/8978925088403-Hogwarts-Legacy-PC-System-Requirements) |
| 42 | 4080220 | EA SPORTS FC 27 base game | [Electronic Arts](https://help.ea.com/en/articles/ea-sports-fc/system-requirements/) |
| 56 | 2344520 | Diablo IV base game | [Blizzard Entertainment](https://us.support.blizzard.com/en/help/article/251518) |
| 58 | 377160 | Fallout 4 base game | [Bethesda Softworks](https://help.bethesda.net/#en/answer/31148) |
| 60 | 289070 | Sid Meier’s Civilization VI base game since the Gathering Storm update | [2K](https://support.civilization.com/hc/en-us/articles/37686936195987-Civilization-VI-System-Requirements) |
| 62 | 1222140 | Detroit: Become Human full PC game | [Quantic Dream](https://www.quanticdream.com/en/detroit-become-human) |
| 75 | 489830 | The Elder Scrolls V: Skyrim Special Edition | [Bethesda Softworks](https://help.bethesda.net/#en/answer/36331) |
| 81 | 394360 | Hearts of Iron IV base game | [Paradox Interactive](https://www.paradoxinteractive.com/games/hearts-of-iron-iv/buy) |
| 91 | 1716740 | Starfield base game | [Bethesda Softworks](https://help.bethesda.net/#en/answer/60442) |
| 98 | 1151340 | Fallout 76 base game | [Bethesda Softworks](https://help.bethesda.net/#en/answer/43433) |

## Scope decisions

- The Hogwarts Legacy profiles use the Minimum/Low and Recommended/High columns for the game. The Creator Kit has its own requirements. [Game article](https://portkeygamessupport.wbgames.com/hc/en-us/articles/8978925088403-Hogwarts-Legacy-PC-System-Requirements) · [Creator Kit article](https://portkeygamessupport.wbgames.com/hc/en-us/articles/38051283001235-Creator-Kit-System-Requirements)
- EA’s shared support URL currently names FC 27. Confirm the annual edition when refreshing it. Blizzard’s Medium tier carries the Recommended label for Diablo IV. [EA](https://help.ea.com/en/articles/ea-sports-fc/system-requirements/) · [Blizzard](https://us.support.blizzard.com/en/help/article/251518)
- The Civilization VI GPU model numbers retain the publisher’s abbreviated identifiers. The Gathering Storm update names the version from which these requirements apply. [2K](https://support.civilization.com/hc/en-us/articles/37686936195987-Civilization-VI-System-Requirements)
- Skyrim Special Edition has its own app ID and publisher specification. Enshrouded's tracked app is now the 1.0 game, while its publisher article describes Early Access. [Skyrim Special Edition](https://help.bethesda.net/#en/answer/36331) · [Enshrouded product identity](https://store.steampowered.com/app/1203620/Enshrouded/) · [Keen Games](https://enshrouded.zendesk.com/hc/en-us/articles/9223643120541-System-Requirements)
- Dead by Daylight’s support article supplies a minimum tier. SCS Software and Forza publish hardware tiers in specification graphics. Those titles remain outside this snapshot. [Behaviour Interactive](https://support.deadbydaylight.com/hc/en-us/articles/360054830831-What-are-the-minimum-requirements-to-run-Dead-by-Daylight) · [SCS Software](https://blog.scssoft.com/2023/09/pc-system-requirements-update.html) · [Forza Horizon 5](https://support.forza.net/hc/en-us/articles/4409262786579-Forza-Horizon-5-PC-Specs) · [Forza Horizon 6](https://support.forza.net/hc/en-us/articles/50088215399827-Forza-Horizon-6-PC-Specs)
