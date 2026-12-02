import { describe, expect, it } from "vitest";
import {
  TOKEN_ACCOUNT_RENT_LAMPORTS,
  assessNeed,
  explainSimulationError,
  formatLamportsAsSol,
  solToLamports,
  suggestedMaxSol,
} from "../src/swap/funds.js";

describe("SOL amount formatting", () => {
  it("round-trips typical amounts without float residue", () => {
    expect(solToLamports(0.1)).toBe(100_000_000n);
    expect(solToLamports(0.00089)).toBe(890_000n);
    expect(formatLamportsAsSol(890_000n)).toBe("0.00089");
    expect(formatLamportsAsSol(2_039_280n)).toBe("0.00203928");
    expect(formatLamportsAsSol(0n)).toBe("0");
    expect(formatLamportsAsSol(1_000_000_000n)).toBe("1");
  });
});

describe("assessNeed", () => {
  it("refuses a wallet that cannot cover amount + wSOL/token ATA rent + fees", () => {
    const n = assessNeed({
      balanceLamports: 890_000n,
      amountLamports: solToLamports(0.1),
      wsolAtaExists: false,
      outAtaExists: false,
    });
    expect(n.enough).toBe(false);
    expect(n.neededLamports).toBe(100_000_000n + n.overheadLamports);
    expect(n.overheadLamports).toBeGreaterThan(2n * TOKEN_ACCOUNT_RENT_LAMPORTS);
    expect(n.message).toBe(
      `Not enough SOL: wallet has 0.00089 SOL, this swap needs about ${formatLamportsAsSol(n.neededLamports)} SOL (amount + fees + account rent). Lower the amount or top up.`,
    );
    expect(suggestedMaxSol(n)).toBe("0");
  });

  it("accepts a funded wallet and caps the suggested max", () => {
    const n = assessNeed({
      balanceLamports: 10n * 1_000_000_000n,
      amountLamports: solToLamports(0.1),
      wsolAtaExists: true,
      outAtaExists: true,
    });
    expect(n.enough).toBe(true);
    expect(n.message).toBeUndefined();
    expect(suggestedMaxSol(n, 1)).toBe("1");
    expect(suggestedMaxSol(n, 5)).toBe("5");
  });

  it("suggests balance minus overhead when that is under the cap", () => {
    const n = assessNeed({
      balanceLamports: 150_000_000n, // 0.15 SOL
      amountLamports: solToLamports(0.1),
      wsolAtaExists: true,
      outAtaExists: true,
    });
    expect(n.enough).toBe(true);
    const max = suggestedMaxSol(n, 1);
    expect(Number(max)).toBeGreaterThan(0.14);
    expect(Number(max)).toBeLessThan(0.15);
  });
});

describe("explainSimulationError", () => {
  it("maps Custom:1, slippage, AccountNotFound and keeps the raw JSON", () => {
    const funds = explainSimulationError({ InstructionError: [2, { Custom: 1 }] });
    expect(funds.message).toMatch(/insufficient funds/i);
    expect(funds.raw).toBe('{"InstructionError":[2,{"Custom":1}]}');
    const slip = explainSimulationError({ InstructionError: [4, { Custom: 6001 }] });
    expect(slip.message).toMatch(/slippage/);
    const missing = explainSimulationError("AccountNotFound");
    expect(missing.message).toMatch(/unfunded/);
    expect(missing.raw).toBe('"AccountNotFound"');
    const generic = explainSimulationError({ InstructionError: [3, "Custom"] });
    expect(generic.message).toMatch(/^Simulation failed:/);
    expect(generic.raw).toContain("InstructionError");
  });
});
