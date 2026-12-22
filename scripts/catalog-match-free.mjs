// No matcher. It remembers what src/ answered for a page and gives it back, so a warm match costs
// nothing and the time left is the work of the linkers themselves. For #386.
import { resolveCatalogMatches as resolve, storePlatform } from "../src/stores/catalog-map.ts";

export { storePlatform };

const remembered = new Map();
export const forget = () => remembered.clear();

export async function resolveCatalogMatches(db, hints, platform) {
  const page = `${platform} ${hints.length} ${hints[0]?.productId}`;
  if (!remembered.has(page)) remembered.set(page, await resolve(db, hints, platform));
  return remembered.get(page);
}
