export type AiFeature = "catalog-mapping" | "steam-news";

/** Meter the binding call even if the caller cannot use the returned answer. */
export async function runMeasuredAi(
  ai: Ai, mode: "test" | "live", feature: AiFeature, model: string, input: Record<string, unknown>,
): Promise<unknown> {
  const tag = `game-data-api:${mode}:${feature}`;
  let outcome: "succeeded" | "failed" = "failed";
  let inputTokens: number | null = null;
  try {
    const response = await ai.run(model, input, { tags: [tag] });
    outcome = "succeeded";
    const body = response?.result ?? response;
    const tokens = (body as { usage?: { input_tokens?: unknown } } | null)?.usage?.input_tokens;
    if (typeof tokens === "number" && Number.isSafeInteger(tokens) && tokens >= 0) inputTokens = tokens;
    return response;
  } finally {
    console.log({ event: "workers_ai_call", tag, model, outcome, inputTokens });
  }
}
