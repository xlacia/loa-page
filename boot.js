/* LordOfAgent Remote — Web App Bootstrap
 * Wires theme (dark/light), style (score/merged), portrait/landscape surface switching,
 * quiet shell menu, phone-only DOM/menu pruning, pure-client view-state persistence,
 * PWA service worker registration, and real transport activation.
 * Fake backend is never reachable in production (only activated when devServer explicitly enables it).
 */
(function (root) {
  "use strict";

  // Refuse to run inside an iframe (GitHub Pages cannot send X-Frame-Options / frame-ancestors headers).
  var isFramed = false;
  try {
    isFramed = Boolean(root.top && root.self && root.top !== root.self);
  } catch (_e) {
    isFramed = true;
  }
  if (isFramed) {
    var rootElBlocked = document.getElementById("loa-root");
    if (rootElBlocked) rootElBlocked.hidden = true;
    var gateElBlocked = document.getElementById("loa-auth-gate");
    if (gateElBlocked) {
      gateElBlocked.hidden = false;
      gateElBlocked.innerHTML =
        '<div class="loa-gate-card">' +
          '<div class="loa-gate-eyebrow is-danger">安全拦截</div>' +
          '<h1 class="loa-gate-title">不允许在嵌套框架中打开 LoA</h1>' +
          '<p class="loa-gate-desc">为保护凭据和对话隐私，请直接在新标签页或主屏幕图标中打开本页面。</p>' +
        '</div>';
    }
    return;
  }

  var app = root.LoaRemoteApp;
  if (!app) return;
  var params = app.params || {};
  var viewStore = root.LoaSnapshotModel && root.LoaSnapshotModel.viewState ? root.LoaSnapshotModel.viewState : null;

  var MENU_ALLOWLIST = {
    switchUiStyle: true,
    toggleCompact: true,
    toggleFinished: true,
    openConversation: true,
    convFull: true,
    openTaskRound: true,
    openTask: true,
    openTaskResult: true,
    roundtableToggle: true,
    roundtableTab: true,
    rtFull: true,
  };

  function getSavedView() {
    return viewStore ? viewStore.get() : null;
  }

  function updateShellMenuLabels() {
    var styleVal = document.querySelector('[data-shell-val="style"]');
    if (styleVal) styleVal.textContent = currentStyle === "merged" ? "紧凑" : "总谱";
    var themeVal = document.querySelector('[data-shell-val="theme"]');
    if (themeVal) themeVal.textContent = currentTheme === "light" ? "浅色" : "深色";
  }

  function rgbToHex(rgbStr) {
    var m = String(rgbStr || "").match(/rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i);
    if (!m) return null;
    var toHex = function (n) {
      return Math.max(0, Math.min(255, Number(n) || 0)).toString(16).padStart(2, "0");
    };
    return "#" + toHex(m[1]) + toHex(m[2]) + toHex(m[3]);
  }

  function resolveThemeColorHex() {
    var fallback =
      currentStyle === "merged"
        ? currentTheme === "light"
          ? "#fafbfc"
          : "#1b1c20"
        : currentTheme === "light"
          ? "#fbfcfd"
          : "#181c20";
    try {
      var targetEl = document.body || document.documentElement;
      var computed = targetEl ? getComputedStyle(targetEl).backgroundColor : "";
      var hex = rgbToHex(computed);
      if (hex) return hex;
    } catch (_e) {}
    return fallback;
  }

  function syncThemeColor() {
    var metaTheme = document.querySelector('meta[name="theme-color"]');
    if (metaTheme) {
      metaTheme.setAttribute("content", resolveThemeColorHex());
    }
  }

  function applyTheme(theme) {
    var isLight = theme === "light";
    document.documentElement.classList.toggle("vscode-light", isLight);
    document.documentElement.classList.toggle("vscode-dark", !isLight);
    document.documentElement.setAttribute("data-theme", isLight ? "light" : "dark");
    if (document.body) {
      document.body.classList.toggle("vscode-light", isLight);
      document.body.classList.toggle("vscode-dark", !isLight);
    }
    syncThemeColor();
    if (typeof requestAnimationFrame === "function") {
      requestAnimationFrame(syncThemeColor);
    }
    updateShellMenuLabels();
  }

  function resolveInitialTheme() {
    if (params.theme === "light" || params.theme === "dark") return params.theme;
    var sv = getSavedView();
    if (sv && (sv.theme === "light" || sv.theme === "dark")) return sv.theme;
    try {
      if (root.matchMedia && root.matchMedia("(prefers-color-scheme: light)").matches) {
        return "light";
      }
    } catch (_e) {}
    return "dark";
  }

  function resolveInitialStyle() {
    if (params.style === "merged") return "merged";
    if (params.style === "score") return "score";
    var sv = getSavedView();
    if (sv && (sv.uiStyle === "merged" || sv.uiStyle === "score")) return sv.uiStyle;
    return "score";
  }

  function resolveInitialSurface() {
    if (params.surface === "sidebar" || params.surface === "monitor") return params.surface;
    var sv = getSavedView();
    if (sv && (sv.manualSurface === "sidebar" || sv.manualSurface === "monitor")) return sv.manualSurface;
    return null;
  }

  var currentTheme = resolveInitialTheme();
  var currentStyle = resolveInitialStyle();
  var manualSurface = resolveInitialSurface();

  var insetProbe = null;
  function ensureInsetProbe() {
    if (insetProbe || !document.body) return insetProbe;
    insetProbe = document.getElementById("loa-inset-probe");
    if (!insetProbe) {
      insetProbe = document.createElement("div");
      insetProbe.id = "loa-inset-probe";
      insetProbe.className = "loa-inset-probe";
      insetProbe.setAttribute("aria-hidden", "true");
      document.body.appendChild(insetProbe);
    }
    if (typeof ResizeObserver === "function") {
      try {
        var iro = new ResizeObserver(syncTopInsetClass);
        iro.observe(insetProbe);
      } catch (_e) {}
    }
    return insetProbe;
  }

  function syncTopInsetClass() {
    var probe = ensureInsetProbe();
    var insetPx = 0;
    if (probe) {
      try {
        insetPx = probe.getBoundingClientRect().height || 0;
      } catch (_e) {}
    }
    document.documentElement.classList.toggle("loa-inset-zero", insetPx <= 0.5);
  }

  function syncFoldAllButton() {
    var btnFold = document.getElementById("loa-btn-foldall");
    if (!btnFold) return;
    var gateEl = document.getElementById("loa-auth-gate");
    if (gateEl && !gateEl.hidden) {
      btnFold.hidden = true;
      return;
    }
    if (root.__LOA_UI__ && typeof root.__LOA_UI__.getFoldAllInfo === "function") {
      var info = root.__LOA_UI__.getFoldAllInfo();
      btnFold.hidden = !info || !info.visible;
      if (info && info.visible) {
        var lbl = info.allCollapsed ? "全部展开" : "全部收起";
        btnFold.setAttribute("title", lbl);
        btnFold.setAttribute("aria-label", lbl);
        btnFold.setAttribute("aria-pressed", info.allCollapsed ? "true" : "false");
      }
      return;
    }
    btnFold.hidden = true;
  }

  function syncViewportLayout() {
    var phone = app.isPhoneViewport();
    var isStandalone = false;
    try {
      isStandalone =
        navigator.standalone === true ||
        Boolean(root.matchMedia && root.matchMedia("(display-mode: standalone)").matches);
    } catch (_e) {}
    document.documentElement.classList.toggle("loa-standalone", isStandalone);
    if (document.body) {
      document.body.classList.toggle("loa-phone", phone);
      document.body.classList.add("loa-web-pwa");
    }
    syncTopInsetClass();
    var targetSurface = manualSurface || ((root.innerWidth || 390) <= 520 ? "sidebar" : "monitor");
    if (root.__LOA_UI__ && typeof root.__LOA_UI__.setSurface === "function") {
      root.__LOA_UI__.setSurface(targetSurface);
    } else if (root.__LOA_BOOT__) {
      root.__LOA_BOOT__.surface = targetSurface;
    }
    var btnLayout = document.getElementById("loa-btn-layout");
    if (btnLayout) {
      btnLayout.textContent = targetSurface === "sidebar" ? "时间轴" : "列表";
    }
    syncFoldAllButton();
    syncThemeColor();
  }

  applyTheme(currentTheme);
  syncViewportLayout();

  root.addEventListener("resize", syncViewportLayout);
  if (root.visualViewport && typeof root.visualViewport.addEventListener === "function") {
    root.visualViewport.addEventListener("resize", syncTopInsetClass);
  }
  if (root.screen && root.screen.orientation && typeof root.screen.orientation.addEventListener === "function") {
    root.screen.orientation.addEventListener("change", syncViewportLayout);
  }
  if (typeof MutationObserver === "function") {
    var themeAttrObs = new MutationObserver(function () {
      syncThemeColor();
      syncFoldAllButton();
    });
    themeAttrObs.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-ui-style", "data-theme", "class"],
    });
    if (document.body) {
      themeAttrObs.observe(document.body, {
        attributes: true,
        attributeFilter: ["data-ui-style", "data-style", "class"],
      });
    }
  }
  ["loa-style-score", "loa-style-merged"].forEach(function (linkId) {
    var lnk = document.getElementById(linkId);
    if (lnk) {
      lnk.addEventListener("load", syncThemeColor);
    }
  });

  // ---- Clean Shell Menu (`···`) ----
  var btnMore = document.getElementById("loa-btn-more");
  var shellMenu = document.getElementById("loa-shell-menu");

  function setShellMenuOpen(open) {
    if (!shellMenu || !btnMore) return;
    if (open) {
      updateShellMenuLabels();
      var bar = document.querySelector(".loa-pwa-bar");
      var topPx = bar ? Math.round(bar.getBoundingClientRect().bottom + 6) : 44;
      shellMenu.style.top = topPx + "px";
      shellMenu.hidden = false;
      btnMore.setAttribute("aria-expanded", "true");
    } else {
      shellMenu.hidden = true;
      btnMore.setAttribute("aria-expanded", "false");
    }
  }

  if (btnMore && shellMenu) {
    btnMore.addEventListener("click", function (ev) {
      ev.stopPropagation();
      setShellMenuOpen(shellMenu.hidden);
    });
    document.addEventListener("click", function (ev) {
      if (shellMenu.hidden) return;
      if (shellMenu.contains(ev.target) || btnMore.contains(ev.target)) return;
      setShellMenuOpen(false);
    });
    document.addEventListener("keydown", function (ev) {
      if (ev.key === "Escape" && !shellMenu.hidden) {
        setShellMenuOpen(false);
      }
    });
  }

  // Production ALWAYS activates the real transport. Fake backend is only possible when devServer injects it.
  var fakeBackend = null;
  if (root.LoaRemoteTransport && typeof root.LoaRemoteTransport.connect === "function") {
    app.setTransport(root.LoaRemoteTransport);
  } else if (root.__LOA_DEV_FIXTURES__ === true && root.LoaFakeBackend) {
    fakeBackend = root.LoaFakeBackend.create({
      scenario: params.fixture || "normal",
      receiptMode: params.receiptMode || "auto",
    });
    root.__LOA_FAKE_BACKEND__ = fakeBackend;
    app.setTransport(fakeBackend);
  }

  var fixtureSelect = document.getElementById("loa-fixture-select");
  if (fixtureSelect) {
    if (fakeBackend) {
      fixtureSelect.value = params.fixture || "normal";
      fixtureSelect.addEventListener("change", function () {
        if (root.__LOA_UI__ && typeof root.__LOA_UI__.closeConversation === "function") {
          root.__LOA_UI__.closeConversation();
        }
        fakeBackend.loadScenario(fixtureSelect.value);
      });
    } else {
      fixtureSelect.hidden = true;
    }
  }

  var btnStyle = document.getElementById("loa-btn-style");
  if (btnStyle) {
    btnStyle.addEventListener("click", function () {
      currentStyle = currentStyle === "score" ? "merged" : "score";
      var sv = getSavedView();
      if (sv) {
        sv.uiStyle = currentStyle;
        viewStore.save();
      }
      updateShellMenuLabels();
      setShellMenuOpen(false);
      if (root.__LOA_UI__ && typeof root.__LOA_UI__.setStyle === "function") {
        root.__LOA_UI__.setStyle(currentStyle);
      }
      if (root.__LOA_ADAPTER__ && typeof root.__LOA_ADAPTER__.postMessage === "function") {
        root.__LOA_ADAPTER__.postMessage({ type: "setUiStyle", style: currentStyle });
      }
      syncThemeColor();
      if (typeof requestAnimationFrame === "function") {
        requestAnimationFrame(syncThemeColor);
      }
      syncFoldAllButton();
    });
  }

  var btnFoldAll = document.getElementById("loa-btn-foldall");
  if (btnFoldAll) {
    btnFoldAll.addEventListener("click", function () {
      setShellMenuOpen(false);
      if (root.__LOA_UI__ && typeof root.__LOA_UI__.toggleFoldAll === "function") {
        root.__LOA_UI__.toggleFoldAll();
        syncFoldAllButton();
        if (viewStore) {
          setTimeout(function () {
            var sv = getSavedView();
            var st = root.__LOA_UI__ && root.__LOA_UI__.getState ? root.__LOA_UI__.getState() : null;
            if (!sv || !st) return;
            if (st.localFold) sv.localFold = Object.assign({}, st.localFold);
            if (st.scoreState && st.scoreState.fold && st.scoreState.fold.mon) {
              sv.monFold = Object.assign({}, st.scoreState.fold.mon);
            }
            viewStore.save();
          }, 0);
        }
      }
    });
  }

  var btnTheme = document.getElementById("loa-btn-theme");
  if (btnTheme) {
    btnTheme.addEventListener("click", function () {
      currentTheme = currentTheme === "dark" ? "light" : "dark";
      var sv = getSavedView();
      if (sv) {
        sv.theme = currentTheme;
        viewStore.save();
      }
      applyTheme(currentTheme);
      setShellMenuOpen(false);
    });
  }

  var btnLayout = document.getElementById("loa-btn-layout");
  if (btnLayout) {
    btnLayout.addEventListener("click", function () {
      setShellMenuOpen(false);
      var cur =
        (root.__LOA_UI__ && root.__LOA_UI__.getState && root.__LOA_UI__.getState().surface) ||
        (root.__LOA_BOOT__ && root.__LOA_BOOT__.surface) ||
        "monitor";
      manualSurface = cur === "sidebar" ? "monitor" : "sidebar";
      var sv = getSavedView();
      if (sv) {
        sv.manualSurface = manualSurface;
        viewStore.save();
      }
      syncViewportLayout();
    });
  }

  var dotEl = document.getElementById("loa-pwa-dot");
  var statusTextEl = document.getElementById("loa-pwa-status");
  app.onStatus(function (st) {
    if (dotEl) {
      dotEl.classList.toggle("is-offline", !st.online);
      dotEl.classList.toggle("is-warn", st.state === "warn");
    }
    if (statusTextEl) {
      statusTextEl.textContent = st.label || "";
    }
  });

  // ---- Phone-safe #loa-menu pruner (no PC-only entries, no orphan separators, no empty menus) ----
  var menuEl = document.getElementById("loa-menu");
  var pruningMenu = false;

  function pruneSharedMenu() {
    if (!menuEl || pruningMenu || menuEl.hidden) return;
    pruningMenu = true;
    try {
      var kids = Array.prototype.slice.call(menuEl.children);
      for (var i = 0; i < kids.length; i++) {
        var child = kids[i];
        if (child.classList.contains("loa-ctx-sep")) continue;
        var act = child.getAttribute("data-act") || "";
        if (act === "openSendToTask") {
          child.setAttribute("data-act", "openTaskRound");
          child.textContent = "向本轮发消息";
          act = "openTaskRound";
        }
        if (!MENU_ALLOWLIST[act]) {
          child.remove();
        }
      }
      // Remove leading, trailing, and consecutive separators.
      var cleaned = Array.prototype.slice.call(menuEl.children);
      var prevWasSep = true;
      for (var j = 0; j < cleaned.length; j++) {
        var node = cleaned[j];
        if (node.classList.contains("loa-ctx-sep")) {
          if (prevWasSep) {
            node.remove();
          } else {
            prevWasSep = true;
          }
        } else {
          prevWasSep = false;
        }
      }
      while (menuEl.lastElementChild && menuEl.lastElementChild.classList.contains("loa-ctx-sep")) {
        menuEl.lastElementChild.remove();
      }
      if (!menuEl.querySelector("[data-act]")) {
        menuEl.innerHTML = "";
        menuEl.hidden = true;
        return;
      }
      // Keep pruned menu within viewport bounds.
      var mw = menuEl.offsetWidth || 156;
      var mh = menuEl.offsetHeight || 120;
      var curLeft = parseFloat(menuEl.style.left) || 8;
      var curTop = parseFloat(menuEl.style.top) || 44;
      menuEl.style.left = Math.max(8, Math.min((root.innerWidth || 390) - mw - 8, curLeft)) + "px";
      menuEl.style.top = Math.max(8, Math.min((root.innerHeight || 844) - mh - 8, curTop)) + "px";
    } finally {
      pruningMenu = false;
    }
  }

  if (menuEl && typeof MutationObserver === "function") {
    var menuObserver = new MutationObserver(pruneSharedMenu);
    menuObserver.observe(menuEl, { childList: true, attributes: true, attributeFilter: ["hidden"] });
  }

  // ---- Phone-safe #loa-root read-only guard & pure-client view-state sync ----
  var rootEl = document.getElementById("loa-root");
  var sanitizingRoot = false;
  var restoredIdleOnce = false;

  function sanitizeRootDom() {
    if (!rootEl || sanitizingRoot) return;
    sanitizingRoot = true;
    try {
      // Keep quota rows and card/conv notes readable while removing PC-only click actions.
      var inertNodes = rootEl.querySelectorAll(
        '.q-row[data-act="openSettings"], .sb-card-note[data-act="editCardNote"], .conv-note[data-act="editSessionNote"]'
      );
      for (var i = 0; i < inertNodes.length; i++) {
        var el = inertNodes[i];
        el.removeAttribute("data-act");
        el.removeAttribute("data-section");
        el.removeAttribute("data-card-id");
        el.removeAttribute("data-session-key");
        el.setAttribute("tabindex", "-1");
        if (el.tagName === "BUTTON") el.disabled = true;
        el.classList.add("loa-phone-inert");
      }

      // Replace PC-only empty-card prompt links with plain text.
      var empties = rootEl.querySelectorAll(".loa-empty");
      for (var j = 0; j < empties.length; j++) {
        if (empties[j].querySelector('[data-act="addExistingToCard"], [data-act="newTerminalInCard"]')) {
          empties[j].textContent = "暂无对话";
        }
      }

      // Disable card drag-sorting handle on phone while preserving click-to-fold.
      var sortHandles = rootEl.querySelectorAll("[data-sort-card]");
      for (var k = 0; k < sortHandles.length; k++) {
        sortHandles[k].removeAttribute("data-sort-card");
        if (sortHandles[k].getAttribute("title") && sortHandles[k].getAttribute("title").indexOf("拖动") >= 0) {
          sortHandles[k].setAttribute("title", "折叠或展开");
        }
      }

      // Restore pure-client score monitor idle-visibility flag once after initial mount.
      syncFoldAllButton();
      var sv = getSavedView();
      if (!restoredIdleOnce && sv && sv.scoreIdle === true && root.__LOA_UI__) {
        var uiSt = root.__LOA_UI__.getState();
        if (uiSt && uiSt.style === "score" && uiSt.surface === "monitor" && uiSt.scoreState && !uiSt.scoreState.idle) {
          var idleBtn = rootEl.querySelector('[data-act="idle"]');
          if (idleBtn) {
            restoredIdleOnce = true;
            setTimeout(function () {
              idleBtn.click();
            }, 0);
          }
        }
      }
    } finally {
      sanitizingRoot = false;
    }
  }

  if (rootEl && typeof MutationObserver === "function") {
    var rootObserver = new MutationObserver(sanitizeRootDom);
    rootObserver.observe(rootEl, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["data-act", "data-sort-card"],
    });
  }

  function hydratePureClientViewState() {
    var sv = getSavedView();
    if (!sv || !root.__LOA_UI__ || typeof root.__LOA_UI__.getState !== "function") return;
    var st = root.__LOA_UI__.getState();
    if (!st) return;
    if (st.openMore && sv.openMore) {
      Object.assign(st.openMore, sv.openMore);
    }
    if (st.localFold && sv.localFold) {
      Object.assign(st.localFold, sv.localFold);
    }
    if (st.scoreState) {
      if (st.scoreState.fold) {
        if (st.scoreState.fold.mon && sv.monFold) {
          Object.assign(st.scoreState.fold.mon, sv.monFold);
        }
        if (st.scoreState.fold.side && sv.cardCollapsed) {
          Object.assign(st.scoreState.fold.side, sv.cardCollapsed);
        }
      }
      if (st.scoreState.tabs && sv.scoreTabs) {
        Object.assign(st.scoreState.tabs, sv.scoreTabs);
      }
    }
    if (viewStore) viewStore.syncBodyClasses();
    sanitizeRootDom();
  }

  document.addEventListener("DOMContentLoaded", hydratePureClientViewState);

  // Persist pure-client shared.js view state changes (monitor folds, card tabs, openMore, idle).
  document.addEventListener("click", function (ev) {
    if (!viewStore || !root.__LOA_UI__) return;
    var actEl = ev.target && ev.target.closest ? ev.target.closest("[data-act]") : null;
    if (!actEl) return;
    var act = actEl.getAttribute("data-act");
    if (
      act !== "fold" &&
      act !== "foldall" &&
      act !== "toggleLocalFold" &&
      act !== "tab" &&
      act !== "idle" &&
      act !== "round" &&
      act !== "toggleMore"
    ) {
      return;
    }
    var roundIdRaw = act === "round" ? actEl.getAttribute("data-id") || "" : "";
    setTimeout(function () {
      var sv = getSavedView();
      var st = root.__LOA_UI__ && root.__LOA_UI__.getState ? root.__LOA_UI__.getState() : null;
      if (!sv || !st) return;
      if (st.localFold) sv.localFold = Object.assign({}, st.localFold);
      if (st.openMore) sv.openMore = Object.assign({}, st.openMore);
      if (st.scoreState) {
        if (st.scoreState.fold && st.scoreState.fold.mon) {
          sv.monFold = Object.assign({}, st.scoreState.fold.mon);
        }
        if (st.scoreState.tabs) {
          sv.scoreTabs = Object.assign({}, st.scoreState.tabs);
        }
        sv.scoreIdle = Boolean(st.scoreState.idle);
      }
      if (roundIdRaw) {
        var sp = roundIdRaw.lastIndexOf(" ");
        if (sp > 0) {
          sv.scoreRoundSel[roundIdRaw.slice(0, sp)] = Number(roundIdRaw.slice(sp + 1));
        }
      }
      viewStore.save();
    }, 0);
  });

  // Register Service Worker for home-screen offline shell, push notifications, and build updates.
  if ("serviceWorker" in navigator && params.sw !== "0") {
    root.addEventListener("load", function () {
      navigator.serviceWorker.register("./sw.js", { scope: "./", updateViaCache: "none" }).catch(function () {});
    });
  }

  app.setTheme = function (t) {
    currentTheme = t === "light" ? "light" : "dark";
    var sv = getSavedView();
    if (sv) {
      sv.theme = currentTheme;
      viewStore.save();
    }
    applyTheme(currentTheme);
  };
  app.syncStyleUi = function (style) {
    currentStyle = style === "merged" ? "merged" : "score";
    updateShellMenuLabels();
    syncThemeColor();
    if (typeof requestAnimationFrame === "function") {
      requestAnimationFrame(syncThemeColor);
    }
    syncFoldAllButton();
  };
  app.syncTopInsetClass = syncTopInsetClass;
  app.syncThemeColor = syncThemeColor;
  app.syncFoldAllButton = syncFoldAllButton;
  app.syncViewportLayout = syncViewportLayout;
  app.hydratePureClientViewState = hydratePureClientViewState;
  updateShellMenuLabels();
})(window);
