/** Hand-written fixtures shaped like the CoinGecko Pro API responses (see docs.coingecko.com). */
export const MINT = "8J69rbLTzWWgUJziFY8jeu5tDwEPBwUz4pKBMr5rpump";
export const COIN_ID = "wojak-4";

export const fixtures: Record<string, unknown> = {
  [`/onchain/networks/solana/tokens/${MINT}`]: {
    data: { attributes: { address: MINT, name: "Wojak", symbol: "WOJAK", decimals: 6, coingecko_coin_id: COIN_ID, price_usd: "0.002108", fdv_usd: "2107721.35", market_cap_usd: "2107721.35", total_reserve_in_usd: "324836.69", volume_usd: { h24: "235212.15" } } },
  },
  [`/onchain/networks/solana/tokens/${MINT}/pools`]: {
    data: [
      { id: "solana_P1", attributes: { name: "WOJAK / SOL", address: "P1", pool_created_at: "2025-11-03T20:41:29Z", reserve_in_usd: "189262.5", volume_usd: { h24: "150000" }, price_change_percentage: { h24: "4.2" }, transactions: { h24: { buys: 210, sells: 180 } } }, relationships: { dex: { data: { id: "raydium" } } } },
      { id: "solana_P2", attributes: { name: "WOJAK / USDC", address: "P2", pool_created_at: "2025-11-04T20:41:29Z", reserve_in_usd: "20000", volume_usd: { h24: "5000" }, price_change_percentage: { h24: "4.0" }, transactions: { h24: { buys: 10, sells: 12 } } }, relationships: { dex: { data: { id: "orca" } } } },
    ],
  },
  [`/onchain/networks/solana/tokens/${MINT}/top_holders`]: {
    data: { attributes: { holders: [
      { rank: 1, address: "H1", label: null, percentage: "31.0", value: "100" },
      { rank: 2, address: "H2", label: null, percentage: "8.75", value: "50" },
      { rank: 3, address: "H3", label: null, percentage: "5.0", value: "40" },
    ] } },
  },
  [`/onchain/networks/solana/tokens/${MINT}/info`]: {
    data: { attributes: { name: "Wojak", symbol: "WOJAK", gt_score: 72.7, categories: ["Pump Fun"], holders: { count: 19901 }, mint_authority: "no", freeze_authority: "no", is_honeypot: "unknown" } },
  },
  // TEST FIXTURES (hand-written, not live data) for the Analyst-only endpoints.
  [`/onchain/networks/solana/tokens/${MINT}/holders_chart`]: {
    data: { attributes: { token_holders_list: [["2026-11-25T00:00:00Z", 20000], ["2026-11-28T00:00:00Z", 19950], ["2026-12-01T00:00:00Z", 19901]] } },
  },
  [`/onchain/networks/solana/tokens/${MINT}/top_traders`]: {
    data: { attributes: { traders: [
      { address: "T1", realized_pnl_usd: "50000", unrealized_pnl_usd: null, token_balance: null, total_buy_usd: "10000", total_sell_usd: "60000", total_buy_count: 5, total_sell_count: 9 },
      { address: "T2", realized_pnl_usd: "20000", unrealized_pnl_usd: null, token_balance: null, total_buy_usd: "30000", total_sell_usd: "50000", total_buy_count: 7, total_sell_count: 3 },
      { address: "T3", realized_pnl_usd: "1000", unrealized_pnl_usd: null, token_balance: null, total_buy_usd: "9000", total_sell_usd: "10000", total_buy_count: 2, total_sell_count: 2 },
    ] } },
  },
  [`/onchain/networks/solana/tokens/${MINT}/ohlcv/day`]: {
    data: { attributes: { ohlcv_list: [
      [1796169600, 0.0021, 0.0022, 0.0020, 0.002108, 1000],
      [1796083200, 0.0030, 0.0031, 0.0008, 0.0021, 2000],
      [1795996800, 0.0010, 0.0032, 0.0010, 0.0030, 3000],
      [1795910400, 0.0010, 0.0011, 0.0009, 0.0010, 4000],
    ] } },
  },
  "/onchain/pools/megafilter": {
    data: [{ id: "solana_V1", attributes: { name: "VETTED / SOL", address: "V1", pool_created_at: "2026-12-01T23:00:00Z", reserve_in_usd: "50000", volume_usd: { h24: "9000" }, price_change_percentage: { h24: "12" }, transactions: { h24: { buys: 40, sells: 30 } } }, relationships: { base_token: { data: { id: "solana_" + "8J69rbLTzWWgUJziFY8jeu5tDwEPBwUz4pKBMr5rpump" } }, dex: { data: { id: "raydium" } } } }],
  },
  [`/coins/${COIN_ID}/market_chart`]: {
    prices: [[1, 0.0015], [2, 0.0018], [3, 0.002108]],
    total_volumes: [[1, 100000], [2, 200000], [3, 300000]],
  },
  [`/coins/${COIN_ID}`]: { id: COIN_ID, symbol: "wojak", name: "Wojak", categories: ["Pump Fun", "Meme"], platforms: { solana: MINT } },
  "/coins/categories": [
    { id: "pump-fun", name: "Pump Fun", market_cap: 900000000, market_cap_change_24h: 1.1 },
    { id: "meme-token", name: "Meme", market_cap: 90000000000, market_cap_change_24h: 0.4 },
  ],
  "/coins/markets": [
    { id: COIN_ID, symbol: "wojak", name: "Wojak", current_price: 0.002, market_cap: 2107721, total_volume: 1, price_change_percentage_24h: 1 },
    { id: "fartcoin", symbol: "fartcoin", name: "Fartcoin", current_price: 0.4, market_cap: 400000000, total_volume: 1, price_change_percentage_24h: 1 },
  ],
  "/search": { coins: [{ id: COIN_ID, name: "Wojak", symbol: "WOJAK", market_cap_rank: null }] },
  "/onchain/networks/solana/new_pools": {
    data: [
      { id: "solana_N1", attributes: { name: "NEWA / SOL", address: "N1", pool_created_at: "2026-12-02T01:00:00Z", reserve_in_usd: "52000", volume_usd: { h24: "18000" }, price_change_percentage: { h24: "12.5" }, transactions: { h24: { buys: 5, sells: 2 } } }, relationships: { base_token: { data: { id: "solana_" + MINT } }, dex: { data: { id: "raydium" } } } },
      { id: "solana_N2", attributes: { name: "DUST / SOL", address: "N2", pool_created_at: "2026-12-02T02:00:00Z", reserve_in_usd: "300", volume_usd: { h24: "10" }, price_change_percentage: { h24: "0" }, transactions: { h24: { buys: 1, sells: 0 } } }, relationships: { base_token: { data: { id: "solana_x" } } } },
    ],
    included: [
      { id: "solana_" + MINT, type: "token", attributes: { address: MINT, name: "Wojak", symbol: "WOJAK", gt_score: 72.7, price_usd: "0.002108" } },
    ],
  },
  "/onchain/networks/solana/trending_pools": {
    data: [
      { id: "solana_TR1", attributes: { name: "WOJAK / SOL", address: "TR1", pool_created_at: "2025-11-03T20:41:29Z", reserve_in_usd: "189262.5", base_token_price_usd: "0.002108", volume_usd: { h24: "150000" }, price_change_percentage: { h24: "14.2" }, transactions: { h24: { buys: 310, sells: 220 } } }, relationships: { base_token: { data: { id: "solana_" + MINT } }, dex: { data: { id: "raydium" } } } },
    ],
    included: [
      { id: "solana_" + MINT, type: "token", attributes: { address: MINT, name: "Wojak", symbol: "WOJAK", gt_score: 72.7, price_usd: "0.002108" } },
    ],
  },
};

/** Mock fetch that routes by URL pathname (the /api/v3 prefix is stripped). */
export function mockFetch(overrides: Record<string, unknown> = {}, calls: { url: string; headers: Record<string, string> }[] = []) {
  const table = { ...fixtures, ...overrides };
  return async (input: string, init?: RequestInit): Promise<Response> => {
    const u = new URL(input);
    calls.push({ url: input, headers: (init?.headers ?? {}) as Record<string, string> });
    const path = u.pathname.replace(/^\/api\/v3/, "");
    const body = table[path];
    if (body === undefined) return new Response(`no fixture for ${path}`, { status: 404 });
    return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  };
}

/** Stub of the RPC surface used by SolanaClient. */
/** `undefined` omits the field from the stubbed RPC response (simulates a malformed/missing authority). */
export function stubRpc(opts: { mintAuthority: string | null | undefined; freezeAuthority: string | null | undefined; owners?: Record<string, string | null> }) {
  const info: Record<string, unknown> = { isInitialized: true, decimals: 6, supply: "999846202569505" };
  if (opts.mintAuthority !== undefined) info.mintAuthority = opts.mintAuthority;
  if (opts.freezeAuthority !== undefined) info.freezeAuthority = opts.freezeAuthority;
  return {
    /** TEST FIXTURE: every holder wallet is a plain System-owned wallet unless a test overrides `owners`. */
    async getMultipleAccountsInfo(pks: { toBase58(): string }[]) {
      return pks.map((p) => ((opts as { owners?: Record<string, string | null> }).owners?.[p.toBase58()] === undefined ? { owner: { toBase58: () => "11111111111111111111111111111111" } } : (opts as { owners?: Record<string, string | null> }).owners![p.toBase58()] === null ? null : { owner: { toBase58: () => (opts as { owners: Record<string, string> }).owners[p.toBase58()]! } }));
    },
    async getParsedAccountInfo() {
      return {
        value: {
          owner: { toBase58: () => "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA" },
          data: { parsed: { type: "mint", info } },
        },
      };
    },
  } as never;
}

export const walletMetadata = { data: [{ attributes: { address: MINT, name: "Fixture token", symbol: "FIX" } }] };
