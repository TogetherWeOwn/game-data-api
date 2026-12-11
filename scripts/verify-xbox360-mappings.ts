import { pathToFileURL } from "node:url";

const PRODUCT_ID = /^[0-9A-Z]{12}$/;
const FISSION_GROUP = /^\[Fission\] .+ \(([0-9a-f]{8})\)$/i;
const BACK_COMPAT_PACKAGE = /^Xbox360BackwardCompatibil\.Primary[\w.-]+_ksqcvrsvwz2jp$/;
const AMBIGUOUS_TITLE =
  /\b(?:add[- ]?on|anthology|bundle|collection|deluxe|dlc|edition|expansion|pack|season pass|trilogy|ultimate)\b/i;
const PURCHASE_TOKEN = /^[0-9a-f]{6}00-0000-4000-8000-0000([0-9a-f]{8})$/i;

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" ? (value as Record<string, unknown>) : {};
}

function rows(value: unknown) {
  return Array.isArray(value) ? value.map(record) : [];
}

function readProduct(product: Record<string, unknown>, productId: string) {
  if (
    product.ProductKind !== "Game" ||
    product.ProductType !== "Game" ||
    product.ProductFamily !== "Games"
  )
    return null;
  const title = rows(product.LocalizedProperties)[0]?.ProductTitle;
  if (typeof title !== "string" || !title.trim() || AMBIGUOUS_TITLE.test(title)) return null;
  const { PackageFamilyName, ProductGroupName } = record(product.Properties);
  if (typeof PackageFamilyName !== "string" || !BACK_COMPAT_PACKAGE.test(PackageFamilyName))
    return null;
  const titleId =
    typeof ProductGroupName === "string"
      ? FISSION_GROUP.exec(ProductGroupName)?.[1].toLowerCase()
      : undefined;
  if (!titleId) return null;

  const skuRows = rows(product.DisplaySkuAvailabilities).map((row) => ({
    sku: record(row.Sku),
    availabilities: rows(row.Availabilities),
  }));
  if (
    skuRows.some(({ sku }) => {
      const { BundledSkus, FulfillmentType, IsBundle, IsTrial } = record(sku.Properties);
      return (
        (sku.SkuType !== "full" && sku.SkuType !== "trial") ||
        IsBundle !== false ||
        !Array.isArray(BundledSkus) ||
        BundledSkus.length !== 0 ||
        FulfillmentType !== "XVC" ||
        IsTrial !== (sku.SkuType === "trial")
      );
    })
  )
    return null;

  const purchase = skuRows
    .filter(({ sku }) => sku.SkuType === "full")
    .flatMap(({ availabilities }) =>
      availabilities.filter(
        ({ Actions }) => Array.isArray(Actions) && Actions.includes("Purchase"),
      ),
    );
  const tokens = new Set<string>();
  for (const availability of purchase) {
    const [token, ...extras] = rows(availability.AlternateIds).filter(
      ({ IdType }) => IdType === "XboxOfferToken",
    );
    const value = token?.Value;
    if (
      typeof value !== "string" ||
      extras.length ||
      PURCHASE_TOKEN.exec(value)?.[1].toLowerCase() !== titleId
    )
      return null;
    tokens.add(value.toLowerCase());
  }
  if (tokens.size !== 1) return null;
  return { productId, titleId, purchaseToken: [...tokens][0] };
}

export function readXbox360Evidence(body: unknown, requested: readonly string[]) {
  const byProduct = Map.groupBy(rows(record(body).Products), (product) => product.ProductId);
  const candidates = [...new Set(requested)].flatMap((id) => {
    const products = byProduct.get(id);
    const evidence =
      PRODUCT_ID.test(id) && products?.length === 1 ? readProduct(products[0], id) : null;
    return evidence ? [evidence] : [];
  });
  const byTitle = Map.groupBy(candidates, ({ titleId }) => titleId);
  return candidates.filter(({ titleId }) => byTitle.get(titleId)?.length === 1);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const ids = process.argv.slice(2);
  if (!ids.length || ids.length > 25 || ids.some((id) => !PRODUCT_ID.test(id))) {
    throw new Error("Pass 1–25 uppercase Xbox Store product IDs.");
  }
  const url = new URL("https://displaycatalog.mp.microsoft.com/v7.0/products");
  url.search = new URLSearchParams({
    bigIds: ids.join(","),
    market: "US",
    languages: "en-us",
  }).toString();
  const response = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(15_000) });
  if (!response.ok) throw new Error(`Microsoft Display Catalog returned HTTP ${response.status}.`);
  const evidence = readXbox360Evidence(await response.json(), ids);
  console.log(
    JSON.stringify({ checkedAt: new Date().toISOString(), source: url.href, evidence }, null, 2),
  );
  if (evidence.length !== new Set(ids).size) process.exitCode = 1;
}
