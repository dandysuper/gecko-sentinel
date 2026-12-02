import { describe, expect, it } from "vitest";
import { CoinGeckoClient } from "../src/coingecko/client.js";
import { CoinGeckoApi } from "../src/coingecko/endpoints.js";
import { SolanaClient } from "../src/solana/client.js";
import { analyzeToken } from "../src/agent/analyze.js";
import { classifyHolders } from "../src/agent/holders.js";
import { PublicKey } from "@solana/web3.js";
import { MINT, mockFetch, stubRpc } from "./fixtures/data.js";

// TEST FIXTURES: made-up holders; not live data.
const H = (rank: number, address: string, percentage: number, label: string | null = null) => ({ rank, address, label, percentage });
const ORCA = "whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc";

describe("classifyHolders", () => {
  it("excludes labeled LP/exchange, known sinks, pool accounts and AMM-owned accounts, with reasons", () => {
    const r = classifyHolders({
      holders: [H(1, "5Q544fKrFoe6tsEbD7S8EmxGTJYAKtTVhAW5Q5pge4j1", 20, "LP"), H(2, "BIN", 10, "Binance 5"), H(3, "POOL1", 8), H(4, "VAULT", 7), H(5, "WHALE", 6), H(6, "1nc1nerator11111111111111111111111111111111", 5), H(7, "W2", 4, "Wallet 3")],
      poolAddresses: new Set(["POOL1"]),
      owners: { VAULT: ORCA, WHALE: "11111111111111111111111111111111", W2: "11111111111111111111111111111111" },
    });
    expect(r.kept.map((h) => h.address)).toEqual(["WHALE", "W2"]);
    const why = Object.fromEntries(r.excluded.map((x) => [x.address, x.reason]));
    expect(why["5Q544fKrFoe6tsEbD7S8EmxGTJYAKtTVhAW5Q5pge4j1"]).toMatch(/Raydium AMM authority/);
    expect(why.BIN).toMatch(/labeled "Binance 5"/);
    expect(why.POOL1).toMatch(/liquidity pool account/);
    expect(why.VAULT).toMatch(/Orca Whirlpool/);
    expect(why["1nc1nerator11111111111111111111111111111111"]).toMatch(/burn/);
  });
  it("does not exclude ordinary labeled wallets or unknown owners", () => {
    const r = classifyHolders({ holders: [H(1, "A", 5, "Wallet 3"), H(2, "B", 4)], owners: { A: null, B: "SomeUnknownProgram111111111111111111111111111" } });
    expect(r.excluded).toEqual([]);
  });
});

function run(holders: ReturnType<typeof H>[], owners: Record<string, string | null> = {}, pools?: unknown) {
  const fx: Record<string, unknown> = {
    [`/onchain/networks/solana/tokens/${MINT}/top_holders`]: { data: { attributes: { holders: holders.map((h) => ({ ...h, percentage: String(h.percentage), value: "1" })) } } },
  };
  if (pools) fx[`/onchain/networks/solana/tokens/${MINT}/pools`] = pools;
  const cg = new CoinGeckoApi(new CoinGeckoClient({ apiKey: "TESTKEY", fetch: mockFetch(fx), minIntervalMs: 0, sleep: async () => {} }));
  return analyzeToken({ cg, sol: new SolanaClient("http://stub", stubRpc({ mintAuthority: null, freezeAuthority: null, owners })), now: () => new Date("2026-12-02T00:00:00Z") }, MINT);
}

describe("top-10 share excludes pools (TEST FIXTURES)", () => {
  const LPAUTH = PublicKey.unique().toBase58();
  const VAULT = PublicKey.unique().toBase58();
  const holders = [H(1, LPAUTH, 40, "LP"), H(2, VAULT, 12), ...Array.from({ length: 12 }, (_, i) => H(i + 3, PublicKey.unique().toBase58(), 2))];
  it("recomputes the share without pools, cites raw share and each excluded wallet", async () => {
    const r = await run(holders, { [VAULT]: ORCA });
    // kept top 10 = 10 x 2% = 20%, raw top 10 = 40 + 12 + 8x2 = 68%
    expect(r.memo).toMatch(/\| Top-10 holders share \| 20\.00%/);
    expect(r.memo).toMatch(/Top-10 holders share \(raw, before exclusions\) \| 68\.00%/);
    expect(r.memo).toMatch(/Wallets excluded from holder concentration \| 2 wallet\(s\), 52\.00% of supply/);
    expect(r.memo).toMatch(/Excluded holder #1 .*labeled .{0,2}LP/);
    expect(r.memo).toMatch(/Excluded holder #2 .*owned by Orca Whirlpool program/);
    expect(r.policy.rules.find((x) => x.rule === "top10_holders")?.status).toBe("pass");
  });
  it("a token with a genuinely concentrated whale base still BLOCKs", async () => {
    const whales = [H(1, PublicKey.unique().toBase58(), 40, "LP"), ...Array.from({ length: 12 }, (_, i) => H(i + 2, PublicKey.unique().toBase58(), 8))];
    const r = await run(whales);
    expect(r.policy.rules.find((x) => x.rule === "top10_holders")?.status).toBe("block");
  });
  it("matches CoinGecko pool addresses", async () => {
    const POOLACCT = PublicKey.unique().toBase58();
    const pools = { data: [{ id: "solana_P1", attributes: { name: "X / SOL", address: POOLACCT, pool_created_at: "2025-11-03T20:41:29Z", reserve_in_usd: "189262.5", volume_usd: { h24: "1" }, price_change_percentage: {}, transactions: { h24: { buys: 1, sells: 1 } } }, relationships: { dex: { data: { id: "raydium" } } } }] };
    const r = await run([H(1, POOLACCT, 55), H(2, PublicKey.unique().toBase58(), 3)], {}, pools);
    expect(r.memo).toMatch(/liquidity pool account \(CoinGecko pools list\)/);
    expect(r.policy.rules.find((x) => x.rule === "top10_holders")?.status).toBe("pass");
  });
  it("without RPC owner lookup it still uses labels and records a data gap", async () => {
    const cg = new CoinGeckoApi(new CoinGeckoClient({ apiKey: "T", fetch: mockFetch({ [`/onchain/networks/solana/tokens/${MINT}/top_holders`]: { data: { attributes: { holders: [{ rank: 1, address: PublicKey.unique().toBase58(), label: "LP", percentage: "50", value: "1" }, { rank: 2, address: PublicKey.unique().toBase58(), label: null, percentage: "1", value: "1" }] } } } }), minIntervalMs: 0, sleep: async () => {} }));
    const rpc = stubRpc({ mintAuthority: null, freezeAuthority: null });
    delete (rpc as { getMultipleAccountsInfo?: unknown }).getMultipleAccountsInfo;
    const r = await analyzeToken({ cg, sol: new SolanaClient("http://stub", rpc) }, MINT);
    expect(r.memo).toContain("holder owner-program check unavailable");
    expect(r.memo).toMatch(/\| Top-10 holders share \| 1\.00%/);
  });
});
