import type { FetchLike, Sourced } from "../types.js";

export interface CoinGeckoClientOptions {
  apiKey: string | undefined;
  baseUrl?: string;
  keyType?: "pro" | "demo";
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
    this.baseUrl = (opts.baseUrl ?? "https://pro-api.coingecko.com/api/v3").replace(/\/$/, "");
    this.doFetch = opts.fetch ?? ((u, i) => fetch(u, i));
    this.sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.now = opts.now ?? (() => new Date());
    this.minIntervalMs = opts.minIntervalMs ?? 250;
    this.maxRetries = opts.maxRetries ?? 4;
  }

  /** Build the public (credential-free) URL for a request. */
  buildUrl(path: string, query?: Query): string {
    const u = new URL(this.baseUrl + path);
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
    if (!this.opts.apiKey) {
      throw new CoinGeckoError("COINGECKO_API_KEY is not set (see .env.example)", 401, path);
    }
    const url = this.buildUrl(path, query);
    const headerName = this.opts.keyType === "demo" ? "x-cg-demo-api-key" : "x-cg-pro-api-key";
    for (let attempt = 0; ; attempt++) {
      const wait = this.lastAt + this.minIntervalMs - Date.now();
      if (wait > 0) await this.sleep(wait);
      this.lastAt = Date.now();
      const res = await this.doFetch(url, {
        headers: { accept: "application/json", [headerName]: this.opts.apiKey },
      });
      if (res.ok) {
        const data = (await res.json()) as T;
        return { data, source: { kind: "coingecko", label: `CoinGecko ${endpoint}`, endpoint, url, fetchedAt: this.now().toISOString() } };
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
