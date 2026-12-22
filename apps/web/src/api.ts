import type { SceneCommand } from "./sceneState";
import type { ChatResponse } from "../../api/src/commands";

export type { ChatResponse };

export const MODEL_URL = "/api/model/z-anatomy-raw.glb";

export interface CatalogItem {
  name: string;
  meshIndex: number;
  parentName: string | null;
}

export interface CatalogResult {
  total: number;
  items: CatalogItem[];
}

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

export async function fetchCatalog(query: string, limit: number, signal?: AbortSignal): Promise<CatalogResult> {
  const safeLimit = Math.max(1, Math.min(500, Math.trunc(limit) || 200));
  const url = new URL("/api/scene/catalog", window.location.origin);
  url.searchParams.set("limit", String(safeLimit));
  const trimmed = query.trim();
  if (trimmed) url.searchParams.set("q", trimmed);
  const res = await fetch(url.pathname + url.search, { signal });
  if (!res.ok) throw new Error(`Catalog request failed (${res.status})`);
  return (await res.json()) as CatalogResult;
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

export type { SceneCommand };
