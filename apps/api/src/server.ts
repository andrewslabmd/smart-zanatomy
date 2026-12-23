import { createReadStream } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { z } from "zod";
import { handleChat, runClaude, type ClaudeRunner } from "./assistant.js";
import { chatRequestSchema } from "./commands.js";
import type { Catalog } from "./glbCatalog.js";
import { createRealtimeVoiceSession, handleVoiceCommand } from "./voice.js";

export const MODEL_ROUTE = "/api/model/z-anatomy-raw.glb";
const MAX_BODY_BYTES = 256 * 1024;
const DEFAULT_CATALOG_LIMIT = 200;

export interface ServerOptions {
  catalog: Catalog;
  /** Directory the model file must stay inside (`<repo>/data/exported`). */
  exportedDir: string;
  /** Absolute path of the raw GLB. */
  modelPath: string;
  runner?: ClaudeRunner;
  /** Mints the realtime voice client secret; defaults to the OpenAI Realtime GA endpoint. */
  voiceSession?: typeof createRealtimeVoiceSession;
  /** Optional usage cap for public deployments; resolves false when the visitor or the day is over its limit. */
  rateLimiter?: RateLimiter;
}

export type LimitedRoute = "chat" | "voice";
export type RateLimiter = (route: LimitedRoute, req: http.IncomingMessage) => Promise<boolean>;

const LIMIT_MESSAGE = "The public demo has reached its usage limit for now. Please try again later.";

async function withinLimit(options: ServerOptions, route: LimitedRoute, req: http.IncomingMessage): Promise<boolean> {
  if (options.rateLimiter === undefined) return true;
  try {
    return await options.rateLimiter(route, req);
  } catch {
    // If the limiter itself is unreachable, fail closed: never spend without a cap.
    return false;
  }
}

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

const catalogQuerySchema = z.object({
  q: z.string().max(200).optional(),
  limit: z.coerce.number().int().min(1).max(1000).default(DEFAULT_CATALOG_LIMIT),
});

const voiceCommandSchema = z.object({
  request: z.string().trim().min(1).max(500),
  sceneState: chatRequestSchema.shape.sceneState,
});

interface ModelMeta {
  real: string;
  size: number;
  version: string;
}

async function getModelMeta(options: ServerOptions): Promise<ModelMeta | null> {
  const real = await resolveInside(options.exportedDir, options.modelPath);
  if (real === null) return null;
  const info = await stat(real);
  return {
    real,
    size: info.size,
    version: `${info.size}-${Math.trunc(info.mtimeMs)}`,
  };
}

function sendJson(res: http.ServerResponse, status: number, body: unknown, extraHeaders?: Record<string, string>): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(payload),
    ...extraHeaders,
  });
  res.end(payload);
}

async function readJsonBody(req: http.IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string);
    size += buffer.length;
    if (size > MAX_BODY_BYTES) {
      throw new HttpError(413, "Request body too large");
    }
    chunks.push(buffer);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
  } catch {
    throw new HttpError(400, "Request body must be valid JSON");
  }
}

/** Resolves symlinks and returns the real path only if it stays inside `baseDir`. */
export async function resolveInside(baseDir: string, target: string): Promise<string | null> {
  try {
    const [base, real] = await Promise.all([realpath(baseDir), realpath(target)]);
    const relative = path.relative(base, real);
    if (relative === "" || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
      return null;
    }
    return real;
  } catch {
    return null;
  }
}

async function serveModel(req: http.IncomingMessage, res: http.ServerResponse, options: ServerOptions): Promise<void> {
  const meta = await getModelMeta(options);
  if (meta === null) {
    sendJson(res, 404, { error: "Raw model not found. Expected data/exported/z-anatomy-raw.glb" });
    return;
  }
  const etag = `W/"${meta.version}"`;
  if (req.headers["if-none-match"] === etag) {
    res.writeHead(304, {
      "Cache-Control": "no-cache",
      ETag: etag,
    });
    res.end();
    return;
  }
  res.writeHead(200, {
    "Content-Type": "model/gltf-binary",
    "Content-Length": meta.size,
    "Cache-Control": "no-cache",
    ETag: etag,
  });
  if (req.method === "HEAD") {
    res.end();
    return;
  }
  try {
    await pipeline(createReadStream(meta.real), res);
  } catch {
    res.destroy();
  }
}

async function serveVoiceSession(res: http.ServerResponse, options: ServerOptions): Promise<void> {
  const apiKey = process.env.OPENAI_API_KEY?.trim() ?? "";
  if (apiKey === "") {
    sendJson(res, 503, { error: "OPENAI_API_KEY is not configured in .env" });
    return;
  }
  const createSession = options.voiceSession ?? createRealtimeVoiceSession;
  try {
    const session = await createSession(apiKey, {
      model: process.env.OPENAI_REALTIME_MODEL,
      voice: process.env.OPENAI_REALTIME_VOICE,
    });
    sendJson(res, 200, session, { "Cache-Control": "no-store" });
  } catch (error) {
    sendJson(res, 502, { error: error instanceof Error ? error.message : "Voice session request failed" });
  }
}

async function route(req: http.IncomingMessage, res: http.ServerResponse, options: ServerOptions): Promise<void> {
  const url = new URL(req.url ?? "/", "http://localhost");
  const method = req.method ?? "GET";
  const runner = options.runner ?? runClaude;

  switch (url.pathname) {
    case "/api/health": {
      if (method !== "GET") throw new HttpError(405, "Method not allowed");
      const meta = await getModelMeta(options);
      sendJson(
        res,
        200,
        {
          ok: true,
          modelPresent: meta !== null,
          meshNodeCount: options.catalog.size,
          modelVersion: meta?.version ?? null,
        },
        { "Cache-Control": "no-store" },
      );
      return;
    }
    case MODEL_ROUTE: {
      if (method !== "GET" && method !== "HEAD") throw new HttpError(405, "Method not allowed");
      await serveModel(req, res, options);
      return;
    }
    case "/api/scene/catalog": {
      if (method !== "GET") throw new HttpError(405, "Method not allowed");
      const query = catalogQuerySchema.safeParse({
        q: url.searchParams.get("q") ?? undefined,
        limit: url.searchParams.get("limit") ?? undefined,
      });
      if (!query.success) {
        sendJson(res, 400, { error: "Invalid query", issues: query.error.issues });
        return;
      }
      sendJson(res, 200, options.catalog.search(query.data.q, query.data.limit));
      return;
    }
    case "/api/assistant/chat": {
      if (method !== "POST") throw new HttpError(405, "Method not allowed");
      const parsed = chatRequestSchema.safeParse(await readJsonBody(req));
      if (!parsed.success) {
        sendJson(res, 400, { error: "Invalid chat request", issues: parsed.error.issues });
        return;
      }
      if (!(await withinLimit(options, "chat", req))) {
        sendJson(res, 429, { error: LIMIT_MESSAGE });
        return;
      }
      const outcome = await handleChat(parsed.data, options.catalog, runner);
      sendJson(res, outcome.status, outcome.body);
      return;
    }
    case "/api/voice/session": {
      if (method !== "POST") throw new HttpError(405, "Method not allowed");
      if (!(await withinLimit(options, "voice", req))) {
        sendJson(res, 429, { error: LIMIT_MESSAGE });
        return;
      }
      await serveVoiceSession(res, options);
      return;
    }
    case "/api/voice/command": {
      if (method !== "POST") throw new HttpError(405, "Method not allowed");
      const parsed = voiceCommandSchema.safeParse(await readJsonBody(req));
      if (!parsed.success) {
        sendJson(res, 400, { error: "Invalid voice command", issues: parsed.error.issues });
        return;
      }
      if (!(await withinLimit(options, "chat", req))) {
        sendJson(res, 429, { error: LIMIT_MESSAGE });
        return;
      }
      const outcome = await handleVoiceCommand(parsed.data.request, parsed.data.sceneState, options.catalog, runner);
      sendJson(res, outcome.status, outcome.body);
      return;
    }
    default:
      throw new HttpError(404, "Not found");
  }
}

export type RequestHandler = (req: http.IncomingMessage, res: http.ServerResponse) => void;

/** The app's request handler on its own, for hosts that bring their own HTTP server (serverless functions). */
export function createRequestHandler(options: ServerOptions): RequestHandler {
  return (req, res) => {
    route(req, res, options).catch((error: unknown) => {
      if (res.headersSent) {
        res.destroy();
        return;
      }
      if (error instanceof HttpError) {
        sendJson(res, error.status, { error: error.message });
        return;
      }
      sendJson(res, 500, { error: "Internal server error" });
    });
  };
}

export function createAppServer(options: ServerOptions): http.Server {
  return http.createServer(createRequestHandler(options));
}
