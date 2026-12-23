import { describe, expect, it } from "vitest";
import { boundedEditDistance, foldText, normalizePhrase, singularCandidates, soundex, tokenize, trigramSimilarity } from "./text.js";

describe("text helpers", () => {
  it("folds accents, case and punctuation", () => {
    expect(foldText("Fémur")).toBe("femur");
    expect(normalizePhrase("  Cartílago   aritenoides, (L) ")).toBe("cartilago aritenoides l");
    expect(tokenize("Trachée!")).toEqual(["trachee"]);
    expect(tokenize("...")).toEqual([]);
  });

  it("keeps non-Latin scripts", () => {
    expect(tokenize("نای")).toEqual(["نای"]);
  });

  it("proposes singular candidates for regular and Latin plurals", () => {
    expect(singularCandidates("femurs")).toContain("femur");
    expect(singularCandidates("clavicles")).toContain("clavicle");
    expect(singularCandidates("arteries")).toContain("artery");
    expect(singularCandidates("vertebrae")).toContain("vertebra");
    expect(singularCandidates("teeth")).toContain("tooth");
    expect(singularCandidates("boxes")).toContain("box");
    expect(singularCandidates("glass")).toEqual([]);
  });

  it("computes a bounded Damerau-Levenshtein distance", () => {
    expect(boundedEditDistance("femur", "femur", 2)).toBe(0);
    expect(boundedEditDistance("femr", "femur", 2)).toBe(1);
    expect(boundedEditDistance("clavicel", "clavicle", 2)).toBe(1); // transposition
    expect(boundedEditDistance("abc", "xyz", 1)).toBe(2);
    expect(boundedEditDistance("a", "abcdef", 2)).toBe(3);
  });

  it("scores trigram similarity between 0 and 1", () => {
    expect(trigramSimilarity("patella", "patella")).toBe(1);
    expect(trigramSimilarity("patela", "patella")).toBeGreaterThan(0.6);
    expect(trigramSimilarity("patella", "xyzzy")).toBeLessThan(0.2);
  });

  it("computes soundex codes", () => {
    expect(soundex("robert")).toBe(soundex("rupert"));
    expect(soundex("robert")).toBe("R163");
    expect(soundex("ashcraft")).toBe("A261");
    expect(soundex("femur vein")).toBe(`${soundex("femur")} ${soundex("vein")}`);
    expect(soundex("نای")).toBe("");
  });
});
