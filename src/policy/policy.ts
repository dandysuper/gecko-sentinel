import type { Ledger } from "../ledger.js";
import type { Signals } from "../agent/tools.js";

/**
 * ApeGuard policy engine: the user's own pre-trade risk rules.
 * Deterministic and pure: it reads signals that the tools recorded and cites the ledger facts behind
 * each decision. The LLM never decides PASS/WARN/BLOCK; it only explains the verdict.
 */
export type Verdict = "PASS" | "WARN" | "BLOCK";
/** "pending" = cannot be checked yet by design (e.g. no swap amount/quote); "info" = informational only; neither changes the verdict. */
export type RuleStatus = "pass" | "warn" | "block" | "missing" | "pending" | "info";

/** What to do when a rule cannot be evaluated because the data is missing. */
export type MissingAction = "warn" | "block";

export interface Policy {
  /** Require the SPL mint authority to be revoked (Solana RPC). */
  requireMintRevoked: boolean;
  /** Require the freeze authority to be revoked (Solana RPC). */
  requireFreezeRevoked: boolean;
  /** Block if the top-10 holders own more than this % of supply. */
  maxTop10HolderPct: number;
  /** Warn (not block) above this top-10 share. Must be <= maxTop10HolderPct. */
  warnTop10HolderPct: number;
  /** Block if summed pool liquidity is below this (USD). */
  minLiquidityUsd: number;
  /** Block if the GeckoTerminal score is below this (0-100). */
  minGtScore: number;
  /** Block if the swap quote price deviates from the CoinGecko price by more than this %. */
  maxPriceDeviationPct: number;
  /** Block if CoinGecko flags the token as a honeypot. */
  blockHoneypot: boolean;
  /** Warn if the top pool is younger than this many hours (0 disables). */
  minPoolAgeHours: number;
  /** Warn (Analyst data, optional) if the holder count fell by more than this % over the chart window (0 disables). */
  maxHolderDropPct: number;
  onMissing: MissingAction;
}

export const DEFAULT_POLICY: Policy = {
  requireMintRevoked: true,
  requireFreezeRevoked: true,
  maxTop10HolderPct: 50,
  warnTop10HolderPct: 35,
  minLiquidityUsd: 25_000,
  minGtScore: 50,
  maxPriceDeviationPct: 3,
  blockHoneypot: true,
  minPoolAgeHours: 24,
  maxHolderDropPct: 10,
  onMissing: "block",
};

export interface RuleResult {
  rule: string;
  status: RuleStatus;
  text: string;
  /** Ledger fact ids the decision is based on (empty only for "missing"). */
  factIds: string[];
}

export interface PolicyReport {
  verdict: Verdict;
  rules: RuleResult[];
  policy: Policy;
  /** True when the mint is on the trusted-token allowlist (authority rules are informational only). */
  trusted?: boolean;
}

/** Extra inputs that are not ledger signals (e.g. a swap quote, recorded in the ledger by the caller). */
export interface PolicyInputs {
  /** Executable swap price in USD per token, and the ledger fact ids it rests on (price + SOL reference). */
  quote?: { priceUsd: number; factIds: string[] };
  /** A swap amount was requested: a missing quote is then a data gap, not "pending". */
  quoteRequested?: boolean;
  /** Trusted well-known asset: mint/freeze authority checks are recorded as informational only. */
  trusted?: boolean;
  now?: Date;
}

const idsOf = (ledger: Ledger, ...labels: string[]) =>
  labels.map((l) => ledger.byLabel(l)?.id).filter((x): x is string => Boolean(x));

const fmtUsd = (n: number) => `$${n.toLocaleString("en-US", { maximumFractionDigits: 0 })}`;

const THRESHOLD_LABELS: Partial<Record<keyof Policy, [string, (v: number) => string]>> = {
  maxTop10HolderPct: ["Policy: max top-10 holder share", (v) => `${v}%`],
  warnTop10HolderPct: ["Policy: warn top-10 holder share", (v) => `${v}%`],
  minLiquidityUsd: ["Policy: min pool liquidity", fmtUsd],
  minGtScore: ["Policy: min GeckoTerminal score", (v) => `${v}/100`],
  maxPriceDeviationPct: ["Policy: max quote vs CoinGecko price deviation", (v) => `${v}%`],
  minPoolAgeHours: ["Policy: min top pool age", (v) => `${v} hours`],
  maxHolderDropPct: ["Policy: max holder-count drop", (v) => `${v}%`],
};

/**
 * Record the user's thresholds in the ledger (source kind "policy") so the narrative can cite them
 * like any other figure. Returns fact ids by policy key.
 */
export function recordPolicy(ledger: Ledger, policy: Policy, now: Date = new Date()): Partial<Record<keyof Policy, string>> {
  const src = ledger.addSource({ kind: "policy", label: "Your ApeGuard policy", endpoint: "policy", url: "policy://apeguard", fetchedAt: now.toISOString() });
  const out: Partial<Record<keyof Policy, string>> = {};
  for (const [k, spec] of Object.entries(THRESHOLD_LABELS) as [keyof Policy, [string, (v: number) => string]][]) {
    const v = policy[k] as number;
    out[k] = ledger.addFact(src.id, spec[0], v, spec[1](v), k).id;
  }
  return out;
}

/** Evaluates the policy. Side effect: records the thresholds in the ledger (see recordPolicy). */
export function evaluatePolicy(
  s: Signals,
  ledger: Ledger,
  policy: Policy = DEFAULT_POLICY,
  inputs: PolicyInputs = {},
): PolicyReport {
  const th = recordPolicy(ledger, policy, inputs.now);
  const t = (...keys: (keyof Policy)[]) => keys.map((k) => th[k]).filter((x): x is string => Boolean(x));
  const rules: RuleResult[] = [];
  const missing = (rule: string, what: string, factIds: string[] = []) =>
    rules.push({ rule, status: "missing", text: `${what} is unavailable or unknown, so this rule could not be checked.`, factIds });

  const trusted = Boolean(inputs.trusted);

  if (policy.requireMintRevoked) {
    const ids = idsOf(ledger, "Mint authority (Solana RPC)");
    if (trusted) {
      const text =
        s.mintAuthorityActive === undefined
          ? "Mint authority is unavailable (informational for trusted asset — policy not applied to issuer-controlled authorities)."
          : s.mintAuthorityActive
            ? "Mint authority is active (informational for trusted asset — issuer-controlled authority is ignored by policy)."
            : "Mint authority is revoked (informational for trusted asset).";
      rules.push({ rule: "mint_authority", status: "info", text, factIds: ids });
    } else if (s.mintAuthorityActive === undefined) missing("mint_authority", "Mint authority", ids);
    else if (s.mintAuthorityActive) rules.push({ rule: "mint_authority", status: "block", text: "Mint authority is active: the deployer can still print supply.", factIds: ids });
    else rules.push({ rule: "mint_authority", status: "pass", text: "Mint authority is revoked.", factIds: ids });
  }

  if (policy.requireFreezeRevoked) {
    const ids = idsOf(ledger, "Freeze authority (Solana RPC)");
    if (trusted) {
      const text =
        s.freezeAuthorityActive === undefined
          ? "Freeze authority is unavailable (informational for trusted asset — policy not applied to issuer-controlled authorities)."
          : s.freezeAuthorityActive
            ? "Freeze authority is active (informational for trusted asset — issuer-controlled authority is ignored by policy)."
            : "Freeze authority is revoked (informational for trusted asset).";
      rules.push({ rule: "freeze_authority", status: "info", text, factIds: ids });
    } else if (s.freezeAuthorityActive === undefined) missing("freeze_authority", "Freeze authority", ids);
    else if (s.freezeAuthorityActive) rules.push({ rule: "freeze_authority", status: "block", text: "Freeze authority is active: your token account could be frozen.", factIds: ids });
    else rules.push({ rule: "freeze_authority", status: "pass", text: "Freeze authority is revoked.", factIds: ids });
  }

  if (policy.blockHoneypot && s.isHoneypot) {
    rules.push({ rule: "honeypot", status: "block", text: "CoinGecko flags this token as a honeypot.", factIds: idsOf(ledger, "Honeypot flag (CoinGecko)") });
  }

  {
    const ids = [...idsOf(ledger, "Top-10 holders share"), ...t("maxTop10HolderPct")];
    const v = s.top10HolderPct;
    if (v === undefined) missing("top10_holders", "Top-10 holder share");
    else if (v > policy.maxTop10HolderPct) rules.push({ rule: "top10_holders", status: "block", text: `Top-10 holders own more than your ${policy.maxTop10HolderPct}% limit.`, factIds: ids });
    else if (v > policy.warnTop10HolderPct) rules.push({ rule: "top10_holders", status: "warn", text: `Top-10 holders own more than ${policy.warnTop10HolderPct}% (limit ${policy.maxTop10HolderPct}%).`, factIds: [...ids, ...t("warnTop10HolderPct")] });
    else rules.push({ rule: "top10_holders", status: "pass", text: `Top-10 holder share is within your ${policy.maxTop10HolderPct}% limit.`, factIds: ids });
  }

  {
    const ids = [...idsOf(ledger, "Liquidity across listed pools"), ...t("minLiquidityUsd")];
    const v = s.totalLiquidityUsd;
    if (v === undefined) missing("min_liquidity", "Pool liquidity");
    else if (v < policy.minLiquidityUsd) rules.push({ rule: "min_liquidity", status: "block", text: `Pool liquidity is below your ${fmtUsd(policy.minLiquidityUsd)} minimum.`, factIds: ids });
    else rules.push({ rule: "min_liquidity", status: "pass", text: `Pool liquidity meets your ${fmtUsd(policy.minLiquidityUsd)} minimum.`, factIds: ids });
  }

  {
    const ids = [...idsOf(ledger, "GeckoTerminal score"), ...t("minGtScore")];
    const v = s.gtScore;
    if (v === undefined) missing("min_gt_score", "GeckoTerminal score");
    else if (v < policy.minGtScore) rules.push({ rule: "min_gt_score", status: "block", text: `GeckoTerminal score is below your minimum of ${policy.minGtScore}.`, factIds: ids });
    else rules.push({ rule: "min_gt_score", status: "pass", text: `GeckoTerminal score meets your minimum of ${policy.minGtScore}.`, factIds: ids });
  }

  if (policy.minPoolAgeHours > 0 && s.topPoolAgeHours !== undefined && s.topPoolAgeHours < policy.minPoolAgeHours) {
    rules.push({ rule: "pool_age", status: "warn", text: `Top pool is younger than ${policy.minPoolAgeHours} hours.`, factIds: [...idsOf(ledger, "Top pool age"), ...t("minPoolAgeHours")] });
  }

  if (policy.maxHolderDropPct > 0 && s.holderChangePct !== undefined && s.holderChangePct < -policy.maxHolderDropPct) {
    rules.push({
      rule: "holder_trend",
      status: "warn",
      text: `Holder count fell by more than your ${policy.maxHolderDropPct}% limit over ${s.holderChangeDays ?? 7} days.`,
      factIds: [...idsOf(ledger, `Holder count change over ${s.holderChangeDays ?? 7}d`), ...t("maxHolderDropPct")],
    });
  }

  {
    const cgIds = idsOf(ledger, "Price (USD)");
    if (!inputs.quote && inputs.quoteRequested) missing("price_deviation", "The swap quote", t("maxPriceDeviationPct"));
    else if (!inputs.quote)
      rules.push({ rule: "price_deviation", status: "pending", text: "No swap quote yet: checked when you choose an amount, before any transaction is built.", factIds: t("maxPriceDeviationPct") });
    else if (s.priceUsd === undefined || s.priceUsd <= 0) missing("price_deviation", "The CoinGecko price");
    else {
      const dev = priceDeviationPct(inputs.quote.priceUsd, s.priceUsd);
      const psrc = ledger.addSource({ kind: "policy", label: "Your ApeGuard policy", endpoint: "policy", url: "policy://apeguard", fetchedAt: (inputs.now ?? new Date()).toISOString() });
      const devFact = ledger.addFact(psrc.id, "Quote deviation from CoinGecko price", Number(dev.toFixed(4)), `${dev.toFixed(2)}%`, `abs(${inputs.quote.factIds[0]} - ${cgIds[0] ?? "price"}) / ${cgIds[0] ?? "price"}`);
      const ids = [devFact.id, ...cgIds, ...inputs.quote.factIds, ...t("maxPriceDeviationPct")];
      if (dev > policy.maxPriceDeviationPct) rules.push({ rule: "price_deviation", status: "block", text: `Swap quote deviates ${devFact.display} from the CoinGecko price, beyond your ${policy.maxPriceDeviationPct}% tolerance.`, factIds: ids });
      else rules.push({ rule: "price_deviation", status: "pass", text: `Swap quote is within your ${policy.maxPriceDeviationPct}% tolerance of the CoinGecko price (${devFact.display}).`, factIds: ids });
    }
  }

  return { verdict: verdictOf(rules, policy.onMissing), rules, policy, ...(trusted ? { trusted: true } : {}) };
}

/** Absolute deviation of the quote from the reference price, in percent. */
export function priceDeviationPct(quotePriceUsd: number, refPriceUsd: number): number {
  return (Math.abs(quotePriceUsd - refPriceUsd) / refPriceUsd) * 100;
}

export function verdictOf(rules: RuleResult[], onMissing: MissingAction = "warn"): Verdict {
  const st = (r: RuleResult) => (r.status === "missing" ? onMissing : r.status);
  // "pending" and "info" rules are excluded here; swap building must re-evaluate with a quote.
  if (rules.some((r) => st(r) === "block")) return "BLOCK";
  if (rules.some((r) => st(r) === "warn")) return "WARN";
  return "PASS";
}

/** Parse a partial policy from JSON (e.g. a user's policy file), validating types and ranges. */
export function parsePolicy(input: unknown, base: Policy = DEFAULT_POLICY): Policy {
  if (input === null || typeof input !== "object") throw new Error("Policy must be a JSON object");
  const out: Policy = { ...base };
  for (const [k, v] of Object.entries(input as Record<string, unknown>)) {
    if (!(k in base)) throw new Error(`Unknown policy field: ${k}`);
    const key = k as keyof Policy;
    const expected = typeof base[key];
    if (key === "onMissing") {
      if (v !== "warn" && v !== "block") throw new Error("onMissing must be \"warn\" or \"block\"");
      out.onMissing = v;
    } else if (expected === "boolean") {
      if (typeof v !== "boolean") throw new Error(`${k} must be a boolean`);
      (out as unknown as Record<string, unknown>)[k] = v;
    } else {
      if (typeof v !== "number" || !Number.isFinite(v) || v < 0) throw new Error(`${k} must be a non-negative number`);
      (out as unknown as Record<string, unknown>)[k] = v;
    }
  }
  if (out.warnTop10HolderPct > out.maxTop10HolderPct) throw new Error("warnTop10HolderPct must be <= maxTop10HolderPct");
  return out;
}

/** Markdown section for the memo; fact refs are rendered as [F#] for linkCitations. */
export function renderPolicy(r: PolicyReport): string[] {
  const icon: Record<RuleStatus, string> = { pass: "PASS", warn: "WARN", block: "BLOCK", missing: "MISSING", pending: "PENDING", info: "INFO" };
  const out = [`## ApeGuard policy verdict: **${r.verdict}**${r.trusted ? " (Trusted asset)" : ""}`];
  for (const x of r.rules) out.push(`- **${icon[x.status]}** \`${x.rule}\`: ${x.text} ${x.factIds.map((i) => `[${i}]`).join(" ")}`.trimEnd());
  if (r.verdict === "BLOCK") out.push("", "ApeGuard will not build a swap for this token under your current policy.");
  else if (r.rules.some((x) => x.status === "pending")) out.push("", "Swap readiness is re-checked against a live quote before any transaction is built.");
  return out;
}
