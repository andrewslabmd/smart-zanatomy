// Vercel serverless entry for the public demo: every /api/* request lands here.
// The app code is the same as local (apps/api), with three swaps for a public host:
// the catalog comes from R2, text requests use the OpenAI key, and a shared counter caps usage.
import { Catalog } from "../apps/api/dist/glbCatalog.js";
import { createOpenAIRunner } from "../apps/api/dist/openaiRunner.js";
import { createRemoteRateLimiter } from "../apps/api/dist/remoteLimiter.js";
import { createRequestHandler } from "../apps/api/dist/server.js";

const LIMITS = {
  chat: { perVisitor: 40, perDay: 500 },
  voice: { perVisitor: 3, perDay: 40 },
};

let handlerPromise;

async function buildHandler() {
  const env = process.env;
  const response = await fetch(env.CATALOG_URL);
  if (!response.ok) throw new Error(`Catalog download failed (HTTP ${response.status})`);
  const catalog = new Catalog(await response.json());
  return createRequestHandler({
    catalog,
    exportedDir: "/var/empty",
    modelPath: "/var/empty/z-anatomy-raw.glb",
    runner: createOpenAIRunner(env.OPENAI_API_KEY?.trim() ?? "", { model: env.OPENAI_CHAT_MODEL }),
    rateLimiter: createRemoteRateLimiter({ url: env.LIMITS_URL, secret: env.LIMITS_SECRET, limits: LIMITS }),
  });
}

export default async function handler(req, res) {
  handlerPromise ??= buildHandler().catch((error) => {
    handlerPromise = undefined;
    throw error;
  });
  let handle;
  try {
    handle = await handlerPromise;
  } catch {
    res.statusCode = 503;
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.end(JSON.stringify({ error: "The demo is starting up. Please try again in a moment." }));
    return;
  }
  handle(req, res);
}
