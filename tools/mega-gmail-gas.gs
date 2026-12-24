/**
 * 統潔開發有限公司 — 兆豐銀行即時入帳通知「零 AI 全自動對帳」Google Apps Script
 * 適用信箱：jie59056503@gmail.com
 *
 * 【啟用步驟】
 * 1. 用 jie59056503@gmail.com 登入 https://script.google.com → 建立新專案 → 貼上本檔案全部內容並存檔。
 * 2. 點左側「專案設定（齒輪圖示）」→ 最下方「指令碼屬性」→ 新增屬性：
 *    - 屬性名稱：MEGA_TOKEN
 *    - 屬性值：  你在 Cloudflare Pages 設定的 MEGA_WEBHOOK_TOKEN
 * 3. 回到編輯器，上方函式選單先選 testParseLatest 按「執行」（完成 Google 授權並測試解析，不寫入資料）。
 * 4. 確認測試輸出 ok: true 後，選 setupTrigger 按「執行」，就會每 5 分鐘自動檢查並對帳！
 */

const MEGA_ENDPOINT = "https://tongjie-app.pages.dev/api/mega-deposit";
const SYNCED_LABEL_NAME = "MegaSynced";
const SEARCH_QUERY = 'from:service@emailer.megabank.com.tw subject:"所有管道即時入帳通知" -label:' + SYNCED_LABEL_NAME + " newer_than:7d";

function getMegaToken_() {
  const tok = PropertiesService.getScriptProperties().getProperty("MEGA_TOKEN");
  if (!tok || !String(tok).trim()) {
    throw new Error("尚未設定指令碼屬性 MEGA_TOKEN（請到左側「專案設定 → 指令碼屬性」新增）");
  }
  return String(tok).trim();
}

function getOrCreateLabel_(name) {
  return GmailApp.getUserLabelByName(name) || GmailApp.createLabel(name);
}

function parseMegaHtml_(html) {
  const plain = String(html || "")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<\s*br\s*\/?>/gi, "\n")
    .replace(/<\s*\/(?:tr|p|div|li|h[1-6])\s*>/gi, "\n")
    .replace(/<\s*\/(?:td|th)\s*>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/\r/g, "\n");

  const mNotice = plain.match(/通知序號\s*[:：]\s*([A-Z0-9_-]+)/i);
  const mDataTime = plain.match(/資料時間\s*[:：]\s*(\d{2,4})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日(?:\s*(\d{1,2}:\d{2}(?::\d{2})?))?/);
  const mPostDate = plain.match(/入帳日\s*[:：]\s*(\d{2,4})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日/);
  const mAcc = plain.match(/入帳帳號\s*[:：]\s*([0-9-]+)/);
  const mCurr = plain.match(/入帳幣別\s*[:：]\s*([A-Z]{3})/i);
  const mAmt = plain.match(/入帳金額\s*[:：]\s*([0-9,]+(?:\.\d+)?)/);
  const mPayer = plain.match(/付款人\s*[:：]\s*([^\n]+)/);

  function toIso(y, m, d) {
    const yn = Number(y);
    const year = yn < 1911 ? yn + 1911 : yn;
    return String(year).padStart(4, "0") + "-" + String(Number(m)).padStart(2, "0") + "-" + String(Number(d)).padStart(2, "0");
  }

  let txDate = "";
  let txTime = "";
  if (mDataTime) {
    txDate = toIso(mDataTime[1], mDataTime[2], mDataTime[3]);
    txTime = mDataTime[4] ? mDataTime[4].trim() : "";
  } else if (mPostDate) {
    txDate = toIso(mPostDate[1], mPostDate[2], mPostDate[3]);
  }

  const payerRaw = mPayer ? mPayer[1].trim() : "";
  let payerBankCode = "";
  let payerLast5 = "";
  const hm = payerRaw.match(/^(\d{3})\s*[-－—_]\s*(\d{5,})$/);
  if (hm) {
    payerBankCode = hm[1];
    payerLast5 = hm[2].slice(-5);
  } else {
    const digits = payerRaw.replace(/\D+/g, "");
    if (digits.length >= 5) payerLast5 = digits.slice(-5);
  }

  return {
    noticeId: mNotice ? mNotice[1].trim() : "",
    txDate: txDate,
    txTime: txTime,
    toAccount: mAcc ? mAcc[1].replace(/\D+/g, "") : "",
    currency: mCurr ? mCurr[1].toUpperCase() : "TWD",
    amount: mAmt ? Number(mAmt[1].replace(/,/g, "")) : 0,
    payerRaw: payerRaw,
    payerBankCode: payerBankCode,
    payerLast5: payerLast5
  };
}

function postMegaDeposit_(payload, token) {
  const res = UrlFetchApp.fetch(MEGA_ENDPOINT, {
    method: "post",
    contentType: "application/json; charset=utf-8",
    headers: { "X-Mega-Token": token },
    payload: JSON.stringify(payload),
    muteHttpExceptions: true
  });
  const code = res.getResponseCode();
  const text = res.getContentText();
  let json = null;
  try { json = JSON.parse(text); } catch (e) {}
  return { code: code, json: json, text: text };
}

/**
 * 排程主函式：每 5 分鐘自動檢查新的兆豐入帳通知信並送到公司 App 後端對帳。
 */
function checkMegaDeposits() {
  const token = getMegaToken_();
  const label = getOrCreateLabel_(SYNCED_LABEL_NAME);
  const threads = GmailApp.search(SEARCH_QUERY, 0, 30);
  if (!threads.length) return;

  for (let i = 0; i < threads.length; i++) {
    const thread = threads[i];
    const messages = thread.getMessages();
    let allOk = true;

    for (let j = 0; j < messages.length; j++) {
      const msg = messages[j];
      const html = msg.getBody();
      const parsed = parseMegaHtml_(html);
      const payload = Object.assign({}, parsed, { html: html });
      const r = postMegaDeposit_(payload, token);
      if (r.code !== 200 || !r.json || !r.json.ok) {
        Logger.log("送出失敗 noticeId=" + parsed.noticeId + " HTTP=" + r.code + " body=" + r.text);
        allOk = false;
      } else {
        Logger.log("已處理 noticeId=" + parsed.noticeId + " status=" + r.json.status + " reason=" + (r.json.reason || ""));
      }
    }

    if (allOk) {
      thread.addLabel(label);
    }
  }
}

/**
 * 測試函式：抓取最新一封兆豐入帳通知信，解析並以 dryRun: true 呼叫後端（不會改動雲端資料、不會貼標籤）。
 */
function testParseLatest() {
  const token = getMegaToken_();
  const threads = GmailApp.search('from:service@emailer.megabank.com.tw subject:"所有管道即時入帳通知"', 0, 1);
  if (!threads.length) {
    Logger.log("信箱中找不到兆豐即時入帳通知信。");
    return;
  }
  const msg = threads[0].getMessages().slice(-1)[0];
  const html = msg.getBody();
  const parsed = parseMegaHtml_(html);
  Logger.log("解析結果：" + JSON.stringify(parsed));
  const r = postMegaDeposit_(Object.assign({}, parsed, { html: html, dryRun: true }), token);
  Logger.log("後端 dryRun 回應（HTTP " + r.code + "）：" + r.text);
}

/**
 * 一鍵安裝每 5 分鐘自動執行的時間觸發器（重複執行會先清掉舊的，不會重複安裝）。
 */
function setupTrigger() {
  const triggers = ScriptApp.getProjectTriggers();
  for (let i = 0; i < triggers.length; i++) {
    if (triggers[i].getHandlerFunction() === "checkMegaDeposits") {
      ScriptApp.deleteTrigger(triggers[i]);
    }
  }
  ScriptApp.newTrigger("checkMegaDeposits")
    .timeBased()
    .everyMinutes(5)
    .create();
  Logger.log("已安裝每 5 分鐘自動執行 checkMegaDeposits 的排程！");
}
