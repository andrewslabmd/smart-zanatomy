/**
 * Deterministic, dependency-free fuzzy string matching used by the alias layer to read a misspelled
 * anatomical term as the term that was meant. Three independent signals are combined:
 *  - an edit distance (insertions, deletions, substitutions and adjacent transpositions),
 *  - a trigram (Dice) similarity,
 *  - a Soundex code per word.
 * Everything works on accent-free, lower-case text (see `normalizeText`).
 */
import { editDistance, typoBudget } from "../queryAnalysis.js";

export type FuzzyMethod = "edit" | "soundex" | "trigram";

export interface FuzzyHit {
  method: FuzzyMethod;
  /** 0..1, higher is closer. */
  score: number;
  distance: number;
}

/** Words shorter than this are never fuzzily matched: too many unrelated words are one edit apart. */
export const MIN_FUZZY_LENGTH = 5;
const MIN_TRIGRAM_SIMILARITY = 0.6;
const MIN_SOUNDEX_SIMILARITY = 0.4;
const MAX_SOUNDEX_DISTANCE = 3;
const MAX_TRIGRAM_LENGTH_GAP = 3;
const MAX_SOUNDEX_LENGTH_GAP = 2;
const MIN_SOUNDEX_WORD_LENGTH = 4;

const SOUNDEX_GROUPS: Readonly<Record<string, string>> = {
  b: "1", f: "1", p: "1", v: "1",
  c: "2", g: "2", j: "2", k: "2", q: "2", s: "2", x: "2", z: "2",
  d: "3", t: "3",
  l: "4",
  m: "5", n: "5",
  r: "6",
};

/** Classic four-character Soundex code of one word ("" when the word has no letter). */
export function soundex(word: string): string {
  const letters = word.toLowerCase().replace(/[^a-z]/g, "");
  const first = letters[0];
  if (first === undefined) return "";
  let code = first.toUpperCase();
  let previous = SOUNDEX_GROUPS[first] ?? "";
  for (const letter of letters.slice(1)) {
    const digit = SOUNDEX_GROUPS[letter];
    if (digit !== undefined && digit !== previous) code += digit;
    // h and w do not separate two letters of the same group; vowels do.
    if (letter !== "h" && letter !== "w") previous = digit ?? "";
    if (code.length === 4) break;
  }
  return code.padEnd(4, "0");
}

/** The Soundex code of every word of a phrase. */
export function phraseSoundex(phrase: string): string[] {
  return phrase
    .split(/[^a-z0-9]+/i)
    .filter((word) => word.length > 0)
    .map(soundex);
}

/** The set of padded character trigrams of a text. */
export function trigrams(text: string): Set<string> {
  const padded = `  ${text.toLowerCase().trim()} `;
  const grams = new Set<string>();
  for (let index = 0; index + 3 <= padded.length; index += 1) grams.add(padded.slice(index, index + 3));
  return grams;
}

/** Sørensen–Dice coefficient of the trigram sets of two texts (1 = same set, 0 = nothing in common). */
export function trigramSimilarity(a: string, b: string): number {
  const first = trigrams(a);
  const second = trigrams(b);
  let shared = 0;
  for (const gram of first) if (second.has(gram)) shared += 1;
  return first.size + second.size === 0 ? 0 : (2 * shared) / (first.size + second.size);
}

function sameSoundex(typed: string, candidate: string): boolean {
  const left = phraseSoundex(typed);
  const right = phraseSoundex(candidate);
  if (left.length === 0 || left.length !== right.length) return false;
  const wordsLongEnough = typed.split(/[^a-z0-9]+/i).every((word) => word.length === 0 || word.length >= MIN_SOUNDEX_WORD_LENGTH);
  return wordsLongEnough && left.every((code, index) => code === right[index]);
}

function wordsOfPhrase(text: string): string[] {
  return text.split(/[^a-z0-9]+/i).filter((word) => word.length > 0);
}

/** Whether a typed word can be a misspelling of a known word (one edit in a four-letter word, more in longer ones). */
function misspelling(typedWord: string, knownWord: string): boolean {
  if (typedWord === knownWord) return true;
  if (Math.min(typedWord.length, knownWord.length) >= MIN_SOUNDEX_WORD_LENGTH && editDistance(typedWord, knownWord) <= 1) {
    return true;
  }
  return fuzzyMatch(typedWord, knownWord) !== null;
}

/**
 * Whether two phrases of the same number of words (two or more) name different things: some word of one is a
 * different word, not a misspelling, of the word at the same place of the other ("... ligament knee" against
 * "... ligament ankle"). A whole-phrase similarity cannot tell a typo from a different word that happens to
 * share most of the phrase, so a fuzzy reading must hold word by word.
 */
function namesDifferentWord(typed: string, candidate: string): boolean {
  const left = wordsOfPhrase(typed);
  const right = wordsOfPhrase(candidate);
  if (left.length < 2 || left.length !== right.length) return false;
  return left.some((word, index) => !misspelling(word, right[index] ?? ""));
}

/**
 * How close a typed phrase is to a known phrase, or null when it is not close enough to be the same
 * term. Identical texts are not "fuzzy" and also give null. The edit budget grows with the length
 * (none below five characters), so short words never match by accident. A phrase of several words must be
 * close word by word: one different word makes it another term.
 */
export function fuzzyMatch(typed: string, candidate: string): FuzzyHit | null {
  if (typed === candidate || typed.length < MIN_FUZZY_LENGTH || candidate.length < MIN_FUZZY_LENGTH - 1) return null;
  if (namesDifferentWord(typed, candidate)) return null;
  const gap = Math.abs(typed.length - candidate.length);
  if (gap > MAX_TRIGRAM_LENGTH_GAP) return null;
  const distance = editDistance(typed, candidate);
  const dice = trigramSimilarity(typed, candidate);
  const closeness = 1 - distance / Math.max(typed.length, candidate.length);
  const score = Math.max(dice, closeness);
  if (distance <= typoBudget(Math.min(typed.length, candidate.length))) return { method: "edit", score, distance };
  if (
    gap <= MAX_SOUNDEX_LENGTH_GAP &&
    distance <= MAX_SOUNDEX_DISTANCE &&
    dice >= MIN_SOUNDEX_SIMILARITY &&
    sameSoundex(typed, candidate)
  ) {
    return { method: "soundex", score, distance };
  }
  if (dice >= MIN_TRIGRAM_SIMILARITY && typed[0] === candidate[0]) return { method: "trigram", score, distance };
  return null;
}
