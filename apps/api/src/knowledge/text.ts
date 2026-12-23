/**
 * Pure text helpers for the alias layer: accent folding, tokenising, plural handling and the
 * string metrics (edit distance, trigram similarity, soundex) used for typo-tolerant matching.
 */

/** Lower-case and strip combining marks ("Fémur" -> "femur"). */
export function foldText(text: string): string {
  return text.normalize("NFD").replace(/\p{M}+/gu, "").toLowerCase();
}

/** Folded text where every run of non letter/digit characters is a single space. */
export function normalizePhrase(text: string): string {
  return foldText(text)
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

export function tokenize(text: string): string[] {
  const normalized = normalizePhrase(text);
  return normalized === "" ? [] : normalized.split(" ");
}

const IRREGULAR_SINGULARS: Readonly<Record<string, string>> = {
  teeth: "tooth",
  feet: "foot",
  men: "man",
  women: "woman",
};

/**
 * Candidate singular forms of a (folded) token, most likely first. The caller decides which of
 * them is a real alias; a candidate is never proof that the token was a plural.
 */
export function singularCandidates(token: string): string[] {
  const out: string[] = [];
  const add = (value: string): void => {
    if (value.length >= 2 && value !== token && !out.includes(value)) out.push(value);
  };
  const irregular = IRREGULAR_SINGULARS[token];
  if (irregular !== undefined) add(irregular);
  if (token.length > 3 && token.endsWith("ies")) add(`${token.slice(0, -3)}y`);
  if (token.length > 4 && token.endsWith("ices")) add(`${token.slice(0, -4)}ex`);
  if (token.length > 3 && token.endsWith("ae")) add(token.slice(0, -1));
  if (token.length > 3 && token.endsWith("i")) add(`${token.slice(0, -1)}us`);
  if (token.length > 3 && token.endsWith("es") && /(?:ch|sh|x|ss|z|s)es$/.test(token)) add(token.slice(0, -2));
  if (token.length > 3 && token.endsWith("s") && !token.endsWith("ss") && !token.endsWith("us") && !token.endsWith("is")) {
    add(token.slice(0, -1));
  }
  if (token.length > 3 && token.endsWith("es")) add(token.slice(0, -2));
  return out;
}

/**
 * Damerau-Levenshtein (optimal string alignment) distance. Returns `max + 1` as soon as the
 * distance is known to exceed `max`.
 */
export function boundedEditDistance(a: string, b: string, max: number): number {
  if (a === b) return 0;
  const la = a.length;
  const lb = b.length;
  if (Math.abs(la - lb) > max) return max + 1;
  let beforePrevious: number[] = [];
  let previous: number[] = Array.from({ length: lb + 1 }, (_, j) => j);
  for (let i = 1; i <= la; i += 1) {
    const current: number[] = [i];
    let rowMin = i;
    for (let j = 1; j <= lb; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let value = Math.min(previous[j]! + 1, current[j - 1]! + 1, previous[j - 1]! + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        value = Math.min(value, beforePrevious[j - 2]! + 1);
      }
      current[j] = value;
      if (value < rowMin) rowMin = value;
    }
    if (rowMin > max) return max + 1;
    beforePrevious = previous;
    previous = current;
  }
  return Math.min(previous[lb]!, max + 1);
}

function trigrams(text: string): Set<string> {
  const padded = `  ${text} `;
  const grams = new Set<string>();
  for (let i = 0; i + 3 <= padded.length; i += 1) grams.add(padded.slice(i, i + 3));
  return grams;
}

/** Sørensen–Dice coefficient over padded character trigrams, 0..1. */
export function trigramSimilarity(a: string, b: string): number {
  if (a === b) return 1;
  const ga = trigrams(a);
  const gb = trigrams(b);
  let shared = 0;
  for (const gram of ga) if (gb.has(gram)) shared += 1;
  return (2 * shared) / (ga.size + gb.size);
}

const SOUNDEX_CODES: Readonly<Record<string, string>> = {
  b: "1", f: "1", p: "1", v: "1",
  c: "2", g: "2", j: "2", k: "2", q: "2", s: "2", x: "2", z: "2",
  d: "3", t: "3",
  l: "4",
  m: "5", n: "5",
  r: "6",
};

function soundexWord(word: string): string {
  const letters = word.replace(/[^a-z]/g, "");
  if (letters === "") return "";
  let code = letters[0]!.toUpperCase();
  let last = SOUNDEX_CODES[letters[0]!] ?? "";
  for (let i = 1; i < letters.length && code.length < 4; i += 1) {
    const ch = letters[i]!;
    const digit = SOUNDEX_CODES[ch] ?? "";
    if (digit !== "" && digit !== last) code += digit;
    if (ch !== "h" && ch !== "w") last = digit;
  }
  return code.padEnd(4, "0");
}

/** Soundex of a folded phrase: one 4-character code per word, space separated. "" for non-Latin text. */
export function soundex(phrase: string): string {
  const codes = phrase.split(" ").map(soundexWord);
  return codes.some((code) => code === "") ? "" : codes.join(" ");
}
