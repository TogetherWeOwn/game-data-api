/**
 * Humble's store is a Next.js app: a server-rendered page carries its data as a React Server
 * Components "flight" stream, pushed in `self.__next_f.push([1, "<chunk>"])` scripts. The stream
 * is rows of `<hex id>:<payload>`; a JSON payload ends at a newline, a text payload is
 * `T<hex byte length>,<text>` with no newline after it. Values refer to other rows as
 * `"$<id>:<key>:<key>…"`.
 */

const PUSH = /self\.__next_f\.push\(\[1,("(?:[^"\\]|\\.)*")\]\)/g;

/** Joins every pushed chunk of a page into the flight stream. */
export function flightText(html: string): string {
  let text = "";
  for (const match of html.matchAll(PUSH)) text += JSON.parse(match[1]) as string;
  return text;
}

/** Parses the stream into its JSON rows by id; text rows and unparsable rows are skipped. */
export function flightRows(text: string): Map<string, unknown> {
  const bytes = new TextEncoder().encode(text);
  const decoder = new TextDecoder();
  const rows = new Map<string, unknown>();
  let at = 0;
  const NEWLINE = 0x0a;
  const COLON = 0x3a;
  while (at < bytes.length) {
    const colon = bytes.indexOf(COLON, at);
    if (colon < 0) break;
    const id = decoder.decode(bytes.subarray(at, colon));
    if (!/^[0-9a-f]+$/.test(id)) {
      // Not a row start (a stray newline inside a text row): resync at the next line.
      const next = bytes.indexOf(NEWLINE, at);
      if (next < 0) break;
      at = next + 1;
      continue;
    }
    if (bytes[colon + 1] === 0x54 /* T */) {
      const comma = bytes.indexOf(0x2c, colon);
      const length = Number.parseInt(decoder.decode(bytes.subarray(colon + 2, comma)), 16);
      if (comma < 0 || !Number.isSafeInteger(length)) break;
      at = comma + 1 + length;
      continue;
    }
    let end = bytes.indexOf(NEWLINE, colon);
    if (end < 0) end = bytes.length;
    const payload = decoder.decode(bytes.subarray(colon + 1, end));
    if (payload.startsWith("[") || payload.startsWith("{")) {
      try {
        rows.set(id, JSON.parse(payload));
      } catch {
        // A row this parser does not understand carries no price; skip it.
      }
    }
    at = end + 1;
  }
  return rows;
}

const REF = /^\$([0-9a-f]+)((?::[^:]+)*)$/;

/** Follows `"$<id>:<path>"` references (a few hops at most) to the value they name. */
export function resolve(rows: ReadonlyMap<string, unknown>, value: unknown, depth = 0): unknown {
  if (typeof value !== "string" || depth > 8) return value;
  const match = REF.exec(value);
  if (match === null || !rows.has(match[1])) return value;
  let current: unknown = rows.get(match[1]);
  for (const key of match[2].split(":").slice(1)) {
    current = resolve(rows, current, depth + 1);
    if (current === null || typeof current !== "object") return undefined;
    // A React element is `["$", type, key, props]`; a path names its props as `props`.
    if (key === "props" && Array.isArray(current) && current[0] === "$") current = current[3];
    else current = (current as Record<string, unknown>)[key];
  }
  return resolve(rows, current, depth + 1);
}

/** Every object in every row, depth first. */
export function* objects(value: unknown): Generator<Record<string, unknown>> {
  const stack: unknown[] = [value];
  while (stack.length > 0) {
    const current = stack.pop();
    if (Array.isArray(current)) {
      for (let index = current.length - 1; index >= 0; index -= 1) stack.push(current[index]);
    } else if (current !== null && typeof current === "object") {
      yield current as Record<string, unknown>;
      const values = Object.values(current);
      for (let index = values.length - 1; index >= 0; index -= 1) stack.push(values[index]);
    }
  }
}
