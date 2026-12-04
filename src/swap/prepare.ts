import { createHash } from "node:crypto";
import { Connection, PublicKey, VersionedTransaction, type AddressLookupTableAccount } from "@solana/web3.js";
import { analyzeToken, type AnalyzeResult } from "../agent/analyze.js";
import { buildSwap, JUPITER_BASE_URL, SOL_DECIMALS, WSOL_MINT, type JupiterClient } from "../jupiter/client.js";
import { isSolanaAddress, type SolanaClient } from "../solana/client.js";
import type { CoinGeckoApi } from "../coingecko/endpoints.js";
import { DEFAULT_POLICY, priceDeviationPct, type Policy } from "../policy/policy.js";
import type { FetchLike } from "../types.js";
import { TOKEN_PROGRAM, deriveAta, verifyUnsignedSwap } from "./verify.js";
import { assessNeed, explainSimulationError, solToLamports } from "./funds.js";

/** Read/simulate-only RPC surface. There is deliberately no send method anywhere in ApeGuard. */
export interface SwapRpc {
  getAddressLookupTable(key: PublicKey): Promise<AddressLookupTableAccount | null>;
  /** Native SOL balance in lamports. 0 if the account does not exist. */
  getBalance(address: string): Promise<bigint>;
  /** Raw token balance of an SPL token account (0n if it does not exist). */
  getTokenBalance(account: string): Promise<bigint>;
  simulateExit?(tx: VersionedTransaction, input: string, wallet: string, wsol?: string): Promise<{
    err: unknown; input?: { data: string; program: string } | null; lamports?: bigint; wsolLamports?: bigint;
  }>;
  simulate(tx: VersionedTransaction, accountToReturn: string): Promise<{ err: unknown; unitsConsumed?: number; accountDataB64?: string | null }>;
}

export function web3SwapRpc(url: string): SwapRpc {
  const c = new Connection(url, "confirmed");
  return {
    async getAddressLookupTable(k) {
      return (await c.getAddressLookupTable(k)).value;
    },
    async getBalance(a) {
      return BigInt(await c.getBalance(new PublicKey(a)));
    },
    async getTokenBalance(a) {
      try {
        return BigInt((await c.getTokenAccountBalance(new PublicKey(a))).value.amount);
      } catch {
        return 0n;
      }
    },
    async simulateExit(tx, input, wallet, wsol) {
      const r = await c.simulateTransaction(tx, { sigVerify: false, replaceRecentBlockhash: true,
        accounts: { encoding: "base64", addresses: wsol ? [input, wallet, wsol] : [input, wallet] } });
      const [account, payer, wrapped] = r.value.accounts ?? [];
      return { err: r.value.err, input: account === null ? null : account ? { data: account.data[0]!, program: account.owner } : undefined,
        wsolLamports: wrapped === null ? 0n : wrapped && Number.isSafeInteger(wrapped.lamports) ? BigInt(wrapped.lamports) : undefined,
        lamports: payer && Number.isSafeInteger(payer.lamports) ? BigInt(payer.lamports) : undefined };
    },
    async simulate(tx, acct) {
      // sigVerify:false => nothing is signed; replaceRecentBlockhash avoids stale-hash false negatives.
      const r = await c.simulateTransaction(tx, { sigVerify: false, replaceRecentBlockhash: true, accounts: { encoding: "base64", addresses: [acct] } });
      return { err: r.value.err, unitsConsumed: r.value.unitsConsumed, accountDataB64: (r.value.accounts?.[0]?.data as [string, string] | undefined)?.[0] ?? null };
    },
  };
}

export interface PrepareIntent {
  /** PUBLIC wallet address of the user. ApeGuard never sees a private key. */
  wallet: string;
  mint: string;
  amountSol: number;
  slippageBps?: number;
}

export interface PrepareDeps {
  cg: CoinGeckoApi;
  sol: SolanaClient;
  jupiter: JupiterClient;
  rpc: SwapRpc;
  fetch?: FetchLike;
  jupiterBaseUrl?: string;
  policy?: Policy;
  now?: () => Date;
  /** Approval lifetime (ms). */
  ttlMs?: number;
}

export interface Prepared {
  status: "prepared";
  /** base64 UNSIGNED v0 transaction. The wallet signs and sends it; ApeGuard never does. */
  unsignedTransaction: string;
  approvalHash: string;
  expiresAt: string;
  simulation: { unitsConsumed?: number; minOutRaw: string; simulatedOutputDeltaRaw: string };
  analysis: AnalyzeResult;
}
export interface Refused {
  status: "refused";
  reasons: string[];
  /** Fact ids backing the refusal (for citations in the memo). */
  factIds: string[];
  analysis?: AnalyzeResult;
  /** Raw diagnostic (simulation error JSON or lamport breakdown) for a collapsible UI detail. */
  detail?: string;
}

const refuse = (reasons: string[], factIds: string[] = [], analysis?: AnalyzeResult, detail?: string): Refused => ({ status: "refused", reasons, factIds, analysis, ...(detail ? { detail } : {}) });

/**
 * The swap gate. Every call re-gathers fresh evidence and re-quotes; the build step is reached only if
 *  1) the policy verdict is PASS, 2) the price-deviation rule was actually evaluated and passed (a "pending" rule is not enough),
 *  3) the worst-case price (minimum output) is still inside the deviation tolerance,
 *  4) the built transaction passes the structural allowlist, and 5) simulation succeeds and credits the user at least the minimum output.
 * Any failure returns a cited refusal and NO transaction bytes.
 */
export async function prepareSwap(intent: PrepareIntent, deps: PrepareDeps): Promise<Prepared | Refused> {
  const now = deps.now ?? (() => new Date());
  const policy = deps.policy ?? DEFAULT_POLICY;
  if (!isSolanaAddress(intent.wallet)) return refuse(["wallet is not a valid Solana address"]);
  if (!isSolanaAddress(intent.mint)) return refuse(["mint is not a valid Solana address"]);
  if (!(intent.amountSol > 0)) return refuse(["amount must be positive"]);

  const a = await analyzeToken({ cg: deps.cg, sol: deps.sol, llm: null, jupiter: deps.jupiter, amountSol: intent.amountSol, slippageBps: intent.slippageBps, policy, now }, intent.mint);
  const failing = a.policy.rules.filter((r) => r.status !== "pass" && r.status !== "info");
  const dev = a.policy.rules.find((r) => r.rule === "price_deviation");
  if (a.policy.verdict !== "PASS" || dev?.status !== "pass") {
    const why = failing.map((r) => `${r.rule}: ${r.status.toUpperCase()} - ${r.text}`);
    return refuse([`policy verdict is ${a.policy.verdict}, swap not built`, ...why], failing.flatMap((r) => r.factIds), a);
  }
  if (a.signals.tokenProgram !== TOKEN_PROGRAM) return refuse(["only classic SPL Token mints are supported for swap building"], [], a);
  const quote = a.quote;
  if (!quote || a.decimals === undefined) return refuse(["no quote available"], [], a);

  // Worst case (minimum output) must still be within tolerance.
  const solUsd = Number(a.ledger.byLabel("SOL price (USD, CoinGecko onchain)")?.value);
  const ref = a.signals.priceUsd;
  const lamportsIn = BigInt(quote.inAmount);
  const minOut = BigInt(quote.otherAmountThreshold);
  if (!(solUsd > 0) || !ref || minOut <= 0n) return refuse(["reference prices unavailable for the worst-case check"], [], a);
  const worstPrice = ((Number(lamportsIn) / 10 ** SOL_DECIMALS) * solUsd) / (Number(minOut) / 10 ** a.decimals);
  const worstDev = priceDeviationPct(worstPrice, ref);
  if (worstDev > policy.maxPriceDeviationPct) {
    return refuse([`worst-case price at minimum output deviates ${worstDev.toFixed(2)}% from the CoinGecko price (limit ${policy.maxPriceDeviationPct}%)`], dev.factIds, a);
  }

  // Pre-check native SOL so we refuse with a clear message instead of a later
  // Token program Custom:1 (insufficient funds on the wSOL wrap).
  const amountLamports = solToLamports(intent.amountSol);
  let need;
  try {
    const wsolAta = deriveAta(intent.wallet, WSOL_MINT);
    const userOutAta = deriveAta(intent.wallet, intent.mint);
    const [balanceLamports, wsolLamports, outLamports] = await Promise.all([
      deps.rpc.getBalance(intent.wallet),
      deps.rpc.getBalance(wsolAta),
      deps.rpc.getBalance(userOutAta),
    ]);
    need = assessNeed({
      balanceLamports,
      amountLamports,
      wsolAtaExists: wsolLamports > 0n,
      outAtaExists: outLamports > 0n,
    });
  } catch (e) {
    return refuse([`could not read the wallet's SOL balance from RPC: ${e instanceof Error ? e.message : String(e)}`], [], a);
  }
  if (!need.enough && need.message) return refuse([need.message], [], a, need.breakdown);

  const doFetch = deps.fetch ?? ((u, i) => fetch(u, i));
  let built;
  try {
    built = await buildSwap(deps.jupiterBaseUrl ?? JUPITER_BASE_URL, doFetch, quote, intent.wallet);
  } catch (e) {
    return refuse([`swap build failed: ${e instanceof Error ? e.message : String(e)}`], [], a);
  }

  let tx: VersionedTransaction;
  try {
    tx = VersionedTransaction.deserialize(Buffer.from(built.swapTransaction, "base64"));
  } catch {
    return refuse(["built transaction does not decode"], [], a);
  }
  const tables: AddressLookupTableAccount[] = [];
  for (const l of tx.message.addressTableLookups) {
    const t = await deps.rpc.getAddressLookupTable(l.accountKey);
    if (!t) return refuse(["address lookup table could not be resolved"], [], a);
    tables.push(t);
  }
  const v = verifyUnsignedSwap(built.swapTransaction, { wallet: intent.wallet, mint: intent.mint, wsolMint: WSOL_MINT, lamportsIn }, tables);
  if (!v.ok || !v.userOutAta || !v.messageB64) return refuse(["transaction failed verification", ...v.problems], [], a);

  const pre = await deps.rpc.getTokenBalance(v.userOutAta);
  const sim = await deps.rpc.simulate(tx, v.userOutAta);
  if (sim.err) {
    const explained = explainSimulationError(sim.err);
    return refuse([explained.message], [], a, explained.raw);
  }
  if (!sim.accountDataB64) return refuse(["simulation did not return the output token account"], [], a);
  const data = Buffer.from(sim.accountDataB64, "base64");
  if (data.length < 72) return refuse(["simulated output account is not a token account"], [], a);
  const post = data.readBigUInt64LE(64);
  const delta = post - pre;
  if (delta < minOut) return refuse([`simulated output credit ${delta} is below the minimum output ${minOut}`], [], a);

  const expiresAt = new Date(now().getTime() + (deps.ttlMs ?? 30_000)).toISOString();
  const approvalHash = createHash("sha256")
    .update(
      JSON.stringify({
        wallet: intent.wallet,
        mint: intent.mint,
        lamportsIn: lamportsIn.toString(),
        minOut: minOut.toString(),
        verdict: a.policy.verdict,
        policy,
        rules: a.policy.rules.map((r) => [r.rule, r.status, r.factIds]),
        facts: a.ledger.facts.map((f) => [f.id, f.label, f.value, f.sourceId]),
        message: v.messageB64,
        expiresAt,
      }),
    )
    .digest("hex");
  return {
    status: "prepared",
    unsignedTransaction: built.swapTransaction,
    approvalHash,
    expiresAt,
    simulation: { unitsConsumed: sim.unitsConsumed, minOutRaw: minOut.toString(), simulatedOutputDeltaRaw: delta.toString() },
    analysis: a,
  };
}
