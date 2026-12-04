import { describe, expect, it, vi } from "vitest";
import type { AddressInfo } from "node:net";
import { TRUSTED_NOTE, TRUSTED_TOKENS, getTrustedToken, isTrustedMint } from "../src/policy/trusted.js";
import { DEFAULT_POLICY, evaluatePolicy } from "../src/policy/policy.js";
import { isSolanaAddress } from "../src/solana/client.js";
import { Ledger } from "../src/ledger.js";
import type { Signals } from "../src/agent/tools.js";
import { scanInventory } from "../src/wallet/scan.js";
import { startServer } from "../src/server/server.js";
import { exitDeps } from "./fixtures/exit.js";
import { setup, WALLET } from "./fixtures/swap.js";
import { MINT, fixtures } from "./fixtures/data.js";
import { TOKEN_PROGRAM } from "../src/swap/verify.js";

const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const USDT = "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB";
const JUP = "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN";

function makeLedger(): Ledger {
  const l = new Ledger();
  const s = l.addSource({ kind: "coingecko", label: "fixture", endpoint: "/fixture", url: "https://example.test/fixture", fetchedAt: "2026-12-02T00:00:00Z" });
  const r = l.addSource({ kind: "solana-rpc", label: "fixture rpc", endpoint: "getAccountInfo", url: "solana-rpc:fixture", fetchedAt: "2026-12-02T00:00:00Z" });
  l.addFact(r.id, "Mint authority (Solana RPC)", "Issuer111", "ACTIVE (Issu…111)");
  l.addFact(r.id, "Freeze authority (Solana RPC)", "Issuer222", "ACTIVE (Issu…222)");
  l.addFact(s.id, "Top-10 holders share", 20, "20%");
  l.addFact(s.id, "Liquidity across listed pools", 5_000_000, "$5.00M");
  l.addFact(s.id, "GeckoTerminal score", 95, "95/100");
  l.addFact(s.id, "Price (USD)", 1, "$1");
  return l;
}

const activeAuthSignals: Signals = {
  mintAuthorityActive: true,
  freezeAuthorityActive: true,
  top10HolderPct: 20,
  totalLiquidityUsd: 5_000_000,
  gtScore: 95,
  priceUsd: 1,
  topPoolAgeHours: 1000,
};

describe("trusted-token allowlist", () => {
  it("lists all well-known Solana mints as valid addresses", () => {
    expect(TRUSTED_TOKENS.length).toBeGreaterThanOrEqual(9);
    for (const t of TRUSTED_TOKENS) {
      expect(isSolanaAddress(t.mint)).toBe(true);
      expect(isTrustedMint(t.mint)).toBe(true);
      expect(getTrustedToken(t.mint)?.symbol).toBe(t.symbol);
    }
    expect(isTrustedMint(USDC)).toBe(true);
    expect(isTrustedMint(USDT)).toBe(true);
    expect(isTrustedMint(JUP)).toBe(true);
    expect(isTrustedMint(MINT)).toBe(false);
  });

  it("ignores mint/freeze authority rules for trusted mints (informational only) while keeping all other rules", () => {
    const trustedReport = evaluatePolicy(activeAuthSignals, makeLedger(), DEFAULT_POLICY, { trusted: true });
    expect(trustedReport.trusted).toBe(true);
    expect(trustedReport.verdict).toBe("PASS");
    expect(trustedReport.rules.find((r) => r.rule === "mint_authority")?.status).toBe("info");
    expect(trustedReport.rules.find((r) => r.rule === "freeze_authority")?.status).toBe("info");

    // Non-trusted mint with active authorities still BLOCKs.
    const untrustedReport = evaluatePolicy(activeAuthSignals, makeLedger(), DEFAULT_POLICY, { trusted: false });
    expect(untrustedReport.verdict).toBe("BLOCK");
    expect(untrustedReport.rules.find((r) => r.rule === "mint_authority")?.status).toBe("block");
    expect(untrustedReport.rules.find((r) => r.rule === "freeze_authority")?.status).toBe("block");

    // Other rules still apply even when trusted (e.g. low liquidity or honeypot still BLOCKs).
    const lowLiq = evaluatePolicy({ ...activeAuthSignals, totalLiquidityUsd: 1000 }, makeLedger(), DEFAULT_POLICY, { trusted: true });
    expect(lowLiq.verdict).toBe("BLOCK");
    expect(lowLiq.rules.find((r) => r.rule === "min_liquidity")?.status).toBe("block");
  });

  it("wallet scan marks trusted mints TRUSTED without spending analysis calls or maxScan slots", async () => {
    const tokens = [
      { mint: USDC, symbol: "USDC", name: "USD Coin", amount: "100", priceUsd: 1, valueUsd: 100, trusted: true },
      { mint: MINT, symbol: "WOJAK", name: "Wojak", amount: "5000", priceUsd: 0.002, valueUsd: 10, trusted: false },
    ];
    const analyze = vi.fn(async () => {
      throw new Error("offline");
    });
    const r = await scanInventory(
      { owner: WALLET, solBalance: "2", marketLookupsSkipped: 0, evidence: new Ledger(), attribution: "", tokens },
      1,
      analyze,
    );
    expect(analyze).toHaveBeenCalledTimes(1);
    expect(analyze).toHaveBeenCalledWith(MINT);
    expect(r.scanned).toBe(1);
    expect(r.skipped).toBe(0);
    expect(r.tokens[0]).toMatchObject({
      mint: USDC,
      trusted: true,
      verdict: "TRUSTED",
      skipped: null,
      reasons: [{ text: TRUSTED_NOTE, factIds: [] }],
    });
    expect(r.tokens[1]).toMatchObject({ mint: MINT, trusted: false, verdict: "BLOCK" });
  });

  it("/api/analyze exposes trusted: true for USDC and ignores active issuer authorities", async () => {
    const usdcFixtures: Record<string, unknown> = {
      [`/onchain/networks/solana/tokens/${USDC}`]: {
        data: { attributes: { address: USDC, name: "USD Coin", symbol: "USDC", decimals: 6, coingecko_coin_id: "usd-coin", price_usd: "1.0", fdv_usd: "5000000000", market_cap_usd: "5000000000", total_reserve_in_usd: "200000000", volume_usd: { h24: "100000000" } } },
      },
      [`/onchain/networks/solana/tokens/${USDC}/pools`]: fixtures[`/onchain/networks/solana/tokens/${MINT}/pools`],
      [`/onchain/networks/solana/tokens/${USDC}/top_holders`]: {
        data: { attributes: { holders: [{ rank: 1, address: "H1", label: null, percentage: "5", value: "100" }] } },
      },
      [`/onchain/networks/solana/tokens/${USDC}/info`]: {
        data: { attributes: { name: "USD Coin", symbol: "USDC", gt_score: 99, holders: { count: 2000000 }, mint_authority: "yes", freeze_authority: "yes", is_honeypot: "no" } },
      },
      [`/onchain/networks/solana/tokens/${USDC}/holders_chart`]: fixtures[`/onchain/networks/solana/tokens/${MINT}/holders_chart`],
      [`/onchain/networks/solana/tokens/${USDC}/top_traders`]: fixtures[`/onchain/networks/solana/tokens/${MINT}/top_traders`],
      [`/onchain/networks/solana/tokens/${USDC}/ohlcv/day`]: fixtures[`/onchain/networks/solana/tokens/${MINT}/ohlcv/day`],
      "/coins/usd-coin": { id: "usd-coin", symbol: "usdc", name: "USD Coin", categories: ["Stablecoins"], platforms: { solana: USDC } },
      "/coins/usd-coin/market_chart": { prices: [[1, 1], [2, 1]], total_volumes: [[1, 1000], [2, 1000]] },
    };
    const { deps } = setup({
      override: usdcFixtures,
      rpcAuth: { mintAuthority: "CircleMintAuthority111111111111111111111111", freezeAuthority: "CircleFreezeAuth111111111111111111111111111" },
    });
    const server = await startServer({ ...deps, limits: { analyzePerMin: 100, preparePerMin: 100, maxInFlight: 4, cacheTtlMs: 0, maxAmountSol: 1 } }, 0);
    try {
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const res = await fetch(`${base}/api/analyze?mint=${USDC}`);
      expect(res.status).toBe(200);
      const j = (await res.json()) as { trusted: boolean; trustedNote: string; verdict: string; rules: { rule: string; status: string }[] };
      expect(j.trusted).toBe(true);
      expect(j.trustedNote).toBe(TRUSTED_NOTE);
      expect(j.verdict).toBe("PASS");
      expect(j.rules.find((r) => r.rule === "mint_authority")?.status).toBe("info");
      expect(j.rules.find((r) => r.rule === "freeze_authority")?.status).toBe("info");
    } finally {
      server.close();
    }
  });

  it("/api/wallet/scan returns TRUSTED for USDC without calling getMintAuthorities on it", async () => {
    const deps = exitDeps();
    const [holding] = await deps.sol.getTokenHoldings(WALLET);
    deps.sol.getTokenHoldings = async () => [
      { mint: USDC, program: TOKEN_PROGRAM, accounts: [{ address: holding!.accounts[0]!.address, rawAmount: "50000000" }], rawAmount: "50000000", uiAmount: "50", decimals: 6 },
      holding!,
    ];
    const source = { kind: "coingecko" as const, url: "fixture:market", endpoint: "/test", label: "fixture", fetchedAt: deps.now().toISOString() };
    deps.cg.onchainSimplePrice = async () => ({
      data: { data: { attributes: { token_prices: { [USDC]: "1", [MINT]: "4" } } } },
      source,
    });
    const authSpy = vi.spyOn(deps.sol, "getMintAuthorities");
    const server = await startServer({ ...deps, limits: { analyzePerMin: 100, preparePerMin: 100, maxInFlight: 4, cacheTtlMs: 60000, maxAmountSol: 1, maxScan: 5 } }, 0);
    try {
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const r = (await (await fetch(`${base}/api/wallet/scan?owner=${WALLET}`)).json()) as { tokens: Record<string, unknown>[] };
      expect(r.tokens[0]).toMatchObject({ mint: USDC, symbol: "USDC", trusted: true, verdict: "TRUSTED", valueUsd: 50 });
      expect(r.tokens[1]).toMatchObject({ mint: MINT, trusted: false, verdict: "BLOCK", valueUsd: 4 });
      expect(authSpy).toHaveBeenCalledTimes(1);
      expect(authSpy).toHaveBeenCalledWith(MINT);
    } finally {
      server.close();
    }
  });
});
