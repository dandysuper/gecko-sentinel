# ApeGuard plan

> Architecture and milestone pass generated with Codex (`gpt-6.2-astra`, read-only) on Dec 2 2026, reviewed by Grok Bot. Deadline: Dec 16 2026 04:59 Asia/Almaty (Dec 15 23:59 UTC).
>
> Decisions taken from this pass in increment 1: missing required evidence BLOCKs by default (`onMissing: "block"`); price deviation is `pending` until a swap amount/quote exists; policy thresholds are recorded as ledger facts so every rule cites both observation and threshold.

## 1. Architecture

ApeGuard answers one question before a wallet opens: **Does this purchase satisfy my policy, and what evidence supports that decision?**

- Keep the CLI, Telegram scout, OpenAI-compatible `src/llm/client.ts`, Ledger and memo renderer. Extend `src/agent/analyze.ts` to return structured evidence, rule results and a tool trace alongside the memo. Keep scouting read-only.
- Extend `src/coingecko/endpoints.ts` and `src/agent/tools.ts`. Reuse token info, GT score, authorities, holders and pools. Add holders chart, top traders, trades, OHLCV, pool megafilter and onchain simple prices. Discover keyless MCP capabilities at startup, use public GeckoTerminal endpoints where available, and label fixture runs throughout. Every wrapper gets a path template, fixture, offline test and README entry. [CoinGecko endpoint overview](https://docs.coingecko.com/reference/endpoint-overview)
- Mandatory tools gather policy evidence first. The existing bounded agent loop chooses follow-ups and explains why, such as checking holder history after finding concentration. DeepSeek-V4-Flash narrates findings. The deterministic engine owns arithmetic and authorization.
- Extend `src/ledger.ts` with input fact IDs for derived facts. Strengthen `src/render/citations.ts`: today any valid citation can accompany an unrelated number. Have the model reference facts and let the renderer insert their values and units. Preserve the deterministic memo when narration fails.

## 2. Policy engine

Add `src/policy/evaluate.ts`. A versioned `Policy` holds authority requirements, `maxTop10Bps`, `minPoolLiquidityUsd`, `minGtScore`, `maxDeviationBps` and per-source freshness limits. Each `RuleResult` carries rule ID, outcome, explanation and fact IDs for the observation and policy threshold.

Require explicit RPC-confirmed mint and freeze revocation. Fix `src/solana/client.ts`, which currently converts absent authority fields to `null`. Verify mint owner and initialization. Compare top-ten supply share against the inclusive maximum, deepest verified token pool’s USD reserve and GT score against inclusive minima, and quote deviation against its inclusive maximum.

**BLOCK** on a breach or missing, stale, malformed or conflicting required evidence. Record retrieval failures as cited observations. **WARN** when required checks pass but optional context is incomplete or concerning. **PASS** when all checks clear. Precedence is BLOCK → WARN → PASS. Only a fresh live PASS enables preparation. A mint-only memo marks deviation pending until the user specifies an amount.

## 3. Swap and Blink

Support exact-input USDC purchases. Fetch Jupiter `/swap/v2/order` without `taker` for a quote only. Normalize integer amounts using RPC decimals. Compute implied USD price as `USDC spent × CoinGecko USDC/USD ÷ tokens received`, then `abs(implied/reference − 1) × 10,000` basis points. Cite both prices, amounts, timestamps and derivation. [Jupiter Swap API](https://developers.jup.ag/docs/swap)

After PASS and an explicit Prepare request, fetch `/swap/v2/build` instructions. Recheck policy against that route’s minimum output before compiling. Bind wallet, mints, amount, policy version and expiry. Verify instructions, signer, recipient, fees and slippage, then simulate. Return unsigned bytes only after success. The wallet controls signing and submission.

Expose the same server gate through an HTTPS Solana Action. Publish `actions.json`, OPTIONS/CORS and GET metadata. POST accepts the wallet account and returns a base64 transaction or a cited refusal. A shared Blink never carries reusable approval. [Solana Actions specification](https://solana.com/developers/docs/tools/actions)

## 4. Web UI and demo

Use Node HTTP, static HTML and TypeScript. Show mint, USDC amount, editable policy, tool activity, verdict and expandable evidence.

1. **Blocked token:** Replay a labeled active-freeze fixture. Open its RPC fact, show the applicable rule, then show the Action refusing the same request.
2. **Passing purchase:** Analyze a preflighted live mint, inspect the deviation calculation, connect a wallet and prepare. End at wallet review. Keep a labeled recording of a successful live run for provider outages.

## 5. Milestones and acceptance

| December | Acceptance criterion |
|---|---|
| 2–3 | Inventory provider access. One public mint produces a sourced memo. |
| 4–6 | All evidence tools have offline fixtures. Wrong-number citations and absent RPC fields fail tests. |
| 7–8 | Policy boundaries, precedence, stale data and refusals pass table-driven tests. |
| 9–10 | Simulated unsigned purchase works. Route drift and fixture evidence prevent release. |
| 11–12 | Web and Action return identical verdicts. Both demo paths work end to end. |
| 13–14 | Rehearse, record and verify README endpoint tables, typecheck, tests and build. |
| 15 | Submit by **20:00 UTC**, ahead of **23:59 UTC / Dec 16 04:59 Almaty**. Verify receipt. |

## 6. Top risks and decisions

Use documented token-info concentration when premium holder rows are unavailable. Block if neither source suffices. Restrict transaction preparation to classic SPL mints for this release. Ship the web flow first so Blink discovery cannot derail the demo.

## 7. Judging checklist

- [ ] Agent chooses a follow-up tool, explains its relevance and demonstrates refusal.
- [ ] CoinGecko evidence visibly changes a decision; judges can inspect each figure.
- [ ] Solana RPC establishes authority status; wallet review demonstrates meaningful onchain integration.
- [ ] Submission includes runnable repo, hosted demo, short video, reproduction steps and clearly labeled replay data.