---
name: verify-followup-settlement
description: Model-check ingest follow-up settlement across two parents, retries, and a distinct sweep. Use when changing src/prices/followups.ts, handlePage reply caching or ticket filtering in src/ingest.ts, or follow-up claim and settlement calls in src/prices/listing.ts.
---

# Verify follow-up settlement

Once a listing page settles in one sweep, `handlePage` must never return a ticket for that page in that sweep on a second parent or a retry, while a distinct sweep can still read it.
A break wastes home-line collector reads, bypasses broken-page settlement, or drops pages from a newer sweep.

Run [FollowupSettlement.tla](spec/FollowupSettlement.tla) with [FollowupSettlement.cfg](spec/FollowupSettlement.cfg) and [FollowupSettlement.view.mjs](spec/FollowupSettlement.view.mjs) through the pstack `/statechart` skill. Write output to a scratch directory outside the checkout.

## What a pass covers

The model checks two parents, `p1` and `p2`, in Sweep 1 and one parent, `p3`, in Sweep 2. All three plan the same child listing page `C`.
Every action maps to one code step:

- `StartSweep2` maps to `sweepStartStatements` in [followups.ts](../../../src/prices/followups.ts), which deletes rows with `sweep_at < newer`.
- `StartParent` maps to `consumeTicket` in [ingest.ts](../../../src/ingest.ts) and the `followupClaimStatements` plus `listing_dispatch` claim batch in [listing.ts](../../../src/prices/listing.ts).
- `CompleteParentOk` maps to `unsettledPages` and the R2 reply write in `handlePage`.
- `CompleteParentR2Fail` maps to `unclaimDispatch` and ticket lease deletion when R2 `DATA.put` throws in `handlePage`.
- `RetryCachedParent` maps to `filterCachedReply` in `handlePage` when `consumeTicket` returns false and R2 returns the cached reply.
- `SettleChild` maps to `settleFollowup` on a used or `broken` listing read.

Both `NoReissueAfterSuperseded` and `NoReissueOnCachedRetry` hold across all 195 states and 689 steps, and the chart reaches `Both sweeps read page`.

This check leaves out D1 lookup failures, detail tickets, and concurrent settlement between `unsettledPages` and `pageTickets`. It also excludes ticket expiry, `due` re-issue, the 3,000-followup sweep budget, and two live tickets racing `unclaimDispatch`.

## Read a failure

Read the shortest counterexample in `/statechart`'s `report.md` against the real code, step by step.
If a step cannot occur in the Worker, fix the model.
If every step can occur, replay the trace in [test/ingest.test.ts](../../../test/ingest.test.ts) against local D1 and report the bug without weakening the invariant.

## Prove the check can fail

Copy `FollowupSettlement.cfg` to a scratch directory. Set `FilterCachedReply = FALSE` to model `handlePage` returning `stored.json()` unfiltered, or set `CheckNewerSweepInUnsettled = FALSE` to model `unsettledPages` without `NEWER_SWEEP`.
Rerun `/statechart` into a fresh scratch output folder.
Expect `FilterCachedReply = FALSE` to break `NoReissueOnCachedRetry` in 4 steps. Expect `CheckNewerSweepInUnsettled = FALSE` to break `NoReissueOnCachedRetry` in 5 steps and `NoReissueAfterSuperseded` in 6 steps.
Remove the scratch copy and confirm the committed config passes again.

## Keep the check in sync

Review changes to the covered files since the last confirmed commit:

```sh
git diff daefafd7bb1d496fbb188868b33cc678470a141f -- src/prices/followups.ts src/ingest.ts src/prices/listing.ts
```

Update the TLA+ actions before rerunning if a step splits, a new path writes `ingest_followup` or `ingest/replies/`, or a guard moves.
Repeat the failure control and the clean run, then advance the sync commit only after confirming the model describes that commit.
Use `/maintain-formal-verification-skill` for changes that skipped this review.
