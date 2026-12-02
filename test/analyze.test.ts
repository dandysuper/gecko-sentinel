import { describe, expect, it } from "vitest";
import { CoinGeckoClient } from "../src/coingecko/client.js";
import { CoinGeckoApi } from "../src/coingecko/endpoints.js";
import { SolanaClient } from "../src/solana/client.js";
import { analyzeToken } from "../src/agent/analyze.js";
import type { LlmProvider } from "../src/llm/client.js";
import { DEFAULT_POLICY } from "../src/policy/policy.js";
import { MINT, mockFetch, stubRpc } from "./fixtures/data.js";

function deps(rpc = { mintAuthority: null as string | null | undefined, freezeAuthority: null as string | null | undefined }, calls: { url: string; headers: Record<string, string> }[] = []) {
  const cg = new CoinGeckoApi(new CoinGeckoClient({ apiKey: "TESTKEY", fetch: mockFetch({}, calls), minIntervalMs: 0, sleep: async () => {} }));
  return { cg, sol: new SolanaClient("http://stub", stubRpc(rpc)), now: () => new Date("2026-12-02T00:00:00Z") };
}

describe("analyzeToken (no LLM)", () => {
  it("builds a memo where every figure row has a source and a link", async () => {
    const r = await analyzeToken(deps(), MINT);
    expect(r.memo).toContain("# ApeGuard risk memo: Wojak (WOJAK)");
    expect(r.memo).toContain("$2.11M"); // FDV
    expect(r.memo).toContain("Top-10 holders share");
    expect(r.memo).toContain("Mint authority (Solana RPC)");
    expect(r.memo).toContain("## Sources");
    // every figure row carries a markdown link to its source URL
    const rows = r.memo.split("\n").filter((l) => /^\| \[F\d+\]\(/.test(l));
    expect(rows.length).toBeGreaterThan(15);
    // no secrets leak into the memo
    expect(r.memo).not.toContain("TESTKEY");
  });

  it("computes top-10 holder share from the holder list", async () => {
    const r = await analyzeToken(deps(), MINT);
    expect(r.memo).toMatch(/Top-10 holders share \| 44\.75%/);
    expect(r.flags.some((f) => f.text.includes("40%"))).toBe(true);
  });

  it("flags an active mint authority as HIGH risk", async () => {
    const r = await analyzeToken(deps({ mintAuthority: "AuthXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX", freezeAuthority: null }), MINT);
    expect(r.memo).toContain("Risk: **HIGH**");
    expect(r.memo).toContain("Mint authority is still active");
  });

  it("flags CoinGecko vs RPC authority mismatch", async () => {
    const r = await analyzeToken(deps({ mintAuthority: "AuthXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX", freezeAuthority: null }), MINT);
    expect(r.flags.some((f) => f.text.includes("disagree"))).toBe(true);
  });

  it("resolves a ticker through search + coin detail", async () => {
    const r = await analyzeToken(deps(), "wojak");
    expect(r.mint).toBe(MINT);
  });

  it("sends the key only in the header", async () => {
    const calls: { url: string; headers: Record<string, string> }[] = [];
    await analyzeToken(deps(undefined, calls), MINT);
    expect(calls.length).toBeGreaterThan(5);
    for (const c of calls) {
      expect(c.url).not.toContain("TESTKEY");
      expect(c.headers["x-cg-pro-api-key"]).toBe("TESTKEY");
    }
  });
});

describe("analyzeToken (with LLM)", () => {
  it("keeps cited sentences and drops uncited figures", async () => {
    const llm: LlmProvider = {
      async chat() {
        return { role: "assistant", content: "Price is $0.0021 [F2]. Daily volume hit $999M. Authorities look clean." };
      },
    };
    const r = await analyzeToken({ ...deps(), llm }, MINT);
    expect(r.memo).toContain("## Summary");
    expect(r.memo).toContain("Price is $0.0021");
    expect(r.memo).not.toContain("$999M");
    expect(r.dropped).toHaveLength(1);
  });

  it("falls back gracefully when the LLM fails", async () => {
    const llm: LlmProvider = { async chat() { throw new Error("rate limited"); } };
    const r = await analyzeToken({ ...deps(), llm }, MINT);
    expect(r.memo).toContain("LLM summary skipped");
    expect(r.memo).toContain("## Figures");
  });
});

describe("analyzeToken policy wiring (fixtures)", () => {
  it("adds a cited policy verdict to the memo", async () => {
    const r = await analyzeToken(deps(), MINT);
    // fixture: top-10 share 44.75% sits between warn (35%) and max (50%)
    expect(r.policy.verdict).toBe("WARN");
    expect(r.memo).toContain("## ApeGuard policy verdict: **WARN**");
    expect(r.memo).toContain("Policy: **WARN**");
    expect(r.memo).toMatch(/`top10_holders`: .*\[F\d+\]\(/);
  });

  it("BLOCKs and refuses when the mint authority is active", async () => {
    const r = await analyzeToken(deps({ mintAuthority: "AuthXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX", freezeAuthority: null }), MINT);
    expect(r.policy.verdict).toBe("BLOCK");
    expect(r.memo).toContain("will not build a swap");
  });

  it("gives the LLM the verdict and still enforces citations", async () => {
    let prompt = "";
    const llm: LlmProvider = {
      async chat(messages) {
        prompt = messages.map((m) => m.content).join("\n");
        return { role: "assistant", content: "Verdict: WARN because holder concentration is high [F1]. It will moon 1000x." };
      },
    };
    const r = await analyzeToken({ ...deps(), llm }, MINT);
    expect(prompt).toContain("The deterministic policy engine already decided: WARN");
    expect(prompt).toContain("Policy: max top-10 holder share");
    expect(r.narrated).toBe(true);
    expect(r.memo).not.toContain("1000x");
    expect(r.dropped).toEqual(["It will moon 1000x."]);
  });
});

describe("top-10 share fallback (fixtures)", () => {
  it("uses token-info distribution when the top_holders list is unavailable", async () => {
    const cg = new CoinGeckoApi(
      new CoinGeckoClient({
        apiKey: "TESTKEY",
        minIntervalMs: 0,
        sleep: async () => {},
        fetch: async (u, i) => {
          if (u.includes("/top_holders")) return new Response("{}", { status: 401 });
          if (u.includes("/info")) {
            const r = await mockFetch({})(u, i);
            const j = (await r.json()) as { data: { attributes: { holders: Record<string, unknown> } } };
            j.data.attributes.holders.distribution_percentage = { top_10: "61.5" };
            return new Response(JSON.stringify(j), { status: 200, headers: { "content-type": "application/json" } });
          }
          return mockFetch({})(u, i);
        },
      }),
    );
    const r = await analyzeToken({ ...deps(), cg }, MINT);
    expect(r.memo).toMatch(/Top-10 holders share \| 61\.50%.*distribution_percentage\.top_10/);
    expect(r.policy.verdict).toBe("BLOCK");
  });
});

describe("unknown authorities (fixtures)", () => {
  it("missing mint authority field => data gap => BLOCK, not 'revoked'", async () => {
    const r = await analyzeToken(deps({ mintAuthority: undefined, freezeAuthority: null }), MINT);
    expect(r.policy.verdict).toBe("BLOCK");
    const rule = r.policy.rules.find((x) => x.rule === "mint_authority")!;
    expect(rule.status).toBe("missing");
    expect(rule.factIds.length).toBe(1);
    expect(r.memo).toMatch(/Mint authority \(Solana RPC\) \| unknown/);
    expect(r.memo).not.toMatch(/Mint authority \(Solana RPC\) \| revoked/);
    expect(r.memo).toContain("mint authority field missing in RPC response");
    expect(r.policy.rules.find((x) => x.rule === "freeze_authority")?.status).toBe("pass");
  });

  it("missing freeze authority field => BLOCK by default, WARN if the user opts in", async () => {
    const d = deps({ mintAuthority: null, freezeAuthority: undefined });
    expect((await analyzeToken(d, MINT)).policy.verdict).toBe("BLOCK");
    const w = await analyzeToken({ ...d, policy: { ...DEFAULT_POLICY, onMissing: "warn" } }, MINT);
    expect(w.policy.rules.find((x) => x.rule === "freeze_authority")?.status).toBe("missing");
    expect(w.policy.verdict).toBe("WARN");
  });
});

describe("Analyst-only evidence (TEST FIXTURES)", () => {
  it("records holder trend, top traders and OHLCV facts with sources", async () => {
    const r = await analyzeToken(deps(), MINT);
    expect(r.memo).toMatch(/Holder count change over 7d \| -0\.50%/);
    expect(r.memo).toMatch(/Top traders combined realized PnL \| \$71\.00K/);
    expect(r.memo).toContain("Top traders that sold at least what they bought | 3 of 3");
    expect(r.memo).toMatch(/Max peak-to-trough drop \(4d\) \| 7\d\.\d+%/);
    expect(r.memo).toContain("/onchain/networks/{network_id}/tokens/{token_address}/top_traders");
    expect(r.flags.some((f) => f.text.includes("peak-to-trough"))).toBe(true);
  });

  it("warns when the holder base shrinks past the policy limit", async () => {
    const fx = { [`/onchain/networks/solana/tokens/${MINT}/holders_chart`]: { data: { attributes: { token_holders_list: [["a", 1000], ["b", 800]] } } } };
    const cg = new CoinGeckoApi(new CoinGeckoClient({ apiKey: "TESTKEY", fetch: mockFetch(fx), minIntervalMs: 0, sleep: async () => {} }));
    const r = await analyzeToken({ ...deps(), cg }, MINT);
    expect(r.policy.rules.find((x) => x.rule === "holder_trend")?.status).toBe("warn");
  });

  it("missing Analyst data is a data gap but does not BLOCK the optional trend rule", async () => {
    const cg = new CoinGeckoApi(new CoinGeckoClient({ apiKey: undefined, keyType: "keyless", fetch: mockFetch(), minIntervalMs: 0, sleep: async () => {} }));
    const r = await analyzeToken({ ...deps(), cg }, MINT);
    expect(r.memo).toMatch(/holders_chart failed: .*needs a CoinGecko API key/);
    expect(r.policy.rules.find((x) => x.rule === "holder_trend")).toBeUndefined();
  });
});

describe("partial-day OHLCV candle (TEST FIXTURES)", () => {
  it("marks today's candle partial and reports the median of complete days separately", async () => {
    const r = await analyzeToken(deps(), MINT); // deps() clock = 2026-12-02T00:00Z = start of the newest candle
    expect(r.memo).toMatch(/Today's volume so far \(OHLCV, PARTIAL day\) \| \$1\.00K so far today \(partial day/);
    expect(r.memo).toMatch(/Median full-day volume \(OHLCV, 3 complete days\) \| \$3\.00K/);
    expect(r.memo).not.toMatch(/\| Latest daily volume \(OHLCV\)/);
  });

  it("an older newest candle is complete, not partial", async () => {
    const d = deps();
    const r = await analyzeToken({ ...d, now: () => new Date("2026-12-05T00:00:00Z") }, MINT);
    expect(r.memo).toMatch(/\| Latest daily volume \(OHLCV\) \| \$1\.00K/);
    expect(r.memo).not.toContain("PARTIAL day");
  });

  it("drops LLM sentences that compare or infer from the partial candle, keeps 'so far' statements", async () => {
    const probe = await analyzeToken(deps(), MINT);
    const partialId = probe.memo.match(/\[(F\d+)\]\([^)]*\) \| Today's volume so far/)![1];
    const medianId = probe.memo.match(/\[(F\d+)\]\([^)]*\) \| Median full-day volume/)![1];
    const llm: LlmProvider = {
      async chat() {
        return {
          role: "assistant",
          content: `Volume is thin today versus the median [${partialId}] [${medianId}]. Volume so far today is $1.00K, a partial day [${partialId}]. Median complete-day volume is $3.00K [${medianId}].`,
        };
      },
    };
    const r = await analyzeToken({ ...deps(), llm }, MINT);
    expect(r.dropped).toEqual([`Volume is thin today versus the median [${partialId}] [${medianId}].`]);
    expect(r.memo).toContain("Volume so far today is $1.00K, a partial day");
    expect(r.memo).not.toContain("thin today");
  });
});
