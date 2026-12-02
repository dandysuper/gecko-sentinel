import type { FetchLike, Sourced } from "../types.js";

export interface CoinGeckoClientOptions {
  apiKey: string | undefined;
  baseUrl?: string;
  /**
   * "keyless" = CoinGecko's public GeckoTerminal API (https://api.geckoterminal.com/api/v2): no key,
   * onchain endpoints only (paths are mapped from /onchain/... ), ~30 calls/min. Used until a key exists.
   */
  keyType?: "pro" | "demo" | "keyless";
  fetch?: FetchLike;
  /** Minimum spacing between requests (ms). Default 250 (~4 rps, well under Analyst limits). */
  minIntervalMs?: number;
  maxRetries?: number;
  /** Injectable for tests. */
  sleep?: (ms: number) => Promise<void>;
  now?: () => Date;
}

export class CoinGeckoError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly url: string,
  ) {
    super(message);
    this.name = "CoinGeckoError";
  }
}

type Query = Record<string, string | number | boolean | undefined>;

/**
 * Thin REST client for the CoinGecko API.
 * - Pro auth via `x-cg-pro-api-key` header (demo: `x-cg-demo-api-key`). The key is never put in URLs,
 *   so source URLs recorded for citations are safe to publish.
 * - Serial request queue with min spacing, and retry with backoff on 429 / 5xx (honours Retry-After).
 */
/** Analyst/Pro-only onchain endpoints: not available on the keyless public API. */
const ANALYST_ONLY = /^\/onchain\/(pools\/megafilter|networks\/[^/]+\/tokens\/[^/]+\/(top_holders|top_traders|holders_chart|ohlcv\/))/;

export const KEYLESS_BASE_URL = "https://api.geckoterminal.com/api/v2";

export class CoinGeckoClient {
  private readonly baseUrl: string;
  private readonly doFetch: FetchLike;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => Date;
  private readonly minIntervalMs: number;
  private readonly maxRetries: number;
  private chain: Promise<unknown> = Promise.resolve();
  private lastAt = 0;

  constructor(private readonly opts: CoinGeckoClientOptions) {
    const keyless = opts.keyType === "keyless";
    this.baseUrl = (opts.baseUrl ?? (keyless ? KEYLESS_BASE_URL : "https://pro-api.coingecko.com/api/v3")).replace(/\/$/, "");
    this.doFetch = opts.fetch ?? ((u, i) => fetch(u, i));
    this.sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.now = opts.now ?? (() => new Date());
    this.minIntervalMs = opts.minIntervalMs ?? (keyless ? 2100 : 250);
    this.maxRetries = opts.maxRetries ?? 4;
  }

  get keyless(): boolean {
    return this.opts.keyType === "keyless";
  }

  /** Build the public (credential-free) URL for a request. */
  buildUrl(path: string, query?: Query): string {
    const mapped = this.keyless ? path.replace(/^\/onchain(?=\/)/, "") : path;
    const u = new URL(this.baseUrl + mapped);
    for (const [k, v] of Object.entries(query ?? {})) if (v !== undefined) u.searchParams.set(k, String(v));
    return u.toString();
  }

  /** `endpoint` is the path template (e.g. /coins/{id}/market_chart) kept for citations. */
  get<T>(path: string, query: Query = {}, endpoint = path): Promise<Sourced<T>> {
    const run = () => this.request<T>(path, query, endpoint);
    const p = this.chain.then(run, run);
    this.chain = p.catch(() => undefined);
    return p;
  }

  private async request<T>(path: string, query: Query, endpoint: string): Promise<Sourced<T>> {
    if (this.keyless) {
      if (!path.startsWith("/onchain/") || ANALYST_ONLY.test(path)) throw new CoinGeckoError(`${endpoint} needs a CoinGecko API key (keyless mode covers onchain endpoints only)`, 401, path);
    } else if (!this.opts.apiKey) {
      throw new CoinGeckoError("COINGECKO_API_KEY is not set (see .env.example)", 401, path);
    }
    const url = this.buildUrl(path, query);
    const headerName = this.opts.keyType === "demo" ? "x-cg-demo-api-key" : "x-cg-pro-api-key";
    const headers: Record<string, string> = { accept: "application/json" };
    if (!this.keyless && this.opts.apiKey) headers[headerName] = this.opts.apiKey;
    for (let attempt = 0; ; attempt++) {
      const wait = this.lastAt + this.minIntervalMs - Date.now();
      if (wait > 0) await this.sleep(wait);
      this.lastAt = Date.now();
      const res = await this.doFetch(url, {
        headers,
      });
      if (res.ok) {
        const data = (await res.json()) as T;
        const label = this.keyless ? `CoinGecko onchain (GeckoTerminal public API) ${endpoint}` : `CoinGecko ${endpoint}`;
        return { data, source: { kind: "coingecko", label, endpoint, url, fetchedAt: this.now().toISOString() } };
      }
      const retryable = res.status === 429 || res.status >= 500;
      if (!retryable || attempt >= this.maxRetries) {
        const body = await res.text().catch(() => "");
        throw new CoinGeckoError(`CoinGecko ${res.status} for ${endpoint}: ${body.slice(0, 200)}`, res.status, url);
      }
      const ra = Number(res.headers.get("retry-after"));
      const backoff = Number.isFinite(ra) && ra > 0 ? ra * 1000 : Math.min(8000, 500 * 2 ** attempt);
      await this.sleep(backoff);
    }
  }
}
