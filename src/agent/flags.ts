import type { Ledger } from "../ledger.js";
import type { Signals } from "./tools.js";

export interface Flag {
  severity: "high" | "medium" | "info";
  text: string;
  factIds: string[];
}

const ids = (ledger: Ledger, ...labels: string[]) =>
  labels.map((l) => ledger.byLabel(l)?.id).filter((x): x is string => Boolean(x));

/** Rule-based risk flags. Every flag points at the facts that triggered it. */
export function computeFlags(s: Signals, ledger: Ledger): Flag[] {
  const f: Flag[] = [];
  if (s.mintAuthorityActive) f.push({ severity: "high", text: "Mint authority is still active: supply can be inflated.", factIds: ids(ledger, "Mint authority (Solana RPC)") });
  if (s.freezeAuthorityActive) f.push({ severity: "medium", text: "Freeze authority is active: holder accounts can be frozen.", factIds: ids(ledger, "Freeze authority (Solana RPC)") });
  if (s.authorityMismatch) f.push({ severity: "medium", text: "CoinGecko and Solana RPC disagree on mint/freeze authority; trust the RPC value.", factIds: ids(ledger, "Mint authority (CoinGecko)", "Mint authority (Solana RPC)", "Freeze authority (CoinGecko)", "Freeze authority (Solana RPC)") });
  if (s.isHoneypot) f.push({ severity: "high", text: "CoinGecko flags this token as a honeypot.", factIds: ids(ledger, "Honeypot flag (CoinGecko)") });
  if ((s.top10HolderPct ?? 0) > 60) f.push({ severity: "high", text: "Top-10 holders control more than 60% of supply.", factIds: ids(ledger, "Top-10 holders share") });
  else if ((s.top10HolderPct ?? 0) > 40) f.push({ severity: "medium", text: "Top-10 holders control more than 40% of supply.", factIds: ids(ledger, "Top-10 holders share") });
  if (s.totalLiquidityUsd !== undefined && s.totalLiquidityUsd < 10_000) f.push({ severity: "high", text: "Total pool liquidity is under $10K: exits will be costly.", factIds: ids(ledger, "Liquidity across listed pools") });
  if (s.topPoolAgeHours !== undefined && s.topPoolAgeHours < 24) f.push({ severity: "medium", text: "Top pool is less than 24 hours old.", factIds: ids(ledger, "Top pool age") });
  if (s.hasCoinGeckoListing === false) f.push({ severity: "info", text: "No CoinGecko coin listing: only onchain DEX data is available.", factIds: ids(ledger, "Token") });
  if ((s.fdvToLiquidity ?? 0) > 100) f.push({ severity: "medium", text: "FDV is over 100x pool liquidity: valuation is thinly backed.", factIds: ids(ledger, "Fully diluted valuation", "Total liquidity reserve") });
  if (s.holderChangePct !== undefined && s.holderChangePct < -10) f.push({ severity: "medium", text: "Holder count is shrinking.", factIds: ids(ledger, `Holder count change over ${s.holderChangeDays ?? 7}d`) });
  if (s.maxDrawdownPct !== undefined && s.maxDrawdownPct > 70) f.push({ severity: "medium", text: "Price suffered a >70% peak-to-trough drop in the OHLCV window.", factIds: ids(ledger, ...Array.from(ledger.facts.filter((x) => x.label.startsWith("Max peak-to-trough")).map((x) => x.label))) });
  if (s.priceChange7dPct !== undefined && s.priceChange7dPct > 300) f.push({ severity: "medium", text: "Price is up >300% in 7 days: late-pump risk.", factIds: ids(ledger, "Price change over 7d (OHLCV close)") });
  return f;
}

export function riskLevel(flags: Flag[]): "HIGH" | "MEDIUM" | "LOW" {
  if (flags.some((x) => x.severity === "high")) return "HIGH";
  if (flags.some((x) => x.severity === "medium")) return "MEDIUM";
  return "LOW";
}
