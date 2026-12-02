import { describe, expect, it } from "vitest";
import { ComputeBudgetProgram, PublicKey, SystemProgram, TransactionInstruction, TransactionMessage, VersionedTransaction } from "@solana/web3.js";
import { CoinGeckoClient } from "../src/coingecko/client.js";
import { CoinGeckoApi } from "../src/coingecko/endpoints.js";
import { SolanaClient } from "../src/solana/client.js";
import { JupiterClient, WSOL_MINT } from "../src/jupiter/client.js";
import { prepareSwap, type SwapRpc } from "../src/swap/prepare.js";
import { ATA_PROGRAM, JUPITER_V6_PROGRAM, TOKEN_PROGRAM, deriveAta, verifyUnsignedSwap } from "../src/swap/verify.js";
import { MINT, mockFetch } from "./fixtures/data.js";
import { FAIR_OUT, FIX, LAMPORTS, MIN_OUT, WALLET, buildTx, outAta, pk, setup, wsolAta } from "./fixtures/swap.js";

const intent = { wallet: WALLET, mint: MINT, wsolMint: WSOL_MINT, lamportsIn: LAMPORTS };

describe("verifyUnsignedSwap (TEST FIXTURE transactions)", () => {
  it("accepts the expected unsigned swap shape", () => {
    const r = verifyUnsignedSwap(buildTx(), intent);
    expect(r.problems).toEqual([]);
    expect(r.ok).toBe(true);
    expect(r.userOutAta).toBe(outAta);
  });
  it("rejects a substituted fee payer", () => {
    const r = verifyUnsignedSwap(buildTx({ payer: PublicKey.unique().toBase58() }), intent);
    expect(r.ok).toBe(false);
    expect(r.problems.join()).toMatch(/fee payer/);
  });
  it("rejects a SOL transfer to someone else's account and a wrong amount", () => {
    expect(verifyUnsignedSwap(buildTx({ transferTo: PublicKey.unique().toBase58() }), intent).problems.join()).toMatch(/own wSOL account/);
    expect(verifyUnsignedSwap(buildTx({ amount: LAMPORTS + 1n }), intent).problems.join()).toMatch(/approved amount/);
  });
  it("rejects an extra drain transfer, token approve and unknown programs", () => {
    const drain = SystemProgram.transfer({ fromPubkey: pk(WALLET), toPubkey: PublicKey.unique(), lamports: 5n });
    expect(verifyUnsignedSwap(buildTx({ extra: [drain] }), intent).ok).toBe(false);
    const approve = new TransactionInstruction({ programId: pk(TOKEN_PROGRAM), keys: [{ pubkey: pk(outAta), isSigner: false, isWritable: true }], data: Buffer.from([4, 1, 0, 0, 0, 0, 0, 0, 0]) });
    expect(verifyUnsignedSwap(buildTx({ extra: [approve] }), intent).problems.join()).toMatch(/token instruction 4/);
    const unk = new TransactionInstruction({ programId: PublicKey.unique(), keys: [], data: Buffer.alloc(0) });
    expect(verifyUnsignedSwap(buildTx({ extra: [unk] }), intent).problems.join()).toMatch(/unknown program/);
  });
  it("allows extra ATA creation owned by the user (any mint), rejects other owners and too many", () => {
    const mk = (owner: string, mint: string) => new TransactionInstruction({ programId: pk(ATA_PROGRAM), keys: [{ pubkey: pk(WALLET), isSigner: true, isWritable: true }, { pubkey: PublicKey.unique(), isSigner: false, isWritable: true }, { pubkey: pk(owner), isSigner: false, isWritable: false }, { pubkey: pk(mint), isSigner: false, isWritable: false }, { pubkey: SystemProgram.programId, isSigner: false, isWritable: false }, { pubkey: pk(TOKEN_PROGRAM), isSigner: false, isWritable: false }], data: Buffer.from([1]) });
    expect(verifyUnsignedSwap(buildTx({ extra: [mk(WALLET, PublicKey.unique().toBase58())] }), intent).ok).toBe(true);
    expect(verifyUnsignedSwap(buildTx({ extra: [mk(PublicKey.unique().toBase58(), MINT)] }), intent).problems.join()).toMatch(/not for the user's own/);
    const many = [1, 2, 3].map(() => mk(WALLET, PublicKey.unique().toBase58()));
    expect(verifyUnsignedSwap(buildTx({ extra: many }), intent).problems.join()).toMatch(/more than 3 ATA/);
  });
  it("rejects a transaction without a Jupiter route and garbage input", () => {
    expect(verifyUnsignedSwap(buildTx({ skipJupiter: true }), intent).problems.join()).toMatch(/no Jupiter route/);
    expect(verifyUnsignedSwap("not-a-tx", intent).ok).toBe(false);
  });
});

const I = { wallet: WALLET, mint: MINT, amountSol: 0.1 };

describe("prepareSwap gate (TEST FIXTURES)", () => {
  it("prepares an unsigned transaction only after PASS + verification + simulation", async () => {
    const { deps, log } = setup();
    const r = await prepareSwap(I, deps);
    expect(r.status).toBe("prepared");
    if (r.status !== "prepared") return;
    expect(r.analysis.policy.verdict).toBe("PASS");
    expect(r.unsignedTransaction).toBeTruthy();
    expect(r.expiresAt).toBe("2026-12-02T00:00:30.000Z");
    expect(r.approvalHash).toMatch(/^[0-9a-f]{64}$/);
    expect(r.simulation.minOutRaw).toBe(String(MIN_OUT));
    expect(log).toEqual(["quote", "swap:wallet-ok", "simulate"]);
    // signature slot stays zeroed: ApeGuard never signs
    const tx = VersionedTransaction.deserialize(Buffer.from(r.unsignedTransaction, "base64"));
    expect(tx.signatures.every((s) => s.every((b) => b === 0))).toBe(true);
  });

  it("refuses without building when the policy is WARN (fixture top-10 share 44.75%) - no swap call is made", async () => {
    const base = setup();
    const cg = new CoinGeckoApi(new CoinGeckoClient({ apiKey: "T", fetch: mockFetch({ [`/onchain/simple/networks/solana/token_price/${WSOL_MINT}`]: FIX[`/onchain/simple/networks/solana/token_price/${WSOL_MINT}`] }), minIntervalMs: 0, sleep: async () => {} }));
    const r = await prepareSwap(I, { ...base.deps, cg });
    expect(r.status).toBe("refused");
    if (r.status === "refused") expect(r.reasons[0]).toMatch(/verdict is WARN/);
    expect(base.log).not.toContain("swap:wallet-ok");
  });

  it("refuses a BLOCKed token (active mint authority) and never builds", async () => {
    const { deps, log } = setup({ rpcAuth: { mintAuthority: "AuthXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX", freezeAuthority: null } });
    const r = await prepareSwap(I, deps);
    expect(r.status).toBe("refused");
    if (r.status === "refused") {
      expect(r.reasons[0]).toMatch(/verdict is BLOCK/);
      expect(r.factIds.length).toBeGreaterThan(0);
    }
    expect(log).toEqual(["quote"]);
  });

  it("refuses when the minimum-output worst case leaves the tolerance", async () => {
    const { deps, log } = setup({ threshold: Math.floor(FAIR_OUT * 0.9) });
    const r = await prepareSwap(I, deps);
    expect(r.status).toBe("refused");
    if (r.status === "refused") expect(r.reasons[0]).toMatch(/worst-case price/);
    expect(log).not.toContain("swap:wallet-ok");
  });

  it("refuses a tampered transaction (wrong payer) and does not simulate", async () => {
    const { deps, log } = setup({ txB64: buildTx({ payer: PublicKey.unique().toBase58() }) });
    const r = await prepareSwap(I, deps);
    expect(r.status).toBe("refused");
    if (r.status === "refused") expect(r.reasons.join()).toMatch(/failed verification[\s\S]*fee payer/);
    expect(log).not.toContain("simulate");
  });

  it("refuses on failed simulation or when the simulated credit is below the minimum output", async () => {
    const a = await prepareSwap(I, setup({ simErr: { InstructionError: [3, "Custom"] } }).deps);
    expect(a.status === "refused" && a.reasons[0]).toMatch(/Simulation failed/);
    expect(a.status === "refused" && a.detail).toContain("InstructionError");
    const b = await prepareSwap(I, setup({ credit: 5n }).deps);
    expect(b.status === "refused" && b.reasons[0]).toMatch(/below the minimum output/);
  });

  it("maps Token Custom:1, slippage, and AccountNotFound simulation errors to plain messages", async () => {
    const funds = await prepareSwap(I, setup({ simErr: { InstructionError: [2, { Custom: 1 }] } }).deps);
    expect(funds.status).toBe("refused");
    if (funds.status === "refused") {
      expect(funds.reasons[0]).toMatch(/Not enough SOL in the wallet/i);
      expect(funds.reasons[0]).not.toMatch(/Custom":1/);
      expect(funds.detail).toBe('{"InstructionError":[2,{"Custom":1}]}');
    }
    const slip = await prepareSwap(I, setup({ simErr: { InstructionError: [5, { Custom: 6001 }] } }).deps);
    expect(slip.status === "refused" && slip.reasons[0]).toMatch(/slipped past your slippage limit/);
    const missing = await prepareSwap(I, setup({ simErr: "AccountNotFound" }).deps);
    expect(missing.status === "refused" && missing.reasons[0]).toMatch(/unfunded/);
    expect(missing.status === "refused" && missing.detail).toBe('"AccountNotFound"');
  });

  it("refuses before building when the wallet cannot cover amount + fees + rent", async () => {
    const { deps, log } = setup({ lamports: 890_000n }); // 0.00089 SOL, Dan's live case
    const r = await prepareSwap(I, deps);
    expect(r.status).toBe("refused");
    if (r.status === "refused") {
      expect(r.reasons[0]).toMatch(/^Not enough SOL: wallet has 0\.00089 SOL, this swap needs about 0\.10\d+ SOL \(amount \+ fees \+ account rent\)/);
      expect(r.detail).toMatch(/balance=0\.00089 SOL/);
    }
    expect(log).not.toContain("swap:wallet-ok");
    expect(log).not.toContain("simulate");
  });

  it("validates inputs", async () => {
    const { deps } = setup();
    expect((await prepareSwap({ ...I, wallet: "nope" }, deps)).status).toBe("refused");
    expect((await prepareSwap({ ...I, amountSol: 0 }, deps)).status).toBe("refused");
  });
});
