import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { timingSafeEqual } from "node:crypto";
import { walletInventory, scanInventory } from "../wallet/scan.js";
import { analyzeToken, type AnalyzeResult } from "../agent/analyze.js";
import { prepareExitSwap } from "../swap/exit.js";
import { prepareSwap, type SwapRpc } from "../swap/prepare.js";
import { assessNeed, formatLamportsAsSol, suggestedMaxSol } from "../swap/funds.js";
import { deriveAta } from "../swap/verify.js";
import { isSolanaAddress, type SolanaClient } from "../solana/client.js";
import type { CoinGeckoApi } from "../coingecko/endpoints.js";
import { WSOL_MINT, type JupiterClient } from "../jupiter/client.js";
import type { LlmProvider } from "../llm/client.js";
import { DEFAULT_POLICY, type Policy } from "../policy/policy.js";
import { TRUSTED_NOTE } from "../policy/trusted.js";
import { HttpError } from "./http.js";
import { FEATURE_ROUTES } from "./routes/index.js";
import type { RouteCtx } from "./routes/types.js";
export { HttpError };

export interface ServerDeps {
  cg: CoinGeckoApi;
  sol: SolanaClient;
  jupiter: JupiterClient;
  rpc: SwapRpc;
  /** Fetch used for the Jupiter swap-build call (injectable for tests). */
  fetch?: import("../types.js").FetchLike;
  jupiterBaseUrl?: string;
  llm?: LlmProvider | null;
  policy?: Policy;
  now?: () => Date;
  /** Absolute public origin used in Action icon/href URLs (e.g. https://apeguard.example). Falls back to the Host header. */
  publicBaseUrl?: string;
  /** Strings that must never appear in a response (API keys). */
  secrets?: string[];
  /** Honour cf-connecting-ip / x-forwarded-for for rate limiting (only behind a trusted proxy). */
  trustProxy?: boolean;
  /** Also honour cf-connecting-ip. Only enable when the origin is reachable exclusively through Cloudflare (it is spoofable otherwise). */
  trustCloudflare?: boolean;
  /** Shared secret set by our Cloudflare Worker: when a request carries it (x-apeguard-edge-secret), x-apeguard-client-ip is trusted as the client IP. */
  edgeSecret?: string;
  publicDir?: string;
  /** Query-string cache-buster baked into HTML/CSS asset URLs. */
  assetVersion?: string;
  limits?: { analyzePerMin: number; preparePerMin: number; maxInFlight: number; cacheTtlMs: number; maxAmountSol: number; maxScan?: number; dailyUpstreamCap?: number };
}

const DEFAULT_LIMITS = { analyzePerMin: 10, preparePerMin: 4, maxInFlight: 4, cacheTtlMs: 30_000, maxAmountSol: 1, dailyUpstreamCap: 0 };

/** Solana mainnet CAIP-2 id, advertised to Blink clients. */
export const SOLANA_MAINNET_CAIP2 = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp";
export const ACTION_VERSION = "2.4";

const CORS: Record<string, string> = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, OPTIONS",
  "access-control-allow-headers": "Content-Type, Authorization, Content-Encoding, Accept-Encoding, X-Accept-Action-Version, X-Accept-Blockchain-Ids",
  "access-control-expose-headers": "X-Action-Version, X-Blockchain-Ids",
  "x-action-version": ACTION_VERSION,
  "x-blockchain-ids": SOLANA_MAINNET_CAIP2,
};

/** Strict CSP for the main UI (no inline script/style). */
const CSP_PAGE = "default-src 'self'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'";
/**
 * /blink hosts the official @dialectlabs/blinks React renderer (self-bundled).
 * The SDK spinner injects a <style> tag and an inline SVG style, so style-src
 * allows 'unsafe-inline' on this page only. Scripts stay 'self'. confirmTransaction
 * polls the public Solana RPC (never a secret RPC URL).
 */
const CSP_BLINK = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src 'self' data:; connect-src 'self' https://api.mainnet-beta.solana.com wss://api.mainnet-beta.solana.com; frame-ancestors 'none'; base-uri 'self'";

const STATIC: Record<string, [string, string, string?]> = {
  "/": ["index.html", "text/html; charset=utf-8"],
  "/index.html": ["index.html", "text/html; charset=utf-8"],
  "/blink": ["blink.html", "text/html; charset=utf-8"],
  "/blink.html": ["blink.html", "text/html; charset=utf-8"],
  "/app.js": ["app.js", "text/javascript; charset=utf-8"],
  "/theme.js": ["theme.js", "text/javascript; charset=utf-8"],
  "/nav.js": ["nav.js", "text/javascript; charset=utf-8"],
  "/blink.js": ["blink.js", "text/javascript; charset=utf-8"],
  "/style.css": ["style.css", "text/css; charset=utf-8"],
  "/blink.css": ["blink.css", "text/css; charset=utf-8"],
  "/chat.js": ["chat.js", "text/javascript; charset=utf-8"],
  "/chat.css": ["chat.css", "text/css; charset=utf-8"],
  "/discover.js": ["discover.js", "text/javascript; charset=utf-8"],
  "/discover.css": ["discover.css", "text/css; charset=utf-8"],
  "/watchlist.js": ["watchlist.js", "text/javascript; charset=utf-8"],
  "/watchlist.css": ["watchlist.css", "text/css; charset=utf-8"],
  "/portfolio.js": ["portfolio.js", "text/javascript; charset=utf-8"],
  "/portfolio.css": ["portfolio.css", "text/css; charset=utf-8"],
  "/touches.css": ["touches.css", "text/css; charset=utf-8"],
  "/report": ["report.html", "text/html; charset=utf-8"],
  "/report.html": ["report.html", "text/html; charset=utf-8"],
  "/report.js": ["report.js", "text/javascript; charset=utf-8"],
  "/report.css": ["report.css", "text/css; charset=utf-8"],
  "/icon.png": ["icon.png", "image/png"],
  "/icon-512.png": ["icon-512.png", "image/png"],
  "/favicon-32.png": ["favicon-32.png", "image/png"],
  "/favicon.ico": ["favicon.ico", "image/x-icon"],
  "/apple-touch-icon.png": ["apple-touch-icon.png", "image/png"],
  "/logo.png": ["logo.png", "image/png"],
  "/logo.webp": ["logo.webp", "image/webp"],
  "/og.png": ["og.png", "image/png"],
  "/og.webp": ["og.webp", "image/webp"],
  "/fonts/inter.woff2": ["fonts/inter.woff2", "font/woff2", "public, max-age=31536000, immutable"],
  "/fonts/display.woff2": ["fonts/display.woff2", "font/woff2", "public, max-age=31536000, immutable"],
};
/** web3.js browser build, served locally so the page needs no CDN or bundler. */
const WEB3_IIFE = resolve(dirname(fileURLToPath(import.meta.url)), "../../node_modules/@solana/web3.js/lib/index.iife.min.js");


/** Parse a decimal SOL amount: (0, max], at most 9 decimals. */
export function parseAmountSol(raw: string | null | undefined, max: number, fallback?: number): number {
  if (raw === null || raw === undefined || raw === "") {
    if (fallback !== undefined) return fallback;
    throw new HttpError(400, "amountSol is required");
  }
  if (!/^\d{1,3}(\.\d{1,9})?$/.test(raw)) throw new HttpError(400, "amountSol must be a decimal number with at most 9 decimals");
  const n = Number(raw);
  if (!(n > 0) || n > max) throw new HttpError(400, `amountSol must be > 0 and <= ${max}`);
  return n;
}

export function createApp(deps: ServerDeps): (req: IncomingMessage, res: ServerResponse) => void {
  const limits = { ...DEFAULT_LIMITS, ...(deps.limits ?? {}) };
  const policy = deps.policy ?? DEFAULT_POLICY;
  const publicDir = deps.publicDir ?? resolve(dirname(fileURLToPath(import.meta.url)), "../../public");
  const hits = new Map<string, { n: number; reset: number }>();
  const cache = new Map<string, { at: number; value: AnalyzeResult }>();
  let inFlight = 0;
  const nowMs = () => (deps.now?.() ?? new Date()).getTime();

  const scrub = (s: string) => (deps.secrets ?? []).filter(Boolean).reduce((acc, k) => acc.split(k).join("***"), s);

  function clientIp(req: IncomingMessage): string {
    if (deps.edgeSecret) {
      const given = req.headers["x-apeguard-edge-secret"];
      const ip = req.headers["x-apeguard-client-ip"];
      if (typeof given === "string" && typeof ip === "string" && ip.length < 64) {
        const a = Buffer.from(given), b = Buffer.from(deps.edgeSecret);
        if (a.length === b.length && timingSafeEqual(a, b)) return ip;
      }
    }
    if (deps.trustProxy) {
      const cf = req.headers["cf-connecting-ip"];
      if (deps.trustCloudflare && typeof cf === "string") return cf;
      const xff = req.headers["x-forwarded-for"];
      if (typeof xff === "string") return xff.split(",").pop()!.trim();
    }
    return req.socket.remoteAddress ?? "unknown";
  }

  function limit(req: IncomingMessage, bucket: string, max: number) {
    const key = `${bucket}:${clientIp(req)}`;
    const t = nowMs();
    const h = hits.get(key);
    if (!h || h.reset < t) hits.set(key, { n: 1, reset: t + 60_000 });
    else if (++h.n > max) throw new HttpError(429, "Too many requests, slow down.", { retryAfterSec: Math.ceil((h.reset - t) / 1000) });
    if (hits.size > 5000) for (const [k, v] of hits) if (v.reset < t) hits.delete(k);
  }

  // Global (all clients) cap on upstream-hitting requests per UTC day; protects the CoinGecko quota. 0 = off.
  let dayKey = "";
  let dayCount = 0;
  function dailyCap() {
    const cap = limits.dailyUpstreamCap ?? 0;
    if (!cap) return;
    const d = new Date(nowMs()).toISOString().slice(0, 10);
    if (d !== dayKey) {
      dayKey = d;
      dayCount = 0;
    }
    if (++dayCount > cap) throw new HttpError(503, "Daily request budget for this public demo is used up; try again after 00:00 UTC.");
  }

  async function guarded<T>(fn: () => Promise<T>): Promise<T> {
    dailyCap();
    if (inFlight >= limits.maxInFlight) throw new HttpError(503, "Server busy, retry shortly.");
    inFlight++;
    try {
      return await fn();
    } finally {
      inFlight--;
    }
  }

  async function analyzeCached(mint: string, amountSol: number | undefined, withLlm: boolean): Promise<AnalyzeResult> {
    const key = `${mint}|${amountSol ?? ""}|${withLlm ? "llm" : ""}`;
    const hit = cache.get(key);
    if (hit && nowMs() - hit.at < limits.cacheTtlMs) return hit.value;
    const value = await guarded(() =>
      analyzeToken({ cg: deps.cg, sol: deps.sol, llm: withLlm ? deps.llm : null, jupiter: amountSol !== undefined ? deps.jupiter : undefined, amountSol, policy, now: deps.now }, mint),
    );
    cache.set(key, { at: nowMs(), value });
    if (cache.size > 100) cache.delete(cache.keys().next().value as string);
    return value;
  }

  const baseUrl = (req: IncomingMessage): string => {
    if (deps.publicBaseUrl) return deps.publicBaseUrl.replace(/\/$/, "");
    const proto = deps.trustProxy && typeof req.headers["x-forwarded-proto"] === "string" ? req.headers["x-forwarded-proto"] : "http";
    return `${proto}://${req.headers.host ?? "localhost"}`;
  };

  /** Public projection of an analysis: no internals, only cited facts and credential-free source URLs. */
  function project(a: AnalyzeResult) {
    return {
      mint: a.mint,
      name: a.name ?? null,
      symbol: a.symbol ?? null,
      trusted: Boolean(a.trusted),
      trustedNote: a.trusted ? TRUSTED_NOTE : null,
      verdict: a.policy.verdict,
      rules: a.policy.rules,
      flags: a.flags,
      facts: a.ledger.facts.map((f) => ({ id: f.id, label: f.label, display: f.display, sourceId: f.sourceId, path: f.path ?? null, partial: Boolean(f.partial) })),
      sources: a.ledger.sources.map((s) => ({ id: s.id, kind: s.kind, label: s.label, endpoint: s.endpoint, url: s.url, fetchedAt: s.fetchedAt })),
      narrative: a.narrative ?? null,
      dataGaps: a.errors,
      memo: a.memo,
      attribution: "Market data: CoinGecko API and GeckoTerminal (onchain). Chain data: Solana RPC. Quotes: Jupiter. Not financial advice.",
    };
  }

  async function readJson(req: IncomingMessage, maxBytes = 2048): Promise<Record<string, unknown>> {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const c of req) {
      size += (c as Buffer).length;
      if (size > maxBytes) throw new HttpError(413, "Body too large");
      chunks.push(c as Buffer);
    }
    try {
      const j = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
      if (j === null || typeof j !== "object" || Array.isArray(j)) throw new Error();
      return j as Record<string, unknown>;
    } catch {
      throw new HttpError(400, "Body must be a JSON object");
    }
  }

  function send(res: ServerResponse, status: number, body: unknown, extraHeaders: Record<string, string> = {}) {
    const text = scrub(JSON.stringify(body));
    res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...CORS, ...extraHeaders });
    res.end(text);
  }

  const mintParam = (u: URL) => {
    const mint = u.searchParams.get("mint") ?? "";
    if (!isSolanaAddress(mint)) throw new HttpError(400, "mint must be a valid Solana address");
    return mint;
  };

  async function prepare(req: IncomingMessage, mint: string, amountSol: number, wallet: string) {
    if (!isSolanaAddress(wallet)) throw new HttpError(400, "account must be a valid Solana public key");
    return guarded(() => prepareSwap({ wallet, mint, amountSol }, { cg: deps.cg, sol: deps.sol, jupiter: deps.jupiter, rpc: deps.rpc, fetch: deps.fetch, jupiterBaseUrl: deps.jupiterBaseUrl, policy, now: deps.now }));
  }

  const refusalMessage = (reasons: string[], a?: AnalyzeResult) => {
    const head = reasons[0] ?? "refused";
    // Funds / simulation explanations are already complete sentences; keep them intact for Blinks.
    if (/^Not enough SOL|^Simulation failed|^This wallet has no SOL|^could not read the wallet's SOL balance/.test(head)) {
      return head;
    }
    const cites = (a?.policy.rules ?? []).filter((r) => r.status !== "pass" && r.status !== "pending" && r.status !== "info").flatMap((r) => r.factIds.map((i) => `[${i}]`));
    return `ApeGuard refused: ${reasons.slice(0, 4).join("; ")}${cites.length ? ` Evidence: ${[...new Set(cites)].join(" ")}` : ""}`;
  };

  const routeCtx: RouteCtx = {
    deps, policy, limits, limit, guarded, countUpstream: dailyCap, analyzeCached,
    project: (a) => project(a) as unknown as Record<string, unknown>,
    readJson, send, scrub, baseUrl, clientIp, nowMs,
    assetVersion: deps.assetVersion ?? process.env.ASSET_VERSION ?? "dev",
  };

  async function route(req: IncomingMessage, res: ServerResponse, u: URL) {
    const method = req.method ?? "GET";
    if (method === "OPTIONS") {
      res.writeHead(204, CORS);
      return void res.end();
    }
    if ((method === "GET" || method === "HEAD") && u.pathname === "/vendor/web3.js") {
      res.writeHead(200, { "content-type": "text/javascript; charset=utf-8", "cache-control": "public, max-age=31536000, immutable", "x-content-type-options": "nosniff" });
      return void res.end(method === "HEAD" ? undefined : await readFile(WEB3_IIFE));
    }
    // HEAD must not 404 through to JSON: Catalyst (and some caches) expose HEAD, and a JSON
    // body with X-Content-Type-Options: nosniff will be rejected as a stylesheet/font/script.
    const staticEntry = method === "GET" || method === "HEAD" ? STATIC[u.pathname] : undefined;
    if (staticEntry) {
      let buf = await readFile(join(publicDir, staticEntry[0]));
      const isPage = staticEntry[1].startsWith("text/html");
      if (isPage || staticEntry[1].startsWith("text/css")) {
        const v = deps.assetVersion ?? process.env.ASSET_VERSION ?? "dev";
        const base = (deps.publicBaseUrl ?? process.env.PUBLIC_BASE_URL ?? "").replace(/\/$/, "");
        buf = Buffer.from(buf.toString("utf8").replaceAll("__ASSET_V__", v).replaceAll("__PUBLIC_BASE__", base), "utf8");
      }
      const cache = isPage ? "no-store, no-cache, must-revalidate" : (staticEntry[2] ?? "public, max-age=31536000, immutable");
      const headers: Record<string, string> = { "content-type": staticEntry[1], "cache-control": cache, "x-content-type-options": "nosniff" };
      if (isPage) headers["content-security-policy"] = staticEntry[0] === "blink.html" ? CSP_BLINK : CSP_PAGE;
      res.writeHead(200, headers);
      return void res.end(method === "HEAD" ? undefined : buf);
    }
    if (method === "GET" && u.pathname === "/api/health") return send(res, 200, { ok: true });

    if (method === "GET" && u.pathname === "/actions.json") {
      return send(res, 200, { rules: [{ pathPattern: "/api/actions/**", apiPath: "/api/actions/**" }] });
    }

    if (method === "GET" && u.pathname === "/api/sol-balance") {
      limit(req, "analyze", limits.analyzePerMin);
      const account = u.searchParams.get("account") ?? "";
      if (!isSolanaAddress(account)) throw new HttpError(400, "account must be a valid Solana public key");
      const mintRaw = u.searchParams.get("mint");
      if (mintRaw && !isSolanaAddress(mintRaw)) throw new HttpError(400, "mint must be a valid Solana address");
      const wsolAta = deriveAta(account, WSOL_MINT);
      const outAta = mintRaw ? deriveAta(account, mintRaw) : null;
      const [balanceLamports, wsolLamports, outLamports] = await Promise.all([
        deps.rpc.getBalance(account),
        deps.rpc.getBalance(wsolAta),
        outAta ? deps.rpc.getBalance(outAta) : Promise.resolve(0n),
      ]);
      const need = assessNeed({
        balanceLamports,
        amountLamports: 0n,
        wsolAtaExists: wsolLamports > 0n,
        // No mint: reserve rent for a new output ATA (worst case).
        outAtaExists: outAta ? outLamports > 0n : false,
      });
      return send(res, 200, {
        account,
        lamports: balanceLamports.toString(),
        sol: formatLamportsAsSol(balanceLamports),
        overheadLamports: need.overheadLamports.toString(),
        overheadSol: formatLamportsAsSol(need.overheadLamports),
        suggestedMaxSol: suggestedMaxSol(need, limits.maxAmountSol),
        wsolAtaExists: need.wsolAtaExists,
        outAtaExists: outAta ? need.outAtaExists : null,
      });
    }

    if (method === "GET" && u.pathname === "/api/wallet/scan") {
      limit(req, "wallet-scan", 3);
      const owner = u.searchParams.get("owner") ?? "";
      if (!isSolanaAddress(owner)) throw new HttpError(400, "owner must be a valid Solana public key");
      const inventory = await guarded(() => walletInventory(owner, deps));
      const configured = limits.maxScan ?? Number(process.env.WALLET_SCAN_MAX ?? 10);
      const maxScan = Number.isInteger(configured) ? Math.max(0, Math.min(20, configured)) : 10;
      return send(res, 200, await scanInventory(inventory, maxScan, mint => analyzeCached(mint, undefined, false)));
    }

    if (method === "GET" && u.pathname === "/api/analyze") {
      limit(req, "analyze", limits.analyzePerMin);
      const mint = mintParam(u);
      const amountSol = u.searchParams.has("amountSol") ? parseAmountSol(u.searchParams.get("amountSol"), limits.maxAmountSol) : undefined;
      const withLlm = u.searchParams.get("llm") === "1" && Boolean(deps.llm);
      return send(res, 200, project(await analyzeCached(mint, amountSol, withLlm)));
    }

    if (method === "POST" && u.pathname === "/api/prepare") {
      limit(req, "prepare", limits.preparePerMin);
      const body = await readJson(req);
      const unknown = Object.keys(body).filter((k) => !["mint", "amountSol", "account"].includes(k));
      if (unknown.length) throw new HttpError(400, `Unknown field: ${unknown[0]}`);
      const mint = String(body.mint ?? "");
      if (!isSolanaAddress(mint)) throw new HttpError(400, "mint must be a valid Solana address");
      const amountSol = parseAmountSol(String(body.amountSol ?? ""), limits.maxAmountSol);
      const out = await prepare(req, mint, amountSol, String(body.account ?? ""));
      if (out.status === "refused") return send(res, 422, { status: "refused", message: refusalMessage(out.reasons, out.analysis), reasons: out.reasons, factIds: out.factIds, detail: out.detail ?? null, analysis: out.analysis ? project(out.analysis) : null });
      return send(res, 200, {
        status: "prepared",
        unsignedTransaction: out.unsignedTransaction,
        approvalHash: out.approvalHash,
        expiresAt: out.expiresAt,
        simulation: out.simulation,
        analysis: project(out.analysis),
        note: "Unsigned. Only your wallet signs and sends.",
      });
    }

    const exitAction = u.pathname === "/api/actions/exit";
    if (exitAction && method === "GET") {
      limit(req, "analyze", limits.analyzePerMin);
      const mint = mintParam(u);
      const a = await analyzeCached(mint, undefined, false);
      const origin = baseUrl(req);
      return send(res, 200, { type: "action", icon: `${origin}/icon.png?v=${deps.assetVersion ?? process.env.ASSET_VERSION ?? "dev"}`, title: `ApeGuard: exit ${a.symbol ?? mint} to SOL`,
        description: `Current policy verdict: ${a.policy.verdict}. Review the simulated exit in your wallet.`, label: "Swap to SOL",
        links: { actions: ["1", "0.5"].map(fraction => ({ type: "transaction", label: fraction === "1" ? "Sell 100%" : "Sell 50%",
          href: `${origin}/api/actions/exit?mint=${mint}&fraction=${fraction}` })) } });
    }
    if (method === "POST" && (exitAction || u.pathname === "/api/swap/exit")) {
      limit(req, "prepare", limits.preparePerMin);
      const body = await readJson(req);
      const allowed = exitAction ? ["account"] : ["mint", "account", "fraction", "amount", "slippageBps", "acceptHighImpact"];
      const unknown = Object.keys(body).find(k => !allowed.includes(k));
      if (unknown) throw new HttpError(400, `Unknown field: ${unknown}`);
      const mint = exitAction ? mintParam(u) : body.mint;
      const wallet = body.account;
      if (typeof mint !== "string" || !isSolanaAddress(mint) || typeof wallet !== "string" || !isSolanaAddress(wallet)) throw new HttpError(400, "Invalid mint or account");
      const fraction = exitAction ? u.searchParams.get("fraction") ?? undefined : body.fraction;
      const { amount, slippageBps, acceptHighImpact } = body;
      if ((fraction !== undefined && typeof fraction !== "string") || (amount !== undefined && typeof amount !== "string")
        || (slippageBps !== undefined && typeof slippageBps !== "number") || (acceptHighImpact !== undefined && typeof acceptHighImpact !== "boolean")) throw new HttpError(400, "Invalid exit field type");
      const out = await guarded(() => prepareExitSwap({ wallet, mint, amount, fraction, slippageBps, acceptHighImpact }, deps));
      if (out.status === "refused") return send(res, 422, out);
      if (exitAction) return send(res, 200, { type: "transaction", transaction: out.unsignedTransaction,
        message: `Sell ${out.quote.inUi} for at least ${out.quote.minOutSol} SOL. ${out.warnings.join(" ")}` });
      const hit = cache.get(`${mint}||`);
      return send(res, 200, { ...out, verdict: hit && nowMs() - hit.at < limits.cacheTtlMs ? hit.value.policy.verdict : null });
    }

    if (u.pathname === "/api/actions/swap") {
      const mint = mintParam(u);
      const amountSol = parseAmountSol(u.searchParams.get("amountSol"), limits.maxAmountSol, method === "GET" ? 0.1 : undefined);
      if (method === "GET") {
        limit(req, "analyze", limits.analyzePerMin);
        const a = await analyzeCached(mint, undefined, false);
        const p = project(a);
        const origin = baseUrl(req);
        const href = (n: string) => `${origin}/api/actions/swap?mint=${mint}&amountSol=${n}`;
        const blocked = a.policy.verdict === "BLOCK";
        const why = a.policy.rules.filter((r) => r.status === "block" || r.status === "missing").map((r) => r.text).slice(0, 2).join(" ");
        return send(res, 200, {
          type: "action",
          icon: `${origin}/icon.png?v=${deps.assetVersion ?? process.env.ASSET_VERSION ?? "dev"}`,
          title: `ApeGuard: ${p.symbol ?? "token"} policy check`,
          description: `Verdict: ${a.policy.verdict}${a.policy.verdict === "PASS" ? " so far (swap quote price check runs when you press Buy)" : ""}. ${blocked ? why : "Checked against your policy with CoinGecko onchain data, Solana RPC and a live Jupiter quote; a swap transaction is only built if everything passes. You sign in your own wallet."}`,
          label: "Check & buy",
          ...(blocked ? { disabled: true, error: { message: `Blocked by policy. ${why}` } } : {}),
          links: {
            actions: [
              { type: "transaction", label: "Buy 0.05 SOL", href: href("0.05") },
              { type: "transaction", label: "Buy 0.1 SOL", href: href("0.1") },
              { type: "transaction", label: "Buy 0.5 SOL", href: href("0.5") },
              { type: "transaction", label: "Buy custom amount", href: `${origin}/api/actions/swap?mint=${mint}&amountSol={amountSol}`, parameters: [{ name: "amountSol", label: "SOL amount (max 1)", type: "number", required: true, min: 0.001, max: limits.maxAmountSol }] },
            ],
          },
        });
      }
      if (method === "POST") {
        limit(req, "prepare", limits.preparePerMin);
        const body = await readJson(req);
        const out = await prepare(req, mint, amountSol, String(body.account ?? ""));
        if (out.status === "refused") return send(res, 422, { message: refusalMessage(out.reasons, out.analysis), ...(out.detail ? { detail: out.detail } : {}) });
        return send(res, 200, { type: "transaction", transaction: out.unsignedTransaction, message: `ApeGuard ${out.analysis.policy.verdict}: policy passed, simulated OK. Approval ${out.approvalHash.slice(0, 12)}... expires ${out.expiresAt}. Review and sign in your wallet.` });
      }
    }
    for (const feature of FEATURE_ROUTES) if (await feature(routeCtx, req, res, u)) return;
    throw new HttpError(404, "Not found");
  }

  return (req, res) => {
    const u = new URL(req.url ?? "/", "http://localhost");
    route(req, res, u).catch((e: unknown) => {
      if (res.headersSent) return void res.end();
      if (e instanceof HttpError) {
        const headers: Record<string, string> = e.status === 429 ? { "retry-after": String(e.extra.retryAfterSec ?? 30) } : {};
        return send(res, e.status, { message: e.message }, headers);
      }
      // Never leak upstream bodies / keys: generic message, scrubbed detail truncated.
      const detail = scrub(e instanceof Error ? e.message : String(e)).slice(0, 160);
      send(res, 502, { message: "Upstream data error", detail });
    });
  };
}

export function startServer(deps: ServerDeps, port: number, host = "127.0.0.1"): Promise<Server> {
  return new Promise((ok) => {
    const s = createServer(createApp(deps));
    s.requestTimeout = 60_000;
    s.listen(port, host, () => ok(s));
  });
}
