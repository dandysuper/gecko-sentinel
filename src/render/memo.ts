import type { Ledger } from "../ledger.js";
import type { Flag } from "../agent/flags.js";
import { riskLevel } from "../agent/flags.js";
import { linkCitations } from "./citations.js";
import { renderPolicy, type PolicyReport } from "../policy/policy.js";

export interface MemoInput {
  title: string;
  mint: string;
  ledger: Ledger;
  flags: Flag[];
  /** ApeGuard policy verdict (optional for legacy callers). */
  policy?: PolicyReport;
  /** LLM narrative already passed through enforceCitations (optional). */
  narrative?: string;
  generatedAt: string;
  errors?: string[];
}

const refs = (ids: string[]) => ids.map((i) => `[${i}]`).join(" ");

/** Render the final memo. Every figure row carries an [F#] link and a Sources table closes the document. */
export function renderMemo(m: MemoInput): string {
  const { ledger } = m;
  const out: string[] = [];
  out.push(`# ApeGuard risk memo: ${m.title}`);
  out.push(`Mint: \`${m.mint}\` · Generated ${m.generatedAt} · Risk: **${riskLevel(m.flags)}**${m.policy ? ` · Policy: **${m.policy.verdict}**` : ""}`);
  out.push("");
  if (m.narrative) {
    out.push("## Summary", linkCitations(m.narrative, ledger), "");
  }
  if (m.policy) out.push(...renderPolicy(m.policy).map((l) => linkCitations(l, ledger)), "");
  out.push("## Risk flags");
  if (m.flags.length === 0) out.push("- No rule-based flags triggered.");
  for (const f of m.flags) out.push(`- **${f.severity.toUpperCase()}**: ${f.text} ${linkCitations(refs(f.factIds), ledger)}`.trimEnd());
  out.push("");
  out.push("## Figures", "", "| Ref | Metric | Value | Source |", "|---|---|---|---|");
  for (const f of ledger.facts) {
    const s = ledger.source(f.sourceId);
    const where = s ? `${s.id} · ${s.endpoint}${f.path ? ` → \`${f.path}\`` : ""}` : "";
    out.push(`| ${linkCitations(`[${f.id}]`, ledger)} | ${f.label} | ${f.display.replace(/\|/g, "\\|")} | ${where} |`);
  }
  out.push("", "## Sources");
  for (const s of ledger.sources) {
    out.push(`- <a id="${s.id.toLowerCase()}"></a>**${s.id}** (${s.kind}) ${s.label}: ${s.url} (fetched ${s.fetchedAt})`);
  }
  if (m.errors?.length) {
    out.push("", "## Data gaps");
    for (const e of m.errors) out.push(`- ${e}`);
  }
  out.push("", "---", "Data: CoinGecko API (https://www.coingecko.com/en/api) and Solana RPC. Not financial advice.");
  return out.join("\n");
}
