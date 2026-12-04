import { describe, it, expect } from "vitest";
import { chatWithRetry, isRetryableLlmError } from "../src/agent/chat.js";

describe("chatWithRetry", () => {
  it("retries LLM 429 then succeeds", async () => {
    let n = 0;
    const out = await chatWithRetry(async () => { if (n++ < 2) throw new Error("LLM 429: busy"); return "ok"; }, new AbortController().signal, [1, 1]);
    expect(out).toBe("ok");
    expect(n).toBe(3);
  });
  it("gives a plain message after retries are exhausted (no upstream body)", async () => {
    await expect(chatWithRetry(async () => { throw new Error("LLM 429: {\"secret upstream body\"}"); }, new AbortController().signal, [1])).rejects.toThrow(/provider is busy/);
  });
  it("does not retry non-retryable errors", async () => {
    let n = 0;
    await expect(chatWithRetry(async () => { n++; throw new Error("LLM 400: bad"); }, new AbortController().signal, [1, 1])).rejects.toThrow(/LLM 400/);
    expect(n).toBe(1);
    expect(isRetryableLlmError(new Error("LLM 503: x"))).toBe(true);
  });
});
