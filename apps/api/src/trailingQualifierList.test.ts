import { describe, expect, it } from "vitest";
import { planDeterministicCommand } from "./deterministicCommand.js";
import { Catalog, type CatalogItem } from "./glbCatalog.js";
import { analyseQuery, wordVariants } from "./queryAnalysis.js";

const NAMES = [
  "Precentral gyrus.l",
  "Precentral gyrus.r",
  "Middle frontal gyrus.l",
  "Middle frontal gyrus.r",
  "Superior frontal gyrus.l",
  "Superior frontal gyrus.r",
  "Opercular part of inferior frontal gyrus.l",
  "Opercular part of inferior frontal gyrus.r",
  "Triangular part of inferior frontal gyrus.l",
  "Triangular part of inferior frontal gyrus.r",
  "Inferior occipital gyrus.l",
  "Inferior occipital gyrus.r",
  "Superior occipital gyrus.l",
  "Superior occipital gyrus.r",
  "Inferior parietal gyrus.l",
  "Inferior parietal gyrus.r",
  "Superior parietal gyrus.l",
  "Superior parietal gyrus.r",
  "Femur.l",
  "Femur.r",
];
const catalog = new Catalog(NAMES.map((name, meshIndex): CatalogItem => ({ name, meshIndex, parentName: null })));

const planned = (message: string) =>
  [...new Set(planDeterministicCommand(analyseQuery(message), catalog)?.commands.flatMap((c) => ("names" in c ? c.names : [])))].sort();

const concepts = (message: string) => analyseQuery(message).phrases.map((phrase) => phrase.concepts.map((concept) => concept[0]));

describe("a trailing qualifier closing a list of modifiers qualifies every member of the list", () => {
  it("gives every member the head noun and the qualifier", () => {
    expect(concepts("montre les gyrus frontaux et occipitaux inférieurs")).toEqual([
      ["gyrus", "frontaux", "inferieurs"],
      ["gyrus", "occipitaux", "inferieurs"],
    ]);
  });

  it("shares through a whole list of modifiers", () => {
    expect(concepts("montre les gyrus frontaux, pariétaux et occipitaux inférieurs")).toEqual([
      ["gyrus", "frontaux", "inferieurs"],
      ["gyrus", "parietaux", "inferieurs"],
      ["gyrus", "occipitaux", "inferieurs"],
    ]);
  });

  it("keeps the side of the request on every member", () => {
    const { phrases } = analyseQuery("montre les gyrus frontaux et occipitaux inférieurs du côté gauche");
    expect(phrases.map((phrase) => phrase.side)).toEqual(["l", "l"]);
  });

  it.each([
    ["French", "montre les gyrus frontaux et occipitaux inférieurs du côté gauche"],
    ["Spanish", "muestra los giros frontal y occipital inferior izquierdo"],
    ["German", "Zeige Gyrus frontalis und occipitalis inferior links"],
    ["Italian", "mostra il giro frontale e occipitale inferiore sinistro"],
  ])("selects only the inferior gyri of both lobes, on the left (%s)", (_language, message) => {
    const names = planned(message);
    expect(names).toEqual(
      [
        "Inferior occipital gyrus.l",
        "Opercular part of inferior frontal gyrus.l",
        "Triangular part of inferior frontal gyrus.l",
      ].sort(),
    );
  });

  it("does not offer the other gyri of the lobes", () => {
    const names = planned("montre les gyrus frontaux et occipitaux inférieurs du côté gauche");
    for (const other of ["Precentral gyrus.l", "Middle frontal gyrus.l", "Superior frontal gyrus.l", "Superior occipital gyrus.l"]) {
      expect(names).not.toContain(other);
    }
    expect(names.every((name) => name.endsWith(".l"))).toBe(true);
  });

  it("works the same for other lobes, other qualifiers and both sides", () => {
    expect(planned("show the gyrus parietal and occipital superior")).toEqual([
      "Superior occipital gyrus.l",
      "Superior occipital gyrus.r",
      "Superior parietal gyrus.l",
      "Superior parietal gyrus.r",
    ]);
  });
});

describe("a trailing qualifier is shared only when the reading is a list of modifiers of one head noun", () => {
  it("leaves a leading qualifier alone", () => {
    expect(concepts("show the frontal gyrus and the long head")).toEqual([["frontal", "gyrus"], ["long", "head"]]);
  });

  it("leaves a list without a head noun alone", () => {
    expect(concepts("show the femur and the tibia posterior")).toEqual([["femur"], ["tibia", "posterior"]]);
  });

  it("does not share across a clause with a verb of its own", () => {
    expect(concepts("show the frontal gyrus and hide the occipital inferior")).toEqual([["frontal", "gyrus"], ["occipital", "inferior"]]);
  });

  it("leaves a head noun followed by qualifiers in one clause alone", () => {
    expect(concepts("show the occipital gyrus inferior")).toEqual([["occipital", "gyrus", "inferior"]]);
  });
});

describe("French plural adjectives in -aux read as the English -al adjective", () => {
  it.each([
    ["occipitaux", "occipital"],
    ["pariétaux", "parietal"],
    ["temporaux", "temporal"],
  ])("%s -> %s", (word, english) => {
    expect(wordVariants(word.normalize("NFD").replace(/\p{M}/gu, ""))).toContain(english);
  });
});
