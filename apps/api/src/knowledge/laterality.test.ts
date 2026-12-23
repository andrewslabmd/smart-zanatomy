import { describe, expect, it } from "vitest";
import { combineLaterality, isLateralityWord, lateralityOfToken, parseLaterality, selectBySide, sideOfRawName } from "./laterality.js";

describe("lateralityOfToken", () => {
  it.each([
    ["left", "left"],
    ["izquierda", "left"],
    ["gauche", "left"],
    ["right", "right"],
    ["derecho", "right"],
    ["droite", "right"],
    ["both", "both"],
    ["ambos", "both"],
    ["bilateral", "both"],
    ["beide", "both"],
  ])("reads %s as %s", (token, expected) => {
    expect(lateralityOfToken(token)).toBe(expected);
  });

  it("knows no laterality in other words", () => {
    expect(lateralityOfToken("femur")).toBeNull();
    expect(isLateralityWord("femur")).toBe(false);
    expect(isLateralityWord("sides")).toBe(true);
  });
});

describe("parseLaterality", () => {
  it("separates the side words from the rest", () => {
    expect(parseLaterality("show the left femur")).toEqual({ laterality: "left", explicit: true, remaining: ["show", "the", "femur"] });
    expect(parseLaterality("femur")).toEqual({ laterality: "none", explicit: false, remaining: ["femur"] });
  });

  it("means both sides for both, both sides named, and 'both sides'", () => {
    expect(parseLaterality("both femurs").laterality).toBe("both");
    expect(parseLaterality("left and right femur").laterality).toBe("both");
    expect(parseLaterality("femur on both sides")).toMatchObject({ laterality: "both", remaining: ["femur", "on"] });
  });

  it("accepts already normalised tokens", () => {
    expect(parseLaterality(["right", "femur"]).laterality).toBe("right");
  });
});

describe("combineLaterality", () => {
  it("merges the words met", () => {
    expect(combineLaterality([])).toBe("none");
    expect(combineLaterality(["left", "left"])).toBe("left");
    expect(combineLaterality(["left", "right"])).toBe("both");
    expect(combineLaterality(["right", "both"])).toBe("both");
  });
});

describe("sideOfRawName", () => {
  it("reads the suffix or a single side word, and none for other kinds", () => {
    expect(sideOfRawName("Femur.l")).toBe("l");
    expect(sideOfRawName("Femur.R")).toBe("r");
    expect(sideOfRawName("Left atrium")).toBe("l");
    expect(sideOfRawName("Left and right thing")).toBeNull();
    expect(sideOfRawName("Trachea")).toBeNull();
    expect(sideOfRawName("Abdominal lymph nodes.g")).toBeNull();
  });
});

describe("selectBySide", () => {
  const items = [
    { name: "a.l", side: "l" as const },
    { name: "a.r", side: "r" as const },
    { name: "n", side: null },
  ];

  it("keeps the requested side and never the opposite one", () => {
    expect(selectBySide(items, "left").map((item) => item.name)).toEqual(["a.l"]);
    expect(selectBySide(items, "right").map((item) => item.name)).toEqual(["a.r"]);
  });

  it("falls back to neutral names only when the side has none", () => {
    expect(selectBySide([items[1]!, items[2]!], "left").map((item) => item.name)).toEqual(["n"]);
  });

  it("returns both sides, or everything without a laterality", () => {
    expect(selectBySide(items, "both").map((item) => item.name)).toEqual(["a.l", "a.r"]);
    expect(selectBySide([items[2]!], "both").map((item) => item.name)).toEqual(["n"]);
    expect(selectBySide(items, "none")).toHaveLength(3);
  });
});
