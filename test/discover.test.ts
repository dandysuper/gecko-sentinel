import { describe, expect, it, vi } from "vitest";
import { PublicKey } from "@solana/web3.js";
import { discoverPools, formatPoolAge, isTrustedOrQuoteMint, sanitizeText } from "../src/discover/discover.js";
import type { OnchainPool, OnchainPools } from "../src/coingecko/endpoints.js";
import type { AnalyzeResult } from "../src/agent/analyze.js";
import { Ledger } from "../src/ledger.js";
import { DEFAULT_POLICY, type RuleResult, type Verdict } from "../src/policy/policy.js";
import { TRUSTED_TOKENS } from "../src/policy/trusted.js";
import type { Sourced } from "../src/types.js";

// TEST FIXTURES ONLY — synthetic addresses, pools and analyses; no network calls.
const NOW = new Date("2026-12-04T12:00:00Z");

const fakeMint = () => PublicKey.unique().toBase58();

function makePool(opts: {
  idx: number;
  mint: string;
  symbol?: string;
  name?: string;
  poolName?: string;
  dex?: string;
  priceAttr?: string | null;
  priceInc?: string | null;
  reserve?: string | null;
  vol24h?: string;
  chg24h?: string;
  createdAt?: string | null;
  buys?: number;
  sells?: number;
  includeToken?: boolean;
}): { pool: OnchainPool; included?: NonNullable<OnchainPools["included"]>[number] } {
  const sym = opts.symbol ?? `TKN${opts.idx}`;
  const pool: OnchainPool = {
    id: `solana_POOL_${opts.idx}`,
    attributes: {
      name: opts.poolName ?? `${sym} / SOL`,
      address: `POOL_ADDR_${opts.idx}`,
      pool_created_at: opts.createdAt === undefined ? "2026-12-04T06:00:00Z" : opts.createdAt,
      reserve_in_usd: opts.reserve === undefined ? String(50_000 + opts.idx * 1000) : opts.reserve,
      ...(opts.priceAttr !== undefined ? { base_token_price_usd: opts.priceAttr } : { base_token_price_usd: "0.0123" }),
      volume_usd: { h24: opts.vol24h ?? String(10_000 + opts.idx * 500) },
      price_change_percentage: { h24: opts.chg24h ?? "8.5" },
      transactions: { h24: { buys: opts.buys ?? 120, sells: opts.sells ?? 80 } },
    },
    relationships: {
      dex: { data: { id: opts.dex ?? "raydium" } },
      base_token: { data: { id: `solana_${opts.mint}` } },
    },
  };
  const included =
    opts.includeToken === false
      ? undefined
      : {
          id: `solana_${opts.mint}`,
          type: "token",
          attributes: {
            address: opts.mint,
            name: opts.name ?? `Token ${opts.idx}`,
            symbol: sym,
            gt_score: 70,
            price_usd: opts.priceInc ?? "0.0123",
          },
        };
  return { pool, included };
}

function makePoolsResponse(
  items: { pool: OnchainPool; included?: NonNullable<OnchainPools["included"]>[number] }[],
  kind: "trending" | "new" = "trending",
): Sourced<OnchainPools> {
  const endpoint = `/onchain/networks/{network}/${kind}_pools`;
  return {
    data: {
      data: items.map((x) => x.pool),
      included: items.map((x) => x.included).filter((x): x is NonNullable<typeof x> => Boolean(x)),
    },
    source: {
      kind: "coingecko",
      label: `CoinGecko ${endpoint}`,
      endpoint,
      url: `https://pro-api.coingecko.com/api/v3/onchain/networks/solana/${kind}_pools?include=base_token`,
      fetchedAt: NOW.toISOString(),
    },
  };
}

function makeAnalysis(mint: string, verdict: Verdict, rules?: RuleResult[]): AnalyzeResult {
  const ledger = new Ledger();
  const rpcSrc = ledger.addSource({
    kind: "solana-rpc",
    label: "Solana RPC getAccountInfo",
    endpoint: "getAccountInfo",
    url: `solana-rpc:getAccountInfo/${mint}`,
    fetchedAt: NOW.toISOString(),
  });
  const polSrc = ledger.addSource({
    kind: "policy",
    label: "Your ApeGuard policy",
    endpoint: "policy",
    url: "policy://apeguard",
    fetchedAt: NOW.toISOString(),
  });
  const f1 = ledger.addFact(rpcSrc.id, "Mint authority (Solana RPC)", verdict === "BLOCK" ? "ACTIVE" : "revoked", verdict === "BLOCK" ? "ACTIVE (Auth…1111)" : "revoked", "value.data.parsed.info.mintAuthority");
  const f2 = ledger.addFact(rpcSrc.id, "Freeze authority (Solana RPC)", "revoked", "revoked", "value.data.parsed.info.freezeAuthority");
  const f3 = ledger.addFact(polSrc.id, "Policy: min pool liquidity", 25_000, "$25,000", "minLiquidityUsd");

  const defaultRules: RuleResult[] =
    verdict === "BLOCK"
      ? [
          { rule: "pool_age", status: "warn", text: "Top pool is younger than 24 hours.", factIds: [f3.id] },
          { rule: "mint_authority", status: "block", text: "Mint authority is active: the deployer can still print supply.", factIds: [f1.id] },
          { rule: "min_liquidity", status: "missing", text: "Pool liquidity is unavailable or unknown.", factIds: [f3.id] },
          { rule: "freeze_authority", status: "pass", text: "Freeze authority is revoked.", factIds: [f2.id] },
        ]
      : verdict === "WARN"
        ? [
            { rule: "mint_authority", status: "pass", text: "Mint authority is revoked.", factIds: [f1.id] },
            { rule: "pool_age", status: "warn", text: "Top pool is younger than 24 hours.", factIds: [f3.id] },
          ]
        : [
            { rule: "mint_authority", status: "pass", text: "Mint authority is revoked.", factIds: [f1.id] },
            { rule: "freeze_authority", status: "pass", text: "Freeze authority is revoked.", factIds: [f2.id] },
            { rule: "price_deviation", status: "pending", text: "No swap quote yet.", factIds: [f3.id] },
          ];

  return {
    memo: "",
    mint,
    flags: [],
    policy: { verdict, rules: rules ?? defaultRules, policy: DEFAULT_POLICY },
    dropped: [],
    narrated: false,
    ledger,
    signals: {},
    errors: [],
    trusted: false,
  };
}

describe("discover helpers", () => {
  it("sanitizes control/bidi chars, collapses whitespace, and enforces <= 40 chars safely", () => {
    expect(sanitizeText("  Evil\n\r\t\x00\u202EToken  Name  ", 40)).toBe("Evil Token Name");
    const long = "A".repeat(55);
    expect(sanitizeText(long, 40)?.length).toBe(40);
    // Surrogate-pair boundary: 20 emojis = 40 UTF-16 code units; 21st must not leave half-surrogate
    const emojis = "🚀".repeat(25);
    const out = sanitizeText(emojis, 40)!;
    expect(out.length).toBeLessThanOrEqual(40);
    expect(out).toBe("🚀".repeat(20));
    expect(sanitizeText("   \n\t  ", 40)).toBeNull();
  });

  it("formats pool age and recognises trusted/quote mints", () => {
    expect(formatPoolAge(0.5)).toBe("30m");
    expect(formatPoolAge(12.34)).toBe("12.3h");
    expect(formatPoolAge(72)).toBe("3.0d");
    expect(isTrustedOrQuoteMint("So11111111111111111111111111111111111111112")).toBe(true); // wSOL
    expect(isTrustedOrQuoteMint("So11111111111111111111111111111111111111111")).toBe(true); // native SOL
    expect(isTrustedOrQuoteMint("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v")).toBe(true); // USDC
    expect(isTrustedOrQuoteMint("Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB")).toBe(true); // USDT
    for (const t of TRUSTED_TOKENS) expect(isTrustedOrQuoteMint(t.mint)).toBe(true);
    expect(isTrustedOrQuoteMint(fakeMint())).toBe(false);
  });
});

describe("discoverPools", () => {
  it("maps pools (<= 10), falls back to included price, computes age vs now, and cites every metric in one Ledger", async () => {
    const m1 = fakeMint();
    const m2 = fakeMint();
    const items = [
      makePool({
        idx: 0,
        mint: m1,
        symbol: "WOJAK",
        name: "  Wojak\n\tThe\u202EMemeCoinWithAnExcessivelyLongTokenTitle12345  ",
        dex: "raydium",
        priceAttr: "0.002108",
        reserve: "189262.5",
        vol24h: "150000",
        chg24h: "14.2",
        createdAt: "2026-12-03T12:00:00Z", // exactly 24h before NOW
        buys: 310,
        sells: 220,
      }),
      makePool({
        idx: 1,
        mint: m2,
        symbol: "FALLBK",
        name: "Fallback Price Token",
        dex: "orca",
        priceAttr: null, // absent on pool attributes -> falls back to included[1].attributes.price_usd
        priceInc: "0.55",
        reserve: "42000",
        vol24h: "9100",
        chg24h: "-6.75",
        createdAt: "2026-12-04T11:30:00Z", // 0.5h before NOW
        buys: 12,
        sells: 34,
      }),
      ...Array.from({ length: 12 }, (_, k) => makePool({ idx: k + 2, mint: fakeMint() })),
    ];

    const analyze = vi.fn(async (mint: string) => makeAnalysis(mint, mint === m1 ? "PASS" : "BLOCK"));
    const cg = {
      onchainTrendingPools: vi.fn(async () => makePoolsResponse(items, "trending")),
      onchainNewPools: vi.fn(async () => makePoolsResponse([], "new")),
    };

    const res = await discoverPools({ cg, analyze, now: () => NOW }, { kind: "trending", screen: true });

    expect(cg.onchainTrendingPools).toHaveBeenCalledTimes(1);
    expect(cg.onchainNewPools).not.toHaveBeenCalled();
    expect(res.kind).toBe("trending");
    expect(res.screened).toBe(true);
    expect(res.generatedAt).toBe(NOW.toISOString());
    expect(res.pools).toHaveLength(10); // capped at top 10
    expect(res.attribution).toMatch(/CoinGecko/);
    expect(res.attribution).toMatch(/GeckoTerminal/);

    const p0 = res.pools[0]!;
    expect(p0.poolName).toBe("WOJAK / SOL");
    expect(p0.poolAddress).toBe("POOL_ADDR_0");
    expect(p0.dex).toBe("raydium");
    expect(p0.baseToken.mint).toBe(m1);
    expect(p0.baseToken.symbol).toBe("WOJAK");
    expect(p0.baseToken.name!.length).toBeLessThanOrEqual(40);
    expect(p0.baseToken.name).not.toMatch(/[\n\t\u202E]/);
    expect(p0.priceUsd).toBe(0.002108);
    expect(p0.liquidityUsd).toBe(189262.5);
    expect(p0.volume24hUsd).toBe(150000);
    expect(p0.priceChange24hPct).toBe(14.2);
    expect(p0.poolAgeHours).toBe(24);
    expect(p0.txns24h).toEqual({ buys: 310, sells: 220 });

    const p1 = res.pools[1]!;
    expect(p1.priceUsd).toBe(0.55);
    expect(p1.poolAgeHours).toBe(0.5);

    // Every factId in pools and screen reasons must resolve to res.facts and res.sources
    const factMap = new Map(res.facts.map((f) => [f.id, f]));
    const sourceMap = new Map(res.sources.map((s) => [s.id, s]));
    expect(factMap.get(p1.factIds.priceUsd!)?.path).toBe("included[1].attributes.price_usd");
    expect(factMap.get(p0.factIds.priceUsd!)?.path).toBe("data[0].attributes.base_token_price_usd");
    for (const pool of res.pools) {
      for (const fid of Object.values(pool.factIds)) {
        if (!fid) continue;
        const f = factMap.get(fid);
        expect(f).toBeDefined();
        expect(sourceMap.has(f!.sourceId)).toBe(true);
      }
      if (pool.screen) {
        expect(pool.screen.reasons.length).toBeLessThanOrEqual(2);
        for (const r of pool.screen.reasons) {
          for (const fid of r.factIds) {
            const f = factMap.get(fid);
            expect(f).toBeDefined();
            expect(sourceMap.has(f!.sourceId)).toBe(true);
          }
        }
      }
    }

    // Top 2 reasons prioritization for BLOCK: block + missing before warn/pass
    expect(p1.screen?.verdict).toBe("BLOCK");
    expect(p1.screen?.reasons).toHaveLength(2);
    expect(p1.screen?.reasons[0]?.text).toMatch(/Mint authority is active/);
    expect(p1.screen?.reasons[1]?.text).toMatch(/Pool liquidity is unavailable/);
    // Top 2 reasons for PASS: pass rules (skips pending)
    expect(p0.screen?.verdict).toBe("PASS");
    expect(p0.screen?.reasons).toHaveLength(2);
    expect(p0.screen?.reasons[0]?.text).toMatch(/Mint authority is revoked/);
  });

  it("skips trusted/quote assets and invalid mints without consuming the 5-token screen cap", async () => {
    const usdc = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
    const wsol = "So11111111111111111111111111111111111111112";
    const usdt = "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB";
    const fakeUsdcMint = fakeMint(); // spoofed symbol "USDC" with untrusted mint must STILL be screened!
    const memes = [fakeUsdcMint, fakeMint(), fakeMint(), fakeMint(), fakeMint(), fakeMint()];

    const items = [
      makePool({ idx: 0, mint: wsol, symbol: "SOL", name: "Wrapped SOL" }),
      makePool({ idx: 1, mint: usdc, symbol: "USDC", name: "USD Coin" }),
      makePool({ idx: 2, mint: usdt, symbol: "USDT", name: "Tether USD" }),
      makePool({ idx: 3, mint: "invalid-mint", symbol: "BAD", includeToken: false }),
      makePool({ idx: 4, mint: memes[0]!, symbol: "USDC", name: "Fake USDC Memecoin" }),
      // Duplicate pool for memes[1] — must count as ONE distinct token, attached to BOTH pools
      makePool({ idx: 5, mint: memes[1]!, symbol: "MEME1", dex: "raydium" }),
      makePool({ idx: 6, mint: memes[1]!, symbol: "MEME1", dex: "orca" }),
      makePool({ idx: 7, mint: memes[2]!, symbol: "MEME2" }),
      makePool({ idx: 8, mint: memes[3]!, symbol: "MEME3" }),
      makePool({ idx: 9, mint: memes[4]!, symbol: "MEME4" }),
      makePool({ idx: 10, mint: memes[5]!, symbol: "MEME5" }), // beyond 10 pool cap anyway
    ];

    const analyzed: string[] = [];
    const analyze = vi.fn(async (mint: string) => {
      analyzed.push(mint);
      return makeAnalysis(mint, "WARN");
    });
    const cg = {
      onchainTrendingPools: vi.fn(async () => makePoolsResponse(items, "trending")),
      onchainNewPools: vi.fn(async () => makePoolsResponse(items, "new")),
    };

    const res = await discoverPools({ cg, analyze, now: () => NOW }, { kind: "new", screen: true });

    expect(cg.onchainNewPools).toHaveBeenCalledTimes(1);
    expect(analyzed).toEqual([memes[0], memes[1], memes[2], memes[3], memes[4]]);
    expect(analyze).toHaveBeenCalledTimes(5);

    // Trusted pools marked trusted, not screened
    expect(res.pools[0]).toMatchObject({ trusted: true, screen: null });
    expect(res.pools[1]).toMatchObject({ trusted: true, screen: null });
    expect(res.pools[2]).toMatchObject({ trusted: true, screen: null });
    // Invalid mint skipped cleanly
    expect(res.pools[3]).toMatchObject({ trusted: false, screen: null });
    // Spoofed USDC screened!
    expect(res.pools[4]?.trusted).toBe(false);
    expect(res.pools[4]?.screen?.verdict).toBe("WARN");
    // Both pools for memes[1] received the shared screen verdict
    expect(res.pools[5]?.screen?.verdict).toBe("WARN");
    expect(res.pools[6]?.screen?.verdict).toBe("WARN");
  });

  it("enforces screen cap of 5 distinct tokens even when 8 distinct untrusted pools are present", async () => {
    const mints = Array.from({ length: 8 }, () => fakeMint());
    const items = mints.map((m, idx) => makePool({ idx, mint: m }));
    const analyze = vi.fn(async (mint: string) => makeAnalysis(mint, "PASS"));
    const cg = {
      onchainTrendingPools: vi.fn(async () => makePoolsResponse(items)),
      onchainNewPools: vi.fn(async () => makePoolsResponse([])),
    };

    const res = await discoverPools({ cg, analyze, now: () => NOW }, { kind: "trending", screen: true });
    expect(analyze).toHaveBeenCalledTimes(5);
    expect(res.pools.slice(0, 5).every((p) => p.screen?.verdict === "PASS")).toBe(true);
    expect(res.pools.slice(5).every((p) => p.screen === null)).toBe(true);
  });

  it("caps screening concurrency at 2 and isolates per-token failures cleanly", async () => {
    const mints = Array.from({ length: 5 }, () => fakeMint());
    const items = mints.map((m, idx) => makePool({ idx, mint: m }));

    let active = 0;
    let maxActive = 0;
    const analyze = vi.fn(async (mint: string) => {
      active++;
      maxActive = Math.max(maxActive, active);
      await new Promise((r) => setTimeout(r, 15));
      active--;
      if (mint === mints[1] || mint === mints[3]) {
        throw new Error("RPC exploded with SECRET_API_KEY_999");
      }
      return makeAnalysis(mint, mint === mints[0] ? "PASS" : "BLOCK");
    });

    const cg = {
      onchainTrendingPools: vi.fn(async () => makePoolsResponse(items)),
      onchainNewPools: vi.fn(async () => makePoolsResponse([])),
    };

    const res = await discoverPools({ cg, analyze, now: () => NOW }, { kind: "trending", screen: true });

    expect(maxActive).toBe(2);
    expect(res.pools[0]?.screen?.verdict).toBe("PASS");
    expect(res.pools[1]?.screen).toEqual({ verdict: null, reasons: [], error: "data unavailable" });
    expect(res.pools[2]?.screen?.verdict).toBe("BLOCK");
    expect(res.pools[3]?.screen).toEqual({ verdict: null, reasons: [], error: "data unavailable" });
    expect(res.pools[4]?.screen?.verdict).toBe("BLOCK");
    expect(JSON.stringify(res)).not.toContain("SECRET_API_KEY_999");
  });

  it("skips all screening when screen=false", async () => {
    const items = [makePool({ idx: 0, mint: fakeMint() }), makePool({ idx: 1, mint: fakeMint() })];
    const analyze = vi.fn(async (mint: string) => makeAnalysis(mint, "PASS"));
    const cg = {
      onchainTrendingPools: vi.fn(async () => makePoolsResponse(items)),
      onchainNewPools: vi.fn(async () => makePoolsResponse([])),
    };

    const res = await discoverPools({ cg, analyze, now: () => NOW }, { kind: "trending", screen: false });
    expect(analyze).not.toHaveBeenCalled();
    expect(res.screened).toBe(false);
    expect(res.pools.every((p) => p.screen === null)).toBe(true);
  });
});
