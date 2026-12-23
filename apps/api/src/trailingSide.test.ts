import { describe, expect, it } from "vitest";
import { gatherCandidates } from "./assistant.js";
import type { SceneCommand } from "./commands.js";
import { planDeterministicCommand, solidifyFocus } from "./deterministicCommand.js";
import { EMPTY_GROUP_RESOLUTION } from "./knowledge/groupResolver.js";
import { Catalog, type CatalogItem } from "./glbCatalog.js";
import { analyseQuery } from "./queryAnalysis.js";

const NAMES = [
  "Optic nerve (II).l",
  "Optic nerve (II).r",
  "Femur.l",
  "Femur.r",
  "Tibia.l",
  "Tibia.r",
  "Heart.t",
  "Liver.s",
];

const catalog = new Catalog(NAMES.map((name, meshIndex): CatalogItem => ({ name, meshIndex, parentName: null })));

function plan(message: string) {
  return planDeterministicCommand(analyseQuery(message), catalog);
}

const sides = (message: string) => analyseQuery(message).phrases.map((phrase) => phrase.side);

describe("a side said after the structure, on its own (\"X left and the right\")", () => {
  it.each([
    "Muestra el nervio óptico izquierdo y el derecho",
    "Muestra el nervio óptico derecho y el izquierdo",
    "show the left optic nerve and the right",
    "show the optic nerve, left and right",
    "show the optic nerve left and right",
    "montre le nerf optique gauche et le droit",
    "mostra o nervo óptico esquerdo e o direito",
  ])("returns both sides of the structure: %s", (message) => {
    expect(plan(message)?.command).toEqual({ type: "focus", names: ["Optic nerve (II).l", "Optic nerve (II).r"] });
  });

  it("is one phrase without a side filter", () => {
    expect(sides("Muestra el nervio óptico izquierdo y el derecho")).toEqual([null]);
    expect(sides("show the femur, left and right")).toEqual([null]);
  });

  it("works for every paired structure and keeps the verb", () => {
    expect(plan("isolate the left femur and the right")?.command).toEqual({ type: "isolate", names: ["Femur.l", "Femur.r"] });
    expect(plan("oculta la tibia izquierda y la derecha")?.command).toEqual({ type: "hide", names: ["Tibia.l", "Tibia.r"] });
  });

  it("applies to the structure before it even when another structure follows", () => {
    expect(sides("show the left femur and the right, and the heart")).toEqual([null, null]);
    expect(plan("show the left femur and the right, and the heart")?.command).toEqual({
      type: "focus",
      names: ["Femur.l", "Femur.r", "Heart.t"],
    });
  });

  it("offers both raw names as prompt candidates", () => {
    const names = gatherCandidates("Muestra el nervio óptico izquierdo y el derecho", catalog).map((item) => item.name);
    expect(names).toEqual(expect.arrayContaining(["Optic nerve (II).l", "Optic nerve (II).r"]));
    for (const name of names) expect(catalog.names.has(name)).toBe(true);
  });
});

describe("a paired structure shown on both sides is isolated, not left behind faded layers", () => {
  const both = ["Optic nerve (II).l", "Optic nerve (II).r"];

  it("isolates then frames both sides", () => {
    expect(plan("Muestra el nervio óptico izquierdo y el derecho")?.commands).toEqual([
      { type: "isolate", names: both },
      { type: "focus", names: both },
    ]);
    expect(plan("show both femurs")?.commands).toEqual([
      { type: "isolate", names: ["Femur.l", "Femur.r"] },
      { type: "focus", names: ["Femur.l", "Femur.r"] },
    ]);
  });

  it("keeps fading the surroundings of a single side", () => {
    expect(plan("show the left optic nerve")?.commands).toEqual([
      { type: "fade_others", names: ["Optic nerve (II).l"] },
      { type: "focus", names: ["Optic nerve (II).l"] },
    ]);
  });

  it("does not isolate when another structure shares the verb run", () => {
    const commands = plan("show the left femur and the right, and the heart")?.commands;
    expect(commands?.map((command) => command.type)).toEqual(["fade_others", "focus"]);
  });

  it("turns the model's fade_others + focus on both sides into an isolate", () => {
    const analysis = analyseQuery("Muestra el nervio óptico izquierdo y el derecho");
    const model = [
      { type: "fade_others", names: both },
      { type: "focus", names: both },
    ] as const;
    expect(solidifyFocus(model, analysis, EMPTY_GROUP_RESOLUTION, catalog)).toEqual([{ type: "isolate", names: both }]);
    expect(solidifyFocus(model, analysis, EMPTY_GROUP_RESOLUTION)).toEqual(model);
  });

  it("leaves a single-side model answer alone", () => {
    const analysis = analyseQuery("show the left optic nerve");
    const model: SceneCommand[] = [
      { type: "fade_others", names: ["Optic nerve (II).l"] },
      { type: "focus", names: ["Optic nerve (II).l"] },
    ];
    expect(solidifyFocus(model, analysis, EMPTY_GROUP_RESOLUTION, catalog)).toEqual(model);
  });
});

describe("sides that still belong to the next structure", () => {
  it("keeps 'left and right X' as both sides of X", () => {
    expect(sides("show the left and right femur")).toEqual([null]);
    expect(sides("show the heart, left and right femur")).toEqual([null, null]);
  });

  it("keeps a single side on its own structure", () => {
    expect(sides("show the left femur")).toEqual(["l"]);
    expect(sides("show the left femur and the right tibia")).toEqual(["l", "r"]);
    expect(sides("show the left femur and the heart")).toEqual(["l", null]);
  });

  it("does not widen the structure when the clause brings its own verb", () => {
    const phrases = analyseQuery("hide the left femur and show the right").phrases;
    expect(phrases.map((phrase) => phrase.side)).toEqual(["l"]);
  });
});
