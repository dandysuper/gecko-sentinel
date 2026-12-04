import { discoverPools, type DiscoverKind, type DiscoverResponse } from "../../discover/discover.js";
import { HttpError } from "../http.js";
import type { FeatureRoute, RouteCtx } from "./types.js";

export const DISCOVER_RATE_LIMIT_PER_MIN = 4;
export const DISCOVER_CACHE_TTL_MS = 120_000;

interface CacheEntry {
  at: number;
  value: DiscoverResponse;
}

interface RouteCache {
  entries: Map<string, CacheEntry>;
  inFlight: Map<string, Promise<DiscoverResponse>>;
}

/** Per-server-instance cache so separate createApp() instances never cross-contaminate. */
const caches = new WeakMap<RouteCtx, RouteCache>();

function getCache(ctx: RouteCtx): RouteCache {
  let c = caches.get(ctx);
  if (!c) {
    c = { entries: new Map(), inFlight: new Map() };
    caches.set(ctx, c);
  }
  return c;
}

function parseKind(raw: string | null): DiscoverKind {
  if (raw === null || raw === "") return "trending";
  if (raw === "trending" || raw === "new") return raw;
  throw new HttpError(400, 'kind must be "trending" or "new"');
}

function parseScreen(raw: string | null): boolean {
  if (raw === null || raw === "" || raw === "1" || raw === "true") return true;
  if (raw === "0" || raw === "false") return false;
  throw new HttpError(400, 'screen must be "1" or "0"');
}

/**
 * GET /api/discover?kind=trending|new&screen=1
 * Serves CoinGecko/GeckoTerminal trending or new Solana pools with optional top-5 policy screening,
 * per-IP rate limiting, guarded upstream access, and a 120 s server-side response cache.
 */
export const handle: FeatureRoute = async (ctx, req, res, u) => {
  if (req.method !== "GET" || u.pathname !== "/api/discover") return false;

  ctx.limit(req, "discover", DISCOVER_RATE_LIMIT_PER_MIN);
  const kind = parseKind(u.searchParams.get("kind"));
  const screen = parseScreen(u.searchParams.get("screen"));

  const cache = getCache(ctx);
  const key = `${kind}|${screen ? "1" : "0"}`;
  const hit = cache.entries.get(key);
  if (hit && ctx.nowMs() - hit.at < DISCOVER_CACHE_TTL_MS) {
    ctx.send(res, 200, hit.value);
    return true;
  }

  let pending = cache.inFlight.get(key);
  if (!pending) {
    pending = discoverPools(
      {
        cg: ctx.deps.cg,
        analyze: screen ? (mint) => ctx.analyzeCached(mint, undefined, false) : undefined,
        guardUpstream: (fn) => ctx.guarded(fn),
        now: () => new Date(ctx.nowMs()),
      },
      { kind, screen },
    )
      .then((value) => {
        cache.entries.set(key, { at: ctx.nowMs(), value });
        return value;
      })
      .finally(() => {
        cache.inFlight.delete(key);
      });
    cache.inFlight.set(key, pending);
  }

  const data = await pending;
  ctx.send(res, 200, data);
  return true;
};
