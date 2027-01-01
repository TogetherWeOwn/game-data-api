import { isD1BusyError } from "./d1-errors";

export const CRON_ERROR_CLASSES = [
  "d1_busy",
  "d1_error",
  "r2",
  "subrequests",
  "timeout",
  "other",
] as const;
export type CronErrorClass = (typeof CRON_ERROR_CLASSES)[number];

const MAX_CAUSE_DEPTH = 4;

function classifyOne(error: Error): CronErrorClass {
  const { message } = error;
  if (/too many subrequests/i.test(message)) return "subrequests";
  if (isD1BusyError(error)) return "d1_busy";
  if (/(?:D1_ERROR|D1_EXEC_ERROR)/.test(message)) return "d1_error";
  if (/(?:^R2\b|\bR2 (?:binding|operation)\b)/i.test(message)) return "r2";
  if (
    error.name === "TimeoutError" ||
    message === "Status refresh exceeded its time budget" ||
    /(?:\btimed? out\b|timeout)/i.test(message)
  ) {
    return "timeout";
  }
  return "other";
}

export function cronErrorClass(error: unknown): CronErrorClass {
  let current: unknown = error;
  for (let depth = 0; depth < MAX_CAUSE_DEPTH && current instanceof Error; depth += 1) {
    const found = classifyOne(current);
    if (found !== "other") return found;
    current = current.cause;
  }
  return "other";
}

export function cronErrorPhrase(errorClass: CronErrorClass): string {
  switch (errorClass) {
    case "subrequests":
      return "subrequest limit exceeded";
    case "d1_busy":
    case "d1_error":
      return "D1 operation failed";
    case "r2":
      return "R2 operation failed";
    case "timeout":
      return "operation timed out";
    default:
      return "scheduler operation failed";
  }
}

export async function withinCronBudget<T>(
  pending: Promise<T>,
  name: string,
  budgetMs: number,
  controller?: AbortController,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      pending,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          const error = new Error(`${name} timed out`);
          reject(error);
          controller?.abort(error);
        }, budgetMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
