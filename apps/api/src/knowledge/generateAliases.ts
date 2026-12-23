/**
 * Regenerates data/knowledge/aliases.json from the TA2 terminology and the raw GLB catalog:
 *   npx tsx apps/api/src/knowledge/generateAliases.ts
 * The GLB is only read (its node names), never written.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadCatalog } from "../glbCatalog.js";
import { ALIAS_DATA_PATH } from "./aliasIndex.js";
import { buildAliasData, parseTa2, serializeAliasData } from "./buildAliases.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..");
const TA2_PATH = path.join(REPO_ROOT, "data", "raw", "TA2.csv");
const GLB_PATH = path.join(REPO_ROOT, "data", "exported", "z-anatomy-raw.glb");

export async function generateAliases(ta2Path = TA2_PATH, glbPath = GLB_PATH, outPath = ALIAS_DATA_PATH): Promise<void> {
  const catalog = await loadCatalog(glbPath);
  if (catalog.size === 0) throw new Error(`No raw names found in ${glbPath}`);
  const rows = parseTa2(readFileSync(ta2Path, "utf8"));
  const data = buildAliasData(rows, catalog.items.map((item) => item.name));
  mkdirSync(path.dirname(outPath), { recursive: true });
  writeFileSync(outPath, serializeAliasData(data), "utf8");
  console.log(`[aliases] ${data.terms.length} terms, ${Object.keys(data.aliases).length} aliases -> ${outPath}`);
}

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  generateAliases().catch((error: unknown) => {
    console.error(error);
    process.exitCode = 1;
  });
}
