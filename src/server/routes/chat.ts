import { HttpError } from "../http.js";
import type { FeatureRoute, RouteCtx } from "./types.js";
import { isSolanaAddress } from "../../solana/client.js";
import { runChatAgent, type ChatInputMessage } from "../../agent/chat.js";
import type { ChatEvent } from "../../agent/chat-tools.js";

const MAX_BODY_BYTES = 24 * 1024;
const MAX_MESSAGES = 10;
const MAX_MESSAGE_CHARS = 2000;
const MAX_WATCHLIST = 10;
const PER_MIN_LIMIT = 6;
export const DEFAULT_DAILY_IP_CAP = 60;

const ALLOWED_TOP_FIELDS = new Set(["messages", "wallet", "watchlist"]);
const ALLOWED_MSG_FIELDS = new Set(["role", "content"]);

// Matches CORS in src/server/server.ts without creating a circular runtime import.
const CORS_HEADERS: Record<string, string> = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, OPTIONS",
  "access-control-allow-headers": "Content-Type, Authorization, Content-Encoding, Accept-Encoding, X-Accept-Action-Version, X-Accept-Blockchain-Ids",
  "access-control-expose-headers": "X-Action-Version, X-Blockchain-Ids",
  "x-action-version": "2.4",
  "x-blockchain-ids": "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
};

/** Per-server-instance daily per-IP counters (WeakMap keeps separate servers/tests isolated). */
const dailyCounters = new WeakMap<object, Map<string, { day: string; n: number }>>();

function resolveDailyIpCap(): number {
  const raw = Number(process.env.AGENT_DAILY_IP_CAP ?? DEFAULT_DAILY_IP_CAP);
  return Number.isInteger(raw) && raw > 0 ? raw : DEFAULT_DAILY_IP_CAP;
}

function checkDailyIpCap(ctx: RouteCtx, ip: string): void {
  const cap = resolveDailyIpCap();
  let map = dailyCounters.get(ctx.deps);
  if (!map) {
    map = new Map();
    dailyCounters.set(ctx.deps, map);
  }
  const now = ctx.nowMs();
  const day = new Date(now).toISOString().slice(0, 10);
  const entry = map.get(ip);
  if (!entry || entry.day !== day) {
    map.set(ip, { day, n: 1 });
  } else if (++entry.n > cap) {
    const nextMidnight = Date.UTC(
      Number(day.slice(0, 4)),
      Number(day.slice(5, 7)) - 1,
      Number(day.slice(8, 10)) + 1,
    );
    const retryAfterSec = Math.max(60, Math.ceil((nextMidnight - now) / 1000));
    throw new HttpError(429, `Daily agent chat limit reached (${cap}/day per IP); try again after 00:00 UTC.`, { retryAfterSec });
  }
  if (map.size > 5000) {
    for (const [k, v] of map) if (v.day !== day) map.delete(k);
  }
}

interface ParsedChatBody {
  messages: ChatInputMessage[];
  wallet?: string;
  watchlist?: string[];
}

function parseBody(body: Record<string, unknown>): ParsedChatBody {
  for (const k of Object.keys(body)) {
    if (!ALLOWED_TOP_FIELDS.has(k)) throw new HttpError(400, `Unknown field: ${k}`);
  }

  if (!Array.isArray(body.messages) || body.messages.length === 0) {
    throw new HttpError(400, "messages must be a non-empty array");
  }

  const normalized: ChatInputMessage[] = [];
  for (const item of body.messages) {
    if (item === null || typeof item !== "object" || Array.isArray(item)) {
      throw new HttpError(400, "Each message must be an object with role and content");
    }
    const obj = item as Record<string, unknown>;
    for (const k of Object.keys(obj)) {
      if (!ALLOWED_MSG_FIELDS.has(k)) throw new HttpError(400, `Unknown message field: ${k}`);
    }
    if (obj.role !== "user" && obj.role !== "assistant") {
      throw new HttpError(400, "Message role must be \"user\" or \"assistant\"");
    }
    if (typeof obj.content !== "string") {
      throw new HttpError(400, "Message content must be a string");
    }
    normalized.push({ role: obj.role, content: obj.content.slice(0, MAX_MESSAGE_CHARS) });
  }

  const messages = normalized.slice(-MAX_MESSAGES);
  if (!messages.some((m) => m.role === "user" && m.content.trim().length > 0)) {
    throw new HttpError(400, "messages must include at least one non-empty user message");
  }

  let wallet: string | undefined;
  if (body.wallet !== undefined && body.wallet !== null && body.wallet !== "") {
    if (typeof body.wallet !== "string" || !isSolanaAddress(body.wallet.trim())) {
      throw new HttpError(400, "wallet must be a valid Solana public key");
    }
    wallet = body.wallet.trim();
  }

  let watchlist: string[] | undefined;
  if (body.watchlist !== undefined && body.watchlist !== null) {
    if (!Array.isArray(body.watchlist)) {
      throw new HttpError(400, "watchlist must be an array of Solana mint addresses");
    }
    if (body.watchlist.length > MAX_WATCHLIST) {
      throw new HttpError(400, `watchlist may contain at most ${MAX_WATCHLIST} mints`);
    }
    const seen = new Set<string>();
    const list: string[] = [];
    for (const item of body.watchlist) {
      if (typeof item !== "string" || !isSolanaAddress(item.trim())) {
        throw new HttpError(400, "Every watchlist entry must be a valid Solana mint address");
      }
      const mint = item.trim();
      if (!seen.has(mint)) {
        seen.add(mint);
        list.push(mint);
      }
    }
    if (list.length > 0) watchlist = list;
  }

  return { messages, wallet, watchlist };
}

/** POST /api/agent/chat — streaming NDJSON (or ?stream=0 JSON {events}). */
export const handle: FeatureRoute = async (ctx, req, res, u) => {
  if (req.method !== "POST" || u.pathname !== "/api/agent/chat") return false;

  ctx.limit(req, "agent", PER_MIN_LIMIT);
  checkDailyIpCap(ctx, ctx.clientIp(req));

  const rawBody = await ctx.readJson(req, MAX_BODY_BYTES);
  const { messages, wallet, watchlist } = parseBody(rawBody);
  const stream = u.searchParams.get("stream") !== "0";

  if (!ctx.deps.llm) {
    const errEvent: ChatEvent = {
      type: "error",
      message: "Agent chat needs an LLM (LLM_API_KEY not configured)",
    };
    if (!stream) {
      ctx.send(res, 200, { events: [errEvent] });
      return true;
    }
    res.writeHead(200, {
      "content-type": "application/x-ndjson; charset=utf-8",
      "cache-control": "no-store",
      "x-accel-buffering": "no",
      "x-content-type-options": "nosniff",
      ...CORS_HEADERS,
    });
    res.write(ctx.scrub(JSON.stringify(errEvent)) + "\n");
    res.end();
    return true;
  }

  if (!stream) {
    const events: ChatEvent[] = [];
    await runChatAgent({
      route: ctx,
      llm: ctx.deps.llm,
      messages,
      wallet,
      watchlist,
      emit: (ev) => events.push(ev),
    });
    ctx.send(res, 200, { events });
    return true;
  }

  res.writeHead(200, {
    "content-type": "application/x-ndjson; charset=utf-8",
    "cache-control": "no-store",
    "x-accel-buffering": "no",
    "x-content-type-options": "nosniff",
    ...CORS_HEADERS,
  });
  res.flushHeaders?.();

  const clientAbort = new AbortController();
  const onClose = () => {
    if (!res.writableEnded) clientAbort.abort(new Error("Client disconnected"));
  };
  res.on("close", onClose);

  try {
    await runChatAgent({
      route: ctx,
      llm: ctx.deps.llm,
      messages,
      wallet,
      watchlist,
      signal: clientAbort.signal,
      emit: (ev) => {
        if (!res.writableEnded && !res.destroyed) {
          res.write(ctx.scrub(JSON.stringify(ev)) + "\n");
        }
      },
    });
  } finally {
    res.off("close", onClose);
    if (!res.writableEnded) res.end();
  }
  return true;
};
