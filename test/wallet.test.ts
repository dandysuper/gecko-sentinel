import { expect, it, vi } from "vitest";
import { PublicKey } from "@solana/web3.js";
import { SolanaClient, type MintRpc } from "../src/solana/client.js";
import { TOKEN_PROGRAM, TOKEN_2022_PROGRAM } from "../src/swap/verify.js";
import { walletMarketData, newContext } from "../src/agent/tools.js";
import { setup, WALLET } from "./fixtures/swap.js";
import { MINT, walletMetadata } from "./fixtures/data.js";

it("merges nonzero balances precisely and reads both programs", async () => {
  const second = PublicKey.unique().toBase58();
  const lookup = vi.fn(async (_owner, { programId }) => ({
    value: (programId.toBase58() === TOKEN_PROGRAM ? ["9007199254740993", "1", "0"] : ["5"]).map(amount => ({
      pubkey: PublicKey.unique(), account: { owner: programId, data: { parsed: { info: { owner: WALLET,
        mint: programId.toBase58() === TOKEN_PROGRAM ? MINT : second, tokenAmount: { amount, decimals: 2 }
      } } } }
    }))
  }));
  const sol = new SolanaClient("http://fixture", { getParsedTokenAccountsByOwner: lookup } as unknown as MintRpc);
  const rows = await sol.getTokenHoldings(WALLET);
  expect(rows.map(r => [r.program, r.uiAmount, r.accounts.length])).toEqual([
    [TOKEN_PROGRAM, "90071992547409.94", 2], [TOKEN_2022_PROGRAM, "0.05", 1]
  ]);
});

it("records batch metadata and price evidence", async () => {
  const { deps } = setup({ override: {
    [`/onchain/networks/solana/tokens/multi/${MINT}`]: walletMetadata,
    [`/onchain/simple/networks/solana/token_price/${MINT}`]: { data: { attributes: { token_prices: { [MINT]: "2" } } } }
  } });
  const ctx = newContext(deps.cg, deps.sol);
  const market = await walletMarketData(ctx, [MINT]);
  expect(market.names.get(MINT)?.symbol).toBe("FIX");
  expect(market.prices.get(MINT)).toBe(2);
  expect(ctx.ledger.facts).toHaveLength(2);
});

import { scanInventory } from "../src/wallet/scan.js";
import { Ledger } from "../src/ledger.js";
it("skips dust and capped rows, and isolates a failed analysis", async () => {
  const tokens = [5, 0.4, null].map((valueUsd, i) => ({ mint: String(i), valueUsd, priceUsd: null, name: null, symbol: null, amount: "1" }));
  const analyze = vi.fn(async () => { throw new Error("offline"); });
  const r = await scanInventory({ owner: WALLET, solBalance: "1", marketLookupsSkipped: 0, evidence: new Ledger(), attribution: "", tokens }, 1, analyze);
  expect(r.tokens.map(t => [t.verdict, t.skipped])).toEqual([["BLOCK",null],[null,"dust"],[null,"cap"]]);
  expect(analyze).toHaveBeenCalledTimes(1);
});

it("keeps unavailable prices unknown when market data is incomplete", async () => {
  const { deps } = setup({ override: {
    [`/onchain/networks/solana/tokens/multi/${MINT}`]: { data: null },
    [`/onchain/simple/networks/solana/token_price/${MINT}`]: { data: {} }
  } });
  const market = await walletMarketData(newContext(deps.cg, deps.sol), [MINT]);
  expect(market.prices.size).toBe(0);
  expect(market.names.size).toBe(0);
});

it("caps CoinGecko lookups for spam-airdrop wallets (prices then names, by value)", async () => {
  const { WALLET_PRICE_LOOKUP_MAX, WALLET_NAME_LOOKUP_MAX } = await import("../src/agent/tools.js");
  const { PublicKey } = await import("@solana/web3.js");
  const mints = Array.from({ length: WALLET_PRICE_LOOKUP_MAX + 50 }, () => PublicKey.unique().toBase58());
  const priceCalls: number[] = [];
  const nameCalls: number[] = [];
  const cg = {
    onchainSimplePrice: async (batch: string[]) => { priceCalls.push(batch.length); return { data: { data: { attributes: { token_prices: Object.fromEntries(batch.map((m, i) => [m, i === 0 ? "2" : null])) } } }, source: { kind: "coingecko", label: "t", endpoint: "/p", url: "u", fetchedAt: "t" } }; },
    onchainMultiTokens: async (batch: string[]) => { nameCalls.push(batch.length); return { data: { data: [] }, source: { kind: "coingecko", label: "t", endpoint: "/m", url: "u", fetchedAt: "t" } }; },
  };
  const { newContext: nc, walletMarketData: wmd } = await import("../src/agent/tools.js");
  const r = await wmd(nc(cg as never, {} as never), mints);
  expect(priceCalls.reduce((a, b) => a + b, 0)).toBe(WALLET_PRICE_LOOKUP_MAX);
  expect(priceCalls.every(n => n <= 100)).toBe(true);
  expect(nameCalls.reduce((a, b) => a + b, 0)).toBe(WALLET_NAME_LOOKUP_MAX);
  expect(nameCalls.every(n => n <= 30)).toBe(true);
  expect(r.pricedLookups).toBe(WALLET_PRICE_LOOKUP_MAX);
  expect(r.prices.size).toBe(3); // first mint of each 100-batch has a fixture price
});
