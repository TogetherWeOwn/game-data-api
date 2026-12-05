# System requirements pilot

Starter, Pro and Business can call `GET /v1/games/external/steam/{appId}/system-requirements` to read one of the catalog pilot games. Use the same bearer key as other game routes. Each minimum or recommended tier and every OS, CPU, GPU, RAM and storage fact carries a `source` with `publisher`, `url` and `checked_at` in UTC. Keep those three fields with the fact when displaying it. The Steam app ID selects the game.

Each profile describes a publisher-stated hardware tier on one platform. OS, CPU and GPU arrays include the verified alternatives for that field. Capacities preserve the stated unit. `gpu_vram` is a tier-wide threshold, and an alternative can also specify the capacity of that model. Follow the source link for any version, preset, performance target or other conditions the publisher associates with the tier.

`200` with an empty `profiles` array means a game is in the pilot and no verified profiles are available. An individual profile can omit unverified fields. An app outside this cohort returns `404` with `requirements_outside_pilot`. Free keys receive `403` with `entitlement_required`.

| Steam app ID | Game |
| --- | --- |
| 400 | Portal |
| 440 | Team Fortress 2 |
| 570 | Dota 2 |
| 620 | Portal 2 |
| 730 | Counter-Strike 2 |
| 8930 | Sid Meier’s Civilization V |
| 105600 | Terraria |
| 252490 | Rust |
| 367520 | Hollow Knight |
| 413150 | Stardew Valley |
| 553850 | Helldivers 2 |
| 578080 | PUBG: Battlegrounds |
| 588650 | Dead Cells |
| 892970 | Valheim |
| 1086940 | Baldur’s Gate 3 |
| 1091500 | Cyberpunk 2077 |
| 1145360 | Hades |
| 1172470 | Apex Legends |
| 1174180 | Red Dead Redemption 2 |
| 1245620 | Elden Ring |

## Refresh and source withdrawal

The Worker serves the reviewed snapshot in [pilot.ts](../src/requirements/pilot.ts). Recheck current publisher sources quarterly and when the publisher changes its specifications. Use the publisher’s public JSON first. For publisher HTML use a fresh `page-read --tier home --caller game-data-api:DATA-SYSREQ-FACTS` read. Keep the final publisher document URL and the actual check time. Transfer only the explicitly stated normalized values for the base game and platform. Leave a field or profile empty when the publisher evidence is insufficient. Collection uses zero paid requests.

Set a source’s `enabled` flag to `false` and ship it through the protected workflow to withdraw all profiles from that document. If an updated document covers only some profiles, update those profiles and move new or independently verified facts to their own source entry. The route serves `Cache-Control: no-store`, so the response changes with the deployment.
