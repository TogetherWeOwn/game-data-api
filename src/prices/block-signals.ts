/** Explicit upstream refusal statuses, even when the response body is unreadable. */
export function isBlockStatus(status: number): boolean {
  return status === 403 || status === 429 || status === 503;
}

/** Match the destination itself. A return URL in the query can contain any product or login path. */
export function isLoginUrl(location: string | null, base?: string): boolean {
  if (!location) return false;
  try {
    const url = new URL(location, base);
    const login = /^(?:log[-_]?in|sign[-_]?in)$/i;
    return login.test(url.hostname.split(".")[0]) || url.pathname.split("/").some((part) => login.test(part));
  } catch {
    return false;
  }
}

/** Only page-level challenge markers. Store data and ordinary vendor scripts may name these services. */
export function challengeSignal(headers: Headers, body: string): string | null {
  if (headers.get("cf-mitigated") === "challenge") return "challenge_cloudflare";
  const head = body.slice(0, 64 * 1024).trimStart();
  if (!head.startsWith("<")) return null;
  if (/<title>\s*(?:Just a moment\.{3}|Attention Required!\s*\|\s*Cloudflare)\s*<\/title>|\bwindow\._cf_chl_opt\s*=/i.test(head)) {
    return "challenge_cloudflare";
  }
  if (/<(?:title|h1)>\s*Access Denied\s*<\/(?:title|h1)>/i.test(head)) return "challenge_access_denied";
  if (/<(?:script|iframe)\b[^>]*\bsrc=["']https:\/\/[^/"']+\.captcha-delivery\.com\//i.test(head)) return "challenge_datadome";
  if (/<[a-z][\w-]*\b[^>]*\bid=["']px-captcha["']/i.test(head)) return "challenge_perimeterx";
  return null;
}
