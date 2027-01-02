/* LordOfAgent Remote — Phone View-State Store & Page-Message Host Shim.
 *
 * The phone displays what the PC computed:
 * - Score style renders the PC's ScoreModel directly (with local presentation prefs overlaid).
 * - Merged style renders the PC's slim `merged_state` (sent only while merged style is active).
 * - Details come from PC `fetchItemDetail` over E2E `detail_request`/`detail_result`, showing
 *   cached conversation page or snapshot text at once and keeping the offline note when PC is offline.
 */
(function (root) {
  "use strict";

  var VIEW_STATE_KEY = "loa_remote_view_state_v1";
  var PC_ONLY_TOAST = "这个操作要在电脑上做";
  var TASK_RESULT_PC_NOTE = "完整任务结果可在电脑上查看。";
  var RT_FULL_PC_NOTE = "完整圆桌记录可在电脑上查看。";
  var CONV_FULL_PC_NOTE = "点「全文」读取完整对话，或可在电脑上查看。";

  var MAP_KEYS = [
    "cardCollapsed", "monFold", "localFold", "treeExpanded", "finishedByNode",
    "rtGroupExpanded", "rtTabs", "rtSelectedParticipants", "workRoundsExpanded",
    "scoreTabs", "scoreRoundSel", "openMore",
  ];
  var BOOL_KEYS = ["finishedExpanded", "compact", "quotaCollapsed", "roundtablesCollapsed", "scoreIdle"];
  var ARR_KEYS = ["rtExpandedIds", "scoreRtExpanded"];
  var TASK_STATUS_CN = {
    running: "运行中", queued: "排队中", starting: "启动中", completed: "已完成",
    completed_unconfirmed: "已完成", failed: "失败", cancelled: "已取消",
    waiting_approval: "待审批", waiting_user: "待处理", timed_out: "达时限",
  };
  var FINISHED_ST = { completed: 1, completed_unconfirmed: 1, failed: 1, cancelled: 1, timed_out: 1, taken_over: 1 };

  var clone = function (o) { return JSON.parse(JSON.stringify(o)); };
  var esc = function (v) {
    return String(v == null ? "" : v).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  };
  var mathText = function (v) {
    var rules = root.LoaLayoutRules;
    return rules && rules.remote ? rules.remote.renderMathText(v) : esc(v);
  };
  var richTaskText = function (v) {
    var s = String(v == null ? "" : v);
    var rules = root.LoaLayoutRules;
    if (rules && rules.remote && typeof rules.remote.renderInertMarkdown === "function" && /(?:^|\n)\s*\|[^\n]+\|\s*\n\s*\|?\s*:?-{3,}:?\s*\|/.test(s)) {
      return rules.remote.renderInertMarkdown(s);
    }
    return mathText(s);
  };
  var cliLabel = function (cli) { return cli === "codex" ? "Codex" : cli === "agy" ? "agy" : "Claude"; };
  var formatHM = function (sec) {
    if (!Number.isFinite(sec)) return "";
    var d = new Date(sec * 1000);
    return String(d.getHours()).padStart(2, "0") + ":" + String(d.getMinutes()).padStart(2, "0");
  };

  function defaultViewState() {
    var st = {
      scoreWindowHours: 8, timelineWindowHours: 6, timelineStyle: "color", timelineUnit: "wpm",
      uiStyle: null, theme: null, manualSurface: null,
    };
    MAP_KEYS.forEach(function (k) { st[k] = {}; });
    BOOL_KEYS.forEach(function (k) { st[k] = false; });
    ARR_KEYS.forEach(function (k) { st[k] = []; });
    return st;
  }

  function sanitizeViewState(raw) {
    var base = defaultViewState();
    if (!raw || typeof raw !== "object") return base;
    MAP_KEYS.forEach(function (k) {
      if (raw[k] && typeof raw[k] === "object" && !Array.isArray(raw[k])) base[k] = Object.assign({}, raw[k]);
    });
    BOOL_KEYS.forEach(function (k) { if (typeof raw[k] === "boolean") base[k] = raw[k]; });
    ARR_KEYS.forEach(function (k) {
      if (Array.isArray(raw[k])) base[k] = raw[k].filter(function (x) { return typeof x === "string" && x; });
    });
    if (raw.scoreWindowHours === 3 || raw.scoreWindowHours === 8 || raw.scoreWindowHours === 24) base.scoreWindowHours = raw.scoreWindowHours;
    if (raw.timelineWindowHours === 1 || raw.timelineWindowHours === 6 || raw.timelineWindowHours === 24) base.timelineWindowHours = raw.timelineWindowHours;
    if (/^(color|waveform|wave|bars)$/.test(String(raw.timelineStyle || ""))) base.timelineStyle = raw.timelineStyle;
    if (raw.timelineUnit === "wpm" || raw.timelineUnit === "quota_pct_hr") base.timelineUnit = raw.timelineUnit;
    if (raw.uiStyle === "score" || raw.uiStyle === "merged") base.uiStyle = raw.uiStyle;
    if (raw.theme === "dark" || raw.theme === "light") base.theme = raw.theme;
    if (raw.manualSurface === "sidebar" || raw.manualSurface === "monitor") base.manualSurface = raw.manualSurface;
    return base;
  }

  var viewStateStore = (function () {
    function load() {
      try {
        var raw = root.localStorage && root.localStorage.getItem(VIEW_STATE_KEY);
        if (raw) return sanitizeViewState(JSON.parse(raw));
      } catch (_e) {}
      return defaultViewState();
    }
    var state = load();
    function syncBodyClasses() {
      if (typeof document !== "undefined" && document.body) {
        document.body.classList.toggle("loa-compact", Boolean(state.compact));
      }
    }
    function save() {
      try { if (root.localStorage) root.localStorage.setItem(VIEW_STATE_KEY, JSON.stringify(state)); } catch (_e) {}
      syncBodyClasses();
    }
    syncBodyClasses();
    return {
      get: function () { return state; },
      reload: function () { state = load(); syncBodyClasses(); return state; },
      save: save,
      syncBodyClasses: syncBodyClasses,
      clearSessionScoped: function () {
        var keep = { uiStyle: state.uiStyle, theme: state.theme, manualSurface: state.manualSurface };
        state = Object.assign(defaultViewState(), keep);
        save();
      },
    };
  })();

  function applyTreeFolds(nodes, treeExpanded) {
    if (!Array.isArray(nodes) || !treeExpanded) return;
    for (var i = 0; i < nodes.length; i++) {
      var n = nodes[i];
      if (!n) continue;
      if (n.nodeKey && Object.prototype.hasOwnProperty.call(treeExpanded, n.nodeKey)) n.isExpanded = Boolean(treeExpanded[n.nodeKey]);
      if (Array.isArray(n.children)) applyTreeFolds(n.children, treeExpanded);
    }
  }

  function composeStatePayload(scoreModel, mergedPayload, viewStateOpt) {
    var vs = viewStateOpt || viewStateStore.get();
    var sm = clone(scoreModel || {});
    sm.live = true;
    if (vs.scoreWindowHours === 3 || vs.scoreWindowHours === 8 || vs.scoreWindowHours === 24) sm.windowHours = vs.scoreWindowHours;
    (Array.isArray(sm.cards) ? sm.cards : []).forEach(function (c) {
      if (c && Object.prototype.hasOwnProperty.call(vs.cardCollapsed, c.id)) c.collapsed = Boolean(vs.cardCollapsed[c.id]);
    });
    var roundtableUi = {
      groupExpanded: Object.assign({}, vs.rtGroupExpanded),
      expandedIds: Array.isArray(vs.rtExpandedIds) ? vs.rtExpandedIds.slice() : [],
      tabs: Object.assign({}, vs.rtTabs),
      selectedParticipants: Object.assign({}, vs.rtSelectedParticipants),
    };
    sm.roundtableUi = roundtableUi;

    var base = mergedPayload && typeof mergedPayload === "object"
      ? clone(mergedPayload)
      : {
          version: 1, nowMs: (sm.now || Math.floor(Date.now() / 1000)) * 1000, paused: Boolean(sm.paused),
          totalTaskCount: 0, attentionCount: 0, attentionRows: [], runningCount: 0, queuedCount: 0,
          finishedCount: 0, finishedFailedCount: 0, finishedUnreadCount: 0,
          cardGroups: [], cardsSnapshot: [], turns24hByCard: {}, cardOrderById: {}, sessionMetaByKey: {},
          stagedByTarget: {}, receiptsByTarget: {}, timeline: null, quota: null, roundtables: [],
          roundtablesSummaryText: "",
          viewModel: { paused: Boolean(sm.paused), cards: [], ungroupedConversations: [], ungroupedDirectActiveTree: [], ungroupedDirectFinishedTree: [], ownerUnverifiedActiveTree: [], ownerUnverifiedFinishedTree: [] },
        };

    Object.assign(base, {
      score: sm, scoreWindowHours: sm.windowHours || 8, compact: Boolean(vs.compact),
      finishedExpanded: Boolean(vs.finishedExpanded), timelineWindowHours: vs.timelineWindowHours,
      timelineStyle: vs.timelineStyle, timelineUnit: vs.timelineUnit,
      roundtablesCollapsed: Boolean(vs.roundtablesCollapsed), roundtableUi: roundtableUi, supportsDelegation: false,
      state_stale: Boolean(sm.state_stale), state_stale_reason: sm.state_stale ? (sm.state_stale_reason || null) : null,
    });
    if (base.quota && typeof base.quota === "object") base.quota.collapsed = Boolean(vs.quotaCollapsed);
    (Array.isArray(base.cardGroups) ? base.cardGroups : []).forEach(function (g) {
      applyTreeFolds(g && g.nodes, vs.treeExpanded);
    });
    var vmCards = base.viewModel && Array.isArray(base.viewModel.cards) ? base.viewModel.cards : [];
    vmCards.forEach(function (vc) {
      if (!vc) return;
      if (Object.prototype.hasOwnProperty.call(vs.cardCollapsed, vc.cardId)) vc.collapsed = Boolean(vs.cardCollapsed[vc.cardId]);
      if (vc.cardDirectFinishedNodeKey && Object.prototype.hasOwnProperty.call(vs.finishedByNode, vc.cardDirectFinishedNodeKey)) {
        vc.cardDirectFinishedExpanded = Boolean(vs.finishedByNode[vc.cardDirectFinishedNodeKey]);
      }
      applyTreeFolds(vc.cardDirectActiveTree, vs.treeExpanded);
      applyTreeFolds(vc.cardDirectFinishedTree, vs.treeExpanded);
      (Array.isArray(vc.conversationNodes) ? vc.conversationNodes : []).forEach(function (cn) {
        if (!cn) return;
        if (cn.finishedNodeKey && Object.prototype.hasOwnProperty.call(vs.finishedByNode, cn.finishedNodeKey)) {
          cn.finishedExpanded = Boolean(vs.finishedByNode[cn.finishedNodeKey]);
        }
        applyTreeFolds(cn.activeTaskTree, vs.treeExpanded);
        applyTreeFolds(cn.finishedTaskTree, vs.treeExpanded);
      });
    });
    return base;
  }

  function buildOfflineDetailFallback(msg, scoreModel, cachedConvPage, opts) {
    var sm = scoreModel || {};
    var nowSec = Number(sm.now) || Math.floor(Date.now() / 1000);
    var itemId = String((msg && msg.itemId) || "");
    var kind = (msg && msg.itemKind) || (itemId.indexOf("task:") === 0 ? "task" : itemId.indexOf("rt:") === 0 ? "roundtable" : "conversation");
    var pending = Boolean(opts && opts.pendingPcFetch);

    if (kind === "conversation") {
      var sk = (msg && msg.sessionKey) || (itemId.indexOf("conv:") === 0 ? itemId.slice(5) : itemId);
      var conv = (Array.isArray(sm.convs) ? sm.convs : []).find(function (c) { return c && c.id === sk; }) || null;
      if (cachedConvPage && Array.isArray(cachedConvPage.turns) && cachedConvPage.turns.length > 0) {
        var talk = [];
        cachedConvPage.turns.forEach(function (tr) {
          var ts = tr.timestamp ? Math.trunc(Date.parse(tr.timestamp) / 1000) : nowSec;
          if (!Number.isFinite(ts)) ts = nowSec;
          if (tr.user_text) talk.push(["u", ts, tr.user_text]);
          if (tr.assistant_text) talk.push(["a", ts, tr.assistant_text, ""]);
        });
        var last = cachedConvPage.turns[cachedConvPage.turns.length - 1];
        return {
          type: "detailResult", itemId: itemId || "conv:" + sk, kind: "conversation", loading: false,
          turn: last.turn, timestamp: last.timestamp || "", userText: last.user_text || "",
          assistantText: last.assistant_text || "", digest: { talk: talk },
        };
      }
      var prompt = (conv && conv.latestPrompt) || (conv && Array.isArray(conv.asks) && conv.asks.length ? conv.asks[conv.asks.length - 1][1] : "") || "";
      var tsFb = (conv && conv.lastEventAt && Math.min(nowSec, conv.lastEventAt)) || nowSec;
      var note = pending ? "" : CONV_FULL_PC_NOTE;
      return {
        type: "detailResult", itemId: itemId || "conv:" + sk, kind: "conversation",
        loading: pending && !prompt, turn: (conv && conv.turns) || null, userText: prompt,
        assistantText: prompt && note ? note : "", error: !prompt && note ? note : "",
        digest: { talk: prompt ? (note ? [["u", tsFb, prompt], ["a", tsFb, note, ""]] : [["u", tsFb, prompt]]) : [] },
      };
    }

    if (kind === "task") {
      var tid = (msg && msg.taskId) || (itemId.indexOf("task:") === 0 ? itemId.slice(5) : itemId);
      var tasks = Array.isArray(sm.tasks) ? sm.tasks : [];
      var task = tasks.find(function (t) { return t && t.id === tid; }) || null;
      var crew = {};
      if (task) {
        tasks.forEach(function (ch) {
          if (ch && ch.parent === task.id) {
            if (Array.isArray(ch.log) && ch.log.length) crew[ch.id] = ch.log;
            else if (ch.excerpt) crew[ch.id] = [[Math.min(nowSec, ch.en || ch.st || nowSec), ch.excerpt]];
          }
        });
      }
      var logs = task && Array.isArray(task.log) ? task.log : [];
      var excerpt = (task && task.excerpt) || "";
      var errReason = (task && task.err) || "";
      var fin = task ? Boolean(FINISHED_ST[task.status]) : true;
      var resultText = logs.length
        ? logs.map(function (e) { return String(e[1] || ""); }).filter(Boolean).join("\n")
        : excerpt
        ? (fin && !pending ? excerpt + "\n\n（" + TASK_RESULT_PC_NOTE + "）" : excerpt)
        : !errReason && !pending ? TASK_RESULT_PC_NOTE : "";
      return {
        type: "detailResult", itemId: itemId || "task:" + tid, kind: "task",
        loading: pending && !excerpt && !logs.length && !errReason,
        excerpt: excerpt, resultText: resultText, errorReason: errReason,
        inbox: task && Array.isArray(task.inbox) ? task.inbox : [], digest: { log: logs, crew: crew },
      };
    }

    var rtId = (msg && (msg.rtId || msg.roundtableId)) || (itemId.indexOf("rt:") === 0 ? itemId.slice(3) : itemId);
    var rt = (Array.isArray(sm.rts) ? sm.rts : []).find(function (r) { return r && r.id === rtId; }) || null;
    var hasRoundText = false;
    var hydrated = (rt && Array.isArray(rt.rounds) ? rt.rounds : []).map(function (rn, ri) {
      var log = Array.isArray(rn.log) ? rn.log.slice() : [];
      if (!log.length && rn.say && typeof rn.say === "object") {
        Object.keys(rn.say).forEach(function (spk) {
          if (rn.say[spk]) log.push([(rn.at && rn.at[spk]) || rn.st || nowSec, cliLabel(spk), String(rn.say[spk])]);
        });
      }
      if (log.length) hasRoundText = true;
      return Object.assign({}, rn, { n: rn.n || ri + 1, title: rn.title || (rn.n === 1 ? "独立作答" : "交叉复核"), log: log });
    });
    if (!hasRoundText && !pending) {
      hydrated = [{ n: (rt && rt.currentRound) || 1, st: (rt && rt.st) || nowSec, at: {}, say: {}, why: {}, title: "需在电脑查看", log: [[0, "", RT_FULL_PC_NOTE]] }];
    } else if (hasRoundText && !pending) {
      hydrated[hydrated.length - 1].log.push([0, "说明", "以上为当前快照摘要，" + RT_FULL_PC_NOTE]);
    }
    return {
      type: "detailResult", itemId: itemId || "rt:" + rtId, kind: "roundtable",
      loading: pending && !hasRoundText, digest: { pts: (rt && Array.isArray(rt.pts) ? rt.pts : []), rounds: hydrated },
    };
  }

  var openTaskModalId = null;

  function renderTaskModalBodyHtml(task, detail, opts) {
    var parts = [];
    var cli = (detail && detail.cli) || (task && task.cli) || "";
    var st = (detail && detail.status) || (task && task.status) || "";
    var rd = (detail && detail.round) || (task && task.round) || 1;
    var meta = [cli && cliLabel(cli), st && (TASK_STATUS_CN[st] || st), rd > 1 && ("第 " + rd + " 轮")].filter(Boolean);
    if (meta.length) parts.push('<div class="loa-peek-meta">' + esc(meta.join(" · ")) + "</div>");
    var err = (detail && detail.errorReason) || (task && task.err) || "";
    if (err) parts.push('<div class="loa-peek-err loa-selectable">' + esc(err) + "</div>");
    var resultText = detail && typeof detail.resultText === "string" ? detail.resultText : "";
    var logs = (detail && detail.digest && Array.isArray(detail.digest.log) && detail.digest.log.length ? detail.digest.log : task && Array.isArray(task.log) ? task.log : []);
    var excerpt = (detail && detail.excerpt) || (task && task.excerpt) || "";
    if (resultText) {
      parts.push('<div class="loa-modal-box loa-selectable">' + richTaskText(resultText) + "</div>");
    } else if (logs.length) {
      parts.push('<div class="loa-full-turns loa-selectable">' + logs.map(function (e) {
        return '<div class="loa-full-turn"><div class="loa-full-hdr"><span class="num">' + esc(formatHM(e[0])) + '</span></div><pre class="loa-full-txt">' + mathText(e[1] || "") + "</pre></div>";
      }).join("") + "</div>");
    } else if (excerpt) {
      parts.push('<div class="loa-modal-box loa-selectable">' + richTaskText(excerpt) + "</div>");
    }
    var inbox = (detail && Array.isArray(detail.inbox) && detail.inbox.length ? detail.inbox : task && Array.isArray(task.inbox) ? task.inbox : []);
    if (inbox.length) {
      parts.push('<div class="loa-modal-box"><div class="loa-peek-meta">任务信箱</div>' + inbox.map(function (m) {
        return '<div class="loa-rt-row loa-selectable">' + esc((m.delivered_at ? "✓ " : "● ") + (m.text || "")) + "</div>";
      }).join("") + "</div>");
    }
    if (!detail && !(opts && opts.pendingPcFetch)) parts.push('<p class="loa-peek-muted">' + esc(TASK_RESULT_PC_NOTE) + "</p>");
    return parts.join("");
  }

  function openPhoneTaskResultModal(taskId, scoreModel, workId, detailOverride, opts) {
    var backdrop = typeof document !== "undefined" ? document.getElementById("loa-modal-backdrop") : null;
    if (!backdrop) return false;
    var tasks = scoreModel && Array.isArray(scoreModel.tasks) ? scoreModel.tasks : [];
    var task = tasks.find(function (t) { return t && t.id === taskId; }) || (workId ? tasks.find(function (t) { return t && (t.workId === workId || t.id === workId); }) : null) || null;
    var title = (detailOverride && detailOverride.title) || (task && task.title) || taskId || "任务结果";
    openTaskModalId = (task && task.id) || taskId || null;
    backdrop.innerHTML =
      '<div class="loa-modal" role="dialog" aria-modal="true" aria-label="' + esc(title) + '">' +
      '<div class="loa-modal-hdr"><h2>' + esc(title) + '</h2><button type="button" class="loa-icon-btn" data-act="closeModal" aria-label="关闭">×</button></div>' +
      '<div class="loa-modal-body" id="loaPhoneTaskModalBody">' + renderTaskModalBodyHtml(task, detailOverride, opts) + "</div>" +
      '<div class="loa-modal-foot"><button type="button" class="loa-btn-sm loa-btn-pri" data-act="closeModal">关闭</button></div></div>';
    backdrop.hidden = false;
    return true;
  }

  function updatePhoneTaskResultModal(taskId, detail, scoreModel) {
    var backdrop = typeof document !== "undefined" ? document.getElementById("loa-modal-backdrop") : null;
    var body = typeof document !== "undefined" ? document.getElementById("loaPhoneTaskModalBody") : null;
    if (!backdrop || backdrop.hidden || !body || !detail || (openTaskModalId && taskId && openTaskModalId !== taskId)) return false;
    var task = (scoreModel && Array.isArray(scoreModel.tasks) ? scoreModel.tasks : []).find(function (t) { return t && t.id === taskId; }) || null;
    body.innerHTML = renderTaskModalBodyHtml(task, detail, { pendingPcFetch: false });
    return true;
  }

  var pendingOpens = {};

  function openSessionOnPc(sessionKey, replaceIneligible, opts) {
    var rules = root.LoaLayoutRules && root.LoaLayoutRules.remote;
    var identity = typeof opts.getIdentity === "function" ? opts.getIdentity() : null;
    if (!rules || !identity || typeof opts.submitOperation !== "function") return showPhoneToast(opts.emit, PC_ONLY_TOAST, "warn");
    if (!identity.online) return showPhoneToast(opts.emit, "电脑离线，现在没法打开对话", "warn");
    for (var id in pendingOpens) {
      if (pendingOpens[id].sessionKey === sessionKey) return showPhoneToast(opts.emit, "电脑正在打开这个对话…", "info");
    }
    var op = rules.buildOpenSessionOp({ machine_id: identity.machine_id, store_id: identity.store_id, session_key: sessionKey, replace_ineligible: replaceIneligible });
    pendingOpens[op.reply_id] = {
      sessionKey: sessionKey,
      timer: setTimeout(function () {
        delete pendingOpens[op.reply_id];
        showPhoneToast(opts.emit, "电脑还没回应，请稍后看这个对话的状态", "warn");
      }, 60000),
    };
    showPhoneToast(opts.emit, "正在让电脑打开这个对话…", "info");
    opts.submitOperation(op);
  }

  function handleOpenReceipt(receipt, emit) {
    if (!receipt || String(receipt.target || "").indexOf("open:") !== 0) return false;
    var sk = String(receipt.target).slice(5);
    var pending = pendingOpens[receipt.reply_id];
    if (!pending || receipt.state === "accepted" || receipt.state === "dispatch_committed") return true;
    clearTimeout(pending.timer);
    delete pendingOpens[receipt.reply_id];
    if (receipt.state === "confirmed") {
      if (typeof emit === "function" && sk) emit({ type: "remote.sessionOpening", session_key: sk, started_at_ms: Date.now() });
      showPhoneToast(emit, "电脑已打开这个对话", "info");
      return true;
    }
    var rules = root.LoaLayoutRules && root.LoaLayoutRules.remote;
    var why = receipt.reason === "window_offline" ? "电脑上没有打开 VS Code 窗口"
      : receipt.state === "expired" ? "请求已超时，请再试一次"
      : (rules && receipt.reason && rules.formatHoldReason(receipt.reason)) || "请到电脑上查看";
    showPhoneToast(emit, "没有打开：" + why, "warn");
    return true;
  }

  function showPhoneToast(emit, text, tone) {
    if (typeof emit === "function") return emit({ type: "stageResult", ok: tone === "info", message: String(text || PC_ONLY_TOAST) });
    var el = typeof document !== "undefined" ? document.getElementById("loa-toast") : null;
    if (!el) return;
    el.textContent = String(text || PC_ONLY_TOAST);
    el.dataset.tone = tone || "warn";
    el.hidden = false;
    el.classList.add("is-show");
  }

  function copySafe(text) {
    try { if (text && navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(String(text)).catch(function () {}); } catch (_e) {}
  }

  function handleLocalHostMessage(msg, hooks) {
    if (!msg || typeof msg !== "object") return false;
    var h = hooks || {};
    var vs = viewStateStore.get();
    var t = msg.type;
    var saveAndEmit = function (notifyMerged) {
      viewStateStore.save();
      if (h.reemitState) h.reemitState();
      if (notifyMerged && typeof h.onMergedPrefsChanged === "function") h.onMergedPrefsChanged();
      return true;
    };

    if (/^(saveRemoteDraft|locateTask|layoutMetrics|domInspection|remote\.watchConversation)$/.test(t)) return true;
    if (t === "copyText" || t === "roundtableCopyCmd") { copySafe(t === "copyText" ? msg.text : msg.cmd); return true; }
    if (t === "toggleCollapse" && msg.cardId) {
      vs.cardCollapsed[msg.cardId] = Boolean(msg.collapsed);
      viewStateStore.save();
      if (h.emit) h.emit({ type: "foldResult", cardId: msg.cardId, collapsed: Boolean(msg.collapsed), foldSeq: msg.foldSeq, ok: true });
      return true;
    }
    if (t === "toggleCompact") { vs.compact = typeof msg.compact === "boolean" ? msg.compact : !vs.compact; return saveAndEmit(false); }
    if (t === "toggleFinished") { vs.finishedExpanded = !vs.finishedExpanded; return saveAndEmit(true); }
    if (t === "toggleFinishedTasks" && msg.nodeKey) { vs.finishedByNode[msg.nodeKey] = !vs.finishedByNode[msg.nodeKey]; return saveAndEmit(true); }
    if (t === "toggleTreeNode") {
      var tkKey = msg.nodeKey || (msg.taskId ? "task:" + msg.taskId : "");
      if (tkKey) vs.treeExpanded[tkKey] = !(Object.prototype.hasOwnProperty.call(vs.treeExpanded, tkKey) ? Boolean(vs.treeExpanded[tkKey]) : true);
      return saveAndEmit(Boolean(tkKey));
    }
    if (t === "toggleWorkRounds") {
      var wkKey = msg.workId || msg.taskId || "";
      if (wkKey) vs.workRoundsExpanded[wkKey] = !vs.workRoundsExpanded[wkKey];
      return saveAndEmit(false);
    }
    if (t === "toggleQuotaCollapsed") { vs.quotaCollapsed = !vs.quotaCollapsed; return saveAndEmit(false); }
    if (t === "setScoreWindowHours") {
      var sh = Number(msg.hours);
      if (sh === 3 || sh === 8 || sh === 24) { vs.scoreWindowHours = sh; return saveAndEmit(false); }
      return true;
    }
    if (t === "setTimelineWindow") {
      var th = Number(msg.hours);
      var mergedChanged = th === 1 || th === 6 || th === 24;
      if (mergedChanged) vs.timelineWindowHours = th;
      if (th === 3 || th === 8 || th === 24) vs.scoreWindowHours = th;
      return saveAndEmit(mergedChanged);
    }
    if (t === "setTimelineStyle" && /^(color|waveform|wave|bars)$/.test(String(msg.style || ""))) { vs.timelineStyle = msg.style; return saveAndEmit(false); }
    if (t === "setTimelineUnit" && (msg.unit === "wpm" || msg.unit === "quota_pct_hr")) { vs.timelineUnit = msg.unit; return saveAndEmit(false); }
    if (t === "setUiStyle") {
      vs.uiStyle = msg.style === "merged" ? "merged" : "score";
      viewStateStore.save();
      if (typeof h.onStyleChanged === "function") h.onStyleChanged(vs.uiStyle);
      return true;
    }
    if (t === "roundtableSectionToggle") { vs.roundtablesCollapsed = !vs.roundtablesCollapsed; return saveAndEmit(false); }
    if (t === "roundtableGroupToggle" && msg.cardId) {
      vs.rtGroupExpanded[msg.cardId] = !(typeof msg.currentExpanded === "boolean" ? msg.currentExpanded : Boolean(vs.rtGroupExpanded[msg.cardId]));
      return saveAndEmit(false);
    }
    if (t === "roundtableToggle" && msg.rtId) {
      var idx = vs.rtExpandedIds.indexOf(msg.rtId);
      if (idx >= 0) vs.rtExpandedIds.splice(idx, 1); else vs.rtExpandedIds.push(msg.rtId);
      return saveAndEmit(true);
    }
    if (t === "roundtableTab" && msg.rtId) { vs.rtTabs[msg.rtId] = msg.tab || "discussion"; return saveAndEmit(false); }
    if (t === "roundtableSelectParticipant" && msg.rtId) { vs.rtSelectedParticipants[msg.rtId] = msg.participant || ""; return saveAndEmit(false); }

    if (t === "fetchDetail" || t === "detail") {
      var smNow = typeof h.getScoreModel === "function" ? h.getScoreModel() : null;
      var pcReq = typeof h.requestDetailFromPc === "function" && Boolean(h.requestDetailFromPc(msg, false));
      var emitFb = function (page) { if (h.emit) h.emit(buildOfflineDetailFallback(msg, smNow, page || null, { pendingPcFetch: pcReq })); };
      if ((msg.itemKind === "conversation" || (msg.itemId && msg.itemId.indexOf("conv:") === 0)) && typeof h.getCachedConversationPage === "function") {
        var skReq = msg.sessionKey || (msg.itemId && msg.itemId.indexOf("conv:") === 0 ? msg.itemId.slice(5) : "");
        try {
          var res = h.getCachedConversationPage(skReq);
          if (res && typeof res.then === "function") { res.then(emitFb, function () { emitFb(null); }); return true; }
          emitFb(res);
          return true;
        } catch (_e) {}
      }
      emitFb(null);
      return true;
    }
    if (t === "openTask" || t === "viewRoundResult") {
      var smTask = typeof h.getScoreModel === "function" ? h.getScoreModel() : null;
      var tid = msg.taskId || msg.roundId || "";
      var pcTaskReq = Boolean(tid && typeof h.requestDetailFromPc === "function" && h.requestDetailFromPc({ itemKind: "task", itemId: "task:" + tid, taskId: tid }, true));
      if (!openPhoneTaskResultModal(tid, smTask, msg.workId, null, { pendingPcFetch: pcTaskReq })) showPhoneToast(h.emit, TASK_RESULT_PC_NOTE, "info");
      return true;
    }
    if (t === "reopenSession" && msg.sessionKey) {
      openSessionOnPc(msg.sessionKey, msg.replaceIneligible === true, h);
      if (root.__LOA_UI__ && typeof root.__LOA_UI__.openConversation === "function") root.__LOA_UI__.openConversation(msg.sessionKey);
      return true;
    }
    if (t === "openSession" || t === "selectMember") {
      if (msg.sessionKey && root.__LOA_UI__ && typeof root.__LOA_UI__.openConversation === "function") {
        root.__LOA_UI__.openConversation(msg.sessionKey);
        return true;
      }
      showPhoneToast(h.emit, PC_ONLY_TOAST, "warn");
      return true;
    }
    if (t === "openRouteMap" && msg.cardId && typeof h.openRouteMap === "function") {
      h.openRouteMap(String(msg.cardId));
      return true;
    }
    showPhoneToast(h.emit, PC_ONLY_TOAST, "warn");
    return true;
  }

  root.LoaSnapshotModel = {
    PC_ONLY_TOAST: PC_ONLY_TOAST,
    TASK_RESULT_PC_NOTE: TASK_RESULT_PC_NOTE,
    RT_FULL_PC_NOTE: RT_FULL_PC_NOTE,
    CONV_FULL_PC_NOTE: CONV_FULL_PC_NOTE,
    viewState: viewStateStore,
    composeStatePayload: composeStatePayload,
    buildOfflineDetailFallback: buildOfflineDetailFallback,
    openPhoneTaskResultModal: openPhoneTaskResultModal,
    updatePhoneTaskResultModal: updatePhoneTaskResultModal,
    handleLocalHostMessage: handleLocalHostMessage,
    showPhoneToast: showPhoneToast,
    handleOpenReceipt: handleOpenReceipt,
  };
})(window);
