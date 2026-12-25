import { lookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";

function ranges(family, cidrs) {
  const list = new BlockList();
  for (const cidr of cidrs) {
    const [network, prefix] = cidr.split("/");
    list.addSubnet(network, Number(prefix), family);
  }
  return list;
}

/** IANA special-purpose IPv4 ranges, and Azure's metadata address, which is in public space. */
const PRIVATE_V4 = ranges("ipv4", [
  "0.0.0.0/8",
  "10.0.0.0/8",
  "100.64.0.0/10",
  "127.0.0.0/8",
  "168.63.129.16/32",
  "169.254.0.0/16",
  "172.16.0.0/12",
  "192.0.0.0/24",
  "192.0.2.0/24",
  "192.88.99.0/24",
  "192.168.0.0/16",
  "198.18.0.0/15",
  "198.51.100.0/24",
  "203.0.113.0/24",
  "224.0.0.0/3",
]);

/**
 * Only global unicast IPv6 is public. That leaves out loopback, link-local, unique local (which has
 * AWS's metadata address) and every form that wraps an IPv4 address; the second list takes out the
 * tunnel and documentation ranges inside it.
 */
const GLOBAL_V6 = ranges("ipv6", ["2000::/3"]);
const SPECIAL_V6 = ranges("ipv6", ["2001::/23", "2001:db8::/32", "2002::/16", "3fff::/20"]);

export function isPublicAddress(address) {
  const family = isIP(address);
  if (family === 4) return !PRIVATE_V4.check(address, "ipv4");
  return family === 6 && GLOBAL_V6.check(address, "ipv6") && !SPECIAL_V6.check(address, "ipv6");
}

/**
 * Why a collector must not read from this host, or null when every address it resolves to is
 * public. The check is made before the request, on this machine: it can't see the redirects and
 * subresources page-read's browser follows, or what that browser resolves the name to.
 */
export async function hostProblem(hostname) {
  const found = await lookup(hostname, { all: true }).catch(() => []);
  if (found.length === 0) return "host_unresolved";
  return found.every(({ address }) => isPublicAddress(address)) ? null : "private_address";
}
