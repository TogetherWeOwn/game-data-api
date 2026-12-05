# Publisher system requirements coverage A

The [evidence pack](./coverage-a.json) covers the first seven titles alphabetically among the 13 empty profiles in the [pilot snapshot](https://github.com/TogetherWeOwn/game-data-api/blob/daa88570af430054b4e1d53211dd2cba48218408/src/requirements/pilot.ts). Each tracked Steam app ID agrees with both a publisher or developer link and the US Steam app identity response. The Steam query filters select identity and platform metadata.

| Tracked title | Steam app | Evidence |
| --- | --- | --- |
| Counter-Strike 2 | 730 | Unresolved. Valve’s game and technical support pages supplied no publisher-labeled tier. |
| Dead Cells | 588650 | Unresolved. Motion Twin’s PC press kit identifies the game but gives no hardware tier. |
| Dota 2 | 570 | Unresolved. Valve’s game and technical support pages supplied no publisher-labeled tier. |
| Elden Ring | 1245620 | Windows minimum and recommended for the Standard Edition Steam key. |
| Hades | 1145360 | Windows and macOS minimum specifications from Supergiant’s PC/Mac support section. |
| Hollow Knight | 367520 | Unresolved. Team Cherry’s FAQ and official press info sheet supplied no hardware tier. |
| Portal | 400 | Unresolved. Valve’s support wizard attributes its hardware block to the Steam Store. The standalone Portal site covers Portal 2. |

Each profile’s `source` applies to its scope, tier and every normalized fact. Keep CPU, GPU and OS alternatives within their field. Transfer the source to each published fact and honor the document’s source switch when importing a profile. Preserve the Standard Edition scope for Elden Ring. Supergiant’s Microsoft Store section has its own Windows threshold and applies to that product. For Hades on Windows, the GPU facts are a VRAM threshold and DirectX capability. For macOS, they are a named GPU and Metal capability.

Recheck publisher pages with `page-read --tier home --fresh --ttl 0 --caller game-data-api:DATA-SYSREQ-COVERAGE-A` and record the time of each successful UTC read. The offline checks verify the pinned pilot cohort, publisher-to-Steam links, platform and edition scope, and rejection fixtures. Run `npx --no-install vitest run test/system-requirements-coverage-a.test.ts`.
