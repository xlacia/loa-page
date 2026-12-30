/**
 * Bidirectional authenticated & encrypted message envelopes (Contract 4).
 * Runs unchanged in Node 24+ (PC Bridge) and Safari (iOS PWA).
 */

import {
  aeadDecrypt,
  aeadEncrypt,
  buildEnvelopeNonce,
  computeConvKey,
  computePageKey,
  randomId,
  randomU32,
  sha256,
  signEcdsa,
  verifyEcdsa,
} from "./crypto.mjs";
import {
  canonicalJson,
  concatBytes,
  constantTimeEqual,
  fromBase64Url,
  isoNow,
  parseIsoMs,
  toBase64Url,
  utf8Decode,
  utf8Encode,
} from "./encoding.mjs";
import {
  ChunkReassembler,
  PageGuard,
  ReceiptGuard,
  ReplayWindow,
  SnapshotGuard,
  TransportError,
} from "./replay.mjs";

export const TRANSPORT_VERSION = 1;
export const DEFAULT_MAX_CHUNK_BYTES = 48 * 1024;
export const MAX_SEQ_PER_STREAM = 0xfffffffe;

/**
 * All 14 Contract 4 message types from Docs/REMOTE_CONTRACT.md.
 */
export const MESSAGE_TYPES = Object.freeze([
  "pair",
  "revoke",
  "hello",
  "heartbeat",
  "snapshot",
  "conversation_request",
  "conversation_page",
  "conversation_update",
  "operation",
  "receipt",
  "receipt_sync",
  "stream_reset",
  "error",
  "quota_update",
  "push_key_sync",
  "push_test_request",
  "push_test_result",
  "read_report",
  "commands_request",
  "commands_list",
  "detail_request",
  "detail_result",
  "merged_request",
  "merged_state",
  "route_map_request",
  "route_map_page",
  "route_map_asset_request",
  "route_map_asset_page",
]);

const MESSAGE_TYPE_SET = new Set(MESSAGE_TYPES);

// Large structural state broadcasts and conversation payloads benefit from pre-AEAD gzip compression
// on slow mobile links (~2.3-3x smaller for conversation text, ~8-10x smaller for snapshots).
const COMPRESSIBLE_TYPES = new Set([
  "snapshot",
  "stream_reset",
  "conversation_page",
  "conversation_update",
  "route_map_page",
  "detail_result",
  "merged_state",
]);
const MIN_COMPRESS_BYTES = 1024;
const MAX_DECOMPRESSED_BYTES = 16 * 1024 * 1024;

async function gzipCompress(bytes) {
  const cs = new CompressionStream("gzip");
  const writer = cs.writable.getWriter();
  const writePromise = writer.write(bytes).then(() => writer.close());
  const chunks = [];
  const reader = cs.readable.getReader();
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    chunks.push(value);
  }
  await writePromise;
  return concatBytes(...chunks);
}

async function gzipDecompress(bytes, maxBytes = MAX_DECOMPRESSED_BYTES) {
  const ds = new DecompressionStream("gzip");
  const writer = ds.writable.getWriter();
  const writePromise = writer.write(bytes).then(() => writer.close()).catch(() => {});
  const chunks = [];
  let total = 0;
  const reader = ds.readable.getReader();
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      try {
        await reader.cancel();
      } catch {
        // Ignore cancel errors on abort.
      }
      throw new TransportError("payload_too_large", "decompressed payload exceeds size limit");
    }
    chunks.push(value);
  }
  await writePromise;
  return concatBytes(...chunks);
}

// Types eligible for offline relay cache / sync reads outside the live sliding window.
const CACHEABLE_TYPES = new Set([
  "snapshot",
  "conversation_page",
  "receipt",
  "quota_update",
  "route_map_page",
  "route_map_asset_page",
]);

// Types that may ONLY originate from the PC Bridge.
const PC_ONLY_TYPES = new Set([
  "revoke",
  "snapshot",
  "conversation_page",
  "conversation_update",
  "receipt",
  "stream_reset",
  "quota_update",
  "push_test_result",
  "commands_list",
  "detail_result",
  "merged_state",
  "route_map_page",
  "route_map_asset_page",
]);

// Types that may ONLY originate from the paired Phone.
const PHONE_ONLY_TYPES = new Set([
  "conversation_request",
  "operation",
  "receipt_sync",
  "push_key_sync",
  "push_test_request",
  "read_report",
  "commands_request",
  "detail_request",
  "merged_request",
  "route_map_request",
  "route_map_asset_request",
]);

function assertSafeMeta(meta) {
  if (meta === undefined || meta === null) {
    return null;
  }
  if (typeof meta !== "object" || Array.isArray(meta)) {
    throw new TransportError("invalid_meta", "envelope meta must be a plain object");
  }
  const allowedKeys = new Set([
    "snapshot_rev",
    "conv_key",
    "page_key",
    "page_tag",
    "is_latest",
    "card_key",
    "asset_key",
    "map_rev",
    "as_of_rev",
    "request_id",
    "op_id",
    "kind",
    "priority",
    "expires_at",
    "reply_id",
    "receipt_rev",
  ]);
  const clean = {};
  for (const [k, v] of Object.entries(meta)) {
    if (!allowedKeys.has(k)) {
      throw new TransportError("invalid_meta", `disallowed meta field: ${k}`);
    }
    if (v !== undefined) {
      clean[k] = v;
    }
  }
  return Object.keys(clean).length > 0 ? clean : null;
}

async function buildSignatureInput(aadBytes, nonceBytes, ciphertextBytes) {
  const aadHash = await sha256(aadBytes);
  return concatBytes(utf8Encode("loa-env-sig-v1|"), aadHash, nonceBytes, ciphertextBytes);
}

/**
 * Stateful authenticated-transport endpoint shared by PC Bridge and Safari PWA.
 */
export class TransportPeer {
  constructor(session, {
    streamEpoch = 1,
    streamId = null,
    streamSalt = null,
    nextSeq = 1,
    maxChunkBytes = DEFAULT_MAX_CHUNK_BYTES,
    replayWindowSize = 256,
    replayState = null,
    snapshotGuardState = null,
    receiptGuardState = null,
    pageGuardState = null,
    revoked = false,
    clock = Date.now,
  } = {}) {
    if (!session || (session.role !== "pc" && session.role !== "phone")) {
      throw new TransportError("invalid_session", "session.role must be 'pc' or 'phone'");
    }
    if (session.role === "phone") {
      if (
        session.localSignPrivateKey.extractable ||
        session.encryptKey.extractable ||
        session.decryptKey.extractable ||
        session.tagKey.extractable
      ) {
        throw new TransportError("non_extractable_required", "phone keys must be non-extractable");
      }
    }
    this.session = session;
    this.role = session.role;
    this.sendDir = session.role === "pc" ? "c2p" : "p2c";
    this.recvDir = session.role === "pc" ? "p2c" : "c2p";
    this.clock = clock;
    this.maxChunkBytes = maxChunkBytes;
    this.revoked = Boolean(revoked);

    this.streamEpoch = streamEpoch;
    this.streamId = streamId || randomId(16);
    this.streamSalt = streamSalt ?? randomU32();
    this.nextSeq = nextSeq;

    this.replayWindow = replayState
      ? ReplayWindow.fromJSON(replayState)
      : new ReplayWindow({ windowSize: replayWindowSize });
    this.snapshotGuard = SnapshotGuard.fromJSON(snapshotGuardState);
    this.receiptGuard = ReceiptGuard.fromJSON(receiptGuardState);
    this.pageGuard = PageGuard.fromJSON(pageGuardState);
    this.reassembler = new ChunkReassembler({ clock });

    this.lastSentSnapshotRev = 0;
  }

  /**
   * Starts a new monotonic stream_epoch (e.g. after Bridge restart or seq rollover).
   */
  startNewStream() {
    this.streamEpoch += 1;
    this.streamId = randomId(16);
    this.streamSalt = randomU32();
    this.nextSeq = 1;
    return {
      stream_epoch: this.streamEpoch,
      stream_id: this.streamId,
    };
  }

  markRevoked() {
    this.revoked = true;
  }

  async convKey(sessionKey) {
    return computeConvKey(this.session.tagKey, sessionKey);
  }

  async pageKey(sessionKey, transcriptEpoch, beforeCursor = null) {
    return computePageKey(this.session.tagKey, sessionKey, transcriptEpoch, beforeCursor);
  }

  async pageTag(contentHash) {
    const mac = await computeConvKey(this.session.tagKey, `page_tag:${contentHash}`);
    return mac.slice(0, 16);
  }

  async cardKey(cardId, schemaVersion = 1, mapId = "") {
    const prefix =
      schemaVersion === 4
        ? "map4:"
        : schemaVersion === 3
          ? "map3:"
          : schemaVersion === 2
            ? "map2:"
            : "map:";
    const cleanMap = typeof mapId === "string" ? mapId.trim() : "";
    const keyId = cleanMap ? `${cardId}@${cleanMap}` : cardId;
    return computeConvKey(this.session.tagKey, `${prefix}${keyId}`);
  }

  async assetKey(cardId, figureId, sha256 = "", mapId = "") {
    const cleanMap = typeof mapId === "string" ? mapId.trim() : "";
    const keyId = cleanMap ? `${cardId}@${cleanMap}` : cardId;
    return computeConvKey(this.session.tagKey, `map_asset:${keyId}:${figureId}:${sha256}`);
  }

  /**
   * Builds routing metadata without exposing conversation text or session keys.
   */
  async buildMeta(type, payload, explicitMeta = null) {
    if (explicitMeta) {
      return assertSafeMeta(explicitMeta);
    }
    if (!payload || typeof payload !== "object") {
      return null;
    }
    if (type === "snapshot" && Number.isInteger(payload.rev)) {
      return { snapshot_rev: payload.rev };
    }
    if (type === "conversation_page" && payload.session_key && payload.transcript_epoch) {
      const ck = await this.convKey(payload.session_key);
      const pk = await this.pageKey(
        payload.session_key,
        payload.transcript_epoch,
        payload.page_cursor ?? null,
      );
      return {
        conv_key: ck,
        page_key: pk,
        as_of_rev: payload.as_of_rev ?? 0,
        is_latest: payload.page_cursor == null,
        request_id: payload.request_id,
      };
    }
    if (type === "conversation_request" && payload.session_key) {
      const ck = await this.convKey(payload.session_key);
      const meta = { conv_key: ck, request_id: payload.request_id };
      if (payload.transcript_epoch) {
        meta.page_key = await this.pageKey(
          payload.session_key,
          payload.transcript_epoch,
          payload.before_cursor ?? null,
        );
      }
      return meta;
    }
    if (type === "operation" && payload.action && payload.reply_id) {
      const isCancel = payload.action === "cancel_reply";
      const meta = {
        op_id: payload.reply_id,
        kind: payload.action,
        priority: isCancel ? "cancel" : "normal",
      };
      if (payload.expires_at) {
        meta.expires_at = payload.expires_at;
      }
      return meta;
    }
    if (type === "receipt" && payload.reply_id && Number.isInteger(payload.receipt_rev)) {
      return {
        reply_id: payload.reply_id,
        receipt_rev: payload.receipt_rev,
      };
    }
    if (type === "route_map_request" && payload.card_id) {
      const sv =
        payload.schema_version === 4
          ? 4
          : payload.schema_version === 3
            ? 3
            : payload.schema_version === 2
              ? 2
              : 1;
      const cardKey = await this.cardKey(payload.card_id, sv, payload.map_id || "");
      const meta = { card_key: cardKey };
      if (payload.request_id) {
        meta.request_id = payload.request_id;
      }
      return meta;
    }
    if (type === "route_map_page" && payload.card_id) {
      const sv =
        payload.schema_version === 4
          ? 4
          : payload.schema_version === 3
            ? 3
            : payload.schema_version === 2
              ? 2
              : 1;
      const cardKey = await this.cardKey(payload.card_id, sv, payload.map_id || "");
      const meta = {
        card_key: cardKey,
        map_rev: Number.isInteger(payload.revision) ? payload.revision : 0,
      };
      if (payload.request_id) {
        meta.request_id = payload.request_id;
      }
      return meta;
    }
    if (type === "route_map_asset_request" && payload.card_id && payload.figure_id) {
      const sv = payload.schema_version === 4 ? 4 : payload.schema_version === 2 ? 2 : 3;
      const cardKey = await this.cardKey(payload.card_id, sv, payload.map_id || "");
      const assetKey = await this.assetKey(payload.card_id, payload.figure_id, payload.sha256 || "", payload.map_id || "");
      const meta = { card_key: cardKey, asset_key: assetKey };
      if (payload.request_id) {
        meta.request_id = payload.request_id;
      }
      return meta;
    }
    if (type === "route_map_asset_page" && payload.card_id && payload.figure_id) {
      const sv = payload.schema_version === 4 ? 4 : payload.schema_version === 2 ? 2 : 3;
      const cardKey = await this.cardKey(payload.card_id, sv, payload.map_id || "");
      const assetKey = await this.assetKey(payload.card_id, payload.figure_id, payload.sha256 || "", payload.map_id || "");
      const meta = { card_key: cardKey, asset_key: assetKey };
      if (payload.request_id) {
        meta.request_id = payload.request_id;
      }
      return meta;
    }
    return null;
  }

  /**
   * Encrypts and signs a payload into one envelope (or multiple chunk envelopes if large).
   * Returns an array of wire envelopes (length 1 for normal messages, >1 for chunked turns).
   */
  async seal(type, payload, { meta = null, allowGzip = true } = {}) {
    if (this.revoked && type !== "revoke") {
      throw new TransportError("device_revoked", "cannot seal envelopes on a revoked session");
    }
    if (!MESSAGE_TYPE_SET.has(type)) {
      throw new TransportError("invalid_type", `unsupported message type: ${type}`);
    }
    if (this.role === "phone" && PC_ONLY_TYPES.has(type)) {
      throw new TransportError("forbidden_type", `phone cannot send ${type}`);
    }
    if (this.role === "pc" && PHONE_ONLY_TYPES.has(type)) {
      throw new TransportError("forbidden_type", `pc cannot send ${type}`);
    }

    const safeMeta = await this.buildMeta(type, payload, meta);
    const rawPlaintext = utf8Encode(JSON.stringify(payload));
    let wirePlaintext = rawPlaintext;
    let enc = null;

    if (
      allowGzip &&
      COMPRESSIBLE_TYPES.has(type) &&
      rawPlaintext.byteLength >= MIN_COMPRESS_BYTES &&
      typeof CompressionStream === "function"
    ) {
      const compressed = await gzipCompress(rawPlaintext);
      if (compressed.byteLength + 64 < rawPlaintext.byteLength) {
        wirePlaintext = compressed;
        enc = "gzip";
      }
    }

    if (type === "snapshot" && payload && Number.isInteger(payload.rev)) {
      this.lastSentSnapshotRev = Math.max(this.lastSentSnapshotRev, payload.rev);
    }

    if (wirePlaintext.byteLength <= this.maxChunkBytes) {
      return [await this._sealFrame(type, wirePlaintext, safeMeta, null, enc)];
    }

    const totalChunks = Math.ceil(wirePlaintext.byteLength / this.maxChunkBytes);
    const chunkId = randomId(12);
    const fullDigest = toBase64Url(await sha256(wirePlaintext));
    const envelopes = [];
    for (let i = 0; i < totalChunks; i++) {
      const start = i * this.maxChunkBytes;
      const end = Math.min(start + this.maxChunkBytes, wirePlaintext.byteLength);
      const slice = wirePlaintext.subarray(start, end);
      const chunkMeta = {
        id: chunkId,
        i,
        n: totalChunks,
        sha256: fullDigest,
      };
      envelopes.push(await this._sealFrame(type, slice, safeMeta, chunkMeta, enc));
    }
    return envelopes;
  }

  async _sealFrame(type, plaintextBytes, meta, chunk, enc = null) {
    if (this.nextSeq > MAX_SEQ_PER_STREAM) {
      this.startNewStream();
    }
    const seq = this.nextSeq;
    this.nextSeq += 1;

    const hdr = {
      v: TRANSPORT_VERSION,
      type,
      dir: this.sendDir,
      machine_id: this.session.machineId,
      store_id: this.session.storeId,
      device_id: this.session.deviceId,
      pairing_gen: this.session.pairingGen,
      key_id: this.session.keyId,
      stream_epoch: this.streamEpoch,
      stream_id: this.streamId,
      stream_salt: this.streamSalt,
      seq,
      sent_at: isoNow(this.clock),
    };
    if (meta) {
      hdr.meta = meta;
    }
    if (chunk) {
      hdr.chunk = chunk;
    }
    if (enc) {
      hdr.enc = enc;
    }

    const aadBytes = utf8Encode(canonicalJson(hdr));
    const nonceBytes = buildEnvelopeNonce(this.streamEpoch, this.streamSalt, seq);
    const ctBytes = await aeadEncrypt(this.session.encryptKey, nonceBytes, plaintextBytes, aadBytes);
    const sigInput = await buildSignatureInput(aadBytes, nonceBytes, ctBytes);
    const sigBytes = await signEcdsa(this.session.localSignPrivateKey, sigInput);

    return {
      hdr,
      nonce: toBase64Url(nonceBytes),
      ct: toBase64Url(ctBytes),
      sig: toBase64Url(sigBytes),
    };
  }

  /**
   * Verifies signature, replay/monotonicity guards, decrypts AEAD, and reassembles chunks.
   *
   * `source`:
   *   - "live"  (default): enforces live ReplayWindow + domain guards
   *   - "cache" / "sync": for offline cached pages / receipt_sync / reconnect snapshot catch-up;
   *                       enforces signature + AEAD + domain monotonicity guards (never allowed
   *                       for operations, revocations, heartbeats, or stream_reset).
   */
  async open(envelope, { source = "live" } = {}) {
    if (!envelope || typeof envelope !== "object" || !envelope.hdr) {
      throw new TransportError("malformed_envelope", "missing envelope header");
    }
    const { hdr, nonce, ct, sig } = envelope;

    if (hdr.v !== TRANSPORT_VERSION) {
      throw new TransportError("unsupported_version", `unsupported envelope version: ${hdr.v}`);
    }
    if (!MESSAGE_TYPE_SET.has(hdr.type)) {
      throw new TransportError("invalid_type", `unknown message type: ${hdr.type}`);
    }
    if (hdr.dir !== this.recvDir) {
      throw new TransportError("wrong_direction", `expected dir ${this.recvDir}, got ${hdr.dir}`);
    }
    if (this.recvDir === "p2c" && PC_ONLY_TYPES.has(hdr.type)) {
      throw new TransportError("forbidden_type", `phone cannot originate ${hdr.type}`);
    }
    if (this.recvDir === "c2p" && PHONE_ONLY_TYPES.has(hdr.type)) {
      throw new TransportError("forbidden_type", `pc cannot originate ${hdr.type}`);
    }
    if (this.revoked && hdr.type !== "revoke") {
      throw new TransportError("device_revoked", "session is revoked");
    }

    // Strict identity and pairing generation binding.
    if (
      hdr.machine_id !== this.session.machineId ||
      hdr.store_id !== this.session.storeId ||
      hdr.device_id !== this.session.deviceId
    ) {
      throw new TransportError("identity_mismatch", "envelope identity does not match paired peer");
    }
    if (hdr.pairing_gen !== this.session.pairingGen) {
      throw new TransportError(
        "stale_pairing_gen",
        `pairing_gen ${hdr.pairing_gen} !== active ${this.session.pairingGen}`,
      );
    }
    if (hdr.key_id !== this.session.keyId) {
      throw new TransportError("key_id_mismatch", "envelope key_id mismatch");
    }
    parseIsoMs(hdr.sent_at);

    if (source !== "live" && !CACHEABLE_TYPES.has(hdr.type)) {
      throw new TransportError(
        "cache_not_allowed",
        `message type ${hdr.type} requires live replay enforcement`,
      );
    }

    if (hdr.enc !== undefined && hdr.enc !== "gzip") {
      throw new TransportError("unsupported_encoding", `unsupported envelope encoding: ${hdr.enc}`);
    }

    // Validate nonce matches authenticated header coordinates.
    const nonceBytes = fromBase64Url(nonce);
    const expectedNonce = buildEnvelopeNonce(hdr.stream_epoch, hdr.stream_salt, hdr.seq);
    if (!constantTimeEqual(nonceBytes, expectedNonce)) {
      throw new TransportError("nonce_mismatch", "nonce does not match header sequence coordinates");
    }

    const ctBytes = fromBase64Url(ct);
    const sigBytes = fromBase64Url(sig);
    const aadBytes = utf8Encode(canonicalJson(hdr));

    // Step 1: Verify peer's ECDSA signature BEFORE touching replay state or decrypting.
    const sigInput = await buildSignatureInput(aadBytes, nonceBytes, ctBytes);
    const sigOk = await verifyEcdsa(this.session.peerSignPublicKey, sigBytes, sigInput);
    if (!sigOk) {
      throw new TransportError("invalid_signature", "envelope signature verification failed");
    }

    // Step 2: Dry-run replay window check for live frames.
    let replayMeta = { streamReset: false, reordered: false, gapDetected: false };
    if (source === "live") {
      replayMeta = this.replayWindow.check(hdr.stream_epoch, hdr.stream_id, hdr.seq);
    }

    // Step 3: Authenticated AEAD decryption with full canonical header AAD.
    let ptBytes;
    try {
      ptBytes = await aeadDecrypt(this.session.decryptKey, nonceBytes, ctBytes, aadBytes);
    } catch {
      throw new TransportError("decryption_failed", "AES-GCM authentication failed");
    }

    // Step 4: Commit replay window only after signature + AEAD succeeded.
    if (source === "live") {
      this.replayWindow.commit(hdr.stream_epoch, hdr.stream_id, hdr.seq);
    }

    // Step 5: Handle chunked messages if present.
    let assembledBytes = ptBytes;
    if (hdr.chunk) {
      const res = await this.reassembler.addChunk({
        id: hdr.chunk.id,
        index: hdr.chunk.i,
        total: hdr.chunk.n,
        sha256B64: hdr.chunk.sha256,
        type: hdr.type,
        streamEpoch: hdr.stream_epoch,
        bytes: ptBytes,
      });
      if (!res.complete) {
        return {
          complete: false,
          type: hdr.type,
          hdr,
          receivedChunks: res.received,
          totalChunks: res.total,
          replay: replayMeta,
        };
      }
      assembledBytes = res.bytes;
    }

    let decodedBytes = assembledBytes;
    if (hdr.enc === "gzip") {
      if (typeof DecompressionStream !== "function") {
        throw new TransportError("unsupported_encoding", "gzip decompression unavailable");
      }
      try {
        decodedBytes = await gzipDecompress(assembledBytes);
      } catch (err) {
        if (err instanceof TransportError) throw err;
        throw new TransportError("invalid_payload", "failed to decompress gzip payload");
      }
    }

    let payload;
    try {
      payload = JSON.parse(utf8Decode(decodedBytes));
    } catch {
      throw new TransportError("invalid_payload", "decrypted payload is not valid UTF-8 JSON");
    }

    // Step 6: Domain monotonicity and consistency checks.
    const notices = {};
    if (hdr.type === "snapshot") {
      if (
        payload.machine_id !== this.session.machineId ||
        payload.store_id !== this.session.storeId
      ) {
        throw new TransportError("identity_mismatch", "snapshot payload identity mismatch");
      }
      if (hdr.meta && hdr.meta.snapshot_rev !== undefined && hdr.meta.snapshot_rev !== payload.rev) {
        throw new TransportError("meta_mismatch", "snapshot_rev header disagrees with payload");
      }
      this.snapshotGuard.checkAndCommit({
        streamEpoch: hdr.stream_epoch,
        streamId: payload.stream_id || hdr.stream_id,
        rev: payload.rev,
        allowEqual: source !== "live",
      });
    } else if (hdr.type === "heartbeat" && this.role === "phone") {
      if (Number.isInteger(payload.latest_snapshot_rev)) {
        const hb = this.snapshotGuard.observeHeartbeat({
          streamEpoch: payload.stream_epoch ?? hdr.stream_epoch,
          latestSnapshotRev: payload.latest_snapshot_rev,
        });
        if (hb.staleSnapshotDetected) {
          notices.staleSnapshotDetected = hb;
        }
      }
    } else if (hdr.type === "receipt") {
      if (hdr.meta && hdr.meta.reply_id && hdr.meta.reply_id !== payload.reply_id) {
        throw new TransportError("meta_mismatch", "receipt reply_id header disagrees with payload");
      }
      // Allow equal receipt_rev on live receipts (e.g. immediate too_late or repeated cancel response);
      // live ReplayWindow already blocks frame replay, while < prev still throws stale_receipt.
      const rg = this.receiptGuard.checkAndCommit(payload.reply_id, payload.receipt_rev, {
        allowDuplicate: true,
      });
      if (rg.duplicate) {
        notices.duplicateReceipt = true;
      }
    } else if (hdr.type === "conversation_page") {
      const pk =
        (hdr.meta && hdr.meta.page_key) ||
        `${payload.session_key}:${payload.transcript_epoch}:${payload.older_cursor ?? "latest"}`;
      // Live ReplayWindow already blocks replayed envelopes; allowEqual lets a fresh live response
      // answering a reopen request return an unchanged page (same as_of_rev) while rejecting rollback (< prev).
      this.pageGuard.checkAndCommit(pk, payload.transcript_epoch, payload.as_of_rev ?? 0, {
        allowEqual: true,
      });
    } else if (hdr.type === "operation") {
      if (hdr.meta && hdr.meta.op_id && hdr.meta.op_id !== payload.reply_id) {
        throw new TransportError("meta_mismatch", "operation op_id header disagrees with payload");
      }
      if (hdr.meta && hdr.meta.kind && hdr.meta.kind !== payload.action) {
        throw new TransportError("meta_mismatch", "operation kind header disagrees with payload");
      }
      if (
        payload.action === "reply_to_session" ||
        payload.action === "open_session" ||
        payload.action === "message_task_round" ||
        payload.action === "adopt_map_change"
      ) {
        if (
          payload.machine_id !== this.session.machineId ||
          payload.store_id !== this.session.storeId
        ) {
          throw new TransportError("identity_mismatch", "operation target machine/store mismatch");
        }
      }
    } else if (hdr.type === "revoke") {
      this.revoked = true;
      notices.revoked = true;
    }

    return {
      complete: true,
      type: hdr.type,
      hdr,
      payload,
      replay: replayMeta,
      notices,
    };
  }

  /**
   * Builds a signed hello payload for reconnect sequence recovery.
   */
  buildHelloPayload({ lastReceiptRelaySeq = 0, encodings = null, features = null } = {}) {
    const out = {
      v: TRANSPORT_VERSION,
      role: this.role,
      machine_id: this.session.machineId,
      store_id: this.session.storeId,
      device_id: this.session.deviceId,
      pairing_gen: this.session.pairingGen,
      stream_epoch: this.streamEpoch,
      stream_id: this.streamId,
      last_sent_seq: this.nextSeq - 1,
      peer_stream_epoch: this.replayWindow.streamEpoch,
      peer_stream_id: this.replayWindow.streamId,
      peer_contiguous_seq: this.replayWindow.getHighestContiguousSeq(),
      peer_missing_seqs: this.replayWindow.getMissingSeqs(),
      last_snapshot_epoch: this.snapshotGuard.highestStreamEpoch,
      last_snapshot_rev: this.snapshotGuard.highestRev,
      last_sent_snapshot_rev: this.lastSentSnapshotRev,
      last_receipt_relay_seq: lastReceiptRelaySeq,
      at: isoNow(this.clock),
    };
    if (Array.isArray(encodings)) {
      out.encodings = encodings.filter((e) => typeof e === "string" && e.length > 0);
    }
    if (Array.isArray(features)) {
      out.features = features.filter((f) => typeof f === "string" && f.length > 0);
    }
    return out;
  }

  /**
   * Computes concrete recovery actions from a peer's authenticated hello payload.
   */
  evaluatePeerHello(peerHello) {
    const actions = [];
    if (peerHello.stream_epoch > this.replayWindow.streamEpoch && this.replayWindow.streamEpoch > 0) {
      actions.push("stream_reset");
    }
    if (
      peerHello.stream_epoch === this.replayWindow.streamEpoch &&
      peerHello.last_sent_seq > this.replayWindow.getHighestContiguousSeq()
    ) {
      actions.push("sequence_gap");
    }
    if (this.role === "phone") {
      if (
        peerHello.stream_epoch > this.snapshotGuard.highestStreamEpoch ||
        (peerHello.stream_epoch === this.snapshotGuard.highestStreamEpoch &&
          (peerHello.last_sent_snapshot_rev ?? 0) > this.snapshotGuard.highestRev)
      ) {
        actions.push("need_snapshot");
      }
      actions.push("need_receipt_sync");
    }
    if (this.role === "pc") {
      if (
        peerHello.peer_stream_epoch < this.streamEpoch ||
        peerHello.peer_contiguous_seq < this.nextSeq - 1 ||
        (peerHello.last_snapshot_rev ?? 0) < this.lastSentSnapshotRev
      ) {
        actions.push("send_snapshot");
      }
    }
    return {
      actions,
      peerStreamEpoch: peerHello.stream_epoch,
      peerLastSentSeq: peerHello.last_sent_seq,
      localContiguousSeq: this.replayWindow.getHighestContiguousSeq(),
    };
  }

  /**
   * Builds a signed PC heartbeat payload carrying snapshot freshness for anti-withholding checks.
   */
  buildHeartbeatPayload({ latestSnapshotRev = this.lastSentSnapshotRev } = {}) {
    return {
      v: TRANSPORT_VERSION,
      stream_epoch: this.streamEpoch,
      stream_id: this.streamId,
      latest_snapshot_rev: latestSnapshotRev,
      at: isoNow(this.clock),
    };
  }

  exportState() {
    return {
      streamEpoch: this.streamEpoch,
      streamId: this.streamId,
      streamSalt: this.streamSalt,
      nextSeq: this.nextSeq,
      revoked: this.revoked,
      lastSentSnapshotRev: this.lastSentSnapshotRev,
      replayState: this.replayWindow.toJSON(),
      snapshotGuardState: this.snapshotGuard.toJSON(),
      receiptGuardState: this.receiptGuard.toJSON(),
      pageGuardState: this.pageGuard.toJSON(),
    };
  }
}
