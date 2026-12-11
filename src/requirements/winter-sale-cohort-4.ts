import type { OperatingSystem, PublisherProfile, PublisherSource } from "./model";

export const winterSaleCohort4Sources = {
  deadByDaylight: {
    publisher: "Behaviour Interactive",
    url: "https://support.deadbydaylight.com/hc/en-us/articles/360054830831-What-are-the-minimum-requirements-to-run-Dead-by-Daylight",
    checked_at: "2026-12-05T13:25:21Z",
    enabled: true,
  },
  finalFantasy14: {
    publisher: "Square Enix",
    url: "https://na.finalfantasyxiv.com/system_requirements/",
    checked_at: "2026-12-05T13:26:06Z",
    enabled: true,
  },
  borderlands3: {
    publisher: "2K",
    url: "https://support.borderlands.com/hc/en-us/articles/40343078235411-Borderlands-3-System-Requirements",
    checked_at: "2026-12-05T13:27:06Z",
    enabled: true,
  },
  borderlands4: {
    publisher: "2K",
    url: "https://support.borderlands.com/hc/en-us/articles/42243419935251-Borderlands-4-PC-System-Requirements",
    checked_at: "2026-12-05T13:25:21Z",
    enabled: true,
  },
  citiesSkylines2: {
    publisher: "Paradox Interactive",
    url: "https://www.paradoxinteractive.com/games/cities-skylines-ii/buy",
    checked_at: "2026-12-05T13:25:21Z",
    enabled: true,
  },
  crusaderKings3: {
    publisher: "Paradox Interactive",
    url: "https://www.paradoxinteractive.com/games/crusader-kings-iii/buy",
    checked_at: "2026-12-05T13:40:38Z",
    enabled: true,
  },
  victoria3: {
    publisher: "Paradox Interactive",
    url: "https://www.paradoxinteractive.com/games/victoria-3/buy",
    checked_at: "2026-12-05T13:25:21Z",
    enabled: true,
  },
  civilization7: {
    publisher: "2K",
    url: "https://support.civilization.com/hc/en-us/articles/37234975360019-Civilization-VII-PC-System-Requirements",
    checked_at: "2026-12-05T13:27:06Z",
    enabled: true,
  },
  mafiaTheOldCountry: {
    publisher: "2K",
    url: "https://support.2k.com/hc/en-us/articles/42584554585107--Mafia-The-Old-Country-PC-System-Requirements",
    checked_at: "2026-12-05T13:27:06Z",
    enabled: true,
  },
  xcom2: {
    publisher: "2K",
    url: "https://support.2k.com/hc/en-us/articles/215908468-XCOM-2-System-Requirements",
    checked_at: "2026-12-05T13:27:06Z",
    enabled: true,
  },
} satisfies Record<string, PublisherSource>;

const windows7: readonly OperatingSystem[] = [{ family: "Windows", version: "7", bits: 64 }];
const windows10: readonly OperatingSystem[] = [{ family: "Windows", version: "10", bits: 64 }];
const windows11: readonly OperatingSystem[] = [{ family: "Windows", version: "11", bits: 64 }];
const windows10Or11 = [...windows10, ...windows11];
const windows10Home: readonly OperatingSystem[] = [
  { family: "Windows", version: "10 Home", bits: 64 },
];
const windows7Or8Or10: readonly OperatingSystem[] = ["7", "8", "10"].map((version) => ({
  family: "Windows",
  version,
}));

type Cohort4Profile = PublisherProfile<keyof typeof winterSaleCohort4Sources>;

export const winterSaleCohort4Profiles: Readonly<Record<string, readonly Cohort4Profile[]>> = {
  "381210": [
    {
      source: "deadByDaylight",
      tier: "minimum",
      edition: "Base game",
      os: windows10,
      cpu: [{ model: "Intel Core i3-4170" }, { model: "AMD FX-8120" }],
      gpu: [
        { model: "NVIDIA GeForce GTX 460", vram: { amount: 1, unit: "GB" } },
        { model: "AMD Radeon HD 6850", vram: { amount: 1, unit: "GB" } },
      ],
      ram: { amount: 8, unit: "GB" },
      storage: { amount: 50, unit: "GB" },
    },
  ],
  "39210": [
    {
      source: "finalFantasy14",
      tier: "minimum",
      os: windows11,
      cpu: [{ model: "Intel Core i5-8400" }],
      gpu: [
        { model: "NVIDIA GeForce GTX 970", vram: { amount: 4, unit: "GB" } },
        { model: "AMD Radeon RX 480", vram: { amount: 4, unit: "GB" } },
      ],
      ram: { amount: 8, unit: "GB" },
      storage: { amount: 145, unit: "GB", medium: "HDD" },
    },
    {
      source: "finalFantasy14",
      tier: "recommended",
      os: windows11,
      cpu: [{ model: "Intel Core i7-9700" }],
      gpu: [
        { model: "NVIDIA GeForce RTX 2060", vram: { amount: 6, unit: "GB" } },
        { model: "AMD Radeon RX 5600 XT", vram: { amount: 6, unit: "GB" } },
      ],
      ram: { amount: 16, unit: "GB" },
      storage: { amount: 145, unit: "GB", medium: "SSD" },
    },
  ],
  "397540": [
    {
      source: "borderlands3",
      tier: "minimum",
      edition: "Base game",
      os: windows7Or8Or10,
      cpu: [{ model: "AMD FX-8350" }, { model: "Intel Core i5-3570" }],
      gpu: [
        { model: "AMD Radeon HD 7970" },
        { model: "NVIDIA GeForce GTX 680", vram: { amount: 2, unit: "GB" } },
      ],
      ram: { amount: 6, unit: "GB" },
      storage: { amount: 75, unit: "GB", medium: "HDD" },
    },
    {
      source: "borderlands3",
      tier: "recommended",
      edition: "Base game",
      os: windows7Or8Or10,
      cpu: [{ model: "AMD Ryzen 5 2600" }, { model: "Intel Core i7-4770" }],
      gpu: [
        { model: "AMD Radeon RX 590" },
        { model: "NVIDIA GeForce GTX 1060", vram: { amount: 6, unit: "GB" } },
      ],
      ram: { amount: 16, unit: "GB" },
      storage: { amount: 75, unit: "GB", medium: "HDD" },
    },
  ],
  "1285190": [
    {
      source: "borderlands4",
      tier: "minimum",
      edition: "Base game",
      os: windows10Or11,
      cpu: [{ model: "Intel Core i7-9700" }, { model: "AMD Ryzen 7 2700X" }],
      gpu: [
        { model: "NVIDIA GeForce RTX 2070" },
        { model: "AMD Radeon RX 5700 XT" },
        { model: "Intel Arc A580" },
      ],
      gpu_vram: { amount: 8, unit: "GB" },
      ram: { amount: 16, unit: "GB" },
      storage: { amount: 100, unit: "GB", medium: "SSD" },
    },
    {
      source: "borderlands4",
      tier: "recommended",
      edition: "Base game",
      os: windows10Or11,
      cpu: [{ model: "Intel Core i7-12700" }, { model: "AMD Ryzen 7 5800X" }],
      gpu: [
        { model: "NVIDIA GeForce RTX 3080" },
        { model: "AMD Radeon RX 6800 XT" },
        { model: "Intel Arc B580" },
      ],
      gpu_vram: { amount: 12, unit: "GB" },
      ram: { amount: 32, unit: "GB" },
      storage: { amount: 100, unit: "GB", medium: "SSD" },
    },
  ],
  "949230": [
    {
      source: "citiesSkylines2",
      tier: "minimum",
      edition: "Base game",
      os: windows10Home,
      cpu: [{ model: "Intel Core i7-6700K" }, { model: "AMD Ryzen 5 2600X" }],
      gpu: [
        { model: "NVIDIA GeForce GTX 970", vram: { amount: 4, unit: "GB" } },
        { model: "AMD Radeon RX 480", vram: { amount: 8, unit: "GB" } },
      ],
      ram: { amount: 8, unit: "GB" },
      storage: { amount: 60, unit: "GB" },
    },
    {
      source: "citiesSkylines2",
      tier: "recommended",
      edition: "Base game",
      os: windows10Home,
      cpu: [{ model: "Intel Core i5-12600K" }, { model: "AMD Ryzen 7 5800X" }],
      gpu: [
        { model: "NVIDIA GeForce RTX 3080", vram: { amount: 10, unit: "GB" } },
        { model: "AMD Radeon RX 6800 XT", vram: { amount: 16, unit: "GB" } },
      ],
      ram: { amount: 16, unit: "GB" },
      storage: { amount: 60, unit: "GB" },
    },
  ],
  "1158310": [
    {
      source: "crusaderKings3",
      tier: "minimum",
      edition: "Base game",
      os: windows10Home,
      cpu: [{ model: "Intel Core i5-750" }, { model: "AMD FX-4300" }],
      gpu: [
        { model: "NVIDIA GeForce GTX 660" },
        { model: "AMD Radeon HD 7870" },
        { model: "Intel Arc A310" },
        { model: "Intel Iris Plus G7" },
        { model: "AMD Radeon Vega 11" },
      ],
      ram: { amount: 8, unit: "GB" },
      storage: { amount: 20, unit: "GB" },
    },
    {
      source: "crusaderKings3",
      tier: "recommended",
      edition: "Base game",
      os: windows10Or11,
      cpu: [{ model: "Intel Core i5-8400" }, { model: "AMD Ryzen 5 1600X" }],
      gpu: [
        { model: "NVIDIA GeForce GTX 970" },
        { model: "AMD Radeon RX 480" },
        { model: "Intel Arc A580" },
      ],
      ram: { amount: 16, unit: "GB" },
      storage: { amount: 20, unit: "GB" },
    },
  ],
  "529340": [
    {
      source: "victoria3",
      tier: "minimum",
      edition: "Base game",
      os: windows10Home,
      cpu: [{ model: "Intel Core i5-3470" }, { model: "AMD FX-9370" }],
      gpu: [
        { model: "NVIDIA GeForce GTX 660", vram: { amount: 2, unit: "GB" } },
        { model: "AMD Radeon R7 370", vram: { amount: 2, unit: "GB" } },
        { model: "Intel Iris Xe Graphics" },
        { model: "AMD Radeon Vega 8" },
      ],
      ram: { amount: 8, unit: "GB" },
      storage: { amount: 10, unit: "GB" },
    },
    {
      source: "victoria3",
      tier: "recommended",
      edition: "Base game",
      os: [windows10[0], { family: "Windows", version: "11" }],
      cpu: [{ model: "Intel Core i5-6600K" }, { model: "AMD Ryzen 5 2600X" }],
      gpu: [
        { model: "NVIDIA GeForce GTX 1660", vram: { amount: 6, unit: "GB" } },
        { model: "AMD Radeon RX 5600 XT", vram: { amount: 6, unit: "GB" } },
        { model: "Intel Arc A580", vram: { amount: 8, unit: "GB" } },
      ],
      ram: { amount: 16, unit: "GB" },
      storage: { amount: 10, unit: "GB" },
    },
  ],
  "1295660": [
    {
      source: "civilization7",
      tier: "minimum",
      edition: "Base game",
      os: windows10Or11,
      cpu: [
        { model: "Intel Core i5-4690" },
        { model: "Intel Core i3-10100" },
        { model: "AMD Ryzen 3 1200" },
      ],
      gpu: [{ model: "NVIDIA GTX 1050" }, { model: "AMD RX 460" }, { model: "Intel Arc A380" }],
      ram: { amount: 8, unit: "GB" },
      storage: { amount: 20, unit: "GB" },
    },
    {
      source: "civilization7",
      tier: "recommended",
      edition: "Base game",
      os: windows10Or11,
      cpu: [{ model: "Intel Core i5-10400" }, { model: "AMD Ryzen 5 3600X" }],
      gpu: [{ model: "NVIDIA RTX 2060" }, { model: "AMD RX 6600" }, { model: "Intel Arc A750" }],
      ram: { amount: 16, unit: "GB" },
      storage: { amount: 20, unit: "GB" },
    },
  ],
  "1941540": [
    {
      source: "mafiaTheOldCountry",
      tier: "minimum",
      edition: "Base game",
      os: windows10Or11,
      cpu: [{ model: "AMD Ryzen 7 2700X" }, { model: "Intel Core i7-9700K" }],
      gpu: [{ model: "AMD Radeon RX 5700 XT" }, { model: "NVIDIA RTX 2070" }],
      ram: { amount: 16, unit: "GB" },
      storage: { amount: 55, unit: "GB", medium: "SSD" },
    },
    {
      source: "mafiaTheOldCountry",
      tier: "recommended",
      edition: "Base game",
      os: windows10Or11,
      cpu: [{ model: "AMD Ryzen 7 5800X" }, { model: "Intel Core i7-12700K" }],
      gpu: [{ model: "AMD Radeon RX 6950 XT" }, { model: "NVIDIA RTX 3080 Ti" }],
      ram: { amount: 32, unit: "GB" },
      storage: { amount: 55, unit: "GB", medium: "SSD" },
    },
  ],
  "268500": [
    {
      source: "xcom2",
      tier: "minimum",
      edition: "Base game",
      os: windows7,
      cpu: [
        { model: "Intel Core 2 Duo E4700", clock_ghz: 2.6 },
        { model: "AMD Phenom 9950", clock_ghz: 2.6, cores: 4 },
      ],
      gpu: [
        { model: "ATI Radeon HD 5770", vram: { amount: 1, unit: "GB" } },
        { model: "NVIDIA GeForce GTX 460", vram: { amount: 1, unit: "GB" } },
      ],
      ram: { amount: 4, unit: "GB" },
      storage: { amount: 45, unit: "GB" },
    },
    {
      source: "xcom2",
      tier: "recommended",
      edition: "Base game",
      os: windows7,
      cpu: [{ clock_ghz: 3, cores: 4 }],
      gpu: [
        { model: "ATI Radeon HD 7970", vram: { amount: 2, unit: "GB" } },
        { model: "NVIDIA GeForce GTX 770", vram: { amount: 2, unit: "GB" } },
      ],
      ram: { amount: 8, unit: "GB" },
      storage: { amount: 45, unit: "GB" },
    },
  ],
};
