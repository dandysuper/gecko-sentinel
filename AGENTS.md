# AGENTS.md — conventions for Codex / Claude / any coding agent

Project: **Gecko Sentinel** — Solana token due-diligence + new-pool scout agent for the Superteam x CoinGecko hackathon ("AI Agents with CoinGecko Data"). Built from Dec 1 2026.

## Commands
- Install: `npm install`
- Typecheck: `npm run typecheck`
- Test: `npm test` (vitest, no network, no API key needed)
- Build: `npm run build` (output `dist/`)
- Run: `npm run analyze -- <mint|ticker> --no-llm [--amount-sol 0.1]`, `npm run dev -- prepare <mint> --wallet <pubkey> --amount-sol 0.1`, `npm run scout`
- Always run typecheck + tests before committing.

## Hard rules
1. **Never commit secrets.** `.env` is gitignored; only `.env.example` with placeholders. Never print API keys. CoinGecko keys go in the `x-cg-pro-api-key` header, never in URLs/logs/memos.
2. **Every number must be traceable.** Figures enter via `Ledger.addFact(...)` with a source + JSON path. The LLM may only cite `[F#]` ids; do not let it produce figures the ledger lacks. `enforceCitations` is the gate — keep it strict.
3. **Evidence is deterministic; the LLM only narrates.** Do not compute figures from LLM output.
4. **Solana network id is `solana`** for CoinGecko onchain endpoints (`/onchain/networks/solana/...`).
5. Tests use fixtures in `test/fixtures/data.ts` and mocked fetch/RPC. Never call live APIs in tests.
6. Keep the README sections "How CoinGecko API is used" and "How Solana is used" accurate when adding endpoints or Solana features (hackathon judging).

## Style
- TypeScript strict, ESM (`"type": "module"`, import paths end in `.js`), Node >= 20.
- Small pure functions; inject `fetch`/RPC/clock for testability.
- No new runtime dependencies without a reason (current: `@solana/web3.js`, `dotenv`).
- Conventional commit messages (`feat:`, `fix:`, `test:`, `docs:`).

## Adding a CoinGecko endpoint
1. Add the typed wrapper in `src/coingecko/endpoints.ts` (pass a path-template as the 3rd arg to `client.get` for citations).
2. Add a tool function in `src/agent/tools.ts` that records facts via the recorder.
3. Add a fixture in `test/fixtures/data.ts` and a test.
4. Update the README endpoint table.

## CoinGecko resources
- API docs: https://docs.coingecko.com (OpenAPI: https://docs.coingecko.com/openapi-specs/pro-api.json)
- MCP: https://mcp.pro-api.coingecko.com/mcp · Docs MCP: https://docs.coingecko.com/mcp
- Skills: `npx skills add coingecko/skills -g -y`

## ApeGuard additions
- Policy verdict is deterministic (`src/policy/policy.ts`); the LLM only explains it. Unknown/missing required evidence BLOCKs by default.
- Swap path (`src/swap/`): never add signing or sending. The gate requires PASS **and** an evaluated `price_deviation` rule.
- Env: `COINGECKO_PRO_API_KEY` (Analyst), keyless fallback otherwise. Analyst-only paths are listed in `ANALYST_ONLY` in `src/coingecko/client.ts`.
