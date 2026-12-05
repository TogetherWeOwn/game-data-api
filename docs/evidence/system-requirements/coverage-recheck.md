# System requirements follow-up for 11 pilot titles

The [follow-up evidence](./coverage-recheck.json) revisits the five open titles from [coverage A](./coverage-a.md) and the six from [coverage B](./coverage-b.md). Fresh `page-read --tier home --fresh --ttl 0` reads supplied 23 labeled profiles across five titles. The six remaining titles have dated source checks.

| Pilot title | Result |
| --- | --- |
| Counter-Strike 2 | Unresolved. Valve’s game and support pages provide no independent client tier. The Valve Developer Community table is community-edited. |
| Dead Cells | Six GOG profiles for Windows, Linux and macOS. The Linux and macOS tiers omit CPU. The macOS tiers specify OpenGL support. |
| Dota 2 | Unresolved. Valve’s Vulkan tracker provides minimum OS and graphics for that renderer. The game and client tracker provide no general client tier. |
| Hollow Knight | Six GOG profiles for Windows, Linux and macOS. |
| Portal | Unresolved. Valve support mirrors the Steam Store. The standalone Portal site covers Portal 2. The Valve Developer Community table is community-edited. |
| Portal 2 | Unresolved. Valve’s game page has no client requirements. Valve support mirrors the Steam Store, and the Valve Developer Community table is community-edited. |
| Rust | Unresolved. Facepunch’s sources cover Apple Silicon support, a historical large-map RAM warning, troubleshooting and dedicated server sizing. |
| Stardew Valley | Three GOG minimum profiles for Windows, Linux and macOS. |
| Team Fortress 2 | Unresolved. Valve’s FAQ refers readers to the Steam storefront, its issue tracker provides no client tier, and the Valve Developer Community table is community-edited. |
| Terraria | Six GOG profiles for Windows, Linux and macOS. |
| Valheim | Two Windows PC profiles for the Microsoft Store base game. The listing omits a storage threshold. Iron Gate’s FAQ gives a download size. |

Each row’s `source` applies to every tier and fact in its `profiles`. For GOG, the source is the base game’s embedded `cardProduct.supportedOperatingSystems` JSON, which identifies the publisher alongside the labeled tiers. GOG’s product API confirms the numeric product IDs. For Valheim, the source is the Xbox product page’s embedded `systemRequirements` JSON, with the related Windows SKU confirmed by Microsoft’s catalog API.

The Steam app ID identifies the pilot title. The `product` identifies the storefront edition to which the evidence applies. Preserve that scope and the attribution on import. The source values retain CPU and GPU families at their stated specificity, with fields omitted where the tier gives no usable threshold.

Run `npx --no-install vitest run test/system-requirements-coverage-{a,b,recheck}.test.ts` to check the original cohorts, the follow-up scope and the attribution offline.
