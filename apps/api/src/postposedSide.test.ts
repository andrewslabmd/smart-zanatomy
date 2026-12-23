import { describe, expect, it } from "vitest";
import { gatherCandidates, handleChat } from "./assistant.js";
import { planDeterministicCommand } from "./deterministicCommand.js";
import { Catalog, type CatalogItem } from "./glbCatalog.js";
import { analyseQuery, wordVariants } from "./queryAnalysis.js";

const NAMES = [
  "Sphenomandibular ligament.l",
  "Sphenomandibular ligament.r",
  "Arcuate popliteal ligament.l",
  "Arcuate popliteal ligament.r",
  "Femur.l",
  "Femur.r",
  "Tibia.l",
  "Tibia.r",
  "Heart.t",
];

const catalog = new Catalog(NAMES.map((name, meshIndex): CatalogItem => ({ name, meshIndex, parentName: null })));
const sides = (message: string) => analyseQuery(message).phrases.map((phrase) => phrase.side);

function plannedNames(message: string): string[] {
  const command = planDeterministicCommand(analyseQuery(message), catalog)?.command;
  return command && "names" in command ? command.names : [];
}

describe("a side said after the last structure of a list applies to the whole list", () => {
  it.each([
    ["Zeige das Femur und die Tibia rechts", "r"],
    ["muestra el fémur y la tibia derecha", "r"],
    ["montre le fémur et le tibia gauche", "l"],
    ["mostra o fêmur e a tíbia esquerda", "l"],
    ["show the femur and the tibia right", "r"],
    ["show the femur, the heart and the tibia left", "l"],
  ])("gives every structure the side: %s", (message, side) => {
    expect(sides(message).every((value) => value === side)).toBe(true);
    expect(sides(message).length).toBeGreaterThan(1);
  });

  it("returns only names of the requested side for every structure of the list", () => {
    expect(plannedNames("Zeige das Femur und die Tibia rechts")).toEqual(["Femur.r", "Tibia.r"]);
    expect(plannedNames("show the femur and the tibia left")).toEqual(["Femur.l", "Tibia.l"]);
  });

  it("covers multi-word structures such as ligaments", () => {
    const names = plannedNames("show the sphenomandibular ligament and the arcuate popliteal ligament right");
    expect(names).toEqual(["Sphenomandibular ligament.r", "Arcuate popliteal ligament.r"]);
  });

  it("offers no opposite-side candidate", () => {
    const candidates = gatherCandidates("show the sphenomandibular ligament and the arcuate popliteal ligament right", catalog);
    expect(candidates.map((item) => item.name).filter((name) => name.endsWith(".l"))).toEqual([]);
    for (const item of candidates) expect(catalog.names.has(item.name)).toBe(true);
  });
});

describe("a one-sided list of deep joint structures is isolated and framed from its side", () => {
  const empty = () => Promise.resolve(JSON.stringify({ reply: "No match.", commands: [] }));
  const fadedModel = () =>
    Promise.resolve(
      JSON.stringify({
        reply: "ok",
        commands: [
          { type: "fade_others", names: ["Sphenomandibular ligament.r", "Arcuate popliteal ligament.r"] },
          { type: "focus", names: ["Sphenomandibular ligament.r", "Arcuate popliteal ligament.r"] },
        ],
      }),
    );
  const wanted = ["Sphenomandibular ligament.r", "Arcuate popliteal ligament.r"];

  it.each([
    "show the sphenomandibular ligament and the arcuate popliteal ligament right",
    "show the sphenomandibular ligament and the arcuate popliteal ligament on the right side",
  ])("isolates the list on the fallback path: %s", async (message) => {
    const { body } = await handleChat({ message }, catalog, empty);
    expect(body.commands).toEqual([
      { type: "isolate", names: wanted },
      { type: "set_view", preset: "right" },
    ]);
  });

  it.each([
    "Zeige das Ligamentum sphenomandibulare und das Ligamentum arcuatum popliteum rechts",
    "muestra el ligamento esfenomandibular y el ligamento popliteo arqueado derecho",
  ])("reads Latin adjective endings against the English raw names: %s", async (message) => {
    const { body } = await handleChat({ message }, catalog, empty);
    const names = body.commands.flatMap((command) => ("names" in command ? command.names : []));
    expect(names.every((name) => name.endsWith(".r") && catalog.names.has(name))).toBe(true);
    expect(names).toContain("Sphenomandibular ligament.r");
    expect(body.commands.at(-1)).toEqual({ type: "set_view", preset: "right" });
  });

  it("maps Latin neuter, masculine and feminine adjective endings to the English ones", () => {
    expect(wordVariants("arcuatum")).toContain("arcuate");
    expect(wordVariants("arcuatus")).toContain("arcuate");
    expect(wordVariants("popliteum")).toContain("popliteal");
    expect(wordVariants("opticum")).toContain("optic");
  });

  it("turns a faded list from the model into an isolated one", async () => {
    const { body } = await handleChat(
      { message: "show the sphenomandibular ligament and the arcuate popliteal ligament right" },
      catalog,
      fadedModel,
    );
    expect(body.commands.map((command) => command.type)).toEqual(["isolate", "set_view"]);
    expect(body.matchedRawNames.every((name) => name.endsWith(".r"))).toBe(true);
  });

  it.each([
    ["Femur.r", "Tibia.r"],
  ])("keeps fading the surroundings of a list of bones", async (...bones) => {
    const { body } = await handleChat({ message: "show the femur and the tibia right" }, catalog, empty);
    expect(body.commands[0]).toEqual({ type: "fade_others", names: bones });
  });
});

describe("sides that stay with their own structure", () => {
  it("keeps a side said before the structure on that structure alone", () => {
    expect(sides("show the femur and the right tibia")).toEqual([null, "r"]);
    expect(sides("show the left femur and the tibia")).toEqual(["l", null]);
  });

  it("keeps a side that already belongs to an earlier structure", () => {
    expect(sides("show the left femur and the tibia right")).toEqual(["l", "r"]);
  });

  it("does not move a side backwards over a clause with its own verb", () => {
    expect(sides("hide the femur and show the tibia right")).toEqual([null, "r"]);
  });

  it("leaves structures that follow the sided one alone", () => {
    expect(sides("show the tibia right and the femur")).toEqual(["r", null]);
  });

  it("keeps a plain side on a single structure", () => {
    expect(sides("show the tibia right")).toEqual(["r"]);
  });
});
