/** Longest an isolate waits between two `auth_gate_denied` lines. A flood cannot raise the volume of this line above it. */
export const AUTH_GATE_LOG_INTERVAL_MS = 10_000;

export interface AuthGateDenial {
  /** Route pattern such as `/v1/deals`, never the request path or query. */
  route: string;
  colo: string;
  /** Client address as presented by Cloudflare, `null` if absent. Only a truncated bucket is logged. */
  ip: string | null;
  build: string | undefined;
}

type Log = (line: Record<string, unknown>) => void;

/**
 * Coarse bucket of a client address: the IPv4 /24 or the IPv6 /48. It separates one shared egress
 * from a spread-out flood without naming a single client.
 */
export function ipBucket(ip: string | null): string {
  if (!ip) return "unknown";
  const v4 = /^(?:::ffff:)?(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.\d{1,3}$/i.exec(ip);
  if (v4) return `${v4[1]}.${v4[2]}.${v4[3]}.0/24`;
  if (!ip.includes(":")) return "unknown";
  const groups = ip.split("::")[0].split(":").filter(Boolean);
  while (groups.length < 3) groups.push("0");
  const bucket = groups.slice(0, 3).map((group) => group.toLowerCase());
  return bucket.every((group) => /^[0-9a-f]{1,4}$/.test(group)) ? `${bucket.join(":")}::/48` : "unknown";
}

/**
 * Counts gate denials in this isolate and writes at most one `auth_gate_denied` line per interval.
 * The first denial logs at once; denials inside the interval only add to the count carried by the
 * next line, so summing `denials` over the lines estimates the total. Denials after an isolate's
 * final line stay uncounted, a floor of at most one interval per isolate. The line holds the route
 * pattern, colo and address bucket of the denial that triggered it, and never a key, account or path.
 */
export function createAuthGateDenialLog(now: () => number = () => Date.now(), log: Log = (line) => console.log(line)) {
  let lastLoggedAt = -Infinity;
  let unlogged = 0;
  return (denial: AuthGateDenial): void => {
    unlogged++;
    const at = now();
    if (at - lastLoggedAt < AUTH_GATE_LOG_INTERVAL_MS) return;
    const denials = unlogged;
    lastLoggedAt = at;
    unlogged = 0;
    try {
      log({
        event: "auth_gate_denied",
        build: denial.build,
        route: denial.route,
        colo: denial.colo.slice(0, 16),
        ip_bucket: ipBucket(denial.ip),
        denials,
        interval_ms: AUTH_GATE_LOG_INTERVAL_MS,
      });
    } catch {
      // Logging must never change the 429 the caller is about to send.
    }
  };
}

export const recordAuthGateDenial = createAuthGateDenialLog();
