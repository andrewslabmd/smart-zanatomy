import { readFile } from "node:fs/promises";
import { aliasDataSchema, emptyAliasData, type AliasData } from "./aliasData.js";

function isMissingFile(error: unknown): boolean {
  return typeof error === "object" && error !== null && (error as { code?: unknown }).code === "ENOENT";
}

/** Reads and validates the generated alias file. A missing file yields empty alias data. */
export async function loadAliasData(filePath: string): Promise<AliasData> {
  try {
    return aliasDataSchema.parse(JSON.parse(await readFile(filePath, "utf8")) as unknown);
  } catch (error) {
    if (isMissingFile(error)) return emptyAliasData;
    throw error;
  }
}
