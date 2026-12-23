import type { SceneCommand } from "./sceneState";
import type { ChatResponse } from "../../api/src/commands";

export type { ChatResponse };

export const MODEL_URL = "/api/model/z-anatomy-raw.glb";

export interface HealthResult {
  ok: boolean;
  modelPresent: boolean;
  meshNodeCount: number;
  modelVersion?: string | null;
}

export interface ChatTurn {
  role: "user" | "assistant";
  content: string;
}

export interface ChatPayload {
  message: string;
  history: ChatTurn[];
  sceneState: {
    selectedNames: string[];
    isolatedNames: string[];
    hiddenNames: string[];
    faded: boolean;
    viewPreset?: string;
  };
}

export async function fetchHealth(signal?: AbortSignal): Promise<HealthResult> {
  const res = await fetch("/api/health", { signal });
  if (!res.ok) throw new Error(`Health check failed (${res.status})`);
  return (await res.json()) as HealthResult;
}

function isChatResponse(value: unknown): value is ChatResponse {
  return typeof value === "object" && value !== null && "reply" in value && "commands" in value;
}

/** Returns the assistant answer; model failures arrive as a `modelError` field (HTTP 502). */
export async function postChat(payload: ChatPayload): Promise<ChatResponse> {
  const res = await fetch("/api/assistant/chat", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  const body: unknown = await res.json().catch(() => null);
  if (isChatResponse(body)) return body;
  const detail = typeof body === "object" && body !== null && "error" in body ? String((body as { error: unknown }).error) : res.statusText;
  throw new Error(detail || `Assistant request failed (${res.status})`);
}

export interface VoiceSessionResponse {
  clientSecret: string;
  expiresAt: number | null;
  model: string;
}

function isVoiceSession(value: unknown): value is VoiceSessionResponse {
  return typeof value === "object" && value !== null && typeof (value as { clientSecret?: unknown }).clientSecret === "string";
}

function errorDetail(body: unknown, fallback: string): string {
  const detail = typeof body === "object" && body !== null ? (body as { error?: unknown }).error : undefined;
  return typeof detail === "string" && detail !== "" ? detail : fallback;
}

/** Asks the API for an ephemeral OpenAI Realtime client secret (the real key never reaches the browser). */
export async function postVoiceSession(signal?: AbortSignal): Promise<VoiceSessionResponse> {
  const res = await fetch("/api/voice/session", { method: "POST", signal });
  const body: unknown = await res.json().catch(() => null);
  if (res.ok && isVoiceSession(body)) return body;
  throw new Error(errorDetail(body, `Voice session request failed (${res.status})`));
}

/** Resolves a spoken scene request to scene commands (same response shape as the chat endpoint). */
export async function postVoiceCommand(request: string, sceneState: ChatPayload["sceneState"], signal?: AbortSignal): Promise<ChatResponse> {
  const res = await fetch("/api/voice/command", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ request, sceneState }),
    signal,
  });
  const body: unknown = await res.json().catch(() => null);
  if (isChatResponse(body)) return body;
  throw new Error(errorDetail(body, `Voice command failed (${res.status})`));
}

export type { SceneCommand };
