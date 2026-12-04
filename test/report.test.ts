import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { startServer } from "../src/server/server.js";
import { MINT } from "./fixtures/data.js";
import { setup } from "./fixtures/swap.js";

let server: Server;
let base: string;

beforeAll(async () => {
  const { deps } = setup();
  server = await startServer(
    {
      ...deps,
      publicBaseUrl: "https://apeguard.test",
      assetVersion: "testv1",
      limits: { analyzePerMin: 100, preparePerMin: 100, maxInFlight: 4, cacheTtlMs: 0, maxAmountSol: 1 },
    },
    0,
  );
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => {
  server.close();
});

describe("GET /r/<mint> short report redirect", () => {
  it("redirects valid base58 Solana mint with 302 to /report?mint=<mint>", async () => {
    const res = await fetch(`${base}/r/${MINT}`, { redirect: "manual" });
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe(`/report?mint=${MINT}`);
    expect(res.headers.get("cache-control")).toMatch(/no-store/);
  });

  it("answers HEAD /r/<mint> with 302 and empty body", async () => {
    const res = await fetch(`${base}/r/${MINT}`, { method: "HEAD", redirect: "manual" });
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe(`/report?mint=${MINT}`);
    expect((await res.text()).length).toBe(0);
  });

  it("returns 400 for invalid or malformed mints", async () => {
    for (const bad of ["", "not-a-mint", "123", "0OIl_invalid", `${MINT}/extra`]) {
      const res = await fetch(`${base}/r/${bad}`, { redirect: "manual" });
      expect(res.status, `expected 400 for /r/${bad}`).toBe(400);
      const body = (await res.json()) as { message: string };
      expect(body.message).toMatch(/valid Solana address/i);
    }
  });

  it("does not match POST /r/<mint>", async () => {
    const res = await fetch(`${base}/r/${MINT}`, { method: "POST", redirect: "manual" });
    expect(res.status).toBe(404);
  });
});

describe("GET /report standalone verdict page", () => {
  it("serves /report and /report.html with strict CSP_PAGE and static OG/Twitter metadata", async () => {
    for (const path of ["/report", "/report.html", `/report?mint=${MINT}`]) {
      const res = await fetch(`${base}${path}`);
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toMatch(/^text\/html/);
      expect(res.headers.get("cache-control")).toMatch(/no-store/);
      expect(res.headers.get("x-content-type-options")).toBe("nosniff");

      const csp = res.headers.get("content-security-policy") ?? "";
      expect(csp).toContain("default-src 'self'");
      expect(csp).toContain("script-src 'self'");
      expect(csp).toContain("style-src 'self'");
      expect(csp).not.toContain("'unsafe-inline'");
      expect(csp).toContain("font-src 'self'");
      expect(csp).toContain("frame-ancestors 'none'");
      expect(csp).toContain("base-uri 'self'");

      const html = await res.text();
      expect(html).toContain("<title>ApeGuard verdict report</title>");
      expect(html).toContain('property="og:title" content="ApeGuard verdict report"');
      expect(html).toContain('property="og:description"');
      expect(html).toContain('property="og:image" content="https://apeguard.test/og.png?v=testv1"');
      expect(html).toContain('name="twitter:card" content="summary_large_image"');
      expect(html).toContain('name="twitter:image" content="https://apeguard.test/og.png?v=testv1"');
      expect(html).not.toContain("__ASSET_V__");
      expect(html).not.toContain("__PUBLIC_BASE__");
      expect(html).toContain("/report.js?v=testv1");
      expect(html).toContain("/report.css?v=testv1");

      // Strict CSP hygiene: no inline <style>, no inline <script> bodies, no style="", no on* handlers
      expect(html).not.toMatch(/<style[\s>]/i);
      expect(html).not.toMatch(/\sstyle\s*=/i);
      expect(html).not.toMatch(/\son[a-z]+\s*=/i);
      const inlineScripts = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)].filter(
        ([, attrs, body]) => !/\bsrc\s*=/.test(attrs ?? "") || (body ?? "").trim().length > 0,
      );
      expect(inlineScripts).toHaveLength(0);
    }
  });

  it("serves /report.js and /report.css cleanly and answers HEAD without JSON", async () => {
    const js = await fetch(`${base}/report.js`);
    expect(js.status).toBe(200);
    expect(js.headers.get("content-type")).toMatch(/^text\/javascript/);
    const jsText = await js.text();
    expect(jsText).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|setAttribute\(\s*["']style["']/);
    expect(jsText).toContain("/api/analyze?");
    expect(jsText).toContain("/blink?mint=");
    expect(jsText).toContain("solana-action:");
    expect(jsText).toContain("/api/actions/swap?mint=");
    expect(jsText).toContain("Copy link");
    expect(jsText).toContain("Open Blink preview");
    expect(jsText).toContain("Copy Blink URL");
    expect(jsText).toContain("Check again");

    const css = await fetch(`${base}/report.css`);
    expect(css.status).toBe(200);
    expect(css.headers.get("content-type")).toMatch(/^text\/css/);
    expect(await css.text()).toContain(".rp-main");

    for (const path of ["/report", "/report.js", "/report.css"]) {
      const head = await fetch(`${base}${path}`, { method: "HEAD" });
      expect(head.status).toBe(200);
      expect(head.headers.get("content-type")).not.toMatch(/json/);
      expect((await head.text()).length).toBe(0);
    }
  });
});
