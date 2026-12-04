import { Ledger } from "../ledger.js";
import type { Fact, Source } from "../types.js";
import type { ToolSpec } from "../llm/client.js";
import type { RouteCtx } from "../server/routes/types.js";
import { HttpError } from "../server/http.js";
import { isSolanaAddress } from "../solana/client.js";
import { ageHours, num, pct, shortAddr, usd } from "../format.js";
import { newContext, ohlcvTool, resolveToken, tokenOverview } from "./tools.js";
import type { AnalyzeResult } from "./analyze.js";
import { walletInventory, scanInventory } from "../wallet/scan.js";
import { prepareSwap } from "../swap/prepare.js";
import { prepareExitSwap } from "../swap/exit.js";
import { WSOL_MINT } from "../jupiter/client.js";
import { TRUSTED_NOTE, TRUSTED_TOKENS, getTrustedToken } from "../policy/trusted.js";
import type { OnchainPools } from "../coingecko/endpoints.js";

/* ------------------------------------------------------------------ */
/* Types                                                               */
/* ------------------------------------------------------------------ */

export type ChatCardKind = "verdict" | "wallet" | "exit" | "buy" | "market" | "compare" | "pools";

export interface ChatFactSummary {
  id: string;
  label: string;
  display: string;
  source: string;
  url?: string;
  partial?: boolean;
}

export type ChatEvent =
  | { type: "step"; n: number; tool: string; args: Record<string, unknown> }
  | { type: "tool_result"; n: number; tool: string; ok: boolean; factIds: string[]; summary: string }
  | { type: "card"; kind: ChatCardKind; data: Record<string, unknown> }
  | { type: "facts"; facts: ChatFactSummary[] }
  | { type: "message"; text: string; dropped: string[] }
  | { type: "error"; message: string }
  | { type: "done"; steps: number };

export interface ChatToolContext {
  route: RouteCtx;
  ledger: Ledger;
  wallet?: string;
  emit: (event: ChatEvent) => void;
}

export interface ChatToolExecution {
  ok: boolean;
  summary: string;
  factIds: string[];
  /** Sanitized, tx-free JSON string wrapped as {"untrusted_data": ...}, truncated to ~6 KB. */
  llmContent: string;
}

/* ------------------------------------------------------------------ */
/* Prompt-injection sanitization & truncation                          */
/* ------------------------------------------------------------------ */

const NEWLINE_TAB = /[\r\n\t]+/g;
// Strip C0/C1 control chars, DEL, soft-hyphen, bidi overrides, zero-width chars, BOM, and Unicode Tag chars.
const UNSAFE_CHARS =
  /[\u0000-\u001F\u007F-\u009F\u00AD\u061C\u180E\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF\u{E0000}-\u{E007F}]/gu;

export function stripControlAndZeroWidth(input: string): string {
  return input.replace(NEWLINE_TAB, " ").replace(UNSAFE_CHARS, "").replace(/\s+/g, " ").trim();
}

/** Sanitize untrusted token/pool/DEX metadata before it enters LLM context. */
export function sanitizeMetadata(input: unknown, maxLen = 40): string {
  if (typeof input !== "string") return "";
  const cleaned = stripControlAndZeroWidth(input);
  return cleaned.length > maxLen ? cleaned.slice(0, maxLen).trimEnd() : cleaned;
}

const FORBIDDEN_LLM_KEYS = new Set(["unsignedTransaction", "swapTransaction", "transaction"]);

function sanitizeForLlm(value: unknown, depth = 0): unknown {
  if (depth > 8) return "[truncated]";
  if (typeof value === "string") return stripControlAndZeroWidth(value);
  if (typeof value === "number" || typeof value === "boolean" || value === null) return value;
  if (Array.isArray(value)) return value.map((v) => sanitizeForLlm(v, depth + 1));
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (FORBIDDEN_LLM_KEYS.has(k) || v === undefined) continue;
      out[k] = sanitizeForLlm(v, depth + 1);
    }
    return out;
  }
  return undefined;
}

export const MAX_TOOL_RESULT_BYTES = 6000;

/** Wrap tool output as {"untrusted_data": ...}, strip unsafe chars + tx keys, cap to ~6 KB valid JSON. */
export function wrapUntrusted(data: unknown, maxBytes = MAX_TOOL_RESULT_BYTES): string {
  const cleaned = sanitizeForLlm(data);
  const full = JSON.stringify({ untrusted_data: cleaned });
  if (Buffer.byteLength(full, "utf8") <= maxBytes) return full;

  // Shrink arrays/strings gracefully when an object is oversized.
  if (cleaned && typeof cleaned === "object" && !Array.isArray(cleaned)) {
    const trimmed: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(cleaned as Record<string, unknown>)) {
      if (Array.isArray(v)) trimmed[k] = v.slice(0, 8);
      else if (typeof v === "string" && v.length > 240) trimmed[k] = v.slice(0, 240);
      else trimmed[k] = v;
    }
    trimmed._truncated = true;
    const mid = JSON.stringify({ untrusted_data: trimmed });
    if (Buffer.byteLength(mid, "utf8") <= maxBytes) return mid;
  }

  // Final hard-cap fallback: always valid JSON <= maxBytes.
  const budget = Math.max(64, maxBytes - 80);
  let preview = full.slice(0, budget);
  while (Buffer.byteLength(JSON.stringify({ untrusted_data: { truncated: true, preview } }), "utf8") > maxBytes && preview.length > 0) {
    preview = preview.slice(0, Math.floor(preview.length * 0.8));
  }
  return JSON.stringify({ untrusted_data: { truncated: true, preview } });
}

/* ------------------------------------------------------------------ */
/* Shared per-turn Ledger merger                                       */
/* ------------------------------------------------------------------ */

const METADATA_FACT_LABELS = new Set(["Token", "Top pool", "Token symbol", "CoinGecko categories", "Swap route"]);

function sanitizeFactDisplay(label: string, display: string): string {
  if (METADATA_FACT_LABELS.has(label)) return sanitizeMetadata(display, 40);
  return stripControlAndZeroWidth(display);
}

export function mergeLedger(
  target: Ledger,
  src: { sources: readonly Source[]; facts: readonly Fact[] },
  opts?: { labelPrefix?: string; renameLabels?: Record<string, { label: string; display?: (f: Fact) => string }> },
): { factMap: Map<string, string>; sourceMap: Map<string, string>; factIds: string[] } {
  const sourceMap = new Map<string, string>();
  const srcKindByOldId = new Map<string, Source["kind"]>();
  for (const s of src.sources) {
    const { id: oldId, ...rest } = s;
    srcKindByOldId.set(oldId, s.kind);
    const added = target.addSource(rest);
    sourceMap.set(oldId, added.id);
  }

  const factMap = new Map<string, string>();
  const factIds: string[] = [];
  for (const f of src.facts) {
    const newSrcId = sourceMap.get(f.sourceId) ?? f.sourceId;
    const isPolicyThreshold = srcKindByOldId.get(f.sourceId) === "policy" && f.label.startsWith("Policy:");
    const renamed = opts?.renameLabels?.[f.label];
    const baseLabel = renamed ? renamed.label : f.label;
    const prefix = !isPolicyThreshold && opts?.labelPrefix && !baseLabel.startsWith(opts.labelPrefix) ? opts.labelPrefix : "";
    const label = prefix + baseLabel;
    const remappedPath = f.path ? f.path.replace(/\bF(\d+)\b/g, (m) => factMap.get(m) ?? m) : undefined;
    const rawDisplay = renamed?.display ? renamed.display(f) : f.display;
    const display = sanitizeFactDisplay(f.label, rawDisplay);
    const val = typeof f.value === "string" && METADATA_FACT_LABELS.has(f.label) ? sanitizeMetadata(f.value, 40) : f.value;
    const added = target.addFact(newSrcId, label, val, display, remappedPath, f.partial ? { partial: true } : undefined);
    factMap.set(f.id, added.id);
    if (!factIds.includes(added.id)) factIds.push(added.id);
  }
  return { factMap, sourceMap, factIds };
}

export function ledgerFactSummaries(ledger: Ledger): ChatFactSummary[] {
  return ledger.facts.map((f) => {
    const s = ledger.source(f.sourceId);
    return {
      id: f.id,
      label: f.label,
      display: f.display,
      source: s?.label ?? f.sourceId,
      ...(s?.url ? { url: s.url } : {}),
      ...(f.partial ? { partial: true } : {}),
    };
  });
}

function factsForLlm(ledger: Ledger, ids: string[]) {
  return ids
    .map((id) => ledger.fact(id))
    .filter((f): f is Fact => Boolean(f))
    .map((f) => ({
      id: f.id,
      label: f.label,
      display: f.display,
      ...(f.partial ? { partial: true } : {}),
    }));
}

/* ------------------------------------------------------------------ */
/* Tool schemas                                                        */
/* ------------------------------------------------------------------ */

export const CHAT_TOOL_SCHEMAS: readonly ToolSpec[] = [
  {
    name: "check_token",
    description: "Run ApeGuard's full deterministic risk policy check on a Solana token (by mint address, ticker, or name). Returns verdict (PASS/WARN/BLOCK), rules, and cited facts.",
    parameters: {
      type: "object",
      properties: { query: { type: "string", description: "Solana mint address, ticker symbol (e.g. WIF, BONK, Fartcoin), or token name." } },
      required: ["query"],
    },
  },
  {
    name: "explain_verdict",
    description: "Return the full rule-by-rule policy table with observed facts and thresholds for a Solana token mint.",
    parameters: {
      type: "object",
      properties: { mint: { type: "string", description: "Valid Solana base58 mint address." } },
      required: ["mint"],
    },
  },
  {
    name: "scan_wallet",
    description: "Scan a public Solana wallet's SOL balance and token holdings, checking up to the server's scan cap against ApeGuard policy.",
    parameters: {
      type: "object",
      properties: { owner: { type: "string", description: "Valid Solana public wallet address (base58)." } },
      required: ["owner"],
    },
  },
  {
    name: "market_data",
    description: "Fetch CoinGecko onchain market data for a Solana mint: price, market cap, FDV, 24h volume, liquidity, 24h change, and top pool.",
    parameters: {
      type: "object",
      properties: { mint: { type: "string", description: "Valid Solana base58 mint address." } },
      required: ["mint"],
    },
  },
  {
    name: "trending_pools",
    description: "List trending Solana DEX pools from CoinGecko onchain (limit 1..10).",
    parameters: {
      type: "object",
      properties: { limit: { type: "integer", minimum: 1, maximum: 10, description: "Number of pools to return (1-10, default 5)." } },
    },
  },
  {
    name: "new_pools",
    description: "List newly created Solana DEX pools from CoinGecko onchain (limit 1..10).",
    parameters: {
      type: "object",
      properties: { limit: { type: "integer", minimum: 1, maximum: 10, description: "Number of pools to return (1-10, default 5)." } },
    },
  },
  {
    name: "ohlcv",
    description: "Fetch daily OHLCV candles for a Solana token (CoinGecko Analyst): 7d price change, max drawdown, median full-day volume (days 1..30).",
    parameters: {
      type: "object",
      properties: {
        mint: { type: "string", description: "Valid Solana base58 mint address." },
        days: { type: "integer", minimum: 1, maximum: 30, description: "Number of daily candles (1-30, default 30)." },
      },
      required: ["mint"],
    },
  },
  {
    name: "compare_tokens",
    description: "Compare 2 to 3 Solana tokens side by side: policy verdict, liquidity, top-10 holder share, holder count, GeckoTerminal score, and authorities.",
    parameters: {
      type: "object",
      properties: {
        queries: {
          type: "array",
          items: { type: "string" },
          minItems: 2,
          maxItems: 3,
          description: "2 or 3 Solana mint addresses or ticker/token names to compare.",
        },
      },
      required: ["queries"],
    },
  },
  {
    name: "prepare_buy",
    description: "Prepare an UNSIGNED SOL->token swap transaction ONLY if ApeGuard's policy verdict is PASS (including live price-deviation check). Max 1 SOL. Only call when the user explicitly asks to buy.",
    parameters: {
      type: "object",
      properties: {
        mint: { type: "string", description: "Valid Solana base58 mint address to buy." },
        amountSol: { type: "number", minimum: 0.001, maximum: 1, description: "Amount of SOL to spend (> 0 and <= 1)." },
        wallet: { type: "string", description: "User's public Solana wallet address (uses connected wallet if omitted)." },
      },
      required: ["mint", "amountSol"],
    },
  },
  {
    name: "prepare_exit",
    description: "Prepare an UNSIGNED token->SOL exit swap transaction for a token held in the wallet (simulated and verified; user signs in wallet). Only call when the user explicitly asks to sell/exit.",
    parameters: {
      type: "object",
      properties: {
        mint: { type: "string", description: "Valid Solana base58 mint address to sell." },
        wallet: { type: "string", description: "User's public Solana wallet address (uses connected wallet if omitted)." },
        fraction: { type: "number", minimum: 0.000001, maximum: 1, description: "Fraction of balance to sell (0 < fraction <= 1, default 1)." },
      },
      required: ["mint"],
    },
  },
] as const;

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

function asObj(raw: unknown): Record<string, unknown> | null {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
  return raw as Record<string, unknown>;
}

function errResult(summary: string, error: string): ChatToolExecution {
  return {
    ok: false,
    summary,
    factIds: [],
    llmContent: wrapUntrusted({ ok: false, error }),
  };
}

function isUpstreamCapError(e: unknown): boolean {
  return e instanceof HttpError && e.status === 503;
}

async function resolveQueryToMint(toolCtx: ChatToolContext, rawQuery: string): Promise<{ ok: true; mint: string } | { ok: false; error: string }> {
  const q = rawQuery.trim();
  if (!q || q.length > 100) return { ok: false, error: "query must be a non-empty string (<= 100 chars)" };
  if (isSolanaAddress(q)) return { ok: true, mint: q };

  const temp = newContext(toolCtx.route.deps.cg, toolCtx.route.deps.sol, toolCtx.route.deps.now);
  // Count upstream hit before CoinGecko /search + /coins/{id}.
  toolCtx.route.countUpstream();
  const res = await resolveToken(temp, q);
  if (res.ok && temp.state.mint && isSolanaAddress(temp.state.mint)) {
    return { ok: true, mint: temp.state.mint };
  }
  // Fallback for well-known trusted symbols (e.g. keyless mode where /search is unavailable).
  const lower = q.toLowerCase();
  const trusted = TRUSTED_TOKENS.find((t) => t.symbol.toLowerCase() === lower || t.name.toLowerCase() === lower);
  if (trusted) return { ok: true, mint: trusted.mint };
  return { ok: false, error: res.message ?? `Could not resolve "${sanitizeMetadata(q, 40)}" to a Solana mint.` };
}

function tokenPrefix(a: AnalyzeResult): string {
  const sym = sanitizeMetadata(a.symbol, 20);
  return sym ? `${sym} · ` : `${shortAddr(a.mint)} · `;
}

function remapAnalysis(turnLedger: Ledger, a: AnalyzeResult) {
  const prefix = tokenPrefix(a);
  const { factMap, factIds } = mergeLedger(turnLedger, a.ledger, { labelPrefix: prefix });
  const remap = (ids: string[]) => ids.map((id) => factMap.get(id) ?? id);
  const rules = a.policy.rules.map((r) => ({
    rule: r.rule,
    status: r.status,
    text: stripControlAndZeroWidth(r.text),
    factIds: remap(r.factIds),
  }));
  const flags = a.flags.map((fl) => ({
    severity: fl.severity,
    text: stripControlAndZeroWidth(fl.text),
    factIds: remap(fl.factIds),
  }));
  const facts = factIds
    .map((id) => turnLedger.fact(id))
    .filter((f): f is Fact => Boolean(f))
    .map((f) => {
      const s = turnLedger.source(f.sourceId);
      return {
        id: f.id,
        label: f.label,
        display: f.display,
        source: s?.label ?? f.sourceId,
        url: s?.url ?? null,
        partial: Boolean(f.partial),
      };
    });
  return { factMap, factIds, rules, flags, facts };
}

/* ------------------------------------------------------------------ */
/* Individual tool implementations                                     */
/* ------------------------------------------------------------------ */

async function toolCheckToken(toolCtx: ChatToolContext, args: Record<string, unknown>): Promise<ChatToolExecution> {
  if (typeof args.query !== "string" || !args.query.trim()) {
    return errResult("Invalid query", "query must be a non-empty string");
  }
  const resolved = await resolveQueryToMint(toolCtx, args.query);
  if (!resolved.ok) return errResult("Token not found", resolved.error);

  const a = await toolCtx.route.analyzeCached(resolved.mint, undefined, false);
  const { factIds, rules, flags, facts } = remapAnalysis(toolCtx.ledger, a);
  const name = sanitizeMetadata(a.name, 40) || null;
  const symbol = sanitizeMetadata(a.symbol, 40) || null;

  toolCtx.emit({
    type: "card",
    kind: "verdict",
    data: {
      mint: a.mint,
      name,
      symbol,
      trusted: Boolean(a.trusted),
      trustedNote: a.trusted ? TRUSTED_NOTE : null,
      verdict: a.policy.verdict,
      rules,
      flags,
      facts,
      dataGaps: a.errors.map((e) => stripControlAndZeroWidth(e).slice(0, 200)),
      attribution: "Market data: CoinGecko API & GeckoTerminal. Chain data: Solana RPC.",
    },
  });

  const count = (st: string) => rules.filter((r) => r.status === st).length;
  const summary = `${symbol ?? shortAddr(a.mint)}: ${a.policy.verdict} (${count("pass")} pass, ${count("warn")} warn, ${count("block") + count("missing")} block/missing)`;

  return {
    ok: true,
    summary,
    factIds,
    llmContent: wrapUntrusted({
      mint: a.mint,
      name,
      symbol,
      trusted: Boolean(a.trusted),
      ...(a.trusted ? { trustedNote: TRUSTED_NOTE } : {}),
      verdict: a.policy.verdict,
      rules,
      facts: factsForLlm(toolCtx.ledger, factIds),
      dataGaps: a.errors.slice(0, 5),
    }),
  };
}

async function toolExplainVerdict(toolCtx: ChatToolContext, args: Record<string, unknown>): Promise<ChatToolExecution> {
  if (typeof args.mint !== "string" || !isSolanaAddress(args.mint)) {
    return errResult("Invalid mint", "mint must be a valid Solana address (use check_token to resolve a ticker/name first)");
  }
  const a = await toolCtx.route.analyzeCached(args.mint, undefined, false);
  const { factIds, rules } = remapAnalysis(toolCtx.ledger, a);
  const name = sanitizeMetadata(a.name, 40) || null;
  const symbol = sanitizeMetadata(a.symbol, 40) || null;

  const ruleTable = rules.map((r) => ({
    rule: r.rule,
    status: r.status.toUpperCase(),
    text: r.text,
    factIds: r.factIds,
    evidence: r.factIds
      .map((id) => toolCtx.ledger.fact(id))
      .filter((f): f is Fact => Boolean(f))
      .map((f) => ({ id: f.id, label: f.label, display: f.display })),
  }));

  return {
    ok: true,
    summary: `Explained ${rules.length} policy rules for ${symbol ?? shortAddr(a.mint)} (${a.policy.verdict})`,
    factIds,
    llmContent: wrapUntrusted({
      mint: a.mint,
      name,
      symbol,
      trusted: Boolean(a.trusted),
      verdict: a.policy.verdict,
      ruleTable,
      dataGaps: a.errors.slice(0, 5),
    }),
  };
}

async function toolScanWallet(toolCtx: ChatToolContext, args: Record<string, unknown>): Promise<ChatToolExecution> {
  if (args.owner !== undefined && typeof args.owner !== "string") {
    return errResult("Invalid wallet", "owner must be a valid Solana public wallet address");
  }
  const rawOwner = typeof args.owner === "string" && args.owner.trim() ? args.owner.trim() : toolCtx.wallet ?? "";
  if (!isSolanaAddress(rawOwner)) {
    return errResult("Invalid wallet", "owner must be a valid Solana public wallet address");
  }

  const inventory = await toolCtx.route.guarded(() => walletInventory(rawOwner, toolCtx.route.deps));
  const configured = toolCtx.route.limits.maxScan ?? Number(process.env.WALLET_SCAN_MAX ?? 10);
  const maxScan = Number.isInteger(configured) ? Math.max(0, Math.min(20, configured)) : 10;

  let capError: HttpError | null = null;
  const scanned = await scanInventory(inventory, maxScan, async (mint) => {
    try {
      return await toolCtx.route.analyzeCached(mint, undefined, false);
    } catch (e) {
      if (isUpstreamCapError(e)) capError = e as HttpError;
      throw e;
    }
  });
  if (capError) throw capError;

  const mergedInv = mergeLedger(toolCtx.ledger, scanned.evidence);
  const allFactIds = [...mergedInv.factIds];

  // Record a cited fact for total token count so the LLM can cite it reliably.
  const tokenSrc = scanned.evidence.sources.find((s) => s.endpoint === "getTokenAccountsByOwner");
  const mappedTokenSrcId = tokenSrc ? mergedInv.sourceMap.get(tokenSrc.id) : undefined;
  let countFactId: string | null = null;
  if (mappedTokenSrcId) {
    const cf = toolCtx.ledger.addFact(
      mappedTokenSrcId,
      `Wallet ${shortAddr(rawOwner)} token holdings count`,
      scanned.tokens.length,
      `${scanned.tokens.length} token(s)`,
      "tokens.length",
    );
    countFactId = cf.id;
    if (!allFactIds.includes(cf.id)) allFactIds.push(cf.id);
  }

  const solFactOld = scanned.evidence.facts.find((f) => f.label === "Wallet SOL");
  const solFactId = solFactOld ? mergedInv.factMap.get(solFactOld.id) ?? null : null;

  const remappedTokens = scanned.tokens.map((t) => {
    const sym = sanitizeMetadata(t.symbol, 40) || null;
    const name = sanitizeMetadata(t.name, 40) || null;
    const prefix = sym ? `${sym} · ` : `${shortAddr(t.mint)} · `;
    const mergedTok = t.facts.length
      ? mergeLedger(toolCtx.ledger, { sources: t.sources, facts: t.facts }, { labelPrefix: prefix })
      : { factMap: new Map<string, string>(), factIds: [] as string[] };
    for (const id of mergedTok.factIds) if (!allFactIds.includes(id)) allFactIds.push(id);

    const reasons = t.reasons.map((r) => ({
      text: stripControlAndZeroWidth(r.text),
      factIds: r.factIds.map((id) => mergedTok.factMap.get(id) ?? id),
    }));

    // Locate the holding value fact if present in inventory evidence.
    const priceFactOld = scanned.evidence.facts.find((f) => f.path === `data.attributes.token_prices.${t.mint}`);
    const valueFactOld = priceFactOld
      ? scanned.evidence.facts.find((f) => f.label === "Holding value USD" && f.path?.includes(priceFactOld.id))
      : undefined;
    const valueFactId = valueFactOld ? mergedInv.factMap.get(valueFactOld.id) ?? null : null;

    return {
      mint: t.mint,
      symbol: sym,
      name,
      amount: t.amount,
      priceUsd: t.priceUsd,
      valueUsd: t.valueUsd,
      valueFactId,
      verdict: t.verdict,
      trusted: Boolean(t.trusted),
      skipped: t.skipped,
      reasons,
    };
  });

  const checked = remappedTokens.filter((t) => t.verdict);
  const counts = {
    PASS: checked.filter((t) => t.verdict === "PASS").length,
    WARN: checked.filter((t) => t.verdict === "WARN").length,
    BLOCK: checked.filter((t) => t.verdict === "BLOCK").length,
    TRUSTED: checked.filter((t) => t.verdict === "TRUSTED").length,
  };

  toolCtx.emit({
    type: "card",
    kind: "wallet",
    data: {
      owner: scanned.owner,
      solBalance: scanned.solBalance,
      solFactId,
      totalTokens: remappedTokens.length,
      scannedCount: scanned.scanned,
      skippedCount: scanned.skipped,
      counts,
      tokens: remappedTokens,
      marketLookupsSkipped: scanned.marketLookupsSkipped,
      attribution: "CoinGecko / GeckoTerminal / Solana RPC",
    },
  });

  const priority: Record<string, number> = { BLOCK: 0, WARN: 1, PASS: 2, TRUSTED: 3 };
  const topForLlm = [...checked]
    .sort((a, b) => (priority[a.verdict ?? ""] ?? 9) - (priority[b.verdict ?? ""] ?? 9) || (b.valueUsd ?? -1) - (a.valueUsd ?? -1))
    .slice(0, 10)
    .map((t) => ({
      mint: t.mint,
      symbol: t.symbol,
      name: t.name,
      verdict: t.verdict,
      valueUsd: t.valueUsd !== null ? usd(t.valueUsd) : "unknown",
      valueFactId: t.valueFactId,
      reasons: t.reasons.slice(0, 2),
    }));

  const summary = `Wallet ${shortAddr(scanned.owner)}: ${scanned.solBalance} SOL, ${remappedTokens.length} token(s) (${counts.BLOCK} BLOCK, ${counts.WARN} WARN, ${counts.PASS} PASS${counts.TRUSTED ? `, ${counts.TRUSTED} TRUSTED` : ""})`;

  return {
    ok: true,
    summary,
    factIds: allFactIds,
    llmContent: wrapUntrusted({
      owner: scanned.owner,
      solBalance: `${scanned.solBalance} SOL`,
      solFactId,
      totalTokens: remappedTokens.length,
      countFactId,
      scannedCount: scanned.scanned,
      skippedCount: scanned.skipped,
      counts,
      topTokens: topForLlm,
      facts: factsForLlm(toolCtx.ledger, allFactIds).slice(0, 25),
    }),
  };
}

async function toolMarketData(toolCtx: ChatToolContext, args: Record<string, unknown>): Promise<ChatToolExecution> {
  if (typeof args.mint !== "string" || !isSolanaAddress(args.mint)) {
    return errResult("Invalid mint", "mint must be a valid Solana address");
  }
  const mint = args.mint;
  const temp = newContext(toolCtx.route.deps.cg, toolCtx.route.deps.sol, toolCtx.route.deps.now);
  let overviewOk = false;
  let poolsOk = false;
  let priceChange24h: { value: number | null; display: string; factId: string | null } | null = null;
  let topPool: { name: string; dex: string; liquidity: string; volume24h: string; buys24h: number | null; sells24h: number | null } | null = null;
  const errs: string[] = [];

  await toolCtx.route.guarded(async () => {
    const ov = await tokenOverview(temp, mint);
    overviewOk = ov.ok;
    if (!ov.ok && ov.message) errs.push(ov.message);

    try {
      const p = await toolCtx.route.deps.cg.onchainPools(mint);
      const src = temp.ledger.addSource(p.source);
      const pools = p.data.data;
      const totalLiq = pools.reduce((s, x) => s + (num(x.attributes.reserve_in_usd) ?? 0), 0);
      temp.ledger.addFact(src.id, "Indexed pools", pools.length, String(pools.length), "data.length");
      temp.ledger.addFact(src.id, "Liquidity across listed pools", totalLiq, usd(totalLiq), "sum(data[].attributes.reserve_in_usd)");
      const top = pools[0];
      if (top) {
        const a = top.attributes;
        const dex = sanitizeMetadata(top.relationships?.dex?.data?.id ?? "unknown dex", 40) || "unknown dex";
        const pName = sanitizeMetadata(a.name, 40);
        temp.ledger.addFact(src.id, "Top pool", `${pName} on ${dex}`, `${pName} on ${dex}`, "data[0].attributes.name");
        temp.ledger.addFact(src.id, "Top pool liquidity", num(a.reserve_in_usd), usd(a.reserve_in_usd), "data[0].attributes.reserve_in_usd");
        temp.ledger.addFact(src.id, "Top pool 24h volume", num(a.volume_usd?.h24), usd(a.volume_usd?.h24), "data[0].attributes.volume_usd.h24");
        const ch24 = num(a.price_change_percentage?.h24);
        if (ch24 !== null) {
          const cf = temp.ledger.addFact(src.id, "24h price change", ch24, pct(ch24, 2), "data[0].attributes.price_change_percentage.h24");
          priceChange24h = { value: ch24, display: cf.display, factId: cf.id };
        }
        const tx = a.transactions?.h24;
        if (tx) temp.ledger.addFact(src.id, "Top pool 24h buys/sells", `${tx.buys}/${tx.sells}`, `${tx.buys} buys / ${tx.sells} sells`, "data[0].attributes.transactions.h24");
        topPool = {
          name: pName,
          dex,
          liquidity: usd(a.reserve_in_usd),
          volume24h: usd(a.volume_usd?.h24),
          buys24h: tx?.buys ?? null,
          sells24h: tx?.sells ?? null,
        };
      }
      poolsOk = true;
    } catch (e) {
      if (isUpstreamCapError(e)) throw e;
      errs.push(`pools failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  });

  if (!overviewOk && !poolsOk) {
    return errResult("Market data unavailable", errs.join("; ") || "CoinGecko market data unavailable");
  }

  const name = sanitizeMetadata(temp.state.name, 40) || null;
  const symbol = sanitizeMetadata(temp.state.symbol, 40) || null;
  const prefix = symbol ? `${symbol} · ` : `${shortAddr(mint)} · `;
  const { factMap, factIds } = mergeLedger(toolCtx.ledger, temp.ledger, { labelPrefix: prefix });

  const pick = (oldLabel: string) => {
    const oldF = temp.ledger.byLabel(oldLabel);
    if (!oldF) return null;
    const mappedId = factMap.get(oldF.id) ?? oldF.id;
    const f = toolCtx.ledger.fact(mappedId);
    return f ? { value: f.value, display: f.display, factId: f.id } : null;
  };

  const price = pick("Price (USD)");
  const marketCap = pick("Market cap");
  const fdv = pick("Fully diluted valuation");
  const volume24h = pick("24h volume");
  const liquidity = pick("Liquidity across listed pools") ?? pick("Total liquidity reserve");
  const change24h = priceChange24h
    ? {
        value: (priceChange24h as { value: number | null; display: string; factId: string | null }).value,
        display: (priceChange24h as { value: number | null; display: string; factId: string | null }).display,
        factId: factMap.get((priceChange24h as { factId: string }).factId) ?? null,
      }
    : null;

  toolCtx.emit({
    type: "card",
    kind: "market",
    data: {
      mint,
      name,
      symbol,
      price,
      marketCap,
      fdv,
      volume24h,
      liquidity,
      priceChange24h: change24h,
      topPool,
      attribution: "Market data: CoinGecko API & GeckoTerminal.",
    },
  });

  const summary = `${symbol ?? shortAddr(mint)}: price ${price?.display ?? "n/a"}, liq ${liquidity?.display ?? "n/a"}, 24h vol ${volume24h?.display ?? "n/a"}`;

  return {
    ok: true,
    summary,
    factIds,
    llmContent: wrapUntrusted({
      mint,
      name,
      symbol,
      price,
      marketCap,
      fdv,
      volume24h,
      liquidity,
      priceChange24h: change24h,
      topPool,
      facts: factsForLlm(toolCtx.ledger, factIds),
      ...(errs.length ? { errors: errs } : {}),
    }),
  };
}

async function toolPoolsList(toolCtx: ChatToolContext, mode: "trending" | "new", args: Record<string, unknown>): Promise<ChatToolExecution> {
  const rawLimit = args.limit === undefined ? 5 : args.limit;
  if (typeof rawLimit !== "number" || !Number.isInteger(rawLimit) || rawLimit < 1 || rawLimit > 10) {
    return errResult("Invalid limit", "limit must be an integer between 1 and 10");
  }
  const res = await toolCtx.route.guarded(() =>
    mode === "trending" ? toolCtx.route.deps.cg.onchainTrendingPools() : toolCtx.route.deps.cg.onchainNewPools(),
  );
  const src = toolCtx.ledger.addSource(res.source);
  const includedById = new Map<string, NonNullable<OnchainPools["included"]>[number]["attributes"]>();
  for (const item of res.data.included ?? []) {
    if (item.id && item.attributes) includedById.set(item.id, item.attributes);
  }

  const nowMs = toolCtx.route.nowMs();
  const pools = res.data.data.slice(0, rawLimit);
  const allFactIds: string[] = [];
  const items = pools.map((p, idx) => {
    const a = p.attributes;
    const pName = sanitizeMetadata(a.name, 40) || `Pool #${idx + 1}`;
    const baseId = p.relationships?.base_token?.data?.id ?? "";
    const tok = includedById.get(baseId);
    const rawMint = tok?.address ?? baseId.replace(/^solana_/, "");
    const baseMint = isSolanaAddress(rawMint) ? rawMint : null;
    const dex = sanitizeMetadata(p.relationships?.dex?.data?.id ?? "", 40) || null;
    const sym = sanitizeMetadata(tok?.symbol, 24) || null;
    const poolFactIds: string[] = [];
    const add = (label: string, val: Fact["value"], display: string, path: string) => {
      const f = toolCtx.ledger.addFact(src.id, `${pName} ${label}`, val, display, `data[${idx}].attributes.${path}`);
      poolFactIds.push(f.id);
      if (!allFactIds.includes(f.id)) allFactIds.push(f.id);
      return f;
    };

    const liqF = add("liquidity", num(a.reserve_in_usd), usd(a.reserve_in_usd), "reserve_in_usd");
    const volF = add("24h volume", num(a.volume_usd?.h24), usd(a.volume_usd?.h24), "volume_usd.h24");
    const chF = add("24h change", num(a.price_change_percentage?.h24), pct(a.price_change_percentage?.h24, 1), "price_change_percentage.h24");
    const priceRaw = a.base_token_price_usd ?? tok?.price_usd ?? null;
    const priceF = priceRaw !== null ? add("price (USD)", num(priceRaw), usd(priceRaw), "base_token_price_usd") : null;
    const age = ageHours(a.pool_created_at ?? undefined, nowMs);
    const ageDisplay = age === null ? null : age < 48 ? `${age.toFixed(1)}h` : `${(age / 24).toFixed(1)}d`;
    const ageF = age !== null ? add("age", Math.round(age * 10) / 10, ageDisplay!, "pool_created_at") : null;

    return {
      name: pName,
      address: a.address,
      baseMint,
      symbol: sym,
      dex,
      priceUsd: priceF ? { display: priceF.display, factId: priceF.id } : null,
      liquidityUsd: { display: liqF.display, factId: liqF.id },
      volume24hUsd: { display: volF.display, factId: volF.id },
      priceChange24hPct: { display: chF.display, factId: chF.id },
      age: ageF ? { display: ageF.display, factId: ageF.id } : null,
      buys24h: a.transactions?.h24?.buys ?? null,
      sells24h: a.transactions?.h24?.sells ?? null,
      factIds: poolFactIds,
    };
  });

  toolCtx.emit({
    type: "card",
    kind: "pools",
    data: {
      mode,
      title: mode === "trending" ? "Trending Solana pools" : "New Solana pools",
      pools: items,
      attribution: "Market data: CoinGecko API & GeckoTerminal.",
    },
  });

  return {
    ok: true,
    summary: `Loaded ${items.length} ${mode} Solana pool(s)`,
    factIds: allFactIds,
    llmContent: wrapUntrusted({
      mode,
      count: items.length,
      pools: items,
      facts: factsForLlm(toolCtx.ledger, allFactIds),
    }),
  };
}

async function toolOhlcv(toolCtx: ChatToolContext, args: Record<string, unknown>): Promise<ChatToolExecution> {
  if (typeof args.mint !== "string" || !isSolanaAddress(args.mint)) {
    return errResult("Invalid mint", "mint must be a valid Solana address");
  }
  const days = args.days === undefined ? 30 : args.days;
  if (typeof days !== "number" || !Number.isInteger(days) || days < 1 || days > 30) {
    return errResult("Invalid days", "days must be an integer between 1 and 30");
  }
  const temp = newContext(toolCtx.route.deps.cg, toolCtx.route.deps.sol, toolCtx.route.deps.now);
  const res = await toolCtx.route.guarded(() => ohlcvTool(temp, args.mint as string, days));
  if (!res.ok) return errResult("OHLCV unavailable", res.message ?? "OHLCV data unavailable");

  const { factIds } = mergeLedger(toolCtx.ledger, temp.ledger, { labelPrefix: `${shortAddr(args.mint)} · ` });
  const facts = factsForLlm(toolCtx.ledger, factIds);

  return {
    ok: true,
    summary: `OHLCV (${days}d) for ${shortAddr(args.mint)}: ${facts.length} facts`,
    factIds,
    llmContent: wrapUntrusted({
      mint: args.mint,
      days,
      facts,
    }),
  };
}

async function toolCompareTokens(toolCtx: ChatToolContext, args: Record<string, unknown>): Promise<ChatToolExecution> {
  if (!Array.isArray(args.queries) || args.queries.length < 2 || args.queries.length > 3) {
    return errResult("Invalid queries", "queries must be an array of 2 to 3 token mints or names");
  }
  const queries = args.queries.map((q) => (typeof q === "string" ? q.trim() : ""));
  if (queries.some((q) => !q || q.length > 100)) {
    return errResult("Invalid query item", "Each item in queries must be a non-empty string (<= 100 chars)");
  }

  const allFactIds: string[] = [];
  const entries: Record<string, unknown>[] = [];
  let resolvedCount = 0;

  for (const q of queries) {
    const resolved = await resolveQueryToMint(toolCtx, q);
    if (!resolved.ok) {
      entries.push({ query: sanitizeMetadata(q, 40), error: resolved.error, mint: null, verdict: null });
      continue;
    }
    const a = await toolCtx.route.analyzeCached(resolved.mint, undefined, false);
    resolvedCount++;
    const { factMap, factIds, rules } = remapAnalysis(toolCtx.ledger, a);
    for (const id of factIds) if (!allFactIds.includes(id)) allFactIds.push(id);

    const pick = (oldLabel: string) => {
      const oldF = a.ledger.byLabel(oldLabel);
      if (!oldF) return null;
      const mapped = factMap.get(oldF.id) ?? oldF.id;
      const f = toolCtx.ledger.fact(mapped);
      return f ? { display: f.display, factId: f.id } : null;
    };

    const priority: Record<string, number> = { block: 0, missing: 1, warn: 2, pending: 3, info: 4, pass: 5 };
    const topReasons = rules
      .filter((r) => r.status !== "pass" && r.status !== "info" && r.status !== "pending")
      .sort((x, y) => (priority[x.status] ?? 9) - (priority[y.status] ?? 9))
      .slice(0, 2);

    entries.push({
      query: sanitizeMetadata(q, 40),
      mint: a.mint,
      name: sanitizeMetadata(a.name, 40) || null,
      symbol: sanitizeMetadata(a.symbol, 40) || null,
      verdict: a.policy.verdict,
      trusted: Boolean(a.trusted),
      metrics: {
        price: pick("Price (USD)"),
        liquidity: pick("Liquidity across listed pools") ?? pick("Total liquidity reserve"),
        top10Holders: pick("Top-10 holders share"),
        holderCount: pick("Holder count"),
        gtScore: pick("GeckoTerminal score"),
        mintAuthority: pick("Mint authority (Solana RPC)"),
        freezeAuthority: pick("Freeze authority (Solana RPC)"),
      },
      topReasons,
      error: null,
    });
  }

  if (resolvedCount < 1) {
    return errResult("Compare failed", "None of the requested tokens could be resolved");
  }

  toolCtx.emit({
    type: "card",
    kind: "compare",
    data: {
      tokens: entries,
      attribution: "Market data: CoinGecko API & GeckoTerminal. Chain data: Solana RPC.",
    },
  });

  const names = entries.map((e) => `${(e.symbol as string | null) ?? (e.query as string)} (${(e.verdict as string | null) ?? "err"})`).join(" vs ");
  return {
    ok: true,
    summary: `Compared ${names}`,
    factIds: allFactIds,
    llmContent: wrapUntrusted({
      tokens: entries,
      facts: factsForLlm(toolCtx.ledger, allFactIds).slice(0, 30),
    }),
  };
}

async function toolPrepareBuy(toolCtx: ChatToolContext, args: Record<string, unknown>): Promise<ChatToolExecution> {
  if (typeof args.mint !== "string" || !isSolanaAddress(args.mint)) {
    return errResult("Invalid mint", "mint must be a valid Solana address");
  }
  if (args.wallet !== undefined && typeof args.wallet !== "string") {
    return errResult("Invalid wallet", "wallet must be a valid Solana public wallet address");
  }
  const wallet = typeof args.wallet === "string" && args.wallet.trim() ? args.wallet.trim() : toolCtx.wallet ?? "";
  if (!isSolanaAddress(wallet)) {
    return errResult("Wallet required", "A valid public Solana wallet address is required to prepare a buy swap. Connect a wallet or provide your public address.");
  }
  const amountSol = args.amountSol;
  const maxSol = toolCtx.route.limits.maxAmountSol;
  if (typeof amountSol !== "number" || !Number.isFinite(amountSol) || !(amountSol > 0) || amountSol > maxSol) {
    return errResult("Invalid amountSol", `amountSol must be a number > 0 and <= ${maxSol}`);
  }
  // Ensure at most 9 decimal places (lamport precision).
  const fixedStr = amountSol.toFixed(9).replace(/\.?0+$/, "");
  const cleanAmount = Number(fixedStr);

  const out = await toolCtx.route.guarded(() =>
    prepareSwap(
      { wallet, mint: args.mint as string, amountSol: cleanAmount },
      {
        cg: toolCtx.route.deps.cg,
        sol: toolCtx.route.deps.sol,
        jupiter: toolCtx.route.deps.jupiter,
        rpc: toolCtx.route.deps.rpc,
        fetch: toolCtx.route.deps.fetch,
        jupiterBaseUrl: toolCtx.route.deps.jupiterBaseUrl,
        policy: toolCtx.route.policy,
        now: toolCtx.route.deps.now,
      },
    ),
  );

  if (out.status === "refused") {
    let factIds: string[] = [];
    let verdict: string | null = null;
    let symbol: string | null = null;
    let name: string | null = null;
    if (out.analysis) {
      const remapped = remapAnalysis(toolCtx.ledger, out.analysis);
      factIds = out.factIds.map((id) => remapped.factMap.get(id) ?? id);
      if (!factIds.length) factIds = remapped.factIds;
      verdict = out.analysis.policy.verdict;
      symbol = sanitizeMetadata(out.analysis.symbol, 40) || null;
      name = sanitizeMetadata(out.analysis.name, 40) || null;
    }

    toolCtx.emit({
      type: "card",
      kind: "buy",
      data: {
        status: "refused",
        mint: args.mint,
        name,
        symbol,
        wallet,
        amountSol: cleanAmount,
        verdict,
        reasons: out.reasons.map((r) => stripControlAndZeroWidth(r)),
        factIds,
        note: "Refused by ApeGuard policy/safety gate. No transaction was built.",
      },
    });

    return {
      ok: false,
      summary: `Buy refused for ${symbol ?? shortAddr(args.mint as string)}: ${out.reasons[0] ?? "policy did not pass"}`,
      factIds,
      llmContent: wrapUntrusted({
        prepared: false,
        refused: true,
        mint: args.mint,
        symbol,
        wallet,
        amountSol: cleanAmount,
        verdict,
        reasons: out.reasons,
        factIds,
        facts: factsForLlm(toolCtx.ledger, factIds),
      }),
    };
  }

  // Prepared (PASS-gated, verified, simulated). NEVER put unsignedTransaction in llmContent!
  const remapped = remapAnalysis(toolCtx.ledger, out.analysis);
  const symbol = sanitizeMetadata(out.analysis.symbol, 40) || null;
  const name = sanitizeMetadata(out.analysis.name, 40) || null;

  const pickQuoteFact = (oldLabel: string) => {
    const oldF = out.analysis.ledger.byLabel(oldLabel);
    if (!oldF) return null;
    const mapped = remapped.factMap.get(oldF.id) ?? oldF.id;
    const f = toolCtx.ledger.fact(mapped);
    return f ? { id: f.id, label: f.label, display: f.display } : null;
  };

  const inFact = pickQuoteFact("Swap quote input (SOL)");
  const outFact = pickQuoteFact("Swap quote output (tokens)");
  const impactFact = pickQuoteFact("Swap quote price impact");
  const routeFact = pickQuoteFact("Swap route");
  const impliedFact = pickQuoteFact("Swap quote implied price (USD)");
  const devFact = pickQuoteFact("Quote deviation from CoinGecko price");
  const quoteFacts = [inFact, outFact, impactFact, routeFact, impliedFact, devFact].filter(
    (x): x is { id: string; label: string; display: string } => Boolean(x),
  );
  const quoteFactIds = quoteFacts.map((f) => f.id);

  // Client card receives unsignedTransaction for wallet signing.
  toolCtx.emit({
    type: "card",
    kind: "buy",
    data: {
      status: "prepared",
      mint: args.mint,
      name,
      symbol,
      wallet,
      amountSol: cleanAmount,
      verdict: out.analysis.policy.verdict,
      unsignedTransaction: out.unsignedTransaction,
      approvalHash: out.approvalHash,
      expiresAt: out.expiresAt,
      simulation: out.simulation,
      quote: {
        inSol: inFact?.display ?? `${cleanAmount} SOL`,
        outTokens: outFact?.display ?? null,
        priceImpact: impactFact?.display ?? null,
        route: routeFact ? sanitizeMetadata(routeFact.display, 40) : null,
        impliedPrice: impliedFact?.display ?? null,
        deviation: devFact?.display ?? null,
      },
      factIds: quoteFactIds,
      note: "Unsigned. Only your wallet signs and sends. Expires in 30s.",
    },
  });

  // LLM message NEVER receives unsignedTransaction.
  return {
    ok: true,
    summary: `Prepared unsigned buy: ${cleanAmount} SOL -> ${outFact?.display ?? "?"} ${symbol ?? shortAddr(args.mint as string)} (PASS, approval ${out.approvalHash.slice(0, 12)})`,
    factIds: remapped.factIds,
    llmContent: wrapUntrusted({
      prepared: true,
      mint: args.mint,
      name,
      symbol,
      wallet,
      amountSol: cleanAmount,
      verdict: out.analysis.policy.verdict,
      outTokens: outFact?.display ?? null,
      approvalHashPrefix: out.approvalHash.slice(0, 12),
      expiresAt: out.expiresAt,
      quoteFacts,
      note: "Unsigned transaction delivered directly to the user's card. Tell the user it is unsigned, expires in 30 seconds, and must be reviewed and signed in their wallet.",
    }),
  };
}

async function toolPrepareExit(toolCtx: ChatToolContext, args: Record<string, unknown>): Promise<ChatToolExecution> {
  if (typeof args.mint !== "string" || !isSolanaAddress(args.mint) || args.mint === WSOL_MINT) {
    return errResult("Invalid mint", "mint must be a valid non-wSOL Solana token address");
  }
  if (args.wallet !== undefined && typeof args.wallet !== "string") {
    return errResult("Invalid wallet", "wallet must be a valid Solana public wallet address");
  }
  const wallet = typeof args.wallet === "string" && args.wallet.trim() ? args.wallet.trim() : toolCtx.wallet ?? "";
  if (!isSolanaAddress(wallet)) {
    return errResult("Wallet required", "A valid public Solana wallet address is required to prepare an exit swap.");
  }
  const fraction = args.fraction === undefined ? 1 : args.fraction;
  if (typeof fraction !== "number" || !Number.isFinite(fraction) || !(fraction > 0) || fraction > 1) {
    return errResult("Invalid fraction", "fraction must be a number > 0 and <= 1");
  }
  const fractionStr = fraction.toFixed(6).replace(/\.?0+$/, "");
  const trusted = getTrustedToken(args.mint);
  const trustedNote = trusted
    ? `Note: ${trusted.symbol} (${trusted.name}) is a well-known trusted asset (${trusted.category}); confirm you intend to swap it to SOL.`
    : null;

  const out = await toolCtx.route.guarded(() =>
    prepareExitSwap({ wallet, mint: args.mint as string, fraction: fractionStr }, toolCtx.route.deps),
  );

  if (out.status === "refused") {
    toolCtx.emit({
      type: "card",
      kind: "exit",
      data: {
        status: "refused",
        mint: args.mint,
        symbol: trusted?.symbol ?? null,
        wallet,
        fraction,
        trusted: Boolean(trusted),
        trustedNote,
        reasons: out.reasons.map((r) => stripControlAndZeroWidth(r)),
        warnings: out.warnings.map((w) => stripControlAndZeroWidth(w)),
        note: "Exit swap was refused. No transaction was built.",
      },
    });
    return {
      ok: false,
      summary: `Exit refused for ${trusted?.symbol ?? shortAddr(args.mint)}: ${out.message}`,
      factIds: [],
      llmContent: wrapUntrusted({
        prepared: false,
        refused: true,
        mint: args.mint,
        wallet,
        fraction,
        trusted: Boolean(trusted),
        ...(trustedNote ? { trustedNote } : {}),
        message: out.message,
        reasons: out.reasons,
        warnings: out.warnings,
      }),
    };
  }

  const prefix = trusted ? `${trusted.symbol} · ` : `${shortAddr(args.mint)} · `;
  const merged = mergeLedger(toolCtx.ledger, out.evidence, {
    labelPrefix: prefix,
    renameLabels: {
      inAmount: { label: "Exit sell amount", display: () => out.quote.inUi },
      outAmount: { label: "Exit quoted output (SOL)", display: () => `${out.quote.outSol} SOL` },
      otherAmountThreshold: { label: "Exit minimum output (SOL)", display: () => `${out.quote.minOutSol} SOL` },
      priceImpactPct: { label: "Exit price impact", display: () => `${Number(out.quote.priceImpactPct.toFixed(2))}%` },
    },
  });
  const routeLabels = out.quote.routeLabels.map((r) => sanitizeMetadata(r, 40)).filter(Boolean);

  // Client card receives unsignedTransaction for wallet signing.
  toolCtx.emit({
    type: "card",
    kind: "exit",
    data: {
      status: "prepared",
      mint: args.mint,
      symbol: trusted?.symbol ?? null,
      wallet,
      fraction,
      trusted: Boolean(trusted),
      trustedNote,
      unsignedTransaction: out.unsignedTransaction,
      approvalHash: out.approvalHash,
      expiresAt: out.expiresAt,
      quote: { ...out.quote, routeLabels },
      warnings: out.warnings.map((w) => stripControlAndZeroWidth(w)),
      factIds: merged.factIds,
      note: "Unsigned. Only your wallet signs and sends. Expires in 30s.",
    },
  });

  // LLM message NEVER receives unsignedTransaction.
  return {
    ok: true,
    summary: `Prepared unsigned exit: sell ${out.quote.inUi} for ~${out.quote.outSol} SOL (min ${out.quote.minOutSol} SOL, approval ${out.approvalHash.slice(0, 12)})`,
    factIds: merged.factIds,
    llmContent: wrapUntrusted({
      prepared: true,
      mint: args.mint,
      symbol: trusted?.symbol ?? null,
      wallet,
      fraction,
      trusted: Boolean(trusted),
      ...(trustedNote ? { trustedNote } : {}),
      inUi: out.quote.inUi,
      outSol: out.quote.outSol,
      minOutSol: out.quote.minOutSol,
      priceImpactPct: Number(out.quote.priceImpactPct.toFixed(4)),
      routeLabels,
      warnings: out.warnings,
      approvalHashPrefix: out.approvalHash.slice(0, 12),
      expiresAt: out.expiresAt,
      facts: factsForLlm(toolCtx.ledger, merged.factIds),
      note: "Unsigned exit transaction delivered directly to the user's card. Remind the user it is unsigned, expires in 30 seconds, and must be reviewed and signed in their wallet.",
    }),
  };
}

/* ------------------------------------------------------------------ */
/* Dispatcher                                                          */
/* ------------------------------------------------------------------ */

export async function executeChatTool(
  toolCtx: ChatToolContext,
  name: string,
  rawArgs: unknown,
): Promise<ChatToolExecution> {
  const args = asObj(rawArgs);
  if (!args) return errResult("Invalid arguments", "Tool arguments must be a JSON object");

  try {
    switch (name) {
      case "check_token": return await toolCheckToken(toolCtx, args);
      case "explain_verdict": return await toolExplainVerdict(toolCtx, args);
      case "scan_wallet": return await toolScanWallet(toolCtx, args);
      case "market_data": return await toolMarketData(toolCtx, args);
      case "trending_pools": return await toolPoolsList(toolCtx, "trending", args);
      case "new_pools": return await toolPoolsList(toolCtx, "new", args);
      case "ohlcv": return await toolOhlcv(toolCtx, args);
      case "compare_tokens": return await toolCompareTokens(toolCtx, args);
      case "prepare_buy": return await toolPrepareBuy(toolCtx, args);
      case "prepare_exit": return await toolPrepareExit(toolCtx, args);
      default:
        return errResult(`Unknown tool ${name}`, `Unknown tool "${sanitizeMetadata(name, 40)}"`);
    }
  } catch (e) {
    // Re-throw DAILY_UPSTREAM_CAP / server busy (503) so the chat loop emits an error event and halts.
    if (isUpstreamCapError(e)) throw e;
    const msg = stripControlAndZeroWidth(e instanceof Error ? e.message : String(e)).slice(0, 200);
    return errResult(`${name} failed`, msg);
  }
}
