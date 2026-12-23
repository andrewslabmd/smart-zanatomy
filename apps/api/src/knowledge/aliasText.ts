/**
 * Text helpers shared by the alias index builder and the alias resolver. An alias is compared through its
 * "key": accent-free lower-case words with the articles and prepositions of the supported languages removed,
 * so "Arteria de la rodilla" and "arteria rodilla" are the same alias.
 */
import { isNonEntityWord, normalizeText } from "../queryAnalysis.js";
import { isLateralityWord } from "./laterality.js";

/** Articles, prepositions and elided particles of English, Latin-script Romance languages and German. */
const FUNCTION_WORDS: ReadonlySet<string> = new Set([
  "the", "of", "and", "to", "in", "el", "la", "los", "las", "lo", "de", "del", "al", "le", "les", "l", "d", "du",
  "des", "di", "della", "delle", "dello", "degli", "dei", "il", "gli", "da", "do", "dos", "das", "e", "et", "y",
  "um", "uma", "un", "una", "une", "uno", "em", "na", "no", "nas", "nos", "sul", "sur", "per", "pour", "para",
]);

const MIN_KEY_LENGTH = 3;

export function isFunctionWord(word: string): boolean {
  return FUNCTION_WORDS.has(word);
}

/** Accent-free lower-case words of a text (punctuation, digits aside, separates words). */
export function wordsOf(text: string): string[] {
  return normalizeText(text)
    .split(/[^a-z0-9]+/)
    .filter((word) => word.length > 0);
}

/** The alias key of already split words: function words removed, the rest joined by one space. */
export function aliasKeyOf(words: readonly string[]): string {
  return words.filter((word) => !FUNCTION_WORDS.has(word)).join(" ");
}

/** Total order on strings by UTF-16 code units: locale independent, so generated data is reproducible. */
export function compareStrings(a: string, b: string): number {
  if (a < b) return -1;
  return a > b ? 1 : 0;
}

export function aliasKey(text: string): string {
  return aliasKeyOf(wordsOf(text));
}

/** Singular readings of a plural word in English, Spanish, Portuguese, Italian and Latin ("rotulas", "bronchi"). */
export function singularVariants(word: string): string[] {
  const variants = new Set<string>();
  if (word.length > 4 && word.endsWith("ies")) variants.add(`${word.slice(0, -3)}y`);
  if (word.length > 4 && word.endsWith("es")) variants.add(word.slice(0, -2));
  if (word.length > 3 && word.endsWith("s") && !word.endsWith("ss")) variants.add(word.slice(0, -1));
  if (word.length > 3 && word.endsWith("i")) variants.add(`${word.slice(0, -1)}us`);
  if (word.length > 3 && word.endsWith("ae")) variants.add(`${word.slice(0, -2)}a`);
  variants.delete(word);
  return [...variants];
}

/** One comparable form of a word for "contains this word" tests: plural endings are folded away. */
export function stemWord(word: string): string {
  if (word.length > 4 && word.endsWith("ies")) return `${word.slice(0, -3)}y`;
  const keepsS = word.endsWith("ss") || word.endsWith("us") || word.endsWith("is");
  return word.length > 3 && word.endsWith("s") && !keepsS ? word.slice(0, -1) : word;
}

/**
 * A key that must never be an alias: too short, or made only of words that name no structure (a side, a
 * both-sides word, a command verb, a stop word). Such a key would swallow the words around an entity.
 */
export function isGenericKey(key: string): boolean {
  if (key.length < MIN_KEY_LENGTH) return true;
  return key.split(" ").every((word) => isLateralityWord(word) || isNonEntityWord(word));
}
