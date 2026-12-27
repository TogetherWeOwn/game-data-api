import { runInThisContext } from "node:vm";
import { applyD1Migrations, createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { load } from "cheerio/slim";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createAccount, createKey, getAccount, MAX_ACTIVE_KEYS } from "../src/accounts";
import {
  billingConfig,
  createBillingUpgradeSession,
  createCheckoutSession,
  fetchCheckoutSession,
  fetchSubscription,
  formatPrice,
  planAmounts,
  stripeHttp,
  webhookProofId,
} from "../src/billing";
import worker from "../src/index";
import { sha256Hex } from "../src/keys";
import { monthPeriod } from "../src/limiter";
import { bucketCheckKey, bucketOf } from "../src/prices/engine";
import { applyOffers } from "../src/prices/refresh";
import { steamAdapter } from "../src/prices/steam";
import {
  LINKS_PER_DAY,
  LINKS_PER_EMAIL_PER_HOUR,
  LINKS_PER_NETWORK_PER_DAY,
  LINKS_PER_WIDE_NETWORK_PER_DAY,
  clientNetworksOf,
  normalizeEmail,
  pruneSignupTokens,
  recoveryForm,
  signupDelivery,
  TOKEN_RETENTION_MS,
  TOKEN_TTL_MS,
} from "../src/signup";
import type { WorkerEnv } from "../src/env";
import { CONTACT_EMAIL } from "../src/site/html";
import { admin } from "./helpers";
import { quotaCheckout, trackQuotaUpgrade } from "../src/quota-upgrade";
import { resolverFor, type BaseContext } from "../src/routes";

const origin = "https://game-data-api.test";
const realFetch = stripeHttp.fetch;

beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
  await env.DB.prepare(
    "INSERT OR IGNORE INTO billing_events (id, type, received_at) VALUES (?, 'webhook_proof', ?)",
  )
    .bind(
      await webhookProofId({
        secretKey: "sk_test_vitest",
        webhookSecret: "whsec_test_only_secret",
      }),
      new Date().toISOString(),
    )
    .run();
});

beforeEach(async () => {
  await env.DB.prepare("UPDATE signup_tokens SET ip_hash = NULL, net_hash = NULL").run();
});

const noStripe = (async () =>
  Response.json({ error: {} }, { status: 404 })) as unknown as typeof fetch;
beforeEach(() => {
  stripeHttp.fetch = noStripe;
});
afterEach(() => {
  stripeHttp.fetch = realFetch;
  vi.restoreAllMocks();
});

async function call(path: string, init?: RequestInit, overrides: Partial<WorkerEnv> = {}) {
  if (!Object.keys(overrides).length) return exports.default.fetch(`${origin}${path}`, init);
  const ctx = createExecutionContext();
  const response = await worker.fetch(
    new Request(`${origin}${path}`, init),
    { ...env, ...overrides },
    ctx,
  );
  await waitOnExecutionContext(ctx);
  return response;
}

async function formSession(path: string, overrides: Partial<WorkerEnv> = {}) {
  const response = await call(path, undefined, overrides);
  const cookie = (response.headers.get("Set-Cookie") ?? "").split(";")[0];
  const body = await response.text();
  const nonce = /name="nonce" value="([A-Za-z0-9_-]{43})"/.exec(body)?.[1] ?? "";
  expect(cookie).toBe(`__Host-gda_form=${nonce}`);
  return { nonce, cookie, body };
}

function post(
  fields: Record<string, string>,
  session: { nonce: string; cookie: string },
  headers: Record<string, string> = {},
): RequestInit {
  return {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      "CF-Connecting-IP": "203.0.113.9",
      Origin: origin,
      "Sec-Fetch-Site": "same-origin",
      Cookie: session.cookie,
      ...headers,
    },
    body: new URLSearchParams({ nonce: session.nonce, ...fields }).toString(),
  };
}

const uniqueEmail = () => `dev-${crypto.randomUUID().slice(0, 8)}@example.com`;
const signupTokenFromUrl = /^#token=([A-Za-z0-9_-]{43})$/;

let lastBrowser = "";
const browsers = new Map<string, string>();

async function postSignup(
  fields: Record<string, string>,
  overrides: Partial<WorkerEnv> = {},
  headers: Record<string, string> = {},
) {
  const response = await call(
    "/signup",
    post(fields, await formSession("/signup", overrides), headers),
    overrides,
  );
  const browser = /__Host-gda_browser=[A-Za-z0-9_-]{43}/.exec(
    response.headers.get("Set-Cookie") ?? "",
  )?.[0];
  if (browser) lastBrowser = browser;
  return response;
}

async function requestLink(email: string, plan?: string, source?: string): Promise<string> {
  const response = await postSignup({
    email,
    ...(plan ? { plan } : {}),
    ...(source ? { source } : {}),
  });
  expect(response.status).toBe(200);
  const body = load(await response.text());
  const href = body('a[href^="https://game-data-api.test/signup/verify"]').attr("href");
  const match = signupTokenFromUrl.exec(new URL(href!).hash);
  expect(match).not.toBeNull();
  browsers.set(match![1], lastBrowser);
  return match![1];
}

const sent: {
  to: string;
  from: { email: string };
  replyTo?: string;
  subject: string;
  text: string;
}[] = [];
const mailer = {
  send: async (message: (typeof sent)[number]) => (sent.push(message), { messageId: "m1" }),
} as unknown as SendEmail;
const emailDelivery = {
  SIGNUP_DELIVERY: "email" as const,
  SIGNUP_EMAIL: mailer,
  EMAIL_FROM: "no-reply@example.com",
};

function latestSignupLink(): URL {
  return new URL(/https:\/\/game-data-api\.test\/signup\/verify[^\s]+/.exec(sent.at(-1)!.text)![0]);
}

async function emailLink(email: string, plan?: string, source?: string): Promise<string> {
  const response = await postSignup(
    { email, ...(plan ? { plan } : {}), ...(source ? { source } : {}) },
    emailDelivery,
  );
  expect(response.status).toBe(200);
  const token = signupTokenFromUrl.exec(latestSignupLink().hash)![1];
  browsers.set(token, lastBrowser);
  return token;
}

async function redeem(
  token: string,
  headers: Record<string, string> = {},
): Promise<{ status: number; body: string; key: string | null }> {
  const session = await formSession("/signup/verify");
  const browser = browsers.get(token) ?? lastBrowser;
  const response = await call(
    "/signup/verify",
    post({ token }, session, { Cookie: `${session.cookie}; ${browser}`, ...headers }),
  );
  const body = await response.text();
  return {
    status: response.status,
    body,
    key: /data-key="(gda_test_[^"]+)"/.exec(body)?.[1] ?? null,
  };
}

const bearer = (key: string) => ({ headers: { Authorization: `Bearer ${key}` } });
const tokenRow = async (token: string) =>
  env.DB.prepare("SELECT used_at, redemption FROM signup_tokens WHERE token_hash = ?")
    .bind(await sha256Hex(token))
    .first<{ used_at: number | null }>();

const addNudge = (
  accountId: string,
  period: string,
  plan: "free" | "starter",
  threshold: 80 | 100,
) =>
  env.DB.prepare(
    "INSERT INTO quota_upgrade_funnel (account_id, period, plan, threshold) VALUES (?, ?, ?, ?)",
  )
    .bind(accountId, period, plan, threshold)
    .run();

async function quotaFunnel(plan: "free" | "starter", period: string) {
  const response = await admin("/v1/admin/funnel");
  expect(response.status).toBe(200);
  const { quotaUpgrades } = await response.json<{
    quotaUpgrades: {
      period: string;
      plan: string;
      threshold: number;
      nudgesShown: number;
      checkoutStarted: number;
      paid: number;
    }[];
  }>();
  return quotaUpgrades
    .filter((row) => row.period === period && row.plan === plan)
    .map(({ threshold, nudgesShown, checkoutStarted, paid }) => [
      threshold,
      nudgesShown,
      checkoutStarted,
      paid,
    ]);
}

function stripeEvent(type: string, object: object, overrides: Partial<WorkerEnv> = {}) {
  const body = JSON.stringify({
    id: `evt_${crypto.randomUUID()}`,
    livemode: false,
    created: Math.floor(Date.now() / 1000),
    type,
    data: { object },
  });
  return async () =>
    call(
      "/v1/billing/webhook",
      { method: "POST", body, headers: { "Stripe-Signature": await sign(body) } },
      overrides,
    );
}

function paidInvoice(customer: string, item: string, price: string, paid: boolean) {
  return {
    id: "in_upgrade",
    customer,
    livemode: false,
    status: paid ? "paid" : "open",
    amount_due: 2000,
    amount_paid: paid ? 2000 : 0,
    amount_remaining: paid ? 0 : 2000,
    lines: {
      data: [{ amount: 2000, price: { id: price }, subscription_item: item }],
      has_more: false,
    },
  };
}

describe("quota notification email", () => {
  it("only sends to a verified mailbox, once per threshold across independent senders", async () => {
    const verified = uniqueEmail();
    const unverified = uniqueEmail();
    const verifiedKey = (await redeem(await emailLink(verified))).key!;
    const unverifiedKey = (await redeem(await requestLink(unverified))).key!;
    const scope = { ...env, ...emailDelivery } as WorkerEnv;
    for (const [email, key] of [
      [verified, verifiedKey],
      [unverified, unverifiedKey],
    ]) {
      const request = new Request(origin, bearer(key));
      const principal = await resolverFor(scope).authenticate(request, scope.KEY_ENV);
      const send = async (threshold: 80 | 100, period: string) => {
        const ctx = createExecutionContext();
        const c = {
          env: {
            ...scope,
            DB: new Proxy(scope.DB, {
              get: (db, property) => {
                const value = Reflect.get(db, property);
                return typeof value === "function" ? value.bind(db) : value;
              },
            }),
          },
          ctx,
        } as BaseContext;
        trackQuotaUpgrade(c, principal, period, {
          threshold,
          nextPlan: "starter",
          url: `${origin}/pricing?upgrade=starter`,
        });
        await waitOnExecutionContext(ctx);
      };
      await Promise.all([send(80, "2026-11"), send(80, "2026-11")]);
      await Promise.all([send(100, "2026-11"), send(100, "2026-11")]);
      await send(80, "2026-12");
      const messages = sent.filter(
        (message) => message.to === email && message.subject.includes("monthly quota"),
      );
      expect(messages.map((message) => message.subject)).toEqual(
        email === verified
          ? [
              "Game Data API monthly quota at 80%",
              "Game Data API monthly quota at 100%",
              "Game Data API monthly quota at 80%",
            ]
          : [],
      );
      expect(messages.every((message) => message.text.includes("/pricing?upgrade=starter"))).toBe(
        true,
      );
      expect(
        messages.every(
          (message) =>
            message.replyTo === CONTACT_EMAIL &&
            message.text.includes(`Questions: ${CONTACT_EMAIL}`),
        ),
      ).toBe(true);
    }
  });
});

describe("Stripe customer portal", () => {
  const path = "/dashboard/billing";
  const verify = `${path}/verify`;
  const configuration = "bpc_testportal";
  const portalEnv = { ...emailDelivery, STRIPE_PORTAL_CONFIGURATION: configuration };
  const stripeConfiguration = {
    id: configuration,
    active: true,
    livemode: false,
    login_page: { enabled: false },
  };
  const features = {
    customer_update: { enabled: false },
    payment_method_update: { enabled: true },
    subscription_cancel: { enabled: true, mode: "at_period_end", proration_behavior: "none" },
    subscription_update: { enabled: false },
  };

  async function subscriber(plan: "free" | "starter" | "pro" = "pro") {
    const email = uniqueEmail();
    const issued = await redeem(await requestLink(email));
    const accountId = /Account <code>(acct_[a-z2-7]{16})/.exec(issued.body)![1];
    const customer = `cus_${accountId.slice(5)}`;
    const subscription = `sub_${accountId.slice(5)}`;
    await env.DB.prepare(
      "UPDATE accounts SET plan = ?, stripe_customer_id = ?, stripe_subscription_id = ? WHERE id = ?",
    )
      .bind(plan, customer, subscription, accountId)
      .run();
    return { email, key: issued.key!, accountId, customer, subscription };
  }

  async function billingLink(email: string, upgrade = false) {
    const overrides = upgrade ? upgradeEnv : portalEnv;
    const previous = sent.length;
    const fields: Record<string, string> = upgrade ? { email, upgrade: "pro" } : { email };
    const formPath = upgrade ? `${path}?upgrade=pro` : path;
    const response = await call(
      path,
      post(fields, await formSession(formPath, overrides)),
      overrides,
    );
    expect(response.status).toBe(200);
    const browser = /__Host-gda_browser=[A-Za-z0-9_-]{43}/.exec(
      response.headers.get("Set-Cookie") ?? "",
    )?.[0];
    const match =
      sent.length > previous &&
      /\/dashboard\/billing\/verify#token=([^\s]+)/.exec(sent.at(-1)!.text);
    const body = await response.text();
    expect(body).toContain("a billing link is on its way");
    expect(body).not.toContain("#token=");
    return { token: match ? match[1] : null, browser };
  }

  it("binds a single-use emailed link to the current account and browser, then keeps paid access until Stripe ends it", async () => {
    const { email, key, accountId, customer, subscription } = await subscriber();
    expect(await (await call("/dashboard", undefined, portalEnv)).text()).toContain(
      `href="${path}">Manage billing</a>`,
    );
    const { token, browser } = await billingLink(email);
    expect(token).toMatch(new RegExp(`^${accountId}\\.[A-Za-z0-9_-]{43}$`));
    const session = await formSession(verify, portalEnv);
    const redeemInBrowser = (value: string, browserCookie = browser, requestOrigin = origin) =>
      call(
        verify,
        post({ token: value, customer: "cus_other", return_url: "https://example.net" }, session, {
          Cookie: `${session.cookie}; ${browserCookie}`,
          Origin: requestOrigin,
        }),
        portalEnv,
      );

    let status = "active";
    let portalRequests = 0;
    stripeHttp.fetch = async (input, init) => {
      if (String(input).endsWith(`/subscriptions/${subscription}`)) {
        return Response.json({
          customer,
          status,
          livemode: false,
          cancel_at_period_end: true,
          items: { data: [{ price: { id: "price_test_pro" } }] },
        });
      }
      if (String(input).endsWith(`/configurations/${configuration}`))
        return Response.json({ ...stripeConfiguration, features });
      expect(String(input)).toBe("https://api.stripe.com/v1/billing_portal/sessions");
      expect(Object.fromEntries(init?.body as URLSearchParams)).toEqual({
        customer,
        configuration,
        return_url: `${origin}/dashboard`,
      });
      portalRequests++;
      return Response.json({
        customer,
        configuration,
        livemode: false,
        url: "https://billing.stripe.com/p/session?secret=testexample",
      });
    };
    expect((await redeemInBrowser(token!, "__Host-gda_browser=" + "a".repeat(43))).status).toBe(
      400,
    );
    expect((await redeemInBrowser(token!, browser, "https://example.net")).status).toBe(403);
    expect((await redeemInBrowser(await emailLink(email))).status).toBe(400);
    const signupSession = await formSession("/signup/verify", portalEnv);
    expect(
      (
        await call(
          "/signup/verify",
          post({ token: token!.split(".")[1] }, signupSession, {
            Cookie: `${signupSession.cookie}; ${browser}`,
          }),
          portalEnv,
        )
      ).status,
    ).toBe(400);
    expect(portalRequests).toBe(0);

    const confirm = await formSession(verify, portalEnv);
    const redeemOnce = () =>
      call(
        verify,
        post({ token: token!, customer: "cus_other", return_url: "https://example.net" }, confirm, {
          Cookie: `${confirm.cookie}; ${browser}`,
        }),
        portalEnv,
      );
    const replies = await Promise.all([redeemOnce(), redeemOnce()]);
    expect(replies.map((reply) => reply.status).sort()).toEqual([200, 400]);
    const opened = replies.find((reply) => reply.ok)!;
    expect(opened.headers.get("Cache-Control")).toBe("no-store");
    expect(await opened.text()).toContain(
      'href="https://billing.stripe.com/p/session?secret=testexample"',
    );
    expect(portalRequests).toBe(1);

    const deliver = async (type: string) => {
      const body = JSON.stringify({
        id: `evt_${crypto.randomUUID()}`,
        type,
        livemode: false,
        created: Math.floor(Date.now() / 1000),
        data: { object: { id: subscription, customer, status, cancel_at_period_end: true } },
      });
      return call("/v1/billing/webhook", {
        method: "POST",
        body,
        headers: { "Stripe-Signature": await sign(body) },
      });
    };
    const plan = async () => (await (await call("/v1/usage", bearer(key))).json()) as unknown;
    expect((await deliver("customer.subscription.updated")).status).toBe(200);
    expect(await plan()).toMatchObject({ plan: "pro", quota: { limit: 2_000_000 } });
    status = "canceled";
    expect((await deliver("customer.subscription.deleted")).status).toBe(200);
    expect(await plan()).toMatchObject({ quota: { limit: 10_000 } });
    expect(await (await call("/v1/account", bearer(key))).json()).toMatchObject({
      account: { plan: "free", billing: { subscriptionActive: false } },
    });
  });

  it("opens the portal once from the same link after Stripe failures", async () => {
    const { email, customer, subscription } = await subscriber();
    const { token, browser } = await billingLink(email);
    let failing = true;
    stripeHttp.fetch = async (input) => {
      if (failing) return Response.json({ error: {} }, { status: 503 });
      if (String(input).endsWith(`/subscriptions/${subscription}`))
        return Response.json({ customer, status: "active", livemode: false });
      if (String(input).endsWith(`/configurations/${configuration}`))
        return Response.json({ ...stripeConfiguration, features });
      return Response.json({
        customer,
        configuration,
        livemode: false,
        url: "https://billing.stripe.com/p/session?secret=testretry",
      });
    };
    const openLink = async () => {
      const session = await formSession(verify, portalEnv);
      return call(
        verify,
        post({ token: token! }, session, { Cookie: `${session.cookie}; ${browser}` }),
        portalEnv,
      );
    };
    for (let i = 0; i < LINKS_PER_EMAIL_PER_HOUR; i++) {
      const failed = await openLink();
      expect(failed.status).toBe(502);
      expect(await failed.text()).toContain("Open the link in your email again");
    }
    failing = false;
    const opened = await openLink();
    expect(opened.status).toBe(200);
    expect(await opened.text()).toContain("https://billing.stripe.com/p/session?secret=testretry");
    expect((await openLink()).status).toBe(400);
  });

  it("refuses a stale account binding and a portal configuration that allows immediate cancellation", async () => {
    const { email, accountId, customer, subscription } = await subscriber();
    let portalRequests = 0;
    stripeHttp.fetch = async (input) => {
      if (String(input).endsWith(`/subscriptions/${subscription}`))
        return Response.json({ customer, status: "active", livemode: false });
      if (String(input).endsWith(`/configurations/${configuration}`))
        return Response.json({
          ...stripeConfiguration,
          features: {
            ...features,
            subscription_cancel: { enabled: true, mode: "immediately", proration_behavior: "none" },
          },
        });
      portalRequests++;
      return Response.json({});
    };
    const { token, browser } = await billingLink(email);
    const redeemWith = async (overrides: Partial<WorkerEnv> = portalEnv) => {
      const session = await formSession(verify, overrides);
      return call(
        verify,
        post({ token: token! }, session, { Cookie: `${session.cookie}; ${browser}` }),
        overrides,
      );
    };
    expect(
      (await redeemWith({ ...portalEnv, STRIPE_WEBHOOK_SECRET: "whsec_unverified_billing" }))
        .status,
    ).toBe(503);
    await env.DB.prepare("UPDATE accounts SET stripe_subscription_id = 'sub_new' WHERE id = ?")
      .bind(accountId)
      .run();
    expect((await redeemWith()).status).toBe(400);
    await env.DB.prepare("UPDATE accounts SET stripe_subscription_id = ? WHERE id = ?")
      .bind(subscription, accountId)
      .run();
    expect((await redeemWith()).status).toBe(503);
    expect(portalRequests).toBe(0);
    expect((await call(path)).status).toBe(503);
    expect((await call(path, undefined, { ...portalEnv, BILLING: "off" })).status).toBe(503);
  });

  it.each([
    ["terminal subscription", { status: "canceled" }, {}, {}, 409, 0],
    ["different Stripe customer", { customer: "cus_other" }, {}, {}, 409, 0],
    ["separate Stripe login", {}, { login_page: { enabled: true } }, {}, 503, 0],
    [
      "subscription pausing",
      {},
      { features: { ...features, subscription_pause: { enabled: true } } },
      {},
      503,
      0,
    ],
    [
      "unexpected session host",
      {},
      {},
      { url: "https://billing.stripe.com.example.net/p/session" },
      502,
      1,
    ],
  ] as const)(
    "refuses %s",
    async (_case, subscriptionPatch, configPatch, sessionPatch, status, expectedRequests) => {
      const { email, customer, subscription } = await subscriber();
      const { token, browser } = await billingLink(email);
      let portalRequests = 0;
      stripeHttp.fetch = async (input) => {
        if (String(input).endsWith(`/subscriptions/${subscription}`)) {
          return Response.json({
            customer,
            status: "active",
            livemode: false,
            ...subscriptionPatch,
          });
        }
        if (String(input).endsWith(`/configurations/${configuration}`)) {
          return Response.json({ ...stripeConfiguration, features, ...configPatch });
        }
        portalRequests++;
        return Response.json({ customer, configuration, livemode: false, ...sessionPatch });
      };
      const session = await formSession(verify, portalEnv);
      const reply = await call(
        verify,
        post({ token: token! }, session, { Cookie: `${session.cookie}; ${browser}` }),
        portalEnv,
      );
      expect(reply.status).toBe(status);
      expect(portalRequests).toBe(expectedRequests);
      expect(await reply.text()).not.toContain("Continue to Stripe");
    },
  );

  it("answers generically for a free or unknown address and never sends it a billing link", async () => {
    const email = uniqueEmail();
    await redeem(await requestLink(email));
    expect((await billingLink(email)).token).toBeNull();
    expect((await billingLink(uniqueEmail())).token).toBeNull();
  });

  it("explains the available billing flow on pricing and keeps cancellation by email in the terms", async () => {
    expect(await (await call("/pricing")).text()).toContain(
      "to update your payment method, change plans, or cancel your renewal",
    );
    expect(await (await call("/pricing", undefined, portalEnv)).text()).toContain(
      "choose Manage billing and verify your account email",
    );
    expect(await (await call("/terms", undefined, portalEnv)).text()).toContain(
      "You may cancel at any time by emailing",
    );
  });

  const upgradeConfiguration = "bpc_testupgrade";
  const starterPrice = "price_starter";
  const proPrice = "price_pro";
  const upgradeEnv = {
    ...portalEnv,
    STRIPE_UPGRADE_CONFIGURATION: upgradeConfiguration,
    STRIPE_PRICE_STARTER: starterPrice,
    STRIPE_PRICE_PRO: proPrice,
  };
  const upgrade = {
    enabled: true,
    default_allowed_updates: ["price"],
    proration_behavior: "always_invoice",
    products: [{ product: "prod_pro", prices: [proPrice] }],
  };
  const upgradeFeatures = {
    ...features,
    subscription_cancel: { enabled: false },
    subscription_update: upgrade,
  };
  const item = "si_starter";

  function upgradeStripe(
    customer: string,
    subscription: string,
    overrides: {
      features?: object;
      configuration?: object;
      status?: string;
      price?: string;
      beforeOpen?: () => Promise<unknown>;
    } = {},
  ) {
    const opened: Record<string, string>[] = [];
    stripeHttp.fetch = async (input, init) => {
      if (String(input).endsWith(`/subscriptions/${subscription}`)) {
        return Response.json({
          customer,
          status: overrides.status ?? "active",
          livemode: false,
          items: {
            data: [{ id: item, price: { id: overrides.price ?? starterPrice } }],
          },
        });
      }
      const url = new URL(String(input));
      if (url.pathname.endsWith(`/configurations/${upgradeConfiguration}`)) {
        expect(url.searchParams.getAll("expand[]")).toEqual([
          "features.subscription_update.products",
        ]);
        return Response.json({
          ...stripeConfiguration,
          id: upgradeConfiguration,
          ...overrides.configuration,
          features: { ...upgradeFeatures, ...overrides.features },
        });
      }
      expect(String(input)).toBe("https://api.stripe.com/v1/billing_portal/sessions");
      opened.push(Object.fromEntries(init?.body as URLSearchParams));
      await overrides.beforeOpen?.();
      return Response.json({
        customer,
        configuration: upgradeConfiguration,
        livemode: false,
        url: "https://billing.stripe.com/p/session",
      });
    };
    return opened;
  }

  async function redeemBilling(credential: string, browser: string | undefined) {
    const session = await formSession(verify, upgradeEnv);
    return call(
      verify,
      post({ token: credential }, session, { Cookie: `${session.cookie}; ${browser}` }),
      upgradeEnv,
    );
  }

  it("explains an unavailable upgrade or invalid address before requesting a billing link", async () => {
    const previous = sent.length;
    const regular = await formSession(path, portalEnv);
    const unavailable = await call(
      path,
      post({ email: uniqueEmail(), upgrade: "pro" }, regular),
      portalEnv,
    );
    expect(unavailable.status).toBe(503);
    expect(await unavailable.text()).toContain(
      "Online billing management is currently unavailable",
    );
    const upgradeForm = await formSession(`${path}?upgrade=pro`, upgradeEnv);
    const invalid = await call(
      path,
      post({ email: "invalid", upgrade: "pro" }, upgradeForm),
      upgradeEnv,
    );
    expect(invalid.status).toBe(400);
    expect(await invalid.text()).toContain("Enter a valid email address");
    expect(sent).toHaveLength(previous);
  });

  it("binds a Pro upgrade link to its purpose and browser, then counts a settled upgrade once", async () => {
    const { email, accountId, customer, subscription } = await subscriber("starter");
    const period = monthPeriod(Date.now());
    const priorMonth = Date.parse(`${period}-01T00:00:00Z`) - 1;
    const previousPeriod = monthPeriod(priorMonth);
    await addNudge(accountId, previousPeriod, "starter", 80);
    await quotaCheckout(env.DB, accountId, "starter", "pro", subscription, priorMonth).run();
    await addNudge(accountId, period, "starter", 80);
    await addNudge(accountId, period, "starter", 100);
    const report = () => quotaFunnel("starter", period);
    expect(await report()).toEqual([
      [80, 1, 0, 0],
      [100, 1, 0, 0],
    ]);
    const manage = await billingLink(email);
    const link = await billingLink(email, true);
    expect(link.token).toMatch(new RegExp(`^${accountId}\\.[A-Za-z0-9_-]{43}\\.pro$`));
    const opened = upgradeStripe(customer, subscription);
    expect((await redeemBilling(`${manage.token}.pro`, manage.browser)).status).toBe(400);
    expect((await redeemBilling(link.token!.slice(0, -4), link.browser)).status).toBe(400);
    expect((await redeemBilling(link.token!, "__Host-gda_browser=" + "a".repeat(43))).status).toBe(
      400,
    );
    expect(opened).toEqual([]);
    const response = await redeemBilling(link.token!, link.browser);
    expect(response.status).toBe(200);
    expect(await response.text()).toContain("Review your Pro upgrade");
    expect(opened).toEqual([
      {
        customer,
        configuration: upgradeConfiguration,
        return_url: `${origin}/dashboard`,
        "flow_data[type]": "subscription_update_confirm",
        "flow_data[subscription_update_confirm][subscription]": subscription,
        "flow_data[subscription_update_confirm][items][0][id]": item,
        "flow_data[subscription_update_confirm][items][0][price]": proPrice,
      },
    ]);
    expect((await redeemBilling(link.token!, link.browser)).status).toBe(400);
    expect(await report()).toEqual([
      [80, 1, 0, 0],
      [100, 1, 1, 0],
    ]);

    let paid = false;
    stripeHttp.fetch = async (input) =>
      String(input).endsWith("/invoices/in_upgrade")
        ? Response.json(paidInvoice(customer, item, proPrice, paid))
        : Response.json({
            customer,
            status: "active",
            livemode: false,
            latest_invoice: "in_upgrade",
            items: { data: [{ id: item, price: { id: proPrice } }] },
          });
    expect(
      await (
        await stripeEvent("customer.subscription.updated", { id: subscription }, upgradeEnv)()
      ).json(),
    ).toMatchObject({ received: true });
    expect((await getAccount(env.DB, accountId))?.plan).toBe("starter");
    expect(await report()).toEqual([
      [80, 1, 0, 0],
      [100, 1, 1, 0],
    ]);
    paid = true;
    const deliver = stripeEvent("invoice.paid", { subscription }, upgradeEnv);
    expect(await (await deliver()).json()).toEqual({ received: true, applied: true });
    expect((await getAccount(env.DB, accountId))?.plan).toBe("pro");
    expect((await deliver()).status).toBe(200);
    expect(await report()).toEqual([
      [80, 1, 0, 0],
      [100, 1, 1, 1],
    ]);
    expect(await quotaFunnel("starter", previousPeriod)).toEqual([[80, 1, 1, 0]]);
  });

  it.each(["free", "pro"] as const)(
    "does not send a Pro upgrade link to a %s subscriber",
    async (plan) => {
      const { email } = await subscriber(plan);
      expect((await billingLink(email, true)).token).toBeNull();
    },
  );

  it("refuses a Pro upgrade link when the account plan changes during the Stripe request", async () => {
    const { email, accountId, customer, subscription } = await subscriber("starter");
    const link = await billingLink(email, true);
    await addNudge(accountId, monthPeriod(Date.now()), "starter", 80);
    upgradeStripe(customer, subscription, {
      beforeOpen: () =>
        env.DB.prepare("UPDATE accounts SET plan = 'pro' WHERE id = ?").bind(accountId).run(),
    });
    expect((await redeemBilling(link.token!, link.browser)).status).toBe(400);
    expect(
      await env.DB.prepare("SELECT checkout_ref FROM quota_upgrade_funnel WHERE account_id = ?")
        .bind(accountId)
        .first(),
    ).toEqual({ checkout_ref: null });
  });

  it.each([
    ["cancellation", { features: { subscription_cancel: { enabled: true } } }, 503],
    ["customer updates", { features: { customer_update: { enabled: true } } }, 503],
    ["subscription pausing", { features: { subscription_pause: { enabled: true } } }, 503],
    [
      "missing allowed products",
      { features: { subscription_update: { ...upgrade, products: undefined } } },
      503,
    ],
    [
      "a second product",
      {
        features: {
          subscription_update: { ...upgrade, products: [...upgrade.products, ...upgrade.products] },
        },
      },
      503,
    ],
    [
      "a second price",
      {
        features: {
          subscription_update: { ...upgrade, products: [{ prices: [proPrice, starterPrice] }] },
        },
      },
      503,
    ],
    [
      "the wrong price",
      { features: { subscription_update: { ...upgrade, products: [{ prices: [starterPrice] }] } } },
      503,
    ],
    [
      "quantity changes",
      {
        features: {
          subscription_update: { ...upgrade, default_allowed_updates: ["price", "quantity"] },
        },
      },
      503,
    ],
    [
      "deferred proration",
      {
        features: { subscription_update: { ...upgrade, proration_behavior: "create_prorations" } },
      },
      503,
    ],
    ["a separate login page", { configuration: { login_page: { enabled: true } } }, 503],
    ["a live configuration", { configuration: { livemode: true } }, 503],
    ["an inactive subscription", { status: "past_due" }, 409],
    ["a non-Starter subscription", { price: proPrice }, 409],
  ] as const)("keeps the upgrade portal closed for %s", async (_case, overrides, status) => {
    const opened = upgradeStripe("cus_mock", "sub_mock", overrides);
    await expect(
      createBillingUpgradeSession(
        billingConfig({ ...env, ...upgradeEnv }),
        "cus_mock",
        "sub_mock",
        `${origin}/dashboard`,
      ),
    ).rejects.toMatchObject({ status });
    expect(opened).toEqual([]);
  });
});

describe("signup pages", () => {
  it("keeps the beacon and its request ID on a sign-in error page", async () => {
    const ray = "1234567890abcdef-DFW";
    const response = await call(
      "/signup/verify",
      { method: "POST", headers: { "CF-Ray": ray } },
      { CF_WEB_ANALYTICS_TOKEN: "ab".repeat(16) },
    );
    expect(response.status).toBe(415);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(response.headers.get("X-Request-Id")).toBe(ray);
    const body = await response.text();
    expect(body).toContain(`<p>Request ID <code>${ray}</code></p>`);
    expect(body).toContain("data-cf-beacon=");
  });

  it("keeps the beacon on the uncached page that issues a key", async () => {
    const token = await requestLink(uniqueEmail());
    const session = await formSession("/signup/verify");
    const response = await call(
      "/signup/verify",
      post({ token }, session, { Cookie: `${session.cookie}; ${browsers.get(token)}` }),
      { CF_WEB_ANALYTICS_TOKEN: "ab".repeat(16) },
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    const body = await response.text();
    expect(body).toContain('data-key="gda_test_');
    expect(body).toContain("data-cf-beacon=");
  });

  it("serves the signup form with a bound nonce, keeps a chosen paid plan and ignores an unknown one", async () => {
    const response = await call("/signup?plan=pro");
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(response.headers.get("Set-Cookie")).toMatch(
      /^__Host-gda_form=[A-Za-z0-9_-]{43}; Path=\/; Secure; HttpOnly; SameSite=Strict/,
    );
    const body = await response.text();
    expect(body).toContain('<form class="stack" method="post" action="/signup">');
    expect(body).toContain('<input type="hidden" name="plan" value="pro">');
    expect(await (await call("/signup?plan=internal")).text()).not.toContain('name="plan"');
  });

  it("shows signup as closed and refuses posts where no delivery is configured", async () => {
    const closed = await call("/signup", undefined, { SIGNUP_DELIVERY: undefined });
    expect(await closed.text()).toContain("not open on this deployment");
    const nonce = "A".repeat(43);
    const posted = await call(
      "/signup",
      post({ email: uniqueEmail() }, { nonce, cookie: `__Host-gda_form=${nonce}` }),
      { SIGNUP_DELIVERY: undefined },
    );
    expect(posted.status).toBe(503);
    expect(
      await (await call("/pricing", undefined, { SIGNUP_DELIVERY: undefined })).text(),
    ).toContain("Contact us for pricing");
  });

  it("refuses cross-site and nonce-less form posts", async () => {
    const session = await formSession("/signup");
    const email = uniqueEmail();
    const attacks: Record<string, string>[] = [
      { Origin: "https://evil.example" },
      { "Sec-Fetch-Site": "cross-site" },
      { Cookie: "" },
      { Cookie: "__Host-gda_form=" + "B".repeat(43) },
    ];
    for (const headers of attacks) {
      const response = await call("/signup", post({ email }, session, headers));
      expect(response.status).toBe(403);
      expect(await response.text()).toContain("This form has expired");
    }
    expect((await call("/signup", post({ email, nonce: "short" }, session))).status).toBe(403);
    const verify = await redeem(await requestLink(uniqueEmail()), {
      Origin: "https://evil.example",
    });
    expect(verify.status).toBe(403);
  });

  it("rejects bad emails and non-form bodies with a page", async () => {
    const bad = await postSignup({ email: "not an email<script>" });
    expect(bad.status).toBe(400);
    expect(bad.headers.get("Set-Cookie")).toMatch(/^__Host-gda_form=/);
    const body = await bad.text();
    expect(body).toContain("Enter a valid email address.");
    expect(body).toContain('value="not an email&lt;script&gt;"');
    const json = await call("/signup", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    expect(json.status).toBe(415);
    expect(json.headers.get("Content-Type")).toBe("text/html; charset=utf-8");
  });

  it("answers oversized forms, missing fields and database failures sensibly", async () => {
    const big = await postSignup({ email: "a".repeat(5000) });
    expect(big.status).toBe(413);
    expect(await big.text()).toContain("Something went wrong");
    expect((await postSignup({})).status).toBe(400);
    const broken = await postSignup({ email: uniqueEmail() }, { DB: env.UNMIGRATED_DB });
    expect(broken.status).toBe(500);
    expect(await broken.json()).toMatchObject({ error: { code: "internal_error" } });
  });

  it("keeps the token out of the request: the confirm page reads it from the fragment", async () => {
    const confirm = await call("/signup/verify");
    expect(confirm.status).toBe(200);
    const body = await confirm.text();
    expect(body).toContain('<script type="module" src="/assets/signup.js"></script>');
    expect(body).toContain('<input type="hidden" name="token" id="token">');
    expect(body).toContain('id="confirm-button" disabled');
    const script = await (await call("/assets/signup.js")).text();
    expect(script).toContain("location.hash");
    expect(script).toContain("history.replaceState");
    expect((await redeem("short")).status).toBe(400);
    expect((await redeem("A".repeat(43))).status).toBe(400);
  });

  it("serves the dashboard and its script; the key field is never submitted", async () => {
    const page = await call("/dashboard");
    expect(page.headers.get("Cache-Control")).toBe("no-store");
    const body = await page.text();
    expect(body).toContain('<script type="module" src="/assets/dashboard.js"></script>');
    expect(body).toContain(
      "When the lease settles with 5 unused, 3 move into requests used and 5 become available again.",
    );
    expect(body).toContain('href="/docs#get-v1-usage"');
    expect(body).toContain('data-checkout="business"');
    expect(body).toContain('<p id="limit-upgrade" class="notice" hidden>');
    expect(body).toContain("at zero data quota");
    expect(body).toContain("120 requests per minute across all keys");
    expect(body).toContain('<input id="key" type="password"');
    expect(body).not.toMatch(/name="key"/);
    expect(body).toContain('id="key-submit" disabled');
    expect(body).toContain('id="first-price" aria-labelledby="first-price-title" hidden');
    expect(body).toContain('id="price-result" role="status"');
    const closed = await (
      await call("/dashboard", undefined, { STRIPE_WEBHOOK_SECRET: undefined })
    ).text();
    expect(closed).toContain("Paid plans are not open for checkout here.");
    const script = await call("/assets/dashboard.js");
    expect(script.headers.get("Content-Type")).toBe("text/javascript; charset=utf-8");
    const source = await script.text();
    expect(source).toContain("sessionStorage");
    expect(source).toContain("generation++");
    expect(source).not.toContain("innerHTML");
    expect(source).toContain("error.code = data.error && data.error.code;");
    expect(source).toContain('error.requestId = response.headers.get("X-Request-Id");');
    expect(source).toContain("const message = withRequestId(error.message, error.requestId);");
    expect(source).toContain('alert(message + (error.help ? "\\n" + error.help : ""));');
  });
});

function dashboardTab(
  script: string,
  fetcher: (path: string, init?: RequestInit) => Promise<Response>,
  {
    key,
    hasOpener = false,
    issuedKey,
    search = "",
    checkoutPlan,
    plans = [],
    onDelay,
  }: {
    key?: string;
    hasOpener?: boolean;
    issuedKey?: string;
    search?: string;
    checkoutPlan?: string;
    plans?: string[];
    onDelay?: (delay: number) => void;
  } = {},
) {
  class Element {
    dataset: Record<string, string> = {};
    href = "";
    hidden = false;
    disabled = false;
    textContent = "";
    value = "";
    events = new Map<string, () => unknown>();
    addEventListener(name: string, callback: () => unknown) {
      this.events.set(name, callback);
    }
    children: (Element | string)[] = [];
    append(...children: (Element | string)[]) {
      this.children.push(...children);
    }
    replaceChildren(...children: Element[]) {
      this.children = children;
    }
  }
  const elements = new Map<string, Element>();
  const get = (id: string) => {
    if (!elements.has(id)) elements.set(id, new Element());
    return elements.get(id)!;
  };
  get("first-price").hidden = true;
  get("app").hidden = true;
  get("checkout-return").hidden = true;
  const storage = new Map(key ? [["gda.key", key]] : []);
  if (checkoutPlan) storage.set("gda.checkoutPlan", checkoutPlan);
  const sessionStorage = {
    getItem: (id: string) => storage.get(id) ?? null,
    setItem: (id: string, value: string) => storage.set(id, value),
    removeItem: (id: string) => storage.delete(id),
  };
  if (issuedKey) get("issued-key").dataset.key = issuedKey;
  const choices = plans.map((plan) => {
    const choice = get(plan);
    choice.dataset.checkout = plan;
    choice.textContent = plan[0].toUpperCase() + plan.slice(1);
    return choice;
  });
  const document = {
    getElementById: (id: string) => (issuedKey && id === "key-form" ? null : get(id)),
    querySelector: (selector: string) =>
      choices.find((choice) => selector === `[data-checkout="${choice.dataset.checkout}"]`),
    querySelectorAll: (selector: string) => (selector.startsWith("[data-checkout]") ? choices : []),
    createElement: () => new Element(),
  };
  const window = { opener: hasOpener ? {} : null };
  const location = {
    origin,
    search,
    href: "",
    assign(url: string) {
      this.href = url;
    },
  };
  const evaluate = runInThisContext(
    "(document, window, sessionStorage, fetch, location, confirm, CSS, setTimeout) => {\n" +
      script +
      "\n}",
  ) as (
    doc: typeof document,
    win: typeof window,
    storage: typeof sessionStorage,
    fetch: typeof fetcher,
    target: typeof location,
    confirm: () => boolean,
    css: { escape: (value: string) => string },
    timer: (callback: () => void, delay: number) => void,
  ) => void;
  evaluate(
    document,
    window,
    sessionStorage,
    fetcher,
    location,
    () => true,
    { escape: String },
    (callback, delay) => {
      onDelay?.(delay);
      queueMicrotask(callback);
    },
  );
  return {
    get,
    storage,
    window,
    location,
    click: (id: string) => get(id).events.get("click")!(),
    signIn: (newKey: string) => {
      get("key").value = newKey;
      const submit = get("key-form").events.get("submit") as (event: {
        preventDefault(): void;
      }) => void;
      submit({ preventDefault() {} });
    },
  };
}

describe("dashboard Checkout return", () => {
  const success = "?checkout=success";
  const account = (plan: string) =>
    Response.json({
      account: {
        plan,
        status: "active",
        limits: {},
        billing: { subscriptionActive: plan !== "free" },
      },
    });
  const details = (path: string) => {
    if (path === "/v1/keys") return Response.json({ data: [] });
    expect(path).toBe("/v1/usage");
    return Response.json({ plan: "free", quota: { used: 1, limit: 1, remaining: 0 } });
  };
  const script = async () => (await call("/assets/dashboard.js")).text();

  it.each([false, true])(
    "confirms Starter from the account with the original key (delayed: %s)",
    async (delayed) => {
      const settled = Promise.withResolvers<Response>();
      const requests: string[] = [];
      const delays: number[] = [];
      const tab = dashboardTab(
        await script(),
        async (path, init) => {
          expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer original-key");
          requests.push(path);
          if (delayed && path === "/v1/usage" && delays.length === 0) {
            return Response.json(
              { error: { message: "Usage temporarily unavailable" } },
              { status: 503 },
            );
          }
          if (path !== "/v1/account") return details(path);
          if (!delayed) return account("starter");
          return delays.length < 2 ? account("free") : settled.promise;
        },
        {
          key: "original-key",
          search: success,
          checkoutPlan: "starter",
          onDelay: (delay) => delays.push(delay),
        },
      );
      expect(tab.get("checkout-status").textContent).toBe("Checking whether Starter is active…");
      if (delayed) {
        await expect.poll(() => delays).toEqual([2000, 4000]);
        expect(tab.get("checkout-status").textContent).toBe(
          "Starter is pending. Current plan: Free.",
        );
        expect(tab.get("status").textContent).toBe("");
        settled.resolve(account("starter"));
      }
      await expect
        .poll(() => tab.get("checkout-status").textContent)
        .toBe("Starter is active. Keep using your existing API key.");
      expect(tab.get("account").children[5]).toMatchObject({ textContent: "Starter" });
      expect(tab.get("checkout-check-again").hidden).toBe(true);
      expect(requests.filter((path) => path === "/v1/account")).toHaveLength(delayed ? 3 : 1);
      expect(tab.storage.has("gda.checkoutPlan")).toBe(false);
    },
  );

  it.each(["other plan", "read failure"])(
    "stops automatic checking and offers recovery after %s",
    async (scenario) => {
      const delays: number[] = [];
      const tab = dashboardTab(
        await script(),
        async (path) => {
          if (path !== "/v1/account") return details(path);
          return scenario === "other plan"
            ? account("pro")
            : Response.json({}, { status: 503, headers: { "X-Request-Id": "account-check" } });
        },
        {
          key: "original-key",
          search: success,
          checkoutPlan: "starter",
          onDelay: (delay) => delays.push(delay),
        },
      );
      await expect.poll(() => tab.get("checkout-check-again").hidden).toBe(false);
      expect(delays).toEqual([2000, 4000, 8000, 16000]);
      expect(tab.get("checkout-status").textContent).toBe(
        scenario === "other plan"
          ? "Starter is pending. Current plan: Pro."
          : "We couldn't check your plan. Please try again. (Request ID account-check)",
      );
      expect(tab.storage.get("gda.checkoutPlan")).toBe("starter");
    },
  );

  it.each(["free", "starter"])(
    "shows only the current %s plan on a direct success visit",
    async (plan) => {
      const tab = dashboardTab(
        await script(),
        async (path) => (path === "/v1/account" ? account(plan) : details(path)),
        {
          key: "original-key",
          search: success,
          onDelay: () => {
            throw new Error("Unexpected retry");
          },
        },
      );
      await expect.poll(() => tab.get("checkout-check-again").hidden).toBe(false);
      expect(tab.get("checkout-status").textContent).toBe(
        "Current plan: " + (plan === "free" ? "Free" : "Starter") + ".",
      );
    },
  );

  it("cancels the return check and clears the target on cancel", async () => {
    const tab = dashboardTab(
      await script(),
      async (path) => (path === "/v1/account" ? account("free") : details(path)),
      {
        key: "original-key",
        search: "?checkout=cancel",
        checkoutPlan: "starter",
      },
    );
    await expect
      .poll(() => tab.get("status").textContent)
      .toBe("You can resume Checkout or choose a different plan.");
    expect(tab.get("checkout-return").hidden).toBe(true);
    expect(tab.storage.has("gda.checkoutPlan")).toBe(false);
  });

  it("drops an account response after the key is forgotten", async () => {
    const read = Promise.withResolvers<Response>();
    const requests: string[] = [];
    const tab = dashboardTab(
      await script(),
      (path) => {
        requests.push(path);
        return read.promise;
      },
      { key: "original-key", search: success, checkoutPlan: "starter" },
    );
    expect(requests).toEqual(["/v1/account"]);
    tab.click("signout");
    const response = account("starter");
    const payload = await response.json();
    const consumed = Promise.withResolvers<void>();
    response.json = async () => {
      consumed.resolve();
      return payload;
    };
    read.resolve(response);
    await consumed.promise;
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect(requests).toEqual(["/v1/account"]);
    expect(tab.get("checkout-return").hidden).toBe(true);
    expect(tab.get("checkout-status").textContent).toBe("");
    expect(tab.storage.size).toBe(0);
  });
});

describe("dashboard first price", () => {
  const pricePath = "/v1/prices/steam?region=us&limit=1";
  const price = (items: unknown[]) => Response.json({ store: "steam", region: "us", items });
  const readScript = async () => (await call("/assets/dashboard.js")).text();

  it("uses one quota unit and activates a new Free signup only after an explicit price check", async () => {
    const { key } = await redeem(await requestLink(uniqueEmail()));
    expect(key).toBeTruthy();
    const priceId = "10";
    await applyOffers(env, steamAdapter, {
      region: "us",
      checkKey: bucketCheckKey(bucketOf(priceId)),
      fetchedAt: Date.now(),
      bodyHash: "dashboard-fixture",
      rawResponses: [],
      unconfirmedIds: [],
      offers: [
        {
          productId: priceId,
          status: "priced",
          currency: "USD",
          initialMinor: 999,
          finalMinor: 999,
          discountPercent: 0,
        },
      ],
    });
    async function firstCalls() {
      const { data } = await (
        await admin("/v1/admin/funnel")
      ).json<{ data: { firstCalls: number }[] }>();
      return data.reduce((sum, day) => sum + day.firstCalls, 0);
    }
    const baseline = await firstCalls();
    const requests: string[] = [];
    let before: number | undefined;
    let after: number | undefined;
    const tab = dashboardTab(
      await readScript(),
      async (path, init) => {
        requests.push(path);
        expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer " + key);
        const response = await call(path, {
          method: init?.method,
          headers: init?.headers,
          body: init?.body,
        });
        const quota = response.headers.get("X-Quota-Remaining");
        if (path === pricePath) {
          expect(quota).not.toBeNull();
          after = Number(quota);
        } else {
          expect(quota).toBeNull();
        }
        if (path === "/v1/usage") {
          const { quota: usage } = await response.clone().json<{ quota: { remaining: number } }>();
          before = usage.remaining;
        }
        return response;
      },
      { key: key! },
    );
    await expect.poll(() => tab.get("keys").children.length).toBe(1);
    expect(tab.get("status").textContent).toBe("");
    expect(tab.get("first-price").hidden).toBe(false);
    expect(requests).toEqual(["/v1/usage", "/v1/account", "/v1/keys"]);
    expect(await firstCalls()).toBe(baseline);
    expect(before).toBeGreaterThan(0);

    const check = tab.click("check-price");
    await tab.click("check-price");
    await check;
    expect(requests.slice(3)).toEqual([pricePath]);
    expect(after).toBe(before! - 1);
    expect(tab.get("price-result").textContent).toMatch(
      /Steam US product 10 costs USD\s9\.99\. Last checked /,
    );
    await expect.poll(firstCalls).toBe(baseline + 1);

    await tab.click("check-price");
    expect(after).toBe(before! - 2);
    expect(await firstCalls()).toBe(baseline + 1);
  });

  it("shows the Starter upgrade and keeps key controls available at zero data quota", async () => {
    const { key } = await createAccount(env.DB, "test", {
      name: "Quota dashboard",
      email: uniqueEmail(),
      plan: "free",
      rpmOverride: null,
      quotaOverride: 1,
    });
    const data = await call(pricePath, { headers: { Authorization: "Bearer " + key.plaintext } });
    expect(data.status).toBe(200);
    expect(data.headers.get("X-Quota-Remaining")).toBe("0");

    const tab = dashboardTab(
      await readScript(),
      (path, init) =>
        call(path, {
          method: init?.method,
          headers: init?.headers,
          body: init?.body,
        }),
      { key: key.plaintext },
    );
    await expect
      .poll(() => ({
        keys: tab.get("keys").children.length,
        status: tab.get("status").textContent,
      }))
      .toEqual({ keys: 1, status: "" });
    expect(tab.get("limit-upgrade").hidden).toBe(false);
    expect(tab.get("limit-upgrade-message").textContent).toBe(
      "You've reached this month's request quota.",
    );
    expect(tab.get("limit-upgrade-link").textContent).toBe("See Starter pricing");
    expect(tab.get("limit-upgrade-link").href).toBe(
      origin + "/pricing?upgrade=starter#plan-starter",
    );
    expect(tab.get("keys").children[0]).toMatchObject({
      children: expect.arrayContaining([
        expect.objectContaining({
          children: expect.arrayContaining([
            expect.objectContaining({ textContent: "Rotate" }),
            expect.objectContaining({ textContent: "Revoke" }),
          ]),
        }),
      ]),
    });

    const returning = dashboardTab(
      await readScript(),
      async (path, init) => {
        const response = await call(path, { headers: init?.headers });
        expect(response.status).toBe(200);
        expect(response.headers.has("X-Quota-Remaining")).toBe(false);
        return response;
      },
      { key: key.plaintext, search: "?checkout=success", checkoutPlan: "starter" },
    );
    await expect.poll(() => returning.get("checkout-check-again").hidden).toBe(false);
    expect(returning.get("checkout-status").textContent).toBe(
      "Starter is pending. Current plan: Free.",
    );
  });

  it.each([false, true])(
    "uses only the current tab key and drops old completions (network error: %s)",
    async (networkError) => {
      const script = await readScript();
      const response = Promise.withResolvers<Response>();
      const keys: string[] = [];
      const fetcher = async (path: string, init?: RequestInit) => {
        if (path === pricePath) {
          keys.push(new Headers(init?.headers).get("Authorization")!);
          expect(init?.mode).toBe("same-origin");
          expect(init?.redirect).toBe("error");
          return keys.length === 1 ? response.promise : price([]);
        }
        if (path === "/v1/usage")
          return Response.json({
            plan: "free",
            quota: { used: 0, limit: 10000, remaining: 10000 },
          });
        if (path === "/v1/keys") return Response.json({ data: [] });
        return Response.json({ account: { plan: "free", limits: {}, billing: {} } });
      };
      const first = dashboardTab(script, fetcher, { key: "tab-one-key" });
      const second = dashboardTab(script, fetcher, { key: "tab-one-key", hasOpener: true });
      expect(second.storage.size).toBe(0);
      expect(second.window.opener).toBeNull();
      second.get("first-price").hidden = false;
      await second.click("check-price");
      expect(keys).toEqual([]);
      await expect.poll(() => first.get("first-price").hidden).toBe(false);

      const old = first.click("check-price");
      first.click("signout");
      expect(first.storage.size).toBe(0);
      expect(first.get("price-result").textContent).toBe("");
      first.signIn("replacement-key");
      second.signIn("tab-two-key");
      await expect
        .poll(() => first.get("first-price").hidden || second.get("first-price").hidden)
        .toBe(false);
      await second.click("check-price");
      await first.click("check-price");
      if (networkError) response.reject(new Error("old network error"));
      else response.resolve(price([{ status: "stale" }]));
      await old;
      expect(keys).toEqual(["Bearer tab-one-key", "Bearer tab-two-key", "Bearer replacement-key"]);
      for (const tab of [first, second])
        expect(tab.get("price-result").textContent).toBe(
          "Your key worked. No Steam US price was returned.",
        );
      expect(first.storage.get("gda.key")).toBe("replacement-key");
      expect(second.storage.get("gda.key")).toBe("tab-two-key");
    },
  );

  it("keeps a freshly issued signup key when the tab has an opener", async () => {
    const tab = dashboardTab(
      await readScript(),
      async () => {
        throw new Error("Unexpected request");
      },
      {
        key: "opener-key",
        hasOpener: true,
        issuedKey: "freshly-issued-key",
      },
    );
    expect(tab.window.opener).toBeNull();
    expect([...tab.storage]).toEqual([["gda.key", "freshly-issued-key"]]);
  });

  it("reports a dashboard reload failure after rotating the current key", async () => {
    const tab = dashboardTab(
      await readScript(),
      async (path, init) => {
        const newKey = new Headers(init?.headers).get("Authorization") === "Bearer rotated-key";
        if (path === "/v1/usage")
          return newKey
            ? Response.json(
                { error: { message: "Usage temporarily unavailable" } },
                { status: 503 },
              )
            : Response.json({ plan: "free", quota: { used: 0, limit: 10000, remaining: 10000 } });
        if (path === "/v1/keys/current/rotate")
          return Response.json({ key: { secret: "rotated-key" } });
        if (path === "/v1/keys")
          return Response.json({ data: [{ id: "current", status: "active" }] });
        return Response.json({
          keyId: "current",
          account: { plan: "free", limits: {}, billing: {} },
        });
      },
      { key: "original-key" },
    );
    await expect.poll(() => tab.get("keys").children.length).toBe(1);
    const [row] = tab.get("keys").children;
    if (typeof row === "string") throw new Error("Expected a key row");
    const actions = row.children.at(-1);
    if (!actions || typeof actions === "string") throw new Error("Expected key actions");
    const [rotate] = actions.children;
    if (typeof rotate === "string") throw new Error("Expected a rotate button");
    await rotate.events.get("click")!();
    expect(tab.get("status").textContent).toBe("Usage temporarily unavailable");
    expect(tab.storage.get("gda.key")).toBe("rotated-key");
  });

  it("revokes a rotated key from the dashboard before its grace period ends", async () => {
    const old = (await redeem(await requestLink(uniqueEmail()))).key!;
    // The Workers runtime refuses the browser-only fetch options the page also sets.
    const fetcher = (path: string, { method, headers, body }: RequestInit = {}) =>
      call(path, { method, headers, body });
    const tab = dashboardTab(await readScript(), fetcher, { key: old });
    const rows = () =>
      tab.get("keys").children.map((row) => {
        if (typeof row === "string") throw new Error("Expected a key row");
        const cells = row.children.filter((cell) => typeof cell !== "string");
        const buttons = cells.at(-1)!.children.filter((child) => typeof child !== "string");
        return {
          status: cells[2].textContent,
          labels: buttons.map((item) => item.textContent),
          press: (label: string) =>
            buttons.find((item) => item.textContent === label)!.events.get("click")!(),
        };
      });
    await expect.poll(() => rows().length).toBe(1);
    await rows()[0].press("Rotate");
    const inGrace = () => rows().find(({ status }) => status.startsWith("active until "));
    expect(inGrace()?.labels).toEqual(["Revoke"]);
    expect((await call("/v1/account", bearer(old))).status).toBe(200);

    await inGrace()!.press("Revoke");
    expect((await call("/v1/account", bearer(old))).status).toBe(401);
    expect((await call("/v1/account", bearer(tab.storage.get("gda.key")!))).status).toBe(200);
    expect(rows().map(({ status, labels }) => [status, labels])).toEqual([
      ["active", ["Rotate", "Revoke"]],
      ["revoked", []],
    ]);
  });

  it("shows stale data and rate or quota denials with no retries", async () => {
    const limited = (code: string, message: string) =>
      Response.json(
        { error: { code, message } },
        { status: 429, headers: { "X-Request-Id": "price-check" } },
      );
    const results = [
      price([{ status: "stale", price: null, checkedAt: "2026-12-01T04:05:06Z" }]),
      limited("rate_limited", "Rate limit reached. Retry after 12 seconds."),
      limited("quota_exceeded", "This month's quota is used up."),
    ];
    const tab = dashboardTab(
      await readScript(),
      async (path) => {
        if (path === pricePath) return results.shift()!;
        return path === "/v1/usage"
          ? Response.json({ plan: "free", quota: { used: 0, limit: 10000, remaining: 10000 } })
          : limited("rate_limited", "Rate limit reached");
      },
      { key: "tab-key" },
    );
    await expect.poll(() => tab.get("first-price").hidden).toBe(false);
    await tab.click("check-price");
    expect(tab.get("price-result").textContent).toMatch(
      /^Your key worked\. The Steam US price is stale\. Last checked /,
    );
    await tab.click("check-price");
    expect(tab.get("price-result").textContent).toBe(
      "Rate limit reached. Retry after 12 seconds. (Request ID price-check)",
    );
    await tab.click("check-price");
    expect(tab.get("price-result").textContent).toBe(
      "This month's quota is used up. (Request ID price-check)",
    );
    expect(results).toHaveLength(0);
  });
});

describe("signup and sign-in", () => {
  it("creates a free account with a working key from a confirmed link, once", async () => {
    const email = uniqueEmail();
    const token = await requestLink(email);
    const first = await redeem(token);
    expect(first.status).toBe(200);
    expect(first.body).toContain("Your account is ready");
    expect(first.key).not.toBeNull();
    expect(first.body).toContain('curl --fail-with-body -H "Authorization: Bearer $GDA_KEY"');
    expect(first.body).toContain(`${origin}/v1/prices/steam?region=us&amp;limit=1`);

    const account = await call("/v1/account", bearer(first.key!));
    expect(account.status).toBe(200);
    expect(await account.json()).toMatchObject({
      account: { email, plan: "free", status: "active" },
    });

    const again = await redeem(token);
    expect(again.status).toBe(400);
    expect(again.body).toContain("expired or was already used");
  });

  it("signs an existing account in with an emailed link, on the same account", async () => {
    const email = uniqueEmail();
    const first = await redeem(await requestLink(email));
    const second = await redeem(await emailLink(email, "pro"));
    expect(second.body).toContain("You&#39;re signed in");
    expect(second.body).toContain('href="/dashboard?plan=pro"');
    const a = (await (await call("/v1/account", bearer(first.key!))).json()) as {
      account: { id: string };
    };
    const b = (await (await call("/v1/account", bearer(second.key!))).json()) as {
      account: { id: string };
    };
    expect(b.account.id).toBe(a.account.id);
  });

  it("never signs in to an existing account with an on-page (test) link", async () => {
    const email = uniqueEmail();
    expect((await redeem(await requestLink(email))).status).toBe(200);
    const token = await requestLink(email);
    const refused = await redeem(token);
    expect(refused.status).toBe(403);
    expect(refused.body).toContain("links only create new accounts");
    expect((await tokenRow(token))?.used_at).toBeNull();
  });

  it("signs in only to the one account with exactly that address", async () => {
    const stored = `Mixed-${crypto.randomUUID().slice(0, 6)}@example.com`;
    expect((await redeem(await requestLink(stored))).status).toBe(200);
    const other = await redeem(await emailLink(stored.toLowerCase()));
    expect(other.status).toBe(403);
    expect(other.body).toContain("different spelling");

    const shared = uniqueEmail();
    const now = new Date().toISOString();
    for (const suffix of ["c", "d"]) {
      await env.DB.prepare(
        "INSERT INTO accounts (id, name, email, plan, status, created_at, updated_at) VALUES (?, 'dup', ?, 'free', 'active', ?, ?)",
      )
        .bind(
          `acct_${crypto
            .randomUUID()
            .replace(/[^a-z]/g, "")
            .padEnd(15, "q")
            .slice(0, 15)}${suffix}`,
          shared,
          now,
          now,
        )
        .run();
    }
    const ambiguous = await redeem(await emailLink(shared));
    expect(ambiguous.status).toBe(409);
    expect(ambiguous.key).toBeNull();
  });

  it("refuses expired links, internal accounts and suspended accounts", async () => {
    const expired = await requestLink(uniqueEmail());
    await env.DB.prepare("UPDATE signup_tokens SET expires_at = ? WHERE token_hash = ?")
      .bind(Date.now() - 1, await sha256Hex(expired))
      .run();
    expect((await redeem(expired)).status).toBe(400);

    const internalEmail = uniqueEmail();
    const now = new Date().toISOString();
    await env.DB.prepare(
      "INSERT INTO accounts (id, name, email, plan, status, created_at, updated_at) VALUES (?, 'TWO web', ?, 'internal', 'active', ?, ?)",
    )
      .bind(
        `acct_${crypto
          .randomUUID()
          .replace(/[^a-z]/g, "")
          .padEnd(16, "w")
          .slice(0, 16)}`,
        internalEmail,
        now,
        now,
      )
      .run();
    const internal = await redeem(await emailLink(internalEmail));
    expect(internal.status).toBe(403);
    expect(internal.key).toBeNull();

    const suspendedEmail = uniqueEmail();
    expect((await redeem(await requestLink(suspendedEmail))).status).toBe(200);
    await env.DB.prepare("UPDATE accounts SET status = 'suspended' WHERE email = ?")
      .bind(suspendedEmail)
      .run();
    const suspended = await redeem(await emailLink(suspendedEmail));
    expect(suspended.status).toBe(403);
    expect(suspended.body).toContain("suspended");
  });

  it("leaves the link usable when the account is at its key limit", async () => {
    const email = uniqueEmail();
    const { key } = await redeem(await requestLink(email));
    for (let i = 1; i < MAX_ACTIVE_KEYS; i++) {
      expect(
        (
          await call("/v1/keys", {
            method: "POST",
            headers: { Authorization: `Bearer ${key}` },
            body: "{}",
          })
        ).status,
      ).toBe(201);
    }
    const token = await emailLink(email);
    const full = await redeem(token);
    expect(full.status).toBe(409);
    expect((await tokenRow(token))?.used_at).toBeNull();
  });

  it("replaces a chosen key on a capped paid account exactly once and preserves its other keys", async () => {
    const email = uniqueEmail();
    const { account, key: predecessor } = await createAccount(env.DB, "test", {
      name: "Paid recovery",
      email,
      plan: "pro",
      rpmOverride: null,
      quotaOverride: null,
    });
    const rotated = await call(`/v1/keys/${predecessor.id}/rotate`, {
      ...bearer(predecessor.plaintext),
      method: "POST",
      body: '{"graceSeconds":3600}',
    });
    expect(rotated.status).toBe(201);
    const { key: chosen, previousKey } = await rotated.json<{
      key: { id: string; secret: string };
      previousKey: { expiresAt: string };
    }>();
    const otherKeys = await Promise.all(
      Array.from({ length: MAX_ACTIVE_KEYS - 1 }, (_, index) =>
        createKey(env.DB, "test", account.id, `Integration ${index}`, "admin"),
      ),
    );
    const untouched = otherKeys[0].key.plaintext;
    expect((await call("/v1/account", bearer(chosen.secret))).status).toBe(200);
    const registered = await call("/v1/price-alerts", {
      ...bearer(chosen.secret),
      method: "POST",
      body: '{"endpoint":"https://hooks.example.com/price","store":"steam","region":"us","currency":"USD","dropPercent":20}',
    });
    const { data: alert } = await registered.json<{ data: { id: string } }>();

    const token = await emailLink(email);
    const secondToken = await emailLink(email);
    const session = await formSession("/signup/verify");
    const cookie = `${session.cookie}; ${browsers.get(token)}`;
    const choice = await call("/signup/verify", post({ token }, session, { Cookie: cookie }), {
      CF_WEB_ANALYTICS_TOKEN: "ab".repeat(16),
    });
    expect(choice.status).toBe(409);
    expect(choice.headers.get("Cache-Control")).toBe("no-store");
    const recoveryCookie = choice.headers.get("Set-Cookie")!;
    expect(recoveryCookie).toContain("; Path=/; Secure; HttpOnly; SameSite=Strict;");
    const form = await choice.text();
    expect(form).toContain(`<option value="${chosen.id}">`);
    expect(form).not.toContain(`<option value="${predecessor.id}">`);
    expect(form).toContain(`Previous key works until ${previousKey.expiresAt}`);
    expect(form).not.toContain(token);
    expect(form).not.toContain(chosen.secret);
    expect(form).toContain("data-cf-beacon=");
    const recovery = /name="recovery" value="([a-f0-9]{64})"/.exec(form)![1];
    const replace = (keyId: string, browserCookie = cookie, formId = recovery) =>
      call(
        "/signup/verify",
        post({ recovery: formId, replace_key: keyId }, session, {
          Cookie: `${browserCookie}; ${recoveryCookie.split(";")[0]}`,
        }),
      );
    expect((await replace(chosen.id, session.cookie)).status).toBe(403);
    expect((await replace(chosen.id, cookie, "a".repeat(64))).status).toBe(400);
    expect((await replace(predecessor.id)).status).toBe(409);
    expect((await tokenRow(token))?.used_at).toBeNull();
    const secondBrowser = `${session.cookie}; ${browsers.get(secondToken)}`;
    const secondChoice = await call(
      "/signup/verify",
      post({ token: secondToken }, session, { Cookie: secondBrowser }),
    );
    expect(secondChoice.status).toBe(409);
    const secondCookie = secondChoice.headers.get("Set-Cookie")!.split(";")[0];
    const secondRecovery = /name="recovery" value="([a-f0-9]{64})"/.exec(
      await secondChoice.text(),
    )![1];

    const results = await Promise.all([replace(chosen.id), replace(chosen.id)]);
    expect(results.map((result) => result.status).sort()).toEqual([200, 400]);
    const success = results.find((result) => result.ok)!;
    expect(success.headers.get("Set-Cookie")).toBe(
      `__Host-gda_recovery_${recovery}=; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=0`,
    );
    const body = await success.text();
    const [, replacement, replacementId] = /data-key="(gda_test_([a-z2-7]{16})_[^"]+)"/.exec(body)!;
    expect(body).toContain("Your selected key was revoked");
    expect((await replace(otherKeys[0].key.id)).status).toBe(400);
    const stale = await call(
      "/signup/verify",
      post({ recovery: secondRecovery, replace_key: chosen.id }, session, {
        Cookie: `${secondBrowser}; ${secondCookie}`,
      }),
    );
    expect(stale.status).toBe(409);
    expect(await stale.text()).toContain("Choose a key from the updated list.");
    expect((await tokenRow(secondToken))?.used_at).toBeNull();
    expect((await call("/v1/account", bearer(chosen.secret))).status).toBe(401);
    expect((await call("/v1/account", bearer(predecessor.plaintext))).status).toBe(200);
    expect((await call("/v1/account", bearer(untouched))).status).toBe(200);
    for (const key of [predecessor.plaintext, replacement]) {
      const alerts = await call("/v1/price-alerts", bearer(key));
      expect(await alerts.json()).toMatchObject({ data: [{ id: alert.id }] });
    }
    const restored = await call("/v1/account", bearer(replacement));
    expect(restored.status).toBe(200);
    expect(await restored.json()).toMatchObject({ account: { id: account.id, plan: "pro" } });
    expect(await getAccount(env.DB, account.id)).toEqual({
      ...account,
      quota_verified_email: email,
    });
    const keys = await env.DB.prepare(
      "SELECT id, status, rotated_to, expires_at FROM api_keys WHERE account_id = ?",
    )
      .bind(account.id)
      .all();
    expect(keys.results).toHaveLength(MAX_ACTIVE_KEYS + 2);
    expect(keys.results.filter((key) => key.status === "revoked").map((key) => key.id)).toEqual([
      chosen.id,
    ]);
    expect(
      keys.results.filter((key) => key.status === "active" && key.rotated_to === null),
    ).toHaveLength(MAX_ACTIVE_KEYS);
    expect(keys.results.find((key) => key.id === predecessor.id)).toMatchObject({
      rotated_to: replacementId,
      expires_at: previousKey.expiresAt,
    });
    expect(
      (await call(`/v1/keys/${replacementId}`, { ...bearer(untouched), method: "DELETE" })).status,
    ).toBe(200);
    expect((await call("/v1/account", bearer(predecessor.plaintext))).status).toBe(401);
  });

  it("keeps capped internal accounts excluded from both key selection and replacement", async () => {
    const email = uniqueEmail();
    const { account, key } = await createAccount(env.DB, "test", {
      name: "Internal",
      email,
      plan: "internal",
      rpmOverride: null,
      quotaOverride: null,
    });
    await Promise.all(
      Array.from({ length: MAX_ACTIVE_KEYS - 1 }, () =>
        createKey(env.DB, "test", account.id, null, "admin"),
      ),
    );
    const token = await emailLink(email);
    const session = await formSession("/signup/verify");
    const recovery = await recoveryForm(token);
    const headers = {
      Cookie: `${session.cookie}; ${browsers.get(token)}; ${recovery.cookie.split(";")[0]}`,
    };
    const forms: Record<string, string>[] = [
      { token },
      { recovery: recovery.formId, replace_key: key.id },
    ];
    for (const fields of forms) {
      const result = await call("/signup/verify", post(fields, session, headers));
      expect(result.status).toBe(403);
      expect(await result.text()).not.toContain('name="replace_key"');
    }
    expect((await tokenRow(token))?.used_at).toBeNull();
    expect((await call("/v1/account", bearer(key.plaintext))).status).toBe(200);
  });

  it("lets only the browser that asked for a link spend it", async () => {
    const email = uniqueEmail();
    const token = await requestLink(email);
    const asker = browsers.get(token)!;
    expect(
      (await redeem(token, { Cookie: (await formSession("/signup/verify")).cookie })).status,
    ).toBe(403);
    browsers.set(token, "__Host-gda_browser=" + "B".repeat(43));
    const other = await redeem(token);
    expect(other.status).toBe(403);
    expect(other.body).toContain("browser where you asked for it");
    expect((await tokenRow(token))?.used_at).toBeNull();
    const session = await formSession("/signup");
    const again = await call(
      "/signup",
      post({ email: uniqueEmail() }, session, { Cookie: `${session.cookie}; ${asker}` }),
    );
    expect(again.headers.get("Set-Cookie")).toContain(asker);
    browsers.set(token, asker);
    expect((await redeem(token)).status).toBe(200);
  });

  it("counts case variants of an address against one cap", async () => {
    const local = `Dev${crypto.randomUUID().slice(0, 8)}`;
    const variants = [
      local,
      local.toLowerCase(),
      local.toUpperCase(),
      local[0].toLowerCase() + local.slice(1).toUpperCase(),
    ];
    const statuses = [];
    for (const variant of variants)
      statuses.push((await postSignup({ email: `${variant}@example.com` })).status);
    expect(statuses).toEqual([200, 200, 200, 429]);
  });

  it("caps links per email per hour and per day, atomically", async () => {
    const email = uniqueEmail();
    const results = await Promise.all(Array.from({ length: 6 }, () => postSignup({ email })));
    expect(results.filter((r) => r.status === 200)).toHaveLength(3);
    const limited = results.find((r) => r.status === 429)!;
    expect(limited.headers.get("Retry-After")).toBe("3600");

    const now = Date.now();
    const rows = Array.from({ length: LINKS_PER_DAY }, (_, i) =>
      env.DB.prepare(
        "INSERT INTO signup_tokens (token_hash, email, delivery, created_at, expires_at, browser_hash) VALUES (?, 'bulk@example.com', 'email', ?, ?, ?)",
      ).bind(i.toString(16).padStart(64, "0"), now - 1000, now + TOKEN_TTL_MS, "0".repeat(64)),
    );
    await env.DB.batch(rows);
    const busy = await postSignup({ email: uniqueEmail() });
    expect(busy.status).toBe(503);
    await env.DB.prepare("DELETE FROM signup_tokens WHERE email = 'bulk@example.com'").run();
  });

  it("deletes sign-in link rows after 2 days on the hourly run, as the privacy notice says", async () => {
    const token = await requestLink(uniqueEmail());
    const hash = await sha256Hex(token);
    const now = Date.now();
    await pruneSignupTokens(env.DB, now);
    expect(await tokenRow(token)).not.toBeNull();
    await env.DB.prepare("UPDATE signup_tokens SET created_at = ? WHERE token_hash = ?")
      .bind(now - TOKEN_RETENTION_MS - 1, hash)
      .run();
    const queue = { send: async () => {}, sendBatch: async () => {} } as unknown as Queue;
    const controller = {
      cron: "7 * * * *",
      scheduledTime: now,
      noRetry() {},
    } as ScheduledController;
    await worker.scheduled(controller, { ...env, REFRESH_QUEUE: queue });
    expect(await tokenRow(token)).toBeNull();
    expect(TOKEN_RETENTION_MS).toBe(2 * 24 * 3_600_000);
  });

  it("keeps sign-in open for existing accounts when the shared daily cap is full", async () => {
    const existing = uniqueEmail();
    await env.DB.prepare(
      "INSERT INTO accounts (id, name, email, plan, created_at, updated_at) VALUES (?1, 'cap test', ?2, 'free', ?3, ?3)",
    )
      .bind(`acct_cap${crypto.randomUUID().slice(0, 8)}`, existing, Date.now())
      .run();
    const now = Date.now();
    await env.DB.batch(
      Array.from({ length: LINKS_PER_DAY }, (_, i) =>
        env.DB.prepare(
          "INSERT INTO signup_tokens (token_hash, email, delivery, created_at, expires_at, browser_hash) VALUES (?, ?, 'email', ?, ?, ?)",
        ).bind(
          `c${i.toString(16).padStart(63, "0")}`,
          `bulk${i}@example.com`,
          now - 1000,
          now + TOKEN_TTL_MS,
          "0".repeat(64),
        ),
      ),
    );
    try {
      expect((await postSignup({ email: uniqueEmail() })).status).toBe(503);
      expect((await postSignup({ email: existing })).status).toBe(200);
    } finally {
      await env.DB.prepare("DELETE FROM signup_tokens WHERE email LIKE 'bulk%@example.com'").run();
    }
  });

  it("caps new-account links per client network per day; sign-in and other networks stay open", async () => {
    const ip = { "CF-Connecting-IP": `203.0.113.${Math.floor(Math.random() * 250) + 1}` };
    const existing = uniqueEmail();
    await env.DB.prepare(
      "INSERT INTO accounts (id, name, email, plan, created_at, updated_at) VALUES (?1, 'net test', ?2, 'free', ?3, ?3)",
    )
      .bind(`acct_net${crypto.randomUUID().slice(0, 8)}`, existing, Date.now())
      .run();
    const statuses = [];
    for (let i = 0; i < LINKS_PER_NETWORK_PER_DAY; i += 1)
      statuses.push((await postSignup({ email: uniqueEmail() }, {}, ip)).status);
    expect(statuses.every((status) => status === 200)).toBe(true);
    expect((await postSignup({ email: uniqueEmail() }, {}, ip)).status).toBe(429);
    expect((await postSignup({ email: existing }, {}, ip)).status).toBe(200);
    expect(
      (await postSignup({ email: uniqueEmail() }, {}, { "CF-Connecting-IP": "198.51.100.7" }))
        .status,
    ).toBe(200);
  });

  it("caps new-account links per IPv6 /48 across its /64s", async () => {
    const prefix = `2001:db8:${(Math.floor(Math.random() * 0xfff0) + 1).toString(16)}`;
    let ok = 0;
    for (let subnet = 0; ok < LINKS_PER_WIDE_NETWORK_PER_DAY; subnet += 1) {
      for (
        let i = 0;
        i < LINKS_PER_NETWORK_PER_DAY && ok < LINKS_PER_WIDE_NETWORK_PER_DAY;
        i += 1
      ) {
        expect(
          (
            await postSignup(
              { email: uniqueEmail() },
              {},
              { "CF-Connecting-IP": `${prefix}:${subnet}::${i + 1}` },
            )
          ).status,
        ).toBe(200);
        ok += 1;
      }
    }
    expect(
      (await postSignup({ email: uniqueEmail() }, {}, { "CF-Connecting-IP": `${prefix}:ff::1` }))
        .status,
    ).toBe(429);
  });

  it("answers a quietly refused new address like a sent link where links are emailed", async () => {
    const logs = vi.spyOn(console, "error").mockImplementation(() => {});
    const ip = { "CF-Connecting-IP": `192.0.2.${Math.floor(Math.random() * 250) + 1}` };
    for (let i = 0; i < LINKS_PER_NETWORK_PER_DAY; i += 1)
      expect((await postSignup({ email: uniqueEmail() }, emailDelivery, ip)).status).toBe(200);
    const before = sent.length;
    const refused = await postSignup({ email: uniqueEmail() }, emailDelivery, ip);
    expect(refused.status).toBe(200);
    expect(await refused.text()).toContain("Check your email");
    expect(sent.length).toBe(before);
    expect(logs).not.toHaveBeenCalled();
  });

  it("counts an IPv6 /64 and /48 as networks and a missing or malformed address as one shared network", () => {
    const host = (ip: string | null) => clientNetworksOf(ip).host;
    expect(clientNetworksOf("2001:db8:1:2:aaaa::1")).toEqual({
      host: "2001:db8:1:2::/64",
      wide: "2001:db8:1::/48",
    });
    expect(host("2001:0db8:0001:0002:ffff:ffff:ffff:ffff")).toBe("2001:db8:1:2::/64");
    expect(host("2001:db8::5")).toBe("2001:db8:0:0::/64");
    expect(host("fe80::1%eth0")).toBe("fe80:0:0:0::/64");
    expect(host("::1")).toBe("0:0:0:0::/64");
    // A dotted IPv4 tail is two groups: both spellings are one network.
    expect(host("2001:db8::1:2:3:192.0.2.9")).toBe(host("2001:db8:0:1:2:3:c000:209"));
    expect(clientNetworksOf("::ffff:192.0.2.9")).toEqual({
      host: "192.0.2.9",
      wide: "192.0.2.0/24",
    });
    expect(host("::ffff:c633:6407")).toBe("198.51.100.7");
    expect(clientNetworksOf("203.0.113.9")).toEqual({
      host: "203.0.113.9",
      wide: "203.0.113.0/24",
    });
    for (const bad of [
      null,
      "",
      "not-an-ip",
      "1.2.3",
      "256.1.1.1",
      "1::2::3",
      "1:2:3:4:5:6:7:8:9",
      "2001:db8::g",
      "2001:db8::1%",
      "2001:db8::1%a b",
    ]) {
      expect(clientNetworksOf(bad)).toEqual({ host: "unknown", wide: "unknown" });
    }
  });

  it("counts a link toward the shared daily cap by what it was when issued, also after redemption", async () => {
    const email = uniqueEmail();
    const token = await requestLink(email);
    const row = () =>
      env.DB.prepare("SELECT new_account, ip_hash FROM signup_tokens WHERE email = ?")
        .bind(email)
        .first<{ new_account: number; ip_hash: string }>();
    expect(await row()).toMatchObject({
      new_account: 1,
      ip_hash: expect.stringMatching(/^[0-9a-f]{64}$/),
    });
    expect((await redeem(token)).status).toBe(200);
    expect((await row())?.new_account).toBe(1);
    await requestLink(email);
    const classes = await env.DB.prepare(
      "SELECT new_account FROM signup_tokens WHERE email = ? ORDER BY created_at, rowid",
    )
      .bind(email)
      .all<{ new_account: number }>();
    expect(classes.results.map((r) => r.new_account)).toEqual([1, 0]);
  });

  it("keeps a redeemed new-account link in the shared daily cap", async () => {
    const now = Date.now();
    const counted =
      (await env.DB.prepare(
        "SELECT count(*) AS n FROM signup_tokens WHERE new_account = 1 AND created_at > ?",
      )
        .bind(now - 86_400_000)
        .first<number>("n")) ?? 0;
    await env.DB.batch(
      Array.from({ length: LINKS_PER_DAY - 1 - counted }, (_, i) =>
        env.DB.prepare(
          "INSERT INTO signup_tokens (token_hash, email, delivery, created_at, expires_at, browser_hash) VALUES (?, ?, 'email', ?, ?, ?)",
        ).bind(
          `d${i.toString(16).padStart(63, "0")}`,
          `fill${i}@example.com`,
          now - 1000,
          now + TOKEN_TTL_MS,
          "0".repeat(64),
        ),
      ),
    );
    try {
      expect((await redeem(await requestLink(uniqueEmail()))).status).toBe(200);
      expect((await postSignup({ email: uniqueEmail() })).status).toBe(503);
    } finally {
      await env.DB.prepare("DELETE FROM signup_tokens WHERE email LIKE 'fill%@example.com'").run();
    }
  });

  it("stores no client network and skips the network caps without an admin secret", async () => {
    const ip = { "CF-Connecting-IP": "192.0.2.77" };
    const marker = `nokey${crypto.randomUUID().slice(0, 8)}`;
    const statuses = [];
    for (let i = 0; i <= LINKS_PER_NETWORK_PER_DAY; i += 1) {
      statuses.push(
        (
          await postSignup(
            { email: `${marker}.${i}@example.com` },
            { ADMIN_TOKEN_SHA256: undefined },
            ip,
          )
        ).status,
      );
    }
    expect(statuses.every((status) => status === 200)).toBe(true);
    const rows = await env.DB.prepare(
      "SELECT count(*) AS n, count(ip_hash) AS hashed, count(net_hash) AS wide FROM signup_tokens WHERE email LIKE ?",
    )
      .bind(`${marker}.%`)
      .first();
    expect(rows).toEqual({ n: LINKS_PER_NETWORK_PER_DAY + 1, hashed: 0, wide: 0 });
  });

  it("rate limits signup posts per IP", async () => {
    const limiter = { limit: async () => ({ success: false }) } as unknown as RateLimit;
    const response = await postSignup({ email: uniqueEmail() }, { SIGNUP_LIMITER: limiter });
    expect(response.status).toBe(429);
    expect(response.headers.get("Retry-After")).toBe("60");
    const session = await formSession("/signup/verify");
    expect(
      (
        await call("/signup/verify", post({ token: "A".repeat(43) }, session), {
          SIGNUP_LIMITER: limiter,
        })
      ).status,
    ).toBe(429);
  });

  it("emails the link where delivery is email, and withdraws it when the send fails", async () => {
    const logs = vi.spyOn(console, "error").mockImplementation(() => {});
    const email = uniqueEmail();
    const response = await postSignup({ email }, emailDelivery);
    const body = await response.text();
    expect(response.status).toBe(200);
    expect(body).toContain("Check your email");
    expect(body).not.toContain("/signup/verify#token=");
    expect(sent.at(-1)).toMatchObject({
      to: email,
      from: { email: "no-reply@example.com" },
      replyTo: CONTACT_EMAIL,
    });
    expect(sent.at(-1)!.text).toContain(`Questions: ${CONTACT_EMAIL}`);
    expect(sent.at(-1)!.text).toMatch(
      /https:\/\/game-data-api\.test\/signup\/verify#token=[A-Za-z0-9_-]{43}/,
    );
    const token = /#token=([A-Za-z0-9_-]{43})/.exec(sent.at(-1)!.text)![1];
    expect((await redeem(token)).status).toBe(200);
    expect(logs).not.toHaveBeenCalled();

    const failing = uniqueEmail();
    const broken = {
      send: async () => {
        throw new Error("E_SENDER_DOMAIN_NOT_AVAILABLE");
      },
    } as unknown as SendEmail;
    const failed = await postSignup({ email: failing }, { ...emailDelivery, SIGNUP_EMAIL: broken });
    expect(failed.status).toBe(200);
    expect(await failed.text()).toBe(body.replaceAll(email, failing));
    expect(logs.mock.calls).toEqual([[{ code: "signup_email_failed", name: "Error" }]]);
    expect(
      await env.DB.prepare("SELECT count(*) AS n FROM signup_tokens WHERE email = ?")
        .bind(failing)
        .first("n"),
    ).toBe(0);
  });

  it("logs link issuance and withdrawal failures after the successful signup response", async () => {
    const logs = vi.spyOn(console, "error").mockImplementation(() => {});
    const brokenSender = {
      send: async () => {
        throw new Error("email fixture");
      },
    } as unknown as SendEmail;
    const email = uniqueEmail();
    const db = (overrides: Partial<D1Database>) =>
      new Proxy(env.DB, {
        get(target, property) {
          if (property in overrides) return Reflect.get(overrides, property);
          const method = Reflect.get(target, property) as unknown;
          return typeof method === "function" ? method.bind(target) : method;
        },
      });

    const unavailable = db({
      batch: async () => {
        throw new Error("write fixture");
      },
    });
    const failed = await postSignup({ email }, { ...emailDelivery, DB: unavailable });
    expect(failed.status).toBe(200);
    expect(logs.mock.calls).toEqual([[{ code: "signup_link_failed", name: "Error" }]]);

    logs.mockClear();
    const blockedWithdrawal = db({
      prepare(query) {
        if (query === "DELETE FROM signup_tokens WHERE token_hash = ?")
          throw new Error("withdrawal fixture");
        return env.DB.prepare(query);
      },
    });
    try {
      const response = await postSignup(
        { email },
        { ...emailDelivery, SIGNUP_EMAIL: brokenSender, DB: blockedWithdrawal },
      );
      expect(response.status).toBe(200);
      expect(logs.mock.calls).toEqual([
        [{ code: "signup_email_failed", name: "Error" }],
        [{ code: "signup_link_withdraw_failed", name: "Error" }],
      ]);
    } finally {
      await env.DB.prepare("DELETE FROM signup_tokens WHERE email = ?").bind(email).run();
    }
  });

  it("answers every emailed-link request alike: per-address refusals for an account or a new address", async () => {
    const logs = vi.spyOn(console, "error").mockImplementation(() => {});
    const existing = uniqueEmail();
    await env.DB.prepare(
      "INSERT INTO accounts (id, name, email, plan, created_at, updated_at) VALUES (?1, 'quiet test', ?2, 'free', ?3, ?3)",
    )
      .bind(`acct_q${crypto.randomUUID().slice(0, 8)}`, existing, Date.now())
      .run();
    const fresh = uniqueEmail();
    const pages = [];
    for (const email of [existing, fresh]) {
      const before = sent.length;
      for (let i = 0; i <= LINKS_PER_EMAIL_PER_HOUR; i += 1) {
        const response = await postSignup({ email, plan: "starter" }, emailDelivery);
        expect(response.status).toBe(200);
        const body = await response.text();
        expect(body).toContain("Check your email");
        pages.push(body.replaceAll(email, "fixture@example.com"));
      }
      const refused = await postSignup({ email, plan: "starter" }, emailDelivery);
      expect(refused.headers.get("Set-Cookie")).toMatch(
        /__Host-gda_browser=[A-Za-z0-9_-]{43}; Path=\/; Secure; HttpOnly; SameSite=Strict/,
      );
      expect(sent.length - before).toBe(LINKS_PER_EMAIL_PER_HOUR);
    }
    expect(new Set(pages).size).toBe(1);
    expect(logs).not.toHaveBeenCalled();
  });

  it("answers before issuing or sending the emailed link", async () => {
    let release = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    const held: string[] = [];
    const slow = {
      send: async (message: { to: string }) => {
        held.push(message.to);
      },
    } as unknown as SendEmail;
    const db = env.DB;
    const heldDb = new Proxy(db, {
      get(target, property) {
        if (property === "batch")
          return async (statements: D1PreparedStatement[]) => (
            await gate,
            target.batch(statements)
          );
        const value = Reflect.get(target, property) as unknown;
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const overrides = { ...emailDelivery, SIGNUP_EMAIL: slow };
    const email = uniqueEmail();
    const session = await formSession("/signup", overrides);
    const ctx = createExecutionContext();
    const response = await worker.fetch(
      new Request(`${origin}/signup`, post({ email }, session)),
      { ...env, ...overrides, DB: heldDb },
      ctx,
    );
    expect(response.status).toBe(200);
    expect(await response.text()).toContain("Check your email");
    expect(held).toEqual([]);
    expect(
      await db
        .prepare("SELECT count(*) AS n FROM signup_tokens WHERE email = ?")
        .bind(email)
        .first("n"),
    ).toBe(0);
    release();
    await waitOnExecutionContext(ctx);
    expect(held).toEqual([email]);
    expect(
      await db
        .prepare("SELECT count(*) AS n FROM signup_tokens WHERE email = ?")
        .bind(email)
        .first("n"),
    ).toBe(1);
  });

  it("limits link requests and redemptions per IP in separate buckets", async () => {
    const keys: string[] = [];
    const limiter = {
      limit: async ({ key }: { key: string }) => (keys.push(key), { success: true }),
    };
    await postSignup(
      { email: uniqueEmail() },
      { SIGNUP_LIMITER: limiter },
      { "CF-Connecting-IP": "192.0.2.5" },
    );
    const session = await formSession("/signup/verify");
    await call(
      "/signup/verify",
      post({ token: "A".repeat(43) }, session, { "CF-Connecting-IP": "192.0.2.5" }),
      { SIGNUP_LIMITER: limiter },
    );
    expect(keys).toEqual(["request:192.0.2.5", "redeem:192.0.2.5"]);
  });

  it("picks the delivery per environment and never shows links on live keys", () => {
    const base = env as unknown as WorkerEnv;
    expect(signupDelivery({ ...base, SIGNUP_DELIVERY: "response", KEY_ENV: "test" })).toBe(
      "response",
    );
    expect(signupDelivery({ ...base, SIGNUP_DELIVERY: "response", KEY_ENV: "live" })).toBeNull();
    expect(
      signupDelivery({ ...base, SIGNUP_DELIVERY: "email", SIGNUP_EMAIL: undefined }),
    ).toBeNull();
    expect(
      signupDelivery({
        ...base,
        SIGNUP_DELIVERY: "email",
        SIGNUP_EMAIL: {} as SendEmail,
        EMAIL_FROM: "a@b.co",
      }),
    ).toBe("email");
    expect(signupDelivery({ ...base, SIGNUP_DELIVERY: undefined })).toBeNull();
  });

  it("lower-cases only the domain and validates addresses", () => {
    expect(normalizeEmail("  Dev@Example.COM ")).toBe("Dev@example.com");
    for (const bad of [
      42,
      "",
      "a@b",
      "@b.co",
      "a b@c.de",
      "a\u0000b@c.de",
      "a\u0007@c.de",
      "a\u007f@c.de",
      "a@b.c\r\nBcc: x@y.z",
      "<a@b.co>",
      `${"a".repeat(65)}@b.co`,
      `a@${"b".repeat(250)}.co`,
    ]) {
      expect(normalizeEmail(bad)).toBeNull();
    }
  });
});

describe("test-mode purchase end to end", () => {
  const stages = [
    "signupAttempts",
    "keysIssued",
    "firstCalls",
    "paidPlans",
    "activatedAndPaid",
  ] as const;
  const saleSource = "steam-winter-sale-2026";
  type CohortDay = Record<(typeof stages)[number], number> & { day: string };
  type SaleDay = CohortDay & {
    ageDays: number;
    checkoutReached: number;
    keyIssuanceRate: number;
    activationRate?: number;
    paidConversionRate?: number;
  };
  async function funnelReport() {
    const result = await admin("/v1/admin/funnel");
    expect(result.status).toBe(200);
    expect(result.headers.get("Cache-Control")).toBe("no-store");
    const report = await result.json<{
      data: CohortDay[];
      saleSignupCohort: { source: string; data: SaleDay[] };
    }>();
    expect(report.saleSignupCohort.source).toBe(saleSource);
    for (const saleDay of report.saleSignupCohort.data) {
      const overall = report.data.find((day) => day.day === saleDay.day)!;
      for (const stage of stages) expect(saleDay[stage]).toBeLessThanOrEqual(overall[stage]);
      expect(saleDay.keyIssuanceRate).toBeLessThanOrEqual(1);
      expect(saleDay.checkoutReached).toBeLessThanOrEqual(saleDay.keysIssued);
    }
    return report;
  }
  async function funnelCounts(sale = false) {
    const report = await funnelReport();
    const days = sale ? report.saleSignupCohort.data : report.data;
    return stages.map((stage) => days.reduce((sum, day) => sum + day[stage], 0));
  }

  it("carries only the sale link's allowlisted marker through the signup form, email and redemption", async () => {
    const baseline = await funnelCounts();
    const saleBaseline = await funnelCounts(true);
    const guide = await (await call("/steam-winter-sale")).text();
    const path = /href="(\/signup\?source=[^"]+)"/.exec(guide)![1];
    const sourceField = `name="source" value="${saleSource}"`;
    expect(await (await call(path)).text()).toContain(sourceField);
    const malformedPath = "/signup?source=someone%40example.com";
    expect(await (await call(malformedPath)).text()).not.toContain('name="source"');
    expect(await (await call(`${path}&source=${saleSource}`)).text()).not.toContain(
      'name="source"',
    );

    const invalid = await postSignup({ email: "invalid", source: saleSource });
    expect(invalid.status).toBe(400);
    expect(await invalid.text()).toContain(sourceField);
    expect(await funnelCounts()).toEqual(baseline);

    const email = uniqueEmail();
    const link = await emailLink(email, undefined, saleSource);
    expect(latestSignupLink().search).toBe(`?source=${saleSource}`);
    const day = new Date().toISOString().slice(0, 10);
    const saleDay = (await funnelReport()).saleSignupCohort.data.find((row) => row.day === day);
    expect(saleDay).toEqual({
      day,
      ageDays: 0,
      signupAttempts: 1,
      keysIssued: 0,
      firstCalls: 0,
      checkoutReached: 0,
      paidPlans: 0,
      activatedAndPaid: 0,
      keyIssuanceRate: 0,
    });
    expect(
      (await redeem(link, { Cookie: (await formSession("/signup/verify")).cookie })).status,
    ).toBe(403);
    expect((await redeem(link)).status).toBe(200);
    expect((await redeem(link)).status).toBe(400);
    expect((await redeem(await emailLink(email, undefined, saleSource))).status).toBe(200);

    const ordinaryEmail = uniqueEmail();
    const untagged = await requestLink(ordinaryEmail);
    const invalidSource = await requestLink(uniqueEmail(), undefined, "someone@example.com");
    expect((await redeem(untagged)).status).toBe(200);
    expect((await redeem(await emailLink(ordinaryEmail, "starter", saleSource))).status).toBe(200);
    expect(
      await env.DB.prepare("SELECT funnel_source FROM accounts WHERE email = ?")
        .bind(ordinaryEmail)
        .first("funnel_source"),
    ).toBeNull();
    expect((await redeem(invalidSource)).status).toBe(200);
    expect((await funnelCounts()).map((value, i) => value - baseline[i])).toEqual([3, 3, 0, 0, 0]);
    expect((await funnelCounts(true)).map((value, i) => value - saleBaseline[i])).toEqual([
      1, 1, 0, 0, 0,
    ]);
    const report = await funnelReport();
    for (const privateValue of [email, link, "someone@example.com"])
      expect(JSON.stringify(report)).not.toContain(privateValue);
    const scorecard = await admin("/v1/admin/scorecard");
    expect(scorecard.status).toBe(200);
    expect(await scorecard.json()).toMatchObject({
      funnel: { saleSignupCohort: report.saleSignupCohort },
    });
  });

  it("attributes new accounts to an allowlisted listing channel from the docs and landing links", async () => {
    type Listing = {
      source: string;
      signupAttempts: number;
      keysIssued: number;
      firstCalls: number;
      checkoutReached: number;
      paidPlans: number;
    };
    const listing = async (source: string) =>
      (
        await (await admin("/v1/admin/funnel")).json<{ listingSignups: Listing[] }>()
      ).listingSignups.find((row) => row.source === source);
    const before = (await listing("public-apis")) ?? { signupAttempts: 0, keysIssued: 0 };
    const baseline = await funnelCounts();

    const docs = load(await (await call("/docs?source=public-apis")).text());
    const signupPath = docs("#quick-start + ol a").first().attr("href")!;
    expect(signupPath).toBe("/signup?source=public-apis");
    const home = load(await (await call("/?source=public-apis", undefined, emailDelivery)).text());
    expect(
      home(".actions a")
        .map((_, a) => home(a).attr("href"))
        .get(),
    ).toEqual(["/signup?source=public-apis", "/docs?source=public-apis"]);
    const planLinks = home(".plan a.button")
      .map((_, a) => home(a).attr("href"))
      .get();
    expect(planLinks.filter((href) => href?.startsWith("/signup"))).not.toHaveLength(0);
    for (const href of planLinks.filter((link) => link?.startsWith("/signup")))
      expect(href).toContain("source=public-apis");
    for (const other of [
      "/docs?source=steam-winter-sale-2026",
      "/docs?source=Public-APIs",
      "/docs?source=public-apis&source=reddit",
    ]) {
      expect(
        load(await (await call(other)).text())("#quick-start + ol a")
          .first()
          .attr("href"),
      ).toBe("/signup");
    }
    expect(await (await call(signupPath)).text()).toContain('name="source" value="public-apis"');

    const email = uniqueEmail();
    const link = await emailLink(email, undefined, "public-apis");
    expect(latestSignupLink().search).toBe("?source=public-apis");
    expect((await redeem(link)).status).toBe(200);
    expect((await redeem(await emailLink(email, undefined, "public-apis"))).status).toBe(200);
    expect(
      await env.DB.prepare("SELECT listing_source, funnel_source FROM accounts WHERE email = ?")
        .bind(email)
        .first(),
    ).toEqual({ listing_source: "public-apis", funnel_source: null });
    expect(await listing("public-apis")).toMatchObject({
      signupAttempts: before.signupAttempts + 1,
      keysIssued: before.keysIssued + 1,
      firstCalls: 0,
      paidPlans: 0,
    });
    expect((await funnelCounts()).map((value, i) => value - baseline[i])).toEqual([1, 1, 0, 0, 0]);
  });

  it("opens Starter Checkout for a new account attributed to the Winter Sale landing", async () => {
    const landing = load(await (await call("/steam-winter-sale", undefined, emailDelivery)).text());
    const signupPath = landing(".actions a")
      .filter((_, link) => landing(link).text() === "Choose Starter")
      .attr("href")!;
    const signupResponse = await call(signupPath, undefined, emailDelivery);
    expect(signupResponse.status).toBe(200);
    const signup = load(await signupResponse.text());
    const form = signup('form[action="/signup"]');
    const fields = Object.fromEntries(
      form.serializeArray().map(({ name, value }) => [name, value]),
    );
    expect(fields).toMatchObject({ plan: "starter", source: saleSource });
    const email = uniqueEmail();
    const session = {
      nonce: fields.nonce,
      cookie: signupResponse.headers.get("Set-Cookie")!.split(";")[0],
    };
    const requested = await call("/signup", post({ ...fields, email }, session), emailDelivery);
    expect(requested.status).toBe(200);
    expect(sent.at(-1)?.to).toBe(email);
    const token = signupTokenFromUrl.exec(latestSignupLink().hash)![1];
    browsers.set(
      token,
      /__Host-gda_browser=[A-Za-z0-9_-]{43}/.exec(requested.headers.get("Set-Cookie")!)![0],
    );
    const issued = await redeem(token);
    expect(issued.status).toBe(200);
    const dashboardPath = load(issued.body)("#to-dashboard").attr("href")!;
    const dashboard = load(await (await call(dashboardPath)).text());
    const plans = dashboard("[data-checkout]")
      .map((_, choice) => dashboard(choice).attr("data-checkout")!)
      .get();

    const sessionId = "cs_test_winter_starter";
    const checkoutUrl = `https://checkout.stripe.com/c/pay/${sessionId}`;
    stripeHttp.fetch = async (input, init) => {
      const path = new URL(String(input)).pathname;
      if (path === "/v1/customers")
        return Response.json({ id: "cus_winter_starter", livemode: false });
      expect(path).toBe("/v1/checkout/sessions");
      expect(new URLSearchParams(String(init?.body)).get("line_items[0][price]")).toBe(
        "price_test_starter",
      );
      return Response.json({ id: sessionId, livemode: false, url: checkoutUrl });
    };
    const tab = dashboardTab(
      await (await call("/assets/dashboard.js")).text(),
      (path, init) =>
        call(path, {
          method: init?.method,
          headers: init?.headers,
          body: init?.body,
        }),
      {
        key: issued.key!,
        search: new URL(dashboardPath, origin).search,
        plans,
      },
    );
    await expect
      .poll(() => tab.get("status").textContent)
      .toBe("Selected the Starter plan. Choose it to continue to Stripe Checkout.");
    await tab.click("starter");
    expect(tab.location.href).toBe(checkoutUrl);
    expect(
      await env.DB.prepare(`SELECT s.plan, a.funnel_source
      FROM checkout_sessions s JOIN accounts a ON a.id = s.account_id WHERE s.id = ?`)
        .bind(sessionId)
        .first(),
    ).toEqual({ plan: "starter", funnel_source: saleSource });
  });

  it.each([
    [undefined, "expired"],
    [undefined, "wrong browser"],
    ["starter", "expired"],
    ["starter", "wrong browser"],
  ] as const)("retries the Winter Sale signup (%s, %s)", async (plan, failure) => {
    const context: Record<string, string> = { source: saleSource };
    if (plan) context.plan = plan;
    const query = new URLSearchParams(context).toString();
    const retryUrl = `/signup?${query}`;
    const email = uniqueEmail();
    const first = await formSession(retryUrl, emailDelivery);
    const request = (session: typeof first) =>
      call("/signup", post({ email, ...context }, session), emailDelivery);
    const retryLink = (body: string) => {
      const $ = load(body);
      return $("main a")
        .filter((_, link) => $(link).text() === "Ask for a new link")
        .attr("href");
    };
    const requested = await request(first);
    const browser = requested.headers.get("Set-Cookie")!.split(";")[0];
    const original = latestSignupLink();
    const token = signupTokenFromUrl.exec(original.hash)![1];
    expect(original.search).toBe(`?${query}`);
    const sentPage = await requested.text();
    expect(sentPage).not.toContain(token);
    expect(retryLink(sentPage)).toBe(retryUrl);

    const verify = await formSession(original.pathname + original.search, emailDelivery);
    const confirm = load(verify.body);
    const action = confirm("#confirm-form").attr("action")!;
    expect(action).toBe(original.pathname + original.search);
    expect(confirm("#no-token a").attr("href")).toBe(retryUrl);
    if (failure === "expired") {
      await env.DB.prepare("UPDATE signup_tokens SET expires_at = ? WHERE token_hash = ?")
        .bind(Date.now() - 1, await sha256Hex(token))
        .run();
    }
    const cookie = failure === "expired" ? `${verify.cookie}; ${browser}` : verify.cookie;
    const rejected = await call(action, post({ token }, verify, { Cookie: cookie }), emailDelivery);
    expect(rejected.status).toBe(failure === "expired" ? 400 : 403);
    const rejectedBody = await rejected.text();
    expect(retryLink(rejectedBody)).toBe(retryUrl);
    expect(rejectedBody).not.toContain(token);
    expect(rejectedBody).not.toContain(email);
    expect((await tokenRow(token))?.used_at).toBeNull();

    const retry = await formSession(retryLink(rejectedBody)!, emailDelivery);
    expect(retry.nonce).not.toBe(first.nonce);
    const form = load(retry.body)('form[action="/signup"]');
    const fields = Object.fromEntries(
      form.serializeArray().map(({ name, value }) => [name, value]),
    );
    expect(fields).toEqual({ email: "", nonce: retry.nonce, ...context });
    const fresh = await call("/signup", post({ ...fields, email }, retry), emailDelivery);
    expect(fresh.status).toBe(200);
    const freshLink = latestSignupLink();
    const freshToken = signupTokenFromUrl.exec(freshLink.hash)![1];
    expect(freshToken).not.toBe(token);
    const freshPath = freshLink.pathname + freshLink.search;
    const redeemSession = await formSession(freshPath, emailDelivery);
    const freshBrowser = fresh.headers.get("Set-Cookie")!.split(";")[0];
    const submit = post({ token: freshToken }, redeemSession, {
      Cookie: `${redeemSession.cookie}; ${freshBrowser}`,
    });
    const issued = await call(freshPath, submit, emailDelivery);
    expect(issued.status).toBe(200);
    const issuedPage = load(await issued.text());
    const dashboard = new URL(issuedPage("#to-dashboard").attr("href")!, origin);
    expect(dashboard.searchParams.get("plan")).toBe(plan ?? null);
    expect((await call(freshPath, submit, emailDelivery)).status).toBe(400);
    expect(
      await env.DB.prepare("SELECT funnel_source FROM accounts WHERE email = ?")
        .bind(email)
        .first("funnel_source"),
    ).toBe(saleSource);
  });

  it.each([
    ["", ""],
    ["?plan=starter", "?plan=starter"],
    ["?source=other&plan=starter", "?plan=starter"],
    [
      `?source=${saleSource}&source=${saleSource}&plan=starter&plan=pro&token=secret&email=hidden`,
      "",
    ],
    [`?source=${saleSource}&plan=unknown`, `?source=${saleSource}`],
  ])("restricts verification retry context from %s", async (query, expected) => {
    const path = `/signup/verify${query}`;
    const session = await formSession(path);
    const confirm = load(session.body);
    expect(confirm("#confirm-form").attr("action")).toBe(`/signup/verify${expected}`);
    expect(confirm("#no-token a").attr("href")).toBe(`/signup${expected}`);
    const response = await call(path, post({ token: "invalid" }, session));
    expect(response.status).toBe(400);
    expect(
      load(await response.text())("main a")
        .first()
        .attr("href"),
    ).toBe(`/signup${expected}`);
  });

  it.each([false, true])(
    "counts the Free nudge when Checkout settles (deferred: %s)",
    async (deferred) => {
      const issued = await redeem(await requestLink(uniqueEmail()));
      const accountId = /Account <code>(acct_[a-z2-7]{16})/.exec(issued.body)![1];
      const sessionId = `cs_test_quota${Number(deferred)}`;
      const subscription = `sub_quota${Number(deferred)}`;
      const customer = `cus_quota${Number(deferred)}`;
      const item = "si_quota";
      const period = monthPeriod(Date.now());
      const baseline = await quotaFunnel("free", period);
      await addNudge(accountId, period, "free", 80);
      await addNudge(accountId, period, "free", 100);
      let status = "active";
      let stripeCustomer = customer;
      stripeHttp.fetch = async (input) => {
        const path = new URL(String(input)).pathname;
        if (path === "/v1/customers") return Response.json({ id: customer, livemode: false });
        if (path === "/v1/checkout/sessions") {
          return Response.json({
            id: sessionId,
            livemode: false,
            url: `https://checkout.stripe.com/c/pay/${sessionId}`,
          });
        }
        if (path === "/v1/invoices/in_upgrade")
          return Response.json(paidInvoice(customer, item, "price_test_starter", true));
        expect(path).toBe(`/v1/subscriptions/${subscription}`);
        return Response.json({
          customer: stripeCustomer,
          livemode: false,
          status,
          latest_invoice: "in_upgrade",
          items: { data: [{ id: item, price: { id: "price_test_starter" } }] },
        });
      };
      const checkout = await call("/v1/billing/checkout", {
        ...bearer(issued.key!),
        method: "POST",
        body: JSON.stringify({
          plan: "starter",
          successUrl: `${origin}/dashboard`,
          cancelUrl: `${origin}/dashboard`,
        }),
      });
      expect(checkout.status).toBe(201);
      const report = async () =>
        (await quotaFunnel("free", period)).map(([threshold, ...counts]) => {
          const previous = baseline.find((row) => row[0] === threshold);
          return [threshold, ...counts.map((count, i) => count - (previous?.[i + 1] ?? 0))];
        });
      expect(await report()).toEqual([
        [80, 1, 0, 0],
        [100, 1, 1, 0],
      ]);
      const event = {
        id: sessionId,
        mode: "subscription",
        payment_status: "paid",
        customer,
        subscription,
      };
      const deliver = stripeEvent("checkout.session.completed", event);
      stripeCustomer = "cus_other";
      expect(await (await deliver()).json()).toMatchObject({ applied: false });
      expect(await report()).toEqual([
        [80, 1, 0, 0],
        [100, 1, 1, 0],
      ]);
      stripeCustomer = customer;
      if (deferred) {
        expect(
          await (
            await stripeEvent("checkout.session.completed", {
              ...event,
              payment_status: "unpaid",
            })()
          ).json(),
        ).toMatchObject({ applied: false });
        status = "incomplete";
        expect(
          await (await stripeEvent("checkout.session.async_payment_succeeded", event)()).json(),
        ).toMatchObject({ applied: true });
        expect((await getAccount(env.DB, accountId))?.plan).toBe("free");
        expect(await report()).toEqual([
          [80, 1, 0, 0],
          [100, 1, 1, 0],
        ]);
        status = "active";
        expect(await (await stripeEvent("invoice.paid", { subscription })()).json()).toMatchObject({
          applied: true,
        });
      } else {
        expect(await (await deliver()).json()).toMatchObject({ applied: true });
        expect((await deliver()).status).toBe(200);
      }
      expect((await getAccount(env.DB, accountId))?.plan).toBe("starter");
      expect(await report()).toEqual([
        [80, 1, 0, 0],
        [100, 1, 1, 1],
      ]);
    },
  );

  it.each([true, false])(
    "counts each signup milestone once (first call before payment: %s)",
    async (activateFirst) => {
      const baseline = await funnelCounts();
      const saleBaseline = await funnelCounts(true);
      const checkoutByDay = new Map(
        (await funnelReport()).saleSignupCohort.data.map((row) => [row.day, row.checkoutReached]),
      );
      const delta = async () => (await funnelCounts()).map((count, i) => count - baseline[i]);
      const email = uniqueEmail();
      const source = activateFirst ? saleSource : undefined;
      const abandoned = await requestLink(email, undefined, source);
      const issued = await redeem(await requestLink(email, "pro", source));
      const key = issued.key!;
      const accountId = /Account <code>(acct_[a-z2-7]{16})/.exec(issued.body)![1];
      const cohortDay = await env.DB.prepare("SELECT funnel_day FROM accounts WHERE id = ?")
        .bind(accountId)
        .first<string>("funnel_day");
      if (!activateFirst) {
        await env.DB.prepare(`UPDATE signup_funnel_days SET signup_attempts = signup_attempts + 1,
        winter_sale_attempts = winter_sale_attempts + 1 WHERE day = ?`)
          .bind(cohortDay)
          .run();
      }
      const attempts = activateFirst ? 2 : 3;
      const reachedCheckout = async () => {
        const cohort = (await funnelReport()).saleSignupCohort.data.find(
          (row) => row.day === cohortDay,
        );
        expect(cohort).toBeDefined();
        return cohort!.checkoutReached - (checkoutByDay.get(cohort!.day) ?? 0);
      };
      expect((await redeem(abandoned)).status).toBe(403);
      const signInKey = (await redeem(await emailLink(email))).key!;
      expect((await call("/v1/admin/funnel", bearer(key))).status).toBe(401);
      expect((await call("/v1/prices/invalid?region=us", bearer(key))).status).toBe(404);
      expect((await call("/v1/account", bearer(key))).status).toBe(200);
      expect(await delta()).toEqual([attempts, 1, 0, 0, 0]);
      expect(await reachedCheckout()).toBe(0);
      const activate = async () => {
        const responses = await Promise.all(
          [key, signInKey].map((secret) =>
            call("/v1/prices/steam?region=us&limit=1", bearer(secret)),
          ),
        );
        expect(responses.map((response) => response.status)).toEqual([200, 200]);
      };
      if (activateFirst) {
        await activate();
        await expect.poll(delta).toEqual([attempts, 1, 1, 0, 0]);
        expect(await reachedCheckout()).toBe(0);
      }
      const subscription = `sub_${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`;
      const customer = `cus_${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`;
      let sessionId = "";
      stripeHttp.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith("/customers")) return Response.json({ id: customer, livemode: false });
        if (url.endsWith("/checkout/sessions")) {
          sessionId = `cs_test_${crypto.randomUUID().slice(0, 8)}`;
          expect(new URLSearchParams(String(init?.body)).get("line_items[0][price]")).toBe(
            "price_test_pro",
          );
          return Response.json({
            id: sessionId,
            url: `https://checkout.stripe.com/c/pay/${sessionId}`,
            livemode: false,
          });
        }
        return Response.json({
          id: subscription,
          livemode: false,
          customer,
          status: "active",
          items: { data: [{ price: { id: "price_test_pro" } }] },
        });
      };

      const startCheckout = () =>
        call("/v1/billing/checkout", {
          method: "POST",
          headers: { Authorization: `Bearer ${key}` },
          body: JSON.stringify({
            plan: "pro",
            successUrl: `${origin}/dashboard?checkout=success`,
            cancelUrl: `${origin}/dashboard?checkout=cancel`,
          }),
        });
      const checkout = await startCheckout();
      expect(checkout.status).toBe(201);
      expect(await checkout.json()).toMatchObject({
        checkoutUrl: expect.stringMatching(/^https:\/\/checkout\.stripe\.com\//),
      });
      expect(await reachedCheckout()).toBe(Number(activateFirst));
      expect(await delta()).toEqual([attempts, 1, Number(activateFirst), 0, 0]);

      if (activateFirst) {
        const expiredSessionId = sessionId;
        const expired = await stripeEvent("checkout.session.expired", {
          id: expiredSessionId,
          mode: "subscription",
        })();
        expect(await expired.json()).toMatchObject({ applied: true });
        expect(await reachedCheckout()).toBe(1);
        expect((await startCheckout()).status).toBe(201);
        expect(sessionId).not.toBe(expiredSessionId);
        expect(await reachedCheckout()).toBe(1);
      }

      const event = JSON.stringify({
        id: `evt_${crypto.randomUUID()}`,
        type: "checkout.session.completed",
        livemode: false,
        created: Math.floor(Date.now() / 1000),
        data: {
          object: {
            id: sessionId,
            mode: "subscription",
            payment_status: "paid",
            customer,
            subscription,
          },
        },
      });
      const deliver = async () =>
        call("/v1/billing/webhook", {
          method: "POST",
          body: event,
          headers: { "Stripe-Signature": await sign(event) },
        });
      const webhook = await deliver();
      expect(await webhook.json()).toEqual({ received: true, applied: true });
      expect((await deliver()).status).toBe(200);
      expect(await delta()).toEqual([attempts, 1, Number(activateFirst), 1, Number(activateFirst)]);
      await activate();
      await expect.poll(delta).toEqual([attempts, 1, 1, 1, 1]);
      expect((await funnelCounts(true)).map((count, i) => count - saleBaseline[i])).toEqual(
        activateFirst ? [2, 1, 1, 1, 1] : [1, 0, 0, 0, 0],
      );
      expect(await reachedCheckout()).toBe(Number(activateFirst));
      const privateReport = JSON.stringify(await funnelReport());
      for (const privateValue of [email, key, sessionId, customer, subscription])
        expect(privateReport).not.toContain(privateValue);

      const account = await call("/v1/account", bearer(key));
      expect(account.status).toBe(200);
      expect(await account.json()).toMatchObject({
        account: { plan: "pro", billing: { subscriptionActive: true } },
      });
      const usage = (await (await call("/v1/usage", bearer(key))).json()) as {
        plan: string;
        quota: { limit: number };
      };
      expect(usage.quota.limit).toBe(2_000_000);
    },
  );
});

async function sign(payload: string): Promise<string> {
  return signWith(payload, "whsec_test_only_secret");
}

async function signWith(payload: string, secret: string): Promise<string> {
  const timestamp = Math.floor(Date.now() / 1000);
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(`${timestamp}.${payload}`),
  );
  return `t=${timestamp},v1=${[...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
}

describe("Stripe live switch and display prices", () => {
  it("accepts live objects with a live key only where live is allowed", async () => {
    const live = {
      secretKey: "sk_live_abc",
      webhookSecret: "whsec_live",
      prices: { pro: "price_live_pro" },
      mode: "live" as const,
    };
    const fetcher = async (input: RequestInfo | URL) =>
      String(input).includes("subscriptions")
        ? Response.json({
            id: "sub_1",
            customer: "cus_1",
            status: "active",
            livemode: true,
            items: { data: [{ price: { id: "price_live_pro" } }] },
          })
        : Response.json({
            id: String(input).endsWith("/customers") ? "cus_1" : "cs_live_1",
            url: "https://checkout.stripe.com/c/pay/cs_live_1",
            livemode: true,
          });
    const input = {
      accountId: "acct_x",
      stripeCustomerId: null,
      email: null,
      plan: "pro",
      successUrl: `${origin}/s`,
      cancelUrl: `${origin}/c`,
    };
    await expect(createCheckoutSession(live, input, fetcher)).resolves.toMatchObject({
      sessionId: "cs_live_1",
    });
    await expect(fetchSubscription(live, "sub_1", fetcher)).resolves.toMatchObject({
      priceId: "price_live_pro",
    });
    const testObjects = (async () =>
      Response.json({ id: "cus_1", livemode: false })) as unknown as typeof fetch;
    await expect(createCheckoutSession(live, input, testObjects)).rejects.toMatchObject({
      code: "billing_unavailable",
    });
  });

  it("keeps Checkout closed until a Stripe event verifies under the webhook secret, and reports it in health", async () => {
    const fresh = { STRIPE_WEBHOOK_SECRET: "whsec_not_yet_proven" };
    const key = (await redeem(await requestLink(uniqueEmail()))).key!;
    const health = async () =>
      ((await (await call("/v1/health", undefined, fresh)).json()) as { billing: unknown }).billing;
    expect(await health()).toEqual({ mode: "test", deploy: "local", webhook: "unverified" });
    const body = JSON.stringify({
      plan: "starter",
      successUrl: `${origin}/dashboard`,
      cancelUrl: `${origin}/dashboard`,
    });
    const closed = await call(
      "/v1/billing/checkout",
      { method: "POST", headers: { Authorization: `Bearer ${key}` }, body },
      fresh,
    );
    expect(closed.status).toBe(503);
    expect(((await closed.json()) as { error: { code: string } }).error.code).toBe(
      "billing_unavailable",
    );
    const probe = (extra: Record<string, unknown> = {}) =>
      JSON.stringify({
        id: `evt_${crypto.randomUUID()}`,
        type: "checkout.session.expired",
        livemode: false,
        created: 1,
        data: {
          object: { id: "cs_probe", metadata: { purpose: "deploy_webhook_proof" }, ...extra },
        },
      });
    stripeHttp.fetch = async (input: RequestInfo | URL) =>
      String(input).endsWith("/checkout/sessions/cs_probe")
        ? Response.json({
            id: "cs_probe",
            status: "expired",
            url: null,
            livemode: false,
            metadata: { purpose: "deploy_webhook_proof", deploy: "local" },
          })
        : String(input).endsWith("/checkout/sessions/cs_old_deploy")
          ? Response.json({
              id: "cs_old_deploy",
              status: "expired",
              url: null,
              livemode: false,
              metadata: { purpose: "deploy_webhook_proof", deploy: "earlier-run.1" },
            })
          : Response.json({ error: {} }, { status: 404 });
    const deliver = async (
      payload: string,
      secret = "whsec_not_yet_proven",
      overrides: Partial<WorkerEnv> = fresh,
    ) =>
      call(
        "/v1/billing/webhook",
        {
          method: "POST",
          body: payload,
          headers: { "Stripe-Signature": await signWith(payload, secret) },
        },
        overrides,
      );
    expect((await deliver(probe(), "whsec_test_only_secret")).status).toBe(400);
    expect((await deliver(probe({ metadata: {} }))).status).toBe(200);
    expect((await deliver(probe({ id: "cs_other_account" }))).status).toBe(200);
    // A retried probe from an earlier deploy attempt (Stripe re-signs retries) proves nothing.
    expect((await deliver(probe({ id: "cs_old_deploy" }))).status).toBe(200);
    // A probe Stripe can't confirm yet is redelivered (503), not acknowledged without proof.
    const realProbe = stripeHttp.fetch;
    stripeHttp.fetch = async () => Response.json({ error: {} }, { status: 500 });
    expect((await deliver(probe())).status).toBe(503);
    stripeHttp.fetch = realProbe;
    expect(await health()).toEqual({ mode: "test", deploy: "local", webhook: "unverified" });
    expect(await (await deliver(probe())).json()).toEqual({
      received: true,
      applied: false,
      reason: "unknown_session",
    });
    expect(await health()).toEqual({ mode: "test", deploy: "local", webhook: "verified" });
    for (const next of [
      { ...fresh, BUILD_COMMIT: "next-commit" },
      { ...fresh, STRIPE_SECRET_KEY: "sk_test_rotated" },
    ]) {
      expect(
        ((await (await call("/v1/health", undefined, next)).json()) as { billing: unknown })
          .billing,
      ).toMatchObject({ mode: "test", webhook: "unverified" });
    }
    expect(
      (
        (await (await call("/v1/health", undefined, { STRIPE_SECRET_KEY: undefined })).json()) as {
          billing: unknown;
        }
      ).billing,
    ).toEqual({ mode: "off" });
  });

  describe("concurrent deliveries of a deploy's webhook probe", () => {
    const answer = (sessionId: string) =>
      Response.json({
        id: sessionId,
        status: "expired",
        url: null,
        livemode: false,
        metadata: { purpose: "deploy_webhook_proof", deploy: "local" },
      });
    const setup = (stripe: (sessionId: string, read: number) => Promise<Response>) => {
      const secret = `whsec_${crypto.randomUUID().replaceAll("-", "")}`;
      const reads: string[] = [];
      stripeHttp.fetch = async (input: RequestInfo | URL) => {
        const sessionId = String(input).split("/").pop()!;
        reads.push(sessionId);
        return stripe(sessionId, reads.length);
      };
      const deliver = async (sessionId: string) => {
        const payload = JSON.stringify({
          id: `evt_${sessionId}`,
          type: "checkout.session.expired",
          livemode: false,
          created: 1,
          data: { object: { id: sessionId, metadata: { purpose: "deploy_webhook_proof" } } },
        });
        const response = await call(
          "/v1/billing/webhook",
          {
            method: "POST",
            body: payload,
            headers: { "Stripe-Signature": await signWith(payload, secret) },
          },
          { STRIPE_WEBHOOK_SECRET: secret },
        );
        return response.status;
      };
      const webhook = async () =>
        (
          (await (
            await call("/v1/health", undefined, { STRIPE_WEBHOOK_SECRET: secret })
          ).json()) as { billing: { webhook: string } }
        ).billing.webhook;
      return { reads, deliver, webhook };
    };
    const slowly = () => new Promise((resolve) => setTimeout(resolve, 250));

    it("reads Stripe once for the same probe, and not at all once proof is stored", async () => {
      const { reads, deliver, webhook } = setup(async (sessionId) => {
        await slowly();
        return answer(sessionId);
      });
      expect(await Promise.all(Array.from({ length: 5 }, () => deliver("cs_same")))).toEqual(
        Array(5).fill(200),
      );
      expect(reads).toEqual(["cs_same"]);
      expect(await webhook()).toBe("verified");
      expect(await deliver("cs_same")).toBe(200);
      expect(reads).toEqual(["cs_same"]);
    });

    it("reads each distinct probe, so one that proves nothing cannot answer for another", async () => {
      const { reads, deliver, webhook } = setup(async (sessionId) => {
        await slowly();
        return sessionId === "cs_good"
          ? answer(sessionId)
          : Response.json({ error: {} }, { status: 404 });
      });
      expect(await Promise.all([deliver("cs_missing"), deliver("cs_good")])).toEqual([200, 200]);
      expect(reads.toSorted()).toEqual(["cs_good", "cs_missing"]);
      expect(await webhook()).toBe("verified");
    });

    it("asks Stripe to redeliver after a failed read, and the redelivery reads again", async () => {
      let down = true;
      const { reads, deliver, webhook } = setup(async (sessionId) => {
        await slowly();
        return down ? Response.json({ error: {} }, { status: 500 }) : answer(sessionId);
      });
      expect(await Promise.all([deliver("cs_retry"), deliver("cs_retry")])).toEqual([503, 503]);
      expect(await webhook()).toBe("unverified");
      const failed = reads.length;
      down = false;
      expect(await deliver("cs_retry")).toBe(200);
      expect(reads).toHaveLength(failed + 1);
      expect(await webhook()).toBe("verified");
    });

    it("reads for itself when the delivery it waits on never finishes", async () => {
      const { reads, deliver, webhook } = setup(async (sessionId, read) =>
        read === 1 ? new Promise<Response>(() => {}) : answer(sessionId),
      );
      void deliver("cs_lost");
      await vi.waitFor(() => expect(reads).toHaveLength(1));
      expect(await deliver("cs_lost")).toBe(200);
      expect(await webhook()).toBe("verified");
    });
  });

  it("acknowledges events of the other mode without applying them", async () => {
    const payload = JSON.stringify({
      id: "evt_mode",
      type: "customer.subscription.updated",
      livemode: false,
      created: 1,
      data: { object: { id: "sub_x" } },
    });
    const response = await call(
      "/v1/billing/webhook",
      { method: "POST", body: payload, headers: { "Stripe-Signature": await sign(payload) } },
      { KEY_ENV: "live", STRIPE_SECRET_KEY: "sk_live_abc" },
    );
    expect(await response.json()).toEqual({
      received: true,
      applied: false,
      reason: "mode_mismatch",
    });
  });

  it("formats recurring prices, including zero-decimal currencies", () => {
    expect(
      formatPrice({ unit_amount: 4900, currency: "usd", recurring: { interval: "month" } }),
    ).toBe("$49 / month");
    expect(
      formatPrice({ unit_amount: 4950, currency: "usd", recurring: { interval: "month" } }),
    ).toBe("$49.50 / month");
    expect(
      formatPrice({ unit_amount: 5000, currency: "jpy", recurring: { interval: "month" } }),
    ).toBe("¥5,000 / month");
    expect(
      formatPrice({ unit_amount: null, currency: "usd", recurring: { interval: "month" } }),
    ).toBeNull();
    expect(formatPrice({ unit_amount: 100, currency: "usd", recurring: null })).toBeNull();
  });

  it("reads plan prices from Stripe once and serves them from cache; failures fall back", async () => {
    const calls: string[] = [];
    const fetcher = async (input: RequestInfo | URL) => {
      calls.push(String(input));
      if (String(input).endsWith("price_test_pro"))
        return Response.json({
          livemode: false,
          unit_amount: 19900,
          currency: "usd",
          recurring: { interval: "month" },
        });
      return Response.json({ error: {} }, { status: 404 });
    };
    const store = new Map<string, Response>();
    const cache = {
      match: async (key: string) => store.get(key)?.clone(),
      put: async (key: string, value: Response) => void store.set(key, value),
    } as unknown as Cache;
    const config = {
      secretKey: "sk_test_x",
      prices: { starter: "price_test_starter", pro: "price_test_pro", business: "bad id" },
    };
    expect(await planAmounts(config, fetcher, cache)).toEqual({ pro: "$199 / month" });
    expect(await planAmounts(config, fetcher, cache)).toEqual({ pro: "$199 / month" });
    expect(calls.filter((url) => url.endsWith("price_test_pro"))).toHaveLength(1);
    expect(await planAmounts({ ...config, secretKey: undefined }, fetcher, cache)).toEqual({});
    const throwing = (async () => {
      throw new Error("down");
    }) as unknown as typeof fetch;
    expect(await planAmounts(config, throwing, undefined)).toEqual({});
    const liveObject = (async () =>
      Response.json({
        livemode: true,
        unit_amount: 1,
        currency: "usd",
        recurring: { interval: "month" },
      })) as unknown as typeof fetch;
    expect(await planAmounts(config, liveObject, undefined)).toEqual({});
  });

  it("shows Stripe prices and signup links on the pricing page", async () => {
    stripeHttp.fetch = async () =>
      Response.json({
        livemode: false,
        unit_amount: 4900,
        currency: "usd",
        recurring: { interval: "month" },
      });
    const body = await (await call("/pricing")).text();
    expect(body).toContain('href="/signup?plan=pro">Choose Pro');
    expect(body).toMatch(/\$49 \/ month|Price shown at checkout/);
  });
});

describe("one open Checkout per account", () => {
  const body = (plan: string, replaceSessionId?: string) =>
    JSON.stringify({
      plan,
      successUrl: `${origin}/dashboard?checkout=success`,
      cancelUrl: `${origin}/dashboard`,
      replaceSessionId,
    });
  const startCheckout = (key: string, plan = "starter", replaceSessionId?: string) =>
    call("/v1/billing/checkout", {
      method: "POST",
      headers: { Authorization: `Bearer ${key}` },
      body: body(plan, replaceSessionId),
    });

  function fakeStripe(states: Map<string, string>) {
    const log = {
      created: [] as string[],
      expired: [] as string[],
      read: [] as string[],
      expiresAt: [] as number[],
    };
    const attempts = new Map<string, Record<string, unknown>>();
    stripeHttp.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/customers"))
        return Response.json({ id: `cus_${crypto.randomUUID().slice(0, 8)}`, livemode: false });
      if (url.endsWith("/expire")) {
        const id = url.split("/").at(-2)!;
        if (states.get(id) !== "open") return Response.json({ error: {} }, { status: 400 });
        log.expired.push(id);
        states.set(id, "expired");
        return Response.json({ id, status: "expired", livemode: false });
      }
      if (url.endsWith("/checkout/sessions")) {
        const attempt = new Headers(init?.headers).get("Idempotency-Key")!;
        const prior = attempts.get(attempt);
        if (prior) return Response.json(prior);
        const id = `cs_test_${crypto.randomUUID().slice(0, 8)}`;
        const expiresAt = Number(new URLSearchParams(String(init?.body)).get("expires_at"));
        if (expiresAt < Date.now() / 1000 + 30 * 60)
          return Response.json({ error: { param: "expires_at" } }, { status: 400 });
        log.created.push(id);
        log.expiresAt.push(expiresAt);
        states.set(id, "open");
        // Stripe's own expiry (a little different from the one asked for) is what gets stored.
        const session = {
          id,
          url: `https://checkout.stripe.com/c/pay/${id}`,
          livemode: false,
          expires_at: expiresAt + 7,
        };
        attempts.set(attempt, session);
        return Response.json(session);
      }
      const id = decodeURIComponent(url.split("/").at(-1)!);
      if (url.includes("/subscriptions/")) {
        return Response.json({
          id,
          customer: "cus_x",
          status: states.get(id) ?? "active",
          livemode: false,
          items: { data: [{ price: { id: "price_test_pro" } }] },
        });
      }
      log.read.push(id);
      const [status, subscription] = (states.get(id) ?? "expired").split(":");
      return Response.json({
        id,
        status,
        subscription: subscription ?? null,
        url: status === "open" ? `https://checkout.stripe.com/c/pay/${id}` : null,
        livemode: false,
      });
    };
    return log;
  }

  const accountOf = async (key: string) =>
    ((await (await call("/v1/account", bearer(key))).json()) as { account: { id: string } }).account
      .id;
  const sessionRow = (id: string) =>
    env.DB.prepare("SELECT expires_at FROM checkout_sessions WHERE id = ?")
      .bind(id)
      .first<{ expires_at: number | null }>();

  it("asks Stripe for at least 30 minutes and stores the expiry it returns", async () => {
    const key = (await redeem(await requestLink(uniqueEmail()))).key!;
    const log = fakeStripe(new Map());
    const before = Math.floor(Date.now() / 1000);
    expect((await startCheckout(key)).status).toBe(201);
    expect(log.expiresAt[0]).toBeGreaterThanOrEqual(before + 30 * 60 + 60);
    expect((await sessionRow(log.created[0]))?.expires_at).toBe(log.expiresAt[0] + 7);
  });

  it("hands back the open session for the same plan and refuses another plan", async () => {
    const key = (await redeem(await requestLink(uniqueEmail()))).key!;
    const log = fakeStripe(new Map());
    const first = await startCheckout(key);
    expect(first.status).toBe(201);
    const id = log.created[0];
    const second = await startCheckout(key);
    expect(second.status).toBe(200);
    expect(await second.json()).toEqual({
      checkoutUrl: `https://checkout.stripe.com/c/pay/${id}`,
      sessionId: id,
      plan: "starter",
      reused: true,
    });
    const otherReturn = await call("/v1/billing/checkout", {
      method: "POST",
      headers: { Authorization: `Bearer ${key}` },
      body: JSON.stringify({
        plan: "starter",
        successUrl: "https://elsewhere.example/ok",
        cancelUrl: `${origin}/dashboard`,
      }),
    });
    expect(otherReturn.status).toBe(409);
    const other = await startCheckout(key, "pro");
    expect(other.status).toBe(409);
    expect(await other.json()).toMatchObject({
      error: { code: "checkout_pending", message: expect.stringContaining("Starter") },
      openCheckout: { plan: "starter", sessionId: id },
    });
    expect(log.created).toHaveLength(1);
  });

  it("only replaces the confirmed session and leaves one Stripe session open after concurrent switches", async () => {
    const key = (await redeem(await requestLink(uniqueEmail()))).key!;
    const states = new Map<string, string>();
    const log = fakeStripe(states);
    expect((await startCheckout(key)).status).toBe(201);
    const [old] = log.created;
    expect((await startCheckout(key, "pro", "cs_test_not_the_open_session")).status).toBe(409);
    expect(log.expired).toEqual([]);
    const [a, b] = await Promise.all([
      startCheckout(key, "pro", old),
      call("/v1/billing/checkout", {
        ...bearer(key),
        method: "POST",
        body: JSON.stringify({
          ...JSON.parse(body("pro", old)),
          cancelUrl: `${origin}/dashboard?source=other-tab`,
        }),
      }),
    ]);
    expect([a.status, b.status].sort()).toEqual([201, 409]);
    expect(log.expired).toEqual([old]);
    expect(log.created).toHaveLength(2);
    expect([...states.values()]).toEqual(["expired", "open"]);
    expect((await sessionRow(old))?.expires_at).toBe(0);
    expect((await startCheckout(key, "starter", old)).status).toBe(409);
    expect(log.expired).toEqual([old]);
  });

  it.each([
    ["complete:sub_paid_during_switch", 409],
    ["open", 502],
  ])(
    "keeps the previous session when expiration fails and Stripe reads %s",
    async (status, expected) => {
      const key = (await redeem(await requestLink(uniqueEmail()))).key!;
      const states = new Map<string, string>();
      const log = fakeStripe(states);
      expect((await startCheckout(key)).status).toBe(201);
      const [old] = log.created;
      const fake = stripeHttp.fetch;
      stripeHttp.fetch = async (input, init) => {
        if (String(input).endsWith("/expire")) {
          states.set(old, status);
          return Response.json({ error: {} }, { status: 400 });
        }
        return fake(input, init);
      };
      const response = await startCheckout(key, "pro", old);
      expect(response.status).toBe(expected);
      if (expected === 409)
        expect(await response.json()).toMatchObject({ error: { code: "checkout_processing" } });
      expect(log.created).toEqual([old]);
      expect((await sessionRow(old))?.expires_at).toBeGreaterThan(0);
    },
  );

  it("replays the same Stripe attempt after losing its response", async () => {
    const key = (await redeem(await requestLink(uniqueEmail()))).key!;
    const log = fakeStripe(new Map());
    const fake = stripeHttp.fetch;
    stripeHttp.fetch = async (input, init) => {
      const response = await fake(input, init);
      return String(input).endsWith("/checkout/sessions")
        ? Response.json({}, { status: 500 })
        : response;
    };
    expect((await startCheckout(key)).status).toBe(502);
    expect((await startCheckout(key, "pro")).status).toBe(409);
    stripeHttp.fetch = fake;
    const retried = await startCheckout(key);
    expect(retried.status).toBe(201);
    expect(await retried.json()).toMatchObject({ sessionId: log.created[0] });
    expect(log.created).toHaveLength(1);
  });

  const ageAttempt = async (key: string, seconds: number) =>
    env.DB.prepare("UPDATE checkout_attempts SET expires_at = expires_at - ? WHERE account_id = ?")
      .bind(seconds, await accountOf(key))
      .run();

  it.each(["starter", "pro"])(
    "opens a %s Checkout minutes after a Starter attempt never reached Stripe",
    async (plan) => {
      const key = (await redeem(await requestLink(uniqueEmail()))).key!;
      const log = fakeStripe(new Map());
      const fake = stripeHttp.fetch;
      stripeHttp.fetch = async () => {
        throw new TypeError("connection lost");
      };
      expect((await startCheckout(key)).status).toBe(502);
      stripeHttp.fetch = fake;
      await ageAttempt(key, 6 * 60);
      expect((await startCheckout(key, plan)).status).toBe(201);
      expect(log.created).toHaveLength(1);
    },
  );

  it("opens a Checkout minutes after Stripe failed to create the customer", async () => {
    const key = (await redeem(await requestLink(uniqueEmail()))).key!;
    const log = fakeStripe(new Map());
    const fake = stripeHttp.fetch;
    let failing = true;
    const failed = new Set<string | null>();
    // Stripe saves the first answer for an idempotency key and replays it, a 500 included.
    stripeHttp.fetch = async (input, init) => {
      const attempt = new Headers(init?.headers).get("Idempotency-Key");
      if (failing) failed.add(attempt);
      return failed.has(attempt) ? Response.json({}, { status: 500 }) : fake(input, init);
    };
    expect((await startCheckout(key)).status).toBe(502);
    failing = false;
    await ageAttempt(key, 6 * 60);
    expect((await startCheckout(key)).status).toBe(201);
    expect(log.created).toHaveLength(1);
  });

  it("preserves a held session even with explicit switch confirmation", async () => {
    const key = (await redeem(await requestLink(uniqueEmail()))).key!;
    const log = fakeStripe(new Map());
    expect((await startCheckout(key)).status).toBe(201);
    const [old] = log.created;
    await env.DB.prepare("UPDATE checkout_sessions SET expires_at = -1 WHERE id = ?")
      .bind(old)
      .run();
    const response = await startCheckout(key, "pro", old);
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: { code: "checkout_on_hold" } });
    expect(log.expired).toEqual([]);
    expect(log.created).toEqual([old]);
    expect((await sessionRow(old))?.expires_at).toBe(-1);
  });

  it("waits for the webhook when Stripe says a session was paid, however old and even without a stored expiry", async () => {
    const key = (await redeem(await requestLink(uniqueEmail()))).key!;
    await env.DB.prepare(
      "INSERT INTO checkout_sessions (id, account_id, plan, price_id, created_at) VALUES ('cs_test_paidlegacy', ?, 'pro', 'price_test_pro', ?)",
    )
      .bind(await accountOf(key), new Date(Date.now() - 3 * 86_400_000).toISOString())
      .run();
    const log = fakeStripe(new Map([["cs_test_paidlegacy", "complete:sub_paidlegacy"]]));
    const response = await startCheckout(key);
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: { code: "checkout_processing" } });
    expect(log.created).toHaveLength(0);
  });

  it("settles a backlog of old sessions before opening a new one", async () => {
    const key = (await redeem(await requestLink(uniqueEmail()))).key!;
    const accountId = await accountOf(key);
    for (let i = 0; i < 6; i++) {
      await env.DB.prepare(
        "INSERT INTO checkout_sessions (id, account_id, plan, price_id, created_at) VALUES (?, ?, 'pro', 'price_test_pro', ?)",
      )
        .bind(
          `cs_test_backlog${i}_${accountId}`,
          accountId,
          new Date(Date.now() - i * 1000).toISOString(),
        )
        .run();
    }
    const log = fakeStripe(new Map());
    const first = await startCheckout(key);
    expect(first.status).toBe(409);
    expect(log.created).toHaveLength(0);
    expect((await startCheckout(key)).status).toBe(201);
  });

  it("sets aside a paid session whose subscription has ended", async () => {
    const key = (await redeem(await requestLink(uniqueEmail()))).key!;
    await env.DB.prepare(
      "INSERT INTO checkout_sessions (id, account_id, plan, price_id, created_at) VALUES ('cs_test_failedpay', ?, 'pro', 'price_test_pro', ?)",
    )
      .bind(await accountOf(key), new Date().toISOString())
      .run();
    const log = fakeStripe(
      new Map([
        ["cs_test_failedpay", "complete:sub_failedpay"],
        ["sub_failedpay", "incomplete_expired"],
      ]),
    );
    expect((await startCheckout(key)).status).toBe(201);
    expect((await sessionRow("cs_test_failedpay"))?.expires_at).toBe(0);
    expect(log.created).toHaveLength(1);
  });

  it("withdraws its new session when a webhook links a subscription meanwhile", async () => {
    const key = (await redeem(await requestLink(uniqueEmail()))).key!;
    const accountId = await accountOf(key);
    const log = fakeStripe(new Map());
    const fake = stripeHttp.fetch;
    stripeHttp.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith("/checkout/sessions")) {
        await env.DB.prepare(
          "UPDATE accounts SET stripe_subscription_id = 'sub_linked_meanwhile' WHERE id = ?",
        )
          .bind(accountId)
          .run();
      }
      return fake(input, init);
    };
    const response = await startCheckout(key);
    expect(response.status).toBe(409);
    expect(log.expired).toEqual([log.created[0]]);
  });

  it("treats an empty Stripe answer as unreachable", async () => {
    const config = { secretKey: "sk_test_x", webhookSecret: "whsec_x", prices: {} };
    await expect(
      fetchCheckoutSession(config, "cs_test_x", async () => Response.json(null)),
    ).rejects.toMatchObject({ status: 502 });
    await expect(
      fetchSubscription(config, "sub_x", async () => Response.json(null)),
    ).rejects.toMatchObject({ status: 502 });
  });

  it("sets aside sessions Stripe has expired and opens a new one", async () => {
    const key = (await redeem(await requestLink(uniqueEmail()))).key!;
    await env.DB.prepare(
      "INSERT INTO checkout_sessions (id, account_id, plan, price_id, created_at, expires_at) VALUES ('cs_test_gone', ?, 'pro', 'price_test_pro', ?, ?)",
    )
      .bind(await accountOf(key), new Date().toISOString(), Math.floor(Date.now() / 1000) + 60)
      .run();
    const log = fakeStripe(new Map([["cs_test_gone", "expired"]]));
    expect((await startCheckout(key)).status).toBe(201);
    expect(log.read).toEqual(["cs_test_gone"]);
    expect((await sessionRow("cs_test_gone"))?.expires_at).toBe(0);
    expect(log.created).toHaveLength(1);
  });

  it("refuses to open a session when Stripe can't confirm the old one's state", async () => {
    const key = (await redeem(await requestLink(uniqueEmail()))).key!;
    await env.DB.prepare(
      "INSERT INTO checkout_sessions (id, account_id, plan, price_id, created_at) VALUES ('cs_test_unknown', ?, 'starter', 'price_test_starter', ?)",
    )
      .bind(await accountOf(key), new Date().toISOString())
      .run();
    let created = 0;
    stripeHttp.fetch = async (input: RequestInfo | URL) => {
      if (String(input).endsWith("/checkout/sessions")) created++;
      return Response.json({ error: {} }, { status: 500 });
    };
    expect((await startCheckout(key)).status).toBe(502);
    expect(created).toBe(0);
  });

  it("withdraws its own session when a parallel request opened one first", async () => {
    const key = (await redeem(await requestLink(uniqueEmail()))).key!;
    const accountId = await accountOf(key);
    const states = new Map<string, string>();
    const log = fakeStripe(states);
    const fake = stripeHttp.fetch;
    stripeHttp.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith("/checkout/sessions")) {
        await env.DB.prepare(
          "INSERT INTO checkout_sessions (id, account_id, plan, price_id, created_at, url, expires_at, success_url, cancel_url) VALUES ('cs_test_first', ?, 'starter', 'price_test_starter', ?, ?, ?, ?, ?)",
        )
          .bind(
            accountId,
            new Date().toISOString(),
            "https://checkout.stripe.com/c/pay/cs_test_first",
            Math.floor(Date.now() / 1000) + 2100,
            `${origin}/dashboard?checkout=success`,
            `${origin}/dashboard`,
          )
          .run();
        states.set("cs_test_first", "open");
      }
      return fake(input, init);
    };
    const response = await startCheckout(key);
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: { code: "checkout_pending" } });
    expect(log.expired).toEqual([log.created[0]]);
    stripeHttp.fetch = fake;
    expect(await (await startCheckout(key)).json()).toMatchObject({
      sessionId: "cs_test_first",
      reused: true,
    });
  });

  it("shows multi-interval prices only at checkout", () => {
    expect(
      formatPrice({
        unit_amount: 9900,
        currency: "usd",
        recurring: { interval: "month", interval_count: 3 },
      }),
    ).toBeNull();
    expect(
      formatPrice({
        unit_amount: 9900,
        currency: "usd",
        recurring: { interval: "year", interval_count: 1 },
      }),
    ).toBe("$99 / year");
  });
});
