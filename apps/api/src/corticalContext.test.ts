import { describe, expect, it } from "vitest";
import { defaultKnowledge, handleChat, type ClaudeRunner } from "./assistant.js";
import type { SceneCommand } from "./commands.js";
import { withCorticalContext } from "./deterministicCommand.js";
import { Catalog, type CatalogItem } from "./glbCatalog.js";

const NAMES = [
  "Opercular part of inferior frontal gyrus.l",
  "Opercular part of inferior frontal gyrus.r",
  "Triangular part of inferior frontal gyrus.l",
  "Triangular part of inferior frontal gyrus.r",
  "Inferior occipital gyrus and sulcus*.l",
  "Inferior occipital gyrus and sulcus*.r",
  "Superior temporal gyrus (Lateral part).r",
  "Middle temporal gyrus.r",
  "Inferior temporal gyrus.r",
  "Caudate nucleus.l",
  "White matter of telencephalon.l",
  "White matter of telencephalon.r",
  "Femur.l",
  "Femur.r",
];
const catalog = new Catalog(NAMES.map((name, meshIndex): CatalogItem => ({ name, meshIndex, parentName: null })));
const knowledge = defaultKnowledge();

const isolate = (...names: string[]): SceneCommand => ({ type: "isolate", names });

describe("withCorticalContext", () => {
  it("shows the hemisphere core of the side beside an isolated list of cortical structures", () => {
    const own = isolate("Opercular part of inferior frontal gyrus.l", "Inferior occipital gyrus and sulcus*.l");
    expect(withCorticalContext([own, { type: "set_view", preset: "left" }], catalog)).toEqual([
      own,
      { type: "show", names: ["White matter of telencephalon.l"] },
      { type: "set_view", preset: "left" },
    ]);
  });

  it("adds the core of each side a list covers", () => {
    const own = isolate(
      "Opercular part of inferior frontal gyrus.l",
      "Opercular part of inferior frontal gyrus.r",
      "Triangular part of inferior frontal gyrus.l",
      "Triangular part of inferior frontal gyrus.r",
    );
    expect(withCorticalContext([own], catalog)[1]).toEqual({
      type: "show",
      names: ["White matter of telencephalon.l", "White matter of telencephalon.r"],
    });
  });

  it.each<[string, SceneCommand[]]>([
    ["a single structure", [isolate("Opercular part of inferior frontal gyrus.l")]],
    ["a list that is not all cortex", [isolate("Opercular part of inferior frontal gyrus.l", "Caudate nucleus.l")]],
    ["a list that is not cerebral", [isolate("Femur.l", "Femur.r")]],
    [
      "a fade",
      [{ type: "fade_others", names: ["Opercular part of inferior frontal gyrus.l", "Triangular part of inferior frontal gyrus.l"] }],
    ],
  ])("leaves %s alone", (_label, commands) => {
    expect(withCorticalContext(commands, catalog)).toEqual(commands);
  });

  it("adds nothing when the catalog has no hemisphere core", () => {
    const bare = new Catalog(
      NAMES.filter((name) => !name.startsWith("White matter")).map((name, meshIndex): CatalogItem => ({ name, meshIndex, parentName: null })),
    );
    const own = [isolate("Opercular part of inferior frontal gyrus.l", "Triangular part of inferior frontal gyrus.l")];
    expect(withCorticalContext(own, bare)).toEqual(own);
  });

  it("never outweighs the structures asked for", () => {
    const own = isolate("Opercular part of inferior frontal gyrus.l", "Opercular part of inferior frontal gyrus.r");
    expect(withCorticalContext([own], catalog)).toEqual([own]);
  });
});

describe("handleChat keeps the shape of the brain around isolated cortex", () => {
  const silent: ClaudeRunner = () => Promise.resolve(JSON.stringify({ reply: "ok", commands: [] }));

  it.each([
    ["French", "montre les gyrus frontaux et occipitaux inférieurs du côté gauche"],
    ["English", "show the inferior frontal and inferior occipital gyri on the left"],
  ])("isolates the requested structures, frames them from their side and shows the hemisphere core (%s)", async (_language, message) => {
    const { body } = await handleChat({ message }, catalog, silent, knowledge);
    const commands = "commands" in body ? body.commands : [];
    expect(commands.map((command) => command.type)).toEqual(["isolate", "show", "set_view"]);
    const [first] = commands;
    expect(first?.type === "isolate" ? first.names.every((name) => name.endsWith(".l")) : false).toBe(true);
    const shown = commands.find((command) => command.type === "show");
    expect(shown && "names" in shown ? shown.names : []).toEqual(["White matter of telencephalon.l"]);
  });

  it("does not add the core to a model answer that is not an isolation of cortex", async () => {
    const runner: ClaudeRunner = () =>
      Promise.resolve(JSON.stringify({ reply: "ok", commands: [{ type: "focus", names: ["Femur.l", "Femur.r"] }] }));
    const { body } = await handleChat({ message: "show the femur" }, catalog, runner, knowledge);
    const commands = "commands" in body ? body.commands : [];
    expect(commands.some((command) => command.type === "show")).toBe(false);
  });
});
