/* LordOfAgent Remote — Small Message Adapter & Single Transport Plug-in Point.
 *
 * Reuses extension/media/ui/shared.js unchanged by providing `window.__LOA_ADAPTER__`
 * with the same `{ postMessage, getState, setState }` interface as VS Code's acquireVsCodeApi().
 *
 * VPS lane plug-in point:
 *   Provide `window.LoaRemoteTransport` before boot.js runs, OR call
 *   `window.LoaRemoteApp.setTransport(transport)` at runtime.
 *
 * Transport interface:
 *   {
 *     name: string,                        // e.g. "vps-relay" or "fake-fixtures"
 *     isFake?: boolean,                    // true hides nothing; false/omitted hides fixture switcher
 *     connect(ctx): void | Promise<void>,  // ctx = { emit(msg), setStatus(status), authGateEl }
 *     send(msg): void,                     // handles page -> host messages (ready, remote.*, saveRemoteDraft, ping, ...)
 *     disconnect?(): void,
 *     // Optional hooks exposed by VPS lane for login / pairing flows:
 *     login?(credentials): Promise<any>,
 *     pair?(code): Promise<any>,
 *     logout?(): Promise<void>,
 *   }
 */
(function (root) {
  "use strict";

  var LEGACY_STATE_KEY = "loa_remote_adapter_state_v1";
  var SHARED_STATE_KEY = "loa.remote.v1";
  var inMemoryState = null;
  var activeTransport = null;
  var connected = false;
  var pendingOutbox = [];
  var statusListeners = [];
  var lastStatus = { state: "idle", label: "未连接", online: false };

  function readQueryParams() {
    var out = {};
    try {
      var sp = new URLSearchParams(root.location.search || "");
      sp.forEach(function (v, k) {
        out[k] = v;
      });
    } catch (_e) {}
    return out;
  }

  var params = readQueryParams();

  function isInitialPhonePortrait() {
    if (params.surface === "sidebar") return true;
    if (params.surface === "monitor") return false;
    var w = root.innerWidth || 390;
    return w <= 520;
  }

  function isPhoneViewport() {
    if (params.phone === "1" || params.phone === "true") return true;
    if (params.phone === "0" || params.phone === "false") return false;
    var w = root.innerWidth || 1280;
    var h = root.innerHeight || 800;
    var coarse = false;
    try {
      coarse = typeof root.matchMedia === "function" && root.matchMedia("(pointer: coarse)").matches;
    } catch (_e) {}
    return coarse || w <= 520 || (w <= 920 && h <= 460);
  }

  function loadPersistedState() {
    if (inMemoryState && typeof inMemoryState === "object") {
      return inMemoryState;
    }
    try {
      // Single-writer storage: shared.js persists to loa.remote.v1; fall back once to legacy key if migrating.
      var raw = root.localStorage.getItem(SHARED_STATE_KEY);
      if (raw) {
        inMemoryState = JSON.parse(raw);
        return inMemoryState;
      }
      var legacyRaw = root.localStorage.getItem(LEGACY_STATE_KEY);
      if (legacyRaw) {
        inMemoryState = JSON.parse(legacyRaw);
        try {
          root.localStorage.removeItem(LEGACY_STATE_KEY);
        } catch (_rmErr) {}
        return inMemoryState;
      }
    } catch (_e) {}
    return null;
  }

  function savePersistedState(st) {
    // Keep in-memory only on the Web PWA so shared.js performs ONE debounced localStorage write (no double write).
    inMemoryState = st || {};
  }

  function emitToPage(msg) {
    if (!msg || typeof msg !== "object") return;
    root.dispatchEvent(new MessageEvent("message", { data: msg }));
  }

  function notifyStatus(st) {
    lastStatus = Object.assign({ state: "connected", label: "已连接", online: true }, st || {});
    for (var i = 0; i < statusListeners.length; i++) {
      try {
        statusListeners[i](lastStatus);
      } catch (_e) {}
    }
  }

  function flushPendingOutbox() {
    if (!activeTransport || !connected || pendingOutbox.length === 0) return;
    var queued = pendingOutbox.slice();
    pendingOutbox = [];
    for (var i = 0; i < queued.length; i++) {
      try {
        activeTransport.send(queued[i]);
      } catch (_e) {}
    }
  }

  function setTransport(transport) {
    if (activeTransport && typeof activeTransport.disconnect === "function") {
      try {
        activeTransport.disconnect();
      } catch (_e) {}
    }
    activeTransport = transport || null;
    connected = false;

    var authGateEl = document.getElementById("loa-auth-gate");
    if (authGateEl) {
      authGateEl.hidden = true;
      authGateEl.innerHTML = "";
    }

    if (!activeTransport) {
      notifyStatus({ state: "idle", label: "未连接", online: false });
      return;
    }

    function markConnected() {
      if (connected || activeTransport !== transport) return;
      connected = true;
      flushPendingOutbox();
    }

    var ctx = {
      emit: emitToPage,
      setStatus: notifyStatus,
      onReady: markConnected,
      authGateEl: authGateEl,
      params: params,
    };

    try {
      var res = activeTransport.connect(ctx);
      if (res && typeof res.then === "function") {
        res.then(markConnected, function (err) {
          notifyStatus({
            state: "error",
            label: "连接失败：" + String((err && err.message) || err || "未知错误"),
            online: false,
          });
        });
      } else {
        markConnected();
      }
    } catch (err) {
      notifyStatus({
        state: "error",
        label: "连接失败：" + String((err && err.message) || err || "未知错误"),
        online: false,
      });
    }
  }

  // Adapter consumed directly by extension/media/ui/shared.js
  root.__LOA_ADAPTER__ = {
    postMessage: function (msg) {
      if (Array.isArray(root.__LOA_OUTBOX__)) {
        root.__LOA_OUTBOX__.push(msg);
      }
      if (typeof root.__LOA_ON_POST__ === "function") {
        root.__LOA_ON_POST__(msg);
      }
      if (activeTransport && connected) {
        activeTransport.send(msg);
      } else {
        pendingOutbox.push(msg);
      }
    },
    getState: loadPersistedState,
    setState: savePersistedState,
  };

  // Initial boot config consumed by extension/media/ui/shared.js
  var savedView =
    root.LoaSnapshotModel && root.LoaSnapshotModel.viewState
      ? root.LoaSnapshotModel.viewState.get()
      : null;
  var initStyle =
    params.style === "merged"
      ? "merged"
      : params.style === "score"
        ? "score"
        : savedView && savedView.uiStyle === "merged"
          ? "merged"
          : "score";
  var initSurface =
    params.surface === "sidebar"
      ? "sidebar"
      : params.surface === "monitor"
        ? "monitor"
        : savedView && (savedView.manualSurface === "sidebar" || savedView.manualSurface === "monitor")
          ? savedView.manualSurface
          : isInitialPhonePortrait()
            ? "sidebar"
            : "monitor";
  var initWinHours =
    savedView && (savedView.scoreWindowHours === 3 || savedView.scoreWindowHours === 8 || savedView.scoreWindowHours === 24)
      ? savedView.scoreWindowHours
      : 8;
  root.__LOA_BOOT__ = {
    surface: initSurface,
    uiStyle: initStyle,
    style: initStyle,
    hostHeartbeatMs: Number(params.heartbeatMs) > 0 ? Number(params.heartbeatMs) : 0, // Remote web transport handles online/offline via remote.live.online
    remote: {
      online: false,
      live_synced: false,
    },
    payload: {
      score: {
        now: Math.floor(Date.now() / 1000),
        live: true,
        windowHours: initWinHours,
        cards: [],
        convs: [],
        tasks: [],
        rts: [],
        quota: [],
        hand: [],
        staged: [],
      },
      cardGroups: [],
      viewModel: { cards: [] },
    },
    interaction: {
      interactionMotion: false,
    },
  };

  root.LoaRemoteApp = {
    params: params,
    isPhoneViewport: isPhoneViewport,
    setTransport: setTransport,
    getTransport: function () {
      return activeTransport;
    },
    getStatus: function () {
      return lastStatus;
    },
    onStatus: function (fn) {
      if (typeof fn === "function") {
        statusListeners.push(fn);
        fn(lastStatus);
      }
    },
    emit: emitToPage,
  };
})(window);
