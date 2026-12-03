import { expect, it, vi } from "vitest";
import type { AddressInfo } from "node:net";
import { PublicKey } from "@solana/web3.js";
import { startServer } from "../src/server/server.js";
import { exitDeps } from "./fixtures/exit.js";
import { WALLET } from "./fixtures/swap.js";
import { MINT } from "./fixtures/data.js";

async function api(run: (base: string, deps: ReturnType<typeof exitDeps>) => Promise<void>) {
  const deps = exitDeps();
  const server = await startServer({ ...deps, limits: { analyzePerMin: 10, preparePerMin: 10, maxInFlight: 2, cacheTtlMs: 60000, maxAmountSol: 1, maxScan: 1 } }, 0);
  try { await run("http://127.0.0.1:" + (server.address() as AddressInfo).port, deps); }
  finally { server.close(); }
}
const post = (url: string, body: object) => fetch(url,{ method: "POST", body: JSON.stringify(body) });
it("prepares API and Action exits and validates request fields", () => api(async base => {
  const url = base + "/api/swap/exit";
  expect(await (await post(url,{ account: WALLET, mint: MINT, amount: "1" })).json()).toMatchObject({ status: "prepared" });
  expect((await post(url,{ account: WALLET, mint: MINT, unknown: true })).status).toBe(400);
  expect((await post(url,{ account: WALLET, mint: MINT, amount: "2" })).status).toBe(422);
  const action = base + "/api/actions/exit?mint=" + MINT;
  expect(await (await fetch(action)).json()).toMatchObject({ description: expect.stringContaining("BLOCK"), links: { actions: [{label: "Sell 100%"},{label:"Sell 50%"}] } });
  expect(await (await post(action + "&fraction=1",{ account: WALLET })).json()).toMatchObject({ type: "transaction", transaction: expect.any(String) });
}));
it("scans ranked holdings, shares the analysis cache, and rate limits scans", () => api(async (base,deps) => {
  const [holding] = await deps.sol.getTokenHoldings(WALLET);
  deps.sol.getTokenHoldings = async () => [{ ...holding!, mint: PublicKey.unique().toBase58() }, holding!];
  const source = { kind: "coingecko" as const, url: "fixture:market", endpoint: "/test", label: "fixture", fetchedAt: deps.now().toISOString() };
  deps.cg.onchainSimplePrice = async () => ({ data: { data: { attributes: { token_prices: { [MINT]: "4" } } } }, source });
  const authorities = vi.spyOn(deps.sol,"getMintAuthorities");
  await fetch(base + "/api/analyze?mint=" + MINT);
  const url = base + "/api/wallet/scan?owner=" + WALLET;
  const result = await (await fetch(url)).json();
  expect(result).toMatchObject({ owner: WALLET, solBalance: "10", scanned: 1, skipped: 1,
    tokens: [{ mint: MINT, valueUsd: 4, verdict: "BLOCK" },{ valueUsd: null, skipped: "cap", verdict: null }] });
  expect(authorities).toHaveBeenCalledTimes(1);
  await fetch(url);
  await fetch(url);
  expect((await fetch(url)).status).toBe(429);
}));
