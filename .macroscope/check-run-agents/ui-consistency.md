---
title: UI Consistency
include:
  - "src/site/**"
---

# UI consistency review

Review only the changed lines.

- Colours come from the `light-dark()` custom properties in `src/site/assets.ts` (`--bg`, `--fg`, `--muted`, `--card`, `--line`, `--accent`, `--warn`); no hard-coded colours. Check both light and dark.
- Pages render through `src/site/html.ts`, so every page keeps the shared layout and the Cloudflare Web Analytics beacon.
- Error pages show the request ID.
- `/docs` stays rendered from the OpenAPI document; no hand-written endpoint lists.
- No new UI libraries, fonts or third-party scripts.
