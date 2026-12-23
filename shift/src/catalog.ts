import { runProcess } from "./exec.js";
import { buildSafeEnv } from "./safety.js";

const NAMES_MARKER = "__SHIFT_NAMES__";

const NAMES_SCRIPT = `
import { pathToFileURL } from "node:url";
import { join } from "node:path";
const root = process.env.SHIFT_REPO_ROOT;
const { loadCatalog } = await import(pathToFileURL(join(root, "apps", "api", "src", "glbCatalog.ts")).href);
const catalog = await loadCatalog(join(root, "data", "exported", "z-anatomy-raw.glb"));
process.stdout.write("\\n${NAMES_MARKER}" + JSON.stringify(catalog.items.map((item) => item.name)) + "\\n");
`;

/** Parses the names printed by the child process. Exported for tests. */
export function parseCatalogNames(stdout: string): string[] {
  const index = stdout.lastIndexOf(NAMES_MARKER);
  if (index === -1) return [];
  const line = stdout.slice(index + NAMES_MARKER.length).split("\n", 1)[0] ?? "";
  const parsed: unknown = JSON.parse(line);
  return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : [];
}

/** All raw mesh names of the exported GLB, read read-only through the app's own catalog loader. Empty on failure. */
export async function loadCatalogNames(repoRoot: string): Promise<string[]> {
  const result = await runProcess(process.execPath, ["--import", "tsx", "--input-type=module", "-e", NAMES_SCRIPT], {
    cwd: repoRoot,
    env: buildSafeEnv(process.env, { SHIFT_REPO_ROOT: repoRoot }),
    timeoutMs: 2 * 60_000,
  });
  try {
    return parseCatalogNames(result.stdout);
  } catch {
    // A broken catalog read only disables grounding; the round still runs.
    return [];
  }
}

/** Deterministic pseudo-random sample (mulberry32), so a resumed round sees the same prompt. */
export function sampleNames(names: readonly string[], count: number, seed: number): string[] {
  const pool = [...names];
  let state = seed >>> 0;
  const next = (): number => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  for (let index = pool.length - 1; index > 0; index -= 1) {
    const swap = Math.floor(next() * (index + 1));
    const held = pool[index];
    const other = pool[swap];
    if (held !== undefined && other !== undefined) {
      pool[index] = other;
      pool[swap] = held;
    }
  }
  return pool.slice(0, count);
}

/** True when at least one catalog name contains one of the terms (case-insensitive). */
export function termsSatisfiable(names: readonly string[], terms: readonly string[]): boolean {
  const lowered = terms.map((term) => term.toLowerCase()).filter((term) => term !== "");
  return names.some((name) => {
    const lower = name.toLowerCase();
    return lowered.some((term) => lower.includes(term));
  });
}
