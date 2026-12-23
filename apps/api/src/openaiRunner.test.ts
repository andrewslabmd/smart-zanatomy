import { describe, expect, it, vi } from "vitest";
import { DEFAULT_OPENAI_CHAT_MODEL, createOpenAIRunner } from "./openaiRunner.js";

const KEY = "unit-test-key";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

describe("createOpenAIRunner", () => {
  it("sends the prompt as a JSON-mode chat request and returns the answer text", async () => {
    const fetchImpl = vi.fn<typeof fetch>(() =>
      Promise.resolve(jsonResponse({ choices: [{ message: { content: '{"reply":"ok","commands":[]}' } }] })),
    );
    const answer = await createOpenAIRunner(KEY, { fetchImpl })("show the heart");

    expect(answer).toBe('{"reply":"ok","commands":[]}');
    const [url, init] = fetchImpl.mock.calls[0] ?? [];
    expect(String(url)).toContain("/v1/chat/completions");
    const body = JSON.parse(String(init?.body)) as { model: string; response_format: { type: string }; messages: { content: string }[] };
    expect(body.model).toBe(DEFAULT_OPENAI_CHAT_MODEL);
    expect(body.response_format.type).toBe("json_object");
    expect(body.messages[0]?.content).toBe("show the heart");
  });

  it("fails cleanly without leaking the key", async () => {
    const fetchImpl = vi.fn<typeof fetch>(() => Promise.resolve(jsonResponse({ error: KEY }, 401)));
    const failure = await createOpenAIRunner(KEY, { fetchImpl })("x").catch((error: unknown) => error);
    expect((failure as Error).message).toContain("401");
    expect((failure as Error).message).not.toContain(KEY);
  });

  it("rejects an empty answer", async () => {
    const fetchImpl = vi.fn<typeof fetch>(() => Promise.resolve(jsonResponse({ choices: [] })));
    await expect(createOpenAIRunner(KEY, { fetchImpl })("x")).rejects.toThrow("empty answer");
  });
});
