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

export interface Storage extends Capacity {
  medium?: "HDD" | "SSD" | "NVMe";
}

export interface PublisherProfile<Source extends string> {
  source: Source;
  tier: "minimum" | "recommended";
  os?: readonly OperatingSystem[];
  cpu?: readonly Processor[];
  gpu?: readonly Graphics[];
  gpu_vram?: Capacity;
  ram?: Capacity;
  storage?: Storage;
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
    const fact = attributedBy({ publisher, url, checked_at });
    return [{
      tier: fact(profile.tier),
      ...(profile.os && { os: profile.os.map(fact) }),
      ...(profile.cpu && { cpu: profile.cpu.map(fact) }),
      ...(profile.gpu && { gpu: profile.gpu.map(fact) }),
      ...(profile.gpu_vram && { gpu_vram: fact(profile.gpu_vram) }),
      ...(profile.ram && { ram: fact(profile.ram) }),
      ...(profile.storage && { storage: fact(profile.storage) }),
    }];
  });
}
