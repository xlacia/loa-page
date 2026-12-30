/**
 * One-time QR pairing handshake and signed device revocation.
 *
 * Out-of-band QR carries pair_secret (never sent to the relay) and pc_sign_pub.
 * Phone keys are always non-extractable.
 */

import {
  derivePairingKeys,
  deriveRelayGate,
  generateEphemeralEcdh,
  generatePhoneIdentity,
  hmacSign,
  hmacVerify,
  importEcdhPublicRaw,
  importEcdsaPublicRaw,
  randomBytes,
  randomId,
  sha256,
  signEcdsa,
  verifyEcdsa,
} from "./crypto.mjs";
import {
  canonicalJson,
  concatBytes,
  fromBase64Url,
  isoNow,
  parseIsoMs,
  toBase64Url,
  u32be,
  utf8Encode,
  zeroize,
} from "./encoding.mjs";

export const PAIRING_VERSION = 1;
export const DEFAULT_PAIRING_TTL_MS = 120_000;
export const QR_URI_PREFIX = "loa-pair://v1?d=";

export class PairingError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "PairingError";
    this.code = code;
  }
}

async function computePairTranscriptHash(fields) {
  const canonical = canonicalJson({
    domain: "loa-remote-v1-pair",
    v: PAIRING_VERSION,
    pair_id: fields.pair_id,
    machine_id: fields.machine_id,
    store_id: fields.store_id,
    device_id: fields.device_id,
    pc_sign_pub: fields.pc_sign_pub,
    pc_eph_pub: fields.pc_eph_pub,
    phone_sign_pub: fields.phone_sign_pub,
    phone_eph_pub: fields.phone_eph_pub,
    expires_at: fields.expires_at,
  });
  return sha256(utf8Encode(canonical));
}

/**
 * Step 0 (PC): Creates a single-use QR pairing offer and a separate relay registration ticket.
 * pair_secret is placed ONLY in the QR payload and never in relayRegistration.
 */
export async function createPairingOffer(pcIdentity, {
  relayUrl,
  machineId,
  storeId,
  ttlMs = DEFAULT_PAIRING_TTL_MS,
  clock = Date.now,
}) {
  if (!pcIdentity || pcIdentity.role !== "pc") {
    throw new PairingError("invalid_identity", "PC identity is required");
  }
  if (!relayUrl || !machineId || !storeId) {
    throw new PairingError("invalid_args", "relayUrl, machineId, and storeId are required");
  }
  const pairId = randomId(16);
  const pairSecretBytes = randomBytes(32);
  const relayPairTicket = randomId(24);
  const eph = await generateEphemeralEcdh();
  const nowMs = clock();
  const createdAt = new Date(nowMs).toISOString();
  const expiresAt = new Date(nowMs + ttlMs).toISOString();

  const qrPayload = {
    v: PAIRING_VERSION,
    relay_url: String(relayUrl),
    pair_id: pairId,
    relay_pair_ticket: relayPairTicket,
    pair_secret: toBase64Url(pairSecretBytes),
    machine_id: String(machineId),
    store_id: String(storeId),
    pc_sign_pub: pcIdentity.signPubB64,
    pc_eph_pub: eph.pubB64,
    expires_at: expiresAt,
  };

  const ticketHash = toBase64Url(await sha256(utf8Encode(relayPairTicket)));
  const gateInfo = await deriveRelayGate(pairSecretBytes, pairId);
  zeroize(gateInfo.gateBytes);
  const relayRegistration = {
    v: PAIRING_VERSION,
    pair_id: pairId,
    ticket_hash: ticketHash,
    gate_hash: gateInfo.gateHash,
    machine_id: String(machineId),
    store_id: String(storeId),
    pc_sign_pub: pcIdentity.signPubB64,
    created_at: createdAt,
    expires_at: expiresAt,
  };

  const qrUri = QR_URI_PREFIX + toBase64Url(utf8Encode(canonicalJson(qrPayload)));

  const offer = {
    pairId,
    machineId: String(machineId),
    storeId: String(storeId),
    pcSignPubB64: pcIdentity.signPubB64,
    pcEphPrivateKey: eph.privateKey,
    pcEphPubB64: eph.pubB64,
    pairSecretBytes,
    createdAtMs: nowMs,
    expiresAtMs: nowMs + ttlMs,
    expiresAt,
    consumed: false,
    consume() {
      this.consumed = true;
      zeroize(this.pairSecretBytes);
      this.pcEphPrivateKey = null;
    },
  };

  return { offer, qrPayload, qrUri, relayRegistration };
}

export function parsePairingQr(input) {
  let obj;
  if (typeof input === "string") {
    const trimmed = input.trim();
    if (trimmed.startsWith(QR_URI_PREFIX)) {
      const decoded = new TextDecoder("utf-8", { fatal: true }).decode(
        fromBase64Url(trimmed.slice(QR_URI_PREFIX.length)),
      );
      obj = JSON.parse(decoded);
    } else {
      obj = JSON.parse(trimmed);
    }
  } else if (input && typeof input === "object") {
    obj = input;
  } else {
    throw new PairingError("invalid_qr", "QR input must be a URI, JSON string, or object");
  }

  if (obj.v !== PAIRING_VERSION) {
    throw new PairingError("unsupported_version", `unsupported pairing version: ${obj.v}`);
  }
  const required = [
    "relay_url",
    "pair_id",
    "relay_pair_ticket",
    "pair_secret",
    "machine_id",
    "store_id",
    "pc_sign_pub",
    "pc_eph_pub",
    "expires_at",
  ];
  for (const field of required) {
    if (typeof obj[field] !== "string" || obj[field].length === 0) {
      throw new PairingError("invalid_qr", `missing QR field: ${field}`);
    }
  }
  if (fromBase64Url(obj.pair_secret).byteLength !== 32) {
    throw new PairingError("invalid_qr", "pair_secret must decode to 32 bytes");
  }
  parseIsoMs(obj.expires_at);
  return obj;
}

/**
 * Step 1 (Phone): Scans QR, generates non-extractable phone keys, derives session keys,
 * and builds an authenticated pair_init message.
 */
export async function phoneStartPairing(qrInput, {
  deviceLabel = "iPhone",
  clock = Date.now,
} = {}) {
  const qr = parsePairingQr(qrInput);
  const nowMs = clock();
  if (nowMs > parseIsoMs(qr.expires_at)) {
    throw new PairingError("pair_expired", "pairing QR code has expired");
  }

  const phoneIdentity = await generatePhoneIdentity();
  const deviceId = randomId(16);
  const pcSignPubKey = await importEcdsaPublicRaw(qr.pc_sign_pub);
  const pcEphPubKey = await importEcdhPublicRaw(qr.pc_eph_pub);
  const pairSecretBytes = fromBase64Url(qr.pair_secret);

  const transcriptFields = {
    pair_id: qr.pair_id,
    machine_id: qr.machine_id,
    store_id: qr.store_id,
    device_id: deviceId,
    pc_sign_pub: qr.pc_sign_pub,
    pc_eph_pub: qr.pc_eph_pub,
    phone_sign_pub: phoneIdentity.signPubB64,
    phone_eph_pub: phoneIdentity.ecdhPubB64,
    expires_at: qr.expires_at,
  };
  const transcriptHash = await computePairTranscriptHash(transcriptFields);

  let derived;
  let relayGate = null;
  try {
    const gateInfo = await deriveRelayGate(pairSecretBytes, qr.pair_id);
    relayGate = gateInfo.gateB64;
    zeroize(gateInfo.gateBytes);
    derived = await derivePairingKeys({
      localEcdhPrivateKey: phoneIdentity.ecdhPrivateKey,
      peerEcdhPubKey: pcEphPubKey,
      pairSecretBytes,
      transcriptSaltBytes: transcriptHash,
      extractableSessionKeys: false, // Phone session keys are unconditionally non-extractable.
    });
  } finally {
    zeroize(pairSecretBytes);
  }

  if (
    derived.p2cKey.extractable ||
    derived.c2pKey.extractable ||
    derived.tagKey.extractable
  ) {
    throw new PairingError("non_extractable_required", "derived phone keys must be non-extractable");
  }

  const phoneProof = await hmacSign(
    derived.confirmKey,
    concatBytes(utf8Encode("phone-confirm|"), transcriptHash),
  );
  const phoneSig = await signEcdsa(
    phoneIdentity.signPrivateKey,
    concatBytes(utf8Encode("loa-pair-init-v1|"), transcriptHash),
  );

  const pairInit = {
    v: PAIRING_VERSION,
    kind: "pair_init",
    pair_id: qr.pair_id,
    relay_pair_ticket: qr.relay_pair_ticket,
    machine_id: qr.machine_id,
    store_id: qr.store_id,
    device_id: deviceId,
    device_label: String(deviceLabel).slice(0, 64),
    phone_sign_pub: phoneIdentity.signPubB64,
    phone_eph_pub: phoneIdentity.ecdhPubB64,
    key_id: derived.keyId,
    created_at: isoNow(clock),
    phone_proof: toBase64Url(phoneProof),
    phone_sig: toBase64Url(phoneSig),
  };

  const pendingPhoneState = {
    qr,
    deviceId,
    phoneIdentity,
    pcSignPubKey,
    transcriptHash,
    derived,
    relayGate,
  };

  return { pairInit, pendingPhoneState, relayGate };
}

/**
 * Step 2 (PC): Validates pair_init against the single-use offer, verifies phone signature
 * and out-of-band pair_secret proof, consumes the offer, and returns pair_confirm + PC session.
 */
export async function pcCompletePairing(pcIdentity, offer, pairInit, {
  pairingGen,
  extractableSessionKeys = true,
  clock = Date.now,
}) {
  if (!pcIdentity || pcIdentity.role !== "pc") {
    throw new PairingError("invalid_identity", "PC identity is required");
  }
  if (!offer || offer.consumed) {
    throw new PairingError("pair_reused", "pairing offer already consumed or missing");
  }
  if (!Number.isInteger(pairingGen) || pairingGen < 1) {
    throw new PairingError("invalid_pairing_gen", "pairingGen must be a positive integer");
  }
  const nowMs = clock();
  if (nowMs > offer.expiresAtMs) {
    offer.consume();
    throw new PairingError("pair_expired", "pairing offer has expired");
  }
  if (!pairInit || pairInit.v !== PAIRING_VERSION || pairInit.kind !== "pair_init") {
    throw new PairingError("invalid_pair_init", "invalid pair_init message");
  }
  if (
    pairInit.pair_id !== offer.pairId ||
    pairInit.machine_id !== offer.machineId ||
    pairInit.store_id !== offer.storeId
  ) {
    throw new PairingError("pair_mismatch", "pair_init does not match active offer");
  }
  if (typeof pairInit.device_id !== "string" || pairInit.device_id.length < 8) {
    throw new PairingError("invalid_pair_init", "missing device_id");
  }

  const phoneSignPubKey = await importEcdsaPublicRaw(pairInit.phone_sign_pub);
  const phoneEphPubKey = await importEcdhPublicRaw(pairInit.phone_eph_pub);

  const transcriptFields = {
    pair_id: offer.pairId,
    machine_id: offer.machineId,
    store_id: offer.storeId,
    device_id: pairInit.device_id,
    pc_sign_pub: offer.pcSignPubB64,
    pc_eph_pub: offer.pcEphPubB64,
    phone_sign_pub: pairInit.phone_sign_pub,
    phone_eph_pub: pairInit.phone_eph_pub,
    expires_at: offer.expiresAt,
  };
  const transcriptHash = await computePairTranscriptHash(transcriptFields);

  const sigValid = await verifyEcdsa(
    phoneSignPubKey,
    fromBase64Url(pairInit.phone_sig),
    concatBytes(utf8Encode("loa-pair-init-v1|"), transcriptHash),
  );
  if (!sigValid) {
    throw new PairingError("invalid_signature", "pair_init ECDSA signature verification failed");
  }

  const derived = await derivePairingKeys({
    localEcdhPrivateKey: offer.pcEphPrivateKey,
    peerEcdhPubKey: phoneEphPubKey,
    pairSecretBytes: offer.pairSecretBytes,
    transcriptSaltBytes: transcriptHash,
    extractableSessionKeys,
  });

  if (pairInit.key_id !== derived.keyId) {
    throw new PairingError("key_id_mismatch", "derived key_id mismatch");
  }

  const proofValid = await hmacVerify(
    derived.confirmKey,
    fromBase64Url(pairInit.phone_proof),
    concatBytes(utf8Encode("phone-confirm|"), transcriptHash),
  );
  if (!proofValid) {
    throw new PairingError("invalid_proof", "pair_init pair_secret proof verification failed");
  }

  // Consume single-use offer immediately once verified.
  offer.consume();

  const pcProof = await hmacSign(
    derived.confirmKey,
    concatBytes(utf8Encode("pc-confirm|"), transcriptHash, u32be(pairingGen)),
  );
  const pcSig = await signEcdsa(
    pcIdentity.signPrivateKey,
    concatBytes(utf8Encode("loa-pair-confirm-v1|"), transcriptHash, u32be(pairingGen)),
  );

  const pairConfirm = {
    v: PAIRING_VERSION,
    kind: "pair_confirm",
    pair_id: offer.pairId,
    machine_id: offer.machineId,
    store_id: offer.storeId,
    device_id: pairInit.device_id,
    pairing_gen: pairingGen,
    key_id: derived.keyId,
    pc_sign_pub: offer.pcSignPubB64,
    pc_eph_pub: offer.pcEphPubB64,
    phone_sign_pub: pairInit.phone_sign_pub,
    phone_eph_pub: pairInit.phone_eph_pub,
    expires_at: offer.expiresAt,
    confirmed_at: isoNow(clock),
    pc_proof: toBase64Url(pcProof),
    pc_sig: toBase64Url(pcSig),
  };

  const session = {
    role: "pc",
    machineId: offer.machineId,
    storeId: offer.storeId,
    deviceId: pairInit.device_id,
    pairingGen,
    keyId: derived.keyId,
    localSignPrivateKey: pcIdentity.signPrivateKey,
    localSignPubB64: pcIdentity.signPubB64,
    peerSignPublicKey: phoneSignPubKey,
    peerSignPubB64: pairInit.phone_sign_pub,
    encryptKey: derived.c2pKey,
    decryptKey: derived.p2cKey,
    tagKey: derived.tagKey,
  };

  return { pairConfirm, session };
}

/**
 * Verifies the PC's ECDSA signature on pair_confirm. Usable by both the relay (without pair_secret)
 * and the phone.
 */
export async function verifyPairConfirmSignature(expectedPcSignPubB64, pairConfirm) {
  if (!pairConfirm || pairConfirm.v !== PAIRING_VERSION || pairConfirm.kind !== "pair_confirm") {
    return false;
  }
  if (pairConfirm.pc_sign_pub !== expectedPcSignPubB64) {
    return false;
  }
  if (!Number.isInteger(pairConfirm.pairing_gen) || pairConfirm.pairing_gen < 1) {
    return false;
  }
  const pcSignPubKey = await importEcdsaPublicRaw(expectedPcSignPubB64);
  const transcriptHash = await computePairTranscriptHash(pairConfirm);
  return verifyEcdsa(
    pcSignPubKey,
    fromBase64Url(pairConfirm.pc_sig),
    concatBytes(utf8Encode("loa-pair-confirm-v1|"), transcriptHash, u32be(pairConfirm.pairing_gen)),
  );
}

/**
 * Step 3 (Phone): Verifies PC's signature and pair_secret confirmation MAC,
 * discards temporary pairing secrets, and returns the final non-extractable Phone session.
 */
export async function phoneCompletePairing(pendingPhoneState, pairConfirm) {
  if (!pendingPhoneState || !pairConfirm || pairConfirm.kind !== "pair_confirm") {
    throw new PairingError("invalid_pair_confirm", "missing pending state or pair_confirm");
  }
  const { qr, deviceId, phoneIdentity, pcSignPubKey, transcriptHash, derived } = pendingPhoneState;
  if (
    pairConfirm.pair_id !== qr.pair_id ||
    pairConfirm.machine_id !== qr.machine_id ||
    pairConfirm.store_id !== qr.store_id ||
    pairConfirm.device_id !== deviceId ||
    pairConfirm.key_id !== derived.keyId ||
    pairConfirm.pc_sign_pub !== qr.pc_sign_pub ||
    pairConfirm.pc_eph_pub !== qr.pc_eph_pub ||
    pairConfirm.phone_sign_pub !== phoneIdentity.signPubB64 ||
    pairConfirm.phone_eph_pub !== phoneIdentity.ecdhPubB64 ||
    pairConfirm.expires_at !== qr.expires_at
  ) {
    throw new PairingError("pair_mismatch", "pair_confirm fields do not match pairing transcript");
  }
  if (!Number.isInteger(pairConfirm.pairing_gen) || pairConfirm.pairing_gen < 1) {
    throw new PairingError("invalid_pairing_gen", "invalid pairing_gen in pair_confirm");
  }

  const sigValid = await verifyEcdsa(
    pcSignPubKey,
    fromBase64Url(pairConfirm.pc_sig),
    concatBytes(utf8Encode("loa-pair-confirm-v1|"), transcriptHash, u32be(pairConfirm.pairing_gen)),
  );
  if (!sigValid) {
    throw new PairingError("invalid_signature", "pair_confirm PC signature verification failed");
  }

  const proofValid = await hmacVerify(
    derived.confirmKey,
    fromBase64Url(pairConfirm.pc_proof),
    concatBytes(utf8Encode("pc-confirm|"), transcriptHash, u32be(pairConfirm.pairing_gen)),
  );
  if (!proofValid) {
    throw new PairingError("invalid_proof", "pair_confirm PC proof verification failed");
  }

  return {
    role: "phone",
    machineId: qr.machine_id,
    storeId: qr.store_id,
    deviceId,
    pairingGen: pairConfirm.pairing_gen,
    keyId: derived.keyId,
    localSignPrivateKey: phoneIdentity.signPrivateKey,
    localSignPubB64: phoneIdentity.signPubB64,
    peerSignPublicKey: pcSignPubKey,
    peerSignPubB64: qr.pc_sign_pub,
    encryptKey: derived.p2cKey,
    decryptKey: derived.c2pKey,
    tagKey: derived.tagKey,
  };
}

/**
 * Creates a PC-signed device revocation record verifiable by both the relay and the phone.
 */
export async function createRevocation(pcIdentity, {
  machineId,
  storeId,
  deviceId,
  pairingGen,
  reason = "user_revoked",
  clock = Date.now,
}) {
  if (!pcIdentity || pcIdentity.role !== "pc") {
    throw new PairingError("invalid_identity", "PC identity is required for revocation");
  }
  const body = {
    v: PAIRING_VERSION,
    kind: "revoke",
    machine_id: String(machineId),
    store_id: String(storeId),
    device_id: String(deviceId),
    pairing_gen: pairingGen,
    revoked_at: isoNow(clock),
    reason: String(reason),
  };
  const sig = await signEcdsa(
    pcIdentity.signPrivateKey,
    utf8Encode("loa-revoke-v1|" + canonicalJson(body)),
  );
  return {
    ...body,
    pc_sign_pub: pcIdentity.signPubB64,
    pc_sig: toBase64Url(sig),
  };
}

export async function verifyRevocation(expectedPcSignPubB64, revocation) {
  if (!revocation || revocation.v !== PAIRING_VERSION || revocation.kind !== "revoke") {
    return false;
  }
  if (revocation.pc_sign_pub !== expectedPcSignPubB64) {
    return false;
  }
  if (!Number.isInteger(revocation.pairing_gen) || revocation.pairing_gen < 1) {
    return false;
  }
  const body = {
    v: revocation.v,
    kind: revocation.kind,
    machine_id: revocation.machine_id,
    store_id: revocation.store_id,
    device_id: revocation.device_id,
    pairing_gen: revocation.pairing_gen,
    revoked_at: revocation.revoked_at,
    reason: revocation.reason,
  };
  const pcSignPubKey = await importEcdsaPublicRaw(expectedPcSignPubB64);
  return verifyEcdsa(
    pcSignPubKey,
    fromBase64Url(revocation.pc_sig),
    utf8Encode("loa-revoke-v1|" + canonicalJson(body)),
  );
}
