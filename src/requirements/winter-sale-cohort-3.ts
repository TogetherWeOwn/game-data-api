import type { OperatingSystem, PublisherProfile, PublisherSource } from "./model";

export const winterSaleCohort3Sources = {
  hogwartsLegacy: {
    publisher: "Warner Bros. Games",
    url: "https://portkeygamessupport.wbgames.com/hc/en-us/articles/8978925088403-Hogwarts-Legacy-PC-System-Requirements",
    checked_at: "2026-12-05T12:26:10Z",
    enabled: true,
  },
  eaSportsFc27: {
    publisher: "Electronic Arts",
    url: "https://help.ea.com/en/articles/ea-sports-fc/system-requirements/",
    checked_at: "2026-12-05T12:33:02Z",
    enabled: true,
  },
  diablo4: {
    publisher: "Blizzard Entertainment",
    url: "https://us.support.blizzard.com/en/help/article/251518",
    checked_at: "2026-12-05T12:26:24Z",
    enabled: true,
  },
  fallout4: {
    publisher: "Bethesda Softworks",
    url: "https://help.bethesda.net/#en/answer/31148",
    checked_at: "2026-12-05T12:26:29Z",
    enabled: true,
  },
  civilization6: {
    publisher: "2K",
    url: "https://support.civilization.com/hc/en-us/articles/37686936195987-Civilization-VI-System-Requirements",
    checked_at: "2026-12-05T12:31:24Z",
    enabled: true,
  },
  detroitBecomeHuman: {
    publisher: "Quantic Dream",
    url: "https://www.quanticdream.com/en/detroit-become-human",
    checked_at: "2026-12-05T12:31:33Z",
    enabled: true,
  },
  skyrimSpecialEdition: {
    publisher: "Bethesda Softworks",
    url: "https://help.bethesda.net/#en/answer/36331",
    checked_at: "2026-12-05T12:28:38Z",
    enabled: true,
  },
  heartsOfIron4: {
    publisher: "Paradox Interactive",
    url: "https://www.paradoxinteractive.com/games/hearts-of-iron-iv/buy",
    checked_at: "2026-12-05T12:28:19Z",
    enabled: true,
  },
  starfield: {
    publisher: "Bethesda Softworks",
    url: "https://help.bethesda.net/#en/answer/60442",
    checked_at: "2026-12-05T12:27:18Z",
    enabled: true,
  },
  fallout76: {
    publisher: "Bethesda Softworks",
    url: "https://help.bethesda.net/#en/answer/43433",
    checked_at: "2026-12-05T12:43:53Z",
    enabled: true,
  },
} satisfies Record<string, PublisherSource>;

const windows10: readonly OperatingSystem[] = [{ family: "Windows", version: "10", bits: 64 }];
const windows10Or11: readonly OperatingSystem[] = [
  ...windows10,
  { family: "Windows", version: "11", bits: 64 },
];
const windows1909: readonly OperatingSystem[] = [{ ...windows10[0], minimum_release: "1909" }];
const windowsHome: readonly OperatingSystem[] = [
  { family: "Windows", version: "10 Home", bits: 64 },
];
const windows7Or8Or10: readonly OperatingSystem[] = ["7", "8", "10"].map((version) => ({
  family: "Windows",
  version,
  bits: 64,
}));
const windows7Or81Or10: readonly OperatingSystem[] = [
  windows7Or8Or10[0],
  { family: "Windows", version: "8.1", bits: 64 },
  windows10[0],
];

type Cohort3Profile = PublisherProfile<keyof typeof winterSaleCohort3Sources>;

export const winterSaleCohort3Profiles: Readonly<Record<string, readonly Cohort3Profile[]>> = {
  "990080": [
    {
      source: "hogwartsLegacy",
      tier: "minimum",
      edition: "Base game",
      os: windows10,
      cpu: [
        { model: "Intel Core i5-6600", clock_ghz: 3.3 },
        { model: "AMD Ryzen 5 1400", clock_ghz: 3.2 },
      ],
      gpu: [
        { model: "NVIDIA GeForce GTX 960", vram: { amount: 4, unit: "GB" } },
        { model: "AMD Radeon RX 470", vram: { amount: 4, unit: "GB" } },
      ],
      ram: { amount: 16, unit: "GB" },
      storage: { amount: 85, unit: "GB", medium: "HDD" },
    },
    {
      source: "hogwartsLegacy",
      tier: "recommended",
      edition: "Base game",
      os: windows10,
      cpu: [
        { model: "Intel Core i7-8700", clock_ghz: 3.2 },
        { model: "AMD Ryzen 5 3600", clock_ghz: 3.6 },
      ],
      gpu: [
        { model: "NVIDIA GeForce GTX 1080 Ti" },
        { model: "AMD Radeon RX 5700 XT" },
        { model: "Intel Arc A770" },
      ],
      ram: { amount: 16, unit: "GB" },
      storage: { amount: 85, unit: "GB", medium: "SSD" },
    },
  ],
  "4080220": [
    {
      source: "eaSportsFc27",
      tier: "minimum",
      edition: "Base game",
      os: windows10Or11,
      cpu: [
        { model: "Intel Core i5-6600K", cores: 4 },
        { model: "AMD Ryzen 5 1600", cores: 6 },
      ],
      gpu: [{ model: "NVIDIA GeForce GTX 1050 Ti" }, { model: "AMD Radeon RX 570" }],
      gpu_vram: { amount: 4, unit: "GB" },
      ram: { amount: 8, unit: "GB", channels: 2, technology: "DDR4" },
      storage: { amount: 100, unit: "GB", medium: "HDD" },
    },
    {
      source: "eaSportsFc27",
      tier: "recommended",
      edition: "Base game",
      os: windows10Or11,
      cpu: [
        { model: "Intel Core i7-6700", cores: 4 },
        { model: "AMD Ryzen 7 2700X", cores: 8 },
      ],
      gpu: [{ model: "NVIDIA GeForce GTX 1660" }, { model: "AMD Radeon RX 5600 XT" }],
      gpu_vram: { amount: 6, unit: "GB" },
      ram: { amount: 12, unit: "GB", channels: 2 },
      storage: { amount: 100, unit: "GB", medium: "SSD" },
    },
  ],
  "2344520": [
    {
      source: "diablo4",
      tier: "minimum",
      edition: "Base game",
      os: windows1909,
      cpu: [{ model: "Intel Core i5-2500K" }, { model: "AMD FX-8350" }],
      gpu: [
        { model: "NVIDIA GeForce GTX 660" },
        { model: "AMD Radeon R9 280" },
        { model: "Intel Arc A380" },
      ],
      ram: { amount: 8, unit: "GB" },
      storage: { amount: 90, unit: "GB", medium: "SSD" },
    },
    {
      source: "diablo4",
      tier: "recommended",
      edition: "Base game",
      os: windows1909,
      cpu: [{ model: "Intel Core i5-4670K" }, { model: "AMD Ryzen 3 1300X" }],
      gpu: [
        { model: "NVIDIA GeForce GTX 970" },
        { model: "AMD Radeon RX 470" },
        { model: "Intel Arc A380" },
      ],
      ram: { amount: 16, unit: "GB" },
      storage: { amount: 90, unit: "GB", medium: "SSD" },
    },
  ],
  "377160": [
    {
      source: "fallout4",
      tier: "minimum",
      edition: "Base game",
      os: windows7Or8Or10,
      cpu: [
        { model: "Intel Core i5-2300", clock_ghz: 2.8 },
        { model: "AMD Phenom II X4 945", clock_ghz: 3 },
      ],
      gpu: [
        { model: "NVIDIA GeForce GTX 550 Ti", vram: { amount: 2, unit: "GB" } },
        { model: "AMD Radeon HD 7870", vram: { amount: 2, unit: "GB" } },
      ],
      ram: { amount: 8, unit: "GB" },
      storage: { amount: 30, unit: "GB", medium: "HDD" },
    },
    {
      source: "fallout4",
      tier: "recommended",
      edition: "Base game",
      os: windows7Or8Or10,
      cpu: [
        { model: "Intel Core i7-4790", clock_ghz: 3.6 },
        { model: "AMD FX-9590", clock_ghz: 4.7 },
      ],
      gpu: [
        { model: "NVIDIA GeForce GTX 780", vram: { amount: 3, unit: "GB" } },
        { model: "AMD Radeon R9 290X", vram: { amount: 4, unit: "GB" } },
      ],
      ram: { amount: 8, unit: "GB" },
      storage: { amount: 30, unit: "GB", medium: "HDD" },
    },
  ],
  "289070": [
    {
      source: "civilization6",
      tier: "minimum",
      edition: "Base game",
      game_version: "Gathering Storm update",
      os: windows10Or11,
      cpu: [
        { model: "Intel Core i3", clock_ghz: 2.5 },
        { model: "AMD Phenom II", clock_ghz: 2.6 },
      ],
      gpu: [{ model: "AMD 5570" }, { model: "NVIDIA 450" }],
      gpu_vram: { amount: 1, unit: "GB" },
      ram: { amount: 4, unit: "GB" },
      storage: { amount: 12, unit: "GB" },
    },
    {
      source: "civilization6",
      tier: "recommended",
      edition: "Base game",
      game_version: "Gathering Storm update",
      os: windows10Or11,
      cpu: [
        { model: "Intel Core i5 (4th generation)", clock_ghz: 2.5 },
        { model: "AMD FX-8350", clock_ghz: 4 },
      ],
      gpu: [{ model: "AMD 7970" }, { model: "NVIDIA 770" }],
      gpu_vram: { amount: 2, unit: "GB" },
      ram: { amount: 8, unit: "GB" },
      storage: { amount: 16, unit: "GB" },
    },
  ],
  "1222140": [
    {
      source: "detroitBecomeHuman",
      tier: "minimum",
      edition: "Base game",
      os: windows10,
      cpu: [
        { model: "Intel Core i5-2300", clock_ghz: 2.8 },
        { model: "AMD Ryzen 3 1200", clock_ghz: 3.1 },
        { model: "AMD FX-8350", clock_ghz: 4.2 },
      ],
      gpu: [{ model: "NVIDIA GeForce GTX 780" }, { model: "AMD Radeon HD 7950" }],
      gpu_vram: { amount: 3, unit: "GB" },
      ram: { amount: 8, unit: "GB" },
      storage: { amount: 55, unit: "GB" },
    },
    {
      source: "detroitBecomeHuman",
      tier: "recommended",
      edition: "Base game",
      os: windows10,
      cpu: [
        { model: "Intel Core i5-6600", clock_ghz: 3.3 },
        { model: "AMD Ryzen 3 1300X", clock_ghz: 3.4 },
      ],
      gpu: [{ model: "NVIDIA GeForce GTX 1060" }, { model: "AMD Radeon RX 580" }],
      gpu_vram: { amount: 4, unit: "GB" },
      ram: { amount: 12, unit: "GB" },
      storage: { amount: 55, unit: "GB" },
    },
  ],
  "489830": [
    {
      source: "skyrimSpecialEdition",
      tier: "minimum",
      os: windows7Or81Or10,
      cpu: [{ model: "Intel Core i5-750" }, { model: "AMD Phenom II X4 945" }],
      gpu: [
        { model: "NVIDIA GeForce GTX 470", vram: { amount: 1, unit: "GB" } },
        { model: "AMD Radeon HD 7870", vram: { amount: 2, unit: "GB" } },
      ],
      ram: { amount: 8, unit: "GB" },
      storage: { amount: 12, unit: "GB", medium: "HDD" },
    },
    {
      source: "skyrimSpecialEdition",
      tier: "recommended",
      os: windows7Or81Or10,
      cpu: [{ model: "Intel Core i5-2400" }, { model: "AMD FX-8320" }],
      gpu: [
        { model: "NVIDIA GeForce GTX 780", vram: { amount: 3, unit: "GB" } },
        { model: "AMD Radeon R9 290", vram: { amount: 4, unit: "GB" } },
      ],
      ram: { amount: 8, unit: "GB" },
      storage: { amount: 12, unit: "GB", medium: "HDD" },
    },
  ],
  "394360": [
    {
      source: "heartsOfIron4",
      tier: "minimum",
      edition: "Base game",
      os: windowsHome,
      cpu: [
        { model: "Intel Core 2 Quad Q9400", clock_ghz: 2.66 },
        { model: "AMD Athlon II X4 650", clock_ghz: 3.2 },
      ],
      gpu: [
        { model: "ATI Radeon HD 5850" },
        { model: "NVIDIA GeForce GTX 470", vram: { amount: 1, unit: "GB" } },
      ],
      ram: { amount: 4, unit: "GB" },
      storage: { amount: 2, unit: "GB" },
    },
    {
      source: "heartsOfIron4",
      tier: "recommended",
      edition: "Base game",
      os: windowsHome,
      cpu: [
        { model: "Intel Core i5-750", clock_ghz: 2.66 },
        { model: "AMD Phenom II X4 955", clock_ghz: 3.2 },
      ],
      gpu: [
        { model: "ATI Radeon HD 6950" },
        { model: "NVIDIA GeForce GTX 570", vram: { amount: 2, unit: "GB" } },
      ],
      ram: { amount: 4, unit: "GB" },
      storage: { amount: 2, unit: "GB" },
    },
  ],
  "1716740": [
    {
      source: "starfield",
      tier: "minimum",
      edition: "Base game",
      os: [{ family: "Windows", version: "10", minimum_release: "21H1" }],
      cpu: [{ model: "AMD Ryzen 5 2600X" }, { model: "Intel Core i7-6800K" }],
      gpu: [{ model: "AMD Radeon RX 5700" }, { model: "NVIDIA GeForce GTX 1070 Ti" }],
      ram: { amount: 16, unit: "GB" },
      storage: { amount: 125, unit: "GB", medium: "SSD" },
    },
    {
      source: "starfield",
      tier: "recommended",
      edition: "Base game",
      os: [
        { family: "Windows", version: "10" },
        { family: "Windows", version: "11" },
      ],
      cpu: [{ model: "AMD Ryzen 5 3600X" }, { model: "Intel Core i5-10600K" }],
      gpu: [{ model: "AMD Radeon RX 6800 XT" }, { model: "NVIDIA GeForce RTX 2080" }],
      ram: { amount: 16, unit: "GB" },
      storage: { amount: 125, unit: "GB", medium: "SSD" },
    },
  ],
  "1151340": [
    {
      source: "fallout76",
      tier: "minimum",
      edition: "Base game",
      os: windows7Or8Or10,
      cpu: [
        { model: "Intel Core i5-6600K", clock_ghz: 3.5 },
        { model: "AMD Ryzen 3 1300X", clock_ghz: 3.5 },
      ],
      gpu: [
        { model: "NVIDIA GeForce GTX 780", vram: { amount: 3, unit: "GB" } },
        { model: "AMD Radeon R9 285", vram: { amount: 2, unit: "GB" } },
      ],
      ram: { amount: 8, unit: "GB" },
      storage: { amount: 96, unit: "GB" },
    },
    {
      source: "fallout76",
      tier: "recommended",
      edition: "Base game",
      os: windows7Or81Or10,
      cpu: [
        { model: "Intel Core i7-4790", clock_ghz: 3.6 },
        { model: "AMD Ryzen 5 1500X", clock_ghz: 3.5 },
      ],
      gpu: [
        { model: "NVIDIA GeForce GTX 970", vram: { amount: 4, unit: "GB" } },
        { model: "AMD Radeon R9 290X", vram: { amount: 4, unit: "GB" } },
      ],
      ram: { amount: 8, unit: "GB" },
      storage: { amount: 96, unit: "GB" },
    },
  ],
};
