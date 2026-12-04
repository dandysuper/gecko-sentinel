import { describe, expect, it } from "vitest";
import type { AddressInfo } from "node:net";
import { PublicKey } from "@solana/web3.js";
import { Ledger } from "../src/ledger.js";
import { computePortfolioSummary, type SummaryTokenInput } from "../src/wallet/summary.js";
import { startServer } from "../src/server/server.js";
import { TOKEN_PROGRAM } from "../src/swap/verify.js";
import { exitDeps } from "./fixtures/exit.js";
import { WALLET } from "./fixtures/swap.js";
import { MINT } from "./fixtures/data.js";

const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";

function makeEvidence(prices: Record<string, number>, solLamports = "10000000000", solDisplay = "10"): Ledger {
  const ledger = new Ledger();
  const cgSrc = ledger.addSource({
    kind: "coingecko",
    label: "CoinGecko Onchain: token_price",
    endpoint: "/onchain/simple/networks/solana/token_price/{addresses}",
    url: "https://api.geckoterminal.com/api/v2/simple/networks/solana/token_price/test",
    fetchedAt: "2026-12-04T00:00:00Z",
  });
  for (const [mint, price] of Object.entries(prices)) {
    ledger.addFact(cgSrc.id, "Token price USD", price, String(price), `data.attributes.token_prices.${mint}`);
  }
  const rpcSrc = ledger.addSource({
    kind: "solana-rpc",
    label: "getBalance",
    endpoint: "getBalance",
    url: `solana-rpc:getBalance/${WALLET}`,
    fetchedAt: "2026-12-04T00:00:00Z",
  });
  ledger.addFact(rpcSrc.id, "Wallet SOL", solLamports, solDisplay, "value");
  return ledger;
}

describe("computePortfolioSummary", () => {
  it("computes bucket totals, value at risk, share %, top 3 risky holdings, factIds, and lines", () => {
    const ledger = makeEvidence({
      mTrusted: 1,
      mPass: 0.72,
      mWarn1: 0.25,
      mBlock1: 0.6,
      mBlock2: 0.3,
      mWarn2: 0.1,
      mDust: 0.3,
    });

    const tokens: SummaryTokenInput[] = [
      { mint: "mTrusted", symbol: "USDC", name: "USD Coin", valueUsd: 1.0, verdict: "TRUSTED", skipped: null },
      { mint: "mPass", symbol: "GOOD", name: "Good Token", valueUsd: 0.72, verdict: "PASS", skipped: null },
      { mint: "mBlock1", symbol: "RUG1", name: "Rug One", valueUsd: 0.6, verdict: "BLOCK", skipped: null },
      { mint: "mBlock2", symbol: "RUG2", name: "Rug Two", valueUsd: 0.3, verdict: "BLOCK", skipped: null },
      { mint: "mWarn1", symbol: "WARN1", name: "Warn One", valueUsd: 0.25, verdict: "WARN", skipped: null },
      { mint: "mWarn2", symbol: "WARN2", name: "Warn Two", valueUsd: 0.1, verdict: "WARN", skipped: null },
      { mint: "mDust", symbol: "DUST", name: "Dust Coin", valueUsd: 0.3, verdict: null, skipped: "dust" },
      { mint: "mCap", symbol: "CAP", name: "Capped Coin", valueUsd: null, verdict: null, skipped: "cap" },
    ];
    const factsBefore = ledger.facts.length;

    const s = computePortfolioSummary({ solBalance: "2.5", tokens, evidence: ledger });

    // Pure: ledger is not mutated
    expect(ledger.facts).toHaveLength(factsBefore);

    // Total known USD = 1.0 + 0.72 + 0.6 + 0.3 + 0.25 + 0.1 + 0.3 = 3.27
    expect(s.totalKnownUsd).toBe(3.27);
    // Value at risk (WARN + BLOCK) = 0.6 + 0.3 + 0.25 + 0.1 = 1.25
    expect(s.valueAtRiskUsd).toBe(1.25);
    // 1.25 / 3.27 * 100 = 38.226... -> 38.2
    expect(s.valueAtRiskPct).toBe(38.2);
    expect(s.solBalance).toBe("2.5");
    expect(s.solBalanceFactId).toBe("F8");

    expect(s.counts).toEqual({
      total: 8,
      checked: 6,
      unchecked: 2,
      priced: 7,
      unpriced: 1,
      dust: 1,
      overCap: 1,
    });

    // Partition invariants
    const bucketKeys = ["TRUSTED", "PASS", "WARN", "BLOCK", "unchecked"] as const;
    const sumCount = bucketKeys.reduce((acc, k) => acc + s.buckets[k].count, 0);
    const sumUsd = Number(bucketKeys.reduce((acc, k) => acc + s.buckets[k].valueUsd, 0).toPrecision(12));
    expect(sumCount).toBe(s.counts.total);
    expect(sumUsd).toBe(s.totalKnownUsd);

    expect(s.buckets.TRUSTED).toEqual({ count: 1, valueUsd: 1, sharePct: 30.6, factIds: ["F1"] });
    expect(s.buckets.PASS).toEqual({ count: 1, valueUsd: 0.72, sharePct: 22, factIds: ["F2"] });
    expect(s.buckets.WARN).toEqual({ count: 2, valueUsd: 0.35, sharePct: 10.7, factIds: ["F3", "F6"] });
    expect(s.buckets.BLOCK).toEqual({ count: 2, valueUsd: 0.9, sharePct: 27.5, factIds: ["F4", "F5"] });
    expect(s.buckets.unchecked).toEqual({ count: 2, valueUsd: 0.3, sharePct: 9.2, factIds: ["F7"] });

    // Price fact IDs wired properly
    expect(s.factIds).toEqual(["F1", "F2", "F4", "F5", "F3", "F6", "F7"]);
    expect(s.valueAtRiskFactIds).toEqual(["F4", "F5", "F3", "F6"]);

    // Top 3 risky by USD value descending
    expect(s.topRisky).toEqual([
      { mint: "mBlock1", symbol: "RUG1", name: "Rug One", verdict: "BLOCK", valueUsd: 0.6, factIds: ["F4"] },
      { mint: "mBlock2", symbol: "RUG2", name: "Rug Two", verdict: "BLOCK", valueUsd: 0.3, factIds: ["F5"] },
      { mint: "mWarn1", symbol: "WARN1", name: "Warn One", verdict: "WARN", valueUsd: 0.25, factIds: ["F3"] },
    ]);

    // 1-2 plain sentences built strictly from computed numbers
    expect(s.lines.length).toBeGreaterThanOrEqual(1);
    expect(s.lines.length).toBeLessThanOrEqual(2);
    expect(s.lines[0]).toBe("$1.25 of $3.27 known value (38.2%) sits in BLOCK/WARN tokens across 6 checked tokens.");
    expect(s.lines[1]).toContain("2.5 SOL");
    expect(s.lines[1]).toContain("1 dust");
    expect(s.lines[1]).toContain("1 over cap");
  });

  it("handles an empty wallet cleanly", () => {
    const s = computePortfolioSummary({ solBalance: "0.42", tokens: [] });
    expect(s.totalKnownUsd).toBe(0);
    expect(s.valueAtRiskUsd).toBe(0);
    expect(s.valueAtRiskPct).toBeNull();
    expect(s.counts).toEqual({ total: 0, checked: 0, unchecked: 0, priced: 0, unpriced: 0, dust: 0, overCap: 0 });
    expect(s.topRisky).toEqual([]);
    expect(s.factIds).toEqual([]);
    expect(s.valueAtRiskFactIds).toEqual([]);
    expect(s.lines).toEqual(["No SPL tokens found in this wallet (SOL balance: 0.42 SOL)."]);
  });

  it("handles all-unpriced tokens and ranks BLOCK before WARN on ties", () => {
    const tokens: SummaryTokenInput[] = [
      { mint: "mW", symbol: "W", name: null, valueUsd: null, verdict: "WARN", skipped: null },
      { mint: "mB", symbol: "B", name: null, valueUsd: null, verdict: "BLOCK", skipped: null },
      { mint: "mCap", symbol: null, name: null, valueUsd: null, verdict: null, skipped: "cap" },
    ];
    const s = computePortfolioSummary({ solBalance: "1", tokens });
    expect(s.totalKnownUsd).toBe(0);
    expect(s.valueAtRiskUsd).toBe(0);
    expect(s.valueAtRiskPct).toBeNull();
    expect(s.buckets.BLOCK).toEqual({ count: 1, valueUsd: 0, sharePct: null, factIds: [] });
    expect(s.buckets.WARN).toEqual({ count: 1, valueUsd: 0, sharePct: null, factIds: [] });
    expect(s.buckets.unchecked).toEqual({ count: 1, valueUsd: 0, sharePct: null, factIds: [] });
    expect(s.topRisky.map((r) => [r.mint, r.verdict, r.valueUsd])).toEqual([
      ["mB", "BLOCK", null],
      ["mW", "WARN", null],
    ]);
    expect(s.lines[0]).toContain("No priced token value found across 3 tokens");
    expect(s.lines[1]).toContain("1 SOL");
  });

  it("reports zero value at risk cleanly for an all-safe portfolio and avoids IEEE-754 noise", () => {
    const tokens: SummaryTokenInput[] = [
      { mint: "a", symbol: "A", name: null, valueUsd: 0.1, verdict: "PASS", skipped: null },
      { mint: "b", symbol: "B", name: null, valueUsd: 0.2, verdict: "TRUSTED", skipped: null },
    ];
    const s = computePortfolioSummary({ solBalance: "5", tokens });
    expect(s.totalKnownUsd).toBe(0.3);
    expect(s.valueAtRiskUsd).toBe(0);
    expect(s.valueAtRiskPct).toBe(0);
    expect(s.topRisky).toEqual([]);
    expect(s.lines[0]).toBe("$0 of $0.300 known value (0.0%) sits in BLOCK/WARN tokens across 2 checked tokens.");
  });

  it("notes unpriced BLOCK/WARN holdings when other tokens are priced", () => {
    const tokens: SummaryTokenInput[] = [
      { mint: "safe", symbol: "USDC", name: "USD Coin", valueUsd: 100, verdict: "TRUSTED", skipped: null },
      { mint: "unpricedRug", symbol: "RUG", name: "Rug", valueUsd: null, verdict: "BLOCK", skipped: null },
    ];
    const s = computePortfolioSummary({ solBalance: "3", tokens });
    expect(s.totalKnownUsd).toBe(100);
    expect(s.valueAtRiskUsd).toBe(0);
    expect(s.valueAtRiskPct).toBe(0);
    expect(s.topRisky).toHaveLength(1);
    expect(s.lines[0]).toContain("1 unpriced checked token returned BLOCK/WARN");
  });
});

describe("/api/wallet/scan summary integration & static assets", () => {
  it("attaches deterministic summary with valid ledger price factIds to /api/wallet/scan", async () => {
    const deps = exitDeps();
    const [holding] = await deps.sol.getTokenHoldings(WALLET);
    const dustMint = PublicKey.unique().toBase58();
    const cappedMint = PublicKey.unique().toBase58();

    deps.sol.getTokenHoldings = async () => [
      { mint: USDC, program: TOKEN_PROGRAM, accounts: [{ address: PublicKey.unique().toBase58(), rawAmount: "50000000" }], rawAmount: "50000000", uiAmount: "50", decimals: 6 },
      holding!, // MINT, uiAmount "1" -> priced at $4 -> BLOCK
      { mint: dustMint, program: TOKEN_PROGRAM, accounts: [{ address: PublicKey.unique().toBase58(), rawAmount: "500000" }], rawAmount: "500000", uiAmount: "0.5", decimals: 6 },
      { mint: cappedMint, program: TOKEN_PROGRAM, accounts: [{ address: PublicKey.unique().toBase58(), rawAmount: "1000000" }], rawAmount: "1000000", uiAmount: "1", decimals: 6 },
    ];
    const source = { kind: "coingecko" as const, url: "fixture:market", endpoint: "/test", label: "fixture", fetchedAt: deps.now().toISOString() };
    deps.cg.onchainSimplePrice = async () => ({
      data: { data: { attributes: { token_prices: { [USDC]: "1", [MINT]: "4", [dustMint]: "1" } } } },
      source,
    });

    const server = await startServer(
      { ...deps, limits: { analyzePerMin: 100, preparePerMin: 100, maxInFlight: 4, cacheTtlMs: 60_000, maxAmountSol: 1, maxScan: 1 } },
      0,
    );
    try {
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const r = await fetch(`${base}/api/wallet/scan?owner=${WALLET}`);
      expect(r.status).toBe(200);
      const body = (await r.json()) as {
        evidence: { facts: { id: string; label: string; path?: string }[] };
        summary: ReturnType<typeof computePortfolioSummary>;
      };

      expect(body.summary).toBeDefined();
      // 50 (USDC TRUSTED) + 4 (MINT BLOCK) + 0.5 (dust unchecked) = 54.5
      expect(body.summary.totalKnownUsd).toBe(54.5);
      expect(body.summary.valueAtRiskUsd).toBe(4);
      expect(body.summary.valueAtRiskPct).toBe(7.3);
      expect(body.summary.solBalance).toBe("10");
      expect(body.summary.counts).toEqual({
        total: 4,
        checked: 2,
        unchecked: 2,
        priced: 3,
        unpriced: 1,
        dust: 1,
        overCap: 1,
      });
      expect(body.summary.buckets.TRUSTED).toMatchObject({ count: 1, valueUsd: 50 });
      expect(body.summary.buckets.BLOCK).toMatchObject({ count: 1, valueUsd: 4 });
      expect(body.summary.buckets.unchecked).toMatchObject({ count: 2, valueUsd: 0.5 });
      expect(body.summary.topRisky).toHaveLength(1);
      expect(body.summary.topRisky[0]).toMatchObject({ mint: MINT, verdict: "BLOCK", valueUsd: 4 });

      // Every price factId referenced in summary must exist in the scan ledger
      const factMap = new Map(body.evidence.facts.map((f) => [f.id, f]));
      expect(body.summary.factIds.length).toBe(3);
      for (const id of body.summary.factIds) {
        expect(factMap.get(id)?.path).toMatch(/^data\.attributes\.token_prices\./);
      }
      expect(body.summary.valueAtRiskFactIds).toEqual(body.summary.topRisky[0]!.factIds);
      expect(body.summary.valueAtRiskFactIds.length).toBe(1);
      expect(factMap.get(body.summary.valueAtRiskFactIds[0]!)?.path).toBe(`data.attributes.token_prices.${MINT}`);
      expect(body.summary.solBalanceFactId).toBeTruthy();
      expect(factMap.get(body.summary.solBalanceFactId!)?.label).toBe("Wallet SOL");

      // Static assets served cleanly without innerHTML / inline styles
      const jsRes = await fetch(`${base}/portfolio.js`);
      expect(jsRes.status).toBe(200);
      expect(jsRes.headers.get("content-type")).toMatch(/^text\/javascript/);
      const jsText = await jsRes.text();
      expect(jsText).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|setAttribute\(\s*["']style["']/);
      expect(jsText).toContain("apeguard:scan");

      const cssRes = await fetch(`${base}/portfolio.css`);
      expect(cssRes.status).toBe(200);
      expect(cssRes.headers.get("content-type")).toMatch(/^text\/css/);
    } finally {
      server.close();
    }
  });
});
