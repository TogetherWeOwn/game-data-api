import type { IgdbGame } from "./model";

// Microsoft Display Catalog evidence and credited IGDB cross-references are recorded in
// docs/evidence/xbox360-mappings.md. Store IDs are case-sensitive in game_external_ids.
const verified = [
  { productId: "BPBJ48S1VM0X", titleId: "464f07e8", igdbId: "3078" },
  { productId: "BPBWQZRC5JGG", titleId: "42560817", igdbId: "36312" },
  { productId: "BS1T6552SN9J", titleId: "445007eb", igdbId: "574" },
  { productId: "BTZCNGWLQPZ0", titleId: "54510865", igdbId: "4796" },
  { productId: "C4KLBW2LG5HW", titleId: "535107dd", igdbId: "7192" },
  { productId: "C4MZKDS0B8PC", titleId: "535107db", igdbId: "7019" },
  { productId: "C4P48SF7GSH9", titleId: "54510801", igdbId: "4748" },
];

export const xbox360Mappings = verified.map(({ productId, titleId, igdbId }) => {
  const legacyId = `66acd000-77fe-1000-9115-d802${titleId}`;
  return { productId, igdbId, legacyIds: [legacyId, `xbox360${legacyId}`] };
});

const byIgdb = Map.groupBy(xbox360Mappings, ({ igdbId }) => igdbId);

/** Keep an already-published store ID while the catalog still claims its legacy references. */
export function retainXbox360Mappings(row: IgdbGame, desired: Set<string>): void {
  for (const { productId, legacyIds } of byIgdb.get(row.external_id) ?? []) {
    if (legacyIds.every((id) => desired.has(`xbox:${id}`))) desired.add(`xbox:${productId}`);
  }
}
