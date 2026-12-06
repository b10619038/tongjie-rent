// 2624: tiny per-client rate limit shared by the Pages functions (underscore file: not a route).
// In-memory per isolate, so it is a safety net against a runaway window, not an exact global quota.
const buckets = new Map();
export function rateHit(request, bucket, max, windowMs) {
  const ip = (request && request.headers && request.headers.get("cf-connecting-ip")) || "x";
  const key = bucket + "|" + ip;
  const now = Date.now();
  let e = buckets.get(key);
  if (!e || now - e.t0 > windowMs) { e = { t0: now, n: 0, w: windowMs }; buckets.set(key, e); }
  e.n += 1;
  if (buckets.size > 1000) { for (const [k, v] of buckets) if (now - v.t0 > v.w) buckets.delete(k); }
  return e.n > max;
}
export function tooMany(windowMs) {
  return new Response(JSON.stringify({ ok: false, error: "rate" }), {
    status: 429,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "Retry-After": String(Math.max(1, Math.ceil((windowMs || 10000) / 1000))),
      "Access-Control-Allow-Origin": "*"
    }
  });
}
