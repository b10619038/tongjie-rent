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
    payerLast5: /^\d{5}$/.test(payerLast5) ? payerLast5 : ""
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
  } else if (!dep.payerLast5) {
    const named = megaNameHits(state, dep);
    if (named.length === 1) {
      const { room, t } = named[0];
      const due = xferRentDue(t, room, ym);
      const alreadyPaid = xferPaidYm(t, ym);
      const whenStr = txDate + " " + (txTime ? txTime.slice(0, 5) : "00:00");
      if (!alreadyPaid && due > 0 && amtRounded === due) {
        entry = Object.assign({}, baseEntry, {
          status: "matched",
          reason: "remark_name_match",
          roomNo: String(room.no),
          tenantId: t.id,
          tenantName: t.name || "",
          forYm: ym,
          remarkName: String(dep.payerRaw || "")
        });
        if (apply) {
          if (!state.paidMarks || typeof state.paidMarks !== "object") state.paidMarks = {};
          t.paid = true;
          t.paidVia = "mega-auto";
          t.paidAt = whenStr;
          t.paidTouched = true;
          t.paidYm = ym;
          t.remitOn = txDate;
          t.edited = true;
          t.editedAt = now;
          state.paidMarks[t.id] = { paid: true, paidAt: whenStr, paidVia: "mega-auto", paidYm: ym, editedAt: now, name: t.name || "" };
          pushMegaBook(state, entry, room.no, t.name || "", "");
          mutated = true;
        }
      } else {
        entry = Object.assign({}, baseEntry, {
          status: "unmatched",
          reason: alreadyPaid ? "remark_name_already_paid" : "amount_mismatch",
          expectedAmount: due,
          roomNo: String(room.no),
          tenantId: t.id,
          tenantName: t.name || "",
          remarkName: String(dep.payerRaw || ""),
          candidates: [{ no: String(room.no), tenantId: t.id, name: t.name || "", expected: due, prepay: !!alreadyPaid }]
        });
      }
    } else {
      entry = Object.assign({}, baseEntry, {
        status: "unmatched",
        reason: named.length > 1 ? "multiple_remark_names" : "no_payer_last5",
        candidates: named.length > 1 ? named.map(x => ({ no: x.no, tenantId: x.t.id, name: x.t.name || "" })) : amountCandidates(state, dep.amount, ym, txDate)
      });
    }
  } else {
    const pairs = activeStudioPairs(state).filter(p => bankTails(p.t).includes(dep.payerLast5));
    const primaryNos = [...new Set(pairs.map(p => payPrimaryRoom(p.room.no)))];

    if (primaryNos.length === 0) {
      entry = Object.assign({}, baseEntry, {
        status: "unmatched",
        reason: "no_last5_match",
        candidates: amountCandidates(state, dep.amount, ym, txDate)
      });
    } else if (primaryNos.length > 1) {
      const cands = primaryNos.map(no => {
        const pr = primaryPairFor(state, no);
        return pr ? { no, tenantId: pr.t.id, name: pr.t.name || "", expected: xferRentDue(pr.t, pr.room, ym) } : { no, name: "" };
      });
      entry = Object.assign({}, baseEntry, {
        status: "unmatched",
        reason: "multiple_last5_matches",
        candidates: cands
      });
    } else {
      const pno = primaryNos[0];
      const prim = primaryPairFor(state, pno) || pairs[0];
      const { room, t } = prim;
      const alreadyPaid = xferPaidYm(t, ym);
      const whenStr = txDate + " " + (txTime ? txTime.slice(0, 5) : "00:00");

      if (!alreadyPaid) {
        const due = xferRentDue(t, room, ym);
        if (due > 0 && amtRounded === due) {
          groupRooms = payGroupOf(room.no);
          entry = Object.assign({}, baseEntry, {
            status: "matched",
            reason: "exact_match",
            roomNo: String(room.no),
            tenantId: t.id,
            tenantName: t.name || "",
            forYm: ym,
            groupRooms
          });
          if (apply) {
            if (!state.paidMarks || typeof state.paidMarks !== "object") state.paidMarks = {};
            for (const gno of groupRooms) {
              const groom = (state.rooms || []).find(r => r && String(r.no) === String(gno) && !r.demo && r.kind !== "factory");
              const gt = groom && (state.tenants || []).find(x => x && x.roomId === groom.id && !x.former && !x.incoming && !x.demo && !x.prospect && !x.applyPending);
              if (!gt) continue;
              gt.paid = true;
              gt.paidVia = "mega-auto";
              gt.paidAt = whenStr;
              gt.paidTouched = true;
              gt.paidYm = ym;
              gt.remitOn = txDate;
              gt.edited = true;
              gt.editedAt = now;
              state.paidMarks[gt.id] = {
                paid: true,
                paidAt: whenStr,
                paidVia: "mega-auto",
                paidYm: ym,
                editedAt: now,
                name: gt.name || ""
              };
            }
            pushMegaBook(state, entry, room.no, t.name || "", "");
            pushMegaAudit(state, now, whenStr, "自動標已繳", room.no + " " + (t.name || "") + " NT$" + amtRounded + "（後五碼 " + dep.payerLast5 + "）");
            mutated = true;
          }
        } else {
          entry = Object.assign({}, baseEntry, {
            status: "unmatched",
            reason: "amount_mismatch",
            expectedAmount: due,
            candidates: [{ no: String(room.no), tenantId: t.id, name: t.name || "", expected: due }]
          });
        }
      } else {
        // Current month already paid -> check prepayment rule (2026-11-30)
        const nextYm = earlyPayFor(state, room.no, dep.amount, txDate);
        if (sameDayRecorded(t, txDate)) {
          entry = Object.assign({}, baseEntry, {
            status: "unmatched",
            reason: "possible_duplicate_same_day",
            candidates: [{ no: String(room.no), tenantId: t.id, name: t.name || "", expected: xferRentDue(t, room, nextYmStr(ym)), prepay: true }]
          });
        } else if (nextYm) {
          const invoiceDate = nextYm + "-01";
          groupRooms = payGroupOf(room.no);
          entry = Object.assign({}, baseEntry, {
            status: "matched_prepaid",
            reason: "exact_prepaid_match",
            roomNo: String(room.no),
            tenantId: t.id,
            tenantName: t.name || "",
            forYm: nextYm,
            invoiceDate,
            groupRooms
          });
          if (apply) {
            for (const gno of groupRooms) {
              const groom = (state.rooms || []).find(r => r && String(r.no) === String(gno) && !r.demo && r.kind !== "factory");
              const gt = groom && (state.tenants || []).find(x => x && x.roomId === groom.id && !x.former && !x.incoming && !x.demo && !x.prospect && !x.applyPending);
              if (!gt) continue;
              if (!Array.isArray(gt.prepaidYm)) gt.prepaidYm = [];
              if (!gt.prepaidYm.includes(nextYm)) gt.prepaidYm.push(nextYm);
              if (!gt.prepaidOn || typeof gt.prepaidOn !== "object") gt.prepaidOn = {};
              gt.prepaidOn[nextYm] = txDate;
              if (!gt.prepaidCountOn || typeof gt.prepaidCountOn !== "object") gt.prepaidCountOn = {};
              gt.prepaidCountOn[nextYm] = invoiceDate;
              gt.edited = true;
              gt.editedAt = now;
            }
            pushMegaBook(state, entry, room.no, t.name || "", nextYm);
            pushMegaAudit(state, now, whenStr, "自動記預繳", room.no + " " + (t.name || "") + " 預繳 " + nextYm + " NT$" + amtRounded + "（實轉 " + txDate + "，發票日 " + invoiceDate + "）");
            mutated = true;
          }
        } else {
          const nextDue = xferRentDue(t, room, nextYmStr(ym));
          entry = Object.assign({}, baseEntry, {
            status: "unmatched",
            reason: "already_paid_amount_mismatch",
            expectedAmount: nextDue,
            candidates: [{ no: String(room.no), tenantId: t.id, name: t.name || "", expected: nextDue, prepay: true }]
          });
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
