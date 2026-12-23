/**
 * Regenerates data/knowledge/groups.json from Z-Anatomy's hierarchy and the raw GLB catalog.
 *
 * 1. Dump the hierarchy with headless Blender (the .blend is only read):
 *      blender --background data/raw/extracted/Z-Anatomy/Startup.blend \
 *        --python apps/api/src/knowledge/dumpCollections.py -- z-anatomy-hierarchy.json
 *    (the dump is written to the system temp directory; only a bare *.json file name is accepted)
 *    (data/raw/extracted/Z-Anatomy comes from data/raw/Z-Anatomy.zip)
 * 2. Build the index, validating every member against the GLB node names:
 *      npx tsx apps/api/src/knowledge/generateGroups.ts [z-anatomy-hierarchy.json]
 * The GLB is only read (its node names), never written.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadCatalog } from "../glbCatalog.js";
import { buildGroupData, parseHierarchyDump, serializeGroupData } from "./buildGroups.js";
import { resolveDumpPath } from "./dumpPath.js";
import { GROUP_DATA_PATH } from "./groupIndex.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..");
const GLB_PATH = path.join(REPO_ROOT, "data", "exported", "z-anatomy-raw.glb");
const DEFAULT_DUMP_PATH = resolveDumpPath(undefined);

export async function generateGroups(dumpPath = DEFAULT_DUMP_PATH, glbPath = GLB_PATH, outPath = GROUP_DATA_PATH): Promise<void> {
  const catalog = await loadCatalog(glbPath);
  if (catalog.size === 0) throw new Error(`No raw names found in ${glbPath}`);
  const dump = parseHierarchyDump(JSON.parse(readFileSync(dumpPath, "utf8")));
  const data = buildGroupData(dump, catalog.names);
  mkdirSync(path.dirname(outPath), { recursive: true });
  writeFileSync(outPath, serializeGroupData(data), "utf8");
  const { stats } = data;
  console.log(`[groups] ${data.groups.length} groups -> ${outPath}`);
  console.log(
    `[groups] members: ${stats.sourceMembers} distinct names in the hierarchy, ${stats.matchedMembers} matched in the GLB, ` +
      `${stats.unmatchedMembers} not matched (${stats.unmatchedHelperMembers} helper objects, ${stats.unmatchedOtherMembers} others)`,
  );
  console.log(`[groups] GLB meshes in no group: ${stats.glbMeshesInNoGroup} of ${stats.glbMeshes}`);
  console.log(`[groups] groups without members dropped: ${stats.groupsWithoutMembers}; cycle edges dropped: ${stats.droppedCycleEdges}`);
}

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  Promise.resolve()
    .then(() => generateGroups(resolveDumpPath(process.argv[2])))
    .catch((error: unknown) => {
    console.error(error);
    process.exitCode = 1;
  });
}
