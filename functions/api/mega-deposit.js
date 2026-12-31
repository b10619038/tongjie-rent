import {
  cors,
  payYmNow,
  STATE_HOOK,
  STATE_KEY,
  stampWrite,
  payGroupOf,
  payPrimaryRoom,
  xferRentDue,
  xferPaidYm,
  bankTails,
  earlyPayFor,
  nextYmStr,
  roomOk,
  xferAdminPush,
  taipeiYmdNow
} from "../_pay.js";
import "../../pay-rules.js";
const PayRules = globalThis.TongjiePayRules;

const TARGET_ACCOUNT_TAIL = "04009039686";
const MEGA_DEPOSITS_MAX = 300;
const MIN_RENT_AMOUNT = 100;
const MEGA_KV_KEY = "megaDeposits:v1";

function megaCors(data, status) {
  return new Response(typeof data === "string" ? data : JSON.stringify(data), {
    status: status || 200,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Headers": "Content-Type, X-Mega-Token, X-Tongjie-Key",
      "Access-Control-Allow-Methods": "GET,POST,PUT,OPTIONS"
    }
  });
}

export function mergeMegaDepositsServer(a, b) {
  const map = new Map();
  [].concat(a || [], b || []).forEach(x => {
    if (!x || typeof x !== "object") return;
    const k = String(x.noticeId || x.id || "");
    if (!k) return;
    const prev = map.get(k);
    if (!prev) { map.set(k, Object.assign({}, x)); return; }
    const pAt = Math.max(Number(prev.resolvedAt) || 0, Number(prev.editedAt) || 0, Number(prev.receivedAt) || 0);
    const nAt = Math.max(Number(x.resolvedAt) || 0, Number(x.editedAt) || 0, Number(x.receivedAt) || 0);
    const merged = nAt >= pAt ? Object.assign({}, prev, x) : Object.assign({}, x, prev);
    const pMemoAt = Number(prev.memoEditedAt) || 0;
    const nMemoAt = Number(x.memoEditedAt) || 0;
    if (pMemoAt > nMemoAt) {
      merged.memo = prev.memo;
      merged.memoEditedAt = pMemoAt;
    } else if (nMemoAt > pMemoAt) {
      merged.memo = x.memo;
      merged.memoEditedAt = nMemoAt;
    }
    map.set(k, merged);
  });
  return [...map.values()]
    .sort((p, q) => (Number(p.receivedAt) || 0) - (Number(q.receivedAt) || 0))
    .slice(-MEGA_DEPOSITS_MAX);
}

async function readMegaStore(env) {
  const kv = env && env.MEGA_KV;
  if (!kv || typeof kv.get !== "function") return { hasKv: false, deposits: [], updatedAt: 0 };
  try {
    const raw = await kv.get(MEGA_KV_KEY, "json");
    const deposits = Array.isArray(raw && raw.deposits) ? raw.deposits : (Array.isArray(raw) ? raw : []);
    return { hasKv: true, deposits, updatedAt: Number(raw && raw.updatedAt) || 0 };
  } catch {
    return { hasKv: true, deposits: [], updatedAt: 0 };
  }
}

async function writeMegaStore(env, deposits) {
  const kv = env && env.MEGA_KV;
  if (!kv || typeof kv.put !== "function") return { ok: false, noKv: true };
  const list = mergeMegaDepositsServer([], deposits);
  const updatedAt = Date.now();
  await kv.put(MEGA_KV_KEY, JSON.stringify({ v: 1, updatedAt, deposits: list }));
  return { ok: true, updatedAt, deposits: list };
}

function decodeHtmlEntities(s) {
  return String(s || "")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&#(d+);/g, (_, n) => {
      const code = Number(n);
      return Number.isFinite(code) ? String.fromCharCode(code) : "";
    });
}

export function extractPayerInfo(payerRaw) {
  const raw = String(payerRaw || "").normalize("NFKC").trim();
  if (!raw) return { payerRaw: "", payerBankCode: "", payerLast5: "" };
  const hyphen = raw.match(/^(\d{3})\s*[-－—_]\s*(\d{5,})$/);
  if (hyphen) {
    return {
      payerRaw: raw,
      payerBankCode: hyphen[1],
      payerLast5: hyphen[2].slice(-5)
    };
  }
  const digits = raw.replace(/\D+/g, "");
  if (digits.length >= 5) {
    return {
      payerRaw: raw,
      payerBankCode: "",
      payerLast5: digits.slice(-5)
    };
  }
  return { payerRaw: raw, payerBankCode: "", payerLast5: "" };
}

function rocToIsoDate(yStr, mStr, dStr) {
  const yNum = Number(yStr);
  const mNum = Number(mStr);
  const dNum = Number(dStr);
  if (!yNum || !mNum || !dNum || mNum < 1 || mNum > 12 || dNum < 1 || dNum > 31) return "";
  const year = yNum < 1911 ? yNum + 1911 : yNum;
  return String(year).padStart(4, "0") + "-" + String(mNum).padStart(2, "0") + "-" + String(dNum).padStart(2, "0");
}

export function parseMegaEmailHtml(html) {
  const plain = decodeHtmlEntities(
    String(html || "")
      .replace(/<style[\s\S]*?<\/style>/gi, " ")
      .replace(/<script[\s\S]*?<\/script>/gi, " ")
      .replace(/<\s*br\s*\/?>/gi, "\n")
      .replace(/<\s*\/(?:tr|p|div|li|h[1-6])\s*>/gi, "\n")
      .replace(/<\s*\/(?:td|th)\s*>/gi, " ")
      .replace(/<[^>]+>/g, " ")
  )
    .normalize("NFKC")
    .replace(/\r/g, "\n");

  const mNotice = plain.match(/通知序號\s*[:：]\s*([A-Z0-9_-]+)/i);
  const mDataTime = plain.match(/資料時間\s*[:：]\s*(\d{2,4})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日(?:\s*(\d{1,2}:\d{2}(?::\d{2})?))?/);
  const mPostDate = plain.match(/入帳日\s*[:：]\s*(\d{2,4})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日/);
  const mAcc = plain.match(/入帳帳號\s*[:：]\s*([0-9-]+)/);
  const mCurr = plain.match(/入帳幣別\s*[:：]\s*([A-Z]{3})/i);
  const mAmt = plain.match(/入帳金額\s*[:：]\s*([0-9,]+(?:\.\d+)?)/);
  const mPayer = plain.match(/付款人\s*[:：]\s*([^\n]+)/);

  let txDate = "";
  let txTime = "";
  if (mDataTime) {
    txDate = rocToIsoDate(mDataTime[1], mDataTime[2], mDataTime[3]);
    txTime = mDataTime[4] ? mDataTime[4].trim() : "";
  }
  if (!txDate && mPostDate) {
    txDate = rocToIsoDate(mPostDate[1], mPostDate[2], mPostDate[3]);
  }
  const toAccount = mAcc ? mAcc[1].replace(/\D+/g, "") : "";
  const currency = mCurr ? mCurr[1].toUpperCase() : "TWD";
  const amount = mAmt ? Number(mAmt[1].replace(/,/g, "")) : 0;
  const payer = extractPayerInfo(mPayer ? mPayer[1] : "");

  return {
    noticeId: mNotice ? mNotice[1].trim() : "",
    txDate,
    txTime,
    toAccount,
    currency,
    amount: Number.isFinite(amount) ? amount : 0,
    payerRaw: payer.payerRaw,
    payerBankCode: payer.payerBankCode,
    payerLast5: payer.payerLast5
  };
}

export function normalizeDepositPayload(body) {
  const b = body && typeof body === "object" ? body : {};
  const parsed = typeof b.html === "string" && b.html.trim() ? parseMegaEmailHtml(b.html) : {};
  const payer = extractPayerInfo(b.payerRaw != null ? b.payerRaw : parsed.payerRaw);
  const rawAmt = b.amount != null && b.amount !== "" ? Number(String(b.amount).replace(/,/g, "")) : parsed.amount;
  const noticeId = String(b.noticeId || parsed.noticeId || "").trim();
  const txDate = String(b.txDate || parsed.txDate || "").trim().slice(0, 10);
  const txTime = String(b.txTime || parsed.txTime || "").trim().slice(0, 8);
  const toAccount = String(b.toAccount || parsed.toAccount || "").replace(/\D+/g, "");
  const currency = String(b.currency || parsed.currency || "TWD").trim().toUpperCase() || "TWD";
  const payerBankCode = String(b.payerBankCode || payer.payerBankCode || "").replace(/\D+/g, "").slice(0, 3);
  const payerLast5 = String(b.payerLast5 || payer.payerLast5 || "").replace(/\D+/g, "").slice(-5);
  return {
    noticeId,
    txDate: /^\d{4}-\d{2}-\d{2}$/.test(txDate) ? txDate : "",
    txTime,
    toAccount,
    currency,
    amount: Number.isFinite(rawAmt) ? rawAmt : 0,
    payerRaw: payer.payerRaw,
    payerBankCode,
    payerLast5: /^\d{5}$/.test(payerLast5) ? payerLast5 : "",
    remark: String(b.remark || b.memo || "").trim().slice(0, 200)
  };
}


function megaNormName(s) {
  return String(s || "").normalize("NFKC").replace(/\s+/g, "").replace(/鐘/g, "鍾");
}
function megaRemarkText(dep) {
  const bits = [dep && dep.remark, dep && dep.payerName, dep && dep.payerRaw].map(x => String(x || "").trim()).filter(Boolean);
  return bits.join(" ");
}
function megaNameHits(state, dep) {
  const remark = megaNormName(megaRemarkText(dep));
  if (!remark || /^[0-9\-]+$/.test(remark)) return [];
  const hits = [];
  const seen = new Set();
  const add = (t, room, label) => {
    const n = megaNormName(label);
    if (!n || n.length < 2 || !remark.includes(n)) return;
    const no = String(room.no);
    if (seen.has(no)) return;
    seen.add(no);
    hits.push({ t, room, no });
  };
  for (const { t, room } of activeStudioPairs(state)) {
    const names = String(t.name || "").split(/[、,，/／]/).map(x => x.trim()).filter(Boolean);
    names.push(String(t.name || ""));
    if (t.renewName) names.push(String(t.renewName));
    for (const nm of names) add(t, room, nm);
    for (const rn of (Array.isArray(state.renewals) ? state.renewals : [])) {
      if (!rn || String(rn.status || "") === "cancelled") continue;
      if (String(rn.roomNo || "") !== String(room.no) && String(rn.tenantId || "") !== String(t.id)) continue;
      add(t, room, rn.name);
      for (const p of (Array.isArray(rn.people) ? rn.people : [])) add(t, room, p && (p.name || p));
    }
  }
  return hits;
}


// APP-101: rent month a deposit covers, from the rules module.
function megaMemoYmOf(dep, txDate) {
  const txt = [dep && dep.remark, dep && dep.memo, dep && dep.payerName, dep && dep.payerRaw].map(x => String(x || "")).join(" ");
  return PayRules.parseMemoMonth(txt, txDate);
}
function megaBookCoversYm(state, roomNo, ym) {
  const no = String(roomNo || "");
  if (!no) return false;
  const roomRe = new RegExp("(^|\\D)" + no + "(\\D|$)");
  const monthNum = String(Number(ym.slice(5, 7)));
  return (state.books || []).some(b => {
    if (!b || b.type === "out") return false;
    const note = String(b.note || "");
    const tag = String(b.importTag || "");
    const blob = note + " " + tag;
    if (String(b.roomNo || "") !== no && !roomRe.test(note)) return false;
    if (/水費|電儲值|電池/.test(blob)) return false;
    if (/押金/.test(blob) && !/租金|房租/.test(blob)) return false;
    const pre = blob.match(/預繳\s*(\d{4}-\d{2})/);
    if (pre) return pre[1] === ym;
    if (tag.indexOf("rent-prepaid-") === 0) return tag.slice(13, 20) === ym;
    if (tag.indexOf("rent-auto-") === 0) return tag.slice(10, 17) === ym;
    if (blob.includes(ym)) return true;
    if (String(b.date || "").slice(0, 7) !== ym) return false;
    const m = blob.match(/(^|[^0-9])(\d{1,2})\s*月/);
    if (m && m[2] !== monthNum) return false;
    return true;
  });
}
function megaMonthPaid(state, t, room, ym, curYm) {
  if (!t) return false;
  if ((t.prepaidYm || []).some(y => String(y).slice(0, 7) === ym)) return true;
  if (ym === curYm) return !!xferPaidYm(t, ym);
  if (t.paid && String(t.paidYm || "").slice(0, 7) === ym) return true;
  if (megaBookCoversYm(state, room && room.no, ym)) return true;
  // APP-101: a missing ledger row is not proof of arrears. Only an explicit arrears mark makes an earlier month "unpaid".
  if (ym > curYm) return false;
  return !(Array.isArray(t.arrearsYm) && t.arrearsYm.map(x => String(x).slice(0, 7)).includes(ym));
}
function megaLeaseCovers(t, ym) {
  const start = String((t && t.leaseStart) || "").slice(0, 7);
  const end = String((t && t.leaseEnd) || "").slice(0, 7);
  if (start && start > ym) return false;
  if (end && end < ym) return false;
  return true;
}
function megaDecideMonth(state, t, room, amount, txDate, dep, curYm) {
  curYm = curYm || payYmNow();
  return PayRules.decideTargetMonth({
    curYm,
    txYm: String(txDate || "").slice(0, 7),
    memoYm: dep ? megaMemoYmOf(dep, txDate) : "",
    amount,
    rentOf: ym => xferRentDue(t, room, ym),
    paidOf: ym => megaMonthPaid(state, t, room, ym, curYm),
    leaseCovers: ym => megaLeaseCovers(t, ym),
    lookback: 1
  });
}
function megaMarkMonth(state, targets, ym, curYm, txDate, whenStr, now, via) {
  for (const t of targets) {
    if (!t) continue;
    if (ym === curYm) {
      t.paid = true; t.paidVia = via; t.paidAt = whenStr; t.paidTouched = true; t.paidYm = ym; t.remitOn = txDate;
      t.edited = true; t.editedAt = now;
      if (!state.paidMarks || typeof state.paidMarks !== "object") state.paidMarks = {};
      state.paidMarks[t.id] = { paid: true, paidAt: whenStr, paidVia: via, paidYm: ym, editedAt: now, name: t.name || "" };
      continue;
    }
    if (!Array.isArray(t.prepaidYm)) t.prepaidYm = [];
    if (!t.prepaidYm.includes(ym)) t.prepaidYm.push(ym);
    if (!t.prepaidOn || typeof t.prepaidOn !== "object") t.prepaidOn = {};
    t.prepaidOn[ym] = txDate;
    if (ym > curYm) {
      if (!t.prepaidCountOn || typeof t.prepaidCountOn !== "object") t.prepaidCountOn = {};
      t.prepaidCountOn[ym] = ym + "-01";
    }
    t.edited = true; t.editedAt = now;
  }
}
function megaGroupTenants(state, roomNo) {
  const out = [];
  for (const gno of payGroupOf(roomNo)) {
    const groom = (state.rooms || []).find(r => r && String(r.no) === String(gno) && !r.demo && r.kind !== "factory");
    const gt = groom && (state.tenants || []).find(x => x && x.roomId === groom.id && !x.former && !x.incoming && !x.demo && !x.prospect && !x.applyPending);
    if (gt) out.push(gt);
  }
  return out;
}

function activeStudioPairs(state) {
  const out = [];
  const rooms = Array.isArray(state && state.rooms) ? state.rooms : [];
  const tenants = Array.isArray(state && state.tenants) ? state.tenants : [];
  for (const t of tenants) {
    if (!t || t.former || t.incoming || t.demo || t.prospect || t.applyPending) continue;
    const room = rooms.find(r => r && r.id === t.roomId);
    if (!room || room.demo || room.kind === "factory" || !roomOk(room.no)) continue;
    out.push({ t, room });
  }
  return out;
}

function primaryPairFor(state, roomNo) {
  const pno = payPrimaryRoom(roomNo);
  const room = (state.rooms || []).find(r => r && String(r.no) === pno && !r.demo && r.kind !== "factory");
  const t = room && (state.tenants || []).find(x => x && x.roomId === room.id && !x.former && !x.incoming && !x.demo && !x.prospect && !x.applyPending);
  return room && t ? { room, t } : null;
}

function amountCandidates(state, amount, ym, txDate) {
  const amt = Math.round(Number(amount) || 0);
  if (!amt) return [];
  const seen = new Set();
  const cands = [];
  for (const { t, room } of activeStudioPairs(state)) {
    const pno = payPrimaryRoom(room.no);
    if (seen.has(pno)) continue;
    seen.add(pno);
    const prim = primaryPairFor(state, pno) || { t, room };
    const already = xferPaidYm(prim.t, ym);
    const due = already ? xferRentDue(prim.t, prim.room, nextYmStr(ym)) : xferRentDue(prim.t, prim.room, ym);
    if (due && due === amt) {
      cands.push({
        no: String(prim.room.no),
        tenantId: prim.t.id,
        name: prim.t.name || "",
        expected: due,
        prepay: !!already
      });
    }
  }
  return cands.sort((a, b) => a.no.localeCompare(b.no)).slice(0, 8);
}

function sameDayRecorded(t, txDate) {
  if (!t || !txDate) return false;
  const days = [
    String(t.remitOn || "").slice(0, 10),
    String(t.paidAt || "").slice(0, 10),
    ...Object.values(t.prepaidOn || {}).map(v => String(v || "").slice(0, 10))
  ];
  return days.includes(txDate);
}

function pushMegaBook(state, entry, roomNo, tenantName, prepayYm) {
  if (!Array.isArray(state.books)) state.books = [];
  const gone = Array.isArray(state.ledgerGone) ? state.ledgerGone.map(String) : [];
  const id = "bk-mega-" + (entry.noticeId || entry.id);
  if (gone.includes(id) || state.books.some(b => b && b.id === id)) return false;
  const suffix = prepayYm ? " 預繳" + prepayYm + "（兆豐自動對帳）" : "（兆豐自動對帳）";
  state.books.push({
    id,
    type: "in",
    date: entry.txDate || taipeiYmdNow(),
    amount: Math.round(entry.amount),
    account: "統潔",
    bank: "兆豐",
    roomNo: String(roomNo),
    note: "牛10　" + roomNo + " " + (tenantName || "") + suffix,
    source: "mega-auto",
    noticeId: entry.noticeId || ""
  });
  return true;
}

function pushMegaAudit(state, now, whenStr, action, detail) {
  if (!Array.isArray(state.auditLogs)) state.auditLogs = [];
  state.auditLogs.push({
    id: "logmega" + now.toString(36) + Math.random().toString(16).slice(2, 6),
    at: whenStr,
    ts: now,
    kind: "system",
    who: "兆豐自動對帳",
    action,
    detail,
    page: "tenants"
  });
  if (state.auditLogs.length > 500) state.auditLogs = state.auditLogs.slice(-500);
}

export function reconcileMegaDeposit(state, rawDeposit, options) {
  const opts = options || {};
  const now = Number(opts.now) || Date.now();
  const apply = opts.apply !== false;
  const dep = normalizeDepositPayload(rawDeposit);
  const existingList = Array.isArray(state && state.megaDeposits) ? state.megaDeposits : [];

  if (dep.noticeId) {
    const dup = existingList.find(x => x && String(x.noticeId || "") === dep.noticeId);
    if (dup) {
      return {
        ok: true,
        status: "duplicate",
        noticeId: dep.noticeId,
        existing: dup,
        mutated: false
      };
    }
  }

  const txDate = dep.txDate || taipeiYmdNow();
  const txTime = dep.txTime || "";
  const ym = txDate.slice(0, 7) || payYmNow();
  const amtRounded = Math.round(Number(dep.amount) || 0);
  const entryId = dep.noticeId ? "mega-" + dep.noticeId : "mega-" + now.toString(36);
  const baseEntry = {
    id: entryId,
    noticeId: dep.noticeId,
    txDate,
    txTime,
    toAccount: dep.toAccount,
    currency: dep.currency,
    amount: dep.amount,
    payerRaw: dep.payerRaw,
    payerBankCode: dep.payerBankCode,
    payerLast5: dep.payerLast5,
    remark: dep.remark || "",
    receivedAt: now,
    editedAt: now
  };

  let entry = null;
  let mutated = false;
  let groupRooms = [];

  if (dep.currency !== "TWD" || !(dep.amount > 0)) {
    entry = Object.assign({}, baseEntry, { status: "unmatched", reason: "invalid_amount_or_currency", candidates: [] });
  } else if (dep.toAccount && !dep.toAccount.endsWith(TARGET_ACCOUNT_TAIL)) {
    entry = Object.assign({}, baseEntry, { status: "unmatched", reason: "wrong_account", candidates: [] });
  } else if (dep.amount < MIN_RENT_AMOUNT) {
    entry = Object.assign({}, baseEntry, { status: "ignored_test", reason: "small_test_amount", candidates: [] });
  } else {
    // APP-101: identify the tenant (registered last5, else a unique name in the remark), then decide the rent month
    // by rule 2 (month written in the memo/remark) and rule 1 (earliest unpaid month first, else next-month prepay).
    const curYm = payYmNow();
    const whenStr = txDate + " " + (txTime ? txTime.slice(0, 5) : "00:00");
    let room = null, t = null, byName = false, ambiguous = null;
    if (dep.payerLast5) {
      const pairs = activeStudioPairs(state).filter(p => bankTails(p.t).includes(dep.payerLast5));
      const primaryNos = [...new Set(pairs.map(p => payPrimaryRoom(p.room.no)))];
      if (primaryNos.length === 1) {
        const prim = primaryPairFor(state, primaryNos[0]) || pairs[0];
        room = prim.room; t = prim.t;
      } else if (primaryNos.length > 1) {
        ambiguous = Object.assign({}, baseEntry, {
          status: "unmatched", reason: "multiple_last5_matches",
          candidates: primaryNos.map(no => { const pr = primaryPairFor(state, no); return pr ? { no, tenantId: pr.t.id, name: pr.t.name || "", expected: xferRentDue(pr.t, pr.room, ym) } : { no, name: "" }; })
        });
      }
    }
    if (!t && !ambiguous) {
      const named = megaNameHits(state, dep);
      if (named.length === 1) { room = named[0].room; t = named[0].t; byName = true; }
      else if (named.length > 1) {
        ambiguous = Object.assign({}, baseEntry, { status: "unmatched", reason: "multiple_remark_names", candidates: named.map(x => ({ no: x.no, tenantId: x.t.id, name: x.t.name || "" })) });
      }
    }
    if (ambiguous) {
      entry = ambiguous;
    } else if (!t) {
      entry = Object.assign({}, baseEntry, {
        status: "unmatched",
        reason: dep.payerLast5 ? "no_last5_match" : "no_payer_last5",
        candidates: amountCandidates(state, dep.amount, ym, txDate)
      });
    } else {
      const dec = megaDecideMonth(state, t, room, amtRounded, txDate, dep, curYm);
      const who = byName ? "remark_name" : "last5";
      const cand = { no: String(room.no), tenantId: t.id, name: t.name || "", expected: xferRentDue(t, room, dec.ym), prepay: dec.kind === "prepay" };
      const guess = { guessRoom: String(room.no), guessTenantId: t.id, guessYm: dec.ym, guessKind: dec.kind, guessReason: (byName ? "備註姓名相符" : "末五碼相符") + "・" + dec.reason, guessBy: who };
      if (!dec.ok) {
        entry = Object.assign({}, baseEntry, guess, {
          status: "unmatched",
          reason: dec.kind === "memo" ? "memo_month_conflict" : (byName && xferPaidYm(t, curYm) && dec.kind === "prepay" ? "remark_name_already_paid" : "month_rule_hold"),
          holdWhy: dec.why || "",
          expectedAmount: cand.expected,
          roomNo: String(room.no), tenantId: t.id, tenantName: t.name || "",
          candidates: [cand]
        });
        if (byName) entry.remarkName = String(dep.payerRaw || "");
      } else if (byName && dec.kind === "prepay" && dec.ym > curYm && !megaMemoYmOf(dep, txDate)) {
        // v2662 behaviour kept: a name-only match never auto-books a prepayment; the admin confirms.
        entry = Object.assign({}, baseEntry, guess, {
          status: "unmatched", reason: "remark_name_already_paid",
          expectedAmount: cand.expected, roomNo: String(room.no), tenantId: t.id, tenantName: t.name || "",
          remarkName: String(dep.payerRaw || ""), candidates: [cand]
        });
      } else if (!byName && dec.ym >= curYm && sameDayRecorded(t, txDate) && dec.kind !== "memo") {
        entry = Object.assign({}, baseEntry, guess, {
          status: "unmatched", reason: "possible_duplicate_same_day",
          candidates: [cand]
        });
      } else {
        const prepaid = dec.ym !== curYm;
        groupRooms = payGroupOf(room.no);
        entry = Object.assign({}, baseEntry, {
          status: prepaid ? "matched_prepaid" : "matched",
          reason: dec.kind === "memo" ? "memo_month_" + who : (dec.kind === "late" ? "late_month_" + who : (prepaid ? "exact_prepaid_match" : (byName ? "remark_name_match" : "exact_match"))),
          roomNo: String(room.no), tenantId: t.id, tenantName: t.name || "",
          forYm: dec.ym, groupRooms, monthReason: guess.guessReason
        });
        if (prepaid && dec.ym > curYm) entry.invoiceDate = dec.ym + "-01";
        if (byName) entry.remarkName = String(dep.payerRaw || "");
        if (apply) {
          megaMarkMonth(state, megaGroupTenants(state, room.no), dec.ym, curYm, txDate, whenStr, now, "mega-auto");
          pushMegaBook(state, entry, room.no, t.name || "", prepaid ? dec.ym : "");
          pushMegaAudit(state, now, whenStr, prepaid ? "自動記" + Number(dec.ym.slice(5, 7)) + "月" : "自動標已繳", room.no + " " + (t.name || "") + " NT$" + amtRounded + "（" + guess.guessReason + "）");
          mutated = true;
        }
      }
    }
  }
  if (apply) {
    if (!Array.isArray(state.megaDeposits)) state.megaDeposits = [];
    state.megaDeposits.push(entry);
    if (state.megaDeposits.length > MEGA_DEPOSITS_MAX) {
      state.megaDeposits = state.megaDeposits.slice(-MEGA_DEPOSITS_MAX);
    }
    mutated = true;
  }

  return {
    ok: true,
    status: entry.status,
    reason: entry.reason,
    noticeId: entry.noticeId,
    entry,
    mutated
  };
}

function tokenAuthorized(request, env) {
  const hdr = (request.headers.get("X-Mega-Token") || request.headers.get("X-Tongjie-Key") || "").trim();
  if (!hdr) return false;
  const envTok = String((env && env.MEGA_WEBHOOK_TOKEN) || "").trim();
  if (envTok && hdr === envTok) return true;
  if (STATE_KEY && hdr === STATE_KEY) return true;
  return false;
}

export async function onRequest(context) {
  const { request, env } = context;
  if (request.method === "OPTIONS") return megaCors({ ok: true }, 200);
  if (!tokenAuthorized(request, env)) return megaCors({ ok: false, error: "unauthorized" }, 401);

  if (request.method === "GET") {
    const store = await readMegaStore(env);
    return megaCors({ ok: true, deposits: store.deposits, updatedAt: store.updatedAt, kv: store.hasKv }, 200);
  }

  if (request.method === "PUT") {
    let body;
    try {
      body = await request.json();
    } catch {
      return megaCors({ ok: false, error: "invalid_json" }, 400);
    }
    const incoming = Array.isArray(body && body.deposits)
      ? body.deposits
      : (body && body.entry && typeof body.entry === "object" ? [body.entry] : null);
    if (!incoming) return megaCors({ ok: false, error: "missing_deposits" }, 400);
    const store = await readMegaStore(env);
    const merged = mergeMegaDepositsServer(store.deposits, incoming);
    if (store.hasKv) {
      try {
        const saved = await writeMegaStore(env, merged);
        return megaCors({ ok: true, deposits: saved.deposits, updatedAt: saved.updatedAt, kv: true }, 200);
      } catch {
        return megaCors({ ok: false, error: "mega_kv_write_error" }, 502);
      }
    }
    return megaCors({ ok: true, deposits: merged, updatedAt: Date.now(), kv: false }, 200);
  }

  if (request.method !== "POST") return megaCors({ ok: false, error: "method_not_allowed" }, 405);

  let body;
  try {
    body = await request.json();
  } catch {
    return megaCors({ ok: false, error: "invalid_json" }, 400);
  }

  const dryRun = !!(body && body.dryRun);
  const noPush = !!(body && body.noPush);
  const parsed = normalizeDepositPayload(body);
  if (!parsed.noticeId && !(parsed.amount > 0)) {
    return megaCors({ ok: false, error: "missing_deposit_fields" }, 400);
  }

  let state;
  let store;
  try {
    const [stRes, kvStore] = await Promise.all([
      fetch(STATE_HOOK + "/api/state", {
        headers: { "X-Tongjie-Key": STATE_KEY },
        cache: "no-store"
      }),
      readMegaStore(env)
    ]);
    store = kvStore;
    if (!stRes.ok) return megaCors({ ok: false, error: "state_read_failed", code: stRes.status }, 502);
    state = await stRes.json();
  } catch {
    return megaCors({ ok: false, error: "state_read_error" }, 502);
  }

  if (!state || typeof state !== "object" || !Array.isArray(state.rooms)) {
    return megaCors({ ok: false, error: "invalid_state" }, 502);
  }

  // Consult durable KV store together with state.megaDeposits before idempotency check
  state.megaDeposits = mergeMegaDepositsServer(store.deposits, state.megaDeposits);

  const result = reconcileMegaDeposit(state, parsed, { apply: !dryRun });
  if (dryRun || result.status === "duplicate" || !result.mutated) {
    return megaCors(Object.assign({ dryRun, kv: store.hasKv }, result), 200);
  }

  // Write durable KV store FIRST so a stale client overwriting /api/state cannot lose this deposit
  const canonicalDeposits = mergeMegaDepositsServer(store.deposits, state.megaDeposits);
  state.megaDeposits = canonicalDeposits;
  if (store.hasKv) {
    try {
      await writeMegaStore(env, canonicalDeposits);
    } catch {
      return megaCors({ ok: false, error: "mega_kv_write_error" }, 502);
    }
  }

  state.updatedAt = Date.now();
  stampWrite(state, "mega-deposit", {
    status: result.status,
    noticeId: result.noticeId || "",
    room: (result.entry && result.entry.roomNo) || ""
  });

  try {
    const put = await fetch(STATE_HOOK + "/api/state", {
      method: "PUT",
      headers: { "X-Tongjie-Key": STATE_KEY, "Content-Type": "application/json" },
      body: JSON.stringify(state)
    });
    if (!put.ok) return megaCors({ ok: false, error: "state_write_failed", code: put.status, kvSaved: store.hasKv }, 502);
  } catch {
    return megaCors({ ok: false, error: "state_write_error", kvSaved: store.hasKv }, 502);
  }

  // Push to admin App only (noLine: true -> never touches official LINE)
  if (!noPush) {
    const e = result.entry;
    const amtText = "NT$ " + Math.round(e.amount || 0).toLocaleString("zh-TW");
    if (result.status === "matched") {
      await xferAdminPush(
        "兆豐自動對帳完成",
        e.roomNo + " " + (e.tenantName || "") + " 已自動標已繳（" + amtText + "，末五碼 " + e.payerLast5 + "）",
        "mega-" + (e.noticeId || e.id)
      );
    } else if (result.status === "matched_prepaid") {
      await xferAdminPush(
        "兆豐自動記預繳",
        e.roomNo + " " + (e.tenantName || "") + " 已自動記為 " + e.forYm + " 預繳（" + amtText + "，實轉 " + e.txDate + "）",
        "mega-" + (e.noticeId || e.id)
      );
    } else if (result.status === "unmatched") {
      await xferAdminPush(
        "兆豐入帳待確認",
        "收到 " + amtText + (e.payerLast5 ? "（末五碼 " + e.payerLast5 + "）" : "") + "，請到租客頁確認入帳歸屬",
        "mega-unm-" + (e.noticeId || e.id)
      );
    }
  }

  return megaCors(Object.assign({ dryRun: false, noPush, kvSaved: store.hasKv }, result), 200);
}
