# ApeGuard Architecture

This document summarizes how data, risk decisions, and unsigned transactions move through ApeGuard (`gecko-sentinel`).

## Design invariants

1. **Deterministic evidence & verdicts:** Every number enters through `Ledger.addFact()` (`src/ledger.ts`) with a credential-free source record (`[S#]`) and JSON path. Policy outcomes (`PASS`, `WARN`, `BLOCK`) are computed exclusively by `evaluatePolicy()` (`src/policy/policy.ts`).
2. **LLM narrates, never decides:** The LLM (`src/llm/client.ts`) only writes memos or orchestrates read-only tool calls in Agent chat. Its output always passes through `enforceCitations()` (`src/render/citations.ts`), which removes sentences containing digits that lack a valid `[F#]` reference and blocks trend inferences on unfinished (`partial: true`) daily candles.
3. **Fail closed on missing data:** Default `onMissing: "block"` means any missing required authority, liquidity, top-10 holder, GT score, or requested quote check results in `BLOCK`.
4. **Zero custody:** The server holds no private keys and exposes no `sendTransaction` call. All swap endpoints release verified, simulated **unsigned** v0 transactions for the user's browser wallet to review and sign.

---

## Core pipeline (`analyzeToken`)

```text
query (mint | ticker)
  |
  v
gatherEvidence() [src/agent/tools.ts]
  |-- resolveToken        -> /search, /coins/{id} (platforms.solana)
  |-- tokenOverview       -> /onchain/networks/solana/tokens/{address}
  |-- poolsTool           -> /onchain/networks/solana/tokens/{address}/pools
  |-- holdersTool         -> /onchain/.../top_holders + RPC getMultipleAccounts + /info
  |-- securityTool        -> /onchain/.../info + RPC getAccountInfo (jsonParsed)
  |-- holderTrendTool     -> /onchain/.../holders_chart (Analyst)
  |-- topTradersTool      -> /onchain/.../top_traders (Analyst)
  |-- ohlcvTool           -> /onchain/.../ohlcv/{timeframe} (Analyst)
  |-- priceHistoryTool    -> /coins/{id}/market_chart
  |-- comparablesTool     -> /coins/{id}, /coins/categories, /coins/markets
  +-- swapQuoteTool       -> /onchain/simple/.../token_price/{wSOL} + Jupiter /quote (optional)
  |
  v
evaluatePolicy() [src/policy/policy.ts + src/policy/trusted.ts]
  |-- Records policy thresholds into Ledger (source kind: "policy")
  |-- Evaluates deterministic rules -> PASS | WARN | BLOCK
  +-- Trusted allowlist (USDC, USDT, wSOL, JUP, JitoSOL, mSOL, bSOL, PYTH, RAY):
      mint_authority & freeze_authority recorded as INFO
  |
  v
summarizeLedger() [optional, src/agent/agent.ts] -> enforceCitations()
  |
  v
renderMemo() [src/render/memo.ts] + project() JSON [src/server/server.ts]
```

## Policy rules (`DEFAULT_POLICY`)

| Rule | Default threshold | On fail | On missing |
|---|---|---|---|
| `mint_authority` | Revoked (Solana RPC) | `BLOCK` (`INFO` if trusted) | `BLOCK` |
| `freeze_authority` | Revoked (Solana RPC) | `BLOCK` (`INFO` if trusted) | `BLOCK` |
| `honeypot` | Not flagged by CoinGecko | `BLOCK` | *(omitted if unflagged)* |
| `top10_holders` | Warn > `35%`, Block > `50%` (after excluding AMM pools/exchanges/burns) | `WARN` / `BLOCK` | `BLOCK` |
| `min_liquidity` | `>= $25,000` summed across listed pools | `BLOCK` | `BLOCK` |
| `min_gt_score` | `>= 50/100` GeckoTerminal score | `BLOCK` | `BLOCK` |
| `pool_age` | Warn `< 24h` top pool age | `WARN` | *(skipped)* |
| `holder_trend` | Warn `> 10%` holder drop over chart window (Analyst) | `WARN` | *(skipped)* |
| `price_deviation` | `<= 3%` quote vs CoinGecko USD price | `BLOCK` | `PENDING` (no amount) / `BLOCK` (quote requested) |

---

## Swap gate (`prepareSwap` & `prepareExitSwap`)

### Buy swap (`POST /api/prepare`, `POST /api/actions/swap`, `prepare_buy`)
1. Fresh `analyzeToken()` with live Jupiter quote (≤ 1 SOL).
2. Gate check: `verdict === "PASS"`, `price_deviation.status === "pass"`, classic SPL Token mint, and worst-case price at `otherAmountThreshold` still within `maxPriceDeviationPct`.
3. Affordability precheck via `getBalance` (wallet SOL, wSOL ATA, output ATA) against swap amount + base/priority fee + ATA rent.
4. `POST https://lite-api.jup.ag/swap/v1/swap` builds an unsigned v0 transaction for the public wallet address.
5. `getAddressLookupTable` resolves ALTs; `verifyUnsignedSwap()` enforces the strict instruction allowlist (single required signer = user, zeroed signatures, exact wSOL wrap lamports, no `approve`/`transfer`/authority instructions).
6. `getTokenAccountBalance` + `simulateTransaction(sigVerify: false)` confirms zero error and `post - pre >= minOut`.
7. Returns base64 unsigned transaction, SHA-256 `approvalHash`, and 30-second `expiresAt`.

### Exit swap (`POST /api/swap/exit`, `POST /api/actions/exit`, `prepare_exit`)
1. Reads user holdings (`getParsedTokenAccountsByOwner` for SPL Token + Token-2022) and ensures requested amount fits in the user's input ATA.
2. Fetches Jupiter `ExactIn` quote (slippage default 300 bps, cap 1000 bps). Warns on price impact > 5%; requires `acceptHighImpact: true` above 50%.
3. Checks SOL balance covers fee allowance; warns if quoted SOL proceeds are below network fees.
4. `verifyExitSwap()` forbids System Program instructions, checks Jupiter Anchor discriminator (`route` / `shared_accounts_route`), exact input amount, quoted output, slippage bps, and user input ATA.
5. `simulateTransaction` verifies exact input token debit (`pre - post === raw`) and net native SOL gain (`>= minOut - feeAllowance`, excluding any pre-existing wSOL close refund).

---

## Modular web & server architecture

- **Server feature hook (`src/server/routes/`):** `server.ts` routes core endpoints first, then delegates to `FEATURE_ROUTES` (`chat`, `discover`, `report`) via `RouteCtx` (`limit`, `guarded`, `countUpstream`, `analyzeCached`, `project`, `readJson`, `send`, `scrub`, `baseUrl`).
- **Frontend bridge (`public/app.js`):** Feature modules (`chat.js`, `discover.js`, `watchlist.js`, `portfolio.js`, `nav.js`) mount into dedicated DOM roots (`#agentRoot`, `#discoverRoot`, `#watchlistRoot`, `#portfolioSummary`, `#verdictExtras`) and interoperate through `window.ApeGuard` (`el`, `wallet`, `connect`, `signAndSend`, `check`, `scan`, `analysis`) plus `apeguard:verdict`, `apeguard:wallet`, and `apeguard:scan` events.
- **Strict CSP:** `default-src 'self'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'` on `/` and `/report`. No bundler, no CDN dependencies, no inline scripts or styles.
