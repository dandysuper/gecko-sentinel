import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import { startServer } from "../src/server/server.js";
import { setup } from "./fixtures/swap.js";

const ROOT = resolve(import.meta.dirname, "..");
const read = (rel: string) => readFileSync(resolve(ROOT, rel), "utf8");

/** Extract every CoinGecko endpoint path registered via `this.client.get(...)` in endpoints.ts. */
function extractCoinGeckoEndpoints(src: string): string[] {
  const calls = [...src.matchAll(/this\.client\.get\(([\s\S]*?)\);/g)];
  const out: string[] = [];
  for (const [, args] of calls) {
    const quoted = [...(args ?? "").matchAll(/"(\/[^"]+)"/g)].map((m) => m[1]!);
    if (quoted.length) {
      const canonical = quoted[quoted.length - 1]!
        .replace(/\{network(?:_id)?\}/g, "solana")
        .replace(/\{token_address\}/g, "{address}");
      out.push(canonical);
    }
  }
  return [...new Set(out)];
}

describe("site HTML, CSP, navigation & attribution", () => {
  const html = read("public/index.html");

  it("includes every top-level section anchor and matching nav link in order", () => {
    const sections = [
      ["check", "Check"],
      ["agent", "Agent"],
      ["wallet", "Wallet"],
      ["discover", "Discover"],
      ["watchlist", "Watchlist"],
      ["how", "How it works"],
      ["blink", "Blink"],
      ["data", "Data"],
    ] as const;

    for (const [id] of sections) {
      expect(html, `missing <section id="${id}">`).toMatch(new RegExp(`<section[^>]*\\bid="${id}"`));
    }

    const navMatch = html.match(/<nav\b[^>]*id="navLinks"[^>]*>([\s\S]*?)<\/nav>/);
    expect(navMatch, "missing <nav id=\"navLinks\">").not.toBeNull();
    const navLinks = [...(navMatch?.[1] ?? "").matchAll(/<a\s+href="#([^"]+)">([^<]+)<\/a>/g)].map((m) => [m[1], m[2]]);
    expect(navLinks).toEqual(sections.map(([id, label]) => [id, label]));

    expect(html).toContain('id="navMenuBtn"');
    expect(html).toContain('aria-controls="navLinks"');
    expect(html).toContain('src="/nav.js?v=__ASSET_V__"');
  });

  it("preserves all feature module mount roots and updated How it works pillars", () => {
    for (const rootId of ["agentRoot", "portfolioSummary", "discoverRoot", "watchlistRoot", "verdictExtras"]) {
      expect(html, `missing #${rootId}`).toContain(`id="${rootId}"`);
    }
    const how = html.match(/<section[^>]*id="how"[^>]*>([\s\S]*?)<\/section>/)?.[1] ?? "";
    expect(how).toContain("<h3>Agent</h3>");
    expect(how).toContain("<h3>Policy</h3>");
    expect(how).toContain("<h3>Wallet</h3>");
  });

  it("satisfies strict CSP (no inline scripts, styles, style attributes, or on* handlers)", () => {
    const scriptTags = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)];
    expect(scriptTags.length).toBeGreaterThan(0);
    for (const [, attrs, body] of scriptTags) {
      expect(attrs, "script tag must load external src").toMatch(/\bsrc="\/[^"]+"/);
      expect(body?.trim() ?? "", "script tag must have empty body").toBe("");
    }
    expect(html).not.toMatch(/<style\b/i);
    expect(html).not.toMatch(/\bstyle\s*=/i);
    expect(html).not.toMatch(/\son[a-z]+\s*=/i);
  });

  it("keeps CoinGecko & GeckoTerminal attribution intact in footer and data section", () => {
    const footer = html.match(/<footer\b[^>]*>([\s\S]*?)<\/footer>/)?.[1] ?? "";
    expect(footer).toContain("Market data by CoinGecko API &amp; GeckoTerminal.");
    const dataSec = html.match(/<section[^>]*id="data"[^>]*>([\s\S]*?)<\/section>/)?.[1] ?? "";
    expect(dataSec).toContain("CoinGecko API");
    expect(dataSec).toContain("GeckoTerminal");
  });
});

describe("nav.js static delivery & safety", () => {
  it("uses IntersectionObserver, avoids innerHTML, and is served on GET/HEAD /nav.js", async () => {
    const navJs = read("public/nav.js");
    expect(navJs).toContain("IntersectionObserver");
    expect(navJs).not.toContain("innerHTML");

    const { deps } = setup();
    const server = await startServer({ ...deps, publicBaseUrl: "https://apeguard.test" }, 0);
    try {
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const res = await fetch(base + "/nav.js");
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toMatch(/^text\/javascript/);
      expect(await res.text()).toContain("IntersectionObserver");

      const head = await fetch(base + "/nav.js", { method: "HEAD" });
      expect(head.status).toBe(200);
      expect(head.headers.get("content-type")).toMatch(/^text\/javascript/);
      expect((await head.text()).length).toBe(0);

      const page = await fetch(base + "/");
      expect(page.headers.get("content-security-policy")).toMatch(/script-src 'self'/);
      expect(await page.text()).toMatch(/\/nav\.js\?v=/);
    } finally {
      server.close();
    }
  });
});

describe("README & .env.example completeness", () => {
  const readme = read("README.md");
  const endpointsSrc = read("src/coingecko/endpoints.ts");
  const indexHtml = read("public/index.html");
  const envExample = read(".env.example");

  it("README mentions every CoinGecko endpoint path defined in src/coingecko/endpoints.ts", () => {
    const endpoints = extractCoinGeckoEndpoints(endpointsSrc);
    expect(endpoints.length).toBeGreaterThanOrEqual(17);
    for (const path of endpoints) {
      expect(readme, `README.md missing CoinGecko endpoint ${path}`).toContain(path);
      expect(indexHtml, `public/index.html #data missing CoinGecko endpoint ${path}`).toContain(path);
    }
  });

  it("README covers live URL, agent chat tools, Solana RPC methods, and API routes", () => {
    expect(readme).toContain("https://apeguard.jebus.bond");
    for (const tool of [
      "check_token",
      "explain_verdict",
      "scan_wallet",
      "market_data",
      "trending_pools",
      "new_pools",
      "ohlcv",
      "compare_tokens",
      "prepare_buy",
      "prepare_exit",
    ]) {
      expect(readme, `README.md missing agent tool ${tool}`).toContain(tool);
    }
    for (const rpc of [
      "getAccountInfo",
      "getMultipleAccounts",
      "getTokenAccountsByOwner",
      "getBalance",
      "getTokenAccountBalance",
      "getAddressLookupTable",
      "simulateTransaction",
    ]) {
      expect(readme, `README.md missing Solana RPC method ${rpc}`).toContain(rpc);
    }
    for (const route of [
      "/api/analyze",
      "/api/prepare",
      "/api/wallet/scan",
      "/api/swap/exit",
      "/api/agent/chat",
      "/api/discover",
      "/api/actions/swap",
      "/api/actions/exit",
      "/actions.json",
      "/report",
    ]) {
      expect(readme, `README.md missing route ${route}`).toContain(route);
    }
  });

  it(".env.example documents required config vars with placeholders only", () => {
    for (const key of [
      "COINGECKO_PRO_API_KEY",
      "SOLANA_RPC_URL",
      "LLM_API_KEY",
      "AGENT_MAX_STEPS",
      "WALLET_SCAN_MAX",
      "DAILY_UPSTREAM_CAP",
      "PUBLIC_BASE_URL",
      "ASSET_VERSION",
      "TRUST_PROXY",
      "EDGE_SECRET",
    ]) {
      expect(envExample, `.env.example missing ${key}`).toContain(key);
    }
    // Sanity check: no real CoinGecko / OpenAI / Telegram secrets leaked into .env.example.
    expect(envExample).not.toMatch(/CG-[A-Za-z0-9]{20,}/);
    expect(envExample).not.toMatch(/\bsk-[A-Za-z0-9]{20,}/);
    expect(envExample).not.toMatch(/\d{8,}:[A-Za-z0-9_-]{20,}/);
  });
});
