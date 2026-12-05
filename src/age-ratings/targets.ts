// A Steam application ID and its exact catalog title identify each supported Windows release.
// Add an edition only once there is a separate catalog identity and a verified board lookup.
export const TARGETS: Readonly<Record<string, { title: string; releaseAt: number }>> = {
  "292030": { title: "The Witcher 3: Wild Hunt", releaseAt: Date.parse("2015-05-19") },
  "1091500": { title: "Cyberpunk 2077", releaseAt: Date.parse("2020-12-10") },
};
