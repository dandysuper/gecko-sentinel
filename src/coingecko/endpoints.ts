import { CoinGeckoClient } from "./client.js";
import type { Sourced } from "../types.js";

export const SOLANA = "solana"; // CoinGecko onchain network id AND asset-platform id for Solana

/* ---- response types (only the fields we read) ---- */
export interface SearchResponse {
  coins: { id: string; name: string; symbol: string; market_cap_rank: number | null }[];
}
export interface CoinDetail {
  id: string;
  symbol: string;
  name: string;
  categories: string[];
  platforms: Record<string, string>;
  market_data?: {
    current_price?: { usd?: number };
    market_cap?: { usd?: number };
    total_volume?: { usd?: number };
    price_change_percentage_24h?: number;
    price_change_percentage_7d?: number;
    price_change_percentage_30d?: number;
    ath?: { usd?: number };
    ath_change_percentage?: { usd?: number };
  };
}
export interface MarketChart {
  prices: [number, number][];
  total_volumes: [number, number][];
}
export interface CoinCategory {
  id: string;
  name: string;
  market_cap: number | null;
  market_cap_change_24h: number | null;
}
export interface MarketCoin {
  id: string;
  symbol: string;
  name: string;
  current_price: number | null;
  market_cap: number | null;
  total_volume: number | null;
  price_change_percentage_24h: number | null;
}
export interface OnchainToken {
  data: {
    attributes: {
      address: string;
      name: string;
      symbol: string;
      decimals: number;
      coingecko_coin_id: string | null;
      price_usd: string | null;
      fdv_usd: string | null;
      market_cap_usd: string | null;
      total_reserve_in_usd: string | null;
      volume_usd: { h24?: string };
    };
  };
}
export interface OnchainPool {
  id: string;
  attributes: {
    name: string;
    address: string;
    pool_created_at: string | null;
    reserve_in_usd: string | null;
    fdv_usd?: string | null;
    base_token_price_usd?: string | null;
    volume_usd: { h24?: string; h1?: string };
    price_change_percentage: { h1?: string; h24?: string };
    transactions: { h24?: { buys: number; sells: number; buyers?: number; sellers?: number } };
  };
  relationships?: {
    dex?: { data?: { id: string } };
    base_token?: { data?: { id: string } };
  };
}
export interface OnchainPools {
  data: OnchainPool[];
  included?: { id: string; type: string; attributes: { address: string; name: string; symbol: string; gt_score?: number | null; price_usd?: string | null } }[];
}
export interface OnchainTokenInfo {
  data: {
    attributes: {
      name: string;
      symbol: string;
      gt_score: number | null;
      categories?: string[];
      holders?: {
        count: number | null;
        distribution_percentage?: { top_10?: string; [k: string]: string | undefined };
        last_updated?: string;
      };
      mint_authority?: string | null; // "yes" | "no" | "unknown"
      freeze_authority?: string | null;
      is_honeypot?: string | null;
      websites?: string[];
      twitter_handle?: string | null;
    };
  };
}
export interface HoldersChart {
  data: { attributes: { token_holders_list: [string, number][] } };
}
export interface TopTraders {
  data: {
    attributes: {
      traders: {
        address: string;
        realized_pnl_usd: string | null;
        unrealized_pnl_usd: string | null;
        token_balance: string | null;
        total_buy_usd: string | null;
        total_sell_usd: string | null;
        total_buy_count: number | null;
        total_sell_count: number | null;
      }[];
    };
  };
}
export interface TokenOhlcv {
  data: { attributes: { ohlcv_list: [number, number, number, number, number, number][] } };
}
export interface TopHolders {
  data: {
    attributes: {
      last_updated_at?: string;
      holders: { rank: number; address: string; label: string | null; percentage: string; value: string | null }[];
    };
  };
}

/** Typed wrappers. Each returns the data together with the exact source URL for citations. */
export class CoinGeckoApi {
  constructor(readonly client: CoinGeckoClient) {}

  search(query: string): Promise<Sourced<SearchResponse>> {
    return this.client.get("/search", { query });
  }

  coin(id: string): Promise<Sourced<CoinDetail>> {
    return this.client.get(
      `/coins/${encodeURIComponent(id)}`,
      { localization: false, tickers: false, community_data: false, developer_data: false },
      "/coins/{id}",
    );
  }

  marketChart(id: string, days: number): Promise<Sourced<MarketChart>> {
    return this.client.get(
      `/coins/${encodeURIComponent(id)}/market_chart`,
      { vs_currency: "usd", days, interval: "daily" },
      "/coins/{id}/market_chart",
    );
  }

  categories(): Promise<Sourced<CoinCategory[]>> {
    return this.client.get("/coins/categories", { order: "market_cap_desc" });
  }

  marketsByCategory(categoryId: string, perPage = 6): Promise<Sourced<MarketCoin[]>> {
    return this.client.get("/coins/markets", {
      vs_currency: "usd",
      category: categoryId,
      order: "market_cap_desc",
      per_page: perPage,
      page: 1,
    });
  }

  onchainToken(mint: string): Promise<Sourced<OnchainToken>> {
    return this.client.get(
      `/onchain/networks/${SOLANA}/tokens/${mint}`,
      {},
      "/onchain/networks/{network}/tokens/{address}",
    );
  }

  onchainTokenInfo(mint: string): Promise<Sourced<OnchainTokenInfo>> {
    return this.client.get(
      `/onchain/networks/${SOLANA}/tokens/${mint}/info`,
      {},
      "/onchain/networks/{network}/tokens/{address}/info",
    );
  }

  onchainPools(mint: string): Promise<Sourced<OnchainPools>> {
    return this.client.get(
      `/onchain/networks/${SOLANA}/tokens/${mint}/pools`,
      { sort: "h24_volume_usd_liquidity_desc" },
      "/onchain/networks/{network}/tokens/{token_address}/pools",
    );
  }

  onchainTopHolders(mint: string, holders = 10): Promise<Sourced<TopHolders>> {
    return this.client.get(
      `/onchain/networks/${SOLANA}/tokens/${mint}/top_holders`,
      { holders },
      "/onchain/networks/{network}/tokens/{address}/top_holders",
    );
  }

  onchainMultiTokens(addresses: string[]): Promise<Sourced<{ data: OnchainToken["data"][] }>> {
    return this.client.get(`/onchain/networks/${SOLANA}/tokens/multi/${addresses.join(",")}`, {}, "/onchain/networks/{network}/tokens/multi/{addresses}");
  }

  /** Onchain simple price: USD price per token address (comma-separated list). */
  onchainSimplePrice(addresses: string[]): Promise<Sourced<{ data: { attributes: { token_prices: Record<string, string | null> } } }>> {
    return this.client.get(
      `/onchain/simple/networks/${SOLANA}/token_price/${addresses.join(",")}`,
      {},
      "/onchain/simple/networks/{network}/token_price/{addresses}",
    );
  }

  /** Analyst: holder-count history (days = 7 | 30 | max). */
  onchainHoldersChart(mint: string, days: "7" | "30" | "max" = "7"): Promise<Sourced<HoldersChart>> {
    return this.client.get(
      `/onchain/networks/${SOLANA}/tokens/${mint}/holders_chart`,
      { days },
      "/onchain/networks/{network}/tokens/{token_address}/holders_chart",
    );
  }

  /** Analyst: most profitable traders of a token (realized PnL, buys/sells). */
  onchainTopTraders(mint: string, traders = 10): Promise<Sourced<TopTraders>> {
    return this.client.get(
      `/onchain/networks/${SOLANA}/tokens/${mint}/top_traders`,
      { traders }, // default sort is realized_pnl_usd_desc; passing it explicitly returns HTTP 500 (observed Dec 2 2026)
      "/onchain/networks/{network_id}/tokens/{token_address}/top_traders",
    );
  }

  /** Analyst: token-level OHLCV (aggregated across the token's pools), newest candle first. */
  onchainTokenOhlcv(mint: string, timeframe: "day" | "hour" = "day", limit = 30): Promise<Sourced<TokenOhlcv>> {
    return this.client.get(
      `/onchain/networks/${SOLANA}/tokens/${mint}/ohlcv/${timeframe}`,
      { limit },
      "/onchain/networks/{network}/tokens/{token_address}/ohlcv/{timeframe}",
    );
  }

  /** Analyst: pool megafilter (age, liquidity, holders, top-10 %, GT/honeypot checks...) for vetted discovery. */
  onchainMegafilter(params: Record<string, string | number | boolean | undefined>): Promise<Sourced<OnchainPools>> {
    return this.client.get(
      "/onchain/pools/megafilter",
      { networks: SOLANA, include: "base_token", ...params },
      "/onchain/pools/megafilter",
    );
  }

  onchainNewPools(): Promise<Sourced<OnchainPools>> {
    return this.client.get(
      `/onchain/networks/${SOLANA}/new_pools`,
      { include: "base_token" },
      "/onchain/networks/{network}/new_pools",
    );
  }

  onchainTrendingPools(): Promise<Sourced<OnchainPools>> {
    return this.client.get(
      `/onchain/networks/${SOLANA}/trending_pools`,
      { include: "base_token" },
      "/onchain/networks/{network}/trending_pools",
    );
  }
}
