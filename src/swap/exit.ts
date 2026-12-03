import { createHash } from "node:crypto";
import { VersionedTransaction, PublicKey } from "@solana/web3.js";
import { buildSwap, JupiterError, JUPITER_BASE_URL, WSOL_MINT } from "../jupiter/client.js";
import { formatUnits, isSolanaAddress } from "../solana/client.js";
import { BASE_FEE_LAMPORTS, PRIORITY_FEE_PAD_LAMPORTS, assessExitNeed, explainSimulationError, formatLamportsAsSol } from "./funds.js";
import type { PrepareDeps } from "./prepare.js";
import { deriveAta, verifyExitSwap } from "./verify.js";
import { Ledger } from "../ledger.js";

export interface ExitRequest {
  wallet: string;
  mint: string;
  amountRaw?: string;
  amount?: string;
  fraction?: string;
  slippageBps?: number;
  acceptHighImpact?: boolean;
}

const noRoute = "No swap route found for this token — it may be illiquid or a honeypot. ApeGuard did not build a transaction.";

function scaled(value: string, decimals: number) {
  if (typeof value !== "string" || value.length > 260 || !/^\d+(\.\d+)?$/.test(value)) throw Error("Invalid decimal amount");
  const [whole, part = ""] = value.split(".");
  if (part.length > decimals) throw Error("Too many decimal places");
  return BigInt(whole + part.padEnd(decimals, "0"));
}

export async function prepareExitSwap(intent: ExitRequest, deps: PrepareDeps) {
  const { wallet, mint, amount, amountRaw, fraction } = intent;
  const warnings: string[] = [];
  const refuse = (message: string, detail: string | null = null) => ({
    status: "refused" as const, message, reasons: [message], warnings, detail
  });
  try {
    if (!isSolanaAddress(wallet) || !isSolanaAddress(mint) || mint === WSOL_MINT) return refuse("Invalid wallet or exit mint");
    const bps = intent.slippageBps === undefined ? 300 : intent.slippageBps;
    if (!Number.isInteger(bps) || bps < 0 || bps > 1000) return refuse("Slippage must be 0–1000 basis points");
    if ([amount, amountRaw, fraction].filter(v => v !== undefined).length > 1) return refuse("Specify only one amount or fraction");
    const holdings = await deps.sol.getTokenHoldings(wallet);
    const h = holdings.find(t => t.mint === mint);
    if (!h) return refuse("Wallet does not hold this token");
    const balance = BigInt(h.rawAmount);
    let raw = balance;
    if (amount !== undefined) raw = scaled(amount, h.decimals);
    if (amountRaw !== undefined) raw = scaled(amountRaw, 0);
    if (fraction !== undefined) {
      const places = typeof fraction === "string" ? fraction.split(".")[1]?.length ?? 0 : 0;
      const numerator = scaled(fraction, places);
      const denominator = 10n ** BigInt(places);
      if (numerator > denominator) return refuse("Fraction cannot exceed one");
      raw = balance * numerator / denominator;
    }
    if (raw <= 0n || raw > balance) return refuse("Amount must be positive and within the wallet balance");
    const input = deriveAta(wallet, mint, h.program);
    const pre = BigInt(h.accounts.find(a => a.address === input)?.rawAmount ?? "0");
    if (raw > pre) return refuse("The associated token account cannot fund this amount");
    const wsolAta = deriveAta(wallet, WSOL_MINT);
    const fundedWsol = holdings.some(t => t.mint === WSOL_MINT && t.accounts.some(a => a.address === wsolAta));
    const quoted = await deps.jupiter.quote(mint, WSOL_MINT, raw, bps);
    const q = quoted.data;
    if (!q.routePlan?.length) return refuse(noRoute);
    if (q.inputMint !== mint || q.outputMint !== WSOL_MINT || q.swapMode !== "ExactIn" || q.inAmount !== String(raw)
      || q.slippageBps !== bps || !/^\d+$/.test(q.outAmount) || !/^\d+$/.test(q.otherAmountThreshold)) return refuse("Quote differs from exit intent");
    const out = BigInt(q.outAmount), min = BigInt(q.otherAmountThreshold);
    if (min <= 0n || min > out || min < out * BigInt(10000 - bps) / 10000n) return refuse("Invalid minimum quote output");
    if (typeof q.priceImpactPct !== "string" || !q.priceImpactPct.trim()) return refuse("Price impact unavailable");
    const impact = Number(q.priceImpactPct) * 100;
    if (!Number.isFinite(impact) || impact < 0) return refuse("Price impact unavailable");
    if (impact > 5) warnings.push(`High price impact: ${Number(impact.toFixed(6))}%`);
    if (impact > 50 && intent.acceptHighImpact !== true) return refuse("Confirm high price impact before preparing this exit");
    const [sol, wsol] = await Promise.all([deps.rpc.getBalance(wallet), deps.rpc.getBalance(wsolAta)]);
    const need = assessExitNeed(sol, wsol > 0n);
    if (need.message) return refuse(need.message);
    const feeOnly = BASE_FEE_LAMPORTS + PRIORITY_FEE_PAD_LAMPORTS;
    if (out < feeOnly) warnings.push(`Quoted proceeds (${formatLamportsAsSol(out)} SOL) are below the estimated network fee (about ${formatLamportsAsSol(feeOnly)} SOL): this exit costs more SOL than it returns.`);
    const built = await buildSwap(deps.jupiterBaseUrl ?? JUPITER_BASE_URL, deps.fetch ?? fetch, q, wallet);
    const tx = VersionedTransaction.deserialize(Buffer.from(built.swapTransaction, "base64"));
    const tables = [];
    for (const ref of tx.message.addressTableLookups) {
      const table = await deps.rpc.getAddressLookupTable(ref.accountKey);
      if (!table) return refuse("Missing address lookup table");
      tables.push(table);
    }
    const verification = verifyExitSwap(built.swapTransaction, { wallet, mint, tokenProgram: h.program, inAmount: raw, quotedOut: out, slippageBps: bps }, tables);
    if (!verification.ok) return refuse("Transaction failed verification", verification.problems.join("\n"));
    const sim = await deps.rpc.simulateExit?.(tx, input, wallet, fundedWsol ? wsolAta : undefined);
    if (!sim) return refuse("Exit simulation unavailable");
    if (sim.err) {
      const e = explainSimulationError(sim.err);
      return refuse(e.message, e.raw);
    }
    if (sim.input === undefined || sim.lamports === undefined) return refuse("Simulation account data unavailable");
    let post = 0n;
    if (sim.input !== null) {
      const data = Buffer.from(sim.input.data, "base64");
      if (sim.input.program !== h.program || data.length < 165 || !data.subarray(0,32).equals(new PublicKey(mint).toBuffer())
        || !data.subarray(32,64).equals(new PublicKey(wallet).toBuffer())) return refuse("Invalid simulated input account");
      post = data.readBigUInt64LE(64);
    }
    if (pre - post !== raw) return refuse("Simulated input debit differs from requested amount");
    // A pre-existing wrapped balance can be refunded by closeAccount. Exclude that
    // refund from sale proceeds even when Jupiter unwraps the entire account.
    if (fundedWsol && sim.wsolLamports === undefined) return refuse("Simulated wrapped SOL account unavailable");
    const wrappedRefund = fundedWsol && wsol > sim.wsolLamports! ? wsol - sim.wsolLamports! : 0n;
    if (sim.lamports - sol - wrappedRefund < min - need.feeAllowance) return refuse("Simulated SOL proceeds below minimum");
    const expiresAt = new Date((deps.now?.() ?? new Date()).getTime() + 30000).toISOString();
    const approvalHash = createHash("sha256").update(JSON.stringify([wallet, mint, String(raw), String(min), verification.messageB64, expiresAt])).digest("hex");
    const ledger = new Ledger();
    const source = ledger.addSource(quoted.source);
    const quote = { inAmountRaw: String(raw), inUi: formatUnits(raw,h.decimals), outLamports: q.outAmount,
      otherAmountThreshold: q.otherAmountThreshold, outSol: formatLamportsAsSol(out), minOutSol: formatLamportsAsSol(min),
      priceImpactPct: impact, routeLabels: q.routePlan.flatMap(r => r.swapInfo.label ? [r.swapInfo.label] : []) };
    for (const [path, value, display] of [["inAmount", q.inAmount, quote.inUi], ["outAmount", q.outAmount, quote.outSol],
      ["otherAmountThreshold", q.otherAmountThreshold, quote.minOutSol], ["priceImpactPct", q.priceImpactPct, String(impact)]] as const) {
      ledger.addFact(source.id, path, value, display, path);
    }
    return { status: "prepared" as const, unsignedTransaction: built.swapTransaction, approvalHash, expiresAt, quote, warnings, evidence: ledger };
  } catch (e) {
    if (e instanceof JupiterError && e.status >= 400 && e.status < 500 && /no.route|could.not.find.any.route|route.not.found|not.tradable|NO_ROUTES_FOUND|COULD_NOT_FIND_ANY_ROUTE/i.test(e.message)) return refuse(noRoute, e.message.slice(0, 300));
    if (e instanceof Error && ["Invalid decimal amount", "Too many decimal places"].includes(e.message)) return refuse(e.message);
    const detail = (e instanceof Error ? e.message : String(e)).slice(0, 300);
    return refuse("Exit data unavailable (RPC, Jupiter or simulation error). No transaction was built.", detail);
  }
}
