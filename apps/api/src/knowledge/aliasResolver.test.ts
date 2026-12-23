import { describe, expect, it } from "vitest";
import { planAliasCommand } from "../deterministicCommand.js";
import { Catalog, type CatalogItem } from "../glbCatalog.js";
import { analyseQuery } from "../queryAnalysis.js";
import { loadAliasIndex } from "./aliasIndex.js";
import { itemsOfMatch, resolveAliasItems, resolveAliases } from "./aliasResolver.js";

const NAMES = [
  "Patella.l",
  "Patella.r",
  "Clavicle.l",
  "Clavicle.r",
  "Femur.l",
  "Femur.r",
  "Scapula.l",
  "Scapula.r",
  "Tibia.l",
  "Tibia.r",
  "Trachea",
  "Stomach",
  "Mandible",
  "Body of sternum",
  "Manubrium of sternum",
];
const catalog = new Catalog(NAMES.map((name, meshIndex): CatalogItem => ({ name, meshIndex, parentName: null })));
const index = loadAliasIndex();

function names(request: string, sideHint?: "left" | "right" | "both"): string[] {
  return resolveAliasItems(request, catalog, index, sideHint)
    .items.map((item) => item.name)
    .sort();
}

describe("generated alias data", () => {
  it("covers the TA2 languages", () => {
    expect(index.size).toBeGreaterThan(5000);
    for (const alias of ["patella", "clavicula", "rotula", "clavicule", "clavicola", "trachee"]) {
      expect(index.lookup(alias), alias).toBeDefined();
    }
  });

  it("keeps the lay synonyms pointed at terms of the data", () => {
    for (const synonym of ["kneecap", "collarbone", "windpipe", "thigh bone", "shoulder blade", "breastbone"]) {
      expect(index.lookup(synonym), synonym).toBeDefined();
    }
  });
});

describe("lay synonyms and other languages resolve to the exact raw names", () => {
  it.each([
    ["kneecap", ["Patella.l", "Patella.r"]],
    ["collarbone", ["Clavicle.l", "Clavicle.r"]],
    ["windpipe", ["Trachea"]],
    ["thigh bone", ["Femur.l", "Femur.r"]],
    ["shoulder blade", ["Scapula.l", "Scapula.r"]],
    ["breastbone", ["Body of sternum", "Manubrium of sternum"]],
    ["rotula", ["Patella.l", "Patella.r"]],
    ["clavicule", ["Clavicle.l", "Clavicle.r"]],
    ["estomago", ["Stomach"]],
    ["clavicula", ["Clavicle.l", "Clavicle.r"]],
    ["mandibula", ["Mandible"]],
  ])("reads %s", (request, expected) => {
    expect(names(request)).toEqual(expected);
  });

  it("does not change the raw names (suffixes included)", () => {
    for (const name of names("kneecap")) expect(NAMES).toContain(name);
  });
});

describe("laterality", () => {
  it("selects the named side only", () => {
    expect(names("left kneecap")).toEqual(["Patella.l"]);
    expect(names("rotula derecha")).toEqual(["Patella.r"]);
    expect(names("tibia gauche")).toEqual(["Tibia.l"]);
  });

  it("reads both / ambos / left and right as both sides", () => {
    expect(names("both kneecaps")).toEqual(["Patella.l", "Patella.r"]);
    expect(names("ambas rotulas")).toEqual(["Patella.l", "Patella.r"]);
    expect(names("left and right collarbone")).toEqual(["Clavicle.l", "Clavicle.r"]);
  });

  it("reads a plural without a side as both sides", () => {
    expect(resolveAliases("kneecaps", index).matches[0]?.plural).toBe(true);
    expect(names("collarbones")).toEqual(["Clavicle.l", "Clavicle.r"]);
  });

  it("uses the side hint only when the words carry no side", () => {
    expect(names("kneecap", "left")).toEqual(["Patella.l"]);
    expect(names("right kneecap", "left")).toEqual(["Patella.r"]);
  });

  it("returns the neutral name of a structure that has no sides", () => {
    expect(names("left windpipe")).toEqual(["Trachea"]);
  });
});

describe("typo tolerance", () => {
  it.each([
    ["kneecapp", ["Patella.l", "Patella.r"]],
    ["colarbone", ["Clavicle.l", "Clavicle.r"]],
    ["windpipee", ["Trachea"]],
    ["mandibel", ["Mandible"]],
    ["stomack", ["Stomach"]],
  ])("reads the misspelling %s", (request, expected) => {
    const resolution = resolveAliases(request, index);
    expect(resolution.matches[0]?.method).toBe("fuzzy");
    expect(names(request)).toEqual(expected);
  });

  it("does not read a short or unrelated word as an alias", () => {
    expect(names("the")).toEqual([]);
    expect(names("xyzzyq plugh")).toEqual([]);
    expect(resolveAliases("xyzzyq", index).unmatched).toEqual(["xyzzyq"]);
  });
});

describe("several aliases in one request", () => {
  it("resolves each side of a conjunction", () => {
    expect(names("show the kneecap and the windpipe")).toEqual(["Patella.l", "Patella.r", "Trachea"]);
    expect(names("rotula y clavicula izquierda")).toEqual(["Clavicle.l", "Patella.l"]);
  });

  it("is deterministic", () => {
    expect(resolveAliases("left kneecap and windpipe", index)).toEqual(resolveAliases("left kneecap and windpipe", index));
  });
});

describe("itemsOfMatch", () => {
  it("applies a laterality to the match's canonical terms", () => {
    const [match] = resolveAliases("kneecap", index).matches;
    expect(match).toBeDefined();
    if (match === undefined) return;
    expect(itemsOfMatch(match, index, catalog, "right").map((item) => item.name)).toEqual(["Patella.r"]);
    expect(itemsOfMatch(match, index, catalog, "none").map((item) => item.name)).toEqual(["Patella.l", "Patella.r"]);
  });
});

describe("planAliasCommand", () => {
  it("builds a command from the verb and the alias", () => {
    const message = "isolate the left kneecap";
    const plan = planAliasCommand(analyseQuery(message), message, catalog, index);
    expect(plan?.command).toEqual({ type: "isolate", names: ["Patella.l"] });
  });

  it("needs a verb and an alias", () => {
    const noVerb = "left kneecap";
    expect(planAliasCommand(analyseQuery(noVerb), noVerb, catalog, index)).toBeNull();
    const noAlias = "show xyzzyq";
    expect(planAliasCommand(analyseQuery(noAlias), noAlias, catalog, index)).toBeNull();
  });
});

describe("assistant integration", () => {
  it("keeps laterality words out of the plain search terms (they are parsed as laterality)", async () => {
    const { extractTerms, gatherCandidates, handleChat } = await import("../assistant.js");
    expect(extractTerms("show the left femur")).toEqual(["femur"]);
    expect(extractTerms("right and both femurs")).toEqual(["femurs", "femur"]);
    const candidates = gatherCandidates("zeige die linke kniescheibe", catalog).map((item) => item.name);
    expect(candidates).toContain("Patella.l");
    expect(candidates).not.toContain("Patella.r");

    const outcome = await handleChat({ message: "show my left kneecap", history: [] }, catalog, async () =>
      JSON.stringify({ reply: "ok", commands: [] }),
    );
    expect(outcome.body.matchedRawNames).toEqual(["Patella.l"]);
  });
});
