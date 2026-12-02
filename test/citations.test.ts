import { describe, expect, it } from "vitest";
import { Ledger } from "../src/ledger.js";
import { enforceCitations, linkCitations } from "../src/render/citations.js";

function ledger() {
  const l = new Ledger();
  const s = l.addSource({ kind: "coingecko", label: "x", endpoint: "/x", url: "https://pro-api.coingecko.com/api/v3/x", fetchedAt: "t" });
  l.addFact(s.id, "Liquidity", 1200000, "$1.20M");
  return l;
}

describe("enforceCitations", () => {
  it("keeps cited figures and drops uncited ones", () => {
    const r = enforceCitations("Liquidity is $1.2M [F1]. Volume is $5M. The token looks fine.", ledger());
    expect(r.text).toContain("Liquidity is $1.2M [F1].");
    expect(r.text).not.toContain("$5M");
    expect(r.text).toContain("looks fine");
    expect(r.dropped).toHaveLength(1);
  });

  it("strips references to unknown facts and drops the sentence if it has numbers", () => {
    const r = enforceCitations("Holders are 500 [F99].", ledger());
    expect(r.text).toBe("");
    expect(r.dropped).toHaveLength(1);
  });

  it("does not treat list numbering as a figure", () => {
    const r = enforceCitations("1. Mint authority is revoked.", ledger());
    expect(r.dropped).toHaveLength(0);
  });
});

describe("linkCitations", () => {
  it("links [F#] to the source URL", () => {
    expect(linkCitations("ok [F1]", ledger())).toBe("ok [F1](https://pro-api.coingecko.com/api/v3/x)");
  });
});
