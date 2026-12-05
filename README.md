<p align="center"><img src="assets/brand/logo-rounded.png" width="160" height="160" alt="ApeGuard — ape head in a shield, mint-green glow" /></p>

# ApeGuard

> **A policy-gated pre-trade risk agent for Solana memecoins.** Every number is cited to CoinGecko or Solana RPC, deterministic rules decide `PASS / WARN / BLOCK`, and swaps are built unsigned, allowlist-verified, and simulated — only your wallet ever signs.

**Live demo:** [https://apeguard.jebus.bond](https://apeguard.jebus.bond)  
Built for the **Superteam x CoinGecko Long Tail hackathon: [AI Agents with CoinGecko Data](https://superteam.fun/earn/listing/long-tail-ai-agents-with-coingecko-data)**.  
Powered by the [CoinGecko API](https://www.coingecko.com/en/api). Market data by CoinGecko API & GeckoTerminal. (Repo: `gecko-sentinel`, the evidence engine ApeGuard is built on.)

---

## Features

- **Token check & deterministic policy engine** — paste any Solana mint (or ticker in CLI) to gather CoinGecko onchain market/pool/holder/trader/OHLCV data, verify mint & freeze authorities directly via Solana RPC, compare a live Jupiter quote against CoinGecko price, and evaluate deterministic policy rules (`PASS`, `WARN`, `BLOCK`). Missing required evidence blocks by default (`onMissing: "block"`). Every figure carries a clickable `[F#]` fact citation linked to its credential-free source endpoint and JSON path.
- **Interactive Agent chat (`POST /api/agent/chat`)** — streaming NDJSON tool-calling assistant that checks tokens, explains verdicts, scans wallets, compares tokens, pulls OHLCV / trending / new pools, and prepares policy-gated buys or simulated exits — all behind per-turn citation enforcement and prompt-injection guards.
- **Wallet scan & portfolio summary (`GET /api/wallet/scan`)** — enumerates SPL Token and Token-2022 balances, ranks holdings by USD value, summarizes portfolio risk exposure, marks well-known assets as `TRUSTED` without consuming scan quota, skips dust (< $1) and holdings beyond `WALLET_SCAN_MAX`, and offers one-click simulated exits to SOL on `WARN` / `BLOCK` tokens.
- **Trusted-token allowlist (`src/policy/trusted.ts`)** — well-known Solana assets (`USDC`, `USDT`, `wSOL`, `JUP`, `JitoSOL`, `mSOL`, `bSOL`, `PYTH`, `RAY`) have issuer-controlled mint/freeze authority rules marked `INFO` (informational only) instead of blocking, and are not offered a "Swap to SOL" exit button in wallet scans.
- **Discover (`GET /api/discover?kind=trending|new`)** — surfaces Solana `trending_pools` and `new_pools` from CoinGecko onchain data and automatically screens the top 5 tokens through the ApeGuard policy engine (120 s cache, 4 req/min per IP).
- **Watchlist** — client-side (`localStorage`) watchlist with one-click re-checks, verdict-change alerts, and opt-in browser notifications.
- **Shareable reports (`/report?mint=` and `/r/<mint>`)** — standalone, linkable verdict and cited evidence report view for any Solana mint.
- **PASS-gated buy swaps & simulated exits** — `POST /api/prepare` builds an unsigned buy (≤ 1 SOL) **only** when policy is `PASS` and `price_deviation` is evaluated and passing; `POST /api/swap/exit` builds simulated token→SOL exits (300 bps default slippage, 1000 bps cap, high-impact warning > 5%, explicit `acceptHighImpact: true` required > 50%).
- **Solana Actions & Blinks** — `/actions.json`, `/api/actions/swap`, `/api/actions/exit`, and a self-hosted `@dialectlabs/blinks` preview at `/blink?mint=<mint>`.
- **CLI & daily new-pool scout** — `analyze`, `prepare`, and `scout [--vetted] [--post]` (Telegram daily brief + GitHub Actions cron).

---

## Architecture

```text
+------------------------------------------------------------------------------+
|  Clients                                                                     |
|  - Browser UI (public/, vanilla HTML/CSS/JS, strict CSP, Wallet Standard)    |
|  - Dialect Blink preview (/blink) & external Solana Action clients           |
|  - CLI (analyze, prepare, scout) & GitHub Actions daily scout                |
+--------------------------------------+---------------------------------------+
                                       | HTTPS
                                       v
+------------------------------------------------------------------------------+
|  Edge (Production: apeguard.jebus.bond)                                      |
|  Cloudflare Worker -> CORS preflight for Actions, Host rewrite,              |
|  forges-proof client IP via x-apeguard-client-ip + x-apeguard-edge-secret    |
+--------------------------------------+---------------------------------------+
                                       |
                                       v
+------------------------------------------------------------------------------+
|  Node 22 HTTP Server (src/server/server.ts + FEATURE_ROUTES)                 |
|  - Per-IP fixed-window rate limits + in-flight cap (max 4)                   |
|  - Global UTC-day budget: DAILY_UPSTREAM_CAP via guarded() / countUpstream() |
|  - Shared 30 s analysis cache (max 100) + 120 s Discover cache               |
|  - Secret scrubbing on every response & error path                           |
+------------------+-------------------------+---------------------------------+
                   |                         |
                   v                         v
+------------------------------------+  +--------------------------------------+
|  Deterministic Core                |  |  LLM Narrative & Agent Chat Layer    |
|  1. Evidence Tools                 |  |  - OpenAI-compatible client          |
|     (src/agent/tools.ts)           |  |    (src/llm/client.ts)               |
|     -> Evidence Ledger             |  |  - Bounded tool loop (<= 6 steps)    |
|        (src/ledger.ts, [F#] facts) |  |  - Prompt-injection delimiters/guard |
|  2. Policy Engine                  |  |  - enforceCitations()                |
|     (src/policy/policy.ts,         |  |    (src/render/citations.ts): drops  |
|      trusted.ts) -> PASS/WARN/BLOCK|  |    any uncited numeric sentence      |
|  3. Swap Gate (no keys, no send)   |  |  * NEVER decides verdicts            |
|     (src/swap/{prepare,exit,       |  |  * NEVER signs or sends txs          |
|      verify,funds}.ts)             |  +--------------------------------------+
|     Allowlist + Simulate + 30 s    |
|     SHA-256 approvalHash           |
+----+--------------+-------------+--+
     |              |             |
     v              v             v
+-----------+  +------------+  +--------------------+
| CoinGecko |  | Solana RPC |  | Jupiter Swap API   |
| Pro API / |  | (@solana/  |  | lite-api.jup.ag    |
| GeckoTerm |  | web3.js)   |  | /swap/v1/quote     |
| onchain   |  | read & sim |  | /swap/v1/swap      |
+-----------+  +------------+  +--------------------+
```

See [docs/architecture.md](docs/architecture.md) for a module-by-module data-flow walkthrough.

---

## Agent chat

The **Agent** section (`POST /api/agent/chat`) runs a multi-step tool-calling loop and streams events to the browser as **NDJSON** (tool progress, step updates, structured cards, and the citation-checked answer).

### Agent tools

| Tool | Purpose | Gate / Data Source |
|---|---|---|
| `check_token` | Run full ApeGuard evidence gathering and deterministic policy evaluation for a mint or ticker | CoinGecko onchain + Solana RPC + Policy engine (`PASS/WARN/BLOCK`) |
| `explain_verdict` | Break down rule-by-rule results, thresholds, and cited `[F#]` evidence for an analyzed token | Evidence ledger + Policy report |
| `scan_wallet` | Inspect a public Solana wallet's SPL/Token-2022 holdings, USD ranking, and policy verdicts | Solana RPC + CoinGecko batch pricing + Policy engine |
| `market_data` | Fetch price, market cap, FDV, 24h volume, liquidity, pools, and security/holder stats | CoinGecko onchain & market endpoints |
| `trending_pools` | Fetch trending Solana pools from CoinGecko onchain data | `/onchain/networks/solana/trending_pools` |
| `new_pools` | Fetch newly created Solana pools from CoinGecko onchain data | `/onchain/networks/solana/new_pools` |
| `ohlcv` | Fetch token-level daily/hourly OHLCV candles, 7d return, and max drawdown (Analyst) | `/onchain/networks/solana/tokens/{address}/ohlcv/{timeframe}` |
| `compare_tokens` | Side-by-side comparison of two or more Solana mints using cited metrics and policy verdicts | CoinGecko onchain + Solana RPC + Policy engine |
| `prepare_buy` | Build an unsigned SOL→token buy swap (≤ 1 SOL) | **PASS-gated** (requires policy `PASS` + evaluated `price_deviation`), verified + simulated |
| `prepare_exit` | Build an unsigned token→SOL exit swap for a connected/specified wallet | Verified + simulated; warns > 5% impact, requires `acceptHighImpact` > 50% |

### Agent guards

- **Per-turn evidence ledger & `enforceCitations`:** Every tool call in a turn appends verifiable facts (`[F1]`, `[F2]`, …) and credential-free sources to a per-turn `Ledger`. Before text reaches the user, `enforceCitations` (`src/render/citations.ts`) strips unknown fact IDs, drops any sentence containing digits without a valid `[F#]` reference, and rejects trend/comparison claims made against unfinished (`partial: true`) candles.
- **Deterministic policy authority:** The LLM **never** computes or overrides `PASS`, `WARN`, or `BLOCK` — only `src/policy/policy.ts` produces verdicts.
- **Zero custody / never signs:** Neither the agent nor the server holds a private key or calls `sendTransaction`. `prepare_buy` and `prepare_exit` return verified, simulated unsigned base64 transactions that only the user's browser wallet can sign.
- **Prompt-injection handling:** External text (token names, symbols, pool names, and user inputs) is isolated from system instructions so untrusted metadata cannot bypass policy gates, relax thresholds, or suppress citation checks.
- **Step, rate, and budget caps:** Bounded to `≤ 6` steps per turn (`AGENT_MAX_STEPS`), rate-limited per IP to **6 requests/min** and **60 requests/day**, and every upstream-hitting turn counts toward `DAILY_UPSTREAM_CAP`.

---

## How the CoinGecko API is used

CoinGecko is the primary market and onchain data layer (`src/coingecko/client.ts`, `src/coingecko/endpoints.ts`). All Solana onchain calls use network id `solana`. Pro/Analyst keys are sent exclusively in the `x-cg-pro-api-key` header (Demo: `x-cg-demo-api-key`) and never appear in URLs, logs, or memos. Without a key, ApeGuard falls back to CoinGecko's keyless public onchain API (`https://api.geckoterminal.com/api/v2`), reporting `ANALYST_ONLY` endpoints as explicit data gaps.

### Endpoints used

| Endpoint | Tier | Used by | Purpose |
|---|---|---|---|
| `/search` | Standard / Pro | Token check (CLI & Agent), `resolve_token` | Resolve ticker/name queries to candidate CoinGecko coin IDs |
| `/coins/{id}` | Standard / Pro | Token check, `resolve_token`, `comparables` | Solana contract lookup (`platforms.solana`) and coin category list |
| `/coins/{id}/market_chart` | Standard / Pro | Token check, `price_history` | 30-day price change, high/low, and average daily volume |
| `/coins/categories` | Standard / Pro | Token check, `comparables` | Match the token's most specific category by market cap |
| `/coins/markets` | Standard / Pro | Token check, `comparables` | Fetch top peer tokens by market cap in the matched category |
| `/onchain/networks/solana/tokens/{address}` | Public / Pro | Token check, Agent `market_data`, `compare_tokens` | Price (USD), market cap, FDV, 24h volume, total reserve, CoinGecko coin ID |
| `/onchain/networks/solana/tokens/{address}/info` | Public / Pro | Token check, Policy (`min_gt_score`, `honeypot`, fallback `top10_holders`) | GeckoTerminal trust score, honeypot flag, mint/freeze flags, holder count & top-10 distribution |
| `/onchain/networks/solana/tokens/{address}/pools` | Public / Pro | Token check, Policy (`min_liquidity`, `pool_age`), holder pool exclusion | Indexed DEX pools, liquidity reserves, 24h volume, buys/sells, pool age |
| `/onchain/networks/solana/tokens/{address}/top_holders` | Analyst / Pro | Token check, Policy (`top10_holders`) | Top 25 holder wallets & supply percentages (filtered against AMM pools/exchanges/burns) |
| `/onchain/networks/solana/tokens/{address}/holders_chart` | Analyst / Pro | Token check, Policy (`holder_trend`) | 7d/30d holder-count time series to detect shrinking holder bases |
| `/onchain/networks/solana/tokens/{address}/top_traders` | Analyst / Pro | Token check, Agent `market_data` | Top profitable traders' realized PnL and net-seller ratio |
| `/onchain/networks/solana/tokens/{address}/ohlcv/{timeframe}` | Analyst / Pro | Token check, Agent `ohlcv` | Token-level daily/hourly OHLCV candles, 7d change, max drawdown, complete vs. partial day volume |
| `/onchain/networks/solana/tokens/multi/{addresses}` | Public / Pro | Wallet scan (`walletMarketData`) | Batch token names and symbols for wallet holdings (30 mints/request) |
| `/onchain/simple/networks/solana/token_price/{addresses}` | Public / Pro | Wallet scan, Swap quote (`price_deviation`) | Batch USD token prices (100 mints/request) and independent SOL/USD reference price |
| `/onchain/networks/solana/trending_pools` | Public / Pro | Discover (`kind=trending`), Agent `trending_pools` | Trending Solana pools with included `base_token` metadata |
| `/onchain/networks/solana/new_pools` | Public / Pro | Discover (`kind=new`), Agent `new_pools`, Scout fallback | Newly created Solana pools with included `base_token` metadata |
| `/onchain/pools/megafilter` | Analyst / Pro | Daily scout (`--vetted`) | Pre-filtered new Solana pools (age ≤ 72h, liquidity floor, no honeypot, top-10 holders ≤ 60%) |

### Quota & budget controls

- **Serial pacing & retry (`src/coingecko/client.ts`):** Requests run through a serial queue with minimum spacing (`250 ms` Pro/Demo, `2100 ms` keyless) and exponential backoff on HTTP `429` / `5xx` (up to 4 retries, honouring `Retry-After`).
- **Global UTC-day cap:** `DAILY_UPSTREAM_CAP` (recommended `3000` on public deployments; `0` = unlimited) caps total upstream-hitting requests per UTC day across every route (`guarded()` and `countUpstream()`), returning HTTP `503` when exhausted.
- **Caching:** `30 s` shared in-memory analysis cache (up to 100 entries) shared across `/api/analyze`, `/api/wallet/scan`, Actions, chat, and reports; `120 s` cache on `/api/discover`.
- **Wallet batching & lookup caps (`src/agent/tools.ts`):** Prices are fetched in batches of **100** up to **`WALLET_PRICE_LOOKUP_MAX = 300`** mints; token names/symbols are fetched in batches of **30** up to **`WALLET_NAME_LOOKUP_MAX = 60`** mints (highest USD value first); full policy analysis is capped at `WALLET_SCAN_MAX` (default `10`, hard cap `20`), excluding dust (< $1) and `TRUSTED` allowlisted assets.

Builder dev tooling (CoinGecko MCP server, Docs MCP, and `coingecko/skills`) is documented in [docs/dev-setup.md](docs/dev-setup.md).

---

## How Solana is used

### Read & simulate-only RPC calls

All Solana RPC interaction (`src/solana/client.ts`, `src/swap/prepare.ts`, `src/swap/exit.ts`) is strictly read-only or simulation-only via `@solana/web3.js`. There is no keypair, signer, or `sendTransaction` call anywhere in the server.

| RPC method | Where called | Purpose |
|---|---|---|
| `getAccountInfo` (`jsonParsed` via `getParsedAccountInfo`) | `src/solana/client.ts` | Reads SPL Token / Token-2022 mint accounts to verify on-chain `mintAuthority`, `freezeAuthority`, `decimals`, `supply`, and `owner` program; cross-checked against CoinGecko flags. Absent fields stay `unknown` and BLOCK rather than assuming revoked. |
| `getMultipleAccounts` (`getMultipleAccountsInfo`, batches of 100) | `src/solana/client.ts` | Fetches owning programs of the top 25 holders so Raydium, Orca, Meteora, and Pump.fun pool/vault accounts are excluded from whale concentration. |
| `getTokenAccountsByOwner` (`jsonParsed` via `getParsedTokenAccountsByOwner`) | `src/solana/client.ts`, `src/wallet/scan.ts`, `src/swap/exit.ts` | Enumerates non-zero balances across both SPL Token (`Tokenkeg...`) and Token-2022 (`TokenzQd...`) programs for wallet scans and exit verification. |
| `getBalance` | `src/server/server.ts`, `src/wallet/scan.ts`, `src/swap/prepare.ts`, `src/swap/exit.ts` | Checks native SOL balance and wSOL/output ATA existence for affordability prechecks (swap amount + base/priority fee + 2,039,280 lamport ATA rent). |
| `getTokenAccountBalance` | `src/swap/prepare.ts` | Captures pre-swap raw output ATA balance before buy simulation so simulated token credit (`post - pre`) is verified against `minOut`. |
| `getAddressLookupTable` | `src/swap/prepare.ts`, `src/swap/exit.ts` | Resolves v0 Address Lookup Tables before structural verification so every instruction program and account key is inspected. |
| `simulateTransaction` (`sigVerify: false`, `replaceRecentBlockhash: true`) | `src/swap/prepare.ts`, `src/swap/exit.ts` | Simulates every unsigned buy and exit before release; verifies zero error, exact token debit (exits), minimum output credit (buys), and minimum net SOL proceeds excluding pre-existing wSOL refunds (exits). |

### Jupiter quotes & verified unsigned swaps

- **Quotes (`GET https://lite-api.jup.ag/swap/v1/quote`):** Read-only ExactIn quotes. For buys, ApeGuard computes the implied USD price independently from `(SOL spent × CoinGecko SOL/USD) ÷ tokens received` and checks both quoted and worst-case (`otherAmountThreshold`) prices against `maxPriceDeviationPct` (default 3%).
- **Unsigned build (`POST https://lite-api.jup.ag/swap/v1/swap`):** Called using only the user's *public* address after the policy gate passes (buys require verdict `PASS`, evaluated `price_deviation === "pass"`, classic SPL Token mint, ≤ 1 SOL, and sufficient SOL for amount + fees + rent).
- **Structural instruction allowlist (`src/swap/verify.ts`):** Deserializes the v0 `VersionedTransaction`, enforces 1 required signer = user wallet and zeroed signature slots, resolves ALTs, and rejects any instruction outside:
  - `ComputeBudget`
  - Idempotent ATA creation owned & paid by the user (max 3)
  - System Program SOL transfer of the exact approved lamports from user → user's own wSOL ATA (forbidden on exits)
  - SPL Token `syncNative` (on user's wSOL ATA) and `closeAccount` (destination & authority = user); `approve`, `transfer`, and authority changes are always rejected
  - Jupiter v6 (`JUP6...`) route (on exits, Anchor route discriminator, input amount, quoted output, slippage bps, and user input ATA are verified)
- **Approval binding & expiry:** Released with a SHA-256 `approvalHash` binding wallet, mint, amounts, verdict/policy/facts (buys), serialized message bytes, and a **30-second `expiresAt`**.

### Solana Actions / Blinks & browser signing

- Publishes `GET /actions.json` mapping `/api/actions/**`, sets Actions CORS headers plus `X-Action-Version: 2.4` and `X-Blockchain-Ids: solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp`.
- `GET /api/actions/swap` returns the live policy verdict as Blink metadata (disabled if `BLOCK`); `POST` re-runs fresh evidence + quote + verification + simulation and returns the unsigned transaction or HTTP `422` with `[F#]` citations.
- `GET /api/actions/exit` exposes `Sell 100%` and `Sell 50%` Actions; `POST` returns a simulated unsigned exit.
- `/blink?mint=<mint>` embeds the official `@dialectlabs/blinks` SDK (self-hosted bundle) for live previewing.
- Browser signing (`public/app.js`) discovers wallets via **Wallet Standard** (`solana:signAndSendTransaction`) with a Phantom fallback, deserializes the unsigned v0 transaction with the self-hosted `@solana/web3.js` bundle (`/vendor/web3.js`), and verifies `staticAccountKeys[0]` equals the connected wallet before prompting.

---

## API reference

All API endpoints return JSON (except NDJSON chat streaming and static pages) with `Cache-Control: no-store`, CORS headers, and scrubbed error output. Request bodies are capped at 2 KiB unless noted.

| Method & Route | Description | Rate limit / Cache |
|---|---|---|
| `GET /` (`/index.html`) | Main web UI (strict CSP, zero inline scripts/styles) | `no-store` |
| `GET /blink` (`/blink.html`) | Self-hosted `@dialectlabs/blinks` Action card preview | `no-store` |
| `GET /report?mint=<mint>` · `GET /r/<mint>` | Shareable verdict & cited evidence report page | `no-store` |
| `GET /actions.json` | Solana Actions discovery manifest (`/api/actions/**`) | — |
| `GET /api/health` | Liveness check (`{ "ok": true }`) | — |
| `GET /api/analyze?mint=<mint>[&amountSol=<n>][&llm=1]` | Evidence, policy verdict (`PASS/WARN/BLOCK`), rules, `[F#]` facts, sources, optional LLM memo | 10/min per IP · 30 s cache |
| `GET /api/sol-balance?account=<pubkey>[&mint=<mint>]` | Native SOL balance, estimated fee+rent overhead, `suggestedMaxSol` | 10/min per IP |
| `POST /api/prepare` | PASS-gated buy swap builder (`{ mint, amountSol, account }`, ≤ 1 SOL) → unsigned tx or HTTP 422 | 4/min per IP · fresh check |
| `GET /api/wallet/scan?owner=<pubkey>` | Ranked holdings, portfolio summary, `TRUSTED` detection, policy checks up to `WALLET_SCAN_MAX` | 3/min per IP · shares 30 s cache |
| `POST /api/swap/exit` | Simulated unsigned exit to SOL (`{ mint, account, fraction?, amount?, slippageBps?, acceptHighImpact? }`) | 4/min per IP · fresh quote |
| `POST /api/agent/chat` | NDJSON-streaming tool-calling risk agent (≤ 6 steps/turn, per-turn ledger + citation guard) | 6/min & 60/day per IP |
| `GET /api/discover?kind=trending\|new` | CoinGecko trending/new Solana pools + auto policy screen of top 5 tokens | 4/min per IP · 120 s cache |
| `GET /api/actions/swap?mint=<mint>[&amountSol=0.1]` | Solana Action metadata + verdict for buying a token | 10/min per IP · 30 s cache |
| `POST /api/actions/swap?mint=<mint>&amountSol=<n>` | Solana Action buy (`{ account }`) → unsigned tx on PASS or HTTP 422 cited refusal | 4/min per IP · fresh check |
| `GET /api/actions/exit?mint=<mint>` | Solana Action metadata with Sell 100% / Sell 50% links | 10/min per IP · 30 s cache |
| `POST /api/actions/exit?mint=<mint>[&fraction=1\|0.5]` | Solana Action exit (`{ account }`) → simulated unsigned tx or HTTP 422 | 4/min per IP · fresh quote |

---

## Configuration

Copy `.env.example` to `.env` (`.env` is gitignored — never commit real keys):

| Variable | Default | Purpose |
|---|---|---|
| `COINGECKO_PRO_API_KEY` | *(none → keyless)* | CoinGecko Pro/Analyst key (`x-cg-pro-api-key` header). Takes precedence over legacy `COINGECKO_API_KEY`. |
| `COINGECKO_BASE_URL` | `https://pro-api.coingecko.com/api/v3` | CoinGecko base URL (auto-switches to GeckoTerminal in keyless mode, or `api.coingecko.com/api/v3` for demo). |
| `COINGECKO_KEY_TYPE` | `pro` (or `keyless` if unset) | `pro`, `demo`, or `keyless`. |
| `SOLANA_RPC_URL` | `https://api.mainnet-beta.solana.com` | Solana JSON-RPC endpoint for authority checks, holdings, balances, ALTs, and simulation. |
| `LLM_BASE_URL` | `https://api.openai.com/v1` | Optional OpenAI-compatible chat-completions base URL. |
| `LLM_API_KEY` | *(off)* | Optional LLM API key. Without it, deterministic memos still work; policy verdicts never depend on the LLM. |
| `LLM_MODEL` | `gpt-4o-mini` | Model ID sent to the OpenAI-compatible endpoint. |
| `AGENT_MAX_STEPS` | `6` | Maximum tool-calling steps per interactive agent chat turn. |
| `WALLET_SCAN_MAX` | `10` | Max non-dust, non-trusted holdings analyzed per wallet scan (hard cap `20`). |
| `DAILY_UPSTREAM_CAP` | `0` (`3000` in `.env.example`) | Global per-UTC-day cap on upstream-hitting requests across all clients (`0` disables). |
| `PORT` / `HOST` | `8787` / `127.0.0.1` | Server bind address. On Zoho Catalyst, `X_ZOHO_CATALYST_LISTEN_PORT` overrides `PORT` and binds `0.0.0.0`. |
| `POLICY_FILE` | *(built-in defaults)* | Optional path to a partial JSON file overriding `DEFAULT_POLICY` thresholds. |
| `PUBLIC_BASE_URL` | *(from `Host`)* | Public `https://` origin embedded into Solana Action URLs and Open Graph metadata. |
| `ASSET_VERSION` | `dev` | Cache-buster query string (`?v=`) substituted into HTML/CSS asset links. |
| `TRUST_PROXY` | `0` | Set to `1` behind a trusted reverse proxy to key rate limits on the last `X-Forwarded-For` entry. |
| `TRUST_CLOUDFLARE` | `0` | Set to `1` only when origin is reachable exclusively via Cloudflare (honours `cf-connecting-ip`). |
| `EDGE_SECRET` | *(unset)* | Shared secret with the Cloudflare Worker (`x-apeguard-edge-secret`, constant-time compared) to trust `x-apeguard-client-ip`. |
| `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID` | *(off)* | Optional destination for `npm run scout -- --post`. |
| `SCOUT_MIN_LIQUIDITY_USD`, `SCOUT_MAX_POOLS` | `5000`, `10` | Liquidity floor and pool cap for the daily new-pool scout. |

---

## Security model

1. **Zero key custody:** ApeGuard never asks for, stores, or touches private keys and contains no `sendTransaction` path. Every swap leaves the server unsigned and is signed only inside the user's wallet.
2. **Deterministic risk gating:** Policy decisions (`PASS / WARN / BLOCK`) are computed purely by `src/policy/policy.ts` from CoinGecko and Solana RPC facts. Missing required data blocks by default. The LLM can only narrate or explain a verdict.
3. **Citation enforcement & anti-hallucination:** Every number shown in reports and chat enters via `Ledger.addFact`. `enforceCitations` drops uncited numeric sentences and rejects comparisons against partial (in-progress) daily candles.
4. **Transaction verification & simulation:** Both buys and exits pass through `src/swap/verify.ts` (strict program & instruction allowlist over resolved ALTs, exact signer & amount checks) and mainnet `simulateTransaction` balance-delta checks before release, bound by a 30 s SHA-256 `approvalHash`.
5. **Web & API hardening:** Strict Content-Security-Policy on the main UI (`script-src 'self'; style-src 'self'; frame-ancestors 'none'`), DOM updates via `textContent` only (never `innerHTML` with server data), strict request body size and schema checks, per-IP fixed-window rate limits, in-flight concurrency cap (`4`), global `DAILY_UPSTREAM_CAP`, and secret scrubbing on every JSON response and error string.

---

## Limits & known issues

- **Buy swap caps:** Buy swaps are limited to classic SPL Token mints (Token-2022 mints are analyzed and supported for exits, not buy building) and capped at **1 SOL** per request.
- **Exit multi-account balances:** Jupiter exits spend from the user's associated token account (ATA); if a holding is split across multiple auxiliary token accounts, the requested exit amount must fit within the ATA balance.
- **Keyless fallback gaps:** Without `COINGECKO_PRO_API_KEY`, Analyst-only endpoints (`top_holders`, `holders_chart`, `top_traders`, `ohlcv`, `megafilter`) are unavailable and reported as data gaps (`top10_holders` falls back to `/info` distribution when available).
- **Rate limits & public RPC:** Heavy load on the default public Solana RPC (`api.mainnet-beta.solana.com`) can cause transient `429` errors; set a dedicated `SOLANA_RPC_URL` for production traffic.
- **External Blink inspectors:** Public third-party inspectors such as `dial.to` may be paused or cached; use the self-hosted `/blink?mint=<mint>` renderer to preview and test live Actions.
- **Not financial advice:** ApeGuard reduces obvious technical and liquidity traps via deterministic checks, but passing a policy is not a guarantee against market loss or future off-chain rug pulls.

---

## Development

Requires **Node 20+** (tested on Node 20 and 22).

```bash
git clone https://github.com/dandysuper/gecko-sentinel.git
cd gecko-sentinel
npm install
cp .env.example .env      # add COINGECKO_PRO_API_KEY (optional: LLM_* for AI memo & chat)
npm run typecheck         # tsc --noEmit
npm test                  # vitest run (offline fixtures & fakes, no network/key needed)
npm run build             # compiles dist/ and bundles /blink SDK
```

### Run locally

```bash
# Start web UI, API, Agent chat, Discover, Wallet scan, and Blinks on http://127.0.0.1:8787
npm run serve

# CLI: deterministic due-diligence memo (no LLM needed)
npm run analyze -- 8J69rbLTzWWgUJziFY8jeu5tDwEPBwUz4pKBMr5rpump --no-llm

# CLI: with LLM narrative or tool-calling loop
npm run analyze -- WOJAK --out memo.md
npm run analyze -- WOJAK --agent

# CLI: PASS-gated unsigned buy swap
npm run dev -- prepare <mint> --wallet <public-address> --amount-sol 0.1

# CLI: new-pool scout (print / post to Telegram)
npm run scout
npm run scout -- --post
```

CI (`.github/workflows/ci.yml`) runs `typecheck`, `test`, and `build` on Node 20/22. A scheduled GitHub Actions workflow (`daily-scout.yml`) runs the daily scout using repository secrets.

### Project layout

```text
src/
  cli.ts              CLI entry (analyze, prepare, scout)
  config.ts           Environment loading & keyless fallback
  ledger.ts           Evidence ledger ([F#] facts + credential-free sources)
  coingecko/          Typed client (auth, pacing, retry) + 17 endpoint wrappers
  solana/             @solana/web3.js read-only RPC client (authorities, owners, holdings)
  jupiter/            Jupiter lite-api quote + unsigned swap builder
  policy/             Deterministic policy engine + trusted-token allowlist
  swap/               PASS-gated buy, exit builder, instruction allowlist, affordability
  wallet/             Wallet inventory, ranking, dust/trusted/cap scanner
  agent/              Tools, deterministic gatherer, holder classifier, flags, agent loop
  llm/                OpenAI-compatible provider
  render/             Markdown memo renderer + enforceCitations gate
  scout/              New-pool scout + Telegram brief poster
  server/             Node HTTP server + FEATURE_ROUTES (chat, discover, report)
public/               Vanilla HTML/CSS/JS UI (strict CSP, no bundler, self-hosted fonts & web3.js)
docs/                 Architecture notes, plan, and MCP/skills dev setup
test/                 Offline vitest suite (mocked CoinGecko, Solana RPC, Jupiter, LLM)
```

---

### Design tooling (Juice)

The v5 visual refresh (`public/touches.css`, the hero verdict legend and the OG card) was prototyped with [Juice](https://tryjuice.ai), a design-generation model reached through `https://api.tryjuice.ai/v1/generations` (job-based, minutes per page). Juice output was used as a design reference only: the good ideas (verdict-tinted cards, dot badges, icon empty states, a faint grid behind the emblem) were re-implemented by hand in plain CSS under the strict CSP. There is **no runtime dependency on Juice** and no `JUICE_API_KEY` in the server configuration; keep any such key outside the repo.

## Deploy (Zoho Catalyst + Cloudflare Worker)

Production (`https://apeguard.jebus.bond`) runs as a **Node 22 Zoho Catalyst AppSail** service behind a **Cloudflare Worker** edge proxy:

1. **AppSail bundle:** `deploy/catalyst/build.sh <dir>` packages the compiled server, static `public/` assets, and self-hosted `@solana/web3.js` / Dialect Blinks bundles. `deploy/catalyst/write-config.sh` writes an ignored `app-config.json` (mode `600`) with runtime env vars (`COINGECKO_PRO_API_KEY`, `LLM_*`, `TRUST_PROXY=1`, `DAILY_UPSTREAM_CAP`, `PUBLIC_BASE_URL`, `EDGE_SECRET`). The server binds `0.0.0.0:$X_ZOHO_CATALYST_LISTEN_PORT`.
2. **Cloudflare Worker proxy:** A proxied CNAME routes `apeguard.jebus.bond/*` through a Cloudflare Worker that rewrites the upstream `Host`, answers `OPTIONS` CORS preflight with the Solana Actions headers (needed because Catalyst's edge drops CORS headers on preflights), and forwards the real client IP in `x-apeguard-client-ip` paired with `x-apeguard-edge-secret`. The server verifies `EDGE_SECRET` with `crypto.timingSafeEqual`, so direct origin requests cannot spoof client IPs.

No credentials or secrets are ever stored in git; all keys live in AppSail/Worker secret bindings.

---

## License

MIT. Not financial advice.
