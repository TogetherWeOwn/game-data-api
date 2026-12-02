export function json(body: unknown, status = 200, headers: HeadersInit = {}): Response {
  const responseHeaders = new Headers(headers);
  responseHeaders.set("Cache-Control", "no-store");
  return Response.json(body, { status, headers: responseHeaders });
}

export function errorResponse(
  status: number,
  code: string,
  message: string,
  headers: Record<string, string> = {},
  referenceId: string = crypto.randomUUID(),
): Response {
  if (status >= 500) {
    // Only the code and reference go to logs: never request bodies, keys or tokens.
    console.error({ code, referenceId });
  }
  return json({ error: { code, message, referenceId } }, status, {
    ...headers,
    "X-Request-Id": referenceId,
  });
}

export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly headers: Record<string, string> = {},
  ) {
    super(message);
  }
}

const MAX_JSON_BODY_BYTES = 16 * 1024;

/** Reads a small JSON object body. Anything else is a 400 or 413. */
export async function readJsonObject(request: Request): Promise<Record<string, unknown>> {
  const declared = Number(request.headers.get("Content-Length") ?? "0");
  if (declared > MAX_JSON_BODY_BYTES) {
    throw new HttpError(413, "body_too_large", `Request bodies are limited to ${MAX_JSON_BODY_BYTES} bytes`);
  }
  const text = await request.text();
  if (text.length > MAX_JSON_BODY_BYTES) {
    throw new HttpError(413, "body_too_large", `Request bodies are limited to ${MAX_JSON_BODY_BYTES} bytes`);
  }
  if (text.trim() === "") return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new HttpError(400, "invalid_json", "The request body is not valid JSON");
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new HttpError(400, "invalid_json", "The request body must be a JSON object");
  }
  return parsed as Record<string, unknown>;
}

export function optionalString(
  body: Record<string, unknown>,
  field: string,
  maxLength: number,
): string | undefined {
  const value = body[field];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string" || value.length === 0 || value.length > maxLength) {
    throw new HttpError(400, "invalid_request", `${field} must be a string of 1-${maxLength} characters`);
  }
  return value;
}
