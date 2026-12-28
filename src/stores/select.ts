export type Selection<T> = { kind: "none" } | { kind: "ambiguous" } | { kind: "match"; value: T };

export function selectByIdentity<T, K extends string | number | boolean>(
  candidates: readonly T[],
  wanted: K,
  identity: (candidate: T) => K | undefined,
  equivalent: (a: T, b: T) => boolean = Object.is,
): Selection<T> {
  return candidates.reduce<Selection<T>>(
    (result, candidate) => {
      if (result.kind === "ambiguous" || identity(candidate) !== wanted) return result;
      if (result.kind === "none") return { kind: "match", value: candidate };
      return equivalent(result.value, candidate) ? result : { kind: "ambiguous" };
    },
    { kind: "none" },
  );
}
