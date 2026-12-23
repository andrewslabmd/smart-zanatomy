/**
 * The alias index: every known spelling of a structure (English, Latin, French, Spanish, Portuguese,
 * Italian from the TA2 terminology, plus lay synonyms) mapped to canonical terms. A canonical term carries
 * the raw GLB base names it designates (the raw name without its `.l` / `.r` suffix); the names themselves
 * are only ever read from the catalog, never rewritten.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { aliasKey, compareStrings } from "./aliasText.js";
import { LAY_SYNONYMS, type LaySynonym } from "./laySynonyms.js";

export const ALIAS_LANGUAGES = ["en", "la", "fr", "es", "pt", "it"] as const;
export type AliasLanguage = (typeof ALIAS_LANGUAGES)[number];

const aliasDataSchema = z
  .object({
    version: z.literal(1),
    source: z.string(),
    languages: z.array(z.string()),
    terms: z.array(z.object({ en: z.string(), bases: z.array(z.string()) })),
    aliases: z.record(z.array(z.number().int().nonnegative())),
  })
  .superRefine((data, context) => {
    for (const [key, ids] of Object.entries(data.aliases)) {
      if (ids.some((id) => id >= data.terms.length)) {
        context.addIssue({ code: z.ZodIssueCode.custom, message: `alias "${key}" points past the term list` });
      }
    }
  });

export type AliasData = z.infer<typeof aliasDataSchema>;
export type AliasTerm = AliasData["terms"][number];

/** Validates generated alias data (a malformed file is an error, never silently ignored). */
export function parseAliasData(raw: unknown): AliasData {
  return aliasDataSchema.parse(raw);
}

export const EMPTY_ALIAS_DATA: AliasData = { version: 1, source: "", languages: [], terms: [], aliases: {} };

export class AliasIndex {
  readonly terms: readonly AliasTerm[];
  private readonly table = new Map<string, readonly number[]>();
  private readonly termByKey = new Map<string, number>();
  private keyList: string[] | null = null;

  constructor(data: AliasData, synonyms: readonly LaySynonym[] = []) {
    this.terms = data.terms;
    data.terms.forEach((term, id) => this.termByKey.set(aliasKey(term.en), id));
    for (const [key, ids] of Object.entries(data.aliases)) this.table.set(key, ids);
    for (const synonym of synonyms) this.addSynonym(synonym);
  }

  private addSynonym(synonym: LaySynonym): void {
    const ids = synonym.targets.flatMap((target) => this.termByKey.get(aliasKey(target)) ?? []);
    if (ids.length === 0) return;
    for (const term of synonym.terms) {
      const key = aliasKey(term);
      if (key.length === 0) continue;
      const merged = new Set<number>([...(this.table.get(key) ?? []), ...ids]);
      this.table.set(key, [...merged].sort((a, b) => a - b));
    }
    this.keyList = null;
  }

  /** The canonical terms an alias key designates, or undefined when the key is unknown. */
  lookup(key: string): readonly number[] | undefined {
    return this.table.get(key);
  }

  /** True when an English term is part of the data (synonym targets must be). */
  hasTerm(english: string): boolean {
    return this.termByKey.has(aliasKey(english));
  }

  /** Every alias key, in a stable order. */
  keys(): readonly string[] {
    this.keyList ??= [...this.table.keys()].sort(compareStrings);
    return this.keyList;
  }

  get size(): number {
    return this.table.size;
  }
}

/** apps/api/<src|dist>/knowledge -> repository root, the same depth from the sources and the build. */
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..");
export const ALIAS_DATA_PATH = path.join(REPO_ROOT, "data", "knowledge", "aliases.json");

function isMissingFile(error: unknown): boolean {
  return typeof error === "object" && error !== null && (error as { code?: unknown }).code === "ENOENT";
}

/** Reads generated alias data; a missing file gives empty data (the alias layer then finds nothing). */
export function readAliasData(file: string = ALIAS_DATA_PATH): AliasData {
  try {
    return parseAliasData(JSON.parse(readFileSync(file, "utf8")));
  } catch (error) {
    if (isMissingFile(error)) return EMPTY_ALIAS_DATA;
    throw error;
  }
}

let cachedIndex: AliasIndex | null = null;

/** The alias index of the repository (generated data plus the lay synonyms), read once. */
export function loadAliasIndex(): AliasIndex {
  cachedIndex ??= new AliasIndex(readAliasData(), LAY_SYNONYMS);
  return cachedIndex;
}
