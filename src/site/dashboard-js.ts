/**
 * Dashboard script, served as /assets/dashboard.js (CSP: script-src 'self'). It calls the
 * public API with the customer's own key, kept in sessionStorage for this tab only. All
 * output goes through textContent; nothing is parsed as HTML.
 */
import { PLANS } from "../plans";

export const DASHBOARD_JS = `const STORE = "gda.key";
// The free quota, to tell a free account from one whose upgrade hasn't reached the key cache yet.
const FREE_QUOTA = ${PLANS.free.monthlyQuota};
const PLAN_NAMES = ${JSON.stringify({ starter: PLANS.starter.name, pro: PLANS.pro.name })};
const $ = (id) => document.getElementById(id);
const number = new Intl.NumberFormat("en-US");
// Bumped on sign-out and key change; responses for an older key are dropped.
let generation = 0;

const issued = $("issued-key");
// Browsers can copy sessionStorage when a new tab has an opener.
if (window.opener) {
  sessionStorage.removeItem(STORE);
  window.opener = null;
}
if (issued && issued.dataset.key) sessionStorage.setItem(STORE, issued.dataset.key);
if ($("key-form")) start();

function currentKey() {
  return sessionStorage.getItem(STORE);
}

async function api(method, path, body, signal) {
  const started = generation;
  const response = await fetch(path, {
    method,
    mode: "same-origin",
    redirect: "error",
    signal,
    headers: { Authorization: "Bearer " + currentKey(), ...(body ? { "Content-Type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await response.json().catch(() => ({}));
  if (started !== generation) throw Object.assign(new Error("stale"), { stale: true });
  if (!response.ok) {
    const error = new Error((data.error && data.error.message) || "Request failed (" + response.status + ")");
    error.status = response.status;
    error.code = data.error && data.error.code;
    error.help = data.error && data.error.help;
    error.openCheckout = data.openCheckout;
    error.requestId = response.headers.get("X-Request-Id");
    throw error;
  }
  return data;
}

function say(text) {
  $("status").textContent = text;
}

function withRequestId(message, requestId) {
  return requestId ? message + " (Request ID " + requestId + ")" : message;
}

function fill(list, rows) {
  list.replaceChildren(...rows.flatMap(([term, value]) => {
    const dt = document.createElement("dt");
    dt.textContent = term;
    const dd = document.createElement("dd");
    dd.textContent = value;
    return [dt, dd];
  }));
}

function showNewKey(secret) {
  $("new-key-value").textContent = secret;
  $("new-key").hidden = false;
}

function button(label, onClick) {
  const element = document.createElement("button");
  element.type = "button";
  element.className = "button secondary";
  element.textContent = label;
  element.addEventListener("click", onClick);
  return element;
}

async function load() {
  // Usage never spends quota; account and key reads do. Show usage and the upgrade offer
  // even when the month's quota is used up.
  const usage = await api("GET", "/v1/usage");
  $("first-price").hidden = usage.plan !== "free";
  fill($("usage"), [
    ["Used", number.format(usage.quota.used) + " of " + number.format(usage.quota.limit)],
    ["Remaining", number.format(usage.quota.remaining)],
    ["Resets", new Date(usage.quota.resetsAt).toLocaleString()],
  ]);
  const upgrade = usage.upgrade;
  $("limit-upgrade").hidden = !upgrade;
  $("plan-upgrade").hidden = !upgrade || upgrade.action === "checkout";
  if (upgrade) {
    const name = PLAN_NAMES[upgrade.nextPlan];
    $("limit-upgrade-message").textContent = upgrade.threshold === 100
      ? "You've reached this month's request quota."
      : "You've used at least 80% of this month's request quota.";
    $("limit-upgrade-link").href = upgrade.url;
    $("limit-upgrade-link").textContent = "See " + name + " pricing";
    const action = $("plan-upgrade-link");
    action.href = upgrade.action === "subscription" ? "/dashboard/billing?upgrade=pro" : "/contact";
    action.textContent = upgrade.action === "subscription" ? "Review Pro upgrade" : "Contact us about " + name;
  }
  for (const choice of document.querySelectorAll("[data-checkout]")) {
    choice.hidden = usage.plan === "starter" && choice.dataset.checkout === "starter";
  }
  const offer = $("upgrade-offer");
  let details;
  try {
    details = await Promise.all([api("GET", "/v1/account"), api("GET", "/v1/keys")]);
  } catch (error) {
    if (error.status !== 429) throw error;
    // A cached plan can lag the limiter immediately after a plan change.
    const free = usage.plan === "free" && usage.quota.limit === FREE_QUOTA;
    if (offer) offer.hidden = upgrade ? upgrade.action !== "checkout" : !free;
    $("plan-manage").hidden = free;
    const message = error.code === "quota_exceeded"
      ? "This month's quota is used up, so keys can't be listed until it resets. " +
          (free && offer ? "You can still upgrade." : "Contact us to raise it.")
      : "This key hit its per-minute rate limit. Retry in a minute." + (free && offer ? " Upgrade for a higher per-key limit." : "");
    say(withRequestId(message, error.requestId));
    return;
  }
  const [{ account, keyId }, keys] = details;
  fill($("account"), [
    ["Account ID", account.id],
    ["Email", account.email || "—"],
    ["Plan", account.plan.charAt(0).toUpperCase() + account.plan.slice(1)],
    ["Status", account.status],
    ["Rate limit", number.format(account.limits.requestsPerMinute) + " requests a minute per key"],
  ]);
  const canCheckout = !account.billing.subscriptionActive && (account.plan === "free" || upgrade?.action === "checkout");
  if (offer) offer.hidden = !canCheckout;
  $("plan-manage").hidden = canCheckout;
  const rows = keys.data.map((key) => {
    const row = document.createElement("tr");
    const cells = [key.name || "—", key.prefix + "…" + key.last4 + (key.id === keyId ? " (this tab)" : ""), key.status + (key.expiresAt ? " until " + new Date(key.expiresAt).toLocaleString() : ""), new Date(key.createdAt).toLocaleDateString()];
    for (const text of cells) {
      const cell = document.createElement("td");
      cell.textContent = text;
      row.append(cell);
    }
    const actions = document.createElement("td");
    if (key.status === "active" && !key.expiresAt) {
      actions.append(
        button("Rotate", () => rotate(key.id, key.id === keyId)),
        " ",
        button("Revoke", () => revoke(key.id, key.id === keyId)),
      );
    }
    row.append(actions);
    return row;
  });
  $("keys").replaceChildren(...rows);
}

async function run(action, report = say) {
  try {
    await action();
  } catch (error) {
    if (error.stale) return;
    const message = withRequestId(error.message, error.requestId);
    if (error.status === 401) {
      signOut();
      say("");
      // The API's message and help link say how to recover on this deployment.
      alert(message + (error.help ? "\\n" + error.help : ""));
      return;
    }
    report(message);
  }
}

function priceResult(data) {
  if (data?.store !== "steam" || data.region !== "us" || !Array.isArray(data.items)) {
    throw new Error("Steam US returned an unexpected response. Try again.");
  }
  const [item] = data.items;
  if (!item) return "Your key worked. No Steam US price was returned.";

  const checkedAt = new Date(item.checkedAt);
  const checked = typeof item.checkedAt === "string" && Number.isFinite(checkedAt.getTime())
    ? " Last checked " + checkedAt.toLocaleString() + "."
    : "";
  if (item.status === "stale") return "Your key worked. The Steam US price is stale." + checked;
  if (item.status === "unavailable" || item.status === "no_price") {
    return "Your key worked. No Steam US price is available for this item." + checked;
  }
  const price = item.price;
  if (item.status !== "priced" || typeof item.productId !== "string" || !/^[1-9][0-9]{0,9}$/.test(item.productId) ||
      !price || !Number.isSafeInteger(price.finalMinor) || price.finalMinor < 0 ||
      typeof price.currency !== "string" || !/^[A-Z]{3}$/.test(price.currency) ||
      !Number.isInteger(price.exponent) || price.exponent < 0 || price.exponent > 3 || !checked) {
    throw new Error("Steam US returned an incomplete price. Try again.");
  }
  const amount = new Intl.NumberFormat("en-US", {
    style: "currency", currency: price.currency, currencyDisplay: "code",
    minimumFractionDigits: price.exponent, maximumFractionDigits: price.exponent,
  }).format(price.finalMinor / 10 ** price.exponent);
  return "Your key worked. Steam US product " + item.productId + " costs " + amount + "." + checked;
}

async function checkPrice() {
  const control = $("check-price");
  if (control.disabled || $("first-price").hidden || !currentKey()) return;
  const started = generation;
  const report = (message) => { $("price-result").textContent = message; };
  control.disabled = true;
  report("Checking Steam US…");
  try {
    await run(async () => {
      const signal = AbortSignal.timeout(15000);
      try {
        const data = await api("GET", "/v1/prices/steam?region=us&limit=1", undefined, signal);
        if (signal.aborted) throw signal.reason;
        report(priceResult(data));
      } catch (error) {
        if (started !== generation) return;
        if (signal.aborted) throw new Error("Steam US took too long to respond. Try again.");
        throw error;
      }
    }, report);
  } finally {
    if (started === generation) control.disabled = false;
  }
}

function resetPriceCheck() {
  $("first-price").hidden = true;
  $("check-price").disabled = false;
  $("price-result").textContent = "";
}

async function rotate(id, isCurrent) {
  if (!confirm("Replace this key? The old key keeps working for 24 hours.")) return;
  await run(async () => {
    const { key } = await api("POST", "/v1/keys/" + id + "/rotate", { graceSeconds: 86400 });
    if (isCurrent) {
      generation++;
      sessionStorage.setItem(STORE, key.secret);
      resetPriceCheck();
    }
    showNewKey(key.secret);
    say("Key rotated.");
    await load();
  });
}

async function revoke(id, isCurrent) {
  if (!confirm(isCurrent ? "Revoke the key this tab is using? You will be signed out." : "Revoke this key now? This cannot be undone.")) return;
  await run(async () => {
    await api("DELETE", "/v1/keys/" + id);
    if (isCurrent) {
      signOut();
      return;
    }
    say("Key revoked.");
    await load();
  });
}

async function checkout(choice, replaceSessionId) {
  const controls = document.querySelectorAll("[data-checkout], #checkout-switch button");
  for (const control of controls) control.disabled = true;
  const offer = $("checkout-switch");
  try {
    await run(async () => {
      say("Opening Stripe Checkout…");
      const origin = location.origin;
      const { checkoutUrl } = await api("POST", "/v1/billing/checkout", {
        plan: choice.dataset.checkout,
        successUrl: origin + "/dashboard?checkout=success",
        cancelUrl: origin + "/dashboard?checkout=cancel",
        replaceSessionId,
      }).catch((error) => {
        if (error.stale) throw error;
        offer.replaceChildren();
        const earlier = error.openCheckout;
        if (error.code === "checkout_pending" && earlier) {
          const previous = document.querySelector('[data-checkout="' + CSS.escape(earlier.plan) + '"]');
          if (previous && previous !== choice) {
            const confirmSwitch = button("Close " + previous.textContent + " Checkout and open " + choice.textContent,
              () => checkout(choice, earlier.sessionId));
            offer.append(confirmSwitch);
            confirmSwitch.focus();
          }
        }
        throw error;
      });
      if (typeof checkoutUrl !== "string" || !checkoutUrl.startsWith("https://checkout.stripe.com/")) throw new Error("Unexpected checkout address");
      location.assign(checkoutUrl);
    });
  } finally {
    for (const control of controls) control.disabled = false;
  }
}

function signOut() {
  generation++;
  sessionStorage.removeItem(STORE);
  resetPriceCheck();
  $("checkout-switch")?.replaceChildren();
  $("new-key-value").textContent = "";
  $("new-key").hidden = true;
  $("limit-upgrade").hidden = true;
  $("plan-upgrade").hidden = true;
  const offer = $("upgrade-offer");
  if (offer) offer.hidden = true;
  for (const id of ["account", "usage", "keys"]) $(id).replaceChildren();
  say("");
  $("app").hidden = true;
  $("signin").hidden = false;
}

function open() {
  $("signin").hidden = true;
  $("app").hidden = false;
  return run(load).then(() => {
    const plan = new URLSearchParams(location.search).get("plan");
    const chosen = plan && document.querySelector('[data-checkout="' + CSS.escape(plan) + '"]');
    const offer = $("upgrade-offer");
    if (chosen && offer && !offer.hidden) {
      chosen.className = "button";
      if (!$("status").textContent) say("Selected the " + chosen.textContent + " plan. Choose it to continue to Stripe Checkout.");
    }
  });
}

function start() {
  const params = new URLSearchParams(location.search);
  $("key-form").addEventListener("submit", (event) => {
    event.preventDefault();
    const field = $("key");
    generation++;
    sessionStorage.setItem(STORE, field.value.trim());
    resetPriceCheck();
    field.value = "";
    open();
  });
  $("signout").addEventListener("click", signOut);
  $("check-price").addEventListener("click", checkPrice);
  $("key-submit").disabled = false;
  $("create-key").addEventListener("submit", (event) => {
    event.preventDefault();
    const name = $("key-name").value.trim();
    run(async () => {
      const { key } = await api("POST", "/v1/keys", name ? { name } : {});
      $("key-name").value = "";
      showNewKey(key.secret);
      say("Key created.");
      await load();
    });
  });
  for (const element of document.querySelectorAll("[data-checkout]")) {
    element.addEventListener("click", () => checkout(element));
  }
  if (!currentKey()) return;
  open().then(() => {
    if (params.get("checkout") === "success") {
      say("Payment received. Your plan updates within a few seconds.");
      setTimeout(() => run(load), 4000);
    }
    if (params.get("checkout") === "cancel") say("You can resume Checkout or choose a different plan.");
  });
}
`;

/** Confirm-page script: copies the link's token from the URL fragment into the form. */
export const SIGNUP_JS = `const match = /^#token=((?:acct_[a-z2-7]{16}\\.)?[A-Za-z0-9_-]{43}(?:\\.pro)?)$/.exec(location.hash);
history.replaceState(null, "", location.pathname);
if (match) {
  document.getElementById("token").value = match[1];
  document.getElementById("confirm-button").disabled = false;
} else {
  document.getElementById("no-token").hidden = false;
}
`;
