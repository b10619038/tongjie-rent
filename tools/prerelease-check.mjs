// Pre-release request-budget check (APP-40). Loads the main pages of the App in headless Chromium for SECS seconds
// (default 60) with every network call mocked, counts the requests each window makes and FAILS if any budget is exceeded.
//   node tools/prerelease-check.mjs            (from the repo root; needs the `playwright` package, or PLAYWRIGHT_PATH=/path/to/playwright)
//   SECS=60 BASE=http://127.0.0.1:8811/        (optional: test an already served copy instead of the built-in static server)
// Scenarios run in parallel: guest/login page, tenant home, tenant pay page in the trigger state (unpaid, LINE proof complete),
// tenant pay page paid, admin dashboard, admin tenants, and a hidden window.
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SECS = Number(process.env.SECS || 60);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
import { createRequire } from "node:module";
let pw;
try { pw = createRequire(import.meta.url)("playwright"); } catch { pw = createRequire(import.meta.url)(process.env.PLAYWRIGHT_PATH || "/workspace/tj-perf/node_modules/playwright"); }
const chromium = pw.chromium;

let BASE = process.env.BASE || "";
let server = null;
if (!BASE) {
  const types = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".json": "application/json", ".svg": "image/svg+xml", ".png": "image/png", ".woff2": "font/woff2" };
  server = http.createServer((req, res) => {
    let p = decodeURIComponent(new URL(req.url, "http://x").pathname);
    if (p === "/") p = "/index.html";
    const f = path.join(ROOT, p);
    if (!f.startsWith(ROOT) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.writeHead(404); res.end(); return; }
    res.writeHead(200, { "content-type": types[path.extname(f)] || "application/octet-stream", "cache-control": "no-store" });
    fs.createReadStream(f).pipe(res);
  });
  await new Promise(r => server.listen(0, "127.0.0.1", r));
  BASE = "http://127.0.0.1:" + server.address().port + "/";
}

// budgets over the whole window; the App's own steady rhythm is ~15 per minute for each 4s poller
const scale = SECS / 60;
const B = n => Math.ceil(n * scale);
const BUDGET = {
  total: B(150),          // every request to anything that is not a static file of the App
  binds: B(30),           // worker /binds + Pages /line-binds (the pay-page poll is capped at 24 checks)
  state: B(30),           // worker /api/state
  ann: B(25),             // Pages /api/ann
  build: B(40),           // index.html build poll + /api/build + min-client
  renders: B(40)
};
const HIDDEN_TOTAL = B(12);

function classify(u) {
  if (/workers\.dev\/binds|\/line-binds/.test(u)) return "binds";
  if (/workers\.dev\/api\/state/.test(u)) return "state";
  if (/\/api\/ann/.test(u)) return "ann";
  if (/\/api\/mfill/.test(u)) return "mfill";
  if (/\/api\/build|nocache=1|min-client\.json/.test(u)) return "build";
  return "other";
}
const pickTenant = `
  const t = (state.tenants || []).find(x => x && !x.former && !x.incoming && !x.demo && x.roomId && String(x.name || "").length >= 2);
  const r = (state.rooms || []).find(x => x && x.id === t.roomId);
  ui.role = "tenant"; ui.tenantId = t.id; ui.adminCode = ""; ui.tenantLook = false;`;
const unpaid = `t.paid = false; delete t.paidYm; delete t.paidVia; delete t.remitOn; delete t.prepaidYm; t.lineProofYm = ""; t.payToldYm = "";`;
const SCENARIOS = [
  { name: "guest / login page", setup: `` },
  { name: "tenant home", setup: pickTenant + ` ui.page = "home"; render();` },
  { name: "tenant pay page, paid", setup: pickTenant + ` t.paid = true; t.paidYm = payYmNow(); t.paidAt = "2026-12-06 10:00"; t.paidVia = "app"; ui.page = "pay"; render();` },
  { name: "tenant pay page, TRIGGER STATE (unpaid, LINE proof complete)", setup: pickTenant + unpaid + `
      ui.lineBinds = { payProofs: { [String(r.no)]: { ym: payYmNow(), hasText: true, hasImage: true } }, byRoom: {}, payRooms: {} };
      window.pullCloud = async function () { return false; }; ui.page = "pay"; render(); armLinePayProofPoll();` },
  { name: "tenant pay page, unpaid, no proof", setup: pickTenant + unpaid + ` ui.lineBinds = { payProofs: {}, byRoom: {}, payRooms: {} }; ui.page = "pay"; render(); armLinePayProofPoll();` },
  { name: "admin dashboard", setup: `ui.role = "admin"; ui.page = "dash"; render();` },
  { name: "admin tenants", setup: `ui.role = "admin"; ui.page = "tenants"; render();` },
  { name: "move-in page (form poll)", limits: { total: B(220) }, setup: `ui.role = "admin"; ui.page = "move-in"; try { ensureMoveIn().shareId = "prechk1"; } catch {} render(); ui.page = "move-in"; startMoveFillPoll();` },
  { name: "hidden window (tenant pay page, trigger state)", hidden: true, setup: pickTenant + unpaid + `
      ui.lineBinds = { payProofs: { [String(r.no)]: { ym: payYmNow(), hasText: true, hasImage: true } }, byRoom: {}, payRooms: {} };
      ui.page = "pay"; render(); armLinePayProofPoll();` }
];

async function run(browser, sc) {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 780 }, locale: "zh-TW", timezoneId: "Asia/Taipei", serviceWorkers: "block" });
  const counts = { total: 0, binds: 0, state: 0, ann: 0, build: 0, mfill: 0, other: 0 };
  let counting = false;
  await ctx.route("**/*", route => {
    const u = route.request().url();
    const isLocal = u.startsWith(BASE);
    const isApi = /\/line-binds|\/api\/|\/line-faces|min-client\.json|nocache=1/.test(u);
    if (isLocal && !isApi) return route.continue();
    if (!isLocal && !/workers\.dev|tongjie-app\.pages\.dev/.test(u)) return route.fulfill({ status: 204, body: "" });
    if (counting) { counts.total++; const k = classify(u); counts[k]++; if ((k === "other" || process.env.VERBOSE === "all") && process.env.VERBOSE) console.log("   " + k + ":", u.slice(0, 110), new Date().toISOString().slice(17, 23)); }
    const body = /\/binds|\/line-binds/.test(u) ? JSON.stringify({ byRoom: {}, payProofs: {}, payRooms: {} }) : /min-client/.test(u) ? '{"min":0}' : /nocache=1/.test(u) ? "<html><script src=\"/app.js?v=0\"></script></html>" : "{}";
    return route.fulfill({ status: 200, headers: { "access-control-allow-origin": "*", "content-type": /nocache/.test(u) ? "text/html" : "application/json" }, body });
  });
  const page = await ctx.newPage();
  const errs = [];
  page.on("pageerror", e => errs.push(String(e && e.message || e).slice(0, 80)));
  await page.goto(BASE, { waitUntil: "load", timeout: 60000 });
  await page.waitForFunction(() => typeof render === "function" && typeof state !== "undefined" && state && state.tenants, null, { timeout: 60000 });
  await page.waitForTimeout(1500);
  await page.evaluate(() => { window.__renders = 0; const o = window.renderNow; if (o) window.renderNow = function () { window.__renders++; return o.apply(this, arguments); }; });
  await page.evaluate(new Function(sc.setup));
  if (sc.hidden) {
    await page.evaluate(() => {
      Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "hidden" });
      Object.defineProperty(document, "hidden", { configurable: true, get: () => true });
      document.dispatchEvent(new Event("visibilitychange"));
    });
  }
  await page.waitForTimeout(500);
  counting = true;
  await page.waitForTimeout(SECS * 1000);
  counting = false;
  const renders = await page.evaluate(() => window.__renders || 0);
  await ctx.close();
  return { counts, renders, errs };
}

const browser = await chromium.launch({ headless: true });
let fails = 0;
const results = await Promise.all(SCENARIOS.filter(sc => !process.env.ONLY || sc.name.includes(process.env.ONLY)).map(sc => run(browser, sc).then(r => ({ sc, r }), e => ({ sc, e }))));
for (const { sc, r, e } of results) {
  if (e) { fails++; console.log("FAIL", sc.name, "-", String(e.message || e).slice(0, 120)); continue; }
  const c = r.counts;
  const bad = [];
  if (sc.hidden) { if (c.total > HIDDEN_TOTAL) bad.push("total " + c.total + " > " + HIDDEN_TOTAL); }
  else {
    const lim = Object.assign({}, BUDGET, sc.limits || {});
    for (const k of ["total", "binds", "state", "ann", "build"]) if (c[k] > lim[k]) bad.push(k + " " + c[k] + " > " + lim[k]);
    if (r.renders > BUDGET.renders) bad.push("renders " + r.renders + " > " + BUDGET.renders);
  }
  console.log((bad.length ? "FAIL " : "ok   ") + sc.name + "  " + JSON.stringify(c) + " renders=" + r.renders + (bad.length ? "  <- " + bad.join(", ") : ""));
  if (bad.length) fails++;
}
await browser.close();
if (server) server.close();
console.log(fails ? "PRERELEASE CHECK FAILED (" + fails + ")" : "PASS prerelease-check (" + SECS + "s per page, budgets scaled)");
process.exit(fails ? 1 : 0);
