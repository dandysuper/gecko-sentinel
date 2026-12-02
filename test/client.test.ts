import { describe, expect, it, vi } from "vitest";
import { CoinGeckoClient, CoinGeckoError } from "../src/coingecko/client.js";

const ok = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });

describe("CoinGeckoClient", () => {
  it("sends the pro key as a header and never in the URL", async () => {
    const calls: { url: string; headers: Record<string, string> }[] = [];
    const fetch = vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url, headers: init?.headers as Record<string, string> });
      return ok({ a: 1 });
    });
    const c = new CoinGeckoClient({ apiKey: "SECRET", fetch, minIntervalMs: 0 });
    const r = await c.get("/search", { query: "sol" });
    expect(calls[0]?.headers["x-cg-pro-api-key"]).toBe("SECRET");
    expect(calls[0]?.url).not.toContain("SECRET");
    expect(r.source.url).toBe("https://pro-api.coingecko.com/api/v3/search?query=sol");
    expect(JSON.stringify(r.source)).not.toContain("SECRET");
  });

  it("uses the demo header for demo keys", async () => {
    const calls: Record<string, string>[] = [];
    const fetch = async (_u: string, init?: RequestInit) => (calls.push(init?.headers as Record<string, string>), ok({}));
    await new CoinGeckoClient({ apiKey: "k", keyType: "demo", fetch, minIntervalMs: 0 }).get("/x");
    expect(calls[0]?.["x-cg-demo-api-key"]).toBe("k");
  });

  it("retries 429 honouring Retry-After, then succeeds", async () => {
    const sleeps: number[] = [];
    let n = 0;
    const fetch = async () => (++n < 3 ? new Response("slow down", { status: 429, headers: { "retry-after": "2" } }) : ok({ done: true }));
    const c = new CoinGeckoClient({ apiKey: "k", fetch, minIntervalMs: 0, sleep: async (ms) => void sleeps.push(ms) });
    const r = await c.get<{ done: boolean }>("/x");
    expect(r.data.done).toBe(true);
    expect(n).toBe(3);
    expect(sleeps.filter((s) => s === 2000)).toHaveLength(2);
  });

  it("does not retry 4xx and throws a typed error", async () => {
    let n = 0;
    const fetch = async () => (n++, new Response("nope", { status: 401 }));
    const c = new CoinGeckoClient({ apiKey: "k", fetch, minIntervalMs: 0, sleep: async () => {} });
    await expect(c.get("/x")).rejects.toBeInstanceOf(CoinGeckoError);
    expect(n).toBe(1);
  });

  it("gives up after maxRetries on 5xx", async () => {
    let n = 0;
    const fetch = async () => (n++, new Response("boom", { status: 503 }));
    const c = new CoinGeckoClient({ apiKey: "k", fetch, minIntervalMs: 0, maxRetries: 2, sleep: async () => {} });
    await expect(c.get("/x")).rejects.toThrow(/503/);
    expect(n).toBe(3);
  });

  it("fails clearly without a key", async () => {
    const c = new CoinGeckoClient({ apiKey: undefined, fetch: async () => ok({}) });
    await expect(c.get("/x")).rejects.toThrow(/COINGECKO_API_KEY/);
  });

  it("keyless mode maps /onchain paths to the public API and sends no key header", async () => {
    const seen: { url: string; headers: Record<string, string> }[] = [];
    const fetch = async (u: string, i?: RequestInit) => {
      seen.push({ url: u, headers: (i?.headers ?? {}) as Record<string, string> });
      return ok({ data: {} });
    };
    const c = new CoinGeckoClient({ apiKey: undefined, keyType: "keyless", fetch, minIntervalMs: 0 });
    const r = await c.get("/onchain/networks/solana/tokens/abc/info", {}, "/onchain/networks/{network}/tokens/{address}/info");
    expect(seen[0]!.url).toBe("https://api.geckoterminal.com/api/v2/networks/solana/tokens/abc/info");
    expect(Object.keys(seen[0]!.headers).some((h) => h.startsWith("x-cg-"))).toBe(false);
    expect(r.source.label).toContain("GeckoTerminal public API");
    await expect(c.get("/coins/bitcoin")).rejects.toThrow(/needs a CoinGecko API key/);
    expect(seen).toHaveLength(1);
  });
});
