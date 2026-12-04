export interface TrustedToken {
  mint: string;
  symbol: string;
  name: string;
  category: "stablecoin" | "wrapped" | "lst" | "bluechip";
}

export const TRUSTED_NOTE = "well-known asset, policy not applied to issuer-controlled authorities";

/**
 * Well-known Solana assets whose issuer-controlled mint/freeze authorities (e.g. regulated
 * stablecoins or stake-pool LSTs) should not be treated like memecoin rug vectors.
 */
export const TRUSTED_TOKENS: readonly TrustedToken[] = [
  { mint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", symbol: "USDC", name: "USD Coin", category: "stablecoin" },
  { mint: "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB", symbol: "USDT", name: "Tether USD", category: "stablecoin" },
  { mint: "So11111111111111111111111111111111111111112", symbol: "wSOL", name: "Wrapped SOL", category: "wrapped" },
  { mint: "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN", symbol: "JUP", name: "Jupiter", category: "bluechip" },
  { mint: "J1toso1uCk3RLmjorhTtrVwY9HJ7X8V9yD9Mn9zVF8u", symbol: "JitoSOL", name: "Jito Staked SOL", category: "lst" },
  { mint: "mSoLzYCxHdYgdzU16g5QSh3i5K3z3KZK7ytfqcJm7So", symbol: "mSOL", name: "Marinade staked SOL", category: "lst" },
  { mint: "bSo13r4TkiE4KumL71LsHTYpL2euBYYk5n6L3n5ZDKH", symbol: "bSOL", name: "BlazeStake Staked SOL", category: "lst" },
  { mint: "HZ1JovNiVvGrGNiiYvEozEVgZ58xaU3RKwX8eACQBCt3", symbol: "PYTH", name: "Pyth Network", category: "bluechip" },
  { mint: "4k3Dyjzvzp8eMZWUXbBCjEvwSkkk59S5iCNLY3QrkX6R", symbol: "RAY", name: "Raydium", category: "bluechip" },
];

const BY_MINT = new Map<string, TrustedToken>(TRUSTED_TOKENS.map((t) => [t.mint, t]));

export function getTrustedToken(mint: string): TrustedToken | undefined {
  return BY_MINT.get(mint);
}

export function isTrustedMint(mint: string): boolean {
  return BY_MINT.has(mint);
}
