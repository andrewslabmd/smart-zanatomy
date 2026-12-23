import { describe, expect, it } from "vitest";
import { handleChat, type ClaudeRunner, type Knowledge } from "./assistant.js";
import { planDeterministicCommand } from "./deterministicCommand.js";
import { Catalog, type CatalogItem } from "./glbCatalog.js";
import { loadAliasIndex } from "./knowledge/aliasIndex.js";
import { EMPTY_GROUP_DATA, GroupIndex } from "./knowledge/groupIndex.js";
import { analyseQuery, wordVariants } from "./queryAnalysis.js";

const NAMES = [
  "Superior temporal gyrus (Lateral part).l",
  "Superior temporal gyrus (Lateral part).r",
  "Middle temporal gyrus.l",
  "Middle temporal gyrus.r",
  "Inferior temporal gyrus.l",
  "Inferior temporal gyrus.r",
  "Superior frontal gyrus.l",
  "Superior frontal gyrus.r",
  "Middle frontal gyrus.l",
  "Middle frontal gyrus.r",
  "Inferior frontal gyrus.l",
  "Inferior frontal gyrus.r",
  "Femur.l",
  "Femur.r",
];
const catalog = new Catalog(NAMES.map((name, meshIndex): CatalogItem => ({ name, meshIndex, parentName: null })));
const knowledge: Knowledge = {
  aliases: loadAliasIndex(),
  groups: new GroupIndex(EMPTY_GROUP_DATA, []),
};

const planned = (message: string) =>
  [...new Set(planDeterministicCommand(analyseQuery(message), catalog)?.commands.flatMap((c) => ("names" in c ? c.names : [])))].sort();

const sideNames = (kind: "Superior" | "Middle" | "Inferior", lobe: "temporal" | "frontal", side: "l" | "r") =>
  NAMES.filter((name) => name.startsWith(`${kind} ${lobe} gyrus`) && name.endsWith(`.${side}`));

describe("the head named once heads every later qualifier-only member of the list", () => {
  it("gives each qualifier clause the head concepts of the clause before it", () => {
    const { phrases } = analyseQuery("show the superior temporal gyrus, middle and inferior");
    expect(phrases).toHaveLength(3);
    for (const phrase of phrases) {
      expect(phrase.concepts.some((concept) => concept.includes("gyrus"))).toBe(true);
      expect(phrase.concepts.some((concept) => concept.includes("temporal"))).toBe(true);
    }
    expect(phrases.map((phrase) => phrase.concepts.some((concept) => concept.includes("middle")))).toEqual([false, true, false]);
  });

  it.each([
    ["German, Latin qualifiers", "Zeige Gyrus temporalis superior, medius und inferior rechts"],
    ["Spanish", "muestra la circunvolución temporal superior, media y inferior derecha"],
    ["English", "show the superior temporal gyrus, middle and inferior on the right"],
    ["French", "montre le gyrus temporal supérieur, moyen et inférieur droit"],
  ])("returns the three right gyri (%s)", (_language, message) => {
    expect(planned(message)).toEqual(
      ["Superior", "Middle", "Inferior"].flatMap((kind) => sideNames(kind as "Superior", "temporal", "r")).sort(),
    );
  });

  it("does not return the other side or another lobe", () => {
    const names = planned("Zeige Gyrus temporalis superior, medius und inferior rechts");
    expect(names.every((name) => name.endsWith(".r") && name.includes("temporal"))).toBe(true);
  });

  it("works the same for another lobe and for the left side", () => {
    expect(planned("Zeige Gyrus frontalis superior, medius und inferior links")).toEqual(
      ["Superior", "Middle", "Inferior"].flatMap((kind) => sideNames(kind as "Superior", "frontal", "l")).sort(),
    );
  });

  it("returns both sides when the request names none", () => {
    expect(planned("Zeige Gyrus temporalis superior, medius und inferior")).toHaveLength(6);
  });

  it("reads the Latin and foreign words for middle as the raw name's English word", () => {
    for (const word of ["medius", "media", "moyen", "mediano", "mittel"]) {
      const [phrase] = analyseQuery(`show ${word} temporal gyrus`).phrases;
      expect(phrase?.concepts.some((concept) => concept.includes("middle"))).toBe(true);
    }
    expect(wordVariants("medius")).toContain("medius");
  });

  it("keeps a clause with a verb of its own as a request of its own", () => {
    const { phrases } = analyseQuery("show the superior temporal gyrus and hide inferior");
    const last = phrases.at(-1);
    expect(last?.intent).toBe("hide");
    expect(last?.concepts.some((concept) => concept.includes("gyrus"))).toBe(false);
  });

  it("does not share a head with a clause that already has one", () => {
    const { phrases } = analyseQuery("show the superior temporal gyrus, femur");
    expect(phrases[1]?.concepts.some((concept) => concept.includes("gyrus"))).toBe(false);
  });
});

describe("handleChat falls back to the full list when the model emits nothing", () => {
  it("returns exact raw names for every member of the list", async () => {
    const empty: ClaudeRunner = async () => JSON.stringify({ reply: "ok", commands: [] });
    const outcome = await handleChat(
      { message: "Zeige die Gyri: Gyrus temporalis superior, medius und inferior rechts" },
      catalog,
      empty,
      knowledge,
    );
    expect(outcome.status).toBe(200);
    expect([...outcome.body.matchedRawNames].sort()).toEqual(
      ["Superior", "Middle", "Inferior"].flatMap((kind) => sideNames(kind as "Superior", "temporal", "r")).sort(),
    );
    for (const name of outcome.body.matchedRawNames) expect(catalog.names.has(name)).toBe(true);
  });
});
