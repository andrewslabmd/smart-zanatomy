import { describe, expect, it } from "vitest";
import { groundedNames, planDeterministicCommand, solidifyFocus } from "./deterministicCommand.js";
import { EMPTY_GROUP_RESOLUTION } from "./knowledge/groupResolver.js";
import { Catalog, type CatalogItem } from "./glbCatalog.js";
import { analyseQuery } from "./queryAnalysis.js";

const RAW = [
  "Left brachiocephalic vein",
  "Right brachiocephalic vein",
  "Left common carotid artery",
  "Right common carotid artery",
  "Internal carotid artery.l",
  "Internal carotid artery.r",
  "External carotid artery.l",
  "External carotid artery.r",
  "Facial artery.l",
  "Facial artery.r",
  "Maxillary artery.l",
  "Maxillary artery.r",
  "Anterior communicating artery",
  "Posterior communicating artery.l",
  "Posterior communicating artery.r",
  "Great saphenous vein.l",
  "Great saphenous vein.r",
  "Small saphenous vein.l",
  "Small saphenous vein.r",
  "Left subclavian artery",
  "Right subclavian artery",
];

const catalog = new Catalog(RAW.map((name, meshIndex): CatalogItem => ({ name, meshIndex, parentName: null })));

function planned(message: string): string[] {
  const plan = planDeterministicCommand(analyseQuery(message), catalog);
  const last = plan?.commands[plan.commands.length - 1] as { names: string[] } | undefined;
  return [...(last?.names ?? [])].sort();
}

describe("Latin and foreign qualifiers of vessels", () => {
  it.each([
    ["show the left brachiocephalic vein and the left common carotid artery", ["Left brachiocephalic vein", "Left common carotid artery"]],
    ["Zeige die Vena brachiocephalica sinistra und die Arteria carotis communis sinistra", ["Left brachiocephalic vein", "Left common carotid artery"]],
    ["Zeige die Arteria carotis communis dextra", ["Right common carotid artery"]],
    ["montre l'artère carotide commune gauche", ["Left common carotid artery"]],
    ["muestra la arteria carótida común derecha", ["Right common carotid artery"]],
    ["mostra l'arteria carotide comune sinistra", ["Left common carotid artery"]],
    ["zeige arteria carotis externa sinistra", ["External carotid artery.l"]],
    ["zeige arteria carotis interna dextra", ["Internal carotid artery.r"]],
    ["zeige vena saphena magna sinistra", ["Great saphenous vein.l"]],
    ["zeige vena saphena parva dextra", ["Small saphenous vein.r"]],
  ])("selects only the structures asked for: %s", (message, names) => {
    expect(planned(message)).toEqual(names);
    for (const name of planned(message)) expect(catalog.names.has(name)).toBe(true);
  });

  it("never reads communicans (communicating) as common", () => {
    expect(planned("zeige arteria communicans anterior")).toEqual(["Anterior communicating artery"]);
  });

  it("designates both sides without a side word", () => {
    expect(planned("zeige arteria carotis communis")).toEqual(["Left common carotid artery", "Right common carotid artery"]);
  });

  it("isolates an exactly understood list so no outer tissue hides it", () => {
    const message = "Zeige die Vena brachiocephalica sinistra und die Arteria carotis communis sinistra";
    const plan = planDeterministicCommand(analyseQuery(message), catalog);
    const names = ["Left brachiocephalic vein", "Left common carotid artery"];
    expect(plan?.commands.map((command) => command.type)).toEqual(["isolate"]);
    expect([...((plan?.commands[0] as { names: string[] }).names)].sort()).toEqual(names);
    // The model's own fade_others + focus of the same list becomes the same isolate.
    const analysis = analyseQuery(message);
    const model = [
      { type: "fade_others" as const, names },
      { type: "focus" as const, names },
    ];
    expect(solidifyFocus(model, analysis, EMPTY_GROUP_RESOLUTION, catalog)).toEqual([{ type: "isolate", names }]);
  });

  it("keeps fading the surroundings of a single structure or an explicit fade request", () => {
    const single = planDeterministicCommand(analyseQuery("zeige arteria carotis communis sinistra"), catalog);
    expect(single?.commands.map((command) => command.type)).toEqual(["fade_others", "focus"]);
    const faded = planDeterministicCommand(
      analyseQuery("fade everything except the left brachiocephalic vein and the left common carotid artery"),
      catalog,
    );
    expect(faded?.commands.some((command) => command.type === "isolate")).toBe(false);
  });

  it("does not isolate a list that holds anything but vessels and nerves", () => {
    const mixed = new Catalog(
      ["Femur.l", "Femur.r", "Heart.t", "Left common carotid artery"].map(
        (name, meshIndex): CatalogItem => ({ name, meshIndex, parentName: null }),
      ),
    );
    const plan = planDeterministicCommand(analyseQuery("show the heart and the left common carotid artery"), mixed);
    expect(plan?.commands.map((command) => command.type)).toEqual(["fade_others", "focus"]);
  });

  it("grounds every entity of a multi-entity request on exact names only", () => {
    const grounded = groundedNames(
      analyseQuery("Zeige die Vena brachiocephalica sinistra und die Arteria carotis communis sinistra"),
      catalog,
    );
    expect(grounded === null ? null : [...grounded].sort()).toEqual(["Left brachiocephalic vein", "Left common carotid artery"]);
  });
});
