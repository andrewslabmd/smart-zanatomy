/**
 * Generates data/knowledge/groups.json from Z-Anatomy's extracted hierarchy.
 *
 *   1. blender --background data/raw/extracted/Z-Anatomy/Startup.blend \
 *        --python apps/api/tools/extract-collections.py -- /tmp/z-anatomy-hierarchy.json
 *   2. npx tsx apps/api/src/knowledge/generateGroups.ts --hierarchy /tmp/z-anatomy-hierarchy.json
 *
 * Options: --glb <path> (default data/exported/z-anatomy-raw.glb), --out <path> (default
 * data/knowledge/groups.json; only data/knowledge and apps/api/src/knowledge are accepted).
 * Nothing under data/raw or data/exported is ever written.
 */
import { readFile, mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildGroupIndex, extractedHierarchySchema, serializeGroupIndex } from "./buildGroups.js";
import { CURATED_GROUPS } from "./curatedGroups.js";
import { loadCatalog } from "../glbCatalog.js";
import { GROUPS_PATH, parseGroupIndex } from "./groupIndex.js";

const REPO_ROOT = path.resolve(path.dirname(GROUPS_PATH), "..", "..");
const DEFAULT_GLB = path.join(REPO_ROOT, "data", "exported", "z-anatomy-raw.glb");
const ALLOWED_OUTPUT_DIRS = [path.join(REPO_ROOT, "data", "knowledge"), path.join(REPO_ROOT, "apps", "api", "src", "knowledge")];

export function parseArgs(argv: readonly string[]): Map<string, string> {
  const options = new Map<string, string>();
  for (let i = 0; i < argv.length; i += 2) {
    const flag = argv[i];
    const value = argv[i + 1];
    if (flag === undefined || !flag.startsWith("--") || value === undefined) {
      throw new Error(`Unexpected argument "${flag ?? ""}". Usage: --hierarchy <json> [--glb <glb>] [--out <json>]`);
    }
    options.set(flag.slice(2), value);
  }
  return options;
}

/** The output may only land in the knowledge directories, never in raw or exported data. */
export function assertAllowedOutput(outPath: string): string {
  const resolved = path.resolve(outPath);
  const allowed = ALLOWED_OUTPUT_DIRS.some((dir) => resolved.startsWith(`${dir}${path.sep}`));
  if (!allowed) throw new Error(`Refusing to write ${resolved}: output must be inside data/knowledge or apps/api/src/knowledge`);
  return resolved;
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  const hierarchyPath = options.get("hierarchy");
  if (hierarchyPath === undefined) throw new Error("Missing --hierarchy <json> (see the header of this file)");
  const outPath = assertAllowedOutput(options.get("out") ?? GROUPS_PATH);

  const catalog = await loadCatalog(options.get("glb") ?? DEFAULT_GLB);
  if (catalog.size === 0) throw new Error("The raw GLB catalog is empty or missing; cannot validate group members");
  const hierarchy = extractedHierarchySchema.parse(JSON.parse(await readFile(hierarchyPath, "utf8")) as unknown);

  const data = buildGroupIndex(hierarchy, catalog.names, CURATED_GROUPS);
  const index = parseGroupIndex(data);
  const validation = index.validate(catalog.names);
  if (validation.unmatched.length > 0) throw new Error(`${validation.unmatched.length} group members are not raw GLB names`);

  await mkdir(path.dirname(outPath), { recursive: true });
  await writeFile(outPath, serializeGroupIndex(data), "utf8");

  const { stats } = data;
  console.log(`wrote ${outPath}`);
  console.log(`groups: ${stats.groups} ${JSON.stringify(stats.byKind)}`);
  console.log(`model meshes: ${stats.modelMeshes} (grouped ${stats.modelMeshesGrouped}, ungrouped ${stats.modelMeshesUngrouped})`);
  console.log(`hierarchy members: ${stats.referencedObjects} referenced, ${stats.matchedObjects} matched in the GLB`);
  console.log(
    `members NOT matched: ${stats.unmatchedObjects.total} ` +
      `(${stats.unmatchedObjects.helperOrLabel} labels/helpers, ${stats.unmatchedObjects.anatomicalNotExported} anatomical objects not exported)`,
  );
  console.log(`members checked against the GLB: ${validation.checked}, mismatches: ${validation.unmatched.length}`);
}

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}
