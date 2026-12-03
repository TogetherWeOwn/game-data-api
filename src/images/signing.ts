import { igdbImagePath, type IgdbImageSize } from "./model";

export const IMAGE_URL_TTL_SECONDS = 15 * 60;
export const IMAGE_SIGNATURE = /^[0-9a-f]{64}$/;
export const IMAGE_EXPIRY = /^[1-9][0-9]{0,11}$/;

const encoder = new TextEncoder();
const nowSeconds = () => Math.floor(Date.now() / 1000);
const signedMessage = (path: string, expires: number) => encoder.encode(`${path}\n${expires}`);

function decodeHex(hex: string): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) bytes[i] = Number.parseInt(hex.slice(2 * i, 2 * i + 2), 16);
  return bytes;
}

function importKey(secret: string | undefined): Promise<CryptoKey> | null {
  if (!secret || !IMAGE_SIGNATURE.test(secret)) return null;
  return crypto.subtle.importKey("raw", decodeHex(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
}

export type ImageUrlSigner = (size: IgdbImageSize, imageId: string) => Promise<string>;

export async function createImageUrlSigner(
  secret: string | undefined, origin: string, expires = nowSeconds() + IMAGE_URL_TTL_SECONDS,
): Promise<ImageUrlSigner | null> {
  const key = await importKey(secret);
  if (!key) return null;
  return async (size, imageId) => {
    const path = igdbImagePath(size, imageId);
    const mac = await crypto.subtle.sign("HMAC", key, signedMessage(path, expires));
    const sig = Array.from(new Uint8Array(mac), (byte) => byte.toString(16).padStart(2, "0")).join("");
    return `${origin}${path}?expires=${expires}&sig=${sig}`;
  };
}

export async function verifySignedImageUrl(secret: string | undefined, path: string, params: URLSearchParams): Promise<boolean> {
  const expiries = params.getAll("expires");
  const signatures = params.getAll("sig");
  if (expiries.length !== 1 || signatures.length !== 1) return false;
  const [expires] = expiries;
  const [sig] = signatures;
  if (!IMAGE_EXPIRY.test(expires) || !IMAGE_SIGNATURE.test(sig)) return false;
  const now = nowSeconds();
  const expiry = Number(expires);
  if (expiry <= now || expiry > now + IMAGE_URL_TTL_SECONDS) return false;

  const key = await importKey(secret);
  if (!key) return false;
  return crypto.subtle.verify("HMAC", key, decodeHex(sig), signedMessage(path, expiry));
}
