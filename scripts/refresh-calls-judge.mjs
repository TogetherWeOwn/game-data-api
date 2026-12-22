// Says which upstream calls were redundant (#389, evidence/refresh-calls/plan.md).
// It reads the log of the replay and nothing else, so it cannot tell which code ran.
//
// A call is { n, at, arrived, valid, lost, due, covers, cause }:
//   at, arrived  when it started and when its answer came (null when it never did)
//   valid        the store sent a complete body
//   lost         the process died before the prices were saved
//   due          when its message was due
//   covers       the products, or the one page, it asked for
//   cause        what made the queue deliver its message, "first" for the first delivery

export function judge(calls) {
  const answers = new Map();
  for (const call of calls)
    if (call.valid && !call.lost)
      for (const item of call.covers) {
        const list = answers.get(item);
        if (list === undefined) answers.set(item, [call]);
        else list.push(call);
      }
  return calls.map((call) => {
    let cover;
    const redundant = call.covers.every((item) => {
      const earlier = answers
        .get(item)
        ?.find((other) => other.n < call.n && other.at <= call.at && other.arrived >= call.due);
      cover ??= earlier;
      return earlier !== undefined;
    });
    if (!redundant) return { redundant: false };
    return {
      redundant: true,
      // A first delivery is redundant because of the copy that ran before it, or because of the plan.
      cause:
        call.cause !== "first" ? call.cause : cover.cause !== "first" ? cover.cause : "schedule",
      overlapped: cover.arrived > call.at,
      answered: cover.arrived,
    };
  });
}
