import { newContext, walletMarketData } from "../agent/tools.js";
import type { AnalyzeResult } from "../agent/analyze.js";
import type { ServerDeps } from "../server/server.js";
import { WSOL_MINT } from "../jupiter/client.js";
import { formatLamportsAsSol } from "../swap/funds.js";

export async function walletInventory(owner: string, deps: ServerDeps) {
  const ctx = newContext(deps.cg, deps.sol, deps.now);
  const [all, balance] = await Promise.all([deps.sol.getTokenHoldings(owner), deps.rpc.getBalance(owner)]);
  const holdings = all.filter(h => h.mint !== WSOL_MINT);
  const amountOf = new Map(holdings.map(h => [h.mint, Number(h.uiAmount)]));
  const market = await walletMarketData(ctx, holdings.map(h => h.mint), prices =>
    [...prices.keys()].sort((a, b) => prices.get(b)! * (amountOf.get(b) ?? 0) - prices.get(a)! * (amountOf.get(a) ?? 0))
      .concat(holdings.map(h => h.mint).filter(m => !prices.has(m))));
  function source(endpoint: string) {
    return ctx.ledger.addSource({ kind: "solana-rpc", endpoint, label: endpoint, url: `solana-rpc:${endpoint}/${owner}`,
      fetchedAt: (deps.now?.() ?? new Date()).toISOString() }).id;
  }
  const solBalance = formatLamportsAsSol(balance);
  ctx.ledger.addFact(source("getBalance"), "Wallet SOL", balance.toString(), solBalance, "value");
  const rpc = source("getTokenAccountsByOwner");
  const tokens = holdings.map(h => {
    const priceUsd = market.prices.get(h.mint) ?? null;
    const computed = priceUsd === null ? null : Number(h.uiAmount) * priceUsd;
    const valueUsd = computed !== null && Number.isFinite(computed) ? computed : null;
    const path = h.accounts.map(a => `value[pubkey=${a.address}].account.data.parsed.info.tokenAmount`).join(" + ");
    const amount = ctx.ledger.addFact(rpc, "Token balance", h.rawAmount, h.uiAmount, path);
    if (valueUsd !== null) {
      const price = ctx.ledger.facts.find(f => f.path === `data.attributes.token_prices.${h.mint}`)!;
      ctx.ledger.addFact(rpc, "Holding value USD", valueUsd, String(valueUsd), `${amount.id} × ${price.id}`);
    }
    const name = market.names.get(h.mint);
    return { mint: h.mint, symbol: name?.symbol ?? null, name: name?.name ?? null, amount: h.uiAmount, priceUsd, valueUsd };
  }).sort((a,b) => (b.valueUsd ?? -1) - (a.valueUsd ?? -1) || a.mint.localeCompare(b.mint));
  const marketLookupsSkipped = Math.max(0, holdings.length - market.pricedLookups);
  return { owner, solBalance, tokens, marketLookupsSkipped, evidence: ctx.ledger, attribution: "CoinGecko / GeckoTerminal / Solana RPC / Jupiter" };
}

export async function scanInventory(inventory: Awaited<ReturnType<typeof walletInventory>>, maxScan: number, analyze: (mint: string) => Promise<AnalyzeResult>) {
  let scanned = 0;
  const tokens = inventory.tokens.map(token => {
    const skipped = token.valueUsd !== null && token.valueUsd < 1 ? "dust" : scanned >= maxScan ? "cap" : null;
    if (!skipped) scanned++;
    return { ...token, skipped, verdict: null as AnalyzeResult["policy"]["verdict"] | null,
      reasons: [] as { text: string; factIds: string[] }[], facts: [] as AnalyzeResult["ledger"]["facts"], sources: [] as AnalyzeResult["ledger"]["sources"] };
  });
  const pending = tokens.filter(t => !t.skipped).values();
  async function worker() {
    for (const t of pending) {
      try {
        const a = await analyze(t.mint);
        t.verdict = a.policy.verdict;
        const priority = { block: 0, missing: 1, warn: 2, pending: 3, pass: 4 };
        t.reasons = a.policy.rules.filter(r => r.status !== "pass")
          .sort((a, b) => priority[a.status] - priority[b.status])
          .slice(0, 3).map(({ text, factIds }) => ({ text, factIds }));
        t.facts = a.ledger.facts.filter(f => t.reasons.some(r => r.factIds.includes(f.id)));
        t.sources = a.ledger.sources.filter(s => t.facts.some(f => f.sourceId === s.id));
      } catch {
        t.verdict = "BLOCK";
        t.reasons = [{ text: "analysis failed: data unavailable", factIds: [] }];
      }
    }
  }
  await Promise.all([worker(), worker()]);
  return { ...inventory, tokens, scanned, skipped: tokens.length - scanned };
}
