import { CoinGeckoApi } from "../coingecko/endpoints.js";
import { SolanaClient } from "../solana/client.js";
import { Ledger } from "../ledger.js";
import { ageHours, num, pct, shortAddr, usd } from "../format.js";

export interface ScoutOptions {
  minLiquidityUsd: number;
  maxPools: number;
  now?: () => Date;
  /** Analyst: pre-filter with the pool megafilter (young, liquid, no honeypot, top-10 holders <= 60%). Falls back to new_pools. */
  vetted?: boolean;
}

export interface ScoutEntry {
  poolName: string;
  baseMint: string | null;
  line: string;
  factIds: string[];
  risk: "LOW" | "MEDIUM" | "HIGH";
}

export interface ScoutBrief {
  ledger: Ledger;
  entries: ScoutEntry[];
  scanned: number;
  generatedAt: string;
  errors: string[];
}

/**
 * New-pool scout: scans CoinGecko's newest Solana pools, keeps those above a liquidity floor,
 * and verifies mint/freeze authority of each base token directly via Solana RPC.
 */
export async function runScout(deps: { cg: CoinGeckoApi; sol: SolanaClient }, opts: ScoutOptions): Promise<ScoutBrief> {
  const ledger = new Ledger();
  const errors: string[] = [];
  let res = await deps.cg.onchainNewPools().catch(() => null);
  if (opts.vetted) {
    try {
      const v = await deps.cg.onchainMegafilter({
        pool_created_hour_max: 72,
        reserve_in_usd_min: opts.minLiquidityUsd,
        checks: "no_honeypot",
        include_unknown_honeypot_tokens: true, // otherwise brand-new tokens (honeypot status unknown) are all excluded
        top_10_holders_percentage_max: 60,
        sort: "pool_created_at_desc",
      });
      if (v.data.data.length) res = v;
      else errors.push("megafilter returned no pools for the vetted filter; fell back to the raw new_pools list");
    } catch (e) {
      errors.push(`megafilter unavailable (${e instanceof Error ? e.message.slice(0, 80) : String(e)}); fell back to new_pools`);
    }
  }
  if (!res) res = await deps.cg.onchainNewPools();
  const src = ledger.addSource(res.source);
  const pools = res.data.data;
  const candidates = pools
    .map((p) => ({ p, liq: num(p.attributes.reserve_in_usd) ?? 0 }))
    .filter((x) => x.liq >= opts.minLiquidityUsd)
    .sort((a, b) => b.liq - a.liq)
    .slice(0, opts.maxPools);

  const entries: ScoutEntry[] = [];
  for (const { p, liq } of candidates) {
    const a = p.attributes;
    const idx = pools.indexOf(p);
    const base = p.relationships?.base_token?.data?.id?.replace(/^solana_/, "") ?? null;
    const f = (label: string, v: string | number | null, d: string, path: string) =>
      ledger.addFact(src.id, `${a.name} ${label}`, v, d, `data[${idx}].attributes.${path}`);
    const ids = [
      f("liquidity", liq, usd(liq), "reserve_in_usd"),
      f("24h volume", num(a.volume_usd?.h24), usd(a.volume_usd?.h24), "volume_usd.h24"),
      f("24h price change", num(a.price_change_percentage?.h24), pct(a.price_change_percentage?.h24, 1), "price_change_percentage.h24"),
    ];
    const age = ageHours(a.pool_created_at ?? undefined, opts.now?.().getTime());
    if (age !== null) ids.push(f("age", Math.round(age * 10) / 10, `${age.toFixed(1)}h`, "pool_created_at"));

    let risk: ScoutEntry["risk"] = "LOW";
    let auth = "authorities unchecked";
    if (base) {
      try {
        const m = await deps.sol.getMintAuthorities(base);
        const rs = ledger.addSource(m.source);
        const st = (v: string | null | undefined) => (v === undefined ? "unknown" : v === null ? "revoked" : "active");
        const mintSt = st(m.data.mintAuthority), freezeSt = st(m.data.freezeAuthority);
        ids.push(
          ledger.addFact(rs.id, `${a.name} mint authority`, mintSt, `mint ${mintSt === "active" ? "ACTIVE" : mintSt}`, "value.data.parsed.info.mintAuthority"),
          ledger.addFact(rs.id, `${a.name} freeze authority`, freezeSt, `freeze ${freezeSt === "active" ? "ACTIVE" : freezeSt}`, "value.data.parsed.info.freezeAuthority"),
        );
        auth = `mint ${mintSt === "active" ? "ACTIVE" : mintSt}, freeze ${freezeSt === "active" ? "ACTIVE" : freezeSt}`;
        // Unknown is never "LOW": treat it as at least MEDIUM, and an active mint as HIGH.
        risk = mintSt === "active" ? "HIGH" : freezeSt === "active" || mintSt === "unknown" || freezeSt === "unknown" ? "MEDIUM" : "LOW";
      } catch (e) {
        errors.push(`RPC check failed for ${shortAddr(base)}: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    const facts = ids.map((x) => x.id);
    const line = `${a.name}: liquidity ${usd(liq)}, 24h volume ${usd(a.volume_usd?.h24)}, 24h change ${pct(a.price_change_percentage?.h24, 1)}, ${auth}, risk ${risk}`;
    entries.push({ poolName: a.name, baseMint: base, line, factIds: facts, risk });
  }
  return { ledger, entries, scanned: pools.length, generatedAt: (opts.now?.() ?? new Date()).toISOString(), errors };
}

/** Plain-text brief for Telegram: each line cites sources as [S#]; URLs are listed at the bottom. */
export function renderBrief(b: ScoutBrief): string {
  const lines: string[] = [`ApeGuard daily Solana pool brief (${b.generatedAt.slice(0, 10)})`, `Scanned ${b.scanned} new pools (CoinGecko onchain ${b.ledger.sources[0]?.endpoint.includes("megafilter") ? "megafilter, vetted: age <= 72h, honeypot-checked, top-10 holders <= 60%" : "new_pools"}).`, ""];
  if (!b.entries.length) lines.push("No new pools passed the liquidity floor.");
  b.entries.forEach((e, i) => {
    const sids = [...new Set(e.factIds.map((id) => b.ledger.fact(id)?.sourceId).filter(Boolean))];
    lines.push(`${i + 1}. ${e.line} ${sids.map((s) => `[${s as string}]`).join("")}`);
  });
  lines.push("", "Sources:");
  for (const s of b.ledger.sources) lines.push(`[${s.id}] ${s.url}`);
  lines.push("", "Data: CoinGecko API + Solana RPC. Not financial advice.");
  return lines.join("\n");
}

export async function postTelegram(
  cfg: { token: string; chatId: string },
  text: string,
  doFetch: typeof fetch = fetch,
): Promise<void> {
  const res = await doFetch(`https://api.telegram.org/bot${cfg.token}/sendMessage`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ chat_id: cfg.chatId, text: text.slice(0, 4000), disable_web_page_preview: true }),
  });
  if (!res.ok) throw new Error(`Telegram ${res.status}`);
}
