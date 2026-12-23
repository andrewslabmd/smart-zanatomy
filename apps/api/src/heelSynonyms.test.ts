import { describe, expect, it } from "vitest";
import { gatherCandidates, handleChat } from "./assistant.js";
import { Catalog, type CatalogItem } from "./glbCatalog.js";
import { loadAliasIndex } from "./knowledge/aliasIndex.js";
import { resolveAliasItems } from "./knowledge/aliasResolver.js";

const NAMES = ["Calcaneus.l", "Calcaneus.r", "Talus.l", "Talus.r", "Femur.l", "Femur.r"];
const catalog = new Catalog(NAMES.map((name, meshIndex): CatalogItem => ({ name, meshIndex, parentName: null })));
const index = loadAliasIndex();

function aliasNames(request: string): string[] {
  return resolveAliasItems(request, catalog, index)
    .items.map((item) => item.name)
    .sort();
}

describe("a lay word for a bone is never misread as a similar-looking bone", () => {
  it.each([
    ["talon", "left", "Calcaneus.l"],
    ["talón", "right", "Calcaneus.r"],
    ["tallone", "left", "Calcaneus.l"],
    ["calcanhar", "right", "Calcaneus.r"],
    ["heel", "left", "Calcaneus.l"],
    ["heel bone", "right", "Calcaneus.r"],
    ["hueso del talón", "left", "Calcaneus.l"],
  ] as const)("reads %s (%s) as the calcaneus", (word, side, expected) => {
    expect(aliasNames(`${side === "left" ? "izquierdo" : "derecho"} ${word}`)).toEqual([expected]);
  });

  it("keeps the ankle bone as the talus", () => {
    expect(aliasNames("ankle bone")).toEqual(["Talus.l", "Talus.r"]);
    expect(aliasNames("astragalo izquierdo")).toEqual(["Talus.l"]);
  });

  it.each([
    ["show the bone of the heel on the right side", ["Calcaneus.r"]],
    ["muestra el hueso del talon derecho", ["Calcaneus.r"]],
    ["montre le talon gauche", ["Calcaneus.l"]],
    ["zeige das linke Fersenbein", ["Calcaneus.l"]],
    ["mostra l'osso del tallone sinistro", ["Calcaneus.l"]],
    ["isolate the left heel bone", ["Calcaneus.l"]],
    ["show the left ankle bone", ["Talus.l"]],
    ["show the left talus bone", ["Talus.l"]],
  ])("plans %s on the exact raw names", async (message, expected) => {
    const outcome = await handleChat({ message, history: [] }, catalog, async () => JSON.stringify({ reply: "ok", commands: [] }));
    expect(outcome.body.matchedRawNames).toEqual(expected);
  });

  it.each([
    ["montre le talon", ["Calcaneus.l", "Calcaneus.r"]],
    ["montre moi le talon gauche", ["Calcaneus.l"]],
    ["muestra el talon izquierdo", ["Calcaneus.l"]],
    ["mostra il tallone destro", ["Calcaneus.r"]],
    ["show the left talon", ["Calcaneus.l"]],
    ["show the left ankle bone", ["Talus.l"]],
    ["show the right talus", ["Talus.r"]],
    ["show the left femurr", ["Femur.l"]],
  ])("a bare lay word is not respelled as a raw structure: %s", async (message, expected) => {
    const outcome = await handleChat({ message, history: [] }, catalog, async () => JSON.stringify({ reply: "ok", commands: [] }));
    expect(outcome.body.matchedRawNames).toEqual(expected);
  });

  it("selects the calcaneus of the named side through the whole assistant", async () => {
    const outcome = await handleChat({ message: "Muestra el hueso del talón del lado izquierdo", history: [] }, catalog, async () =>
      JSON.stringify({ reply: "ok", commands: [] }),
    );
    expect(outcome.body.matchedRawNames).toEqual(["Calcaneus.l"]);
    expect(gatherCandidates("hueso del talón izquierdo", catalog).map((item) => item.name)).toContain("Calcaneus.l");
  });
});
