import type { OperatingSystem, PublisherProfile, PublisherSource } from "./model";

export const winterSaleCohort5Sources = {
  enshrouded: {
    publisher: "Keen Games",
    url: "https://enshrouded.zendesk.com/hc/en-us/articles/9223643120541-System-Requirements",
    checked_at: "2026-12-05T18:39:14Z",
    enabled: true,
  },
  inzoi: {
    publisher: "KRAFTON",
    url: "https://support.playinzoi.com/hc/en-us/articles/44409456349081-What-are-the-Minimum-Recommended-PC-specifications-for-inZOI",
    checked_at: "2026-12-05T18:39:14Z",
    enabled: true,
  },
  citiesSkylines: {
    publisher: "Paradox Interactive",
    url: "https://www.paradoxinteractive.com/games/cities-skylines/buy",
    checked_at: "2026-12-05T18:39:14Z",
    enabled: true,
  },
  mafiaDefinitiveEdition: {
    publisher: "2K",
    url: "https://support.2k.com/hc/en-us/articles/360054298454--Mafia-Definitive-Edition-System-Requirements",
    checked_at: "2026-12-05T18:39:15Z",
    enabled: true,
  },
  mafia2DefinitiveEdition: {
    publisher: "2K",
    url: "https://support.2k.com/hc/en-us/articles/360047952714--Mafia-II-Definitive-Edition-PC-System-Requirements",
    checked_at: "2026-12-05T18:39:45Z",
    enabled: true,
  },
  mafia3: {
    publisher: "2K",
    url: "https://support.2k.com/hc/en-us/articles/226127108-Mafia-III-PC-System-Requirements",
    checked_at: "2026-12-05T18:39:15Z",
    enabled: true,
  },
  midnightSuns: {
    publisher: "2K",
    url: "https://support.2k.com/hc/en-us/articles/11450331222803-Marvel-s-Midnight-Suns-PC-System-Requirements",
    checked_at: "2026-12-05T18:39:16Z",
    enabled: true,
  },
  bioshockInfinite: {
    publisher: "2K",
    url: "https://support.2k.com/hc/en-us/articles/201338173-BioShock-Infinite-PC-System-Requirements",
    checked_at: "2026-12-05T18:39:18Z",
    enabled: true,
  },
  xcomEnemyUnknown: {
    publisher: "2K",
    url: "https://support.2k.com/hc/en-us/articles/201337393--XCOM-Enemy-Unknown-PC-System-Requirements",
    checked_at: "2026-12-05T18:39:20Z",
    enabled: true,
  },
  oxygenNotIncluded: {
    publisher: "Klei Entertainment",
    url: "https://support.klei.com/hc/en-us/articles/360029880271-Oxygen-Not-Included-Minimum-System-Requirements",
    checked_at: "2026-12-05T18:39:45Z",
    enabled: true,
  },
} satisfies Record<string, PublisherSource>;

const windows7: readonly OperatingSystem[] = [{ family: "Windows", version: "7", bits: 64 }];
const windows8Point1: readonly OperatingSystem[] = [
  { family: "Windows", version: "8.1", bits: 64 },
];
const windows10: readonly OperatingSystem[] = [{ family: "Windows", version: "10", bits: 64 }];
const windows10Home: readonly OperatingSystem[] = [
  { family: "Windows", version: "10 Home", bits: 64 },
];

type Cohort5Profile = PublisherProfile<keyof typeof winterSaleCohort5Sources>;

export const winterSaleCohort5Profiles: Readonly<Record<string, readonly Cohort5Profile[]>> = {
  "1203620": [
    {
      source: "enshrouded",
      tier: "minimum",
      edition: "Base game",
      os: windows10,
      cpu: [
        { model: "Intel Core i5-6400", clock_ghz: 2.7, cores: 4 },
        { model: "AMD Ryzen 5 1500X", clock_ghz: 3.5, cores: 4 },
      ],
      gpu: [
        { model: "NVIDIA GeForce GTX 1060", vram: { amount: 6, unit: "GB" } },
        { model: "AMD Radeon RX 580", vram: { amount: 6, unit: "GB" } },
      ],
      ram: { amount: 16, unit: "GB" },
      storage: { amount: 60, unit: "GB" },
    },
    {
      source: "enshrouded",
      tier: "recommended",
      edition: "Base game",
      os: windows10,
      cpu: [
        { model: "Intel Core i7-8700", clock_ghz: 3.7, cores: 6 },
        { model: "AMD Ryzen 7 2700X", clock_ghz: 3.7, cores: 8 },
      ],
      gpu: [
        { model: "NVIDIA GeForce RTX 2070 Super", vram: { amount: 6, unit: "GB" } },
        { model: "AMD Radeon RX 6700 XT", vram: { amount: 6, unit: "GB" } },
      ],
      ram: { amount: 16, unit: "GB" },
      storage: { amount: 60, unit: "GB" },
    },
  ],
  "2456740": [
    {
      source: "inzoi",
      tier: "minimum",
      edition: "Base game",
      os: [
        { family: "Windows", version: "10" },
        { family: "Windows", version: "11" },
      ],
      cpu: [{ model: "Intel Core i5-10400" }, { model: "AMD Ryzen 5 3600" }],
      gpu: [
        { model: "NVIDIA GeForce RTX 2060", vram: { amount: 6, unit: "GB" } },
        { model: "AMD Radeon RX 5600 XT", vram: { amount: 6, unit: "GB" } },
      ],
      ram: { amount: 12, unit: "GB" },
      storage: { amount: 40, unit: "GB", medium: "SSD" },
    },
    {
      source: "inzoi",
      tier: "recommended",
      edition: "Base game",
      os: [{ family: "Windows", version: "11" }],
      cpu: [{ model: "Intel Core i7-12700K" }, { model: "AMD Ryzen 7 7800X3D" }],
      gpu: [
        { model: "NVIDIA GeForce RTX 3070", vram: { amount: 8, unit: "GB" } },
        { model: "AMD Radeon RX 6800 XT", vram: { amount: 16, unit: "GB" } },
      ],
      ram: { amount: 16, unit: "GB" },
      storage: { amount: 60, unit: "GB", medium: "SSD" },
    },
  ],
  "255710": [
    {
      source: "citiesSkylines",
      tier: "minimum",
      edition: "Base game",
      os: windows10Home,
      cpu: [
        { model: "Intel Core 2 Duo", clock_ghz: 3 },
        { model: "AMD Athlon 64 X2 6400+", clock_ghz: 3.2 },
      ],
      gpu: [
        { model: "NVIDIA GeForce GTX 260", vram: { amount: 512, unit: "MB" } },
        { model: "ATI Radeon HD 5670", vram: { amount: 512, unit: "MB" } },
      ],
      ram: { amount: 4, unit: "GB" },
      storage: { amount: 4, unit: "GB" },
    },
    {
      source: "citiesSkylines",
      tier: "recommended",
      edition: "Base game",
      os: windows10Home,
      cpu: [
        { model: "Intel Core i5-3470", clock_ghz: 3.2 },
        { model: "AMD FX-6300", clock_ghz: 3.5 },
      ],
      gpu: [
        { model: "NVIDIA GeForce GTX 660", vram: { amount: 2, unit: "GB" } },
        { model: "AMD Radeon HD 7870", vram: { amount: 2, unit: "GB" } },
      ],
      ram: { amount: 6, unit: "GB" },
      storage: { amount: 4, unit: "GB" },
    },
  ],
  "1030840": [
    {
      source: "mafiaDefinitiveEdition",
      tier: "minimum",
      os: windows10,
      cpu: [
        { model: "Intel Core i5-2550K", clock_ghz: 3.4 },
        { model: "AMD FX-8120", clock_ghz: 3.1 },
      ],
      gpu: [{ model: "NVIDIA GeForce GTX 660" }, { model: "AMD Radeon HD 7870" }],
      ram: { amount: 6, unit: "GB" },
      storage: { amount: 50, unit: "GB" },
    },
    {
      source: "mafiaDefinitiveEdition",
      tier: "recommended",
      os: windows10,
      cpu: [
        { model: "Intel Core i7-3770", clock_ghz: 3.4 },
        { model: "AMD FX-8350", clock_ghz: 4.2 },
      ],
      gpu: [{ model: "NVIDIA GeForce GTX 1080" }, { model: "AMD Radeon RX 5700" }],
      ram: { amount: 16, unit: "GB" },
      storage: { amount: 50, unit: "GB" },
    },
  ],
  "1030830": [
    {
      source: "mafia2DefinitiveEdition",
      tier: "minimum",
      os: windows8Point1,
      cpu: [{ model: "Intel Core i5-2500K" }, { model: "AMD FX-8120" }],
      gpu: [{ model: "NVIDIA GeForce GTX 660" }, { model: "AMD Radeon HD 7870" }],
      gpu_vram: { amount: 2, unit: "GB" },
      ram: { amount: 6, unit: "GB" },
      storage: { amount: 50, unit: "GB" },
    },
    {
      source: "mafia2DefinitiveEdition",
      tier: "recommended",
      os: windows8Point1,
      cpu: [{ model: "Intel Core i7-3770" }, { model: "AMD FX-8350", clock_ghz: 4 }],
      gpu: [{ model: "NVIDIA GeForce GTX 780" }, { model: "AMD Radeon R9 290X" }],
      gpu_vram: { amount: 4, unit: "GB" },
      ram: { amount: 8, unit: "GB" },
      storage: { amount: 50, unit: "GB" },
    },
  ],
  "360430": [
    {
      source: "mafia3",
      tier: "minimum",
      os: windows7,
      cpu: [{ model: "Intel Core i5-2500K" }],
      gpu: [{ model: "NVIDIA GeForce GTX 660" }, { model: "AMD Radeon HD 7870" }],
      gpu_vram: { amount: 2, unit: "GB" },
      ram: { amount: 6, unit: "GB" },
      storage: { amount: 50, unit: "GB" },
    },
    {
      source: "mafia3",
      tier: "recommended",
      os: windows7,
      cpu: [{ model: "Intel Core i7-3770" }],
      gpu: [{ model: "NVIDIA GeForce GTX 780" }, { model: "AMD Radeon R9 290X" }],
      gpu_vram: { amount: 4, unit: "GB" },
      ram: { amount: 8, unit: "GB" },
      storage: { amount: 50, unit: "GB" },
    },
  ],
  "368260": [
    {
      source: "midnightSuns",
      tier: "minimum",
      edition: "Base game",
      os: windows10,
      cpu: [{ model: "AMD Ryzen 3 2200G" }, { model: "Intel Core i5-4430" }],
      gpu: [{ model: "AMD Radeon RX 470" }, { model: "NVIDIA GeForce GTX 960" }],
      ram: { amount: 8, unit: "GB" },
      storage: { amount: 60, unit: "GB" },
    },
    {
      source: "midnightSuns",
      tier: "recommended",
      edition: "Base game",
      os: windows10,
      cpu: [{ model: "AMD Ryzen 5 2600X" }, { model: "Intel Core i7-6700" }],
      gpu: [{ model: "AMD Radeon RX 5700" }, { model: "NVIDIA GeForce GTX 1070" }],
      ram: { amount: 16, unit: "GB" },
      storage: { amount: 60, unit: "GB" },
    },
  ],
  "8870": [
    {
      source: "bioshockInfinite",
      tier: "minimum",
      edition: "Base game",
      os: [{ family: "Windows", version: "Vista Service Pack 2", bits: 32 }],
      cpu: [
        { model: "Intel Core 2 Duo", clock_ghz: 2.4 },
        { model: "AMD Athlon X2", clock_ghz: 2.7 },
      ],
      gpu: [
        { model: "ATI Radeon HD 3870" },
        { model: "NVIDIA GeForce 8800 GT" },
        { model: "Intel HD 3000" },
      ],
      gpu_vram: { amount: 512, unit: "MB" },
      ram: { amount: 2, unit: "GB" },
      storage: { amount: 20, unit: "GB" },
    },
    {
      source: "bioshockInfinite",
      tier: "recommended",
      edition: "Base game",
      os: [{ family: "Windows", version: "7 Service Pack 1", bits: 64 }],
      cpu: [{ cores: 4 }],
      gpu: [{ model: "AMD Radeon HD 6950" }, { model: "NVIDIA GeForce GTX 560" }],
      gpu_vram: { amount: 1024, unit: "MB" },
      ram: { amount: 4, unit: "GB" },
      storage: { amount: 30, unit: "GB" },
    },
  ],
  "200510": [
    {
      source: "xcomEnemyUnknown",
      tier: "minimum",
      edition: "Base game",
      os: [{ family: "Windows", version: "Vista" }],
      cpu: [{ clock_ghz: 2, cores: 2 }],
      gpu: [{ model: "NVIDIA GeForce 8600 GT" }, { model: "ATI Radeon HD 2600 XT" }],
      ram: { amount: 2, unit: "GB" },
      storage: { amount: 20, unit: "GB" },
    },
    {
      source: "xcomEnemyUnknown",
      tier: "recommended",
      edition: "Base game",
      os: [{ family: "Windows", version: "7" }],
      cpu: [
        { clock_ghz: 2, cores: 2 },
        { model: "Intel Core 2 Duo", clock_ghz: 2.4 },
        { model: "AMD Athlon X2", clock_ghz: 2.7 },
      ],
      gpu: [{ model: "NVIDIA GeForce 9000 series" }, { model: "ATI Radeon HD 3000 series" }],
      ram: { amount: 4, unit: "GB" },
      storage: { amount: 20, unit: "GB" },
    },
  ],
  "457140": [
    {
      source: "oxygenNotIncluded",
      tier: "minimum",
      edition: "Base game",
      os: [{ family: "Windows", version: "10", minimum_release: "21H1" }],
      cpu: [{ model: "Intel Core i5", clock_ghz: 2, cores: 2 }],
      gpu: [{ model: "Intel HD 4600" }],
      ram: { amount: 8, unit: "GB" },
      storage: { amount: 3, unit: "GB" },
    },
  ],
};
