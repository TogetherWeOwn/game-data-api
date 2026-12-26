import { expect, it } from "vitest";
import { CRON_ERROR_CLASSES, cronErrorClass, cronErrorPhrase } from "../src/cron-error";

const secret = "ZZ-CANARY SELECT 1 FROM accounts";

it.each([
  [`D1_ERROR: D1 DB is overloaded. ${secret}`, "d1_busy"],
  [`D1_ERROR: database table is locked ${secret}`, "d1_busy"],
  [`D1_ERROR: no such column ${secret}`, "d1_error"],
  [`D1_EXEC_ERROR: ${secret}`, "d1_error"],
  [`R2 operation failed ${secret}`, "r2"],
  [`R2 binding unavailable ${secret}`, "r2"],
  [`Too many subrequests by single Worker invocation ${secret}`, "subrequests"],
  [`The operation timed out ${secret}`, "timeout"],
  ["Status refresh exceeded its time budget", "timeout"],
  ["start time outside allowed range", "other"],
  [`something else ${secret}`, "other"],
])("classifies %j as %s", (message, expected) => {
  const errorClass = cronErrorClass(new Error(message));
  expect(errorClass).toBe(expected);
  expect(CRON_ERROR_CLASSES).toContain(errorClass);
  expect(cronErrorPhrase(errorClass)).not.toContain("ZZ-CANARY");
});

it("reads a busy D1 through its cause and through a wrapping error", () => {
  const busy = new Error("D1_ERROR: failed", { cause: new Error("D1 DB is overloaded") });
  expect(cronErrorClass(busy)).toBe("d1_busy");
  expect(cronErrorClass(new Error("price scheduling failed for: steam", { cause: busy }))).toBe(
    "d1_busy",
  );
  expect(
    cronErrorClass(
      new Error("outer", {
        cause: new Error("middle", { cause: new Error("Too many subrequests") }),
      }),
    ),
  ).toBe("subrequests");
});

it("treats a timeout by name, bounds the cause chain and maps anything else to other", () => {
  const timeout = new Error("aborted");
  timeout.name = "TimeoutError";
  expect(cronErrorClass(timeout)).toBe("timeout");
  let deep: Error = new Error("D1_ERROR: D1 DB is overloaded");
  for (let level = 0; level < 6; level += 1) deep = new Error("wrapper", { cause: deep });
  expect(cronErrorClass(deep)).toBe("other");
  for (const thrown of [
    undefined,
    null,
    "D1_ERROR: D1 DB is overloaded",
    { message: "R2 operation failed" },
    42,
  ]) {
    expect(cronErrorClass(thrown)).toBe("other");
  }
});

it("maps every class to a fixed phrase", () => {
  expect(CRON_ERROR_CLASSES.map(cronErrorPhrase)).toEqual([
    "D1 operation failed",
    "D1 operation failed",
    "R2 operation failed",
    "subrequest limit exceeded",
    "operation timed out",
    "scheduler operation failed",
  ]);
});
