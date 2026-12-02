/** Where a figure came from. API keys are NEVER part of `url`. */
export interface Source {
  id: string; // S1, S2...
  kind: "coingecko" | "solana-rpc" | "policy" | "jupiter";
  /** Human label, e.g. "CoinGecko Onchain: token pools". */
  label: string;
  /** Endpoint path template or RPC method, e.g. /onchain/networks/solana/tokens/{address}/pools */
  endpoint: string;
  /** Fully-resolved URL without credentials (or RPC method + address for RPC). */
  url: string;
  fetchedAt: string; // ISO
}

/** A value plus the source it was fetched from. */
export interface Sourced<T> {
  data: T;
  source: Omit<Source, "id">;
}

/** One traceable number/claim in the memo. */
export interface Fact {
  id: string; // F1, F2...
  label: string;
  value: string | number | boolean | null;
  /** Pre-formatted, human-readable value, e.g. "$1.23M". */
  display: string;
  sourceId: string;
  /** JSON path inside the source response where the value was read. */
  path?: string;
  /** Figure covers an unfinished period (e.g. today's OHLCV candle): never compare it with full-period figures. */
  partial?: boolean;
}

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;
