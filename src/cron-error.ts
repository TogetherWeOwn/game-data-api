import { isD1BusyError } from "./d1-errors";

/**
 * Why a scheduled job rejected, from a fixed vocabulary. Exception text can carry fragments of stored
 * or upstream data, so only the class (and the fixed phrase of {@link cronErrorPhrase}) is ever logged.
 */
export const CRON_ERROR_CLASSES = ["d1_busy", "d1_error", "r2", "subrequests", "timeout", "other"] as const;
export type CronErrorClass = (typeof CRON_ERROR_CLASSES)[number];

/** A job that wraps the failure it reports (an aggregate over stores, say) keeps it as the cause. */
const MAX_CAUSE_DEPTH = 4;

function classifyOne(error: Error): CronErrorClass {
  const { message } = error;
  if (/too many subrequests/i.test(message)) return "subrequests";
  if (isD1BusyError(error)) return "d1_busy";
  if (/(?:D1_ERROR|D1_EXEC_ERROR)/.test(message)) return "d1_error";
  if (/(?:^R2\b|\bR2 (?:binding|operation)\b)/i.test(message)) return "r2";
  if (error.name === "TimeoutError" || /(?:timed? out|timeout)/i.test(message)) return "timeout";
  return "other";
}

/** The first specific class along the error and its causes; "other" when none matches. */
export function cronErrorClass(error: unknown): CronErrorClass {
  let current: unknown = error;
  for (let depth = 0; depth < MAX_CAUSE_DEPTH && current instanceof Error; depth += 1) {
    const found = classifyOne(current);
    if (found !== "other") return found;
    current = current.cause;
  }
  return "other";
}

/** The fixed phrase for a class: never built from the error's own text. */
export function cronErrorPhrase(errorClass: CronErrorClass): string {
  switch (errorClass) {
    case "subrequests": return "subrequest limit exceeded";
    case "d1_busy":
    case "d1_error": return "D1 operation failed";
    case "r2": return "R2 operation failed";
    case "timeout": return "operation timed out";
    default: return "scheduler operation failed";
  }
}
