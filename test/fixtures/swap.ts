import { ComputeBudgetProgram, PublicKey, SystemProgram, TransactionInstruction, TransactionMessage, VersionedTransaction } from "@solana/web3.js";
import { CoinGeckoClient } from "../../src/coingecko/client.js";
import { CoinGeckoApi } from "../../src/coingecko/endpoints.js";
import { SolanaClient } from "../../src/solana/client.js";
import { JupiterClient, WSOL_MINT } from "../../src/jupiter/client.js";
import type { SwapRpc } from "../../src/swap/prepare.js";
import { ATA_PROGRAM, JUPITER_V6_PROGRAM, TOKEN_PROGRAM, deriveAta } from "../../src/swap/verify.js";
import { MINT, mockFetch, stubRpc } from "./data.js";

// ===== TEST FIXTURES ONLY: made-up prices, a throwaway public key, and a hand-built unsigned transaction. No live data, no private keys. =====
export const WALLET = PublicKey.unique().toBase58();
export const LAMPORTS = 100_000_000n;
export const FAIR_OUT = Math.round((10 / 0.002108) * 1e6);
export const MIN_OUT = Math.floor(FAIR_OUT * 0.995);
export const FIX = {
  [`/onchain/simple/networks/solana/token_price/${WSOL_MINT}`]: { data: { attributes: { token_prices: { [WSOL_MINT]: "100" } } } },
  [`/onchain/networks/solana/tokens/${MINT}/top_holders`]: { data: { attributes: { holders: [{ rank: 1, address: "H1", label: null, percentage: "5", value: "1" }, { rank: 2, address: "H2", label: null, percentage: "3", value: "1" }] } } },
};

export const pk = (s: string) => new PublicKey(s);
export const wsolAta = deriveAta(WALLET, WSOL_MINT);
export const outAta = deriveAta(WALLET, MINT);

export function buildTx(opts: { payer?: string; extra?: TransactionInstruction[]; transferTo?: string; amount?: bigint; skipJupiter?: boolean } = {}): string {
  const wallet = pk(opts.payer ?? WALLET);
  const ixs: TransactionInstruction[] = [
    ComputeBudgetProgram.setComputeUnitLimit({ units: 300_000 }),
    new TransactionInstruction({ programId: pk(ATA_PROGRAM), keys: [{ pubkey: wallet, isSigner: true, isWritable: true }, { pubkey: pk(outAta), isSigner: false, isWritable: true }, { pubkey: pk(WALLET), isSigner: false, isWritable: false }, { pubkey: pk(MINT), isSigner: false, isWritable: false }, { pubkey: SystemProgram.programId, isSigner: false, isWritable: false }, { pubkey: pk(TOKEN_PROGRAM), isSigner: false, isWritable: false }], data: Buffer.from([1]) }),
    SystemProgram.transfer({ fromPubkey: pk(WALLET), toPubkey: pk(opts.transferTo ?? wsolAta), lamports: opts.amount ?? LAMPORTS }),
    new TransactionInstruction({ programId: pk(TOKEN_PROGRAM), keys: [{ pubkey: pk(wsolAta), isSigner: false, isWritable: true }], data: Buffer.from([17]) }),
  ];
  if (!opts.skipJupiter) ixs.push(new TransactionInstruction({ programId: pk(JUPITER_V6_PROGRAM), keys: [{ pubkey: pk(wsolAta), isSigner: false, isWritable: true }, { pubkey: pk(outAta), isSigner: false, isWritable: true }], data: Buffer.from([1, 2, 3]) }));
  ixs.push(new TransactionInstruction({ programId: pk(TOKEN_PROGRAM), keys: [{ pubkey: pk(wsolAta), isSigner: false, isWritable: true }, { pubkey: pk(WALLET), isSigner: false, isWritable: true }, { pubkey: pk(WALLET), isSigner: true, isWritable: false }], data: Buffer.from([9]) }));
  ixs.push(...(opts.extra ?? []));
  const msg = new TransactionMessage({ payerKey: wallet, recentBlockhash: PublicKey.unique().toBase58(), instructions: ixs }).compileToV0Message();
  return Buffer.from(new VersionedTransaction(msg).serialize()).toString("base64");
}


export function setup(o: { outAmount?: number; threshold?: number; txB64?: string; simErr?: unknown; credit?: bigint; override?: Record<string, unknown>; rpcAuth?: { mintAuthority: string | null; freezeAuthority: string | null }; lamports?: bigint | ((address: string) => bigint) } = {}) {
  const log: string[] = [];
  const cg = new CoinGeckoApi(new CoinGeckoClient({ apiKey: "TESTKEY", fetch: mockFetch({ ...FIX, ...(o.override ?? {}) }), minIntervalMs: 0, sleep: async () => {} }));
  const out = o.outAmount ?? FAIR_OUT;
  const fetch = async (url: string, init?: RequestInit) => {
    const u = new URL(url);
    if (u.pathname.endsWith("/quote")) {
      log.push("quote");
      return new Response(JSON.stringify({ inputMint: WSOL_MINT, outputMint: MINT, inAmount: u.searchParams.get("amount"), outAmount: String(out), otherAmountThreshold: String(o.threshold ?? Math.floor(out * 0.995)), swapMode: "ExactIn", slippageBps: 50, priceImpactPct: "0.001", routePlan: [{ swapInfo: { label: "FixtureDex" } }] }), { status: 200 });
    }
    log.push(`swap:${JSON.parse(String(init?.body)).userPublicKey === WALLET ? "wallet-ok" : "wallet-bad"}`);
    return new Response(JSON.stringify({ swapTransaction: o.txB64 ?? buildTx(), lastValidBlockHeight: 123 }), { status: 200 });
  };
  const rpc: SwapRpc = {
    async getAddressLookupTable() { return null; },
    async getBalance(address: string) {
      if (typeof o.lamports === "function") return o.lamports(address);
      if (o.lamports !== undefined) return o.lamports;
      return 10n * 1_000_000_000n; // 10 SOL: enough for fixture 0.1 SOL swaps
    },
    async getTokenBalance() { return 0n; },
    async simulate() {
      log.push("simulate");
      const data = Buffer.alloc(165);
      data.writeBigUInt64LE(o.credit ?? BigInt(MIN_OUT + 10), 64);
      return { err: o.simErr ?? null, unitsConsumed: 123456, accountDataB64: data.toString("base64") };
    },
  };
  const deps = { cg, sol: new SolanaClient("http://stub", stubRpc(o.rpcAuth ?? { mintAuthority: null, freezeAuthority: null })), jupiter: new JupiterClient({ fetch }), rpc, fetch, now: () => new Date("2026-12-02T00:00:00Z") };
  return { deps, log };
}
