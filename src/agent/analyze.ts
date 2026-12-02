import { CoinGeckoApi } from "../coingecko/endpoints.js";
import { SolanaClient } from "../solana/client.js";
import { gatherEvidence, newContext } from "./tools.js";
import { computeFlags, type Flag } from "./flags.js";
import { runAgent, summarizeLedger } from "./agent.js";
import { renderMemo } from "../render/memo.js";
import type { LlmProvider } from "../llm/client.js";

export interface AnalyzeResult {
  memo: string;
  mint: string;
  flags: Flag[];
  dropped: string[];
}

/**
 * Evidence is always gathered deterministically (fixed tool order), so the figures never depend on the LLM.
 * The LLM only writes the narrative on top, and uncited numeric sentences are dropped.
 */
export async function analyzeToken(
  deps: { cg: CoinGeckoApi; sol: SolanaClient; llm?: LlmProvider | null; agentMode?: boolean; now?: () => Date },
  query: string,
): Promise<AnalyzeResult> {
  const ctx = newContext(deps.cg, deps.sol);
  let agentNarrative: { narrative: string; dropped: string[] } | undefined;
  if (deps.agentMode && deps.llm) {
    // LLM drives the tools itself; facts are still only what the tools recorded.
    agentNarrative = await runAgent(ctx, deps.llm, query);
    if (!ctx.state.mint) throw new Error(ctx.state.errors.join("; ") || "Could not resolve token");
  } else {
    await gatherEvidence(ctx, query);
  }
  const mint = ctx.state.mint as string;
  const flags = computeFlags(ctx.state.signals, ctx.ledger);
  let narrative: string | undefined = agentNarrative?.narrative || undefined;
  let dropped: string[] = agentNarrative?.dropped ?? [];
  if (deps.llm && !agentNarrative) {
    try {
      const r = await summarizeLedger(ctx, deps.llm);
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
    narrative,
    generatedAt: (deps.now?.() ?? new Date()).toISOString(),
    errors: ctx.state.errors,
  });
  return { memo, mint, flags, dropped };
}
