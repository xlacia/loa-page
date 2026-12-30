/**
 * Standard Web Crypto primitives (P-256 ECDSA, P-256 ECDH, HKDF-SHA-256, AES-256-GCM, HMAC-SHA-256).
 * Phone keys are unconditionally created with extractable = false.
 */

import {
  concatBytes,
  fromBase64Url,
  toBase64Url,
  u32be,
  utf8Encode,
  zeroize,
} from "./encoding.mjs";

const ECDSA_PARAMS = Object.freeze({ name: "ECDSA", namedCurve: "P-256" });
const ECDSA_SIGN_PARAMS = Object.freeze({ name: "ECDSA", hash: "SHA-256" });
const ECDH_PARAMS = Object.freeze({ name: "ECDH", namedCurve: "P-256" });
const P256_RAW_PUB_LEN = 65;
const P256_SIG_LEN = 64;

export function getCrypto() {
  const c = globalThis.crypto;
  if (!c || !c.subtle || typeof c.getRandomValues !== "function") {
    throw new Error("Web Crypto API is unavailable in this runtime");
  }
  return c;
}

export function randomBytes(length) {
  const out = new Uint8Array(length);
  getCrypto().getRandomValues(out);
  return out;
}

export function randomId(bytes = 16) {
  return toBase64Url(randomBytes(bytes));
}

export function randomU32() {
  const bytes = randomBytes(4);
  return new DataView(bytes.buffer).getUint32(0, false);
}

export async function sha256(data) {
  const bytes = data instanceof Uint8Array ? data : utf8Encode(data);
  const digest = await getCrypto().subtle.digest("SHA-256", bytes);
  return new Uint8Array(digest);
}

export async function exportPublicKeyRawB64(publicKey) {
  const raw = new Uint8Array(await getCrypto().subtle.exportKey("raw", publicKey));
  if (raw.byteLength !== P256_RAW_PUB_LEN || raw[0] !== 0x04) {
    throw new Error("unexpected P-256 public key encoding");
  }
  return toBase64Url(raw);
}

export async function importEcdsaPublicRaw(b64) {
  const raw = fromBase64Url(b64);
  if (raw.byteLength !== P256_RAW_PUB_LEN || raw[0] !== 0x04) {
    throw new Error("invalid P-256 ECDSA public key");
  }
  return getCrypto().subtle.importKey("raw", raw, ECDSA_PARAMS, true, ["verify"]);
}

export async function importEcdhPublicRaw(b64) {
  const raw = fromBase64Url(b64);
  if (raw.byteLength !== P256_RAW_PUB_LEN || raw[0] !== 0x04) {
    throw new Error("invalid P-256 ECDH public key");
  }
  return getCrypto().subtle.importKey("raw", raw, ECDH_PARAMS, true, []);
}

/**
 * Generates non-extractable phone device identity keys (ECDSA signing + ECDH agreement).
 * Private keys can be stored in Safari IndexedDB via structured clone and cannot be exported.
 */
export async function generatePhoneIdentity() {
  const subtle = getCrypto().subtle;
  const signPair = await subtle.generateKey(ECDSA_PARAMS, false, ["sign", "verify"]);
  const ecdhPair = await subtle.generateKey(ECDH_PARAMS, false, ["deriveBits"]);
  if (signPair.privateKey.extractable || ecdhPair.privateKey.extractable) {
    throw new Error("phone private keys must be non-extractable");
  }
  return {
    role: "phone",
    signPrivateKey: signPair.privateKey,
    signPublicKey: signPair.publicKey,
    signPubB64: await exportPublicKeyRawB64(signPair.publicKey),
    ecdhPrivateKey: ecdhPair.privateKey,
    ecdhPublicKey: ecdhPair.publicKey,
    ecdhPubB64: await exportPublicKeyRawB64(ecdhPair.publicKey),
  };
}

/**
 * Generates PC Bridge signing identity. Extractable defaults to true for local PC persistence.
 */
export async function generatePcIdentity({ extractable = true } = {}) {
  const subtle = getCrypto().subtle;
  const signPair = await subtle.generateKey(ECDSA_PARAMS, Boolean(extractable), ["sign", "verify"]);
  return {
    role: "pc",
    signPrivateKey: signPair.privateKey,
    signPublicKey: signPair.publicKey,
    signPubB64: await exportPublicKeyRawB64(signPair.publicKey),
  };
}

export async function exportPcIdentityJwk(pcIdentity) {
  const subtle = getCrypto().subtle;
  return {
    signPrivateJwk: await subtle.exportKey("jwk", pcIdentity.signPrivateKey),
    signPublicJwk: await subtle.exportKey("jwk", pcIdentity.signPublicKey),
    signPubB64: pcIdentity.signPubB64,
  };
}

export async function importPcIdentityJwk(exported, { extractable = true } = {}) {
  const subtle = getCrypto().subtle;
  const signPrivateKey = await subtle.importKey(
    "jwk",
    exported.signPrivateJwk,
    ECDSA_PARAMS,
    Boolean(extractable),
    ["sign"],
  );
  const signPublicKey = await subtle.importKey(
    "jwk",
    exported.signPublicJwk,
    ECDSA_PARAMS,
    true,
    ["verify"],
  );
  const signPubB64 = await exportPublicKeyRawB64(signPublicKey);
  if (exported.signPubB64 && exported.signPubB64 !== signPubB64) {
    throw new Error("PC identity public key mismatch");
  }
  return {
    role: "pc",
    signPrivateKey,
    signPublicKey,
    signPubB64,
  };
}

export async function generateEphemeralEcdh() {
  const subtle = getCrypto().subtle;
  const pair = await subtle.generateKey(ECDH_PARAMS, false, ["deriveBits"]);
  return {
    privateKey: pair.privateKey,
    publicKey: pair.publicKey,
    pubB64: await exportPublicKeyRawB64(pair.publicKey),
  };
}

export async function signEcdsa(privateKey, dataBytes) {
  const sig = new Uint8Array(
    await getCrypto().subtle.sign(ECDSA_SIGN_PARAMS, privateKey, dataBytes),
  );
  if (sig.byteLength !== P256_SIG_LEN) {
    throw new Error("unexpected ECDSA signature length");
  }
  return sig;
}

export async function verifyEcdsa(publicKey, sigBytes, dataBytes) {
  if (!(sigBytes instanceof Uint8Array) || sigBytes.byteLength !== P256_SIG_LEN) {
    return false;
  }
  try {
    return await getCrypto().subtle.verify(ECDSA_SIGN_PARAMS, publicKey, sigBytes, dataBytes);
  } catch {
    return false;
  }
}

/**
 * Derives directional AES-256-GCM keys, opaque routing HMAC key, confirmation key, and key_id
 * from ECDH(local, peer) || pair_secret via HKDF-SHA-256.
 */
export async function derivePairingKeys({
  localEcdhPrivateKey,
  peerEcdhPubKey,
  pairSecretBytes,
  transcriptSaltBytes,
  extractableSessionKeys = false,
}) {
  if (!(pairSecretBytes instanceof Uint8Array) || pairSecretBytes.byteLength !== 32) {
    throw new Error("pair_secret must be 32 bytes");
  }
  const subtle = getCrypto().subtle;
  const ecdhBits = new Uint8Array(
    await subtle.deriveBits({ name: "ECDH", public: peerEcdhPubKey }, localEcdhPrivateKey, 256),
  );
  const ikm = concatBytes(ecdhBits, pairSecretBytes);
  try {
    const hkdfKey = await subtle.importKey("raw", ikm, "HKDF", false, ["deriveKey", "deriveBits"]);
    const ext = Boolean(extractableSessionKeys);
    const p2cKey = await subtle.deriveKey(
      {
        name: "HKDF",
        hash: "SHA-256",
        salt: transcriptSaltBytes,
        info: utf8Encode("loa-remote-v1|aead-p2c"),
      },
      hkdfKey,
      { name: "AES-GCM", length: 256 },
      ext,
      ["encrypt", "decrypt"],
    );
    const c2pKey = await subtle.deriveKey(
      {
        name: "HKDF",
        hash: "SHA-256",
        salt: transcriptSaltBytes,
        info: utf8Encode("loa-remote-v1|aead-c2p"),
      },
      hkdfKey,
      { name: "AES-GCM", length: 256 },
      ext,
      ["encrypt", "decrypt"],
    );
    const tagKey = await subtle.deriveKey(
      {
        name: "HKDF",
        hash: "SHA-256",
        salt: transcriptSaltBytes,
        info: utf8Encode("loa-remote-v1|routing-tag"),
      },
      hkdfKey,
      { name: "HMAC", hash: "SHA-256", length: 256 },
      ext,
      ["sign", "verify"],
    );
    const confirmKey = await subtle.deriveKey(
      {
        name: "HKDF",
        hash: "SHA-256",
        salt: transcriptSaltBytes,
        info: utf8Encode("loa-remote-v1|pair-confirm"),
      },
      hkdfKey,
      { name: "HMAC", hash: "SHA-256", length: 256 },
      false,
      ["sign", "verify"],
    );
    const keyIdBits = new Uint8Array(
      await subtle.deriveBits(
        {
          name: "HKDF",
          hash: "SHA-256",
          salt: transcriptSaltBytes,
          info: utf8Encode("loa-remote-v1|key-id"),
        },
        hkdfKey,
        128,
      ),
    );
    return {
      p2cKey,
      c2pKey,
      tagKey,
      confirmKey,
      keyId: toBase64Url(keyIdBits),
    };
  } finally {
    zeroize(ecdhBits);
    zeroize(ikm);
  }
}

export async function exportSessionKeysRaw(keys) {
  const subtle = getCrypto().subtle;
  return {
    p2cB64: toBase64Url(new Uint8Array(await subtle.exportKey("raw", keys.p2cKey))),
    c2pB64: toBase64Url(new Uint8Array(await subtle.exportKey("raw", keys.c2pKey))),
    tagB64: toBase64Url(new Uint8Array(await subtle.exportKey("raw", keys.tagKey))),
  };
}

export async function importSessionKeysRaw(raw, { extractable = true } = {}) {
  const subtle = getCrypto().subtle;
  const ext = Boolean(extractable);
  const p2cKey = await subtle.importKey(
    "raw",
    fromBase64Url(raw.p2cB64),
    { name: "AES-GCM", length: 256 },
    ext,
    ["encrypt", "decrypt"],
  );
  const c2pKey = await subtle.importKey(
    "raw",
    fromBase64Url(raw.c2pB64),
    { name: "AES-GCM", length: 256 },
    ext,
    ["encrypt", "decrypt"],
  );
  const tagKey = await subtle.importKey(
    "raw",
    fromBase64Url(raw.tagB64),
    { name: "HMAC", hash: "SHA-256", length: 256 },
    ext,
    ["sign", "verify"],
  );
  return { p2cKey, c2pKey, tagKey };
}

/**
 * Deterministic 96-bit AES-GCM nonce bound to (stream_epoch, stream_salt, seq).
 */
export function buildEnvelopeNonce(streamEpoch, streamSalt, seq) {
  return concatBytes(u32be(streamEpoch), u32be(streamSalt), u32be(seq));
}

export async function aeadEncrypt(aesKey, nonce, plaintext, aad) {
  const ct = await getCrypto().subtle.encrypt(
    { name: "AES-GCM", iv: nonce, additionalData: aad, tagLength: 128 },
    aesKey,
    plaintext,
  );
  return new Uint8Array(ct);
}

export async function aeadDecrypt(aesKey, nonce, ciphertext, aad) {
  const pt = await getCrypto().subtle.decrypt(
    { name: "AES-GCM", iv: nonce, additionalData: aad, tagLength: 128 },
    aesKey,
    ciphertext,
  );
  return new Uint8Array(pt);
}

export async function hmacSign(hmacKey, dataBytes) {
  return new Uint8Array(await getCrypto().subtle.sign("HMAC", hmacKey, dataBytes));
}

export async function hmacVerify(hmacKey, macBytes, dataBytes) {
  try {
    return await getCrypto().subtle.verify("HMAC", hmacKey, macBytes, dataBytes);
  } catch {
    return false;
  }
}

/**
 * Opaque relay routing tag for a conversation (hides session_key from the relay).
 */
export async function computeConvKey(tagKey, sessionKey) {
  const mac = await hmacSign(tagKey, utf8Encode(`conv:${sessionKey}`));
  return toBase64Url(mac.subarray(0, 16));
}

/**
 * Derives the 32-byte relay access gate and its SHA-256 hash from pair_secret + pair_id.
 *   gate = HKDF-SHA256(ikm = pair_secret, salt = utf8(pair_id), info = "loa-relay-gate-v1"), 32 bytes
 *   gateHash = base64url(SHA-256(gate))
 */
export async function deriveRelayGate(pairSecretBytes, pairId) {
  if (!(pairSecretBytes instanceof Uint8Array) || pairSecretBytes.byteLength !== 32) {
    throw new Error("pair_secret must be 32 bytes");
  }
  if (typeof pairId !== "string" || pairId.length === 0) {
    throw new Error("pair_id must be a non-empty string");
  }
  const subtle = getCrypto().subtle;
  const hkdfKey = await subtle.importKey("raw", pairSecretBytes, "HKDF", false, ["deriveBits"]);
  const gateBytes = new Uint8Array(
    await subtle.deriveBits(
      {
        name: "HKDF",
        hash: "SHA-256",
        salt: utf8Encode(pairId),
        info: utf8Encode("loa-relay-gate-v1"),
      },
      hkdfKey,
      256,
    ),
  );
  const gateHashBytes = await sha256(gateBytes);
  return {
    gateBytes,
    gateB64: toBase64Url(gateBytes),
    gateHash: toBase64Url(gateHashBytes),
  };
}

/**
 * Opaque relay routing tag for a cached conversation page.
 */
export async function computePageKey(tagKey, sessionKey, transcriptEpoch, beforeCursor = null) {
  const cursor = beforeCursor == null ? "latest" : String(beforeCursor);
  const mac = await hmacSign(
    tagKey,
    utf8Encode(`page:${sessionKey}\0${transcriptEpoch}\0${cursor}`),
  );
  return toBase64Url(mac.subarray(0, 16));
}
