<p align="center"><img src="assets/brand/logo-rounded.png" width="160" height="160" alt="ApeGuard — ape head in a shield, mint-green glow" /></p>

# ApeGuard


> A **pre-trade risk agent for Solana memecoins**. Paste a mint: ApeGuard gathers CoinGecko onchain evidence and Solana RPC facts, checks them against **your own risk policy**, and writes a memo where **every figure is traceable** to the endpoint (or RPC call) it came from. Buying requires a policy PASS. Wallet scans also let holders prepare a simulated sale to SOL after a WARN or BLOCK. (Repo: `gecko-sentinel`, the evidence engine ApeGuard is built on.)

**Status (Dec 2 2026):** evidence engine (incl. Analyst endpoints), policy engine (PASS / WARN / BLOCK with cited facts), Jupiter quote check and the PASS-gated unsigned-swap path with simulation are working; LLM narrative works when an LLM key is set; Blink and the web UI are in progress — see [docs/APEGUARD_PLAN.md](docs/APEGUARD_PLAN.md).

Built for the **Superteam x CoinGecko Long Tail hackathon: [AI Agents with CoinGecko Data](https://superteam.fun/earn/listing/long-tail-ai-agents-with-coingecko-data)**.

Powered by the [CoinGecko API](https://www.coingecko.com/en/api). Data attribution: CoinGecko / GeckoTerminal.

## What it does

1. **`analyze <mint|ticker>`** — gathers price history, onchain pools and liquidity, top-holder concentration, token security flags and category comparables for a Solana token, verifies mint/freeze authority **directly on Solana**, and writes a due-diligence memo. Every row in the memo links to the exact endpoint + JSON path the number was read from.
2. **`scout`** — scans CoinGecko's newest Solana pools, filters by a liquidity floor, checks each base token's mint/freeze authority via Solana RPC, and posts a daily brief to Telegram (also runs on a GitHub Actions cron).

### Your policy decides, not the LLM

`src/policy/policy.ts` evaluates deterministic rules: mint authority revoked, freeze authority revoked, no honeypot flag, top-10 holder share max (with a warn band), min pool liquidity, min GeckoTerminal score, young-pool warning, and max deviation of the swap quote from the CoinGecko price. Each rule cites both the observed fact **and your threshold** (thresholds are recorded in the evidence ledger as `policy` facts). Missing required evidence **BLOCKs** by default (`onMissing: "block"`). Pass a custom policy with `--policy my-policy.json` (partial JSON over the defaults). The LLM receives the verdict and may only explain it, with `[F#]` citations enforced.

**No CoinGecko key yet?** ApeGuard falls back to CoinGecko's keyless public onchain API (GeckoTerminal, `https://api.geckoterminal.com/api/v2`): token, pools, token info (GT score, authorities, top-10 distribution) work; Analyst-only endpoints show up as data gaps.

### The traceability rule

All numbers enter the system through an **evidence ledger** (`src/ledger.ts`). Each fact stores its value, display string, source id and JSON path. The optional LLM narrative may only reference facts as `[F#]`; `enforceCitations` drops any sentence containing a figure without a valid reference. Figures never depend on the LLM — evidence is gathered deterministically, the LLM only writes prose on top.

## Setup

```bash
git clone https://github.com/dandysuper/gecko-sentinel.git
cd gecko-sentinel
npm install
cp .env.example .env      # then add your CoinGecko key (never commit .env)
npm run build && npm test
```

Requires Node 20+.

```bash
# Deterministic memo (no LLM needed)
npm run analyze -- 8J69rbLTzWWgUJziFY8jeu5tDwEPBwUz4pKBMr5rpump --no-llm
# With an LLM narrative (any OpenAI-compatible endpoint set in .env)
npm run analyze -- WOJAK --out memo.md
# LLM drives the tools itself (tool-calling agent loop)
npm run analyze -- WOJAK --agent
# New-pool scout, print only / post to Telegram
npm run scout
npm run scout -- --post
```

### Configuration (`.env`)

| Variable | Purpose |
|---|---|
| `COINGECKO_API_KEY` | CoinGecko Pro/Analyst key (sent as `x-cg-pro-api-key`; demo keys: `COINGECKO_KEY_TYPE=demo`) |
| `SOLANA_RPC_URL` | Solana RPC for authority checks |
| `LLM_BASE_URL`, `LLM_API_KEY`, `LLM_MODEL` | Optional OpenAI-compatible LLM |
| `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID` | Optional daily brief destination |
| `SCOUT_MIN_LIQUIDITY_USD`, `SCOUT_MAX_POOLS` | Scout filters |

No secret ever lands in a URL, memo, or log: the key is sent only as a header and source URLs are recorded without credentials.

## Run the web UI and the Blink

```bash
npm install
cp .env.example .env        # add COINGECKO_PRO_API_KEY (optional: LLM_* for the AI narrative)
npm run serve               # http://127.0.0.1:8787  (PORT / HOST / PUBLIC_BASE_URL / TRUST_PROXY / POLICY_FILE)
```

- **UI** (`public/`, vanilla JS, no bundler): paste a mint, get a verdict card with cited facts, CoinGecko/GeckoTerminal attribution, and — on PASS — *Prepare swap* → unsigned transaction → *Sign & send in wallet* (wallet-standard / Phantom; the page checks the fee payer is your wallet first).
- **API:** `GET /api/analyze?mint=&amountSol=&llm=1`, `POST /api/prepare {mint, amountSol, account}`.
- **Solana Action / Blink:** `GET /actions.json`, `GET /api/actions/swap?mint=<mint>&amountSol=0.1` (metadata + verdict), `POST` same URL with `{"account": "<pubkey>"}` → unsigned base64 transaction **only if the policy passes**, otherwise HTTP 422 `{message}` with `[F#]` citations. Fresh evidence and a fresh quote on every POST. Preview the card in a real Dialect renderer at `/blink?mint=<mint>` (official `@dialectlabs/blinks` SDK, self-hosted; signs with Phantom). Public inspectors such as dial.to are currently paused. Action URL = `<base>/api/actions/swap?mint=<mint>` (`PUBLIC_BASE_URL` must be the public https origin).
- Limits: ≤1 SOL per request, per-IP rate limits, 2 KiB bodies, upstream errors are scrubbed (keys never appear in responses).

### Wallet scan and exit swaps

Open **Wallet** and enter a public Solana address. Connecting a wallet fills in its address. Each holding shows its amount, USD value when available, and up to three cited policy reasons. Only the connected owner can sign a prepared exit in the UI.

| Endpoint | Behavior |
|---|---|
| `GET /api/wallet/scan?owner=<pubkey>` | Returns SOL balance and holdings ranked by USD value. Unknown values sort last. Known holdings below $1 are marked as dust. The default scan cap is 10, configurable with `WALLET_SCAN_MAX` up to 20. The server admits three scans per IP per minute and shares cached analyses with the mint checker. |
| `POST /api/swap/exit` | Send `mint`, `account`, and optionally a token `amount` or `fraction` as a decimal string. Omitting both sells the full balance. Slippage defaults to 300 bps and caps at 1000. Impact above 5% produces a warning. Above 50%, preparation requires explicit `acceptHighImpact: true`. A successful response includes the quote, unsigned transaction, approval hash, and expiry. A refusal returns HTTP 422 with reasons. |
| `GET /api/actions/exit?mint=<mint>` | Returns the current verdict and Sell 100% / Sell 50% Action links. POST a public `account` to the selected link to prepare its unsigned transaction. |

## How CoinGecko API is used

CoinGecko is the core data layer (`src/coingecko/`). A typed client handles Pro auth, serial request spacing, and retry/backoff on `429`/`5xx` (honouring `Retry-After`). Endpoints used:

| Purpose | Endpoint |
|---|---|
| Ticker → coin → Solana mint | `/search`, `/coins/{id}` (`platforms.solana`) |
| Price, market cap, FDV, 24h volume, reserve | `/onchain/networks/solana/tokens/{address}` |
| DEX pools, liquidity, volume, age | `/onchain/networks/solana/tokens/{address}/pools` |
| Holder concentration | `/onchain/networks/solana/tokens/{address}/top_holders`, `/info` |
| Security flags (mint/freeze authority, honeypot, GT score) | `/onchain/networks/solana/tokens/{address}/info` |
| 30-day price change, high/low, volume | `/coins/{id}/market_chart` |
| Category comparables | `/coins/categories`, `/coins/markets?category=` |
| New-pool scout | `/onchain/networks/solana/new_pools` |
| Vetted discovery (Analyst): age, liquidity, honeypot check, top-10 holders % | `/onchain/pools/megafilter` |
| Holder-count trend, 7d (Analyst) → `holder_trend` policy rule | `/onchain/networks/solana/tokens/{address}/holders_chart` |
| Who is winning / still selling (Analyst) | `/onchain/networks/solana/tokens/{address}/top_traders` |
| Token-level OHLCV: 7d change, max drawdown (Analyst) | `/onchain/networks/solana/tokens/{address}/ohlcv/day` |
| Wallet token names and symbols | `/onchain/networks/solana/tokens/multi/{addresses}` |
| Wallet token prices and SOL/USD reference for the swap-quote deviation check | `/onchain/simple/networks/solana/token_price/{addresses}` |

Set `COINGECKO_PRO_API_KEY` for Pro/Analyst mode (`x-cg-pro-api-key` header). Without a key ApeGuard uses the keyless public onchain API and reports Analyst-only data as data gaps.

Agent tooling for builders: the CoinGecko MCP server (`https://mcp.pro-api.coingecko.com/mcp`), docs MCP (`https://docs.coingecko.com/mcp`) and `coingecko/skills` are wired into the dev setup — see [`docs/dev-setup.md`](docs/dev-setup.md).

## How Solana is used

- Network id `solana` is used for all CoinGecko onchain (GeckoTerminal) endpoints.
- Wallet scans read both SPL Token programs with `getParsedTokenAccountsByOwner`, sum raw balances by mint, and exclude wSOL from policy checks. Jupiter exits spend from the associated input token account. When a balance spans accounts, the selected amount must fit in that account. Exit verification checks the unsigned message, then simulation checks the exact token debit and minimum native SOL proceeds after the fee allowance.
- **Direct on-chain verification:** `src/solana/client.ts` uses `@solana/web3.js` to read the SPL Token / Token-2022 mint account (`getParsedAccountInfo`) and extract the real **mint authority** and **freeze authority**. The memo cross-checks them against CoinGecko's flags and raises a flag if they disagree.
- **Swap safety (no keys, no signing):** `prepare` quotes SOL→token on Jupiter, compares the implied price with CoinGecko's, and only if the policy says PASS asks Jupiter to build the swap for the user's *public* address. Before building, it checks the wallet's SOL balance against the amount plus estimated fees and ATA rent, and maps common simulation errors (insufficient funds, slippage, unfunded account) to plain messages. `src/swap/verify.ts` allowlists every instruction (fee payer = user, SOL transfer only to the user's own wSOL account for the exact amount, no approvals/authority changes), `simulateTransaction` (sigVerify off) must succeed and credit at least the minimum output, and the unsigned transaction is released with an approval hash and 30 s expiry. ApeGuard has no send/sign code path.
- The scout resolves each new pool's base-token mint and verifies it on-chain before it makes the daily brief.

## Screenshots

_Placeholders — added with the demo video._

| CLI memo | Telegram daily brief |
|---|---|
| `docs/screenshots/memo.png` (TODO) | `docs/screenshots/brief.png` (TODO) |

## Project layout

```
src/
  cli.ts              CLI entry (analyze, scout)
  config.ts           env loading
  ledger.ts           evidence ledger (facts + sources)
  coingecko/          client (auth, rate-limit, retry) + typed endpoint wrappers
  solana/             web3.js mint/freeze authority reader
  agent/              tools, tool-calling loop, risk flags, analyze pipeline
  llm/                OpenAI-compatible provider
  render/             memo renderer + citation enforcement
  scout/              new-pool scout + Telegram poster
test/                 vitest with mocked CoinGecko fixtures (no network)
```

## Development

```bash
npm run typecheck && npm test && npm run build
```

CI (`.github/workflows/ci.yml`) runs typecheck, tests and build on Node 20/22. A daily scout workflow (`daily-scout.yml`) reads secrets from the repo settings.

## Roadmap

- Minimal web UI over the same pipeline
- Telegram command `/analyze <mint>`
- Demo video

## License

MIT. Not financial advice.

## Hosting on Zoho Catalyst AppSail

`deploy/catalyst/build.sh <dir>` builds a Node 22 AppSail bundle (`<dir>/app`); `deploy/catalyst/write-config.sh <dir>/app <env-file> <public-url>` writes
`app-config.json` (git-ignored, mode 600) with `COINGECKO_PRO_API_KEY`, `LLM_*`, `TRUST_PROXY=1`, `DAILY_UPSTREAM_CAP` (global per-UTC-day cap on upstream-hitting
requests) and `PUBLIC_BASE_URL`. The server reads `X_ZOHO_CATALYST_LISTEN_PORT` and binds `0.0.0.0` there. Deploy with `catalyst deploy --only appsail:apeguard`.
Behind Catalyst the per-IP limit keys on the last `X-Forwarded-For` entry (appended by the edge, not spoofable); `cf-connecting-ip` is only honoured with `TRUST_CLOUDFLARE=1`.
Note: Catalyst's edge answers CORS preflight without CORS headers; put a Cloudflare Worker in front (see apeguard-notes) for browser Blinks clients.

### Public domain (Cloudflare)

`apeguard.jebus.bond` is a proxied CNAME to the AppSail host plus the Worker in `deploy/cloudflare/apeguard-proxy.js` (route `apeguard.jebus.bond/*`).
The Worker rewrites the upstream Host, answers CORS preflight with the Solana Actions headers, and forwards the real client IP as `x-apeguard-client-ip`
together with `x-apeguard-edge-secret` (Worker secret binding `EDGE_SECRET`, same value as the AppSail env var `EDGE_SECRET`). The server only trusts that IP header
when the secret matches (constant-time compare), so the direct AppSail URL cannot be used to spoof IPs.
