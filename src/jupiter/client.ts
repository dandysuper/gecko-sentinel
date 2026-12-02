import type { FetchLike, Sourced } from "../types.js";

/** Wrapped SOL mint (the "SOL" side of every quote). */
export const WSOL_MINT = "So11111111111111111111111111111111111111112";
export const SOL_DECIMALS = 9;
/** Public, keyless Jupiter Swap API (quote is read-only; nothing is signed or sent). */
export const JUPITER_BASE_URL = "https://lite-api.jup.ag/swap/v1";

export interface JupiterQuote {
  inputMint: string;
  outputMint: string;
  /** Raw base-unit amounts as decimal strings. */
  inAmount: string;
  outAmount: string;
  otherAmountThreshold: string;
  swapMode: string;
  slippageBps: number;
  priceImpactPct: string;
  routePlan: { swapInfo: { label?: string; ammKey?: string } }[];
  contextSlot?: number;
}

export class JupiterError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = "JupiterError";
  }
}

export class JupiterClient {
  private readonly baseUrl: string;
  private readonly doFetch: FetchLike;
  private readonly now: () => Date;
  constructor(opts: { baseUrl?: string; fetch?: FetchLike; now?: () => Date } = {}) {
    this.baseUrl = (opts.baseUrl ?? JUPITER_BASE_URL).replace(/\/$/, "");
    this.doFetch = opts.fetch ?? ((u, i) => fetch(u, i));
    this.now = opts.now ?? (() => new Date());
  }

  /** ExactIn quote. `amount` is in base units of `inputMint`. */
  async quote(inputMint: string, outputMint: string, amount: bigint, slippageBps = 50): Promise<Sourced<JupiterQuote>> {
    const u = new URL(`${this.baseUrl}/quote`);
    u.searchParams.set("inputMint", inputMint);
    u.searchParams.set("outputMint", outputMint);
    u.searchParams.set("amount", amount.toString());
    u.searchParams.set("slippageBps", String(slippageBps));
    const url = u.toString();
    const res = await this.doFetch(url, { headers: { accept: "application/json" } });
    if (!res.ok) throw new JupiterError(`Jupiter quote ${res.status}: ${(await res.text().catch(() => "")).slice(0, 160)}`, res.status);
    const q = (await res.json()) as JupiterQuote;
    if (!q || typeof q.outAmount !== "string" || typeof q.inAmount !== "string") throw new JupiterError("Jupiter quote response malformed", 502);
    return {
      data: q,
      source: { kind: "jupiter", label: "Jupiter Swap API quote (read-only)", endpoint: "/swap/v1/quote", url, fetchedAt: this.now().toISOString() },
    };
  }
}

export interface JupiterSwapBuild {
  /** base64 UNSIGNED VersionedTransaction (signature slots are zeroed; the wallet signs). */
  swapTransaction: string;
  lastValidBlockHeight: number;
}

/**
 * Ask Jupiter to build the swap for an already-approved quote. Needs only the user's PUBLIC address.
 * ApeGuard never signs and never sends: the result is verified (src/swap/verify.ts) before release.
 */
export async function buildSwap(
  baseUrl: string,
  doFetch: FetchLike,
  quote: JupiterQuote,
  userPublicKey: string,
): Promise<JupiterSwapBuild> {
  const res = await doFetch(`${baseUrl.replace(/\/$/, "")}/swap`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({ quoteResponse: quote, userPublicKey, wrapAndUnwrapSol: true, dynamicComputeUnitLimit: true }),
  });
  if (!res.ok) throw new JupiterError(`Jupiter swap build ${res.status}: ${(await res.text().catch(() => "")).slice(0, 160)}`, res.status);
  const j = (await res.json()) as Partial<JupiterSwapBuild>;
  if (typeof j.swapTransaction !== "string" || typeof j.lastValidBlockHeight !== "number") throw new JupiterError("Jupiter swap response malformed", 502);
  return { swapTransaction: j.swapTransaction, lastValidBlockHeight: j.lastValidBlockHeight };
}
