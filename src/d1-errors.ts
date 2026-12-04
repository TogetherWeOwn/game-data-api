// The D1 binding wraps query failures in Error("D1_ERROR: …"), with the
// provider's error as its cause. Match the transient messages at that boundary.
export function isD1BusyError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const prefix = /^D1_ERROR:\s*/i;
  const transient = /^(?:D1 DB is overloaded\b|database (?:table )?is (?:locked|busy)\b|SQLITE_BUSY(?:_[A-Z]+)?\b)/i;
  if (!prefix.test(error.message)) return false;
  return transient.test(error.message.replace(prefix, ""))
    || (error.cause instanceof Error && transient.test(error.cause.message));
}
