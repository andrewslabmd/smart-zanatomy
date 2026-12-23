import path from "node:path";
import { fileURLToPath } from "node:url";
import { emptyCatalog, loadCatalog, type Catalog } from "./glbCatalog.js";
import { emptyGroupIndex, loadGroupIndex } from "./knowledge/groupsIndex.js";
import { loadAliasData } from "./knowledge/loader.js";
import { buildKnowledgeIndex } from "./knowledge/resolver.js";
import { createAppServer } from "./server.js";

// Same depth from both src/index.ts and dist/index.js: apps/api/<src|dist> -> repo root.
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const EXPORTED_DIR = path.join(REPO_ROOT, "data", "exported");
const MODEL_PATH = path.join(EXPORTED_DIR, "z-anatomy-raw.glb");
const ALIASES_PATH = path.join(REPO_ROOT, "data", "knowledge", "aliases.json");
const GROUPS_PATH = path.join(REPO_ROOT, "data", "knowledge", "groups.json");
const HOST = "127.0.0.1";

function resolvePort(): number {
  const port = Number(process.env.PORT ?? 8787);
  return Number.isInteger(port) && port > 0 && port < 65536 ? port : 8787;
}

async function main(): Promise<void> {
  let catalog: Catalog;
  try {
    catalog = await loadCatalog(MODEL_PATH);
  } catch (error) {
    console.error("[api] Could not read GLB header, continuing with an empty catalog:", error);
    catalog = emptyCatalog;
  }

  try {
    catalog = catalog.withGroups(await loadGroupIndex(GROUPS_PATH));
  } catch (error) {
    console.error("[api] Could not read group index, continuing without anatomical groups:", error);
    catalog = catalog.withGroups(emptyGroupIndex);
  }

  let aliasData;
  try {
    aliasData = await loadAliasData(ALIASES_PATH);
  } catch (error) {
    console.error("[api] Could not read alias data, continuing without TA2 aliases:", error);
  }
  const knowledge = buildKnowledgeIndex(catalog.names, aliasData, undefined, catalog.groups.groups);

  const port = resolvePort();
  createAppServer({ catalog, exportedDir: EXPORTED_DIR, modelPath: MODEL_PATH, knowledge }).listen(port, HOST, () => {
    console.log(`[api] http://${HOST}:${port} — ${catalog.size} raw mesh nodes in catalog`);
  });
}

void main();
