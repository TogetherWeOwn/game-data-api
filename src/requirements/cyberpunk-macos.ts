import type { PublisherProfile, PublisherSource, ProductScope, Storage } from "./model";

export const cyberpunkMacSource = {
  publisher: "CD Projekt Red",
  url: "https://support.cdprojektred.com/en/cyberpunk/mac/sp-technical/issue/2891/cyberpunk-2077-mac-system-requirements",
  checked_at: "2026-12-05T09:35:03Z",
  enabled: true,
} satisfies PublisherSource;

// Reviewed macOS profiles from docs/evidence/system-requirements/cyberpunk-2077-macos.json.
// The Ultimate Edition bundle is the purchase coordinate. Steam app 1091500 is its base-game cross-reference.
const product: ProductScope = { store: "steam", namespace: "bundle", id: "32470" };
const os = [{ family: "macOS", version: "15.5", or_later: true }] as const;

// The publisher sets the threshold per storefront.
const storage: readonly Storage[] = [
  { amount: 159, unit: "GB", medium: "SSD", storefronts: ["Apple App Store"], includes_all_voiceovers: true, extra_install_space: true },
  { amount: 92, unit: "GB", medium: "SSD", storefronts: ["Epic Games Store", "GOG", "Steam"], extra_install_space: true },
];

const tiers = [
  {
    tier: "minimum", cpu: [{ model: "Apple M1" }], ram: { amount: 16, unit: "GB" },
    target: { fps: 30, resolutions: [{ width: 1440, height: 900 }, { width: 1600, height: 900 }] },
  },
  {
    tier: "recommended", cpu: [{ model: "Apple M3 Pro" }], ram: { amount: 18, unit: "GB" },
    target: { fps: 60, resolutions: [{ width: 1800, height: 1125 }, { width: 1920, height: 1080 }] },
  },
] as const;

export const cyberpunkMacProfiles: readonly PublisherProfile<"cyberpunkMac">[] = tiers.flatMap((tier) =>
  storage.map((threshold) => ({
    source: "cyberpunkMac" as const, edition: "Ultimate Edition" as const, product, os, storage: threshold, ...tier,
  })));
