import type { AccountRow } from "./accounts";
import { billingConfig, type BillingConfig } from "./billing";
import { checkoutAdvertised } from "./billing-proof";
import {
  billingManagementAvailable,
  billingUpgradeAvailable,
  issueBillingLink,
  redeemBillingLink,
} from "./billing-portal";
import type { WorkerEnv } from "./env";
import { HttpError } from "./http";
import { isKeyId } from "./keys";
import type { BaseContext, Route } from "./routes";
import { signupSource } from "./signup-source";
import {
  browserId,
  checkFormOrigin,
  clientNetworkHashes,
  createSignupToken,
  issueEmailedLink,
  formNonce,
  gateSignup,
  isSignupToken,
  normalizeEmail,
  paidPlan,
  readForm,
  readRecoveryForm,
  recoveryForm,
  redeemSignupToken,
  requestBrowserId,
  signupDelivery,
  signupQuery,
  signupVerificationLink,
} from "./signup";
import { assetResponse } from "./site/assets";
import { DASHBOARD_JS, SIGNUP_JS } from "./site/dashboard-js";
import {
  billingLinkSentPage,
  billingRequestPage,
  confirmPage,
  dashboardPage,
  keyIssuedPage,
  linkSentPage,
  messagePage,
  replaceKeyPage,
  signupPage,
  stripePortalPage,
} from "./site/portal";

const TITLES: Record<number, string> = {
  400: "Link not valid",
  403: "Not allowed",
  409: "Try again",
  415: "Not allowed",
  429: "Slow down",
  503: "Not available",
};

function withNonce(render: (nonce: string) => Response): Response {
  const { nonce, cookie } = formNonce();
  const response = render(nonce);
  response.headers.append("Set-Cookie", cookie);
  return response;
}

function verificationQuery(url: URL): string {
  const plans = url.searchParams.getAll("plan");
  return signupQuery(
    plans.length === 1 ? paidPlan(plans[0]) : null,
    signupSource(url.searchParams),
  );
}

function pageRoute(
  method: "GET" | "POST",
  pattern: string,
  handler: (c: BaseContext) => Promise<Response>,
): Route {
  return {
    method,
    pattern,
    auth: "public",
    handler: async (c) => {
      try {
        return await handler(c);
      } catch (error) {
        if (!(error instanceof HttpError)) throw error;
        const requestLink = pattern.startsWith("/dashboard/billing")
          ? "/dashboard/billing"
          : "/signup";
        const query = pattern === "/signup/verify" ? verificationQuery(c.url) : "";
        return messagePage(
          TITLES[error.status] ?? "Something went wrong",
          error.message,
          error.status,
          error.headers,
          requestLink,
          requestLink + query,
        );
      }
    },
  };
}

export interface PortalDeps {
  syncLimiter(env: WorkerEnv, account: AccountRow): Promise<void>;
  propagateKeyEnd(
    c: BaseContext,
    accountId: string,
    keyId: string,
    at: number,
    code: "key_revoked",
  ): Promise<void>;
  webhookProven(env: WorkerEnv, config: BillingConfig): Promise<boolean>;
}

export function portalRoutes(deps: PortalDeps): Route[] {
  return [
    pageRoute("GET", "/signup", async (c) =>
      withNonce((nonce) =>
        signupPage({
          plan: c.url.searchParams.get("plan"),
          source: signupSource(c.url.searchParams),
          open: signupDelivery(c.env) !== null,
          nonce,
        }),
      ),
    ),
    pageRoute("POST", "/signup", async (c) => {
      const delivery = signupDelivery(c.env);
      if (!delivery)
        return withNonce((nonce) => signupPage({ plan: null, open: false, nonce, status: 503 }));
      await gateSignup(c.request, c.env, "request");
      const form = await readForm(c.request);
      checkFormOrigin(c.request, form, c.url.origin);
      const plan = paidPlan(form.get("plan"));
      const source = signupSource(form);
      const email = normalizeEmail(form.get("email"));
      if (!email) {
        const typed = (form.get("email") ?? "").slice(0, 254);
        return withNonce((nonce) =>
          signupPage({
            plan,
            source,
            open: true,
            nonce,
            status: 400,
            error: "Enter a valid email address.",
            email: typed,
          }),
        );
      }
      const browser = browserId(c.request);
      const ip = c.request.headers.get("CF-Connecting-IP");
      const retryUrl = "/signup" + signupQuery(plan, source);
      if (delivery === "email") {
        const now = Date.now();
        c.ctx.waitUntil(
          issueEmailedLink(c.env, email, plan, browser.id, now, ip, c.url.origin, source),
        );
        const response = linkSentPage(email, null, retryUrl);
        response.headers.append("Set-Cookie", browser.cookie);
        return response;
      }
      const networks = await clientNetworkHashes(c.env, ip);
      const token = await createSignupToken(
        c.env.DB,
        email,
        plan,
        delivery,
        browser.id,
        Date.now(),
        networks,
        source,
      );
      const link = signupVerificationLink(c.url.origin, token, plan, source);
      const response = linkSentPage(email, link, retryUrl);
      response.headers.append("Set-Cookie", browser.cookie);
      return response;
    }),
    // No database read here: mail scanners open links, and only the POST spends one.
    pageRoute("GET", "/signup/verify", async (c) =>
      withNonce((nonce) => confirmPage(nonce, false, verificationQuery(c.url))),
    ),
    pageRoute("POST", "/signup/verify", async (c) => {
      await gateSignup(c.request, c.env, "redeem");
      const form = await readForm(c.request);
      const nonce = checkFormOrigin(c.request, form, c.url.origin);
      const replaceKeyId = form.get("replace_key");
      if (replaceKeyId !== null && !isKeyId(replaceKeyId)) {
        throw new HttpError(
          400,
          "invalid_key_choice",
          "Choose a key from the recovery form and try again.",
        );
      }
      const continuation =
        replaceKeyId === null ? null : await readRecoveryForm(c.request, form.get("recovery"));
      const token = replaceKeyId === null ? form.get("token") : continuation?.token;
      if (!isSignupToken(token))
        throw new HttpError(
          400,
          "link_invalid",
          "Open the full link from your email and try again.",
        );
      const redeemed = await redeemSignupToken(
        c.env,
        token,
        requestBrowserId(c.request),
        Date.now(),
        replaceKeyId,
      );
      if (redeemed.kind === "choose_key") {
        const recovery = await recoveryForm(token);
        const response = replaceKeyPage(
          recovery.formId,
          nonce,
          redeemed.keys,
          redeemed.selectionChanged,
          verificationQuery(c.url),
        );
        response.headers.append("Set-Cookie", recovery.cookie);
        return response;
      }
      if (redeemed.created) await deps.syncLimiter(c.env, redeemed.account);
      if (redeemed.replacedKeyId !== null) {
        await deps.propagateKeyEnd(
          c,
          redeemed.account.id,
          redeemed.replacedKeyId,
          Date.now(),
          "key_revoked",
        );
      }
      const response = keyIssuedPage({
        origin: c.url.origin,
        secret: redeemed.key.plaintext,
        accountId: redeemed.account.id,
        created: redeemed.created,
        plan: redeemed.plan,
        replaced: redeemed.replacedKeyId !== null,
      });
      if (continuation) response.headers.append("Set-Cookie", continuation.clearCookie);
      return response;
    }),
    pageRoute("GET", "/dashboard", async (c) =>
      dashboardPage(await checkoutAdvertised(c.env), billingManagementAvailable(c.env)),
    ),
    pageRoute("GET", "/dashboard/billing", async (c) =>
      withNonce((nonce) =>
        c.url.searchParams.get("upgrade") === "pro"
          ? billingRequestPage(nonce, billingUpgradeAvailable(c.env), undefined, true)
          : billingRequestPage(nonce, billingManagementAvailable(c.env)),
      ),
    ),
    pageRoute("POST", "/dashboard/billing", async (c) => {
      if (!billingManagementAvailable(c.env) && !billingUpgradeAvailable(c.env))
        return billingRequestPage("", false);
      await gateSignup(c.request, c.env, "billing-request");
      const form = await readForm(c.request);
      checkFormOrigin(c.request, form, c.url.origin);
      const upgrade = form.get("upgrade") === "pro";
      if (upgrade ? !billingUpgradeAvailable(c.env) : !billingManagementAvailable(c.env))
        return billingRequestPage("", false, undefined, upgrade);
      const email = normalizeEmail(form.get("email"));
      if (!email)
        return withNonce((nonce) =>
          billingRequestPage(nonce, true, "Enter a valid email address.", upgrade),
        );
      const browser = browserId(c.request);
      c.ctx.waitUntil(
        issueBillingLink(c.env, email, browser.id, c.url.origin, Date.now(), upgrade),
      );
      const response = billingLinkSentPage(email);
      response.headers.append("Set-Cookie", browser.cookie);
      return response;
    }),
    // Mail scanners can open the landing page without spending the link.
    pageRoute("GET", "/dashboard/billing/verify", async (c) =>
      billingManagementAvailable(c.env) || billingUpgradeAvailable(c.env)
        ? withNonce((nonce) => confirmPage(nonce, true))
        : billingRequestPage("", false),
    ),
    pageRoute("POST", "/dashboard/billing/verify", async (c) => {
      if (!billingManagementAvailable(c.env) && !billingUpgradeAvailable(c.env))
        return billingRequestPage("", false);
      await gateSignup(c.request, c.env, "billing-redeem");
      const form = await readForm(c.request);
      checkFormOrigin(c.request, form, c.url.origin);
      if (!(await deps.webhookProven(c.env, billingConfig(c.env)))) {
        throw new HttpError(
          503,
          "billing_unavailable",
          "Billing is starting up. Try again in a few minutes.",
          { "Retry-After": "60" },
        );
      }
      const { url, upgrade } = await redeemBillingLink(
        c.env,
        form.get("token") ?? "",
        requestBrowserId(c.request),
        c.url.origin,
        Date.now(),
      );
      return stripePortalPage(url, upgrade);
    }),
    {
      method: "GET",
      pattern: "/assets/signup.js",
      auth: "public",
      handler: async () => assetResponse(SIGNUP_JS, "text/javascript; charset=utf-8"),
    },
    {
      method: "GET",
      pattern: "/assets/dashboard.js",
      auth: "public",
      handler: async () => assetResponse(DASHBOARD_JS, "text/javascript; charset=utf-8"),
    },
  ];
}
