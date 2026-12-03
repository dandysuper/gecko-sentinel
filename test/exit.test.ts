import { it, expect } from "vitest";
import { PublicKey, SystemProgram, TransactionInstruction } from "@solana/web3.js";
import { prepareExitSwap } from "../src/swap/exit.js";
import { verifyExitSwap, TOKEN_PROGRAM } from "../src/swap/verify.js";
import { WALLET, outAta, pk } from "./fixtures/swap.js";
import { exitTx, exitDeps } from "./fixtures/exit.js";
import { MINT } from "./fixtures/data.js";

const intent = { wallet: WALLET, mint: MINT };
const verify = (tx: string) => verifyExitSwap(tx, { ...intent, tokenProgram: TOKEN_PROGRAM, inAmount: 100n }).ok;
const tokenIx = (op: number, dest: string) => new TransactionInstruction({ programId: pk(TOKEN_PROGRAM),
  keys: [outAta,dest,WALLET].map(address => ({ pubkey: pk(address), isSigner: address === WALLET, isWritable: true })), data: Buffer.from([op]) });

it("allows an unsigned exit route and user close", () => expect(verify(exitTx([tokenIx(9,WALLET)]))).toBe(true));
it.each([
  exitTx([SystemProgram.transfer({ fromPubkey: pk(WALLET), toPubkey: pk(MINT), lamports: 1 })]),
  exitTx([tokenIx(4,WALLET)]), exitTx([tokenIx(9,MINT)]), exitTx([], PublicKey.unique().toBase58()), exitTx([],WALLET,false)
])("rejects a forbidden exit transaction %#", tx => expect(verify(tx)).toBe(false));

it("prepares an exit despite active authorities and warns about impact", async () => {
  expect(await prepareExitSwap(intent,exitDeps())).toMatchObject({ status: "prepared", warnings: ["High price impact: 6%"], quote: { minOutSol: "0.0097" } });
});
it("refuses missing routes", async () => expect(await prepareExitSwap(intent,exitDeps("0",false))).toMatchObject({ message: expect.stringMatching(/^No swap route found/) }));
it("requires explicit acceptance above 50%", async () => {
  expect((await prepareExitSwap(intent,exitDeps("0.51"))).status).toBe("refused");
  expect((await prepareExitSwap({ ...intent, acceptHighImpact: true },exitDeps("0.51"))).status).toBe("prepared");
});
it("checks fee funding before building", async () => {
  const deps = exitDeps();
  deps.rpc.getBalance = async () => 0n;
  expect(await prepareExitSwap(intent,deps)).toMatchObject({ message: expect.stringMatching(/^Not enough SOL for fees/) });
});
it.each([{ err: "AccountNotFound" }, { err: null, lamports: 10010000000n }, { err: null, input: null, lamports: 10000000000n },
  { err: null, input: { data: "", program: TOKEN_PROGRAM }, lamports: 10010000000n }])("refuses insufficient simulation evidence %#", async sim => {
  const deps = exitDeps();
  deps.rpc.simulateExit = async () => sim;
  expect((await prepareExitSwap(intent,deps)).status).toBe("refused");
});

it("checks the exact simulated debit on a partial sale", async () => {
  const deps = exitDeps("0", true, 50n);
  const data = Buffer.alloc(165);
  pk(MINT).toBuffer().copy(data);
  pk(WALLET).toBuffer().copy(data,32);
  deps.rpc.simulateExit = async () => ({ err: null, input: { data: data.toString("base64"), program: TOKEN_PROGRAM }, lamports: 10010000000n });
  data.writeBigUInt64LE(50n,64);
  expect((await prepareExitSwap({ ...intent, fraction: "0.5" },deps)).status).toBe("prepared");
  data.writeBigUInt64LE(49n,64);
  expect((await prepareExitSwap({ ...intent, fraction: "0.5" },deps)).status).toBe("refused");
});

it("excludes existing wrapped SOL refunds from exit proceeds", async () => {
  const { WSOL_MINT } = await import("../src/jupiter/client.js");
  const { wsolAta } = await import("./fixtures/swap.js");
  const deps = exitDeps();
  const holdings = await deps.sol.getTokenHoldings(WALLET);
  deps.sol.getTokenHoldings = async () => [...holdings, { ...holdings[0]!, mint: WSOL_MINT, accounts: [{ address: wsolAta, rawAmount: "10000000" }] }];
  deps.rpc.getBalance = async a => a === WALLET ? 10000000000n : 12039280n;
  deps.rpc.simulateExit = async () => ({ err: null, input: null, lamports: 10012039280n, wsolLamports: 0n });
  expect((await prepareExitSwap(intent,deps)).status).toBe("refused");
  deps.rpc.simulateExit = async () => ({ err: null, input: null, lamports: 10022039280n, wsolLamports: 0n });
  expect((await prepareExitSwap(intent,deps)).status).toBe("prepared");
});

it("explains Jupiter route lookup failures without returning bytes", async () => {
  const { JupiterError } = await import("../src/jupiter/client.js");
  const deps = exitDeps();
  deps.jupiter.quote = async () => { throw new JupiterError("COULD_NOT_FIND_ANY_ROUTE", 400); };
  expect(await prepareExitSwap(intent,deps)).toMatchObject({ status: "refused", message: expect.stringMatching(/^No swap route/) });
});

it("maps Jupiter TOKEN_NOT_TRADABLE to the no-route message and keeps the raw detail", async () => {
  const { JupiterClient } = await import("../src/jupiter/client.js");
  const deps = exitDeps();
  deps.jupiter = new JupiterClient({ fetch: async () => new Response(JSON.stringify({ error: "The token is not tradable", errorCode: "TOKEN_NOT_TRADABLE" }), { status: 400 }) });
  const r = await prepareExitSwap(intent, deps);
  expect(r).toMatchObject({ status: "refused", message: expect.stringMatching(/^No swap route found/) });
  expect(r.status === "refused" && r.detail).toMatch(/TOKEN_NOT_TRADABLE/);
});
