#!/usr/bin/env node
import { parseArgs } from "node:util";
import { loadConfig } from "./config.js";
import { CoinGeckoClient } from "./coingecko/client.js";
import { CoinGeckoApi } from "./coingecko/endpoints.js";
import { SolanaClient } from "./solana/client.js";
import { OpenAICompatibleProvider } from "./llm/client.js";
import { analyzeToken } from "./agent/analyze.js";
import { JupiterClient } from "./jupiter/client.js";
import { DEFAULT_POLICY, parsePolicy } from "./policy/policy.js";
import { postTelegram, renderBrief, runScout } from "./scout/scout.js";

const USAGE = `ApeGuard (gecko-sentinel): pre-trade Solana memecoin risk agent + new-pool scout (CoinGecko API)

Usage:
  gecko-sentinel analyze <mint|ticker> [--no-llm] [--agent] [--policy policy.json] [--amount-sol 0.1 [--slippage-bps 50]] [--out memo.md]
  gecko-sentinel scout [--post] [--min-liquidity 5000] [--max-pools 10]
  gecko-sentinel --help
`;

async function main(argv: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      "no-llm": { type: "boolean" },
      agent: { type: "boolean" },
      out: { type: "string" },
      policy: { type: "string" },
      "amount-sol": { type: "string" },
      "slippage-bps": { type: "string" },
      post: { type: "boolean" },
      "min-liquidity": { type: "string" },
      "max-pools": { type: "string" },
      help: { type: "boolean", short: "h" },
    },
  });
  const [cmd, arg] = positionals;
  if (values.help || !cmd) {
    process.stdout.write(USAGE);
    return cmd || values.help ? 0 : 1;
  }
  const cfg = loadConfig();
  if (cfg.coingeckoKeyType === "keyless") {
    process.stderr.write(
      "No COINGECKO_API_KEY: using CoinGecko's keyless public onchain API (GeckoTerminal). Analyst-only data (top holders, top traders, coin history) will show as data gaps.\n",
    );
  }
  const cg = new CoinGeckoApi(new CoinGeckoClient({ apiKey: cfg.coingeckoApiKey, baseUrl: cfg.coingeckoBaseUrl, keyType: cfg.coingeckoKeyType }));
  const sol = new SolanaClient(cfg.solanaRpcUrl);

  if (cmd === "analyze") {
    if (!arg) {
      process.stderr.write("analyze needs a Solana mint address or ticker\n");
      return 1;
    }
    const llm = !values["no-llm"] && cfg.llm ? new OpenAICompatibleProvider(cfg.llm) : null;
    const amountSol = values["amount-sol"] !== undefined ? Number(values["amount-sol"]) : undefined;
    if (amountSol !== undefined && !(amountSol > 0)) throw new Error("--amount-sol must be a positive number");
    const jup = amountSol !== undefined ? { jupiter: new JupiterClient(), amountSol, slippageBps: values["slippage-bps"] ? Number(values["slippage-bps"]) : undefined } : {};
    let policy = DEFAULT_POLICY;
    if (values.policy) {
      const { readFile } = await import("node:fs/promises");
      policy = parsePolicy(JSON.parse(await readFile(values.policy, "utf8")));
    }
    const r = await analyzeToken({ cg, sol, llm, agentMode: Boolean(values.agent), policy, ...jup }, arg);
    if (r.dropped.length) process.stderr.write(`Dropped ${r.dropped.length} uncited sentence(s) from the LLM summary.\n`);
    if (values.out) {
      const { writeFile } = await import("node:fs/promises");
      await writeFile(values.out, r.memo + "\n");
      process.stdout.write(`Wrote ${values.out}\n`);
    } else {
      process.stdout.write(r.memo + "\n");
    }
    return 0;
  }

  if (cmd === "scout") {
    const brief = await runScout(
      { cg, sol },
      {
        minLiquidityUsd: values["min-liquidity"] ? Number(values["min-liquidity"]) : cfg.scout.minLiquidityUsd,
        maxPools: values["max-pools"] ? Number(values["max-pools"]) : cfg.scout.maxPools,
      },
    );
    const text = renderBrief(brief);
    process.stdout.write(text + "\n");
    if (values.post) {
      if (!cfg.telegram) {
        process.stderr.write("--post needs TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID\n");
        return 2;
      }
      await postTelegram(cfg.telegram, text);
      process.stdout.write("Posted to Telegram.\n");
    }
    return 0;
  }

  process.stderr.write(USAGE);
  return 1;
}

main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (e) => {
    process.stderr.write(`Error: ${e instanceof Error ? e.message : String(e)}\n`);
    process.exit(1);
  },
);
