# Windows performance tier evidence

The [normalized snapshot](windows-system-requirements.json) contains two HELLDIVERS 2 profiles and four Cyberpunk 2077 Update 2.0 profiles. It supplies advanced Windows tiers for the Starter+ system requirements pilot. [Sony specifications](https://blog.playstation.com/2024/01/09/helldivers-2-pc-specifications-and-crossplay-support-details-revealed/) · [CD Projekt Red specifications](https://support.cdprojektred.com/en/cyberpunk/pc/sp-technical/issue/1556/cyberpunk-2077-system-requirements)

Use the Steam app ID as the base-game lookup coordinate. The Cyberpunk publisher scopes the same specifications to Update 2.0 and Phantom Liberty. Preserve that applicability on the base-game records. [CD Projekt Red update announcement](https://www.cyberpunk.net/en/news/48271/update-to-pc-system-requirements)

Each record's `source` governs its `scope` and every value and alternative in `facts`. When linking these records to the pilot endpoint, attach the full source to each published fact, including the tier and target, and honor the document's source switch. CPU and GPU lists are alternatives within each field. `gpu_vram` applies to the tier. Keep each preset, resolution and FPS together, including the DLSS Frame Generation condition on the Overdrive target. Sony reports average FPS and CD Projekt Red reports expected FPS.

The evidence uses the publishers' text tables and the support article's accessible table transcription. Recheck the live pages with `page-read --tier home --fresh --ttl 0 --caller game-data-api:DATA-SYSREQ-WINDOWS-TIER-EVIDENCE` and record the time of the successful UTC read. Run `npx --no-install vitest run test/windows-system-requirements-evidence.test.ts` to validate the snapshot and rejection fixtures.
