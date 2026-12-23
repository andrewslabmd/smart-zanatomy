import { open } from "node:fs/promises";
import { z } from "zod";
import {
  fuzzyGlossaryWords,
  isQualifierConcept,
  normalizeText,
  phoneticKey,
  positionEponyms,
  typoBudget,
  typoDistance,
  type QueryPhrase,
  type Side,
} from "./queryAnalysis.js";

const MAX_TYPO_CORRECTIONS = 12;

const GLB_MAGIC = 0x46546c67; // "glTF"
const GLB_VERSION = 2;
const JSON_CHUNK_TYPE = 0x4e4f534a; // "JSON"
const HEADER_BYTES = 20; // 12-byte GLB header + 8-byte first chunk header
const MAX_JSON_CHUNK_BYTES = 128 * 1024 * 1024;

export class GlbFormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GlbFormatError";
  }
}

export interface CatalogItem {
  /** Exact, untouched glTF node name. */
  name: string;
  meshIndex: number;
  parentName: string | null;
}

export interface CatalogSearchResult {
  total: number;
  items: CatalogItem[];
}

const gltfNodesSchema = z.object({
  nodes: z
    .array(
      z.object({
        name: z.string().optional(),
        mesh: z.number().int().nonnegative().optional(),
        children: z.array(z.number().int().nonnegative()).optional(),
      }),
    )
    .default([]),
});

/**
 * Reads only the first (JSON) chunk of a GLB file. The binary buffer chunk is never read.
 */
export async function readGlbJsonChunk(filePath: string): Promise<unknown> {
  const handle = await open(filePath, "r");
  try {
    const header = Buffer.alloc(HEADER_BYTES);
    const headerRead = await handle.read(header, 0, HEADER_BYTES, 0);
    if (headerRead.bytesRead < HEADER_BYTES) {
      throw new GlbFormatError("File is too small to be a GLB");
    }
    if (header.readUInt32LE(0) !== GLB_MAGIC) {
      throw new GlbFormatError("Missing glTF magic bytes");
    }
    if (header.readUInt32LE(4) !== GLB_VERSION) {
      throw new GlbFormatError("Unsupported GLB version");
    }
    const chunkLength = header.readUInt32LE(12);
    if (header.readUInt32LE(16) !== JSON_CHUNK_TYPE) {
      throw new GlbFormatError("First GLB chunk is not JSON");
    }
    if (chunkLength > MAX_JSON_CHUNK_BYTES) {
      throw new GlbFormatError("GLB JSON chunk is unreasonably large");
    }
    const body = Buffer.alloc(chunkLength);
    const bodyRead = await handle.read(body, 0, chunkLength, HEADER_BYTES);
    if (bodyRead.bytesRead < chunkLength) {
      throw new GlbFormatError("GLB JSON chunk is truncated");
    }
    return JSON.parse(body.toString("utf8")) as unknown;
  } finally {
    await handle.close();
  }
}

/** Every node carrying a mesh, with its exact name, mesh index and parent node name. */
export function extractMeshNodes(gltfJson: unknown): CatalogItem[] {
  const { nodes } = gltfNodesSchema.parse(gltfJson);
  const parentIndex = new Map<number, number>();
  nodes.forEach((node, index) => {
    for (const child of node.children ?? []) {
      parentIndex.set(child, index);
    }
  });

  const items: CatalogItem[] = [];
  nodes.forEach((node, index) => {
    if (node.mesh === undefined || node.name === undefined) {
      return;
    }
    const parent = parentIndex.get(index);
    const parentName = parent === undefined ? null : (nodes[parent]?.name ?? null);
    items.push({ name: node.name, meshIndex: node.mesh, parentName });
  });
  return items;
}

/** Lower is a better match; null means no match. */
function rankMatch(lowerName: string, term: string): number | null {
  if (lowerName === term) return 0;
  if (lowerName.startsWith(term)) return 1;
  if (lowerName.includes(term)) return 2;
  return null;
}

interface IndexedItem {
  item: CatalogItem;
  lower: string;
  /** Accent-free lower-case words of the whole name (annotations in brackets included). */
  words: readonly string[];
  /** Words outside any bracket; a name made only of an annotation keeps all its words. */
  coreWords: readonly string[];
  /** Laterality: the `.l` / `.r` suffix or a single "left" / "right" word; null when neutral or ambiguous. */
  side: Side | null;
}

const NAME_FILLER = new Set(["of", "the", "and", "to", "with", "in", "left", "right"]);

function splitWords(text: string): string[] {
  return normalizeText(text)
    .split(/[^a-z0-9]+/)
    .filter((word) => word.length > 0);
}

function indexName(item: CatalogItem): IndexedItem {
  const suffix = /\.([lr])$/i.exec(item.name)?.[1]?.toLowerCase();
  const base = item.name.replace(/\.[a-z]$/i, "");
  const words = splitWords(base);
  const core = splitWords(base.replace(/[([][^)\]]*[)\]]?/g, " "));
  let side: Side | null = suffix === "l" || suffix === "r" ? suffix : null;
  if (side === null) {
    const hasLeft = words.includes("left");
    const hasRight = words.includes("right");
    if (hasLeft !== hasRight) side = hasLeft ? "l" : "r";
  }
  return { item, lower: item.name.toLowerCase(), words, coreWords: core.length > 0 ? core : words, side };
}

/** A query alternative matches a name word at the word start; very short alternatives need the whole word. */
function wordMatches(word: string, alternative: string): boolean {
  if (alternative.length <= 3) return word === alternative || word === `${alternative}s`;
  return word.startsWith(alternative);
}

function conceptMatches(words: readonly string[], concept: readonly string[]): boolean {
  return words.some((word) => concept.some((alternative) => wordMatches(word, alternative)));
}

function subsetsOfSize(values: readonly number[], size: number): number[][] {
  if (size === 0) return [[]];
  const subsets: number[][] = [];
  values.forEach((value, index) => {
    for (const rest of subsetsOfSize(values.slice(index + 1), size - 1)) subsets.push([value, ...rest]);
  });
  return subsets;
}

export interface PhraseHit {
  item: CatalogItem;
  /** Number of the phrase's concepts found in the name. */
  matched: number;
  /** Name words (outside brackets) that no concept explains; 0 means the name is just the entity asked for. */
  extra: number;
  /** The name carries the phrase's laterality explicitly (false for neutral names). */
  sameSide: boolean;
}

export class Catalog {
  readonly names: ReadonlySet<string>;
  private readonly indexed: readonly IndexedItem[];
  private readonly itemByName: ReadonlyMap<string, CatalogItem>;

  private vocabularyCache: { word: string; key: string }[] | null = null;

  /** `spellingFrom`: a catalog whose words decide what counts as a misspelling (a scoped view of it shares them). */
  constructor(
    readonly items: readonly CatalogItem[],
    private readonly spellingFrom?: Catalog,
  ) {
    this.names = new Set(items.map((item) => item.name));
    this.itemByName = new Map(items.map((item) => [item.name, item]));
    this.indexed = items.map(indexName);
  }

  /**
   * The catalog items of exact raw names, in the order given, each once. A name that is not a node of the
   * model is skipped: a group index can only ever contribute names the model really has.
   */
  itemsByNames(names: Iterable<string>): CatalogItem[] {
    const found = new Map<string, CatalogItem>();
    for (const name of names) {
      const item = this.itemByName.get(name);
      if (item !== undefined) found.set(name, item);
    }
    return [...found.values()];
  }

  /** Every distinct accent-free word that occurs in a raw name, with its phonetic key. */
  private get vocabulary(): { word: string; key: string }[] {
    if (this.spellingFrom !== undefined) return this.spellingFrom.vocabulary;
    if (this.vocabularyCache === null) {
      const words = new Set<string>();
      for (const entry of this.indexed) for (const word of entry.words) words.add(word);
      this.vocabularyCache = [...words].map((word) => ({ word, key: phoneticKey(word) }));
    }
    return this.vocabularyCache;
  }

  /**
   * A concept whose words occur nowhere in the catalog is read as a misspelling (phonetic or a few
   * typed edits) of the closest catalog words; its alternatives then also list those real words.
   * Concepts that already match something are left alone.
   */
  private correctConcept(concept: readonly string[]): string[] {
    const typed = concept[0];
    if (typed === undefined || typed.length < 5 || !/^[a-z]+$/.test(typed)) return [...concept];
    const vocabulary = this.vocabulary;
    if (vocabulary.some(({ word }) => conceptMatches([word], concept))) return [...concept];

    const typedKey = phoneticKey(typed);
    const budget = typoBudget(typedKey.length);
    let best = budget + 1;
    let closest: string[] = [];
    if (budget > 0) {
      for (const { word, key } of vocabulary) {
        if (word.length < 4 || NAME_FILLER.has(word)) continue;
        const distance = Math.min(typoDistance(typedKey, key), typoDistance(typed, word));
        if (distance > best) continue;
        if (distance < best) {
          best = distance;
          closest = [];
        }
        closest.push(word);
      }
    }
    const alternatives = new Set<string>([...concept, ...closest.slice(0, MAX_TYPO_CORRECTIONS)]);
    for (const word of fuzzyGlossaryWords(typed)) alternatives.add(word);
    return [...alternatives];
  }

  /** The phrase with every concept the catalog does not know read as a misspelling (see `correctConcept`). */
  correctPhrase(phrase: QueryPhrase): QueryPhrase {
    return { side: phrase.side, concepts: phrase.concepts.map((concept) => this.correctConcept(concept)) };
  }

  get size(): number {
    return this.items.length;
  }

  private rankedMatches(term: string): CatalogItem[] {
    const ranked: { item: CatalogItem; rank: number }[] = [];
    for (const { item, lower } of this.indexed) {
      const rank = rankMatch(lower, term);
      if (rank !== null) {
        ranked.push({ item, rank });
      }
    }
    ranked.sort((a, b) => a.rank - b.rank || a.item.name.length - b.item.name.length);
    return ranked.map((entry) => entry.item);
  }

  /** Case-insensitive substring search over the exact raw names. */
  search(query: string | undefined, limit: number): CatalogSearchResult {
    const term = query?.trim().toLowerCase();
    if (!term) {
      return { total: this.items.length, items: this.items.slice(0, limit) };
    }
    const matches = this.rankedMatches(term);
    return { total: matches.length, items: matches.slice(0, limit) };
  }

  /**
   * Scores every raw name against one entity phrase (concepts + laterality). Names of the opposite
   * side are excluded. Best first: more concepts, explicit side, fewer unexplained words, shorter name.
   */
  matchPhrase(typedPhrase: QueryPhrase): PhraseHit[] {
    const phrase = this.correctPhrase(typedPhrase);
    const hits: PhraseHit[] = [];
    for (const entry of this.indexed) {
      if (phrase.side !== null && entry.side !== null && entry.side !== phrase.side) continue;
      const matched = phrase.concepts.filter((concept) => conceptMatches(entry.words, concept)).length;
      if (matched === 0) continue;
      const extra = entry.coreWords.filter(
        (word) => !NAME_FILLER.has(word) && word.length > 1 && !phrase.concepts.some((concept) => conceptMatches([word], concept)),
      ).length;
      hits.push({ item: entry.item, matched, extra, sameSide: phrase.side !== null && entry.side === phrase.side });
    }
    hits.sort(
      (a, b) =>
        b.matched - a.matched ||
        Number(b.sameSide) - Number(a.sameSide) ||
        a.extra - b.extra ||
        a.item.name.length - b.item.name.length,
    );
    return hits;
  }

  /**
   * The raw names a phrase unambiguously designates: every concept present and the laterality respected.
   * Prefers names that are exactly the entity (no unexplained words). Returns [] when nothing fits or
   * when the phrase is so generic that it would select more than `maxItems` names.
   */
  resolvePhrase(typedPhrase: QueryPhrase, maxItems: number): CatalogItem[] {
    return this.resolveHits(typedPhrase, maxItems).items;
  }

  /**
   * Like `resolvePhrase`, but only when the phrase names its entity exactly: at least one raw name consists
   * of nothing but the phrase's words. Returns [] otherwise (the phrase merely occurs inside other names).
   */
  resolveExactEntity(typedPhrase: QueryPhrase, maxItems: number): CatalogItem[] {
    const { items, exact } = this.resolveHits(typedPhrase, maxItems);
    return exact ? items : [];
  }

  private resolveHits(typedPhrase: QueryPhrase, maxItems: number): { items: CatalogItem[]; exact: boolean } {
    const phrase = this.effectivePhrase(typedPhrase);
    if (phrase.concepts.length === 0) return { items: [], exact: false };
    const { hits: complete, relaxed } = this.completeHits(phrase);
    const sided = complete.some((hit) => hit.sameSide) ? complete.filter((hit) => hit.sameSide) : complete;
    const direct = sided.filter((hit) => hit.extra === 0);
    const chosen = direct.length > 0 ? direct : sided;
    if (chosen.length > maxItems) return { items: [], exact: false };
    return { items: chosen.map((hit) => hit.item), exact: direct.length > 0 && !relaxed };
  }

  /**
   * Names satisfying every concept of the phrase. When there are none, qualifier concepts ("short",
   * "anterior") the catalog does not spell that way are dropped, fewest first, as long as one concept
   * remains: the structure is then designated by its other words. Never relaxes anything else.
   */
  private completeHits(phrase: QueryPhrase): { hits: PhraseHit[]; relaxed: boolean } {
    const full = this.matchPhrase(phrase).filter((hit) => hit.matched === phrase.concepts.length);
    if (full.length > 0) return { hits: full, relaxed: false };
    const eponymous = this.eponymousHits(phrase);
    if (eponymous.length > 0) return { hits: eponymous, relaxed: true };
    const qualifiers = phrase.concepts.flatMap((concept, index) => (isQualifierConcept(concept) ? [index] : []));
    for (let size = 1; size <= Math.min(qualifiers.length, phrase.concepts.length - 1); size++) {
      for (const dropped of subsetsOfSize(qualifiers, size)) {
        const kept = phrase.concepts.filter((_, index) => !dropped.includes(index));
        const hits = this.matchPhrase({ side: phrase.side, concepts: kept }).filter((hit) => hit.matched === kept.length);
        if (hits.length > 0) return { hits, relaxed: true };
      }
    }
    return { hits: [], relaxed: false };
  }

  /**
   * Names satisfying the phrase once its position qualifiers ("medial", "lateral") may also be spelled as the
   * bone the structure runs to (see `positionEponyms`). Only tried once no name satisfies the phrase as typed.
   */
  private eponymousHits(phrase: QueryPhrase): PhraseHit[] {
    const widened = phrase.concepts.map((concept) => [...concept, ...positionEponyms(concept)]);
    if (widened.every((concept, index) => concept.length === phrase.concepts[index]?.length)) return [];
    return this.matchPhrase({ side: phrase.side, concepts: widened }).filter((hit) => hit.matched === widened.length);
  }

  /**
   * Like `resolvePhrase`, restricted to the given raw names (the members of a region): the phrase is read
   * inside that scope only, with the same qualifier relaxations; a word is a misspelling only when the whole
   * model does not know it. Every returned name is an item of this catalog.
   */
  resolveWithin(scope: Iterable<string>, phrase: QueryPhrase, maxItems: number): CatalogItem[] {
    return new Catalog(this.itemsByNames(scope), this).resolvePhrase(phrase, maxItems);
  }

  /**
   * A phrase that points back to an earlier entity ("its motor root") names a part of it: when some raw
   * name satisfies both the entity's and the part's concepts, the part is read that way; otherwise the
   * phrase stands on its own. Phrases without context are returned unchanged.
   */
  private effectivePhrase(phrase: QueryPhrase): QueryPhrase {
    const context = phrase.context ?? [];
    if (context.length === 0 || phrase.concepts.length === 0) return { side: phrase.side, concepts: phrase.concepts };
    const combined: QueryPhrase = { side: phrase.side, concepts: [...context, ...phrase.concepts] };
    const complete = this.matchPhrase(combined).some((hit) => hit.matched === combined.concepts.length);
    return complete ? combined : { side: phrase.side, concepts: phrase.concepts };
  }

  /**
   * Best raw names for the given phrases, an equal share per phrase, fully matching names first. A phrase
   * that some name satisfies completely offers only such names: partial matches would just be noise that
   * invites an over-broad selection.
   */
  candidatesForPhrases(phrases: readonly QueryPhrase[], maxTotal: number): CatalogItem[] {
    if (phrases.length === 0) return [];
    const perPhrase = Math.max(12, Math.floor(maxTotal / phrases.length));
    const picked = new Map<string, CatalogItem>();
    for (const typed of phrases) {
      const phrase = this.effectivePhrase(typed);
      const hits = this.matchPhrase(phrase);
      const best = hits[0]?.matched ?? 0;
      for (const hit of hits.filter((candidate) => candidate.matched === best).slice(0, perPhrase)) {
        picked.set(hit.item.name, hit.item);
      }
    }
    return [...picked.values()].slice(0, maxTotal);
  }

  /** Top candidate raw names for a set of lower-case terms, spread across the terms. */
  candidates(terms: readonly string[], maxTotal: number): CatalogItem[] {
    if (terms.length === 0) return [];
    const perTerm = Math.max(8, Math.floor(maxTotal / terms.length));
    const picked = new Map<string, CatalogItem>();
    for (const term of terms) {
      for (const item of this.rankedMatches(term).slice(0, perTerm)) {
        picked.set(item.name, item);
      }
    }
    return [...picked.values()].slice(0, maxTotal);
  }
}

export const emptyCatalog = new Catalog([]);

function isMissingFile(error: unknown): boolean {
  return typeof error === "object" && error !== null && (error as { code?: unknown }).code === "ENOENT";
}

/** Loads the catalog from a GLB header. A missing file yields an empty catalog. */
export async function loadCatalog(glbPath: string): Promise<Catalog> {
  try {
    return new Catalog(extractMeshNodes(await readGlbJsonChunk(glbPath)));
  } catch (error) {
    if (isMissingFile(error)) {
      return emptyCatalog;
    }
    throw error;
  }
}
