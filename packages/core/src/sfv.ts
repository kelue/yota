// The subset of Expo SFV 0 (a profile of RFC 8941 structured fields) that code signing uses:
// dictionaries whose values are strings, tokens or bare booleans.

export type SfvValue = string | boolean;

/** Serializes a dictionary of string members, e.g. `sig="...", keyid="main"`. */
export function serializeDictionary(members: Record<string, string>): string {
  return Object.entries(members)
    .map(([key, value]) => `${key}="${value.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`)
    .join(", ");
}

/** Parses a dictionary. Throws on anything outside the subset above. */
export function parseDictionary(field: string): Map<string, SfvValue> {
  const members = new Map<string, SfvValue>();
  let i = 0;
  const skipSpaces = () => {
    while (field[i] === " " || field[i] === "\t") i++;
  };

  skipSpaces();
  while (i < field.length) {
    const key = /^[a-z*][a-z0-9_\-.*]*/.exec(field.slice(i))?.[0];
    if (!key) throw new Error(`Malformed dictionary key at ${i}`);
    i += key.length;

    let value: SfvValue = true;
    if (field[i] === "=") {
      i++;
      if (field[i] === '"') {
        i++;
        let text = "";
        for (;;) {
          const char = field[i++];
          if (char === undefined) throw new Error("Unterminated string");
          if (char === '"') break;
          if (char === "\\") {
            const escaped = field[i++];
            if (escaped !== '"' && escaped !== "\\") throw new Error("Bad escape in string");
            text += escaped;
          } else {
            text += char;
          }
        }
        value = text;
      } else {
        const token = /^[A-Za-z*][A-Za-z0-9!#$%&'*+\-.^_`|~:/]*/.exec(field.slice(i))?.[0];
        if (!token) throw new Error(`Malformed value for ${key}`);
        i += token.length;
        value = token;
      }
    }
    members.set(key, value);

    skipSpaces();
    if (i >= field.length) break;
    if (field[i] !== ",") throw new Error(`Expected a comma at ${i}`);
    i++;
    skipSpaces();
    if (i >= field.length) throw new Error("Trailing comma");
  }
  return members;
}
