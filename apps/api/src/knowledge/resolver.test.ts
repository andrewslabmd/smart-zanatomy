import { describe, expect, it } from "vitest";
import { buildAliasData, parseTa2Csv } from "./aliasData.js";
import { TA2_FIXTURE } from "../__fixtures__/ta2.js";
import { filterBySide, rawBaseName, rawSide } from "./rawNames.js";
import { buildKnowledgeIndex, resolveQuery } from "./resolver.js";

const RAW = [
  "Femur.l",
  "Femur.r",
  "Patella.l",
  "Patella.r",
  "Clavicle.l",
  "Clavicle.r",
  "Scapula.l",
  "Scapula.r",
  "Trachea",
  "Manubrium of sternum",
  "Body of sternum",
  "Liver",
  "Left atrium",
  "Right atrium",
  "Heart valve.s",
];

const rows = parseTa2Csv(TA2_FIXTURE);
const index = buildKnowledgeIndex(RAW, buildAliasData(rows, RAW));

function names(message: string): string[] {
  return resolveQuery(index, message).rawNames;
}

describe("raw name helpers", () => {
  it("reads base name and side without altering the raw name", () => {
    expect(rawBaseName("Femur.l")).toBe("Femur");
    expect(rawBaseName("Heart valve.s")).toBe("Heart valve");
    expect(rawBaseName("Trachea")).toBe("Trachea");
    expect(rawSide("Femur.l")).toBe("left");
    expect(rawSide("Femur.r")).toBe("right");
    expect(rawSide("Left atrium")).toBe("left");
    expect(rawSide("Liver")).toBeNull();
    expect(filterBySide(["Femur.l", "Femur.r", "Liver"], "left")).toEqual(["Femur.l", "Liver"]);
    expect(filterBySide(["Femur.l", "Femur.r"], null)).toEqual(["Femur.l", "Femur.r"]);
  });
});

describe("resolveQuery", () => {
  it("resolves aliases in every TA2 language", () => {
    expect(names("femur")).toEqual(["Femur.l", "Femur.r"]);
    expect(names("os femoris")).toEqual(["Femur.l", "Femur.r"]); // Latin
    expect(names("fémur")).toEqual(["Femur.l", "Femur.r"]); // French / accent folded
    expect(names("hueso fémur")).toEqual(["Femur.l", "Femur.r"]); // Spanish
    expect(names("femore")).toEqual(["Femur.l", "Femur.r"]); // Italian
    expect(names("tráquea")).toEqual(["Trachea"]);
    expect(names("trachée")).toEqual(["Trachea"]);
    expect(names("نای")).toEqual(["Trachea"]); // Persian
  });

  it("resolves clinical and lay synonyms", () => {
    expect(names("kneecap")).toEqual(["Patella.l", "Patella.r"]);
    expect(names("collarbone")).toEqual(["Clavicle.l", "Clavicle.r"]);
    expect(names("windpipe")).toEqual(["Trachea"]);
    expect(names("thigh bone")).toEqual(["Femur.l", "Femur.r"]);
    expect(names("shoulder blade")).toEqual(["Scapula.l", "Scapula.r"]);
    const mention = resolveQuery(index, "kneecap").mentions[0];
    expect(mention?.kind).toBe("synonym");
    expect(mention?.languages).toEqual(["synonym"]);
  });

  it("falls back to partial-name structures when no mesh carries the synonym target", () => {
    expect(names("breastbone")).toEqual(["Manubrium of sternum", "Body of sternum"]);
  });

  it("tolerates typos through edit distance and trigrams", () => {
    expect(names("femr")).toEqual(["Femur.l", "Femur.r"]);
    expect(names("clavicel")).toEqual(["Clavicle.l", "Clavicle.r"]);
    expect(names("patela")).toEqual(["Patella.l", "Patella.r"]);
    const fuzzy = resolveQuery(index, "scapulla").mentions[0];
    expect(fuzzy?.kind).toBe("fuzzy");
    expect(fuzzy?.score).toBeLessThan(1);
    expect(resolveQuery(index, "femr", { fuzzy: false }).rawNames).toEqual([]);
  });

  it("matches phonetically similar words that edit distance rejects", () => {
    // "femmer" is two edits from "femur" (over the one-edit budget) but shares its soundex code.
    expect(names("femmer")).toEqual(["Femur.l", "Femur.r"]);
    expect(resolveQuery(index, "femmer").mentions[0]?.kind).toBe("fuzzy");
  });

  it("does not invent matches for unrelated words", () => {
    const result = resolveQuery(index, "banana smoothie");
    expect(result.rawNames).toEqual([]);
    expect(result.unresolved).toEqual(["banana", "smoothie"]);
  });

  it("parses explicit left / right laterality as a side filter", () => {
    expect(names("left femur")).toEqual(["Femur.l"]);
    expect(names("right femur")).toEqual(["Femur.r"]);
    expect(names("femur left")).toEqual(["Femur.l"]);
    expect(names("fémur derecho")).toEqual(["Femur.r"]);
    expect(names("omoplate gauche")).toEqual(["Scapula.l"]); // French lay synonym + French side word
    expect(names("left collarbone")).toEqual(["Clavicle.l"]);
    expect(resolveQuery(index, "left kneecap").laterality).toBe("left");
    expect(resolveQuery(index, "show the femur").laterality).toBeNull();
  });

  it("treats both / plural forms as both sides", () => {
    expect(names("both femurs")).toEqual(["Femur.l", "Femur.r"]);
    const plural = resolveQuery(index, "femurs");
    expect(plural.laterality).toBe("both");
    expect(plural.mentions[0]?.lateralityReason).toBe("plural");
    expect(plural.mentions[0]?.plural).toBe(true);
    expect(resolveQuery(index, "clavicles").rawNames).toEqual(["Clavicle.l", "Clavicle.r"]);
    expect(resolveQuery(index, "both sides of the femur").laterality).toBe("both");
    expect(names("left and right femur")).toEqual(["Femur.l", "Femur.r"]);
  });

  it("handles several structures with their own sides", () => {
    const result = resolveQuery(index, "left femur and right patella");
    expect(result.rawNames).toEqual(["Femur.l", "Patella.r"]);
    expect(result.laterality).toBe("both");
    expect(result.mentions.map((mention) => mention.laterality)).toEqual(["left", "right"]);
  });

  it("keeps midline structures when a side is requested", () => {
    expect(names("left trachea")).toEqual(["Trachea"]);
  });

  it("only ever returns exact names from the catalog", () => {
    const catalog = new Set(RAW);
    for (const message of ["femr", "left kneecap", "both clavicles", "windpipe", "breastbone", "femurs", "liver"]) {
      for (const name of names(message)) expect(catalog.has(name)).toBe(true);
    }
  });

  it("respects stop words and the name cap", () => {
    const stop = new Set(["show"]);
    expect(resolveQuery(index, "show femur", { stopWords: stop }).unresolved).toEqual([]);
    expect(resolveQuery(index, "both femurs", { maxNames: 1 }).rawNames).toEqual(["Femur.l"]);
  });

  it("is deterministic", () => {
    expect(resolveQuery(index, "left kneecap and both clavicles")).toEqual(resolveQuery(index, "left kneecap and both clavicles"));
  });

  it("indexes raw structures that TA2 has no row for", () => {
    expect(names("liver")).toEqual(["Liver"]);
  });
});
