import assert from "node:assert/strict";
import { build } from "esbuild";

globalThis.fetch = () => assert.fail("Only synthetic invoices are available");
const { outputFiles } = await build({
  entryPoints: ["src/billing.ts"],
  bundle: true,
  platform: "node",
  format: "esm",
  write: false,
});
const { priceSettled } = await import(
  `data:text/javascript;base64,${Buffer.from(outputFiles[0].contents).toString("base64")}`
);

const config = { mode: "test", secretKey: "sk_test_fixture", prices: {} };
const subscription = {
  id: "sub_1",
  status: "active",
  customer: "cus_1",
  priceId: "price_new",
  itemId: "si_1",
  latestInvoice: "in_1",
};
const current = { price: { id: subscription.priceId }, subscription_item: subscription.itemId };
const previous = { ...current, price: "price_old" };
const modern = {
  pricing: { price_details: { price: subscription.priceId } },
  parent: {
    type: "subscription_item_details",
    subscription_item_details: {
      subscription_item: subscription.itemId,
      subscription: subscription.id,
    },
  },
};
const discount = [{ amount: 1 }];
const lineTypes = {
  upgrade: { cents: ["upgrade"], wire: { ...current, amount: 1 } },
  previousCredit: { cents: ["credit"], wire: { ...previous, amount: -1 } },
  upgradeCredit: { cents: ["credit"], wire: { ...modern, amount: -1 } },
  previousPrice: { cents: ["previous price"], wire: { ...previous, amount: 1 } },
  otherItem: { cents: ["other item"], wire: { ...current, subscription_item: "si_2", amount: 1 } },
  double: { cents: ["upgrade", "upgrade"], wire: { ...modern, amount: 2 } },
  free: { cents: [], wire: { ...modern, amount: 1, pretax_credit_amounts: discount } },
  partial: { cents: ["upgrade"], wire: { ...modern, amount: 2, pretax_credit_amounts: discount } },
  discountedOther: {
    cents: ["previous price"],
    wire: { ...previous, amount: 2, discount_amounts: discount },
  },
};

function* subsets(values) {
  for (let mask = 0; mask < 2 ** values.length; mask++) {
    yield values.filter((_, i) => mask & (1 << i));
  }
}

function* lineOrders() {
  const names = Object.keys(lineTypes);
  let orders = [[]];
  for (let size = 1; size <= 3; size++) {
    orders = orders.flatMap((prefix) => names.map((name) => [...prefix, name]));
    yield* orders;
  }
}

function allocate(order, extras) {
  const cents = [...extras, ...order.flatMap((name) => lineTypes[name].cents)];
  const charges = cents.filter((cent) => cent !== "credit");
  const credits = cents.filter((cent) => cent === "credit");
  const paid = Math.max(0, charges.length - credits.length);
  const payments = [...subsets(charges)].filter((payment) => payment.length === paid);
  assert.ok(payments.length);
  return { paid, witness: payments.find((payment) => !payment.includes("upgrade")) };
}

function invoiceFetch(items, cuts, extras, paid) {
  const invoice = {
    id: subscription.latestInvoice,
    customer: subscription.customer,
    livemode: false,
    status: "paid",
    amount_due: paid,
    amount_paid: paid,
    amount_remaining: 0,
    starting_balance: Number(extras.includes("debt")),
    amount_shipping: Number(extras.includes("shipping")),
    total_taxes: [{ amount: Number(extras.includes("tax")) }],
  };
  const endpoint = `https://api.stripe.com/v1/invoices/${invoice.id}`;
  const pages = new Map();
  let start = 0;
  for (const end of [...cuts, items.length]) {
    const page = { data: items.slice(start, end), has_more: end < items.length };
    const cursor = start === 0 ? null : items[start - 1].id;
    pages.set(cursor, cursor ? page : { ...invoice, lines: page });
    start = end;
  }
  return async (input) => {
    const url = new URL(input);
    const cursor = url.searchParams.get("starting_after");
    assert.equal(url.origin + url.pathname, cursor ? `${endpoint}/lines` : endpoint);
    return Response.json(pages.get(cursor));
  };
}

let settled = 0;
let refused = 0;
for (const order of lineOrders()) {
  const items = order.map((name, i) => ({ id: `il_${i}`, ...lineTypes[name].wire }));
  const boundaries = items.slice(1).map((_, i) => i + 1);
  for (const extras of subsets(["debt", "shipping", "tax"])) {
    const { paid, witness } = allocate(order, extras);
    const expected = witness === undefined;
    for (const cuts of subsets(boundaries)) {
      const actual = await priceSettled(
        config,
        subscription,
        invoiceFetch(items, cuts, extras, paid),
      );
      if (actual !== expected) {
        console.error("Settlement counterexample", {
          order,
          extras,
          cuts,
          paid,
          witness,
          expected,
          actual,
        });
        process.exit(1);
      }
      if (actual) settled++;
      else refused++;
    }
  }
}
assert.equal(settled + refused, 24_696);
assert.ok(settled && refused);
console.log(`Passed ${settled + refused} invoices. Settled ${settled}. Refused ${refused}.`);
