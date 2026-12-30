/* Route Map v3 — Data-driven vertical strategy map & adaptive pane (Desktop + Phone).
 * Zero timers; selection changes CSS classes only; re-layout only on topology or wide/compact flip.
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.LoaRouteMap = factory();
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  const TIME_UNIT = {
    ns: 1e-9, us: 1e-6, "µs": 1e-6, "μs": 1e-6, ms: 1e-3,
    s: 1, sec: 1, secs: 1, min: 60, mins: 60, h: 3600, hr: 3600, hrs: 3600,
  };
  const esc = (v) => String(v == null ? "" : v).replace(/[&<>"']/g, (m) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[m]));
  const basenameOfPath = (p) => { const s = String(p || "").trim(); if (!s) return ""; const a = s.split(/[\\/]/); return a[a.length - 1] || s; };
  // Narrow paper-symbol sub/superscript helper (1-2 leading letters/Greek + _/^ + <=3 chars or {...}; ordinary words with _ untouched)
  const MATH_SYM_RE = /(^|[^A-Za-z0-9_])([A-Za-z\u0370-\u03ff]{1,2})(?:(_)(?:\{([^{}\s]{1,3})\}|([A-Za-z0-9\u0370-\u03ff]{1,3}))(\^)(?:\{([^{}\s]{1,3})\}|([A-Za-z0-9\u0370-\u03ff]{1,3}))|(\^)(?:\{([^{}\s]{1,3})\}|([A-Za-z0-9\u0370-\u03ff]{1,3}))(_)(?:\{([^{}\s]{1,3})\}|([A-Za-z0-9\u0370-\u03ff]{1,3}))|([_^])(?:\{([^{}\s]{1,3})\}|([A-Za-z0-9\u0370-\u03ff]{1,3})))(?![A-Za-z0-9_^])/g;
  const parseMathRuns = (raw) => {
    const s = String(raw == null ? "" : raw);
    if (!s || (!s.includes("_") && !s.includes("^"))) return s ? [{ kind: "text", text: s }] : [];
    const runs = [];
    let last = 0;
    MATH_SYM_RE.lastIndex = 0;
    let m;
    while ((m = MATH_SYM_RE.exec(s)) !== null) {
      const lead = m[1] || "", base = m[2] || "";
      const head = s.slice(last, m.index) + lead + base;
      if (head) runs.push({ kind: "text", text: head });
      if (m[3]) {
        runs.push({ kind: "sub", text: m[4] || m[5] }, { kind: "sup", text: m[7] || m[8] });
      } else if (m[9]) {
        runs.push({ kind: "sup", text: m[10] || m[11] }, { kind: "sub", text: m[13] || m[14] });
      } else if (m[15]) {
        runs.push({ kind: m[15] === "_" ? "sub" : "sup", text: m[16] || m[17] });
      }
      last = m.index + m[0].length;
    }
    if (last < s.length) runs.push({ kind: "text", text: s.slice(last) });
    return runs;
  };
  const renderMathHtml = (raw) => {
    const s = String(raw == null ? "" : raw);
    if (!s.includes("_") && !s.includes("^")) return esc(s);
    const runs = parseMathRuns(s);
    if (runs.length === 1 && runs[0].kind === "text") return esc(s);
    return runs.map((r) => (r.kind === "sub" ? `<sub class="rm-sub">${esc(r.text)}</sub>` : r.kind === "sup" ? `<sup class="rm-sup">${esc(r.text)}</sup>` : esc(r.text))).join("");
  };
  const renderMathSvg = (raw, fontPx = 16, resetEnd = false) => {
    const s = String(raw == null ? "" : raw);
    if (!s.includes("_") && !s.includes("^")) return esc(s);
    const runs = parseMathRuns(s);
    if (runs.length === 1 && runs[0].kind === "text") return esc(s);
    const subDy = Math.round(fontPx * 0.24 * 10) / 10;
    const supDy = -Math.round(fontPx * 0.34 * 10) / 10;
    let curShift = 0, out = "";
    for (const r of runs) {
      const want = r.kind === "sub" ? subDy : r.kind === "sup" ? supDy : 0;
      const d = Math.round((want - curShift) * 10) / 10;
      curShift = want;
      if (r.kind === "text") out += d !== 0 ? `<tspan dy="${d}">${esc(r.text)}</tspan>` : esc(r.text);
      else out += `<tspan class="rm-${r.kind}" font-size="72%"${d !== 0 ? ` dy="${d}"` : ""}>${esc(r.text)}</tspan>`;
    }
    if (resetEnd && curShift !== 0) out += `<tspan dy="${Math.round(-curShift * 10) / 10}">&#8203;</tspan>`;
    return out;
  };
  const findProtectedMathSpans = (s) => {
    if (!s || (!s.includes("_") && !s.includes("^"))) return [];
    const rawSpans = [];
    MATH_SYM_RE.lastIndex = 0;
    let m;
    while ((m = MATH_SYM_RE.exec(s)) !== null) {
      const st = m.index + (m[1] ? m[1].length : 0);
      rawSpans.push([st, m.index + m[0].length]);
    }
    if (!rawSpans.length) return [];
    // Merge adjacent symbols separated by a single space (e.g. "r_in L_k", "A^I Φ^I") into atomic symbol products
    const merged = [rawSpans[0].slice()];
    for (let i = 1; i < rawSpans.length; i++) {
      const prev = merged[merged.length - 1], cur = rawSpans[i];
      const between = s.slice(prev[1], cur[0]);
      if (/^[ \u00a0·]?$/.test(between)) prev[1] = cur[1];
      else merged.push(cur.slice());
    }
    return merged;
  };
  const estRawW = (str, fontPx = 16) => {
    let u = 0;
    for (const ch of String(str || "")) {
      const c = ch.charCodeAt(0);
      u += (c >= 0x2e80 && c <= 0x9fff) || c >= 0xf900 || c === 0x3000 ? 1.02 : c >= 65 && c <= 90 ? 0.68 : c === 32 ? 0.3 : 0.56;
    }
    return u * fontPx;
  };
  const estTextW = (str, fontPx = 16) => {
    const s = String(str || "");
    if (!s.includes("_") && !s.includes("^")) return Math.ceil(estRawW(s, fontPx));
    let tot = 0;
    for (const r of parseMathRuns(s)) tot += estRawW(r.text, r.kind === "text" ? fontPx : fontPx * 0.72);
    return Math.ceil(tot);
  };
  const wrapLabel = (text, maxW, fontPx) => {
    const s = String(text || "").trim();
    if (!s || estTextW(s, fontPx) <= maxW) return [s];
    const spans = findProtectedMathSpans(s);
    const inSpan = (idx) => spans.some((sp) => sp[0] < idx && idx < sp[1]);
    // Prefer breaking right before a trailing math symbol / symbol product (e.g. "组合权重 r_in L_k" -> ["组合权重", "r_in L_k"])
    if (spans.length) {
      let bestSp = -1, bestScore = Infinity;
      for (const sp of spans) {
        if (sp[0] <= 0) continue;
        const a = s.slice(0, sp[0]).trim(), b = s.slice(sp[0]).trim();
        if (!a || !b) continue;
        const wa = estTextW(a, fontPx), wb = estTextW(b, fontPx);
        const over = Math.max(0, wa - maxW) + Math.max(0, wb - maxW);
        const sc = over * 10 + Math.abs(wa - wb);
        if (sc < bestScore) { bestScore = sc; bestSp = sp[0]; }
      }
      if (bestSp > 0) {
        const a = s.slice(0, bestSp).trim(), b = s.slice(bestSp).trim();
        if (a && b && estTextW(a, fontPx) <= maxW * 1.15 && estTextW(b, fontPx) <= maxW * 1.15) return [a, b];
      }
    }
    const mid = Math.ceil(s.length / 2);
    let split = -1;
    for (let d = 0; d <= Math.min(4, mid - 1); d++) {
      if (!inSpan(mid - d) && " 、/".includes(s[mid - d])) { split = mid - d; break; }
      if (mid + d < s.length && !inSpan(mid + d) && " 、/".includes(s[mid + d])) { split = mid + d; break; }
    }
    if (split <= 0) {
      if (!inSpan(mid)) split = mid;
      else {
        const hit = spans.find((sp) => sp[0] < mid && mid < sp[1]);
        split = hit && hit[0] > 0 ? hit[0] : (hit && hit[1] < s.length ? hit[1] : mid);
      }
    }
    const a = s.slice(0, split).trim(), b = s.slice(split).trim();
    return a && b ? [a, b] : [s];
  };
  const wrapLabelMulti = (text, maxW, fontPx, maxLines = 3) => {
    const s = String(text || "").trim();
    if (!s || estTextW(s, fontPx) <= maxW) return [s];
    const lines = [];
    let rest = s;
    const noLead = "）)]}、，。；：:.,";
    while (rest && lines.length < maxLines - 1 && estTextW(rest, fontPx) > maxW) {
      const spans = findProtectedMathSpans(rest);
      let cut = rest.length;
      while (cut > 1 && estTextW(rest.slice(0, cut), fontPx) > maxW) cut--;
      // Never split inside a math symbol or symbol product when a break before it exists
      const hitSp = spans.find((sp) => sp[0] < cut && cut < sp[1]);
      if (hitSp && hitSp[0] > 0) cut = hitSp[0];
      // Prefer breaking on punctuation or space within 3 chars left of cut
      let best = cut;
      for (let k = cut; k >= Math.max(1, cut - 3); k--) {
        if (" 、，/；".includes(rest[k - 1]) && !spans.some((sp) => sp[0] < k && k < sp[1])) { best = k; break; }
      }
      // Never orphan a closing bracket/punctuation alone on the next line
      if (best < rest.length && noLead.includes(rest[best])) {
        if (rest.length - best === 1) best = rest.length;
        else if (best > 2) best -= 1;
      }
      const head = rest.slice(0, best).trim();
      if (!head) break;
      lines.push(head);
      rest = rest.slice(best).trim();
    }
    if (rest) lines.push(rest);
    return lines.filter(Boolean);
  };
  const wrapBoxLines = (text, maxW, fontPx) => {
    const two = wrapLabel(text, maxW, fontPx);
    if (two.every((ln) => estTextW(ln, fontPx) <= maxW + 2)) return two;
    return wrapLabelMulti(text, maxW, fontPx, 3);
  };
  const shortMetricTag = (label) => {
    let s = String(label || "").replace(/[（(][^）)]*[）)]/g, "").trim();
    if (!s) return "";
    // Strip trailing English symbol tokens when preceded by Chinese label (e.g. "场误差 e_2" -> "场误差")
    const cnHead = s.match(/^([\u4e00-\u9fff]{2,6})\s+[A-Za-z]/);
    if (cnHead) s = cnHead[1];
    if (s.length > 4 && s.endsWith("误差")) s = s.slice(0, -2);
    if (s.length > 6) s = s.slice(0, 6);
    return s;
  };
  const formatContainedTag = (names) => {
    if (!Array.isArray(names) || !names.length) return "";
    return names.length <= 2 ? `（含${names.join("、")}）` : `（含${names.slice(0, 2).join("、")}等${names.length}步）`;
  };
  const formatRouteResultParts = (rt, map, hasColHints, diffOv) => {
    if (!rt || !Array.isArray(rt.results)) return { text: "", parts: [], pre: false };
    let anyPre = false;
    const parts = rt.results.map((rm) => {
      const s = fmtMeasuredNumber(rm, map);
      if (!s) return "";
      const isP = !diffOv && Boolean(preInfoOfRef(map, rm) || (rm && typeof rm === "object" && preInfoOfExpr(map, rm.display)));
      const valDisp = isP ? `${s}（改前）` : s;
      if (isP) anyPre = true;
      if (!hasColHints && rm && typeof rm === "object" && typeof rm.label === "string" && rm.label.trim()) {
        const rawLbl = expandPlaceholders(rm.label.trim(), map).replace(/[（(][^）)]*[）)]/g, "").trim() || rm.label.trim();
        return `${rawLbl} ${valDisp}`;
      }
      return valDisp;
    }).filter(Boolean);
    return { text: parts.join("\u3000"), parts, pre: anyPre };
  };
  const packResultLines = (parts, maxW, vFont) => {
    if (!parts || !parts.length) return [];
    const out = [];
    let cur = "";
    for (const p of parts) {
      const cand = cur ? `${cur}\u3000${p}` : p;
      if (cur && estTextW(cand, vFont) > maxW) {
        out.push(cur);
        cur = p;
      } else {
        cur = cand;
      }
    }
    if (cur) out.push(cur);
    return out.flatMap((ln) => (estTextW(ln, vFont) > maxW ? wrapLabelMulti(ln, maxW, vFont, 2) : [ln]));
  };
  const buildResultCapsuleModel = (q, map, diffOv, fontPx, compact, phoneSmall, maxW) => {
    const rms = Array.isArray(q.result_metrics) ? q.result_metrics : [];
    if (!rms.length) return { lines: [[{ isTitle: true, txt: q.name, w: estTextW(q.name, fontPx), fontPx }]], h: 50, mFont: fontPx };
    // Pick at most 3 metrics: prioritize time, then first error/%, then next metric (preserving original order)
    const meta = rms.map((rm, mi) => {
      const rObj = resolveNumberRef(map, rm);
      const u = String((rObj && rObj.unit) || "").trim();
      const ul = u.toLowerCase();
      const lbl = String((rObj && rObj.label) || (rm && typeof rm === "object" ? rm.label : "") || "");
      const isTime = Boolean(ul && TIME_UNIT[ul]);
      const isErr = u === "%" || ul === "bp" || lbl.includes("误差") || lbl.includes("残差");
      return { rm, mi, rObj, u, ul, lbl, isTime, isErr };
    });
    let pickedIdxs = [];
    const pickFirst = (pred) => {
      const m = meta.find((x) => !pickedIdxs.includes(x.mi) && pred(x));
      if (m) pickedIdxs.push(m.mi);
    };
    pickFirst((x) => x.isTime);
    pickFirst((x) => x.isErr);
    for (const x of meta) {
      if (pickedIdxs.length >= 3) break;
      if (!pickedIdxs.includes(x.mi)) pickedIdxs.push(x.mi);
    }
    pickedIdxs.sort((a, b) => a - b);
    const chosen = pickedIdxs.map((mi) => meta[mi]);
    const unitCounts = {};
    chosen.forEach((c) => { if (c.ul) unitCounts[c.ul] = (unitCounts[c.ul] || 0) + 1; });

    const items = chosen.map((c) => {
      let valTxt = fmtMeasuredNumber(c.rObj);
      let preChg = false;
      if (diffOv && diffOv.afterMap) {
        const pInfo = preInfoOfRef(diffOv.afterMap, c.rm);
        if (pInfo) {
          const expTag = pInfo.expected ? `预计 ${pInfo.expected}` : "待测";
          valTxt = pInfo.expected ? formatInlineTransition(valTxt, pInfo.expected, "（预计）") : `${valTxt} → ${expTag}`;
        }
      } else if (!diffOv && preInfoOfRef(map, c.rm)) {
        valTxt = `${valTxt}（改前）`;
        preChg = true;
      }
      const tag = (c.ul && unitCounts[c.ul] >= 2) ? shortMetricTag(c.lbl) : "";
      const txt = tag && valTxt ? `${tag} ${valTxt}` : valTxt;
      return { mi: c.mi, tag, txt, hot: Boolean(c.rObj && c.rObj.hot) && !preChg, preChg };
    }).filter((x) => x.txt);

    const availW = Math.max(110, maxW - 28);
    const baseMFont = phoneSmall ? 19.2 : (compact ? 17.5 : 16.5);
    const titleW = estTextW(q.name, fontPx);
    const makeItemChunks = (mf) => items.map((it) => ({ isTitle: false, it, txt: it.txt, w: estTextW(it.txt, mf), fontPx: mf }));
    const oneLineChunks = [{ isTitle: true, txt: q.name, w: titleW, fontPx }, ...makeItemChunks(baseMFont)];
    const minGap = 14;
    const oneLineNeed = oneLineChunks.reduce((s, c) => s + c.w, 0) + minGap * Math.max(0, oneLineChunks.length - 1);
    if (oneLineNeed <= availW) {
      return { lines: [oneLineChunks], h: 50, mFont: baseMFont };
    }
    // 2-line capsule: keep title at full fontPx so phone node text stays >= 11px on screen
    const mf2 = phoneSmall ? 19.0 : Math.min(baseMFont, 15.8);
    const minMF = phoneSmall ? 15.8 : 13.5;
    const fitLine = (chunks, mf) => {
      let f = mf;
      while (f > minMF) {
        const ws = chunks.map((c) => (c.isTitle ? estTextW(c.txt, fontPx) : estTextW(c.txt, f)));
        const need = ws.reduce((s, w) => s + w, 0) + 12 * Math.max(0, chunks.length - 1);
        if (need <= availW) return { f, chunks: chunks.map((c, i) => ({ ...c, w: ws[i], fontPx: c.isTitle ? fontPx : f })) };
        f -= 0.8;
      }
      const ws = chunks.map((c) => (c.isTitle ? estTextW(c.txt, fontPx) : estTextW(c.txt, f)));
      return { f, chunks: chunks.map((c, i) => ({ ...c, w: ws[i], fontPx: c.isTitle ? fontPx : f })) };
    };
    const l1Raw = items.length >= 2
      ? [{ isTitle: true, txt: q.name, fontPx }, { isTitle: false, it: items[0], txt: items[0].txt, fontPx: mf2 }]
      : [{ isTitle: true, txt: q.name, fontPx }];
    const l2Raw = (items.length >= 2 ? items.slice(1) : items).map((it) => ({ isTitle: false, it, txt: it.txt, fontPx: mf2 }));
    const l1 = fitLine(l1Raw, mf2), l2 = fitLine(l2Raw, mf2);
    const h2 = Math.max(72, Math.ceil((Math.max(fontPx, l1.f) + l2.f) * 1.48 + 16));
    return { lines: [l1.chunks, l2.chunks], h: h2, mFont: Math.min(l1.f, l2.f) };
  };
  const TIGHT_UNITS = new Set(["%", "×", "°"]);
  const VERDICT_MARKS = { "采用": "✓", "放弃": "×", "部分成立": "◐", "未定": "○", "对照": "◇" };
  const VERDICT_TONE = { "采用": "ok", "放弃": "no", "部分成立": "tr", "未定": "", "对照": "" };
  const DIFF_KINDS = [
    { key: "added", label: "引入" },
    { key: "modified", label: "修改" },
    { key: "removed", label: "删除" },
    { key: "abandoned", label: "放弃" },
  ];
  const DIFF_LABEL = { added: "引入", modified: "修改", removed: "删除", abandoned: "放弃" };
  const PLACEHOLDER_RE = /\{\{\s*([A-Za-z0-9][A-Za-z0-9._-]{0,63})(?::\.?(\d+)f?)?(?:\|(raw))?\s*\}\}/g;
  const preChangeInfo = (map, nid) => (map && map.pre_change_numbers && nid ? map.pre_change_numbers[nid] || null : null);
  const refIdOf = (entry) => (typeof entry === "string" ? entry.trim() : (entry && typeof entry === "object" && typeof entry.ref === "string" ? entry.ref.trim() : ""));
  const preInfoOfRef = (map, entry) => preChangeInfo(map, refIdOf(entry));
  const preInfoOfExpr = (map, text) => {
    if (!map || !map.pre_change_numbers || !text) return null;
    for (const nid of extractPlaceholderIds(text)) if (map.pre_change_numbers[nid]) return map.pre_change_numbers[nid];
    return null;
  };
  const formatActorDisplay = (raw) => {
    const s = String(raw || "").trim();
    if (!s || s === "user:cli" || s === "user:ui" || s === "human" || s === "你") return "你";
    if (s.startsWith("term:")) return "主对话";
    if (s.startsWith("agy:")) return "Agy";
    if (s.startsWith("codex:")) return "Codex";
    if (s.startsWith("claude:")) return "Claude";
    return s;
  };
  const cleanSummaryText = (raw) => String(raw || "").trim().replace(/^采用提议\s+prop_\d+\s*[:：]\s*/, "采用提议：").replace(/\br\d+\s*(?:→|->)\s*r\d+\b/g, "").trim();
  const truncEllipsis = (str, maxUnits) => {
    const s = String(str || "");
    let u = 0, cut = -1;
    for (let i = 0; i < s.length; i++) {
      const c = s.charCodeAt(i);
      u += (c >= 0x2e80 && c <= 0x9fff) || c >= 0xf900 ? 1 : 0.55;
      if (u > maxUnits && cut < 0) cut = i;
    }
    return cut >= 0 && cut < s.length - 1 ? `${s.slice(0, Math.max(1, cut - 1)).trimEnd()}…` : s;
  };
  const formatInlineTransition = (oldStr, newStr, suffix) => {
    const a = String(oldStr || "").trim(), b = String(newStr || "").trim();
    if (!a) return b;
    if (!b || a === b) return a;
    let p = 0;
    while (p < a.length && p < b.length && a[p] === b[p]) p++;
    while (p > 0 && /[0-9.]/.test(a[p - 1])) p--;
    let s = 0;
    while (s < a.length - p && s < b.length - p && a[a.length - 1 - s] === b[b.length - 1 - s]) s++;
    while (s > 0 && /[0-9.]/.test(a[a.length - s])) s--;
    const pre = a.slice(0, p), suf = s > 0 ? a.slice(a.length - s) : "";
    const midA = a.slice(p, a.length - s).trim(), midB = b.slice(p, b.length - s).trim();
    const core = midA && midB ? `${pre}${midA} → ${midB}${suf}` : `${a} → ${b}`;
    return suffix ? `${core}${suffix}` : core;
  };
  const shortExpectedForGraph = (rawExp) => {
    const s = String(rawExp || "").trim();
    if (!s || s.startsWith("待测") || /待测/.test(s.split(/[（(]/)[0])) return "待测";
    const head = s.split(/[（(]/)[0].trim();
    return head.length <= 14 ? head : "预计";
  };

  function applyReverseDelta(curMap, delta) {
    if (!curMap || typeof curMap !== "object" || !delta || typeof delta !== "object") return curMap;
    const out = JSON.parse(JSON.stringify(curMap));
    if (delta.meta && typeof delta.meta === "object") {
      for (const [k, v] of Object.entries(delta.meta)) {
        if (v === null || v === undefined) delete out[k];
        else out[k] = JSON.parse(JSON.stringify(v));
      }
    }
    for (const dk of ["cases", "numbers", "figures", "dismissed_tasks", "pre_change_numbers"]) {
      if (!delta[dk] || typeof delta[dk] !== "object") continue;
      out[dk] = Object.assign({}, out[dk] || {});
      for (const [k, v] of Object.entries(delta[dk])) {
        if (v === null) delete out[dk][k];
        else out[dk][k] = JSON.parse(JSON.stringify(v));
      }
    }
    for (const lk of ["stages", "quantities", "computations", "routes"]) {
      const ld = delta[lk];
      if (!ld || typeof ld !== "object") continue;
      const byId = Object.fromEntries((out[lk] || []).filter((x) => x && x.id).map((x) => [x.id, x]));
      (ld.remove || []).forEach((id) => delete byId[id]);
      for (const [id, obj] of Object.entries(ld.set || {})) byId[id] = JSON.parse(JSON.stringify(obj));
      const order = Array.isArray(ld.order) ? ld.order : Object.keys(byId);
      const next = [];
      order.forEach((id) => { if (byId[id]) { next.push(byId[id]); delete byId[id]; } });
      Object.values(byId).forEach((x) => next.push(x));
      out[lk] = next;
    }
    if (typeof delta.attempts_truncate === "number") out.attempts = (out.attempts || []).slice(0, delta.attempts_truncate);
    else if (Array.isArray(delta.attempts)) out.attempts = JSON.parse(JSON.stringify(delta.attempts));
    return out;
  }

  function buildMergedPreviewMap(beforeMap, afterMap, diff) {
    const bm = beforeMap || {}, am = afterMap || bm;
    const kindById = {};
    ((diff && diff.items) || []).forEach((it) => { if (it && it.id) kindById[it.id] = it.kind; });
    const mergeList = (sec) => {
      const bl = Array.isArray(bm[sec]) ? bm[sec] : [], al = Array.isArray(am[sec]) ? am[sec] : [];
      const aBy = Object.fromEntries(al.filter((x) => x && x.id).map((x) => [x.id, x]));
      const out = [], seen = new Set();
      bl.forEach((item) => {
        if (!item || !item.id) return;
        seen.add(item.id);
        if (aBy[item.id]) {
          const merged = Object.assign({}, aBy[item.id]);
          if (sec === "quantities" && item.hint && !aBy[item.id].hint) merged.hint = item.hint;
          out.push(merged);
        } else {
          out.push(Object.assign({}, item));
        }
      });
      al.forEach((item) => {
        if (!item || !item.id || seen.has(item.id)) return;
        seen.add(item.id);
        out.push(Object.assign({}, item));
      });
      return out;
    };
    const mergedMap = Object.assign({}, am, {
      cases: Object.assign({}, bm.cases || {}, am.cases || {}),
      numbers: Object.assign({}, bm.numbers || {}, am.numbers || {}),
      figures: Object.assign({}, bm.figures || {}, am.figures || {}),
      attempts: Array.isArray(bm.attempts) ? bm.attempts : [],
      stages: mergeList("stages"),
      quantities: mergeList("quantities"),
      computations: mergeList("computations"),
      routes: mergeList("routes"),
    });
    const diffById = {};
    ((diff && diff.items) || []).forEach((it) => { if (it && it.id) diffById[it.id] = it; });
    const edgesAdded = new Set(((diff && diff.edges_added) || []).map((e) => `${e[0]}>${e[1]}`));
    const edgesRemoved = new Set(((diff && diff.edges_removed) || []).map((e) => `${e[0]}>${e[1]}`));
    const extraEdges = ((diff && diff.edges_removed) || []).map((e) => ({ from: e[0], to: e[1], compId: e[2] || null }));
    const recomputeSet = new Set((diff && diff.recompute_steps) || []);
    return {
      map: mergedMap,
      overlay: { active: true, kindById, diffById, beforeMap: bm, afterMap: am, diff: diff || {}, edgesAdded, edgesRemoved, extraEdges, recomputeSet },
    };
  }

  const evalFormulaValue = (map, numId, seen) => {
    const nums = (map && map.numbers) || {};
    const obj = nums[numId];
    if (!obj || typeof obj !== "object") return null;
    if (typeof obj.value === "number" && isFinite(obj.value) && !obj.formula) return obj.value;
    if (!obj.formula || typeof obj.formula !== "string") return typeof obj.value === "number" ? obj.value : null;
    const vis = seen || new Set();
    if (vis.has(numId)) return null;
    vis.add(numId);
    const toks = obj.formula.match(/[A-Za-z_][A-Za-z0-9_]*|\d+(?:\.\d+)?|[+\-*/()]/g);
    if (!toks) { vis.delete(numId); return null; }
    let pos = 0;
    const parseExpr = () => {
      let v = parseTerm();
      while (v !== null && (toks[pos] === "+" || toks[pos] === "-")) {
        const op = toks[pos++];
        const r = parseTerm();
        if (r === null) return null;
        v = op === "+" ? v + r : v - r;
      }
      return v;
    };
    const parseTerm = () => {
      let v = parseFactor();
      while (v !== null && (toks[pos] === "*" || toks[pos] === "/")) {
        const op = toks[pos++];
        const r = parseFactor();
        if (r === null || (op === "/" && Math.abs(r) < 1e-18)) return null;
        v = op === "*" ? v * r : v / r;
      }
      return v;
    };
    const parseFactor = () => {
      if (toks[pos] === "+") { pos++; return parseFactor(); }
      if (toks[pos] === "-") { pos++; const v = parseFactor(); return v === null ? null : -v; }
      if (toks[pos] === "(") {
        pos++;
        const v = parseExpr();
        if (toks[pos] !== ")") return null;
        pos++;
        return v;
      }
      const t = toks[pos++];
      if (t === undefined) return null;
      if (/^\d/.test(t)) return Number(t);
      return evalFormulaValue(map, t, vis);
    };
    const res = parseExpr();
    vis.delete(numId);
    return pos === toks.length && res !== null && isFinite(res) ? res : (typeof obj.value === "number" ? obj.value : null);
  };

  const resolveNumberRef = (map, entry) => {
    if (entry == null) return null;
    const nums = (map && map.numbers) || {};
    const materialize = (k) => {
      const base = nums[k];
      if (!base) return null;
      const out = Object.assign({ _numId: k }, base);
      if (out.formula && (typeof out.value !== "number" || !isFinite(out.value))) {
        const cv = evalFormulaValue(map, k);
        if (cv !== null) out.value = cv;
      }
      return out;
    };
    if (typeof entry === "string") {
      const k = entry.trim();
      return k ? materialize(k) : null;
    }
    if (typeof entry === "object") {
      if (typeof entry.ref === "string" && entry.ref.trim() && nums[entry.ref.trim()]) {
        const k = entry.ref.trim();
        const base = materialize(k);
        return Object.assign({}, base, {
          _numId: k,
          label: entry.label !== undefined ? entry.label : base.label,
          display: entry.display !== undefined ? expandPlaceholders(entry.display, map) : base.display,
          hot: entry.hot !== undefined ? entry.hot : base.hot,
          digits: entry.digits !== undefined ? entry.digits : base.digits,
        });
      }
      return entry;
    }
    return null;
  };
  const timeToSec = (num, map) => {
    const resolved = map ? resolveNumberRef(map, num) : num;
    if (!resolved || typeof resolved !== "object" || typeof resolved.value !== "number" || !isFinite(resolved.value) || resolved.value < 0) return null;
    const f = TIME_UNIT[String(resolved.unit || "s").trim().toLowerCase()];
    return f ? resolved.value * f : null;
  };
  const fmtSec = (sec, unit, mode) => {
    const u = String(unit || "s").trim(), v = sec / (TIME_UNIT[u.toLowerCase()] || 1);
    if (mode === "plan") return `${v.toFixed(1)} ${u}`;
    if (u === "ms" || u === "us" || u === "µs") return `${mode === "unit" && v >= 100 ? Math.round(v) : v >= 10 ? v.toFixed(1) : v.toFixed(2)} ${u}`;
    return `${mode === "impact" && v >= 1 ? v.toFixed(1) : v.toFixed(2)} ${u}`;
  };
  const addCommas = (numStr) => {
    const parts = String(numStr).split(".");
    parts[0] = parts[0].replace(/\B(?=(\d{3})+(?!\d))/g, ",");
    return parts.join(".");
  };
  const fmtMeasuredNumber = (num, map, opts) => {
    const resolved = map ? resolveNumberRef(map, num) : num;
    if (!resolved || typeof resolved !== "object") return "";
    const incUnit = !(opts && opts.includeUnit === false);
    const incApprox = !(opts && opts.includeApprox === false);
    const dOv = opts && typeof opts.digits === "number" ? opts.digits : undefined;
    let base = "";
    if (typeof resolved.display === "string" && resolved.display.trim() && dOv === undefined && incUnit) {
      return resolved.display.trim();
    }
    if (typeof resolved.value === "string") {
      base = resolved.value.trim();
    } else if (typeof resolved.value === "number" && isFinite(resolved.value)) {
      const fval = resolved.value;
      const digits = dOv !== undefined ? dOv : (typeof resolved.digits === "number" ? resolved.digits : null);
      const u = String(resolved.unit || "").trim();
      const comma = Boolean(resolved.comma);
      let ns = "";
      if (u === "%" && digits === 0 && fval > 0 && fval < 1) {
        base = incUnit ? "<1%" : "<1";
        return incApprox && resolved.approx ? `≈${base}` : base;
      }
      if (digits !== null && digits >= 0) {
        ns = fval.toFixed(digits);
        if (comma) ns = addCommas(ns);
      } else if (u === "s") {
        ns = fval.toFixed(2);
      } else if (Math.abs(fval - Math.round(fval)) < 1e-12 && Math.abs(fval) < 1e12) {
        ns = String(Math.round(fval));
        if (comma) ns = addCommas(ns);
      } else {
        ns = Number(fval.toPrecision(6)).toString();
      }
      base = incUnit && u ? (TIGHT_UNITS.has(u) ? `${ns}${u}` : `${ns} ${u}`) : ns;
    }
    return incApprox && resolved.approx && base && base[0] !== "≈" ? `≈${base}` : base;
  };
  const expandPlaceholders = (text, map) => {
    if (text == null) return "";
    const s = String(text);
    if (!s.includes("{{") || !map || !map.numbers) return s;
    return s.replace(PLACEHOLDER_RE, (full, nid, digStr, rawFlag) => {
      const obj = map.numbers[nid];
      if (!obj) return full;
      const digits = digStr !== undefined ? Number(digStr) : undefined;
      return fmtMeasuredNumber(obj, null, {
        digits,
        includeUnit: rawFlag !== "raw",
        includeApprox: rawFlag !== "raw",
      });
    });
  };
  const extractPlaceholderIds = (text) => {
    const out = [];
    if (!text || !String(text).includes("{{")) return out;
    String(text).replace(PLACEHOLDER_RE, (_, nid) => { if (!out.includes(nid)) out.push(nid); return ""; });
    return out;
  };
  const round6 = (n) => Math.round(n * 1e6) / 1e6;

  // --- Time Summary & Exact Dependency Impact ---
  function computeTimeSummary(map) {
    if (!map || typeof map !== "object") return { unit: "s", shareScope: "total", coversAll: true, totalSec: 0, stepsSumSec: 0, gapSec: 0, total: 0, steps_sum: 0, gap: 0, timed_steps: 0, stages: {} };
    const stages = map.stages || [], qtys = map.quantities || [], comps = map.computations || [];
    const qtyStage = Object.fromEntries(qtys.map((q) => [q.id, q.stage || ""]));
    const ttObj = resolveNumberRef(map, map.total_time);
    const ttSec = timeToSec(ttObj);
    let repObj = ttObj, repSec = ttSec;
    if (repSec === null) {
      for (const rs of (map.result_summary || [])) {
        const ro = resolveNumberRef(map, rs), s = timeToSec(ro);
        if (s !== null && s > 0) { repObj = ro; repSec = s; break; }
      }
    }
    if (repSec === null) {
      for (const q of qtys) {
        if (q && q.role === "result" && Array.isArray(q.result_metrics)) {
          for (const rm of q.result_metrics) {
            const ro = resolveNumberRef(map, rm), s = timeToSec(ro);
            if (s !== null && s > 0) { repObj = ro; repSec = s; break; }
          }
          if (repSec !== null) break;
        }
      }
    }
    let unit = repSec !== null && repObj && repObj.unit ? repObj.unit : "s";
    const stageComp = Object.fromEntries(stages.map((s) => [s.id, 0]));
    const stageTimed = Object.fromEntries(stages.map((s) => [s.id, 0]));
    const stageUnmeas = Object.fromEntries(stages.map((s) => [s.id, false]));
    let stepsSum = 0, timedSteps = 0;

    for (const c of comps) {
      const stId = c.stage
        || Object.keys(c.outputs || {}).map((k) => qtyStage[k]).find(Boolean)
        || (c.inputs || []).map((k) => qtyStage[k]).find(Boolean) || "";
      const cTimeObj = resolveNumberRef(map, c.time);
      const sec = timeToSec(cTimeObj);
      if (sec !== null) {
        if (repSec === null && timedSteps === 0 && cTimeObj && cTimeObj.unit) unit = cTimeObj.unit;
        timedSteps++; stepsSum += sec;
        if (stId && stageComp[stId] !== undefined) { stageComp[stId] += sec; stageTimed[stId]++; }
      } else if (c.time_note && !c.time_in && stId && stageUnmeas[stId] !== undefined) {
        stageUnmeas[stId] = true;
      }
    }

    const scale = TIME_UNIT[String(unit).toLowerCase()] || 1;
    const stageTotals = {};
    let stagesSum = 0;
    for (const s of stages) {
      const sTimeObj = resolveNumberRef(map, s.time);
      const mSec = timeToSec(sTimeObj), eff = mSec !== null ? mSec : (stageComp[s.id] || 0);
      stagesSum += eff;
      stageTotals[s.id] = {
        value: round6(eff / scale), sec: eff, measured: mSec !== null,
        timedSteps: stageTimed[s.id] || 0, hasUnmeasured: Boolean(stageUnmeas[s.id]),
        display: sTimeObj ? fmtMeasuredNumber(sTimeObj) : eff > 0 ? fmtSec(eff, unit, "unit") : "",
      };
    }
    const coversAll = stages.length <= 1 || (repSec !== null && repSec > 0 && stagesSum > 0 && Math.abs(stagesSum - repSec) / repSec <= 0.02);
    const shareScope = coversAll ? "total" : "phase";
    const totalSec = coversAll ? (ttSec !== null ? ttSec : (repSec !== null ? repSec : stagesSum)) : 0;
    const gapSec = coversAll ? (totalSec - stepsSum) : 0;
    return {
      unit, shareScope, coversAll, totalSec, stepsSumSec: stepsSum, gapSec,
      total: round6(totalSec / scale), steps_sum: round6(stepsSum / scale), gap: round6(gapSec / scale),
      timed_steps: timedSteps, stages: stageTotals,
    };
  }

  function computeStepShare(map, cp, idx) {
    const ts = idx.timeSummary;
    const secP = timeToSec(cp && cp.time, map);
    const stId = (cp && cp.stage)
      || Object.keys((cp && cp.outputs) || {}).map((k) => idx.qtyById[k] && idx.qtyById[k].stage).find(Boolean)
      || ((cp && cp.inputs) || []).map((k) => idx.qtyById[k] && idx.qtyById[k].stage).find(Boolean) || "";
    const stObj = stId ? (map.stages || []).find((s) => s.id === stId) : null;
    const stName = stObj ? stObj.name : "";
    const isPhase = ts.shareScope === "phase";
    const shareNum = cp && cp.share ? resolveNumberRef(map, cp.share) : null;
    if (shareNum && typeof shareNum.value === "number" && isFinite(shareNum.value)) {
      return { pctText: fmtMeasuredNumber(shareNum), rawPct: shareNum.value, shareNum, isPhase, stageName: stName };
    }
    if (secP === null || secP <= 0) return { pctText: "", rawPct: 0, shareNum: null, isPhase, stageName: stName };
    let denom = 0;
    if (!isPhase) denom = ts.totalSec || 0;
    else if (stId && ts.stages[stId]) {
      const si = ts.stages[stId];
      if ((si.timedSteps >= 2 || (si.measured && si.sec > secP + 1e-6)) && !si.hasUnmeasured) denom = si.sec;
    }
    if (denom <= 0) return { pctText: "", rawPct: 0, shareNum: null, isPhase, stageName: stName };
    const rawPct = (secP / denom) * 100;
    const pctText = rawPct > 0 && rawPct < 1 ? "<1%" : `${Math.round(rawPct)}%`;
    return { pctText, rawPct, shareNum: null, isPhase, stageName: stName };
  }

  function buildDepIndex(map) {
    const qtys = map.quantities || [], comps = map.computations || [], routes = map.routes || [];
    const qtyById = Object.fromEntries(qtys.map((q) => [q.id, q]));
    const compById = Object.fromEntries(comps.map((c) => [c.id, c]));
    const routeById = Object.fromEntries(routes.map((r) => [r.id, r]));
    const compOrder = comps.map((c) => c.id);
    const inMap = {};
    for (const c of comps) {
      const params = c.params || [];
      for (const [oq, ins] of Object.entries(c.outputs || {})) inMap[oq] = { deps: (ins || []).concat(params), comp: c.id };
    }
    for (const q of qtys) {
      if (Array.isArray(q.depends_on) && q.depends_on.length && !inMap[q.id]) inMap[q.id] = { deps: q.depends_on.slice(), comp: null };
    }
    return { qtyById, compById, routeById, compOrder, inMap, timeSummary: computeTimeSummary(map) };
  }

  function computeImpact(map, id, preIdx) {
    const idx = preIdx || buildDepIndex(map), c = idx.compById[id];
    const qSet = new Set(c ? Object.keys(c.outputs || {}) : [id]);
    const qKeys = Object.keys(idx.inMap);
    for (let ch = true; ch;) {
      ch = false;
      for (const q of qKeys) if (!qSet.has(q) && idx.inMap[q].deps.some((x) => qSet.has(x))) { qSet.add(q); ch = true; }
    }
    const ops = new Set(c ? [id] : []);
    qSet.forEach((q) => { if (idx.inMap[q] && idx.inMap[q].comp) ops.add(idx.inMap[q].comp); });
    for (let added = true; added;) {
      added = false;
      for (const cid of idx.compOrder) {
        const comp = idx.compById[cid];
        if (!ops.has(cid) && (comp.inputs || []).some((x) => qSet.has(x))) { ops.add(cid); added = true; }
        if (ops.has(cid)) for (const ac of comp.affects_computations || []) if (idx.compById[ac] && !ops.has(ac)) { ops.add(ac); added = true; }
      }
    }
    const timedOps = [], keepOps = [];
    let totalSec = 0;
    for (const oid of idx.compOrder) {
      const sec = timeToSec(idx.compById[oid].time, map);
      if (sec === null || sec <= 0) continue;
      if (ops.has(oid)) { timedOps.push(oid); totalSec += sec; } else keepOps.push(oid);
    }
    const unit = idx.timeSummary.unit || "s", scale = TIME_UNIT[unit.toLowerCase()] || 1;
    return { q: qSet, ops, timedOps, keepOps, tSec: totalSec, t: totalSec / scale, unit };
  }

  function resolvePaneData(map, id, idx) {
    const r = idx.routeById[id], c = idx.compById[id], q = idx.qtyById[id];
    if (r) return { kind: "route", title: r.pane_title || r.name, name: r.name, state: r.state, method: (r.pane && r.pane.method) || "", pane: r.pane || {}, prefix: "", item: r };
    if (c) return { kind: "computation", title: c.name, name: c.name, method: (c.pane && c.pane.method) || "", pane: c.pane || {}, prefix: "", item: c };
    if (!q) return null;
    const fc = q.pane_from && idx.compById[q.pane_from] ? idx.compById[q.pane_from] : null;
    const pane = q.pane && Object.keys(q.pane).length ? q.pane : (fc && fc.pane) || {};
    return {
      kind: "quantity", title: q.name, name: q.name, pane, item: q, fromComp: fc,
      method: (q.pane && q.pane.method) || (fc && fc.pane && fc.pane.method) || "",
      prefix: fc && !(q.pane && q.pane.markdown) ? `由“${fc.name}”得到。` : "",
    };
  }

  function formatImpactByPhase(map, imp, idx, mode) {
    const ts = idx.timeSummary;
    if (ts.shareScope !== "phase") return fmtSec(imp.tSec, imp.unit, mode);
    const bySt = {};
    for (const oid of imp.timedOps) {
      const c = idx.compById[oid];
      const sec = timeToSec(c && c.time, map);
      if (!c || sec === null || sec <= 0) continue;
      const stId = c.stage || Object.keys(c.outputs || {}).map((k) => idx.qtyById[k] && idx.qtyById[k].stage).find(Boolean) || (c.inputs || []).map((k) => idx.qtyById[k] && idx.qtyById[k].stage).find(Boolean) || "_";
      bySt[stId] = (bySt[stId] || 0) + sec;
    }
    const entries = Object.entries(bySt);
    if (!entries.length) return "";
    return entries.map(([sid, sec]) => {
      const stObj = (map.stages || []).find((s) => s.id === sid);
      return `${stObj ? `${stObj.name} ` : ""}${fmtSec(sec, imp.unit, mode)}`;
    }).join("；");
  }

  function buildCopyPlan(map, id, preIdx) {
    const idx = preIdx || buildDepIndex(map), pd = resolvePaneData(map, id, idx);
    if (!pd) return "";
    const imp = computeImpact(map, id, idx);
    const stepNames = imp.timedOps.map((oid) => idx.compById[oid].name).join("、");
    const summaryParts = Array.isArray(map.result_summary) && map.result_summary.length
      ? map.result_summary.map((rs) => {
          const rObj = resolveNumberRef(map, rs);
          const pre = preInfoOfRef(map, rs) ? "（改前）" : "";
          return rObj ? `${rObj.label ? rObj.label + " " : ""}${fmtMeasuredNumber(rObj)}${pre}` : "";
        }).filter(Boolean)
      : idx.timeSummary.totalSec > 0 ? [`总耗时 ${fmtSec(idx.timeSummary.totalSec, idx.timeSummary.unit, "plan")}${preInfoOfRef(map, map.total_time) ? "（改前）" : ""}`] : [];
    const caseTxt = expandPlaceholders(map.case || "", map);
    const refLine = `现在${summaryParts.length ? summaryParts.join("，") : "当前基准"}${caseTxt ? `（${caseTxt}）` : ""}`;
    const testedImp = (pd.pane.improvements || [])
      .filter((a) => a && typeof a.status === "string" && a.status.startsWith("测过"))
      .map((a) => `${expandPlaceholders(a.title, map)}，${expandPlaceholders(a.text, map)}`);
    const testedAtt = (map.attempts || [])
      .filter((a) => a && (Array.isArray(a.items) && a.items.includes(id) || a.route_id === id))
      .slice(-3)
      .map((a) => `${a.tried}（${a.verdict}）：${expandPlaceholders(a.result, map)}`);
    const tested = testedImp.length ? testedImp.join(" ") : testedAtt.join(" ");
    const impTimeStr = formatImpactByPhase(map, imp, idx, "plan");
    return [
      `想改：${pd.name}`,
      `现在的做法：${expandPlaceholders(pd.method, map)}`,
      "想改成：",
      `会牵动：${stepNames}（约 ${impTimeStr}）`,
      `对照：${refLine}`,
      `已经试过：${tested || "无记录"}`,
      "先和我讨论这个改法，确认后再动手。",
    ].join("\n");
  }

  function computeTopologySignature(map, compact, pendingIds, diffSig) {
    if (!map || typeof map !== "object") return "empty";
    const st = (map.stages || []).map((s) => `${s.id}:${s.name || ""}:${s.note ? 1 : 0}`);
    const pcn = map.pre_change_numbers && typeof map.pre_change_numbers === "object" ? Object.keys(map.pre_change_numbers).sort().join(",") : "";
    const qs = (map.quantities || []).map((q) => {
      const h = q.hint ? [q.hint.row, q.hint.col, q.hint.span, q.hint.order, q.hint.fill ? 1 : 0].join(",") : "";
      const en = q.error_note ? `${q.error_note.group || ""}:${q.error_note.text ? 1 : 0}` : "";
      return [q.id, q.name, q.stage, q.role, (q.depends_on || []).join("+"), en, h].join("|");
    });
    const cs = (map.computations || []).map((c) => {
      const outs = Object.keys(c.outputs || {}).sort().map((k) => `${k}=${(c.outputs[k] || []).join("+")}`).join(";");
      const hasT = (timeToSec(c.time, map) || 0) > 0 ? 1 : 0;
      return [c.id, c.name, c.stage || "", hasT, c.share ? 1 : 0, c.show_pct === false ? 0 : 1, outs, (c.on_edge || []).join(">")].join("|");
    });
    const rs = (map.routes || []).map((r) => [r.id, r.name, r.group || "", r.rejoins || "", r.missing ? 1 : 0].join("|"));
    const pSig = Array.isArray(pendingIds) && pendingIds.length ? `#P:${pendingIds.slice().sort().join(",")}` : "";
    const dSig = diffSig ? `#D:${diffSig}` : "";
    const pcSig = pcn ? `#PC:${pcn}` : "";
    return `${compact ? "C:" : "W:"}${st.join(",")}#${qs.join(",")}#${cs.join(",")}#${rs.join(",")}${pSig}${dSig}${pcSig}`;
  }

  // --- Vertical Layout Engine ---
  const rectHits = (a, b, p = 0) => !(a.x + a.w + p <= b.x || b.x + b.w + p <= a.x || a.y + a.h + p <= b.y || b.y + b.h + p <= a.y);
  const segHitsRect = (x1, y1, x2, y2, r, p = 0) =>
    !(Math.max(x1, x2) <= r.x - p || Math.min(x1, x2) >= r.x + r.w + p || Math.max(y1, y2) <= r.y - p || Math.min(y1, y2) >= r.y + r.h + p);

  // --- Hint-Free Standard Layered Drawing Helpers (Rules 1-5) ---
  function permuteSmall(arr) {
    if (arr.length <= 1) return [arr.slice()];
    const out = [];
    const cur = arr.slice();
    const gen = (k) => {
      if (k === cur.length) { out.push(cur.slice()); return; }
      for (let i = k; i < cur.length; i++) {
        const tmp = cur[k]; cur[k] = cur[i]; cur[i] = tmp;
        gen(k + 1);
        cur[i] = cur[k]; cur[k] = tmp;
      }
    };
    gen(0);
    return out;
  }

  function formatFarInputNote(srcNames) {
    if (!srcNames || !srcNames.length) return "";
    if (srcNames.length === 1) return `用到 ${srcNames[0]}`;
    if (srcNames.length === 2) return `用到 ${srcNames[0]}、${srcNames[1]}`;
    return `用到 ${srcNames[0]}、${srcNames[1]} 等 ${srcNames.length} 项`;
  }

  function buildHintFreeRows(stages, stageQtys, comps, inAdj, outAdj, backEdgeSet, idx, siblingCompOf, compSiblings, maxPerRow = 5) {
    const rows = [];
    const gRowOf = {}, stageIdxOf = {};
    for (let sIdx = 0; sIdx < stages.length; sIdx++) {
      const st = stages[sIdx], sList = stageQtys[st.id] || [];
      if (!sList.length && stages.length > 1) continue;
      const sIdSet = new Set(sList.map((q) => q.id));
      const localRow = {}, memo = {};
      const getRow = (qid) => {
        if (memo[qid] !== undefined) return memo[qid];
        let maxP = -1;
        for (const p of inAdj[qid] || []) if (sIdSet.has(p) && !backEdgeSet.has(`${p}>${qid}`)) maxP = Math.max(maxP, getRow(p));
        return (memo[qid] = maxP + 1);
      };
      let maxR = 0;
      sList.forEach((q) => { localRow[q.id] = getRow(q.id); maxR = Math.max(maxR, localRow[q.id]); });

      // Align independent sibling outputs of a multi-output computation onto one row
      const alignedSibGroups = [];
      Object.values(compSiblings).forEach((okeys) => {
        const sameSt = okeys.filter((k) => sIdSet.has(k));
        if (sameSt.length < 2) return;
        const hasInner = sameSt.some((a) => (inAdj[a] || []).some((p) => sameSt.includes(p)));
        if (!hasInner) {
          const tR = Math.max(...sameSt.map((k) => localRow[k]));
          sameSt.forEach((k) => { localRow[k] = tR; });
          maxR = Math.max(maxR, tR);
          alignedSibGroups.push(sameSt);
        }
      });

      // Keep true-sink result boxes on their own last row without ever violating topological order
      const hasInStageChild = (qid) => (outAdj[qid] || []).some((c) => sIdSet.has(c) && !backEdgeSet.has(`${qid}>${c}`));
      const alignedSibSet = new Set(alignedSibGroups.flat());
      sList.forEach((q) => {
        if (q.role === "result" && !hasInStageChild(q.id) && !alignedSibSet.has(q.id)
          && sList.some((o) => o.id !== q.id && localRow[o.id] === localRow[q.id])) {
          localRow[q.id] = ++maxR;
        }
      });

      // Rule 1 (Sink-Pull): pull boxes with no in-stage inputs down to just above their earliest in-stage user
      // (so given/source-less inputs sit right above their consumer instead of floating at row 0)
      const errGroupMembers = {};
      sList.forEach((q) => {
        if (q.error_note && q.error_note.group) {
          (errGroupMembers[q.error_note.group] = errGroupMembers[q.error_note.group] || []).push(q.id);
        }
      });
      const pullUnits = [], unitSeen = new Set();
      sList.forEach((q) => {
        if (unitSeen.has(q.id) || q.role === "result") return;
        const sc = siblingCompOf[q.id];
        const sibM = sc ? alignedSibGroups.find((g) => g.includes(q.id)) : null;
        const egM = q.error_note && q.error_note.group ? errGroupMembers[q.error_note.group] : null;
        const members = sibM || egM || [q.id];
        members.forEach((id) => unitSeen.add(id));
        const hasInStagePred = members.some((id) => (inAdj[id] || []).some((p) => sIdSet.has(p) && !backEdgeSet.has(`${p}>${id}`)));
        if (!hasInStagePred) pullUnits.push(members);
      });
      for (let pass = 0; pass < 4; pass++) {
        let moved = false;
        const sortedUnits = pullUnits.slice().sort((a, b) => Math.max(...b.map((id) => localRow[id])) - Math.max(...a.map((id) => localRow[id])));
        for (const members of sortedUnits) {
          const curR = Math.max(...members.map((id) => localRow[id]));
          let minUserR = Infinity;
          for (const id of members) {
            for (const c of outAdj[id] || []) {
              if (sIdSet.has(c) && !members.includes(c) && !backEdgeSet.has(`${id}>${c}`)) {
                minUserR = Math.min(minUserR, localRow[c]);
              }
            }
          }
          if (minUserR < Infinity && minUserR - 1 > curR) {
            members.forEach((id) => { localRow[id] = minUserR - 1; });
            moved = true;
          }
        }
        if (!moved) break;
      }

      // Compact any empty rows after sink-pull
      const usedRows = [...new Set(sList.map((q) => localRow[q.id]))].sort((a, b) => a - b);
      const compactMap = Object.fromEntries(usedRows.map((r, i) => [r, i]));
      sList.forEach((q) => { localRow[q.id] = compactMap[localRow[q.id]]; });

      const buckets = {};
      sList.forEach((q) => (buckets[localRow[q.id]] = buckets[localRow[q.id]] || []).push(q));
      Object.keys(buckets).map(Number).sort((a, b) => a - b).forEach((rk) => {
        const items = buckets[rk];
        if (items.length > maxPerRow) {
          const chunks = [], seenC = new Set();
          for (const it of items) {
            const sc = siblingCompOf[it.id];
            const eg = it.error_note && it.error_note.group ? `e:${it.error_note.group}` : null;
            const ck = sc ? `c:${sc}` : eg;
            if (ck && !seenC.has(ck)) {
              seenC.add(ck);
              chunks.push(items.filter((o) => (siblingCompOf[o.id] ? `c:${siblingCompOf[o.id]}` : (o.error_note && o.error_note.group ? `e:${o.error_note.group}` : null)) === ck));
            } else if (!ck) chunks.push([it]);
          }
          let curChunk = [];
          for (const ch of chunks) {
            if (curChunk.length && curChunk.length + ch.length > maxPerRow) {
              const gRow = rows.length;
              rows.push({ stageId: st.id, stageIdx: sIdx, items: curChunk });
              curChunk.forEach((q) => { gRowOf[q.id] = gRow; stageIdxOf[q.id] = sIdx; });
              curChunk = [];
            }
            curChunk.push(...ch);
          }
          if (curChunk.length) {
            const gRow = rows.length;
            rows.push({ stageId: st.id, stageIdx: sIdx, items: curChunk });
            curChunk.forEach((q) => { gRowOf[q.id] = gRow; stageIdxOf[q.id] = sIdx; });
          }
        } else {
          const gRow = rows.length;
          rows.push({ stageId: st.id, stageIdx: sIdx, items: items.slice() });
          items.forEach((q) => { gRowOf[q.id] = gRow; stageIdxOf[q.id] = sIdx; });
        }
      });
    }
    return { rows, gRowOf, stageIdxOf };
  }

  function classifyHintFreeFarInputs(visualEdges, backEdgeSet, gRowOf, stageIdxOf, rows, comps, map) {
    const ownTimedEdgeSet = new Set();
    comps.forEach((c) => {
      if (Array.isArray(c.on_edge) && c.on_edge.length === 2 && (timeToSec(c.time, map) || 0) > 0) {
        ownTimedEdgeSet.add(`${c.on_edge[0]}>${c.on_edge[1]}`);
      }
    });
    // Track last row index of each stage to avoid severing consecutive stages
    const stageLastRow = {};
    rows.forEach((r, ri) => { stageLastRow[r.stageIdx] = ri; });

    const fwdEdges = visualEdges.filter((e) => !backEdgeSet.has(e.id) && gRowOf[e.from] !== undefined && gRowOf[e.to] !== undefined && gRowOf[e.to] >= gRowOf[e.from]);
    const isRawFar = (e) => {
      if (ownTimedEdgeSet.has(e.id)) return false;
      const span = gRowOf[e.to] - gRowOf[e.from];
      const crossStage = stageIdxOf[e.from] !== stageIdxOf[e.to];
      return span > 2 || (crossStage && span >= 2);
    };

    // Check which consecutive stage pairs (s -> s+1) already have a non-far (span <= 1) hand-off
    const stagePairShortConnected = new Set();
    fwdEdges.forEach((e) => {
      if (!isRawFar(e) && stageIdxOf[e.to] === stageIdxOf[e.from] + 1) {
        stagePairShortConnected.add(`${stageIdxOf[e.from]}>${stageIdxOf[e.to]}`);
      }
    });

    // Count non-far incoming edges per target; if ALL incoming edges to a target are far,
    // keep ONLY the single closest one so it stays connected without turning 6 inputs into long lines!
    const nonFarInCount = {};
    fwdEdges.forEach((e) => {
      if (!isRawFar(e)) nonFarInCount[e.to] = (nonFarInCount[e.to] || 0) + 1;
    });
    const bestFarAnchorByTarget = {};
    fwdEdges.forEach((e) => {
      if ((nonFarInCount[e.to] || 0) > 0) return;
      const span = gRowOf[e.to] - gRowOf[e.from];
      const sameSt = stageIdxOf[e.from] === stageIdxOf[e.to] ? 0 : 1;
      const prev = bestFarAnchorByTarget[e.to];
      if (!prev || sameSt < prev.sameSt || (sameSt === prev.sameSt && span < prev.span)) {
        bestFarAnchorByTarget[e.to] = { id: e.id, span, sameSt };
      }
    });

    const drawnEdges = [];
    const farInputsByTarget = {};
    const farEdgeSet = new Set();
    visualEdges.forEach((e) => {
      if (backEdgeSet.has(e.id) || gRowOf[e.from] === undefined || gRowOf[e.to] === undefined || gRowOf[e.to] < gRowOf[e.from]) {
        drawnEdges.push(e);
        return;
      }
      const rawFar = isRawFar(e);
      if (!rawFar) { drawnEdges.push(e); return; }
      const keepsStageLink = stageIdxOf[e.to] === stageIdxOf[e.from] + 1
        && gRowOf[e.from] === stageLastRow[stageIdxOf[e.from]]
        && !stagePairShortConnected.has(`${stageIdxOf[e.from]}>${stageIdxOf[e.to]}`);
      const isSoleAnchor = bestFarAnchorByTarget[e.to] && bestFarAnchorByTarget[e.to].id === e.id;
      if (keepsStageLink || isSoleAnchor) {
        drawnEdges.push(e);
      } else {
        farEdgeSet.add(e.id);
        (farInputsByTarget[e.to] = farInputsByTarget[e.to] || []).push(e.from);
      }
    });
    // Cap long right-corridor bypasses to at most 2 distinct sources beside the trunk
    const isCorridorCandidate = (e) => {
      if (backEdgeSet.has(e.id) || gRowOf[e.from] === undefined || gRowOf[e.to] === undefined) return false;
      const span = gRowOf[e.to] - gRowOf[e.from];
      return span > 4 || (ownTimedEdgeSet.has(e.id) && span > 3);
    };
    const drawnInCount = {};
    drawnEdges.forEach((e) => { if (!backEdgeSet.has(e.id)) drawnInCount[e.to] = (drawnInCount[e.to] || 0) + 1; });
    const corrBySrc = {};
    drawnEdges.forEach((e) => {
      if (isCorridorCandidate(e)) (corrBySrc[e.from] = corrBySrc[e.from] || []).push(e);
    });
    const corrSrcs = Object.keys(corrBySrc);
    if (corrSrcs.length > 2) {
      const srcPriority = (sid) => {
        const list = corrBySrc[sid];
        const hasTimed = list.some((e) => ownTimedEdgeSet.has(e.id)) ? 0 : 1;
        const hasSole = list.some((e) => (drawnInCount[e.to] || 0) <= 1) ? 0 : 1;
        const minSpan = Math.min(...list.map((e) => gRowOf[e.to] - gRowOf[e.from]));
        return hasTimed * 1000 + hasSole * 100 + minSpan;
      };
      corrSrcs.sort((a, b) => srcPriority(a) - srcPriority(b));
      const dropSrcs = new Set(corrSrcs.slice(2));
      for (let i = drawnEdges.length - 1; i >= 0; i--) {
        const e = drawnEdges[i];
        if (isCorridorCandidate(e) && dropSrcs.has(e.from) && (drawnInCount[e.to] || 0) > 1) {
          drawnEdges.splice(i, 1);
          drawnInCount[e.to]--;
          farEdgeSet.add(e.id);
          (farInputsByTarget[e.to] = farInputsByTarget[e.to] || []).push(e.from);
        }
      }
    }
    // Collapse shared inputs of a multi-output computation onto one clean arrow into its sibling group frame
    // (only when ONE source feeds ALL >=2 outputs of that computation on the same row)
    const compRowOuts = {};
    comps.forEach((c) => {
      const okeys = Object.keys(c.outputs || {}).filter((k) => gRowOf[k] !== undefined);
      if (okeys.length >= 2 && new Set(okeys.map((k) => gRowOf[k])).size === 1) {
        compRowOuts[c.id] = okeys;
      }
    });
    const drawnByCompSrc = {};
    drawnEdges.forEach((e) => {
      if (!backEdgeSet.has(e.id) && e.compId && compRowOuts[e.compId] && compRowOuts[e.compId].includes(e.to)) {
        const k = `${e.compId}|${e.from}`;
        (drawnByCompSrc[k] = drawnByCompSrc[k] || []).push(e);
      }
    });
    const collapsedDrawn = [];
    const consumedEdgeIds = new Set();
    const groupTargetComps = new Set();
    Object.entries(drawnByCompSrc).forEach(([k, list]) => {
      const cid = k.split("|")[0];
      const okeys = compRowOuts[cid];
      if (list.length === okeys.length) {
        list.forEach((e) => consumedEdgeIds.add(e.id));
        groupTargetComps.add(cid);
        collapsedDrawn.push({
          id: list[0].id, from: list[0].from, to: list[0].to, compId: cid,
          targetGroupCompId: cid, targetGroupIds: okeys.slice(),
        });
      }
    });
    drawnEdges.forEach((e) => { if (!consumedEdgeIds.has(e.id)) collapsedDrawn.push(e); });
    return { drawnEdges: collapsedDrawn, farInputsByTarget, farEdgeSet, ownTimedEdgeSet, groupTargetComps };
  }

  function minimizeHintFreeCrossings(rows, drawnEdges, backEdgeSet, ownTimedEdgeSet, gRowOf, siblingCompOf) {
    const R = rows.length;
    const layered = rows.map((r) => r.items.map((q) => ({ id: q.id, isDummy: false, q })));
    const dummyBySrcRow = {};
    const dummyIdsByEdge = {};
    const layerEdges = Array.from({ length: Math.max(0, R - 1) }, () => []);
    const layerEdgeSeen = Array.from({ length: Math.max(0, R - 1) }, () => new Set());
    const addLE = (r, u, v) => {
      const k = `${u}>${v}`;
      if (!layerEdgeSeen[r].has(k)) { layerEdgeSeen[r].add(k); layerEdges[r].push([u, v]); }
    };

    drawnEdges.forEach((e) => {
      if (backEdgeSet.has(e.id)) return;
      const ru = gRowOf[e.from], rv = gRowOf[e.to];
      if (ru === undefined || rv === undefined || rv <= ru) return;
      const span = rv - ru;
      if (span === 1) { addLE(ru, e.from, e.to); return; }
      // Long timed bypass (> 4 rows, e.g. on_edge across 3 stages) uses right corridor, not interior dummies
      if (ownTimedEdgeSet.has(e.id) && span > 3) return;
      if (span > 4) return;
      const chain = [];
      let prev = e.from;
      for (let rr = ru + 1; rr < rv; rr++) {
        const dk = `${e.from}@${rr}`;
        let dId = dummyBySrcRow[dk];
        if (!dId) {
          dId = `__d_${e.from}_${rr}`;
          dummyBySrcRow[dk] = dId;
          layered[rr].push({ id: dId, isDummy: true, srcId: e.from, row: rr });
        }
        addLE(rr - 1, prev, dId);
        chain.push(dId);
        prev = dId;
      }
      addLE(rv - 1, prev, e.to);
      dummyIdsByEdge[e.id] = chain;
    });

    const clusterKeyOf = (node) => {
      if (node.isDummy) return null;
      const q = node.q;
      if (q.error_note && q.error_note.group) return `e:${q.error_note.group}`;
      if (siblingCompOf[q.id]) return `c:${siblingCompOf[q.id]}`;
      return null;
    };
    const buildClusters = (arr) => {
      const out = [], seen = new Set();
      arr.forEach((nd) => {
        const ck = clusterKeyOf(nd);
        if (ck && !seen.has(ck)) {
          seen.add(ck);
          out.push(arr.filter((o) => clusterKeyOf(o) === ck));
        } else if (!ck) out.push([nd]);
      });
      return out;
    };

    const pairScore = (arrA, arrB, edges) => {
      if (!edges.length) return 0;
      const pA = {}, pB = {};
      arrA.forEach((n, i) => { pA[n.id] = i; });
      arrB.forEach((n, i) => { pB[n.id] = i; });
      const nA = Math.max(1, arrA.length - 1), nB = Math.max(1, arrB.length - 1);
      const pts = [];
      let spanSum = 0;
      for (let i = 0; i < edges.length; i++) {
        const a = pA[edges[i][0]], b = pB[edges[i][1]];
        if (a === undefined || b === undefined) continue;
        pts.push([a, b]);
        spanSum += Math.abs(a / nA - b / nB);
      }
      let cross = 0;
      for (let i = 0; i < pts.length; i++) {
        const ai = pts[i][0], bi = pts[i][1];
        for (let j = i + 1; j < pts.length; j++) {
          if ((ai - pts[j][0]) * (bi - pts[j][1]) < 0) cross++;
        }
      }
      return cross + 0.001 * spanSum;
    };

    const rowCost = (r, cand) => {
      let sc = 0;
      if (r > 0) sc += pairScore(layered[r - 1], cand, layerEdges[r - 1]);
      if (r < R - 1) sc += pairScore(cand, layered[r + 1], layerEdges[r]);
      return sc;
    };

    const optimizeRow = (r) => {
      if (layered[r].length <= 1) return;
      const clusters = buildClusters(layered[r]);
      // 1. Optimize cluster order
      if (clusters.length > 1 && clusters.length <= 6) {
        let best = layered[r], bestSc = rowCost(r, best);
        for (const perm of permuteSmall(clusters)) {
          const flat = perm.flat();
          const sc = rowCost(r, flat);
          if (sc < bestSc - 1e-9) { bestSc = sc; best = flat; }
        }
        layered[r] = best;
      } else if (clusters.length > 6) {
        // Barycenter sort + greedy adjacent swaps
        const refPos = {};
        if (r > 0) layered[r - 1].forEach((n, i) => { refPos[n.id] = i; });
        const scored = clusters.map((cl, idx0) => {
          const vals = [];
          cl.forEach((n) => {
            if (r > 0) layerEdges[r - 1].forEach(([u, v]) => { if (v === n.id && refPos[u] !== undefined) vals.push(refPos[u]); });
          });
          return { cl, bc: vals.length ? vals.reduce((a, b) => a + b, 0) / vals.length : idx0, idx0 };
        });
        scored.sort((a, b) => (a.bc !== b.bc ? a.bc - b.bc : a.idx0 - b.idx0));
        const curCls = scored.map((s) => s.cl);
        for (let sw = true; sw;) {
          sw = false;
          for (let i = 0; i < curCls.length - 1; i++) {
            const before = rowCost(r, curCls.flat());
            const t = curCls[i]; curCls[i] = curCls[i + 1]; curCls[i + 1] = t;
            const after = rowCost(r, curCls.flat());
            if (after < before - 1e-9) sw = true;
            else { curCls[i + 1] = curCls[i]; curCls[i] = t; }
          }
        }
        layered[r] = curCls.flat();
      }
      // 2. Optimize internal order of each multi-element cluster (e.g. sibling outputs or error group)
      const curCls2 = buildClusters(layered[r]);
      let changed = false;
      for (let ci = 0; ci < curCls2.length; ci++) {
        if (curCls2[ci].length < 2 || curCls2[ci].length > 5) continue;
        let bestCl = curCls2[ci], bestSc = rowCost(r, curCls2.flat());
        for (const perm of permuteSmall(curCls2[ci])) {
          curCls2[ci] = perm;
          const sc = rowCost(r, curCls2.flat());
          if (sc < bestSc - 1e-9) { bestSc = sc; bestCl = perm; changed = true; }
        }
        curCls2[ci] = bestCl;
      }
      if (changed) layered[r] = curCls2.flat();
    };

    for (let sweep = 0; sweep < 6; sweep++) {
      for (let r = 0; r < R; r++) optimizeRow(r);
      for (let r = R - 1; r >= 0; r--) optimizeRow(r);
    }
    // Joint 2-row search to escape coupled local minima (e.g. row 0 & row 1 swapping together)
    for (let pass = 0; pass < 2; pass++) {
      for (let r = 0; r < R - 1; r++) {
        if (pairScore(layered[r], layered[r + 1], layerEdges[r]) < 1) continue;
        const clsA = buildClusters(layered[r]);
        if (clsA.length < 2 || clsA.length > 5) continue;
        const origA = layered[r].slice(), origB = layered[r + 1].slice();
        const totalPair = () => (r > 0 ? pairScore(layered[r - 1], layered[r], layerEdges[r - 1]) : 0)
          + pairScore(layered[r], layered[r + 1], layerEdges[r])
          + (r + 1 < R - 1 ? pairScore(layered[r + 1], layered[r + 2], layerEdges[r + 1]) : 0);
        let bestTot = totalPair(), bestA = origA, bestB = origB;
        for (const pA of permuteSmall(clsA)) {
          layered[r] = pA.flat();
          layered[r + 1] = origB.slice();
          optimizeRow(r + 1);
          const sc = totalPair();
          if (sc < bestTot - 1e-9) { bestTot = sc; bestA = layered[r].slice(); bestB = layered[r + 1].slice(); }
        }
        layered[r] = bestA; layered[r + 1] = bestB;
      }
    }
    return { layered, layerEdges, dummyIdsByEdge };
  }

  function assignHintFreeColumns(layered, layerEdges, fontPx) {
    const autoL = 14, autoR = 594, availW = autoR - autoL;
    const R = layered.length;
    const nodeInfo = {};
    const predsOf = {}, succsOf = {};
    for (let r = 0; r < R - 1; r++) {
      layerEdges[r].forEach(([u, v]) => {
        (succsOf[u] = succsOf[u] || []).push(v);
        (predsOf[v] = predsOf[v] || []).push(u);
      });
    }

    // 1. Measure natural box widths and heights (guaranteeing zero text clipping on desktop & phone)
    for (let r = 0; r < R; r++) {
      const row = layered[r];
      const realNodes = row.filter((n) => !n.isDummy);
      const dummyCount = row.length - realNodes.length;
      const gap = row.length >= 5 ? 8 : 12;
      const dummyW = 24;
      const maxRealSpace = availW - dummyCount * (dummyW + gap) - Math.max(0, realNodes.length - 1) * gap;
      const maxPerReal = realNodes.length ? Math.floor(maxRealSpace / realNodes.length) : availW;
      row.forEach((n) => {
        if (n.isDummy) {
          nodeInfo[n.id] = { id: n.id, isDummy: true, row: r, w: dummyW, natW: dummyW, h: 10, lines: [], cx: 300, spanned: false };
          return;
        }
        const q = n.q, isRes = q.role === "result";
        let bw, bh = isRes ? 50 : 40, lines = [q.name];
        if (isRes && realNodes.length === 1) {
          bw = Math.min(540, availW);
        } else {
          const nat = estTextW(q.name, fontPx) + 22;
          const capW = Math.min(260, Math.max(82, maxPerReal));
          bw = Math.min(capW, Math.max(realNodes.length >= 5 ? 84 : 104, nat));
          lines = wrapLabel(q.name, bw - 10, fontPx);
          if (lines.length > 1) {
            const maxLineW = Math.max(...lines.map((l) => estTextW(l, fontPx))) + 14;
            const flexMax = Math.min(260, Math.max(capW, maxPerReal + (realNodes.length <= 4 ? 24 : 12)));
            if (maxLineW > bw && maxLineW <= flexMax) bw = Math.ceil(maxLineW);
            else if (maxLineW > bw) lines = wrapBoxLines(q.name, bw - 10, fontPx);
            if (bw >= nat) lines = [q.name];
            if (lines.length > 1) bh = Math.max(62, Math.ceil(lines.length * fontPx * 1.38 + 14));
          }
        }
        nodeInfo[n.id] = { id: n.id, isDummy: false, q, row: r, w: Math.round(bw), natW: Math.round(bw), h: bh, lines, cx: 300, spanned: false };
      });
    }

    const packRow = (r, targets) => {
      const row = layered[r];
      if (!row.length) return;
      const gap = row.length >= 5 ? 8 : 12;
      const items = row.map((n) => ({ inf: nodeInfo[n.id], t: targets[n.id] !== undefined ? targets[n.id] : nodeInfo[n.id].cx }));
      // If total width exceeds availW, shrink spanned boxes first, then wide boxes
      let totW = items.reduce((s, it) => s + it.inf.w, 0) + (items.length - 1) * gap;
      if (totW > availW) {
        items.forEach((it) => { if (it.inf.spanned) { it.inf.w = it.inf.natW; it.inf.spanned = false; } });
        totW = items.reduce((s, it) => s + it.inf.w, 0) + (items.length - 1) * gap;
      }
      if (totW > availW) {
        const scale = (availW - (items.length - 1) * gap) / items.reduce((s, it) => s + it.inf.w, 0);
        items.forEach((it) => {
          it.inf.w = Math.max(it.inf.isDummy ? 16 : 74, Math.floor(it.inf.w * scale));
          if (!it.inf.isDummy) {
            it.inf.lines = wrapBoxLines(it.inf.q.name, it.inf.w - 8, fontPx);
            if (it.inf.lines.length > 1) it.inf.h = Math.max(62, Math.ceil(it.inf.lines.length * fontPx * 1.38 + 14));
          }
        });
      }
      // Place near target centers while resolving overlaps cleanly
      items.forEach((it) => { it.cx = Math.max(autoL + it.inf.w / 2, Math.min(autoR - it.inf.w / 2, it.t)); });
      for (let i = 1; i < items.length; i++) {
        const minCx = items[i - 1].cx + items[i - 1].inf.w / 2 + gap + items[i].inf.w / 2;
        if (items[i].cx < minCx) items[i].cx = minCx;
      }
      const last = items[items.length - 1];
      const overflow = last.cx + last.inf.w / 2 - autoR;
      if (overflow > 0) {
        last.cx -= overflow;
        for (let i = items.length - 2; i >= 0; i--) {
          const maxCx = items[i + 1].cx - items[i + 1].inf.w / 2 - gap - items[i].inf.w / 2;
          if (items[i].cx > maxCx) items[i].cx = maxCx;
        }
        const under = autoL - (items[0].cx - items[0].inf.w / 2);
        if (under > 0) items.forEach((it) => { it.cx += under; });
      }
      items.forEach((it) => { it.inf.cx = Math.round(it.cx); });
    };

    // Initial even spread anchored on widest row
    for (let r = 0; r < R; r++) {
      const row = layered[r], t = {};
      row.forEach((n, i) => { t[n.id] = autoL + (availW / row.length) * (i + 0.5); });
      packRow(r, t);
    }

    // 4 iterations of top-down & bottom-up alignment + Rule 2 input-spanning
    for (let it = 0; it < 4; it++) {
      // Top-down: align boxes & dummies under parents; allow multi-input gather boxes to span contiguous inputs
      for (let r = 1; r < R; r++) {
        const row = layered[r], t = {};
        const gap = row.length >= 5 ? 8 : 12;
        row.forEach((n, idxInRow) => {
          const inf = nodeInfo[n.id];
          const ps = (predsOf[n.id] || []).map((pid) => nodeInfo[pid]).filter(Boolean);
          if (!inf.isDummy && inf.q.role === "result" && row.filter((x) => !x.isDummy).length === 1) {
            inf.w = Math.min(540, availW);
            t[n.id] = Math.round((autoL + autoR) / 2);
            return;
          }
          if (!inf.isDummy && ps.length >= 2) {
            // Check how much room neighbors on row r leave
            const leftNeed = row.slice(0, idxInRow).reduce((s, o) => s + nodeInfo[o.id].natW + gap, 0);
            const rightNeed = row.slice(idxInRow + 1).reduce((s, o) => s + nodeInfo[o.id].natW + gap, 0);
            const maxAllowL = autoL + leftNeed, maxAllowR = autoR - rightNeed;
            const rawL = Math.min(...ps.map((p) => (p.isDummy ? p.cx - 14 : p.cx - Math.min(p.w / 2, 54))));
            const rawR = Math.max(...ps.map((p) => (p.isDummy ? p.cx + 14 : p.cx + Math.min(p.w / 2, 54))));
            const spanL = Math.max(maxAllowL, Math.round(rawL));
            const spanR = Math.min(maxAllowR, Math.round(rawR));
            const spanW = Math.min(520, spanR - spanL);
            if (spanW >= inf.natW + 18) {
              inf.w = Math.round(spanW);
              inf.lines = wrapBoxLines(inf.q.name, inf.w - 10, fontPx);
              inf.h = inf.lines.length > 1 ? Math.max(62, Math.ceil(inf.lines.length * fontPx * 1.38 + 14)) : (inf.q.role === "result" ? 50 : 40);
              inf.spanned = true;
              t[n.id] = Math.round((spanL + spanR) / 2);
              return;
            }
          }
          if (ps.length) t[n.id] = ps.reduce((s, p) => s + p.cx, 0) / ps.length;
        });
        packRow(r, t);
      }
      // Bottom-up: pull inputs/parents/dummies straight above their children
      for (let r = R - 2; r >= 0; r--) {
        const row = layered[r], t = {};
        row.forEach((n) => {
          const inf = nodeInfo[n.id];
          const ss = (succsOf[n.id] || []).map((sid) => nodeInfo[sid]).filter(Boolean);
          if (!ss.length) return;
          // If feeding one spanned child and already safely inside its top edge, keep straight drop!
          if (ss.length === 1 && ss[0].spanned && inf.cx >= ss[0].cx - ss[0].w / 2 + 12 && inf.cx <= ss[0].cx + ss[0].w / 2 - 12) {
            t[n.id] = inf.cx;
            return;
          }
          const avgS = ss.reduce((s, c) => s + c.cx, 0) / ss.length;
          const ps = (predsOf[n.id] || []).map((pid) => nodeInfo[pid]).filter(Boolean);
          if (ps.length && !inf.isDummy) {
            const avgP = ps.reduce((s, p) => s + p.cx, 0) / ps.length;
            t[n.id] = (avgP + avgS) / 2;
          } else {
            t[n.id] = avgS;
          }
        });
        packRow(r, t);
      }
    }
    return nodeInfo;
  }

  function routeHintFreeEdges(cfg) {
    const {
      drawnEdges, backEdgeSet, ownTimedEdgeSet, dummyIdsByEdge, nodeInfo, boxById,
      outputGroups, allRows, stageBands, allHeaderRects, errorNotes, farNotes, loopNotes,
      compStroke, outAdj, BAND_X, BAND_W,
    } = cfg;
    const ogByComp = Object.fromEntries((outputGroups || []).map((g) => [g.compId, g]));
    const targetBoxOf = (e) => (e.targetGroupCompId && ogByComp[e.targetGroupCompId] ? ogByComp[e.targetGroupCompId] : boxById[e.to]);
    const targetKeyOf = (e) => (e.targetGroupCompId && ogByComp[e.targetGroupCompId] ? `grp:${e.targetGroupCompId}` : e.to);
    const hTracks = [], vTracks = [];
    const routedEdges = [], skipTrunk = {}, busYOut = {};
    const allBoxRects = Object.values(boxById);
    const noteRects = [...errorNotes.map((e) => e.rect), ...farNotes.map((f) => f.rect), ...loopNotes.map((l) => l.rect)];

    const blockingHdr = (x, y1, y2) => {
      const t = Math.min(y1, y2) + 2, b = Math.max(y1, y2) - 2;
      return allHeaderRects.find((r) => r.y + r.h > t && r.y < b && x >= r.x - 4 && x <= r.x + r.w + 4) || null;
    };
    const vObstaclesClear = (x, y1, y2, igA, igB, skipHdr) => {
      const t = Math.min(y1, y2) + 2, b = Math.max(y1, y2) - 2;
      if (b <= t) return true;
      for (const bx of allBoxRects) {
        if (bx.id !== igA && bx.id !== igB && bx.y + bx.h > t && bx.y < b && x >= bx.x - 5 && x <= bx.x + bx.w + 5) return false;
      }
      if (noteRects.some((r) => r.y + r.h > t && r.y < b && x >= r.x - 4 && x <= r.x + r.w + 4)) return false;
      return skipHdr || !blockingHdr(x, y1, y2);
    };
    const hObstaclesClear = (y, x1, x2) => {
      const l = Math.min(x1, x2) + 2, r = Math.max(x1, x2) - 2;
      if (r <= l) return true;
      for (const bx of allBoxRects) {
        if (bx.x + bx.w > l && bx.x < r && y >= bx.y - 4 && y <= bx.y + bx.h + 4) return false;
      }
      if (noteRects.some((nr) => nr.x + nr.w > l && nr.x < r && y >= nr.y - 3 && y <= nr.y + nr.h + 3)) return false;
      if (allHeaderRects.some((hr) => hr.x + hr.w > l && hr.x < r && y >= hr.y - 3 && y <= hr.y + hr.h + 3)) return false;
      return true;
    };
    const hFree = (y, x1, x2, src) => {
      const l = Math.min(x1, x2), r = Math.max(x1, x2);
      if (r - l <= 1) return true;
      if (!hObstaclesClear(y, l, r)) return false;
      return !hTracks.some((t) => t.src !== src && Math.abs(t.y - y) < 6 && Math.min(r, t.x2) - Math.max(l, t.x1) > -2);
    };
    const vFree = (x, y1, y2, src, igA, igB) => {
      const t = Math.min(y1, y2), b = Math.max(y1, y2);
      if (b - t <= 1) return true;
      if (!vObstaclesClear(x, t, b, igA, igB, false)) return false;
      return !vTracks.some((tr) => tr.src !== src && Math.abs(tr.x - x) < 7 && Math.min(b, tr.y2) - Math.max(t, tr.y1) > -2);
    };
    const commitSegs = (segs, src) => {
      for (const [x1, y1, x2, y2] of segs) {
        if (Math.abs(y1 - y2) <= 0.5 && Math.abs(x1 - x2) > 1) hTracks.push({ y: y1, x1: Math.min(x1, x2), x2: Math.max(x1, x2), src });
        else if (Math.abs(x1 - x2) <= 0.5 && Math.abs(y1 - y2) > 1) vTracks.push({ x: x1, y1: Math.min(y1, y2), y2: Math.max(y1, y2), src });
      }
    };
    const allocH = (prefY, minY, maxY, x1, x2, src) => {
      const lo = Math.round(Math.min(minY, maxY)), hi = Math.round(Math.max(minY, maxY));
      const base = Math.max(lo, Math.min(hi, Math.round(prefY)));
      for (const step of [7, 4, 2]) {
        for (let k = 0; k <= 16; k++) {
          for (const d of (k === 0 ? [0] : [k * step, -k * step])) {
            const y = base + d;
            if (y >= lo && y <= hi && hFree(y, x1, x2, src)) return y;
          }
        }
      }
      // Fallback: avoid distinct-source tracks even if slightly tight
      for (let y = lo; y <= hi; y += 3) {
        if (!hTracks.some((t) => t.src !== src && Math.abs(t.y - y) < 4 && Math.min(Math.max(x1, x2), t.x2) - Math.max(Math.min(x1, x2), t.x1) > -2)) return y;
      }
      return base;
    };
    const allocV = (prefX, minX, maxX, y1, y2, src, igA, igB) => {
      const lo = Math.round(Math.min(minX, maxX)), hi = Math.round(Math.max(minX, maxX));
      const base = Math.max(lo, Math.min(hi, Math.round(prefX)));
      for (const step of [8, 4]) {
        for (let k = 0; k <= 14; k++) {
          for (const d of (k === 0 ? [0] : [k * step, -k * step])) {
            const x = base + d;
            if (x >= lo && x <= hi && vFree(x, y1, y2, src, igA, igB)) return x;
          }
        }
      }
      // Fallback: guarantee distinct sources never share a vertical track
      const t0 = Math.min(y1, y2), b0 = Math.max(y1, y2);
      for (let x = lo; x <= hi; x += 4) {
        if (!vTracks.some((tr) => tr.src !== src && Math.abs(tr.x - x) < 5 && Math.min(b0, tr.y2) - Math.max(t0, tr.y1) > -2)) return x;
      }
      return base;
    };
    const buildOrthPath = (pts) => {
      const clean = [];
      for (const [px, py] of pts) {
        const x = Math.round(px), y = Math.round(py);
        if (clean.length && clean[clean.length - 1][0] === x && clean[clean.length - 1][1] === y) continue;
        if (clean.length >= 2) {
          const [ax, ay] = clean[clean.length - 2], [bx, by] = clean[clean.length - 1];
          if ((ax === bx && bx === x) || (ay === by && by === y)) { clean[clean.length - 1] = [x, y]; continue; }
        }
        clean.push([x, y]);
      }
      const segs = [];
      let d = "";
      for (let i = 0; i < clean.length; i++) {
        const [x, y] = clean[i];
        if (i === 0) d = `M${x} ${y}`;
        else {
          const [px, py] = clean[i - 1];
          d += (y === py ? `H${x}` : x === px ? `V${y}` : `L${x} ${y}`);
          segs.push([px, py, x, y]);
        }
      }
      return { d, segs };
    };

    // 1. Pre-assign strictly distinct top-edge ports per target box or sibling group frame (Rule 3!)
    const incomingX = (e) => {
      const bu = boxById[e.from], bv = boxById[e.to];
      const chain = dummyIdsByEdge[e.id];
      if (chain && chain.length && nodeInfo[chain[chain.length - 1]]) return nodeInfo[chain[chain.length - 1]].cx;
      // Right-corridor long bypass arrives from the right side!
      if (bu && bv && bv.row > bu.row + 1) return BAND_X + BAND_W - 10;
      return bu ? bu.cx : 300;
    };
    const inByTgt = {};
    const tgtRectByKey = {};
    drawnEdges.forEach((e) => {
      const bu = boxById[e.from], bv = boxById[e.to];
      if (!bu || !bv || backEdgeSet.has(e.id) || bv.row <= bu.row) return;
      const tk = targetKeyOf(e);
      (inByTgt[tk] = inByTgt[tk] || []).push(e);
      tgtRectByKey[tk] = targetBoxOf(e);
    });
    const targetPortX = {};
    Object.entries(inByTgt).forEach(([tk, list]) => {
      const tr = tgtRectByKey[tk];
      const pad = Math.min(18, Math.floor(tr.w / 6));
      const pL = tr.x + pad, pR = tr.x + tr.w - pad;
      list.sort((a, b) => incomingX(a) - incomingX(b));
      if (list.length === 1) {
        const ix = incomingX(list[0]);
        targetPortX[list[0].id] = Math.round(Math.max(pL, Math.min(pR, ix)));
        return;
      }
      const natural = list.map((e) => Math.round(Math.max(pL, Math.min(pR, incomingX(e)))));
      const minSep = Math.max(10, Math.min(18, Math.floor((pR - pL) / Math.max(1, list.length - 1))));
      let okNat = true;
      for (let i = 1; i < natural.length; i++) if (natural[i] - natural[i - 1] < minSep) { okNat = false; break; }
      if (okNat) {
        list.forEach((e, i) => { targetPortX[e.id] = natural[i]; });
      } else {
        const xs = natural.slice();
        for (let i = 1; i < xs.length; i++) if (xs[i] < xs[i - 1] + minSep) xs[i] = xs[i - 1] + minSep;
        if (xs[xs.length - 1] > pR) {
          xs[xs.length - 1] = pR;
          for (let i = xs.length - 2; i >= 0; i--) if (xs[i] > xs[i + 1] - minSep) xs[i] = xs[i + 1] - minSep;
          if (xs[0] < pL) {
            const step = (pR - pL) / (xs.length - 1);
            for (let i = 0; i < xs.length; i++) xs[i] = Math.round(pL + step * i);
          }
        }
        list.forEach((e, i) => { targetPortX[e.id] = Math.round(xs[i]); });
      }
    });

    // Count outgoing drawn edges per source leaving row bu.row -> bu.row + 1 (including dummy starts)
    const outFwdCount = {};
    drawnEdges.forEach((e) => {
      const bu = boxById[e.from], bv = boxById[e.to];
      if (bu && bv && !backEdgeSet.has(e.id) && bv.row > bu.row && !(ownTimedEdgeSet.has(e.id) && bv.row - bu.row > 3)) {
        outFwdCount[e.from] = (outFwdCount[e.from] || 0) + 1;
      }
    });

    // Helper: usable Y range inside the gap between row r and row r+1 (respecting stage headers)
    const gapBandY = (r, xA, xB) => {
      const rowA = allRows[r], rowB = allRows[r + 1];
      let minY = rowA.bottom + 8, maxY = rowB.top - 8;
      if (rowA.stageId !== rowB.stageId) {
        const stB = stageBands.find((s) => s.id === rowB.stageId);
        if (stB && stB.headerRects.length) {
          const hBot = Math.max(...stB.headerRects.map((hr) => hr.y + hr.h));
          const hitsHdr = stB.headerRects.some((hr) => hr.x + hr.w >= Math.min(xA, xB) - 6 && hr.x <= Math.max(xA, xB) + 6);
          if (hitsHdr && hBot + 8 < maxY) minY = Math.max(minY, hBot + 7);
        }
      }
      return { minY, maxY: Math.max(minY + 4, maxY), midY: Math.round((minY + Math.max(minY + 4, maxY)) / 2) };
    };

    // Pre-assign optimal vertical dummy lane X per (source, span) and reserve in vTracks immediately (zero shared vertical trunks!)
    const dummyTrunkX = {};
    drawnEdges.forEach((e) => {
      const bu = boxById[e.from], bv = boxById[e.to];
      const chain = dummyIdsByEdge[e.id];
      if (!bu || !bv || backEdgeSet.has(e.id) || !chain || !chain.length) return;
      const dKey = `${e.from}:${bu.row + 1}:${bv.row - 1}`;
      if (dummyTrunkX[dKey] !== undefined) return;
      const portX = targetPortX[e.id] !== undefined ? targetPortX[e.id] : bv.cx;
      const tr = targetBoxOf(e);
      const gbTop = gapBandY(bu.row, bu.cx, portX), gbBot = gapBandY(bv.row - 1, bu.cx, portX);
      const prefLane = nodeInfo[chain[0]] ? nodeInfo[chain[0]].cx : Math.round((bu.cx + portX) / 2);
      let lx;
      if (Math.abs(bu.cx - portX) <= 3 && vFree(portX, bu.errorNoteBottom || (bu.y + bu.h), tr.y - 2, e.from, bu.id, bv.id)) {
        lx = portX;
      } else if (vFree(prefLane, gbTop.minY, gbBot.maxY, e.from, bu.id, bv.id)) {
        lx = prefLane;
      } else {
        lx = allocV(prefLane, BAND_X + 12, BAND_X + BAND_W - 12, gbTop.minY, gbBot.maxY, e.from, bu.id, bv.id);
      }
      dummyTrunkX[dKey] = lx;
      vTracks.push({ x: lx, y1: gbTop.minY, y2: gbBot.maxY, src: e.from });
    });

    // Exact channel-routing Y-track order optimizer per gap (r -> r+1): minimizes horizontal-vs-vertical crossings
    const preGapBusY = {}; // `${r}|${src}` -> optimal Y
    const srcHasFanInGap = {}; // `${r}|${src}` -> true if src forks horizontally in gap r
    const gapSpecs = Array.from({ length: Math.max(0, allRows.length - 1) }, () => ({}));
    drawnEdges.forEach((e) => {
      const bu = boxById[e.from], bv = boxById[e.to];
      if (!bu || !bv || backEdgeSet.has(e.id) || bv.row <= bu.row) return;
      const portX = targetPortX[e.id] !== undefined ? targetPortX[e.id] : bv.cx;
      const chain = dummyIdsByEdge[e.id];
      if (bv.row === bu.row + 1) {
        const sp = gapSpecs[bu.row][e.from] = gapSpecs[bu.row][e.from] || { src: e.from, stemX: bu.cx, ports: [] };
        sp.ports.push(portX);
      } else if (chain && chain.length) {
        const dKey = `${e.from}:${bu.row + 1}:${bv.row - 1}`;
        const lx = dummyTrunkX[dKey];
        const spTop = gapSpecs[bu.row][e.from] = gapSpecs[bu.row][e.from] || { src: e.from, stemX: bu.cx, ports: [] };
        if (!spTop.ports.includes(lx)) spTop.ports.push(lx);
        const spBot = gapSpecs[bv.row - 1][e.from] = gapSpecs[bv.row - 1][e.from] || { src: e.from, stemX: lx, ports: [] };
        spBot.ports.push(portX);
      }
    });
    for (let r = 0; r < gapSpecs.length; r++) {
      const entries = Object.values(gapSpecs[r]);
      const joggers = entries.filter((sp) => sp.ports.some((px) => Math.abs(px - sp.stemX) > 3));
      joggers.forEach((sp) => {
        if (sp.ports.length >= 2) srcHasFanInGap[`${r}|${sp.src}`] = true;
      });
      if (!joggers.length) continue;
      // Assign Y levels for joggers in gap r minimizing H-vs-V crossings among all entries in gap r
      const scoreOrder = (ord) => {
        const rank = {};
        ord.forEach((sp, i) => { rank[sp.src] = i; });
        let c = 0;
        for (const h of ord) {
          const rH = rank[h.src];
          const xL = Math.min(h.stemX, ...h.ports), xR = Math.max(h.stemX, ...h.ports);
          for (const v of entries) {
            if (v.src === h.src) continue;
            const rV = rank[v.src];
            // Vertical stem of v runs from top down to rV (or bottom if v doesn't jog)
            if (v.stemX > xL + 1 && v.stemX < xR - 1 && (rV === undefined || rV > rH)) c++;
            // Vertical drops of v run from rV down to bottom
            if (rV !== undefined && rV < rH) {
              for (const px of v.ports) if (px > xL + 1 && px < xR - 1) c++;
            }
          }
        }
        return c;
      };
      let bestOrd = joggers;
      if (joggers.length >= 2 && joggers.length <= 6) {
        let bestSc = Infinity;
        for (const perm of permuteSmall(joggers)) {
          const sc = scoreOrder(perm);
          if (sc < bestSc) { bestSc = sc; bestOrd = perm; }
        }
      }
      const allXs = joggers.flatMap((sp) => [sp.stemX, ...sp.ports]);
      const gb = gapBandY(r, Math.min(...allXs), Math.max(...allXs));
      const nJ = bestOrd.length;
      const stepY = nJ > 1 ? Math.max(7, Math.min(12, Math.floor((gb.maxY - gb.minY) / (nJ + 0.4)))) : 0;
      const startY0 = nJ > 1 ? Math.round((gb.minY + gb.maxY - stepY * (nJ - 1)) / 2) : gb.midY;
      bestOrd.forEach((sp, i) => {
        const xL = Math.min(sp.stemX, ...sp.ports), xR = Math.max(sp.stemX, ...sp.ports);
        preGapBusY[`${r}|${sp.src}`] = allocH(startY0 + i * stepY, gb.minY, gb.maxY, xL, xR, sp.src);
      });
    }

    // Route shortest/straight edges first, then dummy chains, then long right-corridor bypasses
    const ordered = drawnEdges.slice().sort((a, b) => {
      const ba = boxById[a.from], bta = boxById[a.to], bb = boxById[b.from], btb = boxById[b.to];
      const sa = ba && bta ? Math.abs(bta.row - ba.row) : 99;
      const sb = bb && btb ? Math.abs(btb.row - bb.row) : 99;
      if (sa !== sb) return sa - sb;
      return (a.from < b.from ? -1 : a.from > b.from ? 1 : 0);
    });

    for (const e of ordered) {
      const bu = boxById[e.from], bv = boxById[e.to];
      if (!bu || !bv) continue;
      const isBack = backEdgeSet.has(e.id) || bv.row < bu.row;
      const tr = targetBoxOf(e);
      const startY = bu.errorNoteBottom || (bu.y + bu.h), endY = tr.y - 2;
      const stroke = compStroke(e.compId);
      const grpMeta = e.targetGroupIds ? { targetGroupIds: e.targetGroupIds, targetGroupCompId: e.targetGroupCompId } : {};

      if (isBack) {
        const gxL = allocV(10, 6, 26, bv.cy, bu.cy, e.from, bu.id, bv.id);
        const { d, segs } = buildOrthPath([[bu.x, bu.cy], [gxL, bu.cy], [gxL, bv.cy], [bv.x - 2, bv.cy]]);
        commitSegs(segs, e.from);
        routedEdges.push({ id: e.id, from: e.from, to: e.to, compId: e.compId, kind: "cycle", d, segs, anchor: { x: gxL, y: Math.round((bu.cy + bv.cy) / 2), side: "right" } });
        continue;
      }
      if (bu.row === bv.row) {
        const sx = bu.cx > bv.cx ? bu.x : bu.x + bu.w, tx = bu.cx > bv.cx ? bv.x + bv.w + 2 : bv.x - 2;
        const { d, segs } = buildOrthPath([[sx, bu.cy], [tx, bu.cy]]);
        commitSegs(segs, e.from);
        routedEdges.push({ id: e.id, from: e.from, to: e.to, compId: e.compId, kind: "normal", d, segs, anchor: { x: Math.round((sx + tx) / 2), y: bu.cy, side: "top" } });
        continue;
      }

      const portX = targetPortX[e.id] !== undefined ? targetPortX[e.id] : bv.cx;
      const chain = dummyIdsByEdge[e.id];
      const isLongCorridor = (!chain || !chain.length) && bv.row > bu.row + 1;

      if (isLongCorridor) {
        let maxIntR = 0;
        for (let ir = bu.row + 1; ir < bv.row; ir++) allRows[ir].boxes.forEach((b) => { maxIntR = Math.max(maxIntR, b.x + b.w); });
        const hasRightSib = allRows[bu.row].boxes.some((s) => s.id !== bu.id && s.x > bu.x + bu.w - 4);
        const exitY = hasRightSib
          ? allocH(allRows[bu.row].bottom + 12, allRows[bu.row].bottom + 8, allRows[bu.row + 1].top - 8, bu.cx, BAND_X + BAND_W - 10, e.from)
          : bu.cy + 6;
        let trunkX = skipTrunk[e.from];
        if (trunkX === undefined) {
          trunkX = allocV(Math.max(maxIntR + 18, bu.x + bu.w + 24, 606), Math.max(maxIntR + 12, 598), BAND_X + BAND_W - 8, exitY, endY, e.from, bu.id, bv.id);
          skipTrunk[e.from] = trunkX;
        }
        const gbEnd = gapBandY(bv.row - 1, Math.min(portX, trunkX), Math.max(portX, trunkX));
        const enterY = allocH(gbEnd.midY, gbEnd.minY, gbEnd.maxY, Math.min(portX, trunkX), Math.max(portX, trunkX), e.from);
        const pts = hasRightSib
          ? [[bu.cx, startY], [bu.cx, exitY], [trunkX, exitY], [trunkX, enterY], [portX, enterY], [portX, endY]]
          : [[bu.x + bu.w, exitY], [trunkX, exitY], [trunkX, enterY], [portX, enterY], [portX, endY]];
        const { d, segs } = buildOrthPath(pts);
        commitSegs(segs, e.from);
        routedEdges.push({
          id: e.id, from: e.from, to: e.to, compId: e.compId, kind: "skip", d, segs,
          anchor: { x: bu.x + bu.w + 18, y: exitY + 18, side: "right", trunkX, exitY },
        });
        continue;
      }

      if (bv.row === bu.row + 1) {
        const stB = stageBands.find((s) => s.id === bv.stageId);
        const gb = gapBandY(bu.row, bu.cx, portX);
        const gk = `${bu.row}|${e.from}`;
        // If this source fans out horizontally in this gap, keep straight drop ONLY when portX == bu.cx (clean T-branch, zero self-crossing!)
        const mustUseBus = Boolean(srcHasFanInGap[gk]);
        const alignedX = Math.abs(bu.cx - portX) <= 3
          ? portX
          : (!mustUseBus && portX >= bu.x + 10 && portX <= bu.x + bu.w - 10 && outFwdCount[e.from] === 1 ? portX : null);
        if (alignedX !== null && vFree(alignedX, startY, endY, e.from, bu.id, bv.id)) {
          const isMainDirect = stroke.fat && stroke.w >= 2.0 && bu.q.role !== "input" && ((outAdj[bu.id] || []).length <= 2 || stroke.hot || Boolean(e.targetGroupCompId));
          const hdrTop = stB && stB.headerRects.length ? Math.min(...stB.headerRects.map((hr) => hr.y)) : 0;
          const hdrBot = stB && stB.headerRects.length ? Math.max(...stB.headerRects.map((hr) => hr.y + hr.h)) : 0;
          const yLow = bu.stageId !== bv.stageId && hdrBot > 0 ? Math.max(startY, hdrBot + 6) : startY;
          if (isMainDirect) {
            const yHead = tr.y - 1, hh = stroke.w > 5 ? 9 : stroke.w > 3 ? 7 : 5.5, hl = stroke.w > 5 ? 11 : 8;
            commitSegs([[alignedX, startY, alignedX, yHead]], e.from);
            routedEdges.push({
              id: e.id, from: e.from, to: e.to, compId: e.compId, ...grpMeta, kind: "fat", hot: stroke.hot, w: stroke.w,
              x: alignedX, y1: startY, y2: yHead, hh, hl, segs: [[alignedX, startY, alignedX, yHead]],
              anchor: { x: alignedX, y: Math.round((yLow + yHead) / 2), side: "right" },
            });
            continue;
          }
          const { d, segs } = buildOrthPath([[alignedX, startY], [alignedX, endY]]);
          commitSegs(segs, e.from);
          routedEdges.push({
            id: e.id, from: e.from, to: e.to, compId: e.compId, ...grpMeta, kind: stroke.w > 1.8 ? "w2" : "normal", d, segs,
            anchor: { x: alignedX, y: Math.round((yLow + endY) / 2), side: "right" },
          });
          continue;
        }
        const exitX = bu.cx;
        let busY = preGapBusY[gk] !== undefined ? preGapBusY[gk] : busYOut[gk];
        if (busY === undefined || !hFree(busY, Math.min(exitX, portX), Math.max(exitX, portX), e.from)) {
          busY = allocH(gb.midY, gb.minY, gb.maxY, Math.min(exitX, portX), Math.max(exitX, portX), e.from);
        }
        busYOut[gk] = busY;
        const hdrHit = blockingHdr(exitX, startY, busY);
        let pts;
        if (hdrHit && bu.stageId !== bv.stageId) {
          const stB = stageBands.find((s) => s.id === bv.stageId);
          const bHdrs = (stB && stB.headerRects.length) ? stB.headerRects : [hdrHit];
          const hTop = Math.min(...bHdrs.map((r) => r.y));
          const hMaxR = Math.max(...bHdrs.map((r) => r.x + r.w));
          const jogTop = allocH(Math.min(hTop - 6, allRows[bu.row].bottom + 9), allRows[bu.row].bottom + 5, hTop - 4, exitX, hMaxR + 16, e.from);
          const jogX = allocV(hMaxR + 12, hMaxR + 8, BAND_X + BAND_W - 10, jogTop, busY, e.from, bu.id, bv.id);
          pts = [[exitX, startY], [exitX, jogTop], [jogX, jogTop], [jogX, busY], [portX, busY], [portX, endY]];
        } else {
          pts = [[exitX, startY], [exitX, busY], [portX, busY], [portX, endY]];
        }
        const { d, segs } = buildOrthPath(pts);
        commitSegs(segs, e.from);
        const hdrBotB = bu.stageId !== bv.stageId && stB && stB.headerRects.length ? Math.max(...stB.headerRects.map((hr) => hr.y + hr.h)) : 0;
        const ancTop = hdrBotB > 0 ? Math.max(busY, hdrBotB + 6) : busY;
        routedEdges.push({
          id: e.id, from: e.from, to: e.to, compId: e.compId, ...grpMeta, kind: stroke.w > 1.8 ? "w2" : "normal", d, segs,
          anchor: { x: portX, y: Math.round((ancTop + endY) / 2), side: "right" },
        });
        continue;
      }

      // Multi-row drawn edge routed straight through its Sugiyama virtual dummy lane!
      const dKey = `${e.from}:${bu.row + 1}:${bv.row - 1}`;
      const laneX = dummyTrunkX[dKey];
      const gbTop = gapBandY(bu.row, bu.cx, portX), gbBot = gapBandY(bv.row - 1, bu.cx, portX);
      const gkTop = `${bu.row}|${e.from}`, gkBot = `${bv.row - 1}|${e.from}`;
      let pts;
      if (Math.abs(bu.cx - laneX) <= 3 && Math.abs(portX - laneX) <= 3 && !srcHasFanInGap[gkTop] && !srcHasFanInGap[gkBot] && vFree(laneX, startY, endY, e.from, bu.id, bv.id)) {
        pts = [[laneX, startY], [laneX, endY]];
      } else {
        const ptsBuilder = [[bu.cx, startY]];
        if (Math.abs(bu.cx - laneX) > 2 || srcHasFanInGap[gkTop]) {
          let yExit = preGapBusY[gkTop] !== undefined ? preGapBusY[gkTop] : busYOut[gkTop];
          if (yExit === undefined || !hFree(yExit, Math.min(bu.cx, laneX), Math.max(bu.cx, laneX), e.from)) {
            yExit = allocH(gbTop.midY, gbTop.minY, gbTop.maxY, Math.min(bu.cx, laneX), Math.max(bu.cx, laneX), e.from);
          }
          busYOut[gkTop] = yExit;
          ptsBuilder.push([bu.cx, yExit], [laneX, yExit]);
        }
        if (Math.abs(portX - laneX) > 2 || srcHasFanInGap[gkBot]) {
          let yEnter = preGapBusY[gkBot] !== undefined ? preGapBusY[gkBot] : busYOut[gkBot];
          if (yEnter === undefined || !hFree(yEnter, Math.min(laneX, portX), Math.max(laneX, portX), e.from)) {
            yEnter = allocH(gbBot.midY, gbBot.minY, gbBot.maxY, Math.min(laneX, portX), Math.max(laneX, portX), e.from);
          }
          busYOut[gkBot] = yEnter;
          ptsBuilder.push([laneX, yEnter], [portX, yEnter]);
        }
        ptsBuilder.push([portX, endY]);
        pts = ptsBuilder;
      }
      const { d, segs } = buildOrthPath(pts);
      commitSegs(segs, e.from);
      routedEdges.push({
        id: e.id, from: e.from, to: e.to, compId: e.compId, ...grpMeta, kind: stroke.w > 1.8 ? "w2" : "normal", d, segs,
        anchor: { x: laneX, y: Math.round((allRows[bv.row - 1].bottom + allRows[bv.row].top) / 2), side: "right" },
      });
    }
    return { routedEdges, skipTrunk };
  }

  function computeVerticalLayout(map, opts) {
    const compact = Boolean(opts && opts.compact), phoneSmall = Boolean(opts && opts.phoneSmall);
    const fontPx = compact ? (phoneSmall ? 20.5 : 18.5) : 16;
    const MAIN_W = 640, BAND_X = 2, BAND_W = 632;
    const stages = Array.isArray(map.stages) && map.stages.length ? map.stages : [{ id: "_default", name: map.title || "", note: "" }];
    const qtys = map.quantities || [], comps = map.computations || [], routes = map.routes || [];
    const idx = buildDepIndex(map);

    // 1. Visual edges & back-edge detection (cycles route cleanly in left corridor)
    const visualEdges = [], edgeSeen = new Set();
    const outAdj = Object.fromEntries(qtys.map((q) => [q.id, []])), inAdj = Object.fromEntries(qtys.map((q) => [q.id, []]));
    const addEdge = (from, to, compId) => {
      if (!idx.qtyById[from] || !idx.qtyById[to] || from === to) return;
      const id = `${from}>${to}`;
      if (edgeSeen.has(id)) return;
      edgeSeen.add(id); visualEdges.push({ id, from, to, compId: compId || null });
      outAdj[from].push(to); inAdj[to].push(from);
    };
    const diffOv = opts && opts.diffOverlay && opts.diffOverlay.active ? opts.diffOverlay : null;
    qtys.forEach((q) => (q.depends_on || []).forEach((d) => addEdge(d, q.id, null)));
    comps.forEach((c) => Object.entries(c.outputs || {}).forEach(([oq, ins]) => (ins || []).forEach((iq) => addEdge(iq, oq, c.id))));
    if (diffOv && Array.isArray(diffOv.extraEdges)) diffOv.extraEdges.forEach((e) => addEdge(e.from, e.to, e.compId));

    const backEdgeSet = new Set(), dfsState = {};
    const dfs = (u) => {
      dfsState[u] = 1;
      for (const v of outAdj[u] || []) {
        if (dfsState[v] === 1) backEdgeSet.add(`${u}>${v}`);
        else if (!dfsState[v]) dfs(v);
      }
      dfsState[u] = 2;
    };
    qtys.forEach((q) => { if (!dfsState[q.id]) dfs(q.id); });

    const hasColHints = qtys.some((q) => q.hint && typeof q.hint.col === "number");
    const maxHintCols = qtys.reduce((m, q) => (q.hint && typeof q.hint.col === "number" ? Math.max(m, q.hint.col + (q.hint.span || 1)) : m), 1);
    const N_LANES = hasColHints ? Math.max(2, Math.min(5, maxHintCols)) : 4;
    let laneCenters = [], slotW = compact ? 116 : 110;
    if (hasColHints && N_LANES === 5) laneCenters = compact ? [68, 193, 318, 443, 568] : [70, 190, 310, 430, 550];
    else if (hasColHints) {
      const stride = Math.floor(556 / N_LANES);
      slotW = Math.min(138, stride - 14);
      laneCenters = Array.from({ length: N_LANES }, (_, i) => Math.round(28 + stride * i + stride / 2));
    }

    // 2. Stage bands & row placement
    const stageQtys = Object.fromEntries(stages.map((s) => [s.id, []]));
    qtys.forEach((q) => stageQtys[q.stage && stageQtys[q.stage] ? q.stage : stages[0].id].push(q));
    // Map multi-output computations -> their sibling output IDs (for hint-free grouping)
    const siblingCompOf = {};
    const compSiblings = {};
    if (!hasColHints) {
      comps.forEach((c) => {
        const okeys = Object.keys(c.outputs || {}).filter((k) => idx.qtyById[k]);
        if (okeys.length >= 2) {
          compSiblings[c.id] = okeys;
          okeys.forEach((k) => { siblingCompOf[k] = c.id; });
        }
      });
    }
    // Loop return annotations (prev_inputs: never creates a graph cycle)
    const loopBackTargets = {};
    qtys.forEach((q) => {
      (q.prev_inputs || []).forEach((srcId) => {
        if (idx.qtyById[srcId]) (loopBackTargets[srcId] = loopBackTargets[srcId] || []).push(q.name);
      });
    });
    comps.forEach((c) => {
      (c.prev_inputs || []).forEach((srcId) => {
        if (idx.qtyById[srcId]) {
          const tgt = loopBackTargets[srcId] = loopBackTargets[srcId] || [];
          if (!tgt.includes(c.name)) tgt.push(c.name);
        }
      });
    });

    const boxById = {}, stageBands = [], errorNotes = [], farNotes = [], loopNotes = [], outputGroups = [], allRows = [];
    let curY = 2;
    let hfState = null;

    // Map B1 shared-time containment: targetCompId -> [containedCompNames]
    const containedByComp = {};
    comps.forEach((c) => {
      if (c && c.time_in && idx.compById[c.time_in]) {
        (containedByComp[c.time_in] = containedByComp[c.time_in] || []).push(c.name);
      }
    });

    // Helper: slowest step stroke (computed once)
    let maxCompSec = 0, timedCount = 0;
    comps.forEach((c) => { const s = timeToSec(c.time, map); if (s !== null && s > 0) { timedCount++; if (s > maxCompSec) maxCompSec = s; } });
    const compStroke = (cid) => {
      const sec = cid && idx.compById[cid] ? timeToSec(idx.compById[cid].time, map) : null;
      if (!sec || maxCompSec <= 0) return { w: 1.5, fat: false, hot: false };
      const ratio = sec / maxCompSec, isSlow = timedCount > 1 && Math.abs(sec - maxCompSec) < 1e-9;
      if (isSlow || ratio >= 0.75) return { w: 7, fat: true, hot: isSlow };
      if (ratio >= 0.35) return { w: 3.6, fat: true, hot: false };
      if (ratio >= 0.14) return { w: 2.1, fat: true, hot: false };
      return { w: 1.5, fat: false, hot: false };
    };

    const extraRowGap = {}, extraStageHdrGap = {}, extraStageBottom = {};
    let routedEdges = [], skipTrunk = {}, pills = [], obstacles = [], allHeaderRects = [], pillHeaderBands = [];
    let mainBottomY = 2;

    if (!hasColHints) {
      // Standard hint-free layered pipeline (Rules 1-4): sink-pull rows -> far inputs -> global crossing min -> aligned/spanned X
      const { rows: hfRows, gRowOf, stageIdxOf } = buildHintFreeRows(stages, stageQtys, comps, inAdj, outAdj, backEdgeSet, idx, siblingCompOf, compSiblings, phoneSmall ? 4 : 5);
      const { drawnEdges, farInputsByTarget, ownTimedEdgeSet, groupTargetComps } = classifyHintFreeFarInputs(visualEdges, backEdgeSet, gRowOf, stageIdxOf, hfRows, comps, map);
      const { layered, layerEdges, dummyIdsByEdge } = minimizeHintFreeCrossings(hfRows, drawnEdges, backEdgeSet, ownTimedEdgeSet, gRowOf, siblingCompOf);
      const nodeInfo = assignHintFreeColumns(layered, layerEdges, fontPx);
      // Pre-size result capsules using real measured widths (standalone rows get full capsule width; shared sibling rows stay compact!)
      layered.forEach((row) => {
        const realInRow = row.filter((n) => !n.isDummy);
        realInRow.forEach((n) => {
          const inf = nodeInfo[n.id];
          if (inf && !inf.isDummy && inf.q && inf.q.role === "result") {
            if (realInRow.length === 1) {
              inf.w = Math.min(540, Math.max(inf.w, compact ? 520 : 480));
            } else {
              const gap = row.length >= 5 ? 8 : 12;
              const otherW = row.filter((o) => o.id !== n.id).reduce((s, o) => s + nodeInfo[o.id].w + gap, 0);
              const maxAllowed = Math.max(130, 580 - otherW);
              const probe = buildResultCapsuleModel(inf.q, map, diffOv, fontPx, compact, phoneSmall, maxAllowed);
              const needW = Math.max(...probe.lines.map((ln) => ln.reduce((s, c) => s + c.w, 0) + 14 * Math.max(0, ln.length - 1))) + 34;
              const targetW = Math.min(maxAllowed, Math.max(inf.w, Math.ceil(needW)));
              if (targetW !== inf.w) {
                inf.w = targetW;
                // Re-pack this row cleanly within [14, 594]
                let curX = 14;
                const totalWRow = row.reduce((s, o) => s + nodeInfo[o.id].w, 0) + Math.max(0, row.length - 1) * gap;
                curX = Math.max(14, Math.round(14 + (580 - totalWRow) / 2));
                row.forEach((o) => { nodeInfo[o.id].cx = Math.round(curX + nodeInfo[o.id].w / 2); curX += nodeInfo[o.id].w + gap; });
              }
            }
            inf.resultLayout = buildResultCapsuleModel(inf.q, map, diffOv, fontPx, compact, phoneSmall, inf.w);
            inf.h = inf.resultLayout.h;
          }
        });
      });
      hfState = { hfRows, gRowOf, drawnEdges, farInputsByTarget, ownTimedEdgeSet, groupTargetComps, layered, dummyIdsByEdge, nodeInfo };

      // Count distinct crossing sources in each gap to guarantee clean horizontal tracks & pill room
      const gapCrossSrcs = Array.from({ length: hfRows.length }, () => new Set());
      const stageHasIncomingTimed = {};
      drawnEdges.forEach((e) => {
        if (backEdgeSet.has(e.id)) return;
        const ru = gRowOf[e.from], rv = gRowOf[e.to];
        if (ru === undefined || rv === undefined || rv <= ru) return;
        if (stageIdxOf[e.from] !== stageIdxOf[e.to] && e.compId && timeToSec(idx.compById[e.compId] && idx.compById[e.compId].time, map) > 0) {
          stageHasIncomingTimed[stageIdxOf[e.to]] = true;
        }
        if (ownTimedEdgeSet.has(e.id) && rv - ru > 3) return;
        const uInf = nodeInfo[e.from], vInf = nodeInfo[e.to];
        if (rv === ru + 1) {
          if (uInf && vInf && Math.abs(uInf.cx - vInf.cx) > 4) gapCrossSrcs[ru].add(e.from);
        } else {
          gapCrossSrcs[ru].add(e.from);
          gapCrossSrcs[rv - 1].add(e.from);
        }
      });

      const rowsByStage = Object.fromEntries(stages.map((s) => [s.id, []]));
      hfRows.forEach((r, gi) => rowsByStage[r.stageId].push({ gIdx: gi, r }));

      const buildHfRowsAndRoute = () => {
        Object.keys(boxById).forEach((k) => delete boxById[k]);
        stageBands.length = 0; errorNotes.length = 0; farNotes.length = 0; loopNotes.length = 0; outputGroups.length = 0; allRows.length = 0;
        pillHeaderBands = [];
        curY = 2;

        for (let sIdx = 0; sIdx < stages.length; sIdx++) {
          const st = stages[sIdx], stRows = rowsByStage[st.id] || [];
          if (!stRows.length && stages.length > 1) continue;
          const stInfo = idx.timeSummary.stages[st.id] || { display: "" };
          const stPre = !diffOv && (Boolean(preInfoOfRef(map, st.time)) || comps.some((c) => (c.stage === st.id || Object.keys(c.outputs || {}).some((k) => idx.qtyById[k] && idx.qtyById[k].stage === st.id)) && Boolean(preInfoOfRef(map, c.time))));
          const stTimeDisp = stInfo.display ? (stPre ? `${stInfo.display}（改前）` : stInfo.display) : "";
          const stTitleW = estTextW(st.name, fontPx) + (stTimeDisp ? 10 + estTextW(stTimeDisp, fontPx) : 0) + 4;
          const stNoteStr = st.note || "", stNoteW = stNoteStr ? estTextW(stNoteStr, fontPx * 0.86) + 6 : 0;
          const bandTop = curY, stTitleY = bandTop + Math.round(fontPx * 1.15) + 8, headerRects = [];
          let rowY = bandTop + 44, noteInline = true, stNoteX = 16, stNoteY = stTitleY;

          for (let sr = 0; sr < stRows.length; sr++) {
            const { gIdx } = stRows[sr];
            const realNodes = layered[gIdx].filter((n) => !n.isDummy).map((n) => nodeInfo[n.id]);
            if (sr === 0) {
              const minLeft = realNodes.reduce((m, b) => Math.min(m, b.cx - b.w / 2), Infinity);
              if (stNoteStr && sIdx === 0 && 16 + stTitleW + stNoteW <= BAND_W - 14) {
                noteInline = true; stNoteX = Math.round(16 + stTitleW + 14); stNoteY = stTitleY; rowY = stTitleY + 18;
              } else if (stNoteStr) {
                noteInline = false; stNoteX = 16; stNoteY = stTitleY + Math.round(fontPx * 1.36) + 4;
                rowY = minLeft >= 16 + Math.max(stTitleW, stNoteW) + 8 ? stTitleY + 14 : stNoteY + 18;
              } else rowY = stTitleY + 18;
              headerRects.push({ x: 14, y: stTitleY - Math.round(fontPx * 0.96), w: Math.ceil(stTitleW) + 2, h: Math.ceil(fontPx * 1.25) });
              if (stNoteStr) headerRects.push({ x: stNoteX - 2, y: stNoteY - Math.round(fontPx * 0.86), w: Math.ceil(stNoteW) + 2, h: Math.ceil(fontPx * 1.16) });
              if (headerRects.length) {
                const hdrTop = Math.min(...headerRects.map((hr) => hr.y));
                const hdrBot = Math.max(...headerRects.map((hr) => hr.y + hr.h));
                // Reserve full-width stage header band so no pill ever sits in the stage title/subtitle row!
                pillHeaderBands.push({ x: BAND_X, y: hdrTop - 2, w: BAND_W, h: (hdrBot - hdrTop) + 5 });
                if (sIdx > 0) {
                  const baseHdrGap = stageHasIncomingTimed[sIdx] ? Math.max(54, Math.ceil(fontPx * 2.9)) : 28;
                  rowY = Math.max(rowY, hdrBot + baseHdrGap + (extraStageHdrGap[sIdx] || 0));
                } else if (extraStageHdrGap[sIdx]) {
                  rowY += extraStageHdrGap[sIdx];
                }
              }
            }

            const maxH = realNodes.reduce((m, b) => Math.max(m, b.h), 40);
            const cy = Math.round(rowY + maxH / 2), gRow = allRows.length;
            const rowBoxes = realNodes.map((bp) => {
              const box = { id: bp.q.id, q: bp.q, stageId: st.id, row: gRow, cx: bp.cx, cy, x: Math.round(bp.cx - bp.w / 2), y: Math.round(cy - bp.h / 2), w: bp.w, h: bp.h, lines: bp.lines, resultLayout: bp.resultLayout || null, errorNoteBottom: null };
              return (boxById[box.id] = box);
            });

            // Subtle frame around contiguous sibling outputs of the same computation
            const byComp = {};
            rowBoxes.forEach((rb) => { const sc = siblingCompOf[rb.id]; if (sc) (byComp[sc] = byComp[sc] || []).push(rb); });
            let rowHasOutGrp = false;
            Object.entries(byComp).forEach(([cid, rbs]) => {
              if (rbs.length >= 2) {
                rowHasOutGrp = true;
                const gx = Math.min(...rbs.map((b) => b.x)) - 6, gy = Math.min(...rbs.map((b) => b.y)) - 6;
                const gx2 = Math.max(...rbs.map((b) => b.x + b.w)) + 6, gy2 = Math.max(...rbs.map((b) => b.y + b.h)) + 6;
                outputGroups.push({ compId: cid, x: gx, y: gy, w: gx2 - gx, h: gy2 - gy, hasGroupInputs: Boolean(groupTargetComps && groupTargetComps.has(cid)) });
              }
            });

            // Error notes under row boxes
            const enGroups = {}, enOrder = [];
            rowBoxes.forEach((rb) => {
              if (rb.q.error_note && rb.q.error_note.text) {
                const gk = rb.q.error_note.group || `_solo_${rb.id}`;
                let expTxt = expandPlaceholders(rb.q.error_note.text, map);
                let preChg = false, isDiffChg = false;
                if (diffOv && diffOv.kindById && diffOv.kindById[rb.id]) {
                  const bq = (diffOv.beforeMap && diffOv.beforeMap.quantities || []).find((x) => x && x.id === rb.id);
                  const oldTxt = bq && bq.error_note && bq.error_note.text ? expandPlaceholders(bq.error_note.text, diffOv.beforeMap) : "";
                  const dIt = diffOv.diffById && diffOv.diffById[rb.id];
                  const isPreInAfter = Boolean(preInfoOfRef(diffOv.afterMap, rb.q.error_note.metric) || preInfoOfExpr(diffOv.afterMap, rb.q.error_note.text));
                  if (oldTxt && expTxt && oldTxt !== expTxt) { expTxt = formatInlineTransition(oldTxt, expTxt, diffOv.isProposal ? "（预计）" : ""); isDiffChg = true; }
                  else if (oldTxt && isPreInAfter) { expTxt = `${oldTxt} → ${dIt && dIt.expected_accuracy ? shortExpectedForGraph(dIt.expected_accuracy) : "待测"}`; isDiffChg = true; }
                } else if (!diffOv && (preInfoOfRef(map, rb.q.error_note.metric) || preInfoOfExpr(map, rb.q.error_note.text))) {
                  expTxt = `${expTxt}（改前）`; preChg = true;
                }
                if (!enGroups[gk]) { enGroups[gk] = { qid: rb.id, text: expTxt, hot: Boolean(rb.q.error_note.hot) && !preChg, preChg, isDiffChg, boxes: [] }; enOrder.push(gk); }
                else if (isDiffChg && !enGroups[gk].isDiffChg) { enGroups[gk].qid = rb.id; enGroups[gk].text = expTxt; enGroups[gk].isDiffChg = true; }
                enGroups[gk].boxes.push(rb);
              }
            });
            let rowBottom = Math.round(rowY + maxH) + (rowHasOutGrp ? 8 : 0);
            const hasErrorNote = enOrder.length > 0;
            if (hasErrorNote) {
              const enStep = Math.max(18, Math.ceil(fontPx * 1.14));
              const enBaseY = rowBottom + Math.max(19, Math.ceil(fontPx * 1.18));
              const placedEnRects = [];
              let maxEnBot = rowBottom;
              enOrder.forEach((gk) => {
                const eg = enGroups[gk];
                const minX = Math.min(...eg.boxes.map((b) => b.x)), maxX = Math.max(...eg.boxes.map((b) => b.x + b.w));
                const enW = estTextW(eg.text, fontPx * 0.86) + 8;
                const enCx = Math.max(BAND_X + Math.ceil(enW / 2) + 6, Math.min(BAND_X + BAND_W - Math.ceil(enW / 2) - 6, Math.round((minX + maxX) / 2)));
                let enY = enBaseY;
                let rc = { x: enCx - enW / 2, y: enY - Math.ceil(fontPx * 0.88), w: enW, h: enStep };
                while (placedEnRects.some((pr) => rectHits(rc, pr, 4))) {
                  enY += enStep;
                  rc = { x: enCx - enW / 2, y: enY - Math.ceil(fontPx * 0.88), w: enW, h: enStep };
                }
                placedEnRects.push(rc);
                eg.boxes.forEach((b) => { b.errorNoteBottom = Math.max(b.errorNoteBottom || 0, enY + 9); });
                errorNotes.push({ qid: eg.qid, x: enCx, y: enY, text: eg.text, hot: eg.hot, preChg: eg.preChg, isDiffChg: eg.isDiffChg, rect: rc });
                maxEnBot = Math.max(maxEnBot, enY + 8);
              });
              rowBottom = maxEnBot;
            }

            // Rule 4: quiet edge notes ("用到 ...") for far inputs without an own timed step (merge identical sibling sets)
            const farGroups = [], farKeyMap = {};
            rowBoxes.forEach((rb) => {
              const srcs = farInputsByTarget[rb.id];
              if (!srcs || !srcs.length) return;
              const uniqSrcs = [...new Set(srcs)];
              const sig = uniqSrcs.join(",");
              const sc = siblingCompOf[rb.id];
              const mergeKey = sc ? `${sc}|${sig}` : `_solo_${rb.id}`;
              if (!farKeyMap[mergeKey]) {
                farKeyMap[mergeKey] = { tgtBoxes: [], srcIds: uniqSrcs };
                farGroups.push(farKeyMap[mergeKey]);
              }
              farKeyMap[mergeKey].tgtBoxes.push(rb);
            });
            if (farGroups.length) {
              const fnStep = Math.max(17, Math.ceil(fontPx * 1.12));
              const fnBaseY = rowBottom + Math.max(17, Math.ceil(fontPx * 1.18));
              const placedFnRects = [];
              let maxFnBot = rowBottom;
              farGroups.forEach((fg) => {
                const srcNames = fg.srcIds.map((sid) => (idx.qtyById[sid] ? idx.qtyById[sid].name : sid));
                const txt = formatFarInputNote(srcNames);
                const fw = estTextW(txt, fontPx * 0.82) + 8;
                const minX = Math.min(...fg.tgtBoxes.map((b) => b.x)), maxX = Math.max(...fg.tgtBoxes.map((b) => b.x + b.w));
                const farRightLim = 592;
                const minCx = BAND_X + Math.ceil(fw / 2) + 8, maxCx = Math.max(minCx, farRightLim - Math.ceil(fw / 2));
                let fcx = Math.max(minCx, Math.min(maxCx, Math.round((minX + maxX) / 2)));
                // Avoid crossing outgoing vertical stems of other boxes on the same row
                const otherStems = rowBoxes
                  .filter((ob) => !fg.tgtBoxes.includes(ob) && (outAdj[ob.id] || []).length > 0)
                  .map((ob) => ob.cx);
                const hitsStem = (cxCand) => otherStems.some((sx) => sx >= cxCand - fw / 2 - 6 && sx <= cxCand + fw / 2 + 6);
                if (hitsStem(fcx)) {
                  const candsCx = [];
                  for (const sx of otherStems) {
                    const rightC = Math.round(sx + fw / 2 + 12);
                    if (rightC >= minCx && rightC <= maxCx) candsCx.push(rightC);
                    const leftC = Math.round(sx - fw / 2 - 12);
                    if (leftC >= minCx && leftC <= maxCx) candsCx.push(leftC);
                  }
                  candsCx.push(maxCx, minCx);
                  const bestCx = candsCx.filter((c) => !hitsStem(c)).sort((a, b) => Math.abs(a - fcx) - Math.abs(b - fcx))[0];
                  if (bestCx !== undefined) fcx = bestCx;
                }
                let fy = fnBaseY;
                let rc = { x: fcx - fw / 2, y: fy - Math.ceil(fontPx * 0.84), w: fw, h: fnStep };
                while (placedFnRects.some((pr) => rectHits(rc, pr, 4))) {
                  fy += fnStep;
                  rc = { x: fcx - fw / 2, y: fy - Math.ceil(fontPx * 0.84), w: fw, h: fnStep };
                }
                placedFnRects.push(rc);
                fg.tgtBoxes.forEach((b) => { b.errorNoteBottom = Math.max(b.errorNoteBottom || 0, fy + 7); });
                farNotes.push({ tgtIds: fg.tgtBoxes.map((b) => b.id), srcIds: fg.srcIds, x: fcx, y: fy, text: txt, rect: rc });
                maxFnBot = Math.max(maxFnBot, fy + 7);
              });
              rowBottom = maxFnBot;
            }

            // Loop return cues (prev_inputs)
            const loopHere = rowBoxes.filter((rb) => loopBackTargets[rb.id] && loopBackTargets[rb.id].length);
            if (loopHere.length) {
              const lnY = rowBottom + Math.max(18, Math.ceil(fontPx * 1.15));
              loopHere.forEach((rb) => {
                const txt = `↺ 返回「${loopBackTargets[rb.id].join("、")}」进入下一轮`;
                const lw = estTextW(txt, fontPx * 0.8) + 8;
                const lcx = Math.max(BAND_X + Math.ceil(lw / 2) + 8, Math.min(BAND_X + BAND_W - Math.ceil(lw / 2) - 8, rb.cx));
                rb.errorNoteBottom = Math.max(rb.errorNoteBottom || 0, lnY + 8);
                loopNotes.push({ qid: rb.id, x: lcx, y: lnY, text: txt, rect: { x: lcx - lw / 2, y: lnY - Math.ceil(fontPx * 0.82), w: lw, h: Math.max(17, Math.ceil(fontPx * 1.1)) } });
              });
              rowBottom = lnY + 8;
            }
            allRows.push({ idx: gRow, stageId: st.id, top: Math.round(rowY), bottom: rowBottom, cy, boxes: rowBoxes, hasErrorNote });

            const nCrossSrc = gapCrossSrcs[gRow] ? gapCrossSrcs[gRow].size : 0;
            const nextRowHasGrp = (sr + 1 < stRows.length) && layered[stRows[sr + 1].gIdx].some((n) => !n.isDummy && siblingCompOf[n.id] && groupTargetComps && groupTargetComps.has(siblingCompOf[n.id]));
            const autoGap = Math.max(54, Math.ceil(fontPx * 3.4));
            const hasPreMap = Boolean(map.pre_change_numbers && Object.keys(map.pre_change_numbers).length);
            const compactExtra = compact && (diffOv || hasPreMap);
            const grpExtra = nextRowHasGrp ? (compact ? 42 : 20) : 0;
            let gap = Math.max(autoGap, 28 + nCrossSrc * 11 + (compactExtra ? 16 : 0) + grpExtra);
            if (hasErrorNote || farGroups.length) gap = Math.max(gap - 4, 46 + nCrossSrc * 9 + grpExtra);
            gap += extraRowGap[gRow] || 0;
            rowY = rowBottom + gap;
          }

          const bandBottom = (allRows.length ? allRows[allRows.length - 1].bottom : bandTop + 48) + 16 + (extraStageBottom[sIdx] || 0);
          stageBands.push({
            id: st.id, name: st.name, timeText: stTimeDisp, timePre: stPre, titleY: stTitleY,
            note: stNoteStr, noteInline, noteX: stNoteX, noteY: stNoteY,
            x: BAND_X, y: bandTop, w: BAND_W, h: bandBottom - bandTop, headerRects,
          });
          curY = bandBottom + 6;
        }
        mainBottomY = curY;
        allHeaderRects = stageBands.flatMap((s) => s.headerRects);
        const res = routeHintFreeEdges({
          drawnEdges: hfState.drawnEdges, backEdgeSet, ownTimedEdgeSet: hfState.ownTimedEdgeSet,
          dummyIdsByEdge: hfState.dummyIdsByEdge, nodeInfo: hfState.nodeInfo, boxById,
          outputGroups, allRows, stageBands, allHeaderRects, errorNotes, farNotes, loopNotes,
          compStroke, outAdj, BAND_X, BAND_W,
        });
        routedEdges = res.routedEdges;
        skipTrunk = res.skipTrunk;
      };
      hfState.buildHfRowsAndRoute = buildHfRowsAndRoute;
      buildHfRowsAndRoute();
    } else {
      // Stored v3 maps with explicit layout hints — kept pixel-identical
      for (let sIdx = 0; sIdx < stages.length; sIdx++) {
        const st = stages[sIdx], sList = stageQtys[st.id] || [];
        if (!sList.length && stages.length > 1) continue;
        const sIdSet = new Set(sList.map((q) => q.id)), localRow = {}, rowMemo = {};
        const getRow = (qid) => {
          if (rowMemo[qid] !== undefined) return rowMemo[qid];
          const q = idx.qtyById[qid];
          if (q.hint && typeof q.hint.row === "number") return (rowMemo[qid] = q.hint.row);
          if (q.role === "input") return (rowMemo[qid] = 0);
          let maxP = -1;
          for (const p of inAdj[qid] || []) if (sIdSet.has(p) && !backEdgeSet.has(`${p}>${qid}`)) maxP = Math.max(maxP, getRow(p));
          return (rowMemo[qid] = maxP + 1);
        };
        let maxLocalRow = 0;
        sList.forEach((q) => { localRow[q.id] = getRow(q.id); maxLocalRow = Math.max(maxLocalRow, localRow[q.id]); });
        sList.forEach((q) => {
          if (q.role === "result" && !(q.hint && typeof q.hint.row === "number") && sList.some((o) => o.id !== q.id && localRow[o.id] === maxLocalRow)) {
            localRow[q.id] = ++maxLocalRow;
          }
        });

        const buckets = {};
        sList.forEach((q) => (buckets[localRow[q.id]] = buckets[localRow[q.id]] || []).push(q));
        const stageRows = [];
        Object.keys(buckets).map(Number).sort((a, b) => a - b).forEach((rk) => {
          const items = buckets[rk].sort((x, y) => {
            const xc = x.hint && typeof x.hint.col === "number" ? x.hint.col : 999;
            const yc = y.hint && typeof y.hint.col === "number" ? y.hint.col : 999;
            if (xc !== yc) return xc - yc;
            const xo = x.hint && typeof x.hint.order === "number" ? x.hint.order : 0;
            const yo = y.hint && typeof y.hint.order === "number" ? y.hint.order : 0;
            if (xo !== yo) return xo - yo;
            const xr = diffOv && diffOv.kindById && (diffOv.kindById[x.id] === "removed" || diffOv.kindById[x.id] === "abandoned") ? 0 : 1;
            const yr = diffOv && diffOv.kindById && (diffOv.kindById[y.id] === "removed" || diffOv.kindById[y.id] === "abandoned") ? 0 : 1;
            return xr - yr;
          });
          const subRows = [];
          for (const it of items) {
            const c = it.hint && typeof it.hint.col === "number" ? it.hint.col : -1;
            const span = Math.max(1, (it.hint && it.hint.span) || 1);
            let placed = false;
            for (const sr of subRows) {
              const conflict = c >= 0 && sr.used.some((u) => !(c + span <= u[0] || u[1] <= c));
              if (!conflict) { sr.items.push(it); if (c >= 0) sr.used.push([c, c + span]); placed = true; break; }
            }
            if (!placed) subRows.push({ items: [it], used: c >= 0 ? [[c, c + span]] : [] });
          }
          subRows.forEach((sr) => stageRows.push(sr.items));
        });

        const stInfo = idx.timeSummary.stages[st.id] || { display: "" };
        const stPre = !diffOv && (Boolean(preInfoOfRef(map, st.time)) || comps.some((c) => (c.stage === st.id || Object.keys(c.outputs || {}).some((k) => idx.qtyById[k] && idx.qtyById[k].stage === st.id)) && Boolean(preInfoOfRef(map, c.time))));
        const stTimeDisp = stInfo.display ? (stPre ? `${stInfo.display}（改前）` : stInfo.display) : "";
        const stTitleW = estTextW(st.name, fontPx) + (stTimeDisp ? 10 + estTextW(stTimeDisp, fontPx) : 0) + 4;
        const stNoteStr = st.note || "", stNoteW = stNoteStr ? estTextW(stNoteStr, fontPx * 0.86) + 6 : 0;
        const bandTop = curY, stTitleY = bandTop + Math.round(fontPx * 1.15) + 8, headerRects = [];
        let rowY = bandTop + 44, noteInline = true, stNoteX = 16, stNoteY = stTitleY;

        const placeRowX = (items) => {
          const placed = [];
          items.forEach((q, i) => {
            const h = q.hint || {}, col = typeof h.col === "number" ? Math.max(0, Math.min(N_LANES - 1, h.col)) : i;
            const span = Math.max(1, Math.min(N_LANES - col, h.span || 1)), isRes = q.role === "result";
            let cx = (laneCenters[col] + laneCenters[col + span - 1]) / 2, bw, bh = isRes ? 50 : 40, lines = [q.name];
            if (isRes && (h.fill || span >= N_LANES - 1)) { bw = compact ? 556 : 500; cx = compact ? 318 : 340; }
            else if (h.fill && span >= 2) {
              const lE = laneCenters[col] - slotW / 2, rE = laneCenters[col + span - 1] + slotW / 2;
              bw = Math.round(rE - lE); cx = (lE + rE) / 2;
            } else if (span >= 2) {
              bw = Math.min(Math.round((laneCenters[col + span - 1] - laneCenters[col]) + slotW), Math.max(Math.max(110, estTextW(q.name, fontPx) + 34), items.length === 1 ? 190 : 120));
            } else {
              const nat = estTextW(q.name, fontPx) + 24;
              if (items.length === 1 && nat > slotW) bw = Math.min(260, Math.max(190, nat + 16));
              else { bw = slotW; lines = wrapLabel(q.name, bw - 10, fontPx); if (lines.length > 1) bh = Math.max(64, Math.ceil(lines.length * fontPx * 1.38 + 14)); }
            }
            cx = Math.max(BAND_X + 12 + bw / 2, Math.min(BAND_X + BAND_W - 12 - bw / 2, cx));
            placed.push({ q, cx: Math.round(cx), w: Math.round(bw), h: bh, lines });
          });
          placed.sort((a, b) => a.cx - b.cx);
          for (let p = 1; p < placed.length; p++) {
            const need = placed[p - 1].cx + placed[p - 1].w / 2 + 8 + placed[p].w / 2;
            if (placed[p].cx < need) placed[p].cx = Math.round(need);
          }
          const maxR = BAND_X + BAND_W - 12, minL = BAND_X + 12;
          if (placed.length && placed[placed.length - 1].cx + placed[placed.length - 1].w / 2 > maxR) {
            const totalWNeed = placed.reduce((s, b) => s + b.w, 0) + (placed.length - 1) * 8;
            const availW = maxR - minL;
            if (totalWNeed > availW) {
              const targetW = Math.max(76, Math.floor((availW - (placed.length - 1) * 8) / placed.length));
              placed.forEach((b) => {
                if (b.w > targetW) {
                  b.w = targetW;
                  b.lines = wrapLabel(b.q.name, b.w - 8, fontPx);
                  if (b.lines.length > 1) b.h = Math.max(64, Math.ceil(b.lines.length * fontPx * 1.38 + 14));
                }
              });
            }
            let curX = minL;
            placed.forEach((b) => { b.cx = Math.round(curX + b.w / 2); curX += b.w + 8; });
            const extra = maxR - (curX - 8);
            if (extra > 2) placed.forEach((b) => { b.cx = Math.round(b.cx + extra / 2); });
          }
          return placed;
        };

        for (let sr = 0; sr < stageRows.length; sr++) {
          const rItems = stageRows[sr], hPlaced = placeRowX(rItems);
          if (sr === 0) {
            const minLeft = hPlaced.reduce((m, b) => Math.min(m, b.cx - b.w / 2), Infinity);
            if (stNoteStr && sIdx === 0 && 16 + stTitleW + stNoteW <= BAND_W - 14) {
              noteInline = true; stNoteX = Math.round(16 + stTitleW + 14); stNoteY = stTitleY; rowY = stTitleY + 18;
            } else if (stNoteStr) {
              noteInline = false; stNoteX = 16; stNoteY = stTitleY + Math.round(fontPx * 1.36) + 4;
              rowY = minLeft >= 16 + Math.max(stTitleW, stNoteW) + 8 ? stTitleY + 14 : stNoteY + 18;
            } else rowY = stTitleY + 18;
            headerRects.push({ x: 14, y: stTitleY - Math.round(fontPx * 0.96), w: Math.ceil(stTitleW) + 2, h: Math.ceil(fontPx * 1.25) });
            if (stNoteStr) headerRects.push({ x: stNoteX - 2, y: stNoteY - Math.round(fontPx * 0.86), w: Math.ceil(stNoteW) + 2, h: Math.ceil(fontPx * 1.16) });
          }

          const maxH = hPlaced.reduce((m, b) => Math.max(m, b.h), 40);
          const cy = Math.round(rowY + maxH / 2), gRow = allRows.length;
          const rowBoxes = hPlaced.map((bp) => {
            const box = { id: bp.q.id, q: bp.q, stageId: st.id, row: gRow, cx: bp.cx, cy, x: Math.round(bp.cx - bp.w / 2), y: Math.round(cy - bp.h / 2), w: bp.w, h: bp.h, lines: bp.lines, errorNoteBottom: null };
            return (boxById[box.id] = box);
          });

          const enGroups = {}, enOrder = [];
          rowBoxes.forEach((rb) => {
            if (rb.q.error_note && rb.q.error_note.text) {
              const gk = rb.q.error_note.group || `_solo_${rb.id}`;
              let expTxt = expandPlaceholders(rb.q.error_note.text, map);
              let preChg = false, isDiffChg = false;
              if (diffOv && diffOv.kindById && diffOv.kindById[rb.id]) {
                const bq = (diffOv.beforeMap && diffOv.beforeMap.quantities || []).find((x) => x && x.id === rb.id);
                const oldTxt = bq && bq.error_note && bq.error_note.text ? expandPlaceholders(bq.error_note.text, diffOv.beforeMap) : "";
                const dIt = diffOv.diffById && diffOv.diffById[rb.id];
                const isPreInAfter = Boolean(preInfoOfRef(diffOv.afterMap, rb.q.error_note.metric) || preInfoOfExpr(diffOv.afterMap, rb.q.error_note.text));
                if (oldTxt && expTxt && oldTxt !== expTxt) {
                  expTxt = formatInlineTransition(oldTxt, expTxt, diffOv.isProposal ? "（预计）" : "");
                  isDiffChg = true;
                } else if (oldTxt && isPreInAfter) {
                  const expTag = dIt && dIt.expected_accuracy ? shortExpectedForGraph(dIt.expected_accuracy) : "待测";
                  expTxt = `${oldTxt} → ${expTag}`;
                  isDiffChg = true;
                }
              } else if (!diffOv && (preInfoOfRef(map, rb.q.error_note.metric) || preInfoOfExpr(map, rb.q.error_note.text))) {
                expTxt = `${expTxt}（改前）`;
                preChg = true;
              }
              if (!enGroups[gk]) { enGroups[gk] = { qid: rb.id, text: expTxt, hot: Boolean(rb.q.error_note.hot) && !preChg, preChg, isDiffChg, boxes: [] }; enOrder.push(gk); }
              else if (isDiffChg && !enGroups[gk].isDiffChg) { enGroups[gk].qid = rb.id; enGroups[gk].text = expTxt; enGroups[gk].isDiffChg = true; }
              enGroups[gk].boxes.push(rb);
            }
          });
          let rowBottom = Math.round(rowY + maxH);
          const hasErrorNote = enOrder.length > 0;
          if (hasErrorNote) {
            const enBaseY = rowBottom + 19;
            const placedEnRects = [];
            let maxEnBot = rowBottom;
            enOrder.forEach((gk) => {
              const eg = enGroups[gk];
              const minX = Math.min(...eg.boxes.map((b) => b.x)), maxX = Math.max(...eg.boxes.map((b) => b.x + b.w));
              const enW = estTextW(eg.text, fontPx * 0.86) + 8;
              const enCx = Math.max(BAND_X + Math.ceil(enW / 2) + 6, Math.min(BAND_X + BAND_W - Math.ceil(enW / 2) - 6, Math.round((minX + maxX) / 2)));
              let enY = enBaseY;
              let rc = { x: enCx - enW / 2, y: enY - 14, w: enW, h: 18 };
              while (placedEnRects.some((pr) => rectHits(rc, pr, 4))) {
                enY += 18;
                rc = { x: enCx - enW / 2, y: enY - 14, w: enW, h: 18 };
              }
              placedEnRects.push(rc);
              eg.boxes.forEach((b) => { b.errorNoteBottom = Math.max(b.errorNoteBottom || 0, enY + 9); });
              errorNotes.push({ qid: eg.qid, x: enCx, y: enY, text: eg.text, hot: eg.hot, preChg: eg.preChg, isDiffChg: eg.isDiffChg, rect: rc });
              maxEnBot = Math.max(maxEnBot, enY + 8);
            });
            rowBottom = maxEnBot;
          }
          const loopHere = rowBoxes.filter((rb) => loopBackTargets[rb.id] && loopBackTargets[rb.id].length);
          if (loopHere.length) {
            const lnY = rowBottom + 18;
            loopHere.forEach((rb) => {
              const txt = `↺ 返回「${loopBackTargets[rb.id].join("、")}」进入下一轮`;
              const lw = estTextW(txt, fontPx * 0.8) + 8;
              const lcx = Math.max(BAND_X + Math.ceil(lw / 2) + 8, Math.min(BAND_X + BAND_W - Math.ceil(lw / 2) - 8, rb.cx));
              rb.errorNoteBottom = lnY + 8;
              loopNotes.push({ qid: rb.id, x: lcx, y: lnY, text: txt, rect: { x: lcx - lw / 2, y: lnY - 13, w: lw, h: 17 } });
            });
            rowBottom = lnY + 8;
          }
          allRows.push({ idx: gRow, stageId: st.id, top: Math.round(rowY), bottom: rowBottom, cy, boxes: rowBoxes, hasErrorNote });

          const fanCounts = {};
          visualEdges.forEach((e) => { if (boxById[e.from] && boxById[e.from].row === gRow && !backEdgeSet.has(e.id)) fanCounts[e.from] = (fanCounts[e.from] || 0) + 1; });
          const multiFans = Object.values(fanCounts).filter((n) => n >= 2).length;
          const rowIsAuto = !rItems.some((q) => q.hint && typeof q.hint.col === "number");
          const autoGap = Math.max(60, Math.ceil(fontPx * 3.65));
          const hasPreMap = Boolean(map.pre_change_numbers && Object.keys(map.pre_change_numbers).length);
          const compactExtra = compact && (diffOv || hasPreMap);
          let gap = hasErrorNote ? (compactExtra ? (phoneSmall && diffOv ? 88 : 60) : (rowIsAuto ? Math.max(58, autoGap - 4) : 42)) : rowIsAuto ? autoGap : (compactExtra ? (phoneSmall && diffOv ? 96 : 66) : 48);
          if (multiFans >= 2) gap = Math.max(gap, compactExtra ? (phoneSmall && diffOv ? 98 : 68) : (rowIsAuto ? 64 : 54));
          rowY = rowBottom + gap;
        }

        const bandBottom = (allRows.length ? allRows[allRows.length - 1].bottom : bandTop + 48) + 16;
        stageBands.push({
          id: st.id, name: st.name, timeText: stTimeDisp, timePre: stPre, titleY: stTitleY,
          note: stNoteStr, noteInline, noteX: stNoteX, noteY: stNoteY,
          x: BAND_X, y: bandTop, w: BAND_W, h: bandBottom - bandTop, headerRects,
        });
        curY = bandBottom + 6;
      }
    }
    if (!hfState) {
      mainBottomY = curY;
      allHeaderRects = stageBands.flatMap((s) => s.headerRects);
      const blockingHeader = (x, y1, y2) => {
        const t = Math.min(y1, y2) + 2, b = Math.max(y1, y2) - 2;
        return allHeaderRects.find((r) => r.y + r.h > t && r.y < b && x >= r.x - 4 && x <= r.x + r.w + 4) || null;
      };
      const stripClear = (x, y1, y2, igA, igB, skipHdr) => {
        const t = Math.min(y1, y2) + 2, b = Math.max(y1, y2) - 2;
        if (b <= t) return true;
        for (const q of qtys) {
          const bx = boxById[q.id];
          if (bx && bx.id !== igA && bx.id !== igB && bx.y + bx.h > t && bx.y < b && x >= bx.x - 5 && x <= bx.x + bx.w + 5) return false;
        }
        if (errorNotes.some(({ rect: r }) => r.y + r.h > t && r.y < b && x >= r.x - 4 && x <= r.x + r.w + 4)) return false;
        return skipHdr || !blockingHeader(x, y1, y2);
      };
      const fanBusSlot = {}, rightCor = [], leftCor = [];
      const allocCor = (y1, y2, side, minRight) => {
        const topY = Math.min(y1, y2), botY = Math.max(y1, y2);
        const list = side === "left" ? leftCor : rightCor;
        const base = side === "left" ? 12 : Math.max(minRight, 570), step = side === "left" ? 10 : 11;
        for (let lane = 0; lane < 12; lane++) {
          const cand = Math.min(BAND_X + BAND_W - 8, base + lane * step);
          if (!list.some((it) => Math.abs(it.x - cand) < 6 && !(botY < it.y1 || topY > it.y2))) {
            list.push({ x: cand, y1: topY, y2: botY }); return cand;
          }
        }
        const fb = Math.min(BAND_X + BAND_W - 6, base);
        list.push({ x: fb, y1: topY, y2: botY }); return fb;
      };
      const adjOut = {}, adjIn = {}, busYOut = {}, busYIn = {};
      visualEdges.forEach((ev) => {
        const bu = boxById[ev.from], bv = boxById[ev.to];
        if (bu && bv && bv.row === bu.row + 1 && !backEdgeSet.has(ev.id)) {
          adjOut[ev.from] = (adjOut[ev.from] || 0) + 1;
          adjIn[ev.to] = (adjIn[ev.to] || 0) + 1;
        }
      });
      const orderedEdges = visualEdges.map((ev, i) => ({ ev, i })).sort((a, b) => {
        const ba = boxById[a.ev.from], bta = boxById[a.ev.to], bb = boxById[b.ev.from], btb = boxById[b.ev.to];
        const sa = ba && bta && bta.row > ba.row + 1 ? 1 : 0, sb = bb && btb && btb.row > bb.row + 1 ? 1 : 0;
        if (sa !== sb) return sa - sb;
        if (sa === 1 && a.ev.from !== b.ev.from) return a.ev.from < b.ev.from ? -1 : 1;
        if (sa === 1 && btb.row !== bta.row) return btb.row - bta.row;
        return a.i - b.i;
      }).map((w) => w.ev);

      for (const e of orderedEdges) {
        const bu = boxById[e.from], bv = boxById[e.to];
        if (!bu || !bv) continue;
        const isBack = backEdgeSet.has(e.id) || bv.row < bu.row;
        const startY = bu.errorNoteBottom || (bu.y + bu.h), endY = bv.y - 2, stroke = compStroke(e.compId);
        const segs = [];
        let d = "", kind = "normal", anchor = null;

        if (isBack) {
          const gxL = allocCor(bv.cy, bu.cy, "left", 10);
          d = `M${bu.x} ${bu.cy}H${gxL}V${bv.cy}H${bv.x - 2}`;
          segs.push([bu.x, bu.cy, gxL, bu.cy], [gxL, bu.cy, gxL, bv.cy], [gxL, bv.cy, bv.x - 2, bv.cy]);
          kind = "cycle"; anchor = { x: gxL, y: Math.round((bu.cy + bv.cy) / 2), side: "right" };
        } else if (bu.row === bv.row) {
          const sx = bu.cx > bv.cx ? bu.x : bu.x + bu.w, tx = bu.cx > bv.cx ? bv.x + bv.w + 2 : bv.x - 2;
          d = `M${sx} ${bu.cy}H${tx}`; segs.push([sx, bu.cy, tx, bu.cy]);
          anchor = { x: Math.round((sx + tx) / 2), y: bu.cy, side: "top" };
        } else {
          const ovL = Math.max(bu.x + 8, bv.x + 8), ovR = Math.min(bu.x + bu.w - 8, bv.x + bv.w - 8);
          let dropX = null, hdrBlock = null;
          if (ovL <= ovR) {
            const cx = Math.round(bu.cx >= ovL && bu.cx <= ovR ? bu.cx : bv.cx >= ovL && bv.cx <= ovR ? bv.cx : (ovL + ovR) / 2);
            if (stripClear(cx, startY, endY, bu.id, bv.id, false)) dropX = cx;
            else if (stripClear(cx, startY, endY, bu.id, bv.id, true)) hdrBlock = blockingHeader(cx, startY, endY);
          }
          const isMainDirect = dropX !== null && bv.row === bu.row + 1 && stroke.fat && (outAdj[bu.id].length <= 2 || e.compId === "inner" || stroke.hot);
          if (isMainDirect && stroke.w >= 2.0 && bu.q.role !== "input") {
            const yHead = bv.y - 1, hh = stroke.w > 5 ? 9 : stroke.w > 3 ? 7 : 5.5, hl = stroke.w > 5 ? 11 : 8;
            routedEdges.push({
              id: e.id, from: e.from, to: e.to, compId: e.compId, kind: "fat", hot: stroke.hot, w: stroke.w,
              x: dropX, y1: startY, y2: yHead, hh, hl, segs: [[dropX, startY, dropX, yHead]],
              anchor: { x: dropX, y: Math.round((startY + yHead) / 2), side: "right" },
            });
            continue;
          }
          if (dropX !== null) {
            d = `M${dropX} ${startY}V${endY}`; segs.push([dropX, startY, dropX, endY]);
            anchor = { x: dropX, y: Math.round((startY + endY) / 2), side: "right" };
            if (stroke.w > 1.8) kind = "w2";
          } else if (hdrBlock && bv.row === bu.row + 1) {
            const stB = stageBands.find((s) => s.id === bv.stageId);
            const bHdrs = (stB && stB.headerRects && stB.headerRects.length) ? stB.headerRects : [hdrBlock];
            const hTop = Math.min(...bHdrs.map((r) => r.y));
            const hBot = Math.max(...bHdrs.map((r) => r.y + r.h));
            const hMaxR = Math.max(...bHdrs.map((r) => r.x + r.w));
            const jogTop = Math.min(hTop - 6, allRows[bu.row].bottom + 8);
            const jogBot = Math.min(endY - 8, hBot + 6);
            const tightX = Math.round(hMaxR + 10);
            const jogX = stripClear(tightX, jogTop, jogBot, bu.id, bv.id, false) ? tightX : Math.min(BAND_X + BAND_W - 12, tightX);
            const sx = Math.round(bu.cx), ex = Math.round(bv.cx);
            d = `M${sx} ${startY}V${jogTop}H${jogX}V${jogBot}H${ex}V${endY}`;
            segs.push([sx, startY, sx, jogTop], [sx, jogTop, jogX, jogTop], [jogX, jogTop, jogX, jogBot], [jogX, jogBot, ex, jogBot], [ex, jogBot, ex, endY]);
            anchor = { x: jogX, y: Math.round((jogTop + jogBot) / 2), side: "right" };
          } else if (bv.row === bu.row + 1) {
            const rowA = allRows[bu.row], rowB = allRows[bv.row], gapMid = Math.round((rowA.bottom + rowB.top) / 2);
            const sideClear = adjOut[e.from] === 1 && adjIn[e.to] >= 2 && bv.x + bv.w < bu.x && stripClear(bu.cx, startY, bv.cy, bu.id, bv.id, false);
            const rightDrop = adjOut[e.from] >= 2 && adjIn[e.to] === 1 && bu.x + bu.w < bv.x && stripClear(bv.cx, bu.cy, endY, bu.id, bv.id, false);
            if (sideClear) {
              const ex = bv.x + bv.w + 2;
              d = `M${bu.cx} ${startY}V${bv.cy}H${ex}`; segs.push([bu.cx, startY, bu.cx, bv.cy], [bu.cx, bv.cy, ex, bv.cy]);
              anchor = { x: bu.cx, y: Math.round((startY + bv.cy) / 2), side: "right" };
            } else if (rightDrop) {
              const ex = bu.x + bu.w;
              d = `M${ex} ${bu.cy}H${bv.cx}V${endY}`; segs.push([ex, bu.cy, bv.cx, bu.cy], [bv.cx, bu.cy, bv.cx, endY]);
              anchor = { x: bv.cx, y: Math.round((bu.cy + endY) / 2), side: "right" };
            } else {
              let busY = gapMid;
              if (adjOut[e.from] >= 2) {
                if (busYOut[e.from] === undefined) {
                  const gk = `${bu.row}:${bv.row}`, slot = fanBusSlot[gk] || 0;
                  fanBusSlot[gk] = slot + 1; busYOut[e.from] = Math.round(rowA.bottom + 18 + slot * 13);
                }
                busY = busYOut[e.from];
              } else if (adjIn[e.to] >= 2) {
                if (busYIn[e.to] === undefined) busYIn[e.to] = Math.min(rowB.top - 16, gapMid);
                busY = busYIn[e.to];
              }
              const hdrHitBus = blockingHeader(bv.cx, busY, endY) || blockingHeader(bu.cx, startY, busY);
              if (hdrHitBus && bu.stageId !== bv.stageId) {
                const stB = stageBands.find((s) => s.id === bv.stageId);
                const bHdrs = (stB && stB.headerRects) || [hdrHitBus];
                const hTop = Math.min(...bHdrs.map((r) => r.y));
                const hBot = Math.max(...bHdrs.map((r) => r.y + r.h));
                const hMaxR = Math.max(...bHdrs.map((r) => r.x + r.w));
                const safeBusY = Math.min(endY - 6, Math.max(hBot + 6, Math.round((hBot + rowB.top) / 2)));
                if (!blockingHeader(bu.cx, startY, safeBusY)) {
                  d = `M${bu.cx} ${startY}V${safeBusY}H${bv.cx}V${endY}`;
                  segs.push([bu.cx, startY, bu.cx, safeBusY], [bu.cx, safeBusY, bv.cx, safeBusY], [bv.cx, safeBusY, bv.cx, endY]);
                } else {
                  const jogTop = Math.min(hTop - 6, rowA.bottom + 10);
                  const jogX = Math.min(BAND_X + BAND_W - 14, Math.round(hMaxR + 12));
                  d = `M${bu.cx} ${startY}V${jogTop}H${jogX}V${safeBusY}H${bv.cx}V${endY}`;
                  segs.push([bu.cx, startY, bu.cx, jogTop], [bu.cx, jogTop, jogX, jogTop], [jogX, jogTop, jogX, safeBusY], [jogX, safeBusY, bv.cx, safeBusY], [bv.cx, safeBusY, bv.cx, endY]);
                }
                anchor = { x: bv.cx, y: Math.round((safeBusY + endY) / 2), side: "right" };
              } else {
                d = `M${bu.cx} ${startY}V${busY}H${bv.cx}V${endY}`;
                segs.push([bu.cx, startY, bu.cx, busY], [bu.cx, busY, bv.cx, busY], [bv.cx, busY, bv.cx, endY]);
                anchor = { x: bv.cx, y: Math.round((busY + endY) / 2), side: "right" };
              }
            }
          } else {
            let maxIntR = 0;
            for (let ir = bu.row + 1; ir < bv.row; ir++) allRows[ir].boxes.forEach((b) => { maxIntR = Math.max(maxIntR, b.x + b.w); });
            const hasRightSib = allRows[bu.row].boxes.some((s) => s.id !== bu.id && s.x > bu.x + bu.w - 4);
            const exitY = hasRightSib ? allRows[bu.row].bottom + 12 : bu.cy + 8;
            let branchY = Math.round((allRows[bv.row - 1].bottom + allRows[bv.row].top) / 2);
            const lxCand = bv.cx + Math.min(24, Math.floor(bv.w / 4));
            if (bv.row > 0 && bv.stageId !== allRows[bv.row - 1].stageId && (blockingHeader(lxCand, branchY, endY) || blockingHeader(bv.cx, branchY, endY))) {
              const stB = stageBands.find((s) => s.id === bv.stageId);
              if (stB && stB.headerRects.length) {
                const hBot = Math.max(...stB.headerRects.map((r) => r.y + r.h));
                branchY = Math.min(endY - 6, Math.max(hBot + 6, Math.round((hBot + allRows[bv.row].top) / 2)));
              }
            }
            let trunkX;
            if (skipTrunk[e.from] !== undefined && skipTrunk[e.from] >= maxIntR + 14) {
              trunkX = skipTrunk[e.from];
              if (trunkX >= bv.x + 10 && trunkX <= bv.x + bv.w - 10) {
                d = `M${trunkX} ${branchY}V${endY}`; segs.push([trunkX, branchY, trunkX, endY]);
              } else {
                const tx = bv.cx + Math.min(28, Math.floor(bv.w / 4));
                d = `M${trunkX} ${branchY}H${tx}V${endY}`; segs.push([trunkX, branchY, tx, branchY], [tx, branchY, tx, endY]);
              }
            } else {
              trunkX = allocCor(exitY, endY, "right", Math.max(maxIntR + 22, bu.x + bu.w + 26));
              skipTrunk[e.from] = trunkX;
              const exStartX = bu.cx + Math.min(18, Math.floor(bu.w / 4));
              const prefix = hasRightSib ? `M${exStartX} ${startY}V${exitY}H${trunkX}` : `M${bu.x + bu.w} ${exitY}H${trunkX}`;
              if (hasRightSib) segs.push([exStartX, startY, exStartX, exitY], [exStartX, exitY, trunkX, exitY]);
              else segs.push([bu.x + bu.w, exitY, trunkX, exitY]);
              if (trunkX >= bv.x + 10 && trunkX <= bv.x + bv.w - 10) {
                d = `${prefix}V${endY}`; segs.push([trunkX, exitY, trunkX, endY]);
              } else {
                const lx = bv.cx + Math.min(24, Math.floor(bv.w / 4));
                d = `${prefix}V${branchY}H${lx}V${endY}`;
                segs.push([trunkX, exitY, trunkX, branchY], [trunkX, branchY, lx, branchY], [lx, branchY, lx, endY]);
              }
            }
            kind = "skip"; anchor = { x: bu.x + bu.w + 18, y: exitY + 18, side: "right", trunkX, exitY };
          }
        }
        routedEdges.push({ id: e.id, from: e.from, to: e.to, compId: e.compId, kind, d, segs, anchor });
      }
    }

    // 5. Place computation pills (strictly collision-free against boxes, headers, notes, pills & edges;
    //    for hint-free maps, iteratively widen tight gaps rather than overlapping!)
    const totalSecRef = idx.timeSummary.totalSec || idx.timeSummary.stepsSumSec || 0;
    const orderedComps = comps.slice().sort((a, b) => (Array.isArray(a.on_edge) ? 1 : 0) - (Array.isArray(b.on_edge) ? 1 : 0));
    const maxPillPasses = hasColHints ? 1 : 5;

    // Shared by the passes below and by changed steps without a time; reads the current obstacles and edges.
    const pillClear = (r) => {
      if (r.x < BAND_X + 6 || r.x + r.w > BAND_X + BAND_W - 6) return false;
      if (!hasColHints && (r.y < 8 || r.y + r.h > mainBottomY - 4)) return false;
      const pad = hasColHints ? 3 : 4;
      if (obstacles.some((o) => rectHits(r, o, pad))) return false;
      if (!hasColHints && pillHeaderBands.some((hb) => rectHits(r, hb, 2))) return false;
      return !routedEdges.some((re) => re.segs.some((s) => segHitsRect(s[0], s[1], s[2], s[3], r, pad)));
    };

    for (let pass = 0; pass < maxPillPasses; pass++) {
      obstacles = [
        ...qtys.map((q) => boxById[q.id]).filter(Boolean).map((b) => ({ x: b.x, y: b.y, w: b.w, h: b.h })),
        ...allHeaderRects, ...errorNotes.map((e) => e.rect), ...farNotes.map((f) => f.rect), ...loopNotes.map((l) => l.rect),
      ];
      const crossesForeignVert = (r, ax, cpId) => {
        if (hasColHints || ax == null) return false;
        const rCx = r.x + r.w / 2;
        const loX = Math.min(ax, rCx) + 2, hiX = Math.max(ax, rCx) - 2;
        if (hiX <= loX) return false;
        const yT = r.y + 2, yB = r.y + r.h - 2;
        return routedEdges.some((re) => re.compId !== cpId && re.segs.some((s) => {
          if (Math.abs(s[0] - s[2]) > 0.5) return false;
          const vx = s[0], vy1 = Math.min(s[1], s[3]), vy2 = Math.max(s[1], s[3]);
          return vx > loX && vx < hiX && vy2 > yT && vy1 < yB;
        }));
      };
      pills = [];
      const unplacedGapRequests = [];

      for (const cp of orderedComps) {
        const secP = timeToSec(cp.time, map);
        if (secP === null || secP <= 0) continue;
        let timeText = fmtMeasuredNumber(cp.time, map);
        const shInfo = computeStepShare(map, cp, idx);
        const pct = Math.round(shInfo.rawPct);
        const showPct = cp.show_pct === true || (cp.show_pct !== false && ((hasColHints && Boolean(shInfo.shareNum)) || (pct >= 5 && Boolean(shInfo.pctText))));
        let pctText = showPct ? shInfo.pctText : "";
        const inclTag = !hasColHints ? formatContainedTag(containedByComp[cp.id]) : "";
        let timePre = false, pctPre = false;
        if (diffOv && diffOv.kindById && diffOv.kindById[cp.id]) {
          const dIt = diffOv.diffById && diffOv.diffById[cp.id];
          const bc = (diffOv.beforeMap && diffOv.beforeMap.computations || []).find((x) => x && x.id === cp.id);
          const oldT = bc ? fmtMeasuredNumber(bc.time, diffOv.beforeMap) : "";
          const isPreAft = Boolean(preInfoOfRef(diffOv.afterMap, cp.time));
          if (oldT && timeText && oldT !== timeText) {
            timeText = formatInlineTransition(oldT, timeText, "");
            pctText = "";
          } else if (oldT && isPreAft) {
            const expTag = dIt && dIt.expected_time ? shortExpectedForGraph(dIt.expected_time) : "待测";
            timeText = `${oldT} → ${expTag}`;
            pctText = "";
          }
        } else if (!diffOv) {
          if (preInfoOfRef(map, cp.time)) { timeText = `${timeText} 改前`; timePre = true; }
          if (pctText && (preInfoOfRef(map, cp.share) || preInfoOfRef(map, map.total_time))) pctPre = true;
        }
        const timeDisp1 = inclTag ? `${timeText}${inclTag}` : timeText;
        const hasPrePill = Boolean(diffOv || (map.pre_change_numbers && Object.keys(map.pre_change_numbers).length));
        const rawPw1 = Math.ceil(estTextW(cp.name, fontPx) + 10 + estTextW(timeDisp1, fontPx) + (pctText ? 10 + estTextW(pctText, fontPx) : 0) + 16);
        const pw1 = hasColHints ? Math.min(360, rawPw1) : rawPw1;
        const ph1 = Math.max(28, Math.ceil(fontPx * 1.45) + 4);
        const f2 = fontPx * 0.84, lineStep2 = Math.ceil(f2 * 1.38);
        const timeLineW = estTextW(timeText, f2) + (pctText ? 8 + estTextW(pctText, f2) : 0);
        const nameWrapW = hasPrePill ? Math.max(94, Math.min(220, Math.ceil(timeLineW))) : (hasColHints ? 94 : (compact ? 118 : 132));
        const nameLines2 = hasColHints
          ? (estTextW(cp.name, f2) > (hasPrePill ? nameWrapW + 2 : 96) ? wrapLabel(cp.name, nameWrapW, f2) : [cp.name])
          : wrapLabelMulti(cp.name, nameWrapW, f2, 3);
        const inclWrapW2 = Math.max(nameWrapW, timeLineW, compact ? 156 : 168);
        const inclLines2 = inclTag ? wrapLabelMulti(inclTag, inclWrapW2, f2 * 0.9, 2) : [];
        const maxW2 = Math.max(
          ...nameLines2.map((s) => estTextW(s, f2)),
          timeLineW,
          ...(inclLines2.length ? inclLines2.map((s) => estTextW(s, f2 * 0.9)) : [0])
        );
        const pw2 = hasColHints ? Math.min(hasPrePill ? 250 : 230, Math.ceil(maxW2 + (hasPrePill ? 16 : 14))) : Math.ceil(maxW2 + 16);
        const ph2 = Math.ceil((nameLines2.length + 1 + inclLines2.length) * lineStep2 + 4);
        const nameWrapN = compact ? 98 : 92;
        const nameLinesN = !hasColHints ? wrapLabelMulti(cp.name, nameWrapN, f2, 4) : nameLines2;
        const inclLinesN = !hasColHints && inclTag ? wrapLabelMulti(inclTag, Math.max(nameWrapN, timeLineW, 136), f2 * 0.9, 2) : inclLines2;
        const maxWN = Math.max(
          ...nameLinesN.map((s) => estTextW(s, f2)),
          timeLineW,
          ...(inclLinesN.length ? inclLinesN.map((s) => estTextW(s, f2 * 0.9)) : [0])
        );
        const pw2n = Math.min(pw2, Math.ceil(maxWN + 14));
        const ph2n = Math.ceil((nameLinesN.length + 1 + inclLinesN.length) * lineStep2 + 4);
        const slow = timedCount > 1 && Math.abs(secP - maxCompSec) < 1e-9;

        const allMyEdges = routedEdges.filter((e) => e.compId === cp.id && e.anchor);
        const nonSkipMyEdges = !hasColHints ? allMyEdges.filter((e) => e.kind !== "skip") : allMyEdges;
        const myEdges = (nonSkipMyEdges.length ? nonSkipMyEdges : allMyEdges).sort((a, b) => {
          const sa = a.kind === "skip" ? 1 : 0, sb = b.kind === "skip" ? 1 : 0;
          if (sa !== sb) return sa - sb;
          if ((a.kind === "fat") !== (b.kind === "fat")) return a.kind === "fat" ? -1 : 1;
          return (b.anchor.x || 0) - (a.anchor.x || 0);
        });
        // Bookkeeping step (gives: {}, time, affects without own edges): stay strictly inside its own phase band
        const getAuxAnchor = () => {
          if (myEdges.length) return null;
          const ownStB = cp.stage ? stageBands.find((s) => s.id === cp.stage) : null;
          const affIds = Array.isArray(cp.affects_computations) ? cp.affects_computations : [];
          for (const aid of affIds) {
            const ae = routedEdges.find((e) => e.compId === aid && e.anchor);
            if (ae) {
              const aeSt = boxById[ae.to] && boxById[ae.to].stageId;
              if (!cp.stage || aeSt === cp.stage) return { x: ae.anchor.x, y: ae.anchor.y, stageId: cp.stage || aeSt };
            }
          }
          const inBox = (cp.inputs || []).map((k) => boxById[k]).find((b) => b && (!cp.stage || b.stageId === cp.stage));
          if (inBox) return { x: inBox.x + inBox.w, y: inBox.cy, stageId: inBox.stageId };
          const stB = ownStB || stageBands[0];
          return stB ? { x: stB.x + stB.w - 40, y: stB.y + Math.round(stB.h * 0.65), stageId: stB.id } : null;
        };

        const buildCands = (pw, ph, mode) => {
          const cands = [];
          if (Array.isArray(cp.on_edge) && cp.on_edge.length === 2) {
            if (mode === "sweep" || mode === "wide") return cands;
            const hitE = routedEdges.find((e) => e.id === `${cp.on_edge[0]}>${cp.on_edge[1]}`), bu = boxById[cp.on_edge[0]];
            if (bu) {
              const exY = (hitE && hitE.anchor && hitE.anchor.exitY) || (bu.cy + 8);
              const rLim = (hitE && hitE.anchor && hitE.anchor.trunkX) || (hasColHints ? 560 : BAND_X + BAND_W - 6);
              const px0 = Math.max(bu.x + bu.w + 8, Math.min(rLim - pw - 8, bu.x + bu.w + 46));
              cands.push({ x: px0, y: exY + 8 }, { x: rLim - pw - 8, y: exY + 8 }, { x: bu.x + bu.w + 10, y: exY - ph - 6 }, { x: rLim - pw - 8, y: exY - ph - 6 });
              if (hasColHints) {
                for (let dy = 14; dy <= 56; dy += 10) cands.push({ x: rLim - pw - 8, y: exY + dy }, { x: px0, y: exY + dy });
              } else {
                const stB = stageBands.find((s) => s.id === (cp.stage || bu.stageId));
                const yMax = stB ? Math.min(mainBottomY - ph - 8, stB.y + stB.h - ph - 8) : mainBottomY - ph - 8;
                for (let dy = 14; dy <= 280; dy += 8) {
                  if (exY + dy <= yMax) {
                    cands.push({ x: BAND_X + BAND_W - pw - 10, y: exY + dy }, { x: BAND_X + 10, y: exY + dy }, { x: px0, y: exY + dy });
                  }
                  if (exY - ph - dy >= 12) cands.push({ x: BAND_X + BAND_W - pw - 10, y: exY - ph - dy }, { x: BAND_X + 10, y: exY - ph - dy });
                }
              }
            }
            return cands;
          }
          if (!myEdges.length && !hasColHints) {
            const aux = getAuxAnchor();
            if (aux) {
              const stB = stageBands.find((s) => s.id === aux.stageId) || stageBands[0];
              const hdrBot = stB && stB.headerRects.length ? Math.max(...stB.headerRects.map((hr) => hr.y + hr.h)) : (stB ? stB.y + 34 : 34);
              const yMin = Math.max(stB ? stB.y + 34 : 34, hdrBot + 6);
              const yMax = stB ? stB.y + stB.h - ph - 6 : mainBottomY - ph - 6;
              if (yMax >= yMin) {
                // First try right & left margins scanning outward from aux.y inside stB
                const yList = [];
                const baseY = Math.max(yMin, Math.min(yMax, Math.round(aux.y - ph / 2)));
                for (let dy = 0; dy <= Math.max(baseY - yMin, yMax - baseY); dy += 6) {
                  if (dy === 0) yList.push(baseY);
                  else {
                    if (baseY + dy <= yMax) yList.push(baseY + dy);
                    if (baseY - dy >= yMin) yList.push(baseY - dy);
                  }
                }
                for (const cy of yList) {
                  cands.push({ x: BAND_X + BAND_W - pw - 10, y: cy }, { x: BAND_X + 10, y: cy });
                }
                // Then scan full interior of stB (preferring bottom/right strip) so bookkeeping stays inside its phase & off boxes/edges
                for (let cy = yMax; cy >= yMin; cy -= 8) {
                  for (let sx = BAND_X + BAND_W - pw - 14; sx >= BAND_X + 10; sx -= 14) {
                    cands.push({ x: sx, y: cy });
                  }
                }
              }
            }
            return cands;
          }
          if (mode !== "sweep" && mode !== "wide") {
            if (!hasColHints) {
              // Rule 5: consistently prefer the RIGHT side of this step's own arrow first, then LEFT only if right is blocked
              for (const me of myEdges) {
                const { x: ax, y: ay } = me.anchor, off = me.kind === "fat" ? 14 : 9;
                for (const dy of [0, -6, 6, -12, 12, -18, 18]) cands.push({ x: ax + off, y: ay - ph / 2 + dy, ax });
              }
              for (const me of myEdges) {
                const { x: ax, y: ay } = me.anchor;
                for (const dy of [0, -6, 6, -12, 12, -18, 18]) cands.push({ x: ax - pw - 9, y: ay - ph / 2 + dy, ax });
              }
              const og = outputGroups.find((g) => g.compId === cp.id);
              if (og) {
                cands.push(
                  { x: og.x + og.w + 8, y: og.y + Math.round((og.h - ph) / 2), ax: og.x + og.w },
                  { x: og.x - pw - 8, y: og.y + Math.round((og.h - ph) / 2), ax: og.x },
                  { x: Math.round(og.x + (og.w - pw) / 2), y: og.y - ph - 6, ax: og.x + og.w / 2 }
                );
              }
            } else {
              const og = outputGroups.find((g) => g.compId === cp.id);
              if (og) {
                cands.push(
                  { x: og.x + og.w + 8, y: og.y + Math.round((og.h - ph) / 2) },
                  { x: og.x - pw - 8, y: og.y + Math.round((og.h - ph) / 2) },
                  { x: Math.round(og.x + (og.w - pw) / 2), y: og.y - ph - 6 }
                );
              }
              for (const me of myEdges) {
                const { x: ax, y: ay } = me.anchor, off = me.kind === "fat" ? 16 : 10;
                for (const dy of [0, -10, 10]) cands.push({ x: ax + off, y: ay - ph / 2 + dy }, { x: ax - pw - 10, y: ay - ph / 2 + dy });
              }
            }
            if (mode === "local") return cands;
          }
          const seenBandY = new Set(), sweep = [];
          const maxDy = compact ? 64 : 36;
          const maxDx = mode === "sweep" ? 140 : 1e9;
          for (const me of myEdges) {
            const ay0 = Math.round(me.anchor.y / 6) * 6;
            if (seenBandY.has(ay0)) continue;
            seenBandY.add(ay0);
            const ax0 = me.anchor.x;
            for (let dy = -maxDy; dy <= maxDy; dy += 4) {
              for (let sx = BAND_X + 10; sx + pw <= BAND_X + BAND_W - 8; sx += 10) {
                const dx = Math.abs(sx + pw / 2 - ax0);
                if (dx > maxDx) continue;
                sweep.push({ x: sx, y: me.anchor.y - ph / 2 + dy, ax: ax0, d: dx + Math.abs(dy) * 3 });
              }
            }
          }
          sweep.sort((u, v) => u.d - v.d);
          return cands.concat(sweep);
        };

        let chosen = null, twoLine = false, timeLines = null, usedNameLines = nameLines2, usedInclLines = inclLines2, usedLineStep = lineStep2, usedFont3 = null;
        const tryList = (pw, ph, mode, isTwo, enforceOwnSide, nLinesOv, iLinesOv) => {
          if (chosen) return;
          for (const c of buildCands(pw, ph, mode)) {
            const rc = { x: Math.round(c.x), y: Math.round(c.y), w: pw, h: ph };
            if (enforceOwnSide && crossesForeignVert(rc, c.ax, cp.id)) continue;
            if (pillClear(rc)) {
              chosen = rc; twoLine = isTwo;
              if (nLinesOv) usedNameLines = nLinesOv;
              if (iLinesOv) usedInclLines = iLinesOv;
              return;
            }
          }
        };
        if (!hasColHints) {
          // Keep labels glued to their own arrow: never jump across another step's vertical arrow!
          tryList(pw1, ph1, "local", false, true);
          tryList(pw2, ph2, "local", true, true);
          if (pw2n < pw2 - 4) tryList(pw2n, ph2n, "local", true, true, nameLinesN, inclLinesN);
          tryList(pw1, ph1, "sweep", false, true);
          tryList(pw2, ph2, "sweep", true, true);
          if (pw2n < pw2 - 4) tryList(pw2n, ph2n, "sweep", true, true, nameLinesN, inclLinesN);
          // Only allow wider search on final pass (after gap widening couldn't resolve it)
          if (!chosen && pass === maxPillPasses - 1) {
            tryList(pw2, ph2, "sweep", true, false);
            if (pw2n < pw2 - 4) tryList(pw2n, ph2n, "sweep", true, false, nameLinesN, inclLinesN);
            tryList(pw2, ph2, "wide", true, false);
          }
        } else {
          tryList(pw1, ph1, "all", false, false);
          tryList(pw2, ph2, "all", true, false);
        }
        if (!chosen && timeText.includes(" → ")) {
          const parts = timeText.split(" → ");
          const tLines = [`${parts[0]} →`, parts.slice(1).join(" → ")];
          const f3 = phoneSmall ? Math.min(f2, 15.2) : f2, ls3 = Math.ceil(f3 * 1.34);
          const tMaxW = Math.max(...tLines.map((s) => estTextW(s, f3)));
          const nLines3 = estTextW(cp.name, f3) > Math.max(88, tMaxW + 4) ? wrapLabel(cp.name, Math.max(84, Math.ceil(tMaxW)), f3) : [cp.name];
          const pw3 = Math.min(180, Math.ceil(Math.max(Math.max(...nLines3.map((s) => estTextW(s, f3))), tMaxW) + 14));
          const ph3 = Math.ceil((nLines3.length + tLines.length) * ls3 + 4);
          for (const c of buildCands(pw3, ph3, hasColHints ? "all" : "sweep")) {
            const rc = { x: Math.round(c.x), y: Math.round(c.y), w: pw3, h: ph3 };
            if (pillClear(rc)) { chosen = rc; twoLine = true; timeLines = tLines; usedNameLines = nLines3; usedLineStep = ls3; usedFont3 = f3 !== f2 ? f3 : null; break; }
          }
        }
        if (!chosen && !hasColHints && pass < maxPillPasses - 1) {
          // Record which row/stage gap needs more height so next pass widens it cleanly!
          const me0 = myEdges[0];
          if (me0 && boxById[me0.from] && boxById[me0.to]) {
            const bu = boxById[me0.from], bv = boxById[me0.to];
            if (bu.stageId !== bv.stageId) {
              const sIdxT = stages.findIndex((s) => s.id === bv.stageId);
              if (sIdxT >= 0) unplacedGapRequests.push({ kind: "stageHdr", idx: sIdxT, add: Math.max(36, Math.ceil(ph2 * 0.65)) });
            } else if (bv.row > bu.row) {
              unplacedGapRequests.push({ kind: "rowGap", idx: bv.row - 1, add: Math.max(36, Math.ceil(ph2 * 0.65)) });
            }
          } else if (Array.isArray(cp.on_edge) && boxById[cp.on_edge[0]]) {
            unplacedGapRequests.push({ kind: "rowGap", idx: boxById[cp.on_edge[0]].row, add: Math.max(36, Math.ceil(ph2 * 0.6)) });
          } else {
            // Bookkeeping block without own edges: add dedicated footer room inside its own phase (never stretch inner row gaps!)
            const aux = getAuxAnchor();
            const stIdx = aux ? stages.findIndex((s) => s.id === aux.stageId) : 0;
            if (stIdx >= 0) unplacedGapRequests.push({ kind: "stageBot", idx: stIdx, add: ph2 + 16 });
          }
          continue;
        }
        if (!chosen) {
          const fb = buildCands(pw2, ph2, "all")[0];
          if (fb) { chosen = { x: Math.max(BAND_X + 8, Math.min(BAND_X + BAND_W - pw2 - 8, Math.round(fb.x))), y: Math.round(fb.y), w: pw2, h: ph2 }; twoLine = true; }
        }
        if (chosen) {
          obstacles.push(chosen);
          pills.push({ id: cp.id, name: cp.name, nameLines: twoLine ? usedNameLines : [cp.name], inclLines: twoLine ? usedInclLines : [], inclTag: twoLine ? "" : inclTag, timeLines, lineStep: usedLineStep, font3: usedFont3, timeText: twoLine ? timeText : timeDisp1, pctText, timePre, pctPre, slow, twoLine, ...chosen });
        }
      }

      if (unplacedGapRequests.length && hfState && pass < maxPillPasses - 1) {
        const applied = new Set();
        for (const req of unplacedGapRequests) {
          const key = `${req.kind}:${req.idx}`;
          if (applied.has(key)) continue;
          applied.add(key);
          if (req.kind === "stageHdr") extraStageHdrGap[req.idx] = (extraStageHdrGap[req.idx] || 0) + req.add;
          else if (req.kind === "stageBot") extraStageBottom[req.idx] = (extraStageBottom[req.idx] || 0) + req.add;
          else extraRowGap[req.idx] = (extraRowGap[req.idx] || 0) + req.add;
        }
        hfState.buildHfRowsAndRoute();
        continue;
      }
      break;
    }
    // Also place timed-less or newly introduced/removed computations in preview mode so every changed computation is visible on the graph
    if (diffOv) {
      const placedPillIds = new Set(pills.map((p) => p.id));
      for (const cp of comps) {
        if (placedPillIds.has(cp.id) || !diffOv.kindById[cp.id]) continue;
        const f2 = fontPx * 0.84, pw = Math.min(180, Math.ceil(estTextW(cp.name, f2) + 18)), ph = Math.max(26, Math.ceil(f2 * 1.65) + 4);
        const myEdges = routedEdges.filter((e) => e.compId === cp.id && e.anchor);
        const refBox = Object.keys(cp.outputs || {}).map((k) => boxById[k]).find(Boolean)
          || (cp.inputs || []).map((k) => boxById[k]).find(Boolean);
        const ax = myEdges.length ? myEdges[0].anchor.x : (refBox ? refBox.cx : 320);
        const ay = myEdges.length ? myEdges[0].anchor.y : (refBox ? refBox.y - ph - 8 : 60);
        let chosen = null;
        for (const dy of [0, -14, 14, -28, 28]) {
          for (const dx of [12, -pw - 12, -Math.round(pw / 2)]) {
            const rc = { x: Math.round(ax + dx), y: Math.round(ay - ph / 2 + dy), w: pw, h: ph };
            if (pillClear(rc)) { chosen = rc; break; }
          }
          if (chosen) break;
        }
        if (chosen) {
          obstacles.push(chosen);
          pills.push({ id: cp.id, name: cp.name, nameLines: [cp.name], lineStep: Math.ceil(f2 * 1.38), timeText: "", pctText: "", slow: false, twoLine: false, ...chosen });
        }
      }
    }

    // 6. Other Routes (right column in wide mode, stacked below main graph in compact mode)
    const routeGroups = [], rgMap = {};
    routes.forEach((rt) => {
      const g = rt.group || "其他路线";
      if (!rgMap[g]) { rgMap[g] = { label: g, items: [] }; routeGroups.push(rgMap[g]); }
      rgMap[g].items.push(rt);
    });
    const rtStyle = (rt) => {
      if (rt.state === "待裁决") return { mk: "?", cls: "ask" };
      const t = rt.tone || (rt.state === "在试" ? "testing" : ["已放弃", "放弃", "误差太大", "失败", "不可行"].includes(rt.state) ? "bad" : ["可选", "待裁决"].includes(rt.state) ? "good" : "neutral");
      return t === "testing" ? { mk: "◐", cls: "tr" } : t === "bad" ? { mk: "×", cls: "no" } : t === "good" ? { mk: "○", cls: "ok" } : { mk: "○", cls: "" };
    };
    const fmtResults = (rt) => formatRouteResultParts(rt, map, hasColHints, diffOv);
    const targetOfRoute = (rt) => {
      const primary = (rt.rejoins && boxById[rt.rejoins])
        || (rt.changes || []).map((id) => boxById[id]).filter(Boolean).reduce((best, b) => (!best || b.x + b.w > best.x + best.w ? b : best), null);
      if (hasColHints || !primary) return primary;
      const cands = [primary];
      const addId = (qid) => { const b = boxById[qid]; if (b && b.row === primary.row && !cands.includes(b)) cands.push(b); };
      (rt.changes || []).forEach(addId);
      (rt.replaces_quantities || []).forEach(addId);
      (rt.replaces_computations || []).forEach((cid) => {
        const cp = idx.compById[cid];
        if (cp && cp.outputs) Object.keys(cp.outputs).forEach(addId);
      });
      return cands.reduce((best, b) => (b.x + b.w > best.x + best.w ? b : best), primary);
    };
    if (!hasColHints && routeGroups.length > 1) {
      routeGroups.sort((ga, gb) => {
        const ta = targetOfRoute(ga.items[0]), tb = targetOfRoute(gb.items[0]);
        const ya = ta ? ta.cy : 1e9, yb = tb ? tb.cy : 1e9;
        return ya - yb;
      });
    }

    const placedRoutes = [], routeGroupHeaders = [], routeConnectors = [], missingCallouts = [];
    const totalW = compact ? MAIN_W : 1000;
    let totalH = mainBottomY + 8;

    if (routeGroups.length) {
      const RL = compact ? 14 : 672, RW = compact ? 612 : 316;
      const valFont = fontPx * 0.92;
      const hdrFont = fontPx * 0.88;
      const hdrStep = Math.ceil(hdrFont * 1.32);
      const nameStep = Math.ceil(fontPx * 1.32);
      const valStep = Math.ceil(valFont * 1.34);
      const routeNeedsTwoLines = (rt, valText) => Boolean(valText) && (estTextW(rt.name, fontPx) + estTextW(valText, valFont) > RW - 54);
      const buildRouteCardMetrics = (rt, rv) => {
        if (hasColHints) {
          const twoLine = routeNeedsTwoLines(rt, rv.text);
          return { twoLine, rh: twoLine ? (compact ? 56 : 54) : 36, nameLines: null, valLines: null, inlineVal: !twoLine };
        }
        const nameLines = wrapLabelMulti(rt.name, RW - 48, fontPx, 3);
        const canInline = nameLines.length === 1 && (!rv.text || estTextW(rt.name, fontPx) + estTextW(rv.text, valFont) <= RW - 54);
        if (canInline) {
          return { twoLine: false, rh: 36, nameLines, valLines: rv.text ? [rv.text] : [], inlineVal: true };
        }
        const valLines = packResultLines(rv.parts, RW - 28, valFont);
        const rh = Math.max(compact ? 56 : 54, 14 + nameLines.length * nameStep + valLines.length * valStep);
        return { twoLine: true, rh, nameLines, valLines, inlineVal: false };
      };
      if (compact) {
        let ry = mainBottomY + 38;
        routeGroupHeaders.push({ x: RL, y: ry, text: "其他路线", isMainHead: true }); ry += 32;
        for (const grp of routeGroups) {
          const hdrLines = hasColHints ? null : wrapLabelMulti(grp.label, RW - 6, hdrFont, 3);
          routeGroupHeaders.push({ x: RL, y: ry, text: grp.label, lines: hdrLines, lineStep: hdrStep, isMainHead: false });
          ry += (hdrLines ? (hdrLines.length - 1) * hdrStep : 0) + 28;
          for (const rt of grp.items) {
            const { mk, cls } = rtStyle(rt), rv = fmtResults(rt), cm = buildRouteCardMetrics(rt, rv);
            placedRoutes.push({ id: rt.id, route: rt, x: RL, y: ry, w: RW, h: cm.rh, mk, cls, twoLine: cm.twoLine, nameLines: cm.nameLines, valLines: cm.valLines, inlineVal: cm.inlineVal, nameStep, valStep, valText: rv.text, valPre: rv.pre }); ry += cm.rh + 6;
            if (rt.missing) {
              const mNote = expandPlaceholders(rt.missing.graph_note || `还缺${rt.missing.text}`, map);
              const mLines = wrapLabelMulti(mNote.replace(/\n/g, " "), RW - 16, fontPx * 0.88, 3);
              const mStep = Math.ceil(fontPx * 1.15);
              missingCallouts.push({ routeId: rt.id, x: RL, y: ry - 2, lines: mLines, lineStep: mStep, compact: true });
              ry += mLines.length * mStep + 14;
            }
          }
          ry += 10;
        }
        totalH = ry + 6;
      } else {
        routeGroupHeaders.push({ x: RL, y: 30, text: "其他路线", isMainHead: true });
        let cursorY = 76, connX = 652;
        for (const grp of routeGroups) {
          const p0 = grp.items[0], t0 = targetOfRoute(p0);
          const hdrLines = hasColHints ? null : wrapLabelMulti(grp.label, RW - 6, hdrFont, 3);
          const extraHdrH = hdrLines ? (hdrLines.length - 1) * hdrStep : 0;
          const minAnchorY = cursorY + extraHdrH;
          let anchorY = t0 ? Math.max(minAnchorY, t0.cy) : minAnchorY;
          if (grp.items.length >= 2 && p0.rejoins && boxById[p0.rejoins] && boxById[p0.rejoins].cy - 120 >= minAnchorY) anchorY = boxById[p0.rejoins].cy - 120;
          routeGroupHeaders.push({ x: RL, y: anchorY - 28 - extraHdrH, text: grp.label, lines: hdrLines, lineStep: hdrStep, isMainHead: false });
          let curCardY = anchorY, lastBottom = anchorY + 18, maxMissBottom = 0;
          grp.items.forEach((wr, wi) => {
            const { mk, cls } = rtStyle(wr), rv = fmtResults(wr), cm = buildRouteCardMetrics(wr, rv);
            const cardY = curCardY;
            placedRoutes.push({ id: wr.id, route: wr, x: RL, y: cardY, w: RW, h: cm.rh, mk, cls, twoLine: cm.twoLine, nameLines: cm.nameLines, valLines: cm.valLines, inlineVal: cm.inlineVal, nameStep, valStep, valText: rv.text, valPre: rv.pre });
            lastBottom = cardY - 18 + cm.rh;
            curCardY += cm.rh + 6;
            const tBox = wi === 0 ? targetOfRoute(wr) : null;
            if (tBox) {
              const txR = tBox.x + tBox.w + 3, startCY = grp.items.length >= 2 && wr.rejoins ? cardY + 42 : cardY;
              const hClear = !obstacles.some((o) => !(o.x === tBox.x && o.y === tBox.y) && segHitsRect(txR + 2, tBox.cy, 654, tBox.cy, o, hasColHints ? 1 : 3));
              let cPath;
              if (Math.abs(startCY - tBox.cy) <= 10 && hClear) cPath = `M${RL - 2} ${tBox.cy}H${txR}`;
              else if (hClear) { cPath = `M${RL - 2} ${startCY}H${connX}V${tBox.cy}H${txR}`; connX = connX <= 644 ? 656 : connX - 4; }
              else if (!hasColHints) {
                // Scan full gaps above & below tBox.row (and multiple entry ports) so route lines NEVER cross pills/text!
                const rowObj = allRows[tBox.row];
                const prevRow = tBox.row > 0 ? allRows[tBox.row - 1] : null;
                const nextRow = tBox.row + 1 < allRows.length ? allRows[tBox.row + 1] : null;
                const yCands = [];
                const topLim = prevRow ? prevRow.bottom + 6 : Math.max(12, rowObj.top - 48);
                for (let y = rowObj.top - 8; y >= topLim; y -= 4) yCands.push(y);
                const botLim = nextRow ? nextRow.top - 6 : rowObj.bottom + 40;
                for (let y = rowObj.bottom + 8; y <= botLim; y += 4) yCands.push(y);
                const xPorts = [tBox.cx, tBox.x + tBox.w - 14, tBox.x + 14].filter((xp, idxP, arr) => xp >= tBox.x + 8 && xp <= tBox.x + tBox.w - 8 && arr.indexOf(xp) === idxP);
                let bestY = rowObj.top - 10, bestX = tBox.cx, foundClean = false;
                for (const cyCand of yCands) {
                  for (const exCand of xPorts) {
                    const hitH = obstacles.some((o) => !(o.x === tBox.x && o.y === tBox.y) && segHitsRect(Math.min(exCand, connX), cyCand, Math.max(exCand, connX), cyCand, o, 3));
                    if (hitH) continue;
                    const enterY = cyCand > tBox.cy ? tBox.y + tBox.h + 2 : tBox.y - 2;
                    const hitV = obstacles.some((o) => !(o.x === tBox.x && o.y === tBox.y) && segHitsRect(exCand, Math.min(cyCand, enterY), exCand, Math.max(cyCand, enterY), o, 3));
                    if (!hitV) { bestY = cyCand; bestX = exCand; foundClean = true; break; }
                  }
                  if (foundClean) break;
                }
                const enterY = bestY > tBox.cy ? tBox.y + tBox.h + 2 : tBox.y - 2;
                cPath = `M${RL - 2} ${startCY}H${connX}V${bestY}H${bestX}V${enterY}`;
                connX = connX <= 644 ? 656 : connX - 4;
              } else {
                const rowObj = allRows[tBox.row];
                const yCands = [rowObj.top - 10, rowObj.top - 5, rowObj.bottom + 10, tBox.y - 4, rowObj.top - 22, rowObj.bottom + 18];
                let safeY = rowObj.top - 10;
                for (const cyCand of yCands) {
                  const hitH = obstacles.some((o) => !(o.x === tBox.x && o.y === tBox.y) && segHitsRect(Math.min(tBox.cx, connX), cyCand, Math.max(tBox.cx, connX), cyCand, o, 2));
                  const enterY = cyCand > tBox.cy ? tBox.y + tBox.h + 2 : tBox.y - 2;
                  const hitV = obstacles.some((o) => !(o.x === tBox.x && o.y === tBox.y) && segHitsRect(tBox.cx, Math.min(cyCand, enterY), tBox.cx, Math.max(cyCand, enterY), o, 2));
                  if (!hitH && !hitV) { safeY = cyCand; break; }
                }
                const enterY = safeY > tBox.cy ? tBox.y + tBox.h + 2 : tBox.y - 2;
                cPath = `M${RL - 2} ${startCY}H${connX}V${safeY}H${tBox.cx}V${enterY}`;
                connX = connX <= 644 ? 656 : connX - 4;
              }
              routeConnectors.push({ routeId: wr.id, groupRouteIds: grp.items.map((x) => x.id), d: cPath, cls: cls === "tr" ? "ds nw" : "ds" });
            }
            if (wr.missing) {
              const beSrc = Array.isArray(wr.missing.blocks_edge) ? wr.missing.blocks_edge[0] : null;
              const mNote = expandPlaceholders(wr.missing.graph_note || `还缺${wr.missing.text}`, map);
              const rawLines = mNote.split("\n");
              const mLines = hasColHints ? rawLines : rawLines.flatMap((seg) => wrapLabelMulti(seg, RW - 28, fontPx * 0.88, 3));
              if (!hasColHints && !(beSrc && skipTrunk[beSrc])) {
                // C5: do not draw a dangling arrow into empty space — keep clean red text right under the route card
                const missY = lastBottom + 18;
                const mStep = hasColHints ? 20 : 22;
                const missBot = missY + Math.max(0, mLines.length - 1) * mStep + 12;
                missingCallouts.push({ routeId: wr.id, d: null, x: RL + 14, y: missY, lines: mLines, lineStep: mStep, compact: false });
                maxMissBottom = Math.max(maxMissBottom, missBot);
                lastBottom = Math.max(lastBottom, missBot);
                curCardY = Math.max(curCardY, missBot + 24);
              } else {
                const missY = lastBottom + 48;
                const txM = beSrc && skipTrunk[beSrc] ? skipTrunk[beSrc] + 10 : 580;
                const mStep = hasColHints ? 20 : 22;
                const missBot = missY + Math.max(0, mLines.length - 1) * mStep + 14;
                missingCallouts.push({
                  routeId: wr.id, d: `M${RL + 18} ${lastBottom + 2}V${missY}H${txM}`,
                  x: RL + 28, y: missY - 4, lines: mLines, lineStep: mStep, compact: false,
                });
                maxMissBottom = Math.max(maxMissBottom, missBot);
                if (!hasColHints) {
                  lastBottom = Math.max(lastBottom, missBot);
                  curCardY = Math.max(curCardY, missBot + 24);
                }
              }
            }
          });
          const missGap = maxMissBottom > 0 ? Math.max(lastBottom + 86, maxMissBottom + 54) : lastBottom + 56;
          cursorY = hasColHints ? lastBottom + (grp.items.some((x) => x.missing) ? 86 : 56) : missGap;
          totalH = Math.max(totalH, cursorY - 12);
        }
      }
    }

    // 7. Collision-free placement for quiet pending badges & 改动预览 change tags (phone tags >= 11 px on screen)
    const pendingIds = Array.isArray(opts && opts.pendingIds) ? opts.pendingIds : [];
    const pendingBadges = [], diffBadges = [];
    const needBadges = pendingIds.length > 0 || (diffOv && Object.keys(diffOv.kindById || {}).length > 0);
    if (needBadges) {
      const badgeObstacles = [
        ...obstacles,
        ...placedRoutes.map((rt) => ({ x: rt.x, y: rt.y - 18, w: rt.w, h: rt.h })),
        ...routeGroupHeaders.map((h) => ({ x: h.x, y: h.y - 14, w: estTextW(h.text, 14) + 8, h: 18 })),
      ];
      const badgeClear = (r) => {
        if (r.x < 4 || r.x + r.w > totalW - 4 || r.y < 4) return false;
        if (badgeObstacles.some((o) => rectHits(r, o, 2))) return false;
        return !routedEdges.some((re) => re.segs.some((s) => segHitsRect(s[0], s[1], s[2], s[3], r, 2)));
      };
      const hostOf = (id) => {
        const b = boxById[id]; if (b) return { x: b.x, y: b.y, w: b.w, h: b.h };
        const p = pills.find((x) => x.id === id); if (p) return { x: p.x, y: p.y, w: p.w, h: p.h };
        const r = placedRoutes.find((x) => x.id === id); if (r) return { x: r.x, y: r.y - 18, w: r.w, h: r.h };
        return null;
      };
      const placeNearHost = (host, bw, bh) => {
        const cands = [
          { x: host.x + host.w - bw, y: host.y - bh - 3 },
          { x: host.x, y: host.y - bh - 3 },
          { x: host.x + host.w + 5, y: host.y + Math.round((host.h - bh) / 2) },
          { x: host.x + host.w - bw, y: host.y + host.h + 3 },
          { x: host.x, y: host.y + host.h + 3 },
          { x: host.x - bw - 5, y: host.y + Math.round((host.h - bh) / 2) },
        ];
        for (const c of cands) {
          const rc = { x: Math.round(c.x), y: Math.round(c.y), w: bw, h: bh };
          if (badgeClear(rc)) return rc;
        }
        for (let dy = -bh - 20; dy <= host.h + 44; dy += 4) {
          for (let dx = -bw - 24; dx <= host.w + 48; dx += 5) {
            const rc = { x: Math.round(host.x + dx), y: Math.round(host.y + dy), w: bw, h: bh };
            if (badgeClear(rc)) return rc;
          }
        }
        return null;
      };
      if (diffOv) {
        const tagFont = phoneSmall ? 20.0 : compact ? 14 : 11.5;
        const bh = Math.ceil(tagFont * 1.38);
        for (const [did, kind] of Object.entries(diffOv.kindById || {})) {
          const lbl = DIFF_LABEL[kind]; if (!lbl) continue;
          const host = hostOf(did); if (!host) continue;
          const bw = Math.ceil(estTextW(lbl, tagFont) + Math.max(10, Math.round(tagFont * 0.52)));
          const placed = placeNearHost(host, bw, bh);
          if (placed) {
            badgeObstacles.push(placed);
            totalH = Math.max(totalH, placed.y + placed.h + 8);
            diffBadges.push({ id: did, kind, text: lbl, fontPx: tagFont, ...placed });
          }
        }
      }
      const pendText = "有新结果待确认", pbw = Math.ceil(estTextW(pendText, 11) + 14), pbh = 18;
      for (const pid of pendingIds) {
        const host = hostOf(pid); if (!host) continue;
        const placed = placeNearHost(host, pbw, pbh);
        if (placed) {
          badgeObstacles.push(placed);
          totalH = Math.max(totalH, placed.y + placed.h + 8);
          pendingBadges.push({ id: pid, text: pendText, ...placed });
        }
      }
    }

    return {
      compact, phoneSmall, fontPx, w: totalW, h: Math.ceil(totalH),
      stages: stageBands, boxes: qtys.map((q) => boxById[q.id]).filter(Boolean), boxById,
      edges: routedEdges, pills, errorNotes, farNotes, farInputsByTarget: hfState ? hfState.farInputsByTarget : {}, loopNotes, outputGroups, routes: placedRoutes, routeGroupHeaders, routeConnectors, missingCallouts, pendingBadges, diffBadges,
    };
  }

  // --- SVG Rendering ---
  function renderGraphSvg(map, layout, opts) {
    const checkDots = (opts && opts.checkDots) || {};
    const diffOv = opts && opts.diffOverlay && opts.diffOverlay.active ? opts.diffOverlay : null;
    const itemDiffCls = (id, isComp) => {
      if (!diffOv) return "";
      const k = diffOv.kindById[id];
      const rec = isComp && diffOv.recomputeSet && diffOv.recomputeSet.has(id);
      if (k) return ` rm-d-${k}${rec ? " rm-d-recomp" : ""}`;
      return rec ? " rm-d-recomp" : " rm-d-dim";
    };
    const o = [];
    layout.stages.forEach((st) => {
      o.push(`<rect class="bd" x="${st.x}" y="${st.y}" width="${st.w}" height="${st.h}" rx="14"/>`);
      o.push(`<text class="sg" x="16" y="${st.titleY || st.y + 26}">${renderMathSvg(st.name, layout.fontPx, Boolean(st.timeText))}${st.timeText ? `<tspan class="tm${st.timePre ? " rm-prechg" : ""}" data-st-tm="${esc(st.id)}" dx="8">${esc(st.timeText)}</tspan>` : ""}</text>`);
      if (st.note) o.push(`<text class="nt l" x="${st.noteX}" y="${st.noteY}">${renderMathSvg(expandPlaceholders(st.note, map), layout.fontPx * 0.86)}</text>`);
    });
    (layout.outputGroups || []).forEach((og) => {
      const dCls = itemDiffCls(og.compId, true);
      o.push(`<rect class="rm-out-grp${og.hasGroupInputs ? " rm-out-grp-in" : ""}${dCls}" x="${og.x}" y="${og.y}" width="${og.w}" height="${og.h}" rx="12"/>`);
    });
    layout.errorNotes.forEach((e) => {
      const dCls = diffOv && !diffOv.kindById[e.qid] && !e.isDiffChg ? " rm-d-dim" : "";
      o.push(`<text class="nt${e.hot ? " wr" : ""}${e.preChg ? " rm-prechg" : ""}${dCls}" data-err-q="${esc(e.qid || "")}" x="${e.x}" y="${e.y}">${renderMathSvg(e.text, layout.fontPx * 0.86)}</text>`);
    });
    (layout.loopNotes || []).forEach((ln) => {
      o.push(`<text class="rm-loop-note" x="${ln.x}" y="${ln.y}">${renderMathSvg(ln.text, layout.fontPx * 0.8)}</text>`);
    });
    (layout.farNotes || []).forEach((fn) => {
      const dCls = diffOv && !fn.tgtIds.some((tid) => diffOv.kindById[tid]) && !fn.srcIds.some((sid) => diffOv.kindById[sid]) ? " rm-d-dim" : "";
      o.push(`<text class="rm-far-note${dCls}" data-far-tgt="${esc(fn.tgtIds.join(","))}" data-far-src="${esc(fn.srcIds.join(","))}" data-far-click="${esc(fn.tgtIds[0] || "")}" x="${fn.x}" y="${fn.y}">${renderMathSvg(fn.text, layout.fontPx * 0.82)}</text>`);
    });
    layout.edges.forEach((eg) => {
      const eAdd = diffOv && diffOv.edgesAdded && diffOv.edgesAdded.has(eg.id);
      const eRm = diffOv && diffOv.edgesRemoved && diffOv.edgesRemoved.has(eg.id);
      const eDiff = eAdd ? " rm-e-add" : eRm ? " rm-e-rm" : diffOv ? " rm-d-dim" : "";
      const mId = eAdd ? "rm-a-add" : eRm ? "rm-a-rm" : "rm-a";
      const grpAttr = eg.targetGroupIds && eg.targetGroupIds.length ? ` data-e-grp="${esc(eg.targetGroupIds.join(","))}"` : "";
      if (eg.kind === "fat") {
        o.push(`<g data-e="${esc(eg.id)}"${grpAttr} class="${eg.hot ? "hotg" : ""}${eDiff}"><path class="fl" style="stroke-width:${eg.w}" d="M${eg.x} ${eg.y1}V${eg.y2 - eg.hl + 1}"/><path class="hd" d="M${eg.x - eg.hh} ${eg.y2 - eg.hl}H${eg.x + eg.hh}L${eg.x} ${eg.y2}Z"/></g>`);
      } else {
        const cls = (eg.kind === "w2" ? "ln w2" : eg.kind === "cycle" ? "ln ds" : "ln") + eDiff;
        o.push(`<path class="${cls}" data-e="${esc(eg.id)}"${grpAttr} marker-end="url(#${mId})" d="${eg.d}"/>`);
      }
    });

    const dotSvg = (id, cx, cy) => {
      const tip = checkDots[id] || "";
      return `<circle class="rm-chk-dot${tip ? " on" : ""}" data-chk-dot="${esc(id)}" cx="${cx}" cy="${cy}" r="3.5">${tip ? `<title>${esc(tip)}</title>` : ""}</circle>`;
    };

    const roleCls = { input: "in", approx: "ls", approx_major: "ls hv", result: "out", normal: "" };
    layout.boxes.forEach((b) => {
      const dCls = itemDiffCls(b.id, false);
      if (b.q.role === "result") {
        const rms = Array.isArray(b.q.result_metrics) ? b.q.result_metrics : [];
        let inner = `<rect x="${b.x}" y="${b.y}" width="${b.w}" height="${b.h}" rx="25"/>`;
        if (b.resultLayout && Array.isArray(b.resultLayout.lines) && b.resultLayout.lines.length) {
          const rLines = b.resultLayout.lines;
          const lineCount = rLines.length;
          rLines.forEach((chunks, li) => {
            const sumW = chunks.reduce((s, c) => s + c.w, 0);
            const gap = chunks.length > 1 ? Math.max(12, Math.min(28, Math.floor((b.w - 34 - sumW) / (chunks.length - 1)))) : 0;
            let cx = Math.round(b.x + Math.max(16, (b.w - (sumW + gap * Math.max(0, chunks.length - 1))) / 2));
            const ly = lineCount === 1
              ? (b.cy + 6)
              : Math.round(b.y + (li === 0 ? b.h * 0.36 : b.h * 0.76) + 3);
            chunks.forEach((ch) => {
              const midX = Math.round(cx + ch.w / 2);
              const stF = ch.fontPx ? ` style="font-size:${ch.fontPx}px"` : "";
              const fpxC = ch.fontPx || layout.fontPx;
              if (ch.isTitle) inner += `<text x="${midX}" y="${ly}"${stF}>${renderMathSvg(ch.txt, fpxC)}</text>`;
              else {
                const prefAttr = ch.it.tag ? ` data-res-prefix="${esc(`${ch.it.tag} `)}"` : "";
                inner += `<text class="big rm-res-m${ch.it.hot ? " wr" : ""}${ch.it.preChg ? " rm-prechg" : ""}"${stF} data-res-m="${ch.it.mi}"${prefAttr} x="${midX}" y="${ly}">${renderMathSvg(ch.txt, fpxC)}</text>`;
              }
              cx += ch.w + gap;
            });
          });
        } else if (rms.length) {
          const items = rms.map((rm, mi) => {
            const rObj = resolveNumberRef(map, rm);
            let txt = fmtMeasuredNumber(rObj);
            let preChg = false;
            if (diffOv && diffOv.afterMap) {
              const pInfo = preInfoOfRef(diffOv.afterMap, rm);
              if (pInfo) {
                const expTag = pInfo.expected ? `预计 ${pInfo.expected}` : "待测";
                txt = pInfo.expected ? formatInlineTransition(txt, pInfo.expected, "（预计）") : `${txt} → ${expTag}`;
              }
            } else if (!diffOv && preInfoOfRef(map, rm)) {
              txt = `${txt}（改前）`;
              preChg = true;
            }
            return { mi, txt, hot: Boolean(rObj && rObj.hot) && !preChg, preChg };
          });
          const hasAnyTag = items.some((x) => x.preChg || x.txt.includes("→"));
          if (!hasAnyTag) {
            const segW = b.w / (rms.length + 1.4);
            inner += `<text x="${Math.round(b.x + segW * 0.85)}" y="${b.cy + 6}">${esc(b.q.name)}</text>`;
            items.forEach((it) => {
              inner += `<text class="big${it.hot ? " wr" : ""}" data-res-m="${it.mi}" x="${Math.round(b.x + segW * (1.75 + it.mi * 0.92))}" y="${b.cy + 7}">${esc(it.txt)}</text>`;
            });
          } else {
            const mFont = layout.phoneSmall ? 19.6 : (layout.compact ? 18.5 : 16);
            const chunks = [{ isTitle: true, txt: b.q.name, w: estTextW(b.q.name, layout.fontPx) }, ...items.map((it) => ({ isTitle: false, it, txt: it.txt, w: estTextW(it.txt, mFont) }))];
            const sumW = chunks.reduce((s, c) => s + c.w, 0);
            const gap = Math.max(10, Math.min(26, Math.floor((b.w - 32 - sumW) / Math.max(1, chunks.length - 1))));
            let cx = Math.round(b.x + Math.max(16, (b.w - (sumW + gap * (chunks.length - 1))) / 2));
            chunks.forEach((ch) => {
              const midX = Math.round(cx + ch.w / 2);
              if (ch.isTitle) inner += `<text x="${midX}" y="${b.cy + 6}">${esc(ch.txt)}</text>`;
              else inner += `<text class="big rm-res-m${ch.it.hot ? " wr" : ""}${ch.it.preChg ? " rm-prechg" : ""}" style="font-size:${mFont}px" data-res-m="${ch.it.mi}" x="${midX}" y="${b.cy + 6}">${esc(ch.txt)}</text>`;
              cx += ch.w + gap;
            });
          }
        } else inner += `<text x="${b.cx}" y="${b.cy + 6}">${renderMathSvg(b.q.name, layout.fontPx)}</text>`;
        inner += dotSvg(b.id, b.x + b.w - 14, b.y + 12);
        o.push(`<g class="nd out${dCls}" data-id="${esc(b.id)}" tabindex="0">${inner}</g>`);
      } else {
        let inner = `<rect x="${b.x}" y="${b.y}" width="${b.w}" height="${b.h}" rx="8"/>`;
        if (b.lines.length === 1) inner += `<text x="${b.cx}" y="${b.cy + Math.round(layout.fontPx * 0.36)}">${renderMathSvg(b.lines[0], layout.fontPx)}</text>`;
        else {
          const lh = Math.ceil(layout.fontPx * 1.38);
          const y0 = Math.round(b.cy - ((b.lines.length - 1) * lh) / 2 + layout.fontPx * 0.34);
          b.lines.forEach((ln, li) => { inner += `<text x="${b.cx}" y="${y0 + li * lh}">${renderMathSvg(ln, layout.fontPx)}</text>`; });
        }
        inner += dotSvg(b.id, b.x + b.w - 7, b.y + 7);
        o.push(`<g class="nd ${roleCls[b.q.role] || ""}${dCls}" data-id="${esc(b.id)}" tabindex="0">${inner}</g>`);
      }
    });

    layout.pills.forEach((p) => {
      const dCls = itemDiffCls(p.id, true);
      let body = `<rect class="hit" x="${p.x}" y="${p.y}" width="${p.w}" height="${p.h}" rx="6"/>`;
      if (p.twoLine) {
        const ls = p.lineStep || Math.ceil(layout.fontPx * 0.84 * 1.38), nLines = p.nameLines && p.nameLines.length ? p.nameLines : [p.name];
        const fPill = p.font3 || layout.fontPx * 0.84;
        const stAttr = p.font3 ? ` style="font-size:${p.font3}px"` : "";
        let cy = p.y + Math.round(ls * 0.86) + 1;
        nLines.forEach((ln) => { body += `<text x="${p.x + 6}" y="${cy}"${stAttr}>${renderMathSvg(ln, fPill)}</text>`; cy += ls; });
        if (Array.isArray(p.timeLines) && p.timeLines.length) {
          p.timeLines.forEach((tl) => { body += `<text x="${p.x + 6}" y="${cy}"${stAttr}><tspan class="tm${p.timePre ? " rm-prechg" : ""}">${esc(tl)}</tspan></text>`; cy += ls; });
        } else if (p.timeText || p.pctText) {
          body += `<text x="${p.x + 6}" y="${cy}"${stAttr}><tspan class="tm${p.timePre ? " rm-prechg" : ""}">${renderMathSvg(p.timeText, fPill, Boolean(p.pctText))}</tspan>${p.pctText ? `<tspan class="er${p.pctPre ? " rm-prechg" : ""}" dx="6">${esc(p.pctText)}</tspan>` : ""}</text>`;
          cy += ls;
        }
        if (Array.isArray(p.inclLines) && p.inclLines.length) {
          const iFont = Math.round(fPill * 0.9 * 10) / 10;
          p.inclLines.forEach((il) => { body += `<text x="${p.x + 6}" y="${cy}" style="font-size:${iFont}px"><tspan class="er rm-incl">${renderMathSvg(il, iFont)}</tspan></text>`; cy += ls; });
        }
      } else {
        const tmSufAttr = p.inclTag ? ` data-tm-suffix="${esc(p.inclTag)}"` : "";
        body += `<text x="${p.x + 6}" y="${p.y + Math.round(p.h * 0.7)}">${renderMathSvg(p.name, layout.fontPx, Boolean(p.timeText || p.pctText))}${p.timeText ? `<tspan class="tm${p.timePre ? " rm-prechg" : ""}"${tmSufAttr} dx="7">${renderMathSvg(p.timeText, layout.fontPx, Boolean(p.pctText))}</tspan>` : ""}${p.pctText ? `<tspan class="er${p.pctPre ? " rm-prechg" : ""}" dx="7">${esc(p.pctText)}</tspan>` : ""}</text>`;
      }
      body += dotSvg(p.id, p.x + p.w - 5, p.y + 5);
      o.push(`<g class="pr${p.slow ? " slow" : ""}${p.twoLine ? " pr-2l" : ""}${dCls}" data-id="${esc(p.id)}" tabindex="0">${body}</g>`);
    });

    layout.routeGroupHeaders.forEach((h) => {
      if (Array.isArray(h.lines) && h.lines.length > 1) {
        const step = h.lineStep || Math.ceil(layout.fontPx * 0.88 * 1.32);
        h.lines.forEach((ln, i) => o.push(`<text class="${h.isMainHead ? "rh" : "rc"}" x="${h.x}" y="${h.y + i * step}">${renderMathSvg(ln, layout.fontPx * 0.88)}</text>`));
      } else {
        o.push(`<text class="${h.isMainHead ? "rh" : "rc"}" x="${h.x}" y="${h.y}">${renderMathSvg(h.text, layout.fontPx * 0.9)}</text>`);
      }
    });
    layout.routeConnectors.forEach((cn) => {
      const cDim = diffOv && !cn.groupRouteIds.some((id) => diffOv.kindById[id]) ? " rm-d-dim" : "";
      o.push(`<path class="ln ${cn.cls}${cDim}" data-e="${esc(cn.routeId)}" data-rg="${esc(cn.groupRouteIds.join(","))}" marker-end="url(#${cn.cls.includes("nw") ? "rm-ab" : "rm-a"})" d="${cn.d}"/>`);
    });
    layout.routes.forEach((rt) => {
      const d = dotSvg(rt.id, rt.x + rt.w - 7, rt.y - 11), dCls = itemDiffCls(rt.id, false);
      if (Array.isArray(rt.nameLines) && (rt.nameLines.length > 1 || (Array.isArray(rt.valLines) && rt.valLines.length > 1))) {
        const nStep = rt.nameStep || Math.ceil(layout.fontPx * 1.32);
        const vStep = rt.valStep || Math.ceil(layout.fontPx * 0.92 * 1.34);
        const nameY0 = rt.y + 3;
        let inner = `<rect x="${rt.x}" y="${rt.y - 18}" width="${rt.w}" height="${rt.h}" rx="8"/><text class="mk" x="${rt.x + 18}" y="${nameY0}">${esc(rt.mk)}</text>`;
        rt.nameLines.forEach((nl, ni) => { inner += `<text class="rn" x="${rt.x + 34}" y="${nameY0 + ni * nStep}">${renderMathSvg(nl, layout.fontPx)}</text>`; });
        const valY0 = nameY0 + rt.nameLines.length * nStep + 2;
        (rt.valLines || []).forEach((vl, vi) => { inner += `<text class="rv${rt.valPre ? " rm-prechg" : ""}" data-rt-v="${esc(rt.id)}" data-rt-vl="${vi}" x="${rt.x + rt.w - 14}" y="${valY0 + vi * vStep}">${renderMathSvg(vl, layout.fontPx * 0.92)}</text>`; });
        inner += d;
        o.push(`<g class="rt ${rt.cls}${dCls}" data-id="${esc(rt.id)}" tabindex="0">${inner}</g>`);
      } else {
        const nameY = rt.twoLine ? rt.y + 3 : rt.y + 6;
        const valY = rt.twoLine ? (Array.isArray(rt.nameLines) ? nameY + (rt.nameStep || Math.ceil(layout.fontPx * 1.32)) : rt.y + 26) : rt.y + 6;
        o.push(`<g class="rt ${rt.cls}${dCls}" data-id="${esc(rt.id)}" tabindex="0"><rect x="${rt.x}" y="${rt.y - 18}" width="${rt.w}" height="${rt.h}" rx="8"/><text class="mk" x="${rt.x + 18}" y="${nameY}">${esc(rt.mk)}</text><text class="rn" x="${rt.x + 34}" y="${nameY}">${renderMathSvg(rt.route.name, layout.fontPx)}</text>${rt.valText ? `<text class="rv${rt.valPre ? " rm-prechg" : ""}" data-rt-v="${esc(rt.id)}" x="${rt.x + rt.w - 14}" y="${valY}">${renderMathSvg(rt.valText, layout.fontPx * 0.92)}</text>` : ""}${d}</g>`);
      }
    });
    layout.missingCallouts.forEach((mc) => {
      const mDim = diffOv && !diffOv.kindById[mc.routeId] ? " rm-d-dim" : "";
      if (mc.compact) {
        const mStep = mc.lineStep || Math.ceil(layout.fontPx * 1.15);
        o.push(`<g class="${mDim.trim()}" data-e="miss:${esc(mc.routeId)}">${mc.lines.map((l, i) => `<text class="rc bad" x="${mc.x}" y="${mc.y + i * mStep}">${renderMathSvg(l, layout.fontPx * 0.88)}</text>`).join("")}</g>`);
      } else {
        if (mc.d) o.push(`<path class="ln ds ms${mDim}" data-e="miss:${esc(mc.routeId)}" marker-end="url(#rm-ar)" d="${mc.d}"/>`);
        const mStep = mc.lineStep || 20;
        o.push(`<g class="${mDim.trim()}" data-e="miss:${esc(mc.routeId)}">${mc.lines.map((l, i) => `<text class="rc bad" x="${mc.x}" y="${mc.y + i * mStep}">${renderMathSvg(l, layout.fontPx * 0.88)}</text>`).join("")}</g>`);
      }
    });
    (layout.diffBadges || []).forEach((db) => {
      o.push(`<g class="rm-diff-tag rm-dt-${esc(db.kind)}" data-id="${esc(db.id)}" tabindex="0"><rect x="${db.x}" y="${db.y}" width="${db.w}" height="${db.h}" rx="${Math.round(db.h / 2)}"/><text x="${Math.round(db.x + db.w / 2)}" y="${Math.round(db.y + db.h * 0.72)}" style="font-size:${db.fontPx}px">${esc(db.text)}</text></g>`);
    });
    (layout.pendingBadges || []).forEach((pb) => {
      o.push(`<g class="rm-pend-tag" data-id="${esc(pb.id)}" tabindex="0"><rect x="${pb.x}" y="${pb.y}" width="${pb.w}" height="${pb.h}" rx="9"/><text x="${Math.round(pb.x + pb.w / 2)}" y="${Math.round(pb.y + pb.h * 0.72)}">${esc(pb.text)}</text></g>`);
    });

    const mk = (id, col) => `<marker id="${id}" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="8" markerHeight="8" markerUnits="userSpaceOnUse" orient="auto"><path d="M1 1 9 5 1 9" fill="none" stroke="var(${col})" stroke-width="1.8"/></marker>`;
    const extraMks = diffOv ? `${mk("rm-a-add", "--rm-diff-add")}${mk("rm-a-rm", "--rm-diff-rm")}` : "";
    return `<svg class="rm-svg${layout.compact ? " rm-cp" : ""}${layout.phoneSmall ? " rm-cp-sm" : ""}${diffOv ? " rm-preview" : ""}" viewBox="0 0 ${layout.w} ${layout.h}"><defs>${mk("rm-a", "--rm-edge")}${mk("rm-ab", "--rm-nw")}${mk("rm-ar", "--rm-bad")}${extraMks}</defs>${o.join("")}</svg>`;
  }

  // --- Inert Markdown + KaTeX + Registered Card Figures ---
  function renderTex(expr, display) {
    const katex = typeof globalThis !== "undefined" ? globalThis.katex : null;
    if (!katex || typeof katex.renderToString !== "function") return esc(expr);
    try {
      return katex.renderToString(String(expr).replace(/\\label\{[^{}]*\}/g, ""), {
        displayMode: Boolean(display), output: "html", throwOnError: false, strict: false, trust: false, maxSize: 20, maxExpand: 300,
      });
    } catch { return esc(expr); }
  }

  function renderInlineMd(raw) {
    const slots = [];
    let s = String(raw == null ? "" : raw).replace(/\u0000/g, "");
    s = s.replace(/\$\$([\s\S]+?)\$\$/g, (_, m) => `\u0000M${slots.push(`<div class="rm-mid">${renderTex(m.trim(), true)}</div>`) - 1}\u0000`);
    s = s.replace(/\$([^$\n]+?)\$/g, (_, m) => `\u0000M${slots.push(renderTex(m, false)) - 1}\u0000`);
    s = s.replace(/`([^`\n]+)`/g, (_, m) => `\u0000M${slots.push(`<code>${esc(m)}</code>`) - 1}\u0000`);
    s = s.replace(/!\[([^\]]*)\]\([^)\s]+\)/g, "$1").replace(/\[([^\]]+)\]\([^)\s]+\)/g, "$1");
    s = renderMathHtml(s).replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>");
    return s.replace(/\u0000M(\d+)\u0000/g, (_, i) => slots[Number(i)] || "");
  }

  function renderPaneMarkdown(mdText, ctx) {
    if (!mdText || !String(mdText).trim()) return "";
    const figs = (ctx && ctx.figures) || {}, figUris = (ctx && ctx.figureUris) || {};
    const lines = String(mdText).replace(/\r\n/g, "\n").split("\n"), out = [];
    const parseRow = (r) => r.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map((c) => c.trim());

    for (let i = 0; i < lines.length;) {
      const line = lines[i].trim();
      if (!line) { i++; continue; }
      if (line.startsWith("$$")) {
        if (line.length > 4 && line.endsWith("$$")) { out.push(`<div class="rm-mid">${renderTex(line.slice(2, -2).trim(), true)}</div>`); i++; continue; }
        const ml = [line.slice(2)]; i++;
        while (i < lines.length && !lines[i].trim().endsWith("$$")) ml.push(lines[i++]);
        if (i < lines.length) ml.push(lines[i++].trim().slice(0, -2));
        out.push(`<div class="rm-mid">${renderTex(ml.join("\n").trim(), true)}</div>`); continue;
      }
      const hm = line.match(/^#{2,4}\s+(.+)$/);
      if (hm) { out.push(`<h3>${renderInlineMd(hm[1])}</h3>`); i++; continue; }
      const fm = line.match(/^!\[([^\]]*)\]\(([^)\s]+)\)$/);
      if (fm) {
        const cap = fm[1], fid = fm[2].trim();
        if (figs[fid]) {
          const uri = figUris[fid] || "", sha = figs[fid].sha256 || "";
          out.push(`<figure data-rm-fig="${esc(fid)}" data-rm-sha="${esc(sha)}">${uri ? `<img src="${esc(uri)}" alt="${esc(cap)}">` : `<div class="rm-fig-loading">正在加载图：${esc(cap || fid)}</div>`}${cap ? `<figcaption>${renderInlineMd(cap)}</figcaption>` : ""}</figure>`);
        }
        i++; continue;
      }
      if (line.startsWith(">")) {
        const ql = [];
        while (i < lines.length && lines[i].trim().startsWith(">")) ql.push(lines[i++].trim().replace(/^>\s?/, ""));
        out.push(`<p class="rm-cond">${ql.map(renderInlineMd).join("<br>")}</p>`); continue;
      }
      if (line.startsWith("|") && i + 1 < lines.length && /^\|\s*[-:]+/.test(lines[i + 1].trim())) {
        const head = parseRow(line), rows = []; i += 2;
        while (i < lines.length && lines[i].trim().startsWith("|")) {
          const cells = parseRow(lines[i++]), hot = cells.length >= 2 && /^\*\*.+\*\*$/.test(cells[0]) && /^\*\*.+\*\*$/.test(cells[cells.length - 1]);
          rows.push(`<tr class="${hot ? "hot" : ""}">${cells.map((c) => `<td>${renderInlineMd(hot ? c.slice(2, -2) : c)}</td>`).join("")}</tr>`);
        }
        const th = head.some(Boolean) ? `<thead><tr>${head.map((c) => `<th>${renderInlineMd(c)}</th>`).join("")}</tr></thead>` : "";
        out.push(`<table>${th}<tbody>${rows.join("")}</tbody></table>`); continue;
      }
      if (i + 1 < lines.length && /^:\s+/.test(lines[i + 1].trim())) {
        const dl = [];
        while (i + 1 < lines.length && lines[i].trim() && /^:\s+/.test(lines[i + 1].trim())) {
          dl.push(`<dt>${renderInlineMd(lines[i].trim())}</dt><dd>${renderInlineMd(lines[i + 1].trim().replace(/^:\s+/, ""))}</dd>`); i += 2;
        }
        out.push(`<dl>${dl.join("")}</dl>`); continue;
      }
      if (/^[-*]\s+/.test(line)) {
        const li = [];
        while (i < lines.length && /^[-*]\s+/.test(lines[i].trim())) li.push(`<li>${renderInlineMd(lines[i++].trim().replace(/^[-*]\s+/, ""))}</li>`);
        out.push(`<ul>${li.join("")}</ul>`); continue;
      }
      const pl = [];
      while (i < lines.length && lines[i].trim() && !/^(#{2,4}\s+|[-*]\s+|>\s?|\$\$|\|)/.test(lines[i].trim()) && !/^!\[[^\]]*\]\([^)\s]+\)$/.test(lines[i].trim()) && !(i + 1 < lines.length && /^:\s+/.test(lines[i + 1].trim()))) pl.push(lines[i++].trim());
      if (pl.length) out.push(`<p>${renderInlineMd(pl.join(" "))}</p>`);
    }
    return out.join("");
  }

  function collectItemNumberIds(map, id, idx) {
    const out = [], nums = (map && map.numbers) || {};
    const add = (nid) => { if (typeof nid === "string" && nid && nums[nid] && !out.includes(nid)) out.push(nid); };
    const addRef = (e) => { if (typeof e === "string") add(e); else if (e && typeof e === "object" && typeof e.ref === "string") add(e.ref); };
    const scanPane = (pane) => {
      if (!pane) return;
      (pane.kv || []).forEach(addRef);
      extractPlaceholderIds(pane.method).forEach(add);
      extractPlaceholderIds(pane.markdown).forEach(add);
      (pane.improvements || []).forEach((im) => {
        if (!im) return;
        extractPlaceholderIds(im.title).forEach(add);
        extractPlaceholderIds(im.text).forEach(add);
        extractPlaceholderIds(im.status).forEach(add);
      });
      (pane.variants || []).forEach((vr) => {
        if (!vr) return;
        addRef(vr.time);
        (vr.numbers || []).forEach(addRef);
        extractPlaceholderIds(vr.condition).forEach(add);
        extractPlaceholderIds(vr.how).forEach(add);
        extractPlaceholderIds(vr.detail).forEach(add);
      });
    };
    const q = idx.qtyById[id], c = idx.compById[id], r = idx.routeById[id];
    if (q) {
      if (q.error_note) { addRef(q.error_note.metric); extractPlaceholderIds(q.error_note.text).forEach(add); }
      (q.result_metrics || []).forEach(addRef);
      scanPane(q.pane);
      if (q.pane_from && idx.compById[q.pane_from] && !(q.pane && Object.keys(q.pane).length)) {
        const fc = idx.compById[q.pane_from];
        addRef(fc.time); addRef(fc.share); scanPane(fc.pane);
      }
    } else if (c) { addRef(c.time); addRef(c.share); scanPane(c.pane); }
    else if (r) {
      (r.results || []).forEach(addRef);
      extractPlaceholderIds(r.change_note).forEach(add);
      extractPlaceholderIds(r.remove_note).forEach(add);
      if (r.missing) extractPlaceholderIds(r.missing.text).forEach(add);
      scanPane(r.pane);
    }
    return out;
  }

  function computeItemCheckDots(map, idx, numberChecks) {
    const dots = {};
    if (!map || !idx || !numberChecks) return dots;
    const allIds = [...Object.keys(idx.qtyById), ...Object.keys(idx.compById), ...Object.keys(idx.routeById)];
    for (const id of allIds) {
      const nids = collectItemNumberIds(map, id, idx);
      const probs = nids
        .map((nid) => numberChecks[nid])
        .filter((ck) => ck && ck.status && ck.status !== "ok" && ck.status !== "hand_checked");
      if (probs.length) {
        dots[id] = probs.map((p) => `${p.label || p.status}${p.message ? `：${p.message}` : ""}`).join("；");
      }
    }
    return dots;
  }

  function formatSelectorField(src) {
    if (!src || typeof src !== "object") return "";
    const k = String(src.kind || "").toLowerCase();
    let field = "";
    if (k === "manual" || src.hand_checked) return src.ref || src.label || "人工核对";
    if (k === "csv") {
      field = src.column || "";
      if (src.where && typeof src.where === "object") {
        const w = Object.entries(src.where).map(([wk, wv]) => `${wk}=${wv}`).join(", ");
        if (w) field = `${field} [${w}]`;
      }
    } else if (k === "json") field = src.pointer || "";
    else if (k === "table") {
      const rowS = Array.isArray(src.row)
        ? src.row.join(" / ")
        : (src.row && typeof src.row === "object"
          ? Object.entries(src.row).map(([rk, rv]) => `${rk}=${rv}`).join(", ")
          : (src.row || ""));
      field = [src.table, rowS, src.column].filter(Boolean).join(" · ");
    } else if (k === "quote") {
      const q = String(src.quote || "").trim();
      field = q ? `“${q.slice(0, 32)}${q.length > 32 ? "…" : ""}”` : "";
    }
    if (typeof src.part === "number") field = `${field} (第 ${src.part + 1} 项)`;
    return field;
  }

  function collectItemSources(map, id, idx, numberChecks) {
    const list = [], seen = new Set(), nums = (map && map.numbers) || {}, cases = (map && map.cases) || {};
    const addNumberSource = (nid, customLabel) => {
      const n = nums[nid];
      if (!n) return;
      const ck = numberChecks && numberChecks[nid] ? numberChecks[nid] : null;
      const cond = n.case && cases[n.case] ? cases[n.case].label : (n.compare_cases ? "跨工况对比" : "");
      if (n.formula) {
        const k = `formula:${nid}`;
        if (!seen.has(k)) {
          seen.add(k);
          list.push({
            numId: nid, label: customLabel || fmtMeasuredNumber(n), path: "",
            field: `由公式 ${n.formula} 计算`, condition: cond, date: n.date || "",
            checkStatus: ck ? ck.status : "ok", checkLabel: ck ? ck.label : "", checkMessage: ck ? ck.message : "",
          });
        }
        return;
      }
      const src = n.source || {};
      const field = formatSelectorField(src);
      const spath = src.path || "";
      const k = `${nid}:${spath}:${field}`;
      if (seen.has(k)) return;
      seen.add(k);
      list.push({
        numId: nid, label: customLabel || fmtMeasuredNumber(n), path: spath, field,
        condition: cond, date: n.date || "", manual: src.kind === "manual" || Boolean(src.hand_checked),
        checkStatus: ck ? ck.status : "ok", checkLabel: ck ? ck.label : "", checkMessage: ck ? ck.message : "",
      });
    };
    const nids = collectItemNumberIds(map, id, idx);
    nids.forEach((nid) => addNumberSource(nid, ""));
    const pd = resolvePaneData(map, id, idx);
    const pane = (pd && pd.pane) || {};
    (pane.sources || []).forEach((sr) => {
      if (!sr || !sr.path) return;
      const k = `extra:${sr.path}:${sr.field || ""}`;
      if (seen.has(k)) return;
      seen.add(k);
      list.push({ label: sr.label || "", path: sr.path, field: sr.field || "", condition: sr.case || "", date: sr.date || "", checkStatus: "ok", checkLabel: "", checkMessage: "" });
    });
    return list;
  }

  // --- Shared Desktop + Phone Controller ---
  function mountRouteMap(container, initialPayload, opts) {
    const options = opts || {}, readOnly = Boolean(options.readOnly), isPhone = Boolean(options.isPhone);
    const initProps = Array.isArray(initialPayload && initialPayload.proposals) ? initialPayload.proposals : [];
    const state = {
      payload: initialPayload || {}, curId: null, paneMode: "closed",
      viewSource: initProps.length ? "proposal" : "none", viewPos: "preview",
      activePropId: initProps.length ? initProps[0].id : null,
      histRev: null, histCache: {}, rejecting: false,
      compactMode: null, phoneSmall: false, topoSig: null, layout: null, depIdx: null, activeMap: null, activeOverlay: null,
      layoutRuns: 0, editingFixed: false, figureCache: {},
      pendingMapId: null, perMapState: {},
    };

    const appEl = document.createElement("div"); appEl.className = `rm-app${isPhone ? " rm-phone" : ""}`;
    const mapEl = document.createElement("main"); mapEl.className = "rm-map";
    const colEl = document.createElement("div"); colEl.className = "rm-col"; mapEl.appendChild(colEl);
    const paneEl = document.createElement("aside"); paneEl.className = "rm-pane";
    container.innerHTML = ""; appEl.append(mapEl, paneEl); container.appendChild(appEl);

    const officialMap = () => (state.payload && state.payload.exists && state.payload.map && typeof state.payload.map === "object" ? state.payload.map : null);
    const currentMapId = () => String((state.payload && state.payload.map_id) || "");
    const cardMaps = () => (Array.isArray(state.payload && state.payload.maps) ? state.payload.maps : []);
    const waitingProposals = () => (Array.isArray(state.payload && state.payload.proposals) ? state.payload.proposals : []);
    const historyRevs = () => (Array.isArray(state.payload && state.payload.history_revisions) ? state.payload.history_revisions : []);
    const currentChecks = () => (state.payload && (state.payload.number_checks || state.payload.source_checks)) || {};
    const currentPendingByItem = () => (state.payload && state.payload.pending_by_item && typeof state.payload.pending_by_item === "object" ? state.payload.pending_by_item : {});
    const currentRejectedByItem = () => (state.payload && state.payload.rejected_by_item && typeof state.payload.rejected_by_item === "object" ? state.payload.rejected_by_item : {});
    const backBtn = (lbl = "← 返回") => (isPhone && options.onClose ? `<button type="button" class="rm-back" data-rm-act="closePhone"${lbl === "←" ? ' aria-label="返回"' : ""}>${lbl}</button>` : "");

    function buildMapSwitcherHtml() {
      const maps = cardMaps();
      if (maps.length < 2) return "";
      const activeId = state.pendingMapId !== null ? state.pendingMapId : currentMapId();
      const tabs = maps.map((m) => {
        const mid = String(m && m.id !== undefined ? m.id : "");
        const mname = String((m && m.name) || "未命名决策图");
        const waiting = Number((m && m.waiting) || 0);
        const isOn = mid === activeId;
        const dot = waiting > 0 ? '<span class="rm-map-dot" aria-label="有待确认改动"></span>' : "";
        return `<button type="button" class="rm-map-tab${isOn ? " on" : ""}" data-rm-map="${esc(mid)}" title="${esc(mname)}"${isOn ? ' aria-current="page"' : ""}><span class="rm-map-lbl">${esc(mname)}</span>${dot}</button>`;
      }).join("");
      return `<nav class="rm-maps" aria-label="切换决策图">${tabs}</nav>`;
    }

    function resolveActiveDiff() {
      const base = officialMap();
      if (state.viewSource === "proposal") {
        const props = waitingProposals();
        const prop = props.find((p) => p.id === state.activePropId) || props[0] || null;
        if (!prop) return null;
        const pkind = prop.proposal_kind || (!base ? "first_map" : "method_change");
        if (!base && pkind !== "first_map") return null;
        state.activePropId = prop.id;
        return {
          source: "proposal", proposalKind: pkind, isFirstMap: pkind === "first_map" || !base,
          propId: prop.id, title: prop.title || (pkind === "drawing_correction" ? "只改画法，方法不变" : "待确认提议"),
          why: prop.why || "", drawingOnly: prop.drawing_only || "",
          orphanedNumbers: Array.isArray(prop.orphaned_numbers) ? prop.orphaned_numbers : ((prop.diff && prop.diff.orphaned_numbers) || []),
          actor: formatActorDisplay(prop.actor), savedAt: prop.created_at || "", stale: Boolean(prop.stale),
          merged: Boolean(prop.merged), conflicts: prop.conflicts || [],
          beforeMap: base, afterMap: prop.after_map || base, diff: prop.diff || (pkind === "first_map" ? null : { items: [], counts: {} }),
          expected: prop.expected || (prop.diff && prop.diff.expected) || {},
        };
      }
      if (!base) return null;
      if (state.viewSource === "history") {
        const rev = state.histRev;
        const cached = rev && state.histCache[rev] ? state.histCache[rev] : null;
        if (cached && cached.before_map && cached.after_map) {
          const sum = cleanSummaryText(cached.summary);
          const dt = (cached.saved_at || "").slice(0, 10);
          return {
            source: "history", fromRev: cached.from_revision, toRev: cached.to_revision,
            title: sum || (dt ? `${dt} 改动` : "上次改动"),
            why: sum, actor: formatActorDisplay(cached.actor), savedAt: cached.saved_at || "",
            stale: false, merged: false, conflicts: [],
            beforeMap: cached.before_map, afterMap: cached.after_map, diff: cached.diff || { items: [], counts: {} },
            expected: (cached.diff && cached.diff.expected) || {},
          };
        }
        const lc = state.payload && state.payload.last_change;
        if (lc && lc.diff) {
          const bMap = lc.before_map || applyReverseDelta(base, lc.before_delta);
          const sum = cleanSummaryText(lc.summary);
          const dt = (lc.saved_at || "").slice(0, 10);
          return {
            source: "history", fromRev: lc.from_revision, toRev: lc.to_revision,
            title: sum || (dt ? `${dt} 改动` : "上次改动"),
            why: sum, actor: formatActorDisplay(lc.actor), savedAt: lc.saved_at || "",
            stale: false, merged: false, conflicts: [],
            beforeMap: bMap, afterMap: base, diff: lc.diff, expected: lc.diff.expected || {},
          };
        }
      }
      return null;
    }

    function currentMap() { return state.activeMap || officialMap(); }

    function formatImpactSummaryLine(ctx) {
      const d = (ctx && ctx.diff) || {};
      const unit = d.recompute_unit || "s";
      const nSteps = Array.isArray(d.recompute_steps) ? d.recompute_steps.length : 0;
      const nowS = typeof d.total_now_sec === "number" && d.total_now_sec > 0 ? fmtSec(d.total_now_sec, unit, "impact") : "";
      const thenS = typeof d.total_then_sec === "number" && d.total_then_sec > 0 ? fmtSec(d.total_then_sec, unit, "impact") : "";
      const exp = (d.expected && typeof d.expected === "object" ? d.expected : ctx.expected) || {};
      const timePart = thenS
        ? (d.then_is_expected ? `现在 ${nowS || "—"} → 预计 ${thenS}` : `改前 ${nowS || "—"} → 改后 ${thenS}`)
        : (exp.time
          ? (exp.time.includes("待测")
            ? `${nowS ? `现在 ${nowS} → ` : ""}${exp.time}`
            : (exp.time.includes("预计") ? `${nowS ? `现在 ${nowS}，` : ""}${exp.time}` : `${nowS ? `现在 ${nowS} → ` : ""}预计 ${exp.time}`))
          : (nowS ? `现在 ${nowS} → 待测` : "耗时待测"));
      const accPart = exp.accuracy || (ctx.source === "proposal" ? "待测" : "");
      const head = nSteps > 0 ? `<span class="rm-recomp-legend">需重算 <b>${nSteps}</b> 步</span>` : "未牵动重算步骤";
      return `${head}（${esc(timePart)}）${accPart ? ` · 精度：${esc(accPart)}` : ""}`;
    }

    function formatOrphanedHtml(orphans) {
      if (!Array.isArray(orphans) || !orphans.length) return "";
      const list = orphans.map((o) => `${o.display || o.id}（原属 ${(o.previous_blocks || []).join("、") || "已删块"}）`).join("；");
      return `<div class="rm-orphan-box"><b>原块已不存在的数值（已保留）：</b>${esc(list)}</div>`;
    }

    function buildPreviewBarHtml(ctx) {
      if (!ctx) return "";
      const props = waitingProposals();
      const mapAttr = ` data-rm-map-id="${esc(currentMapId())}"`;
      if (ctx.isFirstMap) {
        const titleHtml = `<div class="rm-prev-title-wrap"><span class="rm-prev-title">首次决策图：${esc(ctx.title || "待确认")}</span>${ctx.actor ? `<span class="rm-prev-note">${esc(ctx.actor)}</span>` : ""}</div>`;
        let actsHtml = "";
        if (isPhone || readOnly) {
          actsHtml = '<div class="rm-prev-acts"><span class="rm-prev-note">在电脑上或主对话里确认采用</span></div>';
        } else if (state.rejecting) {
          actsHtml = `<div class="rm-prev-acts"><input type="text" class="rm-rej-input" id="rm-rej-reason" placeholder="不采用的原因（选填）"/><button type="button" class="rm-btn-rej" data-rm-act="confirmReject"${mapAttr}>确认不采用</button><button type="button" class="rm-btn-sec" data-rm-act="cancelReject">取消</button><span class="rm-prev-err" id="rm-prev-err"></span></div>`;
        } else {
          actsHtml = `<div class="rm-prev-acts"><button type="button" class="rm-btn-acc" data-rm-act="acceptProposal"${mapAttr}${ctx.stale ? " disabled" : ""}>采用</button><button type="button" class="rm-btn-rej" data-rm-act="startReject">不采用</button><span class="rm-prev-err" id="rm-prev-err"></span></div>`;
        }
        return `<div class="rm-prev-bar"><div class="rm-prev-top">${titleHtml}</div><div class="rm-prev-impact">检查完整框图、耗时与出处后点击「采用」生效；再次提交会替换当前待确认版本。</div>${actsHtml}</div>`;
      }

      const cnt = (ctx.diff && ctx.diff.items ? ctx.diff.items.length : 0);
      const isDrawing = ctx.proposalKind === "drawing_correction";
      let leftHtml = "";
      if (ctx.source === "proposal") {
        const activeFull = isDrawing ? "只改画法，方法不变" : (ctx.title || "待确认提议");
        const titleCtrl = props.length > 1
          ? `<select class="rm-prev-sel" data-rm-sel="proposal" aria-label="选择待确认提议" title="${esc(activeFull)}">${props.map((p) => { const pt = p.proposal_kind === "drawing_correction" ? "只改画法，方法不变" : (p.title || "待确认提议"); const ft = `${pt}${p.stale ? "（已过时）" : ""}`; return `<option value="${esc(p.id)}" title="${esc(ft)}"${p.id === ctx.propId ? " selected" : ""}>${esc(truncEllipsis(ft, 17))}</option>`; }).join("")}</select>`
          : `<span class="rm-prev-title" title="${esc(activeFull)}">${isDrawing ? renderMathHtml(activeFull) : `提议：${renderMathHtml(activeFull)}`}</span>`;
        const statusPill = ctx.stale
          ? '<span class="rm-prev-pill stale">已过时</span>'
          : (ctx.merged ? '<span class="rm-prev-pill merged">可合并</span>' : "");
        leftHtml = `<div class="rm-prev-title-wrap">${titleCtrl}${statusPill}</div>`;
      } else {
        const revs = historyRevs().filter((r) => r && r.has_prev).slice().reverse();
        const curRev = ctx.toRev;
        const revCtrl = revs.length > 1
          ? `<select class="rm-prev-sel" data-rm-sel="history" aria-label="选择历史版本">${revs.map((r) => { const dt = (r.saved_at || "").slice(0, 10); const s = cleanSummaryText(r.summary) || "更新"; const lbl = dt ? `${dt} · ${s}` : s; return `<option value="${esc(r.revision)}" title="${esc(lbl)}"${r.revision === curRev ? " selected" : ""}>${esc(truncEllipsis(lbl, 20))}</option>`; }).join("")}</select>`
          : `<span class="rm-prev-title">上次改动${ctx.savedAt ? `（${esc(ctx.savedAt.slice(0, 10))}）` : ""}</span>`;
        const exitLbl = props.length ? "返回待确认提议" : "返回正式图";
        leftHtml = `<div class="rm-prev-title-wrap">${revCtrl}<button type="button" class="rm-act-btn" data-rm-act="exitHistory">${exitLbl}</button></div>`;
      }

      const segBtn = (pos, lbl) => `<button type="button" class="${state.viewPos === pos ? "on" : ""}" data-rm-pos="${pos}">${lbl}</button>`;
      const controlsHtml = `<div class="rm-prev-controls"><div class="rm-seg" role="tablist">${segBtn("now", "现在")}${segBtn("preview", "改动预览")}${segBtn("after", "改后")}</div><button type="button" class="rm-act-btn" data-rm-act="openSummary">改动清单（${cnt}）</button></div>`;
      const impactHtml = isDrawing
        ? `<div class="rm-prev-impact">作者说明：${esc(ctx.drawingOnly || ctx.why || "只改画法，方法不变")}（不记研究尝试，原数值保留）</div>${formatOrphanedHtml(ctx.orphanedNumbers)}`
        : `<div class="rm-prev-impact">${formatImpactSummaryLine(ctx)}</div>`;

      let actsHtml = "";
      if (ctx.source === "proposal") {
        if (isPhone || readOnly) {
          actsHtml = `<div class="rm-prev-acts"><span class="rm-prev-note">在电脑上或主对话里确认</span>${ctx.stale && ctx.conflicts.length ? `<span class="rm-prev-err">冲突：${esc(ctx.conflicts.join("、"))}</span>` : ""}</div>`;
        } else if (state.rejecting) {
          actsHtml = `<div class="rm-prev-acts"><input type="text" class="rm-rej-input" id="rm-rej-reason" placeholder="不采用的原因（选填）"/><button type="button" class="rm-btn-rej" data-rm-act="confirmReject"${mapAttr}>确认不采用</button><button type="button" class="rm-btn-sec" data-rm-act="cancelReject">取消</button><span class="rm-prev-err" id="rm-prev-err"></span></div>`;
        } else {
          actsHtml = `<div class="rm-prev-acts"><button type="button" class="rm-btn-acc" data-rm-act="acceptProposal"${mapAttr}${ctx.stale ? ` disabled title="提议已过时，冲突项：${esc(ctx.conflicts.join("、"))}"` : ""}>采用</button><button type="button" class="rm-btn-rej" data-rm-act="startReject">不采用</button>${ctx.stale ? `<span class="rm-prev-err">已过时，冲突项：${esc(ctx.conflicts.join("、"))}</span>` : ""}<span class="rm-prev-err" id="rm-prev-err"></span></div>`;
        }
      }
      return `<div class="rm-prev-bar"><div class="rm-prev-top">${leftHtml}${controlsHtml}</div>${impactHtml}${actsHtml}</div>`;
    }

    function buildFooterHtml(map, idx) {
      const ts = idx.timeSummary, parts = ["方框是物理量，箭头是计算，越粗越耗时。"];
      if (map.footer_note) parts.push(expandPlaceholders(map.footer_note, map));
      else if ((map.quantities || []).some((q) => q.error || q.error_note)) parts.push("橙色方框是引入近似的地方。");
      if ((map.routes || []).some((r) => r.state === "待裁决")) parts.push("橙色问号是等你裁决的路线。");
      if ((map.routes || []).some((r) => (r.results || []).some((n) => { const rn = resolveNumberRef(map, n); return rn && rn.approx; }))) {
        parts.push("带 ≈ 的数取自其他例子，只能粗略比较。");
      }
      const gap = ts.gap || 0;
      if (Math.abs(gap) >= 0.005) {
        const gs = `${Math.abs(gap).toFixed(2)} ${ts.unit}`;
        parts.push(gap > 0 ? `另有约 ${gs} 的${expandPlaceholders(map.unaccounted_note || "未计入开销", map)}没有画出。` : `各步耗时之和比总耗时多出约 ${gs}。`);
      }
      const caseTxt = expandPlaceholders(map.case || "", map);
      return `<p class="rm-cond rm-foot">${renderMathHtml(parts.join(""))}${caseTxt ? `<br>${renderMathHtml(caseTxt)}` : ""}</p>`;
    }

    function buildFixedBarHtml(map) {
      const fixed = Array.isArray(map.fixed) ? map.fixed : [];
      if (!fixed.length && !state.editingFixed) return "";
      if (state.editingFixed && !readOnly) {
        return `<div class="rm-fixed-bar rm-fixed-editor"><div class="rm-fixed-head"><span>用户固定前提（每行一条，最多 12 条）</span></div><textarea id="rm-fixed-ta" placeholder="输入不可更改的前提或约束…">${esc(fixed.join("\n"))}</textarea><div class="rm-fixed-editor-acts"><button type="button" class="rm-btn-pri" data-rm-act="saveFixed" data-rm-map-id="${esc(currentMapId())}">保存</button><button type="button" class="rm-btn-sec" data-rm-act="cancelFixed">取消</button><span class="rm-fixed-err" id="rm-fixed-err"></span></div></div>`;
      }
      return `<div class="rm-fixed-bar"><div class="rm-fixed-head"><span>用户已固定</span>${!readOnly ? '<button type="button" class="rm-act-btn" data-rm-act="editFixed">编辑</button>' : ""}</div><ul class="rm-fixed-list">${fixed.map((l) => `<li>${renderMathHtml(l)}</li>`).join("")}</ul></div>`;
    }

    function applySelectionClasses() {
      const svg = colEl.querySelector(".rm-svg"), map = currentMap(), idx = state.depIdx;
      if (!svg || !map || !idx) return;
      const cur = state.curId;
      svg.classList.toggle("sel", Boolean(cur));
      const els = svg.querySelectorAll("[data-id],[data-e],[data-far-tgt]");
      els.forEach((el) => el.classList.remove("on", "off", "hit2", "gone", "rm-far-hit"));
      if (!cur) return;

      const route = idx.routeById[cur], imp = route ? null : computeImpact(map, cur, idx);
      const skSet = route ? new Set(route.replaces_quantities || []) : null;
      const rcSet = route ? new Set(route.replaces_computations || []) : null;
      const chgSet = route ? new Set(route.changes || []) : null;
      const curComp = idx.compById[cur];
      const farSrcOfCur = new Set();
      if (!route && state.layout && state.layout.farInputsByTarget) {
        const curTargets = curComp ? Object.keys(curComp.outputs || {}) : [cur];
        curTargets.forEach((tid) => (state.layout.farInputsByTarget[tid] || []).forEach((sid) => farSrcOfCur.add(sid)));
      }

      els.forEach((el) => {
        const farTgt = el.getAttribute("data-far-tgt");
        if (farTgt !== null) {
          const tgts = farTgt.split(",").filter(Boolean);
          const srcs = (el.getAttribute("data-far-src") || "").split(",").filter(Boolean);
          const curTargets = curComp ? Object.keys(curComp.outputs || {}) : [cur];
          const hit = !route && (
            srcs.includes(cur)
            || tgts.some((t) => curTargets.includes(t))
            || (imp && tgts.some((t) => imp.q.has(t)) && srcs.some((s) => imp.q.has(s) || s === cur))
          );
          el.classList.add(hit ? "rm-far-hit" : "off");
          return;
        }
        const id = el.getAttribute("data-id"), edge = el.getAttribute("data-e");
        if (id === cur) { el.classList.add("on"); return; }
        if (route) {
          if (id) {
            if (idx.routeById[id]) el.classList.add("off");
            else if (skSet.has(id) || rcSet.has(id)) el.classList.add("gone");
            else if (id === route.rejoins || chgSet.has(id)) el.classList.add("hit2");
          } else if (edge) {
            const rg = (el.getAttribute("data-rg") || "").split(",").filter(Boolean);
            if (edge === cur || rg.includes(cur) || edge === `miss:${cur}`) return;
            if (idx.routeById[edge] || edge.startsWith("miss:")) el.classList.add("off");
            else { const [a, b] = edge.split(">"); if (skSet.has(a) || skSet.has(b)) el.classList.add("off"); }
          }
          return;
        }
        if (id) el.classList.add(!idx.routeById[id] && (imp.q.has(id) || imp.ops.has(id) || farSrcOfCur.has(id)) ? "hit2" : "off");
        else if (edge) {
          if (idx.routeById[edge] || edge.startsWith("miss:")) { el.classList.add("off"); return; }
          const [a, b] = edge.split(">");
          const grpTargets = (el.getAttribute("data-e-grp") || "").split(",").filter(Boolean);
          const allTgts = grpTargets.length ? grpTargets : (b ? [b] : []);
          const keep = allTgts.some((t) => imp.q.has(t) && (imp.q.has(a) || a === cur))
            || (curComp && curComp.outputs && allTgts.some((t) => curComp.outputs[t]))
            || (curComp && Array.isArray(curComp.on_edge) && curComp.on_edge[0] === a && curComp.on_edge[1] === b);
          if (!keep) el.classList.add("off");
        }
      });
    }

    function updateCheckDotsInPlace(map) {
      const svg = colEl.querySelector(".rm-svg"), idx = state.depIdx;
      if (!svg || !idx) return;
      const dots = resolveActiveDiff() ? {} : computeItemCheckDots(map, idx, currentChecks());
      svg.querySelectorAll("[data-chk-dot]").forEach((el) => {
        const id = el.getAttribute("data-chk-dot") || "";
        const tip = dots[id] || "";
        el.classList.toggle("on", Boolean(tip));
        const prevTitle = el.querySelector("title");
        if (tip) {
          if (prevTitle) prevTitle.textContent = tip;
          else { const t = document.createElementNS("http://www.w3.org/2000/svg", "title"); t.textContent = tip; el.appendChild(t); }
        } else if (prevTitle) prevTitle.remove();
      });
    }

    function updateInPlaceNumbers(map) {
      const svg = colEl.querySelector(".rm-svg"), idx = state.depIdx;
      if (!svg || !idx) return;
      if (!(state.activeOverlay && state.activeOverlay.active)) {
        const totalSecRef = idx.timeSummary.totalSec || idx.timeSummary.stepsSumSec || 0;
        const preSuf = (cond) => (cond ? "（改前）" : "");
        const fBase = (state.layout && state.layout.fontPx) || 16;
        const setSvgMath = (el, txt, fpx, resetEnd) => {
          if (!txt.includes("_") && !txt.includes("^")) el.textContent = txt;
          else el.innerHTML = renderMathSvg(txt, fpx, Boolean(resetEnd));
        };
        (map.computations || []).forEach((c) => {
          const g = svg.querySelector(`.pr[data-id="${c.id}"] .tm`);
          const tPre = Boolean(preInfoOfRef(map, c.time));
          if (g && c.time) {
            const tmSuf = g.getAttribute("data-tm-suffix") || "";
            setSvgMath(g, fmtMeasuredNumber(c.time, map) + (tPre ? " 改前" : "") + tmSuf, fBase, Boolean(svg.querySelector(`.pr[data-id="${c.id}"] .er:not(.rm-incl)`)));
            g.classList.toggle("rm-prechg", tPre);
          }
          const er = svg.querySelector(`.pr[data-id="${c.id}"] .er:not(.rm-incl)`);
          if (er) {
            const shInfo = computeStepShare(map, c, idx);
            const pPre = Boolean(preInfoOfRef(map, c.share) || (tPre && !shInfo.shareNum));
            if (shInfo.pctText) er.textContent = shInfo.pctText;
            er.classList.toggle("rm-prechg", pPre);
          }
        });
        (map.stages || []).forEach((s) => {
          const el = svg.querySelector(`[data-st-tm="${s.id}"]`), stInfo = idx.timeSummary.stages[s.id];
          const sPre = Boolean(preInfoOfRef(map, s.time));
          if (el && stInfo && stInfo.display) {
            el.textContent = stInfo.display + preSuf(sPre);
            el.classList.toggle("rm-prechg", sPre);
          }
        });
        (map.quantities || []).forEach((q) => {
          if (q.role === "result" && Array.isArray(q.result_metrics)) {
            q.result_metrics.forEach((rm, mi) => {
              const el = svg.querySelector(`.nd[data-id="${q.id}"] [data-res-m="${mi}"]`);
              const rPre = Boolean(preInfoOfRef(map, rm));
              if (el) {
                const pref = el.getAttribute("data-res-prefix") || "";
                setSvgMath(el, pref + fmtMeasuredNumber(rm, map) + preSuf(rPre), fBase, false);
                el.classList.toggle("rm-prechg", rPre);
              }
            });
          }
          if (q.error_note && q.error_note.text) {
            const enEl = svg.querySelector(`[data-err-q="${q.id}"]`);
            const ePre = Boolean(preInfoOfRef(map, q.error_note.metric) || preInfoOfExpr(map, q.error_note.text));
            if (enEl) { setSvgMath(enEl, expandPlaceholders(q.error_note.text, map) + preSuf(ePre), fBase * 0.86, false); enEl.classList.toggle("rm-prechg", ePre); }
          }
        });
        const mapHasHints = (map.quantities || []).some((q) => q && q.hint && typeof q.hint.col === "number");
        const rwCur = state.layout && state.layout.compact ? 612 : 316;
        (map.routes || []).forEach((rt) => {
          const rvs = svg.querySelectorAll(`[data-rt-v="${rt.id}"]`);
          if (rvs.length && Array.isArray(rt.results)) {
            const rv = formatRouteResultParts(rt, map, mapHasHints, null);
            const lines = rvs.length > 1 ? packResultLines(rv.parts, rwCur - 28, fBase * 0.92) : [rv.text];
            rvs.forEach((el, vi) => {
              setSvgMath(el, lines[vi] || "", fBase * 0.92, false);
              el.classList.toggle("rm-prechg", rv.pre);
            });
          }
        });
      }
      updateCheckDotsInPlace(map);
      const foot = colEl.querySelector(".rm-foot");
      if (foot) { const t = document.createElement("div"); t.innerHTML = buildFooterHtml(map, idx); if (t.firstChild) foot.replaceWith(t.firstChild); }
    }

    function renderGraphIfNeeded(compact, phoneSmall) {
      const baseMap = officialMap();
      const dctx = resolveActiveDiff();
      const switcherHtml = buildMapSwitcherHtml();
      if (!baseMap && !(dctx && dctx.isFirstMap && dctx.afterMap)) {
        const msg = state.payload && state.payload.error ? state.payload.message || "加载决策图失败。" : "此卡片暂无决策图。";
        colEl.innerHTML = `${switcherHtml}<div class="rm-empty">${backBtn()}<div class="rm-empty-title">${esc(msg)}</div></div>`;
        return;
      }
      if (baseMap && baseMap.schema_version && baseMap.schema_version !== 3) {
        colEl.innerHTML = `${switcherHtml}<div class="rm-empty">${backBtn()}<div class="rm-empty-title">当前保存的是旧版决策图，请重新导入新版决策图。</div></div>`;
        return;
      }
      let map = baseMap || dctx.afterMap, overlay = null, diffSig = "";
      if (dctx && dctx.isFirstMap) {
        map = dctx.afterMap;
        diffSig = `first:${dctx.propId}:${state.rejecting ? 1 : 0}`;
      } else if (dctx) {
        if (state.viewPos === "now") {
          map = dctx.beforeMap;
          diffSig = `${dctx.source}:${dctx.propId || dctx.toRev}:now:${state.rejecting ? 1 : 0}`;
        } else if (state.viewPos === "after") {
          map = dctx.afterMap;
          diffSig = `${dctx.source}:${dctx.propId || dctx.toRev}:after:${state.rejecting ? 1 : 0}`;
        } else {
          const merged = buildMergedPreviewMap(dctx.beforeMap, dctx.afterMap, dctx.diff);
          map = merged.map; overlay = merged.overlay; overlay.isProposal = dctx.source === "proposal";
          diffSig = `${dctx.source}:${dctx.propId || dctx.toRev}:prev:${Object.entries(overlay.kindById).map(([k, v]) => `${k}=${v}`).sort().join(",")}:${state.rejecting ? 1 : 0}:${phoneSmall ? "S" : "L"}`;
        }
      }
      state.activeMap = map; state.activeOverlay = overlay;
      state.depIdx = buildDepIndex(map);
      const pendingByItem = dctx ? {} : currentPendingByItem();
      const pendingIds = Object.keys(pendingByItem).filter((k) => Array.isArray(pendingByItem[k]) && pendingByItem[k].length > 0);
      const hasLastBtn = (!dctx || (dctx.source === "proposal" && !dctx.isFirstMap)) && Boolean(state.payload && state.payload.last_change);
      const mapsSig = cardMaps().length >= 2
        ? `|maps:${currentMapId()}:${state.pendingMapId ?? ""}:${cardMaps().map((m) => `${m.id}:${m.name}:${m.waiting}`).join(",")}`
        : "";
      const newSig = computeTopologySignature(map, compact, pendingIds, diffSig + (hasLastBtn ? ":LC" : "") + mapsSig);
      if (newSig === state.topoSig && state.layout) {
        const svg0 = colEl.querySelector(".rm-svg");
        if (svg0) svg0.classList.toggle("rm-cp-sm", Boolean(phoneSmall));
        updateInPlaceNumbers(map);
        return;
      }
      state.topoSig = newSig; state.compactMode = compact; state.phoneSmall = phoneSmall;
      state.layout = computeVerticalLayout(map, { compact, phoneSmall, pendingIds, diffOverlay: overlay }); state.layoutRuns++;
      const checkDots = dctx ? {} : computeItemCheckDots(map, state.depIdx, currentChecks());
      colEl.className = `rm-col${compact ? " rm-cpw" : ""}`;
      const actBtns = [];
      if (hasLastBtn) actBtns.push('<button type="button" class="rm-act-btn" data-rm-act="openHistory">上次改动</button>');
      if (!dctx && baseMap && !readOnly && !isPhone && !(Array.isArray(baseMap.fixed) && baseMap.fixed.length)) actBtns.push('<button type="button" class="rm-act-btn" data-rm-act="editFixed">固定前提</button>');
      const headActs = actBtns.length ? `<div class="rm-head-acts">${actBtns.join("")}</div>` : "";
      const prevBar = dctx ? buildPreviewBarHtml(dctx) : "";
      const fixedBar = baseMap ? buildFixedBarHtml(baseMap) : "";
      colEl.innerHTML = `${switcherHtml}<div class="rm-head"><div class="rm-head-left">${backBtn("←")}<h1 class="rm-title">${renderMathHtml(expandPlaceholders(map.title || state.payload.card_name || "决策图", map))}</h1></div>${headActs}</div>${prevBar}${fixedBar}${renderGraphSvg(map, state.layout, { checkDots, diffOverlay: overlay })}${buildFooterHtml(map, state.depIdx)}`;
    }

    function fit() {
      const w = appEl.clientWidth || window.innerWidth || 1000, h = appEl.clientHeight || window.innerHeight || 800;
      const landscape = !isPhone && w > h, opened = state.paneMode !== "closed";
      appEl.classList.toggle("rm-pt", !landscape); appEl.classList.toggle("rm-open", opened);
      let mapW = w;
      if (opened) {
        if (landscape) {
          const p = Math.round(Math.min(w / 2, Math.max(w / 3, w - 1080)));
          paneEl.style.width = `${p}px`; paneEl.style.height = "auto"; mapW = w - p;
        } else {
          paneEl.style.width = "100%"; paneEl.style.height = "auto"; paneEl.style.maxHeight = "none";
          paneEl.style.height = `${Math.round(Math.min(h / 2, Math.max(h / 3, paneEl.scrollHeight || Math.round(h * 0.42))))}px`;
        }
      } else { paneEl.style.width = ""; paneEl.style.height = ""; }
      paneEl.classList.toggle("rm-wide", paneEl.clientWidth >= 760);
      const compact = isPhone || mapW < 760;
      try {
        renderGraphIfNeeded(compact, compact && mapW <= 480);
      } catch (err) {
        // Never leave an empty page: say so and keep the way to the other maps.
        console.error("route map drawing failed", err);
        state.topoSig = ""; state.layout = null;
        colEl.innerHTML = `${buildMapSwitcherHtml()}<div class="rm-empty">${backBtn()}<div class="rm-empty-title">这张决策图没能画出来：${esc(err && err.message ? err.message : String(err))}</div></div>`;
      }
      applySelectionClasses();
    }

    function loadPaneFigures() {
      const localUris = (state.payload && state.payload.figure_uris) || {};
      paneEl.querySelectorAll("figure[data-rm-fig]").forEach((figEl) => {
        const fid = figEl.getAttribute("data-rm-fig"), sha = figEl.getAttribute("data-rm-sha") || "";
        if (!fid || figEl.querySelector("img")) return;
        const setImg = (src) => {
          const cap = figEl.querySelector("figcaption"), img = document.createElement("img");
          img.src = src; img.alt = cap ? cap.textContent : fid;
          const ld = figEl.querySelector(".rm-fig-loading");
          if (ld) ld.replaceWith(img); else figEl.insertBefore(img, figEl.firstChild);
        };
        const cached = localUris[fid] || state.figureCache[`${currentMapId()}:${fid}:${sha}`];
        if (cached) { setImg(cached); return; }
        if (typeof options.onFetchFigure === "function") {
          const fetchMapId = currentMapId();
          Promise.resolve(options.onFetchFigure(fid, sha, fetchMapId)).then((url) => {
            if (currentMapId() !== fetchMapId) return;
            if (!url) { const ld = figEl.querySelector(".rm-fig-loading"); if (ld) ld.textContent = "图片暂不可用（离线未缓存）"; return; }
            state.figureCache[`${fetchMapId}:${fid}:${sha}`] = url;
            if (paneEl.contains(figEl)) setImg(url);
          });
        }
      });
    }

    function renderEffectHtml(map, id, idx, pd) {
      const r = idx.routeById[id];
      if (r) {
        const rows = [];
        if (r.change_note || (r.changes && r.changes.length)) rows.push(["改动", renderMathHtml(expandPlaceholders(r.change_note || r.changes.map((q) => idx.qtyById[q].name).join("、"), map))]);
        if (r.remove_note) rows.push(["去掉", renderMathHtml(expandPlaceholders(r.remove_note, map))]);
        else if (r.replaces_computations && r.replaces_computations.length) rows.push(["换掉", renderMathHtml(r.replaces_computations.map((c) => idx.compById[c].name).join("、"))]);
        if (r.rejoins && idx.qtyById[r.rejoins]) rows.push(["接回", renderMathHtml(idx.qtyById[r.rejoins].name)]);
        if (r.missing && r.missing.text) rows.push(["还缺", `<span class="rm-badt">${renderMathHtml(expandPlaceholders(r.missing.text, map))}</span>`]);
        return rows.length ? `<div class="rm-im"><dl>${rows.map(([k, v]) => `<dt class="rm-k">${k}</dt><dd>${v}</dd>`).join("")}</dl></div>` : "";
      }
      if ((idx.qtyById[id] && idx.qtyById[id].role === "result") || !pd.method) return "";
      const imp = computeImpact(map, id, idx);
      if (!imp.timedOps.length) return "";
      const redo = imp.timedOps.map((o) => idx.compById[o].name).join("、"), keep = imp.keepOps.map((o) => idx.compById[o].name).join("、");
      let timeSummaryLine = "";
      if (idx.timeSummary.shareScope === "phase") {
        const byPhase = formatImpactByPhase(map, imp, idx, "impact");
        const impStages = [...new Set(imp.timedOps.map((o) => {
          const c = idx.compById[o];
          return (c && c.stage) || Object.keys((c && c.outputs) || {}).map((k) => idx.qtyById[k] && idx.qtyById[k].stage).find(Boolean) || "";
        }).filter(Boolean))];
        const singleStInfo = impStages.length === 1 ? idx.timeSummary.stages[impStages[0]] : null;
        const singleStObj = impStages.length === 1 ? (map.stages || []).find((s) => s.id === impStages[0]) : null;
        const stTotStr = singleStInfo && singleStInfo.display && singleStObj ? `，「${singleStObj.name}」共 ${singleStInfo.display}` : "（各阶段频次不同，不跨阶段加总）";
        timeSummaryLine = `这些步骤要重算（<b>${esc(byPhase)}</b>${esc(stTotStr)}）：`;
      } else {
        const ttObj = resolveNumberRef(map, map.total_time);
        const ttPre = Boolean(preInfoOfRef(map, map.total_time));
        const totalStr = (ttObj ? fmtMeasuredNumber(ttObj) : fmtSec(idx.timeSummary.totalSec, idx.timeSummary.unit, "impact")) + (ttPre ? "（改前）" : "");
        timeSummaryLine = `这些步骤要重算，按整步算 <b>${esc(fmtSec(imp.tSec, imp.unit, "impact"))}</b>，现在总共 ${esc(totalStr)}：`;
      }
      return `<div class="rm-im"><h3>改这里会牵动什么</h3><p>${timeSummaryLine}<br>${renderMathHtml(redo)}</p>${keep ? `<p class="rm-k">不用动：${renderMathHtml(keep)}</p>` : ""}<button type="button" class="rm-cp-btn" id="rm-cp-btn">复制成修改方案</button></div>`;
    }

    function renderPendingHtml(id) {
      const pend = currentPendingByItem()[id];
      if (!Array.isArray(pend) || !pend.length) return "";
      const rows = pend.map((p) => {
        const resPath = p.result_path || "";
        const resLabel = resPath ? basenameOfPath(resPath) : "结果文件";
        const locHtml = resPath
          ? (!isPhone && typeof options.onOpenLink === "function"
              ? `<button type="button" class="rm-src-link" data-rm-open-path="${esc(resPath)}" title="${esc(resPath)}">${esc(resLabel)}</button>`
              : `<span>${esc(resPath)}</span>`)
          : "";
        const changed = Array.isArray(p.changed_items_since_dispatch)
          ? p.changed_items_since_dispatch.includes(id)
          : Boolean(p.item_changed_since_dispatch);
        return `<div class="rm-pend-item"><b>${esc(p.title || "已完成实验")}</b><p class="rm-cond">${esc(p.date || "")}${locHtml ? ` · 结果位置：${locHtml}` : ""}</p>${changed ? '<p class="rm-pend-chg">派发后该条目已更新，请对照确认</p>' : ""}</div>`;
      });
      return `<div class="rm-pend-box"><div class="rm-pend-head">有新结果待确认</div>${rows.join("")}</div>`;
    }

    function renderAttemptsHtml(map, id) {
      const allAtts = Array.isArray(map.attempts) ? map.attempts : [];
      const mine = allAtts.filter((a) => a && ((Array.isArray(a.items) && a.items.includes(id)) || a.route_id === id));
      if (!mine.length) return "";
      const byId = Object.fromEntries(allAtts.filter((a) => a && a.id).map((a) => [a.id, a]));
      const supersededBy = {};
      allAtts.forEach((a) => { if (a && a.supersedes) supersededBy[a.supersedes] = a; });

      const renderOne = (a) => {
        const mk = VERDICT_MARKS[a.verdict] || "·", tone = VERDICT_TONE[a.verdict] || "";
        const newer = supersededBy[a.id] || null, older = a.supersedes ? byId[a.supersedes] : null;
        const ev = a.evidence;
        let evHtml = "";
        if (typeof ev === "string" && ev.trim()) evHtml = esc(ev.trim());
        else if (ev && typeof ev === "object" && ev.path) {
          const evDisp = [basenameOfPath(ev.path), ev.ref || ev.label].filter(Boolean).join(" · ");
          evHtml = !isPhone && typeof options.onOpenLink === "function"
            ? `<button type="button" class="rm-src-link" data-rm-open-path="${esc(ev.path)}" title="${esc(ev.path)}">${esc(evDisp)}</button>`
            : esc(evDisp);
        }
        const supLines = [];
        if (older) supLines.push(`<p class="rm-att-sup">更新了更早结论（${esc(older.date)}「${renderMathHtml(older.tried)}」，原为${esc(older.verdict)}：${renderMathHtml(expandPlaceholders(older.reason, map))}）</p>`);
        if (newer) supLines.push(`<p class="rm-att-sup">已被后续记录更新（${esc(newer.date)}「${renderMathHtml(newer.tried)}」，现为${esc(newer.verdict)}）</p>`);
        return `<details class="rm-att${newer ? " rm-att-old" : ""}"><summary><span class="rm-att-mk ${tone}">${esc(mk)}</span><span class="rm-att-main"><span class="rm-att-top"><b>${renderMathHtml(expandPlaceholders(a.tried, map))}</b><span class="rm-att-date">${esc(a.date || "")}</span>${newer ? '<span class="rm-att-tag">已有新结论</span>' : ""}</span><span class="rm-att-res">${renderMathHtml(expandPlaceholders(a.result, map))}</span><span class="rm-cond">${renderMathHtml(expandPlaceholders(a.conditions, map))}</span></span></summary><div class="rm-att-body"><dl><dt>结论</dt><dd>${esc(a.verdict)} — ${renderMathHtml(expandPlaceholders(a.reason, map))}</dd><dt>对照</dt><dd>${renderMathHtml(expandPlaceholders(a.baseline, map))}</dd><dt>起因</dt><dd>${renderMathHtml(expandPlaceholders(a.why, map))}</dd>${evHtml ? `<dt>依据</dt><dd>${evHtml}</dd>` : ""}</dl>${supLines.join("")}</div></details>`;
      };

      const ordered = mine.slice().reverse();
      const head = ordered.slice(0, 3).map(renderOne).join("");
      const rest = ordered.slice(3);
      const more = rest.length
        ? `<details class="rm-att-more"><summary>更早的 ${rest.length} 条记录</summary>${rest.map(renderOne).join("")}</details>`
        : "";
      return `<h3>试过的方案</h3><div class="rm-atts">${head}${more}</div>`;
    }

    function renderOpenQuestionsHtml(map, pd) {
      const oqs = pd && pd.item && Array.isArray(pd.item.open_questions) ? pd.item.open_questions : [];
      if (!oqs.length) return "";
      return `<h3>尚未解决</h3><ul class="rm-oq">${oqs.map((q) => `<li>${renderInlineMd(expandPlaceholders(q, map))}</li>`).join("")}</ul>`;
    }

    function renderSourcesHtml(sources) {
      if (!sources || !sources.length) return "";
      const hasProb = sources.some((s) => s.checkStatus && s.checkStatus !== "ok");
      const items = sources.map((s) => {
        const fname = s.path ? basenameOfPath(s.path) : "";
        const base = [fname, s.field].filter(Boolean).join(" · ");
        const link = s.path && !isPhone && typeof options.onOpenLink === "function"
          ? `<button type="button" class="rm-src-link" data-rm-open-path="${esc(s.path)}" title="${esc(s.path)}">${esc(base || fname)}</button>`
          : `<span>${esc(base)}</span>`;
        const meta = [s.label, s.condition, s.date].filter(Boolean).join(" · ");
        const flag = s.checkStatus && s.checkStatus !== "ok"
          ? `<span class="rm-src-stale${s.checkStatus === "hand_checked" ? " rm-src-manual" : ""}" title="${esc(s.checkMessage || "")}">${esc(s.checkLabel || s.checkStatus)}</span>`
          : "";
        return `<li>${meta ? `${esc(meta)} — ` : ""}${link}${flag}</li>`;
      });
      return `<details class="rm-sources"><summary>出处（${sources.length}）${hasProb ? '<span class="rm-src-stale">需核对</span>' : ""}</summary><ul>${items.join("")}</ul></details>`;
    }

    function copyText(text) {
      const fb = () => {
        if (typeof options.onCopyFallback === "function") { options.onCopyFallback(text); return; }
        const ta = document.createElement("textarea"); ta.value = text; ta.style.cssText = "position:fixed;opacity:0";
        document.body.appendChild(ta); ta.focus(); ta.select(); try { document.execCommand("copy"); } catch {} ta.remove();
      };
      return navigator.clipboard && typeof navigator.clipboard.writeText === "function" ? navigator.clipboard.writeText(text).catch(fb) : Promise.resolve(fb());
    }

    function renderRejectedHtml(id) {
      const list = currentRejectedByItem()[id];
      if (!Array.isArray(list) || !list.length) return "";
      const cards = list.slice(0, 4).map((r) => `<div class="rm-rej-card"><b>× ${esc(r.title || "未采用提议")}</b><span class="rm-att-date" style="margin-left:6px">${esc((r.rejected_at || "").slice(0, 10))}</span><p class="rm-cond">原因：${esc(r.reason || "未记录")}</p></div>`);
      return `<h3>未采用的提议</h3>${cards.join("")}`;
    }

    function nameOfInDiff(id, ctx) {
      const look = (m) => {
        if (!m) return null;
        for (const sec of ["quantities", "computations", "routes", "stages"]) {
          const hit = (m[sec] || []).find((x) => x && x.id === id);
          if (hit) return hit.name || id;
        }
        return null;
      };
      return look(ctx.afterMap) || look(ctx.beforeMap) || id;
    }

    function showChangeSummary() {
      const ctx = resolveActiveDiff();
      if (!ctx) return;
      const wasOpen = state.paneMode !== "closed";
      state.curId = null; state.paneMode = "summary";
      const items = (ctx.diff && ctx.diff.items) || [];
      const metaBits = [ctx.savedAt ? ctx.savedAt.slice(0, 10) : "", ctx.actor || ""].filter(Boolean).join(" · ");
      const sumTitle = ctx.source === "proposal" ? ctx.title : (ctx.title && ctx.title !== "上次改动" ? `上次改动：${ctx.title}` : `上次改动${ctx.savedAt ? `（${ctx.savedAt.slice(0, 10)}）` : ""}`);
      let body = `<button type="button" class="rm-pane-close" id="rm-pane-close" aria-label="关闭">×</button><div class="rm-in2"><h2>${renderMathHtml(sumTitle)}</h2>`;
      if (ctx.why && ctx.why !== ctx.title) body += `<p class="rm-now">${renderMathHtml(ctx.why)}</p>`;
      if (metaBits) body += `<p class="rm-cond">${esc(metaBits)}</p>`;
      if (ctx.proposalKind === "drawing_correction") {
        body += formatOrphanedHtml(ctx.orphanedNumbers);
      } else {
        body += `<p class="rm-prev-impact" style="margin:6px 0 8px">${formatImpactSummaryLine(ctx)}</p>`;
      }
      if (ctx.stale && ctx.conflicts.length) body += `<p class="rm-prev-err">已过时：当前正式决策图在 ${esc(ctx.conflicts.join("、"))} 上已有新改动。</p>`;

      let hasGroup = false;
      DIFF_KINDS.forEach(({ key, label }) => {
        const grp = items.filter((it) => it.kind === key);
        if (!grp.length) return;
        hasGroup = true;
        body += `<h3><span class="rm-d-badge ${key}">${label}</span>${grp.length} 项</h3><div class="rm-diff-list">`;
        grp.forEach((it) => {
          const secTag = it.section === "computation" ? "（计算步）" : it.section === "route" ? "（路线）" : "";
          const rsn = it.reason ? `<span class="rm-cond">原因：${renderMathHtml(it.reason)}</span>` : "";
          let subTxt = "";
          if (it.old_method && it.new_method && it.old_method !== it.new_method) subTxt = `${it.old_method} → ${it.new_method}`;
          else if (it.new_method && key === "added") subTxt = it.new_method;
          else {
            const chFig = (it.figures || []).find((f) => f && f.changed && f.old && f.new && f.old !== f.new);
            if (chFig) subTxt = `${chFig.label}：${chFig.old} → ${chFig.new}`;
            else if ((it.edges_added && it.edges_added.length) || (it.edges_removed && it.edges_removed.length)) subTxt = "输入或输出连线调整";
            else if (it.section === "route" && key === "modified") subTxt = "关联条目列表同步更新";
          }
          const sub = subTxt ? `<span class="rm-cond">${renderMathHtml(subTxt)}</span>` : "";
          body += `<button type="button" class="rm-diff-row" data-rm-locate="${esc(it.id)}"><b>${renderMathHtml(it.name || it.old_name || it.id)}${secTag ? `<span class="rm-att-date" style="margin-left:5px;font-weight:400">${secTag}</span>` : ""}</b>${sub}${rsn}</button>`;
        });
        body += "</div>";
      });
      if (!hasGroup) body += '<p class="rm-cond">仅文字、数值或附加信息更新，无结构改动。</p>';
      const ea = (ctx.diff && ctx.diff.edges_added) || [], er = (ctx.diff && ctx.diff.edges_removed) || [];
      if (ea.length || er.length) {
        body += "<h3>连线变化</h3><ul>";
        er.forEach(([u, v]) => { body += `<li class="rm-diff-old">移除：${renderMathHtml(nameOfInDiff(u, ctx))} → ${renderMathHtml(nameOfInDiff(v, ctx))}</li>`; });
        ea.forEach(([u, v]) => { body += `<li>新增：${renderMathHtml(nameOfInDiff(u, ctx))} → ${renderMathHtml(nameOfInDiff(v, ctx))}</li>`; });
        body += "</ul>";
      }
      body += "</div>";
      paneEl.innerHTML = body;
      paneEl.scrollTop = 0;
      const closeBtn = paneEl.querySelector("#rm-pane-close"); if (closeBtn) closeBtn.addEventListener("click", () => hidePane());
      fit();
      if (!wasOpen && typeof options.onPaneChange === "function") options.onPaneChange(true);
    }

    function renderDiffItemHeaderHtml(dItem, ctx) {
      const lbl = DIFF_LABEL[dItem.kind] || dItem.kind;
      let html = `<button type="button" class="rm-diff-back" data-rm-act="openSummary">← 全部改动清单</button>`;
      html += `<h2><span class="rm-d-badge ${esc(dItem.kind)}">${esc(lbl)}</span>${renderMathHtml(dItem.name || dItem.old_name || dItem.id)}</h2>`;
      if (dItem.reason) html += `<p class="rm-now">原因：${renderMathHtml(dItem.reason)}</p>`;
      if (dItem.old_method || dItem.new_method) {
        html += '<div class="rm-diff-cmp">';
        if (dItem.kind === "added") html += `<div class="rm-diff-new">引入做法：${renderMathHtml(dItem.new_method)}</div>`;
        else if (dItem.kind === "removed" || dItem.kind === "abandoned") html += `<div class="rm-diff-old">原做法：${renderMathHtml(dItem.old_method)}</div>`;
        else if (dItem.old_method !== dItem.new_method) {
          if (dItem.old_method) html += `<div class="rm-diff-old">改前：${renderMathHtml(dItem.old_method)}</div>`;
          if (dItem.new_method) html += `<div class="rm-diff-new">改后：${renderMathHtml(dItem.new_method)}</div>`;
        } else html += `<div class="rm-diff-new">当前做法：${renderMathHtml(dItem.new_method)}</div>`;
        html += "</div>";
      }
      const visibleFigs = Array.isArray(dItem.figures) ? dItem.figures.filter((f) => f && (f.changed || f.expected) && (f.old || "") !== (f.new || "")) : [];
      if (visibleFigs.length) {
        const rows = visibleFigs.map((f) => `<tr class="${f.changed ? "hot" : ""}"><td>${renderMathHtml(f.label)}</td><td>${renderMathHtml(f.old || "—")}</td><td>${renderMathHtml(f.new || "—")}</td></tr>`).join("");
        html += `<h3>数值对照</h3><table><thead><tr><th>指标</th><th>改前</th><th>改后</th></tr></thead><tbody>${rows}</tbody></table>`;
      }
      const ea = dItem.edges_added || [], er = dItem.edges_removed || [];
      if (ea.length || er.length) {
        html += "<h3>连线变化</h3><ul>";
        er.forEach(([u, v]) => { html += `<li class="rm-diff-old">移除：${renderMathHtml(nameOfInDiff(u, ctx))} → ${renderMathHtml(nameOfInDiff(v, ctx))}</li>`; });
        ea.forEach(([u, v]) => { html += `<li>新增：${renderMathHtml(nameOfInDiff(u, ctx))} → ${renderMathHtml(nameOfInDiff(v, ctx))}</li>`; });
        html += "</ul>";
      }
      if (Array.isArray(dItem.evidence) && dItem.evidence.length) {
        html += `<h3>依据与出处</h3><ul>${dItem.evidence.map((e) => `<li>${esc(e)}</li>`).join("")}</ul>`;
      }
      return html;
    }

    function showItem(id) {
      const map = currentMap(), idx = state.depIdx;
      if (!map || !idx) return;
      const pd = resolvePaneData(map, id, idx);
      if (!pd) return;
      const wasOpen = state.paneMode !== "closed";
      state.curId = id; state.paneMode = "item";
      const dctx = resolveActiveDiff();
      const dItem = dctx && dctx.diff && Array.isArray(dctx.diff.items) ? dctx.diff.items.find((x) => x.id === id) : null;
      const checks = currentChecks();
      const nowLine = expandPlaceholders(pd.kind === "route" ? pd.state : pd.prefix + pd.method, map);
      const pendHtml = dctx ? "" : renderPendingHtml(id);
      const kvHtml = !dItem && Array.isArray(pd.pane.kv) && pd.pane.kv.length
        ? `<div class="rm-kv">${pd.pane.kv.map((k) => {
            const rk = resolveNumberRef(map, k);
            const valStr = fmtMeasuredNumber(rk);
            const pInfo = rk && rk._numId ? preChangeInfo(map, rk._numId) : null;
            const ck = rk && rk._numId && checks[rk._numId] && checks[rk._numId].status !== "ok" ? checks[rk._numId] : null;
            const preBadge = pInfo ? `<em class="rm-pre-badge">改前</em>` : "";
            const preExp = pInfo ? `<span class="rm-pre-exp">${pInfo.expected ? esc(pInfo.expected.startsWith("预计") ? pInfo.expected : `预计 ${pInfo.expected}`) : "新做法待测"}</span>` : "";
            const chkBadge = ck ? `<em class="rm-num-chk${ck.status === "hand_checked" ? " rm-num-manual" : ""}" title="${esc(ck.message || "")}">${esc(ck.label || ck.status)}</em>` : "";
            return `<div><b class="${pInfo ? "rm-prechg-v" : (rk && rk.hot ? "rm-hotv" : "")}">${renderMathHtml(valStr)}${preBadge}${chkBadge}</b><span>${renderMathHtml(expandPlaceholders((rk && rk.label) || "", map))}</span>${preExp}</div>`;
          }).join("")}</div>` : "";
      const variantsHtml = Array.isArray(pd.pane.variants) && pd.pane.variants.length
        ? `<h3>现行配置（同时使用）</h3>${pd.pane.variants.map((v) => {
            const vt = v.time ? (resolveNumberRef(map, v.time) ? fmtMeasuredNumber(v.time, map) : String(v.time)) : "";
            const vnums = (v.numbers || []).map((vn) => {
              const rvn = resolveNumberRef(map, vn);
              const txt = fmtMeasuredNumber(rvn);
              return txt ? `${rvn && rvn.label ? `${expandPlaceholders(rvn.label, map)} ` : ""}${txt}` : "";
            }).filter(Boolean);
            const metaLine = [vt ? `耗时 ${vt}` : "", ...vnums].filter(Boolean).join(" · ");
            return `<div class="rm-alt"><span class="rm-var-cond">${renderMathHtml(expandPlaceholders(v.condition, map))}</span><p>${renderInlineMd(expandPlaceholders(v.how, map))}</p>${metaLine ? `<p class="rm-cond">${renderMathHtml(metaLine)}</p>` : ""}${v.detail ? `<p class="rm-cond">${renderInlineMd(expandPlaceholders(v.detail, map))}</p>` : ""}</div>`;
          }).join("")}` : "";
      const prevIns = (pd.item && Array.isArray(pd.item.prev_inputs) ? pd.item.prev_inputs : [])
        .map((pid) => (idx.qtyById[pid] ? idx.qtyById[pid].name : pid));
      const loopHtml = prevIns.length ? `<p class="rm-cond">↺ 迭代输入（来自上一轮）：${renderMathHtml(prevIns.join("、"))}</p>` : "";
      const refComp = idx.compById[id] || (idx.qtyById[id] && idx.qtyById[id].pane_from ? idx.compById[idx.qtyById[id].pane_from] : null);
      const stageOfComp = (c) => {
        if (!c) return "";
        if (c.stage) return c.stage;
        return Object.keys(c.outputs || {}).map((k) => idx.qtyById[k] && idx.qtyById[k].stage).find(Boolean) || "";
      };
      let timeRelHtml = "";
      if (refComp && refComp.time_in && idx.compById[refComp.time_in]) {
        const tc = idx.compById[refComp.time_in];
        const tDisp = tc.time ? fmtMeasuredNumber(tc.time, map) : "";
        const mySt = stageOfComp(refComp), tcSt = stageOfComp(tc);
        const tcStObj = tcSt ? (map.stages || []).find((s) => s.id === tcSt) : null;
        const crossPhase = (mySt && tcSt && mySt !== tcSt && tcStObj) ? `，计入「${renderMathHtml(tcStObj.name)}」阶段总耗时` : "";
        timeRelHtml += `<p class="rm-cond">计时归属：耗时计入 <button type="button" class="rm-src-link" data-rm-locate="${esc(tc.id)}">${renderMathHtml(tc.name)}</button>${tDisp ? `（${esc(tDisp)}）` : ""}${crossPhase}</p>`;
      }
      if (refComp) {
        if (refComp.time) {
          const shInfo = computeStepShare(map, refComp, idx);
          if (shInfo.pctText) {
            const scopeStr = shInfo.isPhase && shInfo.stageName ? `占「${renderMathHtml(shInfo.stageName)}」` : "占总耗时 ";
            timeRelHtml += `<p class="rm-cond">耗时占比：${scopeStr}${esc(shInfo.pctText)}</p>`;
          }
        }
        const containedKids = (map.computations || []).filter((c) => c && c.time_in === refComp.id);
        if (containedKids.length) {
          timeRelHtml += `<p class="rm-cond">计时包含：${containedKids.map((c) => `<button type="button" class="rm-src-link" data-rm-locate="${esc(c.id)}">${renderMathHtml(c.name)}</button>`).join("、")}</p>`;
        }
      }
      const farSrcIds = (state.layout && state.layout.farInputsByTarget && state.layout.farInputsByTarget[id]) || [];
      const farHtml = farSrcIds.length
        ? `<p class="rm-cond">远距输入（未画绕行线）：${[...new Set(farSrcIds)].map((sid) => `<button type="button" class="rm-src-link" data-rm-locate="${esc(sid)}">${renderMathHtml(idx.qtyById[sid] ? idx.qtyById[sid].name : sid)}</button>`).join("、")}</p>` : "";
      const impHtml = Array.isArray(pd.pane.improvements) && pd.pane.improvements.length
        ? `<h3>可以怎么改进或绕开</h3>${pd.pane.improvements.map((a) => `<div class="rm-alt"><b>${renderMathHtml(expandPlaceholders(a.title, map))}</b><p>${renderInlineMd(expandPlaceholders(a.text, map))}</p><p class="rm-cond">${renderMathHtml(expandPlaceholders(a.status + (a.where ? `，${a.where}` : ""), map))}</p></div>`).join("")}` : "";
      const attHtml = renderAttemptsHtml(map, id);
      const rejHtml = renderRejectedHtml(id);
      const oqHtml = renderOpenQuestionsHtml(map, pd);
      const effHtml = dItem ? "" : renderEffectHtml(map, id, idx, pd);
      const mdHtml = renderPaneMarkdown(expandPlaceholders(pd.pane.markdown || "", map), {
        figures: map.figures || {}, figureUris: Object.assign({}, (state.payload && state.payload.figure_uris) || {}, state.figureCache),
      });
      const srcHtml = renderSourcesHtml(collectItemSources(map, id, idx, checks));
      const headBlock = dItem
        ? renderDiffItemHeaderHtml(dItem, dctx)
        : `${dctx && !dctx.isFirstMap ? '<button type="button" class="rm-diff-back" data-rm-act="openSummary">← 全部改动清单</button>' : ""}<h2>${renderMathHtml(pd.title)}</h2>${nowLine ? `<p class="rm-now">${renderMathHtml(nowLine)}</p>` : ""}${timeRelHtml}${loopHtml}${farHtml}`;

      paneEl.innerHTML = `<button type="button" class="rm-pane-close" id="rm-pane-close" aria-label="关闭">×</button><div class="rm-in2">${headBlock}${pendHtml}${kvHtml}${variantsHtml}${pd.kind === "route" ? effHtml : ""}${attHtml}${rejHtml}${oqHtml}${impHtml}${pd.kind === "route" ? "" : effHtml}${mdHtml}${srcHtml}</div>`;
      paneEl.scrollTop = 0;
      const closeBtn = paneEl.querySelector("#rm-pane-close"); if (closeBtn) closeBtn.addEventListener("click", () => hidePane());
      const cpBtn = paneEl.querySelector("#rm-cp-btn");
      if (cpBtn) cpBtn.addEventListener("click", () => copyText(buildCopyPlan(map, id, idx)).then(() => { cpBtn.textContent = "已复制，贴给主对话"; }));
      loadPaneFigures(); fit();
      const targetEl = colEl.querySelector(`.rm-svg [data-id="${id}"]`);
      if (targetEl && typeof targetEl.getBoundingClientRect === "function") {
        const tb = targetEl.getBoundingClientRect(), mb = mapEl.getBoundingClientRect();
        if (tb.top < mb.top + 10 || tb.bottom > mb.bottom - 10) targetEl.scrollIntoView({ block: "center" });
      }
      if (!wasOpen && typeof options.onPaneChange === "function") options.onPaneChange(true);
    }

    function hidePane(silent) {
      if (state.paneMode === "closed") return;
      state.curId = null; state.paneMode = "closed"; fit();
      if (!silent && typeof options.onPaneChange === "function") options.onPaneChange(false);
    }

    function setViewPos(pos) {
      if (!["now", "preview", "after"].includes(pos) || state.viewPos === pos) return;
      state.viewPos = pos; state.topoSig = null; fit();
      if (state.paneMode === "summary") showChangeSummary();
      else if (state.curId) showItem(state.curId);
    }

    function onColChange(ev) {
      const sel = ev.target && ev.target.closest ? ev.target.closest("[data-rm-sel]") : null;
      if (!sel) return;
      const kind = sel.getAttribute("data-rm-sel");
      if (kind === "proposal") {
        state.activePropId = sel.value; state.rejecting = false; state.topoSig = null; fit();
        if (state.paneMode === "summary") showChangeSummary();
      } else if (kind === "history") {
        const rev = Number(sel.value);
        if (!rev) return;
        const lc = state.payload && state.payload.last_change;
        if (lc && lc.to_revision === rev) { state.histRev = null; state.topoSig = null; fit(); if (state.paneMode === "summary") showChangeSummary(); return; }
        state.histRev = rev;
        if (state.histCache[rev]) { state.topoSig = null; fit(); if (state.paneMode === "summary") showChangeSummary(); return; }
        if (typeof options.onLoadRevisionDiff === "function") {
          const reqMapId = currentMapId();
          Promise.resolve(options.onLoadRevisionDiff(rev, reqMapId)).then((res) => {
            if (currentMapId() !== reqMapId) return;
            if (res && res._mapId !== undefined && String(res._mapId) !== reqMapId) return;
            if (res && res.ok) { state.histCache[rev] = res; state.topoSig = null; fit(); if (state.paneMode === "summary") showChangeSummary(); }
          });
        }
      }
    }

    function saveCurrentMapViewState() {
      state.perMapState[currentMapId()] = {
        scrollTop: mapEl.scrollTop || 0,
        curId: state.curId,
        paneMode: state.paneMode,
        viewSource: state.viewSource,
        viewPos: state.viewPos,
        activePropId: state.activePropId,
      };
    }

    function onColClick(ev) {
      const mapTab = ev.target && ev.target.closest ? ev.target.closest("[data-rm-map]") : null;
      if (mapTab) {
        const nextMapId = mapTab.getAttribute("data-rm-map") || "";
        const curActive = state.pendingMapId !== null ? state.pendingMapId : currentMapId();
        if (nextMapId !== curActive && typeof options.onSelectMap === "function") {
          saveCurrentMapViewState();
          state.pendingMapId = nextMapId;
          colEl.querySelectorAll("[data-rm-map]").forEach((btn) => {
            const on = (btn.getAttribute("data-rm-map") || "") === nextMapId;
            btn.classList.toggle("on", on);
            if (on) btn.setAttribute("aria-current", "page");
            else btn.removeAttribute("aria-current");
          });
          options.onSelectMap(nextMapId);
        }
        return;
      }
      const posBtn = ev.target && ev.target.closest ? ev.target.closest("[data-rm-pos]") : null;
      if (posBtn) { setViewPos(posBtn.getAttribute("data-rm-pos")); return; }
      const actBtn = ev.target && ev.target.closest ? ev.target.closest("[data-rm-act]") : null;
      if (actBtn) {
        const act = actBtn.getAttribute("data-rm-act");
        if (act === "closePhone" && typeof options.onClose === "function") { options.onClose(); return; }
        if (act === "openHistory") { state.viewSource = "history"; state.viewPos = "preview"; state.histRev = null; state.topoSig = null; fit(); return; }
        if (act === "exitHistory") {
          const props = waitingProposals();
          state.viewSource = props.length ? "proposal" : "none"; state.viewPos = "preview"; state.histRev = null; state.topoSig = null;
          if (state.paneMode === "summary") { state.paneMode = "closed"; state.curId = null; }
          fit(); return;
        }
        if (act === "openSummary") { showChangeSummary(); return; }
        if (act === "startReject" && !readOnly) { state.rejecting = true; state.topoSig = null; fit(); const inp = colEl.querySelector("#rm-rej-reason"); if (inp) inp.focus(); return; }
        if (act === "cancelReject") { state.rejecting = false; state.topoSig = null; fit(); return; }
        if (act === "acceptProposal" && !readOnly && typeof options.onAcceptProposal === "function") {
          const dctx = resolveActiveDiff(), errEl = colEl.querySelector("#rm-prev-err");
          if (!dctx || dctx.stale) return;
          const actionMapId = actBtn.hasAttribute("data-rm-map-id") ? (actBtn.getAttribute("data-rm-map-id") || "") : currentMapId();
          actBtn.disabled = true;
          Promise.resolve(options.onAcceptProposal({ cardId: (officialMap() && officialMap().card_id) || state.payload.card_id || "", mapId: actionMapId, proposalId: dctx.propId })).then((res) => {
            if (currentMapId() !== actionMapId) return;
            actBtn.disabled = false;
            if (!(res && res.ok) && errEl) errEl.textContent = (res && res.message) || "采用失败";
          });
          return;
        }
        if (act === "confirmReject" && !readOnly && typeof options.onRejectProposal === "function") {
          const dctx = resolveActiveDiff(), inp = colEl.querySelector("#rm-rej-reason"), errEl = colEl.querySelector("#rm-prev-err");
          if (!dctx) return;
          const actionMapId = actBtn.hasAttribute("data-rm-map-id") ? (actBtn.getAttribute("data-rm-map-id") || "") : currentMapId();
          actBtn.disabled = true;
          Promise.resolve(options.onRejectProposal({ cardId: (officialMap() && officialMap().card_id) || state.payload.card_id || "", mapId: actionMapId, proposalId: dctx.propId, reason: inp ? inp.value.trim() : "" })).then((res) => {
            if (currentMapId() !== actionMapId) return;
            actBtn.disabled = false;
            if (res && res.ok) { state.rejecting = false; }
            else if (errEl) errEl.textContent = (res && res.message) || "操作失败";
          });
          return;
        }
        if (act === "editFixed" && !readOnly) { state.editingFixed = true; state.topoSig = null; fit(); return; }
        if (act === "cancelFixed") { state.editingFixed = false; state.topoSig = null; fit(); return; }
        if (act === "saveFixed" && !readOnly && typeof options.onSaveFixed === "function") {
          const ta = colEl.querySelector("#rm-fixed-ta"), errEl = colEl.querySelector("#rm-fixed-err"), m = officialMap();
          const lines = ta ? ta.value.split(/\r?\n/).map((x) => x.trim()).filter(Boolean) : [];
          const actionMapId = actBtn.hasAttribute("data-rm-map-id") ? (actBtn.getAttribute("data-rm-map-id") || "") : currentMapId();
          actBtn.disabled = true;
          Promise.resolve(options.onSaveFixed({ cardId: (m && m.card_id) || state.payload.card_id || "", mapId: actionMapId, baseRevision: (m && m.revision) || state.payload.revision || 0, fixed: lines })).then((res) => {
            if (currentMapId() !== actionMapId) return;
            actBtn.disabled = false;
            if (res && res.ok) { state.editingFixed = false; state.topoSig = null; fit(); }
            else if (errEl) errEl.textContent = (res && res.message) || "保存失败";
          });
          return;
        }
      }
      const farEl = ev.target && ev.target.closest ? ev.target.closest("[data-far-click]") : null;
      if (farEl) { const fid = farEl.getAttribute("data-far-click"); if (fid) { if (fid === state.curId) hidePane(); else showItem(fid); return; } }
      const item = ev.target && ev.target.closest ? ev.target.closest("[data-id]") : null;
      if (item) { const id = item.getAttribute("data-id"); if (id === state.curId) hidePane(); else showItem(id); }
    }

    const onPaneClick = (ev) => {
      const backAct = ev.target && ev.target.closest ? ev.target.closest('[data-rm-act="openSummary"]') : null;
      if (backAct) { showChangeSummary(); return; }
      const loc = ev.target && ev.target.closest ? ev.target.closest("[data-rm-locate]") : null;
      if (loc) { showItem(loc.getAttribute("data-rm-locate")); return; }
      const link = ev.target && ev.target.closest ? ev.target.closest("[data-rm-open-path]") : null;
      if (link && typeof options.onOpenLink === "function") options.onOpenLink({ path: link.getAttribute("data-rm-open-path"), line: Number(link.getAttribute("data-rm-open-line")) || null });
    };
    const onKeyDown = (ev) => {
      if (ev.key === "Escape" && state.paneMode !== "closed") hidePane();
      else if (ev.key === "Enter" && document.activeElement && document.activeElement.getAttribute) {
        const id = document.activeElement.getAttribute("data-id"); if (id) showItem(id);
      }
    };
    let touchY = null;
    const onTouchStart = (ev) => { if (isPhone && paneEl.scrollTop <= 2 && ev.touches && ev.touches.length === 1) touchY = ev.touches[0].clientY; };
    const onTouchEnd = (ev) => {
      if (touchY === null || !ev.changedTouches || !ev.changedTouches.length) return;
      const dy = ev.changedTouches[0].clientY - touchY; touchY = null;
      if (dy > 64 && paneEl.scrollTop <= 2) hidePane();
    };

    let rafFit = 0;
    const scheduleFit = () => {
      if (rafFit) return;
      rafFit = typeof requestAnimationFrame === "function"
        ? requestAnimationFrame(() => { rafFit = 0; fit(); })
        : setTimeout(() => { rafFit = 0; fit(); }, 16);
    };
    colEl.addEventListener("click", onColClick); colEl.addEventListener("change", onColChange); paneEl.addEventListener("click", onPaneClick);
    paneEl.addEventListener("touchstart", onTouchStart, { passive: true }); paneEl.addEventListener("touchend", onTouchEnd, { passive: true });
    window.addEventListener("keydown", onKeyDown); window.addEventListener("resize", scheduleFit);
    const ro = typeof ResizeObserver === "function" ? new ResizeObserver(scheduleFit) : null;
    if (ro) ro.observe(appEl);
    fit();

    return {
      update: (nextPayload, updateOpts) => {
        const nextObj = nextPayload || {};
        const incomingMapId = String(nextObj.map_id || "");
        const prevMapId = currentMapId();
        const forceSwitch = Boolean(updateOpts && updateOpts.force);
        if (!forceSwitch && state.pendingMapId !== null && incomingMapId !== state.pendingMapId) {
          return;
        }
        const switched = incomingMapId !== prevMapId;
        state.pendingMapId = null;
        const hadProps = waitingProposals().length;
        state.payload = nextObj;
        state.histCache = {};
        if (switched) {
          state.editingFixed = false;
          state.rejecting = false;
          state.histRev = null;
          const saved = state.perMapState[incomingMapId] || null;
          const nextProps = waitingProposals();
          if (saved) {
            state.viewSource = saved.viewSource === "proposal" && !nextProps.length ? "none" : (saved.viewSource || (nextProps.length ? "proposal" : "none"));
            state.viewPos = saved.viewPos || "preview";
            state.activePropId = nextProps.length ? (nextProps.some((p) => p.id === saved.activePropId) ? saved.activePropId : nextProps[0].id) : null;
            state.curId = null;
            state.paneMode = "closed";
          } else {
            state.viewSource = nextProps.length ? "proposal" : "none";
            state.viewPos = "preview";
            state.activePropId = nextProps.length ? nextProps[0].id : null;
            state.curId = null;
            state.paneMode = "closed";
          }
          state.topoSig = null;
          fit();
          if (saved) {
            if (typeof saved.scrollTop === "number" && saved.scrollTop >= 0) {
              mapEl.scrollTop = saved.scrollTop;
            }
            if (!isPhone && saved.paneMode === "item" && saved.curId && state.activeMap && resolvePaneData(state.activeMap, saved.curId, state.depIdx)) {
              showItem(saved.curId);
              if (typeof saved.scrollTop === "number") mapEl.scrollTop = saved.scrollTop;
            } else if (!isPhone && saved.paneMode === "summary" && resolveActiveDiff()) {
              showChangeSummary();
            } else if (isPhone && saved.curId && state.activeMap && resolvePaneData(state.activeMap, saved.curId, state.depIdx)) {
              state.curId = saved.curId;
              applySelectionClasses();
            }
          }
          return;
        }
        const nextProps = waitingProposals();
        if (nextProps.length) {
          if (state.viewSource === "none" && !hadProps) { state.viewSource = "proposal"; state.viewPos = "preview"; }
          if (!nextProps.some((p) => p.id === state.activePropId)) state.activePropId = nextProps[0].id;
        } else if (state.viewSource === "proposal") {
          state.viewSource = "none"; state.activePropId = null; state.rejecting = false;
          if (state.paneMode === "summary") { state.paneMode = "closed"; state.curId = null; }
        }
        state.topoSig = null; fit();
        if (state.paneMode === "summary") showChangeSummary();
        else if (state.curId) showItem(state.curId);
      },
      updateChecks: (numberChecks, mapId) => {
        if (mapId !== undefined && mapId !== null && String(mapId) !== currentMapId()) {
          return;
        }
        state.payload = Object.assign({}, state.payload || {}, { number_checks: numberChecks || {} });
        const m = currentMap();
        if (m) updateCheckDotsInPlace(m);
        if (state.curId) showItem(state.curId);
      },
      select: (id) => { if (!id) hidePane(); else showItem(id); },
      openSummary: () => showChangeSummary(),
      setViewPosition: (pos) => setViewPos(pos),
      openLastChange: () => { state.viewSource = "history"; state.viewPos = "preview"; state.histRev = null; state.topoSig = null; fit(); },
      selectProposal: (pid) => { state.viewSource = "proposal"; state.activePropId = pid; state.viewPos = "preview"; state.topoSig = null; fit(); },
      closePane: () => hidePane(true),
      isPaneOpen: () => state.paneMode !== "closed",
      getStats: () => ({ layoutRuns: state.layoutRuns, compact: Boolean(state.compactMode), selectedId: state.curId, viewSource: state.viewSource, viewPos: state.viewPos, mapId: currentMapId(), pendingMapId: state.pendingMapId, scrollTop: mapEl.scrollTop || 0 }),
      destroy: () => {
        if (rafFit) { if (typeof cancelAnimationFrame === "function") cancelAnimationFrame(rafFit); else clearTimeout(rafFit); rafFit = 0; }
        colEl.removeEventListener("click", onColClick); colEl.removeEventListener("change", onColChange); paneEl.removeEventListener("click", onPaneClick);
        paneEl.removeEventListener("touchstart", onTouchStart); paneEl.removeEventListener("touchend", onTouchEnd);
        window.removeEventListener("keydown", onKeyDown); window.removeEventListener("resize", scheduleFit);
        if (ro) ro.disconnect(); container.innerHTML = "";
      },
    };
  }

  return {
    mountDesktopRouteMap: (c, p, o) => mountRouteMap(c, p, Object.assign({ readOnly: false, isPhone: false }, o || {})),
    mountPhoneRouteMap: (c, p, o) => mountRouteMap(c, p, Object.assign({ readOnly: true, isPhone: true }, o || {})),
    computeImpact, buildCopyPlan, computeTimeSummary, computeVerticalLayout, computeTopologySignature, renderPaneMarkdown,
    parseMathRuns, renderMathHtml, renderMathSvg,
    basenameOfPath, fmtMeasuredNumber, expandPlaceholders, resolveNumberRef, applyReverseDelta, buildMergedPreviewMap,
  };
});
