/**
 * Builds the alias data from the TA2 terminology. Every TA2 row is anchored by its English term: when that
 * term is the base name of raw GLB nodes (or every one of its words occurs in some base names) the row is a
 * canonical term, and its Latin, French, Spanish, Portuguese and Italian terms become aliases of it. The
 * Persian column is not Latin script and is left out. Pure functions: the file access lives in
 * generateAliases.ts.
 */
import { ALIAS_LANGUAGES, type AliasData, type AliasLanguage, type AliasTerm } from "./aliasIndex.js";
import { aliasKey, compareStrings, isGenericKey, stemWord, wordsOf } from "./aliasText.js";

export interface Ta2Row {
  id: string;
  terms: Record<AliasLanguage, string>;
}

/** A term that would designate more raw base names than this is too generic to be an alias target. */
export const MAX_BASES_PER_TERM = 40;
/** The same limit for a one-word term that is not itself a raw base name (a whole made of named parts). */
export const MAX_BASES_PER_SINGLE_WORD_TERM = 6;
const MIN_PARTS_OF_WHOLE = 2;
/** A foreign alias shared by more terms than this is ambiguous and dropped. */
export const MAX_TERMS_PER_SHARED_ALIAS = 4;

const FIRST_TERM_COLUMN = 1;
const SIDE_SUFFIX = /\.[lr]$/;

function unquote(line: string): string {
  const quoted = line.length >= 2 && line.startsWith('"') && line.endsWith('"');
  return (quoted ? line.slice(1, -1) : line).replaceAll('""', '"');
}

/** Parses the TA2 export: one quoted, semicolon separated record per line, English first. */
export function parseTa2(csv: string): Ta2Row[] {
  const rows: Ta2Row[] = [];
  for (const line of csv.replace(/^\uFEFF/, "").split(/\r?\n/)) {
    const fields = unquote(line.trim()).split(";");
    const [id] = fields;
    if (id === undefined || id === "TA2ID" || fields.length <= ALIAS_LANGUAGES.length) continue;
    const terms = {} as Record<AliasLanguage, string>;
    ALIAS_LANGUAGES.forEach((language, offset) => {
      terms[language] = (fields[FIRST_TERM_COLUMN + offset] ?? "").trim();
    });
    rows.push({ id, terms });
  }
  return rows;
}

/** The raw name without its `.l` / `.r` side suffix: the structure shared by both sides. */
export function baseOfRawName(name: string): string {
  return name.replace(SIDE_SUFFIX, "");
}

/** Keys a cell can be looked up by: the whole text, and the text without its bracketed annotation. */
function cellKeys(cell: string): string[] {
  const keys = new Set<string>();
  for (const text of [cell, cell.replace(/\([^()]*\)/g, " ")]) {
    const key = aliasKey(text);
    if (!isGenericKey(key)) keys.add(key);
  }
  return [...keys];
}

interface BaseLookup {
  byKey: Map<string, Set<string>>;
  byWord: Map<string, Set<string>>;
}

function addTo(map: Map<string, Set<string>>, key: string, value: string): void {
  const set = map.get(key) ?? new Set<string>();
  set.add(value);
  map.set(key, set);
}

function indexBases(bases: Iterable<string>): BaseLookup {
  const lookup: BaseLookup = { byKey: new Map(), byWord: new Map() };
  for (const base of bases) {
    for (const key of cellKeys(base)) addTo(lookup.byKey, key, base);
    for (const word of wordsOf(base)) addTo(lookup.byWord, stemWord(word), base);
  }
  return lookup;
}

function intersect(sets: readonly Set<string>[]): string[] {
  const [first, ...rest] = sets;
  if (first === undefined) return [];
  return [...first].filter((value) => rest.every((set) => set.has(value)));
}

/** Base names containing every word of a term (plural endings folded). */
function basesWithWords(key: string, lookup: BaseLookup): string[] {
  const sets: Set<string>[] = [];
  for (const word of key.split(" ")) {
    const set = lookup.byWord.get(stemWord(word));
    if (set === undefined) return [];
    sets.push(set);
  }
  return intersect(sets);
}

/** The raw base names an English term designates: an exact base name, else the bases mentioning its words. */
function basesOfTerm(english: string, lookup: BaseLookup): string[] {
  const keys = cellKeys(english);
  for (const key of keys) {
    const exact = lookup.byKey.get(key);
    if (exact !== undefined) return [...exact].sort(compareStrings);
  }
  const [wholeKey] = keys;
  if (wholeKey === undefined) return [];
  const mentioning = basesWithWords(wholeKey, lookup);
  if (wholeKey.includes(" ")) return mentioning.length <= MAX_BASES_PER_TERM ? mentioning.sort(compareStrings) : [];
  return isWholeOfParts(wholeKey, mentioning) ? mentioning.sort(compareStrings) : [];
}

/**
 * A single word that is no raw base name ("sternum") designates a structure only when the model splits it
 * into its parts ("Body of sternum", "Manubrium of sternum"): at least two bases, each ending in "of <word>".
 * A word that merely occurs inside other names ("median", "heart") stays unresolved.
 */
function isWholeOfParts(word: string, bases: readonly string[]): boolean {
  if (bases.length < MIN_PARTS_OF_WHOLE || bases.length > MAX_BASES_PER_SINGLE_WORD_TERM) return false;
  return bases.every((base) => {
    const words = wordsOf(base);
    return words.length >= 3 && stemWord(words[words.length - 1] ?? "") === stemWord(word) && words[words.length - 2] === "of";
  });
}

/** English aliases of a term outrank those of other languages; ties between several terms are dropped. */
const ENGLISH_PRIORITY = 0;
const FOREIGN_PRIORITY = 1;

type Candidates = Map<string, Map<number, number>>;

function addCandidate(candidates: Candidates, key: string, termId: number, priority: number): void {
  const terms = candidates.get(key) ?? new Map<number, number>();
  terms.set(termId, Math.min(terms.get(termId) ?? priority, priority));
  candidates.set(key, terms);
}

function chooseTerms(terms: ReadonlyMap<number, number>): number[] {
  const english = [...terms].filter(([, priority]) => priority === ENGLISH_PRIORITY).map(([id]) => id);
  if (english.length > 0) return english.sort((a, b) => a - b);
  return terms.size <= MAX_TERMS_PER_SHARED_ALIAS ? [...terms.keys()].sort((a, b) => a - b) : [];
}

/** Builds the alias data of a TA2 export for the structures of a model (its raw node names). */
export function buildAliasData(rows: readonly Ta2Row[], rawNames: readonly string[], source = "TA2.csv"): AliasData {
  const lookup = indexBases(new Set(rawNames.map(baseOfRawName)));
  const terms: AliasTerm[] = [];
  const termIdByKey = new Map<string, number>();
  const candidates: Candidates = new Map();
  for (const row of rows) {
    const englishKey = aliasKey(row.terms.en);
    if (isGenericKey(englishKey)) continue;
    let termId = termIdByKey.get(englishKey);
    if (termId === undefined) {
      const bases = basesOfTerm(row.terms.en, lookup);
      if (bases.length === 0) continue;
      termId = terms.length;
      terms.push({ en: row.terms.en.replace(/\s+/g, " ").trim(), bases });
      termIdByKey.set(englishKey, termId);
    }
    for (const language of ALIAS_LANGUAGES) {
      const priority = language === "en" ? ENGLISH_PRIORITY : FOREIGN_PRIORITY;
      for (const key of cellKeys(row.terms[language])) addCandidate(candidates, key, termId, priority);
    }
  }
  const aliases: Record<string, number[]> = {};
  for (const key of [...candidates.keys()].sort(compareStrings)) {
    const ids = chooseTerms(candidates.get(key) ?? new Map());
    if (ids.length > 0) aliases[key] = ids;
  }
  return { version: 1, source, languages: [...ALIAS_LANGUAGES], terms, aliases };
}

/** The data file text: one alias per line so a regeneration gives a readable diff. */
export function serializeAliasData(data: AliasData): string {
  const head = `{"version":${data.version},"source":${JSON.stringify(data.source)},"languages":${JSON.stringify(data.languages)}`;
  const terms = data.terms.map((term) => JSON.stringify(term)).join(",\n");
  const aliases = Object.entries(data.aliases)
    .map(([key, ids]) => `${JSON.stringify(key)}:${JSON.stringify(ids)}`)
    .join(",\n");
  return `${head},\n"terms":[\n${terms}\n],\n"aliases":{\n${aliases}\n}}\n`;
}
