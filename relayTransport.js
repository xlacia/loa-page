/* LordOfAgent Remote — Production Real Transport (plugs into window.LoaRemoteTransport).
 *
 * Uses `/transport/index.mjs` (Web Crypto E2E encryption, non-extractable keys in IndexedDB),
 * WebAuthn Passkeys (Face ID / UV required), 5-minute away/idle lock, camera/paste pairing,
 * offline reading of synchronized conversations, Web Push (opt-in on tap, opaque conv_key deep link),
 * and build-id self-update.
 */
(function (root) {
  "use strict";

  var DB_NAME = "loa_remote_phone_v1";
  var DB_VERSION = 4;
  var DEFAULT_IDLE_LOCK_MS = 5 * 60 * 1000;
  var MAX_RECONNECT_MS = 30 * 1000;
  var AUTO_FACEID_FOCUS_FALLBACK_MS = 1000;
  var PUSH_PROMPT_DISMISSED_KEY = "loa_push_prompt_dismissed_v1";
  var PUSH_SHOW_REPLY_CONTENT_KEY = "loa_push_show_reply_content_v1";
  var RELAY_GATE_STORAGE_KEY = "loa_relay_gate_v1";

  function resolveSiteConfig() {
    var raw = root.__LOA_SITE_CONFIG__ && typeof root.__LOA_SITE_CONFIG__ === "object" ? root.__LOA_SITE_CONFIG__ : {};
    var pageOrigin = "";
    try {
      pageOrigin = root.location && root.location.origin ? String(root.location.origin) : "";
    } catch (_e) {}
    var apiOrigin = "";
    if (typeof raw.apiOrigin === "string" && raw.apiOrigin.trim()) {
      try {
        apiOrigin = new URL(raw.apiOrigin.trim()).origin;
      } catch (_e) {
        apiOrigin = "";
      }
    }
    var split = Boolean(apiOrigin && pageOrigin && apiOrigin !== pageOrigin);
    var wsOrigin = "";
    if (split) {
      try {
        var uApi = new URL(apiOrigin);
        wsOrigin = (uApi.protocol === "https:" ? "wss:" : "ws:") + "//" + uApi.host;
      } catch (_e) {}
    } else if (root.location && root.location.host) {
      wsOrigin = (root.location.protocol === "https:" ? "wss:" : "ws:") + "//" + root.location.host;
    }
    return {
      isSplitMode: split,
      pageOrigin: pageOrigin,
      apiOrigin: split ? apiOrigin : pageOrigin,
      apiBase: split ? apiOrigin : "",
      wsOrigin: wsOrigin,
    };
  }

  var SITE_CFG = resolveSiteConfig();

  function readCachedRelayGate() {
    try {
      var v = root.localStorage ? root.localStorage.getItem(RELAY_GATE_STORAGE_KEY) : null;
      return typeof v === "string" && v.length > 0 ? v : null;
    } catch (_e) {
      return null;
    }
  }

  function writeCachedRelayGate(gate) {
    try {
      if (!root.localStorage) return;
      if (typeof gate === "string" && gate.length > 0) {
        root.localStorage.setItem(RELAY_GATE_STORAGE_KEY, gate);
      } else {
        root.localStorage.removeItem(RELAY_GATE_STORAGE_KEY);
      }
    } catch (_e) {}
  }

  var activeRelayGate = SITE_CFG.isSplitMode ? readCachedRelayGate() : null;

  var transportModPromise = null;
  var transportMod = null;

  function loadTransportModule() {
    if (!transportModPromise) {
      transportModPromise = import("./transport/index.mjs").then(function (m) {
        transportMod = m;
        return m;
      });
    }
    return transportModPromise;
  }

  function esc(v) {
    return String(v == null ? "" : v)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function bytesToB64Url(buf) {
    var bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
    var bin = "";
    for (var i = 0; i < bytes.length; i++) {
      bin += String.fromCharCode(bytes[i]);
    }
    return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
  }

  function b64UrlToBytes(str) {
    var s = String(str || "").replace(/-/g, "+").replace(/_/g, "/");
    while (s.length % 4 !== 0) s += "=";
    var bin = atob(s);
    var out = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) {
      out[i] = bin.charCodeAt(i);
    }
    return out;
  }

  function normalizeB64Url(str) {
    return String(str || "")
      .trim()
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/g, "");
  }

  function extractSubApplicationServerKeyB64(sub) {
    var raw = sub && sub.options ? sub.options.applicationServerKey : null;
    if (!raw) return null;
    if (typeof raw === "string") return normalizeB64Url(raw);
    if (raw instanceof ArrayBuffer) return bytesToB64Url(new Uint8Array(raw));
    if (ArrayBuffer.isView(raw)) {
      return bytesToB64Url(new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength));
    }
    return null;
  }

  function isIosBrowserTab() {
    var ua = String(navigator.userAgent || "");
    var isIos =
      /(iPhone|iPad|iPod)/i.test(ua) ||
      (navigator.platform === "MacIntel" && Number(navigator.maxTouchPoints || 0) > 1);
    var isStandalone =
      navigator.standalone === true ||
      Boolean(root.matchMedia && root.matchMedia("(display-mode: standalone)").matches);
    return isIos && !isStandalone;
  }

  function friendlyErrorMessage(code, fallbackMsg) {
    switch (String(code || "")) {
      case "pair_expired":
      case "invalid_pair_offer":
        return "配对码已过期或已被使用。请回到电脑「设置 → 远程访问」重新生成配对码，再试一次。";
      case "invalid_qr":
      case "invalid_pair_ticket":
      case "invalid_pair_init":
        return "配对码格式不正确或已失效。请重新从电脑完整复制配对码后粘贴重试。";
      case "device_already_paired":
        return "电脑已绑定另一台手机。请先在电脑「设置 → 远程访问」点「撤销」，再重新配对。";
      case "pc_offline":
        return "电脑当前不在线。请确认电脑已打开 VS Code 且开启远程访问，然后重试。";
      case "pair_timeout":
        return "等待电脑确认超时。请检查电脑网络和本地代理连接后，重新生成配对码再试。";
      case "uv_required":
      case "up_required":
        return "未通过面容 ID / 设备解锁验证。请确认系统已开启面容 ID 后重新点击验证。";
      case "registration_closed":
        return "当前中继已注册通行密钥，或配对票据无效。请使用已注册的面容 ID 解锁，或先在电脑生成新的配对码。";
      case "session_locked":
      case "unauthorized":
        return "会话已锁定。请点击「使用面容 ID 解锁」重新验证身份。";
      case "device_revoked":
        return "此设备已被电脑撤销。请在电脑「设置 → 远程访问」生成新的配对码重新配对。";
      case "store_full":
        return "中继暂存空间已满。请等待电脑上线消化队列后再发送。";
      case "NotAllowedError":
        return "你取消了面容 ID 验证或操作超时。请再次点击按钮完成验证。";
      case "InvalidStateError":
        return "当前设备已注册过该通行密钥。请直接点击「使用面容 ID 解锁」。";
      case "api_origin_mismatch":
        return fallbackMsg
          ? String(fallbackMsg)
          : "配对码中的中继地址与当前页面配置不一致。请检查电脑端服务器地址后重新生成配对码。";
      case "gate_rejected":
        return fallbackMsg
          ? String(fallbackMsg)
          : "连接或配对未被中继接受。请重试，或在电脑端重新生成配对码。";
      default:
        if (SITE_CFG.isSplitMode) {
          return fallbackMsg
            ? String(fallbackMsg) + "。请检查网络连接后重试。"
            : "操作未能完成。请检查网络连接后重试。";
        }
        return fallbackMsg
          ? String(fallbackMsg) + "。请检查网络和代理后重试。"
          : "操作未能完成。请确认手机代理（如 Shadowrocket）已开启后重试。";
    }
  }

  // ---- IndexedDB persistence (supports structured-cloned non-extractable CryptoKey handles) ----

  function openDb() {
    return new Promise(function (resolve, reject) {
      if (!root.indexedDB) {
        reject(new Error("IndexedDB unavailable"));
        return;
      }
      var req = root.indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = function (ev) {
        var db = req.result;
        if (!db.objectStoreNames.contains("kv")) db.createObjectStore("kv");
        if (!db.objectStoreNames.contains("snapshots")) db.createObjectStore("snapshots");
        if (!db.objectStoreNames.contains("conversations")) {
          db.createObjectStore("conversations");
        } else if (ev && ev.oldVersion > 0 && ev.oldVersion < 2) {
          // Bump conversation page cache on schema v2 so pages refresh with local command entries.
          try {
            req.transaction.objectStore("conversations").clear();
          } catch (_e) {}
        }
        if (!db.objectStoreNames.contains("receipts")) db.createObjectStore("receipts");
        if (!db.objectStoreNames.contains("outbox")) db.createObjectStore("outbox");
        if (!db.objectStoreNames.contains("route_maps")) {
          db.createObjectStore("route_maps");
        } else if (ev && ev.oldVersion > 0 && ev.oldVersion < 4) {
          try {
            req.transaction.objectStore("route_maps").clear();
          } catch (_e) {}
        }
        if (!db.objectStoreNames.contains("route_map_assets")) {
          db.createObjectStore("route_map_assets");
        }
      };
      req.onsuccess = function () {
        resolve(req.result);
      };
      req.onerror = function () {
        reject(req.error || new Error("IndexedDB open failed"));
      };
    });
  }

  function idbGet(db, storeName, key) {
    return new Promise(function (resolve, reject) {
      var tx = db.transaction(storeName, "readonly");
      var req = tx.objectStore(storeName).get(key);
      req.onsuccess = function () {
        resolve(req.result === undefined ? null : req.result);
      };
      req.onerror = function () {
        reject(req.error);
      };
    });
  }

  function idbPut(db, storeName, key, val) {
    return new Promise(function (resolve, reject) {
      var tx = db.transaction(storeName, "readwrite");
      tx.objectStore(storeName).put(val, key);
      tx.oncomplete = function () {
        resolve();
      };
      tx.onerror = function () {
        reject(tx.error);
      };
    });
  }

  function idbDelete(db, storeName, key) {
    return new Promise(function (resolve, reject) {
      var tx = db.transaction(storeName, "readwrite");
      tx.objectStore(storeName).delete(key);
      tx.oncomplete = function () {
        resolve();
      };
      tx.onerror = function () {
        reject(tx.error);
      };
    });
  }

  function idbGetAll(db, storeName) {
    return new Promise(function (resolve, reject) {
      var tx = db.transaction(storeName, "readonly");
      var req = tx.objectStore(storeName).getAll();
      req.onsuccess = function () {
        resolve(Array.isArray(req.result) ? req.result : []);
      };
      req.onerror = function () {
        reject(req.error);
      };
    });
  }

  function idbClearAll(db) {
    var stores = ["kv", "snapshots", "conversations", "receipts", "outbox", "route_maps", "route_map_assets"].filter(
      function (name) {
        return db.objectStoreNames.contains(name);
      }
    );
    return new Promise(function (resolve, reject) {
      var tx = db.transaction(stores, "readwrite");
      for (var i = 0; i < stores.length; i++) {
        tx.objectStore(stores[i]).clear();
      }
      tx.oncomplete = function () {
        resolve();
      };
      tx.onerror = function () {
        reject(tx.error);
      };
    });
  }

  async function probeCryptoKeyIdbSupport(db) {
    if (!root.crypto || !root.crypto.subtle) {
      return { ok: false, reason: "crypto_unavailable" };
    }
    try {
      var probeKey = await root.crypto.subtle.generateKey(
        { name: "HMAC", hash: "SHA-256", length: 256 },
        false,
        ["sign"]
      );
      await idbPut(db, "kv", "__loa_key_probe__", probeKey);
      var back = await idbGet(db, "kv", "__loa_key_probe__");
      await idbDelete(db, "kv", "__loa_key_probe__");
      return { ok: Boolean(back && back.extractable === false), reason: null };
    } catch (err) {
      return { ok: false, reason: err && err.name ? err.name : "idb_key_clone_failed" };
    }
  }

  // ---- HTTP API helper ----
  // In split mode, every /api/* call is a CORS-safelisted simple request:
  // POST with Content-Type: text/plain;charset=UTF-8 carrying a JSON body containing { gate, ... },
  // credentials: "include", and ZERO custom headers -> zero OPTIONS preflight requests!

  async function apiJson(method, path, body, extraOpts) {
    var reqPath = String(path || "");
    if (SITE_CFG.isSplitMode) {
      var payload = body && typeof body === "object" ? Object.assign({}, body) : {};
      var qIdx = reqPath.indexOf("?");
      if (qIdx >= 0) {
        var qs = reqPath.slice(qIdx + 1);
        reqPath = reqPath.slice(0, qIdx);
        try {
          var sp = new URLSearchParams(qs);
          if (sp.get("login_options") === "1") {
            payload.login_options = true;
          }
        } catch (_e) {}
      }
      var gateVal =
        extraOpts && Object.prototype.hasOwnProperty.call(extraOpts, "gate")
          ? extraOpts.gate
          : activeRelayGate;
      if (typeof gateVal === "string" && gateVal.length > 0) {
        payload.gate = gateVal;
      }
      var splitOpts = {
        method: "POST",
        credentials: "include",
        cache: "no-store",
        headers: { "Content-Type": "text/plain;charset=UTF-8" },
        body: JSON.stringify(payload),
      };
      if (extraOpts && extraOpts.signal) {
        splitOpts.signal = extraOpts.signal;
      }
      var splitResp = await fetch(SITE_CFG.apiBase + reqPath, splitOpts);
      var splitText = await splitResp.text();
      var splitJson = {};
      try {
        splitJson = splitText ? JSON.parse(splitText) : {};
      } catch (_e) {}
      return {
        ok: splitResp.ok,
        status: splitResp.status,
        empty: splitText.length === 0,
        json: splitJson,
        buildId: splitResp.headers.get("X-LoA-Build-Id") || splitJson.build_id || null,
      };
    }

    var opts = {
      method: method,
      credentials: "same-origin",
      cache: "no-store",
      headers: { Accept: "application/json" },
    };
    if (extraOpts && extraOpts.signal) {
      opts.signal = extraOpts.signal;
    }
    if (body !== undefined) {
      opts.headers["Content-Type"] = "application/json";
      opts.body = JSON.stringify(body);
    }
    var resp = await fetch(reqPath, opts);
    var text = await resp.text();
    var json = {};
    try {
      json = text ? JSON.parse(text) : {};
    } catch (_e) {}
    return {
      ok: resp.ok,
      status: resp.status,
      empty: text.length === 0,
      json: json,
      buildId: resp.headers.get("X-LoA-Build-Id") || json.build_id || null,
    };
  }

  function fireSimplePost(path, opts) {
    if (SITE_CFG.isSplitMode) {
      if (!activeRelayGate) return;
      var fetchOpts = {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "text/plain;charset=UTF-8" },
        body: JSON.stringify({ gate: activeRelayGate }),
      };
      if (opts && opts.keepalive) fetchOpts.keepalive = true;
      fetch(SITE_CFG.apiBase + path, fetchOpts).catch(function () {});
      return;
    }
    var sameOpts = { method: "POST", credentials: "same-origin" };
    if (opts && opts.keepalive) sameOpts.keepalive = true;
    fetch(path, sameOpts).catch(function () {});
  }

  // ---- Main Real Transport Controller ----

  function createRelayTransport() {
    var ctx = null;
    var db = null;
    var peer = null;
    var deviceRecord = null;
    var ws = null;
    var wsOpen = false;
    var pcOnline = false;
    var locked = false;
    var revoked = false;
    var idleLockMs = DEFAULT_IDLE_LOCK_MS;
    var awaySinceMs = null;
    var lastReceiptRelaySeq = 0;
    var persistedReceiptRelaySeq = 0;
    var receiptTxChain = Promise.resolve();
    var liveStateConfirmedForConn = false;
    var lastCommittedSnap = null; // { pairingGen, streamEpoch, streamId, rev, snapshot }
    var recoveryProbeTimer = null;
    var recoveryInFlight = false;
    var reconnectTimer = null;
    var reconnectAttempts = 0;
    var cameraStream = null;
    var cameraScanTimer = null;
    var latestSnapshot = null;
    var latestQuota = null;
    var latestManifest = null;
    var convKeyToSessionKey = {};
    var sessionKeyToConvKey = {};
    var convKeyIndex = {}; // persisted in IDB kv: { [conv_key]: { session_key, page_key, as_of_rev, page_tag } }
    var convKeyIndexPersistTimer = null;
    var pendingPageRequests = {};
    var pendingRouteMapRequests = {};
    var pendingRouteMapAssetRequests = {};
    var activeRouteMapCardId = null;
    var activeRouteMapId = "";
    var activeRouteMapReqSeq = 0;
    var lastRouteMapIdByCard = {};
    var activeRouteMapCtrl = null;
    var routeMapAssetsPromise = null;
    var relaySupportsRouteMap = false;
    var relaySupportsRouteMapAssets = false;
    var relaySupportsRelayFirst = false;
    var pcSupportsRouteMap = null; // null = unknown (pre-hello), true/false after PC hello
    var pcSupportsRouteMapV2 = null;
    var pcSupportsRouteMapV3 = null;
    var pcSupportsRouteMapMulti = null;
    var ROUTE_MAP_FEATURES = ["route_map", "route_map_v2", "route_map_v3", "route_map_multi"];
    var routeMapHistDepth = 0; // 0 = closed, 1 = map open, 2 = map + pane open
    var ignoringNextPop = false;
    var openOpSeq = 0;
    var pendingOpenIntent = null; // { seq, convKey, trigger, startedAtMs, tapId, awaitingServerPush, fromColdBoot }
    var wsSentOpenConvSeq = 0;
    var handledTapIds = {};
    var handledTapIdOrder = [];
    var preloadedLoginOptions = null;
    var fastBootActive = false;
    var fastBootSettled = false;
    var bootStartedAtMs =
      typeof performance !== "undefined" && typeof performance.now === "function"
        ? performance.now()
        : Date.now();
    var wsConnectedAtMs = null;
    var pendingOpenTimings = [];
    var lastOpenTiming = null;
    var activeWatchedSessionKey = null;
    var incomingQueue = [];
    var incomingDraining = false;
    var peerPersistScheduled = false;
    var snapshotPersistSeq = 0;
    var showReplyContent = readShowReplyContentPref();
    var lastPushSubKeys = null;
    var pushSubscribed = false;
    var activeGateMode = null;

    function nowPerfMs() {
      return typeof performance !== "undefined" && typeof performance.now === "function"
        ? performance.now()
        : Date.now();
    }

    function recordHandledTapId(tapId) {
      if (!tapId || typeof tapId !== "string") return true;
      if (handledTapIds[tapId]) return false;
      handledTapIds[tapId] = true;
      handledTapIdOrder.push(tapId);
      while (handledTapIdOrder.length > 64) {
        var oldId = handledTapIdOrder.shift();
        if (oldId) delete handledTapIds[oldId];
      }
      return true;
    }

    function cancelInFlightNewestPageRequests(keepSessionKey) {
      var keys = Object.keys(pendingPageRequests);
      for (var i = 0; i < keys.length; i++) {
        var k = keys[i];
        var entry = pendingPageRequests[k];
        if (!entry || entry.beforeCursor || entry.isMissingRange) continue;
        if (keepSessionKey && entry.sessionKey === keepSessionKey) continue;
        entry.cancelled = true;
        if (entry.timer) clearTimeout(entry.timer);
        delete pendingPageRequests[k];
        if (ctx) {
          ctx.emit({ type: "remote.conversationUnchanged", request_id: k, session_key: entry.sessionKey });
          if (Array.isArray(entry.aliasRequestIds)) {
            for (var ai = 0; ai < entry.aliasRequestIds.length; ai++) {
              ctx.emit({
                type: "remote.conversationUnchanged",
                request_id: entry.aliasRequestIds[ai],
                session_key: entry.sessionKey,
              });
            }
          }
        }
      }
    }

    function setPendingOpenIntent(convKey, opts) {
      if (!convKey || typeof convKey !== "string") return null;
      var o = opts || {};
      if (o.tapId && !recordHandledTapId(o.tapId)) {
        return null;
      }
      var seq = ++openOpSeq;
      cancelInFlightNewestPageRequests(null);
      pendingOpenIntent = {
        seq: seq,
        convKey: convKey,
        trigger:
          o.trigger === "cold" || o.trigger === "tap" || o.trigger === "switch" || o.trigger === "refresh"
            ? o.trigger
            : "tap",
        startedAtMs: typeof o.startedAtMs === "number" && Number.isFinite(o.startedAtMs) ? o.startedAtMs : nowPerfMs(),
        tapId: o.tapId || null,
        awaitingServerPush: false,
        fromColdBoot: Boolean(o.fromColdBoot),
      };
      return pendingOpenIntent;
    }

    function reportOpenTiming(info) {
      if (!info || !info.source) return;
      var totalMs = Math.max(0, Math.round(Number(info.totalMs || 0)));
      var trig =
        info.trigger === "tap" ||
        info.trigger === "cold" ||
        info.trigger === "switch" ||
        info.trigger === "refresh"
          ? info.trigger
          : "switch";
      var payload = {
        type: "open_timing",
        source: info.source,
        trigger: trig,
        total_ms: totalMs,
      };
      if (typeof info.localMs === "number" && Number.isFinite(info.localMs)) {
        payload.local_ms = Math.max(0, Math.round(info.localMs));
      }
      if (typeof info.wsMs === "number" && Number.isFinite(info.wsMs)) {
        payload.ws_ms = Math.max(0, Math.round(info.wsMs));
      }
      if (info.source === "pc" && typeof info.pcReason === "string" && info.pcReason) {
        payload.pc_reason = info.pcReason;
      }
      lastOpenTiming = payload;
      if (wsOpen) {
        sendWsJson(payload);
      } else {
        pendingOpenTimings.push(payload);
        if (pendingOpenTimings.length > 16) pendingOpenTimings.shift();
      }
    }

    function schedulePersistConvKeyIndex() {
      if (!db || convKeyIndexPersistTimer) return;
      convKeyIndexPersistTimer = setTimeout(function () {
        convKeyIndexPersistTimer = null;
        if (!db) return;
        var keys = Object.keys(convKeyIndex);
        if (keys.length > 120) {
          var trimmed = {};
          for (var i = keys.length - 120; i < keys.length; i++) {
            trimmed[keys[i]] = convKeyIndex[keys[i]];
          }
          convKeyIndex = trimmed;
        }
        void idbPut(db, "kv", "conv_key_index", convKeyIndex).catch(function () {});
      }, 80);
    }

    function updateConvKeyIndex(convKey, sessionKey, relayMetaOpt) {
      if (!convKey || !sessionKey) return;
      convKeyToSessionKey[convKey] = sessionKey;
      sessionKeyToConvKey[sessionKey] = convKey;
      var cur = convKeyIndex[convKey] || { session_key: sessionKey };
      var next = {
        session_key: sessionKey,
        page_key: (relayMetaOpt && relayMetaOpt.page_key) || cur.page_key || null,
        as_of_rev:
          relayMetaOpt && typeof relayMetaOpt.as_of_rev === "number"
            ? relayMetaOpt.as_of_rev
            : cur.as_of_rev != null
            ? cur.as_of_rev
            : null,
        page_tag: (relayMetaOpt && relayMetaOpt.page_tag) || cur.page_tag || null,
      };
      convKeyIndex[convKey] = next;
      schedulePersistConvKeyIndex();
    }

    function readShowReplyContentPref() {
      try {
        if (root.localStorage) {
          var v = root.localStorage.getItem(PUSH_SHOW_REPLY_CONTENT_KEY);
          if (v === "0") return false;
          if (v === "1") return true;
        }
      } catch (_e) {}
      return true;
    }

    function writeShowReplyContentPref(val) {
      showReplyContent = Boolean(val);
      try {
        if (root.localStorage) {
          root.localStorage.setItem(PUSH_SHOW_REPLY_CONTENT_KEY, showReplyContent ? "1" : "0");
        }
      } catch (_e) {}
    }

    async function computePushSubKeyIdWeb(p256dh, auth) {
      var pub = b64UrlToBytes(p256dh);
      var authBuf = b64UrlToBytes(auth);
      if (pub.length !== 65 || pub[0] !== 0x04 || authBuf.length !== 16) {
        throw new Error("invalid push keys");
      }
      var prefix = new TextEncoder().encode("loa-push-sub-v1|");
      var combined = new Uint8Array(prefix.length + pub.length + authBuf.length);
      combined.set(prefix, 0);
      combined.set(pub, prefix.length);
      combined.set(authBuf, prefix.length + pub.length);
      var digest = await root.crypto.subtle.digest("SHA-256", combined);
      return bytesToB64Url(new Uint8Array(digest)).slice(0, 24);
    }

    async function syncPushKeysToPc(subKeysOpt) {
      if (!peer || !wsOpen) return;
      var keysObj = subKeysOpt || lastPushSubKeys;
      var payload = { show_reply_content: Boolean(showReplyContent) };
      if (keysObj && keysObj.p256dh && keysObj.auth) {
        try {
          payload.p256dh = keysObj.p256dh;
          payload.auth = keysObj.auth;
          payload.sub_key_id = await computePushSubKeyIdWeb(keysObj.p256dh, keysObj.auth);
          lastPushSubKeys = { p256dh: keysObj.p256dh, auth: keysObj.auth, sub_key_id: payload.sub_key_id };
        } catch (_e) {
          return;
        }
      }
      try {
        var envs = await peer.seal("push_key_sync", payload);
        schedulePersistPeerState();
        for (var i = 0; i < envs.length; i++) {
          sendWsJson({ type: "envelope", envelope: envs[i] });
        }
      } catch (_e) {}
    }

    function mergeQuotaIntoScoreModel(model, health) {
      if (!model || typeof model !== "object") return model;
      if (latestQuota && Array.isArray(latestQuota.quota) && !latestQuota.quotaUnavailable) {
        return Object.assign({}, model, {
          quota: latestQuota.quota,
          quotaUpdatedAt: latestQuota.updated_at || null,
          quotaUnavailable: false,
          quotaError: null,
        });
      }
      if (!model.quotaUpdatedAt && health && health.usage_at) {
        return Object.assign({}, model, { quotaUpdatedAt: health.usage_at });
      }
      return model;
    }
    var upgrading = false;
    var bytesSent = 0;
    var bytesReceived = 0;

    // Auto Face ID state: strictly one automatic attempt per visible cycle, never concurrent,
    // suppressed after manual lock until page is hidden and shown again (or reopened).
    var manualLockSuppressAuto = false;
    var autoFaceIdDoneForVisibleCycle = false;
    var faceIdInFlight = null; // { auto: boolean, abortController: AbortController | null, promise: Promise }
    var autoFaceIdFocusCleanup = null;

    // Push auto-sync & test push state.
    var hasEmittedFirstSnapshot = false;
    var pushAutoSyncDoneThisLoad = false;
    var pushAutoSyncInFlight = false;
    var testPushInFlight = false;

    function getLocalBuildId() {
      return String(root.__LOA_BUILD_ID__ || "dev");
    }

    function setMainContentHidden(hide) {
      var rootEl = document.getElementById("loa-root");
      var bannerEl = document.getElementById("loa-host-banner");
      var convEl = document.getElementById("loa-conv-overlay");
      var modalEl = document.getElementById("loa-modal-backdrop");
      var layoutBtn = document.getElementById("loa-btn-layout");
      var foldAllBtn = document.getElementById("loa-btn-foldall");
      var styleBtn = document.getElementById("loa-btn-style");
      var notifyBtn = document.getElementById("loa-btn-notify");
      var lockBtn = document.getElementById("loa-btn-lock");
      var secGroup = document.getElementById("loa-shell-sec-group");
      var shellMenu = document.getElementById("loa-shell-menu");
      var notifySheet = document.getElementById("loa-notify-sheet");
      var pushPrompt = document.getElementById("loa-push-prompt");
      if (rootEl) rootEl.hidden = Boolean(hide);
      if (bannerEl && hide) bannerEl.hidden = true;
      if (convEl && hide) convEl.hidden = true;
      if (modalEl && hide) modalEl.hidden = true;
      if (layoutBtn) layoutBtn.hidden = Boolean(hide);
      if (foldAllBtn && hide) foldAllBtn.hidden = true;
      if (styleBtn) styleBtn.hidden = Boolean(hide);
      if (notifyBtn) notifyBtn.hidden = Boolean(hide);
      if (lockBtn) lockBtn.hidden = Boolean(hide);
      if (secGroup) secGroup.hidden = Boolean(hide);
      if (shellMenu && hide) shellMenu.hidden = true;
      if (notifySheet && hide) notifySheet.hidden = true;
      if (pushPrompt && hide) pushPrompt.hidden = true;
      if (!hide) {
        syncPushPromptBar();
      }
      if (!hide && root.LoaRemoteApp && typeof root.LoaRemoteApp.syncFoldAllButton === "function") {
        root.LoaRemoteApp.syncFoldAllButton();
      }
    }

    function stopCamera() {
      if (cameraScanTimer) {
        clearTimeout(cameraScanTimer);
        cameraScanTimer = null;
      }
      if (cameraStream) {
        try {
          var tracks = cameraStream.getTracks();
          for (var i = 0; i < tracks.length; i++) tracks[i].stop();
        } catch (_e) {}
        cameraStream = null;
      }
    }

    function clearAutoFaceIdFocusWaiter() {
      if (autoFaceIdFocusCleanup) {
        try {
          autoFaceIdFocusCleanup();
        } catch (_e) {}
        autoFaceIdFocusCleanup = null;
      }
    }

    function abortPendingAutoFaceId() {
      if (faceIdInFlight && faceIdInFlight.auto && faceIdInFlight.abortController) {
        try {
          faceIdInFlight.abortController.abort();
        } catch (_e) {}
      }
    }

    function hideAuthGate(opts) {
      stopCamera();
      clearAutoFaceIdFocusWaiter();
      activeGateMode = null;
      if (ctx && ctx.authGateEl) {
        ctx.authGateEl.hidden = true;
        ctx.authGateEl.innerHTML = "";
      }
      setMainContentHidden(false);
      if (!(opts && opts.skipAutoOpen) && pendingOpenIntent && !locked) {
        tryOpenPendingConvKey();
      }
    }

    function showAuthGate(mode, html) {
      stopCamera();
      if (mode !== "locked") {
        clearAutoFaceIdFocusWaiter();
        abortPendingAutoFaceId();
      }
      activeGateMode = mode;
      setMainContentHidden(true);
      if (ctx && ctx.authGateEl) {
        ctx.authGateEl.innerHTML = html;
        ctx.authGateEl.hidden = false;
      }
    }

    function setGateError(msg) {
      if (!ctx || !ctx.authGateEl) return;
      var el = ctx.authGateEl.querySelector("[data-gate-error]");
      if (!el) return;
      if (msg) {
        el.textContent = msg;
        el.hidden = false;
      } else {
        el.textContent = "";
        el.hidden = true;
      }
    }

    function updateStatusBar() {
      if (!ctx) return;
      if (activeGateMode === "safari_tab") {
        ctx.setStatus({ state: "warn", label: "请从主屏幕打开", online: false });
        return;
      }
      if (revoked) {
        ctx.setStatus({ state: "warn", label: "设备已撤销", online: false });
        return;
      }
      if (locked) {
        ctx.setStatus({ state: "warn", label: "已锁定", online: false });
        return;
      }
      if (!peer) {
        ctx.setStatus({ state: "idle", label: "等待配对", online: false });
        return;
      }
      if (!wsOpen) {
        ctx.setStatus({ state: "offline", label: "网络断开，离线阅读中", online: false });
        return;
      }
      if (!pcOnline) {
        ctx.setStatus({ state: "warn", label: "电脑离线（可离线阅读）", online: false });
        return;
      }
      ctx.setStatus({ state: "connected", label: "已加密连接", online: true });
    }

    var checkedBuildTriggers = {};
    var splitPageUpdateCheckScheduled = false;

    async function fetchLivePageBuildId() {
      try {
        var resp = await fetch("./build-id.js", {
          cache: "no-store",
          credentials: "same-origin",
        });
        if (!resp || !resp.ok) return null;
        var txt = await resp.text();
        var m = txt.match(/__LOA_BUILD_ID__\s*=\s*["']([^"']+)["']/);
        return m && m[1] ? m[1] : null;
      } catch (_e) {
        return null;
      }
    }

    function scheduleSplitPageBuildCheck() {
      if (!SITE_CFG.isSplitMode || splitPageUpdateCheckScheduled || upgrading) return;
      splitPageUpdateCheckScheduled = true;
      setTimeout(function () {
        void maybeTriggerBuildSelfUpdate(null, { forcePageCheck: true });
      }, 1500);
    }

    async function maybeTriggerBuildSelfUpdate(serverBuildId, opts) {
      if (upgrading) return false;
      var forcePageCheck = Boolean(opts && opts.forcePageCheck);
      var localId = getLocalBuildId();
      if (!localId) return false;
      if (!forcePageCheck && (!serverBuildId || serverBuildId === localId)) return false;

      var triggerKey = forcePageCheck ? "__page_check__" : String(serverBuildId);
      if (checkedBuildTriggers[triggerKey]) return false;
      checkedBuildTriggers[triggerKey] = true;

      // Always verify against the page origin (no-store) so split deployments and GitHub Pages
      // CDN caching never loop or purge when the relay is newer or older than the served page.
      var targetBuildId = await fetchLivePageBuildId();
      if (!targetBuildId || targetBuildId === localId) {
        return false;
      }

      try {
        if (root.sessionStorage && root.sessionStorage.getItem("loa_upgrading_to") === targetBuildId) {
          return false;
        }
        if (root.sessionStorage) {
          root.sessionStorage.setItem("loa_upgrading_to", targetBuildId);
        }
      } catch (_e) {}

      upgrading = true;
      var banner = document.getElementById("loa-update-banner");
      if (banner) {
        banner.textContent = "发现新版本，正在更新页面缓存并刷新…";
        banner.hidden = false;
      }

      try {
        if ("caches" in root) {
          var keys = await root.caches.keys();
          await Promise.all(keys.map(function (k) { return root.caches.delete(k); }));
        }
      } catch (_e) {}

      try {
        if ("serviceWorker" in navigator) {
          var reg = await navigator.serviceWorker.getRegistration();
          if (reg) {
            if (navigator.serviceWorker.controller) {
              navigator.serviceWorker.controller.postMessage({
                type: "LOA_PURGE_AND_UPDATE",
                buildId: targetBuildId,
              });
            }
            await reg.update().catch(function () {});
          }
        }
      } catch (_e) {}

      setTimeout(function () {
        root.location.reload();
      }, 250);
      return true;
    }

    // ---- Gate Screens (plain Chinese + clear next step) ----

    function renderSafariHomeScreenGate() {
      showAuthGate(
        "safari_tab",
        '<div class="loa-gate-card">' +
          '<div class="loa-gate-eyebrow">主屏幕应用</div>' +
          '<h1 class="loa-gate-title">请从主屏幕打开 LoA</h1>' +
          '<p class="loa-gate-desc">Safari 普通标签页不会持久保存加密配对密钥，也无法接收推送提醒。请先将本页添加到主屏幕，再从桌面图标启动：</p>' +
          '<ol class="loa-gate-steps">' +
            '<li>点浏览器底部的「分享」按钮（向上箭头图标）。</li>' +
            '<li>向下滚动菜单，选择「添加到主屏幕」。</li>' +
            '<li>回到手机主屏幕，点「LoA」图标打开即可配对和解锁。</li>' +
          '</ol>' +
        '</div>'
      );
      updateStatusBar();
    }

    function renderUnsupportedStorageGate(reason) {
      showAuthGate(
        "storage_error",
        '<div class="loa-gate-card">' +
          '<div class="loa-gate-eyebrow">无法保存密钥</div>' +
          '<h1 class="loa-gate-title">当前浏览器环境无法保存设备密钥</h1>' +
          '<p class="loa-gate-desc">检测到无法在本地安全保存不可导出密钥（' + esc(reason || "storage") + '）。这通常发生在无痕浏览或开启锁定模式时。</p>' +
          '<p class="loa-gate-desc">下一步：请关闭无痕模式，并从主屏幕图标重新打开 LoA。</p>' +
        '</div>'
      );
    }

    function renderRevokedGate() {
      revoked = true;
      locked = false;
      closeWs();
      showAuthGate(
        "revoked",
        '<div class="loa-gate-card">' +
          '<div class="loa-gate-eyebrow is-danger">访问已撤销</div>' +
          '<h1 class="loa-gate-title">此设备已被电脑撤销</h1>' +
          '<p class="loa-gate-desc">本机上的加密密钥、快照和离线对话缓存已全部清除。</p>' +
          '<p class="loa-gate-desc">下一步：如需重新连接，请在电脑打开「LordOfAgent 设置 → 远程访问」生成新的配对码，然后点下方按钮重新配对。</p>' +
          '<div class="loa-gate-error" data-gate-error hidden></div>' +
          '<div class="loa-gate-actions">' +
            '<button type="button" class="loa-gate-btn is-primary" id="loa-btn-repair">重新配对</button>' +
          '</div>' +
        '</div>'
      );
      updateStatusBar();
      var btn = document.getElementById("loa-btn-repair");
      if (btn) {
        btn.addEventListener("click", function () {
          revoked = false;
          void bootstrapFlow();
        });
      }
    }

    function maybeScheduleAutoFaceId() {
      if (!locked || activeGateMode !== "locked" || revoked) return;
      if (manualLockSuppressAuto || autoFaceIdDoneForVisibleCycle || faceIdInFlight) return;
      if (document.hidden) return;

      var hasFocus = typeof document.hasFocus === "function" ? document.hasFocus() : true;
      if (hasFocus) {
        clearAutoFaceIdFocusWaiter();
        var btn = document.getElementById("loa-btn-unlock");
        void performFaceIdLogin(btn, { auto: true });
        return;
      }

      if (autoFaceIdFocusCleanup) return;
      var fired = false;
      var onFocus = function () {
        fireOnce();
      };
      var timer = setTimeout(function () {
        fireOnce();
      }, AUTO_FACEID_FOCUS_FALLBACK_MS);
      var cleanup = function () {
        root.removeEventListener("focus", onFocus);
        clearTimeout(timer);
      };
      var fireOnce = function () {
        if (fired) return;
        fired = true;
        if (autoFaceIdFocusCleanup === cleanup) {
          autoFaceIdFocusCleanup = null;
        }
        cleanup();
        if (
          document.hidden ||
          !locked ||
          activeGateMode !== "locked" ||
          revoked ||
          manualLockSuppressAuto ||
          autoFaceIdDoneForVisibleCycle ||
          faceIdInFlight
        ) {
          return;
        }
        var curBtn = document.getElementById("loa-btn-unlock");
        void performFaceIdLogin(curBtn, { auto: true });
      };
      autoFaceIdFocusCleanup = cleanup;
      root.addEventListener("focus", onFocus);
    }

    function renderLockGate(reasonText, opts) {
      var allowAuto = !opts || opts.auto !== false;
      locked = true;
      closeWs();
      clearAutoFaceIdFocusWaiter();
      showAuthGate(
        "locked",
        '<div class="loa-gate-card">' +
          '<div class="loa-gate-eyebrow">身份验证</div>' +
          '<h1 class="loa-gate-title">使用面容 ID 解锁</h1>' +
          '<p class="loa-gate-desc">' + esc(reasonText || "为保护对话隐私，离开超过 5 分钟会自动锁定。请验证面容 ID 后继续。") + '</p>' +
          '<div class="loa-gate-error" data-gate-error hidden></div>' +
          '<div class="loa-gate-actions">' +
            '<button type="button" class="loa-gate-btn is-primary" id="loa-btn-unlock">使用面容 ID 解锁</button>' +
          '</div>' +
        '</div>'
      );
      updateStatusBar();
      var btn = document.getElementById("loa-btn-unlock");
      if (btn) {
        btn.addEventListener("click", function () {
          void performFaceIdLogin(btn, { auto: false });
        });
      }
      if (allowAuto && !manualLockSuppressAuto) {
        maybeScheduleAutoFaceId();
      }
    }

    function renderPairingGate(needsPasskey) {
      var title = needsPasskey ? "首次启用与配对电脑" : "配对电脑";
      var desc = needsPasskey
        ? "先在电脑「设置 → 远程访问」点击「生成配对码」，再用下方扫码或粘贴配对码，并用面容 ID 创建本机通行密钥。"
        : "请在电脑「设置 → 远程访问」点击「生成配对码」，扫描二维码或粘贴配对码完成绑定（每次仅限一台手机）。";
      var primaryLabel = needsPasskey ? "面容 ID 验证并配对" : "确认配对";

      showAuthGate(
        needsPasskey ? "first_start" : "pair",
        '<div class="loa-gate-card">' +
          '<div class="loa-gate-eyebrow">' + (needsPasskey ? "首次启动" : "设备配对") + '</div>' +
          '<h1 class="loa-gate-title">' + esc(title) + '</h1>' +
          '<p class="loa-gate-desc">' + esc(desc) + '</p>' +
          '<div class="loa-gate-camera" id="loa-qr-camera-wrap" hidden>' +
            '<video id="loa-qr-video" autoplay playsinline muted></video>' +
            '<div class="loa-gate-desc" id="loa-qr-hint" role="status"></div>' +
            '<button type="button" class="loa-gate-btn" id="loa-btn-stop-camera">关闭相机</button>' +
          '</div>' +
          '<div class="loa-gate-field">' +
            '<label for="loa-pair-input">配对码（loa-pair://v1?...）</label>' +
            '<textarea id="loa-pair-input" rows="3" spellcheck="false" autocomplete="off" placeholder="粘贴电脑上生成的配对码，或点下方扫码"></textarea>' +
          '</div>' +
          '<div class="loa-gate-error" data-gate-error hidden></div>' +
          '<div class="loa-gate-actions">' +
            '<button type="button" class="loa-gate-btn" id="loa-btn-scan-qr">扫码配对</button>' +
            '<button type="button" class="loa-gate-btn is-primary" id="loa-btn-submit-pair">' + esc(primaryLabel) + '</button>' +
          '</div>' +
        '</div>'
      );
      updateStatusBar();

      var scanBtn = document.getElementById("loa-btn-scan-qr");
      var stopBtn = document.getElementById("loa-btn-stop-camera");
      var submitBtn = document.getElementById("loa-btn-submit-pair");
      var inputEl = document.getElementById("loa-pair-input");

      if (scanBtn) {
        scanBtn.addEventListener("click", function () {
          void startCameraQrScan(inputEl);
        });
      }
      if (stopBtn) {
        stopBtn.addEventListener("click", function () {
          stopCamera();
          var wrap = document.getElementById("loa-qr-camera-wrap");
          if (wrap) wrap.hidden = true;
        });
      }
      if (submitBtn) {
        submitBtn.addEventListener("click", function () {
          var raw = inputEl ? inputEl.value.trim() : "";
          void runPairingSubmit(raw, needsPasskey, submitBtn);
        });
      }
    }

    function loadRouteMapAssets() {
      if (root.LoaRouteMap && typeof root.LoaRouteMap.mountPhoneRouteMap === "function") {
        return Promise.resolve(root.LoaRouteMap);
      }
      if (routeMapAssetsPromise) return routeMapAssetsPromise;
      routeMapAssetsPromise = new Promise(function (resolve, reject) {
        var cssHref = "./ui/routeMap.css";
        var hasCss = Boolean(document.querySelector('link[href="' + cssHref + '"]'));
        var cssReady = hasCss
          ? Promise.resolve()
          : new Promise(function (resCss) {
              var link = document.createElement("link");
              link.rel = "stylesheet";
              link.href = cssHref;
              link.onload = function () { resCss(); };
              link.onerror = function () { resCss(); };
              document.head.appendChild(link);
            });
        var jsReady = new Promise(function (resJs, rejJs) {
          var s = document.createElement("script");
          s.src = "./ui/routeMap.js";
          s.onload = function () {
            if (root.LoaRouteMap && typeof root.LoaRouteMap.mountPhoneRouteMap === "function") {
              resJs(root.LoaRouteMap);
            } else {
              rejJs(new Error("routeMap.js loaded without LoaRouteMap"));
            }
          };
          s.onerror = function () {
            s.remove();
            routeMapAssetsPromise = null;
            rejJs(new Error("routeMap.js load failed"));
          };
          document.head.appendChild(s);
        });
        Promise.all([cssReady, jsReady]).then(
          function (vals) { resolve(vals[1]); },
          function (err) {
            routeMapAssetsPromise = null;
            reject(err);
          }
        );
      });
      return routeMapAssetsPromise;
    }

    function routeMapCacheKey(cardId, mapId) {
      var m = String(mapId || "").trim();
      return m ? (cardId + "@" + m) : cardId;
    }

    async function getCachedRouteMap(cardId, mapId) {
      if (!db || !cardId || !db.objectStoreNames.contains("route_maps")) return null;
      try {
        return await idbGet(db, "route_maps", routeMapCacheKey(cardId, mapId));
      } catch (_e) {
        return null;
      }
    }

    async function saveCachedRouteMap(page) {
      if (!db || !page || !page.card_id || !db.objectStoreNames.contains("route_maps")) return;
      try {
        var key = routeMapCacheKey(page.card_id, page.map_id || "");
        await idbPut(db, "route_maps", key, page);
      } catch (_e) {}
    }

    async function getCachedRouteMapAsset(cacheKey) {
      if (!db || !cacheKey || !db.objectStoreNames.contains("route_map_assets")) return null;
      try {
        return await idbGet(db, "route_map_assets", cacheKey);
      } catch (_e) {
        return null;
      }
    }

    async function saveCachedRouteMapAsset(cacheKey, record) {
      if (!db || !cacheKey || !record || !db.objectStoreNames.contains("route_map_assets")) return;
      try {
        await idbPut(db, "route_map_assets", cacheKey, record);
      } catch (_e) {}
    }

    async function verifyBase64Sha256(b64, expectedSha) {
      if (!expectedSha || !root.crypto || !root.crypto.subtle) return true;
      try {
        var bin = atob(b64);
        var bytes = new Uint8Array(bin.length);
        for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        var digest = await root.crypto.subtle.digest("SHA-256", bytes);
        var hex = Array.from(new Uint8Array(digest))
          .map(function (b) { return b.toString(16).padStart(2, "0"); })
          .join("");
        return hex === String(expectedSha).toLowerCase();
      } catch (_e) {
        return false;
      }
    }

    async function fetchPhoneRouteMapFigure(cardId, figureId, sha256, mapId) {
      var cleanCard = String(cardId || "").trim();
      var cleanMap = String(mapId || "").trim();
      var cleanFig = String(figureId || "").trim();
      var cleanSha = String(sha256 || "").trim().toLowerCase();
      if (!cleanCard || !cleanFig) return null;
      var slotKey = routeMapCacheKey(cleanCard, cleanMap);
      var cacheKey = slotKey + ":" + cleanFig + ":" + cleanSha;
      var cached = await getCachedRouteMapAsset(cacheKey);
      if (cached && cached.dataUrl) {
        return cached.dataUrl;
      }
      if (!wsOpen || !peer || (!pcOnline && !relaySupportsRouteMapAssets)) {
        return null;
      }
      var reqId = "rma_" + Date.now() + "_" + Math.random().toString(36).slice(2, 7);
      var promise = new Promise(function (resolve) {
        var timer = setTimeout(function () {
          delete pendingRouteMapAssetRequests[reqId];
          resolve(null);
        }, 15000);
        pendingRouteMapAssetRequests[reqId] = {
          cardId: cleanCard,
          mapId: cleanMap,
          figureId: cleanFig,
          sha256: cleanSha,
          cacheKey: cacheKey,
          timer: timer,
          resolve: resolve,
        };
      });
      try {
        var sendMapId = cleanMap && pcSupportsRouteMapMulti !== false ? cleanMap : "";
        var reqPayload = {
          v: 1,
          request_id: reqId,
          card_id: cleanCard,
          ...(sendMapId ? { map_id: sendMapId } : {}),
          figure_id: cleanFig,
          sha256: cleanSha || undefined,
        };
        var reqMeta = {
          card_key: await peer.cardKey(cleanCard, 3, sendMapId),
          asset_key: await peer.assetKey(cleanCard, cleanFig, cleanSha, sendMapId),
          request_id: reqId,
        };
        var envs = await peer.seal("route_map_asset_request", reqPayload, { meta: reqMeta });
        schedulePersistPeerState();
        var preferCache = !pcOnline;
        for (var i = 0; i < envs.length; i++) {
          sendWsJson({
            type: "envelope",
            envelope: envs[i],
            ...(preferCache ? { prefer_cache: true } : {}),
          });
        }
      } catch (_e) {
        var entry = pendingRouteMapAssetRequests[reqId];
        if (entry) {
          delete pendingRouteMapAssetRequests[reqId];
          if (entry.timer) clearTimeout(entry.timer);
          entry.resolve(null);
        }
      }
      return promise;
    }

    function pushRouteMapHistory(level, stateObj) {
      try {
        if (root.history && typeof root.history.pushState === "function") {
          root.history.pushState(stateObj, "");
          routeMapHistDepth = level;
        }
      } catch (_e) {}
    }

    function popRouteMapHistory(targetDepth) {
      if (routeMapHistDepth <= targetDepth) return;
      var delta = targetDepth - routeMapHistDepth;
      routeMapHistDepth = targetDepth;
      try {
        if (root.history && typeof root.history.go === "function") {
          ignoringNextPop = true;
          root.history.go(delta);
        }
      } catch (_e) {
        ignoringNextPop = false;
      }
    }

    if (typeof root.addEventListener === "function") {
      root.addEventListener("popstate", function () {
        if (ignoringNextPop) {
          ignoringNextPop = false;
          return;
        }
        if (!activeRouteMapCardId) return;
        if (
          routeMapHistDepth >= 2 &&
          activeRouteMapCtrl &&
          typeof activeRouteMapCtrl.isPaneOpen === "function" &&
          activeRouteMapCtrl.isPaneOpen()
        ) {
          routeMapHistDepth = 1;
          activeRouteMapCtrl.closePane();
          return;
        }
        routeMapHistDepth = 0;
        closeRouteMapOverlay(true);
      });
    }

    function closeRouteMapOverlay(fromPopState) {
      var overlay = document.getElementById("loa-route-map-overlay");
      if (activeRouteMapCtrl && typeof activeRouteMapCtrl.destroy === "function") {
        try {
          activeRouteMapCtrl.destroy();
        } catch (_e) {}
      }
      activeRouteMapCtrl = null;
      activeRouteMapCardId = null;
      activeRouteMapId = "";
      activeRouteMapReqSeq += 1;
      if (overlay) {
        overlay.hidden = true;
        overlay.innerHTML = "";
      }
      if (!fromPopState && routeMapHistDepth > 0) {
        popRouteMapHistory(0);
      } else {
        routeMapHistDepth = 0;
      }
    }

    function renderRouteMapOverlayStatus(cardName, messageText) {
      var overlay = document.getElementById("loa-route-map-overlay");
      if (!overlay) return;
      if (activeRouteMapCtrl && typeof activeRouteMapCtrl.destroy === "function") {
        try {
          activeRouteMapCtrl.destroy();
        } catch (_e) {}
        activeRouteMapCtrl = null;
      }
      overlay.hidden = false;
      overlay.innerHTML =
        '<div class="loa-rm-loading">' +
        '<div class="loa-rm-loading-head">' +
        '<button type="button" class="loa-rm-loading-back" id="loa-rm-status-back">← 返回</button>' +
        '<strong>' + esc(cardName || "决策图") + "</strong>" +
        "</div>" +
        '<div class="loa-rm-loading-msg">' + esc(messageText) + "</div>" +
        "</div>";
      var backBtn = overlay.querySelector("#loa-rm-status-back");
      if (backBtn) {
        backBtn.addEventListener("click", function () { closeRouteMapOverlay(false); });
      }
    }

    async function mountOrUpdatePhoneRouteMap(page, forceSwitch) {
      if (!page || activeRouteMapCardId !== page.card_id) return;
      var overlay = document.getElementById("loa-route-map-overlay");
      if (!overlay) return;
      if (page.error) {
        renderRouteMapOverlayStatus(
          page.card_name || page.card_id,
          page.message || "当前电脑端版本暂不支持新版决策图，请更新电脑端。"
        );
        return;
      }
      if (page.exists && page.map && page.map.schema_version !== 3) {
        renderRouteMapOverlayStatus(
          page.card_name || page.card_id,
          "当前决策图为旧版格式，请更新电脑端后重试。"
        );
        return;
      }
      var pageMapId = String(page.map_id || "");
      activeRouteMapId = pageMapId;
      lastRouteMapIdByCard[page.card_id] = pageMapId;
      try {
        var mod = await loadRouteMapAssets();
        if (activeRouteMapCardId !== page.card_id) return;
        overlay.hidden = false;
        if (activeRouteMapCtrl && typeof activeRouteMapCtrl.update === "function") {
          activeRouteMapCtrl.update(page, forceSwitch ? { force: true } : undefined);
        } else {
          activeRouteMapCtrl = mod.mountPhoneRouteMap(overlay, page, {
            onClose: function () { closeRouteMapOverlay(false); },
            onSelectMap: function (nextMapId) {
              void openPhoneRouteMap(page.card_id, nextMapId, true);
            },
            onFetchFigure: function (figureId, sha256, figMapId) {
              return fetchPhoneRouteMapFigure(page.card_id, figureId, sha256, figMapId !== undefined ? figMapId : activeRouteMapId);
            },
            onPaneChange: function (isOpen) {
              if (isOpen) {
                if (routeMapHistDepth < 2) {
                  pushRouteMapHistory(2, { loaRouteMapPane: true, cardId: page.card_id });
                }
              } else if (routeMapHistDepth >= 2) {
                popRouteMapHistory(1);
              }
            },
          });
        }
      } catch (_e) {
        renderRouteMapOverlayStatus(page.card_name || page.card_id, "决策图组件加载失败，请重试。");
      }
    }

    async function openPhoneRouteMap(cardId, requestedMapId, isSwitch) {
      var cleanCard = String(cardId || "").trim();
      if (!cleanCard) return;
      var cardObj =
        latestSnapshot &&
        latestSnapshot.model &&
        Array.isArray(latestSnapshot.model.cards)
          ? latestSnapshot.model.cards.find(function (c) { return c && c.id === cleanCard; })
          : null;
      var cardName = (cardObj && cardObj.name) || cleanCard;
      var wasOpen = Boolean(activeRouteMapCardId);
      var targetMapId =
        requestedMapId !== undefined && requestedMapId !== null
          ? String(requestedMapId).trim()
          : String(lastRouteMapIdByCard[cleanCard] || "");
      if (pcOnline && pcSupportsRouteMapMulti === false) {
        // Old PC fallback: always request default/unnamed map without map_id
        targetMapId = "";
      }
      var reqSeq = ++activeRouteMapReqSeq;
      activeRouteMapCardId = cleanCard;
      activeRouteMapId = targetMapId;
      lastRouteMapIdByCard[cleanCard] = targetMapId;

      if (!isSwitch) {
        if (!wasOpen) {
          pushRouteMapHistory(1, { loaRouteMap: true, cardId: cleanCard });
        }
        if (activeRouteMapCtrl && typeof activeRouteMapCtrl.destroy === "function") {
          try {
            activeRouteMapCtrl.destroy();
          } catch (_e) {}
          activeRouteMapCtrl = null;
        }
        renderRouteMapOverlayStatus(cardName, "正在加载决策图…");
      } else if (routeMapHistDepth >= 2) {
        // Switching maps never adds a history step; collapse any open pane back to depth 1
        popRouteMapHistory(1);
      }

      var cached = await getCachedRouteMap(cleanCard, targetMapId);
      if (activeRouteMapCardId !== cleanCard || activeRouteMapReqSeq !== reqSeq) return;
      if (cached && cached.card_id === cleanCard && (!cached.exists || (cached.map && cached.map.schema_version === 3))) {
        await mountOrUpdatePhoneRouteMap(cached, Boolean(isSwitch));
        // If offline, stop here — cached map is already rendered read-only.
        if (!wsOpen || (!pcOnline && !relaySupportsRouteMap)) {
          return;
        }
      }

      if (pcOnline && pcSupportsRouteMapV3 === false && !cached) {
        renderRouteMapOverlayStatus(cardName, "当前电脑端版本暂不支持新版决策图，请更新电脑端。");
        return;
      }

      if (!wsOpen || !peer) {
        if (!cached && !isSwitch) {
          renderRouteMapOverlayStatus(cardName, "当前离线且本机尚未缓存此决策图。");
        }
        return;
      }

      var reqId = "rm_" + Date.now() + "_" + Math.random().toString(36).slice(2, 7);
      var sendMapId = targetMapId && pcSupportsRouteMapMulti !== false ? targetMapId : "";
      var reqPayload = {
        v: 1,
        schema_version: 3,
        request_id: reqId,
        card_id: cleanCard,
        ...(sendMapId ? { map_id: sendMapId } : {}),
      };
      var entry = {
        cardId: cleanCard,
        mapId: sendMapId,
        reqSeq: reqSeq,
        isSwitch: Boolean(isSwitch),
        cardName: cardName,
        cached: cached || null,
        timer: null,
      };
      entry.timer = setTimeout(function () {
        var cur = pendingRouteMapRequests[reqId];
        if (!cur) return;
        delete pendingRouteMapRequests[reqId];
        if (!cur.cached && !cur.isSwitch && activeRouteMapCardId === cur.cardId && activeRouteMapReqSeq === cur.reqSeq) {
          renderRouteMapOverlayStatus(cur.cardName, "等待电脑响应超时，请稍后重试。");
        }
      }, 12000);
      pendingRouteMapRequests[reqId] = entry;

      try {
        var reqMeta = {
          card_key: await peer.cardKey(cleanCard, 3, sendMapId),
          request_id: reqId,
        };
        var envs = await peer.seal("route_map_request", reqPayload, { meta: reqMeta });
        schedulePersistPeerState();
        var preferCache = !pcOnline;
        for (var i = 0; i < envs.length; i++) {
          sendWsJson({
            type: "envelope",
            envelope: envs[i],
            ...(preferCache ? { prefer_cache: true } : {}),
          });
        }
      } catch (_e) {
        delete pendingRouteMapRequests[reqId];
        if (entry.timer) clearTimeout(entry.timer);
        if (!cached && !isSwitch && activeRouteMapCardId === cleanCard && activeRouteMapReqSeq === reqSeq) {
          renderRouteMapOverlayStatus(cardName, "发送决策图请求失败。");
        }
      }
    }

    // iPhone browsers have no BarcodeDetector, so the bundled jsQR reads the camera frames there.
    function loadJsQr() {
      if (typeof root.jsQR === "function") return Promise.resolve(root.jsQR);
      return new Promise(function (resolve, reject) {
        var s = document.createElement("script");
        s.src = "./jsQR.js";
        s.onload = function () {
          if (typeof root.jsQR === "function") resolve(root.jsQR);
          else reject(new Error("jsQR missing"));
        };
        s.onerror = function () {
          s.remove();
          reject(new Error("jsQR load failed"));
        };
        document.head.appendChild(s);
      });
    }

    function setScanHint(msg) {
      var el = document.getElementById("loa-qr-hint");
      if (el) el.textContent = msg;
    }

    async function createQrReader() {
      if (typeof root.BarcodeDetector === "function") {
        var detector = new root.BarcodeDetector({ formats: ["qr_code"] });
        return async function (video) {
          return (await detector.detect(video)).map(function (c) {
            return String(c.rawValue || "");
          });
        };
      }
      var jsQR = await loadJsQr();
      var canvas = document.createElement("canvas");
      var g = canvas.getContext("2d", { willReadFrequently: true });
      return async function (video) {
        var side = Math.min(video.videoWidth, video.videoHeight);
        if (!side) return [];
        var size = Math.min(side, 800);
        canvas.width = size;
        canvas.height = size;
        g.drawImage(video, (video.videoWidth - side) / 2, (video.videoHeight - side) / 2, side, side, 0, 0, size, size);
        var hit = jsQR(g.getImageData(0, 0, size, size).data, size, size, { inversionAttempts: "dontInvert" });
        return hit ? [hit.data] : [];
      };
    }

    async function startCameraQrScan(inputEl) {
      setGateError("");
      if (!navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== "function") {
        setGateError("当前环境不支持打开相机。请直接从电脑复制配对码粘贴到上方输入框。");
        return;
      }
      var readQr;
      try {
        readQr = await createQrReader();
      } catch (_e) {
        setGateError("二维码识别组件没有加载成功。请检查网络后再点一次，或直接粘贴电脑配对码。");
        return;
      }
      try {
        cameraStream = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: { ideal: "environment" }, width: { ideal: 1920 }, height: { ideal: 1080 } },
          audio: false,
        });
        var wrap = document.getElementById("loa-qr-camera-wrap");
        var video = document.getElementById("loa-qr-video");
        if (!wrap || !video) {
          stopCamera();
          return;
        }
        wrap.hidden = false;
        video.srcObject = cameraStream;
        await video.play();
        var partsId = "";
        var parts = [];
        var finish = function (val) {
          stopCamera();
          wrap.hidden = true;
          if (inputEl) inputEl.value = val;
          setScanHint("");
        };
        setScanHint("把电脑上的二维码放在画面中间");
        var tick = async function () {
          if (!cameraStream) return;
          try {
            var codes = await readQr(video);
            for (var i = 0; i < codes.length; i++) {
              var val = codes[i].trim();
              if (val.indexOf("loa-pair://") === 0 || val.indexOf("{") === 0) {
                finish(val);
                return;
              }
              // The PC shows the code as several alternating QR codes; collect them in any order.
              var m = /^loa-part:([0-9a-f]+):(\d)\/(\d):(.+)$/.exec(val);
              if (!m) continue;
              if (m[1] !== partsId) {
                partsId = m[1];
                parts = new Array(Number(m[3])).fill("");
              }
              parts[Number(m[2]) - 1] = m[4];
              var got = parts.filter(Boolean).length;
              if (got === parts.length) {
                finish(parts.join(""));
                return;
              }
              setScanHint("已读取 " + got + "/" + parts.length + "，请继续对准");
            }
          } catch (_e) {}
          cameraScanTimer = setTimeout(tick, 60);
        };
        cameraScanTimer = setTimeout(tick, 60);
      } catch (err) {
        stopCamera();
        setGateError(
          "无法打开相机（" +
            ((err && err.name) || "permission") +
            "）。请在系统设置允许相机权限，或直接粘贴电脑配对码。"
        );
      }
    }

    // ---- WebAuthn (Face ID) ----

    async function performPasskeyRegistration(pairTicket, bootstrapToken, extraOpts) {
      if (!root.PublicKeyCredential || !navigator.credentials) {
        throw { code: "webauthn_unsupported", message: "当前浏览器不支持通行密钥（面容 ID）" };
      }
      var optRes = await apiJson(
        "POST",
        "/api/auth/register/options",
        {
          pair_ticket: pairTicket || undefined,
          bootstrap_token: bootstrapToken || undefined,
        },
        extraOpts
      );
      if (optRes.buildId) {
        if (await maybeTriggerBuildSelfUpdate(optRes.buildId)) return false;
      }
      if (!optRes.ok) {
        throw { code: optRes.json.error, message: optRes.json.message };
      }
      var opts = optRes.json;
      var pubKeyOpts = {
        challenge: b64UrlToBytes(opts.challenge),
        rp: opts.rp,
        user: {
          id: b64UrlToBytes(opts.user.id),
          name: opts.user.name,
          displayName: opts.user.displayName,
        },
        pubKeyCredParams: opts.pubKeyCredParams,
        timeout: opts.timeout || 120000,
        attestation: opts.attestation || "none",
        authenticatorSelection: opts.authenticatorSelection || {
          authenticatorAttachment: "platform",
          residentKey: "required",
          userVerification: "required",
        },
        excludeCredentials: (opts.excludeCredentials || []).map(function (c) {
          return { type: c.type, id: b64UrlToBytes(c.id) };
        }),
      };

      var cred = await navigator.credentials.create({ publicKey: pubKeyOpts });
      if (!cred || !cred.response) {
        throw { code: "NotAllowedError", message: "未获得面容 ID 凭据" };
      }
      var transports =
        typeof cred.response.getTransports === "function" ? cred.response.getTransports() : ["internal"];
      var verRes = await apiJson(
        "POST",
        "/api/auth/register/verify",
        {
          clientDataJSON: bytesToB64Url(cred.response.clientDataJSON),
          attestationObject: bytesToB64Url(cred.response.attestationObject),
          transports: transports,
        },
        extraOpts
      );
      if (!verRes.ok) {
        throw { code: verRes.json.error, message: verRes.json.message };
      }
      return true;
    }

    async function performInlineFaceIdLogin(preloadedOpts, extraOpts) {
      if (!root.PublicKeyCredential || !navigator.credentials) {
        throw { code: "webauthn_unsupported", message: "当前浏览器不支持通行密钥" };
      }
      var optsData = preloadedOpts;
      if (!optsData) {
        var optRes = await apiJson("POST", "/api/auth/login/options", {}, extraOpts);
        if (!optRes.ok) {
          throw { code: optRes.json.error, message: optRes.json.message };
        }
        optsData = optRes.json;
      }
      var getOpts = {
        challenge: b64UrlToBytes(optsData.challenge),
        rpId: optsData.rpId,
        timeout: optsData.timeout || 120000,
        userVerification: "required",
        allowCredentials: (optsData.allowCredentials || []).map(function (c) {
          return {
            type: c.type,
            id: b64UrlToBytes(c.id),
            transports: c.transports || undefined,
          };
        }),
      };
      var assertion = await navigator.credentials.get({ publicKey: getOpts });
      if (!assertion || !assertion.response) {
        throw { code: "NotAllowedError", message: "未完成验证" };
      }
      var verRes = await apiJson(
        "POST",
        "/api/auth/login/verify",
        {
          credentialId: bytesToB64Url(assertion.rawId),
          clientDataJSON: bytesToB64Url(assertion.response.clientDataJSON),
          authenticatorData: bytesToB64Url(assertion.response.authenticatorData),
          signature: bytesToB64Url(assertion.response.signature),
        },
        extraOpts
      );
      if (!verRes.ok) {
        throw { code: verRes.json.error, message: verRes.json.message };
      }
      return verRes.json;
    }

    function performFaceIdLogin(btn, opts) {
      var isAuto = Boolean(opts && opts.auto);
      // Never run two credentials.get calls at once; a tap during a pending automatic one must not break it.
      if (faceIdInFlight) {
        if (isAuto || !faceIdInFlight.auto || !faceIdInFlight.abortController) {
          return faceIdInFlight.promise;
        }
        // The system sheet covers this button, so a tap means the automatic call is stuck without a sheet:
        // end it first, then start again from the tap.
        faceIdInFlight.abortController.abort();
        return faceIdInFlight.promise.then(function () {
          return locked && !revoked ? performFaceIdLogin(btn, { auto: false }) : undefined;
        });
      }
      if (isAuto) {
        if (
          document.hidden ||
          !locked ||
          activeGateMode !== "locked" ||
          revoked ||
          manualLockSuppressAuto ||
          autoFaceIdDoneForVisibleCycle
        ) {
          return Promise.resolve();
        }
        autoFaceIdDoneForVisibleCycle = true;
      }
      clearAutoFaceIdFocusWaiter();
      if (!isAuto) {
        setGateError("");
      }
      if (btn) {
        if (!isAuto) {
          btn.disabled = true;
        }
        btn.textContent = "等待面容 ID…";
      }

      var ac = typeof root.AbortController === "function" ? new root.AbortController() : null;
      var run = { auto: isAuto, abortController: ac, promise: null };
      faceIdInFlight = run;

      run.promise = (async function () {
        try {
          if (!root.PublicKeyCredential || !navigator.credentials) {
            throw { code: "webauthn_unsupported", message: "当前浏览器不支持通行密钥" };
          }
          var optsData = preloadedLoginOptions;
          preloadedLoginOptions = null;
          if (!optsData) {
            var optRes = await apiJson(
              "POST",
              "/api/auth/login/options",
              {},
              ac ? { signal: ac.signal } : undefined
            );
            if (isAuto && ((ac && ac.signal && ac.signal.aborted) || document.hidden || activeGateMode !== "locked")) {
              return;
            }
            if (optRes.buildId) {
              if (await maybeTriggerBuildSelfUpdate(optRes.buildId)) return;
            }
            if (!optRes.ok) {
              throw { code: optRes.json.error, message: optRes.json.message };
            }
            optsData = optRes.json;
          }
          var getOpts = {
            challenge: b64UrlToBytes(optsData.challenge),
            rpId: optsData.rpId,
            timeout: optsData.timeout || 120000,
            userVerification: "required",
            allowCredentials: (optsData.allowCredentials || []).map(function (c) {
              return {
                type: c.type,
                id: b64UrlToBytes(c.id),
                transports: c.transports || undefined,
              };
            }),
          };
          var credReq = ac ? { publicKey: getOpts, signal: ac.signal } : { publicKey: getOpts };
          var assertion = await navigator.credentials.get(credReq);
          if (isAuto && ((ac && ac.signal && ac.signal.aborted) || document.hidden || activeGateMode !== "locked")) {
            return;
          }
          if (!assertion || !assertion.response) {
            throw { code: "NotAllowedError", message: "未完成验证" };
          }
          var verifyBody = {
            credentialId: bytesToB64Url(assertion.rawId),
            clientDataJSON: bytesToB64Url(assertion.response.clientDataJSON),
            authenticatorData: bytesToB64Url(assertion.response.authenticatorData),
            signature: bytesToB64Url(assertion.response.signature),
          };
          if (pendingOpenIntent && pendingOpenIntent.convKey && peer) {
            // Reset stale clock on long-lived pages re-verifying after lock so timing reflects this open.
            if (!pendingOpenIntent.fromColdBoot || nowPerfMs() - pendingOpenIntent.startedAtMs > 120000) {
              pendingOpenIntent.startedAtMs = nowPerfMs();
              if (!pendingOpenIntent.fromColdBoot && pendingOpenIntent.trigger !== "tap") {
                pendingOpenIntent.trigger = "tap";
              }
            }
            verifyBody.open_conv_key = pendingOpenIntent.convKey;
            verifyBody.device_id = peer.session.deviceId;
            var knownIdx = convKeyIndex[pendingOpenIntent.convKey];
            if (knownIdx) {
              if (knownIdx.page_key) verifyBody.known_page_key = knownIdx.page_key;
              if (typeof knownIdx.as_of_rev === "number") verifyBody.known_as_of_rev = knownIdx.as_of_rev;
              if (knownIdx.page_tag) verifyBody.known_page_tag = knownIdx.page_tag;
            }
          }
          var verRes = await apiJson("POST", "/api/auth/login/verify", verifyBody);
          if (!verRes.ok) {
            throw { code: verRes.json.error, message: verRes.json.message };
          }
          locked = false;
          manualLockSuppressAuto = false;
          awaySinceMs = null;
          if (verRes.json && verRes.json.authenticated === true) {
            await finishAuthenticatedBoot(verRes.json, { buildIdHeader: verRes.buildId, fromFaceId: true });
          } else {
            await bootstrapFlow();
          }
        } catch (err) {
          if (!isAuto) {
            var code = (err && (err.code || err.name)) || "";
            setGateError(friendlyErrorMessage(code, err && err.message));
          }
        } finally {
          if (faceIdInFlight === run) {
            faceIdInFlight = null;
          }
          var curBtn = btn && btn.isConnected ? btn : document.getElementById("loa-btn-unlock");
          if (curBtn) {
            curBtn.disabled = false;
            curBtn.textContent = "使用面容 ID 解锁";
          }
        }
      })();

      return run.promise;
    }

    async function runPairingSubmit(rawCode, needsPasskey, btn) {
      setGateError("");
      if (!rawCode) {
        setGateError("请先扫描二维码或粘贴电脑生成的配对码。");
        return;
      }
      if (btn) {
        btn.disabled = true;
        btn.textContent = needsPasskey ? "正在验证面容 ID 并配对…" : "正在配对…";
      }
      try {
        var mod = await loadTransportModule();
        var qr = mod.parsePairingQr(rawCode);

        var pairGate = null;
        if (SITE_CFG.isSplitMode) {
          var qrOrigin = "";
          try {
            qrOrigin = new URL(qr.relay_url).origin;
          } catch (_e) {}
          if (qrOrigin !== SITE_CFG.apiOrigin) {
            throw {
              code: "api_origin_mismatch",
              message:
                "配对码中的中继地址（" +
                (qrOrigin || qr.relay_url) +
                "）与当前页面配置（" +
                SITE_CFG.apiOrigin +
                "）不一致，请检查电脑端服务器地址后重新生成配对码。",
            };
          }
          var pairSecretCopy = mod.fromBase64Url(qr.pair_secret);
          try {
            var gateInfo = await mod.deriveRelayGate(pairSecretCopy, qr.pair_id);
            pairGate = gateInfo.gateB64;
            mod.zeroize(gateInfo.gateBytes);
          } finally {
            mod.zeroize(pairSecretCopy);
          }
          var preSt = await apiJson("POST", "/api/auth/status", { login_options: true }, { gate: pairGate });
          if (preSt.status === 404) {
            throw {
              code: "gate_rejected",
              message: "连接或配对码未被中继接受（可能已过期）。请在电脑重新生成配对码后重试。",
            };
          }
          if (!preSt.ok) {
            throw { code: preSt.json.error, message: preSt.json.message };
          }
          if (!preSt.json.has_passkey) {
            var regOkSplit = await performPasskeyRegistration(qr.relay_pair_ticket, null, { gate: pairGate });
            if (!regOkSplit) return;
          } else if (!preSt.json.authenticated) {
            await performInlineFaceIdLogin(preSt.json.login_options || null, { gate: pairGate });
          }
        } else if (needsPasskey) {
          var regOk = await performPasskeyRegistration(qr.relay_pair_ticket, null);
          if (!regOk) return;
        }

        var label = /iPhone/i.test(navigator.userAgent || "")
          ? "iPhone"
          : /iPad/i.test(navigator.userAgent || "")
            ? "iPad"
            : "Mobile";
        var started = await mod.phoneStartPairing(qr, { deviceLabel: label });
        var finalGate = pairGate || started.relayGate || null;
        var initRes = await apiJson(
          "POST",
          "/api/pair/init",
          { pair_init: started.pairInit },
          SITE_CFG.isSplitMode ? { gate: finalGate } : undefined
        );
        if (initRes.status === 404) {
          throw {
            code: "gate_rejected",
            message: "配对请求未被中继接受（可能配对码已过期）。请重新生成配对码后重试。",
          };
        }
        if (!initRes.ok) {
          throw { code: initRes.json.error, message: initRes.json.message };
        }
        var session = await mod.phoneCompletePairing(
          started.pendingPhoneState,
          initRes.json.pair_confirm
        );

        // Clear any leftover local state from a previous pairing only after the new pairing succeeds.
        if (deviceRecord && db) {
          await idbClearAll(db).catch(function () {});
        }
        peer = new mod.TransportPeer(session);
        deviceRecord = {
          session: session,
          peerState: peer.exportState(),
          pairedAt: new Date().toISOString(),
          lastReceiptRelaySeq: 0,
          relayGate: finalGate,
        };
        if (SITE_CFG.isSplitMode && finalGate) {
          activeRelayGate = finalGate;
          writeCachedRelayGate(finalGate);
        }
        lastReceiptRelaySeq = 0;
        persistedReceiptRelaySeq = 0;
        locked = false;
        revoked = false;
        await idbPut(db, "kv", "active_device", deviceRecord);

        hideAuthGate();
        connectWebSocket();
      } catch (err) {
        var code = (err && (err.code || err.name)) || "";
        setGateError(friendlyErrorMessage(code, err && err.message));
      } finally {
        if (btn) {
          btn.disabled = false;
          btn.textContent = needsPasskey ? "面容 ID 验证并配对" : "确认配对";
        }
      }
    }

    // ---- Device Revocation Verification & Cleanup ----

    async function verifySignedRevocationForActivePeer(revObj) {
      if (!revObj || !peer || !transportMod || typeof transportMod.verifyRevocation !== "function") {
        return false;
      }
      if (
        revObj.machine_id !== peer.session.machineId ||
        revObj.store_id !== peer.session.storeId ||
        Number(revObj.pairing_gen) < Number(peer.session.pairingGen)
      ) {
        return false;
      }
      try {
        return await transportMod.verifyRevocation(peer.session.peerSignPubB64, revObj);
      } catch (_e) {
        return false;
      }
    }

    async function handleDeviceRevoked() {
      closeWs();
      peer = null;
      deviceRecord = null;
      activeRelayGate = null;
      writeCachedRelayGate(null);
      latestSnapshot = null;
      lastCommittedSnap = null;
      liveStateConfirmedForConn = false;
      latestManifest = null;
      convKeyToSessionKey = {};
      sessionKeyToConvKey = {};
      convKeyIndex = {};
      pendingOpenIntent = null;
      wsSentOpenConvSeq = 0;
      preloadedLoginOptions = null;
      fastBootActive = false;
      fastBootSettled = false;
      activeWatchedSessionKey = null;
      incomingQueue = [];
      lastReceiptRelaySeq = 0;
      persistedReceiptRelaySeq = 0;
      pushSubscribed = false;
      pushAutoSyncDoneThisLoad = false;
      if (root.LoaSnapshotModel && root.LoaSnapshotModel.viewState) {
        root.LoaSnapshotModel.viewState.clearSessionScoped();
      }
      if (db) {
        await idbClearAll(db).catch(function () {});
      }
      renderRevokedGate();
    }

    // ---- IndexedDB Cache & Offline State Helpers ----

    function getSupportedEncodings() {
      return typeof root.DecompressionStream === "function" ? ["gzip"] : [];
    }

    function schedulePersistPeerState() {
      if (!db || !peer || !deviceRecord || peerPersistScheduled) return;
      peerPersistScheduled = true;
      Promise.resolve().then(function () {
        peerPersistScheduled = false;
        if (!db || !peer || !deviceRecord) return;
        deviceRecord.peerState = peer.exportState();
        // NEVER store lastReceiptRelaySeq ahead of durable receipt persistence!
        deviceRecord.lastReceiptRelaySeq = persistedReceiptRelaySeq;
        void idbPut(db, "kv", "active_device", deviceRecord).catch(function () {});
      });
    }

    async function persistPeerState() {
      if (!db || !peer || !deviceRecord) return;
      deviceRecord.peerState = peer.exportState();
      deviceRecord.lastReceiptRelaySeq = persistedReceiptRelaySeq;
      await idbPut(db, "kv", "active_device", deviceRecord).catch(function () {});
    }

    /**
     * Item 5: Atomically commits receipt + outbox cleanup + receipt cursor in ONE IndexedDB transaction.
     * The cursor is NEVER stored ahead of the receipt itself.
     */
    function commitReceiptAtomically(rcpt, relaySeq) {
      receiptTxChain = receiptTxChain.then(function () {
        if (!db || !rcpt || !rcpt.reply_id) return;
        return new Promise(function (resolve) {
          try {
            var tx = db.transaction(["receipts", "outbox", "kv"], "readwrite");
            tx.objectStore("receipts").put(rcpt, rcpt.reply_id);
            tx.objectStore("outbox").delete(rcpt.reply_id);
            if (
              rcpt.state === "confirmed" ||
              rcpt.state === "cancelled" ||
              rcpt.state === "expired" ||
              rcpt.state === "rejected" ||
              rcpt.state === "unconfirmed"
            ) {
              tx.objectStore("outbox").delete("cancel:" + rcpt.reply_id);
            }
            var nextSeq =
              typeof relaySeq === "number" && relaySeq > persistedReceiptRelaySeq
                ? relaySeq
                : persistedReceiptRelaySeq;
            if (deviceRecord && peer) {
              var nextDev = Object.assign({}, deviceRecord, {
                peerState: peer.exportState(),
                lastReceiptRelaySeq: nextSeq,
              });
              tx.objectStore("kv").put(nextDev, "active_device");
              tx.oncomplete = function () {
                persistedReceiptRelaySeq = nextSeq;
                if (nextSeq > lastReceiptRelaySeq) lastReceiptRelaySeq = nextSeq;
                if (deviceRecord) {
                  deviceRecord.lastReceiptRelaySeq = persistedReceiptRelaySeq;
                  deviceRecord.peerState = nextDev.peerState;
                }
                resolve();
              };
            } else {
              tx.oncomplete = function () {
                persistedReceiptRelaySeq = nextSeq;
                if (nextSeq > lastReceiptRelaySeq) lastReceiptRelaySeq = nextSeq;
                resolve();
              };
            }
            tx.onerror = function () { resolve(); };
            tx.onabort = function () { resolve(); };
          } catch (_e) {
            resolve();
          }
        });
      });
      return receiptTxChain;
    }

    function commitReceiptCursorOnly(relaySeq) {
      if (typeof relaySeq !== "number" || relaySeq <= persistedReceiptRelaySeq) return;
      receiptTxChain = receiptTxChain.then(function () {
        if (!db || !deviceRecord || !peer || relaySeq <= persistedReceiptRelaySeq) return;
        return new Promise(function (resolve) {
          try {
            var tx = db.transaction(["kv"], "readwrite");
            var nextDev = Object.assign({}, deviceRecord, {
              peerState: peer.exportState(),
              lastReceiptRelaySeq: relaySeq,
            });
            tx.objectStore("kv").put(nextDev, "active_device");
            tx.oncomplete = function () {
              persistedReceiptRelaySeq = relaySeq;
              if (relaySeq > lastReceiptRelaySeq) lastReceiptRelaySeq = relaySeq;
              if (deviceRecord) {
                deviceRecord.lastReceiptRelaySeq = persistedReceiptRelaySeq;
                deviceRecord.peerState = nextDev.peerState;
              }
              resolve();
            };
            tx.onerror = function () { resolve(); };
            tx.onabort = function () { resolve(); };
          } catch (_e) {
            resolve();
          }
        });
      });
    }

    var convKeyBuildInFlight = false;
    function scheduleConvKeyCacheUpdate(snapshot) {
      if (!peer || !snapshot || !snapshot.sessions || convKeyBuildInFlight) return;
      var keys = Object.keys(snapshot.sessions);
      var missing = [];
      for (var i = 0; i < keys.length; i++) {
        if (!sessionKeyToConvKey[keys[i]]) missing.push(keys[i]);
      }
      if (missing.length === 0) {
        if (pendingOpenIntent) tryOpenPendingConvKey();
        return;
      }
      convKeyBuildInFlight = true;
      void (async function () {
        try {
          var activePeer = peer;
          for (var j = 0; j < missing.length; j++) {
            if (!activePeer || peer !== activePeer) return;
            var sk = missing[j];
            try {
              var ck = await activePeer.convKey(sk);
              updateConvKeyIndex(ck, sk, null);
              if (pendingOpenIntent && ck === pendingOpenIntent.convKey) {
                tryOpenPendingConvKey();
              }
            } catch (_e) {}
            // Yield periodically when hashing many sessions so UI stays responsive.
            if ((j & 15) === 15) {
              await new Promise(function (r) { setTimeout(r, 0); });
            }
          }
          if (pendingOpenIntent) tryOpenPendingConvKey();
        } finally {
          convKeyBuildInFlight = false;
        }
      })();
    }

    function clearOpenConvUrlParam() {
      try {
        var u = new URL(root.location.href);
        if (u.searchParams.has("openConvKey") || u.searchParams.has("tapId")) {
          u.searchParams.delete("openConvKey");
          u.searchParams.delete("tapId");
          root.history.replaceState(
            root.history.state || { loaBase: true },
            "",
            u.pathname + (u.search || "") + (u.hash || "")
          );
        }
      } catch (_e) {}
    }

    function openConversationImmediatelyWithPage(page, timingOpts) {
      if (!page || !page.session_key) return;
      var intent = pendingOpenIntent;
      pendingOpenIntent = null;
      wsSentOpenConvSeq = 0;
      clearOpenConvUrlParam();
      cancelInFlightNewestPageRequests(null);
      if (!latestSnapshot) {
        ctx.emit({
          type: "remote.live",
          online: pcOnline && wsOpen,
          live_synced: false,
          stale: false,
          built_at: null,
          machine_id: peer ? peer.session.machineId : "",
          store_id: peer ? peer.session.storeId : "",
          sessions: {},
          task_rounds: {},
        });
      }
      var tOpts = timingOpts || null;
      var startMs =
        tOpts && typeof tOpts.startedAtMs === "number"
          ? tOpts.startedAtMs
          : intent && typeof intent.startedAtMs === "number"
          ? intent.startedAtMs
          : nowPerfMs();
      var doOpen = function () {
        if (root.__LOA_UI__ && typeof root.__LOA_UI__.openConversation === "function") {
          root.__LOA_UI__.openConversation(page.session_key, { preloadedPage: page, skipRead: true });
          if (tOpts) {
            var paintedMs = nowPerfMs() - startMs;
            reportOpenTiming({
              source: tOpts.source,
              trigger: tOpts.trigger || (intent ? intent.trigger : "cold"),
              totalMs: paintedMs,
              localMs: tOpts.source === "local" ? paintedMs : tOpts.localMs,
              wsMs: tOpts.wsMs,
              pcReason: tOpts.pcReason,
            });
          }
        }
      };
      if (root.__LOA_UI__ && typeof root.__LOA_UI__.openConversation === "function") {
        doOpen();
      } else {
        setTimeout(doOpen, 0);
      }
    }

    function tryOpenPendingConvKey() {
      if (!pendingOpenIntent || !pendingOpenIntent.convKey) return;
      if (locked || activeGateMode) return;
      // Do not open locally while waiting for a server-pushed page from verify / WS open_conv_key!
      if (pendingOpenIntent.awaitingServerPush) return;
      if (fastBootActive && !wsOpen) return;
      var sk =
        convKeyToSessionKey[pendingOpenIntent.convKey] ||
        (convKeyIndex[pendingOpenIntent.convKey] && convKeyIndex[pendingOpenIntent.convKey].session_key) ||
        null;
      if (!sk) return;
      var intent = pendingOpenIntent;
      pendingOpenIntent = null;
      clearOpenConvUrlParam();
      if (root.__LOA_UI__ && typeof root.__LOA_UI__.openConversation === "function") {
        root.__LOA_UI__.openConversation(sk, {
          trigger: intent.trigger || "tap",
          startedAtMs: intent.startedAtMs,
        });
      }
    }

    function compareSnapCoords(a, b) {
      if (!a && !b) return 0;
      if (!a) return -1;
      if (!b) return 1;
      var ga = Number(a.pairingGen || 0);
      var gb = Number(b.pairingGen || 0);
      if (ga !== gb) return ga > gb ? 1 : -1;
      var ea = Number(a.streamEpoch || 0);
      var eb = Number(b.streamEpoch || 0);
      if (ea !== eb) return ea > eb ? 1 : -1;
      var ra = Number(a.rev || 0);
      var rb = Number(b.rev || 0);
      if (ra !== rb) return ra > rb ? 1 : -1;
      return 0;
    }

    function clearRecoveryProbeTimer() {
      if (recoveryProbeTimer) {
        clearTimeout(recoveryProbeTimer);
        recoveryProbeTimer = null;
      }
      recoveryInFlight = false;
    }

    function emitSnapshotToUiSync(snapshot, opts) {
      latestSnapshot = snapshot;
      var isOnline = Boolean(opts && "online" in opts ? opts.online : pcOnline && wsOpen);
      var isLiveSynced = Boolean(
        opts && "liveSynced" in opts ? opts.liveSynced : isOnline && liveStateConfirmedForConn
      );
      var mergedModel = mergeQuotaIntoScoreModel(snapshot.model, snapshot.health);
      var payload = root.LoaSnapshotModel
        ? root.LoaSnapshotModel.buildStatePayloadFromScore(mergedModel, snapshot.sessions)
        : { score: mergedModel };
      ctx.emit({ type: "state", payload: payload });
      ctx.emit({
        type: "remote.live",
        online: isOnline,
        live_synced: isLiveSynced,
        stale: Boolean(opts && opts.stale),
        built_at: snapshot.built_at || null,
        machine_id: snapshot.machine_id || "",
        store_id: snapshot.store_id || "",
        sessions: snapshot.sessions || {},
        task_rounds: snapshot.task_rounds || {},
      });
      if (pendingOpenIntent) {
        tryOpenPendingConvKey();
      }
      scheduleConvKeyCacheUpdate(snapshot);
      if (!hasEmittedFirstSnapshot) {
        hasEmittedFirstSnapshot = true;
      }
      schedulePostSnapshotPushCheck();
    }

    /**
     * Item 1: Single authoritative commit point for snapshots.
     * Never shows or stores a snapshot older than the last committed one for the same pairing/stream/epoch.
     */
    function commitSnapshotCandidate(cand) {
      if (!cand || !cand.snapshot || cand.snapshot.v !== 1) return false;
      var activeGen = peer && peer.session ? Number(peer.session.pairingGen || 0) : Number(cand.pairingGen || 0);
      if (cand.pairingGen && activeGen && Number(cand.pairingGen) !== activeGen) {
        return false;
      }
      if (lastCommittedSnap && compareSnapCoords(cand, lastCommittedSnap) < 0) {
        return false;
      }
      if (cand.isLive) {
        liveStateConfirmedForConn = true;
        clearRecoveryProbeTimer();
      }
      lastCommittedSnap = {
        pairingGen: Number(cand.pairingGen || activeGen || 0),
        streamEpoch: Number(cand.streamEpoch || 0),
        streamId: String(cand.streamId || cand.snapshot.stream_id || ""),
        rev: Number(cand.rev || cand.snapshot.rev || 0),
        snapshot: cand.snapshot,
      };
      emitSnapshotToUiSync(cand.snapshot, {
        online: pcOnline,
        liveSynced: pcOnline && liveStateConfirmedForConn,
        stale: false,
      });
      schedulePersistSnapshot(cand.snapshot, lastCommittedSnap);
      return true;
    }

    function schedulePersistSnapshot(snapshot, coord) {
      if (!db || !snapshot) return;
      var snapCoord = coord || lastCommittedSnap;
      var seq = ++snapshotPersistSeq;
      setTimeout(function () {
        if (!db || seq !== snapshotPersistSeq) return;
        if (lastCommittedSnap && snapCoord && compareSnapCoords(snapCoord, lastCommittedSnap) < 0) {
          return;
        }
        void idbPut(db, "snapshots", "latest", {
          snapshot: snapshot,
          pairingGen: snapCoord ? snapCoord.pairingGen : 0,
          streamEpoch: snapCoord ? snapCoord.streamEpoch : 0,
          streamId: snapCoord ? snapCoord.streamId : snapshot.stream_id || "",
          rev: snapCoord ? snapCoord.rev : snapshot.rev || 0,
          receivedAt: Date.now(),
        }).catch(function () {});
      }, 0);
    }

    function loadCachedSnapshotAndReceipts(opts) {
      if (!db) return Promise.resolve();
      var suppressAutoOpen = Boolean(opts && opts.suppressAutoOpen);
      return (async function () {
      var cachedQuota = await idbGet(db, "kv", "latest_quota").catch(function () { return null; });
      if (cachedQuota && cachedQuota.v === 1) {
        latestQuota = cachedQuota;
        ctx.emit({ type: "remote.quota", quota: cachedQuota });
      }
      var snapWrap = await idbGet(db, "snapshots", "latest").catch(function () { return null; });
      if (snapWrap && snapWrap.snapshot) {
        var cachedCoord = {
          pairingGen: Number(snapWrap.pairingGen || (peer && peer.session ? peer.session.pairingGen : 0)),
          streamEpoch: Number(snapWrap.streamEpoch || 0),
          streamId: String(snapWrap.streamId || snapWrap.snapshot.stream_id || ""),
          rev: Number(snapWrap.rev || snapWrap.snapshot.rev || 0),
          snapshot: snapWrap.snapshot,
          isLive: false,
        };
        if (!lastCommittedSnap || compareSnapCoords(cachedCoord, lastCommittedSnap) >= 0) {
          lastCommittedSnap = cachedCoord;
          var savedIntent = suppressAutoOpen ? pendingOpenIntent : null;
          if (suppressAutoOpen) pendingOpenIntent = null;
          emitSnapshotToUiSync(snapWrap.snapshot, { online: pcOnline && wsOpen, liveSynced: false, stale: false });
          if (suppressAutoOpen && savedIntent && !pendingOpenIntent && savedIntent.seq === openOpSeq) {
            pendingOpenIntent = savedIntent;
          }
        }
      }
      var allReceipts = await idbGetAll(db, "receipts").catch(function () { return []; });
      // Item 9: Load all unresolved/unconfirmed receipts plus at most the 50 most recent terminal receipts.
      var unresolved = [];
      var terminal = [];
      for (var i = 0; i < allReceipts.length; i++) {
        var r = allReceipts[i];
        if (!r || !r.reply_id) continue;
        if (
          r.state === "accepted" ||
          r.state === "held" ||
          r.state === "dispatch_committed" ||
          r.state === "unconfirmed"
        ) {
          unresolved.push(r);
        } else {
          terminal.push(r);
        }
      }
      terminal.sort(function (a, b) {
        return String(a.updated_at || "").localeCompare(String(b.updated_at || ""));
      });
      var toEmit = terminal.slice(-50).concat(unresolved);
      for (var j = 0; j < toEmit.length; j++) {
        ctx.emit({ type: "remote.receipt", receipt: toEmit[j] });
      }
      })();
    }

    function mergeConversationPagesKeepOlder(prevPage, nextPage, cursorKey) {
      if (!prevPage || prevPage.transcript_epoch !== nextPage.transcript_epoch) {
        return nextPage;
      }
      var byId = {};
      var turns = [];
      var prevTurns = Array.isArray(prevPage.turns) ? prevPage.turns : [];
      var nextTurns = Array.isArray(nextPage.turns) ? nextPage.turns : [];
      for (var i = 0; i < prevTurns.length; i++) {
        var pt = prevTurns[i];
        if (!pt || !pt.item_id) continue;
        byId[pt.item_id] = turns.length;
        turns.push(pt);
      }
      for (var j = 0; j < nextTurns.length; j++) {
        var nt = nextTurns[j];
        if (!nt || !nt.item_id) continue;
        if (nt.item_id in byId) {
          var cur = turns[byId[nt.item_id]];
          if (Number(nt.rev || 0) >= Number(cur.rev || 0)) {
            turns[byId[nt.item_id]] = nt;
          }
        } else {
          byId[nt.item_id] = turns.length;
          turns.push(nt);
        }
      }
      turns.sort(function (a, b) { return (a.turn || 0) - (b.turn || 0); });

      var cmdById = {};
      var cmds = [];
      var prevCmds = Array.isArray(prevPage.commands) ? prevPage.commands : [];
      var nextCmds = Array.isArray(nextPage.commands) ? nextPage.commands : [];
      for (var ci = 0; ci < prevCmds.length; ci++) {
        var pc = prevCmds[ci];
        if (pc && pc.item_id) {
          cmdById[pc.item_id] = cmds.length;
          cmds.push(pc);
        }
      }
      for (var cj = 0; cj < nextCmds.length; cj++) {
        var nc = nextCmds[cj];
        if (nc && nc.item_id) {
          if (nc.item_id in cmdById) cmds[cmdById[nc.item_id]] = nc;
          else {
            cmdById[nc.item_id] = cmds.length;
            cmds.push(nc);
          }
        }
      }
      cmds.sort(function (a, b) {
        if ((a.after_turn || 0) !== (b.after_turn || 0)) return (a.after_turn || 0) - (b.after_turn || 0);
        return (a.seq || 0) - (b.seq || 0);
      });

      var missingSet = {};
      var prevM = Array.isArray(prevPage.missing_turns) ? prevPage.missing_turns : [];
      var nextM = Array.isArray(nextPage.missing_turns) ? nextPage.missing_turns : [];
      for (var mi = 0; mi < prevM.length; mi++) missingSet[Number(prevM[mi])] = true;
      for (var mj = 0; mj < nextM.length; mj++) missingSet[Number(nextM[mj])] = true;
      var mergedMissing = Object.keys(missingSet).map(Number).sort(function (a, b) { return a - b; });

      var prevMin = prevTurns.length > 0 ? Number(prevTurns[0].turn || 0) : Infinity;
      var nextMin = nextTurns.length > 0 ? Number(nextTurns[0].turn || 0) : Infinity;
      var mergedMin = turns.length > 0 ? Number(turns[0].turn || 0) : 0;
      var olderCursor = null;
      if (mergedMin === 1) {
        olderCursor = null;
      } else if (cursorKey && cursorKey !== "latest") {
        olderCursor = nextMin <= prevMin ? nextPage.older_cursor || null : prevPage.older_cursor || null;
      } else {
        olderCursor = prevMin < nextMin ? prevPage.older_cursor || null : nextPage.older_cursor || null;
      }

      var maxTurn = turns.length > 0 ? Number(turns[turns.length - 1].turn || 0) : 0;
      var mergedTotal = Math.max(
        Number(prevPage.total_turns || 0),
        Number(nextPage.total_turns || 0),
        maxTurn
      );
      var out = Object.assign({}, nextPage, {
        as_of_rev: Math.max(Number(prevPage.as_of_rev || 0), Number(nextPage.as_of_rev || 0)),
        total_turns: mergedTotal > 0 ? mergedTotal : nextPage.total_turns,
        turns: turns,
        older_cursor: olderCursor,
        missing_turns: mergedMissing,
        earlier_history_missing: Boolean(prevPage.earlier_history_missing || nextPage.earlier_history_missing),
      });
      if (cmds.length > 0) out.commands = cmds;
      else delete out.commands;
      return out;
    }

    async function saveCachedPage(page, cursorKey, relayMetaOpt) {
      if (!db || !page || !page.session_key) return;
      var isLatest = !cursorKey || cursorKey === "latest";
      var rec = (await idbGet(db, "conversations", page.session_key).catch(function () { return null; })) || {
        session_key: page.session_key,
        transcript_epoch: page.transcript_epoch,
        pages: {},
        relayMeta: null,
        updatedAt: Date.now(),
      };
      if (rec.transcript_epoch !== page.transcript_epoch) {
        rec.transcript_epoch = page.transcript_epoch;
        rec.pages = {};
        rec.relayMeta = null;
      }
      // Never throw away turns already in IndexedDB because the incoming newest page is shorter!
      if (isLatest) {
        rec.pages.latest = mergeConversationPagesKeepOlder(rec.pages.latest, page, "latest");
        if (relayMetaOpt) {
          rec.relayMeta = {
            page_key: relayMetaOpt.page_key || (rec.relayMeta && rec.relayMeta.page_key) || null,
            as_of_rev: Math.max(
              Number((rec.relayMeta && rec.relayMeta.as_of_rev) || 0),
              Number(relayMetaOpt.as_of_rev || page.as_of_rev || 0)
            ),
            page_tag: relayMetaOpt.page_tag || (rec.relayMeta && rec.relayMeta.page_tag) || null,
          };
          var ckKnown = relayMetaOpt.conv_key || sessionKeyToConvKey[page.session_key] || null;
          if (ckKnown) {
            updateConvKeyIndex(ckKnown, page.session_key, rec.relayMeta);
          }
        }
      } else {
        rec.pages[cursorKey] = page;
        if (rec.pages.latest) {
          rec.pages.latest = mergeConversationPagesKeepOlder(rec.pages.latest, page, cursorKey);
        }
      }
      rec.updatedAt = Date.now();
      await idbPut(db, "conversations", page.session_key, rec).catch(function () {});
    }

    async function mergeUpdateIntoCachedPage(update) {
      if (!db || !update || !update.session_key) return;
      var rec = await idbGet(db, "conversations", update.session_key).catch(function () { return null; });
      if (!rec || rec.transcript_epoch !== update.transcript_epoch || !rec.pages || !rec.pages.latest) {
        return;
      }
      var latestPage = rec.pages.latest;
      var byId = {};
      var list = Array.isArray(latestPage.turns) ? latestPage.turns.slice() : [];
      for (var i = 0; i < list.length; i++) byId[list[i].item_id] = i;
      var incoming = Array.isArray(update.turns) ? update.turns : [];
      for (var j = 0; j < incoming.length; j++) {
        var t = incoming[j];
        if (t.item_id in byId) {
          var prev = list[byId[t.item_id]];
          if ((t.rev || 0) >= (prev.rev || 0)) {
            list[byId[t.item_id]] = t;
          }
        } else {
          byId[t.item_id] = list.length;
          list.push(t);
        }
      }
      list.sort(function (a, b) { return (a.turn || 0) - (b.turn || 0); });
      latestPage.turns = list;
      latestPage.as_of_rev = Math.max(latestPage.as_of_rev || 0, update.as_of_rev || 0);
      if (typeof update.total_turns === "number") {
        latestPage.total_turns = Math.max(Number(latestPage.total_turns || 0), update.total_turns);
      }
      rec.updatedAt = Date.now();
      await idbPut(db, "conversations", update.session_key, rec).catch(function () {});
    }

    async function getCachedConversationEntry(sessionKey, transcriptEpoch, beforeCursor) {
      if (!db) return { page: null, relayMeta: null };
      var rec = await idbGet(db, "conversations", sessionKey).catch(function () { return null; });
      if (!rec || !rec.pages) return { page: null, relayMeta: null };
      if (transcriptEpoch && rec.transcript_epoch !== transcriptEpoch) return { page: null, relayMeta: null };
      var key = beforeCursor || "latest";
      return {
        page: rec.pages[key] || null,
        relayMeta: rec.relayMeta || null,
        transcriptEpoch: rec.transcript_epoch || null,
      };
    }

    async function getCachedPage(sessionKey, transcriptEpoch, beforeCursor) {
      var res = await getCachedConversationEntry(sessionKey, transcriptEpoch, beforeCursor);
      return res.page;
    }

    // ---- WebSocket Lifecycle & Messaging ----

    function closeWs() {
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      clearRecoveryProbeTimer();
      wsOpen = false;
      liveStateConfirmedForConn = false;
      incomingQueue = [];
      if (ws) {
        var old = ws;
        ws = null;
        try {
          old.onopen = null;
          old.onmessage = null;
          old.onclose = null;
          old.onerror = null;
          old.close(1000, "client_close");
        } catch (_e) {}
      }
    }

    function sendWsJson(obj) {
      if (!ws || ws.readyState !== 1) return false;
      var txt = JSON.stringify(obj);
      bytesSent += txt.length;
      ws.send(txt);
      return true;
    }

    function scheduleReconnect() {
      // Item 8: Do not auto-reconnect while page is hidden in background.
      if (locked || revoked || !peer || reconnectTimer || document.hidden) return;
      var delay = Math.min(MAX_RECONNECT_MS, 1000 * Math.pow(2, Math.min(reconnectAttempts, 5)));
      reconnectAttempts += 1;
      reconnectTimer = setTimeout(function () {
        reconnectTimer = null;
        if (!locked && !revoked && peer && !document.hidden) {
          connectWebSocket();
        }
      }, delay);
    }

    function connectWebSocket(opts) {
      if (!peer || locked || revoked) return;
      var isFastBoot = Boolean(opts && opts.fastBoot);
      closeWs();
      var wsBase = SITE_CFG.wsOrigin || ((root.location.protocol === "https:" ? "wss:" : "ws:") + "//" + root.location.host);
      var url =
        wsBase +
        "/ws/phone?device_id=" +
        encodeURIComponent(peer.session.deviceId);
      wsSentOpenConvSeq = 0;
      if (pendingOpenIntent && pendingOpenIntent.convKey) {
        wsSentOpenConvSeq = pendingOpenIntent.seq;
        pendingOpenIntent.awaitingServerPush = true;
        url += "&open_conv_key=" + encodeURIComponent(pendingOpenIntent.convKey);
        var idxHint = convKeyIndex[pendingOpenIntent.convKey];
        if (idxHint) {
          if (idxHint.page_key) url += "&known_page_key=" + encodeURIComponent(idxHint.page_key);
          if (typeof idxHint.as_of_rev === "number") url += "&known_as_of_rev=" + encodeURIComponent(String(idxHint.as_of_rev));
          if (idxHint.page_tag) url += "&known_page_tag=" + encodeURIComponent(idxHint.page_tag);
        }
      }

      var sock = new WebSocket(url);
      ws = sock;

      sock.onopen = function () {
        if (ws !== sock) return;
        wsOpen = true;
        wsConnectedAtMs = nowPerfMs();
        reconnectAttempts = 0;
        if (!fastBootActive) {
          updateStatusBar();
        }
      };

      sock.onmessage = function (ev) {
        if (ws !== sock) return;
        var raw = typeof ev.data === "string" ? ev.data : "";
        bytesReceived += raw.length;
        var msg;
        try {
          msg = JSON.parse(raw);
        } catch (_e) {
          return;
        }
        // P0 preemption: receipts, revocations, and tapped/requested conversation pages run ahead of waiting snapshots.
        var envType = msg && msg.type === "envelope" && msg.envelope && msg.envelope.hdr ? msg.envelope.hdr.type : null;
        if (
          envType === "receipt" ||
          envType === "revoke" ||
          msg.type === "device_revoked" ||
          msg.type === "open_conv_unchanged" ||
          msg.type === "open_conv_miss" ||
          msg.type === "cache_unchanged" ||
          (envType === "conversation_page" && msg.open_conv_key)
        ) {
          if (incomingQueue.length > 0 && incomingQueue[0] && incomingQueue[0].type === "relay_ready") {
            incomingQueue.splice(1, 0, msg);
          } else {
            incomingQueue.unshift(msg);
          }
        } else {
          incomingQueue.push(msg);
        }
        if (!incomingDraining) {
          void drainIncomingQueue();
        }
      };

      sock.onclose = function (ev) {
        if (ws !== sock) return;
        ws = null;
        wsOpen = false;
        // This connection can no longer deliver the tapped page: let the copy on the phone open.
        if (pendingOpenIntent) pendingOpenIntent.awaitingServerPush = false;
        // During parallel fast-boot, a rejected/closed WS before relay_ready defers to the in-flight /api/auth/status call!
        if (isFastBoot && fastBootActive) {
          fastBootActive = false;
          return;
        }
        if (ev.code === 4403) {
          // Verify signed revocation via /api/auth/status before wiping local offline data.
          void apiJson("GET", "/api/auth/status")
            .then(async function (res) {
              if (res && res.status === 404) {
                renderConnectionNotAcceptedGate("rejected");
                return;
              }
              var revRec = res && res.json ? res.json.latest_revocation : null;
              if (await verifySignedRevocationForActivePeer(revRec)) {
                await handleDeviceRevoked();
              } else {
                renderConnectionNotAcceptedGate("rejected");
              }
            })
            .catch(function () {
              renderConnectionNotAcceptedGate("network");
            });
          return;
        }
        if (ev.code === 4401) {
          renderLockGate("离开或闲置超过 5 分钟，会话已自动锁定。请使用面容 ID 重新解锁。", { auto: true });
          return;
        }
        if (latestSnapshot) {
          emitSnapshotToUiSync(latestSnapshot, { online: false, stale: false });
        }
        tryOpenPendingConvKey();
        updateStatusBar();
        scheduleReconnect();
      };

      sock.onerror = function () {
        // Close event follows and handles reconnect.
      };
    }

    async function flushOutboxCancelFirst() {
      if (!db || !peer || !wsOpen) return;
      var all = await idbGetAll(db, "outbox").catch(function () { return []; });
      if (all.length === 0) return;
      all.sort(function (a, b) {
        var pa = a.operation && a.operation.action === "cancel_reply" ? 0 : 1;
        var pb = b.operation && b.operation.action === "cancel_reply" ? 0 : 1;
        if (pa !== pb) return pa - pb;
        return (a.createdAt || 0) - (b.createdAt || 0);
      });
      for (var i = 0; i < all.length; i++) {
        var entry = all[i];
        if (!entry || !entry.operation || !wsOpen) continue;
        try {
          var envs = await peer.seal("operation", entry.operation);
          await persistPeerState();
          for (var j = 0; j < envs.length; j++) {
            sendWsJson({ type: "envelope", envelope: envs[j] });
          }
        } catch (_e) {}
      }
    }

    function findNewerQueuedSnapshotIndex(curMsg) {
      if (
        !curMsg ||
        curMsg.type !== "envelope" ||
        !curMsg.envelope ||
        !curMsg.envelope.hdr ||
        curMsg.envelope.hdr.type !== "snapshot" ||
        curMsg.envelope.hdr.chunk
      ) {
        return -1;
      }
      var curHdr = curMsg.envelope.hdr;
      var curEpoch = Number(curHdr.stream_epoch || 0);
      var curRev = Number((curHdr.meta && curHdr.meta.snapshot_rev) || 0);
      var newerIdx = -1;
      for (var i = 0; i < incomingQueue.length; i++) {
        var cand = incomingQueue[i];
        if (
          !cand ||
          cand.type !== "envelope" ||
          !cand.envelope ||
          !cand.envelope.hdr ||
          cand.envelope.hdr.type !== "snapshot" ||
          cand.envelope.hdr.chunk
        ) {
          continue;
        }
        var ch = cand.envelope.hdr;
        if (ch.pairing_gen !== curHdr.pairing_gen) continue;
        var ce = Number(ch.stream_epoch || 0);
        var cr = Number((ch.meta && ch.meta.snapshot_rev) || 0);
        if (ce > curEpoch || (ce === curEpoch && cr > curRev)) {
          newerIdx = i;
          curEpoch = ce;
          curRev = cr;
        }
      }
      return newerIdx;
    }

    function hasPendingSnapshotInQueue() {
      for (var i = 0; i < incomingQueue.length; i++) {
        var m = incomingQueue[i];
        if (m && m.type === "envelope" && m.envelope && m.envelope.hdr && m.envelope.hdr.type === "snapshot") {
          return true;
        }
      }
      return false;
    }

    async function drainIncomingQueue() {
      if (incomingDraining) return;
      incomingDraining = true;
      var bestPendingSnap = null;
      try {
        while (incomingQueue.length > 0) {
          var msg = incomingQueue.shift();
          // Skip superseded unchunked snapshots before decrypting so a busy phone applies only the newest.
          if (findNewerQueuedSnapshotIndex(msg) >= 0) {
            continue;
          }
          var result = await handleRelayWsMessage(msg);
          if (result && result.__snapshotCandidate) {
            var cand = result.__snapshotCandidate;
            if (
              !bestPendingSnap ||
              compareSnapCoords(cand, bestPendingSnap) > 0 ||
              (compareSnapCoords(cand, bestPendingSnap) === 0 && cand.isLive && !bestPendingSnap.isLive)
            ) {
              bestPendingSnap = cand;
            }
            if (!hasPendingSnapshotInQueue()) {
              commitSnapshotCandidate(bestPendingSnap);
              bestPendingSnap = null;
            }
          }
        }
        if (bestPendingSnap) {
          commitSnapshotCandidate(bestPendingSnap);
          bestPendingSnap = null;
        }
      } finally {
        incomingDraining = false;
        if (incomingQueue.length > 0) {
          void drainIncomingQueue();
        }
      }
    }

    async function handleRelayWsMessage(msg) {
      if (!msg || typeof msg !== "object") return;

      if (msg.type === "relay_ready") {
        if (msg.build_id) {
          if (await maybeTriggerBuildSelfUpdate(msg.build_id)) return;
        }
        if (typeof msg.idle_lock_ms === "number" && msg.idle_lock_ms >= 1000) {
          idleLockMs = msg.idle_lock_ms;
        }
        pcOnline = Boolean(msg.pc_online);
        relaySupportsRouteMap = Boolean(msg.capabilities && msg.capabilities.route_map === true);
        relaySupportsRouteMapAssets = Boolean(msg.capabilities && msg.capabilities.route_map_assets === true);
        relaySupportsRelayFirst = Boolean(msg.capabilities && msg.capabilities.relay_first_pages === true);
        if (typeof msg.push_subscribed === "boolean") {
          pushSubscribed = msg.push_subscribed;
          syncPushPromptBar();
          if (hasEmittedFirstSnapshot && !pushAutoSyncDoneThisLoad) {
            schedulePostSnapshotPushCheck();
          }
        }
        // Fast-boot succeeded directly via WebSocket: relay confirmed session is unlocked & paired!
        if (fastBootActive) {
          fastBootActive = false;
          fastBootSettled = true;
          locked = false;
          hideAuthGate({ skipAutoOpen: true });
          void loadCachedSnapshotAndReceipts({ suppressAutoOpen: Boolean(pendingOpenIntent) });
          scheduleSplitPageBuildCheck();
        }
        // If relay will NOT push open_conv_key (old relay or WS lacked query param), open locally once now.
        if (
          pendingOpenIntent &&
          !(relaySupportsRelayFirst && wsSentOpenConvSeq === pendingOpenIntent.seq)
        ) {
          pendingOpenIntent.awaitingServerPush = false;
          tryOpenPendingConvKey();
        }
        if (pendingOpenTimings.length > 0) {
          var toFlush = pendingOpenTimings.slice();
          pendingOpenTimings = [];
          for (var ti = 0; ti < toFlush.length; ti++) {
            sendWsJson(toFlush[ti]);
          }
        }
        // Item 3: Cached snapshot is readable, but sending waits until first authenticated live state on THIS connection!
        liveStateConfirmedForConn = false;
        updateStatusBar();
        if (latestSnapshot) {
          emitSnapshotToUiSync(latestSnapshot, { online: pcOnline, liveSynced: false, stale: false });
        }
        if (peer) {
          var encs = getSupportedEncodings();
          var feats = ROUTE_MAP_FEATURES.slice();
          // Item 4: Announce phone gzip + route_map capabilities both to relay and inside signed E2E hello.
          sendWsJson({ type: "client_capabilities", capabilities: { encodings: encs, features: feats } });
          var helloEnvs = await peer.seal(
            "hello",
            peer.buildHelloPayload({
              lastReceiptRelaySeq: persistedReceiptRelaySeq,
              encodings: encs,
              features: feats,
            })
          );
          schedulePersistPeerState();
          for (var hi = 0; hi < helloEnvs.length; hi++) {
            sendWsJson({ type: "envelope", envelope: helloEnvs[hi] });
          }
          if (activeWatchedSessionKey && !document.hidden) {
            void sendWatchSessionToRelay(activeWatchedSessionKey);
          }
          if (lastPushSubKeys) {
            void syncPushKeysToPc(lastPushSubKeys);
          }
          sendWsJson({
            type: "receipt_sync_request",
            since_relay_seq: persistedReceiptRelaySeq,
            limit: 200,
          });
          await flushOutboxCancelFirst();
        }
        if (!pcOnline) {
          clearRecoveryProbeTimer();
        }
        return;
      }

      if (msg.type === "presence_ack") {
        pcOnline = Boolean(msg.pc_online);
        if (!pcOnline) {
          liveStateConfirmedForConn = false;
          clearRecoveryProbeTimer();
          if (latestSnapshot) {
            emitSnapshotToUiSync(latestSnapshot, { online: false, liveSynced: false, stale: false });
          }
        }
        if (typeof msg.latest_receipt_relay_seq === "number" && msg.latest_receipt_relay_seq > persistedReceiptRelaySeq) {
          sendWsJson({
            type: "receipt_sync_request",
            since_relay_seq: persistedReceiptRelaySeq,
            limit: 200,
          });
        }
        updateStatusBar();
        return;
      }

      if (msg.type === "pc_status") {
        var wasOnline = pcOnline;
        pcOnline = Boolean(msg.online);
        if (!pcOnline) {
          liveStateConfirmedForConn = false;
          clearRecoveryProbeTimer();
        } else if (!wasOnline) {
          // Item 3: Wait for first authenticated live state before enabling send.
          liveStateConfirmedForConn = false;
        }
        updateStatusBar();
        if (latestSnapshot) {
          emitSnapshotToUiSync(latestSnapshot, {
            online: pcOnline,
            liveSynced: pcOnline && liveStateConfirmedForConn,
            stale: false,
          });
        }
        return;
      }

      if (msg.type === "device_revoked") {
        if (await verifySignedRevocationForActivePeer(msg.revocation)) {
          await handleDeviceRevoked();
        }
        return;
      }

      if (msg.type === "op_stored") {
        return;
      }

      if (msg.type === "receipt_sync_done") {
        if (typeof msg.latest_relay_seq === "number" && msg.latest_relay_seq > persistedReceiptRelaySeq) {
          commitReceiptCursorOnly(msg.latest_relay_seq);
        }
        if (msg.has_more === true && msg.count > 0 && wsOpen) {
          sendWsJson({
            type: "receipt_sync_request",
            since_relay_seq: Number(msg.latest_relay_seq || persistedReceiptRelaySeq),
            limit: 200,
          });
        }
        return;
      }

      if (msg.type === "open_conv_unchanged") {
        var uIntent = pendingOpenIntent;
        if (!uIntent || (wsSentOpenConvSeq && uIntent.seq !== wsSentOpenConvSeq)) {
          return;
        }
        var uCk = msg.conv_key || uIntent.convKey;
        if (uCk !== uIntent.convKey) return;
        var uIdx = uCk ? convKeyIndex[uCk] : null;
        if (uIdx && uIdx.session_key) {
          var uLocal = await getCachedPage(uIdx.session_key, null, null);
          if (uLocal && pendingOpenIntent === uIntent) {
            openConversationImmediatelyWithPage(uLocal, {
              source: "local",
              trigger: uIntent.trigger || "cold",
              startedAtMs: uIntent.startedAtMs,
              wsMs: wsConnectedAtMs != null ? wsConnectedAtMs - uIntent.startedAtMs : null,
            });
            return;
          }
        }
        // Local IDB copy missing despite unchanged hint -> fall back to normal open once.
        if (pendingOpenIntent === uIntent) {
          uIntent.awaitingServerPush = false;
          tryOpenPendingConvKey();
        }
        return;
      }

      if (msg.type === "open_conv_miss") {
        var mIntent = pendingOpenIntent;
        if (!mIntent || (wsSentOpenConvSeq && mIntent.seq !== wsSentOpenConvSeq)) {
          return;
        }
        var mCk = msg.conv_key || mIntent.convKey;
        if (mCk !== mIntent.convKey) return;
        mIntent.awaitingServerPush = false;
        var mSk =
          convKeyToSessionKey[mCk] ||
          (convKeyIndex[mCk] && convKeyIndex[mCk].session_key) ||
          null;
        if (mSk && root.__LOA_UI__ && typeof root.__LOA_UI__.openConversation === "function") {
          pendingOpenIntent = null;
          wsSentOpenConvSeq = 0;
          clearOpenConvUrlParam();
          root.__LOA_UI__.openConversation(mSk, {
            trigger: mIntent.trigger || "cold",
            startedAtMs: mIntent.startedAtMs,
          });
        }
        return;
      }

      if (msg.type === "cache_unchanged") {
        var uReqId = msg.request_id;
        var uPending = uReqId ? pendingPageRequests[uReqId] : null;
        if (!uPending || uPending.cancelled) return;
        // Honest state: if latest snapshot already shows a newer version than what we & relay hold,
        // escalate to PC instead of accepting the stale version!
        var liveSessU =
          latestSnapshot && latestSnapshot.sessions
            ? latestSnapshot.sessions[uPending.sessionKey]
            : null;
        var isBehindU = isCachedPageBehindSnapshot(uPending.cached, liveSessU);
        if (isBehindU && pcOnline && !uPending.escalatedToPc) {
          await escalatePendingPageToPc(uReqId, uPending, "snapshot_ahead");
          return;
        }
        delete pendingPageRequests[uReqId];
        if (uPending.timer) clearTimeout(uPending.timer);
        if (uPending.metric && !uPending.metric.reported) {
          uPending.metric.reported = true;
          reportOpenTiming({
            source: "local",
            trigger: uPending.metric.trigger,
            totalMs:
              uPending.metric.localMs != null
                ? uPending.metric.localMs
                : nowPerfMs() - uPending.metric.startedAtMs,
            localMs: uPending.metric.localMs,
          });
        }
        ctx.emit({
          type: "remote.conversationUnchanged",
          request_id: uReqId,
          session_key: uPending.sessionKey,
        });
        if (Array.isArray(uPending.aliasRequestIds)) {
          for (var uai = 0; uai < uPending.aliasRequestIds.length; uai++) {
            ctx.emit({
              type: "remote.conversationUnchanged",
              request_id: uPending.aliasRequestIds[uai],
              session_key: uPending.sessionKey,
            });
          }
        }
        return;
      }

      if (msg.type === "cache_miss") {
        var reqId = msg.request_id;
        var pendingRm = reqId ? pendingRouteMapRequests[reqId] : null;
        if (pendingRm) {
          delete pendingRouteMapRequests[reqId];
          if (pendingRm.timer) clearTimeout(pendingRm.timer);
          if (!pendingRm.cached && activeRouteMapCardId === pendingRm.cardId) {
            renderRouteMapOverlayStatus(pendingRm.cardName, "电脑当前离线，且中继尚未缓存此决策图。");
          }
          return;
        }
        var pendingRma = reqId ? pendingRouteMapAssetRequests[reqId] : null;
        if (pendingRma) {
          delete pendingRouteMapAssetRequests[reqId];
          if (pendingRma.timer) clearTimeout(pendingRma.timer);
          pendingRma.resolve(null);
          return;
        }
        var pending = reqId ? pendingPageRequests[reqId] : null;
        if (pending && pending.cancelled) return;
        // On a relay-first miss or epoch mismatch while PC is online, escalate directly to PC!
        if (pending && pending.viaRelayFirst && pcOnline && !pending.escalatedToPc) {
          var missReason = msg.reason === "epoch_mismatch" ? "epoch_changed" : "missing_page";
          await escalatePendingPageToPc(reqId, pending, missReason);
          return;
        }
        if (reqId) delete pendingPageRequests[reqId];
        if (pending && pending.timer) clearTimeout(pending.timer);
        if (pending && pending.cached) {
          // Local copy was already painted (or paint now if not yet emitted).
          if (!pending.localEmitted) {
            ctx.emit({
              type: "remote.conversation",
              page: Object.assign({}, pending.cached, { request_id: reqId }),
            });
            pending.metric.localMs = nowPerfMs() - pending.metric.startedAtMs;
          } else {
            ctx.emit({
              type: "remote.conversationUnchanged",
              request_id: reqId,
              session_key: pending.sessionKey,
            });
          }
          if (Array.isArray(pending.aliasRequestIds)) {
            for (var mai = 0; mai < pending.aliasRequestIds.length; mai++) {
              ctx.emit({
                type: "remote.conversationUnchanged",
                request_id: pending.aliasRequestIds[mai],
                session_key: pending.sessionKey,
              });
            }
          }
          if (pending.metric && !pending.metric.reported) {
            pending.metric.reported = true;
            reportOpenTiming({
              source: "local",
              trigger: pending.metric.trigger,
              totalMs:
                pending.metric.localMs != null
                  ? pending.metric.localMs
                  : nowPerfMs() - pending.metric.startedAtMs,
              localMs: pending.metric.localMs,
            });
          }
          return;
        }
        ctx.emit({
          type: "remote.conversationError",
          request_id: reqId || "",
          error: "bridge_offline",
        });
        return;
      }

      if (msg.type === "envelope" && msg.envelope && peer) {
        var src = msg.source === "cache" || msg.source === "sync" ? msg.source : "live";
        var opened;
        try {
          opened = await peer.open(msg.envelope, { source: src });
          schedulePersistPeerState();
        } catch (_err) {
          // Invalid signature, tampered AAD/ciphertext, replay, or old snapshot -> silently drop.
          return;
        }
        if (!opened.complete) {
          // Item 14: While a large chunked conversation_page is actively arriving, extend its fallback timeout!
          if (opened.type === "conversation_page" && opened.hdr) {
            var chunkReqId = msg.request_id || (opened.hdr.meta && opened.hdr.meta.request_id) || null;
            var chunkConvKey = (opened.hdr.meta && opened.hdr.meta.conv_key) || null;
            extendPendingPageTimeout(chunkReqId, chunkConvKey);
          }
          return;
        }

        if (opened.type === "revoke") {
          await handleDeviceRevoked();
          return;
        }

        if (opened.type === "snapshot" || opened.type === "stream_reset") {
          var snap = opened.type === "stream_reset" ? opened.payload.snapshot : opened.payload;
          if (snap && snap.v === 1) {
            return {
              __snapshotCandidate: {
                snapshot: snap,
                pairingGen: Number(opened.hdr.pairing_gen || (peer.session ? peer.session.pairingGen : 0)),
                streamEpoch: Number(opened.hdr.stream_epoch || 0),
                streamId: String(snap.stream_id || opened.hdr.stream_id || ""),
                rev: Number(snap.rev || (opened.hdr.meta && opened.hdr.meta.snapshot_rev) || 0),
                isLive: src === "live" || opened.type === "stream_reset",
              },
            };
          }
          return;
        }

        if (opened.type === "hello") {
          clearRecoveryProbeTimer();
          var peerHello = opened.payload || {};
          pcSupportsRouteMap =
            Array.isArray(peerHello.features) && peerHello.features.indexOf("route_map") >= 0;
          pcSupportsRouteMapV2 =
            Array.isArray(peerHello.features) && peerHello.features.indexOf("route_map_v2") >= 0;
          pcSupportsRouteMapV3 =
            Array.isArray(peerHello.features) && peerHello.features.indexOf("route_map_v3") >= 0;
          pcSupportsRouteMapMulti =
            Array.isArray(peerHello.features) && peerHello.features.indexOf("route_map_multi") >= 0;
          if (
            lastCommittedSnap &&
            pcOnline &&
            Number(peerHello.stream_epoch || 0) === lastCommittedSnap.streamEpoch &&
            Number(peerHello.last_sent_snapshot_rev || 0) <= lastCommittedSnap.rev
          ) {
            liveStateConfirmedForConn = true;
            emitSnapshotToUiSync(lastCommittedSnap.snapshot, {
              online: true,
              liveSynced: true,
              stale: false,
            });
          } else if (wsOpen && peer) {
            // Request fresh snapshot if PC hello shows a newer epoch/rev than cached.
            var reHelloEnvs = await peer.seal(
              "hello",
              peer.buildHelloPayload({
                lastReceiptRelaySeq: persistedReceiptRelaySeq,
                encodings: getSupportedEncodings(),
                features: ROUTE_MAP_FEATURES.slice(),
              })
            );
            for (var rhi = 0; rhi < reHelloEnvs.length; rhi++) {
              sendWsJson({ type: "envelope", envelope: reHelloEnvs[rhi] });
            }
          }
          return;
        }

        if (opened.type === "heartbeat") {
          clearRecoveryProbeTimer();
          if (opened.notices && opened.notices.staleSnapshotDetected && latestSnapshot) {
            liveStateConfirmedForConn = false;
            emitSnapshotToUiSync(latestSnapshot, { online: pcOnline, liveSynced: false, stale: true });
            ctx.setStatus({ state: "warn", label: "状态可能滞后，正在重新同步", online: true });
            if (wsOpen && peer) {
              var hbHelloEnvs = await peer.seal(
                "hello",
                peer.buildHelloPayload({
                  lastReceiptRelaySeq: persistedReceiptRelaySeq,
                  encodings: getSupportedEncodings(),
                  features: ROUTE_MAP_FEATURES.slice(),
                })
              );
              for (var hbi = 0; hbi < hbHelloEnvs.length; hbi++) {
                sendWsJson({ type: "envelope", envelope: hbHelloEnvs[hbi] });
              }
            }
          } else if (
            lastCommittedSnap &&
            pcOnline &&
            !liveStateConfirmedForConn &&
            opened.payload &&
            Number(opened.payload.stream_epoch || opened.hdr.stream_epoch || 0) === lastCommittedSnap.streamEpoch &&
            Number(opened.payload.latest_snapshot_rev || 0) <= lastCommittedSnap.rev
          ) {
            liveStateConfirmedForConn = true;
            emitSnapshotToUiSync(lastCommittedSnap.snapshot, {
              online: true,
              liveSynced: true,
              stale: false,
            });
          }
          return;
        }

        if (opened.type === "history_manifest") {
          latestManifest = opened.payload;
          void idbPut(db, "kv", "history_manifest", latestManifest).catch(function () {});
          return;
        }

        if (opened.type === "quota_update") {
          var qPayload = opened.payload;
          if (qPayload && qPayload.v === 1) {
            latestQuota = qPayload;
            void idbPut(db, "kv", "latest_quota", qPayload).catch(function () {});
            ctx.emit({ type: "remote.quota", quota: qPayload });
            if (latestSnapshot) {
              emitSnapshotToUiSync(latestSnapshot, {
                online: pcOnline,
                liveSynced: pcOnline && liveStateConfirmedForConn,
                stale: false,
              });
            }
          }
          return;
        }

        if (opened.type === "commands_list") {
          if (opened.payload && opened.payload.v === 1) {
            ctx.emit({ type: "remote.commandsList", data: opened.payload });
          }
          return;
        }

        if (opened.type === "route_map_page") {
          var rmPage = opened.payload;
          if (rmPage && rmPage.v === 1 && rmPage.card_id) {
            var rmReqId =
              (msg.request_id && pendingRouteMapRequests[msg.request_id] ? msg.request_id : null) ||
              (rmPage.request_id && pendingRouteMapRequests[rmPage.request_id] ? rmPage.request_id : null);
            var rmEntry = rmReqId ? pendingRouteMapRequests[rmReqId] : null;
            if (rmReqId) {
              delete pendingRouteMapRequests[rmReqId];
              if (rmEntry && rmEntry.timer) clearTimeout(rmEntry.timer);
            }
            if (!rmPage.error) {
              void saveCachedRouteMap(rmPage);
            }
            var pageMapId = String(rmPage.map_id || "");
            var matchesActive =
              activeRouteMapCardId === rmPage.card_id &&
              (rmEntry ? rmEntry.reqSeq === activeRouteMapReqSeq : pageMapId === activeRouteMapId);
            if (matchesActive) {
              void mountOrUpdatePhoneRouteMap(rmPage, Boolean(rmEntry && rmEntry.isSwitch));
            }
          }
          return;
        }

        if (opened.type === "route_map_asset_page") {
          var rmAsset = opened.payload;
          if (rmAsset && rmAsset.v === 1 && rmAsset.card_id && rmAsset.figure_id && rmAsset.data_b64) {
            var rmaReqId =
              (msg.request_id && pendingRouteMapAssetRequests[msg.request_id] ? msg.request_id : null) ||
              (rmAsset.request_id && pendingRouteMapAssetRequests[rmAsset.request_id] ? rmAsset.request_id : null);
            var rmaEntry = rmaReqId ? pendingRouteMapAssetRequests[rmaReqId] : null;
            if (rmaReqId) {
              delete pendingRouteMapAssetRequests[rmaReqId];
              if (rmaEntry && rmaEntry.timer) clearTimeout(rmaEntry.timer);
            }
            var expectedSha = (rmaEntry && rmaEntry.sha256) || rmAsset.sha256 || "";
            var shaOk = await verifyBase64Sha256(rmAsset.data_b64, expectedSha);
            var mime = /^image\/(png|jpeg|webp)$/.test(String(rmAsset.mime || ""))
              ? String(rmAsset.mime)
              : null;
            if (shaOk && mime) {
              var dataUrl = "data:" + mime + ";base64," + rmAsset.data_b64;
              var ck =
                (rmaEntry && rmaEntry.cacheKey) ||
                (routeMapCacheKey(rmAsset.card_id, rmAsset.map_id || "") + ":" + rmAsset.figure_id + ":" + String(rmAsset.sha256 || "").toLowerCase());
              void saveCachedRouteMapAsset(ck, {
                cardId: rmAsset.card_id,
                mapId: rmAsset.map_id || "",
                figureId: rmAsset.figure_id,
                sha256: rmAsset.sha256,
                mime: mime,
                dataUrl: dataUrl,
              });
              if (rmaEntry) rmaEntry.resolve(dataUrl);
            } else if (rmaEntry) {
              rmaEntry.resolve(null);
            }
          }
          return;
        }

        if (opened.type === "conversation_page") {
          var page = opened.payload;
          var pageMeta = (opened.hdr && opened.hdr.meta) || {};
          var relayMetaObj =
            pageMeta.is_latest !== false
              ? {
                  conv_key: pageMeta.conv_key || msg.open_conv_key || null,
                  page_key: pageMeta.page_key || null,
                  as_of_rev: Number(pageMeta.as_of_rev || page.as_of_rev || 0),
                  page_tag: typeof pageMeta.page_tag === "string" ? pageMeta.page_tag : null,
                }
              : null;

          // Tapped notification page pushed directly after relay_ready (before snapshot!):
          // open IMMEDIATELY from page.session_key without waiting for snapshot (only if still the active intent)!
          if (msg.open_conv_key && page.session_key) {
            updateConvKeyIndex(msg.open_conv_key, page.session_key, relayMetaObj);
            void saveCachedPage(page, "latest", relayMetaObj);
            if (
              pendingOpenIntent &&
              pendingOpenIntent.convKey === msg.open_conv_key &&
              (!wsSentOpenConvSeq || pendingOpenIntent.seq === wsSentOpenConvSeq)
            ) {
              openConversationImmediatelyWithPage(page, {
                source: "relay",
                trigger: pendingOpenIntent.trigger || "cold",
                startedAtMs: pendingOpenIntent.startedAtMs,
                wsMs: wsConnectedAtMs != null ? wsConnectedAtMs - pendingOpenIntent.startedAtMs : null,
              });
            }
            return;
          }

          var matchedReqId =
            (msg.request_id && pendingPageRequests[msg.request_id] ? msg.request_id : null) ||
            (page.request_id && pendingPageRequests[page.request_id] ? page.request_id : null);
          if (matchedReqId) {
            var directReq = pendingPageRequests[matchedReqId];
            // Item 6: Verify authenticated session_key (and epoch on paginated requests) matches request.
            if (
              directReq.sessionKey !== page.session_key ||
              (directReq.beforeCursor && directReq.transcriptEpoch && page.transcript_epoch !== directReq.transcriptEpoch)
            ) {
              matchedReqId = null;
            }
          }
          if (!matchedReqId) {
            var pKeys = Object.keys(pendingPageRequests);
            for (var pi = 0; pi < pKeys.length; pi++) {
              var candReq = pendingPageRequests[pKeys[pi]];
              if (
                candReq &&
                candReq.sessionKey === page.session_key &&
                (!candReq.beforeCursor ||
                  (src === "cache" && (!candReq.transcriptEpoch || candReq.transcriptEpoch === page.transcript_epoch)))
              ) {
                matchedReqId = pKeys[pi];
                break;
              }
            }
          }
          var pReq = matchedReqId ? pendingPageRequests[matchedReqId] : null;
          if (matchedReqId) delete pendingPageRequests[matchedReqId];
          if (pReq && pReq.timer) clearTimeout(pReq.timer);
          var cursorKey = pReq ? pReq.beforeCursor || "latest" : "latest";
          if (pReq && !pReq.cancelled) {
            var outPage =
              matchedReqId && matchedReqId !== page.request_id
                ? Object.assign({}, page, { request_id: matchedReqId })
                : page;
            ctx.emit({ type: "remote.conversation", page: outPage });
            if (Array.isArray(pReq.aliasRequestIds)) {
              for (var pai = 0; pai < pReq.aliasRequestIds.length; pai++) {
                ctx.emit({
                  type: "remote.conversationUnchanged",
                  request_id: pReq.aliasRequestIds[pai],
                  session_key: pReq.sessionKey,
                });
              }
            }
            if (pReq.metric && !pReq.metric.reported && !pReq.beforeCursor) {
              pReq.metric.reported = true;
              var resSource = src === "cache" ? "relay" : "pc";
              reportOpenTiming({
                source: resSource,
                trigger: pReq.metric.trigger,
                totalMs: nowPerfMs() - pReq.metric.startedAtMs,
                localMs: pReq.metric.localMs,
                pcReason: resSource === "pc" ? pReq.pcReason : null,
              });
            }
          }
          void saveCachedPage(page, cursorKey, cursorKey === "latest" ? relayMetaObj : null);
          return;
        }

        if (opened.type === "conversation_update") {
          ctx.emit({ type: "remote.conversationUpdate", update: opened.payload });
          void mergeUpdateIntoCachedPage(opened.payload);
          return;
        }

        if (opened.type === "receipt") {
          var rcpt = opened.payload;
          // Show receipt immediately BEFORE IndexedDB write, then commit receipt + outbox + cursor atomically!
          if (!root.LoaSnapshotModel || !root.LoaSnapshotModel.handleOpenReceipt(rcpt, ctx.emit)) {
            ctx.emit({ type: "remote.receipt", receipt: rcpt });
          }
          void commitReceiptAtomically(
            rcpt,
            typeof msg.relay_seq === "number" ? msg.relay_seq : persistedReceiptRelaySeq
          );
          return;
        }

        if (opened.type === "error" && opened.payload && opened.payload.request_id) {
          var eReqId = opened.payload.request_id;
          var rmErrPending = pendingRouteMapRequests[eReqId];
          if (rmErrPending) {
            delete pendingRouteMapRequests[eReqId];
            if (rmErrPending.timer) clearTimeout(rmErrPending.timer);
            if (!rmErrPending.cached && activeRouteMapCardId === rmErrPending.cardId) {
              var rmErrCode = String(opened.payload.error || "unreadable");
              var rmErrMsg = typeof opened.payload.message === "string" && opened.payload.message.trim()
                ? opened.payload.message.trim()
                : rmErrCode === "unsupported"
                ? "当前电脑端版本暂不支持新版决策图。"
                : rmErrCode === "not_found"
                ? "该卡片暂未建立决策图。"
                : "读取决策图失败，请稍后重试。";
              renderRouteMapOverlayStatus(rmErrPending.cardName, rmErrMsg);
            }
            return;
          }
          var rmaErrPending = pendingRouteMapAssetRequests[eReqId];
          if (rmaErrPending) {
            delete pendingRouteMapAssetRequests[eReqId];
            if (rmaErrPending.timer) clearTimeout(rmaErrPending.timer);
            rmaErrPending.resolve(null);
            return;
          }
          var ep = pendingPageRequests[eReqId];
          delete pendingPageRequests[eReqId];
          if (ep && ep.timer) clearTimeout(ep.timer);
          ctx.emit({
            type: "remote.conversationError",
            request_id: eReqId,
            error: opened.payload.error || "unreadable",
          });
        }
      }
    }

    async function sendWatchSessionToRelay(sessionKey) {
      if (!wsOpen || !peer) return;
      if (!sessionKey) {
        sendWsJson({ type: "watch_session", conv_key: null });
        return;
      }
      var ck = sessionKeyToConvKey[sessionKey];
      if (!ck) {
        try {
          ck = await peer.convKey(sessionKey);
          sessionKeyToConvKey[sessionKey] = ck;
          convKeyToSessionKey[ck] = sessionKey;
        } catch (_e) {
          return;
        }
      }
      sendWsJson({ type: "watch_session", conv_key: ck });
    }

    function armPendingPageTimeout(reqId, entry, delayMs) {
      if (entry.timer) clearTimeout(entry.timer);
      entry.timer = setTimeout(function () {
        var cur = pendingPageRequests[reqId];
        if (!cur) return;
        delete pendingPageRequests[reqId];
        if (cur.cached) {
          ctx.emit({
            type: "remote.conversation",
            page: Object.assign({}, cur.cached, { request_id: reqId }),
          });
        } else {
          ctx.emit({
            type: "remote.conversationError",
            request_id: reqId,
            error: "bridge_offline",
          });
        }
      }, delayMs);
    }

    function extendPendingPageTimeout(reqId, convKey) {
      var targetId = reqId && pendingPageRequests[reqId] ? reqId : null;
      if (!targetId && convKey) {
        var sk = convKeyToSessionKey[convKey];
        if (sk) {
          var ks = Object.keys(pendingPageRequests);
          for (var i = 0; i < ks.length; i++) {
            if (pendingPageRequests[ks[i]] && pendingPageRequests[ks[i]].sessionKey === sk) {
              targetId = ks[i];
              break;
            }
          }
        }
      }
      if (!targetId) return;
      var entry = pendingPageRequests[targetId];
      if (!entry) return;
      // Allow up to 30s total while chunks keep actively arriving!
      var elapsed = Date.now() - (entry.startedAt || 0);
      if (elapsed < 30000) {
        armPendingPageTimeout(targetId, entry, Math.min(6000, Math.max(1500, 30000 - elapsed)));
      }
    }

    // ---- Outgoing Page -> Transport Messages ----

    function isCachedPageBehindSnapshot(cachedPage, sessionLive) {
      if (!sessionLive || !sessionLive.version) return false;
      if (!cachedPage) return true;
      var ver = sessionLive.version;
      if (ver.transcript_epoch && cachedPage.transcript_epoch && ver.transcript_epoch !== cachedPage.transcript_epoch) {
        return true;
      }
      var turns = Array.isArray(cachedPage.turns) ? cachedPage.turns : [];
      var lastT = turns.length > 0 ? turns[turns.length - 1] : null;
      var maxT = lastT ? Number(lastT.turn || 0) : 0;
      var knownTotal = Math.max(Number(cachedPage.total_turns || 0), maxT);
      if (typeof ver.turn_count === "number" && ver.turn_count > knownTotal) {
        return true;
      }
      if (sessionLive.activity === "completed" && lastT && lastT.state === "running") {
        return true;
      }
      return false;
    }

    async function escalatePendingPageToPc(reqId, entry, reason) {
      if (!peer || !wsOpen || !pcOnline || entry.escalatedToPc || entry.cancelled) return;
      entry.escalatedToPc = true;
      if (reason && !entry.pcReason) {
        entry.pcReason = reason;
      }
      var effReq = entry.effReq;
      var convKey = entry.convKey || (await peer.convKey(effReq.session_key));
      if (entry.cancelled) return;
      updateConvKeyIndex(convKey, effReq.session_key, null);
      var pageKey = effReq.transcript_epoch
        ? await peer.pageKey(effReq.session_key, effReq.transcript_epoch, effReq.before_cursor || null)
        : null;
      if (entry.cancelled) return;
      var reqMeta = { request_id: reqId, conv_key: convKey };
      if (pageKey) reqMeta.page_key = pageKey;
      armPendingPageTimeout(reqId, entry, 6000);
      var envs = await peer.seal("conversation_request", effReq, { meta: reqMeta });
      if (entry.cancelled) return;
      schedulePersistPeerState();
      for (var i = 0; i < envs.length; i++) {
        sendWsJson({ type: "envelope", envelope: envs[i], force_pc: true });
      }
    }

    async function handlePageReadConversation(req) {
      if (!req || !req.session_key) return;
      var openStartMs =
        typeof req.started_at_ms === "number" && Number.isFinite(req.started_at_ms)
          ? req.started_at_ms
          : nowPerfMs();
      var isResetReq = Boolean(req && req.reset === true);
      var isMissingRange = Boolean(req && req.missing_range === true);
      var openTrigger =
        req.trigger === "tap" || req.trigger === "cold" || req.trigger === "refresh"
          ? req.trigger
          : "switch";
      var isNewestPageReq = !req.before_cursor && !isMissingRange;
      var myOpSeq = openOpSeq;

      if (isNewestPageReq) {
        // Cancel any older pending open for a different conversation so a late reply never steals the screen.
        if (openTrigger !== "refresh") {
          myOpSeq = ++openOpSeq;
          if (pendingOpenIntent && pendingOpenIntent.seq < myOpSeq) {
            pendingOpenIntent = null;
            wsSentOpenConvSeq = 0;
          }
        }
        cancelInFlightNewestPageRequests(req.session_key);
        // Enforce strictly ONE in-flight newest-page request per conversation.
        var existingKeys = Object.keys(pendingPageRequests);
        for (var ek = 0; ek < existingKeys.length; ek++) {
          var existingEntry = pendingPageRequests[existingKeys[ek]];
          if (
            existingEntry &&
            !existingEntry.cancelled &&
            !existingEntry.beforeCursor &&
            !existingEntry.isMissingRange &&
            existingEntry.sessionKey === req.session_key
          ) {
            if (!isResetReq || existingEntry.isResetReq) {
              if (!Array.isArray(existingEntry.aliasRequestIds)) existingEntry.aliasRequestIds = [];
              existingEntry.aliasRequestIds.push(req.request_id);
              return;
            }
            existingEntry.cancelled = true;
            if (existingEntry.timer) clearTimeout(existingEntry.timer);
            delete pendingPageRequests[existingKeys[ek]];
          }
        }
      }

      var knownEpoch =
        req.transcript_epoch ||
        (!isResetReq &&
        latestSnapshot &&
        latestSnapshot.sessions &&
        latestSnapshot.sessions[req.session_key] &&
        latestSnapshot.sessions[req.session_key].version
          ? latestSnapshot.sessions[req.session_key].version.transcript_epoch
          : null);
      var effReq = Object.assign({}, req);
      if (knownEpoch && !effReq.transcript_epoch) {
        effReq.transcript_epoch = knownEpoch;
      }
      delete effReq.reset;
      delete effReq.missing_range;
      delete effReq.trigger;
      delete effReq.started_at_ms;

      // Reserve single-flight slot synchronously BEFORE any await so concurrent opens coalesce cleanly.
      var slotEntry = {
        sessionKey: effReq.session_key,
        transcriptEpoch: effReq.transcript_epoch || null,
        beforeCursor: effReq.before_cursor || null,
        isMissingRange: isMissingRange,
        isResetReq: isResetReq,
        cancelled: false,
        aliasRequestIds: [],
        cached: null,
        localEmitted: false,
        viaRelayFirst: false,
        escalatedToPc: false,
        pcReason: null,
        convKey: null,
        effReq: effReq,
        startedAt: Date.now(),
        metric: {
          startedAtMs: openStartMs,
          localMs: null,
          trigger: openTrigger,
          reported: false,
        },
        timer: null,
      };
      pendingPageRequests[effReq.request_id] = slotEntry;

      var finishCancelledOrLocal = function (emitUnchanged) {
        if (pendingPageRequests[effReq.request_id] === slotEntry) {
          delete pendingPageRequests[effReq.request_id];
        }
        if (slotEntry.timer) clearTimeout(slotEntry.timer);
        if (emitUnchanged) {
          ctx.emit({ type: "remote.conversationUnchanged", request_id: effReq.request_id, session_key: effReq.session_key });
          for (var ci = 0; ci < slotEntry.aliasRequestIds.length; ci++) {
            ctx.emit({ type: "remote.conversationUnchanged", request_id: slotEntry.aliasRequestIds[ci], session_key: effReq.session_key });
          }
        }
      };

      // Step 1: Read IndexedDB copy and paint it AT ONCE (never hold it back for a 6s timeout!).
      var cacheRes = isResetReq
        ? { page: null, relayMeta: null, transcriptEpoch: null }
        : await getCachedConversationEntry(effReq.session_key, effReq.transcript_epoch, effReq.before_cursor);
      if (slotEntry.cancelled || (isNewestPageReq && myOpSeq !== openOpSeq)) {
        finishCancelledOrLocal(true);
        return;
      }
      var cached = cacheRes.page;
      slotEntry.cached = cached || null;
      var localMs = null;
      if (cached) {
        ctx.emit({
          type: "remote.conversation",
          page: Object.assign({}, cached, {
            request_id: effReq.request_id,
            __fromLocalCache: Boolean(wsOpen && !effReq.before_cursor && !isMissingRange),
          }),
        });
        slotEntry.localEmitted = true;
        localMs = nowPerfMs() - openStartMs;
        slotEntry.metric.localMs = localMs;
      }

      // Immutable historical older pages already in IndexedDB need zero network!
      if (effReq.before_cursor && cached && !isMissingRange) {
        finishCancelledOrLocal(false);
        return;
      }

      // Offline without WebSocket: cached copy already painted (or report offline error).
      if (!wsOpen || !peer) {
        finishCancelledOrLocal(false);
        if (cached) {
          if (!effReq.before_cursor) {
            reportOpenTiming({ source: "local", trigger: openTrigger, totalMs: localMs, localMs: localMs });
          }
          return;
        }
        ctx.emit({
          type: "remote.conversationError",
          request_id: effReq.request_id,
          error: "bridge_offline",
        });
        return;
      }

      var convKey = sessionKeyToConvKey[effReq.session_key] || (await peer.convKey(effReq.session_key));
      if (slotEntry.cancelled || (isNewestPageReq && myOpSeq !== openOpSeq)) {
        finishCancelledOrLocal(true);
        return;
      }
      slotEntry.convKey = convKey;
      updateConvKeyIndex(convKey, effReq.session_key, null);

      // Unified relay-first path for opening the newest page (identical whether PC is online or offline!).
      if (relaySupportsRelayFirst && !effReq.before_cursor && !isMissingRange && !isResetReq) {
        var snapEp =
          latestSnapshot &&
          latestSnapshot.sessions &&
          latestSnapshot.sessions[effReq.session_key] &&
          latestSnapshot.sessions[effReq.session_key].version
            ? latestSnapshot.sessions[effReq.session_key].version.transcript_epoch
            : null;
        var wantPageKey = snapEp ? await peer.pageKey(effReq.session_key, snapEp, null) : null;
        var relayMeta = cacheRes.relayMeta;
        var knownPageKey =
          (relayMeta && relayMeta.page_key) ||
          (cached && cached.transcript_epoch
            ? await peer.pageKey(effReq.session_key, cached.transcript_epoch, null)
            : null);
        if (slotEntry.cancelled || (isNewestPageReq && myOpSeq !== openOpSeq)) {
          finishCancelledOrLocal(true);
          return;
        }
        var knownAsOfRev =
          relayMeta && typeof relayMeta.as_of_rev === "number"
            ? relayMeta.as_of_rev
            : cached && typeof cached.as_of_rev === "number"
            ? cached.as_of_rev
            : null;
        var knownPageTag = (relayMeta && relayMeta.page_tag) || null;

        slotEntry.viaRelayFirst = true;
        armPendingPageTimeout(effReq.request_id, slotEntry, 6000);
        sendWsJson({
          type: "cache_page_request",
          request_id: effReq.request_id,
          conv_key: convKey,
          ...(wantPageKey ? { want_page_key: wantPageKey } : {}),
          ...(knownPageKey ? { known_page_key: knownPageKey } : {}),
          ...(knownAsOfRev !== null ? { known_as_of_rev: knownAsOfRev } : {}),
          ...(knownPageTag ? { known_page_tag: knownPageTag } : {}),
        });
        return;
      }

      // Direct-to-PC path: ONLY for older history, missing-range refills, epoch resets, or legacy relays without relay_first_pages.
      var directPcReason = isResetReq
        ? "reset"
        : !relaySupportsRelayFirst
        ? "old_relay"
        : "missing_page";
      slotEntry.escalatedToPc = true;
      slotEntry.pcReason = directPcReason;

      if (!pcOnline) {
        var offPageKey = effReq.transcript_epoch
          ? await peer.pageKey(effReq.session_key, effReq.transcript_epoch, effReq.before_cursor || null)
          : null;
        if (slotEntry.cancelled || (isNewestPageReq && myOpSeq !== openOpSeq)) {
          finishCancelledOrLocal(true);
          return;
        }
        armPendingPageTimeout(effReq.request_id, slotEntry, 6000);
        sendWsJson({
          type: "cache_page_request",
          request_id: effReq.request_id,
          conv_key: convKey,
          page_key: offPageKey,
        });
        return;
      }

      var livePageKey = effReq.transcript_epoch
        ? await peer.pageKey(effReq.session_key, effReq.transcript_epoch, effReq.before_cursor || null)
        : null;
      if (slotEntry.cancelled || (isNewestPageReq && myOpSeq !== openOpSeq)) {
        finishCancelledOrLocal(true);
        return;
      }
      armPendingPageTimeout(effReq.request_id, slotEntry, 6000);

      var reqMeta = {
        request_id: effReq.request_id,
        conv_key: convKey,
      };
      if (livePageKey) reqMeta.page_key = livePageKey;
      var envs = await peer.seal("conversation_request", effReq, { meta: reqMeta });
      if (slotEntry.cancelled || (isNewestPageReq && myOpSeq !== openOpSeq)) {
        finishCancelledOrLocal(true);
        return;
      }
      schedulePersistPeerState();
      var forcePcFlag = Boolean(relaySupportsRelayFirst && (effReq.before_cursor || isMissingRange || isResetReq));
      for (var i = 0; i < envs.length; i++) {
        sendWsJson({
          type: "envelope",
          envelope: envs[i],
          ...(forcePcFlag ? { force_pc: true } : {}),
        });
      }
    }

    async function handlePageSubmit(op) {
      if (!op || !op.reply_id || !peer) return;
      var outboxKey = op.action === "cancel_reply" ? "cancel:" + op.reply_id : op.reply_id;

      // Fast path for cancel_reply when online: seal and transmit immediately without waiting on IndexedDB.
      if (op.action === "cancel_reply" && wsOpen) {
        try {
          var cancelEnvs = await peer.seal("operation", op);
          schedulePersistPeerState();
          for (var ci = 0; ci < cancelEnvs.length; ci++) {
            sendWsJson({ type: "envelope", envelope: cancelEnvs[ci] });
          }
        } catch (_e) {}
        if (db) {
          void idbPut(db, "outbox", outboxKey, {
            key: outboxKey,
            operation: op,
            createdAt: Date.now(),
          }).catch(function () {});
        }
        return;
      }

      // Item 5: Outbox MUST persist before sending; surface visible error if storage fails.
      try {
        await idbPut(db, "outbox", outboxKey, {
          key: outboxKey,
          operation: op,
          createdAt: Date.now(),
        });
      } catch (_err) {
        ctx.emit({
          type: "remote.outboxError",
          reply_id: op.reply_id,
          message: "本地离线队列写入失败，未能发送，请检查浏览器存储空间后重试。",
        });
        return;
      }

      if (wsOpen) {
        var envs = await peer.seal("operation", op);
        await persistPeerState();
        for (var i = 0; i < envs.length; i++) {
          sendWsJson({ type: "envelope", envelope: envs[i] });
        }
      }
    }

    // ---- Notifications Sheet, Dismissible Prompt & Silent Self-Heal ----

    function getNotificationPermission() {
      if (typeof root.Notification === "undefined") return "unsupported";
      return String(root.Notification.permission || "default");
    }

    function isPushPromptDismissed() {
      try {
        return Boolean(root.localStorage && root.localStorage.getItem(PUSH_PROMPT_DISMISSED_KEY) === "1");
      } catch (_e) {
        return false;
      }
    }

    function markPushPromptDismissed() {
      try {
        if (root.localStorage) {
          root.localStorage.setItem(PUSH_PROMPT_DISMISSED_KEY, "1");
        }
      } catch (_e) {}
    }

    function showBriefToast(text) {
      var el = document.getElementById("loa-toast");
      if (!el || !text) return;
      el.textContent = text;
      el.hidden = false;
      el.classList.add("is-show");
      setTimeout(function () {
        if (el.textContent === text) {
          el.classList.remove("is-show");
          el.hidden = true;
        }
      }, 2400);
    }

    function syncPushPromptBar() {
      var el = document.getElementById("loa-push-prompt");
      if (!el) return;
      var rootEl = document.getElementById("loa-root");
      var shouldShow =
        !locked &&
        !revoked &&
        Boolean(peer) &&
        !activeGateMode &&
        !isIosBrowserTab() &&
        (!rootEl || !rootEl.hidden) &&
        !pushSubscribed &&
        getNotificationPermission() === "default" &&
        !isPushPromptDismissed();

      if (!shouldShow) {
        el.hidden = true;
        if (el.innerHTML) el.innerHTML = "";
        return;
      }
      if (!el.hidden && document.getElementById("loa-btn-prompt-enable-push")) {
        return;
      }
      el.innerHTML =
        '<span class="loa-push-prompt-text">还没开启通知</span>' +
        '<button type="button" class="loa-push-prompt-enable" id="loa-btn-prompt-enable-push">开启</button>' +
        '<button type="button" class="loa-push-prompt-close" id="loa-btn-prompt-dismiss-push" aria-label="暂不开启" title="暂不开启">×</button>';
      el.hidden = false;

      var enableBtn = document.getElementById("loa-btn-prompt-enable-push");
      if (enableBtn) {
        enableBtn.addEventListener("click", function () {
          // Call directly in tap handler so Notification.requestPermission() runs synchronously in the user gesture.
          void subscribeWebPushOnTap({ fromPrompt: true });
        });
      }
      var dismissBtn = document.getElementById("loa-btn-prompt-dismiss-push");
      if (dismissBtn) {
        dismissBtn.addEventListener("click", function () {
          markPushPromptDismissed();
          syncPushPromptBar();
        });
      }
    }

    async function ensurePushSubscriptionMatchesVapid(reg, serverKeyB64) {
      var appServerKey = b64UrlToBytes(serverKeyB64);
      var targetB64 = normalizeB64Url(serverKeyB64);
      var existing =
        typeof reg.pushManager.getSubscription === "function"
          ? await reg.pushManager.getSubscription().catch(function () { return null; })
          : null;
      if (existing) {
        var existingKeyB64 = extractSubApplicationServerKeyB64(existing);
        if (existingKeyB64 && existingKeyB64 !== targetB64) {
          if (typeof existing.unsubscribe === "function") {
            await existing.unsubscribe().catch(function () {});
          }
          existing = null;
        }
      }
      if (!existing) {
        existing = await reg.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: appServerKey,
        });
      }
      return existing;
    }

    function schedulePostSnapshotPushCheck() {
      syncPushPromptBar();
      if (
        !hasEmittedFirstSnapshot ||
        pushAutoSyncDoneThisLoad ||
        pushAutoSyncInFlight ||
        locked ||
        revoked ||
        !peer ||
        activeGateMode ||
        isIosBrowserTab()
      ) {
        return;
      }
      if (getNotificationPermission() !== "granted") {
        return;
      }
      if (!("serviceWorker" in navigator)) {
        pushAutoSyncDoneThisLoad = true;
        return;
      }
      pushAutoSyncInFlight = true;
      // Defer to a macrotask so we never delay rendering or processing the first snapshot.
      setTimeout(function () {
        void (async function () {
          try {
            if (locked || revoked || !peer || isIosBrowserTab() || getNotificationPermission() !== "granted") {
              return;
            }
            var keyRes = await apiJson("GET", "/api/push/vapid-public-key");
            if (!keyRes.ok || !keyRes.json.public_key) {
              return;
            }
            if (typeof keyRes.json.push_subscribed === "boolean") {
              pushSubscribed = keyRes.json.push_subscribed;
            }
            var reg = await navigator.serviceWorker.ready;
            if (!reg || !reg.pushManager) {
              pushAutoSyncDoneThisLoad = true;
              return;
            }
            var sub = await ensurePushSubscriptionMatchesVapid(reg, keyRes.json.public_key);
            if (!sub || typeof sub.toJSON !== "function") {
              pushAutoSyncDoneThisLoad = true;
              return;
            }
            var subJson = sub.toJSON();
            if (!subJson || !subJson.endpoint || !subJson.keys) {
              pushAutoSyncDoneThisLoad = true;
              return;
            }
            var saveRes = await apiJson("POST", "/api/push/subscribe", {
              endpoint: subJson.endpoint,
              keys: subJson.keys,
            });
            if (saveRes.ok) {
              pushSubscribed = true;
              pushAutoSyncDoneThisLoad = true;
              void syncPushKeysToPc(subJson.keys);
              syncPushPromptBar();
              var sheet = document.getElementById("loa-notify-sheet");
              if (sheet && !sheet.hidden) {
                renderNotifySheet();
              }
            }
          } catch (_e) {
            // Silent self-heal: never interrupt the user with an error banner.
          } finally {
            pushAutoSyncInFlight = false;
          }
        })();
      }, 0);
    }

    function renderNotifySheet() {
      var sheet = document.getElementById("loa-notify-sheet");
      if (!sheet) return;
      var perm = getNotificationPermission();
      var permLabel =
        perm === "granted"
          ? pushSubscribed
            ? "已开启推送"
            : "已授权，尚未同步到中继"
          : perm === "denied"
            ? "已在系统设置中关闭。请在 iPhone「设置 → 通知 → LoA」中允许通知。"
            : perm === "default"
              ? "未开启"
              : "当前浏览器不支持系统通知";
      var actionBtnCls = pushSubscribed ? "loa-gate-btn" : "loa-gate-btn is-primary";
      var actionBtnHtml =
        perm === "granted" || perm === "default"
          ? '<button type="button" class="' + actionBtnCls + '" id="loa-btn-enable-push">' +
              (pushSubscribed ? "重新订阅" : perm === "granted" ? "立即同步" : "开启推送通知") +
            '</button>'
          : "";
      var testRowHtml = pushSubscribed
        ? '<div class="loa-notify-row">' +
            '<div><div class="loa-notify-title">测试通知</div><div class="loa-notify-sub">点击后约 4 秒发送，可先锁屏查看效果</div></div>' +
            '<button type="button" class="loa-gate-btn" id="loa-btn-test-push">发送测试通知</button>' +
          '</div>'
        : "";

      sheet.innerHTML =
        '<div class="loa-notify-card">' +
          '<div class="loa-notify-head">' +
            '<strong>推送通知与状态</strong>' +
            '<button type="button" class="loa-pwa-btn" id="loa-btn-close-notify">关闭</button>' +
          '</div>' +
          '<div class="loa-notify-row">' +
            '<div><div class="loa-notify-title">推送通知状态</div><div class="loa-notify-sub">' + esc(permLabel) + '</div></div>' +
            actionBtnHtml +
          '</div>' +
          testRowHtml +
          '<label class="loa-notify-toggle">' +
            '<input type="checkbox" id="loa-chk-reply-content"' + (showReplyContent ? " checked" : "") + '>' +
            '<span>通知里显示回复内容（关闭后仍显示对话名称）</span>' +
          '</label>' +
          '<div class="loa-notify-msg" id="loa-notify-msg" hidden role="status"></div>' +
          '<div class="loa-notify-meta">版本：<code>' + esc(getLocalBuildId()) + '</code>' +
            (peer ? ' · 设备：<code>' + esc(peer.session.deviceId.slice(0, 10)) + '</code>' : "") +
          '</div>' +
        '</div>';

      var closeBtn = document.getElementById("loa-btn-close-notify");
      if (closeBtn) {
        closeBtn.addEventListener("click", function () {
          sheet.hidden = true;
        });
      }
      var enableBtn = document.getElementById("loa-btn-enable-push");
      if (enableBtn) {
        enableBtn.addEventListener("click", function () {
          void subscribeWebPushOnTap({ fromPrompt: false });
        });
      }
      var testBtn = document.getElementById("loa-btn-test-push");
      if (testBtn) {
        testBtn.addEventListener("click", function () {
          void sendTestPushOnTap(testBtn);
        });
      }
      var chk = document.getElementById("loa-chk-reply-content");
      if (chk) {
        chk.addEventListener("change", function () {
          writeShowReplyContentPref(Boolean(chk.checked));
          void syncPushKeysToPc();
        });
      }
    }

    function setNotifySheetMsg(text, tone) {
      var el = document.getElementById("loa-notify-msg");
      if (!el) return;
      el.classList.remove("is-ok", "is-err");
      if (text) {
        el.textContent = text;
        if (tone === "ok") el.classList.add("is-ok");
        else if (tone === "err") el.classList.add("is-err");
        el.hidden = false;
      } else {
        el.textContent = "";
        el.hidden = true;
      }
    }

    async function sendTestPushOnTap(btn) {
      if (testPushInFlight) return;
      testPushInFlight = true;
      if (btn) {
        btn.disabled = true;
        btn.textContent = "等待发送…";
      }
      setNotifySheetMsg("约 4 秒后发送，现在可先锁屏查看效果…", "info");
      try {
        var res = await apiJson("POST", "/api/push/test", {});
        if (res.status === 429) {
          setNotifySheetMsg("发送太频繁，请几秒后再试。", "err");
          return;
        }
        if (!res.ok) {
          setNotifySheetMsg(friendlyErrorMessage(res.json.error, res.json.message), "err");
          return;
        }
        var d = res.json || {};
        if (typeof d.push_subscribed === "boolean") {
          pushSubscribed = d.push_subscribed;
          syncPushPromptBar();
        }
        if (d.sent) {
          setNotifySheetMsg("测试通知已发出，请锁屏查看。", "ok");
          return;
        }
        if (d.reason === "no_subscription") {
          pushSubscribed = false;
          renderNotifySheet();
          setNotifySheetMsg("中继尚未保存推送订阅，请重新开启推送通知。", "err");
          return;
        }
        if (d.removed) {
          pushSubscribed = false;
          renderNotifySheet();
          setNotifySheetMsg(
            "原推送订阅已失效（HTTP " + (d.status != null ? d.status : 410) + "），请重新订阅。",
            "err"
          );
          return;
        }
        var detail = d.status != null ? "HTTP " + d.status : String(d.reason || "网络异常");
        setNotifySheetMsg("测试通知未送达（" + detail + "）", "err");
      } catch (err) {
        setNotifySheetMsg(
          "测试通知发送失败（" + ((err && err.message) || "网络异常") + "）",
          "err"
        );
      } finally {
        testPushInFlight = false;
        var curBtn = btn && btn.isConnected ? btn : document.getElementById("loa-btn-test-push");
        if (curBtn) {
          curBtn.disabled = false;
          curBtn.textContent = "发送测试通知";
        }
      }
    }

    async function subscribeWebPushOnTap(opts) {
      var fromPrompt = Boolean(opts && opts.fromPrompt);
      if (!fromPrompt) setNotifySheetMsg("");
      try {
        if (typeof root.Notification === "undefined") {
          if (!fromPrompt) {
            setNotifySheetMsg("当前浏览器不支持推送通知。请从 iPhone 主屏幕打开 LoA。", "err");
          }
          return;
        }
        // Must be called directly before any await so iOS recognizes the tap gesture.
        var perm = await root.Notification.requestPermission();
        syncPushPromptBar();
        if (perm !== "granted") {
          if (!fromPrompt) {
            renderNotifySheet();
            setNotifySheetMsg("通知权限未开启。请在 iPhone「设置 → 通知 → LoA」中允许通知后再试。", "err");
          }
          return;
        }
        if (!("serviceWorker" in navigator)) {
          if (!fromPrompt) {
            setNotifySheetMsg("Service Worker 不可用，无法订阅推送。请刷新页面后重试。", "err");
          }
          return;
        }
        var reg = await navigator.serviceWorker.ready;
        if (!reg || !reg.pushManager) {
          if (!fromPrompt) {
            setNotifySheetMsg("当前环境不支持 Web Push。请确认系统版本 >= iOS 16.4 且从主屏幕启动。", "err");
          }
          return;
        }
        var keyRes = await apiJson("GET", "/api/push/vapid-public-key");
        if (!keyRes.ok || !keyRes.json.public_key) {
          if (!fromPrompt) {
            setNotifySheetMsg(friendlyErrorMessage(keyRes.json.error, keyRes.json.message), "err");
          }
          return;
        }
        var sub = await ensurePushSubscriptionMatchesVapid(reg, keyRes.json.public_key);
        var subJson = sub.toJSON();
        var saveRes = await apiJson("POST", "/api/push/subscribe", {
          endpoint: subJson.endpoint,
          keys: subJson.keys,
        });
        if (!saveRes.ok) {
          if (!fromPrompt) {
            setNotifySheetMsg(friendlyErrorMessage(saveRes.json.error, saveRes.json.message), "err");
          }
          return;
        }
        pushSubscribed = true;
        pushAutoSyncDoneThisLoad = true;
        void syncPushKeysToPc(subJson.keys);
        syncPushPromptBar();
        var sheet = document.getElementById("loa-notify-sheet");
        if (sheet && !sheet.hidden) {
          renderNotifySheet();
          setNotifySheetMsg("推送通知已开启。", "ok");
        } else if (fromPrompt) {
          showBriefToast("推送通知已开启");
        }
      } catch (err) {
        if (!fromPrompt) {
          setNotifySheetMsg(
            "订阅推送失败（" + ((err && err.message) || "unknown") + "）。请确认已从主屏幕打开并检查网络后重试。",
            "err"
          );
        } else {
          showBriefToast("开启通知失败，请在菜单「推送通知」重试");
        }
      } finally {
        if (!fromPrompt) {
          // Leave message visible.
        }
      }
    }

    // ---- Visibility, Pageshow & Online: Shared Foreground Recovery + Hidden Pause (Items 7 & 8) ----

    function handlePageHidden() {
      clearAutoFaceIdFocusWaiter();
      abortPendingAutoFaceId();
      manualLockSuppressAuto = false;
      autoFaceIdDoneForVisibleCycle = false;

      if (awaySinceMs === null) {
        awaySinceMs = Date.now();
      }
      clearRecoveryProbeTimer();
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      if (wsOpen) {
        sendWsJson({ type: "watch_session", conv_key: null });
        sendWsJson({ type: "presence", state: "away" });
      } else if (!locked && peer) {
        fireSimplePost("/api/auth/away", { keepalive: true });
      }
    }

    function runForegroundRecovery() {
      if (document.hidden || revoked) return;
      // Step 1: Check 5-minute away lock FIRST — never extend an expired lock!
      if (!locked && awaySinceMs !== null && Date.now() - awaySinceMs >= idleLockMs) {
        clearRecoveryProbeTimer();
        renderLockGate("离开页面超过 5 分钟，已自动锁定。请使用面容 ID 解锁。", { auto: true });
        return;
      }
      if (locked && activeGateMode === "locked") {
        maybeScheduleAutoFaceId();
        return;
      }
      if (locked || !peer) return;
      awaySinceMs = null;

      // Step 2: Deduplicate concurrent visibilitychange / pageshow / online triggers.
      if (recoveryInFlight) return;
      recoveryInFlight = true;
      reconnectAttempts = 0;
      liveStateConfirmedForConn = false;

      // Show allowed cached snapshot immediately as read-only while confirming live state.
      if (latestSnapshot) {
        emitSnapshotToUiSync(latestSnapshot, { online: pcOnline, liveSynced: false, stale: false });
      }

      if (!wsOpen) {
        // Immediate socket rebuild (zero 30s backoff!).
        recoveryInFlight = false;
        connectWebSocket();
        return;
      }

      // Step 3: Demand an authenticated answer within ~3 s; rebuild WS at once on timeout!
      sendWsJson({ type: "presence", state: "active" });
      void (async function () {
        try {
          var encs = getSupportedEncodings();
          var feats = ROUTE_MAP_FEATURES.slice();
          sendWsJson({ type: "client_capabilities", capabilities: { encodings: encs, features: feats } });
          var helloEnvs = await peer.seal(
            "hello",
            peer.buildHelloPayload({
              lastReceiptRelaySeq: persistedReceiptRelaySeq,
              encodings: encs,
              features: feats,
            })
          );
          for (var hi = 0; hi < helloEnvs.length; hi++) {
            sendWsJson({ type: "envelope", envelope: helloEnvs[hi] });
          }
          if (activeWatchedSessionKey) {
            void sendWatchSessionToRelay(activeWatchedSessionKey);
          }
          sendWsJson({
            type: "receipt_sync_request",
            since_relay_seq: persistedReceiptRelaySeq,
            limit: 200,
          });
        } catch (_e) {}
      })();

      if (recoveryProbeTimer) clearTimeout(recoveryProbeTimer);
      recoveryProbeTimer = setTimeout(function () {
        recoveryProbeTimer = null;
        recoveryInFlight = false;
        if (!locked && !revoked && peer && !document.hidden && !liveStateConfirmedForConn) {
          reconnectAttempts = 0;
          connectWebSocket();
        }
      }, 3000);
    }

    function wireGlobalListeners() {
      document.addEventListener("visibilitychange", function () {
        if (document.hidden) {
          handlePageHidden();
        } else {
          runForegroundRecovery();
          syncPushPromptBar();
          if (!pushSubscribed && getNotificationPermission() === "granted") {
            schedulePostSnapshotPushCheck();
          }
        }
      });

      root.addEventListener("pagehide", function () {
        handlePageHidden();
      });

      root.addEventListener("pageshow", function (ev) {
        if (!document.hidden) {
          if (locked && activeGateMode === "locked") {
            maybeScheduleAutoFaceId();
          } else if ((ev && ev.persisted) || !wsOpen || !liveStateConfirmedForConn) {
            runForegroundRecovery();
          }
        }
      });

      root.addEventListener("online", function () {
        if (!document.hidden) {
          runForegroundRecovery();
        }
      });

      if ("serviceWorker" in navigator) {
        navigator.serviceWorker.addEventListener("message", function (ev) {
          var d = ev.data;
          if (d && d.type === "loa.openConversationByKey" && typeof d.conv_key === "string") {
            // If SW deadline already expired, SW has fallen back to openWindow; do not double-open.
            if (typeof d.deadline_ms === "number" && Date.now() > d.deadline_ms) {
              return;
            }
            // Acknowledge immediately so SW does not fire the fallback deep link.
            if (d.tap_id) {
              var ackMsg = { type: "loa.openConversationAck", tap_id: d.tap_id };
              try {
                if (ev.ports && ev.ports[0]) {
                  ev.ports[0].postMessage(ackMsg);
                }
              } catch (_e) {}
              try {
                if (navigator.serviceWorker.controller) {
                  navigator.serviceWorker.controller.postMessage(ackMsg);
                }
              } catch (_e2) {}
            }
            var intent = setPendingOpenIntent(d.conv_key, {
              trigger: "tap",
              startedAtMs: nowPerfMs(),
              tapId: d.tap_id || null,
              fromColdBoot: false,
            });
            if (intent && !locked && !activeGateMode) {
              tryOpenPendingConvKey();
            }
          }
        });
      }

      var notifyBtn = document.getElementById("loa-btn-notify");
      if (notifyBtn) {
        notifyBtn.addEventListener("click", function () {
          var shellMenu = document.getElementById("loa-shell-menu");
          if (shellMenu) shellMenu.hidden = true;
          var moreBtn = document.getElementById("loa-btn-more");
          if (moreBtn) moreBtn.setAttribute("aria-expanded", "false");
          var sheet = document.getElementById("loa-notify-sheet");
          if (!sheet) return;
          if (sheet.hidden) {
            renderNotifySheet();
            sheet.hidden = false;
          } else {
            sheet.hidden = true;
          }
        });
      }

      var lockBtn = document.getElementById("loa-btn-lock");
      if (lockBtn) {
        lockBtn.addEventListener("click", function () {
          var shellMenu = document.getElementById("loa-shell-menu");
          if (shellMenu) shellMenu.hidden = true;
          var moreBtn = document.getElementById("loa-btn-more");
          if (moreBtn) moreBtn.setAttribute("aria-expanded", "false");
          manualLockSuppressAuto = true;
          fireSimplePost("/api/auth/lock");
          renderLockGate("你已手动锁定会话。请使用面容 ID 重新解锁。", { auto: false });
        });
      }
    }

    // ---- Main Startup / Bootstrap Flow ----

    async function applyInitialConversationFromVerify(initConv) {
      if (!initConv || !peer) return false;
      var intent = pendingOpenIntent;
      var ck = initConv.conv_key || (intent ? intent.convKey : null);
      if (intent && ck && ck !== intent.convKey) return false;
      var trig = intent ? intent.trigger : "cold";
      var startMs = intent ? intent.startedAtMs : nowPerfMs();
      if (initConv.status === "page" && Array.isArray(initConv.envelopes) && initConv.envelopes.length > 0) {
        var finalOpened = null;
        for (var i = 0; i < initConv.envelopes.length; i++) {
          try {
            var res = await peer.open(initConv.envelopes[i], { source: "cache" });
            if (res.complete) finalOpened = res;
          } catch (_e) {
            return false;
          }
        }
        if (finalOpened && finalOpened.type === "conversation_page" && finalOpened.payload && finalOpened.payload.session_key) {
          schedulePersistPeerState();
          var page = finalOpened.payload;
          var rMeta = {
            conv_key: ck,
            page_key: initConv.page_key || (finalOpened.hdr && finalOpened.hdr.meta && finalOpened.hdr.meta.page_key) || null,
            as_of_rev: Number(initConv.as_of_rev || page.as_of_rev || 0),
            page_tag: initConv.page_tag || (finalOpened.hdr && finalOpened.hdr.meta && finalOpened.hdr.meta.page_tag) || null,
          };
          if (ck) updateConvKeyIndex(ck, page.session_key, rMeta);
          void saveCachedPage(page, "latest", rMeta);
          openConversationImmediatelyWithPage(page, {
            source: "relay",
            trigger: trig,
            startedAtMs: startMs,
          });
          return true;
        }
        return false;
      }
      if (initConv.status === "unchanged" && ck && convKeyIndex[ck] && convKeyIndex[ck].session_key) {
        var localPage = await getCachedPage(convKeyIndex[ck].session_key, null, null);
        if (localPage) {
          openConversationImmediatelyWithPage(localPage, {
            source: "local",
            trigger: trig,
            startedAtMs: startMs,
          });
          return true;
        }
      }
      return false;
    }

    async function finishAuthenticatedBoot(st, opts) {
      var o = opts || {};
      var bId = o.buildIdHeader || st.build_id;
      if (bId) {
        if (await maybeTriggerBuildSelfUpdate(bId)) return;
      }
      if (typeof st.idle_lock_ms === "number" && st.idle_lock_ms >= 1000) {
        idleLockMs = st.idle_lock_ms;
      }
      if (typeof st.push_subscribed === "boolean") {
        pushSubscribed = st.push_subscribed;
      }
      pcOnline = Boolean(st.pc_online);

      if (!st.paired) {
        if (peer && (await verifySignedRevocationForActivePeer(st.latest_revocation))) {
          await handleDeviceRevoked();
          return;
        }
        if (!deviceRecord) {
          renderPairingGate(false);
          return;
        }
        if (st.revoked) {
          await handleDeviceRevoked();
          return;
        }
        renderPairingGate(false);
        return;
      }

      if (!peer || (st.device_id && peer.session.deviceId !== st.device_id)) {
        if (deviceRecord) {
          await handleDeviceRevoked();
          return;
        }
        showAuthGate(
          "already_paired",
          '<div class="loa-gate-card">' +
            '<div class="loa-gate-eyebrow is-danger">单设备限制</div>' +
            '<h1 class="loa-gate-title">电脑已配对另一台手机</h1>' +
            '<p class="loa-gate-desc">为保证安全，每台电脑同时只能绑定一台手机。下一步：请在电脑「设置 → 远程访问」点「撤销」原设备，再回来重新配对。</p>' +
            '<div class="loa-gate-actions">' +
              '<button type="button" class="loa-gate-btn is-primary" id="loa-btn-recheck-pair">撤销后点此重试</button>' +
            '</div>' +
          '</div>'
        );
        var rcp = document.getElementById("loa-btn-recheck-pair");
        if (rcp) rcp.addEventListener("click", function () { void bootstrapFlow(); });
        return;
      }

      // Ready & authenticated: reveal UI without double-opening before verify's initial_conversation wins!
      fastBootActive = false;
      fastBootSettled = true;
      hideAuthGate({ skipAutoOpen: true });
      var verifyHandled = false;
      if (st.initial_conversation) {
        verifyHandled = await applyInitialConversationFromVerify(st.initial_conversation);
      }
      if (!o.alreadyConnectingWs || !ws) {
        connectWebSocket();
      }
      await loadCachedSnapshotAndReceipts({
        suppressAutoOpen: Boolean(pendingOpenIntent),
      });
      if (!verifyHandled && pendingOpenIntent && !pendingOpenIntent.awaitingServerPush) {
        tryOpenPendingConvKey();
      }
      scheduleSplitPageBuildCheck();
    }

    function renderConnectionNotAcceptedGate(kind) {
      fastBootActive = false;
      closeWs();
      var isRejected = kind === "rejected";
      var eyebrow = isRejected ? "连接或配对未被接受" : "无法连接中继";
      var title = isRejected ? "连接或配对未被接受" : "暂时连不上中继服务器";
      var desc = isRejected
        ? "中继没有接受当前连接或设备配对（本机配对数据与离线记录均未删除）。请先点击重试；如确认需要重新绑定，再选择重新配对。"
        : SITE_CFG.isSplitMode
          ? "当前无法连接到中继服务器（本机配对数据与离线记录均未删除）。请检查手机网络后点击重试；如确认需要重新绑定，可选择重新配对。"
          : "请确认手机代理（Shadowrocket）已开启且节点正常，然后点击重试。";
      var secondaryHtml =
        isRejected || SITE_CFG.isSplitMode
          ? '<button type="button" class="loa-gate-btn" id="loa-btn-repair-fallback">重新配对</button>'
          : "";
      showAuthGate(
        isRejected ? "gate_rejected" : "offline_error",
        '<div class="loa-gate-card">' +
          '<div class="loa-gate-eyebrow' + (isRejected ? " is-danger" : "") + '">' + esc(eyebrow) + '</div>' +
          '<h1 class="loa-gate-title">' + esc(title) + '</h1>' +
          '<p class="loa-gate-desc">' + esc(desc) + '</p>' +
          '<div class="loa-gate-actions">' +
            '<button type="button" class="loa-gate-btn is-primary" id="loa-btn-retry-boot">重新连接</button>' +
            secondaryHtml +
          '</div>' +
        '</div>'
      );
      updateStatusBar();
      var rb = document.getElementById("loa-btn-retry-boot");
      if (rb) rb.addEventListener("click", function () { void bootstrapFlow(); });
      var rp = document.getElementById("loa-btn-repair-fallback");
      if (rp) rp.addEventListener("click", function () { renderPairingGate(false); });
    }

    async function bootstrapFlow() {
      var isFramed = false;
      try {
        isFramed = Boolean(root.top && root.self && root.top !== root.self);
      } catch (_e) {
        isFramed = true;
      }
      if (isFramed) {
        showAuthGate(
          "framed",
          '<div class="loa-gate-card">' +
            '<div class="loa-gate-eyebrow is-danger">安全拦截</div>' +
            '<h1 class="loa-gate-title">不允许在嵌套框架中打开 LoA</h1>' +
            '<p class="loa-gate-desc">请直接在新标签页或主屏幕图标中打开本页面。</p>' +
          '</div>'
        );
        return;
      }

      if (isIosBrowserTab()) {
        renderSafariHomeScreenGate();
        return;
      }

      // Same-origin mode, or split mode with cached gate: fire status IMMEDIATELY in parallel with ESM + IDB!
      // Split mode without a stored gate MUST NOT contact the relay before scanning a QR code.
      var authStatusPromise = null;
      if (!SITE_CFG.isSplitMode) {
        authStatusPromise = apiJson("GET", "/api/auth/status?login_options=1").then(
          function (val) { return { ok: true, value: val }; },
          function (err) { return { ok: false, error: err }; }
        );
      } else {
        activeRelayGate = activeRelayGate || readCachedRelayGate();
        if (activeRelayGate) {
          authStatusPromise = apiJson("POST", "/api/auth/status", { login_options: true }, { gate: activeRelayGate }).then(
            function (val) { return { ok: true, value: val }; },
            function (err) { return { ok: false, error: err }; }
          );
        }
      }

      var initPair = await Promise.all([
        loadTransportModule(),
        db ? Promise.resolve(db) : openDb(),
      ]);
      var mod = initPair[0];
      var openedFreshDb = !db;
      if (!db) {
        db = initPair[1];
      }

      var kvLoaded = await Promise.all([
        idbGet(db, "kv", "active_device").catch(function () { return null; }),
        idbGet(db, "kv", "conv_key_index").catch(function () { return null; }),
      ]);
      deviceRecord = kvLoaded[0];
      // Only probe IndexedDB CryptoKey support when not yet paired; an existing active_device already proved it.
      if (openedFreshDb && !deviceRecord) {
        var probe = await probeCryptoKeyIdbSupport(db);
        if (!probe.ok) {
          renderUnsupportedStorageGate(probe.reason);
          return;
        }
      }
      if (kvLoaded[1] && typeof kvLoaded[1] === "object") {
        convKeyIndex = kvLoaded[1];
        for (var idxCk in convKeyIndex) {
          if (Object.prototype.hasOwnProperty.call(convKeyIndex, idxCk)) {
            var idxRec = convKeyIndex[idxCk];
            if (idxRec && idxRec.session_key) {
              convKeyToSessionKey[idxCk] = idxRec.session_key;
              sessionKeyToConvKey[idxRec.session_key] = idxCk;
            }
          }
        }
      }
      if (deviceRecord && deviceRecord.session && !peer) {
        try {
          peer = new mod.TransportPeer(deviceRecord.session, deviceRecord.peerState || {});
          lastReceiptRelaySeq = Number(deviceRecord.lastReceiptRelaySeq || 0);
          persistedReceiptRelaySeq = lastReceiptRelaySeq;
        } catch (_e) {
          peer = null;
        }
      }

      if (SITE_CFG.isSplitMode) {
        if (deviceRecord && typeof deviceRecord.relayGate === "string" && deviceRecord.relayGate.length > 0) {
          if (activeRelayGate !== deviceRecord.relayGate) {
            activeRelayGate = deviceRecord.relayGate;
            writeCachedRelayGate(activeRelayGate);
            // If cached localStorage gate differed from IDB record, re-query with IDB gate.
            authStatusPromise = apiJson("POST", "/api/auth/status", { login_options: true }, { gate: activeRelayGate }).then(
              function (val) { return { ok: true, value: val }; },
              function (err) { return { ok: false, error: err }; }
            );
          }
        }
        if (!activeRelayGate) {
          // No stored gate -> go straight to scan-to-pair without contacting the relay at all.
          renderPairingGate(true);
          return;
        }
        if (!authStatusPromise) {
          authStatusPromise = apiJson("POST", "/api/auth/status", { login_options: true }, { gate: activeRelayGate }).then(
            function (val) { return { ok: true, value: val }; },
            function (err) { return { ok: false, error: err }; }
          );
        }
      }

      // When paired, start /ws/phone (with open_conv_key) IN PARALLEL with /api/auth/status.
      // Unlocked sessions finish in 1 RTT via WS without waiting for /api/auth/status;
      // locked sessions reject WS with 401 (zero ciphertext!) while /api/auth/status returns login_options in the same 1st RTT!
      var startedFastWs = false;
      fastBootSettled = false;
      if (peer && !locked && !revoked) {
        fastBootActive = true;
        startedFastWs = true;
        connectWebSocket({ fastBoot: true });
      }

      var stWrap = await authStatusPromise;
      var stRes;
      if (stWrap.ok) {
        stRes = stWrap.value;
      } else {
        fastBootActive = false;
        if (fastBootSettled) return;
        // Offline startup: if we have an unlocked paired session, allow offline reading (snapshot or cached conversation).
        if (peer && !locked) {
          if (pendingOpenIntent) pendingOpenIntent.awaitingServerPush = false;
          hideAuthGate();
          await loadCachedSnapshotAndReceipts();
          updateStatusBar();
          scheduleReconnect();
          return;
        }
        renderConnectionNotAcceptedGate("network");
        return;
      }

      // Empty 404 or rejected response (e.g. wrong/revoked gate in split mode) MUST NEVER erase pairing!
      if (!stRes.ok) {
        if (fastBootSettled && stRes.status !== 404) return;
        fastBootSettled = false;
        renderConnectionNotAcceptedGate("rejected");
        return;
      }

      var st = stRes.json || {};
      if (stRes.buildId || st.build_id) {
        if (await maybeTriggerBuildSelfUpdate(stRes.buildId || st.build_id)) return;
      }
      if (typeof st.idle_lock_ms === "number" && st.idle_lock_ms >= 1000) {
        idleLockMs = st.idle_lock_ms;
      }
      if (typeof st.push_subscribed === "boolean") {
        pushSubscribed = st.push_subscribed;
      }
      pcOnline = Boolean(st.pc_online);

      if (!st.has_passkey) {
        fastBootActive = false;
        closeWs();
        if (deviceRecord && !SITE_CFG.isSplitMode) {
          await idbClearAll(db).catch(function () {});
          deviceRecord = null;
          peer = null;
        }
        renderPairingGate(true);
        return;
      }

      if (!st.authenticated) {
        fastBootActive = false;
        closeWs();
        preloadedLoginOptions = st.login_options || null;
        renderLockGate(
          st.locked
            ? "离开超过 5 分钟，会话已自动锁定。请使用面容 ID 解锁。"
            : "请使用面容 ID 验证身份后继续。",
          { auto: true }
        );
        return;
      }

      // If fast-boot WebSocket already received relay_ready and opened the UI, do not reconnect or overwrite!
      if (fastBootSettled) {
        return;
      }

      await finishAuthenticatedBoot(st, {
        buildIdHeader: stRes.buildId,
        alreadyConnectingWs: startedFastWs,
      });
    }

    var transport = {
      name: "loa-vps-relay",
      isFake: false,
      connect: function (context) {
        ctx = context;
        if (ctx.params && ctx.params.openConvKey) {
          setPendingOpenIntent(ctx.params.openConvKey, {
            trigger: "cold",
            startedAtMs: bootStartedAtMs,
            tapId: ctx.params.tapId || null,
            fromColdBoot: true,
          });
        }
        wireGlobalListeners();
        return bootstrapFlow();
      },
      send: function (msg) {
        if (!msg || typeof msg !== "object") return;
        if (msg.type === "ready") {
          if (latestSnapshot) {
            emitSnapshotToUiSync(latestSnapshot, { online: pcOnline && wsOpen, stale: false });
          } else if (peer && !locked && !revoked && !wsOpen && !ws) {
            connectWebSocket();
          }
          return;
        }
        if (msg.type === "ping") {
          ctx.emit({ type: "pong", seq: msg.seq, hostId: "loa-vps-relay" });
          return;
        }
        if (msg.type === "remote.watchConversation") {
          var nextWatch = typeof msg.session_key === "string" && msg.session_key ? msg.session_key : null;
          activeWatchedSessionKey = nextWatch;
          void sendWatchSessionToRelay(nextWatch);
          return;
        }
        if (msg.type === "remote.readConversation" && msg.request) {
          void handlePageReadConversation(msg.request);
          return;
        }
        if (msg.type === "remote.listCommands" && msg.session_key) {
          if (wsOpen && pcOnline && peer) {
            void (async function () {
              try {
                var reqPayload = {
                  request_id: msg.request_id || "cmd_" + Date.now(),
                  session_key: msg.session_key,
                };
                if (msg.if_none_match) reqPayload.if_none_match = msg.if_none_match;
                var envs = await peer.seal("commands_request", reqPayload);
                schedulePersistPeerState();
                for (var ci = 0; ci < envs.length; ci++) {
                  sendWsJson({ type: "envelope", envelope: envs[ci] });
                }
              } catch (_e) {}
            })();
          }
          return;
        }
        if (msg.type === "remote.submit" && msg.operation) {
          void handlePageSubmit(msg.operation);
          return;
        }
        if (root.LoaSnapshotModel && typeof root.LoaSnapshotModel.handleLocalHostMessage === "function") {
          root.LoaSnapshotModel.handleLocalHostMessage(msg, {
            emit: ctx.emit,
            submitOperation: function (op) {
              void handlePageSubmit(op);
            },
            getIdentity: function () {
              if (!latestSnapshot || !peer) return null;
              return {
                machine_id: latestSnapshot.machine_id,
                store_id: latestSnapshot.store_id,
                online: wsOpen && pcOnline,
              };
            },
            getScoreModel: function () {
              return latestSnapshot ? latestSnapshot.model : null;
            },
            reemitState: function () {
              if (latestSnapshot) {
                emitSnapshotToUiSync(latestSnapshot, { online: pcOnline && wsOpen, stale: false });
              }
            },
            getCachedConversationPage: function (sessionKey) {
              return getCachedPage(sessionKey, null, null);
            },
            openRouteMap: function (cardId) {
              void openPhoneRouteMap(cardId);
            },
            onStyleChanged: function (nextStyle) {
              if (root.LoaRemoteApp && typeof root.LoaRemoteApp.syncStyleUi === "function") {
                root.LoaRemoteApp.syncStyleUi(nextStyle);
              }
            },
          });
        }
      },
      disconnect: function () {
        stopCamera();
        closeWs();
      },
    };

    // Read-only diagnostic surface for automated verification (never weakens crypto or auth).
    root.__LOA_RELAY_TRANSPORT__ = {
      getDiagnostics: function () {
        return {
          buildId: getLocalBuildId(),
          gateMode: activeGateMode,
          wsOpen: wsOpen,
          pcOnline: pcOnline,
          locked: locked,
          revoked: revoked,
          paired: Boolean(peer),
          deviceId: peer ? peer.session.deviceId : null,
          pairingGen: peer ? peer.session.pairingGen : null,
          keysNonExtractable: Boolean(
            peer &&
              peer.session.localSignPrivateKey.extractable === false &&
              peer.session.encryptKey.extractable === false &&
              peer.session.decryptKey.extractable === false &&
              peer.session.tagKey.extractable === false
          ),
          bytesSent: bytesSent,
          bytesReceived: bytesReceived,
          convKeyCount: Object.keys(convKeyToSessionKey).length,
          convKeys: Object.assign({}, convKeyToSessionKey),
          hasManifest: Boolean(latestManifest),
          pushSubscribed: pushSubscribed,
          showReplyContent: showReplyContent,
          pushSubKeyId: lastPushSubKeys ? lastPushSubKeys.sub_key_id : null,
          faceIdInFlight: Boolean(faceIdInFlight),
          manualLockSuppressAuto: manualLockSuppressAuto,
          pushAutoSyncDoneThisLoad: pushAutoSyncDoneThisLoad,
          routeMapAssetsLoaded: Boolean(root.LoaRouteMap),
          relaySupportsRouteMap: relaySupportsRouteMap,
          relaySupportsRelayFirst: relaySupportsRelayFirst,
          liveStateConfirmed: liveStateConfirmedForConn,
          lastOpenTiming: lastOpenTiming,
          pcSupportsRouteMap: pcSupportsRouteMap,
          pcSupportsRouteMapV3: pcSupportsRouteMapV3,
        };
      },
      openConversationByConvKey: function (convKey, opts) {
        var o = opts || {};
        var intent = setPendingOpenIntent(convKey, {
          trigger: o.trigger || "tap",
          startedAtMs: nowPerfMs(),
          tapId: o.tapId || null,
          fromColdBoot: false,
        });
        if (intent && !locked && !activeGateMode) {
          tryOpenPendingConvKey();
        }
      },
      triggerLockCheck: function () {
        if (awaySinceMs !== null && Date.now() - awaySinceMs >= idleLockMs) {
          renderLockGate("离开页面超过 5 分钟，已自动锁定。请使用面容 ID 解锁。", { auto: true });
        }
      },
    };

    return transport;
  }

  root.LoaRemoteTransport = createRelayTransport();
})(window);
