#!/usr/bin/env node
import { loadConfig } from "../config.js";
import { CoinGeckoClient } from "../coingecko/client.js";
import { CoinGeckoApi } from "../coingecko/endpoints.js";
import { SolanaClient } from "../solana/client.js";
import { OpenAICompatibleProvider } from "../llm/client.js";
import { JupiterClient } from "../jupiter/client.js";
import { web3SwapRpc } from "../swap/prepare.js";
import { DEFAULT_POLICY, parsePolicy } from "../policy/policy.js";
import { startServer } from "./server.js";

const cfg = loadConfig();
const cg = new CoinGeckoApi(new CoinGeckoClient({ apiKey: cfg.coingeckoApiKey, baseUrl: cfg.coingeckoBaseUrl, keyType: cfg.coingeckoKeyType }));
let policy = DEFAULT_POLICY;
if (process.env.POLICY_FILE) {
  const { readFileSync } = await import("node:fs");
  policy = parsePolicy(JSON.parse(readFileSync(process.env.POLICY_FILE, "utf8")));
}
// Catalyst AppSail injects X_ZOHO_CATALYST_LISTEN_PORT; bind 0.0.0.0 there.
const port = Number(process.env.X_ZOHO_CATALYST_LISTEN_PORT ?? process.env.PORT ?? 8787);
const host = process.env.HOST ?? (process.env.X_ZOHO_CATALYST_LISTEN_PORT ? "0.0.0.0" : "127.0.0.1");
const dailyUpstreamCap = Number(process.env.DAILY_UPSTREAM_CAP ?? 0);
await startServer(
  {
    cg,
    sol: new SolanaClient(cfg.solanaRpcUrl),
    jupiter: new JupiterClient(),
    rpc: web3SwapRpc(cfg.solanaRpcUrl),
    llm: cfg.llm ? new OpenAICompatibleProvider(cfg.llm) : null,
    policy,
    publicBaseUrl: process.env.PUBLIC_BASE_URL,
    trustProxy: process.env.TRUST_PROXY === "1",
    trustCloudflare: process.env.TRUST_CLOUDFLARE === "1",
    edgeSecret: process.env.EDGE_SECRET || undefined,
    limits: dailyUpstreamCap ? { analyzePerMin: 10, preparePerMin: 4, maxInFlight: 4, cacheTtlMs: 30_000, maxAmountSol: 1, dailyUpstreamCap } : undefined,
    assetVersion: process.env.ASSET_VERSION,
    secrets: [cfg.coingeckoApiKey ?? "", cfg.llm?.apiKey ?? ""],
  },
  port,
  host,
);
process.stdout.write(`ApeGuard server on http://${host}:${port} (CoinGecko mode: ${cfg.coingeckoKeyType}, LLM: ${cfg.llm ? "on" : "off"})\n`);
