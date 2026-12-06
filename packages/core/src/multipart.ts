/** One part of a `multipart/mixed` body (RFC 2046). */
export interface MultipartPart {
  headers: Headers;
  /** The part body, decoded as UTF-8. */
  body: string;
}

const CRLF = "\r\n";

/** A fresh boundary for every response, so it can't be predicted or collide with a body. */
export function randomBoundary(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return `yota-${Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")}`;
}

export function buildMultipart(
  boundary: string,
  parts: Array<{ headers: Record<string, string>; body: string }>,
): string {
  let out = "";
  for (const part of parts) {
    out += `--${boundary}${CRLF}`;
    for (const [name, value] of Object.entries(part.headers)) out += `${name}: ${value}${CRLF}`;
    out += `${CRLF}${part.body}${CRLF}`;
  }
  return `${out}--${boundary}--${CRLF}`;
}

/** Reads the boundary parameter from a `multipart/mixed` content type, or `undefined`. */
export function multipartBoundary(contentType: string | null): string | undefined {
  if (contentType === null) return undefined;
  const [type, ...params] = contentType.split(";");
  if (type?.trim().toLowerCase() !== "multipart/mixed") return undefined;
  for (const param of params) {
    const match = /^\s*boundary\s*=\s*(?:"([^"]+)"|([^\s;]+))\s*$/i.exec(param);
    if (match) return match[1] ?? match[2];
  }
  return undefined;
}

/**
 * Splits a `multipart/mixed` body into its parts. Throws when the body isn't well formed: no
 * opening delimiter, no close delimiter, or a part whose headers don't parse.
 */
export function parseMultipart(body: string, boundary: string): MultipartPart[] {
  const delimiter = `--${boundary}`;
  // The first delimiter either opens the body or ends a preamble.
  let position = body.startsWith(delimiter) ? 0 : body.indexOf(`${CRLF}${delimiter}`);
  if (position === -1) throw new Error("multipart body has no opening boundary");
  if (position > 0) position += CRLF.length;

  const parts: MultipartPart[] = [];
  for (;;) {
    position += delimiter.length;
    if (body.startsWith("--", position)) return parts;
    const lineEnd = body.indexOf(CRLF, position);
    if (lineEnd === -1 || body.slice(position, lineEnd).trim() !== "") {
      throw new Error("multipart boundary line is malformed");
    }
    const partStart = lineEnd + CRLF.length;
    // The CRLF before a delimiter belongs to the delimiter, not to the part.
    const next = body.indexOf(`${CRLF}${delimiter}`, partStart);
    if (next === -1) throw new Error("multipart body has no closing boundary");
    parts.push(parsePart(body.slice(partStart, next)));
    position = next + CRLF.length;
  }
}

function parsePart(raw: string): MultipartPart {
  const headerEnd = raw.startsWith(CRLF) ? 0 : raw.indexOf(`${CRLF}${CRLF}`);
  if (headerEnd === -1) throw new Error("multipart part has no blank line after its headers");
  const headers = new Headers();
  for (const line of headerEnd === 0 ? [] : raw.slice(0, headerEnd).split(CRLF)) {
    const colon = line.indexOf(":");
    if (colon <= 0) throw new Error(`multipart part header is malformed: ${line}`);
    headers.append(line.slice(0, colon).trim(), line.slice(colon + 1).trim());
  }
  const bodyStart = headerEnd === 0 ? CRLF.length : headerEnd + 2 * CRLF.length;
  return { headers, body: raw.slice(bodyStart) };
}

/** The `name` parameter of a `content-disposition` header, or `undefined`. */
export function dispositionName(disposition: string | null): string | undefined {
  if (disposition === null) return undefined;
  const match = /;\s*name\s*=\s*(?:"([^"]*)"|([^\s;]+))/i.exec(disposition);
  return match ? (match[1] ?? match[2]) : undefined;
}
