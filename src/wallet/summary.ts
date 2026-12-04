import type { Ledger } from "../ledger.js";
import { pct, usd } from "../format.js";
import type { WalletTokenVerdict } from "./scan.js";

export type BucketKey = "TRUSTED" | "PASS" | "WARN" | "BLOCK" | "unchecked";

export interface BucketSummary {
  count: number;
  valueUsd: number;
  /** Share of totalKnownUsd (0–100, 1 decimal place), or null when totalKnownUsd is 0. */
  sharePct: number | null;
  /** Price fact ids from the scan ledger backing valueUsd in this bucket. */
  factIds: string[];
}

export interface RiskyHolding {
  mint: string;
  symbol: string | null;
  name: string | null;
  verdict: "WARN" | "BLOCK";
  valueUsd: number | null;
  /** Price fact id(s) from the scan ledger when priced. */
  factIds: string[];
}

export interface PortfolioCounts {
  total: number;
  checked: number;
  unchecked: number;
  priced: number;
  unpriced: number;
  dust: number;
  overCap: number;
}

export interface PortfolioSummary {
  solBalance: string;
  solBalanceFactId: string | null;
  totalKnownUsd: number;
  valueAtRiskUsd: number;
  /** Share of totalKnownUsd sitting in WARN + BLOCK (0–100, 1 decimal place), or null when totalKnownUsd is 0. */
  valueAtRiskPct: number | null;
  buckets: Record<BucketKey, BucketSummary>;
  counts: PortfolioCounts;
  topRisky: RiskyHolding[];
  /** Price fact ids from the scan ledger backing totalKnownUsd. */
  factIds: string[];
  /** Price fact ids from the scan ledger backing valueAtRiskUsd. */
  valueAtRiskFactIds: string[];
  /** 1–2 plain English sentences built strictly from the computed numbers above. */
  lines: string[];
}

export interface SummaryTokenInput {
  mint: string;
  symbol: string | null;
  name: string | null;
  valueUsd: number | null;
  verdict: WalletTokenVerdict;
  skipped: "dust" | "cap" | null;
}

export interface PortfolioSummaryInput {
  solBalance: string;
  tokens: readonly SummaryTokenInput[];
  evidence?: Pick<Ledger, "facts">;
}

const BUCKET_KEYS: readonly BucketKey[] = ["TRUSTED", "PASS", "WARN", "BLOCK", "unchecked"];

function cleanFloat(n: number): number {
  if (!Number.isFinite(n) || n === 0) return 0;
  return Number(n.toPrecision(12));
}

function roundPct(part: number, total: number): number | null {
  if (!(total > 0)) return null;
  return Number(((part / total) * 100).toFixed(1));
}

function plural(n: number, singular: string, pluralForm = singular + "s"): string {
  return n === 1 ? singular : pluralForm;
}

function addUnique(list: string[], id: string | null): void {
  if (id && !list.includes(id)) list.push(id);
}

function bucketOf(token: SummaryTokenInput): BucketKey {
  if (token.verdict === "TRUSTED" || token.verdict === "PASS" || token.verdict === "WARN" || token.verdict === "BLOCK") {
    return token.verdict;
  }
  return "unchecked";
}

function buildLines(s: Omit<PortfolioSummary, "lines">): string[] {
  const { counts, buckets, totalKnownUsd, valueAtRiskUsd, valueAtRiskPct, solBalance } = s;
  if (counts.total === 0) {
    return [`No SPL tokens found in this wallet (SOL balance: ${solBalance} SOL).`];
  }

  const riskCount = buckets.BLOCK.count + buckets.WARN.count;
  const lines: string[] = [];

  if (totalKnownUsd > 0) {
    const share = valueAtRiskPct !== null ? pct(valueAtRiskPct, 1) : "0.0%";
    if (valueAtRiskUsd === 0 && riskCount > 0) {
      lines.push(
        `$0 of ${usd(totalKnownUsd)} known value (0.0%) sits in priced BLOCK/WARN tokens, while ${riskCount} unpriced checked ${plural(riskCount, "token")} returned BLOCK/WARN.`,
      );
    } else {
      lines.push(
        `${usd(valueAtRiskUsd)} of ${usd(totalKnownUsd)} known value (${share}) sits in BLOCK/WARN tokens across ${counts.checked} checked ${plural(counts.checked, "token")}.`,
      );
    }
  } else {
    lines.push(
      `No priced token value found across ${counts.total} ${plural(counts.total, "token")} (${counts.checked} checked, ${counts.unpriced} unpriced).`,
    );
  }

  const parts: string[] = [];
  if (buckets.TRUSTED.count > 0) {
    parts.push(
      buckets.TRUSTED.valueUsd > 0
        ? `${usd(buckets.TRUSTED.valueUsd)} in ${buckets.TRUSTED.count} trusted ${plural(buckets.TRUSTED.count, "token")}`
        : `${buckets.TRUSTED.count} trusted ${plural(buckets.TRUSTED.count, "token")}`,
    );
  }
  if (counts.unchecked > 0) {
    const reasons = [
      counts.dust > 0 ? `${counts.dust} dust` : "",
      counts.overCap > 0 ? `${counts.overCap} over cap` : "",
    ].filter(Boolean);
    parts.push(reasons.length ? `${counts.unchecked} unchecked (${reasons.join(", ")})` : `${counts.unchecked} unchecked`);
  }
  if (counts.unpriced > 0 && totalKnownUsd > 0) {
    parts.push(`${counts.unpriced} unpriced`);
  }

  if (parts.length > 0) {
    lines.push(`Wallet holds ${solBalance} SOL; ${parts.join(", ")}.`);
  } else if (totalKnownUsd === 0 && riskCount > 0) {
    lines.push(`${riskCount} checked ${plural(riskCount, "token")} returned BLOCK/WARN; wallet holds ${solBalance} SOL.`);
  } else {
    lines.push(`Wallet holds ${solBalance} SOL across ${counts.total} ${plural(counts.total, "token")}.`);
  }

  return lines;
}

/**
 * Compute deterministic portfolio risk summary from a completed wallet scan.
 * Pure: does not mutate the scan tokens or evidence ledger.
 * Every USD figure comes strictly from priced tokens and references the scan ledger's price fact ids where available.
 */
export function computePortfolioSummary(input: PortfolioSummaryInput): PortfolioSummary {
  const facts = input.evidence?.facts ?? [];
  const priceFactByMint = new Map<string, string>();
  const prefix = "data.attributes.token_prices.";
  let solBalanceFactId: string | null = null;

  for (const f of facts) {
    if (solBalanceFactId === null && f.label === "Wallet SOL") {
      solBalanceFactId = f.id;
    }
    if (f.path && f.path.startsWith(prefix)) {
      const mint = f.path.slice(prefix.length);
      if (mint && !priceFactByMint.has(mint)) priceFactByMint.set(mint, f.id);
    }
  }

  const buckets: Record<BucketKey, BucketSummary> = {
    TRUSTED: { count: 0, valueUsd: 0, sharePct: null, factIds: [] },
    PASS: { count: 0, valueUsd: 0, sharePct: null, factIds: [] },
    WARN: { count: 0, valueUsd: 0, sharePct: null, factIds: [] },
    BLOCK: { count: 0, valueUsd: 0, sharePct: null, factIds: [] },
    unchecked: { count: 0, valueUsd: 0, sharePct: null, factIds: [] },
  };

  const counts: PortfolioCounts = {
    total: input.tokens.length,
    checked: 0,
    unchecked: 0,
    priced: 0,
    unpriced: 0,
    dust: 0,
    overCap: 0,
  };

  let totalKnownUsd = 0;
  let valueAtRiskUsd = 0;
  const factIds: string[] = [];
  const valueAtRiskFactIds: string[] = [];
  const riskyCandidates: RiskyHolding[] = [];

  for (const token of input.tokens) {
    const key = bucketOf(token);
    const bucket = buckets[key];
    bucket.count += 1;

    if (key === "unchecked") counts.unchecked += 1;
    else counts.checked += 1;

    if (token.skipped === "dust") counts.dust += 1;
    else if (token.skipped === "cap") counts.overCap += 1;

    const priced = token.valueUsd !== null && Number.isFinite(token.valueUsd);
    const priceFactId = priced ? (priceFactByMint.get(token.mint) ?? null) : null;

    if (priced) {
      const val = token.valueUsd as number;
      counts.priced += 1;
      totalKnownUsd += val;
      bucket.valueUsd += val;
      addUnique(factIds, priceFactId);
      addUnique(bucket.factIds, priceFactId);

      if (key === "WARN" || key === "BLOCK") {
        valueAtRiskUsd += val;
        addUnique(valueAtRiskFactIds, priceFactId);
      }
    } else {
      counts.unpriced += 1;
    }

    if (token.verdict === "WARN" || token.verdict === "BLOCK") {
      riskyCandidates.push({
        mint: token.mint,
        symbol: token.symbol,
        name: token.name,
        verdict: token.verdict,
        valueUsd: priced ? cleanFloat(token.valueUsd as number) : null,
        factIds: priceFactId ? [priceFactId] : [],
      });
    }
  }

  totalKnownUsd = cleanFloat(totalKnownUsd);
  valueAtRiskUsd = cleanFloat(valueAtRiskUsd);
  const valueAtRiskPct = roundPct(valueAtRiskUsd, totalKnownUsd);

  for (const key of BUCKET_KEYS) {
    buckets[key].valueUsd = cleanFloat(buckets[key].valueUsd);
    buckets[key].sharePct = roundPct(buckets[key].valueUsd, totalKnownUsd);
  }

  riskyCandidates.sort(
    (a, b) =>
      (b.valueUsd ?? -1) - (a.valueUsd ?? -1) ||
      (a.verdict === b.verdict ? 0 : a.verdict === "BLOCK" ? -1 : 1) ||
      a.mint.localeCompare(b.mint),
  );
  const topRisky = riskyCandidates.slice(0, 3);

  const partial = {
    solBalance: input.solBalance,
    solBalanceFactId,
    totalKnownUsd,
    valueAtRiskUsd,
    valueAtRiskPct,
    buckets,
    counts,
    topRisky,
    factIds,
    valueAtRiskFactIds,
  };

  return {
    ...partial,
    lines: buildLines(partial),
  };
}
