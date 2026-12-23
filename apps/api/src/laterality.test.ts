import { describe, expect, it } from "vitest";
import { gatherCandidates, handleChat, type ClaudeRunner } from "./assistant.js";
import { planDeterministicCommand } from "./deterministicCommand.js";
import { Catalog, type CatalogItem } from "./glbCatalog.js";
import { analyseQuery, normalizeText } from "./queryAnalysis.js";

const NAMES = [
  "Auditory tube",
  "Auditory tube.l",
  "Auditory tube.r",
  "Cartilage of auditory tube.l",
  "Cartilage of auditory tube.r",
  "Uterine tube.l",
  "Uterine tube.r",
  "Rib I.l",
  "Rib I.r",
  "Costal cartilage.l",
  "Costal cartilage.r",
  "Femur.l",
  "Femur.r",
  "Lens.l",
  "Lens.r",
];
const catalog = new Catalog(NAMES.map((name, meshIndex): CatalogItem => ({ name, meshIndex, parentName: null })));

function planned(message: string): string[] {
  const result = planDeterministicCommand(analyseQuery(message), catalog);
  return [...new Set(result?.commands.flatMap((command) => ("names" in command ? command.names : [])))].sort();
}

describe("the word for a side is not a structure", () => {
  it.each([
    "des deux côtés",
    "de chaque côté",
    "sur les deux côtés",
    "aux deux côtés",
    "DES DEUX CÔTÉS",
    "from both sides",
    "en ambos lados",
    "auf beiden seiten",
    "da entrambi i lati",
  ])("reads %s as a both-sides request without any concept of its own", (words) => {
    const analysis = analyseQuery(`isola ${words} le lens`);
    const phrase = analysis.phrases.find((candidate) => candidate.concepts.length > 0);
    expect(phrase?.side).toBeNull();
    expect(phrase?.concepts).toHaveLength(1);
  });

  it("tells the French word for a side from the word for a rib by its accents", () => {
    expect(normalizeText("des deux côtés")).toContain("sides");
    expect(normalizeText("le côté gauche")).toContain("side");
    expect(normalizeText("la côte gauche")).toContain("cote");
    expect(normalizeText("la côte gauche")).not.toContain("side");
    expect(normalizeText("les côtes")).toContain("cotes");
    expect(normalizeText("accoté")).toBe("accote");
  });

  it("keeps resolving the French rib", () => {
    expect(planned("montre la côte gauche")).toEqual(["Rib I.l"]);
  });

  it("a side noun after a laterality word still gives that one side", () => {
    expect(planned("isole le fémur du côté gauche")).toEqual(["Femur.l"]);
    expect(planned("isola il femore dal lato destro")).toEqual(["Femur.r"]);
  });
});

describe("both sides of a structure named by a synonym or an eponym", () => {
  it.each([
    "isole les trompes auditives des deux côtés",
    "isole les trompes d'Eustache des deux côtés",
    "isola le tube eustachien de chaque côté",
    "aisla ambas trompas de Eustaquio",
    "isola entrambe le tube di Eustachio",
    "isoliere beide eustachische röhren",
    "isolate both eustachian tubes",
    "isolate the pharyngotympanic tube on both sides",
    "isola la tuba uditiva da entrambi i lati",
  ])("resolves %s to every raw name of the pair", (message) => {
    const names = planned(message);
    expect(names).toContain("Auditory tube.l");
    expect(names).toContain("Auditory tube.r");
    expect(names).not.toContain("Cartilage of auditory tube.l");
    for (const name of names) expect(catalog.names.has(name)).toBe(true);
  });

  it("keeps a single side when one is named", () => {
    expect(planned("isole la trompe d'Eustache gauche")).toContain("Auditory tube.l");
    expect(planned("isole la trompe d'Eustache gauche")).not.toContain("Auditory tube.r");
    expect(planned("aisla la trompa de Eustaquio derecha")).not.toContain("Auditory tube.l");
  });

  it("names the other tube of the body with its own eponym", () => {
    expect(planned("montre les trompes de Fallope des deux côtés")).toEqual(["Uterine tube.l", "Uterine tube.r"]);
    expect(planned("zeige die eileiter beidseitig")).toEqual(["Uterine tube.l", "Uterine tube.r"]);
  });

  it("does not turn a tube into the other structures of the catalog", () => {
    const names = planned("isole les trompes d'Eustache des deux côtés");
    expect(names.some((name) => name.startsWith("Rib") || name.startsWith("Costal"))).toBe(false);
  });
});

describe("the assistant keeps both sides", () => {
  const message = "isole les trompes d'Eustache des deux côtés";

  it("offers both sides as prompt candidates", () => {
    const names = gatherCandidates(message, catalog).map((item) => item.name);
    expect(names).toContain("Auditory tube.l");
    expect(names).toContain("Auditory tube.r");
  });

  it("builds both sides from the catalog when the model emits nothing", async () => {
    const empty: ClaudeRunner = () => Promise.resolve(JSON.stringify({ reply: "none", commands: [] }));
    const outcome = await handleChat({ message }, catalog, empty);
    expect(outcome.body.commands[0]?.type).toBe("isolate");
    expect(outcome.body.matchedRawNames).toEqual(expect.arrayContaining(["Auditory tube.l", "Auditory tube.r"]));
    for (const name of outcome.body.matchedRawNames) expect(catalog.names.has(name)).toBe(true);
  });
});
