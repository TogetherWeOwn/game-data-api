import { applyD1Migrations } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";

export const BASE = "https://game-data-api.test";
export const ADMIN_TOKEN = "test-admin-token";

let migrated: Promise<void> | undefined;
export function migrate(): Promise<void> {
  migrated ??= applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
  return migrated;
}

export function call(path: string, init: RequestInit & { key?: string; origin?: string } = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  if (init.key) headers.set("Authorization", `Bearer ${init.key}`);
  return exports.default.fetch(`${init.origin ?? BASE}${path}`, { ...init, headers });
}

export function admin(path: string, method = "GET", body?: unknown): Promise<Response> {
  return exports.default.fetch(`${BASE}${path}`, {
    method,
    headers: { Authorization: `Bearer ${ADMIN_TOKEN}`, "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

export interface CreatedAccount {
  accountId: string;
  key: string;
  keyId: string;
}

export async function createAccount(body: Record<string, unknown> = {}): Promise<CreatedAccount> {
  const response = await admin("/v1/admin/accounts", "POST", { name: "Test account", ...body });
  if (response.status !== 201) throw new Error(`create account: ${response.status} ${await response.text()}`);
  const json = (await response.json()) as { account: { id: string }; key: { id: string; secret: string } };
  return { accountId: json.account.id, key: json.key.secret, keyId: json.key.id };
}
