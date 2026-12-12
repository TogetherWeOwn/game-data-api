export const AUTH_GATE_LOG_INTERVAL_MS = 10_000;

export interface AuthGateDenial {
  route: string;
  colo: string;
  ip: string | null;
  build: string | undefined;
}

type Log = (line: Record<string, unknown>) => void;

export function ipBucket(ip: string | null): string {
  if (!ip) return "unknown";
  const v4 = /^(?:::ffff:)?(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.\d{1,3}$/i.exec(ip);
  if (v4) return `${v4[1]}.${v4[2]}.${v4[3]}.0/24`;
  if (!ip.includes(":")) return "unknown";
  const groups = ip.split("::")[0].split(":").filter(Boolean);
  while (groups.length < 3) groups.push("0");
  const bucket = groups.slice(0, 3).map((group) => group.toLowerCase());
  return bucket.every((group) => /^[0-9a-f]{1,4}$/.test(group))
    ? `${bucket.join(":")}::/48`
    : "unknown";
}

export function createAuthGateDenialLog(
  now: () => number = () => Date.now(),
  log: Log = (line) => console.log(line),
) {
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
    } catch {}
  };
}

export const recordAuthGateDenial = createAuthGateDenialLog();
