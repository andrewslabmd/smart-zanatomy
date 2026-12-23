import { describe, expect, it } from "vitest";
import { planDeterministicCommand } from "./deterministicCommand.js";
import { Catalog, type CatalogItem } from "./glbCatalog.js";
import { analyseQuery } from "./queryAnalysis.js";

const NAMES = [
  "Superior temporal gyrus (Lateral part).l",
  "Superior temporal gyrus (Lateral part).r",
  "Middle temporal gyrus.l",
  "Middle temporal gyrus.r",
  "Inferior temporal gyrus.l",
  "Inferior temporal gyrus.r",
  "Caudate nucleus.l",
  "Caudate nucleus.r",
  "Lentiform nucleus.l",
  "Lentiform nucleus.r",
  "Femur.l",
  "Femur.r",
  "Tibia.l",
  "Tibia.r",
];
const catalog = new Catalog(NAMES.map((name, meshIndex): CatalogItem => ({ name, meshIndex, parentName: null })));

const types = (message: string) => planDeterministicCommand(analyseQuery(message), catalog)?.commands.map((command) => command.type);

describe("a list of brain structures is isolated, not merely faded behind skin and skull", () => {
  it.each([
    "show the superior temporal gyrus, middle and inferior on the right",
    "Zeige Gyrus temporalis superior, medius und inferior rechts",
    "show the caudate nucleus and the lentiform nucleus",
  ])("isolates %s", (message) => {
    const commands = types(message) ?? [];
    expect(commands).toContain("isolate");
    expect(commands).not.toContain("fade_others");
  });

  it("keeps fading around a list of structures that are not deep structures", () => {
    const commands = types("show the right femur and the right tibia") ?? [];
    expect(commands).toContain("fade_others");
    expect(commands).not.toContain("isolate");
  });
});
