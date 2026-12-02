/**
 * Holder classification: a "top-10 holder share" that counts liquidity pools, exchange wallets or the burn
 * address as whales overstates concentration. This pure function splits holders into kept / excluded and
 * says WHY each excluded wallet was dropped, so the memo can cite it.
 */
export interface Holder {
  rank: number;
  address: string;
  label: string | null;
  percentage: number;
}

export interface ExcludedHolder extends Holder {
  reason: string;
}

/** Programs that own liquidity-pool state / vault accounts. */
export const AMM_PROGRAMS: Record<string, string> = {
  "675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8": "Raydium AMM",
  CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK: "Raydium CLMM",
  CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C: "Raydium CPMM",
  whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc: "Orca Whirlpool",
  "9W959DqEETiGZocYWCQPaJ6sBmUzgfxXfqGeTEdp3aQP": "Orca v2",
  LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo: "Meteora DLMM",
  cpamdpZCGKUy5JxQXB4dcpGPiikHawvSWAd6mEn1sGG: "Meteora DAMM v2",
  Eo7WjKq67rjJQSZxS6z3YkapzY3eMj6Xy8X5EQVn5UaB: "Meteora pools",
  pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA: "Pump AMM",
  "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P": "Pump.fun bonding curve",
};

/** Well-known pool authorities / sinks that hold supply but are not market participants. */
export const KNOWN_SINKS: Record<string, string> = {
  "5Q544fKrFoe6tsEbD7S8EmxGTJYAKtTVhAW5Q5pge4j1": "Raydium AMM authority (pool vaults)",
  "1nc1nerator11111111111111111111111111111111": "burn address (incinerator)",
  "11111111111111111111111111111111": "System Program (burn/sink)",
};

const LABEL_RE = /\b(lp|liquidity|pool|vault|burn(?:ed)?|incinerator|bonding curve|binance|coinbase|okx|bybit|kraken|kucoin|bitget|gate\.?io|mexc|htx|crypto\.com|exchange|cex)\b/i;

export interface ClassifyInput {
  holders: Holder[];
  /** Pool state addresses CoinGecko lists for this token (so a pool account itself counts as a pool). */
  poolAddresses?: Set<string>;
  /** Owning program per holder address (null = account does not exist). Missing key = not checked. */
  owners?: Record<string, string | null>;
}

export function classifyHolders(i: ClassifyInput): { kept: Holder[]; excluded: ExcludedHolder[] } {
  const kept: Holder[] = [];
  const excluded: ExcludedHolder[] = [];
  for (const h of i.holders) {
    const owner = i.owners?.[h.address];
    let reason: string | null = null;
    if (KNOWN_SINKS[h.address]) reason = KNOWN_SINKS[h.address] as string;
    else if (i.poolAddresses?.has(h.address)) reason = "liquidity pool account (CoinGecko pools list)";
    else if (h.label && LABEL_RE.test(h.label)) reason = `labeled "${h.label}" by CoinGecko`;
    else if (owner && AMM_PROGRAMS[owner]) reason = `owned by ${AMM_PROGRAMS[owner]} program (pool/vault account)`;
    if (reason) excluded.push({ ...h, reason });
    else kept.push(h);
  }
  return { kept, excluded };
}
