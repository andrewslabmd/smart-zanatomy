import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** Locates the `claude` CLI in the standard install locations. */
export function resolveClaudeBinary(exists: (path: string) => boolean = existsSync): string {
  const candidates = [join(homedir(), ".local", "bin", "claude"), "/opt/homebrew/bin/claude", "/usr/local/bin/claude", "/usr/bin/claude"];
  const found = candidates.find((candidate) => exists(candidate));
  if (found === undefined) throw new Error("claude CLI binary not found in standard install locations");
  return found;
}
