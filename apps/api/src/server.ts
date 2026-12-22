import { createReadStream } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { z } from "zod";
import { handleChat, runClaude, type ClaudeRunner } from "./assistant.js";
import { chatRequestSchema } from "./commands.js";
import type { Catalog } from "./glbCatalog.js";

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

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(payload),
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

async function modelPresent(options: ServerOptions): Promise<boolean> {
  const real = await resolveInside(options.exportedDir, options.modelPath);
  return real !== null;
}

async function serveModel(req: http.IncomingMessage, res: http.ServerResponse, options: ServerOptions): Promise<void> {
  const real = await resolveInside(options.exportedDir, options.modelPath);
  if (real === null) {
    sendJson(res, 404, { error: "Raw model not found. Expected data/exported/z-anatomy-raw.glb" });
    return;
  }
  const info = await stat(real);
  res.writeHead(200, {
    "Content-Type": "model/gltf-binary",
    "Content-Length": info.size,
    "Cache-Control": "public, max-age=3600",
  });
  if (req.method === "HEAD") {
    res.end();
    return;
  }
  try {
    await pipeline(createReadStream(real), res);
  } catch {
    res.destroy();
  }
}

async function route(req: http.IncomingMessage, res: http.ServerResponse, options: ServerOptions): Promise<void> {
  const url = new URL(req.url ?? "/", "http://localhost");
  const method = req.method ?? "GET";
  const runner = options.runner ?? runClaude;

  switch (url.pathname) {
    case "/api/health": {
      if (method !== "GET") throw new HttpError(405, "Method not allowed");
      sendJson(res, 200, {
        ok: true,
        modelPresent: await modelPresent(options),
        meshNodeCount: options.catalog.size,
      });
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
      const outcome = await handleChat(parsed.data, options.catalog, runner);
      sendJson(res, outcome.status, outcome.body);
      return;
    }
    default:
      throw new HttpError(404, "Not found");
  }
}

export function createAppServer(options: ServerOptions): http.Server {
  return http.createServer((req, res) => {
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
  });
}
