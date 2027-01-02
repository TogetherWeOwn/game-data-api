import {
  billingConfig,
  checkoutEnabled,
  proofSessionExpired,
  PROOF_SESSION_PURPOSE,
  webhookProofId,
  type BillingConfig,
  type StripeEvent,
} from "./billing";
import type { WorkerEnv } from "./env";

const provenWebhooks = new Set<string>();
const pendingProofs = new Map<string, Promise<void>>();
/** Longer than one Stripe read may take. */
const PENDING_PROOF_WAIT_MS = 6_000;

export const billingDeployId = (env: WorkerEnv) => env.DEPLOY_ID ?? env.BUILD_COMMIT;

export async function recordWebhookProof(
  { env, ctx }: { env: WorkerEnv; ctx: ExecutionContext },
  config: BillingConfig,
  event: StripeEvent,
): Promise<void> {
  const object = event.data.object;
  const metadata = object.metadata as { purpose?: unknown } | null | undefined;
  if (
    event.type !== "checkout.session.expired" ||
    metadata?.purpose !== PROOF_SESSION_PURPOSE ||
    typeof object.id !== "string"
  )
    return;
  if (await webhookProven(env, config)) return;
  const id = await webhookProofId(config, billingDeployId(env));
  const key = `${id}:${object.id}`;
  const pending = pendingProofs.get(key);
  // The runtime can end the request that owns a pending proof without settling it, so the wait
  // is bounded and this delivery then reads for itself.
  if (
    pending &&
    (await Promise.race([
      pending.then(() => true),
      scheduler.wait(PENDING_PROOF_WAIT_MS).then(() => false),
    ]))
  )
    return;
  if (provenWebhooks.has(id)) return;
  const proof = proveWebhook(env, config, object.id, id).finally(() => {
    if (pendingProofs.get(key) === proof) pendingProofs.delete(key);
  });
  pendingProofs.set(key, proof);
  // Deliveries waiting on this proof outlive a disconnect of this one.
  ctx.waitUntil(proof.catch(() => undefined));
  await proof;
}

async function proveWebhook(
  env: WorkerEnv,
  config: BillingConfig,
  sessionId: string,
  id: string,
): Promise<void> {
  if (!(await proofSessionExpired(config, sessionId, billingDeployId(env)))) {
    console.error({ code: "webhook_proof_rejected" });
    return;
  }
  await env.DB.prepare(
    "INSERT OR IGNORE INTO billing_events (id, type, received_at) VALUES (?, 'webhook_proof', ?)",
  )
    .bind(id, new Date().toISOString())
    .run();
  provenWebhooks.add(id);
}

export async function webhookProven(env: WorkerEnv, config: BillingConfig): Promise<boolean> {
  if (!config.webhookSecret || !config.secretKey) return false;
  const id = await webhookProofId(config, billingDeployId(env));
  if (provenWebhooks.has(id)) return true;
  const seen =
    (await env.DB.prepare("SELECT 1 AS n FROM billing_events WHERE id = ?").bind(id).first("n")) !==
    null;
  if (seen) provenWebhooks.add(id);
  return seen;
}

/** Use the contact fallback for customer-facing copy if the proof cannot be read. */
export async function checkoutAdvertised(
  env: WorkerEnv,
  config = billingConfig(env),
): Promise<boolean> {
  return checkoutEnabled(config) && webhookProven(env, config).catch(() => false);
}
