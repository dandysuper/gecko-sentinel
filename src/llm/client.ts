import type { FetchLike } from "../types.js";

export interface ChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | null;
  tool_calls?: { id: string; type: "function"; function: { name: string; arguments: string } }[];
  tool_call_id?: string;
}

export interface ToolSpec {
  name: string;
  description: string;
  parameters: unknown;
}

export interface LlmProvider {
  chat(messages: ChatMessage[], tools?: readonly ToolSpec[], opts?: { signal?: AbortSignal }): Promise<ChatMessage>;
}

/** Any OpenAI-compatible /chat/completions endpoint (OpenAI, OpenRouter, Together, vLLM, Ollama...). */
export class OpenAICompatibleProvider implements LlmProvider {
  constructor(
    private readonly cfg: { baseUrl: string; apiKey: string; model: string },
    private readonly doFetch: FetchLike = (u, i) => fetch(u, i),
  ) {}

  async chat(messages: ChatMessage[], tools?: readonly ToolSpec[], opts?: { signal?: AbortSignal }): Promise<ChatMessage> {
    const body: Record<string, unknown> = { model: this.cfg.model, messages, temperature: 0.2 };
    if (tools?.length) body.tools = tools.map((t) => ({ type: "function", function: t }));
    const res = await this.doFetch(`${this.cfg.baseUrl.replace(/\/$/, "")}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${this.cfg.apiKey}` },
      body: JSON.stringify(body),
      signal: opts?.signal,
    });
    if (!res.ok) throw new Error(`LLM ${res.status}: ${(await res.text()).slice(0, 200)}`);
    const json = (await res.json()) as { choices: { message: ChatMessage }[] };
    const msg = json.choices[0]?.message;
    if (!msg) throw new Error("LLM returned no choices");
    return msg;
  }
}
