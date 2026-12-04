import { HttpError } from "../http";

const reference = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;

export function requiredReference(value: unknown, field: string): string {
  if (typeof value !== "string" || !reference.test(value)) {
    throw new HttpError(400, "invalid_request", `${field} must be a short operator or ticket reference`);
  }
  return value;
}

export function receivedAt(value: unknown, now: number): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0 || value > now) {
    throw new HttpError(400, "invalid_request", "received_at must be the support receipt time in UTC epoch milliseconds");
  }
  return value;
}
