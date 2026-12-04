import type { IncomingMessage, ServerResponse } from "node:http";
import type { AnalyzeResult } from "../../agent/analyze.js";
import type { ServerDeps } from "../server.js";
import type { Policy } from "../../policy/policy.js";

/**
 * Shared helpers handed to feature route modules (chat, discover, report...).
 * Each module exports `handle(ctx, req, res, url)` returning true when it served the request.
 */
export interface RouteCtx {
  deps: ServerDeps;
  policy: Policy;
  limits: { analyzePerMin: number; preparePerMin: number; maxInFlight: number; cacheTtlMs: number; maxAmountSol: number; maxScan?: number; dailyUpstreamCap?: number };
  /** Per-IP fixed-window rate limit (per minute). Throws HttpError(429). */
  limit(req: IncomingMessage, bucket: string, maxPerMin: number): void;
  /** Counts one request toward DAILY_UPSTREAM_CAP and the in-flight cap, then runs fn. */
  guarded<T>(fn: () => Promise<T>): Promise<T>;
  /** Count one upstream-hitting unit toward DAILY_UPSTREAM_CAP without the in-flight slot (throws 503 when used up). */
  countUpstream(): void;
  /** Cached policy analysis (existing /api/analyze path). */
  analyzeCached(mint: string, amountSol: number | undefined, withLlm: boolean): Promise<AnalyzeResult>;
  /** Public projection of an analysis (same JSON as /api/analyze). */
  project(a: AnalyzeResult): Record<string, unknown>;
  /** Parse a JSON object body (default cap 2048 bytes). */
  readJson(req: IncomingMessage, maxBytes?: number): Promise<Record<string, unknown>>;
  /** Send JSON (secrets scrubbed, CORS + no-store). */
  send(res: ServerResponse, status: number, body: unknown, extraHeaders?: Record<string, string>): void;
  /** Remove configured secrets from a string before it leaves the server. */
  scrub(s: string): string;
  /** Public origin (PUBLIC_BASE_URL or Host). */
  baseUrl(req: IncomingMessage): string;
  /** Client IP used for rate limiting. */
  clientIp(req: IncomingMessage): string;
  nowMs(): number;
  assetVersion: string;
}

export type FeatureRoute = (ctx: RouteCtx, req: IncomingMessage, res: ServerResponse, u: URL) => Promise<boolean>;
