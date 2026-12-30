/**
 * Pure Web-platform encoding and canonical serialization helpers.
 * Uses no Node-specific globals (no Buffer) so this runs unchanged in Node 24+ and Safari.
 */

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8", { fatal: true });

const B64URL_RE = /^[A-Za-z0-9_-]*$/;

export function utf8Encode(text) {
  return textEncoder.encode(String(text));
}

export function utf8Decode(bytes) {
  return textDecoder.decode(bytes);
}

export function toBase64Url(input) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, Math.min(i + chunkSize, bytes.length));
    let part = "";
    for (let j = 0; j < slice.length; j++) {
      part += String.fromCharCode(slice[j]);
    }
    binary += part;
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function fromBase64Url(str) {
  if (typeof str !== "string" || !B64URL_RE.test(str) || str.length % 4 === 1) {
    throw new Error("invalid base64url string");
  }
  const padLen = (4 - (str.length % 4)) % 4;
  const b64 = str.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat(padLen);
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

export function concatBytes(...parts) {
  let total = 0;
  for (const p of parts) {
    total += p.byteLength;
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const p of parts) {
    const view = p instanceof Uint8Array ? p : new Uint8Array(p);
    out.set(view, offset);
    offset += view.byteLength;
  }
  return out;
}

export function constantTimeEqual(a, b) {
  if (!(a instanceof Uint8Array) || !(b instanceof Uint8Array)) {
    return false;
  }
  if (a.byteLength !== b.byteLength) {
    return false;
  }
  let diff = 0;
  for (let i = 0; i < a.byteLength; i++) {
    diff |= a[i] ^ b[i];
  }
  return diff === 0;
}

export function u32be(value) {
  if (!Number.isInteger(value) || value < 0 || value > 0xffffffff) {
    throw new RangeError(`u32be out of range: ${value}`);
  }
  const buf = new Uint8Array(4);
  new DataView(buf.buffer).setUint32(0, value, false);
  return buf;
}

export function readU32be(bytes, offset = 0) {
  return new DataView(bytes.buffer, bytes.byteOffset + offset, 4).getUint32(0, false);
}

export function zeroize(bytes) {
  if (bytes instanceof Uint8Array) {
    bytes.fill(0);
  }
}

function canonicalizeValue(value) {
  if (value === null) {
    return null;
  }
  const t = typeof value;
  if (t === "number") {
    if (!Number.isFinite(value)) {
      throw new Error("non-finite number in canonical JSON");
    }
    return value;
  }
  if (t === "string" || t === "boolean") {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => (item === undefined ? null : canonicalizeValue(item)));
  }
  if (t === "object") {
    const sorted = {};
    const keys = Object.keys(value).sort();
    for (const k of keys) {
      if (value[k] !== undefined) {
        sorted[k] = canonicalizeValue(value[k]);
      }
    }
    return sorted;
  }
  throw new Error(`unsupported type in canonical JSON: ${t}`);
}

/**
 * Deterministic JSON stringification with recursively sorted object keys.
 * Used for AAD and signature transcripts across Node and Safari.
 */
export function canonicalJson(value) {
  return JSON.stringify(canonicalizeValue(value));
}

export function isoNow(clock = Date.now) {
  return new Date(clock()).toISOString();
}

export function parseIsoMs(iso) {
  if (typeof iso !== "string" || iso.length < 10) {
    throw new Error("invalid ISO timestamp");
  }
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) {
    throw new Error(`unparseable timestamp: ${iso}`);
  }
  return ms;
}
