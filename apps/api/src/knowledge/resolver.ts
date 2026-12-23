import { emptyAliasData, type AliasData, type AliasEntry } from "./aliasData.js";
import {
  classifyLateralityToken,
  createLateralityLexicon,
  mergeLaterality,
  type Laterality,
  type LateralityLexicon,
  type Side,
} from "./laterality.js";
import { foldedGroupKey, type AnatomyGroup } from "./groupsIndex.js";
import { filterBySide, rawBaseName } from "./rawNames.js";
import { LAY_SYNONYMS } from "./synonyms.js";
import { boundedEditDistance, normalizePhrase, singularCandidates, soundex, tokenize, trigramSimilarity } from "./text.js";

/**
 * Pure, deterministic alias resolver. It maps free text in any TA2 language (plus lay synonyms,
 * typos and side words) to canonical structures and then to the exact raw GLB names.
 */

/** Blender collection names carry an ordinal prefix ("5: Cardiovascular system"). */
const GROUP_ORDINAL = /^\s*\d+\s*:\s*/;
const MAX_SPAN_TOKENS = 5;
const MAX_FUZZY_SPAN_TOKENS = 3;
const MAX_FUZZY_CONCEPTS = 3;
const DEFAULT_GROUP_LIMIT = 80;
const DEFAULT_MAX_NAMES = 200;
const MIN_GROUP_TOKEN_LENGTH = 4;
const SYNONYM_FALLBACK_LIMIT = 40;

/** Function words of the supported languages; never structure names on their own. */
const FUNCTION_WORDS: ReadonlySet<string> = new Set([
  "the", "and", "for", "with", "of", "in", "on", "at", "to", "by", "a", "an", "or", "is", "it", "my", "me", "as",
  "de", "del", "la", "las", "le", "les", "el", "los", "lo", "un", "una", "une", "du", "des", "et", "y", "e", "o", "ou",
  "di", "da", "do", "dos", "das", "em", "en", "al", "il", "gli", "i", "der", "die", "das", "und",
]);

export interface PhraseRef {
  concept: number;
  /** TA2 language code, or "synonym" for the curated lay synonyms. */
  lang: string;
}

interface PhraseRecord {
  text: string;
  tokens: readonly string[];
  refs: PhraseRef[];
}

/** One canonical structure: every raw node sharing an English base name. */
export interface Concept {
  /** English TA2 name (or the raw base name when TA2 has no row for it). */
  canonical: string;
  /** Exact raw GLB names, in catalog order. */
  rawNames: readonly string[];
}

export interface KnowledgeIndex {
  readonly concepts: readonly Concept[];
  readonly languages: readonly string[];
  readonly lexicon: LateralityLexicon;
  readonly phrases: readonly PhraseRecord[];
  readonly phraseByText: ReadonlyMap<string, number>;
  readonly postings: ReadonlyMap<string, readonly number[]>;
  readonly soundexIndex: ReadonlyMap<string, readonly number[]>;
}

/**
 * Builds the lookup index from the catalog's exact raw names, the generated TA2 alias data and the
 * lay synonyms. Alias entries without a mesh in this catalog are dropped, so the index can never
 * return a name that is not in the model.
 */
export function buildKnowledgeIndex(
  rawNames: Iterable<string>,
  data: AliasData = emptyAliasData,
  synonyms: Readonly<Record<string, readonly string[]>> = LAY_SYNONYMS,
  /** Layer 1 anatomical groups: each becomes one concept whose raw names are ALL of its members. */
  groups: readonly AnatomyGroup[] = [],
): KnowledgeIndex {
  const rawByKey = new Map<string, string[]>();
  const knownRaw = new Set<string>();
  for (const raw of rawNames) {
    knownRaw.add(raw);
    const key = normalizePhrase(rawBaseName(raw));
    if (key === "") continue;
    const list = rawByKey.get(key);
    if (list === undefined) rawByKey.set(key, [raw]);
    else if (!list.includes(raw)) list.push(raw);
  }

  const concepts: Concept[] = [];
  const conceptByKey = new Map<string, number>();
  const phrases: PhraseRecord[] = [];
  const phraseByText = new Map<string, number>();
  const languages = new Set<string>(["synonym"]);

  const addPhrase = (text: string, concept: number, lang: string): void => {
    const normalized = normalizePhrase(text);
    if (normalized === "") return;
    let index = phraseByText.get(normalized);
    if (index === undefined) {
      index = phrases.length;
      phraseByText.set(normalized, index);
      phrases.push({ text: normalized, tokens: normalized.split(" "), refs: [] });
    }
    const record = phrases[index]!;
    if (!record.refs.some((ref) => ref.concept === concept && ref.lang === lang)) record.refs.push({ concept, lang });
    languages.add(lang);
  };

  for (const entry of data.entries) {
    const keys = new Set((entry.names.en ?? []).map(normalizePhrase));
    const raws: string[] = [];
    for (const key of keys) for (const raw of rawByKey.get(key) ?? []) if (!raws.includes(raw)) raws.push(raw);
    if (raws.length === 0) continue;
    const concept = concepts.length;
    concepts.push({ canonical: entry.names.en?.[0] ?? raws[0]!, rawNames: raws });
    for (const key of keys) if (!conceptByKey.has(key)) conceptByKey.set(key, concept);
    for (const [lang, values] of Object.entries(entry.names)) for (const value of values) addPhrase(value, concept, lang);
  }

  // Raw structures that TA2 has no row for stay reachable through their own English name.
  for (const [key, raws] of rawByKey) {
    if (conceptByKey.has(key)) continue;
    const concept = concepts.length;
    concepts.push({ canonical: rawBaseName(raws[0]!), rawNames: raws });
    conceptByKey.set(key, concept);
    addPhrase(key, concept, "en");
  }

  // Anatomical groups (layer 1): name, aliases and their TA2 translations all lead to every member.
  const translationsByKey = new Map<string, AliasEntry[]>();
  for (const entry of data.groupEntries) {
    for (const english of entry.names.en ?? []) {
      const key = foldedGroupKey(english);
      const list = translationsByKey.get(key);
      if (list === undefined) translationsByKey.set(key, [entry]);
      else if (!list.includes(entry)) list.push(entry);
    }
  }
  const groupByKey = new Map<string, number>();
  for (const group of groups) {
    const members = group.members.filter((name) => knownRaw.has(name));
    if (members.length === 0) continue;
    const concept = concepts.length;
    concepts.push({ canonical: group.name.replace(GROUP_ORDINAL, ""), rawNames: members });
    const texts = [group.name, ...group.aliases].map((text) => text.replace(GROUP_ORDINAL, ""));
    for (const text of texts) {
      addPhrase(text, concept, "en");
      addPhrase(foldedGroupKey(text), concept, "en"); // singular spelling ("lungs" -> "lung")
      const key = normalizePhrase(text);
      if (!groupByKey.has(key)) groupByKey.set(key, concept);
      for (const entry of translationsByKey.get(foldedGroupKey(text)) ?? []) {
        for (const [lang, values] of Object.entries(entry.names)) for (const value of values) addPhrase(value, concept, lang);
      }
    }
  }

  for (const [target, phrasesForTarget] of Object.entries(synonyms)) {
    const targetKey = normalizePhrase(target);
    const direct = conceptByKey.get(targetKey) ?? groupByKey.get(targetKey);
    let targets: number[] = direct === undefined ? [] : [direct];
    if (direct === undefined) {
      // No mesh carries the target's own name (e.g. "Sternum" is modelled as its manubrium and body):
      // fall back to the structures whose names contain the target as whole words.
      const run = targetKey.split(" ");
      let rawCount = 0;
      for (const [key, concept] of conceptByKey) {
        if (!containsRun(key.split(" "), run)) continue;
        rawCount += concepts[concept]!.rawNames.length;
        if (rawCount > SYNONYM_FALLBACK_LIMIT) {
          targets = [];
          break;
        }
        targets.push(concept);
      }
    }
    for (const concept of targets) for (const phrase of phrasesForTarget) addPhrase(phrase, concept, "synonym");
  }

  const postings = new Map<string, number[]>();
  const soundexIndex = new Map<string, number[]>();
  phrases.forEach((record, index) => {
    for (const token of new Set(record.tokens)) {
      const list = postings.get(token);
      if (list === undefined) postings.set(token, [index]);
      else list.push(index);
    }
    if (record.tokens.length === 1 && record.text.length >= 5 && /^[a-z]+$/.test(record.text)) {
      const code = soundex(record.text);
      const list = soundexIndex.get(code);
      if (list === undefined) soundexIndex.set(code, [index]);
      else list.push(index);
    }
  });

  return {
    concepts,
    languages: [...languages].sort(),
    lexicon: createLateralityLexicon(data.laterality),
    phrases,
    phraseByText,
    postings,
    soundexIndex,
  };
}

export type MentionKind = "alias" | "synonym" | "group" | "fuzzy";

export interface Mention {
  /** Folded query words this mention was read from. */
  text: string;
  kind: MentionKind;
  /** Languages (TA2 codes, "synonym") of the matched alias; empty for group matches. */
  languages: string[];
  /** The alias text that matched (folded); null for group matches. */
  matchedAlias: string | null;
  /** 1 for exact matches, lower for plural-less typo / phonetic matches. */
  score: number;
  /** The query word was a plural form of the alias. */
  plural: boolean;
  /** English canonical names of the structures matched. */
  concepts: string[];
  laterality: Laterality | null;
  lateralityReason: "explicit" | "plural" | null;
  /** Exact raw GLB names, already filtered to `laterality`. */
  rawNames: string[];
}

export interface Resolution {
  /** Overall laterality: shared by every mention, "both" when sides differ, null when unspecified. */
  laterality: Laterality | null;
  mentions: Mention[];
  /** De-duplicated exact raw names of all mentions, in mention order. */
  rawNames: string[];
  /** Content words nothing could be matched to. */
  unresolved: string[];
  /** Words that matched more structures than `groupLimit`, so were not expanded. */
  tooGeneric: string[];
}

export interface ResolveOptions {
  /** Extra words to ignore (the assistant's command words). */
  stopWords?: ReadonlySet<string>;
  /** Enable typo-tolerant matching (edit distance, trigram, soundex). Default true. */
  fuzzy?: boolean;
  /** Largest number of raw names a partial-name (group) match may expand to. */
  groupLimit?: number;
  /** Cap on `Resolution.rawNames`. */
  maxNames?: number;
}

interface Variant {
  tokens: string[];
  plural: boolean;
}

function variantsOf(span: readonly string[]): Variant[] {
  const variants: Variant[] = [{ tokens: [...span], plural: false }];
  const last = span[span.length - 1];
  if (last !== undefined && last.length > 3 && /^[a-z]+$/.test(last)) {
    for (const singular of singularCandidates(last)) {
      variants.push({ tokens: [...span.slice(0, -1), singular], plural: true });
    }
  }
  return variants;
}

function containsRun(tokens: readonly string[], run: readonly string[]): boolean {
  for (let start = 0; start + run.length <= tokens.length; start += 1) {
    if (run.every((token, offset) => tokens[start + offset] === token)) return true;
  }
  return false;
}

function maxEditsFor(length: number): number {
  if (length < 4) return 0;
  if (length <= 8) return 1;
  if (length <= 14) return 2;
  return 3;
}

interface Hit {
  kind: MentionKind;
  phrases: number[];
  concepts: number[];
  plural: boolean;
  score: number;
}

class Resolver {
  private readonly stop: ReadonlySet<string>;
  private readonly sideCache = new Map<string, ReturnType<typeof classifyLateralityToken>>();

  constructor(
    private readonly index: KnowledgeIndex,
    private readonly options: ResolveOptions,
  ) {
    this.stop = options.stopWords ?? new Set<string>();
  }

  private isStop(token: string): boolean {
    return FUNCTION_WORDS.has(token) || this.stop.has(token);
  }

  sideClass(token: string): ReturnType<typeof classifyLateralityToken> {
    if (!this.sideCache.has(token)) this.sideCache.set(token, classifyLateralityToken(token, this.index.lexicon));
    return this.sideCache.get(token) ?? null;
  }

  private conceptsOf(phrases: readonly number[]): number[] {
    const out = new Set<number>();
    for (const phrase of phrases) for (const ref of this.index.phrases[phrase]!.refs) out.add(ref.concept);
    return [...out].sort((a, b) => a - b);
  }

  /** Span validity: structure words only at the ends (side words may start a span, never end it). */
  private validSpan(span: readonly string[]): boolean {
    const first = span[0];
    const last = span[span.length - 1];
    if (first === undefined || last === undefined) return false;
    if (this.isStop(last) || this.sideClass(last) !== null) return false;
    if (span.length === 1) return !this.isStop(first) && first.length >= 2;
    if (this.isStop(first)) return false;
    const firstClass = this.sideClass(first);
    return firstClass === null || firstClass === "left" || firstClass === "right";
  }

  private exact(span: readonly string[]): Hit | null {
    for (const variant of variantsOf(span)) {
      const phrase = this.index.phraseByText.get(variant.tokens.join(" "));
      if (phrase === undefined) continue;
      const record = this.index.phrases[phrase]!;
      const onlySynonym = record.refs.every((ref) => ref.lang === "synonym");
      return {
        kind: onlySynonym ? "synonym" : "alias",
        phrases: [phrase],
        concepts: this.conceptsOf([phrase]),
        plural: variant.plural,
        score: 1,
      };
    }
    return null;
  }

  /** Whole-word partial match against every alias; too-broad matches are reported, not expanded. */
  private group(span: readonly string[], limit: number): { hit: Hit | null; generic: boolean } {
    if (span.length === 1 && (span[0] ?? "").length < MIN_GROUP_TOKEN_LENGTH) return { hit: null, generic: false };
    let generic = false;
    for (const variant of variantsOf(span)) {
      let smallest: readonly number[] | undefined;
      for (const token of variant.tokens) {
        const list = this.index.postings.get(token);
        if (list === undefined) {
          smallest = undefined;
          break;
        }
        if (smallest === undefined || list.length < smallest.length) smallest = list;
      }
      if (smallest === undefined) continue;
      const matched = smallest.filter((phrase) => containsRun(this.index.phrases[phrase]!.tokens, variant.tokens));
      if (matched.length === 0) continue;
      const concepts = this.conceptsOf(matched);
      const rawCount = concepts.reduce((sum, concept) => sum + this.index.concepts[concept]!.rawNames.length, 0);
      if (rawCount > limit) {
        generic = true;
        continue;
      }
      return { hit: { kind: "group", phrases: [], concepts, plural: variant.plural, score: 0.9 }, generic: false };
    }
    return { hit: null, generic };
  }

  fuzzy(span: readonly string[]): Hit | null {
    const query = span.join(" ");
    const length = query.length;
    const maxEdits = maxEditsFor(length);
    let best: { edits: number; trigram: number } | null = null;
    let tied: number[] = [];

    if (maxEdits > 0) {
      for (let phrase = 0; phrase < this.index.phrases.length; phrase += 1) {
        const text = this.index.phrases[phrase]!.text;
        if (Math.abs(text.length - length) > maxEdits) continue;
        if (length <= 5 && text[0] !== query[0]) continue;
        const edits = boundedEditDistance(query, text, maxEdits);
        if (edits > maxEdits) continue;
        const trigram = trigramSimilarity(query, text);
        if (best === null || edits < best.edits || (edits === best.edits && trigram > best.trigram + 1e-9)) {
          best = { edits, trigram };
          tied = [phrase];
        } else if (edits === best.edits && Math.abs(trigram - best.trigram) <= 1e-9) {
          tied.push(phrase);
        }
      }
    }
    if (best !== null) {
      const concepts = this.conceptsOf(tied);
      if (concepts.length > MAX_FUZZY_CONCEPTS) return null;
      const longest = Math.max(length, ...tied.map((phrase) => this.index.phrases[phrase]!.text.length));
      return { kind: "fuzzy", phrases: tied, concepts, plural: false, score: Math.min(0.99, 1 - best.edits / longest) };
    }

    // Phonetic fallback for single words that edit distance rejected.
    if (span.length === 1 && length >= 5 && /^[a-z]+$/.test(query)) {
      const bucket = this.index.soundexIndex.get(soundex(query)) ?? [];
      let top = 0.4;
      let picked: number[] = [];
      for (const phrase of bucket) {
        const trigram = trigramSimilarity(query, this.index.phrases[phrase]!.text);
        if (trigram > top + 1e-9) {
          top = trigram;
          picked = [phrase];
        } else if (trigram >= top - 1e-9 && picked.length > 0) {
          picked.push(phrase);
        }
      }
      const concepts = this.conceptsOf(picked);
      if (concepts.length > 0 && concepts.length <= MAX_FUZZY_CONCEPTS) {
        return { kind: "fuzzy", phrases: picked, concepts, plural: false, score: 0.5 + 0.3 * top };
      }
    }
    return null;
  }

  makeMention(span: readonly string[], hit: Hit, side: Laterality | null): Mention {
    let laterality = side;
    for (const token of span) {
      const kind = this.sideClass(token);
      if (kind === "left" || kind === "right") laterality = mergeLaterality(laterality, kind);
    }
    let reason: Mention["lateralityReason"] = laterality === null ? null : "explicit";
    if (laterality === null && hit.plural) {
      laterality = "both";
      reason = "plural";
    }
    const languages = new Set<string>();
    for (const phrase of hit.phrases) for (const ref of this.index.phrases[phrase]!.refs) languages.add(ref.lang);
    const rawSet = new Set<string>();
    for (const concept of hit.concepts) for (const raw of this.index.concepts[concept]!.rawNames) rawSet.add(raw);
    const sideFilter: Side | null = laterality === "left" || laterality === "right" ? laterality : null;
    return {
      text: span.join(" "),
      kind: hit.kind,
      languages: [...languages].sort(),
      matchedAlias: hit.phrases.length > 0 ? this.index.phrases[hit.phrases[0]!]!.text : null,
      score: hit.score,
      plural: hit.plural,
      concepts: hit.concepts.map((concept) => this.index.concepts[concept]!.canonical),
      laterality,
      lateralityReason: reason,
      rawNames: filterBySide([...rawSet], sideFilter),
    };
  }

  run(message: string): Resolution {
    const tokens = tokenize(message);
    const limit = this.options.groupLimit ?? DEFAULT_GROUP_LIMIT;
    const found: { span: string[]; hit: Hit; side: Laterality | null }[] = [];
    const unresolved: string[] = [];
    const tooGeneric: string[] = [];
    let pending: Laterality | null = null;

    let i = 0;
    while (i < tokens.length) {
      let consumed = 0;
      let generic = false;
      for (let n = Math.min(MAX_SPAN_TOKENS, tokens.length - i); n >= 1 && consumed === 0; n -= 1) {
        const span = tokens.slice(i, i + n);
        if (!this.validSpan(span)) continue;
        let hit = this.exact(span);
        if (hit === null) {
          const grouped = this.group(span, limit);
          hit = grouped.hit;
          if (n === 1 && grouped.generic) generic = true;
        }
        if (hit !== null) {
          found.push({ span, hit, side: pending });
          pending = null;
          consumed = n;
        }
      }

      if (consumed === 0 && this.options.fuzzy !== false && !generic) {
        for (let n = Math.min(MAX_FUZZY_SPAN_TOKENS, tokens.length - i); n >= 1 && consumed === 0; n -= 1) {
          const span = tokens.slice(i, i + n);
          if (!this.validSpan(span) || span.some((token) => this.sideClass(token) === "both")) continue;
          const hit = this.fuzzy(span);
          if (hit !== null) {
            found.push({ span, hit, side: pending });
            pending = null;
            consumed = n;
          }
        }
      }

      if (consumed > 0) {
        i += consumed;
        continue;
      }

      const token = tokens[i]!;
      const side = this.sideClass(token);
      if (side === "left" || side === "right" || side === "both") {
        pending = mergeLaterality(pending, side);
      } else if (side === null && !this.isStop(token) && token.length >= 3) {
        (generic ? tooGeneric : unresolved).push(token);
      }
      i += 1;
    }

    // A side word after the last structure ("femur left") belongs to that structure.
    const last = found[found.length - 1];
    if (pending !== null && last !== undefined) {
      last.side = last.side === null ? pending : mergeLaterality(last.side, pending);
      pending = null;
    }

    const mentions = found.map((item) => this.makeMention(item.span, item.hit, item.side));
    return {
      laterality: this.overall(mentions, pending),
      mentions,
      rawNames: this.collectNames(mentions),
      unresolved,
      tooGeneric,
    };
  }

  private overall(mentions: readonly Mention[], pending: Laterality | null): Laterality | null {
    if (mentions.length === 0) return pending;
    const sides = mentions.map((mention) => mention.laterality);
    if (sides.some((side) => side === null)) return null;
    const first = sides[0] ?? null;
    return sides.every((side) => side === first) ? first : "both";
  }

  private collectNames(mentions: readonly Mention[]): string[] {
    const cap = this.options.maxNames ?? DEFAULT_MAX_NAMES;
    const out: string[] = [];
    const seen = new Set<string>();
    for (const mention of mentions) {
      for (const raw of mention.rawNames) {
        if (seen.has(raw)) continue;
        if (out.length >= cap) return out;
        seen.add(raw);
        out.push(raw);
      }
    }
    return out;
  }
}

/** Resolves a free-text request to canonical structures and exact raw names. Pure and deterministic. */
export function resolveQuery(index: KnowledgeIndex, message: string, options: ResolveOptions = {}): Resolution {
  return new Resolver(index, options).run(message);
}
