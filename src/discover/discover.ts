import type { CoinGeckoApi, OnchainPool, OnchainPools } from "../coingecko/endpoints.js";
import type { AnalyzeResult } from "../agent/analyze.js";
import { Ledger } from "../ledger.js";
import { ageHours, num, pct, shortAddr, usd } from "../format.js";
import type { RuleResult, RuleStatus, Verdict } from "../policy/policy.js";
import { getTrustedToken, isTrustedMint } from "../policy/trusted.js";
import { isSolanaAddress } from "../solana/client.js";
import type { Fact, Source } from "../types.js";

export type DiscoverKind = "trending" | "new";

export const MAX_DISCOVER_POOLS = 10;
export const MAX_SCREEN_TOKENS = 5;
export const SCREEN_CONCURRENCY = 2;
export const DISCOVER_ATTRIBUTION =
  "Data: CoinGecko / GeckoTerminal onchain. Risk screening uses CoinGecko onchain data and Solana RPC. Not financial advice.";

/** Native SOL placeholder addresses in addition to TRUSTED_TOKENS (wSOL, USDC, USDT, LSTs, bluechips). */
const QUOTE_ONLY_MINTS = new Set<string>([
  "So11111111111111111111111111111111111111111",
  "11111111111111111111111111111111",
]);

export function isTrustedOrQuoteMint(mint: string): boolean {
  return isTrustedMint(mint) || QUOTE_ONLY_MINTS.has(mint);
}

/**
 * Strip control, bidi, and zero-width characters, collapse whitespace, and bound UTF-16 length
 * without splitting UTF-16 surrogate pairs.
 */
export function sanitizeText(raw: string | null | undefined, maxLen = 40): string | null {
  if (typeof raw !== "string") return null;
  const cleaned = raw
    .replace(/[\u0000-\u001F\u007F-\u009F\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return null;
  if (cleaned.length <= maxLen) return cleaned;
  let out = "";
  for (const ch of cleaned) {
    if (out.length + ch.length > maxLen) break;
    out += ch;
  }
  return out.trimEnd() || null;
}

export function formatPoolAge(hours: number): string {
  if (hours < 1) {
    const mins = Math.round(hours * 60);
    return mins <= 0 ? "<1m" : `${mins}m`;
  }
  if (hours < 48) return `${hours.toFixed(1)}h`;
  return `${(hours / 24).toFixed(1)}d`;
}

export interface DiscoverReason {
  text: string;
  factIds: string[];
}

export interface DiscoverScreen {
  verdict: Verdict | null;
  reasons: DiscoverReason[];
  error?: string;
}

export interface DiscoverPool {
  poolName: string;
  poolAddress: string;
  dex: string | null;
  baseToken: {
    mint: string | null;
    symbol: string | null;
    name: string | null;
  };
  priceUsd: number | null;
  liquidityUsd: number | null;
  volume24hUsd: number | null;
  priceChange24hPct: number | null;
  poolCreatedAt: string | null;
  poolAgeHours: number | null;
  txns24h: {
    buys: number | null;
    sells: number | null;
  };
  factIds: {
    priceUsd: string | null;
    liquidityUsd: string | null;
    volume24hUsd: string | null;
    priceChange24hPct: string | null;
    poolAgeHours: string | null;
    buys24h: string | null;
    sells24h: string | null;
  };
  trusted: boolean;
  screen: DiscoverScreen | null;
}

export interface DiscoverFactView {
  id: string;
  label: string;
  value: Fact["value"];
  display: string;
  sourceId: string;
  path: string | null;
  partial: boolean;
}

export interface DiscoverResponse {
  kind: DiscoverKind;
  screened: boolean;
  generatedAt: string;
  pools: DiscoverPool[];
  facts: DiscoverFactView[];
  sources: Source[];
  attribution: string;
}

export interface DiscoverDeps {
  cg: Pick<CoinGeckoApi, "onchainTrendingPools" | "onchainNewPools">;
  /** Policy analysis provider (e.g. ctx.analyzeCached(mint, undefined, false)). */
  analyze?: (mint: string) => Promise<AnalyzeResult>;
  /** Optional wrapper for the CoinGecko pools fetch (e.g. ctx.guarded). */
  guardUpstream?: <T>(fn: () => Promise<T>) => Promise<T>;
  now?: () => Date;
}

export interface DiscoverOptions {
  kind: DiscoverKind;
  screen?: boolean;
  maxPools?: number;
  maxScreen?: number;
  concurrency?: number;
}

const RULE_PRIORITY: Record<RuleStatus, number> = {
  block: 0,
  missing: 1,
  warn: 2,
  pass: 3,
  info: 4,
  pending: 5,
};

function pickTopReasons(rules: RuleResult[], verdict: Verdict): RuleResult[] {
  if (verdict === "BLOCK" || verdict === "WARN") {
    return rules
      .filter((r) => r.status === "block" || r.status === "missing" || r.status === "warn")
      .sort((a, b) => RULE_PRIORITY[a.status] - RULE_PRIORITY[b.status])
      .slice(0, 2);
  }
  const passed = rules.filter((r) => r.status === "pass");
  if (passed.length) return passed.slice(0, 2);
  return rules.filter((r) => r.status !== "pending").slice(0, 2);
}

/**
 * Copy only the facts/sources referenced by `reasons` from a token's analysis ledger into the
 * response-level ledger, returning remapped reason fact IDs so every [F#] in the response resolves
 * unambiguously in the single per-response Ledger.
 */
function mergeScreenFacts(
  target: Ledger,
  tokenLabel: string,
  analysis: AnalyzeResult,
  reasons: RuleResult[],
): DiscoverReason[] {
  const idMap = new Map<string, string>();
  const importFact = (oldId: string): string | null => {
    const cached = idMap.get(oldId);
    if (cached) return cached;
    const orig = analysis.ledger.fact(oldId);
    if (!orig) return null;
    const origSrc = analysis.ledger.source(orig.sourceId);
    if (!origSrc) return null;
    const src = target.addSource({
      kind: origSrc.kind,
      label: origSrc.label,
      endpoint: origSrc.endpoint,
      url: origSrc.url,
      fetchedAt: origSrc.fetchedAt,
    });
    const label = origSrc.kind === "policy" ? orig.label : `${tokenLabel}: ${orig.label}`;
    const copied = target.addFact(src.id, label, orig.value, orig.display, orig.path, { partial: orig.partial });
    idMap.set(oldId, copied.id);
    return copied.id;
  };

  return reasons.map((r) => ({
    text: r.text,
    factIds: r.factIds.map(importFact).filter((id): id is string => id !== null),
  }));
}

type IncludedItem = NonNullable<OnchainPools["included"]>[number];

function findIncludedToken(
  included: IncludedItem[] | undefined,
  baseTokenId: string | undefined,
  mint: string | null,
): { item: IncludedItem; index: number } | null {
  if (!Array.isArray(included) || !included.length) return null;
  if (baseTokenId) {
    const idx = included.findIndex((x) => x.id === baseTokenId && x.type === "token");
    if (idx >= 0) return { item: included[idx]!, index: idx };
    const anyIdx = included.findIndex((x) => x.id === baseTokenId);
    if (anyIdx >= 0) return { item: included[anyIdx]!, index: anyIdx };
  }
  if (mint) {
    const idx = included.findIndex((x) => x.type === "token" && x.attributes?.address === mint);
    if (idx >= 0) return { item: included[idx]!, index: idx };
  }
  return null;
}

function mapPool(
  pool: OnchainPool,
  idx: number,
  included: IncludedItem[] | undefined,
  ledger: Ledger,
  srcId: string,
  nowMs: number,
): DiscoverPool {
  const a = pool.attributes;
  const poolName = sanitizeText(a.name, 60) ?? sanitizeText(pool.id, 60) ?? "Unknown pool";
  const poolAddress = sanitizeText(a.address, 64) ?? pool.id.replace(/^solana_/, "");
  const dex = sanitizeText(pool.relationships?.dex?.data?.id, 32);

  const baseId = pool.relationships?.base_token?.data?.id;
  const derivedMint = baseId ? baseId.replace(/^solana_/, "").trim() || null : null;
  const incMatch = findIncludedToken(included, baseId, derivedMint);
  const inc = incMatch?.item;

  const mint = (inc?.attributes?.address?.trim() || derivedMint) ?? null;
  const trustedInfo = mint ? getTrustedToken(mint) : undefined;
  const trusted = Boolean(mint && isTrustedOrQuoteMint(mint));

  const fallbackSymbol = a.name?.includes("/") ? sanitizeText(a.name.split("/")[0], 24) : null;
  const symbol = sanitizeText(inc?.attributes?.symbol, 24) ?? trustedInfo?.symbol ?? fallbackSymbol;
  const name = sanitizeText(inc?.attributes?.name, 40) ?? (trustedInfo ? sanitizeText(trustedInfo.name, 40) : null);

  const labelPrefix = `${poolName} [${idx}]`;
  const rec = (metric: string, value: Fact["value"], display: string, path: string): string =>
    ledger.addFact(srcId, `${labelPrefix} ${metric}`, value, display, path).id;

  const attrPrice = num(a.base_token_price_usd);
  const incPrice = inc ? num(inc.attributes?.price_usd) : null;
  let priceUsd: number | null = null;
  let priceFactId: string | null = null;
  if (attrPrice !== null) {
    priceUsd = attrPrice;
    priceFactId = rec("price USD", attrPrice, usd(attrPrice), `data[${idx}].attributes.base_token_price_usd`);
  } else if (incPrice !== null && incMatch) {
    priceUsd = incPrice;
    priceFactId = rec("price USD", incPrice, usd(incPrice), `included[${incMatch.index}].attributes.price_usd`);
  }

  const liquidityUsd = num(a.reserve_in_usd);
  const liquidityFactId =
    liquidityUsd !== null ? rec("liquidity", liquidityUsd, usd(liquidityUsd), `data[${idx}].attributes.reserve_in_usd`) : null;

  const volume24hUsd = num(a.volume_usd?.h24);
  const volume24hFactId =
    volume24hUsd !== null ? rec("24h volume", volume24hUsd, usd(volume24hUsd), `data[${idx}].attributes.volume_usd.h24`) : null;

  const priceChange24hPct = num(a.price_change_percentage?.h24);
  const priceChange24hFactId =
    priceChange24hPct !== null
      ? rec("24h price change", priceChange24hPct, pct(priceChange24hPct, 2), `data[${idx}].attributes.price_change_percentage.h24`)
      : null;

  const rawAge = ageHours(a.pool_created_at ?? undefined, nowMs);
  const poolAgeHours = rawAge !== null ? Math.round(Math.max(0, rawAge) * 100) / 100 : null;
  const poolAgeFactId =
    poolAgeHours !== null
      ? rec("pool age", poolAgeHours, formatPoolAge(poolAgeHours), `data[${idx}].attributes.pool_created_at`)
      : null;

  const buys = num(a.transactions?.h24?.buys);
  const sells = num(a.transactions?.h24?.sells);
  const buysFactId =
    buys !== null ? rec("24h buys", buys, buys.toLocaleString("en-US"), `data[${idx}].attributes.transactions.h24.buys`) : null;
  const sellsFactId =
    sells !== null ? rec("24h sells", sells, sells.toLocaleString("en-US"), `data[${idx}].attributes.transactions.h24.sells`) : null;

  return {
    poolName,
    poolAddress,
    dex,
    baseToken: { mint, symbol, name },
    priceUsd,
    liquidityUsd,
    volume24hUsd,
    priceChange24hPct,
    poolCreatedAt: a.pool_created_at ?? null,
    poolAgeHours,
    txns24h: { buys, sells },
    factIds: {
      priceUsd: priceFactId,
      liquidityUsd: liquidityFactId,
      volume24hUsd: volume24hFactId,
      priceChange24hPct: priceChange24hFactId,
      poolAgeHours: poolAgeFactId,
      buys24h: buysFactId,
      sells24h: sellsFactId,
    },
    trusted,
    screen: null,
  };
}

/**
 * Fetch trending or new Solana pools from CoinGecko/GeckoTerminal, record every figure in a
 * per-response Ledger, and optionally auto-screen the first N distinct non-trusted base tokens.
 */
export async function discoverPools(deps: DiscoverDeps, opts: DiscoverOptions): Promise<DiscoverResponse> {
  const now = deps.now?.() ?? new Date();
  const nowMs = now.getTime();
  const maxPools = Math.max(1, Math.min(MAX_DISCOVER_POOLS, opts.maxPools ?? MAX_DISCOVER_POOLS));
  const maxScreen = Math.max(0, opts.maxScreen ?? MAX_SCREEN_TOKENS);
  const concurrency = Math.max(1, opts.concurrency ?? SCREEN_CONCURRENCY);
  const shouldScreen = (opts.screen ?? true) && Boolean(deps.analyze) && maxScreen > 0;

  const fetchPools = () =>
    opts.kind === "new" ? deps.cg.onchainNewPools() : deps.cg.onchainTrendingPools();
  const res = deps.guardUpstream ? await deps.guardUpstream(fetchPools) : await fetchPools();

  const ledger = new Ledger();
  const src = ledger.addSource(res.source);
  const rawPools = Array.isArray(res.data?.data) ? res.data.data.slice(0, maxPools) : [];
  const pools = rawPools.map((p, idx) => mapPool(p, idx, res.data?.included, ledger, src.id, nowMs));

  if (shouldScreen && deps.analyze) {
    const seen = new Set<string>();
    const toScreen: { mint: string; label: string }[] = [];
    for (const p of pools) {
      const mint = p.baseToken.mint;
      if (!mint || p.trusted || seen.has(mint) || !isSolanaAddress(mint)) continue;
      seen.add(mint);
      const label = p.baseToken.symbol ? `${p.baseToken.symbol} (${shortAddr(mint)})` : shortAddr(mint);
      toScreen.push({ mint, label });
      if (toScreen.length >= maxScreen) break;
    }

    const rawResults = new Map<string, { ok: true; analysis: AnalyzeResult } | { ok: false }>();
    const queue = toScreen[Symbol.iterator]();
    const workers = Math.min(concurrency, toScreen.length);
    const runAnalyze = deps.analyze;

    async function worker() {
      for (const item of queue) {
        try {
          const analysis = await runAnalyze(item.mint);
          rawResults.set(item.mint, { ok: true, analysis });
        } catch {
          rawResults.set(item.mint, { ok: false });
        }
      }
    }

    await Promise.all(Array.from({ length: workers }, () => worker()));

    // Merge facts into the response ledger in deterministic pool order.
    const screensByMint = new Map<string, DiscoverScreen>();
    for (const item of toScreen) {
      const r = rawResults.get(item.mint);
      if (!r || !r.ok) {
        screensByMint.set(item.mint, { verdict: null, reasons: [], error: "data unavailable" });
        continue;
      }
      const picked = pickTopReasons(r.analysis.policy.rules, r.analysis.policy.verdict);
      const reasons = mergeScreenFacts(ledger, item.label, r.analysis, picked);
      screensByMint.set(item.mint, { verdict: r.analysis.policy.verdict, reasons });
    }

    for (const p of pools) {
      if (p.baseToken.mint && screensByMint.has(p.baseToken.mint)) {
        p.screen = screensByMint.get(p.baseToken.mint)!;
      }
    }
  }

  return {
    kind: opts.kind,
    screened: opts.screen ?? true,
    generatedAt: now.toISOString(),
    pools,
    facts: ledger.facts.map((f) => ({
      id: f.id,
      label: f.label,
      value: f.value,
      display: f.display,
      sourceId: f.sourceId,
      path: f.path ?? null,
      partial: Boolean(f.partial),
    })),
    sources: ledger.sources.map((s) => ({
      id: s.id,
      kind: s.kind,
      label: s.label,
      endpoint: s.endpoint,
      url: s.url,
      fetchedAt: s.fetchedAt,
    })),
    attribution: DISCOVER_ATTRIBUTION,
  };
}
