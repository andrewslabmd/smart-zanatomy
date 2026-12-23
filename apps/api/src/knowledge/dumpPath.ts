import os from "node:os";
import path from "node:path";

/** Default file name of the Blender hierarchy dump (see dumpCollections.py). */
export const DEFAULT_DUMP_NAME = "z-anatomy-hierarchy.json";

const DUMP_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*\.json$/;

/**
 * Resolves the hierarchy dump location from an optional CLI argument.
 * The argument is only a bare `.json` file name: the dump always lives in the temp directory, so a
 * command-line value can never steer the read outside of it (no separators, no `..`, no absolute path).
 */
export function resolveDumpPath(arg: string | undefined, dumpDir: string = os.tmpdir()): string {
  const requested = arg ?? DEFAULT_DUMP_NAME;
  const name = path.basename(requested);
  if (name !== requested || name.includes("..") || !DUMP_NAME_PATTERN.test(name)) {
    throw new Error(`Invalid hierarchy dump name "${requested}": expected a bare *.json file name inside ${dumpDir}`);
  }
  return path.join(dumpDir, name);
}
