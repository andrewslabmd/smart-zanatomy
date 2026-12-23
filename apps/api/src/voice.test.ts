import type { AddressInfo } from "node:net";
import type http from "node:http";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { ClaudeRunner } from "./assistant.js";
import { Catalog, type CatalogItem } from "./glbCatalog.js";
import { createAppServer } from "./server.js";
import {
  DEFAULT_REALTIME_MODEL,
  DEFAULT_REALTIME_VOICE,
  VOICE_TOOL,
  createRealtimeVoiceSession,
  handleVoiceCommand,
  parseSimpleViewCommand,
} from "./voice.js";

const NAMES = ["Heart.t", "Femur.l", "Femur.r", "Liver.s"];
const catalog = new Catalog(NAMES.map((name, meshIndex): CatalogItem => ({ name, meshIndex, parentName: null })));

const TEST_KEY = "unit-test-api-key";
const TEST_SECRET = "unit-test-client-secret";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

describe("createRealtimeVoiceSession", () => {
  it("calls the GA client_secrets endpoint and returns the ephemeral secret", async () => {
    const fetchImpl = vi.fn<typeof fetch>(() => Promise.resolve(jsonResponse({ value: TEST_SECRET, expires_at: 1234 })));
    const session = await createRealtimeVoiceSession(TEST_KEY, { fetchImpl });

    expect(session).toEqual({ clientSecret: TEST_SECRET, expiresAt: 1234, model: DEFAULT_REALTIME_MODEL });
    const [url, init] = fetchImpl.mock.calls[0] ?? [];
    expect(String(url)).toContain("/v1/realtime/client_secrets");
    expect(String(url)).not.toContain("/sessions");
    expect(init?.method).toBe("POST");
    expect(init?.headers).toEqual({ Authorization: `Bearer ${TEST_KEY}`, "Content-Type": "application/json" });
    const body = JSON.parse(String(init?.body)) as {
      session: { type: string; model: string; audio: { output: { voice: string } }; tools: unknown[]; tool_choice: string };
    };
    expect(body.session.type).toBe("realtime");
    expect(body.session.model).toBe(DEFAULT_REALTIME_MODEL);
    expect(body.session.audio.output.voice).toBe(DEFAULT_REALTIME_VOICE);
    expect(body.session.tools).toEqual([VOICE_TOOL]);
    expect(body.session.tool_choice).toBe("auto");
  });

  it("honours the model and voice options and a missing expiry", async () => {
    const fetchImpl = vi.fn<typeof fetch>(() => Promise.resolve(jsonResponse({ value: TEST_SECRET })));
    const session = await createRealtimeVoiceSession(TEST_KEY, { model: "custom-model", voice: "cedar", fetchImpl });
    expect(session).toEqual({ clientSecret: TEST_SECRET, expiresAt: null, model: "custom-model" });
    const body = JSON.parse(String(fetchImpl.mock.calls[0]?.[1]?.body)) as {
      session: { model: string; audio: { output: { voice: string } } };
    };
    expect(body.session.audio.output.voice).toBe("cedar");
  });

  it("throws a clean error on HTTP failure without leaking the key", async () => {
    const fetchImpl = vi.fn<typeof fetch>(() => Promise.resolve(jsonResponse({ error: { message: TEST_KEY } }, 403)));
    const failure = await createRealtimeVoiceSession(TEST_KEY, { fetchImpl }).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toContain("403");
    expect((failure as Error).message).not.toContain(TEST_KEY);
  });

  it("throws a clean error on a network failure or malformed answer", async () => {
    const offline = vi.fn<typeof fetch>(() => Promise.reject(new Error(`boom ${TEST_KEY}`)));
    const offlineError = await createRealtimeVoiceSession(TEST_KEY, { fetchImpl: offline }).catch((error: unknown) => error);
    expect((offlineError as Error).message).not.toContain(TEST_KEY);

    const malformed = vi.fn<typeof fetch>(() => Promise.resolve(jsonResponse({ nope: true })));
    await expect(createRealtimeVoiceSession(TEST_KEY, { fetchImpl: malformed })).rejects.toThrow("unexpected session response");
  });
});

describe("parseSimpleViewCommand", () => {
  it.each(["show all", "Reset camera", "reset", "muestra todo", "mostrar todo", "Show all, please."])(
    "resets the scene for %s",
    (text) => {
      expect(parseSimpleViewCommand(text)?.commands).toEqual([{ type: "show_all" }, { type: "reset_camera" }]);
    },
  );

  it.each([
    ["posterior view", "posterior"],
    ["anterior view", "anterior"],
    ["left view", "left"],
    ["superior view", "superior"],
    ["show the back", "posterior"],
    ["top", "superior"],
    ["bottom view", "inferior"],
  ])("sets the camera for %s", (text, preset) => {
    expect(parseSimpleViewCommand(text)?.commands).toEqual([{ type: "set_view", preset }]);
  });

  it.each(["show the heart", "isolate the left femur", "left", "right", "what does the heart do"])(
    "returns null for %s",
    (text) => {
      expect(parseSimpleViewCommand(text)).toBeNull();
    },
  );
});

describe("handleVoiceCommand", () => {
  const runner = vi.fn<ClaudeRunner>(() =>
    Promise.resolve(JSON.stringify({ reply: "The heart pumps blood.", commands: [] })),
  );

  it("resolves an anatomy request deterministically without calling the runner", async () => {
    runner.mockClear();
    const outcome = await handleVoiceCommand("show the heart", undefined, catalog, runner);
    expect(outcome.status).toBe(200);
    expect(outcome.body.commands.length).toBeGreaterThan(0);
    expect(outcome.body.matchedRawNames).toContain("Heart.t");
    expect(runner).not.toHaveBeenCalled();
  });

  it("answers global commands instantly", async () => {
    runner.mockClear();
    const outcome = await handleVoiceCommand("show all", undefined, catalog, runner);
    expect(outcome.body.commands).toEqual([{ type: "show_all" }, { type: "reset_camera" }]);
    expect(outcome.body.matchedRawNames).toEqual([]);
    expect(runner).not.toHaveBeenCalled();
  });

  it("falls back to the runner when nothing resolves deterministically", async () => {
    runner.mockClear();
    const outcome = await handleVoiceCommand("what does the heart do", undefined, catalog, runner);
    expect(runner).toHaveBeenCalledTimes(1);
    expect(outcome.status).toBe(200);
    expect(outcome.body.reply).toBe("The heart pumps blood.");
  });
});

describe("voice routes", () => {
  const runner: ClaudeRunner = () => Promise.resolve(JSON.stringify({ reply: "ok", commands: [] }));
  const voiceSession = vi.fn<typeof createRealtimeVoiceSession>();
  let server: http.Server;
  let base = "";
  let savedKey: string | undefined;

  beforeAll(async () => {
    savedKey = process.env.OPENAI_API_KEY;
    server = createAppServer({ catalog, exportedDir: "/nonexistent", modelPath: "/nonexistent/model.glb", runner, voiceSession });
    base = await new Promise<string>((resolve) => {
      server.listen(0, "127.0.0.1", () => resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`));
    });
  });

  afterAll(async () => {
    if (savedKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = savedKey;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  const post = (route: string, body: unknown): Promise<Response> =>
    fetch(`${base}${route}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

  it("answers 503 without a configured key", async () => {
    delete process.env.OPENAI_API_KEY;
    const res = await post("/api/voice/session", {});
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: "OPENAI_API_KEY is not configured in .env" });
  });

  it("returns the session, and a clean 502 on upstream failure", async () => {
    process.env.OPENAI_API_KEY = TEST_KEY;
    voiceSession.mockResolvedValueOnce({ clientSecret: TEST_SECRET, expiresAt: null, model: "m" });
    const ok = await post("/api/voice/session", {});
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ clientSecret: TEST_SECRET, expiresAt: null, model: "m" });
    expect(voiceSession.mock.calls[0]?.[0]).toBe(TEST_KEY);

    voiceSession.mockRejectedValueOnce(new Error("upstream failed (HTTP 500)"));
    const bad = await post("/api/voice/session", {});
    expect(bad.status).toBe(502);
    expect(await bad.json()).toEqual({ error: "upstream failed (HTTP 500)" });
  });

  it("rejects non-POST methods", async () => {
    expect((await fetch(`${base}/api/voice/session`)).status).toBe(405);
    expect((await fetch(`${base}/api/voice/command`)).status).toBe(405);
  });

  it("resolves a voice command and validates the body", async () => {
    const res = await post("/api/voice/command", { request: "show all", sceneState: { selectedNames: [] } });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { commands: unknown[] };
    expect(body.commands).toEqual([{ type: "show_all" }, { type: "reset_camera" }]);

    expect((await post("/api/voice/command", { request: "   " })).status).toBe(400);
    expect((await post("/api/voice/command", { request: "x".repeat(501) })).status).toBe(400);
  });
});
