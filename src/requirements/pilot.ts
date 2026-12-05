import type { PublisherProfile, PublisherSource } from "./model";

// Each document can be withdrawn independently by setting enabled to false.
export const publisherSources = {
  apexLegends: {
    publisher: "Electronic Arts",
    url: "https://www.ea.com/games/apex-legends/about/pc-system-requirements",
    checked_at: "2026-12-05T01:16:21Z",
    enabled: true,
  },
  baldursGate: {
    publisher: "Larian Studios",
    url: "https://baldursgate3.game/",
    checked_at: "2026-12-05T01:09:02Z",
    enabled: true,
  },
  cyberpunk: {
    publisher: "CD Projekt Red",
    url: "https://support.cdprojektred.com/en/cyberpunk/pc/sp-technical/issue/1556/cyberpunk-2077-system-requirements",
    checked_at: "2026-12-05T01:08:18Z",
    enabled: true,
  },
  civilizationLinux: {
    publisher: "Aspyr",
    url: "https://support.aspyr.com/hc/en-us/articles/360020549611-Civilization-V-Linux-FAQ",
    checked_at: "2026-12-05T01:10:26Z",
    enabled: true,
  },
  civilizationMac: {
    publisher: "Aspyr",
    url: "https://support.aspyr.com/hc/en-us/articles/360020548611-Civilization-V-Mac-FAQ",
    checked_at: "2026-12-05T01:10:24Z",
    enabled: true,
  },
  helldivers: {
    publisher: "Sony Interactive Entertainment",
    url: "https://blog.playstation.com/2024/01/09/helldivers-2-pc-specifications-and-crossplay-support-details-revealed/",
    checked_at: "2026-12-05T01:17:46Z",
    enabled: true,
  },
  pubg: {
    publisher: "Krafton",
    url: "https://support.pubg.com/hc/en-us/articles/115002108373-What-are-the-minimum-and-recommended-requirements-to-play-PUBG",
    checked_at: "2026-12-05T01:08:41Z",
    enabled: true,
  },
  redDead: {
    publisher: "Rockstar Games",
    url: "https://store.rockstargames.com/game/buy-red-dead-redemption-2#system-requirements",
    checked_at: "2026-12-05T01:17:59Z",
    enabled: true,
  },
  terraria: {
    publisher: "Re-Logic",
    url: "https://www.gog.com/en/game/terraria",
    checked_at: "2026-12-05T05:43:44Z",
    enabled: true,
  },
  hollowKnight: {
    publisher: "Team Cherry",
    url: "https://www.gog.com/en/game/hollow_knight",
    checked_at: "2026-12-05T05:43:44Z",
    enabled: true,
  },
  stardewValley: {
    publisher: "ConcernedApe",
    url: "https://www.gog.com/en/game/stardew_valley",
    checked_at: "2026-12-05T05:43:44Z",
    enabled: true,
  },
  deadCells: {
    publisher: "Motion Twin",
    url: "https://www.gog.com/en/game/dead_cells",
    checked_at: "2026-12-05T05:43:56Z",
    enabled: true,
  },
  valheim: {
    publisher: "Coffee Stain Publishing",
    url: "https://www.xbox.com/en-US/games/store/valheim/9NCBL78CG9N7",
    checked_at: "2026-12-05T05:45:39Z",
    enabled: true,
  },
  hades: {
    publisher: "Supergiant Games",
    url: "https://www.supergiantgames.com/faqs/hades/",
    checked_at: "2026-12-05T05:13:44Z",
    enabled: true,
  },
  eldenRing: {
    publisher: "Bandai Namco Entertainment Europe",
    url: "https://store.bandainamcoent.eu/elden-ring-digital-full-game-pc-standard-edition/",
    checked_at: "2026-12-05T05:15:19Z",
    enabled: true,
  },
} satisfies Record<string, PublisherSource>;

type PilotProfile = PublisherProfile<keyof typeof publisherSources>;

// Steam app IDs select the tracked base games. The values come from the publishers above.
export const pilot: Readonly<Record<string, readonly PilotProfile[]>> = {
  "400": [], // Portal
  "440": [], // Team Fortress 2
  "570": [], // Dota 2
  "620": [], // Portal 2
  "730": [], // Counter-Strike 2
  "8930": [ // Sid Meier's Civilization V
    {
      source: "civilizationLinux", tier: "minimum",
      os: [{ family: "Linux", distribution: "SteamOS" }, { family: "Linux", distribution: "Ubuntu", version: "18.04", or_later: true }],
      cpu: [{ model: "AMD A10", clock_ghz: 2.4 }, { model: "Intel Core i3", clock_ghz: 2.4 }],
      gpu: [{ model: "NVIDIA GeForce 640M" }],
      gpu_vram: { amount: 1, unit: "GB" },
      ram: { amount: 4, unit: "GB" },
      storage: { amount: 10, unit: "GB" },
    },
    {
      source: "civilizationMac", tier: "minimum",
      os: [{ family: "macOS", version: "10.11", or_later: true }],
      cpu: [{ model: "Intel Core 2 Duo", cores: 2, clock_ghz: 2.2 }],
      gpu: [{ model: "NVIDIA GeForce 8800" }],
      gpu_vram: { amount: 256, unit: "MB" },
      ram: { amount: 2, unit: "GB" },
      storage: { amount: 10, unit: "GB" },
    },
  ],
  "105600": [ // Terraria, GOG base game
    {
      source: "terraria", tier: "minimum",
      os: [
        { family: "Windows", version: "7" },
        { family: "Windows", version: "8" },
        { family: "Windows", version: "10" },
      ],
      cpu: [{ clock_ghz: 1.6 }],
      gpu: [{ vram: { amount: 128, unit: "MB" }, shader_model: "1.1" }],
      ram: { amount: 2, unit: "GB" },
      storage: { amount: 1, unit: "GB" },
    },
    {
      source: "terraria", tier: "recommended",
      os: [
        { family: "Windows", version: "7" },
        { family: "Windows", version: "8" },
        { family: "Windows", version: "10" },
      ],
      cpu: [{ clock_ghz: 3, cores: 2 }],
      gpu: [{ vram: { amount: 256, unit: "MB" }, shader_model: "2.0+" }],
      ram: { amount: 4, unit: "GB" },
      storage: { amount: 1, unit: "GB" },
    },
    {
      source: "terraria", tier: "minimum",
      os: [
        { family: "Linux", version: "16.04", distribution: "Ubuntu" },
        { family: "Linux", version: "18.04", distribution: "Ubuntu", or_later: true },
      ],
      cpu: [{ clock_ghz: 2 }],
      gpu_vram: { amount: 128, unit: "MB" },
      ram: { amount: 2.5, unit: "GB" },
      storage: { amount: 200, unit: "MB" },
    },
    {
      source: "terraria", tier: "recommended",
      os: [
        { family: "Linux", version: "16.04", distribution: "Ubuntu" },
        { family: "Linux", version: "18.04", distribution: "Ubuntu", or_later: true },
      ],
      cpu: [{ clock_ghz: 3, cores: 2 }],
      gpu_vram: { amount: 256, unit: "MB" },
      ram: { amount: 4, unit: "GB" },
      storage: { amount: 200, unit: "MB" },
    },
    {
      source: "terraria", tier: "minimum",
      os: [{ family: "macOS", version: "10.11", or_later: true }],
      cpu: [{ clock_ghz: 2 }],
      gpu_vram: { amount: 128, unit: "MB" },
      ram: { amount: 2.5, unit: "GB" },
      storage: { amount: 200, unit: "MB" },
    },
    {
      source: "terraria", tier: "recommended",
      os: [{ family: "macOS", version: "10.11", or_later: true }],
      cpu: [{ clock_ghz: 3, cores: 2 }],
      gpu_vram: { amount: 256, unit: "MB" },
      ram: { amount: 4, unit: "GB" },
      storage: { amount: 200, unit: "MB" },
    },
  ],
  "252490": [], // Rust
  "367520": [ // Hollow Knight, GOG base game
    {
      source: "hollowKnight", tier: "minimum",
      os: [
        { family: "Windows", version: "7" },
        { family: "Windows", version: "8" },
        { family: "Windows", version: "10" },
      ],
      cpu: [{ model: "Intel Core 2 Duo E5200" }],
      gpu: [{ model: "NVIDIA GeForce 9800 GTX", vram: { amount: 1, unit: "GB" } }],
      ram: { amount: 4, unit: "GB" },
      storage: { amount: 9, unit: "GB" },
    },
    {
      source: "hollowKnight", tier: "recommended",
      os: [{ family: "Windows", version: "10" }],
      cpu: [{ model: "Intel Core i5" }],
      gpu: [{ model: "NVIDIA GeForce GTX 560" }],
      ram: { amount: 8, unit: "GB" },
      storage: { amount: 9, unit: "GB" },
    },
    {
      source: "hollowKnight", tier: "minimum",
      os: [
        { family: "Linux", version: "14.04", distribution: "Ubuntu" },
        { family: "Linux", version: "16.04", distribution: "Ubuntu", or_later: true },
      ],
      cpu: [{ model: "Intel Core i3" }],
      gpu: [{ model: "NVIDIA GeForce GTX 470" }],
      ram: { amount: 4, unit: "GB" },
      storage: { amount: 9, unit: "GB" },
    },
    {
      source: "hollowKnight", tier: "recommended",
      os: [
        { family: "Linux", version: "14.04", distribution: "Ubuntu" },
        { family: "Linux", version: "16.04", distribution: "Ubuntu", or_later: true },
      ],
      cpu: [{ model: "Intel Core i5" }],
      gpu: [{ model: "NVIDIA GeForce GTX 570" }],
      ram: { amount: 8, unit: "GB" },
      storage: { amount: 9, unit: "GB" },
    },
    {
      source: "hollowKnight", tier: "minimum",
      os: [{ family: "macOS", version: "10.13", or_later: true }],
      cpu: [{ model: "Intel Core i3" }],
      gpu: [{ model: "NVIDIA GeForce GTX 470" }],
      ram: { amount: 4, unit: "GB" },
      storage: { amount: 9, unit: "GB" },
    },
    {
      source: "hollowKnight", tier: "recommended",
      os: [{ family: "macOS", version: "10.13", or_later: true }],
      cpu: [{ model: "Intel Core i5" }],
      gpu: [{ model: "NVIDIA GeForce GTX 570" }],
      ram: { amount: 8, unit: "GB" },
      storage: { amount: 9, unit: "GB" },
    },
  ],
  "413150": [ // Stardew Valley, GOG base game
    {
      source: "stardewValley", tier: "minimum",
      os: [
        { family: "Windows", version: "7" },
        { family: "Windows", version: "8" },
        { family: "Windows", version: "10" },
      ],
      cpu: [{ clock_ghz: 2 }],
      gpu: [{ vram: { amount: 256, unit: "MB" }, shader_model: "3.0+" }],
      ram: { amount: 2, unit: "GB" },
      storage: { amount: 500, unit: "MB" },
    },
    {
      source: "stardewValley", tier: "minimum",
      os: [
        { family: "Linux", version: "14.04", distribution: "Ubuntu" },
        { family: "Linux", version: "16.04", distribution: "Ubuntu", or_later: true },
      ],
      cpu: [{ clock_ghz: 2 }],
      gpu_vram: { amount: 256, unit: "MB" },
      ram: { amount: 2, unit: "GB" },
      storage: { amount: 500, unit: "MB" },
    },
    {
      source: "stardewValley", tier: "minimum",
      os: [{ family: "macOS", version: "10.10", or_later: true }],
      cpu: [{ clock_ghz: 2 }],
      gpu_vram: { amount: 256, unit: "MB" },
      ram: { amount: 2, unit: "GB" },
      storage: { amount: 500, unit: "MB" },
    },
  ],
  "553850": [ // Helldivers 2, base Windows profiles
    {
      source: "helldivers", tier: "minimum",
      os: [{ family: "Windows", version: "10", bits: 64 }],
      cpu: [{ model: "AMD Ryzen 5 1500X" }, { model: "Intel Core i7-4790K" }],
      gpu: [{ model: "AMD Radeon RX 470" }, { model: "NVIDIA GeForce GTX 1050 Ti" }],
      ram: { amount: 8, unit: "GB" },
      storage: { amount: 100, unit: "GB", medium: "HDD" },
    },
    {
      source: "helldivers", tier: "recommended",
      os: [{ family: "Windows", version: "10", bits: 64 }],
      cpu: [{ model: "AMD Ryzen 7 3700X" }, { model: "Intel Core i7-9700K" }],
      gpu: [{ model: "AMD Radeon RX 6600 XT" }],
      ram: { amount: 16, unit: "GB" },
      storage: { amount: 100, unit: "GB", medium: "SSD" },
    },
  ],
  "578080": [ // PUBG: Battlegrounds
    {
      source: "pubg", tier: "minimum",
      os: [{ family: "Windows", version: "10" }],
      cpu: [{ model: "AMD FX-6300" }, { model: "Intel Core i5-4430" }],
      gpu: [
        { model: "AMD Radeon R7 370", vram: { amount: 2, unit: "GB" } },
        { model: "NVIDIA GeForce GTX 960", vram: { amount: 2, unit: "GB" } },
      ],
      ram: { amount: 8, unit: "GB" },
      storage: { amount: 40, unit: "GB" },
    },
    {
      source: "pubg", tier: "recommended",
      os: [{ family: "Windows", version: "10" }],
      cpu: [{ model: "AMD Ryzen 5 1600" }, { model: "Intel Core i5-6600K" }],
      gpu: [
        { model: "AMD Radeon RX 580", vram: { amount: 4, unit: "GB" } },
        { model: "NVIDIA GeForce GTX 1060", vram: { amount: 3, unit: "GB" } },
      ],
      ram: { amount: 16, unit: "GB" },
      storage: { amount: 50, unit: "GB" },
    },
  ],
  "588650": [ // Dead Cells, GOG base game
    {
      source: "deadCells", tier: "minimum",
      os: [
        { family: "Windows", version: "7" },
        { family: "Windows", version: "8" },
        { family: "Windows", version: "10" },
      ],
      cpu: [{ model: "Intel Core i5" }],
      gpu: [{ model: "AMD Radeon HD 5750" }, { model: "NVIDIA GeForce GTS 450" }],
      ram: { amount: 2, unit: "GB" },
      storage: { amount: 500, unit: "MB" },
    },
    {
      source: "deadCells", tier: "recommended",
      os: [
        { family: "Windows", version: "7" },
        { family: "Windows", version: "8" },
        { family: "Windows", version: "10" },
      ],
      cpu: [{ model: "Intel Core i5" }],
      gpu: [{ model: "AMD Radeon HD 7800" }, { model: "NVIDIA GeForce GTX 460" }],
      ram: { amount: 4, unit: "GB" },
      storage: { amount: 500, unit: "MB" },
    },
    {
      source: "deadCells", tier: "minimum",
      os: [
        { family: "Linux", version: "16.04", distribution: "Ubuntu" },
        { family: "Linux", version: "18.04", distribution: "Ubuntu", or_later: true },
      ],
      gpu: [{ model: "AMD Radeon HD 5750" }, { model: "NVIDIA GeForce GTS 450" }],
      ram: { amount: 2, unit: "GB" },
      storage: { amount: 500, unit: "MB" },
    },
    {
      source: "deadCells", tier: "recommended",
      os: [
        { family: "Linux", version: "16.04", distribution: "Ubuntu" },
        { family: "Linux", version: "18.04", distribution: "Ubuntu", or_later: true },
      ],
      gpu: [{ model: "AMD Radeon HD 7800" }, { model: "NVIDIA GeForce GTX 460" }],
      ram: { amount: 4, unit: "GB" },
      storage: { amount: 500, unit: "MB" },
    },
    {
      source: "deadCells", tier: "minimum",
      os: [{ family: "macOS", version: "10.9", or_later: true }],
      ram: { amount: 2, unit: "GB" },
      storage: { amount: 500, unit: "MB" },
    },
    {
      source: "deadCells", tier: "recommended",
      os: [{ family: "macOS", version: "10.9", or_later: true }],
      ram: { amount: 4, unit: "GB" },
      storage: { amount: 500, unit: "MB" },
    },
  ],
  "892970": [ // Valheim, Microsoft Store Windows base game
    {
      source: "valheim", tier: "minimum",
      os: [{ family: "Windows", version: "10 (build 18362.0)", bits: 64, or_later: true }],
      cpu: [{ clock_ghz: 2.6, cores: 4 }],
      gpu: [{ model: "AMD Radeon HD 7970" }, { model: "NVIDIA GeForce GTX 950" }],
      ram: { amount: 4, unit: "GB" },
    },
    {
      source: "valheim", tier: "recommended",
      os: [{ family: "Windows", version: "10 (build 18362.0)", bits: 64, or_later: true }],
      cpu: [{ model: "AMD Ryzen 5", clock_ghz: 3 }, { model: "Intel Core i5", clock_ghz: 3 }],
      gpu: [{ model: "AMD Radeon RX 580" }, { model: "NVIDIA GeForce GTX 1060" }],
      ram: { amount: 8, unit: "GB" },
    },
  ],
  "1086940": [ // Baldur's Gate 3
    {
      source: "baldursGate", tier: "minimum",
      os: [{ family: "Windows", version: "10", bits: 64 }],
      cpu: [{ model: "AMD FX-8350" }, { model: "Intel Core i5-4690" }],
      gpu: [{ model: "AMD Radeon RX 480", vram: { amount: 4, unit: "GB" } }, { model: "NVIDIA GeForce GTX 970" }],
      ram: { amount: 8, unit: "GB" },
      storage: { amount: 150, unit: "GB" },
    },
    {
      source: "baldursGate", tier: "recommended",
      os: [{ family: "Windows", version: "10", bits: 64 }],
      cpu: [{ model: "AMD Ryzen 5 3600" }, { model: "Intel Core i7-8700K" }],
      gpu: [{ model: "AMD Radeon RX 5700 XT", vram: { amount: 8, unit: "GB" } }, { model: "NVIDIA GeForce RTX 2060 Super" }],
      ram: { amount: 16, unit: "GB" },
      storage: { amount: 150, unit: "GB" },
    },
    {
      source: "baldursGate", tier: "minimum",
      os: [{ family: "macOS", version: "12", or_later: true }],
      cpu: [{ model: "Apple M1" }],
      gpu: [{ model: "Apple M1" }],
      ram: { amount: 8, unit: "GB" },
      storage: { amount: 150, unit: "GB" },
    },
    {
      source: "baldursGate", tier: "recommended",
      os: [{ family: "macOS" }],
      cpu: [{ model: "Apple M1 Pro" }],
      gpu: [{ model: "Apple M1 Pro" }],
      ram: { amount: 16, unit: "GB" },
      storage: { amount: 150, unit: "GB" },
    },
  ],
  "1091500": [ // Cyberpunk 2077, Update 2.0 baseline profiles
    {
      source: "cyberpunk", tier: "minimum",
      os: [{ family: "Windows", version: "10", bits: 64 }],
      cpu: [{ model: "AMD Ryzen 5 1600" }, { model: "Intel Core i7-6700" }],
      gpu: [
        { model: "AMD Radeon RX 580", vram: { amount: 8, unit: "GB" } },
        { model: "Intel Arc A380" },
        { model: "NVIDIA GeForce GTX 1060", vram: { amount: 6, unit: "GB" } },
      ],
      gpu_vram: { amount: 6, unit: "GB" },
      ram: { amount: 12, unit: "GB" },
      storage: { amount: 70, unit: "GB", medium: "SSD" },
    },
    {
      source: "cyberpunk", tier: "recommended",
      os: [{ family: "Windows", version: "10", bits: 64 }],
      cpu: [{ model: "AMD Ryzen 7 7800X3D" }, { model: "Intel Core i7-12700" }],
      gpu: [{ model: "AMD Radeon RX 5700 XT" }, { model: "Intel Arc A770" }, { model: "NVIDIA GeForce RTX 2060 Super" }],
      gpu_vram: { amount: 8, unit: "GB" },
      ram: { amount: 16, unit: "GB" },
      storage: { amount: 70, unit: "GB", medium: "SSD" },
    },
  ],
  "1145360": [ // Hades, PC/Mac release
    {
      source: "hades", tier: "minimum",
      os: [{ family: "Windows", version: "7 SP1" }],
      cpu: [{ clock_ghz: 2.4, cores: 2 }],
      gpu_vram: { amount: 1, unit: "GB" },
      ram: { amount: 4, unit: "GB" },
      storage: { amount: 15, unit: "GB" },
    },
    {
      source: "hades", tier: "minimum",
      os: [{ family: "macOS", version: "10.13.6", or_later: true }],
      cpu: [{ clock_ghz: 2.4, cores: 2 }],
      gpu: [{ model: "Intel HD Graphics 5000" }],
      ram: { amount: 4, unit: "GB" },
      storage: { amount: 15, unit: "GB" },
    },
  ],
  "1172470": [ // Apex Legends
    {
      source: "apexLegends", tier: "minimum",
      os: [{ family: "Windows", version: "10", bits: 64 }],
      cpu: [
        { model: "AMD FX-4350", clock_ghz: 4.2, cores: 4 },
        { model: "Intel Core i3-6300", clock_ghz: 3.8 },
      ],
      gpu: [{ model: "AMD Radeon HD 7790" }, { model: "NVIDIA GeForce GTX 950" }],
      gpu_vram: { amount: 2, unit: "GB" },
      ram: { amount: 6, unit: "GB" },
      storage: { amount: 75, unit: "GB" },
    },
    {
      source: "apexLegends", tier: "recommended",
      os: [{ family: "Windows", version: "10", bits: 64 }],
      cpu: [{ model: "Intel Core i5-3570K" }],
      gpu: [{ model: "AMD Radeon R9 290" }, { model: "NVIDIA GeForce GTX 970" }],
      gpu_vram: { amount: 8, unit: "GB" },
      ram: { amount: 8, unit: "GB" },
      storage: { amount: 75, unit: "GB" },
    },
  ],
  "1174180": [ // Red Dead Redemption 2
    {
      source: "redDead", tier: "minimum",
      os: [{ family: "Windows", version: "10", bits: 64 }],
      cpu: [{ model: "AMD FX-6300" }, { model: "Intel Core i5-2500K" }],
      gpu: [
        { model: "AMD Radeon R9 280", vram: { amount: 3, unit: "GB" } },
        { model: "NVIDIA GeForce GTX 770", vram: { amount: 2, unit: "GB" } },
      ],
      ram: { amount: 8, unit: "GB" },
      storage: { amount: 150, unit: "GB" },
    },
    {
      source: "redDead", tier: "recommended",
      os: [{ family: "Windows", version: "10", bits: 64 }],
      cpu: [{ model: "AMD Ryzen 5 1500X" }, { model: "Intel Core i7-4770K" }],
      gpu: [
        { model: "AMD Radeon RX 480", vram: { amount: 4, unit: "GB" } },
        { model: "NVIDIA GeForce GTX 1060", vram: { amount: 6, unit: "GB" } },
      ],
      ram: { amount: 12, unit: "GB" },
      storage: { amount: 150, unit: "GB" },
    },
  ],
  "1245620": [ // Elden Ring, Windows Standard Edition
    {
      source: "eldenRing", tier: "minimum",
      os: [{ family: "Windows", version: "10", bits: 64 }],
      cpu: [{ model: "AMD Ryzen 3 3300X" }, { model: "Intel Core i5-8400" }],
      gpu: [
        { model: "AMD Radeon RX 580", vram: { amount: 4, unit: "GB" } },
        { model: "NVIDIA GeForce GTX 1060", vram: { amount: 3, unit: "GB" } },
      ],
      ram: { amount: 12, unit: "GB" },
      storage: { amount: 60, unit: "GB" },
    },
    {
      source: "eldenRing", tier: "recommended",
      os: [{ family: "Windows", version: "10", bits: 64 }, { family: "Windows", version: "11", bits: 64 }],
      cpu: [{ model: "AMD Ryzen 5 3600X" }, { model: "Intel Core i7-8700K" }],
      gpu: [
        { model: "AMD Radeon RX Vega 56", vram: { amount: 8, unit: "GB" } },
        { model: "NVIDIA GeForce GTX 1070", vram: { amount: 8, unit: "GB" } },
      ],
      ram: { amount: 16, unit: "GB" },
      storage: { amount: 60, unit: "GB" },
    },
  ],
};
