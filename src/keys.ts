/**
 * API key format: `gda_<env>_<id>_<secret><checksum>`
 *
 * - `env` is `test` (local and staging) or `live` (production), like Stripe, so a key
 *   can never be used against the wrong environment by accident.
 * - `id` is 16 base32 characters (80 bits). It is public: it identifies the key in
 *   logs, dashboards and the database, and is the lookup index.
 * - `secret` is 32 base62 characters (~190 bits). Only SHA-256 of the whole key is stored.
 * - `checksum` is 6 base62 characters of CRC32 over everything before it. Typos and random
 *   strings are rejected without touching the database, which also keeps credential
 *   stuffing off D1.
 */

const BASE32 = "abcdefghijklmnopqrstuvwxyz234567";
const BASE62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
const ID_LENGTH = 16;
const SECRET_LENGTH = 32;
const CHECKSUM_LENGTH = 6;

export type KeyEnv = "test" | "live";

const KEY_PATTERN = /^gda_(test|live)_([a-z2-7]{16})_([0-9A-Za-z]{38})$/;
const KEY_ID_PATTERN = /^[a-z2-7]{16}$/;
const ACCOUNT_ID_PATTERN = /^acct_[a-z2-7]{16}$/;

export function isKeyId(value: string): boolean {
  return KEY_ID_PATTERN.test(value);
}

export function isAccountId(value: string): boolean {
  return ACCOUNT_ID_PATTERN.test(value);
}

function randomString(alphabet: string, length: number): string {
  // Rejection sampling keeps every character uniformly distributed.
  const limit = 256 - (256 % alphabet.length);
  let out = "";
  while (out.length < length) {
    const bytes = crypto.getRandomValues(new Uint8Array(length * 2));
    for (const byte of bytes) {
      if (byte < limit) out += alphabet[byte % alphabet.length];
      if (out.length === length) break;
    }
  }
  return out;
}

export function newKeyId(): string {
  return randomString(BASE32, ID_LENGTH);
}

export function newAccountId(): string {
  return `acct_${randomString(BASE32, ID_LENGTH)}`;
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(text: string): number {
  let crc = 0xffffffff;
  for (let i = 0; i < text.length; i++) {
    crc = CRC_TABLE[(crc ^ text.charCodeAt(i)) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function checksum(body: string): string {
  let value = crc32(body);
  let out = "";
  for (let i = 0; i < CHECKSUM_LENGTH; i++) {
    out = BASE62[value % 62] + out;
    value = Math.floor(value / 62);
  }
  return out;
}

export interface IssuedKey {
  id: string;
  /** Shown once to the caller and never stored. */
  plaintext: string;
  hash: string;
  /** Public identifier, safe to display: `gda_test_<id>`. */
  prefix: string;
  last4: string;
}

/** Assembles a key with its checksum. Exported for tests that need valid-looking forgeries. */
export function formatKey(env: KeyEnv, id: string, secret: string): string {
  const body = `gda_${env}_${id}_${secret}`;
  return body + checksum(body);
}

export async function issueKey(env: KeyEnv): Promise<IssuedKey> {
  const id = newKeyId();
  const plaintext = formatKey(env, id, randomString(BASE62, SECRET_LENGTH));
  return { id, plaintext, hash: await sha256Hex(plaintext), prefix: `gda_${env}_${id}`, last4: plaintext.slice(-4) };
}

export type ParsedKey =
  | { ok: true; env: KeyEnv; id: string; plaintext: string }
  | { ok: false };

/** Offline validation: shape and checksum. No I/O. */
export function parseKey(candidate: string): ParsedKey {
  const match = KEY_PATTERN.exec(candidate);
  if (!match) return { ok: false };
  const body = candidate.slice(0, -CHECKSUM_LENGTH);
  if (checksum(body) !== candidate.slice(-CHECKSUM_LENGTH)) return { ok: false };
  return { ok: true, env: match[1] as KeyEnv, id: match[2], plaintext: candidate };
}

export async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// Workers' non-standard constant-time compare; the Node globals shadow its type here.
const workersSubtle = crypto.subtle as unknown as {
  timingSafeEqual(a: ArrayBufferView, b: ArrayBufferView): boolean;
};

/** Constant-time comparison of two equal-length strings (hex digests). */
export function timingSafeEqualText(a: string, b: string): boolean {
  const encoder = new TextEncoder();
  const left = encoder.encode(a);
  const right = encoder.encode(b);
  if (left.byteLength !== right.byteLength) {
    // Compare against itself so the work done does not depend on where they differ.
    workersSubtle.timingSafeEqual(left, left);
    return false;
  }
  return workersSubtle.timingSafeEqual(left, right);
}
