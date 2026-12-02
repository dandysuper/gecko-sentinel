import "dotenv/config";

export interface Config {
  coingeckoApiKey: string | undefined;
  coingeckoBaseUrl: string;
  coingeckoKeyType: "pro" | "demo";
  solanaRpcUrl: string;
  llm: { baseUrl: string; apiKey: string; model: string } | null;
  telegram: { token: string; chatId: string } | null;
  scout: { minLiquidityUsd: number; maxPools: number };
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const placeholder = (v: string | undefined) => !v || v.startsWith("your-");
  const keyType = env.COINGECKO_KEY_TYPE === "demo" ? "demo" : "pro";
  const llmKey = env.LLM_API_KEY;
  const tg = env.TELEGRAM_BOT_TOKEN;
  return {
    coingeckoApiKey: placeholder(env.COINGECKO_API_KEY) ? undefined : env.COINGECKO_API_KEY,
    coingeckoBaseUrl:
      env.COINGECKO_BASE_URL ??
      (keyType === "pro" ? "https://pro-api.coingecko.com/api/v3" : "https://api.coingecko.com/api/v3"),
    coingeckoKeyType: keyType,
    solanaRpcUrl: env.SOLANA_RPC_URL ?? "https://api.mainnet-beta.solana.com",
    llm: placeholder(llmKey)
      ? null
      : {
          baseUrl: env.LLM_BASE_URL ?? "https://api.openai.com/v1",
          apiKey: llmKey as string,
          model: env.LLM_MODEL ?? "gpt-4o-mini",
        },
    telegram:
      placeholder(tg) || placeholder(env.TELEGRAM_CHAT_ID)
        ? null
        : { token: tg as string, chatId: env.TELEGRAM_CHAT_ID as string },
    scout: {
      minLiquidityUsd: Number(env.SCOUT_MIN_LIQUIDITY_USD ?? 5000),
      maxPools: Number(env.SCOUT_MAX_POOLS ?? 10),
    },
  };
}
