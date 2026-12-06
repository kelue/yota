/** The response formats an Update check can be answered in. */
export type ResponseFormat = "multipart/mixed" | "application/expo+json" | "application/json";

/** In order of preference when the client accepts several equally. */
const JSON_FORMATS = ["application/expo+json", "application/json"] as const;

interface MediaRange {
  type: string;
  subtype: string;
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

function parseAccept(accept: string): MediaRange[] {
  const ranges: MediaRange[] = [];
  for (const entry of accept.split(",")) {
    const [mediaRange = "", ...params] = entry.split(";");
    const match = /^\s*([a-z0-9!#$&^_.+-]+|\*)\/([a-z0-9!#$&^_.+-]+|\*)\s*$/i.exec(mediaRange);
    if (!match) continue;
    const [, type = "", subtype = ""] = match;
    if (type === "*" && subtype !== "*") continue;
    let q = 1;
    for (const param of params) {
      const [name = "", value = ""] = param.split("=").map((part) => part.trim());
      if (name.toLowerCase() !== "q") continue;
      q = /^(?:0(?:\.\d{0,3})?|1(?:\.0{0,3})?)$/.test(value) ? Number(value) : Number.NaN;
    }
    if (Number.isNaN(q)) continue;
    ranges.push({ type: type.toLowerCase(), subtype: subtype.toLowerCase(), q });
  }
  return ranges;
}

/** The q-value of the most specific range that matches the media type, or 0 if none does. */
function quality(ranges: MediaRange[], mediaType: string): number {
  const [type, subtype] = mediaType.split("/");
  let best: { specificity: number; q: number } | undefined;
  for (const range of ranges) {
    let specificity: number;
    if (range.type === type && range.subtype === subtype) specificity = 2;
    else if (range.type === type && range.subtype === "*") specificity = 1;
    else if (range.type === "*" && range.subtype === "*") specificity = 0;
    else continue;
    if (best === undefined || specificity > best.specificity) best = { specificity, q: range.q };
  }
  return best?.q ?? 0;
}
