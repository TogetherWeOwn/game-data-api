/** Cloudflare's edge correlation ID, or a fresh ID outside Cloudflare. */
export function requestIdFor(request: Request): string {
  const ray = request.headers.get("CF-Ray");
  return ray && /^[0-9a-f]{16}(?:-[a-z]{3})?$/i.test(ray) ? ray : crypto.randomUUID();
}

export function json(body: unknown, status = 200, headers: HeadersInit = {}): Response {
  const responseHeaders = new Headers(headers);
  responseHeaders.set("Cache-Control", "no-store");
  return Response.json(body, { status, headers: responseHeaders });
}

export function errorResponse(
  status: number,
  code: string,
  message: string,
  headers: Record<string, string>,
  referenceId: string,
  help?: string,
): Response {
  if (status >= 500) {
    // Only the code and reference go to logs: never request bodies, keys or tokens.
    console.error({ code, requestId: referenceId });
  }
  return json({ error: { code, message, referenceId, ...(help ? { help } : {}) } }, status, {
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

/**
 * Reads at most `maxBytes` of the body, counting bytes as they stream in and cancelling
 * the read as soon as the cap is passed, so an oversized body is never buffered.
 */
export async function readBoundedText(request: Request, maxBytes: number): Promise<string> {
  const tooLarge = () => new HttpError(413, "body_too_large", `Request bodies are limited to ${maxBytes} bytes`);
  const declared = Number(request.headers.get("Content-Length") ?? "0");
  if (declared > maxBytes) throw tooLarge();
  if (!request.body) return "";
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      throw tooLarge();
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
}

/** Reads a small JSON object body. Anything else is a 400 or 413. */
export async function readJsonObject(request: Request, maxBytes = MAX_JSON_BODY_BYTES): Promise<Record<string, unknown>> {
  const text = await readBoundedText(request, maxBytes);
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
