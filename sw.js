/* loa-build-id: loa-41cf33056642 */
/* LordOfAgent Remote PWA Service Worker
 * Precaches the offline shell, shared /ui/ assets, and /transport/*.mjs.
 * Never caches /api/, /ws, /auth, /build-id.js, or any fake/fixture script.
 * Handles Web Push notifications (with opaque conv_key deep link) and build-id self-updates.
 */
"use strict";

try {
  importScripts("./build-id.js");
} catch (_e) {}

var BUILD_ID = self.__LOA_BUILD_ID__ || "dev";
var CACHE_NAME = "loa-remote-shell-" + BUILD_ID;
var SHELL_ASSETS = [
  "./",
  "./index.html",
  "./offline.html",
  "./build-id.js",
  "./site-config.js",
  "./app.css",
  "./snapshotModel.js",
  "./adapter.js",
  "./relayTransport.js",
  "./jsQR.js",
  "./boot.js",
  "./manifest.webmanifest",
  "./icon-knot.svg",
  "./icon-knot-180.png",
  "./icon-knot-192.png",
  "./icon-knot-512.png",
  "./ui/score.css",
  "./ui/merged.css",
  "./ui/interaction.css",
  "./ui/remote.css",
  "./ui/routeMap.css",
  "./ui/katex/katex.min.css",
  "./ui/katex/katex.min.js",
  "./ui/layoutRules.js",
  "./ui/instruments.js",
  "./ui/score.js",
  "./ui/merged.js",
  "./ui/routeMap.js",
  "./ui/shared.js",
  "./transport/index.mjs",
  "./transport/encoding.mjs",
  "./transport/crypto.mjs",
  "./transport/pairing.mjs",
  "./transport/replay.mjs",
  "./transport/envelope.mjs",
].concat(
  [
    "AMS-Regular",
    "Caligraphic-Bold",
    "Caligraphic-Regular",
    "Fraktur-Bold",
    "Fraktur-Regular",
    "Main-Bold",
    "Main-BoldItalic",
    "Main-Italic",
    "Main-Regular",
    "Math-BoldItalic",
    "Math-Italic",
    "SansSerif-Bold",
    "SansSerif-Italic",
    "SansSerif-Regular",
    "Script-Regular",
    "Size1-Regular",
    "Size2-Regular",
    "Size3-Regular",
    "Size4-Regular",
    "Typewriter-Regular",
  ].map(function (name) {
    return "./ui/katex/fonts/KaTeX_" + name + ".woff2";
  })
);

var PUSH_EVENT_LABELS = {
  turn_completed: "对话回复已完成",
  approval_needed: "有操作等待审批",
  input_needed: "会话等待你的输入",
  commander_completed: "主控任务已完成",
  worker_failed: "后台任务执行失败",
  roundtable_completed: "圆桌讨论已完成",
  task_overdue: "任务已超过预期时间",
  quota_low: "额度剩余偏低",
  pc_offline: "电脑端已离线",
  reply_failed: "远程回复未能发送",
  reply_unconfirmed: "远程回复状态未确认，请查看",
  test: "测试通知已送达",
};

self.addEventListener("install", function (event) {
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then(function (cache) {
        return Promise.all(
          SHELL_ASSETS.map(function (url) {
            // Skip the HTTP cache: static hosts let browsers reuse files for minutes after a new build.
            return cache.add(new Request(url, { cache: "reload" })).catch(function () {
              return null;
            });
          })
        );
      })
      .then(function () {
        return self.skipWaiting();
      })
  );
});

self.addEventListener("activate", function (event) {
  event.waitUntil(
    caches
      .keys()
      .then(function (keys) {
        return Promise.all(
          keys
            .filter(function (k) {
              return k !== CACHE_NAME;
            })
            .map(function (k) {
              return caches.delete(k);
            })
        );
      })
      .then(function () {
        return self.clients.claim();
      })
  );
});

var pendingNotificationAcks = Object.create(null);

function resolveNotificationAck(tapId) {
  if (!tapId || !pendingNotificationAcks[tapId]) return;
  var resolve = pendingNotificationAcks[tapId];
  delete pendingNotificationAcks[tapId];
  try {
    resolve(true);
  } catch (_e) {}
}

self.addEventListener("message", function (event) {
  var data = event.data;
  if (!data || typeof data !== "object") return;
  if (data.type === "loa.openConversationAck" && typeof data.tap_id === "string") {
    resolveNotificationAck(data.tap_id);
    return;
  }
  if (data.type === "LOA_PURGE_AND_UPDATE") {
    event.waitUntil(
      caches
        .keys()
        .then(function (keys) {
          return Promise.all(
            keys.map(function (k) {
              return caches.delete(k);
            })
          );
        })
        .then(function () {
          return self.skipWaiting();
        })
        .then(function () {
          if (event.source && typeof event.source.postMessage === "function") {
            event.source.postMessage({ type: "LOA_CACHE_PURGED", buildId: data.buildId || null });
          }
        })
    );
  }
});

self.addEventListener("push", function (event) {
  if (!event.data) {
    event.waitUntil(
      self.registration.showNotification("LoA 提醒", {
        body: "打开查看最新状态",
        icon: "./icon-knot-192.png",
        badge: "./icon-knot-192.png",
        tag: "loa-update",
        renotify: true,
        data: {
          event: "update",
          conv_key: null,
          notification_id: null,
        },
      })
    );
    return;
  }
  var payload = {};
  try {
    payload = event.data.json();
  } catch (_e) {
    try {
      payload = { event: String(event.data.text() || "") };
    } catch (_e2) {}
  }
  var evType = String(payload.event || "turn_completed");
  var title;
  var body;
  var tag;
  if (payload.v === 2 && typeof payload.title === "string" && payload.title) {
    // PC-encrypted RFC 8291 rich notification payload.
    title = payload.title;
    body =
      typeof payload.body === "string" && payload.body
        ? payload.body
        : PUSH_EVENT_LABELS[evType] || "有新的会话状态更新";
    tag =
      typeof payload.tag === "string" && payload.tag
        ? payload.tag
        : payload.conv_key
          ? "conv:" + String(payload.conv_key)
          : evType;
  } else {
    // Generic v1 fallback (pc_offline, test, or legacy relay / key-mismatch fallback).
    title = "LoA 提醒";
    body = PUSH_EVENT_LABELS[evType] || "有新的会话状态更新";
    tag = payload.conv_key
      ? "conv:" + String(payload.conv_key)
      : payload.notification_id || evType;
  }
  event.waitUntil(
    self.registration.showNotification(title, {
      body: body,
      icon: "./icon-knot-192.png",
      badge: "./icon-knot-192.png",
      tag: tag,
      renotify: Boolean(payload.conv_key || payload.tag),
      data: {
        event: evType,
        conv_key: payload.conv_key || null,
        notification_id: payload.notification_id || null,
      },
    })
  );
});

self.addEventListener("notificationclick", function (event) {
  event.notification.close();
  var data = (event.notification && event.notification.data) || {};
  var convKey = typeof data.conv_key === "string" && data.conv_key ? data.conv_key : null;
  var tapId = "tap_" + Date.now() + "_" + Math.random().toString(36).slice(2, 8);
  var targetUrl = convKey
    ? "./index.html?openConvKey=" + encodeURIComponent(convKey) + "&tapId=" + encodeURIComponent(tapId)
    : "./index.html";

  event.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then(function (list) {
      var targetClient = null;
      for (var i = 0; i < list.length; i++) {
        if (list[i] && "focus" in list[i]) {
          targetClient = list[i];
          break;
        }
      }
      if (!targetClient) {
        return self.clients.openWindow ? self.clients.openWindow(targetUrl) : undefined;
      }
      if (!convKey) {
        return targetClient.focus();
      }
      var ackPromise = new Promise(function (resolve) {
        var settled = false;
        var activePort = null;
        var finish = function (acked) {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          delete pendingNotificationAcks[tapId];
          if (activePort && typeof activePort.close === "function") {
            try { activePort.close(); } catch (_e) {}
            activePort = null;
          }
          resolve(acked);
        };
        pendingNotificationAcks[tapId] = function () { finish(true); };
        var deadlineMs = Date.now() + 900;
        var timer = setTimeout(function () { finish(false); }, 1050);
        var payload = {
          type: "loa.openConversationByKey",
          conv_key: convKey,
          tap_id: tapId,
          deadline_ms: deadlineMs,
          event: data.event || null,
          notification_id: data.notification_id || null,
        };
        var sendToClient = function () {
          try {
            if (typeof MessageChannel === "function") {
              var ch = new MessageChannel();
              activePort = ch.port1;
              ch.port1.onmessage = function (ev) {
                if (ev && ev.data && ev.data.type === "loa.openConversationAck") {
                  finish(true);
                }
              };
              targetClient.postMessage(payload, [ch.port2]);
            } else {
              targetClient.postMessage(payload);
            }
          } catch (_e) {
            try {
              targetClient.postMessage(payload);
            } catch (_e2) {
              finish(false);
            }
          }
        };
        Promise.resolve()
          .then(function () { return targetClient.focus(); })
          .then(sendToClient, sendToClient);
      });
      return ackPromise.then(function (acked) {
        if (!acked && self.clients.openWindow) {
          return self.clients.openWindow(targetUrl);
        }
        return undefined;
      });
    })
  );
});

self.addEventListener("fetch", function (event) {
  var req = event.request;
  if (!req || req.method !== "GET") return;
  var url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  // Never intercept relay/auth/API routes.
  if (
    url.pathname.indexOf("/api/") === 0 ||
    url.pathname.indexOf("/auth/") === 0 ||
    url.pathname.indexOf("/relay/") === 0 ||
    url.pathname.indexOf("/ws") === 0 ||
    url.pathname === "/healthz"
  ) {
    return;
  }

  // Serve cached build-id.js immediately for normal script loads (matching this SW's cached shell);
  // explicit no-store / cache-busted probes bypass SW cache so page-origin self-update sees live deploys.
  if (url.pathname === "/build-id.js") {
    if (req.cache === "no-store" || url.search) {
      event.respondWith(fetch(req));
      return;
    }
    event.respondWith(
      caches.match("./build-id.js").then(function (cached) {
        return cached || fetch(req);
      })
    );
    return;
  }

  if (req.mode === "navigate") {
    // Serve cached app shell immediately on cold tap; X-LoA-Build-Id on /api/auth/status & relay_ready triggers self-update.
    event.respondWith(
      caches.match("./index.html").then(function (cached) {
        if (cached) return cached;
        return fetch(req)
          .then(function (res) {
            if (res && res.ok) {
              var copy = res.clone();
              caches.open(CACHE_NAME).then(function (c) {
                c.put("./index.html", copy).catch(function () {});
              });
            }
            return res;
          })
          .catch(function () {
            return caches.match("./offline.html");
          });
      })
    );
    return;
  }

  event.respondWith(
    caches.match(req).then(function (cached) {
      if (cached) return cached;
      return fetch(req).then(function (res) {
        if (res && res.ok && res.type === "basic") {
          var copy = res.clone();
          caches.open(CACHE_NAME).then(function (c) {
            c.put(req, copy).catch(function () {});
          });
        }
        return res;
      });
    })
  );
});
