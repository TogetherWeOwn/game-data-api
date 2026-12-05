import type { OperatingSystem, PublisherProfile, PublisherSource } from "./model";

export const winterSaleSources = {
  titanfall2: {
    publisher: "Electronic Arts",
    url: "https://www.ea.com/games/titanfall/titanfall-2",
    checked_at: "2026-12-05T06:43:08Z",
    enabled: true,
  },
  monsterHunterRise: {
    publisher: "Capcom",
    url: "https://www.monsterhunter.com/rise-steam/us/",
    checked_at: "2026-12-05T06:42:18Z",
    enabled: true,
  },
  godOfWar: {
    publisher: "Sony Interactive Entertainment",
    url: "https://www.playstation.com/en-us/games/god-of-war/pc/",
    checked_at: "2026-12-05T06:41:58Z",
    enabled: true,
  },
  lastOfUsPart1: {
    publisher: "Sony Interactive Entertainment",
    url: "https://www.playstation.com/en-us/games/the-last-of-us-part-i/pc/",
    checked_at: "2026-12-05T06:42:13Z",
    enabled: true,
  },
  ratchetRiftApart: {
    publisher: "Sony Interactive Entertainment",
    url: "https://support.nixxes.com/hc/en-us/articles/48538199615891-What-are-the-PC-system-requirements",
    checked_at: "2026-12-05T06:42:43Z",
    enabled: true,
  },
  ghostOfTsushima: {
    publisher: "Sony Interactive Entertainment",
    url: "https://support.nixxes.com/hc/en-us/articles/49221383591187-What-are-the-PC-system-requirements",
    checked_at: "2026-12-05T06:42:43Z",
    enabled: true,
  },
  godOfWarRagnarok: {
    publisher: "Sony Interactive Entertainment",
    url: "https://www.playstation.com/en-us/games/god-of-war-ragnarok/pc/",
    checked_at: "2026-12-05T06:41:59Z",
    enabled: true,
  },
  horizonForbiddenWest: {
    publisher: "Sony Interactive Entertainment",
    url: "https://support.nixxes.com/hc/en-us/articles/48738274617107-What-are-the-system-requirements-for-Horizon-Forbidden-West-Complete-Edition-PC",
    checked_at: "2026-12-05T06:42:43Z",
    enabled: true,
  },
  lastOfUsPart2: {
    publisher: "Sony Interactive Entertainment",
    url: "https://feedback.naughtydog.com/hc/en-us/articles/36250791958036-What-are-the-PC-system-requirements-for-The-Last-of-Us-Part-II-Remastered",
    checked_at: "2026-12-05T06:42:45Z",
    enabled: true,
  },
  spiderMan2: {
    publisher: "Sony Interactive Entertainment",
    url: "https://support.nixxes.com/hc/en-us/articles/49283699730451-What-are-the-system-requirements-for-Marvel-s-Spider-Man-2-PC",
    checked_at: "2026-12-05T06:42:43Z",
    enabled: true,
  },
} satisfies Record<string, PublisherSource>;

const windowsLegacy: readonly OperatingSystem[] = ["7", "8", "8.1", "10"].map(
  (version) => ({ family: "Windows", version, bits: 64 }),
);
const windows10: readonly OperatingSystem[] = [{ family: "Windows", version: "10", bits: 64 }];
const windows1809: readonly OperatingSystem[] = [{ family: "Windows", version: "10 1809", bits: 64 }];
const windows1909: readonly OperatingSystem[] = [{ family: "Windows", version: "10", minimum_release: "1909" }];
const windows1909x64: readonly OperatingSystem[] = [{ ...windows1909[0], bits: 64 }];
const windows1909Or11: readonly OperatingSystem[] = [...windows1909, { family: "Windows", version: "11" }];

type WinterSaleProfile = PublisherProfile<keyof typeof winterSaleSources>;

export const winterSaleProfiles: Readonly<Record<string, readonly WinterSaleProfile[]>> = {
  "1237970": [ // Titanfall 2
    {
      source: "titanfall2", tier: "minimum",
      os: windowsLegacy,
      cpu: [{ model: "Intel Core i3-6300T" }],
      gpu: [
        { model: "NVIDIA GeForce GTX 660", vram: { amount: 2, unit: "GB" } },
        { model: "AMD Radeon HD 7850", vram: { amount: 2, unit: "GB" } },
      ],
      ram: { amount: 8, unit: "GB" },
      storage: { amount: 45, unit: "GB" },
    },
    {
      source: "titanfall2", tier: "recommended",
      os: windowsLegacy,
      cpu: [{ model: "Intel Core i5-6600" }],
      gpu: [
        { model: "NVIDIA GeForce GTX 1060", vram: { amount: 6, unit: "GB" } },
        { model: "AMD Radeon RX 480", vram: { amount: 8, unit: "GB" } },
      ],
      ram: { amount: 16, unit: "GB" },
      storage: { amount: 45, unit: "GB" },
    },
  ],
  "1446780": [ // Monster Hunter Rise, base game
    {
      source: "monsterHunterRise", tier: "minimum",
      os: windows10,
      cpu: [{ model: "Intel Core i3-4130" }, { model: "Intel Core i5-3470" }, { model: "AMD FX-6100" }],
      gpu: [{ model: "NVIDIA GeForce GT 1030 (DDR4)" }, { model: "AMD Radeon RX 550" }],
      ram: { amount: 8, unit: "GB" },
      storage: { amount: 36, unit: "GB" },
    },
    {
      source: "monsterHunterRise", tier: "recommended",
      os: windows10,
      cpu: [{ model: "Intel Core i5-4460" }, { model: "AMD FX-8300" }],
      gpu: [
        { model: "NVIDIA GeForce GTX 1060", vram: { amount: 3, unit: "GB" } },
        { model: "AMD Radeon RX 570", vram: { amount: 4, unit: "GB" } },
      ],
      ram: { amount: 8, unit: "GB" },
      storage: { amount: 36, unit: "GB" },
    },
  ],
  "1593500": [ // God of War
    {
      source: "godOfWar", tier: "minimum",
      os: windows1809,
      cpu: [{ model: "Intel Core i5-2500K", cores: 4, clock_ghz: 3.3 }, { model: "AMD Ryzen 3 1200", cores: 4, clock_ghz: 3.1 }],
      gpu: [
        { model: "NVIDIA GeForce GTX 960", vram: { amount: 4, unit: "GB" } },
        { model: "AMD Radeon R9 290X", vram: { amount: 4, unit: "GB" } },
      ],
      ram: { amount: 8, unit: "GB" },
      storage: { amount: 70, unit: "GB", medium: "HDD" },
    },
    {
      source: "godOfWar", tier: "recommended",
      os: windows1809,
      cpu: [{ model: "Intel Core i5-6600K", cores: 4, clock_ghz: 3.5 }, { model: "AMD Ryzen 5 2400G", cores: 4, clock_ghz: 3.6 }],
      gpu: [
        { model: "NVIDIA GeForce GTX 1060", vram: { amount: 6, unit: "GB" } },
        { model: "AMD Radeon RX 570", vram: { amount: 4, unit: "GB" } },
      ],
      ram: { amount: 8, unit: "GB" },
      storage: { amount: 70, unit: "GB", medium: "SSD" },
    },
  ],
  "1888930": [ // The Last of Us Part I
    {
      source: "lastOfUsPart1", tier: "minimum",
      os: windows1909x64,
      cpu: [{ model: "AMD Ryzen 5 1500X" }, { model: "Intel Core i7-4770K" }],
      gpu: [
        { model: "AMD Radeon RX 470", vram: { amount: 4, unit: "GB" } },
        { model: "AMD Radeon RX 6500 XT", vram: { amount: 4, unit: "GB" } },
        { model: "NVIDIA GeForce GTX 970", vram: { amount: 4, unit: "GB" } },
        { model: "NVIDIA GeForce GTX 1050 Ti", vram: { amount: 4, unit: "GB" } },
      ],
      ram: { amount: 16, unit: "GB" },
      storage: { amount: 100, unit: "GB", medium: "SSD" },
    },
    {
      source: "lastOfUsPart1", tier: "recommended",
      os: windows1909x64,
      cpu: [{ model: "AMD Ryzen 5 3600X" }, { model: "Intel Core i7-8700" }],
      gpu: [
        { model: "AMD Radeon RX 5700 XT", vram: { amount: 8, unit: "GB" } },
        { model: "AMD Radeon RX 6600 XT", vram: { amount: 8, unit: "GB" } },
        { model: "NVIDIA GeForce RTX 2070 Super", vram: { amount: 8, unit: "GB" } },
        { model: "NVIDIA GeForce RTX 3060", vram: { amount: 8, unit: "GB" } },
      ],
      ram: { amount: 16, unit: "GB" },
      storage: { amount: 100, unit: "GB", medium: "SSD" },
    },
  ],
  "1895880": [ // Ratchet & Clank: Rift Apart
    {
      source: "ratchetRiftApart", tier: "minimum",
      os: windows1909x64,
      cpu: [{ model: "Intel Core i3-8100" }, { model: "AMD Ryzen 3 3100" }],
      gpu: [{ model: "NVIDIA GeForce GTX 960" }, { model: "AMD Radeon RX 470" }],
      ram: { amount: 8, unit: "GB" },
      storage: { amount: 75, unit: "GB", medium: "HDD" },
    },
    {
      source: "ratchetRiftApart", tier: "recommended",
      os: windows1909x64,
      cpu: [{ model: "Intel Core i5-8400" }, { model: "AMD Ryzen 5 3600" }],
      gpu: [{ model: "NVIDIA GeForce RTX 2060" }, { model: "AMD Radeon RX 5700" }],
      ram: { amount: 16, unit: "GB" },
      storage: { amount: 75, unit: "GB", medium: "SSD" },
    },
  ],
  "2215430": [ // Ghost of Tsushima Director's Cut
    {
      source: "ghostOfTsushima", tier: "minimum",
      os: windows1909,
      cpu: [{ model: "Intel Core i3-7100" }, { model: "AMD Ryzen 3 1200" }],
      gpu: [
        { model: "NVIDIA GeForce GTX 960", vram: { amount: 4, unit: "GB" } },
        { model: "AMD Radeon RX 5500 XT", vram: { amount: 4, unit: "GB" } },
      ],
      ram: { amount: 8, unit: "GB" },
      storage: { amount: 75, unit: "GB", medium: "HDD" },
    },
    {
      source: "ghostOfTsushima", tier: "recommended",
      os: windows1909,
      cpu: [{ model: "Intel Core i5-8600" }, { model: "AMD Ryzen 5 3600" }],
      gpu: [{ model: "NVIDIA GeForce RTX 2060" }, { model: "AMD Radeon RX 5600 XT" }],
      ram: { amount: 16, unit: "GB" },
      storage: { amount: 75, unit: "GB", medium: "SSD" },
    },
  ],
  "2322010": [ // God of War Ragnarök
    {
      source: "godOfWarRagnarok", tier: "minimum",
      os: windows10,
      cpu: [{ model: "Intel Core i5-4670K" }, { model: "AMD Ryzen 3 1200" }],
      gpu: [{ model: "NVIDIA GeForce GTX 1060" }, { model: "AMD Radeon RX 5500 XT" }],
      ram: { amount: 8, unit: "GB" },
      storage: { amount: 190, unit: "GB", medium: "SSD" },
    },
    {
      source: "godOfWarRagnarok", tier: "recommended",
      os: windows10,
      cpu: [{ model: "Intel Core i5-8600" }, { model: "AMD Ryzen 5 3600" }],
      gpu: [{ model: "NVIDIA GeForce RTX 2060 Super" }, { model: "AMD Radeon RX 5700" }],
      ram: { amount: 16, unit: "GB" },
      storage: { amount: 190, unit: "GB", medium: "SSD" },
    },
  ],
  "2420110": [ // Horizon Forbidden West Complete Edition
    {
      source: "horizonForbiddenWest", tier: "minimum",
      os: windows1909Or11,
      cpu: [{ model: "Intel Core i3-8100" }, { model: "AMD Ryzen 3 1300X" }],
      gpu: [
        { model: "NVIDIA GeForce GTX 1650", vram: { amount: 4, unit: "GB" } },
        { model: "AMD Radeon RX 5500 XT", vram: { amount: 4, unit: "GB" } },
      ],
      ram: { amount: 16, unit: "GB" },
      storage: { amount: 150, unit: "GB", medium: "SSD" },
    },
    {
      source: "horizonForbiddenWest", tier: "recommended",
      os: windows1909Or11,
      cpu: [{ model: "Intel Core i5-8600" }, { model: "AMD Ryzen 5 3600" }],
      gpu: [
        { model: "NVIDIA GeForce RTX 3060", vram: { amount: 8, unit: "GB" } },
        { model: "AMD Radeon RX 5700", vram: { amount: 8, unit: "GB" } },
      ],
      ram: { amount: 16, unit: "GB" },
      storage: { amount: 150, unit: "GB", medium: "SSD" },
    },
  ],
  "2531310": [ // The Last of Us Part II Remastered
    {
      source: "lastOfUsPart2", tier: "minimum",
      os: windows1909Or11,
      cpu: [{ model: "Intel Core i3-8100" }, { model: "AMD Ryzen 3 1300X" }],
      gpu: [
        { model: "NVIDIA GeForce GTX 1650", vram: { amount: 4, unit: "GB" } },
        { model: "AMD Radeon RX 5500 XT", vram: { amount: 4, unit: "GB" } },
      ],
      ram: { amount: 16, unit: "GB" },
      storage: { amount: 150, unit: "GB", medium: "SSD" },
    },
    {
      source: "lastOfUsPart2", tier: "recommended",
      os: windows1909Or11,
      cpu: [{ model: "Intel Core i5-8600" }, { model: "AMD Ryzen 5 3600" }],
      gpu: [
        { model: "NVIDIA GeForce RTX 3060", vram: { amount: 8, unit: "GB" } },
        { model: "AMD Radeon RX 5700", vram: { amount: 8, unit: "GB" } },
      ],
      ram: { amount: 16, unit: "GB" },
      storage: { amount: 150, unit: "GB", medium: "SSD" },
    },
  ],
  "2651280": [ // Marvel's Spider-Man 2
    {
      source: "spiderMan2", tier: "minimum",
      os: windows1909Or11,
      cpu: [{ model: "Intel Core i3-8100" }, { model: "AMD Ryzen 3 3100" }],
      gpu: [
        { model: "NVIDIA GeForce GTX 1650", vram: { amount: 4, unit: "GB" } },
        { model: "AMD Radeon RX 5500 XT", vram: { amount: 4, unit: "GB" } },
      ],
      ram: { amount: 16, unit: "GB" },
      storage: { amount: 140, unit: "GB", medium: "SSD" },
    },
    {
      source: "spiderMan2", tier: "recommended",
      os: windows1909Or11,
      cpu: [{ model: "Intel Core i5-8400" }, { model: "AMD Ryzen 5 3600" }],
      gpu: [
        { model: "NVIDIA GeForce RTX 3060", vram: { amount: 8, unit: "GB" } },
        { model: "AMD Radeon RX 5700", vram: { amount: 8, unit: "GB" } },
      ],
      ram: { amount: 16, unit: "GB" },
      storage: { amount: 140, unit: "GB", medium: "SSD" },
    },
  ],
};
