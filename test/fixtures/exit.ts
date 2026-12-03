import { createHash } from "node:crypto";
import { PublicKey, TransactionInstruction, TransactionMessage, VersionedTransaction } from "@solana/web3.js";
import { JupiterClient, WSOL_MINT } from "../../src/jupiter/client.js";
import { TOKEN_PROGRAM, JUPITER_V6_PROGRAM } from "../../src/swap/verify.js";
import { WALLET, outAta, setup, pk } from "./swap.js";
import { MINT } from "./data.js";

export function exitTx(extra: TransactionInstruction[] = [], payer = WALLET, route = true, raw = 100n) {
  const data = Buffer.alloc(32);
  createHash("sha256").update("global:route").digest().copy(data,0,0,8);
  data.writeBigUInt64LE(raw, data.length - 19);
  data.writeBigUInt64LE(10000000n, data.length - 11);
  data.writeUInt16LE(300, data.length - 3);
  const ix = new TransactionInstruction({ programId: pk(JUPITER_V6_PROGRAM), keys: [{ pubkey: pk(outAta), isSigner: false, isWritable: true }], data });
  const message = new TransactionMessage({ payerKey: pk(payer), instructions: route ? [ix,...extra] : extra, recentBlockhash: PublicKey.unique().toBase58() }).compileToV0Message();
  return Buffer.from(new VersionedTransaction(message).serialize()).toString("base64");
}

export function exitDeps(impact = "0.06", route = true, raw = 100n) {
  const { deps } = setup({ rpcAuth: { mintAuthority: WALLET, freezeAuthority: WALLET }, txB64: exitTx([], WALLET, true, raw) });
  deps.sol.getTokenHoldings = async () => [{ mint: MINT, program: TOKEN_PROGRAM, accounts: [{ address: outAta, rawAmount: "100" }], rawAmount: "100", uiAmount: "1", decimals: 2 }];
  deps.jupiter = new JupiterClient({ fetch: async () => Response.json({ inputMint: MINT, outputMint: WSOL_MINT,
    inAmount: String(raw), outAmount: "10000000", otherAmountThreshold: "9700000", swapMode: "ExactIn", slippageBps: 300,
    priceImpactPct: impact, routePlan: route ? [{ swapInfo: { label: "Fixture" } }] : [] }) });
  deps.rpc.simulateExit = async () => ({ err: null, input: null, lamports: 10010000000n });
  return deps;
}
