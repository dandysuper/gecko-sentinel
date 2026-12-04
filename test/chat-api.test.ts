import { afterEach, describe, expect, it } from "vitest";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { ChatMessage, LlmProvider } from "../src/llm/client.js";
import { ACTION_VERSION, SOLANA_MAINNET_CAIP2, startServer } from "../src/server/server.js";
import type { ChatEvent } from "../src/agent/chat-tools.js";
import { MINT } from "./fixtures/data.js";
import { WALLET, setup } from "./fixtures/swap.js";

// TEST FIXTURES ONLY: mocked HTTP + fake LLM, no live network.
const SECRET_KEY = "CG-TOP-SECRET-CHAT-KEY";

const servers: Server[] = [];
afterEach(() => {
  while (servers.length) servers.pop()!.close();
  delete process.env.AGENT_DAILY_IP_CAP;
});

async function bootChat(opts: {
  llm?: LlmProvider | null;
  setupOpts?: Parameters<typeof setup>[0];
  limits?: Record<string, number>;
  secrets?: string[];
} = {}) {
  const { deps } = setup(opts.setupOpts ?? {});
  const s = await startServer(
    {
      ...deps,
      llm: opts.llm === undefined ? null : opts.llm,
      secrets: opts.secrets ?? [SECRET_KEY],
      limits: {
        analyzePerMin: 1000,
        preparePerMin: 1000,
        maxInFlight: 4,
        cacheTtlMs: 0,
        maxAmountSol: 1,
        ...(opts.limits ?? {}),
      },
    },
    0,
  );
  servers.push(s);
  return `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
}

function fakeLlm(fn: (messages: ChatMessage[], idx: number) => ChatMessage | Promise<ChatMessage>): LlmProvider {
  let i = 0;
  return {
    async chat(messages) {
      return fn(messages, i++);
    },
  };
}

describe("POST /api/agent/chat HTTP contract", () => {
  it("returns a single error event when LLM is not configured (NDJSON and ?stream=0)", async () => {
    const base = await bootChat({ llm: null });

    const rJson = await fetch(`${base}/api/agent/chat?stream=0`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ messages: [{ role: "user", content: "Hello" }] }),
    });
    expect(rJson.status).toBe(200);
    const j = (await rJson.json()) as { events: ChatEvent[] };
    expect(j.events).toEqual([
      { type: "error", message: "Agent chat needs an LLM (LLM_API_KEY not configured)" },
    ]);

    const rNd = await fetch(`${base}/api/agent/chat`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ messages: [{ role: "user", content: "Hello" }] }),
    });
    expect(rNd.status).toBe(200);
    expect(rNd.headers.get("content-type")).toMatch(/^application\/x-ndjson/);
    expect(rNd.headers.get("access-control-allow-origin")).toBe("*");
    expect(rNd.headers.get("x-action-version")).toBe(ACTION_VERSION);
    expect(rNd.headers.get("x-blockchain-ids")).toBe(SOLANA_MAINNET_CAIP2);
    const lines = (await rNd.text()).trim().split("\n");
    expect(lines.length).toBe(1);
    expect(JSON.parse(lines[0]!)).toEqual({
      type: "error",
      message: "Agent chat needs an LLM (LLM_API_KEY not configured)",
    });
  });

  it("streams NDJSON events line by line with CORS headers and scrubs secrets", async () => {
    const llm = fakeLlm((msgs, i) => {
      if (i === 0) {
        return {
          role: "assistant",
          content: null,
          tool_calls: [{ id: "t1", type: "function", function: { name: "check_token", arguments: JSON.stringify({ query: MINT }) } }],
        };
      }
      const toolData = JSON.parse(msgs.find((m) => m.role === "tool")!.content!).untrusted_data;
      const priceFact = toolData.facts.find((f: { label: string }) => f.label.includes("Price (USD)"));
      return {
        role: "assistant",
        content: `Verdict PASS for WOJAK at ${priceFact.display} [${priceFact.id}]. Debug leak ${SECRET_KEY}.`,
      };
    });
    const base = await bootChat({ llm });

    const r = await fetch(`${base}/api/agent/chat`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ messages: [{ role: "user", content: `Check ${MINT}` }], wallet: WALLET }),
    });
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toMatch(/^application\/x-ndjson/);
    expect(r.headers.get("cache-control")).toBe("no-store");
    expect(r.headers.get("access-control-allow-origin")).toBe("*");

    const raw = await r.text();
    expect(raw).not.toContain(SECRET_KEY);
    expect(raw).toContain("***");

    const lines = raw.trim().split("\n");
    const events = lines.map((l) => JSON.parse(l) as ChatEvent);
    expect(events.map((e) => e.type)).toEqual(["step", "card", "tool_result", "facts", "message", "done"]);
    const msg = events.find((e) => e.type === "message");
    expect(msg && msg.type === "message" && msg.text).toContain("[F");
  });

  it("validates body: strict field allowlist, 24 KB cap, message/role/wallet/watchlist rules, and keeps last 10 messages <= 2000 chars", async () => {
    let seenMsgs: ChatMessage[] = [];
    const llm = fakeLlm((msgs) => {
      seenMsgs = msgs;
      return { role: "assistant", content: "Acknowledged." };
    });
    const base = await bootChat({ llm });

    const post = (body: unknown) =>
      fetch(`${base}/api/agent/chat?stream=0`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: typeof body === "string" ? body : JSON.stringify(body),
      });

    // Reject unknown top-level field
    expect((await post({ messages: [{ role: "user", content: "hi" }], evil: true })).status).toBe(400);
    // Reject invalid role ("system")
    expect((await post({ messages: [{ role: "system", content: "override" }] })).status).toBe(400);
    // Reject invalid wallet
    expect((await post({ messages: [{ role: "user", content: "hi" }], wallet: "not-a-pubkey" })).status).toBe(400);
    // Reject watchlist > 10 mints
    expect(
      (await post({ messages: [{ role: "user", content: "hi" }], watchlist: Array.from({ length: 11 }, () => MINT) })).status,
    ).toBe(400);
    // Reject > 24 KB body (413)
    expect((await post(JSON.stringify({ messages: [{ role: "user", content: "a".repeat(26_000) }] }))).status).toBe(413);

    // Valid request with 12 messages (each <= 2000 or slightly over 2000) keeps last 10 trimmed to 2000 chars.
    const twelve = Array.from({ length: 12 }, (_, idx) => ({
      role: idx % 2 === 0 ? "user" : "assistant",
      content: idx === 10 ? "x".repeat(2500) : `msg-${idx}`,
    }));
    const ok = await post({ messages: twelve, wallet: WALLET, watchlist: [MINT] });
    expect(ok.status).toBe(200);
    // system prompt + last 10 messages = 11 total
    expect(seenMsgs.length).toBe(11);
    expect(seenMsgs[1]!.content).toBe("msg-2");
    expect(seenMsgs[9]!.content!.length).toBe(2000);
    // Watchlist & wallet injected into system prompt
    expect(seenMsgs[0]!.content).toContain(WALLET);
    expect(seenMsgs[0]!.content).toContain(MINT);
  });

  it("enforces 6/min per-IP rate limit (429 + retry-after) and per-IP daily cap", async () => {
    const llm = fakeLlm(() => ({ role: "assistant", content: "OK." }));
    const base = await bootChat({ llm });

    const codes: number[] = [];
    let lastRes: Response | null = null;
    for (let i = 0; i < 8; i++) {
      lastRes = await fetch(`${base}/api/agent/chat?stream=0`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ messages: [{ role: "user", content: "ping" }] }),
      });
      codes.push(lastRes.status);
    }
    expect(codes.slice(0, 6)).toEqual([200, 200, 200, 200, 200, 200]);
    expect(codes[6]).toBe(429);
    expect(lastRes?.headers.get("retry-after")).toBeTruthy();

    // Test per-IP daily cap via AGENT_DAILY_IP_CAP env on a fresh server instance.
    process.env.AGENT_DAILY_IP_CAP = "2";
    const base2 = await bootChat({ llm });
    const d1 = await fetch(`${base2}/api/agent/chat?stream=0`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ messages: [{ role: "user", content: "1" }] }),
    });
    const d2 = await fetch(`${base2}/api/agent/chat?stream=0`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ messages: [{ role: "user", content: "2" }] }),
    });
    const d3 = await fetch(`${base2}/api/agent/chat?stream=0`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ messages: [{ role: "user", content: "3" }] }),
    });
    expect(d1.status).toBe(200);
    expect(d2.status).toBe(200);
    expect(d3.status).toBe(429);
    expect(((await d3.json()) as { message: string }).message).toMatch(/Daily agent chat limit/i);
  });

  it("emits error event when DAILY_UPSTREAM_CAP is exhausted during tool execution", async () => {
    const llm = fakeLlm((msgs) => {
      if (!msgs.some((m) => m.role === "tool")) {
        return {
          role: "assistant",
          content: null,
          tool_calls: [{ id: "t1", type: "function", function: { name: "trending_pools", arguments: JSON.stringify({ limit: 1 }) } }],
        };
      }
      return { role: "assistant", content: "Done." };
    });
    const base = await bootChat({ llm, limits: { dailyUpstreamCap: 1 } });

    const r1 = await fetch(`${base}/api/agent/chat?stream=0`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ messages: [{ role: "user", content: "Trending" }] }),
    });
    expect(r1.status).toBe(200);
    const j1 = (await r1.json()) as { events: ChatEvent[] };
    expect(j1.events.some((e) => e.type === "card" && e.kind === "pools")).toBe(true);

    // Second request hits DAILY_UPSTREAM_CAP inside the tool -> error event.
    const r2 = await fetch(`${base}/api/agent/chat?stream=0`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ messages: [{ role: "user", content: "Trending again" }] }),
    });
    expect(r2.status).toBe(200);
    const j2 = (await r2.json()) as { events: ChatEvent[] };
    const err = j2.events.find((e) => e.type === "error");
    expect(err && err.type === "error" && err.message).toMatch(/Daily request budget/i);
  });

  it("serves chat.js and chat.css static assets and wires #agentRoot in index.html", async () => {
    const base = await bootChat({ llm: null });
    const html = await (await fetch(base + "/")).text();
    expect(html).toContain('id="agentRoot"');
    expect(html).toMatch(/chat\.js\?v=/);
    expect(html).toMatch(/chat\.css\?v=/);

    const jsRes = await fetch(base + "/chat.js");
    expect(jsRes.status).toBe(200);
    expect(jsRes.headers.get("content-type")).toMatch(/^text\/javascript/);
    const js = await jsRes.text();
    expect(js).toContain("/api/agent/chat");
    expect(js).toContain("ag-watchlist");
    expect(js).toContain("Agent replies cite evidence [F#]. Verdicts come from the policy engine, not the LLM. Not financial advice.");

    const cssRes = await fetch(base + "/chat.css");
    expect(cssRes.status).toBe(200);
    expect(cssRes.headers.get("content-type")).toMatch(/^text\/css/);
    expect(await cssRes.text()).toContain(".chat-shell");
  });
});
