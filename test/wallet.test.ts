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
