import type { Ledger } from "../ledger.js";

const FACT_REF = /\[F(\d+)\]/g;
/** Words that turn a number into a comparison or a trend claim. */
const INFERENCE = /\b(thin\w*|dwarf\w*|drop\w*|declin\w*|fall\w*|fell|surg\w*|spik\w*|trend\w*|suggest\w*|indicat\w*|impl(?:y|ies)|than|versus|vs\.?|compar\w*|down|up|lower|higher|weak\w*|strong\w*|slow\w*|dry|dried|cool\w*)\b/i;
const PARTIAL_OK = /\b(partial|so far|in progress|unfinished)\b/i;

export interface CitationCheck {
  text: string;
  /** Sentences removed because they contained figures without a valid [F#] citation. */
  dropped: string[];
}

/**
 * Enforces "every number is traceable": a sentence that contains a digit must carry at least one
 * valid [F#] reference to a fact in the ledger. Unknown refs are stripped; uncited numeric
 * sentences are dropped. Pure and deterministic, so it is unit-tested.
 */
export function enforceCitations(text: string, ledger: Ledger): CitationCheck {
  const dropped: string[] = [];
  const lines = text.split("\n").map((line) => {
    const prefix = /^\s*(?:[-*]|\d+\.)\s+/.exec(line)?.[0] ?? "";
    const body = line.slice(prefix.length);
    const sentences = body.match(/.+?(?:[.!?]+(?=\s|$)|$)/g) ?? [body];
    const kept = sentences.filter((raw) => {
      const sentence = raw.replace(FACT_REF, (m, n) => (ledger.fact(`F${n}`) ? m : ""));
      const valid = [...sentence.matchAll(FACT_REF)].length > 0;
      const hasNumber = /\d/.test(sentence.replace(FACT_REF, ""));
      // A figure from an unfinished period (partial candle) may be stated only as "so far", never compared or used as a trend.
      const citesPartial = [...sentence.matchAll(FACT_REF)].some((m) => ledger.fact(`F${m[1]}`)?.partial);
      if (citesPartial && (INFERENCE.test(sentence.replace(FACT_REF, "")) || !PARTIAL_OK.test(sentence))) {
        dropped.push(raw.trim());
        return false;
      }
      if (hasNumber && !valid) {
        dropped.push(raw.trim());
        return false;
      }
      return true;
    });
    const joined = kept.map((s) => s.replace(FACT_REF, (m, n) => (ledger.fact(`F${n}`) ? m : ""))).join("");
    return joined.trim() ? prefix + joined : "";
  });
  return { text: lines.join("\n").replace(/\n{3,}/g, "\n\n").trim(), dropped };
}

/** Turn [F3] into a markdown link to the fact's source URL (credential-free). */
export function linkCitations(text: string, ledger: Ledger): string {
  return text.replace(FACT_REF, (m, n) => {
    const f = ledger.fact(`F${n}`);
    const s = f && ledger.source(f.sourceId);
    if (!f || !s) return "";
    return s.url.startsWith("http") ? `[${f.id}](${s.url})` : `[${f.id}](#${s.id.toLowerCase()})`;
  });
}
