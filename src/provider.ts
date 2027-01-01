export type ProviderRead<T extends NonNullable<unknown>> =
  | { kind: "reported"; value: T }
  | { kind: "missing" }
  | { kind: "unreadable" };

export function readProvider<T extends NonNullable<unknown>>(
  raw: unknown,
  parse: (value: unknown) => T | null | undefined,
): ProviderRead<T> {
  if (raw === null || raw === undefined) return { kind: "missing" };
  const value = parse(raw);
  if (value === null || value === undefined) return { kind: "unreadable" };
  return { kind: "reported", value };
}
