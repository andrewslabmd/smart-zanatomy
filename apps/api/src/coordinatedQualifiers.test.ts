import { describe, expect, it } from "vitest";
import { planDeterministicCommand } from "./deterministicCommand.js";
import { Catalog, type CatalogItem } from "./glbCatalog.js";
import { analyseQuery } from "./queryAnalysis.js";

const NAMES = [
  "Anterior chamber of eyeball.l",
  "Anterior chamber of eyeball.r",
  "Anterior segment of eyeball.l",
  "Anterior segment of eyeball.r",
  "Posterior segment of eyeball.l",
  "Posterior segment of eyeball.r",
  "Lens.l",
  "Lens.r",
  "Anterior commissure",
  "Posterior commissure",
  "Superior vena cava",
  "Inferior vena cava (abdominal part)",
  "Anterior tibial artery.l",
  "Anterior tibial artery.r",
  "Posterior tibial artery.l",
  "Posterior tibial artery.r",
  "Femur.l",
  "Femur.r",
];

const catalog = new Catalog(NAMES.map((name, meshIndex): CatalogItem => ({ name, meshIndex, parentName: null })));

const plan = (message: string) => planDeterministicCommand(analyseQuery(message), catalog);
const concepts = (message: string) => analyseQuery(message).phrases.map((phrase) => phrase.concepts.map((concept) => concept[0]));

describe("coordinated qualifiers share the head of the last one", () => {
  it.each([
    ["isolate the anterior and posterior segments of the eyeball", ["Anterior segment of eyeball.l", "Anterior segment of eyeball.r", "Posterior segment of eyeball.l", "Posterior segment of eyeball.r"]],
    ["show the anterior and posterior tibial artery", ["Anterior tibial artery.l", "Anterior tibial artery.r", "Posterior tibial artery.l", "Posterior tibial artery.r"]],
    ["hide the superior and inferior vena cava", ["Superior vena cava", "Inferior vena cava (abdominal part)"]],
  ])("each qualifier gets the whole structure: %s", (message, names) => {
    const names_ = plan(message)?.commands.flatMap((command) => ("names" in command ? command.names : []));
    expect([...new Set(names_)].sort()).toEqual([...names].sort());
  });

  it("copies the head to the qualifier-only clause", () => {
    expect(concepts("isolate the anterior and posterior segments of the eyeball")).toEqual([
      ["anterior", "segments", "eyeball"],
      ["posterior", "segments", "eyeball"],
    ]);
  });

  it("shares the head through a whole list of qualifiers", () => {
    expect(concepts("show the anterior, posterior and superior tibial artery")).toEqual([
      ["anterior", "tibial", "artery"],
      ["posterior", "tibial", "artery"],
      ["superior", "tibial", "artery"],
    ]);
  });

  it("keeps the side of the request on every distributed phrase", () => {
    const left = analyseQuery("isolate the anterior and posterior segments of the eyeball on the left side");
    expect(left.phrases.map((phrase) => phrase.side)).toEqual(["l", "l"]);
    expect(plan("isolate the anterior and posterior segments of the eyeball on the left side")?.command).toEqual({
      type: "isolate",
      names: ["Anterior segment of eyeball.l", "Posterior segment of eyeball.l"],
    });
    const both = analyseQuery("show the anterior and posterior segments of the eyeball on both sides, fading everything else");
    expect(both.phrases.slice(0, 2).map((phrase) => phrase.side)).toEqual([null, null]);
  });

  it("does not select unrelated structures that merely start with the qualifier", () => {
    const names = plan("isolate the anterior and posterior segments of the eyeball on the left side")?.commands.flatMap((command) =>
      "names" in command ? command.names : [],
    );
    expect(names).not.toContain("Anterior commissure");
    expect(names).not.toContain("Lens.l");
  });

  it("leaves a qualifier that is not followed by a parallel qualified structure alone", () => {
    expect(concepts("show the anterior and the femur")).toEqual([["anterior"], ["femur"]]);
    expect(concepts("show the femur and posterior")).toEqual([["femur"], ["posterior"]]);
  });
});
