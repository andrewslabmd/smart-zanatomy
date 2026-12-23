import { describe, expect, it } from "vitest";
import { classifyLateralityToken, createLateralityLexicon, mergeLaterality, parseLateralityTokens } from "./laterality.js";

describe("laterality", () => {
  it("classifies side words across languages", () => {
    expect(classifyLateralityToken("left")).toBe("left");
    expect(classifyLateralityToken("izquierdo")).toBe("left");
    expect(classifyLateralityToken("gauche")).toBe("left");
    expect(classifyLateralityToken("right")).toBe("right");
    expect(classifyLateralityToken("derecha")).toBe("right");
    expect(classifyLateralityToken("destro")).toBe("right");
    expect(classifyLateralityToken("both")).toBe("both");
    expect(classifyLateralityToken("ambos")).toBe("both");
    expect(classifyLateralityToken("side")).toBe("filler");
    expect(classifyLateralityToken("femur")).toBeNull();
  });

  it("adds the side words found in TA2 data", () => {
    const lexicon = createLateralityLexicon({ left: ["Sinistrum", "Čeština2"], right: ["Dexter"] });
    expect(classifyLateralityToken("sinistrum", lexicon)).toBe("left");
    expect(classifyLateralityToken("dexter", lexicon)).toBe("right");
    expect(classifyLateralityToken("cestina2", lexicon)).toBeNull();
  });

  it("merges sides: differing sides mean both", () => {
    expect(mergeLaterality(null, "left")).toBe("left");
    expect(mergeLaterality("left", "left")).toBe("left");
    expect(mergeLaterality("left", "right")).toBe("both");
    expect(mergeLaterality("right", "both")).toBe("both");
  });

  it("parses message-level laterality", () => {
    expect(parseLateralityTokens(["show", "left", "femur"])).toBe("left");
    expect(parseLateralityTokens(["left", "and", "right"])).toBe("both");
    expect(parseLateralityTokens(["both", "side"])).toBe("both");
    expect(parseLateralityTokens(["side"])).toBeNull();
    expect(parseLateralityTokens([])).toBeNull();
  });
});
