/* LordOfAgent v0.9.5 — Shared Webview Controller
 * Handles incremental DOM updates, style switching (score <-> merged) without reload,
 * instant optimistic folds + rollback, cancellable click / double-click arbitration,
 * cross-card pointer drag-and-drop, keyboard accessibility, drafts, menus, modals,
 * and Score SVG overlay / patchTick lifecycle.
 */
(function () {
  "use strict";

  var Rules = window.LoaLayoutRules;
  if (!Rules) {
    return;
  }
  var esc = Rules.escapeHtml;
  var Remote = Rules.remote || null;
  function mathText(text) {
    return Remote ? Remote.renderMathText(text) : esc(text);
  }
  function isMdTableText(text) {
    return /(?:^|\n)\s*\|[^\n]+\|\s*\n\s*\|?\s*:?-{3,}:?\s*\|/.test(String(text || ""));
  }
  function taskBodyHtml(text) {
    return Remote && typeof Remote.renderInertMarkdown === "function" && isMdTableText(text)
      ? Remote.renderInertMarkdown(text)
      : mathText(text);
  }

  var vscodeApi =
    typeof window.acquireVsCodeApi === "function"
      ? window.acquireVsCodeApi()
      : window.__LOA_ADAPTER__
      ? window.__LOA_ADAPTER__
      : {
          postMessage: function (msg) {
            if (Array.isArray(window.__LOA_OUTBOX__)) {
              window.__LOA_OUTBOX__.push(msg);
            }
            if (typeof window.__LOA_ON_POST__ === "function") {
              window.__LOA_ON_POST__(msg);
            }
          },
          getState: function () {
            return window.__LOA_PERSISTED__ || null;
          },
          setState: function (st) {
            window.__LOA_PERSISTED__ = st;
          },
        };

  var rootEl = document.getElementById("loa-root");
  var menuEl = document.getElementById("loa-menu");
  var modalBackdropEl = document.getElementById("loa-modal-backdrop");
  var toastEl = document.getElementById("loa-toast");
  var convOverlayEl = document.getElementById("loa-conv-overlay");
  if (!convOverlayEl && document.body) {
    convOverlayEl = document.createElement("div");
    convOverlayEl.id = "loa-conv-overlay";
    convOverlayEl.hidden = true;
    document.body.appendChild(convOverlayEl);
  }
  var hostBannerEl = document.getElementById("loa-host-banner");
  if (!hostBannerEl && document.body) {
    hostBannerEl = document.createElement("div");
    hostBannerEl.id = "loa-host-banner";
    hostBannerEl.hidden = true;
    if (rootEl && rootEl.parentNode) {
      rootEl.parentNode.insertBefore(hostBannerEl, rootEl);
    } else {
      document.body.insertBefore(hostBannerEl, document.body.firstChild);
    }
  }

  var boot = window.__LOA_BOOT__ || {};
  var surface =
    boot.surface ||
    (document.body && document.body.dataset.surface) ||
    "monitor";
  var rawInitStyle =
    boot.uiStyle ||
    boot.style ||
    (document.body && (document.body.dataset.uiStyle || document.body.dataset.style)) ||
    "score";

  function normalizeClientStyle(raw) {
    return raw === "merged" ? "merged" : "score";
  }

  var currentStyle = normalizeClientStyle(rawInitStyle);
  var interaction = boot.interaction || {};

  // Persistent client UI state — NEVER wiped by state refreshes, elapsed ticks, or style switches.
  var ui = {
    surface: surface,
    style: currentStyle,
    rawPayload: boot.payload || {},
    model: null,
    openPeekId: "",
    detailCache: {}, // itemId -> { loading, kind, userText, assistantText, turn, resultText, excerpt, errorReason, inbox, digest, error }
    openMore: {}, // parentKey -> boolean ("还有 N 个")
    localFold: {}, // sectionKey -> boolean (monitor card folds, etc.)
    pendingFolds: {}, // key -> { kind, cardId, targetKey, value, prev, seq, expectsFoldResult, expiresAt }
    foldSeq: 0,
    drafts: {}, // draftKey -> string (survives refreshes & style switches!)
    activeModal: null, // { kind, ... }
    openMenu: null, // { kind, anchorRect, items }
    toastTimer: null,
    pendingPayloadDuringDrag: null,
    pendingElapsedDuringDrag: null,
    deferredBackgroundRender: false,
    deferredStyle: null,
    rowTokens: {},
    rowTokenSeq: 0,
    timelineTooltipBound: false,
    scorePrepared: null,
    scoreNowSec: Math.floor(Date.now() / 1000),
    scoreState: null,
  };

  ui.scoreState = {
    win: 8,
    open: null,
    fold: { side: {}, mon: {} },
    tabs: {},
    expanded: new Set(),
    rtExpanded: new Set(),
    roundSel: {},
    idle: false,
    hover: null,
    seen: new Set(),
    approve: null,
    lock: {},
    sig: {},
    detailCache: ui.detailCache,
    drafts: ui.drafts,
    width: surface === "sidebar" ? 340 : 560,
    renderDelegateFormHtml: function (card, model) {
      return renderSharedDelegateFormHtml(card, model);
    },
    renderQuickSendPickerHtml: function (conv, model) {
      return renderSharedQuickSendPickerHtml(conv, model);
    },
    renderInlineTaskBoxHtml: function (task, model) {
      return renderSharedInlineTaskBoxHtml(task, model);
    },
  };

  function post(msg) {
    if (!msg || typeof msg !== "object") return;
    vscodeApi.postMessage(msg);
  }

  function showToast(text, tone) {
    if (!toastEl || !text) return;
    clearTimeout(ui.toastTimer);
    toastEl.textContent = String(text);
    toastEl.dataset.tone = tone || "info";
    toastEl.hidden = false;
    toastEl.classList.add("is-show");
    ui.toastTimer = setTimeout(function () {
      toastEl.classList.remove("is-show");
      toastEl.hidden = true;
    }, 3200);
  }

  function getRenderer(styleName) {
    var s = normalizeClientStyle(styleName);
    if (s === "merged" && window.LoaMergedRenderer) return window.LoaMergedRenderer;
    if (window.LoaScoreRenderer) return window.LoaScoreRenderer;
    return window.LoaMergedRenderer || null;
  }

  function getScoreModel() {
    var raw = ui.rawPayload || {};
    var sm = raw.score && typeof raw.score === "object" ? raw.score : null;
    if (!sm) {
      sm = {
        now: Math.floor(Date.now() / 1000),
        cards: [],
        convs: [],
        tasks: [],
        rts: [],
        quota: [],
        hand: [],
        live: true,
        windowHours: ui.scoreState ? ui.scoreState.win : 8,
        paused: Boolean(raw.paused || (raw.viewModel && raw.viewModel.paused)),
        restartBannerText: raw.restartBannerText || "",
        readiness: raw.readiness || null,
        installedClis: raw.installedClis || null,
        launchClis: raw.launchClis,
        supportsDelegation: raw.supportsDelegation,
        roster: raw.roster,
        openDelegateForm: raw.openDelegateForm || null,
        delegateRoster: raw.delegateRoster,
        delegateResumeOptions: raw.delegateResumeOptions,
        rosterUnavailable: raw.rosterUnavailable,
        openFollowUp: raw.openFollowUp || null,
        openSendToTask: raw.openSendToTask || null,
        openQuickSendPicker: raw.openQuickSendPicker || null,
        quickSendPickerTargets: raw.quickSendPickerTargets,
        quickSendFeedback: raw.quickSendFeedback || null,
        roundtableUi: raw.roundtableUi,
      };
    }
    return sm;
  }

  function syncScoreWindowFromPayload(raw) {
    if (!raw || !ui.scoreState) return;
    var w =
      (raw.score && raw.score.windowHours) ||
      raw.scoreWindowHours;
    if (w === 3 || w === 8 || w === 24) {
      ui.scoreState.win = w;
    }
  }

  function monFoldKeyForScoreCard(cardId) {
    return cardId === "loose" ? "mon-card:__unattached__" : "mon-card:card:" + cardId;
  }

  function scoreCardIdFromMonFoldKey(fk) {
    if (fk === "mon-card:__unattached__") return "loose";
    if (fk.indexOf("mon-card:card:") === 0) return fk.slice("mon-card:card:".length);
    if (fk.indexOf("mon-card:") === 0) return fk.slice("mon-card:".length);
    return fk;
  }

  function scoreKeyFromItemId(itemId, prepared) {
    if (!itemId) return "";
    if (itemId.indexOf("conv:") === 0) return itemId.slice(5);
    if (itemId.indexOf("term:") === 0) return itemId;
    if (itemId.indexOf("rt:") === 0) return itemId.slice(3);
    if (itemId.indexOf("task:") === 0) {
      var tid = itemId.slice(5);
      if (prepared && prepared.byTask && prepared.byTask[tid]) {
        return prepared.byTask[tid].key;
      }
      if (prepared && prepared.works && prepared.works[tid]) {
        return tid;
      }
      return tid;
    }
    return itemId;
  }

  function itemIdFromScoreKey(scoreKey, prepared) {
    if (!scoreKey) return "";
    if (prepared && prepared.works && prepared.works[scoreKey]) {
      var w = prepared.works[scoreKey];
      var lastRun = w.runs && w.runs.length ? w.runs[w.runs.length - 1] : null;
      return lastRun ? "task:" + lastRun.id : "task:" + scoreKey;
    }
    if (prepared && prepared.convBy && prepared.convBy[scoreKey]) {
      return scoreKey.indexOf("term:") === 0 ? scoreKey : "conv:" + scoreKey;
    }
    if (prepared && prepared.rtBy && prepared.rtBy[scoreKey]) {
      return "rt:" + scoreKey;
    }
    if (scoreKey.indexOf("term:") === 0) return scoreKey;
    if (scoreKey.indexOf("conv:") === 0 || scoreKey.indexOf("task:") === 0 || scoreKey.indexOf("rt:") === 0) {
      return scoreKey;
    }
    return "conv:" + scoreKey;
  }

  function setCardCollapsedInPayload(raw, cardId, collapsed) {
    if (!raw || !cardId) return;
    if (raw.score && Array.isArray(raw.score.cards)) {
      for (var i = 0; i < raw.score.cards.length; i++) {
        if (raw.score.cards[i] && raw.score.cards[i].id === cardId) {
          raw.score.cards[i].collapsed = Boolean(collapsed);
        }
      }
    }
    if (raw.viewModel && Array.isArray(raw.viewModel.cards)) {
      for (var j = 0; j < raw.viewModel.cards.length; j++) {
        if (raw.viewModel.cards[j] && raw.viewModel.cards[j].cardId === cardId) {
          raw.viewModel.cards[j].collapsed = Boolean(collapsed);
        }
      }
    }
  }

  function setTreeNodeExpandedInTree(nodes, nodeKey, expanded) {
    if (!Array.isArray(nodes)) return false;
    var changed = false;
    for (var i = 0; i < nodes.length; i++) {
      var n = nodes[i];
      if (!n) continue;
      if (n.nodeKey === nodeKey) {
        n.isExpanded = expanded;
        changed = true;
      }
      if (Array.isArray(n.children) && setTreeNodeExpandedInTree(n.children, nodeKey, expanded)) {
        changed = true;
      }
    }
    return changed;
  }

  function getTreeNodeExpandedInPayload(raw, nodeKey) {
    if (!raw) return null;
    function scanNodes(nodes) {
      if (!Array.isArray(nodes)) return null;
      for (var i = 0; i < nodes.length; i++) {
        var n = nodes[i];
        if (!n) continue;
        if (n.nodeKey === nodeKey) return n.isExpanded !== false;
        var sub = scanNodes(n.children);
        if (sub !== null) return sub;
      }
      return null;
    }
    var vm = raw.viewModel;
    if (vm && Array.isArray(vm.cards)) {
      for (var ci = 0; ci < vm.cards.length; ci++) {
        var c = vm.cards[ci];
        if (!c) continue;
        var cnList = Array.isArray(c.conversationNodes) ? c.conversationNodes : [];
        for (var cni = 0; cni < cnList.length; cni++) {
          var r1 = scanNodes(cnList[cni].activeTaskTree);
          if (r1 !== null) return r1;
          var r2 = scanNodes(cnList[cni].finishedTaskTree);
          if (r2 !== null) return r2;
        }
        var r3 = scanNodes(c.cardDirectActiveTree);
        if (r3 !== null) return r3;
        var r4 = scanNodes(c.cardDirectFinishedTree);
        if (r4 !== null) return r4;
      }
    }
    if (Array.isArray(raw.cardGroups)) {
      for (var gi = 0; gi < raw.cardGroups.length; gi++) {
        var r5 = scanNodes(raw.cardGroups[gi] && raw.cardGroups[gi].nodes);
        if (r5 !== null) return r5;
      }
    }
    return null;
  }

  function setFinishedExpandedInPayload(raw, targetKey, expanded) {
    if (!raw) return;
    if (targetKey === "__mon__") {
      raw.finishedExpanded = expanded;
      return;
    }
    var vm = raw.viewModel;
    if (!vm) return;
    if (Array.isArray(vm.cards)) {
      for (var ci = 0; ci < vm.cards.length; ci++) {
        var c = vm.cards[ci];
        if (!c) continue;
        if (c.cardDirectFinishedNodeKey === targetKey) {
          c.cardDirectFinishedExpanded = expanded;
        }
        var cns = Array.isArray(c.conversationNodes) ? c.conversationNodes : [];
        for (var cni = 0; cni < cns.length; cni++) {
          if (cns[cni] && cns[cni].finishedNodeKey === targetKey) {
            cns[cni].finishedExpanded = expanded;
          }
        }
      }
    }
    if (vm.ungroupedFinishedNodeKey === targetKey) {
      vm.ungroupedFinishedExpanded = expanded;
    }
    if (vm.ownerUnverifiedFinishedNodeKey === targetKey) {
      vm.ownerUnverifiedFinishedExpanded = expanded;
    }
  }

  function getFinishedExpandedInPayload(raw, targetKey) {
    if (!raw) return null;
    if (targetKey === "__mon__") return Boolean(raw.finishedExpanded);
    var vm = raw.viewModel;
    if (!vm) return null;
    if (Array.isArray(vm.cards)) {
      for (var ci = 0; ci < vm.cards.length; ci++) {
        var c = vm.cards[ci];
        if (!c) continue;
        if (c.cardDirectFinishedNodeKey === targetKey) return Boolean(c.cardDirectFinishedExpanded);
        var cns = Array.isArray(c.conversationNodes) ? c.conversationNodes : [];
        for (var cni = 0; cni < cns.length; cni++) {
          if (cns[cni] && cns[cni].finishedNodeKey === targetKey) return Boolean(cns[cni].finishedExpanded);
        }
      }
    }
    if (vm.ungroupedFinishedNodeKey === targetKey) return Boolean(vm.ungroupedFinishedExpanded);
    if (vm.ownerUnverifiedFinishedNodeKey === targetKey) return Boolean(vm.ownerUnverifiedFinishedExpanded);
    return null;
  }

  function applyPendingFoldsToPayload(raw) {
    if (!raw || !ui.pendingFolds) return;
    var now = Date.now();
    var keys = Object.keys(ui.pendingFolds);
    for (var i = 0; i < keys.length; i++) {
      var k = keys[i];
      var p = ui.pendingFolds[k];
      if (!p) continue;
      if (p.expectsFoldResult) {
        if (p.kind === "card" && p.cardId) {
          setCardCollapsedInPayload(raw, p.cardId, p.value);
          if (ui.scoreState && ui.scoreState.fold && ui.scoreState.fold.side) {
            ui.scoreState.fold.side[p.cardId] = Boolean(p.value);
          }
        }
        continue;
      }
      // Non-foldResult optimistic folds clear automatically once incoming state matches or expires
      var incomingVal = null;
      if (p.kind === "finished") {
        incomingVal = getFinishedExpandedInPayload(raw, p.targetKey);
      } else if (p.kind === "tree") {
        incomingVal = getTreeNodeExpandedInPayload(raw, p.targetKey);
      } else if (p.kind === "rtgroup") {
        var rtUi = raw.roundtableUi || (raw.score && raw.score.roundtableUi);
        if (rtUi && rtUi.groupExpanded && typeof rtUi.groupExpanded[p.targetKey] === "boolean") {
          incomingVal = rtUi.groupExpanded[p.targetKey];
        }
      } else if (p.kind === "rtsec") {
        if (typeof raw.roundtablesCollapsed === "boolean") incomingVal = raw.roundtablesCollapsed;
      } else if (p.kind === "quota") {
        if (raw.quota && typeof raw.quota.collapsed === "boolean") incomingVal = raw.quota.collapsed;
      }
      if (incomingVal === p.value || now > p.expiresAt) {
        delete ui.pendingFolds[k];
        continue;
      }
      // Overlay optimistic fold onto stale incoming payload
      if (p.kind === "finished") {
        setFinishedExpandedInPayload(raw, p.targetKey, p.value);
      } else if (p.kind === "tree") {
        var vm = raw.viewModel;
        if (vm && Array.isArray(vm.cards)) {
          for (var ci = 0; ci < vm.cards.length; ci++) {
            var c = vm.cards[ci];
            if (!c) continue;
            var cns = Array.isArray(c.conversationNodes) ? c.conversationNodes : [];
            for (var cni = 0; cni < cns.length; cni++) {
              setTreeNodeExpandedInTree(cns[cni].activeTaskTree, p.targetKey, p.value);
              setTreeNodeExpandedInTree(cns[cni].finishedTaskTree, p.targetKey, p.value);
            }
            setTreeNodeExpandedInTree(c.cardDirectActiveTree, p.targetKey, p.value);
            setTreeNodeExpandedInTree(c.cardDirectFinishedTree, p.targetKey, p.value);
          }
        }
        if (Array.isArray(raw.cardGroups)) {
          for (var gi = 0; gi < raw.cardGroups.length; gi++) {
            setTreeNodeExpandedInTree(raw.cardGroups[gi] && raw.cardGroups[gi].nodes, p.targetKey, p.value);
          }
        }
      } else if (p.kind === "rtgroup") {
        if (!raw.roundtableUi) raw.roundtableUi = {};
        if (!raw.roundtableUi.groupExpanded) raw.roundtableUi.groupExpanded = {};
        raw.roundtableUi.groupExpanded[p.targetKey] = p.value;
        if (raw.score) {
          if (!raw.score.roundtableUi) raw.score.roundtableUi = {};
          if (!raw.score.roundtableUi.groupExpanded) raw.score.roundtableUi.groupExpanded = {};
          raw.score.roundtableUi.groupExpanded[p.targetKey] = p.value;
        }
      } else if (p.kind === "rtsec") {
        raw.roundtablesCollapsed = p.value;
      } else if (p.kind === "quota") {
        if (raw.quota) raw.quota.collapsed = p.value;
      }
    }
  }

  function registerOptimisticFold(foldKey, kind, targetKey, value, prev, expectsFoldResult) {
    var seq = ++ui.foldSeq;
    ui.pendingFolds[foldKey] = {
      kind: kind,
      cardId: kind === "card" ? targetKey : "",
      targetKey: targetKey,
      value: Boolean(value),
      prev: Boolean(prev),
      seq: seq,
      expectsFoldResult: Boolean(expectsFoldResult),
      expiresAt: expectsFoldResult ? 0 : Date.now() + 2500,
    };
    return seq;
  }

  // ---- Style switching WITHOUT webview reload (keeps folds, open item, drafts, scroll) ----
  function applyStyle(nextStyle, opts) {
    var clean = normalizeClientStyle(nextStyle);
    var scrollYBefore = window.scrollY || document.documentElement.scrollTop || 0;
    var scrollXBefore = window.scrollX || document.documentElement.scrollLeft || 0;

    // Capture any active input draft before switching DOM structure.
    captureActiveDraftsFromDom();

    // Synchronize open item & folds bidirectionally across score <-> merged
    var prefix = ui.surface === "sidebar" ? "side " : "mon ";
    var scoreRenderer = window.LoaScoreRenderer;
    if (clean === "merged" && ui.style === "score") {
      if (ui.scoreState && ui.scoreState.open) {
        var rawOpenKey = ui.scoreState.open.replace(/^(?:mon|side)\s+/, "");
        ui.openPeekId = itemIdFromScoreKey(rawOpenKey, ui.scorePrepared);
      } else {
        ui.openPeekId = "";
      }
    } else if (clean === "score" && ui.style === "merged") {
      var prep = ui.scorePrepared || (scoreRenderer ? scoreRenderer.prepare(getScoreModel(), ui.scoreNowSec, ui.scoreState) : null);
      if (ui.openPeekId) {
        var sk = scoreKeyFromItemId(ui.openPeekId, prep);
        ui.scoreState.open = sk ? prefix + sk : null;
      } else {
        ui.scoreState.open = null;
      }
    }

    // Keep monitor card folds and sidebar card folds synchronized in both directions
    if (ui.scoreState && ui.scoreState.fold) {
      var monFolds = ui.scoreState.fold.mon || {};
      var mKeys = Object.keys(monFolds);
      for (var mi = 0; mi < mKeys.length; mi++) {
        var lfKey = monFoldKeyForScoreCard(mKeys[mi]);
        if (clean === "merged") {
          ui.localFold[lfKey] = Boolean(monFolds[mKeys[mi]]);
        }
      }
      var lfKeys = Object.keys(ui.localFold);
      for (var lfi = 0; lfi < lfKeys.length; lfi++) {
        if (lfKeys[lfi].indexOf("mon-card:") === 0 && clean === "score") {
          monFolds[scoreCardIdFromMonFoldKey(lfKeys[lfi])] = Boolean(ui.localFold[lfKeys[lfi]]);
        }
      }
      if (ui.rawPayload && ui.rawPayload.viewModel && Array.isArray(ui.rawPayload.viewModel.cards)) {
        for (var ci = 0; ci < ui.rawPayload.viewModel.cards.length; ci++) {
          var vc = ui.rawPayload.viewModel.cards[ci];
          if (vc && vc.cardId && typeof ui.scoreState.fold.side[vc.cardId] === "boolean") {
            setCardCollapsedInPayload(ui.rawPayload, vc.cardId, ui.scoreState.fold.side[vc.cardId]);
          }
        }
      }
    }

    ui.style = clean;
    document.documentElement.dataset.uiStyle = clean;
    if (document.body) {
      document.body.dataset.uiStyle = clean;
      document.body.dataset.style = clean;
    }
    var scoreLink = document.getElementById("loa-style-score");
    var mergedLink = document.getElementById("loa-style-merged");
    if (scoreLink) scoreLink.disabled = clean !== "score";
    if (mergedLink) mergedLink.disabled = clean !== "merged";

    renderIncremental(true);

    if (!opts || opts.preserveScroll !== false) {
      window.scrollTo(scrollXBefore, scrollYBefore);
      if (typeof requestAnimationFrame === "function") {
        requestAnimationFrame(function () {
          window.scrollTo(scrollXBefore, scrollYBefore);
        });
      }
    }
  }

  function applySurface(nextSurface) {
    var clean = nextSurface === "sidebar" ? "sidebar" : "monitor";
    if (clean === ui.surface) return;
    ui.surface = clean;
    if (document.body) {
      document.body.dataset.surface = clean;
    }
    if (ui.scoreState) {
      ui.scoreState.open = null;
      ui.scoreState.width = rootEl
        ? rootEl.clientWidth || window.innerWidth || (clean === "sidebar" ? 390 : 844)
        : clean === "sidebar"
        ? 390
        : 844;
    }
    ui.openPeekId = "";
    renderIncremental(true);
  }

  function captureActiveDraftsFromDom() {
    if (!rootEl) return;
    var fields = rootEl.querySelectorAll("[data-draft-key]");
    for (var i = 0; i < fields.length; i++) {
      var el = fields[i];
      var key = el.getAttribute("data-draft-key");
      if (key && typeof el.value === "string") {
        ui.drafts[key] = el.value;
      }
    }
    if (modalBackdropEl && !modalBackdropEl.hidden) {
      var mFields = modalBackdropEl.querySelectorAll("[data-draft-key]");
      for (var j = 0; j < mFields.length; j++) {
        var mel = mFields[j];
        var mkey = mel.getAttribute("data-draft-key");
        if (mkey && typeof mel.value === "string") {
          ui.drafts[mkey] = mel.value;
        }
      }
    }
  }

  function restoreDraftsIntoDom(container) {
    if (!container) return;
    var fields = container.querySelectorAll("[data-draft-key]");
    for (var i = 0; i < fields.length; i++) {
      var el = fields[i];
      var key = el.getAttribute("data-draft-key");
      if (key && Object.prototype.hasOwnProperty.call(ui.drafts, key)) {
        if (el.value !== ui.drafts[key]) {
          el.value = ui.drafts[key];
        }
      }
    }
  }

  // ---- Focus-safe, scroll-safe incremental DOM morphing ----
  function snapshotFocusState() {
    var active = document.activeElement;
    if (!active || !rootEl || !rootEl.contains(active)) return null;
    var patchKey =
      active.getAttribute("data-focus-key") ||
      active.getAttribute("data-draft-key") ||
      active.getAttribute("data-item") ||
      active.id ||
      "";
    if (!patchKey) return null;
    var isText =
      active.tagName === "TEXTAREA" ||
      (active.tagName === "INPUT" &&
        active.type !== "checkbox" &&
        active.type !== "radio" &&
        active.type !== "button");
    return {
      key: patchKey,
      isText: isText,
      value: isText ? active.value : undefined,
      selStart: isText ? active.selectionStart : null,
      selEnd: isText ? active.selectionEnd : null,
      tag: active.tagName,
    };
  }

  function restoreFocusState(snap) {
    if (!snap || !rootEl) return;
    var sel =
      '[data-focus-key="' +
      cssEsc(snap.key) +
      '"], [data-draft-key="' +
      cssEsc(snap.key) +
      '"], [data-item="' +
      cssEsc(snap.key) +
      '"]';
    var target = rootEl.querySelector(sel) || document.getElementById(snap.key);
    if (!target) return;
    if (snap.isText && typeof snap.value === "string" && target.value !== snap.value) {
      target.value = snap.value;
    }
    try {
      target.focus({ preventScroll: true });
      if (
        snap.isText &&
        typeof snap.selStart === "number" &&
        typeof target.setSelectionRange === "function"
      ) {
        target.setSelectionRange(snap.selStart, snap.selEnd ?? snap.selStart);
      }
    } catch (_e) {
      // ignore focus restoration failures
    }
  }

  function cssEsc(val) {
    if (window.CSS && typeof window.CSS.escape === "function") {
      return window.CSS.escape(String(val));
    }
    return String(val).replace(/["\\]/g, "\\$&");
  }

  function syncAttributes(existing, incoming) {
    var i;
    var oldAttrs = existing.attributes;
    for (i = oldAttrs.length - 1; i >= 0; i--) {
      var name = oldAttrs[i].name;
      if (!incoming.hasAttribute(name)) {
        existing.removeAttribute(name);
      }
    }
    var newAttrs = incoming.attributes;
    for (i = 0; i < newAttrs.length; i++) {
      var attr = newAttrs[i];
      if (existing.getAttribute(attr.name) !== attr.value) {
        existing.setAttribute(attr.name, attr.value);
      }
    }
  }

  function isEditableInput(el) {
    if (!el || el.nodeType !== 1) return false;
    var tag = el.tagName;
    return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
  }

  function morphNode(existing, incoming) {
    if (!existing || !incoming) return;
    if (existing.nodeType !== incoming.nodeType || existing.nodeName !== incoming.nodeName) {
      existing.replaceWith(incoming.cloneNode(true));
      return;
    }
    if (existing.nodeType === 3) {
      if (existing.nodeValue !== incoming.nodeValue) {
        existing.nodeValue = incoming.nodeValue;
      }
      return;
    }
    if (existing.nodeType !== 1) return;

    // Never clobber an active text input / textarea while user is typing!
    if (isEditableInput(existing) && document.activeElement === existing) {
      return;
    }

    // Preserve user draft value on editable inputs even when not focused.
    var draftKey = existing.getAttribute("data-draft-key");
    if (isEditableInput(existing) && draftKey && Object.prototype.hasOwnProperty.call(ui.drafts, draftKey)) {
      syncAttributes(existing, incoming);
      if (existing.value !== ui.drafts[draftKey]) {
        existing.value = ui.drafts[draftKey];
      }
      return;
    }

    // SVG subtrees replace cleanly when markup differs (avoids namespace quirks).
    if (existing.namespaceURI === "http://www.w3.org/2000/svg") {
      if (existing.outerHTML !== incoming.outerHTML) {
        existing.replaceWith(incoming.cloneNode(true));
      }
      return;
    }

    syncAttributes(existing, incoming);

    if (isEditableInput(existing)) {
      if (existing.tagName === "SELECT") {
        // Sync options and value
        if (existing.innerHTML !== incoming.innerHTML) {
          existing.innerHTML = incoming.innerHTML;
        }
        existing.value = incoming.value;
      } else if (existing.type === "checkbox" || existing.type === "radio") {
        existing.checked = incoming.checked;
      } else if (existing.value !== incoming.value) {
        existing.value = incoming.value;
      }
      return;
    }

    morphChildren(existing, incoming);
  }

  function morphChildren(parentEl, incomingEl) {
    var existingByKey = {};
    var oldKids = Array.prototype.slice.call(parentEl.childNodes);
    for (var i = 0; i < oldKids.length; i++) {
      var k = oldKids[i].nodeType === 1 ? oldKids[i].getAttribute("data-patch-key") : "";
      if (k) existingByKey[k] = oldKids[i];
    }

    var newKids = Array.prototype.slice.call(incomingEl.childNodes);
    var usedNodes = new Set();

    for (var idx = 0; idx < newKids.length; idx++) {
      var inc = newKids[idx];
      var curAtIdx = parentEl.childNodes[idx] || null;
      var incKey = inc.nodeType === 1 ? inc.getAttribute("data-patch-key") : "";
      var matched = incKey && existingByKey[incKey] && !usedNodes.has(existingByKey[incKey])
        ? existingByKey[incKey]
        : null;

      if (matched) {
        usedNodes.add(matched);
        if (matched !== curAtIdx) {
          parentEl.insertBefore(matched, curAtIdx);
        }
        morphNode(matched, inc);
      } else if (
        curAtIdx &&
        !usedNodes.has(curAtIdx) &&
        !(curAtIdx.nodeType === 1 && curAtIdx.getAttribute("data-patch-key")) &&
        curAtIdx.nodeType === inc.nodeType &&
        curAtIdx.nodeName === inc.nodeName
      ) {
        usedNodes.add(curAtIdx);
        morphNode(curAtIdx, inc);
      } else {
        var cloned = inc.cloneNode(true);
        usedNodes.add(cloned);
        parentEl.insertBefore(cloned, curAtIdx);
      }
    }

    // Remove extra trailing/unused old nodes
    while (parentEl.childNodes.length > newKids.length) {
      parentEl.removeChild(parentEl.lastChild);
    }
  }

  function trackRowIdentityTokens() {
    if (!rootEl) return;
    var items = rootEl.querySelectorAll("[data-item]");
    for (var i = 0; i < items.length; i++) {
      var id = items[i].getAttribute("data-item");
      if (!id) continue;
      if (!items[i].dataset.rowToken) {
        ui.rowTokenSeq += 1;
        items[i].dataset.rowToken = String(ui.rowTokenSeq);
      }
      ui.rowTokens[id] = Number(items[i].dataset.rowToken);
    }
  }

  function unpairOverflowingTwins() {
    if (!rootEl) return;
    var twinsList = rootEl.querySelectorAll(".loa-twins");
    for (var i = 0; i < twinsList.length; i++) {
      var pair = twinsList[i];
      var titles = pair.querySelectorAll(".loa-twin-title");
      var overflows = false;
      for (var j = 0; j < titles.length; j++) {
        if (titles[j].scrollWidth > titles[j].clientWidth + 1) {
          overflows = true;
          break;
        }
      }
      if (overflows) {
        pair.classList.remove("loa-twins");
        pair.classList.add("loa-twins-unpaired");
      }
    }
  }

  function hydrateUiModelForScore(scoreModel) {
    if (!ui.model) ui.model = { itemIndex: {}, stagedByTarget: {} };
    if (!ui.model.itemIndex) ui.model.itemIndex = {};
    if (!ui.model.stagedByTarget) ui.model.stagedByTarget = {};
    if (!scoreModel) return;

    var convs = Array.isArray(scoreModel.convs) ? scoreModel.convs : [];
    for (var i = 0; i < convs.length; i++) {
      var c = convs[i];
      if (!c || !c.id) continue;
      var cItemId = c.id.indexOf("term:") === 0 ? c.id : "conv:" + c.id;
      var existingC = ui.model.itemIndex[cItemId] || {};
      ui.model.itemIndex[cItemId] = Object.assign(
        {
          kind: "conversation",
          itemKind: "conversation",
          itemId: cItemId,
          rowType: c.isPendingTerminal ? "pending_terminal" : "session",
          sessionKey: c.isPendingTerminal ? null : c.id,
          termId: c.termId || null,
          cardId: c.card || null,
          cli: c.cli,
          cliLabel: Rules.cliLabel(c.cli),
          title: c.title,
          turnCount: typeof c.turns === "number" ? c.turns : 0,
          isClosed: Boolean(c.closed),
          isRunning: Boolean(c.liveRunning),
          isUnread: Boolean(c.unread),
          latestPromptPreview: c.latestPrompt || "",
          note: c.note || "",
        },
        existingC
      );
    }

    var tasks = Array.isArray(scoreModel.tasks) ? scoreModel.tasks : [];
    for (var j = 0; j < tasks.length; j++) {
      var t = tasks[j];
      if (!t || !t.id) continue;
      var tItemId = "task:" + t.id;
      var existingT = ui.model.itemIndex[tItemId] || {};
      ui.model.itemIndex[tItemId] = Object.assign(
        {
          kind: "task",
          itemKind: "task",
          itemId: tItemId,
          taskId: t.id,
          workId: t.workId || t.id,
          cardId: t.card || null,
          cli: t.cli,
          cliLabel: Rules.cliLabel(t.cli),
          role: t.role || "worker",
          isCommander: t.role === "commander",
          title: t.title || t.id,
          shortTitle: t.title || t.id,
          status: t.status,
          isActive: Rules.isActiveTaskStatus(t.status),
          isFinished: Rules.isFinishedTaskStatus(t.status),
          isUnread: Boolean(t.unread),
          tooltip: t.excerpt || t.title || t.id,
        },
        existingT
      );
    }

    var rts = Array.isArray(scoreModel.rts) ? scoreModel.rts : [];
    for (var r = 0; r < rts.length; r++) {
      var rt = rts[r];
      if (!rt || !rt.id) continue;
      var rtItemId = "rt:" + rt.id;
      ui.model.itemIndex[rtItemId] = Object.assign(
        {
          kind: "roundtable",
          itemKind: "roundtable",
          itemId: rtItemId,
          roundtableId: rt.id,
          cardId: rt.card || null,
          title: rt.title || rt.id,
          isTerminal: Boolean(rt.isTerminal),
        },
        ui.model.itemIndex[rtItemId] || {}
      );
    }

    var staged = Array.isArray(scoreModel.staged) ? scoreModel.staged : [];
    for (var s = 0; s < staged.length; s++) {
      var b = staged[s];
      if (b && b.status === "staged" && b.targetKey && !ui.model.stagedByTarget[b.targetKey]) {
        ui.model.stagedByTarget[b.targetKey] = b;
      }
    }
    if (!ui.model.roster && Array.isArray(scoreModel.roster)) {
      ui.model.roster = scoreModel.roster;
    }
    if (!ui.model.delegateRoster && Array.isArray(scoreModel.delegateRoster)) {
      ui.model.delegateRoster = scoreModel.delegateRoster;
    }
  }

  function applyScoreHoverClasses(clean) {
    if (ui.style !== "score" || ui.surface !== "monitor" || !rootEl) return;
    var prepared = ui.scorePrepared;
    var works = (prepared && prepared.works) || {};
    var valid = clean && works[clean] ? clean : null;
    ui.scoreState.hover = valid;
    var sections = rootEl.querySelectorAll("[data-score]");
    for (var i = 0; i < sections.length; i++) {
      var s = sections[i];
      var parts = Array.prototype.slice.call(s.querySelectorAll("svg .part"));
      var on = Boolean(valid && parts.some(function (e) { return e.getAttribute("data-part") === valid; }));
      s.classList.toggle("pick", on);
      for (var j = 0; j < parts.length; j++) {
        var e = parts[j];
        var dp = e.getAttribute("data-part");
        var dup = e.getAttribute("data-up");
        var sel =
          on &&
          (dp === valid ||
            dup === valid ||
            (works[valid] && works[valid].parentW && works[valid].parentW.key === dp));
        e.classList.toggle("sel", Boolean(sel));
      }
    }
  }

  // One low-frequency clock for visible budgets. No per-task timers or host traffic.
  var etaTimer = null;
  function refreshBudgets() {
    if (ui.surface !== "sidebar" || !rootEl || !window.LoaScoreRenderer) return;
    clearTimeout(etaTimer);
    if (document.hidden) return;
    if (window.LoaScoreRenderer.patchEtas(rootEl, Math.floor(Date.now() / 1000))) {
      etaTimer = setTimeout(refreshBudgets, 10000);
    }
  }

  function renderIncremental(forceFull) {
    if (!rootEl) return;
    // Never mutate DOM while a drag is actively in progress!
    if (drag && drag.started) {
      return;
    }
    // Item 11: While full-screen phone conversation sheet covers the screen, defer background list rebuilds.
    if (!forceFull && isPhoneConversationCoveringScreen()) {
      ui.deferredBackgroundRender = true;
      return;
    }
    var renderer = getRenderer(ui.style);
    if (!renderer) return;

    captureActiveDraftsFromDom();
    var focusSnap = snapshotFocusState();
    var scrollY = window.scrollY || document.documentElement.scrollTop || 0;

    applyPendingFoldsToPayload(ui.rawPayload);
    syncScoreWindowFromPayload(ui.rawPayload);
    ui.model = Rules.normalizePayload(ui.surface, ui.rawPayload);

    if (ui.style === "score" && renderer === window.LoaScoreRenderer) {
      var scoreModel = getScoreModel();
      hydrateUiModelForScore(scoreModel);
      if (Array.isArray(scoreModel.cards)) {
        for (var ci = 0; ci < scoreModel.cards.length; ci++) {
          var sc = scoreModel.cards[ci];
          if (!sc || !sc.id) continue;
          var pend = ui.pendingFolds["card:" + sc.id];
          if (pend) {
            sc.collapsed = pend.value;
            ui.scoreState.fold.side[sc.id] = pend.value;
          } else {
            ui.scoreState.fold.side[sc.id] = Boolean(sc.collapsed);
          }
        }
      }
      var curWidth = rootEl.clientWidth || window.innerWidth || (ui.surface === "sidebar" ? 340 : 560);
      ui.scoreState.width = curWidth;
      var nowSec = Number.isFinite(scoreModel.now) ? scoreModel.now : Math.floor(Date.now() / 1000);
      var prepared = renderer.prepare(scoreModel, nowSec, ui.scoreState);
      ui.scorePrepared = prepared;
      ui.scoreNowSec = nowSec;
      var prefix = ui.surface === "sidebar" ? "side " : "mon ";
      if (ui.openPeekId && !ui.scoreState.open) {
        var openKey = scoreKeyFromItemId(ui.openPeekId, prepared);
        if (openKey) ui.scoreState.open = prefix + openKey;
      }

      var scoreHtml =
        ui.surface === "sidebar"
          ? renderer.renderSidebar(prepared, nowSec, ui.scoreState)
          : renderer.renderMonitor(prepared, nowSec, ui.scoreState);

      var firstCls = rootEl.firstElementChild ? rootEl.firstElementChild.className : "";
      var sameSurfaceRoot = firstCls.indexOf(ui.surface === "sidebar" ? "score-side" : "score-mon") >= 0;
      if (forceFull || !rootEl.firstChild || !sameSurfaceRoot) {
        rootEl.innerHTML = scoreHtml;
      } else {
        var scoreWrapper = document.createElement("div");
        scoreWrapper.innerHTML = scoreHtml;
        morphChildren(rootEl, scoreWrapper);
      }

      restoreDraftsIntoDom(rootEl);
      trackRowIdentityTokens();
      restoreFocusState(focusSnap);
      if (ui.surface === "monitor") {
        renderer.drawMonitorSvgs(rootEl, prepared, nowSec, ui.scoreState);
        if (ui.scoreState.hover) {
          applyScoreHoverClasses(ui.scoreState.hover);
        }
      }

      if (Math.abs((window.scrollY || 0) - scrollY) > 2) {
        window.scrollTo(window.scrollX || 0, scrollY);
      }
      positionSidebarPeek();
      refreshBudgets();
      return;
    }

    var sideScore = ui.surface === "sidebar" ? getScoreModel() : null;
    var sideRts = new Map();
    var sideRuns = new Map();
    var rtMembers = new Set();
    if (sideScore) {
      (ui.rawPayload.roundtables || []).forEach(function (rt) {
        (rt.includedTaskIds || []).forEach(function (id) { rtMembers.add(id); });
      });
      (sideScore.rts || []).forEach(function (r) {
        sideRts.set(r.id, r);
        (r.participants || []).forEach(function (p) {
          if (!p.isHost && p.taskId) rtMembers.add(p.taskId);
        });
        ui.model.itemIndex["rt:" + r.id] = {
          itemKind: "roundtable", roundtableId: r.id, itemId: "rt:" + r.id, cardId: r.card
        };
      });
      (sideScore.tasks || []).forEach(function (run) { sideRuns.set(run.id, run); });
    }
    var renderedPeekIds = {};
    var ctx = {
      rtMembers: rtMembers,
      reviewersHtml: function (id, countOnly, badge) {
        var rt = sideRts.get(id), score = window.LoaScoreRenderer;
        if (!rt || !score) return "";
        return countOnly ? score.reviewerToggle(rt, ui.scoreState) : score.renderReviewers(rt, ui.scoreState, sideScore.now, badge);
      },
      etaHtml: function (id) {
        return window.LoaScoreRenderer && sideScore ? window.LoaScoreRenderer.renderEta(sideRuns.get(id), sideScore.now) : "";
      },
      surface: ui.surface,
      style: ui.style,
      model: ui.model,
      openPeekId: ui.openPeekId,
      openPeekSource: ui.openPeekSource || "",
      renderedPeekIds: renderedPeekIds,
      detailCache: ui.detailCache,
      openMore: ui.openMore,
      localFold: ui.localFold,
      drafts: ui.drafts,
      containerWidth: rootEl.clientWidth || window.innerWidth || 420,
      renderPeekHtml: function (item) {
        if (item && item.itemId) renderedPeekIds[item.itemId] = true;
        return renderPeekPanelHtml(item);
      },
      renderTimelineSvg: renderSharedTimelineHtml,
      renderRoundtablesHtml: renderSharedRoundtableDetailHtml,
      renderDelegateFormHtml: renderSharedDelegateFormHtml,
      renderQuickSendPickerHtml: renderSharedQuickSendPickerHtml,
      renderInlineTaskBoxHtml: renderSharedInlineTaskBoxHtml,
    };

    var html =
      ui.surface === "sidebar"
        ? renderer.renderSidebar(ctx)
        : renderer.renderMonitor(ctx);
    ui.lastRenderedPeekIds = renderedPeekIds;

    if (forceFull || !rootEl.firstChild) {
      rootEl.innerHTML = html;
    } else {
      var wrapper = document.createElement("div");
      wrapper.innerHTML = html;
      morphChildren(rootEl, wrapper);
    }

    restoreDraftsIntoDom(rootEl);
    unpairOverflowingTwins();
    trackRowIdentityTokens();
    restoreFocusState(focusSnap);

    // Preserve scroll position against any layout adjustment.
    if (Math.abs((window.scrollY || 0) - scrollY) > 2) {
      window.scrollTo(window.scrollX || 0, scrollY);
    }
    positionSidebarPeek();
    refreshBudgets();
  }

  // ---- Lightweight elapsed-only DOM patch (zero rebuild, zero scroll/focus/draft disruption) ----
  function applyElapsedPatch(ep) {
    if (!ep || typeof ep !== "object") return;
    if (drag && drag.started) {
      ui.pendingElapsedDuringDrag = ep;
      return;
    }
    if (isPhoneConversationCoveringScreen()) {
      if (ep.timeline) {
        ui.rawPayload = Object.assign({}, ui.rawPayload, {
          version: ep.version != null ? ep.version : ui.rawPayload.version,
          timeline: ep.timeline,
        });
      }
      if (ui.rawPayload && ui.rawPayload.score) {
        ui.rawPayload.score.now = Number.isFinite(ep.nowMs)
          ? Math.floor(ep.nowMs / 1000)
          : Math.floor(Date.now() / 1000);
      }
      ui.deferredBackgroundRender = true;
      return;
    }
    if (ep.timeline) {
      ui.rawPayload = Object.assign({}, ui.rawPayload, {
        version: ep.version != null ? ep.version : ui.rawPayload.version,
        timeline: ep.timeline,
      });
    }
    if (ui.style === "score" && window.LoaScoreRenderer) {
      var nowSec = Number.isFinite(ep.nowMs) ? Math.floor(ep.nowMs / 1000) : Math.floor(Date.now() / 1000);
      ui.scoreNowSec = nowSec;
      if (ui.rawPayload && ui.rawPayload.score) {
        ui.rawPayload.score.now = nowSec;
      }
      if (rootEl) {
        window.LoaScoreRenderer.patchTick(
          rootEl,
          ui.surface,
          ui.scorePrepared || getScoreModel(),
          nowSec,
          ui.scoreState
        );
      }
      return;
    }
    if (ep.convElapsed && typeof ep.convElapsed === "object" && rootEl) {
      var keys = Object.keys(ep.convElapsed);
      for (var i = 0; i < keys.length; i++) {
        var nk = keys[i];
        var txt = String(ep.convElapsed[nk] || "");
        var els = rootEl.querySelectorAll('[data-elapsed-node="' + cssEsc(nk) + '"]');
        for (var j = 0; j < els.length; j++) {
          if (els[j].textContent !== txt) {
            els[j].textContent = txt;
          }
        }
      }
    }
    // Update timeline clock text and timeline board in-place if mounted.
    if (ep.timeline && rootEl) {
      var clockEls = rootEl.querySelectorAll("[data-timeline-clock]");
      for (var c = 0; c < clockEls.length; c++) {
        if (ep.timeline.clockText && clockEls[c].textContent !== ep.timeline.clockText) {
          clockEls[c].textContent = ep.timeline.clockText;
        }
      }
      var tlMount = rootEl.querySelector("[data-timeline-board-mount]");
      if (tlMount && ui.model) {
        ui.model.timeline = ep.timeline;
        var nextTlHtml = renderSharedTimelineHtml({
          model: ui.model,
          style: ui.style,
          renderedPeekIds: ui.lastRenderedPeekIds || {},
          openPeekSource: ui.openPeekSource || "",
        });
        var wrap = document.createElement("div");
        wrap.innerHTML = nextTlHtml;
        morphChildren(tlMount, wrap);
      }
    }
  }

  // ---- Shared Inline Detail Panel (.peek) rendered directly under clicked item ----
  function renderPeekPanelHtml(item) {
    if (!item) return "";
    var cached = ui.detailCache[item.itemId] || null;
    var isConv = item.itemKind === "conversation";
    var isBusyTask = item.itemKind === "task" && item.isActive;

    var headerTitle = item.title;
    var headerSub = isConv
      ? item.cliLabel +
        (item.turnCount !== null ? " · " + item.turnCount + " 轮" : "") +
        " · " +
        item.statusLabel
      : item.cliLabel +
        " · " +
        item.roleLabel +
        " · " +
        (item.waitingChildren ? "等待子任务" : item.statusLabel || item.status);

    var bodyHtml = "";
    if (isConv) {
      if (cached && cached.loading) {
        bodyHtml = '<p class="loa-peek-muted">正在读取最新一轮完整问答…</p>';
        if (item.latestPromptPreview) {
          bodyHtml +=
            '<div class="loa-qa-row"><b>问</b><span class="loa-selectable">' +
            mathText(item.latestPromptPreview) +
            "</span></div>";
        }
      } else if (cached && (cached.userText || cached.assistantText)) {
        bodyHtml =
          (cached.turn
            ? '<div class="loa-peek-meta">第 ' +
              esc(cached.turn) +
              " 轮" +
              (cached.timestamp ? " · " + esc(cached.timestamp) : "") +
              "</div>"
            : "") +
          (cached.userText
            ? '<div class="loa-qa-row"><b>问</b><div class="loa-selectable loa-qa-text">' +
              mathText(cached.userText) +
              "</div></div>"
            : "") +
          (cached.assistantText
            ? '<div class="loa-qa-row is-ans"><b>答</b><div class="loa-selectable loa-qa-text">' +
              mathText(cached.assistantText) +
              "</div></div>"
            : '<p class="loa-peek-muted">该轮尚无完整回复。</p>');
      } else if (cached && cached.error) {
        bodyHtml =
          '<p class="loa-peek-muted">' +
          esc(cached.error) +
          "</p>" +
          (item.latestPromptPreview
            ? '<div class="loa-qa-row"><b>问</b><div class="loa-selectable loa-qa-text">' +
              mathText(item.latestPromptPreview) +
              "</div></div>"
            : "");
      } else if (item.latestPromptPreview) {
        bodyHtml =
          '<div class="loa-qa-row"><b>问</b><div class="loa-selectable loa-qa-text">' +
          mathText(item.latestPromptPreview) +
          "</div></div>";
      } else {
        bodyHtml = '<p class="loa-peek-muted">暂无完整问答记录。</p>';
      }
      if (item.note) {
        bodyHtml +=
          '<div class="loa-peek-note loa-selectable">备注：' + esc(item.note) + "</div>";
      }
    } else {
      // Task detail (progress or result, selectable text)
      var kv = [];
      if (item.elapsedText) kv.push("耗时 " + item.elapsedText);
      if (item.etaSummaryText) kv.push(item.etaSummaryText);
      if (item.lastEventText) kv.push("最近事件 " + item.lastEventText);
      if (item.usage && item.usage.weeklyShareText) kv.push(item.usage.weeklyShareText);
      if (item.usage && item.usage.tokensSummaryText) kv.push(item.usage.tokensSummaryText);
      if (item.usage && item.usage.costText) {
        var cTxt = Rules.formatCompactCostText(item.usage.costText);
        if (cTxt) kv.push(cTxt);
      }
      if (item.usage && item.usage.subtreeRollupText) kv.push(item.usage.subtreeRollupText);

      if (kv.length > 0) {
        bodyHtml +=
          '<div class="loa-peek-kv loa-selectable">' +
          kv
            .map(function (x) {
              return "<span>" + esc(x) + "</span>";
            })
            .join("") +
          "</div>";
      }

      if (cached && cached.loading) {
        bodyHtml += '<p class="loa-peek-muted">正在加载任务内容…</p>';
      } else if (cached) {
        if (cached.errorReason) {
          bodyHtml +=
            '<div class="loa-peek-err loa-selectable">' + esc(cached.errorReason) + "</div>";
        }
        var mainText = cached.resultText || cached.excerpt || "";
        if (mainText) {
          var isTbl = isMdTableText(mainText);
          bodyHtml +=
            '<div class="loa-peek-body loa-selectable' + (isTbl ? ' loa-md' : '') + '">' + taskBodyHtml(mainText) + "</div>";
        } else if (!cached.errorReason) {
          bodyHtml +=
            '<p class="loa-peek-muted">' +
            esc(item.isActive ? "任务正在后台执行，尚无输出摘要。" : "暂无可显示的结果摘要。") +
            "</p>";
        }
        if (Array.isArray(cached.inbox) && cached.inbox.length > 0) {
          bodyHtml +=
            '<div class="loa-peek-inbox"><div class="loa-peek-meta">任务信箱 (' +
            cached.inbox.length +
            ")</div>" +
            cached.inbox
              .slice(-3)
              .map(function (m) {
                return (
                  '<div class="loa-peek-inbox-row loa-selectable">' +
                  '<span class="loa-inbox-st">' +
                  (m.delivered_at ? "✓ 已查收" : "● 待查收") +
                  "</span> " +
                  esc(m.text || "") +
                  "</div>"
                );
              })
              .join("") +
            "</div>";
        }
      } else if (item.tooltip) {
        bodyHtml +=
          '<div class="loa-peek-body loa-selectable">' + esc(item.tooltip) + "</div>";
      }

      if (item.partialPermissionDenied && item.permissionWarning) {
        bodyHtml +=
          '<div class="loa-peek-warn">' +
          esc(item.permissionWarning) +
          ' <button type="button" class="loa-link" data-act="openTaskPermissions" data-task-id="' +
          esc(item.taskId) +
          '">权限设置</button></div>';
      }

      // Multi-round history drawer inside task detail
      if (Array.isArray(item.rounds) && item.rounds.length > 1) {
        bodyHtml +=
          '<div class="loa-peek-rounds"><div class="loa-peek-meta">多轮记录 (' +
          item.rounds.length +
          " 轮)</div>" +
          item.rounds
            .map(function (rd) {
              var rdId = rd.roundId || rd.taskId || "";
              return (
                '<div class="loa-peek-round-row">' +
                "<span>R" +
                esc(rd.roundIndex || "") +
                " · " +
                esc(rd.statusLabel || rd.status || "") +
                (rd.durationText ? " · " + esc(rd.durationText) : "") +
                (rd.usageText ? " · " + esc(rd.usageText) : "") +
                "</span>" +
                '<button type="button" class="loa-link" data-act="viewRoundResult" data-round-id="' +
                esc(rdId) +
                '" data-work-id="' +
                esc(item.workId) +
                '">查看</button>' +
                "</div>"
              );
            })
            .join("") +
          "</div>";
      }
    }

    // Action buttons inside peek detail
    var acts = [];
    if (isConv) {
      if (item.sessionKey) {
        acts.push(
          '<button type="button" class="loa-btn-sm loa-btn-pri" data-act="openConversation" data-session-key="' +
            esc(item.sessionKey) +
            '">打开对话</button>'
        );
        if (item.isClosed) {
          acts.push(
            '<button type="button" class="loa-btn-sm" data-act="confirmReopen" data-session-key="' +
              esc(item.sessionKey) +
              '">恢复会话</button>'
          );
        } else {
          acts.push(
            '<button type="button" class="loa-btn-sm" data-act="focusConv" data-session-key="' +
              esc(item.sessionKey) +
              '" data-term-id="' +
              esc(item.termId || "") +
              '">定位终端</button>'
          );
        }
        acts.push(
          '<button type="button" class="loa-btn-sm" data-act="sendFromSource" data-session-key="' +
            esc(item.sessionKey) +
            '">发给…</button>'
        );
        acts.push(
          '<button type="button" class="loa-btn-sm" data-act="openHandoffPicker" data-item-id="' +
            esc(item.itemId) +
            '">交接…</button>'
        );
        acts.push(
          '<button type="button" class="loa-btn-sm" data-act="editSessionNote" data-session-key="' +
            esc(item.sessionKey) +
            '">备注</button>'
        );
        if (item.canLocate) {
          acts.push(
            '<button type="button" class="loa-btn-sm" data-act="locateTerminal" data-session-key="' +
              esc(item.sessionKey) +
              '">绑定终端</button>'
          );
        }
      }
    } else {
      if (isBusyTask) {
        acts.push(
          '<button type="button" class="loa-btn-sm loa-btn-pri" data-act="openTaskRound" data-task-id="' +
            esc(item.taskId) +
            '" data-work-id="' +
            esc(item.workId || "") +
            '">' +
            (item.isCommander ? "向本轮汇报" : "向本轮发消息") +
            "</button>"
        );
        acts.push(
          '<button type="button" class="loa-btn-sm" data-act="taskMenu" data-task-id="' +
            esc(item.taskId) +
            '">更多…</button>'
        );
        acts.push('<span class="loa-peek-guard">后台任务 · 双击不接管</span>');
      } else {
        acts.push(
          '<button type="button" class="loa-btn-sm loa-btn-pri" data-act="openTaskResult" data-task-id="' +
            esc(item.taskId) +
            '">打开完整结果</button>'
        );
        acts.push(
          '<button type="button" class="loa-btn-sm" data-act="openHandoffPicker" data-item-id="' +
            esc(item.itemId) +
            '">交接给对话…</button>'
        );
        acts.push(
          '<button type="button" class="loa-btn-sm" data-act="openFollowUpModal" data-task-id="' +
            esc(item.taskId) +
            '">追问</button>'
        );
        acts.push(
          '<button type="button" class="loa-btn-sm" data-act="taskMenu" data-task-id="' +
            esc(item.taskId) +
            '">更多…</button>'
        );
      }
    }

    return (
      '<section class="loa-peek" data-patch-key="peek:' +
      esc(item.itemId) +
      '" data-peek-for="' +
      esc(item.itemId) +
      '">' +
      '<div class="loa-peek-hdr">' +
      '<div class="loa-peek-titles">' +
      '<strong class="loa-selectable">' +
      esc(headerTitle) +
      "</strong>" +
      '<span class="loa-peek-sub">' +
      esc(headerSub) +
      "</span>" +
      "</div>" +
      '<button type="button" class="loa-icon-btn" data-act="closePeek" aria-label="收起详情" title="收起详情">×</button>' +
      "</div>" +
      bodyHtml +
      '<div class="loa-peek-acts">' +
      acts.join("") +
      "</div>" +
      "</section>"
    );
  }

  // ---- Shared Real-Data Timeline Renderer (honest curves, 4 styles, 2 units, 3 windows) ----
  function renderSharedTimelineHtml(opts) {
    var m = opts.model;
    var tl = m && m.timeline;
    if (!tl) {
      return '<div class="loa-empty">暂无时间线数据</div>';
    }
    var winH = Number(tl.windowHours || m.timelineWindowHours || 6);
    var styleMode = String(m.timelineStyle || "color");
    var unitMode = String(m.timelineUnit || "wpm");
    var counts = tl.statusCounts || {};
    var lanes = Array.isArray(tl.lanes) ? tl.lanes : [];
    var narrowTl = (rootEl ? rootEl.clientWidth : window.innerWidth) < 480;
    var ticks = narrowTl && Array.isArray(tl.ticks3) && tl.ticks3.length > 0
      ? tl.ticks3
      : Array.isArray(tl.ticks6) && tl.ticks6.length > 0
      ? tl.ticks6
      : tl.ticks3 || [];
    var nowFrac = typeof tl.nowFrac === "number" ? tl.nowFrac : 1;
    var winStart = Number(tl.windowStartMs || 0);
    var winEnd = Number(tl.windowEndMs || winStart + winH * 3600000);
    var winSpan = Math.max(1, winEnd - winStart);

    // Compute p95 rate across real buckets in window for honest visual scaling.
    var rateSamples = [];
    for (var li = 0; li < lanes.length; li++) {
      var lrows = lanes[li].rows || [];
      for (var ri = 0; ri < lrows.length; ri++) {
        var hp = lrows[ri].heatProfile;
        if (!hp || !Array.isArray(hp.buckets)) continue;
        var stepSec = Math.max(1, hp.bucketStepSec || 300);
        for (var bi = 0; bi < hp.buckets.length; bi++) {
          var wt = Number(hp.buckets[bi][1]);
          if (Number.isFinite(wt) && wt > 0) {
            var rateVal =
              unitMode === "quota_pct_hr" && hp.quotaPctPer1mWt > 0
                ? (wt / (stepSec / 3600) / 1e6) * hp.quotaPctPer1mWt
                : wt / (stepSec / 60);
            if (rateVal > 0) rateSamples.push(rateVal);
          }
        }
      }
    }
    rateSamples.sort(function (a, b) {
      return a - b;
    });
    var p95 =
      rateSamples.length > 0
        ? rateSamples[Math.min(rateSamples.length - 1, Math.floor(rateSamples.length * 0.95))]
        : unitMode === "quota_pct_hr"
        ? 0.5
        : 10000;
    p95 = Math.max(unitMode === "quota_pct_hr" ? 0.5 : 10000, p95);

    var controlsHtml =
      '<div class="loa-tl-controls">' +
      '<div class="loa-tl-counts">' +
      '<span>运行 <b>' +
      esc(counts.running || 0) +
      "</b></span>" +
      '<span>完成 <b>' +
      esc(counts.completed || 0) +
      "</b></span>" +
      (counts.failed
        ? '<span class="loa-bad">失败 <b>' + esc(counts.failed) + "</b></span>"
        : "") +
      "</div>" +
      '<div class="loa-tl-switches">' +
      '<div class="loa-seg" role="group" aria-label="时间线样式">' +
      [
        ["color", "色阶"],
        ["waveform", "声波"],
        ["wave", "面积"],
        ["bars", "微柱"],
      ]
        .map(function (pair) {
          return (
            '<button type="button" class="loa-seg-btn' +
            (styleMode === pair[0] ? " is-active" : "") +
            '" data-act="setTimelineStyle" data-style="' +
            pair[0] +
            '" aria-pressed="' +
            (styleMode === pair[0] ? "true" : "false") +
            '">' +
            pair[1] +
            "</button>"
          );
        })
        .join("") +
      "</div>" +
      '<div class="loa-seg" role="group" aria-label="速率单位">' +
      '<button type="button" class="loa-seg-btn' +
      (unitMode === "wpm" ? " is-active" : "") +
      '" data-act="setTimelineUnit" data-unit="wpm">tok/m</button>' +
      '<button type="button" class="loa-seg-btn' +
      (unitMode === "quota_pct_hr" ? " is-active" : "") +
      '" data-act="setTimelineUnit" data-unit="quota_pct_hr">%/h</button>' +
      "</div>" +
      '<div class="loa-seg" role="group" aria-label="时间窗口">' +
      [1, 6, 24]
        .map(function (h) {
          return (
            '<button type="button" class="loa-seg-btn' +
            (winH === h ? " is-active" : "") +
            '" data-act="setTimelineWindow" data-hours="' +
            h +
            '">' +
            h +
            "h</button>"
          );
        })
        .join("") +
      "</div>" +
      "</div>" +
      "</div>";

    if (!tl.hasVisibleTasks || lanes.length === 0) {
      return (
        controlsHtml +
        '<div class="loa-empty">' +
        esc(tl.emptyWindowHint || "当前时间窗口内暂无活动记录") +
        "</div>"
      );
    }

    var axisHtml =
      '<div class="loa-tl-axis">' +
      '<span class="loa-tl-axis-l">' +
      esc(winH + "h · ") +
      '<span data-timeline-clock>' +
      esc(tl.clockText || "") +
      "</span></span>" +
      '<div class="loa-tl-axis-track">' +
      ticks
        .map(function (tk) {
          return (
            '<span class="loa-tl-tick' +
            (tk.isNow ? " is-now" : "") +
            '" style="left:' +
            Math.max(4, Math.min(96, tk.pct)) +
            '%">' +
            esc(tk.label) +
            "</span>"
          );
        })
        .join("") +
      "</div>" +
      '<span class="loa-tl-axis-r">累计</span>' +
      "</div>";

    var rowsHtml = lanes
      .map(function (lane) {
        var lRows = Array.isArray(lane.rows) ? lane.rows : [];
        if (lRows.length === 0) return "";
        return (
          '<div class="loa-tl-lane-hdr">' +
          '<span class="loa-tl-lane-name cut">' +
          esc(lane.cardName || "其他") +
          "</span>" +
          '<div class="loa-tl-lane-grid">' +
          '<i class="loa-tl-now" style="left:' +
          (nowFrac * 100).toFixed(2) +
          '%"></i>' +
          "</div>" +
          "<span></span>" +
          "</div>" +
          lRows
            .map(function (row) {
              var cli = Rules.normalizeCli(row.cli);
              var isConv = row.rowKind === "conversation";
              var itemId = isConv
                ? "conv:" + (row.sessionKey || "")
                : "task:" + (row.taskId || "");
              var shortName = row.parentTitle
                ? Rules.shortenTitle(row.title, row.parentTitle)
                : row.title;
              var svgHtml = renderTimelineRowSvg(row, {
                winStart: winStart,
                winEnd: winEnd,
                winSpan: winSpan,
                nowFrac: nowFrac,
                styleMode: styleMode,
                unitMode: unitMode,
                p95: p95,
              });
              var badge = "";
              if (row.isOverdue) {
                badge = '<span class="loa-tl-chip is-ov">超时</span>';
              } else if (row.visualKind === "failed") {
                badge = '<span class="loa-tl-chip is-fail">×</span>';
              } else if (row.statusLabel && row.statusLabel.indexOf("等") === 0) {
                badge =
                  '<span class="loa-tl-chip is-wait">' +
                  esc(row.statusLabel) +
                  "</span>";
              }
              var isRowOpen = Boolean(ui.openPeekId && ui.openPeekId === itemId);
              var renderedMap = (opts && opts.renderedPeekIds) || ui.lastRenderedPeekIds || {};
              var peekSource = (opts && opts.openPeekSource) || ui.openPeekSource || "";
              var rowItem = ui.model && ui.model.itemIndex && ui.model.itemIndex[itemId];
              var inlinePeekHtml =
                isRowOpen && rowItem && (peekSource === "timeline" || !renderedMap[itemId])
                  ? renderPeekPanelHtml(rowItem)
                  : "";
              return (
                '<div class="loa-tl-row' +
                (isRowOpen ? " is-open" : "") +
                '" role="button" data-cli="' +
                cli +
                '" data-status="' +
                esc(row.visualKind || row.status || "") +
                '" data-task-id="' +
                esc(row.taskId || "") +
                '" data-session-key="' +
                esc(row.sessionKey || "") +
                '" data-item-ref="' +
                esc(itemId) +
                '" aria-expanded="' +
                (isRowOpen ? "true" : "false") +
                '" title="' +
                esc(row.tooltip || row.title) +
                '" tabindex="0">' +
                '<div class="loa-tl-lbl' +
                (row.depth > 0 ? " is-child" : "") +
                '">' +
                (row.depth > 0 ? '<span class="loa-tl-elbow">└</span>' : "") +
                '<i class="loa-tl-mark"></i>' +
                (isConv ? '<span class="loa-tl-conv">主</span>' : "") +
                '<span class="loa-tl-name cut">' +
                esc(shortName) +
                "</span>" +
                badge +
                "</div>" +
                '<div class="loa-tl-track">' +
                '<i class="loa-tl-now" style="left:' +
                (nowFrac * 100).toFixed(2) +
                '%"></i>' +
                (nowFrac < 0.999
                  ? '<i class="loa-tl-future" style="left:' +
                    (nowFrac * 100).toFixed(2) +
                    '%"></i>'
                  : "") +
                svgHtml +
                "</div>" +
                '<div class="loa-tl-tot cut">' +
                esc(row.ownTotalDisplay || row.durationText || "") +
                "</div>" +
                "</div>" +
                inlinePeekHtml
              );
            })
            .join("")
        );
      })
      .join("");

    return (
      controlsHtml +
      '<div class="loa-tl-board" data-timeline-style="' +
      esc(styleMode) +
      '">' +
      axisHtml +
      rowsHtml +
      "</div>"
    );
  }

  function renderTimelineRowSvg(row, opts) {
    var W = 320;
    var H = 22;
    var yMid = H / 2;
    var segs = Array.isArray(row.segments) && row.segments.length > 0 ? row.segments : [row];
    var parts = [];
    var uid = "tl_" + Rules.stableHash(String(row.taskId || row.sessionKey || row.title));
    parts.push(
      '<defs><pattern id="' +
        uid +
        '_h" width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">' +
        '<line x1="0" y1="0" x2="0" y2="6" stroke="var(--loa-amber,#d99f3c)" stroke-width="2.2" opacity="0.78"/></pattern></defs>'
    );

    for (var s = 0; s < segs.length; s++) {
      var seg = segs[s];
      var x0 = Math.max(0, Math.min(W, Number(seg.startFrac || 0) * W));
      var x1 = Math.max(x0 + 2, Math.min(W, Number(seg.endFrac || 0) * W));
      var sw = Math.max(2, x1 - x0);
      var superseded = s < segs.length - 1;
      var opacity = superseded ? "0.38" : "1";
      var isFail = seg.visualKind === "failed";
      var fillCol = isFail ? "var(--loa-red,#d9645e)" : "var(--cli-c,#68a4dc)";

      parts.push(
        '<rect x="' +
          x0.toFixed(1) +
          '" y="' +
          (yMid - 4).toFixed(1) +
          '" width="' +
          sw.toFixed(1) +
          '" height="8" rx="3" fill="' +
          fillCol +
          '" opacity="' +
          (superseded ? "0.24" : "0.35") +
          '" stroke="' +
          fillCol +
          '" stroke-opacity="' +
          opacity +
          '" stroke-width="0.9"/>'
      );

      // Overdue hatch overlay (non-color cue)
      if (seg.isOverdue && typeof seg.overdueStartFrac === "number") {
        var ox0 = Math.max(x0, Math.min(x1, seg.overdueStartFrac * W));
        var ow = Math.max(2, x1 - ox0);
        parts.push(
          '<rect x="' +
            ox0.toFixed(1) +
            '" y="' +
            (yMid - 4).toFixed(1) +
            '" width="' +
            ow.toFixed(1) +
            '" height="8" rx="2" fill="url(#' +
            uid +
            '_h)" stroke="var(--loa-amber,#d99f3c)" stroke-width="1"/>'
        );
      }

      // Deadline tick
      if (typeof seg.deadlineFrac === "number" && seg.deadlineFrac >= 0 && seg.deadlineFrac <= 1) {
        var dx = seg.deadlineFrac * W;
        parts.push(
          '<line x1="' +
            dx.toFixed(1) +
            '" y1="2" x2="' +
            dx.toFixed(1) +
            '" y2="' +
            (H - 2) +
            '" stroke="var(--loa-amber,#d99f3c)" stroke-width="1.2" stroke-dasharray="2,2"/>'
        );
      }
    }

    // Real bucket overlay (ONLY when real buckets exist; never fabricated!)
    // A4: Keep covered 0 buckets at baseline; break path across missing gaps (> 1.55 * step).
    var hp = row.heatProfile;
    if (hp && Array.isArray(hp.buckets) && hp.buckets.length > 0) {
      var stepSec = Math.max(1, hp.bucketStepSec || 300);
      var stepMs = stepSec * 1000;
      var pts = [];
      for (var bi = 0; bi < hp.buckets.length; bi++) {
        var b = hp.buckets[bi];
        if (!Array.isArray(b) || b.length < 2) continue;
        var bMs = Number(b[0]) * 1000;
        var wt = Number(b[1]);
        if (!Number.isFinite(bMs) || !Number.isFinite(wt) || wt < 0) continue;
        var bx = ((bMs + stepMs * 0.5 - opts.winStart) / opts.winSpan) * W;
        if (bx < 0 || bx > W) continue;
        var rVal =
          wt <= 0
            ? 0
            : opts.unitMode === "quota_pct_hr" && hp.quotaPctPer1mWt > 0
            ? (wt / (stepSec / 3600) / 1e6) * hp.quotaPctPer1mWt
            : wt / (stepSec / 60);
        var norm = rVal <= 0 ? 0 : Math.min(1, Math.sqrt(rVal / opts.p95));
        pts.push({ tsMs: bMs, x: bx, norm: norm, bw: Math.max(2, (stepMs / opts.winSpan) * W) });
      }
      pts.sort(function (a, b) {
        return a.tsMs - b.tsMs;
      });
      if (pts.length > 0) {
        var strokeCol = row.visualKind === "failed" ? "var(--loa-red,#d9645e)" : "var(--cli-c,#68a4dc)";
        if (opts.styleMode === "bars") {
          for (var p1 = 0; p1 < pts.length; p1++) {
            if (pts[p1].norm <= 0) continue;
            var bh = Math.max(2, pts[p1].norm * (H - 4));
            parts.push(
              '<rect x="' +
                (pts[p1].x - pts[p1].bw * 0.4).toFixed(1) +
                '" y="' +
                (H - 2 - bh).toFixed(1) +
                '" width="' +
                Math.max(2, pts[p1].bw * 0.8).toFixed(1) +
                '" height="' +
                bh.toFixed(1) +
                '" rx="1" fill="' +
                strokeCol +
                '" opacity="0.88"/>'
            );
          }
        } else if (opts.styleMode === "waveform") {
          for (var p2 = 0; p2 < pts.length; p2++) {
            if (pts[p2].norm <= 0) continue;
            var half = Math.max(1.5, pts[p2].norm * (yMid - 2));
            parts.push(
              '<rect x="' +
                (pts[p2].x - pts[p2].bw * 0.4).toFixed(1) +
                '" y="' +
                (yMid - half).toFixed(1) +
                '" width="' +
                Math.max(2, pts[p2].bw * 0.8).toFixed(1) +
                '" height="' +
                (half * 2).toFixed(1) +
                '" rx="1" fill="' +
                strokeCol +
                '" opacity="0.9"/>'
            );
          }
        } else if (opts.styleMode === "wave") {
          // Break into disjoint runs wherever dt > stepMs * 1.55 (never interpolate across missing hours!)
          var gapMs = stepMs * 1.55;
          var runs = [];
          var cur = [pts[0]];
          for (var wi = 1; wi < pts.length; wi++) {
            if (pts[wi].tsMs - pts[wi - 1].tsMs > gapMs) {
              runs.push(cur);
              cur = [pts[wi]];
            } else {
              cur.push(pts[wi]);
            }
          }
          runs.push(cur);
          for (var wr = 0; wr < runs.length; wr++) {
            var run = runs[wr];
            if (run.length === 1) {
              if (run[0].norm > 0) {
                var sbh = Math.max(2, run[0].norm * (H - 5));
                parts.push(
                  '<rect x="' +
                    (run[0].x - run[0].bw * 0.4).toFixed(1) +
                    '" y="' +
                    (H - 2 - sbh).toFixed(1) +
                    '" width="' +
                    Math.max(2, run[0].bw * 0.8).toFixed(1) +
                    '" height="' +
                    sbh.toFixed(1) +
                    '" rx="1" fill="' +
                    strokeCol +
                    '" opacity="0.85"/>'
                );
              }
            } else {
              var segCoords = run.map(function (pt) {
                return pt.x.toFixed(1) + "," + (H - 2 - pt.norm * (H - 5)).toFixed(1);
              });
              var segArea =
                "M" +
                run[0].x.toFixed(1) +
                "," +
                (H - 2) +
                " L" +
                segCoords.join(" L") +
                " L" +
                run[run.length - 1].x.toFixed(1) +
                "," +
                (H - 2) +
                " Z";
              parts.push('<path d="' + segArea + '" fill="' + strokeCol + '" opacity="0.32"/>');
              parts.push(
                '<path fill="none" d="M' +
                  segCoords.join(" L") +
                  '" stroke="' +
                  strokeCol +
                  '" stroke-width="1.4"/>'
              );
            }
          }
        } else {
          // color intensity bands
          for (var p3 = 0; p3 < pts.length; p3++) {
            if (pts[p3].norm <= 0) continue;
            parts.push(
              '<rect x="' +
                (pts[p3].x - pts[p3].bw * 0.5).toFixed(1) +
                '" y="' +
                (yMid - 4).toFixed(1) +
                '" width="' +
                Math.max(2.2, pts[p3].bw).toFixed(1) +
                '" height="8" rx="1.5" fill="' +
                strokeCol +
                '" opacity="' +
                (0.25 + pts[p3].norm * 0.72).toFixed(2) +
                '"/>'
            );
          }
        }
      }
    }

    // End status marker (failed X / running dot)
    var lastSeg = segs[segs.length - 1];
    var endX = Math.max(4, Math.min(W - 4, Number(lastSeg.endFrac || 0) * W));
    if (lastSeg.visualKind === "failed") {
      parts.push(
        '<circle cx="' +
          endX.toFixed(1) +
          '" cy="' +
          yMid +
          '" r="5.5" fill="var(--loa-red-soft,rgba(217,100,94,0.22))" stroke="var(--loa-red,#d9645e)" stroke-width="1.2"/>' +
          '<path d="M' +
          (endX - 2.2).toFixed(1) +
          "," +
          (yMid - 2.2) +
          " L" +
          (endX + 2.2).toFixed(1) +
          "," +
          (yMid + 2.2) +
          " M" +
          (endX + 2.2).toFixed(1) +
          "," +
          (yMid - 2.2) +
          " L" +
          (endX - 2.2).toFixed(1) +
          "," +
          (yMid + 2.2) +
          '" stroke="var(--loa-red,#d9645e)" stroke-width="1.4"/>'
      );
    } else if (lastSeg.visualKind === "running") {
      parts.push(
        '<circle cx="' +
          endX.toFixed(1) +
          '" cy="' +
          yMid +
          '" r="3.2" fill="' +
          (lastSeg.isOverdue ? "var(--loa-amber,#d99f3c)" : "var(--cli-c,#68a4dc)") +
          '"/>'
      );
    }

    return (
      '<svg class="loa-tl-svg" viewBox="0 0 ' +
      W +
      " " +
      H +
      '" preserveAspectRatio="none" aria-hidden="true">' +
      parts.join("") +
      "</svg>"
    );
  }

  // ---- Shared Roundtable Detail Renderer (full parity: tabs, participants, copy, comment, extend, stop, detach) ----
  function renderSharedRoundtableDetailHtml(rt, rtUi) {
    if (!rt) return "";
    var tab = (rtUi && rtUi.tabs && rtUi.tabs[rt.roundtableId]) || "discussion";
    var selPid =
      (rtUi && rtUi.selectedParticipants && rtUi.selectedParticipants[rt.roundtableId]) ||
      (rt.participants && rt.participants[0] && rt.participants[0].participantId) ||
      "";
    var tabsHtml = [
      ["discussion", "讨论"],
      ["evidence", "证据"],
      ["cost", "花费"],
      ["participants", "成员"],
    ]
      .map(function (t) {
        return (
          '<button type="button" class="loa-rt-tab' +
          (tab === t[0] ? " is-active" : "") +
          '" data-act="roundtableTab" data-rt-id="' +
          esc(rt.roundtableId) +
          '" data-tab="' +
          t[0] +
          '">' +
          t[1] +
          "</button>"
        );
      })
      .join("");

    var body = "";
    var isDerive = rt.kind === "derive";
    if (tab === "discussion") {
      if (isDerive) {
        body +=
          '<div class="loa-peek-kv">' +
          "<span>轮次 R" +
          esc(rt.currentRound) +
          "/" +
          esc(rt.maxRounds) +
          "</span>" +
          (rt.outcome === "explored" ? "<span>推导完成</span>" : "") +
          "<span>候选 " +
          esc(rt.candidatesCount || 0) +
          " · 待测 " +
          esc(rt.pendingTestsCount || 0) +
          "</span>" +
          "</div>";
      } else {
        var props = Array.isArray(rt.propositions) ? rt.propositions : [];
        var issues = Array.isArray(rt.issues) ? rt.issues : [];
        body +=
          '<div class="loa-peek-kv">' +
          "<span>轮次 R" +
          esc(rt.currentRound) +
          "/" +
          esc(rt.maxRounds) +
          "</span>" +
          "<span>已解决 " +
          esc(rt.resolvedIssues || 0) +
          "</span>" +
          "<span>阻断 " +
          esc(rt.openBlockers || 0) +
          "</span>" +
          "</div>";
        if (issues.length > 0) {
          body +=
            '<div class="loa-rt-sublist">' +
            issues
              .slice(0, 6)
              .map(function (is) {
                return (
                  '<div class="loa-rt-row loa-selectable"><b>' +
                  esc(is.id || "") +
                  "</b> [" +
                  esc(is.status || "") +
                  "] " +
                  esc(is.summary || "") +
                  "</div>"
                );
              })
              .join("") +
            "</div>";
        }
        if (props.length > 0) {
          body +=
            '<div class="loa-rt-sublist">' +
            props
              .slice(0, 6)
              .map(function (pr) {
                return (
                  '<div class="loa-rt-row loa-selectable"><b>' +
                  esc(pr.id || "") +
                  " v" +
                  esc(pr.version || 1) +
                  "</b> " +
                  esc(pr.text || "") +
                  (pr.unanimous ? " ✓" : "") +
                  "</div>"
                );
              })
              .join("") +
            "</div>";
        }
        if (issues.length === 0 && props.length === 0) {
          body += '<p class="loa-peek-muted">暂无命题或议题记录。</p>';
        }
      }
    } else if (tab === "evidence") {
      var evs = Array.isArray(rt.evidence) ? rt.evidence : [];
      var exps = Array.isArray(rt.experiments) ? rt.experiments : [];
      if (exps.length > 0) {
        body +=
          '<div class="loa-rt-sublist">' +
          exps
            .map(function (ex) {
              return (
                '<div class="loa-rt-row loa-selectable"><b>' +
                esc(ex.id || "") +
                "</b> " +
                esc(ex.title || ex.whatToRun || "") +
                " (" +
                esc(ex.status || "") +
                ")</div>"
              );
            })
            .join("") +
          "</div>";
      }
      if (evs.length > 0) {
        body +=
          '<div class="loa-rt-sublist">' +
          evs
            .map(function (ev) {
              return (
                '<div class="loa-rt-row loa-selectable">' +
                esc(ev.label || ev.id || "") +
                "</div>"
              );
            })
            .join("") +
          "</div>";
      }
      if (evs.length === 0 && exps.length === 0) {
        body += '<p class="loa-peek-muted">暂无实验或共享证据记录。</p>';
      }
    } else if (tab === "cost") {
      body +=
        '<div class="loa-rt-row loa-selectable">合计：' +
        esc(Rules.formatCompactCostText(rt.costSummaryText) || "未知") +
        "</div>";
      if (rt.projectedNextRoundText) {
        body +=
          '<div class="loa-rt-row loa-selectable">下轮预估：' +
          esc(Rules.formatCompactCostText(rt.projectedNextRoundText) || rt.projectedNextRoundText) +
          "</div>";
      }
      (rt.participants || []).forEach(function (pt) {
        body +=
          '<div class="loa-rt-row loa-selectable">' +
          esc(pt.participantId) +
          " (" +
          esc(Rules.cliLabel(pt.cli)) +
          "): " +
          esc(Rules.formatCompactCostText(pt.costText) || "未知") +
          "</div>";
      });
    } else {
      // participants
      var pts = Array.isArray(rt.participants) ? rt.participants : [];
      body +=
        '<div class="loa-rt-pills">' +
        pts
          .map(function (pt) {
            return (
              '<button type="button" class="loa-rt-tab' +
              (selPid === pt.participantId ? " is-active" : "") +
              '" data-act="roundtableSelectParticipant" data-rt-id="' +
              esc(rt.roundtableId) +
              '" data-participant="' +
              esc(pt.participantId) +
              '">' +
              esc(pt.participantId) +
              " · " +
              esc(pt.stateLabel || pt.state) +
              "</button>"
            );
          })
          .join("") +
        "</div>";
      var curPt = pts.find(function (pt) {
        return pt.participantId === selPid;
      }) || pts[0];
      if (curPt) {
        body +=
          '<div class="loa-rt-excerpt loa-selectable">' +
          '<div><b>' +
          esc(curPt.participantId) +
          "</b> (" +
          esc(Rules.cliLabel(curPt.cli)) +
          (curPt.isHost ? " · 主持" : "") +
          (curPt.originMode === "copy"
            ? " · 分支" + (curPt.originLabel ? "（" + esc(curPt.originLabel) + "）" : "")
            : curPt.originMode === "continued"
            ? " · 续用" + (curPt.originLabel ? "（" + esc(curPt.originLabel) + "）" : "")
            : "") +
          ") · " +
          esc(curPt.stateLabel || curPt.state) +
          (curPt.originMode && curPt.originMode !== "new" && typeof curPt.priorTurns === "number"
            ? ' <span class="loa-peek-muted">· 前序 ' + esc(curPt.priorTurns) + " 轮</span>"
            : "") +
          "</div>" +
          (curPt.latestExcerpt
            ? "<p>" + esc(curPt.latestExcerpt) + "</p>"
            : '<p class="loa-peek-muted">暂无最新回复摘要。</p>') +
          (!rt.isTerminal && !curPt.isHost && !curPt.detached
            ? '<button type="button" class="loa-btn-sm" data-act="roundtableDetach" data-rt-id="' +
              esc(rt.roundtableId) +
              '" data-participant="' +
              esc(curPt.participantId) +
              '" data-task-id="' +
              esc(curPt.taskId || "") +
              '">分离成员</button>'
            : "") +
          "</div>";
      }
    }

    var actionsHtml =
      '<div class="loa-peek-acts">' +
      (rt.continuationCommand
        ? '<button type="button" class="loa-btn-sm" data-act="roundtableCopyCmd" data-cmd="' +
          esc(rt.continuationCommand) +
          '">复制续跑命令</button>'
        : "") +
      (!rt.isTerminal
        ? '<button type="button" class="loa-btn-sm" data-act="roundtableComment" data-rt-id="' +
          esc(rt.roundtableId) +
          '">轮间留言</button>' +
          '<button type="button" class="loa-btn-sm" data-act="roundtableExtend" data-rt-id="' +
          esc(rt.roundtableId) +
          '">延长上限</button>' +
          '<button type="button" class="loa-btn-sm loa-btn-danger" data-act="roundtableStop" data-rt-id="' +
          esc(rt.roundtableId) +
          '">停止圆桌</button>'
        : rt.unclosed
        ? '<button type="button" class="loa-btn-sm loa-btn-danger" data-act="roundtableStop" data-rt-id="' +
          esc(rt.roundtableId) +
          '">停止圆桌</button>'
        : "") +
      "</div>";

    return (
      '<div class="loa-rt-detail" data-patch-key="rt-detail:' +
      esc(rt.roundtableId) +
      '">' +
      '<div class="loa-rt-tabs">' +
      tabsHtml +
      "</div>" +
      body +
      actionsHtml +
      "</div>"
    );
  }

  // ---- Shared Sidebar Inline Delegate / Commander Form ----
  function renderSharedDelegateFormHtml(card, model) {
    var form = model && model.openDelegateForm;
    var cardId = (card && (card.cardId || card.id)) || "";
    if (!form || !cardId || form.cardId !== cardId) return "";
    var roster = Array.isArray(model.delegateRoster) ? model.delegateRoster : [];
    var resumeOpts = Array.isArray(model.delegateResumeOptions) ? model.delegateResumeOptions : [];
    var draftKeyBrief = "delegate:brief:" + cardId;
    var draftKeyCwd = "delegate:cwd:" + cardId;
    var briefVal = Object.prototype.hasOwnProperty.call(ui.drafts, draftKeyBrief)
      ? ui.drafts[draftKeyBrief]
      : form.briefText || "";
    var cwdVal = Object.prototype.hasOwnProperty.call(ui.drafts, draftKeyCwd)
      ? ui.drafts[draftKeyCwd]
      : form.cwd || "";

    return (
      '<div class="loa-inline-form" data-patch-key="delegate-form:' +
      esc(cardId) +
      '">' +
      '<div class="loa-peek-hdr">' +
      "<strong>" +
      (form.mode === "commander" ? "启动 Commander 编排" : "委派后台任务") +
      "</strong>" +
      '<button type="button" class="loa-icon-btn" data-act="closeDelegateForm" aria-label="关闭表单">×</button>' +
      "</div>" +
      (form.errorMessage
        ? '<div class="loa-peek-err">' + esc(form.errorMessage) + "</div>"
        : "") +
      (model.rosterUnavailable
        ? '<div class="loa-peek-warn">未加载到可用名册 <button type="button" class="loa-link" data-act="refreshDelegateRoster">重试</button></div>'
        : "") +
      '<label class="loa-field-lbl">目标' +
      '<select class="loa-field" data-act-change="delegateFormFieldChange" data-field="to" data-focus-key="delegate:to:' +
      esc(cardId) +
      '">' +
      roster
        .map(function (r) {
          return (
            '<option value="' +
            esc(r.canonical) +
            '"' +
            (form.to === r.canonical ? " selected" : "") +
            ">" +
            esc(r.label || r.canonical) +
            "</option>"
          );
        })
        .join("") +
      "</select></label>" +
      '<label class="loa-field-lbl" for="loaDelegateBrief-' +
      esc(cardId) +
      '">任务说明</label>' +
      '<textarea id="loaDelegateBrief-' +
      esc(cardId) +
      '" autocomplete="off" class="loa-field" rows="3" data-draft-key="' +
      esc(draftKeyBrief) +
      '" data-draft-msg="delegateFormDraft" data-field="briefText" placeholder="输入任务目标、验收标准或约束…">' +
      esc(briefVal) +
      "</textarea>" +
      '<div class="loa-file-row">' +
      '<button type="button" class="loa-btn-sm" data-act="pickDelegateFile">选择任务文件…</button>' +
      (form.briefFile
        ? '<span class="loa-file-pill cut">' +
          esc(form.briefFile) +
          '</span><button type="button" class="loa-link" data-act="clearDelegateFile">清除</button>'
        : "") +
      "</div>" +
      '<label class="loa-field-lbl" for="loaDelegateCwd-' +
      esc(cardId) +
      '">工作目录</label>' +
      '<input id="loaDelegateCwd-' +
      esc(cardId) +
      '" autocomplete="off" type="text" class="loa-field" data-draft-key="' +
      esc(draftKeyCwd) +
      '" data-draft-msg="delegateFormDraft" data-field="cwd" value="' +
      esc(cwdVal) +
      '">' +
      (resumeOpts.length > 0
        ? '<label class="loa-field-lbl">续接会话（可选）' +
          '<select class="loa-field" data-act-change="delegateFormDraft" data-field="resumeValue" data-focus-key="delegate:resume:' +
          esc(cardId) +
          '">' +
          '<option value="">新建独立会话</option>' +
          resumeOpts
            .map(function (ro) {
              return (
                '<option value="' +
                esc(ro.value) +
                '"' +
                (form.resumeValue === ro.value ? " selected" : "") +
                ">" +
                esc(ro.label) +
                "</option>"
              );
            })
            .join("") +
          "</select></label>"
        : "") +
      '<div class="loa-peek-acts">' +
      '<button type="button" class="loa-btn-sm loa-btn-pri" data-act="submitDelegateForm" data-card-id="' +
      esc(cardId) +
      '"' +
      (form.submitting ? " disabled" : "") +
      ">" +
      (form.submitting ? "启动中…" : form.mode === "commander" ? "启动 Commander" : "开始委派") +
      "</button>" +
      '<button type="button" class="loa-btn-sm" data-act="closeDelegateForm">取消</button>' +
      "</div>" +
      "</div>"
    );
  }

  // ---- Shared Sidebar Inline Quick-Send Target Picker & Feedback ----
  function renderSharedQuickSendPickerHtml(conv, model) {
    var html = "";
    var sessionKey = (conv && (conv.sessionKey || conv.id)) || "";
    var cardId = (conv && (conv.cardId !== undefined ? conv.cardId : conv.card)) || "";
    var fb = model && model.quickSendFeedback;
    if (fb && sessionKey && fb.sourceKey === sessionKey) {
      html +=
        '<div class="loa-qs-fb is-' +
        esc(fb.kind || "info") +
        '" data-patch-key="qs-fb:' +
        esc(sessionKey) +
        '">' +
        '<span class="loa-qs-fb-txt">' +
        esc(fb.text || "") +
        "</span>" +
        '<span class="loa-qs-fb-acts">' +
        (fb.canUndo
          ? '<button type="button" class="loa-link" data-act="quickSendUndo">撤销</button>'
          : "") +
        (fb.batchId && fb.itemId
          ? '<button type="button" class="loa-link" data-act="quickSendView">查看</button>'
          : "") +
        (fb.copyText
          ? '<button type="button" class="loa-link" data-act="quickSendCopyClosed">复制原文</button>'
          : "") +
        (fb.targetKey
          ? '<button type="button" class="loa-link" data-act="quickSendJumpTarget" data-target-key="' +
            esc(fb.targetKey) +
            '">' +
            esc(fb.goButtonLabel || "跳转目标") +
            "</button>"
          : "") +
        '<button type="button" class="loa-icon-btn" data-act="quickSendDismissFeedback" aria-label="关闭提示">×</button>' +
        "</span>" +
        "</div>";
    }
    var picker = model && model.openQuickSendPicker;
    if (picker && sessionKey && picker.sourceKey === sessionKey) {
      var targets = Array.isArray(model.quickSendPickerTargets) ? model.quickSendPickerTargets : [];
      var qKey = "qs-search:" + sessionKey;
      var qVal = Object.prototype.hasOwnProperty.call(ui.drafts, qKey)
        ? ui.drafts[qKey]
        : picker.search || "";
      var qLow = qVal.trim().toLowerCase();
      var filtered = targets.filter(function (t) {
        if (!qLow) return true;
        return (
          String(t.title || t.label || "").toLowerCase().indexOf(qLow) >= 0 ||
          String(t.cliLabel || "").toLowerCase().indexOf(qLow) >= 0
        );
      });
      html +=
        '<div class="loa-qs-picker" data-patch-key="qs-picker:' +
        esc(sessionKey) +
        '">' +
        '<div class="loa-peek-hdr">' +
        "<span>选择快捷发送目标</span>" +
        '<button type="button" class="loa-icon-btn" data-act="closeQuickSendPicker" aria-label="关闭">×</button>' +
        "</div>" +
        '<label class="loa-sr-only" for="loaQsSearch-' +
        esc(sessionKey) +
        '">筛选目标对话</label>' +
        '<input id="loaQsSearch-' +
        esc(sessionKey) +
        '" autocomplete="off" type="text" class="loa-field" placeholder="筛选目标对话…" data-draft-key="' +
        esc(qKey) +
        '" data-draft-msg="quickSendPickerSearch" value="' +
        esc(qVal) +
        '">' +
        '<div class="loa-qs-list">' +
        (filtered.length > 0
          ? filtered
              .map(function (t) {
                return (
                  '<div class="loa-qs-row">' +
                  '<button type="button" class="loa-qs-pick cut" data-act="quickSendPickTarget" data-card-id="' +
                  esc(cardId) +
                  '" data-session-key="' +
                  esc(sessionKey) +
                  '" data-target-key="' +
                  esc(t.targetKey) +
                  '">' +
                  "<b>" +
                  esc(t.cliLabel || "") +
                  "</b> " +
                  esc(t.title || t.label || t.targetKey) +
                  (t.isClosed ? " (已关)" : "") +
                  "</button>" +
                  '<button type="button" class="loa-icon-btn' +
                  (t.isPinned ? " is-pinned" : "") +
                  '" data-act="quickSendPinTarget" data-card-id="' +
                  esc(cardId) +
                  '" data-session-key="' +
                  esc(sessionKey) +
                  '" data-target-key="' +
                  esc(t.targetKey) +
                  '" title="' +
                  (t.isPinned ? "已钉选为默认目标" : "钉选为默认目标") +
                  '">★</button>' +
                  '<button type="button" class="loa-btn-sm" data-act="quickSendChooseContent" data-session-key="' +
                  esc(sessionKey) +
                  '" data-target-key="' +
                  esc(t.targetKey) +
                  '">挑内容…</button>' +
                  "</div>"
                );
              })
              .join("")
          : '<div class="loa-peek-muted">暂无可选目标对话。</div>') +
        "</div>" +
        "</div>";
    }
    return html;
  }

  // ---- Shared Sidebar Inline FollowUp / SendToTask Box ----
  function renderSharedInlineTaskBoxHtml(task, model) {
    var html = "";
    var fu = model && model.openFollowUp;
    if (fu && fu.taskId === task.taskId) {
      var fuKey = "followup:" + task.taskId;
      var fuVal = Object.prototype.hasOwnProperty.call(ui.drafts, fuKey)
        ? ui.drafts[fuKey]
        : fu.briefText || "";
      html +=
        '<div class="loa-inline-form" data-patch-key="fu:' +
        esc(task.taskId) +
        '">' +
        '<div class="loa-peek-hdr"><strong>追问新一轮</strong>' +
        '<button type="button" class="loa-icon-btn" data-act="closeFollowUpBox" aria-label="关闭">×</button></div>' +
        (fu.errorMessage ? '<div class="loa-peek-err">' + esc(fu.errorMessage) + "</div>" : "") +
        '<label class="loa-sr-only" for="loaInlineFu-' +
        esc(task.taskId) +
        '">追问内容</label>' +
        '<textarea id="loaInlineFu-' +
        esc(task.taskId) +
        '" autocomplete="off" class="loa-field" rows="3" data-draft-key="' +
        esc(fuKey) +
        '" data-draft-msg="followUpDraft" data-task-id="' +
        esc(task.taskId) +
        '" placeholder="输入追问内容…">' +
        esc(fuVal) +
        "</textarea>" +
        '<div class="loa-peek-acts">' +
        '<button type="button" class="loa-btn-sm loa-btn-pri" data-act="submitFollowUp" data-task-id="' +
        esc(task.taskId) +
        '"' +
        (fu.submitting ? " disabled" : "") +
        ">发送追问</button>" +
        '<button type="button" class="loa-btn-sm" data-act="closeFollowUpBox">取消</button>' +
        "</div></div>";
    }
    var st = model && model.openSendToTask;
    if (st && st.taskId === task.taskId) {
      var stKey = "sendtotask:" + task.taskId;
      var stVal = Object.prototype.hasOwnProperty.call(ui.drafts, stKey)
        ? ui.drafts[stKey]
        : st.text || "";
      html +=
        '<div class="loa-inline-form" data-patch-key="stt:' +
        esc(task.taskId) +
        '">' +
        '<div class="loa-peek-hdr"><strong>' +
        (task.isCommander ? "进展汇报" : "补充指令") +
        "</strong>" +
        '<button type="button" class="loa-icon-btn" data-act="closeSendToTaskBox" aria-label="关闭">×</button></div>' +
        (st.errorMessage ? '<div class="loa-peek-err">' + esc(st.errorMessage) + "</div>" : "") +
        '<label class="loa-sr-only" for="loaInlineStt-' +
        esc(task.taskId) +
        '">' +
        (task.isCommander ? "进展汇报" : "补充指令") +
        "</label>" +
        '<textarea id="loaInlineStt-' +
        esc(task.taskId) +
        '" autocomplete="off" class="loa-field" rows="3" data-draft-key="' +
        esc(stKey) +
        '" data-draft-msg="sendToTaskDraft" data-task-id="' +
        esc(task.taskId) +
        '" placeholder="输入内容（确认后写入任务信箱）…">' +
        esc(stVal) +
        "</textarea>" +
        '<div class="loa-peek-acts">' +
        '<button type="button" class="loa-btn-sm loa-btn-pri" data-act="submitSendToTask" data-task-id="' +
        esc(task.taskId) +
        '"' +
        (st.submitting ? " disabled" : "") +
        ">投递至任务信箱</button>" +
        '<button type="button" class="loa-btn-sm" data-act="closeSendToTaskBox">取消</button>' +
        "</div></div>";
    }
    return html;
  }

  // ---- Modals (Conflict 保留原来的/替换, Handoff Draft, Task Msg Draft, Roundtable Draft, Reopen Confirm, Quota) ----
  function closeModal() {
    ui.activeModal = null;
    if (modalBackdropEl) {
      modalBackdropEl.hidden = true;
      modalBackdropEl.innerHTML = "";
    }
    syncDocumentScrollLock();
  }

  function openModal(spec) {
    ui.activeModal = spec;
    if (!modalBackdropEl) return;
    var title = esc(spec.title || "");
    var body = spec.bodyHtml || "";
    var foot = spec.footHtml || "";
    modalBackdropEl.innerHTML =
      '<div class="loa-modal' + (spec.wide ? " loa-modal-wide" : "") + '" role="dialog" aria-modal="true" aria-label="' +
      title +
      '">' +
      '<div class="loa-modal-hdr"><h2>' +
      title +
      '</h2><button type="button" class="loa-icon-btn" data-act="closeModal" aria-label="关闭">×</button></div>' +
      '<div class="loa-modal-body">' +
      body +
      "</div>" +
      (foot ? '<div class="loa-modal-foot">' + foot + "</div>" : "") +
      "</div>";
    modalBackdropEl.hidden = false;
    syncDocumentScrollLock();
    restoreDraftsIntoDom(modalBackdropEl);
    var firstField = modalBackdropEl.querySelector("textarea, input, select, button.loa-btn-pri");
    if (firstField) {
      try {
        firstField.focus({ preventScroll: true });
      } catch (_e) {}
    }
  }

  function openStageConflictModal(data) {
    var existingItems = Array.isArray(data.existingItems) ? data.existingItems : [];
    var existingSummary =
      existingItems.length > 0
        ? existingItems
            .map(function (it) {
              return (
                (it.sourceLabel || it.source_label || it.sourceKey || "") +
                " " +
                (it.turnsText || "") +
                " (" +
                (it.modeLabel || it.mode || "") +
                ")"
              );
            })
            .join("\n")
        : data.existingSummary || "目标已有待附批次";
    openModal({
      kind: "stage_conflict",
      data: data,
      title: "目标对话已有待附内容",
      bodyHtml:
        '<div class="loa-modal-box"><div class="loa-peek-meta">已在等待（原来的）</div><p class="loa-selectable">' +
        esc(existingSummary) +
        "</p></div>" +
        '<div class="loa-modal-box"><div class="loa-peek-meta">刚拖来的</div><p class="loa-selectable">' +
        esc(data.proposedDesc || "") +
        "</p></div>",
      footHtml:
        '<button type="button" class="loa-btn-sm" data-act="closeModal">保留原来的</button>' +
        '<button type="button" class="loa-btn-sm loa-btn-pri" data-act="confirmReplaceStage">替换</button>',
    });
  }

  function openTaskMessageModal(taskId, isCommander, prefillText, sourceDesc) {
    var task = ui.model && ui.model.itemIndex ? ui.model.itemIndex["task:" + taskId] : null;
    var label = (task && task.title) || taskId;
    var title = (isCommander ? "进展汇报" : "补充指令") + " → " + label;
    var dKey = "modal-msg:" + taskId;
    if (prefillText && !ui.drafts[dKey]) {
      ui.drafts[dKey] = prefillText;
    }
    var curText = ui.drafts[dKey] || prefillText || "";
    openModal({
      kind: "task_message",
      taskId: taskId,
      isCommander: isCommander,
      title: title,
      bodyHtml:
        (sourceDesc
          ? '<div class="loa-modal-origin">来源 · ' + esc(sourceDesc) + "</div>"
          : "") +
        '<label class="loa-sr-only" for="loaModalMsgText">任务消息内容</label>' +
        '<textarea class="loa-field" rows="4" id="loaModalMsgText" autocomplete="off" data-draft-key="' +
        esc(dKey) +
        '" placeholder="输入内容，确认后写入任务信箱…">' +
        esc(curText) +
        "</textarea>" +
        '<p class="loa-peek-muted">仅在确认后写入该任务的信箱，不打断当前执行。</p>',
      footHtml:
        '<button type="button" class="loa-btn-sm" data-act="closeModal">取消</button>' +
        '<button type="button" class="loa-btn-sm loa-btn-pri" data-act="confirmTaskMsgModal">确认投递</button>',
    });
  }

  function openTaskHandoffModal(taskId, targetKey) {
    var src = ui.model && ui.model.itemIndex ? ui.model.itemIndex["task:" + taskId] : null;
    var tgt = ui.model && ui.model.itemIndex ? ui.model.itemIndex["conv:" + targetKey] : null;
    var dKey = "modal-handoff:" + taskId + "->" + targetKey;
    var cached = ui.detailCache["task:" + taskId];
    var defaultBody =
      "任务「" +
      ((src && src.title) || taskId) +
      "」已完成，请参考以下交接要点：\n" +
      ((cached && (cached.resultText || cached.excerpt)) || (src && src.tooltip) || "");
    if (defaultBody.length > 600) defaultBody = defaultBody.slice(0, 600) + "…";
    if (!ui.drafts[dKey]) ui.drafts[dKey] = defaultBody;
    openModal({
      kind: "task_handoff",
      taskId: taskId,
      targetKey: targetKey,
      title: "交接草稿 → " + ((tgt && tgt.title) || targetKey),
      bodyHtml:
        '<div class="loa-modal-origin">来源任务 · ' +
        esc((src && src.title) || taskId) +
        "</div>" +
        '<label class="loa-field-lbl" for="loaModalHandoffText">可编辑交接内容</label>' +
        '<textarea class="loa-field" rows="5" id="loaModalHandoffText" autocomplete="off" data-draft-key="' +
        esc(dKey) +
        '">' +
        esc(ui.drafts[dKey]) +
        "</textarea>" +
        '<p class="loa-peek-muted">确认后将通过 Hub 暂存到目标对话的下一问（不自动发送）；若该任务无关联来源会话，将提示复制。</p>',
      footHtml:
        '<button type="button" class="loa-btn-sm" data-act="copyHandoffDraft">复制草稿</button>' +
        '<button type="button" class="loa-btn-sm" data-act="closeModal">取消</button>' +
        '<button type="button" class="loa-btn-sm loa-btn-pri" data-act="confirmTaskHandoffModal">待附到下一问</button>',
    });
  }

  function getRoundtableLaunchRoster() {
    var raw =
      (ui.model && (ui.model.delegateRoster || ui.model.roster)) ||
      (ui.rawPayload && (ui.rawPayload.delegateRoster || ui.rawPayload.roster)) ||
      [];
    var list = raw.filter(function (r) {
      return (
        r &&
        r.cli !== "claude" &&
        r.kind !== "copy_for_user" &&
        r.kind !== "note_only" &&
        !r.never_launch &&
        (r.canonical || r.cli)
      );
    });
    if (list.length === 0) {
      return [
        { canonical: "codex", cli: "codex", label: "Codex (默认)" },
        { canonical: "agy", cli: "agy", label: "agy (默认)" },
      ];
    }
    return list.map(function (r) {
      var canon = String(r.canonical || r.cli || "");
      var cli = String(r.cli || canon);
      var lbl = String(r.label || r.nickname || canon);
      var model = r.model ? String(r.model) : "";
      var eff = r.effort ? String(r.effort) : "";
      var extra = [model, eff].filter(Boolean).join(" · ");
      return {
        canonical: canon,
        cli: cli,
        label: extra && lbl.indexOf(model) < 0 ? lbl + " (" + extra + ")" : lbl,
      };
    });
  }

  function getRoundtableSessionCandidates(cardId) {
    var raw =
      (ui.model && ui.model.roundtableSessionOptions) ||
      (ui.rawPayload && ui.rawPayload.roundtableSessionOptions) ||
      [];
    var cleanCard = cardId ? String(cardId) : "";
    return raw
      .map(function (o) {
        return Object.assign({}, o, {
          inSameCard: Boolean(cleanCard && o.cardId && o.cardId === cleanCard) || Boolean(!cleanCard && o.inSameCard),
        });
      })
      .sort(function (a, b) {
        if (Boolean(a.inSameCard) !== Boolean(b.inSameCard)) return a.inSameCard ? -1 : 1;
        if (Boolean(a.usable) !== Boolean(b.usable)) return a.usable ? -1 : 1;
        var ta = Number(a.lastActivityMs || 0);
        var tb = Number(b.lastActivityMs || 0);
        if (ta !== tb) return tb - ta;
        return String(a.label || "").localeCompare(String(b.label || ""));
      });
  }

  function describeRoundtableQuorumZh(mode, totalN, reviewerN, fixedCount) {
    if (mode === "all_reviewers") {
      return "全体评审同意（需 " + reviewerN + "/" + reviewerN + " 位评审）";
    }
    if (mode === "unanimous") {
      return "全员一致同意（需 " + totalN + "/" + totalN + " 位参会者）";
    }
    if (mode === "fixed") {
      var k = Math.max(1, Math.min(totalN, Number(fixedCount) || 1));
      return "固定票数（需 " + k + "/" + totalN + " 位）";
    }
    var req = Math.floor(totalN / 2) + 1;
    if (totalN === 2) {
      return "2 人圆桌：多数同意即双方共同同意（需 2/2）";
    }
    return totalN + " 人圆桌：多数同意需 " + req + "/" + totalN + " 位";
  }

  function renderRoundtableCreateFormInner(rtState) {
    var roster = rtState.roster;
    var sessions = rtState.sessions;
    var sessionByVal = {};
    sessions.forEach(function (s) { sessionByVal[s.value] = s; });

    var chosenSessions = {};
    rtState.rows.forEach(function (row) {
      if (row.kind === "session" && row.session) {
        chosenSessions[row.session] = (chosenSessions[row.session] || 0) + 1;
      }
    });

    var rowsHtml = rtState.rows
      .map(function (row, idx) {
        var isSess = row.kind === "session";
        var picked = isSess && row.session ? sessionByVal[row.session] || null : null;
        var isDup = Boolean(picked && chosenSessions[picked.value] > 1);
        var q = String(row.search || "").trim().toLowerCase();
        var filtered = isSess
          ? sessions.filter(function (s) {
              if (!q) return true;
              var hay = (
                String(s.label || "") + " " +
                String(s.cliLabel || s.cli || "") + " " +
                String(s.cardName || "") + " " +
                String(s.sessionKey || "") + " " +
                String(s.stateText || "")
              ).toLowerCase();
              return hay.indexOf(q) >= 0;
            })
          : [];

        var controlHtml = "";
        if (!isSess) {
          controlHtml =
            '<select class="loa-field rt-form-select" data-rt-field="to" data-row-id="' + row.rowId + '">' +
            roster
              .map(function (r) {
                return (
                  '<option value="' + esc(r.canonical) + '"' + (row.to === r.canonical ? " selected" : "") + ">" +
                  esc(r.label) +
                  "</option>"
                );
              })
              .join("") +
            "</select>";
        } else {
          var triggerTxt = picked
            ? "[" + picked.cliLabel + "] " + picked.label + " · " + picked.stateText
            : sessions.length > 0
            ? "选择已有会话（支持搜索）…"
            : "暂无可用已有会话";
          var pickerListHtml = "";
          if (row.pickerOpen) {
            pickerListHtml =
              '<div class="rt-sess-picker">' +
              '<label class="loa-sr-only" for="loaRtSessSearch-' +
              row.rowId +
              '">搜索会话</label>' +
              '<input id="loaRtSessSearch-' +
              row.rowId +
              '" autocomplete="off" type="search" class="loa-field rt-sess-search" data-rt-field="search" data-row-id="' +
              row.rowId +
              '" value="' +
              esc(row.search || "") +
              '" placeholder="搜索名称、CLI 或卡片…">' +
              '<div class="rt-sess-list">' +
              (filtered.length > 0
                ? filtered
                    .map(function (s) {
                      var alreadyPicked = Boolean(chosenSessions[s.value] && row.session !== s.value);
                      var disabled = !s.usable || alreadyPicked;
                      var reasonTxt = !s.usable
                        ? s.unusableReason || "不可用"
                        : alreadyPicked
                        ? "已在另一行选中（同一会话不可重复参会）"
                        : "";
                      var modePill =
                        s.mode === "copy"
                          ? '<span class="rt-pill-mode is-copy">复制分支</span>'
                          : s.mode === "continued"
                          ? '<span class="rt-pill-mode is-cont">原会话续写</span>'
                          : "";
                      return (
                        '<button type="button" class="rt-sess-opt' +
                        (disabled ? " is-unusable" : "") +
                        (row.session === s.value ? " is-selected" : "") +
                        '" data-act="rtPickSession" data-row-id="' +
                        row.rowId +
                        '" data-sess-val="' +
                        esc(s.value) +
                        '"' +
                        (disabled ? " disabled" : "") +
                        ">" +
                        '<div class="rt-sess-top">' +
                        '<span class="rt-cli-tag" data-cli="' + esc(s.cli) + '">' + esc(s.cliLabel) + "</span>" +
                        '<span class="rt-sess-name cut">' + esc(s.label) + "</span>" +
                        (s.inSameCard ? '<span class="rt-same-card">同卡片</span>' : s.cardName ? '<span class="rt-card-tag cut">' + esc(s.cardName) + "</span>" : "") +
                        "</div>" +
                        '<div class="rt-sess-meta">' +
                        "<span>" + esc(s.lastActivityText || "") + "</span>" +
                        "<span>· " + esc(s.stateText || "") + "</span>" +
                        (s.priorTurns > 0 ? "<span>· " + s.priorTurns + " 轮前文</span>" : "") +
                        modePill +
                        "</div>" +
                        (reasonTxt ? '<div class="rt-sess-reason">' + esc(reasonTxt) + "</div>" : "") +
                        "</button>"
                      );
                    })
                    .join("")
                : '<div class="rt-sess-empty">没有匹配的会话</div>') +
              "</div></div>";
          }
          controlHtml =
            '<div class="rt-sess-wrap">' +
            '<button type="button" class="loa-field rt-sess-trigger" data-act="rtToggleSessionPicker" data-row-id="' +
            row.rowId +
            '">' +
            '<span class="cut">' + esc(triggerTxt) + '</span><span class="rt-caret">' + (row.pickerOpen ? "▴" : "▾") + "</span>" +
            "</button>" +
            pickerListHtml +
            "</div>";
        }

        var pickedRoster = !isSess
          ? roster.find(function (r) { return r.canonical === row.to; }) || null
          : null;
        var noteHtml = "";
        if (isDup) {
          noteHtml = '<div class="rt-row-note is-err">同一会话不能重复加入同一圆桌</div>';
        } else if (picked && picked.mode === "continued") {
          noteHtml =
            '<div class="rt-row-note is-warn">提示：agy 无非交互分支，圆桌讨论将直接追加到原会话并在圆桌期间锁定该会话（不构成独立首见）；会话级规则会禁用文件写入/编辑工具，但仍允许终端命令用于只读检索（非完整系统沙箱）。</div>';
        } else if (picked && picked.mode === "copy") {
          noteHtml =
            '<div class="rt-row-note is-info">将基于原对话创建只读分支（不改动原会话）；携带前文，不构成独立首见。</div>';
        } else if (pickedRoster && pickedRoster.cli === "agy") {
          noteHtml =
            '<div class="rt-row-note is-info">agy 评审会通过会话级规则禁用文件写入/编辑工具，不改动用户配置；仍允许终端命令用于只读检索（非完整系统沙箱）。</div>';
        }

        return (
          '<div class="rt-member-row" data-row-id="' + row.rowId + '">' +
          '<div class="rt-member-main">' +
          '<span class="rt-member-idx">#' + (idx + 1) + "</span>" +
          '<div class="rt-kind-seg" role="group" aria-label="成员来源">' +
          '<button type="button" class="rt-seg-btn' + (!isSess ? " on" : "") + '" data-act="rtSetRowKind" data-row-id="' + row.rowId + '" data-kind="roster">新开</button>' +
          '<button type="button" class="rt-seg-btn' + (isSess ? " on" : "") + '" data-act="rtSetRowKind" data-row-id="' + row.rowId + '" data-kind="session">已有会话</button>' +
          "</div>" +
          '<div class="rt-member-ctrl">' + controlHtml + "</div>" +
          (rtState.rows.length > 1
            ? '<button type="button" class="loa-icon-btn rt-row-del" data-act="rtRemoveRow" data-row-id="' + row.rowId + '" title="移除此成员" aria-label="移除此成员">×</button>'
            : '<span class="rt-row-del-ph"></span>') +
          "</div>" +
          noteHtml +
          "</div>"
        );
      })
      .join("");

    var isDerive = rtState.kind === "derive";
    var reviewerCount = rtState.rows.length;
    var totalCount = reviewerCount + 1;
    var maxRounds = Math.max(1, Math.min(10, Number(rtState.maxRounds) || 3));
    var qMode = rtState.quorumMode || "majority";
    var qFixed = Math.max(1, Math.min(totalCount, Number(rtState.quorumCount) || Math.floor(totalCount / 2) + 1));
    var qDesc = describeRoundtableQuorumZh(qMode, totalCount, reviewerCount, qFixed);

    return (
      '<div class="rt-members-hdr">' +
      '<span class="loa-field-lbl" style="margin:0">参会评审成员（当前共 ' + totalCount + " 位：1 主持 + " + reviewerCount + " 评审，可重复同一 CLI）</span>" +
      '<button type="button" class="loa-btn-sm" data-act="rtAddRow">＋ 添加成员</button>' +
      "</div>" +
      '<div class="rt-member-list">' + rowsHtml + "</div>" +
      '<div class="rt-opts-grid">' +
      '<label class="loa-field-lbl" for="loaRtMaxRounds">轮数上限</label>' +
      '<input type="number" min="1" max="10" class="loa-field" id="loaRtMaxRounds" autocomplete="off" data-rt-opt="maxRounds" value="' + maxRounds + '">' +
      (!isDerive
        ? '<label class="loa-field-lbl">实验法定人数' +
          '<select class="loa-field" id="loaRtQuorumMode" data-rt-opt="quorumMode">' +
          '<option value="majority"' + (qMode === "majority" ? " selected" : "") + ">多数同意 (majority)</option>" +
          '<option value="all_reviewers"' + (qMode === "all_reviewers" ? " selected" : "") + ">全体评审 (all_reviewers)</option>" +
          '<option value="unanimous"' + (qMode === "unanimous" ? " selected" : "") + ">全员一致 (unanimous)</option>" +
          '<option value="fixed"' + (qMode === "fixed" ? " selected" : "") + ">固定票数 (fixed)</option>" +
          "</select></label>" +
          (qMode === "fixed"
            ? '<label class="loa-field-lbl" for="loaRtQuorumCount">票数 K</label>' +
              '<input type="number" min="1" max="' + totalCount + '" class="loa-field" id="loaRtQuorumCount" autocomplete="off" data-rt-opt="quorumCount" value="' + qFixed + '">'
            : "")
        : "") +
      "</div>" +
      (isDerive
        ? '<div class="rt-quorum-desc">推导模式：至少 1 位「新开」评审者；背景在第二轮起公开，实验无需法定人数。</div>'
        : '<div class="rt-quorum-desc">' + esc(qDesc) + "</div>") +
      '<label class="rt-fresh-chk">' +
      '<input type="checkbox" id="loaRtFreshEach" data-rt-opt="freshEachRound"' + (rtState.freshEachRound ? " checked" : "") + ">" +
      "<span>每轮新开独立会话（不勾选则默认续用各成员自身会话，仅传新一轮增量材料）</span>" +
      "</label>" +
      '<div class="rt-call-summary">' +
      "<b>外部调用预估：</b>每轮 <b>" + reviewerCount + "</b> 次，按 " + maxRounds + " 轮上限共最多 <b>" + (reviewerCount * maxRounds) + "</b> 次外部调用。" +
      "<span>仅创建第 0 轮章程，不会自动启动任何 CLI。</span>" +
      "</div>"
    );
  }

  function refreshRoundtableCreateDynamicDom() {
    if (!ui.activeModal || ui.activeModal.kind !== "roundtable_create" || !ui.activeModal.rtDraft) return;
    var container = document.getElementById("loaRtDynamicArea");
    if (!container) return;
    var activeEl = document.activeElement;
    var refocusRowId =
      activeEl && activeEl.getAttribute && activeEl.getAttribute("data-rt-field") === "search"
        ? activeEl.getAttribute("data-row-id")
        : null;
    var selStart = refocusRowId && typeof activeEl.selectionStart === "number" ? activeEl.selectionStart : null;
    container.innerHTML = renderRoundtableCreateFormInner(ui.activeModal.rtDraft);
    if (refocusRowId) {
      var nextSearch = container.querySelector('input[data-rt-field="search"][data-row-id="' + refocusRowId + '"]');
      if (nextSearch) {
        try {
          nextSearch.focus({ preventScroll: true });
          if (selStart !== null) nextSearch.setSelectionRange(selStart, selStart);
        } catch (_e) {}
      }
    }
  }

  function openRoundtableCreateModal(cardId, sourceItem) {
    var roster = getRoundtableLaunchRoster();
    var sessions = getRoundtableSessionCandidates(cardId);
    var dKey = "modal-rt:" + (cardId || "root");
    var bgKey = "modal-rt-bg:" + (cardId || "root");
    var defTitle = sourceItem ? "复核：" + sourceItem.title : "";
    var defCharter = sourceItem
      ? "请独立复核「" + sourceItem.title + "」的结论、依据与潜在风险。"
      : "";
    if (!ui.drafts[dKey] && defCharter) ui.drafts[dKey] = defCharter;
    var firstCanonical = (roster[0] && roster[0].canonical) || "codex";
    var rtDraft = {
      kind: "review",
      roster: roster,
      sessions: sessions,
      nextRowId: 2,
      maxRounds: 3,
      quorumMode: "majority",
      quorumCount: 2,
      freshEachRound: false,
      // Start with ONE reviewer row (2-party quick second opinion by default; add more as needed)
      rows: [
        {
          rowId: 1,
          kind: "roster",
          to: firstCanonical,
          session: "",
          search: "",
          pickerOpen: false,
        },
      ],
    };

    openModal({
      kind: "roundtable_create",
      wide: true,
      cardId: cardId || "",
      rtDraft: rtDraft,
      title: "新建圆桌草稿",
      bodyHtml:
        '<div id="loaRtCreateForm" class="rt-create-form">' +
        (sourceItem
          ? '<div class="loa-modal-origin">带入材料 · ' + esc(sourceItem.title) + "</div>"
          : "") +
        '<div class="loa-field-lbl" style="display:flex;flex-direction:row;align-items:center;justify-content:space-between;gap:8px">' +
        '<span>圆桌类型</span>' +
        '<div class="rt-kind-seg" id="loaRtKindSeg" role="group" aria-label="圆桌类型">' +
        '<button type="button" class="rt-seg-btn on" data-act="rtSetKind" data-kind="review">评审</button>' +
        '<button type="button" class="rt-seg-btn" data-act="rtSetKind" data-kind="derive">推导</button>' +
        "</div></div>" +
        '<label class="loa-field-lbl" for="loaRtTitle">圆桌标题</label>' +
        '<input type="text" class="loa-field" id="loaRtTitle" autocomplete="off" value="' +
        esc(defTitle) +
        '" placeholder="例如：长久期利率债久期与凸性复核">' +
        '<label class="loa-field-lbl" for="loaRtCharter"><span id="loaRtCharterLbl">议题 / Charter</span></label>' +
        '<textarea class="loa-field" rows="3" id="loaRtCharter" autocomplete="off" data-draft-key="' +
        esc(dKey) +
        '" placeholder="说明待定决策、关键假设、主要证据与最强替代方案…">' +
        esc(ui.drafts[dKey] || "") +
        "</textarea>" +
        '<label class="loa-field-lbl" id="loaRtBgWrap" for="loaRtBackground" hidden>背景（第二轮才公开）</label>' +
        '<textarea class="loa-field" rows="3" id="loaRtBackground" autocomplete="off" data-draft-key="' +
        esc(bgKey) +
        '" placeholder="填写现有方法、已试路线与主持观点；第一轮对评审隐藏，第二轮起公开…">' +
        esc(ui.drafts[bgKey] || "") +
        "</textarea>" +
        '<div id="loaRtDynamicArea">' +
        renderRoundtableCreateFormInner(rtDraft) +
        "</div>" +
        "</div>",
      footHtml:
        '<button type="button" class="loa-btn-sm" data-act="closeModal">取消</button>' +
        '<button type="button" class="loa-btn-sm loa-btn-pri" data-act="confirmRoundtableCreate">创建圆桌</button>',
    });
  }

  function openDelegateModalForMonitor(cardId, mode, sourceItem) {
    var roster = (ui.model && (ui.model.roster || ui.model.delegateRoster)) || [];
    var dKey = "modal-del:" + (cardId || "root") + ":" + mode;
    var defBrief = sourceItem
      ? "参考「" +
        sourceItem.title +
        "」" +
        (mode === "commander" ? "，请拆分阶段任务并汇总进展。" : "，请继续跟进核对。")
      : "";
    if (defBrief && !ui.drafts[dKey]) ui.drafts[dKey] = defBrief;
    openModal({
      kind: "monitor_delegate",
      cardId: cardId || "",
      mode: mode,
      title: mode === "commander" ? "委派 Commander" : "委派 Worker",
      bodyHtml:
        (sourceItem
          ? '<div class="loa-modal-origin">带入材料 · ' + esc(sourceItem.title) + "</div>"
          : "") +
        (roster.length > 0
          ? '<label class="loa-field-lbl">目标' +
            '<select class="loa-field" id="loaDelTo">' +
            roster
              .map(function (r) {
                return (
                  '<option value="' +
                  esc(r.canonical) +
                  '">' +
                  esc(r.label || r.canonical) +
                  "</option>"
                );
              })
              .join("") +
            "</select></label>"
          : '<label class="loa-field-lbl" for="loaDelTo">目标</label><input type="text" class="loa-field" id="loaDelTo" autocomplete="off" value="codex">') +
        '<label class="loa-field-lbl" for="loaDelBrief">任务说明</label>' +
        '<textarea class="loa-field" rows="4" id="loaDelBrief" autocomplete="off" data-draft-key="' +
        esc(dKey) +
        '" placeholder="说明目标与验收条件…">' +
        esc(ui.drafts[dKey] || "") +
        "</textarea>",
      footHtml:
        '<button type="button" class="loa-btn-sm" data-act="closeModal">取消</button>' +
        '<button type="button" class="loa-btn-sm loa-btn-pri" data-act="confirmMonitorDelegate">提交委派</button>',
    });
  }

  function openReopenConfirmModal(sessionKey) {
    var conv = ui.model && ui.model.itemIndex ? ui.model.itemIndex["conv:" + sessionKey] : null;
    openModal({
      kind: "reopen_confirm",
      sessionKey: sessionKey,
      title: "恢复已关闭对话？",
      bodyHtml:
        "<p><strong>" +
        esc((conv && conv.title) || sessionKey) +
        "</strong></p>" +
        '<p class="loa-peek-muted">确认后将在新终端恢复该原会话。</p>',
      footHtml:
        '<button type="button" class="loa-btn-sm" data-act="closeModal">取消</button>' +
        '<button type="button" class="loa-btn-sm loa-btn-pri" data-act="confirmReopenSession">恢复会话</button>',
    });
  }

  function openKeyboardHandoffPicker(srcItemId) {
    var src = ui.model && ui.model.itemIndex ? ui.model.itemIndex[srcItemId] : null;
    if (!src) return;
    var items = Object.keys(ui.model.itemIndex).map(function (k) {
      return ui.model.itemIndex[k];
    });
    var candidates = [];
    for (var i = 0; i < items.length; i++) {
      var cand = items[i];
      var r = Rules.computeDragRoute(src, cand);
      if (r) candidates.push({ target: cand, route: r });
    }
    openModal({
      kind: "keyboard_handoff",
      srcItemId: srcItemId,
      title: "交接 · " + src.title,
      bodyHtml:
        '<div class="loa-stack">' +
        (candidates.length > 0
          ? candidates
              .map(function (c) {
                return (
                  '<button type="button" class="loa-list-pick" data-act="execKeyboardRoute" data-src="' +
                  esc(srcItemId) +
                  '" data-dst="' +
                  esc(c.target.itemId) +
                  '">' +
                  "<strong>" +
                  esc(c.target.title) +
                  "</strong>" +
                  '<span class="loa-peek-sub">' +
                  esc(c.route.ghostText) +
                  "</span></button>"
                );
              })
              .join("")
          : '<p class="loa-peek-muted">暂无可用的接收目标。</p>') +
        "</div>",
      footHtml: '<button type="button" class="loa-btn-sm" data-act="closeModal">关闭</button>',
    });
  }

  // ---- Overflow Menu (`…`) with Style Switcher (总谱 / 紧凑) ----
  function closeMenu() {
    ui.openMenu = null;
    if (menuEl) {
      menuEl.hidden = true;
      menuEl.innerHTML = "";
    }
  }

  function openOverflowMenu(anchorEl) {
    if (!menuEl) return;
    if (
      ui.style === "score" &&
      window.LoaScoreRenderer &&
      typeof window.LoaScoreRenderer.buildMoreMenuItems === "function"
    ) {
      var sm = getScoreModel();
      var scoreItems = window.LoaScoreRenderer.buildMoreMenuItems(
        ui.surface,
        ui.scorePrepared || sm,
        ui.scoreState
      );
      var hasSwitch = scoreItems.some(function (it) {
        return it && it.act === "switchUiStyle";
      });
      if (!hasSwitch) {
        scoreItems = [
          { label: "✓ 总谱风格", act: "switchUiStyle", val: "score" },
          { label: "　 紧凑风格", act: "switchUiStyle", val: "merged" },
          { sep: true },
        ].concat(scoreItems);
      }
      showMenu(scoreItems, anchorEl);
      return;
    }

    var isScore = ui.style === "score";
    var m = ui.model || {};
    var items = [
      {
        label: (isScore ? "✓ " : "　 ") + "总谱风格",
        act: "switchUiStyle",
        val: "score",
      },
      {
        label: (!isScore ? "✓ " : "　 ") + "紧凑风格",
        act: "switchUiStyle",
        val: "merged",
      },
      { sep: true },
    ];
    if (ui.surface === "monitor") {
      items.push({ label: "切换至侧栏", act: "openSidebar" });
      items.push({ label: "刷新套餐额度", act: "refreshUsage" });
      items.push({
        label: m.compact ? "退出紧凑密度" : "切换紧凑密度",
        act: "toggleCompact",
      });
      items.push({
        label: m.finishedExpanded ? "收起已完成" : "展开已完成",
        act: "toggleFinished",
      });
    } else {
      items.push({ label: "打开监视窗", act: "openMonitor" });
      items.push({ label: "＋ 新卡片", act: "createCard" });
      items.push({ label: "环境诊断 (doctor)", act: "runDoctor" });
    }
    items.push({ sep: true });
    items.push({
      label: m.paused ? "恢复桥接" : "暂停桥接",
      act: "togglePause",
    });
    items.push({ label: "打开设置", act: "openSettings" });

    showMenu(items, anchorEl);
  }

  function openScoreCardMenu(anchorEl, cardId) {
    if (
      ui.style === "score" &&
      window.LoaScoreRenderer &&
      typeof window.LoaScoreRenderer.buildCardMenuItems === "function"
    ) {
      var items = window.LoaScoreRenderer.buildCardMenuItems(
        cardId,
        ui.scorePrepared || getScoreModel(),
        ui.scoreState
      );
      showMenu(items, anchorEl);
    }
  }

  function showMenu(items, anchorEl) {
    if (!menuEl) return;
    menuEl.innerHTML = items
      .map(function (it) {
        if (!it) return "";
        if (it.sep) return '<div class="loa-ctx-sep"></div>';
        if (it.kind === "html") return String(it.html || "");
        var attrs =
          'type="button" class="loa-ctx-item" role="menuitem" data-act="' +
          esc(it.act || "") +
          '" data-val="' +
          esc(it.val || "") +
          '"';
        if (it.id != null && it.id !== "") attrs += ' data-id="' + esc(it.id) + '"';
        if (it.action) attrs += ' data-action="' + esc(it.action) + '"';
        if (it.cardId) attrs += ' data-card-id="' + esc(it.cardId) + '"';
        if (it.mode) attrs += ' data-mode="' + esc(it.mode) + '"';
        if (it.cli) attrs += ' data-cli="' + esc(it.cli) + '"';
        if (it.sessionKey) attrs += ' data-session-key="' + esc(it.sessionKey) + '"';
        if (it.memberKey) attrs += ' data-member-key="' + esc(it.memberKey) + '"';
        if (it.taskId) attrs += ' data-task-id="' + esc(it.taskId) + '"';
        if (it.rtId) attrs += ' data-rt-id="' + esc(it.rtId) + '"';
        if (it.tab) attrs += ' data-tab="' + esc(it.tab) + '"';
        if (it.cmd) attrs += ' data-cmd="' + esc(it.cmd) + '"';
        if (it.sourceKey) attrs += ' data-source-key="' + esc(it.sourceKey) + '"';
        if (it.targetKey) attrs += ' data-target-key="' + esc(it.targetKey) + '"';
        return "<button " + attrs + ">" + esc(it.label || "") + "</button>";
      })
      .join("");
    menuEl.hidden = false;
    var rect = anchorEl ? anchorEl.getBoundingClientRect() : { right: window.innerWidth - 10, bottom: 40 };
    var mw = menuEl.offsetWidth || 168;
    var mh = menuEl.offsetHeight || 220;
    var left = Math.max(8, Math.min(window.innerWidth - mw - 8, rect.right - mw));
    var top = Math.max(8, Math.min(window.innerHeight - mh - 8, rect.bottom + 4));
    menuEl.style.left = left + "px";
    menuEl.style.top = top + "px";
    ui.openMenu = { kind: "overflow" };
  }

  function resolveKnownItemId(rawId) {
    if (!rawId) return "";
    if (ui.model && ui.model.itemIndex && ui.model.itemIndex[rawId]) return rawId;
    var mapped = itemIdFromScoreKey(rawId, ui.scorePrepared);
    if (mapped && ui.model && ui.model.itemIndex && ui.model.itemIndex[mapped]) return mapped;
    return rawId;
  }

  function markScoreItemSeen(item) {
    if (!item || !ui.scoreState || !ui.scoreState.seen) return;
    if (item.itemKind === "task" && ui.scorePrepared) {
      var w =
        (item.taskId && ui.scorePrepared.byTask && ui.scorePrepared.byTask[item.taskId]) ||
        (ui.scorePrepared.works && ui.scorePrepared.works[scoreKeyFromItemId(item.itemId, ui.scorePrepared)]);
      if (w && Array.isArray(w.runs)) {
        for (var i = 0; i < w.runs.length; i++) {
          ui.scoreState.seen.add(w.key + (i + 1));
          if (w.runs[i]) w.runs[i].unread = false;
        }
      }
      if (ui.rawPayload && ui.rawPayload.score && Array.isArray(ui.rawPayload.score.tasks)) {
        for (var j = 0; j < ui.rawPayload.score.tasks.length; j++) {
          var t = ui.rawPayload.score.tasks[j];
          if (t && (t.id === item.taskId || (w && (t.workId || t.id) === w.workId))) {
            t.unread = false;
          }
        }
      }
    } else if (item.itemKind === "conversation" && item.sessionKey) {
      item.isUnread = false;
      if (ui.scorePrepared && ui.scorePrepared.convBy && ui.scorePrepared.convBy[item.sessionKey]) {
        ui.scorePrepared.convBy[item.sessionKey].unread = false;
      }
      if (ui.rawPayload && ui.rawPayload.score && Array.isArray(ui.rawPayload.score.convs)) {
        for (var ci = 0; ci < ui.rawPayload.score.convs.length; ci++) {
          var c = ui.rawPayload.score.convs[ci];
          if (c && c.id === item.sessionKey) c.unread = false;
        }
      }
    }
  }

  function findScoreConv(sessionKey) {
    var convs = (ui.rawPayload && ui.rawPayload.score && ui.rawPayload.score.convs) || [];
    return convs.find(function (c) { return c && c.id === sessionKey; }) || null;
  }

  /**
   * The one rule for "read", in PC windows and on the phone: the text is on screen. The page clears its mark
   * at once and reports it; the PC decides (readMarks.ts) and its next state settles the mark everywhere.
   */
  function markRead(item) {
    if (!item) return;
    var conv = item.itemKind === "conversation" ? findScoreConv(item.sessionKey) : null;
    if (conv && !conv.unread) return;
    var seenAt = conv ? conv.lastEventAt || 0 : 0;
    markScoreItemSeen(item);
    if (conv) post({ type: "markRead", session_key: conv.id, seen_at: seenAt });
    else if (item.itemKind === "task" && item.taskId) post({ type: "markRead", task_id: item.taskId });
  }

  function markOpenConversationRead() {
    var view = remoteState.activeView;
    if (view && view.kind === "conversation" && !document.hidden) {
      markRead({ itemKind: "conversation", sessionKey: view.sessionKey });
    }
  }

  // ---- Transient input feedback. No animation loop or per-row listeners. ----
  var PEEK_SELECTOR = ".loa-peek, .detail.d2";
  var CLICK_MS = 320;
  var TOUCH_SINGLE_MS = 320;
  var TOUCH_DOUBLE_MS = 450;
  var TOUCH_CLICK_GUARD_MS = 700;
  var pendingInk = null;
  var inkScrollY = 0;
  var peekAnchor = null;
  var peekScrollTimer = null;
  var scrollFrame = 0;
  function motionEnabled() {
    return interaction.interactionMotion !== false &&
      !document.body.classList.contains("vscode-reduce-motion") &&
      !window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  }

  function clearInk() {
    if (pendingInk) {
      pendingInk.cancel();
      pendingInk = null;
    }
  }

  function ripple(node, e) {
    clearInk();
    if (!motionEnabled() || !node.animate) return;
    var boxNode = (node.closest && node.closest('.lane[data-row-hit="1"]')) || node;
    var rect = boxNode.getBoundingClientRect();
    var x = e.clientX - rect.left, y = e.clientY - rect.top;
    var clip = document.createElement("span");
    clip.className = "loa-ripple";
    clip.setAttribute("aria-hidden", "true");
    clip.style.left = rect.left + "px";
    clip.style.top = rect.top + "px";
    clip.style.width = rect.width + "px";
    clip.style.height = rect.height + "px";
    var item = ui.model && ui.model.itemIndex[getNodeItemId(node)];
    var cli = (item && item.cli) || node.getAttribute("data-cli");
    var tone = cli === "claude" || cli === "agy" || cli === "codex" ? cli : "codex";
    clip.style.color = "var(--" + tone + ",var(--cli-" + tone + ",#86b8ff))";
    var ink = document.createElement("i");
    ink.style.left = (x - 48) + "px";
    ink.style.top = (y - 48) + "px";
    clip.appendChild(ink);
    document.body.appendChild(clip);
    var scale = Math.hypot(Math.max(x, rect.width - x), Math.max(y, rect.height - y)) / 48;
    var fx = ink.animate([
      { transform: "scale(.12)", opacity: .32 },
      { transform: "scale(" + Math.min(1.35, scale * .45) + ")", opacity: .16, offset: .57 },
      { transform: "scale(" + scale + ")", opacity: 0 }
    ], { duration: CLICK_MS, easing: "cubic-bezier(.4,0,.8,.5)" });
    pendingInk = fx;
    inkScrollY = window.scrollY;
    fx.onfinish = fx.oncancel = function () {
      clip.remove();
      if (pendingInk === fx) pendingInk = null;
    };
  }

  function closePeek() {
    if (peekScrollTimer) {
      clearTimeout(peekScrollTimer);
      peekScrollTimer = null;
    }
    ui.openPeekId = "";
    ui.openPeekSource = "";
    if (ui.scoreState) ui.scoreState.open = null;
    if (ui.surface === "sidebar") {
      // Leave the underlying controls in place between pointerdown and click.
      // Rebuilding the list here can detach a button or the new drag source.
      rootEl.querySelectorAll(PEEK_SELECTOR).forEach(function (panel) {
        panel.remove();
      });
      if (peekAnchor && peekAnchor.isConnected && peekAnchor.classList.contains("is-open")) {
        peekAnchor.classList.remove("is-open");
        peekAnchor.setAttribute("aria-expanded", "false");
      }
      peekAnchor = null;
      return;
    }
    peekAnchor = null;
    renderIncremental(false);
  }

  function supportsHover() {
    return !(window.matchMedia && window.matchMedia("(hover: none)").matches);
  }

  function getCurrentOpenItemId() {
    if (ui.style === "score" && ui.scoreState && ui.scoreState.open) {
      return resolveKnownItemId(ui.scoreState.open.replace(/^(?:mon|side)\s+/, ""));
    }
    return ui.openPeekId ? resolveKnownItemId(ui.openPeekId) : "";
  }

  function findRowNodeByItemId(id) {
    if (!rootEl || !id) return null;
    var escId = cssEsc(id);
    return (
      rootEl.querySelector('[data-item="' + escId + '"]') ||
      rootEl.querySelector('[data-item-ref="' + escId + '"]') ||
      null
    );
  }

  function dismissOutsidePeek(e) {
    if (ui.surface !== "sidebar" || !(ui.openPeekId || ui.scoreState.open)) return;
    var target = e.target;
    if (target.closest && target.closest(PEEK_SELECTOR + ", .loa-modal, .loa-ctx-menu")) return;
    var row = findInteractiveItemNode(target);
    var curOpen = getCurrentOpenItemId();
    // The source row retains its normal toggle and double-click behavior.
    if (row && curOpen && resolveKnownItemId(getNodeItemId(row)) === curOpen) return;
    closePeek();
  }

  document.addEventListener("pointerdown", dismissOutsidePeek, true);
  document.addEventListener("click", function (e) {
    if (!e.detail) dismissOutsidePeek(e);
  }, true);

  function positionSidebarPeek() {
    if (ui.surface !== "sidebar" || !ui.openPeekId) return;
    var id = ui.openPeekId;
    if (!peekAnchor || !peekAnchor.isConnected || resolveKnownItemId(getNodeItemId(peekAnchor)) !== id) {
      peekAnchor = findRowNodeByItemId(id);
    }
    if (!peekAnchor) return;
    var rect = peekAnchor.getBoundingClientRect();
    var h = window.innerHeight;
    var below = h - rect.bottom - 12;
    var above = rect.top - 12;
    var up = below < Math.min(250, h * .45) && above > below;
    var limit = Math.min(h * .62, Math.max(0, up ? above : below));
    var style = rootEl.style;
    style.setProperty("--peek-top", up ? "auto" : Math.max(6, rect.bottom + 4) + "px");
    style.setProperty("--peek-bottom", up ? Math.max(6, h - rect.top + 4) + "px" : "auto");
    style.setProperty("--peek-limit", limit + "px");
  }

  window.addEventListener("scroll", function () {
    if (pendingInk && inkScrollY !== window.scrollY) clearInk();
    if (ui.surface !== "sidebar" || !ui.openPeekId || scrollFrame) return;
    scrollFrame = requestAnimationFrame(function () {
      scrollFrame = 0;
      if (!peekAnchor || !ui.openPeekId) return;
      var r = peekAnchor.getBoundingClientRect();
      if (r.bottom <= 0 || r.top >= window.innerHeight) closePeek();
      else positionSidebarPeek();
    });
  }, { passive: true });

  // ---- Single-click peek vs double-click open ----
  function togglePeek(itemId, forceOpen, deferScrollMs) {
    if (peekScrollTimer) {
      clearTimeout(peekScrollTimer);
      peekScrollTimer = null;
    }
    var resolvedId = resolveKnownItemId(itemId);
    if (!ui.model || !ui.model.itemIndex || !ui.model.itemIndex[resolvedId]) return;
    var item = ui.model.itemIndex[resolvedId];
    var prefix = ui.surface === "sidebar" ? "side " : "mon ";
    var scoreKey = scoreKeyFromItemId(resolvedId, ui.scorePrepared);
    var curOpenId =
      ui.style === "score" && ui.scoreState && ui.scoreState.open
        ? resolveKnownItemId(ui.scoreState.open.replace(/^(?:mon|side)\s+/, ""))
        : ui.openPeekId;
    var opening = forceOpen ? true : curOpenId !== resolvedId;
    ui.openPeekId = opening ? resolvedId : "";
    ui.openPeekSource = opening && peekAnchor && peekAnchor.closest
      ? (peekAnchor.closest(".loa-tl-row") ? "timeline" : peekAnchor.closest(".tr-row") ? "tree" : "")
      : "";
    if (ui.scoreState) {
      ui.scoreState.open = opening && scoreKey ? prefix + scoreKey : null;
    }
    if (opening) {
      var prev = ui.detailCache[resolvedId];
      if (!prev || prev.stale) {
        var stub = { loading: true, kind: item.itemKind };
        ui.detailCache[resolvedId] = stub;
        if (ui.scoreState && ui.scoreState.detailCache) {
          ui.scoreState.detailCache[resolvedId] = stub;
        }
      }
      if (item.itemKind === "conversation" && item.sessionKey) {
        markRead(item);
        post({
          type: "fetchDetail",
          itemKind: "conversation",
          itemId: resolvedId,
          sessionKey: item.sessionKey,
        });
      } else if (item.itemKind === "task" && item.taskId) {
        if (item.isUnread || item.isFinished) markRead(item);
        post({
          type: "fetchDetail",
          itemKind: "task",
          itemId: resolvedId,
          taskId: item.taskId,
        });
      } else if (item.itemKind === "roundtable" && item.roundtableId) {
        post({
          type: "fetchDetail",
          itemKind: "roundtable",
          itemId: resolvedId,
          rtId: item.roundtableId,
        });
        var rtUi = ui.rawPayload && (ui.rawPayload.roundtableUi || (ui.rawPayload.score && ui.rawPayload.score.roundtableUi));
        var expandedIds = rtUi && Array.isArray(rtUi.expandedIds) ? rtUi.expandedIds : [];
        if (expandedIds.indexOf(item.roundtableId) < 0) {
          post({ type: "roundtableToggle", rtId: item.roundtableId });
        }
      }
    }
    renderIncremental(false);
    if (opening && rootEl) {
      var peekEl = rootEl.querySelector(PEEK_SELECTOR);
      if (peekEl) {
        if (ui.surface === "monitor") {
          var scrollPeekIntoView = function () {
            if (ui.openPeekId !== resolvedId || !rootEl) return;
            var curPeek = rootEl.querySelector(PEEK_SELECTOR);
            if (!curPeek) return;
            var r = curPeek.getBoundingClientRect();
            if (r.bottom > window.innerHeight || r.top < 0) {
              curPeek.scrollIntoView({ block: "nearest" });
            }
          };
          if (deferScrollMs && deferScrollMs > 0) {
            peekScrollTimer = setTimeout(function () {
              peekScrollTimer = null;
              scrollPeekIntoView();
            }, deferScrollMs);
          } else {
            scrollPeekIntoView();
          }
        }
        if (motionEnabled() && peekEl.animate) {
          var floating = ui.surface === "sidebar";
          peekEl.animate([
            { opacity: .04, transform: floating ? "scale(.984)" : "translateY(-4px)" },
            { opacity: 1, transform: "none" }
          ], { duration: floating ? 120 : 105, easing: "cubic-bezier(.16,.72,.25,1)" });
        }
      }
    }
  }

  function handleDoubleActivate(itemId, byDoubleClick) {
    var resolvedId = resolveKnownItemId(itemId);
    if (!ui.model || !ui.model.itemIndex || !ui.model.itemIndex[resolvedId]) return;
    var item = ui.model.itemIndex[resolvedId];
    if (item.itemKind === "task") {
      if (item.isActive) {
        // Hard rule: running/waiting background task -> ONLY short notice, NEVER open, focus or take over.
        showToast(
          ui.style === "score"
            ? "后台任务没有窗口，单击可以在这里展开"
            : "后台任务仍在执行 · 未跳转，未接管",
          "info"
        );
        return;
      }
      post({ type: "openTask", taskId: item.taskId });
      return;
    }
    if (item.itemKind === "conversation") {
      if (item.isClosed && item.sessionKey) {
        if (byDoubleClick && interaction.confirmReopenOnDoubleClick !== true) {
          post({ type: "reopenSession", sessionKey: item.sessionKey });
        } else {
          openReopenConfirmModal(item.sessionKey);
        }
        return;
      }
      if (ui.surface === "monitor" && item.sessionKey) {
        post({ type: "openSession", sessionKey: item.sessionKey });
      } else {
        post({
          type: "selectMember",
          rowType: item.rowType || "session",
          sessionKey: item.sessionKey || "",
          termId: item.termId || "",
        });
      }
      return;
    }
    if (item.itemKind === "roundtable") {
      if (ui.surface === "sidebar" && byDoubleClick) {
        if (ui.openPeekId) closePeek();
        var expanded = ui.scoreState.rtExpanded;
        if (!expanded.delete(item.roundtableId)) expanded.add(item.roundtableId);
        renderIncremental(false);
        return;
      }
      togglePeek(resolvedId);
    }
  }

  // ---- Execute a resolved drag/keyboard route ----
  function executeRoute(srcItemId, route) {
    if (!route || !ui.model || !ui.model.itemIndex) return;
    var src = ui.model.itemIndex[resolveKnownItemId(srcItemId)];
    if (!src) return;

    if (route.kind === "stage_turn") {
      if (route.targetClosed) {
        showToast("目标对话已关闭 · 请先手动恢复原会话", "warn");
        return;
      }
      // Check locally if target already holds a staged batch -> show conflict prompt immediately
      var existing = ui.model.stagedByTarget && ui.model.stagedByTarget[route.targetKey];
      if (existing && existing.status === "staged" && Array.isArray(existing.items) && existing.items.length > 0) {
        openStageConflictModal({
          sourceKey: route.sourceKey,
          targetKey: route.targetKey,
          existingBatchId: existing.batchId || existing.batch_id,
          existingRevision: existing.revision,
          existingItems: existing.items,
          proposedDesc: src.title + " · 最新完整轮 → " + route.targetTitle,
        });
        return;
      }
      post({
        type: "dragStageTurn",
        sourceKey: route.sourceKey,
        targetKey: route.targetKey,
        replace: false,
      });
      showToast("正在暂存最新完整轮到 " + route.targetTitle + "…");
      return;
    }

    if (route.kind === "progress_report" || route.kind === "task_instruction") {
      var cached = ui.detailCache[src.itemId || srcItemId];
      var snippet =
        (cached && (cached.resultText || cached.excerpt || cached.assistantText)) ||
        src.latestPromptPreview ||
        "";
      if (snippet.length > 260) snippet = snippet.slice(0, 260) + "…";
      var prefill = route.isCommander
        ? "【进展汇报】来自「" + src.title + "」：" + (snippet || "请结合该来源更新当前进展与阻塞项。")
        : "【补充指令】参考「" + src.title + "」：" + (snippet || "请先核对这份材料再继续当前步骤。");
      openTaskMessageModal(route.targetId, route.isCommander, prefill, src.title);
      return;
    }

    if (route.kind === "task_handoff") {
      if (route.targetClosed) {
        showToast("目标对话已关闭 · 请先手动恢复原会话", "warn");
        return;
      }
      openTaskHandoffModal(route.sourceTaskId, route.targetKey);
      return;
    }

    if (route.kind === "delegate" || route.kind === "commander") {
      var briefPrefill =
        "参考「" +
        src.title +
        "」" +
        (route.kind === "commander" ? "，请拆分阶段任务并汇总。" : "，请跟进核对。");
      if (ui.surface === "sidebar" && route.cardId) {
        ui.drafts["delegate:brief:" + route.cardId] = briefPrefill;
        post({
          type: "openDelegateForm",
          cardId: route.cardId,
          mode: route.kind,
          prefillBrief: briefPrefill,
        });
      } else {
        openDelegateModalForMonitor(route.cardId, route.kind, src);
      }
      return;
    }

    if (route.kind === "roundtable") {
      if (route.rtId) {
        openModal({
          kind: "rt_comment",
          rtId: route.rtId,
          title: "圆桌轮间留言",
          bodyHtml:
            '<div class="loa-modal-origin">带入材料 · ' +
            esc(src.title) +
            "</div>" +
            '<label class="loa-sr-only" for="loaRtCommentText">圆桌轮间留言</label>' +
            '<textarea class="loa-field" rows="4" id="loaRtCommentText" autocomplete="off">参考「' +
            esc(src.title) +
            "」，请在下轮讨论中核对相关依据。</textarea>",
          footHtml:
            '<button type="button" class="loa-btn-sm" data-act="closeModal">取消</button>' +
            '<button type="button" class="loa-btn-sm loa-btn-pri" data-act="confirmRtCommentModal">添加留言</button>',
        });
      } else {
        openRoundtableCreateModal(route.cardId, src);
      }
    }
  }

  // ---- Pointer Drag & Drop (works across cards, Esc cancels, ghost names action) ----
  var drag = null;
  var clickTimer = null;
  var clickItemId = "";
  var clickPoint = null;
  var clickCloseOnly = false;
  var lastSingleId = "";
  var skipNextClick = false;
  var autoScrollTimer = null;

  function cancelPendingClick() {
    clearInk();
    clearTimeout(clickTimer);
    clickTimer = null;
    clickItemId = "";
    clickPoint = null;
    clickCloseOnly = false;
    lastSingleId = "";
  }

  function commitSingleClick() {
    var id = clickItemId;
    var closeOnly = clickCloseOnly;
    var node = clickPoint && clickPoint.node;
    cancelPendingClick();
    if (!id || closeOnly) return;
    var resolvedId = resolveKnownItemId(id);
    if (!node || !node.isConnected || resolveKnownItemId(getNodeItemId(node)) !== resolvedId) {
      node = findRowNodeByItemId(resolvedId) || findRowNodeByItemId(id);
    }
    if (!node) return;
    peekAnchor = node;
    lastSingleId = id;
    togglePeek(resolvedId);
  }

  function getNodeItemId(node) {
    if (!node) return "";
    var explicit = node.getAttribute("data-item") || node.getAttribute("data-item-ref");
    if (explicit) return explicit;
    var act = node.getAttribute("data-act");
    var rawId = node.getAttribute("data-id") || "";
    if (!rawId) return "";
    if (act === "work") return resolveKnownItemId(rawId);
    if (act === "rt") return "rt:" + rawId;
    if (act === "conv") return rawId.indexOf("term:") === 0 ? rawId : "conv:" + rawId;
    return "";
  }

  function resolveRowHitTarget(target) {
    if (!target || !target.closest) return null;
    var direct = target.closest(
      '[data-item], [data-item-ref], [data-act="conv"], [data-act="work"], [data-act="rt"]'
    );
    if (direct) return direct;
    var lane = target.closest('.lane[data-row-hit="1"]');
    if (lane) {
      return lane.querySelector(':scope > .gut[data-item], :scope > .gut[data-act]');
    }
    // Timeline instruments sit in the sibling <svg> for native <title> tooltips; map back to their row.
    var inst = target.closest(".score > svg .part > .inst");
    if (inst) {
      var partEl = inst.closest("[data-part]");
      var sec = inst.closest(".score");
      var partId = partEl && partEl.getAttribute("data-part");
      if (sec && partId) {
        return sec.querySelector('.lane[data-row-hit="1"] > .gut[data-id="' + cssEsc(partId) + '"]');
      }
    }
    return null;
  }

  function resolveDropTargetFromElement(srcItem, el) {
    if (!el || !ui.model) return null;
    var actBtn = el.closest("[data-drop-action]");
    if (!actBtn) {
      var laneDrop = el.closest('.lane[data-row-hit="1"]');
      if (laneDrop) actBtn = laneDrop.querySelector(":scope > .gut[data-drop-action]");
    }
    if (actBtn) {
      var rAct = Rules.computeDragRoute(srcItem, {
        dropKind: "action",
        actionKind: actBtn.getAttribute("data-drop-action"),
        cardId: actBtn.getAttribute("data-card-id") || "",
        rtId: actBtn.getAttribute("data-rt-id") || "",
      });
      return rAct ? { node: actBtn, route: rAct } : null;
    }
    var itemEl = resolveRowHitTarget(el);
    if (itemEl) {
      var tid = getNodeItemId(itemEl);
      var targetItem = ui.model.itemIndex && ui.model.itemIndex[tid];
      if (!targetItem) return null;
      var rItem = Rules.computeDragRoute(srcItem, targetItem);
      return rItem ? { node: itemEl, route: rItem } : null;
    }
    return null;
  }

  // Drop on another card to take its slot. Keep its ID as the anchor: the monitor
  // may hide quiet cards, so its visible indexes are not storage indexes.
  function cardDropAt(x, y) {
    if (x < 0 || x >= window.innerWidth || y < 0 || y >= window.innerHeight) return null;
    var rows = drag.cardRows, from = drag.from;
    if (from < 0 || rows.length < 2) return null;
    var to = rows.findIndex(function (row) { return row.box.getBoundingClientRect().bottom >= y; });
    if (to < 0) to = rows.length - 1;
    var row = rows[to], rect = row.box.getBoundingClientRect();
    if (to > 0 && y < rect.top && to > from) {
      row = rows[--to];
      rect = row.box.getBoundingClientRect();
    }
    if (to === from) return null;
    var after = to > from;
    return {
      message: { type: "reorderCard", cardId: drag.cardId, anchorId: row.id, after: after },
      text: "松手 · 移到「" + row.name + "」" + (after ? "之后" : "之前"),
      y: after ? rect.bottom : rect.top, left: rect.left, width: rect.width,
    };
  }

  function stopDrag() {
    clearInterval(autoScrollTimer);
    autoScrollTimer = null;
    document.body.classList.remove("loa-dragging", "loa-sorting");
    var line = document.getElementById("loa-card-insert");
    if (line) line.remove();
    var marked = document.querySelectorAll(".loa-drop-possible, .loa-drop-hit, .loa-drag-source");
    for (var i = 0; i < marked.length; i++) {
      marked[i].classList.remove("loa-drop-possible", "loa-drop-hit", "loa-drag-source");
    }
    var ghost = document.getElementById("loa-drag-ghost");
    if (ghost) ghost.remove();
    drag = null;

    // Flush any payload / elapsed update queued while drag was in progress.
    if (ui.pendingPayloadDuringDrag) {
      var p = ui.pendingPayloadDuringDrag;
      ui.pendingPayloadDuringDrag = null;
      ui.pendingElapsedDuringDrag = null;
      ui.rawPayload = p;
      applyPendingFoldsToPayload(p);
      renderIncremental(false);
    } else if (ui.pendingElapsedDuringDrag) {
      var ep = ui.pendingElapsedDuringDrag;
      ui.pendingElapsedDuringDrag = null;
      applyElapsedPatch(ep);
    }
  }

  function updateDragFeedback() {
    if (!drag || !drag.started) return;
    if (drag.cardId) {
      var slot = cardDropAt(drag.x, drag.y);
      var line = document.getElementById("loa-card-insert");
      line.hidden = !slot;
      if (slot) {
        line.style.top = Math.max(2, Math.min(window.innerHeight - 4, slot.y - 1)) + "px";
        line.style.left = slot.left + 6 + "px";
        line.style.width = Math.max(0, slot.width - 12) + "px";
      }
      positionDragGhost(slot ? slot.text : "拖到另一张卡片排序 · Esc 取消");
      return;
    }
    var src = ui.model && ui.model.itemIndex && ui.model.itemIndex[drag.srcId];
    if (!src) return;
    var elUnder = document.elementFromPoint(drag.x, drag.y);
    var resolved = resolveDropTargetFromElement(src, elUnder);
    var prevHits = document.querySelectorAll(".loa-drop-hit");
    for (var i = 0; i < prevHits.length; i++) {
      prevHits[i].classList.remove("loa-drop-hit");
    }
    if (resolved && resolved.node) {
      resolved.node.classList.add("loa-drop-hit");
    }
    positionDragGhost(resolved
        ? "松手 · " + resolved.route.ghostText
        : "拖到对话、运行任务、委派或圆桌 · Esc 取消");
  }

  function positionDragGhost(text) {
    var ghost = document.getElementById("loa-drag-ghost");
    if (ghost) {
      if (ghost.textContent !== text) ghost.textContent = text;
      var gw = ghost.offsetWidth || 200;
      var gh = ghost.offsetHeight || 30;
      ghost.style.left = Math.max(6, Math.min(window.innerWidth - gw - 10, drag.x + 10)) + "px";
      ghost.style.top =
        (drag.y > window.innerHeight - gh - 20 ? drag.y - gh - 10 : drag.y + 14) + "px";
    }
  }

  function findInteractiveItemNode(target) {
    if (!target || !target.closest || !rootEl) return null;
    if (
      target.closest(
        ".loa-peek, .loa-inline-form, .loa-qs-picker, .loa-modal, .loa-ctx-menu, .detail, .qs-picker, .qs-fb, .staged, .ask-mark"
      )
    ) {
      return null;
    }
    var node = resolveRowHitTarget(target);
    if (!node) return null;
    var innerCtrl = target.closest("button, a, input, textarea, select");
    if (innerCtrl && innerCtrl !== node) return null;
    return node;
  }

  var hoveredScoreLane = null;
  function setHoveredScoreLane(lane) {
    if (hoveredScoreLane === lane) return;
    if (hoveredScoreLane) hoveredScoreLane.classList.remove("is-hover");
    hoveredScoreLane = lane || null;
    if (hoveredScoreLane) hoveredScoreLane.classList.add("is-hover");
  }

  // Monitor hover emphasis on Score SVG blocks, tracks & row timelines (.score.pick .part.sel)
  if (rootEl) {
    rootEl.addEventListener("pointerover", function (e) {
      if (e.pointerType === "touch" || !supportsHover()) return;
      if (ui.style !== "score" || ui.surface !== "monitor" || (drag && drag.started)) return;
      var t = e.target;
      if (!t || t.closest(".detail") || t.closest(".ask-mark")) {
        setHoveredScoreLane(null);
        if (ui.scoreState.hover) applyScoreHoverClasses(null);
        return;
      }
      var instHit = t.closest(".score > svg .part > .inst");
      if (instHit) {
        var instRow = resolveRowHitTarget(instHit);
        setHoveredScoreLane(instRow && instRow.closest ? instRow.closest('.lane[data-row-hit="1"]') : null);
      } else {
        setHoveredScoreLane(null);
      }
      var hit = t.closest('[data-part], [data-act="work"][data-id]');
      if (!hit) {
        var laneHit = t.closest('.lane[data-row-hit="1"]');
        if (laneHit) hit = laneHit.querySelector(':scope > .gut[data-act="work"][data-id]');
      }
      var clean = hit ? hit.getAttribute("data-part") || hit.getAttribute("data-id") || "" : "";
      var works = ui.scorePrepared && ui.scorePrepared.works;
      var nextHover = clean && works && works[clean] ? clean : null;
      if (nextHover !== ui.scoreState.hover) {
        applyScoreHoverClasses(nextHover);
      }
    });
    rootEl.addEventListener("pointerleave", function () {
      if (ui.style !== "score" || ui.surface !== "monitor") return;
      setHoveredScoreLane(null);
      if (ui.scoreState.hover) {
        applyScoreHoverClasses(null);
      }
    });
  }

  document.addEventListener("dragstart", function (e) {
    if (e.target && e.target.closest('[data-item], [data-item-ref], [data-act="conv"], [data-act="work"], [data-act="rt"]')) {
      e.preventDefault();
    }
  });

  var longPressTimer = null;
  var longPressStart = null;
  var touchGesture = null;
  var touchTapPending = null;
  var touchLastTap = null;
  var lastTouchHandled = null;
  var lastTouchSwipedAt = 0;

  function clearLongPress() {
    if (longPressTimer) {
      clearTimeout(longPressTimer);
      longPressTimer = null;
    }
    longPressStart = null;
  }

  function cancelPendingTouchTap() {
    clearInk();
    if (peekScrollTimer) {
      clearTimeout(peekScrollTimer);
      peekScrollTimer = null;
    }
    if (touchTapPending && touchTapPending.timer) {
      clearTimeout(touchTapPending.timer);
      touchTapPending.timer = null;
    }
    touchTapPending = null;
  }

  function clearTouchTapState() {
    cancelPendingTouchTap();
    touchLastTap = null;
  }

  function markTouchGestureMoved() {
    if (touchGesture && !touchGesture.ended) {
      touchGesture.moved = true;
    }
    lastTouchSwipedAt = Date.now();
    skipNextClick = true;
    clearLongPress();
    clearTouchTapState();
    cancelPendingClick();
  }

  function updateTouchGesture(x, y) {
    if (!touchGesture || touchGesture.ended) return;
    var sx = window.scrollX || 0;
    var sy = window.scrollY || 0;
    if (
      Math.hypot(x - touchGesture.x, y - touchGesture.y) > 10 ||
      Math.abs(sx - touchGesture.scrollX) > 4 ||
      Math.abs(sy - touchGesture.scrollY) > 4
    ) {
      markTouchGestureMoved();
    }
  }

  function handleTouchRowTap(g, endX, endY) {
    var now = g.endedAt;
    lastTouchHandled = { at: now, x: endX, y: endY, id: g.id };
    if (
      touchLastTap &&
      touchLastTap.id === g.id &&
      g.startAt - touchLastTap.endedAt <= TOUCH_DOUBLE_MS
    ) {
      var wasOpenedByFirst = Boolean(touchLastTap.openedByFirst);
      clearTouchTapState();
      if (wasOpenedByFirst && getCurrentOpenItemId() === g.id) {
        closePeek();
      }
      handleDoubleActivate(g.id, true);
      return;
    }
    clearTouchTapState();
    var curOpenId = getCurrentOpenItemId();
    if (curOpenId && curOpenId === g.id) {
      closePeek();
      touchLastTap = {
        id: g.id,
        rawId: g.rawId,
        node: g.node,
        endedAt: now,
        openedByFirst: false,
        closeOnly: true,
        timer: null,
      };
      return;
    }
    var tapRec = {
      id: g.id,
      rawId: g.rawId,
      node: g.node,
      endedAt: now,
      openedByFirst: false,
      closeOnly: false,
      timer: null,
    };
    touchLastTap = tapRec;
    touchTapPending = tapRec;
    tapRec.timer = setTimeout(function () {
      if (touchTapPending !== tapRec) return;
      touchTapPending = null;
      tapRec.timer = null;
      var anchor = tapRec.node;
      if (!anchor || !anchor.isConnected || resolveKnownItemId(getNodeItemId(anchor)) !== tapRec.id) {
        anchor = findRowNodeByItemId(tapRec.id) || findRowNodeByItemId(tapRec.rawId);
      }
      if (!anchor) return;
      peekAnchor = anchor;
      tapRec.openedByFirst = true;
      togglePeek(tapRec.id, false, Math.max(0, TOUCH_DOUBLE_MS - TOUCH_SINGLE_MS + 30));
    }, TOUCH_SINGLE_MS);
    ripple(g.node, { clientX: endX, clientY: endY });
  }

  // Own touch tap & double-tap recognizer: works on touch rows without depending on
  // browser-synthesized click, dblclick, or detail (immune to iOS smart-magnification hijack).
  document.addEventListener(
    "touchstart",
    function (e) {
      clearLongPress();
      if (!e.touches || e.touches.length === 0) return;
      if (e.touches.length > 1) {
        markTouchGestureMoved();
        return;
      }
      var t = e.touches[0];
      skipNextClick = false;

      if ((modalBackdropEl && !modalBackdropEl.hidden) || (convOverlayEl && !convOverlayEl.hidden)) {
        lastTouchHandled = null;
        clearTouchTapState();
        touchGesture = null;
        return;
      }
      var shellMenu = document.getElementById("loa-shell-menu");
      if (shellMenu && !shellMenu.hidden) {
        lastTouchHandled = null;
        clearTouchTapState();
        touchGesture = null;
        return;
      }
      if (ui.openMenu && menuEl && !menuEl.hidden) {
        if (menuEl.contains(e.target)) {
          lastTouchHandled = null;
          clearTouchTapState();
          touchGesture = null;
          return;
        }
        clearTouchTapState();
        touchGesture = {
          dismissMenuOnly: true,
          node: null,
          rawId: "",
          id: "",
          startAt: Date.now(),
          x: t.clientX,
          y: t.clientY,
          scrollX: window.scrollX || 0,
          scrollY: window.scrollY || 0,
          moved: false,
          ended: false,
          endedAt: 0,
          longPressed: false,
        };
        return;
      }

      dismissOutsidePeek(e);

      var node = findInteractiveItemNode(e.target);
      if (!node) {
        // Real buttons, links, inputs, ask markers, drawer text, and blank areas keep native touch/click.
        lastTouchHandled = null;
        clearTouchTapState();
        touchGesture = {
          dismissMenuOnly: false,
          node: null,
          rawId: "",
          id: "",
          startAt: Date.now(),
          x: t.clientX,
          y: t.clientY,
          scrollX: window.scrollX || 0,
          scrollY: window.scrollY || 0,
          moved: false,
          ended: false,
          endedAt: 0,
          longPressed: false,
        };
        return;
      }

      var rawId = getNodeItemId(node);
      var id = resolveKnownItemId(rawId);
      if (!id) {
        lastTouchHandled = null;
        clearTouchTapState();
        touchGesture = null;
        return;
      }

      cancelPendingClick();
      if (touchTapPending && touchTapPending.id !== id) {
        clearTouchTapState();
      } else if (touchTapPending && touchTapPending.id === id) {
        clearTimeout(touchTapPending.timer);
        touchTapPending.timer = null;
        clearInk();
      } else if (touchLastTap && touchLastTap.id !== id) {
        touchLastTap = null;
      }

      var g = {
        dismissMenuOnly: false,
        node: node,
        rawId: rawId,
        id: id,
        startAt: Date.now(),
        x: t.clientX,
        y: t.clientY,
        scrollX: window.scrollX || 0,
        scrollY: window.scrollY || 0,
        moved: false,
        ended: false,
        endedAt: 0,
        longPressed: false,
      };
      touchGesture = g;

      longPressStart = { x: t.clientX, y: t.clientY, node: node, id: rawId || id };
      longPressTimer = setTimeout(function () {
        longPressTimer = null;
        if (!longPressStart || touchGesture !== g || g.ended || g.moved) return;
        g.longPressed = true;
        clearTouchTapState();
        skipNextClick = true;
        lastTouchHandled = { at: Date.now(), x: g.x, y: g.y, id: g.id };
        var anchor = g.node;
        if (!anchor || !anchor.isConnected) {
          anchor = findRowNodeByItemId(g.id) || findRowNodeByItemId(g.rawId);
        }
        if (anchor) openTouchLongPressMenu(anchor, g.rawId || g.id);
        longPressStart = null;
      }, 460);
    },
    { passive: true, capture: true }
  );

  document.addEventListener(
    "touchmove",
    function (e) {
      if (!touchGesture || touchGesture.ended) return;
      if (!e.touches || e.touches.length !== 1) {
        markTouchGestureMoved();
        return;
      }
      updateTouchGesture(e.touches[0].clientX, e.touches[0].clientY);
    },
    { passive: true, capture: true }
  );

  document.addEventListener(
    "touchend",
    function (e) {
      clearLongPress();
      if (!touchGesture || touchGesture.ended) return;
      var g = touchGesture;
      if (e.touches && e.touches.length > 0) {
        g.moved = true;
        g.ended = true;
        g.endedAt = Date.now();
        lastTouchSwipedAt = g.endedAt;
        clearTouchTapState();
        return;
      }
      var ct = e.changedTouches && e.changedTouches[0];
      var endX = ct ? ct.clientX : g.x;
      var endY = ct ? ct.clientY : g.y;
      updateTouchGesture(endX, endY);
      g.ended = true;
      g.endedAt = Date.now();

      if (g.longPressed) {
        if (e.cancelable) e.preventDefault();
        lastTouchHandled = { at: g.endedAt, x: endX, y: endY, id: g.id };
        return;
      }
      if (g.moved) {
        lastTouchSwipedAt = g.endedAt;
        skipNextClick = true;
        clearTouchTapState();
        return;
      }
      if (g.dismissMenuOnly) {
        if (e.cancelable) e.preventDefault();
        closeMenu();
        lastTouchHandled = { at: g.endedAt, x: endX, y: endY, id: "" };
        return;
      }
      if (!g.id) return;

      if (e.cancelable) e.preventDefault();
      handleTouchRowTap(g, endX, endY);
    },
    { passive: false }
  );

  document.addEventListener(
    "touchcancel",
    function () {
      clearLongPress();
      if (touchGesture && !touchGesture.ended) {
        touchGesture.moved = true;
        touchGesture.ended = true;
        touchGesture.endedAt = Date.now();
        lastTouchSwipedAt = touchGesture.endedAt;
        clearTouchTapState();
      }
    },
    { passive: true, capture: true }
  );

  document.addEventListener(
    "scroll",
    function () {
      if (touchGesture && !touchGesture.ended) {
        markTouchGestureMoved();
      }
    },
    { passive: true, capture: true }
  );

  // Suppress duplicate/ghost browser click after our own touch row tap, long press, or swipe.
  document.addEventListener(
    "click",
    function (e) {
      if (lastTouchHandled) {
        var dt = Date.now() - lastTouchHandled.at;
        if (dt < TOUCH_CLICK_GUARD_MS) {
          var cx = e.clientX || 0;
          var cy = e.clientY || 0;
          var hasPoint = cx !== 0 || cy !== 0;
          if (hasPoint && Math.hypot(cx - lastTouchHandled.x, cy - lastTouchHandled.y) <= 45) {
            e.preventDefault();
            e.stopPropagation();
            return;
          }
        } else {
          lastTouchHandled = null;
        }
      }
      if (lastTouchSwipedAt && Date.now() - lastTouchSwipedAt < 450 && e.detail) {
        lastTouchSwipedAt = 0;
        skipNextClick = false;
        e.preventDefault();
        e.stopPropagation();
        return;
      }
    },
    true
  );

  document.addEventListener("pointerdown", function (e) {
    if (e.pointerType === "touch") return;
    if (drag && e.isPrimary) stopDrag();
    clearLongPress();
    skipNextClick = false;
    touchGesture = null;
    lastTouchHandled = null;
    clearTouchTapState();
    if (e.button !== 0 || !e.isPrimary) return;
    if (modalBackdropEl && !modalBackdropEl.hidden) return;
    if (convOverlayEl && !convOverlayEl.hidden) return;
    var handle = e.target.closest("[data-sort-card]");
    var node = handle || findInteractiveItemNode(e.target);
    if (!node) {
      cancelPendingClick();
      return;
    }
    var id = handle ? "card:" + handle.dataset.sortCard : getNodeItemId(node);
    if (!id) return;
    if ((clickItemId && clickItemId !== id) || (lastSingleId && lastSingleId !== id)) cancelPendingClick();
    if (clickItemId === id) {
      clearTimeout(clickTimer);
      clearInk();
    }
    drag = {
      cardId: handle ? handle.dataset.sortCard : "",
      srcId: id,
      x: e.clientX,
      y: e.clientY,
      startX: e.clientX,
      startY: e.clientY,
      node: node,
      started: false,
      pointerId: e.pointerId,
    };
  });

  document.addEventListener("pointermove", function (e) {
    if (e.pointerType === "touch") return;
    // A departing mouse is no longer aiming for a second click.
    if (!drag && clickPoint && e.pointerType === "mouse" && !e.buttons &&
        Math.hypot(e.clientX - clickPoint.x, e.clientY - clickPoint.y) > 10) {
      commitSingleClick();
      return;
    }
    if (!drag || e.pointerId !== drag.pointerId) return;
    // Recover if a release outside the webview was missed. Never commit on recovery.
    if (e.pointerType === "mouse" && !(e.buttons & 1)) {
      stopDrag();
      return;
    }
    if (!drag.started) {
      if (Math.hypot(e.clientX - drag.startX, e.clientY - drag.startY) < 7) return;
      cancelPendingClick();
      skipNextClick = true;
      var src = ui.model && ui.model.itemIndex && ui.model.itemIndex[drag.srcId];
      if (!drag.cardId && !src) {
        stopDrag();
        return;
      }
      if (src && src.itemKind === "conversation" && src.turnCount === 0) {
        stopDrag();
        showToast("该对话还没有完整问答可交接", "info");
        return;
      }
      drag.started = true;
      closeMenu();
      try {
        drag.node.setPointerCapture(e.pointerId);
      } catch (_err) {}
      drag.node.classList.add("loa-drag-source");
      if (drag.cardId) {
        document.body.classList.add("loa-sorting");
        drag.cardRows = Array.from(rootEl.querySelectorAll("[data-sort-card]"), function (title) {
          return { id: title.dataset.sortCard, name: title.textContent,
            box: title.closest(".sc, .score, .sb-card, .m-card-group") };
        }).filter(function (row) { return row.box && row.box.getClientRects().length; });
        drag.from = drag.cardRows.findIndex(function (row) { return row.id === drag.cardId; });
        var line = document.createElement("div");
        line.id = "loa-card-insert";
        document.body.appendChild(line);
      } else {
        document.body.classList.add("loa-dragging");
        var candidates = rootEl.querySelectorAll(
          '[data-item], [data-act="conv"], [data-act="work"], [data-act="rt"], [data-drop-action]'
        );
        for (var i = 0; i < candidates.length; i++) {
          if (resolveDropTargetFromElement(src, candidates[i])) {
            candidates[i].classList.add("loa-drop-possible");
          }
        }
      }
      var ghost = document.createElement("div");
      ghost.id = "loa-drag-ghost";
      ghost.className = "loa-drag-ghost";
      document.body.appendChild(ghost);
      autoScrollTimer = setInterval(function () {
        if (!drag || !drag.started) return;
        if (drag.y < 24) {
          window.scrollBy(0, -12);
          updateDragFeedback();
        } else if (drag.y > window.innerHeight - 24) {
          window.scrollBy(0, 12);
          updateDragFeedback();
        }
      }, 24);
    }
    drag.x = e.clientX;
    drag.y = e.clientY;
    updateDragFeedback();
  });

  document.addEventListener("pointerup", function (e) {
    if (e.pointerType === "touch") return;
    clearLongPress();
    if (!drag || e.pointerId !== drag.pointerId) return;
    if (!drag.started) {
      drag = null;
      return;
    }
    if (drag.cardId) {
      var slot = cardDropAt(e.clientX, e.clientY);
      stopDrag();
      if (slot) post(slot.message);
      return;
    }
    var srcId = drag.srcId;
    var src = ui.model && ui.model.itemIndex && ui.model.itemIndex[srcId];
    var resolved = src ? resolveDropTargetFromElement(src, document.elementFromPoint(e.clientX, e.clientY)) : null;
    stopDrag();
    if (resolved && resolved.route) {
      executeRoute(srcId, resolved.route);
    }
  });

  document.addEventListener("lostpointercapture", function (e) {
    if (drag && drag.started && e.pointerId === drag.pointerId && e.target === drag.node) stopDrag();
  });

  document.addEventListener("pointercancel", function (e) {
    if (e.pointerType === "touch") return;
    clearLongPress();
    cancelPendingClick();
    if (drag) stopDrag();
  });

  function leaveWebview() {
    cancelPendingClick();
    clearTouchTapState();
    clearLongPress();
    if (drag) stopDrag();
    if (ui.surface === "sidebar" && (ui.openPeekId || ui.scoreState.open)) closePeek();
  }
  window.addEventListener("blur", leaveWebview);

  // ---- Input & Change delegation (preserves drafts immediately) ----
  document.addEventListener("input", function (e) {
    var t = e.target;
    if (!t || t.nodeType !== 1) return;
    var dKey = t.getAttribute("data-draft-key");
    if (dKey) {
      ui.drafts[dKey] = t.value;
    }
    if (ui.activeModal && ui.activeModal.kind === "roundtable_create" && ui.activeModal.rtDraft) {
      var rtField = t.getAttribute("data-rt-field");
      if (rtField === "search") {
        var rId = Number(t.getAttribute("data-row-id"));
        var targetRow = ui.activeModal.rtDraft.rows.find(function (r) { return r.rowId === rId; });
        if (targetRow) {
          targetRow.search = t.value;
          refreshRoundtableCreateDynamicDom();
          return;
        }
      }
      var rtOpt = t.getAttribute("data-rt-opt");
      if (rtOpt === "maxRounds") {
        ui.activeModal.rtDraft.maxRounds = Math.max(1, Math.min(10, parseInt(t.value, 10) || 1));
        refreshRoundtableCreateDynamicDom();
        return;
      }
      if (rtOpt === "quorumCount") {
        ui.activeModal.rtDraft.quorumCount = Math.max(1, parseInt(t.value, 10) || 1);
        refreshRoundtableCreateDynamicDom();
        return;
      }
    }
    var draftMsg = t.getAttribute("data-draft-msg");
    if (draftMsg === "delegateFormDraft") {
      post({
        type: "delegateFormDraft",
        field: t.getAttribute("data-field") || "",
        value: t.value,
      });
    } else if (draftMsg === "followUpDraft") {
      post({
        type: "followUpDraft",
        taskId: t.getAttribute("data-task-id") || "",
        value: t.value,
      });
    } else if (draftMsg === "sendToTaskDraft") {
      post({
        type: "sendToTaskDraft",
        value: t.value,
      });
    } else if (draftMsg === "quickSendPickerSearch") {
      post({ type: "quickSendPickerSearch", value: t.value });
      renderIncremental(false);
    }
  });

  document.addEventListener("change", function (e) {
    var t = e.target;
    if (!t || t.nodeType !== 1) return;
    if (ui.activeModal && ui.activeModal.kind === "roundtable_create" && ui.activeModal.rtDraft) {
      var rtF = t.getAttribute("data-rt-field");
      if (rtF === "to") {
        var rIdC = Number(t.getAttribute("data-row-id"));
        var rowC = ui.activeModal.rtDraft.rows.find(function (r) { return r.rowId === rIdC; });
        if (rowC) {
          rowC.to = t.value;
          refreshRoundtableCreateDynamicDom();
        }
        return;
      }
      var rtO = t.getAttribute("data-rt-opt");
      if (rtO === "quorumMode") {
        ui.activeModal.rtDraft.quorumMode = t.value;
        refreshRoundtableCreateDynamicDom();
        return;
      }
      if (rtO === "freshEachRound") {
        ui.activeModal.rtDraft.freshEachRound = Boolean(t.checked);
        return;
      }
    }
    var act = t.getAttribute("data-act-change");
    if (act === "delegateFormFieldChange") {
      post({
        type: "delegateFormFieldChange",
        field: t.getAttribute("data-field") || "",
        value: t.value,
      });
    } else if (act === "delegateFormDraft") {
      post({
        type: "delegateFormDraft",
        field: t.getAttribute("data-field") || "",
        value: t.value,
      });
    }
  });

  // ---- Click delegation ----
  document.addEventListener("click", function (e) {
    // Close overflow menu when clicking outside
    if (ui.openMenu && menuEl && !menuEl.contains(e.target) && !e.target.closest('[data-act="openOverflowMenu"]')) {
      closeMenu();
    }

    // Never fire a click right after a drag or a touch scroll/swipe!
    var recentTouchSwipe = Boolean(
      touchGesture && touchGesture.moved && Date.now() - touchGesture.endedAt < 450
    );
    if (skipNextClick && (e.detail || recentTouchSwipe)) {
      skipNextClick = false;
      if (touchGesture) touchGesture.moved = false;
      e.preventDefault();
      return;
    }

    // Backdrop click closes modal
    if (e.target === modalBackdropEl) {
      closeModal();
      return;
    }

    // Explicit action buttons take priority over item click (unless act is conv/work/rt item row itself)
    var actEl = e.target.closest("[data-act]");
    if (actEl) {
      var actName = actEl.getAttribute("data-act");
      if (actName !== "conv" && actName !== "work" && actName !== "rt") {
        cancelPendingClick();
        clearTouchTapState();
        e.preventDefault();
        e.stopPropagation();
        dispatchAction(actEl);
        return;
      }
    }

    // Keep only the first click pending. Never wait to open a window.
    var node = findInteractiveItemNode(e.target);
    if (node) {
      var id = getNodeItemId(node);
      if (!id) return;
      if (!e.detail) {
        // Keyboard-synthesized click
        cancelPendingClick();
        togglePeek(id);
        return;
      }
      var lateDouble = e.detail === 2 && lastSingleId === id;
      if (clickItemId === id || lateDouble) {
        cancelPendingClick();
        if (lateDouble && ui.openPeekId === resolveKnownItemId(id)) closePeek();
        handleDoubleActivate(id, true);
        return;
      }
      if (e.detail > 2) return;
      var resolvedClickId = resolveKnownItemId(id);
      var curOpenId =
        ui.style === "score" && ui.scoreState && ui.scoreState.open
          ? resolveKnownItemId(ui.scoreState.open.replace(/^(?:mon|side)\s+/, ""))
          : ui.openPeekId;
      if (curOpenId && curOpenId === resolvedClickId) {
        cancelPendingClick();
        closePeek();
        clickItemId = id;
        clickCloseOnly = true;
        clickTimer = setTimeout(cancelPendingClick, CLICK_MS);
        return;
      }
      cancelPendingClick();
      clickItemId = id;
      clickPoint = { x: e.clientX, y: e.clientY, node: node };
      clickTimer = setTimeout(commitSingleClick, CLICK_MS);
      ripple(node, e);
    }
  });

  document.addEventListener("dblclick", function (e) {
    if (findInteractiveItemNode(e.target)) {
      e.preventDefault();
    }
  });

  // ---- Keyboard accessibility ----
  document.addEventListener("keydown", function (e) {
    if (e.key === "Escape") {
      cancelPendingClick();
      clearTouchTapState();
      if (drag) {
        skipNextClick = true;
        stopDrag();
        return;
      }
      if (ui.openMenu) {
        closeMenu();
        return;
      }
      if (modalBackdropEl && !modalBackdropEl.hidden) {
        closeModal();
        return;
      }
      if (convOverlayEl && !convOverlayEl.hidden) {
        closeRemoteView();
        return;
      }
      if (ui.openPeekId || (ui.scoreState && ui.scoreState.open)) {
        closePeek();
        return;
      }
    }
    var node = findInteractiveItemNode(e.target);
    if (node && e.target === node && !e.repeat) {
      var id = getNodeItemId(node);
      if (e.key === "Enter") {
        e.preventDefault();
        cancelPendingClick();
        handleDoubleActivate(id);
      } else if (e.key === " ") {
        e.preventDefault();
        cancelPendingClick();
        togglePeek(id);
      }
    }
  });

  function renderConvFullBodyHtml(sessionKey, itemId) {
    var cached = ui.detailCache[itemId] || ui.detailCache["conv:" + sessionKey];
    var conv = ui.scorePrepared && ui.scorePrepared.convBy && ui.scorePrepared.convBy[sessionKey];
    var talk = (cached && cached.digest && Array.isArray(cached.digest.talk) && cached.digest.talk) || (conv && conv.talk) || [];
    if (!talk.length && cached && (cached.userText || cached.assistantText)) {
      var tsSec = (conv && conv.lastEventAt) || ui.scoreNowSec;
      talk = [];
      if (cached.userText) talk.push(["u", tsSec, cached.userText]);
      if (cached.assistantText) talk.push(["a", tsSec, cached.assistantText, ""]);
    }
    if (!talk.length && (!cached || cached.loading)) {
      return '<p class="loa-empty">正在读取对话全文…</p>';
    }
    if (!talk.length) {
      return '<p class="loa-empty">该会话暂无可显示的转录问答。</p>';
    }
    var html = '<div class="loa-full-turns loa-selectable">';
    for (var i = 0; i < talk.length; i++) {
      var ev = talk[i];
      if (!ev) continue;
      var role = ev[0] === "u" ? "用户" : "助手";
      var cls = ev[0] === "u" ? "is-user" : "is-assistant";
      html +=
        '<div class="loa-full-turn ' + cls + '">' +
        '<div class="loa-full-hdr"><b>' + role + '</b> <span class="num">' + esc(Rules.formatTimeAgo(ev[1], ui.scoreNowSec) || "") + "</span></div>" +
        '<pre class="loa-full-txt">' + mathText(ev[2] || "") + "</pre>" +
        "</div>";
    }
    html += "</div>";
    return html;
  }

  function renderRtFullBodyHtml(rtId, itemId) {
    var cached = ui.detailCache[itemId] || ui.detailCache["rt:" + rtId];
    var r = ui.scorePrepared && ui.scorePrepared.rtBy && ui.scorePrepared.rtBy[rtId];
    var rounds = (cached && cached.digest && Array.isArray(cached.digest.rounds) && cached.digest.rounds) || (r && r.rounds) || [];
    if (!rounds.length && (!cached || cached.loading)) {
      return '<p class="loa-empty">正在读取圆桌全文…</p>';
    }
    if (!rounds.length) {
      return '<p class="loa-empty">暂无轮次记录。</p>';
    }
    var html = '<div class="loa-full-turns loa-selectable">';
    for (var i = 0; i < rounds.length; i++) {
      var rn = rounds[i];
      if (!rn) continue;
      html += '<div class="loa-full-turn"><div class="loa-full-hdr"><b>R' + esc(rn.n) + " " + esc(rn.title || "") + "</b></div>";
      var entries = Array.isArray(rn.log) ? rn.log : [];
      for (var j = 0; j < entries.length; j++) {
        var entry = entries[j];
        html += '<div class="loa-rt-row"><b>' + esc(entry[1] || "") + "</b> " + mathText(entry[2] || "") + "</div>";
      }
      html += "</div>";
    }
    html += "</div>";
    return html;
  }

  function unfoldCardAndOpenItem(scoreIdOrItemId, ds) {
    var resolvedId = resolveKnownItemId(scoreIdOrItemId);
    if ((!resolvedId || !ui.model.itemIndex[resolvedId]) && ds && ds.taskId) {
      resolvedId = "task:" + ds.taskId;
    }
    var scoreKey = scoreKeyFromItemId(resolvedId || scoreIdOrItemId, ui.scorePrepared);
    var prefix = ui.surface === "sidebar" ? "side " : "mon ";
    var cardId = "";
    if (ui.scorePrepared) {
      if (ui.scorePrepared.convBy && ui.scorePrepared.convBy[scoreKey]) {
        cardId = ui.scorePrepared.convBy[scoreKey].card || "loose";
      } else if (ui.scorePrepared.works && ui.scorePrepared.works[scoreKey]) {
        cardId = ui.scorePrepared.works[scoreKey].card || "loose";
      } else if (ui.scorePrepared.rtBy && ui.scorePrepared.rtBy[scoreKey]) {
        cardId = ui.scorePrepared.rtBy[scoreKey].card || "loose";
      }
    }
    if (!cardId && ui.model && ui.model.itemIndex && ui.model.itemIndex[resolvedId]) {
      cardId = ui.model.itemIndex[resolvedId].cardId || "";
    }
    if (cardId) {
      if (ui.surface === "monitor") {
        ui.scoreState.fold.mon[cardId] = false;
        ui.localFold[monFoldKeyForScoreCard(cardId)] = false;
      } else if (ui.scoreState.fold.side[cardId]) {
        ui.scoreState.fold.side[cardId] = false;
        setCardCollapsedInPayload(ui.rawPayload, cardId, false);
        var uSeq = registerOptimisticFold("card:" + cardId, "card", cardId, false, true, true);
        post({ type: "toggleCollapse", cardId: cardId, collapsed: false, foldSeq: uSeq });
      }
    }
    if (resolvedId && ui.model && ui.model.itemIndex && ui.model.itemIndex[resolvedId]) {
      togglePeek(resolvedId, true);
    } else if (scoreKey) {
      ui.scoreState.open = prefix + scoreKey;
      renderIncremental(false);
    }
  }

  // ---- Action Dispatcher (100% coverage of every Monitor & Sidebar message) ----
  function dispatchAction(el) {
    var act = el.getAttribute("data-act");
    var ds = el.dataset || {};

    if (menuEl && menuEl.contains(el)) closeMenu();

    switch (act) {
      case "menu":
        openScoreCardMenu(el, ds.cardId || ds.id || "");
        return;
      case "cmenu": {
        var mcId = ds.sessionKey || ds.id || "";
        if (window.LoaScoreRenderer && mcId) {
          showMenu(
            window.LoaScoreRenderer.buildConvMenuItems(mcId, ui.scorePrepared || getScoreModel(), ui.scoreNowSec, ui.scoreState),
            el
          );
        }
        return;
      }
      case "tmenu": {
        var mwKey = ds.id || scoreKeyFromItemId(ds.taskId ? "task:" + ds.taskId : "", ui.scorePrepared);
        if (window.LoaScoreRenderer && mwKey) {
          showMenu(
            window.LoaScoreRenderer.buildTaskMenuItems(mwKey, ui.scorePrepared || getScoreModel(), ui.scoreNowSec, ui.scoreState),
            el
          );
        }
        return;
      }
      case "rmenu": {
        var mrtId = ds.rtId || ds.id || "";
        if (window.LoaScoreRenderer && mrtId) {
          showMenu(
            window.LoaScoreRenderer.buildRtMenuItems(mrtId, ui.scorePrepared || getScoreModel(), ui.scoreNowSec, ui.scoreState),
            el
          );
        }
        return;
      }
      case "sendmenu": {
        var sConvId = ds.sessionKey || ds.id || "";
        if (window.LoaScoreRenderer && sConvId) {
          showMenu(
            window.LoaScoreRenderer.buildSendMenuItems(sConvId, ui.scorePrepared || getScoreModel(), ui.scoreState),
            el
          );
        }
        return;
      }
      case "openOverflowMenu":
      case "mmore":
        if (ui.openMenu) closeMenu();
        else openOverflowMenu(el);
        return;
      case "switchUiStyle": {
        var nextStyle = ds.val === "merged" ? "merged" : "score";
        closeMenu();
        applyStyle(nextStyle);
        post({ type: "setUiStyle", style: nextStyle });
        return;
      }
      case "closeModal":
        closeModal();
        return;
      case "closePeek":
        closePeek();
        return;
      case "toggleMore": {
        var mk = ds.moreKey || "";
        if (mk) {
          ui.openMore[mk] = !ui.openMore[mk];
          renderIncremental(false);
        }
        return;
      }
      case "toggleLocalFold": {
        var fk = ds.foldKey || "";
        if (fk) {
          var defClosed = ds.defaultClosed === "1";
          var cur = Object.prototype.hasOwnProperty.call(ui.localFold, fk)
            ? ui.localFold[fk]
            : defClosed;
          var nextFoldVal = !cur;
          ui.localFold[fk] = nextFoldVal;
          if (fk.indexOf("mon-card:") === 0 && ui.scoreState && ui.scoreState.fold && ui.scoreState.fold.mon) {
            ui.scoreState.fold.mon[scoreCardIdFromMonFoldKey(fk)] = nextFoldVal;
          }
          renderIncremental(false);
        }
        return;
      }
      case "fold": {
        var foldId = ds.id || el.getAttribute("data-id") || "";
        if (foldId.indexOf("side ") === 0) {
          var sfCardId = ds.cardId || foldId.slice(5);
          var sfPrev = Boolean(ui.scoreState.fold.side[sfCardId]);
          var sfNext = !sfPrev;
          ui.scoreState.fold.side[sfCardId] = sfNext;
          setCardCollapsedInPayload(ui.rawPayload, sfCardId, sfNext);
          var sfSeq = registerOptimisticFold("card:" + sfCardId, "card", sfCardId, sfNext, sfPrev, true);
          renderIncremental(false);
          post({ type: "toggleCollapse", cardId: sfCardId, collapsed: sfNext, foldSeq: sfSeq });
        } else if (foldId.indexOf("mon ") === 0) {
          var mfCardId = foldId.slice(4);
          var mfPrev = Boolean(ui.scoreState.fold.mon[mfCardId]);
          var mfNext = !mfPrev;
          ui.scoreState.fold.mon[mfCardId] = mfNext;
          ui.localFold[monFoldKeyForScoreCard(mfCardId)] = mfNext;
          renderIncremental(false);
        }
        return;
      }
      case "unfold": {
        var ufCardId = ds.cardId || ds.id || el.getAttribute("data-id") || "";
        if (ufCardId) {
          var ufPrev = Boolean(ui.scoreState.fold.side[ufCardId]);
          ui.scoreState.fold.side[ufCardId] = false;
          setCardCollapsedInPayload(ui.rawPayload, ufCardId, false);
          var ufSeq = registerOptimisticFold("card:" + ufCardId, "card", ufCardId, false, ufPrev, true);
          renderIncremental(false);
          post({ type: "toggleCollapse", cardId: ufCardId, collapsed: false, foldSeq: ufSeq });
        }
        return;
      }
      case "foldall": {
        toggleFoldAll();
        return;
      }
      case "win": {
        var wh = Number(ds.hours || ds.id || el.getAttribute("data-id") || 8);
        var cleanWin = wh === 3 || wh === 8 || wh === 24 ? wh : 8;
        ui.scoreState.win = cleanWin;
        if (ui.rawPayload) {
          ui.rawPayload.scoreWindowHours = cleanWin;
          if (ui.rawPayload.score) ui.rawPayload.score.windowHours = cleanWin;
        }
        renderIncremental(false);
        post({ type: "setScoreWindowHours", hours: cleanWin });
        return;
      }
      case "idle":
        ui.scoreState.idle = !ui.scoreState.idle;
        renderIncremental(false);
        return;
      case "tab": {
        var tabRaw = ds.id || el.getAttribute("data-id") || "";
        var tabSp = tabRaw.lastIndexOf(" ");
        if (tabSp > 0) {
          var tCard = tabRaw.slice(0, tabSp);
          var tName = tabRaw.slice(tabSp + 1);
          ui.scoreState.tabs[tCard] = ui.scoreState.tabs[tCard] === tName ? null : tName;
          renderIncremental(false);
        }
        return;
      }
      case "expand": {
        var exKey = ds.id || el.getAttribute("data-id") || "";
        if (exKey) {
          if (ui.scoreState.expanded.has(exKey)) ui.scoreState.expanded.delete(exKey);
          else ui.scoreState.expanded.add(exKey);
          renderIncremental(false);
        }
        return;
      }
      case "round": {
        var rndRaw = ds.id || el.getAttribute("data-id") || "";
        var rndSp = rndRaw.lastIndexOf(" ");
        if (rndSp > 0) {
          ui.scoreState.roundSel[rndRaw.slice(0, rndSp)] = Number(rndRaw.slice(rndSp + 1));
          renderIncremental(false);
        }
        return;
      }
      case "note": {
        var nCardId = ds.cardId || ds.id || "";
        if (nCardId) post({ type: "editCardNote", cardId: nCardId });
        return;
      }
      case "gotoc":
      case "goto": {
        unfoldCardAndOpenItem(ds.id || el.getAttribute("data-id") || "", ds);
        return;
      }
      case "focusApproval": {
        if (ds.taskId) {
          unfoldCardAndOpenItem("task:" + ds.taskId, ds);
          post({ type: "openTask", taskId: ds.taskId });
        } else if (ds.sessionKey) {
          unfoldCardAndOpenItem("conv:" + ds.sessionKey, ds);
          post({ type: "openSession", sessionKey: ds.sessionKey });
        } else {
          unfoldCardAndOpenItem(ds.id || el.getAttribute("data-id") || "", ds);
        }
        return;
      }
      case "readc": {
        var rcId = ds.sessionKey || ds.id || el.getAttribute("data-id") || "";
        if (rcId) {
          markRead({ itemKind: "conversation", sessionKey: rcId });
          renderIncremental(false);
        }
        return;
      }
      case "seen": {
        var sWorkKey = ds.id || el.getAttribute("data-id") || "";
        var sTaskId = ds.taskId || "";
        var sItemId = sTaskId ? "task:" + sTaskId : resolveKnownItemId(sWorkKey);
        var sItem = ui.model && ui.model.itemIndex && ui.model.itemIndex[sItemId];
        markRead(sItem || (sTaskId ? { itemKind: "task", itemId: sItemId, taskId: sTaskId } : null));
        renderIncremental(false);
        return;
      }
      case "openConversation":
      case "convFull": {
        var cfSk = ds.sessionKey || ds.id || el.getAttribute("data-id") || "";
        if (cfSk) {
          openConversationView(cfSk);
        }
        return;
      }
      case "openTaskRound": {
        var trId = ds.taskId || ds.roundId || ds.id || "";
        var trWorkId = ds.workId || "";
        if (trId) {
          openTaskRoundView(trId, trWorkId);
        }
        return;
      }
      case "closeRemoteView":
        closeRemoteView();
        return;
      case "loadOlderTurns":
        if (remoteState.activeView && remoteState.activeView.kind === "conversation") {
          requestOlderTurns(remoteState.activeView.sessionKey);
        }
        return;
      case "jumpConvBottom":
        scrollConversationToBottom();
        return;
      case "pickStagedChoice": {
        var stgSk = ds.sessionKey || "";
        var stgKey = ds.stagedKey || stgSk;
        var stgVal = ds.val === "true" ? true : ds.val === "false" ? false : null;
        if (stgKey && stgVal !== null) {
          remoteState.stagedChoices[stgKey] = stgVal;
          savePersistedRemoteState(undefined, undefined, { immediate: true });
          renderRemoteReplyDock();
        }
        return;
      }
      case "reopenFromConversation": {
        var roSk = ds.sessionKey || "";
        var roReplace = ds.replaceIneligible === "1";
        if (roSk) {
          post({
            type: "reopenSession",
            sessionKey: roSk,
            replaceIneligible: roReplace,
          });
          showToast("正在重新打开会话…");
        }
        return;
      }
      case "submitRemoteReply":
        submitCurrentRemoteReply();
        return;
      case "toggleTuckComposer":
        toggleTuckComposer();
        return;
      case "openPhoneCompose":
        openPhoneComposeFromReading();
        return;
      case "cancelRemoteReply": {
        var canRid = ds.replyId || "";
        if (canRid && Remote) {
          startFastCancelRemoteReply(canRid);
        }
        return;
      }
      case "toggleCmdOutput": {
        var cmdItemId = ds.cmdId || "";
        if (cmdItemId) {
          remoteState.expandedCommands[cmdItemId] = !remoteState.expandedCommands[cmdItemId];
          var cmdNode =
            convOverlayEl &&
            convOverlayEl.querySelector('[data-cmd-item-id="' + cssEsc(cmdItemId) + '"]');
          if (cmdNode) {
            var isExp = Boolean(remoteState.expandedCommands[cmdItemId]);
            var outEl = cmdNode.querySelector(".loa-cmd-out");
            var chevEl = cmdNode.querySelector(".loa-cmd-chev");
            if (outEl) outEl.hidden = !isExp;
            if (chevEl) chevEl.textContent = isExp ? "收起" : "展开";
          }
        }
        return;
      }
      case "toggleToolGroup": {
        var tgId = ds.tgId || "";
        if (tgId) {
          remoteState.expandedToolGroups[tgId] = !remoteState.expandedToolGroups[tgId];
          var tgNode =
            convOverlayEl &&
            convOverlayEl.querySelector('[data-tg-id="' + cssEsc(tgId) + '"]');
          if (tgNode) {
            var tgExp = Boolean(remoteState.expandedToolGroups[tgId]);
            var listEl = tgNode.querySelector(".loa-tool-group-list");
            var tgChev = tgNode.querySelector(".loa-cmd-chev");
            if (tgExp && listEl && listEl.children.length === 0) {
              var tgTurnId = tgNode.getAttribute("data-tg-turn") || "";
              var tgStart = Number(tgNode.getAttribute("data-tg-start") || 0);
              var tgCount = Number(tgNode.getAttribute("data-tg-count") || 0);
              var tgSk = remoteState.activeView && remoteState.activeView.sessionKey;
              var tgConv = tgSk && remoteState.conversations[tgSk];
              var tgTurn = tgConv && tgConv.turnsById && tgConv.turnsById[tgTurnId];
              var tgTools = tgTurn && Array.isArray(tgTurn.tools) ? tgTurn.tools.slice(tgStart, tgStart + tgCount) : [];
              if (tgTools.length > 0) {
                listEl.innerHTML = renderToolLinesHtml(tgTools);
              }
            }
            if (listEl) listEl.hidden = !tgExp;
            if (tgChev) tgChev.textContent = tgExp ? "收起" : "展开";
            tgNode.setAttribute("aria-expanded", tgExp ? "true" : "false");
          }
        }
        return;
      }
      case "pickSlashCmd": {
        var pName = ds.cmdName || "";
        var pKind = ds.cmdKind || "ok";
        var pArgsHint = ds.cmdArgsHint || "";
        if (pKind === "pc_only") {
          showToast("该命令需要在电脑上操作", "info");
          return;
        }
        if (pName) {
          insertSlashCommandIntoComposer(pName, pKind === "args" || Boolean(pArgsHint));
        }
        return;
      }
      case "confirmSlashSend": {
        closeModal();
        submitCurrentRemoteReply({ confirmedCommand: true });
        return;
      }
      case "resolveRemoteReply": {
        var resRid = ds.replyId || "";
        if (resRid && Remote) {
          remoteState.resolvedUnconfirmed[resRid] = true;
          delete remoteState.outbox[resRid];
          savePersistedRemoteState(undefined, undefined, { immediate: true });
          post({ type: "remote.submit", operation: Remote.buildResolveReplyOp(resRid) });
          renderRemoteReplyDock();
          showToast("已解除锁定，可重新编辑或发送新回复");
        }
        return;
      }
      case "restoreOutboxText": {
        var rstRid = ds.replyId || "";
        var rstKey = ds.draftKey || "";
        var rstOp = rstRid && remoteState.outbox[rstRid];
        if (rstOp && rstOp.text && rstKey) {
          ui.drafts[rstKey] = rstOp.text;
          savePersistedRemoteState(rstKey, rstOp.text, { immediate: true });
          renderRemoteReplyDock();
          var taRst = convOverlayEl && convOverlayEl.querySelector(".loa-reply-textarea");
          if (taRst) {
            taRst.value = rstOp.text;
            try { taRst.focus({ preventScroll: true }); } catch (_e) {}
            if (isTouchPhoneMode()) syncPhoneComposerHeight(taRst);
          }
          showToast("已放回输入框（不会自动发送）");
        }
        return;
      }
      case "copyOutboxText": {
        var cpRid = ds.replyId || "";
        var cpOp = cpRid && remoteState.outbox[cpRid];
        if (cpOp && cpOp.text) {
          if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
            navigator.clipboard.writeText(cpOp.text).catch(function () {});
          }
          post({ type: "copyText", text: cpOp.text, notice: "已复制原回复文本" });
          showToast("已复制原回复文本");
        }
        return;
      }
      case "retryHostConnection":
        sendHostPing();
        post({ type: "ready" });
        showToast("已发送重连探测");
        return;
      case "rtFull": {
        var rfId = ds.rtId || ds.id || el.getAttribute("data-id") || "";
        var rfItemId = "rt:" + rfId;
        var rfObj = ui.scorePrepared && ui.scorePrepared.rtBy && ui.scorePrepared.rtBy[rfId];
        var rfCached = ui.detailCache[rfItemId];
        if (!rfCached || rfCached.loading || !rfCached.digest) {
          if (!rfCached) ui.detailCache[rfItemId] = { loading: true, kind: "roundtable" };
          post({
            type: "fetchDetail",
            itemKind: "roundtable",
            itemId: rfItemId,
            rtId: rfId,
          });
        }
        openModal({
          kind: "rt_full",
          rtId: rfId,
          itemId: rfItemId,
          title: (rfObj ? rfObj.title : rfId) + " · 圆桌全文",
          bodyHtml: '<div id="loaRtFullBody">' + renderRtFullBodyHtml(rfId, rfItemId) + "</div>",
          footHtml: '<button type="button" class="loa-btn-sm loa-btn-pri" data-act="closeModal">关闭</button>',
        });
        return;
      }
      case "say":
        showToast("预览示例数据（实时模式可用）", "info");
        return;
      case "confirmReopen":
        if (ds.sessionKey) openReopenConfirmModal(ds.sessionKey);
        return;
      case "reopenSession":
        if (ds.sessionKey) openReopenConfirmModal(ds.sessionKey);
        return;
      case "confirmReopenSession": {
        var sk = ui.activeModal && ui.activeModal.sessionKey;
        closeModal();
        if (sk) post({ type: "reopenSession", sessionKey: sk });
        return;
      }
      case "focusConv":
        if (ui.surface === "monitor" && ds.sessionKey) {
          post({ type: "openSession", sessionKey: ds.sessionKey });
        } else {
          post({
            type: "selectMember",
            rowType: ds.sessionKey ? "session" : "pending_terminal",
            sessionKey: ds.sessionKey || "",
            termId: ds.termId || "",
          });
        }
        return;
      case "openSession": {
        var oSk = ds.sessionKey || ds.id || "";
        if (oSk) {
          var oItem = ui.model && ui.model.itemIndex && ui.model.itemIndex["conv:" + oSk];
          if (oItem && oItem.isClosed) {
            openReopenConfirmModal(oSk);
          } else {
            post({ type: "openSession", sessionKey: oSk });
          }
        }
        return;
      }
      case "openTask":
      case "openTaskResult":
        if (ds.taskId) post({ type: "openTask", taskId: ds.taskId });
        return;
      case "openFollowUp": {
        var fuTid = ds.taskId || "";
        if (!fuTid) return;
        if (ui.surface === "sidebar") {
          post({ type: "taskMenu", taskId: fuTid, action: "followup" });
        } else {
          openModal({
            kind: "followup_modal",
            taskId: fuTid,
            title: "追问新一轮",
            bodyHtml:
              '<label class="loa-sr-only" for="loaFuText">追问内容</label>' +
              '<textarea class="loa-field" rows="4" id="loaFuText" autocomplete="off" data-draft-key="modal-fu:' +
              esc(fuTid) +
              '" placeholder="输入新一轮追问指令…">' +
              esc(ui.drafts["modal-fu:" + fuTid] || "") +
              "</textarea>",
            footHtml:
              '<button type="button" class="loa-btn-sm" data-act="closeModal">取消</button>' +
              '<button type="button" class="loa-btn-sm loa-btn-pri" data-act="confirmFollowUpModal">发送追问</button>',
          });
        }
        return;
      }
      case "openTaskMsgModal":
        if (ds.taskId) {
          openTaskMessageModal(ds.taskId, ds.isCommander === "1", "", "");
        }
        return;
      case "confirmTaskMsgModal": {
        if (!ui.activeModal) return;
        var tid = ui.activeModal.taskId;
        var ta = document.getElementById("loaModalMsgText");
        var txt = ta ? ta.value.trim() : "";
        if (!txt) {
          showToast("请输入内容后再投递", "warn");
          return;
        }
        delete ui.drafts["modal-msg:" + tid];
        closeModal();
        if (ui.surface === "monitor") {
          post({ type: "sendTaskMessage", taskId: tid, text: txt });
        } else {
          post({ type: "submitSendToTask", taskId: tid, text: txt });
        }
        showToast("已投递至任务信箱");
        return;
      }
      case "confirmReplaceStage": {
        var d = ui.activeModal && ui.activeModal.data;
        closeModal();
        if (!d) return;
        if (d.handoffTaskId) {
          post({
            type: "dragTaskHandoff",
            taskId: d.handoffTaskId,
            targetKey: d.targetKey,
            text: d.handoffText || "",
            replace: true,
            expectedBatchId: d.existingBatchId,
            expectedRevision: d.existingRevision,
          });
        } else {
          post({
            type: "dragStageTurn",
            sourceKey: d.sourceKey,
            targetKey: d.targetKey,
            replace: true,
            expectedBatchId: d.existingBatchId,
            expectedRevision: d.existingRevision,
          });
        }
        return;
      }
      case "confirmTaskHandoffModal": {
        if (!ui.activeModal) return;
        var hTid = ui.activeModal.taskId;
        var hTgt = ui.activeModal.targetKey;
        var hTa = document.getElementById("loaModalHandoffText");
        var hText = hTa ? hTa.value.trim() : "";
        if (!hText) {
          showToast("交接内容不能为空", "warn");
          return;
        }
        delete ui.drafts["modal-handoff:" + hTid + "->" + hTgt];
        closeModal();
        var ex = ui.model && ui.model.stagedByTarget && ui.model.stagedByTarget[hTgt];
        if (ex && ex.status === "staged" && Array.isArray(ex.items) && ex.items.length > 0) {
          openStageConflictModal({
            handoffTaskId: hTid,
            handoffText: hText,
            targetKey: hTgt,
            existingBatchId: ex.batchId || ex.batch_id,
            existingRevision: ex.revision,
            existingItems: ex.items,
            proposedDesc: "任务交接草稿 (" + hTid + ") → " + hTgt,
          });
          return;
        }
        post({
          type: "dragTaskHandoff",
          taskId: hTid,
          targetKey: hTgt,
          text: hText,
          replace: false,
        });
        return;
      }
      case "copyHandoffDraft": {
        var cTa = document.getElementById("loaModalHandoffText");
        if (cTa && cTa.value) {
          post({ type: "copyText", text: cTa.value, notice: "已复制交接草稿到剪贴板" });
          showToast("已复制交接草稿");
        }
        return;
      }
      case "openHandoffPicker":
        if (ds.itemId) openKeyboardHandoffPicker(ds.itemId);
        return;
      case "execKeyboardRoute": {
        var sId = ds.src;
        var dId = ds.dst;
        closeModal();
        if (ui.model && ui.model.itemIndex && ui.model.itemIndex[sId] && ui.model.itemIndex[dId]) {
          var route = Rules.computeDragRoute(ui.model.itemIndex[sId], ui.model.itemIndex[dId]);
          if (route) executeRoute(sId, route);
        }
        return;
      }
      case "dragStageTurn": {
        var dsSrc = ds.sourceKey || "";
        var dsTgt = ds.targetKey || "";
        if (!dsSrc || !dsTgt) return;
        var tgtConvItem = ui.model && ui.model.itemIndex && ui.model.itemIndex["conv:" + dsTgt];
        if (tgtConvItem && tgtConvItem.isClosed) {
          showToast("目标对话已关闭 · 请先手动恢复原会话", "warn");
          return;
        }
        var existingBatch = ui.model && ui.model.stagedByTarget && ui.model.stagedByTarget[dsTgt];
        if (
          existingBatch &&
          existingBatch.status === "staged" &&
          Array.isArray(existingBatch.items) &&
          existingBatch.items.length > 0
        ) {
          var srcConvItem = ui.model && ui.model.itemIndex && ui.model.itemIndex["conv:" + dsSrc];
          openStageConflictModal({
            sourceKey: dsSrc,
            targetKey: dsTgt,
            existingBatchId: existingBatch.batchId || existingBatch.batch_id,
            existingRevision: existingBatch.revision,
            existingItems: existingBatch.items,
            proposedDesc:
              ((srcConvItem && srcConvItem.title) || dsSrc) +
              " · 最新完整轮 → " +
              ((tgtConvItem && tgtConvItem.title) || dsTgt),
          });
          return;
        }
        post({
          type: "dragStageTurn",
          sourceKey: dsSrc,
          targetKey: dsTgt,
          replace: false,
        });
        return;
      }
      case "openRoundtableCreate":
        openRoundtableCreateModal(ds.cardId || "", null);
        return;
      case "rtSetKind": {
        if (!ui.activeModal || !ui.activeModal.rtDraft) return;
        var nextKind = ds.kind === "derive" ? "derive" : "review";
        ui.activeModal.rtDraft.kind = nextKind;
        var kindSeg = document.getElementById("loaRtKindSeg");
        if (kindSeg) {
          var segBtns = kindSeg.querySelectorAll('[data-act="rtSetKind"]');
          for (var sbi = 0; sbi < segBtns.length; sbi++) {
            segBtns[sbi].classList.toggle("on", segBtns[sbi].getAttribute("data-kind") === nextKind);
          }
        }
        var bgWrap = document.getElementById("loaRtBgWrap");
        if (bgWrap) bgWrap.hidden = nextKind !== "derive";
        var chLbl = document.getElementById("loaRtCharterLbl");
        if (chLbl) chLbl.textContent = nextKind === "derive" ? "问题 / Problem" : "议题 / Charter";
        refreshRoundtableCreateDynamicDom();
        return;
      }
      case "rtAddRow": {
        if (!ui.activeModal || !ui.activeModal.rtDraft) return;
        var rtD = ui.activeModal.rtDraft;
        var nextCli =
          (rtD.roster[rtD.rows.length % Math.max(1, rtD.roster.length)] &&
            rtD.roster[rtD.rows.length % Math.max(1, rtD.roster.length)].canonical) ||
          "codex";
        rtD.rows.push({
          rowId: rtD.nextRowId++,
          kind: "roster",
          to: nextCli,
          session: "",
          search: "",
          pickerOpen: false,
        });
        refreshRoundtableCreateDynamicDom();
        return;
      }
      case "rtRemoveRow": {
        if (!ui.activeModal || !ui.activeModal.rtDraft) return;
        var rmId = Number(ds.rowId);
        if (ui.activeModal.rtDraft.rows.length <= 1) return;
        ui.activeModal.rtDraft.rows = ui.activeModal.rtDraft.rows.filter(function (r) {
          return r.rowId !== rmId;
        });
        refreshRoundtableCreateDynamicDom();
        return;
      }
      case "rtSetRowKind": {
        if (!ui.activeModal || !ui.activeModal.rtDraft) return;
        var rkId = Number(ds.rowId);
        var rkKind = ds.kind === "session" ? "session" : "roster";
        var rkRow = ui.activeModal.rtDraft.rows.find(function (r) { return r.rowId === rkId; });
        if (!rkRow) return;
        rkRow.kind = rkKind;
        rkRow.pickerOpen = rkKind === "session" && !rkRow.session;
        refreshRoundtableCreateDynamicDom();
        return;
      }
      case "rtToggleSessionPicker": {
        if (!ui.activeModal || !ui.activeModal.rtDraft) return;
        var tpId = Number(ds.rowId);
        ui.activeModal.rtDraft.rows.forEach(function (r) {
          r.pickerOpen = r.rowId === tpId ? !r.pickerOpen : false;
        });
        refreshRoundtableCreateDynamicDom();
        return;
      }
      case "rtPickSession": {
        if (!ui.activeModal || !ui.activeModal.rtDraft) return;
        var psId = Number(ds.rowId);
        var psVal = ds.sessVal || "";
        var psRow = ui.activeModal.rtDraft.rows.find(function (r) { return r.rowId === psId; });
        if (!psRow || !psVal) return;
        psRow.session = psVal;
        psRow.pickerOpen = false;
        refreshRoundtableCreateDynamicDom();
        return;
      }
      case "confirmRoundtableCreate": {
        var rTitle = (document.getElementById("loaRtTitle") || {}).value || "";
        var rCharter = (document.getElementById("loaRtCharter") || {}).value || "";
        var rtDraftSubmit = ui.activeModal && ui.activeModal.rtDraft;
        var rKind = rtDraftSubmit && rtDraftSubmit.kind === "derive" ? "derive" : "review";
        var rBackground = (document.getElementById("loaRtBackground") || {}).value || "";
        var rParts = [];
        var seenSess = {};
        var hasNewReviewer = false;
        if (rtDraftSubmit && Array.isArray(rtDraftSubmit.rows)) {
          for (var ri = 0; ri < rtDraftSubmit.rows.length; ri++) {
            var rr = rtDraftSubmit.rows[ri];
            if (rr.kind === "session") {
              if (!rr.session) {
                showToast("第 #" + (ri + 1) + " 位成员尚未选择已有会话", "warn");
                return;
              }
              if (seenSess[rr.session]) {
                showToast("同一已有会话不能重复加入圆桌", "warn");
                return;
              }
              seenSess[rr.session] = true;
              rParts.push({ session: rr.session });
            } else if (rr.to && String(rr.to).trim()) {
              hasNewReviewer = true;
              rParts.push({ to: String(rr.to).trim() });
            }
          }
        } else {
          var rPartsRaw = (document.getElementById("loaRtParts") || {}).value || "";
          rParts = rPartsRaw
            .split(/[,\s]+/)
            .map(function (x) { return x.trim(); })
            .filter(Boolean);
          hasNewReviewer = rParts.length > 0;
        }
        if (!rTitle.trim() || !rCharter.trim() || rParts.length === 0) {
          showToast("请填写圆桌标题、议题和至少一位评审者", "warn");
          return;
        }
        if (rKind === "derive") {
          if (!rBackground.trim()) {
            showToast("推导圆桌需填写背景（第二轮才公开）", "warn");
            return;
          }
          if (!hasNewReviewer) {
            showToast("推导圆桌至少需要一位新开评审者", "warn");
            return;
          }
        }
        var rCardId = (ui.activeModal && ui.activeModal.cardId) || "";
        delete ui.drafts["modal-rt:" + (rCardId || "root")];
        delete ui.drafts["modal-rt-bg:" + (rCardId || "root")];
        var postPayload = {
          type: "createRoundtable",
          cardId: rCardId || undefined,
          title: rTitle.trim(),
          charterText: rCharter.trim(),
          participants: rParts,
        };
        if (rKind === "derive") {
          postPayload.kind = "derive";
          postPayload.backgroundText = rBackground.trim();
        }
        if (rtDraftSubmit) {
          postPayload.maxRounds = Math.max(1, Math.min(10, Number(rtDraftSubmit.maxRounds) || 3));
          if (rKind !== "derive") {
            postPayload.quorumMode = rtDraftSubmit.quorumMode || "majority";
            if (postPayload.quorumMode === "fixed") {
              postPayload.quorumCount = Math.max(1, Number(rtDraftSubmit.quorumCount) || 1);
            }
          }
          if (rtDraftSubmit.freshEachRound) {
            postPayload.freshEachRound = true;
          }
        }
        closeModal();
        post(postPayload);
        return;
      }
      case "confirmRtCommentModal": {
        var cRtId = ui.activeModal && ui.activeModal.rtId;
        var cTxt = (document.getElementById("loaRtCommentText") || {}).value || "";
        closeModal();
        if (cRtId && cTxt.trim()) {
          post({ type: "roundtableComment", rtId: cRtId, text: cTxt.trim() });
        }
        return;
      }
      case "openMonitorDelegate":
        openDelegateModalForMonitor(ds.cardId || "", ds.mode === "commander" ? "commander" : "delegate", null);
        return;
      case "confirmMonitorDelegate": {
        if (!ui.activeModal) return;
        var mdTo = (document.getElementById("loaDelTo") || {}).value || "";
        var mdBrief = (document.getElementById("loaDelBrief") || {}).value || "";
        if (!mdTo.trim() || !mdBrief.trim()) {
          showToast("请选择目标并填写任务说明", "warn");
          return;
        }
        var mdCard = ui.activeModal.cardId || "";
        var mdMode = ui.activeModal.mode || "delegate";
        delete ui.drafts["modal-del:" + (mdCard || "root") + ":" + mdMode];
        closeModal();
        post({
          type: "submitDelegateForm",
          cardId: mdCard,
          mode: mdMode,
          to: mdTo.trim(),
          briefText: mdBrief.trim(),
        });
        return;
      }
      case "openFollowUpModal": {
        var fTid = ds.taskId || "";
        if (!fTid) return;
        openModal({
          kind: "followup_modal",
          taskId: fTid,
          title: "追问新一轮",
          bodyHtml:
            '<label class="loa-sr-only" for="loaFuText">追问内容</label>' +
            '<textarea class="loa-field" rows="4" id="loaFuText" autocomplete="off" data-draft-key="modal-fu:' +
            esc(fTid) +
            '" placeholder="输入新一轮追问指令…">' +
            esc(ui.drafts["modal-fu:" + fTid] || "") +
            "</textarea>",
          footHtml:
            '<button type="button" class="loa-btn-sm" data-act="closeModal">取消</button>' +
            '<button type="button" class="loa-btn-sm loa-btn-pri" data-act="confirmFollowUpModal">发送追问</button>',
        });
        return;
      }
      case "confirmFollowUpModal": {
        var cfTid = ui.activeModal && ui.activeModal.taskId;
        var cfTxt = (document.getElementById("loaFuText") || {}).value || "";
        if (!cfTid || !cfTxt.trim()) {
          showToast("请输入追问内容", "warn");
          return;
        }
        delete ui.drafts["modal-fu:" + cfTid];
        closeModal();
        if (ui.surface === "sidebar") {
          post({ type: "submitFollowUp", taskId: cfTid, briefText: cfTxt.trim() });
        } else {
          post({ type: "sendTaskMessage", taskId: cfTid, text: cfTxt.trim() });
        }
        return;
      }
      case "timelineClick":
        if (ds.taskId) {
          post({ type: "locateTask", taskId: ds.taskId });
          if (ds.itemRef && ui.model && ui.model.itemIndex && ui.model.itemIndex[ds.itemRef]) {
            togglePeek(ds.itemRef);
          }
        } else if (ds.sessionKey) {
          var cId = "conv:" + ds.sessionKey;
          if (ui.model && ui.model.itemIndex && ui.model.itemIndex[cId]) {
            togglePeek(cId);
          }
        }
        return;

      // ---- Direct 1-to-1 TS message forwards (Monitor & Sidebar) ----
      case "toggleFinished": {
        closeMenu();
        var monFinPrev = Boolean(ui.rawPayload && ui.rawPayload.finishedExpanded);
        var monFinNext = !monFinPrev;
        setFinishedExpandedInPayload(ui.rawPayload, "__mon__", monFinNext);
        registerOptimisticFold("finished:__mon__", "finished", "__mon__", monFinNext, monFinPrev, false);
        renderIncremental(false);
        post({ type: "toggleFinished" });
        return;
      }
      case "toggleCompact":
        closeMenu();
        post({ type: "toggleCompact" });
        return;
      case "toggleTreeNode": {
        var tnKey = ds.nodeKey || "";
        if (tnKey) {
          var tnCur = getTreeNodeExpandedInPayload(ui.rawPayload, tnKey);
          if (tnCur === null) tnCur = true;
          var tnNext = !tnCur;
          registerOptimisticFold("tree:" + tnKey, "tree", tnKey, tnNext, tnCur, false);
          applyPendingFoldsToPayload(ui.rawPayload);
          renderIncremental(false);
        }
        post({
          type: "toggleTreeNode",
          nodeKey: tnKey,
          taskId: ds.taskId || "",
        });
        return;
      }
      case "toggleFinishedTasks": {
        var ftKey = ds.nodeKey || "";
        if (ftKey) {
          var ftCur = getFinishedExpandedInPayload(ui.rawPayload, ftKey);
          var ftPrev = Boolean(ftCur);
          var ftNext = !ftPrev;
          setFinishedExpandedInPayload(ui.rawPayload, ftKey, ftNext);
          registerOptimisticFold("finished:" + ftKey, "finished", ftKey, ftNext, ftPrev, false);
          renderIncremental(false);
        }
        post({
          type: "toggleFinishedTasks",
          cardId: ds.cardId || "",
          nodeKey: ftKey,
        });
        return;
      }
      case "toggleWorkRounds":
        post({ type: "toggleWorkRounds", workId: ds.workId || "", taskId: ds.taskId || "" });
        return;
      case "viewRoundResult":
        post({ type: "viewRoundResult", roundId: ds.roundId || "", workId: ds.workId || "" });
        return;
      case "setTimelineWindow": {
        var wHours = Number(ds.hours || 6);
        if (ui.style === "score" && (wHours === 3 || wHours === 8 || wHours === 24)) {
          ui.scoreState.win = wHours;
          renderIncremental(false);
        }
        post({ type: "setTimelineWindow", hours: wHours });
        return;
      }
      case "setTimelineStyle":
        post({ type: "setTimelineStyle", style: ds.style || "color" });
        return;
      case "setTimelineUnit":
        post({ type: "setTimelineUnit", unit: ds.unit || "wpm" });
        return;
      case "toggleQuotaCollapsed": {
        if (ui.rawPayload && ui.rawPayload.quota) {
          var qPrev = Boolean(ui.rawPayload.quota.collapsed);
          var qNext = !qPrev;
          ui.rawPayload.quota.collapsed = qNext;
          registerOptimisticFold("quota", "quota", "quota", qNext, qPrev, false);
          renderIncremental(false);
        }
        post({ type: "toggleQuotaCollapsed" });
        return;
      }
      case "refreshUsage":
        closeMenu();
        post({ type: "refreshUsage" });
        return;
      case "openSettings":
        closeMenu();
        post({
          type: "openSettings",
          deepLink: ds.section ? { section: ds.section } : undefined,
        });
        return;
      case "openTaskPermissions":
        post({ type: "openTaskPermissions", taskId: ds.taskId || "" });
        return;
      case "openMonitor":
        closeMenu();
        post({ type: "openMonitor" });
        return;
      case "openSidebar":
        closeMenu();
        post({ type: "openSidebar" });
        return;
      case "togglePause":
        closeMenu();
        post({ type: "togglePause" });
        return;
      case "createCard":
        closeMenu();
        post({ type: "createCard" });
        return;
      case "toggleCollapse": {
        var tcCardId = ds.cardId || "";
        var tcNext = ds.collapsed !== "true";
        setCardCollapsedInPayload(ui.rawPayload, tcCardId, tcNext);
        if (ui.scoreState && ui.scoreState.fold && ui.scoreState.fold.side) {
          ui.scoreState.fold.side[tcCardId] = tcNext;
        }
        var tcSeq = registerOptimisticFold("card:" + tcCardId, "card", tcCardId, tcNext, !tcNext, true);
        renderIncremental(false);
        post({
          type: "toggleCollapse",
          cardId: tcCardId,
          collapsed: tcNext,
          foldSeq: tcSeq,
        });
        return;
      }
      case "addToCard":
        post({ type: "addToCard", cardId: ds.cardId || "" });
        return;
      case "addExistingToCard":
        post({ type: "addExistingToCard", cardId: ds.cardId || "" });
        return;
      case "newTerminalInCard":
        post({
          type: "newTerminalInCard",
          cardId: ds.cardId || "",
          cli: ds.cli || undefined,
        });
        return;
      case "launchNewCli":
        post({ type: "launchNewCli", cli: ds.cli || "" });
        return;
      case "cardMenu":
        post({
          type: "cardMenu",
          cardId: ds.cardId || "",
          action: ds.action || undefined,
        });
        return;
      case "openRouteMap":
        closeMenu();
        post({
          type: "openRouteMap",
          cardId: ds.cardId || ds.id || "",
        });
        return;
      case "editCardNote":
        post({ type: "editCardNote", cardId: ds.cardId || "" });
        return;
      case "editSessionNote":
        post({ type: "editSessionNote", sessionKey: ds.sessionKey || "" });
        return;
      case "rowMenu":
        post({
          type: "rowMenu",
          cardId: ds.cardId || "",
          memberKey: ds.memberKey || "",
          action: ds.action || undefined,
        });
        return;
      case "taskMenu":
        post({
          type: "taskMenu",
          taskId: ds.taskId || "",
          action: ds.action || undefined,
        });
        return;
      case "openMember": {
        var omKey = ds.memberKey || ds.sessionKey || ds.id || "";
        if (ui.surface === "monitor") {
          var omSk = ds.sessionKey || omKey;
          var omItem = ui.model && ui.model.itemIndex && ui.model.itemIndex["conv:" + omSk];
          if (omItem && omItem.isClosed) {
            openReopenConfirmModal(omSk);
          } else if (omSk) {
            post({ type: "openSession", sessionKey: omSk });
          }
        } else {
          post({ type: "openMember", memberKey: omKey });
        }
        return;
      }
      case "locateTerminal":
        post({ type: "locateTerminal", sessionKey: ds.sessionKey || "" });
        return;
      case "sendFromSource":
        post({ type: "sendFromSource", sessionKey: ds.sessionKey || "" });
        return;
      case "quickSendMain":
        post({
          type: "quickSendMain",
          cardId: ds.cardId || "",
          sessionKey: ds.sessionKey || "",
          targetKey: ds.targetKey || "",
        });
        return;
      case "toggleQuickSendPicker":
        post({
          type: "toggleQuickSendPicker",
          cardId: ds.cardId || "",
          sessionKey: ds.sessionKey || "",
        });
        return;
      case "closeQuickSendPicker":
        post({ type: "closeQuickSendPicker" });
        return;
      case "quickSendPickTarget":
        post({
          type: "quickSendPickTarget",
          cardId: ds.cardId || "",
          sessionKey: ds.sessionKey || "",
          targetKey: ds.targetKey || "",
        });
        return;
      case "quickSendPinTarget":
        post({
          type: "quickSendPinTarget",
          cardId: ds.cardId || "",
          sessionKey: ds.sessionKey || "",
          targetKey: ds.targetKey || "",
        });
        return;
      case "quickSendChooseContent":
        post({
          type: "quickSendChooseContent",
          sessionKey: ds.sessionKey || "",
          targetKey: ds.targetKey || "",
        });
        return;
      case "quickSendUndo":
        post({ type: "quickSendUndo" });
        return;
      case "quickSendView":
        post({ type: "quickSendView" });
        return;
      case "quickSendCopyClosed":
        post({ type: "quickSendCopyClosed" });
        return;
      case "quickSendJumpTarget":
        post({ type: "quickSendJumpTarget", targetKey: ds.targetKey || "" });
        return;
      case "quickSendDismissFeedback":
        post({ type: "quickSendDismissFeedback" });
        return;
      case "previewItem":
        post({
          type: "previewItem",
          batchId: ds.batchId || "",
          targetKey: ds.targetKey || "",
          itemId: ds.itemId || "",
        });
        return;
      case "editItem":
        post({
          type: "editItem",
          batchId: ds.batchId || "",
          targetKey: ds.targetKey || "",
          itemId: ds.itemId || "",
        });
        return;
      case "unstageItem":
        post({
          type: "unstageItem",
          batchId: ds.batchId || "",
          targetKey: ds.targetKey || "",
          revision: Number(ds.revision || 0),
          itemId: ds.itemId || "",
        });
        return;
      case "goToTarget":
        post({ type: "goToTarget", targetKey: ds.targetKey || "" });
        return;
      case "reconfirmBatch":
        post({
          type: "reconfirmBatch",
          targetKey: ds.targetKey || "",
          batchId: ds.batchId || "",
          revision: Number(ds.revision || 0),
        });
        return;
      case "unstageBatch":
        post({
          type: "unstageBatch",
          targetKey: ds.targetKey || "",
          batchId: ds.batchId || "",
          revision: Number(ds.revision || 0),
        });
        return;
      case "viewReceipt":
        post({ type: "viewReceipt", batchId: ds.batchId || "" });
        return;
      case "copyReceipt":
        post({ type: "copyReceipt", batchId: ds.batchId || "" });
        return;
      case "reverifyReceipt":
        post({ type: "reverifyReceipt", batchId: ds.batchId || "" });
        return;
      case "dismissReceipt":
        post({ type: "dismissReceipt", batchId: ds.batchId || "" });
        return;
      case "roundtableSectionToggle": {
        if (ui.rawPayload) {
          var rtsPrev = Boolean(ui.rawPayload.roundtablesCollapsed);
          var rtsNext = !rtsPrev;
          ui.rawPayload.roundtablesCollapsed = rtsNext;
          registerOptimisticFold("rtsec", "rtsec", "rtsec", rtsNext, rtsPrev, false);
          renderIncremental(false);
        }
        post({ type: "roundtableSectionToggle" });
        return;
      }
      case "roundtableGroupToggle": {
        var rgCardId = ds.cardId || "";
        var rgCurExp = ds.expanded === "true";
        var rgNextExp = !rgCurExp;
        if (ui.rawPayload) {
          if (!ui.rawPayload.roundtableUi) ui.rawPayload.roundtableUi = {};
          if (!ui.rawPayload.roundtableUi.groupExpanded) ui.rawPayload.roundtableUi.groupExpanded = {};
          ui.rawPayload.roundtableUi.groupExpanded[rgCardId] = rgNextExp;
          if (ui.rawPayload.score) {
            if (!ui.rawPayload.score.roundtableUi) ui.rawPayload.score.roundtableUi = {};
            if (!ui.rawPayload.score.roundtableUi.groupExpanded) ui.rawPayload.score.roundtableUi.groupExpanded = {};
            ui.rawPayload.score.roundtableUi.groupExpanded[rgCardId] = rgNextExp;
          }
          registerOptimisticFold("rtgroup:" + rgCardId, "rtgroup", rgCardId, rgNextExp, rgCurExp, false);
          renderIncremental(false);
        }
        post({
          type: "roundtableGroupToggle",
          cardId: rgCardId,
          currentExpanded: rgCurExp,
        });
        return;
      }
      case "roundtableToggle":
        post({ type: "roundtableToggle", rtId: ds.rtId || "" });
        return;
      case "roundtableTab":
        post({ type: "roundtableTab", rtId: ds.rtId || "", tab: ds.tab || "discussion" });
        return;
      case "roundtableSelectParticipant":
        post({
          type: "roundtableSelectParticipant",
          rtId: ds.rtId || "",
          participant: ds.participant || "",
        });
        return;
      case "roundtableCopyCmd":
        post({ type: "roundtableCopyCmd", cmd: ds.cmd || "" });
        showToast("已复制续跑命令");
        return;
      case "roundtableStop":
        post({ type: "roundtableStop", rtId: ds.rtId || "" });
        return;
      case "roundtableExtend":
        post({ type: "roundtableExtend", rtId: ds.rtId || "" });
        return;
      case "roundtableComment":
        post({ type: "roundtableComment", rtId: ds.rtId || "" });
        return;
      case "roundtableDetach":
        post({
          type: "roundtableDetach",
          rtId: ds.rtId || "",
          participant: ds.participant || "",
          taskId: ds.taskId || "",
        });
        return;
      case "openDelegateForm":
        if (ui.surface === "monitor") {
          openDelegateModalForMonitor(
            ds.cardId || "",
            ds.mode === "commander" ? "commander" : "delegate",
            null
          );
        } else {
          post({
            type: "openDelegateForm",
            cardId: ds.cardId || "",
            mode: ds.mode === "commander" ? "commander" : "delegate",
          });
        }
        return;
      case "closeDelegateForm":
        post({ type: "closeDelegateForm" });
        return;
      case "pickDelegateFile":
        post({ type: "pickDelegateFile" });
        return;
      case "clearDelegateFile":
        post({ type: "clearDelegateFile" });
        return;
      case "refreshDelegateRoster":
        post({ type: "refreshDelegateRoster" });
        return;
      case "submitDelegateForm": {
        var sc = ds.cardId || "";
        var sb = ui.drafts["delegate:brief:" + sc];
        var sw = ui.drafts["delegate:cwd:" + sc];
        var toSel = rootEl && rootEl.querySelector('[data-focus-key="delegate:to:' + cssEsc(sc) + '"]');
        var resSel = rootEl && rootEl.querySelector('[data-focus-key="delegate:resume:' + cssEsc(sc) + '"]');
        post({
          type: "submitDelegateForm",
          cardId: sc,
          to: toSel ? toSel.value : undefined,
          briefText: sb,
          cwd: sw,
          resumeValue: resSel ? resSel.value : undefined,
        });
        return;
      }
      case "closeFollowUpBox":
        post({ type: "closeFollowUpBox" });
        return;
      case "submitFollowUp": {
        var ft = ds.taskId || "";
        post({
          type: "submitFollowUp",
          taskId: ft,
          briefText: ui.drafts["followup:" + ft],
        });
        return;
      }
      case "openSendToTask":
        if (ui.surface === "monitor") {
          var otId = ds.taskId || "";
          if (otId) openTaskMessageModal(otId, false, "", "");
        } else {
          post({ type: "openSendToTask", taskId: ds.taskId || "" });
        }
        return;
      case "closeSendToTaskBox":
        post({ type: "closeSendToTaskBox" });
        return;
      case "submitSendToTask": {
        var stid = ds.taskId || "";
        post({
          type: "submitSendToTask",
          taskId: stid,
          text: ui.drafts["sendtotask:" + stid],
        });
        return;
      }
      case "restartExtensionHost":
        post({ type: "restartExtensionHost" });
        return;
      case "openExtensionsView":
        post({ type: "openExtensionsView" });
        return;
      case "runDoctor":
        closeMenu();
        post({ type: "runDoctor" });
        return;
      case "applyHooks":
        post({ type: "applyHooks" });
        return;
      case "installSkills":
        post({ type: "installSkills" });
        return;
      case "openPythonSettings":
        post({ type: "openPythonSettings" });
        return;
    }
  }

  // ==================== LoA Remote Conversation View, Reply Composer, Touch & Heartbeat ====================

  var REMOTE_STORAGE_KEY = "loa.remote.v1";
  var remoteState = {
    online: boot.remote && typeof boot.remote.online === "boolean" ? boot.remote.online : true,
    liveSynced: boot.remote && typeof boot.remote.live_synced === "boolean" ? boot.remote.live_synced : true,
    machine_id: (boot.remote && boot.remote.machine_id) || "",
    store_id: (boot.remote && boot.remote.store_id) || "",
    built_at: (boot.remote && boot.remote.built_at) || null,
    stale: Boolean(boot.remote && boot.remote.stale),
    stateStale: Boolean(boot.remote && boot.remote.state_stale),
    stateStaleReason: (boot.remote && boot.remote.state_stale_reason) || null,
    sessions: (boot.remote && boot.remote.sessions) || {},
    task_rounds: (boot.remote && boot.remote.task_rounds) || {},
    conversations: {},
    receipts: { byId: {}, latestByTarget: {} },
    outbox: {},
    resolvedUnconfirmed: {},
    stagedChoices: {},
    activeView: null, // null | { kind: "conversation", sessionKey } | { kind: "task_round", roundId, workId }
    pendingReads: {},
    readSeq: 0,
    hasNewBelow: false,
    validationError: "",
    pushedHistory: false,
    openingBySession: {}, // { [sessionKey]: { startedAtMs, timer } }
    quota: null,
    commandsBySession: {},
    expandedCommands: {},
    expandedToolGroups: {},
    cancellingByReplyId: {},
    slashMenu: { open: false, items: [], activeIdx: 0, query: "" },
    convListRebuildCount: 0,
  };

  var OPEN_SESSION_GRACE_MS = 60000;

  function isSessionOpeningPending(sessionKey) {
    if (!sessionKey) return false;
    var rec = remoteState.openingBySession[sessionKey];
    if (!rec) return false;
    if (Date.now() - rec.startedAtMs >= OPEN_SESSION_GRACE_MS) {
      clearSessionOpening(sessionKey);
      return false;
    }
    return true;
  }

  function clearSessionOpening(sessionKey) {
    var rec = remoteState.openingBySession[sessionKey];
    if (!rec) return;
    if (rec.timer) clearTimeout(rec.timer);
    delete remoteState.openingBySession[sessionKey];
  }

  function markSessionOpening(sessionKey, startedAtMs) {
    if (!sessionKey) return;
    clearSessionOpening(sessionKey);
    var startMs = typeof startedAtMs === "number" && Number.isFinite(startedAtMs) ? startedAtMs : Date.now();
    var remaining = Math.max(100, OPEN_SESSION_GRACE_MS - Math.max(0, Date.now() - startMs));
    var timer = setTimeout(function () {
      clearSessionOpening(sessionKey);
      if (
        remoteState.activeView &&
        remoteState.activeView.kind === "conversation" &&
        remoteState.activeView.sessionKey === sessionKey
      ) {
        renderActiveRemoteView();
      }
    }, remaining);
    remoteState.openingBySession[sessionKey] = { startedAtMs: startMs, timer: timer };
    if (
      remoteState.activeView &&
      remoteState.activeView.kind === "conversation" &&
      remoteState.activeView.sessionKey === sessionKey
    ) {
      renderActiveRemoteView();
    }
  }

  function clearSessionOpeningIfReady(sessionKey, sLive) {
    if (!sessionKey || !remoteState.openingBySession[sessionKey] || !sLive || !sLive.reply) return;
    var av = sLive.reply.availability;
    var rawR = Array.isArray(sLive.reply.reasons) ? sLive.reply.reasons : [];
    var onlyStaged =
      av === "held" &&
      Boolean(sLive.reply.channel) &&
      rawR.length > 0 &&
      rawR.every(function (r) { return r === "staged_context_pending"; });
    if (av === "ready" || av === "after_turn" || onlyStaged) {
      clearSessionOpening(sessionKey);
    }
  }

  // ---- Document Scroll Lock & Directional Touch Guard (Phone PWA Sheet & Modals) ----

  var docScrollLock = { active: false, savedY: 0 };

  function isWebPwaPage() {
    return Boolean(document.body && document.body.classList.contains("loa-web-pwa"));
  }

  function syncDocumentScrollLock() {
    if (!isWebPwaPage() || !document.body || !document.documentElement) return;
    var sheetOpen = Boolean(convOverlayEl && !convOverlayEl.hidden && remoteState.activeView);
    var modalOpen = Boolean(modalBackdropEl && !modalBackdropEl.hidden);
    var shouldLock = sheetOpen || modalOpen;
    if (shouldLock && !docScrollLock.active) {
      docScrollLock.savedY = window.scrollY || document.documentElement.scrollTop || 0;
      docScrollLock.active = true;
      document.documentElement.classList.add("loa-scroll-locked");
      document.body.classList.add("loa-scroll-locked");
      document.body.style.top = -docScrollLock.savedY + "px";
      syncVisualViewportImmediate();
    } else if (!shouldLock && docScrollLock.active) {
      var restoreY = docScrollLock.savedY;
      docScrollLock.active = false;
      document.documentElement.classList.remove("loa-scroll-locked");
      document.body.classList.remove("loa-scroll-locked");
      document.body.style.top = "";
      try {
        window.scrollTo({ top: restoreY, left: 0, behavior: "instant" });
      } catch (_e) {
        window.scrollTo(0, restoreY);
      }
    }
  }

  function findVerticalScroller(target, boundary) {
    var el = target && target.nodeType === 1 ? target : target && target.parentElement;
    while (el && el !== boundary && el !== document.body && el !== document.documentElement) {
      if (
        el.classList &&
        (el.classList.contains("loa-reply-textarea") ||
          el.classList.contains("loa-conv-scroll") ||
          el.classList.contains("loa-slash-menu") ||
          el.classList.contains("loa-cmd-out") ||
          el.classList.contains("loa-receipt-kept") ||
          el.classList.contains("loa-modal-body") ||
          el.classList.contains("loa-modal"))
      ) {
        return el;
      }
      try {
        var oy = getComputedStyle(el).overflowY;
        if ((oy === "auto" || oy === "scroll") && el.scrollHeight > el.clientHeight + 1) {
          return el;
        }
      } catch (_e) {}
      el = el.parentElement;
    }
    return null;
  }

  function canScrollBy(el, stepY) {
    var room = el.scrollHeight - el.clientHeight;
    return room > 1 && !(stepY > 0 && el.scrollTop <= 0) && !(stepY < 0 && el.scrollTop >= room - 1);
  }

  function findHorizontalScroller(target, boundary) {
    var el = target && target.nodeType === 1 ? target : target && target.parentElement;
    while (el && el !== boundary && el !== document.body && el !== document.documentElement) {
      if (
        el.classList &&
        (el.classList.contains("loa-md-tablewrap") ||
          el.classList.contains("loa-md-pre") ||
          el.classList.contains("loa-md-math-block") ||
          (el.classList.contains("loa-md-math") && el.classList.contains("is-env")))
      ) {
        if (el.scrollWidth > el.clientWidth + 1) return el;
      }
      try {
        var ox = getComputedStyle(el).overflowX;
        if ((ox === "auto" || ox === "scroll") && el.scrollWidth > el.clientWidth + 1) {
          return el;
        }
      } catch (_e) {}
      el = el.parentElement;
    }
    return null;
  }

  function installOverlayTouchGuard(overlayEl, opts) {
    if (!overlayEl || overlayEl._loaTouchGuardInstalled) return;
    overlayEl._loaTouchGuardInstalled = true;
    var allowEdgeSwipeBack = Boolean(opts && opts.allowEdgeSwipeBack);
    var g = null;

    overlayEl.addEventListener(
      "touchstart",
      function (ev) {
        if (!ev.touches || ev.touches.length !== 1) {
          g = null;
          return;
        }
        var t = ev.touches[0];
        var vSc = findVerticalScroller(ev.target, overlayEl);
        var hSc = findHorizontalScroller(ev.target, overlayEl);
        g = {
          x0: t.clientX,
          y0: t.clientY,
          lastX: t.clientX,
          lastY: t.clientY,
          t0: Date.now(),
          vSc: vSc,
          hSc: hSc,
          isTextarea: Boolean(vSc && vSc.classList && vSc.classList.contains("loa-reply-textarea")),
          edgeSwipe: allowEdgeSwipeBack && t.clientX <= 30,
          edgeClaimed: false,
        };
      },
      { capture: true, passive: true }
    );

    overlayEl.addEventListener(
      "touchmove",
      function (ev) {
        if (!g || !ev.touches || ev.touches.length !== 1) return;
        var t = ev.touches[0];
        var dx = t.clientX - g.x0;
        var dy = t.clientY - g.y0;
        var stepX = t.clientX - g.lastX;
        var stepY = t.clientY - g.lastY;
        g.lastX = t.clientX;
        g.lastY = t.clientY;

        // Left-edge swipe-back wins over horizontal scrollers (tables, display math, code) and works in every state.
        if (g.edgeSwipe) {
          if (!g.edgeClaimed && Math.abs(dy) > 48 && Math.abs(dy) > dx) {
            g.edgeSwipe = false;
          } else if (g.edgeClaimed || (dx > 6 && dx > Math.abs(dy) * 1.1)) {
            g.edgeClaimed = true;
            if (ev.cancelable) ev.preventDefault();
            ev.stopPropagation();
            return;
          }
        }

        // Reply textarea: stop touchmove when empty/short or pushing past scroll ends, while keeping long-draft scroll intact.
        if (g.isTextarea && g.vSc) {
          var ta = g.vSc;
          var hasSelection =
            typeof ta.selectionStart === "number" &&
            typeof ta.selectionEnd === "number" &&
            ta.selectionStart !== ta.selectionEnd;
          var canScrollTa = ta.scrollHeight > ta.clientHeight + 1;
          if (!canScrollTa) {
            if (!hasSelection && ev.cancelable) ev.preventDefault();
            return;
          }
          var taAtTop = ta.scrollTop <= 0;
          var taAtBottom = ta.scrollTop + ta.clientHeight >= ta.scrollHeight - 1;
          if ((taAtTop && stepY > 0) || (taAtBottom && stepY < 0)) {
            if (ev.cancelable) ev.preventDefault();
          }
          return;
        }

        // Horizontal scroller (wide tables, code blocks, display formulas) when not an edge swipe.
        if (g.hSc && Math.abs(dx) > Math.abs(dy)) {
          var h = g.hSc;
          var hAtLeft = h.scrollLeft <= 0;
          var hAtRight = h.scrollLeft + h.clientWidth >= h.scrollWidth - 1;
          if ((hAtLeft && stepX > 0) || (hAtRight && stepX < 0)) {
            if (ev.cancelable) ev.preventDefault();
          }
          return;
        }

        // Any non-scrolling region (header, dock padding, modal chrome) or scroller at its vertical ends.
        // A box inside the conversation (expanded tool calls, command output) hands the swipe on to the one around it.
        var sc = g.vSc;
        while (sc && !canScrollBy(sc, stepY)) sc = findVerticalScroller(sc.parentElement, overlayEl);
        if (!sc && ev.cancelable) ev.preventDefault();
      },
      { capture: true, passive: false }
    );

    overlayEl.addEventListener(
      "touchend",
      function (ev) {
        if (!g) return;
        var cur = g;
        g = null;
        if (!cur.edgeSwipe || !ev.changedTouches || !ev.changedTouches.length) return;
        var t = ev.changedTouches[0];
        var dx = t.clientX - cur.x0;
        var dy = Math.abs(t.clientY - cur.y0);
        var dt = Date.now() - cur.t0;
        if ((dx >= 64 && dx > dy * 1.5) || (dx >= 40 && dt < 260 && dx > dy * 1.5)) {
          if (document.activeElement && overlayEl.contains(document.activeElement) && typeof document.activeElement.blur === "function") {
            try {
              document.activeElement.blur();
            } catch (_e) {}
          }
          closeRemoteView();
        }
      },
      { capture: true, passive: true }
    );

    overlayEl.addEventListener(
      "touchcancel",
      function () {
        g = null;
      },
      { capture: true, passive: true }
    );
  }

  if (modalBackdropEl) {
    installOverlayTouchGuard(modalBackdropEl, { allowEdgeSwipeBack: false });
    if (typeof MutationObserver === "function") {
      var modalLockObs = new MutationObserver(function () {
        syncDocumentScrollLock();
      });
      modalLockObs.observe(modalBackdropEl, { attributes: true, attributeFilter: ["hidden"] });
    }
  }

  var hostWatchdog = {
    intervalMs: Number(boot.hostHeartbeatMs) > 0 ? Number(boot.hostHeartbeatMs) : 0,
    hostId: boot.hostId || "",
    lastBeatMs: Date.now(),
    probeSentAt: 0,
    pingSeq: 0,
    disconnected: false,
    timer: null,
  };

  var draftSyncTimer = null;
  var pendingDraftSync = null;
  var persistRemoteTimer = null;
  var persistRemoteDirty = false;
  var PERSIST_REMOTE_DEBOUNCE_MS = 300;
  var FINISHED_RECEIPT_STATES = {
    confirmed: true,
    cancelled: true,
    expired: true,
    rejected: true,
  };

  function isFinishedOutboxEntry(replyId) {
    if (!replyId) return false;
    var rcpt = remoteState.receipts && remoteState.receipts.byId ? remoteState.receipts.byId[replyId] : null;
    if (!rcpt || !rcpt.state) return false;
    if (FINISHED_RECEIPT_STATES[rcpt.state]) return true;
    if (rcpt.state === "unconfirmed" && (rcpt.resolved_at || remoteState.resolvedUnconfirmed[replyId])) return true;
    return false;
  }

  function buildPersistedOutbox() {
    var out = {};
    var ks = Object.keys(remoteState.outbox || {});
    for (var i = 0; i < ks.length; i++) {
      var rid = ks[i];
      var op = remoteState.outbox[rid];
      if (!op || typeof op !== "object") continue;
      if (isFinishedOutboxEntry(rid)) continue;
      out[rid] = op;
    }
    return out;
  }

  function loadPersistedRemoteState() {
    var sources = [];
    try {
      var st = vscodeApi && typeof vscodeApi.getState === "function" ? vscodeApi.getState() : null;
      if (st && typeof st === "object") sources.push(st);
    } catch (_e) {}
    try {
      if (typeof window.localStorage !== "undefined") {
        var raw = window.localStorage.getItem(REMOTE_STORAGE_KEY);
        if (raw) {
          var parsed = JSON.parse(raw);
          if (parsed && typeof parsed === "object") sources.push(parsed);
        }
      }
    } catch (_e) {}
    if (boot && boot.persistedDrafts && typeof boot.persistedDrafts === "object") {
      sources.unshift({ drafts: boot.persistedDrafts });
    }
    for (var i = 0; i < sources.length; i++) {
      var s = sources[i];
      if (s.drafts && typeof s.drafts === "object") {
        var dks = Object.keys(s.drafts);
        for (var j = 0; j < dks.length; j++) {
          if (typeof s.drafts[dks[j]] === "string") {
            ui.drafts[dks[j]] = s.drafts[dks[j]];
          }
        }
      }
      if (s.outbox && typeof s.outbox === "object") {
        Object.assign(remoteState.outbox, s.outbox);
      }
      if (s.stagedChoices && typeof s.stagedChoices === "object") {
        Object.assign(remoteState.stagedChoices, s.stagedChoices);
      }
      if (s.resolvedUnconfirmed && typeof s.resolvedUnconfirmed === "object") {
        Object.assign(remoteState.resolvedUnconfirmed, s.resolvedUnconfirmed);
      }
    }
  }

  function writePersistedRemoteStateNow() {
    persistRemoteDirty = false;
    if (persistRemoteTimer) {
      clearTimeout(persistRemoteTimer);
      persistRemoteTimer = null;
    }
    var payload = {
      drafts: ui.drafts,
      outbox: buildPersistedOutbox(),
      stagedChoices: remoteState.stagedChoices,
      resolvedUnconfirmed: remoteState.resolvedUnconfirmed,
    };
    try {
      if (vscodeApi && typeof vscodeApi.setState === "function") {
        vscodeApi.setState(payload);
      }
    } catch (_e) {}
    try {
      if (typeof window.localStorage !== "undefined") {
        window.localStorage.setItem(REMOTE_STORAGE_KEY, JSON.stringify(payload));
      }
    } catch (_e) {}
  }

  function flushPersistedRemoteState() {
    if (persistRemoteTimer || persistRemoteDirty) {
      writePersistedRemoteStateNow();
    }
    if (draftSyncTimer && pendingDraftSync) {
      clearTimeout(draftSyncTimer);
      draftSyncTimer = null;
      var syncObj = pendingDraftSync;
      pendingDraftSync = null;
      post({ type: "saveRemoteDraft", key: syncObj.key, text: syncObj.text });
    }
  }

  function savePersistedRemoteState(changedDraftKey, changedDraftText, opts) {
    var immediate = Boolean(opts && opts.immediate);
    persistRemoteDirty = true;
    if (immediate) {
      writePersistedRemoteStateNow();
    } else {
      if (persistRemoteTimer) clearTimeout(persistRemoteTimer);
      persistRemoteTimer = setTimeout(function () {
        persistRemoteTimer = null;
        if (persistRemoteDirty) {
          writePersistedRemoteStateNow();
        }
      }, PERSIST_REMOTE_DEBOUNCE_MS);
    }
    if (typeof changedDraftKey === "string") {
      clearTimeout(draftSyncTimer);
      draftSyncTimer = null;
      var k = changedDraftKey;
      var v = String(changedDraftText == null ? "" : changedDraftText);
      if (immediate) {
        pendingDraftSync = null;
        post({ type: "saveRemoteDraft", key: k, text: v });
      } else {
        pendingDraftSync = { key: k, text: v };
        draftSyncTimer = setTimeout(function () {
          draftSyncTimer = null;
          pendingDraftSync = null;
          post({ type: "saveRemoteDraft", key: k, text: v });
        }, PERSIST_REMOTE_DEBOUNCE_MS);
      }
    }
  }

  function isTouchPhoneMode() {
    if (document.body && document.body.classList.contains("loa-phone")) return true;
    try {
      if (typeof window.matchMedia === "function" && window.matchMedia("(pointer: coarse)").matches) {
        return true;
      }
    } catch (_e) {}
    return false;
  }

  function isPhoneConversationCoveringScreen() {
    return Boolean(
      isTouchPhoneMode() &&
        convOverlayEl &&
        !convOverlayEl.hidden &&
        remoteState.activeView
    );
  }

  function staleTitle() { return remoteState.stateStale ? "状态读取失败，当前显示旧快照" : "画面可能不是最新"; }
  function applyStateStale(src) {
    if (!src || !("state_stale" in src)) return false;
    var next = Boolean(src.state_stale);
    var changed = next !== remoteState.stateStale;
    remoteState.stateStale = next;
    remoteState.stateStaleReason = next ? (src.state_stale_reason || null) : null;
    return changed;
  }

  function renderHostBanner() {
    if (!hostBannerEl) return;
    var parts = [];
    if (hostWatchdog.disconnected) {
      parts.push(
        '<div class="loa-host-banner is-bad" data-section="host-disconnected" role="alert">' +
          '<span class="loa-host-banner-title">监视窗暂时断开了连接</span>' +
          '<span class="loa-host-banner-sub">画面已停止更新，请点击重试连接，或关闭后重新打开监视窗。</span>' +
          '<span class="loa-host-banner-acts">' +
            '<button type="button" class="loa-reply-action-btn" data-act="retryHostConnection">重试连接</button>' +
          "</span></div>"
      );
    } else if (!remoteState.online) {
      var offAge = formatSnapshotAgeText(remoteState.built_at);
      parts.push(
        '<div class="loa-host-banner is-offline" data-section="bridge-offline" role="status">' +
          '<span class="loa-host-banner-title">电脑当前离线</span>' +
          '<span class="loa-host-banner-sub">正在显示缓存记录' +
          (offAge ? "（" + esc(offAge) + "）" : "") +
          "，已同步的对话仍可阅读，发送回复已暂停。</span>" +
        "</div>"
      );
    } else if (remoteState.stateStale || remoteState.stale) {
      var staleAge = formatSnapshotAgeText(remoteState.built_at);
      parts.push(
        '<div class="loa-host-banner' + (remoteState.stateStale ? " is-stale" : "") + '" data-section="snapshot-stale" role="status">' +
          '<span class="loa-host-banner-title">' + staleTitle() + '</span>' +
          '<span class="loa-host-banner-sub">最近更新于 ' +
          esc(staleAge || "较早时间") + "，回复前请先确认最新进展。</span></div>"
      );
    }
    if (parts.length === 0) {
      hostBannerEl.hidden = true;
      if (hostBannerEl.innerHTML) hostBannerEl.innerHTML = "";
    } else {
      hostBannerEl.innerHTML = parts.join("");
      hostBannerEl.hidden = false;
    }
  }

  function recordHostHeartbeat(hostId) {
    hostWatchdog.lastBeatMs = Date.now();
    hostWatchdog.probeSentAt = 0;
    if (hostId) hostWatchdog.hostId = String(hostId);
    if (hostWatchdog.disconnected) {
      hostWatchdog.disconnected = false;
      renderHostBanner();
    }
  }

  function sendHostPing() {
    hostWatchdog.pingSeq += 1;
    hostWatchdog.probeSentAt = Date.now();
    post({ type: "ping", seq: hostWatchdog.pingSeq, hostId: hostWatchdog.hostId });
  }

  function startHostWatchdog() {
    if (hostWatchdog.timer) {
      clearInterval(hostWatchdog.timer);
      hostWatchdog.timer = null;
    }
    if (!(hostWatchdog.intervalMs > 0)) return;
    var checkEvery = Math.max(250, Math.min(2500, Math.floor(hostWatchdog.intervalMs / 2)));
    hostWatchdog.timer = setInterval(function () {
      if (document.hidden) return;
      var age = Date.now() - hostWatchdog.lastBeatMs;
      var probeAt = hostWatchdog.intervalMs * 3; // 15s for 5s heartbeat
      var failAt = Math.round(hostWatchdog.intervalMs * 3.6); // 18s (< 20s)
      if (age >= probeAt && !hostWatchdog.probeSentAt) {
        sendHostPing();
      }
      if (age >= failAt && !hostWatchdog.disconnected) {
        hostWatchdog.disconnected = true;
        renderHostBanner();
      } else if (hostWatchdog.disconnected && Date.now() - hostWatchdog.probeSentAt >= hostWatchdog.intervalMs) {
        sendHostPing();
      }
    }, checkEvery);
  }

  function formatSnapshotAgeText(iso) {
    if (!iso) return "";
    var ms = Date.parse(iso);
    if (!Number.isFinite(ms)) return "";
    var diffSec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
    if (diffSec < 60) return diffSec + " 秒前";
    if (diffSec < 3600) return Math.floor(diffSec / 60) + " 分钟前";
    return Math.floor(diffSec / 3600) + " 小时前";
  }

  function formatTurnTimestamp(iso) {
    if (!iso) return "";
    var ms = Date.parse(iso);
    if (!Number.isFinite(ms)) return String(iso);
    var d = new Date(ms);
    var hh = String(d.getHours()).padStart(2, "0");
    var mm = String(d.getMinutes()).padStart(2, "0");
    return hh + ":" + mm;
  }

  function findConversationMeta(sessionKey) {
    var conv = ui.scorePrepared && ui.scorePrepared.convBy && ui.scorePrepared.convBy[sessionKey];
    if (conv) return { title: conv.title || sessionKey, cli: conv.cli || "claude", closed: Boolean(conv.closed) };
    var idx = ui.model && ui.model.itemIndex && ui.model.itemIndex["conv:" + sessionKey];
    if (idx) return { title: idx.title || sessionKey, cli: idx.cli || "claude", closed: Boolean(idx.isClosed) };
    var cli = sessionKey.indexOf("codex:") === 0 ? "codex" : sessionKey.indexOf("agy:") === 0 ? "agy" : "claude";
    return { title: sessionKey, cli: cli, closed: false };
  }

  function findTaskRoundMeta(roundId) {
    var idx = ui.model && ui.model.itemIndex && ui.model.itemIndex["task:" + roundId];
    if (idx) return { title: idx.title || roundId, cli: idx.cli || "codex", workId: idx.workId || roundId, status: idx.status || "running", excerpt: idx.tooltip || "" };
    var scoreTasks = (ui.rawPayload && ui.rawPayload.score && ui.rawPayload.score.tasks) || [];
    for (var i = 0; i < scoreTasks.length; i++) {
      if (scoreTasks[i] && scoreTasks[i].id === roundId) {
        return {
          title: scoreTasks[i].title || roundId,
          cli: scoreTasks[i].cli || "codex",
          workId: scoreTasks[i].workId || roundId,
          status: scoreTasks[i].status || "running",
          excerpt: scoreTasks[i].excerpt || "",
        };
      }
    }
    return { title: roundId, cli: "codex", workId: roundId, status: "running", excerpt: "" };
  }

  function ensureConversationState(sessionKey) {
    if (!remoteState.conversations[sessionKey]) {
      remoteState.conversations[sessionKey] = Remote
        ? Remote.createConversationState(sessionKey)
        : { session_key: sessionKey, turnsById: {}, orderedIds: [], missing_turns: [] };
    }
    return remoteState.conversations[sessionKey];
  }

  function classifyQuietUserNoticeClient(rawText, fallbackId) {
    if (typeof rawText !== "string" || !rawText) return null;
    if (/^\s*This session is being continued from a previous conversation\b/i.test(rawText)) {
      return {
        item_id: fallbackId || "notice:compact",
        kind: "compact",
        command: "/compact",
        summary: "已继续压缩后的会话",
        output: rawText.trim(),
        is_error: false,
      };
    }
    var m = rawText.match(/<(task-notification|background-task-notification|teammate-message|subagent-notification)\b([^>]*)>([\s\S]*?)(?:<\/\1>|$)/i);
    if (!m) return null;
    var tagName = String(m[1] || "task-notification").toLowerCase();
    var attrs = String(m[2] || "");
    var inner = String(m[3] || "");
    var stripTags = function (s) {
      return String(s || "").replace(/<\/?[a-zA-Z][\w:-]*(?:\s+[^>]*)?>/g, " ").replace(/\s+/g, " ").trim();
    };
    if (tagName === "teammate-message") {
      var fromM = attrs.match(/(?:from|teammate_id|sender)\s*=\s*"([^"]+)"/i);
      var sender = fromM ? fromM[1].trim() : "";
      var tSumM = inner.match(/<summary>\s*([\s\S]*?)\s*<\/summary>/i);
      var tSumm = stripTags(tSumM ? tSumM[1] : inner).slice(0, 90);
      var tPrefix = sender ? "协作消息 · " + sender : "协作消息";
      return {
        item_id: fallbackId || "notice:teammate",
        kind: "wakeup",
        command: "协作消息",
        summary: tSumm && tSumm !== sender ? tPrefix + " · " + tSumm : tPrefix,
        output: inner.replace(/<\/?[a-zA-Z][\w:-]*(?:\s+[^>]*)?>/g, "").trim(),
        is_error: false,
      };
    }
    var stM = inner.match(/<status>\s*([^<]+?)\s*<\/status>/i);
    var stRaw = stM ? stM[1].trim().toLowerCase() : "";
    var isErr = false;
    var prefix = "后台任务通知";
    if (stRaw === "completed" || stRaw === "done" || stRaw === "succeeded" || stRaw === "success") {
      prefix = "后台任务完成";
    } else if (stRaw === "failed" || stRaw === "error") {
      prefix = "后台任务失败";
      isErr = true;
    } else if (stRaw === "killed" || stRaw === "stopped" || stRaw === "cancelled" || stRaw === "canceled") {
      prefix = "后台任务已停止";
    }
    var sumM = inner.match(/<summary>\s*([\s\S]*?)\s*<\/summary>/i);
    var resM = inner.match(/<result>\s*([\s\S]*?)\s*<\/result>/i);
    var summ = stripTags(sumM ? sumM[1] : resM ? resM[1] : inner).slice(0, 90);
    var tidM = inner.match(/<task-id>\s*([^<]+?)\s*<\/task-id>/i);
    var outLines = [];
    if (tidM && tidM[1].trim()) outLines.push("任务 ID: " + tidM[1].trim());
    if (stRaw) outLines.push("状态: " + stRaw);
    if (sumM && sumM[1].trim()) outLines.push("摘要: " + stripTags(sumM[1]));
    if (resM && resM[1].trim()) outLines.push("结果: " + stripTags(resM[1]));
    var cleanOut = outLines.length > 0 ? outLines.join("\n") : inner.replace(/<\/?[a-zA-Z][\w:-]*(?:\s+[^>]*)?>/g, "").trim();
    return {
      item_id: fallbackId || "notice:wakeup",
      kind: "wakeup",
      command: "后台任务",
      summary: summ ? prefix + " · " + summ : prefix,
      output: cleanOut,
      is_error: isErr,
    };
  }

  function compactToolDetail(raw, maxLen) {
    var s = String(raw == null ? "" : raw).replace(/\s+/g, " ").trim();
    var cap = maxLen || 80;
    return s.length > cap ? s.slice(0, cap - 1) + "…" : s;
  }

  function summarizeToolCall(tl) {
    var name = String((tl && (tl.name || tl.tool || tl.kind)) || "工具").trim() || "工具";
    var args = compactToolDetail(tl && (tl.args || tl.summary || ""), 80);
    var resultOrStatus = compactToolDetail(tl && (tl.status || tl.result || tl.output || ""), 64);
    var shortDesc = args ? name + " " + args : resultOrStatus ? name + " " + resultOrStatus : name;
    var detail = args || resultOrStatus || "";
    var isErr = Boolean(tl && tl.is_error);
    return { name: name, shortDesc: shortDesc, detail: detail, isError: isErr };
  }

  function isCommandChipMono(label) {
    if (typeof label !== "string") return false;
    var trimmed = label.trim();
    return /^\/[^\s\u2e80-\u9fff\uf900-\ufaff\uff00-\uffef]+$/.test(trimmed);
  }

  function renderCommandEntryInnerHtml(cmd) {
    var hasOut = typeof cmd.output === "string" && cmd.output.trim().length > 0;
    var isExp = Boolean(remoteState.expandedCommands[cmd.item_id]);
    var chipLabel = cmd.command || (cmd.kind === "wakeup" ? "后台任务" : "/cmd");
    var chipCls = isCommandChipMono(chipLabel) ? "loa-cmd-chip is-mono" : "loa-cmd-chip";
    if (hasOut) {
      return (
        '<button type="button" class="loa-cmd-row is-clickable" data-act="toggleCmdOutput" data-cmd-id="' +
          esc(cmd.item_id) +
        '">' +
          '<span class="' + chipCls + '">' + esc(chipLabel) + "</span>" +
          '<span class="loa-cmd-summary">' + esc(cmd.summary || "") + "</span>" +
          '<span class="loa-cmd-chev">' + (isExp ? "收起" : "展开") + "</span>" +
        "</button>" +
        '<pre class="loa-cmd-out"' + (isExp ? "" : " hidden") + ">" + esc(cmd.output) + "</pre>"
      );
    }
    return (
      '<div class="loa-cmd-row">' +
        '<span class="' + chipCls + '">' + esc(chipLabel) + "</span>" +
        '<span class="loa-cmd-summary">' + esc(cmd.summary || "") + "</span>" +
      "</div>"
    );
  }

  function renderToolLinesHtml(toolsSlice) {
    var htmlParts = [];
    for (var i = 0; i < toolsSlice.length; i++) {
      var tl = toolsSlice[i];
      if (!tl || typeof tl !== "object") continue;
      var s = summarizeToolCall(tl);
      var isMonoName = /^[A-Za-z0-9_.:/-]+$/.test(s.name);
      htmlParts.push(
        '<div class="loa-tool-line' +
          (s.isError ? " is-error" : "") +
          '"><b' +
          (isMonoName ? ' class="is-mono"' : "") +
          ">" +
          esc(s.name) +
          "</b>" +
          (s.detail ? "<span>" + esc(s.detail) + "</span>" : "") +
          "</div>"
      );
    }
    return htmlParts.join("");
  }

  function renderToolGroupHtml(toolsSlice, tgId, turnItemId, startIdx) {
    var count = 0;
    var hasErr = false;
    var lastValid = null;
    for (var i = 0; i < toolsSlice.length; i++) {
      var tl = toolsSlice[i];
      if (!tl || typeof tl !== "object") continue;
      count += 1;
      if (tl.is_error) hasErr = true;
      lastValid = tl;
    }
    if (count === 0 || !lastValid) return "";
    var lastItem = summarizeToolCall(lastValid);
    var isExp = Boolean(remoteState.expandedToolGroups[tgId]);
    // Lazy-render tool lines only when expanded so long closed conversations stay fast.
    var listHtml = isExp ? renderToolLinesHtml(toolsSlice) : "";
    return (
      '<div class="loa-cmd-entry loa-tool-group' +
      (hasErr ? " has-error" : "") +
      '" data-tg-id="' +
      esc(tgId) +
      '" data-tg-turn="' +
      esc(turnItemId) +
      '" data-tg-start="' +
      esc(startIdx) +
      '" data-tg-count="' +
      esc(toolsSlice.length) +
      '" aria-expanded="' +
      (isExp ? "true" : "false") +
      '">' +
        '<button type="button" class="loa-cmd-row is-clickable" data-act="toggleToolGroup" data-tg-id="' +
          esc(tgId) +
        '">' +
          '<span class="loa-cmd-chip">' + count + " 次工具调用</span>" +
          '<span class="loa-cmd-summary">' + esc(lastItem.shortDesc) + "</span>" +
          '<span class="loa-cmd-chev">' + (isExp ? "收起" : "展开") + "</span>" +
        "</button>" +
        '<div class="loa-tool-group-list"' + (isExp ? "" : " hidden") + ">" + listHtml + "</div>" +
      "</div>"
    );
  }

  function renderAssistantBlockHtml(text, state, isFinal) {
    var body = "";
    if (text) {
      body = Remote ? Remote.renderInertMarkdown(text) : esc(text);
    } else if (isFinal && state === "running") {
      body = '<p class="loa-md-p soft">正在生成回复…</p>';
    } else if (isFinal && state === "waiting_approval") {
      body = '<p class="loa-md-p">正在等待终端审批确认…</p>';
    }
    if (!body) return "";
    return (
      '<div class="loa-turn-assistant loa-md' +
      (isFinal && state === "running" ? " is-running" : "") +
      '">' +
      body +
      "</div>"
    );
  }

  function renderCommandEntryOuterHtml(cmd) {
    return (
      '<div class="loa-cmd-entry' +
      (cmd.is_error ? " is-error" : "") +
      '" data-cmd-item-id="' +
      esc(cmd.item_id) +
      '" data-cmd-after-turn="' +
      esc(cmd.after_turn || 0) +
      '"' +
      (cmd.kind ? ' data-cmd-kind="' + esc(cmd.kind) + '"' : "") +
      ">" +
      renderCommandEntryInnerHtml(cmd) +
      "</div>"
    );
  }

  function renderTurnArticleInnerHtml(turn, cli, commandsById) {
    var stateLabel = Remote ? Remote.formatTurnStateLabel(turn.state) : String(turn.state || "");
    var pillCls =
      turn.state === "running"
        ? "is-running"
        : turn.state === "waiting_approval"
        ? "is-warn"
        : turn.state === "failed" || turn.state === "interrupted"
        ? "is-bad"
        : "";
    var ts = formatTurnTimestamp(turn.timestamp);
    var quietUser = turn.user_text
      ? classifyQuietUserNoticeClient(turn.user_text, (turn.item_id || ("t" + turn.turn)) + ":unotice")
      : null;
    var userHtml = quietUser
      ? '<div class="loa-cmd-entry' +
        (quietUser.is_error ? " is-error" : "") +
        '" data-cmd-item-id="' +
        esc(quietUser.item_id) +
        '">' +
        renderCommandEntryInnerHtml(quietUser) +
        "</div>"
      : turn.user_text
      ? '<div class="loa-turn-user loa-md">' +
        (Remote ? Remote.renderInertMarkdown(turn.user_text) : esc(turn.user_text)) +
        "</div>"
      : "";

    var tools = Array.isArray(turn.tools) ? turn.tools : [];
    var segs = Array.isArray(turn.segments) && turn.segments.length > 0 ? turn.segments : null;
    var bodyHtml = "";
    var turnKey = String(turn.item_id || ("t" + turn.turn));

    if (segs) {
      var parts = [];
      var emittedFinal = false;
      for (var si = 0; si < segs.length; si++) {
        var seg = segs[si];
        if (!Array.isArray(seg) || seg.length === 0) continue;
        if (seg[0] === "a" && typeof seg[1] === "string" && seg[1].trim()) {
          parts.push(renderAssistantBlockHtml(seg[1], turn.state, false));
        } else if (seg[0] === "af") {
          emittedFinal = true;
          parts.push(renderAssistantBlockHtml(turn.assistant_text, turn.state, true));
        } else if (seg[0] === "t") {
          var startIdx = Number(seg[1] || 0);
          var count = Number(seg[2] || 0);
          if (count > 0 && startIdx >= 0 && startIdx < tools.length) {
            parts.push(
              renderToolGroupHtml(
                tools.slice(startIdx, startIdx + count),
                turnKey + ":tg:" + si,
                turnKey,
                startIdx
              )
            );
          }
        } else if (seg[0] === "c" && typeof seg[1] === "string") {
          var inlineCmd = commandsById ? commandsById[seg[1]] : null;
          if (inlineCmd) parts.push(renderCommandEntryOuterHtml(inlineCmd));
        } else if (seg[0] === "u" && typeof seg[1] === "string" && seg[1].trim()) {
          parts.push(
            '<div class="loa-turn-user loa-md">' +
              (Remote ? Remote.renderInertMarkdown(seg[1]) : esc(seg[1])) +
              "</div>"
          );
        }
      }
      if (!emittedFinal && (turn.assistant_text || turn.state === "running" || turn.state === "waiting_approval")) {
        parts.push(renderAssistantBlockHtml(turn.assistant_text, turn.state, true));
      }
      bodyHtml = parts.join("");
    } else {
      var toolsHtml = tools.length > 0 ? renderToolGroupHtml(tools, turnKey + ":tg:0", turnKey, 0) : "";
      var asstHtml = renderAssistantBlockHtml(turn.assistant_text, turn.state, true);
      bodyHtml = toolsHtml + asstHtml;
    }

    return (
      '<div class="loa-turn-meta" data-cli="' +
      esc(cli) +
      '">' +
      '<span class="loa-turn-num">第 ' +
      esc(turn.turn) +
      " 轮</span>" +
      (ts ? '<span class="num">' + esc(ts) + "</span>" : "") +
      (turn.state && turn.state !== "completed"
        ? '<span class="loa-conv-pill ' + pillCls + '">' + esc(stateLabel) + "</span>"
        : "") +
      "</div>" +
      userHtml +
      bodyHtml
    );
  }

  function createTurnElement(turn, cli, commandsById) {
    var art = document.createElement("article");
    art.className = "loa-turn";
    art.setAttribute("data-turn-item-id", turn.item_id);
    art.setAttribute("data-turn-num", String(turn.turn));
    art.setAttribute("data-turn-rev", String(turn.rev || 0));
    art.setAttribute("data-cli", cli);
    art.innerHTML = renderTurnArticleInnerHtml(turn, cli, commandsById);
    return art;
  }

  function createMissingGapElement(missingNums) {
    var div = document.createElement("div");
    div.className = "loa-turn-gap";
    var label =
      missingNums.length === 1
        ? "第 " + missingNums[0] + " 轮记录缺失"
        : "第 " + missingNums[0] + "–" + missingNums[missingNums.length - 1] + " 轮记录缺失";
    div.textContent = label;
    return div;
  }

  function createCommandEntryElement(cmd) {
    var div = document.createElement("div");
    div.className = "loa-cmd-entry" + (cmd.is_error ? " is-error" : "");
    div.setAttribute("data-cmd-item-id", cmd.item_id);
    div.setAttribute("data-cmd-after-turn", String(cmd.after_turn || 0));
    if (cmd.kind) div.setAttribute("data-cmd-kind", String(cmd.kind));
    div.innerHTML = renderCommandEntryInnerHtml(cmd);
    return div;
  }

  function clearCancelTracking(replyId) {
    var rec = replyId && remoteState.cancellingByReplyId[replyId];
    if (!rec) return;
    if (rec.retryTimer) clearTimeout(rec.retryTimer);
    if (rec.giveUpTimer) clearTimeout(rec.giveUpTimer);
    delete remoteState.cancellingByReplyId[replyId];
  }

  function startFastCancelRemoteReply(replyId) {
    if (!replyId || !Remote) return;
    if (remoteState.cancellingByReplyId[replyId]) return;
    var cancelOp = Remote.buildCancelReplyOp(replyId);
    var rec = {
      startedAt: Date.now(),
      retryTimer: null,
      giveUpTimer: null,
    };
    remoteState.cancellingByReplyId[replyId] = rec;

    // Immediate visible switch (<100 ms): disable button and update label synchronously before network.
    var btn =
      convOverlayEl &&
      convOverlayEl.querySelector('[data-act="cancelRemoteReply"][data-reply-id="' + cssEsc(replyId) + '"]');
    if (btn) {
      btn.disabled = true;
      btn.textContent = "正在取消…";
    } else {
      renderRemoteReplyDock();
    }

    post({ type: "remote.submit", operation: cancelOp });

    // Single retry after 3 s if no receipt answered yet.
    rec.retryTimer = setTimeout(function () {
      if (!remoteState.cancellingByReplyId[replyId]) return;
      post({ type: "remote.submit", operation: Remote.buildCancelReplyOp(replyId) });
    }, 3000);

    // Honest timeout after 6.5 s if still unanswered.
    rec.giveUpTimer = setTimeout(function () {
      if (!remoteState.cancellingByReplyId[replyId]) return;
      clearCancelTracking(replyId);
      showToast("取消请求暂时没有回复，请稍后重试或到终端核对", "warn");
      renderRemoteReplyDock();
    }, 6500);
  }

  function getSessionSlashCommands(sessionKey, cli) {
    var cached = sessionKey && remoteState.commandsBySession[sessionKey];
    if (cached && Array.isArray(cached.commands) && cached.commands.length > 0) {
      return cached.commands;
    }
    return Remote && typeof Remote.getBuiltinSlashCommands === "function"
      ? Remote.getBuiltinSlashCommands(cli || "claude")
      : [];
  }

  function hideSlashMenu() {
    remoteState.slashMenu.open = false;
    remoteState.slashMenu.items = [];
    remoteState.slashMenu.activeIdx = 0;
    remoteState.slashMenu.query = "";
    var menuEl = convOverlayEl && convOverlayEl.querySelector(".loa-slash-menu");
    if (menuEl) {
      menuEl.hidden = true;
      menuEl.innerHTML = "";
    }
    if (isTouchPhoneMode() && convOverlayEl && !convOverlayEl.hidden) {
      syncPhoneComposerHeight();
    }
  }

  function renderSlashMenuDom() {
    var menuEl = convOverlayEl && convOverlayEl.querySelector(".loa-slash-menu");
    if (!menuEl) return;
    var sm = remoteState.slashMenu;
    if (!sm.open || !sm.items || sm.items.length === 0) {
      menuEl.hidden = true;
      if (menuEl.innerHTML) menuEl.innerHTML = "";
      return;
    }
    var html = sm.items
      .map(function (item, idx) {
        var isPcOnly = item.kind === "pc_only";
        var isActive = idx === sm.activeIdx && !isPcOnly;
        var tagTxt = isPcOnly
          ? "需要在电脑上操作"
          : item.local_action === "quota"
          ? "查看额度"
          : item.kind === "confirm"
          ? "需确认"
          : item.kind === "args"
          ? "需参数"
          : item.source === "project"
          ? "项目"
          : item.source === "user"
          ? "自定义"
          : "";
        return (
          '<button type="button" class="loa-slash-item' +
          (isActive ? " is-active" : "") +
          (isPcOnly ? " is-pc-only" : "") +
          '" role="option" aria-selected="' +
          (isActive ? "true" : "false") +
          '" data-act="pickSlashCmd" data-cmd-name="' +
          esc(item.name) +
          '" data-cmd-kind="' +
          esc(item.kind || "ok") +
          '" data-cmd-args-hint="' +
          esc(item.args_hint || "") +
          '">' +
            '<span class="loa-slash-main">' +
              '<span class="loa-slash-head">' +
                '<span class="loa-slash-name">' + esc(item.name) + "</span>" +
                (item.args_hint ? '<span class="loa-slash-args">' + esc(item.args_hint) + "</span>" : "") +
              "</span>" +
              '<span class="loa-slash-desc">' + esc(item.description || "") + "</span>" +
            "</span>" +
            (tagTxt ? '<span class="loa-slash-tag">' + esc(tagTxt) + "</span>" : "") +
          "</button>"
        );
      })
      .join("");
    menuEl.innerHTML = html;
    menuEl.hidden = false;
    if (isTouchPhoneMode() && convOverlayEl && !convOverlayEl.hidden) {
      syncPhoneComposerHeight();
    }
    var activeBtn = menuEl.querySelector(".loa-slash-item.is-active");
    if (activeBtn && typeof activeBtn.scrollIntoView === "function") {
      try {
        activeBtn.scrollIntoView({ block: "nearest" });
      } catch (_e) {}
    }
  }

  function updateSlashMenuForTextarea(ta) {
    if (!ta || !remoteState.activeView || remoteState.activeView.kind !== "conversation" || !Remote) {
      hideSlashMenu();
      return;
    }
    var val = String(ta.value || "");
    if (val.charAt(0) !== "/" || /\s/.test(val)) {
      hideSlashMenu();
      return;
    }
    var sk = remoteState.activeView.sessionKey;
    var meta = findConversationMeta(sk);
    var allCmds = getSessionSlashCommands(sk, meta.cli);
    var filtered = Remote.filterSlashCommands(allCmds, val);
    if (!filtered.length) {
      hideSlashMenu();
      return;
    }
    var firstEnabled = 0;
    for (var i = 0; i < filtered.length; i++) {
      if (filtered[i].kind !== "pc_only") {
        firstEnabled = i;
        break;
      }
    }
    remoteState.slashMenu.open = true;
    remoteState.slashMenu.items = filtered;
    remoteState.slashMenu.query = val;
    if (remoteState.slashMenu.activeIdx >= filtered.length || filtered[remoteState.slashMenu.activeIdx]?.kind === "pc_only") {
      remoteState.slashMenu.activeIdx = firstEnabled;
    }
    renderSlashMenuDom();
  }

  function insertSlashCommandIntoComposer(cmdName, addSpace) {
    if (!convOverlayEl || !remoteState.activeView) return;
    var ta = convOverlayEl.querySelector(".loa-reply-textarea");
    if (!ta) return;
    var nextVal = cmdName + (addSpace ? " " : "");
    ta.value = nextVal;
    var dKey = ta.getAttribute("data-draft-key");
    if (dKey) {
      ui.drafts[dKey] = nextVal;
      savePersistedRemoteState(dKey, nextVal);
    }
    hideSlashMenu();
    try {
      ta.focus({ preventScroll: true });
      ta.setSelectionRange(nextVal.length, nextVal.length);
    } catch (_e) {}
    if (isTouchPhoneMode()) syncPhoneComposerHeight(ta);
  }

  function openLocalUsageQuotaSheet() {
    var qData = remoteState.quota;
    var scoreM = ui.rawPayload && ui.rawPayload.score ? ui.rawPayload.score : null;
    var list =
      qData && Array.isArray(qData.quota) && qData.quota.length > 0 && !qData.quotaUnavailable
        ? qData.quota
        : scoreM && Array.isArray(scoreM.quota) && scoreM.quota.length > 0 && !scoreM.quotaUnavailable
        ? scoreM.quota
        : [];
    var updatedAt = (qData && qData.updated_at) || (scoreM && scoreM.quotaUpdatedAt) || null;
    var ageStr = updatedAt ? formatSnapshotAgeText(updatedAt) : "";
    var nowSec = Math.floor(Date.now() / 1000);
    var bodyHtml;
    if (!list.length) {
      bodyHtml =
        '<div class="loa-usage-sheet">' +
          '<p class="loa-md-p soft">暂时没有可用的套餐额度快照，稍后电脑刷新后会自动同步。</p>' +
        "</div>";
    } else {
      bodyHtml =
        '<div class="loa-usage-sheet">' +
          (ageStr ? '<div class="loa-usage-age">数据更新于 ' + esc(ageStr) + "</div>" : "") +
          '<div class="loa-usage-list">' +
            list
              .map(function (q) {
                var avail = q && q.available !== false && typeof q.used === "number";
                var pct = avail ? Math.max(0, Math.min(100, Math.round(q.used))) : null;
                var leftSec = q && typeof q.reset === "number" ? Math.max(60, q.reset - nowSec) : null;
                var leftStr =
                  leftSec !== null
                    ? leftSec >= 86400
                      ? "剩 " + (leftSec / 86400).toFixed(1) + " 天"
                      : "剩 " + Math.max(1, Math.round(leftSec / 3600)) + " 小时"
                    : "";
                var h5Str =
                  q && typeof q.h5 === "number" ? "5h " + Math.round(q.h5) + "%" : "";
                var fcHtml =
                  (q && q.forecastText
                    ? '<div class="loa-usage-fc" title="' + esc(q.forecastText) + '">' + esc(q.forecastText) + "</div>"
                    : "") +
                  (q && q.fastForecastText
                    ? '<div class="loa-usage-fc is-fast" title="' + esc(q.fastForecastText) + '">' + esc(q.fastForecastText) + "</div>"
                    : "");
                return (
                  '<div class="loa-usage-card" data-cli="' + esc(q.cli || "claude") + '">' +
                    '<div class="loa-usage-top">' +
                      '<span class="loa-usage-name">' + esc(q.name || q.cli) + " · 7d</span>" +
                      '<span class="loa-usage-pct">' + (pct !== null ? pct + "%" : "暂无") + "</span>" +
                    "</div>" +
                    (pct !== null
                      ? '<div class="loa-usage-bar"><i style="width:' + pct + '%"></i></div>' +
                        fcHtml +
                        '<div class="loa-usage-sub"><span>' + esc(leftStr) + "</span><span>" + esc(h5Str) + "</span></div>"
                      : "") +
                  "</div>"
                );
              })
              .join("") +
          "</div>" +
        "</div>";
    }
    openModal({
      kind: "usage_quota",
      title: "套餐额度",
      bodyHtml: bodyHtml,
      footHtml: '<button type="button" class="loa-btn-sm loa-btn-pri" data-act="closeModal">关闭</button>',
    });
  }

  function formatPhoneReplyPlaceholder(title) {
    var clean = String(title || "").replace(/\s+/g, " ").trim();
    if (!clean) return "输入回复内容…";
    if (clean.length > 18) {
      clean = clean.slice(0, 17).trim() + "…";
    }
    return "回复「" + clean + "」…";
  }

  function evaluateActiveSessionUi(sessionKey) {
    if (!Remote) return null;
    var sLive = remoteState.sessions[sessionKey] || null;
    var sMeta = findConversationMeta(sessionKey);
    var activeReceipt = Remote.getActiveReceiptForTarget(
      remoteState.receipts,
      sessionKey,
      remoteState.resolvedUnconfirmed
    );
    var stgKey = stagedChoiceKey(sessionKey, sLive ? sLive.staged_context : null);
    var pickedVal =
      remoteState.stagedChoices[stgKey] === true || remoteState.stagedChoices[stgKey] === false
        ? remoteState.stagedChoices[stgKey]
        : null;
    var evalRes = Remote.evaluateSessionReplyUi({
      online: remoteState.online,
      syncingLive: Boolean(remoteState.online && !remoteState.liveSynced),
      sessionLive: sLive,
      receipt: activeReceipt,
      resolvedIds: remoteState.resolvedUnconfirmed,
      stagedChoice: pickedVal,
      isClosed: Boolean(sMeta && sMeta.closed),
      openingPending: isSessionOpeningPending(sessionKey),
    });
    return {
      meta: sMeta,
      live: sLive,
      receipt: activeReceipt,
      stagedKey: stgKey,
      pickedVal: pickedVal,
      evalRes: evalRes,
    };
  }

  function renderActiveRemoteView() {
    if (!convOverlayEl || !remoteState.activeView) return;
    if (remoteState.activeView.kind === "conversation") {
      var evaluated = evaluateActiveSessionUi(remoteState.activeView.sessionKey);
      renderRemoteHeaderAndNotices(evaluated);
      renderRemoteReplyDock(evaluated);
      return;
    }
    renderRemoteHeaderAndNotices(null);
    renderRemoteReplyDock(null);
  }

  function renderRemoteHeaderAndNotices(preEvaluated) {
    if (!convOverlayEl || !remoteState.activeView) return;
    var hdr = convOverlayEl.querySelector(".loa-conv-hdr");
    var noticesEl = convOverlayEl.querySelector(".loa-conv-notices");
    var view = remoteState.activeView;
    var isPhone = isTouchPhoneMode();

    if (view.kind === "task_round") {
      var tm = findTaskRoundMeta(view.roundId);
      var trLive = remoteState.task_rounds[view.roundId] || null;
      var accepts = Boolean(trLive ? trLive.accepts_message : tm.status === "running");
      if (hdr) {
        hdr.setAttribute("data-cli", tm.cli);
        if (isPhone) {
          hdr.innerHTML =
            '<button type="button" class="loa-conv-back" data-act="closeRemoteView" aria-label="返回">返回</button>' +
            '<h1 class="loa-conv-sr-title">' + esc(tm.title) + "</h1>";
        } else {
          hdr.innerHTML =
            '<button type="button" class="loa-conv-back" data-act="closeRemoteView" aria-label="返回">← 返回</button>' +
            '<div class="loa-conv-hdr-meta">' +
              '<div class="loa-conv-hdr-title"><span class="cut">' + esc(tm.title) + "</span></div>" +
              '<div class="loa-conv-hdr-sub">' +
                '<span class="loa-conv-pill ' + (accepts ? "is-running" : "is-bad") + '">' +
                  (accepts ? "执行中 · 可接收本轮消息" : "本轮已结束") +
                "</span>" +
              "</div>" +
            "</div>";
        }
      }
      if (noticesEl) {
        noticesEl.innerHTML = isPhone
          ? ""
          : !remoteState.online
          ? '<div class="loa-conv-notice-bar is-warn">电脑当前离线，暂时无法向这一轮任务发消息。</div>'
          : !accepts
          ? '<div class="loa-conv-notice-bar is-bad">这一轮后台任务已经结束，消息不会自动带入下一轮。</div>'
          : "";
      }
      return;
    }

    var sk = view.sessionKey;
    var evCtx = preEvaluated || evaluateActiveSessionUi(sk);
    var meta = (evCtx && evCtx.meta) || findConversationMeta(sk);
    var evalRes = evCtx && evCtx.evalRes ? evCtx.evalRes : null;
    var conv = ensureConversationState(sk);
    var hdrSt =
      (evalRes && evalRes.headerStatus) || {
        label: !remoteState.online ? "电脑离线" : meta.closed ? "已关闭" : "仅本地浏览",
        tone: "",
      };

    if (hdr) {
      hdr.setAttribute("data-cli", meta.cli);
      if (isPhone) {
        // Visually hidden on phone via CSS: keep VoiceOver back action and conversation title with 0 visible space.
        hdr.innerHTML =
          '<button type="button" class="loa-conv-back" data-act="closeRemoteView" aria-label="返回">返回</button>' +
          '<h1 class="loa-conv-sr-title">' + esc(meta.title) + "</h1>";
      } else {
        var syncSummary =
          conv.total_turns != null
            ? "已加载 " + conv.orderedIds.length + " / " + conv.total_turns + " 轮"
            : conv.orderedIds.length > 0
            ? "已加载 " + conv.orderedIds.length + " 轮"
            : "";
        hdr.innerHTML =
          '<button type="button" class="loa-conv-back" data-act="closeRemoteView" aria-label="返回">← 返回</button>' +
          '<div class="loa-conv-hdr-meta">' +
            '<div class="loa-conv-hdr-title"><span class="cut">' + esc(meta.title) + "</span></div>" +
            '<div class="loa-conv-hdr-sub">' +
              '<span class="loa-conv-pill ' + esc(hdrSt.tone || "") + '">' + esc(hdrSt.label) + "</span>" +
              (syncSummary ? '<span class="num">' + esc(syncSummary) + "</span>" : "") +
            "</div>" +
          "</div>" +
          (evalRes && evalRes.offerReopen
            ? '<div class="loa-conv-hdr-acts">' +
                '<button type="button" class="loa-reply-action-btn is-primary" data-act="reopenFromConversation" data-session-key="' +
                esc(sk) +
                '" data-replace-ineligible="' +
                (evalRes.replaceIneligible ? "1" : "0") +
                '">重新打开</button></div>'
            : evalRes && evalRes.mode === "opening"
            ? ""
            : '<div class="loa-conv-hdr-acts">' +
                '<button type="button" class="loa-reply-action-btn" data-act="openMember" data-session-key="' +
                esc(sk) +
                '" data-member-key="' +
                esc(sk) +
                '">跳到终端</button></div>');
      }
    }
    if (noticesEl) {
      if (isPhone) {
        noticesEl.innerHTML = "";
        return;
      }
      var nParts = [];
      if (!remoteState.online) {
        var ageTxt = formatSnapshotAgeText(remoteState.built_at);
        nParts.push(
          '<div class="loa-conv-notice-bar is-warn">电脑当前离线，仅显示已同步的缓存记录' +
            (ageTxt ? "（更新于 " + esc(ageTxt) + "）" : "") +
            "。</div>"
        );
      } else if (remoteState.stateStale || remoteState.stale) {
        nParts.push('<div class="loa-conv-notice-bar is-warn">' + staleTitle() + "（" + esc(formatSnapshotAgeText(remoteState.built_at) || "较早时间") + "），发送前请确认最新进展。</div>");
      }
      if (conv.rewoundNotice) {
        nParts.push('<div class="loa-conv-notice-bar is-warn">' + esc(conv.rewoundNotice) + "</div>");
      }
      if (
        Remote &&
        typeof Remote.isConversationBehindSnapshot === "function" &&
        Remote.isConversationBehindSnapshot(conv, evCtx && evCtx.live ? evCtx.live : null)
      ) {
        nParts.push('<div class="loa-conv-notice-bar">正在更新最新内容…</div>');
      }
      if (conv.error) {
        nParts.push('<div class="loa-conv-notice-bar is-bad">' + esc(conv.error) + "</div>");
      }
      noticesEl.innerHTML = nParts.join("");
    }
  }

  function renderRemoteTopMeta(conv) {
    if (!convOverlayEl) return;
    var topMeta = convOverlayEl.querySelector(".loa-conv-top-meta");
    if (!topMeta) return;
    var html = "";
    if (conv.loadingOlder) {
      html += '<span class="loa-conv-history-note">正在加载更早轮次…</span>';
    } else if (conv.older_cursor) {
      html +=
        '<button type="button" class="loa-conv-load-more" data-act="loadOlderTurns">向上滚动或点击加载更早对话</button>';
    } else if (conv.earlier_history_missing) {
      html += '<span class="loa-conv-history-note">更早的历史记录在来源处不可用</span>';
    } else if (conv.orderedIds.length > 0) {
      html += '<span class="loa-conv-history-note">已显示全部可用历史记录</span>';
    }
    topMeta.innerHTML = html;
  }

  // A closed conversation keeps its old elements while its data moves on: the next open must draw it again.
  function forgetRenderedTurns(sessionKey) {
    var turnsEl = convOverlayEl && convOverlayEl.querySelector(".loa-conv-turns");
    if (turnsEl && turnsEl._loaRenderedSk === sessionKey) turnsEl._loaRenderedSk = null;
  }

  function getLastRenderedTurnNum(turnsEl) {
    if (!turnsEl || !turnsEl.children) return 0;
    for (var i = turnsEl.children.length - 1; i >= 0; i--) {
      var ch = turnsEl.children[i];
      if (ch && ch.getAttribute && ch.getAttribute("data-turn-num")) {
        var n = Number(ch.getAttribute("data-turn-num") || 0);
        if (n > 0) return n;
      }
    }
    return 0;
  }

  function collectInlinedCommandIds(conv, turnIds) {
    var out = {};
    var ids = turnIds || (conv && conv.orderedIds) || [];
    for (var i = 0; i < ids.length; i++) {
      var t = conv && conv.turnsById ? conv.turnsById[ids[i]] : null;
      var segs = t && Array.isArray(t.segments) ? t.segments : null;
      if (!segs) continue;
      for (var j = 0; j < segs.length; j++) {
        if (Array.isArray(segs[j]) && segs[j][0] === "c" && typeof segs[j][1] === "string") {
          out[segs[j][1]] = true;
        }
      }
    }
    return out;
  }

  function hasDirectCommandChild(turnsEl, cmdId) {
    if (!turnsEl || !turnsEl.children || !cmdId) return false;
    for (var i = 0; i < turnsEl.children.length; i++) {
      var ch = turnsEl.children[i];
      if (ch && ch.getAttribute && ch.getAttribute("data-cmd-item-id") === cmdId) return true;
    }
    return false;
  }

  function hasTailCommandsAfter(conv, lastRenderedTurnNum, inlinedCmdIds) {
    var cmds = Array.isArray(conv && conv.orderedCommands) ? conv.orderedCommands : [];
    for (var i = 0; i < cmds.length; i++) {
      if (inlinedCmdIds && inlinedCmdIds[cmds[i].item_id]) continue;
      if (Number(cmds[i].after_turn || 0) >= lastRenderedTurnNum) return true;
    }
    return false;
  }

  function canPatchTurnsInPlace(turnsEl, conv, sessionKey, diff, mode) {
    if (!turnsEl || !conv || !diff) return false;
    if (turnsEl._loaRenderedSk !== sessionKey || turnsEl._loaRenderedKind !== "turns") return false;
    if (turnsEl._loaRenderedEpoch !== (conv.transcript_epoch || null)) return false;
    if (diff.epochChanged || mode === "reset" || diff.missingChanged) return false;
    if (Array.isArray(diff.prependedIds) && diff.prependedIds.length > 0) return false;
    var changed = Array.isArray(diff.changedIds) ? diff.changedIds : [];
    var added = Array.isArray(diff.addedIds) ? diff.addedIds : [];
    var patchedIds = changed.concat(added);
    var patchedInlineIds = collectInlinedCommandIds(conv, patchedIds);
    // If a marker that was previously a top-level sibling just became inline inside a turn, rebuild once.
    var pKeys = Object.keys(patchedInlineIds);
    for (var pk = 0; pk < pKeys.length; pk++) {
      if (hasDirectCommandChild(turnsEl, pKeys[pk])) return false;
    }
    if (diff.commandsChanged) {
      var changedCmdIds = Array.isArray(diff.changedCommandIds) ? diff.changedCommandIds : null;
      if (!changedCmdIds) return false;
      var loadedTurnNums = {};
      for (var li = 0; li < conv.orderedIds.length; li++) {
        var lt = conv.turnsById[conv.orderedIds[li]];
        if (lt) loadedTurnNums[Number(lt.turn || 0)] = true;
      }
      var hasTurn1Loaded = Boolean(loadedTurnNums[1]);
      for (var ci = 0; ci < changedCmdIds.length; ci++) {
        var cid = changedCmdIds[ci];
        if (patchedInlineIds[cid] && !hasDirectCommandChild(turnsEl, cid)) continue;
        var cmdObj = conv.commandsById && conv.commandsById[cid];
        var anc = cmdObj ? Number(cmdObj.after_turn || 0) : -1;
        var isLoadedAnchor = anc === 0 ? hasTurn1Loaded : Boolean(loadedTurnNums[anc]);
        if (isLoadedAnchor) return false;
      }
    }
    if (added.length > 0) {
      var lastRendered = getLastRenderedTurnNum(turnsEl);
      if (lastRendered <= 0) return false;
      var allInlined = collectInlinedCommandIds(conv);
      if (hasTailCommandsAfter(conv, lastRendered, allInlined)) return false;
      var missing = Array.isArray(conv.missing_turns) ? conv.missing_turns : [];
      var prevNum = lastRendered;
      var sortedAdded = added.slice().sort(function (a, b) {
        return Number((conv.turnsById[a] && conv.turnsById[a].turn) || 0) - Number((conv.turnsById[b] && conv.turnsById[b].turn) || 0);
      });
      for (var i = 0; i < sortedAdded.length; i++) {
        var t = conv.turnsById[sortedAdded[i]];
        if (!t || Number(t.turn || 0) <= prevNum) return false;
        if (Number(t.turn) > prevNum + 1 && missing.some(function (m) { return m > prevNum && m < Number(t.turn); })) {
          return false;
        }
        prevNum = Number(t.turn);
      }
    }
    return true;
  }

  function patchTurnsInPlace(turnsEl, conv, cli, changedIds, addedIds) {
    if (!turnsEl || !conv) return;
    var cmdsById = conv.commandsById || null;
    for (var ci = 0; ci < changedIds.length; ci++) {
      var cid = changedIds[ci];
      var ct = conv.turnsById[cid];
      if (!ct) continue;
      var existingEl = turnsEl.querySelector('[data-turn-item-id="' + cssEsc(cid) + '"]');
      if (existingEl) {
        existingEl.setAttribute("data-turn-rev", String(ct.rev || 0));
        existingEl.innerHTML = renderTurnArticleInnerHtml(ct, cli, cmdsById);
      } else {
        turnsEl.appendChild(createTurnElement(ct, cli, cmdsById));
      }
    }
    if (addedIds.length > 0) {
      var sortedAdded = addedIds.slice().sort(function (a, b) {
        return Number((conv.turnsById[a] && conv.turnsById[a].turn) || 0) - Number((conv.turnsById[b] && conv.turnsById[b].turn) || 0);
      });
      var frag = document.createDocumentFragment();
      for (var ai = 0; ai < sortedAdded.length; ai++) {
        var at = conv.turnsById[sortedAdded[ai]];
        if (!at) continue;
        frag.appendChild(createTurnElement(at, cli, cmdsById));
      }
      turnsEl.appendChild(frag);
    }
  }

  function renderFullTurnsList(sessionKey) {
    if (!convOverlayEl) return;
    var turnsEl = convOverlayEl.querySelector(".loa-conv-turns");
    if (!turnsEl) return;
    var conv = ensureConversationState(sessionKey);
    var meta = findConversationMeta(sessionKey);
    renderRemoteTopMeta(conv);

    var cmds = Array.isArray(conv.orderedCommands) ? conv.orderedCommands : [];
    if (conv.loadingInitial && conv.orderedIds.length === 0 && cmds.length === 0) {
      if (turnsEl._loaRenderedSk !== sessionKey || turnsEl._loaRenderedKind !== "loading") {
        turnsEl.innerHTML = '<div class="loa-conv-history-note">正在读取完整对话…</div>';
        turnsEl._loaRenderedSk = sessionKey;
        turnsEl._loaRenderedEpoch = conv.transcript_epoch || null;
        turnsEl._loaRenderedKind = "loading";
      }
      return;
    }
    if (conv.orderedIds.length === 0 && cmds.length === 0) {
      if (turnsEl._loaRenderedSk !== sessionKey || turnsEl._loaRenderedKind !== "empty") {
        turnsEl.innerHTML = '<div class="loa-conv-history-note">暂无可显示的问答轮次。</div>';
        turnsEl._loaRenderedSk = sessionKey;
        turnsEl._loaRenderedEpoch = conv.transcript_epoch || null;
        turnsEl._loaRenderedKind = "empty";
      }
      return;
    }
    remoteState.convListRebuildCount += 1;
    turnsEl.innerHTML = "";
    var inlinedCmdIds = collectInlinedCommandIds(conv);
    var cmdsByAnchor = {};
    for (var ci = 0; ci < cmds.length; ci++) {
      if (inlinedCmdIds[cmds[ci].item_id]) continue;
      var anchor = Number(cmds[ci].after_turn || 0);
      if (!cmdsByAnchor[anchor]) cmdsByAnchor[anchor] = [];
      cmdsByAnchor[anchor].push(cmds[ci]);
    }
    var coalesceAnchorCommands = function (list) {
      if (!Array.isArray(list) || list.length <= 1) return list || [];
      var out = [];
      for (var i = 0; i < list.length; i++) {
        var cur = list[i];
        if (!cur) continue;
        var prev = out.length > 0 ? out[out.length - 1] : null;
        if (prev && prev.kind === "compact" && cur.kind === "compact") {
          var merged = Object.assign({}, prev);
          var prevHasTokens = /[0-9]/.test(String(prev.summary || ""));
          var curHasTokens = /[0-9]/.test(String(cur.summary || ""));
          if (!prevHasTokens && curHasTokens) {
            merged.summary = cur.summary;
            if (cur.pre_tokens != null) merged.pre_tokens = cur.pre_tokens;
            if (cur.post_tokens != null) merged.post_tokens = cur.post_tokens;
          } else if (!merged.summary && cur.summary) {
            merged.summary = cur.summary;
          }
          if ((!merged.output || !String(merged.output).trim()) && cur.output && String(cur.output).trim()) {
            merged.output = cur.output;
          }
          if (cur.is_error) merged.is_error = true;
          out[out.length - 1] = merged;
          continue;
        }
        out.push(cur);
      }
      return out;
    };
    var frag = document.createDocumentFragment();
    var appendCommandsAt = function (anchorNum) {
      var list = coalesceAnchorCommands(cmdsByAnchor[anchorNum]);
      if (!list || list.length === 0) return;
      for (var k = 0; k < list.length; k++) {
        frag.appendChild(createCommandEntryElement(list[k]));
      }
      delete cmdsByAnchor[anchorNum];
    };

    // Markers before Turn 1 appear only when Turn 1 is loaded (or a 0-turn session).
    var firstLoadedTurn =
      conv.orderedIds.length > 0 && conv.turnsById[conv.orderedIds[0]]
        ? Number(conv.turnsById[conv.orderedIds[0]].turn || 0)
        : 0;
    if (firstLoadedTurn === 1 || (conv.orderedIds.length === 0 && (conv.total_turns === 0 || conv.total_turns == null))) {
      appendCommandsAt(0);
    }

    var missing = Array.isArray(conv.missing_turns) ? conv.missing_turns : [];
    var prevTurnNum = 0;
    for (var i = 0; i < conv.orderedIds.length; i++) {
      var turn = conv.turnsById[conv.orderedIds[i]];
      if (!turn) continue;
      if (prevTurnNum > 0 && turn.turn > prevTurnNum + 1) {
        var gapNums = missing.filter(function (n) {
          return n > prevTurnNum && n < turn.turn;
        });
        if (gapNums.length > 0) {
          frag.appendChild(createMissingGapElement(gapNums));
        }
      }
      frag.appendChild(createTurnElement(turn, meta.cli, conv.commandsById));
      var nextTurn = i + 1 < conv.orderedIds.length ? conv.turnsById[conv.orderedIds[i + 1]] : null;
      if (!nextTurn || Number(nextTurn.turn) !== Number(turn.turn)) {
        appendCommandsAt(Number(turn.turn));
      }
      prevTurnNum = turn.turn;
    }

    turnsEl.appendChild(frag);
    turnsEl._loaRenderedSk = sessionKey;
    turnsEl._loaRenderedEpoch = conv.transcript_epoch || null;
    turnsEl._loaRenderedKind = "turns";
  }

  function stagedChoiceKey(sessionKey, stagedContext) {
    if (!stagedContext || !stagedContext.count) return sessionKey;
    var ts = Array.isArray(stagedContext.titles) ? stagedContext.titles.join("|") : "";
    return sessionKey + "|" + stagedContext.count + "|" + ts;
  }

  var maxHeightByWidth = {};
  var PHONE_COMP_MODES = ["reading", "typing", "expanded", "full"];
  var phoneComp = {
    mode: "reading",
    kbdOpen: false,
    wantExpanded: false,
    hwFallback: false,
    needsUser: false,
    maxChars: null,
    pillText: "",
    pillTimer: null,
    lastDeliveredKey: "",
    hwTimer: null,
  };

  function clearPhoneHwTimer() {
    if (phoneComp.hwTimer !== null) {
      clearTimeout(phoneComp.hwTimer);
      phoneComp.hwTimer = null;
    }
  }

  function clearPhonePillTimer() {
    if (phoneComp.pillTimer !== null) {
      clearTimeout(phoneComp.pillTimer);
      phoneComp.pillTimer = null;
    }
  }

  function isIphoneUa() {
    return /iPhone|iPod/i.test((navigator && navigator.userAgent) || "");
  }

  function armPhoneHwFallback(ta) {
    clearPhoneHwTimer();
    if (!isIphoneUa() || phoneComp.kbdOpen) return;
    phoneComp.hwTimer = setTimeout(function () {
      phoneComp.hwTimer = null;
      if (document.activeElement === ta && !phoneComp.kbdOpen) {
        phoneComp.hwFallback = true;
        syncPhoneComposerHeight(ta);
      }
    }, 600);
  }

  function formatReplyCountText(len, maxChars, isPhone) {
    if (isPhone) {
      if (maxChars && maxChars > 0 && len >= Math.ceil(maxChars * 0.8)) {
        return len + " / " + maxChars;
      }
      return "";
    }
    return maxChars ? len + " / " + maxChars : len > 0 ? len + " 字" : "";
  }

  function renderPhoneTuckToggleHtml() {
    return '<button type="button" class="loa-tuck-toggle" data-act="toggleTuckComposer" aria-label="展开输入框" aria-expanded="false" title="展开输入框"><span class="loa-tuck-toggle-ic" aria-hidden="true"><svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 10l4-4 4 4"/></svg></span></button>';
  }

  function renderPhoneReadFabHtml() {
    return (
      '<div class="loa-read-fab">' +
        '<span class="loa-read-pill" aria-live="polite" hidden></span>' +
        '<button type="button" class="loa-read-pencil" data-act="openPhoneCompose" aria-label="编辑回复" title="编辑回复">' +
          '<span class="loa-read-pencil-ic" aria-hidden="true">' +
            '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">' +
              '<path d="M11.6 2.4a1.6 1.6 0 0 1 2.2 2.2L5.6 12.8l-3 .8.8-3 8.2-8.2Z"/>' +
            "</svg>" +
            '<span class="loa-read-dot"></span>' +
          "</span>" +
        "</button>" +
      "</div>"
    );
  }

  function renderPhoneSendButtonHtml(sendDisabled, sendLabel) {
    return (
      '<button type="button" class="loa-reply-send is-icon" data-act="submitRemoteReply" aria-label="发送" title="' +
      esc(sendLabel || "发送") +
      '"' +
      (sendDisabled ? " disabled" : "") +
      ">" +
        '<span class="loa-reply-send-ic" aria-hidden="true">' +
          '<svg width="18" height="18" viewBox="0 0 18 18" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round">' +
            '<path d="M9 14V4"/>' +
            '<path d="M4.5 8.5L9 4l4.5 4.5"/>' +
          "</svg>" +
        "</span>" +
      "</button>"
    );
  }

  function resolvePhoneComposerMode(ta) {
    if (!isTouchPhoneMode() || !convOverlayEl || convOverlayEl.hidden || !remoteState.activeView || !ta) return "full";
    var overLimit = Boolean(phoneComp.maxChars && ta.value.length > phoneComp.maxChars);
    if (phoneComp.needsUser || remoteState.slashMenu.open || remoteState.validationError || overLimit) return "full";
    if (document.activeElement !== ta) return "reading";
    if (!isIphoneUa() || phoneComp.hwFallback) return "full";
    // iOS shifted the page for the keyboard: it ends at the bar and nothing is painted behind the glass.
    if (window.visualViewport && window.visualViewport.offsetTop > 8) return "full";
    return phoneComp.wantExpanded ? "expanded" : "typing";
  }

  function syncPhoneReadFab(ta) {
    if (!convOverlayEl) return;
    var val = ta ? String(ta.value || "") : "";
    var pencil = convOverlayEl.querySelector(".loa-read-pencil");
    if (pencil) pencil.classList.toggle("has-draft", val.trim().length > 0);
    var pill = convOverlayEl.querySelector(".loa-read-pill");
    if (pill) {
      pill.textContent = phoneComp.pillText;
      pill.hidden = !phoneComp.pillText;
    }
  }

  function renderPhoneTuckLine(ta) {
    if (!convOverlayEl || !ta) return;
    var bar = convOverlayEl.querySelector(".loa-reply-bar");
    var val = String(ta.value || "");
    if (bar) bar.classList.toggle("is-has-text", val.trim().length > 0);
    syncPhoneReadFab(ta);
    if (phoneComp.mode !== "typing") return;
    var lineEl = convOverlayEl.querySelector(".loa-tuck-line");
    var track = lineEl && lineEl.firstElementChild;
    if (!track || track.children.length < 3) return;
    var bEl = track.children[0], cEl = track.children[1], aEl = track.children[2];
    if (!val) {
      lineEl.classList.add("is-empty");
      bEl.textContent = "";
      aEl.textContent = "回复…";
      track.style.transform = "";
      return;
    }
    lineEl.classList.remove("is-empty");
    var pos = ta.selectionDirection === "backward" ? ta.selectionStart : ta.selectionEnd;
    pos = typeof pos === "number" && Number.isFinite(pos) ? Math.max(0, Math.min(val.length, pos)) : val.length;
    var clean = function (s) { return s.replace(/\r\n|\r|\n/g, "↵").replace(/\t/g, " "); };
    var beforeStr = clean(val.slice(Math.max(0, pos - 48), pos));
    var afterStr = clean(val.slice(pos, Math.min(val.length, pos + 48)));
    if (bEl.textContent !== beforeStr) bEl.textContent = beforeStr;
    if (aEl.textContent !== afterStr) aEl.textContent = afterStr;
    var boxW = lineEl.clientWidth, trackW = track.scrollWidth;
    if (boxW <= 0) return;
    if (trackW <= boxW) {
      track.style.transform = "translateX(" + Math.round((boxW - trackW) / 2) + "px)";
      return;
    }
    var targetX = afterStr.length === 0 ? boxW - 6 - (cEl.offsetWidth || 2) : Math.round(boxW * 0.62);
    track.style.transform = "translateX(" + Math.round(Math.max(boxW - trackW - 4, Math.min(4, targetX - cEl.offsetLeft))) + "px)";
  }

  function openPhoneComposeFromReading(taOpt) {
    var ta = taOpt || (convOverlayEl && !convOverlayEl.hidden && convOverlayEl.querySelector(".loa-reply-textarea"));
    if (!ta) return;
    phoneComp.wantExpanded = false;
    phoneComp.hwFallback = false;
    try {
      ta.focus({ preventScroll: true });
      ta.setSelectionRange(ta.value.length, ta.value.length);
    } catch (_e) {}
    armPhoneHwFallback(ta);
    syncPhoneComposerHeight(ta);
  }

  function toggleTuckComposer() {
    var ta = convOverlayEl && !convOverlayEl.hidden && convOverlayEl.querySelector(".loa-reply-textarea");
    if (!ta || (phoneComp.mode !== "typing" && phoneComp.mode !== "expanded")) return;
    phoneComp.wantExpanded = phoneComp.mode === "typing";
    syncPhoneComposerHeight(ta);
  }

  function getVisibleViewportHeight() {
    var vv = window.visualViewport;
    var h =
      vv && vv.height > 0
        ? vv.height
        : window.innerHeight || document.documentElement.clientHeight || 600;
    if (convOverlayEl && !convOverlayEl.hidden && convOverlayEl.clientHeight > 0 && phoneComp.mode !== "typing") {
      h = Math.min(h, convOverlayEl.clientHeight);
    }
    return Math.max(160, Math.round(h));
  }

  function captureTranscriptAnchor() {
    var scrollEl = convOverlayEl && convOverlayEl.querySelector(".loa-conv-scroll");
    if (!scrollEl) return null;
    var prevTop = scrollEl.scrollTop;
    var prevMax = Math.max(0, scrollEl.scrollHeight - scrollEl.clientHeight);
    return {
      el: scrollEl,
      prevTop: prevTop,
      wasAtEnd: prevMax - prevTop <= 12,
    };
  }

  function restoreTranscriptAnchor(anchor) {
    if (!anchor || !anchor.el) return;
    var el = anchor.el;
    if (anchor.wasAtEnd) {
      el.scrollTop = el.scrollHeight;
    } else {
      el.scrollTop = anchor.prevTop;
    }
    el._loaLastScrollTop = el.scrollTop;
  }

  function syncPhoneComposerHeight(taOpt, anchorOpt) {
    if (!isTouchPhoneMode() || !convOverlayEl || convOverlayEl.hidden) return;
    var ta = taOpt || convOverlayEl.querySelector(".loa-reply-textarea");
    var dock = convOverlayEl.querySelector(".loa-reply-dock");
    var box = convOverlayEl.querySelector(".loa-reply-box");
    if (!ta || !dock || !box) return;

    var anchor = anchorOpt || captureTranscriptAnchor();
    var mode = resolvePhoneComposerMode(ta);
    phoneComp.mode = mode;
    for (var mi = 0; mi < PHONE_COMP_MODES.length; mi++) {
      convOverlayEl.classList.toggle("loa-c-" + PHONE_COMP_MODES[mi], PHONE_COMP_MODES[mi] === mode);
    }
    var toggleBtn = dock.querySelector(".loa-tuck-toggle");
    if (toggleBtn) {
      toggleBtn.setAttribute("aria-expanded", mode === "expanded" ? "true" : "false");
      toggleBtn.setAttribute("aria-label", mode === "expanded" ? "收起到输入栏" : "展开输入框");
      toggleBtn.title = mode === "expanded" ? "收起到输入栏" : "展开输入框";
    }
    if (mode === "reading" || mode === "typing") {
      ta.style.height = ta.style.maxHeight = ta.style.overflowY = "";
      renderPhoneTuckLine(ta);
      restoreTranscriptAnchor(anchor);
      return;
    }
    renderPhoneTuckLine(ta);

    var oneLineH = 40;
    var visibleH = getVisibleViewportHeight();
    var boxStyle = getComputedStyle(box);
    var boxPadV = (parseFloat(boxStyle.paddingTop) || 0) + (parseFloat(boxStyle.paddingBottom) || 0);
    var maxTaH = Math.max(oneLineH, Math.floor(visibleH * 0.5) - Math.round(boxPadV));
    ta.style.maxHeight = maxTaH + "px";

    var isFocused = document.activeElement === ta;
    if (!isFocused || !ta.value) {
      ta.style.height = oneLineH + "px";
      ta.style.overflowY = "hidden";
      if (!isFocused || !ta.value) {
        ta.scrollTop = 0;
      }
      restoreTranscriptAnchor(anchor);
      return;
    }

    var prevTaScrollTop = ta.scrollTop;
    var prevTaHeight = ta.offsetHeight || oneLineH;
    var prevTaScrollHeight = ta.scrollHeight;
    var wasAtTaBottom = prevTaScrollTop + prevTaHeight >= prevTaScrollHeight - 6;
    var prevDockH = dock.offsetHeight;

    // Lock dock minHeight during measurement so the transcript flex sibling never jumps mid-frame.
    dock.style.minHeight = prevDockH + "px";
    ta.style.height = oneLineH + "px";
    var neededH = ta.scrollHeight;
    var targetH = Math.max(oneLineH, Math.min(maxTaH, neededH));
    var overflows = neededH > maxTaH + 1;
    ta.style.height = targetH + "px";
    ta.style.overflowY = overflows ? "auto" : "hidden";
    dock.style.minHeight = "";

    if (overflows) {
      var caretAtEnd =
        isFocused &&
        typeof ta.selectionStart === "number" &&
        typeof ta.selectionEnd === "number" &&
        ta.selectionStart === ta.value.length &&
        ta.selectionEnd === ta.value.length;
      if (caretAtEnd && wasAtTaBottom) {
        ta.scrollTop = ta.scrollHeight;
      } else {
        ta.scrollTop = prevTaScrollTop;
      }
    } else {
      ta.scrollTop = 0;
    }
    restoreTranscriptAnchor(anchor);
  }

  function renderRemoteReplyDock(preEvaluated) {
    if (!convOverlayEl || !remoteState.activeView || !Remote) return;
    var dock = convOverlayEl.querySelector(".loa-reply-dock");
    if (!dock) return;
    var view = remoteState.activeView;
    var isTaskRound = view.kind === "task_round";
    var isPhone = isTouchPhoneMode();
    var targetId = isTaskRound ? view.roundId : view.sessionKey;
    var draftKey = (isTaskRound ? "remote-round:" : "remote-reply:") + targetId;
    var curText = Object.prototype.hasOwnProperty.call(ui.drafts, draftKey) ? ui.drafts[draftKey] : "";
    var evCtx = !isTaskRound ? preEvaluated || evaluateActiveSessionUi(view.sessionKey) : null;
    var metaObj = isTaskRound ? findTaskRoundMeta(view.roundId) : (evCtx && evCtx.meta) || findConversationMeta(view.sessionKey);
    var cli = metaObj.cli;
    var activeReceipt =
      !isTaskRound && evCtx
        ? evCtx.receipt
        : Remote.getActiveReceiptForTarget(remoteState.receipts, targetId, remoteState.resolvedUnconfirmed);
    var rcptSummary = activeReceipt ? Remote.formatReceiptSummary(activeReceipt) : null;
    var outboxOp = activeReceipt && remoteState.outbox[activeReceipt.reply_id];

    var receiptHtml = "";
    if (activeReceipt && rcptSummary) {
      var keptTextHtml =
        (rcptSummary.bucket === "unconfirmed" || rcptSummary.bucket === "unsent") && outboxOp && outboxOp.text
          ? '<div class="loa-receipt-kept">' + esc(outboxOp.text) + "</div>"
          : "";
      var rcptActs = [];
      if (rcptSummary.canCancel) {
        var isCancelling = Boolean(remoteState.cancellingByReplyId[activeReceipt.reply_id]);
        rcptActs.push(
          '<button type="button" class="loa-reply-action-btn" data-act="cancelRemoteReply" data-reply-id="' +
            esc(activeReceipt.reply_id) +
            '"' +
            (isCancelling ? " disabled" : "") +
            ">" +
            (isCancelling ? "正在取消…" : "取消发送") +
            "</button>"
        );
      }
      if (outboxOp && outboxOp.text && (rcptSummary.bucket === "unconfirmed" || rcptSummary.bucket === "unsent")) {
        rcptActs.push(
          '<button type="button" class="loa-reply-action-btn" data-act="copyOutboxText" data-reply-id="' +
            esc(activeReceipt.reply_id) +
            '">复制原文</button>'
        );
        rcptActs.push(
          '<button type="button" class="loa-reply-action-btn" data-act="restoreOutboxText" data-reply-id="' +
            esc(activeReceipt.reply_id) +
            '" data-draft-key="' +
            esc(draftKey) +
            '">放回输入框</button>'
        );
      }
      if (rcptSummary.needsResolve && !remoteState.resolvedUnconfirmed[activeReceipt.reply_id]) {
        rcptActs.push(
          '<button type="button" class="loa-reply-action-btn is-primary" data-act="resolveRemoteReply" data-reply-id="' +
            esc(activeReceipt.reply_id) +
            '">已知晓，解除锁定</button>'
        );
      }
      receiptHtml =
        '<div class="loa-reply-status-strip is-' +
        esc(rcptSummary.tone) +
        '" data-receipt-state="' +
        esc(activeReceipt.state) +
        '" data-receipt-id="' +
        esc(activeReceipt.reply_id) +
        '">' +
          '<span class="loa-receipt-badge">' + esc(rcptSummary.label) + "</span>" +
          (rcptSummary.detail ? '<span class="loa-receipt-detail">' + esc(rcptSummary.detail) + "</span>" : "") +
          (rcptActs.length ? '<span class="loa-receipt-acts">' + rcptActs.join("") + "</span>" : "") +
          keptTextHtml +
        "</div>";
    }

    var evalRes;
    var stagedHtml = "";
    var holdNoticeHtml = "";
    var phoneWarnHtml = "";
    var maxChars = null;
    var sendDisabled = false;
    var sendLabel = "发送";
    var placeholder = isPhone
      ? formatPhoneReplyPlaceholder(metaObj.title)
      : isTaskRound
      ? "向当前执行轮次补充说明或修正要求…"
      : "输入回复内容…";

    if (isTaskRound) {
      evalRes = Remote.evaluateTaskRoundUi({
        online: remoteState.online,
        syncingLive: Boolean(remoteState.online && !remoteState.liveSynced),
        taskRound: remoteState.task_rounds[view.roundId] || null,
      });
      maxChars = evalRes.maxChars;
      sendLabel = evalRes.buttonLabel;
      sendDisabled = !evalRes.canSend;
      if (sendDisabled && /^\/(?:usage|quota)\s*$/i.test(String(curText || "").trim())) {
        sendDisabled = false;
      }
      if (evalRes.reason) {
        holdNoticeHtml = '<div class="loa-reply-status-strip">' + esc(evalRes.reason) + "</div>";
      }
    } else {
      var stgKey = evCtx.stagedKey;
      var pickedVal = evCtx.pickedVal;
      evalRes = evCtx.evalRes;
      maxChars = evalRes.maxChars;
      sendLabel = evalRes.buttonLabel;
      sendDisabled = !evalRes.canSend;
      if (sendDisabled && /^\/(?:usage|quota)\s*$/i.test(String(curText || "").trim())) {
        sendDisabled = false;
      }
      if (evalRes.stagedContext && evalRes.stagedContext.count > 0) {
        var titles = Array.isArray(evalRes.stagedContext.titles) ? evalRes.stagedContext.titles : [];
        stagedHtml =
          '<div class="loa-staged-box" data-staged-count="' +
          esc(evalRes.stagedContext.count) +
          '">' +
            '<div class="loa-staged-box-hdr">该会话有 ' +
            esc(evalRes.stagedContext.count) +
            " 项待附上下文（请选择是否随本条回复一起附上）</div>" +
            (titles.length
              ? '<div class="loa-staged-titles">' +
                titles.map(function (t) { return "<span>· " + esc(t) + "</span>"; }).join("") +
                "</div>"
              : "") +
            '<div class="loa-staged-choices">' +
              '<button type="button" class="loa-choice-chip' +
              (pickedVal === true ? " is-picked" : "") +
              '" data-act="pickStagedChoice" data-session-key="' +
              esc(view.sessionKey) +
              '" data-staged-key="' +
              esc(stgKey) +
              '" data-val="true">附带这 ' +
              esc(evalRes.stagedContext.count) +
              " 项发送</button>" +
              '<button type="button" class="loa-choice-chip' +
              (pickedVal === false ? " is-picked" : "") +
              '" data-act="pickStagedChoice" data-session-key="' +
              esc(view.sessionKey) +
              '" data-staged-key="' +
              esc(stgKey) +
              '" data-val="false">不附带，仅发送我的回复</button>' +
            "</div>" +
          "</div>";
        if (pickedVal !== true && pickedVal !== false) {
          sendDisabled = true;
          sendLabel = "请先选择是否附带";
        }
      }
      if (!evalRes.canSend || evalRes.mode === "after_turn") {
        if (evalRes.reasons && evalRes.reasons.length > 0 && !evalRes.blockedByInFlight) {
          var reopenBtnHtml =
            evalRes.offerReopen
              ? '<span class="loa-receipt-acts"><button type="button" class="loa-reply-action-btn is-primary" data-act="reopenFromConversation" data-session-key="' +
                esc(view.sessionKey) +
                '" data-replace-ineligible="' +
                (evalRes.replaceIneligible ? "1" : "0") +
                '">重新打开</button></span>'
              : "";
          holdNoticeHtml =
            '<div class="loa-reply-status-strip' +
            (evalRes.mode === "after_turn" ? " is-wait" : "") +
            '">' +
            '<span class="loa-receipt-detail">' +
            esc(evalRes.reasons[0]) +
            "</span>" +
            reopenBtnHtml +
            "</div>";
        }
      }
      if (isPhone) {
        var convForWarn = ensureConversationState(view.sessionKey);
        var isBehindSnap = Boolean(
          Remote &&
            typeof Remote.isConversationBehindSnapshot === "function" &&
            Remote.isConversationBehindSnapshot(convForWarn, evCtx && evCtx.live ? evCtx.live : null)
        );
        if (convForWarn.error) {
          phoneWarnHtml += '<div class="loa-reply-status-strip is-bad"><span class="loa-receipt-detail">' + esc(convForWarn.error) + "</span></div>";
        } else if (convForWarn.rewoundNotice) {
          phoneWarnHtml += '<div class="loa-reply-status-strip is-wait"><span class="loa-receipt-detail">' + esc(convForWarn.rewoundNotice) + "</span></div>";
        } else if (isBehindSnap && !holdNoticeHtml) {
          phoneWarnHtml += '<div class="loa-reply-status-strip"><span class="loa-receipt-detail">正在更新最新内容…</span></div>';
        } else if (remoteState.online && (remoteState.stateStale || remoteState.stale) && !holdNoticeHtml) {
          phoneWarnHtml += '<div class="loa-reply-status-strip is-unconfirmed"><span class="loa-receipt-detail">' + staleTitle() + "（" + esc(formatSnapshotAgeText(remoteState.built_at) || "较早时间") + "），发送前请确认最新进展。</span></div>";
        }
      }
    }

    var validationErrHtml =
      isPhone && remoteState.validationError
        ? '<div class="loa-reply-status-strip is-bad loa-reply-err-strip"><span class="loa-receipt-detail">' +
          esc(remoteState.validationError) +
          "</span></div>"
        : "";

    var keyHint = isPhone
      ? ""
      : remoteState.validationError
      ? '<span class="loa-reply-hint is-err">' + esc(remoteState.validationError) + "</span>"
      : '<span class="loa-reply-hint">Enter 发送 · Shift+Enter 换行</span>';

    var sendingOnly = Boolean(evalRes && evalRes.blockedByInFlight && rcptSummary && rcptSummary.bucket === "sending");
    phoneComp.needsUser = Boolean(
      (rcptSummary && (rcptSummary.bucket === "unconfirmed" || rcptSummary.bucket === "unsent" || rcptSummary.canCancel)) ||
      stagedHtml ||
      (!isTaskRound && evCtx && evCtx.live && evCtx.live.input_state === "approval") ||
      (!isTaskRound && convForWarn && (convForWarn.error || convForWarn.rewoundNotice || (remoteState.online && (remoteState.stateStale || remoteState.stale)))) ||
      remoteState.validationError ||
      (!evalRes.canSend && !sendingOnly)
    );
    phoneComp.maxChars = maxChars || null;
    if (isPhone) {
      if (sendingOnly) {
        clearPhonePillTimer();
        phoneComp.pillText = (activeReceipt && activeReceipt.command_phase === "compacting" && rcptSummary && rcptSummary.label) || "发送中";
      } else if (rcptSummary && rcptSummary.bucket === "delivered" && activeReceipt) {
        var delivKey = activeReceipt.reply_id + ":" + activeReceipt.receipt_rev;
        if (phoneComp.lastDeliveredKey !== delivKey) {
          phoneComp.lastDeliveredKey = delivKey;
          var ageMs = activeReceipt.updated_at ? Date.now() - Date.parse(activeReceipt.updated_at) : 0;
          if (!Number.isFinite(ageMs) || ageMs < 15000) {
            phoneComp.pillText = activeReceipt.is_command
              ? (rcptSummary.detail ? rcptSummary.label + " " + rcptSummary.detail : rcptSummary.label) || "已送达"
              : "已送达";
            clearPhonePillTimer();
            phoneComp.pillTimer = setTimeout(function () {
              phoneComp.pillTimer = null;
              phoneComp.pillText = "";
              syncPhoneReadFab(convOverlayEl && convOverlayEl.querySelector(".loa-reply-textarea"));
            }, 2600);
          }
        }
      } else {
        clearPhonePillTimer();
        phoneComp.pillText = "";
      }
    }

    var topStripHtml = receiptHtml + phoneWarnHtml + holdNoticeHtml + stagedHtml + validationErrHtml;

    var existingTa = dock.querySelector(".loa-reply-textarea");
    var existingTop = dock.querySelector(".loa-reply-top");
    var existingBox = dock.querySelector(".loa-reply-box");
    var existingBar = dock.querySelector(".loa-reply-bar");
    var sameDraftTarget = Boolean(
      existingTa &&
        existingTop &&
        existingBox &&
        existingBar &&
        existingTa.getAttribute("data-draft-key") === draftKey
    );

    if (sameDraftTarget) {
      if (existingTa.value !== curText) {
        curText = existingTa.value;
        ui.drafts[draftKey] = curText;
      }
      var liveCountText = formatReplyCountText(curText.length, maxChars, isPhone);
      var liveOverLimit = Boolean(maxChars && curText.length > maxChars);
      var topAnchor = isPhone ? captureTranscriptAnchor() : null;
      dock.setAttribute("data-cli", cli);
      if (existingTop.innerHTML !== topStripHtml) {
        existingTop.innerHTML = topStripHtml;
      }
      existingBox.classList.toggle("is-disabled", Boolean(sendDisabled));
      if (existingTa.placeholder !== placeholder) {
        existingTa.placeholder = placeholder;
      }
      if (isPhone) {
        var existingSendBtn = existingBar.querySelector(".loa-reply-send.is-icon");
        var existingCountEl = existingBar.querySelector(".loa-reply-count");
        if (existingSendBtn && existingCountEl) {
          existingCountEl.textContent = liveCountText;
          existingCountEl.hidden = !liveCountText;
          existingCountEl.classList.toggle("is-over", liveOverLimit);
          existingSendBtn.disabled = Boolean(sendDisabled);
          existingSendBtn.title = sendLabel || "发送";
        } else {
          existingBar.innerHTML =
            '<span class="loa-reply-count' +
            (liveOverLimit ? " is-over" : "") +
            '"' +
            (liveCountText ? "" : " hidden") +
            ">" +
            esc(liveCountText) +
            "</span>" +
            renderPhoneTuckToggleHtml() +
            renderPhoneSendButtonHtml(sendDisabled, sendLabel);
        }
        syncPhoneComposerHeight(existingTa, topAnchor);
      } else {
        existingBar.innerHTML =
          keyHint +
          (liveCountText ? '<span class="loa-reply-count">' + esc(liveCountText) + "</span>" : "") +
          '<button type="button" class="loa-reply-send" data-act="submitRemoteReply"' +
          (sendDisabled ? " disabled" : "") +
          ">" +
          esc(sendLabel) +
          "</button>";
      }
      return;
    }

    var countText = formatReplyCountText(curText.length, maxChars, isPhone);
    var overLimit = Boolean(maxChars && curText.length > maxChars);
    var hadFocus = Boolean(existingTa && document.activeElement === existingTa);
    var selStart = hadFocus ? existingTa.selectionStart : null;
    var selEnd = hadFocus ? existingTa.selectionEnd : null;

    var barInnerHtml = isPhone
      ? '<span class="loa-reply-count' +
        (overLimit ? " is-over" : "") +
        '"' +
        (countText ? "" : " hidden") +
        ">" +
        esc(countText) +
        "</span>" +
        renderPhoneTuckToggleHtml() +
        renderPhoneSendButtonHtml(sendDisabled, sendLabel)
      : keyHint +
        (countText ? '<span class="loa-reply-count">' + esc(countText) + "</span>" : "") +
        '<button type="button" class="loa-reply-send" data-act="submitRemoteReply"' +
        (sendDisabled ? " disabled" : "") +
        ">" +
        esc(sendLabel) +
        "</button>";

    dock.setAttribute("data-cli", cli);
    dock.innerHTML =
      '<div class="loa-reply-inner">' +
        '<div class="loa-reply-top">' +
          topStripHtml +
        "</div>" +
        '<div class="loa-slash-menu" role="listbox" aria-label="可用斜杠命令" hidden></div>' +
        '<div class="loa-reply-box' + (sendDisabled ? " is-disabled" : "") + '">' +
          '<label class="loa-sr-only" for="loa-reply-textarea">回复输入框</label>' +
          '<textarea id="loa-reply-textarea" class="loa-reply-textarea" rows="' +
          (isPhone ? "1" : "2") +
          '" autocomplete="off" data-lpignore="true" data-draft-key="' +
          esc(draftKey) +
          '" data-remote-draft="1" placeholder="' +
          esc(placeholder) +
          '" aria-label="回复输入框">' +
          esc(curText) +
          "</textarea>" +
          '<div class="loa-reply-bar">' +
            barInnerHtml +
          "</div>" +
        "</div>" +
        (isPhone
          ? renderPhoneReadFabHtml() +
            '<div class="loa-tuck-line" aria-hidden="true"><span class="loa-tuck-track"><span class="loa-tuck-before"></span><span class="loa-tuck-caret"></span><span class="loa-tuck-after"></span></span></div>'
          : "") +
      "</div>";

    var nextTa = dock.querySelector(".loa-reply-textarea");
    if (nextTa) {
      if (nextTa.value !== curText) nextTa.value = curText;
      if (hadFocus) {
        try {
          nextTa.focus({ preventScroll: true });
          if (typeof selStart === "number") nextTa.setSelectionRange(selStart, selEnd != null ? selEnd : selStart);
        } catch (_e) {}
      }
      if (isPhone) syncPhoneComposerHeight(nextTa);
    }
  }

  function mountRemoteOverlayShell() {
    if (!convOverlayEl) return;
    if (!convOverlayEl.querySelector(".loa-conv-scroll")) {
      convOverlayEl.innerHTML =
        '<header class="loa-conv-hdr"></header>' +
        '<div class="loa-conv-notices"></div>' +
        '<div class="loa-conv-stage">' +
          '<div class="loa-conv-scroll">' +
            '<div class="loa-conv-top-meta"></div>' +
            '<div class="loa-conv-turns"></div>' +
          "</div>" +
          '<button type="button" class="loa-conv-jump-bottom" data-act="jumpConvBottom" hidden>有新回复 ↓</button>' +
        "</div>" +
        '<footer class="loa-reply-dock"></footer>';

      var scrollEl = convOverlayEl.querySelector(".loa-conv-scroll");
      if (scrollEl) {
        scrollEl._loaLastScrollTop = 0;
        scrollEl.addEventListener(
          "scroll",
          function () {
            if (!remoteState.activeView || remoteState.activeView.kind !== "conversation") return;
            var curTop = scrollEl.scrollTop;
            var prevTop = typeof scrollEl._loaLastScrollTop === "number" ? scrollEl._loaLastScrollTop : curTop;
            scrollEl._loaLastScrollTop = curTop;
            var sk = remoteState.activeView.sessionKey;
            var conv = remoteState.conversations[sk];
            if (curTop < 120 && curTop < prevTop && conv && conv.older_cursor && !conv.loadingOlder) {
              requestOlderTurns(sk);
            }
            var nearBottom = scrollEl.scrollHeight - curTop - scrollEl.clientHeight < 64;
            if (nearBottom && remoteState.hasNewBelow) {
              remoteState.hasNewBelow = false;
              var jb = convOverlayEl.querySelector(".loa-conv-jump-bottom");
              if (jb) jb.hidden = true;
            }
          },
          { passive: true }
        );
      }

      installOverlayTouchGuard(convOverlayEl, { allowEdgeSwipeBack: true });
      var keepFocusTap = null;
      // The pencil is left to the native click: when the keyboard's own key closed it, iOS also took the focus from
      // the whole page, and only a native tap gives it back. A scripted focus alone would open no keyboard.
      var keepSel = ".loa-tuck-toggle, .loa-reply-send.is-icon";
      convOverlayEl.addEventListener("mousedown", function (ev) {
        if (ev.target && ev.target.closest && ev.target.closest(keepSel)) ev.preventDefault();
      }, true);
      convOverlayEl.addEventListener("touchstart", function (ev) {
        var one = ev.touches && ev.touches.length === 1 && ev.target && ev.target.closest;
        var btn = one && (ev.target.closest(keepSel) || ev.target.closest(".loa-reply-textarea"));
        if (btn && btn === document.activeElement) btn = null;
        keepFocusTap = btn && !btn.disabled ? { el: btn, x: ev.touches[0].clientX, y: ev.touches[0].clientY, t: Date.now() } : null;
      }, { capture: true, passive: true });
      convOverlayEl.addEventListener("touchend", function (ev) {
        var tap = keepFocusTap;
        keepFocusTap = null;
        var ct = tap && !tap.el.disabled && ev.changedTouches && ev.changedTouches[0];
        if (!ct || Math.hypot(ct.clientX - tap.x, ct.clientY - tap.y) > 16) return;
        if (tap.el.classList.contains("loa-reply-textarea")) {
          // A native tap makes iOS centre the field and push the page up; a scripted focus with preventScroll does not.
          if (Date.now() - tap.t > 450 || !ev.cancelable || !document.hasFocus()) return;
          ev.preventDefault();
          openPhoneComposeFromReading(tap.el);
          return;
        }
        if (ev.cancelable) ev.preventDefault();
        var act = tap.el.getAttribute("data-act");
        if (act === "toggleTuckComposer") toggleTuckComposer();
        else submitCurrentRemoteReply();
      }, { capture: true, passive: false });
    }
  }

  function scrollConversationToBottom() {
    if (!convOverlayEl) return;
    var scrollEl = convOverlayEl.querySelector(".loa-conv-scroll");
    if (scrollEl) {
      scrollEl.scrollTop = scrollEl.scrollHeight;
      scrollEl._loaLastScrollTop = scrollEl.scrollTop;
    }
    remoteState.hasNewBelow = false;
    var jb = convOverlayEl.querySelector(".loa-conv-jump-bottom");
    if (jb) jb.hidden = true;
  }

  function encodeConversationCursorClient(epoch, beforeTurn) {
    try {
      var json = JSON.stringify({ e: String(epoch), b: Number(beforeTurn) });
      var bytes = new TextEncoder().encode(json);
      var bin = "";
      for (var i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
      return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
    } catch (_e) {
      return null;
    }
  }

  function requestConversationPage(sessionKey, opts) {
    var o = opts || {};
    var conv = ensureConversationState(sessionKey);
    var reqId = "req_" + (++remoteState.readSeq) + "_" + Date.now();
    var mode = o.before_cursor ? "older" : o.reset ? "reset" : "initial";
    if (mode === "older") conv.loadingOlder = true;
    else conv.loadingInitial = true;
    remoteState.pendingReads[reqId] = { sessionKey: sessionKey, mode: mode, missingRange: Boolean(o.missing_range) };
    renderRemoteTopMeta(conv);
    var req = {
      v: 1,
      request_id: reqId,
      session_key: sessionKey,
      limit: Number(o.limit) > 0 ? Number(o.limit) : 30,
    };
    if (o.reset) req.reset = true;
    if (o.missing_range) req.missing_range = true;
    if (o.trigger) req.trigger = o.trigger;
    if (typeof o.startedAtMs === "number" && Number.isFinite(o.startedAtMs)) {
      req.started_at_ms = o.startedAtMs;
    }
    var knownEpoch =
      o.transcript_epoch ||
      (!o.reset
        ? conv.transcript_epoch ||
          (remoteState.sessions[sessionKey] &&
            remoteState.sessions[sessionKey].version &&
            remoteState.sessions[sessionKey].version.transcript_epoch) ||
          null
        : null);
    if (knownEpoch) req.transcript_epoch = knownEpoch;
    if (o.before_cursor) req.before_cursor = o.before_cursor;
    post({ type: "remote.readConversation", request: req });
  }

  function requestOlderTurns(sessionKey) {
    var conv = ensureConversationState(sessionKey);
    if (!conv.older_cursor || conv.loadingOlder) return;
    requestConversationPage(sessionKey, {
      transcript_epoch: conv.transcript_epoch || undefined,
      before_cursor: conv.older_cursor,
      limit: 30,
    });
  }

  function openConversationView(sessionKey, opts) {
    if (!sessionKey || !convOverlayEl) return;
    var o = opts || {};
    closeMenu();
    closeModal();
    if (ui.openPeekId) closePeek();
    remoteState.validationError = "";
    remoteState.hasNewBelow = false;
    var prev = remoteState.activeView;
    remoteState.activeView = { kind: "conversation", sessionKey: sessionKey };
    if (!prev && typeof window.history !== "undefined" && typeof window.history.pushState === "function" && isTouchPhoneMode()) {
      try {
        window.history.pushState({ loaConv: sessionKey }, "");
        remoteState.pushedHistory = true;
      } catch (_e) {}
    }

    mountRemoteOverlayShell();
    convOverlayEl.hidden = false;
    syncDocumentScrollLock();
    markOpenConversationRead();

    var conv = ensureConversationState(sessionKey);
    var preloadedDiff = null;
    if (o.preloadedPage && Remote) {
      preloadedDiff = Remote.applyConversationPage(conv, o.preloadedPage, "initial");
    } else if (!o.skipRead && conv.orderedIds.length === 0 && (!conv.orderedCommands || conv.orderedCommands.length === 0)) {
      conv.loadingInitial = true;
    }
    renderActiveRemoteView();
    var turnsElOpen = convOverlayEl.querySelector(".loa-conv-turns");
    var alreadyRenderedSame = Boolean(
      turnsElOpen &&
        turnsElOpen._loaRenderedSk === sessionKey &&
        turnsElOpen._loaRenderedKind === "turns" &&
        turnsElOpen._loaRenderedEpoch === (conv.transcript_epoch || null)
    );
    if (alreadyRenderedSame && !preloadedDiff) {
      renderRemoteTopMeta(conv);
    } else if (
      alreadyRenderedSame &&
      preloadedDiff &&
      !preloadedDiff.epochChanged &&
      !preloadedDiff.commandsChanged &&
      !preloadedDiff.missingChanged &&
      preloadedDiff.changedIds.length === 0 &&
      preloadedDiff.addedIds.length === 0 &&
      preloadedDiff.prependedIds.length === 0
    ) {
      renderRemoteTopMeta(conv);
    } else if (alreadyRenderedSame && preloadedDiff && canPatchTurnsInPlace(turnsElOpen, conv, sessionKey, preloadedDiff, "initial")) {
      var metaOpen = findConversationMeta(sessionKey);
      renderRemoteTopMeta(conv);
      patchTurnsInPlace(turnsElOpen, conv, metaOpen.cli, preloadedDiff.changedIds, preloadedDiff.addedIds);
    } else {
      renderFullTurnsList(sessionKey);
    }
    scrollConversationToBottom();

    post({ type: "remote.watchConversation", session_key: sessionKey });
    var cachedCmds = remoteState.commandsBySession[sessionKey];
    post({
      type: "remote.listCommands",
      session_key: sessionKey,
      request_id: "cmd_" + Date.now(),
      if_none_match: cachedCmds ? cachedCmds.content_hash : undefined,
    });
    if (o.skipRead) {
      return;
    }
    var liveVer =
      remoteState.sessions[sessionKey] && remoteState.sessions[sessionKey].version
        ? remoteState.sessions[sessionKey].version
        : null;
    var epochMismatch = Boolean(
      liveVer &&
        liveVer.transcript_epoch &&
        conv.transcript_epoch &&
        liveVer.transcript_epoch !== conv.transcript_epoch
    );
    // Always ask the relay/host when opening so cached text paints immediately while relay confirms or updates in 1 hop.
    requestConversationPage(sessionKey, {
      limit: 30,
      reset: epochMismatch,
      trigger: o.trigger || "switch",
      startedAtMs: typeof o.startedAtMs === "number" ? o.startedAtMs : undefined,
      transcript_epoch:
        !epochMismatch
          ? conv.transcript_epoch || (liveVer && liveVer.transcript_epoch) || undefined
          : undefined,
    });
  }

  function openTaskRoundView(roundId, workId) {
    if (!roundId || !convOverlayEl) return;
    closeMenu();
    closeModal();
    if (ui.openPeekId) closePeek();
    remoteState.validationError = "";
    var tm = findTaskRoundMeta(roundId);
    var resolvedWork = workId || (remoteState.task_rounds[roundId] && remoteState.task_rounds[roundId].work_id) || tm.workId || roundId;
    var prev = remoteState.activeView;
    remoteState.activeView = { kind: "task_round", roundId: roundId, workId: resolvedWork };
    if (!prev && typeof window.history !== "undefined" && typeof window.history.pushState === "function" && isTouchPhoneMode()) {
      try {
        window.history.pushState({ loaTaskRound: roundId }, "");
        remoteState.pushedHistory = true;
      } catch (_e) {}
    }

    mountRemoteOverlayShell();
    convOverlayEl.hidden = false;
    syncDocumentScrollLock();

    renderActiveRemoteView();
    var topMeta = convOverlayEl.querySelector(".loa-conv-top-meta");
    if (topMeta) topMeta.innerHTML = "";
    var turnsEl = convOverlayEl.querySelector(".loa-conv-turns");
    if (turnsEl) {
      turnsEl._loaRenderedSk = null;
      turnsEl._loaRenderedEpoch = null;
      turnsEl._loaRenderedKind = "task_round";
      turnsEl.innerHTML =
        '<article class="loa-turn"><div class="loa-turn-meta"><span class="loa-turn-num">执行中的后台任务</span></div><div class="loa-turn-assistant loa-md">' +
        (tm.excerpt && Remote ? Remote.renderInertMarkdown(tm.excerpt) : "<p class=\"loa-md-p soft\">消息会直接发给这一轮后台任务（上限 4000 字），轮次结束后不会带入下一轮。</p>") +
        "</div></article>";
    }
  }

  function closeRemoteView(fromPopState) {
    if (!remoteState.activeView) return;
    hideSlashMenu();
    clearPhoneHwTimer();
    clearPhonePillTimer();
    phoneComp.wantExpanded = phoneComp.hwFallback = false;
    phoneComp.pillText = "";
    phoneComp.mode = "reading";
    if (convOverlayEl) {
      for (var ci = 0; ci < PHONE_COMP_MODES.length; ci++) convOverlayEl.classList.remove("loa-c-" + PHONE_COMP_MODES[ci]);
    }
    flushPersistedRemoteState();
    var wasConv = remoteState.activeView.kind === "conversation";
    var hadPush = remoteState.pushedHistory;
    remoteState.activeView = null;
    remoteState.pushedHistory = false;
    remoteState.validationError = "";
    if (convOverlayEl) {
      if (document.activeElement && convOverlayEl.contains(document.activeElement) && typeof document.activeElement.blur === "function") {
        try {
          document.activeElement.blur();
        } catch (_e) {}
      }
      convOverlayEl.hidden = true;
    }
    syncDocumentScrollLock();
    // Item 11: Render deferred background list update once on close, keeping scroll position and folds intact.
    if (ui.deferredBackgroundRender) {
      ui.deferredBackgroundRender = false;
      var nextDeferredStyle = ui.deferredStyle;
      ui.deferredStyle = null;
      if (nextDeferredStyle && nextDeferredStyle !== ui.style) {
        applyStyle(nextDeferredStyle);
      } else {
        renderIncremental(false);
      }
    }
    if (wasConv) {
      post({ type: "remote.watchConversation", session_key: null });
    }
    if (!fromPopState && hadPush && typeof window.history !== "undefined" && typeof window.history.back === "function") {
      try {
        window.history.back();
      } catch (_e) {}
    }
  }

  function submitCurrentRemoteReply(opts) {
    if (!remoteState.activeView || !Remote) return;
    var confirmedCommand = Boolean(opts && opts.confirmedCommand);
    var view = remoteState.activeView;
    var isTaskRound = view.kind === "task_round";
    var targetId = isTaskRound ? view.roundId : view.sessionKey;
    var draftKey = (isTaskRound ? "remote-round:" : "remote-reply:") + targetId;
    var ta = convOverlayEl && convOverlayEl.querySelector(".loa-reply-textarea");
    var text = ta ? ta.value : ui.drafts[draftKey] || "";
    hideSlashMenu();

    if (isTaskRound) {
      var trEval = Remote.evaluateTaskRoundUi({
        online: remoteState.online,
        syncingLive: Boolean(remoteState.online && !remoteState.liveSynced),
        taskRound: remoteState.task_rounds[view.roundId] || null,
      });
      if (!trEval.canSend) {
        remoteState.validationError = trEval.reason || "当前不可发送";
        renderRemoteReplyDock();
        return;
      }
      var trVal = Remote.validateReplyText(text, { kind: "task_round", maxChars: 4000 });
      if (!trVal.ok) {
        remoteState.validationError = trVal.message;
        renderRemoteReplyDock();
        return;
      }
      remoteState.validationError = "";
      var trOp = Remote.buildTaskRoundOp({
        machine_id: remoteState.machine_id,
        store_id: remoteState.store_id,
        work_id: view.workId,
        round_id: view.roundId,
        text: text,
      });
      remoteState.outbox[trOp.reply_id] = trOp;
      ui.drafts[draftKey] = "";
      if (ta) {
        ta.value = "";
        if (isTouchPhoneMode()) syncPhoneComposerHeight(ta);
      }
      savePersistedRemoteState(draftKey, "", { immediate: true });
      post({ type: "remote.submit", operation: trOp });
      renderRemoteReplyDock();
      return;
    }

    var sLive = remoteState.sessions[view.sessionKey] || null;
    var sMeta = findConversationMeta(view.sessionKey);
    var sessionCmds = getSessionSlashCommands(view.sessionKey, sMeta.cli);

    // Intercept local /usage command BEFORE send-availability checks so quota is viewable anytime!
    var preVal = Remote.validateReplyText(text, {
      kind: "session",
      cli: sMeta.cli,
      commands: sessionCmds,
      maxChars: (sLive && sLive.reply && sLive.reply.max_chars) || 16000,
    });
    if (preVal.ok && preVal.localAction === "quota") {
      remoteState.validationError = "";
      ui.drafts[draftKey] = "";
      if (ta) {
        ta.value = "";
        if (isTouchPhoneMode()) syncPhoneComposerHeight(ta);
      }
      savePersistedRemoteState(draftKey, "", { immediate: true });
      openLocalUsageQuotaSheet();
      return;
    }

    var activeRcpt = Remote.getActiveReceiptForTarget(
      remoteState.receipts,
      view.sessionKey,
      remoteState.resolvedUnconfirmed
    );
    var stgKey = stagedChoiceKey(view.sessionKey, sLive ? sLive.staged_context : null);
    var chosen =
      remoteState.stagedChoices[stgKey] === true || remoteState.stagedChoices[stgKey] === false
        ? remoteState.stagedChoices[stgKey]
        : null;
    var sEval = Remote.evaluateSessionReplyUi({
      online: remoteState.online,
      syncingLive: Boolean(remoteState.online && !remoteState.liveSynced),
      sessionLive: sLive,
      receipt: activeRcpt,
      resolvedIds: remoteState.resolvedUnconfirmed,
      stagedChoice: chosen,
      isClosed: Boolean(sMeta && sMeta.closed),
    });
    if (!sEval.canSend) {
      remoteState.validationError = (sEval.reasons && sEval.reasons[0]) || "当前不可发送";
      renderRemoteReplyDock();
      return;
    }
    var includeStaged = null;
    if (sEval.stagedContext && sEval.stagedContext.count > 0) {
      if (chosen !== true && chosen !== false) {
        remoteState.validationError = "请先选择是否附带待附上下文";
        renderRemoteReplyDock();
        return;
      }
      includeStaged = chosen;
    }
    var vRes = Remote.validateReplyText(text, {
      kind: "session",
      cli: sMeta.cli,
      commands: sessionCmds,
      maxChars: sEval.maxChars,
    });
    if (!vRes.ok) {
      remoteState.validationError = vRes.message;
      renderRemoteReplyDock();
      return;
    }
    if (vRes.slash && vRes.slash.isSlash && !confirmedCommand) {
      if (vRes.slash.kind === "confirm") {
        openModal({
          kind: "confirm_slash",
          title: "确认执行 " + vRes.slash.commandName,
          bodyHtml:
            '<p class="loa-md-p">' +
            esc(vRes.slash.description || "该命令会改变当前对话上下文，确认发送吗？") +
            "</p>",
          footHtml:
            '<button type="button" class="loa-btn-sm" data-act="closeModal">取消</button>' +
            '<button type="button" class="loa-btn-sm loa-btn-pri" data-act="confirmSlashSend">确认发送</button>',
        });
        return;
      }
      if (!vRes.slash.known) {
        openModal({
          kind: "confirm_unknown_slash",
          title: "发送未识别的命令",
          bodyHtml:
            '<p class="loa-md-p">命令 <code>' +
            esc(vRes.slash.commandName) +
            "</code> 不在当前列表内，仅当终端支持时才会生效。确认发送吗？</p>",
          footHtml:
            '<button type="button" class="loa-btn-sm" data-act="closeModal">取消</button>' +
            '<button type="button" class="loa-btn-sm loa-btn-pri" data-act="confirmSlashSend">仍然发送</button>',
        });
        return;
      }
    }
    remoteState.validationError = "";
    var op = Remote.buildSessionReplyOp({
      machine_id: remoteState.machine_id,
      store_id: remoteState.store_id,
      session_key: view.sessionKey,
      seen: sLive ? sLive.version : null,
      intent: sEval.intent,
      text: text,
      include_staged_context: includeStaged,
    });
    // Store immutable op + reply_id BEFORE first send (Contract 3).
    remoteState.outbox[op.reply_id] = op;
    ui.drafts[draftKey] = "";
    if (ta) {
      ta.value = "";
      if (isTouchPhoneMode()) syncPhoneComposerHeight(ta);
    }
    savePersistedRemoteState(draftKey, "", { immediate: true });
    post({ type: "remote.submit", operation: op });
    renderRemoteReplyDock();
  }

  function handleRemoteConversationPage(page) {
    if (!page || !page.session_key || !Remote) return;
    var isLocalCachePaint = Boolean(page.__fromLocalCache);
    var pending = page.request_id ? remoteState.pendingReads[page.request_id] : null;
    if (page.request_id && !isLocalCachePaint) delete remoteState.pendingReads[page.request_id];
    var mode = pending ? pending.mode : "initial";
    var conv = ensureConversationState(page.session_key);
    var hadLocalTurnsBefore = conv.orderedIds.length > 0;
    var scrollEl = convOverlayEl && convOverlayEl.querySelector(".loa-conv-scroll");
    var turnsEl = convOverlayEl && convOverlayEl.querySelector(".loa-conv-turns");
    var isOpenHere = Boolean(
      remoteState.activeView &&
        remoteState.activeView.kind === "conversation" &&
        remoteState.activeView.sessionKey === page.session_key &&
        convOverlayEl &&
        !convOverlayEl.hidden
    );
    var prevScrollHeight = isOpenHere && scrollEl ? scrollEl.scrollHeight : 0;
    var prevScrollTop = isOpenHere && scrollEl ? scrollEl.scrollTop : 0;
    var prevClientHeight = isOpenHere && scrollEl ? scrollEl.clientHeight : 0;
    var wasNearBottom = !scrollEl || prevScrollHeight - prevScrollTop - prevClientHeight < 64;
    var prevScrollRatio =
      scrollEl && prevScrollHeight > prevClientHeight
        ? prevScrollTop / Math.max(1, prevScrollHeight - prevClientHeight)
        : 1;

    var diff = Remote.applyConversationPage(conv, page, mode);
    if (!isLocalCachePaint) {
      conv.lastRefreshedSnapKey = null;
    }

    // If merging a shorter newest page into older cached turns revealed an interior turn gap,
    // ask the PC once to refill the exact missing range.
    if (
      !isLocalCachePaint &&
      diff.gapRange &&
      conv.transcript_epoch &&
      remoteState.online
    ) {
      var gapKey = conv.transcript_epoch + ":" + diff.gapRange.afterTurn + ":" + diff.gapRange.beforeTurn;
      if (conv.lastGapRefillKey !== gapKey) {
        conv.lastGapRefillKey = gapKey;
        var gapCursor = encodeConversationCursorClient(conv.transcript_epoch, diff.gapRange.beforeTurn);
        if (gapCursor) {
          requestConversationPage(page.session_key, {
            transcript_epoch: conv.transcript_epoch,
            before_cursor: gapCursor,
            limit: Math.min(30, Math.max(5, diff.gapRange.missingCount + 2)),
            missing_range: true,
          });
        }
      }
    }

    if (!isOpenHere) {
      if (diff.epochChanged || diff.commandsChanged || diff.missingChanged || diff.changedIds.length || diff.addedIds.length || diff.prependedIds.length) {
        forgetRenderedTurns(page.session_key);
      }
      return;
    }

    renderActiveRemoteView();
    renderRemoteTopMeta(conv);

    var sameRenderedList = Boolean(
      turnsEl &&
        turnsEl._loaRenderedSk === page.session_key &&
        turnsEl._loaRenderedKind === "turns" &&
        turnsEl._loaRenderedEpoch === (conv.transcript_epoch || null)
    );
    var noTurnOrCmdChanges =
      !diff.epochChanged &&
      mode !== "reset" &&
      !diff.commandsChanged &&
      !diff.missingChanged &&
      diff.changedIds.length === 0 &&
      diff.addedIds.length === 0 &&
      diff.prependedIds.length === 0;

    if (sameRenderedList && noTurnOrCmdChanges) {
      // Identical content: keep DOM, KaTeX trees, and scroll position completely untouched.
    } else if (mode === "older" && !diff.epochChanged && !diff.commandsChanged && !diff.missingChanged && turnsEl && turnsEl.children.length > 0 && diff.prependedIds.length > 0) {
      // Prepend ONLY older turns and restore exact scroll anchor so visible text NEVER jumps!
      var meta = findConversationMeta(page.session_key);
      var frag = document.createDocumentFragment();
      var missing = Array.isArray(conv.missing_turns) ? conv.missing_turns : [];
      var sortedPrep = diff.prependedIds.slice().sort(function (a, b) {
        return (conv.turnsById[a].turn || 0) - (conv.turnsById[b].turn || 0);
      });
      var prevNum = 0;
      for (var i = 0; i < sortedPrep.length; i++) {
        var t = conv.turnsById[sortedPrep[i]];
        if (!t) continue;
        if (prevNum > 0 && t.turn > prevNum + 1) {
          var gap = missing.filter(function (n) { return n > prevNum && n < t.turn; });
          if (gap.length) frag.appendChild(createMissingGapElement(gap));
        }
        frag.appendChild(createTurnElement(t, meta.cli, conv.commandsById));
        prevNum = t.turn;
      }
      var firstExisting = turnsEl.firstElementChild;
      var firstExistingNum = firstExisting ? Number(firstExisting.getAttribute("data-turn-num") || 0) : 0;
      if (prevNum > 0 && firstExistingNum > prevNum + 1) {
        var edgeGap = missing.filter(function (n) { return n > prevNum && n < firstExistingNum; });
        if (edgeGap.length) frag.appendChild(createMissingGapElement(edgeGap));
      }
      turnsEl.insertBefore(frag, firstExisting);
      if (diff.changedIds.length > 0) {
        patchTurnsInPlace(turnsEl, conv, meta.cli, diff.changedIds, []);
      }
      if (scrollEl) {
        var deltaH = scrollEl.scrollHeight - prevScrollHeight;
        scrollEl.scrollTop = prevScrollTop + deltaH;
        scrollEl._loaLastScrollTop = scrollEl.scrollTop;
      }
    } else if (canPatchTurnsInPlace(turnsEl, conv, page.session_key, diff, mode)) {
      // Patch ONLY changed/added turns in place and keep scroll position intact!
      var metaPatch = findConversationMeta(page.session_key);
      patchTurnsInPlace(turnsEl, conv, metaPatch.cli, diff.changedIds, diff.addedIds);
      if (wasNearBottom) {
        scrollConversationToBottom();
      } else if (scrollEl) {
        scrollEl.scrollTop = prevScrollTop;
        scrollEl._loaLastScrollTop = scrollEl.scrollTop;
        if (diff.addedIds.length > 0) {
          remoteState.hasNewBelow = true;
          var jbPatch = convOverlayEl.querySelector(".loa-conv-jump-bottom");
          if (jbPatch) jbPatch.hidden = false;
        }
      }
    } else {
      renderFullTurnsList(page.session_key);
      if (mode === "older" && scrollEl) {
        var deltaH2 = scrollEl.scrollHeight - prevScrollHeight;
        scrollEl.scrollTop = prevScrollTop + deltaH2;
        scrollEl._loaLastScrollTop = scrollEl.scrollTop;
      } else if (mode === "reset" || diff.epochChanged) {
        if (wasNearBottom || !scrollEl) {
          scrollConversationToBottom();
        } else {
          var maxTop = Math.max(0, scrollEl.scrollHeight - scrollEl.clientHeight);
          scrollEl.scrollTop = Math.round(maxTop * Math.max(0, Math.min(1, prevScrollRatio)));
          scrollEl._loaLastScrollTop = scrollEl.scrollTop;
        }
      } else if (mode === "initial") {
        if (!hadLocalTurnsBefore || wasNearBottom || isLocalCachePaint) {
          scrollConversationToBottom();
        }
      }
    }
  }

  function handleRemoteConversationUnchanged(msg) {
    if (!msg) return;
    var pending = msg.request_id ? remoteState.pendingReads[msg.request_id] : null;
    if (msg.request_id) delete remoteState.pendingReads[msg.request_id];
    var sk = msg.session_key || (pending && pending.sessionKey);
    if (!sk) return;
    var conv = ensureConversationState(sk);
    conv.loadingInitial = false;
    conv.loadingOlder = false;
    // The text on screen was just confirmed: an earlier failed read is over.
    if (conv.orderedIds.length) conv.error = null;
    if (
      remoteState.activeView &&
      remoteState.activeView.kind === "conversation" &&
      remoteState.activeView.sessionKey === sk &&
      convOverlayEl &&
      !convOverlayEl.hidden
    ) {
      renderActiveRemoteView();
      renderRemoteTopMeta(conv);
    }
  }

  function handleRemoteConversationUpdate(update) {
    if (!update || !update.session_key || !Remote) return;
    var conv = ensureConversationState(update.session_key);
    var res = Remote.applyConversationUpdate(conv, update);
    var isOpenHere = Boolean(
      remoteState.activeView &&
        remoteState.activeView.kind === "conversation" &&
        remoteState.activeView.sessionKey === update.session_key &&
        convOverlayEl &&
        !convOverlayEl.hidden
    );
    if (!isOpenHere) forgetRenderedTurns(update.session_key);
    if (res.needsReload) {
      if (isOpenHere) {
        renderActiveRemoteView();
        renderFullTurnsList(update.session_key);
        requestConversationPage(update.session_key, { reset: true, limit: 30, trigger: "refresh" });
      }
      return;
    }
    if (res.gapDetected && conv.transcript_epoch) {
      var updGapKey = conv.transcript_epoch + ":u:" + String(res.gapBeforeTurn || 0) + ":" + String(res.gapCount || 0);
      if (conv.lastGapRefillKey !== updGapKey) {
        conv.lastGapRefillKey = updGapKey;
        if (res.gapBeforeTurn && res.gapBeforeTurn > 1) {
          var refillCur = encodeConversationCursorClient(conv.transcript_epoch, res.gapBeforeTurn);
          if (refillCur) {
            requestConversationPage(update.session_key, {
              transcript_epoch: conv.transcript_epoch,
              before_cursor: refillCur,
              limit: Math.min(30, Math.max(5, (res.gapCount || 5) + 2)),
              missing_range: true,
            });
          }
        } else {
          requestConversationPage(update.session_key, { limit: 30, trigger: "refresh" });
        }
      }
    }
    if (!isOpenHere) return;
    if (res.changedIds.length === 0 && res.addedIds.length === 0 && !res.commandsChanged) return;

    var scrollEl = convOverlayEl.querySelector(".loa-conv-scroll");
    var turnsEl = convOverlayEl.querySelector(".loa-conv-turns");
    if (!turnsEl) return;
    var wasNearBottom = scrollEl
      ? scrollEl.scrollHeight - scrollEl.scrollTop - scrollEl.clientHeight < 64
      : true;
    var prevTopUpd = scrollEl ? scrollEl.scrollTop : 0;
    var meta = findConversationMeta(update.session_key);

    var updCanPatch = canPatchTurnsInPlace(
      turnsEl,
      conv,
      update.session_key,
      {
        epochChanged: false,
        commandsChanged: Boolean(res.commandsChanged),
        changedCommandIds: res.changedCommandIds || [],
        missingChanged: false,
        prependedIds: [],
        changedIds: res.changedIds,
        addedIds: res.addedIds,
      },
      "update"
    );
    if (!updCanPatch) {
      renderFullTurnsList(update.session_key);
      renderActiveRemoteView();
      if (wasNearBottom) {
        scrollConversationToBottom();
      } else if (scrollEl) {
        scrollEl.scrollTop = prevTopUpd;
        scrollEl._loaLastScrollTop = scrollEl.scrollTop;
      }
      return;
    }

    // Patch ONLY changed/added turns in place (O(1) DOM update; zero full list rebuild!).
    patchTurnsInPlace(turnsEl, conv, meta.cli, res.changedIds, res.addedIds);

    renderActiveRemoteView();
    if (wasNearBottom) {
      scrollConversationToBottom();
    } else {
      if (scrollEl) {
        scrollEl.scrollTop = prevTopUpd;
        scrollEl._loaLastScrollTop = scrollEl.scrollTop;
      }
      if (res.addedIds.length > 0) {
        remoteState.hasNewBelow = true;
        var jb = convOverlayEl.querySelector(".loa-conv-jump-bottom");
        if (jb) jb.hidden = false;
      }
    }
  }

  function handleRemoteConversationError(msg) {
    if (!msg) return;
    var pending = msg.request_id ? remoteState.pendingReads[msg.request_id] : null;
    if (msg.request_id) delete remoteState.pendingReads[msg.request_id];
    var sk = pending ? pending.sessionKey : remoteState.activeView && remoteState.activeView.sessionKey;
    if (!sk) return;
    var conv = ensureConversationState(sk);
    conv.loadingInitial = false;
    conv.loadingOlder = false;
    if (msg.error === "epoch_changed") {
      conv.transcript_epoch = null;
      conv.older_cursor = null;
      conv.rewoundNotice = "对话历史已变更，正在重新加载最新时间线";
      renderActiveRemoteView();
      requestConversationPage(sk, { reset: true, limit: 30 });
      return;
    }
    var errMap = {
      not_found: "找不到这段对话记录",
      unreadable: "暂时读不到这段对话内容",
      bridge_offline: "电脑当前离线，暂时读不到更早的历史",
      page_too_large: "单轮内容超过中继上限，暂时无法直接加载",
    };
    // A refresh cut off by a dropped connection says nothing about the text on screen;
    // whether the PC is reachable is shown by the online state alone.
    conv.offlineError = msg.error === "bridge_offline";
    var isCutRefresh = conv.offlineError && conv.orderedIds.length > 0 && !(pending && pending.mode === "older");
    if (!isCutRefresh) conv.error = errMap[msg.error] || "读取对话失败";
    renderActiveRemoteView();
    renderRemoteTopMeta(conv);
  }

  function openTouchLongPressMenu(node, id) {
    if (!node || !id) return;
    var item = ui.model && ui.model.itemIndex && ui.model.itemIndex[resolveKnownItemId(id)];
    if (!item || !window.LoaScoreRenderer) return;
    var prep = ui.scorePrepared || window.LoaScoreRenderer.prepare(getScoreModel(), ui.scoreNowSec, ui.scoreState);
    var items = [];
    if (item.itemKind === "conversation" && item.sessionKey) {
      items = window.LoaScoreRenderer.buildConvMenuItems(item.sessionKey, prep, ui.scoreNowSec, ui.scoreState);
    } else if (item.itemKind === "task") {
      var wk = scoreKeyFromItemId(item.itemId, prep);
      if (wk) {
        items = window.LoaScoreRenderer.buildTaskMenuItems(wk, prep, ui.scoreNowSec, ui.scoreState);
      }
    } else if (item.itemKind === "roundtable" && item.roundtableId) {
      items = window.LoaScoreRenderer.buildRtMenuItems(item.roundtableId, prep, ui.scoreNowSec, ui.scoreState);
    }
    if (items && items.length) {
      showMenu(items, node);
    }
  }

  // Reply box input + Enter handling (desktop Enter=send / Shift+Enter=newline; phone Enter=newline)
  document.addEventListener("input", function (e) {
    var t = e.target;
    if (!t || !t.getAttribute || t.getAttribute("data-remote-draft") !== "1") return;
    var isPhone = isTouchPhoneMode();
    var dKey = t.getAttribute("data-draft-key");
    if (dKey) {
      ui.drafts[dKey] = t.value;
      savePersistedRemoteState(dKey, t.value);
    }
    var countEl = convOverlayEl && convOverlayEl.querySelector(".loa-reply-count");
    if (countEl && remoteState.activeView) {
      var isTr = remoteState.activeView.kind === "task_round";
      var maxC = isTr
        ? 4000
        : (remoteState.sessions[remoteState.activeView.sessionKey] &&
            remoteState.sessions[remoteState.activeView.sessionKey].reply &&
            remoteState.sessions[remoteState.activeView.sessionKey].reply.max_chars) ||
          null;
      var nextCount = formatReplyCountText(t.value.length, maxC, isPhone);
      countEl.textContent = nextCount;
      if (isPhone) {
        countEl.hidden = !nextCount;
        countEl.classList.toggle("is-over", Boolean(maxC && t.value.length > maxC));
      }
    }
    if (remoteState.validationError) {
      remoteState.validationError = "";
      if (isPhone) {
        var errStrip = convOverlayEl && convOverlayEl.querySelector(".loa-reply-err-strip");
        if (errStrip && errStrip.parentNode) errStrip.parentNode.removeChild(errStrip);
      } else {
        var hintEl = convOverlayEl && convOverlayEl.querySelector(".loa-reply-hint");
        if (hintEl) {
          hintEl.classList.remove("is-err");
          hintEl.textContent = "Enter 发送 · Shift+Enter 换行";
        }
      }
    }
    if (isPhone) {
      syncPhoneComposerHeight(t);
    }
    if (convOverlayEl && /^\/(?:usage|quota)\s*$/i.test(String(t.value || "").trim())) {
      var sBtn = convOverlayEl.querySelector('[data-act="submitRemoteReply"]');
      if (sBtn) sBtn.disabled = false;
    }
    updateSlashMenuForTextarea(t);
  });

  ["compositionstart", "compositionupdate", "compositionend"].forEach(function (evName) {
    document.addEventListener(evName, function (e) {
      var t = e.target;
      if (!t || !t.getAttribute || t.getAttribute("data-remote-draft") !== "1" || !isTouchPhoneMode()) return;
      if (evName === "compositionstart") renderPhoneTuckLine(t);
      else syncPhoneComposerHeight(t);
    });
  });

  document.addEventListener("selectionchange", function () {
    var active = phoneComp.mode === "typing" && document.activeElement;
    if (active && active.getAttribute && active.getAttribute("data-remote-draft") === "1") renderPhoneTuckLine(active);
  });

  document.addEventListener("paste", function (e) {
    var t = e.target;
    if (!t || !t.getAttribute || t.getAttribute("data-remote-draft") !== "1") return;
    if (!isTouchPhoneMode()) return;
    if (typeof requestAnimationFrame === "function") {
      requestAnimationFrame(function () {
        syncPhoneComposerHeight(t);
      });
    } else {
      setTimeout(function () {
        syncPhoneComposerHeight(t);
      }, 0);
    }
  });

  document.addEventListener("focusin", function (e) {
    var t = e.target;
    if (!t || !t.getAttribute || t.getAttribute("data-remote-draft") !== "1" || !isTouchPhoneMode()) return;
    phoneComp.wantExpanded = false;
    phoneComp.hwFallback = false;
    armPhoneHwFallback(t);
    syncPhoneComposerHeight(t);
  });

  document.addEventListener("focusout", function (e) {
    var t = e.target;
    if (t && t.getAttribute && t.getAttribute("data-remote-draft") === "1") {
      flushPersistedRemoteState();
      if (isTouchPhoneMode()) {
        setTimeout(function () {
          if (document.activeElement !== t) {
            clearPhoneHwTimer();
            phoneComp.wantExpanded = false;
            phoneComp.hwFallback = false;
            syncPhoneComposerHeight(t);
          }
        }, 0);
      }
    }
  });

  document.addEventListener("visibilitychange", function () {
    if (document.visibilityState === "hidden") {
      flushPersistedRemoteState();
    }
  });

  window.addEventListener("pagehide", function () {
    flushPersistedRemoteState();
  });

  document.addEventListener("keydown", function (e) {
    var t = e.target;
    if (!t || !t.classList || !t.classList.contains("loa-reply-textarea")) return;
    if (e.isComposing || e.keyCode === 229) return;
    if (remoteState.slashMenu.open && remoteState.slashMenu.items.length > 0) {
      var sm = remoteState.slashMenu;
      if (e.key === "Escape") {
        e.preventDefault();
        hideSlashMenu();
        return;
      }
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        var dir = e.key === "ArrowDown" ? 1 : -1;
        var len = sm.items.length;
        var nextIdx = sm.activeIdx;
        for (var step = 0; step < len; step++) {
          nextIdx = (nextIdx + dir + len) % len;
          if (sm.items[nextIdx] && sm.items[nextIdx].kind !== "pc_only") break;
        }
        sm.activeIdx = nextIdx;
        renderSlashMenuDom();
        return;
      }
      if (e.key === "Tab" || (e.key === "Enter" && !e.shiftKey && !isTouchPhoneMode())) {
        var picked = sm.items[sm.activeIdx];
        if (picked && picked.kind !== "pc_only") {
          e.preventDefault();
          insertSlashCommandIntoComposer(picked.name, picked.kind === "args" || Boolean(picked.args_hint));
          return;
        }
      }
    }
    if (e.key === "Enter") {
      if (isTouchPhoneMode()) {
        // Phone: Enter always inserts a newline.
        return;
      }
      if (!e.shiftKey) {
        e.preventDefault();
        submitCurrentRemoteReply();
      }
    }
  });

  // Back gesture via browser history popstate (iPhone / PWA): closes sheet once, never leaves the page.
  try {
    if (isWebPwaPage() && typeof window.history !== "undefined" && "scrollRestoration" in window.history) {
      window.history.scrollRestoration = "manual";
    }
    if (
      typeof window.history !== "undefined" &&
      window.history.state &&
      (window.history.state.loaConv || window.history.state.loaTaskRound) &&
      !remoteState.activeView &&
      typeof window.history.replaceState === "function"
    ) {
      window.history.replaceState({ loaBase: true }, "");
    }
  } catch (_e) {}

  window.addEventListener("popstate", function () {
    if (remoteState.activeView) {
      closeRemoteView(true);
    }
  });

  // VisualViewport keyboard guard (iOS keyboard never covers composer, rAF-deduped to prevent scroll/resize oscillation)
  var lastVvHeight = -1;
  var lastVvOffsetTop = -1;
  var vvRafId = null;

  function syncVisualViewportImmediate() {
    var vv = window.visualViewport;
    if (!vv) return;
    var nextH = Math.max(120, Math.round(vv.height));
    var nextTop = Math.max(0, Math.round(vv.offsetTop));
    var curW = Math.round(vv.width || window.innerWidth || document.documentElement.clientWidth || 0);
    var curInnerH = Math.round(window.innerHeight || document.documentElement.clientHeight || nextH);
    var wKey = String(curW);
    maxHeightByWidth[wKey] = Math.max(maxHeightByWidth[wKey] || 0, curInnerH, nextH);
    var sw = Math.round((window.screen && window.screen.width) || 0);
    var sh = Math.round((window.screen && window.screen.height) || 0);
    var sMin = Math.min(sw, sh), sMax = Math.max(sw, sh);
    var screenRefH = sw && sh ? (Math.abs(curW - sMin) <= 24 ? sMax : Math.abs(curW - sMax) <= 24 ? sMin : 0) : 0;
    var isKbdOpen = isTouchPhoneMode() && (
      maxHeightByWidth[wKey] - nextH >= 100 ||
      (screenRefH > 0 && screenRefH - nextH >= Math.max(150, Math.round(screenRefH * 0.3)))
    );
    var wasKbdOpen = phoneComp.kbdOpen;
    phoneComp.kbdOpen = isKbdOpen;
    var vvAnchor = isTouchPhoneMode() && convOverlayEl && !convOverlayEl.hidden ? captureTranscriptAnchor() : null;
    if (isKbdOpen) {
      clearPhoneHwTimer();
      phoneComp.hwFallback = false;
    } else if (wasKbdOpen) {
      phoneComp.wantExpanded = false;
      phoneComp.hwFallback = false;
      var curTa = convOverlayEl && !convOverlayEl.hidden && convOverlayEl.querySelector(".loa-reply-textarea");
      if (curTa && document.activeElement === curTa) {
        try { curTa.blur(); } catch (_e) {}
      }
    }
    if (document.documentElement) document.documentElement.classList.toggle("loa-kbd-open", isKbdOpen);
    if (document.body) document.body.classList.toggle("loa-kbd-open", isKbdOpen);
    if (nextH !== lastVvHeight || nextTop !== lastVvOffsetTop) {
      lastVvHeight = nextH;
      lastVvOffsetTop = nextTop;
      document.documentElement.style.setProperty("--vv-height", nextH + "px");
      document.documentElement.style.setProperty("--vv-offset-top", nextTop + "px");
    }
    if (isTouchPhoneMode() && convOverlayEl && !convOverlayEl.hidden) syncPhoneComposerHeight(null, vvAnchor);
  }

  function scheduleSyncVisualViewport() {
    if (vvRafId !== null) return;
    if (typeof requestAnimationFrame === "function") {
      vvRafId = requestAnimationFrame(function () {
        vvRafId = null;
        syncVisualViewportImmediate();
      });
    } else {
      syncVisualViewportImmediate();
    }
  }

  if (window.visualViewport) {
    window.visualViewport.addEventListener("resize", scheduleSyncVisualViewport);
    window.visualViewport.addEventListener("scroll", scheduleSyncVisualViewport);
    syncVisualViewportImmediate();
  }
  window.addEventListener("resize", scheduleSyncVisualViewport);

  loadPersistedRemoteState();
  renderHostBanner();
  startHostWatchdog();

  // ---- Incoming Extension Host Messages ----
  window.addEventListener("message", function (ev) {
    var msg = ev.data;
    if (!msg || typeof msg !== "object") return;
    if (
      msg.type === "heartbeat" ||
      msg.type === "pong" ||
      msg.type === "state" ||
      msg.type === "elapsed" ||
      msg.type === "remote.live" ||
      msg.type === "remote.conversation" ||
      msg.type === "remote.conversationUpdate" ||
      msg.type === "remote.receipt"
    ) {
      recordHostHeartbeat(msg.hostId);
    }
    if (msg.type === "heartbeat" || msg.type === "pong") {
      return;
    }
    if (msg.type === "remote.sessionOpening" && msg.session_key) {
      markSessionOpening(msg.session_key, msg.started_at_ms);
      return;
    }
    if (msg.type === "remote.live") {
      var prevSessions = remoteState.sessions || {};
      var nextSessions = msg.sessions || {};
      for (var openSk in remoteState.openingBySession) {
        if (Object.prototype.hasOwnProperty.call(remoteState.openingBySession, openSk)) {
          clearSessionOpeningIfReady(openSk, nextSessions[openSk] || null);
        }
      }
      if (
        remoteState.activeView &&
        remoteState.activeView.kind === "conversation" &&
        remoteState.validationError
      ) {
        var activeSk = remoteState.activeView.sessionKey;
        var prevLive = prevSessions[activeSk];
        var nextLive = nextSessions[activeSk];
        if (
          (prevLive && prevLive.input_state === "approval" && (!nextLive || nextLive.input_state !== "approval")) ||
          (Remote &&
            remoteState.validationError === Remote.formatHoldReason("approval_pending") &&
            (!nextLive || nextLive.input_state !== "approval"))
        ) {
          remoteState.validationError = "";
        }
      }
      remoteState.online = Boolean(msg.online);
      remoteState.liveSynced = "live_synced" in msg ? Boolean(msg.live_synced) : true;
      remoteState.sessions = nextSessions;
      remoteState.task_rounds = msg.task_rounds || {};
      if (msg.machine_id) remoteState.machine_id = msg.machine_id;
      if (msg.store_id) remoteState.store_id = msg.store_id;
      if ("built_at" in msg) remoteState.built_at = msg.built_at || null;
      if ("stale" in msg) remoteState.stale = Boolean(msg.stale);
      applyStateStale(msg);
      renderHostBanner();
      if (remoteState.online && remoteState.activeView && remoteState.activeView.kind === "conversation") {
        var backSk = remoteState.activeView.sessionKey;
        var backConv = remoteState.conversations[backSk];
        if (backConv && backConv.error && backConv.offlineError) {
          backConv.error = null;
          if (!backConv.orderedIds.length) requestConversationPage(backSk, { limit: 30, trigger: "refresh" });
        }
      }
      if (remoteState.activeView) {
        renderActiveRemoteView();
        // Auto-reload open conversation whenever snapshot advances epoch, turn_count, or completes a running turn!
        if (remoteState.activeView.kind === "conversation") {
          var openSkLive = remoteState.activeView.sessionKey;
          var openConv = remoteState.conversations[openSkLive];
          var openNextLive = nextSessions[openSkLive];
          var nextEp = openNextLive && openNextLive.version ? openNextLive.version.transcript_epoch : null;
          var isEpChanged = Boolean(
            openConv && openConv.transcript_epoch && nextEp && nextEp !== openConv.transcript_epoch
          );
          var isBehind = Boolean(
            Remote &&
              typeof Remote.isConversationBehindSnapshot === "function" &&
              Remote.isConversationBehindSnapshot(openConv, openNextLive)
          );
          var hasInFlightNewest = false;
          for (var prk in remoteState.pendingReads) {
            if (Object.prototype.hasOwnProperty.call(remoteState.pendingReads, prk)) {
              var prItem = remoteState.pendingReads[prk];
              if (prItem && prItem.sessionKey === openSkLive && prItem.mode !== "older" && !prItem.missingRange) {
                hasInFlightNewest = true;
                break;
              }
            }
          }
          if (openConv && isBehind && !openConv.loadingInitial && !hasInFlightNewest) {
            var snapVerKey =
              String(nextEp || "") +
              ":" +
              String(openNextLive && openNextLive.version ? openNextLive.version.turn_count : 0) +
              ":" +
              String(openNextLive ? openNextLive.activity : "");
            if (openConv.lastRefreshedSnapKey !== snapVerKey) {
              openConv.lastRefreshedSnapKey = snapVerKey;
              requestConversationPage(openSkLive, { reset: isEpChanged, limit: 30, trigger: "refresh" });
            }
          }
        }
      }
      return;
    }
    if (msg.type === "remote.quota" && msg.quota) {
      remoteState.quota = msg.quota;
      if (ui.rawPayload && ui.rawPayload.score) {
        ui.rawPayload.score.quota = msg.quota.quota || [];
        ui.rawPayload.score.quotaUpdatedAt = msg.quota.updated_at || null;
        ui.rawPayload.score.quotaUnavailable = Boolean(msg.quota.quotaUnavailable);
        ui.rawPayload.score.quotaError = msg.quota.quotaError || null;
        if (!isPhoneConversationCoveringScreen()) {
          renderIncremental(false);
        } else {
          ui.deferredBackgroundRender = true;
        }
      }
      return;
    }
    if (msg.type === "remote.commandsList" && msg.data && msg.data.session_key) {
      var cData = msg.data;
      if (!cData.not_modified && Array.isArray(cData.commands)) {
        remoteState.commandsBySession[cData.session_key] = {
          cli: cData.cli,
          content_hash: cData.content_hash,
          commands: cData.commands,
        };
      }
      if (
        remoteState.activeView &&
        remoteState.activeView.kind === "conversation" &&
        remoteState.activeView.sessionKey === cData.session_key &&
        convOverlayEl
      ) {
        var curTa = convOverlayEl.querySelector(".loa-reply-textarea");
        if (curTa && curTa.value.charAt(0) === "/") {
          updateSlashMenuForTextarea(curTa);
        }
      }
      return;
    }
    if (msg.type === "remote.outboxError") {
      var failedRid = msg.reply_id || "";
      var failedOp = failedRid && remoteState.outbox[failedRid];
      if (failedOp) {
        delete remoteState.outbox[failedRid];
        if (failedOp.text) {
          var targetDraftKey =
            failedOp.action === "message_task_round"
              ? "remote-round:" + (failedOp.round_id || "")
              : "remote-reply:" + (failedOp.session_key || "");
          if (targetDraftKey && !ui.drafts[targetDraftKey]) {
            ui.drafts[targetDraftKey] = failedOp.text;
            var taErr = convOverlayEl && convOverlayEl.querySelector(".loa-reply-textarea");
            if (taErr && taErr.getAttribute("data-draft-key") === targetDraftKey && !taErr.value) {
              taErr.value = failedOp.text;
            }
          }
        }
        savePersistedRemoteState(undefined, undefined, { immediate: true });
      }
      remoteState.validationError = msg.message || "本地离线队列写入失败，未能发送";
      showToast(remoteState.validationError, "warn");
      if (remoteState.activeView) {
        renderRemoteReplyDock();
      }
      return;
    }
    if (msg.type === "remote.conversation" && msg.page) {
      handleRemoteConversationPage(msg.page);
      return;
    }
    if (msg.type === "remote.conversationUnchanged") {
      handleRemoteConversationUnchanged(msg);
      return;
    }
    if (msg.type === "remote.conversationError") {
      handleRemoteConversationError(msg);
      return;
    }
    if (msg.type === "remote.conversationUpdate" && msg.update) {
      handleRemoteConversationUpdate(msg.update);
      return;
    }
    if (msg.type === "remote.receipt" && msg.receipt && Remote) {
      if (
        msg.receipt.target &&
        String(msg.receipt.target).indexOf("open:") === 0 &&
        msg.receipt.state === "confirmed"
      ) {
        var openedKey = String(msg.receipt.target).slice(5);
        markSessionOpening(openedKey, Date.now());
        return;
      }
      var wasCancelling = Boolean(msg.receipt.reply_id && remoteState.cancellingByReplyId[msg.receipt.reply_id]);
      if (wasCancelling) {
        clearCancelTracking(msg.receipt.reply_id);
      }
      var changedRcpt = Remote.applyReceiptToStore(remoteState.receipts, msg.receipt);

      if (msg.receipt.state === "cancelled" && msg.receipt.reply_id) {
        var canOp = remoteState.outbox[msg.receipt.reply_id];
        if (canOp && canOp.text) {
          var canDraftKey =
            canOp.action === "message_task_round"
              ? "remote-round:" + (canOp.round_id || "")
              : "remote-reply:" + (canOp.session_key || msg.receipt.target || "");
          var curDraftVal = String(ui.drafts[canDraftKey] || "").trim();
          var activeTa = convOverlayEl && convOverlayEl.querySelector(".loa-reply-textarea");
          var sameActiveBox = Boolean(activeTa && activeTa.getAttribute("data-draft-key") === canDraftKey);
          var boxVal = sameActiveBox ? String(activeTa.value || "").trim() : curDraftVal;
          if (!boxVal && canDraftKey) {
            ui.drafts[canDraftKey] = canOp.text;
            if (sameActiveBox && activeTa) {
              activeTa.value = canOp.text;
              if (isTouchPhoneMode()) syncPhoneComposerHeight(activeTa);
            }
            savePersistedRemoteState(canDraftKey, canOp.text, { immediate: true });
            if (wasCancelling) showToast("已取消，原文已放回输入框");
          } else if (wasCancelling) {
            showToast("已取消发送，可点「放回输入框」恢复原文");
          }
        } else if (wasCancelling) {
          showToast("已取消发送");
        }
      } else if (msg.receipt.reason === "too_late" && wasCancelling) {
        showToast("已经发出，来不及取消", "warn");
      }

      // Item 10: Remove text of finished operations from stored outbox while keeping unconfirmed & cancelled ones.
      if (msg.receipt.reply_id && FINISHED_RECEIPT_STATES[msg.receipt.state] && remoteState.outbox[msg.receipt.reply_id]) {
        if (msg.receipt.state === "confirmed") {
          delete remoteState.outbox[msg.receipt.reply_id];
        }
        savePersistedRemoteState();
      }
      if ((changedRcpt || wasCancelling) && remoteState.activeView) {
        var curTgt =
          remoteState.activeView.kind === "task_round"
            ? remoteState.activeView.roundId
            : remoteState.activeView.sessionKey;
        if (!msg.receipt.target || msg.receipt.target === curTgt) {
          renderActiveRemoteView();
        }
      }
      return;
    }
    if ((msg.type === "interactionSettings" || msg.type === "state") && msg.interaction) {
      interaction = msg.interaction;
      if (interaction.interactionMotion === false) clearInk();
    }

    if (msg.type === "state" && msg.payload) {
      if (applyStateStale(msg.payload)) {
        renderHostBanner();
        if (remoteState.activeView) renderActiveRemoteView();
      }
      if (isPhoneConversationCoveringScreen()) {
        if (msg.uiStyle === "score" || msg.uiStyle === "merged" || msg.uiStyle === "tiles") {
          var normCovStyle = normalizeClientStyle(msg.uiStyle);
          if (normCovStyle !== ui.style) {
            ui.deferredStyle = normCovStyle;
          }
        }
        ui.rawPayload = msg.payload;
        applyPendingFoldsToPayload(ui.rawPayload);
        ui.deferredBackgroundRender = true;
        markOpenConversationRead();
        return;
      }
      if (msg.uiStyle === "score" || msg.uiStyle === "merged" || msg.uiStyle === "tiles") {
        var normMsgStyle = normalizeClientStyle(msg.uiStyle);
        if (normMsgStyle !== ui.style) {
          ui.rawPayload = msg.payload;
          applyPendingFoldsToPayload(ui.rawPayload);
          applyStyle(normMsgStyle);
          return;
        }
      }
      if (drag && drag.started) {
        ui.pendingPayloadDuringDrag = msg.payload;
        return;
      }
      ui.rawPayload = msg.payload;
      applyPendingFoldsToPayload(ui.rawPayload);
      markOpenConversationRead();
      renderIncremental(false);
    } else if (
      msg.type === "setStyle" &&
      (msg.style === "score" || msg.style === "merged" || msg.style === "tiles")
    ) {
      applyStyle(normalizeClientStyle(msg.style));
    } else if (
      msg.type === "setSurface" &&
      (msg.surface === "monitor" || msg.surface === "sidebar")
    ) {
      applySurface(msg.surface);
    } else if (msg.type === "elapsed" && msg.payload) {
      applyElapsedPatch(msg.payload);
    } else if (msg.type === "foldResult") {
      var fKey = msg.cardId ? "card:" + msg.cardId : "";
      var pend = fKey && ui.pendingFolds ? ui.pendingFolds[fKey] : null;
      if (pend && msg.foldSeq != null && msg.foldSeq !== pend.seq) {
        return;
      }
      if (msg.ok) {
        if (pend) delete ui.pendingFolds[fKey];
      } else {
        var revertVal = pend ? Boolean(pend.prev) : Boolean(msg.collapsed);
        if (pend) delete ui.pendingFolds[fKey];
        if (msg.cardId) {
          setCardCollapsedInPayload(ui.rawPayload, msg.cardId, revertVal);
          if (ui.scoreState && ui.scoreState.fold && ui.scoreState.fold.side) {
            ui.scoreState.fold.side[msg.cardId] = revertVal;
          }
        }
        showToast(msg.error || "折叠状态保存失败，已恢复", "warn");
        renderIncremental(false);
      }
    } else if (msg.type === "detailResult" && msg.itemId) {
      var cachedObj = Object.assign({ loading: false }, msg);
      ui.detailCache[msg.itemId] = cachedObj;
      if (ui.scoreState && ui.scoreState.detailCache) {
        ui.scoreState.detailCache[msg.itemId] = cachedObj;
        if (msg.digest && msg.digest.crew && typeof msg.digest.crew === "object") {
          var crewKeys = Object.keys(msg.digest.crew);
          for (var cki = 0; cki < crewKeys.length; cki++) {
            var ck = crewKeys[cki];
            ui.scoreState.detailCache[ck] = {
              loading: false,
              log: msg.digest.crew[ck],
            };
          }
        }
      }
      if (ui.activeModal && ui.activeModal.itemId === msg.itemId) {
        if (ui.activeModal.kind === "conv_full") {
          var cfb = document.getElementById("loaConvFullBody");
          if (cfb) cfb.innerHTML = renderConvFullBodyHtml(ui.activeModal.sessionKey, msg.itemId);
        } else if (ui.activeModal.kind === "rt_full") {
          var rfb = document.getElementById("loaRtFullBody");
          if (rfb) rfb.innerHTML = renderRtFullBodyHtml(ui.activeModal.rtId, msg.itemId);
        }
      }
      renderIncremental(false);
    } else if (msg.type === "stageConflict") {
      openStageConflictModal(msg);
    } else if (msg.type === "stageResult") {
      if (msg.ok) {
        showToast(msg.message || "已待附到目标下一问");
      } else if (msg.unsupported) {
        openModal({
          kind: "unsupported_handoff",
          title: "Hub 暂不支持无来源会话直接待附",
          bodyHtml:
            '<p class="loa-selectable">' +
            esc(msg.message || "该任务没有关联的可暂存会话转录。") +
            "</p>" +
            (msg.draftText
              ? '<label class="loa-sr-only" for="loaModalHandoffText">交接草稿</label>' +
                '<textarea class="loa-field" rows="4" id="loaModalHandoffText" autocomplete="off" readonly>' +
                esc(msg.draftText) +
                "</textarea>"
              : ""),
          footHtml:
            (msg.draftText
              ? '<button type="button" class="loa-btn-sm loa-btn-pri" data-act="copyHandoffDraft">复制交接草稿</button>'
              : "") +
            '<button type="button" class="loa-btn-sm" data-act="closeModal">知道了</button>',
        });
      } else {
        showToast(msg.message || "暂存失败", "warn");
      }
    } else if (msg.type === "taskMessageResult") {
      if (msg.ok) {
        showToast("已投递至任务信箱");
      } else if (!msg.cancelled) {
        showToast(msg.message || "投递失败", "warn");
      }
    } else if (msg.type === "focusWebview") {
      window.focus();
    } else if (msg.type === "scrollToTop") {
      window.scrollTo(0, 0);
    } else if (msg.type === "measureLayout") {
      var cw = document.documentElement.clientWidth || window.innerWidth || 0;
      var sw = document.documentElement.scrollWidth || 0;
      var rsw = rootEl ? rootEl.scrollWidth : sw;
      post({
        type: "layoutMetrics",
        innerWidth: window.innerWidth || 0,
        clientWidth: cw,
        scrollWidth: sw,
        rootScrollWidth: rsw,
        narrowActive: cw < 360,
        overflowX: sw > cw + 1 || rsw > cw + 1,
      });
    } else if (msg.type === "inspectDom") {
      var cw2 = document.documentElement.clientWidth || window.innerWidth || 0;
      var sw2 = document.documentElement.scrollWidth || 0;
      var anims =
        typeof document.getAnimations === "function"
          ? document.getAnimations().filter(function (a) {
              return a.playState === "running";
            }).length
          : 0;
      var visibleTasks = Array.from(
        new Set(
          Array.prototype.slice
            .call(rootEl ? rootEl.querySelectorAll('[data-item^="task:"]') : [])
            .map(function (el) {
              return el.getAttribute("data-item").slice(5);
            })
        )
      );
      post({
        type: "domInspection",
        scrollTop: window.scrollY || document.documentElement.scrollTop || 0,
        activeTaskId: ui.openPeekId.indexOf("task:") === 0 ? ui.openPeekId.slice(5) : null,
        activeTag: document.activeElement ? document.activeElement.tagName : null,
        finishedExpanded: Boolean(ui.model && ui.model.finishedExpanded),
        compact: Boolean(ui.model && ui.model.compact),
        collapsedTaskIds: [],
        rowTokens: Object.assign({}, ui.rowTokens),
        visibleTaskIds: visibleTasks,
        runningAnimationCount: anims,
        rightEdgeClipped: sw2 > cw2 + 1,
        maxRightEdge: sw2,
        innerWidth: window.innerWidth || 0,
        clientWidth: cw2,
        scrollWidth: sw2,
        clientHeight: document.documentElement.clientHeight || 0,
        scrollHeight: document.documentElement.scrollHeight || 0,
        overflowX: sw2 > cw2 + 1,
        eventTimeVisibleCount: rootEl ? rootEl.querySelectorAll("[data-elapsed-node]").length : 0,
        bodyClass: document.body ? document.body.className : "",
        backgroundColor: getComputedStyle(document.body).backgroundColor,
        foregroundColor: getComputedStyle(document.body).color,
      });
    }
  });

  function syncVisibility() {
    if (!document.body) return;
    var isHid = Boolean(document.hidden);
    if (isHid) leaveWebview();
    refreshBudgets();
    document.body.classList.toggle("loa-hidden", isHid);
  }
  document.addEventListener("visibilitychange", syncVisibility);
  syncVisibility();

  // rAF-debounced ResizeObserver + window resize (keeps Score SVG width and Sidebar responsive layout aligned)
  var resizeRaf = null;
  function handleViewportResize() {
    if (resizeRaf !== null) return;
    var scheduleFn =
      typeof requestAnimationFrame === "function"
        ? requestAnimationFrame
        : function (cb) {
            return setTimeout(cb, 16);
          };
    resizeRaf = scheduleFn(function () {
      resizeRaf = null;
      if (ui.style === "score" && ui.surface === "monitor" && window.LoaScoreRenderer && rootEl) {
        var newW = rootEl.clientWidth || window.innerWidth || 560;
        if (Math.abs((ui.scoreState.width || 0) - newW) > 1) {
          renderIncremental(false);
        } else {
          window.LoaScoreRenderer.drawMonitorSvgs(rootEl, ui.scorePrepared, ui.scoreNowSec, ui.scoreState);
          if (ui.scoreState.hover) applyScoreHoverClasses(ui.scoreState.hover);
        }
      } else if (ui.surface === "sidebar" || ui.style === "score") {
        renderIncremental(false);
      }
    });
  }
  window.addEventListener("resize", handleViewportResize);
  if (typeof ResizeObserver === "function" && rootEl) {
    var ro = new ResizeObserver(function () {
      handleViewportResize();
    });
    ro.observe(rootEl);
  }

  function getFoldAllInfo() {
    if (ui.style === "score") {
      if (ui.surface === "sidebar") {
        var sCards = (ui.scorePrepared && ui.scorePrepared.cards) || [];
        if (sCards.length === 0) return { visible: false, allCollapsed: false };
        var sMap = (ui.scoreState && ui.scoreState.fold && ui.scoreState.fold.side) || {};
        var allS = sCards.every(function (c) {
          return Object.prototype.hasOwnProperty.call(sMap, c.id) ? Boolean(sMap[c.id]) : Boolean(c.collapsed);
        });
        return { visible: true, allCollapsed: allS };
      }
      var mCards = (ui.scorePrepared && ui.scorePrepared.mcards) || [];
      if (mCards.length === 0) return { visible: false, allCollapsed: false };
      var mMap = (ui.scoreState && ui.scoreState.fold && ui.scoreState.fold.mon) || {};
      var allM = mCards.every(function (c) { return Boolean(mMap[c.id]); });
      return { visible: true, allCollapsed: allM };
    }
    if (ui.surface === "sidebar") {
      var msCards = (ui.model && ui.model.cards) || [];
      if (msCards.length === 0) return { visible: false, allCollapsed: false };
      var allMs = msCards.every(function (c) { return Boolean(c.collapsed); });
      return { visible: true, allCollapsed: allMs };
    }
    var mmCards = (ui.model && ui.model.cards) || [];
    if (mmCards.length === 0) return { visible: false, allCollapsed: false };
    var allMm = mmCards.every(function (c) { return Boolean(ui.localFold["mon-card:" + c.groupKey]); });
    return { visible: true, allCollapsed: allMm };
  }

  function toggleFoldAll() {
    if (ui.style === "score") {
      if (ui.surface === "sidebar") {
        var sideCards = (ui.scorePrepared && ui.scorePrepared.cards) || [];
        var sideMap = ui.scoreState.fold.side;
        var allSideShut =
          sideCards.length > 0 &&
          sideCards.every(function (c) {
            return Object.prototype.hasOwnProperty.call(sideMap, c.id) ? Boolean(sideMap[c.id]) : Boolean(c.collapsed);
          });
        var targetSideFold = !allSideShut;
        for (var si = 0; si < sideCards.length; si++) {
          var sc = sideCards[si];
          if (!sc || !sc.id) continue;
          var prevSide = Boolean(sideMap[sc.id]);
          sideMap[sc.id] = targetSideFold;
          setCardCollapsedInPayload(ui.rawPayload, sc.id, targetSideFold);
          var faSeq = registerOptimisticFold("card:" + sc.id, "card", sc.id, targetSideFold, prevSide, true);
          post({ type: "toggleCollapse", cardId: sc.id, collapsed: targetSideFold, foldSeq: faSeq });
        }
        renderIncremental(false);
        return;
      }
      var monMap = ui.scoreState.fold.mon;
      var allCards = (ui.scorePrepared && ui.scorePrepared.mcards) || [];
      var allFolded = allCards.length > 0 && allCards.every(function (c) { return Boolean(monMap[c.id]); });
      var targetFold = !allFolded;
      for (var fi = 0; fi < allCards.length; fi++) {
        var fc = allCards[fi];
        if (!fc) continue;
        monMap[fc.id] = targetFold;
        ui.localFold[monFoldKeyForScoreCard(fc.id)] = targetFold;
      }
      renderIncremental(false);
      return;
    }
    if (ui.surface === "sidebar") {
      var mSideCards = (ui.model && ui.model.cards) || [];
      var allMShut = mSideCards.length > 0 && mSideCards.every(function (c) { return Boolean(c.collapsed); });
      var nextMFold = !allMShut;
      for (var mi = 0; mi < mSideCards.length; mi++) {
        var mc = mSideCards[mi];
        if (!mc || !mc.cardId) continue;
        var prevM = Boolean(mc.collapsed);
        setCardCollapsedInPayload(ui.rawPayload, mc.cardId, nextMFold);
        var mSeq = registerOptimisticFold("card:" + mc.cardId, "card", mc.cardId, nextMFold, prevM, true);
        post({ type: "toggleCollapse", cardId: mc.cardId, collapsed: nextMFold, foldSeq: mSeq });
      }
      renderIncremental(false);
      return;
    }
    var mmList = (ui.model && ui.model.cards) || [];
    var allMmShut = mmList.length > 0 && mmList.every(function (c) { return Boolean(ui.localFold["mon-card:" + c.groupKey]); });
    var nextMmFold = !allMmShut;
    for (var mmi = 0; mmi < mmList.length; mmi++) {
      var mmc = mmList[mmi];
      if (!mmc || !mmc.groupKey) continue;
      ui.localFold["mon-card:" + mmc.groupKey] = nextMmFold;
    }
    renderIncremental(false);
  }

  // Expose controlled test API for headless Edge verification (never modifies external state).
  window.__LOA_UI__ = {
    getState: function () {
      return {
        surface: ui.surface,
        style: ui.style,
        openPeekId: ui.openPeekId,
        openMore: ui.openMore,
        localFold: ui.localFold,
        pendingFolds: ui.pendingFolds,
        scoreState: ui.scoreState
          ? {
              win: ui.scoreState.win,
              open: ui.scoreState.open,
              fold: ui.scoreState.fold,
              tabs: ui.scoreState.tabs,
              idle: ui.scoreState.idle,
              hover: ui.scoreState.hover,
              width: ui.scoreState.width,
            }
          : null,
        drafts: ui.drafts,
        dragging: Boolean(drag && drag.started),
        modalKind: ui.activeModal ? ui.activeModal.kind : null,
        remoteActiveView: remoteState.activeView,
        remoteOnline: remoteState.online,
        hostDisconnected: hostWatchdog.disconnected,
      };
    },
    getRemoteState: function () {
      return remoteState;
    },
    getHostState: function () {
      return {
        hostId: hostWatchdog.hostId,
        intervalMs: hostWatchdog.intervalMs,
        lastBeatMs: hostWatchdog.lastBeatMs,
        disconnected: hostWatchdog.disconnected,
      };
    },
    getFoldAllInfo: getFoldAllInfo,
    toggleFoldAll: toggleFoldAll,
    syncVisualViewport: syncVisualViewportImmediate,
    openConversation: function (sk, opts) {
      openConversationView(sk, opts);
    },
    openTaskRound: function (roundId, workId) {
      openTaskRoundView(roundId, workId);
    },
    closeConversation: function () {
      closeRemoteView();
    },
    setStyle: function (s) {
      applyStyle(s);
    },
    setSurface: function (s) {
      applySurface(s);
    },
    receiveMessage: function (msg) {
      window.dispatchEvent(new MessageEvent("message", { data: msg }));
    },
  };

  // Initial mount
  applyStyle(currentStyle, { preserveScroll: false });
  post({ type: "ready" });
})();
