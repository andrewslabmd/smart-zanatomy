import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { loadCatalog } from "../glbCatalog.js";
import { buildAliasData, parseTa2Csv, serializeAliasData } from "./aliasData.js";
import { loadGroupIndex } from "./groupsIndex.js";

/**
 * Regenerates data/knowledge/aliases.json from the untouched TA2.csv and the raw GLB catalog.
 * Run from the repository root: `npx tsx apps/api/src/knowledge/generate.ts`.
 * Only reads data/raw and data/exported; writes only data/knowledge.
 */

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..");

export const TA2_PATH = path.join(REPO_ROOT, "data", "raw", "TA2.csv");
export const GLB_PATH = path.join(REPO_ROOT, "data", "exported", "z-anatomy-raw.glb");
export const GROUPS_PATH = path.join(REPO_ROOT, "data", "knowledge", "groups.json");
export const ALIASES_PATH = path.join(REPO_ROOT, "data", "knowledge", "aliases.json");

export async function generateAliasFile(outputPath = ALIASES_PATH): Promise<{ entries: number; languages: string[] }> {
  const catalog = await loadCatalog(GLB_PATH);
  if (catalog.size === 0) throw new Error(`No raw mesh names found in ${GLB_PATH}`);
  const rows = parseTa2Csv(await readFile(TA2_PATH, "utf8"));
  const groups = await loadGroupIndex(GROUPS_PATH);
  const groupNames = groups.groups.flatMap((group) => [group.name, ...group.aliases]);
  const data = buildAliasData(rows, catalog.names, "data/raw/TA2.csv", groupNames);
  await mkdir(path.dirname(outputPath), { recursive: true });
  await writeFile(outputPath, serializeAliasData(data), "utf8");
  return { entries: data.entries.length, languages: data.languages };
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  generateAliasFile().then(
    (summary) => console.log(`[knowledge] wrote ${ALIASES_PATH}: ${summary.entries} entries, languages ${summary.languages.join(",")}`),
    (error: unknown) => {
      console.error("[knowledge] generation failed:", error instanceof Error ? error.message : error);
      process.exitCode = 1;
    },
  );
}
