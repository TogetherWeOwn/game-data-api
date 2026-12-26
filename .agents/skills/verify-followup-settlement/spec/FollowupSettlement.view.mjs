export const title = "Follow-up settlement across two parents, retries, and a distinct sweep";

export const colors = {
  sweep1: "blue",
  settled: "teal",
  sweep2: "purple",
  bug: "orange",
};

export function group(v) {
  if (v.badSuperseded || v.badCachedRetry) return "bug";
  if (v.everSettled[2]) return "sweep2";
  if (v.everSettled[1]) return "settled";
  return "sweep1";
}

export function state(v) {
  if (v.badCachedRetry) return "Bug: cached retry reissued settled page";
  if (v.badSuperseded) return "Bug: superseded sweep reissued settled page";
  if (v.everSettled[1] && v.everSettled[2]) return "Both sweeps read page";
  if (v.sweep2Started && v.everSettled[1]) {
    return v.ticketIssued[2] ? "Sweep 2 issued page" : "Sweep 2 started after Sweep 1 settled";
  }
  if (v.everSettled[1]) return "Sweep 1 settled page";
  if (v.sweep2Started) return v.ticketIssued[2] ? "Sweep 2 issued page" : "Sweep 2 started";
  if (v.ticketIssued[1]) return "Sweep 1 issued page";
  if (v.phase.p1 === "claimed" || v.phase.p2 === "claimed") return "Sweep 1 parent claimed";
  return "Sweep 1 idle";
}

export function step(action, from, to) {
  if (action === "Done") return null;
  if (action === "StartSweep2") return "start distinct Sweep 2";
  if (action === "StartParent") return "parent claims listing";
  if (action === "CompleteParentOk") {
    if (to.badSuperseded) return "superseded parent returns ticket for settled page";
    return "parent completes relay";
  }
  if (action === "CompleteParentR2Fail") return "R2 write fails, unclaim parent";
  if (action === "RetryCachedParent") {
    if (to.badCachedRetry) return "cached retry returns ticket for settled page";
    return "retry cached parent reply";
  }
  if (action === "SettleChild") {
    return to.everSettled[2] && !from.everSettled[2]
      ? "Sweep 2 reads and settles page"
      : "Sweep 1 reads and settles page";
  }
  return action;
}
