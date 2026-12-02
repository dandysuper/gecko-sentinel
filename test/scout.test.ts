import { describe, expect, it } from "vitest";
import { CoinGeckoClient } from "../src/coingecko/client.js";
import { CoinGeckoApi } from "../src/coingecko/endpoints.js";
import { SolanaClient } from "../src/solana/client.js";
import { postTelegram, renderBrief, runScout } from "../src/scout/scout.js";
import { mockFetch, stubRpc } from "./fixtures/data.js";

const mk = (rpc: { mintAuthority: string | null; freezeAuthority: string | null }) => ({
  cg: new CoinGeckoApi(new CoinGeckoClient({ apiKey: "k", fetch: mockFetch(), minIntervalMs: 0 })),
  sol: new SolanaClient("http://stub", stubRpc(rpc)),
});

describe("scout", () => {
  it("filters pools below the liquidity floor and verifies authorities via RPC", async () => {
    const b = await runScout(mk({ mintAuthority: null, freezeAuthority: null }), { minLiquidityUsd: 5000, maxPools: 10, now: () => new Date("2026-12-02T04:00:00Z") });
    expect(b.scanned).toBe(2);
    expect(b.entries).toHaveLength(1);
    expect(b.entries[0]?.line).toContain("NEWA / SOL");
    expect(b.entries[0]?.line).toContain("mint revoked");
    expect(b.entries[0]?.risk).toBe("LOW");
  });

  it("marks active mint authority HIGH", async () => {
    const b = await runScout(mk({ mintAuthority: "Auth1111111111111111111111111111111111111", freezeAuthority: null }), { minLiquidityUsd: 5000, maxPools: 10 });
    expect(b.entries[0]?.risk).toBe("HIGH");
  });

  it("renders a brief where every line cites sources and URLs are listed", async () => {
    const b = await runScout(mk({ mintAuthority: null, freezeAuthority: null }), { minLiquidityUsd: 5000, maxPools: 10 });
    const text = renderBrief(b);
    expect(text).toMatch(/1\. NEWA \/ SOL.*\[S\d\]/);
    expect(text).toContain("https://pro-api.coingecko.com/api/v3/onchain/networks/solana/new_pools");
    expect(text).toContain("solana-rpc:getAccountInfo/");
  });

  it("posts to Telegram", async () => {
    let body = "";
    await postTelegram({ token: "T", chatId: "1" }, "hello", (async (_u: string, i: RequestInit) => ((body = String(i.body)), new Response("{}"))) as never);
    expect(JSON.parse(body)).toMatchObject({ chat_id: "1", text: "hello" });
  });
});
