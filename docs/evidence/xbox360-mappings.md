# Exact Xbox 360 product mappings

The production mapping snapshot at 05:07:51 UTC on December 5, 2026 counted a product once when it had a priced offer in any region. Xbox had the largest eligible unmapped count. Nintendo eShop, Fanatical, GOG, Nuuvem, Ubisoft, EA and Battle.net were assigned elsewhere.

| Eligible store | Priced | Mapped | Unmapped |
|---|---:|---:|---:|
| Microsoft Store / Xbox | 40,104 | 10,972 | 29,132 |
| PlayStation Store | 29,070 | 0 | 29,070 |
| 2Game | 6,904 | 1,970 | 4,934 |
| PlanetPlay | 9,386 | 5,559 | 3,827 |
| IndieGala Store | 9,220 | 5,961 | 3,259 |
| Gamesplanet | 8,799 | 7,265 | 1,534 |
| Muve | 2,333 | 1,179 | 1,154 |
| Steam | 9,943 | 8,849 | 1,094 |
| JoyBuggy | 2,959 | 2,131 | 828 |
| Fortuna Digital | 441 | 284 | 157 |
| ZOOM Platform | 432 | 329 | 103 |
| Discover Games Store | 626 | 553 | 73 |

AllYouPlay, DreamGame, Epic Games Store, FireFlower Games, GameBillet, GamersGate, Gamesporium, Green Man Gaming, Humble Store, MacGameStore, Newegg, Playsum, Rockstar Store, WinGameStore and Zapagames had zero priced products in that snapshot.

## Verified products

The US Microsoft Display Catalog reproduction on December 5, 2026 at 05:21:21 UTC matched each product's Xbox 360 title code in both the backward-compatible product group and the full-game purchase token. The evidence check requires a standalone game package and skips add-ons, bundles, editions, duplicate products, and competing purchase tokens. Both formats of the catalog's legacy Xbox identifier must point to the same credited game cross-reference. The priced Hitman HD Pack was excluded because its two legacy references pointed to different catalog games. [Microsoft Display Catalog](https://displaycatalog.mp.microsoft.com/v7.0/products?bigIds=BPBJ48S1VM0X%2CBPBWQZRC5JGG%2CBS1T6552SN9J%2CBTZCNGWLQPZ0%2CC4KLBW2LG5HW%2CC4MZKDS0B8PC%2CC4P48SF7GSH9&market=US&languages=en-us) · [IDs: IGDB.com](https://www.igdb.com/)

| Microsoft product ID | Xbox 360 title code | IGDB cross-reference |
|---|---|---:|
| BPBJ48S1VM0X | `464f07e8` | 3078 |
| BPBWQZRC5JGG | `42560817` | 36312 |
| BS1T6552SN9J | `445007eb` | 574 |
| BTZCNGWLQPZ0 | `54510865` | 4796 |
| C4KLBW2LG5HW | `535107dd` | 7192 |
| C4MZKDS0B8PC | `535107db` | 7019 |
| C4P48SF7GSH9 | `54510801` | 4748 |

Recheck the Microsoft evidence with Node 24.

```sh
node scripts/verify-xbox360-mappings.ts BPBJ48S1VM0X BPBWQZRC5JGG BS1T6552SN9J BTZCNGWLQPZ0 C4KLBW2LG5HW C4MZKDS0B8PC C4P48SF7GSH9
```

The production and staging baselines were each zero of seven mapped, with a priced row for every product. The synthetic D1 fixture uses eight distinct discounted products across two markets and checks the public deals response before publication, after matching legacy anchors agree, and after replay. Catalog refresh publishes the reviewed mappings at the start of a crawl under its existing lease. Any current product mapping takes precedence. If the credited game stops claiming either legacy identifier, the existing catalog reconciliation removes the derived mapping.
