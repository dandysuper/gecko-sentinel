import { describe, expect, it } from "vitest";
import { SolanaClient, isSolanaAddress } from "../src/solana/client.js";
import { MINT, stubRpc } from "./fixtures/data.js";

describe("SolanaClient", () => {
  it("reports revoked authorities as null", async () => {
    const c = new SolanaClient("http://stub", stubRpc({ mintAuthority: null, freezeAuthority: null }));
    const r = await c.getMintAuthorities(MINT);
    expect(r.data.mintAuthority).toBeNull();
    expect(r.data.freezeAuthority).toBeNull();
    expect(r.data.decimals).toBe(6);
    expect(r.source.kind).toBe("solana-rpc");
  });

  it("reports active authorities", async () => {
    const c = new SolanaClient("http://stub", stubRpc({ mintAuthority: "Auth1111111111111111111111111111111111111", freezeAuthority: null }));
    expect((await c.getMintAuthorities(MINT)).data.mintAuthority).toMatch(/^Auth/);
  });

  it("treats a missing authority field as UNKNOWN (undefined), never as revoked", async () => {
    const c = new SolanaClient("http://stub", stubRpc({ mintAuthority: undefined, freezeAuthority: null }));
    const r = await c.getMintAuthorities(MINT);
    expect(r.data.mintAuthority).toBeUndefined();
    expect(r.data.freezeAuthority).toBeNull();
  });

  it("validates addresses", () => {
    expect(isSolanaAddress(MINT)).toBe(true);
    expect(isSolanaAddress("WOJAK")).toBe(false);
    expect(isSolanaAddress("0x1234")).toBe(false);
  });
});
