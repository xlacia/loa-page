/* LordOfAgent Remote — Snapshot-to-UI Model Adapter, Persistent View State & Phone Host Shim.
 * Builds the full state payload expected by BOTH `score` and `merged` shared renderers
 * from a Contract v1 Snapshot (`snapshot.model` + `snapshot.sessions`), keeps phone-local
 * view state across snapshots and reloads, resolves inline details from cached/snapshot data
 * without endless loading, and ensures PC-only actions never drop silently.
 * Zero dependency on fixtures or fakeBackend.
 */
(function (root) {
  "use strict";

  var VIEW_STATE_KEY = "loa_remote_view_state_v1";
  var PC_ONLY_TOAST = "这个操作要在电脑上做";
  var TASK_RESULT_PC_NOTE = "完整任务结果可在电脑上查看。";
  var RT_FULL_PC_NOTE = "完整圆桌记录可在电脑上查看。";
  var CONV_FULL_PC_NOTE = "点「全文」读取完整对话，或可在电脑上查看。";

  function clone(obj) {
    return JSON.parse(JSON.stringify(obj));
  }

  function mathText(v) {
    var rules = root.LoaLayoutRules;
    return rules && rules.remote ? rules.remote.renderMathText(v) : esc(v);
  }

  function esc(v) {
    return String(v == null ? "" : v)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function cliLabel(cli) {
    if (cli === "codex") return "Codex";
    if (cli === "agy") return "agy";
    return "Claude";
  }

  function statusLabelForTask(st) {
    var m = {
      running: "运行中",
      queued: "排队中",
      starting: "启动中",
      completed: "已完成",
      completed_unconfirmed: "已完成",
      failed: "失败",
      cancelled: "已取消",
      waiting_approval: "待审批",
      waiting_user: "待处理",
      timed_out: "达时限",
    };
    return m[st] || st || "运行中";
  }

  function isFinishedStatus(st) {
    return (
      st === "completed" ||
      st === "completed_unconfirmed" ||
      st === "failed" ||
      st === "cancelled" ||
      st === "timed_out" ||
      st === "taken_over"
    );
  }

  function pad2(n) {
    return String(Math.floor(Math.max(0, n))).padStart(2, "0");
  }

  function formatHM(sec) {
    if (!Number.isFinite(sec)) return "";
    var d = new Date(sec * 1000);
    return pad2(d.getHours()) + ":" + pad2(d.getMinutes());
  }

  function formatDurationShort(sec) {
    var s = Math.max(0, Number(sec) || 0);
    if (s >= 3600) {
      var h = Math.floor(s / 3600);
      var m = Math.floor((s % 3600) / 60);
      return m > 0 ? h + "h " + m + "m" : h + "h";
    }
    return Math.max(1, Math.round(s / 60)) + "m";
  }

  function formatTokensCompact(n) {
    var v = Number(n) || 0;
    if (v <= 0) return "";
    if (v >= 1e6) return (v / 1e6).toFixed(1) + "M";
    if (v >= 1000) return Math.round(v / 1000) + "k";
    return String(Math.round(v));
  }

  function defaultViewState() {
    return {
      cardCollapsed: {},
      monFold: {},
      localFold: {},
      treeExpanded: {},
      finishedExpanded: false,
      finishedByNode: {},
      compact: false,
      scoreWindowHours: 8,
      timelineWindowHours: 6,
      timelineStyle: "color",
      timelineUnit: "wpm",
      quotaCollapsed: false,
      roundtablesCollapsed: false,
      rtGroupExpanded: {},
      rtExpandedIds: [],
      rtTabs: {},
      rtSelectedParticipants: {},
      workRoundsExpanded: {},
      scoreTabs: {},
      scoreIdle: false,
      scoreRoundSel: {},
      scoreRtExpanded: [],
      openMore: {},
      seenConvs: {},
      seenTasks: {},
      uiStyle: null,
      theme: null,
      manualSurface: null,
    };
  }

  function sanitizeViewState(raw) {
    var base = defaultViewState();
    if (!raw || typeof raw !== "object") return base;
    if (raw.cardCollapsed && typeof raw.cardCollapsed === "object") base.cardCollapsed = Object.assign({}, raw.cardCollapsed);
    if (raw.monFold && typeof raw.monFold === "object") base.monFold = Object.assign({}, raw.monFold);
    if (raw.localFold && typeof raw.localFold === "object") base.localFold = Object.assign({}, raw.localFold);
    if (raw.treeExpanded && typeof raw.treeExpanded === "object") base.treeExpanded = Object.assign({}, raw.treeExpanded);
    if (typeof raw.finishedExpanded === "boolean") base.finishedExpanded = raw.finishedExpanded;
    if (raw.finishedByNode && typeof raw.finishedByNode === "object") base.finishedByNode = Object.assign({}, raw.finishedByNode);
    if (typeof raw.compact === "boolean") base.compact = raw.compact;
    if (raw.scoreWindowHours === 3 || raw.scoreWindowHours === 8 || raw.scoreWindowHours === 24) {
      base.scoreWindowHours = raw.scoreWindowHours;
    }
    if (raw.timelineWindowHours === 1 || raw.timelineWindowHours === 6 || raw.timelineWindowHours === 24) {
      base.timelineWindowHours = raw.timelineWindowHours;
    }
    if (
      raw.timelineStyle === "color" ||
      raw.timelineStyle === "waveform" ||
      raw.timelineStyle === "wave" ||
      raw.timelineStyle === "bars"
    ) {
      base.timelineStyle = raw.timelineStyle;
    }
    if (raw.timelineUnit === "wpm" || raw.timelineUnit === "quota_pct_hr") {
      base.timelineUnit = raw.timelineUnit;
    }
    if (typeof raw.quotaCollapsed === "boolean") base.quotaCollapsed = raw.quotaCollapsed;
    if (typeof raw.roundtablesCollapsed === "boolean") base.roundtablesCollapsed = raw.roundtablesCollapsed;
    if (raw.rtGroupExpanded && typeof raw.rtGroupExpanded === "object") base.rtGroupExpanded = Object.assign({}, raw.rtGroupExpanded);
    if (Array.isArray(raw.rtExpandedIds)) {
      base.rtExpandedIds = raw.rtExpandedIds.filter(function (x) { return typeof x === "string" && x; });
    }
    if (raw.rtTabs && typeof raw.rtTabs === "object") base.rtTabs = Object.assign({}, raw.rtTabs);
    if (raw.rtSelectedParticipants && typeof raw.rtSelectedParticipants === "object") {
      base.rtSelectedParticipants = Object.assign({}, raw.rtSelectedParticipants);
    }
    if (raw.workRoundsExpanded && typeof raw.workRoundsExpanded === "object") {
      base.workRoundsExpanded = Object.assign({}, raw.workRoundsExpanded);
    }
    if (raw.scoreTabs && typeof raw.scoreTabs === "object") base.scoreTabs = Object.assign({}, raw.scoreTabs);
    if (typeof raw.scoreIdle === "boolean") base.scoreIdle = raw.scoreIdle;
    if (raw.scoreRoundSel && typeof raw.scoreRoundSel === "object") base.scoreRoundSel = Object.assign({}, raw.scoreRoundSel);
    if (Array.isArray(raw.scoreRtExpanded)) {
      base.scoreRtExpanded = raw.scoreRtExpanded.filter(function (x) { return typeof x === "string" && x; });
    }
    if (raw.openMore && typeof raw.openMore === "object") base.openMore = Object.assign({}, raw.openMore);
    if (raw.seenConvs && typeof raw.seenConvs === "object") base.seenConvs = Object.assign({}, raw.seenConvs);
    if (raw.seenTasks && typeof raw.seenTasks === "object") base.seenTasks = Object.assign({}, raw.seenTasks);
    if (raw.uiStyle === "score" || raw.uiStyle === "merged") base.uiStyle = raw.uiStyle;
    if (raw.theme === "dark" || raw.theme === "light") base.theme = raw.theme;
    if (raw.manualSurface === "sidebar" || raw.manualSurface === "monitor") base.manualSurface = raw.manualSurface;
    return base;
  }

  function createViewStateStore() {
    var state = load();

    function load() {
      try {
        if (root.localStorage) {
          var raw = root.localStorage.getItem(VIEW_STATE_KEY);
          if (raw) return sanitizeViewState(JSON.parse(raw));
        }
      } catch (_e) {}
      return defaultViewState();
    }

    function save() {
      try {
        if (root.localStorage) {
          root.localStorage.setItem(VIEW_STATE_KEY, JSON.stringify(state));
        }
      } catch (_e) {}
      syncBodyClasses();
    }

    function syncBodyClasses() {
      if (typeof document !== "undefined" && document.body) {
        document.body.classList.toggle("loa-compact", Boolean(state.compact));
      }
    }

    function clearSessionScoped() {
      var keepStyle = state.uiStyle;
      var keepTheme = state.theme;
      var keepSurface = state.manualSurface;
      state = defaultViewState();
      state.uiStyle = keepStyle;
      state.theme = keepTheme;
      state.manualSurface = keepSurface;
      save();
    }

    syncBodyClasses();

    return {
      get: function () {
        return state;
      },
      reload: function () {
        state = load();
        syncBodyClasses();
        return state;
      },
      save: save,
      syncBodyClasses: syncBodyClasses,
      clearSessionScoped: clearSessionScoped,
    };
  }

  var viewStateStore = createViewStateStore();

  function buildTimelineFromScore(sm, viewState) {
    var nowSec = Number(sm.now) || Math.floor(Date.now() / 1000);
    var winH =
      viewState.timelineWindowHours === 1 ||
      viewState.timelineWindowHours === 6 ||
      viewState.timelineWindowHours === 24
        ? viewState.timelineWindowHours
        : 6;
    var winSec = winH * 3600;
    var futureSec = Math.round(winSec * 0.1);
    var startSec = nowSec - (winSec - futureSec);
    var endSec = nowSec + futureSec;
    var spanSec = Math.max(60, endSec - startSec);
    var nowFrac = Math.max(0.1, Math.min(1, (nowSec - startSec) / spanSec));

    var cards = Array.isArray(sm.cards) ? sm.cards : [];
    var convs = Array.isArray(sm.convs) ? sm.convs : [];
    var tasks = Array.isArray(sm.tasks) ? sm.tasks : [];

    var counts = { running: 0, completed: 0, failed: 0 };
    var hasTasksOverall = tasks.length > 0 || convs.length > 0;
    var lanes = [];
    var hasVisibleTasks = false;

    function buildTicks(n) {
      var out = [];
      for (var i = 0; i < n; i++) {
        var frac = (i / (n - 1)) * nowFrac;
        var ts = startSec + frac * spanSec;
        out.push({
          pct: Math.round(frac * 1000) / 10,
          label: i === n - 1 ? formatHM(nowSec) : formatHM(ts),
          isNow: i === n - 1,
        });
      }
      return out;
    }

    function buildCardLane(cardId, cardName, laneConvs, laneTasks) {
      var rows = [];
      for (var ci = 0; ci < laneConvs.length; ci++) {
        var cv = laneConvs[ci];
        var buckets = Array.isArray(cv.b) ? cv.b : [];
        var inWinBuckets = buckets.filter(function (b) {
          return Array.isArray(b) && b[0] + 900 > startSec && b[0] <= endSec;
        });
        var isRun = Boolean(cv.liveRunning || cv.approvalPending);
        var hasActivity =
          root.LoaLayoutRules && typeof root.LoaLayoutRules.hasConvActivityInWindow === "function"
            ? root.LoaLayoutRules.hasConvActivityInWindow(cv, startSec, endSec, { bucketStepSec: 900 })
            : Boolean(isRun || inWinBuckets.length > 0 || (cv.lastEventAt && cv.lastEventAt > startSec && cv.lastEventAt <= endSec));
        if (!hasActivity) {
          continue;
        }
        var bStart = inWinBuckets.length ? inWinBuckets[0][0] : (cv.lastEventAt || nowSec - 600);
        var bEnd = isRun ? nowSec : Math.min(nowSec, Math.max(bStart + 300, cv.lastEventAt || nowSec));
        var sFrac = Math.max(0, Math.min(nowFrac, (bStart - startSec) / spanSec));
        var eFrac = Math.max(sFrac + 0.02, Math.min(nowFrac, (bEnd - startSec) / spanSec));
        var tokSum = 0;
        for (var bi = 0; bi < inWinBuckets.length; bi++) tokSum += Number(inWinBuckets[bi][1]) || 0;
        rows.push({
          rowKind: "conversation",
          sessionKey: cv.id,
          cli: cv.cli || "claude",
          title: cv.title || cv.id,
          parentTitle: "",
          depth: 0,
          status: cv.approvalPending ? "waiting_for_approval" : isRun ? "running" : cv.closed ? "closed" : "idle",
          statusLabel: cv.approvalPending ? "等审批" : isRun ? "运行中" : cv.closed ? "已关闭" : "",
          visualKind: isRun ? "running" : "completed",
          isOverdue: false,
          startFrac: sFrac,
          endFrac: eFrac,
          startMs: bStart * 1000,
          endMs: bEnd * 1000,
          ownTotalDisplay: formatTokensCompact(tokSum) || (cv.turns ? cv.turns + " 轮" : ""),
          durationText: cv.turns ? cv.turns + " 轮" : "",
          tooltip: cv.latestPrompt || cv.title || cv.id,
          heatProfile: inWinBuckets.length ? { bucketStepSec: 900, quotaPctPer1mWt: 0.4, buckets: inWinBuckets } : null,
        });
      }

      for (var ti = 0; ti < laneTasks.length; ti++) {
        var tk = laneTasks[ti];
        var fin = isFinishedStatus(tk.status);
        var isRunTk = !fin;
        if (isRunTk) counts.running += 1;
        else if (tk.status === "failed" || tk.status === "timed_out") counts.failed += 1;
        else counts.completed += 1;

        var tStart = Number(tk.st) || nowSec - 600;
        var tEnd = isRunTk ? nowSec : Number(tk.en) || nowSec;
        if (!isRunTk && tEnd < startSec) continue;

        var tsFrac = Math.max(0, Math.min(nowFrac, (tStart - startSec) / spanSec));
        var teFrac = Math.max(tsFrac + 0.02, Math.min(nowFrac, (tEnd - startSec) / spanSec));
        var overdue = Boolean(isRunTk && tk.dl && nowSec > tk.dl);
        var dlFrac = tk.dl ? (tk.dl - startSec) / spanSec : null;
        var ovStartFrac = overdue && tk.dl ? Math.max(tsFrac, Math.min(teFrac, (tk.dl - startSec) / spanSec)) : null;
        var tkBuckets = Array.isArray(tk.b) ? tk.b : [];
        var tkTok = 0;
        for (var k = 0; k < tkBuckets.length; k++) tkTok += Number(tkBuckets[k][1]) || 0;

        rows.push({
          rowKind: "task",
          taskId: tk.id,
          cli: tk.cli || "codex",
          title: tk.title || tk.id,
          parentTitle: "",
          depth: tk.parent ? 1 : 0,
          status: tk.status || "running",
          statusLabel: tk.status === "waiting_approval" ? "等审批" : tk.status === "waiting_user" ? "等处理" : "",
          visualKind: tk.status === "failed" || tk.status === "timed_out" ? "failed" : isRunTk ? "running" : "completed",
          isOverdue: overdue,
          overdueStartFrac: ovStartFrac,
          deadlineFrac: dlFrac !== null && dlFrac >= 0 && dlFrac <= 1 ? dlFrac : null,
          startFrac: tsFrac,
          endFrac: teFrac,
          startMs: tStart * 1000,
          endMs: tEnd * 1000,
          ownTotalDisplay: formatTokensCompact(tkTok) || formatDurationShort(tEnd - tStart),
          durationText: formatDurationShort(tEnd - tStart),
          tooltip: tk.excerpt || tk.title || tk.id,
          heatProfile: tkBuckets.length ? { bucketStepSec: 900, quotaPctPer1mWt: 0.4, buckets: tkBuckets } : null,
        });
      }

      if (rows.length > 0) {
        hasVisibleTasks = true;
        lanes.push({
          laneKey: cardId || "__unattached__",
          cardId: cardId || null,
          cardName: cardName || "自由 CLI",
          rows: rows,
        });
      }
    }

    for (var i = 0; i < cards.length; i++) {
      var c = cards[i];
      buildCardLane(
        c.id,
        c.name,
        convs.filter(function (v) { return v.card === c.id; }),
        tasks.filter(function (t) { return t.card === c.id; })
      );
    }
    var looseConvs = convs.filter(function (v) { return !v.card; });
    var looseTasks = tasks.filter(function (t) { return !t.card; });
    if (looseConvs.length || looseTasks.length) {
      buildCardLane(null, "自由 CLI", looseConvs, looseTasks);
    }

    return {
      windowHours: winH,
      windowStartMs: startSec * 1000,
      windowEndMs: endSec * 1000,
      nowFrac: nowFrac,
      clockText: formatHM(nowSec),
      hasVisibleTasks: hasVisibleTasks,
      hasTasksOverall: hasTasksOverall,
      emptyWindowHint: "当前 " + winH + " 小时窗口内暂无活动记录",
      statusCounts: counts,
      ticks3: buildTicks(3),
      ticks6: buildTicks(6),
      lanes: lanes,
    };
  }

  function convertScoreRoundtableToMerged(rt, nowSec) {
    var rounds = Array.isArray(rt.rounds) ? rt.rounds : [];
    var isUnclosed = Boolean(rt.unclosed);
    var isTerminal = Boolean(rt.isTerminal || isUnclosed || (rt.en != null && rt.en <= nowSec));
    var statusLabel = isUnclosed
      ? "未收尾"
      : isTerminal
      ? rt.outcome === "agreed" || rt.outcome === "action_agreed"
        ? "达成一致"
        : "已结束"
      : "讨论中";
    var propositions = Array.isArray(rt.propositions) && rt.propositions.length
      ? rt.propositions
      : (Array.isArray(rt.pts) ? rt.pts : []).map(function (p) {
          var votes = p[2] || {};
          return {
            id: p[0],
            version: 1,
            text: p[1],
            unanimous: Object.keys(votes).length === 0,
          };
        });
    var participants = Array.isArray(rt.participants) && rt.participants.length
      ? rt.participants.map(function (p) {
          return Object.assign(
            {
              originMode: "new",
              originLabel: null,
              priorTurns: 0,
            },
            p
          );
        })
      : ["claude", "codex", "agy"]
          .filter(function (k) {
            return rounds.some(function (rn) {
              return (rn.at && rn.at[k] !== undefined) || (rn.say && rn.say[k] !== undefined);
            });
          })
          .map(function (k) {
            var lastSay = "";
            for (var ri = rounds.length - 1; ri >= 0; ri--) {
              if (rounds[ri].say && rounds[ri].say[k]) {
                lastSay = rounds[ri].say[k];
                break;
              }
            }
            return {
              participantId: k,
              cli: k,
              isHost: k === "claude",
              state: isTerminal ? "completed" : "running",
              stateLabel: isTerminal ? "已完成" : "讨论中",
              detached: false,
              costText: "",
              latestExcerpt: lastSay,
            };
          });

    return {
      roundtableId: rt.id,
      cardId: rt.card || null,
      title: rt.title || rt.id,
      status: rt.status || (isTerminal ? "completed" : "running"),
      statusLabel: statusLabel,
      outcome: rt.outcome || (isTerminal ? "agreed" : null),
      currentRound: rt.currentRound || rounds.length || 1,
      maxRounds: rt.maxRounds || Math.max(rounds.length || 1, 3),
      openBlockers: rt.openBlockers || 0,
      resolvedIssues: rt.resolvedIssues || 0,
      isTerminal: isTerminal,
      unclosed: isUnclosed,
      costSummaryText: rt.costSummaryText || "",
      projectedNextRoundText: rt.projectedNextRoundText || "",
      continuationCommand: rt.continuationCommand || "",
      participants: participants,
      issues: Array.isArray(rt.issues) ? rt.issues : [],
      propositions: propositions,
      evidence: Array.isArray(rt.evidence) ? rt.evidence : [],
      experiments: Array.isArray(rt.experiments) ? rt.experiments : [],
    };
  }

  function buildStatePayloadFromScore(scoreModel, sessionsMap, viewStateOpt) {
    var vs = viewStateOpt || viewStateStore.get();
    var sm = clone(scoreModel || {});
    sm.live = true;
    var nowSec = sm.now || Math.floor(Date.now() / 1000);
    var nowMs = nowSec * 1000;

    // Apply persisted phone-local view state onto ScoreModel BEFORE building derived models.
    if (vs.scoreWindowHours === 3 || vs.scoreWindowHours === 8 || vs.scoreWindowHours === 24) {
      sm.windowHours = vs.scoreWindowHours;
    }

    var cards = Array.isArray(sm.cards) ? sm.cards : [];
    var convs = Array.isArray(sm.convs) ? sm.convs : [];
    var tasks = Array.isArray(sm.tasks) ? sm.tasks : [];
    var rts = Array.isArray(sm.rts) ? sm.rts : [];
    var stagedList = Array.isArray(sm.staged) ? sm.staged : [];

    for (var cfi = 0; cfi < cards.length; cfi++) {
      var cardCfg = cards[cfi];
      if (cardCfg && Object.prototype.hasOwnProperty.call(vs.cardCollapsed, cardCfg.id)) {
        cardCfg.collapsed = Boolean(vs.cardCollapsed[cardCfg.id]);
      }
    }

    for (var csi = 0; csi < convs.length; csi++) {
      var cItem = convs[csi];
      if (cItem && Object.prototype.hasOwnProperty.call(vs.seenConvs, cItem.id)) {
        var seenAt = Number(vs.seenConvs[cItem.id]) || 0;
        var evAt = Number(cItem.lastEventAt) || 0;
        if (seenAt >= evAt) {
          cItem.unread = false;
        }
      }
    }

    for (var tsi = 0; tsi < tasks.length; tsi++) {
      var tItem = tasks[tsi];
      if (tItem && vs.seenTasks[tItem.id]) {
        tItem.unread = false;
      }
    }

    var roundtableUi = {
      groupExpanded: Object.assign({}, vs.rtGroupExpanded),
      expandedIds: Array.isArray(vs.rtExpandedIds) ? vs.rtExpandedIds.slice() : [],
      tabs: Object.assign({}, vs.rtTabs),
      selectedParticipants: Object.assign({}, vs.rtSelectedParticipants),
    };
    sm.roundtableUi = roundtableUi;

    var mergedRoundtables = rts.map(function (rt) {
      return convertScoreRoundtableToMerged(rt, nowSec);
    });

    // Group tasks by parent, owner, and card to preserve commander -> worker hierarchy.
    var tasksById = {};
    var childrenByParent = {};
    var roundsByWork = {};
    for (var ti = 0; ti < tasks.length; ti++) {
      var tk0 = tasks[ti];
      if (!tk0 || !tk0.id) continue;
      tasksById[tk0.id] = tk0;
      if (tk0.parent) {
        if (!childrenByParent[tk0.parent]) childrenByParent[tk0.parent] = [];
        childrenByParent[tk0.parent].push(tk0);
      }
      if (tk0.workId) {
        if (!roundsByWork[tk0.workId]) roundsByWork[tk0.workId] = [];
        roundsByWork[tk0.workId].push(tk0);
      }
    }

    var cardNameById = {};
    for (var cni = 0; cni < cards.length; cni++) {
      if (cards[cni]) cardNameById[cards[cni].id] = cards[cni].name || cards[cni].id;
    }

    function toMergedTaskNode(tk, cardName) {
      var fin = isFinishedStatus(tk.status);
      var active = !fin;
      var elapsedSec = Math.max(0, (fin && tk.en ? tk.en : nowSec) - (tk.st || nowSec));
      var nodeKey = "task:" + tk.id;
      var rawKids = childrenByParent[tk.id] || [];
      var childNodes = rawKids.map(function (ck) {
        return toMergedTaskNode(ck, cardName);
      });
      var isExp = Object.prototype.hasOwnProperty.call(vs.treeExpanded, nodeKey)
        ? Boolean(vs.treeExpanded[nodeKey])
        : true;
      var workRuns = tk.workId && roundsByWork[tk.workId] ? roundsByWork[tk.workId] : [];
      var roundsMeta = workRuns.length > 1
        ? workRuns.map(function (r, idx) {
            return {
              roundId: r.id,
              taskId: r.id,
              roundIndex: r.round || idx + 1,
              status: r.status,
              statusLabel: statusLabelForTask(r.status),
              durationText: formatDurationShort(((r.en || nowSec) - (r.st || nowSec))),
            };
          })
        : [];
      return {
        kind: "task",
        nodeKey: nodeKey,
        taskId: tk.id,
        workId: tk.workId || tk.id,
        cardId: tk.card || null,
        cardName: cardName || cardNameById[tk.card] || "",
        cli: tk.cli || "codex",
        cliLabel: cliLabel(tk.cli),
        role: tk.role || "worker",
        isCommander: tk.role === "commander",
        title: tk.title || tk.id,
        shortTitle: tk.title || tk.id,
        status: tk.status || "running",
        statusLabel: statusLabelForTask(tk.status),
        statusTone: tk.status === "failed" || tk.status === "timed_out" ? "bad" : active ? "info" : "muted",
        isActive: active,
        isFinished: fin,
        isUnread: Boolean(tk.unread),
        isUserOwned: tk.userOwned !== false,
        isOverdue: Boolean(active && tk.dl && nowSec > tk.dl),
        elapsedText: formatDurationShort(elapsedSec),
        tooltip: tk.excerpt || tk.title || tk.id,
        buckets: tk.b || [],
        bucketStepSec: 900,
        hasChildren: childNodes.length > 0,
        isExpanded: isExp,
        roundBadgeText: tk.round && tk.round > 1 ? "R" + tk.round : "",
        inbox: Array.isArray(tk.inbox) ? tk.inbox : [],
        inboxUnackedCount: Number(tk.inboxUnackedCount || 0),
        rounds: roundsMeta,
        children: childNodes,
      };
    }

    var topTasksByOwner = {};
    var topDirectTasksByCard = {};
    var topLooseTasks = [];
    for (var tj = 0; tj < tasks.length; tj++) {
      var tTop = tasks[tj];
      if (!tTop || (tTop.parent && tasksById[tTop.parent])) continue;
      if (tTop.owner) {
        if (!topTasksByOwner[tTop.owner]) topTasksByOwner[tTop.owner] = [];
        topTasksByOwner[tTop.owner].push(tTop);
      } else if (tTop.card) {
        if (!topDirectTasksByCard[tTop.card]) topDirectTasksByCard[tTop.card] = [];
        topDirectTasksByCard[tTop.card].push(tTop);
      } else {
        topLooseTasks.push(tTop);
      }
    }

    var stagedByTarget = {};
    var receiptsByTarget = {};
    for (var sbi = 0; sbi < stagedList.length; sbi++) {
      var sb = stagedList[sbi];
      if (!sb || !sb.targetKey) continue;
      if (sb.status === "staged") stagedByTarget[sb.targetKey] = sb;
      else receiptsByTarget[sb.targetKey] = sb;
    }

    var sessionMetaByKey = {};
    var cardOrderById = {};
    var turns24hByCard = {};
    var cardGroups = [];
    var vmCards = [];
    var attentionRows = [];
    var runningCount = 0;
    var finishedCount = 0;
    var finishedUnreadCount = 0;

    function buildConvEntries(cv, cardId, cardName) {
      var sLive = sessionsMap && sessionsMap[cv.id];
      var isApproval = Boolean(
        cv.approvalPending ||
          (sLive && (sLive.input_state === "approval" || sLive.activity === "waiting_approval"))
      );
      var isRunning = Boolean(cv.liveRunning || (sLive && sLive.activity === "running"));
      var st = isApproval ? "waiting_for_approval" : isRunning ? "running" : cv.closed ? "closed" : "idle";
      var stLbl = isApproval ? "待审批" : isRunning ? "运行中" : cv.closed ? "已关闭" : "空闲";
      if (isRunning || isApproval) {
        runningCount += 1;
      }
      sessionMetaByKey[cv.id] = {
        turnCount: cv.turns || 0,
        latestPromptPreview: cv.latestPrompt || "",
        note: cv.note || "",
        buckets: cv.b || [],
        bucketStepSec: 900,
      };

      var ownedTasks = topTasksByOwner[cv.id] || [];
      var activeKids = [];
      var finKids = [];
      for (var oi = 0; oi < ownedTasks.length; oi++) {
        var mt = toMergedTaskNode(ownedTasks[oi], cardName);
        if (mt.isFinished) {
          finKids.push(mt);
          finishedCount += 1;
          if (mt.isUnread) finishedUnreadCount += 1;
        } else {
          activeKids.push(mt);
          runningCount += 1;
        }
      }
      var convChildren = activeKids.slice();
      if (finKids.length > 0) {
        convChildren.push({ kind: "finished_summary", count: finKids.length, children: finKids });
      }

      var finNodeKey = "finished:conv:" + cv.id;
      var convGroupNode = {
        kind: "conversation",
        nodeKey: "session:" + cv.id,
        sessionKey: cv.id,
        cli: cv.cli,
        cliLabel: cliLabel(cv.cli),
        title: cv.title,
        status: st,
        statusLabel: stLbl,
        statusTone: isApproval ? "warn" : isRunning ? "info" : "muted",
        isClosed: Boolean(cv.closed),
        isUnread: Boolean(cv.unread),
        approvalPending: isApproval,
        tooltip: cv.latestPrompt || cv.title,
        children: convChildren,
      };

      var convVmNode = {
        sessionKey: cv.id,
        nodeKey: "session:" + cv.id,
        finishedNodeKey: finNodeKey,
        finishedExpanded: Boolean(vs.finishedByNode[finNodeKey]),
        finishedCount: finKids.length,
        memberRow: {
          memberKey: "session:" + cv.id,
          cli: cv.cli,
          label: cv.title,
          status: st,
          statusKind: st,
          statusLabel: stLbl,
          statusText: stLbl,
          statusTone: isApproval ? "warn" : isRunning ? "info" : "muted",
          isClosed: Boolean(cv.closed),
          isRunning: isRunning,
          isUnread: Boolean(cv.unread),
          showBlueDot: Boolean(cv.unread),
          turnCount: cv.turns || 0,
          latestPromptPreview: cv.latestPrompt || "",
          hoverTooltip: cv.latestPrompt || cv.title,
          note: cv.note || "",
        },
        activeTaskTree: activeKids,
        finishedTaskTree: finKids,
      };

      if (isApproval) {
        attentionRows.push({
          kind: "conversation",
          itemId: "conv:" + cv.id,
          sessionKey: cv.id,
          cardId: cardId,
          cardName: cardName,
          cli: cv.cli,
          title: cv.title,
          status: "waiting_for_approval",
          approvalPending: true,
        });
      }

      return {
        groupNode: convGroupNode,
        vmNode: convVmNode,
        runDelta: (isRunning || isApproval ? 1 : 0) + activeKids.length,
        finDelta: finKids.length,
      };
    }

    for (var ci = 0; ci < cards.length; ci++) {
      var card = cards[ci];
      cardOrderById[card.id] = typeof card.order === "number" ? card.order : ci;
      var cardConvs = convs.filter(function (c) { return c.card === card.id; });
      var nodes = [];
      var vmConvs = [];
      var t24 = 0;
      var cardRun = 0;
      var cardFin = 0;
      var cardPendingBatches = [];

      for (var vi = 0; vi < cardConvs.length; vi++) {
        var cv = cardConvs[vi];
        t24 += Number(cv.turns24h || cv.turns || 0);
        var built = buildConvEntries(cv, card.id, card.name);
        nodes.push(built.groupNode);
        vmConvs.push(built.vmNode);
        cardRun += built.runDelta;
        cardFin += built.finDelta;
        if (stagedByTarget[cv.id]) cardPendingBatches.push(stagedByTarget[cv.id]);
        if (receiptsByTarget[cv.id]) cardPendingBatches.push(receiptsByTarget[cv.id]);
      }

      var directList = topDirectTasksByCard[card.id] || [];
      var directActive = [];
      var directFinished = [];
      for (var di = 0; di < directList.length; di++) {
        var dm = toMergedTaskNode(directList[di], card.name);
        if (dm.isFinished) {
          directFinished.push(dm);
          finishedCount += 1;
          cardFin += 1;
          if (dm.isUnread) finishedUnreadCount += 1;
        } else {
          directActive.push(dm);
          runningCount += 1;
          cardRun += 1;
          nodes.push(dm);
        }
      }
      if (directFinished.length > 0) {
        nodes.push({ kind: "finished_summary", count: directFinished.length, children: directFinished });
      }

      var cardDirectFinKey = "finished:card:" + card.id;
      turns24hByCard[card.id] = t24;
      cardGroups.push({
        groupKey: card.id,
        cardId: card.id,
        cardName: card.name,
        runningCount: cardRun,
        queuedCount: 0,
        attentionCount: 0,
        finishedCount: cardFin,
        totalCount: nodes.length,
        nodes: nodes,
      });

      vmCards.push({
        cardId: card.id,
        name: card.name,
        order: cardOrderById[card.id],
        collapsed: Boolean(card.collapsed),
        note: card.note || "",
        conversationNodes: vmConvs,
        cardDirectActiveTree: directActive,
        cardDirectFinishedTree: directFinished,
        cardDirectFinishedCount: directFinished.length,
        cardDirectFinishedNodeKey: cardDirectFinKey,
        cardDirectFinishedExpanded: Boolean(vs.finishedByNode[cardDirectFinKey]),
        pendingBatches: cardPendingBatches,
        recentHandoffs: (Array.isArray(sm.hand) ? sm.hand : [])
          .filter(function (h) {
            return cardConvs.some(function (c) { return c.id === h.src || c.id === h.dst; });
          })
          .map(function (h) {
            return {
              timeHHMM: formatHM(h.at),
              sourceLabel: h.srcLabel || h.src,
              targetLabel: h.dstLabel || h.dst,
              turnsCompact: Array.isArray(h.turns) && h.turns.length ? "#" + h.turns.join(",") : "",
              rawText: (h.srcLabel || h.src) + " -> " + (h.dstLabel || h.dst),
            };
          }),
        roundtables: mergedRoundtables.filter(function (rt) { return rt.cardId === card.id; }),
      });
    }

    // Loose / ungrouped convs & tasks
    var looseConvs = convs.filter(function (c) { return !c.card; });
    var ungroupedVmConvs = [];
    var ungroupedGroupNodes = [];
    var ungroupedDirectActive = [];
    var ungroupedDirectFinished = [];
    for (var lci = 0; lci < looseConvs.length; lci++) {
      var lBuilt = buildConvEntries(looseConvs[lci], null, "自由 CLI");
      // Sidebar "自由 CLI" list stays open ones only; closed free CLIs remain indexed for timeline preview/reopen.
      if (!looseConvs[lci].closed) {
        ungroupedVmConvs.push(lBuilt.vmNode);
        ungroupedGroupNodes.push(lBuilt.groupNode);
      }
    }
    for (var lti = 0; lti < topLooseTasks.length; lti++) {
      var lm = toMergedTaskNode(topLooseTasks[lti], "自由 CLI");
      if (lm.isFinished) {
        ungroupedDirectFinished.push(lm);
        finishedCount += 1;
      } else {
        ungroupedDirectActive.push(lm);
        runningCount += 1;
        ungroupedGroupNodes.push(lm);
      }
    }
    if (ungroupedGroupNodes.length > 0) {
      cardGroups.push({
        groupKey: "__unattached__",
        cardId: null,
        cardName: "自由 CLI",
        runningCount: ungroupedDirectActive.length,
        queuedCount: 0,
        attentionCount: 0,
        finishedCount: ungroupedDirectFinished.length,
        totalCount: ungroupedGroupNodes.length,
        nodes: ungroupedGroupNodes,
      });
    }

    var quotaUpdatedAt = sm.quotaUpdatedAt || null;
    var quotaAgeText = "刚刚";
    if (quotaUpdatedAt) {
      var qTs = Date.parse(quotaUpdatedAt);
      if (Number.isFinite(qTs)) {
        var qDiff = Math.max(0, Math.floor((nowMs - qTs) / 1000));
        quotaAgeText =
          qDiff < 60
            ? "刚刚"
            : qDiff < 3600
            ? Math.floor(qDiff / 60) + " 分钟前"
            : Math.floor(qDiff / 3600) + " 小时前";
      }
    }

    var quotaMerged = {
      available: Array.isArray(sm.quota) && sm.quota.length > 0 && !sm.quotaUnavailable,
      collapsed: Boolean(vs.quotaCollapsed),
      updatedAt: quotaUpdatedAt,
      ageText: quotaAgeText,
      collapsedSummaryText: (sm.quota || [])
        .filter(function (q) { return q && q.available !== false && typeof q.used === "number"; })
        .map(function (q) { return (q.name || cliLabel(q.cli)) + " " + Math.round(q.used) + "%"; })
        .join(" · "),
      providers: (sm.quota || []).map(function (q) {
        var avail = q.available !== false && typeof q.used === "number";
        var leftSec = q.reset ? Math.max(60, q.reset - nowSec) : 3 * 86400;
        var elPct = Math.max(1, Math.min(99, Math.round(100 * (1 - leftSec / (7 * 86400)))));
        var h5Avail = typeof q.h5 === "number";
        return {
          provider: q.cli,
          cli: q.cli,
          label: q.name || cliLabel(q.cli),
          available: avail,
          ageText: avail ? quotaAgeText : "无快照",
          rows: avail
            ? [
                {
                  fiveHour: h5Avail
                    ? {
                        available: true,
                        usedPercent: q.h5,
                        usedPercentText: Math.round(q.h5) + "%",
                        elapsedPercent: 45,
                        resetTimeText: "2h 后重置",
                      }
                    : null,
                  sevenDay: {
                    available: true,
                    usedPercent: q.used,
                    usedPercentText: Math.round(q.used) + "%",
                    elapsedPercent: elPct,
                    resetTimeText: "剩 " + Math.max(1, Math.round(leftSec / 86400)) + " 天",
                    forecastText: "用量安全",
                  },
                },
              ]
            : [],
        };
      }),
    };

    var timeline = buildTimelineFromScore(sm, vs);
    viewStateStore.syncBodyClasses();

    return {
      version: 1,
      nowMs: nowMs,
      paused: Boolean(sm.paused),
      totalTaskCount: tasks.length,
      attentionCount: attentionRows.length,
      attentionRows: attentionRows,
      runningCount: runningCount,
      queuedCount: 0,
      finishedCount: finishedCount,
      finishedFailedCount: 0,
      finishedUnreadCount: finishedUnreadCount,
      finishedExpanded: Boolean(vs.finishedExpanded),
      compact: Boolean(vs.compact),
      scoreWindowHours: sm.windowHours || 8,
      timelineWindowHours: timeline.windowHours,
      timelineStyle: vs.timelineStyle || "color",
      timelineUnit: vs.timelineUnit || "wpm",
      timeline: timeline,
      quota: quotaMerged,
      cardGroups: cardGroups,
      sessionMetaByKey: sessionMetaByKey,
      turns24hByCard: turns24hByCard,
      cardOrderById: cardOrderById,
      roundtables: mergedRoundtables,
      roundtablesCollapsed: Boolean(vs.roundtablesCollapsed),
      roundtablesSummaryText: mergedRoundtables.length
        ? mergedRoundtables.filter(function (r) { return !r.isTerminal; }).length + " 场进行中"
        : "",
      roundtableUi: roundtableUi,
      stagedByTarget: stagedByTarget,
      receiptsByTarget: receiptsByTarget,
      supportsDelegation: false,
      score: sm,
      viewModel: {
        paused: Boolean(sm.paused),
        cards: vmCards,
        hasUngroupedTasks: ungroupedVmConvs.length > 0 || ungroupedDirectActive.length > 0,
        ungroupedConversations: ungroupedVmConvs,
        ungroupedDirectActiveTree: ungroupedDirectActive,
        ungroupedDirectFinishedTree: ungroupedDirectFinished,
        quota: quotaMerged,
      },
    };
  }

  // ---- Detail & Task-Result Resolution (Contract-honest, zero endless loading) ----

  function resolveDetailFromSnapshot(msg, scoreModel, cachedConvPage) {
    var sm = scoreModel || {};
    var nowSec = Number(sm.now) || Math.floor(Date.now() / 1000);
    var itemId = msg.itemId || "";
    var kind = msg.itemKind || (itemId.indexOf("task:") === 0 ? "task" : itemId.indexOf("rt:") === 0 ? "roundtable" : "conversation");

    if (kind === "conversation") {
      var sk = msg.sessionKey || (itemId.indexOf("conv:") === 0 ? itemId.slice(5) : itemId);
      var conv = (Array.isArray(sm.convs) ? sm.convs : []).find(function (c) { return c && c.id === sk; }) || null;
      if (cachedConvPage && Array.isArray(cachedConvPage.turns) && cachedConvPage.turns.length > 0) {
        var recent = cachedConvPage.turns.slice(-3);
        var talk = [];
        for (var i = 0; i < recent.length; i++) {
          var turn = recent[i];
          var rawTs = turn.timestamp ? Math.floor(Date.parse(turn.timestamp) / 1000) : nowSec;
          var tsSec = Number.isFinite(rawTs) ? Math.min(nowSec, rawTs) : nowSec;
          if (turn.user_text) talk.push(["u", tsSec, String(turn.user_text)]);
          if (turn.assistant_text) talk.push(["a", tsSec, String(turn.assistant_text), ""]);
        }
        var last = recent[recent.length - 1];
        return {
          type: "detailResult",
          itemId: itemId || "conv:" + sk,
          kind: "conversation",
          loading: false,
          turn: last.turn || recent.length,
          timestamp: last.timestamp ? formatHM(Math.floor(Date.parse(last.timestamp) / 1000)) : "",
          userText: last.user_text || "",
          assistantText: last.assistant_text || "",
          digest: { talk: talk },
        };
      }
      if (conv && Array.isArray(conv.talk) && conv.talk.length > 0) {
        var lastU = "";
        var lastA = "";
        for (var k = 0; k < conv.talk.length; k++) {
          if (conv.talk[k][0] === "u") lastU = conv.talk[k][2] || "";
          if (conv.talk[k][0] === "a") lastA = conv.talk[k][2] || "";
        }
        return {
          type: "detailResult",
          itemId: itemId || "conv:" + sk,
          kind: "conversation",
          loading: false,
          turn: conv.turns || null,
          userText: lastU,
          assistantText: lastA,
          digest: { talk: conv.talk },
        };
      }
      var prompt =
        (conv && conv.latestPrompt) ||
        (conv && Array.isArray(conv.asks) && conv.asks.length ? conv.asks[conv.asks.length - 1][1] : "") ||
        "";
      var tsFallback = (conv && conv.lastEventAt && Math.min(nowSec, conv.lastEventAt)) || nowSec;
      return {
        type: "detailResult",
        itemId: itemId || "conv:" + sk,
        kind: "conversation",
        loading: false,
        turn: (conv && conv.turns) || null,
        userText: prompt,
        assistantText: prompt ? CONV_FULL_PC_NOTE : "",
        error: prompt ? "" : CONV_FULL_PC_NOTE,
        digest: {
          talk: prompt
            ? [
                ["u", tsFallback, prompt],
                ["a", tsFallback, CONV_FULL_PC_NOTE, ""],
              ]
            : [],
        },
      };
    }

    if (kind === "task") {
      var tid = msg.taskId || (itemId.indexOf("task:") === 0 ? itemId.slice(5) : itemId);
      var tasks = Array.isArray(sm.tasks) ? sm.tasks : [];
      var task = tasks.find(function (t) { return t && t.id === tid; }) || null;
      var crew = {};
      if (task) {
        for (var ci = 0; ci < tasks.length; ci++) {
          var child = tasks[ci];
          if (child && child.parent === task.id) {
            if (Array.isArray(child.log) && child.log.length > 0) {
              crew[child.id] = child.log;
            } else if (child.excerpt) {
              crew[child.id] = [[Math.min(nowSec, child.en || child.st || nowSec), child.excerpt]];
            }
          }
        }
      }
      var logEntries = task && Array.isArray(task.log) && task.log.length > 0 ? task.log : [];
      var excerpt = (task && task.excerpt) || "";
      var errReason = (task && task.err) || "";
      var fin = task ? isFinishedStatus(task.status) : true;
      var resultText = "";
      if (logEntries.length > 0) {
        resultText = logEntries
          .map(function (entry) { return String(entry[1] || ""); })
          .filter(Boolean)
          .join("\n");
      } else if (excerpt) {
        resultText = fin ? excerpt + "\n\n（" + TASK_RESULT_PC_NOTE + "）" : excerpt;
      } else if (!errReason) {
        resultText = TASK_RESULT_PC_NOTE;
      }
      return {
        type: "detailResult",
        itemId: itemId || "task:" + tid,
        kind: "task",
        loading: false,
        excerpt: excerpt,
        resultText: resultText,
        errorReason: errReason,
        inbox: task && Array.isArray(task.inbox) ? task.inbox : [],
        digest: {
          log: logEntries,
          crew: crew,
        },
      };
    }

    // Roundtable detail
    var rtId = msg.rtId || (itemId.indexOf("rt:") === 0 ? itemId.slice(3) : itemId);
    var rts = Array.isArray(sm.rts) ? sm.rts : [];
    var rt = rts.find(function (r) { return r && r.id === rtId; }) || null;
    var rawRounds = rt && Array.isArray(rt.rounds) ? rt.rounds : [];
    var hydratedRounds = [];
    var hasRoundText = false;

    for (var ri = 0; ri < rawRounds.length; ri++) {
      var rn = rawRounds[ri];
      var log = Array.isArray(rn.log) ? rn.log.slice() : [];
      if (log.length === 0 && rn.say && typeof rn.say === "object") {
        var spks = Object.keys(rn.say);
        for (var si = 0; si < spks.length; si++) {
          var spk = spks[si];
          var txt = rn.say[spk];
          if (txt) {
            log.push([(rn.at && rn.at[spk]) || rn.st || nowSec, cliLabel(spk), String(txt)]);
          }
        }
      }
      if (log.length > 0) hasRoundText = true;
      hydratedRounds.push(
        Object.assign({}, rn, {
          n: rn.n || ri + 1,
          title: rn.title || (rn.n === 1 ? "独立作答" : "交叉复核"),
          log: log,
        })
      );
    }

    if (!hasRoundText && rt && Array.isArray(rt.participants)) {
      var partLogs = [];
      for (var pi = 0; pi < rt.participants.length; pi++) {
        var pt = rt.participants[pi];
        if (pt && pt.latestExcerpt) {
          partLogs.push([nowSec, pt.participantId || cliLabel(pt.cli), String(pt.latestExcerpt)]);
        }
      }
      if (partLogs.length > 0) {
        hasRoundText = true;
        hydratedRounds.push({
          n: rt.currentRound || 1,
          st: rt.st || nowSec,
          at: {},
          say: {},
          why: {},
          title: "最新摘要",
          log: partLogs,
        });
      }
    }

    if (hasRoundText) {
      hydratedRounds[hydratedRounds.length - 1].log.push([
        0,
        "说明",
        "以上为当前快照摘要，完整圆桌记录可在电脑上查看。",
      ]);
    } else {
      hydratedRounds = [
        {
          n: (rt && rt.currentRound) || 1,
          st: (rt && rt.st) || nowSec,
          at: {},
          say: {},
          why: {},
          title: "需在电脑查看",
          log: [[0, "", RT_FULL_PC_NOTE]],
        },
      ];
    }

    return {
      type: "detailResult",
      itemId: itemId || "rt:" + rtId,
      kind: "roundtable",
      loading: false,
      digest: {
        pts: (rt && Array.isArray(rt.pts) ? rt.pts : []),
        rounds: hydratedRounds,
      },
    };
  }

  function openPhoneTaskResultModal(taskId, scoreModel, workId) {
    var backdrop = typeof document !== "undefined" ? document.getElementById("loa-modal-backdrop") : null;
    if (!backdrop) return false;
    var tasks = scoreModel && Array.isArray(scoreModel.tasks) ? scoreModel.tasks : [];
    var task =
      tasks.find(function (t) { return t && t.id === taskId; }) ||
      (workId ? tasks.find(function (t) { return t && (t.workId === workId || t.id === workId); }) : null) ||
      null;

    var title = (task && task.title) || taskId || "任务结果";
    var sections = [];
    if (task) {
      var meta = [cliLabel(task.cli), statusLabelForTask(task.status)];
      if (task.round && task.round > 1) meta.push("第 " + task.round + " 轮");
      sections.push('<div class="loa-peek-meta">' + esc(meta.join(" · ")) + "</div>");
      if (task.err) {
        sections.push('<div class="loa-peek-err loa-selectable">' + esc(task.err) + "</div>");
      }
      if (Array.isArray(task.log) && task.log.length > 0) {
        sections.push(
          '<div class="loa-full-turns loa-selectable">' +
            task.log
              .map(function (entry) {
                return (
                  '<div class="loa-full-turn"><div class="loa-full-hdr"><span class="num">' +
                  esc(formatHM(entry[0])) +
                  '</span></div><pre class="loa-full-txt">' +
                  mathText(entry[1] || "") +
                  "</pre></div>"
                );
              })
              .join("") +
            "</div>"
        );
      } else if (task.excerpt) {
        sections.push('<div class="loa-modal-box loa-selectable">' + mathText(task.excerpt) + "</div>");
      }
      if (Array.isArray(task.inbox) && task.inbox.length > 0) {
        sections.push(
          '<div class="loa-modal-box"><div class="loa-peek-meta">任务信箱</div>' +
            task.inbox
              .map(function (m) {
                return '<div class="loa-rt-row loa-selectable">' + esc((m.delivered_at ? "✓ " : "● ") + (m.text || "")) + "</div>";
              })
              .join("") +
            "</div>"
        );
      }
    }
    sections.push('<p class="loa-peek-muted">' + esc(TASK_RESULT_PC_NOTE) + "</p>");

    backdrop.innerHTML =
      '<div class="loa-modal" role="dialog" aria-modal="true" aria-label="' + esc(title) + '">' +
        '<div class="loa-modal-hdr"><h2>' + esc(title) + '</h2>' +
        '<button type="button" class="loa-icon-btn" data-act="closeModal" aria-label="关闭">×</button></div>' +
        '<div class="loa-modal-body">' + sections.join("") + "</div>" +
        '<div class="loa-modal-foot">' +
          '<button type="button" class="loa-btn-sm loa-btn-pri" data-act="closeModal">关闭</button>' +
        "</div>" +
      "</div>";
    backdrop.hidden = false;
    return true;
  }

  // ---- Opening a conversation on the PC from the phone ----

  // Only opens asked for by this page show a notice; late or replayed receipts stay silent.
  var pendingOpens = {};

  function openSessionOnPc(sessionKey, replaceIneligible, opts) {
    var rules = root.LoaLayoutRules && root.LoaLayoutRules.remote;
    var identity = typeof opts.getIdentity === "function" ? opts.getIdentity() : null;
    if (!rules || !identity || typeof opts.submitOperation !== "function") {
      showPhoneToast(opts.emit, PC_ONLY_TOAST, "warn");
      return;
    }
    if (!identity.online) {
      showPhoneToast(opts.emit, "电脑离线，现在没法打开对话", "warn");
      return;
    }
    for (var id in pendingOpens) {
      if (pendingOpens[id].sessionKey === sessionKey) {
        showPhoneToast(opts.emit, "电脑正在打开这个对话…", "info");
        return;
      }
    }
    var op = rules.buildOpenSessionOp({
      machine_id: identity.machine_id,
      store_id: identity.store_id,
      session_key: sessionKey,
      replace_ineligible: replaceIneligible,
    });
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

  /** Returns true when the receipt belongs to an "open conversation" request (never to a reply). */
  function handleOpenReceipt(receipt, emit) {
    if (!receipt || String(receipt.target || "").indexOf("open:") !== 0) return false;
    var sessionKey = String(receipt.target).slice(5);
    var pending = pendingOpens[receipt.reply_id];
    if (!pending || receipt.state === "accepted" || receipt.state === "dispatch_committed") return true;
    clearTimeout(pending.timer);
    delete pendingOpens[receipt.reply_id];
    if (receipt.state === "confirmed") {
      if (typeof emit === "function" && sessionKey) {
        emit({ type: "remote.sessionOpening", session_key: sessionKey, started_at_ms: Date.now() });
      }
      showPhoneToast(emit, "电脑已打开这个对话", "info");
      return true;
    }
    var rules = root.LoaLayoutRules && root.LoaLayoutRules.remote;
    var why =
      receipt.reason === "window_offline"
        ? "电脑上没有打开 VS Code 窗口"
        : receipt.state === "expired"
          ? "请求已超时，请再试一次"
          : (rules && receipt.reason && rules.formatHoldReason(receipt.reason)) || "请到电脑上查看";
    showPhoneToast(emit, "没有打开：" + why, "warn");
    return true;
  }

  function showPhoneToast(emit, text, tone) {
    if (typeof emit === "function") {
      emit({
        type: "stageResult",
        ok: tone === "info",
        message: String(text || PC_ONLY_TOAST),
      });
      return;
    }
    var toastEl = typeof document !== "undefined" ? document.getElementById("loa-toast") : null;
    if (!toastEl) return;
    toastEl.textContent = String(text || PC_ONLY_TOAST);
    toastEl.dataset.tone = tone || "warn";
    toastEl.hidden = false;
    toastEl.classList.add("is-show");
  }

  function copyToClipboardSafe(text) {
    if (!text) return;
    try {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
        navigator.clipboard.writeText(String(text)).catch(function () {});
      }
    } catch (_e) {}
  }

  /**
   * Shared phone-side extension-host emulator for ALL non-transport page -> host messages.
   * Handles view state (persisted locally), fold acks, snapshot-backed details, read-only
   * task results, clipboard copy, harmless housekeeping messages, and PC-only toast fallback.
   */
  function handleLocalHostMessage(msg, hooks) {
    if (!msg || typeof msg !== "object") return false;
    var emit = hooks && hooks.emit;
    var getScoreModel = hooks && hooks.getScoreModel;
    var reemitState = hooks && hooks.reemitState;
    var getCachedConvPage = hooks && hooks.getCachedConversationPage;
    var onStyleChanged = hooks && hooks.onStyleChanged;
    var vs = viewStateStore.get();
    var t = msg.type;

    // 1. Harmless housekeeping / already-handled-locally messages
    if (
      t === "saveRemoteDraft" ||
      t === "locateTask" ||
      t === "layoutMetrics" ||
      t === "domInspection" ||
      t === "remote.watchConversation"
    ) {
      return true;
    }
    if (t === "copyText") {
      copyToClipboardSafe(msg.text);
      return true;
    }
    if (t === "roundtableCopyCmd") {
      copyToClipboardSafe(msg.cmd);
      return true;
    }

    // 2. View state only (never leaves the phone, survives snapshots & restarts)
    if (t === "toggleCollapse" && msg.cardId) {
      vs.cardCollapsed[msg.cardId] = Boolean(msg.collapsed);
      viewStateStore.save();
      if (emit) {
        emit({
          type: "foldResult",
          cardId: msg.cardId,
          collapsed: Boolean(msg.collapsed),
          foldSeq: msg.foldSeq,
          ok: true,
        });
      }
      return true;
    }
    if (t === "toggleCompact") {
      vs.compact = typeof msg.compact === "boolean" ? msg.compact : !vs.compact;
      viewStateStore.save();
      if (reemitState) reemitState();
      return true;
    }
    if (t === "toggleFinished") {
      vs.finishedExpanded = !vs.finishedExpanded;
      viewStateStore.save();
      if (reemitState) reemitState();
      return true;
    }
    if (t === "toggleFinishedTasks" && msg.nodeKey) {
      vs.finishedByNode[msg.nodeKey] = !vs.finishedByNode[msg.nodeKey];
      viewStateStore.save();
      if (reemitState) reemitState();
      return true;
    }
    if (t === "toggleTreeNode") {
      var tkKey = msg.nodeKey || (msg.taskId ? "task:" + msg.taskId : "");
      if (tkKey) {
        var curExp = Object.prototype.hasOwnProperty.call(vs.treeExpanded, tkKey)
          ? Boolean(vs.treeExpanded[tkKey])
          : true;
        vs.treeExpanded[tkKey] = !curExp;
        viewStateStore.save();
        if (reemitState) reemitState();
      }
      return true;
    }
    if (t === "toggleWorkRounds") {
      var wkKey = msg.workId || msg.taskId || "";
      if (wkKey) {
        vs.workRoundsExpanded[wkKey] = !vs.workRoundsExpanded[wkKey];
        viewStateStore.save();
        if (reemitState) reemitState();
      }
      return true;
    }
    if (t === "toggleQuotaCollapsed") {
      vs.quotaCollapsed = !vs.quotaCollapsed;
      viewStateStore.save();
      if (reemitState) reemitState();
      return true;
    }
    if (t === "setScoreWindowHours") {
      var sh = Number(msg.hours);
      if (sh === 3 || sh === 8 || sh === 24) {
        vs.scoreWindowHours = sh;
        viewStateStore.save();
        if (reemitState) reemitState();
      }
      return true;
    }
    if (t === "setTimelineWindow") {
      var th = Number(msg.hours);
      if (th === 1 || th === 6 || th === 24) {
        vs.timelineWindowHours = th;
      }
      if (th === 3 || th === 8 || th === 24) {
        vs.scoreWindowHours = th;
      }
      viewStateStore.save();
      if (reemitState) reemitState();
      return true;
    }
    if (t === "setTimelineStyle") {
      if (
        msg.style === "color" ||
        msg.style === "waveform" ||
        msg.style === "wave" ||
        msg.style === "bars"
      ) {
        vs.timelineStyle = msg.style;
        viewStateStore.save();
        if (reemitState) reemitState();
      }
      return true;
    }
    if (t === "setTimelineUnit") {
      if (msg.unit === "wpm" || msg.unit === "quota_pct_hr") {
        vs.timelineUnit = msg.unit;
        viewStateStore.save();
        if (reemitState) reemitState();
      }
      return true;
    }
    if (t === "setUiStyle") {
      var nextStyle = msg.style === "merged" ? "merged" : "score";
      vs.uiStyle = nextStyle;
      viewStateStore.save();
      if (typeof onStyleChanged === "function") onStyleChanged(nextStyle);
      return true;
    }
    if (t === "roundtableSectionToggle") {
      vs.roundtablesCollapsed = !vs.roundtablesCollapsed;
      viewStateStore.save();
      if (reemitState) reemitState();
      return true;
    }
    if (t === "roundtableGroupToggle" && msg.cardId) {
      var curGroup =
        typeof msg.currentExpanded === "boolean"
          ? msg.currentExpanded
          : Boolean(vs.rtGroupExpanded[msg.cardId]);
      vs.rtGroupExpanded[msg.cardId] = !curGroup;
      viewStateStore.save();
      if (reemitState) reemitState();
      return true;
    }
    if (t === "roundtableToggle" && msg.rtId) {
      var idx = vs.rtExpandedIds.indexOf(msg.rtId);
      if (idx >= 0) vs.rtExpandedIds.splice(idx, 1);
      else vs.rtExpandedIds.push(msg.rtId);
      viewStateStore.save();
      if (reemitState) reemitState();
      return true;
    }
    if (t === "roundtableTab" && msg.rtId) {
      vs.rtTabs[msg.rtId] = msg.tab || "discussion";
      viewStateStore.save();
      if (reemitState) reemitState();
      return true;
    }
    if (t === "roundtableSelectParticipant" && msg.rtId) {
      vs.rtSelectedParticipants[msg.rtId] = msg.participant || "";
      viewStateStore.save();
      if (reemitState) reemitState();
      return true;
    }

    // 3. Details that may need PC (serve from cached page / snapshot; never endless loading)
    if (t === "fetchDetail" || t === "detail") {
      var smNow = typeof getScoreModel === "function" ? getScoreModel() : null;
      if (msg.markRead) {
        if (msg.sessionKey) {
          var convRec =
            smNow && Array.isArray(smNow.convs)
              ? smNow.convs.find(function (c) { return c && c.id === msg.sessionKey; })
              : null;
          vs.seenConvs[msg.sessionKey] = (convRec && convRec.lastEventAt) || (smNow && smNow.now) || Math.floor(Date.now() / 1000);
          viewStateStore.save();
        } else if (msg.taskId) {
          vs.seenTasks[msg.taskId] = true;
          viewStateStore.save();
        }
      }
      var emitResolved = function (cachedPage) {
        var detailMsg = resolveDetailFromSnapshot(msg, smNow, cachedPage || null);
        if (emit) emit(detailMsg);
      };
      if (
        (msg.itemKind === "conversation" || (msg.itemId && msg.itemId.indexOf("conv:") === 0)) &&
        typeof getCachedConvPage === "function"
      ) {
        var skReq = msg.sessionKey || (msg.itemId && msg.itemId.indexOf("conv:") === 0 ? msg.itemId.slice(5) : "");
        try {
          var maybePromise = getCachedConvPage(skReq);
          if (maybePromise && typeof maybePromise.then === "function") {
            maybePromise.then(emitResolved, function () { emitResolved(null); });
            return true;
          }
          emitResolved(maybePromise);
          return true;
        } catch (_e) {
          emitResolved(null);
          return true;
        }
      }
      emitResolved(null);
      return true;
    }

    if (t === "openTask" || t === "viewRoundResult") {
      var smTask = typeof getScoreModel === "function" ? getScoreModel() : null;
      var targetTid = msg.taskId || msg.roundId || "";
      if (!openPhoneTaskResultModal(targetTid, smTask, msg.workId)) {
        showPhoneToast(emit, TASK_RESULT_PC_NOTE, "info");
      }
      return true;
    }

    // Double-tap on a conversation that is not open on the PC: open it there, and show it here meanwhile.
    if (t === "reopenSession" && msg.sessionKey) {
      openSessionOnPc(msg.sessionKey, msg.replaceIneligible === true, hooks || {});
      if (root.__LOA_UI__ && typeof root.__LOA_UI__.openConversation === "function") {
        root.__LOA_UI__.openConversation(msg.sessionKey);
      }
      return true;
    }

    // Double-tap on an interactive conversation row opens the phone conversation sheet when sessionKey is known.
    if (t === "openSession" || t === "selectMember") {
      if (msg.sessionKey && root.__LOA_UI__ && typeof root.__LOA_UI__.openConversation === "function") {
        root.__LOA_UI__.openConversation(msg.sessionKey);
        return true;
      }
      showPhoneToast(emit, PC_ONLY_TOAST, "warn");
      return true;
    }

    if (t === "openRouteMap" && msg.cardId) {
      if (hooks && typeof hooks.openRouteMap === "function") {
        hooks.openRouteMap(String(msg.cardId));
        return true;
      }
      showPhoneToast(emit, PC_ONLY_TOAST, "warn");
      return true;
    }

    // 4. Everything else is PC-only -> show one short plain-Chinese toast, NEVER silence!
    showPhoneToast(emit, PC_ONLY_TOAST, "warn");
    return true;
  }

  root.LoaSnapshotModel = {
    PC_ONLY_TOAST: PC_ONLY_TOAST,
    TASK_RESULT_PC_NOTE: TASK_RESULT_PC_NOTE,
    RT_FULL_PC_NOTE: RT_FULL_PC_NOTE,
    CONV_FULL_PC_NOTE: CONV_FULL_PC_NOTE,
    viewState: viewStateStore,
    buildStatePayloadFromScore: buildStatePayloadFromScore,
    resolveDetailFromSnapshot: resolveDetailFromSnapshot,
    openPhoneTaskResultModal: openPhoneTaskResultModal,
    handleLocalHostMessage: handleLocalHostMessage,
    showPhoneToast: showPhoneToast,
    handleOpenReceipt: handleOpenReceipt,
  };
})(window);
