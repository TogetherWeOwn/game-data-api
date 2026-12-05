import { steamAdapter } from "../src/prices/steam";

const SYMBOL: Record<string, (amount: string) => string> = {
  USD: (a) => `$${a}`, GBP: (a) => `£${a}`, EUR: (a) => `${a.replace(".", ",")}€`,
  JPY: (a) => `¥ ${a}`, BRL: (a) => `R$ ${a.replace(".", ",")}`, CAD: (a) => `CDN$ ${a}`,
};

/** A Steam appdetails price_overview reply in the region's currency: 20.00, or 10.00 at 50% off. */
export function storefront(url: string, onSale: (id: string) => boolean): Response {
  const parsed = new URL(url);
  const currency = steamAdapter.regions.find((region) => region.code === parsed.searchParams.get("cc"))!.currency;
  const scale = currency === "JPY" ? 100 : 1;
  const format = (hundredths: number) =>
    SYMBOL[currency](currency === "JPY" ? String(hundredths / 100) : (hundredths / 100).toFixed(2));
  const body: Record<string, unknown> = {};
  for (const id of parsed.searchParams.get("appids")!.split(",")) {
    const sale = onSale(id);
    const [initial, final] = [2_000 * scale, (sale ? 1_000 : 2_000) * scale];
    body[id] = { success: true, data: { price_overview: {
      currency, initial, final, discount_percent: sale ? 50 : 0,
      initial_formatted: sale ? format(initial) : "", final_formatted: format(final),
    } } };
  }
  return Response.json(body);
}
