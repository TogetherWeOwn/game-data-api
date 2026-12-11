import { PLANS } from "../plans";
import type { RecoveryKey } from "../signup";
import type { SignupSource } from "../signup-source";
import { CONTACT_EMAIL, html, page, type SafeHtml } from "./html";

const plansWithCheckout = ["starter", "pro", "business"] as const;

export function signupPage(options: {
  plan: string | null;
  source?: SignupSource | null;
  open: boolean;
  nonce: string;
  error?: string;
  email?: string;
  status?: number;
}): Response {
  const plan = plansWithCheckout.find((id) => id === options.plan) ?? null;
  return page(
    {
      title: "Get an API key · Game Data API",
      path: "/signup",
      status: options.status,
      cache: "no-store",
    },
    html`<h1>Get an API key</h1>
    ${
      options.open
        ? html`<p class="lead">Enter your email. We send a link that creates your free account and shows your key${plan ? html`; then you can start the ${PLANS[plan].name} plan from the dashboard` : ""}. Already have an account? The same link signs you in and issues a new key.</p>
    ${options.error ? html`<p class="notice" role="alert">${options.error}</p>` : ""}
    <form class="stack" method="post" action="/signup">
      <label for="email">Email</label>
      <input id="email" name="email" type="email" autocomplete="email" required maxlength="254" value="${options.email ?? ""}">
      <input type="hidden" name="nonce" value="${options.nonce}">
      ${plan ? html`<input type="hidden" name="plan" value="${plan}">` : ""}
      ${options.source ? html`<input type="hidden" name="source" value="${options.source}">` : ""}
      <p class="muted">By continuing you agree to the <a href="/terms">API Terms</a> and <a href="/privacy">Privacy Notice</a>.</p>
      <button class="button" type="submit">Email me a link</button>
    </form>`
        : html`<p class="notice" role="status">Self-serve signup is not open on this deployment yet. Email <a href="mailto:${CONTACT_EMAIL}">${CONTACT_EMAIL}</a> for a key.</p>`
    }`,
  );
}

export function linkSentPage(email: string, link: string | null, retryUrl: string): Response {
  return page(
    { title: "Check your email · Game Data API", path: "/signup", cache: "no-store" },
    html`<h1>Check your email</h1>
    ${
      link
        ? html`<p>Your sign-in link for <strong>${email}</strong> is ready. Open it in this browser: it works only here, once, for 30 minutes.</p>`
        : html`<p>If <strong>${email}</strong> can receive a sign-in link, it is on its way. Open it in this browser: it works only here, once, for 30 minutes.</p>
    <p class="muted">No email after a few minutes? Check spam, then try again in an hour. Links are limited per address and per network, so a request can be refused without notice. If it still doesn't arrive, <a href="/contact">contact us</a>.</p>`
    }
    <p><a href="${retryUrl}">Ask for a new link</a></p>
    ${
      link
        ? html`<p class="notice" role="note"><strong>Test environment:</strong> email delivery is off here, so the link is shown instead.</p>
    <p><a class="button" href="${link}">Open the sign-in link</a></p>`
        : ""
    }`,
  );
}

export function confirmPage(nonce: string, billing = false, signupQuery = ""): Response {
  const path = billing ? "/dashboard/billing" : "/signup";
  const query = billing ? "" : signupQuery;
  return page(
    {
      title: billing ? "Confirm billing access · Game Data API" : "Confirm sign-in · Game Data API",
      path,
      cache: "no-store",
      script: "/assets/signup.js",
    },
    html`<h1>Confirm</h1>
    <p>${billing ? "Confirm to open a secure Stripe session for your subscription." : "Continue to create your account, or sign in, and see your API key."}</p>
    <form method="post" action="${path}/verify${query}" id="confirm-form">
      <input type="hidden" name="token" id="token">
      <input type="hidden" name="nonce" value="${nonce}">
      <button class="button" type="submit" id="confirm-button" disabled>${billing ? "Confirm billing access" : "Show my API key"}</button>
    </form>
    <p class="muted" id="no-token" hidden>This link is incomplete. Open the full link from your email, or <a href="${path}${query}">ask for a new one</a>.</p>
    <noscript><p class="notice">This step needs JavaScript, so the link's secret never leaves your browser until you confirm.</p></noscript>`,
  );
}

export function replaceKeyPage(
  formId: string,
  nonce: string,
  keys: RecoveryKey[],
  selectionChanged: boolean,
  signupQuery: string,
): Response {
  return page(
    {
      title: "Replace an API key · Game Data API",
      path: "/signup",
      status: 409,
      cache: "no-store",
    },
    html`<h1>Replace an API key</h1>
    <p>Your account is at its active key limit. Choose a key to revoke and receive a replacement.</p>
    ${selectionChanged && html`<p role="alert">That key is no longer available to replace. Choose a key from the updated list.</p>`}
    <form class="stack" method="post" action="/signup/verify${signupQuery}">
      <input type="hidden" name="recovery" value="${formId}">
      <input type="hidden" name="nonce" value="${nonce}">
      <div>
        <label for="replace-key">Key to revoke (required)</label>
        <select id="replace-key" name="replace_key" required>
          <option value="" selected disabled>Choose an active key</option>
          ${keys.map((key) => html`<option value="${key.id}">${key.name || "Unnamed key"} · ${key.id} · ends ${key.last4} · ${key.created_at.slice(0, 10)}${key.grace_until ? ` · Previous key works until ${key.grace_until}` : ""}</option>`)}
        </select>
      </div>
      <button class="button" type="submit">Revoke selected key and show replacement</button>
    </form>`,
  );
}

export function billingRequestPage(
  nonce: string,
  available: boolean,
  error?: string,
  upgrade = false,
): Response {
  return page(
    {
      title: "Manage billing · Game Data API",
      path: "/dashboard/billing",
      cache: "no-store",
      status: available ? (error ? 400 : 200) : 503,
    },
    html`<h1>${upgrade ? "Upgrade to Pro" : "Manage billing"}</h1>
    ${
      available
        ? html`<p>Verify your account email to ${upgrade ? "review and confirm the Pro upgrade in Stripe" : "update your payment method or cancel your subscription in Stripe"}.</p>
    ${error ? html`<p class="notice" role="alert">${error}</p>` : ""}
    <form class="stack" method="post" action="/dashboard/billing">
      <label for="email">Account email</label>
      <input id="email" name="email" type="email" autocomplete="email" required maxlength="254">
      <input type="hidden" name="nonce" value="${nonce}">
      ${upgrade ? html`<input type="hidden" name="upgrade" value="pro">` : ""}
      <button class="button" type="submit">Email me a billing link</button>
    </form>`
        : html`<p>Online billing management is currently unavailable. <a href="/contact">Contact us</a> for help with your subscription.</p>`
    }`,
  );
}

export function billingLinkSentPage(email: string): Response {
  return page(
    { title: "Check your email · Game Data API", path: "/dashboard/billing", cache: "no-store" },
    html`<h1>Check your email</h1>
    <p>If <strong>${email}</strong> belongs to an eligible account, a billing link is on its way. Open it in this browser within 30 minutes.</p>
    <p class="muted">Check spam if the link does not arrive. If you still need help, <a href="/contact">contact us</a>.</p>`,
  );
}

export function stripePortalPage(url: string, upgrade: boolean): Response {
  return page(
    { title: "Continue to Stripe · Game Data API", path: "/dashboard/billing", cache: "no-store" },
    html`<h1>${upgrade ? "Review your Pro upgrade" : "Manage your subscription"}</h1>
    <p>${upgrade ? "Stripe shows the amount due and your new monthly price before you confirm." : "In Stripe, you can update your payment method or cancel at the end of your current billing period."}</p>
    <p><a class="button" href="${url}" rel="noreferrer">Continue to Stripe</a></p>`,
  );
}

export function keyIssuedPage(options: {
  origin: string;
  secret: string;
  accountId: string;
  created: boolean;
  plan: string | null;
  replaced: boolean;
}): Response {
  const next = options.plan ? `/dashboard?plan=${options.plan}` : "/dashboard";
  const firstRequest = `${options.origin}/v1/prices/steam?region=us&limit=1`;
  return page(
    {
      title: "Your API key · Game Data API",
      path: "/signup",
      cache: "no-store",
      script: "/assets/dashboard.js",
    },
    html`<h1>${options.created ? "Your account is ready" : "You're signed in"}</h1>
    ${options.replaced && html`<p>Your selected key was revoked. Other keys keep their existing rotation deadlines.</p>`}
    <p>Account <code>${options.accountId}</code>. Copy your API key now: we store only its hash and cannot show it again.</p>
    <p class="card secret" id="issued-key" data-key="${options.secret}">${options.secret}</p>
    <h2>Make your first API call</h2>
    <p>Set <code>GDA_KEY</code> to the key above in your terminal, then fetch the current US Steam price list.</p>
    <pre><code>curl --fail-with-body -H "Authorization: Bearer $GDA_KEY" \\
  "${firstRequest}"</code></pre>
    <p class="actions"><a class="button" href="${next}" id="to-dashboard">${options.plan ? "Review your plan in the dashboard" : "Open the dashboard"}</a> <a class="button secondary" href="/docs#quick-start">More request examples</a></p>
    <p class="muted">Keep the key on your server. If it leaks, rotate or revoke it from the dashboard.</p>`,
  );
}

export function messagePage(
  title: string,
  message: string,
  status: number,
  headers: Record<string, string> = {},
  path = "/signup",
  retryUrl = path,
): Response {
  const response = page(
    { title: `${title} · Game Data API`, path, status, cache: "no-store" },
    html`<h1>${title}</h1><p role="alert">${message}</p><p><a href="${retryUrl}">Ask for a new link</a> or <a href="/contact">contact us</a>.</p>`,
  );
  for (const [name, value] of Object.entries(headers)) response.headers.set(name, value);
  return response;
}

function planButtons(): SafeHtml {
  return html`${plansWithCheckout.map((id) => html`<button class="button secondary" type="button" data-checkout="${id}">${PLANS[id].name}</button> `)}`;
}

export function dashboardPage(checkoutOpen: boolean, billingAvailable: boolean): Response {
  return page(
    {
      title: "Dashboard · Game Data API",
      path: "/dashboard",
      cache: "no-store",
      script: "/assets/dashboard.js",
    },
    html`<h1>Dashboard</h1>
    <section id="signin" aria-labelledby="signin-title">
      <h2 id="signin-title">Use your API key</h2>
      <p>The dashboard talks to the API with your key. It stays in this browser tab only and is cleared when you close it.</p>
      <form class="stack" id="key-form">
        <label for="key">API key</label>
        <input id="key" type="password" autocomplete="off" spellcheck="false" required pattern="gda_(test|live)_[a-z2-7]{16}_[0-9A-Za-z]{38}">
        <button class="button" type="submit" id="key-submit" disabled>Open dashboard</button>
      </form>
      <noscript><p class="notice">The dashboard needs JavaScript.</p></noscript>
      <p class="muted">Lost your key? <a href="/signup">Get a sign-in link by email</a>. At the key limit, you can choose a key to replace.</p>
      ${billingAvailable ? html`<p>Already subscribed? <a href="/dashboard/billing">Manage billing</a> with your account email.</p>` : ""}
    </section>
    <div id="app" hidden>
      <p class="actions"><button class="button secondary" type="button" id="signout">Forget key in this tab</button></p>
      <p id="status" role="status" aria-live="polite"></p>
      <div id="checkout-return" class="notice" hidden>
        <p id="checkout-status" role="status"></p>
        <p id="checkout-check-again" hidden><a href="/dashboard?checkout=success">Check plan again</a> or <a href="/contact">contact support</a>.</p>
      </div>
      <section id="first-price" aria-labelledby="first-price-title" hidden>
        <h2 id="first-price-title">Check your first price</h2>
        <p>Use your API key to fetch one US Steam price. This uses one request from your monthly quota.</p>
        <button class="button" type="button" id="check-price">Check a Steam price</button>
        <p id="price-result" role="status"></p>
      </section>
      <section aria-labelledby="account-title">
        <h2 id="account-title">Account</h2>
        <dl id="account"></dl>
      </section>
      <section aria-labelledby="usage-title">
        <h2 id="usage-title">Data usage this month</h2>
        <p>Data requests count toward your account’s monthly quota and each key’s per-minute limit. You can still view your account, check usage, manage keys and start checkout at zero data quota. These actions share a separate limit of 120 requests per minute across all keys on your account.</p>
        <dl id="usage"></dl>
        <p>To handle bursts of traffic, the API reserves blocks of requests called leases. A lease can include requests already served, and the API cannot tell until it settles. For example, a grant of 8 requests shows as 8 reserved and takes 8 out of available quota. When the lease settles with 5 unused, 3 move into requests used and 5 become available again. A lease used up completely settles a few minutes after it expires, once your account makes another data request. Requests used only grows within a month.</p>
        <p class="muted">The figures above come from <a href="/docs#get-v1-usage"><code>GET /v1/usage</code></a>. Available quota is the monthly limit minus requests used minus lease reservations, with a minimum of zero.</p>
        <p id="limit-upgrade" class="notice" hidden><span id="limit-upgrade-message"></span> <a id="limit-upgrade-link" href="/pricing">Compare plans</a></p>
      </section>
      <section aria-labelledby="plan-title" id="upgrade">
        <h2 id="plan-title">Plan</h2>
        ${
          checkoutOpen
            ? html`<p id="upgrade-offer" hidden>Choose a monthly plan to continue to Stripe Checkout. ${planButtons()} <span id="checkout-switch"></span></p>`
            : html`<p>Paid plans are not open for checkout here. <a href="/contact">Contact us</a>.</p>`
        }
        <p id="plan-upgrade" hidden><a id="plan-upgrade-link" class="button" href="/dashboard/billing?upgrade=pro">Review Pro upgrade</a></p>
        <p id="plan-manage" hidden>${
          billingAvailable
            ? html`<a class="button secondary" href="/dashboard/billing">Manage billing</a> Update your payment method or cancel at period end.`
            : html`For help with your subscription, <a href="/contact">contact us</a>.`
        }</p>
        <p><a href="/pricing">Compare plans</a></p>
      </section>
      <section aria-labelledby="keys-title">
        <h2 id="keys-title">API keys</h2>
        <div id="new-key" class="notice" hidden>
          <p><strong>New key.</strong> Copy it now; it is not shown again.</p>
          <p class="secret" id="new-key-value"></p>
        </div>
        <table>
          <thead><tr><th scope="col">Name</th><th scope="col">Key</th><th scope="col">Status</th><th scope="col">Created</th><th scope="col">Actions</th></tr></thead>
          <tbody id="keys"></tbody>
        </table>
        <form class="stack" id="create-key">
          <label for="key-name">New key name (optional)</label>
          <input id="key-name" name="name" type="text" maxlength="100">
          <button class="button secondary" type="submit">Create key</button>
        </form>
      </section>
    </div>`,
  );
}
