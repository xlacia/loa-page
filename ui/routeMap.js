(function (root, factory) {
  if (typeof module === "object" && module.exports) {
    module.exports = factory(root);
  } else {
    root.LoaRouteMap = factory(root);
  }
})(typeof globalThis !== "undefined" ? globalThis : this, function (globalScope) {
  "use strict";

  var TIME_UNIT_TO_SEC = { ns: 1e-9, us: 1e-6, "μs": 1e-6, ms: 1e-3, s: 1, sec: 1, min: 60, m: 60, h: 3600, hr: 3600 };
  var OPEN_CHANGE_STATUSES = { "在试": true, "等你采纳": true, "仅作对照": true };
  var STAGE_ORDER = ["已采纳", "改写主干", "跑对照", "推送"];
  var MATH_DELIM_RE = /\$\$([^$]+)\$\$|\$([^$\n]+)\$/g;

  function esc(v) {
    return String(v == null ? "" : v)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function endStop(v) {
    var t = String(v == null ? "" : v).trim();
    return !t || /[。！？；.!?;]$/.test(t) ? t : t + "。";
  }

  function basenameOfPath(p) {
    var s = String(p || "").trim();
    if (!s) return "";
    var parts = s.split(/[\\/]/);
    return parts[parts.length - 1] || s;
  }

  function fmtMeasuredNumber(nobj, digitsOverride) {
    if (!nobj || typeof nobj !== "object") return "";
    if (typeof nobj.display === "string" && nobj.display.trim()) return nobj.display.trim();
    var val = Number(nobj.value);
    if (!Number.isFinite(val)) return "";
    var d = typeof digitsOverride === "number" && Number.isInteger(digitsOverride)
      ? digitsOverride
      : (typeof nobj.digits === "number" && Number.isInteger(nobj.digits) ? nobj.digits : null);
    var numStr;
    if (d !== null && d >= 0) {
      numStr = val.toFixed(d);
    } else if (Math.abs(val) >= 100 || Number.isInteger(val)) {
      numStr = String(Math.round(val * 100) / 100);
    } else {
      numStr = String(Number(val.toPrecision(3)));
    }
    if (nobj.comma) {
      var parts = numStr.split(".");
      parts[0] = parts[0].replace(/\B(?=(\d{3})+(?!\d))/g, ",");
      numStr = parts.join(".");
    }
    var prefix = nobj.approx ? "约 " : "";
    var rawUnit = nobj.unit ? String(nobj.unit).trim() : "";
    if (rawUnit === "%" && d === 0 && val > 0 && val < 1) {
      return prefix + "<1%";
    }
    var tightUnit = rawUnit === "%" || rawUnit === "°" || rawUnit === "℃";
    var unit = rawUnit ? (tightUnit ? rawUnit : " " + rawUnit) : "";
    return (prefix + numStr + unit).trim();
  }

  function resolveNumberRef(entry, numbers) {
    if (!entry) return null;
    var nums = numbers && numbers.numbers && typeof numbers.numbers === "object"
      ? numbers.numbers
      : (numbers && typeof numbers === "object" ? numbers : {});
    if (typeof entry === "string") {
      return nums[entry] ? { id: entry, obj: nums[entry] } : null;
    }
    if (typeof entry === "object" && typeof entry.ref === "string" && nums[entry.ref]) {
      return { id: entry.ref, obj: nums[entry.ref], label: entry.label || "", digits: entry.digits, display: entry.display };
    }
    return null;
  }

  function expandPlaceholders(text, numbers) {
    var s = String(text == null ? "" : text);
    if (!s || s.indexOf("{{") < 0) return s;
    var nums = numbers && numbers.numbers && typeof numbers.numbers === "object"
      ? numbers.numbers
      : (numbers && typeof numbers === "object" ? numbers : {});
    return s.replace(/\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g, function (m, id) {
      if (nums[id]) return fmtMeasuredNumber(nums[id]) || m;
      return m;
    });
  }

  function parseMathRuns(text) {
    var s = String(text == null ? "" : text);
    var out = [];
    var last = 0;
    MATH_DELIM_RE.lastIndex = 0;
    var m;
    while ((m = MATH_DELIM_RE.exec(s)) !== null) {
      if (m.index > last) out.push({ kind: "text", value: s.slice(last, m.index) });
      out.push({ kind: "math", display: Boolean(m[1]), value: (m[1] || m[2] || "").trim() });
      last = m.index + m[0].length;
    }
    if (last < s.length) out.push({ kind: "text", value: s.slice(last) });
    return out;
  }

  var SYMBOL_SCRIPT_RE = /(^|[^A-Za-z0-9_])([A-Z][a-z]|[A-Za-z\u0370-\u03FF])(?:_(?:\{([^{}]+)\}|([A-Za-z0-9\u0370-\u03FF]{1,3})))?(?:\^(?:\{([^{}]+)\}|([A-Za-z0-9\u0370-\u03FF+-]{1,3})))?(?![A-Za-z0-9_])/g;

  function renderPlainMathTokens(escapedText) {
    return escapedText.replace(SYMBOL_SCRIPT_RE, function (full, lead, base, subB, subS, supB, supS) {
      var sub = subB != null ? subB : subS;
      var sup = supB != null ? supB : supS;
      if (sub == null && sup == null) return full;
      var html = lead + base;
      if (sub != null) html += "<sub>" + sub + "</sub>";
      if (sup != null) html += "<sup>" + sup + "</sup>";
      return html;
    });
  }

  function renderMathHtml(text) {
    var runs = parseMathRuns(text);
    var katex = globalScope && globalScope.katex;
    return runs
      .map(function (r) {
        if (r.kind !== "math") return renderPlainMathTokens(esc(r.value));
        if (katex && typeof katex.renderToString === "function") {
          try {
            return katex.renderToString(r.value, { throwOnError: false, displayMode: Boolean(r.display) });
          } catch (_e) {}
        }
        return "<code>" + esc(r.value) + "</code>";
      })
      .join("");
  }

  function formatMetricDisplay(entry, numbers) {
    if (!entry) return "";
    if (typeof entry === "string") {
      return numbers && numbers[entry] ? fmtMeasuredNumber(numbers[entry]) : entry;
    }
    if (typeof entry === "object") {
      var ref = resolveNumberRef(entry, numbers);
      var lbl = entry.label ? expandPlaceholders(entry.label, numbers) : "";
      var valS = "";
      if (ref) {
        valS = ref.display ? expandPlaceholders(ref.display, numbers) : fmtMeasuredNumber(ref.obj, ref.digits);
      } else if (entry.display) {
        valS = expandPlaceholders(entry.display, numbers);
      } else if (entry.value != null) {
        valS = typeof entry.value === "string" ? entry.value : fmtMeasuredNumber(entry);
      }
      return lbl && valS ? lbl + " " + valS : valS || lbl;
    }
    return "";
  }

  function timeRefToSec(ref, numbers) {
    var r = resolveNumberRef(ref, numbers);
    if (!r || !r.obj) return null;
    var val = Number(r.obj.value);
    if (!Number.isFinite(val)) return null;
    var u = String(r.obj.unit || "s").trim();
    var scale = TIME_UNIT_TO_SEC[u.toLowerCase()] || TIME_UNIT_TO_SEC[u];
    return scale ? { sec: val * scale, unit: u } : null;
  }

  function computeTimeSummary(rmap) {
    if (!rmap || typeof rmap !== "object") return { totalSec: null, steps_sum: null, unit: "s", byStage: {}, bottleneckId: null };
    var nums = rmap.numbers || {};
    var stages = Array.isArray(rmap.stages) ? rmap.stages : [];
    var qtys = Array.isArray(rmap.quantities) ? rmap.quantities : [];
    var comps = Array.isArray(rmap.computations) ? rmap.computations : [];
    var qtyStage = {};
    qtys.forEach(function (q) { if (q && q.id) qtyStage[q.id] = q.stage || ""; });
    var compById = {};
    var compByName = {};
    comps.forEach(function (c) {
      if (!c || !c.id) return;
      compById[c.id] = c;
      if (c.name) compByName[String(c.name).trim()] = c;
    });
    function timerState(c) {
      var ts = timeRefToSec(c.time, nums);
      if (ts) return { ok: true, sec: ts.sec, unit: ts.unit, own: true };
      var cur = c;
      var seen = {};
      while (cur && cur.time_in) {
        var tin = String(cur.time_in).trim();
        if (!tin || seen[tin]) break;
        seen[tin] = true;
        var nxt = compById[tin] || compByName[tin];
        if (!nxt) return { ok: false, sec: 0, unit: "", own: false };
        var ts2 = timeRefToSec(nxt.time, nums);
        if (ts2) return { ok: true, sec: 0, unit: ts2.unit, own: false };
        cur = nxt;
      }
      return { ok: false, sec: 0, unit: "", own: false };
    }
    function stageOfC(c) {
      var sid = c.stage || "";
      if (!sid && c.outputs) {
        var oqs = Object.keys(c.outputs);
        if (oqs.length && qtyStage[oqs[0]]) sid = qtyStage[oqs[0]];
      }
      return sid;
    }
    var byStageComps = {};
    stages.forEach(function (s) { if (s && s.id) byStageComps[s.id] = []; });
    var sumTimed = 0;
    var anyOwn = false;
    var allValid = comps.length > 0;
    var prefUnit = "s";
    var maxSec = 0;
    var maxCid = null;
    comps.forEach(function (c) {
      if (!c || !c.id) return;
      var st = timerState(c);
      if (st.unit && !anyOwn) prefUnit = st.unit;
      if (st.ok) {
        if (st.own) {
          anyOwn = true;
          sumTimed += st.sec;
          if (st.sec > maxSec) { maxSec = st.sec; maxCid = c.id; }
        }
      } else {
        allValid = false;
      }
      var sid = stageOfC(c);
      if (sid && byStageComps[sid]) byStageComps[sid].push(c);
    });
    var byStage = {};
    stages.forEach(function (s) {
      if (!s || !s.id) return;
      if (s.time && nums[s.time] && !nums[s.time].formula) {
        var ms = timeRefToSec(s.time, nums);
        byStage[s.id] = ms ? ms.sec : "待测";
        return;
      }
      var sc = byStageComps[s.id] || [];
      if (!sc.length) { byStage[s.id] = null; return; }
      var stSum = 0;
      var stOk = true;
      var stOwn = false;
      sc.forEach(function (c) {
        var r = timerState(c);
        if (!r.ok) stOk = false;
        if (r.own) { stOwn = true; stSum += r.sec; }
      });
      byStage[s.id] = (stOk && stOwn) ? stSum : "待测";
    });
    var totalSec = null;
    if (rmap.total_time && nums[rmap.total_time] && !nums[rmap.total_time].formula) {
      var mtt = timeRefToSec(rmap.total_time, nums);
      if (mtt) { totalSec = mtt.sec; prefUnit = mtt.unit || prefUnit; }
    } else if (allValid && anyOwn) {
      totalSec = sumTimed;
    }
    var bottleneckId = anyOwn && sumTimed > 0 && maxSec / sumTimed >= 0.35 ? maxCid : null;
    return { totalSec: totalSec, steps_sum: anyOwn ? sumTimed : null, unit: prefUnit, byStage: byStage, bottleneckId: bottleneckId };
  }

  function computeDagRows(stageQtys, computations) {
    var qtys = Array.isArray(stageQtys) ? stageQtys.filter(function (q) { return q && q.id; }) : [];
    if (!qtys.length) return [];
    var idSet = {};
    qtys.forEach(function (q) { idSet[q.id] = q; });
    var deps = {};
    qtys.forEach(function (q) { deps[q.id] = {}; });
    (Array.isArray(computations) ? computations : []).forEach(function (c) {
      if (!c || !c.outputs) return;
      Object.keys(c.outputs).forEach(function (oq) {
        if (!idSet[oq]) return;
        var ins = Array.isArray(c.outputs[oq]) ? c.outputs[oq] : [];
        ins.forEach(function (iq) {
          if (idSet[iq] && iq !== oq) deps[oq][iq] = true;
        });
      });
    });
    var depth = {};
    var visiting = {};
    function getDepth(id) {
      if (depth[id] != null) return depth[id];
      if (visiting[id]) return 0;
      visiting[id] = true;
      var best = 0;
      Object.keys(deps[id] || {}).forEach(function (d) {
        best = Math.max(best, getDepth(d) + 1);
      });
      visiting[id] = false;
      depth[id] = best;
      return best;
    }
    var rows = [];
    qtys.forEach(function (q) {
      var r = getDepth(q.id);
      if (!rows[r]) rows[r] = [];
      rows[r].push(q);
    });
    return rows.filter(Boolean);
  }

  function fmtStageSec(sec, unit) {
    if (sec == null || !Number.isFinite(sec)) return "";
    var u = unit || "s";
    var scale = TIME_UNIT_TO_SEC[u.toLowerCase()] || 1;
    var v = sec / scale;
    return (v >= 100 ? v.toFixed(0) : v.toFixed(2)) + " " + u;
  }

  function stripInertMarkdownLinks(line) {
    return String(line || "").replace(/\[([^\]]+)\]\(([^)]+)\)/g, "$1");
  }

  function renderPaneMarkdown(md, numbersOrOpts, figureUrisArg) {
    var numbers = numbersOrOpts;
    var figures = null;
    var figureUris = figureUrisArg;
    if (numbersOrOpts && typeof numbersOrOpts === "object" && (numbersOrOpts.figures || numbersOrOpts.figureUris || numbersOrOpts.numbers)) {
      numbers = numbersOrOpts.numbers || numbersOrOpts;
      figures = numbersOrOpts.figures || null;
      figureUris = numbersOrOpts.figureUris || figureUrisArg;
    }
    var text = expandPlaceholders(String(md || ""), numbers).trim();
    if (!text) return "";
    var lines = text.split(/\r?\n/);
    var out = [];
    var inList = false;
    lines.forEach(function (raw) {
      var ln = raw.trim();
      if (!ln) {
        if (inList) { out.push("</ul>"); inList = false; }
        return;
      }
      var imgM = ln.match(/^!\[([^\]]*)\]\(([^)]+)\)$/);
      if (imgM) {
        if (inList) { out.push("</ul>"); inList = false; }
        var alt = imgM[1] || "";
        var rawTarget = imgM[2].trim();
        var isFigScheme = rawTarget.indexOf("fig:") === 0;
        var fid = isFigScheme ? rawTarget.slice(4).trim() : rawTarget;
        var isExternal = /^(?:https?:|data:|javascript:|file:|\/\/)/i.test(fid);
        var isRegistered = !isExternal && Boolean((figureUris && figureUris[fid]) || (figures && figures[fid]) || isFigScheme);
        if (!isRegistered) {
          out.push('<p class="rm-note">' + esc(alt || "附图") + "</p>");
          return;
        }
        var uri = figureUris && figureUris[fid];
        if (uri) {
          out.push('<figure><img src="' + esc(uri) + '" alt="' + esc(alt || fid) + '"><figcaption class="rm-note">' + esc(alt || fid) + "</figcaption></figure>");
        } else {
          out.push('<p class="rm-note" data-fig-pending="' + esc(fid) + '">附图：' + esc(alt || fid) + "（加载中…）</p>");
        }
        return;
      }
      var safeLn = stripInertMarkdownLinks(ln);
      if (/^[-*•]\s+/.test(safeLn)) {
        if (!inList) { out.push("<ul>"); inList = true; }
        out.push("<li>" + renderMathHtml(safeLn.replace(/^[-*•]\s+/, "")) + "</li>");
        return;
      }
      if (inList) { out.push("</ul>"); inList = false; }
      out.push("<p>" + renderMathHtml(safeLn) + "</p>");
    });
    if (inList) out.push("</ul>");
    return '<div class="rm-md">' + out.join("") + "</div>";
  }

  // Build topological row layout per stage for any v4 DAG (works for 5-box and 25-box maps alike)
  function buildStageRows(rmap) {
    var stages = Array.isArray(rmap.stages) && rmap.stages.length ? rmap.stages : [{ id: "_all", name: rmap.title || "主线" }];
    var qtys = Array.isArray(rmap.quantities) ? rmap.quantities : [];
    var comps = Array.isArray(rmap.computations) ? rmap.computations : [];
    var qtyById = {};
    qtys.forEach(function (q) { if (q && q.id) qtyById[q.id] = q; });
    var prodOf = {};
    comps.forEach(function (c) {
      if (!c || !c.id || !c.outputs) return;
      Object.keys(c.outputs).forEach(function (oq) {
        if (!prodOf[oq]) prodOf[oq] = c;
      });
    });

    function stageOfComp(c) {
      if (c.stage) return c.stage;
      var oqs = c.outputs ? Object.keys(c.outputs) : [];
      for (var i = 0; i < oqs.length; i++) {
        if (qtyById[oqs[i]] && qtyById[oqs[i]].stage) return qtyById[oqs[i]].stage;
      }
      return stages[0].id;
    }

    var stageIds = {};
    var stageOrder = {};
    stages.forEach(function (s, idx) { stageIds[s.id] = true; stageOrder[s.id] = idx; });
    var firstSid = stages[0].id;
    var byStageComps = {};
    var byStageBoxOnly = {};
    var byStageBookkeeping = {};
    var byStageInputs = {};
    var inputQtys = [];
    stages.forEach(function (s) {
      byStageComps[s.id] = [];
      byStageBoxOnly[s.id] = [];
      byStageBookkeeping[s.id] = [];
      byStageInputs[s.id] = [];
    });

    qtys.forEach(function (q) {
      if (!q || !q.id) return;
      if (q.role === "input") {
        inputQtys.push(q);
      } else if (!prodOf[q.id]) {
        var sid = q.stage && stageIds[q.stage] ? q.stage : firstSid;
        byStageBoxOnly[sid].push(q);
      }
    });
    comps.forEach(function (c) {
      if (!c || !c.id) return;
      var sid = stageOfComp(c);
      if (!stageIds[sid]) sid = firstSid;
      var hasOutputs = c.outputs && Object.keys(c.outputs).length > 0;
      if (hasOutputs) byStageComps[sid].push(c);
      else byStageBookkeeping[sid].push(c);
    });

    // Place each input in the earliest phase that actually consumes it
    inputQtys.forEach(function (q) {
      var minIdx = null;
      comps.forEach(function (c) {
        if (!c || !c.id) return;
        var usesQ = false;
        Object.keys(c.outputs || {}).forEach(function (oq) {
          var ins = Array.isArray(c.outputs[oq]) ? c.outputs[oq] : [];
          if (ins.indexOf(q.id) >= 0) usesQ = true;
        });
        if (!usesQ && Array.isArray(c.prev_inputs) && c.prev_inputs.indexOf(q.id) >= 0) usesQ = true;
        if (usesQ) {
          var csid = stageOfComp(c);
          var ord = typeof stageOrder[csid] === "number" ? stageOrder[csid] : 0;
          if (minIdx === null || ord < minIdx) minIdx = ord;
        }
      });
      qtys.forEach(function (oq) {
        if (!oq || oq.role === "input" || prodOf[oq.id]) return;
        if (Array.isArray(oq.depends_on) && oq.depends_on.indexOf(q.id) >= 0) {
          var osid = oq.stage && stageIds[oq.stage] ? oq.stage : firstSid;
          var ord = typeof stageOrder[osid] === "number" ? stageOrder[osid] : 0;
          if (minIdx === null || ord < minIdx) minIdx = ord;
        }
      });
      var targetSid = minIdx !== null ? stages[minIdx].id : (q.stage && stageIds[q.stage] ? q.stage : firstSid);
      byStageInputs[targetSid].push(q);
    });

    // Global topological depth for clean horizontal-parallel grouping inside each stage
    var qtyDepth = {};
    var compDepth = {};
    inputQtys.forEach(function (q) { qtyDepth[q.id] = 0; });
    for (var pass = 0; pass < comps.length + qtys.length + 2; pass++) {
      var changed = false;
      comps.forEach(function (c) {
        if (!c.outputs || !Object.keys(c.outputs).length) return;
        var maxIn = 0;
        var oqs = Object.keys(c.outputs);
        oqs.forEach(function (oq) {
          var ins = Array.isArray(c.outputs[oq]) ? c.outputs[oq] : [];
          ins.forEach(function (iq) {
            if (typeof qtyDepth[iq] === "number" && qtyDepth[iq] > maxIn) maxIn = qtyDepth[iq];
          });
        });
        var d = maxIn + 1;
        if (compDepth[c.id] !== d) { compDepth[c.id] = d; changed = true; }
        oqs.forEach(function (oq) {
          if (qtyDepth[oq] !== d) { qtyDepth[oq] = d; changed = true; }
        });
      });
      qtys.forEach(function (q) {
        if (prodOf[q.id] || q.role === "input") return;
        var maxIn = 0;
        (q.depends_on || []).forEach(function (dep) {
          if (typeof qtyDepth[dep] === "number" && qtyDepth[dep] > maxIn) maxIn = qtyDepth[dep];
        });
        var d = maxIn + 1;
        if (qtyDepth[q.id] !== d) { qtyDepth[q.id] = d; changed = true; }
      });
      if (!changed) break;
    }

    var phaseList = [];
    var rowSeq = 0;
    stages.forEach(function (st) {
      var rows = [];
      if (byStageInputs[st.id].length) {
        rows.push({
          key: "row_in_" + st.id,
          stageId: st.id,
          isInputRow: true,
          isBookkeepingRow: false,
          comps: [],
          qtys: byStageInputs[st.id].slice(),
          prevRowQtyIds: {},
        });
      }
      // Group computations + box-only quantities in this stage by depth (splitting wide rows > 3)
      var depthBuckets = {};
      var depthKeys = [];
      function addBucket(d, kind, obj) {
        if (!depthBuckets[d]) { depthBuckets[d] = { comps: [], qtys: [] }; depthKeys.push(d); }
        if (kind === "c") depthBuckets[d].comps.push(obj);
        else depthBuckets[d].qtys.push(obj);
      }
      byStageComps[st.id].forEach(function (c) { addBucket(compDepth[c.id] || 1, "c", c); });
      byStageBoxOnly[st.id].forEach(function (q) { addBucket(qtyDepth[q.id] || 1, "q", q); });
      depthKeys.sort(function (a, b) { return a - b; });

      depthKeys.forEach(function (d) {
        var b = depthBuckets[d];
        if (b.comps.length <= 3) {
          var rowQtys = [];
          var seenQ = {};
          b.comps.forEach(function (c) {
            Object.keys(c.outputs || {}).forEach(function (oq) {
              if (qtyById[oq] && !seenQ[oq]) { seenQ[oq] = true; rowQtys.push(qtyById[oq]); }
            });
          });
          b.qtys.forEach(function (q) {
            if (!seenQ[q.id]) { seenQ[q.id] = true; rowQtys.push(q); }
          });
          rows.push({ key: "row_" + (++rowSeq), stageId: st.id, isInputRow: false, isBookkeepingRow: false, comps: b.comps, qtys: rowQtys });
        } else {
          for (var i = 0; i < b.comps.length; i += 3) {
            var sliceC = b.comps.slice(i, i + 3);
            var sliceQ = [];
            var sSeen = {};
            sliceC.forEach(function (c) {
              Object.keys(c.outputs || {}).forEach(function (oq) {
                if (qtyById[oq] && !sSeen[oq]) { sSeen[oq] = true; sliceQ.push(qtyById[oq]); }
              });
            });
            rows.push({ key: "row_" + (++rowSeq), stageId: st.id, isInputRow: false, isBookkeepingRow: false, comps: sliceC, qtys: sliceQ });
          }
          if (b.qtys.length) {
            rows.push({ key: "row_" + (++rowSeq), stageId: st.id, isInputRow: false, isBookkeepingRow: false, comps: [], qtys: b.qtys.slice() });
          }
        }
      });
      if (byStageBookkeeping[st.id].length) {
        rows.push({
          key: "row_bk_" + st.id,
          stageId: st.id,
          isInputRow: false,
          isBookkeepingRow: true,
          comps: byStageBookkeeping[st.id].slice(),
          qtys: [],
        });
      }
      phaseList.push({ stage: st, rows: rows });
    });

    // Record immediately preceding row qty IDs for quiet far-input cues
    var prevQ = {};
    phaseList.forEach(function (ph) {
      ph.rows.forEach(function (r) {
        r.prevRowQtyIds = Object.assign({}, prevQ);
        var nextPrev = {};
        r.qtys.forEach(function (q) { nextPrev[q.id] = true; });
        prevQ = nextPrev;
      });
    });

    return { phases: phaseList, qtyById: qtyById };
  }

  function recordMainlineLabel(rec, rmap) {
    var st = rec && rec.mainline;
    var ctx = rmap && rmap.mainline_context;
    if (!st || !st.digest || !ctx || !ctx.digest || st.digest === ctx.digest) return "";
    var names = Array.isArray(st.adopted) ? st.adopted.filter(Boolean) : [];
    var undone = Array.isArray(ctx.undone_digests) && ctx.undone_digests.indexOf(st.digest) >= 0;
    var prior = Array.isArray(ctx.prior_digests) && ctx.prior_digests.indexOf(st.digest) >= 0;
    var prefix = undone ? "已撤回的主线" : (prior ? "旧主线" : "另一条主线");
    return names.length ? prefix + "（" + names.join(" ＋ ") + "）" : prefix;
  }

  function changeStatusClass(ch) {
    var st = String((ch && ch.status) || "在试");
    if (ch && (ch.premise_conflict || ch.comparison_only || st === "仅作对照")) return "ref";
    if (ch && ch.needs_retest) return "try";
    if (st === "等你采纳") return "pass";
    return "try";
  }

  function changeStatusIcon(cls) {
    return cls === "pass" ? "✓" : (cls === "ref" ? "◇" : "◐");
  }

  function changeRightLabel(ch, cls) {
    if (cls === "pass") return "等你采纳";
    if (cls === "ref") return "仅作对照";
    return String((ch && ch.summary) || (ch && ch.status) || "在试");
  }

  function anchorChangesToRows(rmap, phases) {
    var changes = Array.isArray(rmap.changes) ? rmap.changes : [];
    var open = changes.filter(function (c) { return c && c.id && OPEN_CHANGE_STATUSES[c.status] && !(rmap.hidden_change_ids || []).includes(c.id); });
    var closed = changes.filter(function (c) { return c && c.id && !OPEN_CHANGE_STATUSES[c.status]; });
    var openById = {};
    open.forEach(function (c) { openById[c.id] = c; });

    var itemToRow = {};
    var compNameToRow = {};
    var qtyNameToRow = {};
    var lastRowKey = null;
    phases.forEach(function (ph) {
      ph.rows.forEach(function (r) {
        lastRowKey = r.key;
        r.comps.forEach(function (c) { itemToRow[c.id] = r.key; compNameToRow[c.name] = r.key; });
        r.qtys.forEach(function (q) { itemToRow[q.id] = r.key; qtyNameToRow[q.name] = r.key; });
      });
    });

    function targetRowOf(ch) {
      var refs = [].concat(ch.replaces || [], ch.removes || []);
      (ch.blocks || []).forEach(function (b) { if (b && b.adds_to) refs.push(b.adds_to); });
      for (var i = 0; i < refs.length; i++) {
        var r = String(refs[i] || "").trim();
        if (itemToRow[r]) return itemToRow[r];
        if (compNameToRow[r]) return compNameToRow[r];
        if (qtyNameToRow[r]) return qtyNameToRow[r];
      }
      return lastRowKey || "_unanchored";
    }

    var rowChanges = {};
    var childOf = {};
    var roots = [];
    open.forEach(function (ch) {
      var parentId = ch.on && openById[ch.on] ? ch.on : "";
      if (parentId) {
        if (!childOf[parentId]) childOf[parentId] = [];
        childOf[parentId].push(ch);
      } else {
        roots.push(ch);
      }
    });

    function appendWithKids(rk, ch, isKid) {
      if (!rowChanges[rk]) rowChanges[rk] = [];
      rowChanges[rk].push({ ch: ch, isKid: Boolean(isKid) });
      (childOf[ch.id] || []).forEach(function (kid) {
        // Place child right under its parent if same row, else on its own target row with kid cue
        var kr = targetRowOf(kid);
        appendWithKids(kr === rk ? rk : kr, kid, true);
      });
    }

    roots.forEach(function (ch) { appendWithKids(targetRowOf(ch), ch, false); });
    return { open: open, closed: closed, openById: openById, rowChanges: rowChanges };
  }

  function mountRouteMap(container, initialPayload, opts) {
    var options = Object.assign({ readOnly: false, isPhone: false }, opts || {});
    var state = {
      payload: initialPayload || {},
      selChange: null, selItem: null, listRow: null,
      askAdopt: null, askUndo: null, adopting: false, adoptError: "",
      foldClosed: false, openHidden: false, expandedNotes: {}, expandedIssues: false, dismissedFinId: "",
      editingFixed: false, fixedDraft: [], fixedSaving: false, fixedError: "",
      editingBranch: false, branchDraft: "", branchSaving: false, branchError: "",
      reviewBusy: false, reviewError: "", fetchedFigs: {}, figureBlobUris: {},
    };

    var shell = document.createElement("div");
    shell.className = "rm-shell";
    var wrap = document.createElement("div");
    wrap.className = "rm-wrap";
    shell.appendChild(wrap);
    container.innerHTML = "";
    container.appendChild(shell);

    function currentMap() {
      var p = state.payload || {};
      if (p.map && typeof p.map === "object") return p.map;
      if (p.pending_review && p.pending_review.map && typeof p.pending_review.map === "object") {
        return p.pending_review.map;
      }
      return null;
    }

    function currentMapId() {
      var p = state.payload || {};
      var m = currentMap();
      return String(p.map_id || (m && m.map_id) || "");
    }

    function notifyPaneVisibility() {
      if (typeof options.onPaneChange === "function") {
        options.onPaneChange(Boolean(state.selChange || state.selItem || state.listRow));
      }
    }

    function isNarrow() {
      var w = (shell && shell.clientWidth) || (globalScope && globalScope.innerWidth) || 1200;
      return w <= 1080;
    }

    function getFigureUris() {
      var base = Object.assign({}, (state.payload && state.payload.figure_uris) || {});
      Object.keys(state.figureBlobUris).forEach(function (k) { base[k] = state.figureBlobUris[k]; });
      return base;
    }

    function maybeFetchMissingFigures(rmap, mdText) {
      if (typeof options.onFetchFigure !== "function" || !rmap || !rmap.figures || !mdText) return;
      var uris = getFigureUris();
      var re = /!\[[^\]]*\]\(fig:([^)]+)\)/g;
      var m;
      while ((m = re.exec(mdText)) !== null) {
        var fid = m[1].trim();
        if (!fid || uris[fid] || state.fetchedFigs[fid] || !rmap.figures[fid]) continue;
        state.fetchedFigs[fid] = true;
        (function (figureId, sha) {
          Promise.resolve(options.onFetchFigure(figureId, sha, currentMapId()))
            .then(function (uri) {
              if (uri && typeof uri === "string") {
                state.figureBlobUris[figureId] = uri;
                draw();
              }
            })
            .catch(function () {});
        })(fid, String(rmap.figures[fid].sha256 || ""));
      }
    }

    function renderChangeCard(ch, isKid) {
      var cls = changeStatusClass(ch);
      var icon = changeStatusIcon(cls);
      var lbl = changeRightLabel(ch, cls);
      var on = state.selChange === ch.id ? " on" : "";
      var kid = (isKid ? " kid" : "") + (lbl.length > 6 ? " summary" : "");
      var retestHtml = ch.needs_retest ? '<span class="rm-w">对照已换，数字要重测</span>' : "";
      return (
        '<button type="button" class="rm-c ' + cls + kid + on + '" data-a="sel-ch" data-k="' + esc(ch.id) + '">' +
        "<i>" + icon + "</i>" +
        '<span class="rm-n">' + renderMathHtml(ch.name || ch.id) + "</span>" +
        "<em>" + esc(lbl) + "</em>" +
        retestHtml +
        "</button>"
      );
    }

    function renderTopBar(rmap) {
      var p = state.payload || {};
      var maps = Array.isArray(p.maps) ? p.maps : [];
      var activeId = currentMapId();
      var isIdeal = (rmap && rmap.kind === "ideal") || p.kind === "ideal";
      var ip = p.ideal_progress;
      var parts = [];

      if (typeof options.onClose === "function") {
        parts.push('<button type="button" class="rm-back" data-a="close-page">← 返回</button>');
      }
      if (maps.length > 0) {
        maps.forEach(function (m) {
          var isOn = String(m.id || "") === activeId;
          var dot = (Number(m.waiting || 0) > 0 || Number(m.ready_changes || 0) > 0) ? '<span class="rm-dot" title="有待处理项"></span>' : "";
          parts.push(
            '<button type="button" class="rm-tab' + (isOn ? " on" : "") + '" data-a="tab" data-k="' + esc(m.id || "") + '">' +
            esc(m.name || (m.kind === "ideal" ? "理想图" : "当前图")) + dot +
            "</button>"
          );
        });
      } else if (rmap) {
        parts.push('<button type="button" class="rm-tab on" data-a="noop">' + esc(isIdeal ? "理想图" : "当前图") + "</button>");
      }

      if (!isIdeal && ip && ip.ideal_map_id) {
        var gapTxt = ip.total_steps ? ("已确认 " + Number(ip.done_steps || 0) + " / " + Number(ip.total_steps) + " 步 ›") : "查看理想图 ›";
        if (ip.unmatched && ip.unmatched.length) gapTxt = ip.unmatched.length + " 条目标待核对 ›";
        parts.push('<button type="button" class="rm-gap" data-a="tab" data-k="' + esc(ip.ideal_map_id) + '">' + esc(gapTxt) + "</button>");
      }
      if (!options.isPhone && typeof options.onRefresh === "function") {
        parts.push('<button type="button" class="rm-icon-btn" data-a="refresh" title="刷新决策图">刷新</button>');
      }
      return '<div class="rm-top">' + parts.join("") + "</div>";
    }

    function renderHeader(rmap) {
      var p = state.payload || {};
      var nums = (rmap && rmap.numbers) || {};
      var isIdeal = rmap && rmap.kind === "ideal";
      var titleStr = rmap ? expandPlaceholders(rmap.title || p.card_name || p.card_id || "决策图", nums) : (p.card_name || "决策图");
      var caseStr = (!isIdeal && rmap && rmap.case) ? expandPlaceholders(rmap.case, nums) : "";

      var fixed = Array.isArray(p.fixed) ? p.fixed : (rmap && Array.isArray(rmap.fixed) ? rmap.fixed : []);
      var preBody = fixed.length
        ? '<ol>' + fixed.map(function (ln) { return "<li>" + renderMathHtml(ln) + "</li>"; }).join("") + "</ol>"
        : "";
      var editFixedBtn = (!options.readOnly && typeof options.onSaveFixed === "function")
          ? '<button type="button" class="rm-inline-link" data-a="edit-fixed">' + (state.editingFixed ? "收起" : "编辑前提") + "</button>"
        : "";

      var branchHtml = "";
      if (rmap && !isIdeal) {
        var br = String(rmap.branch || "").trim();
        var editBrBtn = (!options.readOnly && typeof options.onSetBranch === "function")
          ? '<button type="button" class="rm-inline-link" data-a="edit-branch">' + (br ? "改分支" : "设分支") + "</button>"
          : "";
        branchHtml = br
          ? '<span class="rm-branch-pill">推送分支 <code>' + esc(br) + "</code>" + editBrBtn + "</span>"
          : '<span class="rm-branch-pill missing">未设推送分支' + editBrBtn + "</span>";
      }

      var editorHtml = "";
      if (state.editingFixed && !options.readOnly) {
        var rowsHtml = (state.fixedDraft.length ? state.fixedDraft : [""])
          .map(function (ln, i) {
            return (
              '<div class="rm-editor-row">' +
              '<input type="text" data-fixed-idx="' + i + '" value="' + esc(ln) + '" placeholder="输入一条不可动摇的前提">' +
              '<button type="button" class="rm-icon-btn" data-a="fixed-del" data-k="' + i + '">删</button>' +
              "</div>"
            );
          })
          .join("");
        editorHtml +=
          '<div class="rm-editor"><b>编辑前提（当前图和理想图共用）</b>' +
          '<div style="margin-top:8px">' + rowsHtml + "</div>" +
          (state.fixedError ? '<p class="rm-warn">' + esc(state.fixedError) + "</p>" : "") +
          '<div class="rm-editor-actions">' +
          '<button type="button" class="rm-btn soft half" data-a="fixed-add">＋ 加一条</button>' +
          '<button type="button" class="rm-btn half" data-a="fixed-save"' + (state.fixedSaving ? " disabled" : "") + ">" + (state.fixedSaving ? "保存中…" : "保存前提") + "</button>" +
          '<button type="button" class="rm-btn soft half" data-a="fixed-cancel">取消</button>' +
          "</div></div>";
      }
      if (state.editingBranch && !options.readOnly) {
        editorHtml +=
          '<div class="rm-editor"><b>设置当前图推送分支（不能是 main 或 master）</b>' +
          '<div class="rm-editor-row" style="margin-top:8px">' +
          '<input type="text" id="rm-branch-input" value="' + esc(state.branchDraft) + '" placeholder="例如：exp/fast-pricing">' +
          "</div>" +
          (state.branchError ? '<p class="rm-warn">' + esc(state.branchError) + "</p>" : "") +
          '<div class="rm-editor-actions">' +
          '<button type="button" class="rm-btn half" data-a="branch-save"' + (state.branchSaving ? " disabled" : "") + ">" + (state.branchSaving ? "保存中…" : "保存分支") + "</button>" +
          '<button type="button" class="rm-btn soft half" data-a="branch-cancel">取消</button>' +
          "</div></div>";
      }

      var open = state.expandedNotes[currentMapId()] || false;
      var label = (caseStr ? "工况 · " : "") + "固定前提 " + fixed.length;
      return '<div class="rm-title-row"><h1>' + renderMathHtml(titleStr) + "</h1></div>" +
        '<div class="rm-meta-bar"><button class="rm-meta-toggle" type="button" data-a="notes" aria-expanded="' + open + '">' +
        (open ? "▾ " : "▸ ") + label + "</button>" + editFixedBtn + branchHtml + "</div>" +
        (open ? '<div class="rm-pre">' + (caseStr ? '<p class="rm-case">' + esc(caseStr) + "</p>" : "") +
        (preBody || "暂无固定前提") + "</div>" : "") + editorHtml;
    }

    function renderPendingReviewStrip() {
      var pr = state.payload && state.payload.pending_review;
      if (!pr || typeof pr !== "object") return "";
      var kindLbl = pr.proposal_kind === "first_map"
        ? "首次提交决策图"
        : (pr.proposal_kind === "ideal_edit" ? "调整理想图方向" : "只改画法，方法不变");
      var btns = (!options.readOnly && typeof options.onAcceptProposal === "function")
        ? '<button type="button" class="rm-btn half" data-a="rev-accept"' + (state.reviewBusy ? " disabled" : "") + ">" + (state.reviewBusy ? "处理中…" : "确认生效") + "</button>" +
          '<button type="button" class="rm-btn soft half" data-a="rev-reject"' + (state.reviewBusy ? " disabled" : "") + ">退回</button>"
        : '<div class="rm-strip-note">请在电脑端确认或退回这份修订。</div>';
      return (
        '<div class="rm-strip review">' +
        "<b>待确认：" + esc(kindLbl) + (pr.title ? " · " + esc(pr.title) : "") + "</b>" +
        (pr.why ? '<div class="rm-strip-note">' + esc(pr.why) + "</div>" : "") +
        '<div class="rm-strip-note">此确认只更新决策图，不授代码改写或推送权限。</div>' +
        (state.reviewError ? '<p class="rm-warn">' + esc(state.reviewError) + "</p>" : "") +
        btns +
        "</div>"
      );
    }

    function renderAdoptionStrip(rmap) {
      if (!rmap || rmap.kind === "ideal") return "";
      var adp = rmap.adoption;
      if (!adp || typeof adp !== "object") return "";
      if (adp.completed && state.dismissedFinId === adp.id) return "";
      var names = (Array.isArray(adp.change_names) && adp.change_names.length ? adp.change_names : adp.change_ids || []).join(" ＋ ");
      var br = String(adp.branch || rmap.branch || "");
      var saidHtml = adp.user_said ? '<div class="rm-strip-note">确认原话' + (adp.user_said_at ? '（' + esc(adp.user_said_at) + '）' : '') + '：「' + esc(adp.user_said) + "」</div>" : "";

      if (adp.blocked) {
        return (
          '<div class="rm-strip stop">' +
          "<b>停下了，没有推送：" + esc(names) + "</b>" +
          "<div>" + esc(endStop(adp.blocked_reason || "对照未通过或遇到阻碍")) + "主线决定保留，等你看。</div>" +
          saidHtml +
          "</div>"
        );
      }
      if (adp.completed) {
        return (
          '<div class="rm-strip fin">' +
          '<div class="rm-strip-head"><b>已落实：' + esc(names) + '</b><button type="button" class="rm-icon-btn" data-a="dismiss-fin" data-k="' + esc(adp.id || "") + '">知道了</button></div>' +
          "<div>代码已推送到 <b>" + esc(br) + "</b>，图上的数字已换成「主干实测」。</div>" +
          saidHtml +
          "</div>"
        );
      }
      var labels = ["已采纳", "改写主干", "跑对照", "推送 " + br];
      var undo = rmap.undo_adoption, action = "";
      if (!undo && adp.stage === "已采纳" && adp.map_revision_after) action = '<span class="rm-strip-note">采纳后主线已有改动，暂不能撤回。</span>';
      if (undo && typeof options.onAdoptChange === "function") {
        action = state.askUndo === undo.ref
          ? '<div class="rm-strip-note">撤回「' + esc(undo.names.join(" ＋ ")) + '」？恢复上次采纳前的图和候选，保留历史，不操作代码。</div>' +
            '<button class="rm-btn" data-a="undo-yes"' + (state.adopting ? " disabled" : "") + '>确认撤回</button> <button class="rm-btn soft" data-a="undo-no">取消</button>' +
            (state.adoptError ? '<p class="rm-warn">' + esc(state.adoptError) + '</p>' : "")
          : '<button class="rm-btn soft" data-a="undo-ask">撤回上次采纳</button>';
      }
      var curIdx = STAGE_ORDER.indexOf(String(adp.stage || "已采纳"));
      if (curIdx < 0) curIdx = 0;
      var stepsHtml = labels
        .map(function (lb, i) {
          var done = i <= curIdx;
          var next = i === curIdx + 1;
          return '<span class="' + (done ? "d" : (next ? "n" : "")) + '">' + (done ? "✓ " : "") + esc(lb) + "</span>";
        })
        .join("");
      return (
        '<div class="rm-strip">' +
        '<div class="rm-strip-head"><b>' + esc(names) + "：代码待换</b>" + action + "</div>" +
        '<div class="rm-st">' + stepsHtml + "</div>" +
        saidHtml +
        '<div class="rm-strip-note">图上的新数字暂时标为「采纳依据」，对照通过后换成「主干实测」。软件只记录走到哪一步，不给主对话发消息。</div>' +
        "</div>"
      );
    }

    function activePreview() {
      if (!state.selChange) return null;
      var pvs = (state.payload && state.payload.change_previews) || {};
      var pv = pvs[state.selChange];
      if (!pv || pv.ok === false) return null;
      return pv;
    }

    function previewDataOf(pv) {
      if (!pv) return null;
      var pm = pv.preview_map && typeof pv.preview_map === "object" ? pv.preview_map : null;
      return {
        quantities: pv.preview_quantities || (pm && pm.quantities) || null,
        computations: pv.preview_computations || (pm && pm.computations) || null,
        stages: pv.preview_stages || (pm && pm.stages) || null,
        numbers: pv.preview_numbers || (pm && pm.numbers) || null,
        resultSummary: pv.preview_result_summary || (pm && pm.result_summary) || null,
      };
    }

    function sortRecordsNewestFirst(list) {
      return (Array.isArray(list) ? list : [])
        .map(function (r, idx) { return { r: r, idx: idx }; })
        .sort(function (a, b) {
          var da = String((a.r && a.r.date) || "");
          var db = String((b.r && b.r.date) || "");
          if (da !== db) return db.localeCompare(da);
          return b.idx - a.idx;
        })
        .map(function (x) { return x.r; });
    }

    function buildAnchorMaps(pv) {
      var onComp = {};
      var onQty = {};
      var diff = pv && pv.diff ? pv.diff : null;
      var anchors = diff && diff.new_comp_anchors ? diff.new_comp_anchors : null;
      if (anchors && typeof anchors === "object") {
        Object.keys(anchors).forEach(function (ncid) {
          var a = anchors[ncid];
          if (!a) return;
          if (a.on_comp) {
            if (!onComp[a.on_comp]) onComp[a.on_comp] = [];
            onComp[a.on_comp].push(ncid);
          } else if (a.on_qty) {
            if (!onQty[a.on_qty]) onQty[a.on_qty] = [];
            onQty[a.on_qty].push(ncid);
          }
        });
      } else if (diff && diff.replaced_comps) {
        var placed = {};
        Object.keys(diff.replaced_comps).forEach(function (rc) {
          (diff.replaced_comps[rc] || []).forEach(function (ncid) {
            if (!placed[ncid]) {
              placed[ncid] = true;
              if (!onComp[rc]) onComp[rc] = [];
              onComp[rc].push(ncid);
            }
          });
        });
      }
      return { onComp: onComp, onQty: onQty };
    }

    function fmtOpLineWithMap(cobj, numMap, basis) {
      var tDisp = "";
      var tBasis = false;
      if (cobj.time && numMap[cobj.time]) {
        tDisp = fmtMeasuredNumber(numMap[cobj.time]);
        tBasis = Boolean(basis[cobj.time] && basis[cobj.time].status === "采纳依据");
      } else if (cobj.time_note) {
        tDisp = String(cobj.time_note);
      }
      return (
        renderMathHtml(cobj.name || cobj.id) +
        (tDisp ? " <b>" + esc(tDisp) + "</b>" : "") +
        (tBasis ? '<span class="rm-tag basis">采纳依据</span>' : "")
      );
    }

    function renderOpCell(comp, rmap, pv, timeInfo, anchorMaps) {
      var nums = rmap.numbers || {};
      var basis = rmap.basis_numbers || {};
      var adp = rmap.adoption;
      var activePending = adp && !adp.completed;
      var pendingSteps = activePending && Array.isArray(adp.affected_step_ids) ? adp.affected_step_ids : [];

      var diff = pv && pv.diff ? pv.diff : null;
      var pvd = previewDataOf(pv);
      var prevCompsById = {};
      if (pvd && Array.isArray(pvd.computations)) {
        pvd.computations.forEach(function (c) { if (c && c.id) prevCompsById[c.id] = c; });
      }
      var prevNums = (pvd && pvd.numbers) || nums;

      var inner = "";
      var isReplaced = Boolean(diff && diff.replaced_comps && diff.replaced_comps[comp.id]);
      var isRemoved = Boolean(diff && Array.isArray(diff.removed_comps) && diff.removed_comps.indexOf(comp.id) >= 0);
      var anchoredNew = (anchorMaps && anchorMaps.onComp && anchorMaps.onComp[comp.id]) || [];
      var addedIds = diff && diff.adds_to && diff.adds_to[comp.id];

      if (isReplaced || isRemoved) {
        inner = '<span class="rm-old">' + fmtOpLineWithMap(comp, nums, basis) + "</span>";
        if (anchoredNew.length) {
          anchoredNew.forEach(function (nid) {
            var nc = prevCompsById[nid];
            if (nc) inner += '<span class="rm-new">' + fmtOpLineWithMap(nc, prevNums, basis) + "</span>";
          });
        } else if (!isReplaced) {
          inner += '<span class="rm-new">（去掉）</span>';
        }
      } else {
        inner = "<span>" + fmtOpLineWithMap(comp, nums, basis) + "</span>";
      }

      if (addedIds && addedIds.length) {
        addedIds.forEach(function (aid) {
          var ac = prevCompsById[aid];
          if (ac) inner += '<span class="rm-new">＋ ' + fmtOpLineWithMap(ac, prevNums, basis) + "</span>";
        });
      }

      var badge = pendingSteps.indexOf(comp.id) >= 0 ? '<span class="rm-tag">代码待换</span>' : "";
      var hot = timeInfo && timeInfo.bottleneckId === comp.id ? " hot" : "";
      var selCls = state.selItem === comp.id ? " sel" : "";

      var cueHtml = "";
      if (Array.isArray(comp.prev_inputs) && comp.prev_inputs.length) {
        var qMap = {};
        (rmap.quantities || []).forEach(function (q) { if (q && q.id) qMap[q.id] = q.name || q.id; });
        var pNames = comp.prev_inputs.map(function (id) { return qMap[id] || id; }).join("、");
        cueHtml = '<span class="rm-cue">↺ 上一轮：' + esc(pNames) + "</span>";
      }

      return (
        '<div class="rm-op' + hot + '">' +
        '<button type="button" class="rm-op-btn' + selCls + '" data-a="sel-item" data-k="' + esc(comp.id) + '">' +
        inner + badge + cueHtml +
        "</button></div>"
      );
    }

    function renderAddedOpCell(nc, rmap, pv) {
      var nums = rmap.numbers || {};
      var basis = rmap.basis_numbers || {};
      var pvd = previewDataOf(pv);
      var prevNums = (pvd && pvd.numbers) || nums;
      return (
        '<div class="rm-op added">' +
        '<div class="rm-op-btn"><span class="rm-new">' + fmtOpLineWithMap(nc, prevNums, basis) + "</span></div>" +
        "</div>"
      );
    }

    function renderBookkeepingRow(row, rmap, pv, anchorMaps) {
      var nums = rmap.numbers || {};
      var basis = rmap.basis_numbers || {};
      var adp = rmap.adoption;
      var activePending = adp && !adp.completed;
      var pendingSteps = activePending && Array.isArray(adp.affected_step_ids) ? adp.affected_step_ids : [];
      var diff = pv && pv.diff ? pv.diff : null;
      var pvd = previewDataOf(pv);
      var prevCompsById = {};
      if (pvd && Array.isArray(pvd.computations)) {
        pvd.computations.forEach(function (c) { if (c && c.id) prevCompsById[c.id] = c; });
      }
      var prevNums = (pvd && pvd.numbers) || nums;

      var itemsHtml = row.comps.map(function (comp) {
        var isReplaced = Boolean(diff && diff.replaced_comps && diff.replaced_comps[comp.id]);
        var isRemoved = Boolean(diff && Array.isArray(diff.removed_comps) && diff.removed_comps.indexOf(comp.id) >= 0);
        var anchoredNew = (anchorMaps && anchorMaps.onComp && anchorMaps.onComp[comp.id]) || [];
        var inner = "";
        if (isReplaced || isRemoved) {
          inner = '<span class="rm-old">' + fmtOpLineWithMap(comp, nums, basis) + "</span>";
          anchoredNew.forEach(function (nid) {
            var nc = prevCompsById[nid];
            if (nc) inner += ' <span class="rm-new">' + fmtOpLineWithMap(nc, prevNums, basis) + "</span>";
          });
        } else {
          inner = "<span>" + fmtOpLineWithMap(comp, nums, basis) + "</span>";
        }
        var badge = pendingSteps.indexOf(comp.id) >= 0 ? '<span class="rm-tag">代码待换</span>' : "";
        var selCls = state.selItem === comp.id ? " sel" : "";
        return (
          '<button type="button" class="rm-bk-btn' + selCls + '" data-a="sel-item" data-k="' + esc(comp.id) + '">' +
          inner + badge +
          "</button>"
        );
      }).join('<span class="rm-bk-sep">·</span>');

      return '<div class="rm-bk-line"><span class="rm-bk-lbl">另有</span>' + itemsHtml + "</div>";
    }

    function renderQtyBox(q, rmap, pv) {
      var nums = rmap.numbers || {};
      var diff = pv && pv.diff ? pv.diff : null;
      var pvd = previewDataOf(pv);
      var prevNums = (pvd && pvd.numbers) || nums;
      var prevQty = pvd && Array.isArray(pvd.quantities)
        ? pvd.quantities.find(function (x) { return x && x.id === q.id; })
        : null;

      var isStruck = Boolean(diff && Array.isArray(diff.struck_qty_ids) && diff.struck_qty_ids.indexOf(q.id) >= 0);
      var isMissing = Boolean(diff && Array.isArray(diff.missing_qty_ids) && diff.missing_qty_ids.indexOf(q.id) >= 0);

      var cls = "rm-box";
      if (q.role === "input") cls += " in";
      else if (q.role === "result") cls += " res";
      else if (q.role === "approx" || q.role === "approx_major") cls += " approx";
      if (isMissing) {
        cls += " miss";
      } else if (isStruck) {
        cls += " gone";
      } else if (diff && (
        (Array.isArray(diff.modified_qtys) && diff.modified_qtys.indexOf(q.id) >= 0) ||
        (Array.isArray(diff.added_qtys) && diff.added_qtys.indexOf(q.id) >= 0)
      )) {
        cls += " chg";
      }
      if (state.selItem === q.id) cls += " sel";

      var subHtml = "";
      if (q.role === "result") {
        var allResQtys = (rmap.quantities || []).filter(function (x) { return x && x.role === "result"; });
        var curMs = Array.isArray(q.result_metrics) ? q.result_metrics : [];
        var nxtMs = prevQty && Array.isArray(prevQty.result_metrics) ? prevQty.result_metrics : curMs;
        if (curMs.length) {
          var showIdx = curMs.map(function (_, i) { return i; });
          if (allResQtys.length > 1 && curMs.length >= allResQtys.length) {
            var qn = String(q.name || "");
            var matchedIdx = showIdx.filter(function (i) {
              var lb = String((curMs[i] && curMs[i].label) || "");
              return lb && qn && (qn.indexOf(lb.replace(/误差$/, "")) >= 0 || lb.indexOf(qn) >= 0);
            });
            if (matchedIdx.length) showIdx = matchedIdx;
          }
          var parts = showIdx.map(function (idx) {
            var cm = curMs[idx];
            var nm = nxtMs[idx] || cm;
            var oldV = formatMetricDisplay(Object.assign({}, cm, { label: showIdx.length === 1 && allResQtys.length > 1 ? "" : cm.label }), nums);
            var newV = formatMetricDisplay(Object.assign({}, nm, { label: showIdx.length === 1 && allResQtys.length > 1 ? "" : nm.label }), prevNums);
            if (pv && oldV !== newV) return "<s>" + esc(oldV) + "</s> " + esc(newV);
            return esc(oldV);
          });
          subHtml = "<small>" + parts.join(" · ") + "</small>";
        } else if (Array.isArray(rmap.result_summary) && rmap.result_summary.length) {
          var curRS = rmap.result_summary;
          var nxtRS = (pvd && Array.isArray(pvd.resultSummary) && pvd.resultSummary.length && pvd.resultSummary) || curRS;
          var rparts = curRS.slice(0, 2).map(function (cm, idx) {
            var oldS = formatMetricDisplay(cm, nums);
            var newS = nxtRS[idx] ? formatMetricDisplay(nxtRS[idx], prevNums) : oldS;
            return (pv && oldS !== newS) ? ("<s>" + esc(oldS) + "</s> " + esc(newS)) : esc(oldS);
          });
          subHtml = "<small>" + rparts.join(" · ") + "</small>";
        }
      } else if (q.error_note && q.error_note.text) {
        var curErr = expandPlaceholders(q.error_note.text, nums);
        var nxtErr = prevQty && prevQty.error_note && prevQty.error_note.text
          ? expandPlaceholders(prevQty.error_note.text, prevNums)
          : (prevQty && !prevQty.error_note ? "无近似误差" : curErr);
        subHtml = "<small>" + (pv && !isStruck && !isMissing && curErr !== nxtErr ? ("<s>" + esc(curErr) + "</s> " + esc(nxtErr)) : esc(curErr)) + "</small>";
      }

      var missBadge = isMissing ? '<span class="rm-tag miss-tag">缺</span>' : "";
      return (
        '<button type="button" class="' + cls + '" data-a="sel-item" data-k="' + esc(q.id) + '">' +
        "<span>" + renderMathHtml(q.name || q.id) + missBadge + "</span>" +
        subHtml +
        "</button>"
      );
    }

    function renderCurrentFlow(rmap) {
      var pv = activePreview();
      var timeInfo = computeTimeSummary(rmap);
      var built = buildStageRows(rmap);
      var anchored = anchorChangesToRows(rmap, built.phases);
      var anchorMaps = buildAnchorMaps(pv);
      var nums = rmap.numbers || {};
      var diff = pv && pv.diff ? pv.diff : null;
      var stageAfter = diff && diff.stage_times_after ? diff.stage_times_after : null;
      var pvd = previewDataOf(pv);
      var prevCompsById = {};
      if (pvd && Array.isArray(pvd.computations)) {
        pvd.computations.forEach(function (c) { if (c && c.id) prevCompsById[c.id] = c; });
      }

      var html = ['<div class="rm-flow">'];
      built.phases.forEach(function (ph, phIdx) {
        var st = ph.stage;
        var stVal = stageAfter && Object.prototype.hasOwnProperty.call(stageAfter, st.id)
          ? stageAfter[st.id]
          : (timeInfo.byStage && Object.prototype.hasOwnProperty.call(timeInfo.byStage, st.id) ? timeInfo.byStage[st.id] : null);
        var stTimeStr = "";
        if (stVal === "待测") {
          stTimeStr = "待测";
        } else if (typeof stVal === "number" && stVal > 0) {
          stTimeStr = fmtStageSec(stVal, timeInfo.unit);
        } else if (!stageAfter && st.time && nums[st.time] && !nums[st.time].formula) {
          stTimeStr = fmtMeasuredNumber(nums[st.time]);
        }
        var stSub = st.subtitle || st.note || "";

        html.push(
          '<div class="rm-phase" tabindex="-1" role="heading" aria-level="2" aria-label="' + esc([st.name || st.id, stTimeStr, expandPlaceholders(stSub, nums)].filter(Boolean).join(" ")) +
          '" data-phase="' + phIdx + '"><i class="rm-no">' + String(phIdx + 1).padStart(2, "0") + '</i><b>' + renderMathHtml(st.name || st.id) +
          "</b>" + (stTimeStr ? '<strong>' + esc(stTimeStr) + "</strong>" : "") +
          (stSub ? "<span>" + esc(expandPlaceholders(stSub, nums)) + "</span>" : "") +
          "</div>"
        );
        html.push(phIdx === 0 ? '<div class="rm-h2">改动 ' + anchored.open.length + "</div>" : "<div></div>");

        ph.rows.forEach(function (row, rIdx) {
          var isEnd = rIdx === ph.rows.length - 1;
          var rowCls = "rm-row" + (rIdx === 0 ? " first-in-phase" : "") + (isEnd ? " end" : "") + (row.isBookkeepingRow ? " rm-bk-row" : "");
          var contentHtml = "";
          if (row.isBookkeepingRow) {
            contentHtml = renderBookkeepingRow(row, rmap, pv, anchorMaps);
          } else {
            var extraNewComps = [];
            row.qtys.forEach(function (q) {
              (anchorMaps.onQty[q.id] || []).forEach(function (ncid) {
                if (prevCompsById[ncid]) extraNewComps.push(prevCompsById[ncid]);
              });
            });
            var totalOps = row.comps.length + extraNewComps.length;
            var opsHtml = "";
            if (totalOps > 0) {
              var opGrid = totalOps === 2 ? " two" : (totalOps === 3 ? " three" : (totalOps > 3 ? " many" : ""));
              opsHtml =
                '<div class="rm-ops' + opGrid + '">' +
                row.comps.map(function (c) { return renderOpCell(c, rmap, pv, timeInfo, anchorMaps); }).join("") +
                extraNewComps.map(function (nc) { return renderAddedOpCell(nc, rmap, pv); }).join("") +
                "</div>";
            }
            var boxGrid = row.qtys.length === 2 ? " two" : (row.qtys.length > 2 ? " multi" : "");
            var boxesHtml = row.qtys.length
              ? '<div class="rm-boxes' + boxGrid + '">' + row.qtys.map(function (q) { return renderQtyBox(q, rmap, pv); }).join("") + "</div>"
              : "";
            contentHtml = opsHtml + boxesHtml;
          }

          var chEntries = anchored.rowChanges[row.key] || [];
          var readyCnt = chEntries.filter(function (e) { return changeStatusClass(e.ch) === "pass"; }).length;
          var chipsHtml = chEntries.length
            ? '<div class="rm-chips"><button type="button" class="rm-chip' + (readyCnt ? " p" : "") + '" data-a="list-row" data-k="' + esc(row.key) + '">' +
              chEntries.length + " 条改动" + (readyCnt ? " · " + readyCnt + " 条等你采纳" : "") +
              "</button></div>"
            : "";

          html.push('<div class="' + rowCls + '" id="rm-' + esc(row.key) + '">' + contentHtml + chipsHtml + "</div>");
          html.push('<div class="rm-side">' + chEntries.map(function (e) { return renderChangeCard(e.ch, e.isKid); }).join("") + "</div>");
        });
      });

      // Unanchored open changes if any
      var unanch = anchored.rowChanges["_unanchored"] || [];
      if (unanch.length) {
        html.push("<div></div>");
        html.push('<div class="rm-side">' + unanch.map(function (e) { return renderChangeCard(e.ch, e.isKid); }).join("") + "</div>");
      }

      if (anchored.closed.length) {
        html.push("<div></div>");
        html.push('<button type="button" class="rm-fold" data-a="fold">已结束 ' + anchored.closed.length + " 条 " + (state.foldClosed ? "▾" : "▸") + "</button>");
        if (state.foldClosed) {
          html.push(
            '<ul class="rm-done">' +
            anchored.closed.map(function (ch) {
              return '<li><button type="button" class="rm-done-btn" data-a="sel-ch" data-k="' + esc(ch.id) + '">' +
                esc(ch.name || ch.id) + "　" + esc(ch.status || "已结束") +
                "</button></li>";
            }).join("") +
            "</ul>"
          );
        }
      }

      html.push("</div>");
      var nav = built.phases.map(function (ph, i) {
        return '<button type="button" data-a="phase" data-k="' + i + '"><i class="rm-no">' +
          String(i + 1).padStart(2, "0") + '</i>' + renderMathHtml(ph.stage.name || ph.stage.id) + '</button>';
      }).join("");
      var ready = anchored.open.filter(function (ch) { return changeStatusClass(ch) === "pass"; });
      var overview = '<nav class="rm-index" aria-label="定位阶段">' + nav + '</nav>' +
        (ready.length ? '<div class="rm-decide"><b>等你采纳 · ' + ready.length + '</b>' +
         ready.map(function (ch) { return '<button type="button" data-a="locate" data-k="' + esc(ch.id) + '">' +
           renderMathHtml(ch.name || ch.id) + ' ↗</button>'; }).join("") + '</div>' : "");
      return { html: html.join(""), anchored: anchored, overview: overview };
    }

    function renderPanel(rmap, anchored, overview) {
      var nums = (rmap && rmap.numbers) || {};
      var basis = (rmap && rmap.basis_numbers) || {};
      var checks = (state.payload && (state.payload.number_checks || state.payload.source_checks)) || {};

      // Mode 1: Phone row change list
      if (state.listRow && !state.selChange && !state.selItem) {
        var entries = (anchored && anchored.rowChanges && anchored.rowChanges[state.listRow]) || [];
        return (
          '<aside class="rm-panel">' +
          '<button type="button" class="rm-x" data-a="close-panel" aria-label="关闭">×</button>' +
          "<h2>这一步的改动</h2>" +
          entries.map(function (e) { return renderChangeCard(e.ch, e.isKid); }).join("") +
          "</aside>"
        );
      }

      // Mode 2: Change preview + adoption panel
      if (state.selChange && rmap) {
        var ch = (rmap.changes || []).find(function (c) { return c && c.id === state.selChange; });
        if (!ch) {
          state.selChange = null;
        } else {
          var pv = activePreview();
          var cls = changeStatusClass(ch);
          var parentCh = ch.on ? (rmap.changes || []).find(function (c) { return c && c.id === ch.on; }) : null;
          var onTop = (parentCh ? "建立在「" + parentCh.name + "」上 · " : "") +
            (cls === "pass" ? "已通过，等你采纳" : (ch.summary || ch.status || "在试"));
          var why = ch.why && typeof ch.why === "object" ? ch.why : {};
          var causeTag = why.cause ? "（" + why.cause + "）" : "";

          var dlRows = [];
          if (ch.goal) dlRows.push("<dt>目的</dt><dd>" + renderMathHtml(expandPlaceholders(ch.goal, nums)) + "</dd>");
          if (why.difficulty) dlRows.push("<dt>困难</dt><dd>" + renderMathHtml(expandPlaceholders(why.difficulty, nums)) + esc(causeTag) + "</dd>");
          if (why.upstream) dlRows.push("<dt>上游</dt><dd>" + renderMathHtml(expandPlaceholders(why.upstream, nums)) + "</dd>");
          if (why.change) dlRows.push("<dt>变化</dt><dd>" + renderMathHtml(expandPlaceholders(why.change, nums)) + "</dd>");
          if (ch.pass) dlRows.push("<dt>标准</dt><dd>" + renderMathHtml(expandPlaceholders(ch.pass, nums)) + "</dd>");
          if (Array.isArray(ch.serves) && ch.serves.length) {
            var progress = state.payload.ideal_progress || {};
            var targets = ch.serves.map(function (ref) {
              var step = (progress.steps || []).find(function (s) { return s.id === ref; });
              if (step) return step.name;
              return ref + (progress.step_status && !Object.prototype.hasOwnProperty.call(progress.step_status, ref) ? "（未匹配）" : "");
            });
            dlRows.push("<dt>目标</dt><dd>" + esc(targets.join("、")) + "</dd>");
          }

          var cmpHtml = "";
          if (pv && !ch.needs_retest && Array.isArray(pv.comparison) && pv.comparison.length) {
            cmpHtml =
              '<h3>和现在的主线比</h3><table class="rm-cmp"><tr><th></th><th>主线</th><th>改动后</th></tr>' +
              pv.comparison.map(function (row) {
                return "<tr><td>" + esc(row.label) + "</td><td>" + esc(row.main) + "</td><td>" + esc(row.after) + "</td></tr>";
              }).join("") +
              "</table>";
          }

          var recs = sortRecordsNewestFirst(ch.records);
          var logHtml = "";
          if (recs.length) {
            logHtml =
              '<h3>试验记录</h3><ul class="rm-log">' +
              recs.map(function (r) {
                var dateS = r.date ? String(r.date).replace(/^\d{4}-/, "") + "　" : "";
                var line = dateS + (r.tried || "") + (r.result ? "：" + expandPlaceholders(r.result, nums) : "") +
                  (r.decision ? "（" + r.decision + "）" : "");
                var rsn = r.reason && r.reason !== "未记录" ? " — " + expandPlaceholders(r.reason, nums) : "";
                var ev = typeof r.evidence === "string" && r.evidence && r.evidence !== "未记录"
                  ? (!options.isPhone && typeof options.onOpenLink === "function" && /[\\/.]/.test(r.evidence)
                    ? '<button type="button" class="rm-src-link" data-a="open-link" data-path="' + esc(r.evidence) + '">' + esc(basenameOfPath(r.evidence)) + "</button>"
                    : ' <span class="rm-note">(' + esc(r.evidence) + ")</span>")
                  : "";
                var mlLbl = recordMainlineLabel(r, rmap);
                var mlHtml = mlLbl ? ' <span class="rm-tag">' + esc(mlLbl) + "</span>" : "";
                return "<li>" + renderMathHtml(line + rsn) + mlHtml + ev + "</li>";
              }).join("") +
              "</ul>";
          }

          var detailHtml = ch.detail ? renderPaneMarkdown(ch.detail, nums, getFigureUris()) : "";
          if (ch.detail) maybeFetchMissingFigures(rmap, ch.detail);

          // Adoption section (inside preview ONLY — works on BOTH PC and Phone!)
          var actHtml = "";
          var activeAdp = rmap.adoption && !rmap.adoption.completed ? rmap.adoption : null;
          var br = String(rmap.branch || "").trim();
          var chainNames = pv && Array.isArray(pv.chain_names) ? pv.chain_names : [ch.name || ch.id];
          var chainLen = chainNames.length;
          var criterionMet = pv ? Boolean(pv.criterion_met) : (cls === "pass");

          if (!OPEN_CHANGE_STATUSES[ch.status]) {
            actHtml = '<p class="rm-note">这条改动状态为「' + esc(ch.status) + "」" + (ch.adopted_at ? "，已写入主线。" : "。") + "</p>";
          } else if (ch.premise_conflict || ch.comparison_only || ch.status === "仅作对照") {
            var reasonP = ch.premise_conflict || "这条改动标为仅作对照。";
            actHtml = '<p class="rm-warn">' + esc(endStop(reasonP)) + "不能采纳；要用它，得先由你改前提。</p>";
          } else if (ch.needs_retest || (pv && pv.needs_retest)) {
            actHtml = '<p class="rm-warn">它要换的那一步已经变了，要和新主线重新对照并记入新试验记录后才能采纳。</p>';
          } else if (ch.retest_resubmit || (pv && pv.needs_resubmit)) {
            actHtml = '<p class="rm-warn">已记录新主线对照，请更新结果并重新提交为「等你采纳」后再采纳。</p>';
          } else if (pv && !pv.complete) {
            actHtml = '<p class="rm-warn">从输入到最终结果的路径还不完整，不能采纳；缺少：' + esc((pv.missing || []).join("；")) + "</p>";
          } else if (activeAdp && (activeAdp.blocked || activeAdp.stage !== "已采纳" || activeAdp.branch !== br)) {
            actHtml = '<p class="rm-note">本批已开始落实、受阻或分支有变，暂不能追加。</p>';
          } else if (!pv) {
            actHtml = '<p class="rm-note">等待当前版本的预览，请刷新后确认。</p>';
          } else if (!br) {
            actHtml = '<p class="rm-warn">当前图还没有设置推送分支，先在顶部设分支后才能采纳。</p>';
          } else if (typeof options.onAdoptChange === "function") {
            if (state.askAdopt === ch.id) {
              var warnPrefix = criterionMet ? "" : "还没有达到通过标准。";
              var otherParents = chainNames.slice(0, -1).join("、");
              var chainNote = chainLen > 1 ? "将连同前置改动「" + esc(otherParents) + "」共 " + chainLen + " 条一并采纳。" : "";
              actHtml =
                '<p class="' + (criterionMet ? "rm-note" : "rm-warn") + '">' +
                esc(warnPrefix) + chainNote + (activeAdp ? "与「" + esc((activeAdp.change_names || activeAdp.change_ids || []).join(" ＋ ")) + "」同批改写和对照。" : "") +
                "采纳后，主线换成上图这一版，并记下：你同意主对话改写主干代码，对照通过后推送到本线分支 <b>" + esc(br) + "</b>。不碰 main。</p>" +
                (state.adoptError ? '<p class="rm-warn">' + esc(state.adoptError) + "</p>" : "") +
                '<button type="button" class="rm-btn" data-a="adopt-yes"' + (state.adopting ? " disabled" : "") + ">" +
                (state.adopting ? "正在采纳…" : (criterionMet ? "确认采纳" : "仍要采纳") + (chainLen > 1 ? " " + chainLen + " 条" : "")) +
                "</button>" +
                '<button type="button" class="rm-btn soft" data-a="adopt-no"' + (state.adopting ? " disabled" : "") + ">先不</button>";
            } else {
              var btnLabel = chainLen > 1
                ? "采纳（连同「" + chainNames.slice(0, -1).join("、") + "」）"
                : "采纳";
              actHtml =
                (state.adoptError ? '<p class="rm-warn">' + esc(state.adoptError) + "</p>" : "") +
                '<button type="button" class="rm-btn' + (criterionMet ? "" : " soft") + '" data-a="adopt-ask">' + (activeAdp ? "追加" : "") + esc(btnLabel) + "</button>";
            }
          }

          return (
            '<aside class="rm-panel">' +
            '<button type="button" class="rm-x" data-a="close-panel" aria-label="关闭">×</button>' +
            "<h2>" + renderMathHtml(ch.name || ch.id) + "</h2>" +
            '<p class="rm-on-top">' + esc(onTop) + "</p>" +
            (dlRows.length ? '<dl class="rm-dl">' + dlRows.join("") + "</dl>" : "") +
            detailHtml +
            cmpHtml +
            logHtml +
            actHtml +
            "</aside>"
          );
        }
      }

      // Mode 3: Main-line step or quantity detail
      if (state.selItem && rmap) {
        var it = (rmap.computations || []).find(function (x) { return x && x.id === state.selItem; }) ||
          (rmap.quantities || []).find(function (x) { return x && x.id === state.selItem; });
        if (!it) {
          state.selItem = null;
        } else {
          var pane = it.pane || {};
          if (!pane.method && !pane.markdown && it.pane_from) {
            var fc = (rmap.computations || []).find(function (x) { return x && x.id === it.pane_from; });
            if (fc && fc.pane) pane = fc.pane;
          }
          var rows = [];
          if (pane.method) rows.push("<dt>做法</dt><dd>" + renderMathHtml(expandPlaceholders(pane.method, nums)) + "</dd>");
          if (it.time && nums[it.time]) {
            var bt = basis[it.time] && basis[it.time].status ? "（" + basis[it.time].status + "）" : "";
            var chk = checks[it.time];
            var chkTag = chk && chk.status && chk.status !== "ok" ? " [" + esc(chk.label || chk.status) + "]" : "";
            var src = nums[it.time].source;
            var srcBtn = (!options.isPhone && typeof options.onOpenLink === "function" && src && src.file)
              ? '<button type="button" class="rm-src-link" data-a="open-link" data-path="' + esc(src.file) + '">看源文件</button>'
              : "";
            rows.push("<dt>耗时</dt><dd><b>" + esc(fmtMeasuredNumber(nums[it.time])) + "</b>" + esc(bt) + chkTag + srcBtn + "</dd>");
          }
          if (it.error_note && it.error_note.text) {
            rows.push("<dt>误差</dt><dd>" + renderMathHtml(expandPlaceholders(it.error_note.text, nums)) + "</dd>");
          }
          var mdHtml = pane.markdown ? renderPaneMarkdown(pane.markdown, nums, getFigureUris()) : "";
          if (pane.markdown) maybeFetchMissingFigures(rmap, pane.markdown);

          // Changes touching this step
          var touching = (rmap.changes || []).filter(function (c) {
            if (!c || (rmap.hidden_change_ids || []).includes(c.id)) return false;
            var refs = [].concat(c.replaces || [], c.removes || []);
            (c.blocks || []).forEach(function (b) { if (b && b.adds_to) refs.push(b.adds_to); });
            return refs.indexOf(it.id) >= 0 || refs.indexOf(it.name) >= 0;
          });
          var touchHtml = touching.length
            ? "<h3>相关改动</h3>" + touching.map(function (c) { return renderChangeCard(c, false); }).join("")
            : "";

          var atts = sortRecordsNewestFirst((rmap.attempts || []).filter(function (a) {
            return a && Array.isArray(a.items) && a.items.indexOf(it.id) >= 0;
          }));
          var attHtml = atts.length
            ? '<h3>历史试验</h3><ul class="rm-log">' +
              atts.slice(0, 8).map(function (a) {
                var mlLbl = recordMainlineLabel(a, rmap);
                var mlHtml = mlLbl ? ' <span class="rm-tag">' + esc(mlLbl) + "</span>" : "";
                return "<li>" + esc((a.date || "") + " " + (a.tried || "")) + (a.result ? "：" + esc(expandPlaceholders(a.result, nums)) : "") + (a.verdict ? "（" + esc(a.verdict) + "）" : "") + mlHtml + "</li>";
              }).join("") +
              "</ul>"
            : "";

          return (
            '<aside class="rm-panel">' +
            '<button type="button" class="rm-x" data-a="close-panel" aria-label="关闭">×</button>' +
            "<h2>" + renderMathHtml(it.name || it.id) + "</h2>" +
            (rows.length ? '<dl class="rm-dl" style="margin-top:8px">' + rows.join("") + "</dl>" : "") +
            mdHtml +
            touchHtml +
            attHtml +
            "</aside>"
          );
        }
      }

      // Mode 4: Desktop idle guidance (hidden on narrow <=1080px!)
      if (isNarrow()) return "";
      var pendingTasks = Array.isArray(state.payload && state.payload.pending_results) ? state.payload.pending_results : [];
      var pendNote = pendingTasks.length
        ? '<p class="rm-note">有 ' + pendingTasks.length + " 条已完成的试验结果待记入决策图。</p>"
        : "";
      return (
        '<aside class="rm-panel rm-guide">' +
        "<h2>阶段导航</h2>" + overview +
        '<p class="rm-note">点步骤看做法与数据来源，点改动预览对主线的影响。</p>' +
        pendNote +
        "</aside>"
      );
    }

    function locateSelected() {
      var selected = wrap.querySelector(".rm-side .rm-c.on");
      if (!selected) return;
      var row = selected.parentElement.previousElementSibling;
      var target = isNarrow() && row ? row : selected;
      shell.scrollTop += target.getBoundingClientRect().top - shell.getBoundingClientRect().top - shell.clientHeight * 0.15;
    }

    function renderIdealView(rmap) {
      var p = state.payload || {};
      var ip = p.ideal_progress || {};
      var qty = new Map((rmap.quantities || []).map(function (q) { return [q.id, q]; }));
      var ops = new Map((rmap.computations || []).map(function (c) { return [c.id, c]; }));
      var stages = new Map((rmap.stages || []).map(function (s) { return [s.id, s]; }));
      var supplied = Array.isArray(ip.steps) && ip.steps.length && (!ip.ideal_map_id || ip.ideal_map_id === currentMapId());
      var produced = new Set();
      ops.forEach(function (c) { Object.keys(c.outputs || {}).forEach(function (id) { produced.add(id); }); });
      var steps = supplied ? ip.steps : Array.from(ops.values()).concat(Array.from(qty.values()).filter(function (q) {
        return q.role !== "input" && !produced.has(q.id);
      }));
      var currents = (p.maps || []).filter(function (m) { return m.kind === "current"; });
      function link(ch) {
        var mapId = ch.map_id || (currents.length === 1 && currents[0].id);
        var title = esc(ch.name || ch.id) + " · " + esc(ch.needs_retest ? "待复测" : ch.status || "有记录");
        if (!mapId) return '<span class="rm-g-link">' + title + '</span>';
        return '<button type="button" class="rm-g-link" data-a="jump-cur-ch" data-map="' + esc(mapId) +
          '" data-ch="' + esc(ch.id) + '">' + title + ' ↗</button>';
      }
      function quantity(id) { return renderMathHtml((qty.get(id) || {}).name || id); }
      var grouped = new Map();
      var unknown = 0;
      steps.forEach(function (step) {
        var obj = ops.get(step.id) || qty.get(step.id) || step;
        var info = supplied ? (ip.step_status || {})[step.id] || step : step;
        var linked = info.changes || [];
        var status = info.status || (obj.achieved ? "已做到" : "未关联");
        if (status === "还没动") status = linked.length ? "有记录" : "未关联";
        if (status === "未关联") unknown++;
        var key = obj.stage || "";
        if (!grouped.has(key)) grouped.set(key, []);
        grouped.get(key).push({obj:obj, status:status, links:linked});
      });
      var summary = !supplied ? "暂无关联数据" : unknown === steps.length ? steps.length + " 步均未关联" :
        "已确认 " + Number(ip.done_steps || 0) + " / " + steps.length + " 步";
      var issues = supplied ? ip.unmatched || [] : [];
      var diagnostics = issues.map(function (ch) {
        return '<div class="rm-ref">' + link(ch) + '<span>目标「' + esc(ch.refs.join("、")) + '」未匹配</span></div>';
      }).join("");
      var inputs = Array.from(qty.values()).filter(function (q) { return q.role === "input"; });
      var groups = [];
      var order = Array.from(new Set(Array.from(stages.keys()).concat(Array.from(grouped.keys()))));
      order.forEach(function (key) {
        if (!grouped.has(key)) return;
        var stage = stages.get(key) || {};
        var content = grouped.get(key).map(function (item) {
          var obj = item.obj, status = item.status;
          var method = (obj.pane || {}).method || "";
          var out = Object.keys(obj.outputs || {});
          var inputsByOutput = out.map(function (id) { return Array.isArray(obj.outputs[id]) ? obj.outputs[id] : []; });
          var same = inputsByOutput.every(function (v) { return JSON.stringify(v) === JSON.stringify(inputsByOutput[0]); });
          var io = (same && out.length ? [out] : out.map(function (id) { return [id]; })).map(function (ids, i) {
            var left = inputsByOutput[i].map(quantity).join("、");
            return '<div class="rm-io">' + (left ? left + ' <i>→</i> ' : "产出 ") + '<b>' + ids.map(quantity).join("、") + '</b></div>';
          }).join("");
          var tone = status === "已做到" ? "a" : status === "等你采纳" ? "p" : status === "在试" ? "t" : "";
          var badge = status === "未关联" && (unknown === steps.length || !supplied) ? "" :
            '<em class="' + tone + '">' + esc(status === "已做到" ? "已确认" : status) + '</em>';
          return '<article class="rm-g"><header><b>' + renderMathHtml(obj.name || obj.id) + '</b>' + badge + '</header>' +
            io + (method ? '<div class="rm-how">' + renderMathHtml(method) + '</div>' : "") +
            (item.links.length ? '<div class="rm-g-links">' + item.links.map(link).join("") + '</div>' : "") + '</article>';
        }).join("");
        groups.push('<section class="rm-group"><div class="rm-group-title"><i class="rm-no">' +
          String(groups.length + 1).padStart(2, "0") + '</i><b>' + renderMathHtml(stage.name || "目标步骤") + '</b>' +
          (stage.note ? '<div>' + renderMathHtml(stage.note) + '</div>' : "") + '</div><div>' + content + '</div></section>');
      });
      if (!steps.length) return '<div class="rm-empty">理想图里还没有方向步骤。</div>';
      return '<div class="rm-ideal"><div class="rm-summary"><b>' + summary + '</b>' +
        (diagnostics ? '<button type="button" data-a="issues" aria-expanded="' + state.expandedIssues + '">' +
          issues.length + ' 条目标待核对 ' + (state.expandedIssues ? "▴" : "▾") + '</button>' : "") +
        '<span>' + (supplied && ip.missing_count ? Number(ip.missing_count) + ' 条改动未指定目标。' : "") +
        (unknown ? '未关联的步骤无法判断进度。' : '按步骤标记和关联改动统计。') + '</span>' +
        (diagnostics && state.expandedIssues ? '<div class="rm-issues">' + diagnostics + '</div>' : "") + '</div>' +
        (inputs.length ? '<div class="rm-given"><b>给定</b>' + inputs.map(function (q) { return '<span>' + quantity(q.id) + '</span>'; }).join("") + '</div>' : "") +
        groups.join("") + '</div>';
    }

    function draw() {
      var scrollTop = shell.scrollTop;
      var p = state.payload || {};
      var rmap = currentMap();
      var isIdeal = (rmap && rmap.kind === "ideal") || p.kind === "ideal";
      var hasPanel = Boolean(state.selChange || state.selItem || state.listRow);

      wrap.className = "rm-wrap" + (hasPanel ? " has-panel" : "");

      if (p.ok === false && !rmap) {
        wrap.innerHTML =
          renderTopBar(null) +
          '<div class="rm-empty"><p>' + esc(p.message || p.error || "加载决策图失败。") + "</p></div>";
        return;
      }
      if (!rmap) {
        wrap.innerHTML =
          renderTopBar(null) +
          renderHeader(null) +
          renderPendingReviewStrip() +
          '<div class="rm-empty">这张卡片还没有决策图。</div>';
        return;
      }

      var bodyHtml = "";
      if (isIdeal) {
        bodyHtml = renderPendingReviewStrip() + renderIdealView(rmap);
      } else {
        var flowObj = renderCurrentFlow(rmap);
        var hidden = (rmap.changes || []).filter(function (c) { return (rmap.hidden_change_ids || []).includes(c.id); });
        var panelHtml = renderPanel(rmap, flowObj.anchored, flowObj.overview);
        bodyHtml =
          renderPendingReviewStrip() +
          renderAdoptionStrip(rmap) +
          (hidden.length ? '<details class="rm-strip-note"' + (state.openHidden ? " open" : "") + '><summary data-a="toggle-hidden">已隐藏 ' + hidden.length + ' 项冲突或依赖改动</summary>' +
            hidden.map(function (ch) { return renderChangeCard(ch, false); }).join("") + "</details>" : "") +
          '<div class="rm-compact-index">' + flowObj.overview + '</div>' +
          '<div class="rm-cols">' + flowObj.html + panelHtml + "</div>";
      }

      var footHtml = rmap.footer_note
        ? '<p class="rm-foot">' + esc(expandPlaceholders(rmap.footer_note, rmap.numbers || {})) + "</p>"
        : "";

      wrap.innerHTML = renderTopBar(rmap) + renderHeader(rmap) + bodyHtml + footHtml;
      shell.scrollTop = scrollTop;
    }

    function onInput(ev) {
      var inp = ev.target;
      if (!inp) return;
      if (inp.hasAttribute("data-fixed-idx")) {
        var idx = Number(inp.getAttribute("data-fixed-idx"));
        if (Number.isInteger(idx) && idx >= 0) state.fixedDraft[idx] = inp.value;
      } else if (inp.id === "rm-branch-input") {
        state.branchDraft = inp.value;
      }
    }

    function onClick(ev) {
      var btn = ev.target && ev.target.closest ? ev.target.closest("[data-a]") : null;
      if (!btn) return;
      var a = btn.getAttribute("data-a");
      var k = btn.getAttribute("data-k") || "";
      var rmap = currentMap();

      if (a === "close-page") { if (typeof options.onClose === "function") options.onClose(); return; }
      if (a === "refresh") { if (typeof options.onRefresh === "function") options.onRefresh(); return; }
      if (a === "notes") {
        state.expandedNotes[currentMapId()] = !state.expandedNotes[currentMapId()];
        draw(); wrap.querySelector('[data-a="notes"]').focus({preventScroll:true}); return;
      }
      if (a === "issues") {
        state.expandedIssues = !state.expandedIssues;
        draw(); wrap.querySelector('[data-a="issues"]').focus({preventScroll:true}); return;
      }
      if (a === "phase") {
        var phase = wrap.querySelectorAll(".rm-phase")[Number(k)];
        if (phase) { phase.focus({preventScroll:true}); phase.scrollIntoView({block:"start"}); }
        return;
      }
      if (a === "locate") {
        state.selChange = k; state.selItem = state.listRow = state.askAdopt = null;
        state.adoptError = ""; notifyPaneVisibility(); draw(); locateSelected(); return;
      }
      if (a === "tab") {
        state.expandedIssues = btn.classList.contains("rm-gap");
        state.selChange = state.selItem = state.listRow = state.askAdopt = null; state.adoptError = "";
        notifyPaneVisibility();
        if (typeof options.onSelectMap === "function") options.onSelectMap(k);
        return;
      }
      if (a === "jump-cur-ch") {
        state.selChange = btn.getAttribute("data-ch") || null; state.selItem = state.listRow = state.askAdopt = null;
        if (typeof options.onSelectMap === "function") options.onSelectMap(btn.getAttribute("data-map") || "");
        return;
      }
      if (a === "toggle-hidden") {
        if (ev && typeof ev.preventDefault === "function") ev.preventDefault();
        state.openHidden = !state.openHidden; draw();
        var sumEl = wrap.querySelector('[data-a="toggle-hidden"]');
        if (sumEl && typeof sumEl.focus === "function") sumEl.focus({ preventScroll: true });
        return;
      }
      if (a === "sel-ch") {
        state.selChange = (state.selChange === k && !state.listRow) ? null : k;
        if (state.selChange && rmap && (rmap.hidden_change_ids || []).includes(state.selChange)) state.openHidden = true;
        state.selItem = state.askAdopt = null; state.adoptError = ""; notifyPaneVisibility(); draw();
        if (state.selChange && isNarrow()) locateSelected();
        return;
      }
      if (a === "sel-item") { state.selItem = state.selItem === k ? null : k; state.selChange = state.listRow = state.askAdopt = null; notifyPaneVisibility(); draw(); return; }
      if (a === "list-row") { state.listRow = k; state.selChange = state.selItem = state.askAdopt = null; notifyPaneVisibility(); draw(); return; }
      if (a === "close-panel") {
        if (state.selChange && state.listRow) state.selChange = null;
        else state.selChange = state.selItem = state.listRow = null;
        state.askAdopt = null; state.adoptError = ""; notifyPaneVisibility(); draw(); return;
      }
      if (a === "fold") { state.foldClosed = !state.foldClosed; draw(); return; }
      if (a === "dismiss-fin") { state.dismissedFinId = k; draw(); return; }
      if (a === "adopt-ask") { state.askUndo = null; state.askAdopt = state.selChange; state.adoptError = ""; draw(); var pan = wrap.querySelector(".rm-panel"); if (pan) pan.scrollTop = pan.scrollHeight; return; }
      if (a === "adopt-no") { state.askAdopt = null; state.adoptError = ""; draw(); return; }
      if ((a === "undo-ask" || a === "undo-no") && rmap && rmap.undo_adoption && !state.adopting) {
        state.askUndo = a === "undo-ask" ? rmap.undo_adoption.ref : null;
        state.askAdopt = null; state.adoptError = ""; draw(); return;
      }
      if ((a === "adopt-yes" || a === "undo-yes") && rmap && typeof options.onAdoptChange === "function" && !state.adopting) {
        var undo = rmap.undo_adoption, withdrawing = a === "undo-yes";
        if (withdrawing ? (!undo || state.askUndo !== undo.ref) : (!state.selChange || state.askAdopt !== state.selChange)) return;
        var ch = withdrawing ? {id: undo.ref, revision: undo.revision} : (rmap.changes || []).find(function (c) { return c && c.id === state.selChange; });
        if (!ch) return;
        var requestedMap = currentMapId();
        state.adopting = true; state.adoptError = "";
        draw();
        Promise.resolve(
          options.onAdoptChange({
            cardId: String((state.payload && state.payload.card_id) || rmap.card_id || ""),
            mapId: currentMapId(),
            changeId: String(ch.id),
            mapRevision: Number(rmap.revision || (state.payload && state.payload.revision) || 1),
            changeRevision: Number(ch.revision || 1),
          })
        )
          .then(function (res) {
            state.adopting = false;
            if (requestedMap !== currentMapId()) return;
            if (res && res.ok) {
              state.selChange = state.selItem = state.listRow = state.askUndo = state.askAdopt = null; state.adoptError = "";
              notifyPaneVisibility();
              if (res.map && typeof res.map === "object" && Number((currentMap() || {}).revision) < Number(res.revision || res.map.revision)) {
                state.payload = Object.assign({}, state.payload || {}, {
                  map: res.map, change_previews: {}, revision: res.revision || res.map.revision,
                });
              }
              draw();
              shell.scrollTop = 0;
            } else {
              state.adoptError = (res && (res.message || res.detail || res.error)) || "采纳失败，请刷新后重试。";
              draw();
            }
          })
          .catch(function (err) {
            state.adopting = false;
            state.adoptError = (err && err.message) ? err.message : String(err || "采纳失败");
            draw();
          });
        return;
      }
      if (a === "open-link" && typeof options.onOpenLink === "function") { options.onOpenLink({ path: btn.getAttribute("data-path") || "", line: null }); return; }
      if (a === "edit-fixed") {
        if (state.editingFixed) { state.editingFixed = false; } else {
          var curF = Array.isArray(state.payload && state.payload.fixed) ? state.payload.fixed : (rmap && Array.isArray(rmap.fixed) ? rmap.fixed : []);
          state.fixedDraft = curF.length ? curF.slice() : [""]; state.fixedError = ""; state.editingFixed = true;
        }
        draw(); return;
      }
      if (a === "fixed-add") { state.fixedDraft.push(""); draw(); return; }
      if (a === "fixed-del") { var delIdx = Number(k); if (Number.isInteger(delIdx)) state.fixedDraft.splice(delIdx, 1); draw(); return; }
      if (a === "fixed-cancel") { state.editingFixed = false; state.fixedError = ""; draw(); return; }
      if (a === "fixed-save" && typeof options.onSaveFixed === "function" && !state.fixedSaving) {
        var cleanFixed = state.fixedDraft.map(function (x) { return String(x || "").trim(); }).filter(Boolean);
        state.fixedSaving = true;
        state.fixedError = "";
        draw();
        Promise.resolve(
          options.onSaveFixed({
            cardId: String((state.payload && state.payload.card_id) || (rmap && rmap.card_id) || ""),
            mapId: currentMapId(),
            baseRevision: Number((rmap && rmap.revision) || (state.payload && state.payload.revision) || 0),
            fixed: cleanFixed,
          })
        )
          .then(function (res) {
            state.fixedSaving = false;
            if (res && res.ok) {
              state.editingFixed = false;
              state.payload = Object.assign({}, state.payload || {}, { fixed: cleanFixed });
              if (state.payload.map) state.payload.map = Object.assign({}, state.payload.map, { fixed: cleanFixed });
              draw();
            } else {
              state.fixedError = (res && (res.message || res.error)) || "保存前提失败。";
              draw();
            }
          })
          .catch(function (err) {
            state.fixedSaving = false;
            state.fixedError = (err && err.message) || String(err);
            draw();
          });
        return;
      }
      if (a === "edit-branch") {
        state.editingBranch = !state.editingBranch;
        state.branchDraft = String((rmap && rmap.branch) || "");
        state.branchError = "";
        draw();
        return;
      }
      if (a === "branch-cancel") { state.editingBranch = false; state.branchError = ""; draw(); return; }
      if (a === "branch-save" && typeof options.onSetBranch === "function" && !state.branchSaving) {
        state.branchSaving = true; state.branchError = ""; draw();
        Promise.resolve(options.onSetBranch({
          cardId: String((state.payload && state.payload.card_id) || (rmap && rmap.card_id) || ""),
          mapId: currentMapId(), branch: String(state.branchDraft || "").trim(),
        })).then(function (res) {
          state.branchSaving = false;
          if (res && res.ok) {
            state.editingBranch = false;
            if (state.payload && state.payload.map) state.payload.map = Object.assign({}, state.payload.map, { branch: res.branch || state.branchDraft.trim() });
          } else {
            state.branchError = (res && (res.message || res.error)) || "设置分支失败。";
          }
          draw();
        }).catch(function (err) { state.branchSaving = false; state.branchError = (err && err.message) || String(err); draw(); });
        return;
      }
      if ((a === "rev-accept" || a === "rev-reject") && !state.reviewBusy) {
        var pr = state.payload && state.payload.pending_review;
        var fn = a === "rev-accept" ? options.onAcceptProposal : options.onRejectProposal;
        if (!pr || typeof fn !== "function") return;
        state.reviewBusy = true; state.reviewError = ""; draw();
        Promise.resolve(fn({ cardId: String((state.payload && state.payload.card_id) || ""), mapId: currentMapId(), proposalId: String(pr.id || ""), reason: "" }))
          .then(function (res) { state.reviewBusy = false; if (!res || !res.ok) state.reviewError = (res && (res.message || res.error)) || "操作失败。"; draw(); })
          .catch(function (err) { state.reviewBusy = false; state.reviewError = (err && err.message) || String(err); draw(); });
      }
    }

    function onKeyDown(ev) {
      if (ev.key === "Escape" && (state.selChange || state.selItem || state.listRow)) {
        state.selChange = state.selItem = state.listRow = state.askAdopt = null;
        notifyPaneVisibility(); draw();
      }
    }

    var lastW = (globalScope && globalScope.innerWidth) || 0;
    function onResize() { var curW = (globalScope && globalScope.innerWidth) || 0; if (curW !== lastW) { lastW = curW; draw(); } }

    shell.addEventListener("click", onClick);
    shell.addEventListener("input", onInput);
    if (globalScope && globalScope.addEventListener) { globalScope.addEventListener("keydown", onKeyDown); globalScope.addEventListener("resize", onResize); }
    draw();

    return {
      update: function (nextPayload, updateOpts) {
        var prevMapId = currentMapId(), prevRevision = (currentMap() || {}).revision;
        state.payload = nextPayload || {};
        var nm = currentMap();
        if (prevRevision !== (nm || {}).revision || prevMapId !== currentMapId()) { state.askUndo = state.askAdopt = null; state.adoptError = ""; }
        if (prevMapId !== currentMapId() || (updateOpts && updateOpts.force)) {
          var hasSel = nm && state.selChange && Array.isArray(nm.changes) && nm.changes.some(function (c) { return c && c.id === state.selChange; });
          if (!hasSel) state.selChange = null;
          state.selItem = state.listRow = state.askAdopt = null; state.adoptError = ""; state.editingFixed = state.editingBranch = false;
          if (prevMapId !== currentMapId()) state.openHidden = false;
          notifyPaneVisibility();
        }
        if (nm && state.selChange && (nm.hidden_change_ids || []).includes(state.selChange)) state.openHidden = true;
        draw();
        if (prevMapId !== currentMapId()) { shell.scrollTop = 0; if (state.selChange) locateSelected(); }
      },
      updateChecks: function (numberChecks, mapId) {
        if (mapId != null && String(mapId) !== currentMapId()) return;
        state.payload = Object.assign({}, state.payload || {}, { number_checks: numberChecks || {} }); draw();
      },
      selectChange: function (changeId) {
        state.selChange = changeId || null;
        var m = currentMap();
        if (state.selChange && m && (m.hidden_change_ids || []).includes(state.selChange)) state.openHidden = true;
        state.selItem = state.listRow = state.askAdopt = null; notifyPaneVisibility(); draw();
      },
      select: function (id) {
        var m = currentMap();
        if (!id || !m) { state.selChange = state.selItem = state.listRow = null; }
        else if (Array.isArray(m.changes) && m.changes.some(function (c) { return c && c.id === id; })) {
          state.selChange = id; state.selItem = null;
          if ((m.hidden_change_ids || []).includes(id)) state.openHidden = true;
        } else { state.selItem = id; state.selChange = null; }
        state.askAdopt = null; notifyPaneVisibility(); draw();
      },
      closePane: function () { state.selChange = state.selItem = state.listRow = state.askAdopt = null; notifyPaneVisibility(); draw(); },
      isPaneOpen: function () { return Boolean(state.selChange || state.selItem || state.listRow); },
      getStats: function () { return { mapId: currentMapId(), selectedChange: state.selChange, selectedItem: state.selItem, listRow: state.listRow, askAdopt: state.askAdopt, scrollTop: shell.scrollTop || 0 }; },
      destroy: function () {
        shell.removeEventListener("click", onClick); shell.removeEventListener("input", onInput);
        if (globalScope && globalScope.removeEventListener) { globalScope.removeEventListener("keydown", onKeyDown); globalScope.removeEventListener("resize", onResize); }
        container.innerHTML = "";
      },
    };
  }

  return {
    mountDesktopRouteMap: function (c, p, o) { return mountRouteMap(c, p, Object.assign({ readOnly: false, isPhone: false }, o || {})); },
    mountPhoneRouteMap: function (c, p, o) { return mountRouteMap(c, p, Object.assign({ readOnly: true, isPhone: true }, o || {})); },
    buildStageRows: buildStageRows,
    computeDagRows: computeDagRows,
    computeTimeSummary: computeTimeSummary,
    renderPaneMarkdown: renderPaneMarkdown,
    parseMathRuns: parseMathRuns,
    renderMathHtml: renderMathHtml,
    basenameOfPath: basenameOfPath,
    fmtMeasuredNumber: fmtMeasuredNumber,
    expandPlaceholders: expandPlaceholders,
    resolveNumberRef: resolveNumberRef,
  };
});
