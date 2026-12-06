// Content types for the file extensions `expo export` writes into metadata.json. Anything else is
// served as application/octet-stream, which the client accepts: it checks the hash, not the type.
const CONTENT_TYPES = new Map<string, string>(
  Object.entries({
    // Images
    png: "image/png",
    jpg: "image/jpeg",
    jpeg: "image/jpeg",
    gif: "image/gif",
    webp: "image/webp",
    bmp: "image/bmp",
    svg: "image/svg+xml",
    ico: "image/x-icon",
    heic: "image/heic",
    heif: "image/heif",
    avif: "image/avif",
    // Fonts
    ttf: "font/ttf",
    otf: "font/otf",
    woff: "font/woff",
    woff2: "font/woff2",
    // Audio and video
    mp3: "audio/mpeg",
    wav: "audio/wav",
    m4a: "audio/mp4",
    aac: "audio/aac",
    ogg: "audio/ogg",
    mp4: "video/mp4",
    mov: "video/quicktime",
    webm: "video/webm",
    // Data and documents
    json: "application/json",
    txt: "text/plain",
    html: "text/html",
    css: "text/css",
    pdf: "application/pdf",
    xml: "application/xml",
    wasm: "application/wasm",
  }),
);

export function contentTypeForExtension(extension: string): string {
  return CONTENT_TYPES.get(extension.toLowerCase()) ?? "application/octet-stream";
}
