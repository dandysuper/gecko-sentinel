import { describe, expect, it } from "vitest";
import { CoinGeckoClient } from "../src/coingecko/client.js";
import { CoinGeckoApi } from "../src/coingecko/endpoints.js";
import { SolanaClient } from "../src/solana/client.js";
import { analyzeToken } from "../src/agent/analyze.js";
import { JupiterClient, WSOL_MINT } from "../src/jupiter/client.js";
import { MINT, mockFetch, stubRpc } from "./fixtures/data.js";

// TEST FIXTURES ONLY: SOL = $100 and token = $0.002108 are made-up numbers, not live data.
const SOL_FIXTURE = { [`/onchain/simple/networks/solana/token_price/${WSOL_MINT}`]: { data: { attributes: { token_prices: { [WSOL_MINT]: "100" } } } } };
// 0.1 SOL = $10 -> 10 / 0.002108 = 4743.9 tokens (6 decimals) at zero deviation.
const FAIR_OUT = Math.round((10 / 0.002108) * 1e6);

function jupFetch(outAmount: number, calls: string[] = []) {
  return async (url: string): Promise<Response> => {
    calls.push(url);
    const u = new URL(url);
    return new Response(
      JSON.stringify({ inputMint: u.searchParams.get("inputMint"), outputMint: u.searchParams.get("outputMint"), inAmount: u.searchParams.get("amount"), outAmount: String(outAmount), otherAmountThreshold: String(outAmount), swapMode: "ExactIn", slippageBps: 50, priceImpactPct: "0.001", routePlan: [{ swapInfo: { label: "FixtureDex" } }] }),
      { status: 200 },
    );
  };
}

function run(outAmount: number, extra: Record<string, unknown> = {}, calls: string[] = []) {
  const cg = new CoinGeckoApi(new CoinGeckoClient({ apiKey: "TESTKEY", fetch: mockFetch({ ...SOL_FIXTURE, ...extra }), minIntervalMs: 0, sleep: async () => {} }));
  return analyzeToken(
    { cg, sol: new SolanaClient("http://stub", stubRpc({ mintAuthority: null, freezeAuthority: null })), jupiter: new JupiterClient({ fetch: jupFetch(outAmount, calls) }), amountSol: 0.1, now: () => new Date("2026-12-02T00:00:00Z") },
    MINT,
  );
}

describe("Jupiter quote -> price deviation rule (fixtures)", () => {
  it("passes the deviation rule when the quote matches CoinGecko, citing both sides", async () => {
    const calls: string[] = [];
    const r = await run(FAIR_OUT, {}, calls);
    const rule = r.policy.rules.find((x) => x.rule === "price_deviation")!;
    expect(rule.status).toBe("pass");
    // deviation fact, CoinGecko price, implied price, SOL price, threshold
    const labels = rule.factIds.map((i) => r.memo.match(new RegExp(`\\| \\[${i}\\]\\([^)]*\\) \\| ([^|]+) \\|`))?.[1]?.trim());
    expect(labels).toEqual(expect.arrayContaining(["Quote deviation from CoinGecko price", "Price (USD)", "Swap quote implied price (USD)", "SOL price (USD, CoinGecko onchain)", "Policy: max quote vs CoinGecko price deviation"]));
    expect(calls[0]).toContain("amount=100000000"); // 0.1 SOL in lamports
    expect(r.memo).toContain("Swap quote implied price (USD)");
    expect(r.memo).toContain("/swap/v1/quote");
  });

  it("BLOCKs when the quote is >3% worse than the CoinGecko price", async () => {
    const r = await run(Math.round(FAIR_OUT * 0.9)); // ~11% worse
    const rule = r.policy.rules.find((x) => x.rule === "price_deviation")!;
    expect(rule.status).toBe("block");
    expect(rule.text).toMatch(/deviates 11\.\d+%/);
    expect(r.policy.verdict).toBe("BLOCK");
  });

  it("a quote 2% off is within tolerance", async () => {
    const r = await run(Math.round(FAIR_OUT / 1.02));
    expect(r.policy.rules.find((x) => x.rule === "price_deviation")?.status).toBe("pass");
  });

  it("a failed quote when an amount was requested is a data gap -> BLOCK (not pending)", async () => {
    const cg = new CoinGeckoApi(new CoinGeckoClient({ apiKey: "TESTKEY", fetch: mockFetch(SOL_FIXTURE), minIntervalMs: 0, sleep: async () => {} }));
    const jupiter = new JupiterClient({ fetch: async () => new Response('{"error":"COULD_NOT_FIND_ANY_ROUTE"}', { status: 400 }) });
    const r = await analyzeToken({ cg, sol: new SolanaClient("http://stub", stubRpc({ mintAuthority: null, freezeAuthority: null })), jupiter, amountSol: 0.1 }, MINT);
    expect(r.policy.rules.find((x) => x.rule === "price_deviation")?.status).toBe("missing");
    expect(r.policy.verdict).toBe("BLOCK");
    expect(r.memo).toContain("swap_quote failed");
  });

  it("without an amount the rule stays pending and no Jupiter call is made", async () => {
    const calls: string[] = [];
    const cg = new CoinGeckoApi(new CoinGeckoClient({ apiKey: "TESTKEY", fetch: mockFetch(), minIntervalMs: 0, sleep: async () => {} }));
    const r = await analyzeToken({ cg, sol: new SolanaClient("http://stub", stubRpc({ mintAuthority: null, freezeAuthority: null })), jupiter: new JupiterClient({ fetch: jupFetch(1, calls) }) }, MINT);
    expect(r.policy.rules.find((x) => x.rule === "price_deviation")?.status).toBe("pending");
    expect(calls).toHaveLength(0);
  });
});
