import { afterEach, describe, expect, it, vi } from "vitest";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { PublicKey } from "@solana/web3.js";
import { startServer } from "../src/server/server.js";
import { MINT } from "./fixtures/data.js";
import { setup } from "./fixtures/swap.js";

// TEST FIXTURES ONLY — mocked CoinGecko / Solana RPC / Jupiter; no network calls.
const SECRET = "CG-DISCOVER-SECRET-KEY";
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const J = async (r: Response): Promise<any> => r.json();

const servers: Server[] = [];
afterEach(() => {
  while (servers.length) servers.pop()?.close();
});

async function boot(opts: {
  override?: Record<string, unknown>;
  limits?: Partial<NonNullable<Parameters<typeof startServer>[0]["limits"]>>;
  now?: () => Date;
  trustProxy?: boolean;
} = {}) {
  const { deps } = setup({ override: opts.override });
  const s = await startServer(
    {
      ...deps,
      secrets: [SECRET],
      now: opts.now ?? deps.now,
      trustProxy: opts.trustProxy,
      limits: {
        analyzePerMin: 100,
        preparePerMin: 100,
        maxInFlight: 4,
        cacheTtlMs: 30_000,
        maxAmountSol: 1,
        ...(opts.limits ?? {}),
      },
    },
    0,
  );
  servers.push(s);
  return { base: `http://127.0.0.1:${(s.address() as AddressInfo).port}`, deps };
}

describe("GET /api/discover", () => {
  it("serves trending and new pools with screened verdicts, ledger facts, attribution, and input validation", async () => {
    const { base } = await boot();

    const rTrend = await fetch(`${base}/api/discover?kind=trending&screen=1`);
    expect(rTrend.status).toBe(200);
    const trend = await J(rTrend);
    expect(trend.kind).toBe("trending");
    expect(trend.screened).toBe(true);
    expect(trend.pools.length).toBe(1);
    expect(trend.pools[0]).toMatchObject({
      poolName: "WOJAK / SOL",
      dex: "raydium",
      baseToken: { mint: MINT, symbol: "WOJAK", name: "Wojak" },
      priceUsd: 0.002108,
      liquidityUsd: 189262.5,
      volume24hUsd: 150000,
      priceChange24hPct: 14.2,
      txns24h: { buys: 310, sells: 220 },
      trusted: false,
    });
    expect(["PASS", "WARN", "BLOCK"]).toContain(trend.pools[0].screen.verdict);
    expect(trend.pools[0].screen.reasons.length).toBeGreaterThan(0);
    expect(trend.pools[0].screen.reasons.length).toBeLessThanOrEqual(2);
    expect(trend.attribution).toMatch(/CoinGecko/);
    expect(JSON.stringify(trend)).not.toContain(SECRET);

    // Every referenced factId exists in trend.facts
    const factIds = new Set(trend.facts.map((f: { id: string }) => f.id));
    for (const id of Object.values(trend.pools[0].factIds)) {
      if (id) expect(factIds.has(id)).toBe(true);
    }
    for (const reason of trend.pools[0].screen.reasons) {
      for (const id of reason.factIds) expect(factIds.has(id)).toBe(true);
    }

    // New pools (fixture has valid MINT + invalid "x")
    const rNew = await fetch(`${base}/api/discover?kind=new&screen=1`);
    expect(rNew.status).toBe(200);
    const neu = await J(rNew);
    expect(neu.kind).toBe("new");
    expect(neu.pools.length).toBe(2);
    expect(neu.pools[0].baseToken.mint).toBe(MINT);
    expect(neu.pools[0].priceUsd).toBe(0.002108); // fell back to included[0].attributes.price_usd
    expect(neu.pools[0].screen.verdict).toBeTruthy();
    expect(neu.pools[1].baseToken.mint).toBe("x");
    expect(neu.pools[1].screen).toBeNull(); // invalid mint skipped

    // screen=0 disables screening
    const rNoScreen = await fetch(`${base}/api/discover?kind=trending&screen=0`);
    expect(rNoScreen.status).toBe(200);
    const noScreen = await J(rNoScreen);
    expect(noScreen.screened).toBe(false);
    expect(noScreen.pools[0].screen).toBeNull();

    // Validation errors (use separate IP header or fresh server — here we test on fresh server to stay under limit 4)
    const { base: b2 } = await boot();
    expect((await fetch(`${b2}/api/discover?kind=bogus`)).status).toBe(400);
    expect((await fetch(`${b2}/api/discover?kind=trending&screen=maybe`)).status).toBe(400);
  });

  it("caches screened responses per kind for 120s and costs zero upstream calls on repeat hits", async () => {
    let nowMs = Date.parse("2026-12-04T12:00:00Z");
    // dailyUpstreamCap: 2 (1 for trending_pools + 1 for analyzing MINT); repeat cached hits must NOT burn it!
    const { base, deps } = await boot({
      now: () => new Date(nowMs),
      trustProxy: true,
      limits: { dailyUpstreamCap: 2 },
    });
    const trendSpy = vi.spyOn(deps.cg, "onchainTrendingPools");
    const authSpy = vi.spyOn(deps.sol, "getMintAuthorities");

    const r1 = await fetch(`${base}/api/discover?kind=trending&screen=1`, { headers: { "x-forwarded-for": "10.0.0.1" } });
    expect(r1.status).toBe(200);
    const j1 = await J(r1);
    expect(trendSpy).toHaveBeenCalledTimes(1);
    expect(authSpy).toHaveBeenCalledTimes(1);

    // 60 seconds later: cache hit (0 upstream calls, screened verdict preserved, daily cap untouched)
    nowMs += 60_000;
    const r2 = await fetch(`${base}/api/discover?kind=trending&screen=1`, { headers: { "x-forwarded-for": "10.0.0.2" } });
    expect(r2.status).toBe(200);
    const j2 = await J(r2);
    expect(j2).toEqual(j1);
    expect(trendSpy).toHaveBeenCalledTimes(1);
    expect(authSpy).toHaveBeenCalledTimes(1);

    // Another hit at 119s: still cached
    nowMs += 59_000;
    const r3 = await fetch(`${base}/api/discover?kind=trending&screen=1`, { headers: { "x-forwarded-for": "10.0.0.3" } });
    expect(r3.status).toBe(200);
    expect(trendSpy).toHaveBeenCalledTimes(1);

    // Past 120s TTL: cache expires -> tries upstream via guarded() -> hits dailyUpstreamCap (503)
    nowMs += 2_000;
    const r4 = await fetch(`${base}/api/discover?kind=trending&screen=1`, { headers: { "x-forwarded-for": "10.0.0.4" } });
    expect(r4.status).toBe(503);
  });

  it("refetches cleanly after 120s cache expiry when budget allows", async () => {
    let nowMs = Date.parse("2026-12-04T12:00:00Z");
    const { base, deps } = await boot({ now: () => new Date(nowMs), trustProxy: true });
    const trendSpy = vi.spyOn(deps.cg, "onchainTrendingPools");

    expect((await fetch(`${base}/api/discover?kind=trending`, { headers: { "x-forwarded-for": "10.0.1.1" } })).status).toBe(200);
    expect(trendSpy).toHaveBeenCalledTimes(1);

    nowMs += 121_000;
    expect((await fetch(`${base}/api/discover?kind=trending`, { headers: { "x-forwarded-for": "10.0.1.2" } })).status).toBe(200);
    expect(trendSpy).toHaveBeenCalledTimes(2);
  });

  it("rate limits per IP at 4 requests per minute with retry-after", async () => {
    const { base } = await boot();
    const statuses: number[] = [];
    for (let i = 0; i < 4; i++) {
      statuses.push((await fetch(`${base}/api/discover?kind=trending`)).status);
    }
    expect(statuses).toEqual([200, 200, 200, 200]);
    const fifth = await fetch(`${base}/api/discover?kind=trending`);
    expect(fifth.status).toBe(429);
    expect(fifth.headers.get("retry-after")).toBeTruthy();
  });

  it("isolates individual token screening failures (HTTP 200 with data unavailable) and scrubs upstream pool errors", async () => {
    const secondMint = PublicKey.unique().toBase58();
    // dailyUpstreamCap: 2 -> 1 for trending_pools + 1 for first token's analyzeCached; second token's
    // analyzeCached throws HttpError(503) inside guarded() and MUST be isolated to { verdict: null, error: "data unavailable" }.
    const { base } = await boot({
      limits: { dailyUpstreamCap: 2 },
      override: {
        "/onchain/networks/solana/trending_pools": {
          data: [
            {
              id: "solana_P_OK",
              attributes: {
                name: "WOJAK / SOL",
                address: "P_OK",
                pool_created_at: "2025-11-03T20:41:29Z",
                reserve_in_usd: "189262.5",
                base_token_price_usd: "0.002108",
                volume_usd: { h24: "150000" },
                price_change_percentage: { h24: "14.2" },
                transactions: { h24: { buys: 310, sells: 220 } },
              },
              relationships: { base_token: { data: { id: "solana_" + MINT } }, dex: { data: { id: "raydium" } } },
            },
            {
              id: "solana_P_FAIL",
              attributes: {
                name: "BROKEN / SOL",
                address: "P_FAIL",
                pool_created_at: "2026-12-01T00:00:00Z",
                reserve_in_usd: "40000",
                base_token_price_usd: "0.05",
                volume_usd: { h24: "12000" },
                price_change_percentage: { h24: "-3.1" },
                transactions: { h24: { buys: 20, sells: 18 } },
              },
              relationships: { base_token: { data: { id: "solana_" + secondMint } }, dex: { data: { id: "orca" } } },
            },
          ],
          included: [
            { id: "solana_" + MINT, type: "token", attributes: { address: MINT, name: "Wojak", symbol: "WOJAK", price_usd: "0.002108" } },
            { id: "solana_" + secondMint, type: "token", attributes: { address: secondMint, name: "Broken", symbol: "BRK", price_usd: "0.05" } },
          ],
        },
      },
    });

    const r = await fetch(`${base}/api/discover?kind=trending&screen=1`);
    expect(r.status).toBe(200);
    const j = await J(r);
    expect(j.pools).toHaveLength(2);
    // Because concurrency is 2, exactly one of the two tokens consumed slot #2 and succeeded, and the other isolated to data unavailable.
    const okPools = j.pools.filter((p: { screen: { verdict: string | null } }) => p.screen.verdict !== null);
    const failedPools = j.pools.filter((p: { screen: { verdict: string | null; error?: string } }) => p.screen.verdict === null && p.screen.error === "data unavailable");
    expect(okPools).toHaveLength(1);
    expect(failedPools).toHaveLength(1);
    expect(JSON.stringify(j)).not.toContain(SECRET);

    // Upstream pool fetch failure -> 502 with scrubbed secret
    const { base: bErr, deps: dErr } = await boot();
    vi.spyOn(dErr.cg, "onchainTrendingPools").mockRejectedValue(new Error(`upstream failed ${SECRET}`));
    const rErr = await fetch(`${bErr}/api/discover?kind=trending`);
    expect(rErr.status).toBe(502);
    expect(await rErr.text()).not.toContain(SECRET);
  });

  it("coalesces concurrent cold-cache requests into a single upstream fetch", async () => {
    const { base, deps } = await boot({ trustProxy: true });
    const orig = deps.cg.onchainTrendingPools.bind(deps.cg);
    const trendSpy = vi.spyOn(deps.cg, "onchainTrendingPools").mockImplementation(async () => {
      await new Promise((r) => setTimeout(r, 25));
      return orig();
    });

    const [r1, r2] = await Promise.all([
      fetch(`${base}/api/discover?kind=trending`, { headers: { "x-forwarded-for": "10.0.2.1" } }),
      fetch(`${base}/api/discover?kind=trending`, { headers: { "x-forwarded-for": "10.0.2.2" } }),
    ]);
    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
    expect(await J(r1)).toEqual(await J(r2));
    expect(trendSpy).toHaveBeenCalledTimes(1);
  });

  it("serves discover static assets cleanly and adheres to strict CSP rules", async () => {
    const { base } = await boot();
    const js = await fetch(`${base}/discover.js`);
    expect(js.status).toBe(200);
    expect(js.headers.get("content-type")).toMatch(/^text\/javascript/);
    const jsText = await js.text();
    expect(jsText).toContain("ag-watchlist");
    expect(jsText).toContain("apeguard:watchlist-changed");
    expect(jsText).not.toMatch(/\binnerHTML\b/);
    expect(jsText).not.toMatch(/setAttribute\(\s*["']style["']/);
    expect(jsText).not.toMatch(/\.style\./);

    const css = await fetch(`${base}/discover.css`);
    expect(css.status).toBe(200);
    expect(css.headers.get("content-type")).toMatch(/^text\/css/);
    const cssText = await css.text();
    expect(cssText).toMatch(/\.disc-grid/);
    expect(cssText).toMatch(/@media\s*\(max-width:\s*720px\)/);

    const html = await (await fetch(`${base}/`)).text();
    expect(html).toContain('id="discoverRoot"');
    expect(html).toContain("/discover.js");
    expect(html).toContain("/discover.css");

    // Verify discover.js on disk matches served file
    const diskJs = await readFile(resolve(process.cwd(), "public/discover.js"), "utf8");
    expect(jsText).toBe(diskJs);
  });
});
