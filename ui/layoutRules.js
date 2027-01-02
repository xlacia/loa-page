/* LordOfAgent v0.9.4 — Pure Layout Rules, Normalization & Formatting (UMD)
 * Importable in Node unit tests and loaded directly in VS Code webviews.
 * Zero DOM dependencies, zero fabricated data, zero personal strings.
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) {
    module.exports = factory();
  } else {
    root.LoaLayoutRules = factory();
  }
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  var MAX_VISIBLE_WORKERS = 3;
  var MAX_NAMED_FINISHED_WORKERS = 8;

  // Rule 1: Hue = CLI. Each CLI has 3 neighbouring tones chosen by branch.
  // Tuple: [depth0_conv, depth1_commander, depth2_worker, ink]
  var CLI_TONES = {
    claude: [
      ["#a04740", "#793936", "#492729", "#ffb2a8"],
      ["#a14e30", "#7a3a26", "#512c20", "#ffc09a"],
      ["#994155", "#763344", "#4b2432", "#ffafc1"],
    ],
    codex: [
      ["#355fac", "#294984", "#192e57", "#aacaff"],
      ["#206c9c", "#1a547e", "#13354e", "#96dbff"],
      ["#5455ac", "#403e88", "#2c295b", "#c7c1ff"],
    ],
    agy: [
      ["#107563", "#0d584d", "#083b34", "#80efd0"],
      ["#287345", "#1d5936", "#113d29", "#a1efb7"],
      ["#077477", "#0a575b", "#07393f", "#81e9e8"],
    ],
  };

  var CLI_LABELS = {
    claude: "Claude",
    codex: "Codex",
    agy: "agy",
  };

  var CLI_LETTERS = {
    claude: "C",
    codex: "X",
    agy: "A",
  };

  function normalizeCli(raw) {
    var s = String(raw || "").trim().toLowerCase();
    if (s === "codex") return "codex";
    if (s === "agy") return "agy";
    if (s === "claude" || s === "claude_note" || s === "claude_handoff" || s === "note_only") {
      return "claude";
    }
    return "claude";
  }

  function cliLabel(cli) {
    return CLI_LABELS[normalizeCli(cli)] || "Claude";
  }

  function cliLetter(cli) {
    return CLI_LETTERS[normalizeCli(cli)] || "C";
  }

  function escapeHtml(val) {
    return String(val == null ? "" : val)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  // A11: Format cost strings compactly: "$1.3587 + unknown" -> "$1.36+", "$1.3587" -> "$1.36".
  function formatCompactCostText(raw) {
    var s = String(raw == null ? "" : raw).trim();
    if (!s) return "";
    if (/^(?:unknown|额度制(?:，无公开价)?|—|-)$/i.test(s)) return "";
    var plusUnknown = s.match(/^\$(\d+(?:\.\d+)?)\s*\+\s*(?:unknown|额度制.*)$/i);
    if (plusUnknown) {
      var v = Number(plusUnknown[1]);
      if (Number.isFinite(v)) {
        return "$" + v.toFixed(2) + "+";
      }
    }
    var replaced = s.replace(/\$(\d+(?:\.\d+)?)\s*\+\s*(?:unknown|额度制[^,\s·]*)/gi, function (_m, n) {
      var v = Number(n);
      return Number.isFinite(v) ? "$" + v.toFixed(2) + "+" : _m;
    });
    replaced = replaced.replace(/\$(\d+\.\d{3,})/g, function (_m, n) {
      var v = Number(n);
      return Number.isFinite(v) ? "$" + v.toFixed(2) : _m;
    });
    return replaced;
  }

  // Deterministic FNV-1a 32-bit hash for stable IDs/UIDs.
  function stableHash(str) {
    var s = String(str || "");
    var h = 2166136261;
    for (var i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return h >>> 0;
  }

  // Rule 1: Hue = CLI, 3 neighbouring tones chosen by branch, worker inherits commander tone.
  function resolveBranchTone(cli, stableKey, inheritedBranchIndex) {
    var norm = normalizeCli(cli);
    var palette = CLI_TONES[norm] || CLI_TONES.claude;
    var branchIdx =
      typeof inheritedBranchIndex === "number" &&
      inheritedBranchIndex >= 0 &&
      inheritedBranchIndex < palette.length
        ? inheritedBranchIndex
        : stableHash(norm + ":" + String(stableKey || "")) % palette.length;
    return {
      cli: norm,
      branchIndex: branchIdx,
      values: palette[branchIdx],
    };
  }

  function toneCssVars(tone, depth, opts) {
    var d = depth === 1 ? 1 : depth >= 2 ? 2 : 0;
    var vals = tone.values;
    var isRest = Boolean(opts && opts.resting);
    var isMainIdle = Boolean(opts && opts.mainIdle);
    var isIdleNotClosed = Boolean(opts && opts.idleNotClosed);
    var isMonitor = Boolean(opts && opts.surface === "monitor");

    var surface;
    if (isRest) {
      surface =
        "color-mix(in srgb," +
        vals[1] +
        " " +
        (isIdleNotClosed ? "48%" : "34%") +
        ",#1c242c)";
    } else if (isMainIdle) {
      surface = "color-mix(in srgb," + vals[0] + " 84%,#1c242c)";
    } else if (isMonitor && d === 2) {
      surface = "color-mix(in srgb," + vals[1] + " 52%," + vals[2] + ")";
    } else {
      surface = vals[d];
    }

    var wash = d === 0 ? "36%" : d === 1 ? "29%" : "21%";
    var paper = d === 0 ? "13%" : d === 1 ? "9%" : "6%";
    return {
      surface: surface,
      ink: vals[3],
      rootTint: vals[0],
      wash: wash,
      paper: paper,
      branch: tone.branchIndex,
      depth: d,
    };
  }

  // Rule 3: weight = sqrt(n / max) quantized upward in steps of 0.2, floor 0.4.
  function computeCardWeight(turns24h, maxTurns24h) {
    var n =
      typeof turns24h === "number" && Number.isFinite(turns24h) && turns24h >= 0
        ? turns24h
        : 0;
    var m =
      typeof maxTurns24h === "number" && Number.isFinite(maxTurns24h) && maxTurns24h > 0
        ? maxTurns24h
        : 1;
    var raw = Math.sqrt(n / m);
    var stepped = Math.ceil(raw * 5 - 1e-9) / 5;
    return Math.max(0.4, Math.min(1, Math.round(stepped * 10) / 10));
  }

  function computeHeroHeight(weight) {
    var w =
      typeof weight === "number" && Number.isFinite(weight)
        ? Math.max(0.4, Math.min(1, weight))
        : 0.8;
    return Math.round(92 + 54 * w); // 114px..146px (always > solo commander <= 94px)
  }

  // The saved card order is shared across surfaces. Activity affects size only.
  // Cardless groups always sort after user cards and never get a hero.
  function sortMonitorCards(cards) {
    if (!Array.isArray(cards) || cards.length === 0) {
      return [];
    }
    var knownMax = 0;
    for (var i = 0; i < cards.length; i++) {
      var c0 = cards[i];
      if (!c0 || c0.isCardless) continue;
      var t24 = c0.turns24h;
      if (typeof t24 === "number" && Number.isFinite(t24) && t24 >= 0) {
        if (t24 > knownMax) knownMax = t24;
      }
    }
    var indexed = cards.map(function (c, idx) {
      var isCardless = Boolean(!c || c.isCardless);
      var hasKnown =
        !isCardless &&
        typeof c.turns24h === "number" &&
        Number.isFinite(c.turns24h) &&
        c.turns24h >= 0;
      var w;
      if (isCardless || !hasKnown) {
        w = 0.4; // A1: unknown 24h count gets floor size 0.4
      } else if (knownMax <= 0) {
        w = 0.4;
      } else {
        w = computeCardWeight(c.turns24h, knownMax);
      }
      return {
        card: c,
        idx: idx,
        weight: w,
        isCardless: isCardless,
      };
    });
    indexed.sort(function (a, b) {
      if (a.isCardless !== b.isCardless) return a.isCardless ? 1 : -1;
      var oa = typeof a.card.order === "number" ? a.card.order : a.idx;
      var ob = typeof b.card.order === "number" ? b.card.order : b.idx;
      if (oa !== ob) return oa - ob;
      return a.idx - b.idx;
    });
    return indexed.map(function (x) {
      return Object.assign({}, x.card, { weight: x.weight });
    });
  }

  function isActiveTaskStatus(status) {
    return (
      status === "running" ||
      status === "queued" ||
      status === "starting" ||
      status === "waiting_approval" ||
      status === "waiting_user" ||
      status === "cancelling" ||
      status === "stop_unconfirmed"
    );
  }

  function isFinishedTaskStatus(status) {
    return (
      status === "completed" ||
      status === "completed_unconfirmed" ||
      status === "needs_review" ||
      status === "failed" ||
      status === "cancelled" ||
      status === "taken_over"
    );
  }

  // Rule 5: Priority order for workers: failed (0), overdue (1), unread (2), running/active (3), rest (4).
  function workerRank(task) {
    if (!task) return 4;
    if (task.status === "failed") return 0;
    if (task.isOverdue) return 1;
    if (task.isUnread) return 2;
    if (isActiveTaskStatus(task.status)) return 3;
    return 4;
  }

  // Rule 5: At most `maxShown` (3) workers shown; never fold exactly one (if 4 total, show all 4).
  function pickVisibleWorkers(tasks, maxShown) {
    var cap = typeof maxShown === "number" && maxShown > 0 ? maxShown : MAX_VISIBLE_WORKERS;
    if (!Array.isArray(tasks) || tasks.length === 0) {
      return { visible: [], folded: [] };
    }
    var sorted = tasks
      .map(function (t, i) {
        return { t: t, i: i, r: workerRank(t) };
      })
      .sort(function (a, b) {
        return a.r - b.r || a.i - b.i;
      })
      .map(function (x) {
        return x.t;
      });
    // Never fold a single item: the fold line takes the same space.
    if (sorted.length <= cap + 1) {
      return { visible: sorted, folded: [] };
    }
    return {
      visible: sorted.slice(0, cap),
      folded: sorted.slice(cap),
    };
  }

  // Rule 5: Finished and read workers leave the monitor active board (they stay in 已完成).
  function filterMonitorActiveWorkers(tasks) {
    if (!Array.isArray(tasks)) return [];
    return tasks.filter(function (t) {
      if (!t) return false;
      if (isActiveTaskStatus(t.status)) return true;
      if (t.isUnread) return true;
      if (t.status === "failed" && t.isUserOwned !== false && t.isUnread) return true;
      return false;
    });
  }

  // Rule 5: Any number of commanders, two per row, odd last one full width.
  function chunkCommanders(commanders) {
    var rows = [];
    if (!Array.isArray(commanders) || commanders.length === 0) return rows;
    for (var i = 0; i < commanders.length; i += 2) {
      var pair = commanders.slice(i, i + 2);
      rows.push({
        items: pair,
        solo: pair.length === 1,
        rowIndex: Math.floor(i / 2),
      });
    }
    return rows;
  }

  // Rule 6: Sidebar > 3 siblings -> lower-priority extras render as slim 1-line rows IN PLACE.
  // Never slim just 1 sibling (same 3+1 rule as monitor fold).
  function computeSidebarSlimIds(siblings, maxFull) {
    var res = pickVisibleWorkers(siblings, maxFull || MAX_VISIBLE_WORKERS);
    var set = {};
    for (var i = 0; i < res.folded.length; i++) {
      var id = res.folded[i].id || res.folded[i].taskId;
      if (id) set[id] = true;
    }
    return set;
  }

  // Rule 6: Two abreast in sidebar ONLY for exactly two workers whose shortened titles both fit.
  function canPairSidebarWorkers(workers, parentTitle, containerWidthPx) {
    if (!Array.isArray(workers) || workers.length !== 2) return false;
    var w = typeof containerWidthPx === "number" && containerWidthPx > 0 ? containerWidthPx : 360;
    if (w < 270) return false;
    var maxChars = Math.max(8, Math.floor((w - 110) / 15));
    for (var i = 0; i < 2; i++) {
      var t = workers[i];
      if (!t || t.isCommander || t.role === "commander") return false;
      var sh = shortenTitle(t.title || "", parentTitle || "");
      if (displayCharUnits(sh) > maxChars) return false;
    }
    return true;
  }

  function displayCharUnits(str) {
    var s = String(str || "");
    var units = 0;
    for (var i = 0; i < s.length; i++) {
      units += s.charCodeAt(i) > 255 ? 1.8 : 1;
    }
    return units;
  }

  // Rule 7: Drop prefix shared with parent and a following "Stage" (case-insensitive) / delimiter.
  function shortenTitle(title, parentTitle) {
    var raw = String(title || "").trim();
    if (!raw) return "";
    var pRaw = String(parentTitle || "").trim();
    if (!pRaw) return raw;

    var a = raw.split(/\s+/);
    var b = pRaw.split(/\s+/);
    var i = 0;
    while (i < a.length - 1 && i < b.length && a[i].toLowerCase() === b[i].toLowerCase()) {
      i++;
    }
    // Also strip leading punctuation-delimited parent prefix (e.g. "E-06 · ..." vs "E-06 · ...")
    while (i < a.length - 1 && /^(stage|·|:|-|–|—|\|)$/i.test(a[i])) {
      i++;
    }
    var shortened = a.slice(i).join(" ").trim();
    return shortened || raw;
  }

  // Rule 7: Extract real code (e.g. "2C", "A.1", "A.1 & A.3", "E-06") from title; never invent one.
  function extractTaskCode(title) {
    var t = String(title || "").trim();
    if (!t) return "";
    var m1 = t.match(/\bStage\s+([\dA-Z][\w.]*(?:\s*&\s*[A-Z\d][\w.]*)*)/i);
    if (m1 && m1[1]) return m1[1].trim();
    var m2 = t.match(
      /^((?:[A-Z]{1,3}-?\d+[A-Z]?|\d?[A-Z][.\d]+|\d[A-Z])(?:\s*&\s*(?:[A-Z]{1,3}-?\d+[A-Z]?|\d?[A-Z][.\d]+|\d[A-Z]|[A-Z]))*)(?=[\s·:\-]|$)/
    );
    if (m2 && m2[1]) return m2[1].trim();
    return "";
  }

  // Rule 9: Commander waiting for children is calm "调度中", NEVER "stalled".
  function isCommanderWaiting(task, children) {
    if (!task) return false;
    var kids = Array.isArray(children)
      ? children
      : Array.isArray(task.children)
      ? task.children
      : [];
    var activeKids = kids.filter(function (c) {
      return c && isActiveTaskStatus(c.status);
    });
    if (activeKids.length > 0 && isActiveTaskStatus(task.status)) return true;
    if (task.waitingChildLabel && isActiveTaskStatus(task.status)) return true;
    return false;
  }

  function commanderStatusHeadline(task, children) {
    var kids = Array.isArray(children)
      ? children
      : Array.isArray(task && task.children)
      ? task.children
      : [];
    var activeKids = kids.filter(function (c) {
      return c && isActiveTaskStatus(c.status);
    });
    if (task.status === "failed") {
      return "运行失败";
    }
    if (task.status === "waiting_approval") {
      return "等待审批";
    }
    if (task.status === "waiting_user") {
      return "等待处理";
    }
    if (activeKids.length === 1) {
      var code =
        activeKids[0].code ||
        extractTaskCode(activeKids[0].shortTitle || activeKids[0].title || "");
      var lbl = code || activeKids[0].shortTitle || shortenTitle(activeKids[0].title || "", task.title || "");
      return "等 " + (lbl || "1 个子任务");
    }
    if (activeKids.length > 1) {
      return "等 " + activeKids.length + " 个子任务";
    }
    if (task.waitingChildLabel) {
      return "调度中";
    }
    if (task.status === "completed") {
      return "已完成";
    }
    if (task.status === "cancelled") {
      return "已取消";
    }
    return isActiveTaskStatus(task.status) ? "运行中" : task.statusLabel || "已结束";
  }

  // Rule 2: Closed / idle / read-finished items are greyed; idle main conv is only slightly muted.
  function isRestingItem(item) {
    if (!item) return true;
    if (item.kind === "conversation") {
      if (item.isMainConv) {
        return Boolean(item.isClosed);
      }
      return Boolean(item.isClosed || !item.isRunning);
    }
    if (item.kind === "task") {
      if (item.isUnread) return false;
      if (isActiveTaskStatus(item.status)) return false;
      if (item.status === "failed" && item.isUnread) return false;
      return true;
    }
    return false;
  }

  function isMainIdle(item) {
    return Boolean(
      item &&
        item.kind === "conversation" &&
        item.isMainConv &&
        !item.isClosed &&
        !item.isRunning
    );
  }

  // A4: True uniform time-axis sparkline.
  // Covered idle periods sit at 0; missing time intervals (> 1.55 * step) break the path into
  // disjoint segments (NEVER connect sparse buckets with straight diagonal lines across gaps!).
  function buildSparklineSvg(buckets, opts) {
    if (!Array.isArray(buckets) || buckets.length === 0) {
      return "";
    }
    var byTs = {};
    var tsList = [];
    for (var i = 0; i < buckets.length; i++) {
      var b = buckets[i];
      if (!Array.isArray(b) || b.length < 2) continue;
      var ts = Number(b[0]);
      var val = Number(b[1]);
      if (Number.isFinite(ts) && Number.isFinite(val) && val >= 0) {
        if (!Object.prototype.hasOwnProperty.call(byTs, ts)) {
          tsList.push(ts);
          byTs[ts] = val;
        } else {
          byTs[ts] = Math.max(byTs[ts], val);
        }
      }
    }
    if (tsList.length === 0) {
      return "";
    }
    tsList.sort(function (a, b) {
      return a - b;
    });
    var valid = [];
    var maxVal = 0;
    for (var j = 0; j < tsList.length; j++) {
      var v = byTs[tsList[j]];
      valid.push([tsList[j], v]);
      if (v > maxVal) maxVal = v;
    }
    if (maxVal <= 0) {
      return "";
    }

    var stepSec =
      opts && typeof opts.bucketStepSec === "number" && opts.bucketStepSec > 0
        ? opts.bucketStepSec
        : 0;
    if (!stepSec) {
      var minDiff = Infinity;
      for (var d = 1; d < valid.length; d++) {
        var diff = valid[d][0] - valid[d - 1][0];
        if (diff > 0 && diff < minDiff) minDiff = diff;
      }
      stepSec = Number.isFinite(minDiff) ? Math.max(60, Math.min(3600, minDiff)) : 300;
    }

    var W = 200;
    var H = 28;
    var domainStart;
    var domainEnd;
    if (opts && typeof opts.nowSec === "number" && Number.isFinite(opts.nowSec) && opts.nowSec > 0) {
      var winSec =
        typeof opts.windowSec === "number" && Number.isFinite(opts.windowSec) && opts.windowSec > 0
          ? opts.windowSec
          : 6 * 3600;
      domainEnd = Math.max(opts.nowSec, valid[valid.length - 1][0]);
      var earliest = Math.max(domainEnd - 24 * 3600, valid[0][0]);
      domainStart = Math.min(earliest, domainEnd - winSec);
    } else {
      domainStart =
        opts && typeof opts.windowStartSec === "number" && Number.isFinite(opts.windowStartSec)
          ? opts.windowStartSec
          : valid.length === 1
          ? valid[0][0] - stepSec * 5
          : valid[0][0];
      domainEnd =
        opts && typeof opts.windowEndSec === "number" && Number.isFinite(opts.windowEndSec)
          ? opts.windowEndSec
          : valid[valid.length - 1][0];
    }
    var span = Math.max(stepSec, domainEnd - domainStart);

    // Split into contiguous time-axis runs; break whenever gap > 1.55 * stepSec.
    var gapLimit = stepSec * 1.55;
    var runs = [];
    var curRun = [valid[0]];
    for (var k = 1; k < valid.length; k++) {
      if (valid[k][0] - valid[k - 1][0] > gapLimit) {
        runs.push(curRun);
        curRun = [valid[k]];
      } else {
        curRun.push(valid[k]);
      }
    }
    runs.push(curRun);

    // Idle time between buckets is known zero usage: drop to the baseline, stay flat, rise again.
    var filled = [];
    for (var g = 0; g < valid.length; g++) {
      if (g > 0 && valid[g][0] - valid[g - 1][0] > gapLimit) {
        filled.push([valid[g - 1][0] + stepSec * 0.5, 0], [valid[g][0] - stepSec * 0.5, 0]);
      }
      filled.push(valid[g]);
    }
    if (domainEnd - valid[valid.length - 1][0] > gapLimit) {
      filled.push([valid[valid.length - 1][0] + stepSec * 0.5, 0], [domainEnd, 0]);
    }
    var segmentCount = runs.length;
    runs = [filled];

    var svgParts = [];
    var lastLivePt = null;
    var barW = Math.max(2.6, Math.min(7.5, (stepSec / span) * (W - 6)));

    for (var rIdx = 0; rIdx < runs.length; rIdx++) {
      var run = runs[rIdx];
      var pts = [];
      for (var pIdx = 0; pIdx < run.length; pIdx++) {
        var x = 3 + ((run[pIdx][0] - domainStart) / span) * (W - 6);
        x = Math.max(3, Math.min(W - 3, x));
        var norm = run[pIdx][1] <= 0 ? 0 : Math.sqrt(run[pIdx][1] / maxVal);
        var y = run[pIdx][1] <= 0 ? H - 2 : H - 2 - norm * (H - 6);
        pts.push([Number(x.toFixed(1)), Number(y.toFixed(1)), run[pIdx][1]]);
      }
      if (pts.length === 1) {
        var sp = pts[0];
        if (sp[2] > 0) {
          var bh = Math.max(2.2, H - 2 - sp[1]);
          svgParts.push(
            '<rect class="spark-bar" x="' +
              Math.max(1, sp[0] - barW * 0.5).toFixed(1) +
              '" y="' +
              sp[1].toFixed(1) +
              '" width="' +
              barW.toFixed(1) +
              '" height="' +
              bh.toFixed(1) +
              '" rx="1" fill="currentColor" opacity="0.82"/>'
          );
          lastLivePt = sp;
        }
      } else {
        var lineD =
          "M" +
          pts
            .map(function (pt) {
              return pt[0] + "," + pt[1];
            })
            .join(" L");
        var areaD =
          "M" +
          pts[0][0] +
          "," +
          H +
          " L" +
          pts
            .map(function (pt) {
              return pt[0] + "," + pt[1];
            })
            .join(" L") +
          " L" +
          pts[pts.length - 1][0] +
          "," +
          H +
          " Z";
        svgParts.push('<path class="spark-area" d="' + areaD + '" fill="currentColor" opacity="0.16"/>');
        svgParts.push(
          '<path class="spark-line" fill="none" d="' +
            lineD +
            '" stroke="currentColor" stroke-width="1.45" vector-effect="non-scaling-stroke"/>'
        );
        lastLivePt = pts[pts.length - 1];
      }
    }

    if (svgParts.length === 0) {
      return "";
    }
    var cls = escapeHtml((opts && opts.className) || "loa-spark");
    var isLive = Boolean(opts && opts.live && lastLivePt);
    return (
      '<svg class="' +
      cls +
      '" data-segments="' +
      segmentCount +
      '" viewBox="0 0 ' +
      W +
      " " +
      H +
      '" preserveAspectRatio="none" aria-hidden="true">' +
      svgParts.join("") +
      (isLive
        ? // Zero-length round-capped stroke: stays circular although the viewBox is stretched.
          '<path class="live" d="M' +
          lastLivePt[0] +
          "," +
          lastLivePt[1] +
          'h0.01" fill="none" stroke="currentColor" stroke-width="5.5" stroke-linecap="round" vector-effect="non-scaling-stroke"/>'
        : "") +
      "</svg>"
    );
  }

  function computeQuotaElapsedPercent(resetsAtMs, windowMinutes, nowMs) {
    var rMs =
      typeof resetsAtMs === "string" && resetsAtMs.trim()
        ? Date.parse(resetsAtMs)
        : resetsAtMs;
    if (typeof rMs !== "number" || !Number.isFinite(rMs)) {
      return null;
    }
    var winMin =
      typeof windowMinutes === "number" && Number.isFinite(windowMinutes) && windowMinutes > 0
        ? windowMinutes
        : 300;
    var now = typeof nowMs === "number" && Number.isFinite(nowMs) ? nowMs : Date.now();
    var frac = 1 - (rMs - now) / (winMin * 60000);
    return Math.max(0, Math.min(100, Math.round(frac * 100)));
  }

  // Drag routing rules (shared across both styles and both views).
  function computeDragRoute(src, target) {
    if (!src || !target) return null;
    if (target.dropKind === "action") {
      if (target.actionKind === "delegate") {
        return {
          kind: "delegate",
          cardId: target.cardId || src.cardId || "",
          ghostText: "带入材料 · 委派 Worker",
        };
      }
      if (target.actionKind === "commander") {
        return {
          kind: "commander",
          cardId: target.cardId || src.cardId || "",
          ghostText: "带入材料 · 委派 Commander",
        };
      }
      if (target.actionKind === "roundtable") {
        return {
          kind: "roundtable",
          cardId: target.cardId || src.cardId || "",
          rtId: target.rtId || "",
          ghostText: target.rtId ? "带入材料 · 圆桌留言" : "带入材料 · 新建圆桌草稿",
        };
      }
      return null;
    }

    if (!target.itemId || src.itemId === target.itemId) return null;

    if (target.itemKind === "task") {
      if (!isActiveTaskStatus(target.status)) return null;
      var isCmd = Boolean(target.isCommander || target.role === "commander");
      return {
        kind: isCmd ? "progress_report" : "task_instruction",
        targetId: target.taskId || target.itemId,
        targetTitle: target.title || "",
        isCommander: isCmd,
        ghostText:
          (isCmd ? "写进展汇报" : "写补充指令") +
          " → " +
          (target.shortTitle || target.title || target.itemId),
      };
    }

    if (target.itemKind === "conversation") {
      if (!target.sessionKey && !target.termId) return null;
      if (src.itemKind === "conversation") {
        if (src.turnCount === 0) return null;
        var turnTag =
          typeof src.turnCount === "number" && src.turnCount > 0
            ? "第 " + src.turnCount + " 轮问答"
            : "最新完整轮问答";
        return {
          kind: "stage_turn",
          sourceKey: src.sessionKey,
          targetKey: target.sessionKey || (target.termId ? "term:" + target.termId : ""),
          targetClosed: Boolean(target.isClosed),
          targetTitle: target.title || "",
          ghostText: "待附" + turnTag + " → " + (target.title || target.sessionKey),
        };
      }
      if (src.itemKind === "task") {
        if (!isFinishedTaskStatus(src.status)) return null;
        return {
          kind: "task_handoff",
          sourceTaskId: src.taskId || src.itemId,
          targetKey: target.sessionKey || (target.termId ? "term:" + target.termId : ""),
          targetClosed: Boolean(target.isClosed),
          targetTitle: target.title || "",
          ghostText: "写交接草稿 → " + (target.title || target.sessionKey),
        };
      }
    }

    return null;
  }

  function buildHeatBucketIndex(timeline) {
    var byTask = {};
    var bySession = {};
    if (!timeline || !Array.isArray(timeline.lanes)) {
      return { byTask: byTask, bySession: bySession };
    }
    for (var i = 0; i < timeline.lanes.length; i++) {
      var lane = timeline.lanes[i];
      if (!lane || !Array.isArray(lane.rows)) continue;
      for (var j = 0; j < lane.rows.length; j++) {
        var row = lane.rows[j];
        if (!row) continue;
        var hp = row.heatProfile;
        var buckets = hp && Array.isArray(hp.buckets) && hp.buckets.length > 0 ? hp.buckets : null;
        var stepSec = (hp && Number(hp.bucketStepSec)) || 300;
        if (!buckets && Array.isArray(row.segments)) {
          for (var s = row.segments.length - 1; s >= 0; s--) {
            var shp = row.segments[s] && row.segments[s].heatProfile;
            if (shp && Array.isArray(shp.buckets) && shp.buckets.length > 0) {
              buckets = shp.buckets;
              stepSec = Number(shp.bucketStepSec) || 300;
              break;
            }
          }
        }
        if (row.rowKind === "conversation" && row.sessionKey) {
          bySession[row.sessionKey] = {
            buckets: buckets || [],
            bucketStepSec: stepSec,
            totalDisplay: row.ownTotalDisplay || "",
            durationText: row.durationText || "",
            row: row,
          };
        } else if (row.taskId) {
          byTask[row.taskId] = {
            buckets: buckets || [],
            bucketStepSec: stepSec,
            totalDisplay: row.ownTotalDisplay || "",
            durationText: row.durationText || "",
            row: row,
          };
        }
      }
    }
    return { byTask: byTask, bySession: bySession };
  }

  // Normalize a task tree node (works for BOTH MonitorWebviewTreeNodePayload and SidebarTaskTreeNode).
  function normalizeTaskNode(raw, opts) {
    var row = raw && raw.row ? raw.row : raw || {};
    var taskId = String(row.taskId || raw.taskId || "");
    var workId = String(row.workId || raw.workId || taskId);
    var cli = normalizeCli(row.cli || row.cliLabel || raw.cli || raw.cliLabel);
    var cardId = opts.cardId || row.cardId || raw.cardId || null;
    var cardName = opts.cardName || row.cardName || raw.cardName || "";
    var parentTitle = opts.parentTitle || "";
    var title = String(row.title || raw.title || taskId);
    var rawKids = Array.isArray(raw.children) ? raw.children : [];
    var flatRawKids = [];
    for (var rk = 0; rk < rawKids.length; rk++) {
      var rch = rawKids[rk];
      if (!rch) continue;
      if (rch.kind === "finished_summary" && Array.isArray(rch.children)) {
        for (var fci = 0; fci < rch.children.length; fci++) {
          flatRawKids.push({ node: rch.children[fci], inFinishedFold: true });
        }
      } else {
        flatRawKids.push({ node: rch, inFinishedFold: Boolean(opts.inFinishedFold) });
      }
    }
    var hasKids = flatRawKids.length > 0;
    var roleRaw = String(row.role || raw.role || "").toLowerCase();
    var isCmd = roleRaw === "commander" || (hasKids && roleRaw !== "worker");
    var depth = opts.depth != null ? opts.depth : isCmd ? 1 : 2;
    var stableKey = workId || taskId || title;
    var tone = resolveBranchTone(
      cli,
      stableKey,
      typeof opts.inheritedBranch === "number" ? opts.inheritedBranch : undefined
    );
    var childInheritedBranch = isCmd ? tone.branchIndex : opts.inheritedBranch;

    var children = flatRawKids.map(function (entry) {
      return normalizeTaskNode(entry.node, {
        cardId: cardId,
        cardName: cardName,
        parentTitle: title,
        depth: depth + 1,
        inheritedBranch: childInheritedBranch,
        heatIndex: opts.heatIndex,
        inFinishedFold: entry.inFinishedFold,
      });
    });

    var status = String(row.status || raw.status || "running");
    var waitingKids = isCommanderWaiting(
      { status: status, waitingChildLabel: row.waitingChildLabel || raw.waitingChildLabel },
      children
    );
    // Rule 9: Commander waiting for children is calm "调度中", NEVER "stalled".
    var suspectedStall = waitingKids ? false : Boolean(row.suspectedStall || raw.suspectedStall);
    var heatEntry = (opts.heatIndex && opts.heatIndex.byTask && opts.heatIndex.byTask[taskId]) || null;
    var directBuckets =
      Array.isArray(row.heatBuckets) && row.heatBuckets.length > 0
        ? row.heatBuckets
        : heatEntry
        ? heatEntry.buckets
        : [];
    var deadlineAt = row.deadlineAt || raw.deadlineAt || null;
    var nowMs = typeof opts.nowMs === "number" && Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now();
    var deadlineMs = typeof deadlineAt === "string" && deadlineAt.trim() ? Date.parse(deadlineAt) : NaN;
    var isOverdue = Boolean(
      row.isOverdue ||
        raw.isOverdue ||
        (isActiveTaskStatus(status) && Number.isFinite(deadlineMs) && nowMs > deadlineMs)
    );
    var overrunText = String(row.overrunText || raw.overrunText || "");
    if (isOverdue && !overrunText && Number.isFinite(deadlineMs) && nowMs > deadlineMs) {
      var ovSec = Math.max(1, Math.floor((nowMs - deadlineMs) / 1000));
      var ovMin = Math.floor(ovSec / 60);
      var ovHr = Math.floor(ovMin / 60);
      overrunText = ovHr > 0 ? "+" + ovHr + "h " + (ovMin % 60) + "m" : ovMin > 0 ? "+" + ovMin + "m" : "+" + ovSec + "s";
    }
    var bucketStepSec = (heatEntry && heatEntry.bucketStepSec) || 300;
    var rawCostText =
      (row.usage && row.usage.costText) ||
      (raw.usage && raw.usage.costText) ||
      row.costSummaryText ||
      raw.costSummaryText ||
      "";
    var compactCostText = formatCompactCostText(rawCostText);
    var usageNorm = row.usage || raw.usage || null;
    if (usageNorm && typeof usageNorm === "object" && usageNorm.costText) {
      usageNorm = Object.assign({}, usageNorm, {
        costText: formatCompactCostText(usageNorm.costText),
      });
    }

    var node = {
      kind: "task",
      itemKind: "task",
      toneSlot: typeof row.toneSlot === "number" ? row.toneSlot : null,
      itemId: "task:" + taskId,
      nodeKey: String(raw.nodeKey || "task:" + taskId),
      taskId: taskId,
      workId: workId,
      cardId: cardId,
      cardName: cardName,
      cli: cli,
      cliLabel: cliLabel(cli),
      model: String(row.model || raw.model || ""),
      role: isCmd ? "commander" : roleRaw || "worker",
      roleLabel: isCmd ? "Commander" : roleRaw === "reviewer" ? "Reviewer" : "Worker",
      isCommander: isCmd,
      title: title,
      shortTitle: shortenTitle(title, parentTitle),
      code: extractTaskCode(shortenTitle(title, parentTitle)) || extractTaskCode(title),
      parentTitle: parentTitle,
      status: status,
      statusLabel: waitingKids
        ? "调度中"
        : String(row.statusLabel || raw.statusLabel || ""),
      statusTone: waitingKids
        ? "info"
        : String(row.statusTone || raw.statusTone || "muted"),
      waitingChildren: waitingKids,
      waitingHeadline: isCmd ? commanderStatusHeadline({ status: status, title: title, waitingChildLabel: row.waitingChildLabel || raw.waitingChildLabel }, children) : "",
      suspectedStall: suspectedStall,
      isActive: isActiveTaskStatus(status),
      isFinished: isFinishedTaskStatus(status),
      // Keep persisted result receipts independent of conversation attention.
      isUnread: false,
      isUserOwned: row.isUserOwned !== false && raw.isUserOwned !== false,
      inFinishedFold: Boolean(opts.inFinishedFold || raw.inFinishedFold),
      isOverdue: isOverdue,
      overrunText: overrunText,
      etaSummaryText: String(row.etaSummaryText || raw.etaSummaryText || ""),
      deadlineAt: deadlineAt,
      extensionsCount: Number(row.extensionsCount || raw.extensionsCount || 0),
      elapsedText: String(row.elapsedText || raw.elapsedText || ""),
      lastEventText: String(row.lastEventText || raw.lastEventText || ""),
      tooltip: String(row.tooltip || raw.tooltip || title),
      usage: usageNorm,
      costText: compactCostText,
      totalDisplay: (heatEntry && heatEntry.totalDisplay) || compactCostText || "",
      buckets: directBuckets,
      bucketStepSec: bucketStepSec,
      timelineRow: (heatEntry && heatEntry.row) || null,
      roundBadgeText: String(row.roundBadgeText || raw.roundBadgeText || ""),
      queuedRoundCount: Number(row.queuedRoundCount || raw.queuedRoundCount || 0),
      rounds: Array.isArray(row.rounds) ? row.rounds : Array.isArray(raw.rounds) ? raw.rounds : [],
      roundsExpanded: Boolean(raw.roundsExpanded || row.roundsExpanded),
      highlightedRoundId: raw.highlightedRoundId || row.highlightedRoundId || null,
      inboxUnackedCount: Number(row.inboxUnackedCount || raw.inboxUnackedCount || 0),
      inboxDeliveredCount: Number(row.inboxDeliveredCount || raw.inboxDeliveredCount || 0),
      inboxTotalCount: Number(row.inboxTotalCount || raw.inboxTotalCount || 0),
      inboxHoverText: String(row.inboxHoverText || raw.inboxHoverText || ""),
      canSendMessage: Boolean(row.canSendMessage || raw.canSendMessage || row.canSendUnified || raw.canSendUnified),
      canFollowUp: Boolean(row.canFollowUp || raw.canFollowUp),
      canCancel: Boolean(row.canCancel || raw.canCancel),
      canTakeOver: Boolean(row.canTakeOver || raw.canTakeOver),
      isNoteTask: Boolean(row.isNoteTask || raw.isNoteTask),
      partialPermissionDenied: Boolean(row.partialPermissionDenied || raw.partialPermissionDenied),
      permissionWarning: String(row.permissionWarning || raw.permissionWarning || ""),
      policyDeniedDeepLink: row.policyDeniedDeepLink || raw.policyDeniedDeepLink || null,
      isExpanded: raw.isExpanded !== false,
      hasChildren: children.length > 0,
      children: children,
      tone: tone,
      depth: isCmd ? 1 : 2,
      resting: false,
      timelineSegments: (heatEntry && heatEntry.row && heatEntry.row.segments) || [],
    };
    node.resting = isRestingItem(node);
    return node;
  }

  // A5: Assign distinct neighbouring tones by stable sibling order per CLI (never hash luck!).
  // Workers inherit their commander's tone index; first Claude tone is always terracotta (#a04740, idx 0).
  function applyToneToTaskSubtree(task, branchIndex) {
    if (!task) return;
    task.tone = resolveBranchTone(task.cli, task.workId || task.taskId, branchIndex);
    var kids = Array.isArray(task.children) ? task.children : [];
    for (var i = 0; i < kids.length; i++) {
      applyToneToTaskSubtree(kids[i], branchIndex);
    }
  }

  function assignSiblingTaskTones(tasks) {
    if (!Array.isArray(tasks) || tasks.length === 0) return;
    var counter = { claude: 0, codex: 0, agy: 0 };
    for (var i = 0; i < tasks.length; i++) {
      var tk = tasks[i];
      if (!tk) continue;
      var cli = normalizeCli(tk.cli);
      var idx = (typeof tk.toneSlot === "number" ? tk.toneSlot : counter[cli]) % 3;
      counter[cli] += 1;
      applyToneToTaskSubtree(tk, idx);
    }
  }

  function isClosedZeroTurnNoiseConv(conv) {
    if (!conv || !conv.isClosed) return false;
    var noTurns = conv.turnCount === 0 || conv.turnCount === null;
    if (!noTurns) return false;
    if (conv.stagedBatch || conv.receiptBatch) return false;
    if (Array.isArray(conv.activeTasks) && conv.activeTasks.length > 0) return false;
    if (
      Array.isArray(conv.finishedTasks) &&
      conv.finishedTasks.some(function (f) {
        return f && f.isUnread;
      })
    ) {
      return false;
    }
    return true;
  }

  var ALERT_PRIORITY = {
    waiting_approval: 0,
    failed: 1,
    waiting_user: 1,
    unread_reply: 2,
    unread_completed: 3,
    overdue: 4,
    suspectedStall: 5,
  };

  function classifyAlertKind(item) {
    if (!item) return null;
    if (item.kind === "conversation") {
      if (item.status === "waiting_for_approval" || item.approvalPending) {
        return "waiting_approval";
      }
      if (item.isUnread) {
        return "unread_reply";
      }
      return null;
    }
    var st = String(item.status || "");
    if (st === "waiting_approval") return "waiting_approval";
    if (st === "waiting_user") return "waiting_user";
    if (st === "failed") return "failed";
    if (item.isFinished && item.isUnread && item.isUserOwned !== false) {
      return "unread_completed";
    }
    if (item.isOverdue && isActiveTaskStatus(st)) return "overdue";
    if (item.suspectedStall && !item.waitingChildren && st === "running") {
      return "suspectedStall";
    }
    return null;
  }

  function compareAlertPriority(a, b) {
    var pa = a && Object.prototype.hasOwnProperty.call(ALERT_PRIORITY, a.kind)
      ? ALERT_PRIORITY[a.kind]
      : 99;
    var pb = b && Object.prototype.hasOwnProperty.call(ALERT_PRIORITY, b.kind)
      ? ALERT_PRIORITY[b.kind]
      : 99;
    if (pa !== pb) return pa - pb;
    return Number((b && b.timestampMs) || 0) - Number((a && a.timestampMs) || 0);
  }

  function collectMonitorAlerts(model) {
    if (!model) return [];
    var alerts = [];
    var seen = {};
    var kindLabel = {
      waiting_approval: "待审批",
      waiting_user: "待处理",
      failed: "失败",
      unread_reply: "未读回复",
      unread_completed: "未读完成",
      overdue: "超时",
      suspectedStall: "疑似停滞",
    };
    function pushItem(item, cardName) {
      if (!item || !item.itemId || seen[item.itemId]) return;
      var k = classifyAlertKind(item);
      if (!k) return;
      seen[item.itemId] = true;
      var ts = 0;
      if (item.lastEventIso) {
        var parsed = Date.parse(item.lastEventIso);
        if (Number.isFinite(parsed)) ts = parsed;
      }
      alerts.push({
        kind: k,
        priority: ALERT_PRIORITY[k],
        label: kindLabel[k] || k,
        itemId: item.itemId,
        cardName: cardName || item.cardName || "",
        title: item.shortTitle || item.title || item.taskId || item.itemId,
        timestampMs: ts,
      });
    }
    var attnRows = Array.isArray(model.attentionRows) ? model.attentionRows : [];
    for (var ai = 0; ai < attnRows.length; ai++) {
      pushItem(attnRows[ai], attnRows[ai].cardName);
    }
    function walkTask(t, cardName) {
      if (!t) return;
      if (!t.isFinished || t.isUnread || t.status === "failed") {
        pushItem(t, cardName);
      }
      var kids = Array.isArray(t.children) ? t.children : [];
      for (var ki = 0; ki < kids.length; ki++) walkTask(kids[ki], cardName);
    }
    var cards = Array.isArray(model.cards) ? model.cards : [];
    for (var ci = 0; ci < cards.length; ci++) {
      var c = cards[ci];
      var convs = Array.isArray(c.allConvs) ? c.allConvs : [];
      for (var cvi = 0; cvi < convs.length; cvi++) {
        if (
          convs[cvi].status === "waiting_for_approval" ||
          convs[cvi].approvalPending ||
          convs[cvi].isUnread
        ) {
          pushItem(convs[cvi], c.cardName);
        }
      }
      var cmds = Array.isArray(c.commanders) ? c.commanders : [];
      for (var cmi = 0; cmi < cmds.length; cmi++) walkTask(cmds[cmi], c.cardName);
      var dirs = Array.isArray(c.directWorkers) ? c.directWorkers : [];
      for (var dwi = 0; dwi < dirs.length; dwi++) walkTask(dirs[dwi], c.cardName);
    }
    alerts.sort(compareAlertPriority);
    return alerts;
  }

  function normalizeMonitorPayload(payload) {
    var p = payload || {};
    var nowMs = typeof p.nowMs === "number" && Number.isFinite(p.nowMs) ? p.nowMs : Date.now();
    var heatIndex = buildHeatBucketIndex(p.timeline);
    var rawGroups = Array.isArray(p.cardGroups) ? p.cardGroups : [];
    var turns24hByCard = p.turns24hByCard || {};
    var cardOrderById = p.cardOrderById || {};
    var sessionMeta = p.sessionMetaByKey || {};
    var stagedByTarget = p.stagedByTarget || {};
    var receiptsByTarget = p.receiptsByTarget || {};
    var roundtables = (Array.isArray(p.roundtables) ? p.roundtables : []).map(function (rt) {
      return Object.assign({}, rt, {
        costSummaryText: formatCompactCostText(rt.costSummaryText),
      });
    });

    var allExtraFinished = [];

    var cards = rawGroups.map(function (g, gIdx) {
      var cardId = g.cardId || null;
      var isCardless = !cardId;
      var cardName = String(g.cardName || "未归属");
      var convs = [];
      var directTasks = [];
      var finishedTasks = [];

      var nodes = Array.isArray(g.nodes) ? g.nodes : [];
      for (var i = 0; i < nodes.length; i++) {
        var n = nodes[i];
        if (!n) continue;
        if (n.kind === "conversation") {
          var sKey = String(n.sessionKey || "");
          var sMeta = sessionMeta[sKey] || {};
          var cli = normalizeCli(n.cli || n.cliLabel);
          var tone = resolveBranchTone(cli, sKey || n.title || cardId || ("c" + i), 0);
          var activeKids = [];
          var finKids = [];
          var rawChildren = Array.isArray(n.children) ? n.children : [];
          for (var j = 0; j < rawChildren.length; j++) {
            var ch = rawChildren[j];
            if (!ch) continue;
            if (ch.kind === "finished_summary") {
              var fch = Array.isArray(ch.children) ? ch.children : [];
              for (var f = 0; f < fch.length; f++) {
                finKids.push(
                  normalizeTaskNode(fch[f], {
                    cardId: cardId,
                    cardName: cardName,
                    parentTitle: n.title || "",
                    heatIndex: heatIndex,
                    inFinishedFold: true,
                    nowMs: nowMs,
                  })
                );
              }
            } else {
              activeKids.push(
                normalizeTaskNode(ch, {
                  cardId: cardId,
                  cardName: cardName,
                  parentTitle: n.title || "",
                  heatIndex: heatIndex,
                  nowMs: nowMs,
                })
              );
            }
          }
          var hSess = heatIndex.bySession[sKey] || null;
          var sessBuckets =
            (hSess && Array.isArray(hSess.buckets) && hSess.buckets.length > 0
              ? hSess.buckets
              : Array.isArray(sMeta.buckets)
              ? sMeta.buckets
              : []);
          var sessStepSec =
            (hSess && hSess.bucketStepSec) ||
            (typeof sMeta.bucketStepSec === "number" ? sMeta.bucketStepSec : 300);
          var isRunning = n.status === "running" || n.status === "working" || n.status === "waiting_for_approval";
          var convObj = {
            kind: "conversation",
            itemKind: "conversation",
            itemId: "conv:" + sKey,
            nodeKey: String(n.nodeKey || "session:" + sKey),
            sessionKey: sKey,
            cardId: cardId,
            cardName: cardName,
            cli: cli,
            cliLabel: cliLabel(cli),
            title: String(n.title || sKey),
            isMainConv: !isCardless && convs.length === 0,
            status: String(n.status || "idle"),
            statusLabel: String(n.statusLabel || (n.isClosed ? "已关闭" : isRunning ? "运行中" : "空闲")),
            statusTone: String(n.statusTone || "muted"),
            isClosed: Boolean(n.isClosed),
            isRunning: isRunning,
            isUnread: Boolean(n.isUnread || n.hasMainUnseenReply),
            elapsedText: String(n.elapsedText || ""),
            lastEventText: String(n.lastEventText || ""),
            turnCount:
              typeof sMeta.turnCount === "number" && Number.isFinite(sMeta.turnCount)
                ? sMeta.turnCount
                : null,
            latestPromptPreview: String(sMeta.latestPromptPreview || ""),
            note: String(sMeta.note || ""),
            totalDisplay: (hSess && hSess.totalDisplay) || "",
            buckets: sessBuckets,
            bucketStepSec: sessStepSec,
            tooltip: String(n.tooltip || n.title || sKey),
            activeTasks: activeKids,
            finishedTasks: finKids,
            stagedBatch: stagedByTarget[sKey] || null,
            receiptBatch: receiptsByTarget[sKey] || null,
            tone: tone,
            depth: 0,
            resting: false,
            mainIdle: false,
          };
          // A9: Hide closed 0-turn noise conversations
          if (isClosedZeroTurnNoiseConv(convObj)) {
            if (finKids.length > 0) allExtraFinished = allExtraFinished.concat(finKids);
            continue;
          }
          convObj.isMainConv = !isCardless && convs.length === 0;
          convObj.resting = isRestingItem(convObj);
          convObj.mainIdle = isMainIdle(convObj);
          convs.push(convObj);
        } else if (n.kind === "finished_summary") {
          var dfc = Array.isArray(n.children) ? n.children : [];
          for (var d = 0; d < dfc.length; d++) {
            finishedTasks.push(
              normalizeTaskNode(dfc[d], {
                cardId: cardId,
                cardName: cardName,
                parentTitle: "",
                heatIndex: heatIndex,
                inFinishedFold: true,
                nowMs: nowMs,
              })
            );
          }
        } else if (n.kind === "task") {
          directTasks.push(
            normalizeTaskNode(n, {
              cardId: cardId,
              cardName: cardName,
              parentTitle: "",
              heatIndex: heatIndex,
              nowMs: nowMs,
            })
          );
        }
      }

      // Separate Commanders vs direct Workers under this card.
      var commanders = [];
      var directWorkers = [];
      var allFinished = finishedTasks.slice();

      function classifyTasks(list) {
        for (var tIdx = 0; tIdx < list.length; tIdx++) {
          var tk = list[tIdx];
          if (tk.isCommander) {
            commanders.push(tk);
          } else {
            directWorkers.push(tk);
          }
        }
      }
      for (var cIdx = 0; cIdx < convs.length; cIdx++) {
        classifyTasks(convs[cIdx].activeTasks);
        allFinished = allFinished.concat(convs[cIdx].finishedTasks);
      }
      classifyTasks(directTasks);

      // Collect finished children under commanders into allFinished as well so "已完成" is complete.
      function collectFinChildren(tList) {
        for (var ti = 0; ti < tList.length; ti++) {
          var tItem = tList[ti];
          var kids = tItem.children || [];
          for (var ki = 0; ki < kids.length; ki++) {
            if (kids[ki].isFinished) {
              allFinished.push(kids[ki]);
            }
            collectFinChildren([kids[ki]]);
          }
        }
      }
      collectFinChildren(commanders);

      var cardRts = roundtables.filter(function (rt) {
        return cardId ? rt.cardId === cardId : !rt.cardId;
      });

      var rawT24 = cardId && Object.prototype.hasOwnProperty.call(turns24hByCard, cardId)
        ? turns24hByCard[cardId]
        : null;
      var orderNum =
        cardId && typeof cardOrderById[cardId] === "number"
          ? cardOrderById[cardId]
          : gIdx;
      var scoreCardMatch =
        cardId && p.score && Array.isArray(p.score.cards)
          ? p.score.cards.find(function (sc) { return sc && sc.id === cardId; })
          : null;
      var hasMapFlag = Boolean(g.has_map || (scoreCardMatch && scoreCardMatch.has_map));
      var mapRevVal =
        typeof g.map_revision === "number"
          ? g.map_revision
          : scoreCardMatch && typeof scoreCardMatch.map_revision === "number"
          ? scoreCardMatch.map_revision
          : undefined;

      var cardObj = {
        groupKey: String(g.groupKey || cardId || "__unattached__"),
        cardId: cardId,
        isCardless: isCardless,
        cardName: cardName,
        order: orderNum,
        turns24h: typeof rawT24 === "number" && Number.isFinite(rawT24) ? rawT24 : null,
        weight: 0.4,
        runningCount: Number(g.runningCount || 0),
        queuedCount: Number(g.queuedCount || 0),
        attentionCount: Number(g.attentionCount || 0),
        finishedCount: Number(g.finishedCount || allFinished.length),
        totalCount: Number(g.totalCount || 0),
        // A9: Cardless groups NEVER get a hero; all their convs render as compact peers.
        mainConv: !isCardless && convs.length > 0 ? convs[0] : null,
        peerConvs: isCardless ? convs : convs.slice(1),
        allConvs: convs,
        commanders: commanders,
        directWorkers: directWorkers,
        finishedTasks: allFinished,
        roundtables: cardRts,
      };
      if (hasMapFlag) {
        cardObj.has_map = true;
        if (typeof mapRevVal === "number") cardObj.map_revision = mapRevVal;
        var mapPropVal =
          typeof g.map_pending_proposals === "number"
            ? g.map_pending_proposals
            : scoreCardMatch && typeof scoreCardMatch.map_pending_proposals === "number"
            ? scoreCardMatch.map_pending_proposals
            : 0;
        if (mapPropVal > 0) cardObj.map_pending_proposals = mapPropVal;
      }
      return cardObj;
    });

    // Merge cardsSnapshot so task-less cards & peer conversations also appear on Monitor
    var cardsSnap = Array.isArray(p.cardsSnapshot) ? p.cardsSnapshot : [];
    function buildConvFromSnap(cs, cardId, cardName, isMain) {
      var sKey = String(cs.sessionKey || "");
      var sMeta = sessionMeta[sKey] || {};
      var cli = normalizeCli(cs.cli);
      var tone = resolveBranchTone(cli, sKey || cs.title || cardId || "c", 0);
      var hSess = heatIndex.bySession[sKey] || null;
      var sessBuckets =
        (hSess && Array.isArray(hSess.buckets) && hSess.buckets.length > 0
          ? hSess.buckets
          : Array.isArray(sMeta.buckets)
          ? sMeta.buckets
          : []);
      var sessStepSec =
        (hSess && hSess.bucketStepSec) ||
        (typeof sMeta.bucketStepSec === "number" ? sMeta.bucketStepSec : 300);
      var isClosed = Boolean(cs.isClosed || cs.status === "closed");
      var isRunning = !isClosed && (cs.status === "running" || cs.status === "working" || cs.status === "waiting_for_approval");
      var obj = {
        kind: "conversation",
        itemKind: "conversation",
        itemId: "conv:" + sKey,
        nodeKey: "session:" + sKey,
        sessionKey: sKey,
        cardId: cardId,
        cardName: cardName,
        cli: cli,
        cliLabel: cliLabel(cli),
        title: String(cs.title || sKey),
        isMainConv: isMain,
        status: isClosed ? "closed" : String(cs.status || "idle"),
        statusLabel: isClosed ? "已关闭" : isRunning ? "运行中" : "空闲",
        statusTone: isRunning ? "info" : "muted",
        isClosed: isClosed,
        isRunning: isRunning,
        isUnread: Boolean(cs.isUnread),
        elapsedText: "",
        lastEventText: "",
        turnCount:
          typeof cs.turnCount === "number" && Number.isFinite(cs.turnCount)
            ? cs.turnCount
            : typeof sMeta.turnCount === "number"
            ? sMeta.turnCount
            : null,
        latestPromptPreview: String(cs.latestPromptPreview || sMeta.latestPromptPreview || ""),
        note: String(cs.note || sMeta.note || ""),
        totalDisplay: (hSess && hSess.totalDisplay) || "",
        buckets: sessBuckets,
        bucketStepSec: sessStepSec,
        tooltip: String(cs.title || sKey),
        activeTasks: [],
        finishedTasks: [],
        stagedBatch: stagedByTarget[sKey] || null,
        receiptBatch: receiptsByTarget[sKey] || null,
        tone: tone,
        depth: 0,
        resting: false,
        mainIdle: false,
      };
      obj.resting = isRestingItem(obj);
      obj.mainIdle = isMainIdle(obj);
      return obj;
    }

    var cardsById = {};
    for (var bi = 0; bi < cards.length; bi++) {
      if (cards[bi].cardId) cardsById[cards[bi].cardId] = cards[bi];
    }
    for (var si = 0; si < cardsSnap.length; si++) {
      var snapCard = cardsSnap[si];
      if (!snapCard || !snapCard.cardId) continue;
      var snapConvs = Array.isArray(snapCard.conversations) ? snapCard.conversations : [];
      var existingCard = cardsById[snapCard.cardId];
      if (existingCard) {
        var presentKeys = {};
        for (var pk = 0; pk < existingCard.allConvs.length; pk++) {
          presentKeys[existingCard.allConvs[pk].sessionKey] = true;
        }
        for (var sck = 0; sck < snapConvs.length; sck++) {
          var scObj = snapConvs[sck];
          if (!scObj || !scObj.sessionKey || presentKeys[scObj.sessionKey]) continue;
          var built = buildConvFromSnap(
            scObj,
            snapCard.cardId,
            existingCard.cardName,
            existingCard.allConvs.length === 0
          );
          if (isClosedZeroTurnNoiseConv(built)) continue;
          built.isMainConv = existingCard.allConvs.length === 0;
          built.resting = isRestingItem(built);
          built.mainIdle = isMainIdle(built);
          existingCard.allConvs.push(built);
          presentKeys[scObj.sessionKey] = true;
        }
        existingCard.mainConv = existingCard.allConvs.length > 0 ? existingCard.allConvs[0] : null;
        existingCard.peerConvs = existingCard.allConvs.slice(1);
      } else {
        var newConvs = [];
        for (var nci = 0; nci < snapConvs.length; nci++) {
          var nc = buildConvFromSnap(snapConvs[nci], snapCard.cardId, snapCard.cardName, newConvs.length === 0);
          if (isClosedZeroTurnNoiseConv(nc)) continue;
          nc.isMainConv = newConvs.length === 0;
          nc.resting = isRestingItem(nc);
          nc.mainIdle = isMainIdle(nc);
          newConvs.push(nc);
        }
        var rawT24s = Object.prototype.hasOwnProperty.call(turns24hByCard, snapCard.cardId)
          ? turns24hByCard[snapCard.cardId]
          : null;
        var cardRtsNew = roundtables.filter(function (rt) {
          return rt.cardId === snapCard.cardId;
        });
        var scoreCardNew =
          p.score && Array.isArray(p.score.cards)
            ? p.score.cards.find(function (sc) { return sc && sc.id === snapCard.cardId; })
            : null;
        var created = {
          groupKey: "card:" + snapCard.cardId,
          cardId: snapCard.cardId,
          isCardless: false,
          cardName: String(snapCard.cardName || snapCard.cardId),
          order: typeof snapCard.order === "number" ? snapCard.order : cards.length,
          turns24h: typeof rawT24s === "number" && Number.isFinite(rawT24s) ? rawT24s : null,
          weight: 0.4,
          runningCount: 0,
          queuedCount: 0,
          attentionCount: 0,
          finishedCount: 0,
          totalCount: 0,
          mainConv: newConvs.length > 0 ? newConvs[0] : null,
          peerConvs: newConvs.slice(1),
          allConvs: newConvs,
          commanders: [],
          directWorkers: [],
          finishedTasks: [],
          roundtables: cardRtsNew,
        };
        if (snapCard.has_map || (scoreCardNew && scoreCardNew.has_map)) {
          created.has_map = true;
          var revNew =
            typeof snapCard.map_revision === "number"
              ? snapCard.map_revision
              : scoreCardNew && typeof scoreCardNew.map_revision === "number"
              ? scoreCardNew.map_revision
              : undefined;
          if (typeof revNew === "number") created.map_revision = revNew;
          var propNew =
            typeof snapCard.map_pending_proposals === "number"
              ? snapCard.map_pending_proposals
              : scoreCardNew && typeof scoreCardNew.map_pending_proposals === "number"
              ? scoreCardNew.map_pending_proposals
              : 0;
          if (propNew > 0) created.map_pending_proposals = propNew;
        }
        cards.push(created);
        cardsById[snapCard.cardId] = created;
      }
    }

    // A9: Drop completely empty cardless groups (after filtering out closed 0-turn noise),
    // keeping their finished tasks indexed for lookup.
    var keptCards = [];
    for (var kc = 0; kc < cards.length; kc++) {
      var cand = cards[kc];
      if (cand.isCardless) {
        var activeDir = filterMonitorActiveWorkers(cand.directWorkers);
        var hasContent =
          cand.peerConvs.length > 0 ||
          cand.commanders.length > 0 ||
          activeDir.length > 0 ||
          cand.roundtables.length > 0;
        if (!hasContent) {
          if (cand.finishedTasks.length > 0) {
            allExtraFinished = allExtraFinished.concat(cand.finishedTasks);
          }
          continue;
        }
      }
      keptCards.push(cand);
    }

    var orderedCards = sortMonitorCards(keptCards);

    // A5: Assign distinct neighbouring tones by stable display/sibling order per CLI!
    // First Claude hero is always terracotta (#a04740, index 0).
    var heroCliIdx = { claude: 0, codex: 0, agy: 0 };
    // Assigned in the user's card order (as in the sidebar), so a tone survives weight changes and matches across views.
    var toneCards = orderedCards;
    for (var oci = 0; oci < toneCards.length; oci++) {
      var oCard = toneCards[oci];
      var mainToneIdxByCli = { claude: 0, codex: 0, agy: 0 };
      if (oCard.mainConv) {
        var hCli = normalizeCli(oCard.mainConv.cli);
        var hIdx = heroCliIdx[hCli] % 3;
        heroCliIdx[hCli] += 1;
        oCard.mainConv.tone = resolveBranchTone(hCli, oCard.mainConv.sessionKey, hIdx);
        mainToneIdxByCli[hCli] = (hIdx + 1) % 3;
      }
      // Peer convs get distinct sibling tones per CLI (offset from hero if same CLI)
      var peerCliIdx = {
        claude: mainToneIdxByCli.claude,
        codex: mainToneIdxByCli.codex,
        agy: mainToneIdxByCli.agy,
      };
      for (var pci = 0; pci < oCard.peerConvs.length; pci++) {
        var pc = oCard.peerConvs[pci];
        var pCli = normalizeCli(pc.cli);
        var pIdx = peerCliIdx[pCli] % 3;
        peerCliIdx[pCli] += 1;
        pc.tone = resolveBranchTone(pCli, pc.sessionKey, pIdx);
      }
      // Sibling commanders get distinct tones per CLI; workers inherit their commander's tone!
      assignSiblingTaskTones(oCard.commanders);
      assignSiblingTaskTones(oCard.directWorkers);
    }

    var attentionRows = Array.isArray(p.attentionRows)
      ? p.attentionRows.map(function (r) {
          return normalizeTaskNode(r, {
            cardId: r.cardId || null,
            cardName: r.cardName || "",
            heatIndex: heatIndex,
            nowMs: nowMs,
          });
        })
      : [];

    var itemIndex = {};
    function indexTask(t) {
      if (!t) return;
      itemIndex[t.itemId] = t;
      for (var i = 0; i < t.children.length; i++) indexTask(t.children[i]);
    }
    for (var ci = 0; ci < orderedCards.length; ci++) {
      var cd = orderedCards[ci];
      for (var k = 0; k < cd.allConvs.length; k++) itemIndex[cd.allConvs[k].itemId] = cd.allConvs[k];
      for (var cm = 0; cm < cd.commanders.length; cm++) indexTask(cd.commanders[cm]);
      for (var dw = 0; dw < cd.directWorkers.length; dw++) indexTask(cd.directWorkers[dw]);
      for (var fn = 0; fn < cd.finishedTasks.length; fn++) indexTask(cd.finishedTasks[fn]);
    }
    for (var ef = 0; ef < allExtraFinished.length; ef++) {
      indexTask(allExtraFinished[ef]);
    }
    if (p.timeline && Array.isArray(p.timeline.lanes)) {
      for (var tli = 0; tli < p.timeline.lanes.length; tli++) {
        var tlLane = p.timeline.lanes[tli];
        if (!tlLane || !Array.isArray(tlLane.rows)) continue;
        for (var tlr = 0; tlr < tlLane.rows.length; tlr++) {
          var tRow = tlLane.rows[tlr];
          if (!tRow) continue;
          if (tRow.rowKind === "conversation" && tRow.sessionKey) {
            var cKeyId = "conv:" + tRow.sessionKey;
            if (!itemIndex[cKeyId]) {
              var cCli = normalizeCli(tRow.cli);
              itemIndex[cKeyId] = {
                kind: "conversation",
                itemKind: "conversation",
                itemId: cKeyId,
                nodeKey: "session:" + tRow.sessionKey,
                sessionKey: tRow.sessionKey,
                cardId: tlLane.cardId || "",
                cardName: tlLane.cardName || "",
                cli: cCli,
                cliLabel: cliLabel(cCli),
                title: String(tRow.title || tRow.sessionKey),
                status: String(tRow.status || "idle"),
                statusLabel: String(tRow.statusLabel || "空闲"),
                isClosed: tRow.status === "closed" || tRow.isClosed === true || tRow.statusLabel === "已关闭",
                isRunning: tRow.status === "running" || tRow.status === "working",
                isUnread: Boolean(tRow.isUnread),
                elapsedText: String(tRow.durationText || ""),
                totalDisplay: String(tRow.ownTotalDisplay || ""),
                tooltip: String(tRow.tooltip || tRow.title || ""),
              };
            }
          } else if (tRow.taskId) {
            var tKeyId = "task:" + tRow.taskId;
            if (!itemIndex[tKeyId]) {
              var tCli = normalizeCli(tRow.cli);
              var tStatus = String(tRow.status || tRow.visualKind || "completed");
              itemIndex[tKeyId] = {
                kind: "task",
                itemKind: "task",
                itemId: tKeyId,
                nodeKey: "task:" + tRow.taskId,
                taskId: tRow.taskId,
                workId: String(tRow.workId || ""),
                cardId: tlLane.cardId || "",
                cardName: tlLane.cardName || "",
                cli: tCli,
                cliLabel: cliLabel(tCli),
                title: String(tRow.title || tRow.taskId),
                shortTitle: tRow.parentTitle
                  ? shortenTitle(tRow.title, tRow.parentTitle)
                  : String(tRow.title || tRow.taskId),
                status: tStatus,
                statusLabel: String(tRow.statusLabel || (isActiveTaskStatus(tStatus) ? "运行中" : "已完成")),
                isActive: isActiveTaskStatus(tStatus),
                isFinished: isFinishedTaskStatus(tStatus),
                isUnread: false,
                isCommander: tRow.role === "commander",
                role: tRow.role || "worker",
                elapsedText: String(tRow.durationText || ""),
                totalDisplay: String(tRow.ownTotalDisplay || ""),
                tooltip: String(tRow.tooltip || tRow.title || ""),
                children: [],
              };
            }
          }
        }
      }
    }

    var bdConvKeys = {};
    var bdTaskIds = {};
    var runningBreakdown = {
      conversations: 0,
      commanders: 0,
      workers: 0,
      roundtables: 0,
      overdue: 0,
    };
    function countTaskBreakdown(t) {
      if (!t || !t.taskId || bdTaskIds[t.taskId]) return;
      bdTaskIds[t.taskId] = true;
      if (t.status === "running") {
        if (t.isCommander) runningBreakdown.commanders += 1;
        else runningBreakdown.workers += 1;
      }
      if (t.isActive && t.isOverdue) {
        runningBreakdown.overdue += 1;
      }
      var kids = Array.isArray(t.children) ? t.children : [];
      for (var k = 0; k < kids.length; k++) countTaskBreakdown(kids[k]);
    }
    for (var bi = 0; bi < orderedCards.length; bi++) {
      var bCard = orderedCards[bi];
      for (var bci = 0; bci < bCard.allConvs.length; bci++) {
        var bcv = bCard.allConvs[bci];
        var bKey = bcv.sessionKey || bcv.itemId;
        if (bKey && !bdConvKeys[bKey]) {
          bdConvKeys[bKey] = true;
          if (bcv.isRunning) runningBreakdown.conversations += 1;
        }
      }
      for (var bcm = 0; bcm < bCard.commanders.length; bcm++) {
        countTaskBreakdown(bCard.commanders[bcm]);
      }
      for (var bdw = 0; bdw < bCard.directWorkers.length; bdw++) {
        countTaskBreakdown(bCard.directWorkers[bdw]);
      }
    }
    for (var bri = 0; bri < roundtables.length; bri++) {
      if (!roundtables[bri].isTerminal) runningBreakdown.roundtables += 1;
    }

    var finishedParents = new Map();
    if (p.finishedExpanded && p.score && Array.isArray(p.score.tasks)) {
      p.score.tasks.forEach(function (t) {
        if (t.parent || t.owner) finishedParents.set(t.id, t.parent || t.owner);
      });
    }
    return {
      surface: "monitor",
      finishedParents: finishedParents,
      version: Number(p.version || 0),
      nowMs: nowMs,
      paused: Boolean(p.paused),
      totalTaskCount: Number(p.totalTaskCount || 0),
      attentionCount: Number(p.attentionCount || 0),
      attentionRows: attentionRows,
      runningCount: Number(p.runningCount || 0),
      queuedCount: Number(p.queuedCount || 0),
      runningBreakdown: runningBreakdown,
      finishedCount: Number(p.finishedCount || 0),
      finishedFailedCount: Number(p.finishedFailedCount || 0),
      finishedUnreadCount: 0,
      finishedExpanded: Boolean(p.finishedExpanded),
      compact: Boolean(p.compact),
      locateTaskId: p.locateTaskId || null,
      timelineWindowHours: p.timelineWindowHours || 6,
      timelineStyle: p.timelineStyle || "color",
      timelineUnit: p.timelineUnit || "wpm",
      timeline: p.timeline || null,
      quota: p.quota || null,
      roundtables: roundtables,
      roundtablesCollapsed: Boolean(p.roundtablesCollapsed),
      roundtablesSummaryText: String(p.roundtablesSummaryText || ""),
      roundtableUi: p.roundtableUi || { expandedIds: [], tabs: {}, selectedParticipants: {} },
      cards: orderedCards,
      itemIndex: itemIndex,
      roster: Array.isArray(p.roster) ? p.roster : [],
      roundtableSessionOptions: Array.isArray(p.roundtableSessionOptions)
        ? p.roundtableSessionOptions
        : [],
      supportsDelegation: p.supportsDelegation !== false,
      recentHandoffs: Array.isArray(p.recentHandoffs) ? p.recentHandoffs : [],
      stagedByTarget: stagedByTarget,
      receiptsByTarget: receiptsByTarget,
    };
  }

  function normalizeSidebarConvNode(conv, cardId, cardName, isMain, heatIndex, stagedByTarget, receiptsByTarget) {
    var row = conv.memberRow || {};
    var sKey = conv.sessionKey || null;
    var termId = row.termId || null;
    var itemId = sKey ? "conv:" + sKey : "term:" + String(termId || row.memberKey || "");
    var cli = normalizeCli(row.cli);
    var tone = resolveBranchTone(cli, sKey || termId || row.label || cardId);
    var activeTasks = (Array.isArray(conv.activeTaskTree) ? conv.activeTaskTree : []).map(function (t) {
      return normalizeTaskNode(t, {
        cardId: cardId,
        cardName: cardName,
        parentTitle: row.label || "",
        heatIndex: heatIndex,
      });
    });
    var finishedTasks = (Array.isArray(conv.finishedTaskTree) ? conv.finishedTaskTree : []).map(function (t) {
      return normalizeTaskNode(t, {
        cardId: cardId,
        cardName: cardName,
        parentTitle: row.label || "",
        heatIndex: heatIndex,
        inFinishedFold: true,
      });
    });
    var isRunning =
      row.statusKind === "running" || row.statusKind === "waiting_for_approval";
    var isClosed = row.statusKind === "closed";
    var hSess = sKey && heatIndex.bySession ? heatIndex.bySession[sKey] : null;
    var targetKey = sKey || (termId ? "term:" + termId : "");

    var obj = {
      kind: "conversation",
      itemKind: "conversation",
      itemId: itemId,
      nodeKey: String(conv.nodeKey || itemId),
      memberKey: String(row.memberKey || itemId),
      rowType: row.rowType || "session",
      sessionKey: sKey,
      termId: termId,
      cardId: cardId,
      cardName: cardName,
      cli: cli,
      cliLabel: cliLabel(cli),
      title: String(row.label || sKey || termId || ""),
      note: String(row.note || ""),
      turnCount:
        typeof row.turnCount === "number" && Number.isFinite(row.turnCount)
          ? row.turnCount
          : null,
      turnCountText: String(row.turnCountText || ""),
      status: String(row.statusKind || "idle"),
      statusLabel: String(row.statusText || ""),
      statusDetail: String(row.statusDetail || ""),
      statusTone: String(row.statusTone || "muted"),
      isMainConv: isMain,
      isClosed: isClosed,
      isRunning: isRunning,
      isUnread: Boolean(row.showBlueDot),
      isSelected: Boolean(row.isSelected),
      isPendingReopen: Boolean(row.isPendingReopen),
      canSend: Boolean(row.canSend),
      canReopen: Boolean(row.canReopen),
      canLocate: Boolean(row.canLocate),
      canOpenTerminal: Boolean(row.canOpenTerminal),
      quickSend: row.quickSend || null,
      reopenNotices: Array.isArray(row.reopenNotices) ? row.reopenNotices : [],
      latestPromptPreview: String(row.latestPromptPreview || ""),
      latestPromptFull: String(row.latestPromptFull || ""),
      promptAgeText: String(row.promptAgeText || ""),
      distinctShortId: row.distinctShortId || null,
      tooltip: String(row.hoverTooltip || row.label || ""),
      isExpanded: conv.isExpanded !== false,
      activeTasks: activeTasks,
      finishedTasks: finishedTasks,
      finishedCount: Number(conv.finishedCount || finishedTasks.length),
      finishedFailedCount: Number(conv.finishedFailedCount || 0),
      finishedUnreadCount: 0,
      finishedNodeKey: String(conv.finishedNodeKey || ""),
      finishedExpanded: Boolean(conv.finishedExpanded),
      finishedShowBubbledUnread: false,
      buckets: (hSess && hSess.buckets) || [],
      bucketStepSec: (hSess && hSess.bucketStepSec) || 300,
      stagedBatch: (targetKey && stagedByTarget[targetKey]) || null,
      receiptBatch: (targetKey && receiptsByTarget[targetKey]) || null,
      tone: tone,
      depth: 0,
      resting: false,
      mainIdle: false,
    };
    obj.resting = isRestingItem(obj);
    obj.mainIdle = isMainIdle(obj);
    return obj;
  }

  function normalizeSidebarPayload(payload) {
    var p = payload || {};
    var vm = p.viewModel || {};
    var heatIndex = { byTask: {}, bySession: {} };
    var stagedByTarget = {};
    var receiptsByTarget = {};
    var rawCards = Array.isArray(vm.cards) ? vm.cards : [];
    for (var bci = 0; bci < rawCards.length; bci++) {
      var pbs = Array.isArray(rawCards[bci].pendingBatches) ? rawCards[bci].pendingBatches : [];
      for (var pbi = 0; pbi < pbs.length; pbi++) {
        var b = pbs[pbi];
        if (!b || !b.targetKey) continue;
        if (b.status === "staged") {
          stagedByTarget[b.targetKey] = b;
        } else {
          receiptsByTarget[b.targetKey] = b;
        }
      }
    }

    var allRoundtables = (Array.isArray(p.roundtables) ? p.roundtables : []).map(function (rt) {
      return Object.assign({}, rt, {
        costSummaryText: formatCompactCostText(rt.costSummaryText),
      });
    });
    var itemIndex = {};
    function indexTask(t) {
      if (!t) return;
      itemIndex[t.itemId] = t;
      for (var i = 0; i < t.children.length; i++) indexTask(t.children[i]);
    }

    // Rule 3: Sidebar order NEVER changes by itself (strictly preserves vm.cards order).
    // A5: Assign distinct neighbouring tones by stable sibling order per CLI.
    var sbHeroCliIdx = { claude: 0, codex: 0, agy: 0 };
    var cards = rawCards.map(function (c) {
      var cardPeerCliIdx = { claude: 0, codex: 0, agy: 0 };
      var convs = (Array.isArray(c.conversationNodes) ? c.conversationNodes : []).map(function (cn, idx) {
        var obj = normalizeSidebarConvNode(
          cn,
          c.cardId,
          c.name,
          idx === 0,
          heatIndex,
          stagedByTarget,
          receiptsByTarget
        );
        obj.finishedCount = Math.max(obj.finishedTasks.length, Number(cn.finishedCount || 0));
        var cCli = normalizeCli(obj.cli);
        if (idx === 0) {
          var hIdx = sbHeroCliIdx[cCli] % 3;
          sbHeroCliIdx[cCli] += 1;
          obj.tone = resolveBranchTone(cCli, obj.itemId, hIdx);
          cardPeerCliIdx[cCli] = (hIdx + 1) % 3;
        } else {
          var pIdx = cardPeerCliIdx[cCli] % 3;
          cardPeerCliIdx[cCli] += 1;
          obj.tone = resolveBranchTone(cCli, obj.itemId, pIdx);
        }
        assignSiblingTaskTones(obj.activeTasks);
        itemIndex[obj.itemId] = obj;
        for (var a = 0; a < obj.activeTasks.length; a++) indexTask(obj.activeTasks[a]);
        for (var f = 0; f < obj.finishedTasks.length; f++) indexTask(obj.finishedTasks[f]);
        return obj;
      });
      var rawDirectActive = (Array.isArray(c.cardDirectActiveTree) ? c.cardDirectActiveTree : []).map(function (t) {
        var nt = normalizeTaskNode(t, { cardId: c.cardId, cardName: c.name, parentTitle: "", heatIndex: heatIndex });
        indexTask(nt);
        return nt;
      });
      var rawDirectFinished = (Array.isArray(c.cardDirectFinishedTree) ? c.cardDirectFinishedTree : []).map(function (t) {
        var nt = normalizeTaskNode(t, { cardId: c.cardId, cardName: c.name, parentTitle: "", heatIndex: heatIndex, inFinishedFold: true });
        indexTask(nt);
        return nt;
      });
      var directActive = rawDirectActive;
      var directFinished = rawDirectFinished;
      assignSiblingTaskTones(directActive);
      var cardRts = allRoundtables.filter(function (rt) {
        return rt.cardId === c.cardId;
      });
      var sbScoreMatch =
        c.cardId && p.score && Array.isArray(p.score.cards)
          ? p.score.cards.find(function (sc) { return sc && sc.id === c.cardId; })
          : null;
      var sbCardObj = {
        cardId: c.cardId,
        cardName: c.name,
        note: String(c.note || ""),
        order: Number(c.order || 0),
        collapsed: Boolean(c.collapsed),
        collapsedSummary: String(c.collapsedSummary || ""),
        hasUnreadTasks: false,
        unreadTaskCount: 0,
        defaultCwd: String(c.defaultCwd || ""),
        conversations: convs,
        cardDirectActive: directActive,
        cardDirectFinished: directFinished,
        cardDirectFinishedCount: Math.max(directFinished.length, Number(c.cardDirectFinishedCount || 0)),
        cardDirectFinishedFailedCount: Number(c.cardDirectFinishedFailedCount || 0),
        cardDirectFinishedNodeKey: String(c.cardDirectFinishedNodeKey || ""),
        cardDirectFinishedExpanded: Boolean(c.cardDirectFinishedExpanded),
        cardDirectFinishedShowBubbledUnread: false,
        pendingBatches: Array.isArray(c.pendingBatches) ? c.pendingBatches : [],
        recentHandoffs: Array.isArray(c.recentHandoffs) ? c.recentHandoffs : [],
        roundtables: cardRts,
      };
      if (c.has_map || (sbScoreMatch && sbScoreMatch.has_map)) {
        sbCardObj.has_map = true;
        var sbRev =
          typeof c.map_revision === "number"
            ? c.map_revision
            : sbScoreMatch && typeof sbScoreMatch.map_revision === "number"
            ? sbScoreMatch.map_revision
            : undefined;
        if (typeof sbRev === "number") sbCardObj.map_revision = sbRev;
        var sbProp =
          typeof c.map_pending_proposals === "number"
            ? c.map_pending_proposals
            : sbScoreMatch && typeof sbScoreMatch.map_pending_proposals === "number"
            ? sbScoreMatch.map_pending_proposals
            : 0;
        if (sbProp > 0) sbCardObj.map_pending_proposals = sbProp;
      }
      return sbCardObj;
    });

    var ungroupedConvs = (Array.isArray(vm.ungroupedConversations) ? vm.ungroupedConversations : []).map(function (cn) {
      var obj = normalizeSidebarConvNode(cn, "", "未归属", false, heatIndex, stagedByTarget, receiptsByTarget);
      itemIndex[obj.itemId] = obj;
      for (var a = 0; a < obj.activeTasks.length; a++) indexTask(obj.activeTasks[a]);
      for (var f = 0; f < obj.finishedTasks.length; f++) indexTask(obj.finishedTasks[f]);
      return obj;
    });
    var ungroupedDirectActive = (Array.isArray(vm.ungroupedDirectActiveTree) ? vm.ungroupedDirectActiveTree : []).map(function (t) {
      var nt = normalizeTaskNode(t, { cardId: "", cardName: "未归属", parentTitle: "", heatIndex: heatIndex });
      indexTask(nt);
      return nt;
    });
    var ungroupedDirectFinished = (Array.isArray(vm.ungroupedDirectFinishedTree) ? vm.ungroupedDirectFinishedTree : []).map(function (t) {
      var nt = normalizeTaskNode(t, { cardId: "", cardName: "未归属", parentTitle: "", heatIndex: heatIndex, inFinishedFold: true });
      indexTask(nt);
      return nt;
    });
    var ownerUnverifiedActive = (Array.isArray(vm.ownerUnverifiedActiveTree) ? vm.ownerUnverifiedActiveTree : []).map(function (t) {
      var nt = normalizeTaskNode(t, { cardId: "", cardName: "归属待核对", parentTitle: "", heatIndex: heatIndex });
      indexTask(nt);
      return nt;
    });
    var ownerUnverifiedFinished = (Array.isArray(vm.ownerUnverifiedFinishedTree) ? vm.ownerUnverifiedFinishedTree : []).map(function (t) {
      var nt = normalizeTaskNode(t, { cardId: "", cardName: "归属待核对", parentTitle: "", heatIndex: heatIndex, inFinishedFold: true });
      indexTask(nt);
      return nt;
    });

    var ungroupedRts = allRoundtables.filter(function (rt) {
      return !rt.cardId;
    });

    return {
      surface: "sidebar",
      version: Number(p.version || 0),
      nowMs: typeof p.nowMs === "number" && Number.isFinite(p.nowMs) ? p.nowMs : Date.now(),
      paused: Boolean(vm.paused),
      activeTargetKey: vm.activeTargetKey || null,
      restartBannerText: String(p.restartBannerText || ""),
      readiness: p.readiness || null,
      installedClis: p.installedClis || null,
      launchClis: Array.isArray(p.launchClis) ? p.launchClis : ["claude", "codex", "agy"],
      supportsDelegation: p.supportsDelegation !== false,
      cards: cards,
      ungrouped: {
        hasTasks: Boolean(vm.hasUngroupedTasks),
        conversations: ungroupedConvs,
        directActive: ungroupedDirectActive,
        directFinished: ungroupedDirectFinished,
        finishedCount: Number(vm.ungroupedFinishedCount || 0),
        finishedFailedCount: Number(vm.ungroupedFinishedFailedCount || 0),
        finishedNodeKey: String(vm.ungroupedFinishedNodeKey || ""),
        finishedExpanded: Boolean(vm.ungroupedFinishedExpanded),
        finishedShowBubbledUnread: false,
        roundtables: ungroupedRts,
      },
      ownerUnverified: {
        hasTasks: Boolean(vm.hasOwnerUnverifiedTasks),
        active: ownerUnverifiedActive,
        finished: ownerUnverifiedFinished,
        finishedCount: Number(vm.ownerUnverifiedFinishedCount || 0),
        finishedNodeKey: String(vm.ownerUnverifiedFinishedNodeKey || ""),
        finishedExpanded: Boolean(vm.ownerUnverifiedFinishedExpanded),
      },
      openDelegateForm: p.openDelegateForm || null,
      delegateRoster: Array.isArray(p.delegateRoster) ? p.delegateRoster : [],
      delegateResumeOptions: Array.isArray(p.delegateResumeOptions) ? p.delegateResumeOptions : [],
      roundtableSessionOptions: Array.isArray(p.roundtableSessionOptions)
        ? p.roundtableSessionOptions
        : [],
      rosterUnavailable: Boolean(p.rosterUnavailable),
      openFollowUp: p.openFollowUp || null,
      openSendToTask: p.openSendToTask || null,
      openQuickSendPicker: p.openQuickSendPicker || null,
      quickSendPickerTargets: Array.isArray(p.quickSendPickerTargets) ? p.quickSendPickerTargets : [],
      quickSendFeedback: p.quickSendFeedback || null,
      roundtableUi: p.roundtableUi || { groupExpanded: {}, expandedIds: [], tabs: {}, selectedParticipants: {} },
      itemIndex: itemIndex,
      stagedByTarget: stagedByTarget,
      receiptsByTarget: receiptsByTarget,
    };
  }

  function normalizePayload(surface, payload) {
    return surface === "sidebar"
      ? normalizeSidebarPayload(payload)
      : normalizeMonitorPayload(payload);
  }

  // ==================== LoA Remote Core (Contract v1, UMD, Zero DOM) ====================

  var HOLD_REASON_TEXT = {
    running: "当前正在生成回复，可点“本轮结束后发送”排队",
    approval_pending: "终端正在等待你确认操作，先到终端处理后再回复",
    input_unknown: "暂时无法确认终端输入框状态，请稍后再试",
    newer_submission: "终端里刚发了新问题，请先查看最新内容再回复",
    epoch_changed: "对话记录已回退或整理，请刷新确认后再回复",
    binding_changed: "这个会话已切到新的终端，请刷新后再试",
    terminal_not_eligible: "这个会话是旧方式打开的，重新打开后就能在这里回复",
    window_offline: "这个会话所在的窗口已关闭，重新打开后就能在这里回复",
    staged_context_pending: "有待附上的上下文，请先选择是否一起发送",
    previous_unresolved: "上一条回复结果还没确认，请先核对后再发新回复",
    unsupported_text: "内容不能包含控制字符，也不能以 !、#、@ 开头",
    task_round_ended: "这一轮后台任务已经结束，无法再向本轮发消息",
    native_unavailable: "这个会话当前暂时无法在这里回复，重新打开后再试",
    paused: "已暂停接管，恢复后才能在这里回复",
  };

  var RECEIPT_REASON_TEXT = Object.assign({}, HOLD_REASON_TEXT, {
    too_late: "已经发出，来不及取消",
    id_reused: "这条回复已提交过，请重新发送",
    unauthorized: "身份校验未通过，请重新打开页面后再试",
    crashed: "发送过程意外中断",
    no_submit_seen: "未收到终端确认",
    local_input: "检测到终端里同时有输入",
    timeout: "等待确认超时",
    user_cancelled: "已取消",
    open_failed: "电脑没能打开这个对话，请到电脑上看提示",
    expired: "等待已超时",
    command_no_output: "命令已送达终端，没有返回结果",
    command_pc_only: "该命令需要在电脑上操作",
  });

  // ---- Built-in Per-CLI Slash Command Tables (parity with extension/src/remote/slashCommands.ts) ----

  var SLASH_BUILTINS_BY_CLI = {
    claude: [
      { name: "/compact", description: "压缩对话上下文（可附保留重点）", kind: "ok", source: "builtin", args_hint: "[保留重点]" },
      { name: "/usage", description: "查看套餐额度与用量", kind: "ok", source: "builtin", local_action: "quota" },
      { name: "/context", description: "查看当前上下文窗口占用", kind: "ok", source: "builtin" },
      { name: "/cost", description: "查看当前会话 token 与费用", kind: "ok", source: "builtin" },
      { name: "/status", description: "查看版本、模型与连接状态", kind: "ok", source: "builtin" },
      { name: "/stats", description: "查看近期使用统计", kind: "ok", source: "builtin" },
      { name: "/recap", description: "生成当前对话简短回顾", kind: "ok", source: "builtin" },
      { name: "/doctor", description: "检查运行环境与配置状态", kind: "ok", source: "builtin" },
      { name: "/review", description: "审查当前代码变更", kind: "ok", source: "builtin" },
      { name: "/security-review", description: "审查当前分支安全风险", kind: "ok", source: "builtin" },
      { name: "/insights", description: "生成近期会话洞察报告", kind: "ok", source: "builtin" },
      { name: "/init", description: "初始化项目 CLAUDE.md", kind: "ok", source: "builtin" },
      { name: "/fast", description: "切换快速输出模式", kind: "ok", source: "builtin" },
      { name: "/plan", description: "进入或切换规划模式", kind: "ok", source: "builtin", args_hint: "[任务说明]" },
      { name: "/export", description: "导出当前对话记录", kind: "ok", source: "builtin" },
      { name: "/clear", description: "清空当前对话上下文", kind: "confirm", source: "builtin" },
      { name: "/rename", description: "重命名当前会话", kind: "args", source: "builtin", args_hint: "<新名称>" },
      { name: "/model", description: "切换模型（需指定模型名）", kind: "args", source: "builtin", args_hint: "<模型名>" },
      { name: "/effort", description: "设置推理深度（low/medium/high/max）", kind: "args", source: "builtin", args_hint: "<档位>" },
      { name: "/btw", description: "临时侧问一句（不占主上下文）", kind: "args", source: "builtin", args_hint: "<问题>" },
      { name: "/resume", description: "需要在电脑上操作", kind: "pc_only", source: "builtin" },
      { name: "/rewind", description: "需要在电脑上操作", kind: "pc_only", source: "builtin" },
      { name: "/memory", description: "需要在电脑上操作", kind: "pc_only", source: "builtin" },
      { name: "/config", description: "需要在电脑上操作", kind: "pc_only", source: "builtin" },
      { name: "/permissions", description: "需要在电脑上操作", kind: "pc_only", source: "builtin" },
      { name: "/mcp", description: "需要在电脑上操作", kind: "pc_only", source: "builtin" },
      { name: "/hooks", description: "需要在电脑上操作", kind: "pc_only", source: "builtin" },
      { name: "/agents", description: "需要在电脑上操作", kind: "pc_only", source: "builtin" },
      { name: "/tasks", description: "需要在电脑上操作", kind: "pc_only", source: "builtin" },
      { name: "/add-dir", description: "需要在电脑上操作", kind: "pc_only", source: "builtin" },
      { name: "/ide", description: "需要在电脑上操作", kind: "pc_only", source: "builtin" },
      { name: "/vim", description: "需要在电脑上操作", kind: "pc_only", source: "builtin" },
      { name: "/terminal-setup", description: "需要在电脑上操作", kind: "pc_only", source: "builtin" },
      { name: "/install-github-app", description: "需要在电脑上操作", kind: "pc_only", source: "builtin" },
      { name: "/login", description: "需要在电脑上操作", kind: "pc_only", source: "builtin" },
      { name: "/logout", description: "需要在电脑上操作", kind: "pc_only", source: "builtin" },
      { name: "/copy", description: "需要在电脑上操作", kind: "pc_only", source: "builtin" },
      { name: "/help", description: "需要在电脑上操作", kind: "pc_only", source: "builtin" },
      { name: "/exit", description: "需要在电脑上操作", kind: "pc_only", source: "builtin" },
      { name: "/quit", description: "需要在电脑上操作", kind: "pc_only", source: "builtin" },
    ],
    codex: [
      { name: "/compact", description: "压缩对话上下文以释放空间", kind: "ok", source: "builtin" },
      { name: "/usage", description: "查看套餐额度与用量", kind: "ok", source: "builtin", local_action: "quota" },
      { name: "/status", description: "查看当前会话模型与上下文状态", kind: "ok", source: "builtin" },
      { name: "/diff", description: "查看当前工作区 Git 变更", kind: "ok", source: "builtin" },
      { name: "/review", description: "审查当前代码变更", kind: "ok", source: "builtin" },
      { name: "/init", description: "初始化项目 AGENTS.md", kind: "ok", source: "builtin" },
      { name: "/new", description: "开启全新会话", kind: "confirm", source: "builtin" },
      { name: "/clear", description: "清空当前对话上下文", kind: "confirm", source: "builtin" },
      { name: "/undo", description: "撤销上一轮文件变更", kind: "confirm", source: "builtin" },
      { name: "/model", description: "切换模型（需指定模型名）", kind: "args", source: "builtin", args_hint: "<模型名>" },
      { name: "/mention", description: "引用指定文件", kind: "args", source: "builtin", args_hint: "<文件路径>" },
      { name: "/resume", description: "需要在电脑上操作", kind: "pc_only", source: "builtin" },
      { name: "/fork", description: "需要在电脑上操作", kind: "pc_only", source: "builtin" },
      { name: "/approvals", description: "需要在电脑上操作", kind: "pc_only", source: "builtin" },
      { name: "/permissions", description: "需要在电脑上操作", kind: "pc_only", source: "builtin" },
      { name: "/mcp", description: "需要在电脑上操作", kind: "pc_only", source: "builtin" },
      { name: "/personality", description: "需要在电脑上操作", kind: "pc_only", source: "builtin" },
      { name: "/ps", description: "需要在电脑上操作", kind: "pc_only", source: "builtin" },
      { name: "/copy", description: "需要在电脑上操作", kind: "pc_only", source: "builtin" },
      { name: "/logout", description: "需要在电脑上操作", kind: "pc_only", source: "builtin" },
      { name: "/exit", description: "需要在电脑上操作", kind: "pc_only", source: "builtin" },
      { name: "/quit", description: "需要在电脑上操作", kind: "pc_only", source: "builtin" },
    ],
    agy: [
      { name: "/compact", description: "压缩当前对话上下文", kind: "ok", source: "builtin" },
      { name: "/usage", description: "查看套餐额度与用量", kind: "ok", source: "builtin", local_action: "quota" },
      { name: "/plan", description: "先做分步规划再执行", kind: "ok", source: "builtin", args_hint: "[任务说明]" },
      { name: "/boost", description: "开启深度推理与严格验证", kind: "ok", source: "builtin", args_hint: "[任务说明]" },
      { name: "/grill-me", description: "交互式追问以对齐方案", kind: "ok", source: "builtin" },
      { name: "/learn", description: "将本轮经验沉淀为长期规则", kind: "ok", source: "builtin" },
      { name: "/browser", description: "调用浏览器检索或操作网页", kind: "ok", source: "builtin", args_hint: "[网址或问题]" },
      { name: "/goal", description: "开启长时自主目标执行", kind: "args", source: "builtin", args_hint: "<目标说明>" },
      { name: "/schedule", description: "设置定时提醒或周期任务", kind: "args", source: "builtin", args_hint: "<时间与内容>" },
      { name: "/teamwork", description: "启动多代理协作执行", kind: "args", source: "builtin", args_hint: "<任务说明>" },
      { name: "/clear", description: "清空当前对话历史", kind: "confirm", source: "builtin" },
      { name: "/new", description: "开启全新会话", kind: "confirm", source: "builtin" },
      { name: "/model", description: "需要在电脑上操作", kind: "pc_only", source: "builtin" },
      { name: "/resume", description: "需要在电脑上操作", kind: "pc_only", source: "builtin" },
      { name: "/settings", description: "需要在电脑上操作", kind: "pc_only", source: "builtin" },
      { name: "/mcp", description: "需要在电脑上操作", kind: "pc_only", source: "builtin" },
      { name: "/login", description: "需要在电脑上操作", kind: "pc_only", source: "builtin" },
      { name: "/logout", description: "需要在电脑上操作", kind: "pc_only", source: "builtin" },
      { name: "/help", description: "需要在电脑上操作", kind: "pc_only", source: "builtin" },
      { name: "/exit", description: "需要在电脑上操作", kind: "pc_only", source: "builtin" },
      { name: "/quit", description: "需要在电脑上操作", kind: "pc_only", source: "builtin" },
    ],
  };

  function getBuiltinSlashCommands(cli) {
    var norm = normalizeCli(cli);
    return (SLASH_BUILTINS_BY_CLI[norm] || SLASH_BUILTINS_BY_CLI.claude).slice();
  }

  function classifySlashCommand(cli, text, extraList) {
    var trimmed = String(text == null ? "" : text).trim();
    if (trimmed.charAt(0) !== "/") {
      return { isSlash: false, commandName: null, rawArgs: "", hasArgs: false, known: false, kind: "ok" };
    }
    var m = trimmed.match(/^(\/[A-Za-z0-9_.:-]+)(?:[\s]+([\s\S]*))?$/);
    if (!m) {
      return {
        isSlash: true,
        commandName: trimmed.split(/\s+/)[0].toLowerCase(),
        rawArgs: "",
        hasArgs: false,
        known: false,
        kind: "pc_only",
      };
    }
    var cmdLower = m[1].toLowerCase();
    var rawArgs = String(m[2] || "").trim();
    var builtins = getBuiltinSlashCommands(cli);
    var i;
    for (i = 0; i < builtins.length; i++) {
      if (builtins[i].name.toLowerCase() === cmdLower) {
        return {
          isSlash: true,
          commandName: builtins[i].name,
          rawArgs: rawArgs,
          hasArgs: rawArgs.length > 0,
          known: true,
          kind: builtins[i].kind,
          localAction: builtins[i].local_action || null,
          description: builtins[i].description,
        };
      }
    }
    if (Array.isArray(extraList)) {
      for (i = 0; i < extraList.length; i++) {
        if (extraList[i] && String(extraList[i].name || "").toLowerCase() === cmdLower) {
          return {
            isSlash: true,
            commandName: extraList[i].name,
            rawArgs: rawArgs,
            hasArgs: rawArgs.length > 0,
            known: true,
            kind: extraList[i].kind || "ok",
            localAction: extraList[i].local_action || null,
            description: extraList[i].description || "",
          };
        }
      }
    }
    if (cmdLower === "/exit" || cmdLower === "/quit") {
      return {
        isSlash: true,
        commandName: cmdLower,
        rawArgs: rawArgs,
        hasArgs: rawArgs.length > 0,
        known: true,
        kind: "pc_only",
        localAction: null,
        description: "需要在电脑上操作",
      };
    }
    return {
      isSlash: true,
      commandName: cmdLower,
      rawArgs: rawArgs,
      hasArgs: rawArgs.length > 0,
      known: false,
      kind: "ok",
      localAction: null,
      description: "",
    };
  }

  /** Prefix matches first, then substring matches; zero network calls. */
  function filterSlashCommands(commands, queryText) {
    var list = Array.isArray(commands) ? commands : [];
    var q = String(queryText || "").trim().toLowerCase();
    if (q.charAt(0) === "/") q = q.slice(1);
    if (!q) return list.slice();
    var prefix = [];
    var substr = [];
    for (var i = 0; i < list.length; i++) {
      var item = list[i];
      if (!item || !item.name) continue;
      var bare = String(item.name).toLowerCase().replace(/^\/+/, "");
      var desc = String(item.description || "").toLowerCase();
      if (bare.indexOf(q) === 0) {
        prefix.push(item);
      } else if (bare.indexOf(q) >= 0 || desc.indexOf(q) >= 0) {
        substr.push(item);
      }
    }
    return prefix.concat(substr);
  }

  var TURN_STATE_LABELS = {
    running: "生成中",
    waiting_approval: "待审批",
    completed: "已完成",
    interrupted: "已中断",
    failed: "失败",
    unknown: "状态未知",
  };

  function formatHoldReason(reason) {
    if (!reason) return "";
    return RECEIPT_REASON_TEXT[reason] || String(reason);
  }

  function formatTurnStateLabel(state) {
    return TURN_STATE_LABELS[state] || TURN_STATE_LABELS.unknown;
  }

  function formatMathReadable(expr) {
    var s = String(expr || "").trim();
    if (!s) return "";
    // Convert common TeX notations into clean readable math text (strictly inert).
    s = s.replace(/\\left\s*/g, "").replace(/\\right\s*/g, "");
    s = s.replace(/\\text\{([^{}]*)\}/g, "$1");
    s = s.replace(/\\mathrm\{([^{}]*)\}/g, "$1");
    s = s.replace(/\\mathbf\{([^{}]*)\}/g, "$1");
    for (var fi = 0; fi < 3; fi++) {
      s = s.replace(/\\frac\{([^{}]+)\}\{([^{}]+)\}/g, "($1)/($2)");
      s = s.replace(/\\sqrt\{([^{}]+)\}/g, "√($1)");
    }
    var symbols = [
      [/\\Sigma(?![A-Za-z])/g, "Σ"],
      [/\\Delta(?![A-Za-z])/g, "Δ"],
      [/\\Omega(?![A-Za-z])/g, "Ω"],
      [/\\Phi(?![A-Za-z])/g, "Φ"],
      [/\\Psi(?![A-Za-z])/g, "Ψ"],
      [/\\Lambda(?![A-Za-z])/g, "Λ"],
      [/\\Gamma(?![A-Za-z])/g, "Γ"],
      [/\\Theta(?![A-Za-z])/g, "Θ"],
      [/\\sigma(?![A-Za-z])/g, "σ"],
      [/\\lambda(?![A-Za-z])/g, "λ"],
      [/\\mu(?![A-Za-z])/g, "μ"],
      [/\\gamma(?![A-Za-z])/g, "γ"],
      [/\\eta(?![A-Za-z])/g, "η"],
      [/\\alpha(?![A-Za-z])/g, "α"],
      [/\\beta(?![A-Za-z])/g, "β"],
      [/\\delta(?![A-Za-z])/g, "δ"],
      [/\\theta(?![A-Za-z])/g, "θ"],
      [/\\pi(?![A-Za-z])/g, "π"],
      [/\\tau(?![A-Za-z])/g, "τ"],
      [/\\phi(?![A-Za-z])/g, "φ"],
      [/\\omega(?![A-Za-z])/g, "ω"],
      [/\\epsilon(?![A-Za-z])/g, "ε"],
      [/\\rho(?![A-Za-z])/g, "ρ"],
      [/\\top(?![A-Za-z])/g, "ᵀ"],
      [/\\sum(?![A-Za-z])/g, "∑"],
      [/\\prod(?![A-Za-z])/g, "∏"],
      [/\\int(?![A-Za-z])/g, "∫"],
      [/\\le(?![A-Za-z])|\\leq(?![A-Za-z])/g, "≤"],
      [/\\ge(?![A-Za-z])|\\geq(?![A-Za-z])/g, "≥"],
      [/\\ne(?![A-Za-z])|\\neq(?![A-Za-z])/g, "≠"],
      [/\\approx(?![A-Za-z])/g, "≈"],
      [/\\times(?![A-Za-z])/g, "×"],
      [/\\cdot(?![A-Za-z])/g, "·"],
      [/\\pm(?![A-Za-z])/g, "±"],
      [/\\infty(?![A-Za-z])/g, "∞"],
      [/\\to(?![A-Za-z])|\\rightarrow(?![A-Za-z])/g, "→"],
      [/\\min(?![A-Za-z])/g, "min"],
      [/\\max(?![A-Za-z])/g, "max"],
      [/\\\|/g, "‖"],
      [/\\[;,!:]/g, " "],
    ];
    for (var i = 0; i < symbols.length; i++) {
      s = s.replace(symbols[i][0], symbols[i][1]);
    }
    s = s.replace(/\^\{([^{}]+)\}/g, "^($1)").replace(/_\{([^{}]+)\}/g, "_$1");
    return s.replace(/\s+/g, " ").trim();
  }

  // ---- LaTeX typesetting (KaTeX, bundled locally; falls back to readable text when it is absent) ----

  var MATH_ENVS =
    "equation|align|alignat|gather|multline|eqnarray|cases|matrix|pmatrix|bmatrix|vmatrix|Vmatrix|Bmatrix|array|aligned|gathered|split";
  // Code is matched first so that nothing inside it is ever read as a formula.
  var MATH_SCAN_SRC =
    "^[ \\t>]*(`{3,}|~{3,})[^\\n]*\\n[\\s\\S]*?(?:^[ \\t>]*\\1[^\\n]*$|(?![\\s\\S]))" +
    "|(`+)(?!`)[^\\n]*?[^`\\n]\\2(?!`)" +
    "|\\\\\\$" +
    "|\\$\\$((?:(?!\\$\\$|\\n[ \\t>]*\\n)[\\s\\S])+?)\\$\\$" +
    "|\\\\\\[((?:(?!\\\\\\]|\\n[ \\t>]*\\n)[\\s\\S])+?)\\\\\\]" +
    "|\\\\\\(((?:(?!\\\\\\)|\\n[ \\t>]*\\n)[\\s\\S])+?)\\\\\\)" +
    "|\\\\begin\\{((?:" + MATH_ENVS + ")\\*?)\\}[\\s\\S]+?\\\\end\\{\\6\\}" +
    "|\\$(?![\\s$])([^$\\n]+?)\\$(?!\\$)";

  function looksLikeInlineMath(expr, nextCh) {
    if (/\s$/.test(expr) || /[0-9]/.test(nextCh)) return false;
    // "$HOME/$USER" and similar text is not a formula.
    if (/[A-Za-z_]/.test(nextCh) && !/[\\^{}]/.test(expr)) return false;
    if (/[\u3000-\u9fff\uff00-\uffef]/.test(expr) && expr.indexOf("\\") < 0) return false;
    return true;
  }

  /** Split text into plain and math parts: [{ text }] or [{ math, display, raw }]. */
  function splitMath(rawText) {
    var src = String(rawText == null ? "" : rawText);
    if (src.indexOf("$") < 0 && src.indexOf("\\") < 0) return [{ text: src }];
    var re = new RegExp(MATH_SCAN_SRC, "gm");
    var parts = [];
    var last = 0;
    var m;
    while ((m = re.exec(src)) !== null) {
      if (m[0] === "") {
        re.lastIndex++;
        continue;
      }
      var display = m[3] !== undefined || m[4] !== undefined || m[6] !== undefined;
      var expr =
        m[3] !== undefined ? m[3]
          : m[4] !== undefined ? m[4]
          : m[5] !== undefined ? m[5]
          : m[6] !== undefined ? m[0]
          : m[7];
      if (expr === undefined) continue; // code span, fence or escaped dollar
      if (m[7] !== undefined && !looksLikeInlineMath(expr, src.charAt(m.index + m[0].length))) {
        re.lastIndex = m.index + 1;
        continue;
      }
      if (!expr.trim()) continue;
      if (m.index > last) parts.push({ text: src.slice(last, m.index) });
      parts.push({ math: expr.replace(/\n[ \t]*>[ \t]?/g, "\n").trim(), display: display, raw: m[0] });
      last = m.index + m[0].length;
    }
    if (last < src.length) parts.push({ text: src.slice(last) });
    return parts;
  }

  var MATH_CACHE_MAX = 600;
  var mathCache = new Map();

  function typesetMath(expr, display) {
    var katex = typeof globalThis !== "undefined" ? globalThis.katex : null;
    if (!katex || typeof katex.renderToString !== "function" || expr.length > 6000) return null;
    var key = (display ? "D" : "I") + expr;
    if (mathCache.has(key)) return mathCache.get(key);
    var html = null;
    try {
      html = katex.renderToString(expr.replace(/\\label\{[^{}]*\}/g, ""), {
        displayMode: Boolean(display),
        output: "html",
        throwOnError: true,
        strict: false,
        trust: false,
        maxSize: 20,
        maxExpand: 300,
      });
    } catch (_e) {
      html = null; // unsupported or cut-off formula: the readable fallback is shown
    }
    if (mathCache.size >= MATH_CACHE_MAX) mathCache.delete(mathCache.keys().next().value);
    mathCache.set(key, html);
    return html;
  }

  /** Glue escaped trailing punctuation to the final KaTeX base chunk so it never wraps alone. */
  function attachTrailingPunctToTex(tex, escapedPunct) {
    if (!tex || !escapedPunct) return null;
    var lastBase = tex.lastIndexOf('<span class="katex-base"');
    if (lastBase < 0) lastBase = tex.lastIndexOf('<span class="base"');
    if (lastBase < 0 || tex.slice(-14) !== "</span></span>") return null;
    return (
      tex.slice(0, lastBase) +
      '<span class="loa-md-math-tail">' +
      tex.slice(lastBase, -14) +
      '<span class="loa-md-math-punct">' +
      escapedPunct +
      "</span></span></span></span>"
    );
  }

  /** kind: "inline" | "block" (own line in a full conversation) | "preview" (inside a compact text line) */
  function renderMathHtml(part, kind, escapedPunct) {
    var isEnv = /^\\begin\{/.test(part.math);
    var useDisplay = kind === "block" || (part.display && (kind !== "preview" || isEnv));
    var src = kind === "preview" && part.display && !isEnv ? "\\displaystyle " + part.math : part.math;
    var tex = typesetMath(src, useDisplay);
    var body = tex || escapeHtml(formatMathReadable(part.math));
    var mode = tex ? " is-tex" : "";
    if (kind === "block") return '<div class="loa-md-math-block' + mode + '" role="math">' + body + "</div>";
    if (useDisplay && kind !== "preview") {
      return '<span class="loa-md-math-block' + mode + '" role="math">' + body + "</span>";
    }
    if (escapedPunct && !useDisplay) {
      var glued = tex ? attachTrailingPunctToTex(tex, escapedPunct) : null;
      if (glued) {
        return '<span class="loa-md-math is-tex" role="math">' + glued + "</span>";
      }
      return (
        '<span class="loa-md-math-keep"><span class="loa-md-math' +
        mode +
        '" role="math">' +
        body +
        "</span>" +
        escapedPunct +
        "</span>"
      );
    }
    return '<span class="loa-md-math' + mode + (useDisplay ? " is-env" : "") + '" role="math">' + body + "</span>";
  }

  var MATH_TRAIL_PUNCT_SRC = "[，。、；：？！）》」』”’】〉〕〗.,;:?!\\)\\]]+";
  var MATH_TRAIL_PUNCT_START_RE = new RegExp("^" + MATH_TRAIL_PUNCT_SRC);
  var MATH_TOKEN_PUNCT_RE = new RegExp("\\u0001(\\d+)\\u0001(" + MATH_TRAIL_PUNCT_SRC + ")?", "g");

  /** Escaped plain text with typeset formulas; for previews that are not full Markdown. */
  function renderMathText(rawText) {
    var parts = splitMath(rawText);
    var out = [];
    for (var i = 0; i < parts.length; i++) {
      var p = parts[i];
      if (p.math === undefined) {
        out.push(escapeHtml(p.text));
        continue;
      }
      var isEnv = /^\\begin\{/.test(p.math);
      var next = parts[i + 1];
      if (!isEnv && next && next.math === undefined && next.text) {
        var pm = next.text.match(MATH_TRAIL_PUNCT_START_RE);
        if (pm) {
          out.push(renderMathHtml(p, "preview", escapeHtml(pm[0])));
          parts[i + 1] = Object.assign({}, next, { text: next.text.slice(pm[0].length) });
          continue;
        }
      }
      out.push(renderMathHtml(p, "preview"));
    }
    return out.join("");
  }

  /** One-line plain text: formulas become readable characters, without LaTeX commands. */
  function mathToPlainText(rawText) {
    return splitMath(rawText)
      .map(function (p) {
        return p.math === undefined ? p.text : formatMathReadable(p.math);
      })
      .join("");
  }

  /** Swap formulas for \u0001<index>\u0001 tokens so that Markdown rules never touch them. */
  function extractMath(rawText, store) {
    return splitMath(String(rawText == null ? "" : rawText).replace(/[\u0000\u0001]/g, ""))
      .map(function (p) {
        if (p.math === undefined) return p.text;
        store.push(p);
        return "\u0001" + (store.length - 1) + "\u0001";
      })
      .join("");
  }

  function renderInlineMarkdown(rawLine) {
    var store = [];
    return renderInlineCore(extractMath(rawLine, store), store);
  }

  function renderInlineCore(rawLine, mathStore) {
    // Strip NUL so placeholder tokens cannot be spoofed, then HTML-escape ALL raw text FIRST.
    var safe = escapeHtml(String(rawLine == null ? "" : rawLine).replace(/\u0000/g, ""));
    var tokens = [];
    function stash(html) {
      var id = "\u0000T" + tokens.length + "\u0000";
      tokens.push(html);
      return id;
    }

    // 1. Inline code spans
    safe = safe.replace(/`([^`\n]+)`/g, function (_m, inner) {
      return stash('<code class="loa-md-code">' + inner + "</code>");
    });

    // 2. Markdown images -> strictly inert text badge (NO <img>, NO remote fetch)
    safe = safe.replace(/!\[([^\]]*)\]\(([^)\s]+(?:\s+&quot;[^&]*&quot;)?)\)/g, function (_m, alt) {
      var label = alt && alt.trim() ? alt.trim() : "外部图片";
      return stash(
        '<span class="loa-md-img-blocked" title="已屏蔽远程图片">[图片: ' + label + "]</span>"
      );
    });

    // 3. Markdown links -> strictly inert text span (NO <a>, NO href, NO page actions)
    safe = safe.replace(/\[([^\]]+)\]\(([^)\s]+(?:\s+&quot;[^&]*&quot;)?)\)/g, function (_m, label) {
      return stash(
        '<span class="loa-md-link" title="已禁用外部或命令链接">' + label + "</span>"
      );
    });

    // 4. Emphasis & strikethrough (respect GFM intraword underscore rule)
    safe = safe.replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>");
    safe = safe.replace(/(^|[^A-Za-z0-9_.])__([^_\n]+)__(?![A-Za-z0-9_])/g, "$1<strong>$2</strong>");
    safe = safe.replace(/~~([^~\n]+)~~/g, "<del>$1</del>");
    safe = safe.replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, "$1<em>$2</em>");

    // 5. Restore stashed inert spans, then formulas (which may sit inside a link label)
    safe = safe.replace(/\u0000T(\d+)\u0000/g, function (_m, idx) {
      return tokens[Number(idx)] || "";
    });
    return safe.replace(MATH_TOKEN_PUNCT_RE, function (_m, idx, punct) {
      var p = mathStore && mathStore[Number(idx)];
      if (!p) return "";
      if (punct && !p.display) {
        return renderMathHtml(p, "inline", punct);
      }
      return renderMathHtml(p, "inline") + (punct || "");
    });
  }

  function parseTableCells(line) {
    var trimmed = line.trim();
    if (trimmed.charAt(0) === "|") trimmed = trimmed.slice(1);
    if (trimmed.charAt(trimmed.length - 1) === "|") trimmed = trimmed.slice(0, -1);
    return trimmed.split("|").map(function (c) {
      return c.trim();
    });
  }

  function isTableSeparatorLine(line) {
    var t = line.trim();
    if (t.indexOf("|") < 0 && !/^:?-{3,}:?$/.test(t)) return false;
    var cells = parseTableCells(t);
    if (cells.length === 0) return false;
    return cells.every(function (c) {
      return /^:?-{3,}:?$/.test(c);
    });
  }

  /**
   * Strictly inert Markdown renderer for transcript text.
   * Zero raw HTML passthrough, zero remote <img>, zero active <a> or action links.
   */
  function renderInertMarkdown(rawText) {
    var mathStore = [];
    var src = extractMath(String(rawText == null ? "" : rawText).replace(/\r\n?/g, "\n"), mathStore);
    function inline(t) {
      return renderInlineCore(t, mathStore);
    }
    function isDisplayMathLine(l) {
      var dm = l.match(/^\s*\u0001(\d+)\u0001\s*$/);
      return Boolean(dm && mathStore[Number(dm[1])] && mathStore[Number(dm[1])].display);
    }
    function measureIndent(l) {
      var col = 0;
      for (var idx = 0; idx < l.length; idx++) {
        var ch = l.charAt(idx);
        if (ch === " ") col += 1;
        else if (ch === "\t") col += 4 - (col % 4);
        else break;
      }
      return col;
    }
    function stripIndentCols(l, cols) {
      var col = 0;
      var idx = 0;
      while (idx < l.length && col < cols) {
        var ch = l.charAt(idx);
        if (ch === " ") {
          col += 1;
          idx += 1;
        } else if (ch === "\t") {
          var step = 4 - (col % 4);
          if (col + step > cols) break;
          col += step;
          idx += 1;
        } else {
          break;
        }
      }
      return l.slice(idx);
    }
    function matchListMarker(l) {
      var mUl = l.match(/^([ \t]*)([-*+])\s+(.*)$/);
      if (mUl) {
        return { kind: "ul", indent: measureIndent(mUl[1]), num: null, text: mUl[3] };
      }
      var mOl = l.match(/^([ \t]*)(\d+)\.\s+(.*)$/);
      if (mOl) {
        return { kind: "ol", indent: measureIndent(mOl[1]), num: parseInt(mOl[2], 10), text: mOl[3] };
      }
      return null;
    }
    function consumeFencedBlock(stripCols) {
      var fm = lines[i].match(/^\s*(`{3,}|~{3,})\s*([^\s`~]*)\s*$/);
      if (!fm) return "";
      var fChar = fm[1].charAt(0);
      var fLen = fm[1].length;
      var fLang = fm[2] || "";
      var cLines = [];
      i++;
      var closeRe = new RegExp("^\\s*" + fChar + "{" + fLen + ",}\\s*$");
      while (i < lines.length) {
        if (closeRe.test(lines[i])) {
          i++;
          break;
        }
        cLines.push(stripCols > 0 ? stripIndentCols(lines[i], stripCols) : lines[i]);
        i++;
      }
      if (/^(?:math|latex-math)$/i.test(fLang) && cLines.length) {
        return renderMathHtml({ math: cLines.join("\n").trim(), display: true }, "block");
      }
      return (
        '<div class="loa-md-codewrap">' +
        (fLang ? '<div class="loa-md-codehdr">' + escapeHtml(fLang) + "</div>" : "") +
        '<pre class="loa-md-pre"><code>' +
        escapeHtml(cLines.join("\n")) +
        "</code></pre></div>"
      );
    }
    function parseListBlock() {
      var first = matchListMarker(lines[i]);
      if (!first) return "";
      var listKind = first.kind;
      var listIndent = first.indent;
      var startNum = listKind === "ol" && Number.isFinite(first.num) ? first.num : 1;
      var expectedNum = startNum;
      var itemsHtml = [];

      while (i < lines.length) {
        if (!lines[i].trim()) {
          var j = i;
          while (j < lines.length && !lines[j].trim()) j++;
          if (j >= lines.length) break;
          var afterBlank = matchListMarker(lines[j]);
          if (afterBlank && afterBlank.kind === listKind && afterBlank.indent === listIndent) {
            i = j;
          } else {
            break;
          }
        }
        var marker = matchListMarker(lines[i]);
        if (!marker || marker.kind !== listKind || marker.indent !== listIndent) break;
        i++;

        var liOpen = "<li>";
        if (listKind === "ol" && Number.isFinite(marker.num)) {
          if (itemsHtml.length > 0 && marker.num !== expectedNum) {
            liOpen = '<li value="' + String(marker.num) + '">';
          }
          expectedNum = marker.num + 1;
        }

        var bodyParts = [inline(marker.text)];
        while (i < lines.length) {
          var k = i;
          while (k < lines.length && !lines[k].trim()) k++;
          if (k >= lines.length) break;
          var hadBlank = k > i;
          var nextLine = lines[k];
          var nextMarker = matchListMarker(nextLine);
          if (nextMarker) {
            if (nextMarker.indent > listIndent) {
              i = k;
              bodyParts.push(parseListBlock());
              continue;
            }
            break;
          }
          var nextIndent = measureIndent(nextLine);
          if (nextIndent > listIndent) {
            if (/^\s*(`{3,}|~{3,})\s*([^\s`~]*)\s*$/.test(nextLine)) {
              i = k;
              bodyParts.push(consumeFencedBlock(nextIndent));
              continue;
            }
            if (isDisplayMathLine(nextLine)) {
              i = k;
              bodyParts.push(renderMathHtml(mathStore[Number(nextLine.replace(/\D/g, ""))], "block"));
              i++;
              continue;
            }
            if (/^\s*>\s?/.test(nextLine)) {
              i = k;
              var nestedQ = [];
              while (i < lines.length && measureIndent(lines[i]) > listIndent && /^\s*>\s?/.test(lines[i])) {
                nestedQ.push(lines[i].replace(/^\s*>\s?/, ""));
                i++;
              }
              bodyParts.push('<blockquote class="loa-md-quote">' + nestedQ.map(inline).join("<br>") + "</blockquote>");
              continue;
            }
            if (hadBlank) {
              i = k;
              var contPara = [];
              while (
                i < lines.length &&
                lines[i].trim() &&
                measureIndent(lines[i]) > listIndent &&
                !matchListMarker(lines[i]) &&
                !/^\s*(`{3,}|~{3,})\s*([^\s`~]*)\s*$/.test(lines[i]) &&
                !isDisplayMathLine(lines[i]) &&
                !/^\s*>\s?/.test(lines[i])
              ) {
                contPara.push(lines[i].trim());
                i++;
              }
              if (contPara.length) {
                bodyParts.push('<p class="loa-md-p">' + contPara.map(inline).join("<br>") + "</p>");
              }
              continue;
            }
            i = k;
            bodyParts.push("<br>" + inline(nextLine.trim()));
            i++;
            continue;
          }
          break;
        }
        itemsHtml.push(liOpen + bodyParts.join("") + "</li>");
      }

      if (listKind === "ol") {
        var startAttr = startNum !== 1 ? ' start="' + String(startNum) + '"' : "";
        return '<ol class="loa-md-list"' + startAttr + ">" + itemsHtml.join("") + "</ol>";
      }
      return '<ul class="loa-md-list">' + itemsHtml.join("") + "</ul>";
    }
    if (!src.trim()) return "";
    var lines = src.split("\n");
    var out = [];
    var i = 0;

    while (i < lines.length) {
      var line = lines[i];

      // Blank line
      if (!line.trim()) {
        i++;
        continue;
      }

      // Fenced code block (``` or ~~~)
      if (/^\s*(`{3,}|~{3,})\s*([^\s`~]*)\s*$/.test(line)) {
        out.push(consumeFencedBlock(0));
        continue;
      }

      // Display formula alone on its line
      if (isDisplayMathLine(line)) {
        out.push(renderMathHtml(mathStore[Number(line.replace(/\D/g, ""))], "block"));
        i++;
        continue;
      }

      // Headings (# .. ######)
      var hMatch = line.match(/^\s*(#{1,6})\s+(.+?)\s*#*\s*$/);
      if (hMatch) {
        var lvl = hMatch[1].length;
        var tag = lvl <= 2 ? "h3" : lvl === 3 ? "h4" : lvl === 4 ? "h5" : "h6";
        out.push(
          "<" +
            tag +
            ' class="loa-md-h loa-md-h' +
            lvl +
            '">' +
            inline(hMatch[2]) +
            "</" +
            tag +
            ">"
        );
        i++;
        continue;
      }

      // Horizontal rule
      if (/^\s*(?:---+|\*\*\*+|___+)\s*$/.test(line)) {
        out.push('<hr class="loa-md-hr">');
        i++;
        continue;
      }

      // GFM Table
      if (
        line.indexOf("|") >= 0 &&
        i + 1 < lines.length &&
        isTableSeparatorLine(lines[i + 1])
      ) {
        var headers = parseTableCells(line);
        var sepCells = parseTableCells(lines[i + 1]);
        var aligns = sepCells.map(function (c) {
          var l = c.charAt(0) === ":";
          var r = c.charAt(c.length - 1) === ":";
          if (l && r) return "center";
          if (r) return "right";
          return "left";
        });
        i += 2;
        var bodyRows = [];
        while (i < lines.length && lines[i].trim() && lines[i].indexOf("|") >= 0) {
          bodyRows.push(parseTableCells(lines[i]));
          i++;
        }
        var thHtml = headers
          .map(function (cell, ci) {
            var al = aligns[ci] || "left";
            return '<th style="text-align:' + al + '">' + inline(cell) + "</th>";
          })
          .join("");
        var tbHtml = bodyRows
          .map(function (row) {
            return (
              "<tr>" +
              headers
                .map(function (_h, ci) {
                  var al = aligns[ci] || "left";
                  return (
                    '<td style="text-align:' +
                    al +
                    '">' +
                    inline(row[ci] || "") +
                    "</td>"
                  );
                })
                .join("") +
              "</tr>"
            );
          })
          .join("");
        out.push(
          '<div class="loa-md-tablewrap"><table class="loa-md-table"><thead><tr>' +
            thHtml +
            "</tr></thead><tbody>" +
            tbHtml +
            "</tbody></table></div>"
        );
        continue;
      }

      // Blockquote
      if (/^\s*>\s?/.test(line)) {
        var qLines = [];
        while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
          qLines.push(lines[i].replace(/^\s*>\s?/, ""));
          i++;
        }
        out.push(
          '<blockquote class="loa-md-quote">' +
            qLines.map(inline).join("<br>") +
            "</blockquote>"
        );
        continue;
      }

      // Unordered or ordered list (recursive nesting + source numbering + blank-line items)
      if (matchListMarker(line)) {
        out.push(parseListBlock());
        continue;
      }

      // Paragraph
      var pLines = [line];
      i++;
      while (
        i < lines.length &&
        lines[i].trim() &&
        !/^\s*(`{3,}|~{3,})/.test(lines[i]) &&
        !isDisplayMathLine(lines[i]) &&
        !/^\s*#{1,6}\s+/.test(lines[i]) &&
        !/^\s*>\s?/.test(lines[i]) &&
        !/^\s*[-*+]\s+/.test(lines[i]) &&
        !/^\s*\d+\.\s+/.test(lines[i]) &&
        !(lines[i].indexOf("|") >= 0 && i + 1 < lines.length && isTableSeparatorLine(lines[i + 1]))
      ) {
        pLines.push(lines[i]);
        i++;
      }
      out.push('<p class="loa-md-p">' + pLines.map(inline).join("<br>") + "</p>");
    }

    return out.join("");
  }

  // ---- Contract 2: Conversation Turn & Epoch Store ----

  function createConversationState(sessionKey) {
    return {
      session_key: String(sessionKey || ""),
      transcript_epoch: null,
      as_of_rev: 0,
      total_turns: null,
      turnsById: {},
      orderedIds: [],
      commandsById: {},
      orderedCommands: [],
      older_cursor: null,
      missing_turns: [],
      earlier_history_missing: false,
      loadingInitial: false,
      loadingOlder: false,
      error: null,
      rewoundNotice: null,
    };
  }

  function sortOrderedCommands(commandsById) {
    return Object.keys(commandsById)
      .map(function (k) { return commandsById[k]; })
      .filter(Boolean)
      .sort(function (a, b) {
        var da = Number(a.after_turn || 0) - Number(b.after_turn || 0);
        if (da !== 0) return da;
        var ds = Number(a.seq || 0) - Number(b.seq || 0);
        if (ds !== 0) return ds;
        return String(a.item_id || "") < String(b.item_id || "") ? -1 : 1;
      });
  }

  function mergeCommandsIntoState(state, incomingCommands) {
    if (!Array.isArray(incomingCommands) || incomingCommands.length === 0) return [];
    if (!state.commandsById) state.commandsById = {};
    var changedIds = [];
    for (var i = 0; i < incomingCommands.length; i++) {
      var c = incomingCommands[i];
      if (!c || !c.item_id) continue;
      var prev = state.commandsById[c.item_id];
      if (
        !prev ||
        prev.summary !== c.summary ||
        prev.output !== c.output ||
        prev.after_turn !== c.after_turn
      ) {
        state.commandsById[c.item_id] = Object.assign({}, c);
        changedIds.push(c.item_id);
      }
    }
    if (changedIds.length > 0) {
      state.orderedCommands = sortOrderedCommands(state.commandsById);
    }
    return changedIds;
  }

  function sortOrderedIds(turnsById) {
    return Object.keys(turnsById).sort(function (a, b) {
      var ta = turnsById[a];
      var tb = turnsById[b];
      var d = (Number(ta.turn) || 0) - (Number(tb.turn) || 0);
      if (d !== 0) return d;
      return a < b ? -1 : a > b ? 1 : 0;
    });
  }

  function mergeUniqueNumbers(a, b) {
    var set = {};
    var i;
    for (i = 0; i < (a || []).length; i++) {
      var v1 = Number(a[i]);
      if (Number.isFinite(v1)) set[v1] = true;
    }
    for (i = 0; i < (b || []).length; i++) {
      var v2 = Number(b[i]);
      if (Number.isFinite(v2)) set[v2] = true;
    }
    return Object.keys(set)
      .map(Number)
      .sort(function (x, y) {
        return x - y;
      });
  }

  function findNewestUnexplainedGap(state) {
    if (!state || !Array.isArray(state.orderedIds) || state.orderedIds.length < 2) {
      return null;
    }
    var missingSet = {};
    var missing = Array.isArray(state.missing_turns) ? state.missing_turns : [];
    for (var mi = 0; mi < missing.length; mi++) missingSet[Number(missing[mi])] = true;
    for (var i = state.orderedIds.length - 1; i >= 1; i--) {
      var hi = state.turnsById[state.orderedIds[i]];
      var lo = state.turnsById[state.orderedIds[i - 1]];
      if (!hi || !lo) continue;
      var hiNum = Number(hi.turn || 0);
      var loNum = Number(lo.turn || 0);
      if (hiNum > loNum + 1) {
        var unexplained = 0;
        for (var k = loNum + 1; k < hiNum; k++) {
          if (!missingSet[k]) unexplained += 1;
        }
        if (unexplained > 0) {
          return { beforeTurn: hiNum, afterTurn: loNum, missingCount: hiNum - loNum - 1 };
        }
      }
    }
    return null;
  }

  function isConversationBehindSnapshot(conv, sessionLive) {
    if (!conv || !sessionLive || !sessionLive.version) return false;
    var ver = sessionLive.version;
    if (ver.transcript_epoch && conv.transcript_epoch && ver.transcript_epoch !== conv.transcript_epoch) {
      return true;
    }
    var ids = Array.isArray(conv.orderedIds) ? conv.orderedIds : [];
    if (ids.length === 0) return false;
    var lastTurn = conv.turnsById ? conv.turnsById[ids[ids.length - 1]] : null;
    var maxDisplayedTurn = lastTurn ? Number(lastTurn.turn || 0) : 0;
    var knownTotal = Math.max(Number(conv.total_turns || 0), maxDisplayedTurn);
    if (typeof ver.turn_count === "number" && ver.turn_count > knownTotal) {
      return true;
    }
    if (sessionLive.activity === "completed" && lastTurn && lastTurn.state === "running") {
      return true;
    }
    return false;
  }

  function isTurnContentEqual(a, b) {
    if (!a || !b) return false;
    if (
      Number(a.rev || 0) !== Number(b.rev || 0) ||
      Number(a.turn || 0) !== Number(b.turn || 0) ||
      a.user_text !== b.user_text ||
      a.assistant_text !== b.assistant_text ||
      a.state !== b.state ||
      a.timestamp !== b.timestamp
    ) {
      return false;
    }
    var ta = Array.isArray(a.tools) && a.tools.length > 0 ? a.tools : null;
    var tb = Array.isArray(b.tools) && b.tools.length > 0 ? b.tools : null;
    var sa = Array.isArray(a.segments) && a.segments.length > 0 ? a.segments : null;
    var sb = Array.isArray(b.segments) && b.segments.length > 0 ? b.segments : null;
    if (ta !== tb) {
      if (!ta || !tb || ta.length !== tb.length) return false;
      try {
        if (JSON.stringify(ta) !== JSON.stringify(tb)) return false;
      } catch (_e) {
        return false;
      }
    }
    if (sa !== sb) {
      if (!sa || !sb || sa.length !== sb.length) return false;
      try {
        if (JSON.stringify(sa) !== JSON.stringify(sb)) return false;
      } catch (_e2) {
        return false;
      }
    }
    return true;
  }

  function applyConversationPage(state, page, mode) {
    if (!state || !page) {
      return { epochChanged: false, changedIds: [], addedIds: [], prependedIds: [], gapRange: null };
    }
    var epochChanged = Boolean(
      state.transcript_epoch &&
        page.transcript_epoch &&
        page.transcript_epoch !== state.transcript_epoch
    );
    var wasRewound = Boolean(state.rewoundNotice);
    // A new page settles whatever an earlier notice announced.
    state.rewoundNotice = null;
    if (epochChanged || mode === "reset") {
      state.turnsById = {};
      state.orderedIds = [];
      state.commandsById = {};
      state.orderedCommands = [];
      state.missing_turns = [];
      state.earlier_history_missing = false;
      state.older_cursor = null;
      if (epochChanged || wasRewound) {
        state.rewoundNotice = "对话历史已更新，下面是最新内容";
      }
    }
    state.transcript_epoch = page.transcript_epoch || state.transcript_epoch;
    state.as_of_rev = Math.max(state.as_of_rev || 0, Number(page.as_of_rev || 0));
    if (page.total_turns !== undefined && page.total_turns !== null) {
      state.total_turns =
        epochChanged || mode === "reset"
          ? page.total_turns
          : Math.max(Number(state.total_turns || 0), Number(page.total_turns || 0));
    }
    if (!page.__fromLocalCache) {
      state.loadingInitial = false;
      state.loadingOlder = false;
    }
    state.error = null;

    var prevMinTurn =
      state.orderedIds.length > 0
        ? Number(state.turnsById[state.orderedIds[0]].turn) || 0
        : Infinity;
    var prevMissingLen = Array.isArray(state.missing_turns) ? state.missing_turns.length : 0;
    var changedIds = [];
    var addedIds = [];
    var prependedIds = [];
    var incoming = Array.isArray(page.turns) ? page.turns : [];
    var pageFirstTurn = incoming.length > 0 ? Number(incoming[0].turn || 0) : Infinity;

    for (var i = 0; i < incoming.length; i++) {
      var t = incoming[i];
      if (!t || !t.item_id) continue;
      var existing = state.turnsById[t.item_id];
      if (existing) {
        // Older rev NEVER overwrites newer rev (Contract 2).
        if (Number(t.rev || 0) < Number(existing.rev || 0)) {
          continue;
        }
        if (
          Number(t.rev || 0) === Number(existing.rev || 0) &&
          (mode === "older" || isTurnContentEqual(existing, t))
        ) {
          continue;
        }
        state.turnsById[t.item_id] = Object.assign({}, t);
        changedIds.push(t.item_id);
      } else {
        state.turnsById[t.item_id] = Object.assign({}, t);
        addedIds.push(t.item_id);
        if (Number(t.turn || 0) < prevMinTurn) {
          prependedIds.push(t.item_id);
        }
      }
    }

    state.orderedIds = sortOrderedIds(state.turnsById);
    var changedCommandIds = mergeCommandsIntoState(state, page.commands);
    var commandsChanged = changedCommandIds.length > 0;
    if (Array.isArray(page.missing_turns) && page.missing_turns.length > 0) {
      state.missing_turns = mergeUniqueNumbers(state.missing_turns, page.missing_turns);
    }
    var missingChanged = (Array.isArray(state.missing_turns) ? state.missing_turns.length : 0) !== prevMissingLen;
    var minLoadedTurn =
      state.orderedIds.length > 0
        ? Number(state.turnsById[state.orderedIds[0]].turn || 0)
        : 0;
    if (minLoadedTurn === 1) {
      state.older_cursor = null;
    } else if (mode === "older" || mode === "reset" || epochChanged) {
      state.older_cursor = page.older_cursor || null;
    } else if (!state.older_cursor || pageFirstTurn <= prevMinTurn) {
      state.older_cursor = page.older_cursor || null;
    }
    if (page.earlier_history_missing) {
      state.earlier_history_missing = true;
    }
    var gapRange = findNewestUnexplainedGap(state);
    return {
      epochChanged: epochChanged,
      changedIds: changedIds,
      addedIds: addedIds,
      prependedIds: prependedIds,
      commandsChanged: commandsChanged,
      changedCommandIds: changedCommandIds,
      missingChanged: missingChanged,
      gapRange: gapRange,
    };
  }

  function applyConversationUpdate(state, update) {
    if (!state || !update) {
      return { needsReload: false, epochChanged: false, changedIds: [], addedIds: [], gapDetected: false };
    }
    if (
      state.transcript_epoch &&
      update.transcript_epoch &&
      update.transcript_epoch !== state.transcript_epoch
    ) {
      // Epoch change invalidates cursors & triggers clean reload (Contract 2).
      state.transcript_epoch = update.transcript_epoch;
      state.turnsById = {};
      state.orderedIds = [];
      state.commandsById = {};
      state.orderedCommands = [];
      state.older_cursor = null;
      state.missing_turns = [];
      state.earlier_history_missing = false;
      state.rewoundNotice = "对话历史已更新，正在重新加载";
      return {
        needsReload: true,
        epochChanged: true,
        changedIds: [],
        addedIds: [],
        commandsChanged: false,
        gapDetected: false,
      };
    }
    if (state.error) {
      // The conversation is readable again after a failed read.
      state.error = null;
      if (state.orderedIds.length === 0) {
        return { needsReload: true, epochChanged: false, changedIds: [], addedIds: [], gapDetected: false };
      }
    }
    if (!state.transcript_epoch && update.transcript_epoch) {
      state.transcript_epoch = update.transcript_epoch;
    }
    state.as_of_rev = Math.max(state.as_of_rev || 0, Number(update.as_of_rev || 0));
    if (Array.isArray(update.missing_turns) && update.missing_turns.length > 0) {
      state.missing_turns = mergeUniqueNumbers(state.missing_turns, update.missing_turns);
    }

    var prevMaxTurn =
      state.orderedIds.length > 0
        ? Number(state.turnsById[state.orderedIds[state.orderedIds.length - 1]].turn || 0)
        : 0;
    var hadAnyTurns = state.orderedIds.length > 0;

    var changedIds = [];
    var addedIds = [];
    var list = Array.isArray(update.turns) ? update.turns : [];
    var minIncomingTurn = Infinity;
    for (var i = 0; i < list.length; i++) {
      var t = list[i];
      if (!t || !t.item_id) continue;
      var tNum = Number(t.turn || 0);
      if (tNum > 0 && tNum < minIncomingTurn) minIncomingTurn = tNum;
      var existing = state.turnsById[t.item_id];
      if (existing) {
        var nextRev = Number(t.rev || 0);
        var curRev = Number(existing.rev || 0);
        // Strictly ignore older rev!
        if (nextRev < curRev) continue;
        if (nextRev === curRev && isTurnContentEqual(existing, t)) {
          continue;
        }
        state.turnsById[t.item_id] = Object.assign({}, t);
        changedIds.push(t.item_id);
      } else {
        state.turnsById[t.item_id] = Object.assign({}, t);
        addedIds.push(t.item_id);
      }
    }
    if (addedIds.length > 0) {
      state.rewoundNotice = null;
    }
    if (addedIds.length > 0 || changedIds.length > 0) {
      state.orderedIds = sortOrderedIds(state.turnsById);
      var lastTurn = state.turnsById[state.orderedIds[state.orderedIds.length - 1]];
      if (lastTurn) {
        var nextTotal = Math.max(
          Number(state.total_turns || 0),
          Number(update.total_turns || 0),
          Number(lastTurn.turn || 0)
        );
        if (nextTotal > 0) state.total_turns = nextTotal;
      }
    } else if (typeof update.total_turns === "number" && update.total_turns > Number(state.total_turns || 0)) {
      state.total_turns = update.total_turns;
    }
    var changedCommandIds = mergeCommandsIntoState(state, update.commands);
    var commandsChanged = changedCommandIds.length > 0;

    // Detect any gap between the phone's previously held turns and the incoming delta update.
    var gapDetected = false;
    var gapBeforeTurn = null;
    var gapCount = 0;
    var interiorGap = findNewestUnexplainedGap(state);
    if (interiorGap) {
      gapDetected = true;
      gapBeforeTurn = interiorGap.beforeTurn;
      gapCount = interiorGap.missingCount;
    } else if (!hadAnyTurns && minIncomingTurn !== Infinity && minIncomingTurn > 1) {
      gapDetected = true;
      gapBeforeTurn = minIncomingTurn;
      gapCount = minIncomingTurn - 1;
    } else if (
      hadAnyTurns &&
      typeof update.prev_turn === "number" &&
      update.prev_turn > prevMaxTurn
    ) {
      gapDetected = true;
      gapBeforeTurn = update.prev_turn + 1;
      gapCount = update.prev_turn - prevMaxTurn;
    }

    return {
      needsReload: false,
      epochChanged: false,
      changedIds: changedIds,
      addedIds: addedIds,
      commandsChanged: commandsChanged,
      changedCommandIds: changedCommandIds,
      gapDetected: gapDetected,
      gapBeforeTurn: gapBeforeTurn,
      gapCount: gapCount,
    };
  }

  // ---- Contract 3: Reply Validation, Operations, & 5-Outcome Receipt Wordings ----

  function createReplyId() {
    if (
      typeof crypto !== "undefined" &&
      crypto &&
      typeof crypto.randomUUID === "function"
    ) {
      return crypto.randomUUID();
    }
    return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, function (c) {
      var r = (Math.random() * 16) | 0;
      var v = c === "x" ? r : (r & 0x3) | 0x8;
      return v.toString(16);
    });
  }

  function validateReplyText(text, opts) {
    var raw = String(text == null ? "" : text);
    var o = opts || {};
    if (!raw.trim()) {
      return { ok: false, reason: "empty", message: "请输入回复内容" };
    }
    var maxChars = typeof o.maxChars === "number" && o.maxChars > 0 ? o.maxChars : null;
    if (maxChars && raw.length > maxChars) {
      return {
        ok: false,
        reason: "too_long",
        message: "超出长度上限（" + raw.length + " / " + maxChars + " 字）",
      };
    }
    if (o.kind !== "task_round") {
      // Reject control characters and non-slash command prefixes (!, #, @).
      if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(raw)) {
        return {
          ok: false,
          reason: "unsupported_text",
          message: "包含不支持的控制字符，无法发送",
        };
      }
      if (/^\s*[!#@]/.test(raw)) {
        return {
          ok: false,
          reason: "unsupported_text",
          message: "以 !、#、@ 开头的文本暂不支持通过此处发送",
        };
      }
      var slash = classifySlashCommand(o.cli || "claude", raw, o.commands);
      if (slash.isSlash) {
        if (slash.kind === "pc_only") {
          return {
            ok: false,
            reason: "command_pc_only",
            message: "该命令需要在电脑上操作",
            slash: slash,
          };
        }
        if (slash.localAction === "quota") {
          return {
            ok: true,
            reason: null,
            message: "",
            localAction: "quota",
            slash: slash,
          };
        }
        if (slash.kind === "args" && !slash.hasArgs) {
          return {
            ok: false,
            reason: "command_missing_args",
            message: slash.commandName + " 需要补充参数后再发送",
            slash: slash,
          };
        }
        return { ok: true, reason: null, message: "", slash: slash };
      }
    }
    return { ok: true, reason: null, message: "" };
  }

  /**
   * Map Contract 3 ReceiptState into plain-Chinese page wordings.
   */
  function formatReceiptSummary(receipt) {
    if (!receipt || !receipt.state) {
      return null;
    }
    var st = receipt.state;
    var reasonTxt = receipt.reason ? formatHoldReason(receipt.reason) : "";
    var isCmd = Boolean(receipt.is_command);
    var cmdPhase = receipt.command_phase || null;
    var cmdDetail = receipt.command_detail ? String(receipt.command_detail) : "";

    if (st === "accepted") {
      return {
        bucket: "waiting",
        label: "等待",
        detail: isCmd ? "命令已排队，正在准备发送" : "已排队，正在准备发送",
        tone: "wait",
        canCancel: true,
        blocksNext: true,
        needsResolve: false,
      };
    }
    if (st === "held") {
      return {
        bucket: "waiting",
        label: "等待",
        detail: reasonTxt || "等待条件就绪后发送",
        tone: "wait",
        canCancel: true,
        blocksNext: true,
        needsResolve: false,
      };
    }
    if (st === "dispatch_committed") {
      if (receipt.reason === "too_late") {
        return {
          bucket: "sending",
          label: "发送中",
          detail: "已经发出，来不及取消",
          tone: "sending",
          canCancel: false,
          blocksNext: true,
          needsResolve: false,
        };
      }
      if (isCmd) {
        if (cmdPhase === "compacting") {
          return {
            bucket: "sending",
            label: "正在压缩…",
            detail: cmdDetail || "正在压缩对话上下文，完成后会自动刷新",
            tone: "sending",
            canCancel: false,
            blocksNext: true,
            needsResolve: false,
          };
        }
        return {
          bucket: "sending",
          label: "已发送",
          detail: (receipt.command_name ? receipt.command_name + " " : "") + "已送往终端，等待结果",
          tone: "sending",
          canCancel: false,
          blocksNext: true,
          needsResolve: false,
        };
      }
      return {
        bucket: "sending",
        label: "发送中",
        detail: "正在送往终端，完成后会更新状态",
        tone: "sending",
        canCancel: false,
        blocksNext: true,
        needsResolve: false,
      };
    }
    if (st === "confirmed") {
      if (receipt.reason === "too_late") {
        return {
          bucket: "delivered",
          label: "已送达",
          detail: "已经发出，来不及取消",
          tone: "ok",
          canCancel: false,
          blocksNext: false,
          needsResolve: false,
        };
      }
      if (isCmd) {
        if (cmdPhase === "compacted") {
          return {
            bucket: "delivered",
            label: "已压缩",
            detail: cmdDetail || "上下文已压缩",
            tone: "ok",
            canCancel: false,
            blocksNext: false,
            needsResolve: false,
          };
        }
        if (cmdPhase === "no_output" || receipt.reason === "command_no_output") {
          return {
            bucket: "delivered",
            label: "已送达终端",
            detail: "命令已送达终端，没有返回结果",
            tone: "ok",
            canCancel: false,
            blocksNext: false,
            needsResolve: false,
          };
        }
        return {
          bucket: "delivered",
          label: "已执行",
          detail: cmdDetail || (receipt.command_name ? receipt.command_name + " 已完成" : ""),
          tone: "ok",
          canCancel: false,
          blocksNext: false,
          needsResolve: false,
        };
      }
      var lbl =
        typeof receipt.observed_turn === "number" && receipt.observed_turn > 0
          ? "已送达（第 " + receipt.observed_turn + " 轮）"
          : "已送达";
      return {
        bucket: "delivered",
        label: lbl,
        detail: receipt.channel === "task_inbox" ? "已发到这一轮任务" : "",
        tone: "ok",
        canCancel: false,
        blocksNext: false,
        needsResolve: false,
      };
    }
    if (st === "unconfirmed") {
      if (receipt.resolved_at) {
        return {
          bucket: "resolved",
          label: "已解除锁定",
          detail: reasonTxt || "",
          tone: "unsent",
          canCancel: false,
          blocksNext: false,
          needsResolve: false,
        };
      }
      var hints = [];
      if (reasonTxt) hints.push(reasonTxt);
      if (receipt.may_have_submitted) hints.push("可能已经提交");
      else if (receipt.may_have_modified_input) hints.push("输入框内容可能已被修改");
      hints.push("不会自动重发，请到终端核对后再解除锁定");
      return {
        bucket: "unconfirmed",
        label: "未确认",
        detail: hints.join(" · "),
        tone: "unconfirmed",
        canCancel: false,
        blocksNext: true,
        needsResolve: true,
      };
    }
    // cancelled | expired | rejected -> 未发送（原因）
    var why =
      st === "cancelled"
        ? reasonTxt || "已取消"
        : st === "expired"
        ? reasonTxt || "已超时"
        : reasonTxt || "被拒绝";
    return {
      bucket: "unsent",
      label: "未发送（" + why + "）",
      detail: "",
      tone: "unsent",
      canCancel: false,
      blocksNext: false,
      needsResolve: false,
    };
  }

  function applyReceiptToStore(store, receipt) {
    if (!store || !receipt || !receipt.reply_id) return false;
    var existing = store.byId[receipt.reply_id];
    if (
      existing &&
      Number(receipt.receipt_rev || 0) < Number(existing.receipt_rev || 0)
    ) {
      return false;
    }
    store.byId[receipt.reply_id] = Object.assign({}, receipt);
    if (receipt.target) {
      store.latestByTarget[receipt.target] = receipt.reply_id;
    }
    return true;
  }

  function isReceiptBlocking(r, resolvedIds) {
    if (!r || !r.state) return false;
    if (r.state === "accepted" || r.state === "held" || r.state === "dispatch_committed") return true;
    if (r.state === "unconfirmed") {
      return !r.resolved_at && !(resolvedIds && resolvedIds[r.reply_id]);
    }
    return false;
  }

  function getActiveReceiptForTarget(store, target, resolvedIds) {
    if (!store || !target) return null;
    var byId = store.byId || {};
    var bestBlocking = null;
    var keys = Object.keys(byId);
    for (var i = 0; i < keys.length; i++) {
      var r = byId[keys[i]];
      if (!r || r.target !== target) continue;
      if (!isReceiptBlocking(r, resolvedIds)) continue;
      if (
        !bestBlocking ||
        String(r.updated_at || "").localeCompare(String(bestBlocking.updated_at || "")) >= 0
      ) {
        bestBlocking = r;
      }
    }
    if (bestBlocking) return bestBlocking;
    var id = store.latestByTarget[target];
    if (!id) return null;
    return byId[id] || null;
  }

  function evaluateSessionReplyUi(opts) {
    var online = opts && opts.online !== false;
    var syncingLive = Boolean(opts && opts.syncingLive);
    var sessionLive = opts && opts.sessionLive ? opts.sessionLive : null;
    var receipt = opts && opts.receipt ? opts.receipt : null;
    var resolvedUnconfirmedIds = (opts && opts.resolvedIds) || {};
    var stagedChoice =
      opts && (opts.stagedChoice === true || opts.stagedChoice === false)
        ? opts.stagedChoice
        : null;
    var isClosed = Boolean(opts && opts.isClosed);
    var openingPending = Boolean(opts && opts.openingPending);
    var summary = receipt ? formatReceiptSummary(receipt) : null;
    var isUnconfirmedBlocked = Boolean(
      summary &&
        summary.needsResolve &&
        !resolvedUnconfirmedIds[receipt.reply_id]
    );
    var isInFlightBlocked = Boolean(
      summary &&
        summary.blocksNext &&
        !summary.needsResolve
    );

    if (!online) {
      return {
        canSend: false,
        mode: "offline",
        intent: "if_unchanged",
        buttonLabel: "电脑离线",
        reasons: ["电脑当前离线，只能查看已同步的对话，连上后再回复"],
        stagedContext: sessionLive ? sessionLive.staged_context : null,
        maxChars: sessionLive && sessionLive.reply ? sessionLive.reply.max_chars : null,
        blockedByUnconfirmed: isUnconfirmedBlocked,
        blockedByInFlight: isInFlightBlocked,
        offerReopen: false,
        replaceIneligible: false,
        headerStatus: { label: "电脑离线", tone: "" },
      };
    }

    if (syncingLive) {
      return {
        canSend: false,
        mode: "syncing",
        intent: "if_unchanged",
        buttonLabel: "正在同步",
        reasons: ["正在同步最新状态…"],
        stagedContext: sessionLive ? sessionLive.staged_context : null,
        maxChars: sessionLive && sessionLive.reply ? sessionLive.reply.max_chars : null,
        blockedByUnconfirmed: isUnconfirmedBlocked,
        blockedByInFlight: isInFlightBlocked,
        offerReopen: false,
        replaceIneligible: false,
        headerStatus: { label: "同步中", tone: "" },
      };
    }

    if (!sessionLive) {
      if (openingPending) {
        return {
          canSend: false,
          mode: "opening",
          intent: "if_unchanged",
          buttonLabel: "正在打开",
          reasons: ["正在等待终端就绪…"],
          stagedContext: null,
          maxChars: null,
          blockedByUnconfirmed: isUnconfirmedBlocked,
          blockedByInFlight: isInFlightBlocked,
          offerReopen: false,
          replaceIneligible: false,
          headerStatus: { label: "等待终端就绪", tone: "" },
        };
      }
      return {
        canSend: false,
        mode: "unavailable",
        intent: "if_unchanged",
        buttonLabel: "暂不可回复",
        reasons: [
          isClosed
            ? "这个会话已关闭，重新打开后就能在这里回复"
            : "暂时没拿到这个会话的状态，请稍后刷新或重新打开",
        ],
        stagedContext: null,
        maxChars: null,
        blockedByUnconfirmed: isUnconfirmedBlocked,
        blockedByInFlight: isInFlightBlocked,
        offerReopen: isClosed,
        replaceIneligible: false,
        headerStatus: { label: isClosed ? "已关闭" : "仅本地浏览", tone: "" },
      };
    }

    var reply = sessionLive.reply || {
      availability: "unsupported",
      channel: null,
      reasons: [],
      max_chars: null,
    };
    var rawReasons = Array.isArray(reply.reasons) ? reply.reasons : [];
    var reasons = rawReasons.map(formatHoldReason);
    var onlyStagedHeld =
      reply.availability === "held" &&
      Boolean(reply.channel) &&
      rawReasons.length > 0 &&
      rawReasons.every(function (r) {
        return r === "staged_context_pending";
      });
    var liveAllowsReply =
      reply.availability === "ready" ||
      reply.availability === "after_turn" ||
      onlyStagedHeld;

    function resolveLiveHeaderStatus() {
      if (sessionLive.input_state === "approval") {
        return { label: "待确认", tone: "is-warn" };
      }
      if (rawReasons.indexOf("paused") >= 0) {
        return { label: "已暂停", tone: "is-warn" };
      }
      if (reply.availability === "ready" || onlyStagedHeld) {
        if (sessionLive.activity === "interrupted") return { label: "已中断", tone: "" };
        if (sessionLive.activity === "failed") return { label: "失败", tone: "is-bad" };
        return { label: "已就绪", tone: "is-ok" };
      }
      if (reply.availability === "after_turn" || sessionLive.activity === "running") {
        return { label: "运行中", tone: "is-running" };
      }
      if (sessionLive.reopen_pending === "codex_awaiting_first_prompt") {
        return { label: "待终端绑定", tone: "is-warn" };
      }
      if (sessionLive.reopen_pending === "starting") {
        return { label: "等待终端就绪", tone: "" };
      }
      if (isClosed) {
        return { label: "已关闭", tone: "" };
      }
      return { label: "需重新打开", tone: "is-warn" };
    }

    if (sessionLive.reopen_pending === "codex_awaiting_first_prompt" && !liveAllowsReply) {
      return {
        canSend: false,
        mode: "held",
        intent: "if_unchanged",
        buttonLabel: "待终端绑定",
        reasons: ["Codex 恢复终端已打开，需先在电脑终端发出第一条提问完成绑定后才能在这里回复"],
        stagedContext: sessionLive.staged_context || null,
        maxChars: reply.max_chars,
        blockedByUnconfirmed: isUnconfirmedBlocked,
        blockedByInFlight: isInFlightBlocked,
        offerReopen: false,
        replaceIneligible: false,
        headerStatus: { label: "待终端绑定", tone: "is-warn" },
      };
    }

    if (openingPending && !liveAllowsReply) {
      return {
        canSend: false,
        mode: "opening",
        intent: "if_unchanged",
        buttonLabel: "正在打开",
        reasons: ["正在等待终端就绪…"],
        stagedContext: sessionLive.staged_context || null,
        maxChars: reply.max_chars,
        blockedByUnconfirmed: isUnconfirmedBlocked,
        blockedByInFlight: isInFlightBlocked,
        offerReopen: false,
        replaceIneligible: false,
        headerStatus: { label: "等待终端就绪", tone: "" },
      };
    }

    if (isUnconfirmedBlocked) {
      if (reasons.indexOf(HOLD_REASON_TEXT.previous_unresolved) < 0) {
        reasons.unshift(HOLD_REASON_TEXT.previous_unresolved);
      }
      return {
        canSend: false,
        mode: "unconfirmed_blocked",
        intent: "if_unchanged",
        buttonLabel: "需先处理未确认回复",
        reasons: [HOLD_REASON_TEXT.previous_unresolved],
        stagedContext: sessionLive.staged_context || null,
        maxChars: reply.max_chars,
        blockedByUnconfirmed: true,
        blockedByInFlight: false,
        offerReopen: false,
        replaceIneligible: false,
        headerStatus: resolveLiveHeaderStatus(),
      };
    }

    if (isInFlightBlocked) {
      return {
        canSend: false,
        mode: "in_flight",
        intent: "if_unchanged",
        buttonLabel: summary.label,
        reasons: [summary.detail || "当前已有一条待处理的回复"],
        stagedContext: sessionLive.staged_context || null,
        maxChars: reply.max_chars,
        blockedByUnconfirmed: false,
        blockedByInFlight: true,
        offerReopen: false,
        replaceIneligible: false,
        headerStatus: resolveLiveHeaderStatus(),
      };
    }

    if (reply.availability === "ready") {
      return {
        canSend: true,
        mode: "ready",
        intent: "if_unchanged",
        buttonLabel: "发送",
        reasons: reasons,
        stagedContext: sessionLive.staged_context || null,
        maxChars: reply.max_chars,
        blockedByUnconfirmed: false,
        blockedByInFlight: false,
        offerReopen: false,
        replaceIneligible: false,
        headerStatus: resolveLiveHeaderStatus(),
      };
    }

    if (reply.availability === "after_turn") {
      return {
        canSend: true,
        mode: "after_turn",
        intent: "after_current_turn",
        buttonLabel: "本轮结束后发送",
        reasons: [HOLD_REASON_TEXT.running],
        stagedContext: sessionLive.staged_context || null,
        maxChars: reply.max_chars,
        blockedByUnconfirmed: false,
        blockedByInFlight: false,
        offerReopen: false,
        replaceIneligible: false,
        headerStatus: { label: "运行中", tone: "is-running" },
      };
    }

    if (onlyStagedHeld) {
      if (stagedChoice === true || stagedChoice === false) {
        return {
          canSend: true,
          mode: "ready",
          intent: "if_unchanged",
          buttonLabel: "发送",
          reasons: [],
          stagedContext: sessionLive.staged_context || null,
          maxChars: reply.max_chars,
          blockedByUnconfirmed: false,
          blockedByInFlight: false,
          offerReopen: false,
          replaceIneligible: false,
          headerStatus: resolveLiveHeaderStatus(),
        };
      }
      return {
        canSend: false,
        mode: "held",
        intent: "if_unchanged",
        buttonLabel: "请先选择是否附带",
        reasons: [HOLD_REASON_TEXT.staged_context_pending],
        stagedContext: sessionLive.staged_context || null,
        maxChars: reply.max_chars,
        blockedByUnconfirmed: false,
        blockedByInFlight: false,
        offerReopen: false,
        replaceIneligible: false,
        headerStatus: resolveLiveHeaderStatus(),
      };
    }

    if (sessionLive.reopen_pending === "starting") {
      return {
        canSend: false,
        mode: "held",
        intent: "if_unchanged",
        buttonLabel: "正在打开",
        reasons: ["恢复终端已打开，正在等待会话确认，请到电脑终端查看"],
        stagedContext: sessionLive.staged_context || null,
        maxChars: reply.max_chars,
        blockedByUnconfirmed: false,
        blockedByInFlight: false,
        offerReopen: false,
        replaceIneligible: false,
        headerStatus: { label: "等待终端就绪", tone: "" },
      };
    }

    var hasReopenReason =
      isClosed ||
      rawReasons.indexOf("terminal_not_eligible") >= 0 ||
      rawReasons.indexOf("window_offline") >= 0 ||
      rawReasons.indexOf("native_unavailable") >= 0 ||
      (reply.availability === "unsupported" && rawReasons.length === 0);
    var singleReason =
      isClosed
        ? "这个会话已关闭，重新打开后就能在这里回复"
        : reasons.length > 0
        ? reasons[0]
        : reply.availability === "unsupported"
        ? "这个会话已关闭，重新打开后就能在这里回复"
        : "当前暂时不能发送，请稍后再试";

    return {
      canSend: false,
      mode: reply.availability || "held",
      intent: "if_unchanged",
      buttonLabel: reply.availability === "unsupported" ? "仅只读" : "暂不可发送",
      reasons: [singleReason],
      stagedContext: sessionLive.staged_context || null,
      maxChars: reply.max_chars,
      blockedByUnconfirmed: false,
      blockedByInFlight: false,
      offerReopen: hasReopenReason,
      replaceIneligible: !isClosed && rawReasons.indexOf("terminal_not_eligible") >= 0,
      headerStatus: resolveLiveHeaderStatus(),
    };
  }

  function evaluateTaskRoundUi(opts) {
    var online = opts && opts.online !== false;
    var syncingLive = Boolean(opts && opts.syncingLive);
    var taskRound = opts && opts.taskRound ? opts.taskRound : null;
    if (!online) {
      return {
        canSend: false,
        buttonLabel: "电脑离线",
        reason: "电脑当前离线，暂时无法向这一轮任务发消息",
        maxChars: 4000,
      };
    }
    if (syncingLive) {
      return {
        canSend: false,
        buttonLabel: "正在同步",
        reason: "正在同步最新状态…",
        maxChars: 4000,
      };
    }
    if (!taskRound || !taskRound.accepts_message) {
      return {
        canSend: false,
        buttonLabel: "本轮已结束",
        reason: HOLD_REASON_TEXT.task_round_ended,
        maxChars: 4000,
      };
    }
    return {
      canSend: true,
      buttonLabel: "发给当前轮次",
      reason: "",
      maxChars: 4000,
    };
  }

  function buildSessionReplyOp(params) {
    var nowIso = params.created_at || new Date().toISOString();
    var ttlMs = typeof params.ttlMs === "number" ? params.ttlMs : 15 * 60 * 1000;
    var expIso = params.expires_at || new Date(Date.parse(nowIso) + ttlMs).toISOString();
    return {
      v: 1,
      action: "reply_to_session",
      reply_id: params.reply_id || createReplyId(),
      machine_id: String(params.machine_id || ""),
      store_id: String(params.store_id || ""),
      created_at: nowIso,
      expires_at: expIso,
      session_key: String(params.session_key || ""),
      seen: Object.assign(
        {
          transcript_epoch: "",
          binding_epoch: null,
          submit_seq: 0,
          turn_count: 0,
        },
        params.seen || {}
      ),
      intent: params.intent === "after_current_turn" ? "after_current_turn" : "if_unchanged",
      text: String(params.text || ""),
      include_staged_context:
        params.include_staged_context === true
          ? true
          : params.include_staged_context === false
          ? false
          : null,
    };
  }

  function buildTaskRoundOp(params) {
    var nowIso = params.created_at || new Date().toISOString();
    var ttlMs = typeof params.ttlMs === "number" ? params.ttlMs : 15 * 60 * 1000;
    var expIso = params.expires_at || new Date(Date.parse(nowIso) + ttlMs).toISOString();
    return {
      v: 1,
      action: "message_task_round",
      reply_id: params.reply_id || createReplyId(),
      machine_id: String(params.machine_id || ""),
      store_id: String(params.store_id || ""),
      created_at: nowIso,
      expires_at: expIso,
      work_id: String(params.work_id || ""),
      round_id: String(params.round_id || ""),
      text: String(params.text || ""),
    };
  }

  /** Ask the PC to open (or focus) this conversation in its own terminal. Short-lived on purpose. */
  function buildOpenSessionOp(params) {
    var nowIso = params.created_at || new Date().toISOString();
    return {
      v: 1,
      action: "open_session",
      reply_id: params.reply_id || createReplyId(),
      machine_id: String(params.machine_id || ""),
      store_id: String(params.store_id || ""),
      created_at: nowIso,
      expires_at: new Date(Date.parse(nowIso) + 2 * 60 * 1000).toISOString(),
      session_key: String(params.session_key || ""),
      replace_ineligible: params.replace_ineligible === true,
    };
  }

  function buildCancelReplyOp(replyId, createdAt) {
    return {
      v: 1,
      action: "cancel_reply",
      reply_id: String(replyId || ""),
      created_at: createdAt || new Date().toISOString(),
    };
  }

  function buildResolveReplyOp(replyId, createdAt) {
    return {
      v: 1,
      action: "resolve_reply",
      reply_id: String(replyId || ""),
      created_at: createdAt || new Date().toISOString(),
    };
  }

  var remoteCore = {
    HOLD_REASON_TEXT: HOLD_REASON_TEXT,
    RECEIPT_REASON_TEXT: RECEIPT_REASON_TEXT,
    TURN_STATE_LABELS: TURN_STATE_LABELS,
    formatHoldReason: formatHoldReason,
    formatTurnStateLabel: formatTurnStateLabel,
    formatMathReadable: formatMathReadable,
    splitMath: splitMath,
    renderMathText: renderMathText,
    mathToPlainText: mathToPlainText,
    renderInlineMarkdown: renderInlineMarkdown,
    renderInertMarkdown: renderInertMarkdown,
    createConversationState: createConversationState,
    applyConversationPage: applyConversationPage,
    applyConversationUpdate: applyConversationUpdate,
    isConversationBehindSnapshot: isConversationBehindSnapshot,
    createReplyId: createReplyId,
    getBuiltinSlashCommands: getBuiltinSlashCommands,
    classifySlashCommand: classifySlashCommand,
    filterSlashCommands: filterSlashCommands,
    validateReplyText: validateReplyText,
    formatReceiptSummary: formatReceiptSummary,
    applyReceiptToStore: applyReceiptToStore,
    getActiveReceiptForTarget: getActiveReceiptForTarget,
    evaluateSessionReplyUi: evaluateSessionReplyUi,
    evaluateTaskRoundUi: evaluateTaskRoundUi,
    buildSessionReplyOp: buildSessionReplyOp,
    buildTaskRoundOp: buildTaskRoundOp,
    buildOpenSessionOp: buildOpenSessionOp,
    buildCancelReplyOp: buildCancelReplyOp,
    buildResolveReplyOp: buildResolveReplyOp,
  };

  /**
   * Single shared timeline visibility rule for BOTH card and free CLI conversations
   * across Score and Merged styles on Monitor and Phone.
   * Returns true iff the conversation has activity inside the visible window (winStartSec, winEndSec].
   */
  function hasConvActivityInWindow(conv, winStartSec, winEndSec, opts) {
    if (!conv) return false;
    if (conv.liveRunning || conv.approvalPending) return true;
    var step = (opts && Number(opts.bucketStepSec)) || 900;
    var buckets = Array.isArray(conv.b) ? conv.b : [];
    for (var i = 0; i < buckets.length; i++) {
      var b = buckets[i];
      if (Array.isArray(b) && b[0] + step > winStartSec && b[0] < winEndSec) {
        return true;
      }
    }
    var asks = Array.isArray(conv.asks) ? conv.asks : [];
    for (var j = 0; j < asks.length; j++) {
      var q = asks[j];
      if (Array.isArray(q) && q[0] > winStartSec && q[0] <= winEndSec) {
        return true;
      }
    }
    var lastEv = typeof conv.lastEventAt === "number" && isFinite(conv.lastEventAt) ? conv.lastEventAt : null;
    if (
      lastEv !== null &&
      lastEv > winStartSec &&
      lastEv <= winEndSec &&
      buckets.length === 0 &&
      asks.length === 0 &&
      (Number(conv.turns) || 0) > 0
    ) {
      return true;
    }
    return false;
  }

  return {
    MAX_VISIBLE_WORKERS: MAX_VISIBLE_WORKERS,
    MAX_NAMED_FINISHED_WORKERS: MAX_NAMED_FINISHED_WORKERS,
    CLI_TONES: CLI_TONES,
    normalizeCli: normalizeCli,
    cliLabel: cliLabel,
    cliLetter: cliLetter,
    escapeHtml: escapeHtml,
    formatCompactCostText: formatCompactCostText,
    stableHash: stableHash,
    resolveBranchTone: resolveBranchTone,
    toneCssVars: toneCssVars,
    computeCardWeight: computeCardWeight,
    computeHeroHeight: computeHeroHeight,
    sortMonitorCards: sortMonitorCards,
    isActiveTaskStatus: isActiveTaskStatus,
    isFinishedTaskStatus: isFinishedTaskStatus,
    workerRank: workerRank,
    pickVisibleWorkers: pickVisibleWorkers,
    filterMonitorActiveWorkers: filterMonitorActiveWorkers,
    chunkCommanders: chunkCommanders,
    computeSidebarSlimIds: computeSidebarSlimIds,
    canPairSidebarWorkers: canPairSidebarWorkers,
    shortenTitle: shortenTitle,
    extractTaskCode: extractTaskCode,
    isCommanderWaiting: isCommanderWaiting,
    commanderStatusHeadline: commanderStatusHeadline,
    isRestingItem: isRestingItem,
    isMainIdle: isMainIdle,
    buildSparklineSvg: buildSparklineSvg,
    computeQuotaElapsedPercent: computeQuotaElapsedPercent,
    computeDragRoute: computeDragRoute,
    ALERT_PRIORITY: ALERT_PRIORITY,
    classifyAlertKind: classifyAlertKind,
    compareAlertPriority: compareAlertPriority,
    collectMonitorAlerts: collectMonitorAlerts,
    normalizeMonitorPayload: normalizeMonitorPayload,
    normalizeSidebarPayload: normalizeSidebarPayload,
    normalizePayload: normalizePayload,
    hasConvActivityInWindow: hasConvActivityInWindow,
    remote: remoteCore,
  };
});
