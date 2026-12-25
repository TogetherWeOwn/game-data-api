import { parsePriceJson } from "../../prices/money";

/**
 * Humble's store is a Next.js app: a server-rendered page carries its data as a React Server
 * Components "flight" stream, pushed in `self.__next_f.push([1, "<chunk>"])` scripts. The stream
 * is rows of `<hex id>:<payload>`; a JSON payload ends at a newline, a text payload is
 * `T<hex byte length>,<text>` with no newline after it. Values refer to other rows as
 * `"$<id>:<key>:<key>…"`.
 */

const PUSH = /self\.__next_f\.push\(\[1,("(?:[^"\\]|\\.)*")\]\)/g;

export function flightText(html: string): string {
  let text = "";
  for (const match of html.matchAll(PUSH)) text += JSON.parse(match[1]) as string;
  return text;
}

export function flightRows(text: string): Map<string, unknown> {
  const bytes = new TextEncoder().encode(text);
  const decoder = new TextDecoder();
  const rows = new Map<string, unknown>();
  let at = 0;
  const NEWLINE = 0x0a;
  const COLON = 0x3a;
  const afterHex = (from: number) => {
    let to = from;
    while ((bytes[to] >= 0x30 && bytes[to] <= 0x39) || (bytes[to] >= 0x61 && bytes[to] <= 0x66))
      to += 1;
    return to;
  };
  // Each pass moves the cursor forward and reads only what it passes, so a malformed page can't
  // hold the parser: the page comes from the store, and nothing has checked it yet.
  while (at < bytes.length) {
    const colon = afterHex(at);
    if (colon === at || bytes[colon] !== COLON) {
      const next = bytes.indexOf(NEWLINE, colon);
      if (next < 0) break;
      at = next + 1;
      continue;
    }
    const id = decoder.decode(bytes.subarray(at, colon));
    if (bytes[colon + 1] === 0x54) {
      const comma = afterHex(colon + 2);
      if (comma === colon + 2 || bytes[comma] !== 0x2c) break;
      at = comma + 1 + Number.parseInt(decoder.decode(bytes.subarray(colon + 2, comma)), 16);
      continue;
    }
    let end = bytes.indexOf(NEWLINE, colon);
    if (end < 0) end = bytes.length;
    const payload = decoder.decode(bytes.subarray(colon + 1, end));
    if (payload.startsWith("[") || payload.startsWith("{")) {
      try {
        rows.set(id, parsePriceJson(payload));
      } catch {}
    }
    at = end + 1;
  }
  return rows;
}

const REF = /^\$([0-9a-f]+)((?::[^:]+)*)$/;

/** The references in our saved pages have at most 42 characters and follow at most six keys. */
const MAX_REF_LENGTH = 200;
const MAX_REF_KEYS = 100;

export function resolve(
  rows: ReadonlyMap<string, unknown>,
  value: unknown,
  depth = 0,
  followed = { keys: 0 },
): unknown {
  if (typeof value !== "string" || value.length > MAX_REF_LENGTH || depth > 8) return value;
  const match = REF.exec(value);
  if (match === null || !rows.has(match[1])) return value;
  let current: unknown = rows.get(match[1]);
  for (const key of match[2].split(":").slice(1)) {
    // References to references can multiply, so all of them share one count.
    if ((followed.keys += 1) > MAX_REF_KEYS) return undefined;
    current = resolve(rows, current, depth + 1, followed);
    if (current === null || typeof current !== "object") return undefined;
    // A React element is `["$", type, key, props]`; a path names its props as `props`.
    if (key === "props" && Array.isArray(current) && current[0] === "$") current = current[3];
    else current = (current as Record<string, unknown>)[key];
  }
  return resolve(rows, current, depth + 1, followed);
}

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
