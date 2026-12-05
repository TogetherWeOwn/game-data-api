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
  "105600": [], // Terraria
  "252490": [], // Rust
  "367520": [], // Hollow Knight
  "413150": [], // Stardew Valley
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
  "588650": [], // Dead Cells
  "892970": [], // Valheim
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
  "1145360": [], // Hades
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
  "1245620": [], // Elden Ring
};
