/**
 * Generates data/knowledge/groups.json from the untouched Z-Anatomy Startup.blend.
 *
 *   npx tsx apps/api/src/knowledge/generate-groups.ts [--hierarchy <dump.json>] [--blender <bin>]
 *
 * 1. Blender (headless, read-only) dumps the collection tree + object parenting with
 *    extract-hierarchy.py (skipped when --hierarchy points at an existing dump).
 * 2. The dump is combined with the exact mesh names of data/exported/z-anatomy-raw.glb and the
 *    curated knowledge in data/knowledge/curated-groups.json.
 * 3. The result is validated against the GLB catalog and written, deterministically.
 *
 * Nothing under data/raw or data/exported is ever written.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadCatalog } from "../glbCatalog.js";
import {
  buildGroupIndex,
  curatedGroupsSchema,
  hierarchyDumpSchema,
  serializeGroupIndex,
  type HierarchyDump,
} from "./groupsBuild.js";
import { parseGroupIndex } from "./groupsIndex.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, "..", "..", "..", "..");
const BLEND_PATH = path.join(REPO_ROOT, "data", "raw", "extracted", "Z-Anatomy", "Startup.blend");
const GLB_PATH = path.join(REPO_ROOT, "data", "exported", "z-anatomy-raw.glb");
const CURATED_PATH = path.join(REPO_ROOT, "data", "knowledge", "curated-groups.json");
const OUTPUT_PATH = path.join(REPO_ROOT, "data", "knowledge", "groups.json");
const EXTRACT_SCRIPT = path.join(HERE, "extract-hierarchy.py");
const MAC_BLENDER = "/Applications/Blender.app/Contents/MacOS/Blender";

function option(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  return index === -1 ? undefined : process.argv[index + 1];
}

function extractHierarchy(blender: string): HierarchyDump {
  const workDir = mkdtempSync(path.join(tmpdir(), "zanatomy-hierarchy-"));
  const dumpPath = path.join(workDir, "hierarchy.json");
  try {
    execFileSync(blender, ["--background", BLEND_PATH, "--python", EXTRACT_SCRIPT, "--", dumpPath], {
      stdio: ["ignore", "ignore", "inherit"],
    });
    return hierarchyDumpSchema.parse(JSON.parse(readFileSync(dumpPath, "utf8")));
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

async function main(): Promise<void> {
  const catalog = await loadCatalog(GLB_PATH);
  if (catalog.size === 0) throw new Error(`No mesh names found in ${GLB_PATH}; export the GLB first.`);

  const hierarchyArg = option("--hierarchy");
  const blender = option("--blender") ?? process.env["BLENDER_BIN"] ?? (existsSync(MAC_BLENDER) ? MAC_BLENDER : "blender");
  const hierarchy = hierarchyArg
    ? hierarchyDumpSchema.parse(JSON.parse(readFileSync(hierarchyArg, "utf8")))
    : extractHierarchy(blender);
  const curated = curatedGroupsSchema.parse(JSON.parse(readFileSync(CURATED_PATH, "utf8")));

  const data = buildGroupIndex({
    hierarchy,
    glbNames: catalog.names,
    curated,
    glbFile: path.relative(REPO_ROOT, GLB_PATH),
  });
  const text = serializeGroupIndex(data);
  const index = parseGroupIndex(JSON.parse(text));
  const validation = index.validate(catalog);
  if (validation.unmatched.length > 0) {
    throw new Error(`${validation.unmatched.length} group members are missing from the GLB catalog`);
  }

  mkdirSync(path.dirname(OUTPUT_PATH), { recursive: true });
  writeFileSync(OUTPUT_PATH, text, "utf8");
  const { stats } = data;
  console.log(`[groups] wrote ${path.relative(REPO_ROOT, OUTPUT_PATH)}: ${stats.groups} groups`);
  console.log(`[groups] members validated against GLB: ${validation.matched}/${validation.checked}, unmatched: 0`);
  console.log(
    `[groups] GLB meshes in a group: ${stats.glbNamesInAnyGroup}/${stats.glbMeshNames} (${stats.glbNamesWithoutGroup} ungrouped)`,
  );
  console.log(
    `[groups] blend mesh links with no GLB node (not exported): ${stats.unmatchedMembers.memberships} links, ` +
      `${stats.unmatchedMembers.distinctObjects} objects ${JSON.stringify(stats.unmatchedMembers.bySuffix)}`,
  );
}

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}
