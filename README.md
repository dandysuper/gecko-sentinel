# ApeGuard

> A **pre-trade risk agent for Solana memecoins**. Paste a mint: ApeGuard gathers CoinGecko onchain evidence and Solana RPC facts, checks them against **your own risk policy**, and writes a memo where **every figure is traceable** to the endpoint (or RPC call) it came from. It will only prepare a wallet-signed swap when your policy says PASS. (Repo: `gecko-sentinel`, the evidence engine ApeGuard is built on.)

**Status (Dec 2 2026):** evidence engine, policy engine (PASS / WARN / BLOCK with cited facts) and LLM narrative are working; Jupiter quote check, swap/Blink building and the web UI are in progress — see [docs/APEGUARD_PLAN.md](docs/APEGUARD_PLAN.md).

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

Agent tooling for builders: the CoinGecko MCP server (`https://mcp.pro-api.coingecko.com/mcp`), docs MCP (`https://docs.coingecko.com/mcp`) and `coingecko/skills` are wired into the dev setup — see [`docs/dev-setup.md`](docs/dev-setup.md).

## How Solana is used

- Network id `solana` is used for all CoinGecko onchain (GeckoTerminal) endpoints.
- **Direct on-chain verification:** `src/solana/client.ts` uses `@solana/web3.js` to read the SPL Token / Token-2022 mint account (`getParsedAccountInfo`) and extract the real **mint authority** and **freeze authority**. The memo cross-checks them against CoinGecko's flags and raises a flag if they disagree.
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
