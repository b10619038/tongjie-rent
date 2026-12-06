import { cors, getBinds, getBindsCached, keyOk, publicBinds, recoverLineBinds, kickRecover, adminBindXfer, adminDismissXfer } from "./_pay.js";
import { rateHit, tooMany } from "./_rate.js";

export async function onRequest(context) {
  const request = context.request;
  if (request.method === "OPTIONS") return cors("", 204);
  if (request.method === "POST") {
    if (!keyOk(request)) return cors({ error: "key" }, 403);
    if (rateHit(request, "binds-post", 20, 60000)) return tooMany(60000);
    try {
      let body = null;
      try { body = await request.clone().json(); } catch {}
      if (body && body.action === "bindXfer") return cors(await adminBindXfer(body.ref, body.room));
      if (body && body.action === "dismissXfer") return cors(await adminDismissXfer(body.ref));
      const out = await recoverLineBinds();
      return cors(Object.assign({ workerVer: "0239" }, out));
    } catch (e) {
      return cors({ ok: false, error: String((e && e.message) || e) }, 500);
    }
  }
  if (request.method !== "GET") return cors({ ok: true });
  if (!keyOk(request)) return cors({ error: "key" }, 403);
  if (rateHit(request, "binds", 40, 10000)) return tooMany(10000);
  if (context.waitUntil) context.waitUntil(kickRecover());
  const data = await getBindsCached();
  return cors(Object.assign(publicBinds(data), { workerVer: "0239" }));
}
