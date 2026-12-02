import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";

describe("loadConfig", () => {
  it("treats .env.example placeholders as unset", () => {
    const c = loadConfig({ COINGECKO_API_KEY: "your-coingecko-pro-api-key", LLM_API_KEY: "your-llm-api-key" });
    expect(c.coingeckoApiKey).toBeUndefined();
    expect(c.llm).toBeNull();
    expect(c.telegram).toBeNull();
  });
  it("defaults to the Pro base URL and picks up real values", () => {
    const c = loadConfig({ COINGECKO_PRO_API_KEY: "abc", LLM_API_KEY: "sk", TELEGRAM_BOT_TOKEN: "t", TELEGRAM_CHAT_ID: "1" });
    expect(c.coingeckoBaseUrl).toBe("https://pro-api.coingecko.com/api/v3");
    expect(c.llm?.model).toBe("gpt-4o-mini");
    expect(c.telegram).toEqual({ token: "t", chatId: "1" });
  });
  it("supports demo keys", () => {
    expect(loadConfig({ COINGECKO_API_KEY: "k", COINGECKO_KEY_TYPE: "demo" }).coingeckoBaseUrl).toBe("https://api.coingecko.com/api/v3");
  });
  it("falls back to the keyless public onchain API when there is no key", () => {
    const c = loadConfig({ COINGECKO_API_KEY: "your-coingecko-pro-api-key" });
    expect(c.coingeckoKeyType).toBe("keyless");
    expect(c.coingeckoBaseUrl).toBe("https://api.geckoterminal.com/api/v2");
  });
});

describe("pro key env", () => {
  it("COINGECKO_PRO_API_KEY selects Pro mode and wins over the legacy name", () => {
    const c = loadConfig({ COINGECKO_PRO_API_KEY: "pro-key", COINGECKO_API_KEY: "old" });
    expect(c.coingeckoKeyType).toBe("pro");
    expect(c.coingeckoApiKey).toBe("pro-key");
    expect(c.coingeckoBaseUrl).toBe("https://pro-api.coingecko.com/api/v3");
  });
});
