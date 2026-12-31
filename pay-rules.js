// APP-101 payment month rules (preview). Pure functions, no DOM, no network.
// Loaded by the App as a classic script (window.TongjiePayRules) and by Node tests / Pages Functions via the same global.
(function (root) {
  "use strict";
  const YM = /^\d{4}-\d{2}$/;
  const p2 = n => String(n).padStart(2, "0");

  function ymAdd(ym, n) {
    ym = String(ym || "").slice(0, 7);
    if (!YM.test(ym)) return "";
    let y = Number(ym.slice(0, 4)), m = Number(ym.slice(5, 7)) - 1 + n;
    y += Math.floor(m / 12); m = ((m % 12) + 12) % 12;
    return y + "-" + p2(m + 1);
  }
  function ymDiff(a, b) { // months from b to a
    return (Number(a.slice(0, 4)) - Number(b.slice(0, 4))) * 12 + (Number(a.slice(5, 7)) - Number(b.slice(5, 7)));
  }
  const CN = { "一": 1, "二": 2, "三": 3, "四": 4, "五": 5, "六": 6, "七": 7, "八": 8, "九": 9, "十": 10, "十一": 11, "十二": 12 };
  function norm(s) {
    return String(s || "").normalize("NFKC").replace(/[\uFF10-\uFF19]/g, c => String.fromCharCode(c.charCodeAt(0) - 0xFF10));
  }
  // Month written in a transfer memo / remark / OCR text: 「12月租金」「1月房租」「十二月份房租」「2027年1月租金」「115年12月」.
  // Returns "YYYY-MM" or "". Year: explicit year if written, else the year that puts the month nearest the transfer month.
  function parseMemoMonth(text, txDate) {
    const s = norm(text);
    if (!s) return "";
    const re = /(?:(20\d{2}|1[01]\d)\s*[年\/\-.]\s*)?(1[0-2]|0?[1-9]|十[一二]?|[一二三四五六七八九])\s*月(?:份)?\s*(?:的)?\s*(?:房租|租金|房租金|租)/g;
    const found = [];
    let m;
    while ((m = re.exec(s))) {
      const mon = /^\d+$/.test(m[2]) ? Number(m[2]) : CN[m[2]];
      if (!(mon >= 1 && mon <= 12)) continue;
      let year = 0;
      if (m[1]) { year = Number(m[1]); if (year < 1911) year += 1911; }
      found.push({ mon, year });
    }
    if (!found.length) return "";
    const uniq = [...new Set(found.map(f => f.mon + "/" + f.year))];
    if (uniq.length > 1) return ""; // two different months written: ambiguous
    const f = found[0];
    if (f.year) return f.year + "-" + p2(f.mon);
    const txYm = String(txDate || "").slice(0, 7);
    if (!YM.test(txYm)) return "";
    const ty = Number(txYm.slice(0, 4)), tm = Number(txYm.slice(5, 7));
    let y = ty;
    if (f.mon - tm > 6) y -= 1;       // 「12月租金」 paid in January -> last year
    else if (tm - f.mon > 6) y += 1;  // 「1月租金」 paid in December -> next year
    return y + "-" + p2(f.mon);
  }

  // Decide which rent month a payment covers.
  //   input: { curYm, txYm, memoYm, amount, rentOf(ym)->number, paidOf(ym)->bool, leaseCovers(ym)->bool, lookback }
  //   returns { ym, kind: "current"|"late"|"prepay"|"memo", reason, ok, why }
  // Rule 2: a written month wins. Rule 1: earliest unpaid month (lookback months before current) first; when current and
  // earlier months are paid, next month's prepayment (existing "second payment in a paid month" rule).
  function decideTargetMonth(o) {
    const curYm = String(o.curYm || "").slice(0, 7);
    const rentOf = o.rentOf || (() => 0);
    const paidOf = o.paidOf || (() => false);
    const covers = o.leaseCovers || (() => true);
    const amt = Math.round(Number(o.amount) || 0);
    const lookback = o.lookback == null ? 1 : o.lookback;
    const memoYm = YM.test(String(o.memoYm || "")) ? o.memoYm : "";
    const label = ym => Number(ym.slice(5, 7)) + "月";
    if (memoYm) {
      const d = ymDiff(memoYm, curYm);
      if (d < -lookback || d > 2) return { ym: memoYm, kind: "memo", ok: false, why: "摘要月份離目前太遠", reason: "摘要寫" + label(memoYm) };
      if (paidOf(memoYm)) return { ym: memoYm, kind: "memo", ok: false, why: label(memoYm) + "已繳，摘要月份重複", reason: "摘要寫" + label(memoYm) + "・該月已繳" };
      const due = rentOf(memoYm);
      if (amt && due && amt !== due) return { ym: memoYm, kind: "memo", ok: false, why: "金額與" + label(memoYm) + "租金不符", reason: "摘要寫" + label(memoYm) + "・金額不符" };
      return { ym: memoYm, kind: "memo", ok: true, reason: "摘要寫" + label(memoYm) };
    }
    // earliest unpaid month within lookback
    for (let k = lookback; k >= 1; k--) {
      const ym = ymAdd(curYm, -k);
      if (!covers(ym)) continue;
      if (!paidOf(ym)) {
        const due = rentOf(ym);
        if (amt && due && amt !== due) return { ym, kind: "late", ok: false, why: label(ym) + "未繳但金額不符", reason: label(ym) + "未繳・金額不符" };
        return { ym, kind: "late", ok: true, reason: label(ym) + "未繳，先抵" + label(ym) };
      }
    }
    if (!paidOf(curYm)) {
      const due = rentOf(curYm);
      if (amt && due && amt !== due) return { ym: curYm, kind: "current", ok: false, why: "金額與本月租金不符", reason: "本月未繳・金額不符" };
      return { ym: curYm, kind: "current", ok: true, reason: "本月未繳" };
    }
    const next = ymAdd(curYm, 1);
    if (paidOf(next)) return { ym: next, kind: "prepay", ok: false, why: label(next) + "已預繳", reason: "本月已繳・" + label(next) + "也已繳" };
    if (!covers(next)) return { ym: next, kind: "prepay", ok: false, why: "租約不到" + label(next), reason: "本月已繳" };
    const due = rentOf(next);
    if (amt && due && amt !== due) return { ym: next, kind: "prepay", ok: false, why: "金額與" + label(next) + "租金不符", reason: "本月已繳・金額不符" };
    return { ym: next, kind: "prepay", ok: true, reason: "本月已繳，記" + label(next) + "預繳" };
  }

  function msOf(date, time) {
    const d = String(date || "").slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) return 0;
    const t = String(time || "").trim();
    const mm = t.match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?/);
    const hh = mm ? p2(mm[1]) + ":" + mm[2] + ":" + p2(mm[3] || 0) : "12:00:00";
    const ms = Date.parse(d + "T" + hh + "+08:00");
    return Number.isFinite(ms) ? ms : 0;
  }
  function hasTime(time) { return /^\d{1,2}:\d{2}/.test(String(time || "").trim()); }

  // Match one LINE screenshot/transfer against Mega deposits.
  //   shot: { amount, date, time, fromTail, roomNo }
  //   deposits: megaDeposits entries
  //   opts: { windowMin=5, roomOfDeposit(dep)->roomNo, booked(dep)->bool }
  // returns { dep, how } when exactly one candidate, else { dep: null, count, why }
  function matchScreenshotToDeposit(shot, deposits, opts) {
    opts = opts || {};
    const win = (opts.windowMin == null ? 5 : opts.windowMin) * 60000;
    const amt = Math.round(Number(shot && shot.amount) || 0);
    if (!amt || !shot || !/^\d{4}-\d{2}-\d{2}$/.test(String(shot.date || ""))) return { dep: null, count: 0, why: "截圖沒有金額或交易日期" };
    const tail = /^\d{5}$/.test(String(shot.fromTail || "")) ? String(shot.fromTail) : "";
    const shotHasTime = hasTime(shot.time);
    const shotMs = msOf(shot.date, shot.time);
    const cands = [];
    let timeUnknown = false;
    for (const d of (deposits || [])) {
      if (!d || typeof d !== "object") continue;
      if (d.status === "ignored" || d.status === "ignored_test" || d.direction === "out" || d.type === "out") continue;
      if (Math.round(Number(d.amount) || 0) !== amt) continue;
      if (String(d.txDate || "") !== String(shot.date)) continue;
      const dTail = /^\d{5}$/.test(String(d.payerLast5 || "")) ? String(d.payerLast5) : "";
      if (tail && dTail && tail !== dTail) continue;
      if (shotHasTime && hasTime(d.txTime)) {
        if (Math.abs(msOf(d.txDate, d.txTime) - shotMs) > win) continue;
      } else timeUnknown = true;
      if (shot.roomNo && opts.roomOfDeposit) {
        const r = String(opts.roomOfDeposit(d) || "");
        if (r && r !== String(shot.roomNo) && (d.status === "matched" || d.status === "matched_prepaid" || d.status === "manual_matched")) continue;
      }
      cands.push(d);
    }
    if (cands.length === 1) {
      const d = cands[0];
      const how = [];
      how.push("金額相符");
      how.push(shotHasTime && hasTime(d.txTime) ? "交易時間相符" : "交易日期相符");
      if (tail && d.payerLast5 === tail) how.push("末五碼相符");
      return { dep: d, count: 1, how: how.join("・"), timeUnknown };
    }
    return { dep: null, count: cands.length, why: cands.length ? "有 " + cands.length + " 筆兆豐入帳都符合" : "找不到相符的兆豐入帳" };
  }

  const api = { ymAdd, ymDiff, parseMemoMonth, decideTargetMonth, matchScreenshotToDeposit, msOf };
  root.TongjiePayRules = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})(typeof globalThis !== "undefined" ? globalThis : this);
