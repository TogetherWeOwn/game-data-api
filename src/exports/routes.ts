import { HttpError, json } from "../http";
import type { Route, RouteContext } from "../routes";
import { enqueueExport, isExportKind, latestExport, NDJSON, SNAPSHOT_ID, snapshotKey } from "./storage";

export const LINK_TTL = 15 * 60;
const RETRY_AFTER = "30";
const PRIVATE = { "Cache-Control": "private, no-store" };
const HEX = /^[0-9a-f]{64}$/;
const encoder = new TextEncoder();
const nowSeconds = () => Math.floor(Date.now() / 1000);

async function signingKey(secret: string | undefined) {
  if (!secret || !HEX.test(secret)) {
    throw new HttpError(503, "export_unavailable", "Bulk exports are temporarily unavailable");
  }
  // The existing environment-specific image signing secret is the root only. HKDF gives
  // exports a separate key/domain, so image signatures have no meaning here or vice versa.
  const root = await crypto.subtle.importKey("raw", encoder.encode(secret), "HKDF", false, ["deriveKey"]);
  return crypto.subtle.deriveKey({
    name: "HKDF", hash: "SHA-256", salt: new Uint8Array(0), info: encoder.encode("game-data-api/bulk-export/v1"),
  }, root, { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
}

function kindFor(value: string) {
  if (!isExportKind(value)) throw new HttpError(404, "unknown_export", "Unknown export dataset");
  return value;
}

function message(path: string, expires: number, { principal, env }: RouteContext) {
  return encoder.encode(JSON.stringify([env.KEY_ENV, path, expires, principal.accountId, principal.keyId]));
}

async function link(c: RouteContext) {
  const kind = kindFor(c.params.dataset);
  const key = await signingKey(c.env.IGDB_IMAGE_SIGNING_KEY);
  const now = Date.now();
  const snapshot = await latestExport(c.env.DATA, kind, now, c.db);
  if (!snapshot || snapshot.refresh) await enqueueExport(c.env, kind, now);
  if (!snapshot) {
    return json({ status: "preparing" }, 202, { "Retry-After": RETRY_AFTER });
  }
  const expires = nowSeconds() + LINK_TTL;
  const path = `/v1/exports/${kind}/${snapshot.id}`;
  const mac = await crypto.subtle.sign("HMAC", key, message(path, expires, c));
  const sig = Array.from(new Uint8Array(mac), (byte) => byte.toString(16).padStart(2, "0")).join("");
  return json({
    status: "ready",
    dataset: kind,
    format: "ndjson",
    schema_version: 1,
    as_of: new Date(snapshot.asOf).toISOString(),
    rows: snapshot.rows,
    bytes: snapshot.bytes,
    expires_at: new Date(expires * 1000).toISOString(),
    download_url: `${c.url.origin}${path}?expires=${expires}&sig=${sig}`,
  });
}

function invalidLink() {
  return new HttpError(403, "invalid_export_signature", "This export link is invalid or has expired");
}

async function download(c: RouteContext) {
  const kind = kindFor(c.params.dataset);
  const id = c.params.snapshot;
  const params = c.url.searchParams;
  const expiries = params.getAll("expires");
  const signatures = params.getAll("sig");
  const expires = Number(expiries[0]);
  const sig = signatures[0];
  const now = nowSeconds();
  if (!SNAPSHOT_ID.test(id) || expiries.length !== 1 || signatures.length !== 1
    || !/^[1-9][0-9]{0,11}$/.test(expiries[0]) || expires <= now || expires > now + LINK_TTL || !HEX.test(sig)) {
    throw invalidLink();
  }
  const key = await signingKey(c.env.IGDB_IMAGE_SIGNING_KEY);
  const signature = Uint8Array.from(sig.match(/../g)!, (pair) => Number.parseInt(pair, 16));
  if (!(await crypto.subtle.verify("HMAC", key, signature, message(c.url.pathname, expires, c)))) {
    throw invalidLink();
  }
  const file = await c.env.DATA.get(snapshotKey(kind, id));
  if (!file) throw new HttpError(404, "export_not_found", "This export is no longer available");
  return new Response(file.body, {
    headers: {
      ...PRIVATE,
      "Content-Type": NDJSON,
      "Content-Length": String(file.size),
      "Content-Disposition": `attachment; filename="game-data-${kind}.ndjson"`,
      "X-Content-Type-Options": "nosniff",
    },
  });
}

export const exportRoutes: Route[] = [
  { method: "GET", pattern: "/v1/exports/:dataset", auth: "key", entitlement: "bulk_exports", handler: link },
  { method: "GET", pattern: "/v1/exports/:dataset/:snapshot", auth: "key", entitlement: "bulk_exports", handler: download },
];
