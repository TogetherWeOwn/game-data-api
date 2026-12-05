export const WINTER_SALE_SIGNUP_SOURCE = "steam-winter-sale-2026";
export const WINTER_SALE_OPENING = { from: "2026-12-17T18:00:00Z", to: "2026-12-18T00:00:00.000Z" } as const;
export const OPENING_START = Date.parse(WINTER_SALE_OPENING.from);
export const OPENING_END = Date.parse(WINTER_SALE_OPENING.to);
export type SignupSource = typeof WINTER_SALE_SIGNUP_SOURCE;

/** Source is an attribution hint supplied by the form, never an identity or authorization check. */
export function signupSource(params: URLSearchParams): SignupSource | null {
  const values = params.getAll("source");
  return values.length === 1 && values[0] === WINTER_SALE_SIGNUP_SOURCE ? WINTER_SALE_SIGNUP_SOURCE : null;
}
