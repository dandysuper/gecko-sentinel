// Cloudflare Worker "apeguard-proxy" - route apeguard.jebus.bond/*
// 1) Catalyst's edge routes by Host and 404s foreign Hosts -> fetch the real AppSail host.
// 2) Catalyst's edge answers CORS preflight (OPTIONS) with 200 but NO CORS headers, which breaks
//    browser Blinks clients (dial.to) -> answer OPTIONS here with the Solana Actions CORS headers.
// 3) Pass the real client IP to the origin under a shared secret (env.EDGE_SECRET, a Worker secret binding).
//    Client-supplied x-apeguard-* headers are always overwritten/removed, so they can't be spoofed.
const ORIGIN = "apeguard-10134709673.development.catalystappsail.com";
const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, OPTIONS",
  "access-control-allow-headers": "Content-Type, Authorization, Content-Encoding, Accept-Encoding, X-Accept-Action-Version, X-Accept-Blockchain-Ids",
  "access-control-expose-headers": "X-Action-Version, X-Blockchain-Ids",
  "access-control-max-age": "86400",
};
export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
    const url = new URL(request.url);
    url.hostname = ORIGIN;
    url.protocol = "https:";
    url.port = "";
    const headers = new Headers(request.headers);
    headers.delete("x-apeguard-client-ip");
    headers.delete("x-apeguard-edge-secret");
    const ip = request.headers.get("cf-connecting-ip");
    if (env.EDGE_SECRET && ip) {
      headers.set("x-apeguard-client-ip", ip);
      headers.set("x-apeguard-edge-secret", env.EDGE_SECRET);
    }
    // Catalyst AppSail does not forward HEAD to the Node process (it returns 200 JSON).
    // Fetch GET instead and drop the body so HEAD /style.css is text/css, never JSON.
    const head = request.method === "HEAD";
    const up = await fetch(new Request(url, { method: head ? "GET" : request.method, headers, body: head ? undefined : request.body, redirect: "manual" }));
    const h = new Headers(up.headers);
    for (const [k, v] of Object.entries(CORS)) if (!h.has(k)) h.set(k, v);
    return new Response(head ? null : up.body, { status: up.status, headers: h });
  },
};
