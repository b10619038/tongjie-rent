// Network-level location of the caller (from Cloudflare's own IP data). City/region is
// only approximate, especially on mobile carriers; the app labels it that way.
import { rateHit, tooMany } from "../_rate.js";

export async function onRequestGet({ request }) {
  if (rateHit(request, "netloc", 30, 60000)) return tooMany(60000);
  const cf = request.cf || {};
  const body = {
    country: cf.country || "",
    region: cf.region || "",
    city: cf.city || "",
    isp: cf.asOrganization || "",
    asn: cf.asn || 0
  };
  return new Response(JSON.stringify(body), {
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" }
  });
}
