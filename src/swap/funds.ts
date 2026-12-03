/**
 * Wallet SOL affordability for a wrap-and-swap, plus plain-language mapping of
 * common simulateTransaction errors. Lamport constants are mainnet rent-exempt
 * figures; we do not call getMinimumBalanceForRentExemption on the hot path.
 */

export const LAMPORTS_PER_SOL = 1_000_000_000n;
/** Rent-exempt minimum for a 165-byte SPL token account on Solana mainnet. */
export const TOKEN_ACCOUNT_RENT_LAMPORTS = 2_039_280n;
/** Base signature fee for a single-signer transaction. */
export const BASE_FEE_LAMPORTS = 5_000n;
/** Conservative pad for a Jupiter compute-budget / priority fee. */
export const PRIORITY_FEE_PAD_LAMPORTS = 200_000n;

export function solToLamports(amountSol: number): bigint {
  if (!Number.isFinite(amountSol) || amountSol < 0) return 0n;
  const [whole, frac = ""] = amountSol.toFixed(9).split(".");
  return BigInt(whole ?? "0") * LAMPORTS_PER_SOL + BigInt(frac);
}

export function formatLamportsAsSol(lamports: bigint): string {
  const neg = lamports < 0n;
  const v = neg ? -lamports : lamports;
  const whole = v / LAMPORTS_PER_SOL;
  const frac = (v % LAMPORTS_PER_SOL).toString().padStart(9, "0").replace(/0+$/, "");
  const s = frac.length ? `${whole.toString()}.${frac}` : whole.toString();
  return neg ? `-${s}` : s;
}

export interface SolNeed {
  balanceLamports: bigint;
  amountLamports: bigint;
  overheadLamports: bigint;
  neededLamports: bigint;
  wsolAtaExists: boolean;
  outAtaExists: boolean;
  enough: boolean;
  /** Set when the wallet cannot cover amount + fees + rent. */
  message?: string;
  breakdown: string;
}

export function assessNeed(opts: {
  balanceLamports: bigint;
  amountLamports: bigint;
  wsolAtaExists: boolean;
  outAtaExists: boolean;
}): SolNeed {
  const overheadLamports =
    BASE_FEE_LAMPORTS +
    PRIORITY_FEE_PAD_LAMPORTS +
    (opts.wsolAtaExists ? 0n : TOKEN_ACCOUNT_RENT_LAMPORTS) +
    (opts.outAtaExists ? 0n : TOKEN_ACCOUNT_RENT_LAMPORTS);
  const neededLamports = opts.amountLamports + overheadLamports;
  const enough = opts.balanceLamports >= neededLamports;
  const breakdown = `balance=${formatLamportsAsSol(opts.balanceLamports)} SOL, amount=${formatLamportsAsSol(opts.amountLamports)} SOL, fees+rent=${formatLamportsAsSol(overheadLamports)} SOL, wSOL ATA ${opts.wsolAtaExists ? "exists" : "will be created"}, token ATA ${opts.outAtaExists ? "exists" : "will be created"}`;
  const message = enough
    ? undefined
    : `Not enough SOL: wallet has ${formatLamportsAsSol(opts.balanceLamports)} SOL, this swap needs about ${formatLamportsAsSol(neededLamports)} SOL (amount + fees + account rent). Lower the amount or top up.`;
  return { ...opts, overheadLamports, neededLamports, enough, message, breakdown };
}

/** Largest Exact-in amount (SOL, 9 decimals) the wallet can fund after fees and rent. 0 if none. */
export function suggestedMaxSol(need: Pick<SolNeed, "balanceLamports" | "overheadLamports">, capSol = 1): string {
  const cap = solToLamports(capSol);
  const raw = need.balanceLamports - need.overheadLamports;
  const max = raw < 0n ? 0n : raw > cap ? cap : raw;
  return formatLamportsAsSol(max);
}

export interface SimExplanation {
  message: string;
  raw: string;
}

function instructionErrorInner(err: unknown): unknown {
  if (err === "AccountNotFound") return "AccountNotFound";
  if (!err || typeof err !== "object") return err;
  const ie = (err as { InstructionError?: unknown }).InstructionError;
  if (Array.isArray(ie) && ie.length >= 2) return ie[1];
  return err;
}

function customCode(inner: unknown): number | null {
  if (!inner || typeof inner !== "object") return null;
  if (!("Custom" in inner)) return null;
  const n = Number((inner as { Custom: unknown }).Custom);
  return Number.isFinite(n) ? n : null;
}

/**
 * Map a simulateTransaction `err` value to a sentence the user can act on.
 * The raw JSON is returned for a collapsible detail, never dropped.
 */
export function explainSimulationError(err: unknown): SimExplanation {
  const raw = (() => {
    try {
      return JSON.stringify(err);
    } catch {
      return String(err);
    }
  })();
  const inner = instructionErrorInner(err);
  const custom = customCode(inner);
  const blob = `${raw} ${typeof inner === "string" ? inner : ""}`.toLowerCase();

  if (inner === "AccountNotFound" || blob.includes("accountnotfound")) {
    return {
      message: "This wallet has no SOL account on chain (unfunded). Deposit a little SOL for fees and rent, then try again.",
      raw,
    };
  }
  if (blob.includes("insufficientfundsforrent") || blob.includes("insufficientfundsforfee")) {
    return {
      message: "Not enough SOL to cover the transaction fee or account rent. Lower the amount or top up.",
      raw,
    };
  }
  // SPL Token: Custom 1 = InsufficientFunds (typical wSOL wrap when the wallet cannot fund the transfer).
  if (custom === 1) {
    return {
      message: "Not enough SOL in the wallet to fund this swap (token program: insufficient funds, often the wSOL wrap). Lower the amount or top up.",
      raw,
    };
  }
  // Jupiter / Anchor: 6001 = SlippageToleranceExceeded (0x1771).
  if (custom === 6001 || blob.includes("slippage")) {
    return {
      message: "Simulation failed: the quote slipped past your slippage limit before the swap could land. Try again in a moment, or use a slightly smaller amount.",
      raw,
    };
  }
  return {
    message: `Simulation failed: ${raw}. The transaction was not built.`,
    raw,
  };
}

export function assessExitNeed(balanceLamports: bigint, wsolAtaExists: boolean) {
  const feeAllowance = BASE_FEE_LAMPORTS + PRIORITY_FEE_PAD_LAMPORTS + (wsolAtaExists ? 0n : TOKEN_ACCOUNT_RENT_LAMPORTS);
  const message = balanceLamports < feeAllowance
    ? `Not enough SOL for fees: wallet has ${formatLamportsAsSol(balanceLamports)} SOL, this exit swap needs about ${formatLamportsAsSol(feeAllowance)} SOL for network fees and temporary account rent. Top up a little SOL first.`
    : null;
  return { feeAllowance, message };
}
