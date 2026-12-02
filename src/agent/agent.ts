import type { LlmProvider, ChatMessage } from "../llm/client.js";
import { TOOL_SCHEMAS, runTool, type ToolContext } from "./tools.js";
import { enforceCitations } from "../render/citations.js";
import type { PolicyReport } from "../policy/policy.js";

const SYSTEM = `You are ApeGuard, a pre-trade risk agent for Solana memecoins. You protect the user from bad buys.
Use the tools to gather evidence about the token the user names. Call resolve_token first, then token_overview, pools, holders, security, price_history and comparables.
Tool results list facts with ids like F3. Write a concise memo (max ~180 words, plain sentences or bullets).
RULES: every sentence that states a number, price, percentage, count or date MUST end with the fact reference(s) it uses, e.g. "Liquidity is $1.2M [F7]."
Never state a figure that is not in a tool result. Never invent facts. If data is missing, say so without numbers.`;

const PARTIAL_RULE = `
Facts whose display says "partial" cover an UNFINISHED period (e.g. today's volume so far). You may quote them only as "so far today"; never compare them with full-day figures, never call them thin/low/high/falling and never infer a trend from them. Compare full-period facts only with full-period facts.`;

const POLICY_RULES = `
When a policy verdict is given: open with one sentence stating the verdict (PASS, WARN or BLOCK) and the main reason, then explain the rules that drove it, citing both the observed fact and the policy threshold fact. Never override, soften or upgrade the verdict. Never recommend buying; describe risk only.`;

export interface AgentResult {
  narrative: string;
  dropped: string[];
  steps: number;
}

/** LLM tool-calling loop. The result is passed through enforceCitations so uncited figures are dropped. */
export async function runAgent(ctx: ToolContext, llm: LlmProvider, query: string, maxSteps = 12): Promise<AgentResult> {
  const messages: ChatMessage[] = [
    { role: "system", content: SYSTEM + PARTIAL_RULE },
    { role: "user", content: `Analyze this Solana token: ${query}` },
  ];
  for (let step = 1; step <= maxSteps; step++) {
    const reply = await llm.chat(messages, TOOL_SCHEMAS);
    messages.push(reply);
    if (!reply.tool_calls?.length) {
      const checked = enforceCitations(reply.content ?? "", ctx.ledger);
      return { narrative: checked.text, dropped: checked.dropped, steps: step };
    }
    for (const call of reply.tool_calls) {
      let args: Record<string, unknown> = {};
      try {
        args = JSON.parse(call.function.arguments || "{}");
      } catch {
        /* keep empty args */
      }
      const result = await runTool(ctx, call.function.name, args);
      messages.push({ role: "tool", tool_call_id: call.id, content: JSON.stringify(result) });
    }
  }
  throw new Error("Agent exceeded max steps");
}

/** Single-shot narrative from an already-gathered ledger (no tool calls). */
export async function summarizeLedger(ctx: ToolContext, llm: LlmProvider, policy?: PolicyReport): Promise<AgentResult> {
  const facts = ctx.ledger.facts.map((f) => `[${f.id}] ${f.label}: ${f.display}`).join("\n");
  const verdict = policy
    ? `\n\nThe deterministic policy engine already decided: ${policy.verdict}. Rule results (do not change them; explain them):\n` +
      policy.rules.map((r) => `- ${r.rule}: ${r.status.toUpperCase()} (${r.text}) facts: ${r.factIds.join(", ") || "none"}`).join("\n")
    : "";
  const reply = await llm.chat([
    { role: "system", content: SYSTEM + PARTIAL_RULE + POLICY_RULES },
    { role: "user", content: `Evidence:\n${facts}${verdict}\n\nWrite the memo.` },
  ]);
  const checked = enforceCitations(reply.content ?? "", ctx.ledger);
  return { narrative: checked.text, dropped: checked.dropped, steps: 1 };
}
