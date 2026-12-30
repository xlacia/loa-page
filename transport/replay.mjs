/**
 * Replay protection, sequence recovery tracking, domain monotonicity guards,
 * and authenticated chunk reassembly.
 */

import { sha256 } from "./crypto.mjs";
import { concatBytes, constantTimeEqual, fromBase64Url } from "./encoding.mjs";

export class TransportError extends Error {
  constructor(code, message, details = null) {
    super(message);
    this.name = "TransportError";
    this.code = code;
    this.details = details;
  }
}

/**
 * Two-phase sliding-window anti-replay filter (RFC 6479 style).
 * Call check() before decrypting and commit() only after signature + AEAD verify.
 */
export class ReplayWindow {
  constructor({
    windowSize = 256,
    streamEpoch = 0,
    streamId = null,
    maxSeq = 0,
    bitmap = 0n,
  } = {}) {
    if (!Number.isInteger(windowSize) || windowSize < 16 || windowSize > 2048) {
      throw new RangeError("windowSize must be between 16 and 2048");
    }
    this.windowSize = windowSize;
    this.windowMask = (1n << BigInt(windowSize)) - 1n;
    this.streamEpoch = streamEpoch;
    this.streamId = streamId;
    this.maxSeq = maxSeq;
    this.bitmap = typeof bitmap === "bigint" ? bitmap & this.windowMask : BigInt(bitmap) & this.windowMask;
  }

  check(streamEpoch, streamId, seq) {
    if (!Number.isInteger(streamEpoch) || streamEpoch < 1) {
      throw new TransportError("invalid_stream_epoch", "stream_epoch must be a positive integer");
    }
    if (typeof streamId !== "string" || streamId.length === 0) {
      throw new TransportError("invalid_stream_id", "stream_id is required");
    }
    if (!Number.isInteger(seq) || seq < 1 || seq > 0xffffffff) {
      throw new TransportError("invalid_seq", "seq must be a uint32 >= 1");
    }

    if (this.streamEpoch === 0) {
      return { streamReset: false, reordered: false, gapDetected: seq > 1 };
    }
    if (streamEpoch < this.streamEpoch) {
      throw new TransportError(
        "stale_stream_epoch",
        `stale stream_epoch ${streamEpoch} < ${this.streamEpoch}`,
      );
    }
    if (streamEpoch > this.streamEpoch) {
      return { streamReset: true, reordered: false, gapDetected: seq > 1 };
    }
    if (streamId !== this.streamId) {
      throw new TransportError(
        "stream_id_mismatch",
        `stream_id mismatch within stream_epoch ${streamEpoch}`,
      );
    }
    if (seq > this.maxSeq) {
      return {
        streamReset: false,
        reordered: false,
        gapDetected: seq > this.maxSeq + 1,
      };
    }
    const diff = this.maxSeq - seq;
    if (diff >= this.windowSize) {
      throw new TransportError(
        "replay_window_exceeded",
        `seq ${seq} falls outside replay window ending at ${this.maxSeq}`,
      );
    }
    if (((this.bitmap >> BigInt(diff)) & 1n) === 1n) {
      throw new TransportError("replay_detected", `replayed seq ${seq} in stream ${streamId}`);
    }
    return { streamReset: false, reordered: true, gapDetected: false };
  }

  commit(streamEpoch, streamId, seq) {
    if (this.streamEpoch === 0 || streamEpoch > this.streamEpoch) {
      this.streamEpoch = streamEpoch;
      this.streamId = streamId;
      this.maxSeq = seq;
      this.bitmap = 1n;
      return;
    }
    if (seq > this.maxSeq) {
      const shift = seq - this.maxSeq;
      if (shift >= this.windowSize) {
        this.bitmap = 1n;
      } else {
        this.bitmap = ((this.bitmap << BigInt(shift)) | 1n) & this.windowMask;
      }
      this.maxSeq = seq;
    } else {
      const diff = this.maxSeq - seq;
      this.bitmap |= 1n << BigInt(diff);
    }
  }

  /**
   * Returns missing sequence numbers inside the active replay window (ascending).
   */
  getMissingSeqs() {
    if (this.maxSeq <= 1) {
      return [];
    }
    const missing = [];
    const floor = Math.max(1, this.maxSeq - this.windowSize + 1);
    for (let s = floor; s < this.maxSeq; s++) {
      const diff = this.maxSeq - s;
      if (((this.bitmap >> BigInt(diff)) & 1n) === 0n) {
        missing.push(s);
      }
    }
    return missing;
  }

  getHighestContiguousSeq() {
    if (this.maxSeq === 0) {
      return 0;
    }
    const missing = this.getMissingSeqs();
    return missing.length === 0 ? this.maxSeq : missing[0] - 1;
  }

  toJSON() {
    return {
      windowSize: this.windowSize,
      streamEpoch: this.streamEpoch,
      streamId: this.streamId,
      maxSeq: this.maxSeq,
      bitmap: this.bitmap.toString(16),
    };
  }

  static fromJSON(data) {
    if (!data) {
      return new ReplayWindow();
    }
    return new ReplayWindow({
      windowSize: data.windowSize ?? 256,
      streamEpoch: data.streamEpoch ?? 0,
      streamId: data.streamId ?? null,
      maxSeq: data.maxSeq ?? 0,
      bitmap: data.bitmap ? BigInt("0x" + data.bitmap) : 0n,
    });
  }
}

/**
 * Guards against the relay serving stale or rolled-back PC snapshots.
 */
export class SnapshotGuard {
  constructor(state = {}) {
    this.highestStreamEpoch = state.highestStreamEpoch ?? 0;
    this.highestStreamId = state.highestStreamId ?? null;
    this.highestRev = state.highestRev ?? 0;
    this.heartbeatEpoch = state.heartbeatEpoch ?? 0;
    this.heartbeatSnapshotRev = state.heartbeatSnapshotRev ?? 0;
  }

  checkAndCommit({ streamEpoch, streamId, rev, allowEqual = false }) {
    if (!Number.isInteger(streamEpoch) || streamEpoch < 1) {
      throw new TransportError("invalid_snapshot", "snapshot stream_epoch must be >= 1");
    }
    if (!Number.isInteger(rev) || rev < 0) {
      throw new TransportError("invalid_snapshot", "snapshot rev must be >= 0");
    }

    // Reject if older than an authenticated heartbeat we already observed.
    if (
      streamEpoch < this.heartbeatEpoch ||
      (streamEpoch === this.heartbeatEpoch && rev < this.heartbeatSnapshotRev)
    ) {
      throw new TransportError(
        "stale_snapshot",
        `snapshot (epoch=${streamEpoch}, rev=${rev}) is older than authenticated heartbeat (epoch=${this.heartbeatEpoch}, rev=${this.heartbeatSnapshotRev})`,
      );
    }

    if (streamEpoch < this.highestStreamEpoch) {
      throw new TransportError(
        "stale_snapshot",
        `snapshot stream_epoch ${streamEpoch} < ${this.highestStreamEpoch}`,
      );
    }
    if (streamEpoch === this.highestStreamEpoch) {
      if (this.highestStreamId && streamId !== this.highestStreamId) {
        throw new TransportError("stream_id_mismatch", "snapshot stream_id mismatch in same epoch");
      }
      if (rev < this.highestRev) {
        throw new TransportError(
          "stale_snapshot",
          `snapshot rev ${rev} < ${this.highestRev}`,
        );
      }
      if (rev === this.highestRev && !allowEqual) {
        throw new TransportError("duplicate_snapshot", `duplicate snapshot rev ${rev}`);
      }
    }

    this.highestStreamEpoch = streamEpoch;
    this.highestStreamId = streamId;
    this.highestRev = rev;
  }

  observeHeartbeat({ streamEpoch, latestSnapshotRev }) {
    if (!Number.isInteger(streamEpoch) || streamEpoch < 1) {
      return { staleSnapshotDetected: false };
    }
    if (
      streamEpoch > this.heartbeatEpoch ||
      (streamEpoch === this.heartbeatEpoch && latestSnapshotRev > this.heartbeatSnapshotRev)
    ) {
      this.heartbeatEpoch = streamEpoch;
      this.heartbeatSnapshotRev = latestSnapshotRev;
    }
    const staleSnapshotDetected =
      this.highestStreamEpoch < this.heartbeatEpoch ||
      (this.highestStreamEpoch === this.heartbeatEpoch &&
        this.highestRev < this.heartbeatSnapshotRev);
    return {
      staleSnapshotDetected,
      expectedEpoch: this.heartbeatEpoch,
      expectedRev: this.heartbeatSnapshotRev,
      observedEpoch: this.highestStreamEpoch,
      observedRev: this.highestRev,
    };
  }

  toJSON() {
    return {
      highestStreamEpoch: this.highestStreamEpoch,
      highestStreamId: this.highestStreamId,
      highestRev: this.highestRev,
      heartbeatEpoch: this.heartbeatEpoch,
      heartbeatSnapshotRev: this.heartbeatSnapshotRev,
    };
  }

  static fromJSON(data) {
    return new SnapshotGuard(data || {});
  }
}

/**
 * Bounded monotonic receipt_rev guard per reply_id.
 */
export class ReceiptGuard {
  constructor({ maxEntries = 2000, entries = [] } = {}) {
    this.maxEntries = maxEntries;
    this.seen = new Map(entries);
  }

  checkAndCommit(replyId, receiptRev, { allowDuplicate = false } = {}) {
    if (typeof replyId !== "string" || !replyId) {
      throw new TransportError("invalid_receipt", "receipt missing reply_id");
    }
    if (!Number.isInteger(receiptRev) || receiptRev < 0) {
      throw new TransportError("invalid_receipt", "receipt missing valid receipt_rev");
    }
    const prev = this.seen.get(replyId);
    if (prev !== undefined) {
      if (receiptRev < prev) {
        throw new TransportError(
          "stale_receipt",
          `stale receipt_rev ${receiptRev} < ${prev} for ${replyId}`,
        );
      }
      if (receiptRev === prev) {
        if (allowDuplicate) {
          return { duplicate: true };
        }
        throw new TransportError("duplicate_receipt", `duplicate receipt_rev ${receiptRev}`);
      }
    }
    // Refresh LRU order.
    this.seen.delete(replyId);
    this.seen.set(replyId, receiptRev);
    while (this.seen.size > this.maxEntries) {
      const oldestKey = this.seen.keys().next().value;
      this.seen.delete(oldestKey);
    }
    return { duplicate: false };
  }

  toJSON() {
    return {
      maxEntries: this.maxEntries,
      entries: Array.from(this.seen.entries()),
    };
  }

  static fromJSON(data) {
    return new ReceiptGuard(data || {});
  }
}

/**
 * Bounded monotonic guard for cached conversation pages.
 */
export class PageGuard {
  constructor({ maxEntries = 2000, entries = [] } = {}) {
    this.maxEntries = maxEntries;
    this.pages = new Map(entries);
  }

  checkAndCommit(pageKey, transcriptEpoch, asOfRev, { allowEqual = true } = {}) {
    const prev = this.pages.get(pageKey);
    if (prev && prev.transcriptEpoch === transcriptEpoch) {
      if (asOfRev < prev.asOfRev) {
        throw new TransportError(
          "stale_page",
          `stale conversation page as_of_rev ${asOfRev} < ${prev.asOfRev}`,
        );
      }
      if (asOfRev === prev.asOfRev && !allowEqual) {
        throw new TransportError("duplicate_page", "duplicate conversation page");
      }
    }
    this.pages.delete(pageKey);
    this.pages.set(pageKey, { transcriptEpoch, asOfRev });
    while (this.pages.size > this.maxEntries) {
      const oldestKey = this.pages.keys().next().value;
      this.pages.delete(oldestKey);
    }
  }

  toJSON() {
    return {
      maxEntries: this.maxEntries,
      entries: Array.from(this.pages.entries()),
    };
  }

  static fromJSON(data) {
    return new PageGuard(data || {});
  }
}

/**
 * Reassembles authenticated chunks (possibly out of order) with strict resource bounds
 * and whole-message SHA-256 verification.
 */
export class ChunkReassembler {
  constructor({
    maxChunksPerMessage = 128,
    maxAssembledBytes = 4 * 1024 * 1024,
    maxPendingGroups = 32,
    groupTtlMs = 60_000,
    clock = Date.now,
  } = {}) {
    this.maxChunksPerMessage = maxChunksPerMessage;
    this.maxAssembledBytes = maxAssembledBytes;
    this.maxPendingGroups = maxPendingGroups;
    this.groupTtlMs = groupTtlMs;
    this.clock = clock;
    this.groups = new Map();
  }

  prune(nowMs = this.clock()) {
    for (const [id, group] of this.groups) {
      if (nowMs - group.createdAtMs > this.groupTtlMs) {
        this.groups.delete(id);
      }
    }
  }

  async addChunk({ id, index, total, sha256B64, type, streamEpoch, bytes }) {
    const nowMs = this.clock();
    this.prune(nowMs);

    if (typeof id !== "string" || id.length < 8) {
      throw new TransportError("invalid_chunk", "missing chunk id");
    }
    if (!Number.isInteger(total) || total < 2 || total > this.maxChunksPerMessage) {
      throw new TransportError("invalid_chunk", `invalid chunk total: ${total}`);
    }
    if (!Number.isInteger(index) || index < 0 || index >= total) {
      throw new TransportError("invalid_chunk", `invalid chunk index: ${index}/${total}`);
    }
    if (typeof sha256B64 !== "string" || sha256B64.length === 0) {
      throw new TransportError("invalid_chunk", "missing whole-message digest in chunk header");
    }

    let group = this.groups.get(id);
    if (!group) {
      if (this.groups.size >= this.maxPendingGroups) {
        const oldest = this.groups.keys().next().value;
        this.groups.delete(oldest);
      }
      group = {
        id,
        type,
        streamEpoch,
        total,
        sha256B64,
        chunks: new Map(),
        receivedBytes: 0,
        createdAtMs: nowMs,
      };
      this.groups.set(id, group);
    } else {
      if (
        group.type !== type ||
        group.total !== total ||
        group.sha256B64 !== sha256B64 ||
        group.streamEpoch !== streamEpoch
      ) {
        this.groups.delete(id);
        throw new TransportError("chunk_mismatch", "chunk metadata mismatch within group");
      }
      if (group.chunks.has(index)) {
        throw new TransportError("duplicate_chunk", `duplicate chunk index ${index} for ${id}`);
      }
    }

    if (group.receivedBytes + bytes.byteLength > this.maxAssembledBytes) {
      this.groups.delete(id);
      throw new TransportError("message_too_large", "chunked message exceeds maxAssembledBytes");
    }

    group.chunks.set(index, bytes);
    group.receivedBytes += bytes.byteLength;

    if (group.chunks.size < group.total) {
      return { complete: false, received: group.chunks.size, total: group.total };
    }

    this.groups.delete(id);
    const ordered = [];
    for (let i = 0; i < group.total; i++) {
      const part = group.chunks.get(i);
      if (!part) {
        throw new TransportError("chunk_missing", `missing chunk ${i} during assembly`);
      }
      ordered.push(part);
    }
    const fullBytes = concatBytes(...ordered);
    const expected = fromBase64Url(group.sha256B64);
    const actual = await sha256(fullBytes);
    if (!constantTimeEqual(actual, expected)) {
      throw new TransportError("chunk_digest_mismatch", "assembled message digest mismatch");
    }
    return { complete: true, bytes: fullBytes };
  }

  get pendingCount() {
    return this.groups.size;
  }
}
