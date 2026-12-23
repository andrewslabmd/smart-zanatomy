import { z } from "zod";
import { foldedGroupKey } from "./groupsIndex.js";
import { rawBaseName } from "./rawNames.js";
import { normalizePhrase } from "./text.js";

/**
 * Generated alias data: the TA2 (Terminologia Anatomica 2) terms of every structure that has a
 * mesh in the model, in all TA2 languages. The data is derived, never hand-edited: regenerate it
 * with `npx tsx apps/api/src/knowledge/generate.ts` from the repository root.
 */

export const ALIAS_DATA_VERSION = 1;

/** TA2.csv column header -> language code. */
const LANGUAGE_BY_HEADER: Readonly<Record<string, string>> = {
  english: "en",
  latin: "la",
  francais: "fr",
  espanol: "es",
  portugues: "pt",
  italiano: "it",
  parsi: "fa",
};

export interface Ta2Row {
  id: number;
  /** Language code -> term (empty cells omitted). */
  names: Record<string, string>;
}

const languageCode = z.string().min(2).max(8);

const aliasEntrySchema = z.object({
  ids: z.array(z.number().int().nonnegative()).min(1),
  names: z.record(languageCode, z.array(z.string().min(1)).min(1)),
});

export const aliasDataSchema = z.object({
  version: z.literal(ALIAS_DATA_VERSION),
  source: z.string(),
  languages: z.array(languageCode),
  /** Side words found in the TA2 "Left" / "Right" rows, per side, folded and de-duplicated. */
  laterality: z.object({ left: z.array(z.string()), right: z.array(z.string()) }),
  entries: z.array(aliasEntrySchema),
  /**
   * TA2 terms of anatomical groups (data/knowledge/groups.json) whose English name is not the name of
   * a mesh, e.g. "Cranium" or "Rotator cuff muscles": they translate group requests in every language.
   */
  groupEntries: z.array(aliasEntrySchema).default([]),
});
export type AliasData = z.infer<typeof aliasDataSchema>;
export type AliasEntry = AliasData["entries"][number];

/** Parses TA2.csv text (semicolon separated, every row wrapped in double quotes). */
export function parseTa2Csv(text: string): Ta2Row[] {
  const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/);
  const headerIndex = lines.findIndex((line) => line.trim() !== "");
  if (headerIndex === -1) return [];
  const columns = unquote(lines[headerIndex]!)
    .split(";")
    .map((header) => LANGUAGE_BY_HEADER[normalizePhrase(header)] ?? (normalizePhrase(header).replace(/ /g, "") || "und"));
  if (columns[0] === undefined) return [];

  const rows: Ta2Row[] = [];
  for (const line of lines.slice(headerIndex + 1)) {
    if (line.trim() === "") continue;
    const fields = unquote(line).split(";");
    const id = Number(fields[0]);
    if (!Number.isInteger(id) || id < 0) continue;
    const names: Record<string, string> = {};
    columns.forEach((code, column) => {
      const value = fields[column]?.trim();
      if (column > 0 && value !== undefined && value !== "") names[code] = value;
    });
    if (names.en !== undefined) rows.push({ id, names });
  }
  return rows;
}

function unquote(line: string): string {
  const trimmed = line.trim();
  return trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2 ? trimmed.slice(1, -1) : trimmed;
}

function sideWords(rows: readonly Ta2Row[], english: string): string[] {
  const words = new Set<string>();
  for (const row of rows) {
    if (normalizePhrase(row.names.en ?? "") !== english) continue;
    for (const [code, value] of Object.entries(row.names)) {
      const folded = normalizePhrase(value);
      // Only single words in Latin script can serve as laterality tokens.
      if (code !== "fa" && /^[a-z]+$/.test(folded)) words.add(folded);
    }
  }
  return [...words].sort();
}

/**
 * Builds the alias data for every TA2 row whose English name is the base name (suffix removed)
 * of at least one raw mesh node. Rows sharing an English name are merged. Output order is stable.
 */
export function buildAliasData(
  rows: readonly Ta2Row[],
  rawNames: Iterable<string>,
  source = "TA2.csv",
  /** English names / aliases of anatomical groups; rows matching one (and no mesh) become groupEntries. */
  groupNames: Iterable<string> = [],
): AliasData {
  const wanted = new Set<string>();
  for (const raw of rawNames) wanted.add(normalizePhrase(rawBaseName(raw)));
  const wantedGroups = new Set<string>();
  for (const name of groupNames) wantedGroups.add(foldedGroupKey(name));
  wantedGroups.delete("");

  interface Merged {
    ids: number[];
    names: Map<string, string[]>;
  }
  const merged = new Map<string, Merged>();
  const mergedGroups = new Map<string, Merged>();
  const languages: string[] = [];
  for (const row of rows) {
    const key = normalizePhrase(row.names.en ?? "");
    if (key === "") continue;
    const groupKey = foldedGroupKey(key);
    const isMesh = wanted.has(key);
    if (!isMesh && !wantedGroups.has(groupKey)) continue;
    const target = isMesh ? merged : mergedGroups;
    const mergeKey = isMesh ? key : groupKey;
    let entry = target.get(mergeKey);
    if (entry === undefined) {
      entry = { ids: [], names: new Map() };
      target.set(mergeKey, entry);
    }
    entry.ids.push(row.id);
    for (const [code, value] of Object.entries(row.names)) {
      if (!languages.includes(code)) languages.push(code);
      const list = entry.names.get(code) ?? [];
      if (!list.includes(value)) list.push(value);
      entry.names.set(code, list);
    }
  }

  const finish = (source: Map<string, Merged>): AliasEntry[] =>
    [...source.values()]
      .map((entry) => ({
        ids: [...entry.ids].sort((a, b) => a - b),
        names: Object.fromEntries([...entry.names.entries()].sort(([a], [b]) => a.localeCompare(b))),
      }))
      .sort((a, b) => a.ids[0]! - b.ids[0]!);
  const entries = finish(merged);
  const groupEntries = finish(mergedGroups);

  return {
    version: ALIAS_DATA_VERSION,
    source,
    languages: languages.sort((a, b) => (a === "en" ? -1 : b === "en" ? 1 : a.localeCompare(b))),
    laterality: { left: sideWords(rows, "left"), right: sideWords(rows, "right") },
    entries,
    groupEntries,
  };
}

/** Stable, diff-friendly JSON: one entry per line. */
export function serializeAliasData(data: AliasData): string {
  const head = JSON.stringify({ version: data.version, source: data.source, languages: data.languages, laterality: data.laterality });
  const lines = (list: readonly AliasEntry[]): string => list.map((entry) => `    ${JSON.stringify(entry)}`).join(",\n");
  return `${head.slice(0, -1)},\n  "entries": [\n${lines(data.entries)}\n  ],\n  "groupEntries": [\n${lines(data.groupEntries)}\n  ]\n}\n`;
}

export const emptyAliasData: AliasData = {
  version: ALIAS_DATA_VERSION,
  source: "empty",
  languages: [],
  laterality: { left: [], right: [] },
  entries: [],
  groupEntries: [],
};
