import type { PublisherProfile, PublisherSource } from "./model";

export const postPilotSources = {
  gtaV: {
    publisher: "Rockstar Games",
    url: "https://support.rockstargames.com/articles/lMQXeP2Z1mN3g9oZiBZFR/grand-theft-auto-v-pc-system-requirements",
    checked_at: "2026-12-05T05:26:45Z",
    enabled: true,
  },
  witcher3: {
    publisher: "CD Projekt Red",
    url: "https://www.gog.com/en/game/the_witcher_3_wild_hunt_game_of_the_year_edition",
    checked_at: "2026-12-05T05:30:28Z",
    enabled: true,
  },
  itTakesTwo: {
    publisher: "Electronic Arts",
    url: "https://store.epicgames.com/p/it-takes-two?lang=en-US",
    checked_at: "2026-12-05T05:28:40Z",
    enabled: true,
  },
  clairObscur: {
    publisher: "Kepler Interactive",
    url: "https://www.gog.com/en/game/clair_obscur_expedition_33",
    checked_at: "2026-12-05T05:26:14Z",
    enabled: true,
  },
  arenaBreakout: {
    publisher: "Morefun studio",
    url: "https://store.epicgames.com/p/arena-breakout-infinite-cc318b?lang=en-US",
    checked_at: "2026-12-05T05:29:09Z",
    enabled: true,
  },
  deltaForce: {
    publisher: "TiMi Studio Group",
    url: "https://store.epicgames.com/p/delta-force-acea48?lang=en-US",
    checked_at: "2026-12-05T05:29:17Z",
    enabled: true,
  },
  marvelRivals: {
    publisher: "NetEase Games",
    url: "https://store.epicgames.com/p/marvel-rivals-182004?lang=en-US",
    checked_at: "2026-12-05T05:27:32Z",
    enabled: true,
  },
} satisfies Record<string, PublisherSource>;

type PostPilotProfile = PublisherProfile<keyof typeof postPilotSources>;

export const postPilot: Readonly<Record<string, readonly PostPilotProfile[]>> = {
  "271590": [
    {
      source: "gtaV",
      tier: "minimum",
      edition: "Legacy",
      os: [{ family: "Windows", version: "10", bits: 64 }],
      cpu: [
        { model: "Intel Core 2 Quad Q6600", clock_ghz: 2.4, cores: 4 },
        { model: "AMD Phenom 9850", clock_ghz: 2.5, cores: 4 },
      ],
      gpu: [
        { model: "NVIDIA GeForce 9800 GT", vram: { amount: 1, unit: "GB" } },
        { model: "AMD Radeon HD 4870", vram: { amount: 1, unit: "GB" } },
      ],
      ram: { amount: 4, unit: "GB" },
      storage: { amount: 125, unit: "GB", medium: "HDD" },
    },
    {
      source: "gtaV",
      tier: "recommended",
      edition: "Legacy",
      os: [{ family: "Windows", version: "10", bits: 64 }],
      cpu: [
        { model: "Intel Core i5-3470", clock_ghz: 3.2, cores: 4 },
        { model: "AMD FX-8350", clock_ghz: 4, cores: 8 },
      ],
      gpu: [
        { model: "NVIDIA GeForce GTX 660", vram: { amount: 2, unit: "GB" } },
        { model: "AMD Radeon HD 7870", vram: { amount: 2, unit: "GB" } },
      ],
      ram: { amount: 8, unit: "GB" },
      storage: { amount: 125, unit: "GB", medium: "HDD" },
    },
  ],
  "292030": [
    {
      source: "witcher3",
      tier: "minimum",
      edition: "Remastered",
      os: [{ family: "Windows", version: "11", bits: 64 }],
      cpu: [{ model: "Intel Core i5-8400" }, { model: "AMD Ryzen 5 2600" }],
      gpu: [
        { model: "NVIDIA GeForce GTX 1660" },
        { model: "AMD Radeon RX 5500 XT", vram: { amount: 8, unit: "GB" } },
        { model: "Intel Arc A580" },
      ],
      gpu_vram: { amount: 6, unit: "GB" },
      ram: { amount: 12, unit: "GB" },
      storage: { amount: 60, unit: "GB", medium: "SSD" },
    },
    {
      source: "witcher3",
      tier: "recommended",
      edition: "Remastered",
      os: [{ family: "Windows", version: "11", bits: 64 }],
      cpu: [{ model: "Intel Core i7-8700K" }, { model: "AMD Ryzen 5 3600X" }],
      gpu: [
        { model: "NVIDIA GeForce RTX 2060 Super" },
        { model: "AMD Radeon RX 6600 XT" },
        { model: "Intel Arc B580" },
      ],
      gpu_vram: { amount: 8, unit: "GB" },
      ram: { amount: 16, unit: "GB" },
      storage: { amount: 60, unit: "GB", medium: "SSD" },
    },
  ],
  "1426210": [
    {
      source: "itTakesTwo",
      tier: "minimum",
      edition: "Base game",
      os: [
        { family: "Windows", version: "8.1", bits: 64 },
        { family: "Windows", version: "10", bits: 64 },
      ],
      cpu: [{ model: "Intel Core i3-2100T" }, { model: "AMD FX-6100" }],
      gpu: [{ model: "NVIDIA GeForce GTX 660" }, { model: "AMD Radeon R7 260X" }],
      ram: { amount: 8, unit: "GB" },
      storage: { amount: 50, unit: "GB" },
    },
    {
      source: "itTakesTwo",
      tier: "recommended",
      edition: "Base game",
      os: [
        { family: "Windows", version: "8.1", bits: 64 },
        { family: "Windows", version: "10", bits: 64 },
      ],
      cpu: [{ model: "Intel Core i5-3570K" }, { model: "AMD Ryzen 3 1300X" }],
      gpu: [{ model: "NVIDIA GeForce GTX 980" }, { model: "AMD Radeon R9 290X" }],
      ram: { amount: 16, unit: "GB" },
      storage: { amount: 50, unit: "GB" },
    },
  ],
  "1903340": [
    {
      source: "clairObscur",
      tier: "minimum",
      edition: "Base game",
      os: [{ family: "Windows", version: "10", bits: 64 }],
      cpu: [{ model: "Intel Core i7-8700K" }, { model: "AMD Ryzen 5 1600X" }],
      gpu: [
        { model: "NVIDIA GeForce GTX 1060", vram: { amount: 6, unit: "GB" } },
        { model: "AMD Radeon RX 5600 XT", vram: { amount: 6, unit: "GB" } },
        { model: "Intel Arc A380", vram: { amount: 6, unit: "GB" } },
      ],
      ram: { amount: 8, unit: "GB" },
      storage: { amount: 55, unit: "GB", medium: "SSD" },
    },
    {
      source: "clairObscur",
      tier: "recommended",
      edition: "Base game",
      os: [{ family: "Windows", version: "11", bits: 64 }],
      cpu: [{ model: "Intel Core i7-12700K" }, { model: "AMD Ryzen 7 5800X" }],
      gpu: [
        { model: "NVIDIA GeForce RTX 3060 Ti", vram: { amount: 8, unit: "GB" } },
        { model: "AMD Radeon RX 6800 XT", vram: { amount: 16, unit: "GB" } },
      ],
      ram: { amount: 16, unit: "GB" },
      storage: { amount: 55, unit: "GB", medium: "SSD" },
    },
  ],
  "2073620": [
    {
      source: "arenaBreakout",
      tier: "minimum",
      edition: "Base game",
      os: [{ family: "Windows", version: "10", bits: 64, or_later: true }],
      cpu: [{ model: "Intel Core i5-7500" }, { model: "AMD Ryzen 5 1400" }],
      gpu: [
        { model: "NVIDIA GeForce GTX 960" },
        { model: "AMD Radeon RX 560" },
        { model: "Intel Arc A380" },
      ],
      ram: { amount: 12, unit: "GB" },
      storage: { amount: 70, unit: "GB" },
    },
    {
      source: "arenaBreakout",
      tier: "recommended",
      edition: "Base game",
      os: [{ family: "Windows", version: "10", bits: 64, or_later: true }],
      cpu: [{ model: "Intel Core i7-10700KF" }, { model: "AMD Ryzen 7 3700X" }],
      gpu: [
        { model: "NVIDIA GeForce RTX 2080" },
        { model: "AMD Radeon RX 6800 XT" },
        { model: "Intel Arc A750" },
      ],
      ram: { amount: 32, unit: "GB" },
      storage: { amount: 100, unit: "GB" },
    },
  ],
  "2507950": [
    {
      source: "deltaForce",
      tier: "minimum",
      edition: "Base game",
      os: [{ family: "Windows", version: "10", bits: 64 }],
      cpu: [{ model: "Intel Core i3-4150" }, { model: "AMD FX-6300" }],
      gpu: [
        { model: "NVIDIA GeForce GTX 960" },
        { model: "AMD Radeon R9 380" },
        { model: "Intel Arc A380" },
      ],
      ram: { amount: 12, unit: "GB" },
      storage: { amount: 88, unit: "GB" },
    },
    {
      source: "deltaForce",
      tier: "recommended",
      edition: "Base game",
      os: [{ family: "Windows", version: "10", bits: 64 }],
      cpu: [{ model: "Intel Core i5-6500" }, { model: "AMD Ryzen 5 1500X" }],
      gpu: [
        { model: "NVIDIA GeForce GTX 1060", vram: { amount: 5, unit: "GB" } },
        { model: "AMD Radeon RX 5500 XT" },
        { model: "Intel Arc A580" },
      ],
      ram: { amount: 16, unit: "GB" },
      storage: { amount: 88, unit: "GB" },
    },
  ],
  "2767030": [
    {
      source: "marvelRivals",
      tier: "minimum",
      edition: "Base game",
      os: [{ family: "Windows", version: "10", bits: 64, minimum_release: "1909" }],
      cpu: [{ model: "Intel Core i5-6600K" }, { model: "AMD Ryzen 5 1600X" }],
      gpu: [
        { model: "NVIDIA GeForce GTX 1060" },
        { model: "AMD Radeon RX 580" },
        { model: "Intel Arc A380" },
      ],
      ram: { amount: 12, unit: "GB" },
      storage: { amount: 70, unit: "GB" },
    },
    {
      source: "marvelRivals",
      tier: "recommended",
      edition: "Base game",
      os: [{ family: "Windows", version: "10", bits: 64, minimum_release: "1909" }],
      cpu: [{ model: "Intel Core i5-10400" }, { model: "AMD Ryzen 5 5600X" }],
      gpu: [
        { model: "NVIDIA GeForce RTX 2060 (Super)" },
        { model: "AMD Radeon RX 5700 XT" },
        { model: "Intel Arc A750" },
      ],
      ram: { amount: 16, unit: "GB" },
      storage: { amount: 70, unit: "GB" },
    },
  ],
  "3240220": [
    {
      source: "gtaV",
      tier: "minimum",
      edition: "Enhanced",
      os: [{ family: "Windows", version: "10", minimum_release: "1909" }],
      cpu: [{ model: "Intel Core i7-4770" }, { model: "AMD FX-9590" }],
      gpu: [
        { model: "NVIDIA GeForce GTX 1630", vram: { amount: 4, unit: "GB" } },
        { model: "AMD Radeon RX 6400", vram: { amount: 4, unit: "GB" } },
      ],
      ram: { amount: 8, unit: "GB" },
      storage: { amount: 105, unit: "GB", medium: "SSD" },
    },
    {
      source: "gtaV",
      tier: "recommended",
      edition: "Enhanced",
      os: [{ family: "Windows", version: "11" }],
      cpu: [{ model: "Intel Core i5-9600K" }, { model: "AMD Ryzen 5 3600" }],
      gpu: [
        { model: "NVIDIA GeForce RTX 3060", vram: { amount: 8, unit: "GB" } },
        { model: "AMD Radeon RX 6600 XT", vram: { amount: 8, unit: "GB" } },
      ],
      ram: { amount: 16, unit: "GB", channels: 2 },
      storage: { amount: 105, unit: "GB", direct_storage_compatible: true },
    },
  ],
};
