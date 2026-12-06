/** The response formats an Update check can be answered in. */
export type ResponseFormat = "multipart/mixed" | "application/expo+json" | "application/json";

/** In order of preference when the client accepts several equally. */
const JSON_FORMATS = ["application/expo+json", "application/json"] as const;

/**
 * The media-range parameters each response satisfies. JSON bodies are always UTF-8, so a range
 * asking for that charset matches them. Any other parameter makes a range match nothing yota sends.
 */
const SATISFIED_PARAMETERS: Record<ResponseFormat, Record<string, string>> = {
  "multipart/mixed": {},
  "application/expo+json": { charset: "utf-8" },
  "application/json": { charset: "utf-8" },
};

interface MediaRange {
  type: string;
  subtype: string;
  /** Names and values lowercased, quotes removed. */
  parameters: Map<string, string>;
  q: number;
}

/**
 * Picks the response format for an `accept` header (RFC 9110 section 12.5.1). Multipart is the
 * protocol's preferred format, so it wins whenever it's acceptable at all. Otherwise the JSON
 * format with the higher q-value wins. Returns `undefined` when nothing supported is acceptable.
 * No header, or an empty one, means anything is acceptable.
 */
export function negotiateFormat(accept: string | null): ResponseFormat | undefined {
  if (accept === null || accept.trim() === "") return "multipart/mixed";
  const ranges = parseAccept(accept);
  if (quality(ranges, "multipart/mixed") > 0) return "multipart/mixed";
  let best: ResponseFormat | undefined;
  let bestQ = 0;
  for (const format of JSON_FORMATS) {
    const q = quality(ranges, format);
    if (q > bestQ) {
      best = format;
      bestQ = q;
    }
  }
  return best;
}

const TOKEN = /^[a-z0-9!#$%&'*+.^_`|~-]+$/i;

/** Parses the header, skipping any media range that doesn't parse. */
function parseAccept(accept: string): MediaRange[] {
  const ranges: MediaRange[] = [];
  for (const entry of splitOutsideQuotes(accept, ",")) {
    const range = parseMediaRange(entry);
    if (range) ranges.push(range);
  }
  return ranges;
}

function parseMediaRange(entry: string): MediaRange | undefined {
  const [mediaRange = "", ...rawParameters] = splitOutsideQuotes(entry, ";");
  const [type = "", subtype = "", ...extra] = mediaRange.trim().toLowerCase().split("/");
  if (extra.length > 0 || !TOKEN.test(type) || !TOKEN.test(subtype)) return undefined;
  if (type === "*" && subtype !== "*") return undefined;

  const parameters = new Map<string, string>();
  let q = 1;
  for (const raw of rawParameters) {
    const separator = raw.indexOf("=");
    if (separator === -1) return undefined;
    const name = raw.slice(0, separator).trim().toLowerCase();
    const rawValue = raw.slice(separator + 1).trim();
    if (!TOKEN.test(name)) return undefined;
    if (name === "q") {
      // A qvalue is a bare number, never a quoted string, so `q="0"` makes the range invalid.
      if (!/^(?:0(?:\.\d{0,3})?|1(?:\.0{0,3})?)$/.test(rawValue)) return undefined;
      q = Number(rawValue);
      // The weight ends the media range; anything after it isn't a media-range parameter.
      break;
    }
    const value = unquote(rawValue);
    if (value === undefined) return undefined;
    parameters.set(name, value.toLowerCase());
  }
  return { type, subtype, parameters, q };
}

/** A token as is, or a quoted string without its quotes and escapes. `undefined` if malformed. */
function unquote(value: string): string | undefined {
  if (!value.startsWith('"')) return TOKEN.test(value) ? value : undefined;
  if (value.length < 2 || !value.endsWith('"')) return undefined;
  let text = "";
  for (let i = 1; i < value.length - 1; i++) {
    const char = value[i];
    if (char === "\\") {
      i++;
      if (i >= value.length - 1) return undefined;
      text += value[i];
    } else if (char === '"') {
      return undefined;
    } else {
      text += char;
    }
  }
  return text;
}

/** Splits on a separator, except inside quoted strings. An unterminated quote runs to the end. */
function splitOutsideQuotes(text: string, separator: string): string[] {
  const pieces: string[] = [];
  let current = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const char = text[i] as string;
    if (quoted && char === "\\" && i + 1 < text.length) {
      current += char + text[++i];
      continue;
    }
    if (char === '"') quoted = !quoted;
    if (char === separator && !quoted) {
      pieces.push(current);
      current = "";
    } else {
      current += char;
    }
  }
  pieces.push(current);
  return pieces;
}

/**
 * The q-value of the most specific range that matches the format, or 0 if none does. A range
 * matches only if the format satisfies every one of its parameters. Specificity ranks the type
 * first (exact, then `type/*`, then `*\/*`) and then the number of parameters.
 */
function quality(ranges: MediaRange[], format: ResponseFormat): number {
  const [type, subtype] = format.split("/");
  const satisfied = SATISFIED_PARAMETERS[format];
  let best: { specificity: number; q: number } | undefined;
  for (const range of ranges) {
    let level: number;
    if (range.type === type && range.subtype === subtype) level = 2;
    else if (range.type === type && range.subtype === "*") level = 1;
    else if (range.type === "*" && range.subtype === "*") level = 0;
    else continue;
    const matches = [...range.parameters].every(
      ([name, value]) => Object.hasOwn(satisfied, name) && satisfied[name] === value,
    );
    if (!matches) continue;
    const specificity = level * 100 + range.parameters.size;
    if (best === undefined || specificity > best.specificity) best = { specificity, q: range.q };
  }
  return best?.q ?? 0;
}
