import type { PublisherProfile, PublisherSource } from "./model";

export const winterSaleCohort6Sources = {
  dawnOfWar4: {
    publisher: "Deep Silver (Plaion)",
    url: "https://playersupport.plaion.com/en/support/solutions/articles/10000024053-system-requirements",
    checked_at: "2026-12-05T21:18:48Z",
    enabled: true,
  },
  wardogs: {
    publisher: "Team17",
    url: "https://support.team17.com/en/articles/819639-wardogs-system-requirements",
    checked_at: "2026-12-05T21:18:44Z",
    enabled: true,
  },
  farmingSimulator25: {
    publisher: "GIANTS Software",
    url: "https://www.farming-simulator.com/about.php?lang=en&country=us",
    checked_at: "2026-12-05T21:17:50Z",
    enabled: true,
  },
  theQuarry: {
    publisher: "2K",
    url: "https://support.2k.com/hc/en-us/articles/6379329545363-The-Quarry-PC-Requirements",
    checked_at: "2026-12-05T21:18:28Z",
    enabled: true,
  },
  pgaTour2k25: {
    publisher: "2K",
    url: "https://support.2k.com/hc/en-us/articles/38425736788243-PGA-TOUR-2K25-PC-System-Requirements",
    checked_at: "2026-12-05T21:18:30Z",
    enabled: true,
  },
  xcomChimeraSquad: {
    publisher: "2K",
    url: "https://support.2k.com/hc/en-us/articles/360045911054--XCOM-Chimera-Squad-System-Requirements",
    checked_at: "2026-12-05T21:18:24Z",
    enabled: true,
  },
  ageOfWondersPlanetfall: {
    publisher: "Paradox Interactive",
    url: "https://www.paradoxinteractive.com/games/age-of-wonders-planetfall/buy",
    checked_at: "2026-12-05T21:20:35Z",
    enabled: true,
  },
  tinyTinasWonderlands: {
    publisher: "2K",
    url: "https://support.borderlands.com/hc/en-us/articles/40049502949267",
    checked_at: "2026-12-05T21:19:32Z",
    enabled: true,
  },
  borderlandsGotyEnhanced: {
    publisher: "2K",
    url: "https://support.borderlands.com/hc/en-us/articles/40049233865363",
    checked_at: "2026-12-05T21:19:28Z",
    enabled: true,
  },
  battletech: {
    publisher: "Paradox Interactive",
    url: "https://www.paradoxinteractive.com/games/battletech/buy",
    checked_at: "2026-12-05T21:20:29Z",
    enabled: true,
  },
} satisfies Record<string, PublisherSource>;

type Cohort6Profile = PublisherProfile<keyof typeof winterSaleCohort6Sources>;

export const winterSaleCohort6Profiles: Readonly<Record<string, readonly Cohort6Profile[]>> = {
  "2272360": [ // Warhammer 40,000: Dawn of War IV
    {
      source: "dawnOfWar4", tier: "minimum", edition: "Base game",
      os: [{ family: "Windows", version: "11", bits: 64 }],
      cpu: [{ model: "Intel Core i5-10600K" }, { model: "AMD Ryzen 5 2600X" }],
      gpu: [{ model: "NVIDIA GeForce GTX 1660" }, { model: "AMD Radeon RX 5700" }],
      ram: { amount: 16, unit: "GB" },
      storage: { amount: 125, unit: "GB", medium: "SSD" },
    },
    {
      source: "dawnOfWar4", tier: "recommended", edition: "Base game",
      os: [{ family: "Windows", version: "11", bits: 64 }],
      cpu: [{ model: "Intel Core i7-12700" }, { model: "AMD Ryzen 5 7600X" }],
      gpu: [{ model: "NVIDIA GeForce RTX 3060 Ti" }, { model: "AMD Radeon RX 9060" }],
      ram: { amount: 32, unit: "GB" },
      storage: { amount: 125, unit: "GB", medium: "NVMe" },
    },
  ],
  "1867240": [ // WARDOGS
    {
      source: "wardogs", tier: "minimum", edition: "Base game",
      os: [{ family: "Windows", version: "10", bits: 64 }],
      cpu: [{ model: "Intel Core i5 8600" }, { model: "AMD Ryzen 5 3500" }],
      gpu: [{ model: "Nvidia GTX 1660" }, { model: "Radeon RX 590" }],
      ram: { amount: 16, unit: "GB" },
      storage: { amount: 50, unit: "GB" },
    },
    {
      source: "wardogs", tier: "recommended", edition: "Base game",
      os: [{ family: "Windows", version: "11", bits: 64 }],
      cpu: [{ model: "Intel Core i7 12700k" }, { model: "AMD Ryzen 7 5700x" }],
      gpu: [{ model: "Nvidia RTX 3070" }, { model: "AMD Radeon RX 6700 XT" }],
      ram: { amount: 16, unit: "GB" },
      storage: { amount: 50, unit: "GB" },
    },
  ],
  "2300320": [ // Farming Simulator 25
    {
      source: "farmingSimulator25", tier: "minimum", edition: "Base game",
      os: [{ family: "Windows", version: "10", bits: 64 }, { family: "Windows", version: "11", bits: 64 }],
      cpu: [{ model: "Intel Core i5-6400" }, { model: "AMD Ryzen 5 1400" }],
      gpu: [{ model: "NVIDIA GeForce GTX 1050 Ti" }, { model: "AMD Radeon RX 470" }],
      gpu_vram: { amount: 3, unit: "GB" },
      ram: { amount: 8, unit: "GB" },
      storage: { amount: 45, unit: "GB" },
    },
  ],
  "1577120": [ // The Quarry
    {
      source: "theQuarry", tier: "minimum", edition: "Base game",
      os: [{ family: "Windows", version: "10", bits: 64 }],
      cpu: [{ model: "Intel Core i5-3570" }, { model: "AMD FX-8350" }],
      gpu: [{ model: "NVIDIA GeForce GTX 780" }, { model: "AMD Radeon RX 470" }],
      gpu_vram: { amount: 3, unit: "GB" },
      ram: { amount: 8, unit: "GB" },
      storage: { amount: 50, unit: "GB" },
    },
    {
      source: "theQuarry", tier: "recommended", edition: "Base game",
      os: [{ family: "Windows", version: "10", bits: 64 }],
      cpu: [{ model: "Intel Core i9-10900K" }, { model: "AMD Ryzen 7 3800XT" }],
      gpu: [{ model: "NVIDIA GeForce RTX 2060" }, { model: "AMD Radeon RX 5700" }],
      gpu_vram: { amount: 6, unit: "GB" },
      ram: { amount: 16, unit: "GB" },
      storage: { amount: 50, unit: "GB" },
    },
  ],
  "2385530": [ // PGA TOUR 2K25
    {
      source: "pgaTour2k25", tier: "minimum", edition: "Base game",
      os: [{ family: "Windows", version: "10" }],
      cpu: [{ model: "AMD Ryzen 5 1600" }, { model: "Intel Core i5-6600K" }],
      gpu: [{ model: "NVIDIA GeForce GTX 1050 Ti" }, { model: "AMD Radeon RX 570" }],
      ram: { amount: 8, unit: "GB" },
      storage: { amount: 30, unit: "GB" },
    },
    {
      source: "pgaTour2k25", tier: "recommended", edition: "Base game",
      os: [{ family: "Windows", version: "10" }],
      cpu: [{ model: "AMD Ryzen 7 2700X" }, { model: "Intel Core i7-6700" }],
      gpu: [{ model: "NVIDIA GeForce RTX 2060 Super" }, { model: "AMD Radeon RX 5700 XT" }],
      ram: { amount: 12, unit: "GB" },
      storage: { amount: 30, unit: "GB" },
    },
  ],
  "882100": [ // XCOM: Chimera Squad
    {
      source: "xcomChimeraSquad", tier: "minimum", edition: "Base game",
      os: [{ family: "Windows", version: "7", bits: 64 }],
      cpu: [{ clock_ghz: 2.4, cores: 4 }],
      gpu: [{ model: "ATI Radeon HD 7770", vram: { amount: 1, unit: "GB" } }, { model: "NVIDIA GeForce 650" }],
      ram: { amount: 4, unit: "GB" },
      storage: { amount: 18, unit: "GB" },
    },
    {
      source: "xcomChimeraSquad", tier: "recommended", edition: "Base game",
      os: [{ family: "Windows", version: "7", bits: 64 }, { family: "Windows", version: "8.1", bits: 64 }, { family: "Windows", version: "10", bits: 64 }],
      cpu: [{ clock_ghz: 3, cores: 4 }],
      gpu: [{ model: "ATI Radeon R9 290", vram: { amount: 2, unit: "GB" } }, { model: "NVIDIA GeForce GTX 980" }],
      ram: { amount: 8, unit: "GB" },
      storage: { amount: 18, unit: "GB" },
    },
  ],
  "718850": [ // Age of Wonders: Planetfall
    {
      source: "ageOfWondersPlanetfall", tier: "minimum", edition: "Base game",
      os: [{ family: "Windows", version: "10 Home", bits: 64 }],
      cpu: [{ model: "Intel Core i5 (3rd Generation)" }, { model: "AMD FX Series" }],
      gpu: [{ model: "Nvidia GTX 650 Ti", vram: { amount: 1, unit: "GB" } }, { model: "AMD Radeon HD 7770" }],
      ram: { amount: 6, unit: "GB" },
      storage: { amount: 20, unit: "GB" },
    },
    {
      source: "ageOfWondersPlanetfall", tier: "recommended", edition: "Base game",
      os: [{ family: "Windows", version: "10 Home", bits: 64 }],
      cpu: [{ model: "Intel Core i5 (7th or 8th Generation)" }, { model: "AMD Ryzen 5" }],
      gpu: [{ model: "Nvidia GTX 1060", vram: { amount: 3, unit: "GB" } }, { model: "AMD Radeon RX 570", vram: { amount: 4, unit: "GB" } }],
      ram: { amount: 8, unit: "GB" },
      storage: { amount: 20, unit: "GB" },
    },
  ],
  "1286680": [ // Tiny Tina's Wonderlands
    {
      source: "tinyTinasWonderlands", tier: "minimum", edition: "Base game",
      os: [{ family: "Windows", version: "10" }],
      cpu: [{ model: "AMD FX-8350" }, { model: "Intel Core i5-3570" }],
      gpu: [{ model: "AMD Radeon RX 470" }, { model: "NVIDIA GeForce GTX 960", vram: { amount: 4, unit: "GB" } }],
      ram: { amount: 6, unit: "GB" },
      storage: { amount: 75, unit: "GB", medium: "HDD" },
    },
    {
      source: "tinyTinasWonderlands", tier: "recommended", edition: "Base game",
      os: [{ family: "Windows", version: "10" }],
      cpu: [{ model: "AMD Ryzen 5 2600" }, { model: "Intel Core i7-4770" }],
      gpu: [{ model: "AMD Radeon RX 590", vram: { amount: 8, unit: "GB" } }, { model: "NVIDIA GeForce GTX 1060", vram: { amount: 6, unit: "GB" } }],
      ram: { amount: 16, unit: "GB" },
      storage: { amount: 75, unit: "GB", medium: "HDD" },
    },
  ],
  "729040": [ // Borderlands Game of the Year Enhanced
    {
      source: "borderlandsGotyEnhanced", tier: "minimum", edition: "Enhanced",
      os: [{ family: "Windows", version: "7", bits: 64, or_later: true }],
      cpu: [{ model: "Intel Core i3-530", clock_ghz: 2.93 }, { model: "AMD Phenom 9950", clock_ghz: 2.6 }],
      gpu: [{ model: "NVIDIA GeForce GTX 660" }, { model: "AMD Radeon HD 6970" }],
      ram: { amount: 4, unit: "GB" },
      storage: { amount: 25, unit: "GB" },
    },
  ],
  "637090": [ // BATTLETECH
    {
      source: "battletech", tier: "minimum", edition: "Base game",
      os: [{ family: "Windows", version: "10 Home", bits: 64 }],
      cpu: [{ model: "Intel Core i3-2105" }, { model: "AMD Phenom II X3 720" }],
      gpu: [{ model: "GeForce GTX 560 Ti" }, { model: "Radeon HD 5870" }],
      ram: { amount: 8, unit: "GB" },
      storage: { amount: 30, unit: "GB", medium: "HDD" },
    },
    {
      source: "battletech", tier: "recommended", edition: "Base game",
      os: [{ family: "Windows", version: "10 Home", bits: 64 }],
      cpu: [{ model: "Intel Core i5-4460" }, { model: "AMD FX 4300" }],
      gpu: [{ model: "GeForce GTX 670" }, { model: "Radeon R9 285" }],
      ram: { amount: 16, unit: "GB" },
      storage: { amount: 30, unit: "GB", medium: "SSD" },
    },
  ],
};
