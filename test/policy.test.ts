import { describe, expect, it } from "vitest";
import { Ledger } from "../src/ledger.js";
import { DEFAULT_POLICY, evaluatePolicy, parsePolicy, priceDeviationPct, renderPolicy } from "../src/policy/policy.js";
import type { Signals } from "../src/agent/tools.js";

// TEST FIXTURE values only (not live data).
function ledgerWith(): { ledger: Ledger; quoteId: string } {
  const l = new Ledger();
  const s = l.addSource({ kind: "coingecko", label: "fixture", endpoint: "/fixture", url: "https://example.test/fixture", fetchedAt: "2026-12-02T00:00:00Z" });
  const r = l.addSource({ kind: "solana-rpc", label: "fixture rpc", endpoint: "getAccountInfo", url: "solana-rpc:fixture", fetchedAt: "2026-12-02T00:00:00Z" });
  l.addFact(r.id, "Mint authority (Solana RPC)", "revoked", "revoked");
  l.addFact(r.id, "Freeze authority (Solana RPC)", "revoked", "revoked");
  l.addFact(s.id, "Top-10 holders share", 20, "20%");
  l.addFact(s.id, "Liquidity across listed pools", 100_000, "$100K");
  l.addFact(s.id, "GeckoTerminal score", 70, "70/100");
  l.addFact(s.id, "Price (USD)", 1, "$1");
  const j = l.addSource({ kind: "jupiter", label: "fixture quote", endpoint: "/quote", url: "https://example.test/quote", fetchedAt: "2026-12-02T00:00:00Z" });
  const q = l.addFact(j.id, "Quote price (USD)", 1.01, "$1.01");
  return { ledger: l, quoteId: q.id };
}

const clean: Signals = { mintAuthorityActive: false, freezeAuthorityActive: false, top10HolderPct: 20, totalLiquidityUsd: 100_000, gtScore: 70, priceUsd: 1, topPoolAgeHours: 500 };

describe("policy engine", () => {
  it("PASSes a clean token and marks price deviation pending without a quote", () => {
    const { ledger } = ledgerWith();
    const r = evaluatePolicy(clean, ledger);
    expect(r.verdict).toBe("PASS");
    expect(r.rules.find((x) => x.rule === "price_deviation")?.status).toBe("pending");
  });

  it("every decided rule cites both the observation and the user's threshold", () => {
    const { ledger, quoteId } = ledgerWith();
    const r = evaluatePolicy(clean, ledger, DEFAULT_POLICY, { quote: { priceUsd: 1.01, factIds: [quoteId] } });
    for (const rule of r.rules) {
      expect(rule.factIds.length).toBeGreaterThan(0);
      for (const id of rule.factIds) expect(ledger.fact(id)).toBeDefined();
    }
    const top10 = r.rules.find((x) => x.rule === "top10_holders")!;
    expect(top10.factIds.map((i) => ledger.fact(i)!.label)).toEqual(["Top-10 holders share", "Policy: max top-10 holder share"]);
    expect(ledger.sources.some((s) => s.kind === "policy")).toBe(true);
  });

  it("BLOCKs an active mint authority", () => {
    const { ledger } = ledgerWith();
    const r = evaluatePolicy({ ...clean, mintAuthorityActive: true }, ledger);
    expect(r.verdict).toBe("BLOCK");
    expect(r.rules.find((x) => x.rule === "mint_authority")?.status).toBe("block");
  });

  it("BLOCKs an active freeze authority and a honeypot", () => {
    const { ledger } = ledgerWith();
    expect(evaluatePolicy({ ...clean, freezeAuthorityActive: true }, ledger).verdict).toBe("BLOCK");
    expect(evaluatePolicy({ ...clean, isHoneypot: true }, ledgerWith().ledger).verdict).toBe("BLOCK");
  });

  it("WARNs between the warn and max holder thresholds, BLOCKs above max", () => {
    expect(evaluatePolicy({ ...clean, top10HolderPct: 40 }, ledgerWith().ledger).verdict).toBe("WARN");
    expect(evaluatePolicy({ ...clean, top10HolderPct: 50 }, ledgerWith().ledger).verdict).toBe("WARN"); // inclusive max
    expect(evaluatePolicy({ ...clean, top10HolderPct: 50.01 }, ledgerWith().ledger).verdict).toBe("BLOCK");
  });

  it("BLOCKs low liquidity and low GT score", () => {
    expect(evaluatePolicy({ ...clean, totalLiquidityUsd: 24_999 }, ledgerWith().ledger).verdict).toBe("BLOCK");
    expect(evaluatePolicy({ ...clean, gtScore: 49.9 }, ledgerWith().ledger).verdict).toBe("BLOCK");
  });

  it("missing required evidence BLOCKs by default, WARNs when the user opts in", () => {
    const missing = { ...clean, mintAuthorityActive: undefined };
    const r = evaluatePolicy(missing, ledgerWith().ledger);
    expect(r.verdict).toBe("BLOCK");
    expect(r.rules.find((x) => x.rule === "mint_authority")?.status).toBe("missing");
    expect(evaluatePolicy(missing, ledgerWith().ledger, { ...DEFAULT_POLICY, onMissing: "warn" }).verdict).toBe("WARN");
  });

  it("checks quote deviation against the CoinGecko price", () => {
    const { ledger, quoteId } = ledgerWith();
    expect(priceDeviationPct(1.05, 1)).toBeCloseTo(5);
    expect(evaluatePolicy(clean, ledger, DEFAULT_POLICY, { quote: { priceUsd: 1.02, factIds: [quoteId] } }).verdict).toBe("PASS");
    const r = evaluatePolicy(clean, ledgerWith().ledger, DEFAULT_POLICY, { quote: { priceUsd: 1.05, factIds: [quoteId] } });
    expect(r.verdict).toBe("BLOCK");
    expect(r.rules.find((x) => x.rule === "price_deviation")?.status).toBe("block");
  });

  it("warns on a young pool", () => {
    expect(evaluatePolicy({ ...clean, topPoolAgeHours: 3 }, ledgerWith().ledger).verdict).toBe("WARN");
  });

  it("parses a user policy and rejects bad input", () => {
    const p = parsePolicy({ maxTop10HolderPct: 30, warnTop10HolderPct: 20, onMissing: "warn" });
    expect(p.maxTop10HolderPct).toBe(30);
    expect(p.minGtScore).toBe(DEFAULT_POLICY.minGtScore);
    expect(() => parsePolicy({ nope: 1 })).toThrow(/Unknown/);
    expect(() => parsePolicy({ minGtScore: "50" })).toThrow(/number/);
    expect(() => parsePolicy({ requireMintRevoked: "yes" })).toThrow(/boolean/);
    expect(() => parsePolicy({ warnTop10HolderPct: 90 })).toThrow(/<=/);
  });

  it("renders a refusal line on BLOCK", () => {
    const r = evaluatePolicy({ ...clean, mintAuthorityActive: true }, ledgerWith().ledger);
    expect(renderPolicy(r).join("\n")).toContain("will not build a swap");
  });
});
