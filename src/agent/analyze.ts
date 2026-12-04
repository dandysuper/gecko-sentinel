import { CoinGeckoApi } from "../coingecko/endpoints.js";
import { SolanaClient } from "../solana/client.js";
import { gatherEvidence, newContext } from "./tools.js";
import { computeFlags, type Flag } from "./flags.js";
import { runAgent, summarizeLedger } from "./agent.js";
import { swapQuoteTool } from "./tools.js";
import type { JupiterClient } from "../jupiter/client.js";
import { renderMemo } from "../render/memo.js";
import type { LlmProvider } from "../llm/client.js";
import { DEFAULT_POLICY, evaluatePolicy, type Policy, type PolicyReport } from "../policy/policy.js";
import { isTrustedMint } from "../policy/trusted.js";

export interface AnalyzeResult {
  memo: string;
  mint: string;
  flags: Flag[];
  policy: PolicyReport;
  dropped: string[];
  /** True when the LLM narrative was produced (and citation-checked). */
  narrated: boolean;
  /** Raw Jupiter quote (when an amount was given) and the ledger the verdict rests on, for the swap gate. */
  quote?: import("../jupiter/client.js").JupiterQuote;
  ledger: import("../ledger.js").Ledger;
  signals: import("./tools.js").Signals;
  decimals?: number;
  /** Data gaps / tool errors recorded while gathering evidence. */
  errors: string[];
  /** Citation-checked LLM narrative with raw [F#] markers (undefined when no LLM / LLM failed). */
  narrative?: string;
  name?: string;
  symbol?: string;
  /** True if the mint is on the well-known trusted-token allowlist. */
  trusted: boolean;
}

/**
 * Evidence is always gathered deterministically (fixed tool order), so the figures never depend on the LLM.
 * The LLM only writes the narrative on top, and uncited numeric sentences are dropped.
 */
export async function analyzeToken(
  deps: { cg: CoinGeckoApi; sol: SolanaClient; llm?: LlmProvider | null; agentMode?: boolean; now?: () => Date; policy?: Policy; jupiter?: JupiterClient; amountSol?: number; slippageBps?: number },
  query: string,
): Promise<AnalyzeResult> {
  const ctx = newContext(deps.cg, deps.sol, deps.now);
  let agentNarrative: { narrative: string; dropped: string[] } | undefined;
  if (deps.agentMode && deps.llm) {
    // LLM drives the tools itself; facts are still only what the tools recorded.
    agentNarrative = await runAgent(ctx, deps.llm, query);
    if (!ctx.state.mint) throw new Error(ctx.state.errors.join("; ") || "Could not resolve token");
  } else {
    await gatherEvidence(ctx, query);
  }
  const mint = ctx.state.mint as string;
  const trusted = isTrustedMint(mint);
  if (deps.jupiter && deps.amountSol !== undefined) {
    await swapQuoteTool(ctx, deps.jupiter, mint, { amountSol: deps.amountSol, slippageBps: deps.slippageBps });
  }
  const flags = computeFlags(ctx.state.signals, ctx.ledger);
  const now = deps.now?.() ?? new Date();
  const policy = evaluatePolicy(ctx.state.signals, ctx.ledger, deps.policy ?? DEFAULT_POLICY, {
    now,
    quote: ctx.state.signals.quote,
    quoteRequested: ctx.state.signals.quoteRequested,
    trusted,
  });
  let narrative: string | undefined = agentNarrative?.narrative || undefined;
  let dropped: string[] = agentNarrative?.dropped ?? [];
  if (deps.llm && !agentNarrative) {
    try {
      const r = await summarizeLedger(ctx, deps.llm, policy);
      narrative = r.narrative || undefined;
      dropped = r.dropped;
    } catch (e) {
      ctx.state.errors.push(`LLM summary skipped: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  const memo = renderMemo({
    title: ctx.state.symbol ? `${ctx.state.name} (${ctx.state.symbol})` : query,
    mint,
    ledger: ctx.ledger,
    flags,
    policy,
    narrative,
    generatedAt: now.toISOString(),
    errors: ctx.state.errors,
  });
  return { memo, mint, flags, policy, dropped, narrated: Boolean(narrative), quote: ctx.state.rawQuote, ledger: ctx.ledger, signals: ctx.state.signals, decimals: ctx.state.signals.decimals, errors: ctx.state.errors, narrative, name: ctx.state.name, symbol: ctx.state.symbol, trusted };
}
