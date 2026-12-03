import { CoinGeckoApi, SOLANA } from "../coingecko/endpoints.js";
import { SolanaClient, isSolanaAddress } from "../solana/client.js";
import { Ledger } from "../ledger.js";
import { ageHours, num, pct, shortAddr, usd } from "../format.js";
import type { Fact, Sourced } from "../types.js";
import { classifyHolders } from "./holders.js";
import { JupiterClient, SOL_DECIMALS, WSOL_MINT } from "../jupiter/client.js";

export interface Signals {
  mintAuthorityActive?: boolean;
  freezeAuthorityActive?: boolean;
  /** CoinGecko and on-chain RPC disagree on an authority. */
  authorityMismatch?: boolean;
  top10HolderPct?: number;
  topHolderPct?: number;
  totalLiquidityUsd?: number;
  topPoolAgeHours?: number;
  hasCoinGeckoListing?: boolean;
  isHoneypot?: boolean;
  priceChange30dPct?: number;
  fdvToLiquidity?: number;
  /** GeckoTerminal trust score 0-100 (token info). */
  gtScore?: number;
  /** CoinGecko onchain token price in USD. */
  priceUsd?: number;
  /** SPL mint decimals from Solana RPC. */
  decimals?: number;
  /** Holder-count change over the holders_chart window (%, negative = holders leaving). Analyst. */
  holderChangePct?: number;
  holderChangeDays?: number;
  /** Token OHLCV (Analyst): 7d price change %, and worst peak-to-trough drop within the window %. */
  priceChange7dPct?: number;
  maxDrawdownPct?: number;
  /** Top traders (Analyst): how many of the top traders are net sellers. */
  topTradersNetSellers?: number;
  /** Owner program of the mint (classic SPL Token vs Token-2022). */
  tokenProgram?: string;
  /** Implied executable swap price (USD per token) from a Jupiter quote, plus the facts it derives from. */
  quote?: { priceUsd: number; factIds: string[] };
  /** A quote was requested (amount given) - if it did not produce a price the rule is "missing", not "pending". */
  quoteRequested?: boolean;
}

export interface ToolContext {
  cg: CoinGeckoApi;
  sol: SolanaClient;
  ledger: Ledger;
  state: { mint?: string; coinId?: string | null; symbol?: string; name?: string; categories?: string[]; signals: Signals; errors: string[]; now?: () => Date; poolAddresses?: Set<string>; rawQuote?: import("../jupiter/client.js").JupiterQuote };
}

export function newContext(cg: CoinGeckoApi, sol: SolanaClient, now?: () => Date): ToolContext {
  return { cg, sol, ledger: new Ledger(), state: { signals: {}, errors: [], now } };
}

export interface ToolResult {
  ok: boolean;
  message?: string;
  facts: Pick<Fact, "id" | "label" | "display">[];
}

type Recorder = (label: string, value: Fact["value"], display: string, path?: string, opts?: { partial?: boolean }) => Fact;

function recorder(ctx: ToolContext, sourced: Sourced<unknown>, out: Fact[]): Recorder {
  const src = ctx.ledger.addSource(sourced.source);
  return (label, value, display, path, opts) => {
    const f = ctx.ledger.addFact(src.id, label, value, display, path, opts);
    out.push(f);
    return f;
  };
}

const done = (facts: Fact[], message?: string): ToolResult => ({
  ok: true,
  message,
  facts: facts.map(({ id, label, display }) => ({ id, label, display })),
});
const fail = (ctx: ToolContext, tool: string, e: unknown): ToolResult => {
  const m = `${tool} failed: ${e instanceof Error ? e.message : String(e)}`;
  ctx.state.errors.push(m);
  return { ok: false, message: m, facts: [] };
};

/* ------------------------------------------------------------------ */

export async function resolveToken(ctx: ToolContext, query: string): Promise<ToolResult> {
  try {
    const q = query.trim();
    if (isSolanaAddress(q)) {
      ctx.state.mint = q;
      return done([], `Resolved to Solana mint ${q}`);
    }
    const s = await ctx.cg.search(q);
    const candidates = s.data.coins.slice(0, 4);
    for (const c of candidates) {
      const d = await ctx.cg.coin(c.id);
      const mint = d.data.platforms?.[SOLANA];
      if (mint && isSolanaAddress(mint)) {
        ctx.state.mint = mint;
        ctx.state.coinId = d.data.id;
        return done([], `Resolved "${q}" to ${d.data.name} (${d.data.symbol.toUpperCase()}), CoinGecko id ${d.data.id}, Solana mint ${mint}`);
      }
    }
    return { ok: false, message: `No Solana-deployed CoinGecko coin found for "${q}". Pass the mint address instead.`, facts: [] };
  } catch (e) {
    return fail(ctx, "resolve_token", e);
  }
}

export async function tokenOverview(ctx: ToolContext, mint: string): Promise<ToolResult> {
  try {
    const t = await ctx.cg.onchainToken(mint);
    const facts: Fact[] = [];
    const rec = recorder(ctx, t, facts);
    const a = t.data.data.attributes;
    ctx.state.mint = mint;
    ctx.state.symbol = a.symbol;
    ctx.state.name = a.name;
    ctx.state.coinId = a.coingecko_coin_id ?? ctx.state.coinId ?? null;
    ctx.state.signals.hasCoinGeckoListing = Boolean(a.coingecko_coin_id);
    rec("Token", `${a.name} (${a.symbol})`, `${a.name} (${a.symbol})`, "data.attributes.name");
    rec("Price (USD)", num(a.price_usd), usd(a.price_usd), "data.attributes.price_usd");
    const price = num(a.price_usd);
    if (price !== null && price !== undefined) ctx.state.signals.priceUsd = price;
    const mc = num(a.market_cap_usd), fdv = num(a.fdv_usd);
    rec("Market cap", mc, usd(mc), "data.attributes.market_cap_usd");
    rec("Fully diluted valuation", fdv, usd(fdv), "data.attributes.fdv_usd");
    rec("24h volume", num(a.volume_usd?.h24), usd(a.volume_usd?.h24), "data.attributes.volume_usd.h24");
    const reserve = num(a.total_reserve_in_usd);
    rec("Total liquidity reserve", reserve, usd(reserve), "data.attributes.total_reserve_in_usd");
    if (fdv && reserve && reserve > 0) ctx.state.signals.fdvToLiquidity = fdv / reserve;
    return done(facts);
  } catch (e) {
    return fail(ctx, "token_overview", e);
  }
}

export async function poolsTool(ctx: ToolContext, mint: string): Promise<ToolResult> {
  try {
    const p = await ctx.cg.onchainPools(mint);
    const facts: Fact[] = [];
    const rec = recorder(ctx, p, facts);
    const pools = p.data.data;
    ctx.state.poolAddresses = new Set(pools.map((x) => x.attributes.address).filter(Boolean));
    rec("Indexed pools", pools.length, String(pools.length), "data.length");
    const total = pools.reduce((s, x) => s + (num(x.attributes.reserve_in_usd) ?? 0), 0);
    rec("Liquidity across listed pools", total, usd(total), "sum(data[].attributes.reserve_in_usd)");
    ctx.state.signals.totalLiquidityUsd = total;
    const top = pools[0];
    if (top) {
      const a = top.attributes;
      const dex = top.relationships?.dex?.data?.id ?? "unknown dex";
      rec("Top pool", `${a.name} on ${dex}`, `${a.name} on ${dex}`, "data[0].attributes.name");
      rec("Top pool liquidity", num(a.reserve_in_usd), usd(a.reserve_in_usd), "data[0].attributes.reserve_in_usd");
      rec("Top pool 24h volume", num(a.volume_usd?.h24), usd(a.volume_usd?.h24), "data[0].attributes.volume_usd.h24");
      const tx = a.transactions?.h24;
      if (tx) rec("Top pool 24h buys/sells", `${tx.buys}/${tx.sells}`, `${tx.buys} buys / ${tx.sells} sells`, "data[0].attributes.transactions.h24");
      const age = ageHours(a.pool_created_at ?? undefined);
      if (age !== null) {
        ctx.state.signals.topPoolAgeHours = age;
        rec("Top pool age", Math.round(age), age < 48 ? `${age.toFixed(1)} hours` : `${(age / 24).toFixed(1)} days`, "data[0].attributes.pool_created_at");
      }
    }
    return done(facts);
  } catch (e) {
    return fail(ctx, "pools", e);
  }
}

export async function holdersTool(ctx: ToolContext, mint: string): Promise<ToolResult> {
  const facts: Fact[] = [];
  const errs: string[] = [];
  try {
    const h = await ctx.cg.onchainTopHolders(mint, 25);
    const rec = recorder(ctx, h, facts);
    const list = (h.data.data.attributes.holders ?? []).map((x) => ({ rank: x.rank, address: x.address, label: x.label, percentage: num(x.percentage) ?? 0 }));
    if (list.length) {
      // Which of the largest wallets are really liquidity pools / exchanges / burn, not whales?
      let owners: Record<string, string | null> | undefined;
      let ownerRec: Recorder | undefined;
      try {
        const o = await ctx.sol.getAccountOwners(list.map((x) => x.address));
        owners = o.data;
        ownerRec = recorder(ctx, o, facts);
      } catch (e) {
        ctx.state.errors.push(`holder owner-program check unavailable (${e instanceof Error ? e.message : String(e)}); pools detected from labels and CoinGecko pool list only`);
      }
      const { kept, excluded } = classifyHolders({ holders: list, poolAddresses: ctx.state.poolAddresses, owners });
      const rawTop10 = list.slice(0, 10).reduce((s, x) => s + x.percentage, 0);
      const top10 = kept.slice(0, 10).reduce((s, x) => s + x.percentage, 0);
      const top1 = kept[0]?.percentage ?? 0;
      ctx.state.signals.topHolderPct = top1;
      ctx.state.signals.top10HolderPct = top10;
      rec("Largest holder share", top1, pct(top1), "first holder not excluded as pool/exchange/burn");
      rec("Top-10 holders share", Number(top10.toFixed(4)), pct(top10), "sum(first 10 of data.attributes.holders[] after excluding pools/exchanges/burn)");
      if (excluded.length) {
        const exclTotal = excluded.filter((x) => list.indexOf(x) < 25).reduce((s, x) => s + x.percentage, 0);
        rec("Top-10 holders share (raw, before exclusions)", Number(rawTop10.toFixed(4)), pct(rawTop10), "sum(data.attributes.holders[0..9].percentage)");
        rec("Wallets excluded from holder concentration", excluded.length, `${excluded.length} wallet(s), ${pct(exclTotal)} of supply`, "classifyHolders(top 25 holders)");
        for (const x of excluded.slice(0, 8)) {
          const viaRpc = x.reason.startsWith("owned by");
          const r = viaRpc && ownerRec ? ownerRec : rec;
          r(`Excluded holder #${x.rank} ${shortAddr(x.address)}`, x.address, `${pct(x.percentage)}: ${x.reason}`, viaRpc ? `owner(${x.address})` : `data.attributes.holders[${x.rank - 1}]`);
        }
      }
    }
  } catch (e) {
    errs.push(fail(ctx, "top_holders", e).message ?? "");
  }
  try {
    const i = await ctx.cg.onchainTokenInfo(mint);
    const rec = recorder(ctx, i, facts);
    const holders = i.data.data.attributes.holders;
    if (holders?.count != null) rec("Holder count", holders.count, holders.count.toLocaleString("en-US"), "data.attributes.holders.count");
    // Fallback when the top_holders list is unavailable (e.g. keyless mode): CoinGecko's own top-10 distribution.
    const dist = num(holders?.distribution_percentage?.top_10);
    if (ctx.state.signals.top10HolderPct === undefined && dist !== null) {
      ctx.state.signals.top10HolderPct = dist;
      rec("Top-10 holders share", Number(dist.toFixed(4)), pct(dist), "data.attributes.holders.distribution_percentage.top_10");
    }
  } catch (e) {
    errs.push(fail(ctx, "token_info", e).message ?? "");
  }
  return facts.length ? done(facts, errs.join("; ") || undefined) : { ok: false, message: errs.join("; "), facts: [] };
}

export async function securityTool(ctx: ToolContext, mint: string): Promise<ToolResult> {
  const facts: Fact[] = [];
  const msgs: string[] = [];
  let cgMint: string | null | undefined, cgFreeze: string | null | undefined;
  try {
    const i = await ctx.cg.onchainTokenInfo(mint);
    const rec = recorder(ctx, i, facts);
    const a = i.data.data.attributes;
    cgMint = a.mint_authority;
    cgFreeze = a.freeze_authority;
    if (a.gt_score != null) ctx.state.signals.gtScore = a.gt_score;
    if (a.gt_score != null) rec("GeckoTerminal score", a.gt_score, `${a.gt_score.toFixed(1)}/100`, "data.attributes.gt_score");
    rec("Mint authority (CoinGecko)", a.mint_authority ?? "unknown", `${a.mint_authority ?? "unknown"}`, "data.attributes.mint_authority");
    rec("Freeze authority (CoinGecko)", a.freeze_authority ?? "unknown", `${a.freeze_authority ?? "unknown"}`, "data.attributes.freeze_authority");
    rec("Honeypot flag (CoinGecko)", a.is_honeypot ?? "unknown", `${a.is_honeypot ?? "unknown"}`, "data.attributes.is_honeypot");
    if (a.is_honeypot === "yes") ctx.state.signals.isHoneypot = true;
    ctx.state.categories = a.categories;
  } catch (e) {
    msgs.push(fail(ctx, "token_info", e).message ?? "");
  }
  try {
    const r = await ctx.sol.getMintAuthorities(mint);
    const rec = recorder(ctx, r, facts);
    const m = r.data;
    const show = (v: string | null | undefined) => (v === undefined ? "unknown" : v === null ? "revoked" : `ACTIVE (${shortAddr(v)})`);
    rec("Mint authority (Solana RPC)", m.mintAuthority === undefined ? "unknown" : (m.mintAuthority ?? "revoked"), show(m.mintAuthority), "value.data.parsed.info.mintAuthority");
    rec("Freeze authority (Solana RPC)", m.freezeAuthority === undefined ? "unknown" : (m.freezeAuthority ?? "revoked"), show(m.freezeAuthority), "value.data.parsed.info.freezeAuthority");
    rec("Token program", m.program, shortAddr(m.program), "value.owner");
    rec("Token decimals (Solana RPC)", m.decimals, String(m.decimals), "value.data.parsed.info.decimals");
    ctx.state.signals.decimals = m.decimals;
    ctx.state.signals.tokenProgram = m.program;
    // Unknown stays undefined (data gap) so the policy engine can BLOCK instead of assuming "revoked".
    if (m.mintAuthority !== undefined) ctx.state.signals.mintAuthorityActive = m.mintAuthority !== null;
    else ctx.state.errors.push("solana_authorities: mint authority field missing in RPC response (unknown, not treated as revoked)");
    if (m.freezeAuthority !== undefined) ctx.state.signals.freezeAuthorityActive = m.freezeAuthority !== null;
    else ctx.state.errors.push("solana_authorities: freeze authority field missing in RPC response (unknown, not treated as revoked)");
    const yes = (v: string | null | undefined) => (v === "yes" ? true : v === "no" ? false : undefined);
    const mm = yes(cgMint), fm = yes(cgFreeze);
    if ((mm !== undefined && m.mintAuthority !== undefined && mm !== (m.mintAuthority !== null)) || (fm !== undefined && m.freezeAuthority !== undefined && fm !== (m.freezeAuthority !== null))) {
      ctx.state.signals.authorityMismatch = true;
    }
  } catch (e) {
    msgs.push(fail(ctx, "solana_authorities", e).message ?? "");
  }
  return facts.length ? done(facts, msgs.join("; ") || undefined) : { ok: false, message: msgs.join("; "), facts: [] };
}

/** Analyst: holder-count trend. A shrinking holder base while price is stable is an early exit signal. */
export async function holderTrendTool(ctx: ToolContext, mint: string, days: "7" | "30" = "7"): Promise<ToolResult> {
  try {
    const c = await ctx.cg.onchainHoldersChart(mint, days);
    const list = c.data.data.attributes.token_holders_list ?? [];
    if (list.length < 2) return { ok: false, message: "holders_chart returned too few points", facts: [] };
    const facts: Fact[] = [];
    const rec = recorder(ctx, c, facts);
    const first = list[0] as [string, number], last = list[list.length - 1] as [string, number];
    const change = first[1] > 0 ? ((last[1] - first[1]) / first[1]) * 100 : 0;
    ctx.state.signals.holderChangePct = change;
    ctx.state.signals.holderChangeDays = Number(days);
    rec(`Holder count ${days} days ago`, first[1], first[1].toLocaleString("en-US"), "data.attributes.token_holders_list[0].1");
    rec(`Holder count change over ${days}d`, Number(change.toFixed(2)), pct(change), "(list[last].1 - list[0].1) / list[0].1");
    return done(facts);
  } catch (e) {
    return fail(ctx, "holders_chart", e);
  }
}

/** Analyst: who is winning in this token and are they still holding? Informational evidence for the memo. */
export async function topTradersTool(ctx: ToolContext, mint: string, n = 10): Promise<ToolResult> {
  try {
    const t = await ctx.cg.onchainTopTraders(mint, n);
    const list = t.data.data.attributes.traders ?? [];
    if (!list.length) return { ok: false, message: "top_traders returned no traders", facts: [] };
    const facts: Fact[] = [];
    const rec = recorder(ctx, t, facts);
    const pnl = list.map((x) => num(x.realized_pnl_usd) ?? 0);
    const total = pnl.reduce((a, b) => a + b, 0);
    rec("Top traders analysed", list.length, String(list.length), "data.attributes.traders.length");
    rec("Top trader realized PnL", pnl[0] ?? 0, usd(pnl[0]), "data.attributes.traders[0].realized_pnl_usd");
    rec("Top traders combined realized PnL", Number(total.toFixed(2)), usd(total), "sum(data.attributes.traders[].realized_pnl_usd)");
    const sellers = list.filter((x) => (num(x.total_sell_usd) ?? 0) > (num(x.total_buy_usd) ?? 0) * 0.99).length;
    ctx.state.signals.topTradersNetSellers = sellers;
    rec("Top traders that sold at least what they bought", sellers, `${sellers} of ${list.length}`, "count(traders[].total_sell_usd >= 0.99 * total_buy_usd)");
    return done(facts);
  } catch (e) {
    return fail(ctx, "top_traders", e);
  }
}

/** Analyst: token-level daily OHLCV (works for tokens with no CoinGecko coin listing). */
export async function ohlcvTool(ctx: ToolContext, mint: string, days = 30): Promise<ToolResult> {
  try {
    const o = await ctx.cg.onchainTokenOhlcv(mint, "day", days);
    // API returns newest first; [ts, open, high, low, close, volume]
    const c = [...(o.data.data.attributes.ohlcv_list ?? [])].sort((a, b) => a[0] - b[0]);
    if (c.length < 2) return { ok: false, message: "Not enough OHLCV candles", facts: [] };
    const facts: Fact[] = [];
    const rec = recorder(ctx, o, facts);
    const last = c[c.length - 1] as number[];
    const week = c[Math.max(0, c.length - 8)] as number[];
    const ch7 = week[4]! > 0 ? ((last[4]! - week[4]!) / week[4]!) * 100 : 0;
    let peak = 0, dd = 0;
    for (const k of c) {
      peak = Math.max(peak, k[2]!);
      if (peak > 0) dd = Math.max(dd, ((peak - k[3]!) / peak) * 100);
    }
    ctx.state.signals.priceChange7dPct = ch7;
    ctx.state.signals.maxDrawdownPct = dd;
    rec(`OHLCV candles (${days}d window)`, c.length, String(c.length), "data.attributes.ohlcv_list.length");
    rec("Price change over 7d (OHLCV close)", Number(ch7.toFixed(2)), pct(ch7), "(close[last] - close[last-7]) / close[last-7]; latest candle close = current price");
    rec(`Max peak-to-trough drop (${c.length}d)`, Number(dd.toFixed(2)), pct(dd), "max over candles of (running high - low) / running high");
    // The newest candle is the current UTC day (unfinished) unless it is older than a day: mark it partial so it is
    // never compared with full-day figures (the LLM and enforceCitations both honour Fact.partial).
    const nowMs = (ctx.state.now?.() ?? new Date()).getTime();
    const lastPartial = (last[0]! + 86_400) * 1000 > nowMs;
    const full = lastPartial ? c.slice(0, -1) : c;
    const fullVols = full.map((k) => k[5]!).sort((a, b) => a - b);
    if (fullVols.length) {
      const med = fullVols[Math.floor(fullVols.length / 2)] as number;
      rec(`Median full-day volume (OHLCV, ${full.length} complete days)`, med, usd(med), "median(data.attributes.ohlcv_list[complete candles][5])");
      const lf = full[full.length - 1] as number[];
      rec("Latest complete day volume (OHLCV)", num(lf[5]) ?? 0, usd(lf[5]), "last complete candle [5]");
    }
    if (lastPartial) {
      rec("Today's volume so far (OHLCV, PARTIAL day)", num(last[5]) ?? 0, `${usd(last[5])} so far today (partial day; not comparable with full days)`, "data.attributes.ohlcv_list[0][5] (current UTC day, unfinished)", { partial: true });
    } else {
      rec("Latest daily volume (OHLCV)", num(last[5]) ?? 0, usd(last[5]), "data.attributes.ohlcv_list[0][5]");
    }
    return done(facts);
  } catch (e) {
    return fail(ctx, "token_ohlcv", e);
  }
}

export async function priceHistoryTool(ctx: ToolContext, coinId: string | null | undefined, days = 30): Promise<ToolResult> {
  const id = coinId ?? ctx.state.coinId;
  if (!id) return { ok: false, message: "No CoinGecko coin id (token is onchain-only); price history unavailable.", facts: [] };
  try {
    const c = await ctx.cg.marketChart(id, days);
    const facts: Fact[] = [];
    const rec = recorder(ctx, c, facts);
    const prices = c.data.prices.map((p) => p[1]);
    if (prices.length < 2) return { ok: false, message: "Not enough price history.", facts: [] };
    const first = prices[0] as number, last = prices[prices.length - 1] as number;
    const change = ((last - first) / first) * 100;
    ctx.state.signals.priceChange30dPct = change;
    rec(`Price change over ${days}d`, Number(change.toFixed(2)), pct(change), "(prices[last]-prices[0])/prices[0]");
    rec(`${days}d high`, Math.max(...prices), usd(Math.max(...prices)), "max(prices[].1)");
    rec(`${days}d low`, Math.min(...prices), usd(Math.min(...prices)), "min(prices[].1)");
    const vols = c.data.total_volumes.map((v) => v[1]);
    if (vols.length) {
      const avg = vols.reduce((a, b) => a + b, 0) / vols.length;
      rec(`Avg daily volume (${days}d)`, Math.round(avg), usd(avg), "mean(total_volumes[].1)");
    }
    return done(facts);
  } catch (e) {
    return fail(ctx, "price_history", e);
  }
}

export async function comparablesTool(ctx: ToolContext, coinId: string | null | undefined): Promise<ToolResult> {
  const id = coinId ?? ctx.state.coinId;
  if (!id) return { ok: false, message: "No CoinGecko coin id; category comparables unavailable.", facts: [] };
  try {
    const coin = await ctx.cg.coin(id);
    const facts: Fact[] = [];
    const recCoin = recorder(ctx, coin, facts);
    const names = coin.data.categories ?? [];
    if (names.length) recCoin("CoinGecko categories", names.join(", "), names.slice(0, 4).join(", "), "categories");
    const cats = await ctx.cg.categories();
    const matched = cats.data.filter((c) => names.includes(c.name) && c.market_cap);
    matched.sort((a, b) => (a.market_cap ?? 0) - (b.market_cap ?? 0)); // most specific = smallest
    const cat = matched[0];
    if (!cat) return done(facts, "No matching CoinGecko category with market data.");
    const recCat = recorder(ctx, cats, facts);
    recCat(`Category "${cat.name}" market cap`, cat.market_cap, usd(cat.market_cap), `[id=${cat.id}].market_cap`);
    const m = await ctx.cg.marketsByCategory(cat.id, 6);
    const recM = recorder(ctx, m, facts);
    const peers = m.data.filter((x) => x.id !== id).slice(0, 4);
    peers.forEach((p, idx) =>
      recM(`Comparable #${idx + 1}: ${p.name} (${p.symbol.toUpperCase()}) market cap`, p.market_cap, usd(p.market_cap), `[id=${p.id}].market_cap`),
    );
    return done(facts);
  } catch (e) {
    return fail(ctx, "comparables", e);
  }
}

/* ------------------------------------------------------------------ */
/* LLM tool-calling schema + dispatcher                                */

export const TOOL_SCHEMAS = [
  { name: "resolve_token", description: "Resolve a Solana token mint address or ticker/name to a Solana mint.", parameters: { type: "object", properties: { query: { type: "string" } }, required: ["query"] } },
  { name: "token_overview", description: "CoinGecko onchain: price, market cap, FDV, 24h volume, liquidity for a Solana mint.", parameters: { type: "object", properties: { mint: { type: "string" } }, required: ["mint"] } },
  { name: "pools", description: "CoinGecko onchain: top DEX pools, liquidity, volume, pool age for a Solana mint.", parameters: { type: "object", properties: { mint: { type: "string" } }, required: ["mint"] } },
  { name: "holders", description: "CoinGecko onchain: top holders concentration and holder count.", parameters: { type: "object", properties: { mint: { type: "string" } }, required: ["mint"] } },
  { name: "security", description: "Mint/freeze authority and honeypot flags from CoinGecko, verified directly against Solana RPC.", parameters: { type: "object", properties: { mint: { type: "string" } }, required: ["mint"] } },
  { name: "holder_trend", description: "CoinGecko Analyst: holder-count change over the last 7 days (holders_chart).", parameters: { type: "object", properties: { mint: { type: "string" } }, required: ["mint"] } },
  { name: "top_traders", description: "CoinGecko Analyst: top traders' realized PnL and whether they are selling.", parameters: { type: "object", properties: { mint: { type: "string" } }, required: ["mint"] } },
  { name: "ohlcv", description: "CoinGecko Analyst: token daily OHLCV: 7d change, max drawdown, latest volume.", parameters: { type: "object", properties: { mint: { type: "string" } }, required: ["mint"] } },
  { name: "price_history", description: "CoinGecko market chart: price change, high/low and average volume over N days (needs a CoinGecko listing).", parameters: { type: "object", properties: { days: { type: "number" } } } },
  { name: "comparables", description: "CoinGecko category comparables (peers by market cap).", parameters: { type: "object", properties: {} } },
] as const;

export async function runTool(ctx: ToolContext, name: string, args: Record<string, unknown>): Promise<ToolResult> {
  const mint = String(args.mint ?? ctx.state.mint ?? "");
  switch (name) {
    case "resolve_token": return resolveToken(ctx, String(args.query ?? ""));
    case "token_overview": return tokenOverview(ctx, mint);
    case "pools": return poolsTool(ctx, mint);
    case "holders": return holdersTool(ctx, mint);
    case "security": return securityTool(ctx, mint);
    case "holder_trend": return holderTrendTool(ctx, mint);
    case "top_traders": return topTradersTool(ctx, mint);
    case "ohlcv": return ohlcvTool(ctx, mint);
    case "price_history": return priceHistoryTool(ctx, undefined, Number(args.days ?? 30));
    case "comparables": return comparablesTool(ctx, undefined);
    default: return { ok: false, message: `Unknown tool ${name}`, facts: [] };
  }
}

/** Deterministic evidence gathering: runs every tool in a fixed order. */
export async function gatherEvidence(ctx: ToolContext, query: string): Promise<void> {
  const r = await resolveToken(ctx, query);
  const mint = ctx.state.mint;
  if (!r.ok || !mint) throw new Error(r.message ?? "Could not resolve token");
  await tokenOverview(ctx, mint);
  await poolsTool(ctx, mint);
  await holdersTool(ctx, mint);
  await securityTool(ctx, mint);
  await holderTrendTool(ctx, mint);
  await topTradersTool(ctx, mint);
  await ohlcvTool(ctx, mint);
  await priceHistoryTool(ctx, undefined, 30);
  await comparablesTool(ctx, undefined);
}

/**
 * Read-only swap quote (SOL -> mint) via Jupiter, compared with CoinGecko's onchain price.
 * Implied price = (SOL spent x CoinGecko SOL/USD) / tokens received, so Jupiter's own USD estimate is
 * never used; the figures on both sides come from independent sources and are cited. Nothing is signed.
 */
export async function swapQuoteTool(
  ctx: ToolContext,
  jup: JupiterClient,
  mint: string,
  opts: { amountSol: number; slippageBps?: number },
): Promise<ToolResult> {
  ctx.state.signals.quoteRequested = true;
  try {
    const decimals = ctx.state.signals.decimals;
    if (decimals === undefined) throw new Error("token decimals unknown (Solana RPC), cannot normalise the quote");
    if (!(opts.amountSol > 0)) throw new Error("amount must be > 0");
    const lamports = BigInt(Math.round(opts.amountSol * 10 ** SOL_DECIMALS));
    const facts: Fact[] = [];
    const sp = await ctx.cg.onchainSimplePrice([WSOL_MINT]);
    const solUsd = num(sp.data.data.attributes.token_prices[WSOL_MINT]);
    if (solUsd === null || solUsd <= 0) throw new Error("CoinGecko SOL/USD price unavailable");
    const recSol = recorder(ctx, sp, facts);
    const solFact = recSol("SOL price (USD, CoinGecko onchain)", solUsd, usd(solUsd), `data.attributes.token_prices.${WSOL_MINT}`);

    const q = await jup.quote(WSOL_MINT, mint, lamports, opts.slippageBps ?? 50);
    const rec = recorder(ctx, q, facts);
    const inSol = Number(q.data.inAmount) / 10 ** SOL_DECIMALS;
    const outTokens = Number(q.data.outAmount) / 10 ** decimals;
    if (!(outTokens > 0)) throw new Error("Jupiter returned zero output");
    const implied = (inSol * solUsd) / outTokens;
    const inFact = rec("Swap quote input (SOL)", inSol, `${inSol} SOL`, "inAmount");
    const outFact = rec("Swap quote output (tokens)", outTokens, outTokens.toLocaleString("en-US", { maximumFractionDigits: 4 }), "outAmount");
    const impact = num(q.data.priceImpactPct);
    if (impact !== null) rec("Swap quote price impact", impact, `${(impact * 100).toFixed(3)}%`, "priceImpactPct");
    rec("Swap route", q.data.routePlan.map((r) => r.swapInfo.label ?? "?").join(" > "), q.data.routePlan.map((r) => r.swapInfo.label ?? "?").join(" > "), "routePlan[].swapInfo.label");
    // Derived fact: cite its inputs in the path so the derivation is auditable.
    const impliedFact = rec(
      "Swap quote implied price (USD)",
      implied,
      usd(implied),
      `(${inFact.id} x ${solFact.id}) / ${outFact.id}`,
    );
    ctx.state.rawQuote = q.data;
    ctx.state.signals.quote = { priceUsd: implied, factIds: [impliedFact.id, solFact.id] };
    return done(facts);
  } catch (e) {
    return fail(ctx, "swap_quote", e);
  }
}

/** Upper bounds that keep a spam-airdrop wallet from burning the daily CoinGecko budget. */
export const WALLET_PRICE_LOOKUP_MAX = 300;
export const WALLET_NAME_LOOKUP_MAX = 60;

/**
 * Batch prices (100 per call) for up to WALLET_PRICE_LOOKUP_MAX mints, then names/symbols
 * (30 per call) only for the mints `nameOrder` ranks first (default: priced first, by value).
 */
export async function walletMarketData(
  ctx: ToolContext,
  addresses: string[],
  nameOrder?: (prices: Map<string, number>) => string[],
) {
  const names = new Map<string, { name: string; symbol: string }>();
  const prices = new Map<string, number>();
  const priceable = addresses.slice(0, WALLET_PRICE_LOOKUP_MAX);
  for (let i = 0; i < priceable.length; i += 100) {
    const batch = priceable.slice(i, i + 100);
    const result = await ctx.cg.onchainSimplePrice(batch).catch(() => null);
    if (!result) continue;
    const rec = recorder(ctx, result, []);
    for (const mint of batch) {
      const raw = result.data?.data?.attributes?.token_prices?.[mint];
      if (typeof raw !== "string" || !raw.trim()) continue;
      const price = num(raw);
      if (price === null || price < 0) continue;
      prices.set(mint, price);
      rec("Token price USD", price, String(raw), `data.attributes.token_prices.${mint}`);
    }
  }
  const ordered = (nameOrder ? nameOrder(prices) : [...priceable].sort((a, b) => Number(prices.has(b)) - Number(prices.has(a))));
  const nameable = ordered.slice(0, WALLET_NAME_LOOKUP_MAX);
  for (let i = 0; i < nameable.length; i += 30) {
    const batch = nameable.slice(i, i + 30);
    const result = await ctx.cg.onchainMultiTokens(batch).catch(() => null);
    if (!Array.isArray(result?.data?.data)) continue;
    const rec = recorder(ctx, result, []);
    for (const [j, token] of result.data.data.entries()) {
      const a = token?.attributes;
      if (!a || !batch.includes(a.address) || typeof a.name !== "string" || typeof a.symbol !== "string") continue;
      names.set(a.address, { name: a.name, symbol: a.symbol });
      rec("Token symbol", a.symbol, a.symbol, `data[${j}].attributes.symbol`);
    }
  }
  return { prices, names, pricedLookups: priceable.length, namedLookups: nameable.length };
}
