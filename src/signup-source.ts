export const WINTER_SALE_SIGNUP_SOURCE = "steam-winter-sale-2026";
export type SignupSource = typeof WINTER_SALE_SIGNUP_SOURCE;

/** Source is an attribution hint supplied by the form, never an identity or authorization check. */
export function signupSource(params: URLSearchParams): SignupSource | null {
  const values = params.getAll("source");
  return values.length === 1 && values[0] === WINTER_SALE_SIGNUP_SOURCE ? WINTER_SALE_SIGNUP_SOURCE : null;
}
