---
name: verify-upgrade-settlement
description: Exhaustively check Game Data API upgrade payment attribution on small synthetic invoices. Use when changing priceSettled, invoice pagination, credits, discounts, or which charges count toward a paid upgrade.
---

# Verify upgrade settlement

`priceSettled` must return true exactly when every possible payment allocation covers at least one cent of the current item's current price.
A mistake can grant an unpaid upgrade or deny a customer who paid.

Run from the repository root with Node 24 and the locked dependencies installed. The [checker](scripts/check.mjs) uses esbuild 0.28.2 to run the checkout's TypeScript in memory. It supplies invoice pages through the function's fetch argument and blocks global fetch.

```sh
node .agents/skills/verify-upgrade-settlement/scripts/check.mjs
```

## What a pass covers

The checker tries every ordered sequence of one to three entries from `lineTypes`, including repeats. The nine entries cover current and previous prices, another item, credits, and discounts. Each line ranges from a one-cent credit to a two-cent charge. Prior debt, shipping, and tax each add zero or one cent. Every gap between lines can start another page. That gives `8 × (9 + 9² × 2 + 9³ × 4) = 24,696` cases.

Assume one active subscription and a matching test-mode invoice marked paid. Discounts reduce their own line. Credits can offset any charge. Payment equals the remaining bill, floored at zero. For each invoice, `allocate` uses the labels in `cents` to enumerate every set of cents the payment could cover. The Worker receives the invoice fields in `wire`.

A pass proves agreement for these inputs. It excludes other amounts and formats, incomplete payments, Stripe behavior, webhook races, and account writes.

## Read a failure

Read `order` against `lineTypes`. Each number in `cuts` ends a page after that many lines. A `witness` lists where all paid cents could go without paying for the upgrade. An empty list means no money changed hands. If the witness is `undefined`, every allocation pays for the upgrade.

Check the invoice fields, totals, and page boundaries against the labels first. If they disagree, correct the fixture. If they match and the rule still applies, report the counterexample and keep the failing check. A build or fetch error leaves the result unknown.

## Prove the check can fail

In a scratch checkout, replace `const balance = body.starting_balance;` with `const balance = 0;` in `src/billing.ts`. Rerun the command. Expect exit 1 and a counterexample.

1. The invoice adds a one-cent upgrade to one cent of prior debt.
2. A one-cent credit for the previous price leaves one cent due.
3. The payment can cover just the debt. The changed function returns true.

Undo only the temporary change and confirm the original result returns.

## Keep the check in sync

The checker calls [priceSettled](../../../src/billing.ts) directly. Its caller, [entitled inside handleWebhook](../../../src/api.ts), runs outside this check. Review both and the [billing rule](../../../docs/user/README.md) against the last verified commit.

```sh
git diff feb98d92525ac7054a0596bcfb9545a77bc36d8f -- src/billing.ts src/api.ts docs/user/README.md
```

Match any new fields to their cent labels. If the rule changes intentionally, cite the decision before changing the property. Update the bounds and count together. Repeat the control and the clean run. Advance the sync commit in the diff command only after confirming the check describes that commit. Use `/maintain-formal-verification-skill` for changes that skipped this review.
