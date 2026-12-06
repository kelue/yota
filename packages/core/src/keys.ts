// PEM and just enough DER for code signing keys. WebCrypto imports PKCS#8 private keys and SPKI
// public keys only, but `expo-updates codesigning:generate` writes a PKCS#1 private key and an
// X.509 certificate, so the core converts them itself (ADR 0002).

const SIGNING_ALGORITHM = { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" } as const;

/** A private key, checked and converted to PKCS#8 DER, but not yet imported. */
export interface PrivateKeyDer {
  pkcs8: Uint8Array<ArrayBuffer>;
}

/**
 * Reads a PEM private key: PKCS#1 (`RSA PRIVATE KEY`, what Expo's tool writes) or PKCS#8
 * (`PRIVATE KEY`). Throws without echoing any of the key when the PEM isn't one of those.
 */
export function parsePrivateKeyPem(pem: string): PrivateKeyDer {
  const { label, der } = decodePem(pem);
  if (label === "PRIVATE KEY") return { pkcs8: der };
  if (label === "RSA PRIVATE KEY") return { pkcs8: pkcs1ToPkcs8(der) };
  throw new Error(`Unsupported private key PEM "${label}": use PKCS#1 or unencrypted PKCS#8`);
}

export function importPrivateKey(key: PrivateKeyDer): Promise<CryptoKey> {
  return crypto.subtle.importKey("pkcs8", key.pkcs8, SIGNING_ALGORITHM, false, ["sign"]);
}

/** Imports the public key from a PEM certificate (X.509) or public key (SPKI). */
export function importPublicKey(pem: string): Promise<CryptoKey> {
  const { label, der } = decodePem(pem);
  let spki: Uint8Array<ArrayBuffer>;
  if (label === "PUBLIC KEY") spki = der;
  else if (label === "CERTIFICATE") spki = certificateSpki(der);
  else throw new Error(`Unsupported public key PEM "${label}": use a CERTIFICATE or PUBLIC KEY`);
  return crypto.subtle.importKey("spki", spki, SIGNING_ALGORITHM, false, ["verify"]);
}

export async function sign(key: CryptoKey, data: Uint8Array<ArrayBuffer>): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.sign(SIGNING_ALGORITHM, key, data));
}

export function verify(
  key: CryptoKey,
  signature: Uint8Array<ArrayBuffer>,
  data: Uint8Array<ArrayBuffer>,
): Promise<boolean> {
  return crypto.subtle.verify(SIGNING_ALGORITHM, key, signature, data);
}

function decodePem(pem: string): { label: string; der: Uint8Array<ArrayBuffer> } {
  const match = /-----BEGIN ([A-Z0-9 ]+)-----([\s\S]*?)-----END \1-----/.exec(pem);
  if (!match) throw new Error("Not a PEM block");
  const [, label = "", body = ""] = match;
  try {
    return { label, der: Uint8Array.from(atob(body.replace(/\s+/g, "")), (c) => c.charCodeAt(0)) };
  } catch {
    throw new Error(`PEM "${label}" has a malformed body`);
  }
}

// rsaEncryption (1.2.840.113549.1.1.1) with NULL parameters.
const RSA_ALGORITHM_IDENTIFIER = [
  0x30, 0x0d, 0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01, 0x05, 0x00,
];

/** PrivateKeyInfo ::= SEQUENCE { version 0, rsaEncryption, OCTET STRING { RSAPrivateKey } } */
function pkcs1ToPkcs8(pkcs1: Uint8Array): Uint8Array<ArrayBuffer> {
  const version = [0x02, 0x01, 0x00];
  return derElement(0x30, [...version, ...RSA_ALGORITHM_IDENTIFIER, ...derElement(0x04, pkcs1)]);
}

function derElement(tag: number, content: ArrayLike<number>): Uint8Array<ArrayBuffer> {
  const length = content.length;
  const lengthBytes: number[] = [];
  if (length < 0x80) {
    lengthBytes.push(length);
  } else {
    for (let rest = length; rest > 0; rest = Math.floor(rest / 256))
      lengthBytes.unshift(rest % 256);
    lengthBytes.unshift(0x80 | lengthBytes.length);
  }
  const out = new Uint8Array(1 + lengthBytes.length + length);
  out[0] = tag;
  out.set(lengthBytes, 1);
  out.set(Array.from(content), 1 + lengthBytes.length);
  return out;
}

interface DerElement {
  tag: number;
  /** Where the element's content starts and ends. */
  start: number;
  end: number;
  /** Where the whole element, header included, starts. */
  offset: number;
}

function readElement(der: Uint8Array, offset: number): DerElement {
  const tag = der[offset];
  let length = der[offset + 1];
  if (tag === undefined || length === undefined) throw new Error("Truncated DER");
  let start = offset + 2;
  if (length & 0x80) {
    const count = length & 0x7f;
    if (count === 0 || count > 4) throw new Error("Unsupported DER length");
    length = 0;
    for (let i = 0; i < count; i++) length = length * 256 + (der[start + i] ?? 0);
    start += count;
  }
  const end = start + length;
  if (end > der.length) throw new Error("Truncated DER");
  return { tag, start, end, offset };
}

function children(der: Uint8Array, parent: DerElement): DerElement[] {
  const elements: DerElement[] = [];
  for (let offset = parent.start; offset < parent.end; ) {
    const element = readElement(der, offset);
    elements.push(element);
    offset = element.end;
  }
  return elements;
}

/**
 * The SubjectPublicKeyInfo of an X.509 certificate. TBSCertificate is version [0] (optional),
 * serialNumber, signature, issuer, validity, subject, then subjectPublicKeyInfo.
 */
function certificateSpki(der: Uint8Array): Uint8Array<ArrayBuffer> {
  try {
    const certificate = readElement(der, 0);
    const [tbs] = children(der, certificate);
    if (certificate.tag !== 0x30 || tbs?.tag !== 0x30) throw new Error("not a certificate");
    const fields = children(der, tbs);
    const index = fields[0]?.tag === 0xa0 ? 6 : 5;
    const spki = fields[index];
    if (spki?.tag !== 0x30) throw new Error("no subjectPublicKeyInfo");
    return der.slice(spki.offset, spki.end);
  } catch (error) {
    throw new Error(`Malformed certificate: ${(error as Error).message}`);
  }
}
