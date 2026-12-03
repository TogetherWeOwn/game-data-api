import type { AccountRow } from "./accounts";
import { billingConfig, checkoutEnabled } from "./billing";
import type { WorkerEnv } from "./env";
import { HttpError } from "./http";
import type { BaseContext, Route } from "./routes";
import {
  browserId,
  checkFormOrigin,
  clientNetworkHashes,
  createSignupToken,
  QUIET_REFUSALS,
  formNonce,
  gateSignup,
  isSignupToken,
  normalizeEmail,
  paidPlan,
  readForm,
  redeemSignupToken,
  requestBrowserId,
  sendSignupEmail,
  signupDelivery,
} from "./signup";
import { assetResponse } from "./site/assets";
import { DASHBOARD_JS, SIGNUP_JS } from "./site/dashboard-js";
import { confirmPage, dashboardPage, keyIssuedPage, linkSentPage, messagePage, signupPage } from "./site/portal";

const TITLES: Record<number, string> = { 400: "Link not valid", 403: "Not allowed", 409: "Try again", 415: "Not allowed", 429: "Slow down", 503: "Not available" };

/** Renders a form page with a fresh nonce and sets the cookie that binds it to this browser. */
function withNonce(render: (nonce: string) => Response): Response {
  const { nonce, cookie } = formNonce();
  const response = render(nonce);
  response.headers.append("Set-Cookie", cookie);
  return response;
}

/** Form routes answer with pages, not JSON: HttpErrors become a message page. */
function pageRoute(method: "GET" | "POST", pattern: string, handler: (c: BaseContext) => Promise<Response>): Route {
  return {
    method,
    pattern,
    auth: "public",
    handler: async (c) => {
      try {
        return await handler(c);
      } catch (error) {
        if (!(error instanceof HttpError)) throw error;
        return messagePage(TITLES[error.status] ?? "Something went wrong", error.message, error.status, error.headers);
      }
    },
  };
}

export interface PortalDeps {
  syncLimiter(env: WorkerEnv, account: AccountRow): Promise<void>;
}

/** Self-serve signup, email sign-in and the key dashboard (GDA-PORTAL 2/2). */
export function portalRoutes(deps: PortalDeps): Route[] {
  return [
    pageRoute("GET", "/signup", async (c) =>
      withNonce((nonce) => signupPage({ plan: c.url.searchParams.get("plan"), open: signupDelivery(c.env) !== null, nonce })),
    ),
    pageRoute("POST", "/signup", async (c) => {
      const delivery = signupDelivery(c.env);
      if (!delivery) return withNonce((nonce) => signupPage({ plan: null, open: false, nonce, status: 503 }));
      await gateSignup(c.request, c.env, "request");
      const form = await readForm(c.request);
      checkFormOrigin(c.request, form, c.url.origin);
      const plan = paidPlan(form.get("plan"));
      const email = normalizeEmail(form.get("email"));
      if (!email) {
        const typed = (form.get("email") ?? "").slice(0, 254);
        return withNonce((nonce) => signupPage({ plan, open: true, nonce, status: 400, error: "Enter a valid email address.", email: typed }));
      }
      const browser = browserId(c.request);
      const networks = await clientNetworkHashes(c.env, c.request.headers.get("CF-Connecting-IP"));
      if (delivery === "email") {
        // Emailed links (production): every request gets the same page, whatever happened. A cap
        // refusal sends nothing, and the email goes out after the response, so neither the
        // status, the body, the cookie nor the response time shows whether an account exists or
        // the send failed (a failed send withdraws its link and logs `signup_email_failed`).
        try {
          const token = await createSignupToken(c.env.DB, email, plan, delivery, browser.id, Date.now(), networks);
          const link = `${c.url.origin}/signup/verify#token=${token}`;
          c.ctx.waitUntil(sendSignupEmail(c.env, email, link, token).catch(() => undefined));
        } catch (error) {
          if (!(error instanceof HttpError && QUIET_REFUSALS.has(error.code))) throw error;
        }
        const response = linkSentPage(email, null);
        response.headers.append("Set-Cookie", browser.cookie);
        return response;
      }
      const token = await createSignupToken(c.env.DB, email, plan, delivery, browser.id, Date.now(), networks);
      // The token rides in the fragment: browsers never send it, so no log records it.
      const link = `${c.url.origin}/signup/verify#token=${token}`;
      const response = linkSentPage(email, link);
      response.headers.append("Set-Cookie", browser.cookie);
      return response;
    }),
    // No database read here: mail scanners open links, and only the POST spends one.
    pageRoute("GET", "/signup/verify", async () => withNonce((nonce) => confirmPage(nonce))),
    pageRoute("POST", "/signup/verify", async (c) => {
      await gateSignup(c.request, c.env, "redeem");
      const form = await readForm(c.request);
      checkFormOrigin(c.request, form, c.url.origin);
      const token = form.get("token");
      if (!isSignupToken(token)) throw new HttpError(400, "link_invalid", "This link is not valid. Ask for a new one.");
      const redeemed = await redeemSignupToken(c.env, token, requestBrowserId(c.request), Date.now());
      if (redeemed.created) await deps.syncLimiter(c.env, redeemed.account);
      return keyIssuedPage({
        secret: redeemed.key.plaintext,
        accountId: redeemed.account.id,
        created: redeemed.created,
        plan: redeemed.plan,
      });
    }),
    pageRoute("GET", "/dashboard", async (c) => dashboardPage(checkoutEnabled(billingConfig(c.env)))),
    { method: "GET", pattern: "/assets/signup.js", auth: "public", handler: async () => assetResponse(SIGNUP_JS, "text/javascript; charset=utf-8") },
    { method: "GET", pattern: "/assets/dashboard.js", auth: "public", handler: async () => assetResponse(DASHBOARD_JS, "text/javascript; charset=utf-8") },
  ];
}
