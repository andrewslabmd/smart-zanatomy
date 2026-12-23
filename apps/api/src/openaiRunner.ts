import type { ClaudeRunner } from "./assistant.js";

export const DEFAULT_OPENAI_CHAT_MODEL = "gpt-5.4-mini";
const OPENAI_CHAT_URL = "https://api.openai.com/v1/chat/completions";
const OPENAI_TIMEOUT_MS = 60_000;

export interface OpenAIRunnerOptions {
  model?: string;
  /** Injectable for tests; defaults to the global `fetch`. */
  fetchImpl?: typeof fetch;
}

interface ChatCompletion {
  choices?: { message?: { content?: unknown } }[];
}

/**
 * Same contract as the Claude CLI runner: the prompt goes in, the model's text answer comes out.
 * The answer is requested as a JSON object, which is what `handleChat` expects. Errors never carry the key.
 */
export function createOpenAIRunner(apiKey: string, options: OpenAIRunnerOptions = {}): ClaudeRunner {
  const model = options.model?.trim() || DEFAULT_OPENAI_CHAT_MODEL;
  const doFetch = options.fetchImpl ?? fetch;

  return async (prompt) => {
    let response: Response;
    try {
      response = await doFetch(OPENAI_CHAT_URL, {
        method: "POST",
        headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          model,
          response_format: { type: "json_object" },
          messages: [{ role: "user", content: prompt }],
        }),
        signal: AbortSignal.timeout(OPENAI_TIMEOUT_MS),
      });
    } catch {
      throw new Error("Could not reach the OpenAI service");
    }
    if (!response.ok) {
      throw new Error(`OpenAI request failed (HTTP ${response.status})`);
    }
    const body = (await response.json().catch(() => null)) as ChatCompletion | null;
    const content = body?.choices?.[0]?.message?.content;
    if (typeof content !== "string" || content.trim() === "") {
      throw new Error("OpenAI returned an empty answer");
    }
    return content;
  };
}
