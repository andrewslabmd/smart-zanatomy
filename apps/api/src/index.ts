import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { emptyCatalog, loadCatalog, type Catalog } from "./glbCatalog.js";
import { createOpenAIRunner } from "./openaiRunner.js";
import { createAppServer } from "./server.js";

// Same depth from both src/index.ts and dist/index.js: apps/api/<src|dist> -> repo root.
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const EXPORTED_DIR = path.join(REPO_ROOT, "data", "exported");
const MODEL_PATH = path.join(EXPORTED_DIR, "z-anatomy-raw.glb");
const HOST = "127.0.0.1";

function resolvePort(): number {
  const port = Number(process.env.PORT ?? 8787);
  return Number.isInteger(port) && port > 0 && port < 65536 ? port : 8787;
}

/** Loads the optional local env file (never logs any value). */
function loadLocalEnv(): void {
  const envPath = path.join(REPO_ROOT, ".env");
  if (existsSync(envPath) && typeof process.loadEnvFile === "function") {
    try {
      process.loadEnvFile(envPath);
    } catch (error) {
      console.warn("[api] Could not load .env:", error instanceof Error ? error.message : String(error));
    }
  }
}

async function main(): Promise<void> {
  loadLocalEnv();
  let catalog: Catalog;
  try {
    catalog = await loadCatalog(MODEL_PATH);
  } catch (error) {
    console.error("[api] Could not read GLB header, continuing with an empty catalog:", error);
    catalog = emptyCatalog;
  }

  const port = resolvePort();
  // ASSISTANT_PROVIDER=openai answers text requests with the OpenAI key instead of the local claude CLI.
  const openaiKey = process.env.OPENAI_API_KEY?.trim() ?? "";
  const runner =
    process.env.ASSISTANT_PROVIDER === "openai" && openaiKey !== ""
      ? createOpenAIRunner(openaiKey, { model: process.env.OPENAI_CHAT_MODEL })
      : undefined;
  createAppServer({ catalog, exportedDir: EXPORTED_DIR, modelPath: MODEL_PATH, runner }).listen(port, HOST, () => {
    console.log(`[api] http://${HOST}:${port} — ${catalog.size} raw mesh nodes in catalog`);
  });
}

void main();
