export interface PublisherSource {
  publisher: string;
  url: string;
  checked_at: string;
  enabled: boolean;
}

export interface Capacity {
  amount: number;
  unit: "MB" | "GB";
}

export interface OperatingSystem {
  family: "Windows" | "macOS" | "Linux";
  distribution?: string;
  version?: string;
  minimum_release?: string;
  bits?: 32 | 64;
  or_later?: true;
}

export interface Processor {
  model?: string;
  clock_ghz?: number;
  cores?: number;
}

export interface Graphics {
  model?: string;
  vram?: Capacity;
  shader_model?: string;
}

export const REQUIREMENTS_STOREFRONTS = ["Apple App Store", "Epic Games Store", "GOG", "Steam"] as const;

export interface Storage extends Capacity {
  medium?: "HDD" | "SSD" | "NVMe";
  direct_storage_compatible?: true;
  // Storefronts this threshold applies to, when the publisher sets one per storefront.
  storefronts?: readonly (typeof REQUIREMENTS_STOREFRONTS)[number][];
  includes_all_voiceovers?: true;
  // Download and installation need space beyond this threshold. The amount varies.
  extra_install_space?: true;
}

export const REQUIREMENTS_PRODUCT_NAMESPACES = ["app", "bundle"] as const;

// The exact store product a profile applies to, for editions that have their own purchase coordinate.
export interface ProductScope {
  store: "steam";
  namespace: (typeof REQUIREMENTS_PRODUCT_NAMESPACES)[number];
  id: string;
}

interface Memory extends Capacity {
  channels?: 2;
  technology?: "DDR4";
}

export const REQUIREMENTS_EDITIONS = ["Base game", "Legacy", "Enhanced", "Remastered", "Ultimate Edition"] as const;
export const REQUIREMENTS_TIERS = [
  "minimum", "recommended", "PERFORMANCE", "ULTRA", "Ultra",
  "Ray tracing minimum", "Ray tracing recommended", "Ray tracing Overdrive",
] as const;

interface PresetTarget {
  preset: string;
  resolution: string;
  fps: number;
  fps_kind: "average" | "expected";
  frame_generation?: "DLSS";
}

// Frame-rate target with the pixel dimensions the publisher lists, and no preset.
interface DisplayTarget {
  fps: number;
  resolutions: readonly { width: number; height: number }[];
}

type GraphicsTarget = PresetTarget | DisplayTarget;

export interface PublisherProfile<Source extends string> {
  source: Source;
  // Profiles from the same document can be checked at different times.
  checked_at?: string;
  tier: (typeof REQUIREMENTS_TIERS)[number];
  edition?: (typeof REQUIREMENTS_EDITIONS)[number];
  product?: ProductScope;
  game_version?: string;
  also_applies_to?: readonly string[];
  os?: readonly OperatingSystem[];
  cpu?: readonly Processor[];
  gpu?: readonly Graphics[];
  gpu_vram?: Capacity;
  ram?: Memory;
  storage?: Storage;
  target?: GraphicsTarget;
}

type Attribution = Omit<PublisherSource, "enabled">;

function attributedBy(source: Attribution) {
  return <T>(value: T) => ({ value, source });
}

export function publishProfiles<Source extends string>(
  profiles: readonly PublisherProfile<Source>[],
  sources: Record<Source, PublisherSource>,
) {
  return profiles.flatMap((profile) => {
    const { enabled, publisher, url, checked_at } = sources[profile.source];
    if (!enabled) return [];
    const fact = attributedBy({ publisher, url, checked_at: profile.checked_at ?? checked_at });
    return [{
      tier: fact(profile.tier),
      ...(profile.edition && { edition: fact(profile.edition) }),
      ...(profile.product && { product: fact(profile.product) }),
      ...(profile.game_version && { game_version: fact(profile.game_version) }),
      ...(profile.also_applies_to && { also_applies_to: profile.also_applies_to.map(fact) }),
      ...(profile.os && { os: profile.os.map(fact) }),
      ...(profile.cpu && { cpu: profile.cpu.map(fact) }),
      ...(profile.gpu && { gpu: profile.gpu.map(fact) }),
      ...(profile.gpu_vram && { gpu_vram: fact(profile.gpu_vram) }),
      ...(profile.ram && { ram: fact(profile.ram) }),
      ...(profile.storage && { storage: fact(profile.storage) }),
      ...(profile.target && { target: fact(profile.target) }),
    }];
  });
}
