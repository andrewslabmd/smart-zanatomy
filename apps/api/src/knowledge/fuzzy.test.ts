import { describe, expect, it } from "vitest";
import { fuzzyMatch, phraseSoundex, soundex, trigramSimilarity, trigrams } from "./fuzzy.js";

describe("soundex", () => {
  it("gives the classic four character code", () => {
    expect(soundex("Robert")).toBe("R163");
    expect(soundex("Rupert")).toBe("R163");
    expect(soundex("Tymczak")).toBe("T522");
    expect(soundex("Pfister")).toBe("P236");
    expect(soundex("a")).toBe("A000");
    expect(soundex("123")).toBe("");
  });

  it("codes every word of a phrase", () => {
    expect(phraseSoundex("kneecap bone")).toEqual([soundex("kneecap"), soundex("bone")]);
  });
});

describe("trigrams", () => {
  it("pads the text and removes duplicates", () => {
    expect([...trigrams("ab")].sort()).toEqual(["  a", " ab", "ab "]);
  });

  it("measures the shared share of two texts", () => {
    expect(trigramSimilarity("femur", "femur")).toBe(1);
    expect(trigramSimilarity("femur", "tibia")).toBeLessThan(0.2);
    expect(trigramSimilarity("femur", "femur of")).toBeGreaterThan(0.5);
  });
});

describe("fuzzyMatch", () => {
  it("accepts a few edits in a long word", () => {
    expect(fuzzyMatch("kneecapp", "kneecap")?.method).toBe("edit");
    expect(fuzzyMatch("clavicel", "clavicle")?.method).toBe("edit");
    expect(fuzzyMatch("patela", "patella")?.distance).toBe(1);
  });

  it("is not fuzzy for identical or short words", () => {
    expect(fuzzyMatch("femur", "femur")).toBeNull();
    expect(fuzzyMatch("rib", "rob")).toBeNull();
    expect(fuzzyMatch("tibia", "fibia".slice(0, 3))).toBeNull();
  });

  it("rejects unrelated words and large length gaps", () => {
    expect(fuzzyMatch("kidney", "stomach")).toBeNull();
    expect(fuzzyMatch("femur", "femur of the left leg")).toBeNull();
  });

  it("reads a phrase word by word: one different word makes it another term", () => {
    expect(fuzzyMatch("medial collateral ligament knee", "medial collateral ligament ankle")).toBeNull();
    expect(fuzzyMatch("anterior cruciate ligament", "posterior cruciate ligament")).toBeNull();
    expect(fuzzyMatch("left kidney cortex", "left kidney medulla")).toBeNull();
  });

  it("still reads misspellings inside a phrase", () => {
    expect(fuzzyMatch("colateral ligament", "collateral ligament")?.method).toBe("edit");
    expect(fuzzyMatch("medial colateral ligamnet", "medial collateral ligament")).not.toBeNull();
  });

  it("reads a phonetic spelling through the Soundex code", () => {
    const hit = fuzzyMatch("nuemonia", "pneumonia");
    expect(hit).not.toBeNull();
  });
});
